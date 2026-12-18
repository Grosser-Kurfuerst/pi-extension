import {
  DEFAULT_SEARCH_TIMEOUT_MS,
  formatSearchItems,
  MAX_SEARCH_OUTPUT_BYTES,
  validateWebSearchInput,
} from "./web-search-common.ts";
import type {
  SearchProvider,
  WebSearchInput,
  WebSearchItem,
  WebSearchOptions,
  WebSearchResult,
} from "./web-search-common.ts";
import {
  capTextToUtf8Bytes,
  MAX_SEARCH_RAW_BYTES,
  readResponseTextWithCap,
  redactSecret,
  stripHtmlAndNoise,
  truncateChars,
} from "./web-text.ts";

export const DEFAULT_EXA_MCP_ENDPOINT = "https://mcp.exa.ai/mcp";
export const MAX_EXA_HIGHLIGHT_CHARS = 900;

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code?: unknown; message?: unknown };
}

function resolveExaEndpoint(rawOverride: string | undefined): string {
  const endpoint = rawOverride?.trim() || DEFAULT_EXA_MCP_ENDPOINT;
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error("Invalid EXA_MCP_URL (or piKit.webSearch.exaMcpUrl): not a valid URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(
      "Invalid EXA_MCP_URL (or piKit.webSearch.exaMcpUrl) protocol: only http: and https: are supported.",
    );
  }
  return parsed.toString();
}

function extractSseDataPayload(eventBlock: string): string | null {
  const lines = eventBlock.split(/\r?\n/);
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.length === 0 || line.startsWith(":")) {
      continue;
    }
    if (line.startsWith("data:")) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }
  if (dataLines.length === 0) return null;
  const joined = dataLines.join("\n").trim();
  if (joined.length === 0 || joined === "[DONE]") return null;
  return joined;
}

function matchJsonRpcMessage(rawJson: string, requestId: number): JsonRpcResponse | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const msg = parsed as JsonRpcResponse;
  if (msg.id !== requestId) {
    return null;
  }
  if ("result" in msg || "error" in msg) {
    return msg;
  }
  return null;
}

async function readExaSseJsonRpc(
  response: Response,
  requestId: number,
  maxRawBytes: number,
): Promise<JsonRpcResponse> {
  const rawContentLength = response.headers.get("content-length");
  if (rawContentLength !== null) {
    const parsedLength = Number.parseInt(rawContentLength, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxRawBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancel errors.
      }
      throw new Error(`Exa search SSE response exceeded maximum raw size (${maxRawBytes} bytes).`);
    }
  }

  if (!response.body) {
    const rawText = await response.text();
    if (Buffer.byteLength(rawText, "utf8") > maxRawBytes) {
      throw new Error(`Exa search SSE response exceeded maximum raw size (${maxRawBytes} bytes).`);
    }
    for (const block of rawText.split(/\r?\n\r?\n/)) {
      const payload = extractSseDataPayload(block);
      if (!payload) continue;
      const matched = matchJsonRpcMessage(payload, requestId);
      if (matched) return matched;
    }
    throw new Error("Exa search SSE stream ended without a matching JSON-RPC response.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let totalBytes = 0;
  let buffer = "";

  const tryConsumeCompleteEvents = (): JsonRpcResponse | null => {
    while (true) {
      const match = /\r?\n\r?\n/.exec(buffer);
      if (!match || match.index === undefined) {
        return null;
      }
      const eventBlock = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const payload = extractSseDataPayload(eventBlock);
      if (!payload) continue;
      const matched = matchJsonRpcMessage(payload, requestId);
      if (matched) return matched;
    }
  };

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
          throw new Error(`Exa search SSE response exceeded maximum raw size (${maxRawBytes} bytes).`);
        }
        buffer += decoder.decode(value, { stream: true });
        const matched = tryConsumeCompleteEvents();
        if (matched) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancel errors.
          }
          return matched;
        }
      }
    }

    buffer += decoder.decode();
    const matchedInBuffer = tryConsumeCompleteEvents();
    if (matchedInBuffer) {
      return matchedInBuffer;
    }
    if (buffer.trim().length > 0) {
      const trailingPayload = extractSseDataPayload(buffer);
      if (trailingPayload) {
        const matched = matchJsonRpcMessage(trailingPayload, requestId);
        if (matched) return matched;
      }
    }
  } finally {
    reader.releaseLock();
  }

  throw new Error("Exa search SSE stream ended without a matching JSON-RPC response.");
}

function parseExaStructuredItems(
  rawText: string,
  maxCount: number,
  apiKey: string,
): WebSearchItem[] {
  const normalized = rawText.replace(/\r\n?/g, "\n").trim();
  if (normalized.length === 0) return [];

  // Split only at lines matching real Exa result headers ("Title: ...\nURL: http(s)://...").
  const blockStartRe = /(?:^|\n)(?=Title:[ \t]*[^\n]*\nURL:[ \t]*https?:\/\/)/g;
  const starts: number[] = [];
  for (const m of normalized.matchAll(blockStartRe)) {
    if (m.index === undefined) continue;
    const startIdx = normalized[m.index] === "\n" ? m.index + 1 : m.index;
    starts.push(startIdx);
  }
  if (starts.length === 0) {
    return [];
  }

  const items: WebSearchItem[] = [];
  for (let i = 0; i < starts.length && items.length < maxCount; i += 1) {
    const start = starts[i]!;
    const end = i + 1 < starts.length ? starts[i + 1]! : normalized.length;
    const block = normalized.slice(start, end).trim();
    const lines = block.split("\n");

    let title = "";
    let url = "";
    let published = "";
    let bodyStartIndex = lines.length;

    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li]!;
      if (li === 0 && line.startsWith("Title:")) {
        title = line.slice(6).trim();
        continue;
      }
      if (url.length === 0 && line.startsWith("URL:")) {
        url = line.slice(4).trim();
        continue;
      }
      if (line.trim().length === 0) {
        continue;
      }
      if (/^Published(?: Date)?:/i.test(line)) {
        published = line.replace(/^Published(?: Date)?:/i, "").trim();
        continue;
      }
      if (line.startsWith("Author:")) {
        continue;
      }
      if (/^(?:Highlights|Text|Summary):[ \t]*$/i.test(line)) {
        bodyStartIndex = li + 1;
        break;
      }
      if (/^(?:Highlights|Text|Summary):[ \t]+/i.test(line)) {
        lines[li] = line.replace(/^(?:Highlights|Text|Summary):[ \t]+/i, "");
        bodyStartIndex = li;
        break;
      }
      bodyStartIndex = li;
      break;
    }

    const rawBody = lines.slice(bodyStartIndex).join("\n").trim();
    const cleanedBody = stripHtmlAndNoise(rawBody);
    const datePrefix = /^\d{4}-\d{2}-\d{2}/.test(published) ? `[${published.slice(0, 10)}] ` : "";
    const summaryRaw = cleanedBody.length > 0 ? `${datePrefix}${cleanedBody}` : datePrefix.trim();

    const safeTitle = truncateChars(redactSecret(stripHtmlAndNoise(title), apiKey), 200);
    const safeUrl = redactSecret(url, apiKey);
    const safeSummary = truncateChars(redactSecret(summaryRaw, apiKey), MAX_EXA_HIGHLIGHT_CHARS);

    if (safeTitle.length > 0 || safeUrl.length > 0) {
      items.push({
        title: safeTitle,
        url: safeUrl,
        summary: safeSummary,
      });
    }
  }

  return items;
}

export async function runExaSearch(
  input: WebSearchInput,
  options?: WebSearchOptions,
): Promise<WebSearchResult> {
  const { query, count, needContent: requestedNeedContent } = validateWebSearchInput(input);

  const env = options?.env ?? process.env;
  const apiKey = (env.EXA_API_KEY ?? "").trim();
  const endpoint = resolveExaEndpoint(env.EXA_MCP_URL);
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

  const requestId = 1;
  const startedAt = performance.now();
  let rpcMessage: JsonRpcResponse;

  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(apiKey.length > 0 ? { "x-api-key": apiKey } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: requestId,
        method: "tools/call",
        params: {
          name: "web_search_exa",
          arguments: {
            query,
            numResults: count,
            objective: query,
          },
        },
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
      throw new Error(redactSecret(`Exa search API error: HTTP ${response.status}${statusText}`, apiKey));
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream")) {
      rpcMessage = await readExaSseJsonRpc(response, requestId, maxRawBytes);
    } else {
      const rawText = await readResponseTextWithCap(response, maxRawBytes, "Exa search API");
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new Error("Exa search API returned invalid JSON.");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Exa search API returned unexpected JSON payload.");
      }
      const msg = parsed as JsonRpcResponse;
      if (msg.id !== undefined && msg.id !== requestId) {
        throw new Error(`Exa search API returned mismatched JSON-RPC id '${String(msg.id)}'.`);
      }
      rpcMessage = msg;
    }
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

  if (rpcMessage.error) {
    const errMsg =
      typeof rpcMessage.error.message === "string" && rpcMessage.error.message.trim().length > 0
        ? rpcMessage.error.message.trim()
        : "unknown JSON-RPC error";
    const safeErrMsg = truncateChars(redactSecret(errMsg, apiKey), 300);
    throw new Error(`Exa search MCP error: ${safeErrMsg}`);
  }

  if (!rpcMessage.result || typeof rpcMessage.result !== "object" || Array.isArray(rpcMessage.result)) {
    throw new Error("Exa search API response missing JSON-RPC 'result' object.");
  }

  const resultObj = rpcMessage.result as { isError?: unknown; content?: unknown };
  const textParts: string[] = [];
  if (Array.isArray(resultObj.content)) {
    for (const part of resultObj.content) {
      if (
        part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        textParts.push((part as { text: string }).text);
      }
    }
  }

  const combinedText = textParts.join("\n\n").trim();

  if (resultObj.isError === true) {
    const reason =
      combinedText.length > 0
        ? truncateChars(redactSecret(stripHtmlAndNoise(combinedText), apiKey), 300)
        : "tool reported error";
    throw new Error(`Exa search tool error: ${reason}`);
  }

  if (!Array.isArray(resultObj.content)) {
    throw new Error("Exa search API response missing 'result.content' array.");
  }

  const safeQuery = redactSecret(query, apiKey);
  const needContentNote = requestedNeedContent
    ? "Note: provider 'exa' does not support needContent; search highlights/summaries were returned."
    : undefined;

  const items = parseExaStructuredItems(combinedText, count, apiKey);
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  if (items.length > 0) {
    const formattedText = formatSearchItems(safeQuery, items, { note: needContentNote });
    return {
      provider: "exa",
      query: safeQuery,
      resultFormat: "items",
      count: items.length,
      needContentApplied: false,
      items,
      formattedText,
      durationMs,
    };
  }

  const cleanedPlainText = redactSecret(stripHtmlAndNoise(combinedText), apiKey);
  if (cleanedPlainText.length === 0) {
    return {
      provider: "exa",
      query: safeQuery,
      resultFormat: "items",
      count: 0,
      needContentApplied: false,
      items: [],
      formattedText: `No search results found for "${safeQuery}".`,
      durationMs,
    };
  }

  const headerLines = [`Search results for "${safeQuery}" (exa):`];
  if (needContentNote) {
    headerLines.push(needContentNote);
  }
  const plainOutput = `${headerLines.join("\n")}\n\n${cleanedPlainText}`;
  const formattedText = capTextToUtf8Bytes(
    plainOutput,
    MAX_SEARCH_OUTPUT_BYTES,
    "\n\n[Truncated to 16 KiB]",
  );

  return {
    provider: "exa",
    query: safeQuery,
    resultFormat: "text",
    count: null,
    needContentApplied: false,
    items: [],
    formattedText,
    durationMs,
  };
}

export const exaSearchProvider: SearchProvider = {
  id: "exa",
  isConfigured(): boolean {
    return true;
  },
  search(input, options) {
    return runExaSearch(input, options);
  },
};
