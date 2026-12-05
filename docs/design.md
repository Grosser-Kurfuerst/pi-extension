# `pi-extension` 整体技术方案与分阶段实现规划

> **适用基准**：本机已核实的官方 `pi 1.8.0`（`@earendil-works/pi-coding-agent`）与 Node `v24.22.2`（原生执行 `.ts`）。下文对“已核实的 Pi 1.8.0 运行行为”“计划实施的设计”与“待真实环境验证的外部依赖”作明确区分。

## 1. 背景、目标与非目标边界

### 1.1 目标场景
本仓库面向官方 `pi 1.8.0`，配合 **DeepSeek Flash / MiniMax** 等主力模型，支撑以下核心研发工作流：
1. **常态按方案实现**：人工编写详细技术方案 → Agent 按方案实现代码 → 改完自动验证（普通模式下也具备未验证兜底提醒）→ 按约定结构并核对行号讲解代码；
2. **迭代实现与独立只读评审**：直接打通 `~/.agents/skills/implementation-review-loop` 与 `implement-plan-iterations`，由独立只读 `reviewer` 子智能体客观评审改动；
3. **只读调研与方案讨论**：通过 `/plan` 限制写操作，在交互会话中安全分析代码库；
4. **长耗时命令后台运行**：编译、测试等长命令在长驻会话中自动转入后台状态机，完整保留输出，结束后主动唤醒 Agent；在一次性非交互调用中同步跑完再退出；
5. **探索型长程任务与按需联网**：对路径开放的任务提供 `/goal` 有限预算闭环，并提供按需 `web_search` 查文档/报错。

### 1.2 明确的非目标（刻意不做，避免堆成第二个 OMP）
经本地 `pi 1.8.0` 源码核验与 `evals/` 实测，以下能力 **不纳入本方案**：
- **不 fork、不修改 `pi` 内核源码**：全部通过官方 `ExtensionAPI` 与 `~/.pi/agent/` 软链挂载。
- **不重写 `edit` / 输出截断 / `compaction`**：
  - 已核实 `pi 1.8.0` 内置 `edit`（`dist/core/tools/edit.js:10-28`）支持单次批量 `edits[]` 与参数容错；
  - 已核实内置 `truncate.js:10-12` 与 `output-accumulator.js:14-128` 已提供 2000 行 / 50KB 截断与临时文件落盘；
  - 已核实内置 `compaction.js:382-411` 已自带结构化 Handoff 模板与累计文件读写追踪（`fromHook: true` 反而会丢失原生累计文件追踪）。
- **不引入 `node-pty` 交互式伪终端**：编译与测试绝大部分为非交互命令，采用纯 Node 进程组状态机即可。
- **不做多代理并发编排 DSL 与 Shell AST 解析器**：`subagent` 聚焦单次只读调用；只读约束依靠严格工具白名单与极简命令前缀白名单，不实现通用 Shell 解析器。
- **不做操作系统级内核沙箱**：本方案提供的是**应用层工具权限约束**（防模型误写与越界调用），不宣称 OS 级“物理只读”。

### 1.3 核心架构原则
1. **单一扩展入口 + 显式依赖注入**：已核实 `pi 1.8.0` 扩展加载器（`dist/core/extensions/loader.js:508-512`）对 manifest 中的每个入口独立调用 `createJitiImpl(..., { moduleCache: false })`，多入口导入同一文件不会共享模块单例。因此 `extensions/package.json` **仅声明单一入口 `./index.ts`**，由入口创建唯一协调状态对象并显式注入各功能模块。
2. **尽量稳定的提示词与工具前缀**：扩展注册顺序由 `extensions/index.ts` 代码显式固定；`/plan`、`/goal` 的动态状态仅作为消息追加在 turn 队尾，不动态重写 System Prompt、不调用 `setActiveTools` 增删工具，尽量保持静态前缀字节级稳定。
3. **纯逻辑与宿主胶水分离**：只读策略判定（`readonly-guard`）、验证命令识别（`verify-rules`）、后台命令状态机（`bg-task-manager`）与 `git_read` 参数校验均写成无 UI 依赖的纯 Node/TS 模块，支持快速单元测试；同时关键跨模块联动必须通过真实 `pi` 进程验收。
4. **明确边界与硬上限**：每个续跑循环与后台任务均有硬上限（`verify-gate` 同一用户请求最多提醒 1 次、`/goal` 统一预算默认 12 轮、后台任务默认 600s 硬超时、搜索请求 15s 超时），失败及时暴露。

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
| **续跑与 `agent_start`** | `agent_before_settle` 返回 `continue: true` 后会调用 `this.agent.continue()`，**重新触发低层 `agent_start`** | `dist/core/agent-session.js:1535-1548` |
| **工具事件字段** | `tool_call` 可拦截/读 `input`；`tool_execution_end` 仅含 `toolCallId`/`toolName`/`result`/`isError`；**`tool_result` 同时含 `toolCallId`/`toolName`/`input`/`details`/`isError`** | `dist/core/extensions/types.d.ts:881-909, 1006-1060` |
| **异步唤醒接口** | `pi.sendMessage(msg, { triggerTurn: true, deliverAs: "followUp" })` 空闲时立刻启动一轮，流式时排队到本轮工具结束后递送 | `docs/extensions.md:1627-1650` |
| **完整输出落盘** | `OutputAccumulator` 在超过阈值时将历史 `rawChunks` 刷盘并持续流式写入 `0o600` 临时文件（`flag: "wx"`） | `dist/core/tools/output-accumulator.js:14-128`, `dist/utils/output-files.js:13-60` |
| **主会话默认工具** | 默认仅开启 `read`, `bash`, `edit`, `write`（不含 `grep`/`find`/`ls`） | `docs/cli.md:132`, `dist/core/system-prompt.js:13` |
| **Skills 自动发现** | 原生自动发现 `~/.agents/skills/` 与 `.agents/skills/` | `docs/skills.md:61` |

---

## 3. 整体架构与仓库布局

### 3.1 模块关系图（单一入口 + 显式依赖注入）

```mermaid
flowchart TD
    User["用户 / Pi 1.8.0 运行时"] --> StaticPrompt["prompts/APPEND_SYSTEM.md (静态工程纪律与讲解模板)"]
    User --> Skills["~/.agents/skills/ (Pi 原生自动发现)"]
    User --> Manifest["extensions/package.json (单一入口 ./index.ts)"]

    Manifest --> Entry["extensions/index.ts (创建唯一 runtimeState 并按序注册)"]

    Entry --> StateObj["runtimeState 实例 (lib/runtime-state.ts)"]

    Entry --> PlanMod["modules/plan-mode.ts (/plan 只读拦截 + 队尾提示)"]
    Entry --> AsyncBashMod["modules/async-bash.ts (覆写 bash + bg_task + 模式分流)"]
    Entry --> SubagentMod["modules/subagent.ts (声明式只读子智能体)"]
    Entry --> VerifyMod["modules/verify-gate.ts (常态改后必验守卫)"]
    Entry --> GoalMod["modules/goal-mode.ts (/goal 统一预算探索闭环)"]
    Entry --> SearchMod["modules/web-search.ts (DeepSeek Search API)"]

    PlanMod -.注入同一实例.-> StateObj
    AsyncBashMod -.注入同一实例.-> StateObj
    VerifyMod -.注入同一实例.-> StateObj
    GoalMod -.注入同一实例.-> StateObj

    PlanMod --> ReadonlyLib["lib/readonly-guard.ts (分 profile 工具白名单)"]
    VerifyMod --> VerifyRules["lib/verify-rules.ts (验证命令识别规则)"]
    AsyncBashMod --> BgLib["lib/bg-task-manager.ts (进程组状态机与完整落盘)"]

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
│   └── APPEND_SYSTEM.md                     # ~15-20 行静态工程执行纪律 + 代码讲解模板
├── agents/
│   ├── reviewer.md                          # 迁自 ~/.omp/agent/agents/reviewer.md（适配无 bash + git_read）
│   └── explorer.md                          # ~30 行只读代码库探索角色定义（无 bash + git_read）
├── extensions/
│   ├── package.json                         # 仅声明单一入口 "pi": { "extensions": ["./index.ts"] }
│   ├── index.ts                             # 单一入口：创建唯一 runtimeState、按序注册全部模块与会话生命周期钩子
│   ├── subagent-readonly-entry.ts           # 仅由 subagent 子进程通过 -e 显式加载（不在 manifest 中）
│   ├── lib/
│   │   ├── runtime-state.ts                 # 协调状态工厂与类型定义（禁止模块级全局单例）
│   │   ├── readonly-guard.ts                # 分 profile 工具白名单与 /plan 只读 bash 严格参数白名单
│   │   ├── git-read.ts                      # 受限只读 git 工具（execFile("git", ...)，不经 shell）
│   │   ├── agent-loader.ts                  # agents/*.md 发现、只读工具清洗与模型/思考继承解析
│   │   ├── jsonl-parser.ts                  # 严格 LF 切分 JSONL 流解析器（禁用 readline）
│   │   ├── verify-rules.ts                  # 可配置的测试/编译/类型检查命令识别规则
│   │   ├── bg-task-manager.ts               # 异步 bash 状态机、完整日志落盘与进程树清理
│   │   ├── goal-state.ts                    # /goal 参数解析、统一周期预算与唤醒策略纯函数
│   │   └── deepseek-search.ts               # DeepSeek Search 客户端、HTML 控噪与脱敏格式化
│   └── modules/
│       ├── plan-mode.ts                     # registerPlanMode(pi, state)
│       ├── async-bash.ts                    # registerAsyncBash(pi, state)
│       ├── subagent.ts                      # registerSubagent(pi, state)
│       ├── verify-gate.ts                   # registerVerifyGate(pi, state)
│       ├── goal-mode.ts                     # registerGoalMode(pi, state)
│       └── web-search.ts                    # registerWebSearch(pi, state)
├── tests/                                   # 基于 node:test 的单元测试与 RPC/JSON 集成测试
├── evals/                                   # 本地端到端评测套件（阶段 1 补绝对路径解析与扩展专属用例）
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

`extensions/index.ts` 显式注册顺序：
1. `registerPlanMode(pi, state)` — 最先挂载 `tool_call` 拦截，确保 `/plan` 开启时在 `async-bash` 执行前生效；
2. `registerAsyncBash(pi, state)` — 覆写 `bash`、注册 `bg_task` 与 `/tasks`，并更新 `state.bgTasks` 与后台验证状态；
3. `registerSubagent(pi, state)` — 注册声明式只读 `subagent` 工具；
4. `registerVerifyGate(pi, state)` — 常态“改后必验”守卫，通过共享 `state` 读取 `plan`/`goal`/`bgTasks` 状态；
5. `registerGoalMode(pi, state)` — 探索态 `/goal` 与 `goal_complete`，通过共享 `state` 协调 `verify-gate` 与后台任务；
6. `registerWebSearch(pi, state)` — 注册按需联网搜索工具。

**会话启动、切换与分支恢复策略**（在 `extensions/index.ts` 统一编排）：
- `session_start`（覆盖 `"startup" | "reload" | "new" | "resume" | "fork"`）与 `session_tree`（同实例分支切换）：
  1. **重置纯内存运行态**：推进 `verify.runBaseRevision = verify.editRevision`（保持 `editRevision` 进程内单调递增永不归零重用，防跨轮后台验证误匹配）、清空 `dirtyFiles`、置 `remindedThisUserRequest = false`、清空 `pendingToolStartRevision`、`shuttingDown = false`；
  2. **从当前分支恢复持久化状态**：扫描 `ctx.sessionManager.getBranch()`，取最后一条 `plan-mode` entry 恢复 `state.plan`，取最后一条 `goal-mode` entry 恢复 `state.goal`（分支中无记录则回落为非激活默认态；若恢复到的历史快照曾为 `active: true`，因原执行者与后台进程已失联，保留历史 `usedTurns`/`objective` 供 `/goal status` 查阅并自动收敛为非激活 `stopped`，避免静默续跑或在 `pi -p --continue` 绕过一次性宿主限制），同步刷新状态栏（`ctx.hasUI` 为真时）；
  3. 注意：对于 `session_tree` 分支切换，推进 `state.branchEpoch += 1` 并清空 `currentRunGoalId`；仍在运行中的后台任务维持 `bgTasks` 跟踪（可在 `/tasks` 查阅或终止），但因其 `branchEpoch` 与切换后新分支不一致，结束后不回写新分支验证、不自动唤醒且不向新分支上下文注入旧任务消息。
- `session_shutdown`（退出、切换、重载、fork 前）：先置 `state.shuttingDown = true` 禁止发出新通知，随后由 `bg-task-manager` 杀掉全部仍在运行的进程组并清理本会话登记的临时日志文件。

---

## 4. 各模块详细设计

### 4.1 静态工程执行纪律：`prompts/APPEND_SYSTEM.md`
- **定位**：位于静态系统提示词区（约 15–20 行高密度条目），补齐裸 `pi` 默认系统提示词缺失的操作闭环纪律。
- **内容边界**：
  1. **改前调研**：修改代码前先读清目标文件与上下游调用/类型定义，不凭记忆猜接口；
  2. **改后必验**：修改代码后必须执行与改动相关的编译、类型检查或单测，用真实命令输出核对后再汇报；
  3. **修根因**：验证失败时修复根因，禁止删测试、弱化断言或加无效兜底绕过失败；
  4. **代码讲解与行号核对**：完成实现或讲解代码时按「改动概览 → 核心流程与关键修改 → 验证命令与结果」组织；因 `read` 工具不返回行号，引用具体行号前先用 `rg -n` 或 `nl -ba` 核对准确行号。

### 4.2 协调状态对象：`extensions/lib/runtime-state.ts`
不再使用模块级导出单例，改为导出工厂 `createRuntimeState()`，由 `extensions/index.ts` 实例化一次并注入各模块：

```ts
export interface BgTaskSummary {
  id: string;
  command: string;
  status: "running" | "completed" | "failed" | "cancelled" | "timed_out";
  isVerification: boolean;
  startedAtRevision: number | undefined;
  branchEpoch: number;
  goalRunId?: string;
  logPath: string;
  fileError?: string;
  exitCode?: number | null;
}

export interface RuntimeState {
  shuttingDown: boolean;
  hostMode: "tui" | "rpc" | "json" | "print";
  branchEpoch: number;
  currentRunGoalId: string | null;
  plan: { active: boolean };
  verify: {
    editRevision: number;
    runBaseRevision: number;
    verifiedRevision: number;
    dirtyFiles: Set<string>;
    remindedThisUserRequest: boolean;
    pendingToolStartRevision: Map<string, number>;
  };
  goal: {
    active: boolean;
    goalRunId: string | null;
    branchEpoch: number;
    objective: string;
    maxTurns: number;
    usedTurns: number;
    status: "idle" | "active" | "completed" | "stopped" | "exhausted";
    phase: "idle" | "starting" | "running" | "waiting_bg";
    stopReason?: string;
  };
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
| `bash` | **禁止（不注册、不放行）** | **受限放行**（严格前缀白名单，默认拒绝） | 主会话默认未开 `grep`/`find`/`ls`，且切 `/plan` 不改工具列表以保前缀稳定；子进程彻底无 `bash` 堵死解释器/脚本写入 |
| `web_search` | **禁止** | 允许 | 严格遵守 `reviewer.md` 禁止访问网络的要求 |
| `subagent` | **禁止**（防递归） | 允许（仅限只读角色） | 规划期允许委派只读 `explorer` |
| `edit` / `write` / `bg_task` / `goal_complete` | **禁止** | **禁止** | 所有写工具与状态变更工具硬拦截 |
| **任何其他未知工具** | **默认拒绝** | **默认拒绝** | Fail-closed |

1. **`lib/git-read.ts`（~150 行，仅挂载给只读子智能体）**：
   - 工具名：`git_read`，参数 `{ action: "status" | "diff" | "show" | "log" | "blame", ref?: string, path?: string, staged?: boolean, limit?: number, startLine?: number, endLine?: number }`（直接沿用子进程 `cwd`，不开放单独 `cwd` 字段）；
   - 底层使用 `child_process.execFile("git", args, { cwd, maxBuffer: 4 MiB })`（**绝不启用 `shell: true`**），公共前缀固定 `--no-pager --no-optional-locks --no-lazy-fetch --literal-pathspecs -c core.fsmonitor=false`，并在 `diff`/`show` 附加 `--no-ext-diff --no-textconv`、`blame` 附加 `--no-textconv`；
   - 按 `action` 严格校验 `ref`（不以 `-` 开头、无空白/`\0`，`diff(staged:true)` 与 `blame` 仅允许单修订，`show` 拒绝 `:path` blob）、`path` 放 `--` 后且保留字面空白、`blame` 行号成对校验；50 KiB/2000 行展示头截断、4 MiB 执行硬上限报错、拒绝二进制 NUL 输出。
   - **完整覆盖 `reviewer` 需求**：工作区 `git diff`、暂存区 `git diff --cached`、`git status`、`git show`、`git log`、`git blame` 全部受控可用；源码阅读和行号核对由 `read` + `grep` 完成。
2. **`lib/readonly-guard.ts`（~90 行）**：
   - 导出纯函数 `checkReadonlyToolCall(toolName, input, profile: "plan" | "subagent-readonly")`：
     - `subagent-readonly` profile：仅放行 `["read", "grep", "find", "ls", "git_read"]`，其余全部拒绝；
     - `plan` profile：仅放行 `["read", "grep", "find", "ls", "web_search", "subagent", "bash"]`（`subagent` 额外校验目标为只读角色；`bash` 走 `isAllowedReadonlyBash(command)`）；其余全部拒绝；
   - **`isAllowedReadonlyBash(command)`（最小引号分词 + 严格参数形态，默认拒绝，不写完整 Shell 解析器）**：
     - 最小词法切分识别成对单/双引号内的字面参数（支持 `rg "foo|bar" src/`）；直接拒绝不闭合引号、多行脚本、任何命令替换（`$(`、`` ` ``）、双引号内变量展开 `$`，以及引号外出现重定向（`>`、`<`）、管道 `|`、分号 `;`、逻辑/后台连接符 `&`；
     - 首命令与参数形态严格命中白名单：纯读取/统计命令（`ls`、`pwd`、`tree` 禁 `-o`、`cat`、`head`、`tail`、`nl`、`wc`、`file`、`stat`、`du`、`df`、`uname`、`which`、`type`、`realpath`、`dirname`、`basename`、`diff`）；`rg`/`grep`/`egrep`/`fgrep`（禁 `--pre`/`--pre-glob`）；`fd`（禁 `-x`/`--exec`/`-X`/`--exec-batch`）；`find`（禁 `-exec`/`-execdir`/`-ok`/`-okdir`/`-delete`/`-fprint*`/`-fls`）；`git` 仅允许全局参数 `--no-pager` 与 `-C <dir>`，子命令限定 `status|diff|log|show|blame|rev-parse|ls-files|describe` 及 `branch --list [pattern]|--show-current`；以及精确版本查询（`node -v/--version`、`npm/pnpm/bun -v/--version`、`python3/rustc/cargo --version`、`go version`）；
     - 显式省去 `sed`/`sort`/`uniq` 等带写文件参数隐患的多用途命令；**一切解释器（`python`/`node -e`/`sh`/`bash`）、仓库本地脚本（`./...`）、写命令与未列明命令默认全部拒绝**。

### 4.4 常态“改后必验”守卫：`lib/verify-rules.ts` + `modules/verify-gate.ts`

- **解决的问题**：普通按技术方案实现时无需开 `/goal`，防止模型改完代码只查了行号（如 `rg -n`）或根本没验证就直接交卷。
- **验证命令识别规则（`lib/verify-rules.ts`，~75 行，纯函数，无 Shell 语义分析）**：
  - 严格限定为**单条验证命令**或 `cd <dir> && <单条验证命令>`（拒绝 `||`、`;`、`|`、多行及后台 `&`，防止 `npm test || true` 掩盖失败或 `true || npm test` 短路绕过）；剥离前导简单环境变量赋值（如 `NODE_ENV=test`、`CI=1`）后匹配白名单前缀：
    - JS/TS：`node --test`、`(npm|pnpm|yarn|bun) (test|run test|run build|run typecheck|run lint|run check)`、`(npx|pnpm exec|bunx) (tsc|vitest|jest|eslint|biome)`、`tsc`、`vitest`、`jest`、`eslint`、`biome check`；
    - Python/Rust/Go/通用：`pytest`、`python(3) -m pytest`、`python(3) -m unittest`、`mypy`、`ruff check`、`cargo (test|check|build|clippy)`、`go (test|build|vet)`、`make (test|build|check)`；
    - 扩展性设计：内置规则以独立声明式数组维护，并读取 `process.env.PI_VERIFY_CMD_PREFIXES`（逗号分隔前缀列表）追加自定义规则，后续新增语言或构建工具前缀无需修改核心判定逻辑；
  - 纯查阅命令（`rg`、`grep`、`nl`、`cat`、`git status`/`diff`、`ls`）均返回 `false`，绝不计为验证。
  - 无法识别的自定义验证脚本（如 `./scripts/custom-verify.sh`）：不误判为通过，交由 `verify-gate` 最多提醒 1 次；提醒文案明确说明“若已执行自定义验证命令确认，请说明具体命令与结果即可结束”。
- **事件关联、版本号与提醒生命周期（`modules/verify-gate.ts`，~95 行）**：
  1. **`before_agent_start`（仅 `event.messageType === "user"` 时）**：新用户请求开始，推进 `runBaseRevision = editRevision`（保持 `editRevision` 进程内单调递增不归零）、清空 `dirtyFiles`、`remindedThisUserRequest = false`、`pendingToolStartRevision.clear()`。**严禁在低层 `agent_start` 重置**（因 `agent_before_settle` 续跑会再次触发 `agent_start`，见 `agent-session.js:1535-1548`）。
  2. **`tool_call`**：
     - 若为 `bash` 且允许执行，记录 `pendingToolStartRevision.set(event.toolCallId, state.verify.editRevision)`（捕获命令启动瞬间的代码版本号）。
  3. **`tool_result`**（已核实 `types.d.ts:1013-1029` 原生同时携带 `toolName`、`toolCallId`、`input`、`details`、`isError`）：
     - 若 `toolName` 为 `edit` 或 `write` 且 `!event.isError`：提取 `input.path`，若非纯文档（排除 `.md`/`.mdx`/`.txt`/`.rst`），则 `state.verify.editRevision += 1`、`dirtyFiles.add(path)`；
     - 若 `toolName === "bash"`：读取并移除 `startedAtRevision = pendingToolStartRevision.get(event.toolCallId)`；若缺失启动记录则直接跳过不更新；
       - 如果 `event.details?.backgrounded === true`：属于已转后台的命令，**此刻绝不更新 `verifiedRevision`**（交由 `bg-task-manager` 在该任务真正以 `status === "completed"` 结束时检查 `isVerification && startedAtRevision === state.verify.editRevision` 后再更新）；
       - 如果为同步结束且 `!event.isError`：仅当 `isVerificationCommand(input.command)` 为真 **且** `startedAtRevision === state.verify.editRevision` 时，置 `state.verify.verifiedRevision = startedAtRevision`。
  4. **后台验证任务终态联动**（由 `async-bash.ts` 的 `onComplete` 回调更新 `state`）：
     - 仅当 `record.status === "completed" && record.isVerification && record.startedAtRevision === state.verify.editRevision` 时，更新 `state.verify.verifiedRevision = record.startedAtRevision`；
     - 若任务 `failed` / `timed_out` / `cancelled`，或任务运行期间又发生了新代码修改（`state.verify.editRevision > record.startedAtRevision`），旧结果**不更新** `verifiedRevision`。
  5. **`agent_before_settle`**：
     - 放行条件（满足任一即不拦截）：`event.outcome !== "completed"`、`state.plan.active`、`state.goal.active`、`state.verify.editRevision <= state.verify.runBaseRevision`、`state.verify.verifiedRevision >= state.verify.editRevision`、`state.verify.remindedThisUserRequest === true`、或存在正在运行且覆盖最新版本的后台验证任务（`status === "running" && isVerification && startedAtRevision === state.verify.editRevision`）；
     - 否则置 `state.verify.remindedThisUserRequest = true`，注入一条不可见 `custom_message` 提醒运行编译/类型检查/测试（或说明自定义验证结果/无法自动验证的原因），并返回 `continue: true`。

### 4.5 `/plan` 只读模式：`modules/plan-mode.ts`
- 命令：`/plan`（切换开关）、`/plan on`、`/plan off`；状态持久化 `pi.appendEntry("plan-mode", { active })`，由 `extensions/index.ts` 在 `session_start`/`session_tree` 从当前分支恢复。
- `tool_call`：当 `state.plan.active` 为真时调用 `checkReadonlyToolCall(event.toolName, event.input, "plan")`，拒绝时返回 `{ block: true, reason }`。
- `before_agent_start`：当 `state.plan.active && event.messageType === "user"` 时，仅返回队尾 `message`（`display: false`，极短只读规划提醒），**不修改 `systemPrompt`、不调用 `setActiveTools`**。

### 4.6 声明式只读子智能体：`modules/subagent.ts` + `subagent-readonly-entry.ts` + `agents/*.md`
- **工具接口**：`subagent({ agent: string, task: string, cwd?: string })`（先聚焦单次调用）。
- **角色定义与模型继承**：
  - 扫描 `$AGENT_DIR/agents/*.md`（支持 `PI_CODING_AGENT_DIR` 与 `~` 展开及符号链接；YAML frontmatter：`name`、`description`、`tools?`、`model?`、`thinking?`）；
  - **模型与思考挡位继承规则**：`model` 与 `thinking` 独立声明；frontmatter 省略 `model` 或为 `"@default"` 时继承主会话 `ctx.model`（拆为 `--provider <p> --model <id>` 兼容含 `/` 或 `:` 的模型 ID），显式指定时按指定值覆盖；`thinking` 省略或 `"@default"` 时继承 `ctx.thinkingLevel ?? pi.getThinkingLevel()`，显式指定时覆盖；
  - `tools` 清洗：过滤掉所有非只读工具（`bash`/`edit`/`write`/`subagent`/`web_search`），旧名 `glob` 映射为 `find`；未声明 `tools` 默认给 `["read", "grep", "find", "ls", "git_read"]`，**显式声明但清洗为空时直接报角色配置错误**。
- **子进程隔离与受限工具挂载**：
  - 启动 `pi --mode json --no-session --no-mcp --no-approve --offline --no-extensions --extension <abs>/extensions/subagent-readonly-entry.ts --no-skills --no-prompt-templates --no-themes --tools <cleaned> --system-prompt <tmpPromptFile> --append-system-prompt "" [--provider <p> --model <id> | --model <override>] [--thinking <level>]`，**任务正文通过 piped `stdin` 原文传递**（避免 `-- <task>` 中 `@` 开头被 `args.js:61` 误解析为附件及超长 diff 触发 argv 长度限制），同时保留项目 `AGENTS.md`/`CLAUDE.md` 并彻底屏蔽主会话 `APPEND_SYSTEM.md`；
  - `subagent-readonly-entry.ts`（~60 行）做两件事：注册受限 `git_read` 工具 + 在 `tool_call` 调用 `checkReadonlyToolCall(..., "subagent-readonly")`（默认拒绝白名单外一切工具）；
  - 严格按 LF 切分 JSONL 流（`StringDecoder`，禁用 `readline`），按严格终态契约校验（退出码 0、零解析错误、未中止 `agent_settled`、末条 assistant `stopReason === "stop"` 且文本非空、`reviewer` 首行合法 verdict）；监听主 `signal` 与超时升级杀子进程组，从创建临时目录起全程 `try/finally` 清理。
- **开箱角色迁入**：
  - `agents/reviewer.md`：从 `~/.omp/agent/agents/reviewer.md` 迁入，完整保留评审准则与验收契约审计，将 frontmatter 改为 `tools: read, grep, find, ls, git_read`、`model: "@default"`，并将正文中的 `git diff`/`git status`/`rg` 指引对齐到 `git_read` 与 `grep`；
  - `agents/explorer.md`：~25 行轻量只读探索角色，使用相同只读工具集，返回文件路径、行号与调用链摘要。

### 4.7 长耗时 `bash` 异步状态机与宿主模式分流：`lib/bg-task-manager.ts` + `modules/async-bash.ts`

#### 4.7.1 两类宿主的模式分流（依据 `ctx.mode`）
已核实 `ctx.mode` 返回 `"tui" | "rpc" | "json" | "print"`（`docs/extensions.md:1171-1174`），且 `json`/`print` 模式在 `session.prompt()` 返回后会立即销毁 runtime 触发 `session_shutdown`（`dist/modes/print-mode.js:111-153`）：

| 宿主模式 | 判定条件 | 执行策略 | 完成通知 |
| :--- | :--- | :--- | :--- |
| **长驻会话** | `ctx.mode === "tui" \|\| ctx.mode === "rpc"`（且非 `/plan`、非程序化嵌套调用 `toolCallId.includes("/")`） | 默认同步等待 `yieldSeconds`（缺省 **`10s`**，支持 `PI_BG_YIELD_SECONDS` 覆写），超窗或显式 `background: true` 自动转后台状态机（硬超时默认 **`600s`**，支持 `PI_BG_MAX_TIMEOUT_SECONDS` 覆写；自动 yield 时若 `timeout <= yieldSeconds` 则同步等待） | 进程退出/超时且 `!state.shuttingDown` 且归属当前 `branchEpoch` 时调用 `pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })` 唤醒 |
| **一次性调用 / `/plan` / 嵌套调用** | `ctx.mode === "json" \|\| ctx.mode === "print"`，或 `state.plan.active`，或 `toolCallId.includes("/")` | **禁用转后台**（忽略 `background: true`），同步等待至进程退出、取消或硬超时（默认 `600s`）后直接返回终态与完整 `structuredContent` | 不发送异步完成通知 |

#### 4.7.2 完整输出累积与日志文件生命周期（解决“丢开头”问题）
借鉴 `pi 1.8.0` 内置 `OutputAccumulator` 与 `output-files.js`（`0o600`、`flag: "wx"`）机制，在 `bg-task-manager.ts` 中自实现约 60 行的 `FullOutputBuffer`（不依赖内部非导出路径）：
1. **启动起即完整保留**：进程一产生 stdout/stderr 数据，同时送入：
   - **有界内存尾预览**（最多保留尾部 2000 行 / 50KB 供同步返回，并支持截取最后 200 行 / 16KB 供后台通知摘要）；
   - **原始字节暂存 `rawChunks`**（仅当尚未落盘时）。
2. **何时落盘（绝不丢第 1 字节）**：满足以下任一条件立即创建 `/tmp/pi-bg-<taskId>.log`（`mode: 0o600, flag: "wx"`），先将累计的 `rawChunks` **从开头完整刷入文件**并释放 `rawChunks` 内存，随后所有新 chunk 直接流式 append 到该文件：
   - 累计输出超过同步返回阈值（2000 行或 50KB）；
   - 命令触发转后台（超过 `yieldSeconds` 或显式 `background: true`）。
3. **两条路径返回契约**：
   - **同步路径（未转后台）**：
     - 未截断：直接返回完整文本，不产生磁盘文件；
     - 已截断：返回尾部 2000 行 / 50KB + 完整日志路径 `fullOutputPath`（匹配 Pi `BashToolDetails` 契约，模型可通过 `read`/`grep` 读取开头标记）。
   - **后台路径（长驻会话）**：
     - 转后台时立即返回 `{ taskId, status: "running", logPath, tailPreview }`（`details.backgrounded = true`）；
     - 结束唤醒通知携带 `taskId`、`status`、`exitCode`、`durationMs`、尾部预览与同一个 `logPath`；同时提供 `bg_task({ action: "list" | "tail" | "kill", taskId?, lines? })` 和 `/tasks`。
4. **何时删除日志文件**：
   - 只要产生了 `fullOutputPath` / `logPath`，在**当前会话存活期间一直保留可读**，供模型随时核查开头报错；
   - 在 `session_shutdown` 时由 `bg-task-manager` 按本会话登记表统一 `rm(..., { force: true })` 清理，无长期残留。

#### 4.7.3 任务状态机与回收权责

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
| 正常完成（同步 / 后台） | 子进程自然退出，释放定时器与文件流 | 同步不发；后台在 `tui`/`rpc` 且 `!state.shuttingDown` 时发送 |
| 硬超时（默认 `600s`，可由 `timeout` 覆盖） | `bg-task-manager` 定时器 `killProcessTree(-pid)`（`SIGTERM` → 2s `SIGKILL`） | 同步直接返回超时错误；后台在 `tui`/`rpc` 且 `!state.shuttingDown` 时发送 `timed_out` 通知 |
| 主动取消（同步 `signal` abort 或 `bg_task(kill)`） | 工具取消回调 / `bg_task(kill)` 调用 `killProcessTree(-pid)`（幂等） | **不发唤醒通知**（操作已同步返回结果） |
| 会话关闭（`session_shutdown`） | 先置 `state.shuttingDown = true`，再统一 `killProcessTree` 回收全部 `running` 进程组并删日志 | **禁止发任何通知** |

### 4.8 `/goal` 探索态终态验收闭环：`modules/goal-mode.ts`

- **定位**：仅用于目标明确、但中间步骤需多轮探索迭代的任务（常规方案实现由 `APPEND_SYSTEM.md` + `verify-gate` 负责）；所有驱动 `/goal` 的入口统一限定长驻模式（`tui`/`rpc`），并与 `/plan` 双向互斥（`/plan` 中禁开 `/goal`，活跃 `/goal` 中禁开 `/plan on`）。
- **命令与工具**：
  - `/goal <目标与验收标准> [--max-turns <N>]`（默认 `N = 12`，校验 `N >= 1`）、`/goal status`、`/goal stop`；
  - `goal_complete({ summary, evidence })`：提交完成摘要与验证依据后将状态置为 `completed` 并持久化。
- **“轮（cycle）”的统一定义与唯一扣减点（严格 1:1 对应）**：
  - **定义**：1 轮 = 1 次目标驱动的 Agent 运行周期（到下一次 `agent_before_settle` 为止），**首轮启动、普通续跑（`agent_before_settle`）、等待态后台完成唤醒**三者共用同一个 `usedTurns` 计数器与同一个 `maxTurns` 上限；
  - **唯一扣减时机**：
    1. 首轮在匹配 `goal-start` 与 `goalRunId` 的 `before_agent_start` 扣减为 `usedTurns = 1` 并切 `phase = "running"`；
    2. **流式执行期（`phase === "running"`）**完成的后台任务仅以 `triggerTurn: false` 记录结果，**不扣预算、不排队无法撤回的 `followUp`**，交由本周期 `agent_before_settle` 统一裁决（先判 `usedTurns >= maxTurns` 耗尽 → 再判运行中后台任务转 `phase = "waiting_bg"` 休眠不空转 → 最后有余量时扣 1 轮并 `continue: true`）；
    3. **仅当目标处于稳态等待（`phase === "waiting_bg"`）**且收到匹配后台任务完成（或在 `agent_before_settle → agent_settled` 交接缝隙内最后一个任务恰好结束经 `agent_settled` 补检），才扣 1 轮、同步翻 `phase = "running"` 并唤醒新一轮。

#### 完整时序图（首轮启动 → 后台等待 → 唤醒 → 达成或耗尽预算）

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
    P->>B: 模型启动长耗时验证命令 (绑定 currentRunGoalId)
    B-->>P: 超 10s 转后台，返回 taskId (running)
    P->>C: agent_before_settle (未调用 goal_complete)
    alt usedTurns >= maxTurns
        C->>C: 置 status="exhausted", active=false, phase="idle", appendEntry
        C-->>U: 提交 goal-exhausted 摘要 (不再等待唤醒)
    else 有本目标 running 后台任务 且 usedTurns < maxTurns
        C->>C: 置 phase="waiting_bg"
        C-->>P: 返回 continue:false (休眠等待，不空转；settled 补检交接缝隙)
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
  - `/goal stop`、`goal_complete`、预算耗尽、主动 Abort（`agent_settled(aborted=true)`，Pi 会跳过 `agent_before_settle`）、模型错误（`agent_before_settle(outcome="error")`）或空闲等待态用户手动插话接管时，均立即将 `state.goal.active = false`、`phase = "idle"` 并持久化对应终态（`stopped` / `completed` / `exhausted`）；
  - 后台任务启动时绑定当前 run 的 `currentRunGoalId`；目标结束后才到达的迟到后台完成通知必然命中 `!state.goal.active` 或 `goalRunId` 不匹配，**仅发送 `triggerTurn: false` 的状态消息（不唤醒、绝不重启旧目标）**；
  - 预算耗尽退出时通过 `agent_before_settle` 提交可见的 `goal-exhausted` 摘要（如实列出已用轮次、原始目标、本进程观测到的已改文件、关联后台任务 ID，以及“尚未取得完成证据”的说明）。

### 4.9 按需联网搜索：`modules/web-search.ts`（含阶段 4 待验证外部依赖）
- **定位**：轻量单工具 `web_search({ query: string, count?: number, needContent?: boolean })`（`query` 1–128 字符，`count` 默认 5、上限 10，`needContent` 默认 `false`）。
- **外部依赖状态标注（待阶段 4 实测验证，仅前置约束搜索模块，不阻塞 `/goal`）**：
  - 已确认采用**独立官方 `DEEPSEEK_API_KEY` 直连** DeepSeek 独立搜索接口 `POST https://api.deepseek.com/v1/tools/search`（`DEEPSEEK_SEARCH_BASE_URL` 作为可选完整端点 URL 覆盖），预期响应 `results[].{ title, url, summary, snippet, content }`；
  - **但该端点尚未在本机使用真实 Key 实测过**，因此明确定位为**阶段 4 搜索模块编码前的待验证外部契约**；编码前先用一次真实 HTTP 探测核实端点可达性与实际响应字段，若不可用再切换为备选搜索源（不提前堆砌多套 provider 适配）。
- **输出控噪与超时**：使用 `AbortSignal.any([signal, AbortSignal.timeout(15_000)])` 覆盖请求与响应体读取，按先删 `<script>`/`<style>` 再去标签与 UTF-8 16 KiB 上限控噪，优先输出精炼 `title` / `url` / `summary`（回退 `snippet`）；缺 Key 直接报错，HTTP 非 2xx 默认仅报状态码并对 Key 脱敏，杜绝错误正文回显凭据或大段 HTML。

---

## 5. 更改规模预估

| 模块 / 文件 | 预估代码量 | 依赖 |
| :--- | :---: | :--- |
| `prompts/APPEND_SYSTEM.md`、`agents/explorer.md`、`extensions/package.json`、`scripts/link.sh` | ~110 行（Markdown/JSON/Shell） | 零依赖 |
| `agents/reviewer.md` | 迁入现有 364 行，修改 ~25 行（frontmatter 与工具指引） | 零依赖 |
| `extensions/index.ts` + `extensions/lib/runtime-state.ts` | ~110 行 TS | Pi ExtensionAPI |
| `extensions/lib/readonly-guard.ts` + `lib/git-read.ts` + `lib/verify-rules.ts` | ~235 行 TS | Node 内置 |
| `extensions/modules/plan-mode.ts` + `modules/verify-gate.ts` | ~180 行 TS | Pi ExtensionAPI |
| `extensions/subagent-readonly-entry.ts` + `extensions/modules/subagent.ts` | ~220 行 TS | Node `child_process` + Pi API |
| `extensions/lib/bg-task-manager.ts` + `extensions/modules/async-bash.ts` | ~340 行 TS | Node `child_process`/`fs` + Pi API |
| `extensions/modules/goal-mode.ts` + `extensions/modules/web-search.ts` | ~240 行 TS | Node `fetch` + Pi API |
| `evals/pi-runner.ts` + `evals/cases.ts`（绝对路径解析、基线/扩展对照与专属用例） | ~120 行 TS | 已有评测基础设施 |
| `tests/*.test.ts`（纯模块单测 + `pi --mode rpc` / `json` 真实加载集成测试） | ~450 行 TS | Node `node:test` |
| **合计（不含迁入的 `reviewer.md`）** | **核心 TS ~1,325 行 + 测试与评测改动 ~570 行** | **零第三方 npm 运行时依赖** |

---

## 6. 评测基线、扩展组对照与缓存验收规范

核实当前 `evals/pi-runner.ts:138-161` 固定传递 `--no-extensions` 且子进程 `cwd` 位于 `/tmp/pi-eval-*`，因此：
1. **阶段 1 同步补齐 `evals/pi-runner.ts` 与 `evals/run.ts`**：在启动 `pi` 前对每个 `--extension` 与 `--append-system-prompt` 参数执行 `path.resolve()` 转为绝对路径（后者并校验文件可读，避免 Pi 将不存在路径按字面文本处理）；新增采集 `entry_appended` 事件以精确观测 `verify-gate-reminder`；增加可选 `--no-context-files`（仅禁用 `AGENTS.md`/`CLAUDE.md`，不影响全局 `APPEND_SYSTEM.md`）；扩展专属用例归入独立 `EXTENSION_CASES`，默认无 `--case` 仍只跑公共基线用例。
2. **可直接执行的基线组 vs 扩展组对比命令**（控制同一模型、同一静态提示词条件）：
   ```bash
   # 基线组：裸 Pi（不加载扩展入口）
   node evals/run.ts --model qoder/qoder-team/dfmodel

   # 扩展组：显式加载单一扩展入口（绝对路径）
   node evals/run.ts --model qoder/qoder-team/dfmodel --extension "$(pwd)/extensions/index.ts"
   ```
   - **变量控制说明**：若 `~/.pi/agent/APPEND_SYSTEM.md` 已通过软链挂载，则两组共享相同静态提示词，此时对比的是**纯 TS 扩展层影响**；若需单独隔离评估 `APPEND_SYSTEM.md` 效果，须在无软链下通过 `--append-system-prompt` 显式对照。
3. **防“未加载扩展也全绿”的专属断言**：扩展组必须运行并断言至少一条**仅加载 `extensions/index.ts` 才会出现的行为**（例如阶段 1 的 `verify-gate` 拦截未验证交卷或 `/plan` 拦截写入），否则判定扩展组评测无效。
4. **缓存验收严格分层（不承诺固定命中率或“零失效”）**：
   - **确定性前缀稳定性检查（自动化必过）**：通过测试验证加载 `extensions/index.ts` 后，静态 System Prompt 与声明工具列表在重复启动及开关 `/plan`、`/goal` 前后保持字节级一致；
   - **服务端实际缓存命中率（观察性 A/B 指标）**：在同模型、同静态提示词下对比基线组与扩展组的 `cacheRead` 与 `cacheRead / (input + cacheRead)`；当基线组 `cacheRead > 0` 而扩展组退化归零时判定为回归；当提供方本身返回 `cacheRead === 0` 时标记为“提供方未上报缓存命中”，**不将其当作缓存无退化的通过证明**。

---

## 7. 分阶段实现规划

每个阶段独立实现、独立验收、独立提交（Conventional Commits）。跨阶段联动验收严格放在依赖模块均已就绪的阶段。

### 阶段 1：单入口底座 + 工程纪律 + 常态 `verify-gate` + `/plan` + 评测路径修复
- **具体改动点**：
  - 新增 `prompts/APPEND_SYSTEM.md`、`extensions/package.json`、`extensions/index.ts`、`scripts/link.sh`；
  - 新增 `extensions/lib/runtime-state.ts`、`extensions/lib/readonly-guard.ts`、`extensions/lib/verify-rules.ts`；
  - 新增 `extensions/modules/plan-mode.ts`、`extensions/modules/verify-gate.ts`；
  - 更新 `evals/pi-runner.ts`（`--extension` 绝对路径解析与提示词控制选项）及新增扩展专属回归用例；
  - 新增 `tests/readonly-guard.test.ts`、`tests/verify-rules.test.ts`、`tests/verify-gate.test.ts`、`tests/helpers/mock-openai-server.ts`、`tests/phase1-pi-e2e.test.ts`（扩展代码中对 `@earendil-works/pi-coding-agent` 仅用 `import type`，保证仓库内直接 `node --test tests/<file>.test.ts` 零运行时解析错误）。
- **实现步骤**：
  1. 实现 `runtime-state.ts` 工厂、`readonly-guard.ts`（`plan` 白名单与 `subagent-readonly` 白名单）和 `verify-rules.ts`，写完即跑纯单测；
  2. 实现 `plan-mode.ts`、`verify-gate.ts` 及单入口 `extensions/index.ts`（含 `session_start`/`session_tree` 状态恢复与重置）；
  3. 编写 `prompts/APPEND_SYSTEM.md` 与 `scripts/link.sh`，修复 `evals/pi-runner.ts` 的扩展绝对路径解析并补充阶段 1 专属验证用例。
- **实现需求**：单入口显式共享状态；静态工程纪律生效；普通实现改代码后未跑认可验证自动追问 1 次且不死循环；`/plan` 应用层只读拦截且保持前缀稳定。
- **验收条件（本阶段可独立运行）**：
  1. `node --test tests/readonly-guard.test.ts tests/verify-rules.test.ts tests/verify-gate.test.ts` 全部通过，覆盖：
     - `plan` profile 拦截 `edit`/`write`/未知工具/重定向/解释器执行/仓库脚本，放行白名单只读命令；
     - `verify-rules` 正确识别常见测试/编译/类型检查，拒绝将 `rg -n`/`nl`/`git diff` 判为验证；
     - 同一用户请求内改代码后只查行号触发提醒、认可测试通过后放行、测试后再次修改使旧验证失效、自动续跑触发 `agent_start` 不重复提醒（最多 1 次）；
  2. 真实 `pi` 加载单入口测试（`pi --mode rpc` 或 `evals`）：
     - 确认扩展生效专属断言通过（`/plan` 拦截写操作、`verify-gate` 在“只改不测”场景自动追问 1 次后收敛）；
     - 确认开关 `/plan` 前后静态 System Prompt 与声明工具列表字节一致；
  3. 执行第 6 节基线组与扩展组 `evals/run.ts` 对比，功能用例全绿，若提供方返回 `cacheRead > 0` 则扩展组无明显退化。

### 阶段 2：声明式只读 `subagent` + 受限 `git_read`（打通 Review 工作流）
- **具体改动点**：
  - 新增 `extensions/lib/git-read.ts`、`extensions/subagent-readonly-entry.ts`、`extensions/modules/subagent.ts`；
  - 更新 `extensions/index.ts` 注册 `registerSubagent(pi, state)`；
  - 迁入并适配 `agents/reviewer.md`，新增 `agents/explorer.md`，更新 `scripts/link.sh` 软链 `agents/*.md`；
  - 新增 `tests/git-read.test.ts`、`tests/subagent.test.ts`。
- **实现步骤**：
  1. 实现无 shell 的 `git-read.ts`（`execFile("git", ...)`，防 `-` 参数注入）与单测；
  2. 实现 `subagent-readonly-entry.ts`（注册 `git_read` + `subagent-readonly` 白名单硬拦截）和 `modules/subagent.ts`（agent frontmatter 解析、模型/思考继承与覆盖、LF JSONL 解析、Abort 杀进程树）；
  3. 迁入 `agents/reviewer.md`（切到 `read, grep, find, ls, git_read`）与 `agents/explorer.md`。
- **实现需求**：声明式只读子智能体，未指定模型时继承主会话、指定时覆盖；子进程无 `bash`、无 `web_search`、无写工具；完整打通 `implementation-review-loop` 与 `implement-plan-iterations`。
- **验收条件**：
  1. `node --test tests/git-read.test.ts tests/subagent.test.ts` 通过，覆盖 `git_read` 正常与参数注入拒绝、frontmatter 继承/覆盖优先级、未知角色报错、Abort 清理；
  2. 真实 `pi` 端到端验收（正常路径 + 拒绝路径）：
     - 正常路径：在临时 git 仓库制造工作区与暂存区含 bug 改动，调用 `subagent(agent="reviewer")` 成功读取 diff 与源码并给出带准确行号的 `NEEDS_FIX` 发现；
     - 拒绝路径：验证 `reviewer` 子进程内调用 `edit`、`write`、`bash`、`web_search`、`subagent` 或未授权工具均被明确拒绝；
  3. 在真实 `pi` 会话中执行 `/skill:implementation-review-loop`，完整跑通“实现 → 验证 → reviewer 评审 → 修复”闭环。

### 阶段 3：长耗时 `bash` 异步状态机 + 完整日志 + 宿主模式分流 + 与 `verify-gate` 联动
- **具体改动点**：
  - 新增 `extensions/lib/bg-task-manager.ts`、`extensions/modules/async-bash.ts`；
  - 更新 `extensions/index.ts` 注册 `registerAsyncBash(pi, state)` 与 `session_shutdown` 统一清理；
  - 更新 `extensions/modules/verify-gate.ts` 接入后台验证状态终态回写与 `startedAtRevision` 校验；
  - 新增 `tests/bg-task-manager.test.ts`、`tests/async-bash-e2e.test.ts`（含 `pi --mode rpc` 与 `pi --mode json` 两条真实宿主验收）。
- **实现步骤**：
  1. 实现 `bg-task-manager.ts`（`FullOutputBuffer` 完整落盘、`10s` yield 窗口、`600s` 硬超时、环境变量覆写、`killProcessTree` 幂等清理、会话级日志回收）；
  2. 实现 `modules/async-bash.ts`（按 `ctx.mode` 分流长驻 vs 一次性模式、继承内置渲染、注册 `bg_task` 与 `/tasks`、完成后唤醒）；
  3. 联动 `verify-gate.ts`（区分后台验证运行中/成功/失败/超时/取消，校验 `startedAtRevision === editRevision`）。
- **实现需求**：长驻会话自动转后台并完成唤醒；一次性 JSON/print 调用同步等待至终态；同步截断与后台两条路径均完整保留开头日志；后台验证与 `verify-gate` 通过单入口共享同一 `state` 正确联动。
- **验收条件**：
  1. `node --test tests/bg-task-manager.test.ts` 通过，覆盖同步直返、同步截断落盘、超窗转后台、显式后台、硬超时、`kill` 幂等与 `shutdown` 无残留子进程；
  2. **完整输出双路径验收**：用同一类脚本（先打印唯一开头标记 `HEAD_MARKER_...`，再输出超过 50KB / 2000 行噪音日志），分别在 yield 窗口内结束与转后台后结束，两条路径均能从返回的 `fullOutputPath`/`logPath` 取回开头标记并读到正确退出码；
  3. **宿主双模式真实 `pi` 验收**：
     - 长驻会话（`pi --mode rpc --extension <abs>/extensions/index.ts`）：先收到 `taskId`，稍后收到完成通知唤醒下一轮，关闭 stdin 退出后无残留子进程；
     - 一次性调用（`pi --mode json --extension <abs>/extensions/index.ts`）：不因提前 settle 被杀，拿到最终输出并正常退出，无残留子进程；
  4. **真实单入口跨模块联动验收（`async-bash` × `verify-gate`）**：
     - 后台测试失败不会被记为验证通过；
     - 后台测试运行期间再次修改代码，旧测试随后成功仍会触发验证提醒（旧结果失效）；
     - 无关后台任务成功不能代替验证。

### 阶段 4：`/goal` 探索态统一预算闭环 + DeepSeek `web_search`
- **具体改动点**：
  - 新增 `extensions/modules/goal-mode.ts`、`extensions/modules/web-search.ts`；
  - 更新 `extensions/index.ts` 注册 `registerGoalMode(pi, state)` 与 `registerWebSearch(pi, state)`；
  - 更新 `modules/async-bash.ts` 完成回调支持检查 `goalRunId` 与 `goal` 预算；
  - 新增 `tests/goal-mode.test.ts`、`tests/web-search.test.ts`、`tests/goal-e2e.test.ts`（真实 `pi --mode rpc` 加载单入口）。
- **实现步骤**：
  1. **编码前外部依赖核实**：使用官方 `DEEPSEEK_API_KEY` 对 `POST https://api.deepseek.com/v1/tools/search` 执行一次最小真实请求，确认端点可用性与响应字段；
  2. 实现 `goal-mode.ts`（`/goal` 显式启动首轮、`goal_complete`、唯一统一预算扣减、后台等待不空转、迟到通知不重启已结束目标、预算耗尽摘要）；
  3. 实现 `web-search.ts`（15s 超时、结果控长、缺 Key 明确报错）。
- **实现需求**：`/goal` 空闲即启动、所有触发源共用同一预算、等待后台不空转、已结束目标防迟到通知重启，与 `verify-gate`/`async-bash` 共享同一状态；`web_search` 稳定可用。
- **验收条件**：
  1. `node --test tests/goal-mode.test.ts tests/web-search.test.ts` 通过；
  2. **真实 `pi --mode rpc` 加载 `extensions/index.ts` 端到端验收（替代单测直连）**：
     - 空闲会话只输入一次 `/goal <目标>` 即自动开始工作；
     - 开启 `/goal` 后验证 `verify-gate` 确实让位、不产生重复追问；
     - 设置 `maxTurns=2` 且每轮启动后台任务，验证 `goal-mode` 与 `async-bash` 看到同一份任务状态、等待期间不空转、仍在 2 轮耗尽后准确停住并输出已有进展与未完成验收项；
     - 在 `/goal stop` 或预算耗尽后到达的迟到后台完成通知只记录任务状态、不会重启旧目标；
  3. `web_search` 真实查询返回精炼结果且无大段 HTML 污染，缺 Key 时明确报错。

---

## 8. 已确认的配置决策与待实测外部依赖

### 8.1 已定稿决策
1. **DeepSeek Search API 接入方式**：采用独立官方 `DEEPSEEK_API_KEY` 直连 `https://api.deepseek.com/v1/tools/search`（保留 `DEEPSEEK_SEARCH_BASE_URL` 可选环境变量覆盖）。
2. **`async-bash` 默认阈值**：长驻会话同步 yield 窗口定为 **`10s`**，后台硬超时定为 **`600s`**；同时支持单次参数（`yieldSeconds`、`timeout`）与环境变量（`PI_BG_YIELD_SECONDS`、`PI_BG_MAX_TIMEOUT_SECONDS`）覆盖。
3. **验证命令前缀表**：默认内置表先保持现状（覆盖主流 JS/TS/Python/Rust/Go/Make），以独立声明式数组 + `PI_VERIFY_CMD_PREFIXES` 环境变量保留扩展性，方便后续随时追加。

### 8.2 待实测的外部依赖
- **DeepSeek 独立搜索端点契约**：`POST https://api.deepseek.com/v1/tools/search` 的实际响应格式与鉴权行为尚未在本机实测，须在阶段 4 编码前完成一次真实 HTTP 探测确认。
