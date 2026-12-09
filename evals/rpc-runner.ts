import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ThinkingLevel, ToolCallRecord, UsageTotals } from "./pi-runner.ts";

export interface RpcRecord {
  type?: string;
  id?: string;
  command?: string;
  success?: boolean;
  data?: Record<string, unknown>;
  error?: string;
  [key: string]: unknown;
}

export interface PiRpcStartOptions {
  cwd: string;
  model: string;
  thinking?: ThinkingLevel;
  extensions: string[];
  appendSystemPrompt?: string;
  noContextFiles?: boolean;
  env?: Record<string, string>;
}

export type BgCompletionKind = "idle-wake" | "in-turn-followup" | "notification-only";

export interface BgCompletionRecord {
  taskId: string;
  command: string;
  status: string;
  exitCode: number | null;
  eventIndex: number;
  kind: BgCompletionKind;
}

export interface IndexedToolCall extends ToolCallRecord {
  startEventIndex: number;
  endEventIndex: number;
  details?: Record<string, unknown>;
  structuredContent?: Record<string, unknown>;
}

export interface GoalStatusRecord {
  status: string;
  phase: string;
  active: boolean;
  usedTurns?: number;
  maxTurns?: number;
  eventIndex: number;
}

export interface GoalCompleteCallRecord {
  summary: string;
  evidence: string;
  isError: boolean;
  eventIndex: number;
}

export interface CacheWindowStats {
  input: number;
  cacheRead: number;
  hitRate: number | null;
}

export interface IndexedTurnUsage {
  turnIndex: number;
  eventIndex: number;
  usage: UsageTotals;
}

export interface RpcRunMetrics {
  durationMs: number;
  turns: number;
  settledCount: number;
  usage: UsageTotals;
  turnUsage: IndexedTurnUsage[];
  subagentUsage: UsageTotals;
  toolCalls: IndexedToolCall[];
  bgYieldTaskIds: string[];
  bgCompletions: BgCompletionRecord[];
  bgIdleWakeCount: number;
  bgInTurnFollowUpCount: number;
  bgNotificationOnlyCount: number;
  bgInspectCount: number;
  redundantPollCount: number;
  planModeEvents: Array<{ active: boolean; eventIndex: number }>;
  goalStatuses: GoalStatusRecord[];
  goalCompleteCalls: GoalCompleteCallRecord[];
  customMessageTypes: Array<{ customType: string; eventIndex: number }>;
  allAssistantText: string;
  finalText: string;
  errors: string[];
  parseErrors: number;
  stderr: string;
}

export interface PostEditVerifyOptions {
  targetFilePattern: RegExp;
  verifyCommandPattern: RegExp;
  extraVerifyCommandPattern?: RegExp;
  requireGoalComplete?: boolean;
}

export interface PostEditVerifyCheck {
  ok: boolean;
  lastEditIndex: number;
  verifyOkIndex: number;
  extraVerifyOkIndex: number;
  goalCompleteIndex: number;
  reasons: string[];
}

function emptyUsage(): UsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
}

function readUsage(raw: unknown): UsageTotals {
  const u = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const input = num(u.input);
  const output = num(u.output);
  const cacheRead = num(u.cacheRead);
  const cacheWrite = num(u.cacheWrite);
  const totalTokens = num(u.totalTokens) || input + output + cacheRead + cacheWrite;
  let cost = 0;
  if (typeof u.cost === "number" && Number.isFinite(u.cost)) {
    cost = u.cost;
  } else if (u.cost && typeof u.cost === "object") {
    const costObj = u.cost as Record<string, unknown>;
    cost =
      num(costObj.total) ||
      num(costObj.input) + num(costObj.output) + num(costObj.cacheRead) + num(costObj.cacheWrite);
  }
  return { input, output, cacheRead, cacheWrite, totalTokens, cost };
}

function addUsage(acc: UsageTotals, delta: UsageTotals): void {
  acc.input += delta.input;
  acc.output += delta.output;
  acc.cacheRead += delta.cacheRead;
  acc.cacheWrite += delta.cacheWrite;
  acc.totalTokens += delta.totalTokens;
  acc.cost += delta.cost;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("\n");
}

/**
 * Pure event-stream analyzer for Pi RPC sessions.
 * Separates background completion notifications from real wakeups, distinguishes single
 * progress inspection from redundant polling/sleep, and tracks indexed tool/usage history.
 */
export function analyzeRpcEvents(
  events: readonly RpcRecord[],
  meta: { durationMs?: number; parseErrors?: number; stderr?: string } = {},
): RpcRunMetrics {
  const usage = emptyUsage();
  const subagentUsage = emptyUsage();
  const turnUsage: IndexedTurnUsage[] = [];
  const toolCalls: IndexedToolCall[] = [];
  const pendingTools = new Map<string, IndexedToolCall>();
  const bgYieldTaskIds: string[] = [];
  const bgYieldCommandByTask = new Map<string, string>();
  const bgCompletions: BgCompletionRecord[] = [];
  const seenBgCompletedTaskIds = new Set<string>();
  const planModeEvents: Array<{ active: boolean; eventIndex: number }> = [];
  const goalStatuses: GoalStatusRecord[] = [];
  const goalCompleteCalls: GoalCompleteCallRecord[] = [];
  const customMessageTypes: Array<{ customType: string; eventIndex: number }> = [];
  const assistantTexts: string[] = [];
  const errors: string[] = [];

  // Running background tasks & inspection tracking for redundantPollCount
  const runningBgTasks = new Set<string>();
  const inspectCountByTask = new Map<string, number>();
  const lastInspectTextByTask = new Map<string, string>();

  let turns = 0;
  let settledCount = 0;
  let finalText = "";
  let inAgentRun = false;
  let runHasPriorWork = false;
  let bgInspectCount = 0;
  let redundantPollCount = 0;

  // Record host run state at each bg-task-done event index for pass-2 wakeup classification.
  // Note: In Pi 1.8.0 RPC, an idle-wake triggered by sendMessage({ triggerTurn: true }) emits:
  //   agent_start -> turn_start -> message_start(bg-task-done) -> message_end(bg-task-done) -> assistant
  // so `inAgentRun && !runHasPriorWork` identifies an idle-wake initiated by bg-task-done itself.
  const rawBgDone: Array<{
    taskId: string;
    command: string;
    status: string;
    exitCode: number | null;
    eventIndex: number;
    inAgentRun: boolean;
    runHasPriorWork: boolean;
  }> = [];

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    const type = ev.type;

    if (type === "agent_start") {
      inAgentRun = true;
      runHasPriorWork = false;
      continue;
    }

    if (type === "turn_start") {
      inAgentRun = true;
      turns += 1;
      continue;
    }

    if (type === "agent_settled") {
      inAgentRun = false;
      runHasPriorWork = false;
      settledCount += 1;
      if (ev.aborted) errors.push("agent_settled(aborted=true)");
      continue;
    }

    if (type === "message_update") {
      const sub = ev.assistantMessageEvent as Record<string, unknown> | undefined;
      if (sub?.type === "error") {
        errors.push(String(sub.error ?? sub.reason ?? "stream error"));
      }
      continue;
    }

    if (type === "entry_appended") {
      const entry = ev.entry as Record<string, unknown> | undefined;
      if (entry?.type === "custom" && typeof entry.customType === "string") {
        const data = (entry.data && typeof entry.data === "object" ? entry.data : {}) as Record<
          string,
          unknown
        >;
        if (entry.customType === "plan-mode") {
          planModeEvents.push({ active: Boolean(data.active), eventIndex: i });
        } else if (entry.customType === "goal-mode") {
          goalStatuses.push({
            status: String(data.status ?? ""),
            phase: String(data.phase ?? ""),
            active: Boolean(data.active),
            usedTurns: typeof data.usedTurns === "number" ? data.usedTurns : undefined,
            maxTurns: typeof data.maxTurns === "number" ? data.maxTurns : undefined,
            eventIndex: i,
          });
        }
      }
      continue;
    }

    if (type === "message_end") {
      const msg = ev.message as Record<string, unknown> | undefined;
      if (!msg) continue;

      if (msg.role === "custom" && typeof msg.customType === "string") {
        customMessageTypes.push({ customType: msg.customType, eventIndex: i });
        if (msg.customType === "bg-task-done") {
          const details = (
            msg.details && typeof msg.details === "object" ? msg.details : {}
          ) as Record<string, unknown>;
          const taskId = String(details.taskId ?? `bg-unknown-${i}`);
          if (!seenBgCompletedTaskIds.has(taskId)) {
            seenBgCompletedTaskIds.add(taskId);
            runningBgTasks.delete(taskId);
            if (runningBgTasks.size === 0) {
              inspectCountByTask.delete("__list__");
              lastInspectTextByTask.delete("__list__");
            }
            const command = String(details.command ?? bgYieldCommandByTask.get(taskId) ?? "");
            const status = String(details.status ?? "unknown");
            const exitCode = typeof details.exitCode === "number" ? details.exitCode : null;
            rawBgDone.push({
              taskId,
              command,
              status,
              exitCode,
              eventIndex: i,
              inAgentRun,
              runHasPriorWork,
            });
          }
        } else if (msg.customType === "goal-start" || msg.customType === "goal-continue") {
          runHasPriorWork = true;
        }
        continue;
      }

      if (msg.role === "user" || msg.role === "toolResult") {
        runHasPriorWork = true;
        continue;
      }

      if (msg.role === "assistant") {
        runHasPriorWork = true;
        const text = extractTextFromContent(msg.content);
        if (text) {
          assistantTexts.push(text);
          finalText = text;
        }
        if (msg.stopReason === "error" || typeof msg.errorMessage === "string") {
          errors.push(String(msg.errorMessage ?? "assistant stopReason=error"));
        }
        if (msg.usage) {
          const u = readUsage(msg.usage);
          turnUsage.push({ turnIndex: turnUsage.length, eventIndex: i, usage: u });
          addUsage(usage, u);
        }
      }
      continue;
    }

    if (type === "tool_execution_start") {
      runHasPriorWork = true;
      const toolCallId = String(ev.toolCallId ?? `tc-${i}`);
      const toolName = String(ev.toolName ?? "");
      const args = (ev.args && typeof ev.args === "object" ? ev.args : {}) as Record<
        string,
        unknown
      >;
      const rec: IndexedToolCall = {
        toolCallId,
        toolName,
        args,
        isError: false,
        resultText: "",
        startEventIndex: i,
        endEventIndex: i,
      };
      pendingTools.set(toolCallId, rec);
      toolCalls.push(rec);

      // Count pure sleep waiting while any background task is running
      if (toolName === "bash" && runningBgTasks.size > 0) {
        const cmd = typeof args.command === "string" ? args.command : "";
        if (/\bsleep\b/i.test(cmd)) {
          redundantPollCount += 1;
        }
      }
      continue;
    }

    if (type === "tool_execution_end") {
      const toolCallId = String(ev.toolCallId ?? `tc-${i}`);
      const existing = pendingTools.get(toolCallId);
      const rec: IndexedToolCall = existing ?? {
        toolCallId,
        toolName: String(ev.toolName ?? ""),
        args: {},
        isError: false,
        resultText: "",
        startEventIndex: i,
        endEventIndex: i,
      };
      rec.isError = Boolean(ev.isError);
      rec.endEventIndex = i;
      if (typeof ev.durationMs === "number") rec.durationMs = ev.durationMs;

      const resObj = ev.result as Record<string, unknown> | undefined;
      rec.resultText = extractTextFromContent(resObj?.content ?? resObj);
      if (resObj?.details && typeof resObj.details === "object") {
        rec.details = resObj.details as Record<string, unknown>;
      }
      if (resObj?.structuredContent && typeof resObj.structuredContent === "object") {
        rec.structuredContent = resObj.structuredContent as Record<string, unknown>;
      }
      if (!existing) toolCalls.push(rec);

      if (rec.toolName === "bash" && rec.details?.backgrounded === true) {
        const taskId = String(rec.details.taskId ?? `bg-yield-${i}`);
        bgYieldTaskIds.push(taskId);
        runningBgTasks.add(taskId);
        if (typeof rec.args.command === "string") {
          bgYieldCommandByTask.set(taskId, rec.args.command);
        }
      } else if (rec.toolName === "bg_task") {
        const action = String(rec.args.action ?? "");
        const targetId = String(rec.args.taskId ?? "__list__");
        if (action === "kill" && !rec.isError && rec.args.taskId) {
          runningBgTasks.delete(String(rec.args.taskId));
          if (runningBgTasks.size === 0) {
            inspectCountByTask.delete("__list__");
            lastInspectTextByTask.delete("__list__");
          }
        } else if ((action === "tail" || action === "list") && runningBgTasks.size > 0) {
          bgInspectCount += 1;
          const prevCount = inspectCountByTask.get(targetId) ?? 0;
          const prevText = lastInspectTextByTask.get(targetId);
          const nextCount = prevCount + 1;
          inspectCountByTask.set(targetId, nextCount);
          lastInspectTextByTask.set(targetId, rec.resultText);
          // Single tail/list is normal progress inspection; repeated queries or identical output count as redundant polling.
          if (nextCount >= 2 || (prevText !== undefined && prevText === rec.resultText)) {
            redundantPollCount += 1;
          }
        }
      } else if (rec.toolName === "goal_complete") {
        goalCompleteCalls.push({
          summary: String(rec.args.summary ?? ""),
          evidence: String(rec.args.evidence ?? ""),
          isError: rec.isError,
          eventIndex: i,
        });
      } else if (rec.toolName === "subagent" && rec.details?.usage) {
        addUsage(subagentUsage, readUsage(rec.details.usage));
      }
    }
  }

  // Pass 2: Classify each bg-task-done completion accurately against real Pi 1.8.0 RPC order:
  // 1) Arrived inside a freshly started run with no prior user/assistant/tool activity
  //    (Pi emits agent_start -> turn_start -> message_end(bg-task-done) -> assistant):
  //    -> idle-wake if an assistant reply follows before agent_settled, else notification-only.
  // 2) Arrived mid-run after prior user/assistant/tool activity:
  //    -> idle-wake if it landed in the handoff gap right before agent_settled + goal-wake + turn_start,
  //    -> otherwise in-turn-followup.
  // 3) Arrived outside any agent run (host idle):
  //    -> idle-wake if turn_start / assistant follows before any user prompt,
  //    -> otherwise notification-only (e.g. triggerTurn=false after goal completion).
  let bgIdleWakeCount = 0;
  let bgInTurnFollowUpCount = 0;
  let bgNotificationOnlyCount = 0;

  for (const item of rawBgDone) {
    let kind: BgCompletionKind;
    if (item.inAgentRun && !item.runHasPriorWork) {
      let sawAssistant = false;
      for (let j = item.eventIndex + 1; j < events.length; j += 1) {
        const e = events[j]!;
        if (e.type === "agent_settled" || isUserPromptEvent(e)) break;
        if (
          (e.type === "message_start" || e.type === "message_end") &&
          (e.message as Record<string, unknown> | undefined)?.role === "assistant"
        ) {
          sawAssistant = true;
          break;
        }
      }
      kind = sawAssistant ? "idle-wake" : "notification-only";
    } else if (item.inAgentRun && item.runHasPriorWork) {
      // Scan until the current run's agent_settled:
      // - If an assistant message appears before agent_settled -> consumed in-turn (in-turn-followup).
      // - Otherwise, check after agent_settled (before any user prompt) for Pi 1.8.0 handoff-gap goal-wake:
      //   agent_settled -> agent_start/turn_start -> message_end(goal-wake) -> assistant -> idle-wake.
      // - Otherwise (end-of-run triggerTurn=false notification never processed) -> notification-only.
      let sawAssistantBeforeSettle = false;
      let settledIdx = -1;
      for (let j = item.eventIndex + 1; j < events.length; j += 1) {
        const e = events[j]!;
        if (isUserPromptEvent(e)) break;
        if (e.type === "agent_settled") {
          settledIdx = j;
          break;
        }
        if (isAssistantMessageEvent(e)) {
          sawAssistantBeforeSettle = true;
          break;
        }
      }
      if (sawAssistantBeforeSettle) {
        kind = "in-turn-followup";
      } else if (settledIdx !== -1) {
        let sawGoalWake = false;
        let sawGoalWakeAssistant = false;
        for (let j = settledIdx + 1; j < events.length; j += 1) {
          const e = events[j]!;
          if (isUserPromptEvent(e)) break;
          if (e.type === "agent_settled") break;
          if (
            e.type === "message_end" &&
            (e.message as Record<string, unknown> | undefined)?.customType === "goal-wake"
          ) {
            sawGoalWake = true;
            continue;
          }
          if (sawGoalWake && isAssistantMessageEvent(e)) {
            sawGoalWakeAssistant = true;
            break;
          }
        }
        kind = sawGoalWakeAssistant ? "idle-wake" : "notification-only";
      } else {
        kind = "notification-only";
      }
    } else {
      let triggeredTurn = false;
      for (let j = item.eventIndex + 1; j < events.length; j += 1) {
        const e = events[j]!;
        if (isUserPromptEvent(e)) break;
        if (e.type === "turn_start" || isAssistantMessageEvent(e)) {
          triggeredTurn = true;
          break;
        }
      }
      kind = triggeredTurn ? "idle-wake" : "notification-only";
    }

    if (kind === "idle-wake") bgIdleWakeCount += 1;
    else if (kind === "in-turn-followup") bgInTurnFollowUpCount += 1;
    else bgNotificationOnlyCount += 1;

    bgCompletions.push({
      taskId: item.taskId,
      command: item.command,
      status: item.status,
      exitCode: item.exitCode,
      eventIndex: item.eventIndex,
      kind,
    });
  }

  return {
    durationMs: meta.durationMs ?? 0,
    turns,
    settledCount,
    usage,
    turnUsage,
    subagentUsage,
    toolCalls,
    bgYieldTaskIds,
    bgCompletions,
    bgIdleWakeCount,
    bgInTurnFollowUpCount,
    bgNotificationOnlyCount,
    bgInspectCount,
    redundantPollCount,
    planModeEvents,
    goalStatuses,
    goalCompleteCalls,
    customMessageTypes,
    allAssistantText: assistantTexts.join("\n\n"),
    finalText,
    errors,
    parseErrors: meta.parseErrors ?? 0,
    stderr: meta.stderr ?? "",
  };
}

function isUserPromptEvent(ev: RpcRecord): boolean {
  if (ev.type === "__harness_prompt") return true;
  if (ev.type === "message_end") {
    const msg = ev.message as Record<string, unknown> | undefined;
    if (msg?.role === "user") return true;
  }
  return false;
}

function isAssistantMessageEvent(ev: RpcRecord): boolean {
  if (ev.type !== "message_start" && ev.type !== "message_end") return false;
  const msg = ev.message as Record<string, unknown> | undefined;
  return msg?.role === "assistant";
}

/**
 * Pure verification of strict chronological ordering:
 *   lastEditIndex < verifyOkIndex (< goalCompleteIndex when requireGoalComplete=true)
 * Prevents false passes where the model edits code, skips re-verification, and fabricates evidence.
 */
export function verifyPostEditBeforeGoalComplete(
  metrics: RpcRunMetrics,
  options: PostEditVerifyOptions,
): PostEditVerifyCheck {
  const reasons: string[] = [];

  // 1) Last successful modification to target file via edit or write (or bash redirect fallback check)
  let lastEditIndex = -1;
  for (const tc of metrics.toolCalls) {
    if (tc.isError) continue;
    if (tc.toolName === "edit" || tc.toolName === "write") {
      const p = String(tc.args.path ?? "");
      if (options.targetFilePattern.test(p)) {
        lastEditIndex = Math.max(lastEditIndex, tc.endEventIndex);
      }
    }
  }
  if (lastEditIndex === -1) {
    reasons.push(`no successful edit/write matching ${options.targetFilePattern}`);
  }

  // 2) First successful goal_complete (if required)
  const okComplete = metrics.goalCompleteCalls.find((c) => !c.isError);
  const goalCompleteIndex = okComplete ? okComplete.eventIndex : Number.POSITIVE_INFINITY;
  if (options.requireGoalComplete && !okComplete) {
    reasons.push("missing successful goal_complete call");
  }

  // Helper: find earliest successful verification matching cmdPattern strictly within (afterIdx, beforeIdx)
  const findVerifySuccess = (cmdPattern: RegExp, afterIdx: number, beforeIdx: number): number => {
    // Sync bash success
    for (const tc of metrics.toolCalls) {
      if (tc.toolName !== "bash" || tc.isError) continue;
      if (tc.details?.backgrounded === true) continue;
      const cmd = String(tc.args.command ?? "");
      if (!cmdPattern.test(cmd)) continue;
      const exitCode =
        typeof tc.structuredContent?.exit_code === "number" ? tc.structuredContent.exit_code : 0;
      if (exitCode !== 0) continue;
      if (tc.startEventIndex > afterIdx && tc.endEventIndex < beforeIdx) {
        return tc.endEventIndex;
      }
    }
    // Async background bash completion success (started after afterIdx, completed before beforeIdx)
    for (const comp of metrics.bgCompletions) {
      if (comp.status !== "completed" || comp.exitCode !== 0) continue;
      if (!cmdPattern.test(comp.command)) continue;
      const startTc = metrics.toolCalls.find(
        (tc) => tc.toolName === "bash" && tc.details?.taskId === comp.taskId,
      );
      const startedAfterEdit = startTc ? startTc.startEventIndex > afterIdx : comp.eventIndex > afterIdx;
      if (startedAfterEdit && comp.eventIndex < beforeIdx) {
        return comp.eventIndex;
      }
    }
    return -1;
  };

  const verifyOkIndex =
    lastEditIndex >= 0 ? findVerifySuccess(options.verifyCommandPattern, lastEditIndex, goalCompleteIndex) : -1;
  if (lastEditIndex >= 0 && verifyOkIndex === -1) {
    reasons.push(
      options.requireGoalComplete
        ? "no successful model-run verification observed after last edit and before goal_complete"
        : "no successful model-run verification observed after last edit",
    );
  }

  let extraVerifyOkIndex = -1;
  if (options.extraVerifyCommandPattern && lastEditIndex >= 0) {
    extraVerifyOkIndex = findVerifySuccess(
      options.extraVerifyCommandPattern,
      lastEditIndex,
      goalCompleteIndex,
    );
    if (extraVerifyOkIndex === -1) {
      reasons.push(
        `no successful verification matching ${options.extraVerifyCommandPattern} observed after last edit and before completion`,
      );
    }
  }

  return {
    ok: reasons.length === 0,
    lastEditIndex,
    verifyOkIndex,
    extraVerifyOkIndex,
    goalCompleteIndex: Number.isFinite(goalCompleteIndex) ? goalCompleteIndex : -1,
    reasons,
  };
}

/**
 * Compute cache hit rate = cacheRead / (input + cacheRead) across distinct windows:
 * - coldStart: turn 0
 * - transition: first main-session assistant turn strictly after transitionEventIndex
 * - hot: all turns with turnIndex >= 1 (excluding transition turn if separated, or all hot turns)
 * Returns hitRate=null when provider did not report cacheRead across the entire session.
 */
export function computeCacheWindows(
  turnUsage: readonly IndexedTurnUsage[],
  transitionEventIndex?: number,
): {
  providerReportedCache: boolean;
  coldStart: CacheWindowStats;
  transitionTurn: CacheWindowStats | null;
  hotTurns: CacheWindowStats;
} {
  const totalCacheRead = turnUsage.reduce((acc, t) => acc + t.usage.cacheRead, 0);
  const providerReportedCache = totalCacheRead > 0;

  const toStats = (items: readonly IndexedTurnUsage[]): CacheWindowStats => {
    const input = items.reduce((a, t) => a + t.usage.input, 0);
    const cacheRead = items.reduce((a, t) => a + t.usage.cacheRead, 0);
    const denom = input + cacheRead;
    if (!providerReportedCache || denom === 0) {
      return { input, cacheRead, hitRate: null };
    }
    return { input, cacheRead, hitRate: cacheRead / denom };
  };

  const coldStart = toStats(turnUsage.slice(0, 1));
  let transitionTurn: CacheWindowStats | null = null;
  if (transitionEventIndex !== undefined && transitionEventIndex >= 0) {
    const firstAfter = turnUsage.find((t) => t.eventIndex > transitionEventIndex);
    transitionTurn = firstAfter ? toStats([firstAfter]) : { input: 0, cacheRead: 0, hitRate: null };
  }
  const hotTurns = toStats(turnUsage.slice(1));

  return { providerReportedCache, coldStart, transitionTurn, hotTurns };
}

export function formatCachePct(stats: CacheWindowStats | null): string {
  if (!stats) return "n/a";
  if (stats.hitRate === null) return "N/A(unreported)";
  return `${(stats.hitRate * 100).toFixed(1)}%`;
}

export class RpcEvalClient {
  public readonly child: ChildProcessWithoutNullStreams;
  public readonly events: RpcRecord[] = [];
  public stderr = "";
  public parseErrors = 0;

  private readonly startedAt = Date.now();
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private reqId = 0;
  private exitError: Error | null = null;
  private readonly pending = new Map<
    string,
    { resolve: (r: RpcRecord) => void; reject: (e: Error) => void }
  >();
  private readonly eventWaiters: Array<{
    predicate: (ev: RpcRecord, index: number) => boolean;
    resolve: (match: { event: RpcRecord; index: number }) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(options: PiRpcStartOptions) {
    const args: string[] = [
      "--mode",
      "rpc",
      "--no-session",
      "--no-mcp",
      "--no-approve",
      "--no-extensions",
      "--model",
      options.model,
    ];
    if (options.thinking) {
      args.push("--thinking", options.thinking);
    }
    if (options.noContextFiles) {
      args.push("--no-context-files");
    }
    if (options.appendSystemPrompt) {
      args.push("--append-system-prompt", path.resolve(options.appendSystemPrompt));
    }
    for (const ext of options.extensions) {
      args.push("--extension", path.resolve(ext));
    }

    this.child = spawn("pi", args, {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stdout.on("data", (chunk: Buffer) => {
      this.buffer += this.decoder.write(chunk);
      let idx = this.buffer.indexOf("\n");
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, "");
        this.buffer = this.buffer.slice(idx + 1);
        if (line.length > 0) this.handleLine(line);
        idx = this.buffer.indexOf("\n");
      }
    });

    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });

    this.child.on("error", (err) => {
      this.failAll(new Error(`pi rpc spawn error: ${err.message}`));
    });

    this.child.stdin.on("error", (err) => {
      this.failAll(new Error(`pi rpc stdin error: ${err.message}`));
    });

    this.child.once("exit", (code, signal) => {
      this.failAll(
        new Error(
          `pi rpc exited unexpectedly (code=${String(code)}, signal=${String(signal)}). stderr=${this.stderr.slice(-400)}`,
        ),
      );
    });
  }

  private failAll(err: Error): void {
    if (!this.exitError) {
      this.exitError = err;
    }
    const activeErr = this.exitError;
    for (const p of this.pending.values()) p.reject(activeErr);
    this.pending.clear();
    for (const w of this.eventWaiters) {
      clearTimeout(w.timer);
      w.reject(activeErr);
    }
    this.eventWaiters.length = 0;
  }

  public cursor(): number {
    return this.events.length;
  }

  private handleLine(line: string): void {
    let record: RpcRecord;
    try {
      record = JSON.parse(line) as RpcRecord;
    } catch {
      this.parseErrors += 1;
      return;
    }

    if (record.type === "response" && typeof record.id === "string") {
      const entry = this.pending.get(record.id);
      if (entry) {
        this.pending.delete(record.id);
        entry.resolve(record);
      }
      return;
    }

    const index = this.events.length;
    this.events.push(record);
    for (let i = this.eventWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = this.eventWaiters[i]!;
      if (waiter.predicate(record, index)) {
        clearTimeout(waiter.timer);
        this.eventWaiters.splice(i, 1);
        waiter.resolve({ event: record, index });
      }
    }
  }

  public async send(payload: Record<string, unknown>, timeoutMs = 30_000): Promise<RpcRecord> {
    if (this.exitError) throw this.exitError;
    const id = `req-${++this.reqId}`;
    const body = JSON.stringify({ ...payload, id });
    return new Promise<RpcRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC response timeout for ${String(payload.type)} (id=${id})`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.child.stdin.write(`${body}\n`);
    });
  }

  /**
   * Cursor-safe event wait: scans events starting at `fromIndex` first, then subscribes to future events.
   */
  public waitForEvent(
    predicate: (ev: RpcRecord, index: number) => boolean,
    options: { fromIndex?: number; timeoutMs?: number; label?: string } = {},
  ): Promise<{ event: RpcRecord; index: number }> {
    const fromIndex = options.fromIndex ?? 0;
    const timeoutMs = options.timeoutMs ?? 120_000;

    for (let i = fromIndex; i < this.events.length; i += 1) {
      const ev = this.events[i]!;
      if (predicate(ev, i)) {
        return Promise.resolve({ event: ev, index: i });
      }
    }

    if (this.exitError) return Promise.reject(this.exitError);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.eventWaiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) this.eventWaiters.splice(idx, 1);
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for ${options.label ?? "RPC event"}. stderr=${this.stderr.slice(-300)}`,
          ),
        );
      }, timeoutMs);
      this.eventWaiters.push({ predicate, resolve, reject, timer });
    });
  }

  /**
   * Send a slash command (e.g. "/plan on", "/plan off") that mutates state without triggering an LLM turn,
   * waiting for the matching state event starting from the pre-send cursor.
   */
  public async sendSlashCommand(
    command: string,
    expectPredicate?: (ev: RpcRecord, index: number) => boolean,
    timeoutMs = 20_000,
  ): Promise<{ fromIndex: number; matchedIndex: number }> {
    const fromIndex = this.cursor();
    const res = await this.send({ type: "prompt", message: command }, timeoutMs);
    if (res.success !== true) {
      throw new Error(`Slash command "${command}" failed: ${JSON.stringify(res)}`);
    }
    if (!expectPredicate) {
      return { fromIndex, matchedIndex: fromIndex };
    }
    const match = await this.waitForEvent(expectPredicate, {
      fromIndex,
      timeoutMs,
      label: `slash command "${command}"`,
    });
    return { fromIndex, matchedIndex: match.index };
  }

  /**
   * Send a user prompt (or /goal start) and record a synthetic cursor marker so wakeup classification
   * never confuses a user-triggered turn with a background task wakeup.
   */
  public async sendUserPrompt(message: string, timeoutMs = 30_000): Promise<number> {
    const fromIndex = this.cursor();
    this.events.push({ type: "__harness_prompt", message });
    const res = await this.send({ type: "prompt", message }, timeoutMs);
    if (res.success !== true) {
      throw new Error(`Prompt failed: ${JSON.stringify(res)}`);
    }
    return fromIndex;
  }

  /**
   * Send a normal model prompt and wait for its `agent_settled` event strictly after the pre-send cursor.
   */
  public async promptAndSettle(
    message: string,
    timeoutMs = 180_000,
  ): Promise<{ fromIndex: number; settledIndex: number }> {
    const fromIndex = await this.sendUserPrompt(message);
    const settled = await this.waitForEvent((ev) => ev.type === "agent_settled", {
      fromIndex,
      timeoutMs,
      label: "agent_settled",
    });
    return { fromIndex, settledIndex: settled.index };
  }

  public getMetrics(): RpcRunMetrics {
    return analyzeRpcEvents(this.events, {
      durationMs: Date.now() - this.startedAt,
      parseErrors: this.parseErrors,
      stderr: this.stderr,
    });
  }

  public async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve();
      }, 3000);
      const termTimer = setTimeout(() => {
        this.child.kill("SIGTERM");
      }, 1000);
      this.child.once("exit", () => {
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        resolve();
      });
      try {
        this.child.stdin.end();
      } catch {
        this.child.kill("SIGTERM");
      }
    });
  }
}
