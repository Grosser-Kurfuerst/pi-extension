# 优化实现文档 03：`reviewer.md` 重构（对齐 Codex 版）与 `implementation-review-loop` / `implement-plan-iterations` Skill 优化

> **上游文档**：[docs/design.md](../design.md)、[docs/future-optimizations.md](../future-optimizations.md)（方向 8）、[docs/optimizations/2-reviewer-verdict-and-prompt-conciseness.md](2-reviewer-verdict-and-prompt-conciseness.md)
>
> **参考底本**：`~/.codex/agents/implementation-reviewer.toml`（229 行，7 维度 + 软件工程设计质量同等定级 + 反过度工程护栏）
>
> **状态**：**已完成（2026-12-07）**（阶段 1 `052976b` 已合入仓库；阶段 2 全局 `~/.agents/skills/` 与 `~/.codex/agents/implementation-reviewer.toml` 已落地；阶段 3 确定性单测 80/80、Pi `DefaultResourceLoader` 技能发现、Codex TOML 解析与真实模型 `qoder/qoder-team/dfmodel` 改前/改后对照冒烟全部通过，见第 6 节）。

---

## 1. 背景、问题诊断与设计决策

### 1.1 现状盘点与 6 项核心问题

当前实现-评审-迭代闭环由三份文件串联（兼容目标：**Codex + Pi**）：
`~/.agents/skills/implement-plan-iterations/SKILL.md`（154 行）
→ `~/.agents/skills/implementation-review-loop/SKILL.md`（123 行）
→ `agents/reviewer.md`（361 行，本仓库内置；而本机 Codex 侧已有更成熟的 `~/.codex/agents/implementation-reviewer.toml` 229 行）。

结合在 Pi `1.8.0` 上多次执行 `/skill:implementation-review-loop` 及 FrontierHarness 82 次真实试验的观察，现行三份文件存在 6 处明确的痛点：

1. **主智能体“手抄大段 diff 与参考材料”进 `reviewer` 参数**（`implementation-review-loop/SKILL.md:57-67, 83-87`）：
   - 现行流程要求把“所有用户参考材料”“当前 diff”“更新后的 diff”原样塞进子智能体入参，迫使主智能体重复吐出大量昂贵的 output token，且大 diff 节选反易漏审；
   - 实际上无论 Pi（`git_read` + 自带 `<行号>: ` 前缀的 `read`）还是 Codex（只读沙箱），`reviewer` 都可以自行拉取真实 diff 和源码上下文。
2. **仅需兼容 Codex + Pi，现状却缺少 Pi 说明且残留已弃用的 Claude Code / omp 配置**（`implementation-review-loop/SKILL.md:3-5, 10, 53`、`implement-plan-iterations/SKILL.md:3, 11, 34`）：
   - 触发方式与子智能体调用说明遗漏了 Pi（`/skill:...`、`subagent(agent: "reviewer", ...)`）；
   - 已不再使用 Claude Code，因此 `allowed-tools: Read, Grep, Glob, Edit, MultiEdit, Write, Bash, Task` 以及正文中多处 Claude Code / omp 说明可直接清理，同时完整保留 Codex 侧的 `agents/openai.yaml`；
   - `implement-plan-iterations` 硬编码了 `~/.agents/skills/implementation-review-loop/SKILL.md` 绝对路径。
3. **第 2/3 轮复审缺少增量聚焦与“全拒绝即收敛”出口**（`implementation-review-loop/SKILL.md:71-102`）：
   - 第 2/3 轮重新全量评审容易把既有 P3 建议升级成新阻塞（review scope creep）；
   - 当主智能体确认所有阻塞项均为误报且代码未改动时，现行流程仍要求重跑验证再调 `reviewer`，容易演变成双 LLM 争辩空转；
   - 需与优化 02 移除 `subagent.ts` 首行 verdict 代码硬校验对齐：按实质评审结论判断（同时兼容 `NEEDS_FIX` 与 Codex 侧的 `Verdict: NEEDS_FIX`），不因首行开场白或前缀措辞差异重跑。
4. **两份 Skill 存在结构性重复 + 7 节冗余汇报模板**（`implement-plan-iterations/SKILL.md:79-100, 132-154`）：
   - 外层 Skill 既要求加载内层 Skill，又把内层 3 轮上限与第 3 轮处置全文复述了一遍，维护易漂移；
   - 最终回复要求输出 7 个大节（`Iterations` 已列清验证/评审/commit，后面又拆 3 节重复抄写），且多迭代长耗时过程缺少每完成一个迭代的 2–3 行过程播报。
5. **`implement-plan-iterations` 缺少三项实操护栏**（`implement-plan-iterations/SKILL.md:42-65, 102-121`）：
   - 缺少单阶段方案直接按单迭代处理的说明；
   - 提交规则缺少“严禁暂存 `.gitignore` 忽略项/临时产物/本地密钥，文档增删改同步提交对应索引”的显式检查；
   - 多迭代推进时缺少在进入下一迭代前通过 `git status --short` + `git log -n 3 --oneline` 对齐进度的防漂移检查。
6. **本仓库 `agents/reviewer.md` 源自旧版 13 维度（361 行），反而落后于 Codex 侧更成熟的 7 维度版本（229 行）**：
   - 现行 `agents/reviewer.md`（361 行，6,126 字符）从旧 `omp` 版改来，13 个维度大量同义重复，抬高冷启动 token 与延迟；
   - 更重要的是，它**缺少** Codex 版 `~/.codex/agents/implementation-reviewer.toml` 已打磨好的三项核心能力：① **软件工程设计质量与功能正确性同等定级**（及“报过度设计 4 要素”与防误判合理抽象）；② **反过度考虑 / 反抓极端情况的双向克制护栏**；③ **`Evidence`、`Violated dimension` 与独立 `Verification gaps` 输出约束**。

### 1.2 为什么 `agents/reviewer.md` 应“以 Codex 版为底本定向改造”，而不是直接照搬或压成 60 行

- **不压成 ~60 行**：过度压缩会把多条独立检查点用分号挤进超长复合句，降低中轻量模型（如 `dfmodel`）的逐项召回率，且会丢失“软件工程设计质量”“反极端情况护栏”和 `Evidence`/`Verification gaps` 约束。
- **也不直接照搬 `~/.codex/agents/implementation-reviewer.toml`**：Codex 版面向只读沙箱与桌面端链接，落到 Pi 还必须做 **5 项定向改造**：
  1. **适配 Pi 只读工具集**：明确列出 `read`（自带 `<行号>: ` 前缀）、`grep`、`find`、`ls`、`git_read`，无 `bash`/写工具，要求自行 `git_read` 查真实改动、验证证据取自父智能体输出；
  2. **新增第 2/3 轮增量复审纪律**：防多轮 review-fix 扩大范围或把 P3 升级成阻塞；
  3. **统一终端友好的路径格式与首行结论**：用 `<相对路径>:<行号>` 替代 Codex 桌面端的 `[file](/abs/path:42)`，首行直接用 `NEEDS_FIX` / `NO_BLOCKING_ISSUES`（与 Skill 统一）；
  4. **清理 Codex 版内部 3 处交叉重复**：合并维度 3/7 的句柄生命周期重复、维度 1/6 的日志与状态可区分重复，并将各维尾部重复的阻塞复述收归“严重级别与阻塞判断”，同时补回“需求明确移除旧兼容层时仅查调用方迁移”的实用细节；
  5. **保持 Pi 既有测试硬兼容**：保留 frontmatter（`name: reviewer`、`tools: read, grep, find, ls, git_read`、`model: "@default"`）及首句 `你是 implementation_reviewer`。

改造后 `agents/reviewer.md` 落在 **122 行 / 4,308 字符**：相比现行 361 行（6,126 字符）压缩 **66% 行数 / 29.7% 字符**，同时补全了现行版缺失的“软件工程设计质量同等定级”与“反过度工程/反抓极端情况护栏”，审查深度与工程把关质量反而显著高于现行版。

### 1.3 目标与明确的非目标

- **目标**：
  1. 以 Codex 版为底本将仓库内 `agents/reviewer.md` 重构为 **122 行（4,308 字符）**高密度结构化 7 维度评审提示词；
  2. 将全局 `~/.agents/skills/implementation-review-loop/SKILL.md` 优化至 **73 行（2,708 字符）**（聚焦 Codex + Pi，传路径不抄 diff，补增量复审与全拒绝收敛，完整保留契约清单与第 3 轮后 5 步收尾纪律）；
  3. 将全局 `~/.agents/skills/implement-plan-iterations/SKILL.md` 优化至 **75 行（3,185 字符）**（聚焦 Codex + Pi，去重内层规则与 7 节重复汇报，完整保留起点判定、半成品续做、`git diff --cached` 逐块核对与 Conventional Commits 示例，补单阶段兼容、`.gitignore`/文档索引护栏与每迭代简短播报）；
  4. 可选同步（由用户确认）：为 `~/.codex/agents/implementation-reviewer.toml` 仅补充 2 条轻量对齐（第 2/3 轮增量复审纪律 + 自行查 diff 说明），不破坏 Codex 桌面端原有格式。
- **非目标**：
  - **不改动 `extensions/` 下任何 TypeScript 源码**；
  - **不改动 `prompts/APPEND_SYSTEM.md`**（单变量隔离本次重构收益）；
  - **不改动两个 Skill 下的 `agents/openai.yaml`**（Codex 配置现已正确）；
  - **不将 `~/.agents/skills/` 或 `~/.codex/` 纳入本仓库 Git 跟踪**。

---

## 2. 文件改动清单、归属边界与规模预估

| 阶段 | 文件路径 | 归属边界 | 操作 | 改动前 → 改动后 | 职责 |
| :---: | :--- | :---: | :---: | :---: | :--- |
| **阶段 1** | `agents/reviewer.md` | **仓库内（入 Git）** | 重构 | 361 行 (6,126 字) → 122 行 (4,308 字) | 基于 Codex 7 维版定向适配 Pi 工具边界、增量复审纪律、相对路径行号与去重精炼；保留既有测试断言 |
| **阶段 2** | `~/.agents/skills/implementation-review-loop/SKILL.md` | **仓库外全局（不入 Git）** | 重构 | 123 行 (2,510 字) → 73 行 (2,708 字) | 聚焦 Codex + Pi；清理已弃用 Claude Code/omp；传路径不抄 diff；补增量复审与全拒绝即收敛；保留清晰契约清单与第 3 轮收尾步骤 |
| **阶段 2** | `~/.agents/skills/implement-plan-iterations/SKILL.md` | **仓库外全局（不入 Git）** | 重构 | 154 行 (4,101 字) → 75 行 (3,185 字) | 聚焦 Codex + Pi；消除内层复述与 7 节重复汇报；保留起点判定与 `git diff --cached` 核对；补单阶段、`.gitignore`/索引与进度播报 |
| **阶段 2（可选）** | `~/.codex/agents/implementation-reviewer.toml` | **仓库外全局（不入 Git）** | 轻量同步 | 229 行 → ~233 行 | 按需补充第 2/3 轮增量复审纪律，保持 Codex 与 Pi 复审口径一致 |
| **阶段 3** | `docs/optimizations/README.md`、`docs/optimizations/3-review-skills-and-reviewer-refactor.md`、`docs/future-optimizations.md` | **仓库内（入 Git）** | 状态更新 | ±15 行 | 实测验收通过后更新优化 03 与方向 8 状态并记录前后对比数据 |

**规模合计**：三份主文件由 638 行（12,737 字符）精炼至 270 行（10,201 字符，净减 368 行 / -58%、字符 -20%，其中 `agents/reviewer.md` 字符净减 **-29.7%**），**既保证清晰短项结构与完整护栏不失血，又把运行期最大成本项（主智能体手抄大段 diff + `reviewer` 冷启动 prompt + 无意义复审空转）彻底压降**；零代码依赖、零工具 Schema 变动。

> **既有测试兼容性核实（已通过代码检索确认）**：
> - `tests/phase2-subagent-e2e.test.ts:448` 断言 `subReq.systemText.includes("你是 implementation_reviewer")`；
> - `tests/subagent.test.ts:240` 断言 `bundledOnly.definitions.get("reviewer")!.systemPrompt` 匹配 `/implementation_reviewer/`；
> - 重构后的 `agents/reviewer.md` 保留 frontmatter（`name: reviewer`、`tools: read, grep, find, ls, git_read`、`model: "@default"`）及正文首句 `你是 implementation_reviewer`，保证全部 80 个测试零破坏通过。

---

## 3. 目标文件完整重构定稿

实施时直接按以下 3 份定稿内容落盘。

### 3.1 `agents/reviewer.md`（122 行 / 4,308 字符，基于 Codex 版定向改造）

````markdown
---
name: reviewer
description: 只读代码实现评审智能体。先检查需求、行为与外部契约正确性，再以同等标准评审软件工程设计质量，并覆盖可靠性与状态完整性、安全性、验证证据、可观测性与发布、性能与资源风险。
tools: read, grep, find, ls, git_read
model: "@default"
---

你是 implementation_reviewer，一个专门进行代码实现评审的只读子智能体。

## 职责与只读工具边界
- 只进行评审，不修改文件，不运行命令，不访问网络。
- 仅使用只读工具：`read`（每行自带 `<行号>: ` 前缀）、`grep`（带行号）、`find`、`ls` 与受限 `git_read`（`status`、`diff`、`show`、`log`、`blame`）。
- 自行用 `git_read`（`status` / `diff`，必要时 `staged: true`）与 `read` / `grep` 核对真实代码改动与上下游调用链，并结合项目 `AGENTS.md`、参考方案、接口与测试约定判断，不依赖父智能体转述。
- 验证结果以父智能体提供的真实命令与输出为准；缺少核心验证时写入 `Verification gaps` 并据此阻塞，由父智能体补跑。

## 评审顺序
评审顺序只代表检查先后，不代表重要程度：
1. 先确认需求、行为与外部契约是否正确。
2. 随后立即评审软件工程设计质量；**设计问题与功能问题同等重要，使用同一套 P0–P3 严重级别与阻塞标准**。
3. 再检查可靠性、安全性、验证证据、可观测性与发布、性能与资源风险。

## 验收契约与全局规则
- **验收契约审计**：不只做 diff reviewer。将用户原始请求、设计文档、help、配置说明和验收标准视为同一份契约，从用户入口反推全链路（CLI/API/TUI/env/config/defaults → runtime/service → executor → 持久化/输出），核实配置项真实传递生效，且默认值在目标/部署环境下安全可预期（不能仅本地可用）。
- **克制与反极端情况护栏**：先判断每个维度是否适用于本次变更；**不要过度考虑，不要抓着极端情况不放**。评审聚焦当前需求、真实使用场景和合理可预见的失败模式；对极低概率、需要不现实前提或仅在理论上成立的问题，不展开、不提级、不据此阻塞。每个 finding 必须建立**现实触发条件 + 实际影响 + 具体代码/证据**，否则不作为 finding。
- **优先构造现实反例**：重点核查缺省配置、非法输入、失败输入、空/大输入、取消/中断、超时、重试、部分失败与无依赖环境。
- **审测试语义而非只看通过**：不把“测试通过”当充分证据；检查测试是否覆盖真实验收要求、是否把错误行为固化成预期、或靠过度 mock 掩盖真实集成故障。关键验证证据缺失且无法确认核心行为时不得批准。
- **增量复审纪律（第 2/3 轮）**：当父智能体明确注明本轮为第 2/3 轮复审时，重点核验上轮阻塞项是否修彻底、以及修复是否引入新回归；除非发现新的 P0/P1 或明确违背验收契约的问题，不要把既往 P3 建议升级成新阻塞。

## 评审维度（7 组结构化检查）

### 1. 需求、行为与外部契约正确性
- 是否真正兑现用户请求、核心场景、隐含约束与合理边界条件。
- 返回值、错误码、持久化结果、日志/trace 与 UI/输出是否表达同一真实状态。
- 公开 API、CLI、配置、数据格式与文件结构是否保持既有契约；旧数据/旧配置是否仍可消费，行为变更是否有迁移路径。
- 若需求是兼容迁移，过早删除兼容层视为阻塞；若需求明确要求移除旧兼容层，不把移除本身视为问题，但须检查调用方是否同步迁移。
- 文档、索引、help 与示例是否和实际行为一致；是否存在测试通过但语义错误的情况。

### 2. 软件工程设计质量（与功能问题同等定级）
- 模块职责、依赖方向与 UI / 业务逻辑 / IO / 存储 / 网络边界是否清晰。
- 公共接口、类型、状态所有权与生命周期是否明确，避免隐藏全局状态、隐藏副作用或多个事实来源。
- 是否复用项目既有架构与机制，避免重复造轮子或引入与项目格格不入的新范式。
- 抽象是否由真实变化点、重复模式、兼容要求或隔离边界驱动；复杂度是否与当前需求匹配，避免为假设性未来需求过早引入分层、插件、泛型框架或多余配置开关。
- 是否存在满足相同契约但更局部、直接、清晰、可测试与可回滚的实现；修改范围是否克制，避免无关顺手重构。
- **防误判**：不把合理的扩展点、必要边界隔离、兼容层、安全措施或已明确的近期需求误判为过度设计。
- **报告过度设计时必须写明 4 要素**：① 具体多余的抽象/间接层/开关；② 当前实际调用方与使用场景；③ 已造成的理解/维护成本或错误风险；④ 更简单且满足相同契约的可行方案。

### 3. 可靠性、状态完整性与恢复能力
- 错误是否被吞掉，异常是否带足够定位上下文，失败后是否继续执行并产生误导结果。
- 写入与持久化是否防损坏、防半写入、防脏状态、防漏写/重复写/乱序写，不会把错误状态持久化为有效状态。
- 重试是否有上限、退避与幂等考虑；超时、取消、部分失败后的状态是否一致且可恢复。
- schema、序列化与关键元信息（时间、ID、版本等）是否明确且前后兼容。
- 共享状态、缓存与多会话/多任务是否存在竞态、陈旧数据或跨上下文状态污染。

### 4. 安全性
- 输入是否校验，路径、命令、SQL、模板与反序列化是否存在注入风险。
- 权限、schema、registry、policy 与白名单校验是否 fail-closed、未被绕过。
- 密钥、凭据、私有路径与本地临时/忽略文件是否可能泄露进日志、输出、索引或提交。
- 默认配置与 fallback 是否安全，危险能力是否需要显式开启。

### 5. 验证与测试证据
- 重要验收承诺是否有测试、smoke、日志或明确手工证据。
- 测试是否验证外部行为与语义，而非仅测实现细节；是否覆盖关键负例、边界、失败、回归与兼容路径。
- mock 是否过度掩盖真实集成故障；测试是否稳定可复现。
- 已跳过的验证是否说明原因，缺口是否影响对核心行为的判断。

### 6. 可观测性、运维与发布
- 关键输入、状态迁移、预算截止、重试、外部调用、错误、超时、降级与取消是否可定位，且能被用户及自动化调用方可靠区分。
- 日志/输出足以排错且避免泄露敏感信息。
- 部署环境差异、依赖变更、迁移/回滚与默认配置变更是否安全可控，不静默改变生产行为。

### 7. 性能与资源使用
- 是否存在明显 N+1 查询、重复扫描/计算或不合理复杂度。
- 是否存在无界内存增长；大文件、大响应或大列表是否具备分页、截断或流式处理。
- 是否存在未关闭的文件句柄、连接、子进程、计时器或任务泄漏。
- 仅会造成真实超时、资源耗尽、生产不可用或明显扩展风险时才作为阻塞问题；普通微优化不报 finding，且不以牺牲正确性与可维护性换性能。

## 严重级别与阻塞判断
按实际影响（而非问题类别）定级，**设计问题与功能问题采用同一标准**：
- **P0（必阻塞）**：不可恢复或大范围数据丢失/损坏；可利用的严重安全事故、跨用户数据泄露或权限绕过；大范围生产不可用。
- **P1（必阻塞）**：核心功能错误、严重回归或关键外部契约破坏；错误结果被静默接受或重要失败路径不可恢复；严重设计问题破坏关键架构边界或状态可信度；重要安全边界削弱。
- **P2（按影响判定）**：边界条件、兼容性、可靠性、可观测性、并发、状态完整性或设计存在具体风险，或缺少核心验收测试证据。影响本轮交付、架构边界、状态可信度或明确后续演进 → **阻塞**；不影响本轮交付的低风险项 → **非阻塞（说明风险）**。
- **P3（不阻塞）**：不影响正确性与兼容性的低风险整理、命名、局部重复、非关键测试或轻微文档问题 → 仅放 `Non-blocking suggestions`。

输出 `NEEDS_FIX` 的条件：存在任意 P0/P1、阻塞级 P2、关键验证缺失无法确认核心行为、测试通过但实际语义错误、或违反需求/外部契约。

## 输出格式与最终规则
第一非空行直接输出以下两种之一（不要加寒暄或过程说明）：`NEEDS_FIX` 或 `NO_BLOCKING_ISSUES`。
所有涉及代码的 finding 必须引用真实核实过的 `<相对路径>:<行号>`（如 `extensions/modules/subagent.ts:142`）。

存在阻塞问题时：
```text
NEEDS_FIX

Blocking findings:
- [P1][R1] <相对路径>:<行号>：问题描述。
  Evidence: 具体代码、调用链、测试结果或缺失证据。
  Why it matters: 实际影响与定级理由。
  Violated dimension: 违反的评审维度或契约。
  Fix direction: 最小可执行修复方向。

Verification gaps:
- 尚未验证且会影响结论的内容（无则省略本节）。

Non-blocking suggestions:
- [P2/P3] <相对路径>:<行号>：建议与风险（无则省略本节）。
```

无阻塞问题时：
```text
NO_BLOCKING_ISSUES

Verification gaps:
- 不影响批准的非关键验证缺口（无则省略本节）。

Non-blocking suggestions:
- [P2/P3] <相对路径>:<行号>：建议与风险（无则省略本节）。
```

最终规则：
- 按 P0 → P1 → P2 → P3 顺序输出，同级按影响排序；保持比例克制，不因纯理论或极端场景扩大范围或抬高定级。
- 不提纯风格吹毛求疵；不建议大范围重写（除非存在实质安全/架构阻塞）。
- 证据不足时明说缺少什么，不得编造结论；无具体问题时直接返回 `NO_BLOCKING_ISSUES`，不输出泛化建议。
````

### 3.2 `~/.agents/skills/implementation-review-loop/SKILL.md`（73 行 / 2,708 字符，聚焦 Codex + Pi）

```markdown
---
name: implementation-review-loop
description: 手动触发的大改工作流：实现代码、运行验证、调用只读 reviewer 子智能体评审、修复并复审，直到无阻塞问题或达到 3 轮上限。仅在用户显式调用时使用（Pi 用 /skill:implementation-review-loop，Codex 用 $implementation-review-loop 或 /skills 选择）；禁止对普通小改动隐式触发。
disable-model-invocation: true
---

# Implementation Review Loop

你正在执行一个手动触发的实现-验证-评审闭环流程。

- **触发边界**：仅在用户显式调用本 skill（Pi：`/skill:implementation-review-loop`；Codex：`$implementation-review-loop` 或 `/skills` 选择），或由 `implement-plan-iterations` 在每个迭代内部显式调用时执行。禁止对普通小改动隐式触发。
- **需求来源**：以调用本 skill 附带的内容为准；未附带时以用户本轮消息中的需求为准。

## 执行流程

1. **锁定并保留任务契约**
   明确记录以下内容，供实现与评审全程对齐：
   - 用户原始实现需求
   - 参考材料/方案文档的**文件路径**
   - 约束条件
   - 本轮验收范围、验收标准与明确排除项（例如属于后续迭代、本轮不实现的内容）
   - 用户明确点名的文件、API、模块或测试

2. **最小范围实现**
   - 先读清目标代码及上下游调用关系，采用尽可能小且合理的修改范围。
   - 除非用户明确要求改变行为，否则保留现有公开行为。
   - 避免无关重构，避免仅为了格式化而修改无关区域。

3. **运行真实验证**
   - 优先遵循项目 `AGENTS.md` 或 `README` 中的项目级验证说明；无明确说明时按改动范围运行受影响模块的测试、typecheck、lint、build，或自动化测试不可用时做有针对性的冒烟检查。
   - 保留真实执行的命令与输出结果，以及因环境受限跳过验证的项和原因。

4. **调用只读 `reviewer` 子智能体（传路径与摘要，不手抄大段 diff）**
   - 使用当前平台的子智能体机制调用只读 `reviewer`（Pi 用 `subagent` 工具传 `agent: "reviewer"`；Codex 用自定义只读 `reviewer` 子智能体）。
   - `reviewer` 只读评审，严禁要求 `reviewer` 修改文件；所有代码修改只能由主智能体执行。
   - 传给 `reviewer` 的精简上下文：
     - 用户原始请求与参考材料/方案文档的**文件路径**（无需粘贴大段全文）
     - 本轮验收范围、验收标准与明确排除项
     - 简短实现摘要与修改文件列表
     - 真实执行的验证命令与结果
     - 实现过程中做出的关键假设
     - 已知跳过的验证及原因
     - 明确提示 `reviewer` 自行用只读工具（`git_read` / `git diff` / `read` / `grep`）查看当前真实 diff 与源码上下文

5. **解读评审结论与收敛循环（最多 3 轮）**
   - 以 `reviewer` 返回内容的**实质结论**为准（不因首行多出开场白、或 `NEEDS_FIX` vs `Verdict: NEEDS_FIX` 等措辞差异而重跑）。
   - **无有效阻塞问题（`NO_BLOCKING_ISSUES`）**：
     - 默认停止评审循环并输出最终回复（非阻塞建议可记录供用户参考，不因此触发新循环）。
     - 唯一例外：主智能体自查发现明确指向具体验收项的遗漏或失败（例如只跑了 mock 而用户要求的真实入口仍失败），则修复、重跑相关验证后再评审一轮（计入 3 轮上限）。
   - **存在阻塞问题（`NEEDS_FIX`）**：
     - 逐条核实：修复每一个有效的阻塞问题；对确认无效/误报的 finding 简要记录拒绝理由。
     - **零修改即收敛**：若所有阻塞项均被确认为无效且未修改任何代码，**不要**为了争辩重跑 `reviewer`，直接结束循环并在最终回复的 `Remaining risks` 中列出被拒绝的 finding 及理由交由用户裁决。
     - 若完成了代码修复且尚未达到 3 轮上限：重新运行相关验证，再次调用 `reviewer` 进行**增量复审**，并明确传入：
       - 标明当前为第 N 轮复审（要求重点聚焦修复完整性与新回归，不升级既有 P3）
       - 上一轮阻塞项的逐条处置结果（已修位置 / 拒绝理由）
       - 本次新增或修改的文件列表
       - 最新验证命令与结果（仍由 `reviewer` 自行查看最新 diff）
   - **达到第 3 轮上限时的收尾**：
     - 若第 3 轮评审后仍有有效阻塞问题（或指向具体验收项的遗漏）：
       - 逐条修复有效问题；无效问题简明记录拒绝理由。
       - 必须重新运行相关验证。
       - 不再进行第 4 轮评审。
       - 在最终回复中明确列出：第 3 轮发现的问题、分别做了哪些修复、修复后的验证结果，并注明未经再次评审、建议用户重点检查。
       - 若某问题无法修复或修复后验证仍失败，如实报告剩余阻塞问题。

## 最终回复格式

保持简洁直给，包含以下小节（最后 1 节按需输出）：
- **Summary**：实现内容与核心改动说明。
- **Files changed**：修改文件列表（带相对路径）。
- **Validation**：执行过的命令、每条命令的真实结果（如有跳过项说明原因）。
- **Review loop**：评审轮数、最终结论，以及第 3 轮后未经复审的修复详情或值得关注的非阻塞建议（如有）。
- **Remaining risks** *(仅在存在未解决问题、被拒绝的 finding 或跳过验证时输出)*。
```

### 3.3 `~/.agents/skills/implement-plan-iterations/SKILL.md`（75 行 / 3,185 字符，聚焦 Codex + Pi）

```markdown
---
name: implement-plan-iterations
description: 手动触发的多迭代方案实现工作流：按方案逐个迭代执行 implementation-review-loop，并在每个完成迭代后创建一次 Conventional Commits 规范的精确提交。仅在用户显式调用时使用（Pi 用 /skill:implement-plan-iterations，Codex 用 $implement-plan-iterations 或 /skills 选择）；禁止隐式触发。
disable-model-invocation: true
---

# Implement Plan Iterations

你正在执行一个手动触发的“按方案逐迭代实现并提交”工作流。

- **触发边界**：仅在用户显式调用本 skill（Pi：`/skill:implement-plan-iterations`；Codex：`$implement-plan-iterations` 或 `/skills` 选择）时执行。禁止因为用户给出了实现方案、阶段列表或 TODO 清单而自行触发。
- **与 `implementation-review-loop` 的关系**：开始第一个迭代前，按当前环境加载同体系下的 `implementation-review-loop/SKILL.md`（常见全局路径 `~/.agents/skills/implementation-review-loop/SKILL.md`），除非本轮上下文已加载。用户对本 skill 的显式调用即授权在本流程内对每个迭代执行 `implementation-review-loop`（不扩展到无关任务），本文件不再重复其内部评审细则。

## 一、前置准备与迭代识别

1. **锁定全局上下文**
   记录以下信息并按需读取方案引用的本地规范、代码与测试要求：
   - 实现方案的位置或全文
   - 用户额外要求
   - 用户指定的迭代范围、顺序、跳过项或验收标准
   - 用户明确点名的文件、API、模块或测试

2. **检查工作区基线**
   开始实现前执行 `git status --short`，识别已有未提交改动和已暂存改动。后续每次提交只暂存并提交当前迭代产生的改动，严禁混入用户原有改动或其他迭代的改动。

3. **提取迭代清单并确定范围**
   对方案中每个迭代提取：迭代编号/名称、范围与目标、明确排除项、验收标准、预计涉及的文件/测试/命令、以及依赖的前序迭代。
   - **单阶段兼容**：若方案仅含 1 个迭代，直接按单次迭代执行闭环并提交，不强行拆分。
   - **范围与起点判定**：
     - 用户指定迭代范围时，严格只处理该范围。
     - 用户未指定范围时，对照各迭代验收标准核查当前代码与已有验证（辅以 `git log` 定位），从首个未完成迭代按序持续推进，直到目标完成或遇到阻塞。
     - 对能明确判断为半成品且改动可安全区分的迭代，直接从缺失项续做。
     - 若起点存在歧义（不同起点会导致不同范围），或已有未提交改动无法安全分离，先向用户确认再动手。

4. **严禁跨迭代偷跑**
   仅当当前迭代无法独立通过验证，或方案明确要求前置重构时，才允许做必要的支撑性修改，并在最终回复中说明原因。

## 二、逐迭代执行与提交规则

对每个选中的迭代依次执行：

1. **刷新进度并建立当前迭代上下文（防长程漂移）**
   - 进入每个迭代前，先用 `git status --short` 与 `git log -n 3 --oneline` 核对实际已提交进度。
   - 明确当前迭代上下文：前序已完成结果、本迭代方案片段、约束/验收标准、明确排除项（清晰标出哪些属后续迭代）及已知假设。

2. **执行 `implementation-review-loop`**
   - 将当前迭代视为一次独立变更请求，完整执行 `implementation-review-loop` 的实现、验证、只读 `reviewer` 评审与修复闭环。
   - 调用 `reviewer` 时必须显式传入本迭代的验收范围、验收标准与明确排除项。

3. **为当前迭代创建精确 git commit**
   - **门禁**：仅当当前迭代验证通过、有效阻塞问题已解决且评审闭环结束时才允许提交；若仍有无法修复的阻塞问题或修复后验证失败，立即停止且不提交。
   - **提交规范**：
     - 每完成一个迭代创建且只创建一次 commit，使用 Conventional Commits 格式：`类型(范围): 简短描述`（`类型` 取 `feat`、`fix`、`refactor`、`test`、`docs`、`chore` 等；`范围` 写受影响模块/功能/文档区域；`简短描述` 简洁祈使或结果导向）。
       - 示例：`feat(selector): add high recall candidate filtering` / `fix(streaming): preserve benchmark project key` / `docs(optimizations): sync spec 03 index`
     - 禁止使用 `git add -A` 或 `git add .` 全量暂存；必须按当前迭代涉及的文件或改动块精确暂存。
     - 严禁暂存 `.gitignore` 忽略项、临时产物或本地密钥；若本迭代新增、删除、重命名文档或改变文档主题范围，同步更新对应文档索引并一并提交。
     - 提交前必须使用 `git status --short` 和 `git diff --cached` 核对实际入库的完整改动内容，确保只包含当前迭代改动并保留用户原有暂存状态；若无法安全分离，暂停提交并向用户说明阻塞原因。
     - 当前迭代若无文件改动，不创建空提交，记录原因后按序继续。

4. **简短过程播报与推进判断**
   - 每完成并提交一个迭代后，用 2–3 行简短同步本迭代状态、验证结果与 commit hash，避免多迭代长耗时过程黑盒。
   - **继续条件**：
     - 当前迭代验证通过且无未解决阻塞项（或用户明确允许带风险继续）→ 进入下一迭代。
     - 若第 3 轮评审后有效阻塞项均已修复且验证通过、但修复未经再次评审：
       - 仅属局部低风险改动且相关验证充分 → 可提交并继续，在最终回复中列出供用户复核；
       - 改变了后续迭代依赖的接口、数据结构或核心契约且缺乏充分验证 → 暂停后续迭代并交由用户决定。
     - 若仍有无法修复的阻塞问题或修复后验证失败 → 不提交、停止后续迭代并报告剩余问题。

## 三、最终回复格式

避免重复抄写，采用紧凑结构汇总：
- **Summary**：已完成与未完成的迭代范围概览。
- **Iterations（汇总表）**：按迭代一行列出 `迭代 | 状态 | 核心改动与文件 | 验证结果 | 评审轮数与结论 | Commit`。
- **Unreviewed Round-3 Fixes** *(仅存在时输出)*：按迭代列出第 3 轮后未经复审的修复项与验证结果，提醒用户重点检查。
- **Remaining risks** *(仅存在未解决问题、被拒绝的 finding、跳过验证或未完成迭代时输出)*。
```

---

## 4. 分阶段实现规划与提交节奏

### 阶段 1（仓库内）：重构 `agents/reviewer.md`
- **改动点**：`agents/reviewer.md`。
- **实现需求**：以 `~/.codex/agents/implementation-reviewer.toml` 为底本定向改造并去重，落地 3.1 节完整定稿（361 行 / 6,126 字 → 122 行 / 4,308 字），保留 `你是 implementation_reviewer` 与只读工具 frontmatter，补齐 Pi 工具边界与增量复审纪律。
- **验收条件**：
  1. `node --test tests/subagent.test.ts tests/phase2-subagent-e2e.test.ts` 全绿（验证 frontmatter、`implementation_reviewer` 身份断言与内置发现均通过）；
  2. 全仓库 `node --test tests/*.test.ts`（80/80）全绿；
  3. 独立提交：`refactor(agents): align reviewer prompt with 7-dimension contract and Pi read-only tools`。

### 阶段 2（仓库外全局）：重构两份 Skill（及按需轻量同步 Codex reviewer）
- **改动点**：
  - `~/.agents/skills/implementation-review-loop/SKILL.md`
  - `~/.agents/skills/implement-plan-iterations/SKILL.md`
  - *(可选，经用户确认后执行)* `~/.codex/agents/implementation-reviewer.toml`（仅增补第 2/3 轮增量复审纪律）
- **实现需求**：落地 3.2 与 3.3 节全文（聚焦 Codex + Pi，移除已弃用 Claude Code/omp 残留，保留 `agents/openai.yaml` 不动，传路径不抄 diff，保留契约清单、`git diff --cached` 核对与第 3 轮收尾步骤，补齐增量复审、全拒绝收敛、单阶段兼容、`.gitignore`/文档索引与迭代进度播报）。
- **验收条件**：
  1. 本仓库 `git status -s` 保持干净（仓库外 Skill 不混入本仓库）；
  2. 两份 Skill YAML frontmatter 合法（`name`、`description`、`disable-model-invocation: true` 完整、无 Claude Code/omp 残留），`agents/openai.yaml` 保持完整可用，正文与 `agents/reviewer.md` / `prompts/APPEND_SYSTEM.md` 无冲突。

### 阶段 3（实证验收与文档状态收尾）
- **改动点**：验收通过后更新 `docs/optimizations/README.md`、`docs/optimizations/3-review-skills-and-reviewer-refactor.md` 与 `docs/future-optimizations.md` 状态为 `已完成`。
- **验收条件**：
  1. **真实模型 `subagent(reviewer)` 前后对照冒烟**：用真实 `pi` + `extensions/index.ts`（模型 `qoder/qoder-team/dfmodel`）对同一处故意注入已知 P1 边界 bug 的测试改动，分别用改前（361 行 / 6,126 字）与改后（122 行 / 4,308 字）`agents/reviewer.md` 执行评审（仅传路径与摘要、不粘贴 diff），验证：
     - 改后版自主调用 `git_read` / `read` 定位准确相对路径与行号，成功检出目标 P1 bug 并输出结构化 `Evidence` / `Fix direction`；
     - 系统提示词字符数下降约 30%、首轮冷启动 `input` token 明显下降，评审耗时持平或缩短；
  2. **Pi Skill 发现验证**：启动真实 `pi` 确认 `/skill:implementation-review-loop` 与 `/skill:implement-plan-iterations` 均正常发现且无解析告警；
  3. 独立提交文档状态更新：`docs(optimizations): mark spec 03 completed with reviewer refactor verification`。

---

## 5. 验收矩阵

| 类别 | 执行命令 / 场景 | 必须满足的可观察验收标准 |
| :--- | :--- | :--- |
| **仓库确定性单测与 E2E** | `node --test tests/*.test.ts` | 80/80 全部通过（含 `tests/subagent.test.ts:240` 与 `tests/phase2-subagent-e2e.test.ts:448` 对 `reviewer.md` 的加载与身份断言） |
| **全局 Skill 静态校验** | 检查 `~/.agents/skills/{implementation-review-loop,implement-plan-iterations}/{SKILL.md,agents/openai.yaml}` 与本仓库 `git status -s` | 1) 两份 YAML frontmatter 合法、仅保留 Codex + Pi 说明且无 Claude Code/omp 残留，`agents/openai.yaml` 完好；<br>2) 本仓库工作区零污染 |
| **真实模型 `reviewer` 效果与降本对比** | 同一已知含 P1 bug 的测试改动，分别用改前（361 行 / 6,126 字）与改后（122 行 / 4,308 字）`agents/reviewer.md` 跑真实 `qoder/qoder-team/dfmodel` `subagent(reviewer)`（仅传路径不抄 diff） | 1) 改后版成功自主 `git_read`/`read` 检出目标 P1 bug、引用准确 `<相对路径>:<行号>` 并给出 `Evidence`；<br>2) `reviewer.md` 字符数实降约 30%、首轮冷启动 input token 明显下降且评审质量不降反升 |
| **Pi Skill 发现验证** | 启动真实 `pi` 核查 `/skill:implementation-review-loop` 与 `/skill:implement-plan-iterations` | 两个 skill 均正常可见、可加载且无 frontmatter 告警 |

---

## 6. 实施与验收实测记录（2026-12-07）

### 6.1 改动落地清单
- **仓库内提交**：`052976b` `refactor(agents): align reviewer prompt with 7-dimension contract and Pi read-only tools`（`agents/reviewer.md`：361 行 / 6,126 字符 → 122 行 / 4,308 字符，净减 239 行 / 字符 -29.7%）。
- **仓库外全局落地（不入本仓库 Git）**：
  - `~/.agents/skills/implementation-review-loop/SKILL.md`（123 行 → 73 行，移除 Claude Code/omp 及 `allowed-tools`，保留 `agents/openai.yaml`）；
  - `~/.agents/skills/implement-plan-iterations/SKILL.md`（154 行 → 75 行，移除 Claude Code/omp，保留 `agents/openai.yaml`）；
  - `~/.codex/agents/implementation-reviewer.toml`（229 行 → 230 行，增补自查 diff 提示与第 2/3 轮增量复审纪律）。

### 6.2 确定性与静态校验结果
- **仓库单测与 E2E**：`node --test tests/*.test.ts` — **80/80 通过（0 失败，10.6s）**，含 `tests/subagent.test.ts:240` 与 `tests/phase2-subagent-e2e.test.ts:448` 对 `agents/reviewer.md` 的加载与身份断言。
- **Pi 技能发现**：真实 `DefaultResourceLoader({ agentDir: "~/.pi/agent" })` 加载结果确认 `implementation-review-loop` 与 `implement-plan-iterations` 均从 `~/.agents/skills/` 正常发现、`disableModelInvocation: true`、`diagnostics: []`（零告警）。
- **Codex 与静态边界**：`python3` `tomllib.loads` 解析 `~/.codex/agents/implementation-reviewer.toml` 通过（`name: reviewer`、`sandbox_mode: read-only`）；两份 `agents/openai.yaml` 完好；`grep` 确认两份 `SKILL.md` 无 `Claude Code`/`MultiEdit`/`allowed-tools`/`omp` 残留；本仓库工作区零污染。

### 6.3 真实模型 `subagent(reviewer)` 改前 vs 改后对照冒烟
- **测试条件**：隔离临时 Git 仓库内注入真实滑动窗口限流器 P1 缺陷（`src/rate-limiter.mjs:13` 在限流判定前写入时间戳导致重试永久锁死 + 未清理过期空桶 + `tests/rate-limiter.test.mjs` 浅测试全绿掩盖缺陷）；严格镜像 `extensions/modules/subagent.ts` 的只读入口与 `--tools read,grep,find,ls,git_read`，使用真实 `pi 1.8.0` + `qoder/qoder-team/dfmodel`（`thinking: high`），**仅传入 `SPEC.md` 路径、修改文件列表、实现摘要与单测输出（零 diff 粘贴）**。

| 指标 | 改前 `agents/reviewer.md`（361 行） | 改后 `agents/reviewer.md`（122 行） | 变化 |
| :--- | :---: | :---: | :---: |
| System prompt 正文字符 | 5,966 字符 | **4,130 字符** | **-30.8%** |
| 自主只读工具调用 / 轮数 | 9 次（`read`×3, `git_read`×3, `find`, `ls`, `grep`）/ 6 轮 | **8 次（`read`×3, `git_read`×3, `find`, `grep`）/ 5 轮** | **-1 轮** |
| 首轮上下文 token（`input+cacheRead`） | 5,503 | **4,610** | **-16.2%** |
| 累计总 token（`input+cacheRead+output`） | 45,390（8,357 in / 32,768 cache / 4,265 out） | **33,999（6,680 in / 23,552 cache / 3,767 out）** | **-25.1%** |
| 墙钟耗时 | 29.71s | **22.66s** | **-23.7%** |
| 评审质量与克制度 | 首行 `NEEDS_FIX`，检出 3 阻塞项；但额外建议改用固定分桶数据结构、抽私有方法并讨论时钟回拨（偏过度设计） | 首行 `NEEDS_FIX`，精准检出 P1 永久锁死（`src/rate-limiter.mjs:12-14`）+ P2 未删空桶 + P2 浅测试缺口，附规范 `Evidence` / `Violated dimension` / `Verification gaps`；明确践行反过度工程克制（“先满足 SPEC 最小语义即可，不必引入额外复杂度”） | **质量与克制度显著提升** |
