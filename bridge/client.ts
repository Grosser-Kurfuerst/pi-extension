import { randomBytes } from "node:crypto";
import { readdir, realpath } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { JsonlLineSplitter } from "../extensions/lib/jsonl-parser.ts";
import { getDefaultBridgeSocketDir } from "../extensions/lib/pi-config.ts";
import type {
  BridgeCancelResult,
  BridgeInfo,
  BridgeRequest,
  BridgeStartResult,
  BridgeWaitResult,
} from "../extensions/modules/remote-bridge.ts";

export { getDefaultBridgeSocketDir };

export const DEFAULT_PROBE_TIMEOUT_MS = 500;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const WAIT_SOCKET_GRACE_MS = 10_000;

export type BridgeRequestBody =
  BridgeRequest extends infer R ? (R extends BridgeRequest ? Omit<R, "id"> : never) : never;

export interface DiscoveredBridge extends BridgeInfo {
  socketPath: string;
}

export interface BridgeDiscoveryOptions {
  cwd?: string;
  socketDir?: string;
  probeTimeoutMs?: number;
}

export interface BridgeTargetOptions extends BridgeDiscoveryOptions {
  target?: string;
}

export class BridgeClientError extends Error {
  readonly code: string;
  readonly candidates?: DiscoveredBridge[];
  constructor(code: string, message: string, candidates?: DiscoveredBridge[]) {
    super(message);
    this.name = "BridgeClientError";
    this.code = code;
    this.candidates = candidates;
  }
}

const normalizeDir = (dir: string): Promise<string> => {
  const resolved = path.resolve(dir);
  return realpath(resolved).catch(() => resolved);
};

async function filterByCwd(bridges: readonly DiscoveredBridge[], cwd: string): Promise<DiscoveredBridge[]> {
  const expected = await normalizeDir(cwd);
  const dirs = await Promise.all(bridges.map((b) => normalizeDir(b.cwd)));
  return bridges.filter((_, i) => dirs[i] === expected);
}

const formatCandidate = (b: DiscoveredBridge): string =>
  `- id=${b.bridgeId}${b.name ? ` name=${b.name}` : ""} cwd=${b.cwd} inTmux=${String(b.inTmux)} busy=${String(b.busy)}`;

function pickSingle(
  matches: DiscoveredBridge[],
  all: DiscoveredBridge[],
  notFoundMsg: string,
  ambiguousMsg: string,
): DiscoveredBridge {
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) throw new BridgeClientError("BRIDGE_NOT_FOUND", notFoundMsg, all);
  const lines = matches.map(formatCandidate).join("\n");
  throw new BridgeClientError("AMBIGUOUS_TARGET", `${ambiguousMsg}\n${lines}`, matches);
}

export async function sendBridgeRequest<T>(
  socketPath: string,
  request: BridgeRequestBody,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<T> {
  const id = `r-${randomBytes(6).toString("hex")}`;
  const { timeoutMs, signal } = options ?? {};
  if (signal?.aborted) throw new BridgeClientError("ABORTED", "Bridge request aborted.");

  return new Promise<T>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const splitter = new JsonlLineSplitter();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.removeAllListeners();
      socket.on("error", () => {});
      if (!socket.destroyed) socket.destroy();
      cb();
    };
    const fail = (code: string, message: string): void => finish(() => reject(new BridgeClientError(code, message)));
    const onAbort = (): void => fail("ABORTED", "Bridge request aborted.");

    signal?.addEventListener("abort", onAbort, { once: true });
    if (typeof timeoutMs === "number" && timeoutMs > 0) {
      timer = setTimeout(
        () => fail("TIMEOUT", `Timed out waiting for response from bridge socket ${socketPath} after ${timeoutMs}ms.`),
        timeoutMs,
      );
      timer.unref?.();
    }

    const onLine = (line: string): void => {
      if (settled) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return fail("PROTOCOL_ERROR", "Received invalid JSON from bridge.");
      }
      const f =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as { id?: unknown; ok?: unknown; data?: unknown; error?: { code?: unknown; message?: unknown } })
          : null;
      if (!f || typeof f.ok !== "boolean" || (typeof f.id !== "string" && f.id !== null)) {
        return fail("PROTOCOL_ERROR", "Received malformed response frame from bridge.");
      }
      if (f.id !== id && (f.id !== null || f.ok)) return;
      if (f.ok) return finish(() => resolve(f.data as T));
      fail(
        typeof f.error?.code === "string" ? f.error.code : "BRIDGE_ERROR",
        typeof f.error?.message === "string" ? f.error.message : "Bridge returned an error.",
      );
    };

    socket.once("connect", () => !settled && socket.write(`${JSON.stringify({ ...request, id })}\n`));
    socket.on("data", (chunk: Buffer) => splitter.push(chunk, onLine));
    socket.once("end", () => {
      splitter.flush(onLine);
      fail("CONNECTION_CLOSED", "Bridge closed connection before replying.");
    });
    socket.once("error", (err: NodeJS.ErrnoException) => fail(err.code ?? "SOCKET_ERROR", err.message));
    socket.once("close", () => fail("CONNECTION_CLOSED", "Bridge connection closed unexpectedly."));
  });
}

const isPermissionCode = (code: unknown): code is "EPERM" | "EACCES" => code === "EPERM" || code === "EACCES";

function permissionDeniedError(errCode: "EPERM" | "EACCES", targetPath: string): BridgeClientError {
  return new BridgeClientError(
    "BRIDGE_PERMISSION_DENIED",
    `Permission denied (${errCode}) accessing Pi bridge socket path ${targetPath}. ` +
      "Check socket/directory permissions or terminal sandbox restrictions; " +
      "if MCP can reach the bridge, continue waiting via MCP with the original taskId and bridgeId.",
  );
}

export async function listBridges(options?: BridgeDiscoveryOptions): Promise<DiscoveredBridge[]> {
  const socketDir = options?.socketDir ?? getDefaultBridgeSocketDir();
  const probeTimeoutMs = options?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  let entries: string[];
  try {
    entries = await readdir(socketDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    if (isPermissionCode(code)) throw permissionDeniedError(code, socketDir);
    throw err;
  }

  const sockPaths = entries.filter((f) => f.endsWith(".sock")).map((f) => path.join(socketDir, f));
  if (sockPaths.length === 0) return [];
  let permissionError: "EPERM" | "EACCES" | undefined;
  const probed = await Promise.all(
    sockPaths.map(async (socketPath): Promise<DiscoveredBridge | null> => {
      try {
        const info = await sendBridgeRequest<BridgeInfo>(socketPath, { type: "info" }, { timeoutMs: probeTimeoutMs });
        return info && typeof info.bridgeId === "string" && info.bridgeId && typeof info.cwd === "string"
          ? { ...info, socketPath }
          : null;
      } catch (err) {
        if (err instanceof BridgeClientError && isPermissionCode(err.code)) {
          permissionError ??= err.code;
        }
        return null;
      }
    }),
  );
  const online = probed
    .filter((b): b is DiscoveredBridge => b !== null)
    .sort((a, b) => a.bridgeId.localeCompare(b.bridgeId));
  if (online.length === 0 && permissionError) {
    throw permissionDeniedError(permissionError, socketDir);
  }
  return options?.cwd ? filterByCwd(online, options.cwd) : online;
}

export async function resolveBridgeTarget(options?: BridgeTargetOptions): Promise<DiscoveredBridge> {
  const bridges = await listBridges({ socketDir: options?.socketDir, probeTimeoutMs: options?.probeTimeoutMs });
  const target = options?.target?.trim();
  if (target) {
    const byId = bridges.filter((b) => b.bridgeId === target);
    const matches = byId.length === 1 ? byId : bridges.filter((b) => b.bridgeId === target || b.name === target);
    const suffix =
      bridges.length > 0
        ? ` Online bridges:\n${bridges.map(formatCandidate).join("\n")}`
        : " No active Pi bridges found. Run /bridge on in your Pi TUI.";
    return pickSingle(
      matches,
      bridges,
      `No active Pi bridge matching target '${target}'.${suffix}`,
      `Multiple active Pi bridges match target '${target}'. Specify a unique bridgeId:`,
    );
  }
  const cwd = options?.cwd ?? process.cwd();
  return pickSingle(
    await filterByCwd(bridges, cwd),
    bridges,
    `No active Pi bridge found for ${cwd}. Run /bridge on in your Pi TUI.`,
    `Multiple active Pi bridges found for ${cwd}. Specify 'target' explicitly:`,
  );
}

async function sendToTarget<T>(
  options: BridgeTargetOptions | undefined,
  request: BridgeRequestBody,
  reqOpts?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<T> {
  const { socketPath } = await resolveBridgeTarget(options);
  return sendBridgeRequest(socketPath, request, reqOpts);
}

export const startBridgeTask = (
  params: BridgeTargetOptions & { task: string; requestTimeoutMs?: number },
): Promise<BridgeStartResult> =>
  sendToTarget(params, { type: "start", task: params.task }, {
    timeoutMs: params.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  });

export const waitBridgeTask = (
  params: BridgeTargetOptions & { taskId: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<BridgeWaitResult> => {
  const timeoutMs =
    typeof params.timeoutMs === "number" && params.timeoutMs > 0 ? params.timeoutMs + WAIT_SOCKET_GRACE_MS : undefined;
  const body: BridgeRequestBody = {
    type: "wait",
    taskId: params.taskId,
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
  };
  return sendToTarget(params, body, { timeoutMs, signal: params.signal });
};

export const cancelBridgeTask = (
  params?: BridgeTargetOptions & { taskId?: string; requestTimeoutMs?: number },
): Promise<BridgeCancelResult> =>
  sendToTarget(
    params,
    { type: "cancel", ...(params?.taskId !== undefined ? { taskId: params.taskId } : {}) },
    { timeoutMs: params?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS },
  );
