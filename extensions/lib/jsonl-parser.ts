import { StringDecoder } from "node:string_decoder";

export interface SubagentUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}

export interface ParsedSubagentStream {
  finalText: string;
  stopReason?: string;
  errorMessage?: string;
  turns: number;
  toolCallCount: number;
  toolErrorCount: number;
  usage: SubagentUsage;
  settled: boolean;
  aborted: boolean;
  parseErrors: number;
}

export class JsonlLineSplitter {
  private decoder = new StringDecoder("utf8");
  private buffer = "";

  push(chunk: Buffer | string, onLine: (line: string) => void): void {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    this.drainCompleteLines(onLine);
  }

  flush(onLine: (line: string) => void): void {
    this.buffer += this.decoder.end();
    this.drainCompleteLines(onLine);
    if (this.buffer.length > 0) {
      const trailing = this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer;
      this.buffer = "";
      if (trailing.length > 0) {
        onLine(trailing);
      }
    }
  }

  private drainCompleteLines(onLine: (line: string) => void): void {
    let idx = this.buffer.indexOf("\n");
    while (idx !== -1) {
      let line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }
      if (line.length > 0) {
        onLine(line);
      }
      idx = this.buffer.indexOf("\n");
    }
  }
}

function extractAssistantText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  let out = "";
  for (const part of content) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
    ) {
      out += (part as { text: string }).text;
    }
  }
  return out;
}

function toFiniteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function extractCost(usage: Record<string, unknown>): number {
  const cost = usage.cost;
  if (typeof cost === "number" && Number.isFinite(cost)) {
    return cost;
  }
  if (cost && typeof cost === "object") {
    return toFiniteNumber((cost as Record<string, unknown>).total);
  }
  return 0;
}

export function createSubagentStreamCollector(): {
  consumeLine(line: string): void;
  getResult(): ParsedSubagentStream;
} {
  const state: ParsedSubagentStream = {
    finalText: "",
    stopReason: undefined,
    errorMessage: undefined,
    turns: 0,
    toolCallCount: 0,
    toolErrorCount: 0,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: 0,
    },
    settled: false,
    aborted: false,
    parseErrors: 0,
  };

  return {
    consumeLine(line: string): void {
      if (line.trim().length === 0) {
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        state.parseErrors += 1;
        return;
      }

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        state.parseErrors += 1;
        return;
      }

      const event = parsed as Record<string, unknown>;
      const type = event.type;

      if (type === "message_end") {
        const message = event.message as Record<string, unknown> | undefined;
        if (message && typeof message === "object" && message.role === "assistant") {
          state.turns += 1;
          // Unconditionally overwrite from the latest assistant message_end so stale pre-tool text is never reused.
          state.finalText = extractAssistantText(message.content);
          state.stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
          state.errorMessage = typeof message.errorMessage === "string" ? message.errorMessage : undefined;

          const usage = message.usage as Record<string, unknown> | undefined;
          if (usage && typeof usage === "object") {
            state.usage.input += toFiniteNumber(usage.input);
            state.usage.output += toFiniteNumber(usage.output);
            state.usage.cacheRead += toFiniteNumber(usage.cacheRead);
            state.usage.cacheWrite += toFiniteNumber(usage.cacheWrite);
            state.usage.totalTokens += toFiniteNumber(usage.totalTokens);
            state.usage.cost += extractCost(usage);
          }
        }
        return;
      }

      if (type === "tool_execution_start") {
        state.toolCallCount += 1;
        return;
      }

      if (type === "tool_execution_end") {
        if (event.isError === true) {
          state.toolErrorCount += 1;
        }
        return;
      }

      if (type === "agent_settled") {
        state.settled = true;
        state.aborted = Boolean(event.aborted);
      }
    },

    getResult(): ParsedSubagentStream {
      return {
        ...state,
        usage: { ...state.usage },
      };
    },
  };
}

export function validateReviewerVerdict(text: string): boolean {
  const firstNonEmpty = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return firstNonEmpty === "Verdict: NEEDS_FIX" || firstNonEmpty === "NO_BLOCKING_ISSUES";
}
