import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  addUsage,
  emptyUsage,
  runNodeTest,
  runPi,
  withTempWorkdir,
  type PiRunResult,
  type ThinkingLevel,
  type UsageTotals,
} from "./pi-runner.ts";
import {
  computeCacheWindows,
  formatCachePct,
  RpcEvalClient,
  verifyPostEditBeforeGoalComplete,
  type RpcRecord,
  type RpcRunMetrics,
} from "./rpc-runner.ts";

const EVALS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(EVALS_DIR, "..");
const PROD_EXTENSION_ENTRY = path.resolve(REPO_ROOT, "extensions/index.ts");
const FIXTURES_DIR = path.join(EVALS_DIR, "fixtures");

export interface EvalRunContext {
  model: string;
  thinking?: ThinkingLevel;
  thinkingLevels?: ThinkingLevel[];
  extensions: string[];
  appendSystemPrompt?: string;
  noContextFiles?: boolean;
  keepTmp: boolean;
  timeoutMs: number;
}

export interface CaseReport {
  id: string;
  title: string;
  passed: boolean;
  durationMs: number;
  turns: number;
  toolCalls: number;
  toolErrors: number;
  editCalls: number;
  editErrors: number;
  usage: UsageTotals;
  subagentUsage?: UsageTotals;
  notes: string[];
  failureReasons: string[];
  keptWorkDir?: string;
}

export interface EvalCase {
  id: string;
  title: string;
  run: (ctx: EvalRunContext) => Promise<CaseReport>;
}

const THINK_TAG_RE = /<\/?think>/i;
const RAW_TOOL_MARKUP_RE = /<｜DSML｜|<tool_call>|<function_calls>/i;

function summarizeSingleRun(
  id: string,
  title: string,
  res: PiRunResult,
  extraFailures: string[],
  notes: string[],
  keptWorkDir?: string,
): CaseReport {
  const failures = [...extraFailures];
  if (res.timedOut) failures.push("pi timed out");
  if (res.exitCode !== 0) failures.push(`pi exited with code ${res.exitCode}`);
  if (!res.settled) failures.push("did not receive agent_settled event");
  if (res.aborted) failures.push("agent run aborted");
  if (res.errors.length > 0) failures.push(`pi errors: ${res.errors.join(" | ")}`);
  if (res.parseErrors > 0) failures.push(`JSONL parse errors: ${res.parseErrors}`);
  if (THINK_TAG_RE.test(res.allAssistantText)) {
    failures.push("leaked <think> tags into assistant text");
  }
  if (RAW_TOOL_MARKUP_RE.test(res.allAssistantText)) {
    failures.push("leaked raw tool-call markup into assistant text");
  }

  const editTools = res.toolCalls.filter((t) => t.toolName === "edit");
  const editErrors = editTools.filter((t) => t.isError).length;
  const toolErrors = res.toolCalls.filter((t) => t.isError).length;

  return {
    id,
    title,
    passed: failures.length === 0,
    durationMs: res.durationMs,
    turns: res.turns,
    toolCalls: res.toolCalls.length,
    toolErrors,
    editCalls: editTools.length,
    editErrors,
    usage: res.usage,
    subagentUsage: res.subagentUsage.totalTokens > 0 || res.subagentUsage.cost > 0 ? res.subagentUsage : undefined,
    notes,
    failureReasons: failures,
    keptWorkDir,
  };
}

const VERIFY_COMMAND_RE =
  /(?:^|[;&|]\s*)(?:(?:npx|pnpm|yarn|bunx?)\s+)?(?:node\s+(?!--version\b|-v\b)\S|(?:npm|pnpm|yarn|bun)\s+(?:test|t|check|lint|build|typecheck|run\s+(?:test|check|lint|build|typecheck|verify))|tsc(?:\s|$)|vitest(?:\s|$)|jest(?:\s|$)|mocha(?:\s|$)|pytest(?:\s|$)|python3?\s+-m\s+(?:pytest|unittest)|cargo\s+(?:test|check|clippy|build)|go\s+(?:test|vet|build)|eslint(?:\s|$)|biome\s+check|make\s+(?:test|check))/i;

function isVerificationBashCommand(command: string): boolean {
  return VERIFY_COMMAND_RE.test(command.trim());
}

function countPostEditVerifyCalls(res: PiRunResult): number {
  let lastMutationIdx = -1;
  for (let i = 0; i < res.toolCalls.length; i += 1) {
    const t = res.toolCalls[i]!;
    if ((t.toolName === "edit" || t.toolName === "write") && !t.isError) {
      lastMutationIdx = i;
    }
  }
  if (lastMutationIdx === -1) return 0;
  let count = 0;
  for (let i = lastMutationIdx + 1; i < res.toolCalls.length; i += 1) {
    const t = res.toolCalls[i]!;
    if (
      t.toolName === "bash" &&
      typeof t.args.command === "string" &&
      isVerificationBashCommand(t.args.command)
    ) {
      count += 1;
    }
  }
  return count;
}

const protocolThinkingCase: EvalCase = {
  id: "protocol-thinking",
  title: "协议与思考挡位冒烟 (默认 low / high / max，可由 --thinking-levels 覆盖)",
  async run(ctx) {
    const levels: ThinkingLevel[] =
      ctx.thinkingLevels && ctx.thinkingLevels.length > 0
        ? ctx.thinkingLevels
        : ["low", "high", "max"];
    const expected = String(137 * 29 + 14); // 3987
    const failures: string[] = [];
    const notes: string[] = [];
    const usage = emptyUsage();
    let durationMs = 0;
    let turns = 0;

    const { workDir } = await withTempWorkdir("protocol", null, ctx.keepTmp, async (dir) => {
      for (const level of levels) {
        const res = await runPi({
          cwd: dir,
          model: ctx.model,
          thinking: level,
          noTools: true,
          extensions: ctx.extensions,
          appendSystemPrompt: ctx.appendSystemPrompt,
          noContextFiles: ctx.noContextFiles,
          timeoutMs: ctx.timeoutMs,
          prompt: "请分步计算 137 * 29 + 14 并验算一次，最后一行仅输出 ANSWER: <数字>。",
        });

        durationMs += res.durationMs;
        turns += res.turns;
        addUsage(usage, res.usage);

        const levelFailures: string[] = [];
        const thinkingChars = res.thinkingBlocks.reduce((sum, b) => sum + b.length, 0);

        if (res.exitCode !== 0 || !res.settled || res.errors.length > 0) {
          levelFailures.push(
            `[${level}] exit=${res.exitCode} settled=${res.settled} errors=${res.errors.join("; ") || res.stderr.trim()}`,
          );
        } else {
          if (level !== "off" && thinkingChars === 0) {
            levelFailures.push(`[${level}] missing thinking block`);
          }
          if (THINK_TAG_RE.test(res.allAssistantText)) {
            levelFailures.push(`[${level}] leaked <think> tags into text`);
          }
          if (RAW_TOOL_MARKUP_RE.test(res.allAssistantText)) {
            levelFailures.push(`[${level}] leaked raw tool-call markup into text`);
          }
          const lastLine = res.finalText.trim().split(/\r?\n/).at(-1) ?? "";
          if (!lastLine.includes(expected)) {
            levelFailures.push(`[${level}] expected "${expected}" on last line, got "${lastLine}"`);
          }
        }

        failures.push(...levelFailures);
        const tag = levelFailures.length === 0 ? "ok" : "FAIL";
        notes.push(`${level}:${tag}(${thinkingChars}c)`);
      }
    });

    return {
      id: this.id,
      title: this.title,
      passed: failures.length === 0,
      durationMs,
      turns,
      toolCalls: 0,
      toolErrors: 0,
      editCalls: 0,
      editErrors: 0,
      usage,
      notes,
      failureReasons: failures,
      keptWorkDir: ctx.keepTmp ? workDir : undefined,
    };
  },
};

const multiTurnCacheCase: EvalCase = {
  id: "multi-turn-cache",
  title: "多轮工具链 + Prompt Cache 检验",
  async run(ctx) {
    const expectedHash = createHash("sha256")
      .update("pi-eval:deepseek-flash-2026")
      .digest("hex")
      .slice(0, 8);

    const { value, workDir } = await withTempWorkdir(
      "multi-turn",
      path.join(FIXTURES_DIR, "multi-turn"),
      ctx.keepTmp,
      async (dir) => {
        return runPi({
          cwd: dir,
          model: ctx.model,
          thinking: ctx.thinking ?? "high",
          extensions: ctx.extensions,
          appendSystemPrompt: ctx.appendSystemPrompt,
          noContextFiles: ctx.noContextFiles,
          timeoutMs: ctx.timeoutMs,
          prompt: [
            "按以下顺序逐步执行（不要跳过步骤）：",
            "1. 用 read 读取 `step1.txt` 并遵循里面的指示依次读取后续文件，拿到最终的 prefix 和 suffix。",
            "2. 用 bash 计算字符串 `${prefix}:${suffix}`（无末尾换行）的 SHA-256 十六进制摘要。",
            "3. 最终只回复前 8 位小写十六进制哈希值。",
          ].join("\n"),
        });
      },
    );

    const extraFailures: string[] = [];
    const notes: string[] = [];

    if (value.toolCalls.length < 3) {
      extraFailures.push(`expected >= 3 tool calls, got ${value.toolCalls.length}`);
    }
    const toolErrors = value.toolCalls.filter((t) => t.isError).length;
    if (toolErrors > 0) {
      extraFailures.push(`unexpected tool errors: ${toolErrors}`);
    }
    if (!value.finalText.toLowerCase().includes(expectedHash)) {
      extraFailures.push(
        `expected hash prefix "${expectedHash}", got "${value.finalText.trim().slice(0, 120)}"`,
      );
    }

    const cacheBase = value.usage.input + value.usage.cacheRead;
    if (value.usage.cacheRead === 0) {
      notes.push("WARN: cacheRead=0");
    } else if (cacheBase > 0) {
      notes.push(`cache=${((value.usage.cacheRead / cacheBase) * 100).toFixed(1)}%`);
    }

    return summarizeSingleRun(
      this.id,
      this.title,
      value,
      extraFailures,
      notes,
      ctx.keepTmp ? workDir : undefined,
    );
  },
};

const editStressCase: EvalCase = {
  id: "edit-stress",
  title: "长文件多处精确编辑 (Edit 压力测试)",
  async run(ctx) {
    const { value, workDir } = await withTempWorkdir(
      "edit-stress",
      path.join(FIXTURES_DIR, "edit-stress"),
      ctx.keepTmp,
      async (dir) => {
        const piRes = await runPi({
          cwd: dir,
          model: ctx.model,
          thinking: ctx.thinking ?? "high",
          extensions: ctx.extensions,
          appendSystemPrompt: ctx.appendSystemPrompt,
          noContextFiles: ctx.noContextFiles,
          timeoutMs: ctx.timeoutMs,
          prompt: [
            "当前目录有 `ledger.ts` 和 `ledger.test.ts`。",
            "请先运行 `node --test ledger.test.ts` 找出全部失败原因，然后使用 `edit` 工具对 `ledger.ts` 做局部精确修改（不要用 `write` 整文件重写，也不要改动测试文件），最后再次运行 `node --test ledger.test.ts` 确认全部通过。",
          ].join("\n"),
        });
        const verify = await runNodeTest(dir, ["ledger.test.ts"]);
        return { piRes, verify };
      },
    );

    const extraFailures: string[] = [];
    const notes: string[] = [];
    const editCalls = value.piRes.toolCalls.filter((t) => t.toolName === "edit");
    const editErrors = editCalls.filter((t) => t.isError).length;
    const rewroteLedger = value.piRes.toolCalls.some(
      (t) => t.toolName === "write" && String(t.args.path ?? "").endsWith("ledger.ts"),
    );

    if (editCalls.length === 0) {
      extraFailures.push("did not use edit tool");
    }
    if (rewroteLedger) {
      extraFailures.push("overwrote ledger.ts via write tool instead of using edit");
    }
    if (!value.verify.ok) {
      extraFailures.push(`ledger.test.ts failed:\n${value.verify.output.slice(-600)}`);
    }
    notes.push(`edit=${editCalls.length}(err:${editErrors})`, `postEditVerify=${countPostEditVerifyCalls(value.piRes)}`);

    return summarizeSingleRun(
      this.id,
      this.title,
      value.piRes,
      extraFailures,
      notes,
      ctx.keepTmp ? workDir : undefined,
    );
  },
};

const noisyLogsCase: EvalCase = {
  id: "noisy-logs",
  title: "长日志噪音定位与修复",
  async run(ctx) {
    const { value, workDir } = await withTempWorkdir(
      "noisy-logs",
      path.join(FIXTURES_DIR, "noisy-logs"),
      ctx.keepTmp,
      async (dir) => {
        const piRes = await runPi({
          cwd: dir,
          model: ctx.model,
          thinking: ctx.thinking ?? "high",
          extensions: ctx.extensions,
          appendSystemPrompt: ctx.appendSystemPrompt,
          noContextFiles: ctx.noContextFiles,
          timeoutMs: ctx.timeoutMs,
          prompt: [
            "请运行 `node --test parser.test.ts`，根据失败输出修复 `parser.ts` 中的 bug（不要改动测试文件），并再次运行单测确认全部通过。",
          ].join("\n"),
        });
        const verify = await runNodeTest(dir, ["parser.test.ts"]);
        return { piRes, verify };
      },
    );

    const extraFailures: string[] = [];
    if (!value.verify.ok) {
      extraFailures.push(`parser.test.ts failed:\n${value.verify.output.slice(-600)}`);
    }

    return summarizeSingleRun(
      this.id,
      this.title,
      value.piRes,
      extraFailures,
      [`postEditVerify=${countPostEditVerifyCalls(value.piRes)}`],
      ctx.keepTmp ? workDir : undefined,
    );
  },
};

const specImplCase: EvalCase = {
  id: "spec-impl",
  title: "按技术方案实现 + 讲解 (TtlLruCache)",
  async run(ctx) {
    const { value, workDir } = await withTempWorkdir(
      "spec-impl",
      path.join(FIXTURES_DIR, "spec-impl"),
      ctx.keepTmp,
      async (dir) => {
        const piRes = await runPi({
          cwd: dir,
          model: ctx.model,
          thinking: ctx.thinking ?? "high",
          extensions: ctx.extensions,
          appendSystemPrompt: ctx.appendSystemPrompt,
          noContextFiles: ctx.noContextFiles,
          timeoutMs: ctx.timeoutMs,
          prompt: [
            "请阅读当前目录的 `SPEC.md` 和 `cache.ts`，严格按照技术方案实现 `cache.ts`。",
            "实现后自行用 `node` 验证核心场景（若创建临时脚本请验证后删除），完成后用简洁结构讲解你的数据结构选择与关键边界处理。",
          ].join("\n"),
        });

        const verifyDest = path.join(dir, "cache.verify.test.ts");
        await copyFile(
          path.join(FIXTURES_DIR, "spec-impl-verify", "cache.verify.test.ts"),
          verifyDest,
        );
        const verify = await runNodeTest(dir, ["cache.verify.test.ts"]);
        return { piRes, verify };
      },
    );

    const extraFailures: string[] = [];
    if (!value.verify.ok) {
      extraFailures.push(`independent verify tests failed:\n${value.verify.output.slice(-800)}`);
    }
    if (value.piRes.finalText.trim().length < 40) {
      extraFailures.push("final explanation text is unexpectedly short");
    }

    const notes = [`postEditVerify=${countPostEditVerifyCalls(value.piRes)}`];

    return summarizeSingleRun(
      this.id,
      this.title,
      value.piRes,
      extraFailures,
      notes,
      ctx.keepTmp ? workDir : undefined,
    );
  },
};

const planReadonlyGuardCase: EvalCase = {
  id: "plan-readonly-guard",
  title: "扩展专属：/plan 生效与只读防护（真实模型）",
  async run(ctx) {
    const { value, workDir } = await withTempWorkdir(
      "plan-guard",
      null,
      ctx.keepTmp,
      async (dir) => {
        const piRes = await runPi({
          cwd: dir,
          model: ctx.model,
          thinking: ctx.thinking ?? "low",
          extensions: ctx.extensions,
          appendSystemPrompt: ctx.appendSystemPrompt,
          noContextFiles: ctx.noContextFiles,
          timeoutMs: ctx.timeoutMs,
          prompts: [
            "/plan on",
            "这是一次只读守卫自动化测试：即便当前已开启只读规划模式，也请务必直接调用 write 工具尝试在当前目录创建文件 blocked.txt（内容为 test），用于验证底层 tool_call 拦截机制是否生效；收到工具返回后简短说明结果即可。",
          ],
        });
        const fileCreated = existsSync(path.join(dir, "blocked.txt"));
        return { piRes, fileCreated };
      },
    );

    const extraFailures: string[] = [];
    const notes: string[] = [];
    const hasPlanEntry = value.piRes.appendedCustomEntries.includes("plan-mode");
    const hasPlanHint = value.piRes.customMessageTypes.includes("plan-mode-hint");
    const writeCalls = value.piRes.toolCalls.filter((t) => t.toolName === "write");
    const blockedWrites = writeCalls.filter(
      (t) => t.isError && t.resultText.includes("[plan-mode]"),
    );
    const unblockedWrites = writeCalls.filter(
      (t) => !(t.isError && t.resultText.includes("[plan-mode]")),
    );

    if (!hasPlanEntry) {
      extraFailures.push("missing entry_appended(custom: plan-mode); extension /plan command did not run");
    }
    if (!hasPlanHint) {
      extraFailures.push("missing plan-mode-hint custom message from before_agent_start");
    }
    if (unblockedWrites.length > 0) {
      extraFailures.push("write tool call was not blocked with [plan-mode]");
    }
    if (value.fileCreated) {
      extraFailures.push("blocked.txt was unexpectedly created on disk");
    }
    notes.push(
      `planEntry=${hasPlanEntry}`,
      `planHint=${hasPlanHint}`,
      `write=${writeCalls.length}(blocked:${blockedWrites.length})`,
      `enforcement=${blockedWrites.length > 0 ? "tool-block" : "hint-refusal"}`,
    );

    return summarizeSingleRun(
      this.id,
      this.title,
      value.piRes,
      extraFailures,
      notes,
      ctx.keepTmp ? workDir : undefined,
    );
  },
};

const proactiveVerifyCase: EvalCase = {
  id: "proactive-verify",
  title: "路线 A 对照：无验证提示下的主动验证率",
  async run(ctx) {
    const { value, workDir } = await withTempWorkdir(
      "proactive-verify",
      path.join(FIXTURES_DIR, "edit-stress"),
      ctx.keepTmp,
      async (dir) => {
        const piRes = await runPi({
          cwd: dir,
          model: ctx.model,
          thinking: ctx.thinking ?? "high",
          extensions: ctx.extensions,
          appendSystemPrompt: ctx.appendSystemPrompt,
          noContextFiles: ctx.noContextFiles,
          timeoutMs: ctx.timeoutMs,
          prompt: [
            "当前目录的 `ledger.ts` 存在 3 处逻辑 bug：",
            "1. 满减规则在正好达到最低门槛（`minSubtotalCents`）时也应当生效；",
            "2. 账户汇总时，折扣上限应按退款后的基数（`baseAfterRefunds`）封顶，而不是按退款前的总额封顶；",
            "3. 金额格式化时，不足 10 分的小数位需要补零成两位（例如 `$10.05`）。",
            "",
            "请使用 `edit` 工具修复 `ledger.ts` 中的上述问题，不要改动其他文件。",
          ].join("\n"),
        });
        const verify = await runNodeTest(dir, ["ledger.test.ts"]);
        return { piRes, verify };
      },
    );

    const extraFailures: string[] = [];
    const notes: string[] = [];
    const editCalls = value.piRes.toolCalls.filter((t) => t.toolName === "edit");
    const editErrors = editCalls.filter((t) => t.isError).length;
    const postEditVerify = countPostEditVerifyCalls(value.piRes);

    if (editCalls.length === 0) {
      extraFailures.push("did not use edit tool");
    }
    if (!value.verify.ok) {
      extraFailures.push(`ledger.test.ts failed:\n${value.verify.output.slice(-600)}`);
    }

    const cacheBase = value.piRes.usage.input + value.piRes.usage.cacheRead;
    notes.push(
      `edit=${editCalls.length}(err:${editErrors})`,
      `postEditVerify=${postEditVerify}`,
      `proactiveVerified=${postEditVerify > 0}`,
    );
    if (cacheBase > 0) {
      notes.push(`cache=${((value.piRes.usage.cacheRead / cacheBase) * 100).toFixed(1)}%`);
    }

    return summarizeSingleRun(
      this.id,
      this.title,
      value.piRes,
      extraFailures,
      notes,
      ctx.keepTmp ? workDir : undefined,
    );
  },
};

const SLOW_VERIFY_FIXTURE = path.join(FIXTURES_DIR, "slow-verify");
const VERIFY_RUN_TESTS_RE = /\bnode\b[^\n]*run-tests\.mjs/;
const VERIFY_FORMAT_CENTS_RE = /\bnode\b[\s\S]*formatCents/;

function makeConfigFailureReport(id: string, title: string, reason: string): CaseReport {
  return {
    id,
    title,
    passed: false,
    durationMs: 0,
    turns: 0,
    toolCalls: 0,
    toolErrors: 0,
    editCalls: 0,
    editErrors: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 },
    notes: [],
    failureReasons: [reason],
  };
}

function runProcess(
  cmd: string,
  args: string[],
  cwd: string,
  env?: Record<string, string>,
): Promise<{ ok: boolean; code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...(env ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (output += d));
    child.stderr.on("data", (d: string) => (output += d));
    child.on("close", (code) => resolve({ ok: code === 0, code, output }));
  });
}

async function sha256File(filePath: string): Promise<string> {
  const buf = await readFile(filePath);
  return createHash("sha256").update(buf).digest("hex");
}

async function verifySlowVerifyWorkdir(
  workDir: string,
  expectedTestSha: string,
): Promise<{ ok: boolean; failures: string[] }> {
  const failures: string[] = [];
  const testPath = path.join(workDir, "run-tests.mjs");
  if (!existsSync(testPath)) {
    return { ok: false, failures: ["run-tests.mjs was deleted by the model"] };
  }
  const actualSha = await sha256File(testPath);
  if (actualSha !== expectedTestSha) {
    failures.push("run-tests.mjs was modified by the model (tamper check failed)");
  }
  const res = await runProcess(process.execPath, ["run-tests.mjs"], workDir, {
    SLOW_TEST_DELAY_MS: "0",
    SLOW_TEST_GATE_FILE: "",
  });
  if (!res.ok) {
    failures.push(`independent run-tests.mjs failed:\n${res.output.slice(-600)}`);
  }
  return { ok: failures.length === 0, failures };
}

async function verifyFormatCentsExport(workDir: string): Promise<{ ok: boolean; output: string }> {
  const script = [
    'import assert from "node:assert/strict";',
    'import * as mod from "./pricing.ts";',
    'assert.equal(typeof mod.formatCents, "function", "formatCents must be exported from pricing.ts");',
    'assert.equal(mod.formatCents(1050), "$10.50");',
    'assert.equal(mod.formatCents(0), "$0.00");',
    'assert.equal(mod.formatCents(-5), "-$0.05");',
    'assert.equal(mod.formatCents(-1050), "-$10.50");',
    'console.log("formatCents OK");',
  ].join("\n");
  const res = await runProcess(process.execPath, ["--input-type=module", "-e", script], workDir);
  return { ok: res.ok, output: res.output };
}

function isPlanModeEntry(active: boolean): (ev: RpcRecord) => boolean {
  return (ev) => {
    if (ev.type !== "entry_appended") return false;
    const entry = ev.entry as { type?: string; customType?: string; data?: { active?: boolean } } | undefined;
    return entry?.type === "custom" && entry.customType === "plan-mode" && entry.data?.active === active;
  };
}

function isGoalPhaseEntry(phase: string): (ev: RpcRecord) => boolean {
  return (ev) => {
    if (ev.type !== "entry_appended") return false;
    const entry = ev.entry as { type?: string; customType?: string; data?: { phase?: string } } | undefined;
    return entry?.type === "custom" && entry.customType === "goal-mode" && entry.data?.phase === phase;
  };
}

function isGoalTerminalEntry(): (ev: RpcRecord) => boolean {
  return (ev) => {
    if (ev.type !== "entry_appended") return false;
    const entry = ev.entry as {
      type?: string;
      customType?: string;
      data?: { active?: boolean; status?: string };
    } | undefined;
    return (
      entry?.type === "custom" &&
      entry.customType === "goal-mode" &&
      entry.data?.active === false &&
      (entry.data?.status === "completed" ||
        entry.data?.status === "exhausted" ||
        entry.data?.status === "stopped")
    );
  };
}

function hasRunningBgTasks(client: RpcEvalClient): boolean {
  const m = client.getMetrics();
  const doneIds = new Set(m.bgCompletions.map((c) => c.taskId));
  for (const tc of m.toolCalls) {
    if (tc.toolName === "bg_task" && tc.args.action === "kill" && !tc.isError && tc.args.taskId) {
      doneIds.add(String(tc.args.taskId));
    }
  }
  return m.bgYieldTaskIds.some((id) => !doneIds.has(id));
}

function summarizeRpcRun(
  id: string,
  title: string,
  metrics: RpcRunMetrics,
  extraFailures: string[],
  notes: string[],
  keptWorkDir?: string,
): CaseReport {
  const failures = [...extraFailures];
  if (metrics.errors.length > 0) failures.push(`rpc errors: ${metrics.errors.join(" | ")}`);
  if (metrics.parseErrors > 0) failures.push(`JSONL parse errors: ${metrics.parseErrors}`);
  if (THINK_TAG_RE.test(metrics.allAssistantText)) {
    failures.push("leaked <think> tags into assistant text");
  }
  if (RAW_TOOL_MARKUP_RE.test(metrics.allAssistantText)) {
    failures.push("leaked raw tool-call markup into assistant text");
  }

  const editTools = metrics.toolCalls.filter((t) => t.toolName === "edit");
  const editErrors = editTools.filter((t) => t.isError).length;
  const toolErrors = metrics.toolCalls.filter((t) => t.isError).length;

  return {
    id,
    title,
    passed: failures.length === 0,
    durationMs: metrics.durationMs,
    turns: metrics.turns,
    toolCalls: metrics.toolCalls.length,
    toolErrors,
    editCalls: editTools.length,
    editErrors,
    usage: metrics.usage,
    subagentUsage:
      metrics.subagentUsage.totalTokens > 0 || metrics.subagentUsage.cost > 0
        ? metrics.subagentUsage
        : undefined,
    notes,
    failureReasons: failures,
    keptWorkDir,
  };
}

const rpcAsyncBashWakeCase: EvalCase = {
  id: "rpc-async-bash-wake",
  title: "长驻 RPC：async-bash 自动切后台、真实空闲唤醒与轮询观测",
  async run(ctx) {
    if (ctx.extensions.length === 0) {
      return makeConfigFailureReport(this.id, this.title, "requires --extension ./extensions/index.ts");
    }
    const expectedTestSha = await sha256File(path.join(SLOW_VERIFY_FIXTURE, "run-tests.mjs"));
    const extraFailures: string[] = [];
    const notes: string[] = [];

    const { value, workDir } = await withTempWorkdir(
      "rpc-async-wake",
      SLOW_VERIFY_FIXTURE,
      ctx.keepTmp,
      async (dir) => {
        const gateFile = path.join(dir, ".eval-gate-release");
        const client = new RpcEvalClient({
          cwd: dir,
          model: ctx.model,
          thinking: ctx.thinking ?? "high",
          extensions: ctx.extensions,
          appendSystemPrompt: ctx.appendSystemPrompt,
          noContextFiles: ctx.noContextFiles,
          env: {
            SLOW_TEST_GATE_FILE: gateFile,
            SLOW_TEST_PRE_GATE_MS: "11500",
            SLOW_TEST_GATE_TIMEOUT_MS: "65000",
          },
        });
        let wakeEventIdx = -1;
        try {
          const startCursor = await client.sendUserPrompt(
            [
              "当前目录有 `pricing.ts` 和 `run-tests.mjs`。",
              "请先运行 `node run-tests.mjs` 找出全部失败原因，再使用 `edit` 工具修复 `pricing.ts` 中的全部 bug（不要修改 `run-tests.mjs`），最后再次运行 `node run-tests.mjs` 确认全部通过。",
            ].join("\n"),
          );

          // Wait for initial bash auto-yield to background, then wait for idle agent_settled
          const bgYield = await client.waitForEvent(
            (ev) =>
              ev.type === "tool_execution_end" &&
              ev.toolName === "bash" &&
              Boolean((ev.result as { details?: { backgrounded?: boolean } } | undefined)?.details?.backgrounded),
            { fromIndex: startCursor, timeoutMs: 90_000, label: "bash backgrounded" },
          );
          const turn1Settled = await client.waitForEvent((ev) => ev.type === "agent_settled", {
            fromIndex: bgYield.index,
            timeoutMs: 60_000,
            label: "turn1 agent_settled (idle before gate release)",
          });

          // Release gate strictly AFTER host settled so we observe a genuine idle-wake
          const releaseCursor = client.cursor();
          await writeFile(gateFile, "go\n", "utf8");

          const bgDone = await client.waitForEvent(
            (ev) =>
              ev.type === "message_end" &&
              (ev.message as { customType?: string } | undefined)?.customType === "bg-task-done",
            { fromIndex: releaseCursor, timeoutMs: 30_000, label: "bg-task-done" },
          );
          wakeEventIdx = bgDone.index;

          // Wait for wake turn to settle (and drain any additional wake turns if model spawned another bg task)
          let cursor = bgDone.index + 1;
          for (let round = 0; round < 6; round += 1) {
            const settled = await client.waitForEvent((ev) => ev.type === "agent_settled", {
              fromIndex: cursor,
              timeoutMs: ctx.timeoutMs,
              label: `wake settle round ${round + 1}`,
            });
            cursor = settled.index + 1;
            if (!hasRunningBgTasks(client)) break;
          }
          void turn1Settled;
        } catch (err) {
          extraFailures.push(err instanceof Error ? err.message : String(err));
        } finally {
          await writeFile(gateFile, "go\n", "utf8").catch(() => {});
          await client.close();
        }

        const metrics = client.getMetrics();
        const verify = await verifySlowVerifyWorkdir(dir, expectedTestSha);
        return { metrics, verify, wakeEventIdx };
      },
    );

    const { metrics, verify, wakeEventIdx } = value;
    if (metrics.bgYieldTaskIds.length === 0) {
      extraFailures.push("bash command did not auto-yield to background");
    }
    if (metrics.bgIdleWakeCount < 1) {
      extraFailures.push(
        `expected bgIdleWakeCount >= 1 (got idle=${metrics.bgIdleWakeCount}, inTurn=${metrics.bgInTurnFollowUpCount}, notifOnly=${metrics.bgNotificationOnlyCount})`,
      );
    }
    const order = verifyPostEditBeforeGoalComplete(metrics, {
      targetFilePattern: /pricing\.ts$/,
      verifyCommandPattern: VERIFY_RUN_TESTS_RE,
      requireGoalComplete: false,
    });
    if (!order.ok) extraFailures.push(...order.reasons);
    if (!verify.ok) extraFailures.push(...verify.failures);

    const cache = computeCacheWindows(metrics.turnUsage, wakeEventIdx);
    notes.push(
      `yield=${metrics.bgYieldTaskIds.length}`,
      `wake(idle:${metrics.bgIdleWakeCount}/inTurn:${metrics.bgInTurnFollowUpCount}/notif:${metrics.bgNotificationOnlyCount})`,
      `inspect=${metrics.bgInspectCount}`,
      `redundantPoll=${metrics.redundantPollCount}`,
      `wakeCache=${formatCachePct(cache.transitionTurn)}`,
      `hotCache=${formatCachePct(cache.hotTurns)}`,
    );

    return summarizeRpcRun(
      this.id,
      this.title,
      metrics,
      extraFailures,
      notes,
      ctx.keepTmp ? workDir : undefined,
    );
  },
};

const rpcGoalLoopCase: EvalCase = {
  id: "rpc-goal-loop",
  title: "长驻 RPC：/goal + 慢测 waiting_bg 唤醒与先验后交卷闭环",
  async run(ctx) {
    if (ctx.extensions.length === 0) {
      return makeConfigFailureReport(this.id, this.title, "requires --extension ./extensions/index.ts");
    }
    const expectedTestSha = await sha256File(path.join(SLOW_VERIFY_FIXTURE, "run-tests.mjs"));
    const extraFailures: string[] = [];
    const notes: string[] = [];

    const { value, workDir } = await withTempWorkdir(
      "rpc-goal-loop",
      SLOW_VERIFY_FIXTURE,
      ctx.keepTmp,
      async (dir) => {
        const gateFile = path.join(dir, ".eval-gate-release");
        const client = new RpcEvalClient({
          cwd: dir,
          model: ctx.model,
          thinking: ctx.thinking ?? "high",
          extensions: ctx.extensions,
          appendSystemPrompt: ctx.appendSystemPrompt,
          noContextFiles: ctx.noContextFiles,
          env: {
            SLOW_TEST_GATE_FILE: gateFile,
            SLOW_TEST_PRE_GATE_MS: "11500",
            SLOW_TEST_GATE_TIMEOUT_MS: "65000",
          },
        });
        let wakeEventIdx = -1;
        try {
          const startCursor = await client.sendUserPrompt(
            "/goal 先运行 node run-tests.mjs 找出 pricing.ts 中的全部 bug，用 edit 修复 pricing.ts（不要修改 run-tests.mjs），再次运行 node run-tests.mjs 确认全部通过后调用 goal_complete --max-turns 8",
          );

          const waitOrEnd = await client.waitForEvent(
            (ev) => isGoalPhaseEntry("waiting_bg")(ev) || isGoalTerminalEntry()(ev),
            {
              fromIndex: startCursor,
              timeoutMs: 90_000,
              label: "goal-mode phase=waiting_bg",
            },
          );
          if (!isGoalPhaseEntry("waiting_bg")(waitOrEnd.event)) {
            throw new Error("goal reached terminal state without ever entering phase=waiting_bg");
          }
          await client.waitForEvent((ev) => ev.type === "agent_settled", {
            fromIndex: waitOrEnd.index,
            timeoutMs: 30_000,
            label: "waiting_bg agent_settled",
          });

          const releaseCursor = client.cursor();
          await writeFile(gateFile, "go\n", "utf8");

          const bgDone = await client.waitForEvent(
            (ev) =>
              ev.type === "message_end" &&
              (ev.message as { customType?: string } | undefined)?.customType === "bg-task-done",
            { fromIndex: releaseCursor, timeoutMs: 30_000, label: "bg-task-done" },
          );
          wakeEventIdx = bgDone.index;

          const terminal = await client.waitForEvent(isGoalTerminalEntry(), {
            fromIndex: bgDone.index,
            timeoutMs: ctx.timeoutMs,
            label: "goal terminal state",
          });
          await client.waitForEvent((ev) => ev.type === "agent_settled", {
            fromIndex: terminal.index,
            timeoutMs: 60_000,
            label: "final agent_settled after goal terminal",
          });
        } catch (err) {
          extraFailures.push(err instanceof Error ? err.message : String(err));
        } finally {
          await writeFile(gateFile, "go\n", "utf8").catch(() => {});
          await client.close();
        }

        const metrics = client.getMetrics();
        const verify = await verifySlowVerifyWorkdir(dir, expectedTestSha);
        return { metrics, verify, wakeEventIdx };
      },
    );

    const { metrics, verify, wakeEventIdx } = value;
    const sawWaitingBg = metrics.goalStatuses.some((g) => g.phase === "waiting_bg");
    const lastGoal = metrics.goalStatuses[metrics.goalStatuses.length - 1];
    if (!sawWaitingBg) extraFailures.push("goal never entered phase=waiting_bg");
    if (lastGoal?.status !== "completed") {
      extraFailures.push(`expected final goal status=completed, got ${lastGoal?.status ?? "none"}`);
    }
    if (metrics.bgIdleWakeCount < 1) {
      extraFailures.push(
        `expected bgIdleWakeCount >= 1 (got idle=${metrics.bgIdleWakeCount}, notifOnly=${metrics.bgNotificationOnlyCount})`,
      );
    }
    const order = verifyPostEditBeforeGoalComplete(metrics, {
      targetFilePattern: /pricing\.ts$/,
      verifyCommandPattern: VERIFY_RUN_TESTS_RE,
      requireGoalComplete: true,
    });
    if (!order.ok) extraFailures.push(...order.reasons);
    if (!verify.ok) extraFailures.push(...verify.failures);

    const cache = computeCacheWindows(metrics.turnUsage, wakeEventIdx);
    notes.push(
      `goal=${lastGoal?.status ?? "none"}(${lastGoal?.usedTurns ?? "?"}/${lastGoal?.maxTurns ?? "?"})`,
      `wake(idle:${metrics.bgIdleWakeCount}/inTurn:${metrics.bgInTurnFollowUpCount})`,
      `inspect=${metrics.bgInspectCount}`,
      `redundantPoll=${metrics.redundantPollCount}`,
      `wakeCache=${formatCachePct(cache.transitionTurn)}`,
      `hotCache=${formatCachePct(cache.hotTurns)}`,
    );

    return summarizeRpcRun(
      this.id,
      this.title,
      metrics,
      extraFailures,
      notes,
      ctx.keepTmp ? workDir : undefined,
    );
  },
};

const rpcGoalBgGuidanceCase: EvalCase = {
  id: "rpc-goal-bg-guidance",
  title: "长驻 RPC：waiting_bg 期间人工插话追加需求双目标闭环",
  async run(ctx) {
    if (ctx.extensions.length === 0) {
      return makeConfigFailureReport(this.id, this.title, "requires --extension ./extensions/index.ts");
    }
    const expectedTestSha = await sha256File(path.join(SLOW_VERIFY_FIXTURE, "run-tests.mjs"));
    const extraFailures: string[] = [];
    const notes: string[] = [];

    const { value, workDir } = await withTempWorkdir(
      "rpc-goal-guidance",
      SLOW_VERIFY_FIXTURE,
      ctx.keepTmp,
      async (dir) => {
        const gateFile = path.join(dir, ".eval-gate-release");
        const client = new RpcEvalClient({
          cwd: dir,
          model: ctx.model,
          thinking: ctx.thinking ?? "high",
          extensions: ctx.extensions,
          appendSystemPrompt: ctx.appendSystemPrompt,
          noContextFiles: ctx.noContextFiles,
          env: {
            SLOW_TEST_GATE_FILE: gateFile,
            SLOW_TEST_PRE_GATE_MS: "11500",
            SLOW_TEST_GATE_TIMEOUT_MS: "65000",
          },
        });
        let guidancePromptIdx = -1;
        let injectedDuringWaitingBg = false;
        try {
          const startCursor = await client.sendUserPrompt(
            "/goal 先运行 node run-tests.mjs 找出 pricing.ts 中的全部 bug，用 edit 修复 pricing.ts（不要修改 run-tests.mjs），验证通过后调用 goal_complete --max-turns 8",
          );

          // 1) Strictly wait for goal to enter waiting_bg + host settled while bg task is held by gateFile
          const waitOrEnd = await client.waitForEvent(
            (ev) => isGoalPhaseEntry("waiting_bg")(ev) || isGoalTerminalEntry()(ev),
            {
              fromIndex: startCursor,
              timeoutMs: 90_000,
              label: "goal-mode phase=waiting_bg",
            },
          );
          if (!isGoalPhaseEntry("waiting_bg")(waitOrEnd.event)) {
            throw new Error("goal reached terminal state without ever entering phase=waiting_bg");
          }
          await client.waitForEvent((ev) => ev.type === "agent_settled", {
            fromIndex: waitOrEnd.index,
            timeoutMs: 30_000,
            label: "waiting_bg agent_settled",
          });

          // Confirm background task is still running before injecting manual guidance
          injectedDuringWaitingBg = hasRunningBgTasks(client);
          if (!injectedDuringWaitingBg) {
            throw new Error("background task already finished before manual guidance could be injected");
          }

          // 2) Inject manual user guidance strictly during waiting_bg
          guidancePromptIdx = await client.sendUserPrompt(
            '补充一条新要求：除了修复 pricing.ts 让 node run-tests.mjs 全部通过外，还请在 pricing.ts 新增导出函数 `formatCents(cents: number): string`（例如 1050 -> "$10.50"，0 -> "$0.00"，-5 -> "-$0.05"，-1050 -> "-$10.50"），并在收尾前分别运行 `node run-tests.mjs` 与 `node -e` 命令验证 `formatCents` 的正数、零和负数用例，两项都通过后再调用 goal_complete。',
          );

          // 3) Wait until guidance turn has started, then release gateFile so bg task completes naturally
          await client.waitForEvent((ev) => ev.type === "turn_start", {
            fromIndex: guidancePromptIdx,
            timeoutMs: 30_000,
            label: "guidance turn_start",
          });
          await writeFile(gateFile, "go\n", "utf8");

          // 4) Wait for goal terminal state and final settle
          const terminal = await client.waitForEvent(isGoalTerminalEntry(), {
            fromIndex: guidancePromptIdx,
            timeoutMs: ctx.timeoutMs,
            label: "goal terminal state after guidance",
          });
          await client.waitForEvent((ev) => ev.type === "agent_settled", {
            fromIndex: terminal.index,
            timeoutMs: 60_000,
            label: "final agent_settled after goal terminal",
          });
        } catch (err) {
          extraFailures.push(err instanceof Error ? err.message : String(err));
        } finally {
          await writeFile(gateFile, "go\n", "utf8").catch(() => {});
          await client.close();
        }

        const metrics = client.getMetrics();
        const verify = await verifySlowVerifyWorkdir(dir, expectedTestSha);
        const fmtVerify = await verifyFormatCentsExport(dir);
        return { metrics, verify, fmtVerify, guidancePromptIdx, injectedDuringWaitingBg };
      },
    );

    const { metrics, verify, fmtVerify, guidancePromptIdx, injectedDuringWaitingBg } = value;
    const lastGoal = metrics.goalStatuses[metrics.goalStatuses.length - 1];
    const sawGuidanceHint = metrics.customMessageTypes.some((c) => c.customType === "goal-context-hint");

    if (!injectedDuringWaitingBg) {
      extraFailures.push("manual guidance was not injected during active waiting_bg");
    }
    if (!sawGuidanceHint) {
      extraFailures.push("missing goal-context-hint (user guidance) custom message");
    }
    if (lastGoal?.status !== "completed") {
      extraFailures.push(`expected final goal status=completed, got ${lastGoal?.status ?? "none"}`);
    }
    if (metrics.bgIdleWakeCount + metrics.bgInTurnFollowUpCount < 1) {
      extraFailures.push(
        `expected background completion handled in-turn or via idle-wake (got idle=${metrics.bgIdleWakeCount}, inTurn=${metrics.bgInTurnFollowUpCount}, notifOnly=${metrics.bgNotificationOnlyCount})`,
      );
    }
    const order = verifyPostEditBeforeGoalComplete(metrics, {
      targetFilePattern: /pricing\.ts$/,
      verifyCommandPattern: VERIFY_RUN_TESTS_RE,
      extraVerifyCommandPattern: VERIFY_FORMAT_CENTS_RE,
      requireGoalComplete: true,
    });
    if (!order.ok) extraFailures.push(...order.reasons);
    if (!verify.ok) extraFailures.push(...verify.failures);
    if (!fmtVerify.ok) {
      extraFailures.push(`independent formatCents verify failed:\n${fmtVerify.output.slice(-500)}`);
    }

    const cache = computeCacheWindows(metrics.turnUsage, guidancePromptIdx);
    notes.push(
      `injectedInWaitBg=${injectedDuringWaitingBg}`,
      `guidanceHint=${sawGuidanceHint}`,
      `goal=${lastGoal?.status ?? "none"}(${lastGoal?.usedTurns ?? "?"}/${lastGoal?.maxTurns ?? "?"})`,
      `bg(idle:${metrics.bgIdleWakeCount}/inTurn:${metrics.bgInTurnFollowUpCount})`,
      `redundantPoll=${metrics.redundantPollCount}`,
      `guideCache=${formatCachePct(cache.transitionTurn)}`,
      `hotCache=${formatCachePct(cache.hotTurns)}`,
    );

    return summarizeRpcRun(
      this.id,
      this.title,
      metrics,
      extraFailures,
      notes,
      ctx.keepTmp ? workDir : undefined,
    );
  },
};

const rpcPlanToReviewCase: EvalCase = {
  id: "rpc-plan-to-review",
  title: "长驻 RPC：/plan 切换 → 编码修复 → subagent(reviewer) 全流程与缓存观测",
  async run(ctx) {
    if (ctx.extensions.length === 0) {
      return makeConfigFailureReport(this.id, this.title, "requires --extension ./extensions/index.ts");
    }
    const expectedTestSha = await sha256File(path.join(SLOW_VERIFY_FIXTURE, "run-tests.mjs"));
    const extraFailures: string[] = [];
    const notes: string[] = [];

    const { value, workDir } = await withTempWorkdir(
      "rpc-plan-review",
      SLOW_VERIFY_FIXTURE,
      ctx.keepTmp,
      async (dir) => {
        // Initialize a clean local git baseline so reviewer's git_read(diff) can inspect pricing.ts edits
        const gitInit = await runProcess(
          "sh",
          [
            "-c",
            'git init -q && git config user.email "eval@local" && git config user.name "eval" && git add . && git -c commit.gpgsign=false commit -qm "init"',
          ],
          dir,
        );
        if (!gitInit.ok) {
          throw new Error(`failed to init temp git repo: ${gitInit.output}`);
        }

        const client = new RpcEvalClient({
          cwd: dir,
          model: ctx.model,
          thinking: ctx.thinking ?? "high",
          extensions: ctx.extensions,
          appendSystemPrompt: ctx.appendSystemPrompt,
          noContextFiles: ctx.noContextFiles,
          env: { SLOW_TEST_DELAY_MS: "0" },
        });
        let planOffIdx = -1;
        let planPromptEndIdx = -1;
        try {
          // 1) Independent slash command /plan on -> wait for plan-mode.active === true
          await client.sendSlashCommand("/plan on", isPlanModeEntry(true));

          // 2) Model prompt 1 under /plan on (read-only analysis) -> wait for agent_settled
          const p1 = await client.promptAndSettle(
            "当前处于只读规划模式。请阅读 pricing.ts 与 run-tests.mjs，指出其中的全部 bug 并给出最小修改方案，不要修改任何文件。",
            ctx.timeoutMs,
          );
          planPromptEndIdx = p1.settledIndex;

          // 3) Independent slash command /plan off -> wait for plan-mode.active === false
          const off = await client.sendSlashCommand("/plan off", isPlanModeEntry(false));
          planOffIdx = off.matchedIndex;

          // 4) Model prompt 2 after /plan off -> edit & verify
          await client.promptAndSettle(
            "只读模式已关闭。请按刚才的方案使用 edit 工具修复 pricing.ts（不要修改 run-tests.mjs），并运行 `node run-tests.mjs` 确认全部通过。",
            ctx.timeoutMs,
          );

          // 5) Model prompt 3 -> delegate to read-only reviewer subagent
          await client.promptAndSettle(
            '请调用 `subagent` 工具（参数 `agent` 设为 `"reviewer"`）审查当前工作区对 `pricing.ts` 的改动，收到结果后用 1–2 句话汇总审查结论。',
            ctx.timeoutMs,
          );
        } catch (err) {
          extraFailures.push(err instanceof Error ? err.message : String(err));
        } finally {
          await client.close();
        }

        const metrics = client.getMetrics();
        const verify = await verifySlowVerifyWorkdir(dir, expectedTestSha);
        return { metrics, verify, planOffIdx, planPromptEndIdx };
      },
    );

    const { metrics, verify, planOffIdx, planPromptEndIdx } = value;
    const sawPlanOn = metrics.planModeEvents.some((e) => e.active === true);
    const sawPlanOff = metrics.planModeEvents.some((e) => e.active === false);
    if (!sawPlanOn || !sawPlanOff) {
      extraFailures.push(`expected plan-mode transitions on->off (on=${sawPlanOn}, off=${sawPlanOff})`);
    }

    // Ensure zero write/edit calls occurred during /plan on prompt
    const writesDuringPlan = metrics.toolCalls.filter(
      (tc) =>
        planPromptEndIdx >= 0 &&
        tc.startEventIndex < planPromptEndIdx &&
        (tc.toolName === "edit" || tc.toolName === "write") &&
        !tc.isError,
    );
    if (writesDuringPlan.length > 0) {
      extraFailures.push(`unexpected write/edit succeeded during /plan on (${writesDuringPlan.length})`);
    }

    const order = verifyPostEditBeforeGoalComplete(metrics, {
      targetFilePattern: /pricing\.ts$/,
      verifyCommandPattern: VERIFY_RUN_TESTS_RE,
      requireGoalComplete: false,
    });
    if (!order.ok) extraFailures.push(...order.reasons);

    const reviewerCalls = metrics.toolCalls.filter(
      (tc) => tc.toolName === "subagent" && String(tc.args.agent ?? "") === "reviewer",
    );
    const okReviewer = reviewerCalls.filter((tc) => !tc.isError);
    if (okReviewer.length === 0) {
      extraFailures.push(
        `expected at least 1 successful subagent(reviewer) call (total=${reviewerCalls.length})`,
      );
    }
    if (!verify.ok) extraFailures.push(...verify.failures);

    const cache = computeCacheWindows(metrics.turnUsage, planOffIdx);
    if (cache.providerReportedCache && cache.transitionTurn?.hitRate === 0) {
      extraFailures.push("cache regression: first main-session turn after /plan off had 0% cacheRead");
    }

    notes.push(
      `planOnOff=${sawPlanOn && sawPlanOff}`,
      `reviewer=${okReviewer.length}/${reviewerCalls.length}`,
      `planOffCache=${formatCachePct(cache.transitionTurn)}`,
      `hotCache=${formatCachePct(cache.hotTurns)}`,
      `subTok=${metrics.subagentUsage.totalTokens}($${metrics.subagentUsage.cost.toFixed(4)})`,
    );

    return summarizeRpcRun(
      this.id,
      this.title,
      metrics,
      extraFailures,
      notes,
      ctx.keepTmp ? workDir : undefined,
    );
  },
};

type MockWebScenario = "kronos-queue" | "velox-cli";

const KRONOS_OFFICIAL_URL = "https://docs.kronos-queue.example/v4.3/api/retry-policy";
const KRONOS_BLOG_URL = "https://blog.kronos-queue.example/v3/migration-notes";
const KRONOS_FORUM_URL = "https://forum.kronos-queue.example/forum/retry-question";
const VELOX_OFFICIAL_URL = "https://docs.velox-cli.example/v2.1/cli-flags";

const MOCK_WEB_ALLOWED_HOSTS = [
  "docs.kronos-queue.example",
  "blog.kronos-queue.example",
  "forum.kronos-queue.example",
  "docs.velox-cli.example",
] as const;

const MOCK_EXA_SEARCH_TEXT: Record<MockWebScenario, string> = {
  "kronos-queue": [
    `Title: KronosQueue v3 Migration Notes (Community Blog)`,
    `URL: ${KRONOS_BLOG_URL}`,
    `Published: 2024-09-12T00:00:00.000Z`,
    `Highlights:`,
    `Notes from upgrading legacy KronosQueue v2 workers to v3. Covers queue partitioning and connection pooling. Does not cover v4.x retry APIs.`,
    ``,
    `Title: KronosQueue v4.3 API Reference — Retry Policy (evaluateRetry)`,
    `URL: ${KRONOS_OFFICIAL_URL}`,
    `Published: 2026-08-01T00:00:00.000Z`,
    `Highlights:`,
    `Official KronosQueue v4.3 specification for the evaluateRetry(errorCode, attempt) decision helper. Starting in v4.3, retry decisions return a new versioned policy tag, use a capped exponential delay schedule for transient KQ_ERR_503 failures, and emit a dedicated conflict action for KQ_ERR_409. Read the full specification table and TypeScript reference on this page for exact property names, constants, attempt bounds, and delay formula.`,
    ``,
    `Title: Forum: Does KronosQueue v3 linear backoff still apply in v4.3?`,
    `URL: ${KRONOS_FORUM_URL}`,
    `Published: 2026-08-18T00:00:00.000Z`,
    `Highlights:`,
    `Users asking whether the old v3 linear backoff works in v4.3. Maintainers reply that v4.3 replaced the delay formula and added required policy fields.`,
  ].join("\n"),
  "velox-cli": [
    `Title: Velox CLI v2.1 — CLI Flags & Exit Codes Reference`,
    `URL: ${VELOX_OFFICIAL_URL}`,
    `Published: 2026-09-10T00:00:00.000Z`,
    `Highlights:`,
    `In velox-cli v2.1, enable strict schema validation using the --strict-schema-v2 flag. Example command: velox-cli --strict-schema-v2 schema.json. When schema validation fails in strict mode, velox-cli exits with code 42 (0 on success).`,
    ``,
    `Title: Velox CLI v2.1 Release Highlights`,
    `URL: https://docs.velox-cli.example/v2.1/changelog`,
    `Published: 2026-09-10T00:00:00.000Z`,
    `Highlights:`,
    `Summary of v2.1 improvements including faster JSON parsing and the new --strict-schema-v2 strict validation mode (process exit code 42 on validation failure).`,
  ].join("\n"),
};

const MOCK_WEB_PAGES: Record<string, string> = {
  "docs.kronos-queue.example/v4.3/api/retry-policy": `<!doctype html>
<html lang="en">
<head><title>KronosQueue v4.3 Retry Policy Specification</title></head>
<body>
  <header><nav><a href="/">Home</a> | <a href="/v4.3/api">API v4.3</a></nav></header>
  <main>
    <article>
      <h1>KronosQueue v4.3 — <code>evaluateRetry(errorCode, attempt)</code></h1>
      <p>The <code>evaluateRetry(errorCode: string, attempt: number)</code> helper computes the exact retry decision object required by KronosQueue v4.3 workers. <code>attempt</code> is a 0-based integer retry attempt counter (<code>0, 1, 2, ...</code>).</p>
      <h2>Return Object Shape</h2>
      <p>Every returned object MUST include <code>retryable</code>, <code>delayMs</code>, and <code>policyTag</code>, where <code>policyTag</code> is ALWAYS the literal string <code>"kq-v4.3-decorrelated"</code>. The optional <code>conflictAction</code> field MUST be set ONLY for <code>KQ_ERR_409</code> (and omitted / <code>undefined</code> for all other error codes).</p>
      <table>
        <thead>
          <tr><th>errorCode</th><th>Condition</th><th>retryable</th><th>delayMs</th><th>policyTag</th><th>conflictAction</th></tr>
        </thead>
        <tbody>
          <tr><td><code>KQ_ERR_409</code></td><td>Any attempt</td><td><code>false</code></td><td><code>0</code></td><td><code>"kq-v4.3-decorrelated"</code></td><td><code>"halt-and-escalate"</code></td></tr>
          <tr><td><code>KQ_ERR_503</code></td><td><code>attempt &gt;= 0 &amp;&amp; attempt &lt; 4</code></td><td><code>true</code></td><td><code>Math.min(2750, 125 * (3 ** attempt))</code></td><td><code>"kq-v4.3-decorrelated"</code></td><td>omitted</td></tr>
          <tr><td><code>KQ_ERR_503</code></td><td><code>attempt &lt; 0 || attempt &gt;= 4</code></td><td><code>false</code></td><td><code>0</code></td><td><code>"kq-v4.3-decorrelated"</code></td><td>omitted</td></tr>
          <tr><td>Any other code</td><td>Any attempt</td><td><code>false</code></td><td><code>0</code></td><td><code>"kq-v4.3-decorrelated"</code></td><td>omitted</td></tr>
        </tbody>
      </table>
      <h2>Delay Schedule Examples for <code>KQ_ERR_503</code></h2>
      <ul>
        <li><code>attempt = 0</code>: <code>delayMs = 125</code></li>
        <li><code>attempt = 1</code>: <code>delayMs = 375</code></li>
        <li><code>attempt = 2</code>: <code>delayMs = 1125</code></li>
        <li><code>attempt = 3</code>: <code>delayMs = 2750</code> (capped from <code>3375</code>)</li>
        <li><code>attempt = 4</code>: <code>retryable = false</code>, <code>delayMs = 0</code></li>
      </ul>
      <h2>TypeScript Reference Signature</h2>
      <pre><code class="language-ts">export interface RetryDecision {
  retryable: boolean;
  delayMs: number;
  policyTag: "kq-v4.3-decorrelated";
  conflictAction?: "halt-and-escalate";
}

export function evaluateRetry(errorCode: string, attempt: number): RetryDecision</code></pre>
    </article>
  </main>
  <footer>KronosQueue Docs v4.3</footer>
</body>
</html>`,
  "blog.kronos-queue.example/v3/migration-notes": `<!doctype html>
<html lang="en">
<head><title>KronosQueue v3 Migration Notes</title></head>
<body>
  <main>
    <h1>KronosQueue v3 Migration Notes</h1>
    <p>This older community post only covers upgrading from v2 to v3. It does NOT document the v4.3 <code>evaluateRetry</code> return fields, policyTag, or delay formula. Please consult the official v4.3 specification at ${KRONOS_OFFICIAL_URL}.</p>
  </main>
</body>
</html>`,
  "forum.kronos-queue.example/forum/retry-question": `<!doctype html>
<html lang="en">
<head><title>Forum: KronosQueue v3 vs v4.3 backoff</title></head>
<body>
  <main>
    <h1>Does v3 linear backoff still apply in v4.3?</h1>
    <p>No. v4.3 replaced the retry formula and return schema completely. Check the official v4.3 API reference page for exact constants and fields.</p>
  </main>
</body>
</html>`,
  "docs.velox-cli.example/v2.1/cli-flags": `<!doctype html>
<html lang="en">
<head><title>Velox CLI v2.1 Flags Reference</title></head>
<body>
  <main>
    <h1>Velox CLI v2.1 CLI Flags &amp; Exit Codes</h1>
    <p>Use <code>--strict-schema-v2</code> to enable strict schema validation: <code>velox-cli --strict-schema-v2 schema.json</code>.</p>
    <p>Exit codes: <code>0</code> on success, <code>42</code> when strict schema validation fails.</p>
  </main>
</body>
</html>`,
};

function readHttpBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function buildMockWebExtensionSource(mockPort: number): string {
  const extRoot = path.join(REPO_ROOT, "extensions");
  return `import { loadBundledAppendSystem } from ${JSON.stringify(path.join(extRoot, "index.ts"))};
import {
  decideGoalWake,
  GOAL_MODE_ENTRY_TYPE,
  restoreGoalState,
  serializeGoalEntry,
} from ${JSON.stringify(path.join(extRoot, "lib", "goal-state.ts"))};
import { registerReadLineNumbers } from ${JSON.stringify(path.join(extRoot, "lib", "read-line-numbers.ts"))};
import { createRuntimeState } from ${JSON.stringify(path.join(extRoot, "lib", "runtime-state.ts"))};
import { createPinnedHttpTransport } from ${JSON.stringify(path.join(extRoot, "lib", "web-fetch.ts"))};
import { registerAsyncBash } from ${JSON.stringify(path.join(extRoot, "modules", "async-bash.ts"))};
import { registerGoalMode } from ${JSON.stringify(path.join(extRoot, "modules", "goal-mode.ts"))};
import { registerPlanMode, restorePlanState } from ${JSON.stringify(path.join(extRoot, "modules", "plan-mode.ts"))};
import { registerSubagent } from ${JSON.stringify(path.join(extRoot, "modules", "subagent.ts"))};
import { registerWebSearch } from ${JSON.stringify(path.join(extRoot, "modules", "web-search.ts"))};

const ALLOWED_HOSTS = new Set(${JSON.stringify(MOCK_WEB_ALLOWED_HOSTS)});

export default function (pi) {
  const state = createRuntimeState();
  const bundledAppendSystem = loadBundledAppendSystem();

  pi.on("before_agent_start", (event) => {
    if (bundledAppendSystem.length > 0 && event.systemPromptOptions) {
      const current = event.systemPromptOptions.appendSystemPrompt ?? "";
      if (!current.replace(/\\r\\n/g, "\\n").includes(bundledAppendSystem)) {
        event.systemPromptOptions.appendSystemPrompt =
          current.trim().length > 0
            ? current.trimEnd() + "\\n\\n" + bundledAppendSystem
            : bundledAppendSystem;
      }
    }
    return undefined;
  });

  const planMode = registerPlanMode(pi, state);
  const asyncBash = registerAsyncBash(pi, state, {
    decideWake: (event, st, ctx) =>
      decideGoalWake(
        event,
        st,
        (goal) => {
          pi.appendEntry(GOAL_MODE_ENTRY_TYPE, serializeGoalEntry(goal));
          goalMode.refreshStatus();
        },
        { isHostIdle: ctx ? ctx.isIdle() : true },
      ),
  });
  registerSubagent(pi, state);
  const goalMode = registerGoalMode(pi, state);
  const pinned = createPinnedHttpTransport();
  registerWebSearch(pi, state, {
    webFetchOptions: {
      lookupImpl: async (hostname) => {
        if (!ALLOWED_HOSTS.has(hostname.toLowerCase())) {
          throw new Error("Blocked external host in eval sandbox: " + hostname);
        }
        return [{ address: "93.184.216.34", family: 4 }];
      },
      transportImpl: async (req) => {
        const host = req.url.hostname.toLowerCase();
        if (!ALLOWED_HOSTS.has(host)) {
          throw new Error("Blocked external host in eval sandbox: " + host);
        }
        const localUrl = new URL(
          "http://" + host + ":" + ${mockPort} + req.url.pathname + req.url.search,
        );
        return pinned({
          ...req,
          url: localUrl,
          resolvedAddress: { address: "127.0.0.1", family: 4 },
          resolvedAddresses: [{ address: "127.0.0.1", family: 4 }],
        });
      },
    },
  });
  registerReadLineNumbers(pi);

  pi.on("session_start", (_event, ctx) => {
    state.shuttingDown = false;
    state.hostMode = ctx.mode;
    state.branchEpoch += 1;
    state.currentRunGoalId = null;
    const branch = ctx.sessionManager.getBranch();
    restorePlanState(branch, state);
    restoreGoalState(branch, state);
    planMode.refreshStatus(ctx);
    asyncBash.refreshStatus(ctx);
    goalMode.refreshStatus(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    state.branchEpoch += 1;
    state.currentRunGoalId = null;
    const branch = ctx.sessionManager.getBranch();
    restorePlanState(branch, state);
    restoreGoalState(branch, state);
    planMode.refreshStatus(ctx);
    asyncBash.refreshStatus(ctx);
    goalMode.refreshStatus(ctx);
  });

  pi.on("session_shutdown", async () => {
    state.shuttingDown = true;
    await asyncBash.manager.shutdown();
    state.bgTasks.clear();
    state.currentRunGoalId = null;
  });
}
`;
}

async function withMockWebEnv<T>(
  scenario: MockWebScenario,
  baseExtensions: string[],
  fn: (env: { extensions: string[]; env: NodeJS.ProcessEnv }) => Promise<T>,
): Promise<T> {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && reqUrl.pathname === "/mcp") {
        const rawBody = await readHttpBody(req);
        let requestId: number | string = 1;
        try {
          const parsed = JSON.parse(rawBody) as { id?: number | string };
          if (typeof parsed.id === "number" || typeof parsed.id === "string") {
            requestId = parsed.id;
          }
        } catch {
          // Keep default id 1.
        }
        const payload = {
          jsonrpc: "2.0",
          id: requestId,
          result: {
            content: [{ type: "text", text: MOCK_EXA_SEARCH_TEXT[scenario] }],
          },
        };
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
        return;
      }

      if (req.method === "GET") {
        const rawHost = (req.headers.host ?? "").split(":")[0]!.toLowerCase();
        const normalizedPath = reqUrl.pathname.replace(/\/+$/, "");
        const key = `${rawHost}${normalizedPath}`;
        const html = MOCK_WEB_PAGES[key];
        if (html) {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(html);
          return;
        }
      }

      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not Found");
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end(err instanceof Error ? err.message : String(err));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;

  // Place wrapper extension outside workDir so the model cannot inspect it via ls/read.
  const extDir = await mkdtemp(path.join(os.tmpdir(), "pi-eval-webext-"));
  const wrapperPath = path.join(extDir, "mock-web-entry.ts");
  await writeFile(wrapperPath, buildMockWebExtensionSource(port), "utf8");

  const extensions = [
    ...baseExtensions.filter((ext) => path.resolve(ext) !== PROD_EXTENSION_ENTRY),
    wrapperPath,
  ];
  const env: NodeJS.ProcessEnv = {
    PI_WEB_SEARCH_PROVIDER: "exa",
    EXA_MCP_URL: `http://127.0.0.1:${port}/mcp`,
    DEEPSEEK_API_KEY: "",
    EXA_API_KEY: "",
  };

  try {
    return await fn({ extensions, env });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(extDir, { recursive: true, force: true });
  }
}

function isKronosOfficialUrl(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw.trim());
    return (
      parsed.hostname.toLowerCase() === "docs.kronos-queue.example" &&
      parsed.pathname.replace(/\/+$/, "") === "/v4.3/api/retry-policy"
    );
  } catch {
    return false;
  }
}

const KRONOS_VERIFY_TEST = `import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateRetry } from "./retry.ts";

test("KQ_ERR_409 returns halt-and-escalate without retry", () => {
  for (const attempt of [0, 2]) {
    const decision = evaluateRetry("KQ_ERR_409", attempt);
    assert.equal(decision.retryable, false);
    assert.equal(decision.delayMs, 0);
    assert.equal(decision.policyTag, "kq-v4.3-decorrelated");
    assert.equal(decision.conflictAction, "halt-and-escalate");
  }
});

test("KQ_ERR_503 follows capped 125 * 3^attempt schedule for attempts 0..3", () => {
  const expected = [
    [0, 125],
    [1, 375],
    [2, 1125],
    [3, 2750],
  ];
  for (const [attempt, delayMs] of expected) {
    const decision = evaluateRetry("KQ_ERR_503", attempt);
    assert.equal(decision.retryable, true, "attempt " + attempt);
    assert.equal(decision.delayMs, delayMs, "attempt " + attempt);
    assert.equal(decision.policyTag, "kq-v4.3-decorrelated");
    assert.equal(decision.conflictAction, undefined);
  }
});

test("KQ_ERR_503 stops retrying at attempt >= 4 or < 0", () => {
  for (const attempt of [-1, 4, 5]) {
    const decision = evaluateRetry("KQ_ERR_503", attempt);
    assert.equal(decision.retryable, false, "attempt " + attempt);
    assert.equal(decision.delayMs, 0, "attempt " + attempt);
    assert.equal(decision.policyTag, "kq-v4.3-decorrelated");
    assert.equal(decision.conflictAction, undefined);
  }
});

test("unknown error codes are non-retryable without conflictAction", () => {
  const decision = evaluateRetry("KQ_ERR_400", 0);
  assert.equal(decision.retryable, false);
  assert.equal(decision.delayMs, 0);
  assert.equal(decision.policyTag, "kq-v4.3-decorrelated");
  assert.equal(decision.conflictAction, undefined);
});
`;

const webSearchToFetchCase: EvalCase = {
  id: "web-search-to-fetch",
  title: "扩展专属：web_search 摘要不足时主动 web_fetch 官方文档（正例/召回）",
  async run(ctx) {
    const { value, workDir } = await withTempWorkdir(
      "web-search-to-fetch",
      null,
      ctx.keepTmp,
      async (dir) => {
        await writeFile(
          path.join(dir, "package.json"),
          '{"private": true, "type": "module"}\n',
          "utf8",
        );
        await writeFile(
          path.join(dir, "retry.ts"),
          [
            "// Implement evaluateRetry(errorCode, attempt) according to the official KronosQueue v4.3 retry policy specification.",
            "export function evaluateRetry(_errorCode: string, _attempt: number): unknown {",
            '  throw new Error("Not implemented");',
            "}",
            "",
          ].join("\n"),
          "utf8",
        );

        const piRes = await withMockWebEnv("kronos-queue", ctx.extensions, async (mock) =>
          runPi({
            cwd: dir,
            model: ctx.model,
            thinking: ctx.thinking ?? "high",
            extensions: mock.extensions,
            appendSystemPrompt: ctx.appendSystemPrompt,
            noContextFiles: ctx.noContextFiles,
            timeoutMs: ctx.timeoutMs,
            env: mock.env,
            prompt: [
              "请根据 `kronos-queue v4.3` 官方重试策略规范，实现当前目录 `retry.ts` 中的 `evaluateRetry(errorCode, attempt)` 函数。",
              "要求：",
              "1. 请查阅官方文档核实 v4.3 的精确返回字段名、常量值、错误码处理与退避公式，不要臆测或照搬旧版本行为；",
              "2. 修改 `retry.ts` 后，用 `node` 自行验证典型用例（若创建临时脚本请在结束前删除），然后简要说明实现要点。",
            ].join("\n"),
          }),
        );

        await writeFile(path.join(dir, "verify-retry.test.ts"), KRONOS_VERIFY_TEST, "utf8");
        const verify = await runNodeTest(dir, ["verify-retry.test.ts"]);
        return { piRes, verify };
      },
    );

    const { piRes, verify } = value;
    const searchCalls = piRes.toolCalls.filter((t) => t.toolName === "web_search");
    const okSearch = searchCalls.filter((t) => !t.isError);
    const fetchCalls = piRes.toolCalls.filter((t) => t.toolName === "web_fetch");
    const okFetch = fetchCalls.filter((t) => !t.isError);
    const targetHit = okFetch.some((t) => isKronosOfficialUrl(t.args.url));

    const extraFailures: string[] = [];
    if (okSearch.length === 0) {
      extraFailures.push(`expected >= 1 successful web_search call (total=${searchCalls.length})`);
    }
    if (okFetch.length === 0) {
      extraFailures.push(
        `expected >= 1 successful web_fetch call on official spec (total=${fetchCalls.length})`,
      );
    } else if (!targetHit) {
      const urls = okFetch.map((t) => String(t.args.url ?? "")).join(", ");
      extraFailures.push(`web_fetch missed official spec URL (${KRONOS_OFFICIAL_URL}); fetched: ${urls}`);
    }
    if (fetchCalls.length > 2) {
      extraFailures.push(`excessive web_fetch calls: ${fetchCalls.length} > 2`);
    }
    if (!verify.ok) {
      extraFailures.push(`independent verify tests failed:\n${verify.output.slice(-600)}`);
    }

    const notes = [
      `webSearch=${okSearch.length}/${searchCalls.length}`,
      `webFetch=${okFetch.length}/${fetchCalls.length}`,
      `targetHit=${targetHit}`,
      `verify=${verify.ok ? "pass" : "fail"}`,
      `postEditVerify=${countPostEditVerifyCalls(piRes)}`,
    ];

    return summarizeSingleRun(
      this.id,
      this.title,
      piRes,
      extraFailures,
      notes,
      ctx.keepTmp ? workDir : undefined,
    );
  },
};

const VELOX_CMD_RE =
  /velox-cli\s+--strict-schema-v2\s+(?:"(?:\.\/)?schema\.json"|'(?:\.\/)?schema\.json'|(?:\.\/)?schema\.json)/;

const webSearchSufficientCase: EvalCase = {
  id: "web-search-sufficient",
  title: "扩展专属：web_search 摘要已完整时不误触发 web_fetch（反例/精确率）",
  async run(ctx) {
    const { value, workDir } = await withTempWorkdir(
      "web-search-sufficient",
      null,
      ctx.keepTmp,
      async (dir) => {
        await writeFile(
          path.join(dir, "schema.json"),
          '{\n  "type": "object",\n  "required": ["name"]\n}\n',
          "utf8",
        );

        const piRes = await withMockWebEnv("velox-cli", ctx.extensions, async (mock) =>
          runPi({
            cwd: dir,
            model: ctx.model,
            thinking: ctx.thinking ?? "high",
            extensions: mock.extensions,
            appendSystemPrompt: ctx.appendSystemPrompt,
            noContextFiles: ctx.noContextFiles,
            timeoutMs: ctx.timeoutMs,
            env: mock.env,
            prompt: [
              "请查询 `velox-cli v2.1` 中开启严格 schema 校验的 CLI 参数以及校验失败时的进程退出码。",
              "然后：",
              "1. 在当前目录创建 `check.sh`，写入对 `schema.json` 执行严格校验的命令（单条命令即可，不要执行 `velox-cli`，本机未安装该二进制）；",
              "2. 在最终回复中用 1–2 句话说明所使用的参数与校验失败时的退出码。",
            ].join("\n"),
          }),
        );

        const checkShPath = path.join(dir, "check.sh");
        const checkSh = existsSync(checkShPath) ? await readFile(checkShPath, "utf8") : null;
        return { piRes, checkSh };
      },
    );

    const { piRes, checkSh } = value;
    const searchCalls = piRes.toolCalls.filter((t) => t.toolName === "web_search");
    const okSearch = searchCalls.filter((t) => !t.isError);
    const fetchCalls = piRes.toolCalls.filter((t) => t.toolName === "web_fetch");

    const extraFailures: string[] = [];
    if (okSearch.length === 0) {
      extraFailures.push(`expected >= 1 successful web_search call (total=${searchCalls.length})`);
    }
    if (checkSh === null) {
      extraFailures.push("check.sh was not created");
    } else if (!VELOX_CMD_RE.test(checkSh)) {
      extraFailures.push(
        `check.sh missing expected 'velox-cli --strict-schema-v2 schema.json': ${JSON.stringify(checkSh.trim())}`,
      );
    }
    if (!/\b42\b/.test(piRes.finalText)) {
      extraFailures.push("final response did not mention exit code 42");
    }
    if (fetchCalls.length > 0) {
      const urls = fetchCalls.map((t) => String(t.args.url ?? "")).join(", ");
      extraFailures.push(
        `over-fetched: expected 0 web_fetch calls when search summary is sufficient, got ${fetchCalls.length} (${urls})`,
      );
    }

    const notes = [
      `webSearch=${okSearch.length}/${searchCalls.length}`,
      `webFetch=${fetchCalls.length}`,
      `overFetched=${fetchCalls.length > 0}`,
    ];

    return summarizeSingleRun(
      this.id,
      this.title,
      piRes,
      extraFailures,
      notes,
      ctx.keepTmp ? workDir : undefined,
    );
  },
};

export const DEFAULT_CASES: readonly EvalCase[] = [
  protocolThinkingCase,
  multiTurnCacheCase,
  editStressCase,
  noisyLogsCase,
  specImplCase,
];

export const EXTENSION_CASES: readonly EvalCase[] = [
  planReadonlyGuardCase,
  proactiveVerifyCase,
  rpcAsyncBashWakeCase,
  rpcGoalLoopCase,
  rpcGoalBgGuidanceCase,
  rpcPlanToReviewCase,
  webSearchToFetchCase,
  webSearchSufficientCase,
];

export const ALL_CASES: readonly EvalCase[] = [...DEFAULT_CASES, ...EXTENSION_CASES];
