import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveAgentDir } from "../lib/agent-loader.ts";
import {
  BgTaskManager,
  DEFAULT_MAX_TIMEOUT_SECONDS,
  DEFAULT_YIELD_SECONDS,
  type BgTaskCompletionEvent,
  type BgTaskRecord,
} from "../lib/bg-task-manager.ts";
import {
  DEFAULT_SYNC_MAX_BYTES,
  DEFAULT_SYNC_MAX_LINES,
  formatSize,
  type PersistedFileState,
  type TailSnapshot,
} from "../lib/bash-output-buffer.ts";
import type { HostMode, RuntimeState } from "../lib/runtime-state.ts";
import {
  appendBridgeBadge,
  bridgeBadge,
  estimateTextWidth,
  formatElapsed,
  formatTimeoutCompact,
  sanitizeInlineText,
  truncateToWidth,
} from "../lib/tui-text.ts";

export interface AsyncBashWakeDecision {
  triggerTurn: boolean;
  extraNote?: string;
}

export type BgWakeDisposition = "send" | "defer" | "drop";
export type BgWakeMessage = Parameters<ExtensionAPI["sendMessage"]>[0];

export interface AsyncBashOptions {
  manager?: BgTaskManager;
  getBridgeLabel?: () => string | undefined;
  decideWake?: (
    event: BgTaskCompletionEvent,
    state: RuntimeState,
    ctx?: ExtensionContext,
  ) => AsyncBashWakeDecision;
  onTaskPublished?: (task: BgTaskRecord) => void;
  onBgComplete?: (
    event: BgTaskCompletionEvent,
    triggerTurn: boolean,
    message: BgWakeMessage,
    ctx?: ExtensionContext,
  ) => BgWakeDisposition | void;
}

const BASH_INPUT_SCHEMA = {
  type: "object",
  properties: {
    command: {
      type: "string",
      description: "Shell command to execute",
    },
    timeout: {
      type: "number",
      description: `Hard timeout in seconds (optional, finite positive number, default ${DEFAULT_MAX_TIMEOUT_SECONDS}s).`,
    },
    background: {
      type: "boolean",
      description:
        "Run immediately in the background in interactive/RPC sessions (ignored in json/print mode, /plan mode, or nested calls).",
    },
    yieldSeconds: {
      type: "number",
      description: `Auto-yield window in seconds before moving a running command to the background in interactive/RPC sessions (optional, default ${DEFAULT_YIELD_SECONDS}s; leave unset unless a command must stay synchronous).`,
    },
  },
  required: ["command"],
  additionalProperties: false,
} as const;

const BASH_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    output: {
      type: "string",
      description: "Combined stdout and stderr, possibly truncated",
    },
    truncated: {
      type: "boolean",
    },
    full_output_path: {
      type: "string",
      description: "Full output, when truncated",
    },
    full_output_error: {
      type: "string",
      description: "Why the full output could not be saved, when truncated and saving failed",
    },
    exit_code: {
      type: "number",
    },
    wall_time_seconds: {
      type: "number",
    },
  },
  required: ["output", "truncated", "exit_code", "wall_time_seconds"],
} as const;

const BG_TASK_SCHEMA = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["list", "tail", "kill"],
      description: "Background task operation: list all tasks, tail recent output lines, or kill a running task.",
    },
    taskId: {
      type: "string",
      description: "Target background task ID (required for 'tail' and 'kill').",
    },
    lines: {
      type: "integer",
      minimum: 1,
      maximum: 500,
      description: "Number of tail lines to return for action='tail' (default 100, max 500).",
    },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

function buildShellEnv(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): NodeJS.ProcessEnv {
  const binDir = path.join(resolveAgentDir(), "bin");
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const currentPath = process.env[pathKey] ?? "";
  const pathEntries = currentPath.split(path.delimiter).filter(Boolean);
  const hasBinDir = pathEntries.includes(binDir);
  const updatedPath = hasBinDir
    ? currentPath
    : [binDir, currentPath].filter(Boolean).join(path.delimiter);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    [pathKey]: updatedPath,
  };

  // Clear potentially inherited PI_* session variables before reconstructing from current ctx
  // so --no-session never leaks a parent process's PI_SESSION_FILE.
  delete env.PI_SESSION_ID;
  delete env.PI_SESSION_FILE;
  delete env.PI_PROVIDER;
  delete env.PI_MODEL;
  delete env.PI_REASONING_LEVEL;

  const sessionId = ctx.sessionManager?.getSessionId?.();
  if (sessionId) {
    env.PI_SESSION_ID = sessionId;
  }
  const sessionFile = ctx.sessionManager?.getSessionFile?.();
  if (sessionFile) {
    env.PI_SESSION_FILE = sessionFile;
  }
  if (ctx.model) {
    env.PI_PROVIDER = ctx.model.provider;
    env.PI_MODEL = ctx.model.id;
  }
  const thinkingLevel = ctx.thinkingLevel ?? pi.getThinkingLevel?.();
  if (thinkingLevel) {
    env.PI_REASONING_LEVEL = thinkingLevel;
  }

  return env;
}

function outputFileDetails(fileState: PersistedFileState): Record<string, unknown> {
  if (fileState.kind === "saved" && fileState.path) {
    return { fullOutputPath: fileState.path };
  }
  if (fileState.kind === "failed" && fileState.error) {
    return { fullOutputError: fileState.error };
  }
  return {};
}

function formatSyncOutput(
  snapshot: TailSnapshot,
  lastLineBytes: number,
  fileState: PersistedFileState,
  emptyText = "(no output)",
): { text: string; details?: Record<string, unknown> } {
  let text = snapshot.content || emptyText;
  let details: Record<string, unknown> | undefined;

  if (snapshot.truncated) {
    details = {
      truncation: snapshot,
      ...outputFileDetails(fileState),
    };
    const fullOutput =
      fileState.kind === "failed"
        ? `Could not save the full output: ${fileState.error}`
        : `Full output: ${fileState.path}`;
    const startLine = snapshot.totalLines - snapshot.outputLines + 1;
    const endLine = snapshot.totalLines;
    if (snapshot.lastLinePartial) {
      const lastLineSize = formatSize(lastLineBytes);
      text += `\n\n[Showing last ${formatSize(snapshot.outputBytes)} of line ${startLine} (line is ${lastLineSize}). ${fullOutput}]`;
    } else if (snapshot.truncatedBy === "lines") {
      text += `\n\n[Showing lines ${startLine}-${endLine} of ${snapshot.totalLines}. ${fullOutput}]`;
    } else {
      text += `\n\n[Showing lines ${startLine}-${endLine} of ${snapshot.totalLines} (${formatSize(DEFAULT_SYNC_MAX_BYTES)} limit). ${fullOutput}]`;
    }
  }

  return { text, details };
}

function appendStatus(text: string, status: string): string {
  return `${text ? `${text}\n\n` : ""}${status}`;
}

function formatCommandPreview(command: string, maxLen = 72): string {
  const oneLine = command.replace(/\s+/g, " ").trim();
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen - 3)}...` : oneLine;
}

function formatTaskLine(task: BgTaskRecord, currentBranchEpoch: number): string {
  const branchTag = task.branchEpoch !== currentBranchEpoch ? " [other-branch]" : "";
  const exitPart = task.exitCode !== null && task.exitCode !== undefined ? ` exit=${task.exitCode}` : "";
  const logPart = task.fileError
    ? ` fileError=${task.fileError}`
    : task.logPath
      ? ` log=${task.logPath}`
      : "";
  return `- ${task.id} [${task.status}${branchTag}]${exitPart}${logPart} :: ${formatCommandPreview(task.command)}`;
}

function formatTaskListText(tasks: BgTaskRecord[], currentBranchEpoch: number): string {
  if (tasks.length === 0) {
    return "No background bash tasks.";
  }
  const running = tasks.filter((t) => t.status === "running");
  const finished = tasks.filter((t) => t.status !== "running");
  const lines: string[] = [];
  if (running.length > 0) {
    lines.push(`Running (${running.length}):`);
    for (const task of running) {
      lines.push(formatTaskLine(task, currentBranchEpoch));
    }
  }
  if (finished.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(`Finished (${finished.length}):`);
    for (const task of finished) {
      lines.push(formatTaskLine(task, currentBranchEpoch));
    }
  }
  return lines.join("\n");
}

export const BG_WIDGET_KEY = "bg-tasks";
export const BG_WIDGET_INTERVAL_MS = 200;
export const MAX_BG_WIDGET_ROWS = 3;
export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

type BgWidgetColor = "accent" | "muted" | "warning" | "success";
export type BgWidgetColorize = (color: BgWidgetColor, text: string) => string;
export type BgWidgetTask = Pick<
  BgTaskRecord,
  "id" | "command" | "status" | "branchEpoch" | "startedAt" | "timeoutSeconds"
>;

export function formatBgWidgetLines(
  tasks: readonly BgWidgetTask[],
  currentBranchEpoch: number,
  nowMs: number,
  frameIndex: number,
  width: number,
  colorize?: BgWidgetColorize,
  bridgeLabel?: string,
): string[] {
  const running = tasks
    .filter((task) => task.status === "running")
    .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  if (running.length === 0) return [];

  const cols = Math.max(1, width);
  const frame =
    ((frameIndex % SPINNER_FRAMES.length) + SPINNER_FRAMES.length) % SPINNER_FRAMES.length;
  const spinner = SPINNER_FRAMES[frame]!;
  const paint = (color: BgWidgetColor, text: string): string =>
    colorize ? colorize(color, text) : text;
  const lines: string[] = [];

  for (const task of running.slice(0, MAX_BG_WIDGET_ROWS)) {
    const elapsed = formatElapsed(nowMs - task.startedAt);
    const timeout = formatTimeoutCompact(task.timeoutSeconds);
    const branchTag = task.branchEpoch !== currentBranchEpoch ? " [other branch]" : "";
    const command = sanitizeInlineText(task.command);
    const hasCommand = command.length > 0;
    const headPlain = `${spinner} ${task.id} · ${elapsed} / ${timeout}${branchTag}`;
    const fullPlain = hasCommand ? `${headPlain} · ${command}` : headPlain;
    const headWidth = estimateTextWidth(headPlain);
    const badge = lines.length === 0 ? bridgeBadge(bridgeLabel, cols - headWidth - 2) : "";
    const leftWidth = badge ? cols - badge.length - 2 : cols;
    const remain = leftWidth - headWidth - (hasCommand ? estimateTextWidth(" · ") : 0);

    let line: string;
    if (remain > 0 || badge) {
      line =
        paint("accent", `${spinner} ${task.id}`) +
        paint("muted", ` · ${elapsed} / ${timeout}`) +
        (branchTag ? paint("warning", branchTag) : "");
      if (hasCommand && remain > 0) {
        line += paint("muted", " · ") + truncateToWidth(command, remain);
      }
    } else {
      line = paint("accent", truncateToWidth(fullPlain, leftWidth));
    }
    lines.push(appendBridgeBadge(line, badge, cols, paint));
  }

  const extra = running.length - MAX_BG_WIDGET_ROWS;
  if (extra > 0) {
    const summary = truncateToWidth(`… 另有 ${extra} 个后台任务（/tasks 查看）`, cols);
    lines.push(paint("muted", summary));
  }

  return lines;
}

function isDetailsRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatWakeMessageContent(
  event: BgTaskCompletionEvent,
  extraNote?: string,
): string {
  const { task, tailPreview, shellExitedBeforeTimeout } = event;
  const durationSec =
    task.durationMs !== undefined ? `${(task.durationMs / 1000).toFixed(1)}s` : "unknown";
  const headerLines = [
    `[bg-task-done] Task ${task.id} finished with status=${task.status}` +
      (task.exitCode !== null && task.exitCode !== undefined ? ` exitCode=${task.exitCode}` : "") +
      ` duration=${durationSec}`,
    `Command: ${formatCommandPreview(task.command, 160)}`,
  ];

  if (task.fileError) {
    headerLines.push(`Log error: ${task.fileError}`);
  } else if (task.logPath) {
    headerLines.push(`Log file: ${task.logPath}`);
  }

  if (event.errorMessage) {
    headerLines.push(`Error: ${event.errorMessage}`);
  }

  if (shellExitedBeforeTimeout) {
    headerLines.push(
      `Note: The shell exited with code ${shellExitedBeforeTimeout.exitCode} after ${shellExitedBeforeTimeout.afterSeconds}s, but background processes it started kept writing output until timeout.`,
    );
  }

  if (extraNote) {
    headerLines.push(extraNote);
  }

  const previewText = tailPreview.content.trim();
  if (previewText.length > 0) {
    const truncatedHint = tailPreview.truncated
      ? ` (last ${tailPreview.outputLines} of ${tailPreview.totalLines} lines; use bg_task(tail) or read(logPath) for full output)`
      : "";
    headerLines.push("", `Output tail${truncatedHint}:`, previewText);
  } else {
    headerLines.push("", "(no output)");
  }

  return headerLines.join("\n");
}

export function registerAsyncBash(
  pi: ExtensionAPI,
  state: RuntimeState,
  options?: AsyncBashOptions,
): {
  manager: BgTaskManager;
  refreshStatus: (ctx?: ExtensionContext) => void;
  isWidgetMounted: () => boolean;
  disposeWidget: () => void;
} {
  let latestCtx: ExtensionContext | undefined;
  let mountedWidget:
    | {
        ui: ExtensionContext["ui"];
        requestRender: () => void;
        dispose: () => void;
      }
    | undefined;

  const disposeWidget = (): void => {
    const current = mountedWidget;
    mountedWidget = undefined;
    if (!current) return;
    current.dispose();
    current.ui.setWidget(BG_WIDGET_KEY, undefined);
  };

  const refreshStatus = (ctx?: ExtensionContext): void => {
    if (ctx) {
      latestCtx = ctx;
    }
    if (state.shuttingDown) {
      disposeWidget();
      return;
    }
    const targetCtx = ctx ?? latestCtx;
    if (!targetCtx?.hasUI) return;

    const running = manager.listTasks().filter((task) => task.status === "running");
    if (targetCtx.mode !== "tui") {
      if (mountedWidget) disposeWidget();
      targetCtx.ui.setStatus(
        BG_WIDGET_KEY,
        running.length > 0 ? `bg:${running.length}` : undefined,
      );
      return;
    }

    targetCtx.ui.setStatus(BG_WIDGET_KEY, undefined);
    if (running.length === 0) {
      disposeWidget();
      return;
    }
    if (mountedWidget?.ui === targetCtx.ui) {
      mountedWidget.requestRender();
      return;
    }

    disposeWidget();
    const ui = targetCtx.ui;
    ui.setWidget(
      BG_WIDGET_KEY,
      (tui, theme) => {
        let frameIndex = 0;
        let timer: ReturnType<typeof setInterval> | undefined;
        let disposed = false;
        const dispose = (): void => {
          if (disposed) return;
          disposed = true;
          if (timer !== undefined) clearInterval(timer);
          if (mountedWidget?.dispose === dispose) {
            mountedWidget = undefined;
          }
        };
        timer = setInterval(() => {
          if (disposed) return;
          frameIndex = (frameIndex + 1) % SPINNER_FRAMES.length;
          tui.requestRender();
        }, BG_WIDGET_INTERVAL_MS);
        timer.unref?.();
        mountedWidget = {
          ui,
          requestRender: () => tui.requestRender(),
          dispose,
        };
        return {
          render(width: number): string[] {
            return formatBgWidgetLines(
              manager.listTasks(),
              state.branchEpoch,
              Date.now(),
              frameIndex,
              width,
              (color, text) => theme.fg(color, text),
              options?.getBridgeLabel?.(),
            );
          },
          invalidate(): void {},
          dispose,
        };
      },
      { placement: "aboveEditor" },
    );
  };

  const handleBackgroundComplete = (event: BgTaskCompletionEvent): void => {
    if (state.shuttingDown) {
      return;
    }
    refreshStatus();

    // Isolate cross-branch tasks: keep them visible in /tasks and bg_task,
    // but never wake or inject messages into a different session_tree branch.
    if (event.task.branchEpoch !== state.branchEpoch) {
      return;
    }

    const decision: AsyncBashWakeDecision = options?.decideWake
      ? options.decideWake(event, state, latestCtx)
      : { triggerTurn: true };

    const message: BgWakeMessage = {
      customType: "bg-task-done",
      content: formatWakeMessageContent(event, decision.extraNote),
      display: true,
      details: {
        taskId: event.task.id,
        command: event.task.command,
        status: event.task.status,
        exitCode: event.task.exitCode,
        durationMs: event.task.durationMs,
        branchEpoch: event.task.branchEpoch,
        goalRunId: event.task.goalRunId,
        logPath: event.task.logPath,
        fileError: event.task.fileError,
      },
    };

    const disposition = options?.onBgComplete?.(event, decision.triggerTurn, message, latestCtx);
    if (disposition === "defer" || disposition === "drop") {
      return;
    }

    pi.sendMessage(message, {
      triggerTurn: decision.triggerTurn,
      deliverAs: "followUp",
    });
  };

  const manager =
    options?.manager ??
    new BgTaskManager({
      stateBgTasks: state.bgTasks,
      onTaskPublished: (task) => {
        refreshStatus();
        options?.onTaskPublished?.(task);
      },
      onTaskUpdated: () => refreshStatus(),
      onBackgroundComplete: handleBackgroundComplete,
    });

  // Override built-in bash tool; omit renderCall/renderResult to inherit native shell renderers.
  pi.registerTool({
    name: "bash",
    label: "bash",
    description: `Execute a bash command in the current working directory. Returns stdout and stderr (truncated to last ${DEFAULT_SYNC_MAX_LINES} lines or ${DEFAULT_SYNC_MAX_BYTES / 1024}KB; full output is saved to a temp file when truncated or moved to background). Default hard timeout is ${DEFAULT_MAX_TIMEOUT_SECONDS}s. In interactive/RPC sessions (when not in /plan mode), commands running past yieldSeconds (default ${DEFAULT_YIELD_SECONDS}s) or with background=true run in the background and return taskId + logPath.`,
    promptSnippet:
      "Execute bash commands (ls, grep, find, etc.); long-running commands auto-yield to background in interactive/RPC sessions",
    promptGuidelines: [
      "You can inspect PI_* environment variables for current model and session details.",
      "In interactive/RPC sessions, bash commands exceeding the yield window move to the background and return a taskId and logPath. The system automatically wakes you with a [bg-task-done] message and output tail when it finishes—do not poll with sleep or repeated bg_task(tail); if you have no independent parallel work, end your turn and wait for wakeup. Use bg_task(list/tail/kill) or read(logPath) only to check progress once or stop a task.",
    ],
    parameters: BASH_INPUT_SCHEMA as any,
    outputSchema: BASH_OUTPUT_SCHEMA as any,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    async execute(toolCallId, rawParams, signal, onUpdate, ctx) {
      latestCtx = ctx;
      const params = (rawParams ?? {}) as {
        command?: unknown;
        timeout?: unknown;
        background?: unknown;
        yieldSeconds?: unknown;
      };

      const rawCommand = typeof params.command === "string" ? params.command : "";
      const settings = typeof pi.getSettings === "function" ? pi.getSettings() : undefined;
      const commandPrefix = settings?.shellCommandPrefix;
      const resolvedCommand = commandPrefix ? `${commandPrefix}\n${rawCommand}` : rawCommand;
      const env = buildShellEnv(pi, ctx);

      const hostMode: HostMode = (ctx.mode as HostMode | undefined) ?? state.hostMode;
      state.hostMode = hostMode;
      const isNestedCall = toolCallId.includes("/");
      const isInteractiveOrRpc = hostMode === "tui" || hostMode === "rpc";
      const allowBackground = isInteractiveOrRpc && !state.plan.active && !isNestedCall;

      if (onUpdate) {
        onUpdate({ content: [], details: undefined });
      }

      const result = await manager.runBash({
        command: resolvedCommand,
        displayCommand: rawCommand,
        cwd: ctx.cwd,
        env,
        shellPath: settings?.shellPath,
        allowBackground,
        background: typeof params.background === "boolean" ? params.background : undefined,
        yieldSeconds: params.yieldSeconds !== undefined ? (params.yieldSeconds as number) : undefined,
        timeoutSeconds: params.timeout !== undefined ? (params.timeout as number) : undefined,
        signal,
        onUpdate: onUpdate
          ? (snapshot, fileState) => {
              onUpdate({
                content: [{ type: "text", text: snapshot.content || "" }],
                details: {
                  truncation: snapshot.truncated ? snapshot : undefined,
                  ...outputFileDetails(fileState),
                },
              });
            }
          : undefined,
        meta: {
          branchEpoch: state.branchEpoch,
          goalRunId: state.currentRunGoalId ?? undefined,
          bridgeTaskId: state.currentRunBridgeTaskId ?? undefined,
        },
      });

      if (result.kind === "backgrounded") {
        refreshStatus(ctx);
        const task = result.task;
        const lines = [
          `Command moved to background.`,
          `taskId: ${task.id}`,
          `status: ${task.status}`,
        ];
        if (task.fileError) {
          lines.push(`fileError: ${task.fileError}`);
        } else if (task.logPath) {
          lines.push(`logPath: ${task.logPath}`);
        }
        const preview = result.tailPreview.content.trim();
        if (preview.length > 0) {
          lines.push("", "Recent output:", preview);
        }
        lines.push(
          "",
          "You will be woken automatically with a [bg-task-done] message and output tail when this task finishes.",
          "Do not poll with sleep or repeated bg_task(tail); if you have no other independent work to do right now, end your turn and wait for automatic wakeup.",
          "Use bg_task(list/tail/kill) or read(logPath) only if you need to check progress once or cancel this task.",
        );

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: {
            backgrounded: true,
            taskId: task.id,
            status: task.status,
            logPath: task.logPath,
            ...(task.logPath ? { fullOutputPath: task.logPath } : {}),
            ...(task.fileError ? { fullOutputError: task.fileError } : {}),
          },
        };
      }

      if (result.kind === "aborted") {
        const { text } = formatSyncOutput(result.snapshot, result.lastLineBytes, result.fileState, "");
        throw new Error(appendStatus(text, "Command aborted"));
      }

      if (result.kind === "timed_out") {
        const { text } = formatSyncOutput(result.snapshot, result.lastLineBytes, result.fileState, "");
        let status = `Command timed out after ${result.timeoutSeconds} seconds`;
        if (result.shellExited) {
          status += `. The shell exited with code ${result.shellExited.exitCode} after ${result.shellExited.afterSeconds} seconds, but background processes it started kept writing output until the timeout.`;
        }
        throw new Error(appendStatus(text, status));
      }

      // Completed synchronously
      const { text: outputText, details } = formatSyncOutput(
        result.snapshot,
        result.lastLineBytes,
        result.fileState,
      );
      const structuredContent = {
        output: result.structuredOutput.content,
        truncated: result.structuredOutput.truncated,
        ...(result.structuredOutput.truncated &&
        result.fileState.kind === "saved" &&
        result.fileState.path
          ? { full_output_path: result.fileState.path }
          : {}),
        ...(result.structuredOutput.truncated &&
        result.fileState.kind === "failed" &&
        result.fileState.error
          ? { full_output_error: result.fileState.error }
          : {}),
        exit_code: result.exitCode,
        wall_time_seconds: result.wallTimeSeconds,
      };

      if (result.exitCode !== 0) {
        return {
          content: [
            {
              type: "text",
              text: appendStatus(outputText, `Command exited with code ${result.exitCode}`),
            },
          ],
          details,
          structuredContent,
          isError: true,
        };
      }

      return {
        content: [{ type: "text", text: outputText }],
        details,
        structuredContent,
      };
    },
  });

  pi.registerTool({
    name: "bg_task",
    label: "bg_task",
    description:
      "Inspect or manage background bash tasks: list tasks, tail recent log lines, or kill a running task.",
    promptSnippet: "List, tail output of, or kill background bash tasks started by bash",
    parameters: BG_TASK_SCHEMA as any,
    async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
      latestCtx = ctx;
      const params = (rawParams ?? {}) as {
        action?: unknown;
        taskId?: unknown;
        lines?: unknown;
      };
      const action = params.action;

      if (action === "list") {
        const tasks = manager.listTasks();
        return {
          content: [{ type: "text", text: formatTaskListText(tasks, state.branchEpoch) }],
          details: { count: tasks.length, tasks },
        };
      }

      const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
      if (taskId.length === 0) {
        return {
          content: [{ type: "text", text: `bg_task action '${String(action)}' requires a non-empty 'taskId'.` }],
          details: {},
          isError: true,
        };
      }

      if (action === "tail") {
        const lines = typeof params.lines === "number" ? params.lines : 100;
        const res = await manager.tailTask(taskId, lines);
        if (!res.ok) {
          return {
            content: [{ type: "text", text: res.reason }],
            details: { taskId },
            isError: true,
          };
        }
        const header = [
          `taskId: ${res.task.id} status=${res.task.status}` +
            (res.task.exitCode !== null && res.task.exitCode !== undefined
              ? ` exitCode=${res.task.exitCode}`
              : ""),
        ];
        if (res.task.fileError) {
          header.push(`fileError: ${res.task.fileError} (showing retained in-memory tail only)`);
        } else if (res.task.logPath) {
          header.push(`logPath: ${res.task.logPath}`);
        }
        if (res.truncatedByBytes) {
          const windowLabel = formatSize(res.windowBytes ?? 1024 * 1024);
          const totalLabel =
            res.totalFileBytes !== undefined ? ` of ${formatSize(res.totalFileBytes)} file` : "";
          const partialNote = res.partialFirstLine ? ", first line is partial" : "";
          header.push(
            `[Truncated: tail read hit ${windowLabel} byte window${totalLabel} (showing ${res.returnedLines} line(s)${partialNote}). Use read(logPath) to inspect earlier content.]`,
          );
        }
        const body = res.content.length > 0 ? res.content : "(no output)";
        return {
          content: [{ type: "text", text: `${header.join("\n")}\n\n${body}` }],
          details: {
            taskId: res.task.id,
            status: res.task.status,
            logPath: res.task.logPath,
            fileError: res.task.fileError,
            truncated: res.truncatedByBytes,
            partialFirstLine: res.partialFirstLine,
          },
        };
      }

      if (action === "kill") {
        const res = await manager.killTask(taskId);
        refreshStatus(ctx);
        if (!res.ok) {
          return {
            content: [{ type: "text", text: res.reason ?? `Failed to kill task '${taskId}'.` }],
            details: { taskId },
            isError: true,
          };
        }
        const msg = res.alreadyFinished
          ? `Task ${taskId} was already finished (status=${res.task?.status}).`
          : `Task ${taskId} cancelled (status=${res.task?.status}).`;
        return {
          content: [{ type: "text", text: msg }],
          details: {
            taskId,
            alreadyFinished: res.alreadyFinished,
            status: res.task?.status,
          },
        };
      }

      return {
        content: [{ type: "text", text: `Unsupported bg_task action '${String(action)}'.` }],
        details: {},
        isError: true,
      };
    },
  });

  pi.registerCommand("tasks", {
    description: "List running and finished background bash tasks",
    handler: async (_args, ctx) => {
      latestCtx = ctx;
      refreshStatus(ctx);
      const summary = formatTaskListText(manager.listTasks(), state.branchEpoch);
      if (ctx.hasUI) {
        ctx.ui.notify(summary, "info");
      }
    },
  });

  if (typeof pi.registerMessageRenderer === "function") {
    pi.registerMessageRenderer("bg-task-done", (message, options, theme) => {
      if (options.expanded === true) return undefined;
      const details = message.details;
      if (
        !isDetailsRecord(details) ||
        typeof details.taskId !== "string" ||
        typeof details.status !== "string"
      ) {
        return undefined;
      }

      const status = sanitizeInlineText(details.status);
      const exitCode = typeof details.exitCode === "number" ? details.exitCode : undefined;
      const success = status === "completed" && exitCode === 0;
      const parts = [sanitizeInlineText(details.taskId)];
      if (success) {
        parts.push("exit 0");
      } else if (status === "timed_out" || status === "cancelled") {
        parts.push(status);
      } else if (exitCode !== undefined) {
        parts.push(`exit ${exitCode}`);
      } else {
        parts.push(status);
      }
      if (typeof details.durationMs === "number" && Number.isFinite(details.durationMs)) {
        parts.push(formatElapsed(details.durationMs));
      }
      if (typeof details.command === "string") {
        const command = sanitizeInlineText(details.command);
        if (command) parts.push(command);
      }
      if (typeof details.fileError === "string") {
        const fileError = sanitizeInlineText(details.fileError);
        if (fileError) parts.push(`log error: ${fileError}`);
      }
      const plain = `${success ? "✓" : "✗"} ${parts.filter((part) => part.length > 0).join(" · ")}`;

      return {
        render(width: number): string[] {
          if (width <= 0) return [];
          const truncated = truncateToWidth(plain, Math.max(1, width));
          return [theme.fg(success ? "success" : "error", truncated)];
        },
        invalidate(): void {},
      };
    });
  }

  return { manager, refreshStatus, disposeWidget, isWidgetMounted: () => mountedWidget !== undefined };
}
