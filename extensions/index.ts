import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  decideGoalWake,
  GOAL_MODE_ENTRY_TYPE,
  restoreGoalState,
  serializeGoalEntry,
} from "./lib/goal-state.ts";
import { loadUiConfig, type UiConfig } from "./lib/pi-config.ts";
import { createRuntimeState, type RuntimeState } from "./lib/runtime-state.ts";
import { registerReadLineNumbers } from "./lib/read-line-numbers.ts";
import { formatClockTime, formatTaskDuration, truncateToWidth } from "./lib/tui-text.ts";
import { registerAsyncBash } from "./modules/async-bash.ts";
import { registerGoalMode } from "./modules/goal-mode.ts";
import { registerPlanMode, restorePlanState } from "./modules/plan-mode.ts";
import { registerCompactTools } from "./modules/compact-tools.ts";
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

export function shouldEmitCompletionBell(
  state: RuntimeState,
  event: { aborted: boolean },
  ctx: Pick<ExtensionContext, "mode" | "isIdle" | "hasPendingMessages">,
  isTTY: boolean,
): boolean {
  return isTTY && classifySettlement(state, event, ctx) === "done";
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

  let taskStartedAt: number | undefined;
  let doneWidgetText = "";
  let mountedDoneWidget:
    | { ui: ExtensionContext["ui"]; requestRender: () => void }
    | undefined;

  const disposeDoneWidget = (): void => {
    doneWidgetText = "";
    const current = mountedDoneWidget;
    mountedDoneWidget = undefined;
    current?.ui.setWidget(DONE_WIDGET_KEY, undefined);
  };

  const ensureDoneWidget = (ctx: ExtensionContext): boolean => {
    if (state.shuttingDown || ctx.mode !== "tui" || !ctx.hasUI) {
      if (mountedDoneWidget) disposeDoneWidget();
      return false;
    }
    if (mountedDoneWidget?.ui === ctx.ui) return true;
    if (mountedDoneWidget) {
      const previous = mountedDoneWidget;
      mountedDoneWidget = undefined;
      previous.ui.setWidget(DONE_WIDGET_KEY, undefined);
    }
    const ui = ctx.ui;
    ui.setWidget(
      DONE_WIDGET_KEY,
      (tui, theme) => {
        const record = { ui, requestRender: () => tui.requestRender() };
        mountedDoneWidget = record;
        return {
          render(width: number): string[] {
            if (doneWidgetText.length === 0 || width <= 0) return [];
            return [theme.fg("muted", truncateToWidth(doneWidgetText, Math.max(1, width)))];
          },
          invalidate(): void {},
          dispose(): void {
            if (mountedDoneWidget === record) mountedDoneWidget = undefined;
          },
        };
      },
      { placement: "aboveEditor" },
    );
    return mountedDoneWidget !== undefined;
  };

  const setDoneWidgetText = (text: string, ctx?: ExtensionContext): void => {
    if (doneWidgetText === text && (!ctx || text.length === 0 || mountedDoneWidget?.ui === ctx.ui)) {
      return;
    }
    doneWidgetText = text;
    if (text.length > 0 && ctx) {
      const wasMounted = mountedDoneWidget?.ui === ctx.ui;
      if (ensureDoneWidget(ctx) && wasMounted) {
        mountedDoneWidget?.requestRender();
      }
      return;
    }
    mountedDoneWidget?.requestRender();
  };

  // Append bundled engineering discipline into Pi's structured addendum section once per run
  // (deduplicated if already provided via ~/.pi/agent/APPEND_SYSTEM.md or --append-system-prompt;
  // byte-identical across turns to preserve provider prompt caching; isolated from --no-extensions subagents).
  pi.on("before_agent_start", (event) => {
    if (taskStartedAt === undefined) {
      taskStartedAt = Date.now();
    }
    setDoneWidgetText("");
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
  const planMode = registerPlanMode(pi, state);
  const asyncBash = registerAsyncBash(pi, state, {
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
  });
  registerSubagent(pi, state);
  const goalMode = registerGoalMode(pi, state);
  registerWebSearch(pi, state);
  registerReadLineNumbers(pi);
  registerCompactTools(pi, { enabled: uiConfig.compactTools });

  pi.on("agent_settled", (event, ctx) => {
    if (event.aborted) {
      taskStartedAt = undefined;
      setDoneWidgetText("");
      return;
    }
    const outcome = classifySettlement(state, event, ctx);
    if (outcome === "none") return;
    const now = Date.now();
    const duration =
      taskStartedAt !== undefined ? ` · ${formatTaskDuration(now - taskStartedAt)}` : "";
    const clock = formatClockTime(now);
    if (outcome === "waiting") {
      setDoneWidgetText(`• waiting ${clock}${duration}`, ctx);
      return;
    }
    taskStartedAt = undefined;
    setDoneWidgetText(`✓ done ${clock}${duration}`, ctx);
    if (uiConfig.bell && process.stdout.isTTY) {
      process.stdout.write("\x07");
    }
  });

  pi.on("session_start", (_event, ctx) => {
    state.shuttingDown = false;
    state.hostMode = ctx.mode;
    state.branchEpoch += 1;
    state.currentRunGoalId = null;
    taskStartedAt = undefined;
    setDoneWidgetText("");
    const branch = ctx.sessionManager.getBranch();
    restorePlanState(branch, state);
    restoreGoalState(branch, state);
    planMode.refreshStatus(ctx);
    // Mount empty pi-kit-done slot before bg-tasks so it always renders above running tasks.
    ensureDoneWidget(ctx);
    asyncBash.refreshStatus(ctx);
    goalMode.refreshStatus(ctx);
    if (uiConfigError && ctx.hasUI) {
      ctx.ui.notify(uiConfigError, "error");
    }
  });

  pi.on("session_tree", (_event, ctx) => {
    state.branchEpoch += 1;
    state.currentRunGoalId = null;
    taskStartedAt = undefined;
    setDoneWidgetText("");
    const branch = ctx.sessionManager.getBranch();
    restorePlanState(branch, state);
    restoreGoalState(branch, state);
    planMode.refreshStatus(ctx);
    ensureDoneWidget(ctx);
    asyncBash.refreshStatus(ctx);
    goalMode.refreshStatus(ctx);
  });

  pi.on("session_shutdown", async () => {
    state.shuttingDown = true;
    taskStartedAt = undefined;
    disposeDoneWidget();
    asyncBash.disposeWidget();
    await asyncBash.manager.shutdown();
    state.bgTasks.clear();
    state.currentRunGoalId = null;
  });
}
