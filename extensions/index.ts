import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createRuntimeState } from "./lib/runtime-state.ts";
import { registerAsyncBash } from "./modules/async-bash.ts";
import { registerPlanMode, restorePlanState } from "./modules/plan-mode.ts";
import { registerSubagent } from "./modules/subagent.ts";

export default function (pi: ExtensionAPI): void {
  const state = createRuntimeState();

  // Fixed registration order to preserve deterministic hook precedence and tool declarations.
  const planMode = registerPlanMode(pi, state);
  const asyncBash = registerAsyncBash(pi, state);
  registerSubagent(pi, state);

  pi.on("session_start", (_event, ctx) => {
    state.shuttingDown = false;
    state.hostMode = ctx.mode;
    state.branchEpoch += 1;
    state.currentRunGoalId = null;
    restorePlanState(ctx.sessionManager.getBranch(), state);
    planMode.refreshStatus(ctx);
    asyncBash.refreshStatus(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    state.branchEpoch += 1;
    state.currentRunGoalId = null;
    restorePlanState(ctx.sessionManager.getBranch(), state);
    planMode.refreshStatus(ctx);
    asyncBash.refreshStatus(ctx);
  });

  pi.on("session_shutdown", async () => {
    state.shuttingDown = true;
    await asyncBash.manager.shutdown();
    state.bgTasks.clear();
    state.currentRunGoalId = null;
  });
}
