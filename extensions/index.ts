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

export function shouldEmitCompletionBell(
  state: RuntimeState,
  event: { aborted: boolean },
  ctx: Pick<ExtensionContext, "mode" | "isIdle" | "hasPendingMessages">,
  isTTY: boolean,
): boolean {
  if (state.shuttingDown || event.aborted) return false;
  if (ctx.mode !== "tui" || !isTTY) return false;
  if (state.goal.active || !ctx.isIdle() || ctx.hasPendingMessages()) return false;
  for (const task of state.bgTasks.values()) {
    if (
      task.status === "running" &&
      task.branchEpoch === state.branchEpoch &&
      !task.goalRunId
    ) {
      return false;
    }
  }
  return true;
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

  // Append bundled engineering discipline into Pi's structured addendum section once per run
  // (deduplicated if already provided via ~/.pi/agent/APPEND_SYSTEM.md or --append-system-prompt;
  // byte-identical across turns to preserve provider prompt caching; isolated from --no-extensions subagents).
  pi.on("before_agent_start", (event) => {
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

  if (uiConfig.bell) {
    pi.on("agent_settled", (event, ctx) => {
      if (shouldEmitCompletionBell(state, event, ctx, Boolean(process.stdout.isTTY))) {
        process.stdout.write("\x07");
      }
    });
  }

  pi.on("session_start", (_event, ctx) => {
    state.shuttingDown = false;
    state.hostMode = ctx.mode;
    state.branchEpoch += 1;
    state.currentRunGoalId = null;
    const branch = ctx.sessionManager.getBranch();
    restorePlanState(branch, state);
    restoreGoalState(branch, state);
    planMode.refreshStatus(ctx);
    asyncBash.refreshStatus(ctx);
    goalMode.refreshStatus(ctx);
    if (uiConfigError && ctx.hasUI) {
      ctx.ui.notify(uiConfigError, "error");
    }
  });

  pi.on("session_tree", (_event, ctx) => {
    state.branchEpoch += 1;
    state.currentRunGoalId = null;
    const branch = ctx.sessionManager.getBranch();
    restorePlanState(branch, state);
    restoreGoalState(branch, state);
    planMode.refreshStatus(ctx);
    asyncBash.refreshStatus(ctx);
    goalMode.refreshStatus(ctx);
  });

  pi.on("session_shutdown", async () => {
    state.shuttingDown = true;
    asyncBash.disposeWidget();
    await asyncBash.manager.shutdown();
    state.bgTasks.clear();
    state.currentRunGoalId = null;
  });
}
