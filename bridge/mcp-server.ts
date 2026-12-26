#!/usr/bin/env node
import { JsonlLineSplitter } from "../extensions/lib/jsonl-parser.ts";
import { BridgeClientError, cancelBridgeTask, listBridges, startBridgeTask, waitBridgeTask } from "./client.ts";

const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = { name: "pi-bridge-mcp", version: "1.0.0" } as const;
const WAIT_SEC = { default: 45, min: 1, max: 300 } as const;

const STR = { type: "string" } as const;
const TARGET_PROPS = { target: STR, cwd: STR } as const;

const TOOLS = [
  {
    name: "pi_list",
    description: "List active local Pi TUI bridge sessions, optionally filtered by working directory.",
    inputSchema: { type: "object", properties: { cwd: STR }, additionalProperties: false },
  },
  {
    name: "pi_start",
    description: "Start a delegated task in an active local Pi TUI bridge session.",
    inputSchema: {
      type: "object",
      properties: { task: STR, ...TARGET_PROPS },
      required: ["task"],
      additionalProperties: false,
    },
  },
  {
    name: "pi_wait",
    description: "Wait for a delegated Pi task to finish or return progress after timeoutSec (1-300, default 45).",
    inputSchema: {
      type: "object",
      properties: {
        taskId: STR,
        ...TARGET_PROPS,
        timeoutSec: { type: "number", minimum: WAIT_SEC.min, maximum: WAIT_SEC.max },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "pi_cancel",
    description: "Cancel an active delegated task in a local Pi TUI bridge session.",
    inputSchema: { type: "object", properties: { taskId: STR, ...TARGET_PROPS }, additionalProperties: false },
  },
] as const;

type JsonObject = Record<string, unknown>;
type JsonRpcId = string | number | null;

class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const isRecord = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const isRpcId = (v: unknown): v is JsonRpcId =>
  v === null || typeof v === "string" || (typeof v === "number" && Number.isFinite(v));

function assertAllowedKeys(obj: JsonObject, allowed: readonly string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new RpcError(-32602, `Unexpected parameter '${key}'.`);
  }
}

function optString(obj: JsonObject, field: string): string | undefined {
  const value = obj[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new RpcError(-32602, `Field '${field}' must be a non-empty string.`);
  }
  return value;
}

function reqString(obj: JsonObject, field: string): string {
  const value = optString(obj, field);
  if (value === undefined) throw new RpcError(-32602, `Field '${field}' is required and must be a non-empty string.`);
  return value;
}

function optTimeoutMs(obj: JsonObject): number {
  const v = obj.timeoutSec;
  if (v === undefined) return WAIT_SEC.default * 1000;
  if (typeof v !== "number" || !Number.isFinite(v) || v < WAIT_SEC.min || v > WAIT_SEC.max) {
    throw new RpcError(-32602, `Field 'timeoutSec' must be a number in [${WAIT_SEC.min}, ${WAIT_SEC.max}].`);
  }
  return Math.round(v * 1000);
}

const targetArgs = (args: JsonObject) => ({ target: optString(args, "target"), cwd: optString(args, "cwd") });
const shutdown = new AbortController();

function send(frame: JsonObject): void {
  if (!process.stdout.destroyed && process.stdout.writable) {
    process.stdout.write(`${JSON.stringify(frame)}\n`);
  }
}

const sendError = (id: JsonRpcId, code: number, message: string): void =>
  send({ jsonrpc: "2.0", id, error: { code, message } });

const toolResult = (text: string, isError: boolean): JsonObject => ({
  content: [{ type: "text", text }],
  isError,
});

const errorText = (err: unknown): string =>
  err instanceof BridgeClientError ? `[${err.code}] ${err.message}` : err instanceof Error ? err.message : String(err);

async function callTool(name: string, args: JsonObject): Promise<JsonObject | undefined> {
  let promise: Promise<unknown>;
  switch (name) {
    case "pi_list": {
      assertAllowedKeys(args, ["cwd"]);
      const cwd = optString(args, "cwd");
      promise = listBridges(cwd ? { cwd } : undefined);
      break;
    }
    case "pi_start":
      assertAllowedKeys(args, ["task", "target", "cwd"]);
      promise = startBridgeTask({ task: reqString(args, "task"), ...targetArgs(args) });
      break;
    case "pi_wait":
      assertAllowedKeys(args, ["taskId", "target", "cwd", "timeoutSec"]);
      promise = waitBridgeTask({
        taskId: reqString(args, "taskId"),
        ...targetArgs(args),
        timeoutMs: optTimeoutMs(args),
        signal: shutdown.signal,
      });
      break;
    case "pi_cancel":
      assertAllowedKeys(args, ["taskId", "target", "cwd"]);
      promise = cancelBridgeTask({ taskId: optString(args, "taskId"), ...targetArgs(args) });
      break;
    default:
      throw new RpcError(-32602, `Unknown tool '${name}'.`);
  }

  try {
    return toolResult(JSON.stringify(await promise), false);
  } catch (err) {
    if (shutdown.signal.aborted && err instanceof BridgeClientError && err.code === "ABORTED") return undefined;
    return toolResult(errorText(err), true);
  }
}

async function handleMessage(line: string): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return sendError(null, -32700, "Parse error: invalid JSON.");
  }

  if (!isRecord(parsed)) return sendError(null, -32600, "Invalid Request: expected a JSON object.");

  const hasId = Object.hasOwn(parsed, "id") && parsed.id !== undefined;
  const id: JsonRpcId = hasId && isRpcId(parsed.id) ? parsed.id : null;
  if (hasId && !isRpcId(parsed.id)) {
    return sendError(null, -32600, "Invalid Request: 'id' must be a string, finite number, or null.");
  }
  if (parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string" || parsed.method.length === 0) {
    return sendError(id, -32600, "Invalid Request: expected jsonrpc='2.0' and string 'method'.");
  }
  if (!hasId) return;

  try {
    let result: JsonObject | undefined;
    const rawParams = parsed.params;
    const optParams = (): JsonObject => {
      if (rawParams === undefined) return {};
      if (!isRecord(rawParams)) throw new RpcError(-32602, "Field 'params' must be an object.");
      return rawParams;
    };
    switch (parsed.method) {
      case "initialize": {
        const protocolVersion = optString(optParams(), "protocolVersion") ?? DEFAULT_PROTOCOL_VERSION;
        result = { protocolVersion, capabilities: { tools: {} }, serverInfo: SERVER_INFO };
        break;
      }
      case "ping":
        optParams();
        result = {};
        break;
      case "tools/list":
        optParams();
        result = { tools: TOOLS };
        break;
      case "tools/call": {
        if (!isRecord(rawParams)) throw new RpcError(-32602, "Field 'params' must be an object.");
        const name = reqString(rawParams, "name");
        const rawArgs = rawParams.arguments;
        if (rawArgs !== undefined && !isRecord(rawArgs)) {
          throw new RpcError(-32602, "Field 'arguments' must be an object.");
        }
        result = await callTool(name, rawArgs ?? {});
        break;
      }
      default:
        throw new RpcError(-32601, `Method not found: '${parsed.method}'.`);
    }
    if (result !== undefined) send({ jsonrpc: "2.0", id, result });
  } catch (err) {
    if (err instanceof RpcError) return sendError(id, err.code, err.message);
    sendError(id, -32603, err instanceof Error ? err.message : String(err));
  }
}

const splitter = new JsonlLineSplitter();
const dispatch = (line: string): void => {
  void handleMessage(line);
};

process.stdin.on("data", (chunk: Buffer) => splitter.push(chunk, dispatch));
process.stdin.on("end", () => {
  splitter.flush(dispatch);
  shutdown.abort();
});
process.stdout.on("error", () => shutdown.abort());
