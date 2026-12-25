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

function armSettled(
  client: RpcPiClient,
  count = 1,
  predicate?: (ev: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  let seen = 0;
  const promise = client.waitForEvent((ev) => {
    if (ev.type !== "agent_settled" || (predicate && !predicate(ev))) return false;
    seen += 1;
    return seen >= count;
  });
  promise.catch(() => {});
  return promise;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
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
  turn2Reply?: string;
  turn2Response?: MockTurnResponse;
  wakeReply: string;
  proofFile?: string;
  delaySec?: number;
}

function createBlockedBgTurn(spec: BlockedBgTurnSpec) {
  let step = 0;
  let wakeCalls = 0;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    spec,
    get wakeCalls() { return wakeCalls; },
    entered: entered.promise,
    release: () => release.resolve(),
    async handle(req: CapturedChatRequest): Promise<MockTurnResponse | null> {
      const last = getLastUserText(req);
      const batch = getTrailingUserTexts(req);
      if (batch.includes("[bg-task-done]") && batch.includes(spec.marker)) {
        wakeCalls += 1;
        if (spec.proofFile) {
          return bashCall(`${spec.toolCallId}-proof`, `printf LEAK > ${JSON.stringify(spec.proofFile)}`, {});
        }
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
        return spec.turn2Response ?? { type: "text", text: spec.turn2Reply ?? "TURN2" };
      }
      return null;
    },
  };
}

async function runBlockedBgTurn(
  env: {
    client: RpcPiClient;
    start: (task: string) => ReturnType<typeof startBridgeTask>;
    wait: (taskId: string, extra?: { timeoutMs?: number }) => ReturnType<typeof waitBridgeTask>;
  },
  turn: ReturnType<typeof createBlockedBgTurn>,
  label: string,
  onReady?: (taskId: string) => Promise<void>,
  waitTimeoutMs = 8_000,
) {
  const evStart = env.client.events.length;
  const settledPromise = armSettled(env.client);
  const st = await env.start(turn.spec.prompt);
  await withTimeout(turn.entered, `${label} turn2`);
  await waitForCondition(() => existsSync(turn.spec.flagFile), 6_000);
  await waitBgIdleStatus(env.client, evStart);
  if (onReady) await onReady(st.taskId);
  turn.release();
  const res = await withTimeout(env.wait(st.taskId, { timeoutMs: waitTimeoutMs }), `${label} wait`, waitTimeoutMs + 2_000);
  const settled = await withTimeout(settledPromise, `${label} settled`);
  const events = env.client.events.slice(evStart);
  const agentStarts = events.filter((ev) => ev.type === "agent_start").length;
  return { taskId: st.taskId, res, settled, events, agentStarts };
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
    publishFakeBgTask(p: { id: string; bridgeTaskId?: string; command?: string; goalRunId?: string }): BgTaskRecord {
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
    runTurn: (opts: {
      startEvent: Record<string, unknown>;
      useLastCtx?: boolean;
      aborted?: boolean;
      reply?: string;
      body?: () => Promise<void>;
    }) => Promise<void>;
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
    const runInLastSendContext = <R>(cb: () => R) => (lastSendSnapshot ?? ((f: () => R) => f()))(cb);
    const runTurn = async (o: {
      startEvent: Record<string, unknown>;
      useLastCtx?: boolean;
      aborted?: boolean;
      reply?: string;
      body?: () => Promise<void>;
    }) => {
      const exec = async () => {
        idle = false;
        await runHandlers("before_agent_start", o.startEvent);
        if (o.body) await o.body();
        if (o.reply) await runHandlers("message_end", { message: { role: "assistant", content: [{ type: "text", text: o.reply }] } });
        idle = true;
        await runHandlers("agent_settled", { aborted: o.aborted ?? false });
      };
      await (o.useLastCtx ? runInLastSendContext(exec) : exec());
    };
    try {
      process.env.TMPDIR = tmpDir;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      await extensionDefault(fakePi);
      await runHandlers("session_start", {});
      await fn({
        root, socketDir, tools, commands, sentMessages, notices, ctx, runHandlers, runTurn,
        hasWidget: (key) => mounted.has(key),
        setIdle: (v) => { idle = v; },
        doneLine: () => stripVTControlCharacters(mounted.get(DONE_WIDGET_KEY)?.render(80)[0] ?? ""),
        lastPrompt: () => lastUserPrompt,
        runInLastSendContext,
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
      return (await withTimeout(
        wait(st.taskId, { target: st.bridgeId, timeoutMs: extra?.timeoutMs }),
        `run(${task.slice(0, 32)})`,
        (extra?.timeoutMs ?? 15_000) + 2_000,
      )) as BridgeTaskResult;
    };

    const exts = opts.buildExtensions ? await opts.buildExtensions(root) : [ENTRY_PATH];
    const client = opts.skipDefaultClient ? (null as unknown as RpcPiClient) : spawnClient(exts);
    if (opts.bridgeName && !opts.skipDefaultClient) await client.sendCommand(`/bridge on ${opts.bridgeName}`);
    const startAndSettle = async (task: string, target?: string) => {
      const settled = armSettled(client);
      const st = await start(task, target);
      await withTimeout(settled, `startAndSettle(${task.slice(0, 32)})`);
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

        // Long-poll timeout, AbortSignal disconnect isolation, idle bg wake, byte caps, cache cap 20.
        const st = await h.start("bg long-poll");
        h.setIdle(false);
        await h.startRunForLastPrompt();
        await h.emit("tool_execution_start", { toolCallId: "tc-1", toolName: "bash", args: {} });
        const bgRec = h.publishFakeBgTask({ id: "bg-nw-1", bridgeTaskId: st.taskId, command: "sleep 1" });
        await h.emit("tool_execution_end", { toolCallId: "tc-1", toolName: "bash", result: {}, isError: false });
        await h.emitAssistant("waiting for bg");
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
        const bgMsg = { customType: "bg-task-done", content: "[bg-task-done] bg-nw-1", display: true, details: { taskId: "bg-nw-1" } };
        assert.equal(
          h.controller.onBgTaskComplete({ task: { ...bgRec, status: "completed", exitCode: 0 }, tailPreview: emptyTail }, true, bgMsg),
          "defer",
        );
        h.setIdle(false);
        await h.emit("before_agent_start", { type: "before_agent_start", messageType: "custom", message: bgMsg });
        await h.emitAssistant("中文摘要测试".repeat(2000), {
          usage: { input: 10, output: 20, cacheRead: 3, cacheWrite: 4, totalTokens: 37, cost: { total: 0.01 } },
        });
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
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
            await withTimeout(releaseKill.promise, "releaseKill");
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

      const makeBgMsg = (bgId: string, branchEpoch = h.state.branchEpoch) => ({
        customType: "bg-task-done",
        content: `[bg-task-done] ${bgId}`,
        display: true,
        details: { taskId: bgId, branchEpoch },
      });

      const completeBg = (rec: BgTaskRecord, triggerTurn = true) => {
        h.state.bgTasks.get(rec.id)!.status = "completed";
        return h.controller.onBgTaskComplete(
          { task: { ...rec, status: "completed", exitCode: 0 }, tailPreview: emptyTail },
          triggerTurn,
          makeBgMsg(rec.id, rec.branchEpoch),
          h.ctx,
        );
      };

      const runIdleWake = async (bgId: string, reply: string) => {
        h.setIdle(false);
        await h.emit("before_agent_start", { type: "before_agent_start", messageType: "custom", message: makeBgMsg(bgId) });
        await h.emitAssistant(reply);
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
      };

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
        await withTimeout(killStarted.promise, "killStarted goal");
        assert.equal((await h.cancel(gSlow.taskId)).status, "cancelling");
        releaseKill.resolve();
        assert.equal((await cancelGoal1).status, "cancelled");
        assert.equal((await waitGoalSlow).status, "cancelled");
        assert.equal(goalSettledEarly, false, "wait must not settle via onGoalTerminal before killTask finishes");
        assert.equal(killCalls, 1, "duplicate cancel must not invoke killTask twice");
        assert.equal(h.state.goal.active, false);

        // 2b) P1-A: while slow killTask awaits bg-mid-2, message_end never aborts runs,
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
        assert.equal(completeBg(bg1), "defer");

        const cancelMid = h.cancel(tMid.taskId);
        await withTimeout(killStarted.promise, "killStarted mid");
        const abortsBefore = h.getAbortCalls();
        await h.emit("message_end", { type: "message_end", message: makeBgMsg("bg-mid-1") });
        assert.equal(h.getAbortCalls(), abortsBefore, "message_end must never abort runs for bg-task-done");
        assert.equal(h.state.bridgeAbortKind, "none");
        assert.equal(
          h.controller.interceptStaleBeforeAgentStart(
            { type: "before_agent_start", messageType: "custom", message: makeBgMsg("bg-mid-1") },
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

        // 4) CANCEL_FAILED: retryable failures (throw/not_ok/still_running), streaming, natural exit, turn wake, and mid-cleanup exit.
        killMode = "throw";
        const { st: tFail } = await enterBgWait("stubborn bg", "bg-stub");
        await expectBridgeError(() => h.cancel(tFail.taskId), "CANCEL_FAILED", /EPERM/);
        assert.equal(h.state.bgTasks.get("bg-stub")?.status, "running");
        assert.equal((await h.wait(tFail.taskId, { timeoutMs: 40 })).status, "running");
        killMode = "not_ok";
        await expectBridgeError(() => h.cancel(tFail.taskId), "CANCEL_FAILED");
        killMode = "still_running";
        await expectBridgeError(() => h.cancel(tFail.taskId), "CANCEL_FAILED", /still running/);
        killMode = "ok";
        assert.equal((await h.cancel(tFail.taskId)).status, "cancelled");
        assert.equal((await h.wait(tFail.taskId)).status, "cancelled");

        // Streaming CANCEL_FAILED with an in-run turn wake + natural exit never wedges.
        killMode = "throw";
        const { st: tCfA, rec: cfStub } = await enterBgWait("cf-turn", "bg-cf-stub", { reply: "w" });
        const cfTurn = h.publishFakeBgTask({ id: "bg-cf-turn", bridgeTaskId: tCfA.taskId });
        h.setIdle(false);
        h.state.currentRunBridgeTaskId = tCfA.taskId;
        assert.equal(completeBg(cfTurn), "defer");
        await expectBridgeError(() => h.cancel(tCfA.taskId), "CANCEL_FAILED");
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: true }, h.ctx);
        assert.equal(h.controller.getState().activeTaskId, tCfA.taskId);
        assert.equal(completeBg(cfStub), "drop");
        assert.equal((await h.wait(tCfA.taskId)).status, "failed");
        killMode = "ok";

        // Stubborn bg exiting naturally DURING cancelCleanup still settles failed cleanly.
        const { st: tCfB, rec: cfDuring } = await enterBgWait("cf-during", "bg-cf-during", { reply: "w" });
        customKill = async (id) => {
          if (id === "bg-cf-during") {
            completeBg(cfDuring);
            return { ok: false, alreadyFinished: false, reason: "EPERM" };
          }
          return { ok: true, alreadyFinished: false };
        };
        try {
          await expectBridgeError(() => h.cancel(tCfB.taskId), "CANCEL_FAILED");
        } finally {
          customKill = undefined;
        }
        assert.equal((await h.wait(tCfB.taskId)).status, "failed");

        // 5) P1-B: cancelled /goal intercepts deferred goal-wake & pre-start cancel consumes token.status="done".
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
        h.state.bridgeAbortKind = "none";

        const gP1b = await h.start("/goal P1-B cancel pre-start --max-turns 2");
        const gId = h.state.goal.goalRunId!;
        assert.equal((await h.cancel(gP1b.taskId)).status, "cancelled");
        h.runInLastSendContext(() => {
          assert.equal(
            h.controller.interceptStaleBeforeAgentStart(
              { type: "before_agent_start", messageType: "custom", message: { customType: GOAL_START_MESSAGE_TYPE, details: { goalRunId: gId } } },
              h.ctx,
            ),
            true,
          );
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

        // 6) Deferred bg wake: unrelated run defers, rejects spoofed/unsent, backs off if busy, then drains Stage 2 via __wake.
        const { st: tRec, rec: rBg1 } = await enterBgWait("deferred stage 1", "bg-rec-1", { reply: "waiting" });
        h.setIdle(false);
        await h.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "progress?" });
        await h.emit("tool_execution_start", { toolCallId: "u-tc", toolName: "read", args: {} });
        await h.emitAssistant("User side-chat reply.");
        assert.equal(completeBg(rBg1), "defer");
        assert.equal(h.state.currentRunBridgeTaskId, null);

        const msgsBeforeSpoof = h.sentMessages.length;
        await h.emit("before_agent_start", { type: "before_agent_start", messageType: "custom", message: makeBgMsg("bg-rec-1") });
        await h.runBridgeCommand("__wake bogusnonce");
        assert.equal(h.state.currentRunBridgeTaskId, null);
        assert.equal(h.sentMessages.length, msgsBeforeSpoof);

        // Busy handoff back-off preserves deferred wake until next idle settlement.
        h.setDeferDispatch(true);
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        const busyWakeCmd = h.dispatchArgs.at(-1)!;
        assert.ok(busyWakeCmd.startsWith("__wake "));
        h.setIdle(false);
        await h.runBridgeCommand(busyWakeCmd);
        assert.equal(h.sentMessages.length, msgsBeforeSpoof);
        assert.equal(h.controller.hasPendingBgWake(), true);
        h.setDeferDispatch(false);

        const sentBeforeWake = h.sentMessages.length;
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        assert.equal(h.sentMessages.length, sentBeforeWake + 1);
        assert.equal(h.sentMessages.at(-1)?.msg?.details?.taskId, "bg-rec-1");

        h.setIdle(false);
        await h.emit("before_agent_start", { type: "before_agent_start", messageType: "custom", message: makeBgMsg("bg-rec-1") });
        assert.equal(h.state.currentRunBridgeTaskId, tRec.taskId);
        await h.emit("tool_execution_start", { toolCallId: "s2-tc", toolName: "bash", args: {} });
        const rBgStage2 = h.publishFakeBgTask({ id: "bg-rec-s2", bridgeTaskId: h.state.currentRunBridgeTaskId! });
        await h.emitAssistant("Stage 2 running.");
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        const midSnap = await h.wait(tRec.taskId, { timeoutMs: 40 });
        assert.equal(midSnap.status, "running");
        if (midSnap.status === "running") assert.equal(midSnap.toolCalls, 1);

        const sentBeforeS2 = h.sentMessages.length;
        assert.equal(completeBg(rBgStage2), "defer");
        assert.equal(h.sentMessages.length, sentBeforeS2 + 1);
        assert.equal(h.sentMessages.at(-1)?.msg?.details?.taskId, "bg-rec-s2");
        await runIdleWake("bg-rec-s2", "DEFERRED_WAKE_DONE");
        const recRes = (await h.wait(tRec.taskId)) as BridgeTaskResult;
        assert.deepEqual([recRes.status, recRes.finalSummary, recRes.toolCalls], ["completed", "DEFERRED_WAKE_DONE", 1]);

        // 7) Handoff window: cancel, session_tree, and /bridge off before __wake emit 0 sendMessage calls.
        for (const mode of ["cancel", "branch", "off"] as const) {
          const { st: hwTask, rec: hwBg } = await enterBgWait(`handoff-${mode}`, `bg-hw-${mode}`);
          h.setIdle(false);
          assert.equal(completeBg(hwBg), "defer");
          h.setDeferDispatch(true);
          h.setIdle(true);
          h.controller.onAgentSettled({ aborted: false }, h.ctx);
          const wakeCmd = h.dispatchArgs.at(-1)!;
          assert.ok(wakeCmd.startsWith("__wake "), `expected __wake cmd, got: ${wakeCmd}`);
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

        // 8) Dual bg abort preservation (FIFO drain), manual /goal stop unblock, /goal CANCEL_FAILED replaced, wake error.
        const { st: tDual, rec: d1 } = await enterBgWait("dual-abort-preserve", "bg-d1", { reply: "w" });
        const d2 = h.publishFakeBgTask({ id: "bg-d2", bridgeTaskId: tDual.taskId });
        h.setIdle(false);
        assert.equal(completeBg(d1), "defer");
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: true }, h.ctx);
        assert.equal((await h.wait(tDual.taskId, { timeoutMs: 30 })).status, "running");
        assert.equal(h.controller.hasPendingBgWake(), true);
        const beforeDualSend = h.sentMessages.length;
        assert.equal(completeBg(d2), "defer");
        assert.equal(h.sentMessages.length, beforeDualSend + 1);
        assert.equal(h.sentMessages.at(-1)?.msg?.details?.taskId, "bg-d1");
        const beforeD2Send = h.sentMessages.length;
        await runIdleWake("bg-d1", "GOT_D1");
        assert.equal(h.sentMessages.length, beforeD2Send + 1);
        assert.equal(h.sentMessages.at(-1)?.msg?.details?.taskId, "bg-d2");
        await runIdleWake("bg-d2", "GOT_BOTH_D1_D2");
        assert.equal(((await h.wait(tDual.taskId)) as BridgeTaskResult).finalSummary, "GOT_BOTH_D1_D2");

        const { st: tGoalBlock, rec: bgGb } = await enterBgWait("goal-block", "bg-gb", { reply: "w" });
        Object.assign(h.state.goal, { active: true, phase: "waiting_bg", goalRunId: "manual-g-1" });
        assert.equal(completeBg(bgGb, false), "defer");
        assert.equal((await h.wait(tGoalBlock.taskId, { timeoutMs: 30 })).status, "running");
        const beforeGoalStopSend = h.sentMessages.length;
        Object.assign(h.state.goal, { active: false, phase: "idle", status: "stopped" });
        h.controller.onGoalTerminal(h.state.goal, h.ctx);
        assert.equal(h.sentMessages.length, beforeGoalStopSend + 1);
        await runIdleWake("bg-gb", "UNBLOCKED_BY_GOAL_STOP");
        assert.equal(((await h.wait(tGoalBlock.taskId)) as BridgeTaskResult).finalSummary, "UNBLOCKED_BY_GOAL_STOP");
        Object.assign(h.state.goal, { active: false, goalRunId: null });

        const { st: tGoalCf, rec: bgGcf } = await enterBgWait("/goal stubborn", "bg-gcf", { goal: true });
        killMode = "throw";
        await expectBridgeError(() => h.cancel(tGoalCf.taskId), "CANCEL_FAILED");
        killMode = "ok";
        Object.assign(h.state.goal, { active: true, phase: "running", goalRunId: "new-manual-g-2" });
        h.setIdle(false);
        assert.equal(completeBg(bgGcf, false), "drop");
        Object.assign(h.state.goal, { active: false, phase: "idle", status: "completed" });
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        assert.equal((await h.wait(tGoalCf.taskId)).status, "failed");
        Object.assign(h.state.goal, { active: false, goalRunId: null });

        const { st: tWakeErr, rec: bgWe } = await enterBgWait("wake-err", "bg-we", { reply: "w" });
        h.setIdle(false);
        assert.equal(completeBg(bgWe), "defer");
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

        // 9) triggerTurn=false defers normal delegated bg (never settles early) & /goal keeps unowned runs isolated; R5-F gap handoff promotes turn wake & respects cancel.
        const { st: tNoWake, rec: rBg2 } = await enterBgWait("no-wake", "bg-rec-2", { reply: "Waiting..." });
        h.setIdle(false);
        await h.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "side" });
        assert.equal(completeBg(rBg2, false), "defer");
        assert.equal(h.state.currentRunBridgeTaskId, null);
        await h.emitAssistant("Side chat answer.");
        const sentBeforeNoWake = h.sentMessages.length;
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        assert.equal(h.sentMessages.length, sentBeforeNoWake + 1);
        assert.equal((await h.wait(tNoWake.taskId, { timeoutMs: 30 })).status, "running");
        await runIdleWake("bg-rec-2", "DEFERRED_NO_WAKE_OK");
        assert.equal(((await h.wait(tNoWake.taskId)) as BridgeTaskResult).finalSummary, "DEFERRED_NO_WAKE_OK");

        const { st: tGoalIso, rec: bgGoalIso } = await enterBgWait("/goal stay isolated", "bg-goal-iso", { goal: true });
        h.setIdle(false);
        h.state.currentRunGoalId = null;
        await h.emit("before_agent_start", { type: "before_agent_start", messageType: "custom", message: { customType: "other-ext-job" } });
        completeBg(bgGoalIso);
        assert.equal(h.state.currentRunBridgeTaskId, null);
        h.setIdle(true);
        assert.equal((await h.cancel(tGoalIso.taskId)).status, "cancelled");
        Object.assign(h.state.goal, { active: false, goalRunId: null });

        const tGap = await h.start("gap-handoff");
        h.setIdle(false);
        await h.startRunForLastPrompt();
        const gapBg = h.publishFakeBgTask({ id: "bg-gap-1", bridgeTaskId: tGap.taskId });
        await h.emitAssistant("TURN_DONE_BEFORE_BG");
        assert.equal(completeBg(gapBg), "defer");
        const sentBeforeGap = h.sentMessages.length;
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        assert.equal(h.sentMessages.length, sentBeforeGap + 1);
        assert.equal(h.sentMessages.at(-1)?.msg?.details?.taskId, "bg-gap-1");
        assert.equal((await h.wait(tGap.taskId, { timeoutMs: 30 })).status, "running");
        await runIdleWake("bg-gap-1", "GAP_RECOVERED_OK");
        assert.deepEqual(
          [((await h.wait(tGap.taskId)) as BridgeTaskResult).status, ((await h.wait(tGap.taskId)) as BridgeTaskResult).finalSummary],
          ["completed", "GAP_RECOVERED_OK"],
        );
        assert.equal(h.sentMessages.length, sentBeforeGap + 1);

        const tGapCancel = await h.start("gap-cancel");
        h.setIdle(false);
        await h.startRunForLastPrompt();
        const gapBgC = h.publishFakeBgTask({ id: "bg-gap-c", bridgeTaskId: tGapCancel.taskId });
        await h.emitAssistant("TURN_DONE_BEFORE_CANCEL");
        assert.equal(completeBg(gapBgC), "defer");
        h.setDeferDispatch(true);
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        const promotedWakeCmd = h.dispatchArgs.at(-1)!;
        assert.ok(promotedWakeCmd.startsWith("__wake "), `expected __wake cmd, got: ${promotedWakeCmd}`);
        const msgsBeforeGapCancel = h.sentMessages.length;
        assert.equal((await h.cancel(tGapCancel.taskId)).status, "cancelled");
        h.setDeferDispatch(false);
        await h.runBridgeCommand(promotedWakeCmd);
        assert.equal(h.sentMessages.length, msgsBeforeGapCancel);

        // 10) Manual wake lifecycle: drains while A waits on another bg, survives stale_run / starting failure / CANCEL_FAILED,
        // defers during delegated /goal waiting_bg, flushes passively on real Esc abort (no zombie wake), drops on session_tree,
        // and survives /bridge off without aborting live LLM run.
        const tWaitOther = await h.start("wait-other-bg");
        h.setIdle(false);
        await h.startRunForLastPrompt();
        h.publishFakeBgTask({ id: "bg-other-a", bridgeTaskId: tWaitOther.taskId });
        const manualWhileA = h.publishFakeBgTask({ id: "bg-man-1" });
        assert.equal(completeBg(manualWhileA, true), "defer");
        const sentBeforeMan = h.sentMessages.length;
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        assert.equal(h.sentMessages.length, sentBeforeMan + 1);
        assert.equal(h.sentMessages.at(-1)?.msg?.details?.taskId, "bg-man-1");
        // Child bg spawned during M's unowned run has bridgeTaskId=undefined and does not enter A.ownedBg.
        h.setIdle(false);
        await h.emit("before_agent_start", { type: "before_agent_start", messageType: "custom", message: makeBgMsg("bg-man-1") });
        assert.equal(h.state.currentRunBridgeTaskId, null);
        h.publishFakeBgTask({ id: "bg-man-child" });
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        assert.equal((await h.wait(tWaitOther.taskId, { timeoutMs: 30 })).status, "running");
        assert.equal((await h.cancel(tWaitOther.taskId)).status, "cancelled");
        assert.equal(h.killedBgIds.includes("bg-man-child"), false);

        // B1: stale_run settlement (not user Esc) still drains deferredManualWakes.
        const tStale = await h.start("stale-with-manual");
        h.setIdle(false);
        await h.startRunForLastPrompt();
        const bgStaleA = h.publishFakeBgTask({ id: "bg-stale-a", bridgeTaskId: tStale.taskId });
        assert.equal(completeBg(bgStaleA, true), "defer");
        assert.equal(completeBg(h.publishFakeBgTask({ id: "bg-man-stale" }), true), "defer");
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        assert.equal(h.sentMessages.at(-1)?.msg?.details?.taskId, "bg-stale-a");
        h.setIdle(false);
        assert.equal((await h.cancel(tStale.taskId)).status, "cancelled");
        assert.equal(
          h.controller.interceptStaleBeforeAgentStart(
            { type: "before_agent_start", messageType: "custom", message: makeBgMsg("bg-stale-a") },
            h.ctx,
          ),
          true,
        );
        const sentBeforeStaleSettle = h.sentMessages.length;
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: true }, h.ctx);
        assert.equal(h.sentMessages.length, sentBeforeStaleSettle + 1);
        assert.equal(h.sentMessages.at(-1)?.msg?.details?.taskId, "bg-man-stale");

        // B2: real user Esc abort flushes manual wake passively (triggerTurn=false), leaves 0 zombie wakes, and /goal abort does not pierce Esc.
        const tEsc = await h.start("esc-passive-flush");
        h.setIdle(false);
        await h.startRunForLastPrompt();
        assert.equal(completeBg(h.publishFakeBgTask({ id: "bg-man-esc" }), true), "defer");
        const sentBeforeEsc = h.sentMessages.length;
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: true }, h.ctx);
        assert.equal((await h.wait(tEsc.taskId)).status, "cancelled");
        assert.equal(h.sentMessages.length, sentBeforeEsc + 1);
        assert.deepEqual(h.sentMessages.at(-1)?.options, { triggerTurn: false, deliverAs: "followUp" });
        assert.equal(h.controller.hasPendingBgWake(), false);

        // B3: delegated /goal in waiting_bg defers manual bg M (even with triggerTurn=false) and drains on goal completion.
        const { st: tDelGoal } = await enterBgWait("/goal delegated waiting --max-turns 3", "bg-dg-1", { goal: true });
        assert.equal(completeBg(h.publishFakeBgTask({ id: "bg-man-dg" }), false), "defer");
        const sentBeforeDgDone = h.sentMessages.length;
        Object.assign(h.state.goal, { active: false, phase: "idle", status: "completed" });
        h.controller.onGoalTerminal(h.state.goal, h.ctx);
        assert.equal((await h.wait(tDelGoal.taskId)).status, "completed");
        assert.equal(h.sentMessages.length, sentBeforeDgDone + 1);
        assert.equal(h.sentMessages.at(-1)?.msg?.details?.taskId, "bg-man-dg");
        Object.assign(h.state.goal, { active: false, goalRunId: null });

        // B2 + B3: delegated /goal aborted by user Esc does not fire triggerTurn=true in onGoalTerminal; passive flush in onAgentSettled.
        const { st: tDelGoalEsc } = await enterBgWait("/goal delegated esc --max-turns 3", "bg-dge-1", { goal: true });
        assert.equal(completeBg(h.publishFakeBgTask({ id: "bg-man-dge" }), false), "defer");
        const sentBeforeDgeEsc = h.sentMessages.length;
        Object.assign(h.state.goal, { active: false, phase: "idle", status: "stopped", stopReason: "aborted by user" });
        h.controller.onGoalTerminal(h.state.goal, h.ctx);
        assert.equal(h.sentMessages.length, sentBeforeDgeEsc);
        h.controller.onAgentSettled({ aborted: true }, h.ctx);
        assert.equal((await h.wait(tDelGoalEsc.taskId)).status, "cancelled");
        assert.equal(h.sentMessages.length, sentBeforeDgeEsc + 1);
        assert.deepEqual(h.sentMessages.at(-1)?.options, { triggerTurn: false, deliverAs: "followUp" });
        assert.equal(h.controller.hasPendingBgWake(), false);
        Object.assign(h.state.goal, { active: false, goalRunId: null });

        // B4: starting window defers manual bg M and pre-start failure / CANCEL_FAILED drains M without wedging.
        h.setDeferDispatch(true);
        const tStartFail = await h.start("starting-window");
        assert.equal(completeBg(h.publishFakeBgTask({ id: "bg-man-start" }), true), "defer");
        const dispatchStartFail = h.dispatchArgs.at(-1)!;
        h.setModel(undefined);
        const sentBeforeStartFail = h.sentMessages.length;
        h.setDeferDispatch(false);
        await h.runBridgeCommand(dispatchStartFail);
        h.setModel({ provider: "mock", id: "mock-model" });
        assert.equal((await h.wait(tStartFail.taskId)).status, "failed");
        assert.equal(h.sentMessages.length, sentBeforeStartFail + 1);
        assert.equal(h.sentMessages.at(-1)?.msg?.details?.taskId, "bg-man-start");

        // session_tree drops old-branch manual wake so it never leaks to the new branch.
        const tBranchMan = await h.start("branch-man");
        h.setIdle(false);
        await h.startRunForLastPrompt();
        assert.equal(completeBg(h.publishFakeBgTask({ id: "bg-man-old" }), true), "defer");
        h.state.branchEpoch += 1;
        h.setIdle(true);
        h.controller.onSessionTree(h.ctx);
        assert.equal((await h.wait(tBranchMan.taskId)).status, "cancelled");
        const sentAfterTree = h.sentMessages.length;
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        assert.equal(h.sentMessages.length, sentAfterTree);

        // /bridge off closes waiters without aborting live LLM run and preserves valid staged manual wake.
        const abortsBeforeOff = h.getAbortCalls();
        const tOff = await h.start("running when off");
        h.setIdle(false);
        await h.startRunForLastPrompt();
        assert.equal(completeBg(h.publishFakeBgTask({ id: "bg-man-off" }), true), "defer");
        const offWait = expectBridgeError(() => h.wait(tOff.taskId), "BRIDGE_CLOSED");
        await sleep(25);
        await h.runBridgeCommand("off");
        await offWait;
        assert.equal(h.getAbortCalls(), abortsBeforeOff);
        const sentBeforeOffSettle = h.sentMessages.length;
        h.setIdle(true);
        h.controller.onAgentSettled({ aborted: false }, h.ctx);
        assert.equal(h.sentMessages.length, sentBeforeOffSettle + 1);
        assert.equal(h.sentMessages.at(-1)?.msg?.details?.taskId, "bg-man-off");
      } finally {
        releaseKill.resolve();
        await h.controller.onSessionShutdown();
      }
    });
  });

  it("wires full extensionDefault: bridgeConfigError, TUI waiting/done/timer banners, and real abort semantics", async () => {
    await withFakeExtensionHost({ settings: { piKit: { ui: { bell: true }, bridge: { autoStart: "invalid" } } } }, async (host) => {
      assert.ok(host.commands.has("bridge"));
      assert.equal(host.notices.length, 1);
      assert.equal(host.notices[0]!.level, "error");
      assert.match(host.notices[0]!.msg, /piKit\.bridge\.autoStart.*expected a boolean/);
    });

    await withFakeExtensionHost({}, async (host) => {
      await host.commands.get("bridge").handler("on tui-wire", host.ctx);
      let hostAborts = 0;
      host.ctx.abort = () => { hostAborts += 1; };
      const runBg = (tcId: string, cmd: string) =>
        host.tools.get("bash").execute(tcId, { command: cmd, background: true }, undefined, undefined, host.ctx);
      const realNow = Date.now;
      let fakeNow = realNow();
      Date.now = () => fakeNow;
      try {
        // 1) Idle cancel clears waiting banner & cumulative timer.
        const st1 = await startBridgeTask({ task: "bg sleep", socketDir: host.socketDir, cwd: host.root });
        await host.runTurn({ startEvent: { messageType: "user", prompt: host.lastPrompt() }, useLastCtx: true, body: () => runBg("tc-1", "sleep 30") });
        assert.match(host.doneLine(), /^• waiting \d{2}:\d{2}/);
        assert.equal((await cancelBridgeTask({ taskId: st1.taskId, socketDir: host.socketDir, cwd: host.root })).status, "cancelled");
        assert.equal(host.doneLine(), "");
        fakeNow += 3 * 60 * 1000;
        await host.runTurn({ startEvent: { messageType: "user", prompt: "quick" } });
        assert.match(host.doneLine(), /^✓ done \d{2}:\d{2} · 0s$/);

        // 2) Own-run bg stays local (0 sendMessage), cancel never aborts later runs, real abort is never masked.
        const beforeCancelMsgs = host.sentMessages.length;
        const cFlag = path.join(host.root, "inrun-c.done");
        const stC = await startBridgeTask({ task: "inrun-cancel", socketDir: host.socketDir, cwd: host.root });
        await host.runInLastSendContext(async () => {
          host.setIdle(false);
          await host.runHandlers("before_agent_start", { messageType: "user", prompt: host.lastPrompt() });
          await runBg("tc-ic", `printf ok > ${JSON.stringify(cFlag)}`);
          await waitForCondition(() => existsSync(cFlag) && !host.hasWidget("bg-tasks"), 4_000);
        });
        assert.equal(host.sentMessages.length, beforeCancelMsgs);
        assert.equal((await cancelBridgeTask({ taskId: stC.taskId, socketDir: host.socketDir, cwd: host.root })).status, "cancelling");
        host.setIdle(true);
        await host.runHandlers("agent_settled", { aborted: true });
        assert.equal((await waitBridgeTask({ taskId: stC.taskId, socketDir: host.socketDir, cwd: host.root })).status, "cancelled");

        const abortsAfterCancel = hostAborts;
        await host.runTurn({ startEvent: { messageType: "user", prompt: "manual q" }, reply: "U_OK" });
        assert.equal(hostAborts, abortsAfterCancel);
        assert.match(host.doneLine(), /^✓ done \d{2}:\d{2}/);

        await host.runTurn({ startEvent: { messageType: "user", prompt: "manual abort" }, aborted: true });
        assert.equal(host.doneLine(), "");

        const beforeGoal = host.sentMessages.length;
        await host.commands.get("goal").handler("Manual goal --max-turns 3", host.ctx);
        const startMsg = host.sentMessages.slice(beforeGoal).find((m) => m.msg?.customType === GOAL_START_MESSAGE_TYPE)!.msg;
        await host.runTurn({ startEvent: { messageType: "custom", message: startMsg }, aborted: true });
        assert.equal(host.sentMessages.slice(beforeGoal).some((m) => m.msg?.customType === GOAL_WAKE_MESSAGE_TYPE), false);

        // 3) Deferred-wake suppression & cumulative duration across unrelated manual run.
        const doneFlag = path.join(host.root, "tui-defer.flag");
        const stD = await startBridgeTask({ task: "tui defer job", socketDir: host.socketDir, cwd: host.root });
        await host.runTurn({ startEvent: { messageType: "user", prompt: host.lastPrompt() }, useLastCtx: true, body: () => runBg("tc-td", `sleep 0.15; printf ok > ${JSON.stringify(doneFlag)}`) });
        assert.match(host.doneLine(), /^• waiting \d{2}:\d{2}/);
        const msgsBeforeManual = host.sentMessages.length;
        await host.runTurn({
          startEvent: { messageType: "user", prompt: "manual side chat" },
          body: async () => {
            await waitForCondition(() => existsSync(doneFlag) && !host.hasWidget("bg-tasks"), 4_000);
            assert.equal(host.sentMessages.length, msgsBeforeManual);
            fakeNow += 2 * 60 * 1000;
          },
        });
        assert.equal(host.doneLine(), "");
        assert.equal(host.sentMessages.length, msgsBeforeManual + 1);
        await host.runTurn({ startEvent: { messageType: "custom", message: host.sentMessages.at(-1)!.msg }, reply: "A_DONE" });
        assert.match(host.doneLine(), /^✓ done \d{2}:\d{2} · 2m$/);
        assert.equal(((await waitBridgeTask({ taskId: stD.taskId, socketDir: host.socketDir, cwd: host.root })) as BridgeTaskResult).finalSummary, "A_DONE");

        // 4) Idle cancel preserves waiting banner if another normal manual bg remains.
        await host.runTurn({ startEvent: { messageType: "user", prompt: "manual bg" }, body: () => runBg("tc-other", "sleep 30") });
        const st2 = await startBridgeTask({ task: "bg sleep 2", socketDir: host.socketDir, cwd: host.root });
        await host.runTurn({ startEvent: { messageType: "user", prompt: host.lastPrompt() }, useLastCtx: true, body: () => runBg("tc-2", "sleep 30") });
        assert.equal((await cancelBridgeTask({ taskId: st2.taskId, socketDir: host.socketDir, cwd: host.root })).status, "cancelled");
        assert.match(host.doneLine(), /^• waiting \d{2}:\d{2}/);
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

  it("tracks normal async bash across idle wake and idle/streaming cancel killing OS PIDs", async () => {
    await withRpcBridge({ bridgeName: "bg-worker" }, async ({ server, client, workDir, start, startAndSettle, wait, cancel }) => {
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
        const idleWakeSettled = armSettled(client);
        assert.equal((await wait(idleTask.taskId, { timeoutMs: 80 })).status, "running");
        const idleRes = (await withTimeout(wait(idleTask.taskId), "idle-wake wait")) as BridgeTaskResult;
        await withTimeout(idleWakeSettled, "idle-wake settled");
        assert.deepEqual([idleRes.status, idleRes.finalSummary], ["completed", "IDLE_WAKE_DONE"]);

        setMode("cancel-idle");
        const ci = await startAndSettle("sleep idle");
        const pidA = await waitForLivePid(pidIdle);
        const ciWait = wait(ci.taskId);
        assert.equal((await cancel(ci.taskId)).status, "cancelled");
        assert.equal((await withTimeout(ciWait, "cancel-idle wait")).status, "cancelled");
        assert.equal(isPidAlive(pidA), false);

        setMode("cancel-stream");
        const cs = await start("sleep stream");
        await withTimeout(streamEntered.promise, "cancel-stream entered");
        const pidB = await waitForLivePid(pidStream);
        const csWait = wait(cs.taskId);
        assert.ok(["cancelling", "cancelled"].includes((await cancel(cs.taskId)).status));
        assert.equal((await withTimeout(csWait, "cancel-stream wait")).status, "cancelled");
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
        const g1Settled = armSettled(client, 2);
        const g1 = await run("  /goal\nComplete bg --max-turns 3");
        await withTimeout(g1Settled, "g1 settled");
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
        const settled = armSettled(client);
        await client.sendCommand("/goal Manual busy --max-turns 3");
        await withTimeout(settled, "manual goal busy settled");
        await expectBridgeError(() => start("Blocked"), "BUSY");
        await client.sendCommand("/goal stop");

        setMode("exhaust");
        const g4Settled = armSettled(client);
        const g4 = await run("/goal Exhaust --max-turns 1");
        await withTimeout(g4Settled, "g4 settled");
        assert.equal(g4.status, "failed");
        assert.match(g4.error ?? "", /budget exhausted/i);

        setMode("http400");
        const errSettled = armSettled(client);
        assert.equal((await run("Trigger 400")).status, "failed");
        await withTimeout(errSettled, "http400 settled");

        // Branch switch during bg wait cancels task & allows next branch task.
        setMode("bg-sleep");
        const bt = await startAndSettle("Before branch switch");
        const btWait = wait(bt.taskId);
        await client.sendCommand(`/test-nav ${rootEntryId}`);
        const btRes = (await btWait) as BridgeTaskResult;
        assert.deepEqual([btRes.status, btRes.error], ["cancelled", "session branch changed"]);

        setMode("after-tree");
        const branchSettled = armSettled(client);
        const branchRes = await run("On new branch");
        await withTimeout(branchSettled, "branchRes settled");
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

        const otherSettled = armSettled(client);
        await client.sendCommand("/run-other-ext");
        await withTimeout(otherSettled, "otherSettled");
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
            const extSettled = armSettled(client);
            await client.sendCommand("/run-other-ext");
            await withTimeout(extEntered.promise, `concurrent ${action} extEntered`);
            const gWait = wait(g.taskId);
            if (action === "stop") await client.sendCommand("/goal stop");
            else assert.equal((await cancel(g.taskId)).status, "cancelled");
            assert.equal((await withTimeout(gWait, `concurrent ${action} gWait`)).status, "cancelled");
            releaseExt.resolve();
            assert.equal((await withTimeout(extSettled, `concurrent ${action} extSettled`)).aborted, false);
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
      const hSettled = armSettled(cBefore, 1, (ev) => ev.aborted === false);
      await cBefore.send({ type: "prompt", message: "DELAY_850_HUMAN_SAME" });
      await withTimeout(hSettled, "hSettled");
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
      let sibSettled = armSettled(cAfter);
      await cAfter.sendCommand("/trigger-sibling");
      await withTimeout(sibSettled, "sibSettled A");
      const resA = (await withTimeout(waitBridgeTask({ taskId: stA.taskId, target: stA.bridgeId, socketDir }), "resA")) as BridgeTaskResult;
      assert.deepEqual([resA.status, resA.finalSummary, resA.turns], ["completed", "REAL_BRIDGE_ANSWER_A", 1]);
      assert.equal(seenLast.filter((p) => p.includes("INDEPENDENT SIBLING RUN")).length, 1);

      // P1-2 Group B: cancel slow DELAY_REAL_B + sibling run -> sibling runs cleanly, cancelled DELAY_REAL_B makes 0 LLM calls.
      const stB = await startBridgeTask({ task: "DELAY_REAL_B", target: "after-ext", socketDir });
      await waitForCondition(() => existsSync(slowFlagB));
      assert.equal((await cancelBridgeTask({ taskId: stB.taskId, target: stB.bridgeId, socketDir })).status, "cancelled");
      sibSettled = armSettled(cAfter);
      await cAfter.sendCommand("/trigger-sibling");
      await withTimeout(sibSettled, "sibSettled B");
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

  it("handles user interjection (multi-stage recovery and Stage 2 cancel) without claiming manual tool calls", async () => {
    await withRpcBridge({ bridgeName: "exp-worker" }, async ({ server, client, workDir, startAndSettle, wait, cancel }) => {
      const stage1Flag = path.join(workDir, "s1.done");
      const stage2PidFile = path.join(workDir, "s2.pid");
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
          if (++progressStep === 1) return bashCall("manual-chk", "echo MANUAL_CHECK_TOOL", {});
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
        const progSettled = armSettled(client);
        await client.send({ type: "prompt", message: "PROGRESS_Q" });
        await withTimeout(progBlocked.promise, "interjection multi progBlocked");
        await waitForCondition(() => existsSync(stage1Flag), 6_000);
        await waitBgIdleStatus(client, evA);
        releaseProg.resolve();
        await withTimeout(progSettled, "interjection multi progSettled");
        const s2Pid = await waitForLivePid(stage2PidFile);
        assert.equal((await wait(multi.taskId, { timeoutMs: 100 })).status, "running");
        assert.equal((await cancel(multi.taskId)).status, "cancelled");
        const multiRes = (await withTimeout(wait(multi.taskId), "interjection multi wait")) as BridgeTaskResult;
        assert.deepEqual(unexpectedA, []);
        assert.equal(stage1WakeCalls, 1);
        assert.deepEqual([multiRes.status, multiRes.finalSummary, multiRes.toolCalls, multiRes.turns], ["cancelled", "Stage 2 started.", 2, 4]);
        assert.equal(isPidAlive(s2Pid), false);
      } finally {
        releaseProg.resolve();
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
          end.catch(() => {});
          await client.send({ type: "prompt", message: `HUMAN_TRIG_${label}` });
          await withTimeout(end, `triggerAsyncSettle(${label})`);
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

        const manualSettled = armSettled(client, 1, (ev) => ev.aborted === false);
        await client.send({ type: "prompt", message: "/goal MANUAL_GOAL_OK --max-turns 2" });
        await withTimeout(manualSettled, "deferred manual goal settled");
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
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const last = getLastUserText(req);
          if (last.includes("[bg-task-done]") && last.includes("RESULT_OF_A")) {
            oldWakeModelCalls += 1;
            return bashCall("old-wake-tool", `printf UNEXPECTED > ${JSON.stringify(oldWakeProof)}`, {});
          }
          if (last.includes("DELEGATE_A")) {
            return ++aStep === 1 ? bashCall("a-bg-1", `sleep 0.35; touch ${JSON.stringify(doneFlag)}; echo RESULT_OF_A`) : { type: "text", text: "A WAITING" };
          }
          if (last.includes("MANUAL_CHAT")) {
            manualEntered.resolve();
            await raceTimeout(releaseManual.promise, 8_000);
            return { type: "text", text: "MANUAL_ABORTED" };
          }
          if (last.includes("DELEGATE_B")) return { type: "text", text: "B ANSWER" };
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_REQ" };
        });

        try {
          const evBeforeA = client.events.length;
          const taskA = await startAndSettle("DELEGATE_A");
          const manualSettled = armSettled(client);
          assert.equal((await client.send({ type: "prompt", message: "MANUAL_CHAT" })).success, true);
          await withTimeout(manualEntered.promise, `R4-A(${clearQueueFirst}) manualEntered`);
          await waitForCondition(() => existsSync(doneFlag), 6_000);
          await waitBgIdleStatus(client, evBeforeA);

          if (clearQueueFirst) assert.equal((await client.send({ type: "clear_queue" })).success, true);
          assert.equal((await client.send({ type: "abort" })).success, true);
          releaseManual.resolve();
          assert.equal((await withTimeout(manualSettled, `R4-A(${clearQueueFirst}) manualSettled`)).aborted, true);

          const resultA = (await withTimeout(wait(taskA.taskId, { timeoutMs: 4_000 }), "R4-A wait A")) as BridgeTaskResult;
          assert.equal(resultA.status, "failed");
          assert.match(resultA.error ?? "", /interrupted.*aborted/i);

          const resultB = await withTimeout(run("DELEGATE_B"), "R4-A run B");
          assert.deepEqual(unexpected, []);
          assert.deepEqual([resultB.status, resultB.finalSummary, resultB.turns, resultB.toolCalls, resultB.toolErrors], ["completed", "B ANSWER", 1, 0, 0]);
          assert.equal(oldWakeModelCalls, 0);
          assert.equal(existsSync(oldWakeProof), false);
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
            return { type: "text", text: "M_OK" };
          }
          if (last.includes("DELEGATE_A_P12")) {
            return ++aStep === 1 ? bashCall("a-p12", `sleep 0.3; touch ${JSON.stringify(aFlag)}; echo BG_A_DONE_MARKER`) : { type: "text", text: "A_WAIT" };
          }
          if (last.includes("MANUAL_MSG_M")) {
            if (++mStep === 1) return bashCall("m-p12", `sleep 0.5; touch ${JSON.stringify(mFlag)}; echo BG_M_DONE_MARKER`);
            manualReplyBlocked.resolve();
            await raceTimeout(releaseManualReply.promise, 8_000);
            return { type: "text", text: "MANUAL_M_REPLY_OK" };
          }
          if (last.includes("DELEGATE_B_P12")) return { type: "text", text: "B_P12_CLEAN_OK" };
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_P12" };
        });

        try {
          const evStart = client.events.length;
          const taskA = await startAndSettle("DELEGATE_A_P12");
          const manualSettled = armSettled(client);
          assert.equal((await client.send({ type: "prompt", message: "MANUAL_MSG_M" })).success, true);
          await withTimeout(manualReplyBlocked.promise, `R4-BC(${followUpMode}) manualReplyBlocked`);
          await waitForCondition(() => existsSync(aFlag) && existsSync(mFlag), 6_000);
          await waitBgIdleStatus(client, evStart);
          assert.equal((await client.send({ type: "follow_up", message: "MANUAL_FOLLOWUP_AFTER_A" })).success, true);

          assert.equal((await cancel(taskA.taskId)).status, "cancelled");
          assert.equal((await withTimeout(wait(taskA.taskId), "R4-BC wait A")).status, "cancelled");
          releaseManualReply.resolve();
          assert.equal((await withTimeout(manualSettled, `R4-BC(${followUpMode}) manualSettled`)).aborted, false);

          const evSlice = client.events.slice(evStart);
          assert.equal(
            evSlice.some((ev) => ev.type === "message_end" && extractMessageText((ev as { message?: { content?: unknown } }).message?.content).includes("MANUAL_M_REPLY_OK")),
            true,
          );
          assert.equal(countBgDoneEvents(evSlice, "BG_A_DONE_MARKER"), 0);
          assert.equal(aWakeCalls, 0);
          assert.equal(existsSync(aProof), false);
          assert.equal(mWakeCalls, 1);
          assert.equal(manualFollowUpCalls, 1);

          const resB = await withTimeout(run("DELEGATE_B_P12"), "R4-BC run B");
          assert.deepEqual(unexpected, []);
          assert.deepEqual([resB.status, resB.finalSummary, resB.turns, resB.toolCalls], ["completed", "B_P12_CLEAN_OK", 1, 0]);
        } finally {
          releaseManualReply.resolve();
        }
      });
    }
  });

  it("R4 E2E-D: cancel and session_tree during async agent_settled __wake handoff trigger 0 LLM/bg-task-done", async () => {
    const extFlags: Record<"cancel" | "nav", string> = { cancel: "", nav: "" };
    await withRpcBridge(
      {
        bridgeName: "r4-handoff",
        persistSession: true,
        buildExtensions: async (root) => {
          extFlags.cancel = path.join(root, "cancel-entered.flag");
          extFlags.nav = path.join(root, "nav-done.flag");
          const ext = path.join(root, "r4-handoff-ext.ts");
          await writeFile(
            ext,
            `import { writeFileSync } from "node:fs";
export default function (pi) {
  let armedMode = null, armedTargetId = null, savedCmdCtx = null;
  pi.registerCommand("arm-handoff", {
    description: "arm",
    async handler(args, ctx) {
      savedCmdCtx = ctx;
      const [mode, target] = args.trim().split(/\\s+/).filter(Boolean);
      armedMode = mode ?? null;
      armedTargetId = target ?? null;
    },
  });
  pi.on("agent_settled", async () => {
    const mode = armedMode, target = armedTargetId;
    armedMode = null; armedTargetId = null;
    if (mode === "cancel") {
      writeFileSync(${JSON.stringify(extFlags.cancel)}, "entered");
      await new Promise((r) => setTimeout(r, 260));
    } else if (mode === "nav" && savedCmdCtx && target) {
      await savedCmdCtx.navigateTree(target, { summarize: false });
      writeFileSync(${JSON.stringify(extFlags.nav)}, "done");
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
        let mode: "cancel" | "nav" = "cancel";
        let bgFlag = "";
        let aStep = 0;
        let badWakeCalls = 0;
        let mEntered = Promise.withResolvers<void>();
        let releaseM = Promise.withResolvers<void>();
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const last = getLastUserText(req);
          if (last.includes("ROOT_ANCHOR")) return { type: "text", text: "ROOT_READY" };
          if (last.includes(`HANDOFF_${mode}_DONE`)) { badWakeCalls += 1; return { type: "text", text: "BAD_WAKE" }; }
          if (last.includes(`HANDOFF_${mode}_A`)) {
            return ++aStep === 1 ? bashCall(`h-${mode}`, `sleep 0.28; touch ${JSON.stringify(bgFlag)}; echo HANDOFF_${mode}_DONE`) : { type: "text", text: "WAIT" };
          }
          if (last.includes(`MANUAL_${mode}`)) {
            mEntered.resolve();
            await raceTimeout(releaseM.promise, 8_000);
            return { type: "text", text: "MANUAL_OK" };
          }
          if (last.includes(`B_AFTER_${mode}`)) return { type: "text", text: `B_${mode}_OK` };
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_HANDOFF" };
        });

        await client.promptAndSettle("ROOT_ANCHOR");
        const rootEntryId = (((await client.send({ type: "get_tree" })).data?.tree as Array<{ entry?: { id?: string } }>) ?? [])[0]?.entry?.id;
        assert.ok(rootEntryId);

        for (const nextMode of ["cancel", "nav"] as const) {
          mode = nextMode;
          bgFlag = path.join(workDir, `h-${mode}.done`);
          aStep = 0;
          badWakeCalls = 0;
          mEntered = Promise.withResolvers<void>();
          releaseM = Promise.withResolvers<void>();
          try {
            const evStart = client.events.length;
            const task = await startAndSettle(`HANDOFF_${mode}_A`);
            await client.sendCommand(mode === "cancel" ? "/arm-handoff cancel" : `/arm-handoff nav ${rootEntryId}`);
            const mSettled = armSettled(client);
            assert.equal((await client.send({ type: "prompt", message: `MANUAL_${mode}` })).success, true);
            await withTimeout(mEntered.promise, `R4-D(${mode}) mEntered`);
            await waitForCondition(() => existsSync(bgFlag), 6_000);
            await waitBgIdleStatus(client, evStart);

            const taskWait = wait(task.taskId, { timeoutMs: 6_000 });
            releaseM.resolve();
            await waitForCondition(() => existsSync(extFlags[mode]), 5_000);
            if (mode === "cancel") assert.equal((await cancel(task.taskId)).status, "cancelled");
            await withTimeout(mSettled, `R4-D(${mode}) mSettled`);
            const res = (await withTimeout(taskWait, `R4-D(${mode}) wait`)) as BridgeTaskResult;
            await sleep(160);

            assert.equal(res.status, "cancelled");
            if (mode === "nav") assert.equal(res.error, "session branch changed");
            assert.equal(badWakeCalls, 0);
            assert.equal(countBgDoneEvents(client.events.slice(evStart), `HANDOFF_${mode}_DONE`), 0);
            const bSettled = armSettled(client);
            const resB = await withTimeout(run(`B_AFTER_${mode}`), `R4-D(${mode}) B`);
            await withTimeout(bSettled, `R4-D(${mode}) B settled`);
            assert.deepEqual([resB.status, resB.finalSummary, resB.turns, resB.toolCalls], ["completed", `B_${mode}_OK`, 1, 0]);
          } finally {
            releaseM.resolve();
          }
        }
        assert.deepEqual(unexpected, []);
        assert.equal(server.requests.some((r) => getAllUserTexts(r).includes("__wake")), false);
      },
    );
  });

  it("R4 E2E-E: two deferred bg tasks finishing during one manual run drain independently without loss or duplication", async () => {
    await withRpcBridge({ bridgeName: "r4-dual-bg" }, async ({ server, client, workDir, startAndSettle, wait }) => {
      const d1 = path.join(workDir, "dual1.done");
      const d2 = path.join(workDir, "dual2.done");
      const manualEntered = Promise.withResolvers<void>();
      const releaseManual = Promise.withResolvers<void>();
      let initStep = 0;
      let bg1Calls = 0;
      let bg2Calls = 0;
      const unexpected: string[] = [];

      server.setHandler(async (req) => {
        const last = getLastUserText(req);
        if (last.includes("DUAL_DEFERRED_A")) {
          if (++initStep === 1) return bashCall("d1", `sleep 0.25; touch ${JSON.stringify(d1)}; echo DUAL_BG_1_MARKER`);
          if (initStep === 2) return bashCall("d2", `sleep 0.4; touch ${JSON.stringify(d2)}; echo DUAL_BG_2_MARKER`);
          return { type: "text", text: "DUAL_WAITING" };
        }
        if (last.includes("MANUAL_HOLD_DUAL")) {
          manualEntered.resolve();
          await raceTimeout(releaseManual.promise, 8_000);
          return { type: "text", text: "MANUAL_DUAL_OK" };
        }
        if (last.includes("[bg-task-done]") && last.includes("DUAL_BG_1_MARKER")) {
          bg1Calls += 1;
          return { type: "text", text: bg2Calls > 0 ? "DUAL_BOTH_PROCESSED_FINAL" : "DUAL_GOT_FIRST" };
        }
        if (last.includes("[bg-task-done]") && last.includes("DUAL_BG_2_MARKER")) {
          bg2Calls += 1;
          return { type: "text", text: bg1Calls > 0 ? "DUAL_BOTH_PROCESSED_FINAL" : "DUAL_GOT_FIRST" };
        }
        unexpected.push(last);
        return { type: "text", text: "UNEXPECTED_DUAL" };
      });

      try {
        const evStart = client.events.length;
        const taskA = await startAndSettle("DUAL_DEFERRED_A");
        const manualSettled = armSettled(client);
        assert.equal((await client.send({ type: "prompt", message: "MANUAL_HOLD_DUAL" })).success, true);
        await withTimeout(manualEntered.promise, "R4-E manualEntered");
        await waitForCondition(() => existsSync(d1) && existsSync(d2), 6_000);
        await waitBgIdleStatus(client, evStart);
        releaseManual.resolve();
        assert.equal((await withTimeout(manualSettled, "R4-E manualSettled")).aborted, false);

        const resA = (await withTimeout(wait(taskA.taskId, { timeoutMs: 10_000 }), "R4-E wait A", 12_000)) as BridgeTaskResult;
        assert.deepEqual(unexpected, []);
        assert.deepEqual([bg1Calls, bg2Calls], [1, 1]);
        assert.deepEqual([resA.status, resA.finalSummary, resA.toolCalls, resA.turns], ["completed", "DUAL_BOTH_PROCESSED_FINAL", 2, 5]);
        assert.equal(server.requests.some((r) => getAllUserTexts(r).includes("__wake")), false);
      } finally {
        releaseManual.resolve();
      }
    });
  });
});

describe("Phase 6b: R5 turn_end boundary bg wake regressions", () => {
  it("R5-A: cancelling A after in-run bg completion preserves subsequent manual session and followUp in both followUpModes", async () => {
    for (const followUpMode of ["one-at-a-time", "all"] as const) {
      await withRpcBridge({ bridgeName: `r5a-${followUpMode}` }, async ({ server, client, workDir, socketDir, start, wait, cancel, run }) => {
        assert.equal((await client.send({ type: "set_follow_up_mode", mode: followUpMode })).success, true);
        const proofA = path.join(workDir, `r5a-proof-${followUpMode}.txt`);
        const turnA = createBlockedBgTurn({
          prompt: "R5A_DELEGATE_A",
          toolCallId: "r5a-bg",
          marker: "A_STALE_CONTENT",
          flagFile: path.join(workDir, `r5a-${followUpMode}.done`),
          turn2Reply: "A_TURN2",
          wakeReply: "A_STALE_WAKE",
          proofFile: proofA,
        });
        const manualEntered = Promise.withResolvers<void>();
        const releaseManual = Promise.withResolvers<void>();
        let manualFollowUpCalls = 0;
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const handled = await turnA.handle(req);
          if (handled) return handled;
          const last = getLastUserText(req);
          if (getTrailingUserTexts(req).includes("MY_FOLLOWUP")) {
            manualFollowUpCalls += 1;
            return { type: "text", text: "MY_FOLLOWUP_OK" };
          }
          if (last.includes("NEW_USER")) {
            manualEntered.resolve();
            await raceTimeout(releaseManual.promise, 8_000);
            return { type: "text", text: "NEW_USER_REPLY" };
          }
          if (last.includes("R5A_DELEGATE_B")) return { type: "text", text: "R5A_B_OK" };
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_R5A" };
        });

        try {
          const { res: resultA } = await runBlockedBgTurn({ client, start, wait }, turnA, `R5-A(${followUpMode})`, async (id) => {
            assert.ok(["cancelling", "cancelled"].includes((await cancel(id)).status));
          });

          const manualSettledPromise = armSettled(client);
          assert.equal((await client.send({ type: "prompt", message: "NEW_USER" })).success, true);
          await withTimeout(manualEntered.promise, `R5-A(${followUpMode}) manual`);
          assert.equal((await client.send({ type: "follow_up", message: "MY_FOLLOWUP" })).success, true);
          releaseManual.resolve();
          const manualSettled = await withTimeout(manualSettledPromise, `R5-A(${followUpMode}) manual settled`);

          const pendingMessageCount = ((await client.send({ type: "get_state" })).data as { pendingMessageCount?: number } | undefined)?.pendingMessageCount;
          const [bridgeInfo] = await listBridges({ socketDir });

          assert.equal(resultA.status, "cancelled");
          assert.equal(manualSettled.aborted, false);
          assert.equal(manualFollowUpCalls, 1);
          assert.equal(turnA.wakeCalls, 0);
          assert.equal(existsSync(proofA), false);
          assert.equal(pendingMessageCount, 0);
          assert.equal(bridgeInfo?.busy, false);

          const settledBPromise = armSettled(client);
          const resultB = await withTimeout(run("R5A_DELEGATE_B"), `R5-A(${followUpMode}) B`);
          assert.equal((await withTimeout(settledBPromise, `R5-A(${followUpMode}) B settled`)).aborted, false);
          assert.deepEqual([resultB.status, resultB.finalSummary], ["completed", "R5A_B_OK"]);
          assert.deepEqual(unexpected, []);
        } finally {
          turnA.release();
          releaseManual.resolve();
        }
      });
    }
  });

  it("R5-B: cancel/abort keeps subsequent B un-aborted, history clean, and B's own in-run bg healthy across followUpModes", async () => {
    for (const [stopMode, followUpMode] of [
      ["cancel", "one-at-a-time"],
      ["abort", "one-at-a-time"],
      ["abort", "all"],
    ] as const) {
      await withRpcBridge({ bridgeName: `r5b-${stopMode}-${followUpMode}` }, async ({ server, client, workDir, start, wait, cancel, run }) => {
        assert.equal((await client.send({ type: "set_follow_up_mode", mode: followUpMode })).success, true);
        const markerA = `R5B_STALE_${stopMode}_${followUpMode}`;
        const proofA = path.join(workDir, `r5b-proof-${stopMode}-${followUpMode}.txt`);
        const turnA = createBlockedBgTurn({
          prompt: "R5B_DELEGATE_A",
          toolCallId: `r5b-${stopMode}`,
          marker: markerA,
          flagFile: path.join(workDir, `r5b-${stopMode}-${followUpMode}.done`),
          turn2Reply: "A_TURN2",
          wakeReply: "A_STALE_WAKE",
          proofFile: proofA,
        });
        const turnBOwnBg = createBlockedBgTurn({
          prompt: "R5B_OWN_BG_B",
          toolCallId: "r5b-own-bg",
          marker: "R5B_OWN_BG_MARKER",
          flagFile: path.join(workDir, `r5b-bgb-${followUpMode}.done`),
          turn2Reply: "B_WAIT_OWN_BG",
          wakeReply: "B_OWN_BG_PROCESSED_OK",
        });
        let probeReq: CapturedChatRequest | undefined;
        let bReq: CapturedChatRequest | undefined;
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const handled = (await turnA.handle(req)) ?? (await turnBOwnBg.handle(req));
          if (handled) return handled;
          const last = getLastUserText(req);
          if (last.includes("R5B_DELEGATE_B")) { bReq = req; return { type: "text", text: "B_OK" }; }
          if (last.includes("R5B_HISTORY_PROBE")) { probeReq = req; return { type: "text", text: "PROBE_OK" }; }
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_R5B" };
        });

        try {
          const { res: resA } = await runBlockedBgTurn({ client, start, wait }, turnA, `R5-B(${stopMode}/${followUpMode})`, async (id) => {
            if (stopMode === "cancel") assert.ok(["cancelling", "cancelled"].includes((await cancel(id)).status));
            else assert.equal((await client.send({ type: "abort" })).success, true);
          });
          assert.equal(resA.status, "cancelled");

          if (followUpMode === "one-at-a-time") {
            const evBeforeB = client.events.length;
            const settledBPromise = armSettled(client);
            const resultB = await withTimeout(run("R5B_DELEGATE_B"), `R5-B(${stopMode}) run B`);
            const realSettledB = await withTimeout(settledBPromise, `R5-B(${stopMode}) settled B`);
            const bEvents = client.events.slice(evBeforeB);
            const abortedAssistant = bEvents.some(
              (ev) => ev.type === "message_end" && (ev.message as { role?: unknown; stopReason?: unknown } | undefined)?.stopReason === "aborted",
            );
            assert.equal((await withTimeout(run("R5B_HISTORY_PROBE"), `R5-B(${stopMode}) probe`)).status, "completed");
            assert.deepEqual([resultB.status, resultB.finalSummary, resultB.turns, resultB.toolCalls], ["completed", "B_OK", 1, 0]);
            assert.equal(realSettledB.aborted, false);
            assert.equal(abortedAssistant, false);
            assert.equal(countBgDoneEvents(bEvents, markerA), 0);
            assert.ok(bReq && !hasBgDoneInMessages(bReq, markerA));
            assert.ok(probeReq && !hasBgDoneInMessages(probeReq, markerA));
          } else {
            const bOwn = await runBlockedBgTurn({ client, start, wait }, turnBOwnBg, "R5-B(all) B own bg");
            assert.deepEqual([bOwn.res.status, (bOwn.res as BridgeTaskResult).finalSummary, bOwn.agentStarts], ["completed", "B_OWN_BG_PROCESSED_OK", 1]);
            assert.equal(turnBOwnBg.wakeCalls, 1);
            assert.equal(bOwn.settled.aborted, false);
          }
          assert.equal(turnA.wakeCalls, 0);
          assert.equal(existsSync(proofA), false);
          assert.deepEqual(unexpected, []);
        } finally {
          turnA.release();
          turnBOwnBg.release();
        }
      });
    }
  });

  it("R5-C: clear_queue (Alt+Up) during A's streaming run restores user followUp without wedging Bridge", async () => {
    await withRpcBridge({ bridgeName: "r5c-clear-queue" }, async ({ server, client, workDir, socketDir, start, wait, run }) => {
      const turnA = createBlockedBgTurn({
        prompt: "R5C_DELEGATE_A",
        toolCallId: "r5c-bg",
        marker: "R5C_BG_DONE",
        flagFile: path.join(workDir, "r5c.done"),
        turn2Reply: "A_TURN2_REPLY",
        wakeReply: "A_BG_PROCESSED_AFTER_CLEAR_QUEUE",
      });
      const unexpected: string[] = [];
      server.setHandler(async (req) => {
        const handled = await turnA.handle(req);
        if (handled) return handled;
        if (getLastUserText(req).includes("R5C_DELEGATE_B")) return { type: "text", text: "R5C_B_OK" };
        unexpected.push(getLastUserText(req));
        return { type: "text", text: "UNEXPECTED_R5C" };
      });

      try {
        const { res: resultA, agentStarts } = await runBlockedBgTurn(
          { client, start, wait },
          turnA,
          "R5-C",
          async () => {
            assert.equal((await client.send({ type: "follow_up", message: "USER_WANTS_TO_EDIT" })).success, true);
            const clearResp = await client.send({ type: "clear_queue" });
            assert.equal(clearResp.success, true);
            assert.deepEqual((clearResp.data as { followUp?: string[] } | undefined)?.followUp ?? [], ["USER_WANTS_TO_EDIT"]);
          },
          2_500,
        );
        const pendingMessageCount = ((await client.send({ type: "get_state" })).data as { pendingMessageCount?: number } | undefined)?.pendingMessageCount;
        const [bridgeInfo] = await listBridges({ socketDir });

        assert.deepEqual([resultA.status, (resultA as BridgeTaskResult).finalSummary, turnA.wakeCalls, agentStarts], ["completed", "A_BG_PROCESSED_AFTER_CLEAR_QUEUE", 1, 1]);
        assert.equal(pendingMessageCount, 0);
        assert.equal(bridgeInfo?.busy, false);
        assert.deepEqual([(await withTimeout(run("R5C_DELEGATE_B"), "R5-C B")).finalSummary, unexpected], ["R5C_B_OK", []]);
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
      const [turnCtrl, turnA, turnB, turnC] = [makeTurn("CTRL"), makeTurn("A"), makeTurn("B"), makeTurn("C")];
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

      try {
        const ctrl = await runBlockedBgTurn({ client, start, wait }, turnCtrl, "R5-D CTRL");
        assert.deepEqual([ctrl.res.status, ctrl.agentStarts, turnCtrl.wakeCalls, ctrl.settled.aborted], ["completed", 1, 1, false]);

        const runA = await runBlockedBgTurn({ client, start, wait }, turnA, "R5-D A", async () => {
          assert.equal((await client.send({ type: "clear_queue" })).success, true);
          assert.equal((await client.send({ type: "abort" })).success, true);
        });
        assert.deepEqual([runA.res.status, turnA.wakeCalls], ["cancelled", 0]);

        for (const [tag, turn] of [["B", turnB], ["C", turnC]] as const) {
          const r = await runBlockedBgTurn({ client, start, wait }, turn, `R5-D ${tag}`);
          assert.deepEqual(
            [r.res.status, (r.res as BridgeTaskResult).finalSummary, r.agentStarts, turn.wakeCalls, r.settled.aborted],
            ["completed", `R5D_DONE_${tag}`, 1, 1, false],
          );
        }
        assert.deepEqual(unexpected, []);
      } finally {
        for (const t of turns) t.release();
      }
    });
  });

  it("R5-E: turn_end handles real bash across foreground tool, prior boundary entries, dual bg, staged error, and live orphan bg drop", async () => {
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
    return { entries: [...event.entries, { type: "custom", customType: "prior-boundary-marker", data: { seq: ++seq } }] };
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
        const releaseOrphan = path.join(workDir, "r5e-orphan-release.flag");
        const orphanDone = path.join(workDir, "r5e-orphan.done");
        const dualEntered = Promise.withResolvers<void>();
        const releaseDual = Promise.withResolvers<void>();
        const bEntered = Promise.withResolvers<void>();
        const releaseB = Promise.withResolvers<void>();
        const errTurn = createBlockedBgTurn({
          prompt: "R5E_ERR_CASE",
          toolCallId: "e-err",
          marker: "R5E_ERR_MARKER",
          flagFile: path.join(workDir, "r5e-err.done"),
          turn2Response: { type: "http_error", status: 400, body: JSON.stringify({ error: "mock 400 on turn2" }) },
          wakeReply: "BAD",
          delaySec: 0.2,
        });

        let fgStep = 0, fgBgCalls = 0, dualStep = 0, orphanStep = 0, orphanWakeCalls = 0;
        const dualOrder: string[] = [];
        let formattedWakeText = "";
        let bReq: CapturedChatRequest | undefined;
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const handledErr = await errTurn.handle(req);
          if (handledErr) return handledErr;
          const last = getLastUserText(req);
          const batch = getTrailingUserTexts(req);
          if (batch.includes("[bg-task-done]") && batch.includes("R5E_FG_BG_MARKER")) {
            fgBgCalls += 1; formattedWakeText = last;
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
          if (batch.includes("[bg-task-done]") && batch.includes("R5E_ORPHAN_BG")) { orphanWakeCalls += 1; return { type: "text", text: "BAD" }; }
          if (last.includes("R5E_FG_CASE")) {
            if (++fgStep === 1) return bashCall("e-bg", "sleep 0.25; echo R5E_FG_BG_MARKER");
            if (fgStep === 2) return bashCall("e-fg", "sleep 0.7; echo R5E_FG_TOOL_OUT", { yieldSeconds: 5 });
            return { type: "text", text: "R5E_FG_TOOL_PROCESSED" };
          }
          if (last.includes("R5E_DUAL_CASE")) {
            if (++dualStep === 1) return bashCall("e-d1", `sleep 0.2; touch ${JSON.stringify(dualF1)}; echo R5E_DUAL_1`);
            if (dualStep === 2) return bashCall("e-d2", `sleep 0.35; touch ${JSON.stringify(dualF2)}; echo R5E_DUAL_2`);
            dualEntered.resolve(); await raceTimeout(releaseDual.promise, 8_000);
            return { type: "text", text: "R5E_DUAL_WAIT" };
          }
          if (last.includes("R5E_ORPHAN_FAIL_A")) {
            if (++orphanStep === 1) {
              return bashCall("e-orph", `while [ ! -f ${JSON.stringify(releaseOrphan)} ]; do sleep 0.02; done; touch ${JSON.stringify(orphanDone)}; echo R5E_ORPHAN_BG`);
            }
            return { type: "http_error", status: 400, body: JSON.stringify({ error: "mock 400 with live bg" }) };
          }
          if (last.includes("R5E_CLEAN_B")) {
            bReq = req; bEntered.resolve(); await raceTimeout(releaseB.promise, 6_000);
            return { type: "text", text: "B_CLEAN_AFTER_ERR" };
          }
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_R5E" };
        });

        try {
          // 1) Foreground tool + prior extension boundary entry + formatWakeMessageContent.
          const evFg = client.events.length;
          const fgSettled = armSettled(client);
          const fgRes = await withTimeout(run("R5E_FG_CASE", { timeoutMs: 12_000 }), "R5-E fg", 14_000);
          assert.equal((await withTimeout(fgSettled, "R5-E fg settled")).aborted, false);
          const fgEvents = client.events.slice(evFg);
          assert.deepEqual([fgRes.status, fgRes.finalSummary, fgRes.turns, fgStep, fgBgCalls], ["completed", "R5E_FG_COMPLETE", 4, 3, 1]);
          assert.equal(fgEvents.filter((ev) => ev.type === "agent_start").length, 1);
          assert.equal(countBgDoneEvents(fgEvents, "R5E_FG_BG_MARKER"), 1);
          const priorIdx = fgEvents.findIndex((ev) => {
            if (ev.type !== "entry_appended") return false;
            const entry = ev.entry as { type?: unknown; customType?: unknown; data?: { seq?: unknown } } | undefined;
            return entry?.type === "custom" && entry.customType === "prior-boundary-marker" && entry.data?.seq === 1;
          });
          const bgDoneIdx = fgEvents.findIndex((ev) => {
            if (ev.type !== "entry_appended") return false;
            const entry = ev.entry as { type?: unknown; customType?: unknown; content?: unknown } | undefined;
            return entry?.type === "custom_message" && entry.customType === "bg-task-done" && extractMessageText(entry.content).includes("R5E_FG_BG_MARKER");
          });
          assert.ok(priorIdx >= 0 && bgDoneIdx > priorIdx, `expected prior-boundary-marker(seq=1) before bg-task-done: priorIdx=${priorIdx}, bgDoneIdx=${bgDoneIdx}`);
          assert.match(
            formattedWakeText,
            /^\[bg-task-done\] Task bg-\S+ finished with status=completed exitCode=0 duration=\d+\.\ds\nCommand: .*R5E_FG_BG_MARKER\nLog file: .+\n\nOutput tail:\nR5E_FG_BG_MARKER/,
          );

          // 2) Dual bg tasks in one run -> FIFO order, single agent_start, 0 duplicates.
          const evDual = client.events.length;
          const dualSettled = armSettled(client);
          const dualStart = await start("R5E_DUAL_CASE");
          await withTimeout(dualEntered.promise, "R5-E dual");
          await waitForCondition(() => existsSync(dualF1) && existsSync(dualF2), 6_000);
          await waitBgIdleStatus(client, evDual);
          releaseDual.resolve();
          const dualRes = (await withTimeout(wait(dualStart.taskId, { timeoutMs: 8_000 }), "R5-E wait dual", 10_000)) as BridgeTaskResult;
          assert.equal((await withTimeout(dualSettled, "R5-E dual settled")).aborted, false);
          const dualEvents = client.events.slice(evDual);
          assert.deepEqual([dualRes.status, dualRes.finalSummary, dualOrder], ["completed", "R5E_DUAL_FINAL", ["1", "2"]]);
          assert.equal(dualEvents.filter((ev) => ev.type === "agent_start").length, 1);
          assert.deepEqual([countBgDoneEvents(dualEvents, "R5E_DUAL_1"), countBgDoneEvents(dualEvents, "R5E_DUAL_2")], [1, 1]);

          // 3) Model HTTP 400 with staged turn wake -> no continuation, fails cleanly.
          const errRun = await runBlockedBgTurn({ client, start, wait }, errTurn, "R5-E err", undefined, 6_000);
          assert.equal(errRun.res.status, "failed");
          assert.ok((errRun.res as BridgeTaskResult).error);
          assert.equal(errTurn.wakeCalls, 0);
          assert.equal(countBgDoneEvents(errRun.events, "R5E_ERR_MARKER"), 0);

          // 4) Model HTTP 400 with still-running bg -> orphan bg dropped before B (0 LLM/history pollution).
          const evOrph = client.events.length;
          const orphSettled = armSettled(client);
          const orphA = await start("R5E_ORPHAN_FAIL_A");
          assert.equal((await withTimeout(wait(orphA.taskId, { timeoutMs: 6_000 }), "R5-E orphan A")).status, "failed");
          await withTimeout(orphSettled, "R5-E orphan A settled");

          const evB = client.events.length;
          const settledB = armSettled(client);
          const taskB = await start("R5E_CLEAN_B");
          await withTimeout(bEntered.promise, "R5-E clean B");
          await writeFile(releaseOrphan, "go", "utf8");
          await waitForCondition(() => existsSync(orphanDone), 6_000);
          await waitBgIdleStatus(client, evOrph);
          releaseB.resolve();
          const resB = (await withTimeout(wait(taskB.taskId, { timeoutMs: 6_000 }), "R5-E wait B")) as BridgeTaskResult;
          assert.equal((await withTimeout(settledB, "R5-E B settled")).aborted, false);
          assert.deepEqual([resB.status, resB.finalSummary, resB.turns, resB.toolCalls], ["completed", "B_CLEAN_AFTER_ERR", 1, 0]);
          assert.equal(orphanWakeCalls, 0);
          assert.equal(countBgDoneEvents(client.events.slice(evB), "R5E_ORPHAN_BG"), 0);
          assert.ok(bReq && !hasBgDoneInMessages(bReq, "R5E_ORPHAN_BG"));
          assert.deepEqual(unexpected, []);
        } finally {
          await writeFile(releaseOrphan, "go", "utf8").catch(() => {});
          errTurn.release();
          releaseDual.resolve();
          releaseB.resolve();
        }
      },
    );
  });

  it("R5-F: hands off post-turn_end gap wakes via __wake and isolates async agent_settled idle wakes from fire-and-forget ext runs", async () => {
    const refs = { gapEntered: "", gapDone: "", settledEntered: "", settledDone: "" };
    await withRpcBridge(
      {
        bridgeName: "r5f-handoff",
        buildExtensions: async (root) => {
          refs.gapEntered = path.join(root, "work", "r5f-entered-gap.flag");
          refs.gapDone = path.join(root, "work", "r5f-gap.done");
          refs.settledEntered = path.join(root, "work", "r5f-settled-entered.flag");
          refs.settledDone = path.join(root, "work", "r5f-settled.done");
          const ext = path.join(root, "r5f-handoff-ext.ts");
          await writeFile(
            ext,
            `import { existsSync, writeFileSync } from "node:fs";
export default function (pi) {
  let mode = null;
  pi.registerCommand("arm-r5f", { description: "arm", async handler(a) { mode = a.trim() || null; } });
  pi.registerCommand("fire-other-ext", {
    description: "fire",
    async handler() {
      pi.sendMessage({ customType: "other-ext-job", display: true, content: "OTHER_EXT_RUN", details: {} }, { triggerTurn: true, deliverAs: "followUp" });
    },
  });
  const waitFlag = async (flag) => {
    const deadline = Date.now() + 6000;
    while (!existsSync(flag) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 120));
  };
  pi.on("agent_before_settle", async (event) => {
    if (mode !== "gap" || event.outcome !== "completed") return undefined;
    mode = null;
    writeFileSync(${JSON.stringify(refs.gapEntered)}, "1");
    await waitFlag(${JSON.stringify(refs.gapDone)});
    return undefined;
  });
  pi.on("agent_settled", async () => {
    if (mode !== "settled") return;
    mode = null;
    writeFileSync(${JSON.stringify(refs.settledEntered)}, "1");
    await waitFlag(${JSON.stringify(refs.settledDone)});
  });
}\n`,
            "utf8",
          );
          return [ENTRY_PATH, ext];
        },
      },
      async ({ server, client, workDir, start, wait, run }) => {
        const releaseSettledBg = path.join(workDir, "r5f-release-settled.flag");
        const otherEntered = Promise.withResolvers<void>();
        const releaseOther = Promise.withResolvers<void>();
        let gapStep = 0, gapWakeCalls = 0, settledStep = 0, settledWakeCalls = 0, otherCalls = 0;
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const last = getLastUserText(req);
          const batch = getTrailingUserTexts(req);
          if (batch.includes("[bg-task-done]") && batch.includes("R5F_GAP_MARKER")) {
            gapWakeCalls += 1; return { type: "text", text: "R5F_GAP_RECOVERED_OK" };
          }
          if (batch.includes("[bg-task-done]") && batch.includes("R5F_SETTLED_BG")) {
            settledWakeCalls += 1; return { type: "text", text: "R5F_SETTLED_WOKE_OK" };
          }
          if (last.includes("R5F_GAP_START")) {
            if (++gapStep === 1) {
              return bashCall("r5f-gap", `while [ ! -f ${JSON.stringify(refs.gapEntered)} ]; do sleep 0.02; done; touch ${JSON.stringify(refs.gapDone)}; echo R5F_GAP_MARKER`);
            }
            return { type: "text", text: "R5F_TURN2_FAST" };
          }
          if (last.includes("R5F_SETTLED_START")) {
            if (++settledStep === 1) {
              return bashCall("r5f-set", `while [ ! -f ${JSON.stringify(releaseSettledBg)} ]; do sleep 0.02; done; touch ${JSON.stringify(refs.settledDone)}; echo R5F_SETTLED_BG`);
            }
            return { type: "text", text: "R5F_SETTLED_WAIT" };
          }
          if (last.includes("OTHER_EXT_RUN")) {
            otherCalls += 1; otherEntered.resolve(); await raceTimeout(releaseOther.promise, 6_000);
            return { type: "text", text: "OTHER_EXT_OK" };
          }
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_R5F" };
        });

        try {
          // 1) Post-turn_end -> agent_settled handoff gap promotes turn wake to __wake (2 agent_starts, 0 dupes).
          await client.sendCommand("/arm-r5f gap");
          const evGap = client.events.length;
          const gapSettled = armSettled(client, 2);
          const gapRes = await withTimeout(run("R5F_GAP_START", { timeoutMs: 12_000 }), "R5-F gap", 14_000);
          assert.equal((await withTimeout(gapSettled, "R5-F gap settled")).aborted, false);
          const gapEvents = client.events.slice(evGap);
          assert.deepEqual([gapRes.status, gapRes.finalSummary, gapWakeCalls], ["completed", "R5F_GAP_RECOVERED_OK", 1]);
          assert.equal(gapEvents.filter((ev) => ev.type === "agent_start").length, 2);
          assert.equal(countBgDoneEvents(gapEvents, "R5F_GAP_MARKER"), 1);

          // 2) Async agent_settled idle wake alongside fire-and-forget ext command backs off cleanly via __wake.
          await client.sendCommand("/arm-r5f settled");
          const evPart2 = client.events.length;
          const settledAll = armSettled(client, 3);
          const taskS = await start("R5F_SETTLED_START");
          await waitForCondition(() => existsSync(refs.settledEntered), 6_000);
          const firePromise = client.sendCommand("/fire-other-ext");
          await sleep(40);
          await writeFile(releaseSettledBg, "go", "utf8");
          await withTimeout(otherEntered.promise, "R5-F other ext entered");
          releaseOther.resolve();
          await withTimeout(firePromise, "R5-F fire-other-ext");
          const settledRes = (await withTimeout(wait(taskS.taskId, { timeoutMs: 8_000 }), "R5-F settled wait", 10_000)) as BridgeTaskResult;
          await withTimeout(settledAll, "R5-F part2 settled");
          const part2Events = client.events.slice(evPart2);
          assert.deepEqual(
            [settledRes.status, settledRes.finalSummary, settledRes.turns, settledRes.toolCalls, otherCalls, settledWakeCalls],
            ["completed", "R5F_SETTLED_WOKE_OK", 3, 1, 1, 1],
          );
          assert.ok(
            part2Events.some((ev) => ev.type === "message_end" && extractMessageText((ev as { message?: { content?: unknown } }).message?.content).includes("OTHER_EXT_OK")),
            "expected OTHER_EXT_OK assistant message",
          );
          assert.equal(
            part2Events.filter((ev) => ev.type === "agent_settled").every((ev) => ev.aborted === false),
            true,
            "all runs in R5-F part 2 must settle without abort",
          );
          assert.equal(server.requests.some((r) => getAllUserTexts(r).includes("__wake")), false);
          assert.deepEqual(unexpected, []);
        } finally {
          await writeFile(refs.gapEntered, "1", "utf8").catch(() => {});
          await writeFile(releaseSettledBg, "go", "utf8").catch(() => {});
          releaseOther.resolve();
        }
      },
    );
  });
});

describe("Phase 6b: R6 bidirectional bg wake isolation", () => {
  it("R6-A: routes delegated bg notifications before delivery across control, active manual /goal, and failed-delegate orphan", async () => {
    for (const mode of ["control", "live", "orphan"] as const) {
      await withRpcBridge({ bridgeName: `r6a-${mode}` }, async ({ server, client, workDir, startAndSettle, wait }) => {
        const relA = path.join(workDir, `r6a-rel-a-${mode}`);
        const doneA = path.join(workDir, `r6a-done-a-${mode}`);
        const relG = path.join(workDir, `r6a-rel-g-${mode}`);
        let aStep = 0;
        let gStep = 0;
        let aProcessed = 0;
        let guidanceReq: CapturedChatRequest | undefined;
        let probeReq: CapturedChatRequest | undefined;
        const unexpected: string[] = [];

        server.setHandler((req) => {
          const last = getLastUserText(req);
          const batch = getTrailingUserTexts(req);
          if (batch.includes("MANUAL_GUIDANCE")) {
            guidanceReq = req;
            return { type: "text", text: "GUIDANCE_ACK" };
          }
          if (batch.includes("HISTORY_PROBE")) {
            probeReq = req;
            return { type: "text", text: "PROBE_OK" };
          }
          if (batch.includes("[bg-task-done]") && batch.includes("RESULT_a")) {
            aProcessed += 1;
            return { type: "text", text: "A_PROCESSED" };
          }
          if (last.includes("R6A_DELEGATE_A")) {
            if (++aStep === 1) {
              return bashCall("r6a-bg", `while [ ! -f ${JSON.stringify(relA)} ]; do sleep 0.02; done; touch ${JSON.stringify(doneA)}; echo RESULT_a`);
            }
            if (mode === "orphan") {
              return { type: "http_error", status: 400, body: JSON.stringify({ error: "mock 400 with running bg" }) };
            }
            return { type: "text", text: "A_WAITING" };
          }
          if (last.includes("MANUAL_M")) {
            if (++gStep === 1) {
              return bashCall("r6a-g-bg", `while [ ! -f ${JSON.stringify(relG)} ]; do sleep 0.02; done; echo GOAL_BG_DONE`);
            }
            return { type: "text", text: "GOAL_WAITING" };
          }
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_R6A" };
        });

        try {
          const taskA = await startAndSettle("R6A_DELEGATE_A");
          if (mode === "control") {
            const wakeSettled = armSettled(client);
            await writeFile(relA, "1", "utf8");
            const resA = (await withTimeout(wait(taskA.taskId, { timeoutMs: 8_000 }), "R6-A control wait", 10_000)) as BridgeTaskResult;
            assert.equal((await withTimeout(wakeSettled, "R6-A control settled")).aborted, false);
            assert.deepEqual([resA.status, resA.finalSummary, aProcessed], ["completed", "A_PROCESSED", 1]);
            assert.deepEqual(unexpected, []);
            return;
          }

          if (mode === "orphan") {
            const resA = (await withTimeout(wait(taskA.taskId, { timeoutMs: 6_000 }), "R6-A orphan wait")) as BridgeTaskResult;
            assert.equal(resA.status, "failed");
          } else {
            assert.equal((await wait(taskA.taskId, { timeoutMs: 80 })).status, "running");
          }

          const goalInitSettled = armSettled(client);
          await client.sendCommand("/goal MANUAL_M --max-turns 5");
          await withTimeout(goalInitSettled, `R6-A(${mode}) manual goal init`);

          const evAfterGoal = client.events.length;
          await writeFile(relA, "1", "utf8");
          await waitForCondition(() => existsSync(doneA), 6_000);
          await waitForCondition(
            () =>
              client.events
                .slice(evAfterGoal)
                .some(
                  (ev) =>
                    ev.type === "extension_ui_request" &&
                    ev.method === "setStatus" &&
                    ev.statusKey === "bg-tasks" &&
                    ev.statusText === "bg:1",
                ),
            4_000,
          );
          await sleep(80);

          if (mode === "live") {
            assert.equal((await wait(taskA.taskId, { timeoutMs: 120 })).status, "running");
          }

          const guidanceSettled = armSettled(client);
          assert.equal((await client.send({ type: "prompt", message: "MANUAL_GUIDANCE" })).success, true);
          assert.equal((await withTimeout(guidanceSettled, `R6-A(${mode}) guidance settled`)).aborted, false);
          assert.ok(guidanceReq, `R6-A(${mode}) expected guidanceReq`);
          assert.equal(hasBgDoneInMessages(guidanceReq, "RESULT_a"), false, `R6-A(${mode}) guidance must not contain A's bg-task-done`);
          assert.equal(
            getTrailingUserTexts(guidanceReq).includes("turn 2/5"),
            true,
            `R6-A(${mode}) manual goal budget must stay at turn 2/5`,
          );

          const wakeSettled = mode === "live" ? armSettled(client) : undefined;
          await client.sendCommand("/goal stop");

          if (mode === "live") {
            const resA = (await withTimeout(wait(taskA.taskId, { timeoutMs: 8_000 }), "R6-A live wait after stop", 10_000)) as BridgeTaskResult;
            assert.equal((await withTimeout(wakeSettled!, "R6-A live wake settled")).aborted, false);
            assert.deepEqual([resA.status, resA.finalSummary, aProcessed], ["completed", "A_PROCESSED", 1]);
          } else {
            await client.promptAndSettle("HISTORY_PROBE");
            assert.ok(probeReq);
            assert.equal(hasBgDoneInMessages(probeReq, "RESULT_a"), false, "R6-A(orphan) history probe must not contain orphan bg-task-done");
            assert.equal(aProcessed, 0);
            assert.equal((await wait(taskA.taskId)).status, "failed");
          }
          assert.deepEqual(unexpected, []);
        } finally {
          await writeFile(relA, "1", "utf8").catch(() => {});
          await writeFile(relG, "1", "utf8").catch(() => {});
        }
      });
    }
  });

  it("R6-B: isolates manual bg M from delegated A across manual-first, after-A control, and during-A wake", async () => {
    for (const timing of ["manual-first", "after-A", "during-A"] as const) {
      await withRpcBridge({ bridgeName: `r6b-${timing}` }, async ({ server, client, workDir, start, startAndSettle, wait }) => {
        const relA = path.join(workDir, `r6b-rel-a-${timing}`);
        const relM = path.join(workDir, `r6b-rel-m-${timing}`);
        const doneM = path.join(workDir, `r6b-done-m-${timing}`);
        const proof = path.join(workDir, `manual-proof-${timing}`);
        const aEntered = Promise.withResolvers<void>();
        const releaseA = Promise.withResolvers<void>();
        let aStep = 0;
        let mStep = 0;
        let mWakeCalls = 0;
        let mToolDone = false;
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const last = getLastUserText(req);
          const batch = getTrailingUserTexts(req);
          if (last.includes("[bg-task-done]") && last.includes("R6B_RESULT_M")) {
            if (!mToolDone) {
              mWakeCalls += 1;
              mToolDone = true;
              return bashCall("r6b-m-proof", `printf HANDLED > ${JSON.stringify(proof)}`, {});
            }
            return { type: "text", text: "M_FINAL" };
          }
          if (
            (batch.includes("[bg-task-done]") && batch.includes("R6B_RESULT_A")) ||
            last.includes("R6B_A_NO_TOOL")
          ) {
            aEntered.resolve();
            await raceTimeout(releaseA.promise, 8_000);
            return { type: "text", text: "A_FINAL" };
          }
          if (last.includes("R6B_DELEGATE_A")) {
            if (++aStep === 1) {
              return bashCall("r6b-a-bg", `while [ ! -f ${JSON.stringify(relA)} ]; do sleep 0.02; done; echo R6B_RESULT_A`);
            }
            return { type: "text", text: "A_WAIT" };
          }
          if (last.includes("R6B_MANUAL_M")) {
            if (++mStep === 1) {
              return bashCall("r6b-m-bg", `while [ ! -f ${JSON.stringify(relM)} ]; do sleep 0.02; done; touch ${JSON.stringify(doneM)}; echo R6B_RESULT_M`);
            }
            return { type: "text", text: "M_WAITING" };
          }
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_R6B" };
        });

        try {
          let resA: BridgeTaskResult;
          let aSettled: Record<string, unknown>;
          let mSettled: Record<string, unknown>;
          let evAfterAStart: number;

          if (timing === "manual-first") {
            const evBgStart = client.events.length;
            await client.promptAndSettle("R6B_MANUAL_M");
            evAfterAStart = client.events.length;
            const sA = armSettled(client);
            const taskA = await start("R6B_A_NO_TOOL");
            await withTimeout(aEntered.promise, "R6-B(manual-first) A entered");
            await writeFile(relM, "1", "utf8");
            await waitForCondition(() => existsSync(doneM), 6_000);
            await waitBgIdleStatus(client, evBgStart);
            const sM = armSettled(client, 2);
            releaseA.resolve();
            resA = (await withTimeout(wait(taskA.taskId, { timeoutMs: 8_000 }), "R6-B(manual-first) wait A", 10_000)) as BridgeTaskResult;
            aSettled = await withTimeout(sA, "R6-B(manual-first) A settled");
            mSettled = await withTimeout(sM, "R6-B(manual-first) M settled");
          } else {
            const evBgStart = client.events.length;
            const taskA = await startAndSettle("R6B_DELEGATE_A");
            await client.promptAndSettle("R6B_MANUAL_M");
            evAfterAStart = client.events.length;
            const sA = armSettled(client);
            await writeFile(relA, "1", "utf8");
            await withTimeout(aEntered.promise, `R6-B(${timing}) A wake entered`);
            if (timing === "during-A") {
              await writeFile(relM, "1", "utf8");
              await waitForCondition(() => existsSync(doneM), 6_000);
              await waitBgIdleStatus(client, evBgStart);
              const sM = armSettled(client, 2);
              releaseA.resolve();
              resA = (await withTimeout(wait(taskA.taskId, { timeoutMs: 8_000 }), "R6-B(during-A) wait A", 10_000)) as BridgeTaskResult;
              aSettled = await withTimeout(sA, "R6-B(during-A) A settled");
              mSettled = await withTimeout(sM, "R6-B(during-A) M settled");
            } else {
              releaseA.resolve();
              resA = (await withTimeout(wait(taskA.taskId, { timeoutMs: 8_000 }), "R6-B(after-A) wait A", 10_000)) as BridgeTaskResult;
              aSettled = await withTimeout(sA, "R6-B(after-A) A settled");
              const sM = armSettled(client);
              await writeFile(relM, "1", "utf8");
              mSettled = await withTimeout(sM, "R6-B(after-A) M settled");
            }
          }

          const expectedTurns = timing === "manual-first" ? 1 : 3;
          const expectedTools = timing === "manual-first" ? 0 : 1;
          assert.deepEqual(
            [resA.status, resA.finalSummary, resA.turns, resA.toolCalls],
            ["completed", "A_FINAL", expectedTurns, expectedTools],
          );
          assert.equal(aSettled.aborted, false);
          assert.equal(mSettled.aborted, false);
          assert.equal(mWakeCalls, 1);
          assert.equal(existsSync(proof), true);
          assert.equal(await readFile(proof, "utf8"), "HANDLED");
          assert.ok(
            client.events
              .slice(evAfterAStart)
              .some((ev) => ev.type === "message_end" && extractMessageText((ev as { message?: { content?: unknown } }).message?.content).includes("M_FINAL")),
            `R6-B(${timing}) expected M_FINAL assistant message`,
          );
          assert.equal(server.requests.some((r) => getAllUserTexts(r).includes("__wake")), false);
          assert.deepEqual(unexpected, []);
        } finally {
          await writeFile(relA, "1", "utf8").catch(() => {});
          await writeFile(relM, "1", "utf8").catch(() => {});
          releaseA.resolve();
        }
      });
    }
  });

  it("R6-C: preserves staged manual wakes across cancel(A), failed A, and FIFO multi-manual drains", async () => {
    for (const mode of ["cancel", "error", "multi-manual"] as const) {
      await withRpcBridge({ bridgeName: `r6c-${mode}` }, async ({ server, client, workDir, start, wait, cancel }) => {
        const relM1 = path.join(workDir, `r6c-rel-m1-${mode}`);
        const doneM1 = path.join(workDir, `r6c-done-m1-${mode}`);
        const relM2 = path.join(workDir, `r6c-rel-m2-${mode}`);
        const doneM2 = path.join(workDir, `r6c-done-m2-${mode}`);
        const proof = path.join(workDir, `r6c-proof-${mode}`);
        const aEntered = Promise.withResolvers<void>();
        const releaseA = Promise.withResolvers<void>();
        let m1Step = 0;
        let m2Step = 0;
        let m1ToolDone = false;
        const wakeOrder: string[] = [];
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const last = getLastUserText(req);
          const batch = getTrailingUserTexts(req);
          if (last.includes("[bg-task-done]") && last.includes("R6C_M1_DONE")) {
            if (!m1ToolDone) {
              wakeOrder.push("1");
              m1ToolDone = true;
              return bashCall("r6c-m1-proof", `printf HANDLED > ${JSON.stringify(proof)}`, {});
            }
            return { type: "text", text: "M1_FINAL" };
          }
          if (batch.includes("[bg-task-done]") && batch.includes("R6C_M2_DONE")) {
            wakeOrder.push("2");
            return { type: "text", text: "M2_FINAL" };
          }
          if (last.includes("R6C_DELEGATE_A")) {
            aEntered.resolve();
            await raceTimeout(releaseA.promise, 8_000);
            if (mode === "error") {
              return { type: "http_error", status: 400, body: JSON.stringify({ error: "mock 400 on A" }) };
            }
            return { type: "text", text: "R6C_A_OK" };
          }
          if (last.includes("R6C_START_M1")) {
            if (++m1Step === 1) {
              return bashCall("r6c-m1", `while [ ! -f ${JSON.stringify(relM1)} ]; do sleep 0.02; done; touch ${JSON.stringify(doneM1)}; echo R6C_M1_DONE`);
            }
            return { type: "text", text: "M1_WAIT" };
          }
          if (last.includes("R6C_START_M2")) {
            if (++m2Step === 1) {
              return bashCall("r6c-m2", `while [ ! -f ${JSON.stringify(relM2)} ]; do sleep 0.02; done; touch ${JSON.stringify(doneM2)}; echo R6C_M2_DONE`);
            }
            return { type: "text", text: "M2_WAIT" };
          }
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_R6C" };
        });

        try {
          const evBgStart = client.events.length;
          await client.promptAndSettle("R6C_START_M1");
          if (mode === "multi-manual") await client.promptAndSettle("R6C_START_M2");

          const evStart = client.events.length;
          const totalSettled = mode === "multi-manual" ? 3 : 2;
          const allSettled = armSettled(client, totalSettled);
          const taskA = await start("R6C_DELEGATE_A");
          await withTimeout(aEntered.promise, `R6-C(${mode}) A entered`);

          const evM1Rel = client.events.length;
          await writeFile(relM1, "1", "utf8");
          await waitForCondition(() => existsSync(doneM1), 6_000);
          if (mode === "multi-manual") {
            await waitForCondition(
              () =>
                client.events
                  .slice(evM1Rel)
                  .some(
                    (ev) =>
                      ev.type === "extension_ui_request" &&
                      ev.method === "setStatus" &&
                      ev.statusKey === "bg-tasks" &&
                      ev.statusText === "bg:1",
                  ),
              4_000,
            );
            await writeFile(relM2, "1", "utf8");
            await waitForCondition(() => existsSync(doneM2), 6_000);
          }
          await waitBgIdleStatus(client, evBgStart);

          if (mode === "cancel") {
            assert.ok(["cancelling", "cancelled"].includes((await cancel(taskA.taskId)).status));
          }
          releaseA.resolve();

          const resA = (await withTimeout(wait(taskA.taskId, { timeoutMs: 8_000 }), `R6-C(${mode}) wait A`, 10_000)) as BridgeTaskResult;
          await withTimeout(allSettled, `R6-C(${mode}) all settled`, 10_000);

          const expectedStatus = mode === "cancel" ? "cancelled" : mode === "error" ? "failed" : "completed";
          assert.equal(resA.status, expectedStatus);
          if (mode === "multi-manual") {
            assert.deepEqual([resA.finalSummary, resA.turns, resA.toolCalls], ["R6C_A_OK", 1, 0]);
          }
          assert.deepEqual(wakeOrder, mode === "multi-manual" ? ["1", "2"] : ["1"]);
          assert.equal(await readFile(proof, "utf8"), "HANDLED");
          const settledEvents = client.events.slice(evStart).filter((ev) => ev.type === "agent_settled");
          assert.equal(settledEvents.length, totalSettled);
          for (const ev of settledEvents.slice(1)) {
            assert.equal(ev.aborted, false, `R6-C(${mode}) manual wake must not abort`);
          }
          assert.deepEqual(unexpected, []);
        } finally {
          await writeFile(relM1, "1", "utf8").catch(() => {});
          await writeFile(relM2, "1", "utf8").catch(() => {});
          releaseA.resolve();
        }
      });
    }
  });
});
