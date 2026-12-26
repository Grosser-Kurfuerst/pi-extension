#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { BridgeClientError, cancelBridgeTask, listBridges, startBridgeTask, waitBridgeTask } from "./client.ts";

const USAGE = [
  "Usage:",
  "  pi-bridge list [--cwd <dir>]",
  "  pi-bridge start (--task-file <path> | --stdin) [--target <id|name>] [--cwd <dir>]",
  "  pi-bridge wait <taskId> [--target <id|name>] [--cwd <dir>] [--timeout <sec>]",
  "  pi-bridge run (--task-file <path> | --stdin) [--target <id|name>] [--cwd <dir>]",
  "  pi-bridge cancel [taskId] [--target <id|name>] [--cwd <dir>]",
].join("\n");

const OPT_TARGET = { target: { type: "string" }, cwd: { type: "string" } } as const;
const OPT_TASK = { ...OPT_TARGET, stdin: { type: "boolean" }, "task-file": { type: "string" } } as const;

function optStr(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (value.trim().length === 0) throw new Error(`${label} must be a non-empty string.`);
  return value;
}

function targetOpts(values: { target?: string; cwd?: string }): { target?: string; cwd?: string } {
  return { target: optStr(values.target, "--target"), cwd: optStr(values.cwd, "--cwd") };
}

function parseTimeoutMs(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const sec = raw.trim().length > 0 ? Number(raw) : Number.NaN;
  if (!Number.isFinite(sec) || sec < 0) {
    throw new Error("--timeout must be a non-negative finite number of seconds.");
  }
  return sec === 0 ? 0 : Math.max(1, Math.round(sec * 1000));
}

async function readTaskPrompt(useStdin: boolean | undefined, taskFile: string | undefined): Promise<string> {
  if (Boolean(useStdin) === (taskFile !== undefined)) {
    throw new Error("Specify exactly one of --stdin or --task-file <path>.");
  }
  let task: string;
  if (useStdin) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    task = Buffer.concat(chunks).toString("utf8");
  } else {
    task = await readFile(optStr(taskFile, "--task-file")!, "utf8");
  }
  if (task.trim().length === 0) throw new Error("Task prompt must not be empty.");
  return task;
}

function writeJson(value: unknown, failed = false): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
  if (failed) process.exitCode = 1;
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command) throw new Error(USAGE);

  switch (command) {
    case "list": {
      const { values } = parseArgs({ args: rest, options: { cwd: { type: "string" } } });
      const cwd = optStr(values.cwd, "--cwd");
      return writeJson(await listBridges(cwd ? { cwd } : undefined));
    }
    case "start":
    case "run": {
      const { values } = parseArgs({ args: rest, options: OPT_TASK });
      const task = await readTaskPrompt(values.stdin, values["task-file"]);
      const started = await startBridgeTask({ task, ...targetOpts(values) });
      if (command === "start") return writeJson(started);
      const result = await waitBridgeTask({ taskId: started.taskId, target: started.bridgeId });
      return writeJson(result, result.status === "failed" || result.status === "cancelled");
    }
    case "wait": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: { ...OPT_TARGET, timeout: { type: "string" } },
        allowPositionals: true,
      });
      if (positionals.length !== 1) throw new Error(`Expected exactly one <taskId>.\n${USAGE}`);
      const result = await waitBridgeTask({
        taskId: optStr(positionals[0], "<taskId>")!,
        ...targetOpts(values),
        timeoutMs: parseTimeoutMs(values.timeout),
      });
      return writeJson(result, result.status === "failed" || result.status === "cancelled");
    }
    case "cancel": {
      const { values, positionals } = parseArgs({ args: rest, options: OPT_TARGET, allowPositionals: true });
      if (positionals.length > 1) throw new Error(`Expected at most one [taskId].\n${USAGE}`);
      return writeJson(await cancelBridgeTask({ taskId: optStr(positionals[0], "<taskId>"), ...targetOpts(values) }));
    }
    default:
      throw new Error(`Unknown command '${command}'.\n${USAGE}`);
  }
}

try {
  await main();
} catch (err) {
  const msg =
    err instanceof BridgeClientError
      ? `[${err.code}] ${err.message}`
      : err instanceof Error
        ? err.message
        : String(err);
  process.stderr.write(`${msg}\n`);
  process.exitCode = 1;
}
