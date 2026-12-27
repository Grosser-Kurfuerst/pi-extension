import { stripVTControlCharacters } from "node:util";

const ONE_COLUMN_CHARS = new Set(Array.from("⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✓✗…·•│"));

export function charDisplayWidth(ch: string): number {
  if (ch.length === 0) return 0;
  const codePoint = ch.codePointAt(0)!;
  if (codePoint >= 0x20 && codePoint <= 0x7e) return 1;
  if (ONE_COLUMN_CHARS.has(ch)) return 1;
  return 2;
}

export function estimateTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += charDisplayWidth(ch);
  }
  return width;
}

// Bridge names are restricted to ASCII. Keep the task header or banner intact.
export function bridgeBadge(label: string | undefined, available: number): string {
  if (!label || available < 1) return "";
  if (label.length + 2 <= available) return `• ${label}`;
  return available >= "• bridge".length ? "• bridge" : "•";
}

export function appendBridgeBadge(
  line: string,
  badge: string,
  width: number,
  paint: (color: "success" | "muted", text: string) => string,
): string {
  if (!badge) return line;
  const gap = width - estimateTextWidth(stripVTControlCharacters(line)) - badge.length;
  return line + " ".repeat(gap) + paint("success", "•") + (badge.length > 1 ? paint("muted", badge.slice(1)) : "");
}

export function sanitizeInlineText(raw: string): string {
  return stripVTControlCharacters(raw)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, "")
    .trim();
}

export function truncateToWidth(raw: string, maxCols: number, ellipsis = "…"): string {
  if (maxCols <= 0) return "";
  if (estimateTextWidth(raw) <= maxCols) return raw;

  const ellipsisWidth = estimateTextWidth(ellipsis);
  if (ellipsisWidth > maxCols) {
    let fitted = "";
    let width = 0;
    for (const ch of ellipsis) {
      const w = charDisplayWidth(ch);
      if (width + w > maxCols) break;
      fitted += ch;
      width += w;
    }
    return fitted;
  }

  const budget = maxCols - ellipsisWidth;
  let kept = "";
  let width = 0;
  for (const ch of raw) {
    const w = charDisplayWidth(ch);
    if (width + w > budget) break;
    kept += ch;
    width += w;
  }
  return kept + ellipsis;
}

export function wrapToWidth(raw: string, maxCols: number): string[] {
  const limit = Math.max(1, maxCols);
  const lines: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const cleaned = stripVTControlCharacters(rawLine)
      .replace(/\t/g, "  ")
      .replace(/[\x00-\x1f\x7f-\x9f]/g, "");
    if (cleaned.length === 0) {
      lines.push("");
      continue;
    }
    let current = "";
    let currentWidth = 0;
    for (const ch of cleaned) {
      const w = charDisplayWidth(ch);
      if (w > limit) {
        if (current.length > 0) {
          lines.push(current);
          current = "";
          currentWidth = 0;
        }
        lines.push("…");
        continue;
      }
      if (currentWidth + w > limit) {
        lines.push(current);
        current = ch;
        currentWidth = w;
      } else {
        current += ch;
        currentWidth += w;
      }
    }
    if (current.length > 0) {
      lines.push(current);
    }
  }
  return lines;
}

export function formatElapsed(elapsedMs: number): string {
  const totalSeconds = Number.isFinite(elapsedMs)
    ? Math.max(0, Math.floor(elapsedMs / 1000))
    : 0;
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return hours > 0
    ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}

export function formatTimeoutCompact(timeoutSeconds: number): string {
  const totalSeconds = Number.isFinite(timeoutSeconds)
    ? Math.max(0, Math.floor(timeoutSeconds))
    : 0;
  if (totalSeconds >= 3600) {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
  }
  if (totalSeconds >= 60 && totalSeconds % 60 === 0) {
    return `${totalSeconds / 60}m`;
  }
  return `${totalSeconds}s`;
}

export function formatClockTime(timestampMs: number): string {
  const date = new Date(timestampMs);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatTaskDuration(elapsedMs: number): string {
  const totalSeconds = Number.isFinite(elapsedMs)
    ? Math.max(0, Math.floor(elapsedMs / 1000))
    : 0;
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
}

export function firstNonEmptyLine(raw: string): string | undefined {
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = sanitizeInlineText(line);
    if (cleaned.length > 0) return cleaned;
  }
  return undefined;
}
