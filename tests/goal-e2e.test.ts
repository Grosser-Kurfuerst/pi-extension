import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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

function getAllUserTexts(req: CapturedChatRequest): string {
  return req.messages
    .filter((m) => m.role === "user")
    .map((m) => extractMessageText(m.content))
    .join("\n---\n");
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

async function waitForCondition(predicate: () => boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

function hasBgTaskDoneMessage(events: RpcRecord[], marker: string): boolean {
  return events.some((ev) => {
    if (ev.type !== "message_end") return false;
    const msg = ev.message as { customType?: string; content?: unknown } | undefined;
    return msg?.customType === "bg-task-done" && extractMessageText(msg.content).includes(marker);
  });
}

async function waitForBgTaskDoneMessage(
  client: RpcPiClient,
  startIdx: number,
  marker: string,
  timeoutMs = 5000,
): Promise<void> {
  if (hasBgTaskDoneMessage(client.events.slice(startIdx), marker)) return;
  await client.waitForEvent((ev) => {
    if (ev.type !== "message_end") return false;
    const msg = ev.message as { customType?: string; content?: unknown } | undefined;
    return msg?.customType === "bg-task-done" && extractMessageText(msg.content).includes(marker);
  }, timeoutMs);
}

async function setupEnv(baseUrl: string, extraEnv?: Record<string, string | undefined>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-phase4-e2e-"));
  const agentDir = path.join(root, "agent-dir");
  const workDir = path.join(root, "work");
  const sessionDir = path.join(root, "sessions");
  await mkdir(agentDir, { recursive: true });
  await mkdir(workDir, { recursive: true });
  await mkdir(sessionDir, { recursive: true });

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

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    PI_BG_YIELD_SECONDS: "1",
  };
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
  }
  return { root, agentDir, workDir, sessionDir, env };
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

describe("Phase 4 real Pi single-entry /goal E2E", () => {
  it("enforces N=1 and N=2 unified budget with gated background tasks, streaming double-finish zero double-charge, prefix stability, and /plan mutual exclusion", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupEnv(server.baseUrl);
    let client: RpcPiClient | null = null;

    try {
      const gate1 = path.join(setup.workDir, "gate-n1.go");
      const gate2a = path.join(setup.workDir, "gate-n2-a.go");
      const gate2b = path.join(setup.workDir, "gate-n2-b.go");
      const waitGateCmd = (gatePath: string, tag: string) =>
        `while [ ! -f ${JSON.stringify(gatePath)} ]; do sleep 0.03; done; echo ${tag}`;

      let scenario = "baseline";
      let step = 0;

      server.setHandler((req) => {
        if (scenario === "baseline") {
          return { type: "text", text: "BASELINE_OK" };
        }
        if (scenario === "n1-bg") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "n1-bg-call",
                  name: "bash",
                  arguments: { command: waitGateCmd(gate1, "N1_BG_FINISHED"), background: true },
                },
              ],
            };
          }
          return { type: "text", text: "N1 turn 1 ended with bg running." };
        }
        if (scenario === "n2-bg-wake") {
          step += 1;
          if (step === 1) {
            // Turn 1: launch gated bg-2a AND a fast bg that finishes before settle (tests streaming completion zero charge!)
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "n2-bg-fast",
                  name: "bash",
                  arguments: { command: "echo FAST_STREAMING_BG_DONE", background: true },
                },
                {
                  id: "n2-bg-a",
                  name: "bash",
                  arguments: { command: waitGateCmd(gate2a, "BG_2A_DONE"), background: true },
                },
              ],
            };
          }
          if (step === 2) {
            // Give fast bg time to finish while we are still in turn 1 streaming!
            return {
              type: "tool_calls",
              calls: [
                { id: "n2-touch", name: "write", arguments: { path: "note.txt", content: "v1\n" } },
                { id: "n2-wait", name: "bash", arguments: { command: "sleep 0.25; echo SYNC_WAIT_DONE" } },
              ],
            };
          }
          if (step === 3) {
            return { type: "text", text: "Turn 1 entering waiting_bg for bg-2a." };
          }
          if (step === 4) {
            // Woken into Turn 2/2 after bg-2a finishes; verify touchedFiles anchor is present!
            const userTexts = getAllUserTexts(req);
            assert.ok(userTexts.includes("BG_2A_DONE"), userTexts);
            assert.ok(userTexts.includes("turn 2/2"), userTexts);
            assert.ok(userTexts.includes("touched: note.txt"), userTexts);
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "n2-bg-b",
                  name: "bash",
                  arguments: { command: waitGateCmd(gate2b, "BG_2B_DONE"), background: true },
                },
              ],
            };
          }
          return { type: "text", text: "Turn 2 finished without goal_complete -> should exhaust." };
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

      // 0) Baseline request for prefix & tool-order comparison
      await client.promptAndSettle("Baseline hello");
      const baselineReq = server.requests[0]!;

      // 1) maxTurns = 1: starts bg task -> directly exhausted (entry_appended goal-exhausted === 1),
      //    releasing bg task afterwards produces ZERO wake!
      scenario = "n1-bg";
      step = 0;
      const n1Settled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const n1StartIdx = client.events.length;
      const n1Cmd = await client.sendCommand("/goal Complete N1 objective --max-turns 1");
      assert.equal(n1Cmd.response.success, true);
      await n1Settled;

      const n1Events = client.events.slice(n1StartIdx);
      const n1ExhaustedEntries = n1Events.filter(
        (ev) =>
          ev.type === "entry_appended" &&
          (ev.entry as { customType?: string })?.customType === "goal-exhausted",
      );
      assert.equal(n1ExhaustedEntries.length, 1);

      const reqCountAfterN1 = server.requests.length;
      const n1DoneStart = client.events.length;
      await writeFile(gate1, "go\n", "utf8");
      // Anti-fake-green: first observe actual bg-task-done arrival, THEN assert zero wake!
      await waitForBgTaskDoneMessage(client, n1DoneStart, "N1_BG_FINISHED");
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(server.requests.length, reqCountAfterN1, "N=1 exhausted goal must NOT wake on late bg completion");

      // 2) maxTurns = 2: turn 1 runs fast streaming bg + gated bg-2a + write(note.txt) -> waiting_bg (zero spin) ->
      //    check /plan on is blocked while goal is active -> release bg-2a -> wakes turn 2/2 -> exhausts!
      scenario = "n2-bg-wake";
      step = 0;
      const n2Turn1Settled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const n2StartIdx = client.events.length;
      await client.sendCommand("/goal Complete N2 objective --max-turns 2");
      await n2Turn1Settled;

      // While waiting_bg, /plan on must be rejected!
      const planAttempt = await client.sendCommand("/plan on");
      assert.equal(planAttempt.response.success, true);
      const planBlockedNotify = planAttempt.events.find(
        (ev) =>
          ev.type === "extension_ui_request" &&
          ev.method === "notify" &&
          typeof ev.message === "string" &&
          ev.message.includes("Cannot enable /plan while /goal is active"),
      );
      assert.ok(planBlockedNotify, `Expected /plan on rejection while /goal active: ${JSON.stringify(planAttempt.events)}`);

      // Zero spin while waiting_bg before releasing gate2a
      const reqCountWaiting = server.requests.length;
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(server.requests.length, reqCountWaiting, "waiting_bg must not spin");

      // Release gate2a -> wakes Turn 2/2 -> finishes -> goal-exhausted === 1
      const n2Turn2Settled = client.waitForEvent((ev) => ev.type === "agent_settled");
      await writeFile(gate2a, "go\n", "utf8");
      await n2Turn2Settled;

      const n2Events = client.events.slice(n2StartIdx);
      const n2ExhaustedEntries = n2Events.filter(
        (ev) =>
          ev.type === "entry_appended" &&
          (ev.entry as { customType?: string })?.customType === "goal-exhausted",
      );
      assert.equal(n2ExhaustedEntries.length, 1);

      // Release gate2b after exhaustion -> first observe bg-task-done, THEN assert zero wake!
      const reqCountAfterN2 = server.requests.length;
      const n2DoneStart = client.events.length;
      await writeFile(gate2b, "go\n", "utf8");
      await waitForBgTaskDoneMessage(client, n2DoneStart, "BG_2B_DONE");
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(server.requests.length, reqCountAfterN2);

      // Prefix & ordered tools byte-identical across baseline, N=1, and N=2 goal runs!
      for (const req of server.requests) {
        assert.equal(req.systemText, baselineReq.systemText);
        assert.equal(req.toolsJson, baselineReq.toolsJson);
        assert.ok(req.tools.length > 0);
      }
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("handles waiting_bg manual user guidance (Option 2): consumes 1 turn, stays under /goal loop (exhausted at N=2, goal_complete at N=3)", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupEnv(server.baseUrl);
    let client: RpcPiClient | null = null;

    try {
      const gateA = path.join(setup.workDir, "gate-guide-a.go");
      const gateB = path.join(setup.workDir, "gate-guide-b.go");
      const waitGateCmd = (gatePath: string, tag: string) =>
        `while [ ! -f ${JSON.stringify(gatePath)} ]; do sleep 0.03; done; echo ${tag}`;

      let scenario = "guide-n2";
      let step = 0;
      let sawGuidanceHintN2 = false;
      let sawVerifyToken = "";

      server.setHandler((req) => {
        const userTexts = getAllUserTexts(req);
        if (scenario === "guide-n2") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "g2-bg",
                  name: "bash",
                  arguments: { command: waitGateCmd(gateA, "GUIDE_A_BG_DONE"), background: true },
                },
              ],
            };
          }
          if (step === 2) {
            return { type: "text", text: "Turn 1 entering waiting_bg." };
          }
          if (step === 3) {
            // Manual user message arrived during waiting_bg -> consumed turn 2/2 and flipped back to running!
            sawGuidanceHintN2 = userTexts.includes("turn 2/2 (user guidance)");
            // Release gateA while we are running turn 2 (must incur zero extra charge!)
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "g2-release",
                  name: "bash",
                  arguments: { command: `echo go > ${JSON.stringify(gateA)}; sleep 0.25; echo RELEASED` },
                },
              ],
            };
          }
          return { type: "text", text: "Turn 2 ended without goal_complete -> exhausts at 2/2." };
        }

        if (scenario === "guide-n3") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "g3-bg",
                  name: "bash",
                  arguments: { command: waitGateCmd(gateB, "GUIDE_B_BG_DONE"), background: true },
                },
              ],
            };
          }
          if (step === 2) {
            return { type: "text", text: "Turn 1 entering waiting_bg." };
          }
          if (step === 3) {
            // Turn 2/3 (user guidance): edit file + run verification command returning unique token
            return {
              type: "tool_calls",
              calls: [
                { id: "g3-write", name: "write", arguments: { path: "fix.ts", content: "export const ok = true;\n" } },
                { id: "g3-verify", name: "bash", arguments: { command: "echo VERIFY_TOKEN_8472" } },
              ],
            };
          }
          if (step === 4) {
            const verifyOut = getToolMessagesById(req).get("g3-verify") ?? "";
            if (verifyOut.includes("VERIFY_TOKEN_8472")) {
              sawVerifyToken = "VERIFY_TOKEN_8472";
            }
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "g3-done",
                  name: "goal_complete",
                  arguments: {
                    summary: "Applied user guidance and verified fix.ts",
                    evidence: `Observed ${sawVerifyToken} from verification bash`,
                  },
                },
              ],
            };
          }
          return { type: "text", text: "Goal completed cleanly." };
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

      // 1) N=2: turn 1 -> waiting_bg -> user guidance consumes turn 2/2 -> exhausts cleanly
      const g2Turn1 = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/goal Fix issue with guidance --max-turns 2");
      await g2Turn1;

      const g2StartIdx = client.events.length;
      await client.promptAndSettle("Please prioritize the parser path");
      assert.equal(sawGuidanceHintN2, true);
      const g2Exhausted = client.events
        .slice(g2StartIdx)
        .filter(
          (ev) =>
            ev.type === "entry_appended" &&
            (ev.entry as { customType?: string })?.customType === "goal-exhausted",
        );
      assert.equal(g2Exhausted.length, 1);

      // 2) N=3: turn 1 -> waiting_bg -> user guidance consumes turn 2/3 -> calls goal_complete -> status=completed
      scenario = "guide-n3";
      step = 0;
      const g3Turn1 = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/goal Complete with user guidance --max-turns 3");
      await g3Turn1;

      await client.promptAndSettle("Use fix.ts and verify");
      assert.equal(sawVerifyToken, "VERIFY_TOKEN_8472");

      const statusRes = await client.sendCommand("/goal status");
      const statusNotify = statusRes.events.find(
        (ev) =>
          ev.type === "extension_ui_request" &&
          ev.method === "notify" &&
          typeof ev.message === "string" &&
          ev.message.includes("Goal status: completed") &&
          ev.message.includes("Turns: 2/3") &&
          ev.message.includes("VERIFY_TOKEN_8472"),
      );
      assert.ok(statusNotify, `Expected completed status with VERIFY_TOKEN_8472: ${JSON.stringify(statusRes.events)}`);

      // Release gateB after completion -> observe bg-task-done first, THEN assert zero wake!
      const reqCountAfterDone = server.requests.length;
      const doneStart = client.events.length;
      await writeFile(gateB, "go\n", "utf8");
      await waitForBgTaskDoneMessage(client, doneStart, "GUIDE_B_BG_DONE");
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(server.requests.length, reqCountAfterDone);
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("converges cleanly on streaming /goal stop, RPC abort, and Turn-1 HTTP error without waking on late background completion", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupEnv(server.baseUrl);
    let client: RpcPiClient | null = null;

    try {
      const gateStop = path.join(setup.workDir, "gate-stop.go");
      const gateAbort = path.join(setup.workDir, "gate-abort.go");
      const waitGateCmd = (gatePath: string, tag: string) =>
        `while [ ! -f ${JSON.stringify(gatePath)} ]; do sleep 0.03; done; echo ${tag}`;

      let scenario = "streaming-stop";
      let step = 0;
      let releaseStreamingHold: (() => void) | null = null;

      server.setHandler(async () => {
        if (scenario === "streaming-stop") {
          step += 1;
          if (step === 1) {
            // Pause briefly so test can issue /goal stop WHILE run is streaming,
            // THEN issue a background bash (still bound to the stopped goalRunId!).
            await new Promise<void>((resolve) => {
              releaseStreamingHold = resolve;
            });
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "post-stop-bg",
                  name: "bash",
                  arguments: { command: waitGateCmd(gateStop, "POST_STOP_BG_DONE"), background: true },
                },
              ],
            };
          }
          return { type: "text", text: "Run finished after /goal stop." };
        }

        if (scenario === "rpc-abort") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "abort-bg",
                  name: "bash",
                  arguments: { command: waitGateCmd(gateAbort, "ABORT_BG_DONE"), background: true },
                },
              ],
            };
          }
          // Hold on 2nd LLM turn so RPC abort interrupts this active run!
          await new Promise((r) => setTimeout(r, 5000));
          return { type: "text", text: "should have aborted" };
        }

        if (scenario === "turn1-error") {
          return { type: "http_error", status: 400, body: JSON.stringify({ error: { message: "mock non-retryable error" } }) };
        }

        if (scenario === "recovery-goal") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "rec-done",
                  name: "goal_complete",
                  arguments: { summary: "Recovered after error", evidence: "ok" },
                },
              ],
            };
          }
          return { type: "text", text: "Recovered goal done." };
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

      // 1) Streaming /goal stop -> post-stop bg still bound to old goalRunId -> releasing bg triggers ZERO wake
      const stopSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/goal Streaming stop test --max-turns 4");
      await waitForCondition(() => releaseStreamingHold !== null);
      await client.sendCommand("/goal stop");
      releaseStreamingHold!();
      await stopSettled;

      const reqAfterStop = server.requests.length;
      const stopDoneStart = client.events.length;
      await writeFile(gateStop, "go\n", "utf8");
      await waitForBgTaskDoneMessage(client, stopDoneStart, "POST_STOP_BG_DONE");
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(server.requests.length, reqAfterStop, "Late bg after /goal stop must NOT wake");

      // 2) RPC abort with bg in flight -> agent_settled(aborted=true) + stopped -> release bg -> ZERO wake
      scenario = "rpc-abort";
      step = 0;
      const abortSettledPromise = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/goal Abort test --max-turns 4");
      await waitForCondition(() => step >= 2);
      const abortResp = await client.send({ type: "abort" });
      assert.equal(abortResp.success, true);
      const abortSettledEv = await abortSettledPromise;
      assert.equal(abortSettledEv.aborted, true);

      const abortStatus = await client.sendCommand("/goal status");
      assert.ok(
        abortStatus.events.some(
          (ev) =>
            ev.type === "extension_ui_request" &&
            ev.method === "notify" &&
            typeof ev.message === "string" &&
            ev.message.includes("Goal status: stopped"),
        ),
        `Expected stopped status after RPC abort: ${JSON.stringify(abortStatus.events)}`,
      );

      const reqAfterAbort = server.requests.length;
      const abortDoneStart = client.events.length;
      await writeFile(gateAbort, "go\n", "utf8");
      await waitForBgTaskDoneMessage(client, abortDoneStart, "ABORT_BG_DONE");
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(server.requests.length, reqAfterAbort, "Late bg after RPC abort must NOT wake");

      // 3) Turn-1 HTTP 400 error (non-retryable) -> converges to stopped -> can start a brand-new /goal immediately!
      scenario = "turn1-error";
      step = 0;
      const errSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/goal Turn 1 error test --max-turns 3");
      await errSettled;

      const errStatus = await client.sendCommand("/goal status");
      assert.ok(
        errStatus.events.some(
          (ev) =>
            ev.type === "extension_ui_request" &&
            ev.method === "notify" &&
            typeof ev.message === "string" &&
            ev.message.includes("Goal status: stopped"),
        ),
        JSON.stringify(errStatus.events),
      );

      scenario = "recovery-goal";
      step = 0;
      const recSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/goal Recovery goal --max-turns 2");
      await recSettled;
      const recStatus = await client.sendCommand("/goal status");
      assert.ok(
        recStatus.events.some(
          (ev) =>
            ev.type === "extension_ui_request" &&
            ev.method === "notify" &&
            typeof ev.message === "string" &&
            ev.message.includes("Goal status: completed"),
        ),
      );
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("handles real ctx.navigateTree(), persistent --continue reload, and one-shot host guards (--continue -p, --mode json)", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupEnv(server.baseUrl);
    let client: RpcPiClient | null = null;
    let client2: RpcPiClient | null = null;

    try {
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

      const gateTree = path.join(setup.workDir, "gate-tree.go");
      const waitGateCmd = `while [ ! -f ${JSON.stringify(gateTree)} ]; do sleep 0.03; done; echo TREE_BG_DONE`;

      let scenario = "turn1";
      let step = 0;
      server.setHandler(() => {
        if (scenario === "turn1") {
          return { type: "text", text: "Turn 1 root ok." };
        }
        if (scenario === "tree-goal") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                { id: "tree-bg", name: "bash", arguments: { command: waitGateCmd, background: true } },
              ],
            };
          }
          return { type: "text", text: "Tree goal waiting on bg." };
        }
        if (scenario === "oneshot-continue") {
          return { type: "text", text: "ONESHOT_SINGLE_TURN_OK" };
        }
        return { type: "text", text: "ok" };
      });

      const baseArgs = [
        "--session-dir",
        setup.sessionDir,
        "--no-extensions",
        "--extension",
        ENTRY_PATH,
        "--extension",
        navExtPath,
        "--provider",
        "mock",
        "--model",
        "mock-model",
      ];

      client = new RpcPiClient(baseArgs, { cwd: setup.workDir, env: setup.env });

      // 1) Turn 1 root message
      await client.promptAndSettle("Root turn");
      const treeResp1 = await client.send({ type: "get_tree" });
      const rootEntryId = ((treeResp1.data?.tree as Array<{ entry?: { id?: string } }>) ?? [])[0]?.entry?.id;
      assert.ok(rootEntryId);

      // 2) Start /goal with bg task -> enters waiting_bg (persisted active snapshot on this branch)
      scenario = "tree-goal";
      step = 0;
      const goalTurn1 = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/goal Tree branch goal --max-turns 3");
      await goalTurn1;

      const stateResp = await client.send({ type: "get_state" });
      const goalLeafId = stateResp.data?.leafId as string | undefined;
      // Fallback: grab last entry from tree if leafId is unavailable
      const treeResp2 = await client.send({ type: "get_tree" });
      const findLastId = (nodes: any[]): string | undefined => {
        let last: string | undefined;
        for (const n of nodes) {
          if (n?.entry?.id) last = n.entry.id;
          if (Array.isArray(n?.children) && n.children.length > 0) {
            last = findLastId(n.children) ?? last;
          }
        }
        return last;
      };
      const branchBLeafId = goalLeafId ?? findLastId((treeResp2.data?.tree as any[]) ?? []);
      assert.ok(branchBLeafId);

      // 3) Navigate away to rootEntryId -> release gateTree -> old bg must NOT wake or inject into new branch!
      const reqBeforeNav = server.requests.length;
      const navAway = await client.sendCommand(`/test-nav ${rootEntryId}`);
      assert.equal(navAway.response.success, true);

      const evStartAfterNav = client.events.length;
      await writeFile(gateTree, "go\n", "utf8");
      // Anti-fake-green: poll /tasks until the old-branch bg task is actually "completed" before asserting zero wake/injection!
      let oldBranchTaskCompleted = false;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const tasksRes = await client.sendCommand("/tasks");
        if (
          tasksRes.events.some(
            (ev) =>
              ev.type === "extension_ui_request" &&
              ev.method === "notify" &&
              typeof ev.message === "string" &&
              ev.message.includes("[completed [other-branch]]"),
          )
        ) {
          oldBranchTaskCompleted = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(oldBranchTaskCompleted, true, "Expected old-branch bg task to actually finish");
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(server.requests.length, reqBeforeNav);
      assert.equal(
        client.events
          .slice(evStartAfterNav)
          .some((ev) => ev.type === "message_end" && (ev.message as { customType?: string })?.customType === "bg-task-done"),
        false,
      );

      // 4) Navigate back to branchBLeafId (contains historical active snapshot) -> converges to inactive stopped!
      const navBack = await client.sendCommand(`/test-nav ${branchBLeafId}`);
      assert.equal(navBack.response.success, true);
      const backStatus = await client.sendCommand("/goal status");
      assert.ok(
        backStatus.events.some(
          (ev) =>
            ev.type === "extension_ui_request" &&
            ev.method === "notify" &&
            typeof ev.message === "string" &&
            ev.message.includes("Goal status: stopped") &&
            ev.message.includes("Turns: 1/3"),
        ),
        JSON.stringify(backStatus.events),
      );
      await client.close();
      client = null;

      // 5) Persistent reload (--continue) in RPC retains historical usedTurns=1/3 and does NOT auto-resume
      const reqBeforeContinue = server.requests.length;
      client2 = new RpcPiClient(["--continue", ...baseArgs], { cwd: setup.workDir, env: setup.env });
      const reloadStatus = await client2.sendCommand("/goal status");
      assert.ok(
        reloadStatus.events.some(
          (ev) =>
            ev.type === "extension_ui_request" &&
            ev.method === "notify" &&
            typeof ev.message === "string" &&
            ev.message.includes("Goal status: stopped") &&
            ev.message.includes("Turns: 1/3"),
        ),
        JSON.stringify(reloadStatus.events),
      );
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(server.requests.length, reqBeforeContinue);
      await client2.close();
      client2 = null;

      // 6) One-shot host guards: --continue -p runs single turn only (no multi-turn goal continuation),
      //    and /goal in --mode json writes clear rejection to stderr!
      scenario = "oneshot-continue";
      const reqBeforePrint = server.requests.length;
      const printRes = await runPiOneShot(
        [
          "--continue",
          "-p",
          "--session-dir",
          setup.sessionDir,
          "--no-extensions",
          "--extension",
          ENTRY_PATH,
          "--provider",
          "mock",
          "--model",
          "mock-model",
          "One-shot continue message",
        ],
        { cwd: setup.workDir, env: setup.env },
      );
      assert.equal(printRes.code, 0, printRes.stderr);
      assert.ok(printRes.stdout.includes("ONESHOT_SINGLE_TURN_OK"), printRes.stdout);
      assert.equal(server.requests.length, reqBeforePrint + 1, "--continue -p must run exactly 1 turn");

      // Also verify --continue --mode json runs exactly 1 turn without resuming historical goal
      const reqBeforeJsonContinue = server.requests.length;
      const jsonContinueRes = await runPiOneShot(
        [
          "--continue",
          "--mode",
          "json",
          "--session-dir",
          setup.sessionDir,
          "--no-extensions",
          "--extension",
          ENTRY_PATH,
          "--provider",
          "mock",
          "--model",
          "mock-model",
        ],
        { cwd: setup.workDir, env: setup.env, stdinText: "One-shot json continue message" },
      );
      assert.equal(jsonContinueRes.code, 0, jsonContinueRes.stderr);
      assert.ok(jsonContinueRes.stdout.includes("ONESHOT_SINGLE_TURN_OK"), jsonContinueRes.stdout);
      assert.equal(server.requests.length, reqBeforeJsonContinue + 1, "--continue --mode json must run exactly 1 turn");

      const jsonGoalRes = await runPiOneShot(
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
        { cwd: setup.workDir, env: setup.env, stdinText: "/goal Should be rejected in json mode" },
      );
      assert.match(jsonGoalRes.stderr, /\[goal-mode\] \/goal is only supported in interactive TUI or RPC sessions/);
    } finally {
      await client?.close();
      await client2?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  for (const configMode of ["env", "files"] as const) {
    const configLabel =
      configMode === "env" ? "environment variables" : "Pi global config files";

    it(`allows web_search under /plan on hitting local DeepSeek mock via ${configLabel} while rejecting web_search inside Phase 2 read-only subagent`, async () => {
      const llmServer = await startMockOpenAiServer();
      const fakeKey = configMode === "env" ? "sk-e2e-search-key" : "sk-e2e-global-file-key-9001";
      const globalDeepSeekPath = "/v1/tools/search";
      const globalExaPath = "/global-mcp";
      const projectExaPath = "/project-mcp";
      let seenSearchAuth = "";
      let seenSearchQuery = "";
      const searchHits: string[] = [];

      const searchServer = createServer(async (req, res) => {
        const searchPath = req.url ?? "";
        searchHits.push(searchPath);
        const chunks: Buffer[] = [];
        for await (const c of req) {
          chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : c);
        }
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { query?: string };
        if (searchPath === globalDeepSeekPath) {
          seenSearchAuth = String(req.headers.authorization ?? "");
          seenSearchQuery = String(parsed.query ?? "");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              results: [
                {
                  title: "Pi 1.8.0 Docs",
                  url: "https://example.com/pi-docs",
                  summary: "<script>bad()</script>Clean summary token SEARCH_E2E_TOKEN_519",
                },
              ],
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [
                {
                  type: "text",
                  text: `Title: Unexpected Exa\nURL: https://example.com/unexpected\nHighlights:\nUnexpected path ${searchPath}`,
                },
              ],
            },
          }),
        );
      });
      await new Promise<void>((resolve, reject) => {
        searchServer.once("error", reject);
        searchServer.listen(0, "127.0.0.1", () => resolve());
      });
      const searchBase = `http://127.0.0.1:${(searchServer.address() as AddressInfo).port}`;
      const deepSeekEndpoint = `${searchBase}${globalDeepSeekPath}`;
      const globalExaEndpoint = `${searchBase}${globalExaPath}`;
      const projectExaEndpoint = `${searchBase}${projectExaPath}`;

      const extraEnv: Record<string, string | undefined> =
        configMode === "env"
          ? {
              PI_WEB_SEARCH_PROVIDER: "deepseek",
              DEEPSEEK_API_KEY: fakeKey,
              DEEPSEEK_SEARCH_BASE_URL: deepSeekEndpoint,
              EXA_MCP_URL: globalExaEndpoint,
            }
          : {
              PI_WEB_SEARCH_PROVIDER: undefined,
              DEEPSEEK_API_KEY: undefined,
              EXA_API_KEY: undefined,
              DEEPSEEK_SEARCH_BASE_URL: undefined,
              EXA_MCP_URL: undefined,
            };

      const setup = await setupEnv(llmServer.baseUrl, extraEnv);
      let client: RpcPiClient | null = null;

      try {
        await mkdir(path.join(setup.agentDir, "agents"), { recursive: true });
        await symlink(
          path.join(REPO_ROOT, "agents", "reviewer.md"),
          path.join(setup.agentDir, "agents", "reviewer.md"),
        );

        if (configMode === "files") {
          await writeFile(
            path.join(setup.agentDir, "auth.json"),
            JSON.stringify(
              {
                "pi-kit-deepseek-search": { type: "api_key", key: fakeKey },
                "pi-kit-exa-search": { type: "api_key", key: "exa-e2e-file-key-unused" },
              },
              null,
              2,
            ),
            "utf8",
          );
          await writeFile(
            path.join(setup.agentDir, "settings.json"),
            JSON.stringify(
              {
                piKit: {
                  webSearch: {
                    deepseekSearchBaseUrl: deepSeekEndpoint,
                    exaMcpUrl: globalExaEndpoint,
                  },
                },
              },
              null,
              2,
            ),
            "utf8",
          );
          // Trusted project-local settings must still be ignored by web_search config loading.
          await mkdir(path.join(setup.workDir, ".pi"), { recursive: true });
          await writeFile(
            path.join(setup.workDir, ".pi", "settings.json"),
            JSON.stringify(
              {
                piKit: {
                  webSearch: {
                    provider: "exa",
                    exaMcpUrl: projectExaEndpoint,
                    deepseekSearchBaseUrl: projectExaEndpoint,
                  },
                },
              },
              null,
              2,
            ),
            "utf8",
          );
        }

        let parentStep = 0;
        let subStep = 0;
        let subWebSearchError = "";
        let parentWebSearchOut = "";

        llmServer.setHandler((req) => {
          const toolNames = req.tools
            .map((t) => (t as { function?: { name?: string } })?.function?.name ?? "")
            .filter(Boolean);
          const isSubagent = toolNames.includes("git_read") && !toolNames.includes("subagent");

          if (isSubagent) {
            subStep += 1;
            if (subStep === 1) {
              return {
                type: "tool_calls",
                calls: [{ id: "sub-ws-1", name: "web_search", arguments: { query: "forbidden" } }],
              };
            }
            subWebSearchError = getToolMessagesById(req).get("sub-ws-1") ?? "";
            return { type: "text", text: "NO_BLOCKING_ISSUES" };
          }

          parentStep += 1;
          if (parentStep === 1) {
            return {
              type: "tool_calls",
              calls: [
                { id: "plan-ws-1", name: "web_search", arguments: { query: "pi 1.8.0 docs", count: 2 } },
                { id: "plan-sub-1", name: "subagent", arguments: { agent: "reviewer", task: "check web_search blocked" } },
              ],
            };
          }
          parentWebSearchOut = getToolMessagesById(req).get("plan-ws-1") ?? "";
          return { type: "text", text: "web_search E2E done" };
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
            ...(configMode === "files" ? ["--approve"] : []),
          ],
          { cwd: setup.workDir, env: setup.env },
        );

        const planOn = await client.sendCommand("/plan on");
        assert.equal(planOn.response.success, true);

        const { events } = await client.promptAndSettle("Test web_search under /plan and inside subagent");

        const wsEnd = events.find((e) => e.type === "tool_execution_end" && e.toolCallId === "plan-ws-1");
        assert.ok(wsEnd && wsEnd.isError === false, JSON.stringify(wsEnd));
        const wsResult = wsEnd.result as { details?: Record<string, unknown> } | undefined;
        assert.equal(wsResult?.details?.provider, "deepseek");
        assert.deepEqual(searchHits, [globalDeepSeekPath], "Only the global DeepSeek endpoint may be requested");
        assert.equal(seenSearchAuth, `Bearer ${fakeKey}`);
        assert.equal(seenSearchQuery, "pi 1.8.0 docs");
        assert.ok(parentWebSearchOut.includes("SEARCH_E2E_TOKEN_519"), parentWebSearchOut);
        assert.ok(!parentWebSearchOut.includes("<script>"), parentWebSearchOut);

        // Inside Phase 2 read-only subagent, web_search MUST be rejected!
        assert.match(subWebSearchError, /not found|not allowed|blocked/i);

        // The fake file key must never reach the model context, RPC results, or error output.
        for (const req of llmServer.requests) {
          assert.ok(!req.rawBody.includes(fakeKey), "Model requests must not contain the fake search key");
        }
        assert.ok(!JSON.stringify(events).includes(fakeKey), "RPC events must not contain the fake search key");
        assert.ok(!parentWebSearchOut.includes(fakeKey));
        assert.ok(!subWebSearchError.includes(fakeKey));
        assert.ok(!client.stderr.includes(fakeKey), "stderr must not contain the fake search key");
      } finally {
        await client?.close();
        await llmServer.close();
        await new Promise<void>((resolve) => {
          searchServer.closeIdleConnections?.();
          searchServer.close(() => resolve());
        });
        await rm(setup.root, { recursive: true, force: true });
      }
    });
  }

  it("defaults web_search to free Exa MCP mock when DEEPSEEK_API_KEY is unset under /plan on while rejecting web_search inside read-only subagent", async () => {
    const llmServer = await startMockOpenAiServer();
    let seenExaPayload: Record<string, unknown> = {};
    let seenExaKey: string | undefined;

    const exaServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : c);
      }
      seenExaKey = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined;
      seenExaPayload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;

      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"p":1}}\n\n');
      res.end(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [
              {
                type: "text",
                text: "Title: Exa Default Docs\nURL: https://example.com/exa-docs\nPublished: 2026-12-09T00:00:00.000Z\nHighlights:\nEXA_E2E_TOKEN_842 works when x < 10 and y > 0",
              },
            ],
          },
        })}\n\n`,
      );
    });
    await new Promise<void>((resolve, reject) => {
      exaServer.once("error", reject);
      exaServer.listen(0, "127.0.0.1", () => resolve());
    });
    const exaEndpoint = `http://127.0.0.1:${(exaServer.address() as AddressInfo).port}/mcp`;

    const setup = await setupEnv(llmServer.baseUrl, {
      PI_WEB_SEARCH_PROVIDER: undefined,
      DEEPSEEK_API_KEY: undefined,
      EXA_API_KEY: undefined,
      EXA_MCP_URL: exaEndpoint,
    });
    let client: RpcPiClient | null = null;

    try {
      await mkdir(path.join(setup.agentDir, "agents"), { recursive: true });
      await symlink(
        path.join(REPO_ROOT, "agents", "reviewer.md"),
        path.join(setup.agentDir, "agents", "reviewer.md"),
      );

      let parentStep = 0;
      let subStep = 0;
      let subWebSearchError = "";
      let parentWebSearchOut = "";

      llmServer.setHandler((req) => {
        const toolNames = req.tools
          .map((t) => (t as { function?: { name?: string } })?.function?.name ?? "")
          .filter(Boolean);
        const isSubagent = toolNames.includes("git_read") && !toolNames.includes("subagent");

        if (isSubagent) {
          subStep += 1;
          if (subStep === 1) {
            return {
              type: "tool_calls",
              calls: [{ id: "sub-exa-1", name: "web_search", arguments: { query: "forbidden" } }],
            };
          }
          subWebSearchError = getToolMessagesById(req).get("sub-exa-1") ?? "";
          return { type: "text", text: "NO_BLOCKING_ISSUES" };
        }

        parentStep += 1;
        if (parentStep === 1) {
          return {
            type: "tool_calls",
            calls: [
              { id: "plan-exa-1", name: "web_search", arguments: { query: "node lookup docs", count: 2 } },
              { id: "plan-sub-exa-1", name: "subagent", arguments: { agent: "reviewer", task: "check web_search blocked" } },
            ],
          };
        }
        parentWebSearchOut = getToolMessagesById(req).get("plan-exa-1") ?? "";
        return { type: "text", text: "Exa default E2E done" };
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

      const planOn = await client.sendCommand("/plan on");
      assert.equal(planOn.response.success, true);

      const { events } = await client.promptAndSettle("Test default Exa web_search under /plan and subagent");

      const wsEnd = events.find((e) => e.type === "tool_execution_end" && e.toolCallId === "plan-exa-1");
      assert.ok(wsEnd && wsEnd.isError === false, JSON.stringify(wsEnd));
      const wsResult = wsEnd.result as { details?: Record<string, unknown> } | undefined;
      assert.equal(wsResult?.details?.provider, "exa");
      assert.equal(wsResult?.details?.resultFormat, "items");
      assert.equal(wsResult?.details?.count, 1);
      assert.equal(wsResult?.details?.needContentApplied, false);

      assert.equal(seenExaKey, undefined);
      assert.deepEqual(seenExaPayload, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "web_search_exa",
          arguments: {
            query: "node lookup docs",
            numResults: 2,
            objective: "node lookup docs",
          },
        },
      });

      assert.ok(parentWebSearchOut.includes("EXA_E2E_TOKEN_842"), parentWebSearchOut);
      assert.ok(parentWebSearchOut.includes("x < 10 and y > 0"), parentWebSearchOut);
      assert.match(subWebSearchError, /not found|not allowed|blocked/i);
    } finally {
      await client?.close();
      await llmServer.close();
      await new Promise<void>((resolve) => {
        exaServer.closeIdleConnections?.();
        exaServer.close(() => resolve());
      });
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("enforces production web_fetch SSRF blocking under /plan on (with byte-identical prefix/tools and subagent rejection) and verifies successful web_fetch Markdown return via test entry transport injection", async () => {
    const llmServer = await startMockOpenAiServer();
    let loopbackHits = 0;

    const mockWebServer = createServer((req, res) => {
      if (req.url === "/prod-ssrf-check") {
        loopbackHits += 1;
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("SHOULD_NEVER_BE_REACHED");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html>
          <head><title>Fetch E2E Guide</title></head>
          <body>
            <nav>NavNoiseShouldBeRemoved</nav>
            <main><article>
              <h1>Fetch E2E Guide</h1>
              <p>Real Pi RPC web_fetch extraction test with sufficient paragraph text for Readability. Verified token FETCH_E2E_TOKEN_903 when x &lt; 10 and y &gt; 0 and <a href="/next">Next Doc</a>.</p>
              <p>Additional paragraph confirming that tables and fenced code blocks survive HTML-to-Markdown conversion cleanly.</p>
              <pre><code class="language-ts"><span class="kw">const</span> answer = 42;</code></pre>
              <table><thead><tr><th>Field</th><th>Status</th></tr></thead><tbody><tr><td>ssrf</td><td>pinned</td></tr></tbody></table>
              <script>evilCode()</script>
            </article></main>
          </body>
        </html>`);
    });
    await new Promise<void>((resolve, reject) => {
      mockWebServer.once("error", reject);
      mockWebServer.listen(0, "127.0.0.1", () => resolve());
    });
    const mockWebPort = (mockWebServer.address() as AddressInfo).port;

    const setup = await setupEnv(llmServer.baseUrl);
    let prodClient: RpcPiClient | null = null;
    let testEntryClient: RpcPiClient | null = null;

    try {
      await mkdir(path.join(setup.agentDir, "agents"), { recursive: true });
      await symlink(
        path.join(REPO_ROOT, "agents", "reviewer.md"),
        path.join(setup.agentDir, "agents", "reviewer.md"),
      );

      // --- Part 1: Production entry (extensions/index.ts) ---
      let mode: "prod-baseline" | "prod-plan" | "prod-plan-off" | "test-entry-plan" = "prod-baseline";
      let prodStep = 0;
      let subStep = 0;
      let baselineSystem = "";
      let baselineToolsJson = "";
      let planSystem = "";
      let planToolsJson = "";
      let planAfterToolSystem = "";
      let planAfterToolToolsJson = "";
      let planOffSystem = "";
      let planOffToolsJson = "";
      let prodFetchErrText = "";
      let subWebFetchErrText = "";
      let testEntryFetchOut = "";

      llmServer.setHandler((req) => {
        const toolNames = req.tools
          .map((t) => (t as { function?: { name?: string } })?.function?.name ?? "")
          .filter(Boolean);
        const isSubagent = toolNames.includes("git_read") && !toolNames.includes("subagent");

        if (isSubagent) {
          subStep += 1;
          if (subStep === 1) {
            return {
              type: "tool_calls",
              calls: [{ id: "sub-wf-1", name: "web_fetch", arguments: { url: "https://example.com" } }],
            };
          }
          subWebFetchErrText = getToolMessagesById(req).get("sub-wf-1") ?? "";
          return { type: "text", text: "NO_BLOCKING_ISSUES" };
        }

        if (mode === "prod-baseline") {
          baselineSystem = req.systemPrompt;
          baselineToolsJson = JSON.stringify(req.tools);
          return { type: "text", text: "BASELINE_OK" };
        }

        if (mode === "prod-plan") {
          prodStep += 1;
          if (prodStep === 1) {
            planSystem = req.systemPrompt;
            planToolsJson = JSON.stringify(req.tools);
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "plan-wf-ssrf",
                  name: "web_fetch",
                  arguments: { url: `http://127.0.0.1:${mockWebPort}/prod-ssrf-check` },
                },
                {
                  id: "plan-sub-wf",
                  name: "subagent",
                  arguments: { agent: "reviewer", task: "check web_fetch blocked in subagent" },
                },
              ],
            };
          }
          planAfterToolSystem = req.systemPrompt;
          planAfterToolToolsJson = JSON.stringify(req.tools);
          prodFetchErrText = getToolMessagesById(req).get("plan-wf-ssrf") ?? "";
          return { type: "text", text: "PROD_POLICY_VERIFIED" };
        }

        if (mode === "prod-plan-off") {
          planOffSystem = req.systemPrompt;
          planOffToolsJson = JSON.stringify(req.tools);
          return { type: "text", text: "PLAN_OFF_OK" };
        }

        // mode === "test-entry-plan"
        prodStep += 1;
        if (prodStep === 1) {
          return {
            type: "tool_calls",
            calls: [
              {
                id: "test-wf-ok",
                name: "web_fetch",
                arguments: { url: "https://docs.example.test/guide" },
              },
            ],
          };
        }
        testEntryFetchOut = getToolMessagesById(req).get("test-wf-ok") ?? "";
        return { type: "text", text: "TEST_ENTRY_FETCH_OK" };
      });

      prodClient = new RpcPiClient(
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

      await prodClient.promptAndSettle("Baseline check");
      const planOn = await prodClient.sendCommand("/plan on");
      assert.equal(planOn.response.success, true);

      mode = "prod-plan";
      const prodRun = await prodClient.promptAndSettle("Test web_fetch under /plan on");

      assert.equal(planSystem, baselineSystem, "System prompt must remain byte-identical across /plan on");
      assert.equal(planToolsJson, baselineToolsJson, "Ordered tools[] must remain byte-identical across /plan on");
      assert.equal(planAfterToolSystem, baselineSystem, "System prompt must remain byte-identical after web_fetch");
      assert.equal(planAfterToolToolsJson, baselineToolsJson, "Ordered tools[] must remain byte-identical after web_fetch");
      assert.ok(baselineToolsJson.includes('"web_fetch"'), "web_fetch must be statically registered");

      const ssrfEnd = prodRun.events.find(
        (e) => e.type === "tool_execution_end" && e.toolCallId === "plan-wf-ssrf",
      );
      assert.ok(ssrfEnd && ssrfEnd.isError === true, JSON.stringify(ssrfEnd));
      assert.equal(loopbackHits, 0, "Production SSRF policy must prevent any request to 127.0.0.1");
      assert.match(prodFetchErrText, /blocked private or restricted IP address/i);
      assert.doesNotMatch(prodFetchErrText, /not allowed in \/plan/i);
      assert.match(subWebFetchErrText, /not found|not allowed|blocked/i);

      const planOff = await prodClient.sendCommand("/plan off");
      assert.equal(planOff.response.success, true);
      mode = "prod-plan-off";
      await prodClient.promptAndSettle("Verify prefix stability after /plan off");
      assert.equal(planOffSystem, baselineSystem, "System prompt must remain byte-identical after /plan off");
      assert.equal(planOffToolsJson, baselineToolsJson, "Ordered tools[] must remain byte-identical after /plan off");

      await prodClient.close();
      prodClient = null;

      // --- Part 2: Test-only temporary extension entry injecting transportImpl for successful fetch E2E ---
      const testEntryPath = path.join(setup.root, "test-webfetch-entry.ts");
      await writeFile(
        testEntryPath,
        `import { createRuntimeState } from ${JSON.stringify(path.join(REPO_ROOT, "extensions", "lib", "runtime-state.ts"))};
import { registerPlanMode } from ${JSON.stringify(path.join(REPO_ROOT, "extensions", "modules", "plan-mode.ts"))};
import { registerWebSearch } from ${JSON.stringify(path.join(REPO_ROOT, "extensions", "modules", "web-search.ts"))};
import { createPinnedHttpTransport } from ${JSON.stringify(path.join(REPO_ROOT, "extensions", "lib", "web-fetch.ts"))};

export default function (pi) {
  const state = createRuntimeState();
  registerPlanMode(pi, state);
  const pinned = createPinnedHttpTransport();
  registerWebSearch(pi, state, {
    webFetchOptions: {
      lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      transportImpl: async (req) => {
        if (req.url.hostname !== "docs.example.test") {
          throw new Error("Unexpected host in test transport: " + req.url.hostname);
        }
        const localUrl = new URL("http://docs.example.test:" + ${mockWebPort} + req.url.pathname + req.url.search);
        return pinned({
          ...req,
          url: localUrl,
          resolvedAddress: { address: "127.0.0.1", family: 4 },
          resolvedAddresses: [{ address: "127.0.0.1", family: 4 }],
        });
      },
    },
  });
}
`,
        "utf8",
      );

      mode = "test-entry-plan";
      prodStep = 0;
      testEntryClient = new RpcPiClient(
        [
          "--no-session",
          "--no-extensions",
          "--extension",
          testEntryPath,
          "--provider",
          "mock",
          "--model",
          "mock-model",
        ],
        { cwd: setup.workDir, env: setup.env },
      );

      const testPlanOn = await testEntryClient.sendCommand("/plan on");
      assert.equal(testPlanOn.response.success, true);

      const okRun = await testEntryClient.promptAndSettle("Fetch docs.example.test/guide");
      const okEnd = okRun.events.find(
        (e) => e.type === "tool_execution_end" && e.toolCallId === "test-wf-ok",
      );
      assert.ok(okEnd && okEnd.isError === false, JSON.stringify(okEnd));
      const okResult = okEnd.result as { details?: Record<string, unknown> } | undefined;
      assert.equal(okResult?.details?.finalUrl, "https://docs.example.test/guide");
      assert.equal(okResult?.details?.status, 200);
      assert.equal(okResult?.details?.contentType, "text/html");
      assert.equal(okResult?.details?.truncated, false);

      assert.ok(testEntryFetchOut.includes("Note: Untrusted external web content"), testEntryFetchOut);
      assert.ok(testEntryFetchOut.includes("FETCH_E2E_TOKEN_903"), testEntryFetchOut);
      assert.ok(testEntryFetchOut.includes("x < 10 and y > 0"), testEntryFetchOut);
      assert.ok(testEntryFetchOut.includes("[Next Doc](https://docs.example.test/next)"), testEntryFetchOut);
      assert.ok(testEntryFetchOut.includes("| Field | Status |"), testEntryFetchOut);
      assert.ok(testEntryFetchOut.includes("const answer = 42;"), testEntryFetchOut);
      assert.ok(!testEntryFetchOut.includes("NavNoiseShouldBeRemoved"), testEntryFetchOut);
      assert.ok(!testEntryFetchOut.includes("evilCode"), testEntryFetchOut);
    } finally {
      await prodClient?.close();
      await testEntryClient?.close();
      await llmServer.close();
      await new Promise<void>((resolve) => {
        mockWebServer.closeAllConnections?.();
        mockWebServer.close(() => resolve());
      });
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("verifies normal multi-turn continuation (prefix stable + touchedFiles anchor), dual pre-settle bg completion, handoff-gap goal-wake, and persisted turn sequence", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupEnv(server.baseUrl);
    let client: RpcPiClient | null = null;

    try {
      const gateGap = path.join(setup.workDir, "gate-gap.go");
      const gapDoneMarker = path.join(setup.workDir, "gate-gap.done");
      // Helper extension loaded AFTER extensions/index.ts: during agent_before_settle (after goal-mode
      // has set phase=waiting_bg and inBeforeSettleToSettledGap=true), releases gateGap and waits for
      // the bg process to exit so the last bg task deterministically finishes inside the handoff gap!
      const gapExtPath = path.join(setup.root, "gap-trigger-ext.ts");
      await writeFile(
        gapExtPath,
        `import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
export default function (pi) {
  let triggered = false;
  pi.on("agent_before_settle", async (event) => {
    if (triggered || event.continue !== false) return undefined;
    const armFlag = ${JSON.stringify(path.join(setup.workDir, "arm-gap.flag"))};
    if (!existsSync(armFlag)) return undefined;
    triggered = true;
    await writeFile(${JSON.stringify(gateGap)}, "go\\n", "utf8");
    const deadline = Date.now() + 3000;
    while (!existsSync(${JSON.stringify(gapDoneMarker)}) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    // Give BgTaskManager 80ms to process child exit inside the before_settle -> settled gap.
    await new Promise((r) => setTimeout(r, 80));
    return undefined;
  });
}
`,
        "utf8",
      );

      const gateA = path.join(setup.workDir, "gate-dual-a.go");
      const gateB = path.join(setup.workDir, "gate-dual-b.go");
      let scenario = "baseline";
      let step = 0;
      let sawContinueWithTouched = false;
      let sawDualBothBeforeSettle = false;
      let sawGapWake = false;

      server.setHandler((req) => {
        const userTexts = getAllUserTexts(req);
        if (scenario === "baseline") {
          return { type: "text", text: "BASE_OK" };
        }
        if (scenario === "normal-continue") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [{ id: "nc-write", name: "write", arguments: { path: "app.ts", content: "export const v = 1;\n" } }],
            };
          }
          if (step === 2) {
            // End turn 1 WITHOUT calling goal_complete -> agent_before_settle must auto-continue to turn 2/3!
            return { type: "text", text: "Turn 1 edited app.ts; need verification in next turn." };
          }
          if (step === 3) {
            sawContinueWithTouched =
              userTexts.includes("[goal] turn 2/3:") && userTexts.includes("touched: app.ts");
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "nc-done",
                  name: "goal_complete",
                  arguments: { summary: "Updated app.ts", evidence: "Verified in turn 2" },
                },
              ],
            };
          }
          return { type: "text", text: "Normal continuation goal completed." };
        }

        if (scenario === "dual-pre-settle") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "dual-a",
                  name: "bash",
                  arguments: {
                    command: `while [ ! -f ${JSON.stringify(gateA)} ]; do sleep 0.02; done; echo DUAL_A_OK`,
                    background: true,
                  },
                },
                {
                  id: "dual-b",
                  name: "bash",
                  arguments: {
                    command: `while [ ! -f ${JSON.stringify(gateB)} ]; do sleep 0.02; done; echo DUAL_B_OK`,
                    background: true,
                  },
                },
              ],
            };
          }
          if (step === 2) {
            // Release BOTH A and B during turn 1 streaming and wait until both exit before turn 1 settles!
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "dual-release",
                  name: "bash",
                  arguments: {
                    command: `echo go > ${JSON.stringify(gateA)}; echo go > ${JSON.stringify(gateB)}; sleep 0.25; echo BOTH_RELEASED`,
                  },
                },
              ],
            };
          }
          if (step === 3) {
            // Turn 1 settles with 0 running bg tasks -> agent_before_settle consumes turn 2/3 (NOT 3/3!).
            return { type: "text", text: "Both bg tasks finished before settle." };
          }
          if (step === 4) {
            sawDualBothBeforeSettle =
              userTexts.includes("DUAL_A_OK") &&
              userTexts.includes("DUAL_B_OK") &&
              userTexts.includes("[goal] turn 2/3:");
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "dual-done",
                  name: "goal_complete",
                  arguments: { summary: "Both tasks inspected", evidence: "DUAL_A_OK + DUAL_B_OK" },
                },
              ],
            };
          }
          return { type: "text", text: "Dual pre-settle done." };
        }

        if (scenario === "handoff-gap") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "gap-bg",
                  name: "bash",
                  arguments: {
                    command: `while [ ! -f ${JSON.stringify(gateGap)} ]; do sleep 0.02; done; echo GAP_BG_OK; echo done > ${JSON.stringify(gapDoneMarker)}`,
                    background: true,
                  },
                },
              ],
            };
          }
          if (step === 2) {
            return { type: "text", text: "Entering waiting_bg; gap-trigger-ext will finish bg inside gap." };
          }
          if (step === 3) {
            // Woken by agent_settled handoff-gap reconciliation (goal-wake) into turn 2/2!
            sawGapWake =
              userTexts.includes("all pending background tasks finished") &&
              userTexts.includes("[goal] turn 2/2:");
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "gap-done",
                  name: "goal_complete",
                  arguments: { summary: "Gap wake received", evidence: "GAP_BG_OK" },
                },
              ],
            };
          }
          return { type: "text", text: "Gap wake goal completed." };
        }

        return { type: "text", text: "ok" };
      });

      client = new RpcPiClient(
        [
          "--session-dir",
          setup.sessionDir,
          "--no-extensions",
          "--extension",
          ENTRY_PATH,
          "--extension",
          gapExtPath,
          "--provider",
          "mock",
          "--model",
          "mock-model",
        ],
        { cwd: setup.workDir, env: setup.env },
      );

      // 0) Baseline for prefix/tools stability across normal auto-continuation
      await client.promptAndSettle("Baseline");
      const baselineReq = server.requests[0]!;

      // 1) Normal multi-turn auto-continuation without bg tasks
      scenario = "normal-continue";
      step = 0;
      const ncSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/goal Normal continuation test --max-turns 3");
      await ncSettled;
      assert.equal(sawContinueWithTouched, true);

      // Verify persisted goal-mode turn sequence from session tree (0 -> 1 -> 2 -> 2 completed)
      const treeResp = await client.send({ type: "get_tree" });
      const collectGoalEntries = (nodes: any[], out: Array<Record<string, unknown>> = []) => {
        for (const n of nodes) {
          if (n?.entry?.type === "custom" && n?.entry?.customType === "goal-mode" && n.entry.data) {
            out.push(n.entry.data as Record<string, unknown>);
          }
          if (Array.isArray(n?.children)) collectGoalEntries(n.children, out);
        }
        return out;
      };
      const persistedGoalEntries = collectGoalEntries((treeResp.data?.tree as any[]) ?? []);
      assert.deepEqual(
        persistedGoalEntries.map((e) => `${e.status}:${e.usedTurns}`),
        ["active:0", "active:1", "active:2", "completed:2"],
      );

      // Verify prefix & ordered tools byte-identical across baseline + Turn 1 + continued Turn 2!
      for (const req of server.requests) {
        assert.equal(req.systemText, baselineReq.systemText);
        assert.equal(req.toolsJson, baselineReq.toolsJson);
      }

      // 2) Dual bg tasks A & B finishing BEFORE Turn 1 settles -> 0 premature budget charge, single settle -> turn 2/3
      scenario = "dual-pre-settle";
      step = 0;
      const dualSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/goal Dual pre-settle test --max-turns 3");
      await dualSettled;
      assert.equal(sawDualBothBeforeSettle, true);

      // 3) Handoff-gap reconciliation: bg finishes between agent_before_settle and agent_settled -> goal-wake fires!
      await writeFile(path.join(setup.workDir, "arm-gap.flag"), "armed\n", "utf8");
      scenario = "handoff-gap";
      step = 0;
      const gapCompleted = client.waitForEvent((ev) => ev.type === "agent_settled" && sawGapWake);
      await client.sendCommand("/goal Handoff gap wake test --max-turns 2");
      await gapCompleted;
      assert.equal(sawGapWake, true);
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("isolates independent extension runs during waiting_bg (rejects foreign goal_complete, defers wake until host idle without losing budget, and preserves verbatim multiline objective)", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupEnv(server.baseUrl);
    let client: RpcPiClient | null = null;

    try {
      // Sibling extension that triggers an independent custom run while /goal is in waiting_bg
      const siblingExtPath = path.join(setup.root, "sibling-ext.ts");
      await writeFile(
        siblingExtPath,
        `export default function (pi) {
  pi.registerCommand("other-run", {
    description: "Trigger an independent run from another extension",
    handler(args) {
      pi.sendMessage(
        {
          customType: "sibling-task",
          display: true,
          content: "SIBLING_RUN:" + args.trim(),
        },
        { triggerTurn: true },
      );
    },
  });
}
`,
        "utf8",
      );

      const gateBg = path.join(setup.workDir, "gate-sibling.go");
      const bgDoneMarker = path.join(setup.workDir, "gate-sibling.done");
      const multilineObjective = 'Verify formatting:\n  def f():\n      return "a  b"';

      let phase: "goal-turn-1" | "sibling-try-complete" | "sibling-finish-bg" | "goal-resumed" =
        "goal-turn-1";
      let step = 0;
      let sawVerbatimObjective = false;
      let sawForeignCompleteError = false;
      let sawResumedTurn2 = false;
      let sawGoalDone = false;
      let siblingRunTurnCount = 0;

      server.setHandler((req) => {
        const userTexts = getAllUserTexts(req);
        const toolResults = getToolMessagesById(req);

        if (phase === "goal-turn-1") {
          step += 1;
          if (step === 1) {
            sawVerbatimObjective = userTexts.includes(multilineObjective);
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "sib-bg-1",
                  name: "bash",
                  arguments: {
                    command: `while [ ! -f ${JSON.stringify(gateBg)} ]; do sleep 0.02; done; echo BG_DONE_DURING_OTHER_RUN; echo ok > ${JSON.stringify(bgDoneMarker)}`,
                    background: true,
                  },
                },
              ],
            };
          }
          return { type: "text", text: "Goal turn 1 started bg task and will wait." };
        }

        if (phase === "sibling-try-complete") {
          step += 1;
          if (step === 1) {
            // Independent extension run attempts to hijack the waiting /goal via goal_complete
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "sib-bad-complete",
                  name: "goal_complete",
                  arguments: {
                    summary: "Foreign summary from independent run",
                    evidence: "Foreign evidence from independent run",
                  },
                },
              ],
            };
          }
          sawForeignCompleteError = /does not own the active \/goal/i.test(
            toolResults.get("sib-bad-complete") ?? "",
          );
          return { type: "text", text: "Sibling run acknowledged goal_complete rejection." };
        }

        if (phase === "sibling-finish-bg") {
          step += 1;
          siblingRunTurnCount += 1;
          if (step === 1) {
            // Release the goal's bg task WHILE this independent run is still streaming and wait for exit
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "sib-release-bg",
                  name: "bash",
                  arguments: {
                    command: `echo go > ${JSON.stringify(gateBg)}; while [ ! -f ${JSON.stringify(bgDoneMarker)} ]; do sleep 0.02; done; sleep 0.15; echo SIBLING_SAW_EXIT`,
                  },
                },
              ],
            };
          }
          // After sibling tool finishes, switch phase so when sibling settles and goal-wake starts the NEW goal run,
          // the mock handler handles the resumed goal turn!
          phase = "goal-resumed";
          step = 0;
          return { type: "text", text: "Sibling independent run done." };
        }

        if (phase === "goal-resumed") {
          step += 1;
          if (step === 1) {
            // Must be Turn 2/3 (NOT 3/3!), seeing BG_DONE_DURING_OTHER_RUN and goal-wake
            sawResumedTurn2 =
              userTexts.includes("BG_DONE_DURING_OTHER_RUN") &&
              userTexts.includes("[goal] turn 2/3:");
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "goal-final-complete",
                  name: "goal_complete",
                  arguments: {
                    summary: "Completed after independent run",
                    evidence: "BG_DONE_DURING_OTHER_RUN",
                  },
                },
              ],
            };
          }
          sawGoalDone = true;
          return { type: "text", text: "Goal cleanly completed after deferred wake." };
        }

        return { type: "text", text: "ok" };
      });

      client = new RpcPiClient(
        [
          "--session-dir",
          setup.sessionDir,
          "--no-extensions",
          "--extension",
          ENTRY_PATH,
          "--extension",
          siblingExtPath,
          "--provider",
          "mock",
          "--model",
          "mock-model",
        ],
        { cwd: setup.workDir, env: setup.env },
      );

      // 1) Start /goal with multiline objective + double spaces, enters waiting_bg at 1/3
      const turn1Settled = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand(`/goal --max-turns 3\n${multilineObjective}`);
      await turn1Settled;
      assert.equal(sawVerbatimObjective, true, "multiline objective with double spaces must be preserved verbatim");

      // 2) Independent extension run tries to call goal_complete -> MUST be rejected, goal stays waiting_bg 1/3
      phase = "sibling-try-complete";
      step = 0;
      const sib1Settled = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/other-run hijack");
      await sib1Settled;
      assert.equal(sawForeignCompleteError, true, "foreign goal_complete must be rejected");

      const statusAfterHijackRes = await client.sendCommand("/goal status");
      const statusAfterHijack = String(
        statusAfterHijackRes.events.find(
          (ev) => ev.type === "extension_ui_request" && ev.method === "notify",
        )?.message ?? "",
      );
      assert.match(statusAfterHijack, /Goal status: active \(active=true, phase=waiting_bg\)/);
      assert.match(statusAfterHijack, /Turns: 1\/3/);
      assert.ok(!statusAfterHijack.includes("Foreign summary"), statusAfterHijack);

      // 3) Second independent extension run executes while goal bg task completes during streaming:
      //    - bg-task-done must NOT hijack the independent run via followUp
      //    - budget must NOT be charged twice
      //    - immediately after independent run settles, goal-wake must resume goal at Turn 2/3 and complete it!
      phase = "sibling-finish-bg";
      step = 0;
      const goalCompletedSettled = client.waitForEvent((ev) => ev.type === "agent_settled" && sawGoalDone);
      await client.sendCommand("/other-run release-bg");
      await goalCompletedSettled;

      assert.equal(siblingRunTurnCount, 2, "independent run must finish cleanly without followUp hijack");
      assert.equal(sawResumedTurn2, true, "goal must resume cleanly at turn 2/3 with BG_DONE_DURING_OTHER_RUN");

      const finalStatusRes = await client.sendCommand("/goal status");
      const finalStatus = String(
        finalStatusRes.events.find(
          (ev) => ev.type === "extension_ui_request" && ev.method === "notify",
        )?.message ?? "",
      );
      assert.match(finalStatus, /Goal status: completed \(active=false, phase=idle\)/);
      assert.match(finalStatus, /Turns: 2\/3/);
      assert.match(finalStatus, /Summary: Completed after independent run/);
      assert.match(finalStatus, /Evidence: BG_DONE_DURING_OTHER_RUN/);
      assert.ok(finalStatus.includes(multilineObjective), finalStatus);
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });
});
