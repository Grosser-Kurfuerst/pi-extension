import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  decideGoalWake,
  GOAL_MODE_ENTRY_TYPE,
  GOAL_STOP_REASON_USER,
  restoreGoalState,
  serializeGoalEntry,
} from "./lib/goal-state.ts";
import {
  loadBridgeConfig,
  loadUiConfig,
  type BridgeConfig,
  type UiConfig,
} from "./lib/pi-config.ts";
import { createRuntimeState, type RuntimeState } from "./lib/runtime-state.ts";
import { registerReadLineNumbers } from "./lib/read-line-numbers.ts";
import {
  appendBridgeBadge,
  bridgeBadge,
  estimateTextWidth,
  formatClockTime,
  formatTaskDuration,
  truncateToWidth,
} from "./lib/tui-text.ts";
import { registerAsyncBash } from "./modules/async-bash.ts";
import { registerGoalMode } from "./modules/goal-mode.ts";
import { registerPlanMode, restorePlanState } from "./modules/plan-mode.ts";
import { registerCompactTools } from "./modules/compact-tools.ts";
import { registerRemoteBridge, type RemoteBridgeController } from "./modules/remote-bridge.ts";
import { registerSubagent } from "./modules/subagent.ts";
import { registerWebSearch } from "./modules/web-search.ts";

const BUNDLED_APPEND_SYSTEM_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../prompts/APPEND_SYSTEM.md",
);

export function loadBundledAppendSystem(filePath = BUNDLED_APPEND_SYSTEM_PATH): string {
  return readFileSync(filePath, "utf8").replace(/\r\n/g, "\n").trim();
}

export const DONE_WIDGET_KEY = "pi-kit-done";
export type SettlementKind = "done" | "waiting" | "none";

export function classifySettlement(
  state: RuntimeState,
  event: { aborted: boolean },
  ctx: Pick<ExtensionContext, "mode" | "isIdle" | "hasPendingMessages">,
): SettlementKind {
  if (state.shuttingDown || event.aborted) return "none";
  if (ctx.mode !== "tui") return "none";
  if (!ctx.isIdle() || ctx.hasPendingMessages()) return "none";
  if (state.goal.active) {
    return state.goal.phase === "waiting_bg" ? "waiting" : "none";
  }
  for (const task of state.bgTasks.values()) {
    if (
      task.status === "running" &&
      task.branchEpoch === state.branchEpoch &&
      !task.goalRunId
    ) {
      return "waiting";
    }
  }
  return "done";
}

export default async function (pi: ExtensionAPI): Promise<void> {
  const state = createRuntimeState();
  const bundledAppendSystem = loadBundledAppendSystem();
  let uiConfig: UiConfig = { compactTools: true, bell: true };
  let uiConfigError: string | undefined;
  try {
    uiConfig = await loadUiConfig();
  } catch (err) {
    uiConfig = { compactTools: false, bell: false };
    uiConfigError = err instanceof Error ? err.message : String(err);
  }

  let bridgeConfig: BridgeConfig = { autoStart: false };
  let bridgeConfigError: string | undefined;
  try {
    bridgeConfig = await loadBridgeConfig();
  } catch (err) {
    bridgeConfig = { autoStart: false };
    bridgeConfigError = err instanceof Error ? err.message : String(err);
  }

  type DoneBanner = { tone: "muted" | "error" | "warning"; text: string };
  let taskStartedAt: number | undefined;
  let lastRunOutcome: "completed" | "aborted" | "error" = "completed";
  let lastRunGoalId: string | null = null;
  let doneBanner: DoneBanner | undefined;
  let bridgeLabel: string | undefined;
  let mountedDoneWidget:
    | { ui: ExtensionContext["ui"]; requestRender: () => void }
    | undefined;

  const unmountDoneWidget = (): void => {
    const previous = mountedDoneWidget;
    mountedDoneWidget = undefined;
    previous?.ui.setWidget(DONE_WIDGET_KEY, undefined);
  };

  const updateDoneWidget = (ctx: ExtensionContext, banner: DoneBanner | undefined): void => {
    doneBanner = banner;
    if (state.shuttingDown || ctx.mode !== "tui" || !ctx.hasUI) {
      unmountDoneWidget();
      return;
    }
    const ui = ctx.ui;
    if (mountedDoneWidget?.ui === ui) {
      mountedDoneWidget.requestRender();
      return;
    }
    unmountDoneWidget();
    ui.setWidget(
      DONE_WIDGET_KEY,
      (tui, theme) => {
        const record = { ui, requestRender: () => tui.requestRender() };
        mountedDoneWidget = record;
        return {
          render(width: number): string[] {
            if (width <= 0) return [];
            const line = doneBanner ? theme.fg(doneBanner.tone, truncateToWidth(doneBanner.text, width)) : "";
            const available = doneBanner ? width - estimateTextWidth(doneBanner.text) - 2 : width;
            const badge = asyncBash.isWidgetMounted() ? "" : bridgeBadge(bridgeLabel, available);
            if (!line && !badge) return [];
            return [appendBridgeBadge(line, badge, width, (color, text) => theme.fg(color, text))];
          },
          invalidate(): void {},
          dispose(): void {
            if (mountedDoneWidget === record) mountedDoneWidget = undefined;
          },
        };
      },
      { placement: "aboveEditor" },
    );
  };

  const resetRunTracking = (): void => {
    taskStartedAt = undefined;
    lastRunOutcome = "completed";
    lastRunGoalId = null;
  };

  const resetTaskTiming = (ctx: ExtensionContext): void => {
    resetRunTracking();
    updateDoneWidget(ctx, undefined);
  };

  // Append bundled engineering discipline into Pi's structured addendum section once per run
  // (deduplicated if already provided via ~/.pi/agent/APPEND_SYSTEM.md or --append-system-prompt;
  // byte-identical across turns to preserve provider prompt caching; isolated from --no-extensions subagents).
  pi.on("before_agent_start", (event, ctx) => {
    if (remoteBridgeRef?.interceptStaleBeforeAgentStart(event, ctx)) {
      return undefined;
    }
    state.bridgeAbortKind = "none";
    if (taskStartedAt === undefined) {
      taskStartedAt = Date.now();
    }
    lastRunOutcome = "completed";
    lastRunGoalId = null;
    updateDoneWidget(ctx, undefined);
    if (bundledAppendSystem.length > 0 && event.systemPromptOptions) {
      const current = event.systemPromptOptions.appendSystemPrompt ?? "";
      if (!current.replace(/\r\n/g, "\n").includes(bundledAppendSystem)) {
        event.systemPromptOptions.appendSystemPrompt =
          current.trim().length > 0
            ? `${current.trimEnd()}\n\n${bundledAppendSystem}`
            : bundledAppendSystem;
      }
    }
    return undefined;
  });

  // Fixed registration order to preserve deterministic hook precedence and tool declarations.
  let remoteBridgeRef: RemoteBridgeController | undefined;
  const planMode = registerPlanMode(pi, state);
  const asyncBash = registerAsyncBash(pi, state, {
    getBridgeLabel: () => bridgeLabel,
    decideWake: (event, st, ctx) =>
      decideGoalWake(
        event,
        st,
        (goal) => {
          pi.appendEntry(GOAL_MODE_ENTRY_TYPE, serializeGoalEntry(goal));
          goalMode.refreshStatus();
        },
        { isHostIdle: ctx ? ctx.isIdle() : true },
      ),
    onTaskPublished: (task) => remoteBridgeRef?.onBgTaskPublished(task),
    onBgComplete: (event, triggerTurn, message, ctx) =>
      remoteBridgeRef?.onBgTaskComplete(event, triggerTurn, message, ctx),
  });
  registerSubagent(pi, state);
  const goalMode = registerGoalMode(pi, state, {
    onGoalStopped: (ctx) => {
      if (ctx.isIdle()) resetTaskTiming(ctx);
    },
    onGoalTerminal: (goal, ctx) => remoteBridgeRef?.onGoalTerminal(goal, ctx),
  });
  registerWebSearch(pi, state);
  registerReadLineNumbers(pi);
  registerCompactTools(pi, { enabled: uiConfig.compactTools });
  const remoteBridge = registerRemoteBridge(pi, state, {
    config: bridgeConfig,
    asyncBash,
    goalMode,
    onTuiStatusChange: (label) => {
      bridgeLabel = label;
      mountedDoneWidget?.requestRender();
    },
    onIdleTaskCancelled: (ctx) => {
      if (!ctx.isIdle() || state.goal.active) return;
      for (const task of state.bgTasks.values()) {
        if (task.status === "running" && task.branchEpoch === state.branchEpoch && !task.goalRunId) {
          return;
        }
      }
      resetTaskTiming(ctx);
    },
  });
  remoteBridgeRef = remoteBridge;

  const restoreBranch = (ctx: ExtensionContext): void => {
    state.branchEpoch += 1;
    state.currentRunGoalId = null;
    state.currentRunBridgeTaskId = null;
    state.bridgeAbortKind = "none";
    resetRunTracking();
    const branch = ctx.sessionManager.getBranch();
    restorePlanState(branch, state);
    restoreGoalState(branch, state);
    planMode.refreshStatus(ctx);
    // Mount empty pi-kit-done slot before bg-tasks so it always renders above running tasks.
    updateDoneWidget(ctx, undefined);
    asyncBash.refreshStatus(ctx);
    goalMode.refreshStatus(ctx);
  };

  pi.on("agent_before_settle", (event) => {
    lastRunOutcome = event.outcome;
    lastRunGoalId = state.currentRunGoalId;
    return undefined;
  });

  pi.on("agent_settled", (event, ctx) => {
    const abortKind = state.bridgeAbortKind;
    remoteBridge.onAgentSettled(event, ctx);
    state.bridgeAbortKind = "none";
    if (abortKind === "stale_run") return;
    if (event.aborted) {
      resetTaskTiming(ctx);
      return;
    }
    const outcome = classifySettlement(state, event, ctx);
    if (outcome === "none") return;
    if (outcome === "done" && remoteBridge.hasPendingBgWake()) return;

    const now = Date.now();
    const clock = formatClockTime(now);
    const duration =
      taskStartedAt !== undefined ? ` · ${formatTaskDuration(now - taskStartedAt)}` : "";
    if (outcome === "waiting") {
      updateDoneWidget(ctx, { tone: "muted", text: `• waiting ${clock}${duration}` });
      return;
    }

    const isSameGoal = lastRunGoalId !== null && lastRunGoalId === state.goal.goalRunId;
    const runOutcome = lastRunOutcome;
    resetRunTracking();

    if (
      isSameGoal &&
      state.goal.status === "stopped" &&
      state.goal.stopReason === GOAL_STOP_REASON_USER
    ) {
      updateDoneWidget(ctx, undefined);
      return;
    }

    const banner: DoneBanner =
      runOutcome !== "completed" || (isSameGoal && state.goal.status === "stopped")
        ? { tone: "error", text: `✗ failed ${clock}${duration}` }
        : isSameGoal && state.goal.status === "exhausted"
          ? { tone: "warning", text: `! exhausted ${clock}${duration}` }
          : { tone: "muted", text: `✓ done ${clock}${duration}` };
    updateDoneWidget(ctx, banner);

    if (uiConfig.bell && process.stdout.isTTY) {
      process.stdout.write("\x07");
    }
  });

  pi.on("session_start", async (_event, ctx) => {
    state.shuttingDown = false;
    state.hostMode = ctx.mode;
    restoreBranch(ctx);
    if (uiConfigError && ctx.hasUI) {
      ctx.ui.notify(uiConfigError, "error");
    }
    if (bridgeConfigError && bridgeConfigError !== uiConfigError && ctx.hasUI) {
      ctx.ui.notify(bridgeConfigError, "error");
    }
    await remoteBridge.onSessionStart(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    restoreBranch(ctx);
    remoteBridge.onSessionTree(ctx);
  });

  pi.on("session_shutdown", async () => {
    state.shuttingDown = true;
    await remoteBridge.onSessionShutdown();
    resetRunTracking();
    doneBanner = undefined;
    unmountDoneWidget();
    asyncBash.disposeWidget();
    await asyncBash.manager.shutdown();
    state.bgTasks.clear();
    state.currentRunGoalId = null;
    state.currentRunBridgeTaskId = null;
    state.bridgeAbortKind = "none";
  });
}
