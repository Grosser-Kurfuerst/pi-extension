import {
  MAX_SEARCH_RAW_BYTES,
  readResponseTextWithCap,
  redactSecret,
  stripHtmlAndNoise,
  truncateChars,
} from "./web-text.ts";
import {
  DEFAULT_SEARCH_TIMEOUT_MS,
  formatSearchItems,
  validateWebSearchInput,
} from "./web-search-common.ts";
import type {
  SearchProvider,
  WebSearchInput,
  WebSearchItem,
  WebSearchOptions,
  WebSearchResult,
} from "./web-search-common.ts";

export const DEFAULT_DEEPSEEK_SEARCH_ENDPOINT = "https://api.deepseek.com/v1/tools/search";
export const MAX_SUMMARY_CHARS = 600;
export const MAX_CONTENT_CHARS = 2000;

function resolveEndpoint(rawOverride: string | undefined): string {
  const endpoint = rawOverride?.trim() || DEFAULT_DEEPSEEK_SEARCH_ENDPOINT;
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error(
      "Invalid DEEPSEEK_SEARCH_BASE_URL (or piKit.webSearch.deepseekSearchBaseUrl): not a valid URL.",
    );
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(
      "Invalid DEEPSEEK_SEARCH_BASE_URL (or piKit.webSearch.deepseekSearchBaseUrl) protocol: only http: and https: are supported.",
    );
  }
  return parsed.toString();
}

export async function runDeepSeekSearch(
  input: WebSearchInput,
  options?: WebSearchOptions,
): Promise<WebSearchResult> {
  const { query, count, needContent } = validateWebSearchInput(input);

  const env = options?.env ?? process.env;
  const apiKey = (env.DEEPSEEK_API_KEY ?? "").trim();
  if (apiKey.length === 0) {
    throw new Error(
      "DEEPSEEK_API_KEY is not set: configure DEEPSEEK_API_KEY or auth.json entry 'pi-kit-deepseek-search' to use DeepSeek web_search.",
    );
  }

  const endpoint = resolveEndpoint(env.DEEPSEEK_SEARCH_BASE_URL);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
  const maxRawBytes = options?.maxRawBytes ?? MAX_SEARCH_RAW_BYTES;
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

    rawBody = await readResponseTextWithCap(response, maxRawBytes, "DeepSeek search API");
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
    const title = truncateChars(
      redactSecret(stripHtmlAndNoise(typeof obj.title === "string" ? obj.title : ""), apiKey),
      200,
    );
    const url = redactSecret(typeof obj.url === "string" ? obj.url.trim() : "", apiKey);

    const rawSummary =
      typeof obj.summary === "string" && obj.summary.trim().length > 0
        ? obj.summary
        : typeof obj.snippet === "string"
          ? obj.snippet
          : "";
    const summary = truncateChars(
      redactSecret(stripHtmlAndNoise(rawSummary), apiKey),
      MAX_SUMMARY_CHARS,
    );

    let content: string | undefined;
    if (needContent && typeof obj.content === "string" && obj.content.trim().length > 0) {
      const cleanedContent = stripHtmlAndNoise(obj.content);
      if (cleanedContent.length > 0) {
        content = truncateChars(redactSecret(cleanedContent, apiKey), MAX_CONTENT_CHARS);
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
  const formattedText = formatSearchItems(safeQuery, items);
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  return {
    provider: "deepseek",
    query: safeQuery,
    resultFormat: "items",
    count: items.length,
    needContentApplied: needContent,
    items,
    formattedText,
    durationMs,
  };
}

export const deepseekSearchProvider: SearchProvider = {
  id: "deepseek",
  isConfigured(env: NodeJS.ProcessEnv): boolean {
    return (env.DEEPSEEK_API_KEY ?? "").trim().length > 0;
  },
  search(input, options) {
    return runDeepSeekSearch(input, options);
  },
};
