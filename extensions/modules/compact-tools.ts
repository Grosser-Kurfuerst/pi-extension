import type { Component } from "@earendil-works/pi-tui";
import type {
  ExtensionAPI,
  Theme,
  ToolRenderContext,
  ToolRendererResolver,
  ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  charDisplayWidth,
  firstNonEmptyLine,
  sanitizeInlineText,
  truncateToWidth,
  wrapToWidth,
} from "../lib/tui-text.ts";

interface RowMeta {
  hasResult: boolean;
  lineCount: number;
  hint?: string;
  errorPreview?: string;
  initializedShellTimer?: boolean;
  delegatedShellPartial?: boolean;
}

type AnyRenderContext = ToolRenderContext<any, any>;
type Tone = "error" | "success" | "accent" | "muted" | "borderMuted";

const compactComponents = new WeakSet<object>();
const innerComponents = new WeakMap<object, Component>();
const rowMeta = new WeakMap<object, RowMeta>();

function markCompact<T extends Component>(component: T): T {
  compactComponents.add(component);
  return component;
}

const EMPTY_COMPONENT: Component = markCompact({
  render: () => [],
  invalidate(): void {},
});

function isShellTool(name: string): boolean {
  return name === "bash" || name === "powershell";
}

function getRowMeta(state: object): RowMeta {
  let meta = rowMeta.get(state);
  if (!meta) {
    meta = { hasResult: false, lineCount: 0 };
    rowMeta.set(state, meta);
  }
  return meta;
}

function delegateContext(ctx: AnyRenderContext, expanded?: boolean): AnyRenderContext {
  let lastComponent = ctx.lastComponent;
  if (lastComponent && compactComponents.has(lastComponent)) {
    lastComponent = innerComponents.get(lastComponent);
  }
  return { ...ctx, lastComponent, expanded: expanded ?? ctx.expanded };
}

function wrapExpanded(
  child: Component,
  options: {
    isCall: boolean;
    isError: boolean;
    showBar: boolean;
    barColor: "error" | "borderMuted";
    theme: Theme;
  },
): Component {
  const { isCall, isError, showBar, barColor, theme } = options;
  const wrapper: Component = {
    render(width: number): string[] {
      if (width < 4) {
        return isCall ? [isError ? "✗" : "…"] : [];
      }
      if (!showBar) return child.render(width) as string[];
      const prefix = theme.fg(barColor, "│ ");
      return (child.render(width - 2) as string[]).map((line) => prefix + line);
    },
    invalidate(): void {
      child.invalidate?.();
    },
  };
  markCompact(wrapper);
  innerComponents.set(wrapper, child);
  return wrapper;
}

function estimateWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += charDisplayWidth(ch);
  }
  return width;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function summarizeToolArgs(toolName: string, args: unknown): string {
  if (!isRecord(args)) return "";
  const text = (value: unknown): string =>
    typeof value === "string" && value.length > 0 ? value : "";
  switch (toolName) {
    case "read": {
      const filePath = text(args.path) || text(args.file_path);
      const offset =
        typeof args.offset === "number" && Number.isFinite(args.offset)
          ? `:${args.offset}`
          : text(args.offset);
      return filePath ? `${filePath}${offset}` : "";
    }
    case "write":
    case "edit": {
      return text(args.path) || text(args.file_path);
    }
    case "bash":
    case "powershell": {
      return text(args.command);
    }
    case "grep": {
      return text(args.pattern);
    }
    case "find":
    case "ls": {
      return text(args.path) || text(args.pattern);
    }
    case "subagent": {
      return text(args.agent);
    }
    case "bg_task": {
      const action = text(args.action);
      const taskId = text(args.taskId);
      return action ? (taskId ? `${action} ${taskId}` : action) : taskId;
    }
    case "web_search": {
      return text(args.query);
    }
    case "web_fetch": {
      return text(args.url);
    }
    default: {
      for (const value of Object.values(args)) {
        if (typeof value === "string" && value.trim().length > 0) return value;
      }
      return "";
    }
  }
}

function formatDurationMs(durationMs: number | undefined): string | undefined {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
    return undefined;
  }
  return durationMs < 100 ? `${Math.round(durationMs)}ms` : `${(durationMs / 1000).toFixed(1)}s`;
}

function computeHint(toolName: string, details: unknown): string | undefined {
  if (!isRecord(details)) return undefined;
  if (toolName === "bash" && details.backgrounded === true && details.taskId) {
    return String(details.taskId);
  }
  if (toolName === "subagent" && details.turns) {
    return `${String(details.turns)} turns`;
  }
  if (toolName === "web_search" && typeof details.count === "number") {
    return `${details.count} results`;
  }
  return undefined;
}

function extractOutputText(result: unknown): string {
  if (!isRecord(result) || !Array.isArray(result.content)) return "";
  return result.content
    .filter(
      (part): part is { type: "text"; text?: string } =>
        isRecord(part) && part.type === "text",
    )
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("\n");
}

function renderCallSummaryLine(
  name: string,
  target: string,
  summary: { isError: boolean; isPartial: boolean; durationMs: number | undefined },
  meta: RowMeta,
  width: number,
  theme: Theme,
): string {
  const cols = Math.max(1, width);
  const { isError, isPartial, durationMs } = summary;
  const completed = meta.hasResult && !isPartial;
  const icon = isError ? "✗" : completed ? "✓" : "•";
  const iconTone: Tone = isError ? "error" : completed ? "success" : "accent";
  const duration = formatDurationMs(durationMs);

  let preview: string | undefined;
  let detail: string | undefined;
  if (isError) {
    if (meta.errorPreview) {
      preview = sanitizeInlineText(meta.errorPreview);
    } else {
      detail = `${meta.lineCount} lines`;
    }
  } else if (meta.hasResult) {
    detail = meta.hint ? sanitizeInlineText(meta.hint) : `${meta.lineCount} lines`;
  }

  const tailItems: Array<{ text?: string; variable?: "preview"; tone: Tone }> = [];
  if (duration) tailItems.push({ text: duration, tone: "muted" });
  if (preview !== undefined) {
    tailItems.push({ variable: "preview", tone: "error" });
  } else if (detail) {
    tailItems.push({ text: detail, tone: "muted" });
  }

  const buildPlain = (targetText: string, previewText?: string): string => {
    let line = `${icon} ${name}`;
    if (targetText) line += ` ${targetText}`;
    const tails = tailItems
      .map((item) => (item.variable === "preview" ? previewText ?? "" : item.text ?? ""))
      .filter((text) => text.length > 0);
    if (tails.length > 0) line += ` · ${tails.join(" · ")}`;
    return line;
  };

  const paint = (targetText: string, previewText?: string): string => {
    let out = `${theme.fg(iconTone, icon)} ${isError ? theme.fg("error", name) : name}`;
    if (targetText) out += ` ${targetText}`;
    const tails: string[] = [];
    for (const item of tailItems) {
      if (item.variable === "preview") {
        if (previewText) tails.push(theme.fg(item.tone, previewText));
      } else if (item.text) {
        tails.push(theme.fg(item.tone, item.text));
      }
    }
    if (tails.length > 0) out += ` · ${tails.join(" · ")}`;
    return out;
  };

  const fullPlain = buildPlain(target, preview);
  if (estimateWidth(fullPlain) <= cols) return paint(target, preview);

  const fixedTailTexts = tailItems
    .filter((item) => item.variable !== "preview" && item.text)
    .map((item) => item.text!);
  let fixedWidth = estimateWidth(`${icon} ${name}`);
  if (target) fixedWidth += 1;
  for (const text of fixedTailTexts) fixedWidth += estimateWidth(text);
  if (tailItems.length > 0) fixedWidth += 3;
  if (tailItems.length > 1) fixedWidth += 3 * (tailItems.length - 1);
  const remaining = cols - fixedWidth;
  if (remaining <= 0) {
    return theme.fg(iconTone, truncateToWidth(fullPlain, cols));
  }

  let targetOut = target;
  let previewOut = preview;
  if (target && preview !== undefined) {
    const targetBudget = Math.floor(remaining / 2);
    targetOut = truncateToWidth(target, targetBudget);
    previewOut = truncateToWidth(preview, remaining - targetBudget);
  } else if (target) {
    targetOut = truncateToWidth(target, remaining);
  } else if (preview !== undefined) {
    previewOut = truncateToWidth(preview, remaining);
  }
  return paint(targetOut, previewOut);
}

function renderCustomExpandedCall(toolName: string, args: unknown, theme: Theme): Component {
  const header = sanitizeInlineText(toolName);
  let body = "";
  try {
    const json = JSON.stringify(args, null, 2);
    if (typeof json === "string") body = json;
  } catch {
    body = String(args ?? "");
  }
  const plain = body.length > 0 ? `${header}\n${body}` : header;
  return markCompact({
    render(width: number): string[] {
      if (width <= 0) return [];
      return wrapToWidth(plain, Math.max(1, width)).map((line) => theme.fg("toolOutput", line));
    },
    invalidate(): void {},
  });
}

function renderCustomExpandedResult(outputText: string, theme: Theme): Component {
  return markCompact({
    render(width: number): string[] {
      if (width <= 0 || outputText.length === 0) return [];
      return wrapToWidth(outputText, Math.max(1, width)).map((line) =>
        theme.fg("toolOutput", line),
      );
    },
    invalidate(): void {},
  });
}

export function registerCompactTools(pi: ExtensionAPI, options: { enabled: boolean }): void {
  if (!options.enabled || typeof pi.registerToolRenderer !== "function") return;

  const resolver: ToolRendererResolver = (toolName, next) => {
    const base: ToolRenderers | undefined = next();
    const showBar =
      base?.renderShell !== "self" &&
      !(toolName === "edit" && base?.renderShell === undefined);

    return {
      renderShell: "self",
      renderCall(args, theme, context) {
        const meta = getRowMeta(context.state);
        if (context.expanded) {
          const child = base?.renderCall
            ? base.renderCall(args, theme, delegateContext(context, true))
            : renderCustomExpandedCall(toolName, args, theme);
          if (isShellTool(toolName) && context.executionStarted && base?.renderCall) {
            meta.initializedShellTimer = true;
          }
          return wrapExpanded(child, {
            isCall: true,
            isError: context.isError,
            showBar,
            barColor: context.isError ? "error" : "borderMuted",
            theme,
          });
        }
        if (
          isShellTool(toolName) &&
          context.executionStarted &&
          !meta.initializedShellTimer &&
          base?.renderCall
        ) {
          base.renderCall(args, theme, delegateContext(context));
          meta.initializedShellTimer = true;
        }
        const { state, isError, isPartial, durationMs } = context;
        const name = sanitizeInlineText(toolName);
        const target = sanitizeInlineText(summarizeToolArgs(toolName, args));
        return markCompact({
          render(width: number): string[] {
            if (width <= 0) return [];
            return [
              renderCallSummaryLine(
                name,
                target,
                { isError, isPartial, durationMs },
                getRowMeta(state),
                width,
                theme,
              ),
            ];
          },
          invalidate(): void {},
        });
      },
      renderResult(result, resultOptions, theme, context) {
        const meta = getRowMeta(context.state);
        const outputText = extractOutputText(result);
        const lineCount =
          outputText.length === 0 ? 0 : outputText.split(/\r?\n/).length;
        meta.hasResult = true;
        meta.lineCount = lineCount;
        meta.hint = computeHint(toolName, result.details);
        meta.errorPreview = context.isError ? firstNonEmptyLine(outputText) : undefined;

        const expanded = resultOptions.expanded || context.expanded;
        if (isShellTool(toolName) && resultOptions.isPartial && expanded && base?.renderResult) {
          meta.delegatedShellPartial = true;
        }
        if (!expanded) {
          if (
            isShellTool(toolName) &&
            !resultOptions.isPartial &&
            meta.delegatedShellPartial &&
            base?.renderResult
          ) {
            base.renderResult(result, resultOptions, theme, delegateContext(context));
            meta.delegatedShellPartial = false;
          }
          return EMPTY_COMPONENT;
        }

        let child: Component;
        if (base?.renderResult) {
          child = base.renderResult(
            result,
            { ...resultOptions, expanded: true },
            theme,
            delegateContext(context, true),
          );
          if (isShellTool(toolName) && !resultOptions.isPartial) {
            meta.delegatedShellPartial = false;
          }
        } else {
          child = renderCustomExpandedResult(outputText, theme);
        }
        return wrapExpanded(child, {
          isCall: false,
          isError: context.isError,
          showBar,
          barColor: context.isError ? "error" : "borderMuted",
          theme,
        });
      },
    };
  };

  pi.registerToolRenderer(resolver);
}
