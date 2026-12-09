# 优化 06 实施方案：跨模型量化评测闭环（`qwen4-max` 三组盲测 + 本地 `evals/` 补强）

> **上游文档**：[`docs/design.md`](../design.md)、[`docs/future-optimizations.md`](../future-optimizations.md)（对应 **P1 方向 1**）、[`docs/evaluation.md`](../evaluation.md)、[`docs/evaluations/2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md`](../evaluations/2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md)、[`docs/evaluations/2026-12-10-rpc-long-lived-eval-0c5ef15.md`](../evaluations/2026-12-10-rpc-long-lived-eval-0c5ef15.md)
>
> **状态**：方案定稿（待实施阶段 1）

---

## 1. 背景、评测目标与范围边界

### 1.1 背景
截至优化 05（`4ac4498`），`pi-extension` 已在主力模型 `qoder/qoder-team/dfmodel`（DeepSeek Flash）上完成三类实证闭环：
- FrontierHarness v1.1 全量 62 题四组盲测中，`qoder-pi-ext` 以 `43/62`（`69.4%`）排名第一，领先 `omp`（`66.1%`）、裸 `pi`（`64.5%`）与 `opencode-v2`（`62.9%`）；
- 优化 04（`86dd0f5`）在 12 题 × `k=2` 上将均耗时压降 `24.5%`、超时腰斩且零早退副作用；
- 优化 05（`0c5ef15`）将本地长驻 `rpc` 4 用例 × `k=2` 从 `2/8` 提升至 `7/8`、空轮询下降 `92.9%`。

但 FrontierHarness 公开基准已证明存在显著的 **Model × Harness 交互效应**：同一套提示词、行号增强与长驻契约在 DeepSeek 上表现优异，并不自动保证在旗舰 Qwen 模型上同样有效且无副作用。同时，本机 `evals/` 目前硬编码了 `thinking: "high"` 与 `protocol-thinking` 的 `["low", "high", "max"]`，尚缺跨模型思考参数透传与单次费用/合并账单展示。

### 1.2 核心目标
1. **补齐本地 `evals/` 多模型度量与思考参数支持**（零扩展代码改动），形成可直接复用于任意 `magpie` 模型的标准化本地回归工具；
2. **以 `qoder/qoder-team/qmodel_latest`（Qwen4-Max、`effort = high`、`1M / 262K`）完成双层跨模型交叉验证**：
   - 第一层（本地 `evals/` 全套 11 题，含 4 个长驻 `rpc-*` 用例）：先低成本检验思考协议、缓存命中、原生 `edit` 报错率与长驻后台唤醒/`/goal` 闭环；
   - 第二层（远端 `njudilabTest` Harbor 15 题三组盲测）：在 **`qoder-pi`（裸 Pi 1.8.0）vs `qoder-pi-ext`（Pi + 最新扩展）vs `qoder-opencode-v2`（OpenCode v2.4.5）** 上横向量化通过率、均耗时、单通过成本（`$/pass`）、缓存命中率与编辑报错率，并检验 `qwen4-max` 相对 `dfmodel` 在 TB4 硬题上的突破幅度。

### 1.3 明确非目标
- 本轮**暂不测 `qwen3.8-flash`（`qoder-team/qfmodel`）**（`evals/` 补强后会天然兼容其 `low/medium/xhigh` 挡位，留待后续随时复跑）；
- 远端 Harbor **不纳入 `qoder-omp`**，聚焦 `qoder-pi` / `qoder-pi-ext` / `qoder-opencode-v2` 三组；
- **阶段 1–3 不预先修改 `extensions/` 或 `prompts/` 任何生产代码**：先拿到客观跨模型数据，仅当实测暴露确凿缺陷时再按薄层原则另起定向调整；
- 不引入第三方 npm 依赖，不破坏 `evals/` 默认参数对 `dfmodel` 的向后兼容性。

---

## 2. 改动清单与规模预估

### 2.1 仓库内改动（全部收敛于 `evals/`，零核心扩展改动）

| 文件 | 操作 | 预估行数 | 职责 |
| :--- | :---: | :---: | :--- |
| [`evals/run.ts`](../../evals/run.ts) | 修改 | +~45 / -~10 | 新增 `--thinking <level>` 与 `--thinking-levels <a,b,c>` CLI 参数校验与透传；单次汇总表补充 `cost` 列；重复聚合表补充非缓存 `effTok` 与主+子代理合并 `totalCost` |
| [`evals/cases.ts`](../../evals/cases.ts) | 修改 | +~20 / -~10 | `EvalRunContext` 增加可选 `thinking` / `thinkingLevels`，`CaseReport` 增加可选 `subagentUsage`；`protocol-thinking` 按 `ctx.thinkingLevels`（缺省 `low,high,max`）运行，其余用例按 `ctx.thinking` 覆写默认挡位，`rpc-plan-to-review` 透出 `subagentUsage` |
| [`evals/README.md`](../../evals/README.md) | 修改 | +~15 / -~5 | 补充 `--thinking`、`--thinking-levels` 与跨模型 `qwen4-max` 示例命令 |

**仓库代码改动规模合计**：**3 个文件，约 +80 / -25 行**（零风险、不影响 `tests/*.test.ts`）。

### 2.2 远端测试容器 `njudilabTest` 准备（不入 Git）
- 同步 `/home/kurfuerst/pi-harbor-eval/repo/` 至当前 `master` 最新提交（确保远端 `qoder-pi-ext` 同步包含优化 04 `APPEND_SYSTEM.md` 与优化 05 `async-bash.ts`/`goal-mode.ts`）；
- 复用已更新完成的 `/home/kurfuerst/pi-harbor-eval/adapters/qoder_agents.py`（已含 `qoder-team/qmodel_latest` 的 Pi / OpenCode v2 模型定义与 `1.5 / 4.5 / 0.075` 统一单价）；
- 新增轻量子集启动脚本 `/home/kurfuerst/pi-harbor-eval/run-qwen4max-15tasks.sh`（复用现有 `prune-harbor-images.sh` 与 `summarize-fhe62.py`，支持断点续跑与分批清镜像）。

---

## 3. 详细技术与实验设计

### 3.1 本地 `evals/` 多模型参数与完整账单补强

1. **CLI 参数与校验（[`evals/run.ts`](../../evals/run.ts)）**：
   - `--thinking <level>`（简写 `-t`）：允许值 `off | minimal | low | medium | high | xhigh | max`，非合法值立即报错退出；
   - `--thinking-levels <l1,l2,...>`：逗号分隔的 `ThinkingLevel[]`，供 `protocol-thinking` 按目标模型原生支持挡位执行（例如 `qmodel_latest` 传 `low,high,xhigh`；缺省仍为 `["low", "high", "max"]` 保持向后兼容）；
   - 启动元信息头部打印 `Thinking:`（若显式传入）与 `ProtoLvls:`（若显式传入），确保评测日志自描述。
2. **用例透传策略（[`evals/cases.ts`](../../evals/cases.ts)）**：
   - `protocol-thinking`：使用 `ctx.thinkingLevels ?? ["low", "high", "max"]`；标题保持清晰，摘要 `notes` 逐档输出 `<level>:ok(<chars>c)`；
   - `plan-readonly-guard`：维持轻量默认 `"low"`（若显式传 `ctx.thinking` 则尊重用户指定）；
   - 其余 9 个用例（`multi-turn-cache`、`edit-stress`、`noisy-logs`、`spec-impl`、`proactive-verify` 及 4 个 `rpc-*`）：从硬编码 `"high"` 改为 `ctx.thinking ?? "high"`；
   - `CaseReport` 新增可选 `subagentUsage?: UsageTotals`，`rpc-plan-to-review` 在返回报告中挂上 `metrics.subagentUsage`。
3. **汇总与合账输出（[`evals/run.ts`](../../evals/run.ts)）**：
   - `printSummary` 新增 `cost` 列：无子代理时显示 `$0.0123`，有 `subagentUsage.cost > 0` 时显示 `$<合并总费> (sub:$<子费>)`；
   - `printRepeatSummary` 补充 `avgEffTok`（`Math.round(avg(input + output))`）且 `totalCost` 按主会话 + `subagentUsage` 合并记账，严格对齐 [`docs/future-optimizations.md:295`](../future-optimizations.md#L295) 的全链路总账纪律。

### 3.2 本地 11 题跨模型摸底矩阵（Gate）

在放行远端 Harbor 45 trials 之前，先在本地对 `qoder/qoder-team/qmodel_latest`（`--thinking high`）完成低成本全套摸底（预计总耗时 ~12–18 分钟、总费用 `< $1.0`）：

```bash
# 1. 公共基线 5 题：裸 Pi（对照基准）
node evals/run.ts \
  --model qoder/qoder-team/qmodel_latest \
  --thinking high --thinking-levels low,high,xhigh

# 2. 公共基线 5 题：Pi + 扩展 + APPEND_SYSTEM.md（单变量对照）
node evals/run.ts \
  --model qoder/qoder-team/qmodel_latest \
  --thinking high --thinking-levels low,high,xhigh \
  --append-system-prompt ./prompts/APPEND_SYSTEM.md \
  --extension ./extensions/index.ts

# 3. 扩展单轮 2 题 + 长驻 RPC 4 题（k=2 复现优化 05 同口径）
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

> **注意软链隔离**：本机若存在 `~/.pi/agent/APPEND_SYSTEM.md` 软链，跑第 1 条“裸 Pi”对照前需先确认软链状态（避免裸组隐式吃到全局 `APPEND_SYSTEM.md`）。

**本地 Gate 放行条件**：
- `protocol-thinking`（`low / high / xhigh`）全部通过，零 `<think>` 或原始工具标记泄漏；
- 5 题公共基线中 `pi-ext` 相对裸 `pi` 无通过率倒挂、缓存命中率健康、`editErrors / editCalls < 10%`；
- 4 个长驻 `rpc-*` 用例（8 次）唤醒、`waiting_bg` 插话双目标与 `/plan → reviewer` 缓存均表现健康，未复发高频空轮询。

### 3.3 远端 `njudilabTest` 15 题三组分层盲测设计

#### 1) 固定 15 题分层清单（10 TB2 + 5 TB4；内存 `8×2G + 6×4G + 1×8G`）

全部选自 FrontierHarness Eval v1.1（与 [`2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md`](../evaluations/2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md) 完全同源，便于跨模型纵向对比）：

| 分组 | # | 题目 ID | 分层 / 内存 | `dfmodel` 参照（`pi-ext` / `pi` / `opencode-v2`） | 选取目的 |
| :--- | :---: | :--- | :---: | :---: | :--- |
| **A. 历史分歧题（6）** | 1 | `dna-assembly` | TB2 / 2G | `PASS` / `FAIL` / `FAIL` | 验 `pi-ext` 独赢优势是否延续 |
| | 2 | `pytorch-model-cli` | TB2 / 2G | `PASS` / `FAIL` / `FAIL` | 验防早退护栏与细粒度验证 |
| | 3 | `video-processing` | TB2 / 2G | `PASS` / `FAIL` / `TO` | 验多步媒资处理与收敛稳定性 |
| | 4 | `caffe-cifar-10` | TB2 / 8G | `PASS` / `TO` / `PASS` | 验 8G 重型构建排错 |
| | 5 | `dna-insert` | TB2 / 4G | `FAIL` / `PASS` / `PASS` | 反向题：验 `pi-ext` 在强模型下是否补平短板 |
| | 6 | `chess-best-move` | TB2 / 2G | `TO` *(优04 2/2 PASS)* / `PASS` / `PASS` | 验优化 04 探索收敛在 Qwen4-Max 上是否同样生效 |
| **B. 中难工程与大编辑（4）** | 7 | `fix-ocaml-gc` | TB2 / 2G | `PASS (1367s)` / `PASS` / `PASS` | 验优化 04 避免过度全量重编译的耗时收益 |
| | 8 | `model-extraction-relu-logits` | TB2 / 2G | `PASS` / `PASS` / `FAIL` | 验 `pi` 系相对 `opencode-v2` 优势 |
| | 9 | `mailman` | TB2 / 2G | `PASS` / `PASS` / `PASS` | 验常规系统服务排错耗时税与缓存 |
| | 10 | `large-scale-text-editing` | TB2 / 2G | `FAIL` / `FAIL` / `FAIL` | 专测大规模原生 `edit` 报错率红线与旗舰突破 |
| **C. TB4 硬题突破集（5）** | 11 | `mvcc-lsm-compaction` | TB4 / 4G | `PASS` / `PASS` / `FAIL` | TB4 已过护栏（并发存储引擎） |
| | 12 | `wal-recovery-ordering` | TB4 / 4G | `PASS` / `PASS` / `PASS` | TB4 已过护栏（日志恢复排错） |
| | 13 | `embedding-drift-monitor` | TB4 / 4G | `FAIL` / `PASS` / `PASS` | TB4 分歧题（验证跨模型是否消除差异） |
| | 14 | `batched-eval-parity` | TB4 / 4G | `FAIL` / `FAIL` / `FAIL` | 25 题里曾被 `pi-ext` 独解，验旗舰上限 |
| | 15 | `bun-sourcemap-leak` | TB4 / 4G | `FAIL` / `FAIL` / `FAIL` | 纯 JS/TS 工程内存泄漏，验 Qwen4-Max 能否突破 |

#### 2) 实验控制、并发分批与预算预估
- **三组配置**：
  1. `qoder-pi`（`qoder_agents:QoderBarePi`，裸 Pi 1.8.0）
  2. `qoder-pi-ext`（`qoder_agents:QoderPiExtension`，Pi 1.8.0 + `master` 最新扩展）
  3. `qoder-opencode-v2`（`qoder_agents:QoderOpenCodeV2`，OpenCode v2.4.5，`disable_web_search=true`）
- **统一参数**：`-m qoder/qoder-team/qmodel_latest`、`--effort high`、`--api-format openai_chat_completions`、单题超时上限 `2400s`、统一单价（`input $1.5 / output $4.5 / cacheRead $0.075 / cacheWrite $0`）。
- **前置 1 题三组冒烟**：正式跑 15 题前，先用 1 道轻题（如 `mailman` 或 `large-scale-text-editing`）跑三组共 3 trials，核对 `qoder-pi` / `qoder-pi-ext` / `qoder-opencode-v2` 均零启动错误、正确触发 `high` 推理并正常上报 `cache_read` 与 `cost`，确认无配置坑后再启动全量 15 题。
- **并发分批与规模预估**（`njudilabTest` 8 vCPU / 24 GiB RAM / 33 GiB 可用磁盘）：
  - `m2g`（8 题，分 2 批：`6 + 2`，`-n 6` / `-n 2`）；
  - `m4g`（6 题，分 2 批：`4 + 2`，`-n 4` / `-n 2`）；
  - `m8g`（1 题：`caffe-cifar-10`，`-n 1`）；
  - 每批三组完成后自动运行 `prune-harbor-images.sh` 回收非基线镜像；
  - **首轮 `k = 1` 共 `15 × 3 = 45 trials`**：预计总耗时 **1.5–2.5 小时**，按 `qwen4-max` 相对 `dfmodel` 约 5.5x–7x 综合单价估算，预计总费用约 **`$25–$35`**（如首轮在 `pi-ext` vs `pi` 核心题上出现明显边界波动，再按需仅对 2–3 道分歧题补跑 `k = 2`，不盲目全集翻倍）。

### 3.4 统一量化裁定门槛（Go / No-Go）

1. **跨模型通用性裁定（`pi-ext` vs 裸 `pi`）**：
   - 通过率持平或领先、缓存命中率无退化（Harbor 热缓存 `≥ 90%`）、`editErrors / editCalls < 10%`、`$/pass` 涨幅 `≤ 15%`（或同通过率下耗时更优），则确认现有 `pi-extension` 架构在旗舰 Qwen 模型上同样成立，无需为 Qwen 做额外代码特化；
   - 若某项扩展能力（如 `APPEND_SYSTEM.md` 收尾约束或 `read` 行号）出现明确负向回归，则针对具体失败轨迹定位最小修法。
2. **横向路线裁定（`pi-ext` vs `opencode-v2`）**：
   - 在 `qwen4-max` 上同口径对比通过率、均耗时、`$/pass`、缓存命中率与 `editErrors`，验证轻量 `pi-extension` 在强模型上是否继续保持对 `opencode-v2` 的综合优势。
3. **模型定位裁定（`qwen4-max` vs `dfmodel`）**：
   - 对比 15 题公共集上两模型的 TB2 / TB4 通过率与 `$/pass`，给出日常工程中“常规任务用 `dfmodel` vs 高难架构/TB4 类任务切 `qwen4-max`”的量化决策依据。

---

## 4. 分阶段实施规划与验收条件

### 阶段 1：本地 `evals/` 多模型参数与合并账单补强
- **改动点**：修改 [`evals/run.ts`](../../evals/run.ts)、[`evals/cases.ts`](../../evals/cases.ts)、[`evals/README.md`](../../evals/README.md)。
- **实现需求**：支持 `--thinking`、`--thinking-levels`、单次表 `cost` 及聚合表 `avgEffTok` / 主+子代理合并 `totalCost`，且不破坏原有默认用法。
- **验收条件**：
  1. `node --test tests/*.test.ts evals/rpc-analyzer.test.ts` 全绿（`87/87`）；
  2. `node evals/run.ts --help` 与 `--list` 正常输出新增参数与全部 11 个用例；非法 `--thinking` / `--thinking-levels` 立即报错；
  3. 仅改动 `evals/` 3 个文件，按 Conventional Commits 提交。

### 阶段 2：本地 11 题 `qwen4-max` 摸底与 Gate 验证
- **改动点**：零代码改动，执行 §3.2 的本地 11 题对比命令（`qoder/qoder-team/qmodel_latest`, `thinking=high`）。
- **实现需求**：低成本验证 `qwen4-max` 的思考协议、Prompt Cache、原生 `edit` 报错率，以及 4 个长驻 `rpc-*` 用例（`k=2`）的表现。
- **验收条件**：
  1. `protocol-thinking`（`low/high/xhigh`）全过且零 `<think>` / 工具标记泄漏；
  2. `pi-ext` 在 5 基线题上相对裸 `pi` 无倒挂、`editErr < 10%`；
  3. 4 个长驻 `rpc-*` 用例（8 次）通过率、空轮询与分窗口缓存健康，满足 Gate 放行条件。

### 阶段 3：远端 `njudilabTest` 15 题三组 Harbor 盲测
- **改动点**：同步远端 `/home/kurfuerst/pi-harbor-eval/repo/` 至 `master` 最新提交；远端新建 `/home/kurfuerst/pi-harbor-eval/run-qwen4max-15tasks.sh`（不入 git）。
- **实现需求**：在 15 题分层子集上完成 `qoder-pi`、`qoder-pi-ext`、`qoder-opencode-v2` 三组同口径盲测（`qwen4-max`, `effort=high`, `k=1` 共 45 trials）。
- **验收条件**：
  1. 1 题三组冒烟通过（确认 `opencode-v2` 与 `pi`/`pi-ext` 均正确读取 `qmodel_latest`、`high` 挡位并上报 `cache_read` 与 `cost`）；
  2. 45 / 45 trials 零基础设施/安装/网关配置异常，镜像批间正常清理不碰宿主机基线容器；
  3. 产出完整逐题结果、分组通过率（TB2 / TB4）、均耗时、`$/pass`、缓存命中率与 `editErrors`。

### 阶段 4：评测报告归档与路线图同步
- **改动点**：
  - 新增实测报告 `docs/evaluations/2026-12-10-qwen4max-cross-model-<sha>.md`，同步 [`docs/evaluations/README.md`](../evaluations/README.md)；
  - 更新本文档状态与 `§5 实测验收结果`，同步 [`docs/optimizations/README.md`](README.md) 与 [`docs/future-optimizations.md`](../future-optimizations.md) 方向 1 状态。
- **实现需求**：沉淀 `qwen4-max` 跨模型三组基线与模型选型结论，形成完整可复现档案。
- **验收条件**：全部文档相对链接 0 死链、索引同步、工作区干净并按 Conventional Commits 提交。
