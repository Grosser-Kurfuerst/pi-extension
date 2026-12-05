# `pi-extension` 整体技术方案与分阶段实现规划

## 1. 背景、目标与非目标边界

### 1.1 目标场景
本仓库面向官方 `pi`（当前验证版本 `1.8.0`），配合 **DeepSeek Flash / MiniMax** 等主力模型，支撑以下核心研发工作流：
1. **常态按方案实现**：由人工编写详细技术方案 → Agent 按方案实现代码 → 改完自动执行编译/测试验证 → 按约定结构并核对行号讲解代码；
2. **迭代实现与只读评审**：直接打通已有的 `~/.agents/skills/implementation-review-loop` 与 `implement-plan-iterations` 技能，由独立只读 `reviewer` 子智能体客观评审改动；
3. **只读调研与方案讨论**：通过 `/plan` 硬拦截写操作，安全分析陌生仓库；
4. **长耗时命令异步化**：编译、集成测试等耗时命令自动转入后台状态机，完成后主动唤醒 Agent；
5. **探索型长程任务与按需联网**：对路径开放的任务提供 `/goal` 终态验收闭环，并提供按需 `web_search` 查文档/报错。

### 1.2 明确的非目标（刻意不做，避免堆成第二个 OMP）
经本地 `pi 1.8.0` 源码核验与 `evals/` 实测，以下能力 **不纳入本方案**：
- **不 fork、不修改 `pi` 内核源码**：全部通过官方 `ExtensionAPI` 与 `~/.pi/agent/` 软链挂载，随时可一键升级官方 `pi`。
- **不重写 `edit` / 输出截断 / `compaction`**：
  - `pi 1.8.0` 内置 `edit` 已支持单次批量 `edits[]` 与参数容错（实测 `editErr = 0`）；
  - 内置 `truncate.ts` 已自带 2000 行 / 50KB 截断与落盘；
  - 内置 `compaction.ts` 已自带结构化 Handoff 模板与累计文件读写追踪（覆写 hook 反而会丢失原生累计文件列表）。
- **不引入 `node-pty` 交互式伪终端**：编译与测试 95% 为非交互命令，采用纯 Node 进程组状态机即可，避免原生 C++ 绑定与复杂 PTY 竞态。
- **不做多代理并发编排 DSL**：`subagent` 聚焦单次只读调用（`reviewer` / `explorer`），不引入 8 并发调度与 chain 语法。

### 1.3 核心架构原则
1. **Position-0 确定性前缀原则**：通过 `extensions/package.json` 的 `pi.extensions` 显式锁定扩展加载顺序；所有动态状态（`/plan`、`/goal`、预算提醒）**仅作为消息追加在当前 turn 队尾**，绝不动态重写 System Prompt 或临时增删工具定义，守住 DeepSeek 的 60%–73%+ Prompt Cache 命中率。
2. **逻辑与胶水分离**：只读判定（`readonly-guard`）和异步命令状态机（`bg-task-manager`）写成纯 Node/TS 模块，不耦合 `pi` UI，支持直接写确定性单元测试。
3. **及时暴露失败，拒绝复杂兜底**：每个循环/任务均有硬上限（`verify-gate` 最多追问 1 次、`/goal` 默认最大 12 轮、后台任务硬超时、网络请求超时），异常明确上报。

---

## 2. 整体架构与仓库布局

### 2.1 模块关系图

```mermaid
flowchart TD
    User["用户 / Pi 1.8.0 运行时"] --> StaticPrompt["prompts/APPEND_SYSTEM.md<br/>(静态工程执行纪律 + 代码讲解模板)"]
    User --> Skills["~/.agents/skills/<br/>(Pi 原生自动发现 review/plan-iterations)"]
    User --> Manifest["extensions/package.json<br/>(pi.extensions 确定性加载顺序)"]

    Manifest --> PlanExt["plan-mode.ts<br/>(/plan 只读硬拦截 + 尾注)"]
    Manifest --> VerifyExt["verify-gate.ts<br/>(常态改后必验守卫)"]
    Manifest --> SubagentExt["subagent.ts<br/>(声明式只读子智能体)"]
    Manifest --> AsyncBashExt["async-bash.ts<br/>(长命令异步状态机 + 自动唤醒)"]
    Manifest --> GoalExt["goal-mode.ts<br/>(/goal 开放探索验收闭环)"]
    Manifest --> SearchExt["web-search.ts<br/>(DeepSeek Search API)"]

    PlanExt --> ReadonlyLib["lib/readonly-guard.ts<br/>(共享只读策略判定)"]
    SubagentExt --> ReadonlyLib
    SubagentExt --> AgentDefs["agents/*.md<br/>(reviewer.md / explorer.md)"]

    AsyncBashExt --> BgLib["lib/bg-task-manager.ts<br/>(纯 Node 进程组状态机)"]
    PlanExt --> StateLib["lib/runtime-state.ts<br/>(轻量进程内模式协调)"]
    VerifyExt --> StateLib
    GoalExt --> StateLib
    AsyncBashExt --> StateLib
```

### 2.2 仓库目录结构与挂载映射

```text
pi-extension/
├── docs/
│   ├── README.md                      # 项目文档索引
│   └── design.md                      # 本文档：整体技术方案与分阶段实现规划
├── prompts/
│   └── APPEND_SYSTEM.md               # ~15-20 行静态高密度工程纪律与代码讲解模板
├── agents/
│   ├── reviewer.md                    # 迁自 ~/.omp/agent/agents/reviewer.md（适配 pi）
│   └── explorer.md                    # ~25 行轻量只读仓库探索角色定义
├── extensions/
│   ├── package.json                   # 声明 type: module 与 pi.extensions 确定性加载顺序
│   ├── lib/
│   │   ├── runtime-state.ts           # 跨扩展轻量状态协调（plan / goal / 活跃后台任务）
│   │   ├── readonly-guard.ts          # 共享只读工具与 bash 命令拦截策略
│   │   ├── readonly-subagent-hook.ts  # 挂载给只读子进程的薄拦截入口（复用 readonly-guard）
│   │   └── bg-task-manager.ts         # 异步 bash 状态机、日志落盘与进程树清理
│   ├── verify-gate.ts                 # 常态“改后必验”守卫
│   ├── plan-mode.ts                   # /plan 只读模式
│   ├── subagent.ts                    # 声明式只读子智能体工具
│   ├── async-bash.ts                  # 覆写 bash 支持自动转后台与完成唤醒 + bg_task
│   ├── goal-mode.ts                   # /goal 探索态终态闭环
│   └── web-search.ts                  # DeepSeek 独立搜索 API 工具
├── tests/                             # 基于 node:test 的单元测试（纯 Node v24 零依赖）
├── evals/                             # 已有端到端回归评测套件
└── scripts/
    └── link.sh                        # 幂等软链安装与卸载脚本（--unlink）
```

**向 `~/.pi/agent/` 的软链映射**（由 `scripts/link.sh` 统一管理）：
- `~/.pi/agent/APPEND_SYSTEM.md` → `<repo>/prompts/APPEND_SYSTEM.md`
- `~/.pi/agent/extensions/pi-kit` → `<repo>/extensions`（`pi` 按 [extensions.md:133](file:///home/kurfuerst/.nvm/versions/node/v24.22.2/lib/node_modules/@earendil-works/pi-coding-agent/docs/extensions.md#L133) 读取 `package.json` 的 `pi.extensions` 列表，`lib/` 不会被误加载）
- `~/.pi/agent/agents/reviewer.md`、`explorer.md` → `<repo>/agents/*.md`
- *说明*：`~/.agents/skills/` 已由 `pi 1.8.0` 原生自动发现（[skills.md:61](file:///home/kurfuerst/.nvm/versions/node/v24.22.2/lib/node_modules/@earendil-works/pi-coding-agent/docs/skills.md#L61)），无需额外软链。

### 2.3 确定性加载顺序（`extensions/package.json`）

```json
{
  "name": "pi-kit",
  "private": true,
  "type": "module",
  "pi": {
    "extensions": [
      "./plan-mode.ts",
      "./async-bash.ts",
      "./subagent.ts",
      "./verify-gate.ts",
      "./goal-mode.ts",
      "./web-search.ts"
    ]
  }
}
```

顺序设计原因：`plan-mode` 优先在 `tool_call` 拦截写操作（在 `async-bash` 执行前生效）；`verify-gate` 与 `goal-mode` 共享 `runtime-state` 协调 `agent_before_settle`，避免重复续跑。

---

## 3. 各模块详细设计

### 3.1 静态工程执行纪律：`prompts/APPEND_SYSTEM.md`
- **定位**：补齐裸 `pi` 系统提示词过素的问题（位于静态系统提示词区，零 Prompt Cache 损耗）。
- **内容边界（控制在 ~15–20 行高密度条目，绝不膨胀）**：
  1. **改前调研**：修改代码前必须先读清目标文件与上下游调用/类型定义，不凭记忆猜接口；
  2. **改后必验**：修改代码后必须执行与改动相关的编译、类型检查或单测，用真实命令输出验证后再汇报；
  3. **修根因**：验证失败时定位并修复根因，禁止删测试、弱化断言或加无效兜底绕过错误；
  4. **代码讲解与行号核对**：完成实现或解释代码时，按「改动概览 → 核心流程/关键修改 → 验证命令与结果」组织；因 `read` 工具不返回行号，引用具体行号前先用 `rg -n` / `nl` 核对准确行号。

### 3.2 共享基础设施：`lib/runtime-state.ts` & `lib/readonly-guard.ts`

1. **`lib/runtime-state.ts`（~35 行）**：
   - 维护单个 `pi` 进程内的轻量协调状态：`planActive: boolean`、`goalActive: boolean`、`runningBgTasks: number`、`lastBgTaskStartedAt: number`。
   - 用途：
     - `goalActive === true` 时，`verify-gate` 自动让位，交由 `goal-mode` 统一验收；
     - `planActive === true` 时，`verify-gate` 不触发；
     - `runningBgTasks > 0` 时，`verify-gate` 识别到后台验证任务正在跑，不误判为“未运行验证”。

2. **`lib/readonly-guard.ts`（~80 行）**：
   - 采用策略模式，导出纯函数 `checkReadonlyToolCall(toolName, input, profile: "plan" | "reviewer") => { allowed: true } | { allowed: false; reason: string }`。
   - **规则设计（简洁明确，拒绝复杂 Shell AST 解析器）**：
     - 始终拦截写工具：`edit`、`write`；
     - 放行内置只读工具：`read`、`grep`、`find`、`ls`、`web_search`、`subagent`（仅当目标为只读角色）；
     - 对 `bash` 命令：
       - 先拦截显式写语法与高危模式：输出重定向（`>`、`>>`、`tee`）、原地编辑（`sed -i`、`perl -i`）、文件变更（`rm`/`mv`/`cp`/`mkdir`/`touch`/`chmod`/`chown`/`ln`）、git 写子命令（`add`/`commit`/`checkout`/`switch`/`restore`/`reset`/`stash`/`merge`/`rebase`/`push`/`clean`）、包管理写命令（`npm install`/`pnpm add`/`bun add`/`pip install`）、`sudo`/`kill`；
       - `reviewer` profile 额外按 [reviewer.md:19-20](file:///home/kurfuerst/.omp/agent/agents/reviewer.md#L19-L20) 禁止运行构建/测试、网络访问、以及不带 `PYTHONDONTWRITEBYTECODE=1` 的 `python` 命令；
       - 任何含命令替换写意图或不明确写操作的命令直接拒绝并返回清晰原因，由模型改用纯只读命令。

### 3.3 常态“改后必验”守卫：`extensions/verify-gate.ts`
- **解决的问题**：普通按技术方案实现代码时，无需开启 `/goal`，也能兜底防止模型“改完文件不跑验证就提前宣布完成”。
- **状态流转**：
  - `agent_start`：重置 `dirtyFiles = new Set<string>()`、`verifiedAfterLastEdit = false`、`remindedThisRun = false`；
  - `tool_execution_end`：
    - 当 `toolName` 为 `edit` 或 `write` 且 `!isError`：若修改路径属于代码/脚本文件（排除纯 `.md`/`.txt` 文档，避免写文档也被迫跑单测），记录进 `dirtyFiles` 并设 `verifiedAfterLastEdit = false`；
    - 当 `toolName` 为 `bash` 且 `!isError`（或已启动后台验证任务）：设 `verifiedAfterLastEdit = true`；
  - `agent_before_settle`：
    - 若 `dirtyFiles.size > 0 && !verifiedAfterLastEdit && !remindedThisRun && !runtimeState.goalActive && !runtimeState.planActive && runtimeState.runningBgTasks === 0`：
      - 设 `remindedThisRun = true`；
      - 返回 `{ entries: [...event.entries, { type: "custom_message", customType: "verify-gate", content: "你在最后一次修改代码后尚未运行任何编译、类型检查或测试命令。请执行对应验证并用真实结果核对后再回复；若当前环境无法自动验证，请说明原因后结束。", display: false }], continue: true }`。
- **边界保障**：每次用户请求最多自动追问 **1 次**，绝不死循环；模型自觉验证过时零介入。

### 3.4 `/plan` 只读模式：`extensions/plan-mode.ts`
- **命令与状态**：
  - `/plan`（无参切换开关，支持 `/plan on`、`/plan off`）；
  - 状态通过 `pi.appendEntry("plan-mode", { active })` 持久化，会话 `session_start` / `session_tree` 时恢复，并在 `ctx.ui.setStatus("plan", "PLAN (read-only)")` 显示标识；同步更新 `runtimeState.planActive`。
- **硬拦截 + 缓存友好注入**：
  - `tool_call`：当 `planActive` 为真时调用 `checkReadonlyToolCall(event.toolName, event.input, "plan")`，不通过则返回 `{ block: true, reason }`；
  - `before_agent_start`：当 `planActive` 为真且 `event.messageType === "user"` 时，仅返回队尾 `message`（`display: false`，极短 2 行：当前处于只读规划模式，禁止修改文件，请先调研并给出实现方案等待确认），**不修改 `systemPrompt`、不调用 `setActiveTools`**，确保开关 `/plan` 时 Prompt Cache 零失效。

### 3.5 声明式只读子智能体：`extensions/subagent.ts` + `agents/*.md`
- **工具接口**：
  ```ts
  subagent({
    agent: string,   // 对应 ~/.pi/agent/agents/<name>.md，如 "reviewer" | "explorer"
    task: string,    // 完整任务说明、约束、验收标准或需核查的问题
    cwd?: string,    // 可选工作目录，默认主会话 ctx.cwd
  })
  ```
- **Agent 定义格式（声明式可扩展，后续加角色零代码改动）**：
  - 读取 `~/.pi/agent/agents/*.md`（项目级暂不自动执行未信任定义，保持安全极简）；
  - YAML frontmatter 字段：
    - `name`（必填）
    - `description`（必填，自动拼进工具描述供主模型了解可用角色）
    - `tools`（可选，白名单，内部将旧名 `glob` 自动规范化为 `pi` 的 `find`，且强过滤掉 `edit`/`write`/`subagent`，杜绝递归和写权限）
    - `model`（可选，**省略或 `"@default"` 时继承主会话当前 `ctx.model`**；显式配置如 `qoder/qoder-team/mmodel_latest` 时使用指定模型）
    - `thinking`（可选，**省略时继承主会话当前 `ctx.thinkingLevel`**；显式配置如 `max` 时覆盖）
  - 正文作为子进程的 `--system-prompt`。
- **隔离执行与强制只读**：
  - 以 `child_process.spawn("pi", [...])` 启动独立子进程：
    `--mode json --no-session --no-mcp --no-approve --no-extensions -e <repo>/extensions/lib/readonly-subagent-hook.ts --tools <只读工具列表> --model <resolvedModel> --thinking <resolvedThinking> --system-prompt <tmpPromptFile> -- <task>`
  - `readonly-subagent-hook.ts`（~20 行）：复用 `lib/readonly-guard.ts`（`profile="reviewer"`），在子进程内代码层硬拦截所有写类 `bash`；
  - 严格按 LF 切分 JSONL 流解析最终 assistant 文本与 token/turns 统计，将精炼结论返回给主模型；
  - 监听主调用 `signal`（Esc/Abort 时向子进程组发送 `SIGTERM`，5 秒后兜底 `SIGKILL`）并在 `finally` 中删除临时 system-prompt 文件。
- **开箱角色迁入**：
  - `agents/reviewer.md`：从 [~/.omp/agent/agents/reviewer.md](file:///home/kurfuerst/.omp/agent/agents/reviewer.md) 迁入，保持全部评审规则与验收契约审计不变，仅将 frontmatter 的 `tools` 调整为 `read, grep, find, ls, bash`、`model` 留空（或 `@default` 默认继承主会话）；
  - `agents/explorer.md`：~25 行精简只读仓库探索角色，要求返回文件路径、精确行号、关键符号与调用链摘要。

### 3.6 长耗时 `bash` 异步状态机：`lib/bg-task-manager.ts` + `extensions/async-bash.ts`

#### 状态机定义
```mermaid
stateDiagram-v2
    [*] --> running: spawn(detached进程组)
    running --> completed: 退出码 === 0
    running --> failed: 退出码 !== 0 / 异常信号
    running --> cancelled: bg_task(kill) / session_shutdown
    running --> timed_out: 超过硬超时上限 (默认 600s)
    completed --> [*]
    failed --> [*]
    cancelled --> [*]
    timed_out --> [*]
```

#### 核心机制
1. **`lib/bg-task-manager.ts`（~160 行，纯 Node 状态机）**：
   - `TaskRecord`：`{ id, command, cwd, pid, status, startedAt, finishedAt?, exitCode?, signal?, logPath, timedOut, backgrounded }`；
   - **同步 yield 窗口（按你的反馈调短为默认 `15s`）**：
     - 启动子进程（`detached: true`，独立进程组便于整树清理），stdout/stderr 同时保留内存尾部缓冲（最后 200 行 / 16KB）并在转后台时持久化到 `/tmp/pi-bg-<id>.log`；
     - 若 `background !== true`，等待 `Math.min(yieldMs, hardTimeoutMs)`（默认 `15_000ms`）：
       - **15s 内结束**：走同步直返路径，删除临时日志，零额外轮次开销；
       - **超过 15s（或 `background: true`）**：标记 `backgrounded = true`，更新 `runtimeState.runningBgTasks`，立即返回给工具调用方当前预览 + `taskId` + `logPath`，状态机继续在后台托管该进程；
   - **完成自动唤醒回调**：
     - 进程退出或触发硬超时（默认 `600s`）时，状态机将状态转为终态、关闭日志流、`runningBgTasks -= 1`，触发 `onComplete(record, tailOutput)`；
     - `async-bash.ts` 在 `onComplete` 回调中调用：
       ```ts
       pi.sendMessage(
         {
           customType: "bg-task-done",
           content: formatCompletionNotice(record, tailOutput),
           display: true,
         },
         { triggerTurn: true, deliverAs: "followUp" },
       );
       ```
       - Agent 空闲等待时立刻被唤醒处理编译/测试结果；
       - Agent 正在执行其他工具时平稳排队在当前 turn 后递送，不丢事件、不中断当前操作。
   - **防泄漏清理**：
     - 覆写 `bash` 保留 `timeout`（映射为该命令的硬超时秒数，缺省默认 `600s`），新增可选参数 `background?: boolean`、`yieldSeconds?: number`（默认 `15`）；不覆盖 `renderCall`/`renderResult` 以继承原生渲染；
     - 配套注册轻量单工具 `bg_task({ action: "list" | "tail" | "kill", taskId?, lines? })` 与 `/tasks` 命令查看状态，并在 footer 显示活跃后台任务数（如 `bg:1`）；
     - 监听 `session_shutdown`，统一 `process.kill(-pid, "SIGTERM")`（2s 后 `SIGKILL`）杀掉全部活跃进程组并清理本会话临时日志，确保零僵尸进程。

### 3.7 `/goal` 探索态终态验收闭环：`extensions/goal-mode.ts`
- **定位**：专门面向**目标明确、但中间步骤需要开放探索与多轮试错**的任务（区别于常态按方案实现的 `verify-gate`）。
- **交互与工具**：
  - 命令：`/goal <目标与验收标准>`（启动，默认最大 12 轮，支持 `--max-turns <N>`）、`/goal status`、`/goal stop`；
  - 工具：`goal_complete({ summary, evidence })` — 仅在模型拿到真实验证证据后调用，标记目标达成并关闭循环；
  - 持久化：`pi.appendEntry("goal-mode", state)`，随分支/恢复保持一致，并在状态栏展示 `GOAL 3/12`。
- **循环与缓存保护**：
  - `before_agent_start`：仅在 `goalActive` 时于队尾注入极短一行状态（`[goal] turn X/N | 目标与验收条件 | 完成后调用 goal_complete 提交验证证据`），不动 System Prompt 前缀；
  - `agent_before_settle`：当 `goalActive && !completed` 时：
    - 若当前已有后台任务运行（`runtimeState.runningBgTasks > 0`），**允许本次先 settle 休眠等待后台任务完成后自动唤醒**，绝不瞎催模型空转！
    - 若已达最大轮次 `maxTurns`，自动退出 goal 模式并向用户汇报当前进度与阻塞点；
    - 否则递增轮次并注入隐式 `custom_message` 提醒对照验收标准继续验证或调用 `goal_complete`（`continue: true`）。

### 3.8 按需联网搜索：`extensions/web-search.ts`
- **数据源**：对接 DeepSeek 官方独立搜索接口 `POST https://api.deepseek.com/v1/tools/search`（见官方文档规范）。
- **配置与鉴权（零硬编码）**：
  - 端点：`process.env.DEEPSEEK_SEARCH_BASE_URL ?? "https://api.deepseek.com"` + `/v1/tools/search`；
  - 密钥：`process.env.DEEPSEEK_API_KEY`（缺省未配置时，执行工具直接返回清晰的环境变量配置提示错误，及时暴露失败）。
- **工具参数与输出控噪**：
  - 参数：`web_search({ query: string, count?: number, needContent?: boolean })`（`query` 限 1–128 字符，`count` 默认 `5`、上限 `10`，`needContent` 默认 `false`）；
  - 使用 `fetch` + `AbortSignal.any([signal, AbortSignal.timeout(15_000)])` 控制 15s 超时并支持 Esc 取消；
  - 格式化输出：优先提取 DeepSeek 返回的 `title`、`url` 和专为 LLM 设计的 `summary`（无 `summary` 时回退 `snippet`）；仅在显式 `needContent: true` 时附加截断后的 Markdown 正文（单条上限 4,000 字符），严防大段网页撑爆上下文。

---

## 4. 更改规模预估

| 模块 / 文件 | 预估代码量 | 依赖 |
| :--- | :---: | :--- |
| `prompts/APPEND_SYSTEM.md`、`agents/explorer.md`、`extensions/package.json`、`scripts/link.sh` | ~110 行（Markdown/JSON/Shell） | 零依赖 |
| `agents/reviewer.md` | 迁入现有 364 行，改动 ~5 行 frontmatter | 零依赖 |
| `extensions/lib/runtime-state.ts` + `readonly-guard.ts` + `readonly-subagent-hook.ts` | ~140 行 TS | Node 内置 |
| `extensions/verify-gate.ts` + `extensions/plan-mode.ts` | ~180 行 TS | Pi ExtensionAPI |
| `extensions/subagent.ts` | ~200 行 TS | Node `child_process` + Pi API |
| `extensions/lib/bg-task-manager.ts` + `extensions/async-bash.ts` | ~300 行 TS | Node `child_process`/`fs` + Pi API |
| `extensions/goal-mode.ts` + `extensions/web-search.ts` | ~220 行 TS | Node `fetch` + Pi API |
| `tests/*.test.ts` + `evals/` 新增回归用例 | ~350 行 TS | Node `node:test` |
| **合计（不含迁入的 `reviewer.md`）** | **核心 TS ~1,040 行 + 测试 ~350 行** | **零第三方 npm 运行时依赖** |

---

## 5. 分阶段实现规划

每个阶段独立实现、独立验收、独立提交（Conventional Commits）。

### 阶段 1：工程纪律底座 + 常态“改后必验” + `/plan` 只读模式
- **具体改动点**：
  - 新增 `prompts/APPEND_SYSTEM.md`、`extensions/package.json`、`scripts/link.sh`；
  - 新增 `extensions/lib/runtime-state.ts`、`extensions/lib/readonly-guard.ts`；
  - 新增 `extensions/verify-gate.ts`、`extensions/plan-mode.ts`；
  - 新增 `tests/readonly-guard.test.ts`、`tests/verify-gate.test.ts`。
- **实现步骤**：
  1. 建立 `extensions/package.json` 与共享模块 `runtime-state.ts`、`readonly-guard.ts` 并补全单测；
  2. 实现 `plan-mode.ts`（`/plan` 命令、状态持久化、`tool_call` 硬拦截、队尾提示）与 `verify-gate.ts`（`agent_before_settle` 最多追问 1 次）；
  3. 编写 `prompts/APPEND_SYSTEM.md` 与 `scripts/link.sh`，建立软链挂载。
- **实现需求**：静态工程纪律生效；普通实现改后未验自动追问 1 次；`/plan` 代码级只读且保缓存。
- **验收条件**：
  1. `node --test tests/readonly-guard.test.ts tests/verify-gate.test.ts` 全部通过；
  2. 在 `pi` 中验证 `/plan` 开启后尝试改文件/跑写命令被拦截、关闭后恢复，且 `/session` 确认 Prompt Cache 命中正常；
  3. 普通模式下故意要求“只改代码别跑测试”，确认触发 `verify-gate` 自动追问 1 次且不死循环；
  4. 挂载扩展运行 `node evals/run.ts`，原有工程用例全部 PASS 且缓存命中率无退化。

### 阶段 2：声明式只读 `subagent`（打通 Review 工作流）
- **具体改动点**：
  - 新增 `agents/reviewer.md`（从 `~/.omp/agent/agents/reviewer.md` 迁入并适配 `pi`）、`agents/explorer.md`；
  - 新增 `extensions/lib/readonly-subagent-hook.ts`、`extensions/subagent.ts`；
  - 更新 `scripts/link.sh` 软链 `agents/*.md`；
  - 新增 `tests/subagent.test.ts`。
- **实现步骤**：
  1. 实现 agent Markdown frontmatter 解析、工具白名单清洗（`glob` → `find`，剔除写工具）与模型/思考挡位继承逻辑；
  2. 实现 `readonly-subagent-hook.ts` 与 `subagent.ts` 的子进程拉起、LF JSONL 解析、Abort 杀进程树与临时文件清理；
  3. 迁入 `reviewer.md` 并新增 `explorer.md`。
- **实现需求**：支持 `subagent({ agent, task, cwd? })`，未指定模型时继承主会话、指定时覆盖；子进程物理只读；无缝跑通 `implementation-review-loop` 与 `implement-plan-iterations`。
- **验收条件**：
  1. `node --test tests/subagent.test.ts` 覆盖 frontmatter 解析、继承/覆盖优先级、未知角色报错、Abort 清理全部通过；
  2. 端到端测试：在临时目录构造含 bug 改动，调用 `subagent(agent="reviewer")` 成功返回 `NEEDS_FIX`，且验证子进程无法写入文件；
  3. 在真实 `pi` 会话中调用 `/skill:implementation-review-loop` 完整跑通“实现 → 验证 → reviewer 评审 → 修复”闭环。

### 阶段 3：长耗时 `bash` 异步状态机 + 自动唤醒
- **具体改动点**：
  - 新增 `extensions/lib/bg-task-manager.ts`、`extensions/async-bash.ts`；
  - 更新 `extensions/verify-gate.ts` 与 `runtime-state.ts` 的后台任务联动；
  - 新增 `tests/bg-task-manager.test.ts`。
- **实现步骤**：
  1. 实现纯 Node 进程组状态机 `bg-task-manager.ts`（默认 15s 同步 yield 窗口、超窗自动转后台、日志落盘 `/tmp/pi-bg-<id>.log`、600s 硬超时、`kill` 杀进程组、全部清理）；
  2. 实现 `async-bash.ts` 覆写 `bash`（继承内置渲染）、注册 `bg_task` 工具与 `/tasks` 命令，并在 `onComplete` 回调通过 `pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })` 唤醒 Agent；
  3. 接入 `session_shutdown` 进程树统一回收。
- **实现需求**：短命令（≤15s）零额外开销同步直返；长命令自动或显式转后台，完成后主动唤醒 Agent，无残留孤儿进程。
- **验收条件**：
  1. `node --test tests/bg-task-manager.test.ts` 覆盖同步直返、超窗转后台、显式后台、完成回调、硬超时、`kill` 幂等与 `shutdown` 无残留子进程，全部通过；
  2. 端到端测试：在 `pi` 中执行 `sleep 5 && echo BUILD_OK`（以 `yieldSeconds: 2` 触发转后台），确认立即返回 `taskId`，5 秒后主 Agent 自动被唤醒并准确汇报 `BUILD_OK` 与退出码 0；
  3. 挂载扩展重跑 `evals/run.ts`（`edit-stress`、`noisy-logs`、`spec-impl`）确认常规短命令零退化。

### 阶段 4：`/goal` 探索态闭环 + DeepSeek `web_search`
- **具体改动点**：
  - 新增 `extensions/goal-mode.ts`、`extensions/web-search.ts`；
  - 新增 `tests/goal-mode.test.ts`、`tests/web-search.test.ts`。
- **实现步骤**：
  1. 实现 `goal-mode.ts`（`/goal` 命令、`goal_complete` 工具、预算尾注、`agent_before_settle` 续跑与后台任务等待协调、与 `verify-gate` 互斥）；
  2. 实现 `web-search.ts`（对接 `POST /v1/tools/search`、15s 超时、优先输出 `summary` 并限长）。
- **实现需求**：探索型任务支持终态验收闭环且与后台命令协同不空转；提供轻量稳定的 DeepSeek 联网搜索工具。
- **验收条件**：
  1. `node --test tests/goal-mode.test.ts tests/web-search.test.ts` 通过（覆盖未调用 `goal_complete` 自动续跑、存在后台任务时先休眠等待、超轮次硬停、搜索响应解析与缺 Key 报错）；
  2. 端到端测试：开启 `/goal` 跑一个含后台测试的小探索任务，验证“转后台休眠 → 测试结束唤醒 → 调 `goal_complete` 收敛”；
  3. 实测 `web_search` 查询真实关键词，验证返回格式精炼且无大段 HTML 噪音。

---

## 6. 编码前待确认细节

1. **DeepSeek Search API 接入方式（影响阶段 4）**：
   - 你是有独立的官方 `DEEPSEEK_API_KEY` 直连 `https://api.deepseek.com/v1/tools/search`，还是希望也支持通过局域网的 magpie 反代（`http://192.168.254.103:3425/v1/tools/search`）调用？当前方案已预留 `DEEPSEEK_SEARCH_BASE_URL` 与 `DEEPSEEK_API_KEY` 两个环境变量，两种方式均可无缝支持，但进入阶段 4 前需确认你实际使用哪种。
2. **`async-bash` 默认参数值（影响阶段 3）**：
   - 当前拟定同步等待转后台窗口为 **`15s`**（可通过单次参数 `yieldSeconds` 调整），后台最长硬超时为 **`600s`（10 分钟）**。如果希望更短（如 `10s`）或更长，可在阶段 3 前调整。
