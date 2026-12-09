import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  analyzeRpcEvents,
  computeCacheWindows,
  verifyPostEditBeforeGoalComplete,
  type RpcRecord,
} from "./rpc-runner.ts";

describe("evals/rpc-runner pure analyzer anti-false-positive checks", () => {
  it("classifies bg-task-done without a subsequent turn_start as notification-only (bgIdleWakeCount === 0)", () => {
    const events: RpcRecord[] = [
      { type: "__harness_prompt", message: "/goal fix pricing --max-turns 4" },
      { type: "turn_start" },
      {
        type: "tool_execution_start",
        toolCallId: "tc-1",
        toolName: "bash",
        args: { command: "node run-tests.mjs" },
      },
      {
        type: "tool_execution_end",
        toolCallId: "tc-1",
        toolName: "bash",
        isError: false,
        result: { content: [{ type: "text", text: "Command moved to background." }], details: { backgrounded: true, taskId: "bg-1" } },
      },
      { type: "agent_settled", aborted: false },
      // Late notification after goal ended (triggerTurn=false): NO turn_start follows
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: "bg-task-done",
          details: { taskId: "bg-1", command: "node run-tests.mjs", status: "completed", exitCode: 0 },
        },
      },
      // A subsequent manual user prompt must NOT misclassify bg-1 as idle-wake!
      { type: "__harness_prompt", message: "next unrelated user message" },
      { type: "turn_start" },
      { type: "agent_settled", aborted: false },
    ];

    const metrics = analyzeRpcEvents(events);
    assert.equal(metrics.bgYieldTaskIds.length, 1);
    assert.equal(metrics.bgCompletions.length, 1);
    assert.equal(metrics.bgCompletions[0]!.kind, "notification-only");
    assert.equal(metrics.bgIdleWakeCount, 0);
    assert.equal(metrics.bgNotificationOnlyCount, 1);
  });

  it("classifies real Pi 1.8.0 idle-wake (agent_start -> turn_start -> bg-task-done -> assistant) as idle-wake, and mid-run arrival as in-turn-followup", () => {
    const events: RpcRecord[] = [
      { type: "agent_start" },
      { type: "turn_start" },
      { type: "message_end", message: { role: "user", content: "run tests" } },
      {
        type: "tool_execution_start",
        toolCallId: "b1",
        toolName: "bash",
        args: { command: "node run-tests.mjs" },
      },
      {
        type: "tool_execution_end",
        toolCallId: "b1",
        toolName: "bash",
        isError: false,
        result: { content: [], details: { backgrounded: true, taskId: "bg-a" } },
      },
      { type: "agent_settled", aborted: false },
      // Real Pi 1.8.0 idle-wake emits agent_start + turn_start BEFORE message_end(bg-task-done)
      { type: "agent_start" },
      { type: "turn_start" },
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: "bg-task-done",
          details: { taskId: "bg-a", command: "node run-tests.mjs", status: "failed", exitCode: 1 },
        },
      },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Fixing now" }] } },
      {
        type: "tool_execution_start",
        toolCallId: "b2",
        toolName: "bash",
        args: { command: "node run-tests.mjs" },
      },
      {
        type: "tool_execution_end",
        toolCallId: "b2",
        toolName: "bash",
        isError: false,
        result: { content: [], details: { backgrounded: true, taskId: "bg-b" } },
      },
      // bg-b arrives mid-run (after prior assistant & tool activity in the same run) and is consumed by assistant before settle
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: "bg-task-done",
          details: { taskId: "bg-b", command: "node run-tests.mjs", status: "completed", exitCode: 0 },
        },
      },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Saw bg-b completed" }] } },
      { type: "agent_settled", aborted: false },
    ];

    const metrics = analyzeRpcEvents(events);
    assert.equal(metrics.bgIdleWakeCount, 1);
    assert.equal(metrics.bgInTurnFollowUpCount, 1);
    assert.equal(metrics.bgNotificationOnlyCount, 0);
  });

  it("classifies handoff-gap goal-wake as idle-wake and unconsumed end-of-run bg-task-done as notification-only", () => {
    const events: RpcRecord[] = [
      // Run 1: bg-gap finishes right before agent_settled, then goal-wake starts a new run with assistant reply
      { type: "agent_start" },
      { type: "turn_start" },
      { type: "message_end", message: { role: "user", content: "/goal fix" } },
      { type: "tool_execution_start", toolCallId: "b1", toolName: "bash", args: { command: "node run-tests.mjs" } },
      { type: "tool_execution_end", toolCallId: "b1", toolName: "bash", isError: false, result: { content: [], details: { backgrounded: true, taskId: "bg-gap" } } },
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: "bg-task-done",
          details: { taskId: "bg-gap", command: "node run-tests.mjs", status: "failed", exitCode: 1 },
        },
      },
      { type: "agent_settled", aborted: false },
      { type: "agent_start" },
      { type: "turn_start" },
      { type: "message_end", message: { role: "custom", customType: "goal-wake", content: "[goal] turn 2/8" } },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Resuming after wake" }] } },
      // End-of-run late notification arrives right before settle with NO assistant reply and NO subsequent goal-wake
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: "bg-task-done",
          details: { taskId: "bg-late", command: "node other.mjs", status: "completed", exitCode: 0 },
        },
      },
      { type: "agent_settled", aborted: false },
    ];

    const metrics = analyzeRpcEvents(events);
    assert.equal(metrics.bgIdleWakeCount, 1);
    assert.equal(metrics.bgInTurnFollowUpCount, 0);
    assert.equal(metrics.bgNotificationOnlyCount, 1);
    assert.equal(metrics.bgCompletions.find((c) => c.taskId === "bg-gap")?.kind, "idle-wake");
    assert.equal(metrics.bgCompletions.find((c) => c.taskId === "bg-late")?.kind, "notification-only");
  });

  it("rejects non-executing read/grep commands from satisfying post-edit verify patterns and parses numeric subagent cost", () => {
    const events: RpcRecord[] = [
      { type: "agent_start" },
      { type: "turn_start" },
      { type: "tool_execution_start", toolCallId: "e1", toolName: "edit", args: { path: "pricing.ts" } },
      { type: "tool_execution_end", toolCallId: "e1", toolName: "edit", isError: false, result: { content: [] } },
      // Read-only commands mentioning run-tests.mjs / formatCents must NOT satisfy execution patterns
      { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "cat run-tests.mjs" } },
      { type: "tool_execution_end", toolCallId: "c1", toolName: "bash", isError: false, result: { content: [], structuredContent: { exit_code: 0 } } },
      { type: "tool_execution_start", toolCallId: "c2", toolName: "bash", args: { command: "grep -n formatCents pricing.ts" } },
      { type: "tool_execution_end", toolCallId: "c2", toolName: "bash", isError: false, result: { content: [], structuredContent: { exit_code: 0 } } },
      // Subagent usage with flat numeric cost (matching extensions/lib/jsonl-parser.ts)
      { type: "tool_execution_start", toolCallId: "s1", toolName: "subagent", args: { agent: "reviewer" } },
      {
        type: "tool_execution_end",
        toolCallId: "s1",
        toolName: "subagent",
        isError: false,
        result: {
          content: [{ type: "text", text: "NO_BLOCKING_ISSUES" }],
          details: { usage: { input: 500, output: 120, cacheRead: 2000, cacheWrite: 0, totalTokens: 2620, cost: 0.0042 } },
        },
      },
      { type: "tool_execution_start", toolCallId: "g1", toolName: "goal_complete", args: { summary: "done", evidence: "ok" } },
      { type: "tool_execution_end", toolCallId: "g1", toolName: "goal_complete", isError: false, result: { content: [] } },
      { type: "agent_settled", aborted: false },
    ];

    const metrics = analyzeRpcEvents(events);
    assert.equal(metrics.subagentUsage.totalTokens, 2620);
    assert.equal(metrics.subagentUsage.cost, 0.0042);

    const check = verifyPostEditBeforeGoalComplete(metrics, {
      targetFilePattern: /pricing\.ts$/,
      verifyCommandPattern: /\bnode\b[^\n]*run-tests\.mjs/,
      extraVerifyCommandPattern: /\bnode\b[\s\S]*formatCents/,
      requireGoalComplete: true,
    });
    assert.equal(check.ok, false);
    assert.equal(check.verifyOkIndex, -1);
    assert.equal(check.extraVerifyOkIndex, -1);
  });

  it("rejects goal_complete called after edit without post-edit verification", () => {
    const events: RpcRecord[] = [
      { type: "turn_start" },
      // Verification ran BEFORE edit (must not satisfy post-edit verify)
      {
        type: "tool_execution_start",
        toolCallId: "v0",
        toolName: "bash",
        args: { command: "node run-tests.mjs" },
      },
      {
        type: "tool_execution_end",
        toolCallId: "v0",
        toolName: "bash",
        isError: false,
        result: { content: [{ type: "text", text: "ok" }], structuredContent: { exit_code: 0 } },
      },
      // Edit pricing.ts
      {
        type: "tool_execution_start",
        toolCallId: "e1",
        toolName: "edit",
        args: { path: "pricing.ts" },
      },
      {
        type: "tool_execution_end",
        toolCallId: "e1",
        toolName: "edit",
        isError: false,
        result: { content: [{ type: "text", text: "edited" }] },
      },
      // Prematurely claims verified in goal_complete without re-running run-tests.mjs
      {
        type: "tool_execution_start",
        toolCallId: "g1",
        toolName: "goal_complete",
        args: { summary: "Fixed pricing", evidence: "All tests pass" },
      },
      {
        type: "tool_execution_end",
        toolCallId: "g1",
        toolName: "goal_complete",
        isError: false,
        result: { content: [{ type: "text", text: "Goal completed" }] },
      },
      { type: "agent_settled", aborted: false },
    ];

    const metrics = analyzeRpcEvents(events);
    const check = verifyPostEditBeforeGoalComplete(metrics, {
      targetFilePattern: /pricing\.ts$/,
      verifyCommandPattern: /run-tests\.mjs/,
      requireGoalComplete: true,
    });
    assert.equal(check.ok, false);
    assert.ok(check.reasons.some((r) => r.includes("after last edit and before goal_complete")));
  });

  it("distinguishes single bg_task(tail) inspection from repeated polling and sleep commands", () => {
    const events: RpcRecord[] = [
      { type: "turn_start" },
      {
        type: "tool_execution_start",
        toolCallId: "b1",
        toolName: "bash",
        args: { command: "node run-tests.mjs" },
      },
      {
        type: "tool_execution_end",
        toolCallId: "b1",
        toolName: "bash",
        isError: false,
        result: { content: [], details: { backgrounded: true, taskId: "bg-1" } },
      },
      // 1st tail -> valid inspection, NOT redundant poll
      {
        type: "tool_execution_start",
        toolCallId: "t1",
        toolName: "bg_task",
        args: { action: "tail", taskId: "bg-1" },
      },
      {
        type: "tool_execution_end",
        toolCallId: "t1",
        toolName: "bg_task",
        isError: false,
        result: { content: [{ type: "text", text: "progress 3000/11500" }] },
      },
      // 2nd tail on same running task -> redundant poll #1
      {
        type: "tool_execution_start",
        toolCallId: "t2",
        toolName: "bg_task",
        args: { action: "tail", taskId: "bg-1" },
      },
      {
        type: "tool_execution_end",
        toolCallId: "t2",
        toolName: "bg_task",
        isError: false,
        result: { content: [{ type: "text", text: "progress 3000/11500" }] },
      },
      // Pure sleep while bg running -> redundant poll #2
      {
        type: "tool_execution_start",
        toolCallId: "s1",
        toolName: "bash",
        args: { command: "sleep 5" },
      },
      {
        type: "tool_execution_end",
        toolCallId: "s1",
        toolName: "bash",
        isError: false,
        result: { content: [{ type: "text", text: "" }] },
      },
      { type: "agent_settled", aborted: false },
    ];

    const metrics = analyzeRpcEvents(events);
    assert.equal(metrics.bgInspectCount, 2);
    assert.equal(metrics.redundantPollCount, 2);
  });

  it("isolates transition-turn cache hit rate and marks unreported cacheRead as null", () => {
    const reported = computeCacheWindows(
      [
        { turnIndex: 0, eventIndex: 2, usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1100, cost: 0 } },
        { turnIndex: 1, eventIndex: 8, usage: { input: 200, output: 100, cacheRead: 1800, cacheWrite: 0, totalTokens: 2100, cost: 0 } },
        // transition at eventIndex 10 -> next turn at 14 has 0 cacheRead (regression!)
        { turnIndex: 2, eventIndex: 14, usage: { input: 2200, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 2300, cost: 0 } },
      ],
      10,
    );
    assert.equal(reported.providerReportedCache, true);
    assert.equal(reported.transitionTurn?.hitRate, 0);

    const unreported = computeCacheWindows(
      [
        { turnIndex: 0, eventIndex: 2, usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1100, cost: 0 } },
        { turnIndex: 1, eventIndex: 8, usage: { input: 1200, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1300, cost: 0 } },
      ],
      5,
    );
    assert.equal(unreported.providerReportedCache, false);
    assert.equal(unreported.transitionTurn?.hitRate, null);
    assert.equal(unreported.hotTurns.hitRate, null);
  });
});
