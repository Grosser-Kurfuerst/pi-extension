import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  MAX_CONTENT_CHARS,
  MAX_SEARCH_OUTPUT_BYTES,
  MAX_SUMMARY_CHARS,
  runDeepSeekSearch,
  stripHtmlAndNoise,
  truncateUtf8Bytes,
} from "../extensions/lib/deepseek-search.ts";
import { MAX_EXA_HIGHLIGHT_CHARS, runExaSearch } from "../extensions/lib/exa-search.ts";
import { loadWebSearchEnv } from "../extensions/lib/web-search-config.ts";
import { resolveWebSearchProvider, runWebSearch } from "../extensions/lib/web-search-router.ts";
import { registerWebSearch, type WebSearchModuleOptions } from "../extensions/modules/web-search.ts";

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) {
    chunks.push(typeof c === "string" ? Buffer.from(c, "utf8") : c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function startMockSearchServer(
  handler: (req: IncomingMessage, body: string, res: ServerResponse) => void | Promise<void>,
) {
  const server = createServer(async (req, res) => {
    try {
      const body = await readBody(req);
      await handler(req, body, res);
    } catch (err) {
      res.writeHead(500);
      res.end(String(err));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${addr.port}/custom/tools/search`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeIdleConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function withAgentDir(
  contents: { auth?: string | unknown; settings?: string | unknown },
  fn: (agentDir: string) => Promise<void>,
): Promise<void> {
  const agentDir = await mkdtemp(path.join(os.tmpdir(), "pi-web-search-config-"));
  try {
    for (const [name, content] of [
      ["auth.json", contents.auth],
      ["settings.json", contents.settings],
    ] as const) {
      if (content === undefined) continue;
      const text = typeof content === "string" ? content : JSON.stringify(content, null, 2);
      await writeFile(path.join(agentDir, name), text, "utf8");
    }
    await fn(agentDir);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
}

describe("deepseek-search HTML stripping, UTF-8 byte cap, HTTP client, security, and cancellation", () => {
  it("strips <script>/<style> blocks and HTML tags cleanly and truncates UTF-8 safely by byte length", () => {
    const noisy =
      '<div>Hello <b>世界</b><script type="text/javascript">alert("evil")</script><style>.a{color:red}</style><p>Line &amp; 2</p></div>';
    const cleaned = stripHtmlAndNoise(noisy);
    assert.ok(!cleaned.includes("alert"), cleaned);
    assert.ok(!cleaned.includes("color:red"), cleaned);
    assert.ok(!cleaned.includes("<div>"), cleaned);
    assert.ok(cleaned.includes("Hello 世界"), cleaned);
    assert.ok(cleaned.includes("Line & 2"), cleaned);

    // Preserve technical comparison expressions while still stripping real HTML tags & doctypes
    assert.equal(
      stripHtmlAndNoise("Accept when x < 10 and y > 0"),
      "Accept when x < 10 and y > 0",
    );
    assert.equal(
      stripHtmlAndNoise("if (a<10 && b>0) and if (a<b && c>d)"),
      "if (a<10 && b>0) and if (a<b && c>d)",
    );
    assert.equal(
      stripHtmlAndNoise(
        '<!DOCTYPE html><p>Accept when <b>x < 10</b> and <code class="lang-ts" title="a > b">y > 0</code></p>',
      ),
      "Accept when x < 10 and y > 0",
    );

    // Multi-byte UTF-8 truncation must never exceed maxBytes or produce U+FFFD
    const chinese = "中".repeat(20); // 60 bytes
    const cut = truncateUtf8Bytes(chinese, 10);
    assert.equal(Buffer.byteLength(cut, "utf8"), 9);
    assert.equal(cut, "中中中");
    assert.ok(!cut.includes("\uFFFD"));
  });

  it("posts to DEEPSEEK_SEARCH_BASE_URL, prefers summary over snippet, truncates needContent, and enforces 16 KiB UTF-8 cap", async () => {
    let seenAuth = "";
    let seenPath = "";
    let seenBody: Record<string, unknown> = {};

    const mock = await startMockSearchServer((req, body, res) => {
      seenAuth = String(req.headers.authorization ?? "");
      seenPath = req.url ?? "";
      seenBody = JSON.parse(body) as Record<string, unknown>;

      const bigChineseContent =
        "<script>secretJs()</script><style>body{display:none}</style><article>" +
        "中文正文内容验证".repeat(400) +
        "</article>";

      const results = [
        {
          title: "<b>Result 1</b>",
          url: "https://example.com/1",
          summary: "Preferred long summary for item 1",
          snippet: "Short snippet 1",
          content: bigChineseContent,
        },
        {
          title: "Result 2",
          url: "https://example.com/2",
          summary: "",
          snippet: "Fallback snippet 2",
          content: "Second item content " + "文".repeat(2500),
        },
        // Add extra large items to guarantee formatted output exceeds 16 KiB UTF-8
        ...Array.from({ length: 6 }, (_, i) => ({
          title: `Result ${i + 3}`,
          url: `https://example.com/${i + 3}`,
          summary: "摘要".repeat(250),
          content: "正文".repeat(900),
        })),
      ];

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results }));
    });

    try {
      const res = await runDeepSeekSearch(
        { query: "Node 24 release", count: 8, needContent: true },
        {
          env: {
            DEEPSEEK_API_KEY: "sk-test-fake-key-123",
            DEEPSEEK_SEARCH_BASE_URL: mock.endpoint,
          },
        },
      );

      assert.equal(seenAuth, "Bearer sk-test-fake-key-123");
      assert.equal(seenPath, "/custom/tools/search");
      assert.deepEqual(seenBody, { query: "Node 24 release", count: 8, need_content: true });

      assert.equal(res.provider, "deepseek");
      assert.equal(res.resultFormat, "items");
      assert.equal(res.count, 8);
      assert.equal(res.needContentApplied, true);
      assert.equal(res.items.length, 8);
      assert.equal(res.items[0]!.title, "Result 1");
      assert.equal(res.items[0]!.summary, "Preferred long summary for item 1");
      assert.equal(res.items[1]!.summary, "Fallback snippet 2");

      // Script/style stripped and content capped at MAX_CONTENT_CHARS
      assert.ok(res.items[0]!.content && ![...res.items[0]!.content].includes("<"));
      assert.ok(!res.items[0]!.content!.includes("secretJs"));
      assert.ok(!res.items[0]!.content!.includes("display:none"));
      assert.ok([...res.items[0]!.content!].length <= MAX_CONTENT_CHARS);

      // Final formatted output strictly <= 16 KiB UTF-8 with no broken replacement chars
      assert.ok(
        Buffer.byteLength(res.formattedText, "utf8") <= MAX_SEARCH_OUTPUT_BYTES,
        `Expected <= ${MAX_SEARCH_OUTPUT_BYTES} bytes, got ${Buffer.byteLength(res.formattedText, "utf8")}`,
      );
      assert.ok(!res.formattedText.includes("\uFFFD"));
      assert.ok(res.formattedText.endsWith("[Truncated to 16 KiB]"));
    } finally {
      await mock.close();
    }
  });

  it("rejects missing key, invalid params, redacts non-2xx echoed keys/HTML, and classifies timeout vs AbortSignal", async () => {
    // 1) Missing API key & invalid params
    await assert.rejects(() => runDeepSeekSearch({ query: "hello" }, { env: {} }), /DEEPSEEK_API_KEY is not set/);
    await assert.rejects(
      () => runDeepSeekSearch({ query: "   " }, { env: { DEEPSEEK_API_KEY: "sk-x" } }),
      /between 1 and 128/,
    );
    await assert.rejects(
      () => runDeepSeekSearch({ query: "a".repeat(129) }, { env: { DEEPSEEK_API_KEY: "sk-x" } }),
      /between 1 and 128/,
    );
    await assert.rejects(
      () => runDeepSeekSearch({ query: "ok", count: 0 }, { env: { DEEPSEEK_API_KEY: "sk-x" } }),
      /between 1 and 10/,
    );
    await assert.rejects(
      () => runDeepSeekSearch({ query: "ok", count: 11 }, { env: { DEEPSEEK_API_KEY: "sk-x" } }),
      /between 1 and 10/,
    );

    // 2) Non-2xx echoing fake API key and HTML body must ONLY report status code and NEVER leak key or HTML
    const fakeKey = "sk-super-secret-do-not-leak-999";
    let mode: "401" | "500" | "slow-body" | "abort" = "401";
    const openResponses: ServerResponse[] = [];

    const mock = await startMockSearchServer((_req, _body, res) => {
      if (mode === "401") {
        res.writeHead(401, "Unauthorized", { "content-type": "text/html" });
        res.end(`<html><body>Invalid key: ${fakeKey}</body></html>`);
        return;
      }
      if (mode === "500") {
        res.writeHead(500, "Internal Server Error", { "content-type": "text/html" });
        res.end(`<html><body>Trace leaked ${fakeKey}</body></html>`);
        return;
      }
      // Send 200 headers immediately, then stall body to test full-chain timeout & AbortSignal during body read!
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"results":[');
      openResponses.push(res);
    });

    try {
      for (const m of ["401", "500"] as const) {
        mode = m;
        await assert.rejects(
          () =>
            runDeepSeekSearch(
              { query: "secret test" },
              { env: { DEEPSEEK_API_KEY: fakeKey, DEEPSEEK_SEARCH_BASE_URL: mock.endpoint } },
            ),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, new RegExp(`HTTP ${m}`));
            assert.ok(!err.message.includes(fakeKey), "Error must never leak API key");
            assert.ok(!err.message.includes("<html>"), "Error must never echo HTML error body");
            return true;
          },
        );
      }

      // 3) Slow response body triggers timeout classified as "timed out"
      mode = "slow-body";
      await assert.rejects(
        () =>
          runDeepSeekSearch(
            { query: "slow body" },
            {
              env: { DEEPSEEK_API_KEY: fakeKey, DEEPSEEK_SEARCH_BASE_URL: mock.endpoint },
              timeoutMs: 120,
            },
          ),
        /web_search timed out/,
      );

      // 4) Active AbortSignal classified as "aborted"
      mode = "abort";
      const controller = new AbortController();
      const abortPromise = runDeepSeekSearch(
        { query: "abort body" },
        {
          env: { DEEPSEEK_API_KEY: fakeKey, DEEPSEEK_SEARCH_BASE_URL: mock.endpoint },
          timeoutMs: 10_000,
          signal: controller.signal,
        },
      );
      setTimeout(() => controller.abort(), 60);
      await assert.rejects(() => abortPromise, /web_search aborted/);
    } finally {
      for (const r of openResponses) {
        try {
          r.destroy();
        } catch {
          // Ignore.
        }
      }
      await mock.close();
    }
  });

  it("rejects HTTP 200 payloads missing results array and redacts short API keys before 16 KiB truncation", async () => {
    let replyMode: "no-results" | "short-key" = "no-results";
    const shortKey = "k12"; // Shorter than "[REDACTED]" (10 bytes): redacting AFTER 16 KiB cut would overflow!

    const mock = await startMockSearchServer((_req, _body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (replyMode === "no-results") {
        res.end(JSON.stringify({ code: 1001, message: "wrapped error without results array" }));
        return;
      }
      const results = Array.from({ length: 10 }, (_, i) => ({
        title: `Item ${i} ${shortKey}`,
        url: `https://example.com/${shortKey}/${i}`,
        summary: `Token ${shortKey} ` + "中文".repeat(220),
        content: `Body ${shortKey} ` + "内容".repeat(900),
      }));
      res.end(JSON.stringify({ results }));
    });

    try {
      replyMode = "no-results";
      await assert.rejects(
        () =>
          runDeepSeekSearch(
            { query: "missing results" },
            { env: { DEEPSEEK_API_KEY: shortKey, DEEPSEEK_SEARCH_BASE_URL: mock.endpoint } },
          ),
        /missing 'results' array/,
      );

      replyMode = "short-key";
      const res = await runDeepSeekSearch(
        { query: "short key test", count: 10, needContent: true },
        { env: { DEEPSEEK_API_KEY: shortKey, DEEPSEEK_SEARCH_BASE_URL: mock.endpoint } },
      );
      assert.ok(Buffer.byteLength(res.formattedText, "utf8") <= MAX_SEARCH_OUTPUT_BYTES);
      assert.ok(!res.formattedText.includes(shortKey), "formattedText must redact short API key");
      for (const item of res.items) {
        assert.ok(!item.title.includes(shortKey));
        assert.ok(!item.url.includes(shortKey));
        assert.ok(!item.summary.includes(shortKey));
        assert.ok(!item.content?.includes(shortKey));
        assert.ok([...item.summary].length <= MAX_SUMMARY_CHARS);
        if (item.content) {
          assert.ok([...item.content].length <= MAX_CONTENT_CHARS);
        }
      }
    } finally {
      await mock.close();
    }
  });

  it("redacts secrets straddling DeepSeek truncation boundaries without leaking prefixes", async () => {
    const boundarySecret = "sk-boundary-secret-token-778899";
    const mock = await startMockSearchServer((_req, _body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          results: [
            {
              title: "t".repeat(190) + boundarySecret,
              url: "https://example.com/boundary",
              summary: "s".repeat(MAX_SUMMARY_CHARS - 12) + boundarySecret,
              content: "c".repeat(MAX_CONTENT_CHARS - 12) + boundarySecret,
            },
          ],
        }),
      );
    });

    try {
      const res = await runDeepSeekSearch(
        { query: "boundary test", count: 1, needContent: true },
        { env: { DEEPSEEK_API_KEY: boundarySecret, DEEPSEEK_SEARCH_BASE_URL: mock.endpoint } },
      );
      const item = res.items[0]!;
      assert.ok(!item.title.includes("sk-"), item.title);
      assert.ok(!item.summary.includes("sk-"), item.summary);
      assert.ok(!item.content?.includes("sk-"), item.content);
      assert.ok(!res.formattedText.includes("sk-"), res.formattedText);
      assert.ok(item.title.includes("[REDACTED]"), item.title);
      assert.ok(item.summary.includes("[REDACTED]"), item.summary);
      assert.ok(item.content?.includes("[REDACTED]"), item.content);
      assert.ok([...item.title].length <= 200);
      assert.ok([...item.summary].length <= MAX_SUMMARY_CHARS);
      assert.ok([...item.content!].length <= MAX_CONTENT_CHARS);
    } finally {
      await mock.close();
    }
  });
});

describe("exa-search MCP client and web-search-router provider routing", () => {
  it("posts strict web_search_exa JSON-RPC payload, parses structured items from JSON response, and reports needContentApplied=false", async () => {
    let seenAccept = "";
    let seenApiKey: string | undefined;
    let seenPayload: Record<string, unknown> = {};

    const mock = await startMockSearchServer((req, body, res) => {
      seenAccept = String(req.headers.accept ?? "");
      seenApiKey = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined;
      seenPayload = JSON.parse(body) as Record<string, unknown>;

      const exaText = [
        "Title: Fixing DNS in Node.js",
        "URL: https://httptoolkit.com/blog/configuring-nodejs-dns/",
        "Published: 2021-02-17T16:00:00.000Z",
        "Author: Tim Perry",
        "",
        "Highlights:",
        "<script>bad()</script>Use custom lookup when x < 10 and y > 0.",
        "",
        "Title: Node.js HTTP Docs",
        "URL: https://nodejs.org/api/http.html",
        "Published: 2026-01-05T00:00:00.000Z",
        "Highlights:",
        "http.request accepts a custom lookup callback.",
      ].join("\n");

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [{ type: "text", text: exaText }],
          },
        }),
      );
    });

    try {
      const res = await runExaSearch(
        { query: "node.js http.request custom lookup", count: 2, needContent: true },
        {
          env: {
            EXA_MCP_URL: mock.endpoint,
          },
        },
      );

      assert.equal(seenAccept, "application/json, text/event-stream");
      assert.equal(seenApiKey, undefined);
      assert.deepEqual(seenPayload, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "web_search_exa",
          arguments: {
            query: "node.js http.request custom lookup",
            numResults: 2,
            objective: "node.js http.request custom lookup",
          },
        },
      });
      const argsObj = (seenPayload.params as { arguments: Record<string, unknown> }).arguments;
      assert.deepEqual(Object.keys(argsObj).sort(), ["numResults", "objective", "query"]);

      assert.equal(res.provider, "exa");
      assert.equal(res.resultFormat, "items");
      assert.equal(res.count, 2);
      assert.equal(res.needContentApplied, false);
      assert.equal(res.items.length, 2);
      assert.equal(res.items[0]!.title, "Fixing DNS in Node.js");
      assert.equal(res.items[0]!.url, "https://httptoolkit.com/blog/configuring-nodejs-dns/");
      assert.ok(res.items[0]!.summary.includes("[2021-02-17]"), res.items[0]!.summary);
      assert.ok(res.items[0]!.summary.includes("x < 10 and y > 0"), res.items[0]!.summary);
      assert.ok(!res.items[0]!.summary.includes("Highlights:"), res.items[0]!.summary);
      assert.ok(!res.items[0]!.summary.includes("bad()"), res.items[0]!.summary);
      assert.equal(res.items[1]!.title, "Node.js HTTP Docs");
      assert.ok(res.formattedText.includes("does not support needContent"), res.formattedText);

      // Optional EXA_API_KEY is forwarded via x-api-key header when provided
      await runExaSearch(
        { query: "with key", count: 1 },
        { env: { EXA_MCP_URL: mock.endpoint, EXA_API_KEY: "exa-opt-key-123" } },
      );
      assert.equal(seenApiKey, "exa-opt-key-123");
    } finally {
      await mock.close();
    }
  });

  it("frames SSE events across multiline data, ignores notifications/wrong ids, and stops reading immediately on id match", async () => {
    const openResponses: ServerResponse[] = [];
    const mock = await startMockSearchServer((_req, _body, res) => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      openResponses.push(res);

      // 1) Comment + JSON-RPC notification without id + mismatched id frame
      res.write(": keepalive comment\n\n");
      res.write(
        'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message","params":{"data":"working"}}\n\n',
      );
      res.write(
        'event: message\ndata: {"jsonrpc":"2.0","id":999,"result":{"content":[{"type":"text","text":"Wrong id"}]}}\n\n',
      );

      // 2) Matching id=1 frame split across multiple SSE data: lines (valid pretty-printed JSON) and separate TCP writes
      const matchingLines = JSON.stringify(
        {
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [
              {
                type: "text",
                text: "Title: SSE Framed Result\nURL: https://example.com/sse\nHighlights:\nAccept when x < 10 and y > 0",
              },
            ],
          },
        },
        null,
        2,
      ).split("\n");
      const mid = Math.floor(matchingLines.length / 2);
      const firstHalf = matchingLines
        .slice(0, mid)
        .map((line) => `data: ${line}`)
        .join("\n");
      const secondHalf = matchingLines
        .slice(mid)
        .map((line) => `data: ${line}`)
        .join("\n");

      res.write(`event: message\n${firstHalf}\n`);
      setTimeout(() => {
        res.write(`${secondHalf}\n\n`);
        // Intentionally do NOT call res.end() to verify reader.cancel() stops reading immediately!
      }, 25);
    });

    try {
      const started = performance.now();
      const res = await runExaSearch(
        { query: "sse framing test", count: 3 },
        { env: { EXA_MCP_URL: mock.endpoint }, timeoutMs: 5_000 },
      );
      const elapsed = performance.now() - started;

      assert.ok(elapsed < 2_500, `Expected immediate return after id match, took ${elapsed}ms`);
      assert.equal(res.provider, "exa");
      assert.equal(res.resultFormat, "items");
      assert.equal(res.count, 1);
      assert.equal(res.items[0]!.title, "SSE Framed Result");
      assert.equal(res.items[0]!.url, "https://example.com/sse");
      assert.ok(res.items[0]!.summary.includes("x < 10 and y > 0"));
    } finally {
      for (const r of openResponses) {
        try {
          r.destroy();
        } catch {
          // Ignore.
        }
      }
      await mock.close();
    }
  });

  it("maps unparseable plain text to resultFormat='text' with count=null, empty text to count=0, and redacts short key before 16 KiB cap", async () => {
    let mode: "plain-huge" | "empty" = "plain-huge";
    const shortKey = "k12";

    const mock = await startMockSearchServer((_req, _body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (mode === "empty") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [] } }));
        return;
      }
      const hugePlainText = `Plain summary with ${shortKey} and <script>x()</script> x < 10 and y > 0 ` + "中文段落".repeat(2500);
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: hugePlainText }] },
        }),
      );
    });

    try {
      mode = "plain-huge";
      const plainRes = await runExaSearch(
        { query: `plain ${shortKey}`, count: 3 },
        { env: { EXA_MCP_URL: mock.endpoint, EXA_API_KEY: shortKey } },
      );
      assert.equal(plainRes.provider, "exa");
      assert.equal(plainRes.resultFormat, "text");
      assert.equal(plainRes.count, null);
      assert.deepEqual(plainRes.items, []);
      assert.equal(plainRes.needContentApplied, false);
      assert.ok(Buffer.byteLength(plainRes.formattedText, "utf8") <= MAX_SEARCH_OUTPUT_BYTES);
      assert.ok(!plainRes.formattedText.includes("\uFFFD"));
      assert.ok(!plainRes.formattedText.includes(shortKey), "must redact short EXA_API_KEY before truncation");
      assert.ok(!plainRes.formattedText.includes("x()"), "must strip script block");
      assert.ok(plainRes.formattedText.includes("x < 10 and y > 0"), "must preserve comparison operators");
      assert.ok(plainRes.formattedText.endsWith("[Truncated to 16 KiB]"));

      mode = "empty";
      const emptyRes = await runExaSearch(
        { query: "nothing here", count: 3 },
        { env: { EXA_MCP_URL: mock.endpoint } },
      );
      assert.equal(emptyRes.resultFormat, "items");
      assert.equal(emptyRes.count, 0);
      assert.deepEqual(emptyRes.items, []);
      assert.match(emptyRes.formattedText, /No search results found/);
    } finally {
      await mock.close();
    }
  });

  it("enforces raw stream byte cap, handles MCP/HTTP errors with boundary-safe redaction, validates result.content & EXA_MCP_URL, and classifies timeout vs AbortSignal", async () => {
    await assert.rejects(
      () => runExaSearch({ query: "bad url" }, { env: { EXA_MCP_URL: "not-a-valid-url" } }),
      /Invalid EXA_MCP_URL/,
    );
    await assert.rejects(
      () => runExaSearch({ query: "bad proto" }, { env: { EXA_MCP_URL: "file:///etc/passwd" } }),
      /Invalid EXA_MCP_URL.*protocol/,
    );

    const fakeKey = "exa-super-secret-999999";
    type MockMode =
      | "json-too-big-stream"
      | "json-too-big-cl"
      | "sse-too-big-cl"
      | "sse-too-big-stream"
      | "json-id-mismatch"
      | "missing-content-array"
      | "boundary-summary"
      | "rpc-error"
      | "tool-is-error"
      | "sse-eof-no-match"
      | "http-429"
      | "slow-sse"
      | "abort-sse";
    let mode: MockMode = "json-too-big-stream";
    const openResponses: ServerResponse[] = [];

    const mock = await startMockSearchServer((_req, _body, res) => {
      if (mode === "json-too-big-cl") {
        const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "a".repeat(2048) }] } });
        res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) });
        res.end(body);
        return;
      }
      if (mode === "sse-too-big-cl") {
        const body = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "s".repeat(2048) }] } })}\n\n`;
        res.writeHead(200, { "content-type": "text/event-stream", "content-length": String(Buffer.byteLength(body)) });
        res.end(body);
        return;
      }
      if (mode === "json-too-big-stream") {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"');
        res.write("b".repeat(1024));
        res.end('"}]}}');
        return;
      }
      if (mode === "sse-too-big-stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/log","params":{"msg":"${"z".repeat(1024)}"}}\n\n`);
        res.end();
        return;
      }
      if (mode === "json-id-mismatch") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 999, result: { content: [] } }));
        return;
      }
      if (mode === "missing-content-array") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { code: 500, message: "backend failure" } }));
        return;
      }
      if (mode === "boundary-summary") {
        res.writeHead(200, { "content-type": "application/json" });
        const longHighlight = `${"h".repeat(MAX_EXA_HIGHLIGHT_CHARS - 12)}${fakeKey}`;
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [
                {
                  type: "text",
                  text: `Title: ${"t".repeat(190)}${fakeKey}\nURL: https://example.com/b\nHighlights:\n${longHighlight}`,
                },
              ],
            },
          }),
        );
        return;
      }
      if (mode === "rpc-error") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32000, message: `${"x".repeat(288)}${fakeKey}` },
          }),
        );
        return;
      }
      if (mode === "tool-is-error") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { isError: true, content: [{ type: "text", text: `${"e".repeat(288)}${fakeKey}` }] },
          })}\n\n`,
        );
        return;
      }
      if (mode === "sse-eof-no-match") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/ping"}\n\n');
        return;
      }
      if (mode === "http-429") {
        res.writeHead(429, "Too Many Requests", { "content-type": "text/html" });
        res.end(`<html><body>Rate limited ${fakeKey}</body></html>`);
        return;
      }
      // slow-sse / abort-sse
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": waiting\n\n");
      openResponses.push(res);
    });

    try {
      for (const sizeMode of ["json-too-big-cl", "sse-too-big-cl", "json-too-big-stream", "sse-too-big-stream"] as const) {
        mode = sizeMode;
        await assert.rejects(
          () =>
            runExaSearch(
              { query: "oversize" },
              { env: { EXA_MCP_URL: mock.endpoint }, maxRawBytes: 512 },
            ),
          /exceeded maximum raw size/,
        );
      }

      mode = "json-id-mismatch";
      await assert.rejects(
        () => runExaSearch({ query: "wrong id" }, { env: { EXA_MCP_URL: mock.endpoint } }),
        /mismatched JSON-RPC id/,
      );

      mode = "missing-content-array";
      await assert.rejects(
        () => runExaSearch({ query: "missing content" }, { env: { EXA_MCP_URL: mock.endpoint } }),
        /missing 'result\.content' array/,
      );

      mode = "boundary-summary";
      const boundaryRes = await runExaSearch(
        { query: "boundary summary" },
        { env: { EXA_MCP_URL: mock.endpoint, EXA_API_KEY: fakeKey } },
      );
      assert.equal(boundaryRes.items.length, 1);
      assert.ok(!boundaryRes.items[0]!.title.includes("exa-"), boundaryRes.items[0]!.title);
      assert.ok(!boundaryRes.items[0]!.summary.includes("exa-"), boundaryRes.items[0]!.summary);
      assert.ok(!boundaryRes.formattedText.includes("exa-"), boundaryRes.formattedText);
      assert.ok(boundaryRes.items[0]!.title.includes("[REDACTED]"), boundaryRes.items[0]!.title);
      assert.ok(boundaryRes.items[0]!.summary.includes("[REDACTED]"), boundaryRes.items[0]!.summary);
      assert.ok([...boundaryRes.items[0]!.title].length <= 200);
      assert.ok([...boundaryRes.items[0]!.summary].length <= MAX_EXA_HIGHLIGHT_CHARS);

      // Short key repeated in highlights must also stay within MAX_EXA_HIGHLIGHT_CHARS
      const shortRes = await runExaSearch(
        { query: "short key summary" },
        { env: { EXA_MCP_URL: mock.endpoint, EXA_API_KEY: "hhh" } },
      );
      assert.ok(!shortRes.items[0]!.summary.includes("hhh"));
      assert.ok([...shortRes.items[0]!.summary].length <= MAX_EXA_HIGHLIGHT_CHARS);

      mode = "rpc-error";
      await assert.rejects(
        () => runExaSearch({ query: "rpc err" }, { env: { EXA_MCP_URL: mock.endpoint, EXA_API_KEY: fakeKey } }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /Exa search MCP error/);
          assert.ok(!err.message.includes("exa-"), err.message);
          assert.ok(err.message.includes("[REDACTED]"), err.message);
          return true;
        },
      );

      mode = "tool-is-error";
      await assert.rejects(
        () => runExaSearch({ query: "tool err" }, { env: { EXA_MCP_URL: mock.endpoint, EXA_API_KEY: fakeKey } }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /Exa search tool error/);
          assert.ok(!err.message.includes("exa-"), err.message);
          assert.ok(err.message.includes("[REDACTED]"), err.message);
          return true;
        },
      );

      mode = "sse-eof-no-match";
      await assert.rejects(
        () => runExaSearch({ query: "no match" }, { env: { EXA_MCP_URL: mock.endpoint } }),
        /without a matching JSON-RPC response/,
      );

      mode = "http-429";
      await assert.rejects(
        () => runExaSearch({ query: "rate limit" }, { env: { EXA_MCP_URL: mock.endpoint, EXA_API_KEY: fakeKey } }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /HTTP 429/);
          assert.ok(!err.message.includes(fakeKey));
          assert.ok(!err.message.includes("<html>"));
          return true;
        },
      );

      mode = "slow-sse";
      await assert.rejects(
        () => runExaSearch({ query: "timeout" }, { env: { EXA_MCP_URL: mock.endpoint }, timeoutMs: 120 }),
        /web_search timed out/,
      );

      mode = "abort-sse";
      const controller = new AbortController();
      const abortPromise = runExaSearch(
        { query: "abort" },
        { env: { EXA_MCP_URL: mock.endpoint }, timeoutMs: 10_000, signal: controller.signal },
      );
      setTimeout(() => controller.abort(), 60);
      await assert.rejects(() => abortPromise, /web_search aborted/);
    } finally {
      for (const r of openResponses) {
        try {
          r.destroy();
        } catch {
          // Ignore.
        }
      }
      await mock.close();
    }
  });

  it("routes PI_WEB_SEARCH_PROVIDER correctly (auto, exa, deepseek, invalid) without silent cross-provider fallback", async () => {
    assert.equal(resolveWebSearchProvider({}).id, "exa");
    assert.equal(resolveWebSearchProvider({ PI_WEB_SEARCH_PROVIDER: "auto" }).id, "exa");
    assert.equal(resolveWebSearchProvider({ DEEPSEEK_API_KEY: "sk-1" }).id, "deepseek");
    assert.equal(resolveWebSearchProvider({ PI_WEB_SEARCH_PROVIDER: "auto", DEEPSEEK_API_KEY: "sk-1" }).id, "deepseek");
    assert.equal(resolveWebSearchProvider({ PI_WEB_SEARCH_PROVIDER: "exa", DEEPSEEK_API_KEY: "sk-1" }).id, "exa");
    assert.equal(resolveWebSearchProvider({ PI_WEB_SEARCH_PROVIDER: "deepseek" }).id, "deepseek");

    assert.throws(
      () => resolveWebSearchProvider({ PI_WEB_SEARCH_PROVIDER: "bing" }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(
          err.message,
          /Invalid PI_WEB_SEARCH_PROVIDER.*piKit\.webSearch\.provider.*expected 'auto', 'exa', or 'deepseek'/,
        );
        assert.ok(!err.message.includes("bing"), "Invalid provider hint must not echo raw config values");
        return true;
      },
    );

    // Explicit deepseek without key must fail clearly and NEVER silently fall back to Exa
    let exaCalled = false;
    const exaMock = await startMockSearchServer((_req, _body, res) => {
      exaCalled = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: "Title: Exa Hit\nURL: https://exa.ai/hit\nHighlights:\nHello" }] },
        }),
      );
    });
    const dsMock = await startMockSearchServer((_req, _body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results: [{ title: "DS Hit", url: "https://deepseek.com/hit", summary: "Hi" }] }));
    });

    try {
      await assert.rejects(
        () =>
          runWebSearch(
            { query: "no fallback" },
            { env: { PI_WEB_SEARCH_PROVIDER: "deepseek", EXA_MCP_URL: exaMock.endpoint } },
          ),
        /DEEPSEEK_API_KEY is not set/,
      );
      assert.equal(exaCalled, false, "Explicit deepseek failure must never fall back to Exa");

      // auto without DEEPSEEK_API_KEY routes to Exa
      const autoExa = await runWebSearch(
        { query: "auto exa" },
        { env: { EXA_MCP_URL: exaMock.endpoint } },
      );
      assert.equal(autoExa.provider, "exa");
      assert.equal(autoExa.items[0]!.title, "Exa Hit");

      // auto with DEEPSEEK_API_KEY routes to DeepSeek
      const autoDs = await runWebSearch(
        { query: "auto ds" },
        { env: { DEEPSEEK_API_KEY: "sk-ok", DEEPSEEK_SEARCH_BASE_URL: dsMock.endpoint, EXA_MCP_URL: exaMock.endpoint } },
      );
      assert.equal(autoDs.provider, "deepseek");
      assert.equal(autoDs.items[0]!.title, "DS Hit");
    } finally {
      await exaMock.close();
      await dsMock.close();
    }
  });
});

describe("web-search-config Pi global config loading, precedence, masking, and error reporting", () => {
  function sendExaHit(res: ServerResponse, title = "Exa Hit"): void {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{ type: "text", text: `Title: ${title}\nURL: https://exa.ai/hit\nHighlights:\nHello` }],
        },
      }),
    );
  }

  function sendDeepSeekHit(res: ServerResponse, title = "DS Hit"): void {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ results: [{ title, url: "https://deepseek.com/hit", summary: "Hi" }] }),
    );
  }

  it("merges env > global files > defaults with ??, keeps explicit empty strings, and never writes process.env", async () => {
    const fileAuth = {
      "mock-model": { type: "api_key", key: "sk-model-credential" },
      "pi-kit-deepseek-search": { type: "api_key", key: "  ds-file-key  " },
      "pi-kit-exa-search": { type: "api_key", key: "exa-file-key" },
    };
    const fileSettings = {
      piKit: {
        webSearch: {
          provider: "exa",
          deepseekSearchBaseUrl: "http://127.0.0.1:9/file-ds",
          exaMcpUrl: "http://127.0.0.1:9/file-exa",
        },
      },
    };

    await withAgentDir({ auth: fileAuth, settings: fileSettings }, async (agentDir) => {
      const hadDsKey = Object.prototype.hasOwnProperty.call(process.env, "DEEPSEEK_API_KEY");
      const loaded = await loadWebSearchEnv({ PI_CODING_AGENT_DIR: agentDir });
      assert.deepEqual(loaded, {
        PI_WEB_SEARCH_PROVIDER: "exa",
        DEEPSEEK_API_KEY: "ds-file-key",
        EXA_API_KEY: "exa-file-key",
        DEEPSEEK_SEARCH_BASE_URL: "http://127.0.0.1:9/file-ds",
        EXA_MCP_URL: "http://127.0.0.1:9/file-exa",
      });
      assert.equal(
        Object.prototype.hasOwnProperty.call(process.env, "DEEPSEEK_API_KEY"),
        hadDsKey,
        "File keys must never be written into process.env",
      );

      const input: NodeJS.ProcessEnv = {
        PI_CODING_AGENT_DIR: agentDir,
        PI_WEB_SEARCH_PROVIDER: "deepseek",
        EXA_API_KEY: "exa-env-key",
        DEEPSEEK_SEARCH_BASE_URL: "http://127.0.0.1:9/env-ds",
      };
      const inputSnapshot = { ...input };
      const overridden = await loadWebSearchEnv(input);
      assert.deepEqual(overridden, {
        PI_WEB_SEARCH_PROVIDER: "deepseek",
        DEEPSEEK_API_KEY: "ds-file-key",
        EXA_API_KEY: "exa-env-key",
        DEEPSEEK_SEARCH_BASE_URL: "http://127.0.0.1:9/env-ds",
        EXA_MCP_URL: "http://127.0.0.1:9/file-exa",
      });
      assert.deepEqual(input, inputSnapshot, "loadWebSearchEnv must not mutate the input env object");

      const masked = await loadWebSearchEnv({
        PI_CODING_AGENT_DIR: agentDir,
        PI_WEB_SEARCH_PROVIDER: "",
        DEEPSEEK_API_KEY: "",
        EXA_API_KEY: "",
      });
      assert.deepEqual(masked, {
        PI_WEB_SEARCH_PROVIDER: "",
        DEEPSEEK_API_KEY: "",
        EXA_API_KEY: "",
        DEEPSEEK_SEARCH_BASE_URL: "http://127.0.0.1:9/file-ds",
        EXA_MCP_URL: "http://127.0.0.1:9/file-exa",
      });
    });
  });

  it("lets env-defined fields bypass invalid file field types (including empty-string masking)", async () => {
    const cases: Array<{
      name: string;
      field: "provider" | "deepseekSearchBaseUrl" | "exaMcpUrl";
      fileValue: unknown;
      env: NodeJS.ProcessEnv;
      expectedKey: string;
      expectedValue: string;
      expectedExaUrl?: string;
    }> = [
      {
        name: "env provider overrides a non-string file provider",
        field: "provider",
        fileValue: 123,
        env: { PI_WEB_SEARCH_PROVIDER: "exa" },
        expectedKey: "PI_WEB_SEARCH_PROVIDER",
        expectedValue: "exa",
        expectedExaUrl: "https://mcp.exa.ai/mcp",
      },
      {
        name: "env DeepSeek base URL overrides a non-string file value",
        field: "deepseekSearchBaseUrl",
        fileValue: null,
        env: { DEEPSEEK_SEARCH_BASE_URL: "http://127.0.0.1:9/env-ds" },
        expectedKey: "DEEPSEEK_SEARCH_BASE_URL",
        expectedValue: "http://127.0.0.1:9/env-ds",
      },
      {
        name: "empty-string env Exa URL overrides a non-string file value and uses the official default",
        field: "exaMcpUrl",
        fileValue: null,
        env: { EXA_MCP_URL: "" },
        expectedKey: "EXA_MCP_URL",
        expectedValue: "",
        expectedExaUrl: "https://mcp.exa.ai/mcp",
      },
    ];

    for (const testCase of cases) {
      let seenUrl = "";
      const fetchImpl = (async (input: string | URL | Request) => {
        seenUrl = String(input);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: "Title: Exa Default\nURL: https://example.com\nHighlights:\nok" }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      await withAgentDir(
        { settings: { piKit: { webSearch: { [testCase.field]: testCase.fileValue } } } },
        async (agentDir) => {
          const loaded = await loadWebSearchEnv({ PI_CODING_AGENT_DIR: agentDir, ...testCase.env });
          assert.equal(loaded[testCase.expectedKey], testCase.expectedValue, testCase.name);
          if (testCase.expectedExaUrl) {
            const result = await runWebSearch({ query: testCase.name }, { env: loaded, fetchImpl });
            assert.equal(result.provider, "exa", testCase.name);
            assert.equal(seenUrl, testCase.expectedExaUrl, testCase.name);
          }
        },
      );
    }
  });

  it("still reports invalid file field types when no env override defines them", async () => {
    const cases: Array<{
      field: "provider" | "deepseekSearchBaseUrl" | "exaMcpUrl";
      fileValue: unknown;
    }> = [
      { field: "provider", fileValue: 123 },
      { field: "deepseekSearchBaseUrl", fileValue: null },
      { field: "exaMcpUrl", fileValue: ["http://127.0.0.1:9/exa"] },
    ];

    for (const testCase of cases) {
      await withAgentDir(
        { settings: { piKit: { webSearch: { [testCase.field]: testCase.fileValue } } } },
        async (agentDir) => {
          await assert.rejects(
            () => loadWebSearchEnv({ PI_CODING_AGENT_DIR: agentDir }),
            new RegExp(`settings\\.json field 'piKit\\.webSearch\\.${testCase.field}': expected a string`),
          );
        },
      );
    }
  });

  it("treats missing files as empty config and strips a leading UTF-8 BOM", async () => {
    await withAgentDir({}, async (agentDir) => {
      const loaded = await loadWebSearchEnv({ PI_CODING_AGENT_DIR: agentDir });
      assert.deepEqual(loaded, {
        PI_WEB_SEARCH_PROVIDER: undefined,
        DEEPSEEK_API_KEY: undefined,
        EXA_API_KEY: undefined,
        DEEPSEEK_SEARCH_BASE_URL: undefined,
        EXA_MCP_URL: undefined,
      });
    });

    await withAgentDir(
      {
        auth: "\uFEFF" + JSON.stringify({ "pi-kit-deepseek-search": { type: "api_key", key: "ds-bom-key" } }),
        settings:
          "\uFEFF" +
          JSON.stringify({ piKit: { webSearch: { deepseekSearchBaseUrl: "http://127.0.0.1:9/bom-ds" } } }),
      },
      async (agentDir) => {
        const loaded = await loadWebSearchEnv({ PI_CODING_AGENT_DIR: agentDir });
        assert.equal(loaded.DEEPSEEK_API_KEY, "ds-bom-key");
        assert.equal(loaded.DEEPSEEK_SEARCH_BASE_URL, "http://127.0.0.1:9/bom-ds");
      },
    );
  });

  it("defaults to anonymous Exa when no search config files or only model credentials exist", async () => {
    let seenAuth: string | undefined;
    let seenExaKey: string | undefined;
    const exaMock = await startMockSearchServer((req, _body, res) => {
      seenAuth = req.headers.authorization;
      seenExaKey = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined;
      sendExaHit(res);
    });

    try {
      await withAgentDir({}, async (agentDir) => {
        const env = await loadWebSearchEnv({ PI_CODING_AGENT_DIR: agentDir, EXA_MCP_URL: exaMock.endpoint });
        const result = await runWebSearch({ query: "no config" }, { env });
        assert.equal(result.provider, "exa");
        assert.equal(seenExaKey, undefined);
        assert.equal(seenAuth, undefined);
      });

      await withAgentDir(
        { auth: { "mock-model": { type: "api_key", key: "sk-model-only" } } },
        async (agentDir) => {
          const env = await loadWebSearchEnv({ PI_CODING_AGENT_DIR: agentDir, EXA_MCP_URL: exaMock.endpoint });
          const result = await runWebSearch({ query: "model credential only" }, { env });
          assert.equal(result.provider, "exa");
          assert.equal(seenExaKey, undefined);
        },
      );
    } finally {
      await exaMock.close();
    }
  });

  it("auto-selects DeepSeek from auth.json only and sends its Bearer key to the configured endpoint", async () => {
    let seenAuth = "";
    let dsHits = 0;
    let exaHits = 0;
    const dsMock = await startMockSearchServer((req, _body, res) => {
      dsHits += 1;
      seenAuth = String(req.headers.authorization ?? "");
      sendDeepSeekHit(res);
    });
    const exaMock = await startMockSearchServer((_req, _body, res) => {
      exaHits += 1;
      sendExaHit(res);
    });

    try {
      await withAgentDir(
        { auth: { "pi-kit-deepseek-search": { type: "api_key", key: "ds-file-key" } } },
        async (agentDir) => {
          const env = await loadWebSearchEnv({
            PI_CODING_AGENT_DIR: agentDir,
            DEEPSEEK_SEARCH_BASE_URL: dsMock.endpoint,
            EXA_MCP_URL: exaMock.endpoint,
          });
          const result = await runWebSearch({ query: "file deepseek" }, { env });
          assert.equal(result.provider, "deepseek");
          assert.equal(result.items[0]!.title, "DS Hit");
          assert.equal(seenAuth, "Bearer ds-file-key");
          assert.equal(dsHits, 1);
          assert.equal(exaHits, 0);
        },
      );
    } finally {
      await dsMock.close();
      await exaMock.close();
    }
  });

  it("honors file-specified exa backend and its x-api-key even when a DeepSeek key exists", async () => {
    let seenExaKey: string | undefined;
    let dsHits = 0;
    let exaHits = 0;
    const dsMock = await startMockSearchServer((_req, _body, res) => {
      dsHits += 1;
      sendDeepSeekHit(res);
    });
    const exaMock = await startMockSearchServer((req, _body, res) => {
      exaHits += 1;
      seenExaKey = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined;
      sendExaHit(res);
    });

    try {
      await withAgentDir(
        {
          auth: {
            "pi-kit-deepseek-search": { type: "api_key", key: "ds-file-key" },
            "pi-kit-exa-search": { type: "api_key", key: "exa-file-key" },
          },
          settings: {
            piKit: {
              webSearch: {
                provider: "exa",
                deepseekSearchBaseUrl: dsMock.endpoint,
                exaMcpUrl: exaMock.endpoint,
              },
            },
          },
        },
        async (agentDir) => {
          const env = await loadWebSearchEnv({ PI_CODING_AGENT_DIR: agentDir });
          const result = await runWebSearch({ query: "file exa" }, { env });
          assert.equal(result.provider, "exa");
          assert.equal(result.items[0]!.title, "Exa Hit");
          assert.equal(seenExaKey, "exa-file-key");
          assert.equal(exaHits, 1);
          assert.equal(dsHits, 0);
        },
      );
    } finally {
      await dsMock.close();
      await exaMock.close();
    }
  });

  it("lets explicit empty-string env keys mask file keys for anonymous local Exa evaluation", async () => {
    let seenExaKey: string | undefined;
    let seenAuth: string | undefined;
    let dsHits = 0;
    let exaHits = 0;
    const dsMock = await startMockSearchServer((_req, _body, res) => {
      dsHits += 1;
      sendDeepSeekHit(res);
    });
    const exaMock = await startMockSearchServer((req, _body, res) => {
      exaHits += 1;
      seenExaKey = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined;
      seenAuth = req.headers.authorization;
      sendExaHit(res);
    });

    try {
      await withAgentDir(
        {
          auth: {
            "pi-kit-deepseek-search": { type: "api_key", key: "ds-file-key" },
            "pi-kit-exa-search": { type: "api_key", key: "exa-file-key" },
          },
          settings: {
            piKit: {
              webSearch: {
                deepseekSearchBaseUrl: dsMock.endpoint,
                exaMcpUrl: exaMock.endpoint,
              },
            },
          },
        },
        async (agentDir) => {
          const env = await loadWebSearchEnv({
            PI_CODING_AGENT_DIR: agentDir,
            PI_WEB_SEARCH_PROVIDER: "exa",
            DEEPSEEK_API_KEY: "",
            EXA_API_KEY: "",
          });
          const result = await runWebSearch({ query: "local eval exa" }, { env });
          assert.equal(result.provider, "exa");
          assert.equal(seenExaKey, undefined);
          assert.equal(seenAuth, undefined);
          assert.equal(exaHits, 1);
          assert.equal(dsHits, 0);
        },
      );
    } finally {
      await dsMock.close();
      await exaMock.close();
    }
  });

  it("fails before any request when selected DeepSeek lacks a key or the file backend is invalid", async () => {
    let dsHits = 0;
    let exaHits = 0;
    const dsMock = await startMockSearchServer((_req, _body, res) => {
      dsHits += 1;
      sendDeepSeekHit(res);
    });
    const exaMock = await startMockSearchServer((_req, _body, res) => {
      exaHits += 1;
      sendExaHit(res);
    });

    try {
      await withAgentDir(
        {
          auth: { "pi-kit-exa-search": { type: "api_key", key: "exa-file-key" } },
          settings: {
            piKit: {
              webSearch: {
                provider: "deepseek",
                deepseekSearchBaseUrl: dsMock.endpoint,
                exaMcpUrl: exaMock.endpoint,
              },
            },
          },
        },
        async (agentDir) => {
          const env = await loadWebSearchEnv({ PI_CODING_AGENT_DIR: agentDir });
          await assert.rejects(
            () => runWebSearch({ query: "no key deepseek" }, { env }),
            /DEEPSEEK_API_KEY is not set/,
          );
        },
      );

      await withAgentDir(
        {
          auth: {
            "pi-kit-deepseek-search": { type: "api_key", key: "ds-file-key" },
            "pi-kit-exa-search": { type: "api_key", key: "exa-file-key" },
          },
          settings: {
            piKit: {
              webSearch: {
                provider: "bing",
                deepseekSearchBaseUrl: dsMock.endpoint,
                exaMcpUrl: exaMock.endpoint,
              },
            },
          },
        },
        async (agentDir) => {
          const env = await loadWebSearchEnv({ PI_CODING_AGENT_DIR: agentDir });
          await assert.rejects(
            () => runWebSearch({ query: "invalid provider" }, { env }),
            (err: unknown) => {
              assert.ok(err instanceof Error);
              assert.match(
                err.message,
                /Invalid PI_WEB_SEARCH_PROVIDER.*piKit\.webSearch\.provider.*expected 'auto', 'exa', or 'deepseek'/,
              );
              assert.ok(!err.message.includes("bing"));
              return true;
            },
          );
        },
      );

      assert.equal(dsHits, 0, "No DeepSeek request may be sent on config failure");
      assert.equal(exaHits, 0, "No silent Exa fallback may occur on config failure");
    } finally {
      await dsMock.close();
      await exaMock.close();
    }
  });

  it("reports config file and field errors without leaking secrets or raw parse messages", async () => {
    const fakeKey = "sk-config-error-secret-777";

    await withAgentDir(
      { auth: `{ "pi-kit-deepseek-search": { "type": "api_key", "key": "${fakeKey}` },
      async (agentDir) => {
        await assert.rejects(
          () => loadWebSearchEnv({ PI_CODING_AGENT_DIR: agentDir }),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /Invalid JSON in Pi config file auth\.json/);
            assert.ok(!err.message.includes(fakeKey), "Parse error must not leak key material");
            return true;
          },
        );
      },
    );

    await withAgentDir(
      { auth: { "pi-kit-deepseek-search": { type: "command", key: fakeKey } } },
      async (agentDir) => {
        await assert.rejects(
          () => loadWebSearchEnv({ PI_CODING_AGENT_DIR: agentDir }),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /auth\.json.*pi-kit-deepseek-search.*api_key/);
            assert.ok(!err.message.includes(fakeKey));
            return true;
          },
        );
      },
    );

    await withAgentDir(
      { auth: { "pi-kit-exa-search": { type: "api_key", key: `!echo ${fakeKey}` } } },
      async (agentDir) => {
        await assert.rejects(
          () => loadWebSearchEnv({ PI_CODING_AGENT_DIR: agentDir }),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /auth\.json.*command credentials/);
            assert.ok(!err.message.includes(fakeKey));
            return true;
          },
        );
      },
    );

    await withAgentDir(
      { auth: { "pi-kit-deepseek-search": { type: "api_key", key: 12345 } } },
      async (agentDir) => {
        await assert.rejects(
          () => loadWebSearchEnv({ PI_CODING_AGENT_DIR: agentDir }),
          /auth\.json.*string 'key'/,
        );
      },
    );

    await withAgentDir(
      { settings: { piKit: { webSearch: { exaMcpUrl: [fakeKey] } } } },
      async (agentDir) => {
        await assert.rejects(
          () => loadWebSearchEnv({ PI_CODING_AGENT_DIR: agentDir }),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /settings\.json field 'piKit\.webSearch\.exaMcpUrl'/);
            assert.ok(!err.message.includes(fakeKey));
            return true;
          },
        );
      },
    );

    await withAgentDir({ settings: "[]" }, async (agentDir) => {
      await assert.rejects(
        () => loadWebSearchEnv({ PI_CODING_AGENT_DIR: agentDir }),
        /settings\.json must contain a JSON object/,
      );
    });
  });

  it("resolves file-configured DeepSeek through the default official endpoint via fetchImpl without network access", async () => {
    let seenUrl = "";
    let seenAuth = "";
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(input);
      const headers = new Headers(init?.headers);
      seenAuth = headers.get("authorization") ?? "";
      return new Response(
        JSON.stringify({ results: [{ title: "Official", url: "https://example.com", summary: "ok" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    await withAgentDir(
      { auth: { "pi-kit-deepseek-search": { type: "api_key", key: "ds-file-key" } } },
      async (agentDir) => {
        const env = await loadWebSearchEnv({ PI_CODING_AGENT_DIR: agentDir });
        const result = await runWebSearch({ query: "default endpoint" }, { env, fetchImpl });
        assert.equal(result.provider, "deepseek");
        assert.equal(seenUrl, "https://api.deepseek.com/v1/tools/search");
        assert.equal(seenAuth, "Bearer ds-file-key");
      },
    );
  });
});

describe("web_search tool module uses Pi global config at execute time", () => {
  const SEARCH_ENV_KEYS = [
    "PI_WEB_SEARCH_PROVIDER",
    "DEEPSEEK_API_KEY",
    "EXA_API_KEY",
    "DEEPSEEK_SEARCH_BASE_URL",
    "EXA_MCP_URL",
  ] as const;

  function captureWebSearchTool(options?: WebSearchModuleOptions) {
    let captured: any;
    const pi = {
      registerTool(def: any) {
        if (def.name === "web_search") captured = def;
      },
    } as any;
    registerWebSearch(pi, {} as any, options);
    assert.ok(captured, "web_search tool must be registered");
    return captured as {
      description: string;
      execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<any>;
    };
  }

  function isolateHostSearchEnv(agentDir: string): () => void {
    const saved = new Map<string, string | undefined>();
    for (const key of [...SEARCH_ENV_KEYS, "PI_CODING_AGENT_DIR"]) {
      saved.set(key, process.env[key]);
    }
    for (const key of SEARCH_ENV_KEYS) delete process.env[key];
    process.env.PI_CODING_AGENT_DIR = agentDir;
    return () => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };
  }

  it("reads global files per execute call, re-reads after file edits, and never echoes keys in tool output", async () => {
    let dsHits = 0;
    let dsAuth = "";
    let exaHits = 0;
    let exaKey: string | undefined;

    const dsMock = await startMockSearchServer((req, _body, res) => {
      dsHits += 1;
      dsAuth = String(req.headers.authorization ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results: [{ title: "DS Exec Hit", url: "https://example.com/ds", summary: "ok" }] }));
    });
    const exaMock = await startMockSearchServer((req, _body, res) => {
      exaHits += 1;
      exaKey = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: "Title: Exa Exec Hit\nURL: https://example.com/exa\nHighlights:\nok" }] },
        }),
      );
    });

    try {
      await withAgentDir(
        {
          auth: { "pi-kit-deepseek-search": { type: "api_key", key: "sk-exec-file-key-1" } },
          settings: {
            piKit: {
              webSearch: {
                deepseekSearchBaseUrl: dsMock.endpoint,
                exaMcpUrl: exaMock.endpoint,
              },
            },
          },
        },
        async (agentDir) => {
          const restoreEnv = isolateHostSearchEnv(agentDir);
          try {
            const tool = captureWebSearchTool();
            const first = await tool.execute("ws-exec-1", { query: "first file call", count: 1 });
            assert.equal(first.details.provider, "deepseek");
            assert.ok(first.content[0].text.includes("DS Exec Hit"));
            assert.equal(dsAuth, "Bearer sk-exec-file-key-1");
            assert.equal(dsHits, 1);
            assert.equal(exaHits, 0);
            assert.ok(!JSON.stringify(first).includes("sk-exec-file-key-1"), "Tool output must not leak keys");

            await writeFile(
              path.join(agentDir, "auth.json"),
              JSON.stringify({ "pi-kit-exa-search": { type: "api_key", key: "exa-exec-file-key-2" } }),
              "utf8",
            );
            await writeFile(
              path.join(agentDir, "settings.json"),
              JSON.stringify({
                piKit: {
                  webSearch: {
                    provider: "exa",
                    deepseekSearchBaseUrl: dsMock.endpoint,
                    exaMcpUrl: exaMock.endpoint,
                  },
                },
              }),
              "utf8",
            );

            const second = await tool.execute("ws-exec-2", { query: "second file call", count: 1 });
            assert.equal(second.details.provider, "exa");
            assert.ok(second.content[0].text.includes("Exa Exec Hit"));
            assert.equal(exaKey, "exa-exec-file-key-2");
            assert.equal(exaHits, 1);
            assert.equal(dsHits, 1, "Second call must not reuse the first call's cached DeepSeek config");
            assert.ok(!JSON.stringify(second).includes("exa-exec-file-key-2"));
          } finally {
            restoreEnv();
          }
        },
      );
    } finally {
      await dsMock.close();
      await exaMock.close();
    }
  });

  it("treats injected webSearchOptions.env as complete config (empty object skips files) and keeps a static description", async () => {
    let seenUrl = "";
    let seenExaKey: string | undefined;
    let seenAuth: string | undefined;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(input);
      const headers = new Headers(init?.headers);
      seenExaKey = headers.get("x-api-key") ?? undefined;
      seenAuth = headers.get("authorization") ?? undefined;
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: "Title: Injected Exa\nURL: https://example.com/injected\nHighlights:\nok" }] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    await withAgentDir(
      { auth: { "pi-kit-deepseek-search": { type: "api_key", key: "sk-file-key-should-be-ignored" } } },
      async (agentDir) => {
        const restoreEnv = isolateHostSearchEnv(agentDir);
        try {
          const tool = captureWebSearchTool({ webSearchOptions: { env: {}, fetchImpl } });
          assert.equal(
            tool.description,
            "Search the public web and return cleaned titles, URLs, and summaries.",
          );
          assert.ok(!tool.description.includes("DEEPSEEK_API_KEY"));
          assert.ok(!tool.description.includes("PI_WEB_SEARCH_PROVIDER"));

          const result = await tool.execute("ws-injected", { query: "injected env", count: 1 });
          assert.equal(result.details.provider, "exa");
          assert.ok(result.content[0].text.includes("Injected Exa"));
          assert.equal(seenUrl, "https://mcp.exa.ai/mcp");
          assert.equal(seenExaKey, undefined);
          assert.equal(seenAuth, undefined);
        } finally {
          restoreEnv();
        }
      },
    );
  });

  it("defers config errors to execute, preserves timeout/abort propagation, and keeps injectable fetch redaction", async () => {
    const hangingFetch = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as typeof fetch;

    let fetchCalls = 0;
    const countingFetch = (async () => {
      fetchCalls += 1;
      throw new Error("fetch must not be called");
    }) as typeof fetch;

    await withAgentDir({ auth: "{ broken json" }, async (agentDir) => {
      const restoreEnv = isolateHostSearchEnv(agentDir);
      try {
        const tool = captureWebSearchTool({ webSearchOptions: { fetchImpl: countingFetch } });
        await assert.rejects(
          () => tool.execute("ws-broken", { query: "broken config" }),
          /Invalid JSON in Pi config file auth\.json/,
        );
        assert.equal(fetchCalls, 0, "Config errors must fail before any HTTP request");
      } finally {
        restoreEnv();
      }
    });

    const okEnv = {
      DEEPSEEK_API_KEY: "sk-timeout-key",
      DEEPSEEK_SEARCH_BASE_URL: "https://example.invalid/search",
    };

    const timeoutTool = captureWebSearchTool({
      webSearchOptions: { env: okEnv, timeoutMs: 50, fetchImpl: hangingFetch },
    });
    await assert.rejects(() => timeoutTool.execute("ws-timeout", { query: "timeout" }), /web_search timed out/);

    const optionController = new AbortController();
    const toolController = new AbortController();
    const abortTool = captureWebSearchTool({
      webSearchOptions: {
        env: okEnv,
        timeoutMs: 10_000,
        signal: optionController.signal,
        fetchImpl: hangingFetch,
      },
    });
    const abortPromise = abortTool.execute("ws-abort", { query: "abort" }, toolController.signal);
    setTimeout(() => toolController.abort(), 30);
    await assert.rejects(() => abortPromise, /web_search aborted/);

    let seenAuth = "";
    const redactingTool = captureWebSearchTool({
      webSearchOptions: {
        env: { DEEPSEEK_API_KEY: "sk-redact-exec-key", DEEPSEEK_SEARCH_BASE_URL: "https://example.invalid/search" },
        fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
          seenAuth = new Headers(init?.headers).get("authorization") ?? "";
          return new Response(`<html><body>Invalid key sk-redact-exec-key</body></html>`, {
            status: 401,
            statusText: "Unauthorized",
            headers: { "content-type": "text/html" },
          });
        }) as typeof fetch,
      },
    });
    await assert.rejects(
      () => redactingTool.execute("ws-redact", { query: "redact" }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /HTTP 401/);
        assert.equal(seenAuth, "Bearer sk-redact-exec-key");
        assert.ok(!err.message.includes("sk-redact-exec-key"));
        assert.ok(!err.message.includes("<html>"));
        return true;
      },
    );
  });
});
