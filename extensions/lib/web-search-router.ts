import { deepseekSearchProvider, validateWebSearchInput } from "./deepseek-search.ts";
import { exaSearchProvider } from "./exa-search.ts";

export { validateWebSearchInput };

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

const PROVIDERS: Record<WebSearchProviderId, SearchProvider> = {
  deepseek: deepseekSearchProvider,
  exa: exaSearchProvider,
};

export function resolveWebSearchProvider(env: NodeJS.ProcessEnv = process.env): SearchProvider {
  const raw = env.PI_WEB_SEARCH_PROVIDER?.trim();
  const normalized = raw ? raw.toLowerCase() : "auto";

  if (normalized === "auto") {
    return deepseekSearchProvider.isConfigured(env) ? deepseekSearchProvider : exaSearchProvider;
  }
  if (normalized === "exa") {
    return PROVIDERS.exa;
  }
  if (normalized === "deepseek") {
    return PROVIDERS.deepseek;
  }
  throw new Error(
    "Invalid PI_WEB_SEARCH_PROVIDER (or piKit.webSearch.provider): expected 'auto', 'exa', or 'deepseek'.",
  );
}

export async function runWebSearch(
  input: WebSearchInput,
  options?: WebSearchOptions,
): Promise<WebSearchResult> {
  const normalized = validateWebSearchInput(input);
  const env = options?.env ?? process.env;
  const provider = resolveWebSearchProvider(env);
  return provider.search(normalized, options);
}
