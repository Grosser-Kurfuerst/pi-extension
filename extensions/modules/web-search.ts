import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runDeepSeekSearch, type WebSearchInput } from "../lib/deepseek-search.ts";
import type { RuntimeState } from "../lib/runtime-state.ts";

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
      description: "Whether to include truncated page content in addition to summaries (default false).",
    },
  },
  required: ["query"],
  additionalProperties: false,
} as const;

export function registerWebSearch(pi: ExtensionAPI, _state: RuntimeState): void {
  pi.registerTool({
    name: "web_search",
    label: "web_search",
    description:
      "Search the public web via DeepSeek Search API and return cleaned titles, URLs, summaries, and optional truncated page content.",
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
      const result = await runDeepSeekSearch(rawParams as WebSearchInput, { signal });
      return {
        content: [{ type: "text", text: result.formattedText }],
        details: {
          query: result.query,
          count: result.items.length,
          durationMs: result.durationMs,
          items: result.items,
        },
      };
    },
  });
}
