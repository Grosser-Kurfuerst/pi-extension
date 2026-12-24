import { randomBytes } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  consumeGoalTurn,
  enterGoalRunning,
  exhaustGoal,
  formatGoalExhaustedSummary,
  formatGoalTouchedHint,
  getRunningGoalBgTasks,
  GOAL_CONTEXT_HINT_TYPE,
  GOAL_CONTINUE_MESSAGE_TYPE,
  GOAL_EXHAUSTED_MESSAGE_TYPE,
  GOAL_MODE_ENTRY_TYPE,
  GOAL_START_MESSAGE_TYPE,
  GOAL_STOP_REASON_USER,
  GOAL_WAKE_MESSAGE_TYPE,
  isLongLivedMode,
  parseGoalCommandArgs,
  serializeGoalEntry,
  stopGoal,
} from "../lib/goal-state.ts";
import type { GoalState, RuntimeState } from "../lib/runtime-state.ts";

export const GOAL_STATUS_KEY = "goal";

const GOAL_COMPLETE_SCHEMA = {
  type: "object",
  properties: {
    summary: {
      type: "string",
      description: "Concise summary of what was accomplished to satisfy the active /goal objective.",
    },
    evidence: {
      type: "string",
      description:
        "Concrete verification evidence (e.g. test commands run, observed output, or checked invariants) proving the objective is met.",
    },
  },
  required: ["summary", "evidence"],
  additionalProperties: false,
} as const;

function formatGoalStatusReport(state: RuntimeState): string {
  const goal = state.goal;
  if (goal.status === "idle" && !goal.objective) {
    return "No active or recent /goal in this branch.";
  }
  const lines = [
    `Goal status: ${goal.status} (active=${String(goal.active)}, phase=${goal.phase})`,
    `Turns: ${goal.usedTurns}/${goal.maxTurns}`,
    `Objective: ${goal.objective}`,
  ];
  if (goal.stopReason) {
    lines.push(`Stop reason: ${goal.stopReason}`);
  }
  if (goal.completionSummary) {
    lines.push(`Summary: ${goal.completionSummary}`);
  }
  if (goal.completionEvidence) {
    lines.push(`Evidence: ${goal.completionEvidence}`);
  }
  const touched = [...goal.touchedFiles];
  if (touched.length > 0) {
    lines.push(`Touched files: ${touched.join(", ")}`);
  }
  if (goal.goalRunId) {
    const tasks = [...state.bgTasks.values()].filter(
      (t) => t.goalRunId === goal.goalRunId && t.branchEpoch === state.branchEpoch,
    );
    if (tasks.length > 0) {
      lines.push(`Background tasks: ${tasks.map((t) => `${t.id}(${t.status})`).join(", ")}`);
    }
  }
  return lines.join("\n");
}

export interface GoalModeOptions {
  onGoalStopped?: (ctx: ExtensionContext) => void;
  onGoalTerminal?: (goal: GoalState, ctx?: ExtensionContext) => void;
}

export function registerGoalMode(
  pi: ExtensionAPI,
  state: RuntimeState,
  options?: GoalModeOptions,
): {
  refreshStatus: (ctx?: ExtensionContext) => void;
  stopActiveGoal: (reason: string, ctx?: ExtensionContext) => boolean;
} {
  let latestCtx: ExtensionContext | undefined;

  const refreshStatus = (ctx?: ExtensionContext): void => {
    if (ctx) latestCtx = ctx;
    const targetCtx = ctx ?? latestCtx;
    if (!targetCtx?.hasUI) return;

    if (!state.goal.active) {
      targetCtx.ui.setStatus(GOAL_STATUS_KEY, undefined);
      return;
    }

    const waitSuffix = state.goal.phase === "waiting_bg" ? " (waiting bg)" : "";
    targetCtx.ui.setStatus(
      GOAL_STATUS_KEY,
      `GOAL ${state.goal.usedTurns}/${state.goal.maxTurns}${waitSuffix}`,
    );
  };

  const persistGoal = (ctx?: ExtensionContext): void => {
    pi.appendEntry(GOAL_MODE_ENTRY_TYPE, serializeGoalEntry(state.goal));
    refreshStatus(ctx);
  };

  const stopActiveGoal = (reason: string, ctx?: ExtensionContext): boolean => {
    if (!state.goal.active) {
      return false;
    }
    const targetCtx = ctx ?? latestCtx;
    stopGoal(state.goal, reason);
    persistGoal(targetCtx);
    if (targetCtx) {
      options?.onGoalStopped?.(targetCtx);
    }
    options?.onGoalTerminal?.(state.goal, targetCtx);
    return true;
  };

  const tryDispatchPendingGoalWake = (ctx: ExtensionContext, allowZeroRunningCheck: boolean): void => {
    if (
      !state.goal.active ||
      state.goal.phase !== "waiting_bg" ||
      !isLongLivedMode(ctx.mode) ||
      (typeof ctx.isIdle === "function" && !ctx.isIdle())
    ) {
      return;
    }

    const allDone = getRunningGoalBgTasks(state).length === 0;
    const shouldWake = state.goal.pendingBgWake || (allowZeroRunningCheck && allDone);
    if (!shouldWake) {
      return;
    }

    const consumed = consumeGoalTurn(state.goal);
    if (!consumed.allowed) {
      exhaustGoal(state.goal);
      persistGoal(ctx);
      options?.onGoalTerminal?.(state.goal, ctx);
      return;
    }

    enterGoalRunning(state.goal);
    persistGoal(ctx);

    const touchedHint = formatGoalTouchedHint(state.goal.touchedFiles);
    const wakeSummary = allDone
      ? "all pending background tasks finished"
      : "a background task finished while another run was active";
    pi.sendMessage(
      {
        customType: GOAL_WAKE_MESSAGE_TYPE,
        display: false,
        content: `[goal] turn ${consumed.turnNumber}/${state.goal.maxTurns}: ${wakeSummary}; inspect results and continue or call goal_complete.${touchedHint}`,
        details: { goalRunId: state.goal.goalRunId, turn: consumed.turnNumber },
      },
      { triggerTurn: true, deliverAs: "followUp" },
    );
  };

  pi.registerCommand("goal", {
    description: "Run an autonomous budgeted goal loop (/goal <objective> [--max-turns N] | status | stop)",
    handler: async (args, ctx) => {
      latestCtx = ctx;
      state.hostMode = ctx.mode;

      const parsed = parseGoalCommandArgs(args);
      if (parsed.kind === "error") {
        if (ctx.hasUI) {
          ctx.ui.notify(parsed.message, "warning");
        } else {
          process.stderr.write(`[goal-mode] ${parsed.message}\n`);
        }
        return;
      }

      if (parsed.kind === "status") {
        const report = formatGoalStatusReport(state);
        if (ctx.hasUI) {
          ctx.ui.notify(report, "info");
        } else {
          process.stderr.write(`[goal-mode] ${report}\n`);
        }
        return;
      }

      if (parsed.kind === "stop") {
        if (!stopActiveGoal(GOAL_STOP_REASON_USER, ctx)) {
          if (ctx.hasUI) {
            ctx.ui.notify("No active /goal to stop.", "info");
          }
          return;
        }
        if (ctx.hasUI) {
          ctx.ui.notify("Goal stopped.", "info");
        }
        return;
      }

      // kind === "start"
      if (!isLongLivedMode(ctx.mode)) {
        const msg = "[goal-mode] /goal is only supported in interactive TUI or RPC sessions.";
        process.stderr.write(`${msg}\n`);
        if (ctx.hasUI) {
          ctx.ui.notify(msg, "error");
        }
        return;
      }

      // Recover automatically if a previous start failed before before_agent_start.
      if (state.goal.active && state.goal.phase === "starting" && state.goal.usedTurns === 0 && ctx.isIdle()) {
        stopGoal(state.goal, "failed to start initial turn");
        persistGoal(ctx);
        options?.onGoalTerminal?.(state.goal, ctx);
      }

      if (state.goal.active) {
        if (ctx.hasUI) {
          ctx.ui.notify("A /goal is already active. Run /goal stop first or check /goal status.", "warning");
        }
        return;
      }

      if (state.plan.active) {
        if (ctx.hasUI) {
          ctx.ui.notify("Cannot start /goal while /plan read-only mode is active. Run /plan off first.", "warning");
        }
        return;
      }

      if (!ctx.isIdle()) {
        if (ctx.hasUI) {
          ctx.ui.notify("Cannot start /goal while the agent is busy. Wait for the current turn to finish.", "warning");
        }
        return;
      }

      if (!ctx.model) {
        if (ctx.hasUI) {
          ctx.ui.notify("Cannot start /goal without an active model configured.", "error");
        }
        return;
      }

      const goalRunId = `goal-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
      state.goal = {
        active: true,
        goalRunId,
        branchEpoch: state.branchEpoch,
        objective: parsed.objective,
        maxTurns: parsed.maxTurns,
        usedTurns: 0,
        status: "active",
        phase: "starting",
        inBeforeSettleToSettledGap: false,
        pendingBgWake: false,
        touchedFiles: new Set<string>(),
      };

      persistGoal(ctx);

      pi.sendMessage(
        {
          customType: GOAL_START_MESSAGE_TYPE,
          display: true,
          content:
            `[goal-start] Objective (budget: ${parsed.maxTurns} turns): ${parsed.objective}\n` +
            "Work autonomously toward this objective, verify your results, and call goal_complete(summary, evidence) once all requirements are verified. " +
            "If a background bash task is running and you have no independent parallel work, end your turn without polling—/goal will wait and wake automatically when it finishes.",
          details: { goalRunId, maxTurns: parsed.maxTurns },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    },
  });

  pi.registerTool({
    name: "goal_complete",
    label: "goal_complete",
    description:
      "Mark the currently active /goal objective as completed once all requirements have been verified with concrete evidence.",
    promptSnippet: "Finish the active /goal loop with a concise summary and verification evidence",
    promptGuidelines: [
      "Only call goal_complete when an active /goal objective is fully satisfied and you have concrete verification evidence.",
    ],
    parameters: GOAL_COMPLETE_SCHEMA as any,
    async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
      latestCtx = ctx;
      const params = (rawParams ?? {}) as { summary?: unknown; evidence?: unknown };
      const summary = typeof params.summary === "string" ? params.summary.trim() : "";
      const evidence = typeof params.evidence === "string" ? params.evidence.trim() : "";

      if (!state.goal.active) {
        return {
          content: [{ type: "text", text: "No active /goal to complete." }],
          details: { active: false },
          isError: true,
        };
      }
      if (state.currentRunGoalId === null || state.currentRunGoalId !== state.goal.goalRunId) {
        return {
          content: [
            {
              type: "text",
              text: "Current turn does not own the active /goal; cannot call goal_complete from an unrelated run.",
            },
          ],
          details: {
            active: true,
            goalRunId: state.goal.goalRunId,
            currentRunGoalId: state.currentRunGoalId,
          },
          isError: true,
        };
      }
      if (summary.length === 0) {
        return {
          content: [{ type: "text", text: "goal_complete requires a non-empty 'summary'." }],
          details: {},
          isError: true,
        };
      }
      if (evidence.length === 0) {
        return {
          content: [{ type: "text", text: "goal_complete requires non-empty verification 'evidence'." }],
          details: {},
          isError: true,
        };
      }

      const goalRunId = state.goal.goalRunId;
      const usedTurns = state.goal.usedTurns;
      const maxTurns = state.goal.maxTurns;

      state.goal.active = false;
      state.goal.status = "completed";
      state.goal.phase = "idle";
      state.goal.inBeforeSettleToSettledGap = false;
      state.goal.pendingBgWake = false;
      state.goal.completionSummary = summary;
      state.goal.completionEvidence = evidence;

      persistGoal(ctx);
      options?.onGoalTerminal?.(state.goal, ctx);

      return {
        content: [
          {
            type: "text",
            text: `Goal completed in ${usedTurns}/${maxTurns} turns.\nSummary: ${summary}\nEvidence: ${evidence}`,
          },
        ],
        details: {
          goalRunId,
          status: "completed",
          usedTurns,
          maxTurns,
          summary,
          evidence,
        },
      };
    },
  });

  pi.on("tool_result", (event) => {
    if (
      state.currentRunGoalId !== null &&
      state.goal.active &&
      state.goal.goalRunId === state.currentRunGoalId &&
      !event.isError &&
      (event.toolName === "edit" || event.toolName === "write")
    ) {
      const filePath = event.input?.path;
      if (typeof filePath === "string" && filePath.trim().length > 0) {
        state.goal.touchedFiles.add(filePath);
      }
    }
    return undefined;
  });

  pi.on("before_agent_start", (event, ctx) => {
    latestCtx = ctx;
    state.hostMode = ctx.mode;

    if (state.bridgeAbortKind === "stale_run" || !isLongLivedMode(ctx.mode) || !state.goal.active || !state.goal.goalRunId) {
      state.currentRunGoalId = null;
      return undefined;
    }

    if (event.messageType === "custom") {
      const customType = event.message?.customType;
      const details = (event.message?.details ?? {}) as { goalRunId?: unknown };
      const msgGoalRunId = typeof details.goalRunId === "string" ? details.goalRunId : undefined;

      if (
        customType === GOAL_START_MESSAGE_TYPE &&
        msgGoalRunId === state.goal.goalRunId &&
        state.goal.phase === "starting"
      ) {
        const consumed = consumeGoalTurn(state.goal);
        if (!consumed.allowed) {
          stopGoal(state.goal, "budget unavailable at start");
          persistGoal(ctx);
          state.currentRunGoalId = null;
          options?.onGoalTerminal?.(state.goal, ctx);
          return undefined;
        }
        enterGoalRunning(state.goal);
        state.currentRunGoalId = state.goal.goalRunId;
        persistGoal(ctx);
        return undefined;
      }

      if (
        (customType === GOAL_WAKE_MESSAGE_TYPE || customType === "bg-task-done") &&
        msgGoalRunId === state.goal.goalRunId
      ) {
        enterGoalRunning(state.goal);
        state.currentRunGoalId = state.goal.goalRunId;
        refreshStatus(ctx);
        return undefined;
      }

      state.currentRunGoalId = null;
      return undefined;
    }

    // User manual message during waiting_bg: treat as supplemental guidance for the active goal,
    // consume 1 turn budget, flip phase back to "running", and keep under /goal loop management.
    if (event.messageType === "user" && state.goal.phase === "waiting_bg") {
      const consumed = consumeGoalTurn(state.goal);
      if (!consumed.allowed) {
        state.currentRunGoalId = null;
        return undefined;
      }
      enterGoalRunning(state.goal);
      state.currentRunGoalId = state.goal.goalRunId;
      persistGoal(ctx);

      const touchedHint = formatGoalTouchedHint(state.goal.touchedFiles);
      return {
        message: {
          customType: GOAL_CONTEXT_HINT_TYPE,
          display: false,
          content: `[goal] turn ${consumed.turnNumber}/${state.goal.maxTurns} (user guidance): incorporate this guidance alongside the original objective; verify all requirements before calling goal_complete.${touchedHint}`,
          details: { goalRunId: state.goal.goalRunId, turn: consumed.turnNumber },
        },
      };
    }

    state.currentRunGoalId = null;
    return undefined;
  });

  pi.on("agent_before_settle", (event, ctx) => {
    latestCtx = ctx;
    state.hostMode = ctx.mode;

    if (
      !state.goal.active ||
      !isLongLivedMode(ctx.mode) ||
      state.currentRunGoalId === null ||
      state.currentRunGoalId !== state.goal.goalRunId
    ) {
      return undefined;
    }

    // 1) Non-completed outcome (e.g. provider error) -> stop goal cleanly, do not continue.
    if (event.outcome !== "completed") {
      stopGoal(state.goal, `run ended with outcome=${event.outcome}`);
      persistGoal(ctx);
      options?.onGoalTerminal?.(state.goal, ctx);
      return { entries: event.entries, continue: false };
    }

    // 2) Check turn budget exhaustion FIRST (including N=1 even when bg tasks are still running).
    if (state.goal.usedTurns >= state.goal.maxTurns) {
      exhaustGoal(state.goal);
      persistGoal(ctx);
      options?.onGoalTerminal?.(state.goal, ctx);

      const summary = formatGoalExhaustedSummary(state);
      return {
        entries: [
          ...event.entries,
          {
            type: "custom_message",
            customType: GOAL_EXHAUSTED_MESSAGE_TYPE,
            display: true,
            content: summary,
            details: {
              goalRunId: state.goal.goalRunId,
              usedTurns: state.goal.usedTurns,
              maxTurns: state.goal.maxTurns,
            },
          },
        ],
        continue: false,
      };
    }

    // 3) Check pending running background tasks owned by this goal -> sleep in waiting_bg (zero spin).
    const runningBg = getRunningGoalBgTasks(state);
    if (runningBg.length > 0) {
      state.goal.phase = "waiting_bg";
      state.goal.inBeforeSettleToSettledGap = true;
      state.goal.pendingBgWake = false;
      persistGoal(ctx);
      return { entries: event.entries, continue: false };
    }

    // 4) Normal continuation: consume 1 turn and inject hidden tail prompt with optional touchedFiles anchor.
    const consumed = consumeGoalTurn(state.goal);
    if (!consumed.allowed) {
      return { entries: event.entries, continue: false };
    }
    enterGoalRunning(state.goal);
    persistGoal(ctx);

    const touchedHint = formatGoalTouchedHint(state.goal.touchedFiles);
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message",
          customType: GOAL_CONTINUE_MESSAGE_TYPE,
          display: false,
          content: `[goal] turn ${consumed.turnNumber}/${state.goal.maxTurns}: objective not yet marked complete. Continue working toward the objective, verify results, and call goal_complete(summary, evidence) once done.${touchedHint}`,
          details: { goalRunId: state.goal.goalRunId, turn: consumed.turnNumber },
        },
      ],
      continue: true,
    };
  });

  pi.on("agent_settled", (event, ctx) => {
    latestCtx = ctx;
    state.hostMode = ctx.mode;
    const isCurrentGoalRun =
      state.currentRunGoalId !== null && state.currentRunGoalId === state.goal.goalRunId;
    state.currentRunGoalId = null;

    if (isCurrentGoalRun) {
      state.goal.inBeforeSettleToSettledGap = false;
    }

    if (!state.goal.active) {
      return;
    }

    // Active Abort skips agent_before_settle in Pi 1.8.0 and lands directly on agent_settled(aborted=true).
    if (isCurrentGoalRun && event.aborted) {
      if (state.bridgeAbortKind === "cancelled_bg_wake") {
        if (state.goal.usedTurns >= state.goal.maxTurns) {
          exhaustGoal(state.goal);
          persistGoal(ctx);
          options?.onGoalTerminal?.(state.goal, ctx);
        } else {
          state.goal.phase = "waiting_bg";
          state.goal.pendingBgWake = false;
          persistGoal(ctx);
          tryDispatchPendingGoalWake(ctx, true);
        }
        return;
      }
      stopGoal(state.goal, "aborted by user");
      persistGoal(ctx);
      options?.onGoalTerminal?.(state.goal, ctx);
      return;
    }

    // Reconcile either:
    // 1) handoff-gap completion between agent_before_settle and agent_settled (for current goal run), or
    // 2) a goal bg completion deferred while the host was busy with an unrelated run (pendingBgWake).
    tryDispatchPendingGoalWake(ctx, isCurrentGoalRun);
  });

  return { refreshStatus, stopActiveGoal };
}
