export const MAX_SEARCH_RAW_BYTES = 1024 * 1024;

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    });
}

const HTML_TAG_REGEX =
  /(?:<\/[a-zA-Z][a-zA-Z0-9:-]*\s*>|<[a-zA-Z][a-zA-Z0-9:-]*(?:\s+[a-zA-Z_:@][a-zA-Z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>)/g;

export function stripHtmlAndNoise(text: string): string {
  if (!text) return "";
  const withoutBlocks = text
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<!DOCTYPE\b[^>]*>/gi, " ");
  const withoutTags = withoutBlocks.replace(HTML_TAG_REGEX, " ");
  const decoded = decodeHtmlEntities(withoutTags).replace(/\r\n?/g, "\n");
  return decoded
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;

  let used = 0;
  let out = "";
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > maxBytes) break;
    out += ch;
    used += chBytes;
  }
  return out;
}

export function truncateChars(text: string, maxChars: number): string {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  if (maxChars <= 3) return chars.slice(0, Math.max(0, maxChars)).join("");
  return `${chars.slice(0, maxChars - 3).join("")}...`;
}

export function redactSecret(text: string, secret: string): string {
  if (!secret || secret.length === 0) return text;
  return text.split(secret).join("[REDACTED]");
}

export function capTextToUtf8Bytes(text: string, maxBytes: number, suffix: string): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (suffixBytes >= maxBytes) {
    return truncateUtf8Bytes(text, maxBytes);
  }
  const budget = maxBytes - suffixBytes;
  return `${truncateUtf8Bytes(text, budget).trimEnd()}${suffix}`;
}

export async function readResponseTextWithCap(
  response: Response,
  maxRawBytes: number,
  label: string,
): Promise<string> {
  const rawContentLength = response.headers.get("content-length");
  if (rawContentLength !== null) {
    const parsedLength = Number.parseInt(rawContentLength, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxRawBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel errors.
      }
      throw new Error(`${label} response exceeded maximum raw size (${maxRawBytes} bytes).`);
    }
  }

  if (!response.body) {
    const fallbackText = await response.text();
    if (Buffer.byteLength(fallbackText, "utf8") > maxRawBytes) {
      throw new Error(`${label} response exceeded maximum raw size (${maxRawBytes} bytes).`);
    }
    return fallbackText;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let totalBytes = 0;
  let text = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxRawBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancel errors.
          }
          throw new Error(`${label} response exceeded maximum raw size (${maxRawBytes} bytes).`);
        }
        text += decoder.decode(value, { stream: true });
      }
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}
