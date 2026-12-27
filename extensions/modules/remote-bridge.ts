import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BgTaskCompletionEvent, BgTaskManager, BgTaskRecord } from "../lib/bg-task-manager.ts";
import type { BgWakeDisposition, BgWakeMessage } from "./async-bash.ts";
import {
  createBridgeSocketServer,
  MAX_BRIDGE_REQUEST_BYTES,
  replyError,
  replyOk,
  type BridgeErrorPayload,
  type BridgeResponse,
  type BridgeSocketInfo,
} from "../lib/bridge-socket.ts";
import {
  GOAL_START_MESSAGE_TYPE,
  GOAL_STOP_REASON_USER,
  GOAL_WAKE_MESSAGE_TYPE,
  isLongLivedMode,
  parseGoalCommandArgs,
} from "../lib/goal-state.ts";
import { accumulateUsage, extractAssistantText, type SubagentUsage } from "../lib/jsonl-parser.ts";
import type { BridgeConfig } from "../lib/pi-config.ts";
import type { GoalState, RuntimeState } from "../lib/runtime-state.ts";
import { formatElapsed } from "../lib/tui-text.ts";
import { capTextToUtf8Bytes } from "../lib/web-text.ts";

export { MAX_BRIDGE_REQUEST_BYTES, type BridgeErrorPayload, type BridgeResponse };

export const BRIDGE_STATUS_KEY = "pi-kit-bridge";
export const BRIDGE_NAME_REGEX = /^[a-zA-Z0-9._-]{1,32}$/;
export const DEFAULT_START_TIMEOUT_MS = 10_000;
export const COMPLETED_CACHE_LIMIT = 20;
export const FINAL_SUMMARY_MAX_BYTES = 8 * 1024;
export const CHANGED_FILES_MAX_BYTES = 4 * 1024;
export const ERROR_TEXT_MAX_BYTES = 2 * 1024;
export const BRIDGE_CANCEL_REASON = "cancelled by client";

const DISPATCH_SUBCOMMAND = "__dispatch";
const WAKE_SUBCOMMAND = "__wake";
const CANCELLED_WAKE_LIMIT = 64;
const UNSUPPORTED_SLASH_MESSAGE =
  "Unsupported slash command. External delegation only accepts regular task prompts, " +
  "/skill:<name> ..., or /goal <objective>.";

export type BridgeTaskUsage = SubagentUsage;
export interface BridgeTaskStats {
  turns: number;
  toolCalls: number;
  toolErrors: number;
  lastTool?: string;
}
export interface BridgeInfo {
  bridgeId: string;
  name?: string;
  pid: number;
  cwd: string;
  sessionId?: string;
  model?: string;
  inTmux: boolean;
  busy: boolean;
  activeTaskId: string | null;
}
export interface BridgeStartResult {
  taskId: string;
  status: "running";
  bridgeId: string;
  sessionId?: string;
  cwd: string;
}
export interface BridgeTaskProgress extends BridgeTaskStats {
  taskId: string;
  status: "running";
  elapsedMs: number;
}
export interface BridgeTaskResult extends BridgeTaskStats {
  taskId: string;
  bridgeId: string;
  sessionId?: string;
  status: "completed" | "failed" | "cancelled";
  model?: string;
  durationMs: number;
  usage: BridgeTaskUsage;
  changedFiles?: string;
  finalSummary: string;
  error?: string;
}
export type BridgeWaitResult = BridgeTaskProgress | BridgeTaskResult;
export interface BridgeCancelResult {
  taskId: string;
  status: "cancelling" | "cancelled";
}
export type BridgeRequest =
  | { id: string; type: "info" }
  | { id: string; type: "start"; task: string }
  | { id: string; type: "wait"; taskId: string; timeoutMs?: number }
  | { id: string; type: "cancel"; taskId?: string };

export interface RemoteBridgeOptions {
  config: BridgeConfig;
  asyncBash: { manager: Pick<BgTaskManager, "killTask"> };
  goalMode: { stopActiveGoal: (reason: string, ctx?: ExtensionContext) => boolean };
  onIdleTaskCancelled?: (ctx: ExtensionContext) => void;
  onTuiStatusChange?: (label: string | undefined) => void;
  socketDir?: string;
  startTimeoutMs?: number;
}

export interface RemoteBridgeController {
  interceptStaleBeforeAgentStart: (event: unknown, ctx: ExtensionContext) => boolean;
  onSessionStart: (ctx: ExtensionContext) => Promise<void>;
  onSessionTree: (ctx: ExtensionContext) => void;
  onSessionShutdown: () => Promise<void>;
  onAgentSettled: (event: { aborted: boolean }, ctx: ExtensionContext) => void;
  onBgTaskPublished: (task: BgTaskRecord) => void;
  onBgTaskComplete: (event: BgTaskCompletionEvent, triggerTurn: boolean, message: BgWakeMessage, ctx?: ExtensionContext) => BgWakeDisposition | void;
  onGoalTerminal: (goal: GoalState, ctx?: ExtensionContext) => void;
  hasPendingBgWake: () => boolean;
  getState: () => { listening: boolean; bridgeId: string | null; name?: string; socketPath: string | null; activeTaskId: string | null };
}

type WaiterOutcome = { ok: true; data: BridgeTaskResult } | { ok: false; error: BridgeErrorPayload };
type WaiterNotify = (outcome: WaiterOutcome) => void;

interface SubmissionToken {
  readonly taskId: string;
  readonly isGoal: boolean;
  status: "pending" | "aborted" | "done";
}

interface PendingBgWake {
  message: BgWakeMessage;
  delivery: "turn" | "idle";
}

type DeferredWakeTarget =
  | { owner: "task"; taskId: string; bgId: string }
  | { owner: "manual"; bgId: string };
type DeferredWakeDispatch = DeferredWakeTarget & { nonce: string };

type DetachMode = "done" | "closed" | "aborted";

interface ActiveTask {
  readonly taskId: string;
  readonly bridgeId: string;
  readonly cwd: string;
  readonly startedAt: number;
  readonly branchEpoch: number;
  readonly submission: SubmissionToken;
  readonly stats: BridgeTaskStats;
  readonly usage: BridgeTaskUsage;
  readonly ownedBg: Set<string>;
  readonly pendingWake: Map<string, PendingBgWake | "sent">;
  readonly waiters: Set<WaiterNotify>;
  phase: "starting" | "running" | "cancelling";
  cancelCleanup: boolean;
  finalSummary: string;
  pendingDispatch?: { nonce: string; prompt: string };
  cancelError?: string;
  sessionId?: string;
  model?: string;
  goalRunId?: string;
  lastError?: string;
  startTimer?: ReturnType<typeof setTimeout>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const formatModel = (ctx?: ExtensionContext): string | undefined =>
  ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
const getSessionId = (ctx?: ExtensionContext): string | undefined => {
  const id = ctx?.sessionManager?.getSessionId?.();
  return typeof id === "string" && id.length > 0 ? id : undefined;
};
const formatBridgeLabel = (info: BridgeSocketInfo): string =>
  info.name ? `${info.bridgeId} (${info.name})` : info.bridgeId;

const getBgDetails = (msg: unknown): Record<string, unknown> | undefined =>
  isRecord(msg) && msg.customType === "bg-task-done" && isRecord(msg.details) ? msg.details : undefined;
const extractBgTaskId = (msg: unknown): string | undefined => {
  const id = getBgDetails(msg)?.taskId;
  return typeof id === "string" ? id : undefined;
};

function extractGoalMessageRunId(msg: unknown): string | undefined {
  if (!isRecord(msg) || !isRecord(msg.details)) return undefined;
  const t = msg.customType;
  if (t !== GOAL_WAKE_MESSAGE_TYPE && t !== GOAL_START_MESSAGE_TYPE && t !== "bg-task-done") return undefined;
  return typeof msg.details.goalRunId === "string" ? msg.details.goalRunId : undefined;
}

function evictOldest<T>(collection: Set<T> | Map<T, unknown>, limit: number): void {
  while (collection.size > limit) {
    const oldest = collection.keys().next().value;
    if (oldest === undefined) break;
    collection.delete(oldest);
  }
}

function notifyWaiters(waiters: Set<WaiterNotify>, outcome: WaiterOutcome): void {
  for (const notify of [...waiters]) notify(outcome);
}

function attachWaiter(
  socket: Socket,
  reqId: string,
  waiters: Set<WaiterNotify>,
  getProgress: () => BridgeTaskProgress,
  timeoutMs?: number,
): void {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (send?: () => void): void => {
    if (done) return;
    done = true;
    if (timer !== undefined) clearTimeout(timer);
    waiters.delete(notify);
    socket.off("close", onClose);
    send?.();
  };
  const onClose = (): void => finish();
  const notify: WaiterNotify = (o) =>
    finish(() => (o.ok ? replyOk(socket, reqId, o.data) : replyError(socket, reqId, o.error.code, o.error.message)));
  waiters.add(notify);
  socket.once("close", onClose);
  if (typeof timeoutMs === "number" && timeoutMs > 0) {
    timer = setTimeout(() => finish(() => replyOk(socket, reqId, getProgress())), timeoutMs);
    timer.unref?.();
  }
}

async function collectChangedFiles(cwd: string): Promise<string | undefined> {
  const runGit = (args: string[]) =>
    new Promise<string | null>((resolve) =>
      execFile("git", ["--no-optional-locks", ...args], { cwd, timeout: 5_000, maxBuffer: 1024 * 1024 }, (err, out) =>
        resolve(err ? null : out.replace(/\r\n/g, "\n").trimEnd()),
      ),
    );
  const parts = (await Promise.all([runGit(["status", "--short"]), runGit(["diff", "--stat"])])).filter(
    (s): s is string => s !== null && s.length > 0,
  );
  return parts.length > 0 ? capTextToUtf8Bytes(parts.join("\n\n"), CHANGED_FILES_MAX_BYTES, "\n...[truncated]") : undefined;
}

function mapGoalTerminal(
  goal: GoalState,
  lastError?: string,
): { status: "completed" | "failed" | "cancelled"; error?: string } | null {
  if (goal.active || goal.status === "active") return null;
  if (goal.status === "completed") return { status: "completed" };
  if (goal.status === "exhausted") return { status: "failed", error: "Goal turn budget exhausted" };
  if (goal.status === "stopped") {
    const r = goal.stopReason;
    if (r === GOAL_STOP_REASON_USER || r === "aborted by user" || r === BRIDGE_CANCEL_REASON) {
      return { status: "cancelled", error: r };
    }
    const base = r ?? "Goal stopped unexpectedly";
    return { status: "failed", error: lastError && !base.includes(lastError) ? `${base}: ${lastError}` : base };
  }
  return { status: "failed", error: `Unexpected goal status: ${goal.status}` };
}

function validateTaskPrompt(
  task: string,
): { ok: true; normalizedTask: string; isGoal: boolean } | { ok: false; code: string; message: string } {
  const trimmed = task.trimStart();
  if (!trimmed.startsWith("/")) return { ok: true, normalizedTask: task, isGoal: false };
  const unsupported = { ok: false as const, code: "UNSUPPORTED_COMMAND", message: UNSUPPORTED_SLASH_MESSAGE };
  if (trimmed.startsWith("/skill:")) {
    if (!/^\/skill:[^\s]+/.test(trimmed)) return unsupported;
    const normalizedTask = /^\/skill:[^\s]+\s+\S/.test(trimmed)
      ? trimmed.replace(/^(\/skill:[^\s]+)\s+/, "$1 ")
      : trimmed.trimEnd();
    return { ok: true, normalizedTask, isGoal: false };
  }
  if (/^\/goal(?:\s|$)/.test(trimmed)) {
    const rawArgs = trimmed.slice("/goal".length);
    const parsed = parseGoalCommandArgs(rawArgs);
    if (parsed.kind === "status" || parsed.kind === "stop" || rawArgs.trim().length === 0) return unsupported;
    if (parsed.kind === "error") return { ok: false, code: "INVALID_PARAMS", message: parsed.message };
    return { ok: true, normalizedTask: trimmed.replace(/^\/goal\s+/, "/goal "), isGoal: true };
  }
  return unsupported;
}

function matchesSubmissionTrigger(token: SubmissionToken, rawEvent: Record<string, unknown>): boolean {
  if (!token.isGoal) return rawEvent.messageType === "user";
  return rawEvent.messageType === "custom" && isRecord(rawEvent.message) && rawEvent.message.customType === GOAL_START_MESSAGE_TYPE;
}

export function registerRemoteBridge(
  pi: ExtensionAPI,
  state: RuntimeState,
  options: RemoteBridgeOptions,
): RemoteBridgeController {
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const submissionContext = new AsyncLocalStorage<SubmissionToken>();
  const settlingTasks = new Map<string, { snapshot: BridgeTaskProgress; waiters: Set<WaiterNotify> }>();
  const completedCache = new Map<string, BridgeTaskResult>();
  const cancelledIdleWakes = new Set<string>();
  const cancelledGoalRunIds = new Set<string>();
  const deferredManualWakes = new Map<string, BgWakeMessage>();

  let latestCtx: ExtensionContext | undefined;
  let activeTask: ActiveTask | null = null;
  let pendingWakeDispatch: DeferredWakeDispatch | undefined;
  // Keeps a live delegated /goal's run ID across /bridge off until the goal and its final run settle.
  let detachedGoalRunId: string | undefined;

  const notifyUser = (ctx: ExtensionContext | undefined, msg: string, level: "info" | "warning" | "error"): void => {
    if (ctx?.hasUI) ctx.ui.notify(msg, level);
    else if (level !== "info") process.stderr.write(`[remote-bridge] ${msg}\n`);
  };

  const clearStartTimer = (task: ActiveTask): void => {
    if (task.startTimer !== undefined) {
      clearTimeout(task.startTimer);
      task.startTimer = undefined;
    }
  };
  const addBounded = (set: Set<string>, id: string): void => {
    set.add(id);
    evictOldest(set, CANCELLED_WAKE_LIMIT);
  };
  const recordSentIdleWakesAsCancelled = (task: ActiveTask, deleteSent = false): void => {
    for (const [id, entry] of [...task.pendingWake]) {
      if (entry !== "sent") continue;
      addBounded(cancelledIdleWakes, id);
      if (deleteSent) task.pendingWake.delete(id);
    }
  };
  const hasSentWake = (task: ActiveTask): boolean => [...task.pendingWake.values()].includes("sent");
  const firstPendingWake = (task: ActiveTask, delivery: PendingBgWake["delivery"]): [string, BgWakeMessage] | undefined => {
    for (const [id, entry] of task.pendingWake) {
      if (entry !== "sent" && entry.delivery === delivery) return [id, entry.message];
    }
    return undefined;
  };
  const isOwnedActiveRun = (): ActiveTask | null =>
    state.bridgeAbortKind === "none" && activeTask && state.currentRunBridgeTaskId === activeTask.taskId ? activeTask : null;
  const isLiveRunningTask = (task: ActiveTask | null): task is ActiveTask =>
    task !== null && task.phase === "running" && !task.cancelCleanup && !task.cancelError && task.branchEpoch === state.branchEpoch;
  const isNormalRunningTask = (task: ActiveTask | null): task is ActiveTask =>
    isLiveRunningTask(task) && !task.submission.isGoal;
  const shouldDeferManualWake = (): boolean =>
    state.currentRunBridgeTaskId !== null ||
    activeTask?.phase === "starting" ||
    (isLiveRunningTask(activeTask) && activeTask.submission.isGoal) ||
    (detachedGoalRunId !== undefined &&
      (state.currentRunGoalId === detachedGoalRunId ||
        (state.goal.active && state.goal.goalRunId === detachedGoalRunId))) ||
    pendingWakeDispatch?.owner === "task" ||
    (activeTask !== null && hasSentWake(activeTask));
  const clearTaskWakeDispatch = (taskId: string): void => {
    if (pendingWakeDispatch?.owner === "task" && pendingWakeDispatch.taskId === taskId) pendingWakeDispatch = undefined;
  };
  const isCurrentBranchManualWake = (msg: BgWakeMessage): boolean => {
    const branchEpoch = getBgDetails(msg)?.branchEpoch;
    return typeof branchEpoch !== "number" || branchEpoch === state.branchEpoch;
  };
  const pruneStaleManualWakes = (): void => {
    for (const [id, msg] of [...deferredManualWakes]) {
      if (!isCurrentBranchManualWake(msg)) deferredManualWakes.delete(id);
    }
    if (pendingWakeDispatch?.owner === "manual" && !deferredManualWakes.has(pendingWakeDispatch.bgId)) {
      pendingWakeDispatch = undefined;
    }
  };
  const clearPendingTaskWork = (task: ActiveTask, mode: DetachMode): void => {
    task.pendingDispatch = undefined;
    clearTaskWakeDispatch(task.taskId);
    const invalidate = mode !== "done";
    if (task.submission.status === "pending") {
      task.submission.status = invalidate ? "aborted" : "done";
    }
    if (invalidate) {
      if (task.goalRunId && (mode === "aborted" || task.phase === "starting")) {
        addBounded(cancelledGoalRunIds, task.goalRunId);
      }
      recordSentIdleWakesAsCancelled(task);
    }
    task.pendingWake.clear();
    clearStartTimer(task);
  };
  const detachTask = (task: ActiveTask, mode: DetachMode): void => {
    if (activeTask === task) activeTask = null;
    clearPendingTaskWork(task, mode);
    if (mode === "closed" && task.phase === "starting") {
      stopGoalIfMatches(task.goalRunId, "Bridge closed");
    } else if (
      mode === "closed" && isLiveRunningTask(task) && task.submission.isGoal &&
      state.goal.active && task.goalRunId !== undefined && task.goalRunId === state.goal.goalRunId
    ) {
      detachedGoalRunId = task.goalRunId;
    }
    if (state.currentRunBridgeTaskId === task.taskId && (mode !== "closed" || !latestCtx || latestCtx.isIdle())) {
      state.currentRunBridgeTaskId = null;
    }
  };
  const buildProgress = (task: ActiveTask): BridgeTaskProgress => ({
    taskId: task.taskId,
    status: "running",
    elapsedMs: Math.max(0, Date.now() - task.startedAt),
    ...task.stats,
  });
  const hasRunningOwnedBg = (task: ActiveTask): boolean =>
    [...task.ownedBg].some((id) => state.bgTasks.get(id)?.status === "running");
  const hasRemainingBgWork = (task: ActiveTask): boolean => task.pendingWake.size > 0 || hasRunningOwnedBg(task);
  const checkHostBusy = (ctx?: ExtensionContext, includeActiveTask = true): string | null => {
    if (includeActiveTask && activeTask) return `Pi bridge is busy running task ${activeTask.taskId}.`;
    if (state.goal.active) return "Pi session has an active /goal running or waiting for background tasks.";
    if (ctx && (!ctx.isIdle() || ctx.hasPendingMessages())) return "Pi session is currently busy.";
    return null;
  };
  const checkHostReady = (
    ctx: ExtensionContext | undefined,
    includeActiveTask: boolean,
  ): { code: string; message: string } | null => {
    if (!ctx?.model) return { code: "NO_MODEL", message: "No active model is configured in the target Pi session." };
    const busyMsg = checkHostBusy(ctx, includeActiveTask);
    return busyMsg ? { code: "BUSY", message: busyMsg } : null;
  };
  const checkGoalPlanAllowed = (isGoal: boolean): { code: string; message: string } | null =>
    isGoal && state.plan.active
      ? { code: "PLAN_MODE_ACTIVE", message: "Cannot start /goal while /plan read-only mode is active." }
      : null;
  const stopGoalIfMatches = (goalRunId: string | undefined, reason: string, ctx = latestCtx): void => {
    if (goalRunId && state.goal.active && state.goal.goalRunId === goalRunId) options.goalMode.stopActiveGoal(reason, ctx);
  };
  const claimRun = (task: ActiveTask, ctx: ExtensionContext): void => {
    clearStartTimer(task);
    if (task.phase === "starting") task.phase = "running";
    task.model = formatModel(ctx) ?? task.model;
    task.sessionId = getSessionId(ctx) ?? task.sessionId;
    state.currentRunBridgeTaskId = task.taskId;
  };

  const finishTask = (
    task: ActiveTask,
    status: "completed" | "failed" | "cancelled",
    error?: string,
    drainWakes = true,
  ): void => {
    if (activeTask !== task) return;
    detachTask(task, status === "completed" ? "done" : "aborted");

    const progress = buildProgress(task);
    const snapshot: Omit<BridgeTaskResult, "changedFiles"> = {
      taskId: task.taskId,
      bridgeId: task.bridgeId,
      ...(task.sessionId ? { sessionId: task.sessionId } : {}),
      status,
      ...(task.model ? { model: task.model } : {}),
      durationMs: progress.elapsedMs,
      ...task.stats,
      usage: { ...task.usage },
      finalSummary: capTextToUtf8Bytes(task.finalSummary, FINAL_SUMMARY_MAX_BYTES, "\n...[truncated]"),
      ...(error ? { error: capTextToUtf8Bytes(error, ERROR_TEXT_MAX_BYTES, "...[truncated]") } : {}),
    };

    const entry = { snapshot: progress, waiters: task.waiters };
    settlingTasks.set(task.taskId, entry);
    void collectChangedFiles(task.cwd).then((changedFiles) => {
      const result: BridgeTaskResult = { ...snapshot, ...(changedFiles ? { changedFiles } : {}) };
      completedCache.delete(result.taskId);
      completedCache.set(result.taskId, result);
      evictOldest(completedCache, COMPLETED_CACHE_LIMIT);
      if (settlingTasks.get(task.taskId) !== entry) return;
      settlingTasks.delete(task.taskId);
      notifyWaiters(entry.waiters, { ok: true, data: result });
    });

    if (drainWakes) scheduleDeferredWake(latestCtx);
  };

  /** Single terminal-decision point evaluated from live task facts. */
  const trySettle = (task: ActiveTask, aborted = false, drainWakes = true): void => {
    if (activeTask !== task || task.cancelCleanup) return;
    if (task.cancelError) {
      if (!hasRemainingBgWork(task)) finishTask(task, "failed", task.cancelError, drainWakes);
      return;
    }
    if (task.phase === "cancelling") return finishTask(task, "cancelled", BRIDGE_CANCEL_REASON, drainWakes);
    if (aborted) return finishTask(task, "cancelled", "aborted by user", drainWakes);
    if (task.branchEpoch !== state.branchEpoch) return finishTask(task, "cancelled", "session branch changed", drainWakes);
    if (task.goalRunId) {
      if (state.goal.goalRunId !== task.goalRunId) return finishTask(task, "cancelled", "goal state replaced", drainWakes);
      const mapped = mapGoalTerminal(state.goal, task.lastError);
      if (mapped) finishTask(task, mapped.status, mapped.error, drainWakes);
      return;
    }
    if (task.lastError) return finishTask(task, "failed", task.lastError, drainWakes);
    if (hasRemainingBgWork(task)) return;
    finishTask(task, "completed", undefined, drainWakes);
  };

  const armStartWatchdog = (task: ActiveTask, delayMs: number): void => {
    clearStartTimer(task);
    task.startTimer = setTimeout(() => {
      task.startTimer = undefined;
      if (activeTask !== task || task.phase !== "starting" || task.cancelCleanup) return;
      if (!latestCtx || latestCtx.isIdle()) {
        task.cancelCleanup = true;
        try {
          stopGoalIfMatches(task.goalRunId, "failed to start initial turn");
        } finally {
          task.cancelCleanup = false;
        }
        return finishTask(task, "failed", "Task did not start an agent run within timeout");
      }
      armStartWatchdog(task, Math.min(startTimeoutMs, 1_000));
    }, delayMs);
    task.startTimer.unref?.();
  };

  /** Runs inside Pi's native command dispatch (outside _deferredSettledActions) to establish ALS cleanly. */
  const dispatchTask = (nonce: string, ctx: ExtensionContext): void => {
    const task = activeTask;
    if (!task || task.phase !== "starting" || task.pendingDispatch?.nonce !== nonce) return;
    const { prompt } = task.pendingDispatch;
    task.pendingDispatch = undefined;

    if (task.branchEpoch !== state.branchEpoch) return finishTask(task, "cancelled", "session branch changed");
    const preErr = checkHostReady(ctx, false) ?? checkGoalPlanAllowed(task.submission.isGoal);
    if (preErr) return finishTask(task, "failed", preErr.message);
    try {
      submissionContext.run(task.submission, () => pi.sendUserMessage(prompt, { expandPromptTemplates: true }));
    } catch (err) {
      return finishTask(task, "failed", errorMessage(err));
    }
    if (activeTask === task && task.submission.isGoal && !task.goalRunId && state.goal.active && state.goal.goalRunId) {
      task.goalRunId = state.goal.goalRunId;
    }
  };

  const cancelIfBranchChanged = (ctx: ExtensionContext, reason: string): void => {
    if (activeTask && activeTask.branchEpoch !== state.branchEpoch && !activeTask.cancelCleanup && ctx.isIdle()) {
      finishTask(activeTask, "cancelled", reason);
    }
  };
  const canDispatchHostIdle = (ctx?: ExtensionContext): boolean =>
    !state.shuttingDown && !state.goal.active && Boolean(ctx?.isIdle() && !ctx.hasPendingMessages());
  const canDispatchManualNow = (): boolean => !shouldDeferManualWake() && !activeTask?.cancelCleanup;
  const sendManualWake = (ctx: ExtensionContext, msg: BgWakeMessage, triggerTurn: boolean): void => {
    try {
      pi.sendMessage(msg, { triggerTurn, deliverAs: "followUp" });
    } catch (err) {
      notifyUser(ctx, `Failed to deliver deferred background wakeup: ${errorMessage(err)}`, "error");
      if (triggerTurn) scheduleDeferredWake(ctx);
    }
  };

  const scheduleDeferredWake = (ctx?: ExtensionContext): void => {
    if (pendingWakeDispatch || !canDispatchHostIdle(ctx)) return;
    let next: DeferredWakeTarget | undefined;
    if (isNormalRunningTask(activeTask) && !hasSentWake(activeTask)) {
      const taskWake = firstPendingWake(activeTask, "idle");
      if (taskWake) next = { owner: "task", taskId: activeTask.taskId, bgId: taskWake[0] };
    }
    if (!next && canDispatchManualNow()) {
      const manualId = deferredManualWakes.keys().next().value;
      if (manualId !== undefined) next = { owner: "manual", bgId: manualId };
    }
    if (!next) return;
    const nonce = randomBytes(12).toString("hex");
    pendingWakeDispatch = { ...next, nonce };
    try {
      pi.sendUserMessage(`/bridge ${WAKE_SUBCOMMAND} ${nonce}`, { expandPromptTemplates: true });
    } catch (err) {
      if (pendingWakeDispatch?.nonce === nonce) pendingWakeDispatch = undefined;
      const msg = errorMessage(err);
      const task = activeTask;
      if (next.owner === "task" && task && task.taskId === next.taskId) finishTask(task, "failed", msg);
      else notifyUser(ctx, `Failed to dispatch deferred background wakeup: ${msg}`, "error");
    }
  };

  /** Dispatches one deferred idle bg-task-done independently after host idle, outside _deferredSettledActions. */
  const dispatchDeferredWake = (nonce: string, ctx: ExtensionContext): void => {
    const dispatch = pendingWakeDispatch;
    if (!dispatch || dispatch.nonce !== nonce) return;
    pendingWakeDispatch = undefined;

    if (dispatch.owner === "task") {
      const task = activeTask;
      if (!canDispatchHostIdle(ctx) || !task || task.taskId !== dispatch.taskId || !isNormalRunningTask(task) || hasSentWake(task)) {
        cancelIfBranchChanged(ctx, "session branch changed");
        return scheduleDeferredWake(ctx);
      }
      const entry = task.pendingWake.get(dispatch.bgId);
      if (!entry || entry === "sent" || entry.delivery !== "idle") return scheduleDeferredWake(ctx);
      task.pendingWake.set(dispatch.bgId, "sent");
      try {
        pi.sendMessage(entry.message, { triggerTurn: true, deliverAs: "followUp" });
      } catch (err) {
        task.pendingWake.delete(dispatch.bgId);
        finishTask(task, "failed", errorMessage(err));
      }
      return;
    }

    if (!canDispatchHostIdle(ctx) || !canDispatchManualNow()) return;
    const message = deferredManualWakes.get(dispatch.bgId);
    if (!message) return;
    deferredManualWakes.delete(dispatch.bgId);
    if (!isCurrentBranchManualWake(message)) return scheduleDeferredWake(ctx);
    sendManualWake(ctx, message, true);
  };

  const flushManualWakesPassively = (ctx: ExtensionContext): void => {
    if (pendingWakeDispatch?.owner === "manual") pendingWakeDispatch = undefined;
    if (deferredManualWakes.size === 0) return;
    const queued = [...deferredManualWakes.values()];
    deferredManualWakes.clear();
    for (const msg of queued) {
      if (isCurrentBranchManualWake(msg)) sendManualWake(ctx, msg, false);
    }
  };

  const startTask = (socket: Socket, reqId: string, raw: Record<string, unknown>): void => {
    if (raw.mode !== undefined) {
      return replyError(socket, reqId, "INVALID_PARAMS", "External start 'mode' (steer/followUp) is not supported; tasks run serially.");
    }
    if (!isNonEmptyString(raw.task)) {
      return replyError(socket, reqId, "INVALID_PARAMS", "Field 'task' must be a non-empty string.");
    }
    const ctx = latestCtx;
    const readyErr = checkHostReady(ctx, true);
    if (readyErr) return replyError(socket, reqId, readyErr.code, readyErr.message);
    const validated = validateTaskPrompt(raw.task);
    if (!validated.ok) return replyError(socket, reqId, validated.code, validated.message);
    const planErr = checkGoalPlanAllowed(validated.isGoal);
    if (planErr) return replyError(socket, reqId, planErr.code, planErr.message);
    const sockInfo = socketServer.getInfo();
    if (!sockInfo) return replyError(socket, reqId, "BRIDGE_CLOSED", "Bridge is not listening.");

    const taskId = `t-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
    const nonce = randomBytes(12).toString("hex");
    const sessionId = getSessionId(ctx);
    const task: ActiveTask = {
      taskId,
      bridgeId: sockInfo.bridgeId,
      cwd: ctx!.cwd,
      startedAt: Date.now(),
      branchEpoch: state.branchEpoch,
      submission: { taskId, isGoal: validated.isGoal, status: "pending" },
      stats: { turns: 0, toolCalls: 0, toolErrors: 0 },
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 },
      ownedBg: new Set(),
      pendingWake: new Map(),
      waiters: new Set(),
      phase: "starting",
      cancelCleanup: false,
      finalSummary: "",
      pendingDispatch: { nonce, prompt: validated.normalizedTask },
      sessionId,
      model: formatModel(ctx),
    };

    activeTask = task;
    armStartWatchdog(task, startTimeoutMs);
    try {
      pi.sendUserMessage(`/bridge ${DISPATCH_SUBCOMMAND} ${nonce}`, { expandPromptTemplates: true });
    } catch (err) {
      detachTask(task, "done");
      scheduleDeferredWake(ctx);
      return replyError(socket, reqId, "START_FAILED", errorMessage(err));
    }

    replyOk<BridgeStartResult>(socket, reqId, {
      taskId,
      status: "running",
      bridgeId: sockInfo.bridgeId,
      ...(sessionId ? { sessionId } : {}),
      cwd: task.cwd,
    });
  };

  const waitTask = (socket: Socket, reqId: string, raw: Record<string, unknown>): void => {
    const taskId = raw.taskId;
    if (!isNonEmptyString(taskId)) {
      return replyError(socket, reqId, "INVALID_PARAMS", "Field 'taskId' must be a non-empty string.");
    }
    const timeoutMs = raw.timeoutMs;
    if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0)) {
      return replyError(socket, reqId, "INVALID_PARAMS", "Field 'timeoutMs' must be a non-negative finite number.");
    }
    const cached = completedCache.get(taskId);
    if (cached) return replyOk(socket, reqId, cached);
    const settling = settlingTasks.get(taskId);
    if (settling) return attachWaiter(socket, reqId, settling.waiters, () => settling.snapshot, timeoutMs);
    if (activeTask?.taskId === taskId) {
      const task = activeTask;
      return attachWaiter(socket, reqId, task.waiters, () => buildProgress(task), timeoutMs);
    }
    replyError(socket, reqId, "NOT_FOUND", `Unknown bridge task '${taskId}'.`);
  };

  const killOwnedBgTasks = async (task: ActiveTask): Promise<string[]> => {
    const failures: string[] = [];
    const attempted = new Set<string>();
    while (true) {
      const runningIds = [...task.ownedBg].filter(
        (id) => !attempted.has(id) && state.bgTasks.get(id)?.status === "running",
      );
      if (runningIds.length === 0) break;
      runningIds.forEach((id) => attempted.add(id));
      await Promise.all(
        runningIds.map(async (id) => {
          try {
            const res = await options.asyncBash.manager.killTask(id);
            if (!res.ok) throw new Error(res.reason ?? `Failed to kill background task '${id}'`);
            if (state.bgTasks.get(id)?.status === "running") {
              throw new Error(`Background task '${id}' is still running after killTask`);
            }
          } catch (err) {
            failures.push(`${id}: ${errorMessage(err)}`);
          }
        }),
      );
    }
    return failures;
  };

  const updateCtx = (ctx?: ExtensionContext): ExtensionContext | undefined => (ctx ? (latestCtx = ctx) : latestCtx);
  const isStreamingTask = (task: ActiveTask, ctx = latestCtx): boolean =>
    Boolean(ctx && !ctx.isIdle() && state.currentRunBridgeTaskId === task.taskId);
  const onBranchChanged = (ctx: ExtensionContext, reason: string): void => {
    latestCtx = ctx;
    detachedGoalRunId = undefined;
    pruneStaleManualWakes();
    cancelIfBranchChanged(ctx, reason);
  };
  const startListening = async (ctx: ExtensionContext, name?: string, auto = false): Promise<void> => {
    try {
      const started = await socketServer.start(name);
      refreshStatus(ctx);
      if (!auto) notifyUser(ctx, `Remote bridge listening: ${formatBridgeLabel(started)} at ${started.socketPath}`, "info");
    } catch (err) {
      notifyUser(ctx, `Failed to ${auto ? "auto-start" : "start"} remote bridge: ${errorMessage(err)}`, "error");
    }
  };

  const cancelTask = async (socket: Socket, reqId: string, raw: Record<string, unknown>): Promise<void> => {
    const reqTaskId = raw.taskId;
    if (reqTaskId !== undefined && !isNonEmptyString(reqTaskId)) {
      return replyError(socket, reqId, "INVALID_PARAMS", "Field 'taskId' must be a non-empty string when provided.");
    }
    if (!activeTask || (reqTaskId !== undefined && activeTask.taskId !== reqTaskId)) {
      const msg = reqTaskId ? `No active bridge task matching '${reqTaskId}'.` : "No active bridge task to cancel.";
      return replyError(socket, reqId, "NOT_FOUND", msg);
    }

    const task = activeTask;
    if (task.phase === "cancelling") {
      return replyOk<BridgeCancelResult>(socket, reqId, { taskId: task.taskId, status: "cancelling" });
    }

    const prevPhase = task.phase;
    task.phase = "cancelling";
    task.cancelCleanup = true;
    clearPendingTaskWork(task, "aborted");
    let killFailures: string[] = [];
    try {
      stopGoalIfMatches(task.goalRunId, BRIDGE_CANCEL_REASON);
      if (isStreamingTask(task)) latestCtx!.abort();
      killFailures = await killOwnedBgTasks(task);
      if (killFailures.length === 0) task.cancelError = undefined;
    } finally {
      task.cancelCleanup = false;
    }

    if (activeTask !== task) return replyError(socket, reqId, "BRIDGE_CLOSED", "Bridge closed during cancellation.");
    if (killFailures.length > 0) {
      const errMsg = `Failed to terminate owned background task(s): ${killFailures.join("; ")}`;
      task.phase = prevPhase;
      task.cancelError = errMsg;
      if (!isStreamingTask(task) && latestCtx?.isIdle()) {
        trySettle(task, false, false);
        scheduleDeferredWake(latestCtx);
      }
      return replyError(socket, reqId, "CANCEL_FAILED", errMsg);
    }
    if (isStreamingTask(task)) {
      return replyOk<BridgeCancelResult>(socket, reqId, { taskId: task.taskId, status: "cancelling" });
    }

    finishTask(task, "cancelled", BRIDGE_CANCEL_REASON, false);
    if (latestCtx?.isIdle()) {
      options.onIdleTaskCancelled?.(latestCtx);
      scheduleDeferredWake(latestCtx);
    }
    replyOk<BridgeCancelResult>(socket, reqId, { taskId: task.taskId, status: "cancelled" });
  };

  const refreshStatus = (ctx?: ExtensionContext): void => {
    const target = updateCtx(ctx);
    if (!target?.hasUI) return;
    const info = socketServer.getInfo();
    if (target.mode === "tui") {
      options.onTuiStatusChange?.(info ? (info.name ? `bridge:${info.name}` : "bridge") : undefined);
      return;
    }
    target.ui.setStatus(BRIDGE_STATUS_KEY, info ? (info.name ? `BRIDGE:${info.name}` : "BRIDGE") : undefined);
  };

  const socketServer = createBridgeSocketServer({
    socketDir: options.socketDir,
    isShuttingDown: () => state.shuttingDown,
    onRequest: async (socket, reqId, type, raw) => {
      if (type === "info") {
        const info = socketServer.getInfo();
        const sessionId = getSessionId(latestCtx);
        const model = formatModel(latestCtx);
        return replyOk<BridgeInfo>(socket, reqId, {
          bridgeId: info?.bridgeId ?? "",
          ...(info?.name ? { name: info.name } : {}),
          pid: process.pid,
          cwd: latestCtx?.cwd ?? process.cwd(),
          ...(sessionId ? { sessionId } : {}),
          ...(model ? { model } : {}),
          inTmux: Boolean(process.env.TMUX),
          busy: checkHostBusy(latestCtx, true) !== null,
          activeTaskId: activeTask?.taskId ?? null,
        });
      }
      if (type === "start") return startTask(socket, reqId, raw);
      if (type === "wait") return waitTask(socket, reqId, raw);
      if (type === "cancel") return cancelTask(socket, reqId, raw);
      replyError(socket, reqId, "UNKNOWN_TYPE", `Unsupported request type '${String(type)}'.`);
    },
    onStopping: (reason) => {
      const outcome: WaiterOutcome = { ok: false, error: { code: "BRIDGE_CLOSED", message: reason } };
      if (activeTask) {
        const task = activeTask;
        detachTask(task, state.shuttingDown ? "done" : "closed");
        notifyWaiters(task.waiters, outcome);
      }
      for (const entry of settlingTasks.values()) notifyWaiters(entry.waiters, outcome);
      settlingTasks.clear();
      refreshStatus();
      if (!state.shuttingDown) scheduleDeferredWake(latestCtx);
    },
  });

  pi.registerCommand("bridge", {
    description: "Control the local Unix Socket remote bridge (/bridge [status | on [name] | off])",
    handler: async (args, ctx) => {
      latestCtx = ctx;
      state.hostMode = ctx.mode;
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const sub = (tokens[0] ?? "status").toLowerCase();
      const info = socketServer.getInfo();

      if (sub === DISPATCH_SUBCOMMAND) return void (tokens.length === 2 && dispatchTask(tokens[1]!, ctx));
      if (sub === WAKE_SUBCOMMAND) return void (tokens.length === 2 && dispatchDeferredWake(tokens[1]!, ctx));
      if (sub === "status") {
        const elapsed = activeTask ? formatElapsed(Date.now() - activeTask.startedAt) : "";
        const msg = !info
          ? "Remote bridge: off. Run /bridge on [name] to start listening."
          : [
              "Remote bridge: on",
              `ID: ${formatBridgeLabel(info)}`,
              `Socket: ${info.socketPath}`,
              activeTask ? `Active task: ${activeTask.taskId} (${activeTask.phase}, ${elapsed})` : "Active task: none",
            ].join("\n");
        return notifyUser(ctx, msg, "info");
      }
      if (sub === "off") {
        if (!info) return notifyUser(ctx, "Remote bridge is already off.", "info");
        await socketServer.stop("Bridge closed via /bridge off.");
        return notifyUser(ctx, "Remote bridge stopped.", "info");
      }
      if (sub !== "on") return notifyUser(ctx, "Usage: /bridge [status | on [name] | off]", "warning");
      if (!isLongLivedMode(ctx.mode)) {
        return notifyUser(ctx, "Remote bridge can only be enabled in interactive TUI or RPC sessions.", "error");
      }
      if (tokens.length > 2) return notifyUser(ctx, "Usage: /bridge on [name]", "warning");
      const name = tokens[1];
      if (name !== undefined && !BRIDGE_NAME_REGEX.test(name)) {
        return notifyUser(ctx, "Invalid bridge name. Use 1-32 characters matching [a-zA-Z0-9._-].", "warning");
      }
      if (info) {
        return notifyUser(ctx, `Remote bridge is already active (${formatBridgeLabel(info)}) at ${info.socketPath}.`, "info");
      }
      await startListening(ctx, name, false);
    },
  });

  const abortStaleRun = (ctx: ExtensionContext): true => {
    state.bridgeAbortKind = "stale_run";
    state.currentRunBridgeTaskId = null;
    ctx.abort();
    return true;
  };

  const interceptStaleBeforeAgentStart = (rawEvent: unknown, ctx: ExtensionContext): boolean => {
    latestCtx = ctx;
    if (!isRecord(rawEvent)) return false;
    const isCustom = rawEvent.messageType === "custom";
    const bgId = isCustom ? extractBgTaskId(rawEvent.message) : undefined;
    if (bgId && cancelledIdleWakes.delete(bgId)) return abortStaleRun(ctx);

    // Consume aborted ALS token BEFORE cancelledGoalRunIds so a cancelled /goal's own goal-start
    // always clears token.status="done" and cannot leak into a later manual /goal in _deferredSettledActions.
    const token = submissionContext.getStore();
    if (token?.status === "aborted" && matchesSubmissionTrigger(token, rawEvent)) {
      if (token.isGoal) stopGoalIfMatches(extractGoalMessageRunId(rawEvent.message), BRIDGE_CANCEL_REASON, ctx);
      // Pi's before_agent_start cannot drop the user entry; ctx.abort() guarantees 0 LLM/tool calls.
      token.status = "done";
      return abortStaleRun(ctx);
    }

    const msgGoalRunId = isCustom ? extractGoalMessageRunId(rawEvent.message) : undefined;
    if (
      msgGoalRunId &&
      (cancelledGoalRunIds.has(msgGoalRunId) ||
        (activeTask?.phase === "cancelling" && activeTask.goalRunId === msgGoalRunId))
    ) {
      stopGoalIfMatches(msgGoalRunId, BRIDGE_CANCEL_REASON, ctx);
      return abortStaleRun(ctx);
    }
    return false;
  };

  pi.on("input", (event, ctx) => {
    latestCtx = ctx;
    if (event.source !== "extension") return { action: "continue" };
    const token = submissionContext.getStore();
    if (token?.status === "aborted") {
      token.status = "done";
      return { action: "handled" };
    }
    return { action: "continue" };
  });

  pi.on("before_agent_start", (event, ctx) => {
    latestCtx = ctx;
    state.currentRunBridgeTaskId = null;
    if (state.bridgeAbortKind === "stale_run" || interceptStaleBeforeAgentStart(event, ctx)) return undefined;
    if (!event || (event.messageType !== "user" && event.messageType !== "custom")) return undefined;

    const token = submissionContext.getStore();
    const rawEvent = event as unknown as Record<string, unknown>;
    if (token?.status === "pending" && matchesSubmissionTrigger(token, rawEvent)) {
      token.status = "done";
      if (!activeTask || activeTask.taskId !== token.taskId) return undefined;
      if (!token.isGoal) {
        claimRun(activeTask, ctx);
      } else if (state.currentRunGoalId && state.currentRunGoalId === (activeTask.goalRunId ?? state.goal.goalRunId)) {
        activeTask.goalRunId = state.currentRunGoalId;
        claimRun(activeTask, ctx);
      }
      return undefined;
    }

    if (!isLiveRunningTask(activeTask)) return undefined;
    if (activeTask.submission.isGoal) {
      if (state.currentRunGoalId !== null && activeTask.goalRunId === state.currentRunGoalId) {
        claimRun(activeTask, ctx);
      }
      return undefined;
    }
    const bgId = event.messageType === "custom" ? extractBgTaskId(event.message) : undefined;
    if (bgId && activeTask.pendingWake.get(bgId) === "sent") {
      activeTask.pendingWake.delete(bgId);
      claimRun(activeTask, ctx);
    }
    return undefined;
  });

  pi.on("turn_end", (event) => {
    const task = isOwnedActiveRun();
    if (!isNormalRunningTask(task) || state.shuttingDown || event.outcome !== "completed" || event.toolResults.length > 0) {
      return undefined;
    }
    const pending = firstPendingWake(task, "turn");
    if (!pending) return undefined;
    task.pendingWake.delete(pending[0]);
    return { entries: [...event.entries, { type: "custom_message", ...pending[1] }], continue: true };
  });

  pi.on("message_end", (event, ctx) => {
    latestCtx = ctx;
    const task = isOwnedActiveRun();
    const msg = event.message as unknown as Record<string, unknown> | undefined;
    if (!task || !isRecord(msg) || msg.role !== "assistant") return;
    task.stats.turns += 1;
    task.finalSummary = extractAssistantText(msg.content);
    const errText = isNonEmptyString(msg.errorMessage) ? msg.errorMessage : undefined;
    task.lastError = msg.stopReason === "error" ? (errText ?? "Agent run ended with error") : errText;
    if (isRecord(msg.usage)) accumulateUsage(task.usage, msg.usage);
  });

  pi.on("tool_execution_start", (event, ctx) => {
    latestCtx = ctx;
    const task = isOwnedActiveRun();
    if (!task) return;
    task.stats.toolCalls += 1;
    task.stats.lastTool = event.toolName;
  });

  pi.on("tool_execution_end", (event, ctx) => {
    latestCtx = ctx;
    const task = isOwnedActiveRun();
    if (task && event.isError) task.stats.toolErrors += 1;
  });

  return {
    interceptStaleBeforeAgentStart,
    onSessionStart: async (ctx) => {
      onBranchChanged(ctx, "session changed");
      if (socketServer.getInfo()) return refreshStatus(ctx);
      if (options.config.autoStart && ctx.mode === "tui" && !state.shuttingDown) await startListening(ctx, undefined, true);
    },
    onSessionTree: (ctx) => onBranchChanged(ctx, "session branch changed"),
    onSessionShutdown: async () => {
      deferredManualWakes.clear();
      pendingWakeDispatch = undefined;
      await socketServer.stop("Pi session shutting down.");
      cancelledIdleWakes.clear();
      cancelledGoalRunIds.clear();
      detachedGoalRunId = undefined;
      state.currentRunBridgeTaskId = null;
      state.bridgeAbortKind = "none";
    },
    onBgTaskPublished: (task) => {
      if (activeTask && task.bridgeTaskId === activeTask.taskId) activeTask.ownedBg.add(task.id);
    },
    onBgTaskComplete: (event, triggerTurn, message, ctx) => {
      const targetCtx = updateCtx(ctx);
      const task = activeTask;
      if (!task || !task.ownedBg.delete(event.task.id)) {
        const isOrphanDelegated =
          (event.task.bridgeTaskId !== undefined && !event.task.goalRunId) ||
          (event.task.goalRunId !== undefined && cancelledGoalRunIds.has(event.task.goalRunId));
        if (isOrphanDelegated) {
          if (triggerTurn && targetCtx?.isIdle()) options.onIdleTaskCancelled?.(targetCtx);
          return "drop";
        }
        if (!event.task.goalRunId && shouldDeferManualWake()) {
          deferredManualWakes.set(event.task.id, message);
          return "defer";
        }
        return "send";
      }
      if (task.phase === "cancelling" || task.cancelCleanup || task.cancelError) {
        if (task.cancelError && !task.cancelCleanup && targetCtx?.isIdle()) trySettle(task);
        return "drop";
      }
      if (task.branchEpoch !== state.branchEpoch) return "drop";
      if (task.submission.isGoal) return "send";

      const delivery = state.currentRunBridgeTaskId === task.taskId ? "turn" : "idle";
      task.pendingWake.set(event.task.id, { message, delivery });
      if (delivery === "idle") scheduleDeferredWake(targetCtx);
      return "defer";
    },
    onGoalTerminal: (goal, ctx) => {
      if (
        detachedGoalRunId !== undefined &&
        goal.goalRunId === detachedGoalRunId &&
        state.currentRunGoalId !== detachedGoalRunId
      ) {
        detachedGoalRunId = undefined;
      }
      const targetCtx = updateCtx(ctx);
      const task = activeTask;
      if (task?.cancelCleanup) return;
      const drain = !(goal.status === "stopped" && goal.stopReason === "aborted by user");
      if (task) {
        if (task.goalRunId === goal.goalRunId) {
          if (isStreamingTask(task, targetCtx)) return;
          trySettle(task, false, false);
        } else if (task.cancelError && targetCtx?.isIdle()) {
          trySettle(task, false, false);
        }
      }
      if (drain) scheduleDeferredWake(targetCtx);
    },
    hasPendingBgWake: () =>
      (isNormalRunningTask(activeTask) && activeTask.pendingWake.size > 0) || deferredManualWakes.size > 0,
    onAgentSettled: (event, ctx) => {
      latestCtx = ctx;
      if (!state.goal.active) detachedGoalRunId = undefined;
      const isStaleRun = state.bridgeAbortKind === "stale_run";
      state.bridgeAbortKind = "none";
      const task = activeTask;
      const wasOwned = task !== null && state.currentRunBridgeTaskId === task.taskId;
      state.currentRunBridgeTaskId = null;
      const wasCancelAbort = wasOwned && (task.phase === "cancelling" || task.cancelError !== undefined);
      const userAborted = event.aborted && !isStaleRun && !wasCancelAbort;

      if (task && !task.cancelCleanup) {
        if (wasOwned) {
          if (!event.aborted && !task.lastError) {
            for (const e of task.pendingWake.values()) if (e !== "sent" && e.delivery === "turn") e.delivery = "idle";
          }
          trySettle(task, event.aborted, false);
        } else if (task.goalRunId) {
          trySettle(task, false, false);
        } else if (!task.submission.isGoal && task.phase === "running" && ctx.isIdle()) {
          if (userAborted && task.pendingWake.size > 0) {
            if (!hasRunningOwnedBg(task)) {
              finishTask(task, "failed", "Background task wakeup was interrupted when an unrelated run was aborted", false);
            } else {
              clearTaskWakeDispatch(task.taskId);
              recordSentIdleWakesAsCancelled(task, true);
            }
          } else {
            trySettle(task, false, false);
          }
        }
      }
      if (userAborted) flushManualWakesPassively(ctx);
      else scheduleDeferredWake(ctx);
    },
    getState: () => {
      const info = socketServer.getInfo();
      return {
        listening: info !== null,
        bridgeId: info?.bridgeId ?? null,
        ...(info?.name ? { name: info.name } : {}),
        socketPath: info?.socketPath ?? null,
        activeTaskId: activeTask?.taskId ?? null,
      };
    },
  };
}
