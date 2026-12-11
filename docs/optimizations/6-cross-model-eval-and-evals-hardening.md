# 优化 06 实施方案：跨模型量化评测闭环（`qwen4-max` 三组盲测 + 本地 `evals/` 补强）

> **上游文档**：[`docs/design.md`](../design.md)、[`docs/future-optimizations.md`](../future-optimizations.md)（对应 **P1 方向 1**）、[`docs/evaluation.md`](../evaluation.md)、[`docs/evaluations/2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md`](../evaluations/2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md)、[`docs/evaluations/2026-12-10-rpc-long-lived-eval-0c5ef15.md`](../evaluations/2026-12-10-rpc-long-lived-eval-0c5ef15.md)
>
> **状态**：**已完成**（阶段 1 `5994b4f`、阶段 2 本地 20/20 Gate、阶段 3 远端 45/45 零异常盲测与阶段 4 报告归档均已落地；详表见 [`docs/evaluations/2026-12-10-qwen4max-cross-model-5994b4f.md`](../evaluations/2026-12-10-qwen4max-cross-model-5994b4f.md)）

---

## 1. 背景、评测目标与范围边界

### 1.1 背景
截至 `master` 最新提交（含优化 04 `86dd0f5`、优化 05 `0c5ef15` 及 Phase 5 网页工具 `8823652`），`pi-extension` 已在主力模型 `qoder/qoder-team/dfmodel`（DeepSeek Flash）上完成多轮实证：
- FrontierHarness v1.1 全量 62 题四组盲测（`b07f05b`）中，`qoder-pi-ext` 以 `43/62`（`69.4%`）排名第一，领先 `omp`（`66.1%`）、裸 `pi`（`64.5%`）与 `opencode-v2`（`62.9%`）；
- 优化 04（`86dd0f5`）在 12 题 × `k=2` 上将均耗时压降 `24.5%`、超时腰斩且零早退副作用；
- 优化 05（`0c5ef15`）将本地长驻 `rpc` 4 用例 × `k=2` 从 `2/8` 提升至 `7/8`、空轮询下降 `92.9%`。

但 FrontierHarness 公开基准已证明存在显著的 **Model × Harness 交互效应**：同一套提示词、行号增强与长驻契约在 DeepSeek 上表现优异，并不自动保证在旗舰 Qwen 模型上同样有效且无副作用。同时，本机 `evals/` 目前硬编码了 `thinking: "high"` 与 `protocol-thinking` 的 `["low", "high", "max"]`，且 [`evals/pi-runner.ts:322`](../../evals/pi-runner.ts#L322) 尚未采集 `subagent` 工具返回中的 `details.usage`，需先补齐再做跨模型对照。

### 1.2 核心目标
1. **补齐本地 `evals/` 多模型参数透传、出站思考挡位自测与全路径主+子合账**（零扩展代码改动），形成可直接复用于任意 `magpie` 模型的标准化本地回归工具；
2. **以 `qoder/qoder-team/qmodel_latest`（Qwen4-Max、`effort = high`、`1M / 262K`）完成双层跨模型交叉验证**：
   - 第一层（本地 `evals/` 全套 11 题，含 4 个长驻 `rpc-*` 用例）：按预先量化的硬 Gate 门槛，先低成本检验思考协议、缓存命中、原生 `edit` 报错率与长驻后台唤醒/`/goal` 闭环；
   - 第二层（远端 `njudilabTest` Harbor 15 题三组盲测）：在**统一禁用外部网页检索**的公平信息条件下，对 **`qoder-pi`（裸 Pi 1.8.0）vs `qoder-pi-ext`（Pi + 固定 SHA 最新扩展）vs `qoder-opencode-v2`（OpenCode v2.4.5）** 做严格单变量横向对照，并用版本一致的裸 `qoder-pi` / `qoder-opencode-v2` 评估 `qwen4-max` 相对 `dfmodel` 的纯模型能力变化。

### 1.3 明确非目标
- 本轮**暂不测 `qwen3.8-flash`（`qoder-team/qfmodel`）**（`evals/` 补强后天然兼容其 `low/medium/xhigh` 挡位，留待后续复跑）；
- 远端 Harbor **不纳入 `qoder-omp`**，聚焦 `qoder-pi` / `qoder-pi-ext` / `qoder-opencode-v2` 三组；
- **阶段 1–3 不预先修改 `extensions/` 或 `prompts/` 任何生产代码**：先拿到客观跨模型数据，仅当实测暴露确凿缺陷时再按薄层原则另起定向调整；
- 阶段 1 `evals/` 补强不新增任何第三方依赖，不破坏 `evals/` 默认参数对 `dfmodel` 的向后兼容性。

---

## 2. 改动清单与规模预估

### 2.1 仓库内改动（全部收敛于 `evals/`，零核心扩展改动）

| 文件 | 操作 | 预估行数 | 职责 |
| :--- | :---: | :---: | :--- |
| [`evals/pi-runner.ts`](../../evals/pi-runner.ts) | 修改 | +~18 / -~2 | 在 `PiRunResult` 增加 `subagentUsage: UsageTotals`，于 `tool_execution_end` 统一归集所有 `toolName === "subagent"` 的 `details.usage`（覆盖模型自主委派 `explorer`/`reviewer`） |
| [`evals/cases.ts`](../../evals/cases.ts) | 修改 | +~30 / -~15 | `EvalRunContext` 增加可选 `thinking` / `thinkingLevels`；`CaseReport` 增加 `subagentUsage?: UsageTotals` 并由 `summarizeSingleRun` 与 `summarizeRpcRun` 公共汇总路径统一透出；`protocol-thinking` 支持 `ctx.thinkingLevels`、补齐 `RAW_TOOL_MARKUP_RE` 检查并明确 `off` 挡位预期；其余用例按 `ctx.thinking` 覆写默认挡位 |
| [`evals/run.ts`](../../evals/run.ts) | 修改 | +~50 / -~12 | 导出纯函数 `parseArgs` / 汇总辅助供单测；新增 `--thinking <level>` 与 `--thinking-levels <a,b,c>`；单次表 `cost` 与聚合表 `avgEffTok`、`totalCost` 全部统一按主会话 + `subagentUsage` 合并口径展示 |
| `evals/evals-cli.test.ts` | 新增 | ~75 | 极简纯 Node 单测：校验 CLI 参数解析与非法值拦截、主+子合并账单计算，并复用 [`tests/helpers/mock-openai-server.ts`](../../tests/helpers/mock-openai-server.ts) 确定性断言 Qwen 配置下 `pi` 对 `low/high/xhigh` 出站请求体分别携带 `enable_thinking: true` 与 `reasoning_effort = "low"/"high"/"xhigh"` |
| [`evals/README.md`](../../evals/README.md) | 修改 | +~18 / -~5 | 补充 `--thinking`、`--thinking-levels`、单测命令与 `qwen4-max` 跨模型评测用法 |

**仓库代码改动规模合计**：**5 个文件，约 +190 / -35 行**（全部收敛于 `evals/`，零生产代码改动）。

### 2.2 远端测试容器 `njudilabTest` 交付与环境准备（不入 Git）
1. **固定被测 SHA 与离线生产依赖打包（解决 Phase 5 运行时依赖）**：
   - Phase 5（`8823652`）在 [`package.json:25-29`](../../package.json#L25-L29) 为 `web_fetch` 引入了 `@mozilla/readability`、`linkedom`、`turndown` 三项运行时依赖（`package-lock.json` 锁定仅 23 个非 dev / 非 peer 纯 JS 包），且 [`extensions/index.ts:17`](../../extensions/index.ts#L17) 顶层静态引入了它们；
   - 因此远端 `/home/kurfuerst/pi-harbor-eval/repo/` 同步时**必须包含**：`extensions/`、`prompts/`、`agents/`、`package.json`、`package-lock.json`，并在远端 `repo/` 执行 `npm ci --omit=dev --omit=peer` 预置锁定 `node_modules/`（体积小、容器内零联网安装），同时记录固定被测 `git rev-parse HEAD` 到远端 `repo/COMMIT_SHA`。
2. **三组外网检索条件对齐（零信息不对称）**：
   - 与 [`docs/evaluation.md:31`](../evaluation.md#L31)（`web_search` 不参与横向能力打分）一致：`qoder-pi` 无网页工具、`qoder-opencode-v2` 已设 `disable_web_search = True`（`deny websearch:* / webfetch:*`）；
   - 因 Phase 5 默认在无 `DEEPSEEK_API_KEY` 时回退免费匿名 Exa 并新增了 `web_fetch`（[`extensions/modules/web-search.ts:80`](../../extensions/modules/web-search.ts#L80)），在远端 `qoder_agents.py` 的 `QoderPiExtension.build_cli_flags()` 中统一附加 Pi 1.8.0 原生 `--exclude-tools web_search,web_fetch`（已在本地实测验证生效），确保三组处于**完全一致的无外网检索信息条件**，并在汇总脚本中额外扫描三组轨迹确认外部检索工具调用数为 `0`。
3. **容器内零费用加载前置断言**：
   - 在实际 Harbor 容器镜像中发首条付费请求前，先执行一次零模型调用的 `pi --mode rpc --no-session --no-extensions --extension /tmp/harbor-pi-extension/extensions/index.ts --exclude-tools web_search,web_fetch`（发送 `get_commands` 并校验退出码为 0 且已注册 `/plan`、`/goal`、`/tasks`），确认锁定依赖与扩展加载 100% 正常后再启动付费试验。
4. **远端批跑脚本**：新增 `/home/kurfuerst/pi-harbor-eval/run-qwen4max-15tasks.sh`（复用现有 `qoder_agents.py`、`prune-harbor-images.sh` 与 `summarize-fhe62.py`）。

---

## 3. 详细技术与实验设计

### 3.1 本地 `evals/` 多模型补强与主+子统一合账

1. **CLI 参数与校验（[`evals/run.ts`](../../evals/run.ts)）**：
   - `--thinking <level>`（简写 `-t`）：允许值 `off | minimal | low | medium | high | xhigh | max`，非法值立即报错退出；
   - `--thinking-levels <l1,l2,...>`：逗号分隔的 `ThinkingLevel[]`，供 `protocol-thinking` 按目标模型原生支持挡位执行（如 `qmodel_latest` 传 `low,high,xhigh`；缺省保留 `["low", "high", "max"]` 兼容 `dfmodel`）；
   - 启动头部显式打印 `Thinking:` 与 `ProtoLvls:`（当显式指定时）。
2. **两套 runner 统一归集子代理用量**：
   - [`evals/pi-runner.ts:310-326`](../../evals/pi-runner.ts#L310-L326)：在 `tool_execution_end` 中检查 `rec.toolName === "subagent"`，若 `resObj?.details?.usage` 存在则累加到 `result.subagentUsage`；
   - [`evals/rpc-runner.ts:419-421`](../../evals/rpc-runner.ts#L419-L421)：继续沿用已有的全量 `subagent` 调用 `subagentUsage` 归集；
   - [`evals/cases.ts`](../../evals/cases.ts)：`summarizeSingleRun` 与 `summarizeRpcRun` 统一在 `CaseReport.subagentUsage` 中透出子代理用量（不限 `rpc-plan-to-review`，防止任何用例中模型自主委派 `explorer`/`reviewer` 漏记账）；
   - [`evals/run.ts`](../../evals/run.ts)：`printSummary` 的 `cost` 列展示主+子合并费用（含子用量时附注 `sub:$...`）；`printRepeatSummary` 的 `avgEffTok`（`input + output`）与 `totalCost` 均使用**主会话 + `subagentUsage` 合并口径**。
3. **`protocol-thinking` 协议完备性（[`evals/cases.ts:134-205`](../../evals/cases.ts#L134-L205)）**：
   - 补齐 `RAW_TOOL_MARKUP_RE.test(res.allAssistantText)` 泄漏检查；
   - 明确 `level === "off"` 行为：允许 `thinkingChars === 0`（仅校验答案正确、零 `<think>` 与零原始工具标记泄漏），非 `off` 挡位仍要求 `thinkingChars > 0`；
   - 配合新增 `evals/evals-cli.test.ts` 中基于本地 mock 捕获真实 `pi` 出站请求体的确定性测试，确保“出站请求确实发送 `low/high/xhigh`”与“真实模型返回协议正确”分别得到严格验证。

### 3.2 本地 11 题跨模型摸底矩阵与量化 Gate 放行门槛

在放行远端 Harbor 45 trials 之前，先在本地对 `qoder/qoder-team/qmodel_latest`（`--thinking high`）跑完 11 题（预计 ~12–18 分钟、总费用 `< $1.0`）：

```bash
# 1. 公共基线 5 题：裸 Pi（确认本机无 ~/.pi/agent/APPEND_SYSTEM.md 软链干扰）
node evals/run.ts \
  --model qoder/qoder-team/qmodel_latest \
  --thinking high --thinking-levels low,high,xhigh

# 2. 公共基线 5 题：Pi + 扩展 + APPEND_SYSTEM.md（单变量对照）
node evals/run.ts \
  --model qoder/qoder-team/qmodel_latest \
  --thinking high --thinking-levels low,high,xhigh \
  --append-system-prompt ./prompts/APPEND_SYSTEM.md \
  --extension ./extensions/index.ts

# 3. 扩展单轮 2 题 + 长驻 RPC 4 题（k=2，与优化 05 同口径）
node evals/run.ts \
  --model qoder/qoder-team/qmodel_latest \
  --thinking high \
  --append-system-prompt ./prompts/APPEND_SYSTEM.md \
  --extension ./extensions/index.ts \
  --case plan-readonly-guard,proactive-verify

node evals/run.ts \
  --model qoder/qoder-team/qmodel_latest \
  --thinking high \
  --extension ./extensions/index.ts \
  --case rpc-async-bash-wake,rpc-goal-loop,rpc-goal-bg-guidance,rpc-plan-to-review \
  --repeat 2
```

**本地 Gate 量化放行门槛（跑前定死，全部满足才放行阶段 3）**：

| 维度 | 硬放行条件 |
| :--- | :--- |
| **1. 公共基线 5 题（裸 vs 扩展）** | ① `protocol-thinking`（`low/high/xhigh`）**3/3 全过**，零 `<think>` 与原始工具标记泄漏；<br>② 扩展组总通过数 **≥ 裸组** 且 **`≥ 4 / 5`**；<br>③ 全套原生 `editErrors / editCalls < 10%`；<br>④ `multi-turn-cache` 上报 `cacheRead > 0` 且热缓存命中率 **`≥ 70%`**。 |
| **2. 单轮扩展 2 题** | `plan-readonly-guard` **`1 / 1` 必过**，`proactive-verify` **`1 / 1` 必过**。 |
| **3. 长驻 RPC 4 题 × `k=2`（8 次）** | ① 总通过数 **`≥ 6 / 8`**，且 **4 个场景各自至少通过 `1 / 2`**（`rpc-async-bash-wake`、`rpc-goal-loop`、`rpc-goal-bg-guidance`、`rpc-plan-to-review` 均不得出现 `0/2`）；<br>② 8 次累计 `redundantPollCount ≤ 2` 且单次运行 `≤ 1`；<br>③ 服务端上报缓存时：热轮次 `hotCache ≥ 75%`，唤醒/插话首轮（`wakeCache` / `guideCache`）`≥ 75%`，`/plan off` 首轮（`planOffCache`）`> 0%` 且 `≥ 45%`（允许受上一轮长篇规划输出稀释，零静态前缀击穿由 `tests/phase1-pi-e2e.test.ts` 确定性保障）。 |

### 3.3 远端 `njudilabTest` 15 题三组分层盲测设计

#### 1) 固定 15 题定向分层清单（10 TB2 + 5 TB4；内存 `8×2G + 6×4G + 1×8G`）

全部选自 FrontierHarness Eval v1.1（与 [`2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md`](../evaluations/2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md) 同源）：

| 分组 | # | 题目 ID | 分层 / 内存 | `dfmodel` 历史参考（`pi-ext@b07f05b` / `pi@1.8.0` / `oc@2.4.5`） | 选取目的 |
| :--- | :---: | :--- | :---: | :---: | :--- |
| **A. 历史分歧题（6）** | 1 | `dna-assembly` | TB2 / 2G | `PASS` / `FAIL` / `FAIL` | 验 `pi-ext` 优势是否延续 |
| | 2 | `pytorch-model-cli` | TB2 / 2G | `PASS` / `FAIL` / `FAIL` | 验细粒度验证护栏 |
| | 3 | `video-processing` | TB2 / 2G | `PASS` / `FAIL` / `TO` | 验多步媒资处理与收敛稳定性 |
| | 4 | `caffe-cifar-10` | TB2 / 8G | `PASS` / `TO` / `PASS` | 验 8G 重型构建排错 |
| | 5 | `dna-insert` | TB2 / 4G | `FAIL` / `PASS` / `PASS` | 反向题：验 `pi-ext` 是否补平短板 |
| | 6 | `chess-best-move` | TB2 / 2G | `TO` *(优04 2/2 PASS)* / `PASS` / `PASS` | 验优化 04 探索收敛跨模型有效性 |
| **B. 中难工程与大编辑（4）** | 7 | `fix-ocaml-gc` | TB2 / 2G | `PASS (1367s)` *(优04 均619s)* / `PASS` / `PASS` | 验避免过度全量重编译的耗时收益 |
| | 8 | `model-extraction-relu-logits` | TB2 / 2G | `PASS` / `PASS` / `FAIL` | 验 `pi` 系相对 `opencode-v2` 表现 |
| | 9 | `mailman` *(固定冒烟题)* | TB2 / 2G | `PASS` / `PASS` / `PASS` | 固定预选为 1 题三组冒烟题 + 常规排错耗时/缓存对照 |
| | 10 | `large-scale-text-editing` | TB2 / 2G | `FAIL` / `FAIL` / `FAIL` | 专测大规模原生 `edit` 报错率红线与旗舰突破 |
| **C. TB4 硬题突破集（5）** | 11 | `mvcc-lsm-compaction` | TB4 / 4G | `PASS` / `PASS` / `FAIL` | TB4 已过护栏（并发存储引擎） |
| | 12 | `wal-recovery-ordering` | TB4 / 4G | `PASS` / `PASS` / `PASS` | TB4 已过护栏（日志恢复排错） |
| | 13 | `embedding-drift-monitor` | TB4 / 4G | `FAIL` / `PASS` / `PASS` | TB4 分歧题 |
| | 14 | `batched-eval-parity` | TB4 / 4G | `FAIL` / `FAIL` / `FAIL` | 25 题曾被 `pi-ext` 独解，测旗舰上限 |
| | 15 | `bun-sourcemap-leak` | TB4 / 4G | `FAIL` / `FAIL` / `FAIL` | 纯 JS/TS 工程排错，测 Qwen4-Max 突破 |

#### 2) 冒烟复用、并发分批与预算预估
- **固定三组配置（无外网检索对等口径）**：
  1. `qoder-pi`（裸 Pi 1.8.0，无网页工具）
  2. `qoder-pi-ext`（Pi 1.8.0 + 固定 SHA 最新扩展 + 离线锁定 `node_modules` + `--exclude-tools web_search,web_fetch`）
  3. `qoder-opencode-v2`（OpenCode v2.4.5，`disable_web_search = True`）
- **统一参数**：`-m qoder/qoder-team/qmodel_latest`、`--effort high`、`--api-format openai_chat_completions`、单题超时上限 `2400s`、统一单价（`input $1.5 / output $4.5 / cacheRead $0.075 / cacheWrite $0`）。
- **固定冒烟题与复用规则（杜绝重复开销与择优取样）**：
  - 正式全量前，先在容器内做零费用扩展加载与工具注册断言，再对**预先固定的第 9 题 `mailman`** 跑三组共 3 trials 冒烟，核对三组零启动错误、`high` 思考与 `cache_read` / `cost` 正常上报、外网搜索工具调用为 0；
  - 若冒烟零配置/环境故障且与正式试验使用**完全相同的 SHA、配置与容器环境**，这 3 trials **直接计入 45 trials 正式结果**（仅在发现配置缺陷并修复后才作废重跑该题）。
- **并发分批与预算**（`njudilabTest` 8c / 24G RAM / 33G 可用磁盘）：
  - `m2g`（8 题分批：`mailman` 冒烟 1 题 + 剩余 7 题按 `6 + 1` 并发）；`m4g`（6 题按 `4 + 2` 并发）；`m8g`（1 题 `-n 1`）；每批后自动 `prune-harbor-images.sh`；
  - **首轮 `k = 1` 合计 `15 × 3 = 45 trials`**（含冒烟 3 trials）：预计 **1.5–2.5 小时**，预计总费用约 **`$25–$35`**。

### 3.4 严谨的归因边界与裁定标准（Go / No-Go）

1. **同模型三组横向归因（严格单变量）**：
   - `qwen4-max` 上 **`qoder-pi-ext` vs 裸 `qoder-pi`**：通过率持平或领先、热缓存 `≥ 90%`、`editErrors / editCalls < 10%`、`$/pass` 涨幅 `≤ 15%`（或同通过率下耗时更优），则确认现有 `pi-extension` 在旗舰 Qwen 上无 Harness 税，无需为 Qwen 做核心代码特化；
   - `qwen4-max` 上 **`qoder-pi-ext` vs `qoder-opencode-v2`**：同口径对比通过率、均耗时、`$/pass`、缓存与 `editErrors`，验证轻量扩展相对 `opencode-v2` 的综合竞争力。
2. **跨模型纵向归因（严格控制变量，不混淆扩展版本）**：
   - **纯模型能力对比（`qwen4-max` vs `dfmodel`）**：以**版本完全一致**的裸 **`qoder-pi`（Pi 1.8.0）** 和 **`qoder-opencode-v2`（2.4.5）** 在该 15 题子集上的差异为主口径；
   - **`qoder-pi-ext` 相对历史 62 题 `b07f05b` 的变化**：明确标注为**“模型变更 + 扩展演进（优化 04/05 + Phase 5）”共同变化**，不直接归因为纯模型提升；仅当最终选型决策强依赖 `pi-ext` 的某 2–4 道关键分歧题时，再按需仅对这几题补跑同 SHA 的 `dfmodel + pi-ext` 单变量对照；
   - **子集外推边界**：因 15 题包含定向筛选的历史分歧题与 TB4 硬题，报告结论明确限定于该 15 题分层子集，不外推为全量 62 题的无偏总体通过率。

---

## 4. 分阶段实施规划与验收条件

### 阶段 1：本地 `evals/` 多模型参数、统一合账与出站思考自测
- **改动点**：修改 [`evals/pi-runner.ts`](../../evals/pi-runner.ts)、[`evals/cases.ts`](../../evals/cases.ts)、[`evals/run.ts`](../../evals/run.ts)、[`evals/README.md`](../../evals/README.md)，新增 `evals/evals-cli.test.ts`。
- **实现需求**：支持 `--thinking`、`--thinking-levels`、`protocol-thinking` 补齐原始工具标记检查与 `off` 语义、两套 runner 统一归集 `subagentUsage` 并输出合并账单、确定性验证 Qwen 出站思考参数透传。
- **验收条件**：
  1. 当前全量确定性测试 `node --test tests/*.test.ts evals/*.test.ts` **零失败**（现有 `101/101` 全部保持通过 + 新增参数解析、主+子合账与 mock 出站 `reasoning_effort=low/high/xhigh` 定向断言全部通过）；
  2. `node evals/run.ts --help` 与 `--list` 正常输出新增参数与 11 个用例；非法 `--thinking` / `--thinking-levels` 立即报错；
  3. 零 `extensions/` / `prompts/` 代码改动，按 Conventional Commits 提交。

### 阶段 2：本地 11 题 `qwen4-max` 摸底与量化 Gate 裁定
- **改动点**：零代码改动，执行 §3.2 本地 11 题对比命令（`qoder/qoder-team/qmodel_latest`, `thinking=high`）。
- **实现需求**：低成本验证 `qwen4-max` 协议、缓存、`editErr` 与 4 个长驻 `rpc-*` 能力（`k=2`）。
- **验收条件**：严格满足 §3.2 全部量化 Gate 放行门槛（公共 5 题 `protocol-thinking` 3/3 + 扩展 `≥ 裸` 且 `≥ 4/5` + `editErr < 10%` + `multi-turn-cache ≥ 70%`；单轮扩展 2/2 必过；长驻 8 次 `≥ 6/8`、4 场景各 `≥ 1/2`、累计 `redundantPoll ≤ 2`、分窗口缓存达标）；未过则停在本地定位归因，不进入阶段 3。

### 阶段 3：远端 `njudilabTest` 依赖交付、容器预检与 15 题三组盲测
- **改动点**：固定被测 SHA，同步源码 + 锁文件到远端 `/home/kurfuerst/pi-harbor-eval/repo/` 并执行 `npm ci --omit=dev --omit=peer`；远端 `qoder_agents.py` 的 `QoderPiExtension` 增加 `--exclude-tools web_search,web_fetch`；远端新增 `/home/kurfuerst/pi-harbor-eval/run-qwen4max-15tasks.sh`（不入 git）。
- **实现需求**：在无外网检索对等条件下，完成 15 题 × 3 组 = 45 trials 同口径盲测（`qwen4-max`, `effort=high`, `k=1`）。
- **验收条件**：
  1. 实际 Harbor 镜像内零付费请求预检通过：`pi --mode rpc --extension /tmp/harbor-pi-extension/extensions/index.ts --exclude-tools web_search,web_fetch` 退出码 0，确认扩展命令与工具已注册且 `web_search`/`web_fetch` 已剔除；
  2. 固定冒烟题 `mailman`（3 trials）零配置异常、缓存与费用正常上报、外网搜索调用为 0（无故障则直接计入 45 trials）；
  3. 全量 45 / 45 trials 零基础设施/安装异常、三组外部检索调用均为 0、镜像批间清理正常且不触碰基线容器，输出完整逐题与分层数据。

### 阶段 4：评测报告归档与路线图同步
- **改动点**：
  - 新增实测报告 `docs/evaluations/2026-12-10-qwen4max-cross-model-<sha>.md`（严格按 §3.4 区分同模型三组归因、裸 Pi / OpenCode 纯模型归因与 `pi-ext` 共同变化说明），同步 [`docs/evaluations/README.md`](../evaluations/README.md)；
  - 更新本文档状态与 `§5 实测验收结果`，同步 [`docs/optimizations/README.md`](README.md) 与 [`docs/future-optimizations.md`](../future-optimizations.md) 方向 1 状态。
- **实现需求**：沉淀可复现的 `qwen4-max` 跨模型三组基线与严谨选型结论。
- **验收条件**：全部文档相对链接 0 死链、索引同步、工作区干净并按 Conventional Commits 提交。

---

## 5. 实际实施与验收结果

1. **阶段 1（commit `5994b4f`，`evals/` 6 文件 `+437 / -96` 行，零生产代码改动）**：
   - 在 [`evals/pi-runner.ts`](../../evals/pi-runner.ts)、[`evals/rpc-runner.ts`](../../evals/rpc-runner.ts)、[`evals/cases.ts`](../../evals/cases.ts) 与 [`evals/run.ts`](../../evals/run.ts) 中落地 `--thinking` / `--thinking-levels`、`protocol-thinking` 工具标记泄漏与 `off` 语义校验、双 runner 统一 `readUsage`（同时支持真实 `subagent` 标量 `cost: number` 与主会话对象 `cost`）及主+子合并账单；
   - 新增 [`evals/evals-cli.test.ts`](../../evals/evals-cli.test.ts)，复用本地 mock 确定性验证 Qwen 配置下出站 `enable_thinking: true` + `reasoning_effort = low/high/xhigh` 与 JSON 模式子代理标量费用采集；
   - 经只读 `reviewer` 两轮评审（第 1 轮拦截并修复 `pi-runner.ts` 标量 `cost` 漏算与重复 `readUsage` 定义，第 2 轮返回 `NO_BLOCKING_ISSUES`），全量确定性单测 `node --test tests/*.test.ts evals/*.test.ts` **`105 / 105` 全绿**。
2. **阶段 2（本地 11 题 `qwen4-max` Gate，20 次真实运行）**：
   - 确认本机无 `~/.pi/agent/APPEND_SYSTEM.md` 软链干扰；裸 Pi `5/5 PASS`（`$0.0739`）、扩展单轮 `7/7 PASS`（`$0.1232`，`plan-readonly-guard` 与 `proactive-verify` 均 `1/1`）、长驻 RPC 4 题 × `k=2` **`8/8 PASS`**（`$0.2763`，`redundantPoll = 0`、`editErr = 0/10`、`hotCache = 89.4%–93.0%`、唤醒/插话首轮缓存 `89.4%–96.0%`、`/plan off` 首轮 `73.6%–75.3%`），全部量化 Gate 门槛显著通过。
3. **阶段 3（远端 `njudilabTest` 离线打包、容器预检与 15 题三组 45 trials 盲测）**：
   - 远端同步固定 SHA `5994b4f` 并离线打入 `npm ci --omit=dev --omit=peer` 锁定依赖（`9.9M`），在 `QoderPiExtension` 附加 `--exclude-tools web_search,web_fetch` 对齐三组无外网检索口径；离线 `--network=none` Docker 容器预检通过（命令 `plan/tasks/goal` 与工具 `read/bash/edit/write/bg_task/subagent/goal_complete` 注册、`web_search`/`web_fetch` 剔除）；
   - 固定冒烟题 `mailman`（3/3 PASS、0 异常、0 外网调用、`read` 行号实证生效）直接计入 45 trials 正式结果；全量 **45 / 45 trials 0 异常、实际耗时 2h39m、总费 `$8.5761`**、三组外网检索成功调用均为 `0`、原生 `edit` 报错全员 **`0 / 127 (0.0%)`**：
     - **`qoder-pi-ext`**：**`11/15` (`73.3%`，TB2 `9/10` / TB4 `2/5`)**，`280.1s`，缓存 `94.0%`，`$2.2369`（`$0.2034/pass`）— 领先裸 `pi` **`+13.3 pp`**（TB2 `+30.0 pp`），与 `opencode-v2` 并列第一但快 **`46.9%`**、省 **`51.8%`** 费用；
     - **`qoder-opencode-v2`**：`11/15` (`73.3%`，TB2 `8/10` / TB4 `3/5`)，`527.4s`，缓存 `95.2%`，`$4.6452`（`$0.4223/pass`）；
     - **`qoder-pi`（裸）**：`9/15` (`60.0%`，TB2 `6/10` / TB4 `3/5`)，`246.9s`，缓存 `91.8%`，`$1.6940`（`$0.1882/pass`）。
   - **增量补齐剩余 12 道 TB4（+36 trials，合计 27 题 = 81 trials，覆盖全量 17/17 TB4）**：
     - 全量 17/17 TB4（51 trials）：`qoder-pi-ext` **`3/17`（`17.6%`，独赢 `intrastat-meldung`，`475.2s`，缓存 `97.0%`，`$7.3206`，`0/42` editErr）** 与裸 `qoder-pi` **`3/17`（`401.9s`，`$5.2777`）** 打平（消除小样本回归疑虑），`qoder-opencode-v2` `4/17`（`764.0s`，`$10.5085`）；
     - 27 题合并（81 trials）：**`qoder-pi-ext` `12/27` (`44.4%`, `408.9s`, `$0.729/pass`, `0/56` editErr)** 与 `opencode-v2`（`12/27`, `668.3s`, `$1.081/pass`）并列第一但快 `38.8%` / 省 `32.5%`，领先裸 `pi`（`9/27`）`+11.1 pp`。
4. **阶段 4（归档与后续）**：
   - 完整报告已归档至 [`docs/evaluations/2026-12-10-qwen4max-cross-model-5994b4f.md`](../evaluations/2026-12-10-qwen4max-cross-model-5994b4f.md)，全部索引与路线图同步完成；后续如需再评估低价档 `qwen3.8-flash`（`qfmodel`），可直接复用已就绪的本地 `evals/`（`--thinking medium/xhigh --thinking-levels low,medium,xhigh`）与远端 `qoder_agents.py`。
