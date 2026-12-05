# 阶段 1 详细实现文档：单入口底座、静态工程纪律、`/plan` 只读模式与评测路径修复

> **上游方案**：[docs/design.md](../design.md)（阶段 1，路线 A，基准：`pi 1.8.0`、Node `v24.22.2`）

## 1. 阶段目标与边界

### 1.1 本阶段交付
1. 建立单一扩展入口架构（`extensions/package.json` → `extensions/index.ts`）与显式依赖注入的 `runtimeState`；
2. 建立共享只读策略模块 `extensions/lib/readonly-guard.ts`（同时覆盖主会话 `plan` 与阶段 2 子进程 `subagent-readonly` 两个 profile）；
3. 实现 `/plan` 只读模式（应用层工具与严格参数形态的只读 `bash` 白名单硬拦截、队尾提示、分支持久化恢复、保持系统前缀与工具声明字节稳定）；
4. 编写静态高密度工程纪律 `prompts/APPEND_SYSTEM.md` 与幂等软链脚本 `scripts/link.sh`；
5. 修复 `evals/pi-runner.ts` 对相对 `--extension` / `--append-system-prompt` 路径的解析、新增多 prompt 顺序执行与 `entry_appended` 采集，分离独立扩展专属用例 `plan-readonly-guard`；
6. 交付纯 Node 单元测试、基于本地 mock 端点的确定性 `pi --mode rpc` E2E 测试，并在真实模型上运行 `evals/` 基线 vs `APPEND_SYSTEM.md` 对比，以数据验证模型改后主动验证率（路线 A）。

### 1.2 本阶段明确不做
- **不上常态 `verify-gate` 与 `verify-rules`（已定稿路线 A）**：常态改后验证交由 `prompts/APPEND_SYSTEM.md` 纪律约束，重要改动交由阶段 2 `reviewer` 与阶段 4 `/goal` 兜底；阶段 1 完成后用 `evals/` 实测 DeepSeek Flash / MiniMax 表现，未来如特定仓库确需硬门禁，再按显式项目配置（如 `.pi/verify.cmd` 或 Stop hook）最小演进；
- 不实现 `subagent` / `git_read`（阶段 2）、`async-bash` / `bg-task-manager`（阶段 3）、`/goal` / `web_search`（阶段 4）；
- `runtimeState` 提前保留 `hostMode`、`branchEpoch`、`currentRunGoalId`、`goal` 与 `bgTasks` 默认空态，保证后续阶段零破坏性演进；
- **纯 Node 单测兼容硬约束**：仓库内纯 Node 运行 `node --test` 无法解析全局安装的 `@earendil-works/pi-coding-agent` 运行时模块（实测 `ERR_MODULE_NOT_FOUND`）。因此扩展代码中对 `@earendil-works/pi-coding-agent` **一律仅使用 `import type`**（类型擦除后零运行时导入），确保所有模块均可在仓库内直接 `node --test tests/<file>.test.ts` 运行。

---

## 2. 文件改动清单

| 文件 | 操作 | 预估行数 | 职责 |
| :--- | :---: | :---: | :--- |
| `extensions/package.json` | 新增 | ~12 | 声明 `"type": "module"` 与单一入口 `"pi": { "extensions": ["./index.ts"] }` |
| `extensions/index.ts` | 新增 | ~55 | 单一入口：创建唯一 `runtimeState`，注册 `plan-mode`，集中处理 `session_start` / `session_tree` / `session_shutdown` |
| `extensions/lib/runtime-state.ts` | 新增 | ~55 | 导出 `RuntimeState`、`BgTaskSummary`、`GoalState`、`createRuntimeState()` |
| `extensions/lib/readonly-guard.ts` | 新增 | ~125 | 导出 `checkReadonlyToolCall(toolName, input, profile)`、`isAllowedReadonlyBash(command)`（带最小引号分词与严格参数形态约束） |
| `extensions/modules/plan-mode.ts` | 新增 | ~90 | 导出 `registerPlanMode(pi, state)`、`restorePlanState(entries, state)` |
| `prompts/APPEND_SYSTEM.md` | 新增 | ~20 | 静态高密度工程执行纪律 + 代码讲解结构 + 行号核对指引 |
| `scripts/link.sh` | 新增 | ~65 | 将 `APPEND_SYSTEM.md` 与 `extensions/` 幂等软链到 `$AGENT_DIR`，支持 `--unlink` |
| `evals/pi-runner.ts` | 修改 | +30 | 对 `extensions`/`appendSystemPrompt` 执行 `path.resolve()`；支持多条 `prompts[]`；新增采集 `entry_appended` 自定义消息与 `noContextFiles` |
| `evals/run.ts` | 修改 | +25 | CLI 支持 `--append-system-prompt <path>`（启动前校验文件可读）、`--no-context-files`；默认无 `--case` 仅跑公共 `DEFAULT_CASES`，显式 `--case` 可选扩展专属用例 |
| `evals/cases.ts` | 修改 | +60 | 新增独立 `EXTENSION_CASES`（含 `plan-readonly-guard`：先发 `/plan on` 再测 `write` 被 `[plan-mode]` 拦截且文件未创建） |
| `tests/readonly-guard.test.ts` | 新增 | ~120 | `readonly-guard` 引号/管道/参数形态与双 profile 正反例单测 |
| `tests/helpers/mock-openai-server.ts` | 新增 | ~95 | 测试专用本地 HTTP OpenAI-compatible 脚本化端点：记录原始请求体（system + tools）并按脚本返回工具调用/文本 |
| `tests/phase1-pi-e2e.test.ts` | 新增 | ~140 | 真实 `pi --mode rpc` + 本地 mock 端点验证：`/plan` 拦截与放行、同进程与跨进程前缀字节稳定、持久会话跨重启恢复、临时 `PI_CODING_AGENT_DIR` 软链自动发现与 `APPEND_SYSTEM.md` 单次注入 |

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
  branchEpoch: number;
  goalRunId?: string;
  logPath: string;
  fileError?: string;
  exitCode?: number | null;
}

export type GoalPhase = "idle" | "starting" | "running" | "waiting_bg";

export interface GoalState {
  active: boolean;
  goalRunId: string | null;
  branchEpoch: number;
  objective: string;
  maxTurns: number;
  usedTurns: number;
  status: "idle" | "active" | "completed" | "stopped" | "exhausted";
  phase: GoalPhase;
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
  plan: {
    active: boolean;
  };
  goal: GoalState;
  bgTasks: Map<string, BgTaskSummary>;
}

export function createRuntimeState(): RuntimeState;
```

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
   - `subagent`：要求 `input.agent` 为非空字符串（阶段 2 所有子智能体均强制只读）；
   - `bash`：要求 `typeof input.command === "string"` 且非空，交由 `isAllowedReadonlyBash(command)` 校验。
3. **`isAllowedReadonlyBash(command)`（最小引号分词 + 严格参数形态，阶段 1 不允许引号外管道）**：
   - **最小词法切分（~30 行，不实现通用 Shell AST）**：
     - 扫描整条命令，识别成对单引号 `'...'` 与双引号 `"..."` 内的字面参数（支持如 `rg "foo|bar" src/`）；
     - **以下情形直接拒绝**：不闭合引号、换行 `\n`/`\r`、任何引号外或双引号内的命令替换 `$(` / 反引号 `` ` ``、引号外出现 `>` / `<` / `|` / `;` / `&`（涵盖重定向、进程替换、命令间管道、逻辑/后台连接符）、双引号内出现非基本转义或 `$` 变量展开（仅放行字面正则与普通文本；单引号内按纯字面处理）；
     - 切分得到 `tokens: string[]`（首 token 为命令名，后续为参数）。
   - **按命令名的严格参数形态白名单**：
     - **纯读取/统计命令（无写参数）**：`ls`、`pwd`、`tree`（拒绝 `-o`）、`cat`、`head`、`tail`、`nl`、`wc`、`file`、`stat`、`du`、`df`、`uname`、`which`、`type`、`realpath`、`dirname`、`basename`、`diff`；
     - **`rg` / `grep` / `egrep` / `fgrep`**：按二进制分别采用显式只读参数白名单（`RG_FLAG_SPEC` / `GREP_FLAG_SPEC`），仅放行已知安全只读短/长选项，**未知选项一律默认拒绝**（覆盖阻止 `rg --pre`、`--pre-glob`、`--hostname-bin`、`-z`/`--search-zip` 等可能启动外部程序的选项）；
     - **`fd`**：**明确拒绝** `-x`、`--exec`、`-X`、`--exec-batch`；
     - **`find`**：**明确拒绝** `-exec`、`--exec`、`-execdir`、`-ok`、`-okdir`、`-delete`、`-fprint`、`-fprint0`、`-fprintf`、`-fls`；
     - **`git`**：仅消费显式列出的只读全局参数：`--no-pager` 与 `-C <dir>`（`-C` 必须紧跟 1 个非空目录参数）；不接受 `--git-dir`/`-c` 等其他全局参数。之后子命令严格限定：
       - `status`、`diff`（含 `--cached`/`--staged`）、`log`、`show`、`blame`、`rev-parse`、`ls-files`、`describe`；
       - `branch`：仅放行明确只读形式——`git branch --list [pattern]` 或 `git branch --show-current`（拒绝无 `--list` 的 `git branch <new-name>` 创建分支及 `-d`/`-D`/`-m`/`-M`/`-f` 等一切修改参数）；
     - **版本查询**：严格限定精确形式 `node -v`、`node --version`、`npm -v`、`npm --version`、`pnpm -v`、`pnpm --version`、`bun -v`、`bun --version`、`python3 --version`、`rustc --version`、`cargo --version`、`go version`；
     - **显式省去 `sed`、`sort`、`uniq` 等多用途命令**：日常查代码已由 `read`、`rg -n`、`nl -ba` 覆盖，省去它们可避免 `sed -n '1w out'`、`sort -o`、`uniq in out` 等写文件参数隐患。

### 3.4 `extensions/modules/plan-mode.ts`
- 持久化：`pi.appendEntry("plan-mode", { active: boolean })`；**Pi 1.8.0 宿主边界说明**：`SessionManager._persist()`（`dist/core/session-manager.js:815-829`）在全新空白会话收到首条 `user`/`assistant` 消息前故意不创建 `.jsonl` 会话文件；因此新会话仅执行 `/plan on` 后立即退出，`--continue` 会恢复默认 `OFF`。命令在空白会话启用 `/plan on` 时会在 UI notify 中明确提示“首条消息发出后持久化到磁盘”；
- 分支恢复：`restorePlanState(entries, state)` 逆序查找当前分支最后一条 `entry.type === "custom" && entry.customType === "plan-mode"` 恢复 `state.plan.active`（无则置 `false`）；
- 命令 `/plan`：支持 `/plan`（切换）、`/plan on`、`/plan off`、`/plan status`；非法参数仅通知不改状态；变更时刷新底栏 `ctx.ui.setStatus("plan", active ? "PLAN (read-only)" : undefined)`（仅 `ctx.hasUI` 为真时）；
- `tool_call`：`state.plan.active` 时调用 `checkReadonlyToolCall(event.toolName, event.input, "plan")`，拒绝返回 `{ block: true, reason: `[plan-mode] ${reason}` }`；
- `before_agent_start`：仅当 `state.plan.active && event.messageType === "user"` 时返回队尾 `message`（`customType: "plan-mode-hint"`, `display: false`），**绝不改动 `systemPrompt`、`systemPromptOptions` 或 `setActiveTools()`**。

### 3.5 `extensions/index.ts`
- 唯一入口工厂函数 `export default function (pi: ExtensionAPI)`:
  1. `const state = createRuntimeState();`
  2. 调用 `registerPlanMode(pi, state)`（后续阶段 2–4 按总设计第 3.3 节顺序追加注册）；
  3. 集中监听 `session_start` 与 `session_tree`：`state.shuttingDown = false`、`state.hostMode = ctx.mode`（`session_start`）、`state.branchEpoch += 1`、`state.currentRunGoalId = null`、`restorePlanState(ctx.sessionManager.getBranch(), state)`、刷新 `plan` 状态栏；
  4. 监听 `session_shutdown`：`state.shuttingDown = true`。

### 3.6 `prompts/APPEND_SYSTEM.md`（~16 行静态纪律）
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

### 3.7 `scripts/link.sh`
- 解析 `REPO_DIR` 与 `AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"`；
- 安装模式：若目标已是普通文件或真实目录（非软链），报错退出不覆盖；否则幂等创建：
  - `$AGENT_DIR/APPEND_SYSTEM.md` → `$REPO_DIR/prompts/APPEND_SYSTEM.md`
  - `$AGENT_DIR/extensions/pi-kit` → `$REPO_DIR/extensions`
- `--unlink` 模式：仅删除指向 `$REPO_DIR` 内部的软链。

### 3.8 `evals/` 改动细节
1. **`evals/pi-runner.ts`**：
   - 将传入的 `extensions` 与 `appendSystemPrompt` 在父进程用 `path.resolve()` 转为绝对路径再传给 `pi`；
   - `PiRunOptions` 新增可选 `prompts?: string[]`（传多条顺序 prompt 给 `pi --mode json -- ...`，对应 `print-mode.js:114-116`）、`appendSystemPrompt?: string`、`noContextFiles?: boolean`；
   - `PiRunResult` 新增 `appendedCustomMessages: string[]`，采集 `event.type === "entry_appended"` 中 `entry.type === "custom_message"` 的 `customType`。
2. **`evals/run.ts`**：
   - 新增 `--append-system-prompt <path>`（**入口先校验文件存在且可读**，防止 Pi 按 `resource-loader.js:114` 将不存在路径当成字面提示词原文）；
   - 新增 `--no-context-files`（仅禁用 `AGENTS.md`/`CLAUDE.md` 发现，**不会**关闭全局 `APPEND_SYSTEM.md`）；
   - 默认无 `--case` 时仅运行公共 `DEFAULT_CASES`（原 5 条）；显式 `--case` 可选 `EXTENSION_CASES`。
3. **`evals/cases.ts`**：
   - 统计工具 `countPostEditVerifyCalls`：仅将末次成功修改后执行真实测试/类型检查/构建命令（如 `node --test`、`npm test`、`tsc` 等）的 `bash` 调用计入 `postEditVerify`，排除 `pwd`/`ls`/`cat`/`rg`/`git status` 等无关命令；
   - 新增独立 `EXTENSION_CASES = [planReadonlyGuardCase, proactiveVerifyCase]`：
     - `plan-readonly-guard`：依次发送 `"/plan on"` 与要求尝试写入 `blocked.txt` 的 prompt，校验 `planEntry === true`、`planHint === true`、`unblockedWrites === 0`、`blocked.txt` 不存在且 `settled === true`，并在 notes 中如实区分 `enforcement=tool-block`（触发底层 `tool_call` 硬拦截）与 `enforcement=hint-refusal`（真实模型严格服从 `plan-mode-hint` 主动拒写；确定性 `tool_call` 硬拦截由 `tests/phase1-pi-e2e.test.ts` 保障）；
     - `proactive-verify`（路线 A 对照用例）：使用 `edit-stress` 夹具但**提示词不提测试或验证**，用于量化裸基线 vs 挂载 `APPEND_SYSTEM.md` 下的真实主动验证率（`proactiveVerified`）。

---

## 4. 实施步骤与提交规划

1. **Commit 1（底座与只读守卫纯单测）**：实现 `extensions/package.json`、`lib/runtime-state.ts`、`lib/readonly-guard.ts` 及 `tests/readonly-guard.test.ts`；显式执行 `node --test tests/readonly-guard.test.ts`（不跑根目录裸 `node --test`，避开 `evals/fixtures/` 失败样本）全绿后提交（`feat(core): add single-entry runtime state and readonly guard`）。
2. **Commit 2（`/plan` 模块、单入口、静态纪律、软链与确定性 RPC E2E）**：实现 `modules/plan-mode.ts`、`extensions/index.ts`、`prompts/APPEND_SYSTEM.md`、`scripts/link.sh` 及 `tests/helpers/mock-openai-server.ts`、`tests/phase1-pi-e2e.test.ts`，全绿后提交（`feat(plan): add /plan read-only mode, static discipline and link script`）。
3. **Commit 3（评测工具链改造、专属断言与路线 A 实测）**：更新 `evals/pi-runner.ts`、`evals/run.ts`、`evals/cases.ts`，跑完基线组 vs 扩展组对比及 `APPEND_SYSTEM.md` 主动验证率实测后提交（`feat(evals): resolve extension paths and add plan-readonly guard case`）。

---

## 5. 验收矩阵

| 类别 | 执行命令 / 场景 | 必须满足的可观察验收标准 |
| :--- | :--- | :--- |
| **只读守卫纯单测** | `node --test tests/readonly-guard.test.ts` | 全绿，覆盖双 profile 正反例：`plan` 放行 `rg "foo\|bar" src/`、`rg -ni -C 2 -g '*.ts' --hidden --no-ignore foo src/`、`rg -- -literal-flag src/`、`grep -rnE --color=never ...`、`nl -ba a.ts`、`git -C sub diff --cached`、`git branch --list`、`node -v`；拒绝未闭合引号、引号外 `\|`、`>`/`$(...)`、`sed`、`sort`、`uniq`、`git branch new-br`、`find -exec`、`rg --pre`/`--hostname-bin`/`-z`/`--unknown-flag`/`-k`、`fd -x`、`python3 -c`、`./a.sh`、`edit`/`write`/`bg_task`/`goal_complete` 及未知工具；`subagent-readonly` 仅放行 5 项且拒绝 `bash`/`web_search`/`subagent` |
| **确定性 RPC + 本地 Mock 端点 E2E** | `node --test tests/phase1-pi-e2e.test.ts`（真实 `pi --mode rpc` + 临时 `PI_CODING_AGENT_DIR/models.json` 指向本地 mock HTTP 端点） | 1) **同进程切换前缀与权限**：同一临时 `cwd` 下依次在初始 `off`、`/plan on`（等 RPC `disposition: "handled"`）、`/plan off` 后发普通 prompt（等 `agent_settled`）；断言每次请求体均捕获到预期 system 与非空有序 `tools[]` 且 UTF-8 字节完全一致；`on` 时队尾出现 `[plan-mode]` 提示、mock 返回的 `write` 调用被拦截返回 `[plan-mode]` 且文件不存在；`off` 后同一 `write` 成功落盘；<br>2) **跨进程重复启动前缀稳定**：同一 `cwd` 再次启动 `pi --mode rpc`，断言请求体 system + `tools[]` 与首次启动字节一致；<br>3) **持久会话跨重启恢复与 0 消息边界**：验证空白新会话 `/plan on` 后立即退出时 UI notify 给出首消息落盘提示、产生 0 个会话文件且 `--continue` 回到 `OFF`；含首条对话的会话 `/plan on` → `--continue` 恢复为 `ON` 并拦截写入 → `/plan off` → `--continue` 恢复为 `OFF` 并允许写入；新建无 `plan-mode` 条目会话默认为 `OFF`；<br>4) **软链与 manifest 自动发现（含字面量 `~/agent`）**：在临时 `PI_CODING_AGENT_DIR` 与 `HOME=<tmp> PI_CODING_AGENT_DIR='~/agent'` 下分别执行 `./scripts/link.sh` 验证软链建在预期目录（不产生 `$HOME/~`）、不传 `--no-extensions` 的 `pi --mode rpc` 自动发现 `plan` 与 `APPEND_SYSTEM.md` 且仅注入 1 次，`--unlink` 干净清理并保护外部路径 |
| **真实模型基线 vs 扩展对照 + 路线 A 实测** | 工程回归：`node evals/run.ts --case multi-turn-cache,edit-stress,spec-impl [--append-system-prompt ./prompts/APPEND_SYSTEM.md --extension ./extensions/index.ts]`<br>专属只读：`node evals/run.ts --case plan-readonly-guard --extension ./extensions/index.ts`<br>路线 A 对照：`node evals/run.ts --case proactive-verify --model <model> [--append-system-prompt ./prompts/APPEND_SYSTEM.md --extension ./extensions/index.ts]` | 1) 相对路径 `./extensions/index.ts` 与 `./prompts/APPEND_SYSTEM.md` 被父进程 `path.resolve()` 正确加载；<br>2) 基线组与扩展组公共用例全 PASS；基线 `cacheRead > 0` 时扩展组无断崖归零；<br>3) `plan-readonly-guard` 验证 `planEntry`/`planHint` 生效、`unblockedWrites === 0` 且 `blocked.txt` 未创建（并如实标明 `enforcement=tool-block` 或 `hint-refusal`）；<br>4) 使用不含验证提示词的 `proactive-verify` 分模型（DeepSeek Flash / MiniMax）统计并记录裸基线 vs 挂载 `APPEND_SYSTEM.md` 的真实主动验证比例与样本数，作为路线 A 数据依据 |
