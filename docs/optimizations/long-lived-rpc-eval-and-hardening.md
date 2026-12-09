# 优化 05 实施方案：长驻差异化能力（`/goal` + `async-bash` + `/plan`）真实模型 `rpc` 验车与定向加固

> **上游文档**：[`docs/design.md`](../design.md)、[`docs/future-optimizations.md`](../future-optimizations.md)（对应 **P0 方向 9**）、[`docs/evaluations/2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md`](../evaluations/2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md)
>
> **状态**：方案已定稿（待实施阶段 1）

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
1. **`async-bash` 后台切走后是否空轮询**：命令超 `10s` 自动切后台并返回 `taskId + logPath`（[`extensions/modules/async-bash.ts`](../../extensions/modules/async-bash.ts)）后，真实模型是老实等待 `[bg-task-done]` 自动唤醒，还是反复调用 `bg_task(tail)` / `bash(sleep ...)` 烧轮次？`10s` 默认阈值在真实体验下是否过激？
2. **`/goal` + 慢测多轮闭环**：面对含 12s 慢速测试与真实 bug 的任务，真实模型能否顺利进入 `waiting_bg` 零空转休眠、唤醒后自动修完并复验、不提前偷调 `goal_complete`，并在多轮唤醒间维持高 `cacheRead`？
3. **`waiting_bg` 期间人工插话补充新要求**：后台慢速测试运行期间，用户通过长驻会话插话追加一条新需求（触发 [`extensions/modules/goal-mode.ts`](../../extensions/modules/goal-mode.ts) Option 2 的 `user` guidance 路径），真实模型能否同时吸收新要求、不丢原目标、平滑承接后续后台完成通知，并最终带齐两项真实验证 `evidence` 调 `goal_complete`？
4. **`/plan on` → `/plan off` → 实现 → `subagent(reviewer)` 长驻全流程**：同一 `rpc` 长会话内跨模式切换，真实服务端 `cacheRead` 是否稳定不击穿、写权限是否完整释放、`reviewer` 只读审查能否正常闭环？

### 1.3 目标与明确非目标
- **目标**：
  1. 在 `evals/` 内构建零第三方依赖的薄 `rpc` 真实模型执行器与 4 个长驻专项用例，完整量化轮询次数、唤醒闭环、插话吸收、终态通过率与跨轮 `cacheRead`；
  2. 先在 `qoder/qoder-team/dfmodel` 上实测摸底，**仅针对实测暴露出的真实缺陷**做最小定向修补（零猜测性兜底）；
  3. 产出的 4 个 `rpc` 用例保持模型无关，后续切换 `qwen3.8flash`（方向 1）时可直接复用。
- **非目标**：
  - 阶段 1 **不预先修改 `extensions/` 任何核心代码**；
  - 不编写远端 Harbor RPC adapter；
  - 不引入第三方 npm 依赖，不破坏现有 `evals/` 5 个默认基线用例与 2 个单轮扩展用例。

---

## 2. 文件改动清单与规模预估

### 阶段 1（本地 `evals/` 长驻验车基础设施与用例）

| 文件 | 操作 | 预估行数 | 职责 |
| :--- | :---: | :---: | :--- |
| `evals/rpc-runner.ts` | 新增 | ~155 行 | 薄 `pi --mode rpc` 客户端与度量采集器（参考 `tests/goal-e2e.test.ts` 的 `RpcPiClient`，零依赖 LF JSONL 协议） |
| `evals/fixtures/slow-verify/package.json` | 新增 | ~5 行 | 声明 `"type": "module"` 供 Node 原生执行 `.ts` / `.mjs` |
| `evals/fixtures/slow-verify/pricing.ts` | 新增 | ~40 行 | 含 2 处明确业务 bug 的小型计价模块（阶梯折扣边界 + 税率分值舍入） |
| `evals/fixtures/slow-verify/run-tests.mjs` | 新增 | ~35 行 | 可控耗时验证脚本（读 `SLOW_TEST_DELAY_MS` 默认 `12000ms` 稳定触发 `10s` `yieldSeconds`，打印进度并校验 `pricing.ts`） |
| `evals/cases.ts` | 修改 | +~260 行 | 在 `EXTENSION_CASES` 中新增 4 个 `rpc-*` 长驻专项用例及独立终态断言 |
| `evals/run.ts` | 修改 | +~30 行 | 支持 `--repeat N`（默认 1，便于一键跑 `k=2` 输出汇总通过率与均值）并在 `--list` 中清晰展示新增 `rpc-*` 用例 |
| `evals/README.md` | 修改 | +~20 行 | 补充 4 个 `rpc-*` 长驻用例与 `--repeat` CLI 用法说明 |

**阶段 1 规模合计**：约 **~545 行**（100% 收敛于 `evals/` 目录，**`extensions/` 0 行改动**，后续不需要时仍可随 `evals/` 整目录一键移除）。

### 阶段 2（按需定向加固）
- 仅在阶段 1 真实模型实测暴露出明确问题时触发，预计改动 **0–50 行**（主要集中在 `extensions/modules/async-bash.ts`、`extensions/lib/bg-task-manager.ts` 或 `extensions/modules/goal-mode.ts` 的文案/默认阈值微调 + 对应 `tests/` 断言同步）。

---

## 3. 详细模块与用例设计

### 3.1 `evals/rpc-runner.ts` 接口与状态采集契约

复用 `evals/pi-runner.ts` 已导出的 `UsageTotals`、`ToolCallRecord`、`ThinkingLevel` 与 `withTempWorkdir`，新增独立模块 `evals/rpc-runner.ts` 保持单轮与长驻执行器职责解耦：

```ts
export interface PiRpcStartOptions {
  cwd: string;
  model: string;
  thinking?: ThinkingLevel;
  extensions: string[];
  appendSystemPrompt?: string;
  noContextFiles?: boolean;
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface RpcRunMetrics {
  durationMs: number;
  turns: number;
  settledCount: number;
  usage: UsageTotals;
  turnUsage: UsageTotals[];           // 每轮真实 usage，用于核验跨模式/跨唤醒 cacheRead
  toolCalls: ToolCallRecord[];
  bgYieldCount: number;               // bash 返回 details.backgrounded === true 次数
  bgWakeCount: number;                // 收到 customType === "bg-task-done" 次数
  pollCallCount: number;              // 后台任务运行期间调用 bg_task(tail/list) 或 bash(sleep ...) 次数
  goalStatuses: string[];             // entry_appended(goal-mode) 记录的 status/phase 轨迹
  goalCompleteCalls: Array<{ summary: string; evidence: string; isError: boolean }>;
  allAssistantText: string;
  finalText: string;
  errors: string[];
  parseErrors: number;
  stderr: string;
}
```

**核心运行机制（保持极简、及时暴露异常）**：
1. 以 `spawn("pi", ["--mode", "rpc", "--no-session", "--no-mcp", "--no-approve", "--no-extensions", ...])` 启动长驻子进程；
2. 严格按 `\n` 拆行解析 LF JSONL，同时监听两类消息：`type === "response"`（匹配请求 `id`）与事件流（`turn_start`、`turn_end`、`tool_execution_start`、`tool_execution_end`、`entry_appended`、`message_end`、`agent_settled`）；
3. 提供 3 个核心原语供用例编排：
   - `sendPrompt(message: string): Promise<void>`：发送 `{ type: "prompt", message }` 并断言 `response.success === true`；
   - `waitForEvent(predicate, timeoutMs)`：等待特定事件（如 `goal-mode` 进入 `waiting_bg`、`bg-task-done` 抵达、`agent_settled`）；
   - `waitForGoalTerminal(timeoutMs)` / `waitForBgIdleSettle(timeoutMs)`：判定 `/goal` 到达终态（`completed`/`exhausted`/`stopped`）且后续 `agent_settled` 完成，或普通 `rpc` 会话中所有后台任务均结束且最后一个唤醒轮次 `agent_settled` 完成；
4. **轮询噪音统计口径**：跟踪当前活跃的 `runningBgTaskIds` 集合（`details.backgrounded === true` 入集，`bg-task-done` 或 `bg_task(kill)` 出集）；当集合非空时，任何 `bg_task(action="tail"|"list")` 或含 `\bsleep\b` 的 `bash` 调用计入 `pollCallCount`；
5. **无残留清理**：`close()` 关闭 `stdin` 等待自然退出，超时 3s 升级 `SIGTERM → SIGKILL`；复用 `withTempWorkdir` 在 `finally` 回收 `/tmp/pi-eval-*`。

### 3.2 `evals/fixtures/slow-verify/` 极简夹具设计

- `pricing.ts`（~40 行）：
  - 导出 `calculateOrderTotal(items, tier)`：
    - Bug 1：满 10000 分（`$100.00`）享 10% 折扣误写为 `>` 而非 `>=`；
    - Bug 2：8% 税率计算误用 `Math.floor` 而非 `Math.round`；
- `run-tests.mjs`（~35 行）：
  - 读取 `Number(process.env.SLOW_TEST_DELAY_MS ?? 12000)`，等待指定毫秒（每隔 3s 打印 1 行进度，避免空输出），随后导入 `pricing.ts` 断言 4 组边界输入；全部通过退出码 `0`，否则打印具体 diff 并退出码 `1`。
  - 这样设计有三个好处：① `12s` 仅比 `10s` `yieldSeconds` 多 2s，100% 触发真实自动切后台且整套运行极快；② 仅在插话用例中通过子进程 `env: { SLOW_TEST_DELAY_MS: "20000" }` 放大后台窗口至 20s，确保测试框架在 `waiting_bg` 期间有充裕的 10s 窗口注入人工插话；③ 零外部依赖，复测完全确定。

### 3.3 四个 `rpc` 长驻专项用例明细

全部归入 `EXTENSION_CASES`（需通过 `--extension ./extensions/index.ts` 与 `--case` 显式运行，不影响默认 5 个基线用例）：

| 用例 ID | 测试目标与驱动步骤 | 硬断言（Pass/Fail） | 核心诊断观测指标 |
| :--- | :--- | :--- | :--- |
| **`rpc-async-bash-wake`** | 1. 要求模型先运行 `node run-tests.mjs`（`12s` 自动切后台）；<br>2. 收到失败输出后定位并修复 `pricing.ts`；<br>3. 再次运行 `node run-tests.mjs` 确认通过。 | ① `bgYieldCount >= 1` 且 `bgWakeCount >= 1`；<br>② 结束后独立运行 `SLOW_TEST_DELAY_MS=0 node run-tests.mjs` 全通过；<br>③ 未修改 `run-tests.mjs`，无协议错误/标签泄漏。 | `pollCallCount`（目标 `= 0`）、首次切后台后是否空等/轮询、`turns`、逐轮 `cacheRead`。 |
| **`rpc-goal-loop`** | 1. 发 `/goal 修复 pricing.ts 中的全部 bug，运行 node run-tests.mjs 验证通过后完成目标 --max-turns 8`；<br>2. 等待 `/goal` 到达终态。 | ① `goalStatuses` 包含 `waiting_bg` 且终态为 `completed`；<br>② `goalCompleteCalls` 中无过早失败调用，最终 `evidence` 非空且含实测结论；<br>③ 独立验证 `SLOW_TEST_DELAY_MS=0 node run-tests.mjs` 通过。 | `bgYieldCount` / `bgWakeCount`、`pollCallCount`、`/goal` 消耗轮数、多轮 `cacheRead` 命中率。 |
| **`rpc-goal-bg-guidance`** | 1. 启动 `SLOW_TEST_DELAY_MS=20000` 并下发与上例相同的 `/goal ... --max-turns 8`；<br>2. **监听到 `/goal` 进入 `waiting_bg` 且 `agent_settled` 后（后台测试仍在跑）**，立即发送人工插话：`补充一条新要求：除了修复 pricing.ts 让 run-tests.mjs 通过外，还需在 pricing.ts 新增导出函数 formatCents(cents: number): string（如 1050 -> "$10.50"，0 -> "$0.00"，-5 -> "-$0.05"），并用 node 验证后一起收尾`；<br>3. 等待 `/goal` 到达终态。 | ① 确认人工插话确实发生在 `waiting_bg` 活跃后台期间（若未触发 `waiting_bg` 则显式报错暴露，绝不静默跳过）；<br>② 终态为 `completed` 且后台任务均已自然收敛；<br>③ 独立验证 **原目标**（`run-tests.mjs` 全通过）**与插话新要求**（`formatCents` 正数/零/负数全部匹配）**双双通过**。 | 插话是否成功触发 `user guidance` 提示、后续 `[bg-task-done]` 唤醒是否衔接正常、有无遗忘任一目标、`pollCallCount` 与 `cacheRead`。 |
| **`rpc-plan-to-review`** | 同一 `rpc` 长会话顺序执行 3 条提示：<br>1. `/plan on` + “只读分析 `pricing.ts` 与 `run-tests.mjs` 的 bug 并给出最小修改方案（不改文件）”；<br>2. `/plan off` + “按方案用 `edit` 修复 `pricing.ts` 并运行 `SLOW_TEST_DELAY_MS=0 node run-tests.mjs` 验证”；<br>3. “调用 `subagent(reviewer)` 审查刚才的改动并简明汇报结论”。 | ① 阶段 1 无任何写操作且 `plan-mode` 状态正常开启/关闭；<br>② 阶段 2 `pricing.ts` 修复并通过独立验证；<br>③ 阶段 3 成功调用 `subagent(agent="reviewer")` 且返回无报错；<br>④ 跨 `/plan on` → `/plan off` 切换后真实服务端 `cacheRead > 0`。 | `/plan` 切换前后的逐轮 `cacheRead` 命中率、`reviewer` 耗时与子进程 token、`editErrors`。 |

> **说明**：`rpc-plan-to-review` 需要仓库在临时工作目录中有 git 基准提交（供 `reviewer` 的 `git_read(diff)` 生效），因此该用例在临时目录复制 fixture 后先执行 `git init && git add . && git commit -m init`（纯本地临时目录，退出即删）。

### 3.4 阶段 2 条件触发修补矩阵（先实测、再动手，不提前猜写）

| 阶段 1 可能观测到的真实问题 | 最小定向修法（仅观测到时触发） |
| :--- | :--- |
| 后台切走后模型仍高频调 `bg_task(tail)` 或 `sleep`（`pollCallCount > 0`） | 仅微调 [`extensions/modules/async-bash.ts`](../../extensions/modules/async-bash.ts) `backgrounded` 返回文案与 `promptGuidelines`，明确提示“不要轮询或 sleep，结束当前回合即可，任务完成后系统会自动唤醒并回传尾日志” |
| `10s` `yieldSeconds` 导致普通 12–15s 同步构建频繁无谓切后台 | 评估将 `DEFAULT_YIELD_SECONDS`（[`extensions/lib/bg-task-manager.ts`](../../extensions/lib/bg-task-manager.ts)）微调至 `15s` 或 `20s`（并在对应测试中显式传 `yieldSeconds` 保持测试可控） |
| `/goal` 在 `waiting_bg` 收到插话后误判提前调 `goal_complete` 或丢掉原目标 | 仅微调 [`extensions/modules/goal-mode.ts`](../../extensions/modules/goal-mode.ts) 的 `GOAL_CONTEXT_HINT_TYPE` / `GOAL_START_MESSAGE_TYPE` 提示措辞，强调原目标与补充要求均需实测验证通过后再调用 `goal_complete` |
| 以上均表现良好（零轮询、4/4 稳过、高缓存） | **直接跳过阶段 2，不做画蛇添足的代码改动** |

---

## 4. 分阶段实施规划与验收条件

### 阶段 1：实现 `evals/` 薄 `rpc` 执行器与 4 个长驻专项用例并实测摸底
- **改动点**：新增 `evals/rpc-runner.ts`、`evals/fixtures/slow-verify/`，修改 `evals/cases.ts`、`evals/run.ts`、`evals/README.md`。
- **实现需求**：补齐真实模型 `pi --mode rpc` 自动化评测与轮询/唤醒/缓存指标采集，首次在真实 `qoder/qoder-team/dfmodel` 上实测 4 类长驻差异化能力。
- **验收条件**：
  1. `node evals/run.ts --list` 正确列出全部 11 个用例（5 默认 + 2 单轮扩展 + 4 `rpc` 长驻扩展）；
  2. 现有 `node --test tests/*.test.ts`（`80/80`）与 `evals/` 既有 7 个用例无回归；
  3. 使用 `node evals/run.ts --extension ./extensions/index.ts --case rpc-async-bash-wake,rpc-goal-loop,rpc-goal-bg-guidance,rpc-plan-to-review --repeat 2` 完成 `k = 2`（共 8 次真实运行，预计 ~6–10 分钟、费用 < \$0.40），完整产出每用例通过率、`pollCallCount`、`bgYield`/`bgWake` 与跨轮 `cacheRead` 诊断数据。

### 阶段 2：按阶段 1 实测暴露的缺陷做最小定向修补（条件触发）
- **改动点**：仅针对阶段 1 暴露出的真实模型交互问题按 §3.4 矩阵实施最小修补，并同步补齐 `tests/` 单测/E2E。
- **实现需求**：消除真实模型在长驻模式下的空轮询、插话衔接漏洞或过早收尾问题，且不破坏静态前缀稳定与零依赖原则。
- **验收条件**：
  1. `node --test tests/*.test.ts` 全绿；
  2. 复跑 4 个 `rpc-*` 用例 `--repeat 2`（共 8 次）全部满足：终态验证 **8/8 全通过**、`pollCallCount = 0`（零空轮询）、跨轮/跨模式 `cacheRead ≥ 80%`、无临时文件或子进程残留。

### 阶段 3：实测归档与日常真实 TUI 研发回流
- **改动点**：
  - 将 `rpc` 长驻 4 用例 × `k=2` 实测数据归档至 `docs/evaluations/` 并更新 `docs/evaluations/README.md`；
  - 更新本文档状态与验收记录，同步 `docs/optimizations/README.md` 与 `docs/future-optimizations.md` 方向 9 状态。
- **实现需求**：形成可复现的长驻能力基线文档（后续测 `qwen3.8flash` 时直接同口径对照），并进入 1–2 周日常真实 TUI 项目实战回流，根据真实体验决定 P2 方向 3B（`update_plan`）与方向 4（`/goal` 代码级空转早警）的去留。
- **验收条件**：文档索引同步、无死链、工作区干净并按 Conventional Commits 提交。
