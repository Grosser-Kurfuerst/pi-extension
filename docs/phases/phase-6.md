# 阶段 6 详细实现文档：TUI 远程委派桥（Unix Socket Bridge + MCP + CLI + 跨端 Skill）

> **状态**：实施中（`6a` 已完成，待 `6b`；已完成两轮源码评审与执行规划修订，已同步优化 10–12 代码布局及 `pi 1.11.0` 验收要求）
> **前置依赖**：[优化 11 · 静态类型检查](../optimizations/11-static-typecheck.md) 与 [优化 12 · 整体代码质量与可维护性优化](../optimizations/12-code-quality-and-maintainability.md)（均已完成）
> **适用基准**：本机官方 `pi 1.11.0`（唯一实机验收版本；仓库 `node_modules` 保留 `1.8.0` 不顺手升级）、Node `v24+`（原生执行 `.ts`）、Linux / macOS（POSIX Unix Domain Socket）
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
2. **双薄壳入口（MCP 为主 + CLI 承接长实验等待）**
   - 底层共享同一个 `bridge/client.ts` Unix Socket 客户端与 `remote-bridge.ts` 内存任务表（`taskId` 归属 Pi 扩展侧）。
   - **MCP Server（主力）**：提供 `pi_list` / `pi_start` / `pi_wait`（默认 45s 长轮询，适配常见的 60s 客户端默认超时） / `pi_cancel`，强类型 JSON Schema、零 Markdown 转义坑、免终端沙箱网络审批。
   - **CLI（`pi-bridge`）**：极薄命令（`list` / `start` / `wait` / `run` / `cancel`）。当任务超过 3 次 MCP `pi_wait`（约 2.5 分钟）仍处于 `running`（如 15–60 分钟长实验）时，在宿主支持后台终端的情况下执行 `pi-bridge wait <taskId> --target <id>` **无损挂接到同一个正在运行的任务上**，借助宿主终端后台静默等待（0 轮强模型空转）。
   - 即使 MCP Server 重启或 CLI 进程被杀，终端里的 Pi TUI 与正在运行的实验不受任何影响；Pi 扩展在内存中保留最近 20 条已完成任务结果，切换间隙任务刚好完成也不会丢失结果或死等。
3. **全自动等待闭环（不中途挂起交还人工，按宿主能力降级）**
   - 常规任务：MCP `pi_start` → MCP `pi_wait(45)`（最多连续 3 次）。
   - 长实验按宿主实际支持的能力依次降级，直到拿到终态（不依赖所有客户端都具备同一种后台能力）：
     `MCP 短轮询（≤3 次） → 宿主后台 CLI（pi-bridge wait） → 宿主定时唤醒（如 AGY schedule + pi_wait） → 继续 MCP pi_wait 长轮询`。
   - 第一版**单任务串行**：每个 Pi TUI 同时严格只允许 **1 个**外部委派任务，**不提供外部 `steer`/`followUp` 启动模式**；外部派活遇到忙碌一律返回 `BUSY`（用户本人仍可随时在 TUI 中敲键盘插话或按 `Esc` 中断）。
4. **开关策略：沿用 Pi 全局 `settings.json`，不新增环境变量**
   - 复用[优化 09](../optimizations/9-web-search-pi-config.md)确立的全局 `piKit` 配置约定：仅读取 `resolveAgentDir(env)` 下的 `settings.json`（默认 `~/.pi/agent/settings.json`），**严格忽略工作区 `.pi/settings.json`**（防止不可信仓库偷偷开启本机 bridge）。
   - 新增 `piKit.bridge.autoStart`（boolean，默认 `false`）：
     - `false`：手动在 TUI 输入 `/bridge on [name]` 开启监听；
     - `true`：每次 `pi` TUI 启动时自动开启监听。
   - `autoStart` 严格限定仅在 `ctx.mode === "tui"` 时生效，`subagent`、`--mode json`、`evals` 等非 TUI 进程绝不自动开启。
5. **默认模型与工具范围完全保留**
   - 直接复用目标 Pi TUI 当前正在使用的模型（用户在 TUI 中随时切模型实时生效）。
   - **不禁用 `subagent` 与任何内置工具**，完整保留用户通过 `/skill:implementation-review-loop` + `subagent(reviewer)` 先做一轮初审、再交由 AGY/Codex 异构强模型终审的工作流（注：`/skill:implement-plan-iterations` 会执行 Git 提交，在不自动提交的委派模式下优先使用 `/skill:implementation-review-loop`）。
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
        Session -->|"agent_start / message_end / tool_execution_* / agent_settled"| Bridge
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
- [extensions/lib/runtime-state.ts](../../extensions/lib/runtime-state.ts#L5-L46) 与 [extensions/lib/bg-task-manager.ts](../../extensions/lib/bg-task-manager.ts#L34-L50)（优化 12 已将输出缓冲拆至 `bash-output-buffer.ts`）：仿照 `goalRunId` / `currentRunGoalId` 的既有模式，补充极薄 `bridgeTaskId?: string`（`BgTaskSummary`、`RunBashRequest["meta"]` 内联类型，并在 `runBash` 创建 `BgTaskRecord` 时透传）与 `currentRunBridgeTaskId?: string | null`（`RuntimeState`）；同时复用 `state.goal` 状态。
- [extensions/modules/async-bash.ts](../../extensions/modules/async-bash.ts#L471-L519) 与 [extensions/modules/goal-mode.ts](../../extensions/modules/goal-mode.ts#L77-L85)：在 `AsyncBashOptions`（[32-39 行](../../extensions/modules/async-bash.ts#L32-L39)）增加可选 `onTaskPublished` / `onBgComplete` 回调；在已有的 `GoalModeOptions`（已含 `onGoalStopped`，供 [extensions/index.ts:165-169](../../extensions/index.ts#L165-L169) 清理 TUI 等待时间条）上追加可选 `onGoalTerminal` 回调并暴露 `stopActiveGoal(reason, ctx)`（宿主空闲时同样触发 `onGoalStopped` 清理等待时间条），由 [extensions/index.ts](../../extensions/index.ts) 注入，不引入额外事件总线。
- [tests/helpers/rpc-pi-client.ts](../../tests/helpers/rpc-pi-client.ts)（优化 12 已统一去重）：阶段 6a–6c 的真实 Pi RPC E2E 直接复用现有 `RpcPiClient` 与 `tests/helpers/mock-openai-server.ts`，不再重复实现客户端。
- **单入口注册与生命周期编排顺序要求**：
  - **`agent_settled`**：`registerRemoteBridge` 必须注册在 `registerGoalMode` **之后**（或由 `index.ts` 在 `goal-mode` 之后统一调用），保证 `goal-mode` 先推进 `state.goal` 并派发 `pendingBgWake`，`remote-bridge` 后结算，同时与 `index.ts` 既有的 `agent_before_settle` / `agent_settled` 四态时间条及响铃逻辑兼容。
  - **`session_start` / `session_tree` / `session_shutdown`**：不要让 `remote-bridge.ts` 在 `index.ts` 之前独立注册这三类钩子；由 `registerRemoteBridge` 暴露 `onSessionStart(ctx)` / `onSessionTree(ctx)` / `onSessionShutdown()`，交由 [extensions/index.ts:237-259](../../extensions/index.ts#L237-L259) 在 `restoreBranch(ctx)`（递增 `state.branchEpoch`）**之后**显式调用，避免 `session_tree` 切分支时 `remote-bridge` 读到旧 `branchEpoch` 而漏取消委派任务（同时也保持 `session_start`/`session_shutdown` 单处理器结构）。

---

## 3. 已核实的 Pi 宿主 API 事实（`1.11.0`）与分阶段核验

以下宿主行为已核对本机 `pi 1.11.0` 源码（`~/.pi/agent/install/releases/1.11.0/node_modules/@earendil-works/pi-coding-agent/dist/core/`）并在 `6a` 中完成实机 RPC 探针核验（仓内保留 `1.8.0`）：

| 机制 / API | 已核实签名与行为 | 源码依据 |
| :--- | :--- | :--- |
| **`pi.sendUserMessage`** | `sendUserMessage(content, options?: { deliverAs?: "steer" \| "followUp"; expandPromptTemplates?: boolean }): void`；**返回 `void`**，宿主内部异步执行并 `.catch(err => runner.emitError(...))` 吞错，调用方无法靠同步/Promise 异常判断是否启动成功 | `extensions/types.d.ts:1335-1338`、`agent-session.js:2931-2939` |
| **中止当前运行** | `ctx.abort(): void`（位于 `ExtensionContext`）；同步检查 `ctx.isIdle(): boolean` 与 `ctx.hasPendingMessages(): boolean` | `extensions/types.d.ts:262-270` |
| **事件钩子** | `pi.on` 支持 `agent_start`（`{ type }`）、`before_agent_start`（`messageType: "user" \| "custom"`）、`message_end`（`{ message }`）、`tool_execution_start`（`{ toolCallId, toolName, args }`）、`tool_execution_end`（`{ toolCallId, toolName, result, isError, durationMs? }`）、`agent_settled`（`{ type, aborted }`） | `extensions/types.d.ts:771-925, 1272-1286` |
| **后台 Bash 中止与超时** | 普通异步 Bash 在 `tui`/`rpc` 下默认 `yieldSeconds = 10`、`DEFAULT_MAX_TIMEOUT_SECONDS = 600`；转入后台时调用 `detachAbortListener()`，**单独 `ctx.abort()` 不会杀死后台进程** | `extensions/lib/bg-task-manager.ts:25-26, 864-867` |
| **全局 Skill 扫描** | Pi `1.10.0` 会自动扫描 `~/.agents/skills/`；frontmatter 设置 `disable-model-invocation: true` 时，`formatSkillsForPrompt` 会将其从系统提示词排除 | `package-manager.js:2238-2243`、`skills.js:262, 283-285` |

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
- `/bridge off`：关闭监听并 `unlink` socket 文件（若当前有正在跑的任务，不强杀 LLM run，向所有等待中的客户端返回 `BRIDGE_CLOSED` 错误并停止接受新请求）。`/reload` 会触发 `session_shutdown` → `session_start`，旧 socket 同理清理并通知等待客户端，随后按 `autoStart` 决定是否重新监听。
- 状态栏：开启时通过 `ctx.ui.setStatus("pi-kit-bridge", "BRIDGE" + (name ? ":" + name : ""))` 提示，关闭时传 `undefined` 清除。

### 4.3 Unix Socket 路径与发现（无静态注册表）
- 默认目录：`path.join(os.tmpdir(), "pi-kit-bridge-" + uid)`（目录权限 `0o700`，单测通过 `options.socketDir` 注入隔离）。
- 文件名：`b-<8位随机hex>.sock`（`chmod 0o600`，避免触发 Linux 107 字节 `sun_path` 限制）。
- **无注册表发现**：客户端扫描目录下 `*.sock`，并发发起 `{ id, type: "info" }` 探测（500ms 超时）。`ECONNREFUSED` / `ENOENT` / 超时视为残留死 socket 直接跳过，不返回给调用方。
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
    - **前置同步校验**（顺序执行，失败直接返回 `{ ok: false, error: { code, message } }`，不调用 `sendUserMessage`）：
      1. `task` 非字符串或 `trim().length === 0` → `INVALID_PARAMS`；
      2. `!ctx.model` → `NO_MODEL`；
      3. `!ctx.isIdle() || ctx.hasPendingMessages() || activeTask !== null || state.goal.active` → `BUSY`（包含 `state.goal.active`，防止用户手动启动的 `/goal` 处于 `waiting_bg` 时宿主显示空闲，导致外部委派被 `goal-mode` 当作该 Goal 的补充指令）；
      4. 若 `task.trimStart().startsWith("/")`：**仅放行** `/skill:`（如 `/skill:implementation-review-loop ...`）与 `/goal `（且后跟非空的非 `status`/`stop` 目标，如 `/goal ...`）；其余斜杠命令（如 `/plan`、`/bridge`、`/tasks`、`/model`、`/reload`、`/goal status`）一律拒绝并返回 `UNSUPPORTED_COMMAND`（明确提示外部委派只接受任务提示词、`/skill:...` 或 `/goal <objective>`）。若为 `/goal <objective>` 且 `state.plan.active` 为 `true`，直接返回 `PLAN_MODE_ACTIVE`（避免发出后被 `goal-mode` 静默拒绝导致干等）。
    - **创建任务并进入 `starting`**：同步生成 `taskId`（`t-<timestamp36>-<4hex>`），记录 `startedAt`、`branchEpoch: state.branchEpoch`、`sessionId`、`ownedBgTaskIds = new Set()`、`pendingWakeBgTaskIds = new Set()`，设置内部 `phase = "starting"` 并**同步**占用 `activeTask`（防止两个并发 `start` 同时通过 `BUSY` 校验）。
    - 调用 `pi.sendUserMessage(normalizedTask, { expandPromptTemplates: true })`（其中当 `task.trimStart().startsWith("/")` 时，`normalizedTask = task.trimStart()`，避免前导空白绕过 Pi 的 `text.startsWith("/")` 检查；返回 `void`），启动内部看门狗定时器 `startTimer`（默认 `START_TIMEOUT_MS = 10_000`，单测可通过 `options.startTimeoutMs` 覆写），并**立刻对外返回** `{ ok: true, data: { taskId, status: "running", bridgeId, sessionId, cwd } }`（`starting` 仅为内部状态，不扩大外部协议）。
  - `{ id, type: "wait", taskId: string, timeoutMs?: number }`
    - `taskId` 不存在（既非当前任务也不在最近完成的缓存中，缓存保留最近 20 条终态记录）→ 返回 `NOT_FOUND`。
    - 已是终态（`completed` / `failed` / `cancelled`）→ 立刻返回完整 `TaskResult`。
    - 仍在运行 → 将该请求的 resolver 挂入 `task.waiters` 集合；若传了 `timeoutMs > 0`，到期返回 `{ ok: true, data: { taskId, status: "running", elapsedMs, turns, toolCalls, toolErrors, lastTool } }`；若省略或 `0`（CLI `wait` 模式），则一直挂起到任务进入终态或 socket 关闭。客户端提前断开连接时从 `waiters` 移除，**不影响任务执行**。
  - `{ id, type: "cancel", taskId?: string }`
    - 取消当前活跃任务（无活跃任务或 `taskId` 不匹配返回 `NOT_FOUND`；若已在取消中 `activeTask.cancelling === true`，幂等返回 `{ ok: true, data: { taskId, status: "cancelling" } }` 不重复清理）；按以下契约执行：
      1. **同步标记** `activeTask.cancelling = true` 与 `activeTask.cancelCleanupInProgress = true`（**防提前结算**：在清理完成前，`onGoalTerminal`、`onBgComplete`、`agent_settled`、`session_tree` 均不得抢先结算 `activeTask`，避免 `/goal` 处于 `waiting_bg` 时 `stopActiveGoal()` 触发 `onGoalTerminal` 立即返回 `cancelled` 而后台 Bash 尚未终止）；
      2. 在 `try` 中执行清理：
         - 若 `activeTask.goalRunId` 对应的 `/goal` 仍 `active`，调用 `goal-mode` 提供的 `stopActiveGoal("cancelled by client")` 停止并持久化（防止后续后台唤醒重启 goal）；
         - 对 `activeTask.ownedBgTaskIds` 中所有仍处于 `running` 的后台 Bash 调用 `await asyncBash.manager.killTask(id)`（因为后台 Bash 已解除 AbortSignal 监听，单调 `ctx.abort()` 杀不掉；注意 `killTask()` 内部 `cancelAndKill(graceMs, true)` 会**抑制**后台完成通知，因此**不得依赖 `onBgComplete`** 推进取消流程，需同时从 `pendingWakeBgTaskIds` 移除该 `id`）；
         - 清除 `startTimer`；
      3. 在 `finally` 中置 `activeTask.cancelCleanupInProgress = false`，随后统一收口（若 `!activeTask` 说明已被 `/bridge off` 清理则直接返回）：
         - 若 `!ctx.isIdle()`，调用 `ctx.abort()`（等待 `agent_settled` 见 `activeTask.cancelling === true` 统一结算为 `cancelled`，即使竞态下 `event.aborted === false` 亦然），并返回 `{ ok: true, data: { taskId, status: "cancelling" } }`；
         - 若此时已处于空闲（例如正处于 `starting`、普通后台 Bash 等待态、`/goal` `waiting_bg`，或 `await killTask` 期间原 run 已结束），**立即**将 `activeTask` 结算为 `cancelled`（`error: "cancelled by client"`）、唤醒所有 `waiters`，并返回 `{ ok: true, data: { taskId, status: "cancelled" } }`。
      4. *(与 TUI `Esc` 的区分)*：若用户本人在 TUI 中按 `Esc`，`agent_settled(aborted=true)` 会将 `activeTask` 结算为 `cancelled`，但**不擅自强杀**后台 Bash（保持与阶段 3/4 原生行为一致）；仅外部显式 `cancel` 会连同该任务拥有的后台 Bash 一并终止。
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
- **内部任务状态机与终态判定**：
  ```text
  starting ──(agent_start)──► running ──(存在关联运行中/待唤醒 bg 或 active goal)──► 保持 running
     │                           ├──(正常结束)──► completed
     └─(startTimer 超时/启动失败)─┴──(错误 / goal exhausted)──► failed
                                 └──(abort / pi_cancel / /goal stop / 切分支)──► cancelled
  ```
  1. **启动转换（`starting` → `running`）**：收到 `agent_start` 时清除 `startTimer`、`phase = "running"`，并设 `state.currentRunBridgeTaskId = activeTask.taskId`；若此时 `state.goal.active && state.goal.goalRunId` 且 `activeTask.goalRunId` 尚未绑定，则绑定 `activeTask.goalRunId = state.goal.goalRunId`。若 `startTimer` 到期仍为 `starting` 且 `ctx.isIdle()`，结算为 `failed`（`"Task did not start an agent run within timeout"`）。
  2. **普通异步 Bash 追踪（防长实验提前完成）**：
     - `async-bash` 将 `state.currentRunBridgeTaskId` 透传到 `BgTaskSummary.bridgeTaskId`；任务转入后台发布（`onTaskPublished`）且匹配当前 `activeTask.taskId` 时，加入 `activeTask.ownedBgTaskIds`。
     - 后台任务完成回调（`onBgComplete(event, triggerTurn)`）触发时：
       - 若 `triggerTurn === true`，将该 `id` 加入 `pendingWakeBgTaskIds`（防止在 `pi.sendMessage(..., { triggerTurn: true })` 到模型消费该消息的间隙内被 `agent_settled` 误判完成）；
       - **按消息实际消费移除**：在 `message_end` 中收到 `message.customType === "bg-task-done"` 且 `typeof message.details?.taskId === "string"` 时，从 `pendingWakeBgTaskIds` 中删除对应 `taskId`（不要在 `agent_start` 时统一清空——若后台任务在模型仍在运行时完成，Pi 会经 `followUp` 在当前 run 内直接消费该消息而不产生新的 `agent_start`；参见 [tests/async-bash-e2e.test.ts:204-238](../../tests/async-bash-e2e.test.ts#L204-L238)）；
       - 下一次 `agent_start` 时仅负责重新绑定 `state.currentRunBridgeTaskId = activeTask.taskId`（与 `starting → running` 转换）；
       - 若 `triggerTurn === false`（例如 `decideWake` 返回不唤醒）且此时 `ctx.isIdle()`、`!activeTask.cancelCleanupInProgress` 且没有剩余运行中/待唤醒的关联后台任务（且无关联活跃 `/goal`），立即按终态结算，防止死等。
  3. **`/goal` 协同与终态映射**：
     - 当 `activeTask.goalRunId` 已绑定时，以 `goal-mode` 的 `onGoalTerminal(goal)` 回调与 `state.goal` 为准（解决 `waiting_bg` 期间 `/goal stop` 不再触发 `agent_settled` 的问题）：

       | 关联 Goal 状态 | 判定条件 | Bridge 终态 |
       | :--- | :--- | :--- |
       | `active` | 仍在运行 / `waiting_bg` / `pendingBgWake` | 保持 `running`（不结算） |
       | `completed` | `goal_complete` 正常结束 | `completed` |
       | `stopped` | `stopReason` 为 `GOAL_STOP_REASON_USER`（`"stopped by user"`）、`"aborted by user"` 或 `"cancelled by client"` | `cancelled` |
       | `stopped` | 其他原因（如 `run ended with outcome=error`） | `failed` |
       | `exhausted` | 轮次预算耗尽 | `failed`（`error: "Goal turn budget exhausted"`） |
     - 若 `onGoalTerminal` 触发时 `ctx.isIdle()`（例如 `waiting_bg` 下 `/goal stop` 或延迟唤醒扣费耗尽）且 **`!activeTask.cancelCleanupInProgress`**，**立即结算**；若正在流式运行中，待当前 `agent_settled` 到来时按上表映射结算；若正在执行 `cancel` 清理，交由 `cancel` 的 `finally` 统一结算。
  4. **`agent_settled` 结算顺序**：
     - 先清空 `state.currentRunBridgeTaskId = null`；若无 `activeTask` 或 `activeTask.cancelCleanupInProgress` 直接返回（交由 `cancel` 的 `finally` 统一收口）。
     - 若 `event.aborted === true || activeTask.cancelling` → 结算为 `cancelled`。
     - 若绑定了 `goalRunId`：按上表映射（若仍 `active` 则保持 `running` 返回）。
     - 否则（普通任务）：若 `ownedBgTaskIds` 中仍有 `state.bgTasks.get(id)?.status === "running"` 或 `pendingWakeBgTaskIds.size > 0` → 保持 `running` 返回。
     - 否则：若末条 assistant `stopReason === "error"` 或有 `errorMessage` → `failed`；否则 → `completed`。
     - **切分支守卫**：`session_tree` 触发且 `activeTask.branchEpoch !== state.branchEpoch` 时，旧分支后台任务不会再唤醒当前分支，若此时 `ctx.isIdle()` 且 `!activeTask.cancelCleanupInProgress` 则立即将 `activeTask` 结算为 `cancelled`（`"session branch changed"`）。
  5. **采集 `changedFiles`**：结算时通过 `execFile("git", ["status", "--short"], { cwd, timeout: 5000 })` 与 `git diff --stat` 采集精简变更摘要（非 Git 目录静默省略）。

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

### 4.7 跨端 Skill（`skills/delegate-to-pi/SKILL.md`）
写明：
1. 仅面向外部编排器（Antigravity / Codex），**禁止在 Pi 内部调用自身**。
2. 派活前先给自包含任务（目标文件、约束、明确验收命令；支持直接发 `/skill:implementation-review-loop ...` 让 Pi 先自审），明确要求 Pi 仅修改与自测、**不擅自 `git commit`**（除非用户要求；因此默认不使用会自动提交的 `/skill:implement-plan-iterations`）。
3. **长实验 Bash 超时提醒**：`pi-kit` 的 `bash` 默认硬超时为 **`600s`（10 分钟）**；委派 10 分钟以上的实验时，必须在任务提示中明确要求 Pi 调用 `bash` 时传入足够大的 `timeout`（如 `3600`）。
4. **全自动等待规则（按宿主能力降级）与多窗口路由**：
   - 先调 MCP `pi_start(task, target?)`，**保存返回的 `bridgeId` 与 `taskId`**；后续所有 `pi_wait`、`pi_cancel` 以及 CLI 接管与打回修复**一律显式传入 `target: bridgeId`**（避免同目录多 Pi 窗口下因省略 `target` 触发歧义报错）；
   - 调 MCP `pi_wait(taskId, target=bridgeId, timeoutSec=45)`，最多连续 **3 次**；
   - 第 3 次仍 `running`（长实验）→ 若宿主支持后台终端且可连 socket，转为后台执行 CLI `pi-bridge wait <taskId> --target <bridgeId>` 等待完成；
   - 否则若宿主支持定时器（如 AGY `schedule`）→ 每 3–5 分钟定时唤醒调用 `pi_wait(taskId, target=bridgeId, timeoutSec=45)`；
   - 否则 → 继续使用 MCP `pi_wait(taskId, target=bridgeId, ...)` 长轮询，直至收到终态，**不中途挂起交还人工**。
5. 验收与止损：收到 `completed` 后，强模型必须亲自核查真实 `git diff` 与关键测试输出，不轻信自述；发现问题继续往同一个 `bridgeId` 发精准修复清单；同一问题打回 **2 次** 仍未收敛时，由强模型直接接手修复。

---

## 5. 文件改动清单与规模预估

不引入任何新增第三方 npm 依赖，不改动现有工具 Schema 与系统提示词：

| 文件 | 操作 | 预估行数 | 说明 |
| :--- | :--- | ---: | :--- |
| `extensions/lib/pi-config.ts` | 修改 | +15–25 | 在优化 10 已抽离的公共模块上追加 `loadBridgeConfig`（保留 `loadUiConfig` 与 `web-search-config.ts` 不变） |
| `extensions/lib/runtime-state.ts` | 修改 | +4 | 新增 `BgTaskSummary.bridgeTaskId` 与 `RuntimeState.currentRunBridgeTaskId` |
| `extensions/lib/bg-task-manager.ts` | 修改 | +2 | `RunBashRequest["meta"]` 内联类型增加 `bridgeTaskId?: string` 并在 `runBash` 创建 `BgTaskRecord` 时透传 |
| `extensions/modules/async-bash.ts` | 修改 | +15 | 透传 `bridgeTaskId` 并暴露可选 `onTaskPublished` / `onBgComplete` 回调 |
| `extensions/modules/goal-mode.ts` | 修改 | +15 | 在既有 `GoalModeOptions`（保留 `onGoalStopped`）上追加 `onGoalTerminal` 回调，并暴露 `stopActiveGoal(reason, ctx)`（空闲时同样清理等待时间条） |
| `extensions/modules/remote-bridge.ts` | 新增 | 300–420 | Unix Socket 服务端、`/bridge` 命令、完整状态机、普通后台 Bash & `/goal` 协同、取消与清理 |
| `extensions/index.ts` | 修改 | +18 | 在 `registerGoalMode` 之后注册 `remote-bridge` 并连接回调与生命周期（与现有 `onGoalStopped` 及四态时间条/响铃逻辑兼容） |
| `bridge/client.ts` | 新增 | 120–160 | Unix Socket NDJSON 客户端、并发 `info` 探测、`cwd`/`target` 路由 |
| `bridge/cli.ts` | 新增 | 85–115 | 极薄 `pi-bridge` CLI 入口（`list` / `start` / `wait` / `run` / `cancel`） |
| `bridge/mcp-server.ts` | 新增 | 170–220 | 零依赖并发 Stdio MCP Server（`pi_list` / `pi_start` / `pi_wait` / `pi_cancel`） |
| `skills/delegate-to-pi/SKILL.md` | 新增 | 75–105 | AGY / Codex 通用委派、全自动长任务等待与验收 Skill |
| `package.json` | 修改 | +8 | `files` 增加 `bridge`、`skills`；新增 `bin`（`pi-bridge`、`pi-bridge-mcp`） |
| `tests/remote-bridge.test.ts` | 新增 | 350–520 | 复用 `tests/helpers/rpc-pi-client.ts`，覆盖配置、协议、状态机、路由、MCP 并发、CLI 接力与真实 Pi E2E |
| **合计** | 6 新增 / 6 修改 | **约 1,180–1,580 行**（生产代码 ~780–1,030，测试 ~350–520） | 零新增第三方依赖 |

*(注：以上行数为规模参考，尤其是 `6b` 的状态机与竞态测试可能合理超出；不为了凑行数压缩必要测试覆盖，同时继续复用 `tests/helpers/` 避免重复 Mock。)*

---

## 6. 分阶段实现规划与执行节奏

采用**“三轮推进、四个独立提交、两次关键验收”**的方式执行（不进一步拆分提交阶段）：

| 轮次 | 包含阶段 | 建议实现方 | 验收与门禁 |
| :--- | :--- | :--- | :--- |
| **第一轮** | `6a`（已完成） | 强模型（Gemini） | 真实 `pi 1.11.0` 探针证据确认、配置单测通过、文档与实测一致 |
| **第二轮** | `6b` | 强模型（Gemini，内部两步开发、合并为 1 提交） | 完整状态机、分支切换、取消清理与 `tui-ui.test.ts` 通过 **GPT 独立验收**后再进 `6c` |
| **第三轮** | `6c` → `6d` | `6c` DeepSeek；`6d` 强模型（Gemini） | CLI/MCP 集成与入口校验、全量回归、双端真机联调及长任务闭环通过 **GPT 最终验收** |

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
  2. 新增 `extensions/modules/remote-bridge.ts`，复用 `JsonlLineSplitter` 与 `truncateUtf8Bytes`，并对外暴露 `onSessionStart(ctx)` / `onSessionTree(ctx)` / `onSessionShutdown()` 供单入口按序编排；
  3. 在 `extensions/index.ts` 中于 `registerGoalMode` **之后**注册 `remote-bridge`（保证 `agent_settled` 先由 `goal-mode` 推进状态），并在 `session_start` / `session_tree` 中于 `restoreBranch(ctx)` **之后**调用 `remoteBridge.onSessionStart(ctx)` / `onSessionTree(ctx)`，在 `session_shutdown` 中调用 `onSessionShutdown()`；
  4. 新增 `bridge/client.ts`，实现 NDJSON 请求收发、目录扫描并发探测（跳过死 socket）及 `target`/`cwd` 唯一匹配路由；
  5. 核对并按需同步 [tests/tui-ui.test.ts:1040-1084](../../tests/tui-ui.test.ts#L1040-L1084) 中对 `agent_settled` 监听数量与顺序的断言（若 `remote-bridge` 新增独立 `agent_settled` 监听而非经 `index.ts` 统一分发）；
  6. 在 `tests/remote-bridge.test.ts` 中通过显式 `/bridge on`（真实 `pi --mode rpc` + Mock 模型）与单测覆盖以下必测状态转换：
     - 权限位 `0o700`/`0o600`、非 TUI 模式（`json`/`print`/`rpc`/`subagent`）下 `autoStart: true` 不自动创建 socket；
     - 两个客户端同时 `start`：仅一个成功，另一个 `BUSY`；用户手动 `/goal` 处于 `waiting_bg` 时外部 `start` 返回 `BUSY`；多窗口同 `cwd` 歧义报错；死 socket 过滤；
     - 不触发模型的斜杠命令（如 `/plan status`、`/bridge off`、`/goal status`）→ `UNSUPPORTED_COMMAND`；`/plan` 下发 `/goal` → `PLAN_MODE_ACTIVE`；
     - 模型启动失败 / 未在 `startTimeoutMs` 内收到 `agent_start` → 返回 `failed`，不永久等待；
     - 普通任务启动后台 Bash：第一次 `agent_settled` 不提前完成；后台 Bash 空闲唤醒模型后返回最终处理结果；以及**后台 Bash 在模型仍运行时完成（经 `followUp` 在同一次 run 内消费 `bg-task-done`、无新 `agent_start`）**，确认 `pendingWakeBgTaskIds` 被移除且任务正常结算不卡死；
     - `/goal` 等待后台任务保持 `running`；`waiting_bg` 期间执行 `/goal stop` 时等待客户端立即收到 `cancelled`；`/goal` 预算耗尽返回 `failed`；
     - **后台等待期间切换分支（`session_tree`）**：确认 `restoreBranch` 先递增 `branchEpoch`，随后 `remote-bridge` 将旧委派任务结算为 `cancelled`（`"session branch changed"`），且切分支后新任务可正常 `start`；
     - `cancel` 发生在普通后台 Bash 等待期间与 `/goal` `waiting_bg` 期间：终止关联后台 Bash、停止 `/goal` 并统一结算为 `cancelled`；**断言外部 `wait` 收到 `cancelled` 时关联后台进程已实际终止，且任务仅结算一次**（不会因 `onGoalTerminal` 抢先结算）；重复发送 `cancel` 幂等返回 `cancelling`；
     - 长轮询超时后二次 `wait`、`wait` 间隙刚好完成不丢结果；
     - `/bridge off`、`/reload` 与 `session_shutdown`：所有等待客户端收到错误退出，socket 文件被清理；
     - 静态系统提示词前缀与有序 `tools[]` 字节不变。
- **验收条件**：
  - `node --test --test-isolation=none tests/remote-bridge.test.ts tests/tui-ui.test.ts tests/async-bash-e2e.test.ts tests/goal-e2e.test.ts tests/phase1-pi-e2e.test.ts` 全绿；
  - `npm run typecheck` 通过（覆盖 `bridge/client.ts`）；
  - 独立提交：`feat(bridge): add TUI Unix socket remote-bridge module and client`。

### 阶段 6c · 薄 CLI（`pi-bridge`）与并发 Stdio MCP Server（`pi-bridge-mcp`）
- **实现需求**：在同一 `bridge/client.ts` 上提供 CLI 与并发 Stdio MCP 双入口，实现“MCP 启动 + 短轮询 → CLI `wait` 接管长任务阻塞等待”无缝切换，并保证长轮询期间 `pi_cancel` 不被阻塞。
- **具体改动点**：
  1. 新增 `bridge/cli.ts`（`#!/usr/bin/env node`，支持 `list` / `start` / `wait` / `run` / `cancel`，支持 `--stdin` 与 `--task-file`）；
  2. 新增 `bridge/mcp-server.ts`（`#!/usr/bin/env node`，NDJSON 并发 Stdio JSON-RPC 2.0，暴露 `pi_list` / `pi_start` / `pi_wait` / `pi_cancel`）；
  3. 更新 `package.json` 的 `files` 与 `bin` 字段；
  4. 在 `tests/remote-bridge.test.ts` 新增集成测试：
     - MCP `initialize` / `notifications/initialized`（无响应） / `tools/list` / 错误码 `-32700`、`-32601`、`-32602` 与工具业务错误 `isError: true`；
     - **并发取消**：MCP 挂起 `pi_wait(30)` 期间，在同一连接发送 `pi_cancel`，确认 `pi_cancel` 立即得到响应且 `pi_wait` 随之返回 `cancelled`；
     - **跨客户端接力**：MCP `pi_start` → MCP `pi_wait(1)` 返回 `running` → CLI `pi-bridge wait <taskId>` 接管并拿到完整终态结果；
     - **MCP 重启容错**：任务完成后杀掉并重启 `mcp-server.ts` 进程，CLI 与新 MCP 仍能从 Pi 缓存取回该 `taskId` 的结果；
     - **同目录双窗口路由**：同一 `cwd` 启动两个 Bridge，通过 `pi_start` 返回的 `bridgeId` 显式传 `target` 完成 `pi_wait` 与 `pi_cancel` 精确路由（省略 `target` 时报错）。
- **验收条件**：
  - 全量仓库测试 `npm test` 与 `npm run eval` 全绿；
  - `npm run typecheck` 与 `./node_modules/.bin/tsc --noEmit --noUnusedLocals --noUnusedParameters` 通过（覆盖 `bridge/cli.ts` 与 `bridge/mcp-server.ts`）；
  - `npm pack --dry-run` 核对发布清单（包含 `bridge/` 与 `skills/`，不包含 `tests/` 与 `tsconfig.json`）；
  - `bridge/mcp-server.ts` 与 `bridge/cli.ts` 具备可执行权限，实际直接执行两个 `bin` 入口（如 `./bridge/cli.ts list` 与向 `./bridge/mcp-server.ts` 发送 `initialize`）均正常响应，零新增第三方依赖；
  - *(注：Node.js 24 默认禁止对 `node_modules/` 内的 `.ts` 文件执行原生类型剥离，因此本阶段仅支持直接指向仓库源码路径或 `npm link` 方式运行 `pi-bridge` / `pi-bridge-mcp`，不为此提前引入构建工具。)*
  - 独立提交：`feat(bridge): add pi-bridge CLI and zero-dependency stdio MCP server`。

### 阶段 6d · 跨端 Skill、接入文档与真机闭环验收
- **实现需求**：沉淀 AGY/Codex 通用协作 Skill 与配置说明，并在真实 `tmux` + `pi` TUI 环境下走通完整闭环。
- **具体改动点**：
  1. 新增 `skills/delegate-to-pi/SKILL.md`（按 4.7 节编写）；
  2. 在本仓库 `README.md` 补充 `remote-bridge` 与 MCP/CLI 简明入口说明（不展开冗长配置）；
  3. 回填本文档实施状态与真机验收记录，同步更新 [docs/phases/README.md](README.md)。
- **验收条件（真机手工核验）**：
  - 在 `tmux` 中启动 `pi`（测试 `/bridge on` 与 `autoStart: true`），detach/reattach 后仍在线；
  - 外部 Skill 按第 7 节安装后，核实 Pi 静态系统提示词前缀保持不变；
  - Antigravity 与 Codex 分别注册 `pi-bridge-mcp` 并成功列出 4 个工具，并记录两者的终端沙箱对 `/tmp` Unix Socket 的实际行为；
  - 从 Antigravity（或 Codex）委派一个包含 `/skill:implementation-review-loop` 的小任务：终端 TUI 实时看到流式输出与 `reviewer` 子代理执行，完成后收到精简摘要与 `changedFiles`；
  - 模拟一个超过 3 次 `pi_wait` 的任务（如让 Pi 跑一个 3 分钟 `sleep` 命令）：验证按宿主能力自动降级并全自动拿到终态；
  - 同步验证：人在 TUI 中按 `Esc` 中断任务时，外部立刻收到 `cancelled`。
  - 独立提交：`docs(bridge): add delegate-to-pi skill and finalize phase 6 docs`。

---

## 7. 接入配置示例（实施完成后使用）

- **Pi 全局自动开启（可选）**：编辑 `~/.pi/agent/settings.json`：
  ```json
  {
    "piKit": {
      "bridge": {
        "autoStart": true
      }
    }
  }
  ```
- **Stdio MCP 配置**（Antigravity `mcp_config.json` / Codex `~/.codex/config.toml` 同理，指向仓库路径或 `npm link` 后的 `pi-bridge-mcp`）：
  ```json
  {
    "mcpServers": {
      "pi-bridge": {
        "command": "node",
        "args": ["/path/to/pi-extension/bridge/mcp-server.ts"]
      }
    }
  }
  ```
- **Skill 安装（避免污染 Pi 系统提示词）**：
  - **不要直接无配置地放入 `~/.agents/skills/`**，因为 Pi `1.10.0`（`package-manager.js:2238-2243`）会自动扫描该目录并注入 Pi 系统提示词。
  - **Antigravity**：软链到专用目录 `~/.gemini/config/skills/delegate-to-pi`（Pi 不扫描该目录，AGY 可正常发现）。
  - **Codex**：由于 Codex 默认使用 `~/.agents/skills/`，若需共享安装到 `~/.agents/skills/delegate-to-pi`，在 `skills/delegate-to-pi/SKILL.md` frontmatter 中设置 `disable-model-invocation: true`（已核实 Pi `skills.js:262, 283-285` 会将其从系统提示词排除；注意在 Codex 侧这也意味着需显式调用 `/delegate-to-pi` 而非模型自动触发）。
