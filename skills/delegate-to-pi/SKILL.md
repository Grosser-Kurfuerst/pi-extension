---
name: delegate-to-pi
description: 当需要将明确的代码实现、修复、回归或长实验委派给本地活跃的 Pi TUI，或查询、恢复和接管已有 Pi 委派任务时使用。负责目标选择、自动等待、独立验收与定向修复。
disable-model-invocation: true
---

# 委派任务到本地 Pi TUI

本 Skill 面向外部强模型编排器（Antigravity / Codex），通过 `pi-bridge` MCP 与 CLI 协作本地活跃 Pi TUI。**严禁在 Pi 内部递归调用本 Skill**。

## 1. 适用范围与红线

- **适合使用**：已有明确方案的编码实现、已确认根因的定向修复、测试与回归、有具体命令与产物的长实验，以及已有 Pi 任务的进度查询、恢复、接管与取消。
- **不应默认委派**：普通咨询、需求未明、架构决策与方案设计、最终独立验收、用户要求由当前模型亲自完成的工作。用户已明确要求委派且无实质阻塞时直接执行，无需重复确认。
- **严格禁止**：自动启动新 Pi 或无头模式、自动创建 `tmux` 或 `tmux send-keys`、向同一 Bridge 并发派活、擅自取消其他运行中任务、任务状态未知时重复提交。

## 2. 区分已有任务与新任务，确定目标与基线

- **已有任务（查询进度 / 继续等待 / 恢复 / 接管 / 取消）**：
  - 已有可信 `bridgeId` + `taskId` 时，直接用原身份调用 `pi_wait` 或 `pi_cancel`；**绝不重新 `pi_start`**，不因目标 `busy` 拒绝查询或取消，也不因其他窗口空闲换窗。
  - 仅查进度时可用短等待（如 `pi_wait(taskId, target=bridgeId, timeoutSec=1)`）返回快照即可；用户要求继续等待或接管时才进入第 4 节完整等待。
- **新任务目标选择优先级**（先调用 `pi_list(cwd=<项目绝对路径>)`）：
  1. 用户明确指定 `bridgeId` → 严格使用该目标；
  2. 当前任务已有绑定 `bridgeId`（定向打回或同窗口续做）→ 沿用原目标；
  3. 用户指定窗口名称 → 在项目内精确匹配，唯一命中后绑定实际 `bridgeId`，重名时列出候选让用户选择。
  4. 无指定且无绑定 → 仅当项目 `cwd` 下恰好有一个在线窗口且该窗口空闲时自动选择。多个窗口在线时，即使只有一个空闲，也要列出候选让用户选择。
- **离线、忙碌与权限边界**：
  - 指定目标离线、冲突或不存在时不自动切换其他窗口；`busy: true` 仅阻止新任务启动（不抢占、不取消、不改派），不影响已有任务查询或取消。
  - 仅在查询成功且无在线匹配时提示在对应 Pi 执行 `/bridge on`；遇到 `BRIDGE_PERMISSION_DENIED` / `EPERM` / `EACCES` 须明确说明权限受限，不得误报 Pi 未启动。
- **记录基线（仅新开发/修复任务）**：Git 仓库执行 `git rev-parse HEAD`、`git status --short`、`git diff --stat`、`git diff --cached --stat`，记录委派前 `HEAD`、原有修改/暂存、项目路径与 `bridgeId`（不新建分支或 worktree）；非 Git 或纯实验记录输入配置与预期产物。

## 3. 构造自包含任务与 Git 策略

任务正文须自包含（目标、方案/文档、目标文件、改动范围与禁区、验收命令、通过标准、Git 策略、返回要求），不依赖未传入的聊天上下文。

- **Git 策略优先级**：用户本次明确要求 > 目标项目规范（如 `AGENTS.md`）> 显式选用的工作流 > 默认规则：
  - **正常实现 / 定向修复**：默认允许 Pi 在验证通过后**自主创建本地提交**，无需额外询问；简单修改直接委派，未选用专用 Skill 时普通任务同样允许按项目规范本地提交。
  - **显式工作流**：仅在用户明确选择时写入 `/skill:implementation-review-loop`（需提交则写明提交要求）或 `/skill:implement-plan-iterations`（明确阶段范围与停止边界）。
  - **特殊类型与限制**：探索性实验默认不提交临时脚本、日志与数据；只读任务严禁修改与提交；用户要求暂不提交时必须遵守。
  - **提交范围与纪律**：保留原有工作区修改与暂存，仅提交本任务改动并在提交前核对 diff；无法安全分离用户已有修改时报告冲突。
  - **提交规范与历史保护**：使用 Conventional Commits、守 `.gitignore`、不提交验证失败的修改与空提交、不擅自 `amend`/`reset`/`rebase`；**未经明确授权严禁 `git push`**；本地提交不代表已通过外部独立验收。
- **长实验 Bash 超时**：仅在预计存在超 10 分钟实验时，提醒 `pi-kit` `bash` 默认硬超时为 **600s**，并在正文要求传足 `timeout`（如 `timeout=3600`），注意区分 Bash 执行超时、MCP `pi_wait` 超时与外部宿主超时。

## 4. 启动任务与四层自动等待

- **启动与身份保存**：调用 `pi_start(task, target=bridgeId)`，成功后立即保存 `bridgeId` 与 `taskId`（长任务可在简短进度同步中保留两者便于新对话恢复，不建持久化任务文件）。
- **响应丢失保护**：若 `pi_start` 已发出但响应丢失未得可信 `taskId`，**严禁自动重发 `pi_start`**；可查原窗口状态辅助排查，但不得仅凭 `activeTaskId` 自动认领未知任务，无法确认归属时明确报告状态未知。
- **四层自动等待**（3 次 × 45s 是切换条件而非总时长上限；全程显式传原 `bridgeId`，不高频轮询、不重复提交）：
  1. **MCP 长轮询**：`pi_wait(taskId, target=bridgeId, timeoutSec=45)`，若为 `running` 最多连续 3 次。
  2. **后台 CLI 接管**：第 3 次仍 `running` 且宿主支持可回收结果的后台执行时，运行 `pi-bridge wait "$task_id" --target "$bridge_id"`（或 `node /path/to/pi-extension/bridge/cli.ts wait ...`）；禁止重发 `pi_start`/`run`、禁止启无法回收结果的孤立进程或设明显短于预期时长的外部硬超时。
     - **结果判读**：`stdout` 含有效任务 JSON 时按 `status` 处理（`running` 继续等；`failed`/`cancelled` 且退出码 1 属真实任务终态）。
     - **权限与通道失败降级**：若 `stdout` 无任务结果且 `stderr` 含 `BRIDGE_PERMISSION_DENIED` / `EPERM` / `EACCES`、连接失败或终端中断，属客户端通道失败——**不得误判 Pi 离线、任务失败或重启任务**，不再重复尝试同一不可用 CLI 路径，改用原身份走第 3 层或第 4 层继续等待。
  3. **宿主定时唤醒**：宿主支持定时唤醒时，每 3–5 分钟用原身份调用 `pi_wait(..., timeoutSec=45)`，终态后及时清理定时器。
  4. **继续 MCP 等待**：后台 CLI 与定时唤醒均不可用时，继续通过 MCP `pi_wait` 长轮询直至终态。

## 5. 终态、取消与独立验收

- **状态判读**：MCP `isError: false` 仍须检查返回 JSON 的 `status`。`running` 继续等，`cancelling` 等待结算，`completed` 进入独立验收。`failed` 时核查错误及已有提交、改动或产物，再决定是否修复。`cancelled` 时尊重中断，不自动重启，必要时核查部分成果。
- **断开恢复**：优先用原 `bridgeId` 和 `taskId` 恢复等待（Pi 缓存最近 20 条终态）。若原窗口持续不可达、确认任务记录已不存在或所有通道均无法恢复查询，停止自动等待并清理定时器，报告状态未知并附上这两个 ID，不自动重发任务。
- **取消语义**：仅用户明确要求取消时对明确归属的委派任务调 `pi_cancel(taskId, target=bridgeId)` 并确认终态，避免误伤人工后台任务；TUI `Esc` 不保证清理所有后台 Bash，必要时确认残留。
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
