import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const TRUNCATION_NOTICE_RE =
  /\n\n(\[Showing lines \d+-\d+ of \d+[^\n]*\. Use offset=\d+ to continue\.\])$/;
const MORE_LINES_NOTICE_RE =
  /\n\n(\[\d+ more lines in file\. Use offset=\d+ to continue\.\])$/;
const ANY_TRAILING_NOTICE_RE =
  /\n\n(\[(?:Showing lines \d+-\d+ of \d+[^\n]*\. Use offset=\d+ to continue\.|\d+ more lines in file\. Use offset=\d+ to continue\.)\])$/;
const IMAGE_OMITTED_DIAGNOSTIC_RE =
  /^Read image file (?:[^\n]+ )?\[image\/[^\]\s]+\]\n\[Image omitted:[^\n]+\]$/;

export type ReadNoticeMode = "none" | "truncation" | "more-lines" | "auto";

export interface AddLineNumbersOptions {
  noticeMode?: ReadNoticeMode;
  /** True when the caller explicitly requested `limit: 0` (no lines selected). */
  emptySelection?: boolean;
}

export interface ReadToolResultEventLike {
  toolCallId?: string;
  parentToolCallId?: string;
  toolName: string;
  isError: boolean;
  input?: Record<string, unknown>;
  content?: readonly unknown[];
  details?: unknown;
}

function normalizeStartLine(rawOffset: unknown): number {
  if (typeof rawOffset === "number" && Number.isFinite(rawOffset) && rawOffset >= 1) {
    return Math.floor(rawOffset);
  }
  return 1;
}

function matchTrailingNotice(rawText: string, mode: ReadNoticeMode): RegExpExecArray | null {
  if (mode === "none") return null;
  if (mode === "truncation") return TRUNCATION_NOTICE_RE.exec(rawText);
  if (mode === "more-lines") return MORE_LINES_NOTICE_RE.exec(rawText);
  return ANY_TRAILING_NOTICE_RE.exec(rawText);
}

/**
 * Add 1-indexed `<line>: ` prefixes to Pi's native `read` text output while:
 * - preserving host truncation/continuation notices verbatim (only when expected by `noticeMode`);
 * - dropping the trailing line terminator `\n` on full-to-EOF reads (matching Pi's `truncateHead`);
 * - keeping blank lines selected by pagination (including a single blank line where `body === ""`).
 */
export function addLineNumbersToReadText(
  rawText: string,
  startLine: number,
  options?: AddLineNumbersOptions,
): string {
  if (rawText.length === 0) return rawText;

  const mode = options?.noticeMode ?? "auto";
  const match = matchTrailingNotice(rawText, mode);
  const hasNotice = match !== null;
  const body = hasNotice ? rawText.slice(0, match.index) : rawText;
  const notice = hasNotice ? match[0] : "";

  if (hasNotice) {
    if (body.length === 0 && options?.emptySelection) {
      return rawText;
    }
    const baseLine = normalizeStartLine(startLine);
    const numbered = body
      .split("\n")
      .map((line, idx) => `${baseLine + idx}: ${line}`)
      .join("\n");
    return `${numbered}${notice}`;
  }

  // No trailing notice means Pi returned content through EOF.
  // Align with Pi's `splitLinesForCounting` in `truncate.js`: a trailing `\n` is a line terminator,
  // not an extra empty line beyond EOF.
  const lines = body.split("\n");
  if (body.endsWith("\n")) {
    lines.pop();
  }
  if (lines.length === 0) return rawText;

  const baseLine = normalizeStartLine(startLine);
  return lines.map((line, idx) => `${baseLine + idx}: ${line}`).join("\n");
}

/**
 * Pure transformation for `tool_result` events emitted by Pi's native `read` tool.
 * Returns `undefined` when the result should pass through untouched.
 */
export function formatReadToolResult(
  event: ReadToolResultEventLike,
): { content: [{ type: "text"; text: string }] } | undefined {
  if (event.toolName !== "read" || event.isError) return undefined;

  // Skip programmatic nested tool calls (e.g. codemode `tools.read(...)`) so Pi keeps
  // `structuredContent` intact and scripts receive raw file text.
  if (
    (typeof event.parentToolCallId === "string" && event.parentToolCallId.length > 0) ||
    (typeof event.toolCallId === "string" && event.toolCallId.includes("/"))
  ) {
    return undefined;
  }

  const details = event.details as
    | { truncation?: { truncated?: boolean; firstLineExceedsLimit?: boolean } }
    | undefined;
  if (details?.truncation?.firstLineExceedsLimit === true) return undefined;

  if (!Array.isArray(event.content) || event.content.length !== 1) return undefined;
  const first = event.content[0] as { type?: unknown; text?: unknown } | undefined;
  if (!first || first.type !== "text" || typeof first.text !== "string" || first.text.length === 0) {
    return undefined;
  }

  // Pass through Pi's native text-only diagnostic when image conversion/resizing fails
  // (`read.js`, where `isError` is false and `details` is undefined; Pi 1.11+ includes filename).
  if (details === undefined && IMAGE_OMITTED_DIAGNOSTIC_RE.test(first.text)) {
    return undefined;
  }

  const rawLimit = event.input?.limit;
  const hasLimit = rawLimit !== undefined;
  const emptySelection = typeof rawLimit === "number" && rawLimit === 0;
  const noticeMode: ReadNoticeMode =
    details?.truncation?.truncated === true
      ? "truncation"
      : hasLimit
        ? "more-lines"
        : "none";

  const startLine = normalizeStartLine(event.input?.offset);
  const formatted = addLineNumbersToReadText(first.text, startLine, {
    noticeMode,
    emptySelection,
  });
  if (formatted === first.text) return undefined;

  return {
    content: [{ type: "text", text: formatted }],
  };
}

/**
 * Register the `read` line-number `tool_result` hook without overriding Pi's native `read` tool.
 */
export function registerReadLineNumbers(pi: ExtensionAPI): void {
  pi.on("tool_result", (event) => formatReadToolResult(event as ReadToolResultEventLike));
}
