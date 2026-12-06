import {
  createIdleGoalState,
  type BgTaskSummary,
  type GoalPhase,
  type GoalState,
  type GoalStatus,
  type HostMode,
  type RuntimeState,
} from "./runtime-state.ts";

export const DEFAULT_GOAL_MAX_TURNS = 12;
export const MAX_GOAL_MAX_TURNS = 100;
export const GOAL_MODE_ENTRY_TYPE = "goal-mode";
export const GOAL_START_MESSAGE_TYPE = "goal-start";
export const GOAL_CONTINUE_MESSAGE_TYPE = "goal-continue";
export const GOAL_WAKE_MESSAGE_TYPE = "goal-wake";
export const GOAL_CONTEXT_HINT_TYPE = "goal-context-hint";
export const GOAL_EXHAUSTED_MESSAGE_TYPE = "goal-exhausted";

export type ParsedGoalCommand =
  | { kind: "start"; objective: string; maxTurns: number }
  | { kind: "status" }
  | { kind: "stop" }
  | { kind: "error"; message: string };

export interface GoalWakeDecision {
  triggerTurn: boolean;
  extraNote?: string;
}

export function isLongLivedMode(mode: HostMode | string | undefined): boolean {
  return mode === "tui" || mode === "rpc";
}

function parsePositiveInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_GOAL_MAX_TURNS) return null;
  return n;
}

export function parseGoalCommandArgs(rawArgs: string): ParsedGoalCommand {
  const trimmed = rawArgs.trim();
  if (trimmed.length === 0) {
    return {
      kind: "error",
      message: "Usage: /goal <objective> [--max-turns <N>] | /goal status | /goal stop",
    };
  }

  const lower = trimmed.toLowerCase();
  if (lower === "status") return { kind: "status" };
  if (lower === "stop") return { kind: "stop" };

  let maxTurns = DEFAULT_GOAL_MAX_TURNS;
  let seenMaxTurns = false;
  let working = trimmed;

  // Extract --max-turns=<N> or --max-turns <N> from anywhere in the command line.
  const eqRegex = /(?:^|\s)--max-turns=(\S+)(?=\s|$)/g;
  for (const match of working.matchAll(eqRegex)) {
    if (seenMaxTurns) {
      return { kind: "error", message: "Duplicate --max-turns option." };
    }
    const parsed = parsePositiveInt(match[1]!);
    if (parsed === null) {
      return {
        kind: "error",
        message: `Invalid --max-turns value '${match[1]}': must be an integer between 1 and ${MAX_GOAL_MAX_TURNS}.`,
      };
    }
    maxTurns = parsed;
    seenMaxTurns = true;
  }
  working = working.replace(eqRegex, " ").trim();

  const sepRegex = /(?:^|\s)--max-turns(?:\s+(\S+))?(?=\s|$)/g;
  for (const match of working.matchAll(sepRegex)) {
    if (seenMaxTurns) {
      return { kind: "error", message: "Duplicate --max-turns option." };
    }
    const val = match[1];
    if (!val) {
      return {
        kind: "error",
        message: `Missing value for --max-turns (must be an integer between 1 and ${MAX_GOAL_MAX_TURNS}).`,
      };
    }
    const parsed = parsePositiveInt(val);
    if (parsed === null) {
      return {
        kind: "error",
        message: `Invalid --max-turns value '${val}': must be an integer between 1 and ${MAX_GOAL_MAX_TURNS}.`,
      };
    }
    maxTurns = parsed;
    seenMaxTurns = true;
  }
  working = working.replace(sepRegex, " ").replace(/\s+/g, " ").trim();

  if (working.length === 0) {
    return {
      kind: "error",
      message: "Missing goal objective. Usage: /goal <objective> [--max-turns <N>]",
    };
  }

  return { kind: "start", objective: working, maxTurns };
}

export function consumeGoalTurn(goal: GoalState): { allowed: boolean; turnNumber: number } {
  if (!goal.active || goal.usedTurns >= goal.maxTurns) {
    return { allowed: false, turnNumber: goal.usedTurns };
  }
  goal.usedTurns += 1;
  return { allowed: true, turnNumber: goal.usedTurns };
}

export function stopGoal(goal: GoalState, reason: string): boolean {
  if (!goal.active) {
    return false;
  }
  goal.active = false;
  goal.status = "stopped";
  goal.phase = "idle";
  goal.inBeforeSettleToSettledGap = false;
  goal.stopReason = reason;
  return true;
}

export function getRunningGoalBgTasks(state: RuntimeState): BgTaskSummary[] {
  const goalRunId = state.goal.goalRunId;
  if (!goalRunId) return [];
  const running: BgTaskSummary[] = [];
  for (const task of state.bgTasks.values()) {
    if (
      task.status === "running" &&
      task.branchEpoch === state.branchEpoch &&
      task.goalRunId === goalRunId
    ) {
      running.push(task);
    }
  }
  return running;
}

export function formatGoalTouchedHint(
  touchedFiles: ReadonlySet<string>,
  maxItems = 8,
): string {
  if (touchedFiles.size === 0) return "";
  const all = [...touchedFiles];
  const shown = all.slice(0, maxItems);
  const remaining = all.length - shown.length;
  const suffix = remaining > 0 ? ` (+${remaining} more)` : "";
  return ` | touched: ${shown.join(", ")}${suffix}`;
}

export function decideGoalWake(
  event: { task: BgTaskSummary } | { record: BgTaskSummary },
  state: RuntimeState,
  onWakeCommitted?: (goal: GoalState) => void,
): GoalWakeDecision {
  const record = "task" in event ? event.task : event.record;

  if (
    state.shuttingDown ||
    !isLongLivedMode(state.hostMode) ||
    record.branchEpoch !== state.branchEpoch
  ) {
    return { triggerTurn: false };
  }

  // Non-goal background tasks: keep Phase 3 auto-wake when no goal is active,
  // but do not interfere with an active goal's budget/cycle.
  if (!record.goalRunId) {
    return { triggerTurn: !state.goal.active };
  }

  // Goal-owned background task whose goal is no longer active or belongs to another run:
  // record state only, never restart or wake a stopped/old goal.
  if (!state.goal.active || record.goalRunId !== state.goal.goalRunId) {
    return { triggerTurn: false };
  }

  // While streaming or in the agent_before_settle -> agent_settled handoff gap,
  // record output without consuming budget or queuing stray followUps.
  if (state.goal.phase !== "waiting_bg" || state.goal.inBeforeSettleToSettledGap) {
    return { triggerTurn: false };
  }

  // Steady-state waiting_bg: consume 1 turn atomically and flip phase -> "running"
  // so any concurrent second completion hits the "running" branch and never double-charges.
  const consumed = consumeGoalTurn(state.goal);
  if (!consumed.allowed) {
    return { triggerTurn: false };
  }

  state.goal.phase = "running";
  onWakeCommitted?.(state.goal);

  return {
    triggerTurn: true,
    extraNote: `[goal] turn ${consumed.turnNumber}/${state.goal.maxTurns} (resumed after background task ${record.id})${formatGoalTouchedHint(state.goal.touchedFiles)}`,
  };
}

export function formatGoalExhaustedSummary(state: RuntimeState): string {
  const goal = state.goal;
  const lines = [
    `[goal-exhausted] Goal turn budget exhausted (${goal.usedTurns}/${goal.maxTurns} turns used).`,
    `Objective: ${goal.objective}`,
  ];

  const touched = [...goal.touchedFiles];
  lines.push(
    touched.length > 0
      ? `Observed modified files (edit/write): ${touched.join(", ")}`
      : "Observed modified files (edit/write): (none)",
  );

  const goalTasks: BgTaskSummary[] = [];
  if (goal.goalRunId) {
    for (const task of state.bgTasks.values()) {
      if (task.goalRunId === goal.goalRunId && task.branchEpoch === state.branchEpoch) {
        goalTasks.push(task);
      }
    }
  }
  if (goalTasks.length > 0) {
    lines.push(
      `Associated background tasks: ${goalTasks.map((t) => `${t.id}(${t.status})`).join(", ")}`,
    );
  } else {
    lines.push("Associated background tasks: (none)");
  }

  lines.push(
    "Completion status: goal_complete was not called; no verified completion evidence was recorded before budget exhaustion.",
  );
  return lines.join("\n");
}

export function serializeGoalEntry(goal: GoalState): Record<string, unknown> {
  return {
    active: goal.active,
    goalRunId: goal.goalRunId,
    branchEpoch: goal.branchEpoch,
    objective: goal.objective,
    maxTurns: goal.maxTurns,
    usedTurns: goal.usedTurns,
    status: goal.status,
    phase: goal.phase,
    stopReason: goal.stopReason,
    completionSummary: goal.completionSummary,
    completionEvidence: goal.completionEvidence,
  };
}

const VALID_GOAL_STATUSES = new Set<string>(["idle", "active", "completed", "stopped", "exhausted"]);
const VALID_GOAL_PHASES = new Set<string>(["idle", "starting", "running", "waiting_bg"]);

export function restoreGoalState(entries: readonly unknown[], state: RuntimeState): void {
  const fresh = createIdleGoalState();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i] as
      | { type?: unknown; customType?: unknown; data?: Record<string, unknown> }
      | undefined;
    if (!entry || entry.type !== "custom" || entry.customType !== GOAL_MODE_ENTRY_TYPE) {
      continue;
    }

    const data = entry.data ?? {};
    fresh.goalRunId = typeof data.goalRunId === "string" ? data.goalRunId : null;
    fresh.branchEpoch = state.branchEpoch;
    fresh.objective = typeof data.objective === "string" ? data.objective : "";
    fresh.maxTurns =
      typeof data.maxTurns === "number" && Number.isInteger(data.maxTurns) && data.maxTurns >= 1
        ? data.maxTurns
        : DEFAULT_GOAL_MAX_TURNS;
    fresh.usedTurns =
      typeof data.usedTurns === "number" && Number.isInteger(data.usedTurns) && data.usedTurns >= 0
        ? data.usedTurns
        : 0;
    fresh.stopReason = typeof data.stopReason === "string" ? data.stopReason : undefined;
    fresh.completionSummary =
      typeof data.completionSummary === "string" ? data.completionSummary : undefined;
    fresh.completionEvidence =
      typeof data.completionEvidence === "string" ? data.completionEvidence : undefined;

    const wasActive = Boolean(data.active);
    const rawStatus =
      typeof data.status === "string" && VALID_GOAL_STATUSES.has(data.status)
        ? (data.status as GoalStatus)
        : "idle";
    const rawPhase =
      typeof data.phase === "string" && VALID_GOAL_PHASES.has(data.phase)
        ? (data.phase as GoalPhase)
        : "idle";

    if (wasActive || rawStatus === "active") {
      // Restored active snapshot lost its live executor/background processes across reload or tree switch;
      // converge to inspectable inactive "stopped" state so it never silently resumes.
      fresh.active = false;
      fresh.status = "stopped";
      fresh.phase = "idle";
      fresh.stopReason = "interrupted by reload or branch switch";
    } else {
      fresh.active = false;
      fresh.status = rawStatus;
      fresh.phase = rawPhase === "idle" ? "idle" : "idle";
    }

    fresh.inBeforeSettleToSettledGap = false;
    state.goal = fresh;
    return;
  }

  fresh.branchEpoch = state.branchEpoch;
  state.goal = fresh;
}
