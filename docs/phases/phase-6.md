# 阶段 6 详细实现文档：TUI 远程委派桥（Unix Socket Bridge + MCP + CLI + 跨端 Skill）

> **开发完成，可日常使用。** `6a`–`6d` 均已实现。部分真实模型联调与人工交互仍待验收，详见[阶段 6d 验收记录](#阶段-6d-跨端-skill-与真机验收)。
> **前置依赖**：[优化 11 · 静态类型检查](../optimizations/11-static-typecheck.md) 与 [优化 12 · 整体代码质量与可维护性优化](../optimizations/12-code-quality-and-maintainability.md)（均已完成）
> **Pi 版本**覆盖 `1.11.0`（宿主 API 核验和初期验收）与 `1.12.0`（定向回归和 TUI 启动验证）。仓库依赖保留 `1.8.0`。运行环境为 Node `v24+` 和支持 Unix Domain Socket 的 Linux / macOS。
> **归属说明**：本需求是 `pi-kit` 的全新一级能力模块（打通外部强模型编排器 Antigravity / Codex 与本地活跃 Pi TUI 的双向协作），体量与[阶段 2](phase-2.md)（`subagent`）、[阶段 5](phase-5.md)（`web_search` / `web_fetch`）相当，因此归入 `docs/phases/` 作为阶段 6，而非 `docs/optimizations/` 的增量微调。

---

## 1. 背景与已确认的设计决策

### 1.1 核心目标（强模型规划验收 + 弱模型实现与跑实验）
在日常研发与长耗时实验中，用强模型（Antigravity / Codex）直接做全流程编码与实验成本较高。本阶段允许 Antigravity 与 Codex 将明确的实现方案或实验任务委派给本地正在运行的 **Pi TUI 会话**（由较便宜模型执行），并在完成后收回精简结构化摘要进行 `git diff` 与测试验收、打回修复，直到收敛。

### 1.2 讨论定稿的 6 项核心决策
1. **调用方向反转：TUI 内置 Unix Socket Bridge（实时可见、可随时接管）**
   - 不采用“后台拉起无头 `pi --mode json`”——Pi 的 `SessionManager` 不会 watch `.jsonl` 热刷 TUI，且双进程并发写同一 `.jsonl` 会互相破坏上下文（上游 Issue #4968）。
   - 改为在用户终端（含 `tmux`）正常运行的 `pi` TUI 进程内部，由扩展 `remote-bridge.ts` 监听一个本机私有 Unix Domain Socket（服务端/房东）；TUI 仍直接走进程内存与 `AgentSession` 交互，MCP Server 与 CLI 只是连接同一个 socket 的两个外部客户端。
   - 收益：原生实时流式查看输出、随时敲键盘插话或按 `Esc` 打断、零 `.jsonl` 并发冲突、零进程冷启动、打回修复热复用 Prompt Cache、原生兼容 `tmux` detach/attach。
   - 若指定目录没有在线 `pi` 会话，**直接明确报错提醒先启动 `pi`**，不做无头/自动拉起 `tmux` 兜底。
2. **CLI 与 MCP 可独立使用，Skill 优先使用 CLI**
   - 两个入口共用 `bridge/client.ts`。任务由 Pi 扩展管理，客户端退出不会取消任务。Pi 在内存中保留最近 20 条终态结果。
   - 默认执行 `pi-bridge list` 选窗，`start` 返回 `bridgeId` 和 `taskId` 后直接执行 `wait`。若 CLI 在派发前不可用，可通过已注册的 MCP 完成整个流程。
3. **自动等待与恢复**
   - CLI `wait` 默认阻塞到终态。若 CLI 无权连接、等待中断或宿主不支持持续等待，使用原来的两个 ID 调用 MCP `pi_wait`（默认 45 秒长轮询）。派发结果不确定时禁止自动重发。
   - 第一版**单任务串行**：每个 Pi TUI 同时严格只允许 **1 个**外部委派任务，**不提供外部 `steer`/`followUp` 启动模式**；外部派活遇到忙碌一律返回 `BUSY`（用户本人仍可随时在 TUI 中敲键盘插话或按 `Esc` 中断）。
4. **开关策略：沿用 Pi 全局 `settings.json`，不新增环境变量**
   - 复用[优化 09](../optimizations/9-web-search-pi-config.md)确立的全局 `piKit` 配置约定：仅读取 `resolveAgentDir(env)` 下的 `settings.json`（默认 `~/.pi/agent/settings.json`），**严格忽略工作区 `.pi/settings.json`**（防止不可信仓库偷偷开启本机 bridge）。
   - 新增 `piKit.bridge.autoStart`（boolean，默认 `false`）：
     - `false`：手动在 TUI 输入 `/bridge on [name]` 开启监听；
     - `true`：每次 `pi` TUI 启动时自动开启监听。
   - `autoStart` 严格限定仅在 `ctx.mode === "tui"` 时生效，`subagent`、`--mode json`、`evals` 等非 TUI 进程绝不自动开启。
5. **默认模型与工具范围完全保留**
   - 直接复用目标 Pi TUI 当前正在使用的模型（用户在 TUI 中随时切模型实时生效）。
   - **不禁用 `subagent` 与任何内置工具**。委派方按 §4.7 选择工作流，Pi 验证通过后按约定决定是否本地提交（不自动 `git push`），最终由 AGY / Codex 独立验收。
6. **不污染 LLM 静态前缀**
   - `remote-bridge` **不向 Pi 注册任何 LLM 工具**，也不修改 `systemPromptOptions`，仅注册 `/bridge` 斜杠命令与生命周期钩子；`tools[]` 与系统提示词前缀保持字节级不变。

### 1.3 明确的非目标（刻意不做）
- 不支持外部并发任务或外部 `steer`/`followUp` 插话模式（第一版严格单活跃委派任务）。
- 不做跨机器通信、TCP 端口监听、HTTP 守护进程或远程鉴权。
- 不做“未开 Pi TUI 时自动无头启动或自动 `tmux new-session` 兜底”。
- 不做 `tmux send-keys` 模拟按键。
- 不引入 `@modelcontextprotocol/sdk` 等新增第三方依赖（手写极简 NDJSON Stdio MCP 即可）。
- 不做自动 `git worktree` 创建或跨窗口文件锁（并行开发时由用户自行在不同 worktree 开 `pi`）。
- 不把 `skills/delegate-to-pi` 加入 `package.json` 的 `pi.skills`（该 Skill 面向外部编排器 AGY/Codex，而非给 Pi 自我委派）。

---

## 2. 总体架构与模块关系

采用 **Facade / Adapter 分层** 与 **Single Source of Truth（无静态注册表文件）** 设计：

```mermaid
flowchart TB
    AGY["Antigravity / Codex"] --> MCP["bridge/mcp-server.ts (Stdio MCP)"]
    AGY --> CLI["bridge/cli.ts (pi-bridge CLI)"]
    MCP --> Client["bridge/client.ts (Unix Socket 客户端)"]
    CLI --> Client
    Client -. "NDJSON 协议 (*.sock, 0o600)" .-> Bridge

    subgraph PiProc["本地单个 pi TUI 进程 (含 tmux)"]
        User["用户 (键盘 / 实时 TUI)"] <--> Session["AgentSession (内存直连)"]
        Bridge["extensions/modules/remote-bridge.ts"] -->|"sendUserMessage + expandPromptTemplates"| Session
        Session -->|"agent_start / turn_end / message_end / tool_execution_* / agent_settled"| Bridge
        Bridge -. "共享 RuntimeState + 极薄回调" .-> State["RuntimeState / async-bash / goal-mode"]
        Bridge --> Cfg["extensions/lib/pi-config.ts"]
    end

    Cfg --> Settings["~/.pi/agent/settings.json (piKit.bridge.autoStart)"]
    WebCfg["extensions/lib/web-search-config.ts"] --> Cfg
```

**已有代码复用**：
- [extensions/lib/agent-loader.ts](../../extensions/lib/agent-loader.ts#L44-L51)：复用 `resolveAgentDir(env)`。
- [extensions/lib/pi-config.ts](../../extensions/lib/pi-config.ts#L12-L36)（已由[优化 10](../optimizations/10-tui-bg-widget-and-compact-tools.md)抽离，`web-search-config.ts` 已复用）：直接在现有模块追加 `loadBridgeConfig`，复用同一套 `isJsonObject`、`readConfigFile`（含 BOM 去除与错误脱敏），保留 `loadUiConfig` 与 Web Search 原有行为不变。
- [extensions/lib/jsonl-parser.ts](../../extensions/lib/jsonl-parser.ts#L25-L60)：复用 `JsonlLineSplitter` 处理 Unix Socket 与 MCP Stdio 的换行分帧。
- `extensions/lib/web-text.ts`：复用 `truncateUtf8Bytes` 限制回传 `finalSummary` 与错误文本字节上限。
- [extensions/lib/goal-state.ts](../../extensions/lib/goal-state.ts#L18)（优化 12 已集中）：复用 `GOAL_STOP_REASON_USER`（`"stopped by user"`）、`enterGoalRunning`、`exhaustGoal`。
- [extensions/lib/runtime-state.ts](../../extensions/lib/runtime-state.ts#L5-L46) 与 [extensions/lib/bg-task-manager.ts](../../extensions/lib/bg-task-manager.ts#L34-L50)（优化 12 已将输出缓冲拆至 `bash-output-buffer.ts`）：仿照 `goalRunId` / `currentRunGoalId` 的既有模式，补充极薄 `bridgeTaskId?: string`（`BgTaskSummary`、`RunBashRequest["meta"]` 内联类型，并在 `runBash` 创建 `BgTaskRecord` 时透传）、`currentRunBridgeTaskId: string | null` 与统一的 `bridgeAbortKind: "none" | "stale_run"`（`RuntimeState`，R5 已移除过时的 `"cancelled_bg_wake"`）；同时复用 `state.goal` 状态。
- [extensions/lib/bridge-socket.ts](../../extensions/lib/bridge-socket.ts)：独立承载本地 Unix Domain Socket 监听、`0o700`/`0o600` 权限、增量 `2 MiB` 帧上限、500ms 优雅关闭与退出清理，让 `remote-bridge.ts` 聚焦协议分发与任务生命周期。
- [extensions/modules/async-bash.ts](../../extensions/modules/async-bash.ts#L481-L526) 与 [extensions/modules/goal-mode.ts](../../extensions/modules/goal-mode.ts#L77-L85)：在 `AsyncBashOptions`（[36-43 行](../../extensions/modules/async-bash.ts#L36-L43)）增加可选 `onTaskPublished` / `onBgComplete` 回调，其中 `handleBackgroundComplete` 无论 `decision.triggerTurn` 为 `true` 还是 `false`，均先于 `pi.sendMessage` 单次调用 `onBgComplete(event, decision.triggerTurn, message, ctx?)` 返回 `BgWakeDisposition`（`"send" | "defer" | "drop"`），将“宿主是否立即触发轮次（`triggerTurn`）”与“通知归属与提交时机（`disposition`）”解耦，使普通委派通知（含活跃手动 `/goal` 下 `triggerTurn=false`）、孤儿通知与委派运行期的人工后台通知均在进入宿主前完成双向路由；在已有的 `GoalModeOptions`（已含 `onGoalStopped`，供 [extensions/index.ts:182-186](../../extensions/index.ts#L182-L186) 清理 TUI 等待时间条）上追加可选 `onGoalTerminal` 回调并暴露 `stopActiveGoal(reason, ctx)`（空闲 `/goal stop` 时自动解锁被阻塞的普通委派及人工延后唤醒），由 [extensions/index.ts](../../extensions/index.ts) 注入，不引入额外事件总线。
- [tests/helpers/rpc-pi-client.ts](../../tests/helpers/rpc-pi-client.ts)（优化 12 已统一去重）：阶段 6a–6c 的真实 Pi RPC E2E 直接复用现有 `RpcPiClient` 与 `tests/helpers/mock-openai-server.ts`，不再重复实现客户端。
- **单入口注册与生命周期编排顺序要求**：
  - **`before_agent_start`**：`extensions/index.ts` 最先调用 `remoteBridge.interceptStaleBeforeAgentStart(event, ctx)`，统一拦截已取消/超时的旧提交、空闲独立唤醒提交后尚未进入 `before_agent_start` 窄窗内被取消的 `"sent"` 唤醒（`cancelledIdleWakes`）与延迟 `goal-wake`，命中时置 `state.bridgeAbortKind = "stale_run"` 并 `ctx.abort()`，不扰动既有 TUI 计时与横幅。
  - **`turn_end`**：`remote-bridge.ts` 内部注册 `pi.on("turn_end", ...)`，仅在本委派任务自身流式运行期且 `event.outcome === "completed"`、`event.toolResults.length === 0` 时，把本地暂存的 `delivery: "turn"` 后台完成通知通过 `{ entries: [...event.entries, { type: "custom_message", ...message }], continue: true }` 边界提交（保留前序扩展的 `event.entries`，在同一次 `agent_start` 内续跑并产生 `entry_appended` 事件而非 `pi.sendMessage` 的 `message_end` 链路）。
  - **`agent_settled`**：`goal-mode` 先注册并推进 `state.goal`，随后 `extensions/index.ts` 直接以真实 `event` 调用 `remoteBridge.onAgentSettled(event, ctx)`（R5 已彻底移除伪造 `effectiveEvent` 与 `runOutcome` 掩盖逻辑）后再重置 `state.bridgeAbortKind = "none"`；仅在 `stale_run` 时跳过 TUI 状态重置；当 `classifySettlement` 返回 `"done"` 且 `remoteBridge.hasPendingBgWake()` 为 `true` 时，抑制过早的 `✓ done` 横幅、BEL 响铃与 `taskStartedAt` 重置，等待延后唤醒独立 run 结束后统一展示累计耗时，保持与既有四态时间条及响铃逻辑兼容。
  - **`session_start` / `session_tree` / `session_shutdown`**：不要让 `remote-bridge.ts` 在 `index.ts` 之前独立注册这三类钩子；由 `registerRemoteBridge` 暴露 `onSessionStart(ctx)` / `onSessionTree(ctx)` / `onSessionShutdown()`，交由 [extensions/index.ts:285-315](../../extensions/index.ts#L285-L315) 在 `restoreBranch(ctx)`（递增 `state.branchEpoch`）**之后**显式调用，避免 `session_tree` 切分支时 `remote-bridge` 读到旧 `branchEpoch` 而漏取消委派任务（同时也保持 `session_start`/`session_shutdown` 单处理器结构）。

---

## 3. 已核实的 Pi 宿主 API 事实（`1.11.0`）与分阶段核验

以下宿主行为已核对本机 `pi 1.11.0` 源码（`~/.pi/agent/install/releases/1.11.0/node_modules/@earendil-works/pi-coding-agent/dist/core/`）并在 `6a` 中完成实机 RPC 探针核验（仓内保留 `1.8.0`）：

| 机制 / API | 已核实签名与行为 | 源码依据 |
| :--- | :--- | :--- |
| **`pi.sendUserMessage`** | `sendUserMessage(content, options?: { deliverAs?: "steer" \| "followUp"; expandPromptTemplates?: boolean }): void`；**返回 `void`**，宿主内部异步执行并 `.catch(err => runner.emitError(...))` 吞错，调用方无法靠同步/Promise 异常判断是否启动成功 | `extensions/types.d.ts:1335-1338`、`agent-session.js:2931-2939` |
| **中止当前运行** | `ctx.abort(): void`（位于 `ExtensionContext`）；同步检查 `ctx.isIdle(): boolean` 与 `ctx.hasPendingMessages(): boolean` | `extensions/types.d.ts:262-270` |
| **事件钩子** | `pi.on` 支持 `agent_start`（`{ type }`）、`before_agent_start`（`messageType: "user" \| "custom"`）、`message_end`（`{ message }`）、`tool_execution_start`（`{ toolCallId, toolName, args }`）、`tool_execution_end`（`{ toolCallId, toolName, result, isError, durationMs? }`）、`agent_settled`（`{ type, aborted }`） | `extensions/types.d.ts:771-925, 1272-1286` |
| **后台 Bash 中止与超时** | 普通异步 Bash 在 `tui`/`rpc` 下默认 `yieldSeconds = 10`、`DEFAULT_MAX_TIMEOUT_SECONDS = 600`；转入后台时调用 `detachAbortListener()`，**单独 `ctx.abort()` 不会杀死后台进程** | `extensions/lib/bg-task-manager.ts:25-26, 864-867` |
| **全局 Skill 扫描** | Pi `1.11.0` 会自动扫描 `~/.agents/skills/`（及受信任项目的 `.agents/skills/`）；frontmatter 设置 `disable-model-invocation: true` 时，`formatSkillsForPrompt` 会将其从系统提示词排除（但仍可经 `/skill:<name>` 显式调用） | `package-manager.js:2199, 2240`、`skills.js:262, 283-284` |

剩余需在真实进程中核验的事项按对应阶段拆开（避免前置循环依赖）：
- **6a（已于 `pi 1.11.0` 实机核验通过）**：
  - `pi.sendUserMessage("/skill:probe-skill EXTRA_ARG_42", { expandPromptTemplates: true })`：Mock 模型收到的实际 user 消息已完整展开为 `<skill name="probe-skill" ...>...</skill>\n\nEXTRA_ARG_42`，原始 `/skill:` 前缀被替换，并正常触发 `agent_start` → `agent_settled`。
  - 不存在的 `/skill:does-not-exist RAW_ARG`：被 Pi 透传为普通纯文本（不报错）。
  - `pi.sendUserMessage("/goal PROBE_GOAL_OBJECTIVE_6A --max-turns 2", { expandPromptTemplates: true })`：正常执行 `/goal` 扩展命令（`setStatus("goal", "GOAL 0/2" → "GOAL 1/2" → null)`），模型收到 `[goal-start]` 与目标正文，调用 `goal_complete` 返回 `Goal completed in 1/2 turns.`。
  - **实测抓到的边界（`6b` 必守）**：`pi 1.11.0` `agent-session.js:1782` 与 `1906` 严格检查 `text.startsWith("/")` / `text.startsWith("/skill:")`（不做 `trimStart()`），带前导空白的 `"  /goal ..."` 会绕过命令/技能展开并被当作普通文本发送。因此 `6b` 在 `task.trimStart().startsWith("/")` 时**必须传 `task.trimStart()` 给 `pi.sendUserMessage`**。
- **6b**：核验 Unix Socket 服务端、普通异步 Bash / `/goal` 状态机、取消与 `/reload` 清理。
- **6c**：核验 Stdio MCP 协议（含长轮询并发 `pi_cancel`）、CLI 与跨客户端 `wait` 接力。
- **6d**：核验 Antigravity / Codex 双端 MCP 注册、终端沙箱对 `/tmp` Unix Socket 的行为及全自动等待闭环。

---

## 4. 接口与协议契约

### 4.1 全局配置文件（`~/.pi/agent/settings.json`）
在现有 `piKit` 命名空间下新增 `bridge` 子对象（仅全局目录生效，忽略项目 `.pi/settings.json`）：

```json
{
  "piKit": {
    "bridge": {
      "autoStart": false
    }
  }
}
```
- `piKit` 缺失或 `piKit.bridge` 缺失或 `autoStart` 缺失 → 视为 `false`。
- 字段类型非法（如 `piKit.bridge` 非对象或 `autoStart` 非 `boolean`）→ 抛出仅含文件名与字段路径的明确错误；`session_start` 中捕获后通过 `ctx.ui.notify(..., "error")` 提示用户，不阻塞 `pi` 正常启动。

### 4.2 `/bridge` 斜杠命令（Pi TUI 内）
- `/bridge` 或 `/bridge status`：通知当前状态（`off` 或 `on`、目标 ID/名称、socket 路径、活跃任务 ID 与已耗时）。
- `/bridge on [name]`：启动监听（仅允许在 `ctx.mode === "tui"` 或 `"rpc"` 下显式开启，`rpc` 允许是为了方便真实 Pi RPC E2E 直接验收，无需生产后门；`json`/`print` 拒绝开启）；若已开启则提示当前地址。可选 `name` 仅允许 `^[a-zA-Z0-9._-]{1,32}$`（便于多窗口区分）。
- `/bridge off`：关闭监听并 `unlink` socket 文件，向所有等待中的客户端返回 `BRIDGE_CLOSED` 并停止接受新请求。关闭边界明确区分：
  - **不强杀**已启动并正在运行的 LLM run、已运行的后台 Bash 以及已进入 `running` 态的委派 `/goal`（并保留其 `detachedGoalRunId` 直至 Goal 达到业务终态且对应最终回复 run 完成 `agent_settled` 结算、或切分支/关闭，使关闭后、`/bridge off` → `/bridge on` 以及 `goal_complete` 后最终回复尾窗口内完成的人工后台均保持 FIFO 延后隔离，不注入该 Goal 上下文或污染人工派生子后台的 `goalRunId`）；
  - **立即失效**尚未启动的旧委派提交（`pendingDispatch`、`pending` `SubmissionToken`、处于 `starting` 态的委派 `/goal`）、尚未提交的 `turn`/`idle` 后台通知与待执行的委派 `__wake` nonce，并精确拦截窄窗内已发送但尚未认领的 `"sent"` 空闲唤醒；
  - **丢弃**旧普通委派尚未完成的后台完成通知（含活 LLM turn 在 `/bridge off` 后新起的晚到后台 Bash），防止关闭后或 `/bridge off` → `/bridge on` 重开后旧委派再次触发模型或误判为人工通知；
  - **保留**已暂存及后续合法的人工后台通知（`deferredManualWakes`），且活 turn 未结束前保持 `currentRunBridgeTaskId` 以维系人工通知 FIFO 隔离。
  - `/reload` 触发 `session_shutdown` → `session_start`，清理旧 socket 与全部可变集合后按 `autoStart` 决定是否重新监听。
- TUI 监听成功后，在输入框上方右对齐显示 `• bridge` 或 `• bridge:名称`，圆点用成功色，文字用弱色。优先与 `bg-tasks` 第一条任务同排，其余任务行保持原宽。无后台任务时复用 `pi-kit-done`，有时间条时同排显示，否则单独显示标识。窄屏优先保留任务头和时间条，依次省略名称、仅保留圆点、隐藏标识。关闭监听后清除标识，不新增 Widget 或定时器。
- RPC 保留 `ctx.ui.setStatus("pi-kit-bridge", "BRIDGE" + (name ? ":" + name : ""))`，关闭时传 `undefined` 清除。

### 4.3 Unix Socket 路径与发现（无静态注册表）
- 默认目录：`path.join(os.tmpdir(), "pi-kit-bridge-" + uid)`（目录权限 `0o700`，单测通过 `options.socketDir` 注入隔离）。
- 文件名：`b-<8位随机hex>.sock`（`chmod 0o600`，避免触发 Linux 107 字节 `sun_path` 限制）。
- **无注册表发现与权限诊断（6d-R1a）**：客户端扫描目录下 `*.sock`，并发发起 `{ id, type: "info" }` 探测（500ms 超时）。
  - `ECONNREFUSED` / `ENOENT` / 超时视为残留死 socket 直接跳过，不返回给调用方；
  - `readdir` 遇到 `EPERM` / `EACCES` 时直接抛出 `BridgeClientError("BRIDGE_PERMISSION_DENIED")`；探测阶段遇到 `EPERM` / `EACCES` 时，若同目录存在其他可连接正常 Bridge，保留正常在线列表继续路由；若所有可探测目标均不可连接且至少遇到一次权限拒绝，则抛出 `BridgeClientError("BRIDGE_PERMISSION_DENIED")`（保留原始 `EPERM`/`EACCES` 诊断与 MCP 恢复提示），避免误报 `BRIDGE_NOT_FOUND`。
- **目标路由规则（`target` 参数）**：
  - 传入 `target`（匹配 `id` 或 `name`）：精确命中 1 个则连接；命中 0 个报错列出在线列表；`name` 命中多个报错要求改传 `id`。
  - 省略 `target`（传 `cwd` 或默认当前目录）：按 `realpath` 后的 `cwd` 精确匹配；命中 **1 个** 自动路由；命中 **0 个** 报错提示 `"No active Pi bridge found for <cwd>. Run /bridge on in your Pi TUI."`；命中 **2 个及以上** 报错列出各自 `id`、`name`、`inTmux`、`busy` 要求显式指定 `target`。

### 4.4 本地 Unix Socket 协议（NDJSON）
每条连接按行（`\n`）收发 JSON 对象，单条响应自带同源 `id`。单条请求大小硬上限 `2 MiB`（超限返回错误并关闭连接）。

- **请求类型**：
  - `{ id, type: "info" }` → 返回：
    ```json
    {
      "id": "1",
      "ok": true,
      "data": {
        "bridgeId": "b-a1b2c3d4",
        "name": "worker",
        "pid": 12345,
        "cwd": "/path/to/repo",
        "sessionId": "...",
        "model": "qoder/qoder-team/dfmodel",
        "inTmux": true,
        "busy": false,
        "activeTaskId": null
      }
    }
    ```
  - `{ id, type: "start", task: string }`（第一版不接受 `mode` / `steer` / `followUp`）
    - **前置同步校验**（严格按以下优先级顺序执行，失败直接返回 `{ ok: false, error: { code, message } }`，不调用 `sendUserMessage`）：
      1. 非法 `mode`、`task` 非字符串或 `trim().length === 0` → `INVALID_PARAMS`；
      2. `!ctx.model` → `NO_MODEL`；
      3. `!ctx.isIdle() || ctx.hasPendingMessages() || activeTask !== null || state.goal.active` → `BUSY`（包含 `state.goal.active`，防止用户手动启动的 `/goal` 处于 `waiting_bg` 时宿主显示空闲，导致外部委派被 `goal-mode` 当作该 Goal 的补充指令）；
      4. `validateTaskPrompt` 校验：若 `task.trimStart().startsWith("/")`，**仅放行** `/skill:`（如 `/skill:implementation-review-loop ...`）与 `/goal `（且后跟非空的非 `status`/`stop` 合法目标参数）；其余斜杠命令（如 `/plan`、`/bridge`、`/tasks`、`/model`、`/reload`、`/goal status`）返回 `UNSUPPORTED_COMMAND`，非法 `/goal` 参数返回 `INVALID_PARAMS`；
      5. 合法 `/goal <objective>` 且 `state.plan.active` 为 `true` → `PLAN_MODE_ACTIVE`（避免发出后被 `goal-mode` 静默拒绝导致干等）；
      6. `dispatchTask` 实际派发时复用已规范化正文与 `submission.isGoal`，复检 `branchEpoch`、`NO_MODEL`、`BUSY`（排除自身 `activeTask`）与 `PLAN_MODE_ACTIVE` 而不重复解析 prompt。
    - **创建任务并通过 `/bridge __dispatch <nonce>` 内部派发进入 `starting`**：
      - 同步生成 `taskId`（`t-<timestamp36>-<4hex>`）、一次性随机 `nonce`（12 字节 hex）与轻量 3 态 `SubmissionToken`（`{ taskId, isGoal, status: "pending" | "aborted" | "done" }`），记录 `startedAt`、`branchEpoch`、`pendingDispatch: { nonce, prompt: normalizedTask }`、`ownedBg`、`pendingWake: Map<string, PendingBgWake | "sent">`（其中 `PendingBgWake = { message: BgWakeMessage; delivery: "turn" | "idle" }`），设置 `phase = "starting"` 并**同步**占用 `activeTask`（防止两个并发 `start` 同时通过 `BUSY` 校验）。
      - 调用 `pi.sendUserMessage("/bridge __dispatch " + nonce, { expandPromptTemplates: true })`（外部 `start` 依然拒绝 `/bridge ...`，含 `__dispatch` 与 `__wake`），启动看门狗 `startTimer`（默认 `10_000ms`），并**立刻对外返回** `{ ok: true, data: { taskId, status: "running", bridgeId, sessionId, cwd } }`。
      - Pi 在实际执行 `/bridge` 扩展命令时（此时即便原请求落入 `_deferredSettledActions`，宿主也已置 `_isEmittingAgentSettled = false`），`dispatchTask` 校验 `phase === "starting"` 且 `pendingDispatch?.nonce === nonce`，先消费 `pendingDispatch` 防止重放，复检分支/模型/忙碌/`/plan` 条件，随后在 `submissionContext.run(task.submission, () => pi.sendUserMessage(prompt, { expandPromptTemplates: true }))` 中建立新鲜 `AsyncLocalStorage` 上下文提交真正任务正文（其中斜杠任务已 `trimStart()` 并规范首空白，且 `__dispatch`/`__wake` 永不进入模型请求或用户对话）。
  - `{ id, type: "wait", taskId: string, timeoutMs?: number }`
    - `taskId` 不存在（既非当前任务、非正在采集 `changedFiles` 的 `settlingTasks`，也不在最近 20 条已完成缓存中）→ 返回 `NOT_FOUND`。
    - 已是终态（`completed` / `failed` / `cancelled`）→ 立刻返回完整 `TaskResult`。
    - 仍在运行 → 将该请求的 resolver 挂入 `task.waiters` 集合；若传了 `timeoutMs > 0`，到期返回 `{ ok: true, data: { taskId, status: "running", elapsedMs, turns, toolCalls, toolErrors, lastTool } }`；若省略或 `0`（CLI `wait` 模式），则一直挂起到任务进入终态或 socket 关闭。客户端提前断开连接时从 `waiters` 移除，**不影响任务执行**。
  - `{ id, type: "cancel", taskId?: string }`
    - 取消当前活跃任务（无活跃任务或 `taskId` 不匹配返回 `NOT_FOUND`；若已在取消中 `activeTask.phase === "cancelling"`，幂等返回 `{ ok: true, data: { taskId, status: "cancelling" } }` 不重复清理）；按以下契约执行：
      1. **同步标记与本地待派发清理**：置 `activeTask.phase = "cancelling"` 与 `activeTask.cancelCleanup = true`，并在等待异步 `killTask` **之前**同步调用 `clearPendingTaskWork(task, "aborted")`：立即失效未执行的 `pendingDispatch` 与该任务的 `pendingWakeDispatch`、将 `pending` 状态的 `SubmissionToken` 置为 `"aborted"`、将已绑定的 `goalRunId` 记入有界 `cancelledGoalRunIds`、将窄窗内已由 `dispatchDeferredWake` 空闲提交给 Pi 但尚未进入 `before_agent_start` 的 `"sent"` 条目移入有界 `cancelledIdleWakes`（上限 64 条）、**同步清空 `task.pendingWake`**（直接丢弃未提交的 `turn` 与 `idle` 通知，绝不污染宿主 `followUpQueue`、不删人工 `deferredManualWakes`、不通过 `message_end` 中止任何会话）并清除 `startTimer`；
      2. 在 `try` 中执行外部资源清理：
         - 若 `activeTask.goalRunId` 对应的 `/goal` 仍 `active`，精确按 `goalRunId` 调用 `stopActiveGoal("cancelled by client")`（绝不误停无关手动 `/goal`）；
         - 若当前流式 run 确属该任务（`!ctx.isIdle() && state.currentRunBridgeTaskId === task.taskId`），**在等待 `killTask` 之前先调用 `ctx.abort()`** 尽早中止模型流式输出（无关手动 run 运行期间 `currentRunBridgeTaskId` 为 `null`，绝不误伤手动 run 及其后台任务与手动 `followUp`）；
         - 循环对 `activeTask.ownedBg` 中所有 `running` 后台 Bash（含清理期间新发布的任务）调用 `await asyncBash.manager.killTask(id)`；仅在 `killFailures.length === 0` 时清除 `task.cancelError`；
      3. 在 `finally` 中置 `activeTask.cancelCleanup = false`，随后统一收口：若 Bridge 已在等待期间关闭返回 `BRIDGE_CLOSED`；若存在任意 `killTask` 失败（抛错、`ok === false` 或仍处于 `running`），记录 `task.cancelError`、恢复 `task.phase`、若非本任务流式且已空闲则先 `trySettle(task, false, false)`（覆盖清理窗内顽固后台恰好自然退出的边界）再单次 `scheduleDeferredWake(latestCtx)`（立即排空已暂存的合法人工后台通知，避免因顽固后台阻塞人工通知），返回 `CANCEL_FAILED`；若所属流式 run 仍未结束返回 `cancelling`（由 `agent_settled` 经 `trySettle` 结算为 `cancelled` 并排空人工唤醒）；若此时已空闲则先经 `finishTask(task, "cancelled", BRIDGE_CANCEL_REASON, false)` 结算，随后在 `ctx.isIdle()` 时**先**调用 `onIdleTaskCancelled` 清理 TUI 等待条与计时、**再**调用 `scheduleDeferredWake(latestCtx)` 排空人工唤醒，返回 `cancelled`。
      4. *(与 TUI `Esc` 的区分)*：若用户本人在 TUI 中按 `Esc`，`agent_settled(aborted=true)` 会将 `activeTask` 结算为 `cancelled`、丢弃本地未提交的 `pendingWake`，但**不擅自强杀**后台 Bash（保持与阶段 3/4 原生行为一致），后续尚未完成的旧委派后台凭 `event.task.bridgeTaskId`（非 Goal）或 `cancelledGoalRunIds` 在发送前自动丢弃；对已暂存的人工后台通知则经 `flushManualWakesPassively(ctx)` 以 `triggerTurn: false` 被动落盘（不触发额外 LLM 轮次，也不遗留僵尸唤醒）。仅外部显式 `cancel` 会连同该任务拥有的后台 Bash 一并终止。
- **`TaskResult` 精简结构（防撑爆强模型上下文）**：
  ```ts
  export interface BridgeTaskResult {
    taskId: string;
    bridgeId: string;
    sessionId?: string;
    status: "completed" | "failed" | "cancelled";
    model?: string;
    durationMs: number;
    turns: number;
    toolCalls: number;
    toolErrors: number;
    lastTool?: string;
    usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: number };
    changedFiles?: string; // `git status --short` + `git diff --stat` 汇总，非 Git 目录省略，上限 4 KiB
    finalSummary: string;  // 末条 assistant 文本，上限 8 KiB UTF-8
    error?: string;        // failed 或 cancelled 时可选附带原因，上限 2 KiB UTF-8
  }
  ```
- **内部任务归属、取消拦截与集中终态判定（`trySettle` / `finishTask`）**：
  ```text
  starting ──(/bridge __dispatch -> ALS before_agent_start)──► running ──(存在关联运行中/待唤醒 bg 或 active goal)──► 保持 running
     │                                                            ├──(正常结束)──► completed
     └─(startTimer 超时/启动失败)────────────────────────────────┴──(错误 / goal exhausted / 唤醒被中断)──► failed
                                                                  └──(abort / pi_cancel / /goal stop / 切分支)──► cancelled
  ```
  1. **显式任务归属与旧提交拦截（无延迟猜测队列、无文本比对）**：
     - 首次启动：仅在 `before_agent_start` 中通过 `submissionContext.getStore()` 命中 `token.status === "pending"` 且触发消息类型匹配时消费 token（置 `"done"`）并调用 `claimRun`（`starting → running`，清除 `startTimer`，设 `state.currentRunBridgeTaskId = task.taskId`；`/goal` 同步或于此处绑定 `goalRunId`）；不因存在 `activeTask` 或 `event.source === "extension"` 认领兄弟扩展或人工运行。
     - 取消/超时拦截：`__dispatch` 前取消直接失效 nonce（0 历史记录）；`__dispatch` 后若命中 `pi-kit` 的 `input` 钩子则直接返回 `{ action: "handled" }` 丢弃（0 历史记录）；若 `pi-kit` 先于慢速 `input` 扩展加载，则在 `interceptStaleBeforeAgentStart` 按 `cancelledIdleWakes.delete(bgId)` → `aborted ALS token`（先置 `token.status = "done"` 并按精确 `goalRunId` 停掉尚未开始的自身 `/goal`，防止同一 ALS 继承链污染后续手动 `/goal`）→ `cancelledGoalRunIds` 顺序拦截并调用 `ctx.abort()`（0 LLM/工具调用）。
     - 若 `startTimer` 到期仍为 `starting` 且 `ctx.isIdle()`，清理自有启动中 `/goal` 并结算为 `failed`（`"Task did not start an agent run within timeout"`）；若宿主正运行无关任务则短间隔延后复检。
  2. **双向后台通知隔离、发送前统一裁决、`turn_end` 边界提交与统一 `/bridge __wake` 独立派发（R5–R9）**：
     - **`triggerTurn` 与 `disposition` 解耦（发送前单次裁决）**：`async-bash.ts` 的 `handleBackgroundComplete` 负责格式化 `BgWakeMessage`、过滤 `shuttingDown` 与跨分支通知，并在调用 `pi.sendMessage` **之前**统一以 `(event, decision.triggerTurn, message, latestCtx)` 调用 `onBgComplete`。`triggerTurn` 仅表示宿主策略（如活跃 `/goal` 下 `decideGoalWake` 对非 Goal 后台返回 `triggerTurn=false`），而 `disposition`（`"send" | "defer" | "drop"`）独立决定归属与是否允许进入宿主——`triggerTurn=false` 不再导致普通委派提前结算或孤儿通知提前发送。
     - **统一路由表**：

       | 通知来源 | 当前情况 | `onBgComplete` 裁决与实际行为 |
       | :--- | :--- | :--- |
       | 非当前 `activeTask.ownedBg` 的普通委派孤儿后台（`bridgeTaskId !== undefined && !goalRunId`）、已取消委派 `/goal` 后台（`cancelledGoalRunIds`）或取消清理/跨分支任务 | 任意（含 `triggerTurn=false`、`/bridge off` 后或重开新任务 B 后） | `"drop"`：发送前丢弃，不进入手动 `/goal`、不误归类为人工通知、空闲时触发 `onIdleTaskCancelled` |
       | 普通委派 A 自有后台 | A 自身流式运行 | `"defer"`：暂存 `delivery: "turn"`，于 A 的 `turn_end` 边界提交 |
       | 普通委派 A 自有后台 | 无关人工运行或活跃手动 `/goal` | `"defer"`：暂存 `delivery: "idle"`，A 保持 `running`，待空闲或 `/goal stop` 后由 `__wake` 独立派发 |
       | 普通委派 A 自有后台 | 宿主空闲 | `"defer"`：暂存 `delivery: "idle"` 并立即调度 `/bridge __wake <nonce>` 独立派发 |
       | 普通人工后台 M（`!event.task.goalRunId`） | 委派流式运行（含 `/bridge off` 尚未结算的活 turn）/ `starting` / 委派 `/goal` 存活（含 `/bridge off` 脱离后仍活跃或 `goal_complete` 后最终回复尚未结算的 `detachedGoalRunId`）/ 委派空闲唤醒交接双窗（`pendingWakeDispatch.owner==="task"` 或 `hasSentWake(activeTask)`） | `"defer"`：暂存至独立于 `activeTask` 的会话级 `deferredManualWakes`（FIFO），待委派当前 run 或 Goal 最终 run 结算后独立派发 |
       | 普通人工后台 M | 人工会话运行或无委派空闲 | `"send"`：保持原生 `async-bash` 行为 |
       | 真实 `/goal` 自有后台（含 `/bridge off` 保留的 `running` 态委派 `/goal`） | Goal 生命周期内 | `"send"`：保留原有预算、唤醒与记录语义 |

     - **`DetachMode` 三态失效、脱离委派 Goal 身份保留与无界孤儿识别（R7–R9）**：
       1. **`DetachMode` 三态语义**：`detachTask(task, mode)` 与 `clearPendingTaskWork(task, mode)` 显式区分 `"done"`（正常完成）、`"closed"`（`/bridge off` 脱离）与 `"aborted"`（取消/失败/切分支）。
       2. **未启动提交与待派发唤醒失效**：`"closed"` 与 `"aborted"` 均立即失效待执行的 `pendingDispatch` / `pendingWakeDispatch`、`pending` 状态的 `SubmissionToken` 以及窄窗内已发出的 `"sent"` 唤醒；关联 `/goal` 仅在 `mode === "aborted"` 或 `task.phase === "starting"` 时取消/停止。
       3. **`/bridge off` 后活跃委派 Goal 身份保留**：当 `mode === "closed"` 且委派 `/goal` 已处于活跃运行态时，记录标量 `detachedGoalRunId = task.goalRunId`。`shouldDeferManualWake` 按 `detachedGoalRunId !== undefined && (state.currentRunGoalId === detachedGoalRunId || (state.goal.active && state.goal.goalRunId === detachedGoalRunId))` 精确匹配，绝不放宽至普通人工 `/goal`；`/bridge on` 与重复 `/bridge off` 均不提前清理该身份。
       4. **空闲停止与 `goal_complete` 尾回复期间的清理时机**：
          - 空闲态终止（`state.currentRunGoalId !== detachedGoalRunId`，如空闲 `/goal stop`）：`onGoalTerminal` 立即清理 `detachedGoalRunId` 并排空暂存的人工通知；
          - `goal_complete` 成功执行但宿主最终回复 run 尚未结算（`state.currentRunGoalId === detachedGoalRunId`）：Goal 业务态已结束不代表宿主 run 已完成，此时保留 `detachedGoalRunId` 与人工后台 FIFO 隔离，避免尾窗口内完成的人工通知混入 Goal 最终回复或污染派生子后台的 `goalRunId`；待 `goal-mode` 先清零 `state.currentRunGoalId` 后，再由 `onAgentSettled` 在 `!state.goal.active` 条件下清理并按 FIFO 排空；
          - `waiting_bg` 中间结算时 `state.goal.active` 仍为 `true`，不提前清理 `detachedGoalRunId`。
       5. **活跃普通委派 run 与无界孤儿后台识别**：当 `mode === "closed"` 且当前普通委派活 turn 仍在流式执行时，保留 `state.currentRunBridgeTaskId` 直至 `onAgentSettled` 清零，确保活 turn 期间晚起的后台 Bash 仍携带 `bridgeTaskId` 并与同窗人工通知保持 FIFO 隔离；`onBgTaskComplete` 直接按 `event.task.bridgeTaskId` 与 `cancelledGoalRunIds` 识别孤儿委派，彻底移除有界 `droppedOrphanBgIds` 集合。
       6. **切分支与 `session_shutdown` 清理顺序**：`onBranchChanged` 同步清理 `detachedGoalRunId`；`onSessionShutdown` 先清空 `deferredManualWakes` 与 `pendingWakeDispatch`，再调用 `socketServer.stop`，随后清空 `cancelledIdleWakes`、`cancelledGoalRunIds`、`detachedGoalRunId`、`state.currentRunBridgeTaskId` 与 `state.bridgeAbortKind`（当 `state.shuttingDown === true` 时，`onStopping` 走 `"done"` 分支并跳过 `scheduleDeferredWake`）。
     - **自身运行期 `turn_end` 边界提交（`entry_appended` vs `message_end`）**：在 `pi.on("turn_end", ...)` 中，仅当 `isNormalRunningTask(task)`、`state.currentRunBridgeTaskId === task.taskId`、`!state.shuttingDown`、`event.outcome === "completed"` 且 `event.toolResults.length === 0`（不抢占自然工具续跑轮次）时，按 FIFO 取出首条 `delivery === "turn"` 通知并当场从 `pendingWake` 删除，返回 `{ entries: [...event.entries, { type: "custom_message", ...message }], continue: true }`。该路径经 `entry_appended(custom_message)` 直接提交并在同一次 `agent_start` 内续跑，不进入 `followUpQueue` 也不依赖 `message_end`：① `Alt+↑` / `clear_queue` 仅取回人工追问，不清除或卡死 Bridge 通知；② `cancel(A)` 或 RPC `abort` 零残留进入宿主队列或后续历史；③ `aborted` / `error` 绝不注入通知或续跑。若后台完成落在末次 `turn_end` 之后、`agent_settled` 之前，本任务正常结束时 `onAgentSettled` 自动将残留 `turn` 提升为 `idle` 并复用 `/bridge __wake`。
     - **单一延后派发通道（`pendingWakeDispatch` + `/bridge __wake <nonce>`）与人工反向隔离**：控制器层以单一 `pendingWakeDispatch: ({ owner: "task"; taskId; bgId } | { owner: "manual"; bgId }) & { nonce }` 与共享 `scheduleDeferredWake` / `dispatchDeferredWake` 统一排空两类延后通知（优先排空普通委派的 `idle` 通知，随后在 `!shouldDeferManualWake() && !activeTask?.cancelCleanup` 时按 FIFO 排空 `deferredManualWakes`）。每次只派发一条；一次性 96-bit `nonce` 在执行前复检宿主空闲、分支一致与活跃 Goal；若 `owner === "task"` 因切分支/失效提前退出，同步补调 `scheduleDeferredWake(ctx)` 避免人工通知滞留。
     - **人工通知的独立生命周期与认领隔离**：
       - `deferredManualWakes` 独立于 `activeTask`，`cancel(A)`、A 模型 HTTP 400、`startTask`/`dispatchTask` 失败、`CANCEL_FAILED`、`stale_run` 中止与 `/bridge off` 均不删除合法人工通知；
       - 人工通知独立派发时绝不调用 `claimRun(A)`（`currentRunBridgeTaskId === null`），不更新 A 的 `finalSummary`、`turns`、`toolCalls`、`usage`，人工运行期间新派生的子后台不带 `bridgeTaskId`；
       - **真实用户 `Esc` / `abort`**：`onAgentSettled` 区分 `userAborted = event.aborted && !isStaleRun && !wasCancelAbort`，且 `onGoalTerminal` 在 `stopReason === "aborted by user"` 时抑制立即 `__wake`，交由 `onAgentSettled` 调用 `flushManualWakesPassively(ctx)` 以 `triggerTurn: false` 被动落盘（不触发额外 LLM 轮次，也不遗留僵尸唤醒）；
       - **`session_tree` / `session_shutdown`**：`onBranchChanged` 通过 `pruneStaleManualWakes()` 清除旧分支人工通知并失效其 `pendingWakeDispatch`；`onSessionShutdown` 清空全部集合与派发状态。
     - **归属认领与移除过时补偿**：`before_agent_start` 认领委派独立唤醒时校验 `isLiveRunningTask(activeTask)` 与 `activeTask.pendingWake.get(bgId) === "sent"` 并立即删除 `"sent"`；`message_end` 不处理 `bg-task-done` 也不调用 `ctx.abort()`。彻底移除了旧的 `cancelledBgWakes`、`bridgeAbortKind = "cancelled_bg_wake"`、`effectiveEvent` 伪造与 `goal-mode` 特殊恢复分支；仅保留极窄窗口的 `cancelledIdleWakes` 在 `interceptStaleBeforeAgentStart` 拦截空闲 `"sent"` 被取消时的自身启动。无关手动 run 被中止时：`onAgentSettled` 清理 `pendingWakeDispatch` 并将待认领 `"sent"` 记入 `cancelledIdleWakes`；无运行中后台则结算 `failed`，仍有运行中后台则保留未发送延后项顺序补发。
     - *(已核实的 Pi 公共 API 边界)*：若用户给手动 run 排队了 `follow_up` 后以无 `clear_queue` 的 RPC `abort` 中止且随后静默 `clear_queue`，或后台在空闲 `/compact` 期间完成，因 Pi 公共扩展 API 不为这两种操作发射独立恢复事件，延后项将在下一次任意 run 结算时自动恢复派发。
  3. **`/goal` 协同与终态映射**：
     - 当 `activeTask.goalRunId` 已绑定时，后续轮次与 `waiting_bg` 用户补充指导通过 `state.currentRunGoalId === activeTask.goalRunId` 精确关联，以 `goal-mode` 的 `onGoalTerminal(goal)` 与 `state.goal` 为准：

       | 关联 Goal 状态 | 判定条件 | Bridge 终态 |
       | :--- | :--- | :--- |
       | `active` | 仍在运行 / `waiting_bg` / `pendingBgWake` | 保持 `running`（不结算） |
       | `completed` | `goal_complete` 正常结束 | `completed` |
       | `stopped` | `stopReason` 为 `GOAL_STOP_REASON_USER`（`"stopped by user"`）、`"aborted by user"` 或 `"cancelled by client"` | `cancelled` |
       | `stopped` | 其他原因（如 `run ended with outcome=error`） | `failed` |
       | `exhausted` | 轮次预算耗尽 | `failed`（`error: "Goal turn budget exhausted"`） |
     - 若 `onGoalTerminal` 触发时 `ctx.isIdle()`（或当前 run 不属于该任务）且 `!activeTask.cancelCleanup`，立即经 `trySettle` 结算；若所属流式 run 仍在进行，则待 `agent_settled` 经 `trySettle` 结算。
  4. **统一终态判定（`trySettle`）与一次性收口（`finishTask`）**：
     - `trySettle(task, aborted, drainWakes)` 集中检查：`cancelCleanup` → `cancelError`（待 `hasRemainingBgWork(task)` 清空后结算 `failed`）→ `phase === "cancelling"` → `aborted` → `branchEpoch` 变化 → 绑定 `goalRunId` 映射 → **`lastError`（优先于剩余后台工作立即结算 `failed`，后续未完成普通后台由 `bridgeTaskId` 在发送前自动丢弃，防止孤儿后台污染后续会话）** → `hasRemainingBgWork(task)`（保持 `running`）→ `completed`。
     - `finishTask(task, status, error, drainWakes)` 执行一次性 `detachTask`、冻结不可变结果快照、登记 `settlingTasks`（防止异步采集 `git` `changedFiles` 期间 `wait` 丢失或返回 `NOT_FOUND`）、写入最近 20 条 LRU `completedCache` 并唤醒全部 `waiters`，按 `drainWakes` 触发 `scheduleDeferredWake(latestCtx)`。
     - **切分支守卫**：`session_tree` / `session_start` 统一经 `onBranchChanged` 清理跨分支 `deferredManualWakes`，并在 `activeTask.branchEpoch !== state.branchEpoch && !cancelCleanup && ctx.isIdle()` 时立即经 `finishTask` 结算为 `cancelled`。
  5. **采集 `changedFiles`**：结算时通过 `execFile("git", ["--no-optional-locks", "status", "--short"])` 与 `git --no-optional-locks diff --stat`（5s 超时）采集精简变更摘要（非 Git 目录静默省略，上限 4 KiB）。

### 4.5 外部 MCP 工具与最小协议契约（`bridge/mcp-server.ts`）
零依赖 NDJSON Stdio JSON-RPC 2.0 服务端（支持 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`；所有诊断日志只写 `stderr`，`stdout` 严格只写 JSON-RPC 帧）：
- **工具清单**：
  - **`pi_list`**：可选 `{ cwd?: string }`，返回在线 Pi 会话列表。
  - **`pi_start`**：`{ task: string, target?: string, cwd?: string }`，返回 `{ taskId, bridgeId, sessionId, status: "running" }`。
  - **`pi_wait`**：`{ taskId: string, target?: string, cwd?: string, timeoutSec?: number }`（默认 `45`，范围 `1–300`；若宿主客户端未提高超时上限请保持 `<= 50`），返回终态 `BridgeTaskResult` 或当前 `running` 进度快照。
  - **`pi_cancel`**：可选 `{ taskId?: string, target?: string, cwd?: string }`，中止指定任务。
- **并发与协议要求（关键，防止 `pi_wait` 阻塞 `pi_cancel`）**：
  - **禁止串行阻塞循环**：在 `JsonlLineSplitter` 收到每行消息后，必须通过 `void handleMessage(line)` **异步并发派发**，确保一个挂起 45s 的 `pi_wait` **不会阻塞**同连接上的 `pi_cancel`、`pi_list` 或 `ping`。写回 `stdout` 时保持单行完整写出（`JSON.stringify(msg) + "\n"`）。
  - **Notification 无响应**：没有 `id` 字段的消息（如 `notifications/initialized`）静默忽略，**绝不**写入响应。
  - **`initialize` 协商**：回传客户端请求中的 `params.protocolVersion`（缺失时默认 `"2025-03-26"`）：
    ```json
    {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"serverInfo":{"name":"pi-bridge-mcp","version":"1.0.0"}}}
    ```
  - **`tools/list` 代表性条目示例**（其余 3 个工具按上述参数表声明 `inputSchema`）：
    ```json
    {"name":"pi_start","description":"Start a task in an active Pi TUI bridge session.","inputSchema":{"type":"object","properties":{"task":{"type":"string"},"target":{"type":"string"},"cwd":{"type":"string"}},"required":["task"],"additionalProperties":false}}
    ```
  - **错误分层**：
    - JSON-RPC 协议错误（`-32700` Parse error、`-32601` Method not found、`-32602` Invalid params）：返回 `{"jsonrpc":"2.0","id":id,"error":{"code":...,"message":"..."}}`；
    - MCP 工具业务错误（如 `BUSY`、`NOT_FOUND`、`NO_MODEL`、`UNSUPPORTED_COMMAND`、找不到在线 Bridge）：返回 `{"jsonrpc":"2.0","id":id,"result":{"content":[{"type":"text","text":"..."}],"isError":true}}`；
    - MCP 工具成功：返回 `{"jsonrpc":"2.0","id":id,"result":{"content":[{"type":"text","text":"<JSON字符串>"}],"isError":false}}`。

### 4.6 外部 CLI 命令（`bridge/cli.ts`，`bin: pi-bridge`）
共用 `bridge/client.ts`，输出 JSON，非零退出码标识失败：
- `pi-bridge list [--cwd <dir>]`
- `pi-bridge start (--task-file <path> | --stdin) [--target <id|name>] [--cwd <dir>]`
- `pi-bridge wait <taskId> [--target <id|name>] [--cwd <dir>] [--timeout <sec>]`（默认无超时阻塞直到终态，专供长实验后台挂起）
- `pi-bridge run (--task-file <path> | --stdin) [--target <id|name>] [--cwd <dir>]`（等价 `start` + 阻塞 `wait`）
- `pi-bridge cancel [taskId] [--target <id|name>] [--cwd <dir>]`

**实现契约**：
- **输入互斥**：`start` 与 `run` 严格要求 `--stdin` 与 `--task-file <path>` 二选一，保留原始多行正文（含中文、引号、Markdown）并拒绝纯空白输入；
- **等待与路由**：`wait` 省略 `--timeout` 时不传 `timeoutMs`（无限阻塞），传入 `--timeout <sec>` 时校验非负有限秒数并换算为毫秒；`run` 先调用 `startBridgeTask`，再固定使用返回的 `started.bridgeId` 调用 `waitBridgeTask`，防止同目录新开窗口导致误路由；
- **流与退出码语义**：正常结果以单个 JSON 输出至 `stdout`；参数错误、文件读取错误及 `BridgeClientError`（保留 `[CODE] message`）输出至 `stderr` 并设 `process.exitCode = 1`；
- **查询结果 vs 任务终态**：`wait` 超时返回 `running` 以及 `cancel` 返回 `cancelling`/`cancelled` 均属正常查询/操作成功（退出码 `0`）；`wait`/`run` 取得 `failed` 或 `cancelled` 任务终态时仍向 `stdout` 输出完整 `BridgeTaskResult` JSON，同时以非零退出码（`1`）标识任务未成功完成。

### 4.7 跨端 Skill（`skills/delegate-to-pi/SKILL.md`）
完整可执行规则见 [skills/delegate-to-pi/SKILL.md](../../skills/delegate-to-pi/SKILL.md)，核心契约如下：
1. **定位与红线**：仅面向外部编排器（Antigravity / Codex），保留 `disable-model-invocation: true` 防止污染 Pi 系统提示词，**严禁在 Pi 内部递归调用自身**；禁止自动拉起新 Pi / `tmux` 会话、禁止 `tmux send-keys`、禁止抢占 `BUSY` 目标或状态未知时重发。
2. **目标选择与任务恢复**：已有任务用原 `bridgeId` 和 `taskId` 查询、等待、恢复或取消，不受 `busy` 阻断。仅查进度时使用 CLI `wait --timeout 1` 或 MCP `timeoutSec=1`。新任务按「用户指定 `bridgeId` > 已有绑定 > 项目内唯一匹配的指定名称」选择，离线或权限受限不擅自换窗。无指定且无绑定时，仅当项目 `cwd` 下恰好有一个在线窗口且该窗口空闲时自动选择。多个窗口在线时，即使只有一个空闲，也要列出候选让用户选择。新开发或修复任务委派前记录 Git 基线。
3. **工作流与提交**。默认派发普通任务。用户可以指定目标 Pi 的工作流，Bridge 只转发任务。是否提交及粒度依次遵循用户要求、项目规范和所选工作流，均未指定时不自动提交。保留原修改与暂存，未经授权不改写历史或推送。探索性实验默认不提交临时产物，只读任务禁止修改与提交。
4. **派发与等待时保留任务身份**。只有确认 CLI 未发出请求时才能改用 `pi_start`。若任一端响应丢失，不凭 `activeTaskId` 认领或重派。拿到两个 ID 后只启动一次 CLI `wait`，静默等待终态，不定时唤醒模型或提前验收。宿主提前返回时续等同一进程。CLI 不可用或断连时用原 ID 恢复等待或改用 MCP 长轮询。若任务记录不存在或所有通道均无法恢复，停止等待并报告状态未知，附上原 ID。预计超 10 分钟的实验仍须为 Pi `bash` 设置足够的 `timeout`（默认 `600s`）。
5. **强模型独立验收与定向打回**。Pi 已提交时按 `<baseline>..HEAD` 核验提交，未提交或混合状态同步查工作区，`failed`/`cancelled` 时按需核查部分成果。逐阶段核验代码质量和修复是否消除根因，不能仅凭 Pi 汇报、内部评审或 `changedFiles` 判定通过。若验收未通过或仅用防御补丁掩盖问题，向原 `bridgeId` 提供证据、根因判断、文件位置、具体修改方案和回归标准。前轮已提交时优先新建修复提交，反复修复无进展时在原授权范围内接手或报告阻塞。
6. **分批派发与验收**。Codex / Antigravity 按依赖和风险合并相邻阶段，保留用户或方案指定的独立验收点和停止点。在同一 `bridgeId` 上每批派发一个任务，Pi 在批内逐阶段实施、验证并按约定评审，完成本批后停止。委派方对照批次基线独立验收各阶段，修复后重新验收，通过后按实际质量和风险调整并派发下一批。到达指定停止点、任务取消、状态未知或仍有阻塞时不再派发后续批次。全部授权阶段通过后，委派方对照初始基线检查累计改动并按风险执行回归验证。

---

## 5. 文件改动清单与规模记录

不引入任何新增第三方 npm 依赖，不改动现有工具 Schema 与系统提示词（下表区分**初始规划估算**、**新增文件实测行数**与**既有文件当前总行数**，不将既有文件总行数计作阶段 6 新增规模）：

| 文件 | 操作 | 初始规划估算 | 当前实测规模 | 说明 |
| :--- | :--- | ---: | :--- | :--- |
| `extensions/lib/pi-config.ts` | 修改 | +15–25 行 | 既有文件现 98 行 | 6a 在优化 10 公共模块上追加 `loadBridgeConfig` 与 `getDefaultBridgeSocketDir` |
| `extensions/lib/runtime-state.ts` | 修改 | — | 既有文件现 83 行（R5 净增 0） | `BgTaskSummary.bridgeTaskId`、`RuntimeState.currentRunBridgeTaskId` 与 `bridgeAbortKind: "none" \| "stale_run"` |
| `extensions/lib/bg-task-manager.ts` | 修改 | +2 行 | 既有文件现 1,009 行 | `RunBashRequest["meta"]` 增加 `bridgeTaskId?: string` 并在 `runBash` 创建 `BgTaskRecord` 时透传 |
| `extensions/lib/bridge-socket.ts` | 新增（6b） | — | 新增文件 174 行 | 独立本地 Unix Domain Socket 服务端（`0o700`/`0o600`、增量 2 MiB 限制、500ms 优雅关闭与退出清理） |
| `extensions/modules/async-bash.ts` | 修改 | — | 既有文件现 871 行（R6 净减 -6） | 透传 `bridgeTaskId`，暴露 `onTaskPublished` 与发送前统一单次裁决 `"send" \| "defer" \| "drop"` 的 `onBgComplete` 回调 |
| `extensions/modules/goal-mode.ts` | 修改 | — | 既有文件现 575 行（R5 净减 -13） | 在既有 `GoalModeOptions` 上追加 `onGoalTerminal` 与 `stopActiveGoal(reason, ctx)` |
| `extensions/modules/remote-bridge.ts` | 新增（6b） | — | 新增文件 1,128 行（R9 较 `8563c0c` 净增 +9） | `/bridge` 命令（`__dispatch`/`__wake`）、ALS 归属、`turn_end` 边界提交、双向后台通知隔离、`DetachMode` 三态失效与集中终态判定 |
| `extensions/index.ts` | 修改 | — | 既有文件现 314 行（R5 净减 -5） | 串联 `interceptStaleBeforeAgentStart`、`onAgentSettled`（真实事件直传）、`hasPendingBgWake`、`onIdleTaskCancelled` 与单入口生命周期 |
| `bridge/client.ts` | 新增（6b / 6d-R1a） | — | 新增文件 259 行（6d-R1a `efeaee7` 净增 `+19` 行） | Unix Socket NDJSON 客户端、并发 `info` 探测、`BRIDGE_PERMISSION_DENIED` 诊断与 `cwd`/`target` 路由 |
| `bridge/cli.ts` | 新增（6c） | 85–115 行 | 新增文件 114 行（`bc6b755`） | 极薄 `pi-bridge` CLI 入口（`list` / `start` / `wait` / `run` / `cancel`） |
| `bridge/mcp-server.ts` | 新增（6c / 6c-R1） | 170–220 行 | 新增文件 224 行（6c `bc6b755` 221 行；6c-R1 `1ee9a4f` 净增 `+3` 行） | 零依赖并发 Stdio MCP Server（`pi_list` / `pi_start` / `pi_wait` / `pi_cancel`） |
| `package.json` / `package-lock.json` | 修改（6c） | +8 行 | 6c 净增 `+6` / `+4` 行（`bc6b755`） | `files` 增加 `bridge`、`skills`；新增 `bin`（`pi-bridge`、`pi-bridge-mcp`）并同步 lockfile 根包 `bin` |
| `tests/remote-bridge.test.ts` | 新增（6a–6d-R1a） | ~350–520 行 | 新增文件现 3,656 行（6c `+374`；6c-R1 `+12`；6d-R1a `efeaee7` `+57`） | 复用 `tests/helpers/rpc-pi-client.ts`，覆盖 6a 配置、6b R1–R9 生命周期、6c/6c-R1 CLI/MCP 与 6d-R1a 权限诊断 |
| `skills/delegate-to-pi/SKILL.md` | 新增（6d / 6d-R1b） | 75–105 行 | 6d-R1b 时 72 行 | CLI 优先委派、MCP 接管、Pi 自主本地提交与独立验收 |
| `README.md` | 修改（6d / 6d-R1b） | +15–30 行 | 6d-R1b 时 182 行（累计净增 `+23` 行） | 安装、更新、委派示例与目录说明 |

- **规模口径说明**：初始规划估算（约 1,180–1,580 行，其中生产 ~780–1,030、测试 ~350–520）制定于 6b R1–R9 多轮竞态加固之前；截至 6d-R1b，阶段 6 新增 TypeScript 生产文件合计 **1,899 行**（`bridge-socket.ts` 174 + `remote-bridge.ts` 1,128 + `client.ts` 259 + `cli.ts` 114 + `mcp-server.ts` 224），新增跨端 Skill `skills/delegate-to-pi/SKILL.md` **72 行**，新增测试文件 `tests/remote-bridge.test.ts` **3,656 行**；6d-R1a 净增生产 `+19` 行、测试 `+57` 行；其余 6 个既有 `extensions/` 文件与 `README.md` 均按当前总行数分项列示，零新增第三方依赖。

---

## 6. 分阶段实现规划与执行节奏

采用**“三轮推进、四个实施阶段、两次关键验收”**的方式执行（各阶段按需包含评审后的定向修复与文档提交）：

| 轮次 | 包含阶段 | 建议实现方 | 验收与门禁 |
| :--- | :--- | :--- | :--- |
| **第一轮** | `6a`（已完成） | 强模型（Gemini） | 真实 `pi 1.11.0` 探针证据确认、配置单测通过、文档与实测一致 |
| **第二轮** | `6b`（`6b R9` 已通过 GPT 独立验收） | 强模型（Gemini） | 完整状态机、`/bridge __dispatch` + ALS 归属、`turn_end` 边界提交、双向后台通知隔离、`/bridge off` 失效边界（含存活委派 `/goal` 及尾回复结算）、`start` 错误码优先级与 `tui-ui.test.ts` 已通过 **GPT 独立验收** |
| **第三轮** | `6c` + `6c-R1` → `6d`（开发完成） | 强模型（Gemini） | `6c` 与 `6c-R1`（`1ee9a4f`）已通过独立验收。`6d` 已完成权限诊断、路由修复与跨端 Skill 接入，剩余场景在日常使用中补验。 |

### 阶段 6a · 公共配置扩展与 Skill / Goal 展开实机核验（已完成）
- **实现需求**：在既有 `pi-config.ts` 中增加 `piKit.bridge.autoStart`；在真实 `pi 1.11.0` RPC 进程中确认 `sendUserMessage(..., { expandPromptTemplates: true })` 对 `/skill:...` 与 `/goal ...` 的真实展开与建态行为。
- **具体改动点**：
  1. 跑通第 3 节 6a 实机核验并保留探针证据（检查 Mock 模型实际收到的消息正文与 Goal 状态，避免“未知 Skill 当普通文本发送”导致的假通过；已发现并写入前导空白需 `trimStart()` 的约束）；
  2. 修改现有 `extensions/lib/pi-config.ts`（已由优化 10 抽离并被 `web-search-config.ts` 复用），直接追加 `loadBridgeConfig(env)`（仅读全局 `settings.json`，返回 `{ autoStart: boolean }`），**保持 `loadUiConfig()` 与 `web-search-config.ts` 不变**；
  3. 确认 `tsconfig.json` 已包含 `bridge/**/*.ts`（已核实第 20 行已预留）；
  4. 在 `tests/remote-bridge.test.ts` 补充配置单测（缺省 `false`、`true`、BOM、非法类型报错脱敏、忽略工作区 `.pi/settings.json`）。
- **验收条件**：
  - `node --test tests/web-search.test.ts tests/tui-ui.test.ts tests/remote-bridge.test.ts` 全绿；
  - `npm run typecheck` 通过（依赖优化 11）；
  - 独立提交：`feat(config): add bridge autoStart config to pi-config`。

### 阶段 6b · Pi 扩展侧 `remote-bridge` 与公共 Socket 客户端
> **实施与验收建议**：阶段 6b 承载了整个阶段 6 最核心的状态机与跨模块协同。实现时建议**内部分两步开发、最后合并为一个提交**：① Socket、客户端、路由与基础任务生命周期；② 后台 Bash、`/goal`、取消清理与竞态测试。**完成后必须通过独立评审验收再进入 6c。**
- **实现需求**：Pi 支持 `/bridge on [name] | off | status`（`tui`/`rpc` 显式开启，`autoStart` 仅限 `tui`）；监听 `0o600` Unix Socket；实现 `info` / `start` / `wait` / `cancel`、完整内部状态机（`starting` 看门狗、普通异步 Bash 追踪、`/goal` 终态映射、取消与最近 20 条终态缓存）；支持 `bridge/client.ts` 探测与防误投递路由。
- **具体改动点**：
  1. 最小扩展 `extensions/lib/runtime-state.ts`（`bridgeTaskId`、`currentRunBridgeTaskId`）、`extensions/lib/bg-task-manager.ts`（`RunBashRequest["meta"]` 透传 `bridgeTaskId`）、`extensions/modules/async-bash.ts`（透传与回调）、`extensions/modules/goal-mode.ts`（保留既有 `onGoalStopped`，追加 `onGoalTerminal` 与 `stopActiveGoal`）；
  2. 新增 `extensions/lib/bridge-socket.ts` 与 `extensions/modules/remote-bridge.ts`，采用 `/bridge __dispatch <nonce>` 内部跳板 + `AsyncLocalStorage` 显式归属与集中 `trySettle`/`finishTask` 生命周期，复用 `JsonlLineSplitter` 与 `capTextToUtf8Bytes`，并对外暴露 `interceptStaleBeforeAgentStart` / `onSessionStart` / `onSessionTree` / `onSessionShutdown` / `onAgentSettled` 供单入口按序编排；
  3. 在 `extensions/index.ts` 中于 `registerGoalMode` **之后**注册 `remote-bridge`（保证 `agent_settled` 先由 `goal-mode` 推进状态），并在 `session_start` / `session_tree` 中于 `restoreBranch(ctx)` **之后**调用 `remoteBridge.onSessionStart(ctx)` / `onSessionTree(ctx)`，在 `session_shutdown` 中调用 `onSessionShutdown()`；
  4. 新增 `bridge/client.ts`，实现 NDJSON 请求收发、目录扫描并发探测（跳过死 socket）及 `target`/`cwd` 唯一匹配路由；
  5. 核对并按需同步 [tests/tui-ui.test.ts:1040-1084](../../tests/tui-ui.test.ts#L1040-L1084) 中对 `agent_settled` 监听数量与顺序的断言（若 `remote-bridge` 新增独立 `agent_settled` 监听而非经 `index.ts` 统一分发）；
  6. 在 `tests/remote-bridge.test.ts` 中通过显式 `/bridge on`（真实 `pi --mode rpc` + Mock 模型）与单测覆盖以下必测状态转换：
     - 权限位 `0o700`/`0o600`、非 TUI 模式（`json`/`print`/`rpc`/`subagent`）下 `autoStart: true` 不自动创建 socket；
     - 两个客户端同时 `start`：仅一个成功，另一个 `BUSY`；用户手动 `/goal` 处于 `waiting_bg` 时外部 `start` 返回 `BUSY`；多窗口同 `cwd` 歧义报错；死 socket 过滤；
     - 不触发模型的斜杠命令（如 `/plan status`、`/bridge off`、`/goal status`）→ `UNSUPPORTED_COMMAND`；`/plan` 下发 `/goal` → `PLAN_MODE_ACTIVE`；
     - 模型启动失败 / 未在 `startTimeoutMs` 内收到 `agent_start` → 返回 `failed`，不永久等待；
     - 普通任务启动后台 Bash：第一次 `agent_settled` 不提前完成；后台 Bash 空闲经 `/bridge __wake` 唤醒模型后返回最终处理结果；**后台 Bash 在本任务自身流式运行期完成（经 `turn_end` 边界提交 `entry_appended(custom_message)`、保持单 `agent_start`）**；以及 **R4 + R5 + R6 双版本竞态回归**（在 `pi 1.11.0` 与仓库 `pi 1.8.0` 双版本真实 RPC 验证）：
       - **R4 延后唤醒隔离（E2E-A~E）**：手动插话期间后台完成本地延后，直接 `abort` 或 `clear_queue + abort` 后 A 结算 `failed`、B 零污染；`cancel(A)` 在 `one-at-a-time`/`all` 下均完整保留手动后台 M 与手动 `followUp`；`__wake` 交接窗口内 `cancel` / `session_tree` / `/bridge off` 触发 0 次 `bg-task-done` 与 0 次 LLM 调用；双后台同在手动 run 结束时 FIFO 逐一独立唤醒无丢失无重复；
       - **R5 `turn_end` 边界提交回归（R5-A~F）**：`cancel` / `abort`（含立即衔接 B 与插话人工追问）在 `one-at-a-time`/`all` 下完整保留 `MY_FOLLOWUP`、历史纯净与 B 真实未中止；`clear_queue` 仅取回人工追问而不卡死 Bridge、`clear_queue + abort` 后 B/C 保持单 `agent_start`；真实前台工具不抢占自然续跑、保留前序扩展 boundary entries、同 run 双后台 FIFO、HTTP 400 不续跑且运行中孤儿后台被丢弃；末次 `turn_end` 后交接窗口与异步 `agent_settled` 扩展并发均正常隔离；
       - **R6-A / R8–R9（普通委派与手动 `/goal` 交叉 + 孤儿丢弃 + 委派 `/goal` 含 `/bridge off` 五模式反向隔离）**：`control`（无手动 Goal 正常 `A_PROCESSED`）、`live`（手动 `/goal` 活跃期间 `wait(A)` 保持 `running`、手动指导请求不含 A 通知且不扣预算、`/goal stop` 后自动唤醒 A 返回 `A_PROCESSED` 恰好处理 1 次）、`orphan`（A HTTP 400 失败后遗留后台在 `triggerTurn=false` 下仍于发送前丢弃，手动 Goal 与后续历史探针均零污染）、以及 5 组参数化委派 `/goal` 场景（`delegated-goal`、`delegated-goal-before-off`、`delegated-goal-off`、`delegated-goal-reopen`、`delegated-goal-tail`：覆盖不关闭、M 完成后关闭、关闭后 M 完成、`off → on` 后 M 完成与新任务 B，以及 `goal_complete` 成功后最终回复未结算尾窗口内 M 完成，均校验 `goalWakeReq` 仅含 `GOAL_BG_DONE` 不含 `RESULT_M_DG`、`firstSettled` 前不混入 `M_DG_FINAL`、`countStarts === 2`、M 在 Goal 结算后独立唤醒 1 次并写 `HANDLED`）；单测同步覆盖 `/bridge off` 后 `goal_complete` 尾窗口 `M1 -> M2` FIFO 排空、空闲 `/goal stop` 立即清理与后续普通人工 `/goal` 不受影响；
       - **R6-B & R6-C（P1-2：人工后台双向反向隔离与生命周期）**：覆盖 `manual-first`、`after-A`、`during-A`、`settled-window`（异步 `agent_settled` + `pendingWakeDispatch.owner==="task"` 交接窗）、`before-start-window`（前置异步 `before_agent_start` + `hasSentWake(A)` 交接窗）、`cancel`、`error`、`abort-esc`（真实 `Esc`/`abort` 经 `triggerTurn: false` 被动落盘、0 额外 `agent_start`）与 `multi-manual`（多条人工后台 FIFO 排空）；校验 A 始终保持干净 `finalSummary="A_FINAL"`、`turns`/`toolCalls` 未被污染、人工 M 真实执行 Bash 工具写入 `manual-proof` 并返回 `M1_FINAL`、无 `__wake` 正文泄漏；
       - **R7（`/bridge off` 生命周期失效与 `start` 错误码优先级恢复）**：R7-A/D（等待后台期间关闭 Bridge 不杀 Bash、客户端得 `BRIDGE_CLOSED`、旧后台 0 LLM/无 `old-proof`、人工后台 M 正常处理 1 次写 `HANDLED`、`/bridge off` → `/bridge on` → B 流式期间旧 A2 不逃逸、运行中 LLM 不被中止且其在 `/bridge off` 后新起的晚到后台同样丢弃）、R7-B/C（慢速 `input` 双加载顺序与前置扩展阻塞 `"sent"` `before_agent_start` 窗口内关闭 Bridge，均 0 LLM/工具调用且后续人工与新委派正常）、单测覆盖流式 `/bridge off` 后人工 `M1 -> M2` FIFO、live/starting `/goal`、`onSessionShutdown` 清空全部集合，以及 `INVALID_PARAMS > NO_MODEL > BUSY > UNSUPPORTED_COMMAND/INVALID_PARAMS > PLAN_MODE_ACTIVE` 同步优先级与 `dispatchTask` 二次复检；
       - **边界防卡死、单测拆分与 TUI 联动**：原超长单测拆分为 4 组独立生命周期单测，补充覆盖空闲/流式 `CANCEL_FAILED` 排空人工唤醒、`stale_run` 排空、`starting` 窗暂存与启动失败排空、`session_tree` 跨分支清理与 `/bridge off` 保留人工唤醒；TUI 在委派或人工延后唤醒待派发期间抑制过早 `✓ done` 与 BEL 并保留累计耗时，且真实用户 `abort` 不再被伪装为 `✓ done`；
     - `/goal` 等待后台任务保持 `running`；`waiting_bg` 期间执行 `/goal stop` 时等待客户端立即收到 `cancelled`；`/goal` 预算耗尽返回 `failed`；
     - **后台等待期间切换分支（`session_tree`）**：确认 `restoreBranch` 先递增 `branchEpoch`，随后 `remote-bridge` 将旧委派任务结算为 `cancelled`（`"session branch changed"`），且切分支后新任务可正常 `start`；
     - `cancel` 发生在普通后台 Bash 等待期间与 `/goal` `waiting_bg` 期间：终止关联后台 Bash、停止 `/goal` 并统一结算为 `cancelled`；**断言外部 `wait` 收到 `cancelled` 时关联后台进程已实际终止，且任务仅结算一次**（不会因 `onGoalTerminal` 抢先结算）；重复发送 `cancel` 幂等返回 `cancelling`；
     - 长轮询超时后二次 `wait`、`wait` 间隙刚好完成不丢结果；
     - `/bridge off`、`/reload` 与 `session_shutdown`：所有等待客户端收到错误退出，socket 文件被清理；
     - 静态系统提示词前缀与有序 `tools[]` 字节不变。
- **验收条件（当前状态：`6b R9` 已通过 GPT 独立验收）**：
  - `npm run typecheck`、`./node_modules/.bin/tsc --noEmit --noUnusedLocals --noUnusedParameters`、`git diff --check` 零错误（相对 `8563c0c` 零新增 `as any` / `@ts-ignore` / `@ts-expect-error` 与 `>120` 字符新增行）；
  - 本机 `pi 1.11.0`：`node --test --test-isolation=none tests/remote-bridge.test.ts tests/tui-ui.test.ts tests/async-bash-e2e.test.ts tests/goal-e2e.test.ts tests/phase1-pi-e2e.test.ts tests/read-line-numbers.test.ts` **99/99** 全绿 + 关键竞态 **3×15** 连续通过；
  - 仓库 `pi 1.8.0`：`npm test` **173/173**、`npm run eval` **11/11** 全绿 + 关键竞态 **3×15** 连续通过；`npm pack --dry-run` 正常；
  - 6b 阶段提交：基线 `8563c0c`（含 R1–R8）；R9 提交为 `645e3b3`（R9a 保留脱离委派 `/goal` 隔离至 `agent_settled` 结算与 `delegated-goal-tail` 回归）与 `b103954`（R9b 文档修订）。

### 阶段 6c · 薄 CLI（`pi-bridge`）与并发 Stdio MCP Server（`pi-bridge-mcp`）（已通过 GPT 独立验收，含 `6c-R1` 修复）
- **实现需求**：在同一 `bridge/client.ts` 上提供 CLI 与并发 Stdio MCP 双入口，支持不同客户端用相同的 `bridgeId` 和 `taskId` 接管等待，并保证长轮询期间 `pi_cancel` 不被阻塞。
- **具体改动点**：
  1. 新增 `bridge/cli.ts`（`#!/usr/bin/env node`，支持 `list` / `start` / `wait` / `run` / `cancel`，支持 `--stdin` 与 `--task-file`）；
  2. 新增 `bridge/mcp-server.ts`（`#!/usr/bin/env node`，NDJSON 并发 Stdio JSON-RPC 2.0，暴露 `pi_list` / `pi_start` / `pi_wait` / `pi_cancel`）；
  3. 更新 `package.json` 的 `files` 与 `bin` 字段（同步 `package-lock.json` 根包 `bin` 元数据）；
  4. 在 `tests/remote-bridge.test.ts` 新增集成测试：
     - MCP `initialize` / `notifications/initialized`（无响应） / `tools/list` / 错误码 `-32700`、`-32600`、`-32601`、`-32602` 与工具业务错误 `isError: true`；
     - **并发取消**：MCP 挂起 `pi_wait(30)` 期间，在同一连接发送 `pi_cancel`，确认 `pi_cancel` 立即得到响应且 `pi_wait` 随之返回 `cancelled`；
     - **跨客户端接力**：MCP `pi_start` → MCP `pi_wait(1)` 返回 `running` → CLI `pi-bridge wait <taskId>` 接管并拿到完整终态结果；
     - **MCP 重启容错**：任务完成后杀掉并重启 `mcp-server.ts` 进程，CLI 与新 MCP 仍能从 Pi 缓存取回该 `taskId` 的结果；
     - **同目录双窗口路由**：同一 `cwd` 启动两个 Bridge，通过 `pi_start` 返回的 `bridgeId` 显式传 `target` 完成 `pi_wait` 与 `pi_cancel` 精确路由（省略 `target` 时报错）。
- **验收条件**：
  - 全量仓库测试 `npm test` 与 `npm run eval` 全绿；
  - `npm run typecheck` 与 `./node_modules/.bin/tsc --noEmit --noUnusedLocals --noUnusedParameters` 通过（覆盖 `bridge/cli.ts` 与 `bridge/mcp-server.ts`）；
  - `npm pack --dry-run` 确认发布包包含 `bridge/client.ts`、`bridge/cli.ts`、`bridge/mcp-server.ts`，排除 `tests/` 与 `tsconfig.json`。Skill 文件的打包结果见 6d。
  - `bridge/mcp-server.ts` 与 `bridge/cli.ts` 具备可执行权限（`100755`），实际直接执行两个 `bin` 入口（如 `./bridge/cli.ts list` 与向 `./bridge/mcp-server.ts` 发送 `initialize`）均正常响应，零新增第三方依赖；
  - *(注：Node.js 24 默认禁止对 `node_modules/` 内的 `.ts` 文件执行原生类型剥离，因此本阶段仅支持直接指向仓库源码路径或源码软链接方式运行 `pi-bridge` / `pi-bridge-mcp`，不为此提前引入构建工具。)*
  - 独立提交：`feat(bridge): add pi-bridge CLI and zero-dependency stdio MCP server`。
- **验收记录（`6c` 与 `6c-R1` 均已通过独立验收）**：
  - **6c 主提交（`bc6b755`、`8dc1cf9`）**：`bridge/cli.ts` 114 行（`100755`）、`bridge/mcp-server.ts` 221 行（`100755`），`tests/remote-bridge.test.ts` 净增 `+374` 行；双版本 `Phase 6c` 4/4、并发取消与跨客户端接力 3×2/2、`npm test` 177/177、`npm run eval` 11/11、`npm pack --dry-run`（36 文件）与入口直跑均通过。
  - **6c-R1 定向修复（`1ee9a4f`，已通过独立验收）**：统一校验 `initialize`/`ping`/`tools/list` 可选对象 `params` 与 `protocolVersion`（`bridge/mcp-server.ts` `+3` 行，现 224 行），并在 `tests/remote-bridge.test.ts`（`+12` 行）补齐 `-32602` 回归及断开 MCP 前后 `pendingWait` 挂起与退出断言。

### 阶段 6d 跨端 Skill 与真机验收

**开发完成。** CLI、MCP 和跨端 Skill 已可使用。下列验收条件保留原定范围，实际覆盖情况和待验收项分别列出。

- **实现需求**：沉淀 AGY/Codex 通用协作 Skill 与接入说明，并在真实 `tmux` + `pi` TUI 及跨端环境下走通完整闭环。
- **具体改动点**：
  1. 新增 [delegate-to-pi](../../skills/delegate-to-pi/SKILL.md)，覆盖选窗、分批、CLI 静默等待、MCP 接管与独立验收。公开版默认派发普通任务，按 §4.7 决定是否提交。
  2. 在 [README.md](../../README.md) 和 §7 说明 CLI、MCP 接入及 Skill 整目录软链接与独立副本的更新方式。
  3. 6d-R1a（`efeaee7`）修复 `bridge/client.ts` 权限诊断（`BRIDGE_PERMISSION_DENIED`，`+19` 行）并补齐单元回归（`tests/remote-bridge.test.ts` `+57` 行）；
  4. 同步修订本文档与 [docs/phases/README.md](README.md)（保留完整验收标准，清晰区分本轮实测、此前独立验收证据与剩余待验收项）。
- **验收条件（真机手工核验，保留完整标准不降级）**：
  - 创建 `skills/delegate-to-pi/SKILL.md` 后复验 `npm pack --dry-run`，确认实际 Skill 文件进入发布包；
  - 在 `tmux` 中启动 `pi`（测试 `/bridge on` 与 `autoStart: true`），detach/reattach 后仍在线；
  - 外部 Skill 按第 7 节安装后，通过真实 A/B + 反向对照核实 Pi 静态系统提示词前缀与 `tools[]` 字节级不变；
  - Antigravity 与 Codex 分别注册 `pi-bridge-mcp` 并成功列出 4 个工具，并记录两者的终端沙箱对 `/tmp` Unix Socket 的实际行为；
  - 从 Antigravity（或 Codex）委派一个包含 `/skill:implementation-review-loop`（或 `/skill:implement-plan-iterations`）的小任务：终端 TUI 实时看到流式输出与 `reviewer` 子代理执行，Pi 验证通过后自主创建本地 Conventional Commit（不 `git push`），外部强模型经 `baseline..HEAD` 独立验收，并补充验证非提交任务与同 `bridgeId` 定向修复；
  - 用 180–210 秒长实验分别验证纯 CLI 直接等待、CLI 等待中断后 MCP 用原 ID 接管、派发前 CLI 不可用时全程使用 MCP。每组均应只启动一次并拿到终态与产物。另模拟派发响应丢失，确认不会重复提交。
  - 同步验证：人在 TUI 中按 `Esc` 中断任务时，外部立刻收到 `cancelled` 且后续任务可恢复。
- **补充验证记录**（仓库提交 `fba375a` 与安装版提交 `dc73dba` 仅文档有差异）
  - 在 **Pi 1.12.0** 中使用隔离配置和安装版扩展启动真实 TUI。开启 `autoStart` 后，`pi-bridge list --cwd` 找到一个目录匹配的空闲窗口。未向该窗口派发任务。
  - [remote-bridge.test.ts](../../tests/remote-bridge.test.ts) 的 **7 项定向回归全部通过**，覆盖权限与路由、RPC 下的 Skill 展开和静态前缀、CLI/MCP 协议、并发取消、等待接管与多窗口隔离。RPC 测试使用本地模拟模型。
  - **Codex** 已注册四个 MCP 工具，`pi_list` 和 CLI 均可查询。Codex CLI `0.180.0` 隔离测试中，显式调用独立副本时首次请求包含一次完整正文，普通对话未加载该 Skill。Pi `1.12.0` 能发现该副本，默认提示词中不包含它。
  - `npm pack --dry-run` 列出 **38 个文件**，包含 Bridge 三个文件及 `skills/delegate-to-pi/` 下的 `SKILL.md` 和 `agents/openai.yaml`，不含 `tests/` 或 `tsconfig.json`。
- **此前的集成验证与独立验收记录**
  - **CLI 优先流程**已用 Pi 1.12.0 RPC 和本地模拟模型做过隔离验证。CLI 启动任务后中断其等待进程，再由 MCP `pi_wait` 用原 ID 拿到 `completed`，模型只收到一次请求。真实模型自主选择通道仍待验收。
  - 以下历史记录中的等待层级沿用当时的 MCP 优先流程。
  - **本地实测（Gemini，程序/Mock 驱动）**：
    1. **6d-R1a 权限诊断（`efeaee7`）**：`bridge/client.ts` 对 `readdir` 与探测阶段全部受限（`EPERM`/`EACCES`）返回 `BRIDGE_PERMISSION_DENIED`，混合正常 Bridge 时保留正常发现与 `cwd` 语义，纯死 Socket 保留 `[]`/`BRIDGE_NOT_FOUND`；双版本定向回归 6/6 与只读独立评审通过。
    2. **6d-R1b CLI 跨项目路由实测**：隔离启动 `repo-a`、`repo-b` 双 Pi RPC Bridge；在 `repo-a` 执行 `list --cwd repo-b` → 绑定 `bridgeId` 后执行 `run --stdin --target` 与 `start` + `wait --target`，验证仅 `repo-b` 收到任务（`repo-a` 0 请求）且 `wait` 无重复启动。
    3. **静态前缀 A/B 与反向对照（真实 Pi `1.11.0` + 修改后 `SKILL.md` 软链 + Mock 模型）**：B 组 `get_commands` 确认发现 `skill:delegate-to-pi`，`systemText` 与 `toolsJson` 与未安装组字节级一致；临时副本删除 `disable-model-invocation: true` 后进入 Pi 系统提示词（不将临时目录字节数作为固定常量）。
    4. **真实 `tmux` + Pi `1.11.0` TUI 自动化 PTY 验证**：默认关闭、`/bridge on`/`status`/`off`、`autoStart: true`、detach 状态后台 Bash 与完成条、自动化 PTY `Escape` 返回 `cancelled` 及后续恢复通过（非人工物理按键）。
    5. **Antigravity 标准终端沙箱 + 第 2 层后台 CLI 185s 实验（`185.063s`）**：`BypassSandbox: false` 下 `./bridge/cli.ts` 可直接连 `/tmp/.../pi-kit-bridge-<uid>/b-*.sock`；实测 3 轮 45s MCP `pi_wait` 返回 `running` → Antigravity 后台 CLI `./bridge/cli.ts wait` 接管并经 reactive wakeup 自动回收 `completed`（产物 `LONG_EXP_OK`、`expExecCount=1`、后续任务正常）。
    6. **Mock 驱动隔离 Git 委派闭环**：验证 `/skill:implementation-review-loop` 展开、真实 `subagent(reviewer)` + `git_read`、自主 Conventional Commit（不误提交无关文件、已提交后经 `baseline..HEAD` 验收）、非提交任务与同 `bridgeId` 定向修复新建独立提交。
  - **此前外部 GPT 独立验收结果（历史独立验收记录，程序/Mock 驱动）**：
    1. **Codex MCP 四工具真实调用**：`codex-cli 0.173.0` + 隔离 `CODEX_HOME` + 真实 Codex App Server + 真实 `bridge/mcp-server.ts` + 真实 `tmux` Pi `1.11.0` TUI（本地 Mock 模型），经 `mcpServer/tool/call` 实测调用 `pi_list`、`pi_start`、`pi_wait`、`pi_cancel` 全部成功且取消后可恢复（尚未验证真实付费强模型自主读 Skill 委派）。
    2. **特定环境 Codex Unix Socket 沙箱实测**：在实测的 Codex 桌面沙箱与独立 Codex Linux sandbox 中，`/tmp` Socket 文件可见但 `connect` 返回 `EPERM`，同机宿主侧 CLI 与 MCP 均正常（修复前沙箱 CLI 误返 `[]`/`BRIDGE_NOT_FOUND`，6d-R1a 已修正为 `BRIDGE_PERMISSION_DENIED`；该结论限定于实测环境，不泛化所有宿主）。
    3. **第 4 层纯 MCP 185s 持续等待验证**：保持默认 45s 长轮询，5 轮累计时间依次为 `45.003s`（`running`）、`90.006s`（`running`）、`135.008s`（`running`）、`180.012s`（`running`）、`185.023s`（`completed`），仅启动 1 次、产物达标、后续任务正常（与上述 Antigravity 后台 CLI `185.063s` 实验为两组独立验证，均属程序驱动，尚未验证真实强模型自主选择降级路径）。
    4. **Skill 静态提示词独立复核**：复核确认真实 Pi 发现软链 `delegate-to-pi`，保留 `disable-model-invocation: true` 时 `systemText` 与 `tools` 字节级不变，移除后进入系统提示词。
- **日常使用中待补验的场景**
  1. 在 Antigravity 注册 MCP，确认四个工具可见并在真实对话中调用。
  2. 用真实模型按 Skill 完成委派、Pi 按约定提交、外部独立验收和同窗口修复。
  3. 记录静默等待期间的模型调用次数，确认命令结束后能否自动恢复验收。
  4. 按上述长实验条件核验真实模型的通道选择、等待接管和派发响应丢失时的防重发行为。
  5. 在 TUI 中手动按 `Esc`，核实取消和后续恢复。此前仅验证了自动化 PTY 输入。

---

## 7. 接入配置示例

按 [README 安装与更新](../../README.md#安装与更新) 安装 Git 包。下文的 `/path/to/pi-extension` 均替换为 `pi list` 显示的**安装目录绝对路径**。Node.js 24 默认禁止直接执行 `node_modules/` 下的 TypeScript 源码。

### 7.1 开启 Pi 端监听

在目标 Pi TUI 执行 `/bridge on`，用 `/bridge status` 确认窗口与监听状态。只用 [CLI](../../README.md#tui-远程委派桥可选) 时，到这里就可以派发任务。

如需自动开启，在全局 `~/.pi/agent/settings.json` 中合并以下配置。扩展会忽略项目 `.pi/settings.json` 中的同名字段。

```json
{
  "piKit": {
    "bridge": { "autoStart": true }
  }
}
```

### 7.2 注册 MCP（可选）

本项目的 MCP Server 使用标准输入输出（stdio）。配置后由客户端启动子进程，无需手动运行 `mcp-server.ts` 或另开端口。客户端启动 MCP Server 不会启动 Pi 或开启 `/bridge`。

CLI 和 MCP 的进程权限可能不同。若 CLI 报 `BRIDGE_PERMISSION_DENIED`，先核对 Socket 访问权限。若 MCP 可连接，可用原 `bridgeId` 和 `taskId` 继续 `pi_wait`，避免重复派发。

若 Codex 需要沙箱外执行 CLI，按需授权正式安装目录下的入口和子命令。常用的是 `list`、`start --stdin` 和 `wait`，取消时才用 `cancel`，Skill 无需 `run`。持久授权会沿用到同一路径的后续版本，避免放行整个 Node 解释器或开发仓库中的脚本。

在所用客户端中添加以下配置。若已注册 `pi-bridge`，只需把原有的 `args` 改为安装副本中的脚本路径，再重连服务。

- **Antigravity** 使用 `~/.gemini/config/mcp_config.json`。
  ```json
  {
    "mcpServers": {
      "pi-bridge": {
        "command": "node",
        "args": [
          "/path/to/pi-extension/bridge/mcp-server.ts"
        ]
      }
    }
  }
  ```
- **Codex** 使用 `~/.codex/config.toml`，也可通过 `codex mcp add pi-bridge -- node /path/to/pi-extension/bridge/mcp-server.ts` 注册。
  ```toml
  [mcp_servers.pi-bridge]
  command = "node"
  args = ["/path/to/pi-extension/bridge/mcp-server.ts"]
  ```
  若要保留配置并停用服务，可在该表中添加 `enabled = false`，详见 [Codex MCP 指南](https://developers.openai.com/codex/extend/mcp)。

### 7.3 安装跨端 Skill（可选）

Skill 默认使用 CLI，纯 CLI 环境可跳过第 7.2 节。需要在 CLI 受限时切换到 MCP，才需注册相应服务。首次接入时按需创建以下软链接。若已有指向开发仓库的链接，先核对并改指安装目录，无需修改 `SKILL.md`。以后运行 `pi update <source>` 更新扩展后，外部客户端重新加载 Skill 即可使用新版。

```bash
pi_kit='/path/to/pi-extension'
# Codex
mkdir -p "$HOME/.agents/skills"
ln -s "$pi_kit/skills/delegate-to-pi" "$HOME/.agents/skills/"
# Antigravity
mkdir -p "$HOME/.gemini/config/skills"
ln -s "$pi_kit/skills/delegate-to-pi" "$HOME/.gemini/config/skills/"
```

如需定制工作流，可跳过上面的软链接，在用户 Skill 目录中保存 `delegate-to-pi/` 的独立副本，包含 `SKILL.md` 和 `agents/openai.yaml`。先确认目标目录不存在，避免通过已有软链接写入安装副本。将个人规则直接合并到本地 `SKILL.md`，更新扩展后手动对比并合并两份文件的变化。Pi 更新会清理 Git 安装副本中的未跟踪文件，个人文件请保存在安装目录外。

- **加载规则**：
  - **Pi `1.11.0`**（`package-manager.js:2199, 2240`、`skills.js:262, 283-284`）：自动扫描 `~/.agents/skills/`（及受信任项目 `.agents/skills/`），但 `formatSkillsForPrompt` 会过滤掉 frontmatter 含 `disable-model-invocation: true` 的 Skill（已通过 A/B + 反向对照实测验证字节级零污染）。
  - **[Antigravity](https://antigravity.google/docs/skills)** 可读取共享目录 `~/.agents/skills/`，同名 Skill 优先使用 `~/.gemini/config/skills/`。用 `/delegate-to-pi` 显式调用。描述和正文要求仅手动触发，官方文档未说明支持 Pi 或 Codex 的禁用隐式调用字段。
  - **[Codex](https://developers.openai.com/codex/skills/)** 支持用户级目录 `~/.agents/skills/delegate-to-pi` 的软链接。随包提供的 [agents/openai.yaml](../../skills/delegate-to-pi/agents/openai.yaml) 设置 `policy.allow_implicit_invocation: false`，通过 `$delegate-to-pi` 或 Skill 选择器显式调用。启动后仍按 §4.7 选择实施工作流。
