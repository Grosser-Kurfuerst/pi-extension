import { deepseekSearchProvider } from "./deepseek-search.ts";
import { exaSearchProvider } from "./exa-search.ts";
import {
  validateWebSearchInput,
  type SearchProvider,
  type WebSearchInput,
  type WebSearchOptions,
  type WebSearchProviderId,
  type WebSearchResult,
} from "./web-search-common.ts";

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
