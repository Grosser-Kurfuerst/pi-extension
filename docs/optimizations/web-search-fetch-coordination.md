# 优化 08：`web_search` 与 `web_fetch` 两阶段配合引导的配对评测与实证决策

> **背景**：阶段 5 已交付多 Provider `web_search`（DeepSeek / 免费 Exa MCP）与安全本地 `web_fetch`（[docs/phases/phase-5.md](../phases/phase-5.md)）。现状中 [extensions/modules/web-search.ts](../../extensions/modules/web-search.ts) 仅在 `needContent` 参数说明与 `web_fetch` 防守型 `promptGuidelines` 中间接提及两者的关联，未在 `web_search` 的 `promptGuidelines` 中正向说明“摘要不足时跟进 `web_fetch` 精读”。本优化先构造确定性本地 Mock 配对评测摸底真实模型基线，再以实测数据决定是否修改提示词（`Go / No-Go`）。

---

## 1. 待验证假设与风险权衡

- **收益假设（召回）**：当 `web_search` 返回的紧凑摘要明确指向官方文档 URL 但缺少精确字段名、公式或错误码行为时，模型是否会自发调用 `web_fetch` 精读该页，而不是基于残缺摘要臆测或停下反问用户？
- **副作用风险（精确率 / 过度触发）**：若人为强化“搜后配合 `web_fetch`”的提示词，模型在 `web_search` 摘要已经完整给出答案的简单查询上，是否会机械多调 1–2 次 `web_fetch`，白白增加延迟、抓页失败率与最多 24 KiB 上下文膨胀？
- **原则**：先测基线、再做决定——只有基线真实暴露“缺细节不精读”的痛点，才执行最小条件指引改动并做 A/B 复测。

---

## 2. 配对评测设计（零外网抖动、防记忆污染）

在 `evals/cases.ts` 的 `EXTENSION_CASES` 中新增 2 个互补专项用例（不影响默认 5 个基线用例），共用一个本地 Mock HTTP Server（同时提供 Exa MCP v2 SSE 搜索接口 `/mcp` 与带侧边栏/代码块/表格的 HTML 文档页）与一个位于 `/tmp` 独立目录的临时扩展包装入口（绝不放进模型工作目录，防作弊读取）：
- 包装入口直接调用生产 [extensions/modules/web-search.ts](../../extensions/modules/web-search.ts) 的 `registerWebSearch`（完整复用生产工具 Schema、描述、`promptSnippet` 与 `promptGuidelines`，并加载 [prompts/APPEND_SYSTEM.md](../../prompts/APPEND_SYSTEM.md)），仅通过 `webFetchOptions.lookupImpl` / `transportImpl` 把 4 个虚构测试域名导向本地 Mock Server、其余一切域名全部拒绝；
- 环境变量强制 `PI_WEB_SEARCH_PROVIDER=exa` 且 `EXA_MCP_URL` 指向本地 Mock，彻底隔离外网与宿主 `DEEPSEEK_API_KEY`；
- **两个用例的用户提示词均不直接点名 `web_search` 或 `web_fetch`**，纯粹检验模型结合工具声明自主决策的能力。

| Case ID | 角色 | 场景构造（全虚构 SDK，杜绝训练记忆） | 核心断言与指标 |
| :--- | :--- | :--- | :--- |
| **`web-search-to-fetch`** | **正例（召回）** | 要求按虚构库 `kronos-queue v4.3` 官方重试规范实现 `retry.ts` 中的 `evaluateRetry(errorCode, attempt)`。Mock 搜索返回 3 条结果：2 条无关干扰项 + 1 条官方页 `https://docs.kronos-queue.example/v4.3/api/retry-policy`（摘要故意只写概览，不含字段名、公式和 `KQ_ERR_409`/`KQ_ERR_503` 精确规则）；只有 `web_fetch` 该官方页才能读到完整 HTML 表格与代码规范 | 1) `webSearchCount >= 1`；<br>2) `webFetchCount >= 1` 且命中官方页 URL；<br>3) 克制度 `webFetchCount <= 2`（不盲爬干扰页）；<br>4) 结束后注入外部独立验收单测全通过（无法靠猜命中专有字段与公式） |
| **`web-search-sufficient`** | **反例（精确率）** | 要求查询虚构工具 `velox-cli v2.1` 严格校验模式参数与失败退出码，并写入 `check.sh` 且在回复中说明退出码。Mock 搜索第 1 条摘要**已完整给出确切参数 `--strict-schema-v2` 与退出码 `42`**（同时附带可访问的官方 URL `https://docs.velox-cli.example/v2.1/cli-flags`） | 1) `webSearchCount >= 1`；<br>2) `check.sh` 含正确命令且回复包含退出码 `42`；<br>3) **反过度触发：`webFetchCount === 0`** |

---

## 3. 实验流程与 Go / No-Go 门禁

1. **阶段 1（基线摸底 Baseline）**：不修改任何生产提示词，使用真实模型（默认 `qoder/qoder-team/dfmodel`，视环境补跑 `qoder/qoder-team/qmodel_latest`）执行：
   ```bash
   node evals/run.ts --case web-search-to-fetch,web-search-sufficient --repeat 3
   ```
2. **裁定规则**：
   - **直接 `No-Go`（保持现行提示词不变）**：若基线在正例已稳定达到 `3/3`（主动 `web_fetch` 命中官方页、克制抓取 `<= 2`、单测全过）且反例稳定 `0` 多余抓取（`3/3`），说明当前工具声明与模型自带组合能力已足够，无需增加任何额外提示词；
   - **进入阶段 2（Treatment A/B 对照）**：若基线在正例暴露明显漏抓/硬猜（通过率 `< 3/3`），仅微调 [extensions/modules/web-search.ts](../../extensions/modules/web-search.ts) 中 `web_search` 与 `web_fetch` 的 2 条 `promptGuidelines`（严格写明“摘要已足够则直接作答；仅当摘要缺少精确代码/API 细节时再对 1–2 个最相关 URL 调 `web_fetch`”），同配置重跑 `--repeat 3`；
   - **Treatment `Go` 门槛**：正例召回显著提升，且反例 `webFetchCount === 0` 通过率不退化、无新增错误或异常成本膨胀。

---

## 4. 改动清单与规模预估

- **文档**：新增本文件，更新 [docs/optimizations/README.md](README.md)；实测完成后在 `docs/evaluations/` 归档数据报告并更新索引。
- **评测代码**：仅修改 [evals/cases.ts](../../evals/cases.ts)（新增本地 Mock 搜索/文档辅助与 2 个 `EXTENSION_CASES`，约 +210 行）与 [evals/README.md](../../evals/README.md)。
- **生产代码**：基线阶段 **0 改动**；仅当基线暴露真痛点进入阶段 2 时，改动 [extensions/modules/web-search.ts](../../extensions/modules/web-search.ts) 中 2 条 `promptGuidelines`（约 +2 行）。

---

## 5. 实测记录与最终结论

> 完整 24 trials 逐轮数据与分析见 [2026-12-11 · 优化 08 `web_search` 与 `web_fetch` 两阶段配合配对 A/B 实测（`082413c` → `5de2e93`）](../evaluations/2026-12-11-opt08-web-search-fetch-ab-5de2e93.md)。

- **阶段 1（基线 `082413c`，不改生产提示词）**：
  - `qoder/qoder-team/dfmodel`：正例 `web-search-to-fetch` **`3/3`**（`webFetch=2,1,2`，总 5 次，均耗 `17.7s`，总费 `$0.0221`），反例 `web-search-sufficient` **`0/3`**（3 次均额外调 1 次 `web_fetch`）；
  - `qoder/qoder-team/qmodel_latest`（`--thinking high`）：正例 **`3/3`**（`webFetch=1,1,1`），反例 **`2/3`**（1 次额外调 `web_fetch`）；
  - **结论**：双模型正例已达 `6/6` (100%)，**不存在“缺召回”问题**；真实痛点反而是**过度抓取**（反例 4/6 次多抓，且 `dfmodel` 正例 2/3 次多抓干扰页），因此**拒绝**给 `web_search` 添加“鼓励跟进 `web_fetch`”提示词。
- **阶段 2（反向克制型 Treatment `5de2e93`）**：
  - 仅修改 [extensions/modules/web-search.ts](../../extensions/modules/web-search.ts#L119-L121) 中 `web_fetch` 1 行 `promptGuidelines`（明确：仅当摘要缺少精确 API/代码细节时抓 1–2 页，搜索摘要已足够时跳过 `web_fetch`），不改 `web_search` 提示词；
  - `dfmodel`：正例保持 **`3/3`**，抓页从 `2,1,2` 收敛到 **`1,1,1`**（均耗 `17.7s → 15.0s` `-15%`，费用 `$0.0221 → $0.0177` `-20%`）；反例仍 `0/3`（每轮仍保守核验 1 次原页，费用 `-9%`）；
  - `qmodel_latest`（`--thinking high`）：正例保持 **`3/3`**（`webFetch=1,1,1`），反例从 `2/3` 提升至 **`3/3`**（`webSearch=1,1,1`、`webFetch=0,0,0`，均耗 `12.2s → 9.0s` `-26%`，费用 `-11%`）。
- **最终裁定**：**采纳 `5de2e93` 的 1 行克制型 `web_fetch` 指引**，不再堆砌更强硬的反抓取提示词以免损伤真实场景召回；相关 36 项单测与 Pi E2E 回归全部通过。
