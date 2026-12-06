import { execFile } from "node:child_process";

export type GitReadAction = "status" | "diff" | "show" | "log" | "blame";

export interface GitReadInput {
  action: GitReadAction;
  ref?: string;
  path?: string;
  staged?: boolean;
  limit?: number;
  startLine?: number;
  endLine?: number;
}

export interface GitReadResult {
  output: string;
  truncated: boolean;
  totalLines: number;
  shownLines: number;
}

export interface GitReadOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxLines?: number;
  maxBytes?: number;
  maxBufferBytes?: number;
}

export const GIT_READ_TOOL_SCHEMA = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["status", "diff", "show", "log", "blame"],
      description: "Read-only git operation to perform in the current working directory",
    },
    ref: {
      type: "string",
      description:
        "Commit, branch, tag, or range. Must not start with '-'. For diff(staged=true) and blame, only a single revision (no '..') is accepted; for show, rejects ':path' syntax (binary output is rejected; text object IDs return text content).",
    },
    path: {
      type: "string",
      description: "Optional literal file or directory path passed after '--'. Required for blame.",
    },
    staged: {
      type: "boolean",
      description: "For action='diff', inspect staged changes (--cached).",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 200,
      description: "For action='log', maximum number of commits (default 20, max 200).",
    },
    startLine: {
      type: "integer",
      minimum: 1,
      description: "For action='blame', 1-based start line (must be provided together with endLine).",
    },
    endLine: {
      type: "integer",
      minimum: 1,
      description: "For action='blame', 1-based end line (must be provided together with startLine, >= startLine).",
    },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

const GIT_READONLY_PREFIX = [
  "--no-pager",
  "--no-optional-locks",
  "--no-lazy-fetch",
  "--literal-pathspecs",
  "-c",
  "core.fsmonitor=false",
] as const;

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_LINES = 2000;
const DEFAULT_MAX_BYTES = 50 * 1024;
const DEFAULT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 2048;

function assertUnusedParams(input: GitReadInput, action: GitReadAction, forbidden: Array<keyof GitReadInput>): void {
  for (const key of forbidden) {
    if (input[key] !== undefined) {
      throw new Error(`git_read action '${action}' does not accept parameter '${key}'.`);
    }
  }
}

function validateRef(ref: unknown): string | undefined {
  if (ref === undefined) return undefined;
  if (typeof ref !== "string") {
    throw new Error("git_read parameter 'ref' must be a string.");
  }
  const trimmed = ref.trim();
  if (trimmed.length === 0) {
    throw new Error("git_read parameter 'ref' must be non-empty.");
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`git_read parameter 'ref' must not start with '-': ${trimmed}`);
  }
  if (/[\s\0]/.test(trimmed)) {
    throw new Error("git_read parameter 'ref' must not contain whitespace or NUL characters.");
  }
  return trimmed;
}

function validatePath(filePath: unknown): string | undefined {
  if (filePath === undefined) return undefined;
  if (typeof filePath !== "string") {
    throw new Error("git_read parameter 'path' must be a string.");
  }
  if (filePath.length === 0) {
    throw new Error("git_read parameter 'path' must be non-empty.");
  }
  if (filePath.includes("\0")) {
    throw new Error("git_read parameter 'path' must not contain NUL characters.");
  }
  return filePath;
}

export function buildGitReadArgs(input: GitReadInput): string[] {
  if (!input || typeof input !== "object") {
    throw new Error("git_read input must be an object.");
  }

  const action = input.action;
  const ref = validateRef(input.ref);
  const filePath = validatePath(input.path);

  switch (action) {
    case "status": {
      assertUnusedParams(input, action, ["ref", "staged", "limit", "startLine", "endLine"]);
      return [
        ...GIT_READONLY_PREFIX,
        "status",
        "--short",
        "--branch",
        ...(filePath !== undefined ? ["--", filePath] : []),
      ];
    }

    case "diff": {
      assertUnusedParams(input, action, ["limit", "startLine", "endLine"]);
      if (input.staged !== undefined && typeof input.staged !== "boolean") {
        throw new Error("git_read parameter 'staged' must be a boolean.");
      }
      const staged = input.staged === true;
      if (staged && ref !== undefined && ref.includes("..")) {
        throw new Error("git_read action 'diff' with staged=true accepts only a single base revision (no '..' range).");
      }
      return [
        ...GIT_READONLY_PREFIX,
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        ...(staged ? ["--cached"] : []),
        ...(ref !== undefined ? [ref] : []),
        ...(ref !== undefined || filePath !== undefined ? ["--"] : []),
        ...(filePath !== undefined ? [filePath] : []),
      ];
    }

    case "show": {
      assertUnusedParams(input, action, ["staged", "limit", "startLine", "endLine"]);
      const targetRef = ref ?? "HEAD";
      if (targetRef.includes(":")) {
        throw new Error("git_read action 'show' does not accept blob syntax containing ':'.");
      }
      return [
        ...GIT_READONLY_PREFIX,
        "show",
        "--no-ext-diff",
        "--no-textconv",
        "--stat",
        "--patch",
        targetRef,
        "--",
        ...(filePath !== undefined ? [filePath] : []),
      ];
    }

    case "log": {
      assertUnusedParams(input, action, ["staged", "startLine", "endLine"]);
      const limit = input.limit ?? 20;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new Error("git_read action 'log' parameter 'limit' must be an integer between 1 and 200.");
      }
      return [
        ...GIT_READONLY_PREFIX,
        "log",
        "-n",
        String(limit),
        "--oneline",
        "--decorate",
        ...(ref !== undefined ? [ref] : []),
        ...(ref !== undefined || filePath !== undefined ? ["--"] : []),
        ...(filePath !== undefined ? [filePath] : []),
      ];
    }

    case "blame": {
      assertUnusedParams(input, action, ["staged", "limit"]);
      if (filePath === undefined) {
        throw new Error("git_read action 'blame' requires parameter 'path'.");
      }
      if (ref !== undefined && ref.includes("..")) {
        throw new Error("git_read action 'blame' accepts only a single revision (no '..' range).");
      }
      const hasStart = input.startLine !== undefined;
      const hasEnd = input.endLine !== undefined;
      if (hasStart !== hasEnd) {
        throw new Error("git_read action 'blame' requires 'startLine' and 'endLine' to be provided together.");
      }
      let rangeArgs: string[] = [];
      if (hasStart && hasEnd) {
        if (
          typeof input.startLine !== "number" ||
          !Number.isInteger(input.startLine) ||
          input.startLine < 1 ||
          typeof input.endLine !== "number" ||
          !Number.isInteger(input.endLine) ||
          input.endLine < 1
        ) {
          throw new Error("git_read action 'blame' requires 'startLine' and 'endLine' to be positive integers.");
        }
        if (input.startLine > input.endLine) {
          throw new Error("git_read action 'blame' requires 'startLine' <= 'endLine'.");
        }
        rangeArgs = ["-L", `${input.startLine},${input.endLine}`];
      }
      return [
        ...GIT_READONLY_PREFIX,
        "blame",
        "--no-textconv",
        "-n",
        ...rangeArgs,
        ...(ref !== undefined ? [ref] : []),
        "--",
        filePath,
      ];
    }

    default:
      throw new Error(`Unsupported git_read action '${String(action)}'.`);
  }
}

function truncateUtf8LineToMaxBytes(line: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
  let bytes = 0;
  let out = "";
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

function formatGitOutput(text: string, maxLines: number, maxBytes: number): GitReadResult {
  if (text.length === 0) {
    return { output: "", truncated: false, totalLines: 0, shownLines: 0 };
  }

  const hasTrailingNewline = text.endsWith("\n");
  const lines = hasTrailingNewline ? text.slice(0, -1).split("\n") : text.split("\n");
  const totalLines = lines.length;

  const kept: string[] = [];
  let usedBytes = 0;
  let truncated = false;

  for (let i = 0; i < lines.length; i += 1) {
    if (kept.length >= maxLines) {
      truncated = true;
      break;
    }
    const line = lines[i]!;
    const separatorBytes = kept.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (usedBytes + separatorBytes + lineBytes > maxBytes) {
      if (kept.length === 0) {
        kept.push(truncateUtf8LineToMaxBytes(line, maxBytes));
      }
      truncated = true;
      break;
    }
    kept.push(line);
    usedBytes += separatorBytes + lineBytes;
  }

  if (!truncated) {
    return {
      output: text,
      truncated: false,
      totalLines,
      shownLines: totalLines,
    };
  }

  const shownLines = kept.length;
  const notice = `[Truncated: showing first ${shownLines} of ${totalLines} lines. Narrow with path, ref, limit, or startLine/endLine.]`;
  const body = kept.join("\n");
  return {
    output: body.length > 0 ? `${body}\n${notice}` : notice,
    truncated: true,
    totalLines,
    shownLines,
  };
}

function formatStderr(stderr: unknown): string {
  if (!stderr) return "";
  const text = (Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr)).trim();
  if (text.length === 0) return "";
  return truncateUtf8LineToMaxBytes(text, MAX_STDERR_BYTES).trim();
}

export function runGitRead(
  input: GitReadInput,
  cwd: string,
  options?: GitReadOptions,
): Promise<GitReadResult> {
  const args = buildGitReadArgs(input);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxLines = options?.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxBufferBytes = options?.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;

  return new Promise<GitReadResult>((resolve, reject) => {
    if (options?.signal?.aborted) {
      reject(new Error("git_read aborted"));
      return;
    }

    execFile(
      "git",
      args,
      {
        cwd,
        encoding: "buffer",
        maxBuffer: maxBufferBytes,
        timeout: timeoutMs,
        signal: options?.signal,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_PAGER: "cat",
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          const execErr = err as NodeJS.ErrnoException & {
            code?: string | number;
            killed?: boolean;
            signal?: NodeJS.Signals | null;
            stderr?: Buffer | string;
          };

          if (execErr.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            reject(
              new Error(
                "git_read output exceeded 4 MiB hard limit; narrow the query with path, ref, limit, or line range.",
              ),
            );
            return;
          }

          if (execErr.name === "AbortError" || options?.signal?.aborted) {
            reject(new Error("git_read aborted"));
            return;
          }

          if (execErr.killed && execErr.signal === "SIGTERM") {
            reject(new Error(`git_read timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s.`));
            return;
          }

          const stderrText = formatStderr(stderr ?? execErr.stderr);
          const codeLabel =
            typeof execErr.code === "number" || typeof execErr.code === "string"
              ? `exit=${execErr.code}`
              : execErr.signal
                ? `signal=${execErr.signal}`
                : "failed";
          const detail = stderrText.length > 0 ? `: ${stderrText}` : execErr.message ? `: ${execErr.message}` : "";
          reject(new Error(`git_read (${input.action}) failed (${codeLabel})${detail}`));
          return;
        }

        const outBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "", "utf8");
        if (outBuf.includes(0)) {
          reject(
            new Error("git_read output contains binary data (NUL byte); narrow the query to text files."),
          );
          return;
        }

        resolve(formatGitOutput(outBuf.toString("utf8"), maxLines, maxBytes));
      },
    );
  });
}
