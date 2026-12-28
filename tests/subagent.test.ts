import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  loadAgentCatalog,
  loadAgentDefinitions,
  parseAgentMarkdown,
  resolveAgentDir,
  resolveSubagentModelAndThinking,
} from "../extensions/lib/agent-loader.ts";
import { SUBAGENT_READONLY_TOOLS } from "../extensions/lib/readonly-guard.ts";
import {
  createSubagentStreamCollector,
  JsonlLineSplitter,
} from "../extensions/lib/jsonl-parser.ts";
import { createRuntimeState } from "../extensions/lib/runtime-state.ts";
import { registerSubagent, type SubagentOptions } from "../extensions/modules/subagent.ts";
import subagentReadonlyEntry from "../extensions/subagent-readonly-entry.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }

  // On Linux (especially in container/PID-namespace environments without a zombie reaper),
  // kill(pid, 0) still succeeds on already-terminated zombie ('Z') processes.
  if (process.platform === "linux") {
    try {
      const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = statText.lastIndexOf(")");
      const procState = closeParen !== -1 ? statText.slice(closeParen + 2).trim()[0] : undefined;
      if (procState === "Z" || procState === "X") {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function waitForFileContent(filePath: string, timeoutMs = 3000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = (await readFile(filePath, "utf8")).trim();
      if (text.length > 0) return text;
    } catch {
      // Wait for child to write pid file.
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function waitForPidDead(pid: number, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(isPidAlive(pid), false, `Expected descendant pid ${pid} to be terminated`);
}

type FakeSubagentTool = {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: Record<string, unknown>,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: Record<string, unknown>; isError?: boolean }>;
};

function createFakeSubagentToolHarness(options: SubagentOptions): FakeSubagentTool {
  const registeredTools: FakeSubagentTool[] = [];

  const fakePi = {
    registerTool(def: any) {
      registeredTools.push(def);
    },
    getThinkingLevel() {
      return "low";
    },
  };

  const state = createRuntimeState();
  registerSubagent(fakePi as any, state, options);
  assert.equal(registeredTools.length, 1, "subagent tool should be registered");
  return registeredTools[0]!;
}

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
      assert.deepEqual(reviewer.tools, ["read", "grep", "find", "git_read"]);
      assert.equal(reviewer.model, "@default");
      assert.equal(reviewer.systemPrompt, "Review carefully.");

      const explorer = loaded.get("explorer");
      assert.ok(explorer);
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

  it("parses timeout in whole seconds within the Node.js timer range", () => {
    const parse = (value: string) => parseAgentMarkdown(`---\ntimeout: ${value}\n---\nReview.`, "reviewer.md");
    assert.equal(parse("2147483").timeoutMs, 2_147_483_000);
    for (const value of ["", "0", "-1", "1.5", "30s", "\n  - 60", "2147484"]) {
      assert.throws(() => parse(value), /reviewer.*timeout/i, value);
    }
  });

  it("isolates invalid sibling agent files so valid agents stay usable while invalid agent returns its own error", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agent-catalog-"));
    try {
      const agentDir = path.join(tmp, "agent-home");
      await mkdir(path.join(agentDir, "agents"), { recursive: true });

      await writeFile(
        path.join(agentDir, "agents", "reviewer.md"),
        `---\nname: reviewer\ntools: read, git_read\n---\nValid reviewer.\n`,
        "utf8",
      );
      await writeFile(
        path.join(agentDir, "agents", "draft.md"),
        `---\nname: draft\ntools: write\n---\nBroken draft.\n`,
        "utf8",
      );

      const catalog = loadAgentCatalog(agentDir);
      assert.ok(catalog.definitions.has("reviewer"));
      assert.equal(catalog.definitions.has("draft"), false);
      assert.ok(catalog.errors.has("draft"));
      assert.match(catalog.errors.get("draft")!.message, /none are allowed read-only tools/i);

      const stub = path.join(tmp, "stub-ok.sh");
      await writeFile(
        stub,
        `#!/usr/bin/env bash
cat >/dev/null
printf '%s\n' '{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"NO_BLOCKING_ISSUES"}]}}'
printf '%s\n' '{"type":"agent_settled","aborted":false}'
`,
        "utf8",
      );
      await chmod(stub, 0o755);

      const tool = createFakeSubagentToolHarness({ piBinary: stub, agentDir });
      const ctx = { cwd: tmp, model: { provider: "mock", id: "m1" }, thinkingLevel: "low" };

      const okRes = await tool.execute("tc-valid", { agent: "reviewer", task: "check" }, undefined, undefined, ctx);
      assert.notEqual(okRes.isError, true);
      assert.equal(okRes.content[0]!.text, "NO_BLOCKING_ISSUES");

      const badRes = await tool.execute("tc-bad", { agent: "draft", task: "check" }, undefined, undefined, ctx);
      assert.equal(badRes.isError, true);
      assert.match(badRes.content[0]!.text, /Failed to load subagent 'draft'.*none are allowed read-only tools/i);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("loads bundled reviewer/explorer when user agents dir is absent, honors user overrides, and surfaces broken user overrides", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-agent-bundled-"));
    try {
      const emptyAgentDir = path.join(tmp, "empty-agent-home");
      await mkdir(emptyAgentDir, { recursive: true });

      // 1) No <agentDir>/agents at all -> bundled reviewer & explorer load cleanly
      const bundledOnly = loadAgentCatalog(emptyAgentDir);
      assert.ok(bundledOnly.definitions.has("reviewer"));
      assert.ok(bundledOnly.definitions.has("explorer"));
      assert.equal(bundledOnly.definitions.get("reviewer")!.timeoutMs, 1_800_000);
      assert.equal(bundledOnly.definitions.get("explorer")!.timeoutMs, undefined);
      assert.match(bundledOnly.definitions.get("reviewer")!.systemPrompt, /implementation_reviewer/);
      assert.match(bundledOnly.definitions.get("explorer")!.systemPrompt, /explorer/);

      // 2) User override replaces bundled explorer; broken user reviewer surfaces its error instead of silently falling back
      await mkdir(path.join(emptyAgentDir, "agents"), { recursive: true });
      await writeFile(
        path.join(emptyAgentDir, "agents", "explorer.md"),
        `---\nname: explorer\ntools: read, grep\n---\nUSER_CUSTOM_EXPLORER_PROMPT\n`,
        "utf8",
      );
      await writeFile(
        path.join(emptyAgentDir, "agents", "reviewer.md"),
        `---\nname: reviewer\ntools: write\n---\nBroken user reviewer.\n`,
        "utf8",
      );

      const merged = loadAgentCatalog(emptyAgentDir);
      assert.equal(merged.definitions.get("explorer")?.systemPrompt, "USER_CUSTOM_EXPLORER_PROMPT");
      assert.deepEqual(merged.definitions.get("explorer")?.tools, ["read", "grep"]);
      assert.equal(merged.definitions.has("reviewer"), false);
      assert.ok(merged.errors.has("reviewer"));
      assert.match(merged.errors.get("reviewer")!.message, /none are allowed read-only tools/i);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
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

describe("jsonl-parser LF splitting and stream collection", () => {
  it("handles split multi-byte UTF-8 chunks, preserves \\u2028/\\u2029 inside JSON, and counts trailing truncated JSON", () => {
    const splitter = new JsonlLineSplitter();
    const collector = createSubagentStreamCollector();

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
    assert.equal(res.finalText, "");
    assert.equal(res.stopReason, "stop");
  });
});

describe("subagent-readonly-entry defense-in-depth guard", () => {
  it("registers git_read and blocks any tool outside subagent-readonly allowlist", () => {
    const tools: Array<Record<string, unknown>> = [];
    const toolCallHandlers: Array<
      (event: { toolName: string; input: Record<string, unknown> }) => unknown
    > = [];

    const fakePi = {
      registerTool(def: Record<string, unknown>) {
        tools.push(def);
      },
      on(event: string, handler: any) {
        if (event === "tool_call") toolCallHandlers.push(handler);
      },
    };

    subagentReadonlyEntry(fakePi as any);

    assert.equal(tools.length, 1);
    assert.equal(tools[0]!.name, "git_read");
    assert.equal(tools[0]!.label, "git_read");
    assert.ok(typeof tools[0]!.promptSnippet === "string" && tools[0]!.promptSnippet.length > 0);
    assert.equal(toolCallHandlers.length, 1);
    const toolCallHandler = toolCallHandlers[0]!;

    for (const allowed of ["read", "grep", "find", "ls", "git_read"]) {
      const res = toolCallHandler({ toolName: allowed, input: {} });
      assert.equal(res, undefined, `Expected '${allowed}' to be allowed`);
    }

    for (const blocked of ["write", "edit", "bash", "web_search", "subagent", "custom_evil"]) {
      const res = toolCallHandler({ toolName: blocked, input: {} }) as { block?: boolean; reason?: string } | undefined;
      assert.ok(res && res.block === true, `Expected '${blocked}' to be blocked`);
      assert.match(res.reason ?? "", /^\[subagent-readonly\] /);
    }
  });
});

describe("subagent strict success contract and process lifecycle", () => {
  async function createTestAgentDir(tmp: string): Promise<string> {
    const agentDir = path.join(tmp, "agent-dir");
    await mkdir(path.join(agentDir, "agents"), { recursive: true });
    await writeFile(
      path.join(agentDir, "agents", "reviewer.md"),
      `---\nname: reviewer\ntools: read, grep, find, ls, git_read\nmodel: "@default"\n---\nReview system prompt.\n`,
      "utf8",
    );
    await writeFile(
      path.join(agentDir, "agents", "explorer.md"),
      `---\nname: explorer\ntools: read, grep, find, ls, git_read\nmodel: "@default"\n---\nExplore system prompt.\n`,
      "utf8",
    );
    return agentDir;
  }

  async function writeStubScript(tmp: string, name: string, scriptBody: string): Promise<string> {
    const scriptPath = path.join(tmp, name);
    await writeFile(scriptPath, scriptBody, "utf8");
    await chmod(scriptPath, 0o755);
    return scriptPath;
  }

  it("uses the user reviewer's timeout instead of the bundled value or tool default", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-review-timeout-"));
    try {
      const agentDir = await createTestAgentDir(tmp);
      const piBinary = await writeStubScript(tmp, "slow.sh", "#!/bin/sh\nexec sleep 2\n");
      const tool = createFakeSubagentToolHarness({ piBinary, agentDir, defaultTimeoutMs: 3000 });
      await writeFile(path.join(agentDir, "agents/reviewer.md"), "---\ntimeout: 1\n---\nReview.");
      await assert.rejects(
        tool.execute("review", { agent: "reviewer", task: "check" }, undefined, undefined, { cwd: tmp }),
        /Subagent timed out after 1s/,
      );
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("rejects stopReason=length, empty final text, and missing agent_settled while allowing reviewer prose preambles", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-subagent-contract-"));
    try {
      const agentDir = await createTestAgentDir(tmp);
      const stub = await writeStubScript(
        tmp,
        "stub-pi.sh",
        `#!/usr/bin/env bash
cat >/dev/null
cat "$STUB_EVENTS_FILE"
`,
      );

      const tool = createFakeSubagentToolHarness({ piBinary: stub, agentDir });
      const ctx = { cwd: tmp, model: { provider: "mock", id: "m1" }, thinkingLevel: "low" };

      const reviewerPreambleText =
        "I reviewed the package end-to-end.\n\nNEEDS_FIX\n- [P1] src/app.ts:12: missing null check.";
      const scenarios: Array<{
        name: string;
        agent: string;
        events: string[];
        expectError: RegExp | null;
        expectText?: string;
      }> = [
        {
          name: "length stopReason even with NO_BLOCKING_ISSUES",
          agent: "reviewer",
          events: [
            JSON.stringify({
              type: "message_end",
              message: { role: "assistant", stopReason: "length", content: [{ type: "text", text: "NO_BLOCKING_ISSUES" }] },
            }),
            JSON.stringify({ type: "agent_settled", aborted: false }),
          ],
          expectError: /unexpected stopReason 'length'/,
        },
        {
          name: "empty final text even when earlier assistant turn had text",
          agent: "reviewer",
          events: [
            JSON.stringify({
              type: "message_end",
              message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "NO_BLOCKING_ISSUES" }] },
            }),
            JSON.stringify({
              type: "message_end",
              message: { role: "assistant", stopReason: "stop", content: [] },
            }),
            JSON.stringify({ type: "agent_settled", aborted: false }),
          ],
          expectError: /empty text/,
        },
        {
          name: "missing agent_settled",
          agent: "reviewer",
          events: [
            JSON.stringify({
              type: "message_end",
              message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "NO_BLOCKING_ISSUES" }] },
            }),
          ],
          expectError: /did not settle cleanly/,
        },
        {
          name: "reviewer with natural-language preamble succeeds and returns full text",
          agent: "reviewer",
          events: [
            JSON.stringify({
              type: "message_end",
              message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reviewerPreambleText }] },
            }),
            JSON.stringify({ type: "agent_settled", aborted: false }),
          ],
          expectError: null,
          expectText: reviewerPreambleText,
        },
        {
          name: "explorer succeeds without reviewer verdict",
          agent: "explorer",
          events: [
            JSON.stringify({
              type: "message_end",
              message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Found entry at index.ts:1" }] },
            }),
            JSON.stringify({ type: "agent_settled", aborted: false }),
          ],
          expectError: null,
          expectText: "Found entry at index.ts:1",
        },
      ];

      for (const sc of scenarios) {
        const eventsFile = path.join(tmp, `${sc.name.replace(/[^a-z0-9]/gi, "_")}.jsonl`);
        await writeFile(eventsFile, `${sc.events.join("\n")}\n`, "utf8");
        process.env.STUB_EVENTS_FILE = eventsFile;
        const result = await tool.execute("tc-1", { agent: sc.agent, task: "review this" }, undefined, undefined, ctx);
        if (sc.expectError) {
          assert.equal(result.isError, true, `Scenario '${sc.name}' should return isError: true`);
          assert.match(result.content[0]!.text, sc.expectError, `Scenario '${sc.name}'`);
        } else {
          assert.notEqual(result.isError, true, `Scenario '${sc.name}' should succeed`);
          assert.equal(result.content[0]!.text, sc.expectText);
        }
      }
    } finally {
      delete process.env.STUB_EVENTS_FILE;
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("handles spawn failure, timeout SIGTERM->SIGKILL escalation, and AbortSignal while reaping descendants and temp dirs", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pi-subagent-life-"));
    const isolatedTmpDir = path.join(tmp, "isolated-tmpdir");
    await mkdir(isolatedTmpDir, { recursive: true });
    const prevTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = isolatedTmpDir;

    const listIsolatedSubagentDirs = async () =>
      (await readdir(isolatedTmpDir)).filter((e) => e.startsWith("pi-subagent-"));

    try {
      const agentDir = await createTestAgentDir(tmp);
      const ctx = { cwd: tmp, model: { provider: "mock", id: "m1" }, thinkingLevel: "low" };

      // 1) Spawn failure (missing binary) leaves no temp dir behind
      const missingBinTool = createFakeSubagentToolHarness({
        piBinary: path.join(tmp, "does-not-exist-pi"),
        agentDir,
      });
      const spawnRes = await missingBinTool.execute("tc-spawn", { agent: "explorer", task: "hello" }, undefined, undefined, ctx);
      assert.equal(spawnRes.isError, true);
      assert.match(spawnRes.content[0]!.text, /failed to spawn/i);
      assert.deepEqual(await listIsolatedSubagentDirs(), []);

      // 2) Timeout triggers SIGTERM -> ignores SIGTERM -> escalates to SIGKILL and kills same-group descendant
      const timeoutPidFile = path.join(tmp, "timeout-descendant.pid");
      const timeoutStub = await writeStubScript(
        tmp,
        "stub-timeout.sh",
        `#!/usr/bin/env bash
trap '' TERM
sleep 60 &
echo $! > "${timeoutPidFile}"
wait
`,
      );
      const timeoutTool = createFakeSubagentToolHarness({
        piBinary: timeoutStub,
        agentDir,
        defaultTimeoutMs: 200,
        killGraceMs: 150,
      });
      await assert.rejects(
        () => timeoutTool.execute("tc-timeout", { agent: "explorer", task: "slow task" }, undefined, undefined, ctx),
        /Subagent timed out/,
      );
      const timeoutDescendantPid = Number.parseInt(await waitForFileContent(timeoutPidFile), 10);
      assert.ok(Number.isInteger(timeoutDescendantPid) && timeoutDescendantPid > 0);
      await waitForPidDead(timeoutDescendantPid);
      assert.deepEqual(await listIsolatedSubagentDirs(), []);

      // 3) AbortSignal cancels child, kills same-group descendant, and cleans temp dir
      const abortPidFile = path.join(tmp, "abort-descendant.pid");
      const abortStub = await writeStubScript(
        tmp,
        "stub-abort.sh",
        `#!/usr/bin/env bash
sleep 60 &
echo $! > "${abortPidFile}"
wait
`,
      );
      const abortTool = createFakeSubagentToolHarness({
        piBinary: abortStub,
        agentDir,
        defaultTimeoutMs: 30_000,
        killGraceMs: 150,
      });
      const controller = new AbortController();
      const abortRun = abortTool.execute(
        "tc-abort",
        { agent: "explorer", task: "abortable task" },
        controller.signal,
        undefined,
        ctx,
      );
      const abortDescendantPid = Number.parseInt(await waitForFileContent(abortPidFile), 10);
      assert.ok(Number.isInteger(abortDescendantPid) && abortDescendantPid > 0);
      controller.abort();
      await assert.rejects(() => abortRun, /Subagent aborted/);
      await waitForPidDead(abortDescendantPid);
      assert.deepEqual(await listIsolatedSubagentDirs(), []);

      // 4) Direct child obeys SIGTERM and exits immediately (closing pipes before killGraceMs),
      // while a descendant ignores SIGTERM with closed stdio: subagent must still escalate SIGKILL to the pgrp.
      const detachedPidFile = path.join(tmp, "detached-descendant.pid");
      const detachedStub = await writeStubScript(
        tmp,
        "stub-direct-exit-survivor.sh",
        `#!/usr/bin/env bash
(trap '' TERM; exec sleep 60) </dev/null >/dev/null 2>&1 &
echo $! > "${detachedPidFile}"
trap 'exit 0' TERM
while true; do sleep 0.05; done
`,
      );
      const detachedTool = createFakeSubagentToolHarness({
        piBinary: detachedStub,
        agentDir,
        defaultTimeoutMs: 250,
        killGraceMs: 150,
      });
      await assert.rejects(
        () => detachedTool.execute("tc-detached", { agent: "explorer", task: "direct exits fast" }, undefined, undefined, ctx),
        /Subagent timed out/,
      );
      const detachedDescendantPid = Number.parseInt(await waitForFileContent(detachedPidFile), 10);
      assert.ok(Number.isInteger(detachedDescendantPid) && detachedDescendantPid > 0);
      await waitForPidDead(detachedDescendantPid);
      assert.deepEqual(await listIsolatedSubagentDirs(), []);
    } finally {
      if (prevTmpdir === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = prevTmpdir;
      }
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
