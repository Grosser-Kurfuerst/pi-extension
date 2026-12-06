import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  decideGoalWake,
  GOAL_MODE_ENTRY_TYPE,
  restoreGoalState,
  serializeGoalEntry,
} from "./lib/goal-state.ts";
import { createRuntimeState } from "./lib/runtime-state.ts";
import { registerAsyncBash } from "./modules/async-bash.ts";
import { registerGoalMode } from "./modules/goal-mode.ts";
import { registerPlanMode, restorePlanState } from "./modules/plan-mode.ts";
import { registerSubagent } from "./modules/subagent.ts";
import { registerWebSearch } from "./modules/web-search.ts";

export default function (pi: ExtensionAPI): void {
  const state = createRuntimeState();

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
    await asyncBash.manager.shutdown();
    state.bgTasks.clear();
    state.currentRunGoalId = null;
  });
}
