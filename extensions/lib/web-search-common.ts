import { capTextToUtf8Bytes } from "./web-text.ts";

export type WebSearchProviderId = "exa" | "deepseek";
export type WebSearchResultFormat = "items" | "text";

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
  provider: WebSearchProviderId;
  query: string;
  resultFormat: WebSearchResultFormat;
  count: number | null;
  needContentApplied: boolean;
  items: WebSearchItem[];
  formattedText: string;
  durationMs: number;
}

export interface WebSearchOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRawBytes?: number;
  signal?: AbortSignal;
}

export interface SearchProvider {
  readonly id: WebSearchProviderId;
  isConfigured(env: NodeJS.ProcessEnv): boolean;
  search(input: Required<WebSearchInput>, options?: WebSearchOptions): Promise<WebSearchResult>;
}

export const DEFAULT_SEARCH_TIMEOUT_MS = 15_000;
export const MAX_SEARCH_OUTPUT_BYTES = 16 * 1024;

export function formatSearchItems(
  query: string,
  items: WebSearchItem[],
  options?: { note?: string },
): string {
  if (items.length === 0) {
    return `No search results found for "${query}".`;
  }

  const blocks: string[] = [`Search results for "${query}" (${items.length}):`];
  if (options?.note) {
    blocks.push(options.note);
  }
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

  return capTextToUtf8Bytes(blocks.join("\n\n"), MAX_SEARCH_OUTPUT_BYTES, "\n\n[Truncated to 16 KiB]");
}

export function validateWebSearchInput(input: WebSearchInput): Required<WebSearchInput> {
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
  return { query, count, needContent: input.needContent === true };
}
