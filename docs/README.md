# 文档索引

- [整体技术方案与分阶段规划](design.md) — `pi-extension` 的整体架构、模块设计、接口边界、规模预估与分阶段验收规划
- [分阶段详细实现文档索引](phases/README.md) — 阶段 1–4 详细实现文档与验收矩阵的模块索引入口
- [后续优化详细实现文档索引](optimizations/README.md) — 已通过实测验证的增量优化详细实现方案与验收矩阵入口
- [本地轻量评测套件说明](../evals/README.md) — `evals/` 自动化协议与工程回归测试套件的用法、用例及清理方式
- [后续优化方向与实证验证方案](future-optimizations.md) — 基于主流 Harness Benchmark 结论按优先级整理的候选优化方向、收益依据与 A/B 验证方法
- [评测方案与操作指南](evaluation.md) — 本地专项 `evals/` 回归与外部 Harbor 盲测抽样的双层评测架构、对照矩阵及判定标准
- [FrontierHarness v1.1 全量 62 题四组评测报告](frontierharness-62-4way.md) — `pi-ext`、`omp`、裸 `pi` 与 `opencode-v2` 全量 248 trials 的通过率、成本、编辑报错率与逐题矩阵
