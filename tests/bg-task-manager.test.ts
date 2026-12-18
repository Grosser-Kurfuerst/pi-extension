import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  close as fsClose,
  createWriteStream,
  existsSync,
  open as fsOpen,
  readFileSync,
  write as fsWrite,
  type WriteStream,
} from "node:fs";
import { chmod, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { describe, it } from "node:test";
import {
  BgTaskManager,
  type BgTaskCompletionEvent,
} from "../extensions/lib/bg-task-manager.ts";
import {
  FullOutputBuffer,
  STRUCTURED_OUTPUT_MAX_BYTES,
} from "../extensions/lib/bash-output-buffer.ts";
import type { BgTaskSummary } from "../extensions/lib/runtime-state.ts";

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
  if (process.platform === "linux") {
    try {
      const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = statText.lastIndexOf(")");
      const procState = closeParen !== -1 ? statText.slice(closeParen + 2).trim()[0] : undefined;
      if (procState === "Z" || procState === "X") {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function waitForFileContent(filePath: string, timeoutMs = 3000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = (await readFile(filePath, "utf8")).trim();
      if (text.length > 0) return text;
    } catch {
      // Waiting for child process to write pid file.
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function waitForPidDead(pid: number, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(isPidAlive(pid), false, `Expected pid ${pid} to be dead`);
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

describe("FullOutputBuffer lossless persistence, backpressure, ownership, and late errors", () => {
  it("persists byte-exact UTF-8 output (Path A sync >50KiB and >1MiB structured truncation) with 0o600 mode", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-fob-patha-"));
    try {
      const logPath = path.join(tmp, "patha.log");
      const opened: string[] = [];
      const buf = new FullOutputBuffer({
        logPath,
        onFileOpened: (p) => opened.push(p),
      });

      // Build deterministic >64 KiB stream with HEAD_MARKER and multi-byte Chinese characters.
      const lines = ["HEAD_MARKER_PATH_A_START"];
      for (let i = 0; i < 900; i += 1) {
        lines.push(`line-${String(i).padStart(4, "0")}-中文日志验证-${"x".repeat(55)}`);
      }
      const expected = Buffer.from(`${lines.join("\n")}\n`, "utf8");
      assert.ok(expected.length > 60 * 1024);

      // Feed in odd-sized slices (137 bytes) so multi-byte UTF-8 sequences split across chunks,
      // and one chunk crosses the 50 KiB threshold cleanly.
      for (let offset = 0; offset < expected.length; offset += 137) {
        buf.append(expected.subarray(offset, offset + 137));
      }

      const fileState = await buf.close(false);
      assert.equal(fileState.kind, "saved");
      assert.equal(fileState.owned, true);
      assert.equal(fileState.path, logPath);
      assert.deepEqual(opened, [logPath]);

      const st = await stat(logPath);
      assert.equal(st.mode & 0o777, 0o600);

      const diskBytes = await readFile(logPath);
      assert.equal(diskBytes.length, expected.length);
      assert.equal(sha256(diskBytes), sha256(expected));

      const tail = buf.getTailSnapshot();
      assert.equal(tail.truncated, true);
      assert.ok(tail.content.includes("line-0899-中文日志验证-"));

      // At ~64 KiB (< 1 MiB), structuredOutput must NOT be truncated!
      const structuredSmall = await buf.readStructuredOutput(STRUCTURED_OUTPUT_MAX_BYTES);
      assert.equal(structuredSmall.truncated, false);
      assert.equal(structuredSmall.content, expected.toString("utf8"));

      // With a smaller maxBytes (e.g. 8 KiB) simulating > 1 MiB, head+tail truncation must trigger!
      const structuredCapped = await buf.readStructuredOutput(8 * 1024);
      assert.equal(structuredCapped.truncated, true);
      assert.ok(structuredCapped.content.startsWith("HEAD_MARKER_PATH_A_START"));
      assert.ok(structuredCapped.content.includes("bytes omitted"));
      assert.ok(structuredCapped.content.includes("line-0899-中文日志验证-"));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("applies backpressure pause/resume on slow disk without losing a single byte", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-fob-bp-"));
    try {
      const logPath = path.join(tmp, "slow.log");
      const writtenChunks: Buffer[] = [];
      const bpEvents: boolean[] = [];

      const slowFactory = () => {
        const stream = new Writable({
          highWaterMark: 1024,
          write(chunk: Buffer, _enc, cb) {
            writtenChunks.push(Buffer.from(chunk));
            setTimeout(() => cb(), 5);
          },
        });
        // Emit 'open' asynchronously like fs.WriteStream
        setImmediate(() => stream.emit("open", 99));
        return stream as unknown as WriteStream;
      };

      const buf = new FullOutputBuffer({
        logPath,
        maxBytes: 2048,
        createWriteStream: slowFactory,
        onBackpressure: (paused) => bpEvents.push(paused),
      });

      const payload = Buffer.from(
        Array.from({ length: 120 }, (_, i) => `bp-row-${i}-${"中".repeat(20)}\n`).join(""),
        "utf8",
      );
      const mid = Math.floor(payload.length / 2);
      for (let off = 0; off < mid; off += 512) {
        buf.append(payload.subarray(off, Math.min(mid, off + 512)));
      }
      assert.ok(bpEvents.includes(true), `Expected backpressure pause, got ${JSON.stringify(bpEvents)}`);
      // Wait for slow stream to drain while still open (simulating paused child stdout resuming on drain).
      await waitForCondition(() => bpEvents.includes(false));

      for (let off = mid; off < payload.length; off += 512) {
        buf.append(payload.subarray(off, Math.min(payload.length, off + 512)));
      }

      const state = await buf.close(true);
      assert.equal(state.kind, "saved");
      assert.ok(bpEvents.includes(true), `Expected backpressure pause, got ${JSON.stringify(bpEvents)}`);
      assert.ok(bpEvents.includes(false), `Expected backpressure resume, got ${JSON.stringify(bpEvents)}`);

      const combined = Buffer.concat(writtenChunks);
      assert.equal(combined.length, payload.length);
      assert.equal(sha256(combined), sha256(payload));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("resolves persistNow() at its call-time write barrier without being starved by newer slow writes", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-fob-barrier-"));
    try {
      const callbacks: Array<() => void> = [];
      const manualFactory = () => {
        const stream = new Writable({
          write(_chunk, _enc, cb) {
            callbacks.push(() => cb());
          },
        });
        setImmediate(() => stream.emit("open", 101));
        return stream as unknown as WriteStream;
      };

      const buf = new FullOutputBuffer({
        logPath: path.join(tmp, "barrier.log"),
        createWriteStream: manualFactory,
      });

      buf.append(Buffer.from("chunk-1\n", "utf8"));
      const persistPromise = buf.persistNow();
      // Append newer chunks AFTER persistNow() was called (simulating continuous trickle on a slow disk).
      await waitForCondition(() => callbacks.length >= 1);
      buf.append(Buffer.from("chunk-2-after-barrier\n", "utf8"));

      let resolved = false;
      void persistPromise.then(() => {
        resolved = true;
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(resolved, false, "persistNow must wait for chunk-1 write callback");

      // Complete ONLY chunk-1 (chunk-2 remains pending!). persistNow() must resolve immediately!
      callbacks.shift()!();
      const state = await persistPromise;
      assert.equal(state.kind, "saved");
      assert.equal(resolved, true);

      // Flush chunk-2 and close cleanly.
      await waitForCondition(() => callbacks.length >= 1);
      callbacks.shift()!();
      await buf.close(true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("enforces wx exclusive ownership (never deletes pre-existing file) and handles late ENOSPC errors", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-fob-wx-"));
    try {
      // 1) Pre-existing file triggers wx EEXIST: must NOT be marked owned or deleted
      const existingPath = path.join(tmp, "someone-else.log");
      await writeFile(existingPath, "DO_NOT_DELETE_ME", "utf8");

      const opened: string[] = [];
      const errors: string[] = [];
      const wxBuf = new FullOutputBuffer({
        logPath: existingPath,
        onFileOpened: (p) => opened.push(p),
        onFileError: (e) => errors.push(e),
      });
      wxBuf.append(Buffer.from("hello\n", "utf8"));
      const wxState = await wxBuf.persistNow();
      assert.equal(wxState.kind, "failed");
      assert.equal(wxState.owned, false);
      assert.deepEqual(opened, []);
      assert.ok(errors.length >= 1);
      assert.equal(await readFile(existingPath, "utf8"), "DO_NOT_DELETE_ME");

      // 2) Late ENOSPC error after file opened transitions to failed and reports fileError
      const latePath = path.join(tmp, "late-enospc.log");
      let writeIndex = 0;
      const lateErrors: string[] = [];
      const enospcFactory = () => {
        const stream = new Writable({
          write(_chunk, _enc, cb) {
            writeIndex += 1;
            if (writeIndex === 1) {
              cb();
              return;
            }
            const err = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
            cb(err);
          },
        });
        setImmediate(() => stream.emit("open", 100));
        return stream as unknown as WriteStream;
      };

      const lateBuf = new FullOutputBuffer({
        logPath: latePath,
        createWriteStream: enospcFactory,
        onFileError: (e) => lateErrors.push(e),
      });
      lateBuf.append(Buffer.from("initial ok\n", "utf8"));
      const beforeErr = await lateBuf.persistNow();
      assert.equal(beforeErr.kind, "saved");
      assert.equal(beforeErr.owned, true);

      // Next chunk triggers delayed ENOSPC
      lateBuf.append(Buffer.from("second fails\n", "utf8"));
      await waitForCondition(() => lateErrors.length > 0);
      const afterErr = await lateBuf.close(true);
      assert.equal(afterErr.kind, "failed");
      assert.match(afterErr.error ?? "", /ENOSPC/);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("BgTaskManager state machine, races, precedence, and process-group reaping", () => {
  it("Path B: persists <5KiB HEAD_MARKER on yield handoff, then streams >60KiB with exact SHA-256 match", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-bg-pathb-"));
    const stateBgTasks = new Map<string, BgTaskSummary>();
    const completions: BgTaskCompletionEvent[] = [];
    const manager = new BgTaskManager({
      stateBgTasks,
      logDir: tmp,
      defaultYieldSeconds: 0.35,
      onBackgroundComplete: (ev) => completions.push(ev),
    });

    try {
      const script = path.join(tmp, "pathb.mjs");
      const expectedFile = path.join(tmp, "expected.bin");
      await writeFile(
        script,
        `import { writeFileSync } from "node:fs";
const head = Buffer.from("HEAD_MARKER_PATH_B_001\\n前导中文内容\\n", "utf8");
process.stdout.write(head);
const chunks = [head];
setTimeout(() => {
  for (let i = 0; i < 1000; i++) {
    const line = Buffer.from("bg-line-" + String(i).padStart(4, "0") + "-中文-" + "z".repeat(55) + "\\n", "utf8");
    chunks.push(line);
    process.stdout.write(line);
  }
  writeFileSync(${JSON.stringify(expectedFile)}, Buffer.concat(chunks));
}, 700);
`,
        "utf8",
      );

      const res = await manager.runBash({
        command: `node ${JSON.stringify(script)}`,
        cwd: tmp,
        env: process.env,
        allowBackground: true,
        meta: { branchEpoch: 1 },
      });

      assert.equal(res.kind, "backgrounded");
      assert.ok(res.task.logPath.length > 0);
      assert.ok(stateBgTasks.has(res.task.id));

      // Immediately upon backgrounded return, HEAD_MARKER must already be flushed on disk!
      const immediateDisk = await readFile(res.task.logPath, "utf8");
      assert.ok(immediateDisk.includes("HEAD_MARKER_PATH_B_001"), immediateDisk);

      await waitForCondition(() => completions.length === 1);
      const ev = completions[0]!;
      assert.equal(ev.task.status, "completed");
      assert.equal(ev.task.exitCode, 0);

      const expectedBytes = await readFile(expectedFile);
      const actualBytes = await readFile(ev.task.logPath);
      assert.ok(actualBytes.length > 60 * 1024);
      assert.equal(actualBytes.length, expectedBytes.length);
      assert.equal(sha256(actualBytes), sha256(expectedBytes));
    } finally {
      await manager.shutdown();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("handles fast-exit during slow persistNow() without overwriting terminal status back to running, and preserves parameter precedence", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-bg-race-"));
    const stateBgTasks = new Map<string, BgTaskSummary>();
    const eventOrder: string[] = [];

    // Slow stream factory: delays open/write by 80ms so fast commands exit during persistNow().
    const slowStreamFactory = (filePath: string) => {
      const chunks: Buffer[] = [];
      const stream = new Writable({
        write(chunk: Buffer, _enc, cb) {
          chunks.push(Buffer.from(chunk));
          setTimeout(() => cb(), 40);
        },
        final(cb) {
          void writeFile(filePath, Buffer.concat(chunks), { mode: 0o600 }).then(
            () => cb(),
            (err) => cb(err),
          );
        },
      });
      setTimeout(() => stream.emit("open", 77), 50);
      return stream as unknown as WriteStream;
    };

    const manager = new BgTaskManager({
      stateBgTasks,
      logDir: tmp,
      defaultYieldSeconds: 0.4,
      killGraceMs: 150,
      createWriteStream: slowStreamFactory,
      onTaskPublished: (task) => {
        eventOrder.push(`published:${task.id}:${task.status}:${stateBgTasks.has(task.id)}`);
      },
      onBackgroundComplete: (ev) => {
        eventOrder.push(`completed:${ev.task.id}:${ev.task.status}:${stateBgTasks.has(ev.task.id)}`);
      },
    });

    try {
      // 1) Explicit background: true with immediate exit during slow persistNow()
      const explicitRes = await manager.runBash({
        command: "printf 'fast-bg-done\\n'",
        cwd: tmp,
        env: process.env,
        allowBackground: true,
        background: true,
        meta: { branchEpoch: 1 },
      });
      assert.equal(explicitRes.kind, "backgrounded");
      await waitForCondition(() => eventOrder.some((e) => e.startsWith(`completed:${explicitRes.task.id}:`)));

      // Status must be completed (never reverted to running), and published MUST precede completed!
      assert.equal(stateBgTasks.get(explicitRes.task.id)?.status, "completed");
      const pubIdx = eventOrder.findIndex((e) => e.startsWith(`published:${explicitRes.task.id}:`));
      const compIdx = eventOrder.findIndex((e) => e.startsWith(`completed:${explicitRes.task.id}:`));
      assert.ok(pubIdx !== -1 && compIdx !== -1 && pubIdx < compIdx, JSON.stringify(eventOrder));

      // 2) Explicit background: true + timeout <= yieldSeconds still runs in background and times out at short timeout
      const shortTimeoutCompletions = eventOrder.length;
      const bgShortTimeout = await manager.runBash({
        command: "sleep 10",
        cwd: tmp,
        env: process.env,
        allowBackground: true,
        background: true,
        timeoutSeconds: 0.2,
        yieldSeconds: 1,
        meta: { branchEpoch: 1 },
      });
      assert.equal(bgShortTimeout.kind, "backgrounded");
      await waitForCondition(() => eventOrder.length > shortTimeoutCompletions + 1);
      assert.equal(stateBgTasks.get(bgShortTimeout.task.id)?.status, "timed_out");

      // 3) Auto-yield (!background) + timeout <= yieldSeconds disables auto-yield and times out synchronously
      const syncTimeout = await manager.runBash({
        command: "sleep 10",
        cwd: tmp,
        env: process.env,
        allowBackground: true,
        timeoutSeconds: 0.2,
        yieldSeconds: 1,
        meta: { branchEpoch: 1 },
      });
      assert.equal(syncTimeout.kind, "timed_out");
    } finally {
      await manager.shutdown();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("propagates wx conflict without deleting foreign file and switches published task to fileError on late ENOSPC", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-bg-fileerr-"));
    const foreignPath = path.join(tmp, "foreign.log");
    await writeFile(foreignPath, "FOREIGN_OWNER_DATA", "utf8");

    const stateBgTasks = new Map<string, BgTaskSummary>();
    const wxManager = new BgTaskManager({
      stateBgTasks,
      logDir: tmp,
      logPathFactory: () => foreignPath,
    });
    try {
      const res = await wxManager.runBash({
        command: "sleep 0.15; echo done",
        cwd: tmp,
        env: process.env,
        allowBackground: true,
        background: true,
        meta: { branchEpoch: 1 },
      });
      assert.equal(res.kind, "backgrounded");
      assert.equal(res.task.logPath, "");
      assert.ok(res.task.fileError && res.task.fileError.length > 0);
      await wxManager.shutdown();
      // Foreign file MUST NOT be deleted by shutdown()!
      assert.equal(await readFile(foreignPath, "utf8"), "FOREIGN_OWNER_DATA");
    } finally {
      await wxManager.shutdown();
    }

    // Late ENOSPC after background publish: task record & completion event must clear logPath and set fileError
    let writeCount = 0;
    const lateCompletions: BgTaskCompletionEvent[] = [];
    const lateState = new Map<string, BgTaskSummary>();
    const lateManager = new BgTaskManager({
      stateBgTasks: lateState,
      logDir: tmp,
      createWriteStream: () => {
        const stream = new Writable({
          write(_chunk, _enc, cb) {
            writeCount += 1;
            if (writeCount === 1) {
              cb();
              return;
            }
            cb(Object.assign(new Error("ENOSPC: disk full"), { code: "ENOSPC" }));
          },
        });
        setImmediate(() => stream.emit("open", 88));
        return stream as unknown as WriteStream;
      },
      onBackgroundComplete: (ev) => lateCompletions.push(ev),
    });

    try {
      const res = await lateManager.runBash({
        command: "printf 'first\\n'; sleep 0.25; printf 'second\\n'",
        cwd: tmp,
        env: process.env,
        allowBackground: true,
        background: true,
        meta: { branchEpoch: 1 },
      });
      assert.equal(res.kind, "backgrounded");
      assert.ok(res.task.logPath.length > 0);
      await waitForCondition(() => lateCompletions.length === 1);
      const ev = lateCompletions[0]!;
      assert.equal(ev.task.logPath, "");
      assert.match(ev.task.fileError ?? "", /ENOSPC/);
      assert.equal(lateState.get(res.task.id)?.logPath, "");
      assert.match(lateState.get(res.task.id)?.fileError ?? "", /ENOSPC/);
    } finally {
      await lateManager.shutdown();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("handles early-exiting shell with quiet vs active descendants, kill idempotency, pgrp SIGKILL escalation, and shutdown cleanup", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-bg-pgrp-"));
    const stateBgTasks = new Map<string, BgTaskSummary>();
    const completions: BgTaskCompletionEvent[] = [];
    const beforeExitListeners = process.listenerCount("exit");

    const manager = new BgTaskManager({
      stateBgTasks,
      logDir: tmp,
      defaultYieldSeconds: 0.2,
      killGraceMs: 150,
      shutdownKillGraceMs: 150,
      exitStdioGraceMs: 100,
      onBackgroundComplete: (ev) => completions.push(ev),
    });

    const extraPidsToClean: number[] = [];
    try {
      // 1) Shell leader exits early while descendant stays silent with open pipe -> 100ms grace releases cleanly
      const quietPidFile = path.join(tmp, "quiet.pid");
      const quietStart = Date.now();
      const quietRes = await manager.runBash({
        command: `sleep 20 & echo $! > ${JSON.stringify(quietPidFile)}; echo SHELL_DONE`,
        cwd: tmp,
        env: process.env,
        allowBackground: false,
        timeoutSeconds: 5,
        meta: { branchEpoch: 1 },
      });
      const quietElapsed = Date.now() - quietStart;
      assert.equal(quietRes.kind, "completed");
      assert.equal(quietRes.exitCode, 0);
      assert.ok(quietRes.snapshot.content.includes("SHELL_DONE"));
      assert.ok(quietElapsed < 2000, `Expected 100ms grace release, took ${quietElapsed}ms`);
      const quietPid = Number.parseInt(await waitForFileContent(quietPidFile), 10);
      extraPidsToClean.push(quietPid);

      // 2) Shell leader exits early while descendant keeps writing every 40ms -> all chunks collected
      const activeRes = await manager.runBash({
        command: `(for i in 1 2 3 4 5; do sleep 0.04; echo "TICK_$i"; done) & echo LEADER_EXIT`,
        cwd: tmp,
        env: process.env,
        allowBackground: false,
        timeoutSeconds: 5,
        meta: { branchEpoch: 1 },
      });
      assert.equal(activeRes.kind, "completed");
      for (let i = 1; i <= 5; i += 1) {
        assert.ok(activeRes.snapshot.content.includes(`TICK_${i}`), activeRes.snapshot.content);
      }

      // 3) Shell leader exits immediately on SIGTERM while same-group descendant ignores SIGTERM with closed stdio:
      // killTask() must still escalate SIGKILL to -pid, kill descendant, stay idempotent, and NOT emit completion wake!
      const survivorPidFile = path.join(tmp, "survivor.pid");
      const bgToKill = await manager.runBash({
        command: `(trap '' TERM; exec sleep 60) </dev/null >/dev/null 2>&1 & echo $! > ${JSON.stringify(survivorPidFile)}; trap 'exit 0' TERM; while true; do sleep 0.05; done`,
        cwd: tmp,
        env: process.env,
        allowBackground: true,
        background: true,
        meta: { branchEpoch: 1 },
      });
      assert.equal(bgToKill.kind, "backgrounded");
      const survivorPid = Number.parseInt(await waitForFileContent(survivorPidFile), 10);

      const kill1 = await manager.killTask(bgToKill.task.id);
      assert.equal(kill1.ok, true);
      assert.equal(kill1.alreadyFinished, false);
      assert.equal(kill1.task?.status, "cancelled");
      await waitForPidDead(survivorPid);

      // Second kill is idempotent
      const kill2 = await manager.killTask(bgToKill.task.id);
      assert.equal(kill2.ok, true);
      assert.equal(kill2.alreadyFinished, true);

      // Killed task must NOT fire completion wake notification
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(completions.some((c) => c.task.id === bgToKill.task.id), false);

      // 4) Start another running background task with descendant and verify shutdown() kills pgrp & deletes owned logs
      const shutPidFile = path.join(tmp, "shut.pid");
      const bgForShutdown = await manager.runBash({
        command: `(trap '' TERM; exec sleep 60) </dev/null >/dev/null 2>&1 & echo $! > ${JSON.stringify(shutPidFile)}; sleep 60`,
        cwd: tmp,
        env: process.env,
        allowBackground: true,
        background: true,
        meta: { branchEpoch: 1 },
      });
      assert.equal(bgForShutdown.kind, "backgrounded");
      const shutPid = Number.parseInt(await waitForFileContent(shutPidFile), 10);
      const logToDelete1 = bgToKill.task.logPath;
      const logToDelete2 = bgForShutdown.task.logPath;
      assert.equal(existsSync(logToDelete1), true);
      assert.equal(existsSync(logToDelete2), true);

      await manager.shutdown();
      await waitForPidDead(shutPid);
      assert.equal(existsSync(logToDelete1), false);
      assert.equal(existsSync(logToDelete2), false);
      assert.equal(process.listenerCount("exit"), beforeExitListeners);
    } finally {
      for (const p of extraPidsToClean) {
        try {
          process.kill(p, "SIGKILL");
        } catch {
          // Already dead.
        }
      }
      await manager.shutdown();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("avoids unhandledRejection on background spawn EACCES, handles kill racing natural finalization, cancels foreground on shutdown, and awaits closing writers in shutdown()", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-bg-edge-"));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      // 1) Explicit background: true with non-executable shellPath -> rejects cleanly with EACCES, ZERO unhandledRejection
      const nonExecShell = path.join(tmp, "not-exec-shell");
      await writeFile(nonExecShell, "#!/bin/sh\necho hi\n", "utf8");
      await chmod(nonExecShell, 0o644);

      const errMgr = new BgTaskManager({ logDir: tmp });
      try {
        await assert.rejects(
          () =>
            errMgr.runBash({
              command: "echo hi",
              cwd: tmp,
              env: process.env,
              shellPath: nonExecShell,
              allowBackground: true,
              background: true,
              meta: { branchEpoch: 1 },
            }),
          /EACCES|EPERM|spawn/i,
        );
        await new Promise((r) => setTimeout(r, 50));
        assert.deepEqual(unhandled, []);
      } finally {
        await errMgr.shutdown();
      }

      // 2) killTask() racing with natural finalization (while slow final() is closing stream) reports alreadyFinished: true
      //    AND shutdown() awaits already-exited task whose slow writer is still closing before deleting its log file!
      let finalStarted = false;
      let finalCompleted = false;
      let delayedLogPath = "";
      const slowFinalFactory = (filePath: string) => {
        delayedLogPath = filePath;
        const chunks: Buffer[] = [];
        const stream = new Writable({
          write(chunk: Buffer, _enc, cb) {
            chunks.push(Buffer.from(chunk));
            cb();
          },
          final(cb) {
            finalStarted = true;
            setTimeout(() => {
              void writeFile(filePath, Buffer.concat(chunks), { mode: 0o600 }).then(
                () => {
                  finalCompleted = true;
                  cb();
                },
                (err) => cb(err),
              );
            }, 90);
          },
        });
        setImmediate(() => stream.emit("open", 102));
        return stream as unknown as WriteStream;
      };

      const raceMgr = new BgTaskManager({
        logDir: tmp,
        createWriteStream: slowFinalFactory,
      });
      try {
        const bgRes = await raceMgr.runBash({
          command: "echo fast-exit",
          cwd: tmp,
          env: process.env,
          allowBackground: true,
          background: true,
          meta: { branchEpoch: 1 },
        });
        assert.equal(bgRes.kind, "backgrounded");
        await waitForCondition(() => finalStarted);
        assert.equal(finalCompleted, false);

        // Task has already entered natural finalization (status still "running" while writer closes) ->
        // killTask() must await natural finalization and report alreadyFinished: true (status === "completed").
        const killRes = await raceMgr.killTask(bgRes.task.id);
        assert.equal(killRes.ok, true);
        assert.equal(killRes.alreadyFinished, true);
        assert.equal(killRes.task?.status, "completed");
      } finally {
        await raceMgr.shutdown();
      }

      // 3) shutdown() waits for already-exited task whose writer is still in delayed final() and deletes the log file!
      finalStarted = false;
      finalCompleted = false;
      delayedLogPath = "";
      const shutWaitMgr = new BgTaskManager({
        logDir: tmp,
        createWriteStream: slowFinalFactory,
      });
      const fastBg = await shutWaitMgr.runBash({
        command: "echo shut-closing-writer",
        cwd: tmp,
        env: process.env,
        allowBackground: true,
        background: true,
        meta: { branchEpoch: 1 },
      });
      assert.equal(fastBg.kind, "backgrounded");
      await waitForCondition(() => finalStarted);
      assert.equal(finalCompleted, false);

      await shutWaitMgr.shutdown();
      assert.equal(finalCompleted, true, "shutdown() must wait for delayed writer final() to finish");
      assert.ok(delayedLogPath.length > 0);
      assert.equal(existsSync(delayedLogPath), false, "shutdown() must delete the owned log file after writer closes");

      // 4) shutdown() cancelling an in-flight foreground task (no AbortSignal) returns kind: "aborted"
      const fgShutMgr = new BgTaskManager({ logDir: tmp, shutdownKillGraceMs: 100 });
      const fgRunPromise = fgShutMgr.runBash({
        command: "sleep 30",
        cwd: tmp,
        env: process.env,
        allowBackground: false,
        timeoutSeconds: 30,
        meta: { branchEpoch: 1 },
      });
      await new Promise((r) => setTimeout(r, 80));
      await fgShutMgr.shutdown();
      const fgResult = await fgRunPromise;
      assert.equal(fgResult.kind, "aborted");
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("pauses post-exit grace timer during slow-disk backpressure so early-exiting shell + active descendant loses zero tail bytes", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-bg-bp-grace-"));
    try {
      const producerScript = path.join(tmp, "burst-and-trickle.mjs");
      // Exact reproduction: burst 65,536 bytes immediately, then emit 8 x 5-byte lines every 20ms (total = 65,576 bytes).
      await writeFile(
        producerScript,
        `process.stdout.write("A".repeat(65536));
let i = 0;
const timer = setInterval(() => {
  i += 1;
  process.stdout.write("L" + String(i).padStart(3, "0") + "\\n");
  if (i === 8) {
    clearInterval(timer);
    process.exit(0);
  }
}, 20);
`,
        "utf8",
      );

      const expectedTotalBytes = 65536 + 8 * 5; // 65,576 bytes

      const makeSlowDiskFactory = () => {
        return (filePath: string) => {
          const chunks: Buffer[] = [];
          const stream = new Writable({
            highWaterMark: 16 * 1024,
            write(chunk: Buffer, _enc, cb) {
              chunks.push(Buffer.from(chunk));
              setTimeout(() => cb(), 350);
            },
            final(cb) {
              void writeFile(filePath, Buffer.concat(chunks), { mode: 0o600 }).then(
                () => cb(),
                (err) => cb(err),
              );
            },
          });
          setImmediate(() => stream.emit("open", 103));
          return stream as unknown as WriteStream;
        };
      };

      // 1) Sync path: shell exits immediately while descendant bursts 65,536B + 8x20ms lines against 350ms slow disk
      const syncMgr = new BgTaskManager({
        logDir: tmp,
        exitStdioGraceMs: 100,
        createWriteStream: makeSlowDiskFactory(),
      });
      try {
        const syncRes = await syncMgr.runBash({
          command: `node ${JSON.stringify(producerScript)} & exit 0`,
          cwd: tmp,
          env: process.env,
          allowBackground: false,
          timeoutSeconds: 10,
          meta: { branchEpoch: 1 },
        });
        assert.equal(syncRes.kind, "completed");
        assert.equal(syncRes.exitCode, 0);
        assert.equal(syncRes.fileState.kind, "saved");
        const syncBytes = await readFile(syncRes.fileState.path!);
        assert.equal(syncBytes.length, expectedTotalBytes);
        assert.ok(syncBytes.toString("utf8").endsWith("L008\n"));
      } finally {
        await syncMgr.shutdown();
      }

      // 2) Explicit background path: identical reproduction verifies zero tail loss
      const completions: BgTaskCompletionEvent[] = [];
      const bgMgr = new BgTaskManager({
        logDir: tmp,
        exitStdioGraceMs: 100,
        createWriteStream: makeSlowDiskFactory(),
        onBackgroundComplete: (ev) => completions.push(ev),
      });
      try {
        const bgRes = await bgMgr.runBash({
          command: `node ${JSON.stringify(producerScript)} & exit 0`,
          cwd: tmp,
          env: process.env,
          allowBackground: true,
          background: true,
          timeoutSeconds: 10,
          meta: { branchEpoch: 1 },
        });
        assert.equal(bgRes.kind, "backgrounded");
        await waitForCondition(() => completions.length === 1, 8000);
        const ev = completions[0]!;
        assert.equal(ev.task.status, "completed");
        assert.equal(ev.task.fileError, undefined);
        const bgBytes = await readFile(ev.task.logPath);
        assert.equal(bgBytes.length, expectedTotalBytes);
        assert.ok(bgBytes.toString("utf8").endsWith("L008\n"));
      } finally {
        await bgMgr.shutdown();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("verifies file identity before shutdown deletion, reports tail 1 MiB byte-window truncation, and honors AbortSignal before explicit background publish", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-bg-gpt-p2-"));
    try {
      // 1) Moving owned log file and placing a replacement file at the same path: shutdown() must NOT delete replacement!
      const idCompletions: BgTaskCompletionEvent[] = [];
      const idMgr = new BgTaskManager({
        logDir: tmp,
        onBackgroundComplete: (ev) => idCompletions.push(ev),
      });
      const movedAwayPath = path.join(tmp, "moved-away.log");
      let originalLogPath = "";
      try {
        const res = await idMgr.runBash({
          command: "echo ORIGINAL_LOG_CONTENT",
          cwd: tmp,
          env: process.env,
          allowBackground: true,
          background: true,
          meta: { branchEpoch: 1 },
        });
        assert.equal(res.kind, "backgrounded");
        await waitForCondition(() => idCompletions.length === 1);
        originalLogPath = idCompletions[0]!.task.logPath;
        assert.ok(originalLogPath.length > 0 && existsSync(originalLogPath));

        await rename(originalLogPath, movedAwayPath);
        await writeFile(originalLogPath, "REPLACEMENT_USER_FILE_DO_NOT_DELETE", "utf8");
        await idMgr.shutdown();

        assert.equal(await readFile(originalLogPath, "utf8"), "REPLACEMENT_USER_FILE_DO_NOT_DELETE");
        assert.equal(await readFile(movedAwayPath, "utf8"), "ORIGINAL_LOG_CONTENT\n");
      } finally {
        await idMgr.shutdown();
      }

      // 2) tailTask / readTailLines on 3-line file where middle line > 1 MiB reports truncation explicitly
      const bigLogPath = path.join(tmp, "big-line.log");
      const bigBuf = new FullOutputBuffer({ logPath: bigLogPath });
      const middleLine = "M".repeat(1_150_000);
      bigBuf.append(Buffer.from(`FIRST_LINE\n${middleLine}\nLAST_LINE\n`, "utf8"));
      const bigState = await bigBuf.close(true);
      assert.equal(bigState.kind, "saved");

      const tail3Info = await bigBuf.readTailLinesWithInfo(3);
      assert.equal(tail3Info.truncatedByBytes, true);
      assert.equal(tail3Info.partialFirstLine, true);
      assert.equal(tail3Info.returnedLines, 2);
      assert.ok(tail3Info.content.endsWith("\nLAST_LINE"));

      const tail3Text = await bigBuf.readTailLines(3);
      assert.match(tail3Text, /^\[Truncated: tail read hit 1\.0MB byte window/);
      assert.match(tail3Text, /first line is partial/);

      // Requesting only last 1 line fits cleanly after newline inside 1 MiB window -> NOT truncated
      const tail1Info = await bigBuf.readTailLinesWithInfo(1);
      assert.equal(tail1Info.truncatedByBytes, false);
      assert.equal(tail1Info.partialFirstLine, false);
      assert.equal(tail1Info.content, "LAST_LINE");

      // 3) Explicit background: true aborted during persistNow() handoff returns aborted and never publishes
      const abortState = new Map<string, BgTaskSummary>();
      const abortPidFile = path.join(tmp, "bg-abort-handoff.pid");
      const slowOpenFactory = (filePath: string) => {
        const chunks: Buffer[] = [];
        const stream = new Writable({
          write(chunk: Buffer, _enc, cb) {
            chunks.push(Buffer.from(chunk));
            cb();
          },
          final(cb) {
            void writeFile(filePath, Buffer.concat(chunks), { mode: 0o600 }).then(
              () => cb(),
              (err) => cb(err),
            );
          },
        });
        setTimeout(() => stream.emit("open", 104), 120);
        return stream as unknown as WriteStream;
      };

      const abortMgr = new BgTaskManager({
        stateBgTasks: abortState,
        logDir: tmp,
        killGraceMs: 150,
        createWriteStream: slowOpenFactory,
      });
      try {
        const controller = new AbortController();
        const runPromise = abortMgr.runBash({
          command: `echo $$ > ${JSON.stringify(abortPidFile)}; sleep 60`,
          cwd: tmp,
          env: process.env,
          allowBackground: true,
          background: true,
          signal: controller.signal,
          meta: { branchEpoch: 1 },
        });
        const childPid = Number.parseInt(await waitForFileContent(abortPidFile), 10);
        controller.abort();

        const res = await runPromise;
        assert.equal(res.kind, "aborted");
        assert.equal(abortState.size, 0, "Aborted handoff must not publish background task");
        assert.equal(abortMgr.listTasks().length, 0);
        await waitForPidDead(childPid);
      } finally {
        await abortMgr.shutdown();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("BgTaskManager background task resource release", () => {
  it("releases runBash runtime closures and buffer callbacks after background tasks finish", () => {
    const bgTaskManagerUrl = new URL("../extensions/lib/bg-task-manager.ts", import.meta.url).href;
    const script = `
import assert from "node:assert/strict";
import { createWriteStream, existsSync } from "node:fs";
import * as nodeFs from "node:fs";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BgTaskManager } from ${JSON.stringify(bgTaskManagerUrl)};

if (typeof globalThis.gc !== "function") {
  throw new Error("--expose-gc is required for the background task GC retention regression test");
}

const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-bg-gc-"));
try {
  const wxPath = path.join(tmp, "external-wx.log");
  const wxContent = "EXTERNAL_WX_FILE_DO_NOT_MODIFY";
  await writeFile(wxPath, wxContent, "utf8");

  const groupNames = ["explicit", "auto", "wx"];
  const categories = ["req", "env", "onUpdate", "signal", "marker"];
  const expectedCounts = { explicit: 20, auto: 20, wx: 10 };
  const tracked = { explicit: [], auto: [], wx: [] };
  const launched = { explicit: [], auto: [], wx: [] };
  const publishedIds = [];
  const completionIds = [];
  let fastExitOpenHits = 0;
  let delayNextOpen = false;
  let useWxConflictLog = false;

  const manager = new BgTaskManager({
    logDir: tmp,
    logPathFactory: (taskId) =>
      useWxConflictLog ? wxPath : path.join(tmp, "pi-bash-" + taskId + ".log"),
    createWriteStream: (filePath, options) => {
      if (!delayNextOpen) {
        return createWriteStream(filePath, { mode: options.mode, flags: options.flags });
      }
      let stream;
      const delayedFs = {
        open(pathArg, flags, mode, callback) {
          const deadline = Date.now() + 1500;
          const waitForFinalization = () => {
            if (stream.writableEnded) {
              fastExitOpenHits += 1;
              nodeFs.open(pathArg, flags, mode, callback);
            } else if (Date.now() >= deadline) {
              callback(new Error("Timed out waiting for stream.writableEnded before log open"));
            } else {
              setTimeout(waitForFinalization, 5);
            }
          };
          setTimeout(waitForFinalization, 0);
        },
        write: nodeFs.write,
        writev: nodeFs.writev,
        close: nodeFs.close,
      };
      stream = createWriteStream(filePath, {
        mode: options.mode,
        flags: options.flags,
        fs: delayedFs,
      });
      return stream;
    },
    onTaskPublished: (task) => publishedIds.push(task.id),
    onBackgroundComplete: (event) => completionIds.push(event.task.id),
  });

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const runTracked = async (group, command, extra) => {
    const env = { ...process.env, PI_BG_GC_GROUP: group };
    const controller = new AbortController();
    const marker = { group };
    const onUpdate = () => { marker.updated = true; };
    const req = {
      command,
      cwd: tmp,
      env,
      allowBackground: true,
      signal: controller.signal,
      onUpdate,
      meta: { branchEpoch: 1 },
      ...extra,
    };
    tracked[group].push(
      [req, env, onUpdate, controller.signal, marker].map((value) => new WeakRef(value)),
    );
    const res = await manager.runBash(req);
    assert.equal(res.kind, "backgrounded", "expected backgrounded result for " + command);
    launched[group].push(res.task.id);
  };

  const runMany = async (group, count, command, extra) => {
    for (let index = 0; index < count; index += 1) {
      await runTracked(group, command, extra);
    }
  };
  const launchAll = async () => {
    await runMany("explicit", 15, "printf 'normal-bg'", { background: true });
    delayNextOpen = true;
    await runMany("explicit", 5, "printf 'fast-exit'", { background: true });
    delayNextOpen = false;
    await runMany("auto", 20, "sleep 0.12; printf 'auto-yield'", { yieldSeconds: 0.035 });
    useWxConflictLog = true;
    await runMany("wx", 10, "printf 'wx-conflict'", { background: true });
    useWxConflictLog = false;
  };

  try {
    await launchAll();

    const waitDeadline = Date.now() + 15000;
    while (
      Date.now() < waitDeadline &&
      (completionIds.length < 50 ||
        manager.activeRuns.size > 0 ||
        manager.inFlightFinalizations.size > 0)
    ) {
      await sleep(20);
    }

    const publishedSet = new Set(publishedIds);
    const publishedByGroup = {};
    for (const group of groupNames) {
      publishedByGroup[group] = launched[group].filter((id) => publishedSet.has(id)).length;
    }
    assert.deepEqual(publishedByGroup, expectedCounts, "published counts by group");
    assert.equal(publishedIds.length, 50, "published task count");
    assert.equal(completionIds.length, 50, "completion notification count");
    assert.equal(new Set(completionIds).size, 50, "distinct completed task ids");
    const tasksBeforeGc = manager.listTasks();
    assert.equal(tasksBeforeGc.length, 50, "history size");
    assert.ok(tasksBeforeGc.every((task) => task.status === "completed"), "all tasks completed");
    assert.equal(
      tasksBeforeGc.filter((task) => task.fileError).length,
      expectedCounts.wx,
      "only wx tasks may have log errors",
    );
    assert.equal(manager.activeRuns.size, 0, "activeRuns must be empty before GC");
    assert.equal(manager.inFlightFinalizations.size, 0, "inFlightFinalizations must be empty before GC");
    assert.equal(
      fastExitOpenHits,
      5,
      "fast-exit tasks must enter finalization before log open, got " + fastExitOpenHits + "/5",
    );

    for (let round = 0; round < 8; round += 1) {
      await sleep(10);
      globalThis.gc();
    }

    const alive = {};
    for (const group of groupNames) {
      alive[group] = {};
      categories.forEach((category, index) => {
        alive[group][category] = tracked[group].filter(
          (refs) => refs[index].deref() !== undefined,
        ).length;
      });
    }
    const reportJson = JSON.stringify({
      publishedByGroup, completionCount: completionIds.length,
      fastExitOpenHits, alive, historySize: manager.listTasks().length,
    });
    console.log(reportJson);

    assert.equal(manager.listTasks().length, 50, "history must remain after GC; report=" + reportJson);
    for (const group of groupNames) {
      for (const category of categories) {
        assert.ok(
          alive[group][category] <= 2,
          "expected " + group + "." + category + " retained refs <= 2, got " +
            alive[group][category] + "; report=" + reportJson,
        );
      }
    }

    const wxTasks = launched.wx.map((id) => manager.getTask(id));
    for (const task of wxTasks) {
      assert.ok(task, "wx task record must exist");
      assert.equal(task.logPath, "", "wx task logPath must be empty");
      assert.ok(task.fileError && task.fileError.length > 0, "wx task must have non-empty fileError");
    }
    const wxTail = await manager.tailTask(wxTasks[0].id);
    assert.equal(wxTail.ok, true);
    assert.ok(wxTail.content.includes("wx-conflict"), "wx tail should include retained output");

    const normalTask = manager.getTask(launched.explicit[0]);
    assert.ok(normalTask, "normal task record must exist");
    const normalTail = await manager.tailTask(normalTask.id);
    assert.equal(normalTail.ok, true);
    assert.ok(normalTail.content.includes("normal-bg"), "normal tail should include output");
    assert.ok(normalTask.logPath && existsSync(normalTask.logPath), "normal task log must exist");
    await rename(normalTask.logPath, normalTask.logPath + ".moved");
    const fallbackTail = await manager.tailTask(normalTask.id);
    assert.equal(fallbackTail.ok, true);
    assert.ok(fallbackTail.content.includes("normal-bg"), "fallback tail should include retained output");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const killResult = await manager.killTask(normalTask.id);
      assert.equal(killResult.ok, true);
      assert.equal(killResult.alreadyFinished, true);
    }
  } finally {
    await manager.shutdown();
  }

  assert.equal(existsSync(wxPath), true, "external wx file must remain after shutdown");
  assert.equal(await readFile(wxPath, "utf8"), wxContent, "external wx file content must remain");
} finally {
  await rm(tmp, { recursive: true, force: true });
}
`;
    execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 30_000,
    });
  });

  it("releases publishGatePromise if onTaskPublished throws without deadlocking abort", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-bg-publish-gate-"));
    const publishedIds: string[] = [];
    const completions: BgTaskCompletionEvent[] = [];
    let hitFastExit = false;
    let delayAbortOpen = false;
    let abortOpenStarted: (() => void) | null = null;
    const abortOpenReady = new Promise<void>((resolve) => {
      abortOpenStarted = resolve;
    });
    const manager = new BgTaskManager({
      logDir: tmp,
      onTaskPublished: (task) => {
        publishedIds.push(task.id);
        throw new Error("publish hook failed");
      },
      onBackgroundComplete: (ev) => {
        completions.push(ev);
      },
      createWriteStream: (filePath, options) => {
        let stream!: WriteStream;
        stream = createWriteStream(filePath, {
          mode: options.mode,
          flags: options.flags,
          fs: {
            write: fsWrite,
            close: fsClose,
            open(pathArg, flags, mode, callback) {
              if (delayAbortOpen) {
                abortOpenStarted?.();
                setTimeout(() => fsOpen(pathArg, flags, mode, callback), 40);
                return;
              }
              const deadline = Date.now() + 1500;
              const waitForFinalization = () => {
                if (stream.writableEnded) {
                  hitFastExit = true;
                  fsOpen(pathArg, flags, mode, callback);
                } else if (Date.now() >= deadline) {
                  callback(new Error("Timed out waiting for stream.writableEnded before log open"));
                } else {
                  setTimeout(waitForFinalization, 5);
                }
              };
              setTimeout(waitForFinalization, 0);
            },
          },
        });
        return stream;
      },
    });
    try {
      await assert.rejects(
        () =>
          manager.runBash({
            command: "printf 'FAST_PUBLISH_ERR\\n'",
            cwd: tmp,
            env: process.env,
            allowBackground: true,
            background: true,
            meta: { branchEpoch: 1 },
          }),
        /publish hook failed/,
      );
      assert.equal(hitFastExit, true);
      assert.equal(publishedIds.length, 1);
      await waitForCondition(() => completions.length === 1);
      assert.equal(manager.getTask(publishedIds[0]!)?.status, "completed");

      // Abort during delayed persistNow() must still release the gate before awaiting cancelWork.
      delayAbortOpen = true;
      const controller = new AbortController();
      const abortRun = manager.runBash({
        command: "sleep 5",
        cwd: tmp,
        env: process.env,
        allowBackground: true,
        background: true,
        signal: controller.signal,
        meta: { branchEpoch: 1 },
      });
      await abortOpenReady;
      controller.abort();
      const abortedRes = await abortRun;
      assert.equal(abortedRes.kind, "aborted");
      assert.equal(publishedIds.length, 1);

      let shutdownTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          manager.shutdown(),
          new Promise<never>((_, reject) => {
            shutdownTimer = setTimeout(() => reject(new Error("shutdown hung on publishGatePromise")), 2000);
          }),
        ]);
      } finally {
        if (shutdownTimer) clearTimeout(shutdownTimer);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
