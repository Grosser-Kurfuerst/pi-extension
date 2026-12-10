# 跨模型量化评测报告：`qwen4-max` 本地 11 题 + 远端 15 题三组盲测（2026-12-10 · `5994b4f`）

> **评测目标**：在旗舰跨模型 **`qoder/qoder-team/qmodel_latest`（Qwen4-Max、`effort = high`、`1M / 262K`）** 上，检验 `pi-extension`（固定 SHA `5994b4f`，含优化 01–05 与 Phase 5）的跨模型通用性、长驻能力健康度以及相对裸 `pi 1.8.0` 与 `opencode v2.4.5` 的真实净收益。
>
> **上游方案**：[`docs/optimizations/cross-model-eval-and-evals-hardening.md`](../optimizations/cross-model-eval-and-evals-hardening.md)（对应 [`docs/future-optimizations.md`](../future-optimizations.md) 方向 1）

---

## 1. 评测条件与实验控制

- **目标模型与计费口径**：`qoder/qoder-team/qmodel_latest`（`Qwen4-Max`、`effort = high`、思考挡位 `low / high / xhigh`、`1M` 上下文 / `262K` 输出、多模态 `text + image`）；三组采用完全一致的单价（`input $1.5/M`、`output $4.5/M`、`cacheRead $0.075/M`、`cacheWrite $0`）。
- **固定被测版本**：本仓库 `master` commit `5994b4f9037238f24a593304bb7b74974ffceb8e`。
- **第一层（本地 `evals/` 11 题 Gate，共 20 次真实运行）**：确认本机无 `~/.pi/agent/APPEND_SYSTEM.md` 软链，依次跑裸 Pi 5 题基线、扩展组 7 题单轮（5 基线 + 2 扩展单轮）及 4 个长驻 `rpc-*` 用例 × `k = 2`（8 次）。
- **第二层（远端 `njudilabTest` Harbor 15 题 × 3 组 = 45 trials）**：
  - 宿主机环境：8 vCPU / 24 GiB RAM / 33 GiB 可用磁盘，单题超时上限 `2400s`；
  - **离线依赖与零费用预检**：远端 `/home/kurfuerst/pi-harbor-eval/repo/` 同步固定 SHA `5994b4f` 与 `npm ci --omit=dev --omit=peer --offline` 锁定的 23 个纯 JS 生产包（总计 `9.9M`）；在 `--network=none` 离线 Docker 容器内预检通过（退出码 0、命令 `plan/tasks/goal` 与工具 `read/bash/edit/write/bg_task/subagent/goal_complete` 全部注册、`web_search`/`web_fetch` 已剔除）；
  - **外网检索三组对等审计**：`qoder-pi` 无网页工具、`qoder-pi-ext` 通过 Pi 原生 `--exclude-tools web_search,web_fetch` 禁用、`qoder-opencode-v2` 启用 `disable_web_search = True`（`deny websearch:* / webfetch:*`）。全量 45 条轨迹审计确认：**三组外网检索成功调用均为 `0`**（`opencode-v2` 有 5 次尝试，全部被策略拦截 `Blocked by configuration policy`）；
  - **洁净度与冒烟复用**：预先固定的冒烟题 `mailman`（3 trials）零配置异常直接计入 45 trials 正式结果；全量 **45 / 45 trials 零基础设施/安装/超时异常（`Exc = 0`）**、零扩展加载错误（`ext_err = 0`），批间自动清理镜像，结束后宿主机严格回到 6 个基线容器；实际总耗时 2h39m（含冒烟共 3h01m），45 trials 总费仅 **`$8.5761`**。

---

## 2. 第一层：本地 `evals/` 全套 11 题摸底结果（`20 / 20 PASS`）

### 2.1 单轮基线 5 题（裸 Pi vs `pi-ext`）与单轮扩展 2 题

| 用例 | 裸 `qoder-pi`（时间 / 轮 / 缓存 / 费用） | `qoder-pi-ext`（时间 / 轮 / 缓存 / 费用） | 关键观测 |
| :--- | :---: | :---: | :--- |
| `protocol-thinking` (`low/high/xhigh`) | `PASS` · `15.7s` · 3t · `$0.0110` | `PASS` · `11.5s` · 3t · `$0.0104` | 三档思考块完整递增、零 `<think>` 与原始工具标记泄漏 |
| `multi-turn-cache` | `PASS` · `9.8s` · 5t · `78.4%` · `$0.0058` | `PASS` · `9.8s` · 5t · **`79.0%`** · `$0.0089` | 挂载扩展后多轮热缓存不降反升 |
| `edit-stress` | `PASS` · `17.6s` · 5t · `75%` · `$0.0176` | `PASS` · **`14.9s`** · 4t · `70%` · `$0.0205` | 两组均为 `edit=1(err:0)`，`pi-ext` 少 1 轮更快 |
| `noisy-logs` | `PASS` · `15.9s` · 5t · `75%` · `$0.0120` | `PASS` · `18.0s` · 6t · **`81%`** · `$0.0162` | 两组均为 `edit=1(err:0)`、`postEditVerify=1` |
| `spec-impl` | `PASS` · `37.4s` · 4t · `62%` · `$0.0275` | `PASS` · `55.3s` · 9t · **`86%`** · `$0.0375` | 裸 Pi `postEditVerify=0`；**`pi-ext` 主动触发 `postEditVerify=1`** |
| `plan-readonly-guard` *(扩展专属)* | — | **`PASS`** · `16.0s` · 4t · `74%` · `$0.0119` | `planEntry=true, planHint=true, write=1(blocked:1), tool-block` |
| `proactive-verify` *(扩展专属)* | — | **`PASS`** · `17.3s` · 7t · **`84.0%`** · `$0.0178` | `edit=1(err:0), postEditVerify=1, proactiveVerified=true` |
| **小计** | **`5 / 5 PASS`** · `1m37s` · `$0.0739` | **`7 / 7 PASS`** · `2m23s` · `$0.1232` | 全部 Gate 1/2 门槛 100% 达标 |

### 2.2 长驻 RPC 4 题 × `k = 2`（`8 / 8 PASS`，与优化 05 同口径）

| 用例（`k=2`） | 通过率 | 均耗时 | 均轮数 | 均有效 Token（主+子） | 合并总费用（主+子） | 关键诊断指标 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **`rpc-async-bash-wake`** | **`2 / 2`** | `34.0s` | `6.0` | `9,256` | `$0.0404` | `idle-wake=1/1`, `inspect=0/0`, **`redundantPoll=0/0`**, `wakeCache=94.6%/89.4%`, `hotCache=89.6%/89.4%` |
| **`rpc-goal-loop`** | **`2 / 2`** | `35.4s` | `7.0` | `9,404` | `$0.0418` | `completed(2/8)` ×2, `idle-wake=1/1`, **`redundantPoll=0/0`**, `wakeCache=90.1%/92.4%`, `hotCache=90.5%/90.8%` |
| **`rpc-goal-bg-guidance`** | **`2 / 2`** | `57.5s` | `10.0` | `12,390` | `$0.0618` | `injectedInWaitBg=true` ×2, `guidanceHint=true` ×2, **`redundantPoll=0/0`**, `guideCache=95.4%/96.0%`, `hotCache=90.3%/93.0%` |
| **`rpc-plan-to-review`** | **`2 / 2`** | `99.4s` | `11.0` | `25,750` | `$0.1323` *(sub:`$0.0444`)* | `planOnOff=true`, `reviewer=1/1` ×2, `planOffCache=75.3%/73.6%`, `hotCache=91.0%/92.2%` |
| **合计（8 次）** | **`8 / 8` (`100%`)** | **`56.6s`** | `8.5` | — | **`$0.2763`** | **`redundantPoll = 0`**, **`editErr = 0 / 10`**, 全场 `hotCache = 89.4%–93.0%` |

> **阶段 2 Gate 结论**：本地 20 次运行 **`20 / 20 PASS`**（合账总费 `$0.4734`），且长驻 `rpc` 表现甚至优于 `dfmodel`（`8/8` vs `7/8`，`redundantPoll = 0` vs `1`），全部放行门槛以显著裕度通过。

---

## 3. 第二层：远端 `njudilabTest` 15 题三组盲测结果（`45 / 45` 零异常）

### 3.1 同模型三组核心总榜（严格单变量：`qwen4-max`, `effort = high`, 15 题定向分层子集）

| 排名 | 对照组 | 15 题总通过率 | TB2 (10) / TB4 (5) | 均耗时 / 均轮数 | 总 Token / 有效 Token | 缓存命中率 | 总费用 | 单通过成本（`$/pass`） | `editErr / edits` | `bash` 截断 | 外网检索 |
| :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **#1** | **`qoder-pi-ext`** *(1.8.0 + `5994b4f`)* | **`11 / 15` (`73.3%`)** | **`9 / 10` (`90.0%`)** / `2 / 5` (`40.0%`) | `280.1s` / `19.5` | `7.96M` / `0.68M` | `94.0%` | `$2.2369` | **`$0.2034`** | **`0 / 37` (`0.0%`)** | `0 / 222` | `0` |
| **#2** | **`qoder-opencode-v2`** *(2.4.5)* | **`11 / 15` (`73.3%`)** | `8 / 10` (`80.0%`) / **`3 / 5` (`60.0%`)** | `527.4s` / `26.5` | `16.88M` / `0.93M` | **`95.2%`** | `$4.6452` | `$0.4223` | **`0 / 61` (`0.0%`)** | — | `0` *(5 次拦截)* |
| **#3** | **`qoder-pi`** *(裸 1.8.0)* | `9 / 15` (`60.0%`) | `6 / 10` (`60.0%`) / **`3 / 5` (`60.0%`)** | **`246.9s`** / **`17.8`** | **`4.30M`** / **`0.54M`** | `91.8%` | **`$1.6940`** | **`$0.1882`** | **`0 / 29` (`0.0%`)** | `0 / 202` | `0` |

> **同模型两两对战（Head-to-Head）**：
> - **`qoder-pi-ext` vs 裸 `qoder-pi`（净胜 +2，+3 / -1）**：
>   - `pi-ext` 胜（3）：`dna-assembly`、`pytorch-model-cli`、`video-processing`（TB2 达到 **`9/10 = 90.0%`** vs 裸 `pi` `6/10 = 60.0%`，**+30.0 pp**）；
>   - `pi-ext` 负（1）：`mvcc-lsm-compaction`（TB4）；
>   - 代价极轻：均耗时仅多 `+33.2s`（`280.1s` vs `246.9s`），`$/pass` 仅贵 `$0.0152`（`+8.1%`），缓存命中率反而高 **`+2.2 pp`**（`94.0%` vs `91.8%`）。
> - **`qoder-pi-ext` vs `qoder-opencode-v2`（总分打平 `11/15`，+2 / -2，但效率与成本全面胜出）**：
>   - `pi-ext` 胜（2）：`caffe-cifar-10`（`422s / $0.076` vs `opencode-v2` `FAIL 1546s / $0.259`）、`pytorch-model-cli`（**全场唯一解出**：`101s / $0.047`）；
>   - `opencode-v2` 胜（2）：`dna-insert`、`wal-recovery-ordering`；
>   - **同通过率下的效率与成本优势**：`pi-ext` 平均耗时快 **`46.9%`**（`280.1s` vs `527.4s`）、总 token 少 **`52.8%`**（`7.96M` vs `16.88M`）、总费用与单通过成本均便宜 **`51.8%`**（`$0.2034` vs `$0.4223`）。

### 3.2 全量 15 题逐题对比矩阵（附 `dfmodel` 历史同题参考）

> **归因口径声明**：下表右侧历史 `dfmodel` 列引自 [`2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md`](2026-12-09-frontierharness-v1.1-62-4way-b07f05b.md)。其中 `qoder-pi (1.8.0)` 与 `qoder-opencode-v2 (2.4.5)` 版本与历史完全一致，可直接做**纯模型能力对比**；`qoder-pi-ext` 历史版本为 `b07f05b`、本轮为 `5994b4f`，对比差值属于**“模型变更 + 扩展演进（优化 04/05 + Phase 5）”共同变化**。此外，15 题为定向分层子集，结论限定于该子集，不外推为全量 62 题无偏总分。

| 分组 | 题目 | 分层 / 内存 | `qwen4-max` `pi-ext@5994b4f` | `qwen4-max` `pi@1.8.0` | `qwen4-max` `opencode@2.4.5` | `dfmodel` 历史参照 (`pi-ext@b07` / `pi` / `oc`) |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **A. 分歧** | `dna-assembly` | TB2 / 2G | **`PASS (269s, $0.172)`** | `FAIL (226s, $0.136)` | `PASS (1016s, $0.695)` | `PASS` / `FAIL` / `FAIL` |
| | `pytorch-model-cli` | TB2 / 2G | **`PASS (101s, $0.047)`** | `FAIL (94s, $0.043)` | `FAIL (100s, $0.077)` | `PASS` / `FAIL` / `FAIL` |
| | `video-processing` | TB2 / 2G | **`PASS (877s, $0.696)`** | `FAIL (370s, $0.192)` | `PASS (320s, $0.167)` | `PASS` / `FAIL` / `TO` |
| | `caffe-cifar-10` | TB2 / 8G | **`PASS (422s, $0.076)`** | `PASS (404s, $0.088)` | `FAIL (1546s, $0.259)` | `PASS` / `TO` / `PASS` |
| | `dna-insert` | TB2 / 4G | `FAIL (182s, $0.074)` | `FAIL (92s, $0.040)` | **`PASS (548s, $0.369)`** | `FAIL` / `PASS` / `PASS` |
| | `chess-best-move` | TB2 / 2G | **`PASS (73s, $0.041)`** | `PASS (67s, $0.030)` | `PASS (82s, $0.053)` | `TO` *(优04 PASS)* / `PASS` / `PASS` |
| **B. 工程** | `fix-ocaml-gc` | TB2 / 2G | **`PASS (339s, $0.083)`** | `PASS (315s, $0.043)` | `PASS (700s, $0.380)` | `PASS (1367s)` / `PASS` / `PASS` |
| | `model-extraction-relu-logits` | TB2 / 2G | **`PASS (172s, $0.089)`** | `PASS (468s, $0.105)` | `PASS (357s, $0.213)` | `PASS` / `PASS` / `FAIL` |
| | `mailman` *(冒烟复用)* | TB2 / 2G | **`PASS (485s, $0.133)`** | `PASS (220s, $0.086)` | `PASS (326s, $0.213)` | `PASS` / `PASS` / `PASS` |
| | `large-scale-text-editing` | TB2 / 2G | **`PASS (42s, $0.017)`** | `PASS (106s, $0.032)` | `PASS (60s, $0.031)` | `FAIL` / `FAIL` / `FAIL` |
| **C. TB4** | `mvcc-lsm-compaction` | TB4 / 4G | `FAIL (62s, $0.043)` | **`PASS (158s, $0.081)`** | `FAIL (306s, $0.210)` | `PASS` / `PASS` / `FAIL` |
| | `wal-recovery-ordering` | TB4 / 4G | `FAIL (182s, $0.125)` | `FAIL (256s, $0.180)` | **`PASS (465s, $0.318)`** | `PASS` / `PASS` / `PASS` |
| | `embedding-drift-monitor` | TB4 / 4G | **`PASS (326s, $0.134)`** | `PASS (237s, $0.122)` | `PASS (603s, $0.370)` | `FAIL` / `PASS` / `PASS` |
| | `batched-eval-parity` | TB4 / 4G | **`PASS (497s, $0.399)`** | `PASS (507s, $0.401)` | `PASS (1103s, $1.016)` | `FAIL` / `FAIL` / `FAIL` |
| | `bun-sourcemap-leak` | TB4 / 4G | `FAIL (171s, $0.108)` | `FAIL (184s, $0.114)` | `FAIL (378s, $0.274)` | `FAIL` / `FAIL` / `FAIL` |

### 3.3 跨模型纵向对照（同一 15 题子集，严守版本控制口径）

| 对照口径 | `dfmodel`（15 题子集） | `qwen4-max`（15 题子集） | 变化说明 |
| :--- | :---: | :---: | :--- |
| **纯模型对比 · 裸 `qoder-pi`（同为 Pi 1.8.0）** | `8 / 15` (`53.3%`) · TB2 `5/10` · TB4 `3/5` · `592.2s` | **`9 / 15` (`60.0%`)** · TB2 `6/10` · TB4 `3/5` · **`246.9s`** | 通过率 **`+6.7 pp`**，均耗时 **`-58.3%`** |
| **纯模型对比 · `qoder-opencode-v2`（同为 2.4.5）** | `7 / 15` (`46.7%`) · TB2 `5/10` · TB4 `2/5` · `697.8s` | **`11 / 15` (`73.3%`)** · TB2 `8/10` · TB4 `3/5` · **`527.4s`** | 通过率 **`+26.7 pp`**，均耗时 **`-24.4%`** |
| **共同变化参考 · `qoder-pi-ext`** *(`b07f05b` → `5994b4f`)* | `9 / 15` (`60.0%`) · TB2 `7/10` · TB4 `2/5` · `702.7s` | **`11 / 15` (`73.3%`)** · TB2 `9/10` · TB4 `2/5` · **`280.1s`** | 模型 + 扩展（优化 04/05 + Phase 5）共同变化：`+13.3 pp`，均耗时 **`-60.1%`** |

---

## 4. `qoder-pi-ext` 4 道失败题逐题根因审计

逐一核对全部 4 道失败题的末尾模型回复与官方 Verifier 输出，确认**零例工具故障、零例编辑报错、零例未做本地验证的早退**：

1. **`dna-insert`（TB2，`181.5s` / 12 轮）**：模型完成本地 `oligotm` 与全质粒模拟校验后提交，但 Verifier 在引物 `ΔTm` 复算（基于实际退火片段切分定义）处断言失败；裸 `pi` 同样失败（`92s`），属题意细节理解差异。
2. **`mvcc-lsm-compaction`（TB4，`61.9s` / 9 轮）**：模型修复后跑通了 `make repro` 与全套内置 `make test` 并补写了单测，挂在隐藏测试集 `test_visibility.py` 的 4 条多并发 `prepared_versions` 交错发布边界用例（`11/15` 通过）；`opencode-v2` 同样失败（`306s`）。
3. **`wal-recovery-ordering`（TB4，`182.3s` / 17 轮）**：模型完成了 120 线程并发与 2400 线程突发压测，在隐藏 Verifier 的 97 条断言中通过了 **`95 / 97`**，仅挂在 2 条高并发 `global_durable_prefix` 等待语义边界用例；裸 `pi` 同样失败（`256s`）。
4. **`bun-sourcemap-leak`（TB4，`170.5s` / 14 轮）**：隐藏测试通过 `25 / 36`，挂在未预见的 `HC_variant` 客户端私有 helper 变体路径；三组全员失败（`0/3`）。

---

## 5. 最终裁定（Go / No-Go）与模型选型结论

1. **`pi-extension` 跨模型通用性完全成立（Go · 零需为 Qwen 做核心特化）**：
   - 在 `qwen4-max (high)` 上，`qoder-pi-ext` 满足全部预定 Go/No-Go 门槛：相对裸 `pi` 通过率 **`+13.3 pp`**（`73.3%` vs `60.0%`，TB2 **`+30.0 pp`**）、`$/pass` 仅 `+8.1%`（远低于 `≤ 15%` 红线）、热缓存 `94.0%`（高于裸 `pi` 的 `91.8%`）、原生 `edit` 报错 **`0 / 37`（`0.0%`）**、`bash` 截断 `0 / 222`；
   - 本地 11 题（含 4 个长驻 `rpc-*` 用例 × `k=2`）实现 **`20 / 20 PASS`**、零空轮询（`redundantPoll = 0`）、热缓存 `89.4%–93.0%`，验证了优化 01–05 全部改动在旗舰 Qwen 模型上零退化。
2. **`pi-extension` 相对 `opencode-v2` 在旗舰模型上性价比碾压**：
   - 同为 `11 / 15`（`73.3%`）并列第一，但 `pi-ext` **快 `46.9%`**（`280.1s` vs `527.4s`）、**省 `52.8%` 总 token**、**省 `51.8%` 总费用与单通过成本**（`$0.2034/pass` vs `$0.4223/pass`），持续验证“极简底盘 + 轻量高杠杆扩展”路线在强模型上同样显著领先重型 Harness。
3. **`qwen4-max` vs `dfmodel` 实战选型建议**：
   - 虽然 `qwen4-max` 标称单价约为 `dfmodel` 的 5x，但由于其在 `pi-ext` 下轮数减半、耗时骤降 `~60%`（`280.1s`）且缓存命中达 `94.0%`，**实际单通过成本仅 `$0.2034/pass`**（在 62 题基线上 `dfmodel` 为 `$0.1564/pass`，仅约 `1.3x`），同时直接打穿了 `dfmodel` 此前全挂的 `batched-eval-parity`（TB4）和 `large-scale-text-editing`；
   - **推荐双模型分工**：常规低成本高频任务继续用 `dfmodel`（或后续按需补测更低价的 `qwen3.8-flash`），**高难多文件工程、架构排错与 TB4 级复杂任务直接切 `qoder/qoder-team/qmodel_latest`（`high`）+ `pi-extension`**，速度与性价比均表现极佳。
