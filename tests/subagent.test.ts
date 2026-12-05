import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  loadAgentDefinitions,
  parseAgentMarkdown,
  resolveAgentDir,
  resolveSubagentModelAndThinking,
  SUBAGENT_READONLY_TOOLS,
} from "../extensions/lib/agent-loader.ts";
import {
  createSubagentStreamCollector,
  JsonlLineSplitter,
  validateReviewerVerdict,
} from "../extensions/lib/jsonl-parser.ts";

describe("agent-loader discovery, frontmatter sanitization, and model resolution", () => {
  it("expands literal '~' and '~/' in PI_CODING_AGENT_DIR", () => {
    const fakeHome = "/tmp/pi-fake-home";
    assert.equal(
      resolveAgentDir({ HOME: fakeHome, PI_CODING_AGENT_DIR: "~/custom-agent" }),
      path.join(fakeHome, "custom-agent"),
    );
    assert.equal(resolveAgentDir({ HOME: fakeHome, PI_CODING_AGENT_DIR: "~" }), fakeHome);
    assert.equal(
      resolveAgentDir({ HOME: fakeHome }),
      path.join(fakeHome, ".pi", "agent"),
    );
  });

  it("loads symlinked agent markdown definitions from <agentDir>/agents", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agent-loader-"));
    try {
      const srcDir = path.join(tmp, "src-agents");
      const agentDir = path.join(tmp, "agent-home");
      await mkdir(srcDir, { recursive: true });
      await mkdir(path.join(agentDir, "agents"), { recursive: true });

      const reviewerSrc = path.join(srcDir, "reviewer.md");
      const explorerSrc = path.join(srcDir, "explorer.md");
      await writeFile(
        reviewerSrc,
        `---\nname: reviewer\ndescription: Code reviewer\ntools: read, grep, glob, bash, git_read\nmodel: "@default"\n---\nReview carefully.\n`,
        "utf8",
      );
      await writeFile(
        explorerSrc,
        `---\nname: explorer\ndescription: Code explorer\n---\nExplore carefully.\n`,
        "utf8",
      );

      await symlink(reviewerSrc, path.join(agentDir, "agents", "reviewer.md"));
      await symlink(explorerSrc, path.join(agentDir, "agents", "explorer.md"));

      const loaded = loadAgentDefinitions(agentDir);
      assert.equal(loaded.size, 2);

      const reviewer = loaded.get("reviewer");
      assert.ok(reviewer);
      // glob -> find, bash stripped
      assert.deepEqual(reviewer.tools, ["read", "grep", "find", "git_read"]);
      assert.equal(reviewer.model, "@default");
      assert.equal(reviewer.systemPrompt, "Review carefully.");

      const explorer = loaded.get("explorer");
      assert.ok(explorer);
      // omitted tools -> all 5 default readonly tools
      assert.deepEqual(explorer.tools, [...SUBAGENT_READONLY_TOOLS]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("sanitizes tools strictly and throws when explicit tools become empty", () => {
    const mixed = parseAgentMarkdown(
      `---\nname: mixed\ntools: bash, edit, write, web_search, subagent, glob, read, find, unknown_tool\n---\nPrompt body`,
      "/tmp/mixed.md",
    );
    // glob maps to find and deduplicates preserving order
    assert.deepEqual(mixed.tools, ["find", "read"]);

    const listStyle = parseAgentMarkdown(
      `---\nname: yaml-list\ntools:\n  - read\n  - bash\n  - git_read\n---\nBody`,
      "/tmp/yaml-list.md",
    );
    assert.deepEqual(listStyle.tools, ["read", "git_read"]);

    assert.throws(
      () =>
        parseAgentMarkdown(
          `---\nname: bad\ntools: bash, write\n---\nBody`,
          "/tmp/bad.md",
        ),
      /none are allowed read-only tools/i,
    );

    assert.throws(
      () => parseAgentMarkdown(`---\nname: empty-body\n---\n   \n`, "/tmp/empty.md"),
      /empty system prompt body/i,
    );
  });

  it("resolves model and thinking inheritance and explicit overrides independently", () => {
    const inheritedDef = parseAgentMarkdown(
      `---\nname: reviewer\nmodel: "@default"\n---\nReview body`,
      "/tmp/reviewer.md",
    );

    const inherited1 = resolveSubagentModelAndThinking(
      inheritedDef,
      { provider: "qoder", id: "qoder-team/dfmodel" },
      "low",
    );
    assert.deepEqual(inherited1.cliArgs, [
      "--provider",
      "qoder",
      "--model",
      "qoder-team/dfmodel",
      "--thinking",
      "low",
    ]);
    assert.equal(inherited1.displayModel, "qoder/qoder-team/dfmodel");
    assert.equal(inherited1.requestedThinking, "low");

    const inheritedColon = resolveSubagentModelAndThinking(
      inheritedDef,
      { provider: "custom", id: "ns/v:2" },
      undefined,
    );
    assert.deepEqual(inheritedColon.cliArgs, ["--provider", "custom", "--model", "ns/v:2"]);
    assert.equal(inheritedColon.requestedThinking, undefined);

    const overrideDef = parseAgentMarkdown(
      `---\nname: deep-reviewer\nmodel: "mock/override-model"\nthinking: "high"\n---\nReview body`,
      "/tmp/deep.md",
    );
    const overridden = resolveSubagentModelAndThinking(
      overrideDef,
      { provider: "qoder", id: "qoder-team/dfmodel" },
      "low",
    );
    assert.deepEqual(overridden.cliArgs, ["--model", "mock/override-model", "--thinking", "high"]);
    assert.equal(overridden.displayModel, "mock/override-model");
    assert.equal(overridden.requestedThinking, "high");

    const badThinkingDef = parseAgentMarkdown(
      `---\nname: bad-thinking\nthinking: "turbo"\n---\nReview body`,
      "/tmp/bad-thinking.md",
    );
    assert.throws(
      () => resolveSubagentModelAndThinking(badThinkingDef, undefined, "low"),
      /Invalid thinking level 'turbo'/,
    );
  });
});

describe("jsonl-parser LF splitting, stream collection, and verdict validation", () => {
  it("handles split multi-byte UTF-8 chunks, preserves \\u2028/\\u2029 inside JSON, and counts trailing truncated JSON", () => {
    const splitter = new JsonlLineSplitter();
    const collector = createSubagentStreamCollector();

    // Build a JSON line containing multi-byte Chinese chars and literal U+2028 / U+2029 line separators.
    const msgObj = {
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "NO_BLOCKING_ISSUES\n评审通过\u2028段落\u2029结束" }],
        usage: { input: 120, output: 30, cacheRead: 50, cacheWrite: 0, totalTokens: 200, cost: { total: 0.002 } },
      },
    };
    const fullBuf = Buffer.from(`${JSON.stringify(msgObj)}\n{"type":"agent_settled","aborted":false}\n{"truncated":`, "utf8");

    // Split right in the middle of the 3-byte UTF-8 sequence for "评" (0xE8 0xAF 0x84).
    const utf8Target = Buffer.from("评", "utf8");
    const splitAt = fullBuf.indexOf(utf8Target) + 1;
    assert.ok(splitAt > 1);

    splitter.push(fullBuf.subarray(0, splitAt), (line) => collector.consumeLine(line));
    splitter.push(fullBuf.subarray(splitAt), (line) => collector.consumeLine(line));
    splitter.flush((line) => collector.consumeLine(line));

    const res = collector.getResult();
    assert.equal(res.turns, 1);
    assert.equal(res.finalText, "NO_BLOCKING_ISSUES\n评审通过\u2028段落\u2029结束");
    assert.equal(res.stopReason, "stop");
    assert.equal(res.settled, true);
    assert.equal(res.aborted, false);
    assert.equal(res.parseErrors, 1);
    assert.equal(res.usage.totalTokens, 200);
    assert.equal(res.usage.cost, 0.002);
  });

  it("overwrites finalText unconditionally on later assistant messages and tracks tool counts", () => {
    const collector = createSubagentStreamCollector();
    collector.consumeLine(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "text", text: "NO_BLOCKING_ISSUES (stale pre-tool text)" }],
        },
      }),
    );
    collector.consumeLine(JSON.stringify({ type: "tool_execution_start", toolName: "git_read" }));
    collector.consumeLine(JSON.stringify({ type: "tool_execution_end", toolName: "git_read", isError: true }));
    collector.consumeLine(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [],
        },
      }),
    );

    const res = collector.getResult();
    assert.equal(res.turns, 2);
    assert.equal(res.toolCallCount, 1);
    assert.equal(res.toolErrorCount, 1);
    // Must be overwritten with empty text, not retaining the first turn's text.
    assert.equal(res.finalText, "");
    assert.equal(res.stopReason, "stop");
  });

  it("validates reviewer verdict strictly on the first non-empty line", () => {
    assert.equal(validateReviewerVerdict("NO_BLOCKING_ISSUES"), true);
    assert.equal(validateReviewerVerdict("\n\n  Verdict: NEEDS_FIX  \n\nBlocking findings:\n..."), true);
    assert.equal(validateReviewerVerdict("Here is my review:\nNO_BLOCKING_ISSUES"), false);
    assert.equal(validateReviewerVerdict("Verdict: NEEDS_FIX extra"), false);
    assert.equal(validateReviewerVerdict(""), false);
  });
});
