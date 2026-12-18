import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface CapturedChatRequest {
  index: number;
  rawBody: string;
  body: Record<string, unknown>;
  model: string;
  systemText: string;
  tools: unknown[];
  toolsJson: string;
  messages: Array<Record<string, unknown>>;
}

export interface MockToolCallSpec {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type MockTurnResponse =
  | { type: "text"; text: string }
  | { type: "tool_calls"; calls: MockToolCallSpec[]; text?: string }
  | { type: "http_error"; status: number; body: string };

export type MockHandler = (
  req: CapturedChatRequest,
) => MockTurnResponse | Promise<MockTurnResponse>;

export interface MockOpenAiServer {
  baseUrl: string;
  requests: CapturedChatRequest[];
  setHandler(handler: MockHandler): void;
  close(): Promise<void>;
}

export function extractMessageText(content: unknown, separator = ""): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
        return part.text;
      }
      return "";
    })
    .join(separator);
}

function extractSystemText(messages: Array<Record<string, unknown>>): string {
  return messages
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) => extractMessageText(m.content))
    .join("\n");
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeSseChunk(res: ServerResponse, payload: Record<string, unknown>): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function sendStreamingResponse(
  res: ServerResponse,
  model: string,
  turn: Exclude<MockTurnResponse, { type: "http_error" }>,
): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });

  const id = `chatcmpl-mock-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);

  if (turn.type === "text") {
    writeSseChunk(res, {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { role: "assistant", content: turn.text }, finish_reason: null }],
    });
    writeSseChunk(res, {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    });
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  writeSseChunk(res, {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          content: turn.text ?? null,
          tool_calls: turn.calls.map((call, index) => ({
            index,
            id: call.id,
            type: "function",
            function: {
              name: call.name,
              arguments: JSON.stringify(call.arguments),
            },
          })),
        },
        finish_reason: null,
      },
    ],
  });
  writeSseChunk(res, {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  });
  res.write("data: [DONE]\n\n");
  res.end();
}

export async function startMockOpenAiServer(initialHandler?: MockHandler): Promise<MockOpenAiServer> {
  const requests: CapturedChatRequest[] = [];
  let handler: MockHandler = initialHandler ?? (() => ({ type: "text", text: "ok" }));

  const server: Server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `Unexpected route: ${req.method} ${req.url}` }));
        return;
      }

      const rawBody = await readBody(req);
      const body = JSON.parse(rawBody) as Record<string, unknown>;
      const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
      const tools = Array.isArray(body.tools) ? body.tools : [];
      const model = typeof body.model === "string" ? body.model : "mock-model";

      const captured: CapturedChatRequest = {
        index: requests.length,
        rawBody,
        body,
        model,
        systemText: extractSystemText(messages),
        tools,
        toolsJson: JSON.stringify(tools),
        messages,
      };
      requests.push(captured);

      const response = await handler(captured);
      if (response.type === "http_error") {
        res.writeHead(response.status, { "content-type": "application/json" });
        res.end(response.body);
        return;
      }
      sendStreamingResponse(res, model, response);
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  return {
    baseUrl,
    requests,
    setHandler(next: MockHandler) {
      handler = next;
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.closeIdleConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
