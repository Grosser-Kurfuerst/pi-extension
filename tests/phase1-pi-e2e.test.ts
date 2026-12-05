import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createRuntimeState } from "../extensions/lib/runtime-state.ts";
import { restorePlanState } from "../extensions/modules/plan-mode.ts";
import { startMockOpenAiServer } from "./helpers/mock-openai-server.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY_PATH = path.join(REPO_ROOT, "extensions", "index.ts");
const LINK_SCRIPT = path.join(REPO_ROOT, "scripts", "link.sh");
const APPEND_SYSTEM_PATH = path.join(REPO_ROOT, "prompts", "APPEND_SYSTEM.md");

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
  private child: ChildProcessWithoutNullStreams;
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
      const err = new Error(`pi rpc exited unexpectedly (code=${code}, signal=${signal}). stderr=${this.stderr}`);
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

  async send(payload: Record<string, unknown>, timeoutMs = 15_000): Promise<RpcRecord> {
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

  waitForEvent(predicate: (ev: RpcRecord) => boolean, timeoutMs = 15_000): Promise<RpcRecord> {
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
      }, 5000);
      this.child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      this.child.stdin.end();
    });
  }
}

async function writeMockModelsJson(agentDir: string, baseUrl: string): Promise<void> {
  const modelsJson = {
    providers: {
      mock: {
        baseUrl,
        api: "openai-completions",
        apiKey: "mock-test-key",
        models: [{ id: "mock-model", name: "Mock Model" }],
      },
    },
  };
  await writeFile(path.join(agentDir, "models.json"), JSON.stringify(modelsJson, null, 2), "utf8");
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
    .join("\n");
}

function getCurrentTurnUserText(messages: Array<Record<string, unknown>>): string {
  const parts: string[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg) continue;
    if (msg.role === "user") {
      parts.unshift(extractMessageText(msg.content));
    } else if (msg.role === "assistant" || msg.role === "tool") {
      break;
    }
  }
  return parts.join("\n");
}

function getLastToolResultMessage(messages: Array<Record<string, unknown>>): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg && msg.role === "tool") {
      return extractMessageText(msg.content);
    }
  }
  return "";
}

async function assertPathMissing(targetPath: string): Promise<void> {
  await assert.rejects(
    () => lstat(targetPath),
    (err: NodeJS.ErrnoException) => err.code === "ENOENT",
    `Expected path not to exist (including as dangling symlink): ${targetPath}`,
  );
}

describe("restorePlanState unit checks", () => {
  it("restores latest plan-mode entry and ignores unrelated entries", () => {
    const state = createRuntimeState();
    state.plan.active = true;
    assert.equal(restorePlanState([], state), false);
    assert.equal(state.plan.active, false);

    assert.equal(
      restorePlanState(
        [
          { type: "custom", customType: "plan-mode", data: { active: true } },
          { type: "custom", customType: "other-entry", data: { active: false } },
        ],
        state,
      ),
      true,
    );
    assert.equal(state.plan.active, true);

    assert.equal(
      restorePlanState(
        [
          { type: "custom", customType: "plan-mode", data: { active: true } },
          { type: "message", message: { role: "user", content: "hi" } },
          { type: "custom", customType: "plan-mode", data: { active: false } },
          { type: "custom", customType: "other", data: { active: true } },
        ],
        state,
      ),
      false,
    );
    assert.equal(state.plan.active, false);
  });
});

describe("Phase 1 real Pi RPC E2E", () => {
  it("keeps system prompt & ordered tools byte-identical across /plan commands and cross-process restarts while enforcing read-only rules", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pi-phase1-e2e-"));
    const agentDir = path.join(tmpRoot, "agent");
    const workDir = path.join(tmpRoot, "work");
    const mockServer = await startMockOpenAiServer();

    try {
      await mkdir(agentDir, { recursive: true });
      await mkdir(workDir, { recursive: true });
      await writeMockModelsJson(agentDir, mockServer.baseUrl);

      const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
      const baseArgs = [
        "--no-session",
        "--no-mcp",
        "--no-approve",
        "--no-extensions",
        "--extension",
        ENTRY_PATH,
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-context-files",
        "--provider",
        "mock",
        "--model",
        "mock-model",
      ];

      let callSeq = 0;
      mockServer.setHandler((req) => {
        const lastMsg = req.messages[req.messages.length - 1];
        if (lastMsg?.role === "tool") {
          return { type: "text", text: `tool-observed:${getLastToolResultMessage(req.messages)}` };
        }
        const currentTurnUser = getCurrentTurnUserText(req.messages);

        const writeMatch = /try-write:([^\s]+)/.exec(currentTurnUser);
        if (writeMatch) {
          return {
            type: "tool_calls",
            calls: [
              {
                id: `call_${++callSeq}`,
                name: "write",
                arguments: { path: writeMatch[1]!, content: "written-by-mock\n" },
              },
            ],
          };
        }

        const bashMatch = /try-bash:([^\n]+)/.exec(currentTurnUser);
        if (bashMatch) {
          return {
            type: "tool_calls",
            calls: [
              {
                id: `call_${++callSeq}`,
                name: "bash",
                arguments: { command: bashMatch[1]!.trim() },
              },
            ],
          };
        }

        return { type: "text", text: "plain-ok" };
      });

      const rpc1 = new RpcPiClient(baseArgs, { cwd: workDir, env });
      let proc1RequestCount = 0;
      try {
        // 1. Initial state: plan OFF -> baseline system + ordered tools, no [plan-mode] hint.
        await rpc1.promptAndSettle("hello-initial-off");
        assert.equal(mockServer.requests.length, 1);
        const reqOff1 = mockServer.requests[0]!;
        assert.ok(reqOff1.systemText.length > 0, "Expected non-empty system prompt");
        assert.ok(reqOff1.tools.length > 0, "Expected non-empty declared tools");
        assert.equal(getCurrentTurnUserText(reqOff1.messages).includes("[plan-mode]"), false);

        // 2. Invalid /plan argument notifies warning and does not mutate state.
        const invalidCmd = await rpc1.sendCommand("/plan invalid-arg");
        assert.equal(invalidCmd.response.success, true);
        assert.equal(invalidCmd.response.data?.disposition, "handled");
        assert.ok(
          invalidCmd.events.some(
            (ev) => ev.type === "extension_ui_request" && ev.method === "notify" && ev.notifyType === "warning",
          ),
          `Expected warning notify on invalid /plan arg, got: ${JSON.stringify(invalidCmd.events)}`,
        );

        // /plan status notifies OFF without mutating state.
        const statusOffCmd = await rpc1.sendCommand("/plan status");
        assert.equal(statusOffCmd.response.data?.disposition, "handled");
        assert.ok(
          statusOffCmd.events.some(
            (ev) =>
              ev.type === "extension_ui_request" &&
              ev.method === "notify" &&
              typeof ev.message === "string" &&
              ev.message.includes("OFF"),
          ),
        );

        // 3. Bare /plan toggles OFF -> ON and sets status bar "PLAN (read-only)".
        const toggleOn = await rpc1.sendCommand("/plan");
        assert.equal(toggleOn.response.success, true);
        assert.equal(toggleOn.response.data?.disposition, "handled");
        assert.ok(
          toggleOn.events.some(
            (ev) =>
              ev.type === "extension_ui_request" &&
              ev.method === "setStatus" &&
              ev.statusKey === "plan" &&
              ev.statusText === "PLAN (read-only)",
          ),
          `Expected setStatus PLAN (read-only), got: ${JSON.stringify(toggleOn.events)}`,
        );
        assert.equal(mockServer.requests.length, 1);

        // 4. While /plan ON: write is blocked, tail message specifically carries [plan-mode].
        const reqOnIdx = mockServer.requests.length;
        const onRun = await rpc1.promptAndSettle("try-write:blocked.txt");
        assert.equal(existsSync(path.join(workDir, "blocked.txt")), false);
        const reqOn = mockServer.requests[reqOnIdx]!;
        const tailMsg = reqOn.messages[reqOn.messages.length - 1];
        assert.ok(tailMsg && tailMsg.role === "user");
        assert.ok(
          extractMessageText(tailMsg.content).includes("[plan-mode]"),
          `Expected [plan-mode] hint at tail message, got: ${JSON.stringify(tailMsg)}`,
        );

        const blockedEnd = onRun.events.find(
          (ev) => ev.type === "tool_execution_end" && ev.toolName === "write",
        );
        assert.ok(blockedEnd, "Expected tool_execution_end for blocked write");
        assert.equal(blockedEnd.isError, true);
        assert.ok(JSON.stringify(blockedEnd.result).includes("[plan-mode]"));

        // Allowed read-only bash while /plan ON succeeds.
        const okBashRun = await rpc1.promptAndSettle("try-bash:node -v");
        const okBashEnd = okBashRun.events.find(
          (ev) => ev.type === "tool_execution_end" && ev.toolName === "bash",
        );
        assert.ok(okBashEnd);
        assert.equal(okBashEnd.isError, false);

        // Disallowed bash while /plan ON is blocked.
        const badBashRun = await rpc1.promptAndSettle("try-bash:touch forbidden.txt");
        const badBashEnd = badBashRun.events.find(
          (ev) => ev.type === "tool_execution_end" && ev.toolName === "bash",
        );
        assert.ok(badBashEnd);
        assert.equal(badBashEnd.isError, true);
        assert.ok(JSON.stringify(badBashEnd.result).includes("[plan-mode]"));
        assert.equal(existsSync(path.join(workDir, "forbidden.txt")), false);

        // 5. Bare /plan toggles ON -> OFF and clears status bar; write succeeds and no new [plan-mode] hint is appended.
        const toggleOff = await rpc1.sendCommand("/plan");
        assert.equal(toggleOff.response.success, true);
        assert.equal(toggleOff.response.data?.disposition, "handled");
        assert.ok(
          toggleOff.events.some(
            (ev) =>
              ev.type === "extension_ui_request" &&
              ev.method === "setStatus" &&
              ev.statusKey === "plan" &&
              ev.statusText === undefined,
          ),
          `Expected setStatus cleared on /plan off, got: ${JSON.stringify(toggleOff.events)}`,
        );

        const reqCountBeforeOff = mockServer.requests.length;
        const offRun = await rpc1.promptAndSettle("try-write:allowed.txt");
        const reqOff2 = mockServer.requests[reqCountBeforeOff]!;
        assert.equal(getCurrentTurnUserText(reqOff2.messages).includes("[plan-mode]"), false);

        const allowedEnd = offRun.events.find(
          (ev) => ev.type === "tool_execution_end" && ev.toolName === "write",
        );
        assert.ok(allowedEnd);
        assert.equal(allowedEnd.isError, false);
        assert.equal(await readFile(path.join(workDir, "allowed.txt"), "utf8"), "written-by-mock\n");

        // Assert EVERY request in process 1 kept byte-identical system prompt and ordered tools[].
        proc1RequestCount = mockServer.requests.length;
        assert.ok(proc1RequestCount >= 6, `Expected >= 6 requests in process 1, got ${proc1RequestCount}`);
        const baselineSystem = Buffer.from(reqOff1.systemText, "utf8");
        const baselineTools = Buffer.from(reqOff1.toolsJson, "utf8");
        for (const req of mockServer.requests) {
          assert.equal(
            Buffer.compare(Buffer.from(req.systemText, "utf8"), baselineSystem),
            0,
            `System prompt drifted at request #${req.index}`,
          );
          assert.equal(
            Buffer.compare(Buffer.from(req.toolsJson, "utf8"), baselineTools),
            0,
            `Declared tools drifted at request #${req.index}`,
          );
        }
      } finally {
        await rpc1.close();
      }

      // 6. Cross-process repeated startup with same cwd: system + ordered tools must remain byte-identical.
      const rpc2 = new RpcPiClient(baseArgs, { cwd: workDir, env });
      try {
        await rpc2.promptAndSettle("hello-second-process");
        const reqFirst = mockServer.requests[0]!;
        const reqSecondProc = mockServer.requests[proc1RequestCount]!;
        assert.equal(
          Buffer.compare(Buffer.from(reqSecondProc.systemText, "utf8"), Buffer.from(reqFirst.systemText, "utf8")),
          0,
        );
        assert.equal(
          Buffer.compare(Buffer.from(reqSecondProc.toolsJson, "utf8"), Buffer.from(reqFirst.toolsJson, "utf8")),
          0,
        );
      } finally {
        await rpc2.close();
      }
    } finally {
      await mockServer.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("recovers persistent /plan state across restarts, documents 0-message session boundary, and defaults to off on fresh sessions", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pi-phase1-persist-"));
    const agentDir = path.join(tmpRoot, "agent");
    const workDir0 = path.join(tmpRoot, "work0");
    const workDir1 = path.join(tmpRoot, "work1");
    const workDir2 = path.join(tmpRoot, "work2");
    const mockServer = await startMockOpenAiServer();

    try {
      await mkdir(agentDir, { recursive: true });
      await mkdir(workDir0, { recursive: true });
      await mkdir(workDir1, { recursive: true });
      await mkdir(workDir2, { recursive: true });
      await writeMockModelsJson(agentDir, mockServer.baseUrl);

      let callSeq = 0;
      mockServer.setHandler((req) => {
        const lastMsg = req.messages[req.messages.length - 1];
        if (lastMsg?.role === "tool") {
          return { type: "text", text: `done:${getLastToolResultMessage(req.messages)}` };
        }
        const currentTurnUser = getCurrentTurnUserText(req.messages);
        const m = /try-write:([^\s]+)/.exec(currentTurnUser);
        if (m) {
          return {
            type: "tool_calls",
            calls: [{ id: `p_${++callSeq}`, name: "write", arguments: { path: m[1]!, content: "hi\n" } }],
          };
        }
        return { type: "text", text: "ack" };
      });

      const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
      const commonArgs = [
        "--no-mcp",
        "--no-approve",
        "--no-extensions",
        "--extension",
        ENTRY_PATH,
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-context-files",
        "--provider",
        "mock",
        "--model",
        "mock-model",
      ];

      // Session 0 (Pi 1.8.0 host boundary): /plan on in a brand-new empty session then immediate exit.
      // Extension explicitly notifies user that persistence starts on the first message; Pi creates 0 session files.
      const rpcEmpty = new RpcPiClient(commonArgs, { cwd: workDir0, env });
      try {
        const onCmd = await rpcEmpty.sendCommand("/plan on");
        assert.equal(onCmd.response.data?.disposition, "handled");
        const notifyEv = onCmd.events.find(
          (ev) => ev.type === "extension_ui_request" && ev.method === "notify",
        );
        assert.ok(notifyEv, "Expected UI notify on /plan on");
        assert.ok(
          String(notifyEv.message ?? "").includes("persists to disk once the first message is sent"),
          `Expected first-message persistence notice, got: ${String(notifyEv.message ?? "")}`,
        );
      } finally {
        await rpcEmpty.close();
      }

      const sessionsDir = path.join(agentDir, "sessions");
      const sessionFilesAfterEmpty = existsSync(sessionsDir)
        ? (await readdir(sessionsDir, { recursive: true })).filter((f) => String(f).endsWith(".jsonl"))
        : [];
      assert.equal(sessionFilesAfterEmpty.length, 0, "Pi 1.8.0 does not create session file before first message");

      const rpcEmptyContinue = new RpcPiClient(["--continue", ...commonArgs], { cwd: workDir0, env });
      try {
        const statusCmd = await rpcEmptyContinue.sendCommand("/plan status");
        assert.equal(statusCmd.response.data?.disposition, "handled");
        const statusNotify = statusCmd.events.find(
          (ev) => ev.type === "extension_ui_request" && ev.method === "notify",
        );
        assert.ok(
          String(statusNotify?.message ?? "").includes("OFF"),
          `Expected OFF after continuing empty 0-message session, got: ${String(statusNotify?.message ?? "")}`,
        );
      } finally {
        await rpcEmptyContinue.close();
      }

      // Session 1: enable /plan on and send one prompt so Pi flushes the session file to disk.
      const rpc1 = new RpcPiClient(commonArgs, { cwd: workDir1, env });
      try {
        const onCmd = await rpc1.sendCommand("/plan on");
        assert.equal(onCmd.response.data?.disposition, "handled");
        await rpc1.promptAndSettle("persist-this-session");
      } finally {
        await rpc1.close();
      }

      // Restart with --continue in workDir1 -> must restore /plan as ON and block write; then /plan off persists.
      const rpcContinue = new RpcPiClient(["--continue", ...commonArgs], { cwd: workDir1, env });
      try {
        const run = await rpcContinue.promptAndSettle("try-write:should-stay-blocked.txt");
        const end = run.events.find((ev) => ev.type === "tool_execution_end" && ev.toolName === "write");
        assert.ok(end);
        assert.equal(end.isError, true);
        assert.ok(JSON.stringify(end.result).includes("[plan-mode]"));
        assert.equal(existsSync(path.join(workDir1, "should-stay-blocked.txt")), false);

        const offCmd = await rpcContinue.sendCommand("/plan off");
        assert.equal(offCmd.response.data?.disposition, "handled");
      } finally {
        await rpcContinue.close();
      }

      // Second --continue in workDir1 -> must restore /plan as OFF and allow write.
      const rpcContinueOff = new RpcPiClient(["--continue", ...commonArgs], { cwd: workDir1, env });
      try {
        const run = await rpcContinueOff.promptAndSettle("try-write:after-off-ok.txt");
        const end = run.events.find((ev) => ev.type === "tool_execution_end" && ev.toolName === "write");
        assert.ok(end);
        assert.equal(end.isError, false);
        assert.equal(await readFile(path.join(workDir1, "after-off-ok.txt"), "utf8"), "hi\n");
      } finally {
        await rpcContinueOff.close();
      }

      // Fresh session in workDir2 (no plan-mode entry) -> must default to OFF and allow write.
      const rpcFresh = new RpcPiClient(commonArgs, { cwd: workDir2, env });
      try {
        const run = await rpcFresh.promptAndSettle("try-write:fresh-ok.txt");
        const end = run.events.find((ev) => ev.type === "tool_execution_end" && ev.toolName === "write");
        assert.ok(end);
        assert.equal(end.isError, false);
        assert.equal(await readFile(path.join(workDir2, "fresh-ok.txt"), "utf8"), "hi\n");
      } finally {
        await rpcFresh.close();
      }
    } finally {
      await mockServer.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("supports idempotent link.sh install/unlink, protects external paths, and auto-discovers manifest & APPEND_SYSTEM.md once", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pi-phase1-link-"));
    const agentDir = path.join(tmpRoot, "agent");
    const workDir = path.join(tmpRoot, "work");
    const outsideFile = path.join(tmpRoot, "outside.md");
    const mockServer = await startMockOpenAiServer(() => ({ type: "text", text: "discovered-ok" }));

    try {
      await mkdir(agentDir, { recursive: true });
      await mkdir(workDir, { recursive: true });
      await writeFile(outsideFile, "outside-content\n", "utf8");
      await writeMockModelsJson(agentDir, mockServer.baseUrl);

      const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };

      // Run link.sh directly (verifying +x and shebang) twice for idempotency.
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const res = spawnSync(LINK_SCRIPT, [], { env, encoding: "utf8" });
        assert.equal(res.status, 0, `link.sh attempt ${attempt} failed: ${res.stderr}`);
      }

      const appendLink = path.join(agentDir, "APPEND_SYSTEM.md");
      const extLink = path.join(agentDir, "extensions", "pi-kit");
      assert.equal((await lstat(appendLink)).isSymbolicLink(), true);
      assert.equal((await lstat(extLink)).isSymbolicLink(), true);

      // Launch Pi WITHOUT --no-extensions so it auto-discovers extensions/pi-kit/package.json and APPEND_SYSTEM.md.
      const rpc = new RpcPiClient(
        [
          "--no-session",
          "--no-mcp",
          "--no-approve",
          "--no-skills",
          "--no-prompt-templates",
          "--no-themes",
          "--no-context-files",
          "--provider",
          "mock",
          "--model",
          "mock-model",
        ],
        { cwd: workDir, env },
      );

      try {
        const cmdResp = await rpc.send({ type: "get_commands" });
        assert.equal(cmdResp.success, true);
        const commands = (cmdResp.data?.commands ?? []) as Array<{ name?: string }>;
        assert.ok(
          commands.some((c) => c.name === "plan"),
          `Expected auto-discovered 'plan' command, got: ${JSON.stringify(commands)}`,
        );

        await rpc.promptAndSettle("check-append-system");
        assert.equal(mockServer.requests.length, 1);
        const appendBody = (await readFile(APPEND_SYSTEM_PATH, "utf8")).trim();
        const sys = mockServer.requests[0]!.systemText;
        const firstIdx = sys.indexOf(appendBody);
        assert.notEqual(firstIdx, -1, "Expected APPEND_SYSTEM.md body in system prompt");
        assert.equal(sys.indexOf(appendBody, firstIdx + 1), -1, "APPEND_SYSTEM.md must appear exactly once");
      } finally {
        await rpc.close();
      }

      // Unlink must cleanly remove repo symlinks (verified via lstat ENOENT, not existsSync).
      const unlinkRes = spawnSync(LINK_SCRIPT, ["--unlink"], { env, encoding: "utf8" });
      assert.equal(unlinkRes.status, 0, `link.sh --unlink failed: ${unlinkRes.stderr}`);
      await assertPathMissing(appendLink);
      await assertPathMissing(extLink);

      // --unlink must NOT delete symlinks pointing outside repo (including .. traversal) or regular files.
      await symlink(outsideFile, appendLink);
      await symlink(`${REPO_ROOT}/../outside-traversal`, extLink);
      const unlinkExternalRes = spawnSync(LINK_SCRIPT, ["--unlink"], { env, encoding: "utf8" });
      assert.equal(unlinkExternalRes.status, 0, `link.sh --unlink external failed: ${unlinkExternalRes.stderr}`);
      assert.equal((await lstat(appendLink)).isSymbolicLink(), true);
      assert.equal((await lstat(extLink)).isSymbolicLink(), true);

      // Remove external symlinks and verify --unlink & install both preserve a regular non-symlink file.
      await rm(appendLink);
      await rm(extLink);
      await writeFile(appendLink, "user custom file\n", "utf8");
      const unlinkFileRes = spawnSync(LINK_SCRIPT, ["--unlink"], { env, encoding: "utf8" });
      assert.equal(unlinkFileRes.status, 0);
      assert.equal(await readFile(appendLink, "utf8"), "user custom file\n");

      const conflictRes = spawnSync(LINK_SCRIPT, [], { env, encoding: "utf8" });
      assert.notEqual(conflictRes.status, 0, "link.sh must fail rather than overwrite non-symlink file");
      assert.equal(await readFile(appendLink, "utf8"), "user custom file\n");

      // Literal `~/agent` in PI_CODING_AGENT_DIR must expand against $HOME (not create $HOME/~/agent)
      // and match Pi's own auto-discovery.
      const tildeHome = path.join(tmpRoot, "tilde-home");
      const tildeAgentDir = path.join(tildeHome, "agent");
      await mkdir(tildeAgentDir, { recursive: true });
      await writeMockModelsJson(tildeAgentDir, mockServer.baseUrl);

      const tildeEnv = { ...process.env, HOME: tildeHome, PI_CODING_AGENT_DIR: "~/agent" };
      const tildeInstallRes = spawnSync(LINK_SCRIPT, [], { env: tildeEnv, encoding: "utf8" });
      assert.equal(tildeInstallRes.status, 0, `link.sh with ~/agent failed: ${tildeInstallRes.stderr}`);

      const tildeAppendLink = path.join(tildeAgentDir, "APPEND_SYSTEM.md");
      const tildeExtLink = path.join(tildeAgentDir, "extensions", "pi-kit");
      assert.equal((await lstat(tildeAppendLink)).isSymbolicLink(), true);
      assert.equal((await lstat(tildeExtLink)).isSymbolicLink(), true);
      await assertPathMissing(path.join(tildeHome, "~"));

      const rpcTilde = new RpcPiClient(
        [
          "--no-session",
          "--no-mcp",
          "--no-approve",
          "--no-skills",
          "--no-prompt-templates",
          "--no-themes",
          "--no-context-files",
          "--provider",
          "mock",
          "--model",
          "mock-model",
        ],
        { cwd: workDir, env: tildeEnv },
      );
      try {
        const cmdResp = await rpcTilde.send({ type: "get_commands" });
        assert.equal(cmdResp.success, true);
        const commands = (cmdResp.data?.commands ?? []) as Array<{ name?: string }>;
        assert.ok(
          commands.some((c) => c.name === "plan"),
          `Expected auto-discovered 'plan' under PI_CODING_AGENT_DIR='~/agent', got: ${JSON.stringify(commands)}`,
        );

        const reqBefore = mockServer.requests.length;
        await rpcTilde.promptAndSettle("check-tilde-append-system");
        assert.equal(mockServer.requests.length, reqBefore + 1);
        const appendBody = (await readFile(APPEND_SYSTEM_PATH, "utf8")).trim();
        const sys = mockServer.requests[reqBefore]!.systemText;
        assert.notEqual(sys.indexOf(appendBody), -1, "Expected APPEND_SYSTEM.md under ~/agent");
      } finally {
        await rpcTilde.close();
      }

      const tildeUnlinkRes = spawnSync(LINK_SCRIPT, ["--unlink"], { env: tildeEnv, encoding: "utf8" });
      assert.equal(tildeUnlinkRes.status, 0, `link.sh --unlink with ~/agent failed: ${tildeUnlinkRes.stderr}`);
      await assertPathMissing(tildeAppendLink);
      await assertPathMissing(tildeExtLink);
    } finally {
      await mockServer.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
