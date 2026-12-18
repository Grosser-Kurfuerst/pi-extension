import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  constants,
  createWriteStream,
  fstatSync,
  lstatSync,
  type WriteStream,
} from "node:fs";
import { access as fsAccess, lstat, open, rm } from "node:fs/promises";
import os, { constants as osConstants } from "node:os";
import path from "node:path";
import type { BgTaskStatus, BgTaskSummary } from "./runtime-state.ts";

export const DEFAULT_SYNC_MAX_LINES = 2000;
export const DEFAULT_SYNC_MAX_BYTES = 50 * 1024;
export const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;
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

export interface TailSnapshot {
  content: string;
  truncated: boolean;
  truncatedBy: "lines" | "bytes" | null;
  totalLines: number;
  totalBytes: number;
  outputLines: number;
  outputBytes: number;
  maxLines: number;
  maxBytes: number;
  lastLinePartial: boolean;
  firstLineExceedsLimit: boolean;
}

export interface OwnedFileIdentity {
  dev: number;
  ino: number;
}

export interface TailLinesResult {
  content: string;
  truncatedByBytes: boolean;
  partialFirstLine: boolean;
  totalFileBytes?: number;
  windowBytes?: number;
  returnedLines: number;
}

export interface PersistedFileState {
  kind: "none" | "saved" | "failed";
  path?: string;
  error?: string;
  owned: boolean;
}

export type WriteStreamFactory = (
  filePath: string,
  options: { mode: number; flags: string },
) => WriteStream;

export interface FullOutputBufferOptions {
  logPath: string;
  maxLines?: number;
  maxBytes?: number;
  onBackpressure?: (paused: boolean) => void;
  onFileError?: (error: string) => void;
  onFileOpened?: (path: string, identity: OwnedFileIdentity | null) => void;
  createWriteStream?: WriteStreamFactory;
}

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

export function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes}B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)}KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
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

function splitLinesForCounting(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split("\n");
  if (content.endsWith("\n")) {
    lines.pop();
  }
  return lines;
}

function isBlankLine(line: string): boolean {
  return line.trim().length === 0;
}

function truncateStringToBytesFromEnd(str: string, maxBytes: number): string {
  const buf = Buffer.from(str, "utf-8");
  if (buf.length <= maxBytes) return str;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString("utf-8");
}

export function truncateTail(
  content: string,
  options?: { maxLines?: number; maxBytes?: number },
): TailSnapshot {
  const maxLines = options?.maxLines ?? DEFAULT_SYNC_MAX_LINES;
  const maxBytes = options?.maxBytes ?? DEFAULT_SYNC_MAX_BYTES;
  const totalBytes = Buffer.byteLength(content, "utf-8");
  const lines = splitLinesForCounting(content);
  const totalLines = lines.length;

  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content,
      truncated: false,
      truncatedBy: null,
      totalLines,
      totalBytes,
      outputLines: totalLines,
      outputBytes: totalBytes,
      maxLines,
      maxBytes,
      lastLinePartial: false,
      firstLineExceedsLimit: false,
    };
  }

  const outputLinesArr: string[] = [];
  let outputBytesCount = 0;
  let truncatedBy: "lines" | "bytes" = "lines";
  let lastLinePartial = false;

  for (let i = lines.length - 1; i >= 0 && outputLinesArr.length < maxLines; i -= 1) {
    const line = lines[i]!;
    const lineBytes = Buffer.byteLength(line, "utf-8") + (outputLinesArr.length > 0 ? 1 : 0);
    if (outputBytesCount + lineBytes > maxBytes) {
      truncatedBy = "bytes";
      const remainingBytes = maxBytes - outputBytesCount - (outputLinesArr.length > 0 ? 1 : 0);
      if (
        outputLinesArr.length === 0 ||
        (!isBlankLine(line) && outputLinesArr.every(isBlankLine) && remainingBytes > 0)
      ) {
        const truncatedLine = truncateStringToBytesFromEnd(line, Math.max(0, remainingBytes));
        outputLinesArr.unshift(truncatedLine);
        outputBytesCount +=
          lineBytes - Buffer.byteLength(line, "utf-8") + Buffer.byteLength(truncatedLine, "utf-8");
        lastLinePartial = true;
      }
      break;
    }
    outputLinesArr.unshift(line);
    outputBytesCount += lineBytes;
  }

  if (outputLinesArr.length >= maxLines && outputBytesCount <= maxBytes) {
    truncatedBy = "lines";
  }

  const outputContent = outputLinesArr.join("\n");
  const finalOutputBytes = Buffer.byteLength(outputContent, "utf-8");
  return {
    content: outputContent,
    truncated: true,
    truncatedBy,
    totalLines,
    totalBytes,
    outputLines: outputLinesArr.length,
    outputBytes: finalOutputBytes,
    maxLines,
    maxBytes,
    lastLinePartial,
    firstLineExceedsLimit: false,
  };
}

const TAIL_READ_WINDOW_BYTES = 1024 * 1024;

function getOwnedFileIdentity(fd: unknown, filePath: string): OwnedFileIdentity | null {
  if (typeof fd === "number") {
    try {
      const st = fstatSync(fd);
      if (st.isFile()) {
        return { dev: st.dev, ino: st.ino };
      }
    } catch {
      // Synthetic fd from custom mock stream; fall back to lstatSync when file already exists.
    }
  }
  try {
    const st = lstatSync(filePath);
    if (st.isFile()) {
      return { dev: st.dev, ino: st.ino };
    }
  } catch {
    // File not yet materialized on disk (e.g. mock stream writing in final()).
  }
  return null;
}

async function unlinkIfOwned(
  filePath: string,
  expectedIdentity: OwnedFileIdentity | null,
): Promise<void> {
  if (expectedIdentity !== null) {
    let current;
    try {
      current = await lstat(filePath);
    } catch {
      return;
    }
    if (
      !current.isFile() ||
      current.dev !== expectedIdentity.dev ||
      current.ino !== expectedIdentity.ino
    ) {
      return;
    }
  }
  await rm(filePath, { force: true });
}

export class FullOutputBuffer {
  private readonly logPath: string;
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private readonly maxRollingBytes: number;
  private onBackpressure?: (paused: boolean) => void;
  private onFileError?: (error: string) => void;
  private onFileOpened?: (path: string, identity: OwnedFileIdentity | null) => void;
  private readonly createStream: WriteStreamFactory;

  private decoder = new TextDecoder();
  private rawChunks: Buffer[] = [];
  private tailText = "";
  private tailBytes = 0;
  private tailStartsAtLineBoundary = true;
  private totalRawBytes = 0;
  private totalDecodedBytes = 0;
  private completedLines = 0;
  private totalLines = 0;
  private currentLineBytes = 0;
  private hasOpenLine = false;
  private finished = false;

  private fileState: PersistedFileState = { kind: "none", owned: false };
  private ownedIdentity: OwnedFileIdentity | null = null;
  private writer: WriteStream | null = null;
  private writerOpened = false;
  private writerFailed = false;
  private writerClosePromise: Promise<void> | null = null;
  private backpressurePaused = false;
  private drainListenerAttached = false;
  private writeSeq = 0;
  private completedWriteSeq = 0;
  private writeBarrierWaiters: Array<{ targetSeq: number; finish: () => void }> = [];
  private inFlightPersistPromise: Promise<PersistedFileState> | null = null;

  constructor(options: FullOutputBufferOptions) {
    this.logPath = options.logPath;
    this.maxLines = options.maxLines ?? DEFAULT_SYNC_MAX_LINES;
    this.maxBytes = options.maxBytes ?? DEFAULT_SYNC_MAX_BYTES;
    this.maxRollingBytes = Math.max(this.maxBytes * 2, 1);
    this.onBackpressure = options.onBackpressure;
    this.onFileError = options.onFileError;
    this.onFileOpened = options.onFileOpened;
    this.createStream = options.createWriteStream ?? ((p, opts) => createWriteStream(p, opts));
  }

  append(chunk: Buffer): void {
    if (this.finished) return;
    if (chunk.length === 0) return;

    this.totalRawBytes += chunk.length;
    this.appendDecodedText(this.decoder.decode(chunk, { stream: true }));

    if (this.writer) {
      this.writeChunkToStream(chunk);
      return;
    }

    if (this.writerFailed) {
      return;
    }

    // Push first so that if this chunk crosses the threshold, openWriterAndFlushRawChunks()
    // writes every byte from byte 0 through this chunk in exact arrival order, exactly once.
    this.rawChunks.push(chunk);
    if (this.shouldUseTempFile()) {
      this.openWriterAndFlushRawChunks();
    }
  }

  persistNow(): Promise<PersistedFileState> {
    if (this.inFlightPersistPromise) {
      return this.inFlightPersistPromise;
    }

    if (this.writerFailed) {
      return Promise.resolve(this.getFileState());
    }

    if (!this.writer) {
      this.openWriterAndFlushRawChunks();
    }

    const promise = this.waitUntilCurrentWritesCommitted().finally(() => {
      if (this.inFlightPersistPromise === promise) {
        this.inFlightPersistPromise = null;
      }
    });
    this.inFlightPersistPromise = promise;
    return promise;
  }

  getTailSnapshot(maxLines = this.maxLines, maxBytes = this.maxBytes): TailSnapshot {
    const tailTruncation = truncateTail(this.getRetainedText(), { maxLines, maxBytes });
    const truncated = this.totalLines > maxLines || this.totalDecodedBytes > maxBytes;
    const truncatedBy = truncated
      ? (tailTruncation.truncatedBy ?? (this.totalDecodedBytes > maxBytes ? "bytes" : "lines"))
      : null;
    return {
      ...tailTruncation,
      truncated,
      truncatedBy,
      totalLines: this.totalLines,
      totalBytes: this.totalDecodedBytes,
      maxLines,
      maxBytes,
    };
  }

  getLastLineBytes(): number {
    return this.currentLineBytes;
  }

  getFileState(): PersistedFileState {
    return { ...this.fileState };
  }

  async readTailLinesWithInfo(lines: number): Promise<TailLinesResult> {
    const safeLines = Number.isFinite(lines) ? lines : 100;
    const clampedLines = Math.max(1, Math.min(500, Math.floor(safeLines)));

    if (this.fileState.kind === "saved" && this.fileState.path) {
      try {
        const file = await open(this.fileState.path, "r");
        try {
          const size = (await file.stat()).size;
          if (size <= TAIL_READ_WINDOW_BYTES) {
            const raw = await file.readFile();
            const text = new TextDecoder().decode(raw);
            const allLines = splitLinesForCounting(text);
            const selected = allLines.slice(-clampedLines);
            return {
              content: selected.join("\n"),
              truncatedByBytes: false,
              partialFirstLine: false,
              totalFileBytes: size,
              windowBytes: TAIL_READ_WINDOW_BYTES,
              returnedLines: selected.length,
            };
          }

          // Read 1 extra preceding byte so we know whether the window starts cleanly on a newline.
          const readOffset = size - TAIL_READ_WINDOW_BYTES - 1;
          const readLen = TAIL_READ_WINDOW_BYTES + 1;
          const raw = Buffer.alloc(readLen);
          await file.read(raw, 0, readLen, readOffset);
          const precededByNewline = raw[0] === 0x0a;
          let payload = raw.subarray(1);
          let start = 0;
          while (start < payload.length && (payload[start]! & 0xc0) === 0x80) {
            start += 1;
          }
          payload = payload.subarray(start);
          const startsAtLineBoundary = precededByNewline && start === 0;

          const text = new TextDecoder().decode(payload);
          const allLines = splitLinesForCounting(text);
          const selected = allLines.slice(-clampedLines);
          const windowHitFirstSelectedLine = allLines.length <= clampedLines;
          const partialFirstLine = windowHitFirstSelectedLine && !startsAtLineBoundary;
          const truncatedByBytes =
            partialFirstLine || (windowHitFirstSelectedLine && selected.length < clampedLines);

          return {
            content: selected.join("\n"),
            truncatedByBytes,
            partialFirstLine,
            totalFileBytes: size,
            windowBytes: TAIL_READ_WINDOW_BYTES,
            returnedLines: selected.length,
          };
        } finally {
          await file.close();
        }
      } catch {
        // Fallback to in-memory retained tail if disk read fails mid-flight.
      }
    }

    const fallbackText =
      this.fileState.kind === "none"
        ? new TextDecoder().decode(Buffer.concat(this.rawChunks))
        : this.getRetainedText();
    const allLines = splitLinesForCounting(fallbackText);
    const selected = allLines.slice(-clampedLines);
    return {
      content: selected.join("\n"),
      truncatedByBytes: false,
      partialFirstLine: false,
      returnedLines: selected.length,
    };
  }

  async readTailLines(lines: number): Promise<string> {
    const res = await this.readTailLinesWithInfo(lines);
    if (!res.truncatedByBytes) {
      return res.content;
    }
    const windowLabel = formatSize(res.windowBytes ?? TAIL_READ_WINDOW_BYTES);
    const totalLabel =
      res.totalFileBytes !== undefined ? ` of ${formatSize(res.totalFileBytes)} file` : "";
    const partialNote = res.partialFirstLine ? ", first line is partial" : "";
    const notice = `[Truncated: tail read hit ${windowLabel} byte window${totalLabel} (showing ${res.returnedLines} line(s)${partialNote}). Use read(logPath) to inspect earlier content.]`;
    return res.content.length > 0 ? `${notice}\n${res.content}` : notice;
  }

  async close(forcePersist = false): Promise<PersistedFileState> {
    try {
      if (!this.finished) {
        this.finished = true;
        this.appendDecodedText(this.decoder.decode());
      }

      if ((forcePersist || this.shouldUseTempFile()) && !this.writer && !this.writerFailed) {
        this.openWriterAndFlushRawChunks();
      }

      if (this.writer) {
        const stream = this.writer;
        const closePromise = this.writerClosePromise;
        try {
          if (!stream.writableEnded && !stream.destroyed) {
            stream.end();
          }
        } catch {
          // Error handler updates fileState.
        }
        if (closePromise) {
          await closePromise;
        }
        this.writer = null;
      }

      return this.getFileState();
    } finally {
      this.writerClosePromise = null;
      this.onBackpressure = undefined;
      this.onFileError = undefined;
      this.onFileOpened = undefined;
    }
  }

  async readStructuredOutput(
    maxBytes = STRUCTURED_OUTPUT_MAX_BYTES,
  ): Promise<{ content: string; truncated: boolean }> {
    if (this.fileState.kind === "none") {
      const full = new TextDecoder().decode(Buffer.concat(this.rawChunks));
      const fullBytes = Buffer.byteLength(full, "utf-8");
      if (fullBytes <= maxBytes) {
        return { content: full, truncated: false };
      }
      return this.sliceHeadTailBytes(Buffer.from(full, "utf-8"), maxBytes);
    }

    if (this.fileState.kind === "failed" || !this.fileState.path) {
      return this.readRetainedOutput(maxBytes);
    }

    try {
      const file = await open(this.fileState.path, "r");
      try {
        const size = (await file.stat()).size;
        if (size <= maxBytes) {
          return { content: new TextDecoder().decode(await file.readFile()), truncated: false };
        }
        const headBytes = Math.floor(maxBytes / 2);
        const tailBytes = maxBytes - headBytes;
        const head = Buffer.alloc(headBytes);
        const tail = Buffer.alloc(tailBytes);
        await file.read(head, 0, headBytes, 0);
        await file.read(tail, 0, tailBytes, size - tailBytes);
        const headText = new TextDecoder().decode(head, { stream: true });
        let tailStart = 0;
        while (tailStart < tail.length && (tail[tailStart]! & 0xc0) === 0x80) {
          tailStart += 1;
        }
        const tailText = new TextDecoder().decode(tail.subarray(tailStart));
        const omitted = size - headBytes - tailBytes;
        return {
          content: `${headText}\n\n[... ${omitted} bytes omitted ...]\n\n${tailText}`,
          truncated: true,
        };
      } finally {
        await file.close();
      }
    } catch {
      return this.readRetainedOutput(maxBytes);
    }
  }

  private sliceHeadTailBytes(
    buf: Buffer,
    maxBytes: number,
  ): { content: string; truncated: boolean } {
    const headBytes = Math.floor(maxBytes / 2);
    const tailBytes = maxBytes - headBytes;
    const head = buf.subarray(0, headBytes);
    const tail = buf.subarray(buf.length - tailBytes);
    const headText = new TextDecoder().decode(head, { stream: true });
    let tailStart = 0;
    while (tailStart < tail.length && (tail[tailStart]! & 0xc0) === 0x80) {
      tailStart += 1;
    }
    const tailText = new TextDecoder().decode(tail.subarray(tailStart));
    const omitted = buf.length - headBytes - tailBytes;
    return {
      content: `${headText}\n\n[... ${omitted} bytes omitted ...]\n\n${tailText}`,
      truncated: true,
    };
  }

  private shouldUseTempFile(): boolean {
    return (
      this.totalRawBytes > this.maxBytes ||
      this.totalDecodedBytes > this.maxBytes ||
      this.totalLines > this.maxLines
    );
  }

  private openWriterAndFlushRawChunks(): void {
    if (this.writer || this.writerFailed) return;

    let stream: WriteStream;
    try {
      stream = this.createStream(this.logPath, { mode: 0o600, flags: "wx" });
    } catch (err) {
      this.handleWriterFailure(err);
      return;
    }

    this.writer = stream;
    this.writerClosePromise = new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      stream.once("close", done);
      stream.once("error", done);
    });

    stream.once("open", (fd: unknown) => {
      if (this.writerFailed) return;
      this.writerOpened = true;
      this.ownedIdentity = getOwnedFileIdentity(fd, this.logPath);
      this.fileState = { kind: "saved", path: this.logPath, owned: true };
      this.onFileOpened?.(this.logPath, this.ownedIdentity);
    });

    stream.on("error", (err) => {
      this.handleWriterFailure(err, stream);
    });

    const pendingChunks = this.rawChunks;
    this.rawChunks = [];
    for (const chunk of pendingChunks) {
      this.writeChunkToStream(chunk);
    }
  }

  private handleWriterFailure(err: unknown, stream?: WriteStream): void {
    if (this.writerFailed) return;
    const message = err instanceof Error ? err.message : String(err);
    const wasOwned = this.writerOpened;

    this.writerFailed = true;
    this.writer = null;
    this.rawChunks = [];
    this.fileState = { kind: "failed", error: message, owned: false };

    if (this.backpressurePaused) {
      this.backpressurePaused = false;
      this.drainListenerAttached = false;
      this.onBackpressure?.(false);
    }

    if (wasOwned) {
      // Only remove the exact file we opened (verified by dev/ino); never touch pre-existing or replaced files.
      void unlinkIfOwned(this.logPath, this.ownedIdentity).catch(() => {});
    }

    this.flushAllBarrierWaiters();
    this.onFileError?.(message);

    if (stream && !stream.destroyed) {
      try {
        stream.destroy();
      } catch {
        // Ignore secondary destroy errors.
      }
    }
  }

  private writeChunkToStream(chunk: Buffer): void {
    const stream = this.writer;
    if (!stream || this.writerFailed) return;

    const seq = ++this.writeSeq;
    let ok = true;
    try {
      ok = stream.write(chunk, () => {
        if (seq > this.completedWriteSeq) {
          this.completedWriteSeq = seq;
        }
        this.flushSatisfiedBarrierWaiters();
      });
    } catch (err) {
      this.handleWriterFailure(err, stream);
      return;
    }

    if (!ok && !this.backpressurePaused) {
      this.backpressurePaused = true;
      this.onBackpressure?.(true);
      if (!this.drainListenerAttached) {
        this.drainListenerAttached = true;
        stream.once("drain", () => {
          this.drainListenerAttached = false;
          if (this.backpressurePaused) {
            this.backpressurePaused = false;
            this.onBackpressure?.(false);
          }
        });
      }
    }
  }

  private flushSatisfiedBarrierWaiters(): void {
    if (this.writeBarrierWaiters.length === 0) return;
    const remaining: Array<{ targetSeq: number; finish: () => void }> = [];
    const ready: Array<() => void> = [];
    for (const waiter of this.writeBarrierWaiters) {
      if (this.completedWriteSeq >= waiter.targetSeq) {
        ready.push(waiter.finish);
      } else {
        remaining.push(waiter);
      }
    }
    this.writeBarrierWaiters = remaining;
    for (const finish of ready) {
      finish();
    }
  }

  private flushAllBarrierWaiters(): void {
    if (this.writeBarrierWaiters.length === 0) return;
    const waiters = this.writeBarrierWaiters;
    this.writeBarrierWaiters = [];
    for (const waiter of waiters) {
      waiter.finish();
    }
  }

  private waitUntilCurrentWritesCommitted(): Promise<PersistedFileState> {
    const stream = this.writer;
    if (!stream || this.writerFailed) {
      return Promise.resolve(this.getFileState());
    }

    // Snapshot monotonic write sequence at call time so newer chunks arriving after this barrier
    // cannot starve persistNow() on a slow disk.
    const targetSeq = this.writeSeq;

    return new Promise<PersistedFileState>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        stream.removeListener("error", onErr);
        stream.removeListener("close", finish);
        stream.removeListener("open", onOpen);
        resolve(this.getFileState());
      };

      const onErr = () => finish();

      const waitWrites = () => {
        if (settled || this.writerFailed || stream.destroyed || stream.writableFinished) {
          finish();
          return;
        }
        if (this.completedWriteSeq >= targetSeq) {
          finish();
          return;
        }
        this.writeBarrierWaiters.push({ targetSeq, finish });
      };

      const onOpen = () => waitWrites();

      stream.once("error", onErr);
      stream.once("close", finish);

      if (this.writerOpened) {
        waitWrites();
      } else {
        stream.once("open", onOpen);
      }
    });
  }

  private appendDecodedText(text: string): void {
    if (text.length === 0) return;
    const bytes = Buffer.byteLength(text, "utf-8");
    this.totalDecodedBytes += bytes;
    this.tailText += text;
    this.tailBytes += bytes;

    if (this.tailBytes > this.maxRollingBytes * 2) {
      this.trimTail();
    }

    let newlines = 0;
    let lastNewline = -1;
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
      newlines += 1;
      lastNewline = i;
    }

    if (newlines === 0) {
      this.currentLineBytes += bytes;
      this.hasOpenLine = true;
    } else {
      this.completedLines += newlines;
      const tail = text.slice(lastNewline + 1);
      this.currentLineBytes = Buffer.byteLength(tail, "utf-8");
      this.hasOpenLine = tail.length > 0;
    }
    this.totalLines = this.completedLines + (this.hasOpenLine ? 1 : 0);
  }

  private trimTail(): void {
    const buffer = Buffer.from(this.tailText, "utf-8");
    if (buffer.length <= this.maxRollingBytes) {
      this.tailBytes = buffer.length;
      return;
    }
    let start = buffer.length - this.maxRollingBytes;
    while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) {
      start += 1;
    }
    this.tailStartsAtLineBoundary =
      start === 0 ? this.tailStartsAtLineBoundary : buffer[start - 1] === 0x0a;
    this.tailText = buffer.subarray(start).toString("utf-8");
    this.tailBytes = Buffer.byteLength(this.tailText, "utf-8");
  }

  private getSnapshotText(): string {
    if (this.tailStartsAtLineBoundary) {
      return this.tailText;
    }
    const firstNewline = this.tailText.indexOf("\n");
    return firstNewline === -1 ? this.tailText : this.tailText.slice(firstNewline + 1);
  }

  private getRetainedText(): string {
    const clippedText = this.getSnapshotText();
    return clippedText.trim().length === 0 ? this.tailText : clippedText;
  }

  private readRetainedOutput(maxBytes: number): { content: string; truncated: boolean } {
    let bytes = Buffer.from(this.getRetainedText(), "utf-8");
    if (bytes.length > maxBytes) {
      let start = bytes.length - maxBytes;
      while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) {
        start += 1;
      }
      bytes = bytes.subarray(start);
    }
    const tail = bytes.toString("utf-8");
    const omitted = Math.max(0, this.totalDecodedBytes - bytes.length);
    if (omitted === 0) {
      return { content: tail, truncated: false };
    }
    return { content: `[... ${omitted} bytes omitted ...]\n\n${tail}`, truncated: true };
  }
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

      const persisted = await buffer.persistNow();

      if (aborted || req.signal?.aborted) {
        aborted = true;
        const cancelWork = runFinalization("cancelled", {
          killPgrp: true,
          killGraceMs: this.killGraceMs,
          suppressNotification: true,
        });
        publishGateResolve?.();
        publishGateResolve = null;
        await cancelWork;
        return {
          kind: "aborted",
          snapshot: buffer.getTailSnapshot(),
          lastLineBytes: buffer.getLastLineBytes(),
          fileState: buffer.getFileState(),
        };
      }

      if (spawnError) {
        publishGateResolve?.();
        publishGateResolve = null;
        throw spawnError;
      }

      const published = publishBackgroundedTask(persisted);
      publishGateResolve?.();
      publishGateResolve = null;
      return published;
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
