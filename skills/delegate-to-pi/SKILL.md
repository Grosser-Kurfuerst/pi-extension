---
name: delegate-to-pi
description: 仅在用户显式调用 delegate-to-pi 时使用。将任务委派给本地 Pi TUI 或接管已有任务。不得根据任务类型、复杂度或耗时自动启用。
disable-model-invocation: true
---

# 委派任务到本地 Pi TUI

用户可在 Codex 输入 `$delegate-to-pi`、在 Antigravity 输入 `/delegate-to-pi` 或从菜单选用。仅提及 Pi 或讨论本 Skill 不触发委派。授权范围内的后续批次、恢复和修复无需重复确认。

将明确的实现、修复、测试或实验交给已有 Pi 窗口。委派方负责澄清需求、设计决策、独立验收和用户指定亲自完成的工作。禁止在 Pi 内递归委派、自动启动新 Pi 或无头模式、创建 tmux 会话或使用 `tmux send-keys`。

## 1. 选择窗口或接管已有任务

优先用已安装的 `pi-bridge` 或安装目录下 `bridge/cli.ts` 的绝对路径。派发前已知 CLI 缺失、无权限或宿主无法执行时，可全程用已注册的 MCP。

| 操作 | 默认 CLI | 备用 MCP |
| --- | --- | --- |
| 发现窗口 | `pi-bridge list --cwd "$project_dir"` | `pi_list(cwd=project_dir)` |
| 新建任务 | `pi-bridge start --stdin --target "$bridge_id"` | `pi_start(task, target=bridgeId)` |
| 等待结果 | `pi-bridge wait "$task_id" --target "$bridge_id"` | `pi_wait(taskId, target=bridgeId, timeoutSec=45)` |
| 取消任务 | `pi-bridge cancel "$task_id" --target "$bridge_id"` | `pi_cancel(taskId, target=bridgeId)` |

- **已有任务**用可信的原 `bridgeId` 和 `taskId` 直接等待或取消，不重新选窗或派发。仅查进度时给 `wait` 加 `--timeout 1`（MCP 用 `timeoutSec=1`），返回快照即可。
- **新任务**按项目绝对路径列出窗口。优先使用用户指定的 ID，其次沿用已有绑定，再按指定名称在项目内精确匹配。重名时列出候选让用户选择。
- 无指定且无绑定时，只有项目内恰好一个窗口在线且空闲才自动选择。多个窗口在线时，即使只有一个空闲，也要列出候选让用户选择。
- 后续显式传选定的 `bridgeId`。目标离线、不存在或冲突时不换窗。`busy: true` 只阻止新任务，不抢占、不并发派发。
- 遇到 `BRIDGE_PERMISSION_DENIED`、`EPERM` 或 `EACCES` 报告权限受限。仅在查询成功且无在线匹配时提示用户在对应 Pi 执行 `/bridge on`。

## 2. 分批并选择工作流

续做前先核对已有成果和正在执行的任务。按方案顺序、依赖和风险划分批次，简述理由。低风险或共同交付一项功能的相邻阶段可合并。关键接口、并发和生命周期改动宜单独验收。若前序结果决定后续设计，先验收再继续。**不得跨越用户或方案指定的独立验收点和停止点。**

用户指定的工作流、普通执行或 `/goal` 等命令优先。其余按本批实际范围选择，定向修复时重新判断。

| 本批范围 | Pi 任务正文开头 |
| --- | --- |
| 简单修改、文档、小型修复、单独跑测试或长实验 | 直接写任务 |
| 单个复杂阶段、需评审的功能、复杂修复或重构 | `/skill:implementation-review-loop` |
| 多个实施阶段 | `/skill:implement-plan-iterations` |

命令放在正文最前，后接空格和说明。多阶段工作流已含内部评审，只用一个前缀。若目标 Pi 缺少自动选定的 Skill，可改用普通任务并写明评审与验收要求。用户指定的工作流不可静默替换。

例如 Phase 1–3 共同交付基础功能，Phase 4 涉及并发且依赖前面的接口。两批正文分别这样开头，再补齐任务细节。

1. `/skill:implement-plan-iterations 仅按顺序实施 Phase 1–3，逐阶段验证、评审和提交，完成 Phase 3 后停止。`
2. 委派方验收通过后再发 `/skill:implementation-review-loop 仅实施 Phase 4，完成验证和评审后创建本地提交并停止。`

## 3. 记录基线并写清任务

- 保留初始基线。每批开发或修复前记录项目路径、窗口、`git rev-parse HEAD`、`git status --short`、`git diff --stat` 和 `git diff --cached --stat`，不新建分支或 worktree。非 Git 项目或纯实验记录输入配置和预期产物。
- 正文须自包含，写清目标、方案路径、前序结论、文件范围与禁区、停止点、验收命令与标准、是否提交及粒度、返回要求。多阶段要求 Pi 逐阶段实现、验证、内部评审并按约定提交，到本批结束即停。
- Git 规则优先级为用户要求 > 项目规范 > 工作流 > 默认规则。实现和修复默认由 Pi 验证通过后自主本地提交，每阶段一次。只读任务禁止修改和提交，探索实验默认不提交临时脚本、日志和数据。
- 保留原有修改与暂存，核对 diff 后仅提交本任务改动，无法分离时报告冲突。遵守 `.gitignore` 和 Conventional Commits，不提交空改动或验证失败的改动。未经明确授权不得改写历史或 `git push`。
- 实验预计超过 10 分钟时，要求为 `pi-kit` 的 `bash` 显式传足 `timeout`（默认硬超时 600s）。延长 MCP 或宿主等待不会延长 Bash 执行时间。

## 4. 每批只派发一次，等待终态

1. 每批向选定窗口派发一个任务。CLI 用 `start`，通过 `--stdin` 或 `--task-file <路径>` 传入正文，立即记录返回的 `bridgeId` 和新 `taskId`。分开执行 `start` 和 `wait`，避免 `run` 中断时丢失 ID。
2. **仅确认 CLI 未发出请求时才可转 MCP 派发。** 请求可能已发送却无可信任务 ID 时，只查原窗口辅助核实，不凭 `activeTaskId` 认领，不重发。无法确认则报告状态未知。遇到 `BUSY` 等明确拒绝，报告原因，不换通道重试。
3. CLI 直接 `wait`，不设超时。优先后台执行，宿主返回进程句柄时继续等待同一进程，不重复启动。CLI 不可用、宿主无法持续等待或断连未获结果时，用原两个 ID 调 MCP `pi_wait` 长轮询，或在通道恢复后继续 CLI 等待。长实验可定时唤醒查询，结束时清理定时器。
4. 读取结果 JSON 的 `status`。`running` 和 `cancelling` 继续等，`completed` 进入验收。CLI `wait` 对 `failed` 和 `cancelled` 退出码为 1，仍须读取结果。失败时核查错误和已有成果再决定是否修复，取消后不自动重启。
5. 仅在用户明确要求且归属清楚时取消指定任务，并确认终态。TUI `Esc` 可能留下后台 Bash，必要时检查。
6. 若原窗口持续不可达、记录已丢失（Pi 仅缓存最近 20 条终态）或无通道可恢复，清理定时器，报告状态未知并附原 `bridgeId` 和 `taskId`，禁止重发。

## 5. 委派方逐批独立验收

- 对照本批基线检查 `<baseline>..HEAD` 的 `git log`、`git diff --stat` 和 `git diff`，核对提交归属。结合 `git status` 检查未暂存、已暂存和未跟踪文件，排除原有改动。逐阶段检查范围和标准，亲跑关键验证或核查产物。Pi 汇报、内部评审、`changedFiles` 或工作区干净均不足以判定通过。
- 未通过时向原窗口定向打回，附证据、文件位置、修法建议和回归标准。前轮已提交时优先新建修复提交。**同一问题连续打回两次仍未解决，委派方在原授权内接手。** 修复后重新验收整批，包含原改动和修复。
- 通过后简报各阶段提交及验证结果，按实现质量和新风险调整剩余批次，自动继续。遇指定停止点、人工验收、取消、状态未知或未解决的阻塞时停止。
- 全部授权阶段通过后，对照初始基线检查累计改动，执行覆盖交付范围的全量回归，汇总各阶段结论、修复和未验证项。
