import {
  createWriteStream,
  fstatSync,
  lstatSync,
  type WriteStream,
} from "node:fs";
import { lstat, open, rm } from "node:fs/promises";

export const DEFAULT_SYNC_MAX_LINES = 2000;
export const DEFAULT_SYNC_MAX_BYTES = 50 * 1024;
export const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;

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

export function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes}B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)}KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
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

export async function unlinkIfOwned(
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
