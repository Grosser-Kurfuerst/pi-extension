import { spawn } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}

export function emptyUsage(): UsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
}

export function mergeUsage(a: UsageTotals, b?: UsageTotals): UsageTotals {
  if (!b) return { ...a };
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    totalTokens: a.totalTokens + b.totalTokens,
    cost: a.cost + b.cost,
  };
}

export interface ToolCallRecord {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  isError: boolean;
  durationMs?: number;
  resultText: string;
}

export interface PiRunOptions {
  cwd: string;
  model: string;
  thinking?: ThinkingLevel;
  prompt?: string;
  prompts?: string[];
  extensions?: string[];
  appendSystemPrompt?: string;
  noContextFiles?: boolean;
  noTools?: boolean;
  tools?: string[];
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface PiRunResult {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stderr: string;
  settled: boolean;
  aborted: boolean;
  turns: number;
  thinkingBlocks: string[];
  finalText: string;
  allAssistantText: string;
  toolCalls: ToolCallRecord[];
  appendedCustomEntries: string[];
  appendedCustomMessages: string[];
  customMessageTypes: string[];
  usage: UsageTotals;
  subagentUsage: UsageTotals;
  turnUsage: UsageTotals[];
  errors: string[];
  parseErrors: number;
}

const activeTempDirs = new Set<string>();
let cleanupRegistered = false;

function registerSignalCleanup(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;

  const cleanAndExit = async (signal: NodeJS.Signals) => {
    await Promise.allSettled(
      [...activeTempDirs].map((dir) => rm(dir, { recursive: true, force: true })),
    );
    activeTempDirs.clear();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };

  process.once("SIGINT", () => void cleanAndExit("SIGINT"));
  process.once("SIGTERM", () => void cleanAndExit("SIGTERM"));
}

export async function withTempWorkdir<T>(
  prefix: string,
  fixtureDir: string | null,
  keepTmp: boolean,
  fn: (workDir: string) => Promise<T>,
): Promise<{ value: T; workDir: string; cleaned: boolean }> {
  registerSignalCleanup();
  const workDir = await mkdtemp(path.join(os.tmpdir(), `pi-eval-${prefix}-`));
  activeTempDirs.add(workDir);

  if (fixtureDir) {
    await cp(fixtureDir, workDir, { recursive: true });
  }

  let cleaned = false;
  try {
    const value = await fn(workDir);
    return { value, workDir, cleaned };
  } finally {
    if (!keepTmp) {
      await rm(workDir, { recursive: true, force: true });
      activeTempDirs.delete(workDir);
      cleaned = true;
    }
  }
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("\n");
}

export function readUsage(raw: unknown): UsageTotals {
  const u = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const input = num(u.input);
  const output = num(u.output);
  const cacheRead = num(u.cacheRead);
  const cacheWrite = num(u.cacheWrite);
  const totalTokens = num(u.totalTokens) || input + output + cacheRead + cacheWrite;
  let cost = 0;
  if (typeof u.cost === "number" && Number.isFinite(u.cost)) {
    cost = u.cost;
  } else if (u.cost && typeof u.cost === "object") {
    const costObj = u.cost as Record<string, unknown>;
    cost =
      num(costObj.total) ||
      num(costObj.input) + num(costObj.output) + num(costObj.cacheRead) + num(costObj.cacheWrite);
  }
  return { input, output, cacheRead, cacheWrite, totalTokens, cost };
}

export function addUsage(acc: UsageTotals, delta: UsageTotals): void {
  acc.input += delta.input;
  acc.output += delta.output;
  acc.cacheRead += delta.cacheRead;
  acc.cacheWrite += delta.cacheWrite;
  acc.totalTokens += delta.totalTokens;
  acc.cost += delta.cost;
}

export async function runPi(options: PiRunOptions): Promise<PiRunResult> {
  const args: string[] = [
    "--mode",
    "json",
    "--no-session",
    "--no-mcp",
    "--no-approve",
    "--no-extensions",
    "--model",
    options.model,
  ];

  if (options.thinking) {
    args.push("--thinking", options.thinking);
  }
  if (options.noTools) {
    args.push("--no-tools");
  } else if (options.tools && options.tools.length > 0) {
    args.push("--tools", options.tools.join(","));
  }
  if (options.noContextFiles) {
    args.push("--no-context-files");
  }
  if (options.appendSystemPrompt) {
    args.push("--append-system-prompt", path.resolve(options.appendSystemPrompt));
  }
  for (const ext of options.extensions ?? []) {
    args.push("--extension", path.resolve(ext));
  }
  const promptList =
    options.prompts && options.prompts.length > 0
      ? options.prompts
      : options.prompt !== undefined
        ? [options.prompt]
        : [];
  if (promptList.length === 0) {
    throw new Error("runPi requires either 'prompt' or non-empty 'prompts'");
  }
  args.push("--", ...promptList);

  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? 180_000;

  return new Promise<PiRunResult>((resolve, reject) => {
    const child = spawn("pi", args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: options.env ? { ...process.env, ...options.env } : process.env,
    });

    const result: PiRunResult = {
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      stderr: "",
      settled: false,
      aborted: false,
      turns: 0,
      thinkingBlocks: [],
      finalText: "",
      allAssistantText: "",
      toolCalls: [],
      appendedCustomEntries: [],
      appendedCustomMessages: [],
      customMessageTypes: [],
      usage: emptyUsage(),
      subagentUsage: emptyUsage(),
      turnUsage: [],
      errors: [],
      parseErrors: 0,
    };

    const pendingTools = new Map<string, ToolCallRecord>();
    const assistantTexts: string[] = [];

    const timer = setTimeout(() => {
      result.timedOut = true;
      result.errors.push(`Timed out after ${timeoutMs}ms`);
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3000).unref();
    }, timeoutMs);

    // Per Pi JSON stream spec, split strictly on LF (\n), not Node readline.
    let stdoutBuf = "";
    const handleLine = (rawLine: string) => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (!line.trim()) return;

      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line) as Record<string, unknown>;
      } catch {
        result.parseErrors += 1;
        return;
      }

      const type = event.type;
      if (type === "turn_start") {
        result.turns += 1;
        return;
      }

      if (type === "message_update") {
        const sub = event.assistantMessageEvent as Record<string, unknown> | undefined;
        if (sub?.type === "thinking_end" && typeof sub.content === "string") {
          result.thinkingBlocks.push(sub.content);
        } else if (sub?.type === "error") {
          result.errors.push(String(sub.error ?? sub.reason ?? "stream error"));
        }
        return;
      }

      if (type === "message_end") {
        const msg = event.message as Record<string, unknown> | undefined;
        if (msg?.role === "custom" && typeof msg.customType === "string") {
          result.customMessageTypes.push(msg.customType);
          return;
        }
        if (msg?.role === "assistant") {
          const text = extractTextFromContent(msg.content);
          if (text) {
            assistantTexts.push(text);
            result.finalText = text;
          }
          if (Array.isArray(msg.content) && result.thinkingBlocks.length === 0) {
            for (const block of msg.content) {
              if (
                block &&
                typeof block === "object" &&
                (block as { type?: string }).type === "thinking"
              ) {
                const thinking = (block as { thinking?: unknown; text?: unknown }).thinking ??
                  (block as { text?: unknown }).text;
                if (typeof thinking === "string" && thinking.trim()) {
                  result.thinkingBlocks.push(thinking);
                }
              }
            }
          }
          if (msg.stopReason === "error" || typeof msg.errorMessage === "string") {
            result.errors.push(String(msg.errorMessage ?? "assistant stopReason=error"));
          }
          if (msg.usage) {
            const u = readUsage(msg.usage);
            result.turnUsage.push(u);
            addUsage(result.usage, u);
          }
        }
        return;
      }

      if (type === "tool_execution_start") {
        const toolCallId = String(event.toolCallId ?? "");
        const rec: ToolCallRecord = {
          toolCallId,
          toolName: String(event.toolName ?? ""),
          args: (event.args && typeof event.args === "object"
            ? event.args
            : {}) as Record<string, unknown>,
          isError: false,
          resultText: "",
        };
        pendingTools.set(toolCallId, rec);
        result.toolCalls.push(rec);
        return;
      }

      if (type === "tool_execution_end") {
        const toolCallId = String(event.toolCallId ?? "");
        const existing = pendingTools.get(toolCallId);
        const rec: ToolCallRecord = existing ?? {
          toolCallId,
          toolName: String(event.toolName ?? ""),
          args: {},
          isError: false,
          resultText: "",
        };
        rec.isError = Boolean(event.isError);
        if (typeof event.durationMs === "number") rec.durationMs = event.durationMs;
        const resObj = event.result as Record<string, unknown> | undefined;
        rec.resultText = extractTextFromContent(resObj?.content ?? resObj);
        const details =
          resObj?.details && typeof resObj.details === "object"
            ? (resObj.details as Record<string, unknown>)
            : undefined;
        if (rec.toolName === "subagent" && details?.usage) {
          addUsage(result.subagentUsage, readUsage(details.usage));
        }
        if (!existing) result.toolCalls.push(rec);
        return;
      }

      if (type === "entry_appended") {
        const entry = event.entry as Record<string, unknown> | undefined;
        if (entry?.type === "custom" && typeof entry.customType === "string") {
          result.appendedCustomEntries.push(entry.customType);
        } else if (entry?.type === "custom_message" && typeof entry.customType === "string") {
          result.appendedCustomMessages.push(entry.customType);
        }
        return;
      }

      if (type === "agent_settled") {
        result.settled = true;
        result.aborted = result.aborted || Boolean(event.aborted);
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuf += chunk;
      let idx = stdoutBuf.indexOf("\n");
      while (idx !== -1) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        handleLine(line);
        idx = stdoutBuf.indexOf("\n");
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      result.stderr += chunk;
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (stdoutBuf.length > 0) handleLine(stdoutBuf);
      result.exitCode = code;
      result.durationMs = Date.now() - startedAt;
      result.allAssistantText = assistantTexts.join("\n\n");
      resolve(result);
    });
  });
}

export async function runNodeTest(
  cwd: string,
  testFiles: string[],
): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--test", ...testFiles], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (output += d));
    child.stderr.on("data", (d: string) => (output += d));
    child.on("close", (code) => resolve({ ok: code === 0, output }));
  });
}
