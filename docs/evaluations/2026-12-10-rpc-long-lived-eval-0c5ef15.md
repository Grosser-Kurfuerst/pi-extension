# 长驻 RPC 差异化能力专项评测报告（2026-12-10 · `14d4af5` → `0c5ef15`）

> **评测目标**：填补 248 次远端 Harbor 单轮评测（`--print --mode json`）无法覆盖的长驻协议盲区，在真实 `pi 1.8.0 --mode rpc` + 真实大模型（`qoder/qoder-team/dfmodel`）下，先对优化 05 阶段 1 基线（`14d4af5`，`extensions/` 零改动）做摸底实测，再对阶段 2 最小提示定向加固（`0c5ef15`，仅 4 文件 `+18 / -6` 行）做**同用例、同模型、同门控参数**的严格前后对照验证。
>
> **上游方案**：[`docs/optimizations/5-long-lived-rpc-eval-and-hardening.md`](../optimizations/5-long-lived-rpc-eval-and-hardening.md)（对应 [`docs/future-optimizations.md`](../future-optimizations.md) 方向 9）

---

## 1. 评测条件与复现命令

- **运行时与模型**：`pi 1.8.0`（`--mode rpc`）、`qoder/qoder-team/dfmodel`、挂载 [`extensions/index.ts`](../../extensions/index.ts)。
- **用例与重复次数**：`EXTENSION_CASES` 新增 4 个长驻 `rpc-*` 用例 × `k = 2` = **每组 8 次完整真实运行**（前后对照共 16 次运行，均自动清理 `/tmp` 临时目录，零进程/目录残留）。
- **严格单变量对照**：阶段 1（`14d4af5`）与阶段 2（`0c5ef15`）使用**完全未修改**的 `evals/rpc-runner.ts`、`evals/cases.ts` 与 `evals/fixtures/slow-verify/`（`SLOW_TEST_PRE_GATE_MS = 11500`、门控硬上限 `45000ms`、防测试篡改 SHA-256 校验、严格 `lastEdit < verifyOk < goalComplete` 事件顺序判定）。
- **复现命令**：
  ```bash
  # 1. 确定性单测与 RPC 判据自检（87/87）
  node --test tests/*.test.ts evals/rpc-analyzer.test.ts

  # 2. 真实模型长驻 RPC 专项评测（4 用例 × k=2）
  node evals/run.ts --extension ./extensions/index.ts \
    --case rpc-async-bash-wake,rpc-goal-loop,rpc-goal-bg-guidance,rpc-plan-to-review \
    --repeat 2
  ```

---

## 2. 阶段 1 vs 阶段 2 核心汇总对比（8 次运行）

| 指标 | 阶段 1 基线（`14d4af5`） | 阶段 2 加固后（`0c5ef15`） | 变化 |
| :--- | :---: | :---: | :---: |
| **用例通过率** | `2 / 8` (`25.0%`) | **`7 / 8` (`87.5%`)** | **`+62.5 pp`** |
| **总耗时 / 均耗时** | `697.9s` (`11m38s`) / `87.2s` | **`459.6s` (`7m40s`) / `57.5s`** | **`-34.1%` (`-238.3s`)** |
| **重复空轮询总计（`redundantPoll`）** | `14` 次 | **`1` 次** | **`-92.9%`** |
| **后台空闲自动唤醒（`bgIdleWake`）** | `0` 次 | **`3` 次** *(+4 次轮内 `inTurn` 承接)* | 从完全失效恢复正常 |
| **编辑报错率（`editErr / edits`）** | `0 / 7` (`0.0%`) | **`0 / 10` (`0.0%`)** | 保持 `0%` |
| **热轮次缓存命中率区间（`hotCache`）** | `80.7%–86.7%` | **`80.2%–90.1%`** | 稳定高位 |
| **唤醒 / 插话首轮缓存（`wakeCache` / `guideCache`）** | `n/a` *(未触发)* | **`86.9%–94.4%`** | 无前缀击穿 |
| **主会话 8 次合计费用** | `$0.0620` | `$0.0747` *(完整跑通多轮插话双目标)* | `+$0.0127` |
| **子代理（`reviewer`）2 次合计费用** | `$0.0277` *(111,984 tok)* | **`$0.0177`** *(74,796 tok)* | **`-36.1%`** |
| **主 + 子合并总费用（8 次）** | `$0.0897` | `$0.0924` | 约 `$0.09` / 8 次 |

### 分用例聚合对比（`Repeat Aggregation`，`k = 2`）

| 用例 | 阶段 1 通过率 / 均耗时 / 均轮数 / 主费用 | 阶段 2 通过率 / 均耗时 / 均轮数 / 主费用 | 耗时变化 |
| :--- | :---: | :---: | :---: |
| **`rpc-async-bash-wake`** | `0/2` · `72.5s` · `9.5` · `$0.0108` | **`2/2`** · **`27.0s`** · **`8.5`** · `$0.0101` | **`-62.8%`** |
| **`rpc-goal-loop`** | `0/2` · `89.4s` · `10.0` · `$0.0116` | **`1/2`** · **`64.4s`** · `9.5` · `$0.0113` | **`-28.0%`** |
| **`rpc-goal-bg-guidance`** | `0/2` · `90.2s` · `7.5` · `$0.0090` | **`2/2`** · **`53.5s`** · `12.5` · `$0.0178` | **`-40.7%`** |
| **`rpc-plan-to-review`** | `2/2` · `96.9s` · `12.0` · `$0.0306` | **`2/2`** · **`85.0s`** · `13.5` · `$0.0355` | **`-12.3%`** |

---

## 3. 逐次运行明细

### 3.1 阶段 1 基线明细（`14d4af5`，`2 / 8 PASS`）

| 运行 | 结果 | 耗时 | 轮数 | 工具 / `edit` | 主会话 `cacheRead` | 关键诊断指标 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `rpc-async-bash-wake#1` | `FAIL` | `72.8s` | 10 | `11(err:0)` / `0(err:0)` | `54,272 (85%)` | `yield=2, wake(idle:0/inTurn:0/notif:0), inspect=4, redundantPoll=3, hotCache=86.7%` |
| `rpc-async-bash-wake#2` | `FAIL` | `72.2s` | 9 | `12(err:0)` / `1(err:0)` | `48,128 (83%)` | `yield=3, wake(idle:0/inTurn:0/notif:0), inspect=2, redundantPoll=4, hotCache=84.9%` |
| `rpc-goal-loop#1` | `FAIL` | `90.2s` | 12 | `12(err:0)` / `1(err:0)` | `65,536 (84%)` | `goal=active(1/8), wake(idle:0/inTurn:3), inspect=2, redundantPoll=4, hotCache=85.3%` |
| `rpc-goal-loop#2` | `FAIL` | `88.5s` | 8 | `10(err:1)` / `1(err:0)` | `32,768 (78%)` | `goal=completed(1/8), wake(idle:0/inTurn:0), inspect=0, redundantPoll=0, hotCache=80.7%` |
| `rpc-goal-bg-guidance#1` | `FAIL` | `90.2s` | 7 | `10(err:0)` / `1(err:0)` | `32,768 (81%)` | `injectedInWaitBg=false, guidanceHint=false, goal=active(1/8), redundantPoll=2, hotCache=83.7%` |
| `rpc-goal-bg-guidance#2` | `FAIL` | `90.2s` | 8 | `9(err:0)` / `1(err:0)` | `38,912 (79%)` | `injectedInWaitBg=false, guidanceHint=false, goal=active(1/8), bg(inTurn:1), redundantPoll=1, hotCache=85.5%` |
| `rpc-plan-to-review#1` | `PASS` | `102.5s` | 12 | `14(err:4)` / `1(err:0)` | `99,328 (84%)` | `planOnOff=true, reviewer=1/1, planOffCache=65.5%, hotCache=85.1%, subTok=72645($0.0151)` |
| `rpc-plan-to-review#2` | `PASS` | `91.3s` | 12 | `13(err:2)` / `1(err:0)` | `87,040 (82%)` | `planOnOff=true, reviewer=1/1, planOffCache=53.9%, hotCache=83.2%, subTok=39339($0.0126)` |

**阶段 1 暴露的真实缺陷**：
- [`extensions/modules/async-bash.ts`](../../extensions/modules/async-bash.ts) 在任务超 `10s` 自动切后台后，原 `promptGuidelines` 与工具返回仅写“用 `bg_task(list/tail/kill)` 或 `read(logPath)` 查看或停止”，**从未告知模型系统会在后台任务完成后通过 `[bg-task-done]` 自动唤醒**；
- 结果模型在 6 次后台用例中有 5 次持续执行 `sleep` 或重复 `bg_task(tail)` 轮询（累计 `redundantPoll = 14`），既不交出控制权也不进入 `waiting_bg`，最终撞上 `60s`/`90s` 等待超时。

### 3.2 阶段 2 加固后明细（`0c5ef15`，`7 / 8 PASS`）

| 运行 | 结果 | 耗时 | 轮数 | 工具 / `edit` | 主会话 `cacheRead` | 关键诊断指标 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| `rpc-async-bash-wake#1` | **`PASS`** | `25.4s` | 8 | `8(err:0)` / `1(err:0)` | `40,960 (81%)` | `yield=1, wake(idle:1/inTurn:0/notif:0), inspect=0, redundantPoll=0, wakeCache=86.9%, hotCache=83.0%` |
| `rpc-async-bash-wake#2` | **`PASS`** | `28.5s` | 9 | `8(err:0)` / `1(err:0)` | `49,664 (84%)` | `yield=1, wake(idle:1/inTurn:0/notif:0), inspect=2, redundantPoll=0, wakeCache=94.4%, hotCache=90.1%` |
| `rpc-goal-loop#1` | `FAIL` | `86.5s` | 7 | `7(err:0)` / `1(err:0)` | `26,624 (77%)` | `goal=completed(1/8), wake(idle:0/inTurn:1), inspect=0, redundantPoll=0, wakeCache=n/a, hotCache=80.2%` |
| `rpc-goal-loop#2` | **`PASS`** | `42.3s` | 12 | `11(err:0)` / `1(err:0)` | `68,608 (83%)` | `goal=completed(2/8), wake(idle:1/inTurn:1), inspect=3, redundantPoll=1, wakeCache=89.9%, hotCache=84.4%` |
| `rpc-goal-bg-guidance#1` | **`PASS`** | `70.2s` | 13 | `15(err:0)` / `2(err:0)` | `82,944 (84%)` | `injectedInWaitBg=true, guidanceHint=true, goal=completed(2/8), bg(idle:0/inTurn:1), redundantPoll=0, guideCache=91.1%, hotCache=85.9%` |
| `rpc-goal-bg-guidance#2` | **`PASS`** | `36.8s` | 12 | `15(err:0)` / `2(err:0)` | `73,728 (84%)` | `injectedInWaitBg=true, guidanceHint=true, goal=completed(2/8), bg(idle:0/inTurn:1), redundantPoll=0, guideCache=92.3%, hotCache=86.1%` |
| `rpc-plan-to-review#1` | **`PASS`** | `74.9s` | 12 | `12(err:3)` / `1(err:0)` | `95,232 (85%)` | `planOnOff=true, reviewer=1/1, planOffCache=81.0%, hotCache=86.5%, subTok=37907($0.0092)` |
| `rpc-plan-to-review#2` | **`PASS`** | `95.0s` | 15 | `17(err:6)` / `1(err:0)` | `137,216 (85%)` | `planOnOff=true, reviewer=1/1, planOffCache=56.3%, hotCache=85.9%, subTok=36889($0.0085)` |

---

## 4. 关键观测与唯一未过运行归因

1. **阶段 2 最小修补直击根因（仅 `4` 文件、`+18 / -6` 行）**：
   - 仅在 [`extensions/modules/async-bash.ts`](../../extensions/modules/async-bash.ts)（`yieldSeconds` 参数说明、`promptGuidelines`、`backgrounded` 工具返回）与 [`extensions/modules/goal-mode.ts`](../../extensions/modules/goal-mode.ts)（`[goal-start]` 后台休眠说明、`GOAL_CONTEXT_HINT_TYPE` 双目标验证提醒）补齐契约说明，未改任何核心状态机或默认 `10s` `yieldSeconds` 阈值；
   - `rpc-async-bash-wake` 从 `0/2` 跃升至 **`2/2 PASS`**（均耗时 `72.5s → 27.0s`，`-62.8%`，`redundantPoll = 0/0`，唤醒首轮缓存 `86.9% / 94.4%`）；
   - `rpc-goal-bg-guidance` 从 `0/2` 跃升至 **`2/2 PASS`**（均耗时 `90.2s → 53.5s`，`-40.7%`，两次均严格在 `waiting_bg` 活跃后台期间注入人工插话、命中 `guidanceHint`、轮内承接首次后台完成、双目标均先验测后 `goal_complete`，插话首轮缓存 `91.1% / 92.3%`，`redundantPoll = 0/0`）。
2. **阶段 2 唯一 `FAIL`（`rpc-goal-loop#1`）属合理并行快解，非产品缺陷**：
   - `rpc-goal-loop#1` 实现了 `inspect = 0`、`redundantPoll = 0`、`editErr = 0`、`goal = completed(1/8)`，且**所有修改后验证、防篡改校验与独立终验均通过**；
   - 它之所以未触发 `waiting_bg`，是因为测试切后台后模型没有空等，而是直接并行读完了 37 行的 `pricing.ts`、完成修复并验证通过，在首轮内即完成全部目标（`bg-task-done` 以 `inTurn:1` 抵达），仅未命中测试用例为覆盖 `waiting_bg` 分支设置的前置场景断言。同类用例 `rpc-goal-loop#2` 则在 `42.3s` 完整走通 `waiting_bg → idle-wake → 修复复验 → goal_complete`（`wakeCache = 89.9%`）。
3. **`/plan off` 首轮缓存与 `hotCache` 观测说明**：
   - `rpc-plan-to-review` 在 4 次运行（阶段 1+2）中均 `100% PASS`（`planOnOff = true`、`reviewer = 1/1`、`hotCache = 83.2%–86.5%`）；
   - `/plan off` 后首个请求 `planOffCache` 位于 `53.9%–81.0%`，并非静态前缀击穿（确定性 mock E2E [`tests/phase1-pi-e2e.test.ts`](../../tests/phase1-pi-e2e.test.ts) 已断言 `/plan` 开关前后 system prompt 与有序工具列表 UTF-8 字节完全一致），而是因为前一轮 `/plan on` 刚生成了较长的只读分析方案输出，成为紧接着 `/plan off` 首轮的新增未缓存尾段，随后第 2 轮起热缓存即稳定回到 `85.9%–86.5%`。
4. **后续决策结论**：
   - 阶段 2 加固（`0c5ef15`）收益显著、改动极简、本地确定性测试 **`87 / 87` 全绿**，正式保留合入主干；
   - 现行默认 `10s` `yieldSeconds` 在本轮长驻验车中表现自然，**暂不上调**；待进入日常真实 TUI 研发回流期后按体感再评估；
   - 本套 4 个 `rpc-*` 用例可直接原样复用于下一步 **P1 方向 1（`qwen3.8flash` 跨模型交叉验证）**。
