import assert from "node:assert/strict";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { describe, it } from "node:test";
import {
  createPinnedHttpTransport,
  isBlockedIpAddress,
  MAX_FETCH_RAW_BYTES,
  runWebFetch,
  type ResolvedHostAddress,
  type WebFetchTransportRequest,
  type WebFetchTransportResponse,
} from "../extensions/lib/web-fetch.ts";
import { htmlToMarkdown } from "../extensions/lib/web-text.ts";

function makeBodyStream(chunks: Array<string | Uint8Array>): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        yield typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      }
    },
  };
}

function makeMockResponse(init: {
  status?: number;
  statusText?: string;
  headers?: Record<string, string | undefined>;
  body?: string | Array<string | Uint8Array>;
  onAbort?: () => void;
}): WebFetchTransportResponse {
  const chunks =
    init.body === undefined
      ? []
      : Array.isArray(init.body)
        ? init.body
        : [init.body];
  return {
    status: init.status ?? 200,
    statusText: init.statusText ?? "OK",
    headers: init.headers ?? { "content-type": "text/plain; charset=utf-8" },
    body: makeBodyStream(chunks),
    abort: init.onAbort ?? (() => {}),
  };
}

async function startLocalHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
) {
  const server = createHttpServer(async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      res.writeHead(500);
      res.end(String(err));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("web-fetch HTML-to-Markdown extraction and SSRF IP classifier", () => {
  it("extracts main article HTML with Readability + Turndown, keeps code spans/GFM tables/safe links/comparisons, strips nav/aside/scripts, and falls back smoothly", () => {
    const articleHtml = `<!doctype html>
      <html>
        <head>
          <title>Node HTTP Guide</title>
          <style>.promo { color: red; }</style>
        </head>
        <body>
          <nav><a href="/home">HomeNavNoise</a></nav>
          <aside>SidebarPromoNoise</aside>
          <main>
            <article>
              <h1>Node HTTP Guide</h1>
              <p>Readability requires sufficient paragraph content to score this container as the primary technical article. Accept when x &lt; 10 and y &gt; 0 and visit <a href="/api/http">HTTP API</a>, <a href="javascript:alert(1)">UnsafeJs</a>, or <a href="data:text/html,evil">UnsafeData</a>.</p>
              <p>DNS pinning binds every HTTP and HTTPS hop to the exact IP address validated before connecting so DNS rebinding attacks cannot redirect sockets to internal services.</p>
              <h2>Example</h2>
              <pre><code class="language-ts"><span class="kw">const</span> valid = a &lt; 10 &amp;&amp; b &gt; 0;
<span class="fn">console</span>.log(valid);</code></pre>
              <table>
                <thead><tr><th>Option</th><th>Type</th><th>Description</th></tr></thead>
                <tbody>
                  <tr><td><code>url</code></td><td>string</td><td>http | https target</td></tr>
                  <tr><td><code>maxBytes</code></td><td>integer</td><td>1024..32768</td></tr>
                </tbody>
              </table>
              <script>secretExploit()</script>
            </article>
          </main>
          <footer>FooterNoise 2026</footer>
        </body>
      </html>`;

    const md = htmlToMarkdown(articleHtml, "https://docs.example.test/v2/guide.html");
    assert.ok(md.startsWith("# Node HTTP Guide"), md);
    assert.ok(!md.includes("HomeNavNoise"), md);
    assert.ok(!md.includes("SidebarPromoNoise"), md);
    assert.ok(!md.includes("FooterNoise"), md);
    assert.ok(!md.includes("secretExploit"), md);
    assert.ok(!md.includes(".promo"), md);
    assert.ok(md.includes("## Example"), md);
    assert.ok(md.includes("Accept when x < 10 and y > 0"), md);
    assert.ok(md.includes("[HTTP API](https://docs.example.test/api/http)"), md);
    assert.ok(md.includes("UnsafeJs") && !md.includes("javascript:"), md);
    assert.ok(md.includes("UnsafeData") && !md.includes("data:text/html"), md);
    assert.ok(md.includes("```ts\nconst valid = a < 10 && b > 0;\nconsole.log(valid);\n```"), md);
    assert.ok(md.includes("| Option | Type | Description |"), md);
    assert.ok(md.includes("| --- | --- | --- |"), md);
    assert.ok(md.includes("| `url` | string | http \\| https target |"), md);

    // Fallback case 1: heavy <nav> causes Readability to pick <nav> only -> Turndown drops <nav> -> untouched DOM fallback extracts <p>
    const navHeavyShortPage = `<!doctype html><html><head><title>Short Status</title></head><body>
      <nav>${"Navigation link item ".repeat(40)}</nav>
      <p>Service healthy when x &lt; 10 and y &gt; 0. See <a href="/health">Health</a>.</p>
      <script>evilShort()</script>
    </body></html>`;
    const fallbackMd = htmlToMarkdown(navHeavyShortPage, "https://status.example.test/");
    assert.ok(fallbackMd.includes("# Short Status"), fallbackMd);
    assert.ok(fallbackMd.includes("Service healthy when x < 10 and y > 0"), fallbackMd);
    assert.ok(fallbackMd.includes("[Health](https://status.example.test/health)"), fallbackMd);
    assert.ok(!fallbackMd.includes("Navigation link item"), fallbackMd);
    assert.ok(!fallbackMd.includes("evilShort"), fallbackMd);

    // Fallback case 2: minimal HTML fragment without <html>/<body>
    const fragmentMd = htmlToMarkdown(
      '<nav>SkipMe</nav><p>Fragment ok <a href="/doc">Doc</a></p><script>bad()</script>',
      "https://frag.example.test/",
    );
    assert.equal(fragmentMd, "Fragment ok [Doc](https://frag.example.test/doc)");

    // HTML5 / SSR DOM normalization cases (must never return empty string due to linkedom's .body getter):
    // 1) <script> between </head> and <body> + multiline <title> + bracketed link label + inline base64 img
    const ssrHtml = `<!doctype html><html><head><title>\n  SSR\n  Doc\n</title></head><script>boot()</script><body><main><p>Real SSR content with <a href="/arr">Array[0]</a> and <img src="data:image/png;base64,${"A".repeat(120)}" alt="Chart"> and <img src="/logo.png" alt="Logo"></p></main></body></html>`;
    const ssrMd = htmlToMarkdown(ssrHtml, "https://ssr.example.test/");
    assert.ok(ssrMd.startsWith("# SSR Doc\n"), ssrMd);
    assert.ok(ssrMd.includes("Real SSR content"), ssrMd);
    assert.ok(ssrMd.includes("[Array\\[0\\]](https://ssr.example.test/arr)"), ssrMd);
    assert.ok(!ssrMd.includes("\\\\["), "Must not double-escape brackets in link labels");
    assert.ok(!ssrMd.includes("data:image/png"), "Must strip inline data: image bloat");
    assert.ok(ssrMd.includes("Chart"), ssrMd);
    assert.ok(ssrMd.includes("![Logo](https://ssr.example.test/logo.png)"), ssrMd);
    assert.ok(!ssrMd.includes("boot()"), ssrMd);

    // 2) Valid HTML5 omitting <body>
    const noBodyMd = htmlToMarkdown("<html><head><title>Index</title></head><p>No body tag content</p></html>");
    assert.ok(noBodyMd.includes("# Index"), noBodyMd);
    assert.ok(noBodyMd.includes("No body tag content"), noBodyMd);

    // 3) Valid HTML5 omitting <html>
    const bodyOnlyMd = htmlToMarkdown("<body><p>Body-only content</p></body>");
    assert.equal(bodyOnlyMd, "Body-only content");

    // 4) Fragment containing literal "<body>" inside <script>
    const scriptBodyLiteralMd = htmlToMarkdown('<script>const s = "<body>";</script><p>Fragment after body literal</p>');
    assert.equal(scriptBodyLiteralMd, "Fragment after body literal");

    // 5) Nested <body> inside <head><svg><foreignObject> must NOT hijack direct-child <body>; <svg><title> must be stripped
    const svgHijackHtml = `<!doctype html><html><head><title>Doc</title><svg><foreignObject><body>fake-head-body</body></foreignObject></svg></head><body><svg><title>Close icon</title></svg><main><p>Real body after svg</p></main></body></html>`;
    const svgHijackMd = htmlToMarkdown(svgHijackHtml);
    assert.ok(svgHijackMd.startsWith("# Doc\n"), svgHijackMd);
    assert.ok(svgHijackMd.includes("Real body after svg"), svgHijackMd);
    assert.ok(!svgHijackMd.includes("fake-head-body"), svgHijackMd);
    assert.ok(!svgHijackMd.includes("Close icon"), svgHijackMd);

    // Fallback path with <svg><title> and no <head><title> must NOT promote <svg><title> to page heading
    const svgFallbackHtml = `<!doctype html><html><head></head><body><nav>${"Nav item ".repeat(60)}</nav><svg><title>Close icon</title></svg><p>Service healthy</p></body></html>`;
    const svgFallbackMd = htmlToMarkdown(svgFallbackHtml);
    assert.equal(svgFallbackMd, "Service healthy");

    // 6) URLs containing parentheses are percent-encoded inside Markdown links/images
    const parenUrlMd = htmlToMarkdown(
      '<p><a href="https://en.wikipedia.org/wiki/Foo_(bar)">Wiki</a> <img src="/img_(1).png" alt="Pic"></p>',
      "https://docs.example.test/",
    );
    assert.ok(parenUrlMd.includes("[Wiki](https://en.wikipedia.org/wiki/Foo_%28bar%29)"), parenUrlMd);
    assert.ok(parenUrlMd.includes("![Pic](https://docs.example.test/img_%281%29.png)"), parenUrlMd);

    // 7) Deeply nested <table> (30 levels) must convert in linear O(N) time without exponential O(2^D) CPU DoS
    const deepNestedTables =
      `<html><body><nav>${"Menu link ".repeat(50)}</nav>` +
      "<table><thead><tr><th>H</th></tr></thead><tbody><tr><td>".repeat(30) +
      "DEEP_CELL_TOKEN" +
      "</td></tr></tbody></table>".repeat(30) +
      "</body></html>";
    const t0 = performance.now();
    const deepMd = htmlToMarkdown(deepNestedTables);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 1_000, `Expected linear-time nested table conversion (<1000ms), took ${elapsedMs.toFixed(1)}ms`);
    assert.ok(deepMd.includes("DEEP_CELL_TOKEN"), deepMd);
    assert.ok((deepMd.match(/\|/g) ?? []).length >= 100, "Must actually render nested GFM tables (not flattened away)");
  });

  it("blocks all private, loopback, link-local, metadata, multicast, reserved, and IPv4-mapped IPv6 addresses", () => {
    const blocked = [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "10.255.255.254",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.0.1",
      "192.168.255.254",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "[::1]",
      "0:0:0:0:0:0:0:1",
      "100::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "fe80::1%eth0",
      "fec0::1",
      "ff02::1",
      "2001:0:4136:e378:8000:63bf:3fff:fdd2",
      "2002:7f00:0001::1",
      "2002:a9fe:a9fe::1",
      "64:ff9b:1::127.0.0.1",
      "64:ff9b:1::93.184.216.34",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:172.16.0.1",
      "::ffff:192.168.1.1",
      "::ffff:0:127.0.0.1",
      "::ffff:0:169.254.169.254",
      "64:ff9b::127.0.0.1",
      "::127.0.0.1",
      "",
      "not-an-ip",
    ];
    for (const addr of blocked) {
      assert.equal(isBlockedIpAddress(addr), true, `Expected blocked for ${addr}`);
    }

    const allowed = [
      "1.1.1.1",
      "8.8.8.8",
      "93.184.216.34",
      "100.63.255.255",
      "100.128.0.1",
      "172.15.255.255",
      "172.32.0.1",
      "192.167.1.1",
      // 198.18.0.0/15 allowed for transparent/TUN Fake-IP proxies
      "198.18.0.1",
      "198.18.17.183",
      "198.19.255.254",
      "2606:2800:220:1:248:1893:25c8:1946",
      "2002:5db8:d822::1",
      "::ffff:93.184.216.34",
      "::ffff:0:93.184.216.34",
    ];
    for (const addr of allowed) {
      assert.equal(isBlockedIpAddress(addr), false, `Expected allowed for ${addr}`);
    }
  });
});

describe("web-fetch security, address pinning, redirects, streaming limits, and output byte budget", () => {
  it("negotiates Markdown, passes untrusted-content header, and enforces strict formattedText byte budget with long URL and CJK body", async () => {
    let seenHeaders: Record<string, string> = {};
    const longPath = "/docs/" + "segment-".repeat(90) + "end"; // > 700 bytes URL
    const fullUrl = `https://docs.example.test${longPath}`;

    const resMd = await runWebFetch(
      { url: fullUrl },
      {
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
        transportImpl: async (req) => {
          seenHeaders = req.headers;
          return makeMockResponse({
            headers: { "content-type": "text/markdown; charset=utf-8" },
            body: "# Direct Markdown\n\nAccept when x < 10 and y > 0.\n",
          });
        },
      },
    );

    assert.equal(seenHeaders.Accept, "text/markdown, text/plain;q=0.9, text/html;q=0.8, */*;q=0.1");
    assert.equal(seenHeaders["Accept-Encoding"], "identity");
    assert.equal(resMd.status, 200);
    assert.equal(resMd.contentType, "text/markdown");
    assert.equal(resMd.finalUrl, fullUrl);
    assert.equal(resMd.truncated, false);
    assert.ok(resMd.formattedText.includes("Note: Untrusted external web content"), resMd.formattedText);
    assert.ok(resMd.formattedText.includes("# Direct Markdown"), resMd.formattedText);
    assert.ok(resMd.formattedText.includes("Accept when x < 10 and y > 0."), resMd.formattedText);
    // Display URL in header is capped at <= 512 bytes while details.finalUrl preserves the full URL
    const firstLine = resMd.formattedText.split("\n", 1)[0]!;
    assert.ok(firstLine.startsWith("URL: ") && firstLine.endsWith("..."));
    assert.ok(Buffer.byteLength(firstLine.slice(5), "utf8") <= 512);

    // Minimum maxBytes=1024 + >700B finalUrl + large multi-byte Chinese body must strictly satisfy <= 1024 UTF-8 bytes
    const resCapped = await runWebFetch(
      { url: fullUrl, maxBytes: 1024 },
      {
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
        transportImpl: async () =>
          makeMockResponse({
            headers: { "content-type": "text/plain; charset=utf-8" },
            body: "中文技术文档正文测试".repeat(500),
          }),
      },
    );

    assert.equal(resCapped.truncated, true);
    assert.equal(resCapped.finalUrl, fullUrl);
    assert.ok(
      Buffer.byteLength(resCapped.formattedText, "utf8") <= 1024,
      `Expected <= 1024 bytes, got ${Buffer.byteLength(resCapped.formattedText, "utf8")}`,
    );
    assert.ok(!resCapped.formattedText.includes("\uFFFD"), "Must not split multi-byte UTF-8 characters");
    assert.ok(resCapped.formattedText.includes("Note: Untrusted external web content"));
    assert.ok(resCapped.formattedText.endsWith("[Truncated to 1024 bytes]"), resCapped.formattedText);

    // Non-UTF-8 charset decoding (GBK bytes for "中文") + unknown charset fallback + oversized invalid URL truncation
    const gbkBytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // "中文" in GBK
    const gbkRes = await runWebFetch(
      { url: "https://gbk.example.test/doc" },
      {
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
        transportImpl: async () =>
          makeMockResponse({
            headers: { "content-type": "text/plain; charset=gbk" },
            body: [gbkBytes],
          }),
      },
    );
    assert.ok(gbkRes.formattedText.includes("中文"), gbkRes.formattedText);

    const unknownCharsetRes = await runWebFetch(
      { url: "https://charset.example.test/doc" },
      {
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
        transportImpl: async () =>
          makeMockResponse({
            headers: { "content-type": 'text/plain; charset="x-nonexistent-encoding"' },
            body: "UTF-8 fallback ok",
          }),
      },
    );
    assert.ok(unknownCharsetRes.formattedText.includes("UTF-8 fallback ok"));

    await assert.rejects(
      () => runWebFetch({ url: "not-a-url-" + "x".repeat(5000) }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Invalid web_fetch URL/);
        assert.ok(err.message.length < 300, `Error message should truncate long URL, got len=${err.message.length}`);
        return true;
      },
    );
  });

  it("binds each hop transport request strictly to the validated resolvedAddress (plus full resolvedAddresses list) and verifies real HTTP/TLS SNI pinning without second DNS lookup", async () => {
    // 1) Multi-hop binding check via runWebFetch (including dual-stack validated list forwarding)
    const dnsCalls: string[] = [];
    const seenTransportCalls: Array<{
      hostname: string;
      protocol: string;
      resolvedAddress: ResolvedHostAddress;
      resolvedAddresses?: ResolvedHostAddress[];
    }> = [];

    const dnsTable: Record<string, ResolvedHostAddress[]> = {
      "hop1.example.test": [
        { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
        { address: "93.184.216.34", family: 4 },
      ],
      "hop2.example.test": [{ address: "93.184.216.34", family: 4 }],
    };

    const res = await runWebFetch(
      { url: "https://hop1.example.test/start" },
      {
        lookupImpl: async (hostname) => {
          dnsCalls.push(hostname);
          return dnsTable[hostname] ?? [];
        },
        transportImpl: async (req) => {
          seenTransportCalls.push({
            hostname: req.url.hostname,
            protocol: req.url.protocol,
            resolvedAddress: req.resolvedAddress,
            resolvedAddresses: req.resolvedAddresses,
          });
          if (req.url.hostname === "hop1.example.test") {
            return makeMockResponse({
              status: 302,
              statusText: "Found",
              headers: { location: "https://hop2.example.test/final" },
              body: "redirecting...",
            });
          }
          return makeMockResponse({
            status: 200,
            headers: { "content-type": "text/plain" },
            body: "Pinned hop 2 body",
          });
        },
      },
    );

    assert.deepEqual(dnsCalls, ["hop1.example.test", "hop2.example.test"]);
    assert.deepEqual(seenTransportCalls, [
      {
        hostname: "hop1.example.test",
        protocol: "https:",
        resolvedAddress: { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
        resolvedAddresses: [
          { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
          { address: "93.184.216.34", family: 4 },
        ],
      },
      {
        hostname: "hop2.example.test",
        protocol: "https:",
        resolvedAddress: { address: "93.184.216.34", family: 4 },
        resolvedAddresses: [{ address: "93.184.216.34", family: 4 }],
      },
    ]);
    assert.equal(res.finalUrl, "https://hop2.example.test/final");
    assert.ok(res.formattedText.includes("Pinned hop 2 body"));

    // 2) Real createPinnedHttpTransport() against local HTTP server using an unresolvable hostname:
    // proves socket connects strictly to resolvedAddress without OS DNS lookup AND preserves Host header.
    let seenHostHeader = "";
    const localHttp = await startLocalHttpServer((req, serverRes) => {
      seenHostHeader = String(req.headers.host ?? "");
      serverRes.writeHead(200, { "content-type": "text/plain" });
      serverRes.end("PINNED_TCP_OK");
    });

    // 3) Real createPinnedHttpTransport() against local TLS server checking SNI servername:
    // proves HTTPS connects to pinned IP while sending original domain as TLS SNI!
    let seenSni = "";
    const tlsServer = createTlsServer({
      SNICallback(servername, cb) {
        seenSni = servername;
        cb(new Error("expected-sni-captured"));
      },
    });
    await new Promise<void>((resolve, reject) => {
      tlsServer.once("error", reject);
      tlsServer.listen(0, "127.0.0.1", () => resolve());
    });
    const tlsPort = (tlsServer.address() as AddressInfo).port;

    try {
      const transport = createPinnedHttpTransport();
      const httpResp = await transport({
        url: new URL(`http://nonexistent-pinned.invalid:${localHttp.port}/check`),
        resolvedAddress: { address: "127.0.0.1", family: 4 },
        headers: { Accept: "text/plain" },
        signal: AbortSignal.timeout(5_000),
        maxRawBytes: MAX_FETCH_RAW_BYTES,
      });
      assert.equal(httpResp.status, 200);
      const chunks: Buffer[] = [];
      for await (const c of httpResp.body) chunks.push(Buffer.from(c));
      assert.equal(Buffer.concat(chunks).toString("utf8"), "PINNED_TCP_OK");
      assert.equal(seenHostHeader, `nonexistent-pinned.invalid:${localHttp.port}`);

      // Dual-stack Happy Eyeballs fallback across pre-validated resolvedAddresses (::1 refused on IPv4-only server -> falls back to 127.0.0.1)
      const dualResp = await transport({
        url: new URL(`http://dualstack-pinned.invalid:${localHttp.port}/check`),
        resolvedAddress: { address: "::1", family: 6 },
        resolvedAddresses: [
          { address: "::1", family: 6 },
          { address: "127.0.0.1", family: 4 },
        ],
        headers: { Accept: "text/plain" },
        signal: AbortSignal.timeout(5_000),
        maxRawBytes: MAX_FETCH_RAW_BYTES,
      });
      assert.equal(dualResp.status, 200);
      const dualChunks: Buffer[] = [];
      for await (const c of dualResp.body) dualChunks.push(Buffer.from(c));
      assert.equal(Buffer.concat(dualChunks).toString("utf8"), "PINNED_TCP_OK");
      assert.equal(seenHostHeader, `dualstack-pinned.invalid:${localHttp.port}`);

      await assert.rejects(() =>
        transport({
          url: new URL(`https://sni-pinned.invalid:${tlsPort}/`),
          resolvedAddress: { address: "127.0.0.1", family: 4 },
          headers: { Accept: "text/plain" },
          signal: AbortSignal.timeout(5_000),
          maxRawBytes: MAX_FETCH_RAW_BYTES,
        }),
      );
      assert.equal(seenSni, "sni-pinned.invalid");
    } finally {
      await localHttp.close();
      await new Promise<void>((resolve) => {
        tlsServer.close(() => resolve());
      });
    }
  });

  it("blocks invalid protocols, embedded credentials, literal/resolved private IPs, mixed DNS answers, SSRF redirects, and >5 redirects", async () => {
    let transportCalls = 0;
    const neverCalledTransport = async () => {
      transportCalls += 1;
      return makeMockResponse({ body: "should never run" });
    };

    // Invalid protocol & credentials & literal private/loopback/localhost
    await assert.rejects(
      () => runWebFetch({ url: "file:///etc/passwd" }, { transportImpl: neverCalledTransport }),
      /only http: and https: are allowed/,
    );
    await assert.rejects(
      () => runWebFetch({ url: "http://user:pass@example.com/secret" }, { transportImpl: neverCalledTransport }),
      /embedded credentials/,
    );
    for (const url of [
      "http://127.0.0.1/admin",
      "http://[::1]/admin",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/",
      "http://localhost/secret",
      "http://api.localhost/secret",
    ]) {
      await assert.rejects(
        () => runWebFetch({ url }, { transportImpl: neverCalledTransport }),
        /blocked/,
      );
    }

    // DNS resolving to private/mapped/mixed addresses must reject BEFORE transport
    for (const records of [
      [{ address: "10.0.0.2", family: 4 as const }],
      [{ address: "172.16.0.5", family: 4 as const }],
      [{ address: "192.168.1.9", family: 4 as const }],
      [{ address: "169.254.169.254", family: 4 as const }],
      [{ address: "::1", family: 6 as const }],
      [{ address: "fc00::1", family: 6 as const }],
      [{ address: "fe80::1", family: 6 as const }],
      [{ address: "::ffff:127.0.0.1", family: 6 as const }],
      [
        { address: "93.184.216.34", family: 4 as const },
        { address: "127.0.0.1", family: 4 as const },
      ],
    ]) {
      await assert.rejects(
        () =>
          runWebFetch(
            { url: "https://evil.example.test/" },
            { lookupImpl: async () => records, transportImpl: neverCalledTransport },
          ),
        /blocked restricted IP address/,
      );
    }
    assert.equal(transportCalls, 0, "Transport must never be called when URL or DNS validation fails");

    // 302 redirect to loopback/private host must abort redirect response and reject before connecting to target
    let redirectAborted = false;
    let seenRedirectTargets: string[] = [];
    await assert.rejects(
      () =>
        runWebFetch(
          { url: "https://public.example.test/start" },
          {
            lookupImpl: async (host) =>
              host === "public.example.test"
                ? [{ address: "93.184.216.34", family: 4 }]
                : [{ address: "10.0.0.5", family: 4 }],
            transportImpl: async (req) => {
              seenRedirectTargets.push(req.url.toString());
              return makeMockResponse({
                status: 302,
                headers: { location: "http://127.0.0.1:8080/internal" },
                onAbort: () => {
                  redirectAborted = true;
                },
              });
            },
          },
        ),
      /blocked private or restricted IP address/,
    );
    assert.equal(redirectAborted, true);
    assert.deepEqual(seenRedirectTargets, ["https://public.example.test/start"]);

    // Redirect to private DNS target also blocked
    seenRedirectTargets = [];
    await assert.rejects(
      () =>
        runWebFetch(
          { url: "https://public.example.test/start" },
          {
            lookupImpl: async (host) =>
              host === "public.example.test"
                ? [{ address: "93.184.216.34", family: 4 }]
                : [{ address: "10.0.0.5", family: 4 }],
            transportImpl: async (req) => {
              seenRedirectTargets.push(req.url.toString());
              return makeMockResponse({
                status: 302,
                headers: { location: "https://internal-corp.example.test/secret" },
              });
            },
          },
        ),
      /blocked restricted IP address/,
    );
    assert.deepEqual(seenRedirectTargets, ["https://public.example.test/start"]);

    // Redirect count boundary: 5 redirects succeed, 6th redirect fails
    const ok5 = await runWebFetch(
      { url: "https://chain.example.test/0" },
      {
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
        transportImpl: async (req) => {
          const n = Number.parseInt(req.url.pathname.slice(1), 10);
          if (n < 5) {
            return makeMockResponse({ status: 302, headers: { location: `/${n + 1}` } });
          }
          return makeMockResponse({ headers: { "content-type": "text/plain" }, body: "reached-5" });
        },
      },
    );
    assert.equal(ok5.finalUrl, "https://chain.example.test/5");
    assert.ok(ok5.formattedText.includes("reached-5"));

    await assert.rejects(
      () =>
        runWebFetch(
          { url: "https://chain.example.test/0" },
          {
            lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
            transportImpl: async (req) => {
              const n = Number.parseInt(req.url.pathname.slice(1), 10);
              return makeMockResponse({ status: 302, headers: { location: `/${n + 1}` } });
            },
          },
        ),
      /exceeded maximum redirects \(5\)/,
    );
  });

  it("enforces raw 2 MiB streaming cap, rejects binary MIME/non-2xx/non-identity encoding, and classifies timeout vs AbortSignal", async () => {
    assert.equal(MAX_FETCH_RAW_BYTES, 2 * 1024 * 1024);

    // 1) Content-Length pre-check & streaming chunk overflow both abort transport
    let clAborted = false;
    await assert.rejects(
      () =>
        runWebFetch(
          { url: "https://big.example.test/cl" },
          {
            lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
            maxRawBytes: 1024,
            transportImpl: async () =>
              makeMockResponse({
                headers: { "content-type": "text/plain", "content-length": "2048" },
                body: "x",
                onAbort: () => {
                  clAborted = true;
                },
              }),
          },
        ),
      /exceeded maximum raw size/,
    );
    assert.equal(clAborted, true);

    let streamAborted = false;
    let yieldedChunks = 0;
    await assert.rejects(
      () =>
        runWebFetch(
          { url: "https://big.example.test/stream" },
          {
            lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
            maxRawBytes: 1024,
            transportImpl: async () => ({
              status: 200,
              statusText: "OK",
              headers: { "content-type": "text/plain" },
              body: {
                async *[Symbol.asyncIterator]() {
                  for (let i = 0; i < 10; i += 1) {
                    yieldedChunks += 1;
                    yield Buffer.alloc(400, 0x61);
                  }
                },
              },
              abort: () => {
                streamAborted = true;
              },
            }),
          },
        ),
      /exceeded maximum raw size/,
    );
    assert.equal(streamAborted, true);
    assert.equal(yieldedChunks, 3, "Must abort stream immediately on the chunk that crosses maxRawBytes");

    // 2) Binary MIME and non-identity Content-Encoding rejected
    for (const mime of ["image/png", "application/pdf", "application/octet-stream", ""]) {
      let aborted = false;
      await assert.rejects(
        () =>
          runWebFetch(
            { url: "https://bin.example.test/file" },
            {
              lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
              transportImpl: async () =>
                makeMockResponse({
                  headers: mime ? { "content-type": mime } : {},
                  body: "binary",
                  onAbort: () => {
                    aborted = true;
                  },
                }),
            },
          ),
        /unsupported Content-Type/,
      );
      assert.equal(aborted, true);
    }

    await assert.rejects(
      () =>
        runWebFetch(
          { url: "https://gz.example.test/file" },
          {
            lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
            transportImpl: async () =>
              makeMockResponse({
                headers: { "content-type": "text/plain", "content-encoding": "gzip" },
                body: "compressed",
              }),
          },
        ),
      /unsupported Content-Encoding/,
    );

    // 3) Non-2xx reports status only without echoing HTML body
    await assert.rejects(
      () =>
        runWebFetch(
          { url: "https://err.example.test/404" },
          {
            lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
            transportImpl: async () =>
              makeMockResponse({
                status: 404,
                statusText: "Not Found",
                headers: { "content-type": "text/html" },
                body: "<html><body>SECRET_ERROR_HTML_BODY</body></html>",
              }),
          },
        ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /HTTP 404 Not Found/);
        assert.ok(!err.message.includes("SECRET_ERROR_HTML_BODY"));
        return true;
      },
    );

    // 4) Stalled response body -> timeout vs AbortSignal classification
    const makeStalledTransport = (): ((req: WebFetchTransportRequest) => Promise<WebFetchTransportResponse>) =>
      async (req) => ({
        status: 200,
        statusText: "OK",
        headers: { "content-type": "text/plain" },
        body: {
          async *[Symbol.asyncIterator]() {
            yield Buffer.from("partial");
            await new Promise<void>((_, reject) => {
              if (req.signal.aborted) {
                reject(new Error("aborted"));
                return;
              }
              req.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
          },
        },
        abort: () => {},
      });

    await assert.rejects(
      () =>
        runWebFetch(
          { url: "https://slow.example.test/body" },
          {
            lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
            transportImpl: makeStalledTransport(),
            timeoutMs: 100,
          },
        ),
      /web_fetch timed out/,
    );

    const controller = new AbortController();
    const abortPromise = runWebFetch(
      { url: "https://slow.example.test/abort" },
      {
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
        transportImpl: makeStalledTransport(),
        timeoutMs: 10_000,
        signal: controller.signal,
      },
    );
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(() => abortPromise, /web_fetch aborted/);

    // 5) Real createPinnedHttpTransport() timeout & AbortSignal against a stalled local HTTP server
    const stalledResponses: ServerResponse[] = [];
    const stalledServer = await startLocalHttpServer((_req, serverRes) => {
      serverRes.writeHead(200, { "content-type": "text/plain" });
      serverRes.write("partial-");
      stalledResponses.push(serverRes);
    });
    try {
      const pinned = createPinnedHttpTransport();
      const pinnedToLocal = (req: WebFetchTransportRequest) =>
        pinned({
          ...req,
          url: new URL(`http://stalled.invalid:${stalledServer.port}${req.url.pathname}`),
          resolvedAddress: { address: "127.0.0.1", family: 4 },
          resolvedAddresses: [{ address: "127.0.0.1", family: 4 }],
        });

      await assert.rejects(
        () =>
          runWebFetch(
            { url: "http://stalled.invalid/timeout" },
            {
              lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
              transportImpl: pinnedToLocal,
              timeoutMs: 120,
            },
          ),
        /web_fetch timed out/,
      );

      const pinnedAbort = new AbortController();
      const pinnedAbortPromise = runWebFetch(
        { url: "http://stalled.invalid/abort" },
        {
          lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
          transportImpl: pinnedToLocal,
          timeoutMs: 10_000,
          signal: pinnedAbort.signal,
        },
      );
      setTimeout(() => pinnedAbort.abort(), 60);
      await assert.rejects(() => pinnedAbortPromise, /web_fetch aborted/);
    } finally {
      for (const r of stalledResponses) {
        try {
          r.destroy();
        } catch {
          // Ignore.
        }
      }
      await stalledServer.close();
    }

    // 6) Hung DNS lookup also respects timeoutMs
    await assert.rejects(
      () =>
        runWebFetch(
          { url: "https://hung-dns.example.test/" },
          {
            lookupImpl: () => new Promise<ResolvedHostAddress[]>(() => {}),
            transportImpl: makeStalledTransport(),
            timeoutMs: 100,
          },
        ),
      /web_fetch timed out/,
    );
  });
});
