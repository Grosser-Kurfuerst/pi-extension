import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  runNodeTest,
  runPi,
  withTempWorkdir,
  type PiRunResult,
  type ThinkingLevel,
  type UsageTotals,
} from "./pi-runner.ts";

const EVALS_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(EVALS_DIR, "fixtures");

export interface EvalRunContext {
  model: string;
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
  title: "协议与思考挡位冒烟 (low / high / max)",
  async run(ctx) {
    const levels: ThinkingLevel[] = ["low", "high", "max"];
    const expected = String(137 * 29 + 14); // 3987
    const failures: string[] = [];
    const notes: string[] = [];
    const usage: UsageTotals = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: 0,
    };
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
        usage.input += res.usage.input;
        usage.output += res.usage.output;
        usage.cacheRead += res.usage.cacheRead;
        usage.cacheWrite += res.usage.cacheWrite;
        usage.totalTokens += res.usage.totalTokens;
        usage.cost += res.usage.cost;

        const levelFailures: string[] = [];
        const thinkingChars = res.thinkingBlocks.reduce((sum, b) => sum + b.length, 0);

        if (res.exitCode !== 0 || !res.settled || res.errors.length > 0) {
          levelFailures.push(
            `[${level}] exit=${res.exitCode} settled=${res.settled} errors=${res.errors.join("; ") || res.stderr.trim()}`,
          );
        } else {
          if (thinkingChars === 0) {
            levelFailures.push(`[${level}] missing thinking block`);
          }
          if (THINK_TAG_RE.test(res.allAssistantText)) {
            levelFailures.push(`[${level}] leaked <think> tags into text`);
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
          thinking: "high",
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
          thinking: "high",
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
          thinking: "high",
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
          thinking: "high",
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
          thinking: "low",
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
          thinking: "high",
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

export const DEFAULT_CASES: readonly EvalCase[] = [
  protocolThinkingCase,
  multiTurnCacheCase,
  editStressCase,
  noisyLogsCase,
  specImplCase,
];

export const EXTENSION_CASES: readonly EvalCase[] = [planReadonlyGuardCase, proactiveVerifyCase];

export const ALL_CASES: readonly EvalCase[] = [...DEFAULT_CASES, ...EXTENSION_CASES];
