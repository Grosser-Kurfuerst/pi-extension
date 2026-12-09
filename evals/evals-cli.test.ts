import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { startMockOpenAiServer } from "../tests/helpers/mock-openai-server.ts";
import type { CaseReport } from "./cases.ts";
import { emptyUsage, readUsage, runPi, type ThinkingLevel } from "./pi-runner.ts";
import { buildRepeatSummaryRows, buildSummaryRows, formatCaseCost, parseArgs } from "./run.ts";

function makeReport(overrides: Partial<CaseReport> = {}): CaseReport {
  return {
    id: "case-a",
    title: "Case A",
    passed: true,
    durationMs: 1000,
    turns: 2,
    toolCalls: 1,
    toolErrors: 0,
    editCalls: 0,
    editErrors: 0,
    usage: {
      input: 1000,
      output: 200,
      cacheRead: 4000,
      cacheWrite: 0,
      totalTokens: 5200,
      cost: 0.01,
    },
    notes: [],
    failureReasons: [],
    ...overrides,
  };
}

describe("evals/run CLI parsing and merged main+subagent billing", () => {
  it("parses --thinking and --thinking-levels and rejects invalid values", () => {
    const parsed = parseArgs([
      "--model",
      "qoder/qoder-team/qmodel_latest",
      "-t",
      "HIGH",
      "--thinking-levels",
      "low, high , xhigh",
      "--repeat",
      "2",
    ]);
    assert.equal(parsed.model, "qoder/qoder-team/qmodel_latest");
    assert.equal(parsed.thinking, "high");
    assert.deepEqual(parsed.thinkingLevels, ["low", "high", "xhigh"]);
    assert.equal(parsed.repeat, 2);

    assert.throws(() => parseArgs(["--thinking", "turbo"]), /Invalid --thinking/);
    assert.throws(() => parseArgs(["--thinking-levels", "low,bogus"]), /Invalid --thinking-levels/);
    assert.throws(() => parseArgs(["--thinking-levels", " , "]), /must provide at least one/);
  });

  it("parses both scalar subagent cost and object usage cost, including token-only and cost-only shapes", () => {
    const scalarSub = readUsage({
      input: 240,
      output: 60,
      cacheRead: 100,
      cacheWrite: 0,
      totalTokens: 400,
      cost: 0.0042,
    });
    assert.equal(scalarSub.totalTokens, 400);
    assert.ok(Math.abs(scalarSub.cost - 0.0042) < 1e-9);

    const objectCost = readUsage({
      input: 100,
      output: 20,
      cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0 },
    });
    assert.equal(objectCost.totalTokens, 120);
    assert.ok(Math.abs(objectCost.cost - 0.003) < 1e-9);

    const tokenOnly = readUsage({ input: 50, output: 10, cost: 0 });
    assert.equal(tokenOnly.totalTokens, 60);
    assert.equal(tokenOnly.cost, 0);

    const costOnly = readUsage({ cost: 0.0025 });
    assert.equal(costOnly.totalTokens, 0);
    assert.ok(Math.abs(costOnly.cost - 0.0025) < 1e-9);
  });

  it("merges main and subagent usage across single-run and repeat summary rows", () => {
    const sub = {
      input: 500,
      output: 100,
      cacheRead: 200,
      cacheWrite: 0,
      totalTokens: 800,
      cost: 0.005,
    };
    const r1 = makeReport({ id: "spec-impl#1", subagentUsage: sub });
    const r2 = makeReport({ id: "spec-impl#2", subagentUsage: emptyUsage() });

    assert.equal(formatCaseCost(r1), "$0.0150 (sub:$0.0050)");
    assert.equal(formatCaseCost(r2), "$0.0100");

    const singleRows = buildSummaryRows([r1, r2]);
    assert.equal(singleRows[0]!.cost, "$0.0150 (sub:$0.0050)");
    assert.equal(singleRows[1]!.cost, "$0.0100");

    const aggRows = buildRepeatSummaryRows([r1, r2]);
    assert.equal(aggRows.length, 1);
    assert.equal(aggRows[0]!.case, "spec-impl");
    // Run 1 effTok = (1000+200) + (500+100) = 1800; Run 2 effTok = 1200; avg = 1500
    assert.equal(aggRows[0]!.avgEffTok, 1500);
    // Run 1 cost = 0.015, Run 2 cost = 0.010 -> merged total = 0.0250 (sub: 0.0050)
    assert.equal(aggRows[0]!.totalCost, "$0.0250 (sub:$0.0050)");
  });
});

describe("evals/pi-runner deterministic outbound thinking levels & subagent usage", () => {
  it("sends distinct reasoning_effort=low/high/xhigh for qwen-format model and captures subagent details.usage", async () => {
    const server = await startMockOpenAiServer();
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "pi-eval-cli-test-"));
    const agentDir = path.join(tmpRoot, "agent");
    const workDir = path.join(tmpRoot, "work");
    const extPath = path.join(tmpRoot, "mock-subagent-ext.ts");

    try {
      await mkdir(agentDir, { recursive: true });
      await mkdir(workDir, { recursive: true });

      await writeFile(
        path.join(agentDir, "models.json"),
        JSON.stringify({
          providers: {
            mockqwen: {
              baseUrl: server.baseUrl,
              api: "openai-completions",
              apiKey: "test-key",
              compat: {
                supportsDeveloperRole: false,
                supportsReasoningEffort: true,
              },
              models: [
                {
                  id: "qmodel_latest",
                  name: "mock-qwen4-max",
                  reasoning: true,
                  input: ["text"],
                  thinkingLevelMap: {
                    off: null,
                    minimal: null,
                    low: "low",
                    medium: null,
                    high: "high",
                    xhigh: "xhigh",
                    max: null,
                  },
                  contextWindow: 1000000,
                  maxTokens: 262144,
                  cost: { input: 1.5, output: 4.5, cacheRead: 0.075, cacheWrite: 0 },
                  compat: {
                    supportsStore: false,
                    maxTokensField: "max_tokens",
                    thinkingFormat: "qwen",
                  },
                },
              ],
            },
          },
        }),
        "utf8",
      );

      // 1) Verify outbound reasoning_effort across low / high / xhigh
      server.setHandler(() => ({ type: "text", text: "ANSWER: 3987" }));
      const levels: ThinkingLevel[] = ["low", "high", "xhigh"];
      for (const level of levels) {
        const res = await runPi({
          cwd: workDir,
          model: "mockqwen/qmodel_latest",
          thinking: level,
          noTools: true,
          prompt: "Compute 137 * 29 + 14",
          env: { PI_CODING_AGENT_DIR: agentDir },
        });
        assert.equal(res.exitCode, 0, `pi failed for level=${level}: ${res.stderr}`);
        assert.equal(res.settled, true);
      }
      assert.equal(server.requests.length, 3);
      for (let i = 0; i < levels.length; i += 1) {
        const body = server.requests[i]!.body;
        assert.equal(body.enable_thinking, true, `level=${levels[i]} expected enable_thinking=true`);
        assert.equal(body.reasoning_effort, levels[i], `request ${i} expected reasoning_effort=${levels[i]}`);
      }

      // 2) Verify pi-runner captures real SubagentUsage (scalar cost: number) in JSON mode
      await writeFile(
        extPath,
        [
          "export default function (pi) {",
          "  pi.registerTool({",
          '    name: "subagent",',
          '    label: "subagent",',
          '    description: "mock subagent",',
          '    parameters: { type: "object", properties: { agent: { type: "string" } }, required: ["agent"] },',
          "    async execute() {",
          "      return {",
          '        content: [{ type: "text", text: "subagent ok" }],',
          "        details: {",
          "          usage: { input: 240, output: 60, cacheRead: 100, cacheWrite: 0, totalTokens: 400, cost: 0.0042 },",
          "        },",
          "      };",
          "    },",
          "  });",
          "}",
        ].join("\n"),
        "utf8",
      );

      let subStep = 0;
      server.setHandler(() => {
        subStep += 1;
        if (subStep === 1) {
          return {
            type: "tool_calls",
            calls: [{ id: "call-sub-1", name: "subagent", arguments: { agent: "explorer" } }],
          };
        }
        return { type: "text", text: "Done after subagent." };
      });

      const subRes = await runPi({
        cwd: workDir,
        model: "mockqwen/qmodel_latest",
        thinking: "high",
        extensions: [extPath],
        prompt: "Delegate to explorer",
        env: { PI_CODING_AGENT_DIR: agentDir },
      });
      assert.equal(subRes.exitCode, 0, `subagent run failed: ${subRes.stderr}`);
      assert.equal(subRes.settled, true);
      assert.equal(subRes.subagentUsage.input, 240);
      assert.equal(subRes.subagentUsage.output, 60);
      assert.equal(subRes.subagentUsage.cacheRead, 100);
      assert.equal(subRes.subagentUsage.totalTokens, 400);
      assert.ok(Math.abs(subRes.subagentUsage.cost - 0.0042) < 1e-9);
    } finally {
      await server.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
