import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import os, { constants as osConstants } from "node:os";
import path from "node:path";
import type { BgTaskStatus, BgTaskSummary } from "./runtime-state.ts";
import {
  DEFAULT_SYNC_MAX_BYTES,
  DEFAULT_SYNC_MAX_LINES,
  STRUCTURED_OUTPUT_MAX_BYTES,
  FullOutputBuffer,
  unlinkIfOwned,
} from "./bash-output-buffer.ts";
import type {
  OwnedFileIdentity,
  PersistedFileState,
  TailLinesResult,
  TailSnapshot,
  WriteStreamFactory,
} from "./bash-output-buffer.ts";

export const DEFAULT_WAKE_PREVIEW_LINES = 30;
export const DEFAULT_WAKE_PREVIEW_BYTES = 4 * 1024;
export const DEFAULT_YIELD_SECONDS = 10;
export const DEFAULT_MAX_TIMEOUT_SECONDS = 600;
export const MAX_TIMEOUT_MS = 2_147_483_647;
export const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;
export const EXIT_STDIO_GRACE_MS = 100;
export const DEFAULT_KILL_GRACE_MS = 2000;
export const DEFAULT_SHUTDOWN_KILL_GRACE_MS = 500;
export const BASH_UPDATE_THROTTLE_MS = 100;

export interface RunBashRequest {
  command: string;
  displayCommand?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  shellPath?: string;
  allowBackground: boolean;
  background?: boolean;
  yieldSeconds?: number;
  timeoutSeconds?: number;
  signal?: AbortSignal;
  onUpdate?: (snapshot: TailSnapshot, fileState: PersistedFileState) => void;
  meta: {
    branchEpoch: number;
    goalRunId?: string;
    bridgeTaskId?: string;
  };
}

export interface BgTaskRecord extends BgTaskSummary {
  cwd: string;
  pid: number | undefined;
  backgrounded: boolean;
  signalCode: NodeJS.Signals | null;
  startedAt: number;
  timeoutSeconds: number;
  finishedAt?: number;
  durationMs?: number;
}

export interface ShellExitedBeforeTimeoutInfo {
  exitCode: number;
  afterSeconds: number;
}

export interface SyncBashCompletedResult {
  kind: "completed";
  exitCode: number;
  wallTimeSeconds: number;
  snapshot: TailSnapshot;
  lastLineBytes: number;
  fileState: PersistedFileState;
  structuredOutput: { content: string; truncated: boolean };
}

export interface SyncBashAbortedResult {
  kind: "aborted";
  snapshot: TailSnapshot;
  lastLineBytes: number;
  fileState: PersistedFileState;
}

export interface SyncBashTimedOutResult {
  kind: "timed_out";
  timeoutSeconds: number;
  shellExited?: ShellExitedBeforeTimeoutInfo;
  snapshot: TailSnapshot;
  lastLineBytes: number;
  fileState: PersistedFileState;
}

export interface BackgroundedBashResult {
  kind: "backgrounded";
  task: BgTaskRecord;
  tailPreview: TailSnapshot;
}

export type RunBashResult =
  | SyncBashCompletedResult
  | SyncBashAbortedResult
  | SyncBashTimedOutResult
  | BackgroundedBashResult;

export interface BgTaskCompletionEvent {
  task: BgTaskRecord;
  tailPreview: TailSnapshot;
  shellExitedBeforeTimeout?: ShellExitedBeforeTimeoutInfo;
  errorMessage?: string;
}

export interface BgTaskManagerOptions {
  stateBgTasks?: Map<string, BgTaskSummary>;
  logDir?: string;
  defaultYieldSeconds?: number;
  defaultMaxTimeoutSeconds?: number;
  killGraceMs?: number;
  shutdownKillGraceMs?: number;
  exitStdioGraceMs?: number;
  createWriteStream?: WriteStreamFactory;
  logPathFactory?: (taskId: string) => string;
  onTaskPublished?: (task: BgTaskRecord) => void;
  onTaskUpdated?: (task: BgTaskRecord) => void;
  onBackgroundComplete?: (event: BgTaskCompletionEvent) => void;
}

export interface KillTaskResult {
  ok: boolean;
  alreadyFinished?: boolean;
  task?: BgTaskRecord;
  reason?: string;
}

export function parsePositiveSecondsEnv(
  raw: string | undefined,
  fallback: number,
  maxSeconds = MAX_TIMEOUT_SECONDS,
): number {
  if (!raw || raw.trim().length === 0) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > maxSeconds) {
    return fallback;
  }
  return parsed;
}

export function validateTimeoutSeconds(timeout: unknown, defaultSeconds: number): number {
  if (timeout === undefined) return defaultSeconds;
  if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) {
    throw new Error("Invalid timeout: must be a finite positive number of seconds");
  }
  if (timeout * 1000 > MAX_TIMEOUT_MS) {
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
  }
  return timeout;
}

export function validateYieldSeconds(yieldSeconds: unknown, defaultSeconds: number): number {
  if (yieldSeconds === undefined) return defaultSeconds;
  if (typeof yieldSeconds !== "number" || !Number.isFinite(yieldSeconds) || yieldSeconds <= 0) {
    throw new Error("Invalid yieldSeconds: must be a finite positive number of seconds");
  }
  if (yieldSeconds * 1000 > MAX_TIMEOUT_MS) {
    throw new Error(`Invalid yieldSeconds: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
  }
  return yieldSeconds;
}

function shellPathExists(filePath: string): boolean {
  try {
    accessSync(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function findExecutableOnPath(executable: string): string | null {
  try {
    const result = spawnSync("which", [executable], { encoding: "utf-8", timeout: 5000 });
    if (result.status === 0 && result.stdout) {
      const first = result.stdout.trim().split(/\r?\n/)[0];
      if (first) return first;
    }
  } catch {
    // Ignore lookup failure.
  }
  return null;
}

export function resolveShellConfig(customShellPath?: string): { shell: string; args: string[] } {
  if (customShellPath) {
    if (shellPathExists(customShellPath)) {
      return { shell: customShellPath, args: ["-c"] };
    }
    throw new Error(`Custom shell path not found: ${customShellPath}`);
  }
  if (shellPathExists("/bin/bash")) {
    return { shell: "/bin/bash", args: ["-c"] };
  }
  const bashOnPath = findExecutableOnPath("bash");
  if (bashOnPath) {
    return { shell: bashOnPath, args: ["-c"] };
  }
  return { shell: "sh", args: ["-c"] };
}

export function isProcessGroupAlive(pid: number): boolean {
  if (process.platform === "win32") {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EPERM") return true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sendSignalToProcessGroup(pid: number, sig: NodeJS.Signals): void {
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      // Fall back to direct pid if process group does not exist.
    }
  }
  try {
    process.kill(pid, sig);
  } catch {
    // Process already gone.
  }
}

export async function terminateProcessGroup(
  pid: number | undefined,
  graceMs = DEFAULT_KILL_GRACE_MS,
): Promise<void> {
  if (pid === undefined) return;
  if (!isProcessGroupAlive(pid)) return;

  sendSignalToProcessGroup(pid, "SIGTERM");

  const deadline = Date.now() + Math.max(0, graceMs);
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pid)) return;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(25, Math.max(1, deadline - Date.now()))),
    );
  }

  if (isProcessGroupAlive(pid)) {
    sendSignalToProcessGroup(pid, "SIGKILL");
    const killConfirmDeadline = Date.now() + 250;
    while (Date.now() < killConfirmDeadline && isProcessGroupAlive(pid)) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }
}

function resolveExitCode(exitCode: number | null, signalCode: NodeJS.Signals | null): number {
  if (exitCode !== null) return exitCode;
  if (signalCode) {
    const sigNum = (osConstants.signals as Record<string, number>)[signalCode] ?? 0;
    return 128 + sigNum;
  }
  return 1;
}

interface TaskHistoryEntry {
  record: BgTaskRecord;
  buffer: FullOutputBuffer;
}

interface ManagedTaskHandle extends TaskHistoryEntry {
  cancelAndKill: (graceMs?: number, suppressNotification?: boolean) => Promise<void>;
  getFinalizePromise: () => Promise<void> | null;
}

export class BgTaskManager {
  private readonly stateBgTasks?: Map<string, BgTaskSummary>;
  private readonly logDir: string;
  private readonly defaultYieldSeconds: number;
  private readonly defaultMaxTimeoutSeconds: number;
  private readonly killGraceMs: number;
  private readonly shutdownKillGraceMs: number;
  private readonly exitStdioGraceMs: number;
  private readonly createWriteStream?: WriteStreamFactory;
  private readonly logPathFactory?: (taskId: string) => string;
  private readonly onTaskPublished?: (task: BgTaskRecord) => void;
  private readonly onTaskUpdated?: (task: BgTaskRecord) => void;
  private readonly onBackgroundComplete?: (event: BgTaskCompletionEvent) => void;

  private seq = 0;
  private isShuttingDown = false;
  private readonly tasks = new Map<string, TaskHistoryEntry>();
  private readonly activeRuns = new Map<string, ManagedTaskHandle>();
  private readonly inFlightFinalizations = new Set<Promise<void>>();
  private readonly createdLogFiles = new Map<string, OwnedFileIdentity | null>();
  private readonly syncExitHandler: () => void;

  constructor(options?: BgTaskManagerOptions) {
    this.stateBgTasks = options?.stateBgTasks;
    this.logDir = options?.logDir ?? os.tmpdir();
    this.defaultYieldSeconds =
      options?.defaultYieldSeconds ??
      parsePositiveSecondsEnv(process.env.PI_BG_YIELD_SECONDS, DEFAULT_YIELD_SECONDS);
    this.defaultMaxTimeoutSeconds =
      options?.defaultMaxTimeoutSeconds ??
      parsePositiveSecondsEnv(
        process.env.PI_BG_MAX_TIMEOUT_SECONDS,
        DEFAULT_MAX_TIMEOUT_SECONDS,
        MAX_TIMEOUT_SECONDS,
      );
    this.killGraceMs = options?.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.shutdownKillGraceMs = options?.shutdownKillGraceMs ?? DEFAULT_SHUTDOWN_KILL_GRACE_MS;
    this.exitStdioGraceMs = options?.exitStdioGraceMs ?? EXIT_STDIO_GRACE_MS;
    this.createWriteStream = options?.createWriteStream;
    this.logPathFactory = options?.logPathFactory;
    this.onTaskPublished = options?.onTaskPublished;
    this.onTaskUpdated = options?.onTaskUpdated;
    this.onBackgroundComplete = options?.onBackgroundComplete;

    this.syncExitHandler = () => {
      this.killAllRunningSync();
    };
    process.on("exit", this.syncExitHandler);
  }

  getDefaultYieldSeconds(): number {
    return this.defaultYieldSeconds;
  }

  getDefaultMaxTimeoutSeconds(): number {
    return this.defaultMaxTimeoutSeconds;
  }

  listTasks(): BgTaskRecord[] {
    return [...this.tasks.values()].map((h) => h.record);
  }

  getTask(taskId: string): BgTaskRecord | undefined {
    return this.tasks.get(taskId)?.record;
  }

  async tailTask(
    taskId: string,
    lines = 100,
  ): Promise<
    | ({ ok: true; task: BgTaskRecord } & TailLinesResult)
    | { ok: false; reason: string }
  > {
    const handle = this.tasks.get(taskId);
    if (!handle) {
      return { ok: false, reason: `Unknown background task '${taskId}'.` };
    }
    const tail = await handle.buffer.readTailLinesWithInfo(lines);
    return { ok: true, task: handle.record, ...tail };
  }

  async killTask(taskId: string): Promise<KillTaskResult> {
    const entry = this.tasks.get(taskId);
    if (!entry) {
      return { ok: false, reason: `Unknown background task '${taskId}'.` };
    }
    if (entry.record.status !== "running") {
      return { ok: true, alreadyFinished: true, task: entry.record };
    }
    const active = this.activeRuns.get(taskId);
    if (!active) {
      throw new Error(`Internal error: running background task '${taskId}' has no active handle.`);
    }
    const existingFinalization = active.getFinalizePromise();
    if (existingFinalization) {
      await existingFinalization;
    } else {
      await active.cancelAndKill(this.killGraceMs, true);
    }
    const task = entry.record;
    return {
      ok: true,
      alreadyFinished: task.status !== "cancelled",
      task,
    };
  }

  async runBash(req: RunBashRequest): Promise<RunBashResult> {
    if (this.isShuttingDown) {
      throw new Error("Background task manager is shutting down");
    }

    const timeoutSeconds = validateTimeoutSeconds(
      req.timeoutSeconds,
      this.defaultMaxTimeoutSeconds,
    );
    const yieldSeconds = validateYieldSeconds(req.yieldSeconds, this.defaultYieldSeconds);

    if (req.signal?.aborted) {
      throw new Error("Command aborted");
    }

    const shellConfig = resolveShellConfig(req.shellPath);

    try {
      await fsAccess(req.cwd, constants.F_OK);
    } catch {
      throw new Error(`Working directory does not exist: ${req.cwd}\nCannot execute bash commands.`);
    }

    if (req.signal?.aborted || this.isShuttingDown) {
      throw new Error("Command aborted");
    }

    const taskId = `bg-${++this.seq}-${randomBytes(3).toString("hex")}`;
    const logPath =
      this.logPathFactory?.(taskId) ?? path.join(this.logDir, `pi-bash-${taskId}.log`);

    const record: BgTaskRecord = {
      id: taskId,
      command: req.displayCommand ?? req.command,
      cwd: req.cwd,
      pid: undefined,
      status: "running",
      backgrounded: false,
      branchEpoch: req.meta.branchEpoch,
      goalRunId: req.meta.goalRunId,
      bridgeTaskId: req.meta.bridgeTaskId,
      logPath: "",
      exitCode: null,
      signalCode: null,
      startedAt: Date.now(),
      timeoutSeconds,
    };

    let childStdout: NodeJS.ReadableStream | null = null;
    let childStderr: NodeJS.ReadableStream | null = null;
    let stdioPausedByBackpressure = false;
    let onBackpressureResumed: (() => void) | null = null;
    let onBackpressurePaused: (() => void) | null = null;

    const buffer = new FullOutputBuffer({
      logPath,
      maxLines: DEFAULT_SYNC_MAX_LINES,
      maxBytes: DEFAULT_SYNC_MAX_BYTES,
      createWriteStream: this.createWriteStream,
      onBackpressure: (paused) => {
        stdioPausedByBackpressure = paused;
        if (paused) {
          onBackpressurePaused?.();
          childStdout?.pause();
          childStderr?.pause();
        } else {
          childStdout?.resume();
          childStderr?.resume();
          onBackpressureResumed?.();
        }
      },
      onFileOpened: (openedPath, identity) => {
        this.createdLogFiles.set(openedPath, identity);
        if (!record.fileError) {
          record.logPath = openedPath;
        }
      },
      onFileError: (errorMessage) => {
        record.logPath = "";
        record.fileError = errorMessage;
        this.onTaskUpdated?.(record);
      },
    });

    const child = spawn(shellConfig.shell, [...shellConfig.args, req.command], {
      cwd: req.cwd,
      env: req.env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    childStdout = child.stdout;
    childStderr = child.stderr;
    record.pid = child.pid;

    const startedPerf = performance.now();
    let acceptingOutput = true;
    let shellExited = false;
    let shellExitCode: number | null = null;
    let shellSignal: NodeJS.Signals | null = null;
    let shellExitedAfterMs: number | undefined;
    let stdoutEnded = child.stdout === null;
    let stderrEnded = child.stderr === null;

    let timedOut = false;
    let aborted = false;
    let timedOutShellExit: ShellExitedBeforeTimeoutInfo | undefined;
    let spawnError: Error | undefined;
    let finalized = false;
    let finalizePromise: Promise<void> | null = null;

    let hardTimeoutTimer: NodeJS.Timeout | undefined;
    let postExitGraceTimer: NodeJS.Timeout | undefined;
    let yieldTimer: NodeJS.Timeout | undefined;
    let updateTimer: NodeJS.Timeout | undefined;
    let updateDirty = false;
    let lastUpdateAt = 0;

    let publishGateResolve: (() => void) | null = null;
    let publishGatePromise: Promise<void> | null = null;

    const isExplicitBackground = req.allowBackground && req.background === true;
    const isAutoYield =
      req.allowBackground && !isExplicitBackground && yieldSeconds < timeoutSeconds;

    let foregroundResolve: (res: RunBashResult) => void = () => {};
    let foregroundReject: (err: Error) => void = () => {};
    let foregroundSettled = false;

    const foregroundPromise = isExplicitBackground
      ? null
      : new Promise<RunBashResult>((resolve, reject) => {
          foregroundResolve = (res) => {
            if (foregroundSettled) return;
            foregroundSettled = true;
            resolve(res);
          };
          foregroundReject = (err) => {
            if (foregroundSettled) return;
            foregroundSettled = true;
            reject(err);
          };
        });

    const clearUpdateTimer = () => {
      if (updateTimer !== undefined) {
        clearTimeout(updateTimer);
        updateTimer = undefined;
      }
    };

    const emitForegroundUpdate = () => {
      if (!req.onUpdate || !updateDirty || record.backgrounded) return;
      updateDirty = false;
      lastUpdateAt = Date.now();
      req.onUpdate(buffer.getTailSnapshot(), buffer.getFileState());
    };

    const scheduleForegroundUpdate = () => {
      if (!req.onUpdate || record.backgrounded) return;
      updateDirty = true;
      const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
      if (delay <= 0) {
        clearUpdateTimer();
        emitForegroundUpdate();
        return;
      }
      updateTimer ??= setTimeout(() => {
        updateTimer = undefined;
        emitForegroundUpdate();
      }, delay);
    };

    const clearAllTimers = () => {
      if (hardTimeoutTimer !== undefined) {
        clearTimeout(hardTimeoutTimer);
        hardTimeoutTimer = undefined;
      }
      if (postExitGraceTimer !== undefined) {
        clearTimeout(postExitGraceTimer);
        postExitGraceTimer = undefined;
      }
      if (yieldTimer !== undefined) {
        clearTimeout(yieldTimer);
        yieldTimer = undefined;
      }
      clearUpdateTimer();
    };

    let abortListener: (() => void) | undefined;
    const detachAbortListener = () => {
      if (req.signal && abortListener) {
        req.signal.removeEventListener("abort", abortListener);
        abortListener = undefined;
      }
    };

    const transitionToTerminal = (nextStatus: Exclude<BgTaskStatus, "running">) => {
      if (record.status === "running") {
        record.status = nextStatus;
      }
    };

    const runFinalization = (
      terminalStatus: Exclude<BgTaskStatus, "running">,
      opts: {
        killPgrp?: boolean;
        killGraceMs?: number;
        suppressNotification?: boolean;
        error?: Error;
      } = {},
    ): Promise<void> => {
      if (finalizePromise) return finalizePromise;
      finalized = true;
      acceptingOutput = false;
      clearAllTimers();
      detachAbortListener();

      child.stdout?.removeListener("data", onData);
      child.stderr?.removeListener("data", onData);
      child.stdout?.removeListener("end", onStdoutEnd);
      child.stderr?.removeListener("end", onStderrEnd);
      child.removeListener("exit", onExit);
      child.removeListener("close", onClose);
      child.removeListener("error", onError);

      try {
        child.stdout?.destroy();
      } catch {
        // Ignore stream destroy errors.
      }
      try {
        child.stderr?.destroy();
      } catch {
        // Ignore stream destroy errors.
      }

      const work = (async () => {
        if (opts.killPgrp) {
          await terminateProcessGroup(child.pid, opts.killGraceMs ?? this.killGraceMs);
        }

        const fileState = await buffer.close(record.backgrounded);

        const resolvedCode =
          opts.error ||
          (!shellExited && (terminalStatus === "timed_out" || terminalStatus === "cancelled"))
            ? null
            : resolveExitCode(shellExitCode, shellSignal);
        transitionToTerminal(terminalStatus);
        record.finishedAt = Date.now();
        record.durationMs = Math.max(0, record.finishedAt - record.startedAt);
        record.exitCode = resolvedCode;
        record.signalCode = shellSignal;

        if (fileState.kind === "saved" && fileState.path) {
          record.logPath = fileState.path;
          record.fileError = undefined;
        } else if (fileState.kind === "failed") {
          record.logPath = "";
          record.fileError = fileState.error;
        }

        this.activeRuns.delete(taskId);
        this.onTaskUpdated?.(record);

        if (publishGatePromise) {
          await publishGatePromise;
        }

        if (record.backgrounded) {
          if (!opts.suppressNotification && !this.isShuttingDown) {
            const tailPreview = buffer.getTailSnapshot(
              DEFAULT_WAKE_PREVIEW_LINES,
              DEFAULT_WAKE_PREVIEW_BYTES,
            );
            this.onBackgroundComplete?.({
              task: record,
              tailPreview,
              shellExitedBeforeTimeout: timedOutShellExit,
              errorMessage: opts.error?.message,
            });
          }
          return;
        }

        // Foreground synchronous completion
        if (opts.error) {
          foregroundReject(opts.error);
          return;
        }

        const snapshot = buffer.getTailSnapshot();
        const lastLineBytes = buffer.getLastLineBytes();

        if (aborted || terminalStatus === "cancelled") {
          foregroundResolve({
            kind: "aborted",
            snapshot,
            lastLineBytes,
            fileState,
          });
          return;
        }

        if (timedOut) {
          foregroundResolve({
            kind: "timed_out",
            timeoutSeconds,
            shellExited: timedOutShellExit,
            snapshot,
            lastLineBytes,
            fileState,
          });
          return;
        }

        const wallTimeSeconds = Math.round((performance.now() - startedPerf) / 100) / 10;
        const structuredOutput = await buffer.readStructuredOutput(STRUCTURED_OUTPUT_MAX_BYTES);
        foregroundResolve({
          kind: "completed",
          exitCode: resolvedCode ?? 1,
          wallTimeSeconds,
          snapshot,
          lastLineBytes,
          fileState,
          structuredOutput,
        });
      })();

      finalizePromise = work;
      this.inFlightFinalizations.add(work);
      void work.finally(() => {
        this.inFlightFinalizations.delete(work);
      });
      return work;
    };

    const settleNormally = () => {
      if (finalized) return;
      const code = resolveExitCode(shellExitCode, shellSignal);
      const nextStatus: Exclude<BgTaskStatus, "running"> = code === 0 ? "completed" : "failed";
      void runFinalization(nextStatus);
    };

    const armPostExitGraceTimer = () => {
      if (finalized || stdioPausedByBackpressure) return;
      if (postExitGraceTimer !== undefined) {
        clearTimeout(postExitGraceTimer);
      }
      postExitGraceTimer = setTimeout(() => {
        postExitGraceTimer = undefined;
        if (stdioPausedByBackpressure) return;
        settleNormally();
      }, this.exitStdioGraceMs);
    };

    onBackpressurePaused = () => {
      if (postExitGraceTimer !== undefined) {
        clearTimeout(postExitGraceTimer);
        postExitGraceTimer = undefined;
      }
    };

    onBackpressureResumed = () => {
      if (shellExited && !finalized && !(stdoutEnded && stderrEnded)) {
        armPostExitGraceTimer();
      }
    };

    const maybeSettleAfterExit = () => {
      if (!shellExited || finalized) return;
      if (stdoutEnded && stderrEnded) {
        settleNormally();
      }
    };

    const onData = (chunk: Buffer) => {
      if (!acceptingOutput || finalized) return;
      buffer.append(chunk);
      if (shellExited) {
        armPostExitGraceTimer();
      }
      scheduleForegroundUpdate();
    };

    const onStdoutEnd = () => {
      stdoutEnded = true;
      maybeSettleAfterExit();
    };

    const onStderrEnd = () => {
      stderrEnded = true;
      maybeSettleAfterExit();
    };

    const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
      if (finalized) return;
      shellExited = true;
      shellExitCode = code;
      shellSignal = sig;
      shellExitedAfterMs = performance.now() - startedPerf;
      maybeSettleAfterExit();
      if (!finalized) {
        armPostExitGraceTimer();
      }
    };

    const onClose = (code: number | null, sig: NodeJS.Signals | null) => {
      if (finalized) return;
      if (!shellExited) {
        shellExited = true;
        shellExitCode = code;
        shellSignal = sig;
        shellExitedAfterMs = performance.now() - startedPerf;
      }
      stdoutEnded = true;
      stderrEnded = true;
      settleNormally();
    };

    const onError = (err: Error) => {
      if (finalized) return;
      spawnError = err;
      void runFinalization("failed", { error: err, suppressNotification: false });
    };

    const handle: ManagedTaskHandle = {
      record,
      buffer,
      cancelAndKill: async (graceMs, suppressNotification = true) => {
        await runFinalization("cancelled", {
          killPgrp: true,
          killGraceMs: graceMs ?? this.killGraceMs,
          suppressNotification,
        });
      },
      getFinalizePromise: () => finalizePromise,
    };

    this.activeRuns.set(taskId, handle);

    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.stdout?.once("end", onStdoutEnd);
    child.stderr?.once("end", onStderrEnd);
    child.once("exit", onExit);
    child.once("close", onClose);
    child.once("error", onError);

    // Start hard timeout immediately covering the entire lifecycle (including post-exit pipe wait).
    hardTimeoutTimer = setTimeout(() => {
      if (finalized) return;
      timedOut = true;
      if (shellExited && shellExitedAfterMs !== undefined) {
        timedOutShellExit = {
          exitCode: resolveExitCode(shellExitCode, shellSignal),
          afterSeconds: Math.round(shellExitedAfterMs / 100) / 10,
        };
      }
      void runFinalization("timed_out", { killPgrp: true, killGraceMs: this.killGraceMs });
    }, timeoutSeconds * 1000);

    const publishBackgroundedTask = (persisted: PersistedFileState): BackgroundedBashResult => {
      detachAbortListener();
      clearUpdateTimer();
      record.backgrounded = true;
      const latestFileState = buffer.getFileState();
      const effectiveState = latestFileState.kind !== "none" ? latestFileState : persisted;
      if (effectiveState.kind === "saved" && effectiveState.path) {
        record.logPath = effectiveState.path;
        record.fileError = undefined;
      } else if (effectiveState.kind === "failed") {
        record.logPath = "";
        record.fileError = effectiveState.error;
      }
      this.tasks.set(record.id, { record, buffer });
      this.stateBgTasks?.set(record.id, record);
      this.onTaskPublished?.(record);

      return {
        kind: "backgrounded",
        task: record,
        tailPreview: buffer.getTailSnapshot(
          DEFAULT_WAKE_PREVIEW_LINES,
          DEFAULT_WAKE_PREVIEW_BYTES,
        ),
      };
    };

    // Attach abort listener uniformly for BOTH foreground and explicit background paths
    // up until the atomic publish commit point (detached inside publishBackgroundedTask).
    if (req.signal) {
      abortListener = () => {
        if (finalized || record.backgrounded) return;
        aborted = true;
        void runFinalization("cancelled", {
          killPgrp: true,
          killGraceMs: this.killGraceMs,
          suppressNotification: true,
        });
      };
      if (req.signal.aborted) {
        abortListener();
      } else {
        req.signal.addEventListener("abort", abortListener, { once: true });
      }
    }

    if (isExplicitBackground) {
      // Gate completion notifications until the atomic publish commit finishes so shared state
      // is always visible first and a fast exit never gets overwritten back to "running".
      const publishGate = Promise.withResolvers<void>();
      publishGatePromise = publishGate.promise;
      publishGateResolve = publishGate.resolve;
      const releasePublishGate = () => {
        publishGateResolve?.();
        publishGateResolve = null;
      };

      try {
        const persisted = await buffer.persistNow();

        if (aborted || req.signal?.aborted) {
          aborted = true;
          const cancelWork = runFinalization("cancelled", {
            killPgrp: true,
            killGraceMs: this.killGraceMs,
            suppressNotification: true,
          });
          // Release before awaiting cancelWork because runFinalization awaits publishGatePromise.
          releasePublishGate();
          await cancelWork;
          return {
            kind: "aborted",
            snapshot: buffer.getTailSnapshot(),
            lastLineBytes: buffer.getLastLineBytes(),
            fileState: buffer.getFileState(),
          };
        }

        if (spawnError) {
          throw spawnError;
        }

        return publishBackgroundedTask(persisted);
      } finally {
        releasePublishGate();
      }
    }

    if (isAutoYield) {
      yieldTimer = setTimeout(() => {
        yieldTimer = undefined;
        if (finalized || record.status !== "running" || this.isShuttingDown) return;

        void buffer.persistNow().then((persisted) => {
          // If the command reached a terminal state while persistNow() flushed, return synchronously.
          if (
            finalized ||
            record.status !== "running" ||
            this.isShuttingDown ||
            req.signal?.aborted
          ) {
            return;
          }
          const published = publishBackgroundedTask(persisted);
          foregroundResolve(published);
        });
      }, yieldSeconds * 1000);
    }

    return foregroundPromise!;
  }

  async shutdown(): Promise<void> {
    this.isShuttingDown = true;

    const killPromises: Promise<void>[] = [];
    for (const handle of this.activeRuns.values()) {
      killPromises.push(handle.cancelAndKill(this.shutdownKillGraceMs, true));
    }
    await Promise.allSettled(killPromises);

    // Wait for every in-flight finalization (including already-exited tasks still closing their log writer).
    while (this.inFlightFinalizations.size > 0) {
      await Promise.allSettled([...this.inFlightFinalizations]);
    }

    const filesToRemove = [...this.createdLogFiles.entries()];
    this.createdLogFiles.clear();
    await Promise.allSettled(
      filesToRemove.map(([filePath, identity]) => unlinkIfOwned(filePath, identity)),
    );

    process.off("exit", this.syncExitHandler);
  }

  private killAllRunningSync(): void {
    for (const handle of this.activeRuns.values()) {
      const pid = handle.record.pid;
      if (pid !== undefined) {
        sendSignalToProcessGroup(pid, "SIGKILL");
      }
    }
  }
}
