# FrontierHarness Eval v1.1 全量 62 题四组盲测报告（2026-12-09）

> **评测目标**：在完成 Phase 1–4 与优化 01–03（commit `b07f05b`）后，以 100% 完整 FrontierHarness Eval v1.1 全部 **62 题 × 4 组 = 248 trials** 的同口径隔离盲测，横向验证 `pi-extension` 相对官方最新裸 `pi`、`omp`（Oh My Pi）与 `opencode v2` 的通过率、成本、速度、缓存与工具可靠性。

---

## 1. 评测条件与实验控制

- **评测框架与环境**：Harbor `0.28.0` + 隔离 Docker 容器（8 vCPU / 24 GiB RAM / 49 GiB 根分区，每题独立容器用完即毁，批间清理镜像；原有宿主机基线服务零干扰）。
- **固定模型与推理挡位**：`qoder/qoder-team/dfmodel`（`effort = high`，`1M / 131K` 上下文，四组采用完全一致的单价计费：`input $0.3/M`、`output $1.2/M`、`cacheRead $0.006/M`）。
- **四组参评版本（全部官方最新 + 宿主机离线包秒级注入，彻底消除容器内安装超时）**：
  - **`qoder-pi-ext`**：`@earendil-works/pi-coding-agent@1.8.0` + 本仓库 `b07f05b`（含优化 01 `read` 行号、优化 02 `reviewer` 去硬校验与精简 `APPEND_SYSTEM.md`、优化 03 122 行新版 `agents/reviewer.md`）；
  - **`qoder-omp`**：官方 `omp/19.4.8`（独立 Linux 二进制，保留默认 Hashline / 内置工具，`--offline` 禁用外网检索）；
  - **`qoder-pi`**：官方裸 `@earendil-works/pi-coding-agent@1.8.0`；
  - **`qoder-opencode-v2`**：官方 `opencode v2.4.5`（独立 Linux 二进制，`disable_web_search = true`）。
- **超时与洁净度**：原生超时 `≤ 2400s` 的 37 题保留原值，原生超时 `> 2400s`（含 17 道默认 8 小时的 TB4 题）统一上限 **`2400s`**。全量 **248 / 248 trials 零安装异常、零基础设施报错、零 429 限流**（全部 20 次异常均为真实 `AgentTimeoutError` / `VerifierTimeoutError`）。
- **总资源消耗**：全量 248 trials 合计消耗 **`839.76M`（0.840B）总 token**（其中非缓存 `uncached input + output = 32.96M`），总计费用 **`$26.63`**。

---

## 2. 核心总榜（全量 62 / 62 题同口径）

| 排名 | 对照组 | 全量通过率（62 题） | 平均执行耗时 | 平均步数 | 总 Token（含缓存） | 缓存命中率 | 总费用 | 单通过成本（`$/pass`） | `editErrors / editCalls` | `bash` 截断 |
| :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **#1** | **`qoder-pi-ext`** *(1.8.0 + `b07f05b`)* | **`43 / 62` (`69.4%`)** | 588.5s | 40.8 | 203.54M | 97.1% | `$6.724` | **`$0.1564`** | `6 / 105` (`5.7%`) | `3 / 2420` |
| **#2** | **`qoder-omp`** *(19.4.8)* | `41 / 62` (`66.1%`) | **511.0s** | 42.1 | 242.92M | **97.5%** | `$7.233` | `$0.1764` | **`49 / 200` (`24.5%`)** | `39 / 2150` |
| **#3** | **`qoder-pi`** *(裸 1.8.0)* | `40 / 62` (`64.5%`) | 523.6s | **35.4** | **159.23M** | 96.7% | **`$5.969`** | **`$0.1492`** | `2 / 51` (`3.9%`) | `3 / 2235` |
| **#4** | **`qoder-opencode-v2`** *(2.4.5)* | `39 / 62` (`62.9%`) | 539.5s | 41.2 | 234.06M | **97.5%** | `$6.709` | `$0.1720` | `2 / 256` (`0.8%`) | — |

> **关键对比**：
> - **`pi-ext` 相对裸 `pi`**：通过率 **+4.8 个百分点（+3 题）**，单通过成本仅贵 `$0.0072`（+4.8%），`read` 与 `edit` 工具调用量均翻倍（`read` 103 vs 55、`edit` 105 vs 51）；
> - **`pi-ext` 相对重型 `omp 19.4.8`**：通过率 **+3.2 个百分点（+2 题）**，同时**总 token 少 16.2%**、**总费用便宜 7.0%**、**单通过成本便宜 11.3%**（`$0.1564` vs `$0.1764`）；
> - **`pi-ext` 相对 `opencode v2.4.5`**：通过率 **+6.5 个百分点（+4 题）**，**总 token 少 13.0%**、**单通过成本便宜 9.1%**（`$0.1564` vs `$0.1720`）。

---

## 3. 分层表现与 Head-to-Head 胜负拆解

### 3.1 按题型与资源档位分层

| 分层维度 | `qoder-pi-ext` | `qoder-omp` | `qoder-pi` | `qoder-opencode-v2` |
| :--- | :---: | :---: | :---: | :---: |
| **TB2 常规工程题（45 题）** | **`40 / 45` (`88.9%`)** | `38 / 45` (`84.4%`) | `37 / 45` (`82.2%`) | `37 / 45` (`82.2%`) |
| **TB4 超长硬题（17 题）** | **`3 / 17` (`17.6%`)** | **`3 / 17` (`17.6%`)** | **`3 / 17` (`17.6%`)** | `2 / 17` (`11.8%`) |
| **2G 内存题（36 题）** | **`33 / 36` (`91.7%`)** | `31 / 36` (`86.1%`) | `31 / 36` (`86.1%`) | `29 / 36` (`80.6%`) |
| **4G 内存题（19 题）** | `6 / 19` (`31.6%`) | `5 / 19` (`26.3%`) | **`7 / 19` (`36.8%`)** | **`7 / 19` (`36.8%`)** |
| **8G 内存重题（7 题）** | `4 / 7` (`57.1%`) | **`5 / 7` (`71.4%`)** | `2 / 7` (`28.6%`) | `3 / 7` (`42.9%`) |

### 3.2 `pi-ext` 两两对战净胜与独家解出题

- **`pi-ext` vs `pi`（净胜 +3，+6 / -3）**：
  - `pi-ext` 胜（6）：`caffe-cifar-10`、`dna-assembly`、`install-windows-3.11`、`pytorch-model-cli`、`video-processing`、`vpp-loss-divergence`
  - `pi-ext` 负（3）：`chess-best-move` *(900s 超时)*、`dna-insert`、`embedding-drift-monitor`
- **`pi-ext` vs `omp`（净胜 +2，+6 / -4）**：
  - `pi-ext` 胜（6）：`dna-assembly`、`mailman`、`make-doom-for-mips`、`model-extraction-relu-logits`、`pytorch-model-cli`、`wal-recovery-ordering`
  - `pi-ext` 负（4）：`chess-best-move`、`gcode-to-text` *(900s 超时)*、`html-js-filter`、`large-scale-text-editing`
- **`pi-ext` vs `opencode-v2`（净胜 +4，+7 / -3）**：
  - `pi-ext` 胜（7）：`dna-assembly`、`make-doom-for-mips`、`model-extraction-relu-logits`、`mvcc-lsm-compaction`、`pytorch-model-cli`、`video-processing`、`vpp-loss-divergence`
  - `pi-ext` 负（3）：`chess-best-move`、`dna-insert`、`embedding-drift-monitor`
- **全场唯一解出题（仅 1 组通过）**：
  - 仅 `pi-ext` 通过（2）：`dna-assembly`、`pytorch-model-cli`
  - 仅 `omp` 通过（3）：`gcode-to-text`、`html-js-filter`、`large-scale-text-editing`
  - 仅 `pi` 通过（0）；仅 `opencode-v2` 通过（0）
  - 四组全通：32 题；四组全挂：13 题（其中 12 题为 TB4 超长硬题 + 1 题 `filter-js-from-html`）。

---

## 4. 五条核心工程结论

1. **轻量极简扩展打赢重型全家桶**：`pi-extension`（零第三方运行时依赖、极简静态前缀）在全量 62 题上拿到 **69.4% 全场第一**，不仅以 +4.8 pp 明显拉开裸 `pi`，而且在通过率（+3.2 pp）、总 token（-16.2%）和单通过成本（-11.3%）上**全面反超重型 `omp 19.4.8`**，验证了“保留裸 `pi` 极简底盘 + 高杠杆轻量扩展”的架构路线完全成立。
2. **铁证关闭 Hashline 编辑改造（方向 6）**：在完全相同的 `dfmodel` 模型上，`omp` 的 Hashline 编辑报错率高达 **`24.5%`（49 / 200）**，而采用原生 `edit` 的 `pi`（`3.9%`，2 / 51）、`pi-ext`（`5.7%`，6 / 105）和 `opencode-v2`（`0.8%`，2 / 256）全部极低。对现代后训练模型引入非标 Hashline 编辑语法不仅零收益，反而显著抬高重试噪音与 token 消耗。
3. **`bash` 截断率仅 `0.12%`（3 / 2420），方向 2（Head+Tail）继续保持低优**：全量 62 题中 `pi-ext` 触发 `bash` 截断仅 3 次，非当前性能或通过率瓶颈。
4. **定位出 `pi-ext` 均耗时偏高（588.5s vs 523.6s）的真实根因——收尾过度重复验证**：
   - `pi-ext` 共触发 7 次 `AgentTimeoutError`（`omp` 仅 1 次），但逐题审计末 3 轮日志发现：**零进程挂死或扩展卡死，且其中 5 题（`make-doom-for-mips`、`schemelike-metacircular-eval`、`sam-cell-seg`、`rstan-to-pystan`、`vpp-loss-divergence`）实际上在超时前就已经写出了正确解并通过校验**，只是仍在反复重跑慢速全套验证（如 `sam-cell-seg` 第 116 轮仍在 `timeout 1200 python convert_masks.py`）直到撞墙；
   - 另 2 题（`chess-best-move`、`gcode-to-text`）则在 900s 窗口内因过多细碎探测耗时超窗而丢分。
   - 这提示了一条低成本的后续微调线索：在 `APPEND_SYSTEM.md` 保持“改后必须验证”的同时，可酌情提示“核心验收验证通过后即收尾，避免对耗时验证重复全量复跑”。
5. **TB4 长难题（全员 11.8%–17.6%）已触及单轮 `--print` 天花板**：四组在 17 道 TB4 题上均仅过 2–3 题（且单轮模式下 `pi-ext` 仅主动调用 2 次 `subagent(reviewer)`）。下一步真正高杠杆的演进不再是继续堆单轮工具，而是按方向 9 投入日常长驻实战（`/goal` + `async-bash` + `/plan` + 重构后的 `/skill:implementation-review-loop`），以及用第二主力模型做跨模型泛化抽测。

---

## 5. 全量 62 题逐题对比矩阵

> 标注说明：`PASS (Xs)*` 表示 Agent 运行触及超时上限（`AgentTimeoutError`），但此时已产出正确解并完整通过官方 Verifier 验收；`TIMEOUT` 表示超时且未通过；`V-TIMEOUT` 表示 Verifier 自身运行超时。

| # | 题目 | 分层 / 内存 | `qoder-pi-ext` | `qoder-omp` | `qoder-pi` | `qoder-opencode-v2` |
| :---: | :--- | :---: | :---: | :---: | :---: | :---: |
| 1 | `adaptive-rejection-sampler` | TB2 / 2G | PASS (873s) | PASS (540s) | PASS (900s)* | PASS (764s) |
| 2 | `batched-eval-parity` | TB4 / 4G | FAIL (545s) | FAIL (879s) | FAIL (888s) | FAIL (1140s) |
| 3 | `bun-sourcemap-leak` | TB4 / 4G | FAIL (309s) | FAIL (429s) | FAIL (456s) | FAIL (207s) |
| 4 | `caffe-cifar-10` | TB2 / 8G | PASS (1734s) | PASS (1089s) | TIMEOUT (2400s) | PASS (1999s) |
| 5 | `cancel-async-tasks` | TB2 / 2G | PASS (280s) | PASS (131s) | PASS (134s) | PASS (120s) |
| 6 | `cargo-flight-dispatch` | TB4 / 4G | FAIL (477s) | FAIL (468s) | FAIL (354s) | FAIL (361s) |
| 7 | `chess-best-move` | TB2 / 2G | TIMEOUT (900s) | PASS (203s) | PASS (248s) | PASS (98s) |
| 8 | `circuit-fibsqrt` | TB2 / 2G | PASS (365s) | PASS (462s) | PASS (199s) | PASS (264s) |
| 9 | `code-from-image` | TB2 / 2G | PASS (378s) | PASS (682s) | PASS (333s) | PASS (10s) |
| 10 | `constraints-scheduling` | TB2 / 2G | PASS (21s) | PASS (21s) | PASS (17s) | PASS (19s) |
| 11 | `dna-assembly` | TB2 / 2G | **PASS (880s)** | FAIL (536s) | FAIL (740s) | FAIL (734s) |
| 12 | `dna-insert` | TB2 / 4G | FAIL (237s) | FAIL (457s) | PASS (553s) | PASS (238s) |
| 13 | `embedding-drift-monitor` | TB4 / 4G | FAIL (1254s) | FAIL (489s) | PASS (929s) | PASS (1926s) |
| 14 | `feal-linear-cryptanalysis` | TB2 / 2G | PASS (156s) | PASS (165s) | PASS (176s) | PASS (117s) |
| 15 | `filter-js-from-html` | TB2 / 8G | V-TIMEOUT (481s) | FAIL (1282s) | FAIL (470s) | FAIL (1473s) |
| 16 | `fix-code-vulnerability` | TB2 / 2G | PASS (22s) | PASS (47s) | PASS (20s) | PASS (22s) |
| 17 | `fix-git` | TB2 / 2G | PASS (41s) | PASS (25s) | PASS (17s) | PASS (17s) |
| 18 | `fix-ocaml-gc` | TB2 / 2G | PASS (1367s) | PASS (516s) | PASS (363s) | PASS (355s) |
| 19 | `foodstuff-beta-activity` | TB4 / 4G | FAIL (305s) | FAIL (321s) | FAIL (335s) | FAIL (688s) |
| 20 | `freecad-impeller` | TB4 / 4G | FAIL (1358s) | FAIL (1818s) | TIMEOUT (2400s) | FAIL (1101s) |
| 21 | `gcode-to-text` | TB2 / 2G | TIMEOUT (900s) | **PASS (551s)** | FAIL (688s) | FAIL (359s) |
| 22 | `glycan-ms2-elucidation` | TB4 / 4G | FAIL (537s) | FAIL (720s) | FAIL (779s) | FAIL (477s) |
| 23 | `gsea-proteomics` | TB4 / 4G | FAIL (684s) | FAIL (616s) | FAIL (346s) | FAIL (1024s) |
| 24 | `hf-model-inference` | TB2 / 2G | PASS (77s) | PASS (80s) | PASS (68s) | PASS (70s) |
| 25 | `html-js-filter` | TB4 / 8G | FAIL (1097s) | **PASS (1809s)** | FAIL (1213s) | FAIL (1540s) |
| 26 | `install-windows-3.11` | TB2 / 4G | PASS (1678s) | PASS (1166s) | TIMEOUT (2400s) | PASS (751s) |
| 27 | `intrastat-meldung` | TB4 / 8G | FAIL (311s) | FAIL (393s) | FAIL (314s) | FAIL (573s) |
| 28 | `kv-store-grpc` | TB2 / 2G | PASS (36s) | PASS (40s) | PASS (33s) | PASS (34s) |
| 29 | `large-scale-text-editing` | TB2 / 2G | FAIL (75s) | **PASS (1092s)** | FAIL (40s) | FAIL (42s) |
| 30 | `log-summary-date-ranges` | TB2 / 2G | PASS (15s) | PASS (16s) | PASS (12s) | PASS (14s) |
| 31 | `mailman` | TB2 / 2G | PASS (521s) | V-TIMEOUT (266s) | PASS (704s) | PASS (394s) |
| 32 | `make-doom-for-mips` | TB2 / 2G | PASS (900s)* | TIMEOUT (900s) | PASS (900s)* | TIMEOUT (900s) |
| 33 | `merge-diff-arc-agi-task` | TB2 / 4G | PASS (82s) | PASS (113s) | PASS (147s) | PASS (93s) |
| 34 | `model-extraction-relu-logits` | TB2 / 2G | PASS (222s) | FAIL (406s) | PASS (566s) | FAIL (162s) |
| 35 | `mteb-leaderboard` | TB2 / 8G | PASS (735s) | PASS (748s) | PASS (479s) | PASS (574s) |
| 36 | `music-harmony` | TB4 / 4G | FAIL (1526s) | FAIL (2201s) | FAIL (1751s) | FAIL (1691s) |
| 37 | `mvcc-lsm-compaction` | TB4 / 4G | PASS (415s) | PASS (222s) | PASS (169s) | FAIL (96s) |
| 38 | `nginx-request-logging` | TB2 / 2G | PASS (27s) | PASS (32s) | PASS (26s) | PASS (36s) |
| 39 | `ontology-kg-querying` | TB4 / 4G | FAIL (1053s) | FAIL (501s) | FAIL (435s) | FAIL (549s) |
| 40 | `openssl-selfsigned-cert` | TB2 / 2G | PASS (37s) | PASS (47s) | PASS (22s) | PASS (30s) |
| 41 | `path-tracing-reverse` | TB2 / 2G | PASS (324s) | PASS (395s) | PASS (511s) | PASS (307s) |
| 42 | `polyglot-c-py` | TB2 / 2G | PASS (123s) | PASS (156s) | PASS (126s) | PASS (143s) |
| 43 | `polyglot-rust-c` | TB2 / 2G | PASS (156s) | PASS (86s) | PASS (63s) | PASS (82s) |
| 44 | `portfolio-optimization` | TB2 / 4G | PASS (151s) | PASS (109s) | PASS (264s) | PASS (142s) |
| 45 | `prove-plus-comm` | TB2 / 2G | PASS (10s) | PASS (37s) | PASS (26s) | PASS (11s) |
| 46 | `pypi-server` | TB2 / 2G | PASS (43s) | PASS (46s) | PASS (59s) | PASS (900s)* |
| 47 | `pytorch-model-cli` | TB2 / 2G | **PASS (147s)** | FAIL (169s) | FAIL (137s) | FAIL (202s) |
| 48 | `pytorch-model-recovery` | TB2 / 2G | PASS (221s) | PASS (80s) | PASS (98s) | PASS (82s) |
| 49 | `regex-log` | TB2 / 2G | PASS (112s) | PASS (372s) | PASS (109s) | PASS (128s) |
| 50 | `roy-polymorph-cn` | TB4 / 4G | FAIL (264s) | FAIL (488s) | FAIL (726s) | FAIL (651s) |
| 51 | `rstan-to-pystan` | TB2 / 8G | PASS (1800s)* | PASS (472s) | PASS (370s) | PASS (546s) |
| 52 | `sam-cell-seg` | TB2 / 4G | PASS (2400s)* | PASS (1917s) | PASS (1668s) | PASS (1916s) |
| 53 | `schemelike-metacircular-eval` | TB2 / 2G | PASS (2400s)* | PASS (528s) | PASS (1090s) | PASS (668s) |
| 54 | `session-window-debug` | TB4 / 4G | FAIL (394s) | FAIL (503s) | FAIL (392s) | FAIL (576s) |
| 55 | `sparql-university` | TB2 / 2G | PASS (246s) | PASS (75s) | PASS (62s) | PASS (84s) |
| 56 | `sqlite-db-truncate` | TB2 / 2G | PASS (56s) | PASS (49s) | PASS (127s) | PASS (79s) |
| 57 | `sqlite-with-gcov` | TB2 / 2G | PASS (98s) | PASS (168s) | PASS (141s) | PASS (82s) |
| 58 | `tune-mjcf` | TB2 / 2G | PASS (283s) | PASS (429s) | PASS (363s) | PASS (488s) |
| 59 | `video-processing` | TB2 / 2G | PASS (1498s) | PASS (888s) | FAIL (443s) | TIMEOUT (2400s) |
| 60 | `vpp-loss-divergence` | TB4 / 8G | PASS (2400s)* | PASS (2008s) | TIMEOUT (2400s) | TIMEOUT (2400s) |
| 61 | `vulnerable-secret` | TB2 / 2G | PASS (17s) | PASS (16s) | PASS (12s) | PASS (22s) |
| 62 | `wal-recovery-ordering` | TB4 / 4G | PASS (436s) | FAIL (213s) | PASS (247s) | PASS (474s) |
