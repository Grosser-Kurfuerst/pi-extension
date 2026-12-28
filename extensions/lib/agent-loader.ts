import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SUBAGENT_READONLY_TOOL_NAMES, SUBAGENT_READONLY_TOOLS } from "./readonly-guard.ts";

export const VALID_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ValidThinkingLevel = (typeof VALID_THINKING_LEVELS)[number];
const THINKING_LEVEL_SET = new Set<string>(VALID_THINKING_LEVELS);
const MAX_TIMEOUT_SECONDS = Math.floor(2_147_483_647 / 1000); // Node.js setTimeout limit

export interface AgentDefinition {
  name: string;
  description: string;
  tools: string[];
  model?: string;
  thinking?: string;
  timeoutMs?: number;
  systemPrompt: string;
  filePath: string;
}

export interface AgentCatalog {
  definitions: Map<string, AgentDefinition>;
  errors: Map<string, Error>;
}

export interface ResolvedModelArgs {
  cliArgs: string[];
  displayModel: string;
  requestedThinking?: string;
}

function expandHomePath(rawPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const homeDir = env.HOME && env.HOME.length > 0 ? env.HOME : os.homedir();
  if (rawPath === "~") {
    return path.resolve(homeDir);
  }
  if (rawPath.startsWith("~/")) {
    return path.resolve(homeDir, rawPath.slice(2));
  }
  return path.resolve(rawPath);
}

export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const homeDir = env.HOME && env.HOME.length > 0 ? env.HOME : os.homedir();
  const raw = env.PI_CODING_AGENT_DIR?.trim();
  if (!raw) {
    return path.join(homeDir, ".pi", "agent");
  }
  return expandHomePath(raw, env);
}

export function resolveBundledAgentsDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../agents");
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function parseListValue(raw: string | string[]): string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => unquoteScalar(item)).filter((item) => item.length > 0);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  const inner =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  return inner
    .split(",")
    .map((part) => unquoteScalar(part))
    .filter((part) => part.length > 0);
}

function parseFrontmatterBlock(yamlText: string): Map<string, string | string[]> {
  const fields = new Map<string, string | string[]>();
  const lines = yamlText.split("\n");
  let activeListKey: string | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }

    if (activeListKey !== null && /^\s*-\s+/.test(rawLine)) {
      const item = unquoteScalar(rawLine.replace(/^\s*-\s+/, ""));
      const existing = fields.get(activeListKey);
      if (Array.isArray(existing)) {
        existing.push(item);
      } else {
        fields.set(activeListKey, [item]);
      }
      continue;
    }

    activeListKey = null;
    const colonIdx = rawLine.indexOf(":");
    if (colonIdx === -1) {
      continue;
    }

    const key = rawLine.slice(0, colonIdx).trim();
    const rest = rawLine.slice(colonIdx + 1).trim();
    if (key.length === 0) {
      continue;
    }

    if (rest.length === 0) {
      fields.set(key, []);
      activeListKey = key;
    } else {
      fields.set(key, unquoteScalar(rest));
    }
  }

  return fields;
}

function sanitizeTools(rawTools: string | string[] | undefined, name: string, filePath: string): string[] {
  if (rawTools === undefined) {
    return [...SUBAGENT_READONLY_TOOLS];
  }

  const parsed = parseListValue(rawTools);
  const cleaned: string[] = [];
  const seen = new Set<string>();

  for (const item of parsed) {
    const normalized = item === "glob" ? "find" : item;
    if (SUBAGENT_READONLY_TOOL_NAMES.has(normalized) && !seen.has(normalized)) {
      seen.add(normalized);
      cleaned.push(normalized);
    }
  }

  if (cleaned.length === 0) {
    throw new Error(
      `Agent '${name}' (${filePath}) declared 'tools', but none are allowed read-only tools (allowed: ${SUBAGENT_READONLY_TOOLS.join(", ")}).`,
    );
  }

  return cleaned;
}

export function parseAgentMarkdown(content: string, filePath: string): AgentDefinition {
  const normalized = content.replace(/\r\n/g, "\n");
  let fields = new Map<string, string | string[]>();
  let body = normalized;

  if (normalized.startsWith("---\n")) {
    const match = /^---\n(?:([\s\S]*?)\n)?---(?:\n|$)/.exec(normalized);
    if (!match) {
      throw new Error(`Invalid agent frontmatter in ${filePath}: missing closing '---'.`);
    }
    const yamlText = match[1] ?? "";
    fields = parseFrontmatterBlock(yamlText);
    body = normalized.slice(match[0].length);
  }

  const fallbackName = path.basename(filePath, ".md");
  const rawName = fields.get("name");
  const name =
    typeof rawName === "string" && rawName.trim().length > 0 ? rawName.trim() : fallbackName;

  const rawDescription = fields.get("description");
  const description = typeof rawDescription === "string" ? rawDescription.trim() : "";

  const systemPrompt = body.trim();
  if (systemPrompt.length === 0) {
    throw new Error(`Agent '${name}' (${filePath}) has an empty system prompt body.`);
  }

  const tools = sanitizeTools(fields.has("tools") ? fields.get("tools") : undefined, name, filePath);

  const rawModel = fields.get("model");
  const model = typeof rawModel === "string" && rawModel.trim().length > 0 ? rawModel.trim() : undefined;

  const rawThinking = fields.get("thinking");
  const thinking =
    typeof rawThinking === "string" && rawThinking.trim().length > 0 ? rawThinking.trim() : undefined;

  const rawTimeout = fields.get("timeout");
  let timeoutMs: number | undefined;
  if (rawTimeout !== undefined) {
    const seconds = typeof rawTimeout === "string" && /^\d+$/.test(rawTimeout) ? Number(rawTimeout) : NaN;
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_TIMEOUT_SECONDS) {
      throw new Error(`Agent '${name}' (${filePath}): timeout must be an integer from 1 to ${MAX_TIMEOUT_SECONDS} seconds.`);
    }
    timeoutMs = seconds * 1000;
  }

  return {
    name,
    description,
    tools,
    model,
    thinking,
    timeoutMs,
    systemPrompt,
    filePath,
  };
}

function extractCandidateAgentName(content: string, filePath: string): string {
  const fallbackName = path.basename(filePath, ".md");
  const normalized = content.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return fallbackName;
  }
  const match = /^---\n(?:([\s\S]*?)\n)?---(?:\n|$)/.exec(normalized);
  const frontmatter = match ? (match[1] ?? "") : normalized.slice(4);
  const nameLine = frontmatter.split("\n").find((line) => /^\s*name\s*:/.test(line));
  if (!nameLine) {
    return fallbackName;
  }
  const colonIdx = nameLine.indexOf(":");
  const candidate = unquoteScalar(nameLine.slice(colonIdx + 1)).trim();
  return candidate.length > 0 ? candidate : fallbackName;
}

export interface LoadAgentCatalogOptions {
  bundledAgentsDir?: string | null;
}

function scanAgentsDir(agentsDir: string): AgentCatalog {
  const definitions = new Map<string, AgentDefinition>();
  const errors = new Map<string, Error>();

  if (!existsSync(agentsDir)) {
    return { definitions, errors };
  }

  const entries = readdirSync(agentsDir).sort();
  for (const entry of entries) {
    if (!entry.endsWith(".md")) continue;
    const fullPath = path.join(agentsDir, entry);
    let stats;
    try {
      stats = statSync(fullPath);
    } catch {
      continue;
    }
    if (!stats.isFile()) continue;

    let content = "";
    try {
      content = readFileSync(fullPath, "utf8");
      const def = parseAgentMarkdown(content, fullPath);
      definitions.set(def.name, def);
      errors.delete(def.name);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      const candidateName = extractCandidateAgentName(content, fullPath);
      if (!definitions.has(candidateName)) {
        errors.set(candidateName, error);
      }
    }
  }

  return { definitions, errors };
}

export function loadAgentCatalog(
  agentDir?: string,
  options?: LoadAgentCatalogOptions,
): AgentCatalog {
  const bundledDir =
    options?.bundledAgentsDir === undefined ? resolveBundledAgentsDir() : options.bundledAgentsDir;
  const bundled = bundledDir ? scanAgentsDir(bundledDir) : { definitions: new Map(), errors: new Map() };

  const baseDir = agentDir ? expandHomePath(agentDir) : resolveAgentDir();
  const user = scanAgentsDir(path.join(baseDir, "agents"));

  const definitions = new Map<string, AgentDefinition>(bundled.definitions);
  const errors = new Map<string, Error>(bundled.errors);

  // User-defined agents override bundled defaults; a broken user override must surface its error
  // rather than silently falling back to a bundled agent of the same name.
  for (const [name, err] of user.errors) {
    definitions.delete(name);
    errors.set(name, err);
  }
  for (const [name, def] of user.definitions) {
    errors.delete(name);
    definitions.set(name, def);
  }

  return { definitions, errors };
}

export function loadAgentDefinitions(
  agentDir?: string,
  options?: LoadAgentCatalogOptions,
): Map<string, AgentDefinition> {
  return loadAgentCatalog(agentDir, options).definitions;
}

export function resolveSubagentModelAndThinking(
  def: AgentDefinition,
  parentModel: { provider: string; id: string } | undefined,
  parentThinking: string | undefined,
): ResolvedModelArgs {
  const cliArgs: string[] = [];
  let displayModel: string;

  const rawModel = def.model?.trim();
  if (!rawModel || rawModel === "@default") {
    if (parentModel) {
      cliArgs.push("--provider", parentModel.provider, "--model", parentModel.id);
      displayModel = `${parentModel.provider}/${parentModel.id}`;
    } else {
      displayModel = "@default";
    }
  } else {
    cliArgs.push("--model", rawModel);
    displayModel = rawModel;
  }

  let requestedThinking: string | undefined;
  const rawThinking = def.thinking?.trim();
  if (!rawThinking || rawThinking === "@default") {
    const inherited = parentThinking?.trim();
    if (inherited) {
      if (!THINKING_LEVEL_SET.has(inherited)) {
        throw new Error(
          `Invalid inherited thinking level '${inherited}' for agent '${def.name}' (valid: ${VALID_THINKING_LEVELS.join(", ")}).`,
        );
      }
      requestedThinking = inherited;
    }
  } else {
    if (!THINKING_LEVEL_SET.has(rawThinking)) {
      throw new Error(
        `Invalid thinking level '${rawThinking}' in agent '${def.name}' (${def.filePath}); valid levels: ${VALID_THINKING_LEVELS.join(", ")}.`,
      );
    }
    requestedThinking = rawThinking;
  }

  if (requestedThinking) {
    cliArgs.push("--thinking", requestedThinking);
  }

  return {
    cliArgs,
    displayModel,
    requestedThinking,
  };
}
