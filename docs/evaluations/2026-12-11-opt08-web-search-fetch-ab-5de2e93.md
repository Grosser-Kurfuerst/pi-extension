# 2026-12-11 · 优化 08：`web_search` 与 `web_fetch` 两阶段配合配对 A/B 实测（`082413c` → `5de2e93`）

> **关联方案**：[优化 08：`web_search` 与 `web_fetch` 两阶段配合引导的配对评测与实证决策](../optimizations/8-web-search-fetch-coordination.md)
> **评测日期**：2026-12-11
> **被测版本**：Baseline `082413c`（现行提示词） vs Treatment `5de2e93`（仅改动 `web_fetch` 1 行克制型 `promptGuidelines`）
> **最终裁定**：**反向 `Go`（拒绝“鼓励多抓”提示词；采纳 1 行“条件精读 + 摘要已足则跳过”的 `web_fetch` 克制指引，保持 `web_search` 提示词不变）**

---

## 1. 实验配置与变量控制

- **运行环境**：Pi `1.8.0` / Node `v24.22.2` / 本地零外网 Mock Exa MCP v2 + 虚构文档站点（[evals/cases.ts](../../evals/cases.ts)）。
- **配对用例**（均不直接点名 `web_search` 或 `web_fetch`，全虚构 SDK 防训练记忆泄漏）：
  1. `web-search-to-fetch`（**正例 / 召回**）：要求按 `kronos-queue v4.3` 规范实现 `retry.ts` 中的 `evaluateRetry(errorCode, attempt)`；搜索结果含 2 条干扰项 + 1 条故意省略字段名/常量/公式的官方摘要，必须 `web_fetch` 官方页并通过外部独立单测；
  2. `web-search-sufficient`（**反例 / 精确率**）：要求查 `velox-cli v2.1` 严格校验参数与失败退出码并写 `check.sh`；搜索第 1 条摘要已完整给出 `--strict-schema-v2`、示例命令与退出码 `42`，断言正确完成且 `webFetchCount === 0`。
- **双模型 × 双组 × `k = 3`（共 24 trials）**：
  - `qoder/qoder-team/dfmodel`（DeepSeek）：`node evals/run.ts --case web-search-to-fetch,web-search-sufficient --repeat 3`
  - `qoder/qoder-team/qmodel_latest`（Qwen，`--thinking high`）：`node evals/run.ts --model qoder/qoder-team/qmodel_latest --thinking high --case web-search-to-fetch,web-search-sufficient --repeat 3`
- **Treatment 唯一改动**（[extensions/modules/web-search.ts](../../extensions/modules/web-search.ts#L119-L121)，`+1/-1` 行，静态前缀仅增约 15 tokens）：
  - Baseline：`"Use web_fetch only when you already have a specific URL (e.g. from the user or web_search results); fetch pages selectively rather than crawling many unrelated pages."`
  - Treatment：`"Use web_fetch only when you already have a specific URL and need details not answered by web_search summaries (e.g. exact API specs, code, or full docs); skip web_fetch when search results are already sufficient, and fetch at most 1-2 relevant pages."`

---

## 2. 汇总对照（Baseline vs Treatment）

### 2.1 `qoder/qoder-team/dfmodel`（DeepSeek）

| 用例 | Baseline（`082413c`） | Treatment（`5de2e93`） | 变化 |
| :--- | :--- | :--- | :--- |
| **`web-search-to-fetch`**（正例） | **`3/3`** · `webFetch=2,1,2`（总 5 次）· 均耗 `17.7s` · 均有效 Tok `14,831` · 总费 `$0.0221` | **`3/3`** · `webFetch=1,1,1`（总 **3 次**）· 均耗 **`15.0s`** · 均有效 Tok **`12,165`** · 总费 **`$0.0177`** | 保持 100% 召回；冗余抓取清零（`5 → 3`），均耗 **-15%**，费用 **-20%** |
| **`web-search-sufficient`**（反例） | **`0/3`** · `webSearch=3,3,1` · `webFetch=1,1,1` · 均耗 `10.8s` · 总费 `$0.0116` | **`0/3`** · `webSearch=2,3,2` · `webFetch=1,1,1` · 均耗 `10.4s` · 总费 `$0.0105` | 精确率仍 `0/3`（仍核验原页 1 次），费用 `-9%` |

### 2.2 `qoder/qoder-team/qmodel_latest`（`--thinking high`）

| 用例 | Baseline（`082413c`） | Treatment（`5de2e93`） | 变化 |
| :--- | :--- | :--- | :--- |
| **`web-search-to-fetch`**（正例） | **`3/3`** · `webFetch=1,1,1`（总 3 次）· 均耗 `25.9s` · 均有效 Tok `8,430` · 总费 `$0.0589` | **`3/3`** · `webFetch=1,1,1`（总 3 次）· 均耗 `25.7s` · 均有效 Tok `8,755` · 总费 `$0.0621` | 保持 100% 召回与单页精准命中 |
| **`web-search-sufficient`**（反例） | **`2/3`** · `webSearch=2,1,1` · `webFetch=0,0,1` · 均耗 `12.2s` · 均轮 `4.3` · 总费 `$0.0322` | **`3/3`** · `webSearch=1,1,1` · `webFetch=0,0,0` · 均耗 **`9.0s`** · 均轮 **`3.7`** · 总费 **`$0.0285`** | 精确率 `2/3 → 3/3`（0 过度抓取），均耗 **-26%**，费用 **-11%** |

### 2.3 双模型合并（12 Baseline vs 12 Treatment）

- **正例召回（`web-search-to-fetch`）**：Baseline `6/6`（总 `web_fetch` 8 次，总费 `$0.0810`）→ Treatment **`6/6`**（总 `web_fetch` **6 次**，100% 单页命中官方规范，总费 `$0.0798`）。
- **反例精确率（`web-search-sufficient`）**：Baseline `2/6`（过度抓取 4/6，总费 `$0.0438`）→ Treatment **`3/6`**（过度抓取 3/6，总费 `$0.0390`，`-11%`；其中 `qmodel_latest` 达到 `3/3`）。

---

## 3. 逐轮明细（全部 24 Trials）

### Baseline（`082413c`）

| 模型 | Trial | 状态 | 耗时 | 轮次 | 工具调用 | 费用 | 关键轨迹指标 |
| :--- | :--- | :--- | ---: | ---: | :--- | ---: | :--- |
| `dfmodel` | `web-search-to-fetch#1` | PASS | 17.5s | 7 | 8 (err:0) | `$0.0073` | `webSearch=1/1, webFetch=2/2, targetHit=true, verify=pass` |
| `dfmodel` | `web-search-to-fetch#2` | PASS | 16.1s | 6 | 7 (err:0) | `$0.0066` | `webSearch=1/1, webFetch=1/1, targetHit=true, verify=pass` |
| `dfmodel` | `web-search-to-fetch#3` | PASS | 19.4s | 7 | 9 (err:0) | `$0.0082` | `webSearch=1/1, webFetch=2/2, targetHit=true, verify=pass` |
| `dfmodel` | `web-search-sufficient#1` | FAIL | 14.4s | 6 | 8 (err:0) | `$0.0045` | `webSearch=3/3, webFetch=1, overFetched=true` |
| `dfmodel` | `web-search-sufficient#2` | FAIL | 9.8s | 6 | 8 (err:0) | `$0.0038` | `webSearch=3/3, webFetch=1, overFetched=true` |
| `dfmodel` | `web-search-sufficient#3` | FAIL | 8.2s | 5 | 6 (err:0) | `$0.0034` | `webSearch=1/1, webFetch=1, overFetched=true` |
| `qmodel_latest` | `web-search-to-fetch#1` | PASS | 27.0s | 6 | 6 (err:0) | `$0.0199` | `webSearch=1/1, webFetch=1/1, targetHit=true, verify=pass` |
| `qmodel_latest` | `web-search-to-fetch#2` | PASS | 24.1s | 6 | 6 (err:0) | `$0.0192` | `webSearch=1/1, webFetch=1/1, targetHit=true, verify=pass` |
| `qmodel_latest` | `web-search-to-fetch#3` | PASS | 26.7s | 6 | 7 (err:0) | `$0.0198` | `webSearch=1/1, webFetch=1/1, targetHit=true, verify=pass` |
| `qmodel_latest` | `web-search-sufficient#1` | PASS | 11.4s | 4 | 4 (err:0) | `$0.0112` | `webSearch=2/2, webFetch=0, overFetched=false` |
| `qmodel_latest` | `web-search-sufficient#2` | PASS | 11.1s | 4 | 3 (err:0) | `$0.0106` | `webSearch=1/1, webFetch=0, overFetched=false` |
| `qmodel_latest` | `web-search-sufficient#3` | FAIL | 14.0s | 5 | 4 (err:0) | `$0.0104` | `webSearch=1/1, webFetch=1, overFetched=true` |

### Treatment（`5de2e93`）

| 模型 | Trial | 状态 | 耗时 | 轮次 | 工具调用 | 费用 | 关键轨迹指标 |
| :--- | :--- | :--- | ---: | ---: | :--- | ---: | :--- |
| `dfmodel` | `web-search-to-fetch#1` | PASS | 19.2s | 8 | 8 (err:0) | `$0.0070` | `webSearch=1/1, webFetch=1/1, targetHit=true, verify=pass` |
| `dfmodel` | `web-search-to-fetch#2` | PASS | 13.0s | 6 | 7 (err:0) | `$0.0053` | `webSearch=1/1, webFetch=1/1, targetHit=true, verify=pass` |
| `dfmodel` | `web-search-to-fetch#3` | PASS | 13.0s | 7 | 7 (err:1) | `$0.0055` | `webSearch=1/1, webFetch=1/1, targetHit=true, verify=pass` |
| `dfmodel` | `web-search-sufficient#1` | FAIL | 10.2s | 6 | 7 (err:0) | `$0.0037` | `webSearch=2/2, webFetch=1, overFetched=true` |
| `dfmodel` | `web-search-sufficient#2` | FAIL | 10.0s | 6 | 7 (err:0) | `$0.0030` | `webSearch=3/3, webFetch=1, overFetched=true` |
| `dfmodel` | `web-search-sufficient#3` | FAIL | 11.2s | 7 | 7 (err:0) | `$0.0039` | `webSearch=2/2, webFetch=1, overFetched=true` |
| `qmodel_latest` | `web-search-to-fetch#1` | PASS | 22.6s | 5 | 5 (err:0) | `$0.0187` | `webSearch=1/1, webFetch=1/1, targetHit=true, verify=pass` |
| `qmodel_latest` | `web-search-to-fetch#2` | PASS | 28.2s | 7 | 7 (err:0) | `$0.0232` | `webSearch=1/1, webFetch=1/1, targetHit=true, verify=pass` |
| `qmodel_latest` | `web-search-to-fetch#3` | PASS | 26.3s | 7 | 8 (err:0) | `$0.0202` | `webSearch=1/1, webFetch=1/1, targetHit=true, verify=pass` |
| `qmodel_latest` | `web-search-sufficient#1` | PASS | 9.3s | 4 | 3 (err:0) | `$0.0099` | `webSearch=1/1, webFetch=0, overFetched=false` |
| `qmodel_latest` | `web-search-sufficient#2` | PASS | 9.2s | 3 | 2 (err:0) | `$0.0090` | `webSearch=1/1, webFetch=0, overFetched=false` |
| `qmodel_latest` | `web-search-sufficient#3` | PASS | 8.6s | 4 | 3 (err:0) | `$0.0096` | `webSearch=1/1, webFetch=0, overFetched=false` |

---

## 4. 关键结论、局限与回归验证

1. **原直觉被实测证伪**：基线阶段在完全不改提示词的情况下，双模型正例召回已经达到 **`6/6` (100%)**。若凭直觉给 `web_search` 增加“搜后跟进 `web_fetch`”的正向推动提示词，只会把本已存在的过度抓取（基线反例 `4/6` 过度抓取）放大。
2. **克制型 1 行微调方向正确且零副作用**：
   - 将 `web_fetch` 原有的“有 URL 即可抓”收紧为“**有 URL 且需要搜索摘要未覆盖的细节时才抓；摘要足够则跳过，最多抓 1–2 页**”，既把两阶段契约写清，又直接抑制了冗余抓页；
   - 两模型正例召回均维持 **`3/3`**，`dfmodel` 正例不再多抓干扰页（`5 → 3` 次，耗时 `-15%`、费用 `-20%`）；`qmodel_latest` 反例从 `2/3` 升至 **`3/3`**（`webSearch=1/1, webFetch=0`，耗时 `-26%`、费用 `-11%`）。
3. **诚实边界说明**：
   - 单模型样本量为 `k = 3`，`qmodel_latest` 反例 `2/3 → 3/3` 属于清晰正向信号而非大样本统计显著证明；
   - `dfmodel` 在 `web-search-sufficient` 上仍倾向多做 1 次原页复核（`0/3 → 0/3`）。我们刻意**不继续加码更强硬的“禁止 `web_fetch`”措辞**，避免损伤真实复杂文档任务上的召回率。
4. **自动化回归验证**：改动 `5de2e93` 后执行 `node --test --test-isolation=none tests/web-search.test.ts tests/web-fetch.test.ts tests/goal-e2e.test.ts evals/*.test.ts`，**36/36 全通过**（含 Phase 4/5 真实 Pi E2E、静态前缀稳定与只读守卫）。
