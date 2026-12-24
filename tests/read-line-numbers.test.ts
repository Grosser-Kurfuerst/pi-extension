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

  it("drops trailing EOF newline terminator without inventing an extra line number", () => {
    assert.equal(addLineNumbersToReadText('{"value":42}\n', 1, { noticeMode: "none" }), '1: {"value":42}');
    assert.equal(addLineNumbersToReadText("one\n\nthree\nfour\n", 1, { noticeMode: "none" }), "1: one\n2: \n3: three\n4: four");
    assert.equal(addLineNumbersToReadText("a\n\n", 1, { noticeMode: "none" }), "1: a\n2: ");
    assert.equal(addLineNumbersToReadText("\n", 1, { noticeMode: "none" }), "1: ");
  });

  it("numbers blank lines selected by pagination, including a single blank line with empty body", () => {
    // offset: 2, limit: 1 on "one\n\nthree\nfour\n" produces body="" + notice
    const singleBlank = "\n\n[3 more lines in file. Use offset=3 to continue.]";
    assert.equal(
      addLineNumbersToReadText(singleBlank, 2, { noticeMode: "more-lines" }),
      "2: \n\n[3 more lines in file. Use offset=3 to continue.]",
    );

    // offset: 1, limit: 2 on "one\n\nthree\nfour\n" produces body="one\n" + notice
    const trailingBlankSelected = "one\n\n\n[3 more lines in file. Use offset=3 to continue.]";
    assert.equal(
      addLineNumbersToReadText(trailingBlankSelected, 1, { noticeMode: "more-lines" }),
      "1: one\n2: \n\n[3 more lines in file. Use offset=3 to continue.]",
    );

    // limit: 0 explicitly selects zero lines
    assert.equal(
      addLineNumbersToReadText(singleBlank, 2, { noticeMode: "more-lines", emptySelection: true }),
      singleBlank,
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

  it("preserves trailing line-limit and byte-limit (50.0KB) truncation notices without numbering them", () => {
    const lineLimited =
      "line one\nline two\n\n[Showing lines 1-2000 of 5000. Use offset=2001 to continue.]";
    assert.equal(
      addLineNumbersToReadText(lineLimited, 1, { noticeMode: "truncation" }),
      "1: line one\n2: line two\n\n[Showing lines 1-2000 of 5000. Use offset=2001 to continue.]",
    );

    const byteLimited =
      "chunk a\nchunk b\n\n[Showing lines 10-20 of 500 (50.0KB limit). Use offset=21 to continue.]";
    assert.equal(
      addLineNumbersToReadText(byteLimited, 10, { noticeMode: "truncation" }),
      "10: chunk a\n11: chunk b\n\n[Showing lines 10-20 of 500 (50.0KB limit). Use offset=21 to continue.]",
    );
  });

  it("numbers literal notice-like lines when noticeMode is none (full untruncated read)", () => {
    const transcript =
      "header\n\n[Showing lines 1-2 of 8. Use offset=3 to continue.]\n";
    assert.equal(
      addLineNumbersToReadText(transcript, 1, { noticeMode: "none" }),
      "1: header\n2: \n3: [Showing lines 1-2 of 8. Use offset=3 to continue.]",
    );
  });

  it("returns empty string untouched", () => {
    assert.equal(addLineNumbersToReadText("", 1), "");
  });
});

describe("formatReadToolResult", () => {
  it("formats valid read text results using input.offset and returns content only", () => {
    const event: ReadToolResultEventLike = {
      toolCallId: "call_1",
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

  it("uses noticeMode based on host truncation state and input.limit", () => {
    // Full read without limit & not truncated -> literal notice text at EOF must still be numbered
    const fullTranscript = formatReadToolResult({
      toolCallId: "call_full",
      toolName: "read",
      isError: false,
      input: { path: "transcript.txt" },
      content: [{ type: "text", text: "header\n\n[Showing lines 1-2 of 8. Use offset=3 to continue.]\n" }],
    });
    assert.deepEqual(fullTranscript, {
      content: [
        {
          type: "text",
          text: "1: header\n2: \n3: [Showing lines 1-2 of 8. Use offset=3 to continue.]",
        },
      ],
    });

    // Paginated read (limit=1) landing on a blank line -> must number line 2 and preserve notice
    const blankPage = formatReadToolResult({
      toolCallId: "call_blank",
      toolName: "read",
      isError: false,
      input: { path: "blank.txt", offset: 2, limit: 1 },
      content: [{ type: "text", text: "\n\n[3 more lines in file. Use offset=3 to continue.]" }],
    });
    assert.deepEqual(blankPage, {
      content: [
        {
          type: "text",
          text: "2: \n\n[3 more lines in file. Use offset=3 to continue.]",
        },
      ],
    });

    // Paginated read with limit=0 selects zero lines -> pass through unchanged
    const zeroLimit = formatReadToolResult({
      toolCallId: "call_zero",
      toolName: "read",
      isError: false,
      input: { path: "blank.txt", offset: 1, limit: 0 },
      content: [{ type: "text", text: "\n\n[4 more lines in file. Use offset=1 to continue.]" }],
    });
    assert.equal(zeroLimit, undefined);
  });

  it("falls back to line 1 when offset is missing, non-numeric, or < 1", () => {
    for (const offset of [undefined, "5", 0, -2, Number.NaN]) {
      const result = formatReadToolResult({
        toolCallId: "call_offset",
        toolName: "read",
        isError: false,
        input: { path: "a.ts", offset },
        content: [{ type: "text", text: "first\nsecond\n" }],
      });
      assert.deepEqual(result, {
        content: [{ type: "text", text: "1: first\n2: second" }],
      });
    }
  });

  it("skips programmatic nested calls (parentToolCallId or slash toolCallId) so codemode keeps raw text", () => {
    const withParentId = formatReadToolResult({
      toolCallId: "cm_1/0",
      parentToolCallId: "cm_1",
      toolName: "read",
      isError: false,
      input: { path: "demo.json" },
      content: [{ type: "text", text: '{"value":42}\n' }],
    });
    assert.equal(withParentId, undefined);

    const withSlashOnly = formatReadToolResult({
      toolCallId: "cm_1/0",
      toolName: "read",
      isError: false,
      input: { path: "demo.json" },
      content: [{ type: "text", text: '{"value":42}\n' }],
    });
    assert.equal(withSlashOnly, undefined);
  });

  it("passes through non-read tools, errors, empty text, images, image-omitted diagnostics, and firstLineExceedsLimit untouched", () => {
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
        input: { path: "bad.bmp" },
        content: [
          {
            type: "text",
            text: "Read image file [image/bmp]\n[Image omitted: could not be converted to a supported inline image format.]",
          },
        ],
        details: undefined,
      },
      {
        toolName: "read",
        isError: false,
        input: { path: "bad.bmp" },
        content: [
          {
            type: "text",
            text: "Read image file bad.bmp [image/bmp]\n[Image omitted: could not be converted to a supported inline image format.]",
          },
        ],
        details: undefined,
      },
      {
        toolName: "read",
        isError: false,
        input: { path: "assets/my [1] photo.png" },
        content: [
          {
            type: "text",
            text: "Read image file assets/my [1] photo.png [image/png]\n[Image omitted: could not be resized below the inline image size limit.]",
          },
        ],
        details: undefined,
      },
      {
        toolName: "read",
        isError: false,
        input: { path: "huge.png" },
        content: [
          {
            type: "text",
            text: "Read image file [image/png]\n[Image omitted: could not be resized below the inline image size limit.]",
          },
        ],
        details: undefined,
      },
      {
        toolName: "read",
        isError: false,
        input: { path: "minified.js", offset: 1 },
        content: [{ type: "text", text: "[Line 1 is 80.0KB, exceeds 50.0KB limit. Use bash: sed -n '1p' minified.js | head -c 50.0KB]" }],
        details: { truncation: { truncated: true, firstLineExceedsLimit: true } },
      },
    ];

    for (const ev of passthroughCases) {
      assert.equal(formatReadToolResult(ev), undefined);
    }

    // Normal text files that merely resemble an image diagnostic (extra lines or non-omitted line 2) must still be numbered.
    const normalTextWithSimilarPrefix = formatReadToolResult({
      toolCallId: "call_not_diag",
      toolName: "read",
      isError: false,
      input: { path: "notes.txt" },
      content: [
        {
          type: "text",
          text: "Read image file bad.bmp [image/bmp]\n[Image omitted: note]\nextra line\n",
        },
      ],
      details: undefined,
    });
    assert.deepEqual(normalTextWithSimilarPrefix, {
      content: [
        {
          type: "text",
          text: "1: Read image file bad.bmp [image/bmp]\n2: [Image omitted: note]\n3: extra line",
        },
      ],
    });

    const nonOmittedSecondLine = formatReadToolResult({
      toolCallId: "call_not_diag_2",
      toolName: "read",
      isError: false,
      input: { path: "notes2.txt" },
      content: [
        {
          type: "text",
          text: "Read image file bad.bmp [image/bmp]\nsecond line",
        },
      ],
      details: undefined,
    });
    assert.deepEqual(nonOmittedSecondLine, {
      content: [
        {
          type: "text",
          text: "1: Read image file bad.bmp [image/bmp]\n2: second line",
        },
      ],
    });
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
      toolCallId: "call_read_1",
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
