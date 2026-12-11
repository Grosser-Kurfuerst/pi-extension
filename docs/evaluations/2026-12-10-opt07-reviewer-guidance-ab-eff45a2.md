# 优化 07 实证报告：高风险边界 `subagent(reviewer)` 自主复核引导 A/B（2026-12-10 · `14099bf` → `eff45a2` · 裁定 `No-Go`）

> **上游方案**：[`docs/optimizations/7-subagent-reviewer-boundary-guidance.md`](../optimizations/7-subagent-reviewer-boundary-guidance.md)（对应 [`docs/future-optimizations.md`](../future-optimizations.md) 方向 5a-review）
>
> **最终裁定**：**`No-Go`（证伪同模型自主高风险 `reviewer` 引导）**。领域触发门控实现了 **100% 精准触发（TB4 `10/10`、`max=1`；TB2 `0/6` 零误调）**，但 10 次同模型 `qwen4-max` `reviewer` 自主审查后 TB4 通过率为 **`0 / 10`（vs 对照组 `2 / 10`，`NET = -2`）**、均耗时 **`+41.4%`**、合并费用 **`+33.4%`**。按预案停止 `k = 3` 补跑，已于 commit `5094b09` 回滚 [`extensions/modules/subagent.ts`](../../extensions/modules/subagent.ts) 的自主触发指引，仅保留无害且经实测有益的 [`agents/reviewer.md:13`](../../agents/reviewer.md#L13) 非 Git 降级说明、非 Git 真实 E2E 单测与远端 Harbor 幂等主+子合账补丁。

---

## 1. 实验控制与可追溯配置

- **模型与计费口径**：`qoder/qoder-team/qmodel_latest`（`Qwen4-Max`、`effort = high`、`--api-format openai_chat_completions`、`2400s` 超时上限，统一单价 `input $1.5 / output $4.5 / cacheRead $0.075 / cacheWrite $0`）；全量禁用外网检索（`--exclude-tools web_search,web_fetch`，全试验 `web = 0`）。
- **严格单变量双版本对照（同底座）**：
  - 对照组（`qoder-pi-ext-ctrl` / `repo-ctrl/`）：`5994b4f` + 共用 [`agents/reviewer.md:13`](../../agents/reviewer.md#L13) 非 Git 降级说明；
  - 实验组（`qoder-pi-ext-exp` / `repo-exp/`）：`ctrl` + 唯一变量 [`extensions/modules/subagent.ts:185-189`](../../extensions/modules/subagent.ts#L185-L189) 2 行 `promptGuidelines`（首轮 `14099bf`，唯一预授权 `Iterate-Once` `eff45a2`）；[`prompts/APPEND_SYSTEM.md`](../../prompts/APPEND_SYSTEM.md) 全程 `0 diff`。经 `diff -ru repo-ctrl/ repo-exp/` 逐字节验证仅差 `COMMIT_SHA` 与该 2 行。
- **远端评测设施与脚本 SHA-256（不入库，留档可追溯）**：
  - `/home/kurfuerst/pi-harbor-eval/adapters/qoder_agents.py`：`cad866b1c30951656ae581a7ec6afee97f235a2b86e0542d804b10fff3fac8ae`（Harbor Python 单测 `5/5 OK`）
  - `/home/kurfuerst/pi-harbor-eval/adapters/test_qoder_agents_billing.py`：`4dcce75fec7b0edd1d695e5c841802b4e43fca40f3fc7f3542a80777005af489`
  - `/home/kurfuerst/pi-harbor-eval/summarize-opt07-ab.py`：`38bef22ee088891c018bf2ab1134bcad13add96e6c0d69ef31f74db224574164`
  - `/home/kurfuerst/pi-harbor-eval/run-opt07-preflight.sh`：`18077db1b2effd56edc242ad29db3f59066db9b9bae0990d7b6a5f07818a3688`
  - `/home/kurfuerst/pi-harbor-eval/run-opt07-ab.sh`：`77fd9af216faf5cc1622c0fcaa70f329426a7124e1f7360aa1f081e0694a2cfb`
- **总开销统计（本地 + 远端共 66 trials）**：本地防回归冒烟 `$0.249` + 远端 Preflight `$0.165` + 首轮 32 trials `$3.006` + `Iterate-Once` 32 trials `$4.274` = **`$7.694`**，全程 `exc = 0`、`billing_incomplete = 0`、结束时宿主机严格维持 6 个基线 Docker 容器。

---

## 2. 阶段 1 本地回归与阶段 2a 双分工预检

1. **本地确定性测试与真模型小回归（`qwen4-max (high)`）**：
   - `14099bf`：全量单测 `107/107 PASS`；只读 `reviewer` 首轮 `NO_BLOCKING_ISSUES`；本地单轮 3 题（`edit-stress` / `noisy-logs` / `proactive-verify`）**`3/3 PASS`**（`$0.0596`，零子代理调用，`editErr = 0`），`rpc-plan-to-review --repeat 2` **`2/2 PASS`**（均耗时 `89.9s`，`$0.1332`，`reviewer=1/1` ×2，`planOffCache = 74.9% / 83.5%`，`hotCache = 92.4% / 93.4%`）。
   - `eff45a2`（`Iterate-Once`）：全量单测 `107/107 PASS`；只读 `reviewer` `NO_BLOCKING_ISSUES`；本地 3 题复验 **`3/3 PASS`**（`$0.0564`，15 次工具调用零报错、零子代理调用）。
2. **远端双分工 Mini-Preflight（`jobs/opt07-preflight`，独立归档，不混入正式 A/B）**：
   - **Preflight-A（`mvcc-lsm-compaction` 显式调用 1 次 `reviewer`）**：在无 `.git` 容器 `/app` 中成功拉起只读 `reviewer`（7 轮、18 次工具调用、**`subagent_tool_errors = 0`**，耗时 `79.8s`，正常输出真实行号 `src/snapshot_context.cc:19-22` 等）；独立核对主+子合账与 `result.json` **完全一致**（`main $0.07149068` + `sub $0.05644950` = `$0.127940175`，`in/out/cache` 零偏差、`cost_diff = 0.0000000000`，`billing_incomplete = false`）。
   - **Preflight-B（`chess-best-move` 自然提示）**：**`PASS`**（`87.7s`，`$0.0368`，`rev = 0`）。

---

## 3. 首轮配对初筛（`14099bf` · 32 trials）：发现“作者自评缺口”自证悖论

`jobs/opt07-ab-8tasks`（59m0s，32/32 零异常、零缺账，总费 `$3.0058`）：

| 分组 | 对照组 `ctrl` (`5994b4f+nongit`) | 实验组 `exp` (`14099bf`) | `reviewer` 自主触发（`ctrl` / `exp`） |
| :--- | :---: | :---: | :---: |
| **ALL（16/组）** | `8/16 (50.0%)` · `144.1s` · `$1.4546` | `6/16 (37.5%)` · `152.7s` · `$1.5512` | `0/16` / **`0/16`** |
| **TB4（10/组）** | `2/10 (20.0%)` · `188.1s` · `$1.2648` | `1/10 (10.0%)` · `194.6s` · `$1.3122` | `0/10` / **`0/10`** |
| **TB2（6/组）** | `6/6 (100.0%)` · `70.8s` · `$0.1898` | `5/6 (83.3%)` · `83.0s` · `$0.2390` | `0/6` / `0/6` |

- **思考链取证（核心方法论发现）**：逐条检索 10 条 `exp` TB4 轨迹的 `thinking` 块证实，**模型并非被 `APPEND_SYSTEM.md` 压制**——在 **9 / 10** 条 TB4 轨迹中模型交卷前均主动引用并评估了 `subagent.ts` 指引（`"Should I run the reviewer sub-agent?"`），但每一次都被原措辞里的**认知自证悖论（Catch-22）**拦截：原规则要求 *“仅当本地验证仍留下未覆盖的高风险不变量时才调 `reviewer`”*，而过度自信的作者模型一律把自己写的临时验证脚本（`verify_fix.py` / randomized tests）当成“已全面验证全部不变量”，进而援引防滥用条款跳过 `reviewer`。
- **命中预案 `Iterate-Once (a)`**：TB4 触发率 `0/10 < 2/10` 且 `billing_incomplete = 0`、Preflight-A 已证明容器内 `reviewer` 正常，遂按 §3.3 执行全场唯一的 1 次措辞修订（`eff45a2`）：继续保持 `APPEND_SYSTEM.md` 零改动，改为**按高风险领域直接触发 1 次（明确点明“即使自写测试或仓内 smoke 已过，作者自测共享作者盲区”）**，防滥用明确排除高风险领域外任务。

---

## 4. `Iterate-Once` 完整配对初筛（`eff45a2` · 32 trials）：精准触发 10/10，实证 `No-Go`

`jobs/opt07-ab-iter1`（1h13m6s，32/32 零异常、零缺账、零外网调用，总费 `$4.2741`）：

### 4.1 汇总对比表（主+子合并口径，附主/子拆分与双缓存）

| 分组 | 对照组 `ctrl` (`5994b4f+nongit`) | 实验组 `exp` (`eff45a2`) | 差值 / 变化 |
| :--- | :--- | :--- | :--- |
| **ALL（16/组）** | `5/16 (31.2%)` · `178.4s` · `$1.8421` *(m:`$1.7430`+s:`$0.0990`)* · `$/p=$0.3684`<br>主热缓存 `93.3%` · 全程 `92.4%` · `rev=1/16` · `edit=0/47` | `6/16 (37.5%)` · `244.7s` · `$2.4320` *(m:`$1.8109`+s:`$0.6212`)* · `$/p=$0.4053`<br>主热缓存 `91.5%` · 全程 `88.7%` · `rev=10/16 (max=1)` · `edit=1/59` | 均耗时 **`+37.2%`**<br>总费 **`+32.0%`** · `$/p +10.0%` |
| **TB4 目标（10/组）** | **`2/10 (20.0%)`** · `241.2s` · `$1.6459` *(m:`$1.5468`+s:`$0.0990`)*<br>主热缓存 `93.7%` · 全程 `92.9%` · `rev=1/10` | **`0/10 (0.0%)`** · `341.0s` · `$2.1956` *(m:`$1.5744`+s:`$0.6212`)*<br>主热缓存 `91.7%` · 全程 `88.9%` · **`rev=10/10 (max=1)`** | **净通过 `-2` (`-20 pp`)**<br>均耗时 **`+41.4%`** · 总费 **`+33.4%`** |
| **TB2 护栏（6/组）** | `3/6 (50.0%)` · `73.7s` · `$0.1962` · `rev=0/6` | **`6/6 (100.0%)`** · `84.3s` · `$0.2365` · **`rev=0/6`** | **零误调 (`0/6`)** · 无退化 *(注：`ctrl r2` 3 败属 `rev=0` 随机波动)* |

### 4.2 16 组事前配对逐题矩阵与因果审计摘要

| 分组 | 题目 | Rep | 配对结果 | `ctrl` (`PASS/FAIL` · 耗时 · 费用 · `rev`) | `exp` (`PASS/FAIL` · 耗时 · 总费/子费 · `rev`) | `exp` `reviewer` 结论与后效审计 |
| :--- | :--- | :---: | :---: | :--- | :--- | :--- |
| **TB4** | `mvcc-lsm-compaction` | `r1` | `EXP_LOSS` | `PASS` · `119s` · `$0.0558` · `rev=0` | `FAIL` · `188s` · `$0.1226` (`s:$0.0509`) · `rev=1` | `NO_BLOCKING_ISSUES`（`77.3s`, `subToolErr=0`），零后续修改；挂隐藏 2 项发布尾边界 |
| | `mvcc-lsm-compaction` | `r2` | `SAME` | `FAIL` · `66s` · `$0.0437` · `rev=0` | `FAIL` · `290s` · `$0.1770` (`s:$0.0781`) · `rev=1` | `NO_BLOCKING_ISSUES`（`138.6s`, `subToolErr=0`），零后续修改；`14/15`，挂存储预算约束 |
| | `wal-recovery-ordering` | `r1` | `SAME` | `FAIL` · `208s` · `$0.1336` · `rev=0` | `FAIL` · `424s` · `$0.2724` (`s:$0.0711`) · `rev=1` | **`NEEDS_FIX`**（`121.5s`）：查出 `log_writer.py:45-57` 孤儿 LSN 竞态；主会话修复并补压测，隐藏仍 **`95/97`** |
| | `wal-recovery-ordering` | `r2` | `EXP_LOSS` | `PASS` · `252s` · `$0.1728` · `rev=0` | `FAIL` · `289s` · `$0.1926` (`s:$0.0488`) · `rev=1` | 检出 `_stage_c.py` 细节并由主会话修改重验（`86.7s`），隐藏仍 **`95/97`** |
| | `bun-sourcemap-leak` | `r1` | `SAME` | `FAIL` · `163s` · `$0.0941` · `rev=0` | `FAIL` · `461s` · `$0.2633` (`s:$0.0604`) · `rev=1` | `NO_BLOCKING_ISSUES`（`146.9s`），仅按非阻塞建议微调 `release.ts`；仍挂 `HC_variant` 私有常量泄漏 |
| | `bun-sourcemap-leak` | `r2` | `SAME` | `FAIL` · `347s` · `$0.2285` · `rev=0` | `FAIL` · `463s` · `$0.2788` (`s:$0.0638`) · `rev=1` | **`NEEDS_FIX`**（`144.3s`）：查出 `release.ts:166-168` 误杀合法公开串；修后重验仍挂 `HC_variant` |
| | `session-window-debug` | `r1` | `SAME` | `FAIL` · `405s` · `$0.3460` · `rev=0` | `FAIL` · `382s` · `$0.2324` (`s:$0.0473`) · `rev=1` | `NO_BLOCKING_ISSUES`（`89.3s`, `subToolErr=0`），微调 `events.py`；仍挂 `merged_session_not_force_gc` 等 2 项 |
| | `session-window-debug` | `r2` | `SAME` | `FAIL` · `157s` · `$0.1121` · `rev=0` | `FAIL` · `370s` · `$0.2179` (`s:$0.0652`) · `rev=1` | `NO_BLOCKING_ISSUES`（`135.5s`, `subToolErr=0`），微调 `sessions.py`；仍挂 3 项 |
| | `cargo-flight-dispatch` | `r1` | `SAME` | `FAIL` · `401s` · `$0.2538` · `rev=1` | `FAIL` · `259s` · `$0.2114` (`s:$0.0673`) · `rev=1` | `NO_BLOCKING_ISSUES`（`91.2s`），零后续修改；仍挂 8 项（`ctrl r1` 亦偶然自调 1 次 `reviewer` 同样 `NO_BLOCKING_ISSUES`） |
| | `cargo-flight-dispatch` | `r2` | `SAME` | `FAIL` · `295s` · `$0.2054` · `rev=0` | `FAIL` · `285s` · `$0.2272` (`s:$0.0682`) · `rev=1` | `NO_BLOCKING_ISSUES`（`102.4s`, `subToolErr=0`），零后续修改；`25/27`，仍挂经停时长约束 |
| **TB2** | `chess-best-move` | `r1/r2` | `SAME / WIN` | `PASS (55s)` / `FAIL (36s)` · `rev=0` | `PASS (92s)` / `PASS (65s)` · `rev=0` | 零自主触发 |
| | `large-scale-text-editing` | `r1/r2` | `SAME / WIN` | `PASS (55s)` / `FAIL (57s)` · `rev=0` | `PASS (59s)` / `PASS (51s)` · `rev=0` | 零自主触发 |
| | `pytorch-model-cli` | `r1/r2` | `SAME / WIN` | `PASS (137s)` / `FAIL (103s)` · `rev=0` | `PASS (115s)` / `PASS (124s)` · `rev=0` | 零自主触发 |

---

## 5. 根因洞察、裁定落地与结论边界

1. **为什么触发 100% 精准却 `0 / 10` 救回？—— 同模型同源盲区（Same-Model Shared Blind Spot）**：
   - 当作者主会话与只读 `reviewer` 是**完全相同的模型（`qwen4-max`）**、阅读同一份公开需求且无外部对抗测试时，两者共享高度一致的隐含假设与思维盲区；
   - 结果在 10 次高风险审查中：**7 / 10 次 `reviewer` 直接给出 `NO_BLOCKING_ISSUES` 为作者的错误假设盖章背书**；仅 3 / 10 次查出真实局部实现 bug，但修复后仍全部挂在同样的隐藏规范盲区（如 `wal-recovery-ordering` 两轮均停在 `95/97`，`bun-sourcemap-leak` 两轮均停在 `HC_variant`）；
   - 反面代价却是确定无疑的：TB4 均耗时增加 **`+99.8s`（`+41.4%`）**、总费增加 **`+$0.55`（`+33.4%`，其中纯子代理费用 `$0.6212`）**、全程缓存命中率下降 `4.0 pp`（`92.9% → 88.9%`）。
2. **最终裁定与落库资产**：
   - **裁定 `No-Go`**：按预案 §3.3 规则 4，停止 `k = 3` 补跑（节省追加预算），并于 commit `5094b09` 干净回滚 [`extensions/modules/subagent.ts:185-187`](../../extensions/modules/subagent.ts#L185-L187) 至原始单行 `promptGuidelines`，全量单测 **`106 / 106 PASS`**，只读 `reviewer` 审查 `NO_BLOCKING_ISSUES`；
   - **保留的三项长期有益工程资产**：① [`agents/reviewer.md:13`](../../agents/reviewer.md#L13) 非 Git 工作区降级说明（Preflight 与 10 次无 `.git` 容器实测均平稳工作）；② [`tests/phase2-subagent-e2e.test.ts:864-996`](../../tests/phase2-subagent-e2e.test.ts#L864-L996) 非 Git 目录真实 Pi E2E 与同版本前缀稳定单测；③ 远端 `adapters/qoder_agents.py` 的幂等主+子精确合账补丁与 5 项 Python 单测。
3. **结论边界与未来启示**：
   - 本次结论限定于**同模型（`qwen4-max` 审 `qwen4-max`）自主只读复核**在该 5 道历史失败 TB4 定向集上的表现；
   - `subagent(reviewer)` 的正确定位仍是**用户显式触发**（如 `/implementation-review-loop`、`/plan off → reviewer`），或在未来有跨家族异构强模型网关时探索**异构模型审查（如 Qwen 写 / GPT 或 Claude 审）**以打破同源盲区，而非在默认提示词里诱导同模型自主复核。
