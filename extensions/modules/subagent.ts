import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  loadAgentCatalog,
  resolveAgentDir,
  resolveSubagentModelAndThinking,
  type AgentDefinition,
  type ResolvedModelArgs,
} from "../lib/agent-loader.ts";
import {
  createSubagentStreamCollector,
  JsonlLineSplitter,
  type ParsedSubagentStream,
} from "../lib/jsonl-parser.ts";
import type { RuntimeState } from "../lib/runtime-state.ts";

export interface SubagentOptions {
  piBinary?: string;
  defaultTimeoutMs?: number;
  killGraceMs?: number;
  agentDir?: string;
  bundledAgentsDir?: string | null;
  readonlyEntryPath?: string;
}

export interface SubagentToolDetails {
  agent: string;
  cwd: string;
  model: string;
  requestedThinking?: string;
  tools: string[];
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  turns: number;
  toolCallCount: number;
  toolErrorCount: number;
  parseErrors: number;
  settled: boolean;
  aborted: boolean;
  stopReason?: string;
  usage?: ParsedSubagentStream["usage"];
}

const SUBAGENT_TOOL_SCHEMA = {
  type: "object",
  properties: {
    agent: {
      type: "string",
      description:
        "Name of the read-only subagent (bundled 'reviewer'/'explorer' or custom definitions under $AGENT_DIR/agents/*.md).",
    },
    task: {
      type: "string",
      description:
        "Task prompt delivered via piped stdin to the isolated subagent (preserves leading '@', large diffs, and internal whitespace; Pi trims leading/trailing whitespace of the overall stdin input).",
    },
    cwd: {
      type: "string",
      description: "Optional working directory (relative to current cwd or absolute). Defaults to current cwd.",
    },
  },
  required: ["agent", "task"],
  additionalProperties: false,
} as const;

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_KILL_GRACE_MS = 2000;
const MAX_STDERR_BUFFER_BYTES = 16 * 1024;
const MAX_STDERR_REPORT_BYTES = 2048;

export function buildSubagentCliArgs(params: {
  agent: AgentDefinition;
  modelArgs: ResolvedModelArgs;
  readonlyEntryPath: string;
  systemPromptPath: string;
}): string[] {
  return [
    "--mode",
    "json",
    "--no-session",
    "--no-mcp",
    "--no-approve",
    "--offline",
    "--no-extensions",
    "--extension",
    params.readonlyEntryPath,
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--tools",
    params.agent.tools.join(","),
    "--system-prompt",
    params.systemPromptPath,
    "--append-system-prompt",
    "",
    ...params.modelArgs.cliArgs,
  ];
}

function killProcessTree(pid: number, sig: NodeJS.Signals): void {
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      // Fallback to direct pid if process group does not exist.
    }
  }
  try {
    process.kill(pid, sig);
  } catch {
    // Process already exited.
  }
}

function isProcessGroupAlive(pid: number): boolean {
  if (process.platform === "win32") {
    return false;
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function ensureProcessGroupReaped(
  pid: number | undefined,
  terminatedAt: number | null,
  killGraceMs: number,
): Promise<void> {
  if (pid === undefined || process.platform === "win32") return;
  if (!isProcessGroupAlive(pid)) return;

  const deadline = (terminatedAt ?? Date.now()) + killGraceMs;
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, Math.min(25, Math.max(1, deadline - Date.now()))));
  }

  if (isProcessGroupAlive(pid)) {
    killProcessTree(pid, "SIGKILL");
  }
}

function trimStderrForReport(stderrText: string): string {
  const trimmed = stderrText.trim();
  if (trimmed.length === 0) return "";
  const buf = Buffer.from(trimmed, "utf8");
  if (buf.length <= MAX_STDERR_REPORT_BYTES) return trimmed;
  return buf.subarray(0, MAX_STDERR_REPORT_BYTES).toString("utf8").trim();
}

function makeErrorResult(message: string, details: SubagentToolDetails) {
  return {
    content: [{ type: "text" as const, text: message }],
    details,
    isError: true,
  };
}

export function registerSubagent(
  pi: ExtensionAPI,
  state: RuntimeState,
  options?: SubagentOptions,
): void {
  const defaultReadonlyEntryPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../subagent-readonly-entry.ts",
  );

  pi.registerTool({
    name: "subagent",
    label: "subagent",
    description:
      "Run an isolated read-only subagent (such as reviewer or explorer) with restricted tools (read, grep, find, ls, git_read) and return its final report.",
    promptSnippet:
      "Delegate a read-only code review or exploration task to a specialized subagent (e.g. reviewer, explorer)",
    promptGuidelines: [
      "Use subagent with agent='reviewer' for independent read-only code review and agent='explorer' for read-only codebase research. Subagents cannot edit files or run shell commands.",
      "Autonomous high-risk review gate: before finalizing non-trivial logic changes in high-risk domains — concurrency/locking/ordering, crash recovery/persistence/GC/state machines, security/redaction/sanitization boundaries, or multi-file coupled invariants/specs — run ONE autonomous subagent(agent='reviewer') audit after local verification passes, even when your own test script or the repo's smoke/repro tests already passed (author-written tests share author blind spots). Because the subagent only sees `task`, pass the spec path (or task requirements/acceptance criteria when no spec file exists), modified file paths, executed verification commands and outcomes, key invariants/boundaries to audit, and note if the workspace is non-git. Fix evidence-backed blocking defects, re-run targeted verification, and finalize without chaining extra autonomous review rounds (this 1-round cap applies only to autonomous calls, not user-requested review loops).",
      "Autonomous anti-overuse rule: unless the user explicitly asks for a review, do NOT autonomously call subagent(agent='reviewer') for tasks outside the high-risk domains above — including straightforward single-file edits, small scripts/macros/CLI utilities, config/doc/formatting changes, or routine bugfixes.",
    ],
    parameters: SUBAGENT_TOOL_SCHEMA as any,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
      if (signal?.aborted || state.shuttingDown) {
        throw new Error("Subagent aborted");
      }

      const params = (rawParams ?? {}) as { agent?: unknown; task?: unknown; cwd?: unknown };
      const agentName = typeof params.agent === "string" ? params.agent.trim() : "";
      const taskText = typeof params.task === "string" ? params.task : "";

      const baseDetails: SubagentToolDetails = {
        agent: agentName,
        cwd: ctx.cwd,
        model: "@default",
        tools: [],
        exitCode: null,
        exitSignal: null,
        turns: 0,
        toolCallCount: 0,
        toolErrorCount: 0,
        parseErrors: 0,
        settled: false,
        aborted: false,
      };

      if (agentName.length === 0) {
        return makeErrorResult("Subagent parameter 'agent' must be a non-empty string.", baseDetails);
      }
      if (taskText.trim().length === 0) {
        return makeErrorResult("Subagent parameter 'task' must be non-empty.", baseDetails);
      }

      const resolvedAgentDir = options?.agentDir
        ? resolveAgentDir({ ...process.env, PI_CODING_AGENT_DIR: options.agentDir })
        : resolveAgentDir();

      const catalog = loadAgentCatalog(resolvedAgentDir, {
        bundledAgentsDir: options?.bundledAgentsDir,
      });
      const def = catalog.definitions.get(agentName);
      if (!def) {
        const configErr = catalog.errors.get(agentName);
        if (configErr) {
          return makeErrorResult(
            `Failed to load subagent '${agentName}': ${configErr.message}`,
            baseDetails,
          );
        }
        const available = [...catalog.definitions.keys()].sort();
        const availableHint =
          available.length > 0 ? `Available agents: ${available.join(", ")}.` : "No agents found.";
        return makeErrorResult(`Unknown subagent '${agentName}'. ${availableHint}`, baseDetails);
      }

      const targetCwd =
        typeof params.cwd === "string" && params.cwd.trim().length > 0
          ? path.resolve(ctx.cwd, params.cwd)
          : ctx.cwd;
      baseDetails.cwd = targetCwd;
      baseDetails.tools = [...def.tools];

      try {
        const stat = statSync(targetCwd);
        if (!stat.isDirectory()) {
          return makeErrorResult(`Subagent cwd is not a directory: ${targetCwd}`, baseDetails);
        }
      } catch {
        return makeErrorResult(`Subagent cwd does not exist: ${targetCwd}`, baseDetails);
      }

      const readonlyEntryPath = options?.readonlyEntryPath ?? defaultReadonlyEntryPath;
      if (!existsSync(readonlyEntryPath)) {
        return makeErrorResult(
          `Subagent readonly entry not found: ${readonlyEntryPath}`,
          baseDetails,
        );
      }

      const parentModel = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined;
      const parentThinking = ctx.thinkingLevel ?? pi.getThinkingLevel?.();

      let modelArgs: ResolvedModelArgs;
      try {
        modelArgs = resolveSubagentModelAndThinking(def, parentModel, parentThinking);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return makeErrorResult(`Subagent model/thinking configuration error: ${msg}`, baseDetails);
      }

      baseDetails.model = modelArgs.displayModel;
      baseDetails.requestedThinking = modelArgs.requestedThinking;

      const piBinary = options?.piBinary ?? process.env.PI_BIN ?? "pi";
      const timeoutMs = options?.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
      const killGraceMs = options?.killGraceMs ?? DEFAULT_KILL_GRACE_MS;

      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
      let timeoutTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let abortHandler: (() => void) | undefined;

      try {
        const systemPromptPath = path.join(tmpDir, "prompt.md");
        await writeFile(systemPromptPath, def.systemPrompt, { encoding: "utf8", mode: 0o600 });

        if (signal?.aborted || state.shuttingDown) {
          throw new Error("Subagent aborted");
        }

        const cliArgs = buildSubagentCliArgs({
          agent: def,
          modelArgs,
          readonlyEntryPath,
          systemPromptPath,
        });

        const splitter = new JsonlLineSplitter();
        const collector = createSubagentStreamCollector();
        const stderrChunks: Buffer[] = [];
        let stderrBytes = 0;

        let timedOut = false;
        let abortedBySignal = false;
        let terminating = false;
        let terminatedAt: number | null = null;
        let closed = false;
        let spawnError: Error | undefined;
        let exitCode: number | null = null;
        let exitSignal: NodeJS.Signals | null = null;

        const child = spawn(piBinary, cliArgs, {
          cwd: targetCwd,
          stdio: ["pipe", "pipe", "pipe"],
          detached: process.platform !== "win32",
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: resolvedAgentDir,
          },
        });

        const terminateChild = () => {
          if (terminating || closed) return;
          terminating = true;
          terminatedAt = Date.now();
          const pid = child.pid;
          if (pid === undefined) return;

          killProcessTree(pid, "SIGTERM");
          killTimer = setTimeout(() => {
            if (!closed || isProcessGroupAlive(pid)) {
              killProcessTree(pid, "SIGKILL");
            }
          }, killGraceMs);
        };

        child.stdin.on("error", () => {
          // Ignore EPIPE when child exits before consuming stdin.
        });

        child.stdout.on("data", (chunk: Buffer) => {
          splitter.push(chunk, (line) => collector.consumeLine(line));
        });

        child.stderr.on("data", (chunk: Buffer) => {
          if (stderrBytes >= MAX_STDERR_BUFFER_BYTES) return;
          const remaining = MAX_STDERR_BUFFER_BYTES - stderrBytes;
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          stderrChunks.push(slice);
          stderrBytes += slice.length;
        });

        const donePromise = new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            closed = true;
            resolve();
          };

          child.once("error", (err) => {
            spawnError = err;
            finish();
          });

          child.once("close", (code, sig) => {
            exitCode = code;
            exitSignal = sig;
            finish();
          });
        });

        timeoutTimer = setTimeout(() => {
          timedOut = true;
          terminateChild();
        }, timeoutMs);

        if (signal) {
          abortHandler = () => {
            abortedBySignal = true;
            terminateChild();
          };
          if (signal.aborted) {
            abortHandler();
          } else {
            signal.addEventListener("abort", abortHandler, { once: true });
          }
        }

        // Deliver task via piped stdin so leading '@' or huge diffs are never parsed as CLI fileArgs or hit E2BIG.
        // Note: Pi 1.8.0 readPipedStdin() calls data.trim(), so overall leading/trailing whitespace is trimmed.
        child.stdin.end(taskText, "utf8");

        await donePromise;
        if (terminating) {
          await ensureProcessGroupReaped(child.pid, terminatedAt, killGraceMs);
        }
        splitter.flush((line) => collector.consumeLine(line));

        const parsed = collector.getResult();
        const stderrText = Buffer.concat(stderrChunks).toString("utf8");

        const details: SubagentToolDetails = {
          ...baseDetails,
          exitCode,
          exitSignal,
          turns: parsed.turns,
          toolCallCount: parsed.toolCallCount,
          toolErrorCount: parsed.toolErrorCount,
          parseErrors: parsed.parseErrors,
          settled: parsed.settled,
          aborted: parsed.aborted,
          stopReason: parsed.stopReason,
          usage: parsed.usage,
        };

        if (abortedBySignal) {
          throw new Error("Subagent aborted");
        }
        if (timedOut) {
          const seconds = Math.max(1, Math.round(timeoutMs / 1000));
          throw new Error(`Subagent timed out after ${seconds}s`);
        }
        if (spawnError) {
          return makeErrorResult(
            `Subagent '${def.name}' failed to spawn '${piBinary}': ${spawnError.message}`,
            details,
          );
        }

        const failures: string[] = [];
        if (exitCode !== 0 || exitSignal !== null) {
          failures.push(`exited abnormally (code=${String(exitCode)}, signal=${String(exitSignal)})`);
        }
        if (parsed.parseErrors > 0) {
          failures.push(`encountered ${parsed.parseErrors} malformed JSONL line(s)`);
        }
        if (!parsed.settled || parsed.aborted) {
          failures.push(`did not settle cleanly (settled=${String(parsed.settled)}, aborted=${String(parsed.aborted)})`);
        }
        if (parsed.stopReason !== "stop") {
          const extra = parsed.errorMessage ? `: ${parsed.errorMessage}` : "";
          failures.push(`unexpected stopReason '${String(parsed.stopReason ?? "none")}'${extra}`);
        }
        if (parsed.finalText.trim().length === 0) {
          failures.push("final assistant message had empty text");
        }

        if (failures.length > 0) {
          const parts = [`Subagent '${def.name}' failed: ${failures.join("; ")}.`];
          const stderrSnippet = trimStderrForReport(stderrText);
          if (stderrSnippet.length > 0) {
            parts.push(`stderr:\n${stderrSnippet}`);
          }
          if (parsed.finalText.trim().length > 0) {
            const partial = parsed.finalText.trim().slice(0, 800);
            parts.push(`partial output:\n${partial}`);
          }
          return makeErrorResult(parts.join("\n\n"), details);
        }

        return {
          content: [{ type: "text" as const, text: parsed.finalText }],
          details,
        };
      } finally {
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        if (signal && abortHandler) {
          signal.removeEventListener("abort", abortHandler);
        }
        await rm(tmpDir, { recursive: true, force: true });
      }
    },
  });
}
