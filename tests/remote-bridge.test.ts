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
  type MockTurnResponse,
} from "./helpers/mock-openai-server.ts";
import { RpcPiClient } from "./helpers/rpc-pi-client.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY_PATH = path.join(REPO_ROOT, "extensions", "index.ts");
const UID = typeof process.getuid === "function" ? String(process.getuid()) : "user";
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function withTimeout<T>(promise: Promise<T>, label: string, ms = 8_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
async function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const bashCall = (id: string, command: string, extra: Record<string, unknown> = { background: true }): MockTurnResponse => ({
  type: "tool_calls",
  calls: [{ id, name: "bash", arguments: { command, ...extra } }],
});
const goalCompleteCall = (id: string, summary: string, evidence: string): MockTurnResponse => ({
  type: "tool_calls",
  calls: [{ id, name: "goal_complete", arguments: { summary, evidence } }],
});

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withAgentDir(settings: unknown, fn: (env: NodeJS.ProcessEnv, dir: string) => Promise<void>): Promise<void> {
  await withTempDir("pi-bridge-cfg-", async (dir) => {
    if (settings !== undefined) {
      await writeFile(path.join(dir, "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings), "utf8");
    }
    await fn({ ...process.env, PI_CODING_AGENT_DIR: dir }, dir);
  });
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(25);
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
  assert.ok(Number.isInteger(pid) && pid > 0 && isPidAlive(pid), `expected live pid in ${pidFile}`);
  return pid;
}

const getLastUserText = (req: CapturedChatRequest): string => {
  for (let i = req.messages.length - 1; i >= 0; i -= 1) {
    if (req.messages[i]?.role === "user") return extractMessageText(req.messages[i]!.content);
  }
  return "";
};
const getTrailingUserTexts = (req: CapturedChatRequest): string => {
  const texts: string[] = [];
  for (let i = req.messages.length - 1; i >= 0; i -= 1) {
    const m = req.messages[i];
    if (m?.role === "assistant") break;
    if (m?.role === "user") texts.unshift(extractMessageText(m.content));
  }
  return texts.join("\n---\n");
};
const getAllUserTexts = (req: CapturedChatRequest): string =>
  req.messages.filter((m) => m.role === "user").map((m) => extractMessageText(m.content)).join("\n---\n");

function hasBgDoneInMessages(req: CapturedChatRequest, marker: string): boolean {
  return req.messages.some((m) => {
    if (m.role !== "user") return false;
    const text = extractMessageText(m.content);
    return text.includes("[bg-task-done]") && text.includes(marker);
  });
}

function countBgDoneEvents(events: Array<Record<string, unknown>>, marker?: string): number {
  let count = 0;
  for (const ev of events) {
    if (ev.type === "message_end") {
      const msg = ev.message as { customType?: unknown; content?: unknown } | undefined;
      if (msg?.customType === "bg-task-done" && (!marker || extractMessageText(msg.content).includes(marker))) {
        count += 1;
      }
    } else if (ev.type === "entry_appended") {
      const entry = ev.entry as { type?: unknown; customType?: unknown; content?: unknown } | undefined;
      if (
        entry?.type === "custom_message" &&
        entry.customType === "bg-task-done" &&
        (!marker || extractMessageText(entry.content).includes(marker))
      ) {
        count += 1;
      }
    }
  }
  return count;
}

interface BlockedBgTurnSpec {
  prompt: string;
  toolCallId: string;
  marker: string;
  flagFile: string;
  turn2Reply: string;
  wakeReply: string;
  delaySec?: number;
}

function createBlockedBgTurn(spec: BlockedBgTurnSpec) {
  let step = 0;
  let wakeCalls = 0;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    get wakeCalls() { return wakeCalls; },
    entered: entered.promise,
    release: () => release.resolve(),
    async handle(req: CapturedChatRequest): Promise<MockTurnResponse | null> {
      const last = getLastUserText(req);
      const batch = getTrailingUserTexts(req);
      if (batch.includes("[bg-task-done]") && batch.includes(spec.marker)) {
        wakeCalls += 1;
        return { type: "text", text: spec.wakeReply };
      }
      if (last.includes(spec.prompt)) {
        step += 1;
        if (step === 1) {
          const delay = spec.delaySec ?? 0.24;
          return bashCall(
            spec.toolCallId,
            `sleep ${delay}; touch ${JSON.stringify(spec.flagFile)}; echo ${spec.marker}`,
          );
        }
        entered.resolve();
        await raceTimeout(release.promise, 8_000);
        return { type: "text", text: spec.turn2Reply };
      }
      return null;
    },
  };
}

async function expectBridgeError(action: () => Promise<unknown>, code: string, msgMatch?: RegExp, label?: string): Promise<void> {
  await assert.rejects(action, (err: unknown) => {
    assert.ok(err instanceof BridgeClientError, label);
    assert.equal(err.code, code, label);
    if (msgMatch) assert.match(err.message, msgMatch, label);
    return true;
  }, label);
}

const emptyTail: TailSnapshot = {
  content: "", truncated: false, truncatedBy: null, totalLines: 0, totalBytes: 0,
  outputLines: 0, outputBytes: 0, lastLinePartial: false, firstLineExceedsLimit: false, maxLines: 30, maxBytes: 4096,
};

function createUnitBridgeHarness(opts: {
  socketDir: string;
  cwd: string;
  autoStart?: boolean;
  startTimeoutMs?: number;
  mode?: HostMode;
  model?: { provider: string; id: string } | undefined;
  killTask?: (taskId: string) => Promise<{ ok: boolean; alreadyFinished?: boolean }>;
  onSendUserMessage?: (content: unknown, options?: unknown) => void;
}) {
  const state: RuntimeState = createRuntimeState();
  const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
  const handlers = new Map<string, Array<(event: any, ctx: ExtensionContext) => any>>();
  const sentUserMessages: Array<{ content: unknown; options?: unknown }> = [];
  const sentMessages: Array<{ msg: any; options?: unknown }> = [];
  const dispatchArgs: string[] = [];
  const statuses: Array<{ key: string; text: string | undefined }> = [];
  let deferDispatch = false;
  let idle = true;
  let abortCalls = 0;
  let throwOnWakeCommand = false;
  let model = "model" in opts ? opts.model : { provider: "mock", id: "mock-model" };
  let lastSendSnapshot: (<R>(fn: () => R) => R) | null = null;
  const mode: HostMode = opts.mode ?? "tui";

  const pi = {
    registerCommand: (name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) =>
      commands.set(name, def.handler),
    on: (ev: string, fn: (event: any, ctx: ExtensionContext) => any) =>
      handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
    sendMessage(msg: any, options?: unknown) {
      sentMessages.push({ msg, options });
    },
    sendUserMessage(content: unknown, options?: unknown) {
      if (typeof content === "string" && content.startsWith("/bridge ")) {
        const arg = content.slice("/bridge ".length);
        if (throwOnWakeCommand && arg.startsWith("__wake ")) {
          throw new Error("wake command rejected");
        }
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
    get model() { return model; },
    sessionManager: { getSessionId: () => "sess-unit-1", getBranch: () => [] },
    ui: { setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }), notify() {} },
    isIdle: () => idle,
    hasPendingMessages: () => false,
    abort: () => { abortCalls += 1; },
  } as unknown as ExtensionContext;

  const killedBgIds: string[] = [];
  const controller = registerRemoteBridge(pi, state, {
    config: { autoStart: opts.autoStart ?? false },
    socketDir: opts.socketDir,
    startTimeoutMs: opts.startTimeoutMs ?? 500,
    asyncBash: {
      manager: {
        killTask: async (id) => {
          killedBgIds.push(id);
          if (opts.killTask) return opts.killTask(id);
          const rec = state.bgTasks.get(id);
          if (rec) rec.status = "cancelled";
          return { ok: true, alreadyFinished: false };
        },
      },
    },
    goalMode: {
      stopActiveGoal: (reason, targetCtx) => {
        const stopped = stopGoal(state.goal, reason);
        if (stopped) controller.onGoalTerminal(state.goal, targetCtx ?? ctx);
        return stopped;
      },
    },
  });

  const emit = async (name: string, event: Record<string, unknown>) => {
    for (const fn of handlers.get(name) ?? []) await fn(event, ctx);
  };
  const runInLastSendContext = <R>(fn: () => R): R => (lastSendSnapshot ?? ((cb: () => R) => cb()))(fn);

  return {
    state, ctx, controller, sentUserMessages, sentMessages, dispatchArgs, statuses, killedBgIds, emit, runInLastSendContext,
    getAbortCalls: () => abortCalls,
    setIdle: (next: boolean) => { idle = next; },
    setModel: (next: { provider: string; id: string } | undefined) => { model = next; },
    setDeferDispatch: (next: boolean) => { deferDispatch = next; },
    setThrowOnWakeCommand: (next: boolean) => { throwOnWakeCommand = next; },
    runBridgeCommand: (args: string) => commands.get("bridge")!(args, ctx),
    start: (task: string) => startBridgeTask({ task, socketDir: opts.socketDir, cwd: opts.cwd }),
    wait: (taskId: string, extra?: { timeoutMs?: number; signal?: AbortSignal }) =>
      waitBridgeTask({ taskId, socketDir: opts.socketDir, cwd: opts.cwd, ...extra }),
    cancel: (taskId?: string) => cancelBridgeTask({ taskId, socketDir: opts.socketDir, cwd: opts.cwd }),
    async startRunForLastPrompt(runOpts?: { goalRunId?: string; prompt?: string }) {
      const last = sentUserMessages.at(-1)?.content;
      const prompt = runOpts?.prompt ?? (typeof last === "string" ? last : "");
      await runInLastSendContext(async () => {
        if (runOpts?.goalRunId) {
          state.currentRunGoalId = runOpts.goalRunId;
          await emit("before_agent_start", {
            type: "before_agent_start", messageType: "custom",
            message: { customType: GOAL_START_MESSAGE_TYPE, details: { goalRunId: runOpts.goalRunId } },
          });
        } else {
          await emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt });
        }
      });
    },
    publishFakeBgTask(p: { id: string; bridgeTaskId: string; command?: string; goalRunId?: string }): BgTaskRecord {
      const record: BgTaskRecord = {
        id: p.id, command: p.command ?? "sleep 60", cwd: opts.cwd, pid: 999999, status: "running",
        backgrounded: true, branchEpoch: state.branchEpoch, ...(p.goalRunId ? { goalRunId: p.goalRunId } : {}),
        bridgeTaskId: p.bridgeTaskId, logPath: "", exitCode: null, signalCode: null,
        startedAt: Date.now(), timeoutSeconds: 60,
      };
      state.bgTasks.set(record.id, {
        id: record.id, command: record.command, status: "running", branchEpoch: state.branchEpoch,
        ...(p.goalRunId ? { goalRunId: p.goalRunId } : {}), bridgeTaskId: p.bridgeTaskId, logPath: "",
      });
      controller.onBgTaskPublished(record);
      return record;
    },
    emitAssistant: (text: string, extra?: Record<string, unknown>) =>
      emit("message_end", { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], ...extra } }),
  };
}

function waitBgIdleStatus(client: RpcPiClient, fromIndex: number): Promise<void> {
  return waitForCondition(() => {
    const bgStatusEvents = client.events.slice(fromIndex).filter((ev) => {
      const e = ev as { type?: string; method?: string; statusKey?: string };
      return e.type === "extension_ui_request" && e.method === "setStatus" && e.statusKey === "bg-tasks";
    }) as Array<{ statusText?: string }>;
    return bgStatusEvents.some((e) => e.statusText !== undefined) && bgStatusEvents.at(-1)?.statusText === undefined;
  }, 8_000);
}

async function withFakeExtensionHost(
  opts: { settings?: unknown },
  fn: (host: {
    root: string; socketDir: string;
    tools: Map<string, any>; commands: Map<string, any>;
    sentMessages: Array<{ msg: any; opts: any }>; notices: Array<{ msg: string; level: string }>;
    hasWidget: (key: string) => boolean;
    ctx: ExtensionContext; setIdle: (v: boolean) => void;
    runHandlers: (name: string, event: Record<string, unknown>) => Promise<void>;
    doneLine: () => string; lastPrompt: () => string;
    runInLastSendContext: <R>(cb: () => R) => R;
  }) => Promise<void>,
): Promise<void> {
  await withTempDir("pi-b6b-ext-", async (root) => {
    const prevTmp = process.env.TMPDIR;
    const prevAgent = process.env.PI_CODING_AGENT_DIR;
    const tmpDir = path.join(root, "tmp");
    const agentDir = path.join(root, "agent");
    await Promise.all([mkdir(tmpDir, { recursive: true }), mkdir(agentDir, { recursive: true })]);
    if (opts.settings !== undefined) {
      await writeFile(path.join(agentDir, "settings.json"), JSON.stringify(opts.settings), "utf8");
    }
    const socketDir = path.join(tmpDir, `pi-kit-bridge-${UID}`);

    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    const handlers = new Map<string, Array<(...a: any[]) => any>>();
    const mounted = new Map<string, any>();
    const sentMessages: Array<{ msg: any; opts: any }> = [];
    const notices: Array<{ msg: string; level: string }> = [];
    let idle = true;
    let lastUserPrompt = "";
    let lastSendSnapshot: (<R>(cb: () => R) => R) | null = null;

    const fakePi = {
      registerTool: (def: any) => tools.set(def.name, def),
      registerCommand: (name: string, def: any) => commands.set(name, def),
      registerMessageRenderer() {},
      registerToolRenderer() {},
      on: (ev: string, f: (...a: any[]) => any) => handlers.set(ev, [...(handlers.get(ev) ?? []), f]),
      appendEntry() {},
      sendMessage: (msg: any, o: any) => sentMessages.push({ msg, opts: o }),
      sendUserMessage: (content: unknown) => {
        if (typeof content === "string" && content.startsWith("/bridge ")) {
          void commands.get("bridge")?.handler(content.slice("/bridge ".length), ctx);
          return;
        }
        lastSendSnapshot = AsyncLocalStorage.snapshot();
        lastUserPrompt = typeof content === "string" ? content : "";
      },
    } as unknown as ExtensionAPI;

    const ctx = {
      mode: "tui", hasUI: true, cwd: root, model: { provider: "mock", id: "mock-model" },
      sessionManager: { getBranch: () => [], getSessionId: () => "sess-ext" },
      ui: {
        setStatus() {},
        setWidget(key: string, content: any) {
          mounted.get(key)?.dispose?.();
          if (content === undefined) mounted.delete(key);
          else mounted.set(key, typeof content === "function"
            ? content({ requestRender() {} }, { fg: (_t: string, s: string) => s }) : content);
        },
        notify: (msg: string, level: string) => notices.push({ msg, level }),
      },
      isIdle: () => idle, hasPendingMessages: () => false, abort() {},
    } as unknown as ExtensionContext;

    const runHandlers = async (name: string, event: Record<string, unknown>) => {
      for (const f of handlers.get(name) ?? []) await f(event, ctx);
    };
    try {
      process.env.TMPDIR = tmpDir;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      await extensionDefault(fakePi);
      await runHandlers("session_start", {});
      await fn({
        root, socketDir, tools, commands, sentMessages, notices, ctx, runHandlers,
        hasWidget: (key) => mounted.has(key),
        setIdle: (v) => { idle = v; },
        doneLine: () => stripVTControlCharacters(mounted.get(DONE_WIDGET_KEY)?.render(80)[0] ?? ""),
        lastPrompt: () => lastUserPrompt,
        runInLastSendContext: <R>(cb: () => R) => (lastSendSnapshot ?? ((f: () => R) => f()))(cb),
      });
    } finally {
      await runHandlers("session_shutdown", {});
      if (prevTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prevTmp;
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevAgent;
    }
  });
}

async function withRpcBridge(
  opts: {
    bridgeName?: string;
    autoStart?: boolean;
    initGit?: boolean;
    persistSession?: boolean;
    skipDefaultClient?: boolean;
    extraSkills?: Record<string, string>;
    buildExtensions?: (root: string) => Promise<string[]>;
  },
  fn: (env: {
    server: Awaited<ReturnType<typeof startMockOpenAiServer>>;
    client: RpcPiClient;
    root: string;
    workDir: string;
    socketDir: string;
    spawnClient: (extensions: string[]) => RpcPiClient;
    start: (task: string, target?: string) => ReturnType<typeof startBridgeTask>;
    startAndSettle: (task: string, target?: string) => ReturnType<typeof startBridgeTask>;
    wait: (taskId: string, extra?: { target?: string; timeoutMs?: number }) => ReturnType<typeof waitBridgeTask>;
    cancel: (taskId?: string, target?: string) => ReturnType<typeof cancelBridgeTask>;
    run: (task: string, extra?: { target?: string; timeoutMs?: number }) => Promise<BridgeTaskResult>;
  }) => Promise<void>,
): Promise<void> {
  let server: Awaited<ReturnType<typeof startMockOpenAiServer>> | null = null;
  let root: string | null = null;
  const spawned: RpcPiClient[] = [];
  try {
    server = await startMockOpenAiServer();
    root = await mkdtemp(path.join(os.tmpdir(), "pi-b6b-"));
    const [agentDir, workDir, sessionDir, tmpDir] = ["agent", "work", "sess", "tmp"].map((d) =>
      path.join(root!, d),
    ) as [string, string, string, string];
    await Promise.all([agentDir, workDir, sessionDir, tmpDir].map((d) => mkdir(d, { recursive: true })));
    await writeFile(path.join(agentDir, "models.json"), JSON.stringify({
      providers: {
        mock: {
          baseUrl: server.baseUrl, api: "openai-completions", apiKey: "MOCK_API_KEY",
          models: [{
            id: "mock-model", name: "Mock Model", reasoning: false, input: ["text"],
            contextWindow: 128000, maxTokens: 4096,
          }],
        },
      },
    }), "utf8");
    if (opts.autoStart !== undefined) {
      await writeFile(
        path.join(agentDir, "settings.json"),
        JSON.stringify({ piKit: { bridge: { autoStart: opts.autoStart } } }),
        "utf8",
      );
    }
    for (const [name, body] of Object.entries(opts.extraSkills ?? {})) {
      const dir = path.join(agentDir, "skills", name);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "SKILL.md"), body, "utf8");
    }
    if (opts.initGit) {
      execFileSync("git", ["init", "-q"], { cwd: workDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: workDir });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: workDir });
      await writeFile(path.join(workDir, "tracked.txt"), "initial\n", "utf8");
      execFileSync("git", ["add", "tracked.txt"], { cwd: workDir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: workDir });
    }

    const socketDir = path.join(tmpDir, `pi-kit-bridge-${UID}`);
    const procEnv: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir, TMPDIR: tmpDir, PI_BG_YIELD_SECONDS: "1" };
    const spawnClient = (extensions: string[]): RpcPiClient => {
      const c = new RpcPiClient(
        [
          ...(opts.persistSession ? ["--session-dir", sessionDir] : ["--no-session"]),
          "--no-extensions",
          ...extensions.flatMap((ext) => ["--extension", ext]),
          "--provider", "mock", "--model", "mock-model",
        ],
        { cwd: workDir, env: procEnv, closeMode: "eof" },
      );
      spawned.push(c);
      return c;
    };
    const defaultTarget = opts.bridgeName;
    const targetOpts = (target?: string) => {
      if (target) return { target, socketDir };
      return defaultTarget ? { target: defaultTarget, socketDir } : { cwd: workDir, socketDir };
    };
    const start = (task: string, target?: string) => startBridgeTask({ task, ...targetOpts(target) });
    const wait = (taskId: string, extra?: { target?: string; timeoutMs?: number }) =>
      waitBridgeTask({
        taskId,
        ...targetOpts(extra?.target),
        ...(extra?.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {}),
      });
    const cancel = (taskId?: string, target?: string) => cancelBridgeTask({ taskId, ...targetOpts(target) });
    const run = async (task: string, extra?: { target?: string; timeoutMs?: number }) => {
      const st = await start(task, extra?.target);
      return (await wait(st.taskId, { target: st.bridgeId, timeoutMs: extra?.timeoutMs })) as BridgeTaskResult;
    };

    const exts = opts.buildExtensions ? await opts.buildExtensions(root) : [ENTRY_PATH];
    const client = opts.skipDefaultClient ? (null as unknown as RpcPiClient) : spawnClient(exts);
    if (opts.bridgeName && !opts.skipDefaultClient) await client.sendCommand(`/bridge on ${opts.bridgeName}`);
    const startAndSettle = async (task: string, target?: string) => {
      const settled = client.waitForEvent((ev) => ev.type === "agent_settled");
      const st = await start(task, target);
      await settled;
      return st;
    };
    await fn({ server, client, root, workDir, socketDir, spawnClient, start, startAndSettle, wait, cancel, run });
  } finally {
    await Promise.all(spawned.map((c) => c.close().catch(() => {})));
    if (server) await server.close();
    if (root) await rm(root, { recursive: true, force: true });
  }
}

describe("Phase 6a: Pi global bridge config", () => {
  const SECRET = "bridge-secret-token-9981";

  it("loads defaults/booleans/BOM, rejects invalid JSON/types with redaction, and ignores project .pi/settings.json", async () => {
    for (const [label, settings, expected] of [
      ["missing", undefined, false], ["empty", {}, false], ["no piKit", { other: 1 }, false],
      ["sibling keys", { piKit: { ui: { bell: false }, webSearch: { provider: "exa" } } }, false],
      ["empty bridge", { piKit: { bridge: {} } }, false], ["false", { piKit: { bridge: { autoStart: false } } }, false],
      ["true", { piKit: { bridge: { autoStart: true }, ui: { compactTools: false } } }, true],
      ["BOM", "\uFEFF" + JSON.stringify({ piKit: { bridge: { autoStart: true } } }), true],
    ] as const) {
      await withAgentDir(settings, async (env) => assert.deepEqual(await loadBridgeConfig(env), { autoStart: expected }, label));
    }

    for (const [label, settings, re] of [
      ["bad JSON", `{ "piKit": { "bridge": { "autoStart": "${SECRET}"`, /Invalid JSON in Pi config file settings\.json/],
      ["array root", [SECRET], /Pi config file settings\.json must contain a JSON object/],
      ["bad piKit", { piKit: [SECRET] }, /settings\.json: 'piKit' must be an object/],
      ["bad bridge", { piKit: { bridge: SECRET } }, /settings\.json: 'piKit\.bridge' must be an object/],
      ["string", { piKit: { bridge: { autoStart: SECRET } } }, /piKit\.bridge\.autoStart.*expected a boolean/],
      ["number", { piKit: { bridge: { autoStart: 1 } } }, /piKit\.bridge\.autoStart.*expected a boolean/],
      ["null", { piKit: { bridge: { autoStart: null } } }, /piKit\.bridge\.autoStart.*expected a boolean/],
    ] as const) {
      await withAgentDir(settings, async (env) => {
        await assert.rejects(() => loadBridgeConfig(env), (err: unknown) => {
          assert.ok(err instanceof Error && re.test(err.message) && !err.message.includes(SECRET), label);
          return true;
        });
      });
    }

    await withTempDir("pi-bridge-ws-", async (workDir) => {
      const prevCwd = process.cwd();
      try {
        await mkdir(path.join(workDir, ".pi"), { recursive: true });
        await writeFile(path.join(workDir, ".pi", "settings.json"), JSON.stringify({ piKit: { bridge: { autoStart: true } } }), "utf8");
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
        process.chdir(prevCwd);
      }
    });
  });
});

describe("Phase 6b: remote-bridge unit tests", () => {
  it("enforces 0o700/0o600 permissions, host modes, /bridge commands, dead-socket filtering, and multi-window routing", async () => {
    await withTempDir("pi-b6b-unit-route-", async (root) => {
      const socketDir = path.join(root, "sock");
      for (const mode of ["rpc", "json", "print"] as const) {
        const h = createUnitBridgeHarness({ socketDir, cwd: root, autoStart: true, mode });
        await h.controller.onSessionStart(h.ctx);
        assert.equal(h.controller.getState().listening, false, `${mode} must not autoStart`);
        if (mode !== "rpc") {
          await h.runBridgeCommand("on");
          assert.equal(h.controller.getState().listening, false, `${mode} must reject /bridge on`);
        }
        await h.controller.onSessionShutdown();
      }

      const tui = createUnitBridgeHarness({ socketDir, cwd: root, autoStart: true, mode: "tui" });
      try {
        await tui.controller.onSessionStart(tui.ctx);
        const st = tui.controller.getState();
        assert.ok(st.listening && st.socketPath && existsSync(st.socketPath));
        assert.equal((await stat(socketDir)).mode & 0o777, 0o700);
        assert.equal((await stat(st.socketPath)).mode & 0o777, 0o600);
        assert.deepEqual(tui.statuses.at(-1), { key: BRIDGE_STATUS_KEY, text: "BRIDGE" });

        await tui.runBridgeCommand("off");
        assert.equal(existsSync(st.socketPath), false);
        assert.deepEqual(tui.statuses.at(-1), { key: BRIDGE_STATUS_KEY, text: undefined });
        await tui.runBridgeCommand("on bad/name");
        assert.equal(tui.controller.getState().listening, false);

        await tui.runBridgeCommand("on worker_1");
        assert.deepEqual(tui.statuses.at(-1), { key: BRIDGE_STATUS_KEY, text: "BRIDGE:worker_1" });
        const [disc] = await listBridges({ socketDir });
        assert.equal(disc?.name, "worker_1");
        assert.equal(disc?.model, "mock/mock-model");
        assert.equal(disc?.busy, false);
        assert.equal(disc?.activeTaskId, null);
      } finally {
        await tui.controller.onSessionShutdown();
      }

      const [repoA, repoALink, repoB] = ["repo-a", "repo-a-link", "repo-b"].map((d) => path.join(root, d)) as [string, string, string];
      await Promise.all([mkdir(repoA), mkdir(repoB)]);
      await symlink(repoA, repoALink);
      await writeFile(path.join(socketDir, "b-dead0001.sock"), "stale", "utf8");

      const [h1, h2, h3] = [
        createUnitBridgeHarness({ socketDir, cwd: repoA }),
        createUnitBridgeHarness({ socketDir, cwd: repoA }),
        createUnitBridgeHarness({ socketDir, cwd: repoB }),
      ];
      try {
        await h1.runBridgeCommand("on same-name");
        await h2.runBridgeCommand("on same-name");
        await h3.runBridgeCommand("on unique-b");
        assert.equal((await listBridges({ socketDir })).length, 3);
        assert.equal((await listBridges({ socketDir, cwd: repoALink })).length, 2);
        assert.equal((await resolveBridgeTarget({ socketDir, cwd: repoB })).bridgeId, h3.controller.getState().bridgeId);
        await assert.rejects(
          () => resolveBridgeTarget({ socketDir, cwd: repoALink }),
          (err: unknown) => {
            assert.ok(err instanceof BridgeClientError && err.code === "AMBIGUOUS_TARGET");
            assert.ok(err.message.includes(h1.controller.getState().bridgeId!));
            assert.ok(err.message.includes(h2.controller.getState().bridgeId!));
            assert.ok(err.message.includes("inTmux=") && err.message.includes("busy="));
            return true;
          },
        );
        await expectBridgeError(() => resolveBridgeTarget({ socketDir, target: "same-name" }), "AMBIGUOUS_TARGET");
        const h1Id = h1.controller.getState().bridgeId!;
        assert.equal((await resolveBridgeTarget({ socketDir, target: h1Id })).bridgeId, h1Id);
        await expectBridgeError(
          () => resolveBridgeTarget({ socketDir, cwd: path.join(root, "missing") }),
          "BRIDGE_NOT_FOUND",
          /\/bridge on/,
        );
      } finally {
        await Promise.all([h1, h2, h3].map((h) => h.controller.onSessionShutdown()));
      }
    });
  });

  it("validates pre-start gates, concurrent starts, 2 MiB framing, __dispatch nonces, long-poll, cache-20, and byte caps", async () => {
    await withTempDir("pi-b6b-unit-proto-", async (root) => {
      const socketDir = path.join(root, "sock");
      const h = createUnitBridgeHarness({ socketDir, cwd: root, startTimeoutMs: 500 });
      try {
        await h.runBridgeCommand("on proto");
        const sockPath = h.controller.getState().socketPath!;

        for (const bad of [
          "/plan status", "/plan on", "/bridge off", "/bridge __dispatch fake", "/tasks", "/model", "/reload",
          "/goal", "/goal status", "/goal stop", "/skill:", "   /plan status",
        ]) {
          await expectBridgeError(() => h.start(bad), "UNSUPPORTED_COMMAND", undefined, bad);
        }
        assert.equal(h.sentUserMessages.length, 0);
        await expectBridgeError(() => h.start("/goal --max-turns 0 fix"), "INVALID_PARAMS");
        await expectBridgeError(() => h.start("   "), "INVALID_PARAMS");
        await expectBridgeError(
          () => sendBridgeRequest(sockPath, { type: "start", task: "hi", mode: "steer" } as unknown as { type: "start"; task: string }),
          "INVALID_PARAMS",
        );

        h.state.plan.active = true;
        await expectBridgeError(() => h.start("  /goal blocked"), "PLAN_MODE_ACTIVE");
        h.state.plan.active = false;
        h.setModel(undefined);
        await expectBridgeError(() => h.start("hi"), "NO_MODEL");
        h.setModel({ provider: "mock", id: "mock-model" });
        h.state.goal.active = true;
        h.state.goal.phase = "waiting_bg";
        await expectBridgeError(() => h.start("hi"), "BUSY");
        h.state.goal.active = false;
        h.state.goal.phase = "idle";

        // Concurrent start serialization + leading whitespace trimming.
        const [r1, r2] = await Promise.allSettled([h.start("   /skill:demo arg1"), h.start("   /goal do --max-turns 2")]);
        const won = [r1, r2].find((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof startBridgeTask>>> => r.status === "fulfilled");
        const lost = [r1, r2].find((r): r is PromiseRejectedResult => r.status === "rejected");
        assert.ok(won && lost && lost.reason instanceof BridgeClientError && lost.reason.code === "BUSY");
        assert.equal(h.sentUserMessages.length, 1);
        const wonContent = h.sentUserMessages[0]!.content as string;
        assert.ok(wonContent.startsWith("/"));
        assert.deepEqual(h.sentUserMessages[0]!.options, { expandPromptTemplates: true });
        if (wonContent.startsWith("/goal ")) {
          Object.assign(h.state.goal, { active: true, goalRunId: "g-race", status: "active", phase: "running" });
          await h.startRunForLastPrompt({ goalRunId: "g-race" });
          await h.emitAssistant("done");
          Object.assign(h.state.goal, { active: false, status: "completed", phase: "idle" });
        } else {
          await h.startRunForLastPrompt();
          await h.emitAssistant("done");
        }
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        assert.equal((await h.wait(won.value.taskId)).status, "completed");

        // 2 MiB continuous frame without '\n'.
        const oversize = await new Promise<string>((resolve, reject) => {
          const s = net.createConnection(sockPath);
          let buf = "";
          s.on("data", (c: Buffer) => { buf += c.toString("utf8"); });
          s.once("error", reject);
          s.once("close", () => resolve(buf));
          s.once("connect", () => s.write("a".repeat(MAX_BRIDGE_REQUEST_BYTES + 16)));
        });
        assert.equal((JSON.parse(oversize.trim()) as { error?: { code?: string } }).error?.code, "REQUEST_TOO_LARGE");

        // Start timeout (short-timeout harness) + __dispatch nonce replay / invalidation.
        const fastDir = path.join(root, "sock-timeout");
        const hTimeout = createUnitBridgeHarness({ socketDir: fastDir, cwd: root, startTimeoutMs: 80 });
        try {
          await hTimeout.runBridgeCommand("on to");
          const stalled = await hTimeout.start("never starts");
          const stalledRes = (await hTimeout.wait(stalled.taskId)) as BridgeTaskResult;
          assert.equal(stalledRes.status, "failed");
          assert.match(stalledRes.error ?? "", /within timeout/i);
        } finally {
          await hTimeout.controller.onSessionShutdown();
        }
        const consumedDispatch = h.dispatchArgs.at(-1)!;
        const sentBefore = h.sentUserMessages.length;
        await h.runBridgeCommand(consumedDispatch);
        await h.runBridgeCommand("__dispatch invalid-nonce");
        assert.equal(h.sentUserMessages.length, sentBefore);
        h.setDeferDispatch(true);
        const defCancel = await h.start("cancelled before dispatch");
        const cancelDispatch = h.dispatchArgs.at(-1)!;
        assert.equal((await h.cancel(defCancel.taskId)).status, "cancelled");
        h.setDeferDispatch(false);
        await h.runBridgeCommand(cancelDispatch);
        assert.equal(h.sentUserMessages.length, sentBefore);

        // Long-poll timeout, AbortSignal disconnect isolation, decideWake(false), byte caps, cache cap 20.
        const st = await h.start("bg no-wake");
        h.setIdle(false);
        await h.startRunForLastPrompt();
        await h.emit("tool_execution_start", { toolCallId: "tc-1", toolName: "bash", args: {} });
        const bgRec = h.publishFakeBgTask({ id: "bg-nw-1", bridgeTaskId: st.taskId, command: "sleep 1" });
        await h.emit("tool_execution_end", { toolCallId: "tc-1", toolName: "bash", result: {}, isError: false });
        await h.emitAssistant("中文摘要测试".repeat(2000), {
          usage: { input: 10, output: 20, cacheRead: 3, cacheWrite: 4, totalTokens: 37, cost: { total: 0.01 } },
        });
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);

        const snap = await h.wait(st.taskId, { timeoutMs: 50 });
        assert.equal(snap.status, "running");
        if (snap.status === "running") assert.deepEqual([snap.turns, snap.toolCalls, snap.lastTool], [1, 1, "bash"]);
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 25);
        await expectBridgeError(() => h.wait(st.taskId, { signal: ac.signal }), "ABORTED");
        assert.equal(h.controller.getState().activeTaskId, st.taskId);

        h.state.bgTasks.get("bg-nw-1")!.status = "completed";
        h.controller.onBgTaskComplete(
          { task: { ...bgRec, status: "completed", exitCode: 0 }, tailPreview: emptyTail },
          false,
          { customType: "bg-task-done", content: "[bg-task-done] bg-nw-1", display: true, details: { taskId: "bg-nw-1" } },
        );
        const done = (await h.wait(st.taskId)) as BridgeTaskResult;
        assert.equal(done.status, "completed");
        assert.ok(Buffer.byteLength(done.finalSummary, "utf8") <= FINAL_SUMMARY_MAX_BYTES);
        assert.equal(done.usage.totalTokens, 37);
        assert.equal(done.usage.cost, 0.01);
        assert.equal(done.changedFiles, undefined);

        const ids: string[] = [];
        for (let i = 0; i < 22; i += 1) {
          const s = await h.start(`batch-${i}`);
          ids.push(s.taskId);
          await h.startRunForLastPrompt();
          await h.emitAssistant(`r-${i}`, i === 21 ? { stopReason: "error", errorMessage: "E".repeat(4000) } : undefined);
          h.controller.onAgentSettled({ aborted: false }, h.ctx);
          await h.wait(s.taskId);
        }
        await expectBridgeError(() => h.wait(ids[0]!), "NOT_FOUND");
        await expectBridgeError(() => h.wait(ids[1]!), "NOT_FOUND");
        const last = (await h.wait(ids[21]!)) as BridgeTaskResult;
        assert.equal(last.status, "failed");
        assert.ok(last.error && Buffer.byteLength(last.error, "utf8") <= ERROR_TEXT_MAX_BYTES);
      } finally {
        await h.controller.onSessionShutdown();
      }
    });
  });

  it("handles pre-start /goal cleanup, slow/failing/mid-cleanup killTask, P1-A/B mid-cancel & goal-wake, and pending-wake reclaim", async () => {
    await withTempDir("pi-b6b-unit-cancel-", async (root) => {
      const socketDir = path.join(root, "sock");
      let goalSeq = 0;
      let killMode: "ok" | "slow" | "drain" | "throw" | "not_ok" | "still_running" = "ok";
      let customKill: ((bgId: string) => Promise<{ ok: boolean; alreadyFinished: boolean; reason?: string }>) | undefined;
      let killCalls = 0;
      let killDone = false;
      let drainTaskId = "";
      const order: string[] = [];
      let releaseKill = Promise.withResolvers<void>();
      let killStarted = Promise.withResolvers<void>();

      const h = createUnitBridgeHarness({
        socketDir, cwd: root, startTimeoutMs: 80,
        onSendUserMessage: (content) => {
          if (typeof content === "string" && content.startsWith("/goal ")) {
            goalSeq += 1;
            Object.assign(h.state.goal, { active: true, goalRunId: `goal-u-${goalSeq}`, status: "active", phase: "starting", usedTurns: 0 });
          }
        },
        killTask: async (bgId) => {
          killCalls += 1;
          order.push(`kill-start:${bgId}`);
          if (customKill) return customKill(bgId);
          if (killMode === "throw") throw new Error("EPERM killing process group");
          if (killMode === "not_ok") return { ok: false, alreadyFinished: false };
          if (killMode === "still_running") return { ok: true, alreadyFinished: false };
          if (killMode === "slow") {
            killStarted.resolve();
            await releaseKill.promise;
          } else if (killMode === "drain" && bgId === "bg-s1") {
            await sleep(30);
            h.publishFakeBgTask({ id: "bg-s2", bridgeTaskId: drainTaskId });
          }
          killDone = true;
          const rec = h.state.bgTasks.get(bgId);
          if (rec) rec.status = "cancelled";
          return { ok: true, alreadyFinished: false };
        },
      });
      const origAbort = h.ctx.abort.bind(h.ctx);
      h.ctx.abort = () => { order.push("abort"); origAbort(); };

      const enterBgWait = async (taskText: string, bgId: string, opts?: { goal?: boolean; reply?: string }) => {
        const st = await h.start(taskText);
        const goalRunId = opts?.goal ? h.state.goal.goalRunId! : undefined;
        if (goalRunId) h.state.goal.phase = "running";
        h.setIdle(false);
        await h.startRunForLastPrompt(goalRunId ? { goalRunId } : undefined);
        const rec = h.publishFakeBgTask({ id: bgId, bridgeTaskId: st.taskId, ...(goalRunId ? { goalRunId } : {}) });
        if (opts?.reply) await h.emitAssistant(opts.reply);
        if (goalRunId) h.state.goal.phase = "waiting_bg";
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        return { st, rec };
      };

      try {
        await h.runBridgeCommand("on cancel");

        // 1) Pre-start /goal cancel + startTimeout clear state.goal.active; streaming steer/followUp & foreign goal stay isolated.
        const gCancel = await h.start("/goal\nCancel before start");
        assert.equal(h.sentUserMessages.at(-1)?.content, "/goal Cancel before start");
        assert.equal(h.state.goal.active, true);
        assert.equal((await h.cancel(gCancel.taskId)).status, "cancelled");
        assert.equal(h.state.goal.active, false);

        const gTimeout = await h.start("/goal\tTimeout before start");
        assert.equal(h.sentUserMessages.at(-1)?.content, "/goal Timeout before start");
        assert.equal((await h.wait(gTimeout.taskId)).status, "failed");
        assert.equal(h.state.goal.active, false);

        h.setIdle(false);
        await h.emit("input", { type: "input", text: "run tests", source: "interactive", streamingBehavior: "steer" });
        await h.emit("input", { type: "input", text: "run tests", source: "rpc", streamingBehavior: "followUp" });
        h.setIdle(true);
        const afterSteer = await h.start("run tests");
        await h.startRunForLastPrompt();
        await h.emitAssistant("AFTER_STEER_OK");
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        assert.equal(((await h.wait(afterSteer.taskId)) as BridgeTaskResult).finalSummary, "AFTER_STEER_OK");

        const normal = await h.start("  /skill:demo\nbody");
        assert.equal(h.sentUserMessages.at(-1)?.content, "/skill:demo body");
        Object.assign(h.state.goal, { active: true, goalRunId: "manual-99", status: "active" });
        await h.startRunForLastPrompt();
        await h.emitAssistant("NORMAL_OK");
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        assert.equal(((await h.wait(normal.taskId)) as BridgeTaskResult).finalSummary, "NORMAL_OK");
        Object.assign(h.state.goal, { active: false, goalRunId: null });

        // 2a) /goal waiting_bg slow killTask holds settlement against sync onGoalTerminal & makes duplicate cancel idempotent.
        killMode = "slow";
        killCalls = 0;
        killDone = false;
        releaseKill = Promise.withResolvers<void>();
        killStarted = Promise.withResolvers<void>();
        const { st: gSlow } = await enterBgWait("/goal run long bg --max-turns 3", "bg-goal-slow", { goal: true });
        let goalSettledEarly = false;
        const waitGoalSlow = h.wait(gSlow.taskId).then((r) => {
          if (!killDone) goalSettledEarly = true;
          return r;
        });
        const cancelGoal1 = h.cancel(gSlow.taskId);
        await killStarted.promise;
        assert.equal((await h.cancel(gSlow.taskId)).status, "cancelling");
        releaseKill.resolve();
        assert.equal((await cancelGoal1).status, "cancelled");
        assert.equal((await waitGoalSlow).status, "cancelled");
        assert.equal(goalSettledEarly, false, "wait must not settle via onGoalTerminal before killTask finishes");
        assert.equal(killCalls, 1, "duplicate cancel must not invoke killTask twice");
        assert.equal(h.state.goal.active, false);

        // 2b) P1-A: while slow killTask awaits bg-mid-2, message_end never aborts unrelated runs,
        // while stale idle bg-task-done(bg-mid-1) is still intercepted at before_agent_start.
        killMode = "slow";
        releaseKill = Promise.withResolvers<void>();
        killStarted = Promise.withResolvers<void>();
        const tMid = await h.start("two bg jobs");
        h.setIdle(false);
        await h.startRunForLastPrompt();
        const bg1 = h.publishFakeBgTask({ id: "bg-mid-1", bridgeTaskId: tMid.taskId });
        h.publishFakeBgTask({ id: "bg-mid-2", bridgeTaskId: tMid.taskId });
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        h.state.bgTasks.get("bg-mid-1")!.status = "completed";
        h.controller.onBgTaskComplete(
          { task: { ...bg1, status: "completed", exitCode: 0 }, tailPreview: emptyTail },
          true,
          { customType: "bg-task-done", content: "[bg-task-done] bg-mid-1", display: true, details: { taskId: "bg-mid-1" } },
        );

        const cancelMid = h.cancel(tMid.taskId);
        await killStarted.promise;
        const abortsBefore = h.getAbortCalls();
        await h.emit("message_end", {
          type: "message_end",
          message: { customType: "bg-task-done", details: { taskId: "bg-mid-1" } },
        });
        assert.equal(h.getAbortCalls(), abortsBefore, "message_end must never abort runs for bg-task-done");
        assert.equal(h.state.bridgeAbortKind, "none");
        assert.equal(
          h.controller.interceptStaleBeforeAgentStart(
            { type: "before_agent_start", messageType: "custom", message: { customType: "bg-task-done", details: { taskId: "bg-mid-1" } } },
            h.ctx,
          ),
          true,
        );
        assert.equal(h.getAbortCalls(), abortsBefore + 1);
        assert.equal(h.state.bridgeAbortKind, "stale_run");
        assert.equal(h.state.currentRunBridgeTaskId, null);
        h.state.bridgeAbortKind = "none";
        releaseKill.resolve();
        assert.equal((await cancelMid).status, "cancelled");
        assert.equal((await h.wait(tMid.taskId)).status, "cancelled");

        // 3) Streaming cancel aborts BEFORE killTask and drains mid-cleanup newly published bg-s2.
        killMode = "drain";
        order.length = 0;
        const tStream = await h.start("stream bg");
        drainTaskId = tStream.taskId;
        h.setIdle(false);
        await h.startRunForLastPrompt();
        h.publishFakeBgTask({ id: "bg-s1", bridgeTaskId: tStream.taskId });
        const waitStream = h.wait(tStream.taskId);
        assert.equal((await h.cancel(tStream.taskId)).status, "cancelling");
        assert.equal(order[0], "abort");
        assert.ok(h.killedBgIds.includes("bg-s1") && h.killedBgIds.includes("bg-s2"));
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: true }, h.ctx);
        assert.equal((await waitStream).status, "cancelled");

        // 4) P2-2: killTask failures return CANCEL_FAILED without settling (idle & streaming) and allow retry.
        killMode = "throw";
        const { st: tFail } = await enterBgWait("stubborn bg", "bg-stub");
        await expectBridgeError(() => h.cancel(tFail.taskId), "CANCEL_FAILED", /EPERM/);
        assert.equal(h.state.bgTasks.get("bg-stub")?.status, "running");
        assert.equal((await h.wait(tFail.taskId, { timeoutMs: 40 })).status, "running");
        killMode = "not_ok";
        await expectBridgeError(() => h.cancel(tFail.taskId), "CANCEL_FAILED");
        killMode = "still_running";
        await expectBridgeError(() => h.cancel(tFail.taskId), "CANCEL_FAILED", /still running/);
        assert.equal(h.state.bgTasks.get("bg-stub")?.status, "running");
        killMode = "ok";
        assert.equal((await h.cancel(tFail.taskId)).status, "cancelled");
        assert.equal(h.state.bgTasks.get("bg-stub")?.status, "cancelled");
        assert.equal((await h.wait(tFail.taskId)).status, "cancelled");

        killMode = "throw";
        const tFailStream = await h.start("streaming stubborn");
        h.setIdle(false);
        await h.startRunForLastPrompt();
        h.publishFakeBgTask({ id: "bg-stub-2", bridgeTaskId: tFailStream.taskId });
        await expectBridgeError(() => h.cancel(tFailStream.taskId), "CANCEL_FAILED");
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: true }, h.ctx);
        assert.equal(h.controller.getState().activeTaskId, tFailStream.taskId);
        killMode = "ok";
        assert.equal((await h.cancel(tFailStream.taskId)).status, "cancelled");
        assert.equal((await h.wait(tFailStream.taskId)).status, "cancelled");

        // CANCEL_FAILED followed by stubborn bg naturally exiting must return "drop" and settle failed (never wedge).
        killMode = "throw";
        const { st: tFailNat, rec: rStubNat } = await enterBgWait("natural exit after cancel fail", "bg-stub-nat");
        await expectBridgeError(() => h.cancel(tFailNat.taskId), "CANCEL_FAILED");
        h.state.bgTasks.get("bg-stub-nat")!.status = "completed";
        const natDisp = h.controller.onBgTaskComplete(
          { task: { ...rStubNat, status: "completed", exitCode: 0 }, tailPreview: emptyTail },
          true,
          { customType: "bg-task-done", content: "stub done", display: true, details: { taskId: "bg-stub-nat" } },
          h.ctx,
        );
        assert.equal(natDisp, "drop");
        assert.equal((await h.wait(tFailNat.taskId)).status, "failed");
        killMode = "ok";

        // 5) P1-B: cancelled running/waiting_bg /goal intercepts deferred goal-wake, AND pre-start cancel consumes token.status="done".
        const { st: gWaitCancel } = await enterBgWait("/goal P1-B waiting wake --max-turns 3", "bg-p1b-w", { goal: true });
        const gWaitId = h.state.goal.goalRunId!;
        assert.equal((await h.cancel(gWaitCancel.taskId)).status, "cancelled");
        const abortsBeforeWake = h.getAbortCalls();
        assert.equal(
          h.controller.interceptStaleBeforeAgentStart(
            { type: "before_agent_start", messageType: "custom", message: { customType: GOAL_WAKE_MESSAGE_TYPE, details: { goalRunId: gWaitId } } },
            h.ctx,
          ),
          true,
        );
        assert.equal(h.getAbortCalls(), abortsBeforeWake + 1);
        assert.equal(h.state.bridgeAbortKind, "stale_run");
        h.state.bridgeAbortKind = "none";

        const gP1b = await h.start("/goal P1-B cancel pre-start --max-turns 2");
        const gId = h.state.goal.goalRunId!;
        assert.equal((await h.cancel(gP1b.taskId)).status, "cancelled");
        h.runInLastSendContext(() => {
          const abortsBeforeStart = h.getAbortCalls();
          assert.equal(
            h.controller.interceptStaleBeforeAgentStart(
              { type: "before_agent_start", messageType: "custom", message: { customType: GOAL_START_MESSAGE_TYPE, details: { goalRunId: gId } } },
              h.ctx,
            ),
            true,
          );
          assert.equal(h.getAbortCalls(), abortsBeforeStart + 1);
          assert.equal(h.state.bridgeAbortKind, "stale_run");
          h.state.bridgeAbortKind = "none";
          assert.equal(
            h.controller.interceptStaleBeforeAgentStart(
              { type: "before_agent_start", messageType: "custom", message: { customType: GOAL_START_MESSAGE_TYPE, details: { goalRunId: "manual-fresh" } } },
              h.ctx,
            ),
            false,
            "later manual /goal in inherited ALS must not be aborted",
          );
        });

        // 6) Deferred bg wake (unit): bg finishing during unrelated run defers (no mid-run reclaim), then dispatches
        // via /bridge __wake after host idle, persists Stage 2 bg, and ignores spoofed/foreign/unsent/no-wake/goal wakes.
        const makeBgMsg = (bgId: string) => ({
          customType: "bg-task-done",
          content: `[bg-task-done] ${bgId}`,
          display: true,
          details: { taskId: bgId },
        });
        const { st: tRec, rec: rBg1 } = await enterBgWait("deferred stage 1", "bg-rec-1", { reply: "waiting" });
        h.setIdle(false);
        await h.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "progress?" });
        await h.emit("message_end", { type: "message_end", message: makeBgMsg("bg-foreign") });
        assert.equal(h.state.currentRunBridgeTaskId, null);
        await h.emit("tool_execution_start", { toolCallId: "u-tc", toolName: "read", args: {} });
        await h.emitAssistant("User side-chat reply.");

        // bg-rec-1 completes while manual run is active -> must defer locally, NOT reclaim manual run.
        h.state.bgTasks.get("bg-rec-1")!.status = "completed";
        const deferDisp = h.controller.onBgTaskComplete(
          { task: { ...rBg1, status: "completed", exitCode: 0 }, tailPreview: emptyTail },
          true,
          makeBgMsg("bg-rec-1"),
          h.ctx,
        );
        assert.equal(deferDisp, "defer");
        assert.equal(h.state.currentRunBridgeTaskId, null, "deferred bg must not reclaim manual run");
        // Spoofed/unsent before_agent_start, message_end, and /bridge __wake bogusnonce must NOT consume or claim a deferred wake.
        const msgsBeforeSpoof = h.sentMessages.length;
        await h.emit("before_agent_start", { type: "before_agent_start", messageType: "custom", message: makeBgMsg("bg-rec-1") });
        assert.equal(h.state.currentRunBridgeTaskId, null, "unsent deferred bg must not claim before_agent_start");
        await h.emit("message_end", { type: "message_end", message: makeBgMsg("bg-rec-1") });
        await h.runBridgeCommand("__wake bogusnonce");
        assert.equal(h.sentMessages.length, msgsBeforeSpoof);
        assert.equal(h.controller.hasPendingBgWake(), true);

        // Busy handoff back-off: if host becomes busy again before __wake runs, dispatchDeferredWake preserves deferred wake
        // and recovers cleanly when the next run settles.
        h.setDeferDispatch(true);
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        const busyWakeCmd = h.dispatchArgs.at(-1)!;
        assert.ok(busyWakeCmd.startsWith("__wake "));
        h.setIdle(false);
        await h.runBridgeCommand(busyWakeCmd);
        assert.equal(h.sentMessages.length, msgsBeforeSpoof, "busy __wake must back off without sending");
        assert.equal(h.controller.hasPendingBgWake(), true);
        h.setDeferDispatch(false);

        // Manual run finishes -> onAgentSettled dispatches /bridge __wake -> pi.sendMessage -> independent run claims & spawns Stage 2.
        const sentBeforeWake = h.sentMessages.length;
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        assert.equal(h.sentMessages.length, sentBeforeWake + 1, "__wake must submit deferred bg-task-done");
        assert.equal(h.sentMessages.at(-1)?.msg?.details?.taskId, "bg-rec-1");
        assert.equal(h.controller.hasPendingBgWake(), true);

        h.setIdle(false);
        await h.emit("before_agent_start", { type: "before_agent_start", messageType: "custom", message: makeBgMsg("bg-rec-1") });
        assert.equal(h.state.currentRunBridgeTaskId, tRec.taskId);
        await h.emit("message_end", { type: "message_end", message: makeBgMsg("bg-rec-1") });
        await h.emit("tool_execution_start", { toolCallId: "s2-tc", toolName: "bash", args: {} });
        const rBgStage2 = h.publishFakeBgTask({ id: "bg-rec-s2", bridgeTaskId: h.state.currentRunBridgeTaskId! });
        await h.emitAssistant("Stage 2 running.");
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        const midSnap = await h.wait(tRec.taskId, { timeoutMs: 40 });
        assert.equal(midSnap.status, "running");
        if (midSnap.status === "running") assert.equal(midSnap.toolCalls, 1);

        h.state.bgTasks.get("bg-rec-s2")!.status = "completed";
        const sentBeforeS2 = h.sentMessages.length;
        const sendDisp = h.controller.onBgTaskComplete(
          { task: { ...rBgStage2, status: "completed", exitCode: 0 }, tailPreview: emptyTail },
          true,
          makeBgMsg("bg-rec-s2"),
          h.ctx,
        );
        assert.equal(sendDisp, "defer");
        assert.equal(h.sentMessages.length, sentBeforeS2 + 1, "idle completion must dispatch via __wake");
        assert.equal(h.sentMessages.at(-1)?.msg?.details?.taskId, "bg-rec-s2");
        h.setIdle(false);
        await h.emit("before_agent_start", { type: "before_agent_start", messageType: "custom", message: makeBgMsg("bg-rec-s2") });
        await h.emit("message_end", { type: "message_end", message: makeBgMsg("bg-rec-s2") });
        await h.emitAssistant("DEFERRED_WAKE_DONE");
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        const recRes = (await h.wait(tRec.taskId)) as BridgeTaskResult;
        assert.deepEqual([recRes.status, recRes.finalSummary, recRes.toolCalls], ["completed", "DEFERRED_WAKE_DONE", 1]);

        // Handoff window (unit): cancel, session_tree, and /bridge off before __wake runs invalidate nonce with 0 sendMessage calls.
        for (const mode of ["cancel", "branch", "off"] as const) {
          const { st: hwTask, rec: hwBg } = await enterBgWait(`handoff-${mode}`, `bg-hw-${mode}`);
          h.setIdle(false);
          h.state.bgTasks.get(`bg-hw-${mode}`)!.status = "completed";
          assert.equal(
            h.controller.onBgTaskComplete(
              { task: { ...hwBg, status: "completed", exitCode: 0 }, tailPreview: emptyTail },
              true,
              makeBgMsg(`bg-hw-${mode}`),
              h.ctx,
            ),
            "defer",
          );
          h.setDeferDispatch(true);
          h.setIdle(true);
          h.controller.onAgentSettled({ aborted: false }, h.ctx);
          const wakeCmd = h.dispatchArgs.at(-1)!;
          assert.ok(wakeCmd.startsWith("__wake "));
          const msgsBefore = h.sentMessages.length;
          if (mode === "cancel") {
            assert.equal((await h.cancel(hwTask.taskId)).status, "cancelled");
          } else if (mode === "branch") {
            h.state.branchEpoch += 1;
            h.controller.onSessionTree(h.ctx);
            assert.equal((await h.wait(hwTask.taskId)).status, "cancelled");
          } else {
            const offErr = expectBridgeError(() => h.wait(hwTask.taskId), "BRIDGE_CLOSED");
            await sleep(20);
            await h.runBridgeCommand("off");
            await offErr;
          }
          h.setDeferDispatch(false);
          await h.runBridgeCommand(wakeCmd);
          assert.equal(h.sentMessages.length, msgsBefore, `${mode} before __wake must emit 0 sendMessage calls`);
          if (mode === "off") await h.runBridgeCommand("on cancel");
        }

        // P1-3 (unit): unrelated manual run aborted while bg1 is deferred AND bg2 is still running preserves bg1.
        {
          const { st: tDual, rec: d1 } = await enterBgWait("dual-abort-preserve", "bg-d1", { reply: "w" });
          const d2 = h.publishFakeBgTask({ id: "bg-d2", bridgeTaskId: tDual.taskId });
          h.setIdle(false);
          h.state.bgTasks.get("bg-d1")!.status = "completed";
          assert.equal(h.controller.onBgTaskComplete({ task: { ...d1, status: "completed", exitCode: 0 }, tailPreview: emptyTail }, true, makeBgMsg("bg-d1"), h.ctx), "defer");
          h.setIdle(true);
          h.controller.onAgentSettled({ aborted: true }, h.ctx);
          assert.equal((await h.wait(tDual.taskId, { timeoutMs: 30 })).status, "running");
          assert.equal(h.controller.hasPendingBgWake(), true, "deferred bg1 must survive while bg2 is still running");

          // bg2 finishes while idle -> __wake dispatches preserved bg1 first (FIFO), then drains bg2 after bg1 settles!
          const beforeDualSend = h.sentMessages.length;
          h.state.bgTasks.get("bg-d2")!.status = "completed";
          assert.equal(h.controller.onBgTaskComplete({ task: { ...d2, status: "completed", exitCode: 0 }, tailPreview: emptyTail }, true, makeBgMsg("bg-d2"), h.ctx), "defer");
          assert.equal(h.sentMessages.length, beforeDualSend + 1);
          assert.equal(h.sentMessages.at(-1)?.msg?.details?.taskId, "bg-d1");
          h.setIdle(false);
          await h.emit("before_agent_start", { type: "before_agent_start", messageType: "custom", message: makeBgMsg("bg-d1") });
          await h.emitAssistant("GOT_D1");
          const beforeD2Send = h.sentMessages.length;
          h.setIdle(true);
          h.controller.onAgentSettled({ aborted: false }, h.ctx);
          assert.equal(h.sentMessages.length, beforeD2Send + 1, "bg2 must be dispatched after bg1 run");
          assert.equal(h.sentMessages.at(-1)?.msg?.details?.taskId, "bg-d2");
          h.setIdle(false);
          await h.emit("before_agent_start", { type: "before_agent_start", messageType: "custom", message: makeBgMsg("bg-d2") });
          await h.emitAssistant("GOT_BOTH_D1_D2");
          h.setIdle(true);
          h.controller.onAgentSettled({ aborted: false }, h.ctx);
          assert.equal(((await h.wait(tDual.taskId)) as BridgeTaskResult).finalSummary, "GOT_BOTH_D1_D2");
        }

        // P1-2 (unit): CANCEL_FAILED with an in-run turn wake / idle sent wake AND natural exit during cancelCleanup never wedges.
        {
          const { st: tCfA, rec: cfStubborn } = await enterBgWait("cf-turn", "bg-cf-stub", { reply: "w" });
          const cfTurn = h.publishFakeBgTask({ id: "bg-cf-turn", bridgeTaskId: tCfA.taskId });
          h.setIdle(false);
          h.state.currentRunBridgeTaskId = tCfA.taskId;
          h.state.bgTasks.get("bg-cf-turn")!.status = "completed";
          assert.equal(
            h.controller.onBgTaskComplete({ task: { ...cfTurn, status: "completed", exitCode: 0 }, tailPreview: emptyTail }, true, makeBgMsg("bg-cf-turn"), h.ctx),
            "defer",
          );
          killMode = "throw";
          await expectBridgeError(() => h.cancel(tCfA.taskId), "CANCEL_FAILED");
          killMode = "ok";
          h.setIdle(true);
          h.controller.onAgentSettled({ aborted: true }, h.ctx);
          h.state.bgTasks.get("bg-cf-stub")!.status = "completed";
          assert.equal(h.controller.onBgTaskComplete({ task: { ...cfStubborn, status: "completed", exitCode: 0 }, tailPreview: emptyTail }, true, makeBgMsg("bg-cf-stub"), h.ctx), "drop");
          assert.equal(((await h.wait(tCfA.taskId)) as BridgeTaskResult).status, "failed");

          // Path B: stubborn bg exits naturally DURING cancelCleanup before killOwnedBgTasks returns.
          const { st: tCfB, rec: cfDuring } = await enterBgWait("cf-during", "bg-cf-during", { reply: "w" });
          customKill = async (id) => {
            if (id === "bg-cf-during") {
              h.state.bgTasks.get(id)!.status = "completed";
              h.controller.onBgTaskComplete({ task: { ...cfDuring, status: "completed", exitCode: 0 }, tailPreview: emptyTail }, true, makeBgMsg(id), h.ctx);
              return { ok: false, alreadyFinished: false, reason: "EPERM" };
            }
            return { ok: true, alreadyFinished: false };
          };
          try {
            await expectBridgeError(() => h.cancel(tCfB.taskId), "CANCEL_FAILED");
          } finally {
            customKill = undefined;
          }
          assert.equal(((await h.wait(tCfB.taskId)) as BridgeTaskResult).status, "failed");
        }

        // P1-4 (unit): manual idle /goal stop unblocks deferred normal task; /goal CANCEL_FAILED replaced by manual /goal settles.
        {
          const { st: tGoalBlock, rec: bgGb } = await enterBgWait("goal-block", "bg-gb", { reply: "w" });
          Object.assign(h.state.goal, { active: true, phase: "waiting_bg", goalRunId: "manual-g-1" });
          h.state.bgTasks.get("bg-gb")!.status = "completed";
          assert.equal(h.controller.onBgTaskComplete({ task: { ...bgGb, status: "completed", exitCode: 0 }, tailPreview: emptyTail }, true, makeBgMsg("bg-gb"), h.ctx), "defer");
          const beforeGoalStopSend = h.sentMessages.length;
          Object.assign(h.state.goal, { active: false, phase: "idle", status: "stopped" });
          h.controller.onGoalTerminal(h.state.goal, h.ctx);
          assert.equal(h.sentMessages.length, beforeGoalStopSend + 1, "idle manual /goal stop must wake deferred normal task");
          h.setIdle(false);
          await h.emit("before_agent_start", { type: "before_agent_start", messageType: "custom", message: makeBgMsg("bg-gb") });
          await h.emit("message_end", { type: "message_end", message: makeBgMsg("bg-gb") });
          await h.emitAssistant("UNBLOCKED_BY_GOAL_STOP");
          h.setIdle(true);
          h.controller.onAgentSettled({ aborted: false }, h.ctx);
          assert.equal(((await h.wait(tGoalBlock.taskId)) as BridgeTaskResult).finalSummary, "UNBLOCKED_BY_GOAL_STOP");
          Object.assign(h.state.goal, { active: false, goalRunId: null });

          const { st: tGoalCf, rec: bgGcf } = await enterBgWait("/goal stubborn", "bg-gcf", { goal: true });
          killMode = "throw";
          await expectBridgeError(() => h.cancel(tGoalCf.taskId), "CANCEL_FAILED");
          killMode = "ok";
          Object.assign(h.state.goal, { active: true, phase: "running", goalRunId: "new-manual-g-2" });
          h.setIdle(false);
          h.state.bgTasks.get("bg-gcf")!.status = "completed";
          h.controller.onBgTaskComplete({ task: { ...bgGcf, status: "completed", exitCode: 0 }, tailPreview: emptyTail }, false, makeBgMsg("bg-gcf"), h.ctx);
          Object.assign(h.state.goal, { active: false, phase: "idle", status: "completed" });
          h.setIdle(true);
          h.controller.onAgentSettled({ aborted: false }, h.ctx);
          assert.equal(((await h.wait(tGoalCf.taskId)) as BridgeTaskResult).status, "failed");
          Object.assign(h.state.goal, { active: false, goalRunId: null });
        }

        // P2-1 (unit): scheduleDeferredWake failure fails task instead of wedging.
        {
          const { st: tWakeErr, rec: bgWe } = await enterBgWait("wake-err", "bg-we", { reply: "w" });
          h.setIdle(false);
          h.state.bgTasks.get("bg-we")!.status = "completed";
          assert.equal(h.controller.onBgTaskComplete({ task: { ...bgWe, status: "completed", exitCode: 0 }, tailPreview: emptyTail }, true, makeBgMsg("bg-we"), h.ctx), "defer");
          h.setThrowOnWakeCommand(true);
          try {
            h.setIdle(true);
            h.controller.onAgentSettled({ aborted: false }, h.ctx);
          } finally {
            h.setThrowOnWakeCommand(false);
          }
          const weRes = (await h.wait(tWakeErr.taskId)) as BridgeTaskResult;
          assert.equal(weRes.status, "failed");
          assert.match(weRes.error ?? "", /wake command rejected/);
        }

        // P2-2 (unit): cancelling own run between before_agent_start and message_end keeps bridgeAbortKind="none".
        {
          const { st: tWin, rec: bgWin } = await enterBgWait("narrow-win", "bg-win", { reply: "w" });
          const sentBeforeWin = h.sentMessages.length;
          h.state.bgTasks.get("bg-win")!.status = "completed";
          assert.equal(h.controller.onBgTaskComplete({ task: { ...bgWin, status: "completed", exitCode: 0 }, tailPreview: emptyTail }, true, makeBgMsg("bg-win"), h.ctx), "defer");
          assert.equal(h.sentMessages.length, sentBeforeWin + 1);
          assert.equal(h.sentMessages.at(-1)?.msg?.details?.taskId, "bg-win");
          h.setIdle(false);
          await h.emit("before_agent_start", { type: "before_agent_start", messageType: "custom", message: makeBgMsg("bg-win") });
          assert.equal(h.state.currentRunBridgeTaskId, tWin.taskId);
          assert.equal((await h.cancel(tWin.taskId)).status, "cancelling");
          await h.emit("message_end", { type: "message_end", message: makeBgMsg("bg-win") });
          assert.equal(h.state.bridgeAbortKind, "none", "cancelling own run must not mask aborted=true as cancelled_bg_wake");
          h.setIdle(true);
          h.controller.onAgentSettled({ aborted: true }, h.ctx);
          assert.equal(((await h.wait(tWin.taskId)) as BridgeTaskResult).status, "cancelled");
        }

        // triggerTurn=false & /goal bg-task-done must NOT reclaim unowned run (and side-chat text must not overwrite summary).
        const { st: tNoWake, rec: rBg2 } = await enterBgWait("no-wake", "bg-rec-2", { reply: "Waiting..." });
        h.setIdle(false);
        await h.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "side" });
        h.state.bgTasks.get("bg-rec-2")!.status = "completed";
        h.controller.onBgTaskComplete({ task: { ...rBg2, status: "completed", exitCode: 0 }, tailPreview: emptyTail }, false, makeBgMsg("bg-rec-2"), h.ctx);
        await h.emit("message_end", { type: "message_end", message: makeBgMsg("bg-rec-2") });
        assert.equal(h.state.currentRunBridgeTaskId, null);
        await h.emitAssistant("Side chat answer.");
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        assert.equal(((await h.wait(tNoWake.taskId)) as BridgeTaskResult).finalSummary, "Waiting...");

        const { st: tGoalNoRec, rec: bgGoalIso } = await enterBgWait("/goal stay isolated", "bg-goal-iso", { goal: true });
        h.setIdle(false);
        h.state.currentRunGoalId = null;
        await h.emit("before_agent_start", {
          type: "before_agent_start",
          messageType: "custom",
          message: { customType: "other-ext-job" },
        });
        h.state.bgTasks.get("bg-goal-iso")!.status = "completed";
        h.controller.onBgTaskComplete({ task: { ...bgGoalIso, status: "completed", exitCode: 0 }, tailPreview: emptyTail }, true, makeBgMsg("bg-goal-iso"), h.ctx);
        await h.emit("message_end", { type: "message_end", message: makeBgMsg("bg-goal-iso") });
        assert.equal(h.state.currentRunBridgeTaskId, null, "/goal task must never reclaim unowned run via bg-task-done");
        h.setIdle(true);
        assert.equal((await h.cancel(tGoalNoRec.taskId)).status, "cancelled");
        Object.assign(h.state.goal, { active: false, goalRunId: null });

        // R5-F (unit): turn wake arriving in post-turn_end -> agent_settled handoff gap promotes to idle __wake,
        // does not duplicate, and invalidates cleanly on cancel during the promoted __wake handoff window.
        {
          const tGap = await h.start("gap-handoff");
          h.setIdle(false);
          await h.startRunForLastPrompt();
          const gapBg = h.publishFakeBgTask({ id: "bg-gap-1", bridgeTaskId: tGap.taskId });
          await h.emitAssistant("TURN_DONE_BEFORE_BG");
          // turn_end already passed with no pending wake; bg completes right before agent_settled.
          h.state.bgTasks.get("bg-gap-1")!.status = "completed";
          assert.equal(
            h.controller.onBgTaskComplete({ task: { ...gapBg, status: "completed", exitCode: 0 }, tailPreview: emptyTail }, true, makeBgMsg("bg-gap-1"), h.ctx),
            "defer",
          );
          const sentBeforeGap = h.sentMessages.length;
          h.setIdle(true);
          h.controller.onAgentSettled({ aborted: false }, h.ctx);
          assert.equal(h.sentMessages.length, sentBeforeGap + 1, "handoff gap must promote turn wake to idle __wake");
          assert.equal(h.sentMessages.at(-1)?.msg?.details?.taskId, "bg-gap-1");
          assert.equal((await h.wait(tGap.taskId, { timeoutMs: 30 })).status, "running");

          h.setIdle(false);
          await h.emit("before_agent_start", { type: "before_agent_start", messageType: "custom", message: makeBgMsg("bg-gap-1") });
          await h.emitAssistant("GAP_RECOVERED_OK");
          h.setIdle(true);
          h.controller.onAgentSettled({ aborted: false }, h.ctx);
          const gapRes = (await h.wait(tGap.taskId)) as BridgeTaskResult;
          assert.deepEqual([gapRes.status, gapRes.finalSummary], ["completed", "GAP_RECOVERED_OK"]);
          assert.equal(h.sentMessages.length, sentBeforeGap + 1, "gap wake must not be submitted twice");

          // Cancel before promoted __wake executes emits 0 sendMessage calls.
          const tGapCancel = await h.start("gap-cancel");
          h.setIdle(false);
          await h.startRunForLastPrompt();
          const gapBgC = h.publishFakeBgTask({ id: "bg-gap-c", bridgeTaskId: tGapCancel.taskId });
          await h.emitAssistant("TURN_DONE_BEFORE_CANCEL");
          h.state.bgTasks.get("bg-gap-c")!.status = "completed";
          assert.equal(
            h.controller.onBgTaskComplete({ task: { ...gapBgC, status: "completed", exitCode: 0 }, tailPreview: emptyTail }, true, makeBgMsg("bg-gap-c"), h.ctx),
            "defer",
          );
          h.setDeferDispatch(true);
          h.setIdle(true);
          h.controller.onAgentSettled({ aborted: false }, h.ctx);
          const promotedWakeCmd = h.dispatchArgs.at(-1)!;
          assert.ok(promotedWakeCmd.startsWith("__wake "));
          const msgsBeforeGapCancel = h.sentMessages.length;
          assert.equal((await h.cancel(tGapCancel.taskId)).status, "cancelled");
          h.setDeferDispatch(false);
          await h.runBridgeCommand(promotedWakeCmd);
          assert.equal(h.sentMessages.length, msgsBeforeGapCancel, "cancelled promoted __wake must emit 0 sendMessage calls");
        }

        // /bridge off closes waiters with BRIDGE_CLOSED without aborting live LLM run.
        const abortsBeforeOff = h.getAbortCalls();
        const tOff = await h.start("running when off");
        h.setIdle(false);
        await h.startRunForLastPrompt();
        const offWait = expectBridgeError(() => h.wait(tOff.taskId), "BRIDGE_CLOSED");
        await sleep(25);
        await h.runBridgeCommand("off");
        await offWait;
        assert.equal(h.getAbortCalls(), abortsBeforeOff);
      } finally {
        await h.controller.onSessionShutdown();
      }
    });
  });

  it("wires full extensionDefault: bridgeConfigError notice, P2-1 TUI waiting banner/timer, and P1-C banner/T2/manual-goal survival", async () => {
    await withFakeExtensionHost({ settings: { piKit: { ui: { bell: true }, bridge: { autoStart: "invalid" } } } }, async (host) => {
      assert.ok(host.commands.has("bridge"));
      assert.equal(host.notices.length, 1);
      assert.equal(host.notices[0]!.level, "error");
      assert.match(host.notices[0]!.msg, /piKit\.bridge\.autoStart.*expected a boolean/);
    });

    await withFakeExtensionHost({}, async (host) => {
      await host.commands.get("bridge").handler("on tui-wire", host.ctx);
      const runBgTurn = async (prompt: string, tcId: string, cmd: string, useLastCtx: boolean) => {
        const exec = async () => {
          host.setIdle(false);
          await host.runHandlers("before_agent_start", { messageType: "user", prompt });
          await host.tools.get("bash").execute(tcId, { command: cmd, background: true }, undefined, undefined, host.ctx);
          host.setIdle(true);
          await host.runHandlers("agent_settled", { aborted: false });
        };
        await (useLastCtx ? host.runInLastSendContext(exec) : exec());
      };

      // P2-1: idle cancel clears waiting banner & cumulative timer, but preserves banner if another normal bg task remains.
      const st1 = await startBridgeTask({ task: "bg sleep", socketDir: host.socketDir, cwd: host.root });
      await runBgTurn(host.lastPrompt(), "tc-1", "sleep 30", true);
      assert.match(host.doneLine(), /^• waiting \d{2}:\d{2}/);
      const realNow = Date.now;
      let fakeNow = realNow();
      Date.now = () => fakeNow;
      try {
        assert.equal((await cancelBridgeTask({ taskId: st1.taskId, socketDir: host.socketDir, cwd: host.root })).status, "cancelled");
        assert.equal(host.doneLine(), "");
        fakeNow += 3 * 60 * 1000;
        host.setIdle(false);
        await host.runHandlers("before_agent_start", { messageType: "user", prompt: "quick" });
        host.setIdle(true);
        await host.runHandlers("agent_settled", { aborted: false });
        assert.match(host.doneLine(), /^✓ done \d{2}:\d{2} · 0s$/);
      } finally {
        Date.now = realNow;
      }

      await runBgTurn("manual bg", "tc-other", "sleep 30", false);
      const st2 = await startBridgeTask({ task: "bg sleep 2", socketDir: host.socketDir, cwd: host.root });
      await runBgTurn(host.lastPrompt(), "tc-2", "sleep 30", true);
      assert.equal((await cancelBridgeTask({ taskId: st2.taskId, socketDir: host.socketDir, cwd: host.root })).status, "cancelled");
      assert.match(host.doneLine(), /^• waiting \d{2}:\d{2}/);
    });

    await withFakeExtensionHost({}, async (host) => {
      await host.commands.get("bridge").handler("on r5-no-mask", host.ctx);
      let hostAborts = 0;
      host.ctx.abort = () => { hostAborts += 1; };

      // In-run bg completion during A's own streaming run is held locally (0 sendMessage calls),
      // so cancel(A) drops it cleanly without ever aborting a subsequent manual run, T2, or manual /goal.
      const cancelInRun = async (label: string) => {
        const beforeMsgs = host.sentMessages.length;
        const doneFlag = path.join(host.root, `${label}.done`);
        const st = await startBridgeTask({ task: label, socketDir: host.socketDir, cwd: host.root });
        await host.runInLastSendContext(async () => {
          host.setIdle(false);
          await host.runHandlers("before_agent_start", { messageType: "user", prompt: host.lastPrompt() });
          await host.tools.get("bash").execute(
            `tc-${label}`,
            { command: `printf ok > ${JSON.stringify(doneFlag)}`, background: true },
            undefined,
            undefined,
            host.ctx,
          );
          await waitForCondition(() => existsSync(doneFlag) && !host.hasWidget("bg-tasks"), 4_000);
        });
        assert.equal(host.sentMessages.length, beforeMsgs, `${label}: own-run bg wake must stay local, not queue in Pi`);
        assert.equal((await cancelBridgeTask({ taskId: st.taskId, socketDir: host.socketDir, cwd: host.root })).status, "cancelling");
        host.setIdle(true);
        await host.runHandlers("agent_settled", { aborted: true });
        assert.equal((await waitBridgeTask({ taskId: st.taskId, socketDir: host.socketDir, cwd: host.root })).status, "cancelled");
      };

      await cancelInRun("c1");
      const abortsAfterC1 = hostAborts;
      host.setIdle(false);
      await host.runHandlers("before_agent_start", { messageType: "user", prompt: "manual q" });
      await host.runHandlers("message_end", { message: { role: "assistant", content: [{ type: "text", text: "U_OK" }] } });
      host.setIdle(true);
      await host.runHandlers("agent_settled", { aborted: false });
      assert.equal(hostAborts, abortsAfterC1, "subsequent manual run must not be aborted");
      assert.match(host.doneLine(), /^✓ done \d{2}:\d{2}/);

      // Real user abort is NEVER masked as ✓ done or completed.
      host.setIdle(false);
      await host.runHandlers("before_agent_start", { messageType: "user", prompt: "manual abort" });
      host.setIdle(true);
      await host.runHandlers("agent_settled", { aborted: true });
      assert.equal(host.doneLine(), "", "real aborted run must clear done banner");

      // Subsequent Bridge task T2 and manual /goal both execute cleanly with 0 spurious aborts.
      await cancelInRun("c2");
      const abortsAfterC2 = hostAborts;
      const t2 = await startBridgeTask({ task: "T2", socketDir: host.socketDir, cwd: host.root });
      await host.runInLastSendContext(async () => {
        host.setIdle(false);
        await host.runHandlers("before_agent_start", { messageType: "user", prompt: host.lastPrompt() });
        await host.runHandlers("message_end", { message: { role: "assistant", content: [{ type: "text", text: "T2_OK" }] } });
        host.setIdle(true);
        await host.runHandlers("agent_settled", { aborted: false });
      });
      const t2Res = (await waitBridgeTask({ taskId: t2.taskId, socketDir: host.socketDir, cwd: host.root })) as BridgeTaskResult;
      assert.equal(hostAborts, abortsAfterC2);
      assert.deepEqual([t2Res.status, t2Res.finalSummary, t2Res.turns, t2Res.error], ["completed", "T2_OK", 1, undefined]);

      const beforeGoal = host.sentMessages.length;
      await host.commands.get("goal").handler("Manual goal --max-turns 3", host.ctx);
      const startMsg = host.sentMessages.slice(beforeGoal).find((m) => m.msg?.customType === GOAL_START_MESSAGE_TYPE)!.msg;
      host.setIdle(false);
      await host.runHandlers("before_agent_start", { messageType: "custom", message: startMsg });
      host.setIdle(true);
      await host.runHandlers("agent_settled", { aborted: true });
      assert.equal(host.sentMessages.slice(beforeGoal).some((m) => m.msg?.customType === GOAL_WAKE_MESSAGE_TYPE), false, "real goal abort must not fabricate GOAL_WAKE_MESSAGE_TYPE");
    });

    // TUI deferred-wake suppression: manual run finishing while A has a deferred bg wake must NOT render premature ✓ done
    // or reset cumulative taskStartedAt until A's independent wake finishes.
    await withFakeExtensionHost({}, async (host) => {
      await host.commands.get("bridge").handler("on tui-defer", host.ctx);
      const realNow = Date.now;
      let fakeNow = realNow();
      Date.now = () => fakeNow;
      try {
        const doneFlag = path.join(host.root, "tui-defer.flag");
        const st = await startBridgeTask({ task: "tui defer job", socketDir: host.socketDir, cwd: host.root });
        await host.runInLastSendContext(async () => {
          host.setIdle(false);
          await host.runHandlers("before_agent_start", { messageType: "user", prompt: host.lastPrompt() });
          await host.tools.get("bash").execute(
            "tc-td",
            { command: `sleep 0.15; printf ok > ${JSON.stringify(doneFlag)}`, background: true },
            undefined,
            undefined,
            host.ctx,
          );
          host.setIdle(true);
          await host.runHandlers("agent_settled", { aborted: false });
        });
        assert.match(host.doneLine(), /^• waiting \d{2}:\d{2}/);

        const msgsBeforeManual = host.sentMessages.length;
        host.setIdle(false);
        await host.runHandlers("before_agent_start", { messageType: "user", prompt: "manual side chat" });
        await waitForCondition(() => existsSync(doneFlag) && !host.hasWidget("bg-tasks"), 4_000);
        // Deferred: nothing submitted to Pi while manual run is active.
        assert.equal(host.sentMessages.length, msgsBeforeManual);

        fakeNow += 2 * 60 * 1000;
        host.setIdle(true);
        await host.runHandlers("agent_settled", { aborted: false });
        assert.equal(host.doneLine(), "", "premature ✓ done must be suppressed while deferred wake is pending");
        assert.equal(host.sentMessages.length, msgsBeforeManual + 1, "__wake must emit deferred bg-task-done");

        const wakeMsg = host.sentMessages.at(-1)!.msg;
        host.setIdle(false);
        await host.runHandlers("before_agent_start", { messageType: "custom", message: wakeMsg });
        await host.runHandlers("message_end", { message: wakeMsg });
        await host.runHandlers("message_end", { message: { role: "assistant", content: [{ type: "text", text: "A_DONE" }] } });
        host.setIdle(true);
        await host.runHandlers("agent_settled", { aborted: false });
        assert.match(host.doneLine(), /^✓ done \d{2}:\d{2} · 2m$/, "cumulative duration must survive deferred wake handoff");
        assert.equal(((await waitBridgeTask({ taskId: st.taskId, socketDir: host.socketDir, cwd: host.root })) as BridgeTaskResult).finalSummary, "A_DONE");
      } finally {
        Date.now = realNow;
      }
    });
  });
});

describe("Phase 6b: real Pi RPC E2E", () => {
  it("guards autoStart in RPC, preserves static prompt & tools[], expands leading-space /skill:, and reports git changedFiles", async () => {
    await withRpcBridge(
      {
        autoStart: true, initGit: true,
        extraSkills: { "bridge-probe": "---\nname: bridge-probe\ndescription: Probe\n---\n\nSENTINEL_SKILL_BODY_6B" },
      },
      async ({ server, client, workDir, socketDir, run }) => {
        let sawExpanded = false;
        server.setHandler((req) => {
          const all = getAllUserTexts(req);
          if (all.includes("SENTINEL_SKILL_BODY_6B") && all.includes("EXTRA_ARG")) {
            sawExpanded = true;
            return { type: "text", text: "SKILL_OK" };
          }
          return { type: "text", text: "BASELINE_OK" };
        });

        await client.promptAndSettle("Baseline");
        assert.equal((await listBridges({ socketDir })).length, 0);
        const baseline = server.requests[0]!;
        assert.ok(baseline.systemText.length > 0 && baseline.toolsJson.length > 0);

        await client.sendCommand("/bridge on alpha");
        const [bridge] = await listBridges({ socketDir });
        assert.equal(bridge?.name, "alpha");
        assert.equal((await stat(socketDir)).mode & 0o777, 0o700);
        assert.equal((await stat(bridge!.socketPath)).mode & 0o777, 0o600);

        await writeFile(path.join(workDir, "tracked.txt"), "initial\nmodified\n", "utf8");
        await writeFile(path.join(workDir, "untracked.txt"), "new\n", "utf8");
        const res = await run("   /skill:bridge-probe\nEXTRA_ARG");
        assert.equal(res.status, "completed");
        assert.equal(sawExpanded, true);
        assert.equal(res.finalSummary, "SKILL_OK");
        assert.ok(res.turns >= 1 && res.usage.totalTokens > 0);
        assert.ok(res.changedFiles?.includes("tracked.txt") && res.changedFiles?.includes("untracked.txt"));
        assert.equal(server.requests.at(-1)!.systemText, baseline.systemText);
        assert.equal(server.requests.at(-1)!.toolsJson, baseline.toolsJson);
      },
    );
  });

  it("tracks normal async bash across idle wake, in-run followUp (1 agent_start), and idle/streaming cancel killing OS PIDs", async () => {
    await withRpcBridge({ bridgeName: "bg-worker" }, async ({ server, client, workDir, start, startAndSettle, wait, cancel, run }) => {
      const pidIdle = path.join(workDir, "cancel-idle.pid");
      const pidStream = path.join(workDir, "cancel-stream.pid");
      const streamEntered = Promise.withResolvers<void>();
      const releaseStream = Promise.withResolvers<void>();
      let mode = "";
      let step = 0;

      server.setHandler(async (req) => {
        const all = getAllUserTexts(req);
        step += 1;
        if (mode === "idle-wake") {
          if (step === 1) return bashCall("bg1", "sleep 0.4; echo IDLE_WAKE_771");
          if (step === 2) return { type: "text", text: "Waiting." };
          assert.ok(all.includes("IDLE_WAKE_771"));
          return { type: "text", text: "IDLE_WAKE_DONE" };
        }
        if (mode === "followup") {
          if (step === 1) return bashCall("fu1", "sleep 0.25; echo FU_DONE_882");
          if (step === 2) return bashCall("fg1", "sleep 0.8; echo FG_DONE_882", { yieldSeconds: 5 });
          if (step === 3) return { type: "text", text: "FG done." };
          assert.ok(all.includes("FU_DONE_882"));
          return { type: "text", text: "FU_COMPLETE" };
        }
        if (mode === "cancel-idle") {
          return step === 1 ? bashCall("ci1", `echo $$ > ${JSON.stringify(pidIdle)}; exec sleep 60`) : { type: "text", text: "Sleeping." };
        }
        if (mode === "cancel-stream") {
          if (step === 1) return bashCall("cs1", `echo $$ > ${JSON.stringify(pidStream)}; exec sleep 60`);
          streamEntered.resolve();
          await raceTimeout(releaseStream.promise, 10_000);
          return { type: "text", text: "Aborted." };
        }
        return { type: "text", text: "ok" };
      });

      const setMode = (next: string) => {
        mode = next;
        step = 0;
      };

      try {
        setMode("idle-wake");
        const idleTask = await startAndSettle("idle bg");
        assert.equal((await wait(idleTask.taskId, { timeoutMs: 80 })).status, "running");
        const idleRes = (await wait(idleTask.taskId)) as BridgeTaskResult;
        assert.deepEqual([idleRes.status, idleRes.finalSummary], ["completed", "IDLE_WAKE_DONE"]);

        setMode("followup");
        const evBefore = client.events.length;
        const fuRes = await run("bg + fg", { timeoutMs: 12_000 });
        assert.deepEqual([fuRes.status, fuRes.finalSummary], ["completed", "FU_COMPLETE"]);
        assert.equal(client.events.slice(evBefore).filter((ev) => ev.type === "agent_start").length, 1);

        setMode("cancel-idle");
        const ci = await startAndSettle("sleep idle");
        const pidA = await waitForLivePid(pidIdle);
        const ciWait = wait(ci.taskId);
        assert.equal((await cancel(ci.taskId)).status, "cancelled");
        assert.equal((await ciWait).status, "cancelled");
        assert.equal(isPidAlive(pidA), false);

        setMode("cancel-stream");
        const cs = await start("sleep stream");
        await streamEntered.promise;
        const pidB = await waitForLivePid(pidStream);
        const csWait = wait(cs.taskId);
        assert.ok(["cancelling", "cancelled"].includes((await cancel(cs.taskId)).status));
        assert.equal((await csWait).status, "cancelled");
        assert.equal(isPidAlive(pidB), false);
      } finally {
        releaseStream.resolve();
      }
    });
  });

  it("coordinates /goal waiting_bg, /goal stop, cancel killing OS PID, manual /goal BUSY, exhausted, HTTP error, branch switch, and teardown", async () => {
    const extPathRef = { path: "" };
    await withRpcBridge(
      {
        bridgeName: "goal-tree", persistSession: true,
        buildExtensions: async (root) => {
          extPathRef.path = path.join(root, "nav-reload-ext.ts");
          await writeFile(extPathRef.path, `export default function (pi) {
  pi.registerCommand("test-nav", { description: "nav", async handler(a, ctx) { await ctx.navigateTree(a.trim(), { summarize: false }); } });
  pi.registerCommand("test-reload", { description: "reload", async handler(_a, ctx) { await ctx.reload(); } });
}\n`, "utf8");
          return [ENTRY_PATH, extPathRef.path];
        },
      },
      async ({ server, client, workDir, socketDir, start, startAndSettle, wait, cancel, run }) => {
        const goalPidFile = path.join(workDir, "goal-cancel.pid");
        let mode = "root";
        let step = 0;
        server.setHandler((req) => {
          step += 1;
          if (mode === "goal-ok") {
            if (step === 1) return bashCall("gb1", "sleep 0.35; echo GOAL_BG_901");
            if (step === 2) return { type: "text", text: "Waiting." };
            if (step === 3) {
              assert.ok(getAllUserTexts(req).includes("GOAL_BG_901"));
              return goalCompleteCall("gc1", "Done", "GOAL_BG_901");
            }
            return { type: "text", text: "GOAL_DONE_901" };
          }
          if (mode === "goal-pid") {
            return step === 1 ? bashCall("gp1", `echo $$ > ${JSON.stringify(goalPidFile)}; exec sleep 60`) : { type: "text", text: "Waiting." };
          }
          if (mode === "bg-sleep") return step === 1 ? bashCall("bs1", "sleep 30") : { type: "text", text: "Waiting." };
          if (mode === "exhaust") return { type: "text", text: "Not done." };
          if (mode === "http400") return { type: "http_error", status: 400, body: JSON.stringify({ error: "mock 400" }) };
          return { type: "text", text: mode === "after-tree" ? "BRANCH_OK" : "ROOT_OK" };
        });

        const setMode = (next: string) => {
          mode = next;
          step = 0;
        };

        await client.promptAndSettle("Root");
        const rootEntryId = (((await client.send({ type: "get_tree" })).data?.tree as Array<{ entry?: { id?: string } }>) ?? [])[0]?.entry?.id;
        assert.ok(rootEntryId);

        setMode("goal-ok");
        const g1 = await run("  /goal\nComplete bg --max-turns 3");
        assert.equal(g1.status, "completed");
        assert.equal(g1.finalSummary, "GOAL_DONE_901");

        setMode("bg-sleep");
        const g2 = await startAndSettle("/goal Stoppable --max-turns 3");
        const g2Wait = wait(g2.taskId);
        await client.sendCommand("/goal stop");
        const g2Res = (await g2Wait) as BridgeTaskResult;
        assert.deepEqual([g2Res.status, g2Res.error], ["cancelled", GOAL_STOP_REASON_USER]);

        setMode("goal-pid");
        const g3 = await startAndSettle("/goal Killable --max-turns 3");
        const gPid = await waitForLivePid(goalPidFile);
        const g3Wait = wait(g3.taskId);
        assert.equal((await cancel(g3.taskId)).status, "cancelled");
        assert.equal((await g3Wait).status, "cancelled");
        assert.equal(isPidAlive(gPid), false);

        setMode("bg-sleep");
        let settled = client.waitForEvent((ev) => ev.type === "agent_settled");
        await client.sendCommand("/goal Manual busy --max-turns 3");
        await settled;
        await expectBridgeError(() => start("Blocked"), "BUSY");
        await client.sendCommand("/goal stop");

        setMode("exhaust");
        const g4 = await run("/goal Exhaust --max-turns 1");
        assert.equal(g4.status, "failed");
        assert.match(g4.error ?? "", /budget exhausted/i);

        setMode("http400");
        assert.equal((await run("Trigger 400")).status, "failed");

        // Branch switch during bg wait cancels task & allows next branch task.
        setMode("bg-sleep");
        const bt = await startAndSettle("Before branch switch");
        const btWait = wait(bt.taskId);
        await client.sendCommand(`/test-nav ${rootEntryId}`);
        const btRes = (await btWait) as BridgeTaskResult;
        assert.deepEqual([btRes.status, btRes.error], ["cancelled", "session branch changed"]);

        setMode("after-tree");
        const branchRes = await run("On new branch");
        assert.deepEqual([branchRes.status, branchRes.finalSummary], ["completed", "BRANCH_OK"]);

        // Teardown: /bridge off, /reload, session_shutdown all notify waiters & unlink socket.
        for (const [label, reenable, teardown, codes] of [
          ["off", null, () => client.sendCommand("/bridge off"), ["BRIDGE_CLOSED"]],
          ["reload", "r-worker", () => client.sendCommand("/test-reload"), ["BRIDGE_CLOSED"]],
          ["shutdown", "s-worker", () => client.closeByEof(), ["BRIDGE_CLOSED", "CONNECTION_CLOSED"]],
        ] as const) {
          if (reenable) await client.sendCommand(`/bridge on ${reenable}`);
          const [b] = await listBridges({ socketDir });
          setMode("bg-sleep");
          const st = await startAndSettle(`Before ${label}`, b!.bridgeId);
          const waitErr = assert.rejects(
            wait(st.taskId, { target: st.bridgeId }),
            (err: unknown) => err instanceof BridgeClientError && (codes as readonly string[]).includes(err.code),
          );
          await sleep(40);
          await teardown();
          await waitErr;
          assert.equal(existsSync(b!.socketPath), false, `${label} must unlink socket`);
        }
      },
    );
  });

  it("isolates independent extension runs/PIDs/streaming during /goal waiting_bg while preserving user guidance", async () => {
    await withRpcBridge(
      {
        bridgeName: "iso-worker",
        buildExtensions: async (root) => {
          const ext = path.join(root, "other-ext.ts");
          await writeFile(ext, `export default function (pi) {
  pi.registerCommand("run-other-ext", { description: "other", async handler() {
    pi.sendMessage({ customType: "other-job", display: true, content: "INDEP_EXT_991", details: {} }, { triggerTurn: true, deliverAs: "followUp" });
  } });
}\n`, "utf8");
          return [ENTRY_PATH, ext];
        },
      },
      async ({ server, client, workDir, startAndSettle, wait, cancel }) => {
        const pidFileA = path.join(workDir, "goal-a.pid");
        const pidFileB = path.join(workDir, "other-b.pid");
        let goalStep = 0;
        let otherStep = 0;
        server.setHandler((req) => {
          if (getAllUserTexts(req).includes("INDEP_EXT_991")) {
            return ++otherStep === 1 ? bashCall("ob", `echo $$ > ${JSON.stringify(pidFileB)}; exec sleep 60`) : { type: "text", text: "OTHER_SUM" };
          }
          return ++goalStep === 1 ? bashCall("ga", `echo $$ > ${JSON.stringify(pidFileA)}; exec sleep 60`) : { type: "text", text: "GOAL_A_SUM" };
        });

        const gA = await startAndSettle("/goal Goal A --max-turns 4");
        const pidA = await waitForLivePid(pidFileA);

        const otherSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
        await client.sendCommand("/run-other-ext");
        await otherSettled;
        const pidB = await waitForLivePid(pidFileB);

        assert.equal((await cancel(gA.taskId)).status, "cancelled");
        const resA = (await wait(gA.taskId)) as BridgeTaskResult;
        assert.deepEqual([resA.status, resA.finalSummary, resA.toolCalls], ["cancelled", "GOAL_A_SUM", 1]);
        assert.equal(isPidAlive(pidA), false);
        assert.equal(isPidAlive(pidB), true);

        // User supplemental guidance still belongs to delegated Goal.
        let guideStep = 0;
        let gBStep = 0;
        server.setHandler((req) => {
          if (getAllUserTexts(req).includes("USER_GUIDE_992")) {
            return ++guideStep === 1 ? goalCompleteCall("gcg", "Guided", "ok") : { type: "text", text: "GUIDED_OK" };
          }
          return ++gBStep === 1 ? bashCall("gbb", "sleep 30") : { type: "text", text: "GB_WAIT" };
        });
        const gB = await startAndSettle("/goal Goal B --max-turns 4");
        await client.promptAndSettle("USER_GUIDE_992");
        assert.equal(((await wait(gB.taskId)) as BridgeTaskResult).finalSummary, "GUIDED_OK");

        // While independent ext streams, neither /goal stop nor external cancel aborts it.
        let extEntered = Promise.withResolvers<void>();
        let releaseExt = Promise.withResolvers<void>();
        let gCStep = 0;
        server.setHandler(async (req) => {
          if (getLastUserText(req).includes("INDEP_EXT_991")) {
            extEntered.resolve();
            await raceTimeout(releaseExt.promise, 10_000);
            return { type: "text", text: "EXT_OK" };
          }
          return ++gCStep === 1 ? bashCall("gc", "sleep 30") : { type: "text", text: "GC_WAIT" };
        });

        for (const action of ["stop", "cancel"] as const) {
          gCStep = 0;
          extEntered = Promise.withResolvers<void>();
          releaseExt = Promise.withResolvers<void>();
          try {
            const g = await startAndSettle(`/goal Concurrent ${action} --max-turns 3`);
            const extSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
            await client.sendCommand("/run-other-ext");
            await extEntered.promise;
            const gWait = wait(g.taskId);
            if (action === "stop") await client.sendCommand("/goal stop");
            else assert.equal((await cancel(g.taskId)).status, "cancelled");
            assert.equal((await gWait).status, "cancelled");
            releaseExt.resolve();
            assert.equal((await extSettled).aborted, false);
          } finally {
            releaseExt.resolve();
          }
        }
      },
    );
  });

  it("handles slow/transforming input hooks in both load orders, 10s start timeout, P1-2A/B sibling isolation, and __dispatch safety", async () => {
    await withRpcBridge({ skipDefaultClient: true }, async ({ server, root, socketDir, spawnClient }) => {
      const slowFlagA = path.join(root, "slow-a.flag");
      const slowFlagB = path.join(root, "slow-b.flag");
      const extPath = path.join(root, "input-ext.ts");
      await writeFile(extPath, `import { writeFileSync } from "node:fs";
export default function (pi) {
  pi.on("input", async (event) => {
    const t = typeof event.text === "string" ? event.text : "";
    if (t.includes("DELAY_REAL_A")) { writeFileSync(${JSON.stringify(slowFlagA)}, "1"); await new Promise((r) => setTimeout(r, 650)); }
    else if (t.includes("DELAY_REAL_B")) { writeFileSync(${JSON.stringify(slowFlagB)}, "1"); await new Promise((r) => setTimeout(r, 650)); }
    else if (t.includes("DELAY_850")) await new Promise((r) => setTimeout(r, 850));
    else if (t.includes("DELAY_11100")) await new Promise((r) => setTimeout(r, 11_100));
    if (t.includes("TRANSFORM_")) return { action: "transform", text: "ctx: " + t };
    return { action: "continue" };
  });
  pi.registerCommand("trigger-sibling", { description: "sib", async handler() { pi.sendUserMessage("INDEPENDENT SIBLING RUN"); } });
}\n`, "utf8");

      const seenLast: string[] = [];
      const seenAll: string[] = [];
      let survStep = 0;
      server.setHandler((req) => {
        const last = getLastUserText(req);
        const all = getAllUserTexts(req);
        seenLast.push(last);
        seenAll.push(all);
        if (last.includes("INDEPENDENT SIBLING RUN")) return { type: "text", text: "SIBLING_ANSWER_999" };
        if (last.includes("DELAY_REAL_A")) return { type: "text", text: "REAL_BRIDGE_ANSWER_A" };
        if (last.includes("Goal survivor") || last.includes("SURV_OK") || (survStep > 0 && survStep < 4 && all.includes("Goal survivor"))) {
          survStep += 1;
          if (survStep === 1) return bashCall("sb", "sleep 1.0; echo SURV_OK");
          if (survStep === 2) return { type: "text", text: "Waiting." };
          if (survStep === 3) return goalCompleteCall("sgc", "Survived", "SURV_OK");
          return { type: "text", text: "GOAL_SURVIVED" };
        }
        if (last.startsWith("ctx: TRANSFORM_OK_")) return { type: "text", text: `OK:${last}` };
        if (last.startsWith("ctx: TRANSFORM_HUMAN_")) return { type: "text", text: "HUMAN_TX_OK" };
        if (last.includes("HUMAN_SAME") || last.includes("RETRY_SAME") || last.includes("NEXT_OK")) return { type: "text", text: "VALID_OK" };
        return { type: "text", text: "SHOULD_NOT_RUN" };
      });

      // Load order 1: pi-kit BEFORE input-ext (stale cancelled/timed-out runs intercepted via before_agent_start -> ctx.abort()).
      const cBefore = spawnClient([ENTRY_PATH, extPath]);
      await cBefore.sendCommand("/bridge on before-ext");
      const bRun = (task: string) => startBridgeTask({ task, target: "before-ext", socketDir })
        .then((s) => waitBridgeTask({ taskId: s.taskId, target: s.bridgeId, socketDir }) as Promise<BridgeTaskResult>);

      assert.equal((await bRun("TRANSFORM_OK_1")).finalSummary, "OK:ctx: TRANSFORM_OK_1");

      const c1 = await startBridgeTask({ task: "TRANSFORM_DELAY_850_BEFORE", target: "before-ext", socketDir });
      await sleep(150);
      assert.equal((await cancelBridgeTask({ taskId: c1.taskId, target: c1.bridgeId, socketDir })).status, "cancelled");
      assert.equal((await bRun("/goal Goal survivor --max-turns 3")).finalSummary, "GOAL_SURVIVED");
      assert.equal(seenLast.some((p) => p.includes("TRANSFORM_DELAY_850_BEFORE")), false);

      // Identical-text human prompt & identical-text retry execute strictly once.
      const hOv = await startBridgeTask({ task: "DELAY_850_HUMAN_SAME", target: "before-ext", socketDir });
      await sleep(100);
      await cancelBridgeTask({ taskId: hOv.taskId, target: hOv.bridgeId, socketDir });
      const hBefore = seenLast.filter((p) => p.includes("HUMAN_SAME")).length;
      const hSettled = cBefore.waitForEvent((ev) => ev.type === "agent_settled" && ev.aborted === false);
      await cBefore.send({ type: "prompt", message: "DELAY_850_HUMAN_SAME" });
      await hSettled;
      await sleep(200);
      assert.equal(seenLast.filter((p) => p.includes("HUMAN_SAME")).length - hBefore, 1);

      const r1 = await startBridgeTask({ task: "DELAY_850_RETRY_SAME", target: "before-ext", socketDir });
      await sleep(100);
      await cancelBridgeTask({ taskId: r1.taskId, target: r1.bridgeId, socketDir });
      const rBefore = seenLast.filter((p) => p.includes("RETRY_SAME")).length;
      assert.equal((await bRun("DELAY_850_RETRY_SAME")).finalSummary, "VALID_OK");
      await sleep(950);
      assert.equal(seenLast.filter((p) => p.includes("RETRY_SAME")).length - rBefore, 1);

      // Default 10s start timeout during 11.1s transformed slow input -> failed, 0 LLM calls, next task recovers.
      const toRes = await bRun("TRANSFORM_DELAY_11100_TIMEOUT");
      assert.equal(toRes.status, "failed");
      assert.match(toRes.error ?? "", /within timeout/i);
      await sleep(1_600);
      assert.equal(seenLast.some((p) => p.includes("TRANSFORM_DELAY_11100_TIMEOUT")), false);
      assert.equal((await bRun("TRANSFORM_OK_2")).finalSummary, "OK:ctx: TRANSFORM_OK_2");
      const humanTx = await cBefore.promptAndSettle("TRANSFORM_HUMAN_1");
      assert.ok(humanTx.events.some((ev) => ev.type === "agent_settled" && ev.aborted === false));
      assert.equal(seenLast.includes("ctx: TRANSFORM_HUMAN_1"), true);
      await cBefore.closeByEof();

      // Load order 2: input-ext BEFORE pi-kit (input -> handled with 0 history, PLUS P1-2A & P1-2B + __dispatch safety).
      const cAfter = spawnClient([extPath, ENTRY_PATH]);
      await cAfter.sendCommand("/bridge on after-ext");
      const aRun = (task: string) => startBridgeTask({ task, target: "after-ext", socketDir })
        .then((s) => waitBridgeTask({ taskId: s.taskId, target: s.bridgeId, socketDir }) as Promise<BridgeTaskResult>);

      assert.equal((await aRun("TRANSFORM_OK_3")).finalSummary, "OK:ctx: TRANSFORM_OK_3");
      const cAfterTx = await startBridgeTask({ task: "TRANSFORM_DELAY_850_AFTER", target: "after-ext", socketDir });
      await sleep(150);
      assert.equal((await cancelBridgeTask({ taskId: cAfterTx.taskId, target: cAfterTx.bridgeId, socketDir })).status, "cancelled");
      await sleep(950);
      const histIdx = seenAll.length;
      assert.equal((await aRun("TRANSFORM_OK_4")).finalSummary, "OK:ctx: TRANSFORM_OK_4");
      assert.equal(seenAll.slice(histIdx).some((h) => h.includes("TRANSFORM_DELAY_850_AFTER")), false);

      // P1-2 Group A: slow DELAY_REAL_A + sibling run (no cancel) -> sibling runs independently, Bridge returns ONLY REAL_BRIDGE_ANSWER_A.
      const stA = await startBridgeTask({ task: "DELAY_REAL_A", target: "after-ext", socketDir });
      await waitForCondition(() => existsSync(slowFlagA));
      let sibSettled = cAfter.waitForEvent((ev) => ev.type === "agent_settled");
      await cAfter.sendCommand("/trigger-sibling");
      await sibSettled;
      const resA = (await waitBridgeTask({ taskId: stA.taskId, target: stA.bridgeId, socketDir })) as BridgeTaskResult;
      assert.deepEqual([resA.status, resA.finalSummary, resA.turns], ["completed", "REAL_BRIDGE_ANSWER_A", 1]);
      assert.equal(seenLast.filter((p) => p.includes("INDEPENDENT SIBLING RUN")).length, 1);

      // P1-2 Group B: cancel slow DELAY_REAL_B + sibling run -> sibling runs cleanly, cancelled DELAY_REAL_B makes 0 LLM calls.
      const stB = await startBridgeTask({ task: "DELAY_REAL_B", target: "after-ext", socketDir });
      await waitForCondition(() => existsSync(slowFlagB));
      assert.equal((await cancelBridgeTask({ taskId: stB.taskId, target: stB.bridgeId, socketDir })).status, "cancelled");
      sibSettled = cAfter.waitForEvent((ev) => ev.type === "agent_settled");
      await cAfter.sendCommand("/trigger-sibling");
      await sibSettled;
      await sleep(800);
      assert.equal(seenLast.filter((p) => p.includes("INDEPENDENT SIBLING RUN")).length, 2);
      assert.equal(seenLast.some((p) => p.includes("DELAY_REAL_B")), false);

      // __dispatch nonce security & non-leakage.
      await expectBridgeError(() => startBridgeTask({ task: "/bridge __dispatch deadbeef", target: "after-ext", socketDir }), "UNSUPPORTED_COMMAND");
      const reqsBefore = server.requests.length;
      await cAfter.sendCommand("/bridge __dispatch bogusnonce");
      await sleep(100);
      assert.equal(server.requests.length, reqsBefore);
      assert.equal(server.requests.some((r) => getAllUserTexts(r).includes("__dispatch")), false);
    });
  });

  it("handles user interjection (multi-stage, single-stage, aborted wake) and deferred cancel without queueing bg-task-done", async () => {
    await withRpcBridge({ bridgeName: "exp-worker" }, async ({ server, client, workDir, startAndSettle, wait, cancel, run }) => {
      const stage1Flag = path.join(workDir, "s1.done");
      const stage2PidFile = path.join(workDir, "s2.pid");
      const singleFlag = path.join(workDir, "single.done");
      const abortFlag = path.join(workDir, "abort.done");
      const p1Flag = path.join(workDir, "p1.done");
      const stage2Proof = path.join(workDir, "stage2-proof");
      const otherBgFlag = path.join(workDir, "other.done");

      // A) Multi-stage: Stage 1 finishes during user interjection (with its own tool call) ->
      // A wakes independently after manual run, excludes manual tool calls, spawns Stage 2 -> external cancel kills Stage 2 PID.
      let phaseA = 0;
      let progressStep = 0;
      let stage1WakeCalls = 0;
      let stage2Spawned = false;
      const unexpectedA: string[] = [];
      const progBlocked = Promise.withResolvers<void>();
      const releaseProg = Promise.withResolvers<void>();
      server.setHandler(async (req) => {
        const last = getLastUserText(req);
        if (last.includes("MULTI_STAGE")) {
          return ++phaseA === 1 ? bashCall("ms1", `sleep 0.35; touch ${JSON.stringify(stage1Flag)}; echo STAGE1_DONE`) : { type: "text", text: "Waiting." };
        }
        if (last.includes("PROGRESS_Q")) {
          progressStep += 1;
          if (progressStep === 1) {
            return bashCall("manual-chk", "echo MANUAL_CHECK_TOOL", {});
          }
          progBlocked.resolve();
          await raceTimeout(releaseProg.promise, 8_000);
          return { type: "text", text: "Checking." };
        }
        if (last.includes("STAGE1_DONE")) {
          if (!stage2Spawned) {
            stage1WakeCalls += 1;
            stage2Spawned = true;
            return bashCall("ms2", `echo $$ > ${JSON.stringify(stage2PidFile)}; exec sleep 60`);
          }
          return { type: "text", text: "Stage 2 started." };
        }
        unexpectedA.push(last);
        return { type: "text", text: "UNEXPECTED" };
      });
      try {
        const evA = client.events.length;
        const multi = await startAndSettle("MULTI_STAGE");
        const progSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
        await client.send({ type: "prompt", message: "PROGRESS_Q" });
        await progBlocked.promise;
        await waitForCondition(() => existsSync(stage1Flag), 6_000);
        await waitBgIdleStatus(client, evA);
        releaseProg.resolve();
        await progSettled;
        const s2Pid = await waitForLivePid(stage2PidFile);
        assert.equal((await wait(multi.taskId, { timeoutMs: 100 })).status, "running");
        assert.equal((await cancel(multi.taskId)).status, "cancelled");
        const multiRes = (await wait(multi.taskId)) as BridgeTaskResult;
        assert.deepEqual(unexpectedA, []);
        assert.equal(stage1WakeCalls, 1, "Stage 1 deferred wake must run exactly once");
        assert.deepEqual([multiRes.status, multiRes.finalSummary, multiRes.toolCalls, multiRes.turns], ["cancelled", "Stage 2 started.", 2, 4]);
        assert.equal(isPidAlive(s2Pid), false);
      } finally {
        releaseProg.resolve();
      }

      // B) Single-stage finishing mid-interjection wakes independently after manual run and settles cleanly.
      let phaseB = 0;
      const unexpectedB: string[] = [];
      const updBlocked = Promise.withResolvers<void>();
      const releaseUpd = Promise.withResolvers<void>();
      server.setHandler(async (req) => {
        const last = getLastUserText(req);
        if (last.includes("SINGLE_STAGE")) {
          return ++phaseB === 1 ? bashCall("ss1", `sleep 0.35; touch ${JSON.stringify(singleFlag)}; echo SINGLE_DONE`) : { type: "text", text: "Waiting." };
        }
        if (last.includes("UPDATE_Q")) {
          updBlocked.resolve();
          await raceTimeout(releaseUpd.promise, 8_000);
          return { type: "text", text: "Checking." };
        }
        if (last.includes("SINGLE_DONE")) return { type: "text", text: "POST_WAKE_FINAL_94" };
        unexpectedB.push(last);
        return { type: "text", text: "UNEXPECTED" };
      });
      try {
        const evB = client.events.length;
        const single = await startAndSettle("SINGLE_STAGE");
        const updSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
        await client.send({ type: "prompt", message: "UPDATE_Q" });
        await updBlocked.promise;
        await waitForCondition(() => existsSync(singleFlag), 6_000);
        await waitBgIdleStatus(client, evB);
        releaseUpd.resolve();
        await updSettled;
        const singleRes = (await wait(single.taskId)) as BridgeTaskResult;
        assert.deepEqual(unexpectedB, []);
        assert.deepEqual([singleRes.status, singleRes.finalSummary, singleRes.toolCalls, singleRes.turns], ["completed", "POST_WAKE_FINAL_94", 1, 3]);
      } finally {
        releaseUpd.resolve();
      }

      // C) Aborting user interjection after deferred bg-task-done fails A cleanly (never leaks into next task).
      let phaseC = 0;
      let abortOldWakeCalls = 0;
      const abortUnexpected: string[] = [];
      const sideReady = Promise.withResolvers<void>();
      const releaseSide = Promise.withResolvers<void>();
      server.setHandler(async (req) => {
        const last = getLastUserText(req);
        if (last.includes("[bg-task-done]") && last.includes("ABORT_BG_DONE")) {
          abortOldWakeCalls += 1;
          return { type: "text", text: "OLD_WAKE_SHOULD_NOT_RUN" };
        }
        if (last.includes("ABORT_INTERJ")) {
          return ++phaseC === 1 ? bashCall("ab1", `sleep 0.3; touch ${JSON.stringify(abortFlag)}; echo ABORT_BG_DONE`) : { type: "text", text: "Waiting." };
        }
        if (last.includes("ABORT_SIDE_CHAT")) {
          sideReady.resolve();
          await raceTimeout(releaseSide.promise, 8_000);
          return { type: "text", text: "ABORTED" };
        }
        if (last.includes("POST_ABORT_OK")) {
          return { type: "text", text: "RECOVERED_OK" };
        }
        abortUnexpected.push(last);
        return { type: "text", text: "UNEXPECTED_IN_C" };
      });
      try {
        const evC = client.events.length;
        const abortT = await startAndSettle("ABORT_INTERJ");
        const sideSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
        await client.send({ type: "prompt", message: "ABORT_SIDE_CHAT" });
        await sideReady.promise;
        await waitForCondition(() => existsSync(abortFlag), 5_000);
        await waitBgIdleStatus(client, evC);
        await client.send({ type: "abort" });
        releaseSide.resolve();
        assert.equal((await sideSettled).aborted, true);
        const abortRes = (await wait(abortT.taskId, { timeoutMs: 3_000 })) as BridgeTaskResult;
        assert.equal(abortRes.status, "failed");
        assert.match(abortRes.error ?? "", /interrupted.*aborted/i);
        const recovered = await run("POST_ABORT_OK");
        assert.deepEqual(abortUnexpected, []);
        assert.equal(abortOldWakeCalls, 0);
        assert.deepEqual([recovered.status, recovered.finalSummary, recovered.turns, recovered.toolCalls], ["completed", "RECOVERED_OK", 1, 0]);
      } finally {
        releaseSide.resolve();
      }

      // D) Cancel during manual interjection drops deferred bg-task-done locally before Pi queue:
      // 0 bg-task-done message_end for A, 0 LLM calls, manual reply preserved, other bg wakes still work, next task succeeds.
      const interjEntered = Promise.withResolvers<void>();
      const releaseInterj = Promise.withResolvers<void>();
      let p1Issued = false;
      let stage2Triggered = false;
      let otherIssued = false;
      let otherWoke = false;
      server.setHandler(async (req) => {
        const last = getLastUserText(req);
        if (last.includes("INITIAL_JOB_DONE")) {
          stage2Triggered = true;
          return bashCall("s2p", `printf AFTER_CANCEL > ${JSON.stringify(stage2Proof)}`, {});
        }
        if (last.includes("USER_INTERJ_P1_1")) {
          interjEntered.resolve();
          await raceTimeout(releaseInterj.promise, 10_000);
          return { type: "text", text: "USER_REPLY_PRESERVED_OK" };
        }
        if (last.includes("START_P1_1") && !p1Issued) {
          p1Issued = true;
          return bashCall("p1b", `sleep 0.35; printf done > ${JSON.stringify(p1Flag)}; echo INITIAL_JOB_DONE`);
        }
        if (last.includes("START_P1_1")) return { type: "text", text: "Waiting." };
        if (last.includes("OTHER_BG_DONE")) {
          otherWoke = true;
          return { type: "text", text: "OTHER_WAKE_OK" };
        }
        if (last.includes("MANUAL_OTHER_BG") && !otherIssued) {
          otherIssued = true;
          return bashCall("ob1", `sleep 0.2; printf ok > ${JSON.stringify(otherBgFlag)}; echo OTHER_BG_DONE`);
        }
        if (last.includes("MANUAL_OTHER_BG")) return { type: "text", text: "Waiting other." };
        if (last.includes("NEXT_BRIDGE_TASK")) return { type: "text", text: "FOLLOWUP_BRIDGE_OK" };
        return { type: "text", text: "UNEXPECTED_IN_D" };
      });
      try {
        const evStartIdx = client.events.length;
        const p1Task = await startAndSettle("START_P1_1");
        const interjSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
        await client.send({ type: "prompt", message: "USER_INTERJ_P1_1" });
        await interjEntered.promise;
        await waitForCondition(() => existsSync(p1Flag), 6_000);
        await waitBgIdleStatus(client, evStartIdx);
        assert.equal((await cancel(p1Task.taskId)).status, "cancelled");
        assert.equal((await wait(p1Task.taskId)).status, "cancelled");

        const reqCountAtRelease = server.requests.length;
        releaseInterj.resolve();
        assert.equal((await interjSettled).aborted, false);
        await sleep(220);
        const p1Events = client.events.slice(evStartIdx);
        assert.ok(
          p1Events.some((ev) =>
            ev.type === "message_end" &&
            extractMessageText((ev as { message?: { content?: unknown } }).message?.content).includes("USER_REPLY_PRESERVED_OK"),
          ),
        );
        assert.equal(
          p1Events.some((ev) => {
            if (ev.type !== "message_end") return false;
            const m = (ev as { message?: { customType?: unknown; content?: unknown } }).message;
            return m?.customType === "bg-task-done" && extractMessageText(m.content).includes("INITIAL_JOB_DONE");
          }),
          false,
          "Deferred & cancelled bg-task-done must never be submitted to Pi or reach message_end",
        );
        assert.equal(server.requests.length, reqCountAtRelease);
        assert.equal(stage2Triggered, false);
        assert.equal(existsSync(stage2Proof), false);

        const otherSettled = client.waitForEvent((ev) => ev.type === "agent_settled" && otherWoke);
        await client.send({ type: "prompt", message: "MANUAL_OTHER_BG" });
        await otherSettled;
        assert.equal(otherWoke, true);
        assert.equal((await run("NEXT_BRIDGE_TASK")).finalSummary, "FOLLOWUP_BRIDGE_OK");
      } finally {
        releaseInterj.resolve();
      }
    });
  });

  it("preserves attribution, cancellation, and manual /goal isolation when submits hit Pi _deferredSettledActions", async () => {
    await withRpcBridge(
      {
        bridgeName: "def-worker",
        buildExtensions: async (root) => {
          const ext = path.join(root, "async-settled-ext.ts");
          await writeFile(ext, `export default function (pi) {
  pi.on("agent_settled", async () => { await new Promise((r) => setTimeout(r, 150)); });
  pi.on("input", async (event) => {
    const t = typeof event.text === "string" ? event.text : "";
    if (t.includes("DEFERRED_SLOW_DROP_")) await new Promise((r) => setTimeout(r, 700));
    if (t.includes("DEFERRED_TRANSFORM_")) return { action: "transform", text: "ctx: " + t };
    return { action: "continue" };
  });
}\n`, "utf8");
          return [ENTRY_PATH, ext];
        },
      },
      async ({ server, client, start, cancel, run }) => {
        const seenLast: string[] = [];
        let g1Step = 0;
        let g2Step = 0;
        let manualStep = 0;
        server.setHandler(async (req) => {
          const last = getLastUserText(req);
          seenLast.push(last);
          if (last.includes("DEF_1")) return { type: "text", text: "DEF_OK_1" };
          if (last.includes("DEF_2")) return { type: "text", text: "DEF_OK_2" };
          if (last.startsWith("ctx: DEFERRED_TRANSFORM_3")) return { type: "text", text: "DEF_TX_OK_3" };
          if (last.includes("Deferred goal 1")) return ++g1Step === 1 ? goalCompleteCall("dg1", "Done", "ok") : { type: "text", text: "DEF_G1_OK" };
          if (last.includes("Deferred goal 2")) return ++g2Step === 1 ? goalCompleteCall("dg2", "Done", "ok") : { type: "text", text: "DEF_G2_OK" };
          if (last.includes("MANUAL_GOAL_OK")) return ++manualStep === 1 ? goalCompleteCall("mg1", "Done", "ok") : { type: "text", text: "MANUAL_OK" };
          if (last.includes("STREAM_HOLD_T2")) { await sleep(950); return { type: "text", text: "HOLD_T2_OK" }; }
          if (last.includes("DEF_AFTER_DROP_T3")) return { type: "text", text: "AFTER_DROP_T3_OK" };
          if (last.includes("HUMAN_TRIG")) return { type: "text", text: "HUMAN_OK" };
          if (last.includes("POST_OK")) return { type: "text", text: "POST_OK_RES" };
          return { type: "text", text: "SHOULD_NOT_RUN" };
        });

        const triggerAsyncSettle = async (label: string) => {
          const end = client.waitForEvent((ev) => ev.type === "agent_end");
          await client.send({ type: "prompt", message: `HUMAN_TRIG_${label}` });
          await end;
          await sleep(20);
        };

        assert.equal((await run("DEF_1")).finalSummary, "DEF_OK_1");
        assert.equal((await run("DEF_2")).finalSummary, "DEF_OK_2");
        assert.equal((await run("DEFERRED_TRANSFORM_3")).finalSummary, "DEF_TX_OK_3");
        assert.equal((await run("/goal Deferred goal 1 --max-turns 2")).finalSummary, "DEF_G1_OK");
        await sleep(250);

        // Cancel deferred normal task during async agent_settled -> 0 executions.
        await triggerAsyncSettle("1");
        const cn = await start("DEF_CANCEL_NORMAL");
        assert.equal((await cancel(cn.taskId)).status, "cancelled");
        await sleep(260);
        assert.equal(seenLast.some((p) => p.includes("DEF_CANCEL_NORMAL")), false);

        // Cancel deferred /goal G1 -> start valid /goal G2 during SAME agent_settled -> cancel deferred G2b -> manual /goal untouched.
        await triggerAsyncSettle("2");
        const cg1 = await start("/goal DEF_CANCEL_G1 --max-turns 2");
        assert.equal((await cancel(cg1.taskId)).status, "cancelled");
        assert.equal((await run("/goal Deferred goal 2 --max-turns 2")).finalSummary, "DEF_G2_OK");
        assert.equal(seenLast.some((p) => p.includes("DEF_CANCEL_G1")), false);
        await sleep(250);

        await triggerAsyncSettle("2B");
        const cg2b = await start("/goal DEF_CANCEL_G2B --max-turns 2");
        assert.equal((await cancel(cg2b.taskId)).status, "cancelled");
        await sleep(260);
        assert.equal(seenLast.some((p) => p.includes("DEF_CANCEL_G2B")), false);

        const manualSettled = client.waitForEvent((ev) => ev.type === "agent_settled" && ev.aborted === false);
        await client.send({ type: "prompt", message: "/goal MANUAL_GOAL_OK --max-turns 2" });
        await manualSettled;
        assert.equal(manualStep, 2);
        await sleep(250);

        // Deferred slow T1 cancelled & dropped while T2 streams; back-to-back T3 & post-check succeed, zero __dispatch leakage.
        await triggerAsyncSettle("3");
        const slowDrop = await start("DEFERRED_SLOW_DROP_T1");
        await sleep(240);
        assert.equal((await cancel(slowDrop.taskId)).status, "cancelled");
        assert.equal((await run("STREAM_HOLD_T2")).finalSummary, "HOLD_T2_OK");
        assert.equal((await run("DEF_AFTER_DROP_T3")).finalSummary, "AFTER_DROP_T3_OK");
        assert.equal(seenLast.some((p) => p.includes("DEFERRED_SLOW_DROP_T1")), false);
        await sleep(250);
        assert.equal((await run("POST_OK")).finalSummary, "POST_OK_RES");
        assert.equal(server.requests.some((r) => getAllUserTexts(r).includes("__dispatch")), false);
      },
    );
  });
});

describe("Phase 6b: R4 deferred bg wake isolation (P1-1 & P1-2)", () => {

  it("R4 E2E-A (P1-1): aborting manual interjection (direct abort & clear_queue+abort) does not leak A's bg-task-done into B", async () => {
    for (const clearQueueFirst of [false, true]) {
      await withRpcBridge({ bridgeName: "p1-1-abort" }, async ({ server, client, workDir, startAndSettle, wait, run }) => {
        const doneFlag = path.join(workDir, `firstdone-${clearQueueFirst ? "cq" : "raw"}`);
        const oldWakeProof = path.join(workDir, `oldwake-${clearQueueFirst ? "cq" : "raw"}.txt`);
        const manualEntered = Promise.withResolvers<void>();
        const releaseManual = Promise.withResolvers<void>();
        let aStep = 0;
        let oldWakeModelCalls = 0;
        let oldWakeStep = 0;
        const unexpectedPrompts: string[] = [];

        server.setHandler(async (req) => {
          const last = getLastUserText(req);
          if (last.includes("[bg-task-done]") && last.includes("RESULT_OF_A")) {
            oldWakeModelCalls += 1;
            oldWakeStep += 1;
            if (oldWakeStep === 1) {
              return bashCall("old-wake-tool", `printf UNEXPECTED > ${JSON.stringify(oldWakeProof)}`, {});
            }
            return { type: "text", text: "A LATE ANSWER" };
          }
          if (last.includes("DELEGATE_A")) {
            aStep += 1;
            if (aStep === 1) {
              return bashCall("a-bg-1", `sleep 0.4; touch ${JSON.stringify(doneFlag)}; echo RESULT_OF_A`);
            }
            return { type: "text", text: "A WAITING" };
          }
          if (last.includes("MANUAL_CHAT")) {
            manualEntered.resolve();
            await raceTimeout(releaseManual.promise, 8_000);
            return { type: "text", text: "MANUAL_ABORTED" };
          }
          if (last.includes("DELEGATE_B")) {
            return { type: "text", text: "B ANSWER" };
          }
          unexpectedPrompts.push(last);
          return { type: "text", text: "UNEXPECTED_REQ" };
        });

        try {
          const evBeforeA = client.events.length;
          const taskA = await startAndSettle("DELEGATE_A");

          const manualSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
          const promptResp = await client.send({ type: "prompt", message: "MANUAL_CHAT" });
          assert.equal(promptResp.success, true);
          await manualEntered.promise;

          await waitForCondition(() => existsSync(doneFlag), 6_000);
          await waitBgIdleStatus(client, evBeforeA);

          if (clearQueueFirst) {
            assert.equal((await client.send({ type: "clear_queue" })).success, true);
          }
          assert.equal((await client.send({ type: "abort" })).success, true);
          releaseManual.resolve();
          assert.equal((await manualSettled).aborted, true);

          const resultA = (await wait(taskA.taskId, { timeoutMs: 4_000 })) as BridgeTaskResult;
          assert.equal(resultA.status, "failed", `clearQueue=${clearQueueFirst}`);
          assert.match(resultA.error ?? "", /interrupted.*aborted/i);

          const resultB = await run("DELEGATE_B");
          assert.deepEqual(unexpectedPrompts, [], `unexpected prompts (clearQueue=${clearQueueFirst})`);
          assert.equal(resultB.status, "completed");
          assert.equal(resultB.finalSummary, "B ANSWER", `clearQueue=${clearQueueFirst}: B finalSummary`);
          assert.equal(resultB.turns, 1, `clearQueue=${clearQueueFirst}: B turns`);
          assert.equal(resultB.toolCalls, 0, `clearQueue=${clearQueueFirst}: B toolCalls`);
          assert.equal(resultB.toolErrors, 0);
          assert.equal(oldWakeModelCalls, 0, `clearQueue=${clearQueueFirst}: oldWakeModelCalls`);
          assert.equal(existsSync(oldWakeProof), false, `clearQueue=${clearQueueFirst}: oldwake.txt`);
        } finally {
          releaseManual.resolve();
        }
      });
    }
  });

  it("R4 E2E-B & E2E-C (P1-2): cancelling A preserves manual bg M and manual followUp across one-at-a-time and all modes", async () => {
    for (const followUpMode of ["one-at-a-time", "all"] as const) {
      await withRpcBridge({ bridgeName: `p1-2-${followUpMode}` }, async ({ server, client, workDir, startAndSettle, wait, cancel, run }) => {
        assert.equal((await client.send({ type: "set_follow_up_mode", mode: followUpMode })).success, true);

        // E2E-B: A's bg finishes, manual session M's bg finishes, cancel(A), release M -> M's bg handled once, B clean.
        const aFlag = path.join(workDir, `a-done-${followUpMode}`);
        const mFlag = path.join(workDir, `m-done-${followUpMode}`);
        const aProof = path.join(workDir, `a-proof-${followUpMode}`);
        const manualReplyBlocked = Promise.withResolvers<void>();
        const releaseManualReply = Promise.withResolvers<void>();
        let aStep = 0;
        let mStep = 0;
        let aWakeCalls = 0;
        let mWakeCalls = 0;
        let manualFollowUpCalls = 0;
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const last = getLastUserText(req);
          const batch = getTrailingUserTexts(req);
          if (batch.includes("[bg-task-done]") && batch.includes("BG_A_DONE_MARKER")) {
            aWakeCalls += 1;
            return bashCall("a-leak", `printf LEAK > ${JSON.stringify(aProof)}`, {});
          }
          const hasMBg = batch.includes("[bg-task-done]") && batch.includes("BG_M_DONE_MARKER");
          const hasManualFu = batch.includes("MANUAL_FOLLOWUP_AFTER_A");
          if (hasMBg || hasManualFu) {
            if (hasMBg) mWakeCalls += 1;
            if (hasManualFu) manualFollowUpCalls += 1;
            return { type: "text", text: hasMBg && hasManualFu ? "M_BG_AND_FU_HANDLED_OK" : hasMBg ? "M_BG_HANDLED_OK" : "MANUAL_FOLLOWUP_OK" };
          }
          if (last.includes("DELEGATE_A_P12")) {
            aStep += 1;
            if (aStep === 1) {
              return bashCall("a-p12", `sleep 0.35; touch ${JSON.stringify(aFlag)}; echo BG_A_DONE_MARKER`);
            }
            return { type: "text", text: "A_WAITING_P12" };
          }
          if (last.includes("MANUAL_MSG_M")) {
            mStep += 1;
            if (mStep === 1) {
              return bashCall("m-p12", `sleep 0.55; touch ${JSON.stringify(mFlag)}; echo BG_M_DONE_MARKER`);
            }
            manualReplyBlocked.resolve();
            await raceTimeout(releaseManualReply.promise, 8_000);
            return { type: "text", text: "MANUAL_M_REPLY_OK" };
          }
          if (last.includes("DELEGATE_B_P12")) {
            return { type: "text", text: "B_P12_CLEAN_OK" };
          }
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_P12" };
        });

        try {
          const evStart = client.events.length;
          const taskA = await startAndSettle("DELEGATE_A_P12");

          const manualSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
          assert.equal((await client.send({ type: "prompt", message: "MANUAL_MSG_M" })).success, true);
          await manualReplyBlocked.promise;

          await waitForCondition(() => existsSync(aFlag) && existsSync(mFlag), 6_000);
          await waitBgIdleStatus(client, evStart);

          // Also queue a normal manual followUp right behind M's bg wake (covers E2E-C in the same run).
          assert.equal((await client.send({ type: "follow_up", message: "MANUAL_FOLLOWUP_AFTER_A" })).success, true);

          assert.equal((await cancel(taskA.taskId)).status, "cancelled");
          assert.equal((await wait(taskA.taskId)).status, "cancelled");

          releaseManualReply.resolve();
          const settledEv = await manualSettled;
          assert.equal(settledEv.aborted, false, `${followUpMode}: manual run must NOT be aborted by cancel(A)`);

          const mReplyFound = client.events.slice(evStart).some(
            (ev) => ev.type === "message_end" && extractMessageText((ev as { message?: { content?: unknown } }).message?.content).includes("MANUAL_M_REPLY_OK"),
          );
          assert.equal(mReplyFound, true, `${followUpMode}: manual reply preserved`);
          assert.equal(aWakeCalls, 0, `${followUpMode}: A wake must make 0 LLM calls`);
          assert.equal(existsSync(aProof), false, `${followUpMode}: A tool must not execute`);
          assert.equal(mWakeCalls, 1, `${followUpMode}: manual bg M handled once`);
          assert.equal(manualFollowUpCalls, 1, `${followUpMode}: manual followUp handled once`);

          const resB = await run("DELEGATE_B_P12");
          assert.deepEqual(unexpected, [], `${followUpMode}: no unexpected prompts`);
          assert.equal(resB.status, "completed", `${followUpMode}: B completed without BUSY`);
          assert.equal(resB.finalSummary, "B_P12_CLEAN_OK");
          assert.equal(resB.turns, 1);
          assert.equal(resB.toolCalls, 0);
        } finally {
          releaseManualReply.resolve();
        }
      });
    }
  });

  it("R4 E2E-D (Scenarios 1 & 2): cancel and session_tree during async agent_settled __wake handoff trigger 0 LLM/bg-task-done", async () => {
    const extFlags: { cancelEntered?: string; navDone?: string } = {};
    await withRpcBridge(
      {
        bridgeName: "r4-handoff",
        persistSession: true,
        buildExtensions: async (root) => {
          const cancelEntered = path.join(root, "cancel-entered.flag");
          const navDone = path.join(root, "nav-done.flag");
          extFlags.cancelEntered = cancelEntered;
          extFlags.navDone = navDone;
          const ext = path.join(root, "r4-handoff-ext.ts");
          await writeFile(
            ext,
            `import { writeFileSync } from "node:fs";
export default function (pi) {
  let armedMode = null;
  let armedTargetId = null;
  let savedCmdCtx = null;
  pi.registerCommand("arm-handoff", {
    description: "arm",
    async handler(args, ctx) {
      savedCmdCtx = ctx;
      const parts = args.trim().split(/\\s+/).filter(Boolean);
      armedMode = parts[0] ?? null;
      armedTargetId = parts[1] ?? null;
    },
  });
  pi.on("agent_settled", async () => {
    const mode = armedMode;
    const target = armedTargetId;
    armedMode = null;
    armedTargetId = null;
    if (mode === "cancel") {
      writeFileSync(${JSON.stringify(cancelEntered)}, "entered");
      await new Promise((r) => setTimeout(r, 260));
    } else if (mode === "nav" && savedCmdCtx && target) {
      await savedCmdCtx.navigateTree(target, { summarize: false });
      writeFileSync(${JSON.stringify(navDone)}, "done");
      await new Promise((r) => setTimeout(r, 100));
    }
  });
}\n`,
            "utf8",
          );
          return [ENTRY_PATH, ext];
        },
      },
      async ({ server, client, workDir, startAndSettle, wait, cancel, run }) => {
        const flag1 = path.join(workDir, "h1.done");
        const flag2 = path.join(workDir, "h2.done");
        const m1Entered = Promise.withResolvers<void>();
        const releaseM1 = Promise.withResolvers<void>();
        const m2Entered = Promise.withResolvers<void>();
        const releaseM2 = Promise.withResolvers<void>();
        let h1Step = 0;
        let h2Step = 0;
        let wake1Calls = 0;
        let wake2Calls = 0;
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const last = getLastUserText(req);
          if (last.includes("ROOT_ANCHOR")) return { type: "text", text: "ROOT_READY" };
          if (last.includes("HANDOFF_1_DONE")) { wake1Calls += 1; return { type: "text", text: "BAD_WAKE_1" }; }
          if (last.includes("HANDOFF_2_DONE")) { wake2Calls += 1; return { type: "text", text: "BAD_WAKE_2" }; }
          if (last.includes("HANDOFF_CANCEL_A")) {
            return ++h1Step === 1 ? bashCall("h1", `sleep 0.3; touch ${JSON.stringify(flag1)}; echo HANDOFF_1_DONE`) : { type: "text", text: "H1_WAIT" };
          }
          if (last.includes("MANUAL_H1")) {
            m1Entered.resolve();
            await raceTimeout(releaseM1.promise, 8_000);
            return { type: "text", text: "MANUAL_H1_OK" };
          }
          if (last.includes("B_AFTER_H1")) return { type: "text", text: "B_H1_OK" };
          if (last.includes("HANDOFF_NAV_A")) {
            return ++h2Step === 1 ? bashCall("h2", `sleep 0.3; touch ${JSON.stringify(flag2)}; echo HANDOFF_2_DONE`) : { type: "text", text: "H2_WAIT" };
          }
          if (last.includes("MANUAL_H2")) {
            m2Entered.resolve();
            await raceTimeout(releaseM2.promise, 8_000);
            return { type: "text", text: "MANUAL_H2_OK" };
          }
          if (last.includes("B_AFTER_H2")) return { type: "text", text: "B_H2_OK" };
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_HANDOFF" };
        });

        try {
          await client.promptAndSettle("ROOT_ANCHOR");
          const rootEntryId = (((await client.send({ type: "get_tree" })).data?.tree as Array<{ entry?: { id?: string } }>) ?? [])[0]?.entry?.id;
          assert.ok(rootEntryId);

          // Scenario 1: cancel(A) during async agent_settled window after __wake was scheduled.
          const ev1 = client.events.length;
          const t1 = await startAndSettle("HANDOFF_CANCEL_A");
          await client.sendCommand("/arm-handoff cancel");
          const m1Settled = client.waitForEvent((ev) => ev.type === "agent_settled");
          assert.equal((await client.send({ type: "prompt", message: "MANUAL_H1" })).success, true);
          await m1Entered.promise;
          await waitForCondition(() => existsSync(flag1), 6_000);
          await waitBgIdleStatus(client, ev1);
          releaseM1.resolve();
          await waitForCondition(() => existsSync(extFlags.cancelEntered!), 5_000);

          assert.equal((await cancel(t1.taskId)).status, "cancelled");
          assert.equal((await wait(t1.taskId)).status, "cancelled");
          await m1Settled;
          await sleep(180);

          assert.equal(wake1Calls, 0);
          assert.equal(
            client.events.slice(ev1).some((ev) => {
              if (ev.type !== "message_end") return false;
              const m = (ev as { message?: { customType?: unknown; content?: unknown } }).message;
              return m?.customType === "bg-task-done" && extractMessageText(m.content).includes("HANDOFF_1_DONE");
            }),
            false,
            "Cancelled __wake must never submit bg-task-done",
          );
          const b1 = await run("B_AFTER_H1");
          assert.deepEqual([b1.status, b1.finalSummary, b1.turns, b1.toolCalls], ["completed", "B_H1_OK", 1, 0]);

          // Scenario 2: session_tree branch switch during async agent_settled window after __wake was scheduled.
          const ev2 = client.events.length;
          const t2 = await startAndSettle("HANDOFF_NAV_A");
          await client.sendCommand(`/arm-handoff nav ${rootEntryId}`);
          const m2Settled = client.waitForEvent((ev) => ev.type === "agent_settled");
          assert.equal((await client.send({ type: "prompt", message: "MANUAL_H2" })).success, true);
          await m2Entered.promise;
          await waitForCondition(() => existsSync(flag2), 6_000);
          await waitBgIdleStatus(client, ev2);
          const t2Wait = wait(t2.taskId, { timeoutMs: 6_000 });
          releaseM2.resolve();
          await waitForCondition(() => existsSync(extFlags.navDone!), 5_000);
          await m2Settled;
          const t2Res = (await t2Wait) as BridgeTaskResult;
          await sleep(180);

          assert.deepEqual([t2Res.status, t2Res.error], ["cancelled", "session branch changed"]);
          assert.equal(wake2Calls, 0);
          assert.equal(
            client.events.slice(ev2).some((ev) => {
              if (ev.type !== "message_end") return false;
              const m = (ev as { message?: { customType?: unknown; content?: unknown } }).message;
              return m?.customType === "bg-task-done" && extractMessageText(m.content).includes("HANDOFF_2_DONE");
            }),
            false,
            "Branch-switched __wake must never submit bg-task-done on new branch",
          );
          const b2 = await run("B_AFTER_H2");
          assert.deepEqual([b2.status, b2.finalSummary, b2.turns, b2.toolCalls], ["completed", "B_H2_OK", 1, 0]);
          assert.deepEqual(unexpected, []);
          assert.equal(server.requests.some((r) => getAllUserTexts(r).includes("__wake")), false);
        } finally {
          releaseM1.resolve();
          releaseM2.resolve();
        }
      },
    );
  });

  it("R4 E2E-E (Scenario 3): two deferred bg tasks finishing during one manual run are both drained independently without loss or duplication", async () => {
    await withRpcBridge({ bridgeName: "r4-dual-bg" }, async ({ server, client, workDir, startAndSettle, wait }) => {
      const d1 = path.join(workDir, "dual1.done");
      const d2 = path.join(workDir, "dual2.done");
      const manualEntered = Promise.withResolvers<void>();
      const releaseManual = Promise.withResolvers<void>();
      let initStep = 0;
      let bg1WakeCalls = 0;
      let bg2WakeCalls = 0;
      const unexpected: string[] = [];

      server.setHandler(async (req) => {
        const last = getLastUserText(req);
        if (last.includes("DUAL_DEFERRED_A")) {
          initStep += 1;
          if (initStep === 1) return bashCall("d1", `sleep 0.3; touch ${JSON.stringify(d1)}; echo DUAL_BG_1_MARKER`);
          if (initStep === 2) return bashCall("d2", `sleep 0.45; touch ${JSON.stringify(d2)}; echo DUAL_BG_2_MARKER`);
          return { type: "text", text: "DUAL_WAITING" };
        }
        if (last.includes("MANUAL_HOLD_DUAL")) {
          manualEntered.resolve();
          await raceTimeout(releaseManual.promise, 8_000);
          return { type: "text", text: "MANUAL_DUAL_OK" };
        }
        if (last.includes("[bg-task-done]") && last.includes("DUAL_BG_1_MARKER")) {
          bg1WakeCalls += 1;
          return { type: "text", text: bg2WakeCalls > 0 ? "DUAL_BOTH_PROCESSED_FINAL" : "DUAL_GOT_FIRST" };
        }
        if (last.includes("[bg-task-done]") && last.includes("DUAL_BG_2_MARKER")) {
          bg2WakeCalls += 1;
          return { type: "text", text: bg1WakeCalls > 0 ? "DUAL_BOTH_PROCESSED_FINAL" : "DUAL_GOT_FIRST" };
        }
        unexpected.push(last);
        return { type: "text", text: "UNEXPECTED_DUAL" };
      });

      try {
        const evStart = client.events.length;
        const taskA = await startAndSettle("DUAL_DEFERRED_A");
        const manualSettled = client.waitForEvent((ev) => ev.type === "agent_settled");
        assert.equal((await client.send({ type: "prompt", message: "MANUAL_HOLD_DUAL" })).success, true);
        await manualEntered.promise;
        await waitForCondition(() => existsSync(d1) && existsSync(d2), 6_000);
        await waitBgIdleStatus(client, evStart);
        releaseManual.resolve();
        assert.equal((await manualSettled).aborted, false);

        const resA = (await wait(taskA.taskId, { timeoutMs: 10_000 })) as BridgeTaskResult;
        assert.deepEqual(unexpected, []);
        assert.equal(bg1WakeCalls, 1, "DUAL_BG_1 must wake A exactly once");
        assert.equal(bg2WakeCalls, 1, "DUAL_BG_2 must wake A exactly once");
        assert.deepEqual([resA.status, resA.finalSummary, resA.toolCalls, resA.turns], ["completed", "DUAL_BOTH_PROCESSED_FINAL", 2, 5]);
        assert.equal(server.requests.some((r) => getAllUserTexts(r).includes("__wake")), false);
      } finally {
        releaseManual.resolve();
      }
    });
  });

  it("R4 E2E-F (Scenario 4 + P1-1): A's own streaming in-run followUp keeps single-agent_start and lets subsequent B with own in-run bgB succeed in both followUpModes", async () => {
    for (const followUpMode of ["one-at-a-time", "all"] as const) {
      await withRpcBridge({ bridgeName: `r4-inrun-${followUpMode}` }, async ({ server, client, workDir, start, wait, cancel, run }) => {
        assert.equal((await client.send({ type: "set_follow_up_mode", mode: followUpMode })).success, true);

        const fNorm = path.join(workDir, `inrun-norm-${followUpMode}.done`);
        const f4a = path.join(workDir, `inrun-4a-${followUpMode}.done`);
        const f4b = path.join(workDir, `inrun-4b-${followUpMode}.done`);
        const fBgB = path.join(workDir, `inrun-bgb-${followUpMode}.done`);
        const proof4a = path.join(workDir, `proof-4a-${followUpMode}.txt`);
        const proof4b = path.join(workDir, `proof-4b-${followUpMode}.txt`);
        const normTurn2 = Promise.withResolvers<void>();
        const releaseNormTurn2 = Promise.withResolvers<void>();
        const turn2_4a = Promise.withResolvers<void>();
        const release4a = Promise.withResolvers<void>();
        const turn2_4b = Promise.withResolvers<void>();
        const release4b = Promise.withResolvers<void>();
        const turn2_BgB = Promise.withResolvers<void>();
        const releaseBgB = Promise.withResolvers<void>();
        let normStep = 0;
        let step4a = 0;
        let step4b = 0;
        let stepBgB = 0;
        let leak4a = 0;
        let leak4b = 0;
        let bgBWakeCalls = 0;
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const last = getLastUserText(req);
          if (last.includes("[bg-task-done]") && last.includes("INRUN_4A_BG")) {
            leak4a += 1;
            return bashCall("leak4a", `printf LEAK > ${JSON.stringify(proof4a)}`, {});
          }
          if (last.includes("[bg-task-done]") && last.includes("INRUN_4B_BG")) {
            leak4b += 1;
            return bashCall("leak4b", `printf LEAK > ${JSON.stringify(proof4b)}`, {});
          }
          if (last.includes("[bg-task-done]") && last.includes("INRUN_NORM_BG")) return { type: "text", text: "INRUN_FOLLOWUP_DONE" };
          if (last.includes("[bg-task-done]") && last.includes("INRUN_B_OWN_BG")) {
            bgBWakeCalls += 1;
            return { type: "text", text: "B_OWN_BG_PROCESSED_OK" };
          }
          if (last.includes("INRUN_NORMAL")) {
            normStep += 1;
            if (normStep === 1) return bashCall("in-norm", `sleep 0.25; touch ${JSON.stringify(fNorm)}; echo INRUN_NORM_BG`);
            normTurn2.resolve();
            await raceTimeout(releaseNormTurn2.promise, 8_000);
            return { type: "text", text: "INRUN_TURN2" };
          }
          if (last.includes("INRUN_CANCEL_4A")) {
            step4a += 1;
            if (step4a === 1) return bashCall("in-4a", `sleep 0.25; touch ${JSON.stringify(f4a)}; echo INRUN_4A_BG`);
            turn2_4a.resolve();
            await raceTimeout(release4a.promise, 8_000);
            return { type: "text", text: "4A_TURN2" };
          }
          if (last.includes("DELEGATE_B_4A")) return { type: "text", text: "B_AFTER_4A" };
          if (last.includes("INRUN_ABORT_4B")) {
            step4b += 1;
            if (step4b === 1) return bashCall("in-4b", `sleep 0.25; touch ${JSON.stringify(f4b)}; echo INRUN_4B_BG`);
            turn2_4b.resolve();
            await raceTimeout(release4b.promise, 8_000);
            return { type: "text", text: "4B_TURN2" };
          }
          if (last.includes("DELEGATE_B_WITH_OWN_BG")) {
            stepBgB += 1;
            if (stepBgB === 1) return bashCall("in-bgb", `sleep 0.25; touch ${JSON.stringify(fBgB)}; echo INRUN_B_OWN_BG`);
            turn2_BgB.resolve();
            await raceTimeout(releaseBgB.promise, 8_000);
            return { type: "text", text: "B_WAIT_OWN_BG" };
          }
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_4" };
        });

        try {
          // Native single-agent_start in-run followUp preserved when not cancelled/aborted.
          if (followUpMode === "one-at-a-time") {
            const evNorm = client.events.length;
            const norm = await start("INRUN_NORMAL");
            await normTurn2.promise;
            await waitForCondition(() => existsSync(fNorm), 6_000);
            await waitBgIdleStatus(client, evNorm);
            releaseNormTurn2.resolve();
            const normRes = (await wait(norm.taskId, { timeoutMs: 8_000 })) as BridgeTaskResult;
            const normAgentStarts = client.events.slice(evNorm).filter((ev) => ev.type === "agent_start").length;
            assert.equal(normAgentStarts, 1, "A's own streaming run must keep native single-agent_start followUp");
            assert.deepEqual([normRes.status, normRes.finalSummary, normRes.turns, normRes.toolCalls], ["completed", "INRUN_FOLLOWUP_DONE", 3, 1]);
          }

          // Subcase 4a: A's own streaming run receives in-run followUp -> external cancel(A) -> plain B stays clean.
          const ev4a = client.events.length;
          const t4a = await start("INRUN_CANCEL_4A");
          await turn2_4a.promise;
          await waitForCondition(() => existsSync(f4a), 6_000);
          await waitBgIdleStatus(client, ev4a);
          const cancelRes = await cancel(t4a.taskId);
          assert.ok(cancelRes.status === "cancelling" || cancelRes.status === "cancelled");
          release4a.resolve();
          assert.equal(((await wait(t4a.taskId, { timeoutMs: 6_000 })) as BridgeTaskResult).status, "cancelled");
          const b4a = await run("DELEGATE_B_4A");
          assert.deepEqual([b4a.status, b4a.finalSummary, b4a.turns, b4a.toolCalls], ["completed", "B_AFTER_4A", 1, 0]);
          assert.equal(leak4a, 0);
          assert.equal(existsSync(proof4a), false);

          // Subcase 4b + P1-1: A's own streaming run receives in-run followUp -> raw RPC abort (no clear_queue) ->
          // subsequent B spawns its OWN in-run bgB -> must neither wedge (one-at-a-time) nor drop bgB (all)!
          const ev4b = client.events.length;
          const t4b = await start("INRUN_ABORT_4B");
          await turn2_4b.promise;
          await waitForCondition(() => existsSync(f4b), 6_000);
          await waitBgIdleStatus(client, ev4b);
          const settled4b = client.waitForEvent((ev) => ev.type === "agent_settled");
          assert.equal((await client.send({ type: "abort" })).success, true);
          release4b.resolve();
          assert.equal((await settled4b).aborted, true);
          assert.equal(((await wait(t4b.taskId, { timeoutMs: 6_000 })) as BridgeTaskResult).status, "cancelled");

          const evBgB = client.events.length;
          const tBgB = await start("DELEGATE_B_WITH_OWN_BG");
          await turn2_BgB.promise;
          await waitForCondition(() => existsSync(fBgB), 6_000);
          await waitBgIdleStatus(client, evBgB);
          releaseBgB.resolve();
          const bOwnBg = (await wait(tBgB.taskId, { timeoutMs: 8_000 })) as BridgeTaskResult;
          assert.equal(bgBWakeCalls, 1, `${followUpMode}: B's own in-run bgB must be processed exactly once`);
          assert.deepEqual(
            [bOwnBg.status, bOwnBg.finalSummary, bOwnBg.toolCalls],
            ["completed", "B_OWN_BG_PROCESSED_OK", 1],
            `${followUpMode}: B with own in-run bgB after aborted A`,
          );
          assert.equal(leak4b, 0, `${followUpMode}: A's stale in-run wake must never run`);
          assert.equal(existsSync(proof4b), false);

          assert.deepEqual(unexpected, []);
          assert.equal(server.requests.some((r) => getAllUserTexts(r).includes("__wake") || getAllUserTexts(r).includes("__dispatch")), false);
        } finally {
          releaseNormTurn2.resolve();
          release4a.resolve();
          release4b.resolve();
          releaseBgB.resolve();
        }
      });
    }
  });
});

describe("Phase 6b: R5 turn_end boundary bg wake regressions", () => {
  it("R5-A: cancelling A after in-run bg completion preserves subsequent manual session and followUp in both followUpModes", async () => {
    for (const followUpMode of ["one-at-a-time", "all"] as const) {
      await withRpcBridge({ bridgeName: `r5a-${followUpMode}` }, async ({ server, client, workDir, socketDir, start, wait, cancel, run }) => {
        assert.equal((await client.send({ type: "set_follow_up_mode", mode: followUpMode })).success, true);
        const flagA = path.join(workDir, `r5a-${followUpMode}.done`);
        const turnA = createBlockedBgTurn({
          prompt: "R5A_DELEGATE_A",
          toolCallId: "r5a-bg",
          marker: "A_STALE_CONTENT",
          flagFile: flagA,
          turn2Reply: "A_TURN2",
          wakeReply: "A_STALE_WAKE_SHOULD_NOT_RUN",
        });
        const manualEntered = Promise.withResolvers<void>();
        const releaseManual = Promise.withResolvers<void>();
        let manualFollowUpCalls = 0;
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const handledA = await turnA.handle(req);
          if (handledA) return handledA;
          const last = getLastUserText(req);
          const batch = getTrailingUserTexts(req);
          if (batch.includes("MY_FOLLOWUP")) {
            manualFollowUpCalls += 1;
            return { type: "text", text: "MY_FOLLOWUP_OK" };
          }
          if (last.includes("NEW_USER")) {
            manualEntered.resolve();
            await raceTimeout(releaseManual.promise, 8_000);
            return { type: "text", text: "NEW_USER_REPLY" };
          }
          if (last.includes("R5A_DELEGATE_B")) {
            return { type: "text", text: "R5A_B_OK" };
          }
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_R5A" };
        });

        try {
          const evA = client.events.length;
          const taskA = await start("R5A_DELEGATE_A");
          await withTimeout(turnA.entered, `R5-A(${followUpMode}) A turn2`);
          await waitForCondition(() => existsSync(flagA), 6_000);
          await waitBgIdleStatus(client, evA);

          const settledAPromise = client.waitForEvent((ev) => ev.type === "agent_settled");
          const cancelRes = await cancel(taskA.taskId);
          assert.ok(cancelRes.status === "cancelling" || cancelRes.status === "cancelled");
          turnA.release();
          const resultA = (await withTimeout(wait(taskA.taskId, { timeoutMs: 6_000 }), `R5-A(${followUpMode}) wait A`)) as BridgeTaskResult;
          await withTimeout(settledAPromise, `R5-A(${followUpMode}) settled A`);

          const manualSettledPromise = client.waitForEvent((ev) => ev.type === "agent_settled");
          assert.equal((await client.send({ type: "prompt", message: "NEW_USER" })).success, true);
          await withTimeout(manualEntered.promise, `R5-A(${followUpMode}) manual turn`);
          assert.equal((await client.send({ type: "follow_up", message: "MY_FOLLOWUP" })).success, true);
          releaseManual.resolve();
          const manualSettled = await withTimeout(manualSettledPromise, `R5-A(${followUpMode}) manual settled`);

          const rpcState = await client.send({ type: "get_state" });
          const pendingMessageCount = (rpcState.data as { pendingMessageCount?: number } | undefined)?.pendingMessageCount;
          const [bridgeInfo] = await listBridges({ socketDir });

          assert.equal(resultA.status, "cancelled", `${followUpMode}: resultA.status`);
          assert.equal(manualSettled.aborted, false, `${followUpMode}: manualSettled.aborted`);
          assert.equal(manualFollowUpCalls, 1, `${followUpMode}: manualFollowUpCalls`);
          assert.equal(turnA.wakeCalls, 0, `${followUpMode}: oldWakeCalls`);
          assert.equal(pendingMessageCount, 0, `${followUpMode}: pendingMessageCount`);
          assert.equal(bridgeInfo?.busy, false, `${followUpMode}: bridgeInfo.busy`);

          const settledBPromise = client.waitForEvent((ev) => ev.type === "agent_settled");
          const resultB = await withTimeout(run("R5A_DELEGATE_B"), `R5-A(${followUpMode}) delegate B`);
          const settledB = await withTimeout(settledBPromise, `R5-A(${followUpMode}) B settled`);
          assert.equal(resultB.status, "completed");
          assert.equal(resultB.finalSummary, "R5A_B_OK");
          assert.equal(settledB.aborted, false);
          assert.deepEqual(unexpected, []);
        } finally {
          turnA.release();
          releaseManual.resolve();
        }
      });
    }
  });

  it("R5-B: cancel or direct RPC abort of A keeps subsequent delegate B un-aborted and history free of A's bg-task-done", async () => {
    for (const stopMode of ["cancel", "abort"] as const) {
      await withRpcBridge({ bridgeName: `r5b-${stopMode}` }, async ({ server, client, workDir, start, wait, cancel, run }) => {
        const markerA = `R5B_STALE_${stopMode.toUpperCase()}`;
        const flagA = path.join(workDir, `r5b-${stopMode}.done`);
        const turnA = createBlockedBgTurn({
          prompt: "R5B_DELEGATE_A",
          toolCallId: `r5b-${stopMode}`,
          marker: markerA,
          flagFile: flagA,
          turn2Reply: "A_TURN2",
          wakeReply: "A_STALE_WAKE",
        });
        let probeReq: CapturedChatRequest | undefined;
        let bReq: CapturedChatRequest | undefined;
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const handledA = await turnA.handle(req);
          if (handledA) return handledA;
          const last = getLastUserText(req);
          if (last.includes("R5B_DELEGATE_B")) {
            bReq = req;
            return { type: "text", text: "B_OK" };
          }
          if (last.includes("R5B_HISTORY_PROBE")) {
            probeReq = req;
            return { type: "text", text: "PROBE_OK" };
          }
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_R5B" };
        });

        try {
          const evA = client.events.length;
          const taskA = await start("R5B_DELEGATE_A");
          await withTimeout(turnA.entered, `R5-B(${stopMode}) A turn2`);
          await waitForCondition(() => existsSync(flagA), 6_000);
          await waitBgIdleStatus(client, evA);

          const settledAPromise = client.waitForEvent((ev) => ev.type === "agent_settled");
          if (stopMode === "cancel") {
            const cRes = await cancel(taskA.taskId);
            assert.ok(cRes.status === "cancelling" || cRes.status === "cancelled");
          } else {
            assert.equal((await client.send({ type: "abort" })).success, true);
          }
          turnA.release();
          const resA = (await withTimeout(wait(taskA.taskId, { timeoutMs: 6_000 }), `R5-B(${stopMode}) wait A`)) as BridgeTaskResult;
          await withTimeout(settledAPromise, `R5-B(${stopMode}) settled A`);
          assert.equal(resA.status, "cancelled");

          const evBeforeB = client.events.length;
          const realSettledBPromise = client.waitForEvent((ev) => ev.type === "agent_settled");
          const resultB = await withTimeout(run("R5B_DELEGATE_B"), `R5-B(${stopMode}) run B`);
          const realSettledB = await withTimeout(realSettledBPromise, `R5-B(${stopMode}) realSettledB`);
          const bEvents = client.events.slice(evBeforeB);
          const abortedAssistantInB = bEvents.some((ev) => {
            if (ev.type !== "message_end") return false;
            const m = ev.message as { role?: unknown; stopReason?: unknown } | undefined;
            return m?.role === "assistant" && m.stopReason === "aborted";
          });

          const probeRes = await withTimeout(run("R5B_HISTORY_PROBE"), `R5-B(${stopMode}) history probe`);
          assert.equal(probeRes.status, "completed");

          assert.equal(resultB.status, "completed", `${stopMode}: resultB.status`);
          assert.equal(resultB.finalSummary, "B_OK", `${stopMode}: resultB.finalSummary`);
          assert.equal(resultB.turns, 1, `${stopMode}: resultB.turns`);
          assert.equal(resultB.toolCalls, 0, `${stopMode}: resultB.toolCalls`);
          assert.equal(realSettledB.aborted, false, `${stopMode}: realSettledB.aborted`);
          assert.equal(abortedAssistantInB, false, `${stopMode}: no extra aborted assistant in B`);
          assert.equal(turnA.wakeCalls, 0, `${stopMode}: A wake must not run`);
          assert.equal(countBgDoneEvents(bEvents, markerA), 0, `${stopMode}: B must not see A bg-task-done event`);
          assert.ok(bReq && !hasBgDoneInMessages(bReq, markerA), `${stopMode}: B request must not contain A bg-task-done`);
          assert.ok(probeReq && !hasBgDoneInMessages(probeReq, markerA), `${stopMode}: history must not contain A bg-task-done`);
          assert.deepEqual(unexpected, []);
        } finally {
          turnA.release();
        }
      });
    }
  });

  it("R5-C: clear_queue (Alt+Up) during A's streaming run restores user followUp without wedging Bridge", async () => {
    await withRpcBridge({ bridgeName: "r5c-clear-queue" }, async ({ server, client, workDir, socketDir, start, wait, run }) => {
      const flagA = path.join(workDir, "r5c.done");
      const turnA = createBlockedBgTurn({
        prompt: "R5C_DELEGATE_A",
        toolCallId: "r5c-bg",
        marker: "R5C_BG_DONE",
        flagFile: flagA,
        turn2Reply: "A_TURN2_REPLY",
        wakeReply: "A_BG_PROCESSED_AFTER_CLEAR_QUEUE",
      });
      const unexpected: string[] = [];

      server.setHandler(async (req) => {
        const handledA = await turnA.handle(req);
        if (handledA) return handledA;
        const last = getLastUserText(req);
        if (last.includes("R5C_DELEGATE_B")) return { type: "text", text: "R5C_B_OK" };
        unexpected.push(last);
        return { type: "text", text: "UNEXPECTED_R5C" };
      });

      try {
        const evA = client.events.length;
        const taskA = await start("R5C_DELEGATE_A");
        await withTimeout(turnA.entered, "R5-C A turn2");
        await waitForCondition(() => existsSync(flagA), 6_000);
        await waitBgIdleStatus(client, evA);

        assert.equal((await client.send({ type: "follow_up", message: "USER_WANTS_TO_EDIT" })).success, true);
        const clearResp = await client.send({ type: "clear_queue" });
        assert.equal(clearResp.success, true);
        const restoredFollowUp = (clearResp.data as { followUp?: string[] } | undefined)?.followUp ?? [];
        assert.deepEqual(restoredFollowUp, ["USER_WANTS_TO_EDIT"]);

        turnA.release();
        const resultA = await withTimeout(wait(taskA.taskId, { timeoutMs: 2_500 }), "R5-C wait A");
        const rpcState = await client.send({ type: "get_state" });
        const pendingMessageCount = (rpcState.data as { pendingMessageCount?: number } | undefined)?.pendingMessageCount;
        const [bridgeInfo] = await listBridges({ socketDir });
        const agentStartsA = client.events.slice(evA).filter((ev) => ev.type === "agent_start").length;

        assert.equal(resultA.status, "completed", `R5-C wait(A) must not stay running: ${JSON.stringify(resultA)}`);
        assert.equal((resultA as BridgeTaskResult).finalSummary, "A_BG_PROCESSED_AFTER_CLEAR_QUEUE");
        assert.equal(turnA.wakeCalls, 1);
        assert.equal(agentStartsA, 1);
        assert.equal(pendingMessageCount, 0);
        assert.equal(bridgeInfo?.busy, false);

        const resultB = await withTimeout(run("R5C_DELEGATE_B"), "R5-C delegate B");
        assert.deepEqual([resultB.status, resultB.finalSummary], ["completed", "R5C_B_OK"]);
        assert.deepEqual(unexpected, []);
      } finally {
        turnA.release();
      }
    });
  });

  it("R5-D: clear_queue + abort on A does not degrade subsequent B and C to multi-agent_start wakes", async () => {
    await withRpcBridge({ bridgeName: "r5d-clear-abort" }, async ({ server, client, workDir, start, wait }) => {
      const makeTurn = (tag: string) =>
        createBlockedBgTurn({
          prompt: `R5D_PROMPT_${tag}`,
          toolCallId: `r5d-${tag}`,
          marker: `R5D_BG_${tag}`,
          flagFile: path.join(workDir, `r5d-${tag}.done`),
          turn2Reply: `R5D_T2_${tag}`,
          wakeReply: `R5D_DONE_${tag}`,
        });

      const turnCtrl = makeTurn("CTRL");
      const turnA = makeTurn("A");
      const turnB = makeTurn("B");
      const turnC = makeTurn("C");
      const turns = [turnCtrl, turnA, turnB, turnC];
      const unexpected: string[] = [];

      server.setHandler(async (req) => {
        for (const t of turns) {
          const res = await t.handle(req);
          if (res) return res;
        }
        unexpected.push(getLastUserText(req));
        return { type: "text", text: "UNEXPECTED_R5D" };
      });

      const runNormalTurn = async (tag: string, turn: ReturnType<typeof makeTurn>) => {
        const evStart = client.events.length;
        const settledPromise = client.waitForEvent((ev) => ev.type === "agent_settled");
        const st = await start(`R5D_PROMPT_${tag}`);
        await withTimeout(turn.entered, `R5-D ${tag} turn2`);
        await waitForCondition(() => existsSync(path.join(workDir, `r5d-${tag}.done`)), 6_000);
        await waitBgIdleStatus(client, evStart);
        turn.release();
        const res = (await withTimeout(wait(st.taskId, { timeoutMs: 8_000 }), `R5-D wait ${tag}`)) as BridgeTaskResult;
        const settled = await withTimeout(settledPromise, `R5-D settled ${tag}`);
        const agentStarts = client.events.slice(evStart).filter((ev) => ev.type === "agent_start").length;
        return { res, settled, agentStarts };
      };

      try {
        // Control group (no prior cancel).
        const ctrl = await runNormalTurn("CTRL", turnCtrl);
        assert.equal(ctrl.res.status, "completed");
        assert.equal(ctrl.agentStarts, 1, "control agent_start");
        assert.equal(turnCtrl.wakeCalls, 1, "control wakeCalls");
        assert.equal(ctrl.settled.aborted, false);

        // A: in-run bg finishes -> clear_queue + abort -> cancelled.
        const evA = client.events.length;
        const settledAPromise = client.waitForEvent((ev) => ev.type === "agent_settled");
        const stA = await start("R5D_PROMPT_A");
        await withTimeout(turnA.entered, "R5-D A turn2");
        await waitForCondition(() => existsSync(path.join(workDir, "r5d-A.done")), 6_000);
        await waitBgIdleStatus(client, evA);
        assert.equal((await client.send({ type: "clear_queue" })).success, true);
        assert.equal((await client.send({ type: "abort" })).success, true);
        turnA.release();
        await withTimeout(settledAPromise, "R5-D settled A");
        const resA = (await withTimeout(wait(stA.taskId, { timeoutMs: 6_000 }), "R5-D wait A")) as BridgeTaskResult;
        assert.equal(resA.status, "cancelled");
        assert.equal(turnA.wakeCalls, 0);

        // B and C: consecutive tasks with own in-run bg must each keep single agent_start.
        const b = await runNormalTurn("B", turnB);
        assert.equal(b.res.status, "completed");
        assert.equal(b.res.finalSummary, "R5D_DONE_B");
        assert.equal(b.agentStarts, 1, "B agent_start must remain 1 after A clear_queue+abort");
        assert.equal(turnB.wakeCalls, 1);
        assert.equal(b.settled.aborted, false);

        const c = await runNormalTurn("C", turnC);
        assert.equal(c.res.status, "completed");
        assert.equal(c.res.finalSummary, "R5D_DONE_C");
        assert.equal(c.agentStarts, 1, "C agent_start must remain 1 after A clear_queue+abort");
        assert.equal(turnC.wakeCalls, 1);
        assert.equal(c.settled.aborted, false);
        assert.deepEqual(unexpected, []);
      } finally {
        for (const t of turns) t.release();
      }
    });
  });

  it("R5-E: turn_end handles real bash across model reply, foreground tool, dual bg, prior boundary entries, and error/abort", async () => {
    await withRpcBridge(
      {
        bridgeName: "r5e-turn-end",
        buildExtensions: async (root) => {
          const priorExt = path.join(root, "prior-boundary-ext.ts");
          await writeFile(
            priorExt,
            `export default function (pi) {
  let seq = 0;
  pi.on("turn_end", (event) => {
    if (event.outcome !== "completed" || event.toolResults.length > 0) return undefined;
    seq += 1;
    return {
      entries: [...event.entries, { type: "custom", customType: "prior-boundary-marker", data: { seq } }],
    };
  });
}\n`,
            "utf8",
          );
          return [priorExt, ENTRY_PATH];
        },
      },
      async ({ server, client, workDir, start, wait, run }) => {
        const dualF1 = path.join(workDir, "r5e-d1.done");
        const dualF2 = path.join(workDir, "r5e-d2.done");
        const errFlag = path.join(workDir, "r5e-err.done");
        const dualEntered = Promise.withResolvers<void>();
        const releaseDual = Promise.withResolvers<void>();
        const errEntered = Promise.withResolvers<void>();
        const releaseErr = Promise.withResolvers<void>();

        let fgStep = 0;
        let fgBgCalls = 0;
        let dualStep = 0;
        const dualOrder: string[] = [];
        let errStep = 0;
        let errWakeCalls = 0;
        let formattedWakeText = "";
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const last = getLastUserText(req);
          const batch = getTrailingUserTexts(req);
          if (batch.includes("[bg-task-done]") && batch.includes("R5E_FG_BG_MARKER")) {
            fgBgCalls += 1;
            formattedWakeText = last;
            return { type: "text", text: "R5E_FG_COMPLETE" };
          }
          if (batch.includes("[bg-task-done]") && batch.includes("R5E_DUAL_1")) {
            dualOrder.push("1");
            return { type: "text", text: dualOrder.length === 2 ? "R5E_DUAL_FINAL" : "R5E_DUAL_GOT_1" };
          }
          if (batch.includes("[bg-task-done]") && batch.includes("R5E_DUAL_2")) {
            dualOrder.push("2");
            return { type: "text", text: dualOrder.length === 2 ? "R5E_DUAL_FINAL" : "R5E_DUAL_GOT_2" };
          }
          if (batch.includes("[bg-task-done]") && batch.includes("R5E_ERR_MARKER")) {
            errWakeCalls += 1;
            return { type: "text", text: "ERR_SHOULD_NOT_CONTINUE" };
          }
          if (last.includes("R5E_FG_CASE")) {
            fgStep += 1;
            if (fgStep === 1) return bashCall("e-bg", "sleep 0.25; echo R5E_FG_BG_MARKER");
            if (fgStep === 2) return bashCall("e-fg", "sleep 0.7; echo R5E_FG_TOOL_OUT", { yieldSeconds: 5 });
            return { type: "text", text: "R5E_FG_TOOL_PROCESSED" };
          }
          if (last.includes("R5E_DUAL_CASE")) {
            dualStep += 1;
            if (dualStep === 1) return bashCall("e-d1", `sleep 0.2; touch ${JSON.stringify(dualF1)}; echo R5E_DUAL_1`);
            if (dualStep === 2) return bashCall("e-d2", `sleep 0.35; touch ${JSON.stringify(dualF2)}; echo R5E_DUAL_2`);
            dualEntered.resolve();
            await raceTimeout(releaseDual.promise, 8_000);
            return { type: "text", text: "R5E_DUAL_WAIT" };
          }
          if (last.includes("R5E_ERR_CASE")) {
            errStep += 1;
            if (errStep === 1) return bashCall("e-err", `sleep 0.2; touch ${JSON.stringify(errFlag)}; echo R5E_ERR_MARKER`);
            errEntered.resolve();
            await raceTimeout(releaseErr.promise, 8_000);
            return { type: "http_error", status: 400, body: JSON.stringify({ error: "mock 400 on turn2" }) };
          }
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_R5E" };
        });

        try {
          // 1) Background finishes during foreground tool execution -> tool result processed first,
          // then bg wake committed at turn_end preserving prior extension's boundary entry, single agent_start.
          const evFg = client.events.length;
          const fgRes = await withTimeout(run("R5E_FG_CASE", { timeoutMs: 12_000 }), "R5-E fg case");
          const fgEvents = client.events.slice(evFg);
          assert.deepEqual([fgRes.status, fgRes.finalSummary], ["completed", "R5E_FG_COMPLETE"]);
          assert.equal(fgBgCalls, 1);
          assert.equal(fgEvents.filter((ev) => ev.type === "agent_start").length, 1);
          assert.equal(countBgDoneEvents(fgEvents, "R5E_FG_BG_MARKER"), 1);
          assert.ok(
            fgEvents.some(
              (ev) => ev.type === "entry_appended" && (ev.entry as { customType?: unknown } | undefined)?.customType === "prior-boundary-marker",
            ),
            "prior extension boundary entry must be preserved",
          );
          assert.match(
            formattedWakeText,
            /^\[bg-task-done\] Task bg-\S+ finished with status=completed exitCode=0 duration=\d+\.\ds\nCommand: .*R5E_FG_BG_MARKER\nLog file: .+\n\nOutput tail:\nR5E_FG_BG_MARKER/,
          );

          // 2) Two bg tasks finish within the same run -> both processed strictly once in order, single agent_start.
          const evDual = client.events.length;
          const dualStart = await start("R5E_DUAL_CASE");
          await withTimeout(dualEntered.promise, "R5-E dual turn3");
          await waitForCondition(() => existsSync(dualF1) && existsSync(dualF2), 6_000);
          await waitBgIdleStatus(client, evDual);
          releaseDual.resolve();
          const dualRes = (await withTimeout(wait(dualStart.taskId, { timeoutMs: 8_000 }), "R5-E wait dual")) as BridgeTaskResult;
          const dualEvents = client.events.slice(evDual);
          assert.deepEqual([dualRes.status, dualRes.finalSummary], ["completed", "R5E_DUAL_FINAL"]);
          assert.deepEqual(dualOrder, ["1", "2"]);
          assert.equal(dualEvents.filter((ev) => ev.type === "agent_start").length, 1);
          assert.equal(countBgDoneEvents(dualEvents, "R5E_DUAL_1"), 1);
          assert.equal(countBgDoneEvents(dualEvents, "R5E_DUAL_2"), 1);

          // 3) Model error (outcome="error") while turn wake is staged -> no continuation, fails cleanly (not wedged).
          const evErr = client.events.length;
          const errStart = await start("R5E_ERR_CASE");
          await withTimeout(errEntered.promise, "R5-E err turn2");
          await waitForCondition(() => existsSync(errFlag), 6_000);
          await waitBgIdleStatus(client, evErr);
          releaseErr.resolve();
          const errRes = (await withTimeout(wait(errStart.taskId, { timeoutMs: 6_000 }), "R5-E wait err")) as BridgeTaskResult;
          assert.equal(errRes.status, "failed");
          assert.ok(errRes.error && errRes.error.length > 0);
          assert.equal(errWakeCalls, 0);
          assert.equal(countBgDoneEvents(client.events.slice(evErr), "R5E_ERR_MARKER"), 0);
          assert.deepEqual(unexpected, []);
        } finally {
          releaseDual.resolve();
          releaseErr.resolve();
        }
      },
    );
  });

  it("R5-F: bg finishing after final turn_end and before agent_settled hands off to __wake without loss or duplication", async () => {
    const gapEnteredRef = { path: "" };
    const gapFlagRef = { path: "" };
    await withRpcBridge(
      {
        bridgeName: "r5f-gap",
        buildExtensions: async (root) => {
          gapEnteredRef.path = path.join(root, "work", "r5f-entered-gap.flag");
          gapFlagRef.path = path.join(root, "work", "r5f-gap.done");
          const ext = path.join(root, "gap-hold-ext.ts");
          await writeFile(
            ext,
            `import { existsSync, writeFileSync } from "node:fs";
export default function (pi) {
  let held = false;
  pi.on("agent_before_settle", async (event) => {
    if (held || event.outcome !== "completed") return undefined;
    held = true;
    writeFileSync(${JSON.stringify(gapEnteredRef.path)}, "entered");
    const deadline = Date.now() + 6000;
    while (!existsSync(${JSON.stringify(gapFlagRef.path)}) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 120));
    return undefined;
  });
}\n`,
            "utf8",
          );
          return [ENTRY_PATH, ext];
        },
      },
      async ({ server, client, workDir, run }) => {
        const enteredPath = path.join(workDir, "r5f-entered-gap.flag");
        const flagPath = path.join(workDir, "r5f-gap.done");
        let step = 0;
        let wakeCalls = 0;
        const unexpected: string[] = [];

        server.setHandler((req) => {
          const last = getLastUserText(req);
          if (last.includes("[bg-task-done]") && last.includes("R5F_GAP_MARKER")) {
            wakeCalls += 1;
            return { type: "text", text: "R5F_GAP_RECOVERED_OK" };
          }
          if (last.includes("R5F_START")) {
            step += 1;
            if (step === 1) {
              return bashCall(
                "r5f-bg",
                `while [ ! -f ${JSON.stringify(enteredPath)} ]; do sleep 0.02; done; touch ${JSON.stringify(flagPath)}; echo R5F_GAP_MARKER`,
              );
            }
            return { type: "text", text: "R5F_TURN2_FAST" };
          }
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_R5F" };
        });

        const evStart = client.events.length;
        const res = await withTimeout(run("R5F_START", { timeoutMs: 12_000 }), "R5-F gap handoff");
        const events = client.events.slice(evStart);
        assert.deepEqual([res.status, res.finalSummary], ["completed", "R5F_GAP_RECOVERED_OK"]);
        assert.equal(wakeCalls, 1);
        assert.equal(events.filter((ev) => ev.type === "agent_start").length, 2, "must promote post-turn_end gap wake to independent __wake run");
        assert.equal(countBgDoneEvents(events, "R5F_GAP_MARKER"), 1);
        assert.equal(server.requests.some((r) => getAllUserTexts(r).includes("__wake")), false);
        assert.deepEqual(unexpected, []);
      },
    );
  });

  it("R5-G: isolates async agent_settled idle wake vs fire-and-forget ext command and drops orphan bg from failed A before B", async () => {
    // 1) BLOCKING-1: bg completing during async agent_settled alongside a fire-and-forget extension command
    // must back off cleanly via __wake instead of entering the unrelated run's followUpQueue or wedging A.
    const settledHoldRef = { entered: "", bgDone: "" };
    await withRpcBridge(
      {
        bridgeName: "r5g-settled-race",
        buildExtensions: async (root) => {
          settledHoldRef.entered = path.join(root, "work", "settled-entered.flag");
          settledHoldRef.bgDone = path.join(root, "work", "r5g-bg1.done");
          const ext = path.join(root, "r5g-ext.ts");
          await writeFile(
            ext,
            `import { existsSync, writeFileSync } from "node:fs";
export default function (pi) {
  let armed = false;
  pi.registerCommand("arm-settled-hold", { description: "arm", async handler() { armed = true; } });
  pi.registerCommand("fire-other-ext", {
    description: "fire",
    async handler() {
      pi.sendMessage({ customType: "other-ext-job", display: true, content: "OTHER_EXT_RUN", details: {} }, { triggerTurn: true, deliverAs: "followUp" });
    },
  });
  pi.on("agent_settled", async () => {
    if (!armed) return;
    armed = false;
    writeFileSync(${JSON.stringify(settledHoldRef.entered)}, "1");
    const deadline = Date.now() + 6000;
    while (!existsSync(${JSON.stringify(settledHoldRef.bgDone)}) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 150));
  });
}\n`,
            "utf8",
          );
          return [ENTRY_PATH, ext];
        },
      },
      async ({ server, client, workDir, start, wait }) => {
        const releaseBg = path.join(workDir, "r5g-release.flag");
        const bgDone = path.join(workDir, "r5g-bg1.done");
        const otherEntered = Promise.withResolvers<void>();
        const releaseOther = Promise.withResolvers<void>();
        let aStep = 0;
        let aWakeCalls = 0;
        let otherCalls = 0;
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const last = getLastUserText(req);
          const batch = getTrailingUserTexts(req);
          if (batch.includes("[bg-task-done]") && batch.includes("R5G_SETTLED_BG")) {
            aWakeCalls += 1;
            return { type: "text", text: "R5G_A_WOKE_CLEANLY" };
          }
          if (last.includes("R5G_START_A")) {
            aStep += 1;
            if (aStep === 1) {
              return bashCall(
                "r5g-bg",
                `while [ ! -f ${JSON.stringify(releaseBg)} ]; do sleep 0.02; done; touch ${JSON.stringify(bgDone)}; echo R5G_SETTLED_BG`,
              );
            }
            return { type: "text", text: "R5G_A_WAITING" };
          }
          if (last.includes("OTHER_EXT_RUN")) {
            otherCalls += 1;
            otherEntered.resolve();
            await raceTimeout(releaseOther.promise, 6_000);
            return { type: "text", text: "OTHER_EXT_OK" };
          }
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_R5G_1" };
        });

        try {
          await client.sendCommand("/arm-settled-hold");
          const taskA = await start("R5G_START_A");
          await waitForCondition(() => existsSync(settledHoldRef.entered), 6_000);
          // Queue /fire-other-ext first, then let bg finish during the SAME async agent_settled window!
          const fireCmdPromise = client.sendCommand("/fire-other-ext");
          await sleep(40);
          await writeFile(releaseBg, "go", "utf8");
          await withTimeout(otherEntered.promise, "R5-G other ext entered");
          releaseOther.resolve();
          await withTimeout(fireCmdPromise, "R5-G fire-other-ext response");

          const resA = (await withTimeout(wait(taskA.taskId, { timeoutMs: 8_000 }), "R5-G wait A")) as BridgeTaskResult;
          assert.deepEqual([resA.status, resA.finalSummary], ["completed", "R5G_A_WOKE_CLEANLY"]);
          assert.equal(otherCalls, 1);
          assert.equal(aWakeCalls, 1);
          assert.deepEqual(unexpected, []);
        } finally {
          await writeFile(releaseBg, "go", "utf8").catch(() => {});
          releaseOther.resolve();
        }
      },
    );

    // 2) BLOCKING-2: A fails on model HTTP 400 while its bg task is still running -> orphan bg completes during B
    // must be dropped (0 LLM calls, not injected into B's followUpQueue or history).
    await withRpcBridge({ bridgeName: "r5g-orphan-bg" }, async ({ server, client, workDir, start, wait }) => {
      const releaseOrphan = path.join(workDir, "r5g-orphan-release.flag");
      const orphanDone = path.join(workDir, "r5g-orphan.done");
      const bEntered = Promise.withResolvers<void>();
      const releaseB = Promise.withResolvers<void>();
      let aStep = 0;
      let orphanWakeCalls = 0;
      let bReq: CapturedChatRequest | undefined;
      const unexpected: string[] = [];

      server.setHandler(async (req) => {
        const last = getLastUserText(req);
        const batch = getTrailingUserTexts(req);
        if (batch.includes("[bg-task-done]") && batch.includes("R5G_ORPHAN_BG")) {
          orphanWakeCalls += 1;
          return { type: "text", text: "ORPHAN_SHOULD_NOT_RUN" };
        }
        if (last.includes("R5G_FAIL_A")) {
          aStep += 1;
          if (aStep === 1) {
            return bashCall(
              "r5g-orph",
              `while [ ! -f ${JSON.stringify(releaseOrphan)} ]; do sleep 0.02; done; touch ${JSON.stringify(orphanDone)}; echo R5G_ORPHAN_BG`,
            );
          }
          return { type: "http_error", status: 400, body: JSON.stringify({ error: "mock 400 with live bg" }) };
        }
        if (last.includes("R5G_CLEAN_B")) {
          bReq = req;
          bEntered.resolve();
          await raceTimeout(releaseB.promise, 6_000);
          return { type: "text", text: "B_CLEAN_AFTER_ERR" };
        }
        unexpected.push(last);
        return { type: "text", text: "UNEXPECTED_R5G_2" };
      });

      try {
        const settledAPromise = client.waitForEvent((ev) => ev.type === "agent_settled");
        const taskA = await start("R5G_FAIL_A");
        const resA = (await withTimeout(wait(taskA.taskId, { timeoutMs: 6_000 }), "R5-G wait failed A")) as BridgeTaskResult;
        await withTimeout(settledAPromise, "R5-G settled failed A");
        assert.equal(resA.status, "failed");

        const evBeforeB = client.events.length;
        const settledBPromise = client.waitForEvent((ev) => ev.type === "agent_settled");
        const taskB = await start("R5G_CLEAN_B");
        await withTimeout(bEntered.promise, "R5-G B entered");
        await writeFile(releaseOrphan, "go", "utf8");
        await waitForCondition(() => existsSync(orphanDone), 6_000);
        await waitBgIdleStatus(client, 0);
        releaseB.resolve();
        const resB = (await withTimeout(wait(taskB.taskId, { timeoutMs: 6_000 }), "R5-G wait B")) as BridgeTaskResult;
        const settledB = await withTimeout(settledBPromise, "R5-G settled B");

        assert.deepEqual([resB.status, resB.finalSummary, resB.turns, resB.toolCalls], ["completed", "B_CLEAN_AFTER_ERR", 1, 0]);
        assert.equal(settledB.aborted, false);
        assert.equal(orphanWakeCalls, 0);
        assert.equal(countBgDoneEvents(client.events.slice(evBeforeB), "R5G_ORPHAN_BG"), 0);
        assert.ok(bReq && !hasBgDoneInMessages(bReq, "R5G_ORPHAN_BG"));
        assert.deepEqual(unexpected, []);
      } finally {
        await writeFile(releaseOrphan, "go", "utf8").catch(() => {});
        releaseB.resolve();
      }
    });
  });
});
