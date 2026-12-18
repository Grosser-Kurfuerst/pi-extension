import {
  createIdleGoalState,
  type BgTaskSummary,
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
export const GOAL_STOP_REASON_USER = "stopped by user";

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

function removeFlagSpan(text: string, flagStart: number, flagEnd: number): string {
  const before = text.slice(0, flagStart);
  const after = text.slice(flagEnd);
  if (before.trim().length === 0) return after.trim();
  if (after.trim().length === 0) return before.trim();

  const beforeEndsNewline = /\r?\n[ \t]*$/.test(before);
  const afterStartsNewline = /^[ \t]*\r?\n/.test(after);

  if (beforeEndsNewline && afterStartsNewline) {
    return `${before.replace(/[ \t]*\r?\n[ \t]*$/, "")}${after.replace(/^[ \t]+/, "")}`;
  }
  if (beforeEndsNewline) {
    return `${before}${after.replace(/^[ \t]+/, "")}`;
  }
  if (afterStartsNewline) {
    return `${before.replace(/[ \t]+$/, "")}${after}`;
  }
  return `${before.replace(/[ \t]+$/, "")} ${after.replace(/^[ \t]+/, "")}`;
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
  let flagRange: { start: number; end: number } | null = null;

  // Extract --max-turns=<N> or --max-turns <N> from anywhere without mutating objective whitespace.
  const flagRegex = /(^|\s)(--max-turns(?:=(\S*)|(?:\s+(\S+))?))(?=\s|$)/g;
  for (const match of trimmed.matchAll(flagRegex)) {
    if (flagRange !== null) {
      return { kind: "error", message: "Duplicate --max-turns option." };
    }
    const eqVal = match[3];
    const sepVal = match[4];
    if (eqVal === undefined && sepVal === undefined) {
      return {
        kind: "error",
        message: `Missing value for --max-turns (must be an integer between 1 and ${MAX_GOAL_MAX_TURNS}).`,
      };
    }
    const rawVal = eqVal !== undefined ? eqVal : sepVal!;
    const parsed = parsePositiveInt(rawVal);
    if (parsed === null) {
      return {
        kind: "error",
        message: `Invalid --max-turns value '${rawVal}': must be an integer between 1 and ${MAX_GOAL_MAX_TURNS}.`,
      };
    }
    maxTurns = parsed;
    const start = (match.index ?? 0) + (match[1]?.length ?? 0);
    flagRange = { start, end: start + match[2]!.length };
  }

  const objective = flagRange ? removeFlagSpan(trimmed, flagRange.start, flagRange.end) : trimmed;

  if (objective.length === 0) {
    return {
      kind: "error",
      message: "Missing goal objective. Usage: /goal <objective> [--max-turns <N>]",
    };
  }

  return { kind: "start", objective, maxTurns };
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
  goal.pendingBgWake = false;
  goal.stopReason = reason;
  return true;
}

export function enterGoalRunning(goal: GoalState): void {
  goal.phase = "running";
  goal.inBeforeSettleToSettledGap = false;
  goal.pendingBgWake = false;
}

export function exhaustGoal(goal: GoalState): void {
  goal.active = false;
  goal.status = "exhausted";
  goal.phase = "idle";
  goal.inBeforeSettleToSettledGap = false;
  goal.pendingBgWake = false;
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
  options?: { isHostIdle?: boolean },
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

  // While streaming a goal run, record output without consuming budget or queuing stray followUps.
  if (state.goal.phase !== "waiting_bg") {
    return { triggerTurn: false };
  }

  // If in the agent_before_settle -> agent_settled handoff gap or while the host is busy
  // with an unrelated run, defer the wake (no budget charge yet) so agent_settled dispatches it
  // cleanly once the host becomes idle.
  const isHostIdle = options?.isHostIdle ?? true;
  if (state.goal.inBeforeSettleToSettledGap || !isHostIdle) {
    state.goal.pendingBgWake = true;
    return { triggerTurn: false };
  }

  // Steady-state idle waiting_bg: consume 1 turn atomically and flip phase -> "running"
  // so any concurrent second completion hits the "running" branch and never double-charges.
  const consumed = consumeGoalTurn(state.goal);
  if (!consumed.allowed) {
    return { triggerTurn: false };
  }

  enterGoalRunning(state.goal);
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
      fresh.phase = "idle";
    }

    fresh.inBeforeSettleToSettledGap = false;
    fresh.pendingBgWake = false;
    state.goal = fresh;
    return;
  }

  fresh.branchEpoch = state.branchEpoch;
  state.goal = fresh;
}
