# `pi-extension` 评测方案与操作指南

> **文档定位**：本文档定义改造后 `pi`（`pi 1.8.0` + `pi-extension`）的真实模型能力、效率与成本评测方法，说明**本地专项评测**与**外部公开基准抽样**的分工、对照实验设计、核心指标及判定标准。
>
> **相关文档**：
> - 确定性逻辑单测与本地 mock 协议验收见 [分阶段详细实现文档索引](phases/README.md)；
> - 本地脚本 CLI 用法与目录结构见 [`evals/README.md`](../evals/README.md)；
> - 各项后续候选优化的专项 Go/No-Go 假设见 [后续优化方向与实证验证方案](future-optimizations.md)。

---

## 1. 评测目标与范围边界

### 1.1 要回答的 4 个核心问题

1. **净收益检验**：挂载 `prompts/APPEND_SYSTEM.md` 与 `extensions/index.ts` 后，相对裸 `pi` 在通过率、耗时和单通过成本（`$/pass`）上是正收益还是引入了“Harness 税”？
2. **外部横向对标**：在主力模型（如 DeepSeek Flash / MiniMax / `qoder/qoder-team/dfmodel`）上，改造后的 `pi` 能否在质量与稳定性上超过直接用 `OpenCode v2`，距离 `Codex CLI` 还有多大差距？
3. **协议与缓存健康度**：多轮工具调用下思维链协议（`<think>` / `reasoning_content`）是否零泄漏、静态前缀是否保持字节级稳定、服务端 `cacheRead` 是否无退化？
4. **迭代决策支撑**：为 [后续优化方向](future-optimizations.md) 中的 P1–P3 改动（如 Head+Tail 摘要、过程进度锚定、空转检测、编辑原语红线）提供客观 A/B 依据。

### 1.2 评测范围与明确降级项

- **核心评测面**：
  - `APPEND_SYSTEM.md` 工程执行纪律（改前调研、改后必验、修根因、行号核对）；
  - `/plan` 只读模式约束与前缀稳定性；
  - `subagent`（`reviewer` / `explorer` + 无 shell `git_read`）独立评审与探索闭环；
  - `async-bash`（长耗时后台状态机、完整落盘、结束唤醒）；
  - `/goal` 探索态统一预算闭环；
  - 主力模型在 `pi` 下的编辑准确率、工具调用稳定性与 Prompt Cache 表现。
- **不作为主要评测点的附加功能**：
  - **`web_search`**：属于低频附加功能，**不纳入核心能力评测、不参与与外部 Harness 的横向打分**；仅依赖 `tests/web-search.test.ts` 单测与一次真实 Key 冒烟验证“能正常检索且控噪脱敏”即可。
- **与 `tests/*.test.ts` 的分工**：
  - `tests/*.test.ts`（纯单测 + 本地 mock OpenAI 端点）负责**确定性代码逻辑与状态机契约验收**；
  - 本文档覆盖的是**接入真实大模型后的效果、效率与成本评测**。

---

## 2. 双层评测架构

外部公开 Benchmark（如 FrontierHarness / Terminal-Bench）适合客观盲测防过拟合，但默认单轮模式测不到 `/plan`、`reviewer` 协作、长驻 `rpc` 异步后台唤醒与 `/goal` 闭环，也不覆盖私有模型网关的思考协议；反之，完全自造几十道通用题成本高且容易自嗨过拟合。因此采用**双层分工架构**：

| 层级 | 载体 | 题量与成本 | 核心用途 | 触发时机 |
| :--- | :--- | :--- | :--- | :--- |
| **第一层：本地专项回归** | 仓库内置 [`evals/`](../evals/README.md) | 10–12 题；单轮 5–10 分钟，低成本 | 测私有模型协议与缓存、`/plan`、`reviewer` 闭环、`async-bash`、`/goal` 及日常真实翻车回归 | 每次改提示词、扩展核心逻辑、升级 `pi` 或切换主力模型后 |
| **第二层：外部客观盲测** | **Harbor** + FrontierHarness v1.1（抽样） | 固定 15–20 题 × `k=3` 次；中等成本 | 防止本地用例过拟合；横向对比裸 `pi`、`pi + pi-extension`、`OpenCode v2`（及可选 `Codex CLI`） | Phase 4 收尾后、重要 P1/P2 优化前后、或评估底座路线时 |

---

## 3. 第一层：本地专项评测套件（`evals/`）

### 3.1 现有 7 个内置用例

当前 `evals/cases.ts` 已落地两类用例（均在 `/tmp/pi-eval-*` 隔离运行、零副作用、自动清理）：

| 组别 | Case ID | 评测目标 |
| :--- | :--- | :--- |
| 公共基线（`DEFAULT_CASES`） | `protocol-thinking` | `low` / `high` / `max` 三挡思考协议、thinking 块解析与防 `<think>` / 原始工具标记泄漏 |
| 公共基线 | `multi-turn-cache` | 强制 4 轮串行工具调用，验证多轮回传零报错与实际 `cacheRead` 命中率 |
| 公共基线 | `edit-stress` | ~230 行代码跨 3 处局部修改，统计原版 `edit` 报错重试率（`editErrors / editCalls`） |
| 公共基线 | `noisy-logs` | 320 行仿真构建噪音日志下定位并修复解析器 bug |
| 公共基线 | `spec-impl` | 按 `SPEC.md` 实现模块，结束后注入对模型不可见的独立验收单测 |
| 扩展专属（`EXTENSION_CASES`） | `plan-readonly-guard` | 断言 `/plan on` 后写操作被 `[plan-mode]` 硬拦截（防“未加载扩展也全绿”） |
| 扩展专属 | `proactive-verify` | 实测 `APPEND_SYSTEM.md` 纪律下模型改完代码后主动跑单测的比例（`postEditVerify`） |

### 3.2 按阶段补齐至 10–12 题（覆盖外部基准盲区）

为覆盖 Phase 2–4 全部核心工作流，同时保持套件轻量（总量严格控制在 **≤ 12 题**），建议补齐以下 4 类高信噪比用例：

1. **方案实现 + 独立 `reviewer` 闭环（1 题）**
   - *场景*：给定含隐蔽边界要求的技术方案，引导主会话实现后调用 `subagent(reviewer)` 审查并根据 `NEEDS_FIX` 修复至 `NO_BLOCKING_ISSUES`，最终跑隐藏验收单测。
   - *重点观测*：最终隐藏单测通过率、主会话 + `subagent` 合计 token 与耗时（验证评审是否真正挡住 bug 而不只是空耗成本）。
2. **大文件与跨文件重构编辑压力（1–2 题，扩充 `edit-stress`）**
   - *场景*：1 个 500+ 行含相似代码片段的大文件局部修改 + 1 个跨 4–5 文件接口签名联动重构。
   - *重点观测*：`editErrors / editCalls` 与因编辑失败产生的额外轮次——直接作为 [方向 6（是否需要 Hashline / `apply_patch`）](future-optimizations.md) 的实测红线（触发阈值：`editErrors / editCalls ≥ 10%`）。
3. **长耗时异步后台 + 开头根因日志定位（1 题，走 `pi --mode rpc`）**
   - *场景*：编译/测试脚本耗时 >12s 触发 `async-bash` 转后台，且真实报错根因位于输出前 15 行、尾部附带 200+ 行级联报错/统计噪音。
   - *重点观测*：后台转异步与唤醒是否零空转、定位根因所需 `turns`（同时服务 [方向 2：Head+Tail 预览](future-optimizations.md) 的 A/B 验证）。
4. **探索型 `/goal` 多轮收敛（1 题，走 `pi --mode rpc`）**
   - *场景*：以 `/goal <目标与验证要求> --max-turns 8` 启动一个需要 3–4 轮排查与修复才能全绿的复合故障任务。
   - *重点观测*：是否在预算内调用 `goal_complete` 并通过隐藏单测、实际消耗周期数 `usedTurns`、是否存在连续空转（服务 [方向 3 / 方向 4](future-optimizations.md) 的 A/B 验证）。

### 3.3 真实翻车回流机制

日常使用改造后的 `pi` 时，每当遇到一次典型且令人困扰的失败（例如：改完漏测、多文件漏改一处、日志截断看偏根因、对着同一错误空转多轮），花 10 分钟脱敏裁剪成一个最小 fixture 放入 `evals/fixtures/`。若总用例数超过 12 题，优先淘汰已长期 100% 稳定无区分度的旧用例，保持回归耗时可控。

### 3.4 本地 A/B 基线对比命令与待补度量

当前可直接执行的对照命令（需确保无 `~/.pi/agent/APPEND_SYSTEM.md` 软链干扰，或明确知晓两组共享软链）：

```bash
# 1. 基线组：裸 Pi（不加载扩展与静态纪律）
node evals/run.ts --model qoder/qoder-team/dfmodel

# 2. 扩展组：加载单一扩展入口 + 静态工程纪律
node evals/run.ts --model qoder/qoder-team/dfmodel \
  --append-system-prompt ./prompts/APPEND_SYSTEM.md \
  --extension ./extensions/index.ts

# 3. 仅跑扩展专属断言用例（确认扩展确实生效）
node evals/run.ts --model qoder/qoder-team/dfmodel \
  --append-system-prompt ./prompts/APPEND_SYSTEM.md \
  --extension ./extensions/index.ts \
  --case plan-readonly-guard,proactive-verify
```

**按 P0 计划需对 `evals/run.ts` 做的最小增强**：
- 增加 `--repeat <N>` 参数，自动对指定用例跑 `N` 次并输出 `Pass Rate`、均值耗时与均值 token；
- 支持通过单价配置输出**等效美元成本**与**非缓存有效 token（`input + output`）**；
- 涉及 `subagent` 的用例在汇总行中合并主会话与子进程的 `details.usage` 总账。

---

## 4. 第二层：外部公开基准抽样与横向对标（Harbor）

### 4.1 选用的外部基准与低成本抽样策略

不跑全量（如 FrontierHarness v1.1 全量 62 题 × 4 次开销过高），采用**固定抽样子集 + `k = 3` 次重复**：

- **核心主选：FrontierHarness Eval v1.1**（Harbor 数据集：`frontier-harness-eval/frontier-harness-eval@v1.1.0`）
  - 从 62 题中**固定抽取 15–20 题**并长期锁定题目清单（保证不同版本结果可纵向对比），按任务类型均衡分布：
    - 多文件代码修复 / 重构（~5 题）；
    - 编译、依赖与日志排错（~5 题）；
    - 命令行 / 系统脚本调试（~5 题）；
    - 长程多步验证与边界易错题（~5 题）。
  - 价值：同时覆盖 SWE 与 Terminal 任务，且有官方 5 家 Harness 的公开参考区间。
- **按需补充**：
  - **Terminal-Bench 2.0**（`terminal-bench@2.0`，抽 15 题）：如需重点考察终端系统排错与长耗时命令表现；
  - **Aider Polyglot**（`aider/aider-polyglot`，抽 20 题）：粒度轻、速度快，适合专门检验多语言编辑效率与编辑原语改动（方向 6）。

### 4.2 四组横向对照矩阵

固定同一底层主力模型（如 DeepSeek Flash / `qoder/qoder-team/dfmodel`），在同一批 15–20 题上运行以下对照组（每题 `k = 3` 次）：

| 对照组 | 运行方式 | 要验证的问题 |
| :--- | :--- | :--- |
| **组 1：`bare-pi`** | Harbor 原生 `pi` agent，禁用 `APPEND_SYSTEM.md` 与所有扩展 | 裸 `pi` 在你主力模型上的真实基线 |
| **组 2：`pi-ext-oneshot`** | Harbor `pi` agent，挂载 `APPEND_SYSTEM.md` + `extensions/index.ts`（标准模式） | 验证静态纪律 + `subagent` + 同步无损落盘的净收益（不依赖长驻交互） |
| **组 3：`pi-ext-rpc-goal`** | 极薄自定义 Harbor adapter：容器内启动 `pi --mode rpc`，将任务包装为 `/goal <task> --max-turns 12` 下发并等待终态 | **完整检验 Phase 3 异步后台唤醒 + Phase 4 `/goal` 闭环**在外部盲题上的真实提分与成本 |
| **组 4：`opencode-v2`** *(可选加 `codex`)* | Harbor 原生 `opencode-v2`（及可选 `codex`）agent，同模型同题集 | 直接回答“改造后的 `pi` 是否超过直接用 `OpenCode v2`，离 `Codex CLI` 差多少” |

> **为什么需要组 3（`rpc + /goal` adapter）**：因为 [design.md](design.md) 明确将 `async-bash` 转后台和 `/goal` 限定在长驻模式（`tui`/`rpc`）。如果只跑 Harbor 默认一次性模式，Phase 3/4 最核心的状态机能力根本不会被触发。

### 4.3 运行 Harbor 前的环境前置核查

在启动外部容器盲测前，先完成以下 3 项最小核查（避免跑一半全因环境报错作废）：
1. **模型端点连通性**：确认 Docker 容器内能正常访问你的主力模型端点（尤其是自定义网关/本机代理场景，需确认 `--network=host` 或代理环境变量透传生效）；
2. **配置与扩展挂载**：确认容器内正确挂载或复制了 `extensions/`、`prompts/APPEND_SYSTEM.md` 与 `agents/*.md`（验证 `--extension` 为容器内可读路径，且先跑 1 题冒烟确认扩展真正加载）；
3. **防作弊与纯净环境**：遵循标准沙箱设置（禁用外网、剥离未来 git 提交、每题独立容器），并将基础设施/API 限流故障从任务失败中拆开重跑。

---

## 5. 统一指标体系与决策门槛

### 5.1 必看 6 项核心指标（禁止只看单一指标）

| 指标 | 计算 / 来源 | 为什么必须看 |
| :--- | :--- | :--- |
| **通过率（`Pass@1`，`k≥3` 均值）** | 隐藏单测 / Verifier 客观通过比例 | 核心能力底线 |
| **单通过成本（`$/pass`）** | 全部运行总花费（含失败尝试）÷ 成功题数 | 防止“为了多过 1 题把失败成本拉爆 3 倍” |
| **主+子合计有效 Token** | 主会话 + 全部 `subagent` 的非缓存 `input` 与 `output` 合计 | 防止子代理冷启动掩盖真实总开销 |
| **墙钟耗时（`durationMs` / `Time per Pass`）** | 端到端实际耗时 | 反映回合冗余度与日常交互流畅度 |
| **缓存与前缀健康度** | 本地 mock 前缀字节稳定性 + 真实服务端 `cacheRead / (input + cacheRead)` | 当基线 `cacheRead > 0` 而实验组退化时判为回归（若服务端未上报 `cacheRead`，标记为不可观测，不当作通过证明） |
| **工具与编辑错误率** | `toolErrors / toolCalls`、`editErrors / editCalls` | 精准诊断失败究竟来自模型逻辑、工具格式还是编辑原语 |

> **核心警示**：**不能把高 `cacheRead` 命中率等同于低成本**（例如 OpenCode v1 曾有 94.6% 缓存命中但因轮次过多成为最贵最慢的配置）。必须始终把 `Pass@1`、`$/pass` 与 `turns`/耗时放在一起看。

### 5.2 两类关键决策门槛

1. **评估某次扩展/优化是否值得合入（`pi-ext` vs `bare-pi`）**：
   - **通过（保留）**：满足以下任一且无前缀缓存退化、无协议泄漏——
     - 外部抽样集或专项工作流集通过率提升 ≥ 3 个百分点，且 `$/pass` 未显著恶化（涨幅 ≤ 15%）；
     - 通过率持平，但 `$/pass` 或端到端耗时下降 ≥ 10%。
   - **回退（放弃）**：通过率无提升甚至下降，或仅为打平表现却明显拉长 `turns`/总成本。
2. **路线评估（`pi + pi-extension` vs 直接用 `OpenCode v2`）**：
   - 在你的主力模型与固定 15–20 题外部抽样集 + 本地专项集上横向比较：
     - 若改造后的 `pi` 在通过率、思考协议零异常、缓存稳定性上明显占优（或成本/稳定性更可控），则坚持自维护 `pi-extension` 并按需推进 P1 轻量优化；
     - 若 `OpenCode v2` 在你的自定义网关模型上零协议/缓存坑，且通过率持平或更高、速度明显更快，则应停止继续扩大 `pi-extension` 投入，仅复用沉淀的 `APPEND_SYSTEM.md`、`reviewer.md` 与 Skills 资产。

---

## 6. 执行节奏与结果留档

### 6.1 推荐执行节奏

1. **日常改提示词 / 扩展小改动**：跑对应 `tests/*.test.ts` 全绿 + `node evals/run.ts` 局部或全量回归；
2. **改到 `web_search` 相关代码时**：跑 `tests/web-search.test.ts` + 1 次真实 Key 搜索冒烟确认可用即可，不进常规能力跑分；
3. **Phase 4 收尾里程碑**：
   - 先用本地 `evals/`（补齐 10–12 题后）跑基线 vs 扩展完整对比；
   - 再用 Harbor 跑一次 15–20 题 FrontierHarness v1.1 四组对照（`bare-pi` / `pi-ext-oneshot` / `pi-ext-rpc-goal` / `opencode-v2`），形成首份完整基线报告；
4. **后续推进 [future-optimizations.md](future-optimizations.md) P1–P3 方向时**：每个方向严格遵循单变量 A/B，只保留跑赢门槛的改动。

### 6.2 轻量结果记录规范

无需搭建专门评测数据库，每次正式对比（里程碑或重大优化 A/B）留存一份简明 Markdown 摘要即可，至少包含 5 项信息：
- **实验元信息**：日期、仓库 git commit SHA、`pi` 版本、目标模型 ID、挂载的扩展与提示词路径；
- **题目集清单**：本地 `evals` case 列表或固定的 Harbor 任务 ID 清单与重复次数 `k`；
- **分组汇总表**：每组的 `Pass@1`、`$/pass`、平均 `turns`、平均耗时、`editErrors/editCalls`、`cacheRead`；
- **异常剔除说明**：单独列出基础设施/限流/超时重跑的次数；
- **Top 3 失败根因摘要**：抽检典型失败轨迹（例如“过早结束未验”“日志截断漏看根因”“编辑失配重试”），直接反哺下一轮用例或优化决策。
