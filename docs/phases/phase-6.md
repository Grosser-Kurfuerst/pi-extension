# 阶段 6 详细实现文档：TUI 远程委派桥（Unix Socket Bridge + MCP + CLI + 跨端 Skill）

> **状态**：待实施（设计方案定稿）
> **适用基准**：本机官方 `pi 1.10.0`（`@earendil-works/pi-coding-agent`）、Node `v24+`（原生执行 `.ts`）、Linux / macOS（POSIX Unix Domain Socket）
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
   - **MCP Server（主力）**：提供 `pi_list` / `pi_start` / `pi_wait`（默认 45s 长轮询，永不撞客户端 60s 超时） / `pi_cancel`，强类型 JSON Schema、零 Markdown 转义坑、免终端沙箱网络审批。
   - **CLI（`pi-bridge`）**：极薄命令（`list` / `start` / `wait` / `run` / `cancel`）。当任务超过 3 次 MCP `pi_wait`（约 2.5 分钟）仍处于 `running`（如 15–60 分钟长实验）时，AGY/Codex 执行 `pi-bridge wait <taskId> --target <id>` **无损挂接到同一个正在运行的任务上**，借助宿主终端后台静默等待，跑完自动唤醒（0 轮强模型空转）。
   - 即使 MCP Server 重启或 CLI 进程被杀，终端里的 Pi TUI 与正在运行的实验不受任何影响；Pi 扩展在内存中保留最近已完成的任务结果，切换间隙任务刚好完成也不会丢失结果或死等。
3. **全自动等待闭环（不中途挂起交还人工）**
   - 常规任务：MCP `pi_start` → MCP `pi_wait(45)`（最多 3 次）。
   - 长实验：超过 3 次仍 `running` → 自动切 `pi-bridge wait <taskId> --target <id>` 后台阻塞等完成。
   - 若终端沙箱阻断 CLI 连 Unix Socket：自动降级为宿主定时唤醒（如 AGY 的 `schedule` 每 3–5 分钟查一次 MCP `pi_wait`），直到拿到终态，**不主动挂起交还人工**。
4. **开关策略：沿用 Pi 全局 `settings.json`，不新增环境变量**
   - 复用[优化 09](../optimizations/9-web-search-pi-config.md)确立的全局 `piKit` 配置约定：仅读取 `resolveAgentDir(env)` 下的 `settings.json`（默认 `~/.pi/agent/settings.json`），**严格忽略工作区 `.pi/settings.json`**（防止不可信仓库偷偷开启本机 bridge）。
   - 新增 `piKit.bridge.autoStart`（boolean，默认 `false`）：
     - `false`：手动在 TUI 输入 `/bridge on [name]` 开启监听；
     - `true`：每次 `pi` TUI 启动时自动开启监听。
   - `autoStart` 严格限定仅在 `ctx.mode === "tui"` 时生效，`subagent`、`--mode json`、`evals` 等非 TUI 进程绝不自动开启。
5. **默认模型与工具范围完全保留**
   - 直接复用目标 Pi TUI 当前正在使用的模型（用户在 TUI 中随时切模型实时生效）。
   - **不禁用 `subagent` 与任何内置工具**，完整保留用户通过 `/implement-plan-loop` + `subagent(reviewer)` 先做一轮初审、再交由 AGY/Codex 异构强模型终审的工作流。
6. **不污染 LLM 静态前缀**
   - `remote-bridge` **不向 Pi 注册任何 LLM 工具**，也不修改 `systemPromptOptions`，仅注册 `/bridge` 斜杠命令与生命周期钩子；`tools[]` 与系统提示词前缀保持字节级不变。

### 1.3 明确的非目标（刻意不做）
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
        Session -->|"message_end / tool_execution_* / agent_settled"| Bridge
        Bridge -. "共享只读 state.goal" .-> State["RuntimeState"]
        Bridge --> Cfg["extensions/lib/pi-config.ts"]
    end

    Cfg --> Settings["~/.pi/agent/settings.json (piKit.bridge.autoStart)"]
    WebCfg["extensions/lib/web-search-config.ts"] --> Cfg
```

**已有代码复用**：
- [extensions/lib/agent-loader.ts](../../extensions/lib/agent-loader.ts#L47-L54)：复用 `resolveAgentDir(env)`。
- [extensions/lib/web-search-config.ts](../../extensions/lib/web-search-config.ts#L10-L34)：将 `isJsonObject` 与 `readConfigFile` 抽至公共模块 `extensions/lib/pi-config.ts`，与 `web-search-config.ts` 共用同一套 BOM 去除与错误脱敏逻辑。
- [extensions/lib/jsonl-parser.ts](../../extensions/lib/jsonl-parser.ts#L25-L60)：复用 `JsonlLineSplitter` 处理 Unix Socket 与 MCP Stdio 的换行分帧。
- `extensions/lib/web-text.ts`：复用 `truncateUtf8Bytes` 限制回传 `finalSummary` 与错误文本字节上限。
- [extensions/lib/runtime-state.ts](../../extensions/lib/runtime-state.ts#L16-L46)：读取 `state.goal` 状态，避免 `/goal` 在 `waiting_bg` 间隙提前结束外部任务。

---

## 3. Gate 0 实施前实机核验（在 `pi 1.10.0` 上验证，不猜测）

开始编写阶段 6b 代码前，先用极短脚本/测试确认以下 4 项宿主行为，若有偏差先更新本文档再写代码：
1. `pi.sendUserMessage(text, { expandPromptTemplates: true, deliverAs? })` 在 `pi 1.10.0` 中的实际签名与行为：发送 `/implement-plan-loop ...`（Skill）及普通文本时是否正常展开并触发 `agent_settled`。
2. 扩展内取消正在运行 run 的官方方法签名（核实 `ctx.abort()` 是否存在以及在 `agent_settled` 中 `event.aborted` 是否为 `true`）。
3. `pi.on("message_end")` / `pi.on("tool_execution_start")` / `pi.on("tool_execution_end")` 在 `pi 1.10.0` 中的事件字段结构（`message.role`、`message.content`、`message.usage`、`event.toolName`、`event.isError`）。
4. 本机 AGY / Codex 终端沙箱对 `/tmp/pi-kit-bridge-<uid>/` 下 Unix Socket `connect()` 的行为（确认 `pi-bridge wait` 是默认直通、需一次放行，还是走定时器降级），以及双端 MCP 客户端加载 `bridge/mcp-server.ts` 的 `tools/list` 结果。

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
- `/bridge on [name]`：启动监听；若已开启则提示当前地址。可选 `name` 仅允许 `^[a-zA-Z0-9._-]{1,32}$`（便于多窗口区分）。
- `/bridge off`：关闭监听并 `unlink` socket 文件（若当前有正在跑的任务，不强杀 LLM run，仅告知正在等待的客户端 `bridge_closed` 错误并停止接受新请求）。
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
  - `{ id, type: "start", task: string, mode?: "idle" | "steer" | "followUp" }`
    - `task` 必填且 `trim().length > 0`；`mode` 默认 `"idle"`。
    - `mode === "idle"` 且（`!ctx.isIdle()` 或存在 `activeTask`）→ 返回 `{ ok: false, error: { code: "BUSY", message: "..." } }`。
    - 成功时生成 `taskId`（`t-<timestamp36>-<4hex>`），记录起点时间与当前 `sessionId`，调用 `pi.sendUserMessage(task, { expandPromptTemplates: true, ...(mode !== "idle" ? { deliverAs: mode } : {}) })`，立即返回 `{ ok: true, data: { taskId, status: "running", bridgeId, sessionId, cwd } }`。
    - *(纯斜杠命令守卫)*：若 `sendUserMessage` 返回后且 Gate 0 证实纯命令不触发 `agent_start`/`agent_settled`，按 Gate 0 结论立即完成并返回明确提示，避免 `taskId` 永久挂起。
  - `{ id, type: "wait", taskId: string, timeoutMs?: number }`
    - `taskId` 不存在（既非当前任务也不在最近完成的缓存中，缓存保留最近 20 条终态记录）→ 返回 `NOT_FOUND`。
    - 已是终态（`completed` / `failed` / `cancelled`）→ 立刻返回完整 `TaskResult`。
    - 仍在运行 → 将该请求的 resolver 挂入 `task.waiters` 集合；若传了 `timeoutMs > 0`，到期返回 `{ ok: true, data: { taskId, status: "running", elapsedMs, turns, toolCalls, toolErrors, lastTool } }`；若省略或 `0`（CLI `wait` 模式），则一直挂起到任务进入终态或 socket 关闭。客户端提前断开连接时从 `waiters` 移除，**不影响任务执行**。
  - `{ id, type: "cancel", taskId?: string }`
    - 取消当前活跃任务（若传了 `taskId` 且不匹配则返回 `NOT_FOUND`）；调用宿主中止方法，返回 `{ ok: true, data: { taskId, status: "cancelling" } }`。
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
    error?: string;        // 仅 failed 时填充，上限 2 KiB UTF-8
  }
  ```
- **终态判定（与 `/goal` 协同）**：
  - 收到 `agent_settled` 时，若 `state.goal.active && (state.goal.phase === "waiting_bg" || state.goal.inBeforeSettleToSettledGap || state.goal.pendingBgWake)` 且 `!event.aborted`，说明 `/goal` 仍在等待后台实验任务完成，**继续保持 `running`**，待 `/goal` 彻底收敛后的 `agent_settled` 再结算（并确保 `goal` 被中止/停止时正常结算）。
  - `event.aborted === true` → `status = "cancelled"`；否则若末条 assistant `stopReason === "error"` 或有 `errorMessage` → `status = "failed"`；否则 `status = "completed"`。
  - 结算时通过 `execFile("git", ["status", "--short"], { cwd, timeout: 5000 })` 与 `git diff --stat` 采集精简变更摘要（非 Git 目录静默省略）。

### 4.5 外部 MCP 工具（`bridge/mcp-server.ts`）
零依赖 NDJSON Stdio JSON-RPC 2.0 服务端（支持 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`；所有诊断日志只写 `stderr`）：
- **`pi_list`**：无必填参数，可选 `cwd` 过滤，返回在线 Pi TUI 列表。
- **`pi_start`**：参数 `{ task: string, target?: string, cwd?: string, mode?: "idle" | "steer" | "followUp" }`，返回 `{ taskId, bridgeId, sessionId, status: "running" }`。
- **`pi_wait`**：参数 `{ taskId: string, target?: string, cwd?: string, timeoutSec?: number }`（默认 `45`，范围 `1–300`，建议保持 `<= 50` 防客户端 60s 硬超时），返回终态 `BridgeTaskResult` 或当前 `running` 进度快照。
- **`pi_cancel`**：参数 `{ taskId?: string, target?: string, cwd?: string }`，中止指定任务。

### 4.6 外部 CLI 命令（`bridge/cli.ts`，`bin: pi-bridge`）
共用 `bridge/client.ts`，输出清晰 JSON（默认）或可读文本，非零退出码标识失败：
- `pi-bridge list [--cwd <dir>]`
- `pi-bridge start (--task-file <path> | --stdin) [--target <id|name>] [--cwd <dir>] [--mode idle|steer|followUp]`
- `pi-bridge wait <taskId> [--target <id|name>] [--cwd <dir>] [--timeout <sec>]`（默认无超时阻塞直到终态，专供长实验后台挂起）
- `pi-bridge run (--task-file <path> | --stdin) [--target <id|name>] [--cwd <dir>]`（等价 `start` + 阻塞 `wait`）
- `pi-bridge cancel [taskId] [--target <id|name>] [--cwd <dir>]`

### 4.7 跨端 Skill（`skills/delegate-to-pi/SKILL.md`）
写明：
1. 仅面向外部编排器（Antigravity / Codex），**禁止在 Pi 内部调用自身**。
2. 派活前先给自包含任务（目标文件、约束、明确验收命令；支持直接发 `/implement-plan-loop ...` 让 Pi 先自审），明确要求 Pi 仅修改与自测、**不擅自 `git commit`**（除非用户要求）。
3. **全自动等待规则**：
   - 先调 MCP `pi_start`；
   - 调 MCP `pi_wait(taskId, timeoutSec=45)`，最多连续 **3 次**；
   - 第 3 次仍 `running`（长实验）→ 立即转为后台执行 CLI `pi-bridge wait <taskId> --target <bridgeId>` 等待完成并唤醒；
   - 若终端沙箱阻断 CLI 连 Unix Socket → 自动使用宿主定时器（如 AGY `schedule`）每 3–5 分钟唤醒调用 `pi_wait`，直至收到终态，**不中途挂起交还人工**。
4. 验收与止损：收到 `completed` 后，强模型必须亲自核查真实 `git diff` 与关键测试输出，不轻信自述；发现问题继续往同一个 `bridgeId` 发精准修复清单；同一问题打回 **2 次** 仍未收敛时，由强模型直接接手修复。

---

## 5. 文件改动清单与规模预估

不引入任何新增第三方 npm 依赖，不改动现有工具 Schema 与系统提示词：

| 文件 | 操作 | 预估行数 | 说明 |
| :--- | :--- | ---: | :--- |
| `extensions/lib/pi-config.ts` | 新增 | ~45 | 从 `web-search-config.ts` 抽离 `isJsonObject`、`readConfigFile` 及 `loadBridgeConfig` |
| `extensions/lib/web-search-config.ts` | 修改 | ±15 | 复用 `pi-config.ts`（零行为变化） |
| `extensions/modules/remote-bridge.ts` | 新增 | ~240 | Unix Socket 服务端、`/bridge` 命令、任务状态机、`/goal` 协同、结果摘要与清理 |
| `extensions/index.ts` | 修改 | +10 | 注册 `remote-bridge`，接入 `session_start` / `session_shutdown` |
| `bridge/client.ts` | 新增 | ~130 | Unix Socket NDJSON 客户端、并发 `info` 探测、`cwd`/`target` 路由 |
| `bridge/cli.ts` | 新增 | ~95 | 极薄 `pi-bridge` CLI 入口（`list` / `start` / `wait` / `run` / `cancel`） |
| `bridge/mcp-server.ts` | 新增 | ~180 | 零依赖 Stdio MCP Server（`pi_list` / `pi_start` / `pi_wait` / `pi_cancel`） |
| `skills/delegate-to-pi/SKILL.md` | 新增 | ~75 | AGY / Codex 通用委派、全自动长任务等待与验收 Skill |
| `package.json` | 修改 | +8 | `files` 增加 `bridge`、`skills`；新增 `bin`（`pi-bridge`、`pi-bridge-mcp`） |
| `tests/remote-bridge.test.ts` | 新增 | ~220 | 配置、协议、路由、MCP Stdio、CLI 与真实 Pi E2E 测试 |
| **合计** | 7 新增 / 3 修改 | **约 990 行**（其中生产代码 ~700 行） | 零新增第三方依赖 |

---

## 6. 分阶段实现规划

### 阶段 6a · Gate 0 核验 + 公共配置复用
- **实现需求**：确认 `pi 1.10.0` 宿主 API 细节；抽离公共全局配置读取模块并支持 `piKit.bridge.autoStart`。
- **具体改动点**：
  1. 执行第 3 节 Gate 0 的 4 项实机核验（如有差异同步修订本文档）；
  2. 新增 `extensions/lib/pi-config.ts`，迁移 `isJsonObject` / `readConfigFile`，新增 `loadBridgeConfig(env)`（仅读全局 `settings.json`，返回 `{ autoStart: boolean }`）；
  3. 修改 `extensions/lib/web-search-config.ts` 复用 `pi-config.ts`；
  4. 在 `tests/remote-bridge.test.ts` 补充配置单测（缺省 `false`、`true`、非法类型报错脱敏、忽略工作区 `.pi/settings.json`）。
- **验收条件**：
  - `node --test tests/web-search.test.ts tests/remote-bridge.test.ts` 全绿；
  - `git diff extensions/lib/web-search-config.ts` 确认 `loadWebSearchEnv` 外部签名与行为零变化。
  - 独立提交：`refactor(config): extract shared Pi global config reader and add bridge config`。

### 阶段 6b · Pi 扩展侧 `remote-bridge` 与公共 Socket 客户端
- **实现需求**：Pi TUI 支持 `/bridge on [name] | off | status` 与 `autoStart`；监听 `0o600` Unix Socket；实现 `info` / `start` / `wait`（含超时与无限阻塞） / `cancel` 与最近 20 条终态缓存；支持 `bridge/client.ts` 探测与防误投递路由。
- **具体改动点**：
  1. 新增 `extensions/modules/remote-bridge.ts`，复用 `JsonlLineSplitter` 与 `truncateUtf8Bytes`，接入 `message_end`、`tool_execution_start/end`、`agent_settled`（含 `/goal` `waiting_bg` 守卫）与 `git status --short` / `git diff --stat`；
  2. 在 `extensions/index.ts` 注册 `remote-bridge`，`session_start`（仅 `ctx.mode === "tui"` 时按配置 `autoStart`）与 `session_shutdown` 关闭 socket；
  3. 新增 `bridge/client.ts`，实现 NDJSON 请求收发、目录扫描并发探测（跳过死 socket）及 `target`/`cwd` 唯一匹配路由；
  4. 在 `tests/remote-bridge.test.ts` 补充协议与真实 Pi RPC/Mock 模型 E2E 测试（含权限位 `0o700`/`0o600`、并发 `BUSY`、多窗口歧义报错、死 socket 过滤、长轮询超时后二次 `wait`、`wait` 间隙刚好完成不丢结果、静态前缀/工具声明字节不变）。
- **验收条件**：
  - `node --test --test-isolation=none tests/remote-bridge.test.ts tests/goal-e2e.test.ts tests/phase1-pi-e2e.test.ts` 全绿；
  - 验证非 TUI 模式（`json`/`print`/`subagent`）即使配置了 `autoStart: true` 也不会创建 socket。
  - 独立提交：`feat(bridge): add TUI Unix socket remote-bridge module and client`。

### 阶段 6c · 薄 CLI（`pi-bridge`）与 Stdio MCP Server（`pi-bridge-mcp`）
- **实现需求**：在同一 `bridge/client.ts` 上提供 CLI 与 Stdio MCP 双入口，实现“MCP 启动 + 短轮询 → CLI `wait` 接管长任务阻塞等待”无缝切换。
- **具体改动点**：
  1. 新增 `bridge/cli.ts`（`#!/usr/bin/env node`，支持 `list` / `start` / `wait` / `run` / `cancel`，支持 `--stdin` 与 `--task-file`）；
  2. 新增 `bridge/mcp-server.ts`（`#!/usr/bin/env node`，NDJSON Stdio JSON-RPC 2.0，暴露 `pi_list` / `pi_start` / `pi_wait` / `pi_cancel`）；
  3. 更新 `package.json` 的 `files` 与 `bin` 字段；
  4. 在 `tests/remote-bridge.test.ts` 新增跨客户端切换集成测试：**通过 MCP `pi_start` 启动任务 → MCP `pi_wait(1)` 返回 `running` → 用 CLI `pi-bridge wait <taskId>` 接管并拿到完整终态结果**；以及 MCP `initialize` / `tools/list` / 错误码 `-32601` 测试。
- **验收条件**：
  - 全量仓库测试 `node --test --test-isolation=none tests/*.test.ts` 与 `node --test evals/*.test.ts` 全绿；
  - `bridge/mcp-server.ts` 与 `bridge/cli.ts` 具备可执行权限，零新增第三方依赖。
  - 独立提交：`feat(bridge): add pi-bridge CLI and zero-dependency stdio MCP server`。

### 阶段 6d · 跨端 Skill、接入文档与真机闭环验收
- **实现需求**：沉淀 AGY/Codex 通用协作 Skill 与配置说明，并在真实 `tmux` + `pi` TUI 环境下走通完整闭环。
- **具体改动点**：
  1. 新增 `skills/delegate-to-pi/SKILL.md`（固化派活、全自动短/长任务等待切换、真实 `git diff` 验收、2 次打回止损）；
  2. 在本仓库 `README.md` 补充 `remote-bridge` 与 MCP/CLI 简明入口说明（不展开冗长配置）；
  3. 回填本文档实施状态与真机验收记录，同步更新 [docs/phases/README.md](README.md)。
- **验收条件（真机手工核验）**：
  - 在 `tmux` 中启动 `pi`（测试 `/bridge on` 与 `autoStart: true`），detach/reattach 后仍在线；
  - Antigravity 与 Codex 分别注册 `pi-bridge-mcp` 并成功列出 4 个工具；
  - 从 Antigravity（或 Codex）委派一个包含 `/implement-plan-loop` 的小任务：终端 TUI 实时看到流式输出与 `reviewer` 子代理执行，完成后收到精简摘要与 `changedFiles`；
  - 模拟一个超过 3 次 `pi_wait` 的任务（如让 Pi 跑一个 3 分钟 `sleep` 命令）：验证自动切换到 `pi-bridge wait`（或沙箱限制下的定时器降级）并全自动拿到终态；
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
- **Skill 安装**：将 `skills/delegate-to-pi` 软链到外部编排器读取的 Skill 目录（如 `~/.agents/skills/delegate-to-pi`）。
