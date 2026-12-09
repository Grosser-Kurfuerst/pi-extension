import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { startMockOpenAiServer, type CapturedChatRequest } from "./helpers/mock-openai-server.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY_PATH = path.join(REPO_ROOT, "extensions", "index.ts");

interface RpcRecord {
  type?: string;
  id?: string;
  command?: string;
  success?: boolean;
  data?: Record<string, unknown>;
  error?: string;
  [key: string]: unknown;
}

class RpcPiClient {
  public child: ChildProcessWithoutNullStreams;
  private decoder = new StringDecoder("utf8");
  private buffer = "";
  private reqId = 0;
  private pending = new Map<string, { resolve: (r: RpcRecord) => void; reject: (e: Error) => void }>();
  private eventWaiters: Array<{
    predicate: (ev: RpcRecord) => boolean;
    resolve: (ev: RpcRecord) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  public events: RpcRecord[] = [];
  public stderr = "";

  constructor(args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
    this.child = spawn("pi", ["--mode", "rpc", ...args], {
      cwd: options.cwd,
      env: options.env,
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

    this.child.once("exit", (code, signal) => {
      const err = new Error(`pi rpc exited (code=${code}, signal=${signal}). stderr=${this.stderr}`);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
      for (const w of this.eventWaiters) {
        clearTimeout(w.timer);
        w.reject(err);
      }
      this.eventWaiters = [];
    });
  }

  private handleLine(line: string): void {
    let record: RpcRecord;
    try {
      record = JSON.parse(line) as RpcRecord;
    } catch {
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

    this.events.push(record);
    for (let i = this.eventWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = this.eventWaiters[i]!;
      if (waiter.predicate(record)) {
        clearTimeout(waiter.timer);
        this.eventWaiters.splice(i, 1);
        waiter.resolve(record);
      }
    }
  }

  async send(payload: Record<string, unknown>, timeoutMs = 20_000): Promise<RpcRecord> {
    const id = `req-${++this.reqId}`;
    const body = JSON.stringify({ ...payload, id });
    return new Promise<RpcRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout for ${payload.type} (id=${id}). stderr=${this.stderr}`));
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

  waitForEvent(predicate: (ev: RpcRecord) => boolean, timeoutMs = 20_000): Promise<RpcRecord> {
    return new Promise<RpcRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.eventWaiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) this.eventWaiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for RPC event. stderr=${this.stderr}`));
      }, timeoutMs);
      this.eventWaiters.push({ predicate, resolve, reject, timer });
    });
  }

  async sendCommand(message: string): Promise<{ response: RpcRecord; events: RpcRecord[] }> {
    const startIdx = this.events.length;
    const response = await this.send({ type: "prompt", message });
    return { response, events: this.events.slice(startIdx) };
  }

  async promptAndSettle(message: string): Promise<{ response: RpcRecord; events: RpcRecord[] }> {
    const startIdx = this.events.length;
    const settledPromise = this.waitForEvent((ev) => ev.type === "agent_settled");
    settledPromise.catch(() => {});
    const response = await this.send({ type: "prompt", message });
    assert.equal(response.success, true, `prompt failed: ${JSON.stringify(response)}`);
    await settledPromise;
    return { response, events: this.events.slice(startIdx) };
  }

  async closeByEof(timeoutMs = 10_000): Promise<number | null> {
    if (this.child.exitCode !== null) return this.child.exitCode;
    return new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        reject(new Error(`Timed out waiting for pi rpc EOF exit. stderr=${this.stderr}`));
      }, timeoutMs);
      this.child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      this.child.stdin.end();
    });
  }

  async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve();
      }, 3000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      this.child.kill("SIGTERM");
    });
  }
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

async function waitForFileContent(filePath: string, timeoutMs = 4000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = (await readFile(filePath, "utf8")).trim();
      if (text.length > 0) return text;
    } catch {
      // Waiting for child process.
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function waitForPidDead(pid: number, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(isPidAlive(pid), false, `Expected pid ${pid} to be dead`);
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
        return part.text;
      }
      return "";
    })
    .join("");
}

function getToolMessagesById(req: CapturedChatRequest): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of req.messages) {
    if (m.role === "tool" && typeof m.tool_call_id === "string") {
      map.set(m.tool_call_id, extractMessageText(m.content));
    }
  }
  return map;
}

async function setupMockAgentEnv(
  baseUrl: string,
  extraSettings?: Record<string, unknown>,
  extraEnv?: Record<string, string>,
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-phase3-e2e-"));
  const agentDir = path.join(root, "agent-dir");
  const workDir = path.join(root, "work");
  await mkdir(agentDir, { recursive: true });
  await mkdir(workDir, { recursive: true });

  const modelsJson = {
    providers: {
      mock: {
        baseUrl,
        api: "openai-completions",
        apiKey: "MOCK_API_KEY",
        models: [
          {
            id: "mock-model",
            name: "Mock Model",
            reasoning: false,
            input: ["text"],
            contextWindow: 128000,
            maxTokens: 4096,
          },
        ],
      },
    },
  };
  await writeFile(path.join(agentDir, "models.json"), JSON.stringify(modelsJson, null, 2), "utf8");

  if (extraSettings) {
    await writeFile(path.join(agentDir, "settings.json"), JSON.stringify(extraSettings, null, 2), "utf8");
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    PI_BG_YIELD_SECONDS: "1",
    ...extraEnv,
  };

  return { root, agentDir, workDir, env };
}

async function runPiOneShot(
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdinText?: string },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("pi", args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(options.stdinText ?? "", "utf8");
  });
}

describe("Phase 3 real Pi E2E: async bash, host-mode split, native contract, /plan, and session_tree", () => {
  it("RPC mode: supports idle wake with lossless HEAD_MARKER read, streaming followUp queue, bg_task list/tail/kill, bg timeout, and EOF pgrp/log cleanup", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupMockAgentEnv(server.baseUrl);
    let client: RpcPiClient | null = null;

    try {
      const longScript = path.join(setup.workDir, "long-job.mjs");
      await writeFile(
        longScript,
        `process.stdout.write("HEAD_MARKER_RPC_001\\n");
setTimeout(() => {
  for (let i = 0; i < 1000; i++) {
    process.stdout.write("rpc-row-" + String(i).padStart(4, "0") + "-" + "y".repeat(60) + "\\n");
  }
}, 1400);
`,
        "utf8",
      );

      let phase = "idle-wake";
      let step = 0;
      let idleBgLogPath = "";
      let readHeadMarker = false;
      let sawFollowUpMessage = false;
      let tailTaskId = "";
      let sawListOutput = false;
      let sawTailOutput = false;
      let sawKillResult = false;
      let sawBgTimeoutWake = false;
      const eofPidFile = path.join(setup.workDir, "eof-descendant.pid");
      let eofLogPath = "";

      server.setHandler((req) => {
        const lastUserText = req.messages
          .filter((m) => m.role === "user")
          .map((m) => extractMessageText(m.content))
          .join("\n");

        if (phase === "idle-wake") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "rpc-long-1",
                  name: "bash",
                  arguments: { command: `node ${JSON.stringify(longScript)}` },
                },
              ],
            };
          }
          if (step === 2) {
            const toolOut = getToolMessagesById(req).get("rpc-long-1") ?? "";
            assert.match(toolOut, /woken automatically.*\[bg-task-done\]/i);
            assert.match(toolOut, /Do not poll/i);
            const logMatch = toolOut.match(/logPath:\s*(\S+)/);
            if (logMatch) idleBgLogPath = logMatch[1]!;
            return { type: "text", text: "Waiting for background task to finish." };
          }
          if (step === 3) {
            // Woken automatically by [bg-task-done]; call read(logPath) to verify HEAD_MARKER_RPC_001!
            assert.ok(lastUserText.includes("[bg-task-done]"), lastUserText);
            assert.ok(idleBgLogPath.length > 0);
            return {
              type: "tool_calls",
              calls: [{ id: "rpc-read-log", name: "read", arguments: { path: idleBgLogPath, limit: 20 } }],
            };
          }
          const readOut = getToolMessagesById(req).get("rpc-read-log") ?? "";
          readHeadMarker = readOut.includes("HEAD_MARKER_RPC_001");
          return { type: "text", text: `READ_HEAD=${readHeadMarker}` };
        }

        if (phase === "streaming-followup") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "fu-bg",
                  name: "bash",
                  arguments: { command: "sleep 0.35; echo FOLLOWUP_DONE_999", background: true },
                },
              ],
            };
          }
          if (step === 2) {
            // While this 0.9s foreground bash is running, fu-bg finishes at 0.35s and queues via followUp!
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "fu-fg",
                  name: "bash",
                  arguments: { command: "sleep 0.9; echo FG_DONE_111", yieldSeconds: 5 },
                },
              ],
            };
          }
          if (step === 3) {
            return { type: "text", text: "Foreground finished." };
          }
          if (lastUserText.includes("FOLLOWUP_DONE_999")) {
            sawFollowUpMessage = true;
          }
          return { type: "text", text: "FollowUp received." };
        }

        if (phase === "bg-ops") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "ops-start",
                  name: "bash",
                  arguments: {
                    command: "printf 'TAIL_L1\\nTAIL_L2\\nTAIL_L3\\nTAIL_L4\\nTAIL_L5\\n'; sleep 30",
                    background: true,
                  },
                },
              ],
            };
          }
          if (step === 2) {
            const out = getToolMessagesById(req).get("ops-start") ?? "";
            const m = out.match(/taskId:\s*(\S+)/);
            if (m) tailTaskId = m[1]!;
            return new Promise((resolve) =>
              setTimeout(
                () =>
                  resolve({
                    type: "tool_calls",
                    calls: [
                      { id: "ops-list", name: "bg_task", arguments: { action: "list" } },
                      { id: "ops-tail", name: "bg_task", arguments: { action: "tail", taskId: tailTaskId, lines: 5 } },
                    ],
                  }),
                100,
              ),
            );
          }
          if (step === 3) {
            const listOut = getToolMessagesById(req).get("ops-list") ?? "";
            const tailOut = getToolMessagesById(req).get("ops-tail") ?? "";
            sawListOutput = listOut.includes(tailTaskId);
            sawTailOutput = tailOut.includes("TAIL_L5");
            return {
              type: "tool_calls",
              calls: [{ id: "ops-kill", name: "bg_task", arguments: { action: "kill", taskId: tailTaskId } }],
            };
          }
          if (step === 4) {
            const killOut = getToolMessagesById(req).get("ops-kill") ?? "";
            sawKillResult = killOut.includes("cancelled");
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "ops-timeout",
                  name: "bash",
                  arguments: { command: "sleep 10", background: true, timeout: 0.35 },
                },
              ],
            };
          }
          if (step === 5) {
            return { type: "text", text: "Waiting for bg timeout." };
          }
          if (lastUserText.includes("status=timed_out")) {
            sawBgTimeoutWake = true;
          }
          return { type: "text", text: "Timeout wake observed." };
        }

        if (phase === "eof-cleanup") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "eof-bg",
                  name: "bash",
                  arguments: {
                    command: `(trap '' TERM; exec sleep 60) </dev/null >/dev/null 2>&1 & echo $! > ${JSON.stringify(eofPidFile)}; sleep 60`,
                    background: true,
                  },
                },
              ],
            };
          }
          const out = getToolMessagesById(req).get("eof-bg") ?? "";
          const m = out.match(/logPath:\s*(\S+)/);
          if (m) eofLogPath = m[1]!;
          return { type: "text", text: "Running task left open for EOF shutdown." };
        }

        return { type: "text", text: "ok" };
      });

      client = new RpcPiClient(
        [
          "--no-session",
          "--no-extensions",
          "--extension",
          ENTRY_PATH,
          "--provider",
          "mock",
          "--model",
          "mock-model",
        ],
        { cwd: setup.workDir, env: setup.env },
      );

      // 1) Idle wake + lossless HEAD_MARKER_RPC_001 recovery
      const wakeSettled = client.waitForEvent((ev) => {
        if (ev.type !== "agent_settled") return false;
        return readHeadMarker;
      });
      await client.promptAndSettle("Start long RPC command");
      await wakeSettled;
      assert.equal(readHeadMarker, true);

      // 2) Streaming followUp queue (bg task finishes while foreground bash is still running)
      phase = "streaming-followup";
      step = 0;
      await client.promptAndSettle("Run streaming followup test");
      assert.equal(sawFollowUpMessage, true);

      // 3) bg_task(list/tail/kill) and background hard timeout wake
      phase = "bg-ops";
      step = 0;
      const timeoutWakeSettled = client.waitForEvent((ev) => ev.type === "agent_settled" && sawBgTimeoutWake);
      await client.promptAndSettle("Run bg_task ops and timeout");
      await timeoutWakeSettled;
      assert.equal(sawListOutput, true);
      assert.equal(sawTailOutput, true);
      assert.equal(sawKillResult, true);
      assert.equal(sawBgTimeoutWake, true);

      // 4) Leave running background task with ignoring-SIGTERM descendant and close RPC stdin (EOF shutdown)
      phase = "eof-cleanup";
      step = 0;
      await client.promptAndSettle("Leave running task for EOF shutdown");
      const descendantPid = Number.parseInt(await waitForFileContent(eofPidFile), 10);
      assert.ok(Number.isInteger(descendantPid) && descendantPid > 0);
      assert.ok(eofLogPath.length > 0 && existsSync(eofLogPath), `Expected log file ${eofLogPath} to exist before EOF`);

      await client.closeByEof();
      await waitForPidDead(descendantPid);
      assert.equal(existsSync(eofLogPath), false, `Expected ${eofLogPath} to be deleted on EOF shutdown`);
      assert.equal(existsSync(idleBgLogPath), false, `Expected ${idleBgLogPath} to be deleted on EOF shutdown`);
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("JSON and print modes: force synchronous completion past yieldSeconds, recover HEAD_MARKER_JSON, and clean logs on exit", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupMockAgentEnv(server.baseUrl);

    try {
      const jsonScript = path.join(setup.workDir, "json-job.mjs");
      await writeFile(
        jsonScript,
        `process.stdout.write("HEAD_MARKER_JSON_001\\n");
setTimeout(() => {
  for (let i = 0; i < 1000; i++) {
    process.stdout.write("json-row-" + String(i).padStart(4, "0") + "-" + "q".repeat(60) + "\\n");
  }
}, 1400);
`,
        "utf8",
      );

      // 1) pi --mode json
      let jsonStep = 0;
      let jsonFullOutputPath = "";
      let jsonReadHead = false;
      server.setHandler((req) => {
        jsonStep += 1;
        if (jsonStep === 1) {
          return {
            type: "tool_calls",
            calls: [
              {
                id: "json-bash-1",
                name: "bash",
                arguments: { command: `node ${JSON.stringify(jsonScript)}`, background: true },
              },
            ],
          };
        }
        if (jsonStep === 2) {
          const toolOut = getToolMessagesById(req).get("json-bash-1") ?? "";
          assert.ok(!toolOut.includes("Command moved to background"), toolOut);
          const m = toolOut.match(/Full output:\s*(\S+)/);
          assert.ok(m, `Expected Full output path in truncated sync bash output: ${toolOut}`);
          jsonFullOutputPath = m[1]!.replace(/\]$/, "");
          return {
            type: "tool_calls",
            calls: [{ id: "json-read-1", name: "read", arguments: { path: jsonFullOutputPath, limit: 20 } }],
          };
        }
        const readOut = getToolMessagesById(req).get("json-read-1") ?? "";
        jsonReadHead = readOut.includes("HEAD_MARKER_JSON_001");
        return { type: "text", text: `JSON_HEAD_OK=${jsonReadHead}` };
      });

      const jsonRun = await runPiOneShot(
        [
          "--mode",
          "json",
          "--no-session",
          "--no-extensions",
          "--extension",
          ENTRY_PATH,
          "--provider",
          "mock",
          "--model",
          "mock-model",
        ],
        { cwd: setup.workDir, env: setup.env, stdinText: "Run json mode test" },
      );

      assert.equal(jsonRun.code, 0, jsonRun.stderr);
      assert.equal(jsonReadHead, true);
      const jsonEvents = jsonRun.stdout
        .split("\n")
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const bashEnd = jsonEvents.find((e) => e.type === "tool_execution_end" && e.toolName === "bash");
      assert.ok(bashEnd);
      assert.equal(bashEnd.isError, false);
      const bashDetails = (bashEnd.result as { details?: Record<string, unknown> })?.details;
      assert.notEqual(bashDetails?.backgrounded, true);
      assert.equal(typeof bashDetails?.fullOutputPath, "string");
      // Owned temp log file cleaned on exit!
      assert.equal(existsSync(jsonFullOutputPath), false);

      // 2) pi -p (print mode)
      let printStep = 0;
      server.setHandler((req) => {
        printStep += 1;
        if (printStep === 1) {
          return {
            type: "tool_calls",
            calls: [
              {
                id: "print-bash-1",
                name: "bash",
                arguments: { command: "sleep 1.3; echo PRINT_MODE_FINAL_OUTPUT_889", background: true },
              },
            ],
          };
        }
        const toolOut = getToolMessagesById(req).get("print-bash-1") ?? "";
        return { type: "text", text: `PRINT_SAW:${toolOut.trim()}` };
      });

      const printRun = await runPiOneShot(
        [
          "-p",
          "--no-session",
          "--no-extensions",
          "--extension",
          ENTRY_PATH,
          "--provider",
          "mock",
          "--model",
          "mock-model",
          "Run print mode test",
        ],
        { cwd: setup.workDir, env: setup.env },
      );
      assert.equal(printRun.code, 0, printRun.stderr);
      assert.ok(printRun.stdout.includes("PRINT_MODE_FINAL_OUTPUT_889"), printRun.stdout);
    } finally {
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("preserves native bash contract: non-zero exit structuredContent, nested toolCallId sync, --no-session PI_SESSION_FILE clearing, and shellCommandPrefix", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupMockAgentEnv(
      server.baseUrl,
      { shellCommandPrefix: "export PI_TEST_PREFIX_VAR=PREFIX_ACTIVE_42" },
      {
        PI_SESSION_FILE: "/tmp/stale-inherited-session.jsonl",
        PI_BG_YIELD_SECONDS: "0.4",
      },
    );
    let client: RpcPiClient | null = null;

    try {
      // Helper extension exposing a tool that executes bash via ctx.executeTool() (nested toolCallId containing '/')
      const helperExtPath = path.join(setup.root, "nested-caller-ext.ts");
      await writeFile(
        helperExtPath,
        `export default function (pi) {
  pi.registerTool({
    name: "nested_bash_caller",
    label: "nested_bash_caller",
    description: "Calls bash programmatically via ctx.executeTool",
    parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    async execute(_id, params, _sig, _onUpdate, ctx) {
      const outcome = await ctx.executeTool("bash", { command: params.command, background: true });
      return {
        content: [{ type: "text", text: JSON.stringify({ isError: outcome.isError, structuredContent: outcome.result.structuredContent, details: outcome.result.details }) }],
        details: outcome.result.details,
      };
    },
  });
}
`,
        "utf8",
      );

      let step = 0;
      let envOut = "";
      let nestedJson = "";

      server.setHandler((req) => {
        step += 1;
        if (step === 1) {
          return {
            type: "tool_calls",
            calls: [
              { id: "c-exit7", name: "bash", arguments: { command: "echo FAIL_BODY; exit 7" } },
              {
                id: "c-env",
                name: "bash",
                arguments: {
                  command:
                    "echo \"SF=${PI_SESSION_FILE:-UNSET}|PR=${PI_PROVIDER}|MD=${PI_MODEL}|PFX=${PI_TEST_PREFIX_VAR}\"",
                },
              },
              {
                id: "c-nested",
                name: "nested_bash_caller",
                arguments: { command: "sleep 0.7; echo NESTED_SYNC_OK" },
              },
            ],
          };
        }
        const toolMsgs = getToolMessagesById(req);
        envOut = toolMsgs.get("c-env") ?? "";
        nestedJson = toolMsgs.get("c-nested") ?? "";
        return { type: "text", text: "contract verified" };
      });

      client = new RpcPiClient(
        [
          "--no-session",
          "--no-extensions",
          "--extension",
          ENTRY_PATH,
          "--extension",
          helperExtPath,
          "--provider",
          "mock",
          "--model",
          "mock-model",
        ],
        { cwd: setup.workDir, env: setup.env },
      );

      const { events } = await client.promptAndSettle("Verify native bash contract");

      // 1) Non-zero exit: isError === true AND structuredContent.exit_code === 7
      const exit7End = events.find((ev) => ev.type === "tool_execution_end" && ev.toolCallId === "c-exit7");
      assert.ok(exit7End);
      assert.equal(exit7End.isError, true);
      const exit7Result = exit7End.result as { structuredContent?: Record<string, unknown> };
      assert.equal(exit7Result.structuredContent?.exit_code, 7);
      assert.match(String(exit7Result.structuredContent?.output ?? ""), /FAIL_BODY/);

      // 2) --no-session cleared inherited PI_SESSION_FILE, rebuilt PI_PROVIDER/PI_MODEL, and applied shellCommandPrefix
      assert.ok(envOut.includes("SF=UNSET"), envOut);
      assert.ok(envOut.includes("PR=mock"), envOut);
      assert.ok(envOut.includes("MD=mock-model"), envOut);
      assert.ok(envOut.includes("PFX=PREFIX_ACTIVE_42"), envOut);

      // 3) Nested programmatic call (toolCallId with '/') forced synchronous with full structuredContent
      const nestedParsed = JSON.parse(nestedJson) as {
        isError: boolean;
        structuredContent?: { exit_code?: number; output?: string };
        details?: { backgrounded?: boolean };
      };
      assert.equal(nestedParsed.isError, false);
      assert.notEqual(nestedParsed.details?.backgrounded, true);
      assert.equal(nestedParsed.structuredContent?.exit_code, 0);
      assert.match(nestedParsed.structuredContent?.output ?? "", /NESTED_SYNC_OK/);
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("integrates with /plan (blocks write bash and bg_task, forces allowed readonly bash sync, keeps prefix/tools identical) and isolates session_tree branches", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupMockAgentEnv(server.baseUrl, undefined, { PI_BG_YIELD_SECONDS: "0.4" });
    let client: RpcPiClient | null = null;

    try {
      // Tiny helper extension to invoke genuine ctx.navigateTree() from RPC command
      const navExtPath = path.join(setup.root, "nav-ext.ts");
      await writeFile(
        navExtPath,
        `export default function (pi) {
  pi.registerCommand("test-nav", {
    description: "Navigate session tree to targetId",
    async handler(args, ctx) {
      const targetId = (args || "").trim();
      await ctx.navigateTree(targetId, { summarize: false });
      if (ctx.hasUI) ctx.ui.notify("NAV_OK:" + targetId, "info");
    },
  });
}
`,
        "utf8",
      );

      let mode = "baseline";
      let step = 0;

      server.setHandler((req) => {
        if (mode === "baseline") {
          return { type: "text", text: "baseline ok" };
        }
        if (mode === "plan-checks") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                { id: "p-write-bash", name: "bash", arguments: { command: "touch pwn.txt" } },
                { id: "p-bg-task", name: "bg_task", arguments: { action: "list" } },
                { id: "p-ro-bash", name: "bash", arguments: { command: "pwd", background: true } },
              ],
            };
          }
          return { type: "text", text: "plan checks done" };
        }
        if (mode === "after-plan-off") {
          return { type: "text", text: "after plan off" };
        }
        if (mode === "branch-bg") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "tree-bg-1",
                  name: "bash",
                  arguments: { command: "sleep 0.9; echo OLD_BRANCH_DONE_777", background: true },
                },
              ],
            };
          }
          return { type: "text", text: "old branch bg started" };
        }
        return { type: "text", text: "unexpected" };
      });

      const sessionDir = path.join(setup.root, "sessions");
      await mkdir(sessionDir, { recursive: true });

      client = new RpcPiClient(
        [
          "--session-dir",
          sessionDir,
          "--no-extensions",
          "--extension",
          ENTRY_PATH,
          "--extension",
          navExtPath,
          "--provider",
          "mock",
          "--model",
          "mock-model",
        ],
        { cwd: setup.workDir, env: setup.env },
      );

      // 1) Baseline request before /plan on
      await client.promptAndSettle("Turn 1 baseline");
      const baselineReq = server.requests[0]!;

      // Capture Turn 1 entry ID for later session_tree navigation
      const treeResp = await client.send({ type: "get_tree" });
      assert.equal(treeResp.success, true);
      const treeNodes = (treeResp.data?.tree as Array<{ entry?: { id?: string } }>) ?? [];
      const turn1EntryId = treeNodes[0]?.entry?.id;
      assert.ok(typeof turn1EntryId === "string" && turn1EntryId.length > 0, JSON.stringify(treeResp));

      // 2) Turn on /plan: write bash & bg_task blocked; allowed readonly bash forced sync (not backgrounded)
      const planOn = await client.sendCommand("/plan on");
      assert.equal(planOn.response.success, true);

      mode = "plan-checks";
      step = 0;
      const planRun = await client.promptAndSettle("Test tools in /plan on");
      const planOnReq = server.requests[1]!;

      const writeBashEnd = planRun.events.find((e) => e.type === "tool_execution_end" && e.toolCallId === "p-write-bash");
      assert.ok(writeBashEnd && writeBashEnd.isError === true);
      assert.equal(existsSync(path.join(setup.workDir, "pwn.txt")), false);

      const bgTaskEnd = planRun.events.find((e) => e.type === "tool_execution_end" && e.toolCallId === "p-bg-task");
      assert.ok(bgTaskEnd && bgTaskEnd.isError === true);

      const roBashEnd = planRun.events.find((e) => e.type === "tool_execution_end" && e.toolCallId === "p-ro-bash");
      assert.ok(roBashEnd && roBashEnd.isError === false);
      const roResult = roBashEnd.result as {
        details?: { backgrounded?: boolean };
        structuredContent?: { exit_code?: number };
      };
      assert.notEqual(roResult.details?.backgrounded, true);
      assert.equal(roResult.structuredContent?.exit_code, 0);

      // 3) Turn off /plan and verify system prompt & ordered toolsJson remain byte-identical across off -> on -> off
      const planOff = await client.sendCommand("/plan off");
      assert.equal(planOff.response.success, true);
      mode = "after-plan-off";
      await client.promptAndSettle("After /plan off");
      const afterOffReq = server.requests[server.requests.length - 1]!;

      assert.equal(planOnReq.systemText, baselineReq.systemText);
      assert.equal(afterOffReq.systemText, baselineReq.systemText);
      assert.equal(planOnReq.toolsJson, baselineReq.toolsJson);
      assert.equal(afterOffReq.toolsJson, baselineReq.toolsJson);

      // 4) Start background task on current branch, then navigateTree back to Turn 1 before it completes
      mode = "branch-bg";
      step = 0;
      await client.promptAndSettle("Start background job on branch B");
      const reqCountAfterBranchBg = server.requests.length;

      const navRes = await client.sendCommand(`/test-nav ${turn1EntryId}`);
      assert.equal(navRes.response.success, true);

      // Wait past the 0.9s background task duration; old-branch task MUST NOT wake or inject messages into new branch!
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal(server.requests.length, reqCountAfterBranchBg, "Old-branch task must not trigger a turn on the new branch");
      const injectedBgMsg = client.events.some(
        (ev) =>
          ev.type === "message_end" &&
          (ev.message as { customType?: string })?.customType === "bg-task-done",
      );
      assert.equal(injectedBgMsg, false, "Old-branch task must not inject bg-task-done into new branch");

      // Verify /tasks still lists the old-branch finished task with [other-branch] tag
      const tasksCmd = await client.sendCommand("/tasks");
      assert.equal(tasksCmd.response.success, true);
      const notifyEv = tasksCmd.events.find(
        (ev) =>
          ev.type === "extension_ui_request" &&
          ev.method === "notify" &&
          typeof ev.message === "string" &&
          ev.message.includes("[other-branch]"),
      );
      assert.ok(notifyEv, `Expected /tasks to display old-branch task with [other-branch], got ${JSON.stringify(tasksCmd.events)}`);
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });
});
