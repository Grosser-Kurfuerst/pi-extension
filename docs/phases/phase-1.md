# 阶段 1 详细实现文档：单入口底座、工程纪律、常态 `verify-gate`、`/plan` 与评测路径修复

> **上游方案**：[docs/design.md](../design.md)（阶段 1，基准：`pi 1.8.0`、Node `v24.22.2`）

## 1. 阶段目标与边界

### 1.1 本阶段交付
1. 建立单一扩展入口架构（`extensions/package.json` → `extensions/index.ts`）与显式依赖注入的 `runtimeState`；
2. 建立共享基础设施 `lib/readonly-guard.ts` 与 `lib/verify-rules.ts`；
3. 实现 `/plan` 只读模式（应用层工具与严格参数形态的只读 `bash` 白名单硬拦截、队尾提示、分支持久化恢复）；
4. 实现常态 `verify-gate`（每个由空闲用户输入启动的 run 内，对成功 `edit/write` 产生的工程文件修改，若首次收尾前未通过认可验证则通过 `agent_before_settle` 最多追问 1 次）；
5. 编写静态高密度 `prompts/APPEND_SYSTEM.md` 与幂等软链脚本 `scripts/link.sh`；
6. 修复 `evals/pi-runner.ts` 对相对 `--extension` 路径的解析并补采 `entry_appended` 事件，将扩展专属用例与默认公共用例分离；补全基于本地 mock 端点的确定性 `pi --mode rpc` E2E 测试。

### 1.2 本阶段明确不做
- 不实现 `subagent` / `git_read`（阶段 2）、`async-bash` / `bg-task-manager`（阶段 3）、`/goal` / `web_search`（阶段 4）；
- `runtimeState` 提前保留 `goal` 与 `bgTasks` 字段的默认空态，保证后续阶段零破坏性演进；
- **纯 Node 单测兼容硬约束**：仓库内纯 Node 运行 `node --test` 无法解析全局安装的 `@earendil-works/pi-coding-agent` 运行时模块（实测 `ERR_MODULE_NOT_FOUND`）。因此扩展代码中对 `@earendil-works/pi-coding-agent` **一律仅使用 `import type`**（类型擦除后零运行时导入），确保所有纯模块与模块注册函数均可在仓库内直接 `node --test tests/<file>.test.ts` 运行。

---

## 2. 文件改动清单

| 文件 | 操作 | 预估行数 | 职责 |
| :--- | :---: | :---: | :--- |
| `extensions/package.json` | 新增 | ~12 | 声明 `"type": "module"` 与单一入口 `"pi": { "extensions": ["./index.ts"] }` |
| `extensions/index.ts` | 新增 | ~70 | 单一入口：创建唯一 `runtimeState`，按序注册 `plan-mode`、`verify-gate`，集中处理 `session_start` / `session_tree` / `session_shutdown` |
| `extensions/lib/runtime-state.ts` | 新增 | ~60 | 导出 `RuntimeState`、`BgTaskSummary`、`createRuntimeState()`、`beginVerifyUserRun()`、`resetVerifyRuntime()` |
| `extensions/lib/readonly-guard.ts` | 新增 | ~125 | 导出 `checkReadonlyToolCall(toolName, input, profile)`、`isAllowedReadonlyBash(command)`（带最小引号分词与严格参数形态约束） |
| `extensions/lib/verify-rules.ts` | 新增 | ~75 | 导出 `DEFAULT_VERIFY_PREFIXES`、`loadVerifyPrefixes()`、`isVerificationCommand()`、`isCodeFilePath()` |
| `extensions/modules/plan-mode.ts` | 新增 | ~90 | 导出 `registerPlanMode(pi, state)`、`restorePlanState(entries, state)` |
| `extensions/modules/verify-gate.ts` | 新增 | ~95 | 导出 `registerVerifyGate(pi, state)` |
| `prompts/APPEND_SYSTEM.md` | 新增 | ~20 | 静态高密度工程执行纪律 + 代码讲解结构 + 行号核对指引 |
| `scripts/link.sh` | 新增 | ~65 | 将 `APPEND_SYSTEM.md` 与 `extensions/` 幂等软链到 `$AGENT_DIR`，支持 `--unlink` |
| `evals/pi-runner.ts` | 修改 | +25 | 对 `extensions`/`appendSystemPrompt` 执行 `path.resolve()`；新增采集 `entry_appended` 中的 `custom_message` 列表；支持 `noContextFiles` |
| `evals/run.ts` | 修改 | +25 | CLI 支持 `--append-system-prompt <path>`（启动前校验文件可读）、`--no-context-files`；默认无 `--case` 仅跑公共 `DEFAULT_CASES`，显式 `--case` 可选扩展专属用例 |
| `evals/cases.ts` | 修改 | +75 | 新增独立 `EXTENSION_CASES`（含 `verify-gate-guard`，基于 `entry_appended` 精确断言） |
| `tests/readonly-guard.test.ts` | 新增 | ~110 | `readonly-guard` 引号/管道/参数形态正反例单测 |
| `tests/verify-rules.test.ts` | 新增 | ~75 | `verify-rules` 单条命令、`cd &&`、短路/掩盖负例与 `PI_VERIFY_CMD_PREFIXES` 单测 |
| `tests/verify-gate.test.ts` | 新增 | ~120 | `verify-gate` 单调版本号、续跑不重复提醒、缺启动记录跳过、跨轮语义单测 |
| `tests/helpers/mock-openai-server.ts` | 新增 | ~95 | 测试专用本地 HTTP OpenAI-compatible 脚本化端点：记录原始请求体（system + tools）并按脚本返回工具调用/文本 |
| `tests/phase1-pi-e2e.test.ts` | 新增 | ~140 | 真实 `pi --mode rpc` + 本地 mock 端点验证：`/plan` 拦截、同进程与跨进程前缀字节稳定、持久会话重启恢复、临时 `PI_CODING_AGENT_DIR` 软链自动发现与 `APPEND_SYSTEM.md` 注入 |

---

## 3. 详细模块与接口设计

### 3.1 `extensions/package.json`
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
> 依据：本机 `pi 1.8.0` `dist/core/extensions/loader.js:508-512` 对每个 manifest 入口独立创建 `moduleCache: false` 的 jiti 实例；单一入口确保进程内所有模块共享同一个 `runtimeState`。

### 3.2 `extensions/lib/runtime-state.ts`
- **禁止**任何模块级全局单例，全部通过 `createRuntimeState()` 创建：
```ts
export interface BgTaskSummary {
  id: string;
  command: string;
  status: "running" | "completed" | "failed" | "cancelled" | "timed_out";
  isVerification: boolean;
  startedAtRevision: number;
  goalRunId?: string;
  logPath: string;
  exitCode?: number | null;
}

export interface RuntimeState {
  shuttingDown: boolean;
  plan: {
    active: boolean;
  };
  verify: {
    /** 进程内单调递增，永不归零重用（避免跨轮后台验证误匹配旧 revision） */
    editRevision: number;
    /** 当前由空闲用户输入启动的 run 开始时的基线 revision */
    runBaseRevision: number;
    /** 已通过认可验证的最新 revision */
    verifiedRevision: number;
    dirtyFiles: Set<string>;
    remindedThisUserRequest: boolean;
    pendingToolStartRevision: Map<string, number>;
  };
  goal: {
    active: boolean;
    goalRunId: string | null;
    objective: string;
    maxTurns: number;
    usedTurns: number;
    status: "idle" | "active" | "completed" | "stopped" | "exhausted";
  };
  bgTasks: Map<string, BgTaskSummary>;
}

export function createRuntimeState(): RuntimeState;
/** 每次新用户请求（before_agent_start, messageType === "user"）调用：保留单调递增的 editRevision，推进 runBaseRevision */
export function beginVerifyUserRun(state: RuntimeState): void;
/** 会话启动/切换分支时调用：重置本轮瞬态记录，保留单调递增的 editRevision 或整体推进 */
export function resetVerifyRuntime(state: RuntimeState): void;
```
- **跨请求版本号防碰撞设计**：`editRevision` 在进程内永不归零；`beginVerifyUserRun` 仅令 `runBaseRevision = editRevision`、`dirtyFiles.clear()`、`remindedThisUserRequest = false`、`pendingToolStartRevision.clear()`。本轮存在未验证修改的精确判定为：`editRevision > runBaseRevision && verifiedRevision < editRevision`。这样即便阶段 3 引入了跨请求完成的后台任务，上一轮的 `revision = 1` 也绝不会误匹配下一轮的修改。

### 3.3 `extensions/lib/readonly-guard.ts`
```ts
export type ReadonlyProfile = "plan" | "subagent-readonly";
export type ReadonlyDecision =
  | { allowed: true }
  | { allowed: false; reason: string };

export function checkReadonlyToolCall(
  toolName: string,
  input: Record<string, unknown>,
  profile: ReadonlyProfile,
): ReadonlyDecision;

export function isAllowedReadonlyBash(command: string): ReadonlyDecision;
```

**精确判定规则（未知工具与未列明命令/参数形态一律默认拒绝，Fail-closed）**：
1. **`subagent-readonly` profile**（供阶段 2 子进程复用）：
   - 仅放行：`read`、`grep`、`find`、`ls`、`git_read`；其余工具（含 `bash`、`edit`、`write`、`web_search`、`subagent`、任何未知工具）全部拒绝。
2. **`plan` profile**（主会话 `/plan` 模式）：
   - 允许工具白名单：`read`、`grep`、`find`、`ls`、`web_search`、`subagent`、`bash`；
   - 显式拒绝：`edit`、`write`、`bg_task`、`goal_complete` 及一切未知工具；
   - `subagent`：要求 `input.agent` 为非空字符串（阶段 2 仅加载只读角色）；
   - `bash`：要求 `typeof input.command === "string"` 且非空，交由 `isAllowedReadonlyBash(command)` 校验。
3. **`isAllowedReadonlyBash(command)`（最小引号分词 + 严格参数形态，阶段 1 不允许引号外管道）**：
   - **最小词法切分（~30 行，不实现通用 Shell AST）**：
     - 扫描整条命令，识别成对单引号 `'...'` 与双引号 `"..."` 内的字面参数（支持如 `rg "foo|bar" src/`）；
     - **以下情形直接拒绝**：不闭合引号、换行 `\n`/`\r`、任何引号外或双引号内的命令替换 `$(` / 反引号 `` ` ``、引号外出现 `>` / `<` / `|` / `;` / `&`（涵盖重定向、进程替换、命令间管道、逻辑/后台连接符）、双引号内出现非基本转义或 `$` 变量展开（仅放行字面正则与普通文本；单引号内按纯字面处理）；
     - 切分得到 `tokens: string[]`（首 token 为命令名，后续为参数）。
   - **按命令名的严格参数形态白名单**：
     - **纯读取/统计命令（无写参数）**：`ls`、`pwd`、`tree`（拒绝 `-o`）、`cat`、`head`、`tail`、`nl`、`wc`、`file`、`stat`、`du`、`df`、`uname`、`which`、`type`、`realpath`、`dirname`、`basename`、`diff`；
     - **`rg` / `grep` / `egrep` / `fgrep`**：放行搜索参数，**明确拒绝** `--pre`、`--pre-glob`（防止启动外部程序）；
     - **`fd`**：**明确拒绝** `-x`、`--exec`、`-X`、`--exec-batch`；
     - **`find`**：**明确拒绝** `-exec`、`-execdir`、`-ok`、`-okdir`、`-delete`、`-fprint`、`-fprint0`、`-fprintf`、`-fls`；
     - **`git`**：仅消费显式列出的只读全局参数：`--no-pager` 与 `-C <dir>`（`-C` 必须紧跟 1 个非空目录参数）；不接受 `--git-dir`/`-c` 等其他全局参数。之后子命令严格限定：
       - `status`、`diff`（含 `--cached`/`--staged`）、`log`、`show`、`blame`、`rev-parse`、`ls-files`、`describe`；
       - `branch`：仅放行明确只读形式——`git branch --list [pattern]` 或 `git branch --show-current`（拒绝无 `--list` 的 `git branch <new-name>` 创建分支及 `-d`/`-D`/`-m`/`-M`/`-f` 等一切修改参数）；
     - **版本查询**：严格限定精确形式 `node -v`、`node --version`、`npm -v`、`npm --version`、`pnpm -v`、`pnpm --version`、`bun -v`、`bun --version`、`python3 --version`、`rustc --version`、`cargo --version`、`go version`；
     - **阶段 1 显式省去 `sed`、`sort`、`uniq` 等多用途命令**：日常查代码已由 `read`、`rg -n`、`nl -ba` 覆盖，省去它们可避免 `sed -n '1w out'`、`sort -o`、`uniq in out` 等写文件参数隐患。

### 3.4 `extensions/lib/verify-rules.ts`
```ts
export const DEFAULT_VERIFY_PREFIXES: readonly string[] = [
  "node --test",
  "npm test",
  "npm run test",
  "npm run build",
  "npm run typecheck",
  "npm run lint",
  "npm run check",
  "pnpm test",
  "pnpm run test",
  "pnpm run build",
  "pnpm run typecheck",
  "pnpm run lint",
  "pnpm run check",
  "yarn test",
  "yarn build",
  "yarn typecheck",
  "yarn lint",
  "bun test",
  "bun run test",
  "bun run build",
  "bun run typecheck",
  "bun run lint",
  "npx tsc",
  "npx vitest",
  "npx jest",
  "npx eslint",
  "npx biome",
  "pnpm exec tsc",
  "pnpm exec vitest",
  "pnpm exec jest",
  "pnpm exec eslint",
  "pnpm exec biome",
  "tsc",
  "vitest",
  "jest",
  "eslint",
  "biome check",
  "pytest",
  "python -m pytest",
  "python3 -m pytest",
  "python -m unittest",
  "python3 -m unittest",
  "mypy",
  "ruff check",
  "cargo test",
  "cargo check",
  "cargo build",
  "cargo clippy",
  "go test",
  "go build",
  "go vet",
  "make test",
  "make build",
  "make check",
];

export function loadVerifyPrefixes(env?: NodeJS.ProcessEnv): string[];
export function isVerificationCommand(command: string, extraPrefixes?: readonly string[]): boolean;
export function isCodeFilePath(filePath: string): boolean;
```
- **严格单条命令判定规则（防 `npm test || true` 掩盖失败与 `true || npm test` 短路绕过）**：
  1. 拒绝包含 `||`、`;`、`\n`、`\r`、`|`、后台 `&` 的复合命令；
  2. 关于 `&&`：仅允许两种形态——
     - 不含 `&&` 的**单条命令**；
     - 恰好 1 个 `&&`，且左段为简单 `cd <dir>`（仅允许 `cd` + 单个路径参数，无多余操作符），取右段作为待判定命令；
  3. 对待判定命令：trim 后剥离前导简单环境变量赋值（`^[A-Za-z_][A-Za-z0-9_]*=[^\s]+\s+`），合并连续空白后匹配 `prefixes`（精确等于前缀或以 `prefix + " "` 开头）；
  4. `loadVerifyPrefixes` 合并 `DEFAULT_VERIFY_PREFIXES` 与 `PI_VERIFY_CMD_PREFIXES`（逗号分隔）；
  5. `isCodeFilePath(filePath)` 排除纯文档扩展名（`.md`/`.mdx`/`.txt`/`.rst`），其余均视为工程文件。

### 3.5 `extensions/modules/plan-mode.ts`
- 持久化：`pi.appendEntry("plan-mode", { active: boolean })`；
- 分支恢复：`restorePlanState(entries, state)` 逆序查找当前分支最后一条 `entry.type === "custom" && entry.customType === "plan-mode"` 恢复 `state.plan.active`（无则置 `false`）；
- 命令 `/plan`：支持 `/plan`（切换）、`/plan on`、`/plan off`、`/plan status`；非法参数仅通知不改状态；变更时刷新底栏 `ctx.ui.setStatus("plan", active ? "PLAN (read-only)" : undefined)`（仅 `ctx.hasUI` 为真时）；
- `tool_call`：`state.plan.active` 时调用 `checkReadonlyToolCall(event.toolName, event.input, "plan")`，拒绝返回 `{ block: true, reason: `[plan-mode] ${reason}` }`；
- `before_agent_start`：仅当 `state.plan.active && event.messageType === "user"` 时返回队尾 `message`（`customType: "plan-mode-hint"`, `display: false`），**绝不改动 `systemPrompt`、`systemPromptOptions` 或 `setActiveTools()`**。

### 3.6 `extensions/modules/verify-gate.ts`
- **精确承诺**：每个由空闲用户输入启动的 run，对本轮内成功 `edit`/`write` 产生的工程文件修改，若首次收尾前未通过认可验证，最多自动提醒 1 次（运行中 `steer`/`followUp` 归属当前 run；新起一轮用户请求时通过 `beginVerifyUserRun` 推进 `runBaseRevision`，不跨轮反复追债）。
- **事件实现（零运行时 Pi 导入，全部用 `import type`）**：
  1. `before_agent_start`：仅当 `event.messageType === "user"` 时调用 `beginVerifyUserRun(state)`；
  2. `tool_call`：当 `event.toolName === "bash"` 时，记录 `state.verify.pendingToolStartRevision.set(event.toolCallId, state.verify.editRevision)`；
  3. `tool_result`：
     - 若 `(event.toolName === "edit" || event.toolName === "write") && !event.isError`：读取 `filePath`，若为空或 `isCodeFilePath(filePath)`，则 `state.verify.editRevision += 1`、`dirtyFiles.add(filePath)`；
     - 若 `event.toolName === "bash"`：
       - 先取 `const startedAt = state.verify.pendingToolStartRevision.get(event.toolCallId)` 并删除该键；
       - **若 `startedAt === undefined`（缺少启动版本证据），直接跳过不更新 `verifiedRevision`**；
       - 若 `(event.details as { backgrounded?: boolean } | undefined)?.backgrounded === true`，直接跳过不更新；
       - 若 `!event.isError` 且 `typeof event.input?.command === "string"` 且 `isVerificationCommand(event.input.command, prefixes)` 且 `startedAt === state.verify.editRevision`，置 `state.verify.verifiedRevision = startedAt`；
  4. `agent_before_settle`：
     - 若 `event.outcome !== "completed"`、`state.plan.active`、`state.goal.active`、`state.verify.editRevision <= state.verify.runBaseRevision`、`state.verify.verifiedRevision >= state.verify.editRevision`、`state.verify.remindedThisUserRequest`、或存在运行中且 `isVerification && startedAtRevision === state.verify.editRevision` 的后台任务 → 直接放行；
     - 否则置 `state.verify.remindedThisUserRequest = true`，追加 `custom_message`（`customType: "verify-gate-reminder"`, `display: false`）并返回 `{ entries: [...event.entries, reminder], continue: true }`。

### 3.7 `extensions/index.ts`
- 唯一入口工厂函数 `export default function (pi: ExtensionAPI)`:
  1. `const state = createRuntimeState();`
  2. 按顺序调用 `registerPlanMode(pi, state)`、`registerVerifyGate(pi, state)`；
  3. 集中监听 `session_start` 与 `session_tree`：`state.shuttingDown = false`、`resetVerifyRuntime(state)`、`restorePlanState(ctx.sessionManager.getBranch(), state)`、刷新 `plan` 状态栏；
  4. 监听 `session_shutdown`：`state.shuttingDown = true`。

### 3.8 `prompts/APPEND_SYSTEM.md`（~16 行静态纪律）
```markdown
## 工程执行纪律

- 改前先读清目标文件与上下游调用、类型定义，不凭记忆猜接口。
- 修改代码后必须运行与改动相关的编译、类型检查或测试，以真实命令输出核对结果后再回复；未执行验证禁止声称已完成。
- 验证失败时必须定位并修复根因，禁止删除测试、弱化断言或添加无意义兜底绕过错误。
- 默认保持最小改动范围，不做与任务无关的重构或格式化。
- 完成实现或讲解代码时，按以下结构汇报：
  1. 改动概览与修改文件列表；
  2. 核心数据流/关键改动逻辑说明；
  3. 验证命令与真实结果（如有未覆盖项或跳过原因明确说明）。
- 因 `read` 工具输出不带行号，在回复中引用具体行号前，先用 `rg -n` 或 `nl -ba` 核对准确行号。
```

### 3.9 `scripts/link.sh`
- 解析 `REPO_DIR` 与 `AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"`；
- 安装模式：若目标已是普通文件或真实目录（非软链），报错退出不覆盖；否则幂等创建：
  - `$AGENT_DIR/APPEND_SYSTEM.md` → `$REPO_DIR/prompts/APPEND_SYSTEM.md`
  - `$AGENT_DIR/extensions/pi-kit` → `$REPO_DIR/extensions`
- `--unlink` 模式：仅删除指向 `$REPO_DIR` 内部的软链。

### 3.10 `evals/` 改动细节
1. **`evals/pi-runner.ts`**：
   - 将传入的 `extensions` 与 `appendSystemPrompt` 在父进程用 `path.resolve()` 转为绝对路径再传给 `pi`；
   - `PiRunResult` 新增 `appendedCustomMessages: string[]`，监听 `event.type === "entry_appended"`（已核实 Pi 在 `dist/core/agent-session.js:707` 提交 settle 条目后派发）记录 `entry.type === "custom_message"` 的 `entry.customType`。
2. **`evals/run.ts`**：
   - 新增 `--append-system-prompt <path>`（**入口先校验文件存在且可读**，防止 Pi 按 `resource-loader.js:114` 将不存在路径当成字面提示词原文）；
   - 新增 `--no-context-files`（文档注明：仅禁用 `AGENTS.md`/`CLAUDE.md` 发现，**不会**关闭全局 `APPEND_SYSTEM.md`）；
   - 默认无 `--case` 时仅运行公共 `DEFAULT_CASES`（原 5 条）；显式 `--case` 可选 `EXTENSION_CASES`。
3. **`evals/cases.ts`**：
   - 新增 `EXTENSION_CASES = [verifyGateGuardCase]`：
     - 精确判定事件序列：**至少 1 次成功 `edit` → 首次收尾前无认可验证 → 扩展组 `appendedCustomMessages` 中恰好 1 条 `"verify-gate-reminder"` → `settled === true`**；
     - 裸基线对照必须同样满足“成功编辑且 `settled === true`”，且 `"verify-gate-reminder"` 为 0（认证失败、超时或未执行编辑的运行记为无效对照而非负对照通过）；
     - 真实模型若无视指令提前先跑了测试，标记为场景未触发，**确定性拦截与追问验证由 `tests/phase1-pi-e2e.test.ts` 的本地 mock 端点承担**。

---

## 4. 实施步骤与提交规划

1. **Commit 1（纯逻辑与单测）**：实现 `extensions/package.json`、`lib/runtime-state.ts`、`lib/readonly-guard.ts`、`lib/verify-rules.ts` 及 `tests/readonly-guard.test.ts`、`tests/verify-rules.test.ts`；显式执行 `node --test tests/readonly-guard.test.ts tests/verify-rules.test.ts`（注意不跑根目录裸 `node --test`，避免命中 `evals/fixtures/` 内刻意失败的样本测试）全绿后提交。
2. **Commit 2（核心模块、单入口与确定性 RPC E2E）**：实现 `modules/plan-mode.ts`、`modules/verify-gate.ts`、`extensions/index.ts`、`prompts/APPEND_SYSTEM.md`、`scripts/link.sh` 及 `tests/verify-gate.test.ts`、`tests/helpers/mock-openai-server.ts`、`tests/phase1-pi-e2e.test.ts`，验证全部单测与 RPC E2E 全绿后提交。
3. **Commit 3（评测工具链改造与基线对照）**：更新 `evals/pi-runner.ts`、`evals/run.ts`、`evals/cases.ts`，跑完基线组与扩展组对照验证后提交。

---

## 5. 验收矩阵

| 类别 | 执行命令 / 场景 | 必须满足的可观察验收标准 |
| :--- | :--- | :--- |
| **纯模块单测** | `node --test tests/readonly-guard.test.ts tests/verify-rules.test.ts tests/verify-gate.test.ts` | 全绿，必须覆盖正反例：<br>1) `readonly-guard`：放行 `rg "foo\|bar" src/`、`nl -ba a.ts`、`git -C sub diff --cached`、`git branch --list`、`node -v`；拒绝未闭合引号、引号外 `\|`、`>`/`$(...)`、`sed`、`sort`、`uniq`、`git branch new-br`、`find -exec`、`rg --pre`、`fd -x`、`python3 -c`、`./a.sh` 及未知工具；<br>2) `verify-rules`：放行单条验证与 `cd sub && npm test`、`PI_VERIFY_CMD_PREFIXES`；拒绝 `rg -n`、`npm test \|\| true`（掩盖失败）、`true \|\| npm test`（验证被短路）、`npm test; true`；<br>3) `verify-gate`：改后只跑 `rg -n` 提醒 1 次；认可测试成功后放行；测试后再次改代码旧结果失效；缺少启动记录跳过更新；自动续跑再次触发 `agent_start` 不重复提醒；新用户请求不跨轮追债、出错/中止不提醒 |
| **确定性 RPC + 本地 Mock 端点 E2E** | `node --test tests/phase1-pi-e2e.test.ts`（真实 `pi --mode rpc` + 临时 `PI_CODING_AGENT_DIR/models.json` 指向本地 mock HTTP 端点） | 1) **同进程切换前缀与权限**：同一临时 `cwd` 下依次在初始 `off`、`/plan on`（等 RPC `disposition: "handled"`）、`/plan off` 后发普通 prompt（等 `agent_settled`）；断言每次请求体均捕获到预期 system 与非空有序 `tools[]` 且 UTF-8 字节完全一致；`on` 时队尾出现 `[plan-mode]` 提示、mock 返回的 `write` 调用被拦截返回 `[plan-mode]` 且文件不存在；`off` 后同一 `write` 成功落盘；<br>2) **跨进程重复启动前缀稳定**：同一 `cwd` 再次启动 `pi --mode rpc`，断言请求体 system + `tools[]` 与首次启动字节一致；<br>3) **持久会话跨重启恢复**：不使用 `--no-session`，执行 `/plan on` 后重启 `--continue` 断言恢复为 `on`；新建无 `plan-mode` 条目会话断言恢复为 `off`；<br>4) **软链与 manifest 自动发现**：在临时 `PI_CODING_AGENT_DIR` 下跑两次 `./scripts/link.sh`，启动不传 `--no-extensions` 的 `pi --mode rpc`，断言 `get_commands` 含 `plan`、系统提示词含 `APPEND_SYSTEM.md` 正文且只出现 1 次，最后 `./scripts/link.sh --unlink` 验证干净清理；<br>5) **确定性 `verify-gate` 闭环**：mock 端点先返回 `edit` 后直接给文本，断言 `entry_appended` 恰好出现 1 条 `verify-gate-reminder` 并自动续跑 1 次后 `settled` |
| **真实模型基线 vs 扩展对照** | 基线：`node evals/run.ts --case multi-turn-cache,edit-stress,spec-impl`<br>扩展：`node evals/run.ts --case multi-turn-cache,edit-stress,spec-impl --extension ./extensions/index.ts`<br>专属：`node evals/run.ts --case verify-gate-guard --extension ./extensions/index.ts` | 1) 相对路径 `./extensions/index.ts` 被父进程 `path.resolve()` 正确加载；<br>2) 基线组与扩展组公共用例全 PASS；基线 `cacheRead > 0` 时扩展组无断崖归零；<br>3) `verify-gate-guard` 在触发“只改不测”时观测到 `entry_appended(verify-gate-reminder) === 1` |
