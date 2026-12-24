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
  BridgeResponse,
  BridgeStartResult,
  BridgeWaitResult,
} from "../extensions/modules/remote-bridge.ts";

export { getDefaultBridgeSocketDir };

export const DEFAULT_PROBE_TIMEOUT_MS = 500;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const WAIT_SOCKET_GRACE_MS = 10_000;

export type BridgeRequestBody =
  | Omit<Extract<BridgeRequest, { type: "info" }>, "id">
  | Omit<Extract<BridgeRequest, { type: "start" }>, "id">
  | Omit<Extract<BridgeRequest, { type: "wait" }>, "id">
  | Omit<Extract<BridgeRequest, { type: "cancel" }>, "id">;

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

async function normalizeDirPath(dir: string): Promise<string> {
  const resolved = path.resolve(dir);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

async function filterBridgesByCwd(
  bridges: readonly DiscoveredBridge[],
  cwd: string,
): Promise<DiscoveredBridge[]> {
  const expected = await normalizeDirPath(cwd);
  const matched: DiscoveredBridge[] = [];
  for (const bridge of bridges) {
    if ((await normalizeDirPath(bridge.cwd)) === expected) matched.push(bridge);
  }
  return matched;
}

function formatCandidate(bridge: DiscoveredBridge): string {
  const namePart = bridge.name ? ` name=${bridge.name}` : "";
  return `- id=${bridge.bridgeId}${namePart} cwd=${bridge.cwd} inTmux=${String(bridge.inTmux)} busy=${String(bridge.busy)}`;
}

function isBridgeResponse(value: unknown): value is BridgeResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.ok === "boolean" && (typeof obj.id === "string" || obj.id === null);
}

export async function sendBridgeRequest<T>(
  socketPath: string,
  request: BridgeRequestBody,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<T> {
  const id = `r-${randomBytes(6).toString("hex")}`;
  const timeoutMs = options?.timeoutMs;
  const signal = options?.signal;
  if (signal?.aborted) throw new BridgeClientError("ABORTED", "Bridge request aborted.");

  return new Promise<T>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const splitter = new JsonlLineSplitter();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
      socket.removeAllListeners();
      // Keep a no-op error listener so late EPIPE/ECONNRESET emitted during destroy() never crashes the process.
      socket.on("error", () => {});
      if (!socket.destroyed) socket.destroy();
    };

    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };

    const onAbort = (): void =>
      settle(() => reject(new BridgeClientError("ABORTED", "Bridge request aborted.")));

    signal?.addEventListener("abort", onAbort, { once: true });

    if (typeof timeoutMs === "number" && timeoutMs > 0) {
      timer = setTimeout(
        () =>
          settle(() =>
            reject(
              new BridgeClientError(
                "TIMEOUT",
                `Timed out waiting for response from bridge socket ${socketPath} after ${timeoutMs}ms.`,
              ),
            ),
          ),
        timeoutMs,
      );
      timer.unref?.();
    }

    const handleLine = (line: string): void => {
      if (settled) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        settle(() => reject(new BridgeClientError("PROTOCOL_ERROR", "Received invalid JSON from bridge.")));
        return;
      }
      if (!isBridgeResponse(parsed)) {
        settle(() => reject(new BridgeClientError("PROTOCOL_ERROR", "Received malformed response frame from bridge.")));
        return;
      }
      if (parsed.id !== id && parsed.id !== null) return;
      if (parsed.ok) {
        settle(() => resolve(parsed.data as T));
      } else {
        const code = typeof parsed.error?.code === "string" ? parsed.error.code : "BRIDGE_ERROR";
        const message =
          typeof parsed.error?.message === "string" ? parsed.error.message : "Bridge returned an error.";
        settle(() => reject(new BridgeClientError(code, message)));
      }
    };

    socket.once("connect", () => {
      if (!settled) socket.write(`${JSON.stringify({ ...request, id })}\n`);
    });
    socket.on("data", (chunk: Buffer) => splitter.push(chunk, handleLine));
    socket.once("end", () => {
      splitter.flush(handleLine);
      settle(() =>
        reject(new BridgeClientError("CONNECTION_CLOSED", "Bridge closed connection before replying.")),
      );
    });
    socket.once("error", (err: NodeJS.ErrnoException) =>
      settle(() => reject(new BridgeClientError(err.code ?? "SOCKET_ERROR", err.message))),
    );
    socket.once("close", () =>
      settle(() =>
        reject(new BridgeClientError("CONNECTION_CLOSED", "Bridge connection closed unexpectedly.")),
      ),
    );
  });
}

async function probeSocket(socketPath: string, probeTimeoutMs: number): Promise<DiscoveredBridge | null> {
  try {
    const info = await sendBridgeRequest<BridgeInfo>(socketPath, { type: "info" }, { timeoutMs: probeTimeoutMs });
    if (!info || typeof info !== "object" || typeof info.bridgeId !== "string" || !info.bridgeId || typeof info.cwd !== "string") {
      return null;
    }
    return { ...info, socketPath };
  } catch {
    return null;
  }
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
    throw err;
  }

  const sockFiles = entries.filter((name) => name.endsWith(".sock")).map((name) => path.join(socketDir, name));
  if (sockFiles.length === 0) return [];

  const probed = await Promise.all(sockFiles.map((sockPath) => probeSocket(sockPath, probeTimeoutMs)));
  const online = probed
    .filter((entry): entry is DiscoveredBridge => entry !== null)
    .sort((a, b) => a.bridgeId.localeCompare(b.bridgeId));

  return options?.cwd ? filterBridgesByCwd(online, options.cwd) : online;
}

export async function resolveBridgeTarget(options?: BridgeTargetOptions): Promise<DiscoveredBridge> {
  const bridges = await listBridges({
    socketDir: options?.socketDir,
    probeTimeoutMs: options?.probeTimeoutMs,
  });

  const trimmedTarget = options?.target?.trim();
  if (trimmedTarget) {
    const exactIdMatches = bridges.filter((b) => b.bridgeId === trimmedTarget);
    const matches =
      exactIdMatches.length === 1
        ? exactIdMatches
        : bridges.filter((b) => b.bridgeId === trimmedTarget || b.name === trimmedTarget);

    if (matches.length === 1) return matches[0]!;
    if (matches.length === 0) {
      const onlineSummary =
        bridges.length > 0
          ? ` Online bridges:\n${bridges.map(formatCandidate).join("\n")}`
          : " No active Pi bridges found. Run /bridge on in your Pi TUI.";
      throw new BridgeClientError(
        "BRIDGE_NOT_FOUND",
        `No active Pi bridge matching target '${trimmedTarget}'.${onlineSummary}`,
        bridges,
      );
    }
    throw new BridgeClientError(
      "AMBIGUOUS_TARGET",
      `Multiple active Pi bridges match target '${trimmedTarget}'. Specify a unique bridgeId:\n${matches.map(formatCandidate).join("\n")}`,
      matches,
    );
  }

  const requestedCwd = options?.cwd ?? process.cwd();
  const matches = await filterBridgesByCwd(bridges, requestedCwd);
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) {
    throw new BridgeClientError(
      "BRIDGE_NOT_FOUND",
      `No active Pi bridge found for ${requestedCwd}. Run /bridge on in your Pi TUI.`,
      bridges,
    );
  }
  throw new BridgeClientError(
    "AMBIGUOUS_TARGET",
    `Multiple active Pi bridges found for ${requestedCwd}. Specify 'target' explicitly:\n${matches.map(formatCandidate).join("\n")}`,
    matches,
  );
}

export async function startBridgeTask(params: {
  task: string;
  target?: string;
  cwd?: string;
  socketDir?: string;
  probeTimeoutMs?: number;
  requestTimeoutMs?: number;
}): Promise<BridgeStartResult> {
  const bridge = await resolveBridgeTarget(params);
  return sendBridgeRequest<BridgeStartResult>(
    bridge.socketPath,
    { type: "start", task: params.task },
    { timeoutMs: params.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS },
  );
}

export async function waitBridgeTask(params: {
  taskId: string;
  target?: string;
  cwd?: string;
  timeoutMs?: number;
  socketDir?: string;
  probeTimeoutMs?: number;
  signal?: AbortSignal;
}): Promise<BridgeWaitResult> {
  const bridge = await resolveBridgeTarget(params);
  const socketTimeoutMs =
    typeof params.timeoutMs === "number" && params.timeoutMs > 0
      ? params.timeoutMs + WAIT_SOCKET_GRACE_MS
      : undefined;
  return sendBridgeRequest<BridgeWaitResult>(
    bridge.socketPath,
    {
      type: "wait",
      taskId: params.taskId,
      ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    },
    { timeoutMs: socketTimeoutMs, signal: params.signal },
  );
}

export async function cancelBridgeTask(params?: {
  taskId?: string;
  target?: string;
  cwd?: string;
  socketDir?: string;
  probeTimeoutMs?: number;
  requestTimeoutMs?: number;
}): Promise<BridgeCancelResult> {
  const bridge = await resolveBridgeTarget(params);
  return sendBridgeRequest<BridgeCancelResult>(
    bridge.socketPath,
    { type: "cancel", ...(params?.taskId !== undefined ? { taskId: params.taskId } : {}) },
    { timeoutMs: params?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS },
  );
}
