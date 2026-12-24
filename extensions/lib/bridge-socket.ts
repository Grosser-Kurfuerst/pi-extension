import { randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import { chmod, mkdir, unlink } from "node:fs/promises";
import net, { type Server, type Socket } from "node:net";
import path from "node:path";
import { JsonlLineSplitter } from "./jsonl-parser.ts";
import { getDefaultBridgeSocketDir } from "./pi-config.ts";

export const MAX_BRIDGE_REQUEST_BYTES = 2 * 1024 * 1024;

export interface BridgeErrorPayload {
  code: string;
  message: string;
}

export type BridgeResponse<T = unknown> =
  | { id: string | null; ok: true; data: T }
  | { id: string | null; ok: false; error: BridgeErrorPayload };

export interface BridgeSocketInfo {
  bridgeId: string;
  socketPath: string;
  name?: string;
}

function writeFrame(socket: Socket, payload: BridgeResponse): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // Ignore write failures on disconnecting clients.
  }
}

export const replyOk = <T>(socket: Socket, id: string, data: T): void =>
  writeFrame(socket, { id, ok: true, data });

export const replyError = (socket: Socket, id: string | null, code: string, message: string): void =>
  writeFrame(socket, { id, ok: false, error: { code, message } });

/** Manages local Unix Domain Socket listening, 0o700/0o600 permissions, 2 MiB framing, and clean unlink. */
export function createBridgeSocketServer(params: {
  socketDir?: string;
  isShuttingDown: () => boolean;
  onRequest: (socket: Socket, reqId: string, type: unknown, raw: Record<string, unknown>) => Promise<void> | void;
  onStopping: (reason: string) => void;
}) {
  let server: Server | null = null;
  let info: BridgeSocketInfo | null = null;
  let generation = 0;
  const sockets = new Set<Socket>();

  const unlinkOnExit = (): void => {
    if (!info) return;
    try {
      unlinkSync(info.socketPath);
    } catch {
      // Ignore cleanup errors during process exit.
    }
  };

  const dispatchLine = async (socket: Socket, line: string): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return replyError(socket, null, "INVALID_REQUEST", "Request line is not valid JSON.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return replyError(socket, null, "INVALID_REQUEST", "Request must be a JSON object.");
    }
    const obj = parsed as Record<string, unknown>;
    const reqId = typeof obj.id === "string" && obj.id.length > 0 ? obj.id : null;
    if (!reqId) return replyError(socket, null, "INVALID_REQUEST", "Request 'id' must be a non-empty string.");
    try {
      await params.onRequest(socket, reqId, obj.type, obj);
    } catch (err) {
      replyError(socket, reqId, "INTERNAL_ERROR", err instanceof Error ? err.message : String(err));
    }
  };

  const onConnection = (socket: Socket): void => {
    sockets.add(socket);
    const splitter = new JsonlLineSplitter();
    let lineBytes = 0;
    let rejected = false;

    const rejectOversize = (): void => {
      rejected = true;
      replyError(socket, null, "REQUEST_TOO_LARGE", "Request exceeds 2 MiB limit.");
      socket.end();
    };

    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.on("data", (chunk: Buffer) => {
      if (rejected) return;
      // Enforce 2 MiB incrementally so unbounded data without '\n' cannot buffer in memory.
      let start = 0;
      for (let nl = chunk.indexOf(0x0a, start); nl !== -1; nl = chunk.indexOf(0x0a, start)) {
        if (lineBytes + (nl - start) > MAX_BRIDGE_REQUEST_BYTES) return rejectOversize();
        lineBytes = 0;
        start = nl + 1;
      }
      lineBytes += chunk.length - start;
      if (lineBytes > MAX_BRIDGE_REQUEST_BYTES) return rejectOversize();
      splitter.push(chunk, (line) => !rejected && void dispatchLine(socket, line));
    });
    socket.on("end", () => !rejected && splitter.flush((line) => !rejected && void dispatchLine(socket, line)));
  };

  const start = async (name?: string): Promise<BridgeSocketInfo> => {
    const gen = ++generation;
    const dir = params.socketDir ?? getDefaultBridgeSocketDir();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    if (gen !== generation || params.isShuttingDown()) throw new Error("Bridge startup cancelled.");

    const bridgeId = `b-${randomBytes(4).toString("hex")}`;
    const socketPath = path.join(dir, `${bridgeId}.sock`);
    const nextServer = net.createServer(onConnection);
    await new Promise<void>((resolve, reject) => {
      nextServer.once("error", reject);
      nextServer.once("listening", () => {
        nextServer.off("error", reject);
        resolve();
      });
      nextServer.listen(socketPath);
    });

    try {
      await chmod(socketPath, 0o600);
      if (gen !== generation || params.isShuttingDown()) throw new Error("Bridge startup cancelled.");
    } catch (err) {
      await new Promise<void>((resolve) => nextServer.close(() => resolve()));
      await unlink(socketPath).catch(() => {});
      throw err;
    }

    server = nextServer;
    info = { bridgeId, socketPath, ...(name ? { name } : {}) };
    process.off("exit", unlinkOnExit);
    process.on("exit", unlinkOnExit);
    return info;
  };

  const stop = async (reason = "Bridge closed."): Promise<void> => {
    generation += 1;
    const prevServer = server;
    const prevPath = info?.socketPath;
    server = null;
    info = null;
    process.off("exit", unlinkOnExit);

    params.onStopping(reason);
    for (const sock of [...sockets]) sock.end();
    if (prevServer) {
      await new Promise<void>((resolve) => {
        const force = setTimeout(() => {
          for (const sock of sockets) sock.destroy();
          resolve();
        }, 500);
        force.unref?.();
        prevServer.close(() => {
          clearTimeout(force);
          resolve();
        });
      });
    }
    if (prevPath) await unlink(prevPath).catch(() => {});
  };

  return { start, stop, getInfo: () => info };
}
