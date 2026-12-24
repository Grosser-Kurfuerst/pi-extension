import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { chmod, mkdir, unlink } from "node:fs/promises";
import net, { type Server, type Socket } from "node:net";
import os from "node:os";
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
import type { BridgeConfig } from "../lib/pi-config.ts";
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
const STALE_SUBMISSION_TTL_MS = 120_000;
const MAX_STALE_SUBMISSIONS = 20;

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

interface ActiveBridgeTask {
  taskId: string;
  bridgeId: string;
  sessionId?: string;
  cwd: string;
  model?: string;
  startedAt: number;
  branchEpoch: number;
  isGoalTask: boolean;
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

interface PendingSubmission {
  taskId: string;
  normalizedTask: string;
  isGoalTask: boolean;
  goalRunId: string | null;
  status: "pending" | "cancelled" | "timed_out";
  createdAt: number;
  seenInInput: boolean;
  observedInputText?: string;
}

interface PendingExternalInput {
  text: string;
  createdAt: number;
}

function matchesPromptText(expected: string, prompt: string): boolean {
  if (prompt === expected) {
    return true;
  }
  if (expected.startsWith("/skill:")) {
    const spaceIdx = expected.indexOf(" ");
    const skillName = spaceIdx === -1 ? expected.slice(7) : expected.slice(7, spaceIdx);
    const args = spaceIdx === -1 ? "" : expected.slice(spaceIdx + 1).trim();
    if (prompt.startsWith(`<skill name="${skillName}" `)) {
      return args.length === 0 ? prompt.endsWith("</skill>") : prompt.endsWith(`</skill>\n\n${args}`);
    }
  }
  return false;
}

function matchesSubmissionPrompt(submission: PendingSubmission, prompt: string): boolean {
  const expected = submission.observedInputText ?? submission.normalizedTask;
  return matchesPromptText(expected, prompt) || matchesPromptText(submission.normalizedTask, prompt);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getDefaultSocketDir(): string {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  return path.join(os.tmpdir(), `pi-kit-bridge-${uid}`);
}

function formatModel(ctx: ExtensionContext | undefined): string | undefined {
  if (!ctx?.model) return undefined;
  return `${ctx.model.provider}/${ctx.model.id}`;
}

function getSessionId(ctx: ExtensionContext | undefined): string | undefined {
  const id = ctx?.sessionManager?.getSessionId?.();
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function createEmptyUsage(): BridgeTaskUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0,
  };
}

function execGit(args: string[], cwd: string): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["--no-optional-locks", ...args],
      { cwd, timeout: 5_000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, stdout: "" });
          return;
        }
        resolve({ ok: true, stdout: stdout.replace(/\r\n/g, "\n").trimEnd() });
      },
    );
  });
}

async function collectChangedFiles(cwd: string): Promise<string | undefined> {
  const [statusRes, diffRes] = await Promise.all([
    execGit(["status", "--short"], cwd),
    execGit(["diff", "--stat"], cwd),
  ]);
  if (!statusRes.ok && !diffRes.ok) {
    return undefined;
  }
  const parts: string[] = [];
  if (statusRes.stdout.length > 0) {
    parts.push(statusRes.stdout);
  }
  if (diffRes.stdout.length > 0) {
    parts.push(diffRes.stdout);
  }
  if (parts.length === 0) {
    return undefined;
  }
  return capTextToUtf8Bytes(parts.join("\n\n"), CHANGED_FILES_MAX_BYTES, "\n...[truncated]");
}

function mapGoalTerminal(
  goal: GoalState,
  lastAssistantError?: string,
): { status: "completed" | "failed" | "cancelled"; error?: string } | null {
  if (goal.active || goal.status === "active") {
    return null;
  }
  if (goal.status === "completed") {
    return { status: "completed" };
  }
  if (goal.status === "exhausted") {
    return { status: "failed", error: "Goal turn budget exhausted" };
  }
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
  | { ok: true; normalizedTask: string; isGoalTask: boolean }
  | { ok: false; code: string; message: string } {
  const trimmedStart = task.trimStart();
  if (!trimmedStart.startsWith("/")) {
    return { ok: true, normalizedTask: task, isGoalTask: false };
  }

  if (trimmedStart.startsWith("/skill:")) {
    if (!/^\/skill:[^\s]+/.test(trimmedStart)) {
      return {
        ok: false,
        code: "UNSUPPORTED_COMMAND",
        message:
          "Unsupported slash command. External delegation only accepts regular task prompts, /skill:<name> ..., or /goal <objective>.",
      };
    }
    // Pi's _expandSkillCommand splits strictly on ASCII space (0x20), so normalize
    // any leading whitespace separator (e.g. newline/tab) after /skill:<name>.
    const normalizedTask = /^\/skill:[^\s]+\s+\S/.test(trimmedStart)
      ? trimmedStart.replace(/^(\/skill:[^\s]+)\s+/, "$1 ")
      : trimmedStart.trimEnd();
    return { ok: true, normalizedTask, isGoalTask: false };
  }

  if (/^\/goal(?:\s|$)/.test(trimmedStart)) {
    const rawArgs = trimmedStart.slice("/goal".length);
    const parsed = parseGoalCommandArgs(rawArgs);
    if (parsed.kind === "status" || parsed.kind === "stop") {
      return {
        ok: false,
        code: "UNSUPPORTED_COMMAND",
        message:
          "Unsupported slash command. External delegation only accepts regular task prompts, /skill:<name> ..., or /goal <objective>.",
      };
    }
    if (parsed.kind === "error") {
      if (rawArgs.trim().length === 0) {
        return {
          ok: false,
          code: "UNSUPPORTED_COMMAND",
          message:
            "Unsupported slash command. External delegation only accepts regular task prompts, /skill:<name> ..., or /goal <objective>.",
        };
      }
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
    const normalizedTask = trimmedStart.replace(/^\/goal\s+/, "/goal ");
    return { ok: true, normalizedTask, isGoalTask: true };
  }

  return {
    ok: false,
    code: "UNSUPPORTED_COMMAND",
    message:
      "Unsupported slash command. External delegation only accepts regular task prompts, /skill:<name> ..., or /goal <objective>.",
  };
}

function writeJsonLine(socket: Socket, payload: BridgeResponse): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // Ignore write failures on disconnecting clients.
  }
}

export function registerRemoteBridge(
  pi: ExtensionAPI,
  state: RuntimeState,
  options: RemoteBridgeOptions,
): RemoteBridgeController {
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;

  let latestCtx: ExtensionContext | undefined;
  let server: Server | null = null;
  let activeBridgeId: string | null = null;
  let activeBridgeName: string | undefined;
  let activeSocketPath: string | null = null;
  let listenGeneration = 0;

  let activeTask: ActiveBridgeTask | null = null;
  const pendingSubmissions: PendingSubmission[] = [];
  const pendingExternalInputs: PendingExternalInput[] = [];
  let skipPendingMatchForCurrentRun = false;
  let precheckedBeforeAgentStart = false;
  const settlingTasks = new Map<string, SettlingTaskEntry>();
  const completedCache = new Map<string, BridgeTaskResult>();
  const openSockets = new Set<Socket>();

  const pruneStaleSubmissions = (now = Date.now()): void => {
    for (let i = pendingSubmissions.length - 1; i >= 0; i -= 1) {
      const sub = pendingSubmissions[i]!;
      if (sub.status !== "pending" && now - sub.createdAt > STALE_SUBMISSION_TTL_MS) {
        pendingSubmissions.splice(i, 1);
      }
    }
    let staleCount = 0;
    for (let i = pendingSubmissions.length - 1; i >= 0; i -= 1) {
      if (pendingSubmissions[i]!.status !== "pending") {
        staleCount += 1;
        if (staleCount > MAX_STALE_SUBMISSIONS) {
          pendingSubmissions.splice(i, 1);
        }
      }
    }
    for (let i = pendingExternalInputs.length - 1; i >= 0; i -= 1) {
      if (now - pendingExternalInputs[i]!.createdAt > STALE_SUBMISSION_TTL_MS) {
        pendingExternalInputs.splice(i, 1);
      }
    }
    while (pendingExternalInputs.length > MAX_STALE_SUBMISSIONS) {
      pendingExternalInputs.shift();
    }
  };

  const markSubmissionStale = (taskId: string, status: "cancelled" | "timed_out"): void => {
    for (const sub of pendingSubmissions) {
      if (sub.taskId === taskId && sub.status === "pending") {
        sub.status = status;
      }
    }
    pruneStaleSubmissions();
  };

  const dropPendingSubmission = (taskId: string): void => {
    for (let i = pendingSubmissions.length - 1; i >= 0; i -= 1) {
      const sub = pendingSubmissions[i]!;
      if (sub.taskId === taskId && sub.status === "pending") {
        pendingSubmissions.splice(i, 1);
      }
    }
  };

  const syncExitCleanup = (): void => {
    const sockPath = activeSocketPath;
    if (!sockPath) return;
    try {
      unlinkSync(sockPath);
    } catch {
      // Ignore cleanup errors during process exit.
    }
  };
  let exitHandlerAttached = false;

  const ensureExitHandler = (): void => {
    if (exitHandlerAttached) return;
    exitHandlerAttached = true;
    process.on("exit", syncExitCleanup);
  };

  const detachExitHandler = (): void => {
    if (!exitHandlerAttached) return;
    exitHandlerAttached = false;
    process.off("exit", syncExitCleanup);
  };

  const notifyUser = (
    ctx: ExtensionContext | undefined,
    message: string,
    level: "info" | "warning" | "error",
  ): void => {
    if (ctx?.hasUI) {
      ctx.ui.notify(message, level);
    } else if (level === "error" || level === "warning") {
      process.stderr.write(`[remote-bridge] ${message}\n`);
    }
  };

  const refreshStatus = (ctx?: ExtensionContext): void => {
    if (ctx) latestCtx = ctx;
    const targetCtx = ctx ?? latestCtx;
    if (!targetCtx?.hasUI) return;
    if (!server || !activeBridgeId) {
      targetCtx.ui.setStatus(BRIDGE_STATUS_KEY, undefined);
      return;
    }
    targetCtx.ui.setStatus(
      BRIDGE_STATUS_KEY,
      activeBridgeName ? `BRIDGE:${activeBridgeName}` : "BRIDGE",
    );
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
      const oldestKey = completedCache.keys().next().value;
      if (oldestKey === undefined) break;
      completedCache.delete(oldestKey);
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
      if (state.bgTasks.get(bgId)?.status === "running") {
        return true;
      }
    }
    return false;
  };

  const isAssistantError = (task: ActiveBridgeTask): boolean =>
    task.lastAssistantStopReason === "error" ||
    (typeof task.lastAssistantErrorMessage === "string" &&
      task.lastAssistantErrorMessage.trim().length > 0);

  const isHostBusy = (ctx: ExtensionContext | undefined): boolean => {
    if (activeTask !== null || state.goal.active) return true;
    if (!ctx) return false;
    return !ctx.isIdle() || ctx.hasPendingMessages();
  };

  const beginSettle = (
    task: ActiveBridgeTask,
    status: "completed" | "failed" | "cancelled",
    error?: string,
  ): void => {
    if (activeTask !== task) return;
    activeTask = null;
    if (status === "completed") {
      dropPendingSubmission(task.taskId);
    } else {
      markSubmissionStale(task.taskId, status === "cancelled" ? "cancelled" : "timed_out");
    }
    clearStartTimer(task);
    if (state.currentRunBridgeTaskId === task.taskId) {
      state.currentRunBridgeTaskId = null;
    }

    const durationMs = Math.max(0, Date.now() - task.startedAt);
    const finalSummary = capTextToUtf8Bytes(
      task.finalSummary,
      FINAL_SUMMARY_MAX_BYTES,
      "\n...[truncated]",
    );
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
      snapshot: {
        taskId: task.taskId,
        status: "running",
        elapsedMs: durationMs,
        turns: task.turns,
        toolCalls: task.toolCalls,
        toolErrors: task.toolErrors,
        ...(task.lastTool ? { lastTool: task.lastTool } : {}),
      },
      waiters: task.waiters,
    };
    settlingTasks.set(task.taskId, entry);

    const cwd = task.cwd;
    void collectChangedFiles(cwd).then((changedFiles) => {
      const result: BridgeTaskResult = {
        ...snapshot,
        ...(changedFiles ? { changedFiles } : {}),
      };
      recordCompletedResult(result);
      const currentEntry = settlingTasks.get(task.taskId);
      if (currentEntry !== entry) return;
      settlingTasks.delete(task.taskId);
      const waiters = [...entry.waiters];
      entry.waiters.clear();
      for (const waiter of waiters) {
        waiter.dispose();
        waiter.onResult(result);
      }
    });
  };

  const failAllWaitersWithClosed = (reason: string): void => {
    const errPayload: BridgeErrorPayload = { code: "BRIDGE_CLOSED", message: reason };
    if (activeTask) {
      const task = activeTask;
      activeTask = null;
      dropPendingSubmission(task.taskId);
      clearStartTimer(task);
      if (state.currentRunBridgeTaskId === task.taskId) {
        state.currentRunBridgeTaskId = null;
      }
      const waiters = [...task.waiters];
      task.waiters.clear();
      for (const waiter of waiters) {
        waiter.dispose();
        waiter.onError(errPayload);
      }
    }
    for (const entry of settlingTasks.values()) {
      const waiters = [...entry.waiters];
      entry.waiters.clear();
      for (const waiter of waiters) {
        waiter.dispose();
        waiter.onError(errPayload);
      }
    }
    settlingTasks.clear();
  };

  const attachWaiter = (
    socket: Socket,
    reqId: string,
    waiters: Set<TaskWaiter>,
    getProgress: () => BridgeTaskProgress,
    timeoutMs: number | undefined,
  ): void => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      waiters.delete(waiter);
      socket.off("close", onSocketClose);
    };

    const onSocketClose = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
    };

    const waiter: TaskWaiter = {
      onResult(result: BridgeTaskResult): void {
        if (settled) return;
        settled = true;
        cleanup();
        writeJsonLine(socket, { id: reqId, ok: true, data: result });
      },
      onError(error: BridgeErrorPayload): void {
        if (settled) return;
        settled = true;
        cleanup();
        writeJsonLine(socket, { id: reqId, ok: false, error });
      },
      dispose: cleanup,
    };

    waiters.add(waiter);
    socket.once("close", onSocketClose);

    if (typeof timeoutMs === "number" && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        writeJsonLine(socket, { id: reqId, ok: true, data: getProgress() });
      }, timeoutMs);
      timer.unref?.();
    }
  };

  const buildInfo = (): BridgeInfo => {
    const ctx = latestCtx;
    const model = formatModel(ctx);
    const sessionId = getSessionId(ctx);
    return {
      bridgeId: activeBridgeId ?? "",
      ...(activeBridgeName ? { name: activeBridgeName } : {}),
      pid: process.pid,
      cwd: ctx?.cwd ?? process.cwd(),
      ...(sessionId ? { sessionId } : {}),
      ...(model ? { model } : {}),
      inTmux: Boolean(process.env.TMUX),
      busy: isHostBusy(ctx),
      activeTaskId: activeTask?.taskId ?? null,
    };
  };

  const stopOwnedGoalIfActive = (task: ActiveBridgeTask, reason: string): void => {
    if (
      task.isGoalTask &&
      state.goal.active &&
      (!task.goalRunId || state.goal.goalRunId === task.goalRunId)
    ) {
      options.goalMode.stopActiveGoal(reason, latestCtx);
    }
  };

  const armStartWatchdog = (task: ActiveBridgeTask, delayMs: number): void => {
    clearStartTimer(task);
    task.startTimer = setTimeout(() => {
      task.startTimer = undefined;
      if (activeTask !== task || task.phase !== "starting" || task.cancelCleanupInProgress) {
        return;
      }
      if (!latestCtx || latestCtx.isIdle()) {
        markSubmissionStale(task.taskId, "timed_out");
        // Guard against onGoalTerminal racing with our timeout settlement when cleaning up a starting /goal.
        task.cancelCleanupInProgress = true;
        try {
          stopOwnedGoalIfActive(task, "failed to start initial turn");
        } finally {
          task.cancelCleanupInProgress = false;
        }
        beginSettle(task, "failed", "Task did not start an agent run within timeout");
        return;
      }
      // Run preflight is still active (e.g. slow before_agent_start); re-check shortly so we never hang if preflight throws.
      armStartWatchdog(task, Math.min(startTimeoutMs, 1_000));
    }, delayMs);
    task.startTimer.unref?.();
  };

  const handleStart = (socket: Socket, reqId: string, raw: Record<string, unknown>): void => {
    if (raw.mode !== undefined) {
      writeJsonLine(socket, {
        id: reqId,
        ok: false,
        error: {
          code: "INVALID_PARAMS",
          message: "External start 'mode' (steer/followUp) is not supported; tasks run serially.",
        },
      });
      return;
    }

    const rawTask = raw.task;
    if (typeof rawTask !== "string" || rawTask.trim().length === 0) {
      writeJsonLine(socket, {
        id: reqId,
        ok: false,
        error: { code: "INVALID_PARAMS", message: "Field 'task' must be a non-empty string." },
      });
      return;
    }

    const ctx = latestCtx;
    if (!ctx?.model) {
      writeJsonLine(socket, {
        id: reqId,
        ok: false,
        error: { code: "NO_MODEL", message: "No active model is configured in the target Pi session." },
      });
      return;
    }

    if (isHostBusy(ctx)) {
      writeJsonLine(socket, {
        id: reqId,
        ok: false,
        error: {
          code: "BUSY",
          message: activeTask
            ? `Pi bridge is busy running task ${activeTask.taskId}.`
            : state.goal.active
              ? "Pi session has an active /goal running or waiting for background tasks."
              : "Pi session is currently busy.",
        },
      });
      return;
    }

    const validated = validateTaskPrompt(rawTask, state);
    if (!validated.ok) {
      writeJsonLine(socket, {
        id: reqId,
        ok: false,
        error: { code: validated.code, message: validated.message },
      });
      return;
    }

    if (!activeBridgeId) {
      writeJsonLine(socket, {
        id: reqId,
        ok: false,
        error: { code: "BRIDGE_CLOSED", message: "Bridge is not listening." },
      });
      return;
    }

    const taskId = `t-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
    const sessionId = getSessionId(ctx);
    const task: ActiveBridgeTask = {
      taskId,
      bridgeId: activeBridgeId,
      sessionId,
      cwd: ctx.cwd,
      model: formatModel(ctx),
      startedAt: Date.now(),
      branchEpoch: state.branchEpoch,
      isGoalTask: validated.isGoalTask,
      phase: "starting",
      cancelling: false,
      cancelCleanupInProgress: false,
      goalRunId: null,
      ownedBgTaskIds: new Set<string>(),
      pendingWakeBgTaskIds: new Set<string>(),
      turns: 0,
      toolCalls: 0,
      toolErrors: 0,
      usage: createEmptyUsage(),
      finalSummary: "",
      waiters: new Set<TaskWaiter>(),
    };

    // Synchronously claim activeTask and register pending submission before sendUserMessage
    // so concurrent starts serialize and input/before_agent_start hooks can identify ownership.
    const submission: PendingSubmission = {
      taskId,
      normalizedTask: validated.normalizedTask,
      isGoalTask: validated.isGoalTask,
      goalRunId: null,
      status: "pending",
      createdAt: Date.now(),
      seenInInput: false,
    };
    activeTask = task;
    pendingSubmissions.push(submission);
    pruneStaleSubmissions();
    armStartWatchdog(task, startTimeoutMs);

    try {
      pi.sendUserMessage(validated.normalizedTask, { expandPromptTemplates: true });
    } catch (err) {
      dropPendingSubmission(taskId);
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
      writeJsonLine(socket, {
        id: reqId,
        ok: false,
        error: {
          code: "START_FAILED",
          message: err instanceof Error ? err.message : String(err),
        },
      });
      return;
    }

    // Bind goalRunId immediately when Pi executes /goal synchronously before its first await.
    if (
      activeTask === task &&
      task.isGoalTask &&
      !task.goalRunId &&
      state.goal.active &&
      state.goal.goalRunId
    ) {
      task.goalRunId = state.goal.goalRunId;
      submission.goalRunId = state.goal.goalRunId;
    }

    const data: BridgeStartResult = {
      taskId,
      status: "running",
      bridgeId: task.bridgeId,
      ...(sessionId ? { sessionId } : {}),
      cwd: task.cwd,
    };
    writeJsonLine(socket, { id: reqId, ok: true, data });
  };

  const handleWait = (socket: Socket, reqId: string, raw: Record<string, unknown>): void => {
    const taskId = raw.taskId;
    if (typeof taskId !== "string" || taskId.trim().length === 0) {
      writeJsonLine(socket, {
        id: reqId,
        ok: false,
        error: { code: "INVALID_PARAMS", message: "Field 'taskId' must be a non-empty string." },
      });
      return;
    }

    const rawTimeout = raw.timeoutMs;
    if (
      rawTimeout !== undefined &&
      (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout < 0)
    ) {
      writeJsonLine(socket, {
        id: reqId,
        ok: false,
        error: { code: "INVALID_PARAMS", message: "Field 'timeoutMs' must be a non-negative finite number." },
      });
      return;
    }

    const cached = completedCache.get(taskId);
    if (cached) {
      writeJsonLine(socket, { id: reqId, ok: true, data: cached });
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

    writeJsonLine(socket, {
      id: reqId,
      ok: false,
      error: { code: "NOT_FOUND", message: `Unknown bridge task '${taskId}'.` },
    });
  };

  const handleCancel = async (
    socket: Socket,
    reqId: string,
    raw: Record<string, unknown>,
  ): Promise<void> => {
    const requestedTaskId = raw.taskId;
    if (
      requestedTaskId !== undefined &&
      (typeof requestedTaskId !== "string" || requestedTaskId.trim().length === 0)
    ) {
      writeJsonLine(socket, {
        id: reqId,
        ok: false,
        error: { code: "INVALID_PARAMS", message: "Field 'taskId' must be a non-empty string when provided." },
      });
      return;
    }

    if (!activeTask || (requestedTaskId !== undefined && activeTask.taskId !== requestedTaskId)) {
      writeJsonLine(socket, {
        id: reqId,
        ok: false,
        error: {
          code: "NOT_FOUND",
          message: requestedTaskId
            ? `No active bridge task matching '${requestedTaskId}'.`
            : "No active bridge task to cancel.",
        },
      });
      return;
    }

    const task = activeTask;
    if (task.cancelling) {
      const data: BridgeCancelResult = { taskId: task.taskId, status: "cancelling" };
      writeJsonLine(socket, { id: reqId, ok: true, data });
      return;
    }

    task.cancelling = true;
    task.cancelCleanupInProgress = true;
    markSubmissionStale(task.taskId, "cancelled");
    const ownedRunActiveAtStart = state.currentRunBridgeTaskId === task.taskId;
    let abortDispatched = false;
    const killFailures: string[] = [];
    try {
      stopOwnedGoalIfActive(task, BRIDGE_CANCEL_REASON);

      // Abort ONLY if the currently running agent turn belongs to this bridge task
      // (never abort an unrelated extension's independent run).
      if (latestCtx && !latestCtx.isIdle() && ownedRunActiveAtStart) {
        abortDispatched = true;
        latestCtx.abort();
      }

      // Reap all running owned background tasks (loop in case an in-flight publish finishes during killTask).
      const killedBgIds = new Set<string>();
      while (true) {
        const runningBgIds: string[] = [];
        for (const bgId of task.ownedBgTaskIds) {
          if (!killedBgIds.has(bgId) && state.bgTasks.get(bgId)?.status === "running") {
            runningBgIds.push(bgId);
            killedBgIds.add(bgId);
          }
        }
        if (runningBgIds.length === 0) break;
        const results = await Promise.allSettled(
          runningBgIds.map(async (bgId) => {
            const res = await options.asyncBash.manager.killTask(bgId);
            if (!res.ok) {
              throw new Error(res.reason ?? `Failed to kill background task '${bgId}'`);
            }
            if (state.bgTasks.get(bgId)?.status === "running") {
              throw new Error(`Background task '${bgId}' is still running after killTask`);
            }
          }),
        );
        for (let i = 0; i < results.length; i += 1) {
          const outcome = results[i]!;
          if (outcome.status === "rejected") {
            const msg =
              outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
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
      const cached = completedCache.get(task.taskId);
      if (cached) {
        writeJsonLine(socket, {
          id: reqId,
          ok: true,
          data: { taskId: task.taskId, status: "cancelled" } satisfies BridgeCancelResult,
        });
      } else {
        writeJsonLine(socket, {
          id: reqId,
          ok: false,
          error: { code: "BRIDGE_CLOSED", message: "Bridge closed during cancellation." },
        });
      }
      return;
    }

    if (killFailures.length > 0) {
      const errMsg = `Failed to terminate owned background task(s): ${killFailures.join("; ")}`;
      task.cancelling = false;
      task.cancelError = errMsg;
      if (
        latestCtx &&
        !latestCtx.isIdle() &&
        state.currentRunBridgeTaskId === task.taskId &&
        !abortDispatched
      ) {
        latestCtx.abort();
      }
      writeJsonLine(socket, {
        id: reqId,
        ok: false,
        error: { code: "CANCEL_FAILED", message: errMsg },
      });
      return;
    }

    if (latestCtx && !latestCtx.isIdle() && state.currentRunBridgeTaskId === task.taskId) {
      if (!abortDispatched) {
        latestCtx.abort();
      }
      const status: BridgeCancelResult["status"] =
        activeTask === task ? "cancelling" : "cancelled";
      writeJsonLine(socket, {
        id: reqId,
        ok: true,
        data: { taskId: task.taskId, status } satisfies BridgeCancelResult,
      });
      return;
    }

    beginSettle(task, "cancelled", BRIDGE_CANCEL_REASON);
    if (latestCtx && latestCtx.isIdle()) {
      options.onIdleTaskCancelled?.(latestCtx);
    }
    writeJsonLine(socket, {
      id: reqId,
      ok: true,
      data: { taskId: task.taskId, status: "cancelled" } satisfies BridgeCancelResult,
    });
  };

  const handleLine = async (socket: Socket, line: string): Promise<void> => {
    if (Buffer.byteLength(line, "utf8") > MAX_BRIDGE_REQUEST_BYTES) {
      writeJsonLine(socket, {
        id: null,
        ok: false,
        error: { code: "REQUEST_TOO_LARGE", message: "Request exceeds 2 MiB limit." },
      });
      socket.end();
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeJsonLine(socket, {
        id: null,
        ok: false,
        error: { code: "INVALID_REQUEST", message: "Request line is not valid JSON." },
      });
      return;
    }

    if (!isRecord(parsed)) {
      writeJsonLine(socket, {
        id: null,
        ok: false,
        error: { code: "INVALID_REQUEST", message: "Request must be a JSON object." },
      });
      return;
    }

    let reqId: string | null = null;
    try {
      reqId = typeof parsed.id === "string" && parsed.id.length > 0 ? parsed.id : null;
      if (reqId === null) {
        writeJsonLine(socket, {
          id: null,
          ok: false,
          error: { code: "INVALID_REQUEST", message: "Request 'id' must be a non-empty string." },
        });
        return;
      }

      const type = parsed.type;
      if (type === "info") {
        writeJsonLine(socket, { id: reqId, ok: true, data: buildInfo() });
        return;
      }
      if (type === "start") {
        handleStart(socket, reqId, parsed);
        return;
      }
      if (type === "wait") {
        handleWait(socket, reqId, parsed);
        return;
      }
      if (type === "cancel") {
        await handleCancel(socket, reqId, parsed);
        return;
      }

      writeJsonLine(socket, {
        id: reqId,
        ok: false,
        error: { code: "UNKNOWN_TYPE", message: `Unsupported request type '${String(type)}'.` },
      });
    } catch (err) {
      writeJsonLine(socket, {
        id: reqId,
        ok: false,
        error: {
          code: "INTERNAL_ERROR",
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  };

  const handleConnection = (socket: Socket): void => {
    openSockets.add(socket);
    const splitter = new JsonlLineSplitter();
    let currentLineBytes = 0;
    let rejected = false;

    socket.on("error", () => {
      // Ignore client disconnects (EPIPE/ECONNRESET).
    });

    socket.on("close", () => {
      openSockets.delete(socket);
    });

    socket.on("data", (chunk: Buffer) => {
      if (rejected) return;

      // Enforce per-line byte limit before buffering unbounded data without newlines.
      let start = 0;
      for (let i = 0; i < chunk.length; i += 1) {
        if (chunk[i] === 0x0a) {
          currentLineBytes += i - start;
          if (currentLineBytes > MAX_BRIDGE_REQUEST_BYTES) {
            rejected = true;
            writeJsonLine(socket, {
              id: null,
              ok: false,
              error: { code: "REQUEST_TOO_LARGE", message: "Request exceeds 2 MiB limit." },
            });
            socket.end();
            return;
          }
          currentLineBytes = 0;
          start = i + 1;
        }
      }
      currentLineBytes += chunk.length - start;
      if (currentLineBytes > MAX_BRIDGE_REQUEST_BYTES) {
        rejected = true;
        writeJsonLine(socket, {
          id: null,
          ok: false,
          error: { code: "REQUEST_TOO_LARGE", message: "Request exceeds 2 MiB limit." },
        });
        socket.end();
        return;
      }

      splitter.push(chunk, (line) => {
        if (rejected) return;
        void handleLine(socket, line);
      });
    });

    socket.on("end", () => {
      if (rejected) return;
      splitter.flush((line) => {
        if (rejected) return;
        void handleLine(socket, line);
      });
    });
  };

  const stopListening = async (reason = "Bridge closed."): Promise<void> => {
    listenGeneration += 1;
    const prevServer = server;
    const prevSocketPath = activeSocketPath;
    server = null;
    activeBridgeId = null;
    activeBridgeName = undefined;
    activeSocketPath = null;
    detachExitHandler();

    failAllWaitersWithClosed(reason);
    refreshStatus();

    const sockets = [...openSockets];
    for (const sock of sockets) {
      try {
        sock.end();
      } catch {
        // Ignore socket end failures.
      }
    }

    if (prevServer) {
      await new Promise<void>((resolve) => {
        const forceTimer = setTimeout(() => {
          for (const sock of openSockets) {
            sock.destroy();
          }
          resolve();
        }, 500);
        forceTimer.unref?.();
        prevServer.close(() => {
          clearTimeout(forceTimer);
          resolve();
        });
      });
    }

    if (prevSocketPath) {
      await unlink(prevSocketPath).catch(() => {});
    }
  };

  const startListening = async (
    ctx: ExtensionContext,
    name?: string,
  ): Promise<{ bridgeId: string; socketPath: string; name?: string }> => {
    latestCtx = ctx;
    const gen = ++listenGeneration;
    const socketDir = options.socketDir ?? getDefaultSocketDir();
    await mkdir(socketDir, { recursive: true, mode: 0o700 });
    await chmod(socketDir, 0o700);

    if (gen !== listenGeneration || state.shuttingDown) {
      throw new Error("Bridge startup cancelled.");
    }

    const bridgeId = `b-${randomBytes(4).toString("hex")}`;
    const socketPath = path.join(socketDir, `${bridgeId}.sock`);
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
      nextServer.listen(socketPath);
    });

    try {
      await chmod(socketPath, 0o600);
    } catch (err) {
      await new Promise<void>((resolve) => nextServer.close(() => resolve()));
      await unlink(socketPath).catch(() => {});
      throw err;
    }

    if (gen !== listenGeneration || state.shuttingDown) {
      await new Promise<void>((resolve) => nextServer.close(() => resolve()));
      await unlink(socketPath).catch(() => {});
      throw new Error("Bridge startup cancelled.");
    }

    server = nextServer;
    activeBridgeId = bridgeId;
    activeBridgeName = name;
    activeSocketPath = socketPath;
    ensureExitHandler();
    refreshStatus(ctx);

    return { bridgeId, socketPath, ...(name ? { name } : {}) };
  };

  const formatStatusMessage = (): string => {
    if (!server || !activeBridgeId || !activeSocketPath) {
      return "Remote bridge: off. Run /bridge on [name] to start listening.";
    }
    const lines = [
      `Remote bridge: on`,
      `ID: ${activeBridgeId}${activeBridgeName ? ` (name: ${activeBridgeName})` : ""}`,
      `Socket: ${activeSocketPath}`,
    ];
    if (activeTask) {
      const elapsed = formatElapsed(Date.now() - activeTask.startedAt);
      lines.push(`Active task: ${activeTask.taskId} (${activeTask.phase}, ${elapsed})`);
    } else {
      lines.push("Active task: none");
    }
    return lines.join("\n");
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
        if (!server) {
          notifyUser(ctx, "Remote bridge is already off.", "info");
          return;
        }
        await stopListening("Bridge closed via /bridge off.");
        notifyUser(ctx, "Remote bridge stopped.", "info");
        return;
      }

      if (sub === "on") {
        if (!isLongLivedMode(ctx.mode)) {
          notifyUser(
            ctx,
            "Remote bridge can only be enabled in interactive TUI or RPC sessions.",
            "error",
          );
          return;
        }
        if (tokens.length > 2) {
          notifyUser(ctx, "Usage: /bridge on [name]", "warning");
          return;
        }
        const requestedName = tokens[1];
        if (requestedName !== undefined && !BRIDGE_NAME_REGEX.test(requestedName)) {
          notifyUser(
            ctx,
            "Invalid bridge name. Use 1-32 characters matching [a-zA-Z0-9._-].",
            "warning",
          );
          return;
        }
        if (server && activeBridgeId && activeSocketPath) {
          notifyUser(
            ctx,
            `Remote bridge is already active (${activeBridgeId}${activeBridgeName ? `:${activeBridgeName}` : ""}) at ${activeSocketPath}.`,
            "info",
          );
          return;
        }
        try {
          const started = await startListening(ctx, requestedName);
          notifyUser(
            ctx,
            `Remote bridge listening: ${started.bridgeId}${started.name ? ` (${started.name})` : ""} at ${started.socketPath}`,
            "info",
          );
        } catch (err) {
          notifyUser(
            ctx,
            `Failed to start remote bridge: ${err instanceof Error ? err.message : String(err)}`,
            "error",
          );
        }
        return;
      }

      notifyUser(ctx, "Usage: /bridge [status | on [name] | off]", "warning");
    },
  });

  const findSubmissionIndex = (
    predicate: (sub: PendingSubmission) => boolean,
    preferPending: boolean,
  ): number => {
    if (preferPending) {
      const pendingIdx = pendingSubmissions.findIndex(
        (sub) => sub.status === "pending" && predicate(sub),
      );
      if (pendingIdx !== -1) return pendingIdx;
    }
    return pendingSubmissions.findIndex(predicate);
  };

  const consumeMatchingExternalInput = (prompt: string): boolean => {
    const idx = pendingExternalInputs.findIndex((entry) => matchesPromptText(entry.text, prompt));
    if (idx === -1) return false;
    pendingExternalInputs.splice(idx, 1);
    return true;
  };

  const interceptStaleBeforeAgentStart = (rawEvent: unknown, ctx: ExtensionContext): boolean => {
    latestCtx = ctx;
    pruneStaleSubmissions();
    skipPendingMatchForCurrentRun = false;
    precheckedBeforeAgentStart = true;

    if (!isRecord(rawEvent)) return false;
    const messageType = rawEvent.messageType;

    if (messageType === "custom") {
      const message = isRecord(rawEvent.message) ? rawEvent.message : undefined;
      if (message?.customType !== GOAL_START_MESSAGE_TYPE) {
        return false;
      }
      const details = isRecord(message.details) ? message.details : undefined;
      const msgGoalRunId = typeof details?.goalRunId === "string" ? details.goalRunId : undefined;
      if (!msgGoalRunId) return false;
      // Never wildcard-match a stale /goal entry whose goalRunId is null against unrelated goals.
      const staleIdx = pendingSubmissions.findIndex(
        (sub) => sub.isGoalTask && sub.status !== "pending" && sub.goalRunId === msgGoalRunId,
      );
      if (staleIdx === -1) return false;
      pendingSubmissions.splice(staleIdx, 1);
      state.abortedStaleBridgeRun = true;
      state.currentRunBridgeTaskId = null;
      ctx.abort();
      return true;
    }

    if (messageType === "user") {
      const prompt = typeof rawEvent.prompt === "string" ? rawEvent.prompt : "";
      // Human interactive/RPC inputs must never be intercepted or claimed by pending/stale bridge submissions.
      if (consumeMatchingExternalInput(prompt)) {
        skipPendingMatchForCurrentRun = true;
        return false;
      }
      // Prefer active pending submission on identical-text retries so a dead stale entry cannot kill a valid retry.
      const hasPendingMatch = pendingSubmissions.some(
        (sub) =>
          !sub.isGoalTask && sub.status === "pending" && matchesSubmissionPrompt(sub, prompt),
      );
      if (hasPendingMatch) {
        return false;
      }
      const staleIdx = pendingSubmissions.findIndex(
        (sub) =>
          !sub.isGoalTask && sub.status !== "pending" && matchesSubmissionPrompt(sub, prompt),
      );
      if (staleIdx === -1) return false;
      pendingSubmissions.splice(staleIdx, 1);
      state.abortedStaleBridgeRun = true;
      state.currentRunBridgeTaskId = null;
      ctx.abort();
      return true;
    }

    return false;
  };

  pi.on("input", (event, ctx) => {
    latestCtx = ctx;
    pruneStaleSubmissions();
    if (event.source !== "extension") {
      // Only idle prompts reach before_agent_start; streaming steer/followUp messages are queued
      // into the current run and must never leak into pendingExternalInputs.
      if (event.streamingBehavior === undefined && ctx.isIdle() && typeof event.text === "string") {
        pendingExternalInputs.push({ text: event.text, createdAt: Date.now() });
        pruneStaleSubmissions();
      }
      return { action: "continue" };
    }

    if (pendingSubmissions.length === 0) {
      return { action: "continue" };
    }

    // Prefer active pending submissions over stale ones on identical-text retries.
    const matchIdx = findSubmissionIndex(
      (sub) =>
        !sub.isGoalTask &&
        !sub.seenInInput &&
        (event.text === sub.normalizedTask ||
          (sub.observedInputText !== undefined && event.text === sub.observedInputText)),
      true,
    );

    if (matchIdx === -1) {
      return { action: "continue" };
    }

    const matched = pendingSubmissions[matchIdx]!;
    if (matched.status !== "pending") {
      pendingSubmissions.splice(matchIdx, 1);
      return { action: "handled" };
    }

    matched.seenInInput = true;
    matched.observedInputText = event.text;
    return { action: "continue" };
  });

  pi.on("before_agent_start", (event, ctx) => {
    latestCtx = ctx;
    pruneStaleSubmissions();
    state.currentRunBridgeTaskId = null;

    if (state.abortedStaleBridgeRun) {
      precheckedBeforeAgentStart = false;
      return undefined;
    }

    // Standalone unit-test fallback when index.ts did not pre-run interceptStaleBeforeAgentStart.
    if (!precheckedBeforeAgentStart && interceptStaleBeforeAgentStart(event, ctx)) {
      precheckedBeforeAgentStart = false;
      return undefined;
    }
    precheckedBeforeAgentStart = false;

    const isExternalUserInput = skipPendingMatchForCurrentRun;
    skipPendingMatchForCurrentRun = false;

    if (!event || (event.messageType !== "user" && event.messageType !== "custom")) {
      return undefined;
    }

    if (event.messageType === "custom") {
      const customType = event.message?.customType;
      const details = isRecord(event.message?.details) ? event.message.details : undefined;

      if (customType === GOAL_START_MESSAGE_TYPE) {
        const msgGoalRunId = typeof details?.goalRunId === "string" ? details.goalRunId : undefined;
        const subIdx = pendingSubmissions.findIndex(
          (sub) =>
            sub.isGoalTask &&
            sub.status === "pending" &&
            activeTask?.taskId === sub.taskId &&
            ((msgGoalRunId !== undefined && sub.goalRunId === msgGoalRunId) ||
              (sub.goalRunId === null &&
                msgGoalRunId !== undefined &&
                state.currentRunGoalId === msgGoalRunId)),
        );
        if (subIdx !== -1) {
          const sub = pendingSubmissions.splice(subIdx, 1)[0]!;
          if (
            activeTask?.taskId === sub.taskId &&
            state.currentRunGoalId !== null &&
            (activeTask.goalRunId === state.currentRunGoalId ||
              (!activeTask.goalRunId && state.goal.goalRunId === state.currentRunGoalId))
          ) {
            activeTask.goalRunId = state.currentRunGoalId;
            clearStartTimer(activeTask);
            activeTask.phase = "running";
            activeTask.model = formatModel(ctx) ?? activeTask.model;
            activeTask.sessionId = getSessionId(ctx) ?? activeTask.sessionId;
            state.currentRunBridgeTaskId = activeTask.taskId;
          }
          return undefined;
        }
      }

      if (!activeTask) {
        return undefined;
      }

      if (activeTask.isGoalTask) {
        if (
          state.currentRunGoalId !== null &&
          activeTask.goalRunId !== null &&
          state.currentRunGoalId === activeTask.goalRunId
        ) {
          state.currentRunBridgeTaskId = activeTask.taskId;
        }
        return undefined;
      }

      if (
        customType === "bg-task-done" &&
        typeof details?.taskId === "string" &&
        activeTask.ownedBgTaskIds.has(details.taskId)
      ) {
        state.currentRunBridgeTaskId = activeTask.taskId;
      }
      return undefined;
    }

    // event.messageType === "user"
    const prompt = typeof event.prompt === "string" ? event.prompt : "";
    if (!isExternalUserInput) {
      const pendingIdx = pendingSubmissions.findIndex(
        (sub) =>
          !sub.isGoalTask && sub.status === "pending" && matchesSubmissionPrompt(sub, prompt),
      );
      if (pendingIdx !== -1) {
        const sub = pendingSubmissions.splice(pendingIdx, 1)[0]!;
        if (activeTask?.taskId === sub.taskId) {
          clearStartTimer(activeTask);
          activeTask.phase = "running";
          activeTask.model = formatModel(ctx) ?? activeTask.model;
          activeTask.sessionId = getSessionId(ctx) ?? activeTask.sessionId;
          state.currentRunBridgeTaskId = activeTask.taskId;
        }
        return undefined;
      }
    }

    // Preserve manual user supplemental guidance during /goal waiting_bg (already claimed by goal-mode).
    if (
      activeTask?.isGoalTask &&
      state.currentRunGoalId !== null &&
      activeTask.goalRunId !== null &&
      state.currentRunGoalId === activeTask.goalRunId
    ) {
      state.currentRunBridgeTaskId = activeTask.taskId;
    }
    return undefined;
  });

  pi.on("agent_start", (_event, ctx) => {
    latestCtx = ctx;
    if (!activeTask || state.currentRunBridgeTaskId !== activeTask.taskId) return;
    clearStartTimer(activeTask);
    activeTask.phase = "running";
    activeTask.model = formatModel(ctx) ?? activeTask.model;
    activeTask.sessionId = getSessionId(ctx) ?? activeTask.sessionId;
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
      if (isRecord(msg.details) && typeof msg.details.taskId === "string") {
        activeTask.pendingWakeBgTaskIds.delete(msg.details.taskId);
      }
      return;
    }

    if (state.currentRunBridgeTaskId !== activeTask.taskId) return;

    if (msg.role === "assistant") {
      activeTask.turns += 1;
      activeTask.finalSummary = extractAssistantText(msg.content);
      activeTask.lastAssistantStopReason =
        typeof msg.stopReason === "string" ? msg.stopReason : undefined;
      activeTask.lastAssistantErrorMessage =
        typeof msg.errorMessage === "string" ? msg.errorMessage : undefined;
      if (isRecord(msg.usage)) {
        accumulateUsage(activeTask.usage, msg.usage);
      }
    }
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
    if (event.isError) {
      activeTask.toolErrors += 1;
    }
  });

  const onSessionStart = async (ctx: ExtensionContext): Promise<void> => {
    latestCtx = ctx;
    if (
      activeTask &&
      activeTask.branchEpoch !== state.branchEpoch &&
      !activeTask.cancelCleanupInProgress &&
      ctx.isIdle()
    ) {
      beginSettle(activeTask, "cancelled", "session changed");
    }

    if (server) {
      refreshStatus(ctx);
      return;
    }

    // autoStart strictly applies only in interactive TUI sessions (never rpc/json/print/subagent).
    if (options.config.autoStart && ctx.mode === "tui" && !state.shuttingDown) {
      try {
        await startListening(ctx);
      } catch (err) {
        notifyUser(
          ctx,
          `Failed to auto-start remote bridge: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
    }
  };

  const onSessionTree = (ctx: ExtensionContext): void => {
    latestCtx = ctx;
    if (
      activeTask &&
      activeTask.branchEpoch !== state.branchEpoch &&
      !activeTask.cancelCleanupInProgress &&
      ctx.isIdle()
    ) {
      beginSettle(activeTask, "cancelled", "session branch changed");
    }
  };

  const onSessionShutdown = async (): Promise<void> => {
    pendingSubmissions.length = 0;
    pendingExternalInputs.length = 0;
    skipPendingMatchForCurrentRun = false;
    precheckedBeforeAgentStart = false;
    await stopListening("Pi session shutting down.");
  };

  const onBgTaskPublished = (task: BgTaskRecord): void => {
    if (!activeTask) return;
    if (task.bridgeTaskId === activeTask.taskId) {
      activeTask.ownedBgTaskIds.add(task.id);
    }
  };

  const settleIdleTask = (task: ActiveBridgeTask): void => {
    if (task.cancelError) {
      beginSettle(task, "failed", task.cancelError);
    } else if (task.cancelling) {
      beginSettle(task, "cancelled", BRIDGE_CANCEL_REASON);
    } else if (isAssistantError(task)) {
      beginSettle(task, "failed", task.lastAssistantErrorMessage ?? "Agent run ended with error");
    } else {
      beginSettle(task, "completed");
    }
  };

  const onBgTaskComplete = (event: BgTaskCompletionEvent, triggerTurn: boolean): void => {
    const task = activeTask;
    if (!task || !task.ownedBgTaskIds.has(event.task.id)) {
      return;
    }
    if (triggerTurn) {
      task.pendingWakeBgTaskIds.add(event.task.id);
      return;
    }
    if (task.cancelCleanupInProgress) {
      return;
    }
    if (task.goalRunId && state.goal.active && state.goal.goalRunId === task.goalRunId) {
      return;
    }
    if (latestCtx && latestCtx.isIdle() && !hasRemainingOwnedBgWork(task)) {
      settleIdleTask(task);
    }
  };

  const onGoalTerminal = (goal: GoalState, ctx?: ExtensionContext): void => {
    if (ctx) latestCtx = ctx;
    const task = activeTask;
    if (!task || !task.goalRunId || task.goalRunId !== goal.goalRunId) {
      return;
    }
    if (task.cancelCleanupInProgress) {
      return;
    }
    const targetCtx = ctx ?? latestCtx;
    // Defer to onAgentSettled ONLY if the currently streaming run belongs to this bridge task.
    if (targetCtx && !targetCtx.isIdle() && state.currentRunBridgeTaskId === task.taskId) {
      return;
    }
    const mapped = mapGoalTerminal(goal, task.lastAssistantErrorMessage);
    if (!mapped) return;
    beginSettle(task, mapped.status, mapped.error);
  };

  const onAgentSettled = (event: { aborted: boolean }, ctx: ExtensionContext): void => {
    latestCtx = ctx;
    state.abortedStaleBridgeRun = false;
    const task = activeTask;
    const wasOwnedRun = task !== null && state.currentRunBridgeTaskId === task.taskId;
    state.currentRunBridgeTaskId = null;

    if (!task || task.cancelCleanupInProgress) {
      return;
    }

    if (!wasOwnedRun) {
      if (task.goalRunId && state.goal.goalRunId === task.goalRunId) {
        const mapped = mapGoalTerminal(state.goal, task.lastAssistantErrorMessage);
        if (mapped) {
          if (task.cancelError) {
            if (!hasRemainingOwnedBgWork(task)) {
              beginSettle(task, "failed", task.cancelError);
            }
          } else {
            beginSettle(task, mapped.status, mapped.error);
          }
        }
        return;
      }
      if (
        !task.goalRunId &&
        task.phase === "running" &&
        !hasRemainingOwnedBgWork(task) &&
        ctx.isIdle()
      ) {
        settleIdleTask(task);
      }
      return;
    }

    if (task.cancelError) {
      if (!hasRemainingOwnedBgWork(task)) {
        beginSettle(task, "failed", task.cancelError);
      }
      return;
    }

    if (event.aborted || task.cancelling) {
      beginSettle(
        task,
        "cancelled",
        task.cancelling ? BRIDGE_CANCEL_REASON : "aborted by user",
      );
      return;
    }

    if (task.branchEpoch !== state.branchEpoch) {
      beginSettle(task, "cancelled", "session branch changed");
      return;
    }

    if (task.goalRunId) {
      if (state.goal.goalRunId === task.goalRunId) {
        const mapped = mapGoalTerminal(state.goal, task.lastAssistantErrorMessage);
        if (!mapped) {
          return;
        }
        beginSettle(task, mapped.status, mapped.error);
        return;
      }
      beginSettle(task, "cancelled", "goal state replaced");
      return;
    }

    if (hasRemainingOwnedBgWork(task)) {
      return;
    }

    if (isAssistantError(task)) {
      beginSettle(task, "failed", task.lastAssistantErrorMessage ?? "Agent run ended with error");
      return;
    }

    beginSettle(task, "completed");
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
    getState: () => ({
      listening: server !== null,
      bridgeId: activeBridgeId,
      ...(activeBridgeName ? { name: activeBridgeName } : {}),
      socketPath: activeSocketPath,
      activeTaskId: activeTask?.taskId ?? null,
    }),
  };
}
