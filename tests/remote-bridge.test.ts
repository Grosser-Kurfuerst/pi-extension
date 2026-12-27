import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync, spawn } from "node:child_process";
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
import { JsonlLineSplitter } from "../extensions/lib/jsonl-parser.ts";
import { loadBridgeConfig, loadUiConfig } from "../extensions/lib/pi-config.ts";
import { createRuntimeState, type HostMode, type RuntimeState } from "../extensions/lib/runtime-state.ts";
import {
  BRIDGE_STATUS_KEY,
  ERROR_TEXT_MAX_BYTES,
  FINAL_SUMMARY_MAX_BYTES,
  MAX_BRIDGE_REQUEST_BYTES,
  registerRemoteBridge,
  type BridgeCancelResult,
  type BridgeInfo,
  type BridgeStartResult,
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
const touch = (file: string): Promise<void> => writeFile(file, "1", "utf8");
function runWithTimer<T>(promise: Promise<T>, ms: number, onTimeout: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => void onTimeout().then(resolve, reject), ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}
const withTimeout = <T>(promise: Promise<T>, label: string, ms = 8_000): Promise<T> =>
  runWithTimer(promise, ms, () => Promise.reject(new Error(`Timed out: ${label}`)));
const raceTimeout = <T>(promise: Promise<T>, ms: number): Promise<T | undefined> =>
  runWithTimer<T | undefined>(promise, ms, () => Promise.resolve(undefined));

const reply = (text: string): MockTurnResponse => ({ type: "text", text });
const bashCall = (id: string, command: string, extra: Record<string, unknown> = { background: true }): MockTurnResponse => ({
  type: "tool_calls",
  calls: [{ id, name: "bash", arguments: { command, ...extra } }],
});
const pidBash = (id: string, pidFile: string): MockTurnResponse =>
  bashCall(id, `echo $$ > ${JSON.stringify(pidFile)}; exec sleep 60`);
const delayBash = (id: string, sec: number, flagFile: string, marker: string): MockTurnResponse =>
  bashCall(id, `sleep ${sec}; touch ${JSON.stringify(flagFile)}; echo ${marker}`);
const http400 = (error = "mock 400"): MockTurnResponse => ({
  type: "http_error", status: 400, body: JSON.stringify({ error }),
});
const signalBash = (id: string, relFile: string, marker: string, doneFile?: string): MockTurnResponse =>
  bashCall(
    id,
    `while [ ! -f ${JSON.stringify(relFile)} ]; do sleep 0.02; done; ${doneFile ? `touch ${JSON.stringify(doneFile)}; ` : ""}echo ${marker}`,
  );
const goalCompleteCall = (id: string, summary: string, evidence: string): MockTurnResponse => ({
  type: "tool_calls",
  calls: [{ id, name: "goal_complete", arguments: { summary, evidence } }],
});
async function sendCommandAndSettle(client: RpcPiClient, command: string, label: string): Promise<Record<string, unknown>> {
  const settled = armSettled(client);
  await client.sendCommand(command);
  return withTimeout(settled, label);
}
function createGate() {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    waitEntered: (label: string, ms = 8_000) => withTimeout(entered.promise, label, ms),
    block: async (ms = 8_000) => {
      entered.resolve();
      await raceTimeout(released.promise, ms);
    },
    release: () => released.resolve(),
  };
}

function makeBridgeOps(resolveTarget: (target?: string) => { socketDir: string; cwd?: string; target?: string }) {
  const start = (task: string, target?: string) => startBridgeTask({ task, ...resolveTarget(target) });
  const wait = (taskId: string, extra?: { target?: string; timeoutMs?: number; signal?: AbortSignal }) =>
    waitBridgeTask({
      taskId,
      ...resolveTarget(extra?.target),
      ...(extra?.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {}),
      ...(extra?.signal ? { signal: extra.signal } : {}),
    });
  const cancel = (taskId?: string, target?: string) => cancelBridgeTask({ taskId, ...resolveTarget(target) });
  const waitResult = (taskId: string, label: string, timeoutMs = 8_000) =>
    withTimeout(wait(taskId, { timeoutMs }), label, timeoutMs + 2_000) as Promise<BridgeTaskResult>;
  const run = async (task: string, extra?: { target?: string; timeoutMs?: number }) => {
    const st = await start(task, extra?.target);
    return (await withTimeout(
      wait(st.taskId, { target: st.bridgeId, timeoutMs: extra?.timeoutMs }),
      `run(${task.slice(0, 32)})`,
      (extra?.timeoutMs ?? 15_000) + 2_000,
    )) as BridgeTaskResult;
  };
  return { start, wait, waitResult, cancel, run };
}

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

const isBgDone = (text: string, marker: string): boolean => text.includes("[bg-task-done]") && text.includes(marker);
const hasBgDoneInMessages = (req: CapturedChatRequest, marker: string): boolean =>
  req.messages.some((m) => m.role === "user" && isBgDone(extractMessageText(m.content), marker));
const hasAssistantText = (events: Array<Record<string, unknown>>, text: string): boolean =>
  events.some(
    (ev) => ev.type === "message_end" && extractMessageText((ev as { message?: { content?: unknown } }).message?.content).includes(text),
  );
const countStarts = (events: Array<Record<string, unknown>>): number =>
  events.filter((ev) => ev.type === "agent_start").length;
const hasWakeLeak = (server: Awaited<ReturnType<typeof startMockOpenAiServer>>): boolean =>
  server.requests.some((r) => getAllUserTexts(r).includes("__wake"));
const waitFlagScript = (fileExpr: string, extraDelayMs = 0): string => [
  "const d = Date.now() + 6000;",
  `while (!existsSync(${fileExpr}) && Date.now() < d) await new Promise((r) => setTimeout(r, 20));`,
  ...(extraDelayMs ? [`await new Promise((r) => setTimeout(r, ${extraDelayMs}));`] : []),
].join(" ");
function makeHookGateExtension(opts: {
  hook: "input" | "before_agent_start" | "agent_settled";
  entered: string;
  release: string;
  done?: string;
  armCommand?: string;
  matchExpr?: string;
}): string {
  const armDecl = opts.armCommand
    ? [
        "let armed = false;",
        `  pi.registerCommand(${JSON.stringify(opts.armCommand)}, {`,
        '    description: "arm",',
        "    async handler() { armed = true; },",
        "  });",
      ].join("\n")
    : "let armed = true;";
  const cond = opts.matchExpr ? `!armed || !(${opts.matchExpr})` : "!armed";
  const ret = opts.hook === "input" ? ' { action: "continue" }' : "";
  const doneStmt = opts.done ? `\n    writeFileSync(${JSON.stringify(opts.done)}, "1");` : "";
  return `import { existsSync, writeFileSync } from "node:fs";
export default function (pi) {
  ${armDecl}
  pi.on(${JSON.stringify(opts.hook)}, async (ev) => {
    if (${cond}) return${ret};
    armed = false;
    writeFileSync(${JSON.stringify(opts.entered)}, "1");
    ${waitFlagScript(JSON.stringify(opts.release))}${doneStmt}
    return${ret};
  });
}\n`;
}
const makePaths = <T extends readonly string[]>(dir: string, prefix: string, names: T) =>
  names.map((n) => path.join(dir, `${prefix}-${n}`)) as { [K in keyof T]: string };
const getPendingMessageCount = async (client: RpcPiClient): Promise<number | undefined> =>
  ((await client.send({ type: "get_state" })).data as { pendingMessageCount?: number } | undefined)?.pendingMessageCount;
const getRootEntryId = async (client: RpcPiClient): Promise<string> => {
  const id = (((await client.send({ type: "get_tree" })).data?.tree as Array<{ entry?: { id?: string } }>) ?? [])[0]?.entry?.id;
  assert.ok(id);
  return id;
};

const getAppendedEntry = (ev: Record<string, unknown>) =>
  ev.type === "entry_appended" ? (ev.entry as Record<string, unknown> | undefined) : undefined;

function countBgDoneEvents(events: Array<Record<string, unknown>>, marker?: string): number {
  let count = 0;
  for (const ev of events) {
    const entry = getAppendedEntry(ev);
    const src =
      ev.type === "message_end"
        ? (ev.message as { customType?: unknown; content?: unknown } | undefined)
        : entry?.type === "custom_message"
          ? (entry as { customType?: unknown; content?: unknown })
          : undefined;
    if (src?.customType === "bg-task-done" && (!marker || extractMessageText(src.content).includes(marker))) count += 1;
  }
  return count;
}

async function holdManualUntilBg(
  client: RpcPiClient,
  prompt: string,
  gate: ReturnType<typeof createGate>,
  label: string,
  flags: string[],
  evStart: number,
) {
  const settled = armSettled(client);
  assert.equal((await client.send({ type: "prompt", message: prompt })).success, true);
  await gate.waitEntered(`${label} manualEntered`);
  await waitForCondition(() => flags.every((f) => existsSync(f)), 6_000);
  await waitBgStatus(client, evStart);
  return { settled, releaseAndSettle: () => { gate.release(); return withTimeout(settled, `${label} settled`); } };
}

async function releaseBg(client: RpcPiClient, relFile: string, doneFile: string, evFrom: number, expected?: string): Promise<void> {
  await touch(relFile);
  await waitForCondition(() => existsSync(doneFile), 6_000);
  await waitBgStatus(client, evFrom, expected);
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
  const gate = createGate();
  return {
    spec,
    get wakeCalls() { return wakeCalls; },
    waitEntered: (label: string) => gate.waitEntered(label),
    release: () => gate.release(),
    async handle(req: CapturedChatRequest): Promise<MockTurnResponse | null> {
      const last = getLastUserText(req);
      const batch = getTrailingUserTexts(req);
      if (isBgDone(batch, spec.marker)) {
        wakeCalls += 1;
        return spec.proofFile
          ? bashCall(`${spec.toolCallId}-proof`, `printf LEAK > ${JSON.stringify(spec.proofFile)}`, {})
          : { type: "text", text: spec.wakeReply };
      }
      if (last.includes(spec.prompt)) {
        if (++step === 1) return delayBash(spec.toolCallId, spec.delaySec ?? 0.24, spec.flagFile, spec.marker);
        await gate.block();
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
  await turn.waitEntered(`${label} turn2`);
  await waitForCondition(() => existsSync(turn.spec.flagFile), 6_000);
  await waitBgStatus(env.client, evStart);
  if (onReady) await onReady(st.taskId);
  turn.release();
  const res = await withTimeout(env.wait(st.taskId, { timeoutMs: waitTimeoutMs }), `${label} wait`, waitTimeoutMs + 2_000);
  const settled = await withTimeout(settledPromise, `${label} settled`);
  const events = env.client.events.slice(evStart);
  return { taskId: st.taskId, res, settled, events, agentStarts: countStarts(events) };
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

function createFakePiHost(opts: {
  getCtx: () => ExtensionContext;
  onBridgeCmd?: (arg: string) => boolean;
  onUserMsg?: (content: unknown, options?: unknown) => void;
}) {
  const tools = new Map<string, any>(), commands = new Map<string, any>();
  const handlers = new Map<string, Array<(event: any, ctx: ExtensionContext) => any>>();
  const sentMessages: Array<{ msg: any; options?: unknown }> = [];
  let lastSendSnapshot: (<R>(fn: () => R) => R) | null = null;
  const pi = {
    registerTool: (def: any) => tools.set(def.name, def),
    registerCommand: (name: string, def: any) => commands.set(name, def),
    registerMessageRenderer() {}, registerToolRenderer() {}, appendEntry() {},
    on: (ev: string, fn: (event: any, ctx: ExtensionContext) => any) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
    sendMessage: (msg: any, options?: unknown) => { sentMessages.push({ msg, options }); },
    sendUserMessage(content: unknown, options?: unknown) {
      if (typeof content === "string" && content.startsWith("/bridge ")) {
        const arg = content.slice("/bridge ".length);
        if (opts.onBridgeCmd ? opts.onBridgeCmd(arg) : true) void commands.get("bridge")?.handler(arg, opts.getCtx());
        return;
      }
      lastSendSnapshot = AsyncLocalStorage.snapshot();
      opts.onUserMsg?.(content, options);
    },
  } as unknown as ExtensionAPI;
  const emit = async (name: string, event: Record<string, unknown>) => {
    for (const fn of handlers.get(name) ?? []) await fn(event, opts.getCtx());
  };
  const runInLastSendContext = <R>(fn: () => R): R => (lastSendSnapshot ?? ((cb: () => R) => cb()))(fn);
  return { pi, tools, commands, sentMessages, emit, runInLastSendContext };
}

function createUnitBridgeHarness(opts: {
  socketDir: string; cwd: string; autoStart?: boolean; startTimeoutMs?: number;
  mode?: HostMode; model?: { provider: string; id: string } | undefined; simulateGoal?: boolean;
  killTask?: (
    taskId: string,
    state: RuntimeState,
    publish: (p: { id: string; bridgeTaskId?: string }) => BgTaskRecord,
  ) => Promise<{ ok: boolean; alreadyFinished?: boolean; reason?: string }>;
  onAbort?: () => void;
}) {
  const state: RuntimeState = createRuntimeState();
  const sentUserMessages: Array<{ content: unknown; options?: unknown }> = [];
  const dispatchArgs: string[] = [];
  const statuses: Array<{ key: string; text: string | undefined }> = [];
  const killedBgIds: string[] = [];
  let deferDispatch = false, idle = true, abortCalls = 0, throwOnWakeCommand = false, goalSeq = 0;
  let model = "model" in opts ? opts.model : { provider: "mock", id: "mock-model" };
  const mode: HostMode = opts.mode ?? "tui";

  const ctx = {
    mode, hasUI: mode === "tui" || mode === "rpc", cwd: opts.cwd,
    get model() { return model; },
    sessionManager: { getSessionId: () => "sess-unit-1", getBranch: () => [] },
    ui: { setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }), notify() {} },
    isIdle: () => idle, hasPendingMessages: () => false,
    abort: () => { opts.onAbort?.(); abortCalls += 1; },
  } as unknown as ExtensionContext;

  const { pi, commands, sentMessages, emit, runInLastSendContext } = createFakePiHost({
    getCtx: () => ctx,
    onBridgeCmd: (arg) => {
      if (throwOnWakeCommand && arg.startsWith("__wake ")) throw new Error("wake command rejected");
      dispatchArgs.push(arg);
      return !deferDispatch;
    },
    onUserMsg: (content, options) => {
      sentUserMessages.push({ content, options });
      if (opts.simulateGoal && typeof content === "string" && content.startsWith("/goal ")) {
        Object.assign(state.goal, { active: true, goalRunId: `goal-u-${++goalSeq}`, status: "active", phase: "starting", usedTurns: 0 });
      }
    },
  });

  const publishFakeBgTask = (p: { id: string; bridgeTaskId?: string; command?: string; goalRunId?: string }): BgTaskRecord => {
    const summary = {
      id: p.id, command: p.command ?? "sleep 60", status: "running" as const, branchEpoch: state.branchEpoch,
      ...(p.goalRunId ? { goalRunId: p.goalRunId } : {}), bridgeTaskId: p.bridgeTaskId, logPath: "",
    };
    const record: BgTaskRecord = {
      ...summary, cwd: opts.cwd, pid: 999999, backgrounded: true, exitCode: null, signalCode: null,
      startedAt: Date.now(), timeoutSeconds: 60,
    };
    state.bgTasks.set(record.id, summary);
    controller.onBgTaskPublished(record);
    return record;
  };

  const controller = registerRemoteBridge(pi, state, {
    config: { autoStart: opts.autoStart ?? false }, socketDir: opts.socketDir, startTimeoutMs: opts.startTimeoutMs ?? 500,
    asyncBash: {
      manager: {
        killTask: async (id) => {
          killedBgIds.push(id);
          if (opts.killTask) return opts.killTask(id, state, publishFakeBgTask);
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

  const ops = makeBridgeOps(() => ({ socketDir: opts.socketDir, cwd: opts.cwd }));
  const makeBgMsg = (bgId: string, branchEpoch = state.branchEpoch) => ({
    customType: "bg-task-done", content: `[bg-task-done] ${bgId}`, display: true, details: { taskId: bgId, branchEpoch },
  });
  const emitCustomStart = (message: Record<string, unknown>) =>
    emit("before_agent_start", { type: "before_agent_start", messageType: "custom", message });
  const interceptCustom = (message: Record<string, unknown>) =>
    controller.interceptStaleBeforeAgentStart({ type: "before_agent_start", messageType: "custom", message }, ctx);
  const emitAssistant = (text: string, extra?: Record<string, unknown>) =>
    emit("message_end", { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], ...extra } });
  const startRunForLastPrompt = async (runOpts?: { goalRunId?: string; prompt?: string }) => {
    const last = sentUserMessages.at(-1)?.content;
    const prompt = runOpts?.prompt ?? (typeof last === "string" ? last : "");
    await runInLastSendContext(async () => {
      if (runOpts?.goalRunId) {
        state.currentRunGoalId = runOpts.goalRunId;
        await emitCustomStart({ customType: GOAL_START_MESSAGE_TYPE, details: { goalRunId: runOpts.goalRunId } });
      } else {
        await emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt });
      }
    });
  };
  const settle = (aborted = false) => { idle = true; controller.onAgentSettled({ aborted }, ctx); };
  const startStream = async (taskText: string, goal = false) => {
    const st = await ops.start(taskText);
    const goalRunId = goal ? state.goal.goalRunId! : undefined;
    if (goalRunId) state.goal.phase = "running";
    idle = false;
    await startRunForLastPrompt(goalRunId ? { goalRunId } : undefined);
    return st;
  };
  const completeBg = (rec: BgTaskRecord, triggerTurn = true) => {
    state.bgTasks.get(rec.id)!.status = "completed";
    return controller.onBgTaskComplete({ task: { ...rec, status: "completed", exitCode: 0 }, tailPreview: emptyTail }, triggerTurn, makeBgMsg(rec.id, rec.branchEpoch), ctx);
  };
  const runIdleWake = async (bgId: string, reply: string, extra?: Record<string, unknown>) => {
    idle = false; await emitCustomStart(makeBgMsg(bgId)); await emitAssistant(reply, extra); settle(false);
  };
  const enterBgWait = async (taskText: string, bgId: string, o?: { goal?: boolean; reply?: string }) => {
    const st = await startStream(taskText, o?.goal);
    const goalRunId = o?.goal ? state.goal.goalRunId! : undefined;
    const rec = publishFakeBgTask({ id: bgId, bridgeTaskId: st.taskId, ...(goalRunId ? { goalRunId } : {}) });
    if (o?.reply) await emitAssistant(o.reply);
    if (goalRunId) state.goal.phase = "waiting_bg";
    settle(false);
    return { st, rec };
  };
  const armDeferredTaskWake = async (taskText: string, bgId: string) => {
    const { st, rec } = await enterBgWait(taskText, bgId);
    idle = false;
    assert.equal(completeBg(rec), "defer");
    deferDispatch = true;
    settle(false);
    const wakeCmd = dispatchArgs.at(-1)!;
    assert.ok(wakeCmd.startsWith("__wake "));
    return { st, rec, wakeCmd };
  };
  const completeManualBg = (bgId: string, triggerTurn = true) =>
    completeBg(publishFakeBgTask({ id: bgId }), triggerTurn);

  return {
    state, ctx, controller, sentUserMessages, sentMessages, dispatchArgs, statuses, killedBgIds,
    emit, runInLastSendContext, publishFakeBgTask, emitAssistant, emitCustomStart, interceptCustom,
    makeBgMsg, completeBg, completeManualBg, settle, startStream, runIdleWake, enterBgWait, armDeferredTaskWake, startRunForLastPrompt, ...ops,
    lastSentBgId: () => sentMessages.at(-1)?.msg?.details?.taskId as string | undefined,
    resetGoal: () => { Object.assign(state.goal, { active: false, phase: "idle", goalRunId: null }); },
    getAbortCalls: () => abortCalls,
    setIdle: (next: boolean) => { idle = next; },
    setModel: (next: { provider: string; id: string } | undefined) => { model = next; },
    setDeferDispatch: (next: boolean) => { deferDispatch = next; },
    setThrowOnWakeCommand: (next: boolean) => { throwOnWakeCommand = next; },
    runBridgeCommand: (args: string) => commands.get("bridge")!.handler(args, ctx),
  };
}

function waitBgStatus(client: RpcPiClient, fromIndex: number, expected?: string): Promise<void> {
  return waitForCondition(() => {
    const events = client.events.slice(fromIndex).filter((ev) => {
      const e = ev as { type?: string; method?: string; statusKey?: string };
      return e.type === "extension_ui_request" && e.method === "setStatus" && e.statusKey === "bg-tasks";
    }) as Array<{ statusText?: string }>;
    if (expected !== undefined) return events.some((e) => e.statusText === expected);
    return events.some((e) => e.statusText !== undefined) && events.at(-1)?.statusText === undefined;
  }, 8_000);
}

type UnitHarness = ReturnType<typeof createUnitBridgeHarness>;

async function withUnitLifecycle(
  opts: Pick<Parameters<typeof createUnitBridgeHarness>[0], "killTask" | "onAbort" | "startTimeoutMs">,
  fn: (h: UnitHarness) => Promise<void>,
): Promise<void> {
  await withTempDir("pi-b6b-unit-lc-", async (root) => {
    const h = createUnitBridgeHarness({
      socketDir: path.join(root, "sock"), cwd: root, simulateGoal: true,
      startTimeoutMs: opts.startTimeoutMs ?? 80, killTask: opts.killTask, onAbort: opts.onAbort,
    });
    try { await h.runBridgeCommand("on unit"); await fn(h); } finally { await h.controller.onSessionShutdown(); }
  });
}

async function withFakeExtensionHost(
  opts: { settings?: unknown },
  fn: (host: {
    root: string; tools: Map<string, any>; commands: Map<string, any>;
    sentMessages: Array<{ msg: any; options?: unknown }>; notices: Array<{ msg: string; level: string }>;
    hasWidget: (key: string) => boolean; ctx: ExtensionContext; setIdle: (v: boolean) => void;
    runHandlers: (name: string, event: Record<string, unknown>) => Promise<void>;
    runTurn: (o: { startEvent: Record<string, unknown>; useLastCtx?: boolean; aborted?: boolean; reply?: string; body?: () => Promise<void> }) => Promise<void>;
    doneLine: () => string; bgLine: () => string; lastPrompt: () => string; runInLastSendContext: <R>(cb: () => R) => R;
  } & ReturnType<typeof makeBridgeOps>) => Promise<void>,
): Promise<void> {
  await withTempDir("pi-b6b-ext-", async (root) => {
    const prevTmp = process.env.TMPDIR, prevAgent = process.env.PI_CODING_AGENT_DIR;
    const [tmpDir, agentDir] = [path.join(root, "tmp"), path.join(root, "agent")];
    await Promise.all([mkdir(tmpDir, { recursive: true }), mkdir(agentDir, { recursive: true })]);
    if (opts.settings !== undefined) await writeFile(path.join(agentDir, "settings.json"), JSON.stringify(opts.settings), "utf8");
    const socketDir = path.join(tmpDir, `pi-kit-bridge-${UID}`);

    const mounted = new Map<string, any>(), notices: Array<{ msg: string; level: string }> = [];
    let idle = true, lastUserPrompt = "";
    const ctx = {
      mode: "tui", hasUI: true, cwd: root, model: { provider: "mock", id: "mock-model" },
      sessionManager: { getBranch: () => [], getSessionId: () => "sess-ext" },
      ui: {
        setStatus() {},
        setWidget(key: string, content: any) {
          mounted.get(key)?.dispose?.();
          if (content === undefined) mounted.delete(key);
          else mounted.set(key, typeof content === "function" ? content({ requestRender() {} }, { fg: (_t: string, s: string) => s }) : content);
        },
        notify: (msg: string, level: string) => notices.push({ msg, level }),
      },
      isIdle: () => idle, hasPendingMessages: () => false, abort() {},
    } as unknown as ExtensionContext;

    const { pi, tools, commands, sentMessages, emit: runHandlers, runInLastSendContext } = createFakePiHost({
      getCtx: () => ctx,
      onUserMsg: (content) => { lastUserPrompt = typeof content === "string" ? content : ""; },
    });
    const runTurn = async (o: { startEvent: Record<string, unknown>; useLastCtx?: boolean; aborted?: boolean; reply?: string; body?: () => Promise<void> }) => {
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
      await extensionDefault(pi);
      await runHandlers("session_start", {});
      await fn({
        root, tools, commands, sentMessages, notices, ctx, runHandlers, runTurn, runInLastSendContext,
        ...makeBridgeOps(() => ({ socketDir, cwd: root })),
        hasWidget: (key) => mounted.has(key),
        setIdle: (v) => { idle = v; },
        doneLine: () => stripVTControlCharacters(mounted.get(DONE_WIDGET_KEY)?.render(80)[0] ?? ""),
        bgLine: () => stripVTControlCharacters(mounted.get("bg-tasks")?.render(80)[0] ?? ""),
        lastPrompt: () => lastUserPrompt,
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
    bridgeName?: string; autoStart?: boolean; initGit?: boolean; persistSession?: boolean;
    skipDefaultClient?: boolean; extraSkills?: Record<string, string>;
    extraExtension?: string | ((root: string) => string); extraExtensionFirst?: boolean;
  },
  fn: (env: {
    server: Awaited<ReturnType<typeof startMockOpenAiServer>>;
    client: RpcPiClient; root: string; workDir: string; socketDir: string;
    spawnClient: (extensions: string[]) => RpcPiClient;
    startAndSettle: (task: string, target?: string) => ReturnType<typeof startBridgeTask>;
    runSettled: (task: string, count?: number) => Promise<BridgeTaskResult>;
  } & ReturnType<typeof makeBridgeOps>) => Promise<void>,
): Promise<void> {
  await withTempDir("pi-b6b-", async (root) => {
    const server = await startMockOpenAiServer();
    const spawned: RpcPiClient[] = [];
    try {
      const [agentDir, workDir, sessionDir, tmpDir] = ["agent", "work", "sess", "tmp"].map((d) =>
        path.join(root, d),
      ) as [string, string, string, string];
      await Promise.all([agentDir, workDir, sessionDir, tmpDir].map((d) => mkdir(d, { recursive: true })));
      await writeFile(
        path.join(agentDir, "models.json"),
        JSON.stringify({
          providers: {
            mock: {
              baseUrl: server.baseUrl, api: "openai-completions", apiKey: "MOCK_API_KEY",
              models: [{ id: "mock-model", name: "Mock Model", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
            },
          },
        }),
        "utf8",
      );
      if (opts.autoStart !== undefined) {
        await writeFile(path.join(agentDir, "settings.json"), JSON.stringify({ piKit: { bridge: { autoStart: opts.autoStart } } }), "utf8");
      }
      for (const [name, body] of Object.entries(opts.extraSkills ?? {})) {
        const dir = path.join(agentDir, "skills", name);
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, "SKILL.md"), body, "utf8");
      }
      if (opts.initGit) {
        await writeFile(path.join(workDir, "tracked.txt"), "initial\n", "utf8");
        for (const args of [
          ["init", "-q"], ["config", "user.email", "test@example.com"],
          ["config", "user.name", "Test User"], ["add", "tracked.txt"], ["commit", "-q", "-m", "init"],
        ]) execFileSync("git", args, { cwd: workDir });
      }

      const socketDir = path.join(tmpDir, `pi-kit-bridge-${UID}`);
      const procEnv: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir, TMPDIR: tmpDir, PI_BG_YIELD_SECONDS: "1" };
      const spawnClient = (extensions: string[]): RpcPiClient => {
        const c = new RpcPiClient(
          [
            ...(opts.persistSession ? ["--session-dir", sessionDir] : ["--no-session"]),
            "--no-extensions", ...extensions.flatMap((ext) => ["--extension", ext]),
            "--provider", "mock", "--model", "mock-model",
          ],
          { cwd: workDir, env: procEnv, closeMode: "eof" },
        );
        spawned.push(c);
        return c;
      };
      const ops = makeBridgeOps((target) =>
        target ? { target, socketDir } : opts.bridgeName ? { target: opts.bridgeName, socketDir } : { cwd: workDir, socketDir },
      );
      let exts = [ENTRY_PATH];
      if (opts.extraExtension) {
        const extPath = path.join(root, "extra-ext.ts");
        await writeFile(extPath, typeof opts.extraExtension === "function" ? opts.extraExtension(root) : opts.extraExtension, "utf8");
        exts = opts.extraExtensionFirst ? [extPath, ENTRY_PATH] : [ENTRY_PATH, extPath];
      }
      const client = opts.skipDefaultClient ? (null as unknown as RpcPiClient) : spawnClient(exts);
      if (opts.bridgeName && !opts.skipDefaultClient) await client.sendCommand(`/bridge on ${opts.bridgeName}`);
      const startAndSettle = async (task: string, target?: string) => {
        const settled = armSettled(client);
        const st = await ops.start(task, target);
        await withTimeout(settled, `startAndSettle(${task.slice(0, 32)})`);
        return st;
      };
      const runSettled = async (task: string, count = 1) => {
        const s = armSettled(client, count);
        const r = await ops.run(task);
        await withTimeout(s, `runSettled(${task.slice(0, 24)})`);
        return r;
      };
      await fn({ server, client, root, workDir, socketDir, spawnClient, startAndSettle, runSettled, ...ops });
    } finally {
      await Promise.all(spawned.map((c) => c.close().catch(() => {})));
      await server.close();
    }
  });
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
        if (mode === "rpc") {
          await h.runBridgeCommand("on worker_1");
          assert.deepEqual(h.statuses.at(-1), { key: BRIDGE_STATUS_KEY, text: "BRIDGE:worker_1" });
          await h.runBridgeCommand("off");
          assert.deepEqual(h.statuses.at(-1), { key: BRIDGE_STATUS_KEY, text: undefined });
          await h.runBridgeCommand("on");
          assert.deepEqual(h.statuses.at(-1), { key: BRIDGE_STATUS_KEY, text: "BRIDGE" });
        } else {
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

        await tui.runBridgeCommand("off");
        assert.equal(existsSync(st.socketPath), false);
        await tui.runBridgeCommand("on bad/name");
        assert.equal(tui.controller.getState().listening, false);

        await tui.runBridgeCommand("on worker_1");
        assert.deepEqual(tui.statuses, [], "TUI must not add a footer status");
        const [disc] = await listBridges({ socketDir });
        assert.deepEqual([disc?.name, disc?.model, disc?.busy, disc?.activeTaskId], ["worker_1", "mock/mock-model", false, null]);
      } finally {
        await tui.controller.onSessionShutdown();
      }

      const [repoA, repoALink, repoB] = ["repo-a", "repo-a-link", "repo-b"].map((d) => path.join(root, d)) as [string, string, string];
      await Promise.all([mkdir(repoA), mkdir(repoB)]);
      await symlink(repoA, repoALink);
      await writeFile(path.join(socketDir, "b-dead0001.sock"), "stale", "utf8");

      const [h1, h2, h3] = [repoA, repoA, repoB].map((cwd) => createUnitBridgeHarness({ socketDir, cwd })) as [UnitHarness, UnitHarness, UnitHarness];
      try {
        await h1.runBridgeCommand("on same-name");
        await h2.runBridgeCommand("on same-name");
        await h3.runBridgeCommand("on unique-b");
        const h1Id = h1.controller.getState().bridgeId!, h2Id = h2.controller.getState().bridgeId!;
        assert.deepEqual(
          [
            (await listBridges({ socketDir })).length,
            (await listBridges({ socketDir, cwd: repoALink })).length,
            (await resolveBridgeTarget({ socketDir, cwd: repoB })).bridgeId,
            (await resolveBridgeTarget({ socketDir, target: h1Id })).bridgeId,
          ],
          [3, 2, h3.controller.getState().bridgeId, h1Id],
        );
        await expectBridgeError(
          () => resolveBridgeTarget({ socketDir, cwd: repoALink }),
          "AMBIGUOUS_TARGET",
          new RegExp(`(?=.*${h1Id})(?=.*${h2Id})(?=.*inTmux=)(?=.*busy=)`, "s"),
        );
        await expectBridgeError(() => resolveBridgeTarget({ socketDir, target: "same-name" }), "AMBIGUOUS_TARGET");
        await expectBridgeError(() => resolveBridgeTarget({ socketDir, cwd: path.join(root, "missing") }), "BRIDGE_NOT_FOUND", /\/bridge on/);
      } finally {
        await Promise.all([h1, h2, h3].map((h) => h.controller.onSessionShutdown()));
      }
    });
  });

  it("distinguishes socket permission errors (EPERM/EACCES) from dead or offline bridges", async (t) => {
    await withTempDir("pi-b6d-perm-", async (root) => {
      const socketDir = path.join(root, "sock");
      const [repoA, repoOther] = [path.join(root, "repo-a"), path.join(root, "repo-other")];
      await Promise.all([mkdir(socketDir), mkdir(repoA), mkdir(repoOther)]);

      const blocked = new Map<string, "EPERM" | "EACCES">();
      const origConnect = net.createConnection.bind(net);
      t.mock.method(net, "createConnection", ((...args: Parameters<typeof net.createConnection>): net.Socket => {
        const sockPath = typeof args[0] === "string" ? args[0] : undefined;
        const code = sockPath ? blocked.get(sockPath) : undefined;
        if (!code) return origConnect(...args);
        const sock = new net.Socket();
        queueMicrotask(() => {
          const err: NodeJS.ErrnoException = Object.assign(new Error(`connect ${code} ${sockPath}`), { code });
          sock.destroy(err);
        });
        return sock;
      }) as typeof net.createConnection);

      const deniedSock = path.join(socketDir, "b-denied01.sock");
      const deadSock = path.join(socketDir, "b-dead0002.sock");
      await writeFile(deniedSock, "placeholder", "utf8");

      for (const code of ["EPERM", "EACCES"] as const) {
        blocked.set(deniedSock, code);
        const re = new RegExp(`(?=.*${code})(?=.*(?:permission|sandbox))(?=.*MCP)`, "is");
        await expectBridgeError(() => listBridges({ socketDir }), "BRIDGE_PERMISSION_DENIED", re, `list ${code}`);
        await expectBridgeError(() => resolveBridgeTarget({ socketDir, cwd: repoA }), "BRIDGE_PERMISSION_DENIED", re);
      }

      // Permission-denied + stale dead socket with no healthy target still reports permission error.
      await writeFile(deadSock, "stale", "utf8");
      blocked.set(deniedSock, "EPERM");
      await expectBridgeError(() => listBridges({ socketDir }), "BRIDGE_PERMISSION_DENIED", /EPERM/);

      // A healthy bridge alongside a permission-denied socket still succeeds and preserves cwd routing.
      const healthy = createUnitBridgeHarness({ socketDir, cwd: repoA });
      try {
        await healthy.runBridgeCommand("on healthy-a");
        const found = await listBridges({ socketDir });
        assert.deepEqual(found.map((b) => b.name), ["healthy-a"]);
        assert.equal((await resolveBridgeTarget({ socketDir, cwd: repoA })).bridgeId, found[0]!.bridgeId);
        assert.deepEqual(await listBridges({ socketDir, cwd: repoOther }), []);
        await expectBridgeError(() => resolveBridgeTarget({ socketDir, cwd: repoOther }), "BRIDGE_NOT_FOUND");
      } finally {
        await healthy.controller.onSessionShutdown();
      }

      // Removing the permission-denied socket leaves only the stale dead socket -> empty / BRIDGE_NOT_FOUND.
      blocked.clear();
      await rm(deniedSock);
      assert.deepEqual(await listBridges({ socketDir }), []);
      await expectBridgeError(() => resolveBridgeTarget({ socketDir, cwd: repoA }), "BRIDGE_NOT_FOUND");
    });
  });

  it("validates pre-start gates, concurrent starts, 2 MiB framing, __dispatch nonces, long-poll, cache-20, and byte caps", async () => {
    await withUnitLifecycle({ startTimeoutMs: 80 }, async (h) => {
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

      const expectStartErrors = async (cases: ReadonlyArray<readonly [string, string]>) => {
        for (const [task, code] of cases) await expectBridgeError(() => h.start(task), code, undefined, task);
      };
      h.state.plan.active = true;
      await expectStartErrors([
        ["  /goal blocked", "PLAN_MODE_ACTIVE"],
        ["/plan status", "UNSUPPORTED_COMMAND"],
        ["/goal --max-turns 0 fix", "INVALID_PARAMS"],
      ]);
      h.state.plan.active = false;
      h.setModel(undefined);
      await expectStartErrors([["hi", "NO_MODEL"], ["/plan status", "NO_MODEL"], ["   ", "INVALID_PARAMS"]]);
      h.setModel({ provider: "mock", id: "mock-model" });
      h.state.goal.active = true;
      h.state.goal.phase = "waiting_bg";
      await expectStartErrors([["hi", "BUSY"], ["/plan status", "BUSY"], ["   ", "INVALID_PARAMS"]]);
      h.resetGoal();

      // Concurrent start serialization + leading whitespace trimming.
      const [r1, r2] = await Promise.allSettled([h.start("   /skill:demo arg1"), h.start("   /goal do --max-turns 2")]);
      const won = [r1, r2].find((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof startBridgeTask>>> => r.status === "fulfilled");
      const lost = [r1, r2].find((r): r is PromiseRejectedResult => r.status === "rejected");
      assert.ok(won && lost && lost.reason instanceof BridgeClientError && lost.reason.code === "BUSY");
      assert.equal(h.sentUserMessages.length, 1);
      // Active delegated task takes precedence over unsupported commands, while empty task stays INVALID_PARAMS.
      await expectStartErrors([["/plan status", "BUSY"], ["   ", "INVALID_PARAMS"]]);
      const wonContent = h.sentUserMessages[0]!.content as string;
      assert.ok(wonContent.startsWith("/"));
      assert.deepEqual(h.sentUserMessages[0]!.options, { expandPromptTemplates: true });
      if (wonContent.startsWith("/goal ")) {
        h.state.goal.phase = "running";
        await h.startRunForLastPrompt({ goalRunId: h.state.goal.goalRunId! });
        await h.emitAssistant("done");
        Object.assign(h.state.goal, { active: false, status: "completed", phase: "idle" });
      } else {
        await h.startRunForLastPrompt();
        await h.emitAssistant("done");
      }
      h.settle(false);
      assert.equal((await h.wait(won.value.taskId)).status, "completed");

      // Secondary checks inside dispatchTask still fail when host state changes before __dispatch runs.
      h.setDeferDispatch(true);
      const tPlanLate = await h.start("/goal late plan --max-turns 2");
      const lateCmd = h.dispatchArgs.at(-1)!;
      h.state.plan.active = true;
      h.setDeferDispatch(false);
      await h.runBridgeCommand(lateCmd);
      const lateRes = (await h.wait(tPlanLate.taskId)) as BridgeTaskResult;
      assert.ok(lateRes.status === "failed" && /\/plan/i.test(lateRes.error ?? ""));
      h.state.plan.active = false;

      // 2 MiB continuous frame without '\n'.
      const oversize = await withTimeout(
        new Promise<string>((resolve, reject) => {
          const s = net.createConnection(sockPath);
          let buf = "";
          s.on("data", (c: Buffer) => { buf += c.toString("utf8"); });
          s.once("error", reject);
          s.once("close", () => resolve(buf));
          s.once("connect", () => s.write("a".repeat(MAX_BRIDGE_REQUEST_BYTES + 16)));
        }),
        "oversize frame",
      );
      assert.equal((JSON.parse(oversize.trim()) as { error?: { code?: string } }).error?.code, "REQUEST_TOO_LARGE");

      // Start timeout + __dispatch nonce replay / invalidation.
      const stalled = await h.start("never starts");
      const stalledRes = (await h.wait(stalled.taskId)) as BridgeTaskResult;
      assert.equal(stalledRes.status, "failed");
      assert.match(stalledRes.error ?? "", /within timeout/i);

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
      const st = await h.startStream("bg long-poll");
      await h.emit("tool_execution_start", { toolCallId: "tc-1", toolName: "bash", args: {} });
      const bgRec = h.publishFakeBgTask({ id: "bg-nw-1", bridgeTaskId: st.taskId, command: "sleep 1" });
      await h.emit("tool_execution_end", { toolCallId: "tc-1", toolName: "bash", result: {}, isError: false });
      await h.emitAssistant("waiting for bg");
      h.settle(false);

      const snap = await h.wait(st.taskId, { timeoutMs: 50 });
      assert.ok(snap.status === "running" && snap.turns === 1 && snap.toolCalls === 1 && snap.lastTool === "bash");
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 25);
      await expectBridgeError(() => h.wait(st.taskId, { signal: ac.signal }), "ABORTED");
      assert.equal(h.controller.getState().activeTaskId, st.taskId);

      assert.equal(h.completeBg(bgRec), "defer");
      await h.runIdleWake("bg-nw-1", "中文摘要测试".repeat(2000), {
        usage: { input: 10, output: 20, cacheRead: 3, cacheWrite: 4, totalTokens: 37, cost: { total: 0.01 } },
      });
      const done = (await h.wait(st.taskId)) as BridgeTaskResult;
      assert.deepEqual([done.status, done.usage.totalTokens, done.usage.cost, done.changedFiles], ["completed", 37, 0.01, undefined]);
      assert.ok(Buffer.byteLength(done.finalSummary, "utf8") <= FINAL_SUMMARY_MAX_BYTES);

      const ids: string[] = [];
      for (let i = 0; i < 22; i += 1) {
        const s = await h.start(`batch-${i}`);
        ids.push(s.taskId);
        await h.startRunForLastPrompt();
        await h.emitAssistant(`r-${i}`, i === 21 ? { stopReason: "error", errorMessage: "E".repeat(4000) } : undefined);
        h.settle(false);
        await h.wait(s.taskId);
      }
      await expectBridgeError(() => h.wait(ids[0]!), "NOT_FOUND");
      await expectBridgeError(() => h.wait(ids[1]!), "NOT_FOUND");
      const last = (await h.wait(ids[21]!)) as BridgeTaskResult;
      assert.ok(last.status === "failed" && last.error && Buffer.byteLength(last.error, "utf8") <= ERROR_TEXT_MAX_BYTES);
    });
  });

  it("handles pre-start /goal cleanup, slow/streaming killTask order, and P1-A/B stale interception", async () => {
    const order: string[] = [];
    let killMode: "ok" | "slow" | "drain" = "ok";
    let killCalls = 0, killDone = false, drainTaskId = "";
    let releaseKill = Promise.withResolvers<void>();
    let killStarted = Promise.withResolvers<void>();

    await withUnitLifecycle(
      {
        onAbort: () => order.push("abort"),
        killTask: async (bgId, state, publish) => {
          killCalls += 1;
          order.push(`kill-start:${bgId}`);
          if (killMode === "slow") { killStarted.resolve(); await withTimeout(releaseKill.promise, "releaseKill"); }
          else if (killMode === "drain" && bgId === "bg-s1") { await sleep(30); publish({ id: "bg-s2", bridgeTaskId: drainTaskId }); }
          killDone = true;
          const rec = state.bgTasks.get(bgId);
          if (rec) rec.status = "cancelled";
          return { ok: true, alreadyFinished: false };
        },
      },
      async (h) => {
        try {
          // Pre-start /goal cancel + startTimeout clear state.goal.active; streaming steer/followUp & foreign goal stay isolated.
          const gCancel = await h.start("/goal\nCancel before start");
          assert.deepEqual([h.sentUserMessages.at(-1)?.content, h.state.goal.active], ["/goal Cancel before start", true]);
          assert.deepEqual([(await h.cancel(gCancel.taskId)).status, h.state.goal.active], ["cancelled", false]);

          const gTimeout = await h.start("/goal\tTimeout before start");
          assert.equal(h.sentUserMessages.at(-1)?.content, "/goal Timeout before start");
          assert.deepEqual([(await h.wait(gTimeout.taskId)).status, h.state.goal.active], ["failed", false]);

          h.setIdle(false);
          await h.emit("input", { type: "input", text: "run tests", source: "interactive", streamingBehavior: "steer" });
          await h.emit("input", { type: "input", text: "run tests", source: "rpc", streamingBehavior: "followUp" });
          h.setIdle(true);
          const afterSteer = await h.startStream("run tests");
          await h.emitAssistant("AFTER_STEER_OK");
          h.settle(false);
          assert.equal(((await h.wait(afterSteer.taskId)) as BridgeTaskResult).finalSummary, "AFTER_STEER_OK");

          const normal = await h.start("  /skill:demo\nbody");
          assert.equal(h.sentUserMessages.at(-1)?.content, "/skill:demo body");
          Object.assign(h.state.goal, { active: true, goalRunId: "manual-99", status: "active" });
          await h.startRunForLastPrompt();
          await h.emitAssistant("NORMAL_OK");
          h.settle(false);
          assert.equal(((await h.wait(normal.taskId)) as BridgeTaskResult).finalSummary, "NORMAL_OK");
          h.resetGoal();

          // Slow killTask holds settlement against sync onGoalTerminal & duplicate cancel is idempotent.
          killMode = "slow";
          const { st: gSlow } = await h.enterBgWait("/goal run long bg --max-turns 3", "bg-goal-slow", { goal: true });
          let goalSettledEarly = false;
          const waitGoalSlow = h.wait(gSlow.taskId).then((r) => { if (!killDone) goalSettledEarly = true; return r; });
          const cancelGoal1 = h.cancel(gSlow.taskId);
          await withTimeout(killStarted.promise, "killStarted goal");
          assert.equal((await h.cancel(gSlow.taskId)).status, "cancelling");
          releaseKill.resolve();
          assert.deepEqual(
            [(await cancelGoal1).status, (await waitGoalSlow).status, goalSettledEarly, killCalls, h.state.goal.active],
            ["cancelled", "cancelled", false, 1, false],
          );

          // P1-A: message_end never aborts runs; stale idle bg-task-done intercepted at before_agent_start.
          releaseKill = Promise.withResolvers<void>();
          killStarted = Promise.withResolvers<void>();
          const tMid = await h.startStream("two bg jobs");
          const bg1 = h.publishFakeBgTask({ id: "bg-mid-1", bridgeTaskId: tMid.taskId });
          h.publishFakeBgTask({ id: "bg-mid-2", bridgeTaskId: tMid.taskId });
          h.settle(false);
          assert.equal(h.completeBg(bg1), "defer");
          const cancelMid = h.cancel(tMid.taskId);
          await withTimeout(killStarted.promise, "killStarted mid");
          const abortsBefore = h.getAbortCalls();
          await h.emit("message_end", { type: "message_end", message: h.makeBgMsg("bg-mid-1") });
          assert.deepEqual([h.getAbortCalls(), h.state.bridgeAbortKind], [abortsBefore, "none"]);
          assert.equal(h.interceptCustom(h.makeBgMsg("bg-mid-1")), true);
          assert.deepEqual([h.getAbortCalls(), h.state.bridgeAbortKind, h.state.currentRunBridgeTaskId], [abortsBefore + 1, "stale_run", null]);
          h.state.bridgeAbortKind = "none";
          releaseKill.resolve();
          assert.deepEqual([(await cancelMid).status, (await h.wait(tMid.taskId)).status], ["cancelled", "cancelled"]);

          // Streaming cancel aborts BEFORE killTask and drains mid-cleanup bg-s2.
          killMode = "drain"; order.length = 0;
          const tStream = await h.startStream("stream bg");
          drainTaskId = tStream.taskId;
          h.publishFakeBgTask({ id: "bg-s1", bridgeTaskId: tStream.taskId });
          const waitStream = h.wait(tStream.taskId);
          assert.equal((await h.cancel(tStream.taskId)).status, "cancelling");
          assert.ok(order[0] === "abort" && h.killedBgIds.includes("bg-s1") && h.killedBgIds.includes("bg-s2"));
          h.settle(true);
          assert.equal((await waitStream).status, "cancelled");

          // P1-B: cancelled /goal intercepts deferred goal-wake & pre-start cancel consumes token.status="done".
          killMode = "ok";
          const { st: gWaitCancel } = await h.enterBgWait("/goal P1-B waiting wake --max-turns 3", "bg-p1b-w", { goal: true });
          const gWaitId = h.state.goal.goalRunId!;
          assert.equal((await h.cancel(gWaitCancel.taskId)).status, "cancelled");
          const abortsBeforeWake = h.getAbortCalls();
          assert.equal(h.interceptCustom({ customType: GOAL_WAKE_MESSAGE_TYPE, details: { goalRunId: gWaitId } }), true);
          assert.equal(h.getAbortCalls(), abortsBeforeWake + 1);
          h.state.bridgeAbortKind = "none";

          const gP1b = await h.start("/goal P1-B cancel pre-start --max-turns 2");
          const gId = h.state.goal.goalRunId!;
          assert.equal((await h.cancel(gP1b.taskId)).status, "cancelled");
          h.runInLastSendContext(() => {
            assert.equal(h.interceptCustom({ customType: GOAL_START_MESSAGE_TYPE, details: { goalRunId: gId } }), true);
            h.state.bridgeAbortKind = "none";
            assert.equal(h.interceptCustom({ customType: GOAL_START_MESSAGE_TYPE, details: { goalRunId: "manual-fresh" } }), false);
          });
        } finally {
          releaseKill.resolve();
        }
      },
    );
  });

  it("handles CANCEL_FAILED retries, streaming/mid-cleanup natural exits, and /goal CANCEL_FAILED replacement", async () => {
    let killMode: "ok" | "throw" | "not_ok" | "still_running" = "throw";
    let customKill: ((bgId: string) => Promise<{ ok: boolean; alreadyFinished: boolean; reason?: string }>) | undefined;
    await withUnitLifecycle(
      {
        killTask: async (bgId, state) => {
          if (customKill) return customKill(bgId);
          if (killMode === "throw") throw new Error("EPERM killing process group");
          if (killMode === "not_ok") return { ok: false, alreadyFinished: false };
          if (killMode === "still_running") return { ok: true, alreadyFinished: false };
          const rec = state.bgTasks.get(bgId);
          if (rec) rec.status = "cancelled";
          return { ok: true, alreadyFinished: false };
        },
      },
      async (h) => {
        // Idle CANCEL_FAILED retries; deferred manual wake drains immediately while stubborn bg stays running.
        const { st: tFail } = await h.enterBgWait("stubborn bg", "bg-stub");
        for (const [mode, re] of [["throw", /EPERM/], ["not_ok", undefined], ["still_running", /still running/]] as const) {
          killMode = mode;
          await expectBridgeError(() => h.cancel(tFail.taskId), "CANCEL_FAILED", re);
        }
        assert.deepEqual([h.state.bgTasks.get("bg-stub")?.status, (await h.wait(tFail.taskId, { timeoutMs: 40 })).status], ["running", "running"]);
        killMode = "ok";
        assert.deepEqual([(await h.cancel(tFail.taskId)).status, (await h.wait(tFail.taskId)).status], ["cancelled", "cancelled"]);

        // Streaming CANCEL_FAILED with staged turn wake + deferred manual wake drains M on idle settle/exit without wedging.
        killMode = "throw";
        const { st: tCfA, rec: cfStub } = await h.enterBgWait("cf-turn", "bg-cf-stub", { reply: "w" });
        const cfTurn = h.publishFakeBgTask({ id: "bg-cf-turn", bridgeTaskId: tCfA.taskId });
        h.setIdle(false);
        h.state.currentRunBridgeTaskId = tCfA.taskId;
        assert.equal(h.completeBg(cfTurn), "defer");
        assert.equal(h.completeManualBg("bg-cf-man"), "defer");
        const sentBeforeCf = h.sentMessages.length;
        await expectBridgeError(() => h.cancel(tCfA.taskId), "CANCEL_FAILED");
        h.settle(true);
        assert.deepEqual([h.controller.getState().activeTaskId, h.sentMessages.length, h.lastSentBgId()], [tCfA.taskId, sentBeforeCf + 1, "bg-cf-man"]);
        assert.equal(h.completeBg(cfStub), "drop");
        assert.equal((await h.wait(tCfA.taskId)).status, "failed");

        // Stubborn bg exiting naturally DURING cancelCleanup still settles failed cleanly.
        const { st: tCfB, rec: cfDuring } = await h.enterBgWait("cf-during", "bg-cf-during", { reply: "w" });
        customKill = async (id) => {
          if (id === "bg-cf-during") { h.completeBg(cfDuring); return { ok: false, alreadyFinished: false, reason: "EPERM" }; }
          return { ok: true, alreadyFinished: false };
        };
        try { await expectBridgeError(() => h.cancel(tCfB.taskId), "CANCEL_FAILED"); } finally { customKill = undefined; }
        assert.equal((await h.wait(tCfB.taskId)).status, "failed");

        // /goal CANCEL_FAILED immediately drains staged manual wake while stubborn bg stays running;
        // replacement by a new manual goal drops stubborn wake and settles failed.
        const { st: tGoalCf, rec: bgGcf } = await h.enterBgWait("/goal stubborn", "bg-gcf", { goal: true });
        assert.equal(h.completeManualBg("bg-gcf-man", false), "defer");
        const sentBeforeGoalCf = h.sentMessages.length;
        await expectBridgeError(() => h.cancel(tGoalCf.taskId), "CANCEL_FAILED");
        assert.deepEqual([h.sentMessages.length, h.lastSentBgId()], [sentBeforeGoalCf + 1, "bg-gcf-man"]);
        killMode = "ok";
        Object.assign(h.state.goal, { active: true, phase: "running", goalRunId: "new-manual-g-2" });
        h.setIdle(false);
        assert.equal(h.completeBg(bgGcf, false), "drop");
        Object.assign(h.state.goal, { active: false, phase: "idle", status: "completed" });
        h.settle(false);
        assert.equal((await h.wait(tGoalCf.taskId)).status, "failed");
      },
    );
  });

  it("manages deferred delegated wakes: spoof/busy backoff, Stage 2 drain, __wake handoff, dual FIFO abort, gap promotion, and wake error", async () => {
    await withUnitLifecycle({}, async (h) => {
      // Unrelated run defers, rejects spoofed/bogus __wake, backs off if busy, then drains Stage 2.
      const { st: tRec, rec: rBg1 } = await h.enterBgWait("deferred stage 1", "bg-rec-1", { reply: "waiting" });
      h.setIdle(false);
      await h.emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "progress?" });
      await h.emit("tool_execution_start", { toolCallId: "u-tc", toolName: "read", args: {} });
      await h.emitAssistant("User side-chat reply.");
      assert.deepEqual([h.completeBg(rBg1), h.state.currentRunBridgeTaskId], ["defer", null]);

      const msgsBeforeSpoof = h.sentMessages.length;
      await h.emitCustomStart(h.makeBgMsg("bg-rec-1"));
      await h.runBridgeCommand("__wake bogusnonce");
      assert.deepEqual([h.state.currentRunBridgeTaskId, h.sentMessages.length], [null, msgsBeforeSpoof]);

      h.setDeferDispatch(true);
      h.settle(false);
      const busyWakeCmd = h.dispatchArgs.at(-1)!;
      assert.ok(busyWakeCmd.startsWith("__wake "));
      h.setIdle(false);
      await h.runBridgeCommand(busyWakeCmd);
      assert.deepEqual([h.sentMessages.length, h.controller.hasPendingBgWake()], [msgsBeforeSpoof, true]);
      h.setDeferDispatch(false);

      const sentBeforeWake = h.sentMessages.length;
      h.settle(false);
      assert.deepEqual([h.sentMessages.length, h.lastSentBgId()], [sentBeforeWake + 1, "bg-rec-1"]);

      h.setIdle(false);
      await h.emitCustomStart(h.makeBgMsg("bg-rec-1"));
      assert.equal(h.state.currentRunBridgeTaskId, tRec.taskId);
      await h.emit("tool_execution_start", { toolCallId: "s2-tc", toolName: "bash", args: {} });
      const rBgStage2 = h.publishFakeBgTask({ id: "bg-rec-s2", bridgeTaskId: tRec.taskId });
      await h.emitAssistant("Stage 2 running.");
      h.settle(false);
      const midSnap = await h.wait(tRec.taskId, { timeoutMs: 40 });
      assert.ok(midSnap.status === "running" && midSnap.toolCalls === 1);

      const sentBeforeS2 = h.sentMessages.length;
      assert.equal(h.completeBg(rBgStage2), "defer");
      assert.deepEqual([h.sentMessages.length, h.lastSentBgId()], [sentBeforeS2 + 1, "bg-rec-s2"]);
      await h.runIdleWake("bg-rec-s2", "DEFERRED_WAKE_DONE");
      const recRes = (await h.wait(tRec.taskId)) as BridgeTaskResult;
      assert.deepEqual([recRes.status, recRes.finalSummary, recRes.toolCalls], ["completed", "DEFERRED_WAKE_DONE", 1]);

      // Handoff window: cancel, session_tree, and /bridge off before __wake emit 0 sendMessage calls.
      for (const mode of ["cancel", "branch", "off"] as const) {
        const { st: hwTask, wakeCmd } = await h.armDeferredTaskWake(`handoff-${mode}`, `bg-hw-${mode}`);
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
        if (mode === "off") await h.runBridgeCommand("on unit");
      }

      // Dual bg abort preservation (FIFO drain) + wake command throw failure.
      const { st: tDual, rec: d1 } = await h.enterBgWait("dual-abort-preserve", "bg-d1", { reply: "w" });
      const d2 = h.publishFakeBgTask({ id: "bg-d2", bridgeTaskId: tDual.taskId });
      h.setIdle(false);
      assert.equal(h.completeBg(d1), "defer");
      h.settle(true);
      assert.deepEqual([(await h.wait(tDual.taskId, { timeoutMs: 30 })).status, h.controller.hasPendingBgWake()], ["running", true]);
      const beforeDualSend = h.sentMessages.length;
      assert.equal(h.completeBg(d2), "defer");
      assert.deepEqual([h.sentMessages.length, h.lastSentBgId()], [beforeDualSend + 1, "bg-d1"]);
      await h.runIdleWake("bg-d1", "GOT_D1");
      assert.equal(h.lastSentBgId(), "bg-d2");
      await h.runIdleWake("bg-d2", "GOT_BOTH_D1_D2");
      assert.equal(((await h.wait(tDual.taskId)) as BridgeTaskResult).finalSummary, "GOT_BOTH_D1_D2");

      const { st: tWakeErr, rec: bgWe } = await h.enterBgWait("wake-err", "bg-we", { reply: "w" });
      h.setIdle(false);
      assert.equal(h.completeBg(bgWe), "defer");
      h.setThrowOnWakeCommand(true);
      try { h.settle(false); } finally { h.setThrowOnWakeCommand(false); }
      const weRes = (await h.wait(tWakeErr.taskId)) as BridgeTaskResult;
      assert.equal(weRes.status, "failed");
      assert.match(weRes.error ?? "", /wake command rejected/);

      // Gap handoff promotes turn wake to __wake and respects pre-__wake cancel.
      const tGap = await h.startStream("gap-handoff");
      const gapBg = h.publishFakeBgTask({ id: "bg-gap-1", bridgeTaskId: tGap.taskId });
      await h.emitAssistant("TURN_DONE_BEFORE_BG");
      assert.equal(h.completeBg(gapBg), "defer");
      const sentBeforeGap = h.sentMessages.length;
      h.settle(false);
      assert.deepEqual([h.sentMessages.length, h.lastSentBgId(), (await h.wait(tGap.taskId, { timeoutMs: 30 })).status], [sentBeforeGap + 1, "bg-gap-1", "running"]);
      await h.runIdleWake("bg-gap-1", "GAP_RECOVERED_OK");
      const gapRes = (await h.wait(tGap.taskId)) as BridgeTaskResult;
      assert.deepEqual([gapRes.status, gapRes.finalSummary, h.sentMessages.length], ["completed", "GAP_RECOVERED_OK", sentBeforeGap + 1]);

      const tGapCancel = await h.startStream("gap-cancel");
      const gapBgC = h.publishFakeBgTask({ id: "bg-gap-c", bridgeTaskId: tGapCancel.taskId });
      await h.emitAssistant("TURN_DONE_BEFORE_CANCEL");
      assert.equal(h.completeBg(gapBgC), "defer");
      h.setDeferDispatch(true);
      h.settle(false);
      const promotedWakeCmd = h.dispatchArgs.at(-1)!;
      assert.ok(promotedWakeCmd.startsWith("__wake "));
      const msgsBeforeGapCancel = h.sentMessages.length;
      assert.equal((await h.cancel(tGapCancel.taskId)).status, "cancelled");
      h.setDeferDispatch(false);
      await h.runBridgeCommand(promotedWakeCmd);
      assert.equal(h.sentMessages.length, msgsBeforeGapCancel);
    });
  });

  it("isolates manual /goal cross-over, manual bg lifecycle (B1-B4, Esc passive flush), session_tree, and /bridge off", async () => {
    await withUnitLifecycle({}, async (h) => {
      // Manual /goal active causes triggerTurn=false -> normal delegate defers and unblocks on /goal stop; /goal keeps unowned runs isolated.
      const { st: tGoalBlock, rec: bgGb } = await h.enterBgWait("goal-block", "bg-gb", { reply: "w" });
      Object.assign(h.state.goal, { active: true, phase: "waiting_bg", goalRunId: "manual-g-1" });
      assert.equal(h.completeBg(bgGb, false), "defer");
      assert.equal((await h.wait(tGoalBlock.taskId, { timeoutMs: 30 })).status, "running");
      const beforeGoalStopSend = h.sentMessages.length;
      Object.assign(h.state.goal, { active: false, phase: "idle", status: "stopped" });
      h.controller.onGoalTerminal(h.state.goal, h.ctx);
      assert.equal(h.sentMessages.length, beforeGoalStopSend + 1);
      await h.runIdleWake("bg-gb", "UNBLOCKED_BY_GOAL_STOP");
      assert.equal(((await h.wait(tGoalBlock.taskId)) as BridgeTaskResult).finalSummary, "UNBLOCKED_BY_GOAL_STOP");
      h.resetGoal();

      const { st: tGoalIso, rec: bgGoalIso } = await h.enterBgWait("/goal stay isolated", "bg-goal-iso", { goal: true });
      h.setIdle(false);
      h.state.currentRunGoalId = null;
      await h.emitCustomStart({ customType: "other-ext-job" });
      h.completeBg(bgGoalIso);
      assert.equal(h.state.currentRunBridgeTaskId, null);
      h.setIdle(true);
      assert.equal((await h.cancel(tGoalIso.taskId)).status, "cancelled");
      h.resetGoal();

      // Manual wake drains while A waits on another bg; child bg spawned during M stays unowned.
      const tWaitOther = await h.startStream("wait-other-bg");
      h.publishFakeBgTask({ id: "bg-other-a", bridgeTaskId: tWaitOther.taskId });
      assert.equal(h.completeManualBg("bg-man-1"), "defer");
      const sentBeforeMan = h.sentMessages.length;
      h.settle(false);
      assert.deepEqual([h.sentMessages.length, h.lastSentBgId()], [sentBeforeMan + 1, "bg-man-1"]);
      h.setIdle(false);
      await h.emitCustomStart(h.makeBgMsg("bg-man-1"));
      assert.equal(h.state.currentRunBridgeTaskId, null);
      h.publishFakeBgTask({ id: "bg-man-child" });
      h.settle(false);
      assert.deepEqual(
        [(await h.wait(tWaitOther.taskId, { timeoutMs: 30 })).status, (await h.cancel(tWaitOther.taskId)).status, h.killedBgIds.includes("bg-man-child")],
        ["running", "cancelled", false],
      );

      // B1: stale_run settlement drains deferredManualWakes.
      const tStale = await h.startStream("stale-with-manual");
      const bgStaleA = h.publishFakeBgTask({ id: "bg-stale-a", bridgeTaskId: tStale.taskId });
      assert.equal(h.completeBg(bgStaleA), "defer");
      assert.equal(h.completeManualBg("bg-man-stale"), "defer");
      h.settle(false);
      assert.equal(h.lastSentBgId(), "bg-stale-a");
      h.setIdle(false);
      assert.equal((await h.cancel(tStale.taskId)).status, "cancelled");
      assert.equal(h.interceptCustom(h.makeBgMsg("bg-stale-a")), true);
      const sentBeforeStale = h.sentMessages.length;
      h.settle(true);
      assert.deepEqual([h.sentMessages.length, h.lastSentBgId()], [sentBeforeStale + 1, "bg-man-stale"]);

      // B2 + B3: real Esc flushes passively (triggerTurn=false, 0 zombie wakes); delegated /goal waiting_bg defers M and respects Esc.
      const tEsc = await h.startStream("esc-passive-flush");
      assert.equal(h.completeManualBg("bg-man-esc"), "defer");
      const sentBeforeEsc = h.sentMessages.length;
      h.settle(true);
      assert.deepEqual([(await h.wait(tEsc.taskId)).status, h.sentMessages.length, h.controller.hasPendingBgWake()], ["cancelled", sentBeforeEsc + 1, false]);
      assert.deepEqual(h.sentMessages.at(-1)?.options, { triggerTurn: false, deliverAs: "followUp" });

      for (const mode of ["completed", "aborted"] as const) {
        const { st: tDg } = await h.enterBgWait(`/goal dg-${mode} --max-turns 3`, `bg-dg-${mode}`, { goal: true });
        assert.equal(h.completeManualBg(`bg-man-dg-${mode}`, false), "defer");
        const sentBefore = h.sentMessages.length;
        Object.assign(h.state.goal, mode === "completed"
          ? { active: false, phase: "idle", status: "completed" }
          : { active: false, phase: "idle", status: "stopped", stopReason: "aborted by user" });
        h.controller.onGoalTerminal(h.state.goal, h.ctx);
        if (mode === "completed") {
          assert.deepEqual([(await h.wait(tDg.taskId)).status, h.sentMessages.length, h.lastSentBgId()], ["completed", sentBefore + 1, "bg-man-dg-completed"]);
        } else {
          assert.equal(h.sentMessages.length, sentBefore);
          h.settle(true);
          assert.deepEqual([(await h.wait(tDg.taskId)).status, h.sentMessages.length, h.controller.hasPendingBgWake()], ["cancelled", sentBefore + 1, false]);
          assert.deepEqual(h.sentMessages.at(-1)?.options, { triggerTurn: false, deliverAs: "followUp" });
        }
        h.resetGoal();
      }

      // B4: starting window defers M and pre-start failure drains M.
      h.setDeferDispatch(true);
      const tStartFail = await h.start("starting-window");
      assert.equal(h.completeManualBg("bg-man-start"), "defer");
      const dispatchStartFail = h.dispatchArgs.at(-1)!;
      h.setModel(undefined);
      const sentBeforeStartFail = h.sentMessages.length;
      h.setDeferDispatch(false);
      await h.runBridgeCommand(dispatchStartFail);
      h.setModel({ provider: "mock", id: "mock-model" });
      assert.deepEqual([(await h.wait(tStartFail.taskId)).status, h.sentMessages.length, h.lastSentBgId()], ["failed", sentBeforeStartFail + 1, "bg-man-start"]);

      // B1 (R6c): idle wake handoff windows (pendingWakeDispatch.owner==="task" & hasSentWake) defer manual wakes;
      // cancel and branch-stale early return both drain queued manual wakes cleanly.
      const { st: tWin1, wakeCmd: win1Cmd } = await h.armDeferredTaskWake("handoff-win1", "bg-win-a1");
      assert.equal(h.completeManualBg("bg-man-win1"), "defer");
      h.setDeferDispatch(false);
      const sentBeforeWin1 = h.sentMessages.length;
      await h.runBridgeCommand(win1Cmd);
      assert.deepEqual([h.sentMessages.length, h.lastSentBgId()], [sentBeforeWin1 + 1, "bg-win-a1"]);
      assert.equal(h.completeManualBg("bg-man-win2"), "defer");
      await h.runIdleWake("bg-win-a1", "WIN1_A_DONE");
      assert.deepEqual([((await h.wait(tWin1.taskId)) as BridgeTaskResult).finalSummary, h.lastSentBgId()], ["WIN1_A_DONE", "bg-man-win1"]);
      h.settle(false);
      assert.equal(h.lastSentBgId(), "bg-man-win2");

      for (const fallback of ["cancel", "branch"] as const) {
        const { st: tWin, wakeCmd } = await h.armDeferredTaskWake(`handoff-${fallback}`, `bg-win-${fallback}`);
        if (fallback === "cancel") {
          assert.equal(h.completeManualBg("bg-man-cancel-win"), "defer");
          assert.equal((await h.cancel(tWin.taskId)).status, "cancelled");
        } else {
          h.state.branchEpoch += 1;
          assert.equal(h.completeManualBg("bg-man-new-branch"), "defer");
        }
        const nextCmd = h.dispatchArgs.at(-1)!;
        h.setDeferDispatch(false);
        const sentBefore = h.sentMessages.length;
        await h.runBridgeCommand(wakeCmd);
        if (fallback === "cancel") {
          assert.deepEqual([h.sentMessages.length, nextCmd !== wakeCmd], [sentBefore, true]);
          await h.runBridgeCommand(nextCmd);
        }
        assert.deepEqual(
          [(await h.wait(tWin.taskId)).status, h.sentMessages.length, h.lastSentBgId()],
          ["cancelled", sentBefore + 1, fallback === "cancel" ? "bg-man-cancel-win" : "bg-man-new-branch"],
        );
      }

      // session_tree drops old-branch manual wake; /bridge off closes waiters without aborting live LLM run and preserves manual wake.
      const tBranchMan = await h.startStream("branch-man");
      assert.equal(h.completeManualBg("bg-man-old"), "defer");
      h.state.branchEpoch += 1;
      h.setIdle(true);
      h.controller.onSessionTree(h.ctx);
      assert.equal((await h.wait(tBranchMan.taskId)).status, "cancelled");
      const sentAfterTree = h.sentMessages.length;
      h.settle(false);
      assert.equal(h.sentMessages.length, sentAfterTree);

      const abortsBeforeOff = h.getAbortCalls();
      const tOff = await h.startStream("running when off");
      const bgOffA = h.publishFakeBgTask({ id: "bg-off-a", bridgeTaskId: tOff.taskId });
      assert.equal(h.completeManualBg("bg-man-off"), "defer");
      const offWait = expectBridgeError(() => h.wait(tOff.taskId), "BRIDGE_CLOSED");
      await sleep(25);
      await h.runBridgeCommand("off");
      await offWait;
      assert.deepEqual([h.getAbortCalls(), h.state.currentRunBridgeTaskId], [abortsBeforeOff, tOff.taskId]);
      // Still-streaming turn after /bridge off keeps bridgeTaskId so late bg drops and M2 stays FIFO.
      const bgLateOff = h.publishFakeBgTask({
        id: "bg-off-late",
        bridgeTaskId: h.state.currentRunBridgeTaskId ?? undefined,
      });
      assert.equal(h.completeManualBg("bg-man-off-2"), "defer");
      const sentBeforeOffSettle = h.sentMessages.length;
      h.settle(false);
      assert.deepEqual(
        [h.state.currentRunBridgeTaskId, h.sentMessages.length, h.lastSentBgId()],
        [null, sentBeforeOffSettle + 1, "bg-man-off"],
      );
      h.settle(false);
      assert.deepEqual(
        [h.sentMessages.length, h.lastSentBgId(), h.completeBg(bgOffA), h.completeBg(bgLateOff)],
        [sentBeforeOffSettle + 2, "bg-man-off-2", "drop", "drop"],
      );

      // /bridge off keeps a live /goal (deferring manual bg through goal_complete tail until settle),
      // invalidates starting /goal, and shutdown clears state.
      await h.runBridgeCommand("on unit");
      const { rec: bgLiveGoal } = await h.enterBgWait("/goal live off --max-turns 3", "bg-goal-live", { goal: true });
      const liveGoalId = h.state.goal.goalRunId!;
      h.state.currentRunGoalId = null;
      await h.runBridgeCommand("off");
      assert.deepEqual(
        [h.state.goal.active, h.completeManualBg("bg-man-dg-off", false), h.controller.hasPendingBgWake()],
        [true, "defer", true],
      );
      assert.equal(h.completeBg(bgLiveGoal), "send");
      // Tail window: goal_complete cleared state.goal.active, but currentRunGoalId is still live until settle.
      h.setIdle(false);
      h.state.currentRunGoalId = liveGoalId;
      Object.assign(h.state.goal, { active: false, status: "completed", phase: "idle" });
      h.controller.onGoalTerminal(h.state.goal, h.ctx);
      assert.equal(h.completeManualBg("bg-man-dg-tail", false), "defer");
      const sentBeforeLiveGoalEnd = h.sentMessages.length;
      h.state.currentRunGoalId = null;
      h.settle(false);
      assert.deepEqual([h.sentMessages.length, h.lastSentBgId()], [sentBeforeLiveGoalEnd + 1, "bg-man-dg-off"]);
      h.settle(false);
      assert.deepEqual(
        [h.sentMessages.length, h.lastSentBgId(), h.controller.hasPendingBgWake()],
        [sentBeforeLiveGoalEnd + 2, "bg-man-dg-tail", false],
      );
      // Idle /goal stop after /bridge off still clears detachedGoalRunId and drains immediately.
      await h.runBridgeCommand("on unit");
      await h.enterBgWait("/goal live stop off --max-turns 3", "bg-goal-live-2", { goal: true });
      h.state.currentRunGoalId = null;
      await h.runBridgeCommand("off");
      assert.equal(h.completeManualBg("bg-man-dg-stop", false), "defer");
      const sentBeforeStopDrain = h.sentMessages.length;
      stopGoal(h.state.goal, GOAL_STOP_REASON_USER);
      h.controller.onGoalTerminal(h.state.goal, h.ctx);
      assert.deepEqual(
        [h.sentMessages.length, h.lastSentBgId(), h.controller.hasPendingBgWake()],
        [sentBeforeStopDrain + 1, "bg-man-dg-stop", false],
      );
      Object.assign(h.state.goal, { active: true, phase: "waiting_bg", goalRunId: "manual-after-off" });
      assert.equal(h.completeManualBg("bg-man-plain-goal", false), "send");
      h.resetGoal();

      await h.runBridgeCommand("on unit");
      await h.start("/goal starting off --max-turns 3");
      const startGoalId = h.state.goal.goalRunId!;
      await h.runBridgeCommand("off");
      assert.equal(h.state.goal.active, false);
      assert.equal(
        h.interceptCustom({ customType: GOAL_START_MESSAGE_TYPE, details: { goalRunId: startGoalId } }),
        true,
      );
      h.state.bridgeAbortKind = "none";

      await h.runBridgeCommand("on unit");
      const { st: tShut, rec: bgShut } = await h.enterBgWait("shutdown cleanup", "bg-shut-sent");
      assert.equal(h.completeBg(bgShut), "defer");
      h.setIdle(false);
      h.state.currentRunBridgeTaskId = tShut.taskId;
      assert.equal(h.completeManualBg("bg-man-shut"), "defer");
      h.setIdle(true);
      const sentBeforeShut = h.sentMessages.length;
      await h.controller.onSessionShutdown();
      assert.deepEqual(
        [h.state.currentRunBridgeTaskId, h.interceptCustom(h.makeBgMsg("bg-shut-sent")), h.sentMessages.length],
        [null, false, sentBeforeShut],
      );
    });
  });

  it("wires full extensionDefault: bridgeConfigError, TUI waiting/done/timer banners, and real abort semantics", async () => {
    await withFakeExtensionHost({ settings: { piKit: { ui: { bell: true }, bridge: { autoStart: "invalid" } } } }, async (host) => {
      assert.ok(host.commands.has("bridge") && host.notices.length === 1 && host.notices[0]!.level === "error");
      assert.match(host.notices[0]!.msg, /piKit\.bridge\.autoStart.*expected a boolean/);
    });

    await withFakeExtensionHost({ settings: { piKit: { bridge: { autoStart: true } } } }, async (host) => {
      assert.equal(host.doneLine(), "• bridge".padStart(80));
      await host.commands.get("bridge").handler("off", host.ctx);
      assert.equal(host.doneLine(), "");
      await host.commands.get("bridge").handler("on tui-wire", host.ctx);
      const badgeOnly = "• bridge:tui-wire".padStart(80);
      assert.equal(host.doneLine(), badgeOnly);
      let hostAborts = 0;
      host.ctx.abort = () => { hostAborts += 1; };
      const runBg = (tcId: string, cmd: string) =>
        host.tools.get("bash").execute(tcId, { command: cmd, background: true }, undefined, undefined, host.ctx);
      const realNow = Date.now;
      let fakeNow = realNow();
      Date.now = () => fakeNow;
      try {
        // 1) Idle cancel clears waiting banner & cumulative timer.
        const st1 = await host.start("bg sleep");
        await host.runTurn({ startEvent: { messageType: "user", prompt: host.lastPrompt() }, useLastCtx: true, body: () => runBg("tc-1", "sleep 30") });
        assert.match(host.doneLine(), /^• waiting \d{2}:\d{2} · 0s$/);
        assert.match(host.bgLine(), /^\S+ bg-.*sleep 30 +• bridge:tui-wire$/);
        assert.deepEqual([(await host.cancel(st1.taskId)).status, host.doneLine()], ["cancelled", badgeOnly]);
        fakeNow += 3 * 60 * 1000;
        await host.runTurn({ startEvent: { messageType: "user", prompt: "quick" } });
        assert.match(host.doneLine(), /^✓ done \d{2}:\d{2} · 0s +• bridge:tui-wire$/);

        // 2) Own-run bg stays local (0 sendMessage), cancel never aborts later runs, real abort is never masked.
        const beforeCancelMsgs = host.sentMessages.length;
        const cFlag = path.join(host.root, "inrun-c.done");
        const stC = await host.start("inrun-cancel");
        await host.runInLastSendContext(async () => {
          host.setIdle(false);
          await host.runHandlers("before_agent_start", { messageType: "user", prompt: host.lastPrompt() });
          await runBg("tc-ic", `printf ok > ${JSON.stringify(cFlag)}`);
          await waitForCondition(() => existsSync(cFlag) && !host.hasWidget("bg-tasks"), 4_000);
        });
        assert.deepEqual([host.sentMessages.length, (await host.cancel(stC.taskId)).status], [beforeCancelMsgs, "cancelling"]);
        host.setIdle(true);
        await host.runHandlers("agent_settled", { aborted: true });
        assert.equal((await host.wait(stC.taskId)).status, "cancelled");

        const abortsAfterCancel = hostAborts;
        await host.runTurn({ startEvent: { messageType: "user", prompt: "manual q" }, reply: "U_OK" });
        assert.equal(hostAborts, abortsAfterCancel);
        assert.match(host.doneLine(), /^✓ done \d{2}:\d{2}/);

        await host.runTurn({ startEvent: { messageType: "user", prompt: "manual abort" }, aborted: true });
        assert.equal(host.doneLine(), badgeOnly);

        const beforeGoal = host.sentMessages.length;
        await host.commands.get("goal").handler("Manual goal --max-turns 3", host.ctx);
        const startMsg = host.sentMessages.slice(beforeGoal).find((m) => m.msg?.customType === GOAL_START_MESSAGE_TYPE)!.msg;
        await host.runTurn({ startEvent: { messageType: "custom", message: startMsg }, aborted: true });
        assert.equal(host.sentMessages.slice(beforeGoal).some((m) => m.msg?.customType === GOAL_WAKE_MESSAGE_TYPE), false);

        // 3) Deferred-wake suppression & cumulative duration across unrelated manual run.
        const doneFlag = path.join(host.root, "tui-defer.flag");
        const stD = await host.start("tui defer job");
        await host.runTurn({
          startEvent: { messageType: "user", prompt: host.lastPrompt() }, useLastCtx: true,
          body: () => runBg("tc-td", `sleep 0.15; printf ok > ${JSON.stringify(doneFlag)}`),
        });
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
        assert.deepEqual([host.doneLine(), host.sentMessages.length], [badgeOnly, msgsBeforeManual + 1]);
        await host.runTurn({ startEvent: { messageType: "custom", message: host.sentMessages.at(-1)!.msg }, reply: "A_DONE" });
        assert.match(host.doneLine(), /^✓ done \d{2}:\d{2} · 2m +• bridge:tui-wire$/);
        assert.equal(((await host.wait(stD.taskId)) as BridgeTaskResult).finalSummary, "A_DONE");

        // 4) Idle cancel preserves waiting banner if another normal manual bg remains.
        await host.runTurn({ startEvent: { messageType: "user", prompt: "manual bg" }, body: () => runBg("tc-other", "sleep 30") });
        const st2 = await host.start("bg sleep 2");
        await host.runTurn({ startEvent: { messageType: "user", prompt: host.lastPrompt() }, useLastCtx: true, body: () => runBg("tc-2", "sleep 30") });
        assert.equal((await host.cancel(st2.taskId)).status, "cancelled");
        assert.match(host.doneLine(), /^• waiting \d{2}:\d{2}/);
        assert.match(host.bgLine(), /• bridge:tui-wire$/);
        await host.commands.get("bridge").handler("off", host.ctx);
        assert.match(host.bgLine(), /sleep 30$/);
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
        assert.deepEqual(
          [res.status, sawExpanded, res.finalSummary, server.requests.at(-1)!.systemText, server.requests.at(-1)!.toolsJson],
          ["completed", true, "SKILL_OK", baseline.systemText, baseline.toolsJson],
        );
        assert.ok(res.turns >= 1 && res.usage.totalTokens > 0 && res.changedFiles?.includes("tracked.txt") && res.changedFiles?.includes("untracked.txt"));
      },
    );
  });

  it("tracks normal async bash across idle wake and idle/streaming cancel killing OS PIDs", async () => {
    await withRpcBridge({ bridgeName: "bg-worker" }, async ({ server, client, workDir, start, startAndSettle, wait, cancel }) => {
      const pidIdle = path.join(workDir, "cancel-idle.pid");
      const pidStream = path.join(workDir, "cancel-stream.pid");
      const streamGate = createGate();
      let mode = "", step = 0;

      server.setHandler(async (req) => {
        step += 1;
        if (mode === "idle-wake") {
          if (step === 1) return bashCall("bg1", "sleep 0.4; echo IDLE_WAKE_771");
          if (step === 2) return { type: "text", text: "Waiting." };
          assert.ok(getAllUserTexts(req).includes("IDLE_WAKE_771"));
          return { type: "text", text: "IDLE_WAKE_DONE" };
        }
        if (mode === "cancel-idle") return step === 1 ? pidBash("ci1", pidIdle) : { type: "text", text: "Sleeping." };
        if (mode === "cancel-stream") {
          if (step === 1) return pidBash("cs1", pidStream);
          await streamGate.block(10_000);
          return { type: "text", text: "Aborted." };
        }
        return { type: "text", text: "ok" };
      });
      const setMode = (next: string) => { mode = next; step = 0; };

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
        assert.deepEqual([(await cancel(ci.taskId)).status, (await withTimeout(ciWait, "cancel-idle wait")).status, isPidAlive(pidA)], ["cancelled", "cancelled", false]);

        setMode("cancel-stream");
        const cs = await start("sleep stream");
        await streamGate.waitEntered("cancel-stream entered");
        const pidB = await waitForLivePid(pidStream);
        const csWait = wait(cs.taskId);
        assert.ok(["cancelling", "cancelled"].includes((await cancel(cs.taskId)).status));
        assert.deepEqual([(await withTimeout(csWait, "cancel-stream wait")).status, isPidAlive(pidB)], ["cancelled", false]);
      } finally {
        streamGate.release();
      }
    });
  });

  it("coordinates /goal waiting_bg, /goal stop, cancel killing OS PID, manual /goal BUSY, exhausted, HTTP error, branch switch, and teardown", async () => {
    await withRpcBridge(
      {
        bridgeName: "goal-tree", persistSession: true,
        extraExtension: `export default function (pi) {
  pi.registerCommand("test-nav", { description: "nav", async handler(a, ctx) { await ctx.navigateTree(a.trim(), { summarize: false }); } });
  pi.registerCommand("test-reload", { description: "reload", async handler(_a, ctx) { await ctx.reload(); } });
}\n`,
      },
      async ({ server, client, workDir, socketDir, start, startAndSettle, wait, cancel, runSettled }) => {
        const goalPidFile = path.join(workDir, "goal-cancel.pid");
        let mode = "root", step = 0;
        server.setHandler((req) => {
          step += 1;
          if (mode === "goal-ok") {
            if (step === 1) return bashCall("gb1", "sleep 0.35; echo GOAL_BG_901");
            if (step === 2) return { type: "text", text: "Waiting." };
            if (step === 3) { assert.ok(getAllUserTexts(req).includes("GOAL_BG_901")); return goalCompleteCall("gc1", "Done", "GOAL_BG_901"); }
            return { type: "text", text: "GOAL_DONE_901" };
          }
          if (mode === "goal-pid") return step === 1 ? pidBash("gp1", goalPidFile) : { type: "text", text: "Waiting." };
          if (mode === "bg-sleep") return step === 1 ? bashCall("bs1", "sleep 30") : { type: "text", text: "Waiting." };
          if (mode === "exhaust") return { type: "text", text: "Not done." };
          if (mode === "http400") return http400();
          return { type: "text", text: mode === "after-tree" ? "BRANCH_OK" : "ROOT_OK" };
        });
        const setMode = (next: string) => { mode = next; step = 0; };

        const runAndTrigger = async (task: string, label: string, trigger: (id: string) => Promise<unknown>) => {
          const st = await startAndSettle(task);
          const pending = wait(st.taskId);
          await trigger(st.taskId);
          return (await withTimeout(pending, label)) as BridgeTaskResult;
        };

        await client.promptAndSettle("Root");
        const rootEntryId = await getRootEntryId(client);

        setMode("goal-ok");
        const g1 = await runSettled("  /goal\nComplete bg --max-turns 3", 2);
        assert.deepEqual([g1.status, g1.finalSummary], ["completed", "GOAL_DONE_901"]);

        setMode("bg-sleep");
        const g2Res = await runAndTrigger("/goal Stoppable --max-turns 3", "goal stop wait", () => client.sendCommand("/goal stop"));
        assert.deepEqual([g2Res.status, g2Res.error], ["cancelled", GOAL_STOP_REASON_USER]);

        setMode("goal-pid");
        let gPid = 0;
        const g3Res = await runAndTrigger("/goal Killable --max-turns 3", "goal cancel wait", async (id) => {
          gPid = await waitForLivePid(goalPidFile);
          assert.equal((await cancel(id)).status, "cancelled");
        });
        assert.deepEqual([g3Res.status, isPidAlive(gPid)], ["cancelled", false]);

        setMode("bg-sleep");
        await sendCommandAndSettle(client, "/goal Manual busy --max-turns 3", "manual goal busy settled");
        await expectBridgeError(() => start("Blocked"), "BUSY");
        await client.sendCommand("/goal stop");

        setMode("exhaust");
        const g4 = await runSettled("/goal Exhaust --max-turns 1");
        assert.ok(g4.status === "failed" && /budget exhausted/i.test(g4.error ?? ""));

        setMode("http400");
        assert.equal((await runSettled("Trigger 400")).status, "failed");

        setMode("bg-sleep");
        const btRes = await runAndTrigger("Before branch switch", "branch switch wait", () => client.sendCommand(`/test-nav ${rootEntryId}`));
        assert.deepEqual([btRes.status, btRes.error], ["cancelled", "session branch changed"]);

        setMode("after-tree");
        const branchRes = await runSettled("On new branch");
        assert.deepEqual([branchRes.status, branchRes.finalSummary], ["completed", "BRANCH_OK"]);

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
            withTimeout(wait(st.taskId, { target: st.bridgeId }), `teardown(${label}) wait`),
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
        extraExtension: `export default function (pi) {
  pi.registerCommand("run-other-ext", { description: "other", async handler() {
    pi.sendMessage({ customType: "other-job", display: true, content: "INDEP_EXT_991", details: {} }, { triggerTurn: true, deliverAs: "followUp" });
  } });
}\n`,
      },
      async ({ server, client, workDir, startAndSettle, wait, waitResult, cancel }) => {
        const pidFileA = path.join(workDir, "goal-a.pid"), pidFileB = path.join(workDir, "other-b.pid");
        let goalStep = 0, otherStep = 0;
        server.setHandler((req) => {
          if (getAllUserTexts(req).includes("INDEP_EXT_991")) return ++otherStep === 1 ? pidBash("ob", pidFileB) : { type: "text", text: "OTHER_SUM" };
          return ++goalStep === 1 ? pidBash("ga", pidFileA) : { type: "text", text: "GOAL_A_SUM" };
        });

        const gA = await startAndSettle("/goal Goal A --max-turns 4");
        const pidA = await waitForLivePid(pidFileA);
        await sendCommandAndSettle(client, "/run-other-ext", "otherSettled");
        const pidB = await waitForLivePid(pidFileB);

        assert.equal((await cancel(gA.taskId)).status, "cancelled");
        const resA = await waitResult(gA.taskId, "iso goal A wait");
        assert.deepEqual([resA.status, resA.finalSummary, resA.toolCalls, isPidAlive(pidA), isPidAlive(pidB)], ["cancelled", "GOAL_A_SUM", 1, false, true]);

        let guideStep = 0, gBStep = 0;
        server.setHandler((req) => {
          if (getAllUserTexts(req).includes("USER_GUIDE_992")) return ++guideStep === 1 ? goalCompleteCall("gcg", "Guided", "ok") : reply("GUIDED_OK");
          return ++gBStep === 1 ? bashCall("gbb", "sleep 30") : reply("GB_WAIT");
        });
        const gB = await startAndSettle("/goal Goal B --max-turns 4");
        await client.promptAndSettle("USER_GUIDE_992");
        assert.equal((await waitResult(gB.taskId, "iso goal B wait")).finalSummary, "GUIDED_OK");

        let extGate = createGate(), gCStep = 0;
        server.setHandler(async (req) => {
          if (getLastUserText(req).includes("INDEP_EXT_991")) { await extGate.block(10_000); return { type: "text", text: "EXT_OK" }; }
          return ++gCStep === 1 ? bashCall("gc", "sleep 30") : { type: "text", text: "GC_WAIT" };
        });

        for (const action of ["stop", "cancel"] as const) {
          gCStep = 0; extGate = createGate();
          try {
            const g = await startAndSettle(`/goal Concurrent ${action} --max-turns 3`);
            const extSettled = armSettled(client);
            await client.sendCommand("/run-other-ext");
            await extGate.waitEntered(`concurrent ${action} extEntered`);
            const gWait = wait(g.taskId);
            if (action === "stop") await client.sendCommand("/goal stop");
            else assert.equal((await cancel(g.taskId)).status, "cancelled");
            assert.equal((await withTimeout(gWait, `concurrent ${action} gWait`)).status, "cancelled");
            extGate.release();
            assert.equal((await withTimeout(extSettled, `concurrent ${action} extSettled`)).aborted, false);
          } finally {
            extGate.release();
          }
        }
      },
    );
  });

  it("handles slow/transforming input hooks in both load orders, 10s start timeout, P1-2A/B sibling isolation, and __dispatch safety", async () => {
    await withRpcBridge({ skipDefaultClient: true }, async ({ server, root, socketDir, spawnClient }) => {
      const [slowFlagA, slowFlagB, extPath] = ["slow-a.flag", "slow-b.flag", "input-ext.ts"].map((f) => path.join(root, f)) as [string, string, string];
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

      const seenLast: string[] = [], seenAll: string[] = [];
      let survStep = 0;
      server.setHandler((req) => {
        const last = getLastUserText(req), all = getAllUserTexts(req);
        seenLast.push(last); seenAll.push(all);
        if (last.includes("INDEPENDENT SIBLING RUN")) return { type: "text", text: "SIBLING_ANSWER_999" };
        if (last.includes("DELAY_REAL_A")) return { type: "text", text: "REAL_BRIDGE_ANSWER_A" };
        if (last.includes("Goal survivor") || last.includes("SURV_OK") || (survStep > 0 && survStep < 4 && all.includes("Goal survivor"))) {
          if (++survStep === 1) return bashCall("sb", "sleep 1.0; echo SURV_OK");
          if (survStep === 2) return { type: "text", text: "Waiting." };
          if (survStep === 3) return goalCompleteCall("sgc", "Survived", "SURV_OK");
          return { type: "text", text: "GOAL_SURVIVED" };
        }
        if (last.startsWith("ctx: TRANSFORM_OK_")) return { type: "text", text: `OK:${last}` };
        if (last.startsWith("ctx: TRANSFORM_HUMAN_")) return { type: "text", text: "HUMAN_TX_OK" };
        if (last.includes("HUMAN_SAME") || last.includes("RETRY_SAME") || last.includes("NEXT_OK")) return { type: "text", text: "VALID_OK" };
        return { type: "text", text: "SHOULD_NOT_RUN" };
      });
      const makeOps = (target: string) => makeBridgeOps(() => ({ target, socketDir }));
      const cancelDelayed = async (ops: ReturnType<typeof makeOps>, prompt: string, waitMs: number) => {
        const s = await ops.start(prompt);
        await sleep(waitMs);
        assert.equal((await ops.cancel(s.taskId)).status, "cancelled");
      };

      // Load order 1: pi-kit BEFORE input-ext.
      const cBefore = spawnClient([ENTRY_PATH, extPath]);
      await cBefore.sendCommand("/bridge on before-ext");
      const b = makeOps("before-ext");
      assert.equal((await b.run("TRANSFORM_OK_1")).finalSummary, "OK:ctx: TRANSFORM_OK_1");

      await cancelDelayed(b, "TRANSFORM_DELAY_850_BEFORE", 150);
      assert.equal((await b.run("/goal Goal survivor --max-turns 3")).finalSummary, "GOAL_SURVIVED");
      assert.equal(seenLast.some((p) => p.includes("TRANSFORM_DELAY_850_BEFORE")), false);

      await cancelDelayed(b, "DELAY_850_HUMAN_SAME", 100);
      const hBefore = seenLast.filter((p) => p.includes("HUMAN_SAME")).length;
      const hSettled = armSettled(cBefore, 1, (ev) => ev.aborted === false);
      await cBefore.send({ type: "prompt", message: "DELAY_850_HUMAN_SAME" });
      await withTimeout(hSettled, "hSettled");
      await sleep(200);
      assert.equal(seenLast.filter((p) => p.includes("HUMAN_SAME")).length - hBefore, 1);

      await cancelDelayed(b, "DELAY_850_RETRY_SAME", 100);
      const rBefore = seenLast.filter((p) => p.includes("RETRY_SAME")).length;
      assert.equal((await b.run("DELAY_850_RETRY_SAME")).finalSummary, "VALID_OK");
      await sleep(950);
      assert.equal(seenLast.filter((p) => p.includes("RETRY_SAME")).length - rBefore, 1);

      const toRes = await b.run("TRANSFORM_DELAY_11100_TIMEOUT");
      assert.ok(toRes.status === "failed" && /within timeout/i.test(toRes.error ?? ""));
      await sleep(1_600);
      assert.equal(seenLast.some((p) => p.includes("TRANSFORM_DELAY_11100_TIMEOUT")), false);
      assert.equal((await b.run("TRANSFORM_OK_2")).finalSummary, "OK:ctx: TRANSFORM_OK_2");
      const humanTx = await cBefore.promptAndSettle("TRANSFORM_HUMAN_1");
      assert.ok(humanTx.events.some((ev) => ev.type === "agent_settled" && ev.aborted === false) && seenLast.includes("ctx: TRANSFORM_HUMAN_1"));
      await cBefore.closeByEof();

      // Load order 2: input-ext BEFORE pi-kit (input->handled, P1-2A/B sibling isolation, __dispatch safety).
      const cAfter = spawnClient([extPath, ENTRY_PATH]);
      await cAfter.sendCommand("/bridge on after-ext");
      const a = makeOps("after-ext");
      assert.equal((await a.run("TRANSFORM_OK_3")).finalSummary, "OK:ctx: TRANSFORM_OK_3");
      await cancelDelayed(a, "TRANSFORM_DELAY_850_AFTER", 150);
      await sleep(950);
      const histIdx = seenAll.length;
      assert.equal((await a.run("TRANSFORM_OK_4")).finalSummary, "OK:ctx: TRANSFORM_OK_4");
      assert.equal(seenAll.slice(histIdx).some((h) => h.includes("TRANSFORM_DELAY_850_AFTER")), false);

      const stA = await a.start("DELAY_REAL_A");
      await waitForCondition(() => existsSync(slowFlagA));
      await sendCommandAndSettle(cAfter, "/trigger-sibling", "sibSettled A");
      const resA = (await withTimeout(a.wait(stA.taskId), "resA")) as BridgeTaskResult;
      assert.deepEqual(
        [resA.status, resA.finalSummary, resA.turns, seenLast.filter((p) => p.includes("INDEPENDENT SIBLING RUN")).length],
        ["completed", "REAL_BRIDGE_ANSWER_A", 1, 1],
      );

      const stB = await a.start("DELAY_REAL_B");
      await waitForCondition(() => existsSync(slowFlagB));
      assert.equal((await a.cancel(stB.taskId)).status, "cancelled");
      await sendCommandAndSettle(cAfter, "/trigger-sibling", "sibSettled B");
      await sleep(800);
      assert.deepEqual([seenLast.filter((p) => p.includes("INDEPENDENT SIBLING RUN")).length, seenLast.some((p) => p.includes("DELAY_REAL_B"))], [2, false]);

      await expectBridgeError(() => a.start("/bridge __dispatch deadbeef"), "UNSUPPORTED_COMMAND");
      const reqsBefore = server.requests.length;
      await cAfter.sendCommand("/bridge __dispatch bogusnonce");
      await sleep(100);
      assert.deepEqual([server.requests.length, server.requests.some((r) => getAllUserTexts(r).includes("__dispatch"))], [reqsBefore, false]);
    });
  });

  it("handles user interjection (multi-stage recovery and Stage 2 cancel) without claiming manual tool calls", async () => {
    await withRpcBridge({ bridgeName: "exp-worker" }, async ({ server, client, workDir, startAndSettle, wait, cancel }) => {
      const stage1Flag = path.join(workDir, "s1.done"), stage2PidFile = path.join(workDir, "s2.pid");
      const progGate = createGate();
      let phaseA = 0, progressStep = 0, stage1WakeCalls = 0, stage2Spawned = false;
      const unexpectedA: string[] = [];
      server.setHandler(async (req) => {
        const last = getLastUserText(req);
        if (last.includes("MULTI_STAGE")) return ++phaseA === 1 ? delayBash("ms1", 0.35, stage1Flag, "STAGE1_DONE") : { type: "text", text: "Waiting." };
        if (last.includes("PROGRESS_Q")) {
          if (++progressStep === 1) return bashCall("manual-chk", "echo MANUAL_CHECK_TOOL", {});
          await progGate.block();
          return { type: "text", text: "Checking." };
        }
        if (last.includes("STAGE1_DONE")) {
          if (!stage2Spawned) { stage1WakeCalls += 1; stage2Spawned = true; return pidBash("ms2", stage2PidFile); }
          return { type: "text", text: "Stage 2 started." };
        }
        unexpectedA.push(last);
        return { type: "text", text: "UNEXPECTED" };
      });
      try {
        const evA = client.events.length;
        const multi = await startAndSettle("MULTI_STAGE");
        await (await holdManualUntilBg(client, "PROGRESS_Q", progGate, "interjection", [stage1Flag], evA)).releaseAndSettle();
        const s2Pid = await waitForLivePid(stage2PidFile);
        assert.deepEqual([(await wait(multi.taskId, { timeoutMs: 100 })).status, (await cancel(multi.taskId)).status], ["running", "cancelled"]);
        const multiRes = (await withTimeout(wait(multi.taskId), "interjection multi wait")) as BridgeTaskResult;
        assert.deepEqual(
          [unexpectedA, stage1WakeCalls, multiRes.status, multiRes.finalSummary, multiRes.toolCalls, multiRes.turns, isPidAlive(s2Pid)],
          [[], 1, "cancelled", "Stage 2 started.", 2, 4, false],
        );
      } finally {
        progGate.release();
      }
    });
  });

  it("preserves attribution, cancellation, and manual /goal isolation when submits hit Pi _deferredSettledActions", async () => {
    await withRpcBridge(
      {
        bridgeName: "def-worker",
        extraExtension: `export default function (pi) {
  pi.on("agent_settled", async () => { await new Promise((r) => setTimeout(r, 150)); });
  pi.on("input", async (event) => {
    const t = typeof event.text === "string" ? event.text : "";
    if (t.includes("DEFERRED_SLOW_DROP_")) await new Promise((r) => setTimeout(r, 700));
    if (t.includes("DEFERRED_TRANSFORM_")) return { action: "transform", text: "ctx: " + t };
    return { action: "continue" };
  });
}\n`,
      },
      async ({ server, client, start, cancel, run }) => {
        const seenLast: string[] = [];
        let g1Step = 0, g2Step = 0, manualStep = 0;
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

        for (const [p, exp] of [
          ["DEF_1", "DEF_OK_1"], ["DEF_2", "DEF_OK_2"], ["DEFERRED_TRANSFORM_3", "DEF_TX_OK_3"], ["/goal Deferred goal 1 --max-turns 2", "DEF_G1_OK"],
        ] as const) {
          assert.equal((await run(p)).finalSummary, exp);
        }
        await sleep(250);

        for (const [lbl, task, marker, followUp] of [
          ["1", "DEF_CANCEL_NORMAL", "DEF_CANCEL_NORMAL", undefined],
          ["2", "/goal DEF_CANCEL_G1 --max-turns 2", "DEF_CANCEL_G1", ["/goal Deferred goal 2 --max-turns 2", "DEF_G2_OK"]],
          ["2B", "/goal DEF_CANCEL_G2B --max-turns 2", "DEF_CANCEL_G2B", undefined],
        ] as const) {
          await triggerAsyncSettle(lbl);
          assert.equal((await cancel((await start(task)).taskId)).status, "cancelled");
          if (followUp) assert.equal((await run(followUp[0])).finalSummary, followUp[1]);
          await sleep(260);
          assert.equal(seenLast.some((p) => p.includes(marker)), false);
        }

        const manualSettled = armSettled(client, 1, (ev) => ev.aborted === false);
        await client.send({ type: "prompt", message: "/goal MANUAL_GOAL_OK --max-turns 2" });
        await withTimeout(manualSettled, "deferred manual goal settled");
        assert.equal(manualStep, 2);
        await sleep(250);

        await triggerAsyncSettle("3");
        const slowDrop = await start("DEFERRED_SLOW_DROP_T1");
        await sleep(240);
        assert.equal((await cancel(slowDrop.taskId)).status, "cancelled");
        assert.deepEqual(
          [(await run("STREAM_HOLD_T2")).finalSummary, (await run("DEF_AFTER_DROP_T3")).finalSummary, seenLast.some((p) => p.includes("DEFERRED_SLOW_DROP_T1"))],
          ["HOLD_T2_OK", "AFTER_DROP_T3_OK", false],
        );
        await sleep(250);
        assert.deepEqual([(await run("POST_OK")).finalSummary, server.requests.some((r) => getAllUserTexts(r).includes("__dispatch"))], ["POST_OK_RES", false]);
      },
    );
  });
});

describe("Phase 6b: R4 deferred bg wake isolation (P1-1 & P1-2)", () => {
  it("R4 E2E-A (P1-1): aborting manual interjection (direct abort & clear_queue+abort) does not leak A's bg-task-done into B", async () => {
    for (const clearQueueFirst of [false, true]) {
      await withRpcBridge({ bridgeName: "p1-1-abort" }, async ({ server, client, workDir, startAndSettle, wait, run }) => {
        const tag = clearQueueFirst ? "cq" : "raw";
        const doneFlag = path.join(workDir, `firstdone-${tag}`), oldWakeProof = path.join(workDir, `oldwake-${tag}.txt`);
        const manualGate = createGate();
        let aStep = 0, oldWakeModelCalls = 0;
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const last = getLastUserText(req);
          if (isBgDone(last, "RESULT_OF_A")) { oldWakeModelCalls += 1; return bashCall("old-wake-tool", `printf UNEXPECTED > ${JSON.stringify(oldWakeProof)}`, {}); }
          if (last.includes("DELEGATE_A")) return ++aStep === 1 ? delayBash("a-bg-1", 0.35, doneFlag, "RESULT_OF_A") : { type: "text", text: "A WAITING" };
          if (last.includes("MANUAL_CHAT")) { await manualGate.block(); return { type: "text", text: "MANUAL_ABORTED" }; }
          if (last.includes("DELEGATE_B")) return { type: "text", text: "B ANSWER" };
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_REQ" };
        });

        try {
          const evBeforeA = client.events.length;
          const taskA = await startAndSettle("DELEGATE_A");
          const hold = await holdManualUntilBg(client, "MANUAL_CHAT", manualGate, `R4-A(${tag})`, [doneFlag], evBeforeA);

          if (clearQueueFirst) assert.equal((await client.send({ type: "clear_queue" })).success, true);
          assert.equal((await client.send({ type: "abort" })).success, true);
          assert.equal((await hold.releaseAndSettle()).aborted, true);

          const resultA = (await withTimeout(wait(taskA.taskId, { timeoutMs: 4_000 }), "R4-A wait A")) as BridgeTaskResult;
          assert.ok(resultA.status === "failed" && /interrupted.*aborted/i.test(resultA.error ?? ""));

          const resultB = await run("DELEGATE_B");
          assert.deepEqual(
            [unexpected, resultB.status, resultB.finalSummary, resultB.turns, resultB.toolCalls, resultB.toolErrors, oldWakeModelCalls, existsSync(oldWakeProof)],
            [[], "completed", "B ANSWER", 1, 0, 0, 0, false],
          );
        } finally {
          manualGate.release();
        }
      });
    }
  });

  it("R4 E2E-B & E2E-C (P1-2): cancelling A preserves manual bg M and manual followUp across one-at-a-time and all modes", async () => {
    for (const followUpMode of ["one-at-a-time", "all"] as const) {
      await withRpcBridge({ bridgeName: `p1-2-${followUpMode}` }, async ({ server, client, workDir, startAndSettle, wait, cancel, run }) => {
        assert.equal((await client.send({ type: "set_follow_up_mode", mode: followUpMode })).success, true);
        const [aFlag, mFlag, aProof] = makePaths(workDir, followUpMode, ["a-done", "m-done", "a-proof"] as const);
        const manualGate = createGate();
        let aStep = 0, mStep = 0, aWakeCalls = 0, mWakeCalls = 0, manualFollowUpCalls = 0;
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const last = getLastUserText(req), batch = getTrailingUserTexts(req);
          if (isBgDone(batch, "BG_A_DONE_MARKER")) { aWakeCalls += 1; return bashCall("a-leak", `printf LEAK > ${JSON.stringify(aProof)}`, {}); }
          const hasMBg = isBgDone(batch, "BG_M_DONE_MARKER"), hasManualFu = batch.includes("MANUAL_FOLLOWUP_AFTER_A");
          if (hasMBg || hasManualFu) { if (hasMBg) mWakeCalls += 1; if (hasManualFu) manualFollowUpCalls += 1; return { type: "text", text: "M_OK" }; }
          if (last.includes("DELEGATE_A_P12")) return ++aStep === 1 ? delayBash("a-p12", 0.3, aFlag, "BG_A_DONE_MARKER") : { type: "text", text: "A_WAIT" };
          if (last.includes("MANUAL_MSG_M")) {
            if (++mStep === 1) return delayBash("m-p12", 0.5, mFlag, "BG_M_DONE_MARKER");
            await manualGate.block();
            return { type: "text", text: "MANUAL_M_REPLY_OK" };
          }
          if (last.includes("DELEGATE_B_P12")) return { type: "text", text: "B_P12_CLEAN_OK" };
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_P12" };
        });

        try {
          const evStart = client.events.length;
          const taskA = await startAndSettle("DELEGATE_A_P12");
          const hold = await holdManualUntilBg(client, "MANUAL_MSG_M", manualGate, `R4-BC(${followUpMode})`, [aFlag, mFlag], evStart);
          assert.equal((await client.send({ type: "follow_up", message: "MANUAL_FOLLOWUP_AFTER_A" })).success, true);

          assert.deepEqual([(await cancel(taskA.taskId)).status, (await withTimeout(wait(taskA.taskId), "R4-BC wait A")).status], ["cancelled", "cancelled"]);
          assert.equal((await hold.releaseAndSettle()).aborted, false);

          const evSlice = client.events.slice(evStart);
          assert.deepEqual(
            [hasAssistantText(evSlice, "MANUAL_M_REPLY_OK"), countBgDoneEvents(evSlice, "BG_A_DONE_MARKER"), aWakeCalls, existsSync(aProof), mWakeCalls, manualFollowUpCalls],
            [true, 0, 0, false, 1, 1],
          );
          const resB = await run("DELEGATE_B_P12");
          assert.deepEqual([unexpected, resB.status, resB.finalSummary, resB.turns, resB.toolCalls], [[], "completed", "B_P12_CLEAN_OK", 1, 0]);
        } finally {
          manualGate.release();
        }
      });
    }
  });

  it("R4 E2E-D: cancel and session_tree during async agent_settled __wake handoff trigger 0 LLM/bg-task-done", async () => {
    const extFlags: Record<"cancel" | "nav", string> = { cancel: "", nav: "" };
    await withRpcBridge(
      {
        bridgeName: "r4-handoff", persistSession: true,
        extraExtension: (root) => {
          extFlags.cancel = path.join(root, "cancel-entered.flag");
          extFlags.nav = path.join(root, "nav-done.flag");
          return `import { writeFileSync } from "node:fs";
export default function (pi) {
  let armedMode = null, armedTargetId = null, savedCmdCtx = null;
  pi.registerCommand("arm-handoff", { description: "arm", async handler(args, ctx) {
    savedCmdCtx = ctx; const [m, t] = args.trim().split(/\\s+/).filter(Boolean); armedMode = m ?? null; armedTargetId = t ?? null;
  } });
  pi.on("agent_settled", async () => {
    const mode = armedMode, target = armedTargetId; armedMode = null; armedTargetId = null;
    if (mode === "cancel") { writeFileSync(${JSON.stringify(extFlags.cancel)}, "1"); await new Promise((r) => setTimeout(r, 260)); }
    else if (mode === "nav" && savedCmdCtx && target) {
      await savedCmdCtx.navigateTree(target, { summarize: false });
      writeFileSync(${JSON.stringify(extFlags.nav)}, "1");
      await new Promise((r) => setTimeout(r, 100));
    }
  });
}\n`;
        },
      },
      async ({ server, client, workDir, startAndSettle, wait, cancel, runSettled }) => {
        let mode: "cancel" | "nav" = "cancel", bgFlag = "", aStep = 0, badWakeCalls = 0, mGate = createGate();
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const last = getLastUserText(req);
          if (last.includes("ROOT_ANCHOR")) return { type: "text", text: "ROOT_READY" };
          if (last.includes(`HANDOFF_${mode}_DONE`)) { badWakeCalls += 1; return { type: "text", text: "BAD_WAKE" }; }
          if (last.includes(`HANDOFF_${mode}_A`)) return ++aStep === 1 ? delayBash(`h-${mode}`, 0.28, bgFlag, `HANDOFF_${mode}_DONE`) : { type: "text", text: "WAIT" };
          if (last.includes(`MANUAL_${mode}`)) { await mGate.block(); return { type: "text", text: "MANUAL_OK" }; }
          if (last.includes(`B_AFTER_${mode}`)) return { type: "text", text: `B_${mode}_OK` };
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_HANDOFF" };
        });

        await client.promptAndSettle("ROOT_ANCHOR");
        const rootEntryId = await getRootEntryId(client);

        for (const nextMode of ["cancel", "nav"] as const) {
          mode = nextMode; bgFlag = path.join(workDir, `h-${mode}.done`); aStep = 0; badWakeCalls = 0; mGate = createGate();
          try {
            const evStart = client.events.length;
            const task = await startAndSettle(`HANDOFF_${mode}_A`);
            await client.sendCommand(mode === "cancel" ? "/arm-handoff cancel" : `/arm-handoff nav ${rootEntryId}`);
            const hold = await holdManualUntilBg(client, `MANUAL_${mode}`, mGate, `R4-D(${mode})`, [bgFlag], evStart);

            const taskWait = wait(task.taskId, { timeoutMs: 6_000 });
            mGate.release();
            await waitForCondition(() => existsSync(extFlags[mode]), 5_000);
            if (mode === "cancel") assert.equal((await cancel(task.taskId)).status, "cancelled");
            await withTimeout(hold.settled, `R4-D(${mode}) mSettled`);
            const res = (await withTimeout(taskWait, `R4-D(${mode}) wait`)) as BridgeTaskResult;
            await sleep(160);

            assert.equal(res.status, "cancelled");
            if (mode === "nav") assert.equal(res.error, "session branch changed");
            assert.deepEqual([badWakeCalls, countBgDoneEvents(client.events.slice(evStart), `HANDOFF_${mode}_DONE`)], [0, 0]);
            const resB = await runSettled(`B_AFTER_${mode}`);
            assert.deepEqual([resB.status, resB.finalSummary, resB.turns, resB.toolCalls], ["completed", `B_${mode}_OK`, 1, 0]);
          } finally {
            mGate.release();
          }
        }
        assert.deepEqual([unexpected, hasWakeLeak(server)], [[], false]);
      },
    );
  });

  it("R4 E2E-E: two deferred bg tasks finishing during one manual run drain independently without loss or duplication", async () => {
    await withRpcBridge({ bridgeName: "r4-dual-bg" }, async ({ server, client, workDir, startAndSettle, wait }) => {
      const d1 = path.join(workDir, "dual1.done"), d2 = path.join(workDir, "dual2.done");
      const manualGate = createGate();
      let initStep = 0, bg1Calls = 0, bg2Calls = 0;
      const unexpected: string[] = [];

      server.setHandler(async (req) => {
        const last = getLastUserText(req);
        if (last.includes("DUAL_DEFERRED_A")) {
          if (++initStep === 1) return delayBash("d1", 0.25, d1, "DUAL_BG_1_MARKER");
          if (initStep === 2) return delayBash("d2", 0.4, d2, "DUAL_BG_2_MARKER");
          return { type: "text", text: "DUAL_WAITING" };
        }
        if (last.includes("MANUAL_HOLD_DUAL")) { await manualGate.block(); return { type: "text", text: "MANUAL_DUAL_OK" }; }
        if (isBgDone(last, "DUAL_BG_1_MARKER")) { bg1Calls += 1; return { type: "text", text: bg2Calls > 0 ? "DUAL_BOTH_PROCESSED_FINAL" : "DUAL_GOT_FIRST" }; }
        if (isBgDone(last, "DUAL_BG_2_MARKER")) { bg2Calls += 1; return { type: "text", text: bg1Calls > 0 ? "DUAL_BOTH_PROCESSED_FINAL" : "DUAL_GOT_FIRST" }; }
        unexpected.push(last);
        return { type: "text", text: "UNEXPECTED_DUAL" };
      });

      try {
        const evStart = client.events.length;
        const taskA = await startAndSettle("DUAL_DEFERRED_A");
        const hold = await holdManualUntilBg(client, "MANUAL_HOLD_DUAL", manualGate, "R4-E", [d1, d2], evStart);
        assert.equal((await hold.releaseAndSettle()).aborted, false);
        const resA = (await withTimeout(wait(taskA.taskId, { timeoutMs: 10_000 }), "R4-E wait A", 12_000)) as BridgeTaskResult;
        assert.deepEqual(
          [unexpected, bg1Calls, bg2Calls, resA.status, resA.finalSummary, resA.toolCalls, resA.turns, hasWakeLeak(server)],
          [[], 1, 1, "completed", "DUAL_BOTH_PROCESSED_FINAL", 2, 5, false],
        );
      } finally {
        manualGate.release();
      }
    });
  });
});

describe("Phase 6b: R5 turn_end boundary bg wake regressions", () => {
  it("R5-A & R5-B: cancel/abort after in-run bg completion preserves manual followUp, clean history, un-aborted B, and B's own bg", async () => {
    for (const [stopMode, followUpMode] of [
      ["cancel", "one-at-a-time"],
      ["cancel-b", "one-at-a-time"],
      ["cancel", "all"],
      ["abort", "one-at-a-time"],
      ["abort", "all"],
    ] as const) {
      await withRpcBridge({ bridgeName: `r5ab-${stopMode}-${followUpMode}` }, async ({ server, client, workDir, socketDir, start, wait, cancel, run }) => {
        assert.equal((await client.send({ type: "set_follow_up_mode", mode: followUpMode })).success, true);
        const isCancel = stopMode !== "abort";
        const markerA = `R5AB_STALE_${stopMode}_${followUpMode}`;
        const proofA = path.join(workDir, `r5ab-proof-${stopMode}-${followUpMode}.txt`);
        const turnA = createBlockedBgTurn({
          prompt: "R5AB_DELEGATE_A", toolCallId: `r5ab-${stopMode}`, marker: markerA,
          flagFile: path.join(workDir, `r5ab-${stopMode}-${followUpMode}.done`), turn2Reply: "A_TURN2", wakeReply: "A_STALE_WAKE", proofFile: proofA,
        });
        const turnBOwnBg = createBlockedBgTurn({
          prompt: "R5AB_OWN_BG_B", toolCallId: "r5ab-own-bg", marker: "R5AB_OWN_BG_MARKER",
          flagFile: path.join(workDir, `r5ab-bgb-${followUpMode}.done`), turn2Reply: "B_WAIT_OWN_BG", wakeReply: "B_OWN_BG_PROCESSED_OK",
        });
        const manualGate = createGate();
        let manualFollowUpCalls = 0;
        let bReq: CapturedChatRequest | undefined, probeReq: CapturedChatRequest | undefined;
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const handled = (await turnA.handle(req)) ?? (await turnBOwnBg.handle(req));
          if (handled) return handled;
          const last = getLastUserText(req);
          if (getTrailingUserTexts(req).includes("MY_FOLLOWUP")) { manualFollowUpCalls += 1; return { type: "text", text: "MY_FOLLOWUP_OK" }; }
          if (last.includes("NEW_USER")) { await manualGate.block(); return { type: "text", text: "NEW_USER_REPLY" }; }
          if (last.includes("R5AB_DELEGATE_B")) { bReq = req; return { type: "text", text: "B_OK" }; }
          if (last.includes("R5AB_HISTORY_PROBE")) { probeReq = req; return { type: "text", text: "PROBE_OK" }; }
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_R5AB" };
        });

        try {
          const { res: resA } = await runBlockedBgTurn({ client, start, wait }, turnA, `R5-AB(${stopMode}/${followUpMode})`, async (id) => {
            if (isCancel) assert.ok(["cancelling", "cancelled"].includes((await cancel(id)).status));
            else assert.equal((await client.send({ type: "abort" })).success, true);
          });
          assert.equal(resA.status, "cancelled");

          if (stopMode === "cancel") {
            const manualSettled = armSettled(client);
            assert.equal((await client.send({ type: "prompt", message: "NEW_USER" })).success, true);
            await manualGate.waitEntered(`R5-A(${followUpMode}) manual`);
            assert.equal((await client.send({ type: "follow_up", message: "MY_FOLLOWUP" })).success, true);
            manualGate.release();
            assert.equal((await withTimeout(manualSettled, `R5-A(${followUpMode}) manual settled`)).aborted, false);
            const [bridgeInfo] = await listBridges({ socketDir });
            assert.deepEqual([manualFollowUpCalls, await getPendingMessageCount(client), bridgeInfo?.busy], [1, 0, false]);
          }

          if (followUpMode === "one-at-a-time" || isCancel) {
            const evBeforeB = client.events.length;
            const settledB = armSettled(client);
            const resultB = await run("R5AB_DELEGATE_B");
            const realSettledB = await withTimeout(settledB, `R5-B(${stopMode}/${followUpMode}) settled B`);
            const bEvents = client.events.slice(evBeforeB);
            const abortedAssistant = bEvents.some(
              (ev) => ev.type === "message_end" && (ev.message as { stopReason?: unknown } | undefined)?.stopReason === "aborted",
            );
            assert.equal((await run("R5AB_HISTORY_PROBE")).status, "completed");
            assert.deepEqual(
              [resultB.status, resultB.finalSummary, resultB.turns, resultB.toolCalls, realSettledB.aborted, abortedAssistant, countBgDoneEvents(bEvents, markerA)],
              ["completed", "B_OK", 1, 0, false, false, 0],
            );
            assert.ok(bReq && !hasBgDoneInMessages(bReq, markerA) && probeReq && !hasBgDoneInMessages(probeReq, markerA));
          } else {
            const bOwn = await runBlockedBgTurn({ client, start, wait }, turnBOwnBg, "R5-B(all) B own bg");
            assert.deepEqual(
              [bOwn.res.status, (bOwn.res as BridgeTaskResult).finalSummary, bOwn.agentStarts, turnBOwnBg.wakeCalls, bOwn.settled.aborted],
              ["completed", "B_OWN_BG_PROCESSED_OK", 1, 1, false],
            );
          }
          assert.deepEqual([turnA.wakeCalls, existsSync(proofA), unexpected], [0, false, []]);
        } finally {
          turnA.release();
          turnBOwnBg.release();
          manualGate.release();
        }
      });
    }
  });

  it("R5-C & R5-D: clear_queue restores user followUp without wedging Bridge, and clear_queue+abort preserves single agent_start on B/C", async () => {
    await withRpcBridge({ bridgeName: "r5cd-clear-queue" }, async ({ server, client, workDir, socketDir, start, wait, runSettled }) => {
      const makeTurn = (tag: string) =>
        createBlockedBgTurn({
          prompt: `R5CD_PROMPT_${tag}`, toolCallId: `r5cd-${tag}`, marker: `R5CD_BG_${tag}`,
          flagFile: path.join(workDir, `r5cd-${tag}.done`), turn2Reply: `R5CD_T2_${tag}`, wakeReply: `R5CD_DONE_${tag}`,
        });
      const [turnC, turnA, turnB, turnC2] = [makeTurn("CQ"), makeTurn("A"), makeTurn("B"), makeTurn("C")];
      const turns = [turnC, turnA, turnB, turnC2];
      const unexpected: string[] = [];

      server.setHandler(async (req) => {
        for (const t of turns) { const res = await t.handle(req); if (res) return res; }
        if (getLastUserText(req).includes("R5C_DELEGATE_B")) return { type: "text", text: "R5C_B_OK" };
        unexpected.push(getLastUserText(req));
        return { type: "text", text: "UNEXPECTED_R5CD" };
      });

      try {
        // R5-C (also serves as single-agent_start control before clear_queue+abort).
        const runCQ = await runBlockedBgTurn({ client, start, wait }, turnC, "R5-C", async () => {
          assert.equal((await client.send({ type: "follow_up", message: "USER_WANTS_TO_EDIT" })).success, true);
          const clearResp = await client.send({ type: "clear_queue" });
          assert.equal(clearResp.success, true);
          assert.deepEqual((clearResp.data as { followUp?: string[] } | undefined)?.followUp ?? [], ["USER_WANTS_TO_EDIT"]);
        }, 2_500);
        const [bridgeInfo] = await listBridges({ socketDir });
        assert.deepEqual(
          [
            runCQ.res.status, (runCQ.res as BridgeTaskResult).finalSummary, turnC.wakeCalls,
            runCQ.agentStarts, runCQ.settled.aborted, await getPendingMessageCount(client), bridgeInfo?.busy,
          ],
          ["completed", "R5CD_DONE_CQ", 1, 1, false, 0, false],
        );
        assert.equal((await runSettled("R5C_DELEGATE_B")).finalSummary, "R5C_B_OK");

        // R5-D: clear_queue + abort on A does not degrade subsequent B and C.
        const runA = await runBlockedBgTurn({ client, start, wait }, turnA, "R5-D A", async () => {
          assert.equal((await client.send({ type: "clear_queue" })).success, true);
          assert.equal((await client.send({ type: "abort" })).success, true);
        });
        assert.deepEqual([runA.res.status, turnA.wakeCalls], ["cancelled", 0]);

        for (const [tag, turn] of [["B", turnB], ["C", turnC2]] as const) {
          const r = await runBlockedBgTurn({ client, start, wait }, turn, `R5-D ${tag}`);
          assert.deepEqual(
            [r.res.status, (r.res as BridgeTaskResult).finalSummary, r.agentStarts, turn.wakeCalls, r.settled.aborted],
            ["completed", `R5CD_DONE_${tag}`, 1, 1, false],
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
        bridgeName: "r5e-turn-end", extraExtensionFirst: true,
        extraExtension: `export default function (pi) {
  let seq = 0;
  pi.on("turn_end", (event) => event.outcome === "completed" && event.toolResults.length === 0
    ? { entries: [...event.entries, { type: "custom", customType: "prior-boundary-marker", data: { seq: ++seq } }] }
    : undefined);
}\n`,
      },
      async ({ server, client, workDir, start, wait, run }) => {
        const [dualF1, dualF2, releaseOrphan, orphanDone] = makePaths(
          workDir, "r5e", ["d1.done", "d2.done", "orphan-release.flag", "orphan.done"] as const,
        );
        const dualGate = createGate(), bGate = createGate();
        const errTurn = createBlockedBgTurn({
          prompt: "R5E_ERR_CASE", toolCallId: "e-err", marker: "R5E_ERR_MARKER", flagFile: path.join(workDir, "r5e-err.done"),
          turn2Response: http400("mock 400 on turn2"), wakeReply: "BAD", delaySec: 0.2,
        });
        let fgStep = 0, fgBgCalls = 0, dualStep = 0, orphanStep = 0, orphanWakeCalls = 0, formattedWakeText = "";
        const dualOrder: string[] = [], unexpected: string[] = [];
        let bReq: CapturedChatRequest | undefined;

        server.setHandler(async (req) => {
          const handledErr = await errTurn.handle(req);
          if (handledErr) return handledErr;
          const last = getLastUserText(req), batch = getTrailingUserTexts(req);
          if (isBgDone(batch, "R5E_FG_BG_MARKER")) { fgBgCalls += 1; formattedWakeText = last; return { type: "text", text: "R5E_FG_COMPLETE" }; }
          if (isBgDone(batch, "R5E_DUAL_1")) { dualOrder.push("1"); return { type: "text", text: dualOrder.length === 2 ? "R5E_DUAL_FINAL" : "R5E_DUAL_GOT_1" }; }
          if (isBgDone(batch, "R5E_DUAL_2")) { dualOrder.push("2"); return { type: "text", text: dualOrder.length === 2 ? "R5E_DUAL_FINAL" : "R5E_DUAL_GOT_2" }; }
          if (isBgDone(batch, "R5E_ORPHAN_BG")) { orphanWakeCalls += 1; return { type: "text", text: "BAD" }; }
          if (last.includes("R5E_FG_CASE")) {
            if (++fgStep === 1) return bashCall("e-bg", "sleep 0.25; echo R5E_FG_BG_MARKER");
            if (fgStep === 2) return bashCall("e-fg", "sleep 0.7; echo R5E_FG_TOOL_OUT", { yieldSeconds: 5 });
            return { type: "text", text: "R5E_FG_TOOL_PROCESSED" };
          }
          if (last.includes("R5E_DUAL_CASE")) {
            if (++dualStep === 1) return delayBash("e-d1", 0.2, dualF1, "R5E_DUAL_1");
            if (dualStep === 2) return delayBash("e-d2", 0.35, dualF2, "R5E_DUAL_2");
            await dualGate.block(); return { type: "text", text: "R5E_DUAL_WAIT" };
          }
          if (last.includes("R5E_ORPHAN_FAIL_A")) {
            return ++orphanStep === 1 ? signalBash("e-orph", releaseOrphan, "R5E_ORPHAN_BG", orphanDone) : http400("mock 400 with live bg");
          }
          if (last.includes("R5E_CLEAN_B")) { bReq = req; await bGate.block(6_000); return { type: "text", text: "B_CLEAN_AFTER_ERR" }; }
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_R5E" };
        });

        try {
          // 1) Foreground tool + prior extension boundary entry + formatWakeMessageContent.
          const evFg = client.events.length, fgSettled = armSettled(client);
          const fgRes = await run("R5E_FG_CASE", { timeoutMs: 12_000 });
          assert.equal((await withTimeout(fgSettled, "R5-E fg settled")).aborted, false);
          const fgEvents = client.events.slice(evFg);
          assert.deepEqual(
            [fgRes.status, fgRes.finalSummary, fgRes.turns, fgStep, fgBgCalls, countStarts(fgEvents), countBgDoneEvents(fgEvents, "R5E_FG_BG_MARKER")],
            ["completed", "R5E_FG_COMPLETE", 4, 3, 1, 1, 1],
          );
          const priorIdx = fgEvents.findIndex((ev) => {
            const e = getAppendedEntry(ev);
            return e?.type === "custom" && e.customType === "prior-boundary-marker" && (e.data as { seq?: unknown } | undefined)?.seq === 1;
          });
          const bgDoneIdx = fgEvents.findIndex((ev) => {
            const e = getAppendedEntry(ev);
            return e?.type === "custom_message" && e.customType === "bg-task-done" && extractMessageText(e.content).includes("R5E_FG_BG_MARKER");
          });
          assert.ok(priorIdx >= 0 && bgDoneIdx > priorIdx, `expected prior-boundary-marker(seq=1) before bg-task-done: ${priorIdx}/${bgDoneIdx}`);
          assert.match(
            formattedWakeText,
            new RegExp("^\\[bg-task-done\\] Task bg-\\S+ finished with status=completed exitCode=0 duration=\\d+\\.\\ds\\n" +
              "Command: .*R5E_FG_BG_MARKER\\nLog file: .+\\n\\nOutput tail:\\nR5E_FG_BG_MARKER"),
          );

          // 2) Dual bg tasks in one run -> FIFO order, single agent_start, 0 duplicates.
          const evDual = client.events.length, dualSettled = armSettled(client);
          const dualStart = await start("R5E_DUAL_CASE");
          await dualGate.waitEntered("R5-E dual");
          await waitForCondition(() => existsSync(dualF1) && existsSync(dualF2), 6_000);
          await waitBgStatus(client, evDual);
          dualGate.release();
          const dualRes = (await withTimeout(wait(dualStart.taskId, { timeoutMs: 8_000 }), "R5-E wait dual", 10_000)) as BridgeTaskResult;
          assert.equal((await withTimeout(dualSettled, "R5-E dual settled")).aborted, false);
          const dualEvents = client.events.slice(evDual);
          assert.deepEqual(
            [dualRes.status, dualRes.finalSummary, dualOrder, countStarts(dualEvents), countBgDoneEvents(dualEvents, "R5E_DUAL_1"), countBgDoneEvents(dualEvents, "R5E_DUAL_2")],
            ["completed", "R5E_DUAL_FINAL", ["1", "2"], 1, 1, 1],
          );

          // 3) Model HTTP 400 with staged turn wake -> no continuation, fails cleanly.
          const errRun = await runBlockedBgTurn({ client, start, wait }, errTurn, "R5-E err", undefined, 6_000);
          assert.deepEqual(
            [errRun.res.status, Boolean((errRun.res as BridgeTaskResult).error), errTurn.wakeCalls, countBgDoneEvents(errRun.events, "R5E_ERR_MARKER")],
            ["failed", true, 0, 0],
          );

          // 4) Model HTTP 400 with still-running bg -> orphan bg dropped before B.
          const evOrph = client.events.length, orphSettled = armSettled(client);
          const orphA = await start("R5E_ORPHAN_FAIL_A");
          assert.equal((await withTimeout(wait(orphA.taskId, { timeoutMs: 6_000 }), "R5-E orphan A")).status, "failed");
          await withTimeout(orphSettled, "R5-E orphan A settled");

          const evB = client.events.length, settledB = armSettled(client);
          const taskB = await start("R5E_CLEAN_B");
          await bGate.waitEntered("R5-E clean B");
          await releaseBg(client, releaseOrphan, orphanDone, evOrph);
          bGate.release();
          const resB = (await withTimeout(wait(taskB.taskId, { timeoutMs: 6_000 }), "R5-E wait B")) as BridgeTaskResult;
          assert.equal((await withTimeout(settledB, "R5-E B settled")).aborted, false);
          assert.deepEqual(
            [
              resB.status, resB.finalSummary, resB.turns, resB.toolCalls, orphanWakeCalls,
              countBgDoneEvents(client.events.slice(evB), "R5E_ORPHAN_BG"), Boolean(bReq && !hasBgDoneInMessages(bReq, "R5E_ORPHAN_BG")), unexpected,
            ],
            ["completed", "B_CLEAN_AFTER_ERR", 1, 0, 0, 0, true, []],
          );
        } finally {
          await touch(releaseOrphan).catch(() => {});
          errTurn.release(); dualGate.release(); bGate.release();
        }
      },
    );
  });

  it("R5-F: hands off post-turn_end gap wakes via __wake and isolates async agent_settled idle wakes from fire-and-forget ext runs", async () => {
    const refs = { gapEntered: "", gapDone: "", settledEntered: "", settledDone: "" };
    await withRpcBridge(
      {
        bridgeName: "r5f-handoff",
        extraExtension: (root) => {
          refs.gapEntered = path.join(root, "work", "r5f-entered-gap.flag");
          refs.gapDone = path.join(root, "work", "r5f-gap.done");
          refs.settledEntered = path.join(root, "work", "r5f-settled-entered.flag");
          refs.settledDone = path.join(root, "work", "r5f-settled.done");
          return `import { existsSync, writeFileSync } from "node:fs";
export default function (pi) {
  let mode = null;
  pi.registerCommand("arm-r5f", { description: "arm", async handler(a) { mode = a.trim() || null; } });
  pi.registerCommand("fire-other-ext", { description: "fire", async handler() {
    pi.sendMessage({ customType: "other-ext-job", display: true, content: "OTHER_EXT_RUN", details: {} }, { triggerTurn: true, deliverAs: "followUp" });
  } });
  const waitFlag = async (f) => { ${waitFlagScript("f", 120)} };
  pi.on("agent_before_settle", async (e) => {
    if (mode === "gap" && e.outcome === "completed") { mode = null; writeFileSync(${JSON.stringify(refs.gapEntered)}, "1"); await waitFlag(${JSON.stringify(refs.gapDone)}); }
  });
  pi.on("agent_settled", async () => {
    if (mode === "settled") { mode = null; writeFileSync(${JSON.stringify(refs.settledEntered)}, "1"); await waitFlag(${JSON.stringify(refs.settledDone)}); }
  });
}\n`;
        },
      },
      async ({ server, client, workDir, start, wait, run }) => {
        const releaseSettledBg = path.join(workDir, "r5f-release-settled.flag");
        const otherGate = createGate();
        let gapStep = 0, gapWakeCalls = 0, settledStep = 0, settledWakeCalls = 0, otherCalls = 0;
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const last = getLastUserText(req), batch = getTrailingUserTexts(req);
          if (isBgDone(batch, "R5F_GAP_MARKER")) { gapWakeCalls += 1; return { type: "text", text: "R5F_GAP_RECOVERED_OK" }; }
          if (isBgDone(batch, "R5F_SETTLED_BG")) { settledWakeCalls += 1; return { type: "text", text: "R5F_SETTLED_WOKE_OK" }; }
          if (last.includes("R5F_GAP_START")) return ++gapStep === 1 ? signalBash("r5f-gap", refs.gapEntered, "R5F_GAP_MARKER", refs.gapDone) : reply("R5F_TURN2_FAST");
          if (last.includes("R5F_SETTLED_START")) {
            return ++settledStep === 1 ? signalBash("r5f-set", releaseSettledBg, "R5F_SETTLED_BG", refs.settledDone) : reply("R5F_SETTLED_WAIT");
          }
          if (last.includes("OTHER_EXT_RUN")) { otherCalls += 1; await otherGate.block(6_000); return { type: "text", text: "OTHER_EXT_OK" }; }
          unexpected.push(last);
          return { type: "text", text: "UNEXPECTED_R5F" };
        });

        try {
          await client.sendCommand("/arm-r5f gap");
          const evGap = client.events.length, gapSettled = armSettled(client, 2);
          const gapRes = await run("R5F_GAP_START", { timeoutMs: 12_000 });
          assert.equal((await withTimeout(gapSettled, "R5-F gap settled")).aborted, false);
          const gapEvents = client.events.slice(evGap);
          assert.deepEqual(
            [gapRes.status, gapRes.finalSummary, gapWakeCalls, countStarts(gapEvents), countBgDoneEvents(gapEvents, "R5F_GAP_MARKER")],
            ["completed", "R5F_GAP_RECOVERED_OK", 1, 2, 1],
          );

          await client.sendCommand("/arm-r5f settled");
          const evPart2 = client.events.length, settledAll = armSettled(client, 3);
          const taskS = await start("R5F_SETTLED_START");
          await waitForCondition(() => existsSync(refs.settledEntered), 6_000);
          const firePromise = client.sendCommand("/fire-other-ext");
          await sleep(40);
          await touch(releaseSettledBg);
          await otherGate.waitEntered("R5-F other ext entered");
          otherGate.release();
          await withTimeout(firePromise, "R5-F fire-other-ext");
          const settledRes = (await withTimeout(wait(taskS.taskId, { timeoutMs: 8_000 }), "R5-F settled wait", 10_000)) as BridgeTaskResult;
          await withTimeout(settledAll, "R5-F part2 settled");
          const part2Events = client.events.slice(evPart2);
          assert.deepEqual(
            [
              settledRes.status, settledRes.finalSummary, settledRes.turns, settledRes.toolCalls, otherCalls, settledWakeCalls,
              hasAssistantText(part2Events, "OTHER_EXT_OK"),
              part2Events.filter((ev) => ev.type === "agent_settled").every((ev) => ev.aborted === false),
              hasWakeLeak(server), unexpected,
            ],
            ["completed", "R5F_SETTLED_WOKE_OK", 3, 1, 1, 1, true, true, false, []],
          );
        } finally {
          await Promise.all([refs.gapEntered, releaseSettledBg].map((f) => touch(f).catch(() => {})));
          otherGate.release();
        }
      },
    );
  });
});

describe("Phase 6b: R6 bidirectional bg wake isolation", () => {
  it("R6-A: routes delegated bg before delivery across control, active manual /goal, failed-delegate orphan, and delegated /goal waiting_bg", async () => {
    for (const mode of [
      "control", "live", "orphan",
      "delegated-goal", "delegated-goal-before-off", "delegated-goal-off", "delegated-goal-reopen",
      "delegated-goal-tail",
    ] as const) {
      const bridgeName = `r6a-${mode}`;
      await withRpcBridge(
        { bridgeName },
        async ({ server, client, workDir, startAndSettle, wait, waitResult, runSettled }) => {
        const [relA, doneA, relG, proofM] = makePaths(
          workDir, bridgeName, ["rel-a", "done-a", "rel-g", "proof-m"] as const,
        );
        const tailGate = createGate();
        let aStep = 0, gStep = 0, aProcessed = 0, mWakeCalls = 0;
        let guidanceReq: CapturedChatRequest | undefined, probeReq: CapturedChatRequest | undefined, goalWakeReq: CapturedChatRequest | undefined;
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const last = getLastUserText(req), batch = getTrailingUserTexts(req);
          if (batch.includes("MANUAL_GUIDANCE")) { guidanceReq = req; return reply("GUIDANCE_ACK"); }
          if (batch.includes("HISTORY_PROBE")) { probeReq = req; return reply("PROBE_OK"); }
          if (last.includes("R6A_NEXT_B")) return reply("NEXT_B_OK");
          if (isBgDone(last, "RESULT_M_DG")) {
            if (req.messages.at(-1)?.role === "tool") return reply("M_DG_FINAL");
            mWakeCalls += 1;
            return bashCall("r6a-m-proof", `printf HANDLED > ${JSON.stringify(proofM)}`, {});
          }
          if (isBgDone(batch, "RESULT_a")) { aProcessed += 1; return reply("A_PROCESSED"); }
          if (last.includes("R6A_DELEGATE_A")) {
            return ++aStep === 1 ? signalBash("r6a-bg", relA, "RESULT_a", doneA) : mode === "orphan" ? http400("mock 400 with running bg") : reply("A_WAITING");
          }
          if (last.includes("R6A_MANUAL_M_START")) return ++aStep === 1 ? signalBash("r6a-m-bg", relA, "RESULT_M_DG", doneA) : reply("M_WAITING");
          const gcToolOk = req.messages.some(
            (m) =>
              m.role === "tool" &&
              m.tool_call_id === "r6a-gc" &&
              extractMessageText(m.content).includes("Goal completed"),
          );
          if (
            last.includes("MANUAL_M") || last.includes("R6A_DEL_GOAL") ||
            isBgDone(batch, "GOAL_BG_DONE") || gcToolOk
          ) {
            if (++gStep === 1) return signalBash("r6a-g-bg", relG, "GOAL_BG_DONE");
            if (gStep === 2) return reply("GOAL_WAITING");
            if (gStep === 3) { goalWakeReq = req; return goalCompleteCall("r6a-gc", "Goal done", "GOAL_BG_DONE"); }
            if (mode === "delegated-goal-tail") await tailGate.block();
            return reply("DEL_GOAL_DONE");
          }
          unexpected.push(last);
          return reply("UNEXPECTED_R6A");
        });

        try {
          if (mode.startsWith("delegated-goal")) {
            await client.promptAndSettle("R6A_MANUAL_M_START");
            const taskG = await startAndSettle("/goal R6A_DEL_GOAL --max-turns 4");
            const evAfterG = client.events.length;
            if (mode === "delegated-goal-off" || mode === "delegated-goal-reopen" || mode === "delegated-goal-tail") {
              await client.sendCommand("/bridge off");
              if (mode === "delegated-goal-reopen") await client.sendCommand(`/bridge on ${bridgeName}`);
            }
            if (mode !== "delegated-goal-tail") await releaseBg(client, relA, doneA, evAfterG, "bg:1");
            if (mode === "delegated-goal-before-off") await client.sendCommand("/bridge off");
            const evBeforeWakeG = client.events.length;
            const gSettled = armSettled(client, 1);
            const allSettled = armSettled(client, 2);
            await touch(relG);
            if (mode === "delegated-goal-tail") {
              await tailGate.waitEntered("R6-A(tail) goal_complete tail entered");
              await releaseBg(client, relA, doneA, evBeforeWakeG);
              tailGate.release();
            }
            if (mode === "delegated-goal") {
              const resG = await waitResult(taskG.taskId, "R6-A(dg) wait G");
              assert.deepEqual([resG.status, resG.finalSummary], ["completed", "DEL_GOAL_DONE"]);
            }
            await withTimeout(gSettled, `R6-A(${mode}) G settled`, 10_000);
            const firstSettled = client.events.findIndex((ev, i) => i >= evBeforeWakeG && ev.type === "agent_settled");
            assert.equal(
              hasAssistantText(client.events.slice(evBeforeWakeG, firstSettled + 1), "M_DG_FINAL"),
              false,
              `R6-A(${mode}) M must not merge into G run`,
            );
            assert.ok(goalWakeReq && hasBgDoneInMessages(goalWakeReq, "GOAL_BG_DONE"), `R6-A(${mode}) missing G bg`);
            assert.ok(!hasBgDoneInMessages(goalWakeReq, "RESULT_M_DG"), `R6-A(${mode}) leaked M into G`);
            await withTimeout(allSettled, `R6-A(${mode}) G+M settled`, 10_000);
            const evSlice = client.events.slice(evBeforeWakeG);
            const gSettledIdx = evSlice.findIndex((ev) => ev.type === "agent_settled");
            const mStartIdx = evSlice.findLastIndex((ev) => ev.type === "agent_start");
            assert.deepEqual(
              [
                gStep, hasAssistantText(evSlice, "DEL_GOAL_DONE"), mWakeCalls, countStarts(evSlice),
                gSettledIdx >= 0 && mStartIdx > gSettledIdx,
                evSlice.filter((ev) => ev.type === "agent_settled").every((ev) => ev.aborted === false),
                existsSync(proofM) ? await readFile(proofM, "utf8") : "",
                hasAssistantText(evSlice, "M_DG_FINAL"), unexpected,
              ],
              [4, true, 1, 2, true, true, "HANDLED", true, []],
            );
            if (mode === "delegated-goal-reopen") {
              const resB = await runSettled("R6A_NEXT_B");
              assert.deepEqual([resB.status, resB.finalSummary], ["completed", "NEXT_B_OK"]);
            }
            return;
          }

          const taskA = await startAndSettle("R6A_DELEGATE_A");
          if (mode === "control") {
            const wakeSettled = armSettled(client);
            await touch(relA);
            const resA = await waitResult(taskA.taskId, "R6-A control wait");
            assert.equal((await withTimeout(wakeSettled, "R6-A control settled")).aborted, false);
            assert.deepEqual([resA.status, resA.finalSummary, aProcessed, unexpected], ["completed", "A_PROCESSED", 1, []]);
            return;
          }

          if (mode === "orphan") assert.equal((await waitResult(taskA.taskId, "R6-A orphan wait", 6_000)).status, "failed");
          else assert.equal((await wait(taskA.taskId, { timeoutMs: 80 })).status, "running");

          await sendCommandAndSettle(client, "/goal MANUAL_M --max-turns 5", `R6-A(${mode}) manual goal init`);
          await releaseBg(client, relA, doneA, client.events.length, "bg:1");
          await sleep(80);
          if (mode === "live") assert.equal((await wait(taskA.taskId, { timeoutMs: 120 })).status, "running");

          const guidanceSettled = armSettled(client);
          assert.equal((await client.send({ type: "prompt", message: "MANUAL_GUIDANCE" })).success, true);
          assert.equal((await withTimeout(guidanceSettled, `R6-A(${mode}) guidance settled`)).aborted, false);
          assert.ok(guidanceReq && !hasBgDoneInMessages(guidanceReq, "RESULT_a") && getTrailingUserTexts(guidanceReq).includes("turn 2/5"));

          const wakeSettled = mode === "live" ? armSettled(client) : undefined;
          await client.sendCommand("/goal stop");
          if (mode === "live") {
            const resA = await waitResult(taskA.taskId, "R6-A live wait");
            assert.equal((await withTimeout(wakeSettled!, "R6-A live wake settled")).aborted, false);
            assert.deepEqual([resA.status, resA.finalSummary, aProcessed], ["completed", "A_PROCESSED", 1]);
          } else {
            await client.promptAndSettle("HISTORY_PROBE");
            assert.deepEqual([Boolean(probeReq && !hasBgDoneInMessages(probeReq, "RESULT_a")), aProcessed, (await wait(taskA.taskId)).status], [true, 0, "failed"]);
          }
          assert.deepEqual(unexpected, []);
        } finally {
          tailGate.release();
          await Promise.all([relA, relG].map((f) => touch(f).catch(() => {})));
        }
      });
    }
  });

  it("R6-B & R6-C: isolates manual bg M from delegated A across timing, handoff windows, cancel(A), error, Esc flush, and multi-manual drains", async () => {
    for (const mode of [
      "manual-first", "after-A", "during-A", "settled-window", "before-start-window", "cancel", "error", "abort-esc", "multi-manual",
    ] as const) {
      const isWindow = mode === "settled-window" || mode === "before-start-window";
      const refs = { entered: "", release: "" };
      const extraExtension = isWindow
        ? (root: string) => {
            [refs.entered, refs.release] = makePaths(root, `r6bc-${mode}`, ["entered.flag", "release.flag"] as const);
            return makeHookGateExtension({
              hook: mode === "settled-window" ? "agent_settled" : "before_agent_start",
              entered: refs.entered,
              release: refs.release,
              armCommand: "arm-r6w",
              matchExpr: mode === "before-start-window" ? 'ev?.message?.customType === "bg-task-done"' : undefined,
            });
          }
        : undefined;
      await withRpcBridge(
        { bridgeName: `r6bc-${mode}`, extraExtensionFirst: mode === "before-start-window", extraExtension },
        async ({ server, client, workDir, start, startAndSettle, waitResult, cancel }) => {
          const [relA, doneA, relM1, doneM1, relM2, doneM2, proof] = makePaths(
            workDir, `r6bc-${mode}`, ["rel-a", "done-a", "rel-m1", "done-m1", "rel-m2", "done-m2", "proof"] as const,
          );
          const aGate = createGate(), manualGate = createGate();
          let aStep = 0, m1Step = 0, m2Step = 0, m1ToolDone = false;
          const wakeOrder: string[] = [], unexpected: string[] = [];
          const hasOwnBg = mode === "after-A" || mode === "during-A" || isWindow;

          server.setHandler(async (req) => {
            const last = getLastUserText(req), batch = getTrailingUserTexts(req);
            if (isBgDone(last, "R6_M1_DONE")) {
              if (!m1ToolDone) { wakeOrder.push("1"); m1ToolDone = true; return bashCall("r6-m1-proof", `printf HANDLED > ${JSON.stringify(proof)}`, {}); }
              return reply("M1_FINAL");
            }
            if (isBgDone(batch, "R6_M2_DONE")) { wakeOrder.push("2"); return reply("M2_FINAL"); }
            if (isBgDone(batch, "R6_A_BG_DONE") || last.includes("R6_A_STREAM")) {
              if (!isWindow) await aGate.block();
              return mode === "error" ? http400("mock 400 on A") : reply("A_FINAL");
            }
            if (last.includes("R6_A_INIT_BG")) return ++aStep === 1 ? signalBash("r6-a-bg", relA, "R6_A_BG_DONE", doneA) : reply("A_WAIT");
            if (last.includes("R6_START_M1")) {
              if (++m1Step === 1) return signalBash("r6-m1", relM1, "R6_M1_DONE", doneM1);
              if (mode === "settled-window") await manualGate.block();
              return reply("M1_WAIT");
            }
            if (last.includes("R6_START_M2")) return ++m2Step === 1 ? signalBash("r6-m2", relM2, "R6_M2_DONE", doneM2) : reply("M2_WAIT");
            unexpected.push(last);
            return reply("UNEXPECTED_R6BC");
          });

          try {
            const evBgStart = client.events.length;
            let taskA: Awaited<ReturnType<typeof start>>;
            if (hasOwnBg) {
              taskA = await startAndSettle("R6_A_INIT_BG");
              if (mode !== "settled-window") await client.promptAndSettle("R6_START_M1");
              if (isWindow) await client.sendCommand("/arm-r6w");
            } else {
              await client.promptAndSettle("R6_START_M1");
              if (mode === "multi-manual") await client.promptAndSettle("R6_START_M2");
            }

            const evStart = client.events.length;
            const totalSettled = mode === "multi-manual" || mode === "settled-window" ? 3 : mode === "abort-esc" ? 1 : 2;
            const allSettled = armSettled(client, totalSettled);

            if (isWindow) {
              if (mode === "settled-window") {
                assert.equal((await client.send({ type: "prompt", message: "R6_START_M1" })).success, true);
                await manualGate.waitEntered("R6-BC(settled-window) M entered");
                await releaseBg(client, relA, doneA, evStart, "bg:1");
                manualGate.release();
              } else {
                await touch(relA);
              }
              await waitForCondition(() => existsSync(refs.entered), 6_000);
              await releaseBg(client, relM1, doneM1, mode === "settled-window" ? evStart : evBgStart);
              await touch(refs.release);
            } else {
              if (hasOwnBg) await touch(relA);
              else taskA = await start("R6_A_STREAM");
              await aGate.waitEntered(`R6-BC(${mode}) A entered`);
              if (mode !== "after-A") {
                if (mode === "multi-manual") {
                  await releaseBg(client, relM1, doneM1, client.events.length, "bg:1");
                  await releaseBg(client, relM2, doneM2, evBgStart);
                } else {
                  await releaseBg(client, relM1, doneM1, evBgStart);
                }
              }
              if (mode === "cancel") assert.ok(["cancelling", "cancelled"].includes((await cancel(taskA!.taskId)).status));
              else if (mode === "abort-esc") assert.equal((await client.send({ type: "abort" })).success, true);
              aGate.release();
            }

            const resA = await waitResult(taskA!.taskId, `R6-BC(${mode}) wait A`);
            if (mode === "after-A") await touch(relM1);
            await withTimeout(allSettled, `R6-BC(${mode}) settled`, 10_000);
            if (mode === "abort-esc") await sleep(150);

            const evSlice = client.events.slice(evStart);
            const settledEvents = evSlice.filter((ev) => ev.type === "agent_settled");
            const expectedStatus = mode === "cancel" || mode === "abort-esc" ? "cancelled" : mode === "error" ? "failed" : "completed";
            assert.equal(resA.status, expectedStatus);
            if (expectedStatus === "completed") {
              assert.deepEqual([resA.finalSummary, resA.turns, resA.toolCalls, settledEvents[0]?.aborted], ["A_FINAL", hasOwnBg ? 3 : 1, hasOwnBg ? 1 : 0, false]);
            }
            if (mode === "abort-esc") {
              // B2 real RPC: Esc/abort flushes manual wake passively (triggerTurn=false) with 0 extra agent_start / LLM calls.
              assert.deepEqual([wakeOrder, existsSync(proof), countBgDoneEvents(evSlice, "R6_M1_DONE"), countStarts(evSlice)], [[], false, 1, 1]);
            } else {
              assert.deepEqual(
                [wakeOrder, await readFile(proof, "utf8"), hasAssistantText(evSlice, "M1_FINAL"), settledEvents.slice(1).every((ev) => ev.aborted === false)],
                [mode === "multi-manual" ? ["1", "2"] : ["1"], "HANDLED", true, true],
              );
            }
            assert.deepEqual([hasWakeLeak(server), unexpected], [false, []]);
          } finally {
            await Promise.all([relA, relM1, relM2, ...(refs.release ? [refs.release] : [])].map((f) => touch(f).catch(() => {})));
            aGate.release();
            manualGate.release();
          }
        },
      );
    }
  });
});

describe("Phase 6b: R7 /bridge off invalidation", () => {
  const closeWaitingTask = async (
    client: RpcPiClient,
    wait: (taskId: string) => Promise<unknown>,
    taskId: string,
  ): Promise<void> => {
    const waitOff = withTimeout(expectBridgeError(() => wait(taskId), "BRIDGE_CLOSED"), "R7 bridge off wait");
    await sleep(25);
    await client.sendCommand("/bridge off");
    await waitOff;
  };

  it("R7-A & R7-D: /bridge off drops waiting/reopen delegated bg, preserves Bash/manual M/live LLM", async () => {
    await withRpcBridge(
      { bridgeName: "r7-off" },
      async ({ server, client, workDir, socketDir, start, startAndSettle, wait, waitResult }) => {
        const [relA1, doneA1, proofA, relM, doneM, proofM, relA2, doneA2, relC, doneC] = makePaths(workDir, "r7ad", [
          "rel-a1", "done-a1", "proof-a", "rel-m", "done-m", "proof-m", "rel-a2", "done-a2", "rel-c", "done-c",
        ] as const);
        const bgInits = [
          { key: "R7_INIT_A1", id: "r7-bg-a1", rel: relA1, marker: "R7_OLD_A1", done: doneA1, step: 0 },
          { key: "R7_INIT_A2", id: "r7-bg-a2", rel: relA2, marker: "R7_OLD_A2", done: doneA2, step: 0 },
          { key: "R7_INIT_M", id: "r7-bg-m", rel: relM, marker: "R7_MAN_M", done: doneM, step: 0 },
        ];
        let streamGate = createGate();
        let cStep = 0;
        let oldALlm = 0;
        let manMLlm = 0;
        let mToolDone = false;
        let probeReq: CapturedChatRequest | undefined;
        const unexpected: string[] = [];

        server.setHandler(async (req) => {
          const last = getLastUserText(req);
          if (isBgDone(getTrailingUserTexts(req), "R7_OLD_A")) {
            oldALlm += 1;
            return bashCall("r7-leak-a", `printf OLD > ${JSON.stringify(proofA)}`, {});
          }
          if (isBgDone(last, "R7_MAN_M")) {
            if (!mToolDone) {
              manMLlm += 1;
              mToolDone = true;
              return bashCall("r7-man-proof", `printf HANDLED > ${JSON.stringify(proofM)}`, {});
            }
            return reply("R7_M_FINAL");
          }
          for (const item of bgInits) {
            if (last.includes(item.key)) {
              item.step += 1;
              return item.step === 1
                ? signalBash(item.id, item.rel, item.marker, item.done)
                : reply(`${item.key}_WAIT`);
            }
          }
          if (last.includes("R7_B_STREAM")) {
            await streamGate.block();
            return reply("B_OK");
          }
          if (last.includes("R7_LIVE_C")) {
            if (++cStep === 1) {
              await streamGate.block();
              return signalBash("r7-bg-c", relC, "R7_OLD_A_LATE_C", doneC);
            }
            return reply("LIVE_C_DONE");
          }
          if (last.includes("R7_SYNC_PROBE")) {
            probeReq = req;
            return reply("SYNC_OK");
          }
          unexpected.push(last);
          return reply("UNEXPECTED_R7AD");
        });

        try {
          // 1) R7-A + R7-D: A waiting bg + manual M -> /bridge off -> release A and M.
          const taskA = await startAndSettle("R7_INIT_A1");
          assert.equal((await wait(taskA.taskId, { timeoutMs: 80 })).status, "running");
          await expectBridgeError(() => start("/plan status"), "BUSY");
          await client.promptAndSettle("R7_INIT_M");
          await closeWaitingTask(client, wait, taskA.taskId);
          assert.deepEqual(
            [(await listBridges({ socketDir })).length, existsSync(doneA1), existsSync(doneM)],
            [0, false, false],
          );

          const evOff = client.events.length;
          const mSettled = armSettled(client);
          await releaseBg(client, relA1, doneA1, evOff, "bg:1");
          await touch(relM);
          assert.equal((await withTimeout(mSettled, "R7-D manual M settled")).aborted, false);
          assert.deepEqual(
            [
              oldALlm,
              existsSync(proofA),
              manMLlm,
              await readFile(proofM, "utf8"),
              countStarts(client.events.slice(evOff)),
            ],
            [0, false, 1, "HANDLED", 1],
          );

          // 2) Scenario B: reopen bridge, start B, release old A2 while B streams -> B clean & A2 dropped.
          await client.sendCommand("/bridge on r7-off");
          const evReopen = client.events.length;
          await startAndSettle("R7_INIT_A2");
          await client.sendCommand("/bridge off");
          await client.sendCommand("/bridge on r7-off");

          const taskB = await start("R7_B_STREAM");
          await streamGate.waitEntered("R7-B entered");
          await releaseBg(client, relA2, doneA2, evReopen);
          streamGate.release();
          const resB = await waitResult(taskB.taskId, "R7-B wait", 8_000);
          assert.deepEqual([resB.status, resB.finalSummary, resB.turns, resB.toolCalls], ["completed", "B_OK", 1, 0]);
          await client.promptAndSettle("R7_SYNC_PROBE");
          assert.deepEqual(
            [oldALlm, existsSync(proofA), Boolean(probeReq && !hasBgDoneInMessages(probeReq, "R7_OLD_A2"))],
            [0, false, true],
          );

          // 3) Live running LLM is NOT aborted by /bridge off, and a bg Bash it starts afterward still drops.
          streamGate = createGate();
          const evLive = client.events.length;
          const liveSettled = armSettled(client);
          const taskC = await start("R7_LIVE_C");
          await streamGate.waitEntered("R7 live C entered");
          await closeWaitingTask(client, wait, taskC.taskId);
          streamGate.release();
          assert.equal((await withTimeout(liveSettled, "R7 live C settled")).aborted, false);
          await releaseBg(client, relC, doneC, evLive);
          await client.promptAndSettle("R7_SYNC_PROBE");
          assert.deepEqual(
            [
              hasAssistantText(client.events.slice(evLive), "LIVE_C_DONE"),
              oldALlm,
              existsSync(proofA),
              Boolean(probeReq && !hasBgDoneInMessages(probeReq, "R7_OLD_A_LATE_C")),
              hasWakeLeak(server),
              unexpected,
            ],
            [true, 0, false, true, false, []],
          );
        } finally {
          await Promise.all([relA1, relM, relA2, relC].map((f) => touch(f).catch(() => {})));
          streamGate.release();
        }
      },
    );
  });

  it("R7-B & R7-C: /bridge off invalidates slow input (both orders) and pre-claim sent wake", async () => {
    for (const mode of ["slow-input-before", "slow-input-after", "sent-before-start"] as const) {
      const refs = { entered: "", release: "", done: "" };
      const isSent = mode === "sent-before-start";
      await withRpcBridge(
        {
          bridgeName: `r7-${mode}`,
          extraExtensionFirst: mode !== "slow-input-after",
          extraExtension: (root) => {
            [refs.entered, refs.release, refs.done] = makePaths(
              root,
              `r7bc-${mode}`,
              ["entered.flag", "release.flag", "done.flag"] as const,
            );
            return makeHookGateExtension({
              hook: isSent ? "before_agent_start" : "input",
              entered: refs.entered,
              release: refs.release,
              done: refs.done,
              matchExpr: isSent
                ? 'ev?.message?.customType === "bg-task-done"'
                : 'typeof ev?.text === "string" && ev.text.includes("R7_SLOW_A")',
            });
          },
        },
        async ({ server, client, workDir, start, startAndSettle, wait, runSettled }) => {
          const [relBg, doneBg, proof] = makePaths(workDir, `r7bc-${mode}`, ["rel-bg", "done-bg", "proof"] as const);
          let initStep = 0;
          let oldLlm = 0;
          const unexpected: string[] = [];

          server.setHandler((req) => {
            const last = getLastUserText(req);
            if (isBgDone(last, "R7_SENT_BG") || last.includes("R7_SLOW_A")) {
              oldLlm += 1;
              return bashCall(`r7-leak-${mode}`, `printf OLD > ${JSON.stringify(proof)}`, {});
            }
            if (last.includes("R7_SENT_INIT")) {
              return ++initStep === 1 ? signalBash("r7-sent-bg", relBg, "R7_SENT_BG", doneBg) : reply("SENT_WAIT");
            }
            if (last.includes("R7_HUMAN_OK")) return reply("HUMAN_OK");
            if (last.includes("R7_NEXT_B")) return reply("NEXT_B_OK");
            unexpected.push(last);
            return reply("UNEXPECTED_R7BC");
          });

          try {
            const taskA = isSent ? await startAndSettle("R7_SENT_INIT") : await start("R7_SLOW_A");
            if (isSent) await touch(relBg);
            await waitForCondition(() => existsSync(refs.entered), 6_000);
            const reqsBeforeRelease = server.requests.length;
            assert.equal(oldLlm, 0);

            const staleSettled = mode === "slow-input-before" ? undefined : armSettled(client);
            await closeWaitingTask(client, wait, taskA.taskId);
            await touch(refs.release);
            await waitForCondition(() => existsSync(refs.done), 6_000);
            if (staleSettled) await withTimeout(staleSettled, `R7(${mode}) stale settled`);
            assert.equal(server.requests.length, reqsBeforeRelease, `R7(${mode}) must send 0 LLM requests`);

            const humanRes = await client.promptAndSettle("R7_HUMAN_OK");
            assert.ok(humanRes.events.some((ev) => ev.type === "agent_settled" && ev.aborted === false));
            await client.sendCommand(`/bridge on r7-${mode}`);
            const resB = await runSettled("R7_NEXT_B");
            assert.deepEqual(
              [oldLlm, existsSync(proof), resB.status, resB.finalSummary, hasWakeLeak(server), unexpected],
              [0, false, "completed", "NEXT_B_OK", false, []],
            );
          } finally {
            await Promise.all([relBg, refs.release].map((f) => touch(f).catch(() => {})));
          }
        },
      );
    }
  });
});

describe("Phase 6c: CLI and MCP integration", () => {
  const CLI_PATH = path.join(REPO_ROOT, "bridge", "cli.ts");
  const MCP_PATH = path.join(REPO_ROOT, "bridge", "mcp-server.ts");
  const taskRef = (t: BridgeStartResult, extra?: Record<string, unknown>) => ({
    taskId: t.taskId,
    target: t.bridgeId,
    ...extra,
  });
  const procOpts = (cwd: string, socketDir: string) => ({
    cwd,
    env: { ...process.env, TMPDIR: path.dirname(socketDir) },
    stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
  });

  function runCli(args: string[], cwd: string, socketDir: string, stdin?: string) {
    const child = spawn(CLI_PATH, args, procOpts(cwd, socketDir));
    const [out, err]: [Buffer[], Buffer[]] = [[], []];
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    const done = Promise.withResolvers<{ code: number | null; stdout: string; stderr: string; json: <T>() => T }>();
    child.once("error", done.reject);
    child.once("close", (code) => {
      const stdout = Buffer.concat(out).toString("utf8");
      const stderr = Buffer.concat(err).toString("utf8");
      done.resolve({ code, stdout, stderr, json: <T>() => JSON.parse(stdout) as T });
    });
    if (stdin !== undefined) child.stdin.write(stdin);
    child.stdin.end();
    return withTimeout(done.promise, `cli ${args.join(" ")}`, 15_000).catch((e) => {
      child.kill("SIGKILL");
      throw e;
    });
  }

  function spawnMcp(cwd: string, socketDir: string) {
    const child = spawn(MCP_PATH, [], procOpts(cwd, socketDir));
    const splitter = new JsonlLineSplitter();
    const unsolicited: Record<string, unknown>[] = [];
    const pending = new Map<string, PromiseWithResolvers<Record<string, unknown>>>();
    const exitP = new Promise<number | null>((resolve) => child.once("close", resolve));
    let seq = 100;
    let frameCount = 0;

    child.stdout.on("data", (chunk: Buffer) =>
      splitter.push(chunk, (line) => {
        const f = JSON.parse(line) as Record<string, unknown>;
        const hasBody = Object.hasOwn(f, "result") || Object.hasOwn(f, "error");
        assert.ok(f.jsonrpc === "2.0" && Object.hasOwn(f, "id") && hasBody, `invalid jsonrpc frame: ${line}`);
        frameCount += 1;
        const key = JSON.stringify(f.id ?? null);
        const w = pending.get(key);
        if (w) {
          pending.delete(key);
          w.resolve(f);
        } else {
          unsolicited.push(f);
        }
      }),
    );
    child.once("close", (code) => {
      for (const w of pending.values()) w.reject(new Error(`MCP exited (${code})`));
      pending.clear();
    });

    const send = (msg: string | Record<string, unknown>): void => {
      child.stdin.write(`${typeof msg === "string" ? msg : JSON.stringify(msg)}\n`);
    };
    const waitKey = (id: string | number | null, label: string, ms = 8_000) => {
      const key = JSON.stringify(id);
      const d = Promise.withResolvers<Record<string, unknown>>();
      pending.set(key, d);
      return withTimeout(d.promise, label, ms).finally(() => pending.delete(key));
    };
    const request = (id: string | number | null, method: string, params?: unknown, ms = 8_000) => {
      const p = waitKey(id, `mcp ${method}(${String(id)})`, ms);
      send({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
      return p;
    };
    const callTool = async (name: string, args?: Record<string, unknown>, ms = 8_000) => {
      const frame = await request(++seq, "tools/call", { name, ...(args ? { arguments: args } : {}) }, ms);
      const res = frame.result as { content?: Array<{ type: string; text: string }>; isError?: boolean } | undefined;
      const text = res?.content?.[0]?.text ?? "";
      return { isError: Boolean(res?.isError), text, data: <T = unknown>() => JSON.parse(text) as T };
    };
    const callOk = async <T>(name: string, args?: Record<string, unknown>, ms = 8_000): Promise<T> => {
      const res = await callTool(name, args, ms);
      assert.equal(res.isError, false, `${name} unexpected error: ${res.text}`);
      return res.data<T>();
    };
    const close = async (): Promise<number | null> => {
      if (!child.stdin.destroyed) child.stdin.end();
      const code = await raceTimeout(exitP, 3_000);
      if (code !== undefined) return code;
      child.kill("SIGKILL");
      return exitP;
    };
    return { frameCount: () => frameCount, unsolicited, send, waitKey, request, callTool, callOk, close };
  }

  function with6c(
    bridgeName: string,
    fn: (
      server: Awaited<ReturnType<typeof startMockOpenAiServer>>,
      workDir: string,
      cli: (args: string[], stdin?: string) => ReturnType<typeof runCli>,
      openMcp: () => ReturnType<typeof spawnMcp>,
      newGate: () => ReturnType<typeof createGate>,
      spawnClient: (extensions: string[]) => RpcPiClient,
    ) => Promise<void>,
  ): Promise<void> {
    return withRpcBridge({ bridgeName }, async ({ server, workDir, socketDir, spawnClient }) => {
      const mcps: ReturnType<typeof spawnMcp>[] = [];
      const gates: ReturnType<typeof createGate>[] = [];
      try {
        await fn(
          server,
          workDir,
          (args, stdin) => runCli(args, workDir, socketDir, stdin),
          () => {
            const m = spawnMcp(workDir, socketDir);
            mcps.push(m);
            return m;
          },
          () => {
            const g = createGate();
            gates.push(g);
            return g;
          },
          spawnClient,
        );
      } finally {
        for (const g of gates) g.release();
        await Promise.all(mcps.map((m) => m.close()));
      }
    });
  }

  it("A: MCP protocol, error tiers, id handling, and CLI basics", async () => {
    await with6c("p6c-a", async (server, workDir, cli, openMcp) => {
      const seenPrompts: string[] = [];
      server.setHandler((req) => {
        const last = getLastUserText(req);
        seenPrompts.push(last);
        if (last.includes("CLI_FAIL_400")) return http400("forced-400");
        if (last.includes("中文任务")) return reply("CN_OK");
        return reply(last.includes("TASK_FILE_RUN") ? "FILE_RUN_OK" : "OK");
      });

      const mcp = openMcp();
      const initCustom = await mcp.request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {} });
      assert.deepEqual(initCustom.result, {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "pi-bridge-mcp", version: "1.0.0" },
      });
      const initDef = (await mcp.request("init-def", "initialize", { _meta: { trace: 1 } })).result as {
        protocolVersion: string;
      };
      assert.equal(initDef.protocolVersion, "2025-03-26");

      mcp.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      mcp.send({ jsonrpc: "2.0", method: "notifications/custom" });
      const [p0, ps, pn] = await Promise.all([
        mcp.request(0, "ping"),
        mcp.request("ping-s", "ping"),
        mcp.request(null, "ping"),
      ]);
      assert.deepEqual(
        [p0.id, p0.result, ps.id, ps.result, pn.id, pn.result, mcp.unsolicited.length],
        [0, {}, "ping-s", {}, null, {}, 0],
      );

      type ToolDef = { name: string; inputSchema: Record<string, unknown> };
      const tools = ((await mcp.request(2, "tools/list")).result as { tools: ToolDef[] }).tools;
      assert.deepEqual(tools.map((t) => t.name), ["pi_list", "pi_start", "pi_wait", "pi_cancel"]);
      for (const t of tools) assert.equal(t.inputSchema.additionalProperties, false);
      assert.deepEqual([tools[1]!.inputSchema.required, tools[2]!.inputSchema.required], [["task"], ["taskId"]]);
      const waitProps = tools[2]!.inputSchema.properties as { timeoutSec: { minimum: number; maximum: number } };
      assert.deepEqual([waitProps.timeoutSec.minimum, waitProps.timeoutSec.maximum], [1, 300]);

      const parseErrP = mcp.waitKey(null, "parse error");
      mcp.send("{not-valid-json");
      assert.equal(((await parseErrP).error as { code: number }).code, -32700);
      const badReqP = mcp.waitKey(null, "invalid request");
      mcp.send({});
      assert.equal(((await badReqP).error as { code: number }).code, -32600);

      for (const [id, method, params, code] of [
        [20, "unknown/method", undefined, -32601],
        [21, "tools/call", { name: "pi_unknown", arguments: {} }, -32602],
        [22, "tools/call", { name: "pi_start", arguments: {} }, -32602],
        [23, "tools/call", { name: "pi_start", arguments: { task: "   " } }, -32602],
        [24, "tools/call", { name: "pi_list", arguments: { socketDir: "/tmp" } }, -32602],
        [25, "tools/call", { name: "pi_wait", arguments: { taskId: "t-1", timeoutSec: 0 } }, -32602],
        [26, "tools/call", { name: "pi_wait", arguments: { taskId: "t-1", timeoutSec: 301 } }, -32602],
        [27, "tools/call", { name: "pi_wait", arguments: { taskId: "t-1", timeoutSec: "5" } }, -32602],
        [28, "tools/call", { name: "pi_cancel", arguments: "bad" }, -32602],
        [29, "initialize", { protocolVersion: 123 }, -32602],
        [30, "initialize", { protocolVersion: "" }, -32602],
        [31, "initialize", null, -32602],
        [32, "tools/list", "bad", -32602],
        [33, "ping", 123, -32602],
      ] as Array<[number, string, unknown, number]>) {
        const res = await mcp.request(id, method, params);
        assert.equal((res.error as { code?: number } | undefined)?.code, code, `id=${id}`);
      }

      for (const [name, args, code] of [
        ["pi_wait", { taskId: "t-missing", target: "p6c-a" }, "NOT_FOUND"],
        ["pi_start", { task: "/plan status", target: "p6c-a" }, "UNSUPPORTED_COMMAND"],
        ["pi_start", { task: "hi", target: "no-such-bridge" }, "BRIDGE_NOT_FOUND"],
      ] as Array<[string, Record<string, unknown>, string]>) {
        const res = await mcp.callTool(name, args);
        assert.ok(res.isError && res.text.includes(code), `${name} expected ${code}, got ${res.text}`);
      }

      assert.equal((await mcp.callOk<BridgeInfo[]>("pi_list", { cwd: workDir }))[0]?.name, "p6c-a");
      assert.ok(mcp.frameCount() > 15);

      const cliList = await cli(["list", "--cwd", workDir]);
      assert.deepEqual([cliList.code, cliList.json<BridgeInfo[]>()[0]?.name], [0, "p6c-a"]);

      const richPrompt = '第一行：中文任务 "quoted"\n```ts\nconst x = 1;\n```\n第二行结束\n';
      const cliStart = await cli(["start", "--stdin"], richPrompt);
      const st = cliStart.json<BridgeStartResult>();
      const cliWait = await cli(["wait", st.taskId, "--target", st.bridgeId]);
      assert.deepEqual(
        [cliStart.code, st.status, cliWait.code, cliWait.json<BridgeTaskResult>().finalSummary],
        [0, "running", 0, "CN_OK"],
      );
      assert.ok(seenPrompts.includes(richPrompt), "multiline Chinese/Markdown prompt must be preserved verbatim");

      const taskFile = path.join(workDir, "task.md");
      await writeFile(taskFile, "TASK_FILE_RUN\n", "utf8");
      const runOk = await cli(["run", "--task-file", taskFile]);
      const runFail = await cli(["run", "--stdin"], "CLI_FAIL_400");
      assert.deepEqual([runOk.code, runOk.json<BridgeTaskResult>().finalSummary], [0, "FILE_RUN_OK"]);
      assert.deepEqual([runFail.code, runFail.json<BridgeTaskResult>().status], [1, "failed"]);

      for (const [args, stdin] of [
        [[], undefined], [["start", "--stdin", "--task-file", taskFile], "x"], [["start"], undefined],
        [["start", "--stdin"], "   \n"], [["wait"], undefined], [["wait", "t-1", "--timeout", "abc"], undefined],
        [["wait", "t-1", "--timeout", "-1"], undefined], [["cancel", "--target", "p6c-a"], undefined],
      ] as const) {
        const bad = await cli([...args], stdin);
        assert.ok(bad.code !== 0 && bad.stderr.trim().length > 0, `expected failure for ${args.join(" ")}`);
      }
    });
  });

  it("B: MCP concurrent pi_cancel unblocks hanging pi_wait on the same connection", async () => {
    await with6c("p6c-b", async (server, workDir, _cli, openMcp, newGate) => {
      const gate = newGate();
      server.setHandler(async (req) => {
        if (!getLastUserText(req).includes("P6C_CONC_LONG")) return reply("NEXT_OK");
        await gate.block(15_000);
        return reply("SHOULD_CANCEL");
      });
      const mcp = openMcp();
      const st = await mcp.callOk<BridgeStartResult>("pi_start", { task: "P6C_CONC_LONG" });
      await gate.waitEntered("P6C_CONC_LONG entered");
      const waitP = mcp.callOk<BridgeTaskResult>("pi_wait", taskRef(st, { timeoutSec: 30 }), 15_000);
      assert.equal(await raceTimeout(waitP, 200), undefined, "pi_wait must stay pending");

      assert.deepEqual((await mcp.request("ping-conc", "ping", undefined, 3_000)).result, {});
      assert.equal((await mcp.callOk<BridgeInfo[]>("pi_list", { cwd: workDir }, 3_000))[0]?.busy, true);

      const t0 = performance.now();
      const [cancelRes, waitRes] = await Promise.all([
        mcp.callOk<BridgeCancelResult>("pi_cancel", taskRef(st)),
        waitP,
      ]);
      assert.ok(performance.now() - t0 < 10_000, "cancel + wait must settle well under 30s");
      assert.ok(["cancelling", "cancelled"].includes(cancelRes.status) && waitRes.status === "cancelled");

      const next = await mcp.callOk<BridgeStartResult>("pi_start", { task: "P6C_CONC_NEXT" });
      const nextRes = await mcp.callOk<BridgeTaskResult>("pi_wait", taskRef(next, { timeoutSec: 10 }));
      assert.equal(nextRes.finalSummary, "NEXT_OK");
    });
  });

  it("C & D: MCP-to-CLI wait handoff and MCP restart cache recovery", async () => {
    await with6c("p6c-cd", async (server, _workDir, cli, openMcp, newGate) => {
      const gate = newGate();
      let execCount = 0;
      server.setHandler(async (req) => {
        if (!getLastUserText(req).includes("P6C_HANDOFF")) return reply("UNEXPECTED");
        execCount += 1;
        await gate.block(15_000);
        return reply("HANDOFF_FINAL");
      });
      const mcp1 = openMcp();
      const st = await mcp1.callOk<BridgeStartResult>("pi_start", { task: "P6C_HANDOFF" });
      await gate.waitEntered("P6C_HANDOFF entered");

      const mcpShort = await mcp1.callOk<{ status: string }>("pi_wait", taskRef(st, { timeoutSec: 1 }));
      const cliShort = await cli(["wait", st.taskId, "--target", st.bridgeId, "--timeout", "0.2"]);
      assert.deepEqual(
        [mcpShort.status, cliShort.code, cliShort.json<{ status: string }>().status],
        ["running", 0, "running"],
      );

      const cliWaitP = cli(["wait", st.taskId, "--target", st.bridgeId]);
      assert.equal(await raceTimeout(cliWaitP, 250), undefined, "CLI wait must stay blocked until completion");

      // Closing MCP while a long pi_wait is pending must exit promptly without cancelling the remote task.
      const pendingWait = mcp1.callTool("pi_wait", taskRef(st, { timeoutSec: 30 }), 15_000);
      assert.equal(await raceTimeout(pendingWait, 150), undefined, "MCP wait must stay pending before disconnect");
      const [, exitCode] = await Promise.all([
        assert.rejects(pendingWait, /MCP exited \(0\)/),
        mcp1.close(),
      ]);
      assert.equal(exitCode, 0);
      assert.equal(await raceTimeout(cliWaitP, 150), undefined, "MCP disconnect must not cancel remote task");

      gate.release();
      const cliDone = await cliWaitP;
      const res = cliDone.json<BridgeTaskResult>();
      assert.deepEqual(
        [cliDone.code, res.taskId, res.bridgeId, res.status, res.finalSummary, execCount],
        [0, st.taskId, st.bridgeId, "completed", "HANDOFF_FINAL", 1],
      );
      assert.ok(typeof res.durationMs === "number" && res.durationMs >= 0);
      assert.equal(typeof res.usage.totalTokens, "number");

      const mcp2 = openMcp();
      const mcpCached = await mcp2.callOk<BridgeTaskResult>("pi_wait", taskRef(st, { timeoutSec: 5 }));
      const cliCached = await cli(["wait", st.taskId, "--target", st.bridgeId]);
      assert.deepEqual(
        [mcpCached.finalSummary, cliCached.code, cliCached.json<BridgeTaskResult>().finalSummary, execCount],
        ["HANDOFF_FINAL", 0, "HANDOFF_FINAL", 1],
      );
    });
  });

  it("E: dual Pi bridges in the same cwd enforce target routing and isolate cancel", async () => {
    await with6c("win-1", async (server, workDir, cli, openMcp, newGate, spawnClient) => {
      await spawnClient([ENTRY_PATH]).sendCommand("/bridge on win-2");
      const [g1, g2, g3] = [newGate(), newGate(), newGate()];
      const routes = [
        ["WIN1_TASK", g1, "WIN1_DONE"],
        ["WIN2_TASK", g2, "WIN2_DONE"],
        ["WIN2_CLI_CANCEL", g3, "NO"],
      ] as const;
      server.setHandler(async (req) => {
        const match = routes.find(([key]) => getLastUserText(req).includes(key));
        if (!match) return reply("UNEXPECTED");
        await match[1].block(15_000);
        return reply(match[2]);
      });
      const mcp = openMcp();
      const listed = await mcp.callOk<BridgeInfo[]>("pi_list", { cwd: workDir });
      assert.deepEqual(listed.map((b) => b.name).sort(), ["win-1", "win-2"]);

      const ambigMcp = await mcp.callTool("pi_start", { task: "WIN1_TASK", cwd: workDir });
      const ambigCli = await cli(["start", "--stdin", "--cwd", workDir], "WIN1_TASK");
      assert.ok(ambigMcp.isError && ambigMcp.text.includes("AMBIGUOUS_TARGET"));
      assert.ok(ambigCli.code !== 0 && ambigCli.stderr.includes("AMBIGUOUS_TARGET"));

      const t1 = await mcp.callOk<BridgeStartResult>("pi_start", { task: "WIN1_TASK", target: "win-1" });
      const t2 = await mcp.callOk<BridgeStartResult>("pi_start", { task: "WIN2_TASK", target: "win-2" });
      await Promise.all([g1.waitEntered("WIN1 entered"), g2.waitEntered("WIN2 entered")]);

      await mcp.callOk<BridgeCancelResult>("pi_cancel", taskRef(t1));
      const w1 = await mcp.callOk<BridgeTaskResult>("pi_wait", taskRef(t1, { timeoutSec: 5 }));
      assert.equal(w1.status, "cancelled");

      g2.release();
      const wait2 = await cli(["wait", t2.taskId, "--target", t2.bridgeId]);
      assert.deepEqual([wait2.code, wait2.json<BridgeTaskResult>().finalSummary], [0, "WIN2_DONE"]);

      const t3 = (await cli(["start", "--stdin", "--target", "win-2"], "WIN2_CLI_CANCEL")).json<BridgeStartResult>();
      await g3.waitEntered("WIN2_CLI_CANCEL entered");
      const cliCancel = await cli(["cancel", t3.taskId, "--target", t3.bridgeId]);
      const cStatus = cliCancel.json<BridgeCancelResult>().status;
      assert.ok(cliCancel.code === 0 && ["cancelling", "cancelled"].includes(cStatus));
      const wait3 = await cli(["wait", t3.taskId, "--target", t3.bridgeId]);
      assert.deepEqual([wait3.code, wait3.json<BridgeTaskResult>().status], [1, "cancelled"]);
    });
  });
});
