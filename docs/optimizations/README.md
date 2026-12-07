# 后续优化详细实现文档索引

按优化实施先后顺序编号，记录每次实证驱动的增量优化详细实现方案与验收矩阵：

- [01 · `read` 工具输出行号增强（已完成）](read-line-numbers.md) — 通过 `tool_result` 钩子为 `read` 文本输出添加 `<行号>: ` 前缀的完整实现方案、边界规范与验收矩阵
- [02 · `reviewer` 去硬校验与提示词弹性精简（待实施）](reviewer-verdict-and-prompt-conciseness.md) — 移除 `subagent(reviewer)` 首行 verdict 代码硬校验并参考 Codex/ZCode 精简 `APPEND_SYSTEM.md` 汇报与反空转约束的实施方案
