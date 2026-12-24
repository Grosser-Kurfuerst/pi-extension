import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { chmod, mkdir, unlink } from "node:fs/promises";
import net, { type Server, type Socket } from "node:net";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BgTaskCompletionEvent, BgTaskManager, BgTaskRecord } from "../lib/bg-task-manager.ts";
import {
  GOAL_START_MESSAGE_TYPE,
  GOAL_STOP_REASON_USER,
  isLongLivedMode,
  parseGoalCommandArgs,
} from "../lib/goal-state.ts";
import {
  accumulateUsage,
  extractAssistantText,
  JsonlLineSplitter,
  type SubagentUsage,
} from "../lib/jsonl-parser.ts";
import { getDefaultBridgeSocketDir, type BridgeConfig } from "../lib/pi-config.ts";
import type { GoalState, RuntimeState } from "../lib/runtime-state.ts";
import { formatElapsed } from "../lib/tui-text.ts";
import { capTextToUtf8Bytes } from "../lib/web-text.ts";

export const BRIDGE_STATUS_KEY = "pi-kit-bridge";
export const BRIDGE_NAME_REGEX = /^[a-zA-Z0-9._-]{1,32}$/;
export const DEFAULT_START_TIMEOUT_MS = 10_000;
export const MAX_BRIDGE_REQUEST_BYTES = 2 * 1024 * 1024;
export const COMPLETED_CACHE_LIMIT = 20;
export const FINAL_SUMMARY_MAX_BYTES = 8 * 1024;
export const CHANGED_FILES_MAX_BYTES = 4 * 1024;
export const ERROR_TEXT_MAX_BYTES = 2 * 1024;
export const BRIDGE_CANCEL_REASON = "cancelled by client";

const UNSUPPORTED_SLASH_MESSAGE =
  "Unsupported slash command. External delegation only accepts regular task prompts, /skill:<name> ..., or /goal <objective>.";

export type BridgeTaskUsage = SubagentUsage;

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

export interface BridgeTaskProgress {
  taskId: string;
  status: "running";
  elapsedMs: number;
  turns: number;
  toolCalls: number;
  toolErrors: number;
  lastTool?: string;
}

export interface BridgeTaskResult {
  taskId: string;
  bridgeId: string;
  sessionId?: string;
  status: "completed" | "failed" | "cancelled";
  model?: string;
  durationMs: number;
  turns: number;
  toolCalls: number;
  toolErrors: number;
  lastTool?: string;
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
export interface BridgeErrorPayload {
  code: string;
  message: string;
}

export type BridgeRequest =
  | { id: string; type: "info" }
  | { id: string; type: "start"; task: string }
  | { id: string; type: "wait"; taskId: string; timeoutMs?: number }
  | { id: string; type: "cancel"; taskId?: string };

export type BridgeResponse<T = unknown> =
  | { id: string | null; ok: true; data: T }
  | { id: string | null; ok: false; error: BridgeErrorPayload };

export interface RemoteBridgeOptions {
  config: BridgeConfig;
  asyncBash: { manager: Pick<BgTaskManager, "killTask"> };
  goalMode: { stopActiveGoal: (reason: string, ctx?: ExtensionContext) => boolean };
  onIdleTaskCancelled?: (ctx: ExtensionContext) => void;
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
  onBgTaskComplete: (event: BgTaskCompletionEvent, triggerTurn: boolean) => void;
  onGoalTerminal: (goal: GoalState, ctx?: ExtensionContext) => void;
  getState: () => {
    listening: boolean;
    bridgeId: string | null;
    name?: string;
    socketPath: string | null;
    activeTaskId: string | null;
  };
}

interface TaskWaiter {
  onResult: (result: BridgeTaskResult) => void;
  onError: (error: BridgeErrorPayload) => void;
  dispose: () => void;
}

interface BridgeSubmissionToken {
  readonly taskId: string;
  readonly isGoalTask: boolean;
  readonly goalObjective?: string;
  readonly goalMaxTurns?: number;
  goalRunId: string | null;
  seenInAls: boolean;
  status: "pending" | "claimed" | "cancelled" | "timed_out" | "consumed";
}

interface ActiveBridgeTask {
  taskId: string;
  bridgeId: string;
  sessionId?: string;
  cwd: string;
  model?: string;
  startedAt: number;
  branchEpoch: number;
  isGoalTask: boolean;
  submission: BridgeSubmissionToken;
  phase: "starting" | "running";
  cancelling: boolean;
  cancelCleanupInProgress: boolean;
  cancelError?: string;
  goalRunId: string | null;
  ownedBgTaskIds: Set<string>;
  pendingWakeBgTaskIds: Set<string>;
  turns: number;
  toolCalls: number;
  toolErrors: number;
  lastTool?: string;
  usage: BridgeTaskUsage;
  finalSummary: string;
  lastAssistantStopReason?: string;
  lastAssistantErrorMessage?: string;
  startTimer?: ReturnType<typeof setTimeout>;
  waiters: Set<TaskWaiter>;
}

interface SettlingTaskEntry {
  snapshot: BridgeTaskProgress;
  waiters: Set<TaskWaiter>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatModel(ctx: ExtensionContext | undefined): string | undefined {
  return ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
}

function getSessionId(ctx: ExtensionContext | undefined): string | undefined {
  const id = ctx?.sessionManager?.getSessionId?.();
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function writeJsonLine(socket: Socket, payload: BridgeResponse): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // Ignore write failures on disconnecting clients.
  }
}

function replyOk<T>(socket: Socket, id: string, data: T): void {
  writeJsonLine(socket, { id, ok: true, data });
}

function replyError(socket: Socket, id: string | null, code: string, message: string): void {
  writeJsonLine(socket, { id, ok: false, error: { code, message } });
}

function drainWaiters(waiters: Set<TaskWaiter>, notify: (waiter: TaskWaiter) => void): void {
  const snapshot = [...waiters];
  waiters.clear();
  for (const waiter of snapshot) {
    waiter.dispose();
    notify(waiter);
  }
}

function attachWaiter(
  socket: Socket,
  reqId: string,
  waiters: Set<TaskWaiter>,
  getProgress: () => BridgeTaskProgress,
  timeoutMs: number | undefined,
): void {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const dispose = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    waiters.delete(waiter);
    socket.off("close", onSocketClose);
  };

  const finish = (send?: () => void): void => {
    if (done) return;
    done = true;
    dispose();
    send?.();
  };

  const onSocketClose = (): void => finish();
  const waiter: TaskWaiter = {
    onResult: (result) => finish(() => replyOk(socket, reqId, result)),
    onError: (error) => finish(() => replyError(socket, reqId, error.code, error.message)),
    dispose,
  };

  waiters.add(waiter);
  socket.once("close", onSocketClose);

  if (typeof timeoutMs === "number" && timeoutMs > 0) {
    timer = setTimeout(() => finish(() => replyOk(socket, reqId, getProgress())), timeoutMs);
    timer.unref?.();
  }
}

function execGit(args: string[], cwd: string): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["--no-optional-locks", ...args],
      { cwd, timeout: 5_000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        resolve(err ? { ok: false, stdout: "" } : { ok: true, stdout: stdout.replace(/\r\n/g, "\n").trimEnd() });
      },
    );
  });
}

async function collectChangedFiles(cwd: string): Promise<string | undefined> {
  const [statusRes, diffRes] = await Promise.all([
    execGit(["status", "--short"], cwd),
    execGit(["diff", "--stat"], cwd),
  ]);
  if (!statusRes.ok && !diffRes.ok) return undefined;
  const parts = [statusRes.stdout, diffRes.stdout].filter((s) => s.length > 0);
  if (parts.length === 0) return undefined;
  return capTextToUtf8Bytes(parts.join("\n\n"), CHANGED_FILES_MAX_BYTES, "\n...[truncated]");
}

function mapGoalTerminal(
  goal: GoalState,
  lastAssistantError?: string,
): { status: "completed" | "failed" | "cancelled"; error?: string } | null {
  if (goal.active || goal.status === "active") return null;
  if (goal.status === "completed") return { status: "completed" };
  if (goal.status === "exhausted") return { status: "failed", error: "Goal turn budget exhausted" };
  if (goal.status === "stopped") {
    const reason = goal.stopReason;
    if (
      reason === GOAL_STOP_REASON_USER ||
      reason === "aborted by user" ||
      reason === BRIDGE_CANCEL_REASON
    ) {
      return { status: "cancelled", error: reason };
    }
    const base = reason ?? "Goal stopped unexpectedly";
    const error =
      lastAssistantError && !base.includes(lastAssistantError)
        ? `${base}: ${lastAssistantError}`
        : base;
    return { status: "failed", error };
  }
  return { status: "failed", error: `Unexpected goal status: ${goal.status}` };
}

function validateTaskPrompt(
  task: string,
  state: RuntimeState,
):
  | {
      ok: true;
      normalizedTask: string;
      isGoalTask: boolean;
      goalObjective?: string;
      goalMaxTurns?: number;
    }
  | { ok: false; code: string; message: string } {
  const trimmedStart = task.trimStart();
  if (!trimmedStart.startsWith("/")) {
    return { ok: true, normalizedTask: task, isGoalTask: false };
  }

  if (trimmedStart.startsWith("/skill:")) {
    if (!/^\/skill:[^\s]+/.test(trimmedStart)) {
      return { ok: false, code: "UNSUPPORTED_COMMAND", message: UNSUPPORTED_SLASH_MESSAGE };
    }
    // Pi's _expandSkillCommand splits strictly on ASCII space (0x20).
    const normalizedTask = /^\/skill:[^\s]+\s+\S/.test(trimmedStart)
      ? trimmedStart.replace(/^(\/skill:[^\s]+)\s+/, "$1 ")
      : trimmedStart.trimEnd();
    return { ok: true, normalizedTask, isGoalTask: false };
  }

  if (/^\/goal(?:\s|$)/.test(trimmedStart)) {
    const rawArgs = trimmedStart.slice("/goal".length);
    const parsed = parseGoalCommandArgs(rawArgs);
    if (parsed.kind === "status" || parsed.kind === "stop" || rawArgs.trim().length === 0) {
      return { ok: false, code: "UNSUPPORTED_COMMAND", message: UNSUPPORTED_SLASH_MESSAGE };
    }
    if (parsed.kind === "error") {
      return { ok: false, code: "INVALID_PARAMS", message: parsed.message };
    }
    if (state.plan.active) {
      return {
        ok: false,
        code: "PLAN_MODE_ACTIVE",
        message: "Cannot start /goal while /plan read-only mode is active. Run /plan off first.",
      };
    }
    // Pi's extension command parser splits strictly on ASCII space (0x20).
    return {
      ok: true,
      normalizedTask: trimmedStart.replace(/^\/goal\s+/, "/goal "),
      isGoalTask: true,
      goalObjective: parsed.objective,
      goalMaxTurns: parsed.maxTurns,
    };
  }

  return { ok: false, code: "UNSUPPORTED_COMMAND", message: UNSUPPORTED_SLASH_MESSAGE };
}

function matchesSubmissionTrigger(
  token: BridgeSubmissionToken,
  rawEvent: Record<string, unknown>,
): boolean {
  if (!token.isGoalTask) {
    return rawEvent.messageType === "user";
  }
  if (rawEvent.messageType !== "custom") return false;
  const msg = isRecord(rawEvent.message) ? rawEvent.message : undefined;
  if (msg?.customType !== GOAL_START_MESSAGE_TYPE) return false;
  if (token.goalRunId === null) return true;
  const details = isRecord(msg.details) ? msg.details : undefined;
  return typeof details?.goalRunId === "string" && details.goalRunId === token.goalRunId;
}

function matchesDeferredGoalEvent(
  token: BridgeSubmissionToken,
  rawEvent: Record<string, unknown>,
): boolean {
  if (!token.isGoalTask || rawEvent.messageType !== "custom") return false;
  const msg = isRecord(rawEvent.message) ? rawEvent.message : undefined;
  if (msg?.customType !== GOAL_START_MESSAGE_TYPE) return false;
  const details = isRecord(msg.details) ? msg.details : undefined;
  if (token.goalRunId !== null) {
    return typeof details?.goalRunId === "string" && details.goalRunId === token.goalRunId;
  }
  if (typeof details?.maxTurns !== "number" || details.maxTurns !== token.goalMaxTurns) {
    return false;
  }
  if (typeof details.objective === "string") {
    return details.objective === token.goalObjective;
  }
  return (
    typeof msg.content === "string" &&
    msg.content.startsWith(`[goal-start] Objective (budget: ${token.goalMaxTurns} turns): ${token.goalObjective}\n`)
  );
}

/** Manages Unix Domain Socket listening, 0o700/0o600 permissions, 2 MiB framing, and clean unlink. */
function createBridgeSocketServer(params: {
  socketDir?: string;
  isShuttingDown: () => boolean;
  onRequest: (socket: Socket, reqId: string, type: unknown, raw: Record<string, unknown>) => Promise<void> | void;
  onStopping: (reason: string) => void;
}) {
  let server: Server | null = null;
  let bridgeId: string | null = null;
  let bridgeName: string | undefined;
  let socketPath: string | null = null;
  let generation = 0;
  let exitHandlerAttached = false;
  const openSockets = new Set<Socket>();

  const syncExitCleanup = (): void => {
    if (!socketPath) return;
    try {
      unlinkSync(socketPath);
    } catch {
      // Ignore cleanup errors during process exit.
    }
  };

  const setExitHandler = (attach: boolean): void => {
    if (attach === exitHandlerAttached) return;
    exitHandlerAttached = attach;
    if (attach) process.on("exit", syncExitCleanup);
    else process.off("exit", syncExitCleanup);
  };

  const handleLine = async (socket: Socket, line: string): Promise<void> => {
    if (Buffer.byteLength(line, "utf8") > MAX_BRIDGE_REQUEST_BYTES) {
      replyError(socket, null, "REQUEST_TOO_LARGE", "Request exceeds 2 MiB limit.");
      socket.end();
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      replyError(socket, null, "INVALID_REQUEST", "Request line is not valid JSON.");
      return;
    }

    if (!isRecord(parsed)) {
      replyError(socket, null, "INVALID_REQUEST", "Request must be a JSON object.");
      return;
    }

    let reqId: string | null = null;
    try {
      reqId = typeof parsed.id === "string" && parsed.id.length > 0 ? parsed.id : null;
      if (reqId === null) {
        replyError(socket, null, "INVALID_REQUEST", "Request 'id' must be a non-empty string.");
        return;
      }
      await params.onRequest(socket, reqId, parsed.type, parsed);
    } catch (err) {
      replyError(socket, reqId, "INTERNAL_ERROR", err instanceof Error ? err.message : String(err));
    }
  };

  const handleConnection = (socket: Socket): void => {
    openSockets.add(socket);
    const splitter = new JsonlLineSplitter();
    let currentLineBytes = 0;
    let rejected = false;

    const rejectOversize = (): void => {
      rejected = true;
      replyError(socket, null, "REQUEST_TOO_LARGE", "Request exceeds 2 MiB limit.");
      socket.end();
    };

    socket.on("error", () => {});
    socket.on("close", () => openSockets.delete(socket));

    socket.on("data", (chunk: Buffer) => {
      if (rejected) return;
      let start = 0;
      for (let i = 0; i < chunk.length; i += 1) {
        if (chunk[i] === 0x0a) {
          if (currentLineBytes + (i - start) > MAX_BRIDGE_REQUEST_BYTES) {
            rejectOversize();
            return;
          }
          currentLineBytes = 0;
          start = i + 1;
        }
      }
      currentLineBytes += chunk.length - start;
      if (currentLineBytes > MAX_BRIDGE_REQUEST_BYTES) {
        rejectOversize();
        return;
      }
      splitter.push(chunk, (line) => {
        if (!rejected) void handleLine(socket, line);
      });
    });

    socket.on("end", () => {
      if (rejected) return;
      splitter.flush((line) => {
        if (!rejected) void handleLine(socket, line);
      });
    });
  };

  const start = async (
    name?: string,
  ): Promise<{ bridgeId: string; socketPath: string; name?: string }> => {
    const gen = ++generation;
    const dir = params.socketDir ?? getDefaultBridgeSocketDir();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    if (gen !== generation || params.isShuttingDown()) {
      throw new Error("Bridge startup cancelled.");
    }

    const nextId = `b-${randomBytes(4).toString("hex")}`;
    const nextPath = path.join(dir, `${nextId}.sock`);
    const nextServer = net.createServer(handleConnection);

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        nextServer.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        nextServer.off("error", onError);
        resolve();
      };
      nextServer.once("error", onError);
      nextServer.once("listening", onListening);
      nextServer.listen(nextPath);
    });

    try {
      await chmod(nextPath, 0o600);
      if (gen !== generation || params.isShuttingDown()) {
        throw new Error("Bridge startup cancelled.");
      }
    } catch (err) {
      await new Promise<void>((resolve) => nextServer.close(() => resolve()));
      await unlink(nextPath).catch(() => {});
      throw err;
    }

    server = nextServer;
    bridgeId = nextId;
    bridgeName = name;
    socketPath = nextPath;
    setExitHandler(true);
    return { bridgeId: nextId, socketPath: nextPath, ...(name ? { name } : {}) };
  };

  const stop = async (reason = "Bridge closed."): Promise<void> => {
    generation += 1;
    const prevServer = server;
    const prevPath = socketPath;
    server = null;
    bridgeId = null;
    bridgeName = undefined;
    socketPath = null;
    setExitHandler(false);

    params.onStopping(reason);
    for (const sock of [...openSockets]) {
      try {
        sock.end();
      } catch {
        // Ignore end failures on closing sockets.
      }
    }

    if (prevServer) {
      await new Promise<void>((resolve) => {
        const forceTimer = setTimeout(() => {
          for (const sock of openSockets) sock.destroy();
          resolve();
        }, 500);
        forceTimer.unref?.();
        prevServer.close(() => {
          clearTimeout(forceTimer);
          resolve();
        });
      });
    }
    if (prevPath) {
      await unlink(prevPath).catch(() => {});
    }
  };

  return {
    start,
    stop,
    isListening: () => server !== null,
    getBridgeId: () => bridgeId,
    getBridgeName: () => bridgeName,
    getSocketPath: () => socketPath,
  };
}

export function registerRemoteBridge(
  pi: ExtensionAPI,
  state: RuntimeState,
  options: RemoteBridgeOptions,
): RemoteBridgeController {
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const submissionContext = new AsyncLocalStorage<BridgeSubmissionToken>();
  // Narrow fallback ONLY for Pi's `_deferredSettledActions` queue, which drops AsyncLocalStorage
  // when pi.sendUserMessage() is called while another extension's async `agent_settled` is running.
  const deferredSubmissions: BridgeSubmissionToken[] = [];
  const deferredAwaitingStart: BridgeSubmissionToken[] = [];
  let pendingExternalIdleInputs = 0;

  let latestCtx: ExtensionContext | undefined;
  let activeTask: ActiveBridgeTask | null = null;
  const settlingTasks = new Map<string, SettlingTaskEntry>();
  const completedCache = new Map<string, BridgeTaskResult>();

  const removeToken = (queue: BridgeSubmissionToken[], token: BridgeSubmissionToken): void => {
    const idx = queue.indexOf(token);
    if (idx !== -1) queue.splice(idx, 1);
  };

  const removeDeferredToken = (token: BridgeSubmissionToken): void => {
    removeToken(deferredSubmissions, token);
    removeToken(deferredAwaitingStart, token);
    if (deferredAwaitingStart.length === 0) pendingExternalIdleInputs = 0;
  };

  const getActiveAlsToken = (): BridgeSubmissionToken | undefined => {
    const token = submissionContext.getStore();
    if (!token || token.status === "claimed" || token.status === "consumed") return undefined;
    return token;
  };

  const markSubmissionStale = (
    task: ActiveBridgeTask,
    status: "cancelled" | "timed_out" | "consumed",
  ): void => {
    if (task.submission.status === "pending") {
      task.submission.status = status;
    }
    if (status === "consumed") removeDeferredToken(task.submission);
  };

  const notifyUser = (
    ctx: ExtensionContext | undefined,
    message: string,
    level: "info" | "warning" | "error",
  ): void => {
    if (ctx?.hasUI) ctx.ui.notify(message, level);
    else if (level !== "info") process.stderr.write(`[remote-bridge] ${message}\n`);
  };

  const clearStartTimer = (task: ActiveBridgeTask): void => {
    if (task.startTimer !== undefined) {
      clearTimeout(task.startTimer);
      task.startTimer = undefined;
    }
  };

  const recordCompletedResult = (result: BridgeTaskResult): void => {
    completedCache.delete(result.taskId);
    completedCache.set(result.taskId, result);
    while (completedCache.size > COMPLETED_CACHE_LIMIT) {
      const oldest = completedCache.keys().next().value;
      if (oldest === undefined) break;
      completedCache.delete(oldest);
    }
  };

  const buildProgress = (task: ActiveBridgeTask): BridgeTaskProgress => ({
    taskId: task.taskId,
    status: "running",
    elapsedMs: Math.max(0, Date.now() - task.startedAt),
    turns: task.turns,
    toolCalls: task.toolCalls,
    toolErrors: task.toolErrors,
    ...(task.lastTool ? { lastTool: task.lastTool } : {}),
  });

  const hasRemainingOwnedBgWork = (task: ActiveBridgeTask): boolean => {
    if (task.pendingWakeBgTaskIds.size > 0) return true;
    for (const bgId of task.ownedBgTaskIds) {
      if (state.bgTasks.get(bgId)?.status === "running") return true;
    }
    return false;
  };

  const isAssistantError = (task: ActiveBridgeTask): boolean =>
    task.lastAssistantStopReason === "error" ||
    (typeof task.lastAssistantErrorMessage === "string" &&
      task.lastAssistantErrorMessage.trim().length > 0);

  const isHostBusy = (ctx: ExtensionContext | undefined): boolean =>
    activeTask !== null || state.goal.active || Boolean(ctx && (!ctx.isIdle() || ctx.hasPendingMessages()));

  const stopOwnedGoalIfActive = (task: ActiveBridgeTask, reason: string): void => {
    if (
      task.isGoalTask &&
      state.goal.active &&
      (!task.goalRunId || state.goal.goalRunId === task.goalRunId)
    ) {
      options.goalMode.stopActiveGoal(reason, latestCtx);
    }
  };

  const beginSettle = (
    task: ActiveBridgeTask,
    status: "completed" | "failed" | "cancelled",
    error?: string,
  ): void => {
    if (activeTask !== task) return;
    activeTask = null;
    markSubmissionStale(
      task,
      status === "completed" ? "consumed" : status === "cancelled" ? "cancelled" : "timed_out",
    );

    clearStartTimer(task);
    if (state.currentRunBridgeTaskId === task.taskId) {
      state.currentRunBridgeTaskId = null;
    }

    const durationMs = Math.max(0, Date.now() - task.startedAt);
    const finalSummary = capTextToUtf8Bytes(task.finalSummary, FINAL_SUMMARY_MAX_BYTES, "\n...[truncated]");
    const cappedError =
      error && error.length > 0
        ? capTextToUtf8Bytes(error, ERROR_TEXT_MAX_BYTES, "...[truncated]")
        : undefined;

    const snapshot: Omit<BridgeTaskResult, "changedFiles"> = {
      taskId: task.taskId,
      bridgeId: task.bridgeId,
      ...(task.sessionId ? { sessionId: task.sessionId } : {}),
      status,
      ...(task.model ? { model: task.model } : {}),
      durationMs,
      turns: task.turns,
      toolCalls: task.toolCalls,
      toolErrors: task.toolErrors,
      ...(task.lastTool ? { lastTool: task.lastTool } : {}),
      usage: { ...task.usage },
      finalSummary,
      ...(cappedError ? { error: cappedError } : {}),
    };

    const entry: SettlingTaskEntry = {
      snapshot: { ...buildProgress(task), elapsedMs: durationMs },
      waiters: task.waiters,
    };
    settlingTasks.set(task.taskId, entry);

    void collectChangedFiles(task.cwd).then((changedFiles) => {
      const result: BridgeTaskResult = { ...snapshot, ...(changedFiles ? { changedFiles } : {}) };
      recordCompletedResult(result);
      if (settlingTasks.get(task.taskId) !== entry) return;
      settlingTasks.delete(task.taskId);
      drainWaiters(entry.waiters, (waiter) => waiter.onResult(result));
    });
  };

  const settleIdleTask = (task: ActiveBridgeTask): void => {
    if (task.cancelError) beginSettle(task, "failed", task.cancelError);
    else if (task.cancelling) beginSettle(task, "cancelled", BRIDGE_CANCEL_REASON);
    else if (isAssistantError(task)) {
      beginSettle(task, "failed", task.lastAssistantErrorMessage ?? "Agent run ended with error");
    } else {
      beginSettle(task, "completed");
    }
  };

  const armStartWatchdog = (task: ActiveBridgeTask, delayMs: number): void => {
    clearStartTimer(task);
    task.startTimer = setTimeout(() => {
      task.startTimer = undefined;
      if (activeTask !== task || task.phase !== "starting" || task.cancelCleanupInProgress) return;
      if (!latestCtx || latestCtx.isIdle()) {
        markSubmissionStale(task, "timed_out");
        task.cancelCleanupInProgress = true;
        try {
          stopOwnedGoalIfActive(task, "failed to start initial turn");
        } finally {
          task.cancelCleanupInProgress = false;
        }
        beginSettle(task, "failed", "Task did not start an agent run within timeout");
        return;
      }
      armStartWatchdog(task, Math.min(startTimeoutMs, 1_000));
    }, delayMs);
    task.startTimer.unref?.();
  };

  const markRunOwned = (task: ActiveBridgeTask, ctx: ExtensionContext): void => {
    clearStartTimer(task);
    task.phase = "running";
    task.model = formatModel(ctx) ?? task.model;
    task.sessionId = getSessionId(ctx) ?? task.sessionId;
    state.currentRunBridgeTaskId = task.taskId;
  };

  const buildInfo = (): BridgeInfo => {
    const model = formatModel(latestCtx);
    const sessionId = getSessionId(latestCtx);
    const name = socketServer.getBridgeName();
    return {
      bridgeId: socketServer.getBridgeId() ?? "",
      ...(name ? { name } : {}),
      pid: process.pid,
      cwd: latestCtx?.cwd ?? process.cwd(),
      ...(sessionId ? { sessionId } : {}),
      ...(model ? { model } : {}),
      inTmux: Boolean(process.env.TMUX),
      busy: isHostBusy(latestCtx),
      activeTaskId: activeTask?.taskId ?? null,
    };
  };

  const handleStart = (socket: Socket, reqId: string, raw: Record<string, unknown>): void => {
    if (raw.mode !== undefined) {
      replyError(socket, reqId, "INVALID_PARAMS", "External start 'mode' (steer/followUp) is not supported; tasks run serially.");
      return;
    }
    if (typeof raw.task !== "string" || raw.task.trim().length === 0) {
      replyError(socket, reqId, "INVALID_PARAMS", "Field 'task' must be a non-empty string.");
      return;
    }
    const ctx = latestCtx;
    if (!ctx?.model) {
      replyError(socket, reqId, "NO_MODEL", "No active model is configured in the target Pi session.");
      return;
    }
    if (isHostBusy(ctx)) {
      const msg = activeTask
        ? `Pi bridge is busy running task ${activeTask.taskId}.`
        : state.goal.active
          ? "Pi session has an active /goal running or waiting for background tasks."
          : "Pi session is currently busy.";
      replyError(socket, reqId, "BUSY", msg);
      return;
    }

    const validated = validateTaskPrompt(raw.task, state);
    if (!validated.ok) {
      replyError(socket, reqId, validated.code, validated.message);
      return;
    }
    const bridgeId = socketServer.getBridgeId();
    if (!bridgeId) {
      replyError(socket, reqId, "BRIDGE_CLOSED", "Bridge is not listening.");
      return;
    }

    const taskId = `t-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
    const sessionId = getSessionId(ctx);
    const submission: BridgeSubmissionToken = {
      taskId,
      isGoalTask: validated.isGoalTask,
      ...(validated.goalObjective !== undefined ? { goalObjective: validated.goalObjective } : {}),
      ...(validated.goalMaxTurns !== undefined ? { goalMaxTurns: validated.goalMaxTurns } : {}),
      goalRunId: null,
      seenInAls: false,
      status: "pending",
    };
    const task: ActiveBridgeTask = {
      taskId,
      bridgeId,
      sessionId,
      cwd: ctx.cwd,
      model: formatModel(ctx),
      startedAt: Date.now(),
      branchEpoch: state.branchEpoch,
      isGoalTask: validated.isGoalTask,
      submission,
      phase: "starting",
      cancelling: false,
      cancelCleanupInProgress: false,
      goalRunId: null,
      ownedBgTaskIds: new Set(),
      pendingWakeBgTaskIds: new Set(),
      turns: 0,
      toolCalls: 0,
      toolErrors: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 },
      finalSummary: "",
      waiters: new Set(),
    };

    activeTask = task;
    armStartWatchdog(task, startTimeoutMs);

    try {
      submissionContext.run(submission, () => {
        pi.sendUserMessage(validated.normalizedTask, { expandPromptTemplates: true });
      });
    } catch (err) {
      markSubmissionStale(task, "consumed");
      clearStartTimer(task);
      if (activeTask === task) {
        task.cancelCleanupInProgress = true;
        try {
          stopOwnedGoalIfActive(task, "failed to start initial turn");
        } finally {
          task.cancelCleanupInProgress = false;
        }
        activeTask = null;
      }
      replyError(socket, reqId, "START_FAILED", err instanceof Error ? err.message : String(err));
      return;
    }

    if (activeTask === task && task.isGoalTask && !task.goalRunId && state.goal.active && state.goal.goalRunId) {
      // /goal executed synchronously in ALS (not deferred by _deferredSettledActions).
      task.goalRunId = state.goal.goalRunId;
      submission.goalRunId = state.goal.goalRunId;
    } else if (
      submission.status === "pending" &&
      !submission.seenInAls &&
      (!task.isGoalTask || !state.goal.active)
    ) {
      // Only enroll in the _deferredSettledActions fallback when not already observed synchronously via ALS.
      deferredSubmissions.push(submission);
      while (deferredSubmissions.length > 20) deferredSubmissions.shift();
    }

    const data: BridgeStartResult = {
      taskId,
      status: "running",
      bridgeId,
      ...(sessionId ? { sessionId } : {}),
      cwd: task.cwd,
    };
    replyOk(socket, reqId, data);
  };

  const handleWait = (socket: Socket, reqId: string, raw: Record<string, unknown>): void => {
    const taskId = raw.taskId;
    if (typeof taskId !== "string" || taskId.trim().length === 0) {
      replyError(socket, reqId, "INVALID_PARAMS", "Field 'taskId' must be a non-empty string.");
      return;
    }
    const rawTimeout = raw.timeoutMs;
    if (rawTimeout !== undefined && (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout < 0)) {
      replyError(socket, reqId, "INVALID_PARAMS", "Field 'timeoutMs' must be a non-negative finite number.");
      return;
    }

    const cached = completedCache.get(taskId);
    if (cached) {
      replyOk(socket, reqId, cached);
      return;
    }
    const settling = settlingTasks.get(taskId);
    if (settling) {
      attachWaiter(socket, reqId, settling.waiters, () => settling.snapshot, rawTimeout);
      return;
    }
    if (activeTask && activeTask.taskId === taskId) {
      const task = activeTask;
      attachWaiter(socket, reqId, task.waiters, () => buildProgress(task), rawTimeout);
      return;
    }
    replyError(socket, reqId, "NOT_FOUND", `Unknown bridge task '${taskId}'.`);
  };

  const handleCancel = async (socket: Socket, reqId: string, raw: Record<string, unknown>): Promise<void> => {
    const requestedTaskId = raw.taskId;
    if (requestedTaskId !== undefined && (typeof requestedTaskId !== "string" || requestedTaskId.trim().length === 0)) {
      replyError(socket, reqId, "INVALID_PARAMS", "Field 'taskId' must be a non-empty string when provided.");
      return;
    }
    if (!activeTask || (requestedTaskId !== undefined && activeTask.taskId !== requestedTaskId)) {
      replyError(
        socket,
        reqId,
        "NOT_FOUND",
        requestedTaskId ? `No active bridge task matching '${requestedTaskId}'.` : "No active bridge task to cancel.",
      );
      return;
    }

    const task = activeTask;
    if (task.cancelling) {
      replyOk<BridgeCancelResult>(socket, reqId, { taskId: task.taskId, status: "cancelling" });
      return;
    }

    task.cancelling = true;
    task.cancelCleanupInProgress = true;
    markSubmissionStale(task, "cancelled");
    const ownedRunActiveAtStart = state.currentRunBridgeTaskId === task.taskId;
    let abortDispatched = false;
    const killFailures: string[] = [];

    try {
      stopOwnedGoalIfActive(task, BRIDGE_CANCEL_REASON);
      if (latestCtx && !latestCtx.isIdle() && ownedRunActiveAtStart) {
        abortDispatched = true;
        latestCtx.abort();
      }

      const killedBgIds = new Set<string>();
      while (true) {
        const runningBgIds = [...task.ownedBgTaskIds].filter(
          (bgId) => !killedBgIds.has(bgId) && state.bgTasks.get(bgId)?.status === "running",
        );
        for (const bgId of runningBgIds) killedBgIds.add(bgId);
        if (runningBgIds.length === 0) break;

        const results = await Promise.allSettled(
          runningBgIds.map(async (bgId) => {
            const res = await options.asyncBash.manager.killTask(bgId);
            if (!res.ok) throw new Error(res.reason ?? `Failed to kill background task '${bgId}'`);
            if (state.bgTasks.get(bgId)?.status === "running") {
              throw new Error(`Background task '${bgId}' is still running after killTask`);
            }
          }),
        );
        for (let i = 0; i < results.length; i += 1) {
          const outcome = results[i]!;
          if (outcome.status === "rejected") {
            const msg = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
            killFailures.push(`${runningBgIds[i]}: ${msg}`);
          }
        }
      }

      if (killFailures.length === 0) {
        task.pendingWakeBgTaskIds.clear();
        task.cancelError = undefined;
        clearStartTimer(task);
      }
    } finally {
      task.cancelCleanupInProgress = false;
    }

    if (activeTask !== task) {
      if (completedCache.has(task.taskId)) {
        replyOk<BridgeCancelResult>(socket, reqId, { taskId: task.taskId, status: "cancelled" });
      } else {
        replyError(socket, reqId, "BRIDGE_CLOSED", "Bridge closed during cancellation.");
      }
      return;
    }

    if (killFailures.length > 0) {
      const errMsg = `Failed to terminate owned background task(s): ${killFailures.join("; ")}`;
      task.cancelling = false;
      task.cancelError = errMsg;
      if (latestCtx && !latestCtx.isIdle() && state.currentRunBridgeTaskId === task.taskId && !abortDispatched) {
        latestCtx.abort();
      }
      replyError(socket, reqId, "CANCEL_FAILED", errMsg);
      return;
    }

    if (latestCtx && !latestCtx.isIdle() && state.currentRunBridgeTaskId === task.taskId) {
      if (!abortDispatched) latestCtx.abort();
      replyOk<BridgeCancelResult>(socket, reqId, {
        taskId: task.taskId,
        status: activeTask === task ? "cancelling" : "cancelled",
      });
      return;
    }

    beginSettle(task, "cancelled", BRIDGE_CANCEL_REASON);
    if (latestCtx && latestCtx.isIdle()) options.onIdleTaskCancelled?.(latestCtx);
    replyOk<BridgeCancelResult>(socket, reqId, { taskId: task.taskId, status: "cancelled" });
  };

  const refreshStatus = (ctx?: ExtensionContext): void => {
    if (ctx) latestCtx = ctx;
    const targetCtx = ctx ?? latestCtx;
    if (!targetCtx?.hasUI) return;
    if (!socketServer.isListening()) {
      targetCtx.ui.setStatus(BRIDGE_STATUS_KEY, undefined);
      return;
    }
    const name = socketServer.getBridgeName();
    targetCtx.ui.setStatus(BRIDGE_STATUS_KEY, name ? `BRIDGE:${name}` : "BRIDGE");
  };

  const socketServer = createBridgeSocketServer({
    socketDir: options.socketDir,
    isShuttingDown: () => state.shuttingDown,
    onRequest: async (socket, reqId, type, raw) => {
      if (type === "info") replyOk(socket, reqId, buildInfo());
      else if (type === "start") handleStart(socket, reqId, raw);
      else if (type === "wait") handleWait(socket, reqId, raw);
      else if (type === "cancel") await handleCancel(socket, reqId, raw);
      else replyError(socket, reqId, "UNKNOWN_TYPE", `Unsupported request type '${String(type)}'.`);
    },
    onStopping: (reason) => {
      const errPayload: BridgeErrorPayload = { code: "BRIDGE_CLOSED", message: reason };
      if (activeTask) {
        const task = activeTask;
        activeTask = null;
        markSubmissionStale(task, "consumed");
        clearStartTimer(task);
        if (state.currentRunBridgeTaskId === task.taskId) state.currentRunBridgeTaskId = null;
        drainWaiters(task.waiters, (waiter) => waiter.onError(errPayload));
      }
      for (const entry of settlingTasks.values()) {
        drainWaiters(entry.waiters, (waiter) => waiter.onError(errPayload));
      }
      settlingTasks.clear();
      refreshStatus();
    },
  });

  const formatStatusMessage = (): string => {
    const id = socketServer.getBridgeId();
    const sockPath = socketServer.getSocketPath();
    if (!socketServer.isListening() || !id || !sockPath) {
      return "Remote bridge: off. Run /bridge on [name] to start listening.";
    }
    const name = socketServer.getBridgeName();
    const taskLine = activeTask
      ? `Active task: ${activeTask.taskId} (${activeTask.phase}, ${formatElapsed(Date.now() - activeTask.startedAt)})`
      : "Active task: none";
    return [
      "Remote bridge: on",
      `ID: ${id}${name ? ` (name: ${name})` : ""}`,
      `Socket: ${sockPath}`,
      taskLine,
    ].join("\n");
  };

  pi.registerCommand("bridge", {
    description: "Control the local Unix Socket remote bridge (/bridge [status | on [name] | off])",
    handler: async (args, ctx) => {
      latestCtx = ctx;
      state.hostMode = ctx.mode;
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const sub = (tokens[0] ?? "status").toLowerCase();

      if (sub === "status") {
        notifyUser(ctx, formatStatusMessage(), "info");
        return;
      }
      if (sub === "off") {
        if (!socketServer.isListening()) {
          notifyUser(ctx, "Remote bridge is already off.", "info");
          return;
        }
        await socketServer.stop("Bridge closed via /bridge off.");
        notifyUser(ctx, "Remote bridge stopped.", "info");
        return;
      }
      if (sub === "on") {
        if (!isLongLivedMode(ctx.mode)) {
          notifyUser(ctx, "Remote bridge can only be enabled in interactive TUI or RPC sessions.", "error");
          return;
        }
        if (tokens.length > 2) {
          notifyUser(ctx, "Usage: /bridge on [name]", "warning");
          return;
        }
        const requestedName = tokens[1];
        if (requestedName !== undefined && !BRIDGE_NAME_REGEX.test(requestedName)) {
          notifyUser(ctx, "Invalid bridge name. Use 1-32 characters matching [a-zA-Z0-9._-].", "warning");
          return;
        }
        if (socketServer.isListening()) {
          const curId = socketServer.getBridgeId();
          const curName = socketServer.getBridgeName();
          notifyUser(
            ctx,
            `Remote bridge is already active (${curId}${curName ? `:${curName}` : ""}) at ${socketServer.getSocketPath()}.`,
            "info",
          );
          return;
        }
        try {
          const started = await socketServer.start(requestedName);
          refreshStatus(ctx);
          notifyUser(
            ctx,
            `Remote bridge listening: ${started.bridgeId}${started.name ? ` (${started.name})` : ""} at ${started.socketPath}`,
            "info",
          );
        } catch (err) {
          notifyUser(ctx, `Failed to start remote bridge: ${err instanceof Error ? err.message : String(err)}`, "error");
        }
        return;
      }
      notifyUser(ctx, "Usage: /bridge [status | on [name] | off]", "warning");
    },
  });

  const abortStaleSubmission = (
    token: BridgeSubmissionToken,
    ctx: ExtensionContext,
    deferredGoalRunId?: string,
  ): true => {
    const staleStatus = token.status;
    token.status = "consumed";
    removeDeferredToken(token);
    if (deferredGoalRunId !== undefined && state.goal.active && state.goal.goalRunId === deferredGoalRunId) {
      options.goalMode.stopActiveGoal(
        staleStatus === "timed_out" ? "failed to start initial turn" : BRIDGE_CANCEL_REASON,
        ctx,
      );
    }
    // Pi's before_agent_start cannot prevent agent.prompt() from appending the user message entry;
    // ctx.abort() ensures 0 provider requests and 0 tool calls when pi-kit loads before a slow input hook.
    state.abortedStaleBridgeRun = true;
    state.currentRunBridgeTaskId = null;
    ctx.abort();
    return true;
  };

  const interceptStaleBeforeAgentStart = (rawEvent: unknown, ctx: ExtensionContext): boolean => {
    latestCtx = ctx;
    if (!isRecord(rawEvent)) return false;

    const alsToken = getActiveAlsToken();
    if (alsToken) {
      alsToken.seenInAls = true;
      removeToken(deferredSubmissions, alsToken);
      if (
        (alsToken.status === "cancelled" || alsToken.status === "timed_out") &&
        matchesSubmissionTrigger(alsToken, rawEvent)
      ) {
        return abortStaleSubmission(alsToken, ctx);
      }
      return false;
    }

    // Fallback when Pi deferred pi.sendUserMessage() via _deferredSettledActions (dropping ALS).
    if (rawEvent.messageType === "custom") {
      const msg = isRecord(rawEvent.message) ? rawEvent.message : undefined;
      if (msg?.customType !== GOAL_START_MESSAGE_TYPE) return false;
      // Prefer an active pending deferred /goal with matching objective/maxTurns over any older stale entry.
      if (
        deferredSubmissions.some(
          (sub) =>
            sub.status === "pending" &&
            activeTask?.taskId === sub.taskId &&
            matchesDeferredGoalEvent(sub, rawEvent),
        )
      ) {
        return false;
      }
      const staleGoal = deferredSubmissions.find(
        (sub) =>
          (sub.status === "cancelled" || sub.status === "timed_out") &&
          matchesDeferredGoalEvent(sub, rawEvent),
      );
      if (staleGoal) {
        const details = isRecord(msg.details) ? msg.details : undefined;
        const msgGoalRunId = typeof details?.goalRunId === "string" ? details.goalRunId : undefined;
        return abortStaleSubmission(staleGoal, ctx, msgGoalRunId);
      }
      return false;
    }

    if (rawEvent.messageType === "user" && pendingExternalIdleInputs === 0) {
      // Never let a stale dropped entry (e.g. discarded by Pi's isStreaming check) abort an active pending deferred task.
      if (deferredAwaitingStart.some((sub) => sub.status === "pending" && activeTask?.taskId === sub.taskId)) {
        return false;
      }
      const staleUser = deferredAwaitingStart.find(
        (sub) => sub.status === "cancelled" || sub.status === "timed_out",
      );
      if (staleUser) {
        return abortStaleSubmission(staleUser, ctx);
      }
    }
    return false;
  };

  pi.on("input", (event, ctx) => {
    latestCtx = ctx;
    if (event.source !== "extension") {
      // Only track idle external inputs while a deferred bridge prompt is awaiting before_agent_start.
      if (
        deferredAwaitingStart.length > 0 &&
        event.streamingBehavior === undefined &&
        ctx.isIdle()
      ) {
        pendingExternalIdleInputs += 1;
      }
      return { action: "continue" };
    }

    const alsToken = getActiveAlsToken();
    if (alsToken) {
      alsToken.seenInAls = true;
      removeToken(deferredSubmissions, alsToken);
      if (alsToken.isGoalTask) return { action: "continue" };
      if (alsToken.status === "cancelled" || alsToken.status === "timed_out") {
        alsToken.status = "consumed";
        return { action: "handled" };
      }
      return { action: "continue" };
    }

    // Fallback for _deferredSettledActions: pop oldest deferred non-goal bridge submission.
    const idx = deferredSubmissions.findIndex((sub) => !sub.isGoalTask);
    if (idx === -1) return { action: "continue" };
    const deferred = deferredSubmissions.splice(idx, 1)[0]!;
    if (deferred.status === "cancelled" || deferred.status === "timed_out") {
      deferred.status = "consumed";
      return { action: "handled" };
    }
    if (deferred.status === "pending") {
      deferredAwaitingStart.push(deferred);
      while (deferredAwaitingStart.length > 20) deferredAwaitingStart.shift();
    }
    return { action: "continue" };
  });

  pi.on("before_agent_start", (event, ctx) => {
    latestCtx = ctx;
    state.currentRunBridgeTaskId = null;

    if (state.abortedStaleBridgeRun || interceptStaleBeforeAgentStart(event, ctx)) {
      return undefined;
    }
    if (!event || (event.messageType !== "user" && event.messageType !== "custom")) {
      return undefined;
    }

    const claimPendingToken = (token: BridgeSubmissionToken): void => {
      token.status = "claimed";
      removeDeferredToken(token);
      if (!activeTask || activeTask.taskId !== token.taskId) return;
      if (token.isGoalTask) {
        if (
          state.currentRunGoalId !== null &&
          (activeTask.goalRunId === state.currentRunGoalId ||
            (!activeTask.goalRunId && state.goal.goalRunId === state.currentRunGoalId))
        ) {
          activeTask.goalRunId = state.currentRunGoalId;
          token.goalRunId = state.currentRunGoalId;
          markRunOwned(activeTask, ctx);
        }
      } else {
        markRunOwned(activeTask, ctx);
      }
    };

    const rawEvent = event as unknown as Record<string, unknown>;
    const alsToken = getActiveAlsToken();
    if (alsToken && alsToken.status === "pending" && matchesSubmissionTrigger(alsToken, rawEvent)) {
      alsToken.seenInAls = true;
      claimPendingToken(alsToken);
      return undefined;
    }

    if (!alsToken) {
      if (event.messageType === "custom" && event.message?.customType === GOAL_START_MESSAGE_TYPE) {
        const deferredGoal = deferredSubmissions.find(
          (sub) =>
            sub.status === "pending" &&
            activeTask?.taskId === sub.taskId &&
            matchesDeferredGoalEvent(sub, rawEvent),
        );
        if (deferredGoal) {
          claimPendingToken(deferredGoal);
          return undefined;
        }
      } else if (event.messageType === "user") {
        if (pendingExternalIdleInputs > 0) {
          pendingExternalIdleInputs -= 1;
        } else {
          const deferredUser = deferredAwaitingStart.find(
            (sub) => sub.status === "pending" && activeTask?.taskId === sub.taskId,
          );
          if (deferredUser) {
            claimPendingToken(deferredUser);
            return undefined;
          }
        }
      }
    }

    if (!activeTask) return undefined;

    if (event.messageType === "custom") {
      const customType = event.message?.customType;
      const details = isRecord(event.message?.details) ? event.message.details : undefined;
      if (activeTask.isGoalTask) {
        if (state.currentRunGoalId !== null && activeTask.goalRunId === state.currentRunGoalId) {
          state.currentRunBridgeTaskId = activeTask.taskId;
        }
      } else if (
        customType === "bg-task-done" &&
        typeof details?.taskId === "string" &&
        activeTask.ownedBgTaskIds.has(details.taskId)
      ) {
        state.currentRunBridgeTaskId = activeTask.taskId;
      }
      return undefined;
    }

    // User supplemental guidance during /goal waiting_bg (claimed by goal-mode's before_agent_start).
    if (
      activeTask.isGoalTask &&
      state.currentRunGoalId !== null &&
      activeTask.goalRunId === state.currentRunGoalId
    ) {
      state.currentRunBridgeTaskId = activeTask.taskId;
    }
    return undefined;
  });

  pi.on("agent_start", (_event, ctx) => {
    latestCtx = ctx;
    if (!activeTask || state.currentRunBridgeTaskId !== activeTask.taskId) return;
    markRunOwned(activeTask, ctx);
    if (activeTask.isGoalTask && state.goal.active && state.goal.goalRunId && !activeTask.goalRunId) {
      activeTask.goalRunId = state.goal.goalRunId;
    }
  });

  pi.on("message_end", (event, ctx) => {
    latestCtx = ctx;
    if (!activeTask) return;
    const msg = event.message as unknown as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== "object") return;

    if (msg.customType === "bg-task-done") {
      const bgTaskId =
        isRecord(msg.details) && typeof msg.details.taskId === "string"
          ? msg.details.taskId
          : undefined;
      if (bgTaskId !== undefined) {
        const wasPendingWake = activeTask.pendingWakeBgTaskIds.delete(bgTaskId);
        // When a normal bridge bg task finishes mid-run (e.g. during a user interjection) and Pi
        // delivers its followUp bg-task-done without a new before_agent_start, reclaim ownership so
        // subsequent tool calls, Stage 2 bg tasks, and final summary belong to the bridge task.
        if (
          wasPendingWake &&
          !activeTask.isGoalTask &&
          !activeTask.cancelling &&
          !activeTask.cancelCleanupInProgress &&
          activeTask.branchEpoch === state.branchEpoch &&
          activeTask.ownedBgTaskIds.has(bgTaskId) &&
          !ctx.isIdle() &&
          state.currentRunBridgeTaskId === null
        ) {
          markRunOwned(activeTask, ctx);
        }
      }
      return;
    }

    if (state.currentRunBridgeTaskId !== activeTask.taskId || msg.role !== "assistant") return;
    activeTask.turns += 1;
    activeTask.finalSummary = extractAssistantText(msg.content);
    activeTask.lastAssistantStopReason = typeof msg.stopReason === "string" ? msg.stopReason : undefined;
    activeTask.lastAssistantErrorMessage = typeof msg.errorMessage === "string" ? msg.errorMessage : undefined;
    if (isRecord(msg.usage)) accumulateUsage(activeTask.usage, msg.usage);
  });

  pi.on("tool_execution_start", (event, ctx) => {
    latestCtx = ctx;
    if (!activeTask || state.currentRunBridgeTaskId !== activeTask.taskId) return;
    activeTask.toolCalls += 1;
    activeTask.lastTool = event.toolName;
  });

  pi.on("tool_execution_end", (event, ctx) => {
    latestCtx = ctx;
    if (!activeTask || state.currentRunBridgeTaskId !== activeTask.taskId) return;
    if (event.isError) activeTask.toolErrors += 1;
  });

  const cancelIfBranchChanged = (ctx: ExtensionContext, reason: string): void => {
    if (
      activeTask &&
      activeTask.branchEpoch !== state.branchEpoch &&
      !activeTask.cancelCleanupInProgress &&
      ctx.isIdle()
    ) {
      beginSettle(activeTask, "cancelled", reason);
    }
  };

  const onSessionStart = async (ctx: ExtensionContext): Promise<void> => {
    latestCtx = ctx;
    cancelIfBranchChanged(ctx, "session changed");
    if (socketServer.isListening()) {
      refreshStatus(ctx);
      return;
    }
    // autoStart strictly applies only in interactive TUI sessions (never rpc/json/print/subagent).
    if (options.config.autoStart && ctx.mode === "tui" && !state.shuttingDown) {
      try {
        await socketServer.start();
        refreshStatus(ctx);
      } catch (err) {
        notifyUser(ctx, `Failed to auto-start remote bridge: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    }
  };

  const onSessionTree = (ctx: ExtensionContext): void => {
    latestCtx = ctx;
    cancelIfBranchChanged(ctx, "session branch changed");
  };

  const onSessionShutdown = async (): Promise<void> => {
    deferredSubmissions.length = 0;
    deferredAwaitingStart.length = 0;
    pendingExternalIdleInputs = 0;
    await socketServer.stop("Pi session shutting down.");
  };

  const onBgTaskPublished = (task: BgTaskRecord): void => {
    if (activeTask && task.bridgeTaskId === activeTask.taskId) {
      activeTask.ownedBgTaskIds.add(task.id);
    }
  };

  const onBgTaskComplete = (event: BgTaskCompletionEvent, triggerTurn: boolean): void => {
    const task = activeTask;
    if (!task || !task.ownedBgTaskIds.has(event.task.id)) return;
    if (triggerTurn) {
      task.pendingWakeBgTaskIds.add(event.task.id);
      return;
    }
    if (task.cancelCleanupInProgress) return;
    if (task.goalRunId && state.goal.active && state.goal.goalRunId === task.goalRunId) return;
    if (latestCtx && latestCtx.isIdle() && !hasRemainingOwnedBgWork(task)) settleIdleTask(task);
  };

  const onGoalTerminal = (goal: GoalState, ctx?: ExtensionContext): void => {
    if (ctx) latestCtx = ctx;
    const task = activeTask;
    if (!task || !task.goalRunId || task.goalRunId !== goal.goalRunId || task.cancelCleanupInProgress) {
      return;
    }
    const targetCtx = ctx ?? latestCtx;
    if (targetCtx && !targetCtx.isIdle() && state.currentRunBridgeTaskId === task.taskId) return;
    const mapped = mapGoalTerminal(goal, task.lastAssistantErrorMessage);
    if (mapped) beginSettle(task, mapped.status, mapped.error);
  };

  const onAgentSettled = (event: { aborted: boolean }, ctx: ExtensionContext): void => {
    latestCtx = ctx;
    state.abortedStaleBridgeRun = false;
    if (ctx.isIdle() && !deferredAwaitingStart.some((sub) => sub.status === "pending")) {
      pendingExternalIdleInputs = 0;
    }
    const task = activeTask;
    const wasOwnedRun = task !== null && state.currentRunBridgeTaskId === task.taskId;
    state.currentRunBridgeTaskId = null;

    if (!task || task.cancelCleanupInProgress) return;

    if (!wasOwnedRun) {
      if (task.goalRunId && state.goal.goalRunId === task.goalRunId) {
        const mapped = mapGoalTerminal(state.goal, task.lastAssistantErrorMessage);
        if (mapped) {
          if (task.cancelError) {
            if (!hasRemainingOwnedBgWork(task)) beginSettle(task, "failed", task.cancelError);
          } else {
            beginSettle(task, mapped.status, mapped.error);
          }
        }
        return;
      }
      if (!task.isGoalTask && !task.goalRunId && task.phase === "running" && ctx.isIdle()) {
        // If an unrelated run was aborted after bg-task-done queued in followUp (before consumption),
        // Pi stops without draining followUpQueue; prune finished wake entries to prevent permanent wedging.
        if (event.aborted && task.pendingWakeBgTaskIds.size > 0) {
          let droppedPendingWake = false;
          for (const bgId of [...task.pendingWakeBgTaskIds]) {
            if (state.bgTasks.get(bgId)?.status !== "running") {
              task.pendingWakeBgTaskIds.delete(bgId);
              droppedPendingWake = true;
            }
          }
          if (droppedPendingWake && !hasRemainingOwnedBgWork(task)) {
            beginSettle(
              task,
              "failed",
              task.cancelError ?? "Background task wakeup was interrupted when an unrelated run was aborted",
            );
            return;
          }
        }
        if (!hasRemainingOwnedBgWork(task)) {
          settleIdleTask(task);
        }
      }
      return;
    }

    if (task.cancelError) {
      if (!hasRemainingOwnedBgWork(task)) beginSettle(task, "failed", task.cancelError);
      return;
    }
    if (event.aborted || task.cancelling) {
      beginSettle(task, "cancelled", task.cancelling ? BRIDGE_CANCEL_REASON : "aborted by user");
      return;
    }
    if (task.branchEpoch !== state.branchEpoch) {
      beginSettle(task, "cancelled", "session branch changed");
      return;
    }
    if (task.goalRunId) {
      if (state.goal.goalRunId !== task.goalRunId) {
        beginSettle(task, "cancelled", "goal state replaced");
        return;
      }
      const mapped = mapGoalTerminal(state.goal, task.lastAssistantErrorMessage);
      if (mapped) beginSettle(task, mapped.status, mapped.error);
      return;
    }
    if (hasRemainingOwnedBgWork(task)) return;
    settleIdleTask(task);
  };

  return {
    interceptStaleBeforeAgentStart,
    onSessionStart,
    onSessionTree,
    onSessionShutdown,
    onAgentSettled,
    onBgTaskPublished,
    onBgTaskComplete,
    onGoalTerminal,
    getState: () => {
      const name = socketServer.getBridgeName();
      return {
        listening: socketServer.isListening(),
        bridgeId: socketServer.getBridgeId(),
        ...(name ? { name } : {}),
        socketPath: socketServer.getSocketPath(),
        activeTaskId: activeTask?.taskId ?? null,
      };
    },
  };
}
