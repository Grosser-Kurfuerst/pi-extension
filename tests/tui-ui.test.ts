import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  charDisplayWidth,
  estimateTextWidth,
  firstNonEmptyLine,
  formatClockTime,
  formatElapsed,
  formatTaskDuration,
  formatTimeoutCompact,
  sanitizeInlineText,
  truncateToWidth,
  wrapToWidth,
} from "../extensions/lib/tui-text.ts";
import { loadUiConfig } from "../extensions/lib/pi-config.ts";
import { createRuntimeState } from "../extensions/lib/runtime-state.ts";
import {
  BG_WIDGET_KEY,
  BG_WIDGET_INTERVAL_MS,
  MAX_BG_WIDGET_ROWS,
  SPINNER_FRAMES,
  formatBgWidgetLines,
  registerAsyncBash,
  type BgWidgetTask,
} from "../extensions/modules/async-bash.ts";
import extensionDefault, {
  DONE_WIDGET_KEY,
  classifySettlement,
  shouldEmitCompletionBell,
} from "../extensions/index.ts";
import { registerCompactTools } from "../extensions/modules/compact-tools.ts";

const PI_1_10_ROOT = path.join(
  os.homedir(),
  ".pi/agent/install/releases/1.10.0/node_modules/@earendil-works",
);
const hasPi110Host = existsSync(PI_1_10_ROOT);
const hostSkipReason: string | false = hasPi110Host
  ? false
  : `Pi 1.10.0 host modules not found at ${PI_1_10_ROOT}; skipping Pi 1.10.0 host compatibility tests.`;

let hostTheme: any = undefined;
let visibleWidth: (text: string) => number = () => {
  throw new Error("Pi 1.10.0 host modules are not available");
};
let CustomMessageComponent:
  | (new (
      message: any,
      renderer: any,
      markdownTheme?: any,
      outputPad?: number,
    ) => { render(width: number): string[]; dispose?(): void; setExpanded?(expanded: boolean): void })
  | undefined;
let ToolExecutionComponent: any;
let withBuiltInRenderers: (toolName: string, definition: any) => any = () => {
  throw new Error("Pi 1.10.0 host modules are not available");
};

if (hasPi110Host) {
  const piTuiHost: any = await import(`${PI_1_10_ROOT}/pi-tui/dist/index.js`);
  const themeModule: any = await import(
    `${PI_1_10_ROOT}/pi-coding-agent/dist/modes/interactive/theme/theme.js`
  );
  themeModule.initTheme("dark");
  hostTheme = themeModule.getThemeByName("dark");
  assert.ok(hostTheme, "Pi 1.10.0 dark theme must load");
  const customMessageModule: any = await import(
    `${PI_1_10_ROOT}/pi-coding-agent/dist/modes/interactive/components/custom-message.js`
  );
  const toolExecutionModule: any = await import(
    `${PI_1_10_ROOT}/pi-coding-agent/dist/modes/interactive/components/tool-execution.js`
  );
  const builtinRenderersModule: any = await import(
    `${PI_1_10_ROOT}/pi-coding-agent/dist/core/tools/renderers/index.js`
  );
  visibleWidth = piTuiHost.visibleWidth as (text: string) => number;
  CustomMessageComponent = customMessageModule.CustomMessageComponent;
  ToolExecutionComponent = toolExecutionModule.ToolExecutionComponent;
  withBuiltInRenderers = builtinRenderersModule.withBuiltInRenderers as (
    toolName: string,
    definition: any,
  ) => any;
} else {
  console.warn(hostSkipReason);
}

const themeStubAnsi: Record<string, string> = {
  success: "\x1b[32m",
  error: "\x1b[31m",
  accent: "\x1b[36m",
  muted: "\x1b[90m",
  borderMuted: "\x1b[2m",
  toolOutput: "\x1b[37m",
  toolDiffAdded: "\x1b[32m",
  toolDiffRemoved: "\x1b[31m",
};
const themeStub: any = {
  fg(tone: string, text: string): string {
    return `${themeStubAnsi[tone] ?? "\x1b[37m"}${text}\x1b[39m`;
  },
  getFgAnsi(tone: string): string {
    return themeStubAnsi[tone] ?? "\x1b[37m";
  },
};

function plainTerminalWidth(text: string): number {
  return estimateTextWidth(stripVTControlCharacters(text));
}

function makeTask(overrides: Partial<BgWidgetTask> & { id: string }): BgWidgetTask {
  return {
    command: "npm run eval",
    status: "running",
    branchEpoch: 1,
    startedAt: 1_000_000,
    timeoutSeconds: 15 * 3600,
    ...overrides,
  };
}

function createFakeManager() {
  let tasks: BgWidgetTask[] = [];
  return {
    setTasks(next: BgWidgetTask[]): void {
      tasks = next;
    },
    listTasks(): any[] {
      return tasks.map((task) => ({
        ...task,
        cwd: process.cwd(),
        pid: 1,
        backgrounded: true,
        signalCode: null,
      }));
    },
    async shutdown(): Promise<void> {},
  };
}

interface FakeWidgetHost {
  ui: any;
  mounted: Map<string, any>;
  widgetCalls: Array<{ key: string; content: unknown; options: any }>;
  statusCalls: Array<{ key: string; text: string | undefined }>;
  factoryCalls: any[];
  renderRequests: () => number;
  tui: { requestRender: () => void };
}

function createFakeWidgetHost(): FakeWidgetHost {
  const mounted = new Map<string, any>();
  const widgetCalls: Array<{ key: string; content: unknown; options: any }> = [];
  const statusCalls: Array<{ key: string; text: string | undefined }> = [];
  const factoryCalls: any[] = [];
  let renderRequests = 0;
  const tui = {
    requestRender(): void {
      renderRequests += 1;
    },
  };
  const ui = {
    setStatus(key: string, text: string | undefined): void {
      statusCalls.push({ key, text });
    },
    setWidget(key: string, content: any, options?: any): void {
      widgetCalls.push({ key, content, options });
      const existing = mounted.get(key);
      if (existing?.dispose) existing.dispose();
      if (content === undefined) {
        mounted.delete(key);
        return;
      }
      if (typeof content === "function") {
        factoryCalls.push(content);
        mounted.set(key, content(tui, themeStub));
        return;
      }
      mounted.set(key, content);
    },
    notify(): void {},
  };
  return {
    ui,
    mounted,
    widgetCalls,
    statusCalls,
    factoryCalls,
    renderRequests: () => renderRequests,
    tui,
  };
}

function makeCtx(ui: any, mode: "tui" | "rpc" = "tui"): any {
  return {
    mode,
    hasUI: true,
    ui,
    cwd: process.cwd(),
    sessionManager: { getBranch: () => [] },
    isIdle: () => true,
    hasPendingMessages: () => false,
  };
}

function createFakePi() {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const messageRenderers = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const sentMessages: Array<{ msg: any; opts: any }> = [];
  const appendedEntries: Array<{ type: string; data: unknown }> = [];
  const toolRenderers: any[] = [];
  const pi = {
    registerTool(def: any): void {
      tools.set(def.name, def);
    },
    registerCommand(name: string, def: any): void {
      commands.set(name, def);
    },
    registerMessageRenderer(type: string, renderer: any): void {
      messageRenderers.set(type, renderer);
    },
    registerToolRenderer(resolver: any): void {
      toolRenderers.push(resolver);
    },
    on(event: string, handler: (...args: any[]) => any): void {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    appendEntry(type: string, data: unknown): void {
      appendedEntries.push({ type, data });
    },
    sendMessage(msg: any, opts?: any): void {
      sentMessages.push({ msg, opts });
    },
  };
  return {
    pi: pi as unknown as ExtensionAPI,
    tools,
    commands,
    messageRenderers,
    handlers,
    sentMessages,
    appendedEntries,
    toolRenderers,
  };
}

async function withAgentConfig(
  settings: unknown,
  fn: (agentDir: string) => Promise<void>,
): Promise<void> {
  const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-ui-config-"));
  const hadPrevious = Object.prototype.hasOwnProperty.call(process.env, "PI_CODING_AGENT_DIR");
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    if (settings !== undefined) {
      const text = typeof settings === "string" ? settings : JSON.stringify(settings);
      await writeFile(path.join(agentDir, "settings.json"), text, "utf8");
    }
    await fn(agentDir);
  } finally {
    if (hadPrevious && previous !== undefined) {
      process.env.PI_CODING_AGENT_DIR = previous;
    } else {
      delete process.env.PI_CODING_AGENT_DIR;
    }
    await rm(agentDir, { recursive: true, force: true });
  }
}

async function loadExtension(settings: unknown) {
  const captured = createFakePi();
  await withAgentConfig(settings, async () => {
    await extensionDefault(captured.pi);
  });
  return captured;
}

async function captureStdoutWrites(
  isTTY: boolean | undefined,
  fn: () => void | Promise<void>,
): Promise<Buffer[]> {
  const writes: Buffer[] = [];
  const originalWrite = process.stdout.write;
  const isTTYDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  (process.stdout as any).write = (chunk: any, encoding?: any, cb?: any): boolean => {
    const enc: BufferEncoding =
      typeof encoding === "string" && Buffer.isEncoding(encoding) ? encoding : "utf8";
    writes.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), enc));
    if (typeof encoding === "function") encoding();
    else if (typeof cb === "function") cb();
    return true;
  };
  if (isTTY !== undefined) {
    Object.defineProperty(process.stdout, "isTTY", {
      value: isTTY,
      configurable: true,
      writable: true,
    });
  }
  try {
    await fn();
  } finally {
    (process.stdout as any).write = originalWrite;
    if (isTTYDescriptor) {
      Object.defineProperty(process.stdout, "isTTY", isTTYDescriptor);
    } else {
      delete (process.stdout as any).isTTY;
    }
  }
  return writes;
}

function makeGoalCtx(
  ui: any,
  overrides?: Partial<{
    mode: "tui" | "rpc";
    isIdle: boolean;
    hasPendingMessages: boolean;
  }>,
): any {
  return {
    ...makeCtx(ui, overrides?.mode ?? "tui"),
    model: { provider: "mock", id: "mock-model" },
    isIdle: () => overrides?.isIdle ?? true,
    hasPendingMessages: () => overrides?.hasPendingMessages ?? false,
  };
}

async function invokeAgentSettled(
  captured: ReturnType<typeof createFakePi>,
  event: { aborted: boolean },
  ctx: any,
): Promise<void> {
  for (const handler of captured.handlers.get("agent_settled") ?? []) {
    await handler(event, ctx);
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for condition");
}

function createCompactResolver() {
  let resolver: any;
  const pi = {
    registerToolRenderer(nextResolver: any): void {
      resolver = nextResolver;
    },
  };
  registerCompactTools(pi as unknown as ExtensionAPI, { enabled: true });
  assert.ok(resolver, "compact tool renderer must register");
  return resolver;
}

function customToolDefinition(name: string): any {
  return {
    name,
    label: name,
    description: `${name} test tool`,
    parameters: { type: "object", properties: {} },
  };
}

function resolveToolRenderers(
  resolver: any,
  toolName: string,
  definition?: any,
): any {
  const base = withBuiltInRenderers(toolName, definition);
  return resolver(toolName, () => base);
}

const rendererUi = { requestRender(): void {} };
function createToolComponent(
  toolName: string,
  args: any,
  renderers: any,
  cwd = process.cwd(),
): any {
  return new ToolExecutionComponent(
    toolName,
    `call-${toolName}`,
    args,
    { showImages: false, imageWidthCells: 80, outputPad: 1 },
    renderers,
    rendererUi,
    cwd,
  );
}

function textResult(
  text: string,
  extras: Record<string, unknown> = {},
  details?: unknown,
): any {
  return { content: [{ type: "text", text }], details, ...extras };
}

function contentLines(component: any, width: number): string[] {
  const lines = component.render(width) as string[];
  return lines[0] === "" ? lines.slice(1) : lines;
}

function makeMessage(details: unknown, content = "[bg-task-done] Task detail content"): any {
  return {
    role: "custom",
    customType: "bg-task-done",
    content,
    display: true,
    details,
    timestamp: 1,
  };
}

function makeRenderOptions(expanded = false): any {
  return {
    expanded,
    outputPad: 1,
    keyText: () => "ctrl+o",
    keyHint: (_key: string, description: string) => description,
  };
}

describe("tui-text shared terminal text helpers", () => {
  it("sanitizes ANSI and control characters into single-line text", () => {
    assert.equal(
      sanitizeInlineText(" \x1b[31mHello\x1b[0m\r\n\tWorld\x07 \x00 "),
      "Hello World",
    );
    assert.equal(sanitizeInlineText("\x1b[1mA\x1b[0m\r\n\r\nB"), "A B");
  });

  it("uses conservative display widths and keeps truncation within bounds", () => {
    for (const ch of Array.from("⠋✓✗…·•│")) {
      assert.equal(charDisplayWidth(ch), 1, ch);
    }
    assert.equal(charDisplayWidth("A"), 1);
    assert.equal(charDisplayWidth("中"), 2);
    assert.equal(charDisplayWidth("🚀"), 2);
    assert.equal(estimateTextWidth("abc 中文🚀✓✗…"), 13);

    const raw = "中文abc😀";
    assert.equal(truncateToWidth(raw, 0), "");
    assert.equal(truncateToWidth(raw, 4), "中…");
    assert.equal(truncateToWidth(raw, 1), "…");
    assert.equal(truncateToWidth(raw, 9), raw);
    assert.equal(truncateToWidth("abcdef", 0), "");
    assert.equal(truncateToWidth("abcdef", 1), "…");
    assert.equal(truncateToWidth("abcdef", 4), "abc…");
    assert.equal(truncateToWidth("abcdef", 6), "abcdef");
    assert.equal(truncateToWidth("中文测试", 2), "…");
    assert.equal(truncateToWidth("中文测试", 3), "中…");
    assert.equal(truncateToWidth("中文测试", 5), "中文…");
    assert.equal(truncateToWidth("a🚀bc", 4), "a🚀…");
    assert.equal(truncateToWidth("🚀🚀", 3), "🚀…");
    for (let width = 1; width <= 10; width += 1) {
      assert.ok(plainTerminalWidth(truncateToWidth(raw, width)) <= width, `width=${width}`);
    }
  });

  it("wraps multi-line text while preserving lines and staying within width", () => {
    const raw = "line1\n\tindent中文😀end\n\nlast";
    assert.deepEqual(wrapToWidth(raw, 80), ["line1", "  indent中文😀end", "", "last"]);
    assert.deepEqual(wrapToWidth("abcdef", 4), ["abcd", "ef"]);
    assert.deepEqual(wrapToWidth("abc", 1), ["a", "b", "c"]);
    assert.deepEqual(wrapToWidth("中文abc😀", 4), ["中文", "abc", "😀"]);
    assert.deepEqual(wrapToWidth("a中🚀", 1), ["a", "…", "…"]);
    assert.deepEqual(wrapToWidth("中文", 1), ["…", "…"]);
    assert.deepEqual(wrapToWidth("🚀", 1), ["…"]);
    for (const width of [1, 2, 3, 4, 6, 10]) {
      const lines = wrapToWidth(raw, width);
      for (const line of lines) {
        assert.ok(plainTerminalWidth(line) <= width, `width=${width} line=${JSON.stringify(line)}`);
        assert.ok(!line.includes("\x1b"));
      }
    }
  });

  it("formats elapsed time, compact timeout, and first non-empty line", () => {
    assert.equal(formatElapsed(-5000), "00:00");
    assert.equal(formatElapsed(59_999), "00:59");
    assert.equal(formatElapsed(60_000), "01:00");
    assert.equal(formatElapsed(3_600_000), "01:00:00");
    assert.equal(formatElapsed(3_661_000), "01:01:01");
    assert.equal(formatElapsed(54_000_000), "15:00:00");

    assert.equal(formatTimeoutCompact(15 * 3600), "15h");
    assert.equal(formatTimeoutCompact(3600), "1h");
    assert.equal(formatTimeoutCompact(600), "10m");
    assert.equal(formatTimeoutCompact(5400), "1h30m");
    assert.equal(formatTimeoutCompact(90), "90s");
    assert.equal(formatTimeoutCompact(0), "0s");

    assert.equal(firstNonEmptyLine("\n  \r\n\x1b[31m First\tline \x1b[0m\r\nSecond"), "First line");
    assert.equal(firstNonEmptyLine(" \n\t\r\n\x00"), undefined);
  });
});

describe("background task TUI widget formatting and lifecycle", () => {
  it("formats running tasks sorted by start time with limit, branch tag, and width safety", () => {
    const now = 1_000_000 + 2 * 3600 * 1000 + 14 * 60 * 1000 + 35 * 1000;
    const tasks: BgWidgetTask[] = [
      makeTask({
        id: "bg-2-b",
        startedAt: 1_000_000 + 5000,
        timeoutSeconds: 15 * 3600,
        command: "npm run eval -- --中文 --emoji 🚀\x1b[31m red\x1b[0m",
      }),
      makeTask({
        id: "bg-1-a",
        startedAt: 1_000_000,
        timeoutSeconds: 15 * 3600,
        command: "npm run test",
      }),
      makeTask({
        id: "bg-3-c",
        startedAt: 1_000_000 + 10_000,
        branchEpoch: 0,
        timeoutSeconds: 10 * 60,
        command: "echo other-branch",
      }),
      makeTask({
        id: "bg-4-d",
        startedAt: 1_000_000 + 15_000,
        status: "completed",
        command: "echo finished",
      }),
      makeTask({
        id: "bg-5-e",
        startedAt: 1_000_000 + 20_000,
        timeoutSeconds: 90,
        command: "npm run extra",
      }),
    ];

    const plainLines = formatBgWidgetLines(tasks, 1, now, 0, 120);
    assert.equal(plainLines.length, MAX_BG_WIDGET_ROWS + 1);
    assert.ok(plainLines[0]!.startsWith(`${SPINNER_FRAMES[0]} bg-1-a · 02:14:35 / 15h · npm run test`));
    assert.ok(plainLines[1]!.includes("bg-2-b"));
    assert.ok(!plainLines.some((line) => line.includes("bg-4-d")));
    assert.ok(stripVTControlCharacters(plainLines[2]!).includes("[other branch]"));
    assert.ok(plainLines.at(-1)!.includes("另有 1 个后台任务（/tasks 查看）"));

    const coloredLines = formatBgWidgetLines(tasks, 1, now, 0, 120, (color, text) =>
      themeStub.fg(color, text),
    );
    assert.ok(coloredLines[0]!.includes(themeStub.getFgAnsi("accent")));
    assert.ok(stripVTControlCharacters(coloredLines[2]!).includes("[other branch]"));

    for (const width of [1, 5, 10, 20, 30, 80, 120]) {
      const lines = formatBgWidgetLines(tasks, 1, now, 0, width);
      assert.equal(lines.length, 4, `width=${width}`);
      for (const line of lines) {
        assert.ok(plainTerminalWidth(line) <= width, `width=${width} line=${JSON.stringify(line)}`);
        assert.ok(!line.includes("\x1b"), "plain output must not contain ANSI");
      }
      const painted = formatBgWidgetLines(tasks, 1, now, 1, width, (color, text) =>
        themeStub.fg(color, text),
      );
      for (const line of painted) {
        assert.ok(
          plainTerminalWidth(line) <= width,
          `colored width=${width} line=${JSON.stringify(line)}`,
        );
      }
    }
  });

  it("mounts once across distinct ctx objects sharing one ui and disposes when running reaches zero", async () => {
    const host = createFakeWidgetHost();
    const state = createRuntimeState();
    state.branchEpoch = 1;
    const manager = createFakeManager();
    const captured = createFakePi();
    const asyncBash = registerAsyncBash(captured.pi, state, { manager: manager as any });

    asyncBash.refreshStatus(makeCtx(host.ui));
    assert.equal(host.widgetCalls.length, 0);
    assert.deepEqual(host.statusCalls.at(-1), { key: BG_WIDGET_KEY, text: undefined });

    manager.setTasks([makeTask({ id: "bg-1" })]);
    const ctx1 = makeCtx(host.ui);
    const ctx2 = makeCtx(host.ui);
    const ctx3 = makeCtx(host.ui);
    const ctx4 = makeCtx(host.ui);
    const ctx5 = makeCtx(host.ui);
    assert.notEqual(ctx1, ctx2);
    assert.equal(ctx1.ui, ctx2.ui);

    asyncBash.refreshStatus(ctx1);
    assert.equal(host.widgetCalls.length, 1);
    assert.equal(host.widgetCalls[0]!.options?.placement, "aboveEditor");
    assert.equal(host.factoryCalls.length, 1);
    assert.ok(host.mounted.has(BG_WIDGET_KEY));

    const component = host.mounted.get(BG_WIDGET_KEY);
    const ticksBefore = host.renderRequests();
    manager.setTasks([makeTask({ id: "bg-1" }), makeTask({ id: "bg-2" })]);
    asyncBash.refreshStatus(ctx2);
    assert.equal(host.widgetCalls.length, 1, "must not remount for same ui");
    assert.equal(host.factoryCalls.length, 1);
    assert.ok(host.renderRequests() > ticksBefore, "refreshStatus must request render");

    manager.setTasks([makeTask({ id: "bg-1" })]);
    asyncBash.refreshStatus(ctx3);
    assert.equal(host.widgetCalls.length, 1);

    await new Promise((resolve) => setTimeout(resolve, BG_WIDGET_INTERVAL_MS + 120));
    assert.ok(host.renderRequests() > ticksBefore, "widget timer must drive animation");
    assert.equal(host.mounted.get(BG_WIDGET_KEY), component);

    manager.setTasks([]);
    asyncBash.refreshStatus(ctx4);
    asyncBash.refreshStatus(ctx5);
    assert.equal(host.mounted.has(BG_WIDGET_KEY), false);
    assert.equal(host.widgetCalls.at(-1)?.content, undefined);

    const renderRequestsAfterDispose = host.renderRequests();
    await new Promise((resolve) => setTimeout(resolve, BG_WIDGET_INTERVAL_MS + 120));
    assert.equal(
      host.renderRequests(),
      renderRequestsAfterDispose,
      "disposed widget timer must stop",
    );
  });

  it("marks tasks from other branches after session_tree without interrupting animation", async () => {
    const host = createFakeWidgetHost();
    const state = createRuntimeState();
    state.branchEpoch = 1;
    const manager = createFakeManager();
    manager.setTasks([makeTask({ id: "bg-1", branchEpoch: 1, command: "npm run eval" })]);
    const captured = createFakePi();
    const asyncBash = registerAsyncBash(captured.pi, state, { manager: manager as any });
    asyncBash.refreshStatus(makeCtx(host.ui));
    const component = host.mounted.get(BG_WIDGET_KEY);
    const initialLines = component.render(100) as string[];
    assert.ok(!stripVTControlCharacters(initialLines[0]!).includes("[other branch]"));
    assert.ok(stripVTControlCharacters(initialLines[0]!).startsWith(SPINNER_FRAMES[0]));

    state.branchEpoch += 1;
    asyncBash.refreshStatus(makeCtx(host.ui));
    assert.equal(host.widgetCalls.length, 1);
    assert.equal(host.factoryCalls.length, 1);
    assert.equal(host.mounted.get(BG_WIDGET_KEY), component);
    const switchedLines = (component.render(100) as string[]).map((line) =>
      stripVTControlCharacters(line),
    );
    assert.ok(switchedLines[0]!.includes("[other branch]"));

    await new Promise((resolve) => setTimeout(resolve, BG_WIDGET_INTERVAL_MS + 120));
    const animatedLine = stripVTControlCharacters((component.render(100) as string[])[0]!);
    assert.ok(
      SPINNER_FRAMES.some((frame, index) => index > 0 && animatedLine.startsWith(frame)),
      `spinner must keep animating, got ${animatedLine}`,
    );
  });

  it("uses only setStatus in RPC mode and never invokes a widget factory", () => {
    const host = createFakeWidgetHost();
    const state = createRuntimeState();
    state.branchEpoch = 1;
    const manager = createFakeManager();
    const captured = createFakePi();
    const asyncBash = registerAsyncBash(captured.pi, state, { manager: manager as any });

    manager.setTasks([makeTask({ id: "bg-1" }), makeTask({ id: "bg-2" })]);
    const rpcCtx = makeCtx(host.ui, "rpc");
    asyncBash.refreshStatus(rpcCtx);
    assert.equal(host.widgetCalls.length, 0);
    assert.equal(host.factoryCalls.length, 0);
    assert.deepEqual(host.statusCalls.at(-1), { key: BG_WIDGET_KEY, text: "bg:2" });

    manager.setTasks([]);
    asyncBash.refreshStatus(rpcCtx);
    assert.equal(host.widgetCalls.length, 0);
    assert.deepEqual(host.statusCalls.at(-1), { key: BG_WIDGET_KEY, text: undefined });
  });

  it("does not remount while shutting down even when running tasks still exist", () => {
    const host = createFakeWidgetHost();
    const state = createRuntimeState();
    state.branchEpoch = 1;
    const manager = createFakeManager();
    manager.setTasks([makeTask({ id: "bg-1" }), makeTask({ id: "bg-2" })]);
    const captured = createFakePi();
    const asyncBash = registerAsyncBash(captured.pi, state, { manager: manager as any });
    asyncBash.refreshStatus(makeCtx(host.ui));
    const component = host.mounted.get(BG_WIDGET_KEY);
    component.dispose();
    host.mounted.delete(BG_WIDGET_KEY);
    const callsAfterEarlyDispose = host.widgetCalls.length;

    state.shuttingDown = true;
    asyncBash.refreshStatus(makeCtx(host.ui));

    assert.equal(host.widgetCalls.length, callsAfterEarlyDispose);
    assert.equal(host.factoryCalls.length, 1);
    assert.equal(host.mounted.has(BG_WIDGET_KEY), false);
  });

  it("does not remount or leave timers when disposed by reload before session_shutdown triggers onTaskUpdated", async () => {
    const host = createFakeWidgetHost();
    const captured = await loadExtension(undefined);
    const sessionStart = captured.handlers.get("session_start")?.[0];
    const sessionShutdown = captured.handlers.get("session_shutdown")?.[0];
    assert.ok(sessionStart && sessionShutdown);
    const ctx = makeCtx(host.ui);
    await sessionStart({}, ctx);

    const bashTool = captured.tools.get("bash");
    assert.ok(bashTool);
    for (const callId of ["call-bg-1", "call-bg-2"]) {
      const backgrounded = await bashTool.execute(
        callId,
        { command: "sleep 30", background: true },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(backgrounded.details?.backgrounded, true);
    }
    assert.equal(host.widgetCalls.filter((c) => c.key === BG_WIDGET_KEY).length, 1);
    assert.equal(host.factoryCalls.length, 2, "pi-kit-done slot + bg-tasks widget mounted once each");
    assert.ok(host.mounted.has(BG_WIDGET_KEY));

    // Simulate /reload's resetExtensionUI() -> clearExtensionWidgets() early dispose of all widgets.
    for (const mounted of host.mounted.values()) {
      mounted.dispose?.();
    }
    host.mounted.clear();
    const callsAfterEarlyDispose = host.widgetCalls.length;
    const rendersAfterEarlyDispose = host.renderRequests();

    await sessionShutdown({}, ctx);

    await new Promise((resolve) => setTimeout(resolve, BG_WIDGET_INTERVAL_MS + 150));
    assert.equal(
      host.widgetCalls.length,
      callsAfterEarlyDispose,
      "shutdown must not mount or clear the widget again after host early dispose",
    );
    assert.equal(
      host.factoryCalls.length,
      2,
      "onTaskUpdated during shutdown must not remount the widget",
    );
    assert.equal(
      host.renderRequests(),
      rendersAfterEarlyDispose,
      "disposed widget timer must not keep rendering during/after shutdown",
    );
  });
});

describe("bg-task-done collapsed message renderer", () => {
  function captureRenderer() {
    const captured = createFakePi();
    const state = createRuntimeState();
    const manager = createFakeManager();
    registerAsyncBash(captured.pi, state, { manager: manager as any });
    const renderer = captured.messageRenderers.get("bg-task-done");
    assert.ok(renderer, "bg-task-done renderer must be registered");
    return renderer;
  }

  it("renders success as one green line and failure/timed_out as one red line with previews", () => {
    const renderer = captureRenderer();
    const successDetails = {
      taskId: "bg-1-a3f892",
      command: "npm run test",
      status: "completed",
      exitCode: 0,
      durationMs: 2 * 60 * 1000 + 14 * 1000,
    };
    const success = renderer(
      makeMessage(successDetails, "[bg-task-done] CONTENT_SHOULD_NOT_BE_SCANNED"),
      makeRenderOptions(false),
      themeStub,
    );
    assert.ok(success);
    const successLines = success.render(80) as string[];
    assert.equal(successLines.length, 1);
    const successPlain = stripVTControlCharacters(successLines[0]!);
    assert.equal(
      successPlain,
      "✓ bg-1-a3f892 · exit 0 · 02:14 · npm run test",
    );
    assert.equal(successLines[0]!.includes(themeStub.getFgAnsi("success")), true);

    const timedOut = renderer(
      makeMessage(
        {
          taskId: "bg-2-timeout",
          command: "npm run eval",
          status: "timed_out",
          exitCode: 0,
          durationMs: 54_000_000,
          fileError: "disk full",
        },
        "[bg-task-done] CONTENT_SHOULD_NOT_BE_SCANNED",
      ),
      makeRenderOptions(false),
      themeStub,
    );
    assert.ok(timedOut);
    const timeoutLine = timedOut.render(120)[0]!;
    const timeoutPlain = stripVTControlCharacters(timeoutLine);
    assert.equal(
      timeoutPlain,
      "✗ bg-2-timeout · timed_out · 15:00:00 · npm run eval · log error: disk full",
    );
    assert.ok(!timeoutPlain.includes("exit 0"));
    assert.ok(!timeoutPlain.includes("CONTENT_SHOULD_NOT_BE_SCANNED"));
    assert.ok(timeoutLine.includes(themeStub.getFgAnsi("error")));

    const failed = renderer(
      makeMessage({
        taskId: "bg-3-fail",
        command: "bash broken",
        status: "failed",
        exitCode: 2,
        durationMs: 1200,
      }),
      makeRenderOptions(false),
      themeStub,
    );
    assert.ok(failed);
    assert.equal(
      stripVTControlCharacters(failed.render(120)[0]!),
      "✗ bg-3-fail · exit 2 · 00:01 · bash broken",
    );

    const cancelled = renderer(
      makeMessage({
        taskId: "bg-4-cancel",
        command: "sleep 30",
        status: "cancelled",
        exitCode: null,
        durationMs: 500,
      }),
      makeRenderOptions(false),
      themeStub,
    );
    assert.ok(cancelled);
    assert.equal(
      stripVTControlCharacters(cancelled.render(120)[0]!),
      "✗ bg-4-cancel · cancelled · 00:00 · sleep 30",
    );
  });

  it("falls back to native rendering when expanded or details are missing", () => {
    const renderer = captureRenderer();
    const valid = makeMessage({
      taskId: "bg-1",
      command: "npm test",
      status: "completed",
      exitCode: 0,
      durationMs: 1000,
    });
    assert.equal(renderer(valid, makeRenderOptions(true), themeStub), undefined);
    for (const details of [
      undefined,
      null,
      "details",
      [],
      { status: "completed" },
      { taskId: "bg-1" },
      { taskId: 123, status: "completed" },
    ]) {
      assert.equal(
        renderer(makeMessage(details), makeRenderOptions(false), themeStub),
        undefined,
        JSON.stringify(details),
      );
    }
  });

  it("keeps custom collapsed lines within width and works inside real Pi 1.10.0 CustomMessageComponent", { skip: hostSkipReason }, () => {
    const renderer = captureRenderer();
    const details = {
      taskId: "bg-1-a3f892",
      command: "npm run eval -- --中文参数 🚀✨ --very-long-argument-value",
      status: "completed",
      exitCode: 0,
      durationMs: 65_000,
    };
    const collapsed = renderer(makeMessage(details), makeRenderOptions(false), hostTheme);
    assert.ok(collapsed);
    for (const width of [1, 5, 10, 20, 30, 80, 120]) {
      const lines = collapsed.render(width) as string[];
      assert.equal(lines.length, 1, `width=${width}`);
      assert.ok(
        visibleWidth(lines[0]!) <= width,
        `width=${width} line=${JSON.stringify(lines[0])}`,
      );
    }

    const message = makeMessage(details, "[bg-task-done] native fallback content");
    assert.ok(CustomMessageComponent);
    const component = new CustomMessageComponent(
      message,
      renderer,
      undefined,
      1,
    );
    const rendered = component.render(80).map((line) => stripVTControlCharacters(line));
    assert.ok(rendered.some((line) => line.includes("✓ bg-1-a3f892")));
    assert.ok(!rendered.some((line) => line.includes("[bg-task-done]")));

    component.setExpanded?.(true);
    const expanded = component.render(120).map((line) => stripVTControlCharacters(line));
    assert.ok(expanded.some((line) => line.includes("native fallback content")));
  });
});

describe("Pi global UI config and completion bell", () => {
  const SECRET = "sk-ui-config-secret-42";
  const invalidConfigCases: Array<{ name: string; settings: unknown; error: RegExp }> = [
    {
      name: "malformed JSON",
      settings: `{ "piKit": { "ui": { "bell": "${SECRET}" }`,
      error: /Invalid JSON in Pi config file settings\.json/,
    },
    {
      name: "non-object root",
      settings: `[ "${SECRET}" ]`,
      error: /Pi config file settings\.json must contain a JSON object/,
    },
    {
      name: "non-object piKit",
      settings: { piKit: [SECRET] },
      error: /settings\.json: 'piKit' must be an object/,
    },
    {
      name: "non-object piKit.ui",
      settings: { piKit: { ui: [SECRET] } },
      error: /settings\.json: 'piKit\.ui' must be an object/,
    },
    {
      name: "non-boolean compactTools",
      settings: { piKit: { ui: { compactTools: SECRET } } },
      error: /piKit\.ui\.compactTools.*expected a boolean/,
    },
    {
      name: "non-boolean bell",
      settings: { piKit: { ui: { bell: SECRET } } },
      error: /piKit\.ui\.bell.*expected a boolean/,
    },
  ];

  it("loadUiConfig defaults both flags to true and reads explicit booleans", async () => {
    const cases: Array<{ name: string; settings: unknown; expected: { compactTools: boolean; bell: boolean } }> = [
      { name: "missing settings file", settings: undefined, expected: { compactTools: true, bell: true } },
      { name: "empty settings object", settings: {}, expected: { compactTools: true, bell: true } },
      { name: "no piKit", settings: { other: { value: 1 } }, expected: { compactTools: true, bell: true } },
      { name: "no piKit.ui", settings: { piKit: { webSearch: { provider: "exa" } } }, expected: { compactTools: true, bell: true } },
      { name: "empty piKit.ui", settings: { piKit: { ui: {} } }, expected: { compactTools: true, bell: true } },
      {
        name: "compactTools false bell true",
        settings: { piKit: { ui: { compactTools: false, bell: true } } },
        expected: { compactTools: false, bell: true },
      },
      {
        name: "bell false keeps compactTools true",
        settings: { piKit: { ui: { bell: false } } },
        expected: { compactTools: true, bell: false },
      },
      {
        name: "both false",
        settings: { piKit: { ui: { compactTools: false, bell: false } } },
        expected: { compactTools: false, bell: false },
      },
    ];
    for (const c of cases) {
      await withAgentConfig(c.settings, async () => {
        assert.deepEqual(await loadUiConfig(), c.expected, c.name);
      });
    }
  });

  it("loadUiConfig rejects malformed or invalid fields with redacted errors", async () => {
    for (const c of invalidConfigCases) {
      await withAgentConfig(c.settings, async () => {
        await assert.rejects(
          () => loadUiConfig(),
          (err: unknown) => {
            assert.ok(err instanceof Error, c.name);
            assert.match(err.message, c.error, c.name);
            assert.ok(!err.message.includes(SECRET), `${c.name}: must not leak value`);
            return true;
          },
        );
      });
    }
  });

  it("ignores project-local .pi/settings.json and only reads the global agent dir", async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), "pi-ui-workspace-"));
    const previousCwd = process.cwd();
    try {
      await mkdir(path.join(workDir, ".pi"), { recursive: true });
      await writeFile(
        path.join(workDir, ".pi", "settings.json"),
        JSON.stringify({ piKit: { ui: { compactTools: false, bell: false } } }),
        "utf8",
      );
      process.chdir(workDir);
      await withAgentConfig(undefined, async () => {
        assert.deepEqual(await loadUiConfig(), { compactTools: true, bell: true });
      });
    } finally {
      process.chdir(previousCwd);
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("falls back to disabled UI config on invalid files, notifies session_start, and keeps other extensions registered", async () => {
    for (const c of invalidConfigCases) {
      const captured = await loadExtension(c.settings);
      for (const tool of ["bash", "bg_task", "subagent", "goal_complete", "web_search"]) {
        assert.ok(captured.tools.has(tool), `${c.name}: tool ${tool} must stay registered`);
      }
      for (const command of ["plan", "goal", "tasks"]) {
        assert.ok(captured.commands.has(command), `${c.name}: command ${command} must stay registered`);
      }
      assert.ok(captured.messageRenderers.has("bg-task-done"), c.name);
      assert.equal(
        captured.handlers.get("agent_settled")?.length,
        2,
        `${c.name}: goal-mode and unified settlement handler stay registered`,
      );
      const fallbackWrites = await captureStdoutWrites(true, async () => {
        await invokeAgentSettled(captured, { aborted: false }, makeGoalCtx(createFakeWidgetHost().ui));
      });
      assert.equal(fallbackWrites.length, 0, `${c.name}: bell must stay muted on config fallback`);

      const notifications: Array<{ msg: string; level: string }> = [];
      const ui = createFakeWidgetHost().ui;
      ui.notify = (msg: string, level: string) => notifications.push({ msg, level });
      await captured.handlers.get("session_start")![0]({}, makeCtx(ui));
      assert.equal(notifications.length, 1, c.name);
      assert.equal(notifications[0]!.level, "error", c.name);
      assert.match(notifications[0]!.msg, c.error, c.name);
      assert.ok(!notifications[0]!.msg.includes(SECRET), `${c.name}: notify must not leak value`);
      await captured.handlers.get("session_shutdown")![0]({}, makeCtx(ui));
    }
  });

  it("keeps goal-mode handler when bell=false, appends bell handler when bell=true, and reloads updated config", async () => {
    await withAgentConfig({ piKit: { ui: { compactTools: false, bell: true } } }, async () => {
      assert.deepEqual(await loadUiConfig(), { compactTools: false, bell: true });
    });
    const bellEnabled = await loadExtension({ piKit: { ui: { compactTools: false, bell: true } } });
    const bellHandlers = bellEnabled.handlers.get("agent_settled") ?? [];
    assert.equal(bellHandlers.length, 2);
    const ctx = makeGoalCtx(createFakeWidgetHost().ui);
    const firstHandlerWrites = await captureStdoutWrites(true, () => bellHandlers[0]!({ aborted: false }, ctx));
    assert.equal(firstHandlerWrites.length, 0, "goal-mode handler must be registered first");
    const secondHandlerWrites = await captureStdoutWrites(true, () => bellHandlers[1]!({ aborted: false }, ctx));
    assert.deepEqual(secondHandlerWrites.map((buf) => [...buf]), [[0x07]]);
    await bellEnabled.handlers.get("session_shutdown")![0]({}, ctx);

    await withAgentConfig({ piKit: { ui: { bell: false } } }, async () => {
      assert.deepEqual(await loadUiConfig(), { compactTools: true, bell: false });
    });
    const bellDisabled = await loadExtension({ piKit: { ui: { bell: false } } });
    assert.equal(
      bellDisabled.handlers.get("agent_settled")?.length,
      2,
      "bell=false retains goal-mode and settlement widget handler",
    );
    const disabledHost = createFakeWidgetHost();
    const disabledCtx = makeGoalCtx(disabledHost.ui);
    const disabledWrites = await captureStdoutWrites(true, async () => {
      await invokeAgentSettled(bellDisabled, { aborted: false }, disabledCtx);
    });
    assert.equal(disabledWrites.length, 0);
    const disabledWidget = disabledHost.mounted.get(DONE_WIDGET_KEY);
    assert.ok(disabledWidget, "bell=false must still mount completion timestamp widget");
    assert.match(stripVTControlCharacters(disabledWidget.render(80)[0] ?? ""), /^✓ done \d{2}:\d{2}$/);
    await bellDisabled.handlers.get("session_shutdown")![0]({}, disabledCtx);

    const reloadDisabled = await loadExtension({ piKit: { ui: { bell: false } } });
    assert.equal(
      (await captureStdoutWrites(true, () => invokeAgentSettled(reloadDisabled, { aborted: false }, ctx))).length,
      0,
    );
    await reloadDisabled.handlers.get("session_shutdown")![0]({}, ctx);
    const reloadEnabled = await loadExtension({ piKit: { ui: { bell: true } } });
    const reloadWrites = await captureStdoutWrites(true, async () => {
      await invokeAgentSettled(reloadEnabled, { aborted: false }, ctx);
    });
    assert.deepEqual(reloadWrites.map((buf) => [...buf]), [[0x07]]);
    await reloadEnabled.handlers.get("session_shutdown")![0]({}, ctx);
    const reloadDisabledAgain = await loadExtension({ piKit: { ui: { bell: false } } });
    assert.equal(
      (await captureStdoutWrites(true, () => invokeAgentSettled(reloadDisabledAgain, { aborted: false }, ctx))).length,
      0,
    );
    await reloadDisabledAgain.handlers.get("session_shutdown")![0]({}, ctx);
  });

  it("shouldEmitCompletionBell filters modes, flags, and R8 Goal-owned background tasks", () => {
    const baseCtx = {
      mode: "tui" as const,
      isIdle: () => true,
      hasPendingMessages: () => false,
    };
    const state = createRuntimeState();
    state.branchEpoch = 2;
    assert.equal(shouldEmitCompletionBell(state, { aborted: false }, baseCtx, true), true);
    assert.equal(shouldEmitCompletionBell(state, { aborted: true }, baseCtx, true), false);
    assert.equal(shouldEmitCompletionBell(state, { aborted: false }, baseCtx, false), false);
    assert.equal(
      shouldEmitCompletionBell(state, { aborted: false }, { ...baseCtx, mode: "rpc" }, true),
      false,
    );
    assert.equal(
      shouldEmitCompletionBell(state, { aborted: false }, { ...baseCtx, isIdle: () => false }, true),
      false,
    );
    assert.equal(
      shouldEmitCompletionBell(
        state,
        { aborted: false },
        { ...baseCtx, hasPendingMessages: () => true },
        true,
      ),
      false,
    );
    state.shuttingDown = true;
    assert.equal(shouldEmitCompletionBell(state, { aborted: false }, baseCtx, true), false);
    state.shuttingDown = false;
    state.goal.active = true;
    assert.equal(shouldEmitCompletionBell(state, { aborted: false }, baseCtx, true), false);
    state.goal.active = false;

    const putTask = (id: string, overrides: Record<string, unknown> = {}): void => {
      state.bgTasks.set(id, {
        id,
        command: "echo ok",
        status: "running",
        branchEpoch: 2,
        logPath: "",
        ...overrides,
      } as any);
    };

    putTask("bg-normal");
    assert.equal(shouldEmitCompletionBell(state, { aborted: false }, baseCtx, true), false);
    state.bgTasks.clear();
    putTask("bg-goal-residual", { goalRunId: "goal-1" });
    assert.equal(shouldEmitCompletionBell(state, { aborted: false }, baseCtx, true), true);
    state.bgTasks.clear();
    putTask("bg-old-branch", { branchEpoch: 1 });
    assert.equal(shouldEmitCompletionBell(state, { aborted: false }, baseCtx, true), true);
    state.bgTasks.clear();
    putTask("bg-finished", { status: "completed" });
    assert.equal(shouldEmitCompletionBell(state, { aborted: false }, baseCtx, true), true);
  });

  it("writes exactly one BEL byte per settled TUI run and suppresses filtered settlements", async () => {
    const captured = await loadExtension(undefined);
    const host = createFakeWidgetHost();
    const ctx = makeGoalCtx(host.ui);
    const normalWrites = await captureStdoutWrites(true, async () => {
      await invokeAgentSettled(captured, { aborted: false }, ctx);
    });
    assert.equal(normalWrites.length, 1);
    assert.equal(normalWrites[0]!.length, 1);
    assert.deepEqual([...normalWrites[0]!], [0x07]);
    assert.ok(!normalWrites[0]!.equals(Buffer.from("\n")));

    const errorWrites = await captureStdoutWrites(true, async () => {
      await invokeAgentSettled(captured, { aborted: false }, ctx);
    });
    assert.deepEqual(errorWrites.map((buf) => [...buf]), [[0x07]]);

    const filters: Array<{ name: string; isTTY: boolean; event: { aborted: boolean }; ctx: any }> = [
      { name: "non-TTY", isTTY: false, event: { aborted: false }, ctx },
      { name: "rpc", isTTY: true, event: { aborted: false }, ctx: makeGoalCtx(host.ui, { mode: "rpc" }) },
      { name: "aborted", isTTY: true, event: { aborted: true }, ctx },
      { name: "busy", isTTY: true, event: { aborted: false }, ctx: makeGoalCtx(host.ui, { isIdle: false }) },
      {
        name: "pending messages",
        isTTY: true,
        event: { aborted: false },
        ctx: makeGoalCtx(host.ui, { hasPendingMessages: true }),
      },
    ];
    for (const c of filters) {
      const writes = await captureStdoutWrites(c.isTTY, async () => {
        await invokeAgentSettled(captured, c.event, c.ctx);
      });
      assert.equal(writes.length, 0, c.name);
    }

    const sessionShutdown = captured.handlers.get("session_shutdown")?.[0];
    assert.ok(sessionShutdown);
    await sessionShutdown({}, ctx);
    const shuttingDownWrites = await captureStdoutWrites(true, async () => {
      await invokeAgentSettled(captured, { aborted: false }, ctx);
    });
    assert.equal(shuttingDownWrites.length, 0, "shuttingDown must suppress bell");
  });

  it("runs real goal-mode handler before bell and skips bell when goal dispatches a wake continuation", async () => {
    const captured = await loadExtension(undefined);
    const host = createFakeWidgetHost();
    const ctx = makeGoalCtx(host.ui);
    const sessionStart = captured.handlers.get("session_start")?.[0];
    const sessionShutdown = captured.handlers.get("session_shutdown")?.[0];
    assert.ok(sessionStart && sessionShutdown);
    await sessionStart({}, ctx);
    try {
      await captured.commands.get("goal")!.handler("Ship it --max-turns 2", ctx);
      const startMessage = captured.sentMessages.find((entry) => entry.msg.customType === "goal-start");
      assert.ok(startMessage);
      for (const handler of captured.handlers.get("before_agent_start") ?? []) {
        await handler({ messageType: "custom", message: startMessage.msg }, ctx);
      }
      const bashTool = captured.tools.get("bash");
      assert.ok(bashTool);
      const backgrounded = await bashTool.execute(
        "call-goal-wake",
        { command: "sleep 0.3", background: true },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(backgrounded.details?.backgrounded, true);
      const taskId = String(backgrounded.details.taskId);
      for (const handler of captured.handlers.get("agent_before_settle") ?? []) {
        await handler({ outcome: "completed", entries: [] }, ctx);
      }
      await waitForCondition(() =>
        captured.sentMessages.some(
          (entry) =>
            entry.msg.customType === "bg-task-done" &&
            String(entry.msg.content).includes(taskId),
        ),
      );

      const writes = await captureStdoutWrites(true, async () => {
        await invokeAgentSettled(captured, { aborted: false }, ctx);
      });
      assert.equal(writes.length, 0, "successful goal-wake dispatch must not ring");
      assert.ok(
        captured.sentMessages.some(
          (entry) => entry.msg.customType === "goal-wake" && entry.opts?.triggerTurn === true,
        ),
        "goal-mode handler must dispatch goal-wake",
      );
    } finally {
      await sessionShutdown({}, ctx);
    }
  });

  it("rings once for exhausted/completed/error-stopped goals with residual goal tasks and not on late completion", async () => {
    for (const scenario of ["exhausted", "completed", "error"] as const) {
      const captured = await loadExtension(undefined);
      const host = createFakeWidgetHost();
      const ctx = makeGoalCtx(host.ui);
      const sessionStart = captured.handlers.get("session_start")?.[0];
      const sessionShutdown = captured.handlers.get("session_shutdown")?.[0];
      assert.ok(sessionStart && sessionShutdown);
      await sessionStart({}, ctx);
      try {
        await captured.commands
          .get("goal")!
          .handler(scenario === "exhausted" ? "Ship --max-turns 1" : "Ship --max-turns 2", ctx);
        const startMessage = captured.sentMessages.find(
          (entry) => entry.msg.customType === "goal-start",
        );
        assert.ok(startMessage, scenario);
        for (const handler of captured.handlers.get("before_agent_start") ?? []) {
          await handler({ messageType: "custom", message: startMessage.msg }, ctx);
        }
        const bashTool = captured.tools.get("bash");
        assert.ok(bashTool);
        const backgrounded = await bashTool.execute(
          `call-residual-${scenario}`,
          { command: "sleep 0.3", background: true },
          undefined,
          undefined,
          ctx,
        );
        assert.equal(backgrounded.details?.backgrounded, true, scenario);
        const taskId = String(backgrounded.details.taskId);

        if (scenario === "completed") {
          const goalComplete = captured.tools.get("goal_complete");
          assert.ok(goalComplete);
          const completed = await goalComplete.execute(
            "complete-goal",
            { summary: "done", evidence: "verified" },
            undefined,
            undefined,
            ctx,
          );
          assert.equal(completed.isError, undefined, scenario);
        } else {
          for (const handler of captured.handlers.get("agent_before_settle") ?? []) {
            await handler(
              { outcome: scenario === "exhausted" ? "completed" : "error", entries: [] },
              ctx,
            );
          }
        }

        const writes = await captureStdoutWrites(true, async () => {
          await invokeAgentSettled(captured, { aborted: false }, ctx);
          await waitForCondition(() =>
            captured.sentMessages.some(
              (entry) =>
                entry.msg.customType === "bg-task-done" &&
                String(entry.msg.content).includes(taskId),
            ),
          );
        });
        assert.equal(writes.length, 1, `${scenario}: must ring exactly once`);
        assert.deepEqual([...writes[0]!], [0x07], scenario);
        const lateCompletion = [...captured.sentMessages]
          .reverse()
          .find(
            (entry) =>
              entry.msg.customType === "bg-task-done" &&
              String(entry.msg.content).includes(taskId),
          );
        assert.ok(lateCompletion, `${scenario}: late bg-task-done`);
        assert.equal(lateCompletion.opts?.triggerTurn, false, `${scenario}: late completion must not trigger`);
      } finally {
        await sessionShutdown({}, ctx);
      }
    }
  });

  it("suppresses bell for a running non-Goal task in current branch and rings for an old-branch task", async () => {
    const captured = await loadExtension(undefined);
    const host = createFakeWidgetHost();
    const ctx = makeGoalCtx(host.ui);
    const sessionStart = captured.handlers.get("session_start")?.[0];
    const sessionTree = captured.handlers.get("session_tree")?.[0];
    const sessionShutdown = captured.handlers.get("session_shutdown")?.[0];
    assert.ok(sessionStart && sessionTree && sessionShutdown);
    await sessionStart({}, ctx);
    try {
      const bashTool = captured.tools.get("bash");
      assert.ok(bashTool);
      const backgrounded = await bashTool.execute(
        "call-normal-bg",
        { command: "sleep 0.3", background: true },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(backgrounded.details?.backgrounded, true);

      const currentBranchWrites = await captureStdoutWrites(true, async () => {
        await invokeAgentSettled(captured, { aborted: false }, ctx);
      });
      assert.equal(
        currentBranchWrites.length,
        0,
        "running non-Goal task in current branch must suppress bell",
      );

      await sessionTree({}, ctx);
      const oldBranchWrites = await captureStdoutWrites(true, async () => {
        await invokeAgentSettled(captured, { aborted: false }, ctx);
      });
      assert.deepEqual(
        oldBranchWrites.map((buf) => [...buf]),
        [[0x07]],
        "old-branch running task must not suppress bell",
      );
    } finally {
      await sessionShutdown({}, ctx);
    }
  });
});

describe("compact tool renderer retained references", () => {
  it("releases historical contexts and args across collapsed renderCall frames", () => {
    const compactToolsUrl = new URL("../extensions/modules/compact-tools.ts", import.meta.url).href;
    const script = `
import { registerCompactTools } from ${JSON.stringify(compactToolsUrl)};
if (typeof globalThis.gc !== "function") {
  throw new Error("--expose-gc is required for the renderCall retention regression test");
}
let resolver;
registerCompactTools({ registerToolRenderer(next) { resolver = next; } }, { enabled: true });
const renderers = resolver("read", () => undefined);
const theme = {
  fg(_tone, text) { return "\\x1b[36m" + text + "\\x1b[39m"; },
};
const sharedState = {};
const contextRefs = [];
const argsRefs = [];
function simulateFrames() {
  let previous;
  for (let frame = 0; frame < 120; frame += 1) {
    const args = { path: "src/file-" + frame + ".ts" };
    const context = {
      args,
      toolCallId: "call-" + frame,
      invalidate() {},
      lastComponent: previous,
      state: sharedState,
      cwd: "/tmp",
      executionStarted: true,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      showImages: false,
      isError: false,
      durationMs: 12,
      outputPad: 1,
      keyText: () => "",
      keyHint: () => "",
    };
    contextRefs.push(new WeakRef(context));
    argsRefs.push(new WeakRef(args));
    previous = renderers.renderCall(args, theme, context);
    previous.render(80);
  }
  return previous;
}
const finalComponent = simulateFrames();
for (let round = 0; round < 8; round += 1) {
  await new Promise((resolve) => setTimeout(resolve, 10));
  globalThis.gc();
}
const aliveContexts = contextRefs.filter((ref) => ref.deref() !== undefined).length;
const aliveArgs = argsRefs.filter((ref) => ref.deref() !== undefined).length;
if (finalComponent.render(80).length !== 1) {
  throw new Error("final collapsed component must remain renderable");
}
console.log(JSON.stringify({ frames: contextRefs.length, aliveContexts, aliveArgs }));
`;
    const stdout = execFileSync(
      process.execPath,
      ["--expose-gc", "--input-type=module", "-e", script],
      { encoding: "utf8" },
    );
    const result = JSON.parse(stdout.trim()) as {
      frames: number;
      aliveContexts: number;
      aliveArgs: number;
    };
    assert.equal(result.frames, 120);
    assert.ok(
      result.aliveContexts <= 2,
      `expected historical contexts to be collected, got ${result.aliveContexts}`,
    );
    assert.ok(
      result.aliveArgs <= 2,
      `expected historical args to be collected, got ${result.aliveArgs}`,
    );
  });
});

describe("compact single-line tool renderer", () => {
  it("registers tool renderer only when enabled, independent of bell setting", async () => {
    let resolverCount = 0;
    const resolverPi = {
      registerToolRenderer(): void {
        resolverCount += 1;
      },
    };
    registerCompactTools(resolverPi as unknown as ExtensionAPI, { enabled: false });
    assert.equal(resolverCount, 0);
    const piWithoutApi = {} as unknown as ExtensionAPI;
    registerCompactTools(piWithoutApi, { enabled: true });
    registerCompactTools(resolverPi as unknown as ExtensionAPI, { enabled: true });
    assert.equal(resolverCount, 1);

    const close = async (captured: ReturnType<typeof createFakePi>) => {
      const shutdown = captured.handlers.get("session_shutdown")?.[0];
      assert.ok(shutdown);
      await shutdown({}, makeGoalCtx(createFakeWidgetHost().ui));
    };

    const defaultExtension = await loadExtension(undefined);
    assert.equal(defaultExtension.toolRenderers.length, 1);
    await close(defaultExtension);

    const disabledExtension = await loadExtension({ piKit: { ui: { compactTools: false } } });
    assert.equal(disabledExtension.toolRenderers.length, 0);
    await close(disabledExtension);

    const bellDisabledCompactEnabled = await loadExtension({
      piKit: { ui: { bell: false, compactTools: true } },
    });
    assert.equal(bellDisabledCompactEnabled.toolRenderers.length, 1);
    const silentWrites = await captureStdoutWrites(true, () =>
      invokeAgentSettled(bellDisabledCompactEnabled, { aborted: false }, makeGoalCtx(createFakeWidgetHost().ui)),
    );
    assert.equal(silentWrites.length, 0);
    await close(bellDisabledCompactEnabled);
  });

  it("renders one-line collapsed summaries with live result metadata and an empty collapsed result component", { skip: hostSkipReason }, () => {
    const resolver = createCompactResolver();
    const readRenderers = resolveToolRenderers(resolver, "read");
    const component = createToolComponent(
      "read",
      { path: "extensions/index.ts" },
      readRenderers,
    );

    let lines = contentLines(component, 80);
    assert.equal(lines.length, 1);
    assert.equal(stripVTControlCharacters(lines[0]!), "• read extensions/index.ts");
    assert.ok(lines[0]!.includes(hostTheme.fg("accent", "•")));

    component.markExecutionStarted();
    component.updateResult(
      textResult(
        Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"),
        { isError: false, durationMs: 12 },
      ),
    );
    lines = contentLines(component, 80);
    assert.equal(lines.length, 1);
    assert.equal(
      stripVTControlCharacters(lines[0]!),
      "✓ read extensions/index.ts · 12ms · 12 lines",
    );
    assert.ok(lines[0]!.includes(hostTheme.fg("success", "✓")));
    assert.deepEqual(component.resultRendererComponent.render(80), []);
    assert.equal(component.callRendererComponent.render(80).length, 1);

    const hintCases = [
      {
        toolName: "bash",
        definition: undefined,
        args: { command: "npm run eval" },
        details: { backgrounded: true, taskId: "bg-1-a3f892" },
        durationMs: 10_000,
        expected: "✓ bash npm run eval · 10.0s · bg-1-a3f892",
      },
      {
        toolName: "subagent",
        definition: customToolDefinition("subagent"),
        args: { agent: "reviewer", task: "check" },
        details: { turns: 4 },
        durationMs: 14_200,
        expected: "✓ subagent reviewer · 14.2s · 4 turns",
      },
      {
        toolName: "web_search",
        definition: customToolDefinition("web_search"),
        args: { query: "pi tui" },
        details: { count: 3 },
        durationMs: 400,
        expected: "✓ web_search pi tui · 0.4s · 3 results",
      },
    ];
    for (const c of hintCases) {
      const hintRenderers = resolveToolRenderers(resolver, c.toolName, c.definition);
      const hintComponent = createToolComponent(c.toolName, c.args, hintRenderers);
      hintComponent.updateResult(
        textResult("output", { isError: false, durationMs: c.durationMs }, c.details),
      );
      const hintLines = contentLines(hintComponent, 120);
      assert.equal(hintLines.length, 1, c.toolName);
      assert.equal(stripVTControlCharacters(hintLines[0]!), c.expected, c.toolName);
    }
  });

  it("clears native bash partial timers after expand, collapse, and final success/error", { skip: hostSkipReason }, () => {
    const resolver = createCompactResolver();
    for (const finalIsError of [false, true]) {
      const renderers = resolveToolRenderers(resolver, "bash");
      const component = createToolComponent("bash", { command: "npm test" }, renderers);
      try {
        component.markExecutionStarted();
        assert.equal(typeof component.rendererState.startedAt, "number");
        component.setExpanded(true);
        component.updateResult(textResult("partial line", { isError: false }), true);
        assert.ok(
          component.rendererState.interval !== undefined,
          "expanded partial result must start native timer interval",
        );
        component.setExpanded(false);
        assert.ok(
          component.rendererState.interval !== undefined,
          "collapsing while partial must not falsely clear native timer",
        );
        component.updateResult(
          textResult(finalIsError ? "AssertionError: boom\nlast" : "ok", {
            isError: finalIsError,
            durationMs: 1200,
          }),
          false,
        );
        assert.equal(
          component.rendererState.interval,
          undefined,
          `final ${finalIsError ? "error" : "success"} must clear native interval`,
        );
        const lines = contentLines(component, 100);
        assert.equal(lines.length, 1);
        const plain = stripVTControlCharacters(lines[0]!);
        assert.ok(
          plain.startsWith(finalIsError ? "✗ bash npm test" : "✓ bash npm test"),
          plain,
        );
        if (finalIsError) assert.ok(plain.includes("AssertionError: boom"));
        assert.ok(!plain.includes("last"), "collapsed line must not include later output lines");
        for (const key of [
          "hasResult",
          "lineCount",
          "hint",
          "errorPreview",
          "initializedShellTimer",
          "delegatedShellPartial",
        ]) {
          assert.equal(
            Object.prototype.hasOwnProperty.call(component.rendererState, key),
            false,
            `context.state must not gain ${key}`,
          );
        }
      } finally {
        if (component.rendererState.interval) clearInterval(component.rendererState.interval);
      }
    }
  });

  it("initializes shell timer when execution starts after expand/collapse during argument streaming", { skip: hostSkipReason }, () => {
    const resolver = createCompactResolver();
    const renderers = resolveToolRenderers(resolver, "bash");
    const component = createToolComponent("bash", { command: "echo hi" }, renderers);
    component.setExpanded(true);
    assert.equal(component.rendererState.startedAt, undefined);
    component.setExpanded(false);
    assert.equal(component.rendererState.startedAt, undefined);
    component.markExecutionStarted();
    assert.equal(typeof component.rendererState.startedAt, "number");
    component.setExpanded(true);
    const lines = contentLines(component, 60);
    const mutedBar = hostTheme.fg("borderMuted", "│ ");
    assert.ok(lines.length > 0);
    for (const line of lines) {
      assert.ok(line.startsWith(mutedBar), `expected borderMuted bar: ${JSON.stringify(line)}`);
    }
  });

  it("collapses errors by default with first non-empty preview and supports expand/recollapse", { skip: hostSkipReason }, () => {
    const resolver = createCompactResolver();
    const scenarios = [
      { toolName: "read", definition: undefined, args: { path: "foo.ts" }, preview: "ENOENT: no such file or directory" },
      { toolName: "bash", definition: undefined, args: { command: "npm test" }, preview: "AssertionError: expected 1 to equal 2" },
    ];
    for (const scenario of scenarios) {
      const renderers = resolveToolRenderers(resolver, scenario.toolName, scenario.definition);
      const component = createToolComponent(scenario.toolName, scenario.args, renderers);
      const outputLines = [
        "",
        "   ",
        scenario.preview,
        ...Array.from({ length: 8 }, (_, index) => `detail line ${index + 1}`),
        "LAST_LINE_MARKER",
      ];
      component.updateResult(
        textResult(outputLines.join("\n"), { isError: true, durationMs: 1200 }),
      );

      const collapsed = contentLines(component, 120);
      assert.equal(collapsed.length, 1, scenario.toolName);
      const collapsedPlain = stripVTControlCharacters(collapsed[0]!);
      const expectedPrefix = scenario.toolName === "read" ? "read foo.ts" : "bash npm test";
      assert.equal(
        collapsedPlain,
        `✗ ${expectedPrefix} · 1.2s · ${scenario.preview}`,
      );
      assert.ok(collapsed[0]!.includes(hostTheme.fg("error", "✗")));
      assert.ok(collapsed[0]!.includes(hostTheme.fg("error", scenario.toolName)));
      assert.ok(collapsed[0]!.includes(hostTheme.fg("error", scenario.preview)));
      assert.ok(!collapsedPlain.includes("LAST_LINE_MARKER"));

      component.setExpanded(true);
      const expanded = contentLines(component, 80);
      const errorBar = hostTheme.fg("error", "│ ");
      assert.ok(expanded.length > collapsed.length * 4);
      for (const line of expanded) {
        assert.ok(line.startsWith(errorBar), `expected red bar: ${JSON.stringify(line)}`);
      }
      const expandedPlain = expanded.map(stripVTControlCharacters).join("\n");
      assert.ok(expandedPlain.includes(scenario.preview));
      assert.ok(expandedPlain.includes("LAST_LINE_MARKER"));

      component.setExpanded(false);
      const recollapsed = contentLines(component, 120);
      assert.equal(recollapsed.length, 1);
      assert.equal(stripVTControlCharacters(recollapsed[0]!), collapsedPlain);
    }

    const readRenderers = resolveToolRenderers(resolver, "read");
    const emptyError = createToolComponent("read", { path: "foo.ts" }, readRenderers);
    emptyError.updateResult({
      content: [],
      details: undefined,
      isError: true,
      durationMs: 2,
    });
    const emptyLines = contentLines(emptyError, 80);
    assert.equal(emptyLines.length, 1);
    assert.equal(stripVTControlCharacters(emptyLines[0]!), "✗ read foo.ts · 2ms · 0 lines");
  });

  it("uses borderMuted left bar for expanded tools and switches to error bar on partial-to-error", { skip: hostSkipReason }, () => {
    const resolver = createCompactResolver();
    const renderers = resolveToolRenderers(resolver, "bash");
    const component = createToolComponent("bash", { command: "npm run test" }, renderers);
    try {
      component.markExecutionStarted();
      component.setExpanded(true);
      component.updateResult(textResult("running output", { isError: false }), true);
      let lines = contentLines(component, 80);
      const mutedBar = hostTheme.fg("borderMuted", "│ ");
      assert.ok(lines.length >= 2);
      for (const line of lines) {
        assert.ok(line.startsWith(mutedBar), `expected borderMuted bar: ${JSON.stringify(line)}`);
      }
      assert.ok(
        lines.some((line) => stripVTControlCharacters(line).includes("running output")),
      );

      component.updateResult(
        textResult("Fatal: exploded", { isError: true, durationMs: 1500 }),
        false,
      );
      lines = contentLines(component, 80);
      const errorBar = hostTheme.fg("error", "│ ");
      for (const line of lines) {
        assert.ok(line.startsWith(errorBar), `expected error bar: ${JSON.stringify(line)}`);
      }
      assert.ok(lines.some((line) => stripVTControlCharacters(line).includes("Fatal: exploded")));
      assert.equal(component.rendererState.interval, undefined);
    } finally {
      if (component.rendererState.interval) clearInterval(component.rendererState.interval);
    }
  });

  it("unwraps compact lastComponent wrappers, preserves inner component reuse, and honors R6/R1 branches", () => {
    const resolver = createCompactResolver();
    const theme = themeStub;
    const innerCall = { render: () => ["inner-call"], invalidate() {} };
    const innerResult = { render: () => ["inner-result"], invalidate() {} };
    const callContexts: any[] = [];
    const resultCalls: Array<{ opts: any; ctx: any }> = [];
    const base = {
      renderCall(_args: any, _theme: any, ctx: any) {
        callContexts.push(ctx);
        return innerCall;
      },
      renderResult(_result: any, opts: any, _theme: any, ctx: any) {
        resultCalls.push({ opts, ctx });
        return innerResult;
      },
    };
    const renderers = resolver("bash", () => base);
    const args = { command: "echo hi" };
    const sharedState: Record<string, unknown> = {};
    const makeContext = (overrides: Record<string, unknown> = {}) => ({
      args,
      toolCallId: "call-x",
      invalidate() {},
      lastComponent: undefined,
      state: sharedState,
      cwd: process.cwd(),
      executionStarted: true,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      showImages: false,
      isError: false,
      durationMs: undefined,
      outputPad: 1,
      keyText: () => "",
      keyHint: () => "",
      ...overrides,
    });

    renderers.renderCall(args, theme, makeContext({ executionStarted: true }));
    assert.equal(callContexts.length, 1);
    renderers.renderCall(args, theme, makeContext({ executionStarted: true }));
    assert.equal(callContexts.length, 1, "collapsed shell init must call base.renderCall only once");
    const compactCall = renderers.renderCall(args, theme, makeContext({ executionStarted: true }));
    const wrapperCall = renderers.renderCall(
      args,
      theme,
      makeContext({ expanded: true, lastComponent: compactCall }),
    );
    assert.equal(callContexts.length, 2, "expanded renderCall must call base once");
    assert.equal(callContexts[1].expanded, true);
    assert.equal(callContexts[1].lastComponent, undefined);
    assert.equal(callContexts[1].args, args);
    assert.equal(callContexts[1].toolCallId, "call-x");
    assert.equal(callContexts[1].state, sharedState);
    assert.equal(callContexts[1].durationMs, undefined);
    renderers.renderCall(
      args,
      theme,
      makeContext({ expanded: true, lastComponent: wrapperCall }),
    );
    assert.equal(callContexts.length, 3);
    assert.equal(callContexts[2].lastComponent, innerCall);
    assert.deepEqual(wrapperCall.render(3), ["…"]);

    const freshState: Record<string, unknown> = {};
    const freshContext = (overrides: Record<string, unknown> = {}) =>
      makeContext({ state: freshState, ...overrides });
    renderers.renderCall(args, theme, freshContext({ expanded: true, executionStarted: false }));
    assert.equal(callContexts.length, 4);
    renderers.renderCall(args, theme, freshContext({ expanded: false, executionStarted: true }));
    assert.equal(callContexts.length, 5);
    renderers.renderCall(args, theme, freshContext({ expanded: false, executionStarted: true }));
    assert.equal(callContexts.length, 5);

    const result = { content: [{ type: "text", text: "output line" }], details: undefined };
    const wrapperResult = renderers.renderResult(
      result,
      { expanded: true, isPartial: true },
      theme,
      makeContext({ expanded: true, isPartial: true }),
    );
    assert.equal(resultCalls.length, 1);
    assert.equal(resultCalls[0]!.opts.expanded, true);
    assert.equal(resultCalls[0]!.ctx.lastComponent, undefined);
    const emptyCollapsed = renderers.renderResult(
      result,
      { expanded: false, isPartial: true },
      theme,
      makeContext({ expanded: false, isPartial: true, lastComponent: wrapperResult }),
    );
    assert.deepEqual(emptyCollapsed.render(60), []);
    assert.deepEqual(emptyCollapsed.render(3), []);
    assert.equal(resultCalls.length, 1, "collapsed partial must not call base.renderResult");
    renderers.renderResult(
      result,
      { expanded: true, isPartial: false },
      theme,
      makeContext({
        expanded: true,
        isPartial: false,
        isError: true,
        lastComponent: wrapperResult,
      }),
    );
    assert.equal(resultCalls.length, 2);
    assert.equal(resultCalls[1]!.ctx.lastComponent, innerResult);
    assert.equal(resultCalls[1]!.opts.expanded, true);
    assert.equal(resultCalls[1]!.ctx.expanded, true);
    assert.equal(resultCalls[1]!.ctx.isError, true);

    const cleanupState: Record<string, unknown> = {};
    const cleanupContext = (overrides: Record<string, unknown> = {}) =>
      makeContext({ state: cleanupState, ...overrides });
    renderers.renderResult(
      result,
      { expanded: true, isPartial: true },
      theme,
      cleanupContext({ expanded: true, isPartial: true }),
    );
    const beforeCleanup = resultCalls.length;
    const cleanupEmpty = renderers.renderResult(
      result,
      { expanded: false, isPartial: false },
      theme,
      cleanupContext({ expanded: false, isPartial: false }),
    );
    assert.equal(resultCalls.length, beforeCleanup + 1);
    assert.deepEqual(cleanupEmpty.render(60), []);
    renderers.renderResult(
      result,
      { expanded: false, isPartial: false },
      theme,
      cleanupContext({ expanded: false, isPartial: false }),
    );
    assert.equal(resultCalls.length, beforeCleanup + 1);
  });

  it("does not add left bars to edit or historical edit without definition and keeps colored diffs", { skip: hostSkipReason }, () => {
    const resolver = createCompactResolver();
    const editArgs = { path: "foo.ts", edits: [{ oldText: "old", newText: "new" }] };
    const diff = "@@ -1 +1 @@\n-1 old\n+1 new";
    const variants = [
      {
        name: "edit with self renderShell definition",
        definition: { ...customToolDefinition("edit"), renderShell: "self" },
      },
      {
        name: "historical edit without definition",
        definition: undefined,
      },
    ];
    for (const variant of variants) {
      const renderers = resolveToolRenderers(resolver, "edit", variant.definition);
      const component = createToolComponent("edit", editArgs, renderers);
      component.setExpanded(true);
      component.updateResult(textResult("", { isError: false, durationMs: 30 }, { diff }));
      const lines = contentLines(component, 80);
      const plainLines = lines.map((line) => stripVTControlCharacters(line));
      assert.ok(plainLines.some((line) => line.includes("+1 new")), `${variant.name}: added line`);
      assert.ok(plainLines.some((line) => line.includes("-1 old")), `${variant.name}: removed line`);
      const joined = lines.join("\n");
      assert.ok(
        joined.includes(hostTheme.getFgAnsi("toolDiffAdded")),
        `${variant.name}: added diff color`,
      );
      assert.ok(
        joined.includes(hostTheme.getFgAnsi("toolDiffRemoved")),
        `${variant.name}: removed diff color`,
      );
      for (const plain of plainLines) {
        assert.ok(
          !plain.trimStart().startsWith("│ "),
          `${variant.name}: must not add left bar, got ${JSON.stringify(plain)}`,
        );
      }
    }
  });

  it("keeps expanded and collapsed lines within width 1/2/3/4 for CJK, emoji, and edit errors", { skip: hostSkipReason }, () => {
    const resolver = createCompactResolver();
    const scenarios = [
      {
        toolName: "bash",
        definition: undefined,
        args: { command: "echo 中文🚀中文🚀" },
        setup(component: any) {
          component.setExpanded(true);
          component.updateResult(
            textResult("输出 中文🚀\n第二行 😀", { isError: false, durationMs: 50 }),
          );
        },
      },
      {
        toolName: "subagent",
        definition: customToolDefinition("subagent"),
        args: { agent: "reviewer", task: "任务中文🚀".repeat(20) },
        setup(component: any) {
          component.setExpanded(true);
          component.updateResult(
            textResult("报告中文🚀".repeat(20), { isError: false, durationMs: 50 }, { turns: 2 }),
          );
        },
      },
      {
        toolName: "edit",
        definition: { ...customToolDefinition("edit"), renderShell: "self" },
        args: { path: "中文🚀.ts", edits: [{ oldText: "旧", newText: "新" }] },
        setup(component: any) {
          component.setExpanded(true);
          component.updateResult(
            textResult(
              "编辑失败：中文🚀错误",
              { isError: true, durationMs: 50 },
              { diff: "@@ -1 +1 @@\n-旧\n+新" },
            ),
          );
        },
      },
    ];
    for (const scenario of scenarios) {
      for (const width of [1, 2, 3, 4]) {
        const renderers = resolveToolRenderers(resolver, scenario.toolName, scenario.definition);
        const component = createToolComponent(scenario.toolName, scenario.args, renderers);
        scenario.setup(component);
        const lines = component.render(width) as string[];
        assert.ok(lines.length > 0, `${scenario.toolName} width=${width}`);
        for (const line of lines) {
          assert.ok(
            visibleWidth(line) <= width,
            `${scenario.toolName} width=${width} line=${JSON.stringify(line)}`,
          );
        }

        const collapsed = createToolComponent(scenario.toolName, scenario.args, renderers);
        collapsed.updateResult(
          textResult("折叠错误 中文🚀 内容", { isError: true, durationMs: 50 }),
        );
        for (const line of collapsed.render(width) as string[]) {
          assert.ok(
            visibleWidth(line) <= width,
            `${scenario.toolName} collapsed width=${width} line=${JSON.stringify(line)}`,
          );
        }
      }
    }
  });

  it("expands custom tools with complete wrapped args/output and keeps context.state free of extension keys", { skip: hostSkipReason }, () => {
    const resolver = createCompactResolver();
    const longTask = "TASK_PAYLOAD_" + "中a🚀".repeat(30) + "_END";
    const longReport = "REPORT_HEAD\n" + "报告内容abc😀".repeat(40) + "\nREPORT_TAIL";
    const renderers = resolveToolRenderers(resolver, "subagent", customToolDefinition("subagent"));
    const component = createToolComponent(
      "subagent",
      { agent: "reviewer", task: longTask },
      renderers,
    );
    component.updateResult(
      textResult(longReport, { isError: false, durationMs: 14_200 }, { turns: 4 }),
    );
    const collapsed = contentLines(component, 120);
    assert.equal(collapsed.length, 1);
    assert.equal(
      stripVTControlCharacters(collapsed[0]!),
      "✓ subagent reviewer · 14.2s · 4 turns",
    );
    assert.deepEqual(Object.keys(component.rendererState), []);

    component.setExpanded(true);
    const lines = contentLines(component, 40);
    assert.ok(lines.length > 10);
    const bar = hostTheme.fg("borderMuted", "│ ");
    for (const line of lines) {
      assert.ok(line.startsWith(bar), `expected bar: ${JSON.stringify(line)}`);
      assert.ok(visibleWidth(line) <= 40, `width exceeded: ${JSON.stringify(line)}`);
    }
    const flattened = lines
      .map((line) => stripVTControlCharacters(line).replace(/^│ /, ""))
      .join("");
    assert.ok(flattened.includes(longTask), "complete long task args must be present");
    assert.ok(flattened.includes("REPORT_HEAD"), "report head");
    assert.ok(flattened.includes("REPORT_TAIL"), "report tail");
    assert.ok(flattened.includes("报告内容abc😀".repeat(20)), "report body must not be truncated");
    assert.deepEqual(Object.keys(component.rendererState), []);
  });

  it("grants unused error-line width between target and preview and stays within narrow widths", () => {
    const renderers = createCompactResolver()("read", () => undefined);
    const renderErrorLine = (target: string, preview: string, width: number): string => {
      const state: Record<string, unknown> = {};
      const args = { path: target };
      const context = {
        args,
        toolCallId: "call-error",
        invalidate(): void {},
        lastComponent: undefined,
        state,
        cwd: "/tmp",
        executionStarted: true,
        argsComplete: true,
        isPartial: false,
        expanded: false,
        showImages: false,
        isError: true,
        durationMs: 1200,
        outputPad: 1,
        keyText: () => "",
        keyHint: () => "",
      };
      renderers.renderResult(
        textResult(preview, { isError: true, durationMs: 1200 }),
        { expanded: false, isPartial: false },
        themeStub,
        context,
      );
      const component = renderers.renderCall(args, themeStub, context);
      return component.render(width)[0]!;
    };

    // 1. Short target yields its unused width to a long preview (50/50 cap would be 22).
    const shortTargetPrefix = "✗ read a.ts · 1.2s · ";
    const shortTargetLine = stripVTControlCharacters(
      renderErrorLine(
        "a.ts",
        "ENOENT: no such file or directory, open '/workspace/project/deeply/nested/a.ts'",
        60,
      ),
    );
    assert.ok(shortTargetLine.startsWith(shortTargetPrefix), shortTargetLine);
    const shownLongPreview = shortTargetLine.slice(shortTargetPrefix.length);
    assert.ok(shownLongPreview.endsWith("…"), shortTargetLine);
    assert.ok(
      plainTerminalWidth(shownLongPreview) > 22,
      `short target should yield width to preview, got: ${shortTargetLine}`,
    );

    // 2. Short preview yields its unused width to a long target (50/50 cap would be 26).
    const longTargetSuffix = " · 1.2s · EACCES";
    const longTargetLine = stripVTControlCharacters(
      renderErrorLine(
        "src/very/deeply/nested/directory/structure/with/a/long/component/file.ts",
        "EACCES",
        70,
      ),
    );
    assert.ok(longTargetLine.endsWith(longTargetSuffix), longTargetLine);
    const shownLongTarget = longTargetLine.slice("✗ read ".length, -longTargetSuffix.length);
    assert.ok(shownLongTarget.endsWith("…"), longTargetLine);
    assert.ok(
      plainTerminalWidth(shownLongTarget) > 26,
      `short preview should yield width to target, got: ${longTargetLine}`,
    );

    // 3. Narrow widths with CJK/emoji never exceed the available columns.
    const narrowTarget = "中文🚀/目录/文件.ts";
    const narrowPreview = "错误：中文🚀 ENOENT 不存在";
    // Fixed prefix/tail width is 17 here, so width 18 hits remaining === 1.
    for (const width of [1, 2, 3, 10, 17, 18, 20]) {
      const line = renderErrorLine(narrowTarget, narrowPreview, width);
      assert.ok(
        plainTerminalWidth(line) <= width,
        `width=${width} line=${JSON.stringify(stripVTControlCharacters(line))}`,
      );
      if (hasPi110Host) {
        assert.ok(
          visibleWidth(line) <= width,
          `host visibleWidth width=${width} line=${JSON.stringify(line)}`,
        );
      }
    }
  });
});

describe("completion and waiting timestamp widget", () => {
  it("formats clock time as HH:MM and task duration without seconds at or above one minute", () => {
    const sample = new Date(2026, 11, 18, 9, 5, 42).getTime();
    assert.equal(formatClockTime(sample), "09:05");
    assert.equal(formatTaskDuration(0), "0s");
    assert.equal(formatTaskDuration(45_000), "45s");
    assert.equal(formatTaskDuration(60_000), "1m");
    assert.equal(formatTaskDuration(12 * 60_000 + 25_000), "12m");
    assert.equal(formatTaskDuration(3_600_000), "1h");
    assert.equal(formatTaskDuration(3_900_000), "1h5m");
  });

  it("classifies settled runs into done, waiting, or none", () => {
    const st = createRuntimeState();
    st.branchEpoch = 2;
    const idleCtx = makeGoalCtx(createFakeWidgetHost().ui);
    assert.equal(classifySettlement(st, { aborted: false }, idleCtx), "done");
    assert.equal(classifySettlement(st, { aborted: true }, idleCtx), "none");
    assert.equal(
      classifySettlement(st, { aborted: false }, makeGoalCtx(createFakeWidgetHost().ui, { mode: "rpc" })),
      "none",
    );
    st.goal.active = true;
    st.goal.phase = "running";
    assert.equal(classifySettlement(st, { aborted: false }, idleCtx), "none");
    st.goal.phase = "waiting_bg";
    assert.equal(classifySettlement(st, { aborted: false }, idleCtx), "waiting");
    st.goal.active = false;
    st.goal.phase = "idle";
    st.bgTasks.set("bg-normal", { id: "bg-normal", command: "sleep 60", status: "running", branchEpoch: 2, logPath: "/tmp/a" });
    assert.equal(classifySettlement(st, { aborted: false }, idleCtx), "waiting");
    st.bgTasks.set("bg-normal", { id: "bg-normal", command: "sleep 60", status: "running", branchEpoch: 1, logPath: "/tmp/a" });
    st.bgTasks.set("bg-goal", { id: "bg-goal", command: "sleep 60", status: "running", branchEpoch: 2, goalRunId: "g1", logPath: "/tmp/b" });
    assert.equal(classifySettlement(st, { aborted: false }, idleCtx), "done");
  });

  it("renders pi-kit-done above bg-tasks, tracks cumulative timing, and handles UI switch and abort", async () => {
    const realNow = Date.now;
    let fakeNow = new Date(2026, 11, 18, 14, 20, 0).getTime();
    Date.now = () => fakeNow;
    const captured = await loadExtension({ piKit: { ui: { bell: true } } });
    const host = createFakeWidgetHost();
    const ctx = makeGoalCtx(host.ui);
    const host2 = createFakeWidgetHost();
    const ctx2 = makeGoalCtx(host2.ui);
    try {
      await captured.handlers.get("session_start")![0]({}, ctx);
      assert.deepEqual([...host.mounted.keys()], [DONE_WIDGET_KEY]);
      assert.deepEqual(host.mounted.get(DONE_WIDGET_KEY).render(80), []);

      // RPC session must not mount pi-kit-done.
      const rpcHost = createFakeWidgetHost();
      const rpcExt = await loadExtension({ piKit: { ui: { bell: true } } });
      await rpcExt.handlers.get("session_start")![0]({}, makeGoalCtx(rpcHost.ui, { mode: "rpc" }));
      assert.equal(rpcHost.mounted.has(DONE_WIDGET_KEY), false);
      await rpcExt.handlers.get("session_shutdown")![0]({}, makeGoalCtx(rpcHost.ui, { mode: "rpc" }));

      // Start task -> run background bash -> settle while waiting.
      for (const h of captured.handlers.get("before_agent_start") ?? []) await h({}, ctx);
      const bashTool = captured.tools.get("bash");
      const bgRes = await bashTool.execute(
        "tc-bg-done-widget",
        { command: "sleep 0.4", background: true },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(bgRes.details.backgrounded, true);
      assert.deepEqual([...host.mounted.keys()], [DONE_WIDGET_KEY, BG_WIDGET_KEY]);

      fakeNow += 18_000;
      const waitWrites = await captureStdoutWrites(true, () => invokeAgentSettled(captured, { aborted: false }, ctx));
      assert.equal(waitWrites.length, 0, "waiting for bg task must not emit BEL");
      assert.equal(
        stripVTControlCharacters(host.mounted.get(DONE_WIDGET_KEY).render(80)[0] ?? ""),
        "• waiting 14:20 · 18s",
      );

      // Wake turn hides widget without resetting cumulative taskStartedAt.
      fakeNow = new Date(2026, 11, 18, 14, 32, 0).getTime();
      for (const h of captured.handlers.get("before_agent_start") ?? []) await h({}, ctx);
      assert.deepEqual(host.mounted.get(DONE_WIDGET_KEY).render(80), []);

      // Kill background task and settle -> shows cumulative 12m duration and emits 1 BEL.
      const bgTaskTool = captured.tools.get("bg_task");
      await bgTaskTool.execute("tc-kill", { action: "kill", taskId: bgRes.details.taskId }, undefined, undefined, ctx);
      fakeNow += 5_000;
      const doneWrites = await captureStdoutWrites(true, () => invokeAgentSettled(captured, { aborted: false }, ctx));
      assert.deepEqual(doneWrites.map((b) => [...b]), [[0x07]]);
      assert.equal(
        stripVTControlCharacters(host.mounted.get(DONE_WIDGET_KEY).render(80)[0] ?? ""),
        "✓ done 14:32 · 12m",
      );
      for (const w of [1, 5, 10, 40]) {
        const rendered = host.mounted.get(DONE_WIDGET_KEY).render(w)[0] ?? "";
        assert.ok(plainTerminalWidth(rendered) <= w, `width=${w}`);
        if (hasPi110Host) assert.ok(visibleWidth(rendered) <= w, `host width=${w}`);
      }

      // Switching ctx.ui preserves the banner text on the new ui and unmounts the old one.
      for (const h of captured.handlers.get("before_agent_start") ?? []) await h({}, ctx2);
      fakeNow += 60_000;
      await captureStdoutWrites(false, () => invokeAgentSettled(captured, { aborted: false }, ctx2));
      assert.equal(host.mounted.has(DONE_WIDGET_KEY), false);
      assert.equal(
        stripVTControlCharacters(host2.mounted.get(DONE_WIDGET_KEY).render(80)[0] ?? ""),
        "✓ done 14:33 · 1m",
      );

      // Abort clears banner and resets start time.
      for (const h of captured.handlers.get("before_agent_start") ?? []) await h({}, ctx2);
      await invokeAgentSettled(captured, { aborted: true }, ctx2);
      assert.deepEqual(host2.mounted.get(DONE_WIDGET_KEY).render(80), []);
      fakeNow += 120_000;
      await captureStdoutWrites(false, () => invokeAgentSettled(captured, { aborted: false }, ctx2));
      assert.equal(
        stripVTControlCharacters(host2.mounted.get(DONE_WIDGET_KEY).render(80)[0] ?? ""),
        "✓ done 14:35",
      );
    } finally {
      Date.now = realNow;
      await captured.handlers.get("session_shutdown")![0]({}, ctx2);
      assert.equal(host.mounted.has(DONE_WIDGET_KEY), false);
      assert.equal(host2.mounted.has(DONE_WIDGET_KEY), false);
    }
  });

  it("clears waiting banner and timing on /goal stop and distinguishes failed, exhausted, and user-stopped runs", async () => {
    const realNow = Date.now;
    let fakeNow = new Date(2026, 11, 18, 15, 0, 0).getTime();
    Date.now = () => fakeNow;
    const captured = await loadExtension({ piKit: { ui: { bell: true } } });
    const host = createFakeWidgetHost();
    const ctx = makeGoalCtx(host.ui);
    const emitBeforeSettle = async (outcome: "completed" | "error" | "aborted") => {
      for (const h of captured.handlers.get("agent_before_settle") ?? []) {
        await h({ outcome, entries: [] }, ctx);
      }
    };
    const readBanner = () => host.mounted.get(DONE_WIDGET_KEY)?.render(80) ?? [];
    try {
      await captured.handlers.get("session_start")![0]({}, ctx);

      // P1: /goal stop while waiting_bg clears banner & resets taskStartedAt without ringing.
      await captured.commands.get("goal")!.handler("Run exp --max-turns 2", ctx);
      const startMsg1 = captured.sentMessages.at(-1)?.msg;
      for (const h of captured.handlers.get("before_agent_start") ?? []) {
        await h({ messageType: "custom", message: startMsg1 }, ctx);
      }
      const bgRes = await captured.tools.get("bash").execute(
        "tc-goal-stop-bg",
        { command: "sleep 0.2", background: true },
        undefined,
        undefined,
        ctx,
      );
      await emitBeforeSettle("completed");
      fakeNow += 10_000;
      await invokeAgentSettled(captured, { aborted: false }, ctx);
      assert.equal(stripVTControlCharacters(readBanner()[0] ?? ""), "• waiting 15:00 · 10s");

      const stopWrites = await captureStdoutWrites(true, () =>
        captured.commands.get("goal")!.handler("stop", ctx),
      );
      assert.equal(stopWrites.length, 0);
      assert.deepEqual(readBanner(), [], "/goal stop while waiting_bg must clear waiting banner");

      // Next independent task 1 hour later must not inherit the stopped goal's start time.
      fakeNow += 3_600_000;
      for (const h of captured.handlers.get("before_agent_start") ?? []) await h({}, ctx);
      fakeNow += 3_000;
      await emitBeforeSettle("completed");
      await captureStdoutWrites(false, () => invokeAgentSettled(captured, { aborted: false }, ctx));
      assert.equal(stripVTControlCharacters(readBanner()[0] ?? ""), "✓ done 16:00 · 3s");
      await captured.tools.get("bg_task").execute("tc-kill-goal-bg", { action: "kill", taskId: bgRes.details.taskId }, undefined, undefined, ctx);

      // P2: provider error shows failed with error tone and still rings.
      for (const h of captured.handlers.get("before_agent_start") ?? []) await h({}, ctx);
      fakeNow += 2_000;
      await emitBeforeSettle("error");
      const errWrites = await captureStdoutWrites(true, () => invokeAgentSettled(captured, { aborted: false }, ctx));
      assert.deepEqual(errWrites.map((b) => [...b]), [[0x07]]);
      const errRaw = readBanner()[0] ?? "";
      assert.ok(errRaw.includes(themeStub.getFgAnsi("error")));
      assert.equal(stripVTControlCharacters(errRaw), "✗ failed 16:00 · 2s");

      // P2: exhausted goal shows warning tone and does not leak to the next normal run.
      await captured.commands.get("goal")!.handler("Short budget --max-turns 1", ctx);
      const startMsg2 = captured.sentMessages.at(-1)?.msg;
      for (const h of captured.handlers.get("before_agent_start") ?? []) {
        await h({ messageType: "custom", message: startMsg2 }, ctx);
      }
      fakeNow += 60_000;
      await emitBeforeSettle("completed");
      const exhWrites = await captureStdoutWrites(true, () => invokeAgentSettled(captured, { aborted: false }, ctx));
      assert.deepEqual(exhWrites.map((b) => [...b]), [[0x07]]);
      const exhRaw = readBanner()[0] ?? "";
      assert.ok(exhRaw.includes(themeStub.getFgAnsi("warning")));
      assert.equal(stripVTControlCharacters(exhRaw), "! exhausted 16:01 · 1m");

      for (const h of captured.handlers.get("before_agent_start") ?? []) await h({}, ctx);
      fakeNow += 4_000;
      await emitBeforeSettle("completed");
      await captureStdoutWrites(false, () => invokeAgentSettled(captured, { aborted: false }, ctx));
      assert.equal(stripVTControlCharacters(readBanner()[0] ?? ""), "✓ done 16:01 · 4s");

      // P2: /goal stop while streaming hides banner and does not ring when that run settles.
      const busyCtx = makeGoalCtx(host.ui, { isIdle: false });
      await captured.commands.get("goal")!.handler("Stream stop --max-turns 2", ctx);
      const startMsg3 = captured.sentMessages.at(-1)?.msg;
      for (const h of captured.handlers.get("before_agent_start") ?? []) {
        await h({ messageType: "custom", message: startMsg3 }, ctx);
      }
      await captured.commands.get("goal")!.handler("stop", busyCtx);
      await emitBeforeSettle("completed");
      const streamStopWrites = await captureStdoutWrites(true, () =>
        invokeAgentSettled(captured, { aborted: false }, ctx),
      );
      assert.equal(streamStopWrites.length, 0);
      assert.deepEqual(readBanner(), []);
    } finally {
      Date.now = realNow;
      await captured.handlers.get("session_shutdown")![0]({}, ctx);
    }
  });
});
