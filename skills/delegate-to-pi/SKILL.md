---
name: delegate-to-pi
description: 仅在用户显式调用 delegate-to-pi 时使用。将任务委派给本地 Pi TUI 或接管已有任务。不得根据任务类型、复杂度或耗时自动启用。
disable-model-invocation: true
---

# 委派任务到本地 Pi TUI

仅在用户显式调用本 Skill 时启动，例如在 Codex 输入 `$delegate-to-pi`、在 Antigravity 输入 `/delegate-to-pi`，或从菜单选用。仅提及 Pi、讨论本 Skill 或描述开发任务时，不启动委派。已授权任务的等待、验收和定向修复沿用本次调用。

**优先使用 `pi-bridge` CLI，MCP 可选。严禁在 Pi 内部递归调用本 Skill。**

## 1. 适用范围与红线

- **适合使用**：已有明确方案的编码实现、已确认根因的定向修复、测试与回归、有具体命令与产物的长实验，以及已有 Pi 任务的进度查询、恢复、接管与取消。
- **不应默认委派**：普通咨询、需求未明、架构决策与方案设计、最终独立验收、用户要求由当前模型亲自完成的工作。用户已明确要求委派且无实质阻塞时直接执行，无需重复确认。
- **严格禁止**：自动启动新 Pi 或无头模式、自动创建 `tmux` 或 `tmux send-keys`、向同一 Bridge 并发派活、擅自取消其他运行中任务、任务状态未知时重复提交。

## 2. 选择通道与目标

使用已安装的 `pi-bridge` 或安装目录下 `bridge/cli.ts` 的绝对路径。若派发前已知 CLI 缺失、无权访问 Socket 或宿主无法执行，可全程使用已注册的 MCP。不要反复尝试已知不可用的通道。

| 操作 | 默认 CLI | 备用 MCP |
| --- | --- | --- |
| 发现窗口 | `pi-bridge list --cwd "$project_dir"` | `pi_list(cwd=project_dir)` |
| 新建任务 | `pi-bridge start --stdin --target "$bridge_id"` | `pi_start(task, target=bridgeId)` |
| 等待结果 | `pi-bridge wait "$task_id" --target "$bridge_id"` | `pi_wait(taskId, target=bridgeId, timeoutSec=45)` |
| 取消任务 | `pi-bridge cancel "$task_id" --target "$bridge_id"` | `pi_cancel(taskId, target=bridgeId)` |

- **已有任务**：用可信的原 `bridgeId` 和 `taskId` 直接查询、等待或取消，不重新选窗或派发。仅查进度时为 CLI `wait` 加 `--timeout 1`（MCP 用 `timeoutSec=1`），返回快照即可。
- **新任务**：先用项目绝对路径列出窗口，按以下优先级选定目标，后续显式传 `bridgeId`。
  1. 用户明确指定 `bridgeId` → 严格使用该目标；
  2. 当前任务已有绑定 `bridgeId`（定向打回或同窗口续做）→ 沿用原目标；
  3. 用户指定窗口名称 → 在项目内精确匹配，唯一命中后绑定实际 `bridgeId`，重名时列出候选让用户选择。
  4. 无指定且无绑定 → 仅当项目 `cwd` 下恰好有一个在线窗口且该窗口空闲时自动选择。多个窗口在线时，即使只有一个空闲，也要列出候选让用户选择。
- **离线、忙碌与权限边界**：
  - 指定目标离线、冲突或不存在时不自动切换其他窗口；`busy: true` 仅阻止新任务启动（不抢占、不取消、不改派），不影响已有任务查询或取消。
  - 仅在查询成功且无在线匹配时提示在对应 Pi 执行 `/bridge on`；遇到 `BRIDGE_PERMISSION_DENIED` / `EPERM` / `EACCES` 须明确说明权限受限，不得误报 Pi 未启动。
- **记录基线（仅新开发/修复任务）**：Git 仓库执行 `git rev-parse HEAD`、`git status --short`、`git diff --stat`、`git diff --cached --stat`，记录委派前 `HEAD`、原有修改/暂存、项目路径与 `bridgeId`（不新建分支或 worktree）；非 Git 或纯实验记录输入配置与预期产物。

## 3. 选择工作流并构造任务

委派方在派发前选择工作流。用户指定工作流、要求普通执行或给出 `/goal` 等命令时，遵从用户选择。其余情况按本次实际委派范围判断，无需另行确认。

| 本次任务 | Pi 任务正文开头 |
| --- | --- |
| 简单修改、文档调整、小型修复、单独跑测试或长实验 | 直接写任务，不加 Skill 前缀 |
| 需要独立评审的功能实现、复杂修复或重构 | `/skill:implementation-review-loop` |
| 按明确方案交付多个可分别验收的阶段 | `/skill:implement-plan-iterations`，写清阶段顺序和停止点 |

CLI 和 MCP 都把选定的命令放在任务正文最前面，后接空格和任务说明。多阶段工作流已包含逐阶段评审，只写一个前缀。定向打回按本次修复范围重新判断，避免重跑整份方案。

若已知目标 Pi 缺少所需 Skill，自动选择的工作流可改用普通任务并写明评审与验收要求。用户明确指定的工作流不可静默替换。

任务正文须自包含（目标、方案/文档、目标文件、改动范围与禁区、验收命令、通过标准、Git 策略、返回要求），不依赖未传入的聊天上下文。

- **Git 策略优先级**：用户本次明确要求 > 目标项目规范（如 `AGENTS.md`）> 所选工作流 > 默认规则。
  - **正常实现 / 定向修复**：默认允许 Pi 在验证通过后自主创建本地提交，多阶段默认每阶段一次。在正文中写明是否提交和提交粒度。
  - **特殊类型与限制**：探索性实验默认不提交临时脚本、日志与数据；只读任务严禁修改与提交；用户要求暂不提交时必须遵守。
  - **提交范围与纪律**：保留原有工作区修改与暂存，仅提交本任务改动并在提交前核对 diff；无法安全分离用户已有修改时报告冲突。
  - **提交规范与历史保护**：使用 Conventional Commits、守 `.gitignore`、不提交验证失败的修改与空提交、不擅自 `amend`/`reset`/`rebase`；**未经明确授权严禁 `git push`**；本地提交不代表已通过外部独立验收。
- **长实验 Bash 超时**：仅在预计存在超 10 分钟实验时，提醒 `pi-kit` `bash` 默认硬超时为 **600s**，并在正文要求传足 `timeout`（如 `timeout=3600`），注意区分 Bash 执行超时、MCP `pi_wait` 超时与外部宿主超时。

## 4. 派发一次，自动等到终态

1. **分开执行 `start` 和 `wait`**，避免 `run` 等待中断时丢失任务 ID。用 `--stdin` 或 `--task-file <路径>` 传入完整任务正文。派发成功后立即记录返回的 `bridgeId` 和 `taskId`，长任务可在进度消息中附上两个 ID 以便恢复。
2. **只有确认 CLI 未发出请求时才能改用 MCP 派发。** 若任一端可能已发出请求但未收到可信 `taskId`，只查原窗口辅助核实，不凭 `activeTaskId` 认领，不自动重发。无法确认时报告状态未知。遇到 `BUSY` 等明确拒绝，报告原因，不换通道重试。
3. CLI 可用时**直接执行不带超时的 `wait`**。优先使用可回收结果的后台执行，宿主返回进程句柄时继续等同一进程。不要启动孤立进程、重复开 `wait` 或设置过短的宿主超时。
4. CLI 不可用、宿主无法持续等待，或等待因权限、断连等中断且没有任务结果时，**用原来的两个 ID 调用 MCP `pi_wait`**，绝不重新派发。返回 `running` 就继续长轮询，长实验也可用宿主定时唤醒查询，结束时清理定时器。若未注册 MCP，通道恢复后可用原 ID 继续 CLI `wait`。无可用通道时按第 5 节处理。

## 5. 终态、取消与独立验收

- **状态判读**：检查 CLI 标准输出或 MCP 结果 JSON 中的 `status`。`running` 继续等，`cancelling` 等待结算，`completed` 进入独立验收。CLI `wait` 返回 `failed` 或 `cancelled` 时退出码为 1，仍是任务终态。失败时核查错误及已有成果，再决定是否修复。取消后不自动重启。
- **断开恢复**：优先用原 `bridgeId` 和 `taskId` 恢复等待（Pi 缓存最近 20 条终态）。若原窗口持续不可达、确认任务记录已不存在或所有通道均无法恢复查询，停止自动等待并清理定时器，报告状态未知并附上这两个 ID，不自动重发任务。
- **取消语义**：仅在用户明确要求且任务归属清楚时，按第 2 节取消指定任务并确认终态。TUI `Esc` 不保证清理所有后台 Bash，必要时确认残留。
- **强模型独立验收**：不得仅凭 Pi 汇报、reviewer 结论、`changedFiles` 或工作区干净判定通过。Pi 已提交时（`changedFiles` 可能为空）按 `<baseline>..HEAD` 检查 `git log`、`git diff --stat`、`git diff`、`git status` 并结合 commit hash 确认归属；未提交或混合状态同步查未暂存、已暂存与未跟踪文件并剥离用户原有修改；按风险亲跑关键测试或核查实验产物。
- **定向打回与止损**：发现问题携具体证据、文件位置、修法建议与回归标准发往**原 `bridgeId`**（记录新 `taskId`）；前轮已提交时修复优先新建独立提交。**同一问题连续打回 2 次仍未解决，由外部强模型在原授权范围内直接接手**（新独立问题另计）。

## 6. 委派示例

```text
目标：为 src/parser.ts 新增空输入守卫并补齐单测。
范围与约束：仅修改 src/parser.ts 与 tests/parser.test.ts，不改动对外签名。
验收：运行 npm run typecheck && node --test tests/parser.test.ts 全绿。
Git：验证通过后仅暂存上述文件，按 Conventional Commits 创建本地提交，不执行 git push。
返回：汇报提交 hash、diff 摘要及实际执行的命令与结果。
```
