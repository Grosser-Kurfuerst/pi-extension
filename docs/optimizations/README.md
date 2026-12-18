# 后续优化详细实现文档索引

按编号查阅各项增量优化的实施方案、当前状态与验收记录。

- [01 · `read` 工具输出行号增强（已完成）](1-read-line-numbers.md) — 通过 `tool_result` 钩子为 `read` 文本输出添加 `<行号>: ` 前缀的完整实现方案、边界规范与验收矩阵
- [02 · `reviewer` 去硬校验与提示词弹性精简（已完成）](2-reviewer-verdict-and-prompt-conciseness.md) — 移除 `subagent(reviewer)` 首行 verdict 代码硬校验并参考 Codex/ZCode 精简 `APPEND_SYSTEM.md` 汇报与反空转约束的实施方案
- [03 · `reviewer.md` 重构与审查/迭代 Skill 优化（已完成）](3-review-skills-and-reviewer-refactor.md) — 以 Codex 7 维版为底本重构 `agents/reviewer.md` 并聚焦 Codex + Pi 优化 `implementation-review-loop` 与 `implement-plan-iterations` 的方案与实测验收记录
- [04 · 验证收尾止损与探索收敛约束（已完成）](4-verification-convergence-stop.md) — 通过精修 `prompts/APPEND_SYSTEM.md` 第 4–5 行补齐定向验证、验收通过即收尾与探索收敛刹车，压降均耗时与超时的方案与 24 trials 实测记录
- [05 · 长驻差异化能力真实模型 `rpc` 验车与定向加固（已完成）](5-long-lived-rpc-eval-and-hardening.md) — 在 `evals/` 新增薄 `rpc` 驱动与 4 个长驻专项用例（含后台运行期人工插话），先实测摸底再最小加固 `async-bash`/`/goal` 自动唤醒契约的方案与实测记录
- [06 · 跨模型量化评测闭环（`qwen4-max` 三组盲测 + `evals/` 补强，已完成）](6-cross-model-eval-and-evals-hardening.md) — 补强 `evals/` 多模型思考参数与双 runner 统一合账，并在 `qwen4-max (high)` 上完成本地 11 题 Gate 与远端 27 题（含全量 17/17 TB4）三组（`pi` / `pi-ext` / `opencode-v2`）盲测的方案与实测记录
- [07 · 高风险边界 `subagent(reviewer)` 自主复核引导与防滥调 A/B（已完成 · 实证 `No-Go` 回滚）](7-subagent-reviewer-boundary-guidance.md) — 实证检验高风险单次自主 `reviewer` 引导：领域门控实现 TB4 `10/10` 精准触发与 TB2 `0/6` 零误调，但同模型同源盲区导致 `0/10` 救回且耗时 `+41.4%`/费用 `+33.4%`，已按预案回滚自主触发提示、保留非 Git 底座说明与远端 Harbor 幂等合账补丁
- [08 · `web_search` 与 `web_fetch` 两阶段配合引导配对评测（已完成 · 采纳 1 行克制型 `web_fetch` 指引）](8-web-search-fetch-coordination.md) — 在 `evals/` 中构造零外网虚构 SDK 正反配对用例（`web-search-to-fetch` 与 `web-search-sufficient`），双模型 24 trials 实测证伪“缺召回”并定位过度抓取，采纳 `5de2e93` 1 行“缺细节再抓、摘要已足则跳过”的 `web_fetch` 指引
- [09 · `web_search` 使用 Pi 全局配置文件（已完成）](9-web-search-pi-config.md) — 搜索凭据、后端与端点的文件配置方式、环境变量兼容规则及分阶段验收
- [10 · TUI 后台任务动态提示与工具调用单行折叠（已完成）](10-tui-bg-widget-and-compact-tools.md) — 在 TUI 输入框上方用 `setWidget` 展示 `200ms` 动画与计时的后台任务列表、精简 `bg-task-done` 唤醒消息，通过 `registerToolRenderer` 将工具调用（含报错）折叠为单行摘要、展开态加左侧彩色竖线，并在 Agent 任务等待/完工时显示时间与耗时及完工 `\x07` 终端响铃
- [11 · 静态类型检查与存量类型错误修复（已完成）](11-static-typecheck.md) — 引入 `tsconfig.json`、`typescript`/`@types/node`/`@types/turndown` 与 `package.json` 检查脚本，修复存量 38 条 `tsc --noEmit` 严格模式错误（含 `goal-e2e` 假断言与未导出 `ToolRenderContext` 类型）的详细实施方案与验收条件
- [12 · 整体代码质量与可维护性优化（待实施）](12-code-quality-and-maintainability.md) — 基于全仓代码评审的 5 阶段增量整理方案（后台任务引用释放、E2E RPC 客户端去重、输出缓冲纯拆分、Goal/TUI/Subagent 耦合收口与 WebSearch 公共层抽离）及验收条件
