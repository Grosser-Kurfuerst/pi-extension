# 评测结果报告索引

按评测日期与被测版本归档，记录历次外部基准、长驻 RPC 专项与跨模型对照实测报告：

- [2026-12-09 · FrontierHarness v1.1 全量 62 题四组盲测（`b07f05b`）](2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md) — `pi-ext`、`omp`、裸 `pi` 与 `opencode-v2` 在 `dfmodel` 上全量 248 trials 的通过率、成本、编辑报错率、超时归因与逐题矩阵
- [2026-12-09 · FrontierHarness v1.1 方向 10 定向 12 题 A/B 实测（`86dd0f5`）](2026-12-09-frontierharness-v1.1-dir10-12tasks-k2-86dd0f5.md) — 优化 04 验证收尾止损与探索收敛在 12 题 × `k=2`（24 trials）上的耗时、超时、缓存、异常归因与采纳裁定
- [2026-12-10 · 长驻 RPC 差异化能力专项评测（`14d4af5` → `0c5ef15`）](2026-12-10-rpc-long-lived-eval-0c5ef15.md) — 优化 05 阶段 1 基线与阶段 2 最小加固在 4 个长驻 `rpc-*` 用例 × `k=2` 上的通过率、轮询、唤醒、缓存与成本对照
- [2026-12-10 · `qwen4-max` 跨模型本地 11 题 + 远端 27 题（含全量 17/17 TB4）三组盲测（`5994b4f`）](2026-12-10-qwen4max-cross-model-5994b4f.md) — 优化 06 在 `qwen4-max (high)` 上本地 20 次摸底与远端 `pi` / `pi-ext` / `opencode-v2` 共 81 trials（10 TB2 + 全量 17 TB4）的通过率、耗时、成本、零外网审计与归因报告
- [2026-12-10 · 优化 07 高风险 `subagent(reviewer)` 自主复核 A/B 实测（`14099bf` → `eff45a2` · `No-Go`）](2026-12-10-opt07-reviewer-guidance-ab-eff45a2.md) — 在 `qwen4-max (high)` 8 题配对集上完成 Preflight（2 trials）、首轮（32 trials，发现自证悖论）与 `Iterate-Once`（32 trials，TB4 精准触发 `10/10`、TB2 `0/6` 但因同模型同源盲区致 `0/10` 救回且耗时 `+41.4%`/费用 `+33.4%`），裁定 `No-Go` 回滚并归档
- [2026-12-11 · 优化 08 `web_search` 与 `web_fetch` 两阶段配合配对 A/B 实测（`082413c` → `5de2e93`）](2026-12-11-opt08-web-search-fetch-ab-5de2e93.md) — 在 `dfmodel` 与 `qmodel_latest (high)` 上运行正反配对用例共 24 trials，证伪“缺召回”担忧并定位过度抓取问题，采纳 1 行克制型 `web_fetch` 提示词精修（正例稳住 `6/6` 且 `dfmodel` 抓页 `5→3`/费用 `-20%`，`qmodel_latest` 反例 `2/3→3/3`/耗时 `-26%`）
