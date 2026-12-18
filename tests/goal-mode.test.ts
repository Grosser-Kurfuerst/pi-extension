import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  consumeGoalTurn,
  decideGoalWake,
  DEFAULT_GOAL_MAX_TURNS,
  formatGoalExhaustedSummary,
  formatGoalTouchedHint,
  getRunningGoalBgTasks,
  GOAL_MODE_ENTRY_TYPE,
  GOAL_STOP_REASON_USER,
  isLongLivedMode,
  parseGoalCommandArgs,
  restoreGoalState,
  serializeGoalEntry,
  stopGoal,
} from "../extensions/lib/goal-state.ts";
import { createRuntimeState, type BgTaskSummary, type RuntimeState } from "../extensions/lib/runtime-state.ts";
import { registerGoalMode } from "../extensions/modules/goal-mode.ts";
import { registerPlanMode } from "../extensions/modules/plan-mode.ts";

function makeActiveGoalState(overrides?: Partial<RuntimeState["goal"]>): RuntimeState {
  const state = createRuntimeState();
  state.hostMode = "rpc";
  state.branchEpoch = 2;
  state.goal = {
    active: true,
    goalRunId: "goal-1",
    branchEpoch: 2,
    objective: "Fix parser bug and pass all tests",
    maxTurns: 3,
    usedTurns: 1,
    status: "active",
    phase: "running",
    inBeforeSettleToSettledGap: false,
    pendingBgWake: false,
    touchedFiles: new Set<string>(["src/a.ts"]),
    ...overrides,
  };
  return state;
}

function makeTask(overrides?: Partial<BgTaskSummary>): BgTaskSummary {
  return {
    id: "bg-1",
    command: "npm test",
    status: "completed",
    branchEpoch: 2,
    goalRunId: "goal-1",
    logPath: "/tmp/bg-1.log",
    exitCode: 0,
    ...overrides,
  };
}

describe("goal-state pure logic: command parsing, budget, wake truth table, restore, and summaries", () => {
  it("parses /goal start, --max-turns N / =N, status, stop, and rejects invalid arguments", () => {
    assert.deepEqual(parseGoalCommandArgs("status"), { kind: "status" });
    assert.deepEqual(parseGoalCommandArgs("  STOP "), { kind: "stop" });
    assert.deepEqual(parseGoalCommandArgs("Fix all lint warnings"), {
      kind: "start",
      objective: "Fix all lint warnings",
      maxTurns: DEFAULT_GOAL_MAX_TURNS,
    });
    assert.deepEqual(parseGoalCommandArgs("Fix tests --max-turns 5"), {
      kind: "start",
      objective: "Fix tests",
      maxTurns: 5,
    });
    assert.deepEqual(parseGoalCommandArgs("--max-turns=2 Refactor parser"), {
      kind: "start",
      objective: "Refactor parser",
      maxTurns: 2,
    });

    // Preserve multi-line formatting, indentation, and internal multiple spaces verbatim
    const pyObjective = 'Ensure this snippet passes:\n  def f():\n      return "a  b"';
    assert.deepEqual(parseGoalCommandArgs(pyObjective), {
      kind: "start",
      objective: pyObjective,
      maxTurns: DEFAULT_GOAL_MAX_TURNS,
    });
    assert.deepEqual(parseGoalCommandArgs(`--max-turns 4\n${pyObjective}`), {
      kind: "start",
      objective: pyObjective,
      maxTurns: 4,
    });
    assert.deepEqual(parseGoalCommandArgs(`${pyObjective}\n--max-turns=6`), {
      kind: "start",
      objective: pyObjective,
      maxTurns: 6,
    });
    assert.deepEqual(
      parseGoalCommandArgs('Fix  --max-turns 3  "a  b"\n  keep   indent'),
      {
        kind: "start",
        objective: 'Fix "a  b"\n  keep   indent',
        maxTurns: 3,
      },
    );
    assert.deepEqual(
      parseGoalCommandArgs('First line\n--max-turns 5\n  indented "a  b"'),
      {
        kind: "start",
        objective: 'First line\n  indented "a  b"',
        maxTurns: 5,
      },
    );

    assert.equal(parseGoalCommandArgs("").kind, "error");
    assert.equal(parseGoalCommandArgs("--max-turns 0 Fix").kind, "error");
    assert.equal(parseGoalCommandArgs("--max-turns abc Fix").kind, "error");
    assert.equal(parseGoalCommandArgs("--max-turns=5").kind, "error");
    assert.equal(parseGoalCommandArgs("Fix bug --max-turns=").kind, "error");
    assert.equal(parseGoalCommandArgs("--max-turns=").kind, "error");
    assert.equal(parseGoalCommandArgs("--max-turns 2 --max-turns=3 Fix").kind, "error");

    assert.equal(isLongLivedMode("tui"), true);
    assert.equal(isLongLivedMode("rpc"), true);
    assert.equal(isLongLivedMode("json"), false);
    assert.equal(isLongLivedMode("print"), false);
  });

  it("enforces decideGoalWake truth table across streaming, waiting_bg double completion, handoff gap, and inactive/cross-branch states", () => {
    // 1) Streaming phase="running": concurrent double completion -> both triggerTurn: false, zero budget charge
    const streamingState = makeActiveGoalState({ phase: "running", usedTurns: 1, maxTurns: 3 });
    assert.deepEqual(decideGoalWake({ record: makeTask({ id: "bg-1" }) }, streamingState), { triggerTurn: false });
    assert.deepEqual(decideGoalWake({ record: makeTask({ id: "bg-2" }) }, streamingState), { triggerTurn: false });
    assert.equal(streamingState.goal.usedTurns, 1);

    // 2) Steady-state waiting_bg: first completion consumes 1 turn & flips phase -> "running";
    //    concurrent second completion hits "running" -> triggerTurn: false (ZERO double-charge!)
    const waitState = makeActiveGoalState({ phase: "waiting_bg", usedTurns: 1, maxTurns: 3 });
    let commitCalls = 0;
    const d1 = decideGoalWake({ record: makeTask({ id: "bg-1" }) }, waitState, () => {
      commitCalls += 1;
    });
    assert.equal(d1.triggerTurn, true);
    assert.match(d1.extraNote ?? "", /turn 2\/3.*bg-1.*touched: src\/a\.ts/);
    assert.equal(waitState.goal.usedTurns, 2);
    assert.equal(waitState.goal.phase, "running");
    assert.equal(commitCalls, 1);

    const d2 = decideGoalWake({ record: makeTask({ id: "bg-2" }) }, waitState, () => {
      commitCalls += 1;
    });
    assert.deepEqual(d2, { triggerTurn: false });
    assert.equal(waitState.goal.usedTurns, 2);
    assert.equal(commitCalls, 1);

    // 3) Handoff gap (agent_before_settle -> agent_settled): defers to agent_settled reconciliation
    const gapState = makeActiveGoalState({
      phase: "waiting_bg",
      inBeforeSettleToSettledGap: true,
      usedTurns: 1,
      maxTurns: 3,
    });
    assert.deepEqual(decideGoalWake({ record: makeTask() }, gapState), { triggerTurn: false });
    assert.equal(gapState.goal.usedTurns, 1);

    // 4) Budget exhausted in waiting_bg -> triggerTurn: false
    const fullState = makeActiveGoalState({ phase: "waiting_bg", usedTurns: 3, maxTurns: 3 });
    assert.deepEqual(decideGoalWake({ record: makeTask() }, fullState), { triggerTurn: false });

    // 5) Stopped / mismatched goalRunId / cross-branch / non-long-lived / shuttingDown -> triggerTurn: false
    const stoppedState = makeActiveGoalState({ phase: "waiting_bg" });
    assert.equal(stopGoal(stoppedState.goal, GOAL_STOP_REASON_USER), true);
    assert.equal(serializeGoalEntry(stoppedState.goal).stopReason, "stopped by user");
    assert.deepEqual(decideGoalWake({ record: makeTask() }, stoppedState), { triggerTurn: false });

    const wrongGoalState = makeActiveGoalState({ phase: "waiting_bg" });
    assert.deepEqual(decideGoalWake({ record: makeTask({ goalRunId: "goal-old" }) }, wrongGoalState), {
      triggerTurn: false,
    });
    assert.deepEqual(decideGoalWake({ record: makeTask({ branchEpoch: 1 }) }, wrongGoalState), {
      triggerTurn: false,
    });

    const jsonState = makeActiveGoalState({ phase: "waiting_bg" });
    jsonState.hostMode = "json";
    assert.deepEqual(decideGoalWake({ record: makeTask() }, jsonState), { triggerTurn: false });

    // 6) Non-goal bg task: wakes when no goal is active, suppressed while a goal is active
    const noGoalState = createRuntimeState();
    noGoalState.hostMode = "rpc";
    noGoalState.branchEpoch = 2;
    assert.deepEqual(decideGoalWake({ record: makeTask({ goalRunId: undefined }) }, noGoalState), {
      triggerTurn: true,
    });
    assert.deepEqual(decideGoalWake({ record: makeTask({ goalRunId: undefined }) }, wrongGoalState), {
      triggerTurn: false,
    });

    // 7) Host busy during waiting_bg (e.g., independent extension run): defer wake without charging budget
    const busyHostState = makeActiveGoalState({ phase: "waiting_bg", usedTurns: 1, maxTurns: 3 });
    let busyCommitted = false;
    assert.deepEqual(
      decideGoalWake(
        { record: makeTask({ id: "bg-busy" }) },
        busyHostState,
        () => {
          busyCommitted = true;
        },
        { isHostIdle: false },
      ),
      { triggerTurn: false },
    );
    assert.equal(busyCommitted, false);
    assert.equal(busyHostState.goal.usedTurns, 1);
    assert.equal(busyHostState.goal.phase, "waiting_bg");
    assert.equal(busyHostState.goal.pendingBgWake, true);
  });

  it("formats touchedFiles anchor (capped at 8) and honest exhausted summary, and restores historical active snapshots as stopped", () => {
    const files = new Set(Array.from({ length: 10 }, (_, i) => `src/f${i + 1}.ts`));
    const hint = formatGoalTouchedHint(files, 8);
    assert.equal(
      hint,
      " | touched: src/f1.ts, src/f2.ts, src/f3.ts, src/f4.ts, src/f5.ts, src/f6.ts, src/f7.ts, src/f8.ts (+2 more)",
    );
    assert.equal(formatGoalTouchedHint(new Set()), "");

    const state = makeActiveGoalState({ usedTurns: 2, maxTurns: 2 });
    state.bgTasks.set("bg-1", makeTask({ id: "bg-1", status: "running" }));
    assert.equal(getRunningGoalBgTasks(state).length, 1);

    const summary = formatGoalExhaustedSummary(state);
    assert.match(summary, /2\/2 turns used/);
    assert.match(summary, /Fix parser bug/);
    assert.match(summary, /src\/a\.ts/);
    assert.match(summary, /bg-1\(running\)/);
    assert.match(summary, /goal_complete was not called/);

    // Persist an active snapshot, then restore in a fresh state -> converges to inactive stopped preserving history
    const activeSnapshot = {
      type: "custom",
      customType: GOAL_MODE_ENTRY_TYPE,
      data: serializeGoalEntry(state.goal),
    };
    const restored = createRuntimeState();
    restored.branchEpoch = 5;
    restoreGoalState([activeSnapshot], restored);
    assert.equal(restored.goal.active, false);
    assert.equal(restored.goal.status, "stopped");
    assert.equal(restored.goal.phase, "idle");
    assert.equal(restored.goal.usedTurns, 2);
    assert.equal(restored.goal.maxTurns, 2);
    assert.equal(restored.goal.objective, "Fix parser bug and pass all tests");
    assert.match(restored.goal.stopReason ?? "", /interrupted by reload or branch switch/);
  });

  it("enforces /plan <-> /goal mutual exclusion and waiting_bg user guidance turn consumption via module handlers", async () => {
    const state = createRuntimeState();
    state.hostMode = "rpc";
    state.branchEpoch = 1;

    const commands = new Map<string, (args: string, ctx: any) => unknown>();
    const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
    const appended: Array<{ type: string; data: unknown }> = [];
    const notifications: Array<{ msg: string; level: string }> = [];
    const sentMessages: Array<{ msg: any; opts: any }> = [];

    const fakePi = {
      registerCommand(name: string, def: { handler: (args: string, ctx: any) => unknown }) {
        commands.set(name, def.handler);
      },
      registerTool() {},
      on(event: string, fn: (event: any, ctx: any) => any) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      appendEntry(type: string, data: unknown) {
        appended.push({ type, data });
      },
      sendMessage(msg: any, opts: any) {
        sentMessages.push({ msg, opts });
      },
    };

    registerPlanMode(fakePi as any, state);
    registerGoalMode(fakePi as any, state);

    const ctx = {
      mode: "rpc",
      hasUI: true,
      isIdle: () => true,
      model: { provider: "mock", id: "m1" },
      sessionManager: { getBranch: () => [] },
      ui: {
        setStatus() {},
        notify(msg: string, level: string) {
          notifications.push({ msg, level });
        },
      },
    };

    // 1) /plan on blocks /goal start
    await commands.get("plan")!("on", ctx);
    assert.equal(state.plan.active, true);
    await commands.get("goal")!("Ship feature --max-turns 2", ctx);
    assert.equal(state.goal.active, false);
    assert.ok(notifications.some((n) => /Cannot start \/goal while \/plan/.test(n.msg)));

    // 2) /plan off -> /goal start -> /plan on is blocked while goal is active
    await commands.get("plan")!("off", ctx);
    await commands.get("goal")!("Ship feature --max-turns 3", ctx);
    assert.equal(state.goal.active, true);
    assert.equal(state.goal.phase, "starting");
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0]!.msg.content, /end your turn without polling/i);

    await commands.get("plan")!("on", ctx);
    assert.equal(state.plan.active, false);
    assert.ok(notifications.some((n) => /Cannot enable \/plan while \/goal is active/.test(n.msg)));

    // 3) Simulate goal-start before_agent_start -> turn 1/3, then waiting_bg, then manual user guidance -> turn 2/3
    const beforeStartHandlers = handlers.get("before_agent_start") ?? [];
    for (const h of beforeStartHandlers) {
      h({ messageType: "custom", message: sentMessages[0]!.msg }, ctx);
    }
    assert.equal(state.goal.usedTurns, 1);
    assert.equal(state.goal.phase, "running");
    assert.equal(state.currentRunGoalId, state.goal.goalRunId);

    // Move to waiting_bg and simulate user manual message
    state.goal.phase = "waiting_bg";
    state.goal.touchedFiles.add("src/main.ts");
    state.currentRunGoalId = null;

    let guidanceReturn: any;
    for (const h of beforeStartHandlers) {
      const r = h({ messageType: "user", prompt: "Also handle empty input" }, ctx);
      if (r) guidanceReturn = r;
    }
    assert.equal(state.goal.active, true);
    assert.equal(state.goal.usedTurns, 2);
    assert.equal(state.goal.phase, "running");
    assert.equal(state.currentRunGoalId, state.goal.goalRunId);
    assert.match(
      guidanceReturn?.message?.content ?? "",
      /turn 2\/3 \(user guidance\): incorporate this guidance alongside the original objective.*touched: src\/main\.ts/,
    );

    // Verify consumeGoalTurn respects remaining budget
    assert.deepEqual(consumeGoalTurn(state.goal), { allowed: true, turnNumber: 3 });
    assert.deepEqual(consumeGoalTurn(state.goal), { allowed: false, turnNumber: 3 });
  });

  it("guards goal_complete, agent_before_settle, and agent_settled by currentRunGoalId, exercises normal continuation, and reconciles handoff gap & busy-host deferred wake", async () => {
    const state = createRuntimeState();
    state.hostMode = "rpc";
    state.branchEpoch = 1;

    const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
    const tools = new Map<string, any>();
    const sentMessages: Array<{ msg: any; opts: any }> = [];
    const fakePi = {
      registerCommand() {},
      registerTool(def: any) {
        tools.set(def.name, def);
      },
      on(event: string, fn: (event: any, ctx: any) => any) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      appendEntry() {},
      sendMessage(msg: any, opts: any) {
        sentMessages.push({ msg, opts });
      },
    };

    registerGoalMode(fakePi as any, state);
    const ctx = { mode: "rpc", hasUI: false, isIdle: () => true };

    const beforeSettle = handlers.get("agent_before_settle")![0]!;
    const settled = handlers.get("agent_settled")![0]!;
    const goalCompleteTool = tools.get("goal_complete")!;

    // 1) Active goal in waiting_bg: unrelated run (currentRunGoalId = null) MUST NOT complete or disturb goal!
    state.goal = {
      active: true,
      goalRunId: "goal-run-1",
      branchEpoch: 1,
      objective: "Keep waiting",
      maxTurns: 3,
      usedTurns: 1,
      status: "active",
      phase: "waiting_bg",
      inBeforeSettleToSettledGap: false,
      pendingBgWake: false,
      touchedFiles: new Set(["src/x.ts"]),
    };
    state.currentRunGoalId = null;

    const unrelatedComplete = await goalCompleteTool.execute(
      "tc-unrelated",
      { summary: "Hijacked", evidence: "Unrelated run" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(unrelatedComplete.isError, true);
    assert.match(unrelatedComplete.content[0].text, /does not own the active \/goal/i);
    assert.equal(state.goal.active, true);
    assert.equal(state.goal.status, "active");
    assert.equal(state.goal.completionSummary, undefined);

    assert.equal(beforeSettle({ outcome: "error", entries: [], continue: false }, ctx), undefined);
    assert.equal(beforeSettle({ outcome: "completed", entries: [], continue: false }, ctx), undefined);
    settled({ aborted: true }, ctx);
    assert.equal(state.goal.active, true);
    assert.equal(state.goal.phase, "waiting_bg");
    assert.equal(state.goal.usedTurns, 1);

    // 1b) Unrelated run settling AFTER a goal bg task finished while host was busy (pendingBgWake=true)
    //     -> dispatches goal-wake cleanly and charges exactly 1 turn!
    state.goal.pendingBgWake = true;
    settled({ aborted: false }, ctx);
    assert.equal(state.goal.usedTurns, 2);
    assert.equal(state.goal.phase, "running");
    assert.equal(state.goal.pendingBgWake, false);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0]!.msg.customType, "goal-wake");
    assert.match(sentMessages[0]!.msg.content, /turn 2\/3.*touched: src\/x\.ts/);

    // Reset back to turn 1 for subsequent unit checks
    state.goal.usedTurns = 1;
    sentMessages.length = 0;

    // 2) Normal continuation (no running bg tasks, matching currentRunGoalId): continue: true + goal-continue + touched anchor
    state.goal.phase = "running";
    state.currentRunGoalId = "goal-run-1";
    const contRes = beforeSettle({ outcome: "completed", entries: [], continue: false }, ctx);
    assert.equal(contRes.continue, true);
    assert.equal(state.goal.usedTurns, 2);
    assert.equal(contRes.entries.length, 1);
    assert.equal(contRes.entries[0].customType, "goal-continue");
    assert.match(contRes.entries[0].content, /turn 2\/3.*touched: src\/x\.ts/);

    // 3) Handoff gap reconciliation in agent_settled: budget remains (2/3) -> emits goal-wake and consumes turn 3/3
    state.goal.phase = "waiting_bg";
    state.goal.inBeforeSettleToSettledGap = true;
    state.currentRunGoalId = "goal-run-1";
    settled({ aborted: false }, ctx);
    assert.equal(state.goal.usedTurns, 3);
    assert.equal(state.goal.phase, "running");
    assert.equal(state.goal.inBeforeSettleToSettledGap, false);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0]!.msg.customType, "goal-wake");
    assert.match(sentMessages[0]!.msg.content, /turn 3\/3.*touched: src\/x\.ts/);

    // 4) Handoff gap reconciliation when budget is already full (3/3) -> converges to exhausted
    state.goal.phase = "waiting_bg";
    state.goal.inBeforeSettleToSettledGap = true;
    state.currentRunGoalId = "goal-run-1";
    settled({ aborted: false }, ctx);
    assert.equal(state.goal.active, false);
    assert.equal(state.goal.status, "exhausted");
    assert.equal(state.goal.phase, "idle");
    assert.equal(sentMessages.length, 1);
  });
});
