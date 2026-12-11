# 优化实现文档 02：`reviewer` 去硬校验与提示词弹性精简

> **上游文档**：[docs/design.md](../design.md)、[docs/future-optimizations.md](../future-optimizations.md)（1.4 节 25 题实证基线）
>
> **状态**：已完成（阶段 1 `6affdf8`、阶段 2 `36bf729`、阶段 3 远端 7 题定向复测均已达标；`agents/reviewer.md` 与 `implementation-review-loop` skill 按既定范围留待后续单独重构）。

---

## 1. 背景、实测依据与外部设计参考

### 1.1 FrontierHarness v1.1 25 题实测暴露的两项真实短板

在 `qoder/qoder-team/dfmodel`（`effort=high`）25 题三组共 75 trials 盲测中，`qoder-pi-ext` 与裸 `qoder-pi` 在 24 题纯净集上均取得 `19/24 (79.2%)`，但轨迹深挖直接暴露了两个零猜测、可立即收敛的短板：

1. **`subagent(reviewer)` 首行硬校验误杀有效评审**：
   - `batched-eval-parity`（TB4 难题，三组中**仅 `qoder-pi-ext` 通过**）的关键胜因就是主代理调用了 `subagent(reviewer)`；
   - 但首次 `reviewer` 完整审完整个包后，因输出开头先写了自然语言总结（`"I reviewed the package end-to-end..."`）而非严格首行 `NEEDS_FIX`，被 `extensions/modules/subagent.ts:461-469` 与 `extensions/lib/jsonl-parser.ts:193-199` 的 `validateReviewerVerdict` 判为失败（`isError: true`），整份评审被截断至 800 字符丢弃，迫使主代理重跑第 2 次 `reviewer`，额外耗时数分钟并压线撞上 `1800s` 超时；
   - **本质诊断**：消费 `reviewer` 文本的是主智能体（LLM），而非确定性协议解析器。`subagent` 已有完备的进程与流级失败校验（`exitCode`、`parseErrors`、`settled/aborted`、`stopReason === "stop"`、非空文本），在 TS 扩展层对自然语言输出做首行字符串强校验属于过度防御。
2. **`qoder-pi-ext` 相对裸 `qoder-pi` 存在约 ~28% 耗时溢价（`366.2s` vs `285.3s`）与 ~10% 费用溢价（`$1.518` vs `$1.396`）**：
   - 主要来源之一是长程难题中的局部死胡同反复试错（如 `ontology-kg-querying` 跑至 100 步 / `1172s` / `$0.41`，占全场费用 27%，以及 `mailman` 耗时 `973s` vs 裸 `pi` `257s`）；
   - 另一来源是 `prompts/APPEND_SYSTEM.md:7-10` 要求每次完成实现都按固定三段式展开汇报，简单改动也会拉长输出与思考耗时。

### 1.2 参考 Codex CLI 与 ZCode 的提示词设计

对照公开源码与评测表现（FrontierHarness v1.1 中 Codex CLI `61.1% / 43m48s`、ZCode `61.9% / 57m08s`）：

- **Codex CLI（`openai/codex` `gpt_5_codex_prompt.md` — *Presenting your work and final message*）**：
  1. **默认极简、按体量弹性决定结构**：原文明确要求 *“Default: be very concise; friendly coding teammate tone”*、*“Formatting should make results easy to scan, but not feel mechanical. Use judgment to decide how much structure adds value”*、*“Skip heavy formatting for simple confirmations; for substantial work, summarize clearly”*；
  2. **直给结果、不倾倒大段内容**：只引用文件路径并先给改动结论，再给位置与原因，不机械展开三段长文；
- **ZCode（Plan → Code → Verify → Iterate 闭环）与 Codex 工程实践总结**：
  1. **保留 ZCode 式的验证闭环底线**：改前摸清现状 + 最小增量修改 + 改后以真实命令输出核验（绝不凭代码生成假设通过），失败时回到原始输出定位根因，禁止删除测试或弱化断言绕过；
  2. **吸收 Codex 实践中的反“连续同路试错陷阱”原则**：当同一思路下连续 2–3 次修补与验证仍失败时，继续微调大概率陷入空转，应停下来重核需求边界与完整报错或切换方案。

**融合策略**：保留 ZCode 式的硬核工程底线（改前读清、改后必验、修根因不绕过），吸收 Codex CLI 式的弹性简洁汇报（废除机械固定三段式模板）与轻量反空转原则（连续 2–3 次同思路验证失败即停手重核需求/边界或换方案），不引入任何新工具或复杂代码级熔断状态机。

### 1.3 目标与明确的非目标

- **目标**：
  1. 从 `subagent` 工具中彻底移除 `validateReviewerVerdict` 文本格式硬校验，保留全部进程/JSONL 协议级校验，使正常结束的非空 `reviewer` 评审完整透传给主智能体；
  2. 按 Codex CLI / ZCode 思路精简 `prompts/APPEND_SYSTEM.md` 的汇报约束并加入轻量反空转原则，缩短静态前缀、压低冗余输出与长程空转耗时。
- **非目标**：
  - **不改动 `agents/reviewer.md`**（保留原文，留待后续重构 `implementation-review-loop` skill 时统一优化）；
  - **不改动 `~/.agents/skills/implementation-review-loop/SKILL.md`**；
  - **不做代码级空转熔断状态机**（仅在阶段 2 复测后若仍频繁出现 80–100 步空转再评估）；
  - **不做 `async-bash` Head+Tail 截断或 `edit` 原语改造**（已由 25 题实测数据降级/关闭）。

---

## 2. 文件改动清单与规模预估

| 阶段 | 文件 | 操作 | 预估改动量 | 职责 |
| :---: | :--- | :---: | :---: | :--- |
| **阶段 1** | `extensions/modules/subagent.ts` | 修改 | -10 行 | 删除 `validateReviewerVerdict` 导入及 `def.name === "reviewer"` 首行硬校验报错分支 |
| **阶段 1** | `extensions/lib/jsonl-parser.ts` | 修改 | -8 行 | 删除已无调用方的 `validateReviewerVerdict`（保持零死代码） |
| **阶段 1** | `tests/subagent.test.ts` | 修改 | ±30 行 | 移除 `validateReviewerVerdict` 单测；为 `scenarios` 增加 `expectText?: string` 并移除第 551 行硬编码；将“reviewer 缺首行 verdict 报错”改为断言“带前导自然语言的 reviewer 输出正常完整返回（`isError: false`）”，保留空文本/`stopReason=length`/未 `agent_settled` 的严格失败断言 |
| **阶段 1** | `docs/design.md` | 修改 | ±1 行 | 同步移除第 262 行现行架构描述中的“`reviewer` 首行合法 verdict”（历史阶段文档 `docs/phases/phase-2.md` 保持不动） |
| **阶段 2** | `prompts/APPEND_SYSTEM.md` | 修改 | ±5 行（11 行 → 8 行） | 取消固定三段式汇报模板，改为 Codex 式按体量弹性简洁汇报；在验证失败条款中补充同思路连续 2–3 次失败即重核边界或换方案的反空转约束 |

**规模合计**：核心 TS 净减 **~18 行**、测试调整 **~30 行**、架构文档 **1 行**、提示词净减 **~3 行**；零新增文件、零新增依赖、零工具 Schema 变更、静态前缀更短。

> **既有测试兼容性核实**：
> - `tests/phase2-subagent-e2e.test.ts` 仅验证 `reviewer` 正常返回评审内容与 `git_read`/`grep` 只读边界，不依赖 `validateReviewerVerdict` 报错；
> - `tests/phase1-pi-e2e.test.ts:649` 动态读取 `prompts/APPEND_SYSTEM.md` 原文，修改提示词后自动对齐。

---

## 3. 详细改动说明

### 3.1 阶段 1：移除 `reviewer` 首行 verdict 代码硬校验

1. **`extensions/lib/jsonl-parser.ts:193-199`**：
   - 删除 `export function validateReviewerVerdict(text: string): boolean`。
   - 保留 `JsonlLineSplitter`、`createSubagentStreamCollector` 及其余所有导出不变。
2. **`extensions/modules/subagent.ts:18, 461-469`**：
   - 从 `../lib/jsonl-parser.ts` 的导入列表中移除 `validateReviewerVerdict`；
   - 删除以下代码块：
     ```ts
     if (
       def.name === "reviewer" &&
       parsed.finalText.trim().length > 0 &&
       !validateReviewerVerdict(parsed.finalText)
     ) {
       failures.push(
         "reviewer output first non-empty line must strictly be 'NEEDS_FIX' or 'NO_BLOCKING_ISSUES'",
       );
     }
     ```
   - **保留的严格成功契约不变**（`extensions/modules/subagent.ts:445-460`）：
     1. `exitCode === 0 && exitSignal === null`；
     2. `parsed.parseErrors === 0`；
     3. `parsed.settled === true && parsed.aborted === false`；
     4. `parsed.stopReason === "stop"`；
     5. `parsed.finalText.trim().length > 0`。
3. **`tests/subagent.test.ts`**：
   - 移除顶部 `validateReviewerVerdict` 导入与第 390–396 行对应的 `it("validates reviewer verdict strictly on the first non-empty line", ...)` 用例；
   - 更新第 322 行 describe 标题为 `"jsonl-parser LF splitting and stream collection"`；
   - 更新第 459 行用例名（移除 `and missing reviewer verdict`）、第 475 行 `scenarios` 类型与第 516–553 行循环断言：
     - 保留 `stopReason=length`、空最终文本、缺失 `agent_settled` 的失败断言；
     - 在 `scenarios` 元素类型中新增 `expectText?: string` 字段，并将第 551 行硬编码的 `assert.equal(result.content[0]!.text, "Found entry at index.ts:1")` 改为 `assert.equal(result.content[0]!.text, sc.expectText)`；
     - 将 `"reviewer missing first-line verdict"` 改为正向用例（例如 `"reviewer with natural-language preamble succeeds and returns full text"`）：构造首行为 `"I reviewed the package end-to-end...\n\nNEEDS_FIX\n- [P1] ..."` 的 `reviewer` 输出，设 `expectError: null` 且 `expectText` 为完整原文，断言 `result.isError !== true` 且返回的 `content[0].text` 完整保留全文、不被截断丢弃；原有 `explorer` 正向用例补充 `expectText: "Found entry at index.ts:1"`。
4. **`docs/design.md:262`**：
   - 删除第 262 行严控契约列表末尾的 `、`reviewer` 首行合法 verdict`，使其与代码实现保持一致（`docs/phases/phase-2.md` 属历史实施记录，不修改）。

### 3.2 阶段 2：按 Codex / ZCode 思路精简 `prompts/APPEND_SYSTEM.md`

将 `prompts/APPEND_SYSTEM.md` 全文由当前 11 行：

```markdown
## 工程执行纪律

- 改前先读清目标文件与上下游调用、类型定义，不凭记忆猜接口。
- 修改代码后必须运行与改动相关的编译、类型检查或测试，以真实命令输出核对结果后再回复；未执行验证禁止声称已完成。
- 验证失败时必须定位并修复根因，禁止删除测试、弱化断言或添加无意义兜底绕过错误。
- 默认保持最小改动范围，不做与任务无关的重构或格式化。
- 完成实现或讲解代码时，按以下结构汇报：
  1. 改动概览与修改文件列表；
  2. 核心数据流/关键改动逻辑说明；
  3. 验证命令与真实结果（如有未覆盖项或跳过原因明确说明）。
- `read` 工具输出每行已带 `<行号>: ` 前缀：讲解代码时直接引用对应的文件路径与行号；调用 `edit` 时 `oldText`/`newText` 必须为原始源码，严禁包含行号前缀。
```

替换为以下 8 行版本：

```markdown
## 工程执行纪律

- 改前先读清目标文件与上下游调用、类型定义，不凭记忆猜接口。
- 修改代码后必须运行与改动相关的编译、类型检查或测试，以真实命令输出核对结果后再回复；未执行验证禁止声称已完成。
- 验证失败时定位并修复根因，禁止删除测试、弱化断言或添加无意义兜底；若同一思路连续 2–3 次验证仍失败，停止局部微调，先重核需求边界与完整报错再换方案。
- 默认保持最小改动范围，不做与任务无关的重构或格式化。
- 回复默认简洁直给，按任务体量决定篇幅：简单确认或小改动无需套用重模板；较大改动简明说明修改文件、关键逻辑与真实验证结果（如有未覆盖项或跳过原因如实写明）。
- `read` 工具输出每行已带 `<行号>: ` 前缀：讲解代码时直接引用对应的文件路径与行号；调用 `edit` 时 `oldText`/`newText` 必须为原始源码，严禁包含行号前缀。
```

---

## 4. 分阶段实现规划与提交节奏

### 阶段 1：`subagent(reviewer)` 去硬校验
- **改动点**：`extensions/lib/jsonl-parser.ts`、`extensions/modules/subagent.ts`、`tests/subagent.test.ts`、`docs/design.md`。
- **实现需求**：正常收敛且非空的 `reviewer` 输出完整返回给主智能体，不再因首行开场白或格式差异整份判错重跑，且现行架构文档与代码保持一致。
- **验收条件**：
  1. `node --test tests/subagent.test.ts tests/phase2-subagent-e2e.test.ts` 全绿；
  2. 全仓库 `node --test tests/*.test.ts` 全绿；
  3. Conventional Commit 独立提交：`fix(subagent): remove strict first-line verdict rejection for reviewer output`。

### 阶段 2：`prompts/APPEND_SYSTEM.md` 弹性汇报与反空转收口
- **改动点**：`prompts/APPEND_SYSTEM.md`。
- **实现需求**：在保持改后主动验证率不退化的前提下，去除小改动的机械三段式汇报开销，并抑制长程单点试错空转。
- **验收条件**：
  1. `node --test tests/phase1-pi-e2e.test.ts` 全绿（静态前缀与包注入去重/共存断言通过）；
  2. 本地真实模型回归 `node evals/run.ts --model qoder/qoder-team/dfmodel --extension ./extensions/index.ts --case edit-stress,noisy-logs,proactive-verify,spec-impl` 全部 PASS，`proactiveVerified === true`、`editErrors === 0`，且记录 `spec-impl` 的耗时与 `output` token 与改前对照确认未膨胀（预期持平或下降）；
  3. Conventional Commit 独立提交：`docs(prompt): make reporting concise by scope and add anti-loop guidance`。

### 阶段 3：远端 `njudilabTest` 定向复测与文档状态收尾
- **改动点**：同步最新扩展包至远端 `/home/kurfuerst/pi-harbor-eval/repo/`（不改动仓库跟踪文件）；复测确认达标后更新 `docs/optimizations/README.md` 与本文档状态为 `已完成`。
- **远端复测执行步骤（防 8G 无 Swap OOM 与 32G 盘满）**：
  1. 打包本仓库运行文件（`package.json`、`extensions/`、`prompts/APPEND_SYSTEM.md`、`agents/`）并同步解压到 `njudilabTest` 的 `/home/kurfuerst/pi-harbor-eval/repo/`；
  2. 将 7 道代表性分歧/高耗时题按内存安全拆为 2 批（复用 `/home/kurfuerst/pi-harbor-eval/datasets/fhe-subset-25/` 中的已收紧超时任务）：
     - **2G 批（3 题，`-n 2`）**：`schemelike-metacircular-eval`、`mailman`、`cancel-async-tasks`；
     - **4G 批（4 题，`-n 1`）**：`batched-eval-parity`、`ontology-kg-querying`、`mvcc-lsm-compaction`、`session-window-debug`；
  3. 两批分别运行 `harbor run -p <batch_dir> -a qoder_agents:QoderPiExtension -m qoder/qoder-team/dfmodel --base-url http://192.168.254.103:3425/v1 --api-key-name QODER_API_KEY --api-format openai_chat_completions --effort high --env-file /home/kurfuerst/pi-harbor-eval/.env -e docker -n <2|1> -y -q -o /home/kurfuerst/pi-harbor-eval/jobs/fhe25-opt02`；
  4. 每批结束后执行 `/home/kurfuerst/pi-harbor-eval/prune-harbor-images.sh` 按基线快照求差回收本批 Harbor 镜像（不碰 `njudilab` 原有容器与镜像）。
- **验收条件**（对照本次 25 题实测的精确 7 题基线）：
  - **7 题精确基线参考**：
    - 改前 `qoder-pi-ext`：**3/7 通过**，总耗时 `6929s`（**均耗时 `989.9s`**），总费用 **`$1.0964`**；
    - 同 7 题裸 `qoder-pi`：**3/7 通过**，总耗时 `4717s`（**均耗时 `673.9s`**），总费用 **`$0.9315`**。
  - **核验指标**：
    1. `batched-eval-parity` 上 `subagent(reviewer)` 零首行格式误杀报错；
    2. 7 题子集（`k=1` 摸底，如遇单题偶发抖动按需补跑该题确认）总通过数 ≥ 基线（3/7），且均值纯执行耗时与总费用较改前（`989.9s` / `$1.0964`）明显向裸 `pi`（`673.9s` / `$0.9315`）收敛；
    3. `editErrors / editCalls` 继续维持 `0%`，服务端缓存命中率无退化。

---

## 5. 验收矩阵

| 类别 | 执行命令 / 场景 | 必须满足的可观察验收标准 |
| :--- | :--- | :--- |
| **子代理单测与 E2E** | `node --test tests/subagent.test.ts tests/phase2-subagent-e2e.test.ts` | 1) `reviewer` 首行带自然语言开场白时返回 `isError !== true` 且 `content[0].text` 完整等于原文；<br>2) `stopReason=length`、空文本、缺 `agent_settled`、非零退出码、坏 JSONL 仍严格失败；<br>3) 只读工具白名单与 `read` 行号行为不变 |
| **全仓库测试回归** | `node --test tests/*.test.ts` | 全仓库全部单测与 E2E 100% 通过 |
| **本地真实模型冒烟** | `node evals/run.ts --model qoder/qoder-team/dfmodel --extension ./extensions/index.ts --case edit-stress,noisy-logs,proactive-verify,spec-impl` | 4/4 PASS、`proactiveVerified === true`、`editErrors === 0`，且 `spec-impl` 耗时与 `output` token 较改前持平或下降 |
| **远端 Harbor 7 题定向复测** | 按 4.3 拆为 2G 批（`-n 2`）与 4G 批（`-n 1`）在 `njudilabTest` 上跑 `QoderPiExtension`，批间执行 `prune-harbor-images.sh` | `reviewer` 零首行误杀报错；通过数 ≥ 3/7；均耗时与总费用较改前基线（`989.9s` / `$1.0964`）明显向裸 `pi`（`673.9s` / `$0.9315`）收敛 |

---

## 6. 实测验收记录（2026-12-07）

- **本地单测与 E2E**：`node --test tests/subagent.test.ts tests/phase2-subagent-e2e.test.ts`（16/16 PASS）、`node --test tests/*.test.ts`（80/80 PASS）、`node --test tests/phase1-pi-e2e.test.ts`（6/6 PASS）。
- **本地真实模型回归**（`qoder/qoder-team/dfmodel`）：`edit-stress` / `noisy-logs` / `proactive-verify` / `spec-impl` 4/4 PASS，`editErrors = 0`，`proactiveVerified = true`，`spec-impl` 由改前 11 轮 / 8,298 output 降至 9 轮 / 6,944 output（缓存命中 92%）。
- **远端 `njudilabTest` 7 题定向复测**（`QoderPiExtension`，`qoder/qoder-team/dfmodel`，`effort=high`，0 异常）：
  - **通过数**：**4/7（57.1%）**，较改前 `pi-ext`（3/7）与同 7 题裸 `pi`（3/7）均提升 +1 题（`cancel-async-tasks`、`mvcc-lsm-compaction`、`mailman`、`schemelike-metacircular-eval` 通过）；
  - **耗时与成本**：总纯执行耗时 **`5361.1s`（均 `765.9s`）**，较改前 `6929.0s`（均 `989.9s`）下降 **22.6%**；总费用 **`$0.9611`**（较改前 `$1.0964` 下降 **12.3%**，单通过成本 `$0.2403/pass` 显著低于改前 `$0.3655` 与裸 `pi` `$0.3105`）；
  - **典型减耗案例**：`ontology-kg-querying` 由 100 步 / `1172s` / `$0.4087` 降至 74 步 / `649.9s` / `$0.2599`（耗时 -45%）；`schemelike-metacircular-eval` 由 71 步 / `1872s` / `$0.1975` 降至 51 步 / `1406.0s` / `$0.1227`；`session-window-debug` 由 `809s` 降至 `482.9s`；
  - **编辑与缓存健康度**：`editErrors = 0/34 (0.00%)`，缓存命中率 **`98.2%`**；注：本次 `batched-eval-parity` 未触发 `subagent` 调用（`sub=0`），`reviewer` 前导开场白放行由 `tests/subagent.test.ts` 确定性单测直接验证。
