import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const READ_TRAILING_NOTICE_RE =
  /\n\n(\[(?:Showing lines \d+-\d+ of \d+[^\n]*|\d+ more lines in file\. Use offset=\d+ to continue\.)\])$/;

export interface ReadToolResultEventLike {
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

/**
 * Add 1-indexed `<line>: ` prefixes to Pi's native `read` text output while preserving
 * trailing continuation/truncation notices verbatim.
 */
export function addLineNumbersToReadText(rawText: string, startLine: number): string {
  if (rawText.length === 0) return rawText;

  const match = READ_TRAILING_NOTICE_RE.exec(rawText);
  const body = match ? rawText.slice(0, match.index) : rawText;
  const notice = match ? match[0] : "";
  if (body.length === 0) return rawText;

  const baseLine = normalizeStartLine(startLine);
  const numbered = body
    .split("\n")
    .map((line, idx) => `${baseLine + idx}: ${line}`)
    .join("\n");

  return `${numbered}${notice}`;
}

/**
 * Pure transformation for `tool_result` events emitted by Pi's native `read` tool.
 * Returns `undefined` when the result should pass through untouched.
 */
export function formatReadToolResult(
  event: ReadToolResultEventLike,
): { content: [{ type: "text"; text: string }] } | undefined {
  if (event.toolName !== "read" || event.isError) return undefined;

  const details = event.details as { truncation?: { firstLineExceedsLimit?: boolean } } | undefined;
  if (details?.truncation?.firstLineExceedsLimit === true) return undefined;

  if (!Array.isArray(event.content) || event.content.length !== 1) return undefined;
  const first = event.content[0] as { type?: unknown; text?: unknown } | undefined;
  if (!first || first.type !== "text" || typeof first.text !== "string" || first.text.length === 0) {
    return undefined;
  }

  const startLine = normalizeStartLine(event.input?.offset);
  return {
    content: [{ type: "text", text: addLineNumbersToReadText(first.text, startLine) }],
  };
}

/**
 * Register the `read` line-number `tool_result` hook without overriding Pi's native `read` tool.
 */
export function registerReadLineNumbers(pi: ExtensionAPI): void {
  pi.on("tool_result", (event) => formatReadToolResult(event as ReadToolResultEventLike));
}
