export const DEFAULT_DEEPSEEK_SEARCH_ENDPOINT = "https://api.deepseek.com/v1/tools/search";
export const DEFAULT_SEARCH_TIMEOUT_MS = 15_000;
export const MAX_SEARCH_OUTPUT_BYTES = 16 * 1024;
export const MAX_SUMMARY_CHARS = 600;
export const MAX_CONTENT_CHARS = 2000;

export interface WebSearchInput {
  query: string;
  count?: number;
  needContent?: boolean;
}

export interface WebSearchItem {
  title: string;
  url: string;
  summary: string;
  content?: string;
}

export interface WebSearchResult {
  query: string;
  items: WebSearchItem[];
  formattedText: string;
  durationMs: number;
}

export interface DeepSeekSearchOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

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

function truncateChars(text: string, maxChars: number): string {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  if (maxChars <= 3) return chars.slice(0, Math.max(0, maxChars)).join("");
  return `${chars.slice(0, maxChars - 3).join("")}...`;
}

function redactSecret(text: string, secret: string): string {
  if (!secret || secret.length === 0) return text;
  return text.split(secret).join("[REDACTED]");
}

function resolveEndpoint(rawOverride: string | undefined): string {
  const endpoint = rawOverride?.trim() || DEFAULT_DEEPSEEK_SEARCH_ENDPOINT;
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error(`Invalid DEEPSEEK_SEARCH_BASE_URL: '${endpoint}' is not a valid URL.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(
      `Invalid DEEPSEEK_SEARCH_BASE_URL protocol '${parsed.protocol}': only http: and https: are supported.`,
    );
  }
  return parsed.toString();
}

function formatSearchResults(query: string, items: WebSearchItem[]): string {
  if (items.length === 0) {
    return `No search results found for "${query}".`;
  }

  const blocks: string[] = [`Search results for "${query}" (${items.length}):`];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const lines = [`${i + 1}. ${item.title || "(untitled)"}`];
    if (item.url) {
      lines.push(`   URL: ${item.url}`);
    }
    if (item.summary) {
      lines.push(`   Summary: ${item.summary}`);
    }
    if (item.content) {
      lines.push(`   Content: ${item.content}`);
    }
    blocks.push(lines.join("\n"));
  }

  const fullText = blocks.join("\n\n");
  if (Buffer.byteLength(fullText, "utf8") <= MAX_SEARCH_OUTPUT_BYTES) {
    return fullText;
  }

  const suffix = "\n\n[Truncated to 16 KiB]";
  const budget = MAX_SEARCH_OUTPUT_BYTES - Buffer.byteLength(suffix, "utf8");
  return `${truncateUtf8Bytes(fullText, budget).trimEnd()}${suffix}`;
}

export async function runDeepSeekSearch(
  input: WebSearchInput,
  options?: DeepSeekSearchOptions,
): Promise<WebSearchResult> {
  if (!input || typeof input !== "object") {
    throw new Error("web_search input must be an object.");
  }

  if (typeof input.query !== "string") {
    throw new Error("web_search parameter 'query' must be a string.");
  }
  const query = input.query.trim();
  const queryChars = [...query].length;
  if (queryChars < 1 || queryChars > 128) {
    throw new Error("web_search parameter 'query' must be between 1 and 128 characters.");
  }

  const count = input.count ?? 5;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 10) {
    throw new Error("web_search parameter 'count' must be an integer between 1 and 10.");
  }

  if (input.needContent !== undefined && typeof input.needContent !== "boolean") {
    throw new Error("web_search parameter 'needContent' must be a boolean.");
  }
  const needContent = input.needContent === true;

  const env = options?.env ?? process.env;
  const apiKey = (env.DEEPSEEK_API_KEY ?? "").trim();
  if (apiKey.length === 0) {
    throw new Error("DEEPSEEK_API_KEY is not set. Configure DEEPSEEK_API_KEY to use web_search.");
  }

  const endpoint = resolveEndpoint(env.DEEPSEEK_SEARCH_BASE_URL);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
  const fetchImpl = options?.fetchImpl ?? fetch;

  if (options?.signal?.aborted) {
    throw new Error("web_search aborted");
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = options?.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  const startedAt = performance.now();
  let rawBody: string;

  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        query,
        count,
        need_content: needContent,
      }),
      signal: combinedSignal,
    });

    if (!response.ok) {
      // Never echo upstream non-2xx response bodies (may reflect credentials or raw HTML).
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel failures.
      }
      const statusText = response.statusText ? ` ${response.statusText}` : "";
      throw new Error(redactSecret(`DeepSeek search API error: HTTP ${response.status}${statusText}`, apiKey));
    }

    rawBody = await response.text();
  } catch (err) {
    if (options?.signal?.aborted) {
      throw new Error("web_search aborted");
    }
    if (timeoutSignal.aborted) {
      const secs = Math.max(1, Math.round(timeoutMs / 1000));
      throw new Error(`web_search timed out after ${secs}s`);
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecret(msg, apiKey));
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new Error("DeepSeek search API returned invalid JSON.");
  }

  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { results?: unknown }).results)) {
    throw new Error("DeepSeek search API response missing 'results' array.");
  }

  const rawResults = (parsed as { results: unknown[] }).results;

  const items: WebSearchItem[] = [];
  for (const entry of rawResults.slice(0, count)) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const title = redactSecret(
      truncateChars(stripHtmlAndNoise(typeof obj.title === "string" ? obj.title : ""), 200),
      apiKey,
    );
    const url = redactSecret(typeof obj.url === "string" ? obj.url.trim() : "", apiKey);

    const rawSummary =
      typeof obj.summary === "string" && obj.summary.trim().length > 0
        ? obj.summary
        : typeof obj.snippet === "string"
          ? obj.snippet
          : "";
    const summary = redactSecret(truncateChars(stripHtmlAndNoise(rawSummary), MAX_SUMMARY_CHARS), apiKey);

    let content: string | undefined;
    if (needContent && typeof obj.content === "string" && obj.content.trim().length > 0) {
      const cleanedContent = stripHtmlAndNoise(obj.content);
      if (cleanedContent.length > 0) {
        content = redactSecret(truncateChars(cleanedContent, MAX_CONTENT_CHARS), apiKey);
      }
    }

    items.push({
      title,
      url,
      summary,
      ...(content !== undefined ? { content } : {}),
    });
  }

  // Redact query/items BEFORE 16 KiB UTF-8 truncation so secret replacement can never push output past 16 KiB.
  const safeQuery = redactSecret(query, apiKey);
  const formattedText = formatSearchResults(safeQuery, items);
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  return {
    query: safeQuery,
    items,
    formattedText,
    durationMs,
  };
}
