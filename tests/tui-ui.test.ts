import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  charDisplayWidth,
  firstNonEmptyLine,
  formatElapsed,
  formatTimeoutCompact,
  sanitizeInlineText,
  truncateToWidth,
  wrapToWidth,
} from "../extensions/lib/tui-text.ts";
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
import extensionDefault from "../extensions/index.ts";

const PI_1_10_ROOT = path.join(
  os.homedir(),
  ".pi/agent/install/releases/1.10.0/node_modules/@earendil-works",
);
if (!existsSync(PI_1_10_ROOT)) {
  throw new Error(
    `Pi 1.10.0 host modules not found at ${PI_1_10_ROOT}; 1.10.0 compatibility verification cannot run.`,
  );
}

const piTuiHost: any = await import(`${PI_1_10_ROOT}/pi-tui/dist/index.js`);
const themeModule: any = await import(
  `${PI_1_10_ROOT}/pi-coding-agent/dist/modes/interactive/theme/theme.js`
);
themeModule.initTheme("dark");
const hostTheme: any = themeModule.getThemeByName("dark");
assert.ok(hostTheme, "Pi 1.10.0 dark theme must load");
const customMessageModule: any = await import(
  `${PI_1_10_ROOT}/pi-coding-agent/dist/modes/interactive/components/custom-message.js`
);
const visibleWidth = piTuiHost.visibleWidth as (text: string) => number;
const CustomMessageComponent = customMessageModule.CustomMessageComponent as new (
  message: any,
  renderer: any,
  markdownTheme?: any,
  outputPad?: number,
) => { render(width: number): string[]; dispose?(): void; setExpanded?(expanded: boolean): void };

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
        mounted.set(key, content(tui, hostTheme));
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
    on(event: string, handler: (...args: any[]) => any): void {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    appendEntry(): void {},
    sendMessage(): void {},
  };
  return { pi: pi as unknown as ExtensionAPI, tools, commands, messageRenderers, handlers };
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

    const raw = "中文abc😀";
    assert.equal(truncateToWidth(raw, 0), "");
    assert.equal(truncateToWidth(raw, 4), "中…");
    assert.equal(truncateToWidth(raw, 1), "…");
    assert.equal(truncateToWidth(raw, 9), raw);
    for (let width = 1; width <= 10; width += 1) {
      assert.ok(visibleWidth(truncateToWidth(raw, width)) <= width, `width=${width}`);
    }
  });

  it("wraps multi-line text while preserving lines and staying within width", () => {
    const raw = "line1\n\tindent中文😀end\n\nlast";
    assert.deepEqual(wrapToWidth(raw, 80), ["line1", "  indent中文😀end", "", "last"]);
    for (const width of [1, 2, 3, 4, 6, 10]) {
      const lines = wrapToWidth(raw, width);
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= width, `width=${width} line=${JSON.stringify(line)}`);
        assert.ok(!line.includes("\x1b"));
      }
    }
    const narrow = wrapToWidth("中文", 1);
    assert.deepEqual(narrow, ["…", "…"]);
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
      hostTheme.fg(color, text),
    );
    assert.ok(coloredLines[0]!.includes(hostTheme.getFgAnsi("accent")));
    assert.ok(stripVTControlCharacters(coloredLines[2]!).includes("[other branch]"));

    for (const width of [1, 5, 10, 20, 30, 80, 120]) {
      const lines = formatBgWidgetLines(tasks, 1, now, 0, width);
      assert.equal(lines.length, 4, `width=${width}`);
      for (const line of lines) {
        assert.ok(visibleWidth(line) <= width, `width=${width} line=${JSON.stringify(line)}`);
        assert.ok(!line.includes("\x1b"), "plain output must not contain ANSI");
      }
      const painted = formatBgWidgetLines(tasks, 1, now, 1, width, (color, text) =>
        hostTheme.fg(color, text),
      );
      for (const line of painted) {
        assert.ok(visibleWidth(line) <= width, `colored width=${width} line=${JSON.stringify(line)}`);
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
    const captured = createFakePi();
    await extensionDefault(captured.pi);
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
    assert.equal(host.factoryCalls.length, 1);
    const component = host.mounted.get(BG_WIDGET_KEY);
    assert.ok(component);

    // Simulate /reload's resetExtensionUI() -> clearExtensionWidgets() early dispose.
    component.dispose();
    host.mounted.delete(BG_WIDGET_KEY);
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
      1,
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
      hostTheme,
    );
    assert.ok(success);
    const successLines = success.render(80) as string[];
    assert.equal(successLines.length, 1);
    const successPlain = stripVTControlCharacters(successLines[0]!);
    assert.equal(
      successPlain,
      "✓ bg-1-a3f892 · exit 0 · 02:14 · npm run test",
    );
    assert.equal(successLines[0]!.includes(hostTheme.getFgAnsi("success")), true);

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
      hostTheme,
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
    assert.ok(timeoutLine.includes(hostTheme.getFgAnsi("error")));

    const failed = renderer(
      makeMessage({
        taskId: "bg-3-fail",
        command: "bash broken",
        status: "failed",
        exitCode: 2,
        durationMs: 1200,
      }),
      makeRenderOptions(false),
      hostTheme,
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
      hostTheme,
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
    assert.equal(renderer(valid, makeRenderOptions(true), hostTheme), undefined);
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
        renderer(makeMessage(details), makeRenderOptions(false), hostTheme),
        undefined,
        JSON.stringify(details),
      );
    }
  });

  it("keeps custom collapsed lines within width and works inside real Pi 1.10.0 CustomMessageComponent", () => {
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
