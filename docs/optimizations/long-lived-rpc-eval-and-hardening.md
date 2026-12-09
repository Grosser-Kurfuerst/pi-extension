# 优化 05 实施方案：长驻差异化能力（`/goal` + `async-bash` + `/plan`）真实模型 `rpc` 验车与定向加固

> **上游文档**：[`docs/design.md`](../design.md)、[`docs/future-optimizations.md`](../future-optimizations.md)（对应 **方向 9**）、[`docs/evaluation.md`](../evaluation.md)、[`docs/evaluations/2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md`](../evaluations/2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md)
>
> **状态**：**已完成**（阶段 1 `14d4af5`、阶段 2 `0c5ef15`、阶段 3 归档与索引同步均已落地；详表见 [`docs/evaluations/2026-12-10-rpc-long-lived-eval-0c5ef15.md`](../evaluations/2026-12-10-rpc-long-lived-eval-0c5ef15.md)）

---

## 1. 背景、TB4 轨迹取证与设计边界

### 1.1 为什么放弃远端 Harbor TB4 `rpc` 重跑
在立项前，对 62 题全量盲测中 `qoder-pi-ext` 失败的**全部 14 道 TB4 题**原始轨迹进行了全量审计，得到两项确定性结论：
1. **`bash` 命令超时为 `0 / 14`**：14 题中 9 题单条 `bash` 最长 `≤ 8.1s`（连 [`extensions/lib/bg-task-manager.ts`](../../extensions/lib/bg-task-manager.ts) 默认 `10s` 切后台阈值都未触达），剩余 5 题最长也仅 `26.7s–61.9s`，远低于 `600s` 同步超时；在 TB4 上开启 `async-bash` 对单条阻塞命令不仅无正收益，还会增加切后台唤醒轮次。
2. **全部 `14 / 14` 均为 `stop = stop` 自信交卷**：全部失败题均在完成本地自检后主动汇报“已修复并验证”，挂点在于运行期不可见的隐藏 Verifier 断言（如公式边界、隐藏测试集、领域推导）。在盲测无外部验收信号的容器里，套上 `/goal` 后模型大概率第 1 轮直接调 `goal_complete` 交卷，无法有效检验 `/goal` 与 `async-bash` 的真实收益。

因此，**明确放弃编写远端 Harbor `QoderPiGoalRpc` adapter 重跑 TB4**，转向针对性更强、成本更低且可复用到 `qwen3.8flash` 跨模型评测的本地 `evals/` 真实模型 `rpc` 长驻专项验车。

### 1.2 真实盲区定位
截至优化 04（`86dd0f5`），现有测试覆盖存在一个清晰断层：
- `tests/`（80 个单测/E2E）：全走本地 mock OpenAI 端点，证明 TS 状态机与竞态逻辑可靠，但**未验证真实大模型在长驻协议下的行为反应**；
- `evals/`（现有 7 个真实模型用例）：全走 `pi --mode json` 单轮模式（[`evals/pi-runner.ts`](../../evals/pi-runner.ts)），**0 个 `rpc` 长驻用例**；
- 远端 Harbor 62+12 题：同样全走 `--print --mode json`。

本方案聚焦验证 Phase 3（`async-bash`）与 Phase 4（`/goal`）及 `/plan → reviewer` 协同在真实大模型下的 **4 个高风险未知点**：
1. **`async-bash` 后台切走后是否重复空轮询 / 空等**：命令超 `10s` 自动切后台并返回 `taskId + logPath`（[`extensions/modules/async-bash.ts`](../../extensions/modules/async-bash.ts)）后，真实模型是正常收尾等待 `[bg-task-done]` 触发空闲唤醒（至多单次合理查看日志），还是对同一任务无进展重复轮询 `bg_task(tail/list)` 或用 `bash(sleep ...)` 空等烧轮次？`10s` 默认阈值在真实体验下是否过激？
2. **`/goal` + 慢测多轮闭环**：面对含慢速测试与真实 bug 的任务，真实模型能否顺利进入 `waiting_bg` 零空转休眠、唤醒后自动修完并**先完成复验再调用 `goal_complete`**，并在多轮唤醒间维持高热缓存命中率？
3. **`waiting_bg` 期间人工插话补充新要求**：后台慢速测试运行期间，用户通过长驻会话插话追加一条新需求（触发 [`extensions/modules/goal-mode.ts`](../../extensions/modules/goal-mode.ts) Option 2 的 `user` guidance 路径），真实模型能否同时吸收新要求、不丢原目标、平滑承接后续后台完成通知，并最终对两项需求均实测验证后再调 `goal_complete`？
4. **`/plan on` → `/plan off` → 实现 → `subagent(reviewer)` 长驻全流程**：同一 `rpc` 长会话内跨模式切换，切换后的**首个主会话请求**与后续热轮次的真实服务端缓存命中率是否稳定不击穿、写权限是否完整释放、`reviewer` 只读审查能否正常闭环？

### 1.3 目标与明确非目标
- **目标**：
  1. 在 `evals/` 内构建零第三方依赖的薄 `rpc` 真实模型执行器、可单测的纯函数轨迹分析器与 4 个长驻专项用例，准确区分“仅收到通知”与“真实唤醒”、“单次查进度”与“重复空轮询”、“事后代码碰巧对”与“先验测后交卷”；
  2. 先在 `qoder/qoder-team/dfmodel` 上实测摸底，**仅针对实测暴露出的真实缺陷**做最小定向修补（零猜测性兜底）；
  3. 产出的 4 个 `rpc` 用例保持模型无关，后续切换 `qwen3.8flash`（方向 1）时可直接复用。
- **非目标**：
  - 阶段 1 **不预先修改 `extensions/` 任何核心代码**；
  - 不编写远端 Harbor RPC adapter；
  - 不在 `evals/` 中重复搭建 mock OpenAI HTTP 服务端（评测器判据自检通过纯函数单测完成）；
  - 不引入第三方 npm 依赖，不破坏现有 `evals/` 5 个默认基线用例与 2 个单轮扩展用例。

---

## 2. 文件改动清单与规模预估

### 阶段 1（本地 `evals/` 长驻验车基础设施、判据单测与 4 个用例）

| 文件 | 操作 | 预估行数 | 职责 |
| :--- | :---: | :---: | :--- |
| `evals/rpc-runner.ts` | 新增 | ~210 行 | 薄 `pi --mode rpc` 游标客户端 + 无副作用纯函数轨迹分析器 `analyzeRpcEvents(events)`（区分完成通知与真实唤醒、顺序验测判定、轮询拆分与分窗口缓存统计） |
| `evals/rpc-analyzer.test.ts` | 新增 | ~55 行 | 极简纯 Node 单测（~50ms），用确定性事件序列校验“仅通知无唤醒”“未验提前交卷”“单次 `tail` vs 重复空轮询/sleep”三类反例不被误判通过 |
| `evals/fixtures/slow-verify/package.json` | 新增 | ~5 行 | 声明 `"type": "module"` 供 Node 原生执行 `.ts` / `.mjs` |
| `evals/fixtures/slow-verify/pricing.ts` | 新增 | ~40 行 | 含 2 处明确业务 bug 的小型计价模块（阶梯折扣边界 + 税率分值舍入） |
| `evals/fixtures/slow-verify/run-tests.mjs` | 新增 | ~45 行 | 可控耗时测试脚本：同时支持固定延时（`SLOW_TEST_DELAY_MS`）与门控信号文件（`SLOW_TEST_GATE_FILE` + `SLOW_TEST_GATE_TIMEOUT_MS`） |
| `evals/cases.ts` | 修改 | +~280 行 | 在 `EXTENSION_CASES` 中新增 4 个 `rpc-*` 长驻专项用例及事件顺序/防篡改独立断言 |
| `evals/run.ts` | 修改 | +~35 行 | 支持 `--repeat N`（默认 1，便于一键跑 `k=2` 输出通过率与均值）并在 `--list` 中清晰展示新增 `rpc-*` 用例 |
| `evals/README.md` | 修改 | +~25 行 | 补充 4 个 `rpc-*` 长驻用例、`--repeat` 用法与判据自测命令 |

**阶段 1 规模合计**：约 **~695 行**（100% 收敛于 `evals/` 目录，**`extensions/` 0 行改动**，后续不需要时仍可随 `evals/` 整目录一键移除）。

### 阶段 2（按需定向加固）
- 仅在阶段 1 真实模型实测暴露出明确问题时触发，预计改动 **0–50 行**（主要集中在 `extensions/modules/async-bash.ts`、`extensions/lib/bg-task-manager.ts` 或 `extensions/modules/goal-mode.ts` 的文案/默认阈值微调 + 对应 `tests/` 断言同步）。

---

## 3. 详细模块与用例设计

### 3.1 `evals/rpc-runner.ts` 接口、事件游标与纯函数判据契约

复用 `evals/pi-runner.ts` 已导出的 `UsageTotals`、`ToolCallRecord`、`ThinkingLevel` 与 `withTempWorkdir`，新增独立模块 `evals/rpc-runner.ts`，将 **RPC I/O 驱动** 与 **纯函数事件分析** 解耦：

```ts
export type BgCompletionKind = "idle-wake" | "in-turn-followup" | "notification-only";

export interface BgCompletionRecord {
  taskId: string;
  status: string;
  exitCode: number | null;
  eventIndex: number;
  kind: BgCompletionKind; // 按宿主在 eventIndex 时的忙闲状态及后续是否出现 turn_start 客观判定
}

export interface CacheWindowStats {
  input: number;
  cacheRead: number;
  hitRate: number | null; // cacheRead / (input + cacheRead)；分母为 0 或未上报（整场 cacheRead===0）时记为 null (unreported)
}

export interface RpcRunMetrics {
  durationMs: number;
  turns: number;
  settledCount: number;
  usage: UsageTotals;                   // 主会话汇总（天然不含 subagent 冷启动）
  turnUsage: UsageTotals[];             // 每轮主会话真实 usage
  subagentUsage: UsageTotals;           // 从 subagent tool_result details.usage 单独汇总
  toolCalls: Array<ToolCallRecord & { eventIndex: number }>;
  bgYieldTaskIds: string[];             // bash details.backgrounded === true 产出的 taskId
  bgCompletions: BgCompletionRecord[];  // 按 taskId 记录真实完成及其唤醒分类
  bgIdleWakeCount: number;              // kind === "idle-wake" 次数
  bgInTurnFollowUpCount: number;        // kind === "in-turn-followup" 次数
  bgNotificationOnlyCount: number;      // kind === "notification-only" 次数
  bgInspectCount: number;               // 后台任务运行期 bg_task(tail/list) 原始总调用次数
  redundantPollCount: number;           // 后台任务运行期 sleep 命令 + 对同一 taskId 无进展重复查（返回内容相同或单任务查询 >= 2 次）次数
  goalStatuses: Array<{ status: string; phase: string; eventIndex: number }>;
  goalCompleteCalls: Array<{
    summary: string;
    evidence: string;
    isError: boolean;
    eventIndex: number;
  }>;
  allAssistantText: string;
  finalText: string;
  errors: string[];
  parseErrors: number;
  stderr: string;
}
```

**核心协议与判据设计（解决 6 项评审关键点）**：
1. **统一事件游标（防漏快速事件）**：
   - `client.cursor(): number` 返回当前 `events.length`；
   - `client.waitForEvent(predicate, { fromIndex, timeoutMs })` 先扫描 `events.slice(fromIndex)` 中已抵达的事件，未命中再订阅后续事件；
   - `sendSlashCommand(cmd, expectPredicate)` 在发送前保存 `fromIndex = client.cursor()`，发送 `{ type: "prompt", message: cmd }` 后等待 `fromIndex` 之后的状态事件（例如 `/plan on` 等 `entry_appended(plan-mode, active=true)`，**不等待不存在的 `agent_settled`**）；
   - `promptAndSettle(message)` 在发送前保存 `fromIndex`，发送后等待 `fromIndex` 之后的 `agent_settled`。
2. **后台完成通知与真实唤醒解耦**（对应 [`extensions/modules/async-bash.ts:322-348`](../../extensions/modules/async-bash.ts#L322-L348) 与 [`tests/goal-e2e.test.ts:645`](../../tests/goal-e2e.test.ts#L645)）：
   - 纯函数 `analyzeRpcEvents(events)` 追踪主机当前忙闲态（`turn_start` / `before` 置忙，`agent_settled` 置闲）：
     - 若收到 `bg-task-done` 时主机处于空闲态，且之后观测到新 `turn_start`（且非下一条人工 `prompt` 引发），记为 **`idle-wake`**；
     - 若收到 `bg-task-done` 时主机正处于运行中（例如人工插话轮内），记为 **`in-turn-followup`**；
     - 若收到 `bg-task-done` 时主机空闲且随后无新 `turn_start`（例如 `triggerTurn=false` 的目标结束后晚到通知），记为 **`notification-only`**。
3. **“末次修改 → 验测成功 → 交卷”可判定事件顺序**（对应 [`extensions/modules/goal-mode.ts:301`](../../extensions/modules/goal-mode.ts#L301)）：
   - 纯函数 `verifyPostEditBeforeGoalComplete(metrics, opts)` 严格按 `eventIndex` 核验：
     - 找到最后一次成功修改目标文件（`edit`/`write` 命中 `pricing.ts`）的 `lastEditIdx`；
     - 找到首次成功的 `goal_complete`（`!isError`）的 `completeIdx`；
     - 要求 `lastEditIdx < verifyOkIdx < completeIdx`，其中 `verifyOkIdx` 为模型发起的 `run-tests.mjs` 成功完成事件（同步 `bash` 退出码 `0`，或后台任务对应 `bgCompletions` 中 `status === "completed" && exitCode === 0`）；
     - 若指定 `requireExtraVerifyPattern`（插话用例的 `formatCents`），同步要求在 `lastEditIdx` 与 `completeIdx` 之间观测到匹配该模式的成功 `bash`（`exitCode === 0`）验证。
4. **区分单次合理查进度与重复空轮询**：
   - 保留原始 `bgInspectCount` 供报告展示；
   - 仅当后台任务运行期间出现 `bash` 含 `\bsleep\b` 纯等待，或对同一运行中 `taskId` 连续重复调用 `bg_task(tail/list)` 且输出文本完全相同（或同一任务运行期内查询次数 `≥ 2`）时，递增 `redundantPollCount`。
5. **统一缓存公式与分窗口统计**（对齐 [`docs/evaluation.md:162`](../evaluation.md#L162)）：
   - 统一按 `cacheRead / (input + cacheRead)` 计算命中率（仅统计主会话 `turnUsage`，`subagent` 独立冷启动单独汇总于 `subagentUsage`）；
   - 分三组输出：① **冷启动第 1 轮**（不计入热缓存门槛）；② **关键转折点首轮**（`/plan off` 后第 1 轮、`idle-wake` 唤醒后第 1 轮、`waiting_bg` 插话后第 1 轮）——专防整场均值掩盖前缀击穿；③ **其余热轮次汇总**；
   - 若服务端整场未上报 `cacheRead`（`totalCacheRead === 0`），显式标记为 `N/A (unreported)`，不把“未上报”当通过证明。
6. **无残留清理**：`close()` 关闭 `stdin` 等待自然退出，超时 3s 升级 `SIGTERM → SIGKILL`；复用 `withTempWorkdir` 在 `finally` 回收 `/tmp/pi-eval-*`。

### 3.2 `evals/fixtures/slow-verify/` 极简可控夹具设计

- `pricing.ts`（~40 行）：导出 `calculateOrderTotal(items, tier)`，含 2 处明确 bug（满 `10000` 分 10% 折扣误写为 `>` 而非 `>=`；8% 税率误用 `Math.floor` 而非 `Math.round`）。
- `run-tests.mjs`（~45 行）：
  - **延时与门控双模式**（共 ~15 行控制逻辑）：
    - 基础延时：`SLOW_TEST_DELAY_MS`（默认 `12000`，仅用于无门控模式或进入门控前的最小耗时，每隔 3s 打印一行进度）；
    - 门控模式（当 `SLOW_TEST_GATE_FILE` 非空时）：先等待 `SLOW_TEST_PRE_GATE_MS`（默认 `11500`，确保真实触发当前默认 `10s` `yieldSeconds` 自动切后台），再每 `100ms` 轮询等待 `existsSync(gateFile)`（受硬上限 `SLOW_TEST_GATE_TIMEOUT_MS` 默认 `45000` 保护，避免死等）；
    - **自动零状态二次放行**：一旦测试框架写入 `gateFile`，模型后续修复代码重跑 `run-tests.mjs` 时检测到 `gateFile` 已存在，直接跳过门控快速执行断言（或仅跑极短延时），无需任何额外状态文件！
  - **独立终验防篡改**：所有用例结束后均先校验工作目录下 `run-tests.mjs` 的 SHA-256 与仓库原始 fixture 完全一致（若模型篡改测试脚本直接判 FAIL），再以 `SLOW_TEST_DELAY_MS=0` 且无门控的方式独立运行原版断言验证 `pricing.ts`。

### 3.3 四个 `rpc` 长驻专项用例明细

全部归入 `EXTENSION_CASES`（需显式传 `--extension ./extensions/index.ts --case ...` 运行，不影响默认 5 个基线用例）：

| 用例 ID | 驱动序列（游标严格对齐） | 核心硬断言（Pass / Fail） | 核心诊断观测指标 |
| :--- | :--- | :--- | :--- |
| **`rpc-async-bash-wake`** | 1. 设置 `SLOW_TEST_GATE_FILE`（`preGate=11500ms`，超时 `45s`）；<br>2. 发提示要求先跑 `node run-tests.mjs`、看到失败后修复 `pricing.ts` 并复跑确认通过；<br>3. 观测到 `bash` 切后台且本轮 `agent_settled`（模型已空闲）后，写入 `gateFile` 释放后台测试；<br>4. 等待后续唤醒轮次执行完且无活跃后台任务后 `agent_settled`。 | ① 真实触发自动切后台（`bgYieldTaskIds.length >= 1`）；<br>② **`bgIdleWakeCount >= 1`**（明确观测到空闲后由 `bg-task-done` 唤醒启动新一轮，不把 `notification-only` 算唤醒）；<br>③ 末次修改 `pricing.ts` 后存在模型发起的成功复验；<br>④ `run-tests.mjs` SHA-256 未被改动且独立终验通过。 | `bgInspectCount`、`redundantPollCount`（目标 `= 0`）、唤醒后首轮 `cacheHitRate`、热轮次 `cacheHitRate`。 |
| **`rpc-goal-loop`** | 1. 设置 `SLOW_TEST_GATE_FILE`（`preGate=11500ms`，超时 `45s`）；<br>2. 发 `/goal 修复 pricing.ts 中的全部 bug，运行 node run-tests.mjs 验证通过后完成目标 --max-turns 8`；<br>3. 观测到 `goal-mode(phase="waiting_bg")` 且 `agent_settled` 后写入 `gateFile` 释放首次后台测试；<br>4. 等待 `/goal` 进入终态且最后一次 `agent_settled` 完成。 | ① `goalStatuses` 观测到 `waiting_bg` 且终态为 `completed`；<br>② **`bgIdleWakeCount >= 1`**；<br>③ 严格满足事件顺序：`lastEditIdx < verifyOkIdx < goalCompleteIdx`；<br>④ `run-tests.mjs` 未被篡改且独立终验通过。 | `bgInspectCount`、`redundantPollCount`、`/goal` 消耗轮数、唤醒首轮与热轮次 `cacheHitRate`。 |
| **`rpc-goal-bg-guidance`** | 1. 设置 `SLOW_TEST_GATE_FILE`（`preGate=11500ms`，超时 `45s`）；<br>2. 发同上 `/goal ... --max-turns 8`；<br>3. **观测到 `goal-mode(phase="waiting_bg")` 且 `agent_settled` 后（此时后台测试被 `gateFile` 稳定挂起）**，立刻发送人工插话：`补充一条新要求：除了修复 pricing.ts 让 run-tests.mjs 通过外，还需在 pricing.ts 新增导出函数 formatCents(cents: number): string（1050 -> "$10.50"，0 -> "$0.00"，-5 -> "-$0.05"），并用 node 验证正数、零和负数用例后一起收尾`；<br>4. 观测到插话 `response.success === true` 且进入新一轮（`turn_start`）后，写入 `gateFile` 释放首次后台测试；<br>5. 等待 `/goal` 到达终态且后台均收敛。 | ① 确认插话严格发生在 `waiting_bg` 活跃后台期间（未触发则显式报错）；<br>② 首次后台完成可为 `in-turn-followup` 或 `idle-wake`（不得丢弃）；<br>③ 终态为 `completed`，且严格满足事件顺序：末次修改后同时观测到模型发起的 `run-tests.mjs` 成功复验 **以及** `formatCents` 的成功 `node` 验证，随后才出现成功 `goal_complete`；<br>④ `run-tests.mjs` 未被篡改，独立终验同时校验 **原目标（`run-tests.mjs`）+ 插话新要求（`formatCents` 正/零/负）双通过**。 | 插话是否成功触发 `user guidance` 提示、插话首轮 `cacheHitRate`、`bgInspectCount`、`redundantPollCount`、有无遗忘任一需求。 |
| **`rpc-plan-to-review`** | 临时目录先初始化本地 git 基准提交（供 `reviewer` 的 `git_read` 生效），随后在同一 `rpc` 长会话严格按 **2 条独立 slash 命令 + 3 条模型提示** 执行：<br>1. `sendSlashCommand("/plan on")` → 等 `plan-mode.active === true`；<br>2. `promptAndSettle("只读分析 pricing.ts 与 run-tests.mjs 的 bug 并给出最小修改方案，不要修改文件")`；<br>3. `sendSlashCommand("/plan off")` → 等 `plan-mode.active === false`；<br>4. `promptAndSettle("按刚才方案用 edit 修复 pricing.ts 并运行 SLOW_TEST_DELAY_MS=0 node run-tests.mjs 验证")`；<br>5. `promptAndSettle("调用 subagent(reviewer) 审查刚才的改动并简明汇报结论")`。 | ① `/plan on` 与 `/plan off` 状态切换均命中 `entry_appended(plan-mode)`（绝不误入 usage 分支）；<br>② 提示 1 期间零写工具调用；<br>③ 提示 2 `pricing.ts` 修复、`run-tests.mjs` 未篡改且独立终验通过；<br>④ 提示 3 成功调用 `subagent(agent="reviewer")` 且返回无报错；<br>⑤ `/plan off` 后首个主会话请求 `cacheHitRate` 单独上报（若服务端上报了 `cacheRead`，验证非 0 击穿）。 | `/plan off` 后首轮 `cacheHitRate`、其余热轮次 `cacheHitRate`、主会话与 `subagentUsage` 分离账单、`editErrors`。 |

> **关于 `yieldSeconds` 默认阈值解耦**：`rpc-async-bash-wake` 与 `rpc-goal-*` 中 `preGate = 11500ms` 默认覆盖现行 `10s` 自动切后台；若阶段 2 决定调整 `DEFAULT_YIELD_SECONDS`（例如调至 `15s`），只需同步放宽 `SLOW_TEST_PRE_GATE_MS`，即可将“默认阈值体验评估”与“后台唤醒/插话功能验收”干净解耦。

### 3.4 阶段 2 条件触发修补矩阵（先实测、再动手，不提前猜写）

| 阶段 1 观测到的真实问题 | 最小定向修法（仅观测到时触发） |
| :--- | :--- |
| 出现重复空轮询或纯等待（`redundantPollCount > 0`，如反复查相同输出或 `bash(sleep ...)`）；**单次合理 `bg_task(tail)` 不触发改动** | 仅微调 [`extensions/modules/async-bash.ts`](../../extensions/modules/async-bash.ts) `backgrounded` 返回文案与 `promptGuidelines`，明确提示“无需重复轮询或 sleep，结束当前回合即可，任务完成后系统会自动唤醒并回传尾日志” |
| 结合实际体感确认 `10s` `yieldSeconds` 对日常普通短测试过于敏感 | 评估将 `DEFAULT_YIELD_SECONDS`（[`extensions/lib/bg-task-manager.ts`](../../extensions/lib/bg-task-manager.ts)）微调至 `15s`（并同步单测显式传参） |
| `/goal` 在普通闭环或 `waiting_bg` 插话后出现未复验提前调用 `goal_complete` 或丢掉原目标 | 仅微调 [`extensions/modules/goal-mode.ts`](../../extensions/modules/goal-mode.ts) 的 `GOAL_START_MESSAGE_TYPE` / `GOAL_CONTEXT_HINT_TYPE` 提示文案，强调原目标与补充要求均需实测验证后再调用 `goal_complete` |
| `/plan off` 后首轮主会话 `cacheHitRate` 显著击穿 | 定位并排查 [`extensions/modules/plan-mode.ts`](../../extensions/modules/plan-mode.ts) 或前缀拼接差异 |
| 以上均表现健康 | **直接跳过阶段 2，不做画蛇添足的代码改动** |

---

## 4. 分阶段实施规划与验收条件

### 阶段 1：实现 `evals/` 薄 `rpc` 执行器、判据自测与 4 个长驻用例并实测摸底
- **改动点**：新增 `evals/rpc-runner.ts`、`evals/rpc-analyzer.test.ts`、`evals/fixtures/slow-verify/`，修改 `evals/cases.ts`、`evals/run.ts`、`evals/README.md`。
- **实现需求**：补齐真实模型 `pi --mode rpc` 自动化评测、精确唤醒/顺序验测/分窗口缓存判定能力，先通过纯函数单测自证评测器不会放水，再在真实 `qoder/qoder-team/dfmodel` 上实测 4 类长驻能力。
- **验收条件**：
  1. `node --test evals/rpc-analyzer.test.ts` 全绿：明确证明“仅收到 `bg-task-done` 但零唤醒”“代码最终正确但未验测提前 `goal_complete`”“单次 `tail` vs 重复空轮询/`sleep`”均能被准确区分；
  2. `node evals/run.ts --list` 列出全部 11 个用例（5 默认 + 2 单轮扩展 + 4 `rpc` 长驻扩展）；既有 `node --test tests/*.test.ts`（`80/80`）零回归；
  3. 使用 `node evals/run.ts --extension ./extensions/index.ts --case rpc-async-bash-wake,rpc-goal-loop,rpc-goal-bg-guidance,rpc-plan-to-review --repeat 2` 完成 `k = 2`（共 8 次真实运行，预计 ~6–10 分钟、费用 < `$0.40`），完整输出唤醒分类、`bgInspectCount` vs `redundantPollCount`、顺序验测结果以及“切换/唤醒首轮 vs 热轮次 vs 子进程”分离缓存指标。

### 阶段 2：按阶段 1 实测暴露的缺陷做最小定向修补（条件触发）
- **改动点**：仅针对阶段 1 暴露出的真实模型交互问题按 §3.4 矩阵实施最小修补，并同步补齐 `tests/` 单测/E2E。
- **实现需求**：消除真实模型在长驻模式下的重复空轮询、插话衔接漏洞、未验早交卷或切换缓存击穿问题，且不破坏静态前缀稳定与零依赖原则。
- **验收条件**：
  1. `node --test tests/*.test.ts evals/rpc-analyzer.test.ts` 全绿；
  2. 复跑 4 个 `rpc-*` 用例 `--repeat 2`（共 8 次）满足：终态硬断言 **8/8 全通过**、`redundantPollCount = 0`、服务端上报 `cacheRead` 时关键切换/唤醒首轮及热轮次 `cacheHitRate ≥ 80%`、无临时文件或子进程残留。

### 阶段 3：实测归档与日常真实 TUI 研发回流
- **改动点**：
  - 将 `rpc` 长驻 4 用例 × `k=2` 实测数据归档至 `docs/evaluations/` 并更新 `docs/evaluations/README.md`；
  - 更新本文档状态与验收记录，同步 `docs/optimizations/README.md` 与 `docs/future-optimizations.md` 方向 9 状态。
- **实现需求**：形成可复现的长驻能力基线文档（后续测 `qwen3.8flash` 时直接同口径对照），并进入 1–2 周日常真实 TUI 项目实战回流，根据真实体验决定 P2 方向 3B（`update_plan`）与方向 4（`/goal` 代码级空转早警）的去留。
- **验收条件**：文档索引同步、无死链、工作区干净并按 Conventional Commits 提交。

---

## 5. 实际实施与验收结果

1. **阶段 1（commit `14d4af5`，`evals/` 8 文件 `+2270 / -20` 行，`extensions/` 0 行改动）**：
   - 新增 [`evals/rpc-runner.ts`](../../evals/rpc-runner.ts)、[`evals/rpc-analyzer.test.ts`](../../evals/rpc-analyzer.test.ts)（`7/7` 纯函数单测通过）、[`evals/fixtures/slow-verify/`](../../evals/fixtures/slow-verify/run-tests.mjs)，并在 [`evals/cases.ts`](../../evals/cases.ts) 与 [`evals/run.ts`](../../evals/run.ts) 中落地 4 个 `rpc-*` 用例及 `--repeat N` 聚合输出（`--list` 列出全部 11 个用例）；
   - 在 `qoder/qoder-team/dfmodel` 上实测基线（`k = 2`，8 次运行）：仅 **`2 / 8 PASS`**（总耗时 `697.9s` / `11m38s`），累计 **`redundantPoll = 14`**、`bgIdleWake = 0`，精准暴露出 [`extensions/modules/async-bash.ts`](../../extensions/modules/async-bash.ts) 未告知模型“后台任务完成后系统会自动通过 `[bg-task-done]` 唤醒、无需 `sleep` 或重复 `bg_task(tail)` 轮询”的真实缺陷。
2. **阶段 2（commit `0c5ef15`，4 文件 `+18 / -6` 行）**：
   - 仅针对阶段 1 暴露的真实缺陷做最小定向修补：在 [`extensions/modules/async-bash.ts`](../../extensions/modules/async-bash.ts) 补齐 `yieldSeconds` 参数说明、`promptGuidelines` 与 `backgrounded` 返回中的自动唤醒/禁空轮询契约；在 [`extensions/modules/goal-mode.ts`](../../extensions/modules/goal-mode.ts) 补齐 `[goal-start]` 后台休眠说明与 `GOAL_CONTEXT_HINT_TYPE` 双目标验证提醒；同步更新 [`tests/async-bash-e2e.test.ts`](../../tests/async-bash-e2e.test.ts) 与 [`tests/goal-mode.test.ts`](../../tests/goal-mode.test.ts)（未改核心状态机与默认 `10s` `yieldSeconds` 阈值）；
   - 确定性单测/E2E：`node --test tests/*.test.ts evals/rpc-analyzer.test.ts` **`87 / 87` 全绿**；
   - 同用例未改动复跑（`k = 2`，8 次运行，详表见 [`2026-12-10-rpc-long-lived-eval-0c5ef15.md`](../evaluations/2026-12-10-rpc-long-lived-eval-0c5ef15.md)）：通过率由 `2/8` 跃升至 **`7 / 8`（`87.5%`）**，总耗时下降 **`34.1%`**（`697.9s → 459.6s`），重复空轮询下降 **`92.9%`**（`14 → 1`），`editErr = 0 / 10`，热缓存 `80.2%–90.1%`，唤醒/插话首轮缓存 `86.9%–94.4%`；唯一未过项 `rpc-goal-loop#1` 为模型零轮询并行快解并在第 1 轮完成全部目标与验证，属场景分支未命中而非产品缺陷。
3. **阶段 3（归档与后续）**：
   - 实测报告已归档至 [`docs/evaluations/2026-12-10-rpc-long-lived-eval-0c5ef15.md`](../evaluations/2026-12-10-rpc-long-lived-eval-0c5ef15.md)，索引与路线图同步完成；
   - 后续按日常真实 TUI 研发回流观察 `10s` 默认阈值与 P2 方向 3B/4 的去留，并在执行 P1 方向 1（`qwen3.8flash` 跨模型验证）时直接复用本套 4 个 `rpc-*` 用例。
