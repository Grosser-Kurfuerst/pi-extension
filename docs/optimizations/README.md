# 后续优化详细实现文档索引

按优化实施先后顺序编号，记录每次实证驱动的增量优化详细实现方案与验收矩阵：

- [01 · `read` 工具输出行号增强（已完成）](read-line-numbers.md) — 通过 `tool_result` 钩子为 `read` 文本输出添加 `<行号>: ` 前缀的完整实现方案、边界规范与验收矩阵
- [02 · `reviewer` 去硬校验与提示词弹性精简（已完成）](reviewer-verdict-and-prompt-conciseness.md) — 移除 `subagent(reviewer)` 首行 verdict 代码硬校验并参考 Codex/ZCode 精简 `APPEND_SYSTEM.md` 汇报与反空转约束的实施方案
- [03 · `reviewer.md` 重构与审查/迭代 Skill 优化（已完成）](review-skills-and-reviewer-refactor.md) — 以 Codex 7 维版为底本重构 `agents/reviewer.md` 并聚焦 Codex + Pi 优化 `implementation-review-loop` 与 `implement-plan-iterations` 的方案与实测验收记录
- [04 · 验证收尾止损与探索收敛约束（已完成）](verification-convergence-stop.md) — 通过精修 `prompts/APPEND_SYSTEM.md` 第 4–5 行补齐定向验证、验收通过即收尾与探索收敛刹车，压降均耗时与超时的方案与 24 trials 实测记录
- [05 · 长驻差异化能力真实模型 `rpc` 验车与定向加固（已完成）](long-lived-rpc-eval-and-hardening.md) — 在 `evals/` 新增薄 `rpc` 驱动与 4 个长驻专项用例（含后台运行期人工插话），先实测摸底再最小加固 `async-bash`/`/goal` 自动唤醒契约的方案与实测记录
- [06 · 跨模型量化评测闭环（`qwen4-max` 三组盲测 + `evals/` 补强，已完成）](cross-model-eval-and-evals-hardening.md) — 补强 `evals/` 多模型思考参数与双 runner 统一合账，并在 `qwen4-max (high)` 上完成本地 11 题 Gate 与远端 27 题（含全量 17/17 TB4）三组（`pi` / `pi-ext` / `opencode-v2`）盲测的方案与实测记录
- [07 · 高风险边界 `subagent(reviewer)` 自主复核引导与防滥调 A/B（方案已定稿，待阶段 1）](subagent-reviewer-boundary-guidance.md) — 保持 `APPEND_SYSTEM.md` 零改动，仅通过 `subagent.ts` 静态工具指引与 `agents/reviewer.md` 非 Git 底座补齐高风险单次自主复核与常规防滥调，并补齐 Harbor 幂等主+子合账后执行两段式（`k=2 → k=3`）8 题配对 A/B 的定稿实施方案
