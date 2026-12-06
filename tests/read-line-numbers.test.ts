import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  addLineNumbersToReadText,
  formatReadToolResult,
  registerReadLineNumbers,
  type ReadToolResultEventLike,
} from "../extensions/lib/read-line-numbers.ts";

describe("addLineNumbersToReadText", () => {
  it("numbers multi-line content starting at line 1 and preserves indentation and CRLF", () => {
    const input = "export const a = 1;\n  const b = 2;\r\n\nreturn a + b;";
    assert.equal(
      addLineNumbersToReadText(input, 1),
      "1: export const a = 1;\n2:   const b = 2;\r\n3: \n4: return a + b;",
    );
  });

  it("honors explicit positive integer and fractional startLine and falls back to 1 on invalid values", () => {
    assert.equal(addLineNumbersToReadText("alpha\nbeta", 25), "25: alpha\n26: beta");
    assert.equal(addLineNumbersToReadText("alpha\nbeta", 25.9), "25: alpha\n26: beta");
    assert.equal(addLineNumbersToReadText("alpha\nbeta", 0), "1: alpha\n2: beta");
    assert.equal(addLineNumbersToReadText("alpha\nbeta", -3), "1: alpha\n2: beta");
    assert.equal(addLineNumbersToReadText("alpha\nbeta", Number.NaN), "1: alpha\n2: beta");
    assert.equal(addLineNumbersToReadText("alpha\nbeta", Number.POSITIVE_INFINITY), "1: alpha\n2: beta");
  });

  it("preserves trailing line-limit truncation notice without numbering it", () => {
    const raw =
      "line one\nline two\n\n[Showing lines 1-2000 of 5000. Use offset=2001 to continue.]";
    assert.equal(
      addLineNumbersToReadText(raw, 1),
      "1: line one\n2: line two\n\n[Showing lines 1-2000 of 5000. Use offset=2001 to continue.]",
    );
  });

  it("preserves trailing byte-limit truncation notice without numbering it", () => {
    const raw =
      "chunk a\nchunk b\n\n[Showing lines 10-20 of 500 (50KB limit). Use offset=21 to continue.]";
    assert.equal(
      addLineNumbersToReadText(raw, 10),
      "10: chunk a\n11: chunk b\n\n[Showing lines 10-20 of 500 (50KB limit). Use offset=21 to continue.]",
    );
  });

  it("preserves trailing user-limit continuation notice without numbering it", () => {
    const raw = "third\nfourth\n\n[42 more lines in file. Use offset=21 to continue.]";
    assert.equal(
      addLineNumbersToReadText(raw, 19),
      "19: third\n20: fourth\n\n[42 more lines in file. Use offset=21 to continue.]",
    );
  });

  it("returns empty string and notice-only string untouched", () => {
    assert.equal(addLineNumbersToReadText("", 1), "");
    const noticeOnly = "\n\n[5 more lines in file. Use offset=6 to continue.]";
    assert.equal(addLineNumbersToReadText(noticeOnly, 1), noticeOnly);
  });
});

describe("formatReadToolResult", () => {
  it("formats valid read text results using input.offset and returns content only", () => {
    const event: ReadToolResultEventLike = {
      toolName: "read",
      isError: false,
      input: { path: "src/app.ts", offset: 12, limit: 2 },
      content: [{ type: "text", text: "foo()\nbar()\n\n[8 more lines in file. Use offset=14 to continue.]" }],
      details: { truncation: { truncated: false, firstLineExceedsLimit: false } },
    };

    const result = formatReadToolResult(event);
    assert.deepEqual(result, {
      content: [
        {
          type: "text",
          text: "12: foo()\n13: bar()\n\n[8 more lines in file. Use offset=14 to continue.]",
        },
      ],
    });
    assert.deepEqual(Object.keys(result!), ["content"]);
  });

  it("falls back to line 1 when offset is missing, non-numeric, or < 1", () => {
    for (const offset of [undefined, "5", 0, -2, Number.NaN]) {
      const result = formatReadToolResult({
        toolName: "read",
        isError: false,
        input: { path: "a.ts", offset },
        content: [{ type: "text", text: "first\nsecond" }],
      });
      assert.deepEqual(result, {
        content: [{ type: "text", text: "1: first\n2: second" }],
      });
    }
  });

  it("passes through non-read tools, errors, empty text, image results, and firstLineExceedsLimit untouched", () => {
    const passthroughCases: ReadToolResultEventLike[] = [
      {
        toolName: "bash",
        isError: false,
        content: [{ type: "text", text: "hello" }],
      },
      {
        toolName: "read",
        isError: true,
        content: [{ type: "text", text: "ENOENT: no such file" }],
      },
      {
        toolName: "read",
        isError: false,
        content: [{ type: "text", text: "" }],
      },
      {
        toolName: "read",
        isError: false,
        content: [
          { type: "text", text: "Read image file [image/png]" },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
      },
      {
        toolName: "read",
        isError: false,
        content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
      },
      {
        toolName: "read",
        isError: false,
        input: { path: "minified.js", offset: 1 },
        content: [{ type: "text", text: "[Line 1 is 80KB, exceeds 50KB limit. Use bash: sed -n '1p' minified.js | head -c 50KB]" }],
        details: { truncation: { truncated: true, firstLineExceedsLimit: true } },
      },
    ];

    for (const ev of passthroughCases) {
      assert.equal(formatReadToolResult(ev), undefined);
    }
  });
});

describe("registerReadLineNumbers", () => {
  it("registers a tool_result hook that returns only { content } without clobbering details", () => {
    let registeredEvent = "";
    let handler: ((event: unknown) => unknown) | undefined;

    const fakePi = {
      on(name: string, fn: (event: unknown) => unknown) {
        registeredEvent = name;
        handler = fn;
      },
    } as unknown as ExtensionAPI;

    registerReadLineNumbers(fakePi);
    assert.equal(registeredEvent, "tool_result");
    assert.equal(typeof handler, "function");

    const transformed = handler!({
      toolName: "read",
      isError: false,
      input: { path: "demo.ts", offset: 5 },
      content: [{ type: "text", text: "alpha\nbeta" }],
      details: { truncation: { truncated: true, firstLineExceedsLimit: false } },
    }) as Record<string, unknown>;

    assert.deepEqual(transformed, {
      content: [{ type: "text", text: "5: alpha\n6: beta" }],
    });
    assert.equal("details" in transformed, false);
    assert.equal("structuredContent" in transformed, false);
  });
});
