# `pi-extension` 整体技术方案与分阶段实现规划

> **适用基准**：本机已核实的官方 `pi 1.8.0`（`@earendil-works/pi-coding-agent`）与 Node `v24.22.2`（原生执行 `.ts`）。下文对“已核实的 Pi 1.8.0 运行行为”“计划实施的设计”与“待真实环境验证的外部依赖”作明确区分。

## 1. 背景、目标与非目标边界

### 1.1 目标场景
本仓库面向官方 `pi 1.8.0`，配合 **DeepSeek Flash / MiniMax** 等主力模型，支撑以下核心研发工作流：
1. **常态按方案实现**：人工编写详细技术方案 → Agent 按方案实现代码 → 遵循 `prompts/APPEND_SYSTEM.md` 工程纪律主动验证并用核对后的行号讲解代码；
2. **迭代实现与独立只读评审**：直接打通 `~/.agents/skills/implementation-review-loop` 与 `implement-plan-iterations`，由独立只读 `reviewer` 子智能体客观评审改动；
3. **只读调研与方案讨论**：通过 `/plan` 限制写操作，在交互会话中安全分析代码库；
4. **长耗时命令后台运行**：编译、测试等长命令在长驻会话中自动转入后台状态机，完整保留输出，结束后主动唤醒 Agent；在一次性非交互调用中同步跑完再退出；
5. **探索型长程任务与按需联网**：对路径开放的任务提供 `/goal` 有限预算闭环，并提供按需 `web_search` 查文档/报错。

### 1.2 明确的非目标（刻意不做，避免堆成第二个 OMP）
经本地 `pi 1.8.0` 源码核验与架构权衡，以下能力 **不纳入本方案**：
- **不 fork、不修改 `pi` 内核源码**：全部通过官方 `ExtensionAPI` 与 `~/.pi/agent/` 软链挂载。
- **不做常态命令启发式 `verify-gate` 守卫（路线 A，数据驱动演进）**：
  - 常态改后验证由静态 `prompts/APPEND_SYSTEM.md` 纪律约束；重要改动由阶段 2 独立只读 `reviewer` 与阶段 4 `/goal` 兜底；
  - 阶段 1 实施后先用 `evals/` 挂载 `APPEND_SYSTEM.md` 实测 DeepSeek Flash / MiniMax 是否存在高频“改完不验”；即便未来某个特定仓库确需强门禁，也仅引入**显式项目配置**（如 `.pi/verify.cmd` 或类似 Stop hook），**有配置才执行、不配置绝不猜命令前缀**。
- **不重写 `edit` / 输出截断 / `compaction`**：
  - 已核实 `pi 1.8.0` 内置 `edit`（`dist/core/tools/edit.js:10-28`）支持单次批量 `edits[]` 与参数容错；
  - 已核实内置 `truncate.js:10-12` 与 `output-accumulator.js:14-128` 已提供 2000 行 / 50KB 截断与临时文件落盘；
  - 已核实内置 `compaction.js:382-411` 已自带结构化 Handoff 模板与累计文件读写追踪（`fromHook: true` 反而会丢失原生累计文件追踪）。
- **不引入 `node-pty` 交互式伪终端**：编译与测试绝大部分为非交互命令，采用纯 Node 进程组状态机即可。
- **不做多代理并发编排 DSL 与 Shell AST 解析器**：`subagent` 聚焦单次只读调用；只读约束依靠严格工具白名单与极简命令白名单，不实现通用 Shell 解析器。
- **不做操作系统级内核沙箱**：本方案提供的是**应用层工具权限约束**（防模型误写与越界调用），不宣称 OS 级“物理只读”。

### 1.3 核心架构原则
1. **单一扩展入口 + 显式依赖注入**：已核实 `pi 1.8.0` 扩展加载器（`dist/core/extensions/loader.js:508-512`）对 manifest 中的每个入口独立调用 `createJitiImpl(..., { moduleCache: false })`，多入口导入同一文件不会共享模块单例。因此 `extensions/package.json` **仅声明单一入口 `./index.ts`**，由入口创建唯一协调状态对象并显式注入各功能模块。
2. **尽量稳定的提示词与工具前缀**：扩展注册顺序由 `extensions/index.ts` 代码显式固定；`/plan`、`/goal` 的动态状态仅作为消息追加在 turn 队尾，不动态重写 System Prompt、不调用 `setActiveTools` 增删工具，尽量保持静态前缀字节级稳定。
3. **纯逻辑与宿主胶水分离 + 零运行时 Pi/TypeBox 依赖**：只读策略判定（`readonly-guard`）、`git_read`、角色加载（`agent-loader`）、JSONL 解析（`jsonl-parser`）、后台命令状态机（`bg-task-manager`）、`/goal` 纯状态机（`goal-state`）与搜索客户端（`deepseek-search`）均写成无 UI 依赖的纯 Node/TS 模块；扩展侧对 `@earendil-works/pi-coding-agent` 仅用 `import type`，工具 Schema 采用 Pi 原生支持的纯 JSON Schema plain object（`@earendil-works/pi-ai/dist/utils/validation.js:40-53`），保证全仓库单测可直接用 `node --test tests/<file>.test.ts` 运行，同时关键跨模块联动必须通过真实 `pi` 进程验收。
4. **明确边界与硬上限**：每个续跑循环与后台任务均有硬上限（`/goal` 统一预算默认 12 轮、后台任务默认 600s 硬超时、搜索请求 15s 超时），失败及时暴露。

---

## 2. 已核实的 Pi 1.8.0 运行行为依据

设计中直接依赖的宿主行为均已对照本机 `/home/kurfuerst/.nvm/versions/node/v24.22.2/lib/node_modules/@earendil-works/pi-coding-agent/` 源码核实：

| 机制 | 已核实行为 | 本地源码 / 文档依据 |
| :--- | :--- | :--- |
| **扩展加载隔离** | 每个 manifest 入口单独 `createJitiImpl(..., { moduleCache: false })`，入口间不共享模块单例 | `dist/core/extensions/loader.js:508-512` |
| **扩展发现** | `~/.pi/agent/extensions/*/package.json` 读取 `pi.extensions`，其余子目录（如 `lib/`）不自动加载 | `docs/extensions.md:129-137` |
| **宿主模式识别** | `ctx.mode` 精确返回 `"tui" \| "rpc" \| "json" \| "print"` | `docs/extensions.md:1171-1174` |
| **一次性模式退出** | `pi --mode json` / `-p` 在 `session.prompt()` 返回后立即执行 `disposeRuntime()` 触发 `session_shutdown` | `dist/modes/print-mode.js:111-153` |
| **长驻 RPC 协议** | `pi --mode rpc` 为长驻双向 JSONL 子进程，`agent_settled` 后不退出，可持续接收事件与异步唤醒 | `docs/rpc.md:1-98` |
| **会话切换与分支** | `/new`、`/resume`、`/fork`、`/reload` 先发 `session_shutdown`，重载绑定后再发 `session_start`；`/tree` 切分支触发 `session_tree` | `docs/extensions.md:473-531, 596-611` |
| **续跑与中止边界** | `agent_before_settle` 返回 `continue: true` 调用 `agent.continue()` 重触发 `agent_start`；主动用户 Abort **跳过 `agent_before_settle`** 直达 `agent_settled(aborted=true)`；模型错误进 `agent_before_settle(outcome="error")` | `dist/core/agent-session.js:1535-1558` |
| **异步唤醒与排队** | `pi.sendMessage(msg, { triggerTurn: true, deliverAs: "followUp" })` 空闲时启动 `messageType: "custom"` 新 run，流式时排入当前 run 的 followUp 队列（不会触发新 `before_agent_start`） | `dist/core/agent-session.js:1985-2023` |
| **工具 Schema 校验** | `validateToolArguments` 原生支持任意 plain object JSON Schema 并做参数 coercion，不依赖 TypeBox 运行时 | `pi-ai/dist/utils/validation.js:40-53` |
| **完整输出落盘** | `OutputAccumulator` 在超过阈值时将历史 `rawChunks` 刷盘并持续流式写入 `0o600` 临时文件（`flag: "wx"`） | `dist/core/tools/output-accumulator.js:14-128`, `dist/utils/output-files.js:13-60` |
| **主会话默认工具** | 默认仅开启 `read`, `bash`, `edit`, `write`（不含 `grep`/`find`/`ls`） | `docs/cli.md:132`, `dist/core/system-prompt.js:13` |
| **Skills 自动发现** | 原生自动发现 `~/.agents/skills/` 与 `.agents/skills/` | `docs/skills.md:61` |

---

## 3. 整体架构与仓库布局

### 3.1 模块关系图（单一入口 + 显式依赖注入）

```mermaid
flowchart TD
    User["用户 / Pi 1.8.0 运行时"] --> StaticPrompt["prompts/APPEND_SYSTEM.md (静态工程纪律)"]
    User --> Skills["~/.agents/skills/ (Pi 原生自动发现)"]
    User --> Manifest["extensions/package.json (单一入口 ./index.ts)"]

    Manifest --> Entry["extensions/index.ts (创建唯一 runtimeState 并按序注册)"]

    Entry --> StateObj["runtimeState 实例 (lib/runtime-state.ts)"]

    Entry --> PlanMod["modules/plan-mode.ts (/plan 只读拦截 + 队尾提示)"]
    Entry --> AsyncBashMod["modules/async-bash.ts (覆写 bash + bg_task + 模式分流)"]
    Entry --> SubagentMod["modules/subagent.ts (声明式只读子智能体)"]
    Entry --> GoalMod["modules/goal-mode.ts (/goal 统一周期预算探索闭环)"]
    Entry --> SearchMod["modules/web-search.ts (DeepSeek Search API)"]

    PlanMod -.注入同一实例.-> StateObj
    AsyncBashMod -.注入同一实例.-> StateObj
    GoalMod -.注入同一实例.-> StateObj

    PlanMod --> ReadonlyLib["lib/readonly-guard.ts (分 profile 工具白名单)"]
    AsyncBashMod --> BgLib["lib/bg-task-manager.ts (进程组状态机与完整落盘)"]
    GoalMod --> GoalLib["lib/goal-state.ts (/goal 纯状态机与唤醒策略)"]
    SearchMod --> SearchLib["lib/deepseek-search.ts (HTTP 客户端与控噪脱敏)"]

    SubagentMod --> AgentDefs["agents/*.md (reviewer.md / explorer.md)"]
    SubagentMod --> SubChild["subagent-readonly-entry.ts (子进程独立只读入口)"]
    SubChild --> GitReadLib["lib/git-read.ts (execFile 无 shell)"]
    SubChild --> ReadonlyLib
```

### 3.2 仓库目录结构与挂载映射

```text
pi-extension/
├── docs/
│   ├── README.md                            # 项目文档索引
│   ├── design.md                            # 本文档：整体技术方案与分阶段实现规划
│   └── phases/                              # 阶段 1–4 详细实现文档与验收矩阵（含模块索引 README.md）
├── prompts/
│   └── APPEND_SYSTEM.md                     # 精简静态工程执行纪律
├── agents/
│   ├── reviewer.md                          # ~122 行只读评审角色（基于 Codex 7 维版适配无 bash + git_read 与增量复审）
│   └── explorer.md                          # ~30 行只读代码库探索角色定义（无 bash + git_read）
├── extensions/
│   ├── package.json                         # 仅声明单一入口 "pi": { "extensions": ["./index.ts"] }
│   ├── index.ts                             # 单一入口：创建唯一 runtimeState、按序注册全部 5 模块与会话生命周期钩子
│   ├── subagent-readonly-entry.ts           # 仅由 subagent 子进程通过 -e 显式加载（不在 manifest 中）
│   ├── lib/
│   │   ├── runtime-state.ts                 # 协调状态工厂与类型定义（禁止模块级全局单例）
│   │   ├── readonly-guard.ts                # 分 profile 工具白名单与 /plan 只读 bash 严格参数白名单
│   │   ├── git-read.ts                      # 受限只读 git 工具（execFile("git", ...)，不经 shell）
│   │   ├── agent-loader.ts                  # agents/*.md 发现、只读工具清洗与模型/思考继承解析
│   │   ├── jsonl-parser.ts                  # 严格 LF 切分 JSONL 流解析器（禁用 readline）
│   │   ├── bg-task-manager.ts               # 异步 bash 状态机、完整日志落盘与进程树清理
│   │   ├── goal-state.ts                    # /goal 参数解析、统一周期预算与唤醒策略纯函数
│   │   └── deepseek-search.ts               # DeepSeek Search 客户端、HTML 控噪与脱敏格式化
│   └── modules/
│       ├── plan-mode.ts                     # registerPlanMode(pi, state)
│       ├── async-bash.ts                    # registerAsyncBash(pi, state)
│       ├── subagent.ts                      # registerSubagent(pi, state)
│       ├── goal-mode.ts                     # registerGoalMode(pi, state)
│       └── web-search.ts                    # registerWebSearch(pi, state)
├── tests/                                   # 基于 node:test 的单元测试与 RPC/JSON/print 集成测试
├── evals/                                   # 本地端到端评测套件（阶段 1 补绝对路径解析、提示词控制与扩展专属用例）
└── scripts/
    └── link.sh                              # 幂等软链安装与卸载脚本（--unlink）
```

**向 `~/.pi/agent/` 的软链映射**（由 `scripts/link.sh` 管理）：
- `~/.pi/agent/APPEND_SYSTEM.md` → `<repo>/prompts/APPEND_SYSTEM.md`
- `~/.pi/agent/extensions/pi-kit` → `<repo>/extensions`（`pi` 按 `extensions/package.json` 仅加载 `./index.ts`；`subagent-readonly-entry.ts`、`lib/`、`modules/` 均不会被自动加载）
- `~/.pi/agent/agents/reviewer.md`、`explorer.md` → `<repo>/agents/*.md`
- `~/.agents/skills/` 由 `pi 1.8.0` 原生自动发现，无需软链。

### 3.3 单一入口清单与注册顺序

`extensions/package.json`：
```json
{
  "name": "pi-kit",
  "private": true,
  "type": "module",
  "pi": {
    "extensions": ["./index.ts"]
  }
}
```

`extensions/index.ts` 显式注册顺序（固定不变，保持工具与事件前缀稳定）：
1. `registerPlanMode(pi, state)` — 最先挂载 `tool_call` 拦截，确保 `/plan` 开启时在 `async-bash` 执行前生效；
2. `registerAsyncBash(pi, state, { decideWake })` — 覆写 `bash`、注册 `bg_task` 与 `/tasks`，并更新 `state.bgTasks`；
3. `registerSubagent(pi, state)` — 注册声明式只读 `subagent` 工具；
4. `registerGoalMode(pi, state)` — 探索态 `/goal` 与 `goal_complete`，通过共享 `state` 协调 `plan-mode` 与 `async-bash`；
5. `registerWebSearch(pi, state)` — 注册按需联网搜索工具。

**会话启动、切换与分支恢复策略**（在 `extensions/index.ts` 统一编排）：
- `session_start`（覆盖 `"startup" | "reload" | "new" | "resume" | "fork"`）与 `session_tree`（同实例分支切换）：
  1. **更新运行态代次**：置 `state.shuttingDown = false`（仅 `session_start`）、记录 `state.hostMode = ctx.mode`（`session_start`）、推进 `state.branchEpoch += 1`、清空 `state.currentRunGoalId = null`；
  2. **从当前分支恢复持久化状态**：扫描 `ctx.sessionManager.getBranch()`，取最后一条 `plan-mode` entry 恢复 `state.plan`，取最后一条 `goal-mode` entry 恢复 `state.goal`（分支中无记录则回落为非激活默认态；若恢复到的历史快照曾为 `active: true`，因原执行者与后台进程已失联，保留历史 `usedTurns`/`objective` 供 `/goal status` 查阅并自动收敛为非激活 `stopped`，避免静默续跑或在 `pi -p --continue` 绕过一次性宿主限制），同步刷新状态栏（`ctx.hasUI` 为真时）；
  3. **分支切换任务隔离**：对于 `session_tree` 分支切换，仍在运行中的后台任务维持 `state.bgTasks` 跟踪（可在 `/tasks` 查阅或终止），但因其 `branchEpoch` 与切换后新分支不一致，结束后不自动唤醒也不向新分支上下文注入旧任务消息。
- `session_shutdown`（退出、切换、重载、fork 前）：先置 `state.shuttingDown = true` 禁止发出新通知，随后由 `bg-task-manager` 杀掉全部仍在运行的进程组、等待退出和日志流关闭并清理本会话登记的临时日志文件，最后清空 `state.bgTasks` 与 `state.currentRunGoalId`。

---

## 4. 各模块详细设计

### 4.1 静态工程执行纪律：`prompts/APPEND_SYSTEM.md`
- **定位**：位于静态系统提示词区（精简高密度条目），补齐裸 `pi` 默认系统提示词缺失的操作闭环纪律，作为常态改后验证的主要机制。
- **内容边界**：
  1. **改前调研**：修改代码前先读清目标文件与上下游调用/类型定义，不凭记忆猜接口；
  2. **改后必验与收尾止损**：修改代码后优先运行与改动直接相关的定向编译、类型检查或单测，用真实命令输出核对；未执行验证禁止声称已完成。关键验收通过且无新增改动时直接收尾汇报，避免反复重跑耗时验证或做任务外打磨优化；
  3. **修根因、反空转与探索收敛**：验证失败时定位并修复根因，禁止删测试、弱化断言或加无效兜底；同一思路连续 2–3 次验证仍失败，或探索已覆盖关键信息却迟迟未落盘时，停止细碎微调，先重核需求边界并收敛出最小可验证方案；
  4. **弹性汇报与 `read` 行号引用**：回复默认简洁直给，按任务体量决定篇幅（简单确认或小改动不套用重模板；较大改动简明说明修改文件、关键逻辑与真实验证结果）；`read` 文本输出已通过 `extensions/lib/read-line-numbers.ts` 的 `tool_result` 钩子自带 `<行号>: ` 前缀，讲解代码时直接引用对应的文件路径与行号（无需再额外运行 `rg -n` 或 `nl -ba`），调用 `edit` 时 `oldText`/`newText` 严禁包含行号前缀。

### 4.2 协调状态对象：`extensions/lib/runtime-state.ts`
不再使用模块级导出单例，改为导出工厂 `createRuntimeState()`，由 `extensions/index.ts` 实例化一次并注入各模块：

```ts
export interface BgTaskSummary {
  id: string;
  command: string;
  status: "running" | "completed" | "failed" | "cancelled" | "timed_out";
  branchEpoch: number;
  goalRunId?: string;
  logPath: string;
  fileError?: string;
  exitCode?: number | null;
}

export interface GoalState {
  active: boolean;
  goalRunId: string | null;
  branchEpoch: number;
  objective: string;
  maxTurns: number;
  usedTurns: number;
  status: "idle" | "active" | "completed" | "stopped" | "exhausted";
  phase: "idle" | "starting" | "running" | "waiting_bg";
  stopReason?: string;
  completionSummary?: string;
  completionEvidence?: string;
  touchedFiles: Set<string>;
}

export interface RuntimeState {
  shuttingDown: boolean;
  hostMode: "tui" | "rpc" | "json" | "print";
  branchEpoch: number;
  currentRunGoalId: string | null;
  plan: { active: boolean };
  goal: GoalState;
  bgTasks: Map<string, BgTaskSummary>;
}
```

### 4.3 差异化只读约束与受限 Git 工具：`lib/readonly-guard.ts` + `lib/git-read.ts`

权限边界明确声明：**本模块提供应用层工具权限约束（非操作系统级沙箱）**，未知工具**默认拒绝**。两个 profile 明确区分权限边界，彻底消除共享白名单冲突：

| 工具 / 能力 | `reviewer` / `explorer` 子进程 | 主会话 `/plan` 模式 | 设计说明 |
| :--- | :---: | :---: | :--- |
| `read` | 允许 | 允许 | 查看源码 |
| `grep` / `find` / `ls` | 允许（子进程显式开启） | 允许（若启用） | `grep` 原生带行号，可精准核对行号 |
| `git_read` | **允许**（子进程挂载） | 不必常驻主会话 | 受限只读 git 接口，无 shell |
| `bash` | **禁止（不注册、不放行）** | **受限放行**（严格参数形态白名单，强制同步执行） | 主会话默认未开 `grep`/`find`/`ls`，且切 `/plan` 不改工具列表以保前缀稳定；子进程彻底无 `bash` 堵死解释器/脚本写入 |
| `web_search` | **禁止** | 允许 | 严格遵守 `reviewer.md` 禁止主动访问网络的要求 |
| `subagent` | **禁止**（防递归） | 允许（仅限只读角色） | 规划期允许委派只读 `explorer` / `reviewer` |
| `edit` / `write` / `bg_task` / `goal_complete` | **禁止** | **禁止** | 所有写工具与状态变更工具硬拦截 |
| **任何其他未知工具** | **默认拒绝** | **默认拒绝** | Fail-closed |

1. **`lib/git-read.ts`（~150 行，仅挂载给只读子智能体）**：
   - 工具名：`git_read`，参数 `{ action: "status" | "diff" | "show" | "log" | "blame", ref?: string, path?: string, staged?: boolean, limit?: number, startLine?: number, endLine?: number }`（直接沿用子进程 `cwd`，不开放单独 `cwd` 字段）；
   - 底层使用 `child_process.execFile("git", args, { cwd, maxBuffer: 4 MiB })`（**绝不启用 `shell: true`**），公共前缀固定 `--no-pager --no-optional-locks --no-lazy-fetch --literal-pathspecs -c core.fsmonitor=false`，并在 `diff`/`show` 附加 `--no-ext-diff --no-textconv`、`blame` 附加 `--no-textconv`；
   - 按 `action` 严格校验 `ref`（不以 `-` 开头、无空白/`\0`，`diff(staged:true)` 与 `blame` 仅允许单修订，`show` 拒绝 `:path` blob）、`path` 放 `--` 后且保留字面空白、`blame` 行号成对校验；50 KiB/2000 行展示头截断、4 MiB 执行硬上限报错、拒绝二进制 NUL 输出。
   - **完整覆盖 `reviewer` 需求**：工作区 `git diff`、暂存区 `git diff --cached`、`git status`、`git show`、`git log`、`git blame` 全部受控可用；源码阅读和行号核对由 `read` + `grep` 完成。
2. **`lib/readonly-guard.ts`（~125 行）**：
   - 导出纯函数 `checkReadonlyToolCall(toolName, input, profile: "plan" | "subagent-readonly")`：
     - `subagent-readonly` profile：仅放行 `["read", "grep", "find", "ls", "git_read"]`，其余全部拒绝；
     - `plan` profile：仅放行 `["read", "grep", "find", "ls", "web_search", "subagent", "bash"]`（`subagent` 额外校验 `input.agent` 非空；`bash` 走 `isAllowedReadonlyBash(command)`）；其余全部拒绝；
   - **`isAllowedReadonlyBash(command)`（最小引号分词 + 严格参数形态，默认拒绝，不写完整 Shell 解析器）**：
     - 最小词法切分识别成对单/双引号内的字面参数（支持 `rg "foo|bar" src/`）；直接拒绝不闭合引号、多行脚本、任何命令替换（`$(`、`` ` ``）、双引号内变量展开 `$`，以及引号外出现重定向（`>`、`<`）、管道 `|`、分号 `;`、逻辑/后台连接符 `&`；
     - 首命令与参数形态严格命中白名单：纯读取/统计命令（`ls`、`pwd`、`tree` 禁 `-o`、`cat`、`head`、`tail`、`nl`、`wc`、`file` 禁 `-C`/`--compile`、`stat`、`du`、`df`、`uname`、`which`、`type`、`realpath`、`dirname`、`basename`、`diff`）；`rg`/`grep`/`egrep`/`fgrep`（按二进制显式白名单放行已知只读搜索参数，未知选项及 `--pre`/`--pre-glob`/`--hostname-bin`/`-z` 一律拒绝）；`fd`（禁 `-x`/`--exec`/`-X`/`--exec-batch`）；`find`（禁 `-exec`/`-execdir`/`-ok`/`-okdir`/`-delete`/`-fprint*`/`-fls`）；`git` 仅允许全局参数 `--no-pager` 与 `-C <dir>`，子命令限定 `status|diff|log|show|blame|rev-parse|ls-files|describe` 及 `branch --list [pattern]|--show-current`；以及精确版本查询（`node -v/--version`、`npm/pnpm/bun -v/--version`、`python3/rustc/cargo --version`、`go version`）；
     - 显式省去 `sed`/`sort`/`uniq` 等带写文件参数隐患的多用途命令；**一切解释器（`python`/`node -e`/`sh`/`bash`）、仓库本地脚本（`./...`）、写命令与未列明命令默认全部拒绝**。

### 4.4 `/plan` 只读模式：`modules/plan-mode.ts`
- 命令：`/plan`（切换开关）、`/plan on`、`/plan off`、`/plan status`；状态持久化 `pi.appendEntry("plan-mode", { active })`，由 `extensions/index.ts` 在 `session_start`/`session_tree` 从当前分支恢复（注：Pi 1.8.0 在空白新会话收到首条普通消息前不落盘会话文件，命令在空白会话启用 `/plan on` 时会于 UI notify 中明确提示）。
- **与 `/goal` 双向互斥**：当 `state.goal.active` 为真时拒绝 `/plan on`（及从 off 切 on），提示先执行 `/goal stop`。
- `tool_call`：当 `state.plan.active` 为真时调用 `checkReadonlyToolCall(event.toolName, event.input, "plan")`，拒绝时返回 `{ block: true, reason }`。
- `before_agent_start`：当 `state.plan.active && event.messageType === "user"` 时，仅返回队尾 `message`（`display: false`，极短只读规划提醒），**不修改 `systemPrompt`、不调用 `setActiveTools`**。

### 4.5 声明式只读子智能体：`modules/subagent.ts` + `subagent-readonly-entry.ts` + `agents/*.md`
- **工具接口**：`subagent({ agent: string, task: string, cwd?: string })`（先聚焦单次调用）。
- **角色定义与模型继承**：
  - 每次调用读取内置角色与 `$AGENT_DIR/agents/*.md`，用户同名定义整体覆盖内置角色。支持 `PI_CODING_AGENT_DIR`、`~` 展开及符号链接。文件头支持 `name`、`description`、`tools?`、`model?`、`thinking?`、`timeout?`。
  - `timeout` 以正整数秒限制整个子进程的运行时间。内置 `reviewer` 配置为 1800 秒，未声明时默认 600 秒。
  - **模型与思考挡位继承规则**：`model` 与 `thinking` 独立声明；frontmatter 省略 `model` 或为 `"@default"` 时继承主会话 `ctx.model`（拆为 `--provider <p> --model <id>` 兼容含 `/` 或 `:` 的模型 ID），显式指定时按指定值覆盖；`thinking` 省略或 `"@default"` 时继承 `ctx.thinkingLevel ?? pi.getThinkingLevel()`，显式指定时覆盖；
  - `tools` 清洗：过滤掉所有非只读工具（`bash`/`edit`/`write`/`subagent`/`web_search`），旧名 `glob` 映射为 `find`；未声明 `tools` 默认给 `["read", "grep", "find", "ls", "git_read"]`，**显式声明但清洗为空时直接报角色配置错误**。
- **子进程隔离与受限工具挂载**：
  - 启动 `pi --mode json --no-session --no-mcp --no-approve --offline --no-extensions --extension <abs>/extensions/subagent-readonly-entry.ts --no-skills --no-prompt-templates --no-themes --tools <cleaned> --system-prompt <tmpPromptFile> --append-system-prompt "" [--provider <p> --model <id> | --model <override>] [--thinking <level>]`，**任务正文通过 piped `stdin` 原文传递**（避免 `-- <task>` 中 `@` 开头被 `args.js:61` 误解析为附件及超长 diff 触发 argv 长度限制），同时保留项目 `AGENTS.md`/`CLAUDE.md` 并彻底屏蔽主会话 `APPEND_SYSTEM.md`；
  - `subagent-readonly-entry.ts`（~60 行）做两件事：注册受限 `git_read` 工具 + 在 `tool_call` 调用 `checkReadonlyToolCall(..., "subagent-readonly")`（默认拒绝白名单外一切工具）；
  - 严格按 LF 切分 JSONL 流（`StringDecoder`，禁用 `readline`），按严格终态契约校验（退出码 0、零解析错误、未中止 `agent_settled`、末条 assistant `stopReason === "stop"` 且文本非空）；监听主 `signal` 与超时升级杀子进程组，从创建临时目录起全程 `try/finally` 清理。
- **内置只读角色**：
  - `agents/reviewer.md`：以 Codex 7 维评审规范为底本重构（~122 行），保留验收契约审计、软件工程设计质量同等定级、反过度工程/反抓极端情况护栏、`Evidence`/`Verification gaps` 输出约束与第 2/3 轮增量复审纪律；frontmatter 固定 `tools: read, grep, find, ls, git_read`、`model: "@default"`，并对齐自带行号的 `read` 与受限 `git_read`；
  - `agents/explorer.md`：~30 行轻量只读探索角色，使用相同只读工具集，返回文件路径、行号与调用链摘要。

### 4.6 长耗时 `bash` 异步状态机与宿主模式分流：`lib/bg-task-manager.ts` + `modules/async-bash.ts`

#### 4.6.1 两类宿主的模式分流（依据 `ctx.mode`）
已核实 `ctx.mode` 返回 `"tui" | "rpc" | "json" | "print"`（`docs/extensions.md:1171-1174`），且 `json`/`print` 模式在 `session.prompt()` 返回后会立即销毁 runtime 触发 `session_shutdown`（`dist/modes/print-mode.js:111-153`）：

| 宿主模式 | 判定条件 | 执行策略 | 完成通知 |
| :--- | :--- | :--- | :--- |
| **长驻会话** | `ctx.mode === "tui" \|\| ctx.mode === "rpc"`（且非 `/plan`、非程序化嵌套调用 `toolCallId.includes("/")`） | 默认同步等待 `yieldSeconds`（缺省 **`10s`**，支持 `PI_BG_YIELD_SECONDS` 覆写），超窗或显式 `background: true` 自动转后台状态机（硬超时默认 **`600s`**，支持 `PI_BG_MAX_TIMEOUT_SECONDS` 覆写；自动 yield 时若 `timeout <= yieldSeconds` 则同步等待） | 进程退出/超时且 `!state.shuttingDown` 且归属当前 `branchEpoch` 时由唤醒策略决定是否调用 `pi.sendMessage(..., { triggerTurn, deliverAs: "followUp" })` |
| **一次性调用 / `/plan` / 嵌套调用** | `ctx.mode === "json" \|\| ctx.mode === "print"`，或 `state.plan.active`，或 `toolCallId.includes("/")` | **禁用转后台**（忽略 `background: true`），同步等待至进程退出、取消或硬超时（默认 `600s`）后直接返回终态与完整 `structuredContent` | 不发送异步完成通知 |

#### 4.6.2 完整输出累积与日志文件生命周期（解决“丢开头”问题）
借鉴 `pi 1.8.0` 内置 `OutputAccumulator` 与 `output-files.js`（`0o600`、`flag: "wx"`）机制，在 `bg-task-manager.ts` 中实现零外部依赖的 `FullOutputBuffer`：
1. **启动起即完整保留**：进程一产生 stdout/stderr 数据，同时送入：
   - **有界内存尾预览**（最多保留尾部 2000 行 / 50KB 供同步返回，并支持截取紧凑尾摘要供后台通知）；
   - **原始字节暂存 `rawChunks`**（仅当尚未落盘时，同时监控 `totalRawBytes`、`totalDecodedBytes` 与 `totalLines`）。
2. **何时落盘（从 byte 0 无损且带背压）**：满足以下任一条件立即创建 `/tmp/pi-bg-<taskId>-<rand>.log`（`mode: 0o600, flags: "wx"`），先按序将累计的 `rawChunks` **从 byte 0 完整刷入文件**并释放 `rawChunks` 内存，随后所有新 chunk 直接流式写入并支持 `write() === false` 暂停 stdio 背压：
   - 累计输出超过同步返回阈值（2000 行、50KB 原始字节或 50KB 解码字节）；
   - 命令触发转后台（`persistNow()` 等待截至交接点的写回调完成后才公开 `logPath`）。
3. **两条路径返回契约**：
   - **同步路径（未转后台）**：
     - 未截断：直接返回完整文本与完整 `structuredContent`，不产生磁盘文件；
     - 已截断：返回尾部 2000 行 / 50KB + 完整日志路径 `fullOutputPath`（匹配 Pi `BashToolDetails` 契约，模型可通过 `read`/`grep` 读取开头标记）以及上限 1 MiB 的 `structuredContent`。
   - **后台路径（长驻会话直接模型调用）**：
     - 经单一原子发布点写入共享 `state.bgTasks` 后返回 `{ taskId, status: "running", logPath, tailPreview }`（不伪造 `exit_code`）；
     - 结束通知携带紧凑摘要（`taskId`、`status`、`exitCode`、`durationMs`、最多 30 行 / 4KB 尾摘要与同一个 `logPath`，若发生迟发磁盘错误则改报 `fileError`）；同时提供 `bg_task({ action: "list" | "tail" | "kill", taskId?, lines? })` 和 `/tasks`。
4. **何时删除日志文件**：
   - 仅登记 `stream 'open'` 成功打开的自建文件（`wx` 遇已有路径不登记、不删除他人文件）；
   - 在**当前会话存活期间一直保留可读**，供模型随时核查开头报错；
   - 在 `session_shutdown` 时等待全部在途任务收尾与 writer 关闭后统一 `rm(..., { force: true })` 清理，无长期残留。

#### 4.6.3 任务状态机与回收权责

```mermaid
stateDiagram-v2
    [*] --> running: spawn(detached 进程组)
    running --> completed: exitCode === 0
    running --> failed: exitCode !== 0 / 信号异常
    running --> cancelled: bg_task(kill) / signal abort / session_shutdown
    running --> timed_out: 超过硬超时 (默认 600s)
    completed --> [*]
    failed --> [*]
    cancelled --> [*]
    timed_out --> [*]
```

| 终止场景 | 进程回收责任方 | 是否发送完成唤醒通知 |
| :--- | :--- | :--- |
| 正常完成（同步 / 后台） | shell 退出且管道关闭（或退出后 100ms 静默宽限到期），释放定时器与文件流 | 同步不发；后台在 `tui`/`rpc`、同 `branchEpoch` 且 `!state.shuttingDown` 时按唤醒策略决定 |
| 硬超时（默认 `600s`，可由 `timeout` 覆盖） | `bg-task-manager` 定时器按受管进程组 `-pid` 存活检测执行 `SIGTERM` → 2s `SIGKILL` | 同步直接抛超时错误；后台在 `tui`/`rpc`、同 `branchEpoch` 且 `!state.shuttingDown` 时发送 `timed_out` 通知 |
| 主动取消（同步 `signal` abort 或 `bg_task(kill)`） | 工具取消回调 / `bg_task(kill)` 回收受管进程组（幂等） | **不发唤醒通知**（操作已同步返回结果） |
| 会话关闭（`session_shutdown`） | 先置 `state.shuttingDown = true`，再统一按 `-pid` 存活回收全部 `running` 进程组、等待全部流关闭并删自建日志 | **禁止发任何通知** |

### 4.7 `/goal` 探索态终态验收闭环：`lib/goal-state.ts` + `modules/goal-mode.ts`

- **定位**：仅用于目标明确、但中间步骤需多轮探索迭代的任务（常规方案实现由 `APPEND_SYSTEM.md` 负责）；所有驱动 `/goal` 的入口统一限定长驻模式（`tui`/`rpc`），并与 `/plan` 双向互斥（`/plan` 中禁开 `/goal`，活跃 `/goal` 中禁开 `/plan on`）。
- **命令与工具**：
  - `/goal <目标与验收标准> [--max-turns <N>]`（默认 `N = 12`，校验 `N >= 1`）、`/goal status`、`/goal stop`；
  - `goal_complete({ summary, evidence })`：提交完成摘要与验证依据后将状态置为 `completed` 并持久化。
- **“轮（cycle）”的统一定义与唯一扣减点（严格 1:1 对应）**：
  - **定义**：1 轮 = 1 次目标驱动的 Agent 运行周期（到下一次 `agent_before_settle` 为止），**首轮启动、等待态用户补充指引、普通续跑（`agent_before_settle`）、等待态后台完成唤醒**四者共用同一个 `usedTurns` 计数器与同一个 `maxTurns` 上限；
  - **唯一扣减时机**：
    1. 首轮在匹配 `goal-start` 与 `goalRunId` 的 `before_agent_start` 扣减为 `usedTurns = 1` 并切 `phase = "running"`；
    2. **等待态（`phase === "waiting_bg"`）下用户手动发送普通消息**：视为向当前目标补充指引，在 `before_agent_start(user)` 调用 `consumeGoalTurn` 扣减 1 轮、同步翻回 `phase = "running"`、绑定 `currentRunGoalId` 并在队尾附短提示，继续受 `/goal` 闭环管理；
    3. **流式执行期（`phase === "running"`）**完成的后台任务仅以 `triggerTurn: false` 记录结果，**不扣预算、不排队无法撤回的 `followUp`**，交由本周期 `agent_before_settle` 统一裁决（先判 `usedTurns >= maxTurns` 耗尽 → 再判运行中后台任务转 `phase = "waiting_bg"` 休眠不空转 → 最后有余量时扣 1 轮并 `continue: true`）；
    4. **仅当目标处于稳态等待（`phase === "waiting_bg"`）**且收到匹配后台任务完成（或在 `agent_before_settle → agent_settled` 交接缝隙内最后一个任务恰好结束经 `agent_settled` 补检），才扣 1 轮、同步翻 `phase = "running"` 并唤醒新一轮。

#### 完整时序图（首轮启动 → 后台等待 → 唤醒 / 用户指引 → 达成或耗尽预算）

```mermaid
sequenceDiagram
    participant U as 用户
    participant C as /goal 命令与 goal-mode
    participant P as Pi 运行时
    participant B as async-bash 与 bg-task-manager

    U->>C: 输入 /goal 目标 --max-turns N
    C->>C: 校验长驻/空闲/非plan/有模型，生成 goalRunId，usedTurns=0, phase="starting", appendEntry
    C->>P: pi.sendMessage(goal-start, triggerTurn:true)
    P->>C: before_agent_start (goal-start)
    C->>C: 扣减首轮 usedTurns = 1 (1/N)，phase="running"，记录 currentRunGoalId
    P->>B: 模型启动长耗时命令 (绑定 currentRunGoalId)
    B-->>P: 超 10s 转后台，返回 taskId (running)
    P->>C: agent_before_settle (未调用 goal_complete)
    alt usedTurns >= maxTurns
        C->>C: 置 status="exhausted", active=false, phase="idle", appendEntry
        C-->>U: 提交 goal-exhausted 摘要 (不再等待唤醒)
    else 有本目标 running 后台任务 且 usedTurns < maxTurns
        C->>C: 置 phase="waiting_bg"
        C-->>P: 返回 continue:false (休眠等待，不空转；settled 补检交接缝隙)
        Note over U,C: 若此时用户手动发普通消息，视为补充指引：扣 1 轮并翻回 phase="running" 继续受 /goal 管理
        B->>B: 后台命令结束 (completed/failed)
        B->>C: onComplete(record)
        alt goal.active && phase==="waiting_bg" && 归属匹配 && usedTurns < maxTurns
            C->>C: 扣减唤醒轮 usedTurns += 1，同步翻 phase="running"
            C->>P: pi.sendMessage(bg-task-done + goal尾注, triggerTurn:true, followUp)
            P->>C: 模型检查结果，调用 goal_complete 或继续修复
        else 流式运行期 / 目标已结束 / 预算耗尽
            C->>P: pi.sendMessage(bg-task-done, triggerTurn:false) (只记状态，不扣费、不重启旧目标)
        end
    else 无后台任务 且 usedTurns < maxTurns
        C->>C: 扣减续跑轮 usedTurns += 1，保持 phase="running"
        C-->>P: 注入续跑提示 + continue:true
    end
```

- **迟到通知、异常收敛与终止保护**：
  - 仅在显式 `/goal stop`、`goal_complete`、预算耗尽、主动 Abort（`agent_settled(aborted=true)`，Pi 会跳过 `agent_before_settle`）、模型错误（`agent_before_settle(outcome="error")`）或跨重启/切树恢复失去执行者的快照时，才将 `state.goal.active = false`、`phase = "idle"` 并持久化对应终态（`stopped` / `completed` / `exhausted`）；
  - 后台任务启动时绑定当前 run 的 `currentRunGoalId`；目标结束后才到达的迟到后台完成通知必然命中 `!state.goal.active` 或 `goalRunId` 不匹配，**仅发送 `triggerTurn: false` 的状态消息（不唤醒、绝不重启旧目标）**；
  - 预算耗尽退出时通过 `agent_before_settle` 提交可见的 `goal-exhausted` 摘要（如实列出已用轮次、原始目标、本目标观测到的已改文件 `touchedFiles`、关联后台任务 ID，以及“尚未取得完成证据”的说明）。

### 4.8 按需联网搜索：`lib/deepseek-search.ts` + `modules/web-search.ts`（含阶段 4 待验证外部依赖）
- **定位**：轻量单工具 `web_search({ query: string, count?: number, needContent?: boolean })`（`query` 1–128 字符，`count` 默认 5、上限 10，`needContent` 默认 `false`）。
- **外部依赖状态标注（待阶段 4 实测验证，仅前置约束搜索模块，不阻塞 `/goal`）**：
  - 已确认采用**独立官方 `DEEPSEEK_API_KEY` 直连** DeepSeek 独立搜索接口 `POST https://api.deepseek.com/v1/tools/search`（`DEEPSEEK_SEARCH_BASE_URL` 作为可选完整端点 URL 覆盖），预期响应 `results[].{ title, url, summary, snippet, content }`；
  - **但该端点尚未在本机使用真实 Key 实测过**，因此在阶段 4 Commit 2 编码前提醒用户一起执行一次真实 HTTP 探测核实端点可达性与实际响应字段，若不可用再切换为备选搜索源（不提前堆砌多套 provider 适配）。
- **输出控噪与超时**：使用 `AbortSignal.any([signal, AbortSignal.timeout(15_000)])` 覆盖请求与响应体读取，按先删 `<script>`/`<style>` 再去标签与 UTF-8 16 KiB 上限控噪，优先输出精炼 `title` / `url` / `summary`（回退 `snippet`）；缺 Key 直接报错，HTTP 非 2xx 默认仅报状态码并对 Key 脱敏，杜绝错误正文回显凭据或大段 HTML。

---

## 5. 更改规模预估

| 模块 / 文件 | 预估代码量 | 依赖 |
| :--- | :---: | :--- |
| `prompts/APPEND_SYSTEM.md`、`agents/explorer.md`、`extensions/package.json`、`scripts/link.sh` | ~115 行（Markdown/JSON/Shell） | 零依赖 |
| `agents/reviewer.md` | ~122 行（基于 Codex 7 维版重构，适配 Pi 只读工具与增量复审） | 零依赖 |
| `extensions/index.ts` + `extensions/lib/runtime-state.ts` | ~105 行 TS | Pi ExtensionAPI (仅类型) |
| `extensions/lib/readonly-guard.ts` + `extensions/modules/plan-mode.ts` | ~225 行 TS | Node 内置 |
| `extensions/lib/git-read.ts` + `lib/agent-loader.ts` + `lib/jsonl-parser.ts` + `subagent-readonly-entry.ts` + `modules/subagent.ts` | ~600 行 TS | Node `child_process` |
| `extensions/lib/bg-task-manager.ts` + `extensions/modules/async-bash.ts` | ~520 行 TS | Node `child_process`/`fs` |
| `extensions/lib/goal-state.ts` + `modules/goal-mode.ts` + `lib/deepseek-search.ts` + `modules/web-search.ts` | ~595 行 TS | Node `fetch` |
| `evals/pi-runner.ts` + `evals/run.ts` + `evals/cases.ts`（绝对路径解析、提示词控制与扩展专属用例） | ~110 行 TS | 已有评测基础设施 |
| `tests/*.test.ts`（纯模块单测 + 本地 mock 端点的 `pi --mode rpc`/`json`/`-p` E2E 测试） | ~1,450 行 TS | Node `node:test` |
| **合计（不含迁入的 `reviewer.md`）** | **核心 TS ~2,045 行 + 测试与评测改动 ~1,560 行** | **零第三方 npm 运行时依赖** |

---

## 6. 评测基线、扩展组对照与缓存验收规范

核实当前 `evals/pi-runner.ts:138-161` 固定传递 `--no-extensions` 且子进程 `cwd` 位于 `/tmp/pi-eval-*`，因此：
1. **阶段 1 同步补齐 `evals/pi-runner.ts` 与 `evals/run.ts`**：在启动 `pi` 前对每个 `--extension` 与 `--append-system-prompt` 参数执行 `path.resolve()` 转为绝对路径（后者并校验文件可读，避免 Pi 将不存在路径按字面文本处理）；支持多条顺序 `prompts[]`（供 `plan-readonly-guard` 先发 `/plan on` 再发写测试）；新增采集 `entry_appended` 事件；增加可选 `--no-context-files`（仅禁用 `AGENTS.md`/`CLAUDE.md`，不影响全局 `APPEND_SYSTEM.md`）；扩展专属用例归入独立 `EXTENSION_CASES`，默认无 `--case` 仍只跑公共基线用例。
2. **可直接执行的基线组 vs 扩展组对比命令**（控制同一模型、同一静态提示词条件）：
   ```bash
   # 基线组：裸 Pi（不加载扩展入口）
   node evals/run.ts --model qoder/qoder-team/dfmodel

   # 扩展组：显式加载单一扩展入口（绝对路径或经 path.resolve 解析的相对路径）
   node evals/run.ts --model qoder/qoder-team/dfmodel --extension ./extensions/index.ts

   # 路线 A 数据观测：在无软链条件下对比 APPEND_SYSTEM.md 对模型改后主动验证率的影响
   node evals/run.ts --model qoder/qoder-team/dfmodel --append-system-prompt ./prompts/APPEND_SYSTEM.md --extension ./extensions/index.ts
   ```
   - **变量控制说明**：若 `~/.pi/agent/APPEND_SYSTEM.md` 已通过软链挂载，则两组共享相同静态提示词，此时对比的是**纯 TS 扩展层影响**；若需单独隔离评估 `APPEND_SYSTEM.md` 效果，须在无软链下通过 `--append-system-prompt` 显式对照。
3. **防“未加载扩展也全绿”的专属断言**：扩展组必须运行并断言至少一条**仅加载 `extensions/index.ts` 才会出现的行为**（阶段 1 的 `plan-readonly-guard`：`/plan on` 后 `write` 返回 `[plan-mode]` 且目标文件不存在），否则判定扩展组评测无效。
4. **缓存验收严格分层（不承诺固定命中率或“零失效”）**：
   - **确定性前缀稳定性检查（自动化必过）**：通过本地 mock 端点测试验证加载 `extensions/index.ts` 后，静态 System Prompt 与有序声明工具列表在重复启动及开关 `/plan`、`/goal` 前后保持 UTF-8 字节级一致；
   - **服务端实际缓存命中率（观察性 A/B 指标）**：在同模型、同静态提示词下对比基线组与扩展组的 `cacheRead` 与 `cacheRead / (input + cacheRead)`；当基线组 `cacheRead > 0` 而扩展组退化归零时判定为回归；当提供方本身返回 `cacheRead === 0` 时标记为“提供方未上报缓存命中”，**不将其当作缓存无退化的通过证明**。

---

## 7. 分阶段实现规划

每个阶段独立实现、独立验收、独立提交（Conventional Commits）。各阶段详细实现文档见 [docs/phases/README.md](phases/README.md)。

### 阶段 1：单入口底座 + 静态工程纪律 + `/plan` + 评测路径修复（路线 A）
- **详细文档**：[docs/phases/phase-1.md](phases/phase-1.md)
- **具体改动点**：
  - 新增 `prompts/APPEND_SYSTEM.md`、`extensions/package.json`、`extensions/index.ts`、`scripts/link.sh`；
  - 新增 `extensions/lib/runtime-state.ts`、`extensions/lib/readonly-guard.ts`、`extensions/modules/plan-mode.ts`；
  - 更新 `evals/pi-runner.ts`、`evals/run.ts`、`evals/cases.ts`（绝对路径解析、多 prompt 支持、`--append-system-prompt` 校验、新增独立 `plan-readonly-guard` 扩展专属用例）；
  - 新增 `tests/readonly-guard.test.ts`、`tests/helpers/mock-openai-server.ts`、`tests/phase1-pi-e2e.test.ts`。
- **实现需求**：单入口显式共享状态；静态工程纪律生效；`/plan` 应用层只读拦截且保持前缀稳定；通过 `evals` 实测 `APPEND_SYSTEM.md` 下 DeepSeek Flash / MiniMax 的改后主动验证率（验证路线 A）。
- **验收条件**：
  1. `node --test tests/readonly-guard.test.ts` 全绿，覆盖引号/参数形态白名单正反例；
  2. `node --test tests/phase1-pi-e2e.test.ts` 全绿，覆盖真实 `pi --mode rpc` 同进程与跨进程前缀字节稳定、`/plan on/off` 拦截与放行、持久会话跨重启恢复、临时 `PI_CODING_AGENT_DIR` 软链自动发现；
  3. 执行第 6 节基线组与扩展组 `evals/run.ts` 对比（含 `plan-readonly-guard` 专属断言与 `APPEND_SYSTEM.md` 主动验证率实测）。

### 阶段 2：声明式只读 `subagent` + 受限 `git_read`（打通 Review 工作流）
- **详细文档**：[docs/phases/phase-2.md](phases/phase-2.md)
- **具体改动点**：
  - 新增 `extensions/lib/git-read.ts`、`extensions/lib/agent-loader.ts`、`extensions/lib/jsonl-parser.ts`、`extensions/subagent-readonly-entry.ts`、`extensions/modules/subagent.ts`；
  - 更新 `extensions/index.ts` 注册 `registerSubagent(pi, state)`；
  - 迁入并适配 `agents/reviewer.md`，新增 `agents/explorer.md`，更新 `scripts/link.sh` 软链 `agents/*.md`；
  - 新增 `tests/git-read.test.ts`、`tests/subagent.test.ts`、`tests/phase2-subagent-e2e.test.ts`。
- **验收条件**：纯单测 + 本地 mock 端点的真实 `pi` E2E（工作区/暂存区独立 diff 与真实行号评审、`stdin` 原文投递、`APPEND_SYSTEM.md` 屏蔽、`AGENTS.md` 保留、未授权工具按 callId 报错、模型与思考继承/覆盖、`/plan on` 下委派、Abort/超时进程组清理）+ 真实 `/skill:implementation-review-loop` 闭环。

### 阶段 3：长耗时 `bash` 异步状态机 + 无损日志 + 宿主模式分流
- **详细文档**：[docs/phases/phase-3.md](phases/phase-3.md)
- **具体改动点**：
  - 更新 `extensions/lib/runtime-state.ts`（增 `branchEpoch` 等）；
  - 新增 `extensions/lib/bg-task-manager.ts`、`extensions/modules/async-bash.ts`；
  - 更新 `extensions/index.ts` 注册 `registerAsyncBash(pi, state)` 与 `session_shutdown` 统一清理；
  - 新增 `tests/bg-task-manager.test.ts`、`tests/async-bash-e2e.test.ts`。
- **验收条件**：纯单测（双路径全量字节哈希、慢盘背压、快速退出与发布竞态、`wx` 所有权、迟发写错、同组后代存活 `TERM→KILL` 升级与 `shutdown` 回收）+ 真实 `pi --mode rpc` / `pi --mode json` / `pi -p` 端到端验收 + 单入口 `plan-mode` × `async-bash` 共享状态联动（`/plan on` 强制只读 `bash` 同步执行、拦截写 `bash` 与 `bg_task`、前缀字节稳定）。

### 阶段 4：`/goal` 探索态统一预算闭环 + DeepSeek `web_search`
- **详细文档**：[docs/phases/phase-4.md](phases/phase-4.md)
- **具体改动点**：
  - Commit 1（独立于外部搜索端点）：更新 `runtime-state.ts`、`plan-mode.ts`（双向互斥）、`async-bash.ts`（绑定 `currentRunGoalId` 与 `extraNote`）、`index.ts`；新增 `lib/goal-state.ts`、`modules/goal-mode.ts`、`tests/goal-mode.test.ts`、`tests/goal-e2e.test.ts`；
  - Gate 0（仅前置约束 Commit 2）：提醒并配合用户使用官方 `DEEPSEEK_API_KEY` 对 `POST https://api.deepseek.com/v1/tools/search` 做一次最小真实 HTTP 探测；
  - Commit 2：新增 `lib/deepseek-search.ts`、`modules/web-search.ts`、`tests/web-search.test.ts`，接入 `index.ts` 并补全整链 E2E。
- **验收条件**：纯单测 + 真实 `pi --mode rpc` / `json` / `-p` 单入口 E2E（空闲单次 `/goal` 立即启动、`maxTurns=1/2` 并发后台统一预算零空转、交接缝隙补检、`waiting_bg` 手动消息消耗 1 轮继续受 `/goal` 管理、停止/Abort/错误后放行后台零重启、真实 `ctx.navigateTree()` 切树与一次性宿主守卫、`/plan` ⇄ `/goal` 双向互斥与前缀稳定）+ `web_search` 脱敏/控长/超时单测与真实 Pi `/plan on` 调用及子进程拒绝整链验收。

---

## 8. 已确认的配置决策与待实测外部依赖

### 8.1 已定稿决策
1. **常态改后验证策略（路线 A）**：取消常态启发式 `verify-gate` 与 `verify-rules`；常态依靠 `prompts/APPEND_SYSTEM.md` 纪律（阶段 1 用 `evals/` 实测 DeepSeek Flash / MiniMax 实际表现），重要改动依靠阶段 2 `reviewer` 与阶段 4 `/goal`；未来若某仓库确需硬门禁，再按最小原则增加显式项目配置（如 `.pi/verify.cmd` 或 Stop hook），有配置才执行、不配置不猜。
2. **`/goal` 等待态（`waiting_bg`）用户手动发消息语义**：视为向当前目标补充指引，调用 `consumeGoalTurn()` 消耗 1 轮预算并同步翻回 `phase = "running"`，继续受 `/goal` 闭环管理；只有显式 `/goal stop`、`goal_complete`、预算耗尽、主动 Abort 或模型错误（以及跨重启/切树恢复失联快照）才停止目标。
3. **DeepSeek Search API 接入方式**：采用独立官方 `DEEPSEEK_API_KEY` 直连 `https://api.deepseek.com/v1/tools/search`（`DEEPSEEK_SEARCH_BASE_URL` 作为可选完整端点 URL 覆盖）。
4. **`async-bash` 默认阈值**：长驻会话同步 yield 窗口定为 **`10s`**，后台硬超时定为 **`600s`**；同时支持单次参数（`yieldSeconds`、`timeout`）与环境变量（`PI_BG_YIELD_SECONDS`、`PI_BG_MAX_TIMEOUT_SECONDS`）覆盖。

### 8.2 待实测的外部依赖
- **DeepSeek 独立搜索端点契约**：`POST https://api.deepseek.com/v1/tools/search` 的实际响应格式与鉴权行为尚未在本机实测，须在阶段 4 Commit 2 编码前提醒用户一起完成一次真实 HTTP 探测确认（不阻塞阶段 1–3 及阶段 4 Commit 1 `/goal` 的实施）。
