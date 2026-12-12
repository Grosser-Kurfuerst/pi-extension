# `pi-extension` 后续优化方向与实证验证方案

> **文档定位**：本文档基于 2026 年主流 Coding Agent Harness 公开基准（FrontierHarness Eval v1.1、Terminal-Bench、Artificial Analysis Coding Agent Index v2.1 与 Edit/Hashline 专项实验）的分析结论，结合本仓库当前 [`design.md`](design.md) 的架构边界与阶段 1–4 规划，**按优先级整理**后续可能值得探索的优化方向、收益假设依据以及验证其是否真的有效的实验设计。
>
> **总原则**：所有方向均为**候选假设（Hypothesis）**而非既定需求。任何优化进入主干前，必须先通过可复现的 A/B 实测证明净收益，避免在没有数据支撑时堆砌复杂度。

---

## 1. 外部 Benchmark 结论摘要与基线定位

### 1.1 五大 Harness 实测对比（FrontierHarness Eval v1.1）

FrontierHarness Eval v1.1 在统一容器环境下评测了 **22 种 harness 配置 × 5 个开源模型 × 62 个 SWE/CLI 任务 × 4 次重复（27,280 次运行）**，直接覆盖 `ZCode`、`Codex CLI`、`Pi`、`OpenCode v2`、`Oh My Pi (OMP)`：

| Harness | 综合通过率 | 单通过成本（均值） | Cache 命中率 | 单通过耗时 | 核心特征与胜出场景 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **ZCode** | **61.9%** | ~$1.06 | 92.0% | 57m 08s | 全模型最高通过率梯队；配 DeepSeek V4.1 Flash 与 GLM 长程任务极强 |
| **Codex CLI** | **61.1%** | **~$0.937** | 93.9% | **43m 48s** | 综合均衡度最高（高通过率 + 最低每通过成本 + 极快）；配 GLM-5.3 最优 |
| **Pi（裸核）** | **57.7%** | ~$0.976 | **94.5%** | 54m 01s | 极简低开销标杆、缓存命中率最高；配 GLM-5.3 Flash 性价比第一 |
| **OpenCode v2** | **57.3%** | ~$0.978（单次任务裸成本最低之一 ~$0.56） | 94.3% | **43m 43s** | 速度最快、单次开销极低（较 v1 的 $1.12 / 1h02m 进步显著） |
| **Oh My Pi (OMP)** | **57.3%** | ~$0.983 | 93.1% | 59m 13s | 全模型均分略低于裸 Pi 且耗时更长；但配 Muse 性价比最优，Hashline 在弱编辑模型上收益大 |

### 1.2 从基准中提炼的 4 条核心洞察

1. **存在强烈的 Model × Harness 交互效应**：模型本身决定约 92.8% 的成本基线，但**固定同一模型更换 Harness，单任务成本仍可波动 1.8x–5.0x**，且不同模型对应的最优 Harness 完全不同（GLM-5.3 → Codex，DeepSeek V4.1 Flash → ZCode，GLM-5.3 Flash → Pi，Muse → OMP）。
2. **重型特性堆砌 ≠ 通过率提升**：`OMP` 在 `Pi` 上叠加了大量 Rust 工具链、LSP、DAP 与子代理，但全模型均分（57.3%）未超过裸 `Pi`（57.7%），缓存命中率反而下降 1.4 个百分点、单通过耗时增加 5 分钟。多余的工具定义与重型步骤容易引入噪声和额外轮次。
3. **高 Cache 命中率不等于低总成本**：OpenCode v1 的缓存命中率高达 94.6%（全场最高），但因轮次过多导致总 token 膨胀，单通过成本（$1.12）与耗时（1h 02m）反而最差；OpenCode v2 通过削减无谓回合与工具输出噪音，将耗时压缩至 43m 43s。
4. **64.5% 的推理算力消耗在失败轨迹上**：大量失败并非模型能力不足，而是 Harness 缺少收敛与错误打断机制，导致模型过早宣布完成，或在同一编辑错误/失败测试中反复空转直至上下文退化。

### 1.3 当前 `pi-extension` 已做对的基线护城河

对照 [`design.md`](design.md)，当前阶段 1–4 规划已避开上述大多数常见坑，后续任何优化都**不得破坏以下既定原则**：
- **极简底盘、不 fork 内核、不堆成第二个 OMP**（保留裸 `pi` 的低开销优势）；
- **静态前缀字节级稳定**（固定工具注册顺序、不动态 `setActiveTools`、模式提示放队尾，保住 ~94.5% 高缓存命中率红利）；
- **只读子进程上下文隔离**（`reviewer` / `explorer` 在独立子进程执行，不污染主会话）；
- **非破坏性输出控噪**（Phase 3 完整日志从第 0 字节无损落盘 + 后台结束仅回传紧凑摘要，既防上下文膨胀又不破坏前缀缓存）。

裸 `pi`（57.7% / 54m）相比第一梯队 `ZCode`（61.9%）和 `Codex CLI`（61.1% / 43m48s），仍有 **~3.4–4.2 个百分点的通过率差距**与 **~10 分钟的耗时差距**。

### 1.4 本仓库 FrontierHarness v1.1 25 题三组实证基线（2026-12-07）

在隔离 Docker 评测环境（Harbor `0.28.0`，4 vCPU / 8 GiB RAM，固定模型 `qoder/qoder-team/dfmodel`、`effort=high`、同单价计费）上，从 FrontierHarness v1.1 全库 62 题中按 `memory ≤ 4096 MB`、纯工程类均衡抽取 **25 题**（19 道 TB2.1 + 6 道 TB4，TB4 单题超时收紧至 `1800s`），完成 **75 trials** 三组横向盲测：

| 对照组 | 原始通过率 | 有效通过率（剔除基础设施异常） | 21 题公共有效集 | 平均纯执行耗时 | 平均步数 | 缓存命中率 | 总费用 / `$/pass` | `editErrors / editCalls` | `bash` 截断次数 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`qoder-pi`（裸 Pi 1.8.0）** | 19/25 (76.0%) | 19/25 (76.0%) | **15/21 (71.4%)** | **285.3s** | **24.1** | 95.0% | **$1.396 / $0.0735** | **0 / 31 (0.00%)** | 3 |
| **`qoder-pi-ext`（+ 扩展）** | 19/25 (76.0%) | **19/24 (79.2%)** *(1 题校验器 TLS 瞬断)* | **15/21 (71.4%)** | 366.2s | 25.9 | **96.7%** | $1.518 / $0.0799 | **0 / 36 (0.00%)** | **0** |
| **`qoder-opencode-v2`（2.4.5）** | 14/25 (56.0%) | 14/21 (66.7%) *(4 题 npm setup 超时)* | 14/21 (66.7%) | 300.6s *(21 题)* | 29.5 *(21 题)* | 97.3% | $1.738 / $0.1241 | **0 / 82 (0.00%)** | — |

**本次实测直接确立的 4 条决策结论**（以下优先级与状态均据此修订）：
1. **路线拍板**：`pi` / `pi-ext` 在通过率、速度、成本（单通过便宜 ~36%–41%）与部署稳定性上全面胜过 `opencode v2`，后续聚焦 `pi + pi-extension`。
2. **`read` 行号前缀零副作用且有正增益**：`pi-ext` 的 `editErrors = 0/36`（零误抄行号），且 `read` 调用量较裸 `pi` 翻倍（69 vs 28）、`bash` 报错率更低（33 vs 43）。
3. **证伪 / 降级两项旧假设**：**方向 6（Hashline / `apply_patch`）已证伪关闭**（三组合计 `0 / 149` 编辑错误，远低于 10% 红线）；**方向 2（Head + Tail 日志截断）降为低优观察**（25 题里 `pi-ext` 触发 `bash` 截断 0 次，非当前瓶颈）。
4. **定位出两项真实高优先短板**：① **`subagent(reviewer)` 硬格式校验误杀**：在三组中唯一只有 `pi-ext` 通过的 TB4 难题 `batched-eval-parity` 上，`reviewer` 首次完整审查因开头多了自然语言开场白被 `validateReviewerVerdict` 整份判错重跑；② **`pi-ext` 耗时溢价（366s vs 285s）**：集中在长程死胡同重复试错（如 `ontology-kg-querying` 跑至 100 步 / 1172s / $0.41）及固定三段式详细汇报开销。

### 1.5 本仓库 FrontierHarness v1.1 全量 62 题四组终测（2026-12-09，优化 01–03 落地后）

完成优化 01–03（`b07f05b`）并在 `njudilabTest`（8 vCPU / 24 GiB RAM）完成四组官方最新离线二进制注入后，跑完 FrontierHarness Eval v1.1 **全量 62 题 × 4 组 = 248 trials**（`qoder/qoder-team/dfmodel`、`effort=high`、单题上限 `2400s`、**零安装/基础设施异常**，总消耗 `0.840B` 含缓存 token / `$26.63`；完整报告与逐题矩阵见 [`evaluations/2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md`](evaluations/2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md)）：

| 排名 | 对照组 | 全量通过率（62 题） | TB2 (45) / TB4 (17) | 平均耗时 / 步数 | 缓存命中率 | 总费用 / `$/pass` | `editErrors / editCalls` | `bash` 截断 |
| :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **#1** | **`qoder-pi-ext`** *(1.8.0 + `b07f05b`)* | **`43/62` (`69.4%`)** | **40/45** / 3/17 | 588.5s / 40.8 | 97.1% | `$6.724` / **`$0.1564`** | `6/105` (`5.7%`) | `3/2420` |
| **#2** | **`qoder-omp`** *(19.4.8)* | `41/62` (`66.1%`) | 38/45 / 3/17 | **511.0s** / 42.1 | **97.5%** | `$7.233` / `$0.1764` | **`49/200` (`24.5%`)** | `39/2150` |
| **#3** | **`qoder-pi`** *(裸 1.8.0)* | `40/62` (`64.5%`) | 37/45 / 3/17 | 523.6s / **35.4** | 96.7% | **`$5.969`** / **`$0.1492`** | `2/51` (`3.9%`) | `3/2235` |
| **#4** | **`qoder-opencode-v2`** *(2.4.5)* | `39/62` (`62.9%`) | 37/45 / 2/17 | 539.5s / 41.2 | **97.5%** | `$6.709` / `$0.1720` | `2/256` (`0.8%`) | — |

- **全量 62 题新增实证结论**：
  1. **`pi-ext` 全场第一**：`69.4%` 同时领先裸 `pi`（+4.8 pp）、重型 `omp 19.4.8`（+3.2 pp，且总 token 少 16.2%、`$/pass` 便宜 11.3%）和 `opencode v2.4.5`（+6.5 pp，且 `$/pass` 便宜 9.1%）；
  2. **彻底铁证关闭方向 6（Hashline）**：`omp` Hashline 在 `dfmodel` 上编辑报错率高达 **`24.5%`（49/200）**，而原生 `edit` 仅 `3.9%–5.7%`；
  3. **定位新微调点**：`pi-ext` 的 7 次超时中有 **5 次已写出正确解并通过校验**，仍在重复跑慢验证直到撞墙——后续可按需在 `APPEND_SYSTEM.md` 提醒“验收通过即收尾，不重复全量复跑慢测试”。

---

## 2. 候选优化方向总览（按实证后优先级排序）

排序依据：**实证暴露痛点强度 × 与当前底盘的契合度 ÷ 改动复杂度与副作用风险**。经过优化 01–08 后，`pi-extension` 已完成 `dfmodel`（62 题四组第一 `69.4%`）与 `qwen4-max`（本地长驻 `20/20`、远端 27 题含全量 17/17 TB4 并列第一 `44.4%` 且比 `opencode-v2` 快 `38.8%` / 省 `32.5%`、领先裸 `pi` `+11.1 pp`）双模型实证闭环，以及优化 07（证伪同模型自主 `reviewer`）与优化 08（`web_search` / `web_fetch` 克制型指引精修）。后续严守“不堆 Harness 税”原则，按最新实证调整优先级如下：

| 优先级 | 当前状态 | 优化方向 | 借鉴来源 / 实证依据 | 改动体量与风险 | 详细方案 / 启动时机 |
| :---: | :---: | :--- | :--- | :---: | :--- |
| — | **已完成** | **方向 3A：`/goal` 队尾过程状态锚定** | Codex CLI 进度锚定 | 极小 · 零风险 | 已合入 Phase 4（`goal-continue`/`goal-wake` 附带 `turn N/M` + `touchedFiles`） |
| — | **已完成** | **方向 5b：`read` 工具输出行号增强** | 消除 `rg -n`/`nl -ba` 往返 | 小 · 零副作用 | 优化 01：[`optimizations/1-read-line-numbers.md`](optimizations/1-read-line-numbers.md)（双模型原生 `edit` 低报错且 `read` 效率翻倍） |
| — | **已完成** | **方向 7：移除 `reviewer` 硬格式校验 + `APPEND_SYSTEM.md` 弹性汇报与反空转精简** | 25 题实测轨迹 + Codex CLI / ZCode | 极小 · 近零风险 | 优化 02：[`optimizations/2-reviewer-verdict-and-prompt-conciseness.md`](optimizations/2-reviewer-verdict-and-prompt-conciseness.md)（7 题 4/7 反超裸 `pi`，均耗时 -22.6%、单通过成本 -34.3%） |
| — | **已完成** | **方向 8：重构 `agents/reviewer.md` 与 `implementation-review-loop` / `implement-plan-iterations` Skill** | 25+7 题实证信号 + Codex 7 维底本 | 小 · 低风险 | 优化 03：[`optimizations/3-review-skills-and-reviewer-refactor.md`](optimizations/3-review-skills-and-reviewer-refactor.md)（`052976b`，真实 `reviewer` 耗时 -23.7%、总 token -25.1%、检出与反过度工程质量提升） |
| — | **已完成** | **方向 10：验证收尾止损与探索收敛约束** | 全量 62 题均耗时 `588.5s` 与 7 次超时轨迹取证 | 极小（提示词 2 行）· 零代码风险 | 优化 04：[`optimizations/4-verification-convergence-stop.md`](optimizations/4-verification-convergence-stop.md)（`86dd0f5`，12 题 × `k=2` 均耗时 -24.5%、超时腰斩、零早退失败、缓存 97.7%） |
| — | **已完成（验车与加固落地；转日常回流）** | **方向 9：长驻差异化能力（`/goal` + `async-bash` + `/plan`）真实场景验证与定向 `rpc` 压测** | 全量 248 次 Harbor 评测均为单轮 `--print`；14 道失败 TB4 轨迹取证确认 `bashTO = 0/14` 且全员自信交卷，故改用本地 `evals/` 真实 `rpc` 验车 | 小（加固 4 文件 `+18/-6` 行）· 零状态机风险 | 优化 05：[`optimizations/5-long-lived-rpc-eval-and-hardening.md`](optimizations/5-long-lived-rpc-eval-and-hardening.md)（`14d4af5` → `0c5ef15`，长驻 4 用例 × `k=2` `2/8 → 7/8`、耗时 `-34.1%`、空轮询 `14 → 1`）；后续转日常真实 TUI 研发回流 |
| — | **已完成（`dfmodel` + `qwen4-max` 双模型闭环）** | **方向 1：量化评测闭环（跨模型交叉验证 + 本地 `evals/` 补强）** | FrontierHarness Model × Harness 强交互效应 | 小（`evals/` 6 文件）· 零生产代码风险 | 优化 06：[`optimizations/6-cross-model-eval-and-evals-hardening.md`](optimizations/6-cross-model-eval-and-evals-hardening.md)（`5994b4f`，`qwen4-max (high)` 本地 20/20 全过、远端 27 题 81 trials 含全量 17/17 TB4：`pi-ext` `12/27` 领先裸 `pi` `+11.1 pp`，与 `opencode-v2` 并列第一且快 `38.8%` / 省 `32.5%`） |
| — | **已完成（实证 `No-Go` 回滚自主触发；保留非 Git 底座与远端合账）** | **方向 5a-review（优化 07）：高风险边界 `subagent(reviewer)` 自主复核引导与防滥调 A/B** | `qwen4-max` 8 题配对 66 trials 实证 | 极小（回滚 `subagent.ts` `5094b09`，保留 `reviewer.md:13` + 非 Git E2E） | 优化 07：[`optimizations/7-subagent-reviewer-boundary-guidance.md`](optimizations/7-subagent-reviewer-boundary-guidance.md) · [`evaluations/2026-12-10-opt07-reviewer-guidance-ab-eff45a2.md`](evaluations/2026-12-10-opt07-reviewer-guidance-ab-eff45a2.md)（领域门控实现 TB4 `10/10`、TB2 `0/6`，但同模型同源盲区致 TB4 `0/10` vs `ctrl 2/10`、耗时 `+41.4%`/费用 `+33.4%`；关闭同模型自主触发，仅保留显式调用或未来异构模型审查选项） |
| — | **已完成（采纳 1 行克制型 `web_fetch` 指引）** | **优化 08：`web_search` 与 `web_fetch` 两阶段配合配对评测** | Phase 5 网页工具真实组合能力核验（双模型 24 trials 本地 Mock 配对 A/B） | 极小（`web-search.ts` 提示词 1 行 `5de2e93` + `evals/` 2 用例 `082413c`）· 零状态机风险 | 优化 08：[`optimizations/8-web-search-fetch-coordination.md`](optimizations/8-web-search-fetch-coordination.md) · [`evaluations/2026-12-11-opt08-web-search-fetch-ab-5de2e93.md`](evaluations/2026-12-11-opt08-web-search-fetch-ab-5de2e93.md)（证伪“缺召回”并定位过度抓取；`5de2e93` 稳住正例 `6/6`，`dfmodel` 抓页 `5→3`/费用 `-20%`，`qwen4-max` 反例 `2/3→3/3`/耗时 `-26%`） |
| **P0** | **持续进行** | **日常真实 TUI 研发实战回流（含 Phase 5 网页工具体验）** | 离线基准未覆盖交互式 `/plan`、`/goal`、`async-bash` 与 `web_search`/`web_fetch` 真实体感 | 零代码 · 体验采集 | 持续 1–2 周真实项目使用，沉淀长程卡点、超时阈值与网页检索体验，作为 P2 方向立项前置依据 |
| **P1** | **待排期** | **方向 1 增量：`qwen3.8-flash`（`qfmodel`）低成本跨模型交叉验证** | 验证低价档模型是否可作为日常高频替代 `dfmodel` 的高性价比档 | 零代码（复用优化 06 现成套件） | 本地与远端模型目录已预配 `qfmodel`（`low/medium/xhigh`、`131K` 输出），可随时一键复跑 |
| **P1** | **待排期（零代码）** | **方向 5c：子代理分层 / 异构模型路由配置** | Codex CLI / ZCode 角色分层路由 + 优化 07 同源盲区实证 | 零代码（复用既有 `agents/*.md` `model`/`thinking` 配置） | 依托 [`agent-loader.ts`](../extensions/lib/agent-loader.ts) 既有模型覆写能力：待 `qfmodel` 摸底后试点低价快模型跑 `explorer`，并在显式 `/implementation-review-loop` 试点异构模型跑 `reviewer` 打破同源盲区 |
| **P2** | **暂缓** | **SWE-bench Pro 10–12 题大仓库抽样 & 方向 5a-explore（大仓库 `explorer` 边界引导 / 轻量并行只读探索）** | Codex `explorer` / ZCode `Explore` 大仓库降噪思路 | 极小（提示词或轻量只读并发）+ 外部抽样成本 | **已明确暂缓**：中小仓库冷启动子代理反而更贵，待 P0 日常大仓库实战高频暴露检索上下文膨胀后再重启，并用主+子合账验证盈亏 |
| **P2** | **待实战样本** | **方向 3B & 方向 4：轻量 `update_plan` 工具 / `/goal` 代码级空转早警** | Codex CLI / `ontology-kg-querying` 轨迹 | 小–中 · 需防误杀与滥调 | 优化 02/04 提示词收敛已覆盖大部分空转；仅当日常真实 `/goal` 轨迹仍频繁暴露忘步骤或死循环时再评估 |
| **P3** | **降级观察** | **方向 2：日志截断预览改为 Head + Tail 首眼保真** | Codex CLI 截断策略 | 极小 · 近零风险 | `dfmodel` 62 题（`3/2420 = 0.12%`）与 `qwen4-max` 27 题（`0/600 = 0%`）双模型均证实极低触发率，持续观察 |
| **关闭** | **已证伪/不做** | **方向 6：编辑原语增强（Hashline / `apply_patch`）** | OMP / Codex CLI | 中 · 反转风险高 | **已彻底关闭**：双模型实证原生 `edit` 报错极低（`dfmodel` `5.7%` vs `omp 24.5%`；`qwen4-max` **`0/56 = 0.0%`**），坚决维持原生 `edit` |

---

## 3. 各方向详细依据与验证方案

### 方向 1（已完成 `dfmodel` + `qwen4-max` 双模型量化闭环）：完善量化评测闭环（跨模型交叉验证与本地度量补强）

> **2026-12-10 实证状态（已完成）**：
> - **单模型全量基线**：远端 `njudilabTest` 已完成 `dfmodel` 25 题三组基线、7 题定向复测与**全量 62 题四组终测（248 trials，见 [`evaluations/2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md`](evaluations/2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md)）**；
> - **本地 `evals/` 补强与 `qwen4-max` 跨模型交叉验证（优化 06，commit `5994b4f`）**：详见 [`optimizations/6-cross-model-eval-and-evals-hardening.md`](optimizations/6-cross-model-eval-and-evals-hardening.md) 与 [`evaluations/2026-12-10-qwen4max-cross-model-5994b4f.md`](evaluations/2026-12-10-qwen4max-cross-model-5994b4f.md)。已完成 `--thinking` / `--thinking-levels`、`--repeat N` 与双 runner 统一主+子合账（`105/105` 单测全绿）；在 **`qwen4-max (high)`** 上本地 11 题（20 次含长驻 `rpc-*`）**`20/20 PASS`**（`redundantPoll = 0`、`editErr = 0`），远端无外网检索对等 **27 题（10 TB2 + 全量 17/17 TB4 = 81 trials）** 中 **`qoder-pi-ext`（`12/27 = 44.4%`，TB2 `9/10` / TB4 `3/17` 独赢 `intrastat-meldung`，`408.9s`，`$0.729/pass`，`0/56` editErr）** 领先裸 `pi`（`9/27`）`+11.1 pp`，并与 `opencode-v2`（`12/27`，`668.3s`，`$1.081/pass`）并列第一但快 `38.8%`、省 `32.5%` 费用；
> - **后续排期**：`qwen3.8-flash`（`qfmodel`，`low/medium/xhigh`）本地与远端目录均已预配，列为 **P1 待排期**，可直接零改代码复用现有套件评估低价档；**SWE-bench Pro 10–12 题大仓库抽样明确暂缓（P2）**。

- **排在 P0 的原因**：没有可信的衡量尺子，后续 P1–P3 的任何改动都无法区分“真有效”还是“心理安慰 / Harness 税”。且改动只涉及 `evals/` 与外部评测脚本，零运行时风险。
- **候选做法**：
  1. **本地 `evals/` 增强（轻量改动）**：
     - 在 `evals/run.ts` 汇总表中补充**可配置单价折算的等效美元成本**、**非缓存有效 token（`input + output`）**、以及**支持 `--repeat N` 自动跑多次输出均值与波动**，避免被单次随机性或“高缓存命中但多跑了轮次”的假象误导。
  2. **外部标准基准 A/B 验证（Phase 3 & 4 完成后执行）**：
     - 基于 **Harbor** 框架（`harbor-framework/harbor`），固定主力模型（如 `qoder/qoder-team/dfmodel` / DeepSeek Flash + 1 个对照组模型），跑以下抽样组合横向对比 **裸 `pi` vs `pi + pi-extension`（必要时加跑 `OpenCode v2` / `Codex CLI` 作为外部参照）**：
       - **FrontierHarness Eval v1.1**（`frontier-harness-eval/frontier-harness-eval@v1.1.0`，抽样 15–20 题）：验证 SWE + CLI 复合能力并对照公开榜单；
       - **Terminal-Bench 2.0/2.1**（`terminal-bench@2.0`，抽样 15–20 题）：验证终端排错、长耗时命令与 `async-bash` 收益；
       - **Aider Polyglot**（`aider/aider-polyglot`，抽样 20–30 题）或 **SWE-bench Pro**（`scale-ai/swe-bench-pro`，抽样 10–15 题）：分别验证多语言编辑效率与长程多文件工程能力。
- **为什么这么做可能是有用的**：
  - **外部依据**：FrontierHarness v1.1 证明单一缓存指标极易失真（OpenCode v1 94.6% 缓存命中却最贵最慢），只有综合看 `Pass Rate`、`$/pass`、`Time per Pass` 与跨题库表现，才能判断扩展带来的是正增益还是负开销。
  - **当前缺口**：现有 [`evals/`](../evals/README.md) 含 5 个基线用例 + 2 个扩展专属用例，适合高频回归与协议校验，但任务规模与复杂度尚不足以量化整套 `pi-extension` 在长程 SWE/Terminal 场景下的真实净收益。
- **如何测试评测闭环本身是否有效**：
  - **区分度校验**：在同一模型下用该抽样集对比至少 2 个已知存在差异的配置（例如裸 `pi` vs 挂载完整 `pi-extension`、或关闭 vs 开启 `APPEND_SYSTEM.md`），确认评测集能稳定复现方向一致的指标差异（`k = 3` 次重复下结论不因随机噪声翻转），且运行成本与耗时落在日常可承受预算内。

---

### 方向 2（原 P1 → 降级 P3 观察）：日志截断预览改为 Head + Tail 首眼保真

> **2026-12-10 实证状态**：`dfmodel` 全量 62 题终测中 `pi-ext` 触发 `bash` 截断仅 **`3 / 2420`（`0.12%`）**（裸 `pi` `3 / 2235`，`omp` `39 / 2150`），`qwen4-max` 27 题终测中更是 **`0 / 600`（`0.0%`）**，双模型持续确认非当前瓶颈，**保持 `P3` 降级观察**。

- **排在 P1 首位的原因**：改动体量极小、不新增工具、不改变静态前缀、不破坏完整落盘机制，且直接解决编译/测试失败日志“第一条根因在开头”的高频痛点，性价比最高。
- **候选做法（保持极简）**：
  - 保留 Phase 3 [`bg-task-manager.ts`](../extensions/lib/bg-task-manager.ts) 中“从第 0 字节完整无损落盘”的底层能力不变；
  - 仅在输出**确实触发截断**时，将返回给模型的预览从纯尾部窗口（当前同步尾 2000 行 / 50KB、后台结束唤醒尾 30 行 / 4KB）改为 **Head + 省略说明 + Tail** 双端预览：
    - **后台唤醒紧凑摘要**（优先受益）：如将 30 行 / 4KB 拆分为“前 10 行 + `[... omitted X lines / Y bytes; full log: <logPath> ...]` + 后 20 行”（字节上限维持 4KB 不膨胀）；
    - **同步截断输出**：如保留少量头部（如前 100 行 / 8KB）+ 省略提示 + 尾部主体（如后 1900 行 / 42KB），总字节上限维持 50KB 不变。
- **为什么这么做可能是有用的**：
  - **外部依据**：Codex CLI 广泛采用 Head + Tail 截断，兼顾“开头第一条报错”与“末尾总结/退出码”。
  - **当前缺口**：[`bg-task-manager.ts`](../extensions/lib/bg-task-manager.ts) 目前只返回 `TailSnapshot`。而 TypeScript / Rust / C++ 的编译级联报错或单测失败，**真正根因往往出现在前 10–15 行**，结尾常常全是次生级联报错或统计汇总。仅给尾摘要时，模型要么额外花一轮去 `read` 日志开头（拖慢耗时、多付一次全上下文输入），要么直接被尾部噪音误导。
- **潜在风险**：
  - 头部占用了少量尾预览额度，对于“开头全是启动 banner、报错只在最后 30 行”的日志可能略微压缩尾部可见行数；因此头部占比必须克制（如后台摘要仅分 1/3 给头部，同步截断仅分 ~15% 给头部）。
- **如何测试是不是真的有用**：
  1. **测试集**：构造两类构建/测试失败用例——① **根因在前 15 行、尾部有 200+ 行级联报错或统计汇总**（如扩展现有 `noisy-logs` 场景）；② **开头有 50 行噪音 banner、根因在最后 20 行**（反向用例，防退化）。
  2. **对照组 vs 实验组**（固定同一模型与总字节上限）：
     - 对照组 A：现行纯尾部预览（`TailSnapshot`）；
     - 实验组 B：同字节上限下的 Head + Tail 预览。
  3. **核心观测指标**：首次报错定位所需 `turns`、是否触发额外的日志文件 `read` 轮次、端到端 `durationMs`、总输入 token 与 `Pass Rate`。
- **判定标准（Go / No-Go）**：
  - 开头根因用例平均减少 ≥ 1 轮工具调用或提升一次修复率，同时尾部根因反向用例无通过率/轮次退化，即采纳。

---

### 方向 3（3A 已完成；3B 调为 P2 待评估）：`/goal` 过程状态锚定（及按需评估轻量 `update_plan`）

> **2026-12-07 实证状态**：档位 A 已合入 Phase 4；档位 B 涉及新增常驻工具，需待方向 9 收集真实 `/goal` 长程轨迹后确认存在明显“忘步骤/漏验收”痛点再评估。

- **排在 P1 的原因**：直击裸 `pi` 相比 Codex CLI 的核心差距之一（长程多步任务中的 *Lost in the Middle* 漂移与漏项早退），且可分两档低风险渐进演进。
- **概念边界**：本仓库的 `/plan` 是**执行前的只读权限开关**；本方向聚焦的是**执行过程中的动态进度锚定**（类似 Codex CLI 的 `update_plan` / Claude Code 的 `TodoWrite`），两者职责正交、互不冲突。
- **候选做法（分两档演进）**：
  - **档位 A（极轻量，可顺手合入 Phase 4）**：不新增任何工具，仅利用 [`phase-4.md`](phases/phase-4.md) 已采集的 `state.goal.touchedFiles` 与 `usedTurns/maxTurns`，在 `goal-continue` 与 `goal-wake` 队尾短提示中附带结构化状态摘要（例如 `[goal] turn 4/12; touched: a.ts, b.ts; verify remaining criteria or call goal_complete once verified.`）。
  - **档位 B（独立工具版，需 P0 评测支撑后再评估）**：新增极简无副作用工具 `update_plan({ steps: Array<{ step: string; status: "pending" | "in_progress" | "completed" }> })`（约束同一时刻最多一个 `in_progress`），在 UI 渲染清单并在多步方案实现、长程 `/goal` 探索与 Compaction 后持续外置进度；明确要求 1–2 步简单任务禁止调用。
- **为什么这么做可能是有用的**：
  - **外部依据**：Codex CLI 兼顾 61.1% 高通过率与 43m48s 低耗时，核心设计之一是通过 `update_plan` 在每推进一阶段后将剩余 `pending` 步骤刷到最新上下文末尾，强制对抗长程漂移并防止漏掉末尾单测/文档验收项。
  - **当前缺口**：[`phase-4.md`](phases/phase-4.md) 中的 `/goal` 目前只管终态 `goal_complete` 与总轮数；在 10 轮以上的多文件探索或按长方案分步实现中，主力模型（DeepSeek Flash / MiniMax）缺少显式逐项核销的锚点。
- **潜在风险**：
  - 档位 B 新增常驻工具会略微增加静态工具列表长度，且轻量模型可能在简单 1–2 步任务上“形式主义”滥调 `update_plan`，白白多出一两轮往返。
- **如何测试是不是真的有用**：
  1. **测试集**：同时覆盖两类——① **长程多步任务**（含 5+ 改动点与独立验收项的方案实现、Harbor 抽样 15–20 题多步任务）；② **简单短任务**（测档位 B 是否乱调工具拖慢速度）。
  2. **对照组 vs 实验组**（固定模型、相同 `maxTurns` 与静态提示词）：
     - 对照组 A：无过程进度锚定的基础版 `/goal` / 常态会话；
     - 实验组 B：档位 A（队尾状态摘要）或档位 B（`update_plan` 工具）。
  3. **核心观测指标**：`Pass Rate`（重点关注漏验收项比率）、平均 `turns`、`$/pass`、`durationMs`、简单任务的工具调用增量与前缀字节稳定性。
- **判定标准（Go / No-Go）**：
  - 档位 A：无成本回归且长程任务稳定性持平或提升即可保留；
  - 档位 B：长程任务通过率提升 ≥ 3 个百分点（或同通过率下 `turns` / `$/pass` 下降 ≥ 10%），且简单任务未出现明显冗余调用拖慢，才合入常驻工具。

---

### 方向 4（P2，待真实 `/goal` 轨迹评估）：连续无效重试 / 空转检测与早停提示

> **2026-12-07 实证状态**：方向 7（优化 02）通过纯提示词反空转已将 `ontology-kg-querying` 耗时压降 45%（1172s → 649.9s）、7 题均耗时压降 22.6%。代码级空转早警仅在方向 9 真实 `/goal` 运行中仍频繁出现死循环时再启动。

- **排在 P2 的原因**：针对 FrontierHarness v1.1 揭示的“64.5% 算力浪费在失败轨迹”问题止损价值很大，但阈值和判定条件强依赖主力模型真实轨迹数据，不宜提前盲写。
- **候选做法（保持极简）**：
  - 在 `/goal` 运行状态机中维护极简的连续失败计数：当观测到**连续 N 轮（如 3 轮）同一 `edit` 报错、工具报错率高、或 `touchedFiles` 无新增但测试持续失败**时；
  - 不做复杂自动修复兜底，仅在队尾注入一句极短的换路诊断提示（要求先重读目标文件与完整报错、停止重复同类动作）；若提示后仍连续空转达到阈值，提前收敛并如实暴露失败摘要。
- **为什么这么做可能是有用的**：
  - **外部依据**：FrontierHarness v1.1 显示近三分之二的推理费用消耗在最终失败的尝试中，主因是模型陷入局部报错死循环。
  - **当前缺口**：当前 `/goal` 仅依赖硬上限 `maxTurns`（默认 12 轮）截止，无法区分“稳步推进的 12 轮”和“原地打转的 12 轮”。
- **潜在风险**：
  - 阈值过严会误杀需要多轮调试才能收敛的难题（拉低通过率）；规则过于复杂会违背“不做复杂启发式兜底”的原则。
- **如何测试是不是真的有用**：
  1. **测试集**：必须双集并测——① **易卡死/带误导报错的难题**（如 `noisy-logs` 变体、Terminal-Bench 易循环排错题）；② **正常需要 6–10 轮迭代才能收敛的复杂题**（测防误杀）。
  2. **对照组 vs 实验组**：对照组 A（仅 `maxTurns = 12`）vs 实验组 B（轻量空转提示 / 早停）。
  3. **核心观测指标**：失败轨迹的平均 token 消耗与耗时、整体 `Pass Rate`（是否救回卡死题且不误杀正常题）、综合 `$/pass`。
- **判定标准（Go / No-Go）**：
  - 整体 `Pass Rate` **不下降**，同时失败轨迹平均成本下降 ≥ 20% 或综合 `$/pass` 明显改善，才予以保留；若误杀正常难题，立即放宽阈值或仅保留换路提醒不提前中断。

---

### 方向 5（5b 已完成；5a-review 已证伪关闭；5c 列为 P1 零代码试点；5a-explore 暂缓为 P2）：子代理体系演进与主会话检索增效

> **2026-12-10–11 实证与 Codex / ZCode 对标结论**：
> - **主流 Harness 对标（Codex CLI MultiAgent V2 / ZCode）**：Codex CLI 提供 `explorer` / `worker` / `default` + 并发编排（`spawn_agent` / `wait_agent` / `interrupt_agent`）+ `fork_turns` 上下文继承与按角色模型/思考路由；ZCode 提供只读 `Explore` 与可写 `general-purpose` 并行子线程。但二者在单题/中小任务里同样克制（裸 `Pi` 零子代理仍超过重型 `OMP`），真正高收益集中于三类场景：**① 大仓库广域只读探索降噪**、**② 真正独立的并行子流**、**③ 分层/异构模型协作**（低价快模型读代码 + 异构强模型复核）。
> - **子方向 5b（已完成，优化 01）**：已通过 [`optimizations/1-read-line-numbers.md`](optimizations/1-read-line-numbers.md) 落地，双模型实证 `read` 效率提升且原生 `edit` 维持极低报错（`dfmodel` `5.7%`、`qwen4-max` `0/56`）；
> - **子方向 5a-review（已完成 · 优化 07 实证 `No-Go` 关闭）**：在 `qwen4-max (high)` 上完成 Preflight + 两轮共 66 trials 配对实测（详表见 [`evaluations/2026-12-10-opt07-reviewer-guidance-ab-eff45a2.md`](evaluations/2026-12-10-opt07-reviewer-guidance-ab-eff45a2.md)）。`Iterate-Once` 领域门控实现 100% 精准触发（TB4 `10/10` `max=1`、TB2 `0/6`），但因**同模型同源盲区**（7/10 直接 `NO_BLOCKING_ISSUES` 背书，3/10 仅修局部 bug 仍挂相同隐藏断言），TB4 净通过 `0/10`（vs `ctrl 2/10`）且耗时 `+41.4%`、总费 `+33.4%`。已按预案回滚 `subagent.ts` 自主触发（`5094b09`），仅保留非 Git `agents/reviewer.md:13` 底座说明、非 Git E2E 单测与远端 Harbor 幂等合账补丁；**关闭“同模型默认提示词自主触发 `reviewer`”路线**，保留用户显式调用；
> - **子方向 5c（`P1` · 零代码试点）**：依托 [`extensions/lib/agent-loader.ts:300-350`](../extensions/lib/agent-loader.ts#L300-L350) 既有 `agents/*.md` 独立 `model`/`thinking` 覆写能力，待 `qwen3.8-flash`（`qfmodel`）摸底后，在用户配置层试点**快/低价模型跑 `explorer`** 与**显式 `/implementation-review-loop` 异构模型跑 `reviewer`**（零核心代码改动，不膨胀静态前缀）；
> - **子方向 5a-explore（`P2` · 暂缓）**：大仓库委派 `subagent(explorer)` 边界引导及按需轻量只读并发，随 SWE-bench Pro 抽样一同暂缓，仅在 P0 日常大仓库实战中高频出现检索撑爆主上下文时重启评估；
> - **明确排除**：不在 `pi-extension` 中引入可写 `worker` 子代理与重型多 Agent 编排（见 §4 第 6 条）。

- **排在 P2 的原因**：主要面向速度与成本优化（缩小与 OpenCode v2 的 10 分钟耗时差），属于“锦上添花”，且需要主+子进程合并记账验证盈亏平衡点。
- **候选做法（优先零代码/薄层调整）**：
  - **子方向 5a（工作流引导，零代码改动）**：在 `prompts/APPEND_SYSTEM.md` 中明确触发边界——小范围精准读取直接用 `read`/`bash(rg)`，跨多文件摸底、调用链追踪或大范围搜索优先单次委派只读 `subagent(explorer)` 返回路径、准确行号与摘要，把探索噪音隔绝在子进程外。
  - **子方向 5b（按需评估主会话行号/只读搜索开销）**：裸 `pi 1.8.0` 主会话默认仅开 `read/bash/edit/write` 且 `read` 不带行号，当前 `APPEND_SYSTEM.md` 要求引用行号前再跑 `rg -n` 或 `nl -ba`。需先实测该纪律在日常任务中多花了多少轮次，再决定是否调整。
- **为什么这么做可能是有用的**：
  - **外部依据**：裸 `pi` 缓存命中率（94.5%）高于 OpenCode v2（94.3%），但单通过耗时慢 10 分钟（54m01s vs 43m43s），核心差距在于工具往返回合数与主上下文中的无效探索噪音。
  - **当前基础**：Phase 2 已具备带 `read/grep/find/ls/git_read` 的只读 `explorer` 子代理，具备上下文隔离基础设施。
- **潜在风险**：
  - **隐性总账膨胀**：`subagent` 独立子进程为冷启动（不共享主会话 Prompt Cache），若小任务也委派 `explorer`，主+子合计总成本与耗时反而会双升；若在主会话直接加多套搜索工具，又会增大工具前缀。
- **如何测试是不是真的有用**：
  1. **测试集**：按仓库规模分组——① 中小规模任务（如 `evals/` 现有 `spec-impl`、`noisy-logs`）；② 大型多文件仓库理解与修改（50+ 文件仓库定位与改动，或 SWE-bench / SWE-Atlas 风格任务）。
  2. **核心观测指标（必须合并总账）**：**主会话 + 全部 `subagent` 合计**的 `input + output + cacheRead` 与等效总成本（`subagent` 工具的 `details.usage` 已上报子进程用量）、端到端墙钟耗时 `durationMs`、主会话 `turns`、行号引用准确率与 `Pass Rate`。
- **判定标准（Go / No-Go）**：
  - 仅在“大仓库场景下主+子合计总成本不升反降、或耗时明显缩短且正确率提升”时，才将该引导写入常态纪律，并在提示中写死“单文件/小范围禁止派 `explorer`”的防滥用边界。

---

### 方向 6（已证伪/关闭）：数据驱动评估轻量编辑原语增强（Hashline / `apply_patch`）

> **2026-12-10 实证结论（双模型铁证关闭）**：FrontierHarness v1.1 全量 62 题 `dfmodel` 四组（248 trials）中，`omp 19.4.8` 的 Hashline 编辑报错率高达 **`24.5%`（49 / 200）**，而原生 `edit` 仅 `3.9%–5.7%`；跨模型 `qwen4-max` 27 题（81 trials）中，原生 `edit` 更是达到 **`0 / 56`（`0.0%`）**（裸 `pi` `0 / 61`、`opencode-v2` `1 / 122`）。**彻底关闭本方向，坚决维持原生 `edit`**（仅在未来切换全新模型且跨模型实测原生 `edit` 报错超过 10% 红线时再重新审查）。

- **排在 P3 的原因**：裸 `pi 1.8.0` 内置 `edit` 已支持批量 `edits[]` 与参数容错；改动底层编辑工具风险最高（不同模型对非标格式适配差异极大，换不好反而降分），**严格遵守“不触发实测红线绝不动手”**。
- **候选做法（两阶段决策，默认不动）**：
  - **阶段 A（只观测，不改代码）**：沿用 [`design.md`](design.md) 现行决策，持续通过 `evals/` 监控主力模型的编辑报错率。
  - **阶段 B（仅当实测触发红线时）**：以独立可选扩展原型二选一验证（绝不 fork Pi 内核）：
    - 选项 1：极简行锚点方案（`read` 输出附短 `LINE#HASH`，配合基于锚点的局部替换，借鉴 `omp`）；
    - 选项 2：多文件原子 `apply_patch` 封装（减少跨文件重构的串行回合数，借鉴 `Codex CLI`）。
- **为什么这么做可能是有用的**：
  - **外部依据**：Can Bölük《The Harness Problem》实测证明，编辑格式对旗舰模型差异有限，但对**轻量/Flash/开源权重模型**影响显著；同时 Codex 的多文件 `apply_patch` 也是其比裸 `pi` 快约 10 分钟的重要因素之一。
  - **当前契合度**：本仓库主力模型正是 DeepSeek Flash / MiniMax，且 `evals/cases.ts` 已内置 `edit-stress` 与 `editErrors` 指标，可零成本先行摸底。
- **潜在风险**：
  - 若目标模型在后训练阶段对标准 `edit` 已适配良好，切换为非标 Hashline 或自定义 diff 语法反而可能导致首次调用报错率上升（正如 FrontierHarness 中 `omp` 全模型均分未超裸 `pi`）。
- **如何测试是不是真的有用**：
  1. **前置摸底（决定是否启动原型）**：
     ```bash
     node evals/run.ts --model <target-model> --case edit-stress
     ```
     并补充 2–3 个真实大文件（>500 行、含重复相似片段）与跨 5+ 文件重构 fixture，各跑 `k = 5` 次，统计 `editErrors / editCalls` 与因编辑报错引发的额外 `turns`。
     - 若 `editErrors / editCalls < 10%` 且无反复编辑卡死，**直接维持原生 `edit`，不启动改造**。
  2. **原型 A/B 验证（仅当摸底触发红线时）**：
     - 对照组 A：`pi` 原生 `edit`；
     - 实验组 B：`node evals/run.ts --model <target-model> --extension ./extensions/<edit-proto>.ts`；
     - 扩大样本：在 Harbor 上加跑 **Aider Polyglot**（抽样 30 题）与 **SWE-bench / FrontierHarness** 多文件改动子集。
  3. **核心观测指标**：`editErrors / editCalls`、编辑失败重试 token、总 `turns`、输出 token 均值、`Pass Rate`、`cacheRead` 命中率。
- **判定标准（Go / No-Go）**：
  - 在目标主力模型上同时满足：① `editErrors` 下降 ≥ 50%；② 综合 `Pass Rate` 至少提升 ≥ 3 个百分点（或平均 `turns`/输出 token 显著下降）；③ 换另一个主力模型时无明显退化，方可作为正式可选模块合入。

---

### 方向 7（已完成）：移除 `reviewer` 硬格式校验 + `APPEND_SYSTEM.md` 弹性汇报与反空转精简

- **实施记录**：见 [`optimizations/2-reviewer-verdict-and-prompt-conciseness.md`](optimizations/2-reviewer-verdict-and-prompt-conciseness.md)（commits `6affdf8`、`36bf729`、`62f9b05`）。
- **实测结果**：7 题分歧/高耗时子集复测中，通过数由 `3/7` 升至 **`4/7`**（反超裸 `pi` 的 `3/7`），均耗时下降 **22.6%**（`989.9s` → `765.9s`），总费用下降 **12.3%**（单通过成本 `$0.2403` 低于裸 `pi` 的 `$0.3105`），缓存命中率 `98.2%`，`editErrors = 0/34`。

---

### 方向 8（已完成）：重构 `agents/reviewer.md` 与 `implementation-review-loop` / `implement-plan-iterations` Skill

- **实施记录**：见 [`optimizations/3-review-skills-and-reviewer-refactor.md`](optimizations/3-review-skills-and-reviewer-refactor.md)（commit `052976b` 及全局 `~/.agents/skills/`、`~/.codex/agents/implementation-reviewer.toml` 同步落地）。
- **实测结果**：80/80 仓库单测/E2E 全绿，Pi `DefaultResourceLoader` 0 告警发现两项 Skill；在真实 `pi 1.8.0` + `qoder/qoder-team/dfmodel` 改前（361 行）vs 改后（122 行）无 diff 粘贴对照冒烟中，改后版自主 `git_read`/`read` 精准检出全部 P1/P2 缺陷并体现反过度工程克制，耗时 **-23.7%**（29.71s → 22.66s）、累计总 token **-25.1%**（45,390 → 33,999）、首轮上下文 token **-16.2%**（5,503 → 4,610）。

---

### 方向 9（已完成 `rpc` 专项验车与定向加固；转日常 TUI 回流）：长驻差异化能力（`/goal` + `async-bash` + `/plan`）真实场景验证与定向 `rpc` 压测

- **实施记录**：见 [`optimizations/5-long-lived-rpc-eval-and-hardening.md`](optimizations/5-long-lived-rpc-eval-and-hardening.md)（阶段 1 `14d4af5`、阶段 2 `0c5ef15`）与实测报告 [`evaluations/2026-12-10-rpc-long-lived-eval-0c5ef15.md`](evaluations/2026-12-10-rpc-long-lived-eval-0c5ef15.md)。
- **TB4 轨迹取证与路径收敛**：全量审计 62 题终测中 `pi-ext` 失败的全部 14 道 TB4 题后，确认 `bash` 超时为 `0 / 14`（9/14 单条 `≤ 8.1s`）且 `14 / 14` 均为 `stop = stop` 自信交卷，遂明确放弃编写远端 Harbor TB4 `rpc` adapter，转向本地 `evals/` 薄 `rpc` 执行器 + 4 个长驻专项用例（覆盖 `async-bash` 自动切后台空闲唤醒、`/goal` 慢测闭环、`waiting_bg` 期间人工插话双目标、`/plan on/off → reviewer` 缓存观测）。
- **实测结果**：阶段 1 基线（`14d4af5`）暴露模型因未知晓自动 `[bg-task-done]` 唤醒而反复 `sleep`/轮询（`2 / 8 PASS`，总耗时 `697.9s`，`redundantPoll = 14`）；阶段 2 仅用 4 文件 `+18 / -6` 行补齐 `async-bash.ts` 与 `goal-mode.ts` 契约说明后（`0c5ef15`，本地确定性回归 `87 / 87` 全绿），同用例复跑升至 **`7 / 8 PASS`**（唯一未过项为模型零轮询并行快解、1 轮完成全部目标与验证）、总耗时 **`-34.1%`**（`697.9s → 459.6s`）、空轮询 **`-92.9%`**（`14 → 1`）、`editErr = 0 / 10`、唤醒与插话首轮缓存 `86.9%–94.4%`。
- **后续动作**：进入 1–2 周日常真实 TUI 项目实战回流，结合体感决定是否微调 `10s` `yieldSeconds` 及 P2 方向 3B（`update_plan`）/ 方向 4（代码级空转早警）；4 个 `rpc-*` 用例可直接复用于 P1 方向 1（`qwen3.8flash` 跨模型交叉验证）。

---

### 方向 10（已完成）：验证收尾止损与探索收敛约束

- **实施记录**：见 [`optimizations/4-verification-convergence-stop.md`](optimizations/4-verification-convergence-stop.md)（commit `86dd0f5`，仅精修 [`prompts/APPEND_SYSTEM.md`](../prompts/APPEND_SYSTEM.md) 第 4–5 行，零代码改动）与实测报告 [`evaluations/2026-12-09-frontierharness-v1.1-dir10-12tasks-k2-86dd0f5.md`](evaluations/2026-12-09-frontierharness-v1.1-dir10-12tasks-k2-86dd0f5.md)。
- **实测结果**：本地 `80/80` 回归全绿；远端 12 题 × `k = 2`（24 trials，100% 覆盖 5 道模式 A 超时题、2 道模式 B 超时题、2 道重慢化题与 3 道护栏题）中，全集均耗时下降 **`24.5%`**（`1387.0s → 1047.5s`）、超时次数腰斩（`7 → 3.5`）、12 题等效总费用下降 `7.8%`、缓存命中 `97.7%`、编辑报错 `2.0%`（`1/50`），`rstan-to-pystan`（`-72%`）、`chess-best-move`（`FAIL → 2/2 PASS`，`-56%`）、`fix-ocaml-gc`（`-55%`）、`video-processing`（`-38%`）显著收敛，且全部失败 trial 经逐一排查确认零例早退漏验。

---

## 4. 明确不建议采纳的方向（负向清单）

基于基准数据、本机 `pi 1.8.0` 能力核查与本仓库极简纯 JS 轻依赖定位，以下方向**明确不纳入后续改造**：

1. **不引入 `node-pty` 持久化交互式伪终端**：本仓库日常研发 99% 为非交互命令；`node-pty` 需 C++ 原生编译与 Node ABI 绑定，会破坏本仓库纯 JS 轻依赖约束（当前 [`package.json`](../package.json) 仅保留 Phase 5 网页正文提取所需的 3 个纯 JS 依赖：`@mozilla/readability`、`linkedom`、`turndown`，无任何原生二进制扩展），且引入 ANSI 清洗、提示符判定与僵尸终端清理等极高维护成本，投入产出比严重倒挂。
2. **不在 `pi-extension` 中自研 MCP 接入，且日常编码避免泛滥挂载 MCP**：本机 `pi 1.8.0` 已原生内置 `builtin:mcp`、`builtin:codemode`（默认按需暴露、不膨胀前缀）与 OAuth 支持；本地有成熟 CLI 的能力直接用 `bash` + `SKILL.md`，仅在强依赖 OAuth SaaS（如 Notion/Jira/Sentry）或有状态浏览器调试时，按需用原生 `pi mcp add` 挂载 1–2 个服务即可（并严守 `/plan` Fail-closed 白名单与 `subagent` 的 `--no-mcp` 隔离）。
3. **不抄 `OMP` 的全套重型 IDE 集成（LSP / DAP / 持久化多语言 Worker）**：基准已证实全模型均分未超裸 `pi` 且拖慢速度、拉低缓存命中率，违背轻量扩展定位。
4. **不抄破坏静态前缀的动态 Compaction 或动态工具列表切换**：OpenCode v2 社区大量成本抖动源于 compaction 改写提示词/工具定义击穿 KV 缓存；继续沿用 `pi 1.8.0` 原生 compaction 与字节级静态前缀设计。
5. **不把单一模型的特化逻辑写死进核心模块**：既然不同模型的最优 Harness 差异显著，任何面向 DeepSeek Flash / MiniMax 的调优都必须停留在薄配置层或独立可选扩展中，确保换模型时可一键开关与重测。
6. **不在 `pi-extension` 中引入可写 `worker` 子代理或重型多 Agent 编排（也不默认开启同模型自主 `reviewer`）**：Codex CLI（`spawn_agent`/`wait_agent`/`fork_turns`）与 ZCode（`general-purpose` 并行写线程）的多 Agent 写编排需要处理文件写冲突/worktree 隔离、跨进程权限与审批同步、状态汇总与冲突合并等极高复杂度，直接破坏本仓库极简底盘定位（重蹈 `OMP` 负收益覆辙）；日常确需多 Agent 并行大改时直接交由上层多会话/平台编排。同时优化 07 已证伪同模型默认自主 `reviewer`（同源盲区致负收益），只读 `subagent` 聚焦用户显式调用、零代码分层/异构模型路由与按需大仓库探索。

---

## 5. 通用 A/B 实验纪律（防止“自嗨式优化”）

后续验证上述任一方向时，统一遵守以下 5 条底线，确保结论可信：

1. **严格单变量对照**：每次实验只改一个变量（例如只加某条扩展或提示词），保证基线组与实验组共享相同模型版本、相同温度/思考挡位、相同超时上限与相同宿主机/容器环境；若测试 `APPEND_SYSTEM.md` 影响，须在无软链条件下显式传递 `--append-system-prompt` 对照。
2. **至少双模型交叉验证**：至少覆盖 **1 个主力轻量/开源模型**（如 DeepSeek Flash / MiniMax）+ **1 个对照组模型**，识别某项优化究竟是通用增益还是仅对特定模型有效。
3. **多次重复防随机抖动**：端到端任务每题至少跑 **`k ≥ 3` 次**（编辑压力等低成本用例建议 `k ≥ 5`），汇报均值与通过率，不以单次偶然成功下结论。
4. **全链路总账与缓存双检验**：
   - 必须同时核验 **确定性前缀字节稳定**（本地 mock E2E）与 **真实服务端 `cacheRead`**；
   - 涉及 `subagent` 的实验必须把**主会话与子进程 token / 耗时合并记账**；
   - 基础设施/限流/网络异常与真实模型任务失败分开统计，不混入通过率。
5. **统一采纳门槛（Go / No-Go）**：一项优化只有满足 **“核心收益指标有明确提升（通过率提升，或同通过率下总成本/耗时显著下降）+ 无前缀缓存退化 + 新增代码简洁可维护”** 三个条件才合入主干；效果打平或无法稳定复现的改动一律不留存。
