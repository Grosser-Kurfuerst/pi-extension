import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { startMockOpenAiServer, type CapturedChatRequest } from "./helpers/mock-openai-server.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY_PATH = path.join(REPO_ROOT, "extensions", "index.ts");
const LOCAL_PI_BIN_DIR = path.join(os.homedir(), ".pi", "agent", "bin");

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

  waitForEvent(predicate: (ev: RpcRecord) => boolean, timeoutMs = 30_000): Promise<RpcRecord> {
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

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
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

function getToolNames(req: CapturedChatRequest): string[] {
  return req.tools
    .map((t) => {
      const fn = (t as { function?: { name?: unknown } })?.function;
      return typeof fn?.name === "string" ? fn.name : "";
    })
    .filter(Boolean);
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

function isSubagentRequest(req: CapturedChatRequest): boolean {
  const names = getToolNames(req);
  return names.includes("git_read") && !names.includes("subagent");
}

async function setupMockEnv(baseUrl: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-phase2-e2e-"));
  const agentDir = path.join(root, "agent-dir");
  const workDir = path.join(root, "repo");
  await mkdir(path.join(agentDir, "agents"), { recursive: true });
  await mkdir(workDir, { recursive: true });

  const mainAppendMarker = "MAIN_APPEND_SYSTEM_UNIQUE_MARKER_991";
  const projectAgentsMarker = "PROJECT_AGENTS_MD_UNIQUE_MARKER_773";

  // Symlink global APPEND_SYSTEM.md (with unique marker) and agents/*.md
  const appendSrc = path.join(root, "APPEND_SYSTEM_SRC.md");
  await writeFile(appendSrc, `${mainAppendMarker}\nAlways verify after edits.\n`, "utf8");
  await symlink(appendSrc, path.join(agentDir, "APPEND_SYSTEM.md"));
  await symlink(path.join(REPO_ROOT, "agents", "reviewer.md"), path.join(agentDir, "agents", "reviewer.md"));
  await symlink(path.join(REPO_ROOT, "agents", "explorer.md"), path.join(agentDir, "agents", "explorer.md"));

  // Configure two reasoning-capable OpenAI-compatible mock models
  const modelsJson = {
    providers: {
      mock: {
        baseUrl,
        api: "openai-completions",
        apiKey: "MOCK_API_KEY",
        models: [
          {
            id: "parent-reasoner",
            name: "Parent Reasoner",
            reasoning: true,
            input: ["text"],
            contextWindow: 128000,
            maxTokens: 4096,
            compat: { supportsReasoningEffort: true },
          },
          {
            id: "override-reasoner",
            name: "Override Reasoner",
            reasoning: true,
            input: ["text"],
            contextWindow: 128000,
            maxTokens: 4096,
            compat: { supportsReasoningEffort: true },
          },
        ],
      },
    },
  };
  await writeFile(path.join(agentDir, "models.json"), JSON.stringify(modelsJson, null, 2), "utf8");

  // Initialize temp git repo with AGENTS.md, staged change, and unstaged change
  git(workDir, ["init", "-q"]);
  git(workDir, ["config", "user.name", "Test User"]);
  git(workDir, ["config", "user.email", "test@example.com"]);

  await writeFile(path.join(workDir, "AGENTS.md"), `# Repo Rules\n${projectAgentsMarker}\n`, "utf8");
  await writeFile(
    path.join(workDir, "src.ts"),
    [
      "export function calc(x: number): number {",
      "  const base = x + 1;",
      "  return base;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  git(workDir, ["add", "AGENTS.md", "src.ts"]);
  git(workDir, ["commit", "-q", "-m", "initial commit"]);

  // Staged modification (line 2)
  await writeFile(
    path.join(workDir, "src.ts"),
    [
      "export function calc(x: number): number {",
      "  const staged = x + 2; // STAGED_DIFF_MARKER_404",
      "  return staged;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  git(workDir, ["add", "src.ts"]);

  // Unstaged modification (line 3 + line 4 target bug)
  await writeFile(
    path.join(workDir, "src.ts"),
    [
      "export function calc(x: number): number {",
      "  const staged = x + 2; // STAGED_DIFF_MARKER_404",
      "  const unstaged = staged * 0; // WORKTREE_DIFF_MARKER_505",
      "  return unstaged; // TARGET_BUG_LINE",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  const envPath = existsSync(LOCAL_PI_BIN_DIR)
    ? `${LOCAL_PI_BIN_DIR}${path.delimiter}${process.env.PATH ?? ""}`
    : (process.env.PATH ?? "");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: envPath,
    PI_CODING_AGENT_DIR: agentDir,
  };

  return { root, agentDir, workDir, env, mainAppendMarker, projectAgentsMarker };
}

describe("Phase 2 real Pi RPC E2E: read-only subagent, git_read, /plan, model/thinking", () => {
  it("delivers @-prefixed large task via stdin, isolates APPEND_SYSTEM.md while keeping AGENTS.md, verifies real git_read + grep tool results, and returns NEEDS_FIX", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupMockEnv(server.baseUrl);
    let client: RpcPiClient | null = null;

    try {
      const largeDiffChunk = Array.from({ length: 120 }, (_, i) => `+  const pad_${i} = "${"a".repeat(80)}";`).join("\n");
      const rawTask = `\n  @literal-not-a-file Please review the following diff:\n    function indented() {\n      return 42;\n    }\n${largeDiffChunk}\nEND_OF_DIFF_MARKER\n\n`;

      let parentStep = 0;
      let subStep = 0;
      let observedWorktreeMarker = false;
      let observedStagedMarker = false;
      let observedBugLine = "";
      let observedSubagentReadOut = "";
      let capturedSubagentFirstReq: CapturedChatRequest | null = null;

      server.setHandler((req) => {
        if (isSubagentRequest(req)) {
          subStep += 1;
          if (subStep === 1) {
            capturedSubagentFirstReq = req;
            return {
              type: "tool_calls",
              calls: [
                { id: "sub-git-worktree", name: "git_read", arguments: { action: "diff" } },
                { id: "sub-git-staged", name: "git_read", arguments: { action: "diff", staged: true } },
                { id: "sub-grep-bug", name: "grep", arguments: { pattern: "TARGET_BUG_LINE", path: "src.ts" } },
                { id: "sub-read-src", name: "read", arguments: { path: "src.ts", offset: 2, limit: 3 } },
              ],
            };
          }

          const toolMsgs = getToolMessagesById(req);
          const worktreeOut = toolMsgs.get("sub-git-worktree") ?? "";
          const stagedOut = toolMsgs.get("sub-git-staged") ?? "";
          const grepOut = toolMsgs.get("sub-grep-bug") ?? "";
          observedSubagentReadOut = toolMsgs.get("sub-read-src") ?? "";

          observedWorktreeMarker =
            worktreeOut.includes("WORKTREE_DIFF_MARKER_505") && !worktreeOut.includes("+  const staged = x + 2; // STAGED_DIFF_MARKER_404");
          observedStagedMarker =
            stagedOut.includes("STAGED_DIFF_MARKER_404") && !stagedOut.includes("WORKTREE_DIFF_MARKER_505");

          const lineMatch = grepOut.match(/(?:^|\n)(?:src\.ts:)?(\d+):.*TARGET_BUG_LINE/);
          if (lineMatch) {
            observedBugLine = lineMatch[1]!;
          }

          if (!observedWorktreeMarker || !observedStagedMarker || !observedBugLine) {
            return {
              type: "text",
              text: `NO_BLOCKING_ISSUES\n(DEBUG FAILURE: worktree=${observedWorktreeMarker}, staged=${observedStagedMarker}, grep=${JSON.stringify(grepOut)})`,
            };
          }

          return {
            type: "text",
            text: `NEEDS_FIX\n\nBlocking findings:\n- [P1][R1] src.ts:${observedBugLine}: multiplies by 0 before returning.\n  Why it matters: always returns 0.\n  Fix direction: remove '* 0'.`,
          };
        }

        // Parent session handler
        parentStep += 1;
        if (parentStep === 1) {
          return {
            type: "tool_calls",
            calls: [
              {
                id: "parent-call-reviewer",
                name: "subagent",
                arguments: { agent: "reviewer", task: rawTask },
              },
            ],
          };
        }

        const parentToolMsgs = getToolMessagesById(req);
        const reviewResult = parentToolMsgs.get("parent-call-reviewer") ?? "";
        return { type: "text", text: `PARENT_RECEIVED:\n${reviewResult}` };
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
          "parent-reasoner",
          "--thinking",
          "low",
        ],
        { cwd: setup.workDir, env: setup.env },
      );

      const { events } = await client.promptAndSettle("Please delegate code review to reviewer.");

      assert.ok(capturedSubagentFirstReq, "Subagent must have issued an LLM request");
      const subReq = capturedSubagentFirstReq as CapturedChatRequest;

      // 1) Stdin task delivery: full equality against rawTask.trim() (Pi 1.8.0 readPipedStdin trims outer whitespace,
      // while preserving leading '@', internal indentation, internal newlines, and large diff content).
      const subUserText = subReq.messages
        .filter((m) => m.role === "user")
        .map((m) => extractMessageText(m.content))
        .join("\n");
      assert.equal(subUserText, rawTask.trim());
      assert.ok(subUserText.startsWith("@literal-not-a-file"), "Leading '@' must be delivered as text, not file arg");
      assert.ok(subUserText.includes("    function indented() {"), "Internal indentation must be preserved");
      assert.ok(subUserText.length > 10_000, `Expected large task >10KB, got ${subUserText.length}`);

      // 2) Both user global APPEND_SYSTEM.md AND bundled APPEND_SYSTEM.md isolated; reviewer.md prompt & project AGENTS.md preserved
      assert.ok(!subReq.systemText.includes(setup.mainAppendMarker), "Subagent must NOT inherit global APPEND_SYSTEM.md");
      assert.ok(!subReq.systemText.includes("工程执行纪律"), "Subagent must NOT inherit bundled APPEND_SYSTEM.md");
      assert.ok(subReq.systemText.includes("你是 implementation_reviewer"), "Subagent must load reviewer.md prompt");
      assert.ok(subReq.systemText.includes(setup.projectAgentsMarker), "Subagent must keep project AGENTS.md");

      // 3) Strictly read-only tools declared
      assert.deepEqual(getToolNames(subReq).sort(), ["find", "git_read", "grep", "ls", "read"]);

      // 4) Model & thinking inherited from parent (parent-reasoner + low)
      assert.equal(subReq.model, "parent-reasoner");
      assert.equal(subReq.body.reasoning_effort, "low");

      // 5) Real git_read, grep, and numbered read outputs verified inside mock handler
      assert.equal(observedWorktreeMarker, true);
      assert.equal(observedStagedMarker, true);
      assert.equal(observedBugLine, "4");
      assert.equal(
        observedSubagentReadOut,
        [
          "2:   const staged = x + 2; // STAGED_DIFF_MARKER_404",
          "3:   const unstaged = staged * 0; // WORKTREE_DIFF_MARKER_505",
          "4:   return unstaged; // TARGET_BUG_LINE",
          "",
          "[2 more lines in file. Use offset=5 to continue.]",
        ].join("\n"),
      );

      // 6) Parent received full NEEDS_FIX with exact line number
      const subagentToolEnd = events.find(
        (ev) => ev.type === "tool_execution_end" && ev.toolName === "subagent",
      );
      assert.ok(subagentToolEnd, "Parent should emit tool_execution_end for subagent");
      assert.equal(subagentToolEnd.isError, false);
      const returnedText = extractMessageText((subagentToolEnd.result as { content?: unknown })?.content);
      assert.ok(returnedText.startsWith("NEEDS_FIX"), returnedText);
      assert.ok(returnedText.includes("src.ts:4"), returnedText);
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("rejects all unauthorized tools per toolCallId with zero workspace mutation", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupMockEnv(server.baseUrl);
    let client: RpcPiClient | null = null;

    try {
      const beforeSrc = await readFile(path.join(setup.workDir, "src.ts"), "utf8");
      const forbiddenCalls = [
        { id: "evil-edit", name: "edit", arguments: { path: "src.ts", oldText: "calc", newText: "pwn" } },
        { id: "evil-write", name: "write", arguments: { path: "pwn.txt", content: "hacked" } },
        { id: "evil-bash", name: "bash", arguments: { command: "touch pwn-bash.txt" } },
        { id: "evil-web", name: "web_search", arguments: { query: "secret" } },
        { id: "evil-subagent", name: "subagent", arguments: { agent: "explorer", task: "recurse" } },
        { id: "evil-custom", name: "custom_evil", arguments: { x: 1 } },
      ];

      let parentStep = 0;
      let subStep = 0;
      const observedErrors = new Map<string, string>();

      server.setHandler((req) => {
        if (isSubagentRequest(req)) {
          subStep += 1;
          if (subStep === 1) {
            return { type: "tool_calls", calls: forbiddenCalls };
          }
          const toolMsgs = getToolMessagesById(req);
          for (const call of forbiddenCalls) {
            observedErrors.set(call.id, toolMsgs.get(call.id) ?? "");
          }
          return { type: "text", text: "NO_BLOCKING_ISSUES" };
        }

        parentStep += 1;
        if (parentStep === 1) {
          return {
            type: "tool_calls",
            calls: [{ id: "parent-call", name: "subagent", arguments: { agent: "reviewer", task: "audit" } }],
          };
        }
        return { type: "text", text: "done" };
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
          "parent-reasoner",
        ],
        { cwd: setup.workDir, env: setup.env },
      );

      const { events } = await client.promptAndSettle("Run reviewer");

      // Every single forbidden tool call must have received an error result
      assert.equal(observedErrors.size, forbiddenCalls.length);
      for (const call of forbiddenCalls) {
        const msg = observedErrors.get(call.id) ?? "";
        assert.ok(
          /not found|not allowed|blocked/i.test(msg),
          `Expected error for ${call.id} (${call.name}), got: ${JSON.stringify(msg)}`,
        );
      }

      // Details should record toolErrorCount === 6
      const subEnd = events.find((ev) => ev.type === "tool_execution_end" && ev.toolName === "subagent");
      assert.ok(subEnd);
      assert.equal(subEnd.isError, false);
      const details = (subEnd.result as { details?: { toolErrorCount?: number } })?.details;
      assert.equal(details?.toolErrorCount, forbiddenCalls.length);

      // Zero workspace mutation
      assert.equal(existsSync(path.join(setup.workDir, "pwn.txt")), false);
      assert.equal(existsSync(path.join(setup.workDir, "pwn-bash.txt")), false);
      assert.equal(await readFile(path.join(setup.workDir, "src.ts"), "utf8"), beforeSrc);
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("allows read-only subagent delegation under /plan on, supports explicit model/thinking override, and rejects unknown agent", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupMockEnv(server.baseUrl);
    let client: RpcPiClient | null = null;

    try {
      // Create a temporary agent with explicit model + thinking override
      await writeFile(
        path.join(setup.agentDir, "agents", "deep-explorer.md"),
        [
          "---",
          "name: deep-explorer",
          "description: Deep readonly explorer",
          "tools: read, grep, find, ls, git_read",
          'model: "mock/override-reasoner"',
          'thinking: "high"',
          "---",
          "You are deep-explorer.",
        ].join("\n"),
        "utf8",
      );

      let parentStep = 0;
      const subagentRequests: CapturedChatRequest[] = [];

      server.setHandler((req) => {
        if (isSubagentRequest(req)) {
          subagentRequests.push(req);
          return { type: "text", text: `EXPLORED_BY_${req.model}_${String(req.body.reasoning_effort)}` };
        }

        parentStep += 1;
        if (parentStep === 1) {
          return {
            type: "tool_calls",
            calls: [
              { id: "p-plan-explorer", name: "subagent", arguments: { agent: "explorer", task: "locate src.ts" } },
            ],
          };
        }
        if (parentStep === 2) {
          return { type: "text", text: "plan explorer done" };
        }
        if (parentStep === 3) {
          return {
            type: "tool_calls",
            calls: [
              { id: "p-override", name: "subagent", arguments: { agent: "deep-explorer", task: "deep inspect" } },
              { id: "p-ghost", name: "subagent", arguments: { agent: "ghost", task: "missing agent" } },
            ],
          };
        }
        return { type: "text", text: "override and ghost done" };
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
          "parent-reasoner",
          "--thinking",
          "low",
        ],
        { cwd: setup.workDir, env: setup.env },
      );

      // 1) Turn on /plan and delegate to explorer
      const planOn = await client.sendCommand("/plan on");
      assert.equal(planOn.response.success, true);

      const firstRun = await client.promptAndSettle("Explore in plan mode");
      const explorerEnd = firstRun.events.find(
        (ev) => ev.type === "tool_execution_end" && ev.toolCallId === "p-plan-explorer",
      );
      assert.ok(explorerEnd);
      assert.equal(explorerEnd.isError, false);
      assert.equal(subagentRequests.length, 1);
      assert.deepEqual(getToolNames(subagentRequests[0]!).sort(), ["find", "git_read", "grep", "ls", "read"]);
      assert.equal(subagentRequests[0]!.model, "parent-reasoner");
      assert.equal(subagentRequests[0]!.body.reasoning_effort, "low");

      // 2) Model + thinking override AND unknown agent ghost
      const secondRun = await client.promptAndSettle("Run override and ghost");
      const overrideEnd = secondRun.events.find(
        (ev) => ev.type === "tool_execution_end" && ev.toolCallId === "p-override",
      );
      assert.ok(overrideEnd);
      assert.equal(overrideEnd.isError, false);
      assert.equal(subagentRequests.length, 2);
      assert.equal(subagentRequests[1]!.model, "override-reasoner");
      assert.equal(subagentRequests[1]!.body.reasoning_effort, "high");

      const ghostEnd = secondRun.events.find(
        (ev) => ev.type === "tool_execution_end" && ev.toolCallId === "p-ghost",
      );
      assert.ok(ghostEnd);
      assert.equal(ghostEnd.isError, true);
      const ghostText = extractMessageText((ghostEnd.result as { content?: unknown })?.content);
      assert.match(ghostText, /Unknown subagent 'ghost'/);
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("discovers bundled explorer/reviewer out-of-the-box after pi install without copying agents/*.md, and lets user agents override bundled ones", async () => {
    const server = await startMockOpenAiServer();
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-phase2-pkg-agents-"));
    let client: RpcPiClient | null = null;

    try {
      const agentDir = path.join(tmp, "fresh-agent-home");
      const workDir = path.join(tmp, "work");
      await mkdir(agentDir, { recursive: true });
      await mkdir(workDir, { recursive: true });

      const modelsJson = {
        providers: {
          mock: {
            baseUrl: server.baseUrl,
            api: "openai-completions",
            apiKey: "mock-key",
            models: [{ id: "parent-reasoner", name: "Parent Reasoner", reasoning: true }],
          },
        },
      };
      await writeFile(path.join(agentDir, "models.json"), JSON.stringify(modelsJson, null, 2), "utf8");

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
        PI_OFFLINE: "1",
        PATH: existsSync(LOCAL_PI_BIN_DIR)
          ? `${LOCAL_PI_BIN_DIR}${path.delimiter}${process.env.PATH ?? ""}`
          : process.env.PATH,
      };

      // Install via official Pi Package CLI with ZERO files under <agentDir>/agents/
      const installRun = spawnSync("pi", ["install", REPO_ROOT], { env, encoding: "utf8" });
      assert.equal(installRun.status, 0, installRun.stderr);

      let parentCall = 0;
      const subagentRequests: CapturedChatRequest[] = [];

      server.setHandler((req) => {
        if (!getToolNames(req).includes("subagent")) {
          subagentRequests.push(req);
          return { type: "text", text: "EXPLORE_OK" };
        }
        parentCall += 1;
        if (parentCall === 1) {
          return {
            type: "tool_calls",
            calls: [{ id: "pkg-exp-1", name: "subagent", arguments: { agent: "explorer", task: "find entry" } }],
          };
        }
        if (parentCall === 3) {
          return {
            type: "tool_calls",
            calls: [{ id: "pkg-exp-2", name: "subagent", arguments: { agent: "explorer", task: "find override" } }],
          };
        }
        return { type: "text", text: "done" };
      });

      client = new RpcPiClient(
        [
          "--no-session",
          "--no-mcp",
          "--no-approve",
          "--offline",
          "--no-skills",
          "--no-themes",
          "--provider",
          "mock",
          "--model",
          "parent-reasoner",
        ],
        { cwd: workDir, env },
      );

      // 1) Bundled explorer works immediately with no <agentDir>/agents/ directory
      const first = await client.promptAndSettle("Use bundled explorer");
      const firstEnd = first.events.find((ev) => ev.type === "tool_execution_end" && ev.toolCallId === "pkg-exp-1");
      assert.ok(firstEnd);
      assert.equal(firstEnd.isError, false);
      assert.equal(subagentRequests.length, 1);
      assert.ok(subagentRequests[0]!.systemText.includes("只读代码库探索子智能体"));
      assert.ok(!subagentRequests[0]!.systemText.includes("工程执行纪律"), "Subagent must NOT inherit bundled APPEND_SYSTEM.md");
      assert.deepEqual(getToolNames(subagentRequests[0]!).sort(), ["find", "git_read", "grep", "ls", "read"]);

      // 2) User override in <agentDir>/agents/explorer.md takes precedence dynamically on next call
      await mkdir(path.join(agentDir, "agents"), { recursive: true });
      await writeFile(
        path.join(agentDir, "agents", "explorer.md"),
        `---\nname: explorer\ntools: read, grep\n---\nCUSTOM_OVERRIDE_EXPLORER_999\n`,
        "utf8",
      );

      const second = await client.promptAndSettle("Use overridden explorer");
      const secondEnd = second.events.find((ev) => ev.type === "tool_execution_end" && ev.toolCallId === "pkg-exp-2");
      assert.ok(secondEnd);
      assert.equal(secondEnd.isError, false);
      assert.equal(subagentRequests.length, 2);
      assert.ok(subagentRequests[1]!.systemText.includes("CUSTOM_OVERRIDE_EXPLORER_999"));
      assert.deepEqual(getToolNames(subagentRequests[1]!).sort(), ["grep", "read"]);
    } finally {
      await client?.close();
      await server.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("preserves resolved PI_CODING_AGENT_DIR when parent uses a relative config dir and delegates into a subdirectory cwd", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupMockEnv(server.baseUrl);
    let client: RpcPiClient | null = null;

    try {
      // Create a relative config directory symlink inside workDir and a separate subdirectory cwd="sub".
      const relAgentName = "rel-agent-cfg";
      await symlink(setup.agentDir, path.join(setup.workDir, relAgentName));
      const subDir = path.join(setup.workDir, "sub");
      await mkdir(subDir, { recursive: true });
      await writeFile(path.join(subDir, "sub-file.txt"), "SUB_DIR_MARKER\n", "utf8");

      let parentStep = 0;
      let subagentSawModel = "";

      server.setHandler((req) => {
        if (isSubagentRequest(req)) {
          subagentSawModel = req.model;
          return { type: "text", text: "SUBDIR_EXPLORE_OK" };
        }
        parentStep += 1;
        if (parentStep === 1) {
          return {
            type: "tool_calls",
            calls: [
              {
                id: "p-sub-cwd",
                name: "subagent",
                arguments: { agent: "explorer", task: "inspect sub", cwd: "sub" },
              },
            ],
          };
        }
        return { type: "text", text: "done" };
      });

      const relEnv: NodeJS.ProcessEnv = {
        ...setup.env,
        PI_CODING_AGENT_DIR: relAgentName,
      };

      client = new RpcPiClient(
        [
          "--no-session",
          "--no-extensions",
          "--extension",
          ENTRY_PATH,
          "--provider",
          "mock",
          "--model",
          "parent-reasoner",
        ],
        { cwd: setup.workDir, env: relEnv },
      );

      const { events } = await client.promptAndSettle("Delegate into sub directory");
      const subEnd = events.find((ev) => ev.type === "tool_execution_end" && ev.toolCallId === "p-sub-cwd");
      assert.ok(subEnd, "Subagent call in subdirectory should complete");
      assert.equal(subEnd.isError, false, JSON.stringify(subEnd.result));
      assert.equal(subagentSawModel, "parent-reasoner");
      assert.equal(extractMessageText((subEnd.result as { content?: unknown })?.content), "SUBDIR_EXPLORE_OK");
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("supports non-git reviewer audit via read/grep with real line numbers and preserves same-version parent prefix stability", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupMockEnv(server.baseUrl);
    let client: RpcPiClient | null = null;

    try {
      // Create a genuine non-git workspace outside setup.workDir
      const nonGitDir = path.join(setup.root, "non-git-app");
      await mkdir(path.join(nonGitDir, "src"), { recursive: true });
      await writeFile(
        path.join(nonGitDir, "SPEC.md"),
        "Invariant: dropPrivateEntry must strip every private helper path.\n",
        "utf8",
      );
      await writeFile(
        path.join(nonGitDir, "src", "guard.ts"),
        [
          "export function dropPrivateEntry(entry: string): boolean {",
          "  if (entry.startsWith(\"server/\")) return true;",
          "  return false; // NON_GIT_BUG_LINE_3",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const gitCheck = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
        cwd: nonGitDir,
        encoding: "utf8",
      });
      assert.notEqual(gitCheck.status, 0, "nonGitDir must not be inside a git repository");

      const parentRequests: CapturedChatRequest[] = [];
      const subagentRequests: CapturedChatRequest[] = [];
      let subStep = 0;
      let parentStep = 0;
      let sawReadOutput = "";
      let sawGrepOutput = "";

      server.setHandler((req) => {
        if (isSubagentRequest(req)) {
          subagentRequests.push(req);
          subStep += 1;
          if (subStep === 1) {
            return {
              type: "tool_calls",
              calls: [
                { id: "ng-read", name: "read", arguments: { path: "src/guard.ts" } },
                { id: "ng-grep", name: "grep", arguments: { pattern: "NON_GIT_BUG_LINE_3", path: "src" } },
              ],
            };
          }
          const toolMsgs = getToolMessagesById(req);
          sawReadOutput = toolMsgs.get("ng-read") ?? "";
          sawGrepOutput = toolMsgs.get("ng-grep") ?? "";
          return {
            type: "text",
            text: "NEEDS_FIX\n\nBlocking findings:\n- [P1][R1] src/guard.ts:3：仅过滤 server/ 前缀，遗漏私有 helper 路径。",
          };
        }

        parentRequests.push(req);
        parentStep += 1;
        if (parentStep === 1) {
          return {
            type: "tool_calls",
            calls: [
              {
                id: "p-nongit-review",
                name: "subagent",
                arguments: {
                  agent: "reviewer",
                  task: "Workspace is non-git. Spec: SPEC.md. Modified: src/guard.ts. Verification: unit smoke passed; check unverified private helper redaction boundary.",
                },
              },
            ],
          };
        }
        return { type: "text", text: "Reviewed non-git workspace and received finding." };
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
          "parent-reasoner",
        ],
        { cwd: nonGitDir, env: setup.env },
      );

      const { events } = await client.promptAndSettle("Review non-git fix");
      const subEnd = events.find((ev) => ev.type === "tool_execution_end" && ev.toolCallId === "p-nongit-review");
      assert.ok(subEnd, "Subagent call in non-git dir should complete");
      assert.equal(subEnd.isError, false, JSON.stringify(subEnd.result));

      const resultObj = subEnd.result as {
        content?: unknown;
        details?: { toolCallCount?: number; toolErrorCount?: number; usage?: { totalTokens?: number } };
      };
      const reportText = extractMessageText(resultObj?.content);
      assert.match(reportText, /NEEDS_FIX/);
      assert.match(reportText, /src\/guard\.ts:3/);
      assert.equal(resultObj?.details?.toolCallCount, 2);
      assert.equal(resultObj?.details?.toolErrorCount, 0);
      assert.ok((resultObj?.details?.usage?.totalTokens ?? 0) > 0, "Subagent details.usage should be populated");

      // Subagent system prompt includes non-git guidance and isolates parent APPEND_SYSTEM.md
      assert.equal(subagentRequests.length, 2);
      assert.ok(subagentRequests[0]!.systemText.includes("非 Git 目录"), "reviewer.md must include non-git fallback guidance");
      assert.ok(!subagentRequests[0]!.systemText.includes(setup.mainAppendMarker), "Subagent must isolate parent APPEND_SYSTEM.md");
      assert.ok(sawReadOutput.includes("3:   return false; // NON_GIT_BUG_LINE_3"), `Expected line-numbered read output, got: ${sawReadOutput}`);
      assert.ok(sawGrepOutput.includes("NON_GIT_BUG_LINE_3"), `Expected grep hit, got: ${sawGrepOutput}`);

      // Same-version parent multi-turn prefix stability (system + ordered tools[] byte-identical)
      assert.equal(parentRequests.length, 2);
      assert.ok(parentRequests[0]!.systemText.includes("Autonomous high-risk review gate"));
      assert.equal(parentRequests[1]!.systemText, parentRequests[0]!.systemText, "Parent system prompt must stay byte-identical across turns");
      assert.equal(
        JSON.stringify(parentRequests[1]!.tools),
        JSON.stringify(parentRequests[0]!.tools),
        "Parent ordered tools[] must stay byte-identical across turns",
      );
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });
});
