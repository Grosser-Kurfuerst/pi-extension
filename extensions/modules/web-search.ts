import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RuntimeState } from "../lib/runtime-state.ts";
import {
  runWebSearch,
  type WebSearchInput,
  type WebSearchOptions,
} from "../lib/web-search-router.ts";

export interface WebSearchModuleOptions {
  webSearchOptions?: WebSearchOptions;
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
        "Whether to include truncated page content in addition to summaries (default false; supported on DeepSeek backend only, ignored on Exa).",
    },
  },
  required: ["query"],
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
    description:
      "Search the public web (uses DeepSeek Search API when DEEPSEEK_API_KEY is set, or free Exa MCP by default; override via PI_WEB_SEARCH_PROVIDER=exa|deepseek) and return cleaned titles, URLs, and summaries.",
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
      const injectedSignal = options?.webSearchOptions?.signal;
      const effectiveSignal =
        signal && injectedSignal ? AbortSignal.any([injectedSignal, signal]) : (signal ?? injectedSignal);
      const result = await runWebSearch(rawParams as WebSearchInput, {
        ...options?.webSearchOptions,
        signal: effectiveSignal,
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
}
