import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RuntimeState } from "../lib/runtime-state.ts";
import {
  DEFAULT_FETCH_OUTPUT_BYTES,
  MAX_FETCH_OUTPUT_BYTES,
  MIN_FETCH_OUTPUT_BYTES,
  runWebFetch,
  type WebFetchInput,
  type WebFetchOptions,
} from "../lib/web-fetch.ts";
import { runWebSearch } from "../lib/web-search-router.ts";
import type { WebSearchInput, WebSearchOptions } from "../lib/web-search-common.ts";
import { loadWebSearchEnv } from "../lib/web-search-config.ts";

export interface WebSearchModuleOptions {
  webSearchOptions?: WebSearchOptions;
  webFetchOptions?: WebFetchOptions;
}

function mergeSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

const WEB_SEARCH_SCHEMA = {
  type: "object",
  properties: {
    query: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      description: "Search query (1-128 characters; supports site:, -site:, exact quotes).",
    },
    count: {
      type: "integer",
      minimum: 1,
      maximum: 10,
      description: "Number of results to return (default 5, max 10).",
    },
    needContent: {
      type: "boolean",
      description:
        "Whether to include truncated page content in addition to summaries (default false; supported on DeepSeek backend only, ignored on Exa — use web_fetch to read full pages).",
    },
  },
  required: ["query"],
  additionalProperties: false,
} as const;

const WEB_FETCH_SCHEMA = {
  type: "object",
  properties: {
    url: {
      type: "string",
      minLength: 1,
      description: "Public HTTP or HTTPS URL to fetch.",
    },
    maxBytes: {
      type: "integer",
      minimum: MIN_FETCH_OUTPUT_BYTES,
      maximum: MAX_FETCH_OUTPUT_BYTES,
      description: `Maximum UTF-8 byte length of the full formatted output (default ${DEFAULT_FETCH_OUTPUT_BYTES}, range ${MIN_FETCH_OUTPUT_BYTES}-${MAX_FETCH_OUTPUT_BYTES}).`,
    },
  },
  required: ["url"],
  additionalProperties: false,
} as const;

export function registerWebSearch(
  pi: ExtensionAPI,
  _state: RuntimeState,
  options?: WebSearchModuleOptions,
): void {
  pi.registerTool({
    name: "web_search",
    label: "web_search",
    description: "Search the public web and return cleaned titles, URLs, and summaries.",
    promptSnippet: "Search the web for up-to-date documentation, APIs, or error messages",
    promptGuidelines: [
      "Use web_search only when external or up-to-date web information is needed; prefer local codebase tools first.",
    ],
    parameters: WEB_SEARCH_SCHEMA as any,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    async execute(_toolCallId, rawParams, signal) {
      const searchOptions = options?.webSearchOptions;
      const env = searchOptions?.env ?? (await loadWebSearchEnv(process.env));
      const result = await runWebSearch(rawParams as WebSearchInput, {
        ...searchOptions,
        env,
        signal: mergeSignals(searchOptions?.signal, signal),
      });
      return {
        content: [{ type: "text", text: result.formattedText }],
        details: {
          provider: result.provider,
          query: result.query,
          resultFormat: result.resultFormat,
          count: result.count,
          needContentApplied: result.needContentApplied,
          durationMs: result.durationMs,
          items: result.items,
        },
      };
    },
  });

  pi.registerTool({
    name: "web_fetch",
    label: "web_fetch",
    description:
      "Fetch a specific public HTTP/HTTPS webpage or text document (with SSRF protection and per-hop redirect validation) and return cleaned Markdown or plain text bounded to maxBytes.",
    promptSnippet: "Fetch and read a specific public webpage URL as cleaned Markdown or text",
    promptGuidelines: [
      "Use web_fetch only when you already have a specific URL and need details not answered by web_search summaries (e.g. exact API specs, code, or full docs); skip web_fetch when search results are already sufficient, and fetch at most 1-2 relevant pages.",
    ],
    parameters: WEB_FETCH_SCHEMA as any,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    async execute(_toolCallId, rawParams, signal) {
      const effectiveSignal = mergeSignals(options?.webFetchOptions?.signal, signal);
      const result = await runWebFetch(rawParams as WebFetchInput, {
        ...options?.webFetchOptions,
        signal: effectiveSignal,
      });
      return {
        content: [{ type: "text", text: result.formattedText }],
        details: {
          url: result.url,
          finalUrl: result.finalUrl,
          status: result.status,
          contentType: result.contentType,
          truncated: result.truncated,
          durationMs: result.durationMs,
        },
      };
    },
  });
}
