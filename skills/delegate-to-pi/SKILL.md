---
name: delegate-to-pi
description: 将明确的代码实现、定向修复、测试或长时间实验委派给本地活跃的 Pi TUI，并自动等待完成、独立验收与按需打回修复。
disable-model-invocation: true
---

# 委派任务到本地 Pi TUI

本 Skill 仅面向外部强模型编排器（Antigravity / Codex），通过 `pi-bridge` MCP 与 CLI 将任务委派给本地正在运行的 Pi TUI。**严禁在 Pi 内部递归调用本 Skill**。

## 1. 适用范围与红线

- **适合委派**：已有明确方案的编码实现、已确认根因的定向修复、测试与回归、有具体命令与产物要求的长耗时实验、可明确定义验收条件的工程任务。
- **不应默认委派**：需求未明、架构决策与复杂方案设计、最终独立验收、用户要求由当前模型亲自完成的工作。用户已明确要求委派且无实质阻塞时直接执行。
- **严格禁止**：自动启动新 Pi 进程或无头模式、自动创建 `tmux` 会话或 `tmux send-keys`、向同一 Bridge 并发派活、擅自取消其他运行中任务、任务状态未知时重复提交。

## 2. 发现目标与记录基线

1. 调用 `pi_list(cwd=<项目绝对路径>)` 查找在线 Pi：
   - 无匹配：明确提示用户在目标目录的 Pi TUI 中执行 `/bridge on`。
   - 唯一匹配：直接使用；多窗口匹配时优先用用户已指定或本任务已绑定的目标，否则列出候选并询问，**不得按顺序猜测**。
   - 目标 `busy: true`：不抢占、不取消、不擅自切换窗口。
2. Git 项目委派前记录基线（不建额外分支/worktree）：
   `git rev-parse HEAD`、`git status --short`、`git diff --stat`、`git diff --cached --stat`。
   记下委派前 `HEAD`、原有修改/暂存状态、项目路径与目标 `bridgeId`。非 Git 或纯实验记录输入配置与预期产物。

## 3. 构造自包含任务与 Git 策略

任务正文必须自包含（目标、方案/文档路径、目标文件、改动范围与禁区、验收命令、通过标准、Git 策略、返回要求），不依赖未传入 Pi 的聊天上下文。

- **Git 提交策略优先级**：用户对本任务的明确要求 > 目标项目规范（如 `AGENTS.md`）> 显式选用的工作流 > 以下默认规则：
  - **正常实现 / 定向修复**：默认允许 Pi 在验证通过且无有效阻塞问题后**自主创建本地提交**，无需额外询问；简单修改直接委派，不强制套用多轮评审。
  - **显式工作流**：用户明确选择时写入正文——较复杂单次实现可用 `/skill:implementation-review-loop ...`（需提交则写明提交要求）；明确多阶段方案可用 `/skill:implement-plan-iterations ...` 并限定阶段范围与停止边界。未选用特定 Skill 时，普通委派同样可要求 Pi 按项目规范完成本地提交。
  - **探索性实验**：默认不提交临时脚本、日志与数据；**只读调研/评审**严格不修改、不提交。
  - **提交底线**：保留用户原有修改与暂存、仅提交本任务改动、提交前核对完整 diff、使用 Conventional Commits、守 `.gitignore`、不提交密钥与临时产物、验证失败不得提交、不建空提交、**未经明确授权严禁 `git push`**、不擅自 `amend`/`reset`/`rebase`；仅当改动与用户原有修改无法安全分离时汇报冲突；若用户要求暂不提交须严格遵循。Pi 本地提交完成不代表已通过外部独立验收。
- **长实验 Bash 超时**：`pi-kit` 的 `bash` 默认硬超时为 **600s（10 分钟）**。预计超 10 分钟的实验必须在正文明确要求 Pi 传足 `timeout`（如“本实验预计运行 40 分钟，调用 `bash` 时显式设置 `timeout=3600`”），并区分 Bash 执行硬超时、MCP `pi_wait` 超时与外部宿主超时。

## 4. 启动与全自动等待

1. 调用 `pi_start(task, target=bridgeId)`，保存返回的 `bridgeId` 与 `taskId`（勿混淆两者）；后续所有 `pi_wait`、`pi_cancel`、CLI 接管与打回修复**一律显式传原 `bridgeId`**。
2. 按以下四层自动等待直至终态（不高频轮询、不要求用户手动推进、不重复提交）：
   1. **MCP 长轮询**：调用 `pi_wait(taskId, target=bridgeId, timeoutSec=45)`，若为 `running` 最多连续 3 次。
   2. **后台 CLI 接管**：第 3 次仍 `running`，且宿主支持可收回结果的后台终端并可访问对应 Unix Socket 时，后台执行 `pi-bridge wait <taskId> --target <bridgeId>`（不在 PATH 时用 `node /path/to/pi-extension/bridge/cli.ts wait <taskId> --target <bridgeId>`）；不重调 `pi_start`/`run`，不设不必要短超时，不启无法回收结果的孤立命令。
   3. **宿主定时唤醒**：后台 CLI 不可用或受沙箱限制、但宿主支持定时器时，每 3–5 分钟定时调 `pi_wait(taskId, target=bridgeId, timeoutSec=45)`，取得终态后立即清理定时器。
   4. **继续 MCP 等待**：以上均不可用时继续通过 `pi_wait` 长轮询直至终态。

## 5. 终态、取消与断开恢复

- 状态处理：`running` 继续等待；`completed` 进入独立验收；`failed` 检查错误与产物决定是否修复；`cancelled` 尊重中断不自动重启；`cancelling` 等待结算。
- 仅用户明确要求取消时调 `pi_cancel(taskId, target=bridgeId)` 并确认终态（不误清人工后台 Bash）。注意：TUI `Esc` 中断不强杀后台 Bash，`pi_cancel` 会清理委派自有后台。
- 结果判读：MCP 调用 `isError: false` 不代表任务成功，必须检查返回 JSON 的 `status`；CLI `wait` 非零退出码时仍需读取 `stdout` 完整 JSON 区分任务 `failed`/`cancelled` 与连接错误。
- 断开恢复：MCP 重启或 CLI 退出不影响远端任务，优先凭原 `taskId` + `bridgeId` 恢复 `wait`（利用 Pi 端最近 20 条终态缓存）；彻底失联时明确报告状态未知及保留的身份信息，绝不盲目重发。

## 6. 强模型独立验收与定向打回

收到 `completed` 后**必须亲自核查真实结果**，不得仅凭 Pi 自述、reviewer 结论、`finalSummary`、`changedFiles` 或工作区干净判定通过。

- **Pi 已本地提交**（此时 `changedFiles` 可能为空，切勿误判无改动）：基于委派前 `baseline` 执行 `git log --oneline <baseline>..HEAD`、`git diff --stat <baseline>..HEAD`、`git diff <baseline>..HEAD`、`git status --short`（必要时 `git show`），结合返回 commit hash 区分归属，核查提交粒度、需求覆盖、多余改动与代码质量。
- **Pi 未提交或混合状态**：同时检查 `git status --short`、`git diff`、`git diff --cached` 与未跟踪文件，对照委派前状态剥离用户原有修改。
- **独立验证**：按改动风险亲跑关键测试/回归/入口或核查实验产物；修复任务必先确认原失败反例已解决。
- **定向打回与止损**：发现问题时给出具体证据、文件与行号、建议修法及回归标准，发往**原 `bridgeId`**（记录新 `taskId`）；前轮已提交时修复优先新建独立提交。**同一问题连续打回 2 次仍未收敛，由外部强模型直接接手**（新独立问题另计）。

## 7. 委派任务示例

```text
目标：为 src/parser.ts 新增空输入守卫并补齐单测。
范围与约束：仅修改 src/parser.ts 与 tests/parser.test.ts，不改动对外签名；若跑长实验（>10 分钟）调用 bash 显式设 timeout=3600。
验收：运行 npm run typecheck && node --test tests/parser.test.ts 全绿。
Git：验证通过后仅暂存上述文件，按 Conventional Commits 创建本地提交，不执行 git push。
返回：汇报提交 hash、diff 摘要及实际执行的命令与结果。
```
