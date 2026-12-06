import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import {
  MAX_CONTENT_CHARS,
  MAX_SEARCH_OUTPUT_BYTES,
  runDeepSeekSearch,
  stripHtmlAndNoise,
  truncateUtf8Bytes,
} from "../extensions/lib/deepseek-search.ts";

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
      }
    } finally {
      await mock.close();
    }
  });
});
