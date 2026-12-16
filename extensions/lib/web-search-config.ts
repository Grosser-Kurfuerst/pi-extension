import { readFile } from "node:fs/promises";
import path from "node:path";
import { resolveAgentDir } from "./agent-loader.ts";

type JsonObject = Record<string, unknown>;

const DEEPSEEK_CREDENTIAL_ID = "pi-kit-deepseek-search";
const EXA_CREDENTIAL_ID = "pi-kit-exa-search";

interface WebSearchFileSettings {
  provider?: string;
  deepseekSearchBaseUrl?: string;
  exaMcpUrl?: string;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readConfigFile(agentDir: string, fileName: string): Promise<JsonObject> {
  let raw: string;
  try {
    raw = await readFile(path.join(agentDir, fileName), "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return {};
    throw new Error(`Failed to read Pi config file ${fileName}${code ? ` (${code})` : ""}.`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(`Invalid JSON in Pi config file ${fileName}.`);
  }
  if (!isJsonObject(parsed)) {
    throw new Error(`Pi config file ${fileName} must contain a JSON object.`);
  }
  return parsed;
}

function readWebSearchSettings(settings: JsonObject): WebSearchFileSettings {
  const piKit = settings.piKit;
  if (piKit === undefined) return {};
  if (!isJsonObject(piKit)) {
    throw new Error("Invalid Pi config file settings.json: 'piKit' must be an object.");
  }
  const webSearch = piKit.webSearch;
  if (webSearch === undefined) return {};
  if (!isJsonObject(webSearch)) {
    throw new Error("Invalid Pi config file settings.json: 'piKit.webSearch' must be an object.");
  }

  const result: WebSearchFileSettings = {};
  for (const field of ["provider", "deepseekSearchBaseUrl", "exaMcpUrl"] as const) {
    const value = webSearch[field];
    if (value === undefined) continue;
    if (typeof value !== "string") {
      throw new Error(
        `Invalid Pi config file settings.json field 'piKit.webSearch.${field}': expected a string.`,
      );
    }
    result[field] = value;
  }
  return result;
}

function readCredentialKey(auth: JsonObject, credentialId: string): string | undefined {
  const entry = auth[credentialId];
  if (entry === undefined) return undefined;
  if (!isJsonObject(entry)) {
    throw new Error(
      `Invalid Pi config file auth.json entry '${credentialId}': expected an object with type 'api_key'.`,
    );
  }
  if (entry.type !== "api_key") {
    throw new Error(
      `Invalid Pi config file auth.json entry '${credentialId}': expected type 'api_key'.`,
    );
  }
  if (typeof entry.key !== "string") {
    throw new Error(
      `Invalid Pi config file auth.json entry '${credentialId}': expected a string 'key'.`,
    );
  }
  const key = entry.key.trim();
  if (key.startsWith("!")) {
    throw new Error(
      `Unsupported Pi config file auth.json entry '${credentialId}': command credentials ('!...') are not supported; provide a literal API key.`,
    );
  }
  return key;
}

export async function loadWebSearchEnv(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const agentDir = resolveAgentDir(env);
  const [settings, auth] = await Promise.all([
    readConfigFile(agentDir, "settings.json"),
    readConfigFile(agentDir, "auth.json"),
  ]);
  const search = readWebSearchSettings(settings);
  return {
    PI_WEB_SEARCH_PROVIDER: env.PI_WEB_SEARCH_PROVIDER ?? search.provider,
    DEEPSEEK_API_KEY: env.DEEPSEEK_API_KEY ?? readCredentialKey(auth, DEEPSEEK_CREDENTIAL_ID),
    EXA_API_KEY: env.EXA_API_KEY ?? readCredentialKey(auth, EXA_CREDENTIAL_ID),
    DEEPSEEK_SEARCH_BASE_URL: env.DEEPSEEK_SEARCH_BASE_URL ?? search.deepseekSearchBaseUrl,
    EXA_MCP_URL: env.EXA_MCP_URL ?? search.exaMcpUrl,
  };
}
