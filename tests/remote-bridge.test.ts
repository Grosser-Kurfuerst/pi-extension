import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extensionDefault, { DONE_WIDGET_KEY } from "../extensions/index.ts";
import {
  BridgeClientError,
  cancelBridgeTask,
  listBridges,
  resolveBridgeTarget,
  sendBridgeRequest,
  startBridgeTask,
  waitBridgeTask,
} from "../bridge/client.ts";
import type { TailSnapshot } from "../extensions/lib/bash-output-buffer.ts";
import type { BgTaskRecord } from "../extensions/lib/bg-task-manager.ts";
import {
  GOAL_START_MESSAGE_TYPE,
  GOAL_STOP_REASON_USER,
  GOAL_WAKE_MESSAGE_TYPE,
  stopGoal,
} from "../extensions/lib/goal-state.ts";
import { loadBridgeConfig, loadUiConfig } from "../extensions/lib/pi-config.ts";
import { createRuntimeState, type HostMode, type RuntimeState } from "../extensions/lib/runtime-state.ts";
import {
  BRIDGE_STATUS_KEY,
  ERROR_TEXT_MAX_BYTES,
  FINAL_SUMMARY_MAX_BYTES,
  MAX_BRIDGE_REQUEST_BYTES,
  registerRemoteBridge,
  type BridgeTaskResult,
} from "../extensions/modules/remote-bridge.ts";
import {
  extractMessageText,
  startMockOpenAiServer,
  type CapturedChatRequest,
} from "./helpers/mock-openai-server.ts";
import { RpcPiClient } from "./helpers/rpc-pi-client.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY_PATH = path.join(REPO_ROOT, "extensions", "index.ts");

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withAgentDir(
  settings: unknown,
  fn: (env: NodeJS.ProcessEnv, agentDir: string) => Promise<void>,
): Promise<void> {
  await withTempDir("pi-bridge-cfg-", async (agentDir) => {
    if (settings !== undefined) {
      const content = typeof settings === "string" ? settings : JSON.stringify(settings, null, 2);
      await writeFile(path.join(agentDir, "settings.json"), content, "utf8");
    }
    await fn({ ...process.env, PI_CODING_AGENT_DIR: agentDir }, agentDir);
  });
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for condition");
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
  }
}

async function waitForLivePid(pidFile: string): Promise<number> {
  await waitForCondition(() => existsSync(pidFile));
  const pid = Number.parseInt((await readFile(pidFile, "utf8")).trim(), 10);
  assert.ok(Number.isInteger(pid) && pid > 0, `invalid pid in ${pidFile}`);
  assert.equal(isPidAlive(pid), true, `pid ${pid} must be alive`);
  return pid;
}

function getLastUserText(req: CapturedChatRequest): string {
  for (let i = req.messages.length - 1; i >= 0; i -= 1) {
    if (req.messages[i]?.role === "user") return extractMessageText(req.messages[i]!.content);
  }
  return "";
}

function getAllUserTexts(req: CapturedChatRequest): string {
  return req.messages
    .filter((m) => m.role === "user")
    .map((m) => extractMessageText(m.content))
    .join("\n---\n");
}

async function expectBridgeError(
  action: () => Promise<unknown>,
  code: string,
  messageMatch?: RegExp,
  label?: string,
): Promise<void> {
  await assert.rejects(
    action,
    (err: unknown) => {
      assert.ok(err instanceof BridgeClientError, label);
      assert.equal(err.code, code, label);
      if (messageMatch) assert.match(err.message, messageMatch, label);
      return true;
    },
    label,
  );
}

async function startAndWait(params: {
  task: string;
  target?: string;
  cwd?: string;
  socketDir?: string;
  timeoutMs?: number;
}): Promise<BridgeTaskResult> {
  const started = await startBridgeTask(params);
  return (await waitBridgeTask({
    taskId: started.taskId,
    target: started.bridgeId,
    socketDir: params.socketDir,
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
  })) as BridgeTaskResult;
}

function makeEmptyTailSnapshot(): TailSnapshot {
  return {
    content: "",
    truncated: false,
    truncatedBy: null,
    totalLines: 0,
    totalBytes: 0,
    outputLines: 0,
    outputBytes: 0,
    lastLinePartial: false,
    firstLineExceedsLimit: false,
    maxLines: 30,
    maxBytes: 4096,
  };
}

function createUnitBridgeHarness(opts: {
  socketDir: string;
  cwd: string;
  autoStart?: boolean;
  startTimeoutMs?: number;
  mode?: HostMode;
  sessionId?: string;
  model?: { provider: string; id: string } | undefined;
  killTask?: (taskId: string) => Promise<{ ok: boolean; alreadyFinished?: boolean }>;
  stopActiveGoal?: (reason: string, ctx?: ExtensionContext) => boolean;
  onSendUserMessage?: (content: unknown, options?: unknown) => void;
}) {
  const state: RuntimeState = createRuntimeState();
  const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
  const handlers = new Map<string, Array<(event: any, ctx: ExtensionContext) => any>>();
  const sentUserMessages: Array<{ content: unknown; options?: unknown }> = [];
  const dispatchArgs: string[] = [];
  const statuses: Array<{ key: string; text: string | undefined }> = [];
  const notifications: Array<{ message: string; level: string }> = [];

  let deferDispatch = false;
  let idle = true;
  let pendingMessages = false;
  let abortCalls = 0;
  let mode: HostMode = opts.mode ?? "tui";
  let model = "model" in opts ? opts.model : { provider: "mock", id: "mock-model" };
  let lastSendSnapshot: (<R>(fn: () => R) => R) | null = null;

  const pi = {
    registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
      commands.set(name, def.handler);
    },
    on(event: string, handler: (event: any, ctx: ExtensionContext) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    sendUserMessage(content: unknown, options?: unknown) {
      if (typeof content === "string" && content.startsWith("/bridge ")) {
        const arg = content.slice("/bridge ".length);
        dispatchArgs.push(arg);
        if (!deferDispatch) void commands.get("bridge")?.(arg, ctx);
        return;
      }
      lastSendSnapshot = AsyncLocalStorage.snapshot();
      sentUserMessages.push({ content, options });
      opts.onSendUserMessage?.(content, options);
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    mode,
    hasUI: mode === "tui" || mode === "rpc",
    cwd: opts.cwd,
    get model() {
      return model;
    },
    sessionManager: {
      getSessionId: () => opts.sessionId ?? "sess-unit-1",
      getBranch: () => [],
    },
    ui: {
      setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
      notify: (message: string, level: string) => notifications.push({ message, level }),
    },
    isIdle: () => idle,
    hasPendingMessages: () => pendingMessages,
    abort: () => {
      abortCalls += 1;
    },
  } as unknown as ExtensionContext;

  const killedBgIds: string[] = [];
  const controller = registerRemoteBridge(pi, state, {
    config: { autoStart: opts.autoStart ?? false },
    socketDir: opts.socketDir,
    startTimeoutMs: opts.startTimeoutMs ?? 500,
    asyncBash: {
      manager: {
        killTask: async (taskId: string) => {
          killedBgIds.push(taskId);
          if (opts.killTask) return opts.killTask(taskId);
          const rec = state.bgTasks.get(taskId);
          if (rec) rec.status = "cancelled";
          return { ok: true, alreadyFinished: false };
        },
      },
    },
    goalMode: {
      stopActiveGoal: (reason: string, targetCtx?: ExtensionContext) => {
        if (opts.stopActiveGoal) return opts.stopActiveGoal(reason, targetCtx);
        const stopped = stopGoal(state.goal, reason);
        if (stopped) controller.onGoalTerminal(state.goal, targetCtx ?? ctx);
        return stopped;
      },
    },
  });

  const emit = async (eventName: string, event: Record<string, unknown>) => {
    for (const handler of handlers.get(eventName) ?? []) {
      await handler(event, ctx);
    }
  };

  return {
    state,
    ctx,
    controller,
    sentUserMessages,
    dispatchArgs,
    statuses,
    notifications,
    killedBgIds,
    setDeferDispatch: (next: boolean) => {
      deferDispatch = next;
    },
    getAbortCalls: () => abortCalls,
    setIdle: (next: boolean) => {
      idle = next;
    },
    setPendingMessages: (next: boolean) => {
      pendingMessages = next;
    },
    setModel: (next: { provider: string; id: string } | undefined) => {
      model = next;
    },
    async runBridgeCommand(args: string) {
      const cmd = commands.get("bridge");
      assert.ok(cmd, "/bridge command must be registered");
      await cmd(args, ctx);
    },
    runInLastSendContext: <R>(fn: () => R): R => (lastSendSnapshot ?? ((cb: () => R) => cb()))(fn),
    async startRunForLastPrompt(runOpts?: { goalRunId?: string; prompt?: string }) {
      const last = sentUserMessages.at(-1)?.content;
      const prompt = runOpts?.prompt ?? (typeof last === "string" ? last : "");
      const runInCtx = lastSendSnapshot ?? (<R>(fn: () => R) => fn());
      await runInCtx(async () => {
        if (runOpts?.goalRunId) {
          state.currentRunGoalId = runOpts.goalRunId;
          await emit("before_agent_start", {
            type: "before_agent_start",
            messageType: "custom",
            message: { customType: "goal-start", details: { goalRunId: runOpts.goalRunId } },
          });
        } else {
          await emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt });
        }
        await emit("agent_start", { type: "agent_start" });
      });
    },
    publishFakeBgTask(params: {
      id: string;
      bridgeTaskId: string;
      command?: string;
      pid?: number;
      goalRunId?: string;
    }): BgTaskRecord {
      const record: BgTaskRecord = {
        id: params.id,
        command: params.command ?? "sleep 60",
        cwd: opts.cwd,
        pid: params.pid ?? 999999,
        status: "running",
        backgrounded: true,
        branchEpoch: state.branchEpoch,
        ...(params.goalRunId ? { goalRunId: params.goalRunId } : {}),
        bridgeTaskId: params.bridgeTaskId,
        logPath: "",
        exitCode: null,
        signalCode: null,
        startedAt: Date.now(),
        timeoutSeconds: 60,
      };
      state.bgTasks.set(record.id, {
        id: record.id,
        command: record.command,
        status: record.status,
        branchEpoch: record.branchEpoch,
        ...(record.goalRunId ? { goalRunId: record.goalRunId } : {}),
        bridgeTaskId: record.bridgeTaskId,
        logPath: "",
      });
      controller.onBgTaskPublished(record);
      return record;
    },
    async emitAssistant(text: string, extra?: Record<string, unknown>) {
      await emit("message_end", {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text }], ...extra },
      });
    },
    emit,
  };
}

async function setupRpcBridgeEnv(
  baseUrl: string,
  options?: { autoStart?: boolean; initGit?: boolean; extraSkills?: Record<string, string> },
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-b6b-"));
  const agentDir = path.join(root, "agent");
  const workDir = path.join(root, "work");
  const sessionDir = path.join(root, "sess");
  const tmpDir = path.join(root, "tmp");
  await Promise.all([
    mkdir(agentDir, { recursive: true }),
    mkdir(workDir, { recursive: true }),
    mkdir(sessionDir, { recursive: true }),
    mkdir(tmpDir, { recursive: true }),
  ]);

  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify(
      {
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
      },
      null,
      2,
    ),
    "utf8",
  );

  if (options?.autoStart !== undefined) {
    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ piKit: { bridge: { autoStart: options.autoStart } } }),
      "utf8",
    );
  }

  for (const [skillName, body] of Object.entries(options?.extraSkills ?? {})) {
    const skillDir = path.join(agentDir, "skills", skillName);
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, "SKILL.md"), body, "utf8");
  }

  if (options?.initGit) {
    execFileSync("git", ["init", "-q"], { cwd: workDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: workDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: workDir });
    await writeFile(path.join(workDir, "tracked.txt"), "initial\n", "utf8");
    execFileSync("git", ["add", "tracked.txt"], { cwd: workDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: workDir });
  }

  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const socketDir = path.join(tmpDir, `pi-kit-bridge-${uid}`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    TMPDIR: tmpDir,
    PI_BG_YIELD_SECONDS: "1",
  };
  return { root, agentDir, workDir, sessionDir, tmpDir, socketDir, env };
}

function spawnRpcBridgePi(
  setup: Awaited<ReturnType<typeof setupRpcBridgeEnv>>,
  opts?: { persistSession?: boolean; extensions?: string[] },
): RpcPiClient {
  const extensions = opts?.extensions ?? [ENTRY_PATH];
  const args = [
    ...(opts?.persistSession ? ["--session-dir", setup.sessionDir] : ["--no-session"]),
    "--no-extensions",
    ...extensions.flatMap((ext) => ["--extension", ext]),
    "--provider",
    "mock",
    "--model",
    "mock-model",
  ];
  return new RpcPiClient(args, { cwd: setup.workDir, env: setup.env, closeMode: "eof" });
}

describe("Phase 6a: Pi global bridge config", () => {
  const SECRET = "bridge-secret-token-9981";

  it("loadBridgeConfig defaults autoStart to false, reads explicit booleans, and strips UTF-8 BOM", async () => {
    const cases: Array<{ name: string; settings: unknown; expected: { autoStart: boolean } }> = [
      { name: "missing settings.json", settings: undefined, expected: { autoStart: false } },
      { name: "empty object", settings: {}, expected: { autoStart: false } },
      { name: "missing piKit", settings: { other: 1 }, expected: { autoStart: false } },
      {
        name: "missing piKit.bridge alongside ui/webSearch",
        settings: { piKit: { ui: { bell: false }, webSearch: { provider: "exa" } } },
        expected: { autoStart: false },
      },
      { name: "empty piKit.bridge", settings: { piKit: { bridge: {} } }, expected: { autoStart: false } },
      { name: "explicit autoStart false", settings: { piKit: { bridge: { autoStart: false } } }, expected: { autoStart: false } },
      {
        name: "explicit autoStart true",
        settings: { piKit: { bridge: { autoStart: true }, ui: { compactTools: false } } },
        expected: { autoStart: true },
      },
      {
        name: "UTF-8 BOM prefixed settings.json",
        settings: "\uFEFF" + JSON.stringify({ piKit: { bridge: { autoStart: true } } }),
        expected: { autoStart: true },
      },
    ];

    for (const c of cases) {
      await withAgentDir(c.settings, async (env) => {
        assert.deepEqual(await loadBridgeConfig(env), c.expected, c.name);
      });
    }
  });

  it("loadBridgeConfig rejects malformed JSON or invalid field types with redacted errors", async () => {
    const invalidCases: Array<{ name: string; settings: unknown; error: RegExp }> = [
      { name: "malformed JSON", settings: `{ "piKit": { "bridge": { "autoStart": "${SECRET}"`, error: /Invalid JSON in Pi config file settings\.json/ },
      { name: "non-object root", settings: [SECRET], error: /Pi config file settings\.json must contain a JSON object/ },
      { name: "non-object piKit", settings: { piKit: [SECRET] }, error: /settings\.json: 'piKit' must be an object/ },
      { name: "non-object piKit.bridge", settings: { piKit: { bridge: SECRET } }, error: /settings\.json: 'piKit\.bridge' must be an object/ },
      { name: "string autoStart", settings: { piKit: { bridge: { autoStart: SECRET } } }, error: /piKit\.bridge\.autoStart.*expected a boolean/ },
      { name: "numeric autoStart", settings: { piKit: { bridge: { autoStart: 1 } } }, error: /piKit\.bridge\.autoStart.*expected a boolean/ },
      { name: "null autoStart", settings: { piKit: { bridge: { autoStart: null } } }, error: /piKit\.bridge\.autoStart.*expected a boolean/ },
    ];

    for (const c of invalidCases) {
      await withAgentDir(c.settings, async (env) => {
        await assert.rejects(
          () => loadBridgeConfig(env),
          (err: unknown) => {
            assert.ok(err instanceof Error, c.name);
            assert.match(err.message, c.error, c.name);
            assert.ok(!err.message.includes(SECRET), `${c.name}: must not leak config value`);
            return true;
          },
        );
      });
    }
  });

  it("ignores project-local .pi/settings.json and preserves loadUiConfig behavior", async () => {
    await withTempDir("pi-bridge-workspace-", async (workDir) => {
      const previousCwd = process.cwd();
      try {
        await mkdir(path.join(workDir, ".pi"), { recursive: true });
        await writeFile(
          path.join(workDir, ".pi", "settings.json"),
          JSON.stringify({ piKit: { bridge: { autoStart: true } } }),
          "utf8",
        );
        process.chdir(workDir);

        await withAgentDir({ piKit: { ui: { compactTools: true, bell: false } } }, async (env) => {
          assert.deepEqual(await loadBridgeConfig(env), { autoStart: false });
          assert.deepEqual(await loadUiConfig(env), { compactTools: true, bell: false });
        });

        await writeFile(path.join(workDir, ".pi", "settings.json"), "{ invalid json", "utf8");
        await withAgentDir({ piKit: { bridge: { autoStart: true } } }, async (env) => {
          assert.deepEqual(await loadBridgeConfig(env), { autoStart: true });
        });
      } finally {
        process.chdir(previousCwd);
      }
    });
  });
});

describe("Phase 6b: remote-bridge protocol, permissions, routing, and state machine (unit)", () => {
  it("enforces 0o700/0o600 permissions, restricts autoStart to tui, and handles /bridge commands", async () => {
    await withTempDir("pi-b6b-unit-perm-", async (root) => {
      const socketDir = path.join(root, "sock");
      for (const mode of ["rpc", "json", "print"] as const) {
        const h = createUnitBridgeHarness({ socketDir, cwd: root, autoStart: true, mode });
        await h.controller.onSessionStart(h.ctx);
        assert.equal(h.controller.getState().listening, false, `${mode} must not autoStart`);
        if (mode === "json" || mode === "print") {
          await h.runBridgeCommand("on");
          assert.equal(h.controller.getState().listening, false, `${mode} must reject /bridge on`);
        }
        await h.controller.onSessionShutdown();
      }

      const tui = createUnitBridgeHarness({ socketDir, cwd: root, autoStart: true, mode: "tui" });
      try {
        await tui.controller.onSessionStart(tui.ctx);
        const st = tui.controller.getState();
        assert.equal(st.listening, true);
        assert.ok(st.socketPath && existsSync(st.socketPath));
        assert.equal((await stat(socketDir)).mode & 0o777, 0o700);
        assert.equal((await stat(st.socketPath)).mode & 0o777, 0o600);
        assert.deepEqual(tui.statuses.at(-1), { key: BRIDGE_STATUS_KEY, text: "BRIDGE" });

        await tui.runBridgeCommand("off");
        assert.equal(tui.controller.getState().listening, false);
        assert.equal(existsSync(st.socketPath), false);
        assert.deepEqual(tui.statuses.at(-1), { key: BRIDGE_STATUS_KEY, text: undefined });

        await tui.runBridgeCommand("on bad/name");
        assert.equal(tui.controller.getState().listening, false);

        await tui.runBridgeCommand("on worker_1");
        assert.equal(tui.controller.getState().listening, true);
        assert.deepEqual(tui.statuses.at(-1), { key: BRIDGE_STATUS_KEY, text: "BRIDGE:worker_1" });

        const discovered = await listBridges({ socketDir });
        assert.equal(discovered.length, 1);
        assert.equal(discovered[0]!.name, "worker_1");
        assert.equal(discovered[0]!.cwd, root);
        assert.equal(discovered[0]!.model, "mock/mock-model");
        assert.equal(discovered[0]!.busy, false);
        assert.equal(discovered[0]!.activeTaskId, null);
      } finally {
        await tui.controller.onSessionShutdown();
      }
    });
  });

  it("filters dead sockets, resolves realpath symlinks, and reports ambiguous same-cwd or duplicate-name bridges", async () => {
    await withTempDir("pi-b6b-unit-route-", async (root) => {
      const socketDir = path.join(root, "sock");
      const repoA = path.join(root, "repo-a");
      const repoASymlink = path.join(root, "repo-a-link");
      const repoB = path.join(root, "repo-b");
      await mkdir(socketDir, { recursive: true, mode: 0o700 });
      await mkdir(repoA, { recursive: true });
      await mkdir(repoB, { recursive: true });
      await symlink(repoA, repoASymlink);
      await writeFile(path.join(socketDir, "b-dead0001.sock"), "not a socket", "utf8");

      const h1 = createUnitBridgeHarness({ socketDir, cwd: repoA, mode: "tui" });
      const h2 = createUnitBridgeHarness({ socketDir, cwd: repoA, mode: "tui" });
      const h3 = createUnitBridgeHarness({ socketDir, cwd: repoB, mode: "tui" });
      try {
        await h1.runBridgeCommand("on same-name");
        await h2.runBridgeCommand("on same-name");
        await h3.runBridgeCommand("on unique-b");

        assert.equal((await listBridges({ socketDir })).length, 3, "dead socket must be filtered out");
        assert.equal((await listBridges({ socketDir, cwd: repoASymlink })).length, 2);
        assert.equal((await resolveBridgeTarget({ socketDir, cwd: repoB })).bridgeId, h3.controller.getState().bridgeId);

        await assert.rejects(
          () => resolveBridgeTarget({ socketDir, cwd: repoASymlink }),
          (err: unknown) => {
            assert.ok(err instanceof BridgeClientError);
            assert.equal(err.code, "AMBIGUOUS_TARGET");
            assert.ok(err.message.includes(h1.controller.getState().bridgeId!));
            assert.ok(err.message.includes(h2.controller.getState().bridgeId!));
            assert.ok(err.message.includes("inTmux="));
            assert.ok(err.message.includes("busy="));
            return true;
          },
        );

        await expectBridgeError(() => resolveBridgeTarget({ socketDir, target: "same-name" }), "AMBIGUOUS_TARGET");
        const byId = await resolveBridgeTarget({ socketDir, target: h1.controller.getState().bridgeId! });
        assert.equal(byId.bridgeId, h1.controller.getState().bridgeId);

        await expectBridgeError(
          () => resolveBridgeTarget({ socketDir, cwd: path.join(root, "missing") }),
          "BRIDGE_NOT_FOUND",
          /\/bridge on/,
        );
      } finally {
        await h1.controller.onSessionShutdown();
        await h2.controller.onSessionShutdown();
        await h3.controller.onSessionShutdown();
      }
    });
  });

  it("validates pre-start rules, serializes concurrent starts, trims leading slash whitespace, and enforces 2 MiB limit", async () => {
    await withTempDir("pi-b6b-unit-start-", async (root) => {
      const socketDir = path.join(root, "sock");
      const h = createUnitBridgeHarness({ socketDir, cwd: root, mode: "tui", startTimeoutMs: 500 });
      try {
        await h.runBridgeCommand("on gate");
        const sockPath = h.controller.getState().socketPath!;

        for (const badCmd of [
          "/plan status", "/plan on", "/bridge off", "/tasks", "/model", "/reload",
          "/goal", "/goal status", "/goal stop", "/skill:", "   /plan status",
        ]) {
          await expectBridgeError(
            () => startBridgeTask({ task: badCmd, socketDir, cwd: root }),
            "UNSUPPORTED_COMMAND",
            undefined,
            `expected UNSUPPORTED_COMMAND for ${JSON.stringify(badCmd)}`,
          );
        }
        assert.equal(h.sentUserMessages.length, 0);

        await expectBridgeError(() => startBridgeTask({ task: "/goal --max-turns 0 fix", socketDir, cwd: root }), "INVALID_PARAMS");
        await expectBridgeError(() => startBridgeTask({ task: "   ", socketDir, cwd: root }), "INVALID_PARAMS");
        await expectBridgeError(
          () => sendBridgeRequest(sockPath, { type: "start", task: "hello", mode: "steer" } as unknown as { type: "start"; task: string }),
          "INVALID_PARAMS",
        );

        h.state.plan.active = true;
        await expectBridgeError(() => startBridgeTask({ task: "  /goal implement X", socketDir, cwd: root }), "PLAN_MODE_ACTIVE");
        h.state.plan.active = false;

        h.setModel(undefined);
        await expectBridgeError(() => startBridgeTask({ task: "hello", socketDir, cwd: root }), "NO_MODEL");
        h.setModel({ provider: "mock", id: "mock-model" });

        h.state.goal.active = true;
        h.state.goal.phase = "waiting_bg";
        h.setIdle(true);
        await expectBridgeError(() => startBridgeTask({ task: "hello", socketDir, cwd: root }), "BUSY");
        h.state.goal.active = false;
        h.state.goal.phase = "idle";

        const [r1, r2] = await Promise.allSettled([
          startBridgeTask({ task: "   /skill:demo arg1", socketDir, cwd: root }),
          startBridgeTask({ task: "   /goal do thing --max-turns 2", socketDir, cwd: root }),
        ]);
        const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
        const rejected = [r1, r2].filter((r) => r.status === "rejected");
        assert.equal(fulfilled.length, 1);
        assert.equal(rejected.length, 1);
        assert.ok(rejected[0]!.reason instanceof BridgeClientError);
        assert.equal(rejected[0]!.reason.code, "BUSY");
        assert.equal(h.sentUserMessages.length, 1);
        const wonContent = h.sentUserMessages[0]!.content as string;
        assert.ok(wonContent.startsWith("/"), "leading whitespace must be trimmed");
        assert.deepEqual(h.sentUserMessages[0]!.options, { expandPromptTemplates: true });

        if (wonContent.startsWith("/goal ")) {
          h.state.goal.active = true;
          h.state.goal.goalRunId = "goal-race-start";
          h.state.goal.status = "active";
          h.state.goal.phase = "running";
          await h.startRunForLastPrompt({ goalRunId: "goal-race-start" });
          await h.emitAssistant("done");
          h.state.goal.active = false;
          h.state.goal.status = "completed";
          h.state.goal.phase = "idle";
        } else {
          await h.startRunForLastPrompt();
          await h.emitAssistant("done");
        }
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        const res = (await waitBridgeTask({ taskId: fulfilled[0]!.value.taskId, socketDir, cwd: root })) as BridgeTaskResult;
        assert.equal(res.status, "completed");

        const oversizeReply = await new Promise<string>((resolve, reject) => {
          const sock = net.createConnection(sockPath);
          let data = "";
          sock.on("data", (chunk: Buffer) => {
            data += chunk.toString("utf8");
          });
          sock.once("error", reject);
          sock.once("close", () => resolve(data));
          sock.once("connect", () => sock.write("a".repeat(MAX_BRIDGE_REQUEST_BYTES + 16)));
        });
        const oversizeParsed = JSON.parse(oversizeReply.trim()) as { ok: boolean; error?: { code?: string } };
        assert.equal(oversizeParsed.ok, false);
        assert.equal(oversizeParsed.error?.code, "REQUEST_TOO_LARGE");
        assert.equal((await listBridges({ socketDir })).length, 1);
      } finally {
        await h.controller.onSessionShutdown();
      }
    });
  });

  it("handles start timeout, decideWake=false settlement, long-poll timeout, disconnect isolation, cache cap 20, and byte caps", async () => {
    await withTempDir("pi-b6b-unit-life-", async (root) => {
      const socketDir = path.join(root, "sock");
      const h = createUnitBridgeHarness({ socketDir, cwd: root, mode: "tui", startTimeoutMs: 80 });
      try {
        await h.runBridgeCommand("on life");

        // 1) startTimeoutMs failure when agent_start never arrives, plus __dispatch nonce replay/invalidation checks.
        const stalledRes = await startAndWait({ task: "never starts", socketDir, cwd: root });
        assert.equal(stalledRes.status, "failed");
        assert.match(stalledRes.error ?? "", /within timeout/i);
        const consumedDispatch = h.dispatchArgs.at(-1)!;
        const sentBeforeReplay = h.sentUserMessages.length;
        await h.runBridgeCommand(consumedDispatch);
        await h.runBridgeCommand("__dispatch invalid-nonce");
        assert.equal(h.sentUserMessages.length, sentBeforeReplay, "replayed or invalid __dispatch nonce must be a no-op");

        h.setDeferDispatch(true);
        const deferredCancel = await startBridgeTask({ task: "cancelled before dispatch", socketDir, cwd: root });
        const cancelledDispatch = h.dispatchArgs.at(-1)!;
        assert.equal((await cancelBridgeTask({ taskId: deferredCancel.taskId, socketDir, cwd: root })).status, "cancelled");
        h.setDeferDispatch(false);
        await h.runBridgeCommand(cancelledDispatch);
        assert.equal(h.sentUserMessages.length, sentBeforeReplay, "cancelled __dispatch nonce must not dispatch real prompt");

        // 2) Long-poll timeout, client abort disconnect without killing task, and decideWake(false) settlement.
        const started = await startBridgeTask({ task: "bg no-wake", socketDir, cwd: root });
        h.setIdle(false);
        await h.startRunForLastPrompt();
        await h.emit("tool_execution_start", { toolCallId: "tc-1", toolName: "bash", args: {} });
        const bgRecord = h.publishFakeBgTask({ id: "bg-nowake-1", bridgeTaskId: started.taskId, command: "sleep 1" });
        await h.emit("tool_execution_end", { toolCallId: "tc-1", toolName: "bash", result: {}, isError: false });
        await h.emitAssistant("中文摘要测试".repeat(2000), {
          usage: { input: 10, output: 20, cacheRead: 3, cacheWrite: 4, totalTokens: 37, cost: { total: 0.01 } },
        });
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);

        const runningSnap = await waitBridgeTask({ taskId: started.taskId, socketDir, cwd: root, timeoutMs: 60 });
        assert.equal(runningSnap.status, "running");
        if (runningSnap.status === "running") {
          assert.equal(runningSnap.turns, 1);
          assert.equal(runningSnap.toolCalls, 1);
          assert.equal(runningSnap.lastTool, "bash");
        }

        const ac = new AbortController();
        const abortedWait = waitBridgeTask({ taskId: started.taskId, socketDir, cwd: root, signal: ac.signal });
        setTimeout(() => ac.abort(), 30);
        await expectBridgeError(() => abortedWait, "ABORTED");
        assert.equal(h.controller.getState().activeTaskId, started.taskId);

        h.state.bgTasks.get("bg-nowake-1")!.status = "completed";
        h.controller.onBgTaskComplete(
          { task: { ...bgRecord, status: "completed", exitCode: 0 }, tailPreview: makeEmptyTailSnapshot() },
          false,
        );

        const doneRes = (await waitBridgeTask({ taskId: started.taskId, socketDir, cwd: root })) as BridgeTaskResult;
        assert.equal(doneRes.status, "completed");
        assert.ok(Buffer.byteLength(doneRes.finalSummary, "utf8") <= FINAL_SUMMARY_MAX_BYTES);
        assert.equal(doneRes.usage.totalTokens, 37);
        assert.equal(doneRes.usage.cost, 0.01);
        assert.equal(doneRes.changedFiles, undefined, "non-git directory omits changedFiles");

        // 3) Cache retains latest 20 completed results and evicts older ones; error text capped at 2 KiB.
        const ids: string[] = [];
        for (let i = 0; i < 22; i += 1) {
          const s = await startBridgeTask({ task: `batch-${i}`, socketDir, cwd: root });
          ids.push(s.taskId);
          await h.startRunForLastPrompt();
          await h.emitAssistant(
            `reply-${i}`,
            i === 21 ? { stopReason: "error", errorMessage: "E".repeat(4000) } : undefined,
          );
          h.controller.onAgentSettled({ aborted: false }, h.ctx);
          await waitBridgeTask({ taskId: s.taskId, socketDir, cwd: root });
        }
        await expectBridgeError(() => waitBridgeTask({ taskId: ids[0]!, socketDir, cwd: root }), "NOT_FOUND");
        await expectBridgeError(() => waitBridgeTask({ taskId: ids[1]!, socketDir, cwd: root }), "NOT_FOUND");
        const last = (await waitBridgeTask({ taskId: ids[21]!, socketDir, cwd: root })) as BridgeTaskResult;
        assert.equal(last.status, "failed");
        assert.ok(last.error && Buffer.byteLength(last.error, "utf8") <= ERROR_TEXT_MAX_BYTES);
      } finally {
        await h.controller.onSessionShutdown();
      }
    });
  });

  it("holds settlement until killTask finishes during /goal waiting_bg cancel and makes duplicate cancel idempotent", async () => {
    await withTempDir("pi-b6b-unit-cancel-", async (root) => {
      const socketDir = path.join(root, "sock");
      let killCompleted = false;
      let killCalls = 0;

      const h = createUnitBridgeHarness({
        socketDir,
        cwd: root,
        mode: "tui",
        killTask: async (bgId) => {
          killCalls += 1;
          await new Promise((r) => setTimeout(r, 120));
          killCompleted = true;
          const rec = h.state.bgTasks.get(bgId);
          if (rec) rec.status = "cancelled";
          return { ok: true, alreadyFinished: false };
        },
      });

      try {
        await h.runBridgeCommand("on cancel-race");
        const started = await startBridgeTask({ task: "/goal run long bg", socketDir, cwd: root });
        h.state.goal.active = true;
        h.state.goal.goalRunId = "goal-race-1";
        h.state.goal.status = "active";
        h.state.goal.phase = "running";
        h.setIdle(false);
        await h.startRunForLastPrompt({ goalRunId: "goal-race-1" });
        h.publishFakeBgTask({ id: "bg-race-1", bridgeTaskId: started.taskId, goalRunId: "goal-race-1", pid: 888888 });

        h.state.goal.phase = "waiting_bg";
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);

        let waitResolvedBeforeKillDone = false;
        const waitPromise = waitBridgeTask({ taskId: started.taskId, socketDir, cwd: root }).then((res) => {
          if (!killCompleted) waitResolvedBeforeKillDone = true;
          return res;
        });

        const cancel1Promise = cancelBridgeTask({ taskId: started.taskId, socketDir, cwd: root });
        await new Promise((r) => setTimeout(r, 25));
        const cancel2 = await cancelBridgeTask({ taskId: started.taskId, socketDir, cwd: root });
        assert.equal(cancel2.status, "cancelling");

        const [cancel1, waitRes] = await Promise.all([cancel1Promise, waitPromise]);
        assert.equal(cancel1.status, "cancelled");
        assert.equal(waitRes.status, "cancelled");
        assert.equal(waitResolvedBeforeKillDone, false, "wait must not settle before killTask finishes");
        assert.equal(killCompleted, true);
        assert.equal(killCalls, 1, "duplicate cancel must not kill twice");
        assert.equal(h.state.goal.active, false);

        const s2 = await startBridgeTask({ task: "still running", socketDir, cwd: root });
        h.setIdle(false);
        await h.startRunForLastPrompt();
        const offWaitAssertion = expectBridgeError(
          () => waitBridgeTask({ taskId: s2.taskId, socketDir, cwd: root }),
          "BRIDGE_CLOSED",
        );
        await new Promise((r) => setTimeout(r, 35));
        await h.runBridgeCommand("off");
        await offWaitAssertion;
        assert.equal(h.getAbortCalls(), 0, "/bridge off must not abort live LLM run");
      } finally {
        await h.controller.onSessionShutdown();
      }
    });
  });

  it("cleans up starting /goal on pre-agent_start cancel or startTimeout, keeps non-goal tasks isolated, and notifies independent bridgeConfigError", async () => {
    await withTempDir("pi-b6b-unit-prestart-", async (root) => {
      const socketDir = path.join(root, "sock");
      let seq = 0;
      const h = createUnitBridgeHarness({
        socketDir,
        cwd: root,
        mode: "tui",
        startTimeoutMs: 80,
        onSendUserMessage: (content) => {
          if (typeof content === "string" && content.startsWith("/goal ")) {
            seq += 1;
            h.state.goal.active = true;
            h.state.goal.goalRunId = `goal-prestart-${seq}`;
            h.state.goal.status = "active";
            h.state.goal.phase = "starting";
            h.state.goal.usedTurns = 0;
          }
        },
      });
      try {
        await h.runBridgeCommand("on prestart");

        // 1) /goal cancelled before agent_start clears state.goal.active.
        const gCancel = await startBridgeTask({ task: "/goal\nCancel before agent_start", socketDir, cwd: root });
        assert.equal(h.sentUserMessages.at(-1)?.content, "/goal Cancel before agent_start");
        assert.equal(h.state.goal.active, true);
        assert.equal((await cancelBridgeTask({ taskId: gCancel.taskId, socketDir, cwd: root })).status, "cancelled");
        assert.equal(h.state.goal.active, false, "pre-agent_start cancel must clear state.goal.active");
        assert.equal(((await waitBridgeTask({ taskId: gCancel.taskId, socketDir, cwd: root })) as BridgeTaskResult).status, "cancelled");

        // 2) /goal hitting startTimeoutMs clears state.goal.active.
        const gTimeout = await startBridgeTask({ task: "/goal\tTimeout before agent_start", socketDir, cwd: root });
        assert.equal(h.sentUserMessages.at(-1)?.content, "/goal Timeout before agent_start");
        assert.equal(h.state.goal.active, true);
        const timeoutRes = (await waitBridgeTask({ taskId: gTimeout.taskId, socketDir, cwd: root })) as BridgeTaskResult;
        assert.equal(timeoutRes.status, "failed");
        assert.match(timeoutRes.error ?? "", /within timeout/i);
        assert.equal(h.state.goal.active, false, "startTimeout must clear starting state.goal.active");

        // 3) Streaming human steer/followUp inputs must not leak into pendingExternalInputs.
        h.setIdle(false);
        await h.emit("input", { type: "input", text: "run tests", source: "interactive", streamingBehavior: "steer" });
        await h.emit("input", { type: "input", text: "run tests", source: "rpc", streamingBehavior: "followUp" });
        h.setIdle(true);

        const afterSteer = await startBridgeTask({ task: "run tests", socketDir, cwd: root });
        await h.startRunForLastPrompt();
        await h.emitAssistant("AFTER_STEER_OK");
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        const afterSteerRes = (await waitBridgeTask({ taskId: afterSteer.taskId, socketDir, cwd: root })) as BridgeTaskResult;
        assert.equal(afterSteerRes.status, "completed");
        assert.equal(afterSteerRes.finalSummary, "AFTER_STEER_OK");

        // Non-goal task stays isolated from unrelated active goalRunId.
        const normal = await startBridgeTask({ task: "  /skill:demo\nbody line", socketDir, cwd: root });
        assert.equal(h.sentUserMessages.at(-1)?.content, "/skill:demo body line");
        h.state.goal.active = true;
        h.state.goal.goalRunId = "manual-goal-99";
        h.state.goal.status = "active";
        await h.startRunForLastPrompt();
        await h.emitAssistant("NORMAL_DONE");
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        const normalRes = (await waitBridgeTask({ taskId: normal.taskId, socketDir, cwd: root })) as BridgeTaskResult;
        assert.equal(normalRes.status, "completed", "non-goal task must not be held by unrelated active goal");
        assert.equal(normalRes.finalSummary, "NORMAL_DONE");
        h.state.goal.active = false;
        h.state.goal.goalRunId = null;

        // 4) Independent bridgeConfigError notifies once on session_start without breaking extension load.
        await withAgentDir({ piKit: { ui: { bell: true }, bridge: { autoStart: "invalid" } } }, async (env) => {
          const prev = process.env.PI_CODING_AGENT_DIR;
          process.env.PI_CODING_AGENT_DIR = env.PI_CODING_AGENT_DIR;
          try {
            const handlers = new Map<string, Array<(...a: any[]) => any>>();
            const commands = new Set<string>();
            const fakePi = {
              registerTool() {},
              registerCommand: (name: string) => commands.add(name),
              registerMessageRenderer() {},
              registerToolRenderer() {},
              on: (ev: string, fn: (...a: any[]) => any) => {
                handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
              },
              appendEntry() {},
              sendMessage() {},
            } as unknown as ExtensionAPI;
            await extensionDefault(fakePi);
            assert.ok(commands.has("bridge"));

            const notices: Array<{ msg: string; level: string }> = [];
            const fakeCtx = {
              mode: "tui",
              hasUI: true,
              cwd: root,
              sessionManager: { getBranch: () => [], getSessionId: () => "s1" },
              ui: { setStatus() {}, setWidget() {}, notify: (msg: string, level: string) => notices.push({ msg, level }) },
              isIdle: () => true,
              hasPendingMessages: () => false,
            };
            await handlers.get("session_start")![0]!({}, fakeCtx);
            assert.equal(notices.length, 1);
            assert.equal(notices[0]!.level, "error");
            assert.match(notices[0]!.msg, /piKit\.bridge\.autoStart.*expected a boolean/);
            await handlers.get("session_shutdown")![0]!({}, fakeCtx);
          } finally {
            if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
            else process.env.PI_CODING_AGENT_DIR = prev;
          }
        });
      } finally {
        await h.controller.onSessionShutdown();
      }
    });
  });

  it("aborts streaming run before awaiting killTask and drains mid-cleanup newly published bg tasks", async () => {
    await withTempDir("pi-b6b-unit-stream-cancel-", async (root) => {
      const socketDir = path.join(root, "sock");
      const order: string[] = [];
      let activeTaskId = "";

      const h = createUnitBridgeHarness({
        socketDir,
        cwd: root,
        mode: "tui",
        killTask: async (bgId) => {
          order.push(`kill-start:${bgId}`);
          if (bgId === "bg-stream-1") {
            await new Promise((r) => setTimeout(r, 40));
            h.publishFakeBgTask({ id: "bg-stream-2", bridgeTaskId: activeTaskId, pid: 777778 });
          }
          const rec = h.state.bgTasks.get(bgId);
          if (rec) rec.status = "cancelled";
          order.push(`kill-end:${bgId}`);
          return { ok: true, alreadyFinished: false };
        },
      });
      const origAbort = h.ctx.abort.bind(h.ctx);
      h.ctx.abort = () => {
        order.push("abort");
        origAbort();
      };

      try {
        await h.runBridgeCommand("on stream-cancel");
        const started = await startBridgeTask({ task: "streaming with bg", socketDir, cwd: root });
        activeTaskId = started.taskId;
        h.setIdle(false);
        await h.startRunForLastPrompt();
        h.publishFakeBgTask({ id: "bg-stream-1", bridgeTaskId: started.taskId, pid: 777777 });

        const waitPromise = waitBridgeTask({ taskId: started.taskId, socketDir, cwd: root });
        assert.equal((await cancelBridgeTask({ taskId: started.taskId, socketDir, cwd: root })).status, "cancelling");
        assert.equal(order[0], "abort", "ctx.abort() must fire BEFORE awaiting killTask");
        assert.deepEqual(h.killedBgIds, ["bg-stream-1", "bg-stream-2"]);
        assert.equal(h.state.bgTasks.get("bg-stream-1")?.status, "cancelled");
        assert.equal(h.state.bgTasks.get("bg-stream-2")?.status, "cancelled");

        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: true }, h.ctx);
        assert.equal(((await waitPromise) as BridgeTaskResult).status, "cancelled");
      } finally {
        await h.controller.onSessionShutdown();
      }
    });
  });

  it("P2-2: reports CANCEL_FAILED without settling cancelled when killTask fails (idle & streaming) and allows retry", async () => {
    await withTempDir("pi-b6b-unit-killfail-", async (root) => {
      const socketDir = path.join(root, "sock");
      let failMode: "throw" | "not_ok" | "ok_still_running" | "ok" = "throw";

      const h = createUnitBridgeHarness({
        socketDir,
        cwd: root,
        mode: "tui",
        killTask: async (bgId) => {
          if (failMode === "throw") throw new Error("EPERM killing process group");
          if (failMode === "not_ok") return { ok: false, alreadyFinished: false };
          if (failMode === "ok_still_running") return { ok: true, alreadyFinished: false };
          const rec = h.state.bgTasks.get(bgId);
          if (rec) rec.status = "cancelled";
          return { ok: true, alreadyFinished: false };
        },
      });

      try {
        await h.runBridgeCommand("on killfail");
        const started = await startBridgeTask({ task: "bg task with stubborn process", socketDir, cwd: root });
        h.setIdle(false);
        await h.startRunForLastPrompt();
        h.publishFakeBgTask({ id: "bg-stubborn", bridgeTaskId: started.taskId, pid: 666666 });
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);

        await expectBridgeError(
          () => cancelBridgeTask({ taskId: started.taskId, socketDir, cwd: root }),
          "CANCEL_FAILED",
          /EPERM killing process group/,
        );
        assert.equal(h.state.bgTasks.get("bg-stubborn")?.status, "running");
        assert.equal(
          (await waitBridgeTask({ taskId: started.taskId, socketDir, cwd: root, timeoutMs: 40 })).status,
          "running",
        );

        failMode = "not_ok";
        await expectBridgeError(() => cancelBridgeTask({ taskId: started.taskId, socketDir, cwd: root }), "CANCEL_FAILED");
        failMode = "ok_still_running";
        await expectBridgeError(
          () => cancelBridgeTask({ taskId: started.taskId, socketDir, cwd: root }),
          "CANCEL_FAILED",
          /still running/,
        );
        assert.equal(h.state.bgTasks.get("bg-stubborn")?.status, "running");

        failMode = "ok";
        assert.equal((await cancelBridgeTask({ taskId: started.taskId, socketDir, cwd: root })).status, "cancelled");
        assert.equal(h.state.bgTasks.get("bg-stubborn")?.status, "cancelled");
        assert.equal(((await waitBridgeTask({ taskId: started.taskId, socketDir, cwd: root })) as BridgeTaskResult).status, "cancelled");

        // Streaming cancel with killTask failure: agent_settled(aborted) while bg is still running keeps activeTask alive.
        failMode = "throw";
        const s2 = await startBridgeTask({ task: "streaming stubborn bg", socketDir, cwd: root });
        h.setIdle(false);
        await h.startRunForLastPrompt();
        h.publishFakeBgTask({ id: "bg-stream-stubborn", bridgeTaskId: s2.taskId, pid: 666667 });

        await expectBridgeError(() => cancelBridgeTask({ taskId: s2.taskId, socketDir, cwd: root }), "CANCEL_FAILED");
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: true }, h.ctx);
        assert.equal(h.controller.getState().activeTaskId, s2.taskId, "activeTask must stay alive while bg is running");

        failMode = "ok";
        assert.equal((await cancelBridgeTask({ taskId: s2.taskId, socketDir, cwd: root })).status, "cancelled");
        assert.equal(((await waitBridgeTask({ taskId: s2.taskId, socketDir, cwd: root })) as BridgeTaskResult).status, "cancelled");
      } finally {
        await h.controller.onSessionShutdown();
      }
    });
  });

  it("P2-1: clears TUI waiting banner and cumulative timer on idle normal bg cancel, but preserves it when other normal bg tasks remain", async () => {
    await withTempDir("pi-b6b-unit-tui-cancel-", async (root) => {
      const prevTmp = process.env.TMPDIR;
      const prevAgent = process.env.PI_CODING_AGENT_DIR;
      const tmpDir = path.join(root, "tmp");
      const agentDir = path.join(root, "agent");
      await Promise.all([mkdir(tmpDir, { recursive: true }), mkdir(agentDir, { recursive: true })]);
      process.env.TMPDIR = tmpDir;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
      const socketDir = path.join(tmpDir, `pi-kit-bridge-${uid}`);

      const tools = new Map<string, any>();
      const commands = new Map<string, any>();
      const handlers = new Map<string, Array<(...a: any[]) => any>>();
      const mounted = new Map<string, any>();
      let idle = true;
      let lastUserPrompt = "";
      let lastSendSnapshot: (<R>(fn: () => R) => R) | null = null;

      const fakePi = {
        registerTool: (def: any) => tools.set(def.name, def),
        registerCommand: (name: string, def: any) => commands.set(name, def),
        registerMessageRenderer() {},
        registerToolRenderer() {},
        on: (ev: string, fn: (...a: any[]) => any) => {
          handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
        },
        appendEntry() {},
        sendMessage() {},
        sendUserMessage: (content: unknown) => {
          if (typeof content === "string" && content.startsWith("/bridge ")) {
            void commands.get("bridge")?.handler(content.slice("/bridge ".length), fakeCtx);
            return;
          }
          lastSendSnapshot = AsyncLocalStorage.snapshot();
          lastUserPrompt = typeof content === "string" ? content : "";
        },
      } as unknown as ExtensionAPI;

      const fakeCtx = {
        mode: "tui",
        hasUI: true,
        cwd: root,
        model: { provider: "mock", id: "mock-model" },
        sessionManager: { getBranch: () => [], getSessionId: () => "sess-tui-cancel" },
        ui: {
          setStatus() {},
          setWidget(key: string, content: any) {
            mounted.get(key)?.dispose?.();
            if (content === undefined) mounted.delete(key);
            else mounted.set(key, typeof content === "function" ? content({ requestRender() {} }, { fg: (_t: string, s: string) => s }) : content);
          },
          notify() {},
        },
        isIdle: () => idle,
        hasPendingMessages: () => false,
        abort() {},
      } as unknown as ExtensionContext;

      const runHandlers = async (name: string, event: Record<string, unknown>) => {
        for (const fn of handlers.get(name) ?? []) await fn(event, fakeCtx);
      };
      const doneLine = (): string => stripVTControlCharacters(mounted.get(DONE_WIDGET_KEY)?.render(80)[0] ?? "");
      const runBgTurn = async (prompt: string, toolCallId: string, snapshot?: (<R>(fn: () => R) => R) | null) => {
        const runInCtx = snapshot ?? (<R>(fn: () => R) => fn());
        await runInCtx(async () => {
          idle = false;
          await runHandlers("before_agent_start", { messageType: "user", prompt });
          await runHandlers("agent_start", { type: "agent_start" });
          await tools.get("bash").execute(toolCallId, { command: "sleep 30", background: true }, undefined, undefined, fakeCtx);
          idle = true;
          await runHandlers("agent_settled", { aborted: false });
        });
      };

      try {
        await extensionDefault(fakePi);
        await runHandlers("session_start", {});
        await commands.get("bridge").handler("on tui-cancel", fakeCtx);

        const started = await startBridgeTask({ task: "spawn bg sleep", socketDir, cwd: root });
        await runBgTurn(lastUserPrompt, "tc-bg-1", lastSendSnapshot);
        assert.match(doneLine(), /^• waiting \d{2}:\d{2}/);

        const realDateNow = Date.now;
        let fakeNow = realDateNow();
        Date.now = () => fakeNow;
        try {
          assert.equal((await cancelBridgeTask({ taskId: started.taskId, socketDir, cwd: root })).status, "cancelled");
          assert.deepEqual(mounted.get(DONE_WIDGET_KEY)?.render(80) ?? [], [], "waiting banner must clear after idle cancel");

          fakeNow += 3 * 60 * 1000;
          idle = false;
          await runHandlers("before_agent_start", { messageType: "user", prompt: "fresh quick task" });
          await runHandlers("agent_start", { type: "agent_start" });
          idle = true;
          await runHandlers("agent_settled", { aborted: false });
          assert.match(doneLine(), /^✓ done \d{2}:\d{2} · 0s$/);
        } finally {
          Date.now = realDateNow;
        }

        // Unrelated normal bg task still running -> cancelling bridge task must preserve waiting banner.
        await runBgTurn("manual user task", "tc-bg-other");
        assert.match(doneLine(), /^• waiting \d{2}:\d{2}/);

        const started2 = await startBridgeTask({ task: "spawn second bg", socketDir, cwd: root });
        await runBgTurn(lastUserPrompt, "tc-bg-2", lastSendSnapshot);
        assert.equal((await cancelBridgeTask({ taskId: started2.taskId, socketDir, cwd: root })).status, "cancelled");
        assert.match(doneLine(), /^• waiting \d{2}:\d{2}/, "waiting banner must remain while unrelated normal bg task is running");
      } finally {
        await runHandlers("session_shutdown", {});
        if (prevTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = prevTmp;
        if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevAgent;
      }
    });
  });

  it("P1-A/B/C (unit): blocks mid-cancel bg-task-done and deferred goal-wake, preserves TUI done banner, T2 summary, and manual /goal", async () => {
    await withTempDir("pi-b6b-unit-p1abc-", async (root) => {
      const socketDir = path.join(root, "sock");
      const releaseKill = Promise.withResolvers<void>();
      const killStarted = Promise.withResolvers<void>();
      const h = createUnitBridgeHarness({
        socketDir,
        cwd: root,
        mode: "tui",
        onSendUserMessage: (content) => {
          if (typeof content === "string" && content.includes("Cancel before before_agent_start")) {
            h.state.goal.active = true;
            h.state.goal.goalRunId = "goal-p1b-2";
            h.state.goal.status = "active";
            h.state.goal.phase = "starting";
          }
        },
        killTask: async (bgId) => {
          killStarted.resolve();
          await releaseKill.promise;
          const rec = h.state.bgTasks.get(bgId);
          if (rec) rec.status = "cancelled";
          return { ok: true, alreadyFinished: false };
        },
      });
      try {
        await h.runBridgeCommand("on p1abc");

        // P1-A: bg-1 already finished (pendingWake) while bg-2 is still running; cancel suspends on killTask(bg-2).
        const t1 = await startBridgeTask({ task: "two bg jobs", socketDir, cwd: root });
        h.setIdle(false);
        await h.startRunForLastPrompt();
        const bg1 = h.publishFakeBgTask({ id: "bg-mid-1", bridgeTaskId: t1.taskId });
        h.publishFakeBgTask({ id: "bg-mid-2", bridgeTaskId: t1.taskId });
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        h.state.bgTasks.get("bg-mid-1")!.status = "completed";
        h.controller.onBgTaskComplete({ task: { ...bg1, status: "completed", exitCode: 0 }, tailPreview: makeEmptyTailSnapshot() }, true);

        const cancelP = cancelBridgeTask({ taskId: t1.taskId, socketDir, cwd: root });
        await killStarted.promise;

        // While cancelTask awaits killTask(bg-2), both in-run followUp message_end AND idle-wake before_agent_start must abort.
        const abortsBefore = h.getAbortCalls();
        await h.emit("message_end", {
          type: "message_end",
          message: { customType: "bg-task-done", details: { taskId: "bg-mid-1" } },
        });
        assert.equal(h.getAbortCalls(), abortsBefore + 1, "mid-cancel followUp bg-task-done must abort");
        assert.equal(h.state.bridgeAbortKind, "cancelled_bg_wake");
        h.state.bridgeAbortKind = "none";

        const interceptedIdle = h.controller.interceptStaleBeforeAgentStart(
          { type: "before_agent_start", messageType: "custom", message: { customType: "bg-task-done", details: { taskId: "bg-mid-1" } } },
          h.ctx,
        );
        assert.equal(interceptedIdle, true, "mid-cancel idle bg-task-done must be intercepted");
        assert.equal(h.getAbortCalls(), abortsBefore + 2);
        assert.equal(h.state.currentRunBridgeTaskId, null);
        h.state.bridgeAbortKind = "none";

        releaseKill.resolve();
        assert.equal((await cancelP).status, "cancelled");

        // P1-B: cancelled /goal's deferred goal-wake must be intercepted in before_agent_start.
        const g1 = await startBridgeTask({ task: "/goal Deferred wake cancel --max-turns 3", socketDir, cwd: root });
        h.state.goal.active = true;
        h.state.goal.goalRunId = "goal-p1b-1";
        h.state.goal.status = "active";
        h.state.goal.phase = "running";
        h.setIdle(false);
        await h.startRunForLastPrompt({ goalRunId: "goal-p1b-1" });
        h.setIdle(true);
        h.state.goal.phase = "waiting_bg";
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        assert.equal((await cancelBridgeTask({ taskId: g1.taskId, socketDir, cwd: root })).status, "cancelled");

        const abortsBeforeGoalWake = h.getAbortCalls();
        const interceptedGoalWake = h.controller.interceptStaleBeforeAgentStart(
          {
            type: "before_agent_start",
            messageType: "custom",
            message: { customType: GOAL_WAKE_MESSAGE_TYPE, details: { goalRunId: "goal-p1b-1" } },
          },
          h.ctx,
        );
        assert.equal(interceptedGoalWake, true, "deferred goal-wake for cancelled /goal must be intercepted");
        assert.equal(h.getAbortCalls(), abortsBeforeGoalWake + 1);
        assert.equal(h.state.bridgeAbortKind, "stale_run");
        h.state.bridgeAbortKind = "none";

        // P1-B token consumption: cancelled /goal's own goal-start must consume token.status="done" even when
        // cancelledGoalRunIds ALSO contains its goalRunId, so a later manual /goal in the same ALS is NOT aborted.
        h.state.goal.active = false;
        const g2 = await startBridgeTask({ task: "/goal Cancel before before_agent_start --max-turns 2", socketDir, cwd: root });
        assert.equal(h.state.goal.goalRunId, "goal-p1b-2");
        assert.equal((await cancelBridgeTask({ taskId: g2.taskId, socketDir, cwd: root })).status, "cancelled");
        assert.equal(h.state.goal.active, false);
        h.runInLastSendContext(() => {
          const staleOwn = h.controller.interceptStaleBeforeAgentStart(
            { type: "before_agent_start", messageType: "custom", message: { customType: GOAL_START_MESSAGE_TYPE, details: { goalRunId: "goal-p1b-2" } } },
            h.ctx,
          );
          assert.equal(staleOwn, true, "cancelled /goal's own goal-start must be intercepted");
          h.state.bridgeAbortKind = "none";
          const manualFollow = h.controller.interceptStaleBeforeAgentStart(
            { type: "before_agent_start", messageType: "custom", message: { customType: GOAL_START_MESSAGE_TYPE, details: { goalRunId: "goal-manual-fresh" } } },
            h.ctx,
          );
          assert.equal(manualFollow, false, "later manual /goal in inherited ALS must not be aborted");
        });
      } finally {
        await h.controller.onSessionShutdown();
      }
    });

    // P1-C: Full extension wiring — leftover cancelled bg-task-done must preserve TUI done banner, T2 summary, and manual /goal.
    await withTempDir("pi-b6b-unit-p1c-", async (root) => {
      const prevTmp = process.env.TMPDIR;
      const prevAgent = process.env.PI_CODING_AGENT_DIR;
      const tmpDir = path.join(root, "tmp");
      const agentDir = path.join(root, "agent");
      await mkdir(tmpDir, { recursive: true });
      await mkdir(agentDir, { recursive: true });
      process.env.TMPDIR = tmpDir;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
      const socketDir = path.join(tmpDir, `pi-kit-bridge-${uid}`);

      const tools = new Map<string, any>();
      const commands = new Map<string, any>();
      const handlers = new Map<string, Array<(...a: any[]) => any>>();
      const mounted = new Map<string, any>();
      const sentMessages: Array<{ msg: any; opts: any }> = [];
      let idle = true;
      let lastUserPrompt = "";
      let lastSendSnapshot: (<R>(fn: () => R) => R) | null = null;

      const fakePi = {
        registerTool: (def: any) => tools.set(def.name, def),
        registerCommand: (name: string, def: any) => commands.set(name, def),
        registerMessageRenderer() {},
        registerToolRenderer() {},
        on: (ev: string, fn: (...a: any[]) => any) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
        appendEntry() {},
        sendMessage: (msg: any, opts: any) => sentMessages.push({ msg, opts }),
        sendUserMessage: (content: unknown) => {
          if (typeof content === "string" && content.startsWith("/bridge ")) {
            void commands.get("bridge")?.handler(content.slice("/bridge ".length), fakeCtx);
            return;
          }
          lastSendSnapshot = AsyncLocalStorage.snapshot();
          lastUserPrompt = typeof content === "string" ? content : "";
        },
      } as unknown as ExtensionAPI;

      const fakeCtx = {
        mode: "tui",
        hasUI: true,
        cwd: root,
        model: { provider: "mock", id: "mock-model" },
        sessionManager: { getBranch: () => [], getSessionId: () => "sess-p1c" },
        ui: {
          setStatus() {},
          setWidget(key: string, content: any) {
            mounted.get(key)?.dispose?.();
            if (content === undefined) mounted.delete(key);
            else mounted.set(key, typeof content === "function" ? content({ requestRender() {} }, { fg: (_t: string, s: string) => s }) : content);
          },
          notify() {},
        },
        isIdle: () => idle,
        hasPendingMessages: () => false,
        abort() {},
      } as unknown as ExtensionContext;

      const runHandlers = async (name: string, event: Record<string, unknown>) => {
        for (const fn of handlers.get(name) ?? []) await fn(event, fakeCtx);
      };
      const doneLine = (): string => stripVTControlCharacters(mounted.get(DONE_WIDGET_KEY)?.render(80)[0] ?? "");

      const createCancelledBgWake = async (label: string): Promise<string> => {
        const prevMsgCount = sentMessages.length;
        const st = await startBridgeTask({ task: label, socketDir, cwd: root });
        const runInCtx = lastSendSnapshot ?? (<R>(fn: () => R) => fn());
        await runInCtx(async () => {
          idle = false;
          await runHandlers("before_agent_start", { messageType: "user", prompt: lastUserPrompt });
          await tools.get("bash").execute(`tc-${label}`, { command: "echo fast_bg", background: true }, undefined, undefined, fakeCtx);
          idle = true;
          await runHandlers("agent_settled", { aborted: false });
        });
        await waitForCondition(() => sentMessages.slice(prevMsgCount).some((m) => m.msg?.customType === "bg-task-done"));
        const bgMsg = sentMessages.slice(prevMsgCount).find((m) => m.msg?.customType === "bg-task-done")!;
        assert.equal((await cancelBridgeTask({ taskId: st.taskId, socketDir, cwd: root })).status, "cancelled");
        return bgMsg.msg.details.taskId as string;
      };

      try {
        await extensionDefault(fakePi);
        await runHandlers("session_start", {});
        await commands.get("bridge").handler("on p1c", fakeCtx);

        // (1) TUI done banner preserved when user interjection finishes and leftover cancelled bg-task-done aborts Turn 2.
        const bgId1 = await createCancelledBgWake("cancel-1");
        idle = false;
        await runHandlers("before_agent_start", { messageType: "user", prompt: "user question" });
        await runHandlers("message_end", { message: { role: "assistant", content: [{ type: "text", text: "USER_OK" }] } });
        await runHandlers("message_end", { message: { customType: "bg-task-done", details: { taskId: bgId1 } } });
        await runHandlers("message_end", { message: { role: "assistant", stopReason: "aborted", content: [], errorMessage: "Request was aborted" } });
        idle = true;
        await runHandlers("agent_settled", { aborted: true });
        assert.match(doneLine(), /^✓ done \d{2}:\d{2}/, "TUI done banner must be preserved after cancelled_bg_wake abort");

        // (2) Subsequent Bridge task T2 keeps its real finalSummary and completes (not overwritten by synthetic aborted assistant).
        const bgId2 = await createCancelledBgWake("cancel-2");
        const t2 = await startBridgeTask({ task: "real task T2", socketDir, cwd: root });
        const runT2 = lastSendSnapshot ?? (<R>(fn: () => R) => fn());
        await runT2(async () => {
          idle = false;
          await runHandlers("before_agent_start", { messageType: "user", prompt: lastUserPrompt });
          await runHandlers("message_end", { message: { role: "assistant", content: [{ type: "text", text: "T2_REAL_SUMMARY" }] } });
          await runHandlers("message_end", { message: { customType: "bg-task-done", details: { taskId: bgId2 } } });
          await runHandlers("message_end", { message: { role: "assistant", stopReason: "aborted", content: [], errorMessage: "Request was aborted" } });
          idle = true;
          await runHandlers("agent_settled", { aborted: true });
        });
        const t2Res = (await waitBridgeTask({ taskId: t2.taskId, socketDir, cwd: root })) as BridgeTaskResult;
        assert.equal(t2Res.status, "completed");
        assert.equal(t2Res.finalSummary, "T2_REAL_SUMMARY");
        assert.equal(t2Res.turns, 1);
        assert.equal(t2Res.error, undefined);

        // (3) Manual /goal is NOT killed as "aborted by user" by leftover cancelled bg-task-done; dispatches goal-wake instead.
        const bgId3 = await createCancelledBgWake("cancel-3");
        const sentBeforeGoal = sentMessages.length;
        await commands.get("goal").handler("Manual resilient goal --max-turns 3", fakeCtx);
        const startMsg = sentMessages.slice(sentBeforeGoal).find((m) => m.msg?.customType === "goal-start");
        assert.ok(startMsg, "manual /goal must emit goal-start");
        idle = false;
        await runHandlers("before_agent_start", { messageType: "custom", message: startMsg.msg });
        await runHandlers("message_end", { message: { role: "assistant", content: [{ type: "text", text: "GOAL_TURN_1" }] } });
        await runHandlers("message_end", { message: { customType: "bg-task-done", details: { taskId: bgId3 } } });
        await runHandlers("message_end", { message: { role: "assistant", stopReason: "aborted", content: [], errorMessage: "Request was aborted" } });
        idle = true;
        await runHandlers("agent_settled", { aborted: true });
        assert.ok(
          sentMessages.slice(sentBeforeGoal).some((m) => m.msg?.customType === GOAL_WAKE_MESSAGE_TYPE),
          "manual /goal must continue via goal-wake instead of stopping as aborted by user",
        );
      } finally {
        await runHandlers("session_shutdown", {});
        if (prevTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = prevTmp;
        if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevAgent;
      }
    });
  });

  it("P1-2 (unit): reclaims run ownership on pending-wake bg-task-done during unowned run, but ignores notification-only, foreign, and /goal bg-task-done", async () => {
    await withTempDir("pi-b6b-unit-reclaim-", async (root) => {
      const socketDir = path.join(root, "sock");
      const h = createUnitBridgeHarness({ socketDir, cwd: root, mode: "tui" });
      try {
        await h.runBridgeCommand("on reclaim");

        // 1) Normal bridge task waiting on bg-1; user interjects; bg-1 wakes via followUp mid-run -> reclaims ownership.
        const t1 = await startBridgeTask({ task: "run stage 1", socketDir, cwd: root });
        h.setIdle(false);
        await h.startRunForLastPrompt();
        const bg1 = h.publishFakeBgTask({ id: "bg-stage-1", bridgeTaskId: t1.taskId, command: "sleep 5" });
        await h.emitAssistant("I am still waiting.");
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);

        // Unowned user interjection run starts.
        h.setIdle(false);
        await h.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "progress?" });
        await h.emit("agent_start", { type: "agent_start" });
        assert.equal(h.state.currentRunBridgeTaskId, null);

        // Notification-only or foreign bg-task-done must NOT reclaim ownership.
        await h.emit("message_end", {
          type: "message_end",
          message: { role: "custom", customType: "bg-task-done", details: { taskId: "bg-foreign" } },
        });
        assert.equal(h.state.currentRunBridgeTaskId, null);

        await h.emit("tool_execution_start", { toolCallId: "user-tc", toolName: "read", args: {} });
        await h.emit("tool_execution_end", { toolCallId: "user-tc", toolName: "read", result: {}, isError: false });
        await h.emitAssistant("User side-chat reply.");

        // Now bg-1 completes with triggerTurn=true and is consumed as followUp mid-run.
        h.state.bgTasks.get("bg-stage-1")!.status = "completed";
        h.controller.onBgTaskComplete(
          { task: { ...bg1, status: "completed", exitCode: 0 }, tailPreview: makeEmptyTailSnapshot() },
          true,
        );
        await h.emit("message_end", {
          type: "message_end",
          message: { role: "custom", customType: "bg-task-done", details: { taskId: "bg-stage-1" } },
        });
        assert.equal(h.state.currentRunBridgeTaskId, t1.taskId, "must reclaim ownership for pending-wake bg-task-done");

        // Model starts Stage 2 bg task and replies.
        await h.emit("tool_execution_start", { toolCallId: "stage2-tc", toolName: "bash", args: {} });
        const bg2 = h.publishFakeBgTask({
          id: "bg-stage-2",
          bridgeTaskId: h.state.currentRunBridgeTaskId!,
          command: "sleep 30",
        });
        await h.emit("tool_execution_end", { toolCallId: "stage2-tc", toolName: "bash", result: {}, isError: false });
        await h.emitAssistant("Stage 2 running.");
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);

        // Bridge must remain running while bg-2 is active (not settled prematurely with "I am still waiting.").
        const snap = await waitBridgeTask({ taskId: t1.taskId, socketDir, cwd: root, timeoutMs: 40 });
        assert.equal(snap.status, "running");
        if (snap.status === "running") assert.equal(snap.toolCalls, 1, "must exclude user side-chat tool call");

        // Stage 2 completes -> idle wake -> final completion.
        h.state.bgTasks.get("bg-stage-2")!.status = "completed";
        h.controller.onBgTaskComplete(
          { task: { ...bg2, status: "completed", exitCode: 0 }, tailPreview: makeEmptyTailSnapshot() },
          true,
        );
        h.setIdle(false);
        await h.emit("before_agent_start", {
          type: "before_agent_start",
          messageType: "custom",
          message: { customType: "bg-task-done", details: { taskId: "bg-stage-2" } },
        });
        await h.emit("agent_start", { type: "agent_start" });
        await h.emit("message_end", {
          type: "message_end",
          message: { role: "custom", customType: "bg-task-done", details: { taskId: "bg-stage-2" } },
        });
        await h.emitAssistant("All stages finished.");
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        const res1 = (await waitBridgeTask({ taskId: t1.taskId, socketDir, cwd: root })) as BridgeTaskResult;
        assert.equal(res1.status, "completed");
        assert.equal(res1.finalSummary, "All stages finished.");
        assert.equal(res1.toolCalls, 1);

        // 2) Notification-only bg-task-done (triggerTurn=false) on owned bg must NOT reclaim an unowned run.
        const t2 = await startBridgeTask({ task: "no-wake test", socketDir, cwd: root });
        h.setIdle(false);
        await h.startRunForLastPrompt();
        const bgNoWake = h.publishFakeBgTask({ id: "bg-nowake-2", bridgeTaskId: t2.taskId, command: "sleep 5" });
        await h.emitAssistant("Waiting...");
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);

        h.setIdle(false);
        await h.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "side chat" });
        await h.emit("agent_start", { type: "agent_start" });
        h.state.bgTasks.get("bg-nowake-2")!.status = "completed";
        h.controller.onBgTaskComplete(
          { task: { ...bgNoWake, status: "completed", exitCode: 0 }, tailPreview: makeEmptyTailSnapshot() },
          false,
        );
        await h.emit("message_end", {
          type: "message_end",
          message: { role: "custom", customType: "bg-task-done", details: { taskId: "bg-nowake-2" } },
        });
        assert.equal(h.state.currentRunBridgeTaskId, null, "notification-only bg-task-done must not reclaim unowned run");
        await h.emitAssistant("Side chat answer.");
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        const res2 = (await waitBridgeTask({ taskId: t2.taskId, socketDir, cwd: root })) as BridgeTaskResult;
        assert.equal(res2.status, "completed");
        assert.equal(res2.finalSummary, "Waiting...");

        // 3) /goal task must NOT reclaim an unowned run on bg-task-done.
        const tGoal = await startBridgeTask({ task: "/goal stay isolated", socketDir, cwd: root });
        h.state.goal.active = true;
        h.state.goal.goalRunId = "goal-no-reclaim";
        h.state.goal.status = "active";
        h.state.goal.phase = "running";
        h.setIdle(false);
        await h.startRunForLastPrompt({ goalRunId: "goal-no-reclaim" });
        const bgGoal = h.publishFakeBgTask({
          id: "bg-goal-iso",
          bridgeTaskId: tGoal.taskId,
          goalRunId: "goal-no-reclaim",
          command: "sleep 5",
        });
        h.state.goal.phase = "waiting_bg";
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);

        h.setIdle(false);
        h.state.currentRunGoalId = null;
        await h.emit("before_agent_start", {
          type: "before_agent_start",
          messageType: "custom",
          message: { customType: "other-ext-job" },
        });
        await h.emit("agent_start", { type: "agent_start" });
        assert.equal(h.state.currentRunBridgeTaskId, null);
        h.state.bgTasks.get("bg-goal-iso")!.status = "completed";
        h.controller.onBgTaskComplete(
          { task: { ...bgGoal, status: "completed", exitCode: 0 }, tailPreview: makeEmptyTailSnapshot() },
          true,
        );
        await h.emit("message_end", {
          type: "message_end",
          message: { role: "custom", customType: "bg-task-done", details: { taskId: "bg-goal-iso" } },
        });
        assert.equal(h.state.currentRunBridgeTaskId, null, "/goal task must never reclaim an unowned run via bg-task-done");
        h.setIdle(true);
        assert.equal((await cancelBridgeTask({ taskId: tGoal.taskId, socketDir, cwd: root })).status, "cancelled");
        h.state.goal.active = false;
        h.state.goal.goalRunId = null;
      } finally {
        await h.controller.onSessionShutdown();
      }
    });
  });
});

describe("Phase 6b: real Pi RPC E2E (remote-bridge + bridge/client)", () => {
  it("guards autoStart in RPC, preserves static prompt & tools[], expands leading-space /skill:, and reports git changedFiles", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupRpcBridgeEnv(server.baseUrl, {
      autoStart: true,
      initGit: true,
      extraSkills: {
        "bridge-probe": "---\nname: bridge-probe\ndescription: Probe skill for phase 6b\n---\n\nSENTINEL_SKILL_BODY_6B_7744",
      },
    });
    let client: RpcPiClient | null = null;

    try {
      let sawExpandedSkill = false;
      server.setHandler((req) => {
        const allUser = getAllUserTexts(req);
        if (allUser.includes("SENTINEL_SKILL_BODY_6B_7744") && allUser.includes("EXTRA_6B_ARG")) {
          sawExpandedSkill = true;
          return { type: "text", text: "SKILL_EXPANDED_6B_OK" };
        }
        return { type: "text", text: "BASELINE_OK" };
      });

      client = spawnRpcBridgePi(setup);
      await client.promptAndSettle("Baseline before bridge");
      assert.equal((await listBridges({ socketDir: setup.socketDir })).length, 0);
      const baselineReq = server.requests[0]!;
      assert.ok(baselineReq.systemText.length > 0 && baselineReq.toolsJson.length > 0);

      assert.equal((await client.sendCommand("/bridge on alpha")).response.success, true);
      const bridges = await listBridges({ socketDir: setup.socketDir });
      assert.equal(bridges.length, 1);
      assert.equal(bridges[0]!.name, "alpha");
      assert.equal((await stat(setup.socketDir)).mode & 0o777, 0o700);
      assert.equal((await stat(bridges[0]!.socketPath)).mode & 0o777, 0o600);

      await writeFile(path.join(setup.workDir, "tracked.txt"), "initial\nmodified\n", "utf8");
      await writeFile(path.join(setup.workDir, "untracked.txt"), "new\n", "utf8");

      const result = await startAndWait({
        task: "   /skill:bridge-probe\nEXTRA_6B_ARG",
        socketDir: setup.socketDir,
        cwd: setup.workDir,
      });
      assert.equal(result.status, "completed");
      assert.equal(sawExpandedSkill, true, "Mock model must receive expanded skill body");
      assert.equal(result.finalSummary, "SKILL_EXPANDED_6B_OK");
      assert.ok(result.turns >= 1 && result.usage.totalTokens > 0);
      assert.ok(result.changedFiles?.includes("tracked.txt"), result.changedFiles);
      assert.ok(result.changedFiles?.includes("untracked.txt"), result.changedFiles);

      const bridgedReq = server.requests[server.requests.length - 1]!;
      assert.equal(bridgedReq.systemText, baselineReq.systemText);
      assert.equal(bridgedReq.toolsJson, baselineReq.toolsJson);
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("tracks normal async bash across idle wake, in-run followUp without new agent_start, and kills OS bg process on cancel", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupRpcBridgeEnv(server.baseUrl);
    let client: RpcPiClient | null = null;
    const pidFile = path.join(setup.workDir, "cancel-normal.pid");
    const streamPidFile = path.join(setup.workDir, "cancel-streaming.pid");
    let releaseBlockedStream: () => void = () => {};
    let streamRequestReached = false;

    try {
      let mode = "";
      let step = 0;

      server.setHandler(async (req) => {
        const allUser = getAllUserTexts(req);
        if (mode === "idle-wake") {
          step += 1;
          if (step === 1) {
            return { type: "tool_calls", calls: [{ id: "bg-idle-1", name: "bash", arguments: { command: "sleep 0.45; echo BRIDGE_IDLE_WAKE_771", background: true } }] };
          }
          if (step === 2) return { type: "text", text: "Waiting for background command." };
          assert.ok(allUser.includes("BRIDGE_IDLE_WAKE_771"), "Must receive [bg-task-done] wakeup");
          return { type: "text", text: "IDLE_WAKE_COMPLETE_771" };
        }
        if (mode === "in-run-followup") {
          step += 1;
          if (step === 1) {
            return { type: "tool_calls", calls: [{ id: "fu-bg-1", name: "bash", arguments: { command: "sleep 0.25; echo BRIDGE_FU_DONE_882", background: true } }] };
          }
          if (step === 2) {
            return { type: "tool_calls", calls: [{ id: "fu-fg-1", name: "bash", arguments: { command: "sleep 0.9; echo BRIDGE_FG_DONE_882", yieldSeconds: 5 } }] };
          }
          if (step === 3) return { type: "text", text: "Foreground done." };
          assert.ok(allUser.includes("BRIDGE_FU_DONE_882"), "Must consume followUp bg-task-done");
          return { type: "text", text: "IN_RUN_FOLLOWUP_COMPLETE_882" };
        }
        if (mode === "cancel-bg") {
          step += 1;
          if (step === 1) {
            return { type: "tool_calls", calls: [{ id: "cancel-bg-1", name: "bash", arguments: { command: `echo $$ > ${JSON.stringify(pidFile)}; exec sleep 60`, background: true } }] };
          }
          return { type: "text", text: "Long sleep started in background." };
        }
        if (mode === "cancel-streaming") {
          step += 1;
          if (step === 1) {
            return { type: "tool_calls", calls: [{ id: "cancel-stream-bg", name: "bash", arguments: { command: `echo $$ > ${JSON.stringify(streamPidFile)}; exec sleep 60`, background: true } }] };
          }
          streamRequestReached = true;
          await new Promise<void>((resolve) => {
            releaseBlockedStream = resolve;
            const t = setTimeout(resolve, 10_000);
            t.unref?.();
          });
          return { type: "text", text: "Should have been aborted." };
        }
        return { type: "text", text: "ok" };
      });

      client = spawnRpcBridgePi(setup);
      await client.sendCommand("/bridge on bg-worker");

      // Part A: Idle wake — first agent_settled must keep bridge task running.
      mode = "idle-wake";
      step = 0;
      const firstSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const idleStart = await startBridgeTask({ task: "Run background job", socketDir: setup.socketDir, cwd: setup.workDir });
      await firstSettled;
      assert.equal(
        (await waitBridgeTask({ taskId: idleStart.taskId, target: idleStart.bridgeId, socketDir: setup.socketDir, timeoutMs: 80 })).status,
        "running",
      );
      const idleFinal = (await waitBridgeTask({ taskId: idleStart.taskId, target: idleStart.bridgeId, socketDir: setup.socketDir })) as BridgeTaskResult;
      assert.equal(idleFinal.status, "completed");
      assert.equal(idleFinal.finalSummary, "IDLE_WAKE_COMPLETE_771");
      assert.ok(idleFinal.toolCalls >= 1);

      // Part B: In-run followUp — bg finishes during foreground bash (strictly 1 agent_start).
      mode = "in-run-followup";
      step = 0;
      const evBeforeFu = client.events.length;
      const fuFinal = await startAndWait({ task: "Run bg plus foreground", socketDir: setup.socketDir, cwd: setup.workDir, timeoutMs: 12_000 });
      assert.equal(fuFinal.status, "completed");
      assert.equal(fuFinal.finalSummary, "IN_RUN_FOLLOWUP_COMPLETE_882");
      assert.equal(client.events.slice(evBeforeFu).filter((ev) => ev.type === "agent_start").length, 1);

      // Part C: cancel during normal bg wait kills OS process before wait resolves.
      mode = "cancel-bg";
      step = 0;
      const bgSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const cancelStart = await startBridgeTask({ task: "Start 60s sleep", socketDir: setup.socketDir, cwd: setup.workDir });
      await bgSettled;
      const bgPid = await waitForLivePid(pidFile);

      const waitCancel = waitBridgeTask({ taskId: cancelStart.taskId, target: cancelStart.bridgeId, socketDir: setup.socketDir });
      assert.equal((await cancelBridgeTask({ taskId: cancelStart.taskId, target: cancelStart.bridgeId, socketDir: setup.socketDir })).status, "cancelled");
      assert.equal(((await waitCancel) as BridgeTaskResult).status, "cancelled");
      assert.equal(isPidAlive(bgPid), false, "bg OS process must already be dead when wait resolves");

      // Part D: cancel while actively streaming (!ctx.isIdle()) with a running bg process.
      mode = "cancel-streaming";
      step = 0;
      streamRequestReached = false;
      const streamStart = await startBridgeTask({ task: "Start bg and stream", socketDir: setup.socketDir, cwd: setup.workDir });
      await waitForCondition(() => streamRequestReached && existsSync(streamPidFile));
      const streamPid = await waitForLivePid(streamPidFile);

      const streamWait = waitBridgeTask({ taskId: streamStart.taskId, target: streamStart.bridgeId, socketDir: setup.socketDir });
      const streamCancel = await cancelBridgeTask({ taskId: streamStart.taskId, target: streamStart.bridgeId, socketDir: setup.socketDir });
      assert.ok(streamCancel.status === "cancelling" || streamCancel.status === "cancelled");
      assert.equal(((await streamWait) as BridgeTaskResult).status, "cancelled");
      assert.equal(isPidAlive(streamPid), false, "streaming cancel must terminate owned bg OS process before wait resolves");
      releaseBlockedStream();
    } finally {
      releaseBlockedStream();
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("coordinates /goal waiting_bg, /goal stop, cancel killing OS bg process, manual /goal BUSY, exhausted, and HTTP error", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupRpcBridgeEnv(server.baseUrl);
    let client: RpcPiClient | null = null;
    const goalCancelPidFile = path.join(setup.workDir, "goal-cancel.pid");

    try {
      let mode = "";
      let step = 0;

      server.setHandler((req) => {
        const allUser = getAllUserTexts(req);
        if (mode === "goal-bg-complete") {
          step += 1;
          if (step === 1) return { type: "tool_calls", calls: [{ id: "gb-1", name: "bash", arguments: { command: "sleep 0.35; echo GOAL_BG_OK_901", background: true } }] };
          if (step === 2) return { type: "text", text: "Goal turn 1 waiting on bg." };
          if (step === 3) {
            assert.ok(allUser.includes("GOAL_BG_OK_901"));
            return { type: "tool_calls", calls: [{ id: "gc-1", name: "goal_complete", arguments: { summary: "Done", evidence: "GOAL_BG_OK_901 observed" } }] };
          }
          return { type: "text", text: "GOAL_COMPLETED_901" };
        }
        if (mode === "goal-stop-waiting" || mode === "manual-goal-busy") {
          step += 1;
          if (step === 1) return { type: "tool_calls", calls: [{ id: `g-${mode}`, name: "bash", arguments: { command: "sleep 30", background: true } }] };
          return { type: "text", text: "Waiting on bg." };
        }
        if (mode === "goal-cancel-waiting") {
          step += 1;
          if (step === 1) {
            return { type: "tool_calls", calls: [{ id: "gcan-1", name: "bash", arguments: { command: `echo $$ > ${JSON.stringify(goalCancelPidFile)}; exec sleep 60`, background: true } }] };
          }
          return { type: "text", text: "Waiting on bg before cancel." };
        }
        if (mode === "goal-exhausted") return { type: "text", text: "Still working, not calling goal_complete." };
        if (mode === "http-error") return { type: "http_error", status: 400, body: JSON.stringify({ error: "mock 400" }) };
        return { type: "text", text: "ok" };
      });

      client = spawnRpcBridgePi(setup);
      await client.sendCommand("/bridge on goal-worker");

      // A) Leading-whitespace + newline /goal -> waiting_bg -> wake -> goal_complete -> completed.
      mode = "goal-bg-complete";
      step = 0;
      const g1Res = await startAndWait({ task: "  /goal\nComplete bg experiment --max-turns 3", socketDir: setup.socketDir, cwd: setup.workDir });
      assert.equal(g1Res.status, "completed");
      assert.equal(g1Res.finalSummary, "GOAL_COMPLETED_901");

      // B) /goal in waiting_bg -> /goal stop -> immediate cancelled.
      mode = "goal-stop-waiting";
      step = 0;
      const g2Settled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const g2 = await startBridgeTask({ task: "/goal Stoppable waiting goal --max-turns 3", socketDir: setup.socketDir, cwd: setup.workDir });
      await g2Settled;
      const g2Wait = waitBridgeTask({ taskId: g2.taskId, target: g2.bridgeId, socketDir: setup.socketDir });
      await client.sendCommand("/goal stop");
      const g2Res = (await g2Wait) as BridgeTaskResult;
      assert.equal(g2Res.status, "cancelled");
      assert.equal(g2Res.error, GOAL_STOP_REASON_USER);

      // C) /goal in waiting_bg -> external cancel kills OS process BEFORE wait resolves.
      mode = "goal-cancel-waiting";
      step = 0;
      const g3Settled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const g3 = await startBridgeTask({ task: "/goal Cancellable waiting goal --max-turns 3", socketDir: setup.socketDir, cwd: setup.workDir });
      await g3Settled;
      const goalPid = await waitForLivePid(goalCancelPidFile);

      const g3Wait = waitBridgeTask({ taskId: g3.taskId, target: g3.bridgeId, socketDir: setup.socketDir });
      assert.equal((await cancelBridgeTask({ taskId: g3.taskId, target: g3.bridgeId, socketDir: setup.socketDir })).status, "cancelled");
      assert.equal(((await g3Wait) as BridgeTaskResult).status, "cancelled");
      assert.equal(isPidAlive(goalPid), false, "goal bg process must be dead when wait resolves cancelled");

      // D) Manual /goal in waiting_bg blocks external start with BUSY.
      mode = "manual-goal-busy";
      step = 0;
      const manualSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/goal User manual goal --max-turns 3");
      await manualSettled;
      await expectBridgeError(() => startBridgeTask({ task: "Blocked by manual goal", socketDir: setup.socketDir, cwd: setup.workDir }), "BUSY");
      await client.sendCommand("/goal stop");

      // E) /goal --max-turns 1 exhausted -> failed.
      mode = "goal-exhausted";
      step = 0;
      const g4Res = await startAndWait({ task: "/goal Exhaust budget --max-turns 1", socketDir: setup.socketDir, cwd: setup.workDir });
      assert.equal(g4Res.status, "failed");
      assert.match(g4Res.error ?? "", /budget exhausted/i);

      // F) Provider HTTP 400 -> failed.
      mode = "http-error";
      step = 0;
      assert.equal((await startAndWait({ task: "Trigger provider 400", socketDir: setup.socketDir, cwd: setup.workDir })).status, "failed");
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("cancels waiting bridge task on real session_tree branch switch, cleans up on /bridge off, reload, and shutdown", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupRpcBridgeEnv(server.baseUrl);
    let client: RpcPiClient | null = null;

    try {
      const helperExtPath = path.join(setup.root, "helper-ext.ts");
      await writeFile(
        helperExtPath,
        `export default function (pi) {
  pi.registerCommand("test-nav", {
    description: "Navigate session tree",
    async handler(args, ctx) { await ctx.navigateTree((args || "").trim(), { summarize: false }); },
  });
  pi.registerCommand("test-reload", {
    description: "Reload extensions",
    async handler(_args, ctx) { await ctx.reload(); },
  });
}
`,
        "utf8",
      );

      let mode = "root";
      let step = 0;
      server.setHandler(() => {
        if (mode === "bg-wait") {
          step += 1;
          if (step === 1) return { type: "tool_calls", calls: [{ id: "tree-bg-1", name: "bash", arguments: { command: "sleep 30", background: true } }] };
          return { type: "text", text: "Waiting on bg." };
        }
        return { type: "text", text: mode === "after-tree" ? "NEW_BRANCH_TASK_OK" : "ROOT_OK" };
      });

      client = spawnRpcBridgePi(setup, { persistSession: true, extensions: [ENTRY_PATH, helperExtPath] });
      await client.promptAndSettle("Root turn");
      const treeResp = await client.send({ type: "get_tree" });
      const rootEntryId = ((treeResp.data?.tree as Array<{ entry?: { id?: string } }>) ?? [])[0]?.entry?.id;
      assert.ok(rootEntryId);

      await client.sendCommand("/bridge on tree-worker");

      // 1) Branch switch during bg wait cancels old task and allows new task immediately.
      mode = "bg-wait";
      step = 0;
      const bgSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const t1 = await startBridgeTask({ task: "Bg before branch switch", socketDir: setup.socketDir, cwd: setup.workDir });
      await bgSettled;
      const t1Wait = waitBridgeTask({ taskId: t1.taskId, target: t1.bridgeId, socketDir: setup.socketDir });
      assert.equal((await client.sendCommand(`/test-nav ${rootEntryId}`)).response.success, true);
      const t1Res = (await t1Wait) as BridgeTaskResult;
      assert.equal(t1Res.status, "cancelled");
      assert.equal(t1Res.error, "session branch changed");

      mode = "after-tree";
      step = 0;
      const t2Res = await startAndWait({ task: "Run on new branch", socketDir: setup.socketDir, cwd: setup.workDir });
      assert.equal(t2Res.status, "completed");
      assert.equal(t2Res.finalSummary, "NEW_BRANCH_TASK_OK");

      // Helper to enter bg-wait and verify teardown sends BRIDGE_CLOSED and unlinks socket.
      const verifyTeardown = async (
        bridgeName: string | null,
        teardown: () => Promise<void>,
        expectedCodes: string[],
        label: string,
      ) => {
        if (bridgeName) await client!.sendCommand(`/bridge on ${bridgeName}`);
        const sockPath = (await listBridges({ socketDir: setup.socketDir }))[0]!.socketPath;
        mode = "bg-wait";
        step = 0;
        const settled = client!.waitForEvent((ev) => ev.type === "agent_settled");
        const started = await startBridgeTask({ task: `Bg before ${label}`, socketDir: setup.socketDir, cwd: setup.workDir });
        await settled;
        const waitAssertion = assert.rejects(
          waitBridgeTask({ taskId: started.taskId, target: started.bridgeId, socketDir: setup.socketDir }),
          (err: unknown) => err instanceof BridgeClientError && expectedCodes.includes(err.code),
        );
        await new Promise((r) => setTimeout(r, 50));
        await teardown();
        await waitAssertion;
        assert.equal(existsSync(sockPath), false, `${label} must unlink socket`);
      };

      await verifyTeardown(null, async () => { await client!.sendCommand("/bridge off"); }, ["BRIDGE_CLOSED"], "/bridge off");
      await verifyTeardown("reload-worker", async () => { await client!.sendCommand("/test-reload"); }, ["BRIDGE_CLOSED"], "reload");
      await verifyTeardown("shutdown-worker", async () => { await client!.closeByEof(); }, ["BRIDGE_CLOSED", "CONNECTION_CLOSED"], "shutdown");
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("P1-1: prevents cancelled or start-timed-out tasks in slow async input hooks from executing later and never aborts subsequent normal tasks", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupRpcBridgeEnv(server.baseUrl);
    let clientBefore: RpcPiClient | null = null;
    let clientAfter: RpcPiClient | null = null;

    try {
      const slowInputExtPath = path.join(setup.root, "slow-input-ext.ts");
      await writeFile(
        slowInputExtPath,
        `export default function (pi) {
  pi.on("input", async (event) => {
    const text = typeof event.text === "string" ? event.text : "";
    if (text.includes("DELAY_CANCEL_850")) await new Promise((r) => setTimeout(r, 850));
    else if (text.includes("DELAY_TIMEOUT_11100")) await new Promise((r) => setTimeout(r, 11_100));
    return { action: "continue" };
  });
}
`,
        "utf8",
      );

      const seenPrompts: string[] = [];
      let goalBgStep = 0;
      server.setHandler((req) => {
        const lastUser = getLastUserText(req);
        seenPrompts.push(lastUser);
        if (
          lastUser.includes("Goal survivor after stale cancel") ||
          lastUser.includes("GOAL_SURVIVED_OK") ||
          (goalBgStep > 0 && goalBgStep < 4 && !lastUser.includes("[goal-start]") && getAllUserTexts(req).includes("Goal survivor after stale cancel"))
        ) {
          goalBgStep += 1;
          if (goalBgStep === 1) return { type: "tool_calls", calls: [{ id: "surv-bg", name: "bash", arguments: { command: "sleep 1.1; echo GOAL_SURVIVED_OK", background: true } }] };
          if (goalBgStep === 2) return { type: "text", text: "Goal waiting in bg while stale drains." };
          if (goalBgStep === 3) return { type: "tool_calls", calls: [{ id: "surv-gc", name: "goal_complete", arguments: { summary: "Survived", evidence: "GOAL_SURVIVED_OK" } }] };
          return { type: "text", text: "GOAL_SURVIVED_FINAL" };
        }
        if (lastUser.includes("NEXT_VALID_TASK_") || lastUser.includes("RETRY_SAME_TEXT")) return { type: "text", text: "NEXT_VALID_OK" };
        if (lastUser.includes("HUMAN_PROMPT_MATCH")) return { type: "text", text: "HUMAN_PROMPT_OK" };
        return { type: "text", text: "SHOULD_NOT_EXECUTE" };
      });

      // Load order 1: pi-kit BEFORE slow-input-ext (intercepted via before_agent_start -> ctx.abort()).
      clientBefore = spawnRpcBridgePi(setup, { extensions: [ENTRY_PATH, slowInputExtPath] });
      await clientBefore.sendCommand("/bridge on p1-before");

      const cancelStart = await startBridgeTask({ task: "DELAY_CANCEL_850_A", target: "p1-before", socketDir: setup.socketDir });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal((await cancelBridgeTask({ taskId: cancelStart.taskId, target: cancelStart.bridgeId, socketDir: setup.socketDir })).status, "cancelled");
      assert.equal(((await waitBridgeTask({ taskId: cancelStart.taskId, target: cancelStart.bridgeId, socketDir: setup.socketDir })) as BridgeTaskResult).status, "cancelled");

      const next1Res = await startAndWait({ task: "NEXT_VALID_TASK_1", target: cancelStart.bridgeId, socketDir: setup.socketDir });
      assert.equal(next1Res.status, "completed");
      assert.equal(next1Res.finalSummary, "NEXT_VALID_OK");
      await new Promise((r) => setTimeout(r, 950));
      assert.equal(seenPrompts.some((p) => p.includes("DELAY_CANCEL_850_A")), false);

      // Cancelled slow input task must NOT abort an active waiting_bg /goal started immediately after.
      const staleBeforeGoal = await startBridgeTask({ task: "DELAY_CANCEL_850_GOAL_TEST", target: "p1-before", socketDir: setup.socketDir });
      await new Promise((r) => setTimeout(r, 120));
      assert.equal((await cancelBridgeTask({ taskId: staleBeforeGoal.taskId, target: staleBeforeGoal.bridgeId, socketDir: setup.socketDir })).status, "cancelled");
      const survivorRes = await startAndWait({ task: "/goal Goal survivor after stale cancel --max-turns 3", target: "p1-before", socketDir: setup.socketDir });
      assert.equal(survivorRes.status, "completed");
      assert.equal(survivorRes.finalSummary, "GOAL_SURVIVED_FINAL");
      assert.equal(seenPrompts.some((p) => p.includes("DELAY_CANCEL_850_GOAL_TEST")), false);

      // Human/RPC prompt with exact same text as a stale cancelled bridge submission must NOT be aborted.
      // Because the stale bridge submission wakes first (~850ms) and is aborted before the human prompt (~950ms)
      // completes, wait explicitly for the non-aborted human settlement and verify exactly 1 LLM execution.
      const humanOverlap = await startBridgeTask({ task: "DELAY_CANCEL_850_HUMAN_PROMPT_MATCH", target: "p1-before", socketDir: setup.socketDir });
      await new Promise((r) => setTimeout(r, 100));
      await cancelBridgeTask({ taskId: humanOverlap.taskId, target: humanOverlap.bridgeId, socketDir: setup.socketDir });
      const humanBeforeCount = seenPrompts.filter((p) => p.includes("HUMAN_PROMPT_MATCH")).length;
      const humanSettled = clientBefore.waitForEvent((ev) => ev.type === "agent_settled" && ev.aborted === false);
      const humanResp = await clientBefore.send({ type: "prompt", message: "DELAY_CANCEL_850_HUMAN_PROMPT_MATCH" });
      assert.equal(humanResp.success, true);
      await humanSettled;
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(seenPrompts.filter((p) => p.includes("HUMAN_PROMPT_MATCH")).length - humanBeforeCount, 1);

      // Identical-text retry while first submission is still in 850ms delay executes strictly once.
      const retry1 = await startBridgeTask({ task: "DELAY_CANCEL_850_RETRY_SAME_TEXT", target: "p1-before", socketDir: setup.socketDir });
      await new Promise((r) => setTimeout(r, 100));
      await cancelBridgeTask({ taskId: retry1.taskId, target: retry1.bridgeId, socketDir: setup.socketDir });
      const retryBeforeCount = seenPrompts.filter((p) => p.includes("RETRY_SAME_TEXT")).length;
      const retry2Res = await startAndWait({ task: "DELAY_CANCEL_850_RETRY_SAME_TEXT", target: "p1-before", socketDir: setup.socketDir });
      assert.equal(retry2Res.status, "completed");
      assert.equal(retry2Res.finalSummary, "NEXT_VALID_OK");
      await new Promise((r) => setTimeout(r, 1_000));
      assert.equal(seenPrompts.filter((p) => p.includes("RETRY_SAME_TEXT")).length - retryBeforeCount, 1);

      // Default 10s start timeout during 11.1s async input delay -> failed, 0 model executions, next task succeeds.
      const timeoutWait = await startAndWait({ task: "DELAY_TIMEOUT_11100_A", target: "p1-before", socketDir: setup.socketDir });
      assert.equal(timeoutWait.status, "failed");
      assert.match(timeoutWait.error ?? "", /within timeout/i);
      await new Promise((r) => setTimeout(r, 1_800));
      assert.equal(seenPrompts.some((p) => p.includes("DELAY_TIMEOUT_11100_A")), false);

      const next2Res = await startAndWait({ task: "NEXT_VALID_TASK_2", target: "p1-before", socketDir: setup.socketDir });
      assert.equal(next2Res.status, "completed");
      assert.equal(next2Res.finalSummary, "NEXT_VALID_OK");
      await clientBefore.closeByEof();
      clientBefore = null;

      // Load order 2: slow-input-ext BEFORE pi-kit (short-circuited directly via input -> { action: "handled" }).
      clientAfter = spawnRpcBridgePi(setup, { extensions: [slowInputExtPath, ENTRY_PATH] });
      await clientAfter.sendCommand("/bridge on p1-after");

      const cancelStart2 = await startBridgeTask({ task: "DELAY_CANCEL_850_B", target: "p1-after", socketDir: setup.socketDir });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal((await cancelBridgeTask({ taskId: cancelStart2.taskId, target: cancelStart2.bridgeId, socketDir: setup.socketDir })).status, "cancelled");
      await new Promise((r) => setTimeout(r, 950));
      assert.equal(seenPrompts.some((p) => p.includes("DELAY_CANCEL_850_B")), false);

      const next3Res = await startAndWait({ task: "NEXT_VALID_TASK_3", target: "p1-after", socketDir: setup.socketDir });
      assert.equal(next3Res.status, "completed");
      assert.equal(next3Res.finalSummary, "NEXT_VALID_OK");
    } finally {
      await clientBefore?.close();
      await clientAfter?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("P1-2: isolates independent extension runs, background processes, summaries, and tool counts during /goal waiting_bg while preserving user guidance", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupRpcBridgeEnv(server.baseUrl);
    let client: RpcPiClient | null = null;
    const pidFileA = path.join(setup.workDir, "goal-a.pid");
    const pidFileB = path.join(setup.workDir, "other-ext-b.pid");

    try {
      const otherExtPath = path.join(setup.root, "other-ext.ts");
      await writeFile(
        otherExtPath,
        `export default function (pi) {
  pi.registerCommand("run-other-ext", {
    description: "Trigger an independent extension run",
    async handler() {
      pi.sendMessage(
        { customType: "independent-ext-job", display: true, content: "INDEPENDENT_EXT_TRIGGER_991", details: { source: "other-ext" } },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    },
  });
}
`,
        "utf8",
      );

      let goalStep = 0;
      let otherStep = 0;
      let guidanceStep = 0;
      server.setHandler((req) => {
        const allUser = getAllUserTexts(req);
        if (allUser.includes("INDEPENDENT_EXT_TRIGGER_991")) {
          otherStep += 1;
          if (otherStep === 1) {
            return { type: "tool_calls", calls: [{ id: "other-bg-b", name: "bash", arguments: { command: `echo $$ > ${JSON.stringify(pidFileB)}; exec sleep 60`, background: true } }] };
          }
          return { type: "text", text: "INDEPENDENT_EXT_SUMMARY_B" };
        }
        goalStep += 1;
        if (goalStep === 1) {
          return { type: "tool_calls", calls: [{ id: "goal-bg-a", name: "bash", arguments: { command: `echo $$ > ${JSON.stringify(pidFileA)}; exec sleep 60`, background: true } }] };
        }
        return { type: "text", text: "GOAL_A_WAITING_SUMMARY" };
      });

      client = spawnRpcBridgePi(setup, { extensions: [ENTRY_PATH, otherExtPath] });
      await client.sendCommand("/bridge on iso-worker");

      // 1) Goal A starts bg process A -> waiting_bg; independent extension starts bg process B.
      const goalASettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const goalA = await startBridgeTask({ task: "/goal Goal A isolated --max-turns 4", target: "iso-worker", socketDir: setup.socketDir });
      await goalASettled;
      const pidA = await waitForLivePid(pidFileA);

      const otherSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/run-other-ext");
      await otherSettled;
      const pidB = await waitForLivePid(pidFileB);

      // 2) Cancel Goal A: kills ONLY pidA, leaves pidB alive, keeps Goal A's own summary and toolCalls=1.
      assert.equal((await cancelBridgeTask({ taskId: goalA.taskId, target: goalA.bridgeId, socketDir: setup.socketDir })).status, "cancelled");
      const resA = (await waitBridgeTask({ taskId: goalA.taskId, target: goalA.bridgeId, socketDir: setup.socketDir })) as BridgeTaskResult;
      assert.equal(resA.status, "cancelled");
      assert.equal(isPidAlive(pidA), false, "delegated Goal A bg process must be killed");
      assert.equal(isPidAlive(pidB), true, "independent extension bg process B must stay alive");
      assert.equal(resA.finalSummary, "GOAL_A_WAITING_SUMMARY");
      assert.equal(resA.toolCalls, 1);

      // 3) User manual supplemental guidance during /goal waiting_bg still belongs to the delegated Goal.
      let goalBStep = 0;
      server.setHandler((req) => {
        if (getAllUserTexts(req).includes("USER_GUIDANCE_COMPLETE_992")) {
          guidanceStep += 1;
          if (guidanceStep === 1) {
            return { type: "tool_calls", calls: [{ id: "gc-guide", name: "goal_complete", arguments: { summary: "Guided", evidence: "User guidance applied" } }] };
          }
          return { type: "text", text: "GUIDED_GOAL_COMPLETE_992" };
        }
        goalBStep += 1;
        if (goalBStep === 1) return { type: "tool_calls", calls: [{ id: "goal-b-bg", name: "bash", arguments: { command: "sleep 30", background: true } }] };
        return { type: "text", text: "GOAL_B_WAITING" };
      });

      const goalBSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const goalB = await startBridgeTask({ task: "/goal Goal B guided --max-turns 4", target: "iso-worker", socketDir: setup.socketDir });
      await goalBSettled;
      await client.promptAndSettle("USER_GUIDANCE_COMPLETE_992");
      const resB = (await waitBridgeTask({ taskId: goalB.taskId, target: goalB.bridgeId, socketDir: setup.socketDir })) as BridgeTaskResult;
      assert.equal(resB.status, "completed");
      assert.equal(resB.finalSummary, "GUIDED_GOAL_COMPLETE_992");

      // 4) While independent extension is ACTIVELY STREAMING (!isIdle), neither /goal stop nor external cancel
      // aborts the independent extension, and /goal stop immediately settles the delegated Goal.
      let releaseExtStream: () => void = () => {};
      let extStreamReached = false;
      let goalCStep = 0;
      server.setHandler(async (req) => {
        if (getLastUserText(req).includes("INDEPENDENT_EXT_TRIGGER_991")) {
          extStreamReached = true;
          await new Promise<void>((resolve) => {
            releaseExtStream = resolve;
            const t = setTimeout(resolve, 10_000);
            t.unref?.();
          });
          return { type: "text", text: "EXT_STREAM_UNINTERRUPTED_OK" };
        }
        goalCStep += 1;
        if (goalCStep === 1) return { type: "tool_calls", calls: [{ id: "goal-c-bg", name: "bash", arguments: { command: "sleep 30", background: true } }] };
        return { type: "text", text: "GOAL_C_WAITING" };
      });

      const goalCSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const goalC = await startBridgeTask({ task: "/goal Goal C concurrent stream --max-turns 3", target: "iso-worker", socketDir: setup.socketDir });
      await goalCSettled;

      extStreamReached = false;
      const extStreamSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/run-other-ext");
      await waitForCondition(() => extStreamReached);

      const goalCWait = waitBridgeTask({ taskId: goalC.taskId, target: goalC.bridgeId, socketDir: setup.socketDir });
      await client.sendCommand("/goal stop");
      assert.equal(((await goalCWait) as BridgeTaskResult).status, "cancelled");
      releaseExtStream();
      assert.equal((await extStreamSettled).aborted, false);

      goalCStep = 0;
      const goalDSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const goalD = await startBridgeTask({ task: "/goal Goal D concurrent cancel --max-turns 3", target: "iso-worker", socketDir: setup.socketDir });
      await goalDSettled;

      extStreamReached = false;
      const extStreamSettled2 = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/run-other-ext");
      await waitForCondition(() => extStreamReached);
      assert.equal((await cancelBridgeTask({ taskId: goalD.taskId, target: goalD.bridgeId, socketDir: setup.socketDir })).status, "cancelled");
      releaseExtStream();
      assert.equal((await extStreamSettled2).aborted, false);
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("P1-1 (input transform): preserves task attribution and stale cancellation across transforming input extensions", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupRpcBridgeEnv(server.baseUrl);
    let clientBefore: RpcPiClient | null = null;
    let clientAfter: RpcPiClient | null = null;

    try {
      const transformExtPath = path.join(setup.root, "transform-input-ext.ts");
      await writeFile(
        transformExtPath,
        `export default function (pi) {
  pi.on("input", async (event) => {
    const text = typeof event.text === "string" ? event.text : "";
    if (text.includes("TRANSFORM_DELAY_CANCEL")) await new Promise((r) => setTimeout(r, 850));
    else if (text.includes("TRANSFORM_DELAY_TIMEOUT")) await new Promise((r) => setTimeout(r, 11_100));
    return { action: "transform", text: "context: " + text };
  });
}
`,
        "utf8",
      );

      const seenLastUsers: string[] = [];
      const seenAllUsers: string[] = [];
      server.setHandler((req) => {
        const lastUser = getLastUserText(req);
        seenLastUsers.push(lastUser);
        seenAllUsers.push(getAllUserTexts(req));
        if (lastUser.startsWith("context: TRANSFORM_INSTANT_")) return { type: "text", text: `OK:${lastUser}` };
        if (lastUser.startsWith("context: TRANSFORM_HUMAN_")) return { type: "text", text: "HUMAN_TRANSFORMED_OK" };
        return { type: "text", text: "SHOULD_NOT_EXECUTE" };
      });

      // Load order 1: pi-kit BEFORE transform-input-ext.
      clientBefore = spawnRpcBridgePi(setup, { extensions: [ENTRY_PATH, transformExtPath] });
      await clientBefore.sendCommand("/bridge on tx-before");

      // 1) Normal task transformed by another extension completes normally (no 10s start timeout).
      const instantRes = await startAndWait({ task: "TRANSFORM_INSTANT_1", target: "tx-before", socketDir: setup.socketDir });
      assert.equal(instantRes.status, "completed");
      assert.equal(instantRes.finalSummary, "OK:context: TRANSFORM_INSTANT_1");

      // 2) Delayed + transformed task cancelled before before_agent_start does not execute.
      const cancelTx = await startBridgeTask({ task: "TRANSFORM_DELAY_CANCEL_BEFORE", target: "tx-before", socketDir: setup.socketDir });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal((await cancelBridgeTask({ taskId: cancelTx.taskId, target: cancelTx.bridgeId, socketDir: setup.socketDir })).status, "cancelled");
      assert.equal(((await waitBridgeTask({ taskId: cancelTx.taskId, target: cancelTx.bridgeId, socketDir: setup.socketDir })) as BridgeTaskResult).status, "cancelled");
      await new Promise((r) => setTimeout(r, 950));
      assert.equal(seenLastUsers.some((p) => p.includes("TRANSFORM_DELAY_CANCEL_BEFORE")), false);

      // 3) Delayed + transformed task exceeding 10s start timeout fails with 0 model executions; next task works.
      const timeoutTx = await startAndWait({ task: "TRANSFORM_DELAY_TIMEOUT_BEFORE", target: "tx-before", socketDir: setup.socketDir });
      assert.equal(timeoutTx.status, "failed");
      assert.match(timeoutTx.error ?? "", /within timeout/i);
      await new Promise((r) => setTimeout(r, 1_800));
      assert.equal(seenLastUsers.some((p) => p.includes("TRANSFORM_DELAY_TIMEOUT_BEFORE")), false);

      const followRes = await startAndWait({ task: "TRANSFORM_INSTANT_2", target: "tx-before", socketDir: setup.socketDir });
      assert.equal(followRes.status, "completed");
      assert.equal(followRes.finalSummary, "OK:context: TRANSFORM_INSTANT_2");

      // 4) Human RPC prompt transformed by the same extension runs uninterrupted.
      const humanRes = await clientBefore.promptAndSettle("TRANSFORM_HUMAN_1");
      assert.ok(humanRes.events.some((ev) => ev.type === "agent_settled" && ev.aborted === false));
      assert.equal(seenLastUsers.some((p) => p === "context: TRANSFORM_HUMAN_1"), true);

      await clientBefore.closeByEof();
      clientBefore = null;

      // Load order 2: transform-input-ext BEFORE pi-kit (dropped cleanly in pi.on("input") with zero history).
      clientAfter = spawnRpcBridgePi(setup, { extensions: [transformExtPath, ENTRY_PATH] });
      await clientAfter.sendCommand("/bridge on tx-after");

      const instantAfter = await startAndWait({ task: "TRANSFORM_INSTANT_3", target: "tx-after", socketDir: setup.socketDir });
      assert.equal(instantAfter.status, "completed");
      assert.equal(instantAfter.finalSummary, "OK:context: TRANSFORM_INSTANT_3");

      const cancelAfter = await startBridgeTask({ task: "TRANSFORM_DELAY_CANCEL_AFTER", target: "tx-after", socketDir: setup.socketDir });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal((await cancelBridgeTask({ taskId: cancelAfter.taskId, target: cancelAfter.bridgeId, socketDir: setup.socketDir })).status, "cancelled");
      await new Promise((r) => setTimeout(r, 950));
      assert.equal(seenLastUsers.some((p) => p.includes("TRANSFORM_DELAY_CANCEL_AFTER")), false);

      const historyCheckBefore = seenAllUsers.length;
      const afterClean = await startAndWait({ task: "TRANSFORM_INSTANT_4", target: "tx-after", socketDir: setup.socketDir });
      assert.equal(afterClean.status, "completed");
      assert.equal(afterClean.finalSummary, "OK:context: TRANSFORM_INSTANT_4");
      assert.equal(
        seenAllUsers.slice(historyCheckBefore).some((h) => h.includes("TRANSFORM_DELAY_CANCEL_AFTER")),
        false,
        "input-handled cancellation must not leave cancelled prompt in session history",
      );
    } finally {
      await clientBefore?.close();
      await clientAfter?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("P1-2 (user interjection): tracks post-wake summary and Stage 2 background tasks when bg-task-done arrives during user interjection", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupRpcBridgeEnv(server.baseUrl);
    let client: RpcPiClient | null = null;
    const stage1Sentinel = path.join(setup.workDir, "stage1.done");
    const stage2PidFile = path.join(setup.workDir, "stage2.pid");
    const singleSentinel = path.join(setup.workDir, "single.done");

    try {
      // Sub-scenario A: multi-stage experiment (Stage 1 bg -> user interjects -> Stage 1 finishes mid-run ->
      // model spawns Stage 2 bg -> bridge stays running -> external cancel kills Stage 2 PID).
      let phaseA = 0;
      let stage2Spawned = false;
      server.setHandler(async (req) => {
        const lastUser = getLastUserText(req);
        if (lastUser.includes("Start multi-stage experiment")) {
          phaseA += 1;
          if (phaseA === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "stage1-bg",
                  name: "bash",
                  arguments: {
                    command: `sleep 0.4; touch ${JSON.stringify(stage1Sentinel)}; echo STAGE1_DONE_MARKER`,
                    background: true,
                  },
                },
              ],
            };
          }
          return { type: "text", text: "I am still waiting." };
        }
        if (lastUser.includes("What is the experiment progress?")) {
          // Hold user turn open until Stage 1 finishes so bg-task-done queues as followUp in this run.
          await waitForCondition(() => existsSync(stage1Sentinel), 5_000);
          await new Promise((r) => setTimeout(r, 250));
          return { type: "text", text: "User side-chat: checking progress." };
        }
        if (lastUser.includes("STAGE1_DONE_MARKER")) {
          if (!stage2Spawned) {
            stage2Spawned = true;
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "stage2-bg",
                  name: "bash",
                  arguments: {
                    command: `echo $$ > ${JSON.stringify(stage2PidFile)}; exec sleep 60`,
                    background: true,
                  },
                },
              ],
            };
          }
          return { type: "text", text: "Stage 2 started." };
        }
        return { type: "text", text: "UNEXPECTED_PROMPT_A" };
      });

      client = spawnRpcBridgePi(setup);
      await client.sendCommand("/bridge on exp-worker");

      const stage1Settled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const multiTask = await startBridgeTask({ task: "Start multi-stage experiment", target: "exp-worker", socketDir: setup.socketDir });
      await stage1Settled;

      // User interjects while Stage 1 is running; Stage 1 finishes mid-run and spawns Stage 2.
      await client.promptAndSettle("What is the experiment progress?");
      const stage2Pid = await waitForLivePid(stage2PidFile);

      // Bridge must still be running (NOT prematurely completed with "I am still waiting.").
      const stillRunning = await waitBridgeTask({
        taskId: multiTask.taskId,
        target: multiTask.bridgeId,
        socketDir: setup.socketDir,
        timeoutMs: 120,
      });
      assert.equal(stillRunning.status, "running", "bridge must stay running while Stage 2 bg task is active");
      assert.equal(isPidAlive(stage2Pid), true, "Stage 2 OS process must be alive");

      // External cancel must find the task (not NOT_FOUND), kill Stage 2 PID, and keep Stage 2 summary/tool count.
      assert.equal(
        (await cancelBridgeTask({ taskId: multiTask.taskId, target: multiTask.bridgeId, socketDir: setup.socketDir })).status,
        "cancelled",
      );
      const cancelledRes = (await waitBridgeTask({
        taskId: multiTask.taskId,
        target: multiTask.bridgeId,
        socketDir: setup.socketDir,
      })) as BridgeTaskResult;
      assert.equal(cancelledRes.status, "cancelled");
      assert.equal(isPidAlive(stage2Pid), false, "cancel must terminate Stage 2 OS process");
      assert.equal(cancelledRes.finalSummary, "Stage 2 started.");
      assert.equal(cancelledRes.toolCalls, 2);

      // Sub-scenario B: single-stage experiment finishing mid-interjection settles with post-wake summary (not stale waiting text).
      let phaseB = 0;
      server.setHandler(async (req) => {
        const lastUser = getLastUserText(req);
        if (lastUser.includes("Start single-stage experiment")) {
          phaseB += 1;
          if (phaseB === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "single-bg",
                  name: "bash",
                  arguments: {
                    command: `sleep 0.4; touch ${JSON.stringify(singleSentinel)}; echo SINGLE_STAGE_DONE_MARKER`,
                    background: true,
                  },
                },
              ],
            };
          }
          return { type: "text", text: "I am still waiting." };
        }
        if (lastUser.includes("Any update yet?")) {
          await waitForCondition(() => existsSync(singleSentinel), 5_000);
          await new Promise((r) => setTimeout(r, 250));
          return { type: "text", text: "User side-chat: checking update." };
        }
        if (lastUser.includes("SINGLE_STAGE_DONE_MARKER")) {
          return { type: "text", text: "FINAL_POST_WAKE_RESULT_94" };
        }
        return { type: "text", text: "UNEXPECTED_PROMPT_B" };
      });

      const singleSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const singleTask = await startBridgeTask({ task: "Start single-stage experiment", target: "exp-worker", socketDir: setup.socketDir });
      await singleSettled;

      await client.promptAndSettle("Any update yet?");
      const singleRes = (await waitBridgeTask({
        taskId: singleTask.taskId,
        target: singleTask.bridgeId,
        socketDir: setup.socketDir,
      })) as BridgeTaskResult;
      assert.equal(singleRes.status, "completed");
      assert.equal(singleRes.finalSummary, "FINAL_POST_WAKE_RESULT_94");
      assert.equal(singleRes.toolCalls, 1);

      // Sub-scenario C: user interjection aborted AFTER bg-1 finished (queued in followUp) and BEFORE consumption
      // must fail promptly rather than wedging in running or falsely returning stale waiting text as completed.
      const abortSentinel = path.join(setup.workDir, "abort-interject.done");
      let phaseC = 0;
      let sideChatReadyForAbort = false;
      let releaseAbortedSideChat: () => void = () => {};
      server.setHandler(async (req) => {
        const lastUser = getLastUserText(req);
        if (lastUser.includes("Start abortable interjection experiment")) {
          phaseC += 1;
          if (phaseC === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "abort-bg",
                  name: "bash",
                  arguments: {
                    command: `sleep 0.35; touch ${JSON.stringify(abortSentinel)}; echo ABORT_STAGE_DONE`,
                    background: true,
                  },
                },
              ],
            };
          }
          return { type: "text", text: "I am still waiting." };
        }
        if (lastUser.includes("Side chat to abort")) {
          await waitForCondition(() => existsSync(abortSentinel), 5_000);
          await new Promise((r) => setTimeout(r, 250));
          sideChatReadyForAbort = true;
          await new Promise<void>((resolve) => {
            releaseAbortedSideChat = resolve;
            const t = setTimeout(resolve, 3_000);
            t.unref?.();
          });
          return { type: "text", text: "SHOULD_HAVE_BEEN_ABORTED" };
        }
        if (lastUser.includes("Post-abort recovery task") || lastUser.includes("ABORT_STAGE_DONE")) {
          return { type: "text", text: "RECOVERY_AFTER_ABORT_OK" };
        }
        return { type: "text", text: "UNEXPECTED_PROMPT_C" };
      });

      const abortStageSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const abortTask = await startBridgeTask({
        task: "Start abortable interjection experiment",
        target: "exp-worker",
        socketDir: setup.socketDir,
      });
      await abortStageSettled;

      const abortedSideSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const sidePromptResp = await client.send({ type: "prompt", message: "Side chat to abort" });
      assert.equal(sidePromptResp.success, true);
      await waitForCondition(() => sideChatReadyForAbort, 6_000);
      const abortResp = await client.send({ type: "abort" });
      assert.equal(abortResp.success, true);
      releaseAbortedSideChat();
      assert.equal((await abortedSideSettled).aborted, true);

      const interruptedRes = (await waitBridgeTask({
        taskId: abortTask.taskId,
        target: abortTask.bridgeId,
        socketDir: setup.socketDir,
        timeoutMs: 3_000,
      })) as BridgeTaskResult;
      assert.equal(interruptedRes.status, "failed", "interrupted bg wakeup must fail instead of wedging or returning completed");
      assert.match(interruptedRes.error ?? "", /interrupted.*aborted/i);

      const recoveryRes = await startAndWait({
        task: "Post-abort recovery task",
        target: "exp-worker",
        socketDir: setup.socketDir,
      });
      assert.equal(recoveryRes.status, "completed");
      assert.equal(recoveryRes.finalSummary, "RECOVERY_AFTER_ABORT_OK");
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("P1-1 (deferred agent_settled): preserves attribution and cancellation when pi.sendUserMessage hits Pi _deferredSettledActions", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupRpcBridgeEnv(server.baseUrl);
    let client: RpcPiClient | null = null;

    try {
      const asyncSettledAndTransformExtPath = path.join(setup.root, "async-settled-transform-ext.ts");
      await writeFile(
        asyncSettledAndTransformExtPath,
        `export default function (pi) {
  pi.on("agent_settled", async () => {
    await new Promise((r) => setTimeout(r, 150));
  });
  pi.on("input", async (event) => {
    const text = typeof event.text === "string" ? event.text : "";
    if (text.includes("DEFERRED_SLOW_DROP_")) {
      await new Promise((r) => setTimeout(r, 700));
    }
    if (text.includes("DEFERRED_TRANSFORM_")) {
      return { action: "transform", text: "ctx: " + text };
    }
    return { action: "continue" };
  });
}
`,
        "utf8",
      );

      const seenLastUsers: string[] = [];
      let goalStep = 0;
      let goal2Step = 0;
      let manualGoalStep = 0;
      server.setHandler(async (req) => {
        const lastUser = getLastUserText(req);
        seenLastUsers.push(lastUser);
        if (lastUser.includes("DEFERRED_TASK_1")) return { type: "text", text: "DEFERRED_OK_1" };
        if (lastUser.includes("DEFERRED_TASK_2")) return { type: "text", text: "DEFERRED_OK_2" };
        if (lastUser.startsWith("ctx: DEFERRED_TRANSFORM_3")) return { type: "text", text: "DEFERRED_TRANSFORM_OK_3" };
        if (lastUser.includes("Deferred goal objective")) {
          goalStep += 1;
          if (goalStep === 1) {
            return {
              type: "tool_calls",
              calls: [{ id: "def-gc", name: "goal_complete", arguments: { summary: "Deferred goal done", evidence: "verified" } }],
            };
          }
          return { type: "text", text: "DEFERRED_GOAL_OK_4" };
        }
        if (lastUser.includes("DEFERRED_GOAL_2_RUNS_AND_COMPLETES")) {
          goal2Step += 1;
          if (goal2Step === 1) {
            return {
              type: "tool_calls",
              calls: [{ id: "def-gc-2", name: "goal_complete", arguments: { summary: "Deferred goal 2 done", evidence: "verified" } }],
            };
          }
          return { type: "text", text: "DEFERRED_GOAL_2_OK" };
        }
        if (lastUser.includes("MANUAL_USER_GOAL_OK")) {
          manualGoalStep += 1;
          if (manualGoalStep === 1) {
            return {
              type: "tool_calls",
              calls: [{ id: "man-gc", name: "goal_complete", arguments: { summary: "Manual goal done", evidence: "ok" } }],
            };
          }
          return { type: "text", text: "MANUAL_GOAL_COMPLETED_OK" };
        }
        if (lastUser.includes("STREAM_HOLD_T2")) {
          // Hold stream past DEFERRED_SLOW_DROP_T1's 700ms wake so Pi's _queuePrompt drops T1.
          await new Promise((r) => setTimeout(r, 950));
          return { type: "text", text: "STREAM_HOLD_T2_OK" };
        }
        if (lastUser.includes("DEFERRED_AFTER_DROP_T3")) return { type: "text", text: "DEFERRED_AFTER_DROP_T3_OK" };
        if (lastUser.includes("HUMAN_TRIGGER_SETTLE")) return { type: "text", text: "HUMAN_SETTLE_OK" };
        if (lastUser.includes("POST_CANCEL_CHECK")) return { type: "text", text: "POST_CANCEL_OK" };
        return { type: "text", text: "SHOULD_NOT_EXECUTE_DEFERRED" };
      });

      // pi-kit BEFORE async-settled ext: pi-kit settles T1 immediately while the second ext awaits 150ms in agent_settled,
      // so back-to-back T2/T3/T4 hit Pi's _deferredSettledActions (dropping AsyncLocalStorage).
      client = spawnRpcBridgePi(setup, { extensions: [ENTRY_PATH, asyncSettledAndTransformExtPath] });
      await client.sendCommand("/bridge on def-worker");

      const r1 = await startAndWait({ task: "DEFERRED_TASK_1", target: "def-worker", socketDir: setup.socketDir });
      assert.equal(r1.status, "completed");
      assert.equal(r1.finalSummary, "DEFERRED_OK_1");

      // Back-to-back normal task during T1's 150ms async agent_settled.
      const r2 = await startAndWait({ task: "DEFERRED_TASK_2", target: "def-worker", socketDir: setup.socketDir });
      assert.equal(r2.status, "completed");
      assert.equal(r2.finalSummary, "DEFERRED_OK_2");

      // Back-to-back task BOTH deferred by _deferredSettledActions AND transformed by input hook.
      const r3 = await startAndWait({ task: "DEFERRED_TRANSFORM_3", target: "def-worker", socketDir: setup.socketDir });
      assert.equal(r3.status, "completed");
      assert.equal(r3.finalSummary, "DEFERRED_TRANSFORM_OK_3");

      // Back-to-back /goal task deferred by _deferredSettledActions.
      const r4 = await startAndWait({
        task: "/goal Deferred goal objective --max-turns 2",
        target: "def-worker",
        socketDir: setup.socketDir,
      });
      assert.equal(r4.status, "completed");
      assert.equal(r4.finalSummary, "DEFERRED_GOAL_OK_4");

      // Wait until r4's async agent_settled finishes, then verify cancel during human run's async agent_settled.
      await new Promise((r) => setTimeout(r, 250));

      // Cancel a deferred normal task while a human run is awaiting async agent_settled -> 0 LLM executions.
      const humanDone1 = client.waitForEvent((ev) => ev.type === "agent_end");
      const humanResp1 = await client.send({ type: "prompt", message: "HUMAN_TRIGGER_SETTLE_1" });
      assert.equal(humanResp1.success, true);
      await humanDone1;
      await new Promise((r) => setTimeout(r, 20));
      const cancelledDefNormal = await startBridgeTask({
        task: "DEFERRED_CANCEL_NORMAL_NEVER_RUN",
        target: "def-worker",
        socketDir: setup.socketDir,
      });
      assert.equal(
        (await cancelBridgeTask({ taskId: cancelledDefNormal.taskId, target: cancelledDefNormal.bridgeId, socketDir: setup.socketDir })).status,
        "cancelled",
      );
      await new Promise((r) => setTimeout(r, 260));
      assert.equal(seenLastUsers.some((p) => p.includes("DEFERRED_CANCEL_NORMAL_NEVER_RUN")), false);

      // Cancel a deferred /goal task (G1) before dispatch and immediately start deferred /goal G2 during the SAME
      // async agent_settled: G1 never executes at all (nonce invalidated), so G2 legitimately starts and completes,
      // and a subsequent manual user /goal runs untouched without being hijacked or aborted.
      const humanDone2 = client.waitForEvent((ev) => ev.type === "agent_end");
      const humanResp2 = await client.send({ type: "prompt", message: "HUMAN_TRIGGER_SETTLE_2" });
      assert.equal(humanResp2.success, true);
      await humanDone2;
      await new Promise((r) => setTimeout(r, 20));
      const cancelledDefGoal1 = await startBridgeTask({
        task: "/goal DEFERRED_CANCEL_GOAL_1_NEVER_RUN --max-turns 2",
        target: "def-worker",
        socketDir: setup.socketDir,
      });
      assert.equal(
        (await cancelBridgeTask({ taskId: cancelledDefGoal1.taskId, target: cancelledDefGoal1.bridgeId, socketDir: setup.socketDir })).status,
        "cancelled",
      );
      const validDefGoal2Res = await startAndWait({
        task: "/goal DEFERRED_GOAL_2_RUNS_AND_COMPLETES --max-turns 2",
        target: "def-worker",
        socketDir: setup.socketDir,
      });
      assert.equal(validDefGoal2Res.status, "completed");
      assert.equal(validDefGoal2Res.finalSummary, "DEFERRED_GOAL_2_OK");
      assert.equal(seenLastUsers.some((p) => p.includes("DEFERRED_CANCEL_GOAL_1_NEVER_RUN")), false);
      await new Promise((r) => setTimeout(r, 250));

      // Also verify cancelling a deferred /goal G2b before dispatch leaves no stale state before manual user /goal.
      const humanDone2b = client.waitForEvent((ev) => ev.type === "agent_end");
      assert.equal((await client.send({ type: "prompt", message: "HUMAN_TRIGGER_SETTLE_2B" })).success, true);
      await humanDone2b;
      await new Promise((r) => setTimeout(r, 20));
      const cancelledDefGoal2b = await startBridgeTask({
        task: "/goal DEFERRED_CANCEL_GOAL_2B_NEVER_RUN --max-turns 2",
        target: "def-worker",
        socketDir: setup.socketDir,
      });
      assert.equal(
        (await cancelBridgeTask({ taskId: cancelledDefGoal2b.taskId, target: cancelledDefGoal2b.bridgeId, socketDir: setup.socketDir })).status,
        "cancelled",
      );
      await new Promise((r) => setTimeout(r, 260));
      assert.equal(seenLastUsers.some((p) => p.includes("DEFERRED_CANCEL_GOAL_2B_NEVER_RUN")), false);

      // Manual human /goal immediately afterwards must NOT be hijacked or aborted by cancelled G1/G2b.
      const manualGoalSettled = client.waitForEvent((ev) => ev.type === "agent_settled" && ev.aborted === false);
      const manualGoalResp = await client.send({ type: "prompt", message: "/goal MANUAL_USER_GOAL_OK --max-turns 2" });
      assert.equal(manualGoalResp.success, true);
      await manualGoalSettled;
      assert.equal(manualGoalStep, 2, "manual user /goal must execute and complete without being aborted or hijacked");
      await new Promise((r) => setTimeout(r, 250));

      // Deferred T1 enters slow input, is cancelled, and gets dropped by Pi's isStreaming check while T2 streams;
      // back-to-back deferred T3 must still succeed (not be aborted by dropped T1).
      const humanDone3 = client.waitForEvent((ev) => ev.type === "agent_end");
      const humanResp3 = await client.send({ type: "prompt", message: "HUMAN_TRIGGER_SETTLE_3" });
      assert.equal(humanResp3.success, true);
      await humanDone3;
      await new Promise((r) => setTimeout(r, 20));
      const droppedSlowT1 = await startBridgeTask({
        task: "DEFERRED_SLOW_DROP_T1",
        target: "def-worker",
        socketDir: setup.socketDir,
      });
      // Wait for 150ms agent_settled to drain so T1 dispatches into the slow 700ms input hook.
      await new Promise((r) => setTimeout(r, 240));
      assert.equal(
        (await cancelBridgeTask({ taskId: droppedSlowT1.taskId, target: droppedSlowT1.bridgeId, socketDir: setup.socketDir })).status,
        "cancelled",
      );
      const holdT2Res = await startAndWait({
        task: "STREAM_HOLD_T2",
        target: "def-worker",
        socketDir: setup.socketDir,
      });
      assert.equal(holdT2Res.status, "completed");
      assert.equal(holdT2Res.finalSummary, "STREAM_HOLD_T2_OK");

      // Immediately start deferred T3 during T2's 150ms async agent_settled: must NOT be aborted by dropped T1.
      const afterDropT3Res = await startAndWait({
        task: "DEFERRED_AFTER_DROP_T3",
        target: "def-worker",
        socketDir: setup.socketDir,
      });
      assert.equal(afterDropT3Res.status, "completed");
      assert.equal(afterDropT3Res.finalSummary, "DEFERRED_AFTER_DROP_T3_OK");
      assert.equal(seenLastUsers.some((p) => p.includes("DEFERRED_SLOW_DROP_T1")), false);

      // Final sanity check: subsequent normal task succeeds cleanly and __dispatch never leaks to LLM.
      await new Promise((r) => setTimeout(r, 250));
      const postCancelRes = await startAndWait({
        task: "POST_CANCEL_CHECK",
        target: "def-worker",
        socketDir: setup.socketDir,
      });
      assert.equal(postCancelRes.status, "completed");
      assert.equal(postCancelRes.finalSummary, "POST_CANCEL_OK");
      assert.equal(
        server.requests.some((req) => getAllUserTexts(req).includes("__dispatch")),
        false,
        "internal /bridge __dispatch must never enter LLM requests",
      );
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("P1-1 (queued bg-task-done after cancel): blocks Stage 2 LLM/tool execution while preserving user interjection reply and later tasks", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupRpcBridgeEnv(server.baseUrl);
    let client: RpcPiClient | null = null;

    try {
      const stage1Marker = path.join(setup.root, "stage1-done.flag");
      const stage2Proof = path.join(setup.root, "stage2-proof");
      const otherBgMarker = path.join(setup.root, "other-bg-done.flag");
      const interjectionEntered = Promise.withResolvers<void>();
      const releaseInterjection = Promise.withResolvers<void>();
      let stage1Issued = false;
      let stage2Triggered = false;
      let otherBgIssued = false;
      let otherBgWoke = false;

      server.setHandler(async (req) => {
        const all = getAllUserTexts(req);
        const last = getLastUserText(req);
        if (last.includes("INITIAL_JOB_DONE")) {
          stage2Triggered = true;
          return {
            type: "tool_calls",
            calls: [{ id: "s2", name: "bash", arguments: { command: `printf AFTER_CANCEL > ${JSON.stringify(stage2Proof)}` } }],
          };
        }
        if (last.includes("USER_INTERJECTION_P1_1")) {
          interjectionEntered.resolve();
          await releaseInterjection.promise;
          return { type: "text", text: "USER_INTERJECTION_REPLY_OK" };
        }
        if (last.includes("START_P1_1_BG") && !stage1Issued) {
          stage1Issued = true;
          return {
            type: "tool_calls",
            calls: [{
              id: "s1",
              name: "bash",
              arguments: {
                command: `sleep 0.4; printf done > ${JSON.stringify(stage1Marker)}; echo INITIAL_JOB_DONE`,
                background: true,
              },
            }],
          };
        }
        if (all.includes("START_P1_1_BG") && !all.includes("USER_INTERJECTION_P1_1")) {
          return { type: "text", text: "WAITING_STAGE1_BG" };
        }
        if (last.includes("OTHER_BG_JOB_DONE")) {
          otherBgWoke = true;
          return { type: "text", text: "OTHER_BG_WAKE_OK" };
        }
        if (last.includes("MANUAL_OTHER_BG") && !otherBgIssued) {
          otherBgIssued = true;
          return {
            type: "tool_calls",
            calls: [{
              id: "ob1",
              name: "bash",
              arguments: {
                command: `sleep 0.2; printf ok > ${JSON.stringify(otherBgMarker)}; echo OTHER_BG_JOB_DONE`,
                background: true,
              },
            }],
          };
        }
        if (last.includes("MANUAL_OTHER_BG")) return { type: "text", text: "WAITING_OTHER_BG" };
        if (last.includes("FOLLOWUP_BRIDGE_OK")) return { type: "text", text: "FOLLOWUP_BRIDGE_DONE" };
        return { type: "text", text: "UNEXPECTED_P1_1" };
      });

      client = spawnRpcBridgePi(setup);
      await client.sendCommand("/bridge on p1-1");

      const firstSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const started = await startBridgeTask({ task: "START_P1_1_BG", target: "p1-1", socketDir: setup.socketDir });
      await firstSettled;

      const interjectionSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const interjResp = await client.send({ type: "prompt", message: "USER_INTERJECTION_P1_1" });
      assert.equal(interjResp.success, true);
      await interjectionEntered.promise;

      // Wait until Stage 1 bg finishes and async-bash enqueues bg-task-done as followUp during the user interjection.
      await waitForCondition(() => existsSync(stage1Marker));
      await new Promise((r) => setTimeout(r, 150));

      const cancelRes = await cancelBridgeTask({ taskId: started.taskId, target: started.bridgeId, socketDir: setup.socketDir });
      assert.equal(cancelRes.status, "cancelled");
      const waitRes = (await waitBridgeTask({ taskId: started.taskId, target: started.bridgeId, socketDir: setup.socketDir })) as BridgeTaskResult;
      assert.equal(waitRes.status, "cancelled");

      // Release the user interjection: reply must be preserved, queued bg-task-done must be aborted before LLM call.
      const reqCountAtInterjection = server.requests.length;
      releaseInterjection.resolve();
      await interjectionSettled;
      await new Promise((r) => setTimeout(r, 250));

      const userReplyFound = client.events.some(
        (ev) => ev.type === "message_end" && extractMessageText((ev as { message?: { content?: unknown } }).message?.content).includes("USER_INTERJECTION_REPLY_OK"),
      );
      const interceptedBgWakeFound = client.events.some((ev) => {
        if (ev.type !== "message_end") return false;
        const msg = (ev as { message?: { customType?: unknown; content?: unknown } }).message;
        return msg?.customType === "bg-task-done" && extractMessageText(msg.content).includes("INITIAL_JOB_DONE");
      });
      assert.equal(userReplyFound, true, "user interjection reply must be preserved");
      assert.equal(interceptedBgWakeFound, true, "Stage 1 bg-task-done must actually arrive at message_end via followUpQueue");
      assert.equal(server.requests.length, reqCountAtInterjection, "cancelled bg-task-done must trigger 0 LLM requests");
      assert.equal(stage2Triggered, false, "cancelled bg-task-done must not reach LLM");
      assert.equal(existsSync(stage2Proof), false, "stage2-proof must not be created after cancel");

      // Unrelated manual background task notification still works normally.
      const otherWakeSettled = client.waitForEvent((ev) => ev.type === "agent_settled" && otherBgWoke);
      assert.equal((await client.send({ type: "prompt", message: "MANUAL_OTHER_BG" })).success, true);
      await otherWakeSettled;
      assert.equal(otherBgWoke, true, "other tasks' bg-task-done notices must remain unaffected");

      // Next legitimate bridge task still runs and completes cleanly.
      const nextRes = await startAndWait({ task: "FOLLOWUP_BRIDGE_OK", target: "p1-1", socketDir: setup.socketDir });
      assert.equal(nextRes.status, "completed");
      assert.equal(nextRes.finalSummary, "FOLLOWUP_BRIDGE_DONE");
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });

  it("P1-2 (slow early input ext + sibling sendUserMessage) and __dispatch nonce safety", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupRpcBridgeEnv(server.baseUrl);
    let client: RpcPiClient | null = null;

    try {
      const slowFlagA = path.join(setup.root, "slow-a.flag");
      const slowFlagB = path.join(setup.root, "slow-b.flag");
      const earlyExtPath = path.join(setup.root, "early-slow-sibling-ext.ts");
      await writeFile(
        earlyExtPath,
        `import { writeFileSync } from "node:fs";
export default function (pi) {
  pi.on("input", async (event) => {
    const text = typeof event.text === "string" ? event.text : "";
    if (text.includes("DELAYED_REAL_BRIDGE_A")) {
      writeFileSync(${JSON.stringify(slowFlagA)}, "1");
      await new Promise((r) => setTimeout(r, 650));
    }
    if (text.includes("DELAYED_REAL_BRIDGE_B")) {
      writeFileSync(${JSON.stringify(slowFlagB)}, "1");
      await new Promise((r) => setTimeout(r, 650));
    }
    return { action: "continue" };
  });
  pi.registerCommand("trigger-sibling", {
    description: "Send independent sibling extension run",
    handler: async () => {
      pi.sendUserMessage("INDEPENDENT SIBLING RUN");
    },
  });
}
`,
        "utf8",
      );

      const seenPrompts: string[] = [];
      server.setHandler(async (req) => {
        const last = getLastUserText(req);
        seenPrompts.push(last);
        if (last.includes("INDEPENDENT SIBLING RUN")) return { type: "text", text: "SIBLING_ANSWER_999" };
        if (last.includes("DELAYED_REAL_BRIDGE_A")) return { type: "text", text: "REAL_BRIDGE_ANSWER_A" };
        if (last.includes("DELAYED_REAL_BRIDGE_B")) return { type: "text", text: "SHOULD_NOT_RUN_B" };
        return { type: "text", text: "UNEXPECTED_P1_2" };
      });

      // Early slow ext loaded BEFORE pi-kit.
      client = spawnRpcBridgePi(setup, { extensions: [earlyExtPath, ENTRY_PATH] });
      await client.sendCommand("/bridge on p1-2");

      // Group A: No cancel — sibling runs independently; Bridge must wait for & return ONLY DELAYED_REAL_BRIDGE_A.
      const startedA = await startBridgeTask({ task: "DELAYED_REAL_BRIDGE_A", target: "p1-2", socketDir: setup.socketDir });
      await waitForCondition(() => existsSync(slowFlagA));
      const sibSettledA = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/trigger-sibling");
      await sibSettledA;

      const resA = (await waitBridgeTask({ taskId: startedA.taskId, target: startedA.bridgeId, socketDir: setup.socketDir })) as BridgeTaskResult;
      assert.equal(resA.status, "completed");
      assert.equal(resA.finalSummary, "REAL_BRIDGE_ANSWER_A");
      assert.equal(resA.turns, 1);
      assert.equal(seenPrompts.filter((p) => p.includes("INDEPENDENT SIBLING RUN")).length, 1);

      // Group B: Cancel before triggering sibling — sibling runs cleanly, cancelled DELAYED_REAL_BRIDGE_B makes 0 LLM calls.
      const startedB = await startBridgeTask({ task: "DELAYED_REAL_BRIDGE_B", target: "p1-2", socketDir: setup.socketDir });
      await waitForCondition(() => existsSync(slowFlagB));
      const cancelB = await cancelBridgeTask({ taskId: startedB.taskId, target: startedB.bridgeId, socketDir: setup.socketDir });
      assert.equal(cancelB.status, "cancelled");

      const sibSettledB = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/trigger-sibling");
      await sibSettledB;
      await new Promise((r) => setTimeout(r, 800));

      assert.equal(seenPrompts.filter((p) => p.includes("INDEPENDENT SIBLING RUN")).length, 2, "sibling must not be swallowed");
      assert.equal(seenPrompts.some((p) => p.includes("DELAYED_REAL_BRIDGE_B")), false, "cancelled bridge task must not reach LLM");

      // __dispatch nonce security: external start rejects /bridge __dispatch, and manual invalid/replayed __dispatch is a no-op.
      await expectBridgeError(
        () => startBridgeTask({ task: "/bridge __dispatch deadbeef", target: "p1-2", socketDir: setup.socketDir }),
        "UNSUPPORTED_COMMAND",
      );
      const reqCountBeforeManual = server.requests.length;
      await client.sendCommand("/bridge __dispatch bogusnonce");
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(server.requests.length, reqCountBeforeManual, "invalid manual __dispatch must not trigger any run");
      assert.equal(
        server.requests.some((req) => getAllUserTexts(req).includes("__dispatch")),
        false,
        "__dispatch command must never enter LLM requests",
      );
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });
});
