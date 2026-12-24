import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripVTControlCharacters } from "node:util";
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
import { GOAL_STOP_REASON_USER, stopGoal } from "../extensions/lib/goal-state.ts";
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

async function withAgentDir(
  settings: unknown,
  fn: (env: NodeJS.ProcessEnv, agentDir: string) => Promise<void>,
): Promise<void> {
  const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-bridge-cfg-"));
  try {
    if (settings !== undefined) {
      const content = typeof settings === "string" ? settings : JSON.stringify(settings, null, 2);
      await writeFile(path.join(agentDir, "settings.json"), content, "utf8");
    }
    await fn({ ...process.env, PI_CODING_AGENT_DIR: agentDir }, agentDir);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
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
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ESRCH") return false;
    return true;
  }
}

function getLastUserText(req: CapturedChatRequest): string {
  for (let i = req.messages.length - 1; i >= 0; i -= 1) {
    if (req.messages[i]?.role === "user") {
      return extractMessageText(req.messages[i]!.content);
    }
  }
  return "";
}

function getAllUserTexts(req: CapturedChatRequest): string {
  return req.messages
    .filter((m) => m.role === "user")
    .map((m) => extractMessageText(m.content))
    .join("\n---\n");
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
  const statuses: Array<{ key: string; text: string | undefined }> = [];
  const notifications: Array<{ message: string; level: string }> = [];

  let idle = true;
  let pendingMessages = false;
  let abortCalls = 0;
  let mode: HostMode = opts.mode ?? "tui";
  let model = "model" in opts ? opts.model : { provider: "mock", id: "mock-model" };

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
      setStatus(key: string, text: string | undefined) {
        statuses.push({ key, text });
      },
      notify(message: string, level: string) {
        notifications.push({ message, level });
      },
    },
    isIdle: () => idle,
    hasPendingMessages: () => pendingMessages,
    abort() {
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
        if (stopped) {
          controller.onGoalTerminal(state.goal, targetCtx ?? ctx);
        }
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
    statuses,
    notifications,
    killedBgIds,
    getAbortCalls: () => abortCalls,
    setIdle(next: boolean) {
      idle = next;
    },
    setPendingMessages(next: boolean) {
      pendingMessages = next;
    },
    setMode(next: HostMode) {
      mode = next;
      (ctx as { mode: HostMode }).mode = next;
      (ctx as { hasUI: boolean }).hasUI = next === "tui" || next === "rpc";
    },
    setModel(next: { provider: string; id: string } | undefined) {
      model = next;
    },
    async runBridgeCommand(args: string) {
      const cmd = commands.get("bridge");
      assert.ok(cmd, "/bridge command must be registered");
      await cmd(args, ctx);
    },
    async startRunForLastPrompt(opts?: { goalRunId?: string }) {
      const last = sentUserMessages.at(-1)?.content;
      const prompt = typeof last === "string" ? last : "";
      if (opts?.goalRunId) {
        state.currentRunGoalId = opts.goalRunId;
        await emit("before_agent_start", {
          type: "before_agent_start",
          messageType: "custom",
          message: { customType: "goal-start", details: { goalRunId: opts.goalRunId } },
        });
      } else {
        await emit("before_agent_start", {
          type: "before_agent_start",
          messageType: "user",
          prompt,
        });
      }
      await emit("agent_start", { type: "agent_start" });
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
  await mkdir(agentDir, { recursive: true });
  await mkdir(workDir, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  await mkdir(tmpDir, { recursive: true });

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

  if (options?.autoStart !== undefined) {
    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ piKit: { bridge: { autoStart: options.autoStart } } }),
      "utf8",
    );
  }

  if (options?.extraSkills) {
    for (const [skillName, body] of Object.entries(options.extraSkills)) {
      const skillDir = path.join(agentDir, "skills", skillName);
      await mkdir(skillDir, { recursive: true });
      await writeFile(path.join(skillDir, "SKILL.md"), body, "utf8");
    }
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
      {
        name: "explicit autoStart false",
        settings: { piKit: { bridge: { autoStart: false } } },
        expected: { autoStart: false },
      },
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
      {
        name: "malformed JSON",
        settings: `{ "piKit": { "bridge": { "autoStart": "${SECRET}"`,
        error: /Invalid JSON in Pi config file settings\.json/,
      },
      {
        name: "non-object root",
        settings: [SECRET],
        error: /Pi config file settings\.json must contain a JSON object/,
      },
      {
        name: "non-object piKit",
        settings: { piKit: [SECRET] },
        error: /settings\.json: 'piKit' must be an object/,
      },
      {
        name: "non-object piKit.bridge",
        settings: { piKit: { bridge: SECRET } },
        error: /settings\.json: 'piKit\.bridge' must be an object/,
      },
      {
        name: "string autoStart",
        settings: { piKit: { bridge: { autoStart: SECRET } } },
        error: /piKit\.bridge\.autoStart.*expected a boolean/,
      },
      {
        name: "numeric autoStart",
        settings: { piKit: { bridge: { autoStart: 1 } } },
        error: /piKit\.bridge\.autoStart.*expected a boolean/,
      },
      {
        name: "null autoStart",
        settings: { piKit: { bridge: { autoStart: null } } },
        error: /piKit\.bridge\.autoStart.*expected a boolean/,
      },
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
    const workDir = await mkdtemp(path.join(os.tmpdir(), "pi-bridge-workspace-"));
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

      // Even invalid project-local .pi/settings.json must never affect global bridge config loading.
      await writeFile(path.join(workDir, ".pi", "settings.json"), "{ invalid json", "utf8");
      await withAgentDir({ piKit: { bridge: { autoStart: true } } }, async (env) => {
        assert.deepEqual(await loadBridgeConfig(env), { autoStart: true });
      });
    } finally {
      process.chdir(previousCwd);
      await rm(workDir, { recursive: true, force: true });
    }
  });
});

describe("Phase 6b: remote-bridge protocol, permissions, routing, and state machine (unit)", () => {
  it("enforces 0o700/0o600 permissions, restricts autoStart to tui, and handles /bridge commands", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-b6b-unit-perm-"));
    const socketDir = path.join(root, "sock");
    try {
      // Non-TUI modes must never autoStart even with autoStart=true.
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

      // TUI mode autoStarts with strict 0o700 dir and 0o600 socket permissions.
      const tui = createUnitBridgeHarness({ socketDir, cwd: root, autoStart: true, mode: "tui" });
      await tui.controller.onSessionStart(tui.ctx);
      const st = tui.controller.getState();
      assert.equal(st.listening, true);
      assert.ok(st.socketPath && existsSync(st.socketPath));
      assert.equal((await stat(socketDir)).mode & 0o777, 0o700);
      assert.equal((await stat(st.socketPath)).mode & 0o777, 0o600);
      assert.deepEqual(tui.statuses.at(-1), { key: BRIDGE_STATUS_KEY, text: "BRIDGE" });

      // Invalid name rejected when restarting; valid name exposed via info and status bar.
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

      await tui.controller.onSessionShutdown();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("filters dead sockets, resolves realpath symlinks, and reports ambiguous same-cwd or duplicate-name bridges", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-b6b-unit-route-"));
    const socketDir = path.join(root, "sock");
    const repoA = path.join(root, "repo-a");
    const repoASymlink = path.join(root, "repo-a-link");
    const repoB = path.join(root, "repo-b");
    await mkdir(socketDir, { recursive: true, mode: 0o700 });
    await mkdir(repoA, { recursive: true });
    await mkdir(repoB, { recursive: true });
    await symlink(repoA, repoASymlink);

    // Create a stale socket file (no listener) and a junk .sock file.
    const deadSock = path.join(socketDir, "b-dead0001.sock");
    await writeFile(deadSock, "not a socket", "utf8");

    const h1 = createUnitBridgeHarness({ socketDir, cwd: repoA, mode: "tui" });
    const h2 = createUnitBridgeHarness({ socketDir, cwd: repoA, mode: "tui" });
    const h3 = createUnitBridgeHarness({ socketDir, cwd: repoB, mode: "tui" });
    try {
      await h1.runBridgeCommand("on same-name");
      await h2.runBridgeCommand("on same-name");
      await h3.runBridgeCommand("on unique-b");

      const all = await listBridges({ socketDir });
      assert.equal(all.length, 3, "dead socket must be filtered out");

      // Unique cwd match (even via symlink) succeeds.
      const onlyA = await listBridges({ socketDir, cwd: repoASymlink });
      assert.equal(onlyA.length, 2);
      const resolvedB = await resolveBridgeTarget({ socketDir, cwd: repoB });
      assert.equal(resolvedB.bridgeId, h3.controller.getState().bridgeId);

      // Ambiguous same-cwd rejects with AMBIGUOUS_TARGET listing candidates.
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

      // Duplicate name rejects with AMBIGUOUS_TARGET; exact bridgeId routes unambiguously.
      await assert.rejects(
        () => resolveBridgeTarget({ socketDir, target: "same-name" }),
        (err: unknown) => err instanceof BridgeClientError && err.code === "AMBIGUOUS_TARGET",
      );
      const byId = await resolveBridgeTarget({
        socketDir,
        target: h1.controller.getState().bridgeId!,
      });
      assert.equal(byId.bridgeId, h1.controller.getState().bridgeId);

      // Missing cwd rejects with BRIDGE_NOT_FOUND instructing /bridge on.
      await assert.rejects(
        () => resolveBridgeTarget({ socketDir, cwd: path.join(root, "missing") }),
        (err: unknown) =>
          err instanceof BridgeClientError &&
          err.code === "BRIDGE_NOT_FOUND" &&
          err.message.includes("/bridge on"),
      );
    } finally {
      await h1.controller.onSessionShutdown();
      await h2.controller.onSessionShutdown();
      await h3.controller.onSessionShutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("validates pre-start rules, serializes concurrent starts, trims leading slash whitespace, and enforces 2 MiB limit", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-b6b-unit-start-"));
    const socketDir = path.join(root, "sock");
    const h = createUnitBridgeHarness({ socketDir, cwd: root, mode: "tui", startTimeoutMs: 500 });
    try {
      await h.runBridgeCommand("on gate");
      const sockPath = h.controller.getState().socketPath!;

      // Reject unsupported slash commands synchronously without invoking sendUserMessage.
      for (const badCmd of [
        "/plan status",
        "/plan on",
        "/bridge off",
        "/tasks",
        "/model",
        "/reload",
        "/goal",
        "/goal status",
        "/goal stop",
        "/skill:",
        "   /plan status",
      ]) {
        await assert.rejects(
          () => startBridgeTask({ task: badCmd, socketDir, cwd: root }),
          (err: unknown) => err instanceof BridgeClientError && err.code === "UNSUPPORTED_COMMAND",
          `expected UNSUPPORTED_COMMAND for ${JSON.stringify(badCmd)}`,
        );
      }
      assert.equal(h.sentUserMessages.length, 0);

      // Reject invalid /goal flags, empty task, and unsupported v1 start mode.
      await assert.rejects(
        () => startBridgeTask({ task: "/goal --max-turns 0 fix", socketDir, cwd: root }),
        (err: unknown) => err instanceof BridgeClientError && err.code === "INVALID_PARAMS",
      );
      await assert.rejects(
        () => startBridgeTask({ task: "   ", socketDir, cwd: root }),
        (err: unknown) => err instanceof BridgeClientError && err.code === "INVALID_PARAMS",
      );
      await assert.rejects(
        () =>
          sendBridgeRequest(
            sockPath,
            { type: "start", task: "hello", mode: "steer" } as unknown as { type: "start"; task: string },
          ),
        (err: unknown) => err instanceof BridgeClientError && err.code === "INVALID_PARAMS",
      );

      // Reject /goal when /plan mode is active.
      h.state.plan.active = true;
      await assert.rejects(
        () => startBridgeTask({ task: "  /goal implement X", socketDir, cwd: root }),
        (err: unknown) => err instanceof BridgeClientError && err.code === "PLAN_MODE_ACTIVE",
      );
      h.state.plan.active = false;

      // Reject when model is missing.
      h.setModel(undefined);
      await assert.rejects(
        () => startBridgeTask({ task: "hello", socketDir, cwd: root }),
        (err: unknown) => err instanceof BridgeClientError && err.code === "NO_MODEL",
      );
      h.setModel({ provider: "mock", id: "mock-model" });

      // Reject when manual /goal is active in waiting_bg even though ctx.isIdle() is true.
      h.state.goal.active = true;
      h.state.goal.phase = "waiting_bg";
      h.setIdle(true);
      await assert.rejects(
        () => startBridgeTask({ task: "hello", socketDir, cwd: root }),
        (err: unknown) => err instanceof BridgeClientError && err.code === "BUSY",
      );
      h.state.goal.active = false;
      h.state.goal.phase = "idle";

      // Concurrent start requests: strictly one succeeds, the other gets BUSY.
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
      const sentContent = h.sentUserMessages[0]!.content as string;
      assert.ok(sentContent.startsWith("/"), "leading whitespace must be trimmed for slash prompts");
      assert.deepEqual(h.sentUserMessages[0]!.options, { expandPromptTemplates: true });

      // Finish the started task cleanly.
      await h.startRunForLastPrompt();
      await h.emit("message_end", {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "done" }] },
      });
      h.controller.onAgentSettled({ aborted: false }, h.ctx);
      const res = (await waitBridgeTask({
        taskId: fulfilled[0]!.value.taskId,
        socketDir,
        cwd: root,
      })) as BridgeTaskResult;
      assert.equal(res.status, "completed");

      // Oversized (> 2 MiB) request must be rejected with REQUEST_TOO_LARGE without crashing bridge.
      const oversizeReply = await new Promise<string>((resolve, reject) => {
        const sock = net.createConnection(sockPath);
        let data = "";
        sock.on("data", (chunk: Buffer) => {
          data += chunk.toString("utf8");
        });
        sock.once("error", reject);
        sock.once("close", () => resolve(data));
        sock.once("connect", () => {
          sock.write("a".repeat(MAX_BRIDGE_REQUEST_BYTES + 16));
        });
      });
      const oversizeParsed = JSON.parse(oversizeReply.trim()) as {
        ok: boolean;
        error?: { code?: string };
      };
      assert.equal(oversizeParsed.ok, false);
      assert.equal(oversizeParsed.error?.code, "REQUEST_TOO_LARGE");

      // Bridge remains healthy after oversized client rejection.
      assert.equal((await listBridges({ socketDir })).length, 1);
    } finally {
      await h.controller.onSessionShutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("handles start timeout, decideWake=false settlement, long-poll timeout, disconnect isolation, cache cap 20, and byte caps", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-b6b-unit-life-"));
    const socketDir = path.join(root, "sock");
    const h = createUnitBridgeHarness({ socketDir, cwd: root, mode: "tui", startTimeoutMs: 80 });
    try {
      await h.runBridgeCommand("on life");

      // 1) startTimeoutMs failure when agent_start never arrives.
      const stalled = await startBridgeTask({ task: "never starts", socketDir, cwd: root });
      const stalledRes = (await waitBridgeTask({
        taskId: stalled.taskId,
        socketDir,
        cwd: root,
      })) as BridgeTaskResult;
      assert.equal(stalledRes.status, "failed");
      assert.match(stalledRes.error ?? "", /within timeout/i);

      // 2) Long-poll timeout, client abort disconnect without killing task, and decideWake(false) settlement.
      const started = await startBridgeTask({ task: "bg no-wake", socketDir, cwd: root });
      h.setIdle(false);
      await h.startRunForLastPrompt();
      await h.emit("tool_execution_start", { toolCallId: "tc-1", toolName: "bash", args: {} });
      h.state.bgTasks.set("bg-nowake-1", {
        id: "bg-nowake-1",
        command: "sleep 1",
        status: "running",
        branchEpoch: h.state.branchEpoch,
        bridgeTaskId: started.taskId,
        logPath: "",
      });
      h.controller.onBgTaskPublished({
        id: "bg-nowake-1",
        command: "sleep 1",
        cwd: root,
        pid: 999999,
        status: "running",
        backgrounded: true,
        branchEpoch: h.state.branchEpoch,
        bridgeTaskId: started.taskId,
        logPath: "",
        exitCode: null,
        signalCode: null,
        startedAt: Date.now(),
        timeoutSeconds: 60,
      });
      await h.emit("tool_execution_end", { toolCallId: "tc-1", toolName: "bash", result: {}, isError: false });
      const bigCjk = "中文摘要测试".repeat(2000);
      await h.emit("message_end", {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: bigCjk }],
          usage: { input: 10, output: 20, cacheRead: 3, cacheWrite: 4, totalTokens: 37, cost: { total: 0.01 } },
        },
      });
      h.setIdle(true);
      h.controller.onAgentSettled({ aborted: false }, h.ctx);

      // Long-poll expires with running snapshot.
      const runningSnap = await waitBridgeTask({
        taskId: started.taskId,
        socketDir,
        cwd: root,
        timeoutMs: 60,
      });
      assert.equal(runningSnap.status, "running");
      if (runningSnap.status === "running") {
        assert.equal(runningSnap.turns, 1);
        assert.equal(runningSnap.toolCalls, 1);
        assert.equal(runningSnap.lastTool, "bash");
      }

      // Disconnecting a waiter via AbortSignal must NOT affect the running task.
      const ac = new AbortController();
      const abortedWait = waitBridgeTask({
        taskId: started.taskId,
        socketDir,
        cwd: root,
        signal: ac.signal,
      });
      setTimeout(() => ac.abort(), 30);
      await assert.rejects(
        () => abortedWait,
        (err: unknown) => err instanceof BridgeClientError && err.code === "ABORTED",
      );
      assert.equal(h.controller.getState().activeTaskId, started.taskId);

      // Complete bg task with triggerTurn=false -> must settle immediately instead of hanging.
      h.state.bgTasks.get("bg-nowake-1")!.status = "completed";
      h.controller.onBgTaskComplete(
        {
          task: {
            id: "bg-nowake-1",
            command: "sleep 1",
            cwd: root,
            pid: 999999,
            status: "completed",
            backgrounded: true,
            branchEpoch: h.state.branchEpoch,
            bridgeTaskId: started.taskId,
            logPath: "",
            exitCode: 0,
            signalCode: null,
            startedAt: Date.now() - 100,
            timeoutSeconds: 60,
          },
          tailPreview: {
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
          },
        },
        false,
      );

      // Wait called AFTER completion hits cache seamlessly without losing result.
      const doneRes = (await waitBridgeTask({
        taskId: started.taskId,
        socketDir,
        cwd: root,
      })) as BridgeTaskResult;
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
        await h.emit("message_end", {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: `reply-${i}` }],
            ...(i === 21 ? { stopReason: "error", errorMessage: "E".repeat(4000) } : {}),
          },
        });
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        // Wait for settlement to populate cache in order.
        await waitBridgeTask({ taskId: s.taskId, socketDir, cwd: root });
      }
      await assert.rejects(
        () => waitBridgeTask({ taskId: ids[0]!, socketDir, cwd: root }),
        (err: unknown) => err instanceof BridgeClientError && err.code === "NOT_FOUND",
      );
      await assert.rejects(
        () => waitBridgeTask({ taskId: ids[1]!, socketDir, cwd: root }),
        (err: unknown) => err instanceof BridgeClientError && err.code === "NOT_FOUND",
      );
      const last = (await waitBridgeTask({
        taskId: ids[21]!,
        socketDir,
        cwd: root,
      })) as BridgeTaskResult;
      assert.equal(last.status, "failed");
      assert.ok(last.error && Buffer.byteLength(last.error, "utf8") <= ERROR_TEXT_MAX_BYTES);
    } finally {
      await h.controller.onSessionShutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("holds settlement until killTask finishes during /goal waiting_bg cancel and makes duplicate cancel idempotent", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-b6b-unit-cancel-"));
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

      h.state.bgTasks.set("bg-race-1", {
        id: "bg-race-1",
        command: "sleep 60",
        status: "running",
        branchEpoch: h.state.branchEpoch,
        goalRunId: "goal-race-1",
        bridgeTaskId: started.taskId,
        logPath: "",
      });
      h.controller.onBgTaskPublished({
        id: "bg-race-1",
        command: "sleep 60",
        cwd: root,
        pid: 888888,
        status: "running",
        backgrounded: true,
        branchEpoch: h.state.branchEpoch,
        goalRunId: "goal-race-1",
        bridgeTaskId: started.taskId,
        logPath: "",
        exitCode: null,
        signalCode: null,
        startedAt: Date.now(),
        timeoutSeconds: 60,
      });

      // Goal transitions to waiting_bg and settles idle.
      h.state.goal.phase = "waiting_bg";
      h.setIdle(true);
      h.controller.onAgentSettled({ aborted: false }, h.ctx);

      let waitResolvedBeforeKillDone = false;
      const waitPromise = waitBridgeTask({
        taskId: started.taskId,
        socketDir,
        cwd: root,
      }).then((res) => {
        if (!killCompleted) waitResolvedBeforeKillDone = true;
        return res;
      });

      const cancel1Promise = cancelBridgeTask({ taskId: started.taskId, socketDir, cwd: root });
      // Send duplicate cancel mid-cleanup -> must idempotently return cancelling without re-invoking killTask.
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

      // Verify /bridge off notifies waiters with BRIDGE_CLOSED without calling ctx.abort().
      const s2 = await startBridgeTask({ task: "still running", socketDir, cwd: root });
      h.setIdle(false);
      await h.startRunForLastPrompt();
      const offWaitAssertion = assert.rejects(
        waitBridgeTask({ taskId: s2.taskId, socketDir, cwd: root }),
        (err: unknown) => err instanceof BridgeClientError && err.code === "BRIDGE_CLOSED",
      );
      await new Promise((r) => setTimeout(r, 35));
      await h.runBridgeCommand("off");
      await offWaitAssertion;
      assert.equal(h.getAbortCalls(), 0, "/bridge off must not abort live LLM run");
    } finally {
      await h.controller.onSessionShutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cleans up starting /goal on pre-agent_start cancel or startTimeout, keeps non-goal tasks isolated, and notifies independent bridgeConfigError", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-b6b-unit-prestart-"));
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

      // 1) /goal cancelled before agent_start must stop state.goal so next start is not wedged BUSY.
      const gCancel = await startBridgeTask({ task: "/goal\nCancel before agent_start", socketDir, cwd: root });
      assert.equal(h.sentUserMessages.at(-1)?.content, "/goal Cancel before agent_start");
      assert.equal(h.state.goal.active, true);
      const cancelRes = await cancelBridgeTask({ taskId: gCancel.taskId, socketDir, cwd: root });
      assert.equal(cancelRes.status, "cancelled");
      assert.equal(h.state.goal.active, false, "pre-agent_start cancel must clear state.goal.active");
      const cancelledWait = (await waitBridgeTask({
        taskId: gCancel.taskId,
        socketDir,
        cwd: root,
      })) as BridgeTaskResult;
      assert.equal(cancelledWait.status, "cancelled");

      // 2) /goal hitting startTimeoutMs must stop state.goal and allow subsequent start immediately.
      const gTimeout = await startBridgeTask({ task: "/goal\tTimeout before agent_start", socketDir, cwd: root });
      assert.equal(h.sentUserMessages.at(-1)?.content, "/goal Timeout before agent_start");
      assert.equal(h.state.goal.active, true);
      const timeoutRes = (await waitBridgeTask({
        taskId: gTimeout.taskId,
        socketDir,
        cwd: root,
      })) as BridgeTaskResult;
      assert.equal(timeoutRes.status, "failed");
      assert.match(timeoutRes.error ?? "", /within timeout/i);
      assert.equal(h.state.goal.active, false, "startTimeout must clear starting state.goal.active");

      // 3) Next normal task starts immediately (not BUSY) and does NOT bind an unrelated manual goalRunId.
      // First emit streaming human steer & followUp inputs with the exact same text to confirm they
      // do not leak into pendingExternalInputs and steal ownership from the subsequent bridge task.
      h.setIdle(false);
      await h.emit("input", {
        type: "input",
        text: "run tests",
        source: "interactive",
        streamingBehavior: "steer",
      });
      await h.emit("input", {
        type: "input",
        text: "run tests",
        source: "rpc",
        streamingBehavior: "followUp",
      });
      h.setIdle(true);

      const afterSteer = await startBridgeTask({ task: "run tests", socketDir, cwd: root });
      await h.startRunForLastPrompt();
      await h.emit("message_end", {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "AFTER_STEER_OK" }] },
      });
      h.controller.onAgentSettled({ aborted: false }, h.ctx);
      const afterSteerRes = (await waitBridgeTask({
        taskId: afterSteer.taskId,
        socketDir,
        cwd: root,
      })) as BridgeTaskResult;
      assert.equal(afterSteerRes.status, "completed");
      assert.equal(afterSteerRes.finalSummary, "AFTER_STEER_OK");

      const normal = await startBridgeTask({ task: "  /skill:demo\nbody line", socketDir, cwd: root });
      assert.equal(h.sentUserMessages.at(-1)?.content, "/skill:demo body line");
      h.state.goal.active = true;
      h.state.goal.goalRunId = "manual-goal-99";
      h.state.goal.status = "active";
      await h.startRunForLastPrompt();
      await h.emit("message_end", {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "NORMAL_DONE" }] },
      });
      h.controller.onAgentSettled({ aborted: false }, h.ctx);
      const normalRes = (await waitBridgeTask({
        taskId: normal.taskId,
        socketDir,
        cwd: root,
      })) as BridgeTaskResult;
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
            registerCommand(name: string) {
              commands.add(name);
            },
            registerMessageRenderer() {},
            registerToolRenderer() {},
            on(ev: string, fn: (...a: any[]) => any) {
              const list = handlers.get(ev) ?? [];
              list.push(fn);
              handlers.set(ev, list);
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
            ui: {
              setStatus() {},
              setWidget() {},
              notify(msg: string, level: string) {
                notices.push({ msg, level });
              },
            },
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
      await rm(root, { recursive: true, force: true });
    }
  });

  it("aborts streaming run before awaiting killTask and drains mid-cleanup newly published bg tasks", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-b6b-unit-stream-cancel-"));
    const socketDir = path.join(root, "sock");
    const order: string[] = [];
    let activeTaskId = "";

    const h = createUnitBridgeHarness({
      socketDir,
      cwd: root,
      mode: "tui",
      killTask: async (bgId) => {
        order.push(`kill-start:${bgId}`);
        // Simulate an in-flight bg-2 publish racing while bg-1 is being killed.
        if (bgId === "bg-stream-1") {
          await new Promise((r) => setTimeout(r, 40));
          h.state.bgTasks.set("bg-stream-2", {
            id: "bg-stream-2",
            command: "sleep 60",
            status: "running",
            branchEpoch: h.state.branchEpoch,
            bridgeTaskId: activeTaskId,
            logPath: "",
          });
          h.controller.onBgTaskPublished({
            id: "bg-stream-2",
            command: "sleep 60",
            cwd: root,
            pid: 777778,
            status: "running",
            backgrounded: true,
            branchEpoch: h.state.branchEpoch,
            bridgeTaskId: activeTaskId,
            logPath: "",
            exitCode: null,
            signalCode: null,
            startedAt: Date.now(),
            timeoutSeconds: 60,
          });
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
      h.state.bgTasks.set("bg-stream-1", {
        id: "bg-stream-1",
        command: "sleep 60",
        status: "running",
        branchEpoch: h.state.branchEpoch,
        bridgeTaskId: started.taskId,
        logPath: "",
      });
      h.controller.onBgTaskPublished({
        id: "bg-stream-1",
        command: "sleep 60",
        cwd: root,
        pid: 777777,
        status: "running",
        backgrounded: true,
        branchEpoch: h.state.branchEpoch,
        bridgeTaskId: started.taskId,
        logPath: "",
        exitCode: null,
        signalCode: null,
        startedAt: Date.now(),
        timeoutSeconds: 60,
      });

      const waitPromise = waitBridgeTask({ taskId: started.taskId, socketDir, cwd: root });
      const cancelRes = await cancelBridgeTask({ taskId: started.taskId, socketDir, cwd: root });
      assert.equal(cancelRes.status, "cancelling");
      assert.equal(order[0], "abort", "ctx.abort() must fire BEFORE awaiting killTask");
      assert.deepEqual(h.killedBgIds, ["bg-stream-1", "bg-stream-2"]);
      assert.equal(h.state.bgTasks.get("bg-stream-1")?.status, "cancelled");
      assert.equal(h.state.bgTasks.get("bg-stream-2")?.status, "cancelled");

      // Now Pi finishes aborting and emits agent_settled -> settles cleanly as cancelled.
      h.setIdle(true);
      h.controller.onAgentSettled({ aborted: true }, h.ctx);
      const waitRes = (await waitPromise) as BridgeTaskResult;
      assert.equal(waitRes.status, "cancelled");
    } finally {
      await h.controller.onSessionShutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("P2-2: reports CANCEL_FAILED without settling cancelled when killTask fails (idle & streaming) and allows retry", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-b6b-unit-killfail-"));
    const socketDir = path.join(root, "sock");
    let failMode: "throw" | "not_ok" | "ok_still_running" | "ok" = "throw";

    const h = createUnitBridgeHarness({
      socketDir,
      cwd: root,
      mode: "tui",
      killTask: async (bgId) => {
        if (failMode === "throw") {
          throw new Error("EPERM killing process group");
        }
        if (failMode === "not_ok") {
          return { ok: false, alreadyFinished: false };
        }
        if (failMode === "ok_still_running") {
          // Simulate killTask returning ok=true without transitioning bg task out of running.
          return { ok: true, alreadyFinished: false };
        }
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
      h.state.bgTasks.set("bg-stubborn", {
        id: "bg-stubborn",
        command: "sleep 60",
        status: "running",
        branchEpoch: h.state.branchEpoch,
        bridgeTaskId: started.taskId,
        logPath: "",
      });
      h.controller.onBgTaskPublished({
        id: "bg-stubborn",
        command: "sleep 60",
        cwd: root,
        pid: 666666,
        status: "running",
        backgrounded: true,
        branchEpoch: h.state.branchEpoch,
        bridgeTaskId: started.taskId,
        logPath: "",
        exitCode: null,
        signalCode: null,
        startedAt: Date.now(),
        timeoutSeconds: 60,
      });
      h.setIdle(true);
      h.controller.onAgentSettled({ aborted: false }, h.ctx);

      // 1) Injected throw -> CANCEL_FAILED, bg remains running, wait must NOT falsely resolve cancelled.
      await assert.rejects(
        () => cancelBridgeTask({ taskId: started.taskId, socketDir, cwd: root }),
        (err: unknown) =>
          err instanceof BridgeClientError &&
          err.code === "CANCEL_FAILED" &&
          err.message.includes("EPERM killing process group"),
      );
      assert.equal(h.state.bgTasks.get("bg-stubborn")?.status, "running");
      const stillRunning1 = await waitBridgeTask({
        taskId: started.taskId,
        socketDir,
        cwd: root,
        timeoutMs: 40,
      });
      assert.equal(stillRunning1.status, "running");

      // 2) Injected ok=false and ok=true-but-still-running -> CANCEL_FAILED, still running.
      failMode = "not_ok";
      await assert.rejects(
        () => cancelBridgeTask({ taskId: started.taskId, socketDir, cwd: root }),
        (err: unknown) => err instanceof BridgeClientError && err.code === "CANCEL_FAILED",
      );
      failMode = "ok_still_running";
      await assert.rejects(
        () => cancelBridgeTask({ taskId: started.taskId, socketDir, cwd: root }),
        (err: unknown) =>
          err instanceof BridgeClientError &&
          err.code === "CANCEL_FAILED" &&
          err.message.includes("still running"),
      );
      assert.equal(h.state.bgTasks.get("bg-stubborn")?.status, "running");

      // 3) Once fault clears, retry cancel succeeds cleanly and settles cancelled.
      failMode = "ok";
      const okCancel = await cancelBridgeTask({ taskId: started.taskId, socketDir, cwd: root });
      assert.equal(okCancel.status, "cancelled");
      assert.equal(h.state.bgTasks.get("bg-stubborn")?.status, "cancelled");
      const finalWait = (await waitBridgeTask({
        taskId: started.taskId,
        socketDir,
        cwd: root,
      })) as BridgeTaskResult;
      assert.equal(finalWait.status, "cancelled");

      // 4) Streaming cancel with killTask failure: agent_settled(aborted) while bg is still running
      // must keep activeTask alive so retry cancel succeeds instead of orphaning the bg task.
      failMode = "throw";
      const s2 = await startBridgeTask({ task: "streaming stubborn bg", socketDir, cwd: root });
      h.setIdle(false);
      await h.startRunForLastPrompt();
      h.state.bgTasks.set("bg-stream-stubborn", {
        id: "bg-stream-stubborn",
        command: "sleep 60",
        status: "running",
        branchEpoch: h.state.branchEpoch,
        bridgeTaskId: s2.taskId,
        logPath: "",
      });
      h.controller.onBgTaskPublished({
        id: "bg-stream-stubborn",
        command: "sleep 60",
        cwd: root,
        pid: 666667,
        status: "running",
        backgrounded: true,
        branchEpoch: h.state.branchEpoch,
        bridgeTaskId: s2.taskId,
        logPath: "",
        exitCode: null,
        signalCode: null,
        startedAt: Date.now(),
        timeoutSeconds: 60,
      });

      await assert.rejects(
        () => cancelBridgeTask({ taskId: s2.taskId, socketDir, cwd: root }),
        (err: unknown) => err instanceof BridgeClientError && err.code === "CANCEL_FAILED",
      );
      // Pi finishes aborting the LLM turn while bg-stream-stubborn is still running.
      h.setIdle(true);
      h.controller.onAgentSettled({ aborted: true }, h.ctx);
      assert.equal(h.controller.getState().activeTaskId, s2.taskId, "activeTask must stay alive while bg is running");

      failMode = "ok";
      const retryCancel = await cancelBridgeTask({ taskId: s2.taskId, socketDir, cwd: root });
      assert.equal(retryCancel.status, "cancelled");
      const retryWait = (await waitBridgeTask({ taskId: s2.taskId, socketDir, cwd: root })) as BridgeTaskResult;
      assert.equal(retryWait.status, "cancelled");
    } finally {
      await h.controller.onSessionShutdown();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("P2-1: clears TUI waiting banner and cumulative timer on idle normal bg cancel, but preserves it when other normal bg tasks remain", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-b6b-unit-tui-cancel-"));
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
    const themeStub = { fg: (_tone: string, text: string) => text };
    const tuiStub = { requestRender() {} };
    let idle = true;
    let lastUserPrompt = "";

    const fakePi = {
      registerTool(def: any) {
        tools.set(def.name, def);
      },
      registerCommand(name: string, def: any) {
        commands.set(name, def);
      },
      registerMessageRenderer() {},
      registerToolRenderer() {},
      on(ev: string, fn: (...a: any[]) => any) {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      appendEntry() {},
      sendMessage() {},
      sendUserMessage(content: unknown) {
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
          if (content === undefined) {
            mounted.delete(key);
          } else {
            mounted.set(key, typeof content === "function" ? content(tuiStub, themeStub) : content);
          }
        },
        notify() {},
      },
      isIdle: () => idle,
      hasPendingMessages: () => false,
      abort() {},
    } as unknown as ExtensionContext;

    const runHandlers = async (name: string, event: Record<string, unknown>) => {
      for (const fn of handlers.get(name) ?? []) {
        await fn(event, fakeCtx);
      }
    };

    try {
      await extensionDefault(fakePi);
      await runHandlers("session_start", {});
      await commands.get("bridge").handler("on tui-cancel", fakeCtx);

      // Start normal task via bridge and spawn a real background bash task through registered bash tool.
      const started = await startBridgeTask({ task: "spawn bg sleep", socketDir, cwd: root });
      idle = false;
      await runHandlers("before_agent_start", { messageType: "user", prompt: lastUserPrompt });
      await runHandlers("agent_start", { type: "agent_start" });
      await tools.get("bash").execute("tc-bg-1", { command: "sleep 30", background: true }, undefined, undefined, fakeCtx);
      idle = true;
      await runHandlers("agent_settled", { aborted: false });

      const waitingLine = stripVTControlCharacters(mounted.get(DONE_WIDGET_KEY)?.render(80)[0] ?? "");
      assert.match(waitingLine, /^• waiting \d{2}:\d{2}/, `expected waiting banner, got: ${waitingLine}`);

      // Cancel normal bridge task while idle -> waiting banner must clear & cumulative timer reset.
      const realDateNow = Date.now;
      let fakeNow = realDateNow();
      Date.now = () => fakeNow;
      try {
        const c1 = await cancelBridgeTask({ taskId: started.taskId, socketDir, cwd: root });
        assert.equal(c1.status, "cancelled");
        assert.deepEqual(
          mounted.get(DONE_WIDGET_KEY)?.render(80) ?? [],
          [],
          "waiting banner must clear after idle cancel",
        );

        // Advance clock by 3 minutes and run an instant new task -> must show 0s, NOT 3m!
        fakeNow += 3 * 60 * 1000;
        idle = false;
        await runHandlers("before_agent_start", { messageType: "user", prompt: "fresh quick task" });
        await runHandlers("agent_start", { type: "agent_start" });
        idle = true;
        await runHandlers("agent_settled", { aborted: false });
        const freshDone = stripVTControlCharacters(mounted.get(DONE_WIDGET_KEY)?.render(80)[0] ?? "");
        assert.match(freshDone, /^✓ done \d{2}:\d{2} · 0s$/, `timer must reset after cancel, got: ${freshDone}`);
      } finally {
        Date.now = realDateNow;
      }

      // Now verify when ANOTHER normal bg task (started outside bridge) is still running,
      // cancelling a bridge task preserves the waiting banner.
      idle = false;
      await runHandlers("before_agent_start", { messageType: "user", prompt: "manual user task" });
      await runHandlers("agent_start", { type: "agent_start" });
      await tools.get("bash").execute("tc-bg-other", { command: "sleep 30", background: true }, undefined, undefined, fakeCtx);
      idle = true;
      await runHandlers("agent_settled", { aborted: false });
      assert.match(
        stripVTControlCharacters(mounted.get(DONE_WIDGET_KEY)?.render(80)[0] ?? ""),
        /^• waiting \d{2}:\d{2}/,
      );

      const started2 = await startBridgeTask({ task: "spawn second bg", socketDir, cwd: root });
      idle = false;
      await runHandlers("before_agent_start", { messageType: "user", prompt: lastUserPrompt });
      await runHandlers("agent_start", { type: "agent_start" });
      await tools.get("bash").execute("tc-bg-2", { command: "sleep 30", background: true }, undefined, undefined, fakeCtx);
      idle = true;
      await runHandlers("agent_settled", { aborted: false });

      const c2 = await cancelBridgeTask({ taskId: started2.taskId, socketDir, cwd: root });
      assert.equal(c2.status, "cancelled");
      assert.match(
        stripVTControlCharacters(mounted.get(DONE_WIDGET_KEY)?.render(80)[0] ?? ""),
        /^• waiting \d{2}:\d{2}/,
        "waiting banner must remain while unrelated normal bg task is still running",
      );
    } finally {
      await runHandlers("session_shutdown", {});
      if (prevTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmp;
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgent;
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Phase 6b: real Pi RPC E2E (remote-bridge + bridge/client)", () => {
  it("guards autoStart in RPC, preserves static prompt & tools[], expands leading-space /skill:, and reports git changedFiles", async () => {
    const server = await startMockOpenAiServer();
    const setup = await setupRpcBridgeEnv(server.baseUrl, {
      autoStart: true,
      initGit: true,
      extraSkills: {
        "bridge-probe": [
          "---",
          "name: bridge-probe",
          "description: Probe skill for phase 6b",
          "---",
          "",
          "SENTINEL_SKILL_BODY_6B_7744",
        ].join("\n"),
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
        { cwd: setup.workDir, env: setup.env, closeMode: "eof" },
      );

      // 1) autoStart=true must NOT auto-open a socket in RPC mode.
      await client.promptAndSettle("Baseline before bridge");
      assert.equal((await listBridges({ socketDir: setup.socketDir })).length, 0);
      const baselineReq = server.requests[0]!;
      assert.ok(baselineReq.systemText.length > 0);
      assert.ok(baselineReq.toolsJson.length > 0);

      // 2) Explicit /bridge on works in RPC mode with 0o700/0o600 permissions.
      const onRes = await client.sendCommand("/bridge on alpha");
      assert.equal(onRes.response.success, true);
      const bridges = await listBridges({ socketDir: setup.socketDir });
      assert.equal(bridges.length, 1);
      assert.equal(bridges[0]!.name, "alpha");
      assert.equal((await stat(setup.socketDir)).mode & 0o777, 0o700);
      assert.equal((await stat(bridges[0]!.socketPath)).mode & 0o777, 0o600);

      // Modify tracked file & add untracked file in git workspace to test changedFiles.
      await writeFile(path.join(setup.workDir, "tracked.txt"), "initial\nmodified\n", "utf8");
      await writeFile(path.join(setup.workDir, "untracked.txt"), "new\n", "utf8");

      // 3) Leading-whitespace and newline-separated /skill: must be normalized so Pi expands it cleanly.
      const started = await startBridgeTask({
        task: "   /skill:bridge-probe\nEXTRA_6B_ARG",
        socketDir: setup.socketDir,
        cwd: setup.workDir,
      });
      const result = (await waitBridgeTask({
        taskId: started.taskId,
        target: started.bridgeId,
        socketDir: setup.socketDir,
      })) as BridgeTaskResult;

      assert.equal(result.status, "completed");
      assert.equal(sawExpandedSkill, true, "Mock model must receive expanded skill body");
      assert.equal(result.finalSummary, "SKILL_EXPANDED_6B_OK");
      assert.ok(result.turns >= 1);
      assert.ok(result.usage.totalTokens > 0);
      assert.ok(result.changedFiles?.includes("tracked.txt"), result.changedFiles);
      assert.ok(result.changedFiles?.includes("untracked.txt"), result.changedFiles);

      // 4) Static system prompt prefix and ordered tools[] remain byte-identical across /bridge on and task runs.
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
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "bg-idle-1",
                  name: "bash",
                  arguments: {
                    command: "sleep 0.45; echo BRIDGE_IDLE_WAKE_771",
                    background: true,
                  },
                },
              ],
            };
          }
          if (step === 2) {
            return { type: "text", text: "Waiting for background command." };
          }
          assert.ok(allUser.includes("BRIDGE_IDLE_WAKE_771"), "Must receive [bg-task-done] wakeup");
          return { type: "text", text: "IDLE_WAKE_COMPLETE_771" };
        }

        if (mode === "in-run-followup") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "fu-bg-1",
                  name: "bash",
                  arguments: {
                    command: "sleep 0.25; echo BRIDGE_FU_DONE_882",
                    background: true,
                  },
                },
              ],
            };
          }
          if (step === 2) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "fu-fg-1",
                  name: "bash",
                  arguments: {
                    command: "sleep 0.9; echo BRIDGE_FG_DONE_882",
                    yieldSeconds: 5,
                  },
                },
              ],
            };
          }
          if (step === 3) {
            return { type: "text", text: "Foreground done." };
          }
          assert.ok(allUser.includes("BRIDGE_FU_DONE_882"), "Must consume followUp bg-task-done");
          return { type: "text", text: "IN_RUN_FOLLOWUP_COMPLETE_882" };
        }

        if (mode === "cancel-bg") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "cancel-bg-1",
                  name: "bash",
                  arguments: {
                    command: `echo $$ > ${JSON.stringify(pidFile)}; exec sleep 60`,
                    background: true,
                  },
                },
              ],
            };
          }
          return { type: "text", text: "Long sleep started in background." };
        }

        if (mode === "cancel-streaming") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "cancel-stream-bg",
                  name: "bash",
                  arguments: {
                    command: `echo $$ > ${JSON.stringify(streamPidFile)}; exec sleep 60`,
                    background: true,
                  },
                },
              ],
            };
          }
          // Hold the second provider response open so Pi stays actively streaming (!isIdle) while cancel arrives.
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
        { cwd: setup.workDir, env: setup.env, closeMode: "eof" },
      );

      await client.sendCommand("/bridge on bg-worker");

      // Part A: Idle wake — first agent_settled must NOT finish bridge task early.
      mode = "idle-wake";
      step = 0;
      const firstSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const idleStart = await startBridgeTask({
        task: "Run background job and summarize",
        socketDir: setup.socketDir,
        cwd: setup.workDir,
      });
      await firstSettled;

      const stillRunning = await waitBridgeTask({
        taskId: idleStart.taskId,
        target: idleStart.bridgeId,
        socketDir: setup.socketDir,
        timeoutMs: 80,
      });
      assert.equal(stillRunning.status, "running", "first agent_settled must keep bridge task running");

      const idleFinal = (await waitBridgeTask({
        taskId: idleStart.taskId,
        target: idleStart.bridgeId,
        socketDir: setup.socketDir,
      })) as BridgeTaskResult;
      assert.equal(idleFinal.status, "completed");
      assert.equal(idleFinal.finalSummary, "IDLE_WAKE_COMPLETE_771");
      assert.ok(idleFinal.toolCalls >= 1);

      // Part B: In-run followUp — bg finishes while foreground bash runs (only 1 agent_start!).
      mode = "in-run-followup";
      step = 0;
      const evBeforeFu = client.events.length;
      const fuStart = await startBridgeTask({
        task: "Run bg plus foreground",
        socketDir: setup.socketDir,
        cwd: setup.workDir,
      });
      const fuFinal = (await waitBridgeTask({
        taskId: fuStart.taskId,
        target: fuStart.bridgeId,
        socketDir: setup.socketDir,
        timeoutMs: 12_000,
      })) as BridgeTaskResult;
      assert.equal(fuFinal.status, "completed");
      assert.equal(fuFinal.finalSummary, "IN_RUN_FOLLOWUP_COMPLETE_882");
      const fuAgentStarts = client.events
        .slice(evBeforeFu)
        .filter((ev) => ev.type === "agent_start").length;
      assert.equal(fuAgentStarts, 1, "bg-task-done followUp consumed within single run");

      // Part C: cancel during normal bg bash wait must kill OS bg process before wait resolves.
      mode = "cancel-bg";
      step = 0;
      const bgSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const cancelStart = await startBridgeTask({
        task: "Start 60s sleep in background",
        socketDir: setup.socketDir,
        cwd: setup.workDir,
      });
      await bgSettled;
      await waitForCondition(() => existsSync(pidFile));
      const bgPid = Number.parseInt((await readFile(pidFile, "utf8")).trim(), 10);
      assert.ok(Number.isInteger(bgPid) && bgPid > 0);
      assert.equal(isPidAlive(bgPid), true);

      const waitCancel = waitBridgeTask({
        taskId: cancelStart.taskId,
        target: cancelStart.bridgeId,
        socketDir: setup.socketDir,
      });
      const cancelRes = await cancelBridgeTask({
        taskId: cancelStart.taskId,
        target: cancelStart.bridgeId,
        socketDir: setup.socketDir,
      });
      const waitRes = (await waitCancel) as BridgeTaskResult;
      assert.equal(cancelRes.status, "cancelled");
      assert.equal(waitRes.status, "cancelled");
      assert.equal(isPidAlive(bgPid), false, "bg OS process must already be dead when wait resolves");

      // Part D: cancel while actively streaming (!ctx.isIdle()) with a running bg process.
      mode = "cancel-streaming";
      step = 0;
      streamRequestReached = false;
      const streamStart = await startBridgeTask({
        task: "Start bg and stream",
        socketDir: setup.socketDir,
        cwd: setup.workDir,
      });
      await waitForCondition(() => streamRequestReached && existsSync(streamPidFile));
      const streamPid = Number.parseInt((await readFile(streamPidFile, "utf8")).trim(), 10);
      assert.equal(isPidAlive(streamPid), true);

      const streamWait = waitBridgeTask({
        taskId: streamStart.taskId,
        target: streamStart.bridgeId,
        socketDir: setup.socketDir,
      });
      const streamCancel = await cancelBridgeTask({
        taskId: streamStart.taskId,
        target: streamStart.bridgeId,
        socketDir: setup.socketDir,
      });
      assert.ok(streamCancel.status === "cancelling" || streamCancel.status === "cancelled");
      const streamWaitRes = (await streamWait) as BridgeTaskResult;
      assert.equal(streamWaitRes.status, "cancelled");
      assert.equal(
        isPidAlive(streamPid),
        false,
        "streaming cancel must terminate owned bg OS process before wait resolves",
      );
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
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "gb-1",
                  name: "bash",
                  arguments: { command: "sleep 0.35; echo GOAL_BG_OK_901", background: true },
                },
              ],
            };
          }
          if (step === 2) {
            return { type: "text", text: "Goal turn 1 waiting on bg." };
          }
          if (step === 3) {
            assert.ok(allUser.includes("GOAL_BG_OK_901"));
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "gc-1",
                  name: "goal_complete",
                  arguments: { summary: "Done", evidence: "GOAL_BG_OK_901 observed" },
                },
              ],
            };
          }
          return { type: "text", text: "GOAL_COMPLETED_901" };
        }

        if (mode === "goal-stop-waiting") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "gs-1",
                  name: "bash",
                  arguments: { command: "sleep 30", background: true },
                },
              ],
            };
          }
          return { type: "text", text: "Waiting on bg before /goal stop." };
        }

        if (mode === "goal-cancel-waiting") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "gcan-1",
                  name: "bash",
                  arguments: {
                    command: `echo $$ > ${JSON.stringify(goalCancelPidFile)}; exec sleep 60`,
                    background: true,
                  },
                },
              ],
            };
          }
          return { type: "text", text: "Waiting on bg before client cancel." };
        }

        if (mode === "manual-goal-busy") {
          step += 1;
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "mg-1",
                  name: "bash",
                  arguments: { command: "sleep 30", background: true },
                },
              ],
            };
          }
          return { type: "text", text: "Manual goal waiting in bg." };
        }

        if (mode === "goal-exhausted") {
          return { type: "text", text: "Still working, not calling goal_complete." };
        }

        if (mode === "http-error") {
          return { type: "http_error", status: 400, body: JSON.stringify({ error: "mock 400" }) };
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
        { cwd: setup.workDir, env: setup.env, closeMode: "eof" },
      );

      await client.sendCommand("/bridge on goal-worker");

      // A) Leading-whitespace and newline-separated /goal with background bash -> waiting_bg -> wake -> goal_complete -> completed.
      mode = "goal-bg-complete";
      step = 0;
      const g1 = await startBridgeTask({
        task: "  /goal\nComplete bg experiment --max-turns 3",
        socketDir: setup.socketDir,
        cwd: setup.workDir,
      });
      const g1Res = (await waitBridgeTask({
        taskId: g1.taskId,
        target: g1.bridgeId,
        socketDir: setup.socketDir,
      })) as BridgeTaskResult;
      assert.equal(g1Res.status, "completed");
      assert.equal(g1Res.finalSummary, "GOAL_COMPLETED_901");

      // B) /goal in waiting_bg -> user runs /goal stop -> waiting client immediately receives cancelled.
      mode = "goal-stop-waiting";
      step = 0;
      const g2Settled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const g2 = await startBridgeTask({
        task: "/goal Stoppable waiting goal --max-turns 3",
        socketDir: setup.socketDir,
        cwd: setup.workDir,
      });
      await g2Settled;
      const g2Wait = waitBridgeTask({
        taskId: g2.taskId,
        target: g2.bridgeId,
        socketDir: setup.socketDir,
      });
      await client.sendCommand("/goal stop");
      const g2Res = (await g2Wait) as BridgeTaskResult;
      assert.equal(g2Res.status, "cancelled");
      assert.equal(g2Res.error, GOAL_STOP_REASON_USER);

      // C) /goal in waiting_bg -> external cancel kills OS bg process BEFORE wait resolves as cancelled.
      mode = "goal-cancel-waiting";
      step = 0;
      const g3Settled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const g3 = await startBridgeTask({
        task: "/goal Cancellable waiting goal --max-turns 3",
        socketDir: setup.socketDir,
        cwd: setup.workDir,
      });
      await g3Settled;
      await waitForCondition(() => existsSync(goalCancelPidFile));
      const goalPid = Number.parseInt((await readFile(goalCancelPidFile, "utf8")).trim(), 10);
      assert.equal(isPidAlive(goalPid), true);

      const g3Wait = waitBridgeTask({
        taskId: g3.taskId,
        target: g3.bridgeId,
        socketDir: setup.socketDir,
      });
      const g3Cancel = await cancelBridgeTask({
        taskId: g3.taskId,
        target: g3.bridgeId,
        socketDir: setup.socketDir,
      });
      const g3Res = (await g3Wait) as BridgeTaskResult;
      assert.equal(g3Cancel.status, "cancelled");
      assert.equal(g3Res.status, "cancelled");
      assert.equal(
        isPidAlive(goalPid),
        false,
        "goal bg process must be dead when wait resolves cancelled",
      );

      // D) Manual /goal in waiting_bg blocks external start with BUSY.
      mode = "manual-goal-busy";
      step = 0;
      const manualSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/goal User manual goal --max-turns 3");
      await manualSettled;
      await assert.rejects(
        () =>
          startBridgeTask({
            task: "Should be blocked by manual goal",
            socketDir: setup.socketDir,
            cwd: setup.workDir,
          }),
        (err: unknown) => err instanceof BridgeClientError && err.code === "BUSY",
      );
      await client.sendCommand("/goal stop");

      // E) /goal --max-turns 1 exhausted -> failed.
      mode = "goal-exhausted";
      step = 0;
      const g4 = await startBridgeTask({
        task: "/goal Exhaust budget --max-turns 1",
        socketDir: setup.socketDir,
        cwd: setup.workDir,
      });
      const g4Res = (await waitBridgeTask({
        taskId: g4.taskId,
        target: g4.bridgeId,
        socketDir: setup.socketDir,
      })) as BridgeTaskResult;
      assert.equal(g4Res.status, "failed");
      assert.match(g4Res.error ?? "", /budget exhausted/i);

      // F) Provider HTTP error -> failed.
      mode = "http-error";
      step = 0;
      const g5 = await startBridgeTask({
        task: "Trigger provider 400",
        socketDir: setup.socketDir,
        cwd: setup.workDir,
      });
      const g5Res = (await waitBridgeTask({
        taskId: g5.taskId,
        target: g5.bridgeId,
        socketDir: setup.socketDir,
      })) as BridgeTaskResult;
      assert.equal(g5Res.status, "failed");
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
    description: "Navigate session tree to targetId",
    async handler(args, ctx) {
      await ctx.navigateTree((args || "").trim(), { summarize: false });
      if (ctx.hasUI) ctx.ui.notify("NAV_DONE", "info");
    },
  });
  pi.registerCommand("test-reload", {
    description: "Reload extensions",
    async handler(_args, ctx) {
      await ctx.reload();
      if (ctx.hasUI) ctx.ui.notify("RELOAD_DONE", "info");
    },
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
          if (step === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "tree-bg-1",
                  name: "bash",
                  arguments: { command: "sleep 30", background: true },
                },
              ],
            };
          }
          return { type: "text", text: "Waiting on bg before tree switch." };
        }
        if (mode === "after-tree") {
          return { type: "text", text: "NEW_BRANCH_TASK_OK" };
        }
        return { type: "text", text: "ROOT_OK" };
      });

      client = new RpcPiClient(
        [
          "--session-dir",
          setup.sessionDir,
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
        { cwd: setup.workDir, env: setup.env, closeMode: "eof" },
      );

      // 1) Create root entry and enable bridge.
      await client.promptAndSettle("Root turn");
      const treeResp = await client.send({ type: "get_tree" });
      const rootEntryId = ((treeResp.data?.tree as Array<{ entry?: { id?: string } }>) ?? [])[0]
        ?.entry?.id;
      assert.ok(rootEntryId);

      await client.sendCommand("/bridge on tree-worker");

      // 2) Start task that enters bg wait, then switch branch via real ctx.navigateTree().
      mode = "bg-wait";
      step = 0;
      const bgSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const t1 = await startBridgeTask({
        task: "Run bg before branch switch",
        socketDir: setup.socketDir,
        cwd: setup.workDir,
      });
      await bgSettled;

      const t1Wait = waitBridgeTask({
        taskId: t1.taskId,
        target: t1.bridgeId,
        socketDir: setup.socketDir,
      });
      const navRes = await client.sendCommand(`/test-nav ${rootEntryId}`);
      assert.equal(navRes.response.success, true);

      const t1Res = (await t1Wait) as BridgeTaskResult;
      assert.equal(t1Res.status, "cancelled");
      assert.equal(t1Res.error, "session branch changed");

      // 3) Starting a new task on the new branch succeeds immediately.
      mode = "after-tree";
      step = 0;
      const t2 = await startBridgeTask({
        task: "Run on new branch",
        socketDir: setup.socketDir,
        cwd: setup.workDir,
      });
      const t2Res = (await waitBridgeTask({
        taskId: t2.taskId,
        target: t2.bridgeId,
        socketDir: setup.socketDir,
      })) as BridgeTaskResult;
      assert.equal(t2Res.status, "completed");
      assert.equal(t2Res.finalSummary, "NEW_BRANCH_TASK_OK");

      // 4) Real /bridge off closes socket and sends BRIDGE_CLOSED to waiting client.
      mode = "bg-wait";
      step = 0;
      const beforeOffSock = (await listBridges({ socketDir: setup.socketDir }))[0]!.socketPath;
      const offBgSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const tOff = await startBridgeTask({
        task: "Run bg before /bridge off",
        socketDir: setup.socketDir,
        cwd: setup.workDir,
      });
      await offBgSettled;

      const offWaitAssertion = assert.rejects(
        waitBridgeTask({
          taskId: tOff.taskId,
          target: tOff.bridgeId,
          socketDir: setup.socketDir,
        }),
        (err: unknown) => err instanceof BridgeClientError && err.code === "BRIDGE_CLOSED",
      );
      await new Promise((r) => setTimeout(r, 50));
      await client.sendCommand("/bridge off");
      await offWaitAssertion;
      assert.equal(existsSync(beforeOffSock), false, "/bridge off must unlink socket");

      // 5) Real /reload closes old socket and sends BRIDGE_CLOSED to waiting client.
      await client.sendCommand("/bridge on reload-worker");
      mode = "bg-wait";
      step = 0;
      const beforeReloadSock = (await listBridges({ socketDir: setup.socketDir }))[0]!.socketPath;
      const reloadBgSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const t3 = await startBridgeTask({
        task: "Run bg before reload",
        socketDir: setup.socketDir,
        cwd: setup.workDir,
      });
      await reloadBgSettled;

      const reloadWaitAssertion = assert.rejects(
        waitBridgeTask({
          taskId: t3.taskId,
          target: t3.bridgeId,
          socketDir: setup.socketDir,
        }),
        (err: unknown) => err instanceof BridgeClientError && err.code === "BRIDGE_CLOSED",
      );
      await new Promise((r) => setTimeout(r, 50));
      await client.sendCommand("/test-reload");
      await reloadWaitAssertion;
      assert.equal(existsSync(beforeReloadSock), false, "reload must unlink old socket");

      // 6) Re-enable bridge, enter bg wait, and verify session_shutdown (EOF) notifies waiter and unlinks socket.
      await client.sendCommand("/bridge on shutdown-worker");
      const beforeShutdownSock = (await listBridges({ socketDir: setup.socketDir }))[0]!.socketPath;
      mode = "bg-wait";
      step = 0;
      const shutdownBgSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const t4 = await startBridgeTask({
        task: "Run bg before shutdown",
        socketDir: setup.socketDir,
        cwd: setup.workDir,
      });
      await shutdownBgSettled;

      const shutdownWaitAssertion = assert.rejects(
        waitBridgeTask({
          taskId: t4.taskId,
          target: t4.bridgeId,
          socketDir: setup.socketDir,
        }),
        (err: unknown) =>
          err instanceof BridgeClientError &&
          (err.code === "BRIDGE_CLOSED" || err.code === "CONNECTION_CLOSED"),
      );
      await new Promise((r) => setTimeout(r, 50));
      await client.closeByEof();
      await shutdownWaitAssertion;
      assert.equal(existsSync(beforeShutdownSock), false, "shutdown must unlink socket");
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
    if (text.includes("DELAY_CANCEL_850")) {
      await new Promise((r) => setTimeout(r, 850));
    } else if (text.includes("DELAY_TIMEOUT_11100")) {
      await new Promise((r) => setTimeout(r, 11_100));
    }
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
        if (lastUser.includes("Goal survivor after stale cancel") || lastUser.includes("GOAL_SURVIVED_OK") || goalBgStep > 0 && lastUser.includes("[goal-start]") === false && goalBgStep < 4 && getAllUserTexts(req).includes("Goal survivor after stale cancel")) {
          goalBgStep += 1;
          if (goalBgStep === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "surv-bg",
                  name: "bash",
                  arguments: { command: "sleep 1.1; echo GOAL_SURVIVED_OK", background: true },
                },
              ],
            };
          }
          if (goalBgStep === 2) {
            return { type: "text", text: "Goal waiting in bg while stale t1 drains." };
          }
          if (goalBgStep === 3) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "surv-gc",
                  name: "goal_complete",
                  arguments: { summary: "Survived", evidence: "GOAL_SURVIVED_OK" },
                },
              ],
            };
          }
          return { type: "text", text: "GOAL_SURVIVED_FINAL" };
        }
        if (lastUser.includes("NEXT_VALID_TASK_") || lastUser.includes("RETRY_SAME_TEXT")) {
          return { type: "text", text: "NEXT_VALID_OK" };
        }
        if (lastUser.includes("HUMAN_PROMPT_MATCH")) {
          return { type: "text", text: "HUMAN_PROMPT_OK" };
        }
        return { type: "text", text: "SHOULD_NOT_EXECUTE" };
      });

      // Load order 1: pi-kit BEFORE slow-input-ext (intercepted via before_agent_start -> ctx.abort()).
      clientBefore = new RpcPiClient(
        [
          "--no-session",
          "--no-extensions",
          "--extension",
          ENTRY_PATH,
          "--extension",
          slowInputExtPath,
          "--provider",
          "mock",
          "--model",
          "mock-model",
        ],
        { cwd: setup.workDir, env: setup.env, closeMode: "eof" },
      );
      await clientBefore.sendCommand("/bridge on p1-before");

      // 1a) Cancel during 850ms async input delay -> client gets cancelled, model receives 0 requests, next task succeeds.
      const cancelStart = await startBridgeTask({
        task: "DELAY_CANCEL_850_A",
        target: "p1-before",
        socketDir: setup.socketDir,
      });
      await new Promise((r) => setTimeout(r, 150));
      const cancelRes = await cancelBridgeTask({
        taskId: cancelStart.taskId,
        target: cancelStart.bridgeId,
        socketDir: setup.socketDir,
      });
      assert.equal(cancelRes.status, "cancelled");
      const cancelWait = (await waitBridgeTask({
        taskId: cancelStart.taskId,
        target: cancelStart.bridgeId,
        socketDir: setup.socketDir,
      })) as BridgeTaskResult;
      assert.equal(cancelWait.status, "cancelled");

      // Start a valid next task immediately while the cancelled one is still finishing its 850ms delay.
      const next1 = await startBridgeTask({
        task: "NEXT_VALID_TASK_1",
        target: cancelStart.bridgeId,
        socketDir: setup.socketDir,
      });
      const next1Res = (await waitBridgeTask({
        taskId: next1.taskId,
        target: next1.bridgeId,
        socketDir: setup.socketDir,
      })) as BridgeTaskResult;
      assert.equal(next1Res.status, "completed");
      assert.equal(next1Res.finalSummary, "NEXT_VALID_OK");

      // Wait past the 850ms input delay so the cancelled prompt reaches before_agent_start and is aborted.
      await new Promise((r) => setTimeout(r, 950));
      assert.equal(
        seenPrompts.some((p) => p.includes("DELAY_CANCEL_850_A")),
        false,
        "Cancelled task must never reach the model after async input finishes",
      );

      // 1a-2) Cancel slow input task, immediately start a /goal that enters waiting_bg before 850ms:
      // when stale task exits slow-input-ext at 850ms, it must NOT hijack or abort the active /goal!
      const staleBeforeGoal = await startBridgeTask({
        task: "DELAY_CANCEL_850_GOAL_TEST",
        target: "p1-before",
        socketDir: setup.socketDir,
      });
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        (
          await cancelBridgeTask({
            taskId: staleBeforeGoal.taskId,
            target: staleBeforeGoal.bridgeId,
            socketDir: setup.socketDir,
          })
        ).status,
        "cancelled",
      );
      const survivorGoal = await startBridgeTask({
        task: "/goal Goal survivor after stale cancel --max-turns 3",
        target: "p1-before",
        socketDir: setup.socketDir,
      });
      const survivorRes = (await waitBridgeTask({
        taskId: survivorGoal.taskId,
        target: survivorGoal.bridgeId,
        socketDir: setup.socketDir,
      })) as BridgeTaskResult;
      assert.equal(survivorRes.status, "completed", "stale cancelled prompt must not abort active waiting_bg /goal");
      assert.equal(survivorRes.finalSummary, "GOAL_SURVIVED_FINAL");
      assert.equal(seenPrompts.some((p) => p.includes("DELAY_CANCEL_850_GOAL_TEST")), false);

      // 1a-3) Human/RPC input containing exact or substring text of a stale submission must NOT be aborted,
      // and identical-text bridge retry must succeed once.
      const humanOverlap = await startBridgeTask({
        task: "DELAY_CANCEL_850_HUMAN_PROMPT_MATCH",
        target: "p1-before",
        socketDir: setup.socketDir,
      });
      await new Promise((r) => setTimeout(r, 100));
      await cancelBridgeTask({
        taskId: humanOverlap.taskId,
        target: humanOverlap.bridgeId,
        socketDir: setup.socketDir,
      });
      // Immediately send human/RPC prompt with the EXACT SAME text as the stale cancelled bridge submission.
      const humanBeforeCount = seenPrompts.filter((p) => p.includes("HUMAN_PROMPT_MATCH")).length;
      const humanRes = await clientBefore.promptAndSettle("DELAY_CANCEL_850_HUMAN_PROMPT_MATCH");
      assert.ok(
        humanRes.events.some((ev) => ev.type === "agent_settled" && ev.aborted === false),
        "human/RPC prompt with exact same text as stale bridge submission must NOT be aborted",
      );
      await new Promise((r) => setTimeout(r, 950));
      assert.equal(
        seenPrompts.filter((p) => p.includes("HUMAN_PROMPT_MATCH")).length - humanBeforeCount,
        1,
        "only the human/RPC prompt may reach the model; stale cancelled bridge twin must not execute",
      );

      // Identical-text retry while first submission is still in 850ms delay:
      const retry1 = await startBridgeTask({
        task: "DELAY_CANCEL_850_RETRY_SAME_TEXT",
        target: "p1-before",
        socketDir: setup.socketDir,
      });
      await new Promise((r) => setTimeout(r, 100));
      await cancelBridgeTask({
        taskId: retry1.taskId,
        target: retry1.bridgeId,
        socketDir: setup.socketDir,
      });
      const retryBeforeCount = seenPrompts.filter((p) => p.includes("RETRY_SAME_TEXT")).length;
      const retry2 = await startBridgeTask({
        task: "DELAY_CANCEL_850_RETRY_SAME_TEXT",
        target: "p1-before",
        socketDir: setup.socketDir,
      });
      const retry2Res = (await waitBridgeTask({
        taskId: retry2.taskId,
        target: retry2.bridgeId,
        socketDir: setup.socketDir,
      })) as BridgeTaskResult;
      assert.equal(retry2Res.status, "completed");
      assert.equal(retry2Res.finalSummary, "NEXT_VALID_OK");
      await new Promise((r) => setTimeout(r, 1_000));
      assert.equal(
        seenPrompts.filter((p) => p.includes("RETRY_SAME_TEXT")).length - retryBeforeCount,
        1,
        "identical-text retry must execute strictly once (stale twin aborted)",
      );

      // 1b) Default 10s start timeout during 11.1s async input delay -> failed, model receives 0 requests, next task succeeds.
      const timeoutStart = await startBridgeTask({
        task: "DELAY_TIMEOUT_11100_A",
        target: "p1-before",
        socketDir: setup.socketDir,
      });
      const timeoutWait = (await waitBridgeTask({
        taskId: timeoutStart.taskId,
        target: timeoutStart.bridgeId,
        socketDir: setup.socketDir,
      })) as BridgeTaskResult;
      assert.equal(timeoutWait.status, "failed");
      assert.match(timeoutWait.error ?? "", /within timeout/i);

      // Wait past 11.1s total so the timed-out input resolves and is aborted before reaching the model.
      await new Promise((r) => setTimeout(r, 1_800));
      assert.equal(
        seenPrompts.some((p) => p.includes("DELAY_TIMEOUT_11100_A")),
        false,
        "Timed-out task must never reach the model after async input finishes",
      );

      const next2 = await startBridgeTask({
        task: "NEXT_VALID_TASK_2",
        target: "p1-before",
        socketDir: setup.socketDir,
      });
      const next2Res = (await waitBridgeTask({
        taskId: next2.taskId,
        target: next2.bridgeId,
        socketDir: setup.socketDir,
      })) as BridgeTaskResult;
      assert.equal(next2Res.status, "completed");
      assert.equal(next2Res.finalSummary, "NEXT_VALID_OK");

      await clientBefore.closeByEof();
      clientBefore = null;

      // Load order 2: slow-input-ext BEFORE pi-kit (short-circuited directly via input -> { action: "handled" }).
      clientAfter = new RpcPiClient(
        [
          "--no-session",
          "--no-extensions",
          "--extension",
          slowInputExtPath,
          "--extension",
          ENTRY_PATH,
          "--provider",
          "mock",
          "--model",
          "mock-model",
        ],
        { cwd: setup.workDir, env: setup.env, closeMode: "eof" },
      );
      await clientAfter.sendCommand("/bridge on p1-after");

      const cancelStart2 = await startBridgeTask({
        task: "DELAY_CANCEL_850_B",
        target: "p1-after",
        socketDir: setup.socketDir,
      });
      await new Promise((r) => setTimeout(r, 150));
      const cancelRes2 = await cancelBridgeTask({
        taskId: cancelStart2.taskId,
        target: cancelStart2.bridgeId,
        socketDir: setup.socketDir,
      });
      assert.equal(cancelRes2.status, "cancelled");
      await new Promise((r) => setTimeout(r, 950));
      assert.equal(
        seenPrompts.some((p) => p.includes("DELAY_CANCEL_850_B")),
        false,
        "Cancelled task must be dropped in input handler before reaching model",
      );

      const next3 = await startBridgeTask({
        task: "NEXT_VALID_TASK_3",
        target: "p1-after",
        socketDir: setup.socketDir,
      });
      const next3Res = (await waitBridgeTask({
        taskId: next3.taskId,
        target: next3.bridgeId,
        socketDir: setup.socketDir,
      })) as BridgeTaskResult;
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
    async handler(_args, _ctx) {
      pi.sendMessage(
        {
          customType: "independent-ext-job",
          display: true,
          content: "INDEPENDENT_EXT_TRIGGER_991",
          details: { source: "other-ext" },
        },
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
        if (allUser.includes("USER_GUIDANCE_COMPLETE_992")) {
          guidanceStep += 1;
          if (guidanceStep === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "gc-guide",
                  name: "goal_complete",
                  arguments: { summary: "Guided completion", evidence: "User guidance applied" },
                },
              ],
            };
          }
          return { type: "text", text: "GUIDED_GOAL_COMPLETE_992" };
        }
        if (allUser.includes("INDEPENDENT_EXT_TRIGGER_991")) {
          otherStep += 1;
          if (otherStep === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "other-bg-b",
                  name: "bash",
                  arguments: {
                    command: `echo $$ > ${JSON.stringify(pidFileB)}; exec sleep 60`,
                    background: true,
                  },
                },
              ],
            };
          }
          return { type: "text", text: "INDEPENDENT_EXT_SUMMARY_B" };
        }
        if (allUser.includes("Goal A isolated")) {
          goalStep += 1;
          if (goalStep === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "goal-bg-a",
                  name: "bash",
                  arguments: {
                    command: `echo $$ > ${JSON.stringify(pidFileA)}; exec sleep 60`,
                    background: true,
                  },
                },
              ],
            };
          }
          return { type: "text", text: "GOAL_A_WAITING_SUMMARY" };
        }
        if (allUser.includes("Goal B guided")) {
          return {
            type: "tool_calls",
            calls: [
              {
                id: "goal-b-bg",
                name: "bash",
                arguments: { command: "sleep 30", background: true },
              },
            ],
          };
        }
        return { type: "text", text: "GOAL_B_WAITING" };
      });

      client = new RpcPiClient(
        [
          "--no-session",
          "--no-extensions",
          "--extension",
          ENTRY_PATH,
          "--extension",
          otherExtPath,
          "--provider",
          "mock",
          "--model",
          "mock-model",
        ],
        { cwd: setup.workDir, env: setup.env, closeMode: "eof" },
      );
      await client.sendCommand("/bridge on iso-worker");

      // 1) Bridge starts Goal A -> launches bg process A -> enters waiting_bg.
      const goalASettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const goalA = await startBridgeTask({
        task: "/goal Goal A isolated --max-turns 4",
        target: "iso-worker",
        socketDir: setup.socketDir,
      });
      await goalASettled;
      await waitForCondition(() => existsSync(pidFileA));
      const pidA = Number.parseInt((await readFile(pidFileA, "utf8")).trim(), 10);
      assert.equal(isPidAlive(pidA), true);

      // 2) Independent extension triggers its own run, launches bg process B, and outputs its own summary.
      const otherSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/run-other-ext");
      await otherSettled;
      await waitForCondition(() => existsSync(pidFileB));
      const pidB = Number.parseInt((await readFile(pidFileB, "utf8")).trim(), 10);
      assert.equal(isPidAlive(pidB), true);

      // 3) External cancel on Goal A must kill ONLY pidA, leave pidB alive, and preserve Goal A's own summary & toolCalls.
      const cancelA = await cancelBridgeTask({
        taskId: goalA.taskId,
        target: goalA.bridgeId,
        socketDir: setup.socketDir,
      });
      assert.equal(cancelA.status, "cancelled");
      const resA = (await waitBridgeTask({
        taskId: goalA.taskId,
        target: goalA.bridgeId,
        socketDir: setup.socketDir,
      })) as BridgeTaskResult;
      assert.equal(resA.status, "cancelled");
      assert.equal(isPidAlive(pidA), false, "delegated Goal A bg process must be killed");
      assert.equal(isPidAlive(pidB), true, "independent extension bg process B must stay alive");
      assert.equal(resA.finalSummary, "GOAL_A_WAITING_SUMMARY", "summary must not be overwritten by independent extension");
      assert.equal(resA.toolCalls, 1, "toolCalls must count only Goal A's own tool call");

      // 4) Verify user manual supplemental guidance during /goal waiting_bg still belongs to the delegated Goal.
      let goalBStep = 0;
      server.setHandler((req) => {
        const allUser = getAllUserTexts(req);
        if (allUser.includes("USER_GUIDANCE_COMPLETE_992")) {
          guidanceStep += 1;
          if (guidanceStep === 1) {
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "gc-guide",
                  name: "goal_complete",
                  arguments: { summary: "Guided completion", evidence: "User guidance applied" },
                },
              ],
            };
          }
          return { type: "text", text: "GUIDED_GOAL_COMPLETE_992" };
        }
        goalBStep += 1;
        if (goalBStep === 1) {
          return {
            type: "tool_calls",
            calls: [
              {
                id: "goal-b-bg",
                name: "bash",
                arguments: { command: "sleep 30", background: true },
              },
            ],
          };
        }
        return { type: "text", text: "GOAL_B_WAITING" };
      });

      const goalBSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const goalB = await startBridgeTask({
        task: "/goal Goal B guided --max-turns 4",
        target: "iso-worker",
        socketDir: setup.socketDir,
      });
      await goalBSettled;

      // User manually sends supplemental guidance while Goal B is in waiting_bg.
      await client.promptAndSettle("USER_GUIDANCE_COMPLETE_992");
      const resB = (await waitBridgeTask({
        taskId: goalB.taskId,
        target: goalB.bridgeId,
        socketDir: setup.socketDir,
      })) as BridgeTaskResult;
      assert.equal(resB.status, "completed");
      assert.equal(resB.finalSummary, "GUIDED_GOAL_COMPLETE_992");

      // 5) While independent extension is ACTIVELY STREAMING (!isIdle), neither external cancel nor /goal stop
      // aborts the independent extension, and /goal stop immediately settles the delegated Goal without wedging.
      let releaseExtStream: () => void = () => {};
      let extStreamReached = false;
      let goalCStep = 0;
      server.setHandler(async (req) => {
        const lastUser = getLastUserText(req);
        if (lastUser.includes("INDEPENDENT_EXT_TRIGGER_991")) {
          extStreamReached = true;
          await new Promise<void>((resolve) => {
            releaseExtStream = resolve;
            const t = setTimeout(resolve, 10_000);
            t.unref?.();
          });
          return { type: "text", text: "EXT_STREAM_UNINTERRUPTED_OK" };
        }
        goalCStep += 1;
        if (goalCStep === 1) {
          return {
            type: "tool_calls",
            calls: [
              { id: "goal-c-bg", name: "bash", arguments: { command: "sleep 30", background: true } },
            ],
          };
        }
        return { type: "text", text: "GOAL_C_WAITING" };
      });

      const goalCSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const goalC = await startBridgeTask({
        task: "/goal Goal C concurrent stream --max-turns 3",
        target: "iso-worker",
        socketDir: setup.socketDir,
      });
      await goalCSettled;

      // Start streaming independent extension run, then stop Goal C via /goal stop mid-stream.
      extStreamReached = false;
      const extStreamSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/run-other-ext");
      await waitForCondition(() => extStreamReached);

      const goalCWait = waitBridgeTask({
        taskId: goalC.taskId,
        target: goalC.bridgeId,
        socketDir: setup.socketDir,
      });
      await client.sendCommand("/goal stop");
      const goalCRes = (await goalCWait) as BridgeTaskResult;
      assert.equal(goalCRes.status, "cancelled", "/goal stop during unrelated extension stream must settle immediately");

      // Independent extension must still complete cleanly without abort.
      releaseExtStream();
      const extEv = await extStreamSettled;
      assert.equal(extEv.aborted, false, "stopping delegated goal must not abort unrelated streaming extension");

      // Also verify external cancel during an unrelated streaming extension does NOT abort that extension.
      goalCStep = 0;
      const goalDSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const goalD = await startBridgeTask({
        task: "/goal Goal D concurrent cancel --max-turns 3",
        target: "iso-worker",
        socketDir: setup.socketDir,
      });
      await goalDSettled;

      extStreamReached = false;
      const extStreamSettled2 = client.waitForEvent((ev) => ev.type === "agent_settled");
      await client.sendCommand("/run-other-ext");
      await waitForCondition(() => extStreamReached);

      const cancelD = await cancelBridgeTask({
        taskId: goalD.taskId,
        target: goalD.bridgeId,
        socketDir: setup.socketDir,
      });
      assert.equal(cancelD.status, "cancelled");
      releaseExtStream();
      const extEv2 = await extStreamSettled2;
      assert.equal(extEv2.aborted, false, "external cancel must not abort unrelated streaming extension");
    } finally {
      await client?.close();
      await server.close();
      await rm(setup.root, { recursive: true, force: true });
    }
  });
});
