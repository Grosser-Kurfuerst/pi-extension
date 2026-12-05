# 阶段 3 详细实现文档：长耗时 `bash` 异步状态机、完整输出落盘、宿主模式分流与 `verify-gate` 联动

> **上游方案**：[docs/design.md](../design.md)（阶段 3，基准：`pi 1.8.0`、Node `v24.22.2`）

## 1. 阶段目标与边界

### 1.1 本阶段交付
1. 实现零 Pi 运行时依赖的进程组后台任务状态机 `extensions/lib/bg-task-manager.ts`：
   - 分离判定**shell 退出**、**管道结束 / 退出后 100 ms 静默宽限**与**进程组回收（按 `-pid` 存活判定 TERM→KILL 升级）**；
   - 实现从第 1 字节无损落盘的 `FullOutputBuffer`（按 `totalRawBytes` / `totalDecodedBytes` / `totalLines` 触发、背压限流、独占 `0o600`/`wx` 所有权保护、单次跨阈值 chunk 精确写入、慢盘与迟发写盘错误降级）；
   - 定义单一原子的“发布后台任务”提交点，杜绝“快速退出把终态覆写回 `running`”或“通知早于共享状态可见”的竞态；
2. 实现 `extensions/modules/async-bash.ts`：
   - 覆写内置 `bash` 工具（保留 `outputSchema`、`structuredContent`、`constrainedSampling`、`BashToolDetails`、`PI_*` 环境变量、`<agentDir>/bin` 条件前置与 `pi.getSettings()` 中的 `shellPath`/`shellCommandPrefix`，省略 `renderCall`/`renderResult` 继承内置渲染器，显式补齐 `promptSnippet` 与 `promptGuidelines`）；
   - 明确同步 vs 后台模式与参数优先级：`json`/`print`、`/plan` 激活期、以及程序化嵌套调用（`toolCallId.includes("/")` 如 `codemode`）**一律同步跑至终态**；`tui`/`rpc` 下直接模型调用支持 `10s` 默认 yield 自动转后台与显式 `background: true`；
   - 注册 `bg_task({ action: "list" | "tail" | "kill", taskId?, lines? })` 工具、`/tasks` 命令与底栏 `bg:N` 状态；
3. 打通单入口共享 `runtimeState` 下的 `async-bash` × `verify-gate` 联动：统一严格版本语义（缺失启动记录一律为 `undefined`，不得回退 `editRevision`）、增加 `branchEpoch` 隔离 `session_tree` 切树前后归属，先更新终态与 `verifiedRevision` 再发唤醒通知；
4. 更新 `extensions/index.ts` 注册顺序与 `session_shutdown` 清理时序；
5. 交付纯 Node 单测与基于本地 mock 端点的真实 `pi --mode rpc` / `pi --mode json` / `pi -p` 端到端验收测试。

### 1.2 本阶段明确不做
- 不引入 `node-pty` 交互式伪终端；
- 不实现 `/goal` 循环控制（阶段 4），但 `async-bash.ts` 预留 `decideWake` 回调供阶段 4 注入 `goalRunId` 与统一预算判定；
- 不承诺跨 Pi 进程重启恢复后台进程；
- **完整日志采集边界**：保证从 byte 0 到采集结束时刻（shell 退出且管道关闭，或 shell 退出后 100 ms 静默宽限到期）所接收的全部字节完整无损落盘；若子命令主动派生的后台后代在 shell 退出并静默超过 100 ms 后才继续写入，遵循 Pi 原生 `waitForChildProcess` 宽限释放语义，不承诺无限期等待；普通前台长耗时命令只要 shell 未退出，绝不受 100 ms 宽限影响；
- **新增默认 600s 硬超时（有意行为变化）**：内置 `bash` 默认无超时（`bash.js:30`），本阶段按总设计引入默认 `600s` 硬超时（支持 `timeout` 参数与 `PI_BG_MAX_TIMEOUT_SECONDS` 覆写），防无人值守后台命令永久泄漏；
- 延续纯 Node 单测兼容约束：所有文件对 `@earendil-works/pi-coding-agent` 仅用 `import type`，Schema 采用纯 JSON Schema，零运行时 `typebox` / Pi 包依赖。

---

## 2. 文件改动清单

| 文件 | 操作 | 预估行数 | 职责 |
| :--- | :---: | :---: | :--- |
| `extensions/lib/runtime-state.ts` | 修改 | +12 | `RuntimeState` 新增单调递增 `branchEpoch: number`（在 `session_start`/`session_tree` 自增）；`BgTaskSummary` 的 `startedAtRevision` 改为 `number \| undefined`，新增 `branchEpoch: number` 与 `fileError?: string` |
| `extensions/lib/bg-task-manager.ts` | 新增 | ~320 | `FullOutputBuffer`（raw/decoded/line 触发、背压暂停/恢复、唯一 writer 与 `persistNow` 写回调同步、`wx` 所有权与迟发错误标记）、`BgTaskManager`（进程组生命周期、shell 退出 vs 管道宽限 vs `-pid` 存活升级、原子发布提交点、共享单一任务记录、`shutdown` 完整回收） |
| `extensions/modules/async-bash.ts` | 新增 | ~230 | 覆写内置 `bash`（含完整输入 Schema、`outputSchema`、`constrainedSampling`、读取 `pi.getSettings()` 的 `shellPath`/`shellCommandPrefix`、同步/后台优先级分流、`100ms` 节流 `onUpdate`）、注册 `bg_task` 与 `/tasks`、维护共享 `state.bgTasks`、终态回写与紧凑唤醒通知 |
| `extensions/modules/verify-gate.ts` | 修改 | +18 | `agent_before_settle` 校验后台验证任务须满足 `branchEpoch === state.branchEpoch && startedAtRevision !== undefined && startedAtRevision === state.verify.editRevision`；补全失败/过期后台验证提示文案 |
| `extensions/index.ts` | 修改 | +25 | 在 `plan-mode` 与 `subagent` 之间注册 `registerAsyncBash(pi, state)`；`session_start`/`session_tree` 推进 `branchEpoch` 并刷新 `bg:N` 状态栏；`session_shutdown` 先置 `state.shuttingDown = true`，再 `await bgManager.shutdown()` |
| `tests/bg-task-manager.test.ts` | 新增 | ~260 | 纯 Node 单测：全量字节哈希双路径验收（路径 A 前台跨阈值、路径 B 先打少量开头→转后台→再刷 >60KB）、跨 chunk 多字节 UTF-8、慢盘背压与 `persistNow` 交接、快速退出与 `persistNow` 竞态、`wx` 冲突不删他人文件、迟发写盘错误切 `fileError`、shell 早退但同组后代存活的 `TERM→KILL` 升级、静默后代 100ms 宽限与活跃后代持续读取、`kill` 幂等与 `shutdown` 清理 |
| `tests/async-bash-e2e.test.ts` | 新增 | ~280 | 真实 `pi` + 本地 mock 端点 E2E：1) `pi --mode rpc` 长驻后台（少量开头→转后台→后继大输出→空闲唤醒 & 流式 `followUp` 排队→哈希核对开头标记→`bg_task` 操作→带仍在运行任务时关闭 stdin 验证进程组与日志回收）；2) `pi --mode json` 与 `pi -p` 一次性同步跑至终态、验证真实工具事件与同步截断开头恢复；3) `PI_*` 环境变量（含 `--no-session` 清除继承 `PI_SESSION_FILE`）、非零退出 `structuredContent` 与 `isError`；4) 单入口 `async-bash` × `verify-gate` 严格时序联动（正例进入并离开 `running`、失败、rev-1 先完成于 rev-2 首次收尾的过期验证、无关后台任务、`session_tree` 切树不驱动新分支）；5) 阶段 3 版本的 `/plan on` 拦截写 bash、`bg_task` 被拒、允许的只读 bash 在 `/plan` 下强制同步、切换前后系统前缀与工具声明字节一致 |

---

## 3. 详细模块与接口设计

### 3.1 `extensions/lib/runtime-state.ts` 扩展字段

```ts
export interface BgTaskSummary {
  id: string;
  command: string;
  status: "running" | "completed" | "failed" | "cancelled" | "timed_out";
  isVerification: boolean;
  /** 仅当 tool_call 捕获到有效起始版本时才有值；缺失时为 undefined，既不压制 gate 也不推进 verifiedRevision */
  startedAtRevision: number | undefined;
  /** 启动时所属会话分支代次；切树（session_tree）后旧代次任务不再回写新分支验证也不自动唤醒新分支 */
  branchEpoch: number;
  goalRunId?: string;
  logPath: string;
  fileError?: string;
  exitCode?: number | null;
}

export interface RuntimeState {
  shuttingDown: boolean;
  /** 每次 session_start / session_tree 单调自增，用于界定后台任务归属分支 */
  branchEpoch: number;
  plan: { active: boolean };
  verify: { ... };
  goal: { ... };
  bgTasks: Map<string, BgTaskSummary>;
}
```

### 3.2 `extensions/lib/bg-task-manager.ts`

#### 3.2.1 核心常量与配置解析
- `DEFAULT_SYNC_MAX_LINES = 2000`、`DEFAULT_SYNC_MAX_BYTES = 50 * 1024`（对齐 `dist/core/tools/truncate.js`）；
- `STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024`（1 MiB，对齐 `dist/core/tools/bash.js:14`）；
- `DEFAULT_WAKE_PREVIEW_LINES = 30`、`DEFAULT_WAKE_PREVIEW_BYTES = 4 * 1024`（注入 `user` 角色自定义唤醒消息的紧凑摘要，避免大段原始日志污染上下文；按需通过 `bg_task(tail)` 或 `read(logPath)` 查阅更多内容）；
- `DEFAULT_YIELD_SECONDS = 10`（可由 `PI_BG_YIELD_SECONDS` 覆写，须为有限正数）；
- `DEFAULT_MAX_TIMEOUT_SECONDS = 600`（可由 `PI_BG_MAX_TIMEOUT_SECONDS` 覆写，须为有限正数且 `<= 2_147_483.647`）；
- `EXIT_STDIO_GRACE_MS = 100`（对齐 `dist/utils/child-process.js:3`）。

#### 3.2.2 `FullOutputBuffer`（字节精确落盘 + 背压 + 所有权安全）

```ts
export interface TailSnapshot {
  content: string;
  truncated: boolean;
  truncatedBy: "lines" | "bytes" | null;
  totalLines: number;
  totalBytes: number;
  outputLines: number;
  outputBytes: number;
  maxLines: number;
  maxBytes: number;
  lastLinePartial: boolean;
  /** 对齐 Pi 原生 TruncationResult (dist/core/tools/truncate.d.ts:29) */
  firstLineExceedsLimit: boolean;
}

export interface PersistedFileState {
  kind: "none" | "saved" | "failed";
  path?: string;
  error?: string;
  /** 仅当底层 fd 成功打开（stream 'open' 触发）时为 true；用于严格界定删除所有权 */
  owned: boolean;
}

export class FullOutputBuffer {
  constructor(options: {
    logPath: string;
    maxLines?: number;          // 默认 2000
    maxBytes?: number;          // 默认 50 * 1024
    onBackpressure?: (paused: boolean) => void;
    onFileError?: (error: string) => void;
    onFileOpened?: (path: string) => void;
  });
  append(chunk: Buffer): void;
  /** 唯一落盘入口：幂等复用同一 writer，将 byte 0 起全部 rawChunks 写入后等待截至调用点的写入回调完成再 resolve */
  persistNow(): Promise<PersistedFileState>;
  getTailSnapshot(maxLines?: number, maxBytes?: number): TailSnapshot;
  readTailLines(lines: number): Promise<string>;
  /** 结束流式解码，必要时落盘，等待 writer 'close' 后返回最终 PersistedFileState（绝不 reject） */
  close(forcePersist?: boolean): Promise<PersistedFileState>;
  /** 读取结构化输出（<= 1 MiB 完整返回，> 1 MiB 按首尾各半 + 省略标记截断，对齐 output-accumulator.js:95-128） */
  readStructuredOutput(maxBytes?: number): Promise<{ content: string; truncated: boolean }>;
  getFileState(): PersistedFileState;
}
```

**三个硬不变量**：
1. **字节顺序与不漏不重**：
   - 同时维护 `totalRawBytes`、`totalDecodedBytes` 与 `totalLines`；触发落盘条件为 `totalRawBytes > maxBytes || totalDecodedBytes > maxBytes || totalLines > maxLines`（对齐 `output-accumulator.js:207`）；
   - 在 `append(chunk)` 中，如果尚未开启 writer：先将 `chunk` 推入 `rawChunks`，随后判断若跨阈值则同步调用 `openWriterAndFlushRawChunks()`——该函数同步创建唯一 `WriteStream(logPath, { mode: 0o600, flags: "wx" })`，将当时 `rawChunks`（已包含全部历史块 + 刚刚跨阈值的当前 `chunk`）按序逐块写入并立即清空 `rawChunks = []`；若 writer 已开启，则直接把当前 `chunk` 写入 writer。保证每块字节按到达顺序写入且**恰好一次**；
   - `persistNow()` 若尚未开启 writer，复用同一个 `openWriterAndFlushRawChunks()`，并向该 writer 挂一个带回调的空屏障写入（或等已入队最后一块的 write callback）——**仅当截至交接点的全部字节已提交给底层 fd（而非仅触发 `open`）且未发生错误时才 resolve**；并发/重复调用 `persistNow()` 复用同一进度 Promise。
2. **慢盘内存背压**：
   - 每次 `stream.write(buf)` 返回 `false` 时触发 `onBackpressure(true)`（暂停子进程 `stdout`/`stderr` 读取）；收到 `stream.once("drain")` 时触发 `onBackpressure(false)`（恢复读取）；硬超时定时器全程不受背压影响。
3. **文件所有权与迟发写盘失败**：
   - `wx` 遇到已存在路径（`EEXIST`）或打开失败时 `owned` 保持 `false`：**绝不**调用 `onFileOpened`（不加入 `createdLogFiles`），**绝不** `rm` 对方文件；
   - 仅在 `stream.once("open")` 触发后置 `owned = true` 并调用 `onFileOpened(logPath)` 登记清理所有权；
   - 若后台任务发布 `logPath` 之后才发生迟发磁盘写错（如 `ENOSPC`），`stream.on("error")` 立即标记 `kind = "failed"`、`error`、清理已打开的半成品文件并回调 `onFileError(error)`，同步清空任务记录的 `logPath` 并写入 `fileError`，使后续 `list`/`tail` 与完成唤醒通知改报写盘失败错误，绝不误报损坏路径为完整日志。

#### 3.2.3 `BgTaskManager` 状态机、原子发布点与进程组回收

```ts
export type BgTaskStatus = "running" | "completed" | "failed" | "cancelled" | "timed_out";

export interface RunBashRequest {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  allowBackground: boolean;     // 仅 tui/rpc 且非 /plan 且非嵌套调用时为 true
  background?: boolean;         // 仅 allowBackground=true 时生效
  yieldSeconds?: number;        // 仅 allowBackground=true 且 !background 时生效
  timeoutSeconds?: number;      // 硬超时，缺省采用 manager 默认 600s
  signal?: AbortSignal;         // 仅在发布到后台之前有效
  onUpdate?: (snapshot: TailSnapshot, fullOutputPath?: string) => void;
  meta: {
    isVerification: boolean;
    startedAtRevision: number | undefined;
    branchEpoch: number;
    goalRunId?: string;
  };
}

export interface BgTaskRecord extends BgTaskSummary {
  cwd: string;
  pid: number | undefined;
  backgrounded: boolean;
  signalCode: NodeJS.Signals | null;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
}
```

**关键时序与边界设计**：
1. **前置检查与启动**：
   - 检查 `req.signal?.aborted` → 访问校验 `await fsAccess(req.cwd)` → **再次检查 `req.signal?.aborted`**（防异步期间已被取消）；
   - `spawn(shell, args, { cwd, env, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] })`；
   - **`spawn` 返回瞬间同步完成三件事**：① 登记受管进程与 `error`/`data`/`exit`/`close` 监听；② 立刻启动 `timeoutSeconds` 硬超时定时器（覆盖整个生命周期，包含 shell 退出后的管道等待期）；③ 创建唯一 `BgTaskRecord`（初始 `status: "running"`）。若触发 `child.once("error", err)`（如自定义 `shellPath` 不存在），立即清理定时器并返回启动失败错误。
2. **分离“正常收尾”与“进程组回收”**：
   - **正常收尾条件**（对齐 `dist/utils/child-process.js:53-105`）：
     - `child.once("exit", (code, sig) => ...)` 仅记录 `shellExited = true`、`shellExitCode = code`、`shellSignal = sig`、`shellExitedAfterMs`，**绝不清掉硬超时定时器**；
     - 若 `stdout` 与 `stderr` 均已 `end`，或 `shellExited` 后经 `EXIT_STDIO_GRACE_MS (100ms)` 无新数据（每来新 `data` 重装该 100ms 定时器），即判定采集结束：销毁残留 stdio 流、清除硬超时定时器、进入终态收尾（`await buffer.close(...)`）；
     - 退出码按 POSIX 折算：`exitCode ?? (signalCode ? 128 + (os.constants.signals[signalCode] ?? 0) : 1)`；
     - 若在 `shellExited` 后因后代持续刷写管道而触发硬超时，保留 `shellExited: { exitCode, afterSeconds }` 诊断（对齐 `bash.js:307-311`）。
   - **受管进程组回收 `terminateProcessGroup(pid, graceMs)`**（用于 `timeout` / `abort` / `kill` / `shutdown`）：
     - 封装 `isProcessGroupAlive(pid)`：POSIX 下通过 `process.kill(-pid, 0)`（成功或 `EPERM` 视为仍存活，`ESRCH` 视为整个进程组已彻底消失；若非组长回退 `process.kill(pid, 0)`）；
     - 先发 `SIGTERM` 至 `-pid`（回退 `pid`），轮询（如每 25ms）直到 `!isProcessGroupAlive(pid)` 或达到 `graceMs`（默认 `2000ms`，`shutdown` 默认 `500ms`）；
     - 若到达 `graceMs` 时 `isProcessGroupAlive(pid)` 仍为真（包括**shell 组长已退出但同组后代仍存活**的场景！），立即向 `-pid` 发 `SIGKILL` 并再短暂确认进程组已死；
     - **严禁以直接子进程的 `close` 作为取消 `SIGKILL` 升级的条件**，确保同组后代绝不遗留。
3. **单一原子发布点（消除“终态被覆写回 `running`”竞态）**：
   - 维护共享的单一 `BgTaskRecord` 引用：扩展层将 `state.bgTasks`（`Map<string, BgTaskSummary>`）直接传给 `BgTaskManager`（或由 `BgTaskManager` 在发布提交点同步写入 `state.bgTasks.set(record.id, record)`），**全系统只有一份任务记录**；
   - 状态转移严格单调：`transitionToTerminal(nextStatus)` 仅在 `record.status === "running"` 时生效，后续任何代码路径都**绝不允许**再将终态改写回 `"running"`；
   - **自动 yield 转后台路径**（`allowBackground && !req.background && yieldSeconds < timeoutSeconds`）：
     - yield 定时器到期后触发 `persistNow()`；
     - **交接提交检查**：等待 `persistNow()` 完成后，检查任务是否已在写盘期间进入终态；
       - 若已进入终态（如写盘期间命令已结束或超时/中止）：**不发布为后台任务**，直接走同步终态返回（避免生成瞬死僵尸任务）；
       - 若仍为 `running`：原子执行发布——解除同步 `signal` 监听、置 `record.backgrounded = true`、同步写入 `state.bgTasks.set(record.id, record)`、触发 `onTaskPublished(record)`、释放挂起的完成门闩（若有）并返回 `{ kind: "backgrounded", task: record, tailPreview }`；
   - **显式 `background: true` 路径**（`allowBackground && req.background`）：
     - **先挂载完成通知门闩**（完成回调在发布提交前不会抢跑派发），同步不挂 `signal` 取消监听，等待 `persistNow()` 刷完初始数据后立即完成发布提交：将 `record`（无论此刻仍是 `running` 还是已极速转为 `completed`/`failed`）以**当前真实状态**写入 `state.bgTasks`、`record.backgrounded = true`，随后立刻解除完成通知门闩（若在写盘期间已结束，此时才会按序派发 `onBackgroundComplete`，确保共享状态始终先于完成通知可见，且绝不把已结束任务改回 `running`）；
   - **同步模式与参数优先级（单一真相）**：
     1. `!allowBackground`（`json`/`print`、`/plan` 激活期、或 `toolCallId.includes("/")` 程序化嵌套调用）→ **始终同步**（忽略 `background` 与 `yieldSeconds`）；
     2. `allowBackground && req.background === true` → **立即走显式后台**（即使 `timeoutSeconds <= yieldSeconds`，该后台任务仍受 `timeoutSeconds` 硬超时约束）；
     3. `allowBackground && !req.background`：若 `timeoutSeconds <= yieldSeconds` 则禁用自动 yield（同步运行直至退出或 `timeoutSeconds` 超时）；否则挂 `yieldSeconds` 自动转后台。
4. **`shutdown()` 完整收敛顺序**：
   - 置 `isShuttingDown = true`（立刻禁止新的 `onBackgroundComplete` 回调）；
   - 并发对所有 `running` 任务执行 `terminateProcessGroup(pid, shutdownKillGraceMs)`，并 **`await Promise.allSettled(allInFlightFinalizations)`**（等待**所有**尚未收尾的任务——包括已经退出但 `FullOutputBuffer` writer 仍在 closing 的任务——彻底完成 `buffer.close()`）；
   - 遍历 `createdLogFiles`（仅包含 `owned === true` 的已打开文件）执行 `rm(path, { force: true })` 并清空集合；
   - 移除 `process` `exit` 的 `killAllRunningSync` 同步兜底监听（避免单测多实例监听器泄漏）。

### 3.3 `extensions/modules/async-bash.ts`

```ts
export interface AsyncBashWakeDecision {
  triggerTurn: boolean;
  extraNote?: string;
}

export interface AsyncBashOptions {
  manager?: BgTaskManager;
  /** 供阶段 4 注入 goalRunId 与统一预算判定；阶段 3 缺省仅在同分支且未关机时返回 { triggerTurn: true } */
  decideWake?: (event: BgTaskCompletionEvent, state: RuntimeState) => AsyncBashWakeDecision;
}

export function registerAsyncBash(
  pi: ExtensionAPI,
  state: RuntimeState,
  options?: AsyncBashOptions,
): { manager: BgTaskManager; refreshStatus: (ctx?: ExtensionContext) => void };
```

**工具 Schema 与原生兼容性**：
1. **完整输入 `parameters`（纯 JSON Schema）**：
   - `command`: `string`（必填）
   - `timeout`: `number`（可选，单位秒，有限正数且 `<= 2_147_483.647`，默认 `600`s）
   - `background`: `boolean`（可选，长驻会话非 `/plan` 下立即转后台运行；一次性模式、`/plan` 或程序化嵌套调用中忽略并同步执行）
   - `yieldSeconds`: `number`（可选，有限正数，覆盖默认 `10`s 自动转后台等待窗口）
2. **输出 Schema 与程序化调用兼容（对齐 `bash.js:40-47, 198` 与 `codemode/execute.js:445`）**：
   - 保留 `constrainedSampling: { type: "json_schema", strict: "prefer" }` 与 `outputSchema`（与原生 `bashOutputSchema` 同构：`{ output, truncated, full_output_path?, full_output_error?, exit_code, wall_time_seconds }`）；
   - **程序化嵌套调用检测**：`const isNestedCall = toolCallId.includes("/")`（已核实 `dist/core/extensions/types.d.ts:298`：`ctx.executeTool()` 固定赋予 `<calling id>/<n>`）。嵌套调用强制 `allowBackground = false`，100% 走同步终态并填充完整 `structuredContent`（含 `exit_code`），确保 `codemode` 等调用方契约零破坏；
   - **同步路径展示上限 vs 结构化上限**：展示文本截断上限 50 KiB / 2000 行（带 `details.fullOutputPath`），`structuredContent.output` 上限 **1 MiB**（如 60 KiB 输出时 `details.fullOutputPath` 有值而 `structuredContent.truncated === false`；> 1 MiB 才做首尾截断并置 `structuredContent.truncated === true`），完全复刻 `bash.js:322-334`；
   - **直接模型调用转后台路径**：不伪造 `exit_code`，不返回 `structuredContent`，在模型与用户均可见的正文 `content` 中清晰输出 `taskId`、`status: running`、`logPath`（或 `fileError`）与简短尾预览，同时设置 `details: { backgrounded: true, taskId, status: "running", logPath, fullOutputPath: logPath || undefined, fullOutputError: fileError }`；
   - **流式 `onUpdate` 节流**：采用 `100ms` 节流间隔（对齐 `BASH_UPDATE_THROTTLE_MS`），避免每个 chunk 刷新 TUI；
   - **省略 `renderCall` / `renderResult`** 以继承内置 shell 渲染器；显式设置 `promptSnippet` 与 `promptGuidelines`。
3. **Shell 与环境变量保真**：
   - 通过公开 API `const settings = pi.getSettings()`（`types.d.ts:1343`）读取用户配置的 `shellPath` 与 `shellCommandPrefix`（若有 `shellCommandPrefix`，拼为 `${prefix}\n${command}`，对齐 `bash.js:200`）；
   - 构造子进程 `env`：先删除 `PI_SESSION_ID`、`PI_SESSION_FILE`、`PI_PROVIDER`、`PI_MODEL`、`PI_REASONING_LEVEL` 五个可能从外部继承的旧值（确保 `--no-session` 时不会遗留父环境的 `PI_SESSION_FILE`），再按 `ctx.sessionManager` / `ctx.model` / `ctx.thinkingLevel` 重建；对 `PATH` 仅在缺失 `<agentDir>/bin` 时前置加入（对齐 `dist/utils/shell.js:201-212`）。
4. **严格的验证起始版本捕获（杜绝回退）**：
   - `const startedAtRevision = state.verify.pendingToolStartRevision.get(toolCallId)`——**不再**使用 `?? state.verify.editRevision` 回退！缺少启动记录时保持 `undefined`，该命令照常执行但永不获得验证通过资格，也不压制 `verify-gate`（与阶段 1 同步路径完全一致）。
5. **后台完成回调（严格先写状态、再发紧凑通知，并按 `branchEpoch` 隔离切树）**：
   - 若 `state.shuttingDown` 为真：直接返回；
   - 任务记录已由 `BgTaskManager` 原地更新为终态（含最新 `logPath` 或迟发 `fileError`）；刷新底栏 `bg:N`；
   - 检查分支归属：`const sameBranch = record.branchEpoch === state.branchEpoch`；
   - **先更新 `verify-gate` 状态**：仅当 `sameBranch && record.status === "completed" && record.isVerification && record.startedAtRevision !== undefined && record.startedAtRevision === state.verify.editRevision` 时，更新 `state.verify.verifiedRevision = Math.max(state.verify.verifiedRevision, record.startedAtRevision)`；
   - **再决定唤醒策略并发送紧凑通知**：
     - 若 `!sameBranch`（该任务是在 `session_tree` 切树前启动的旧分支任务）：**跳过 `pi.sendMessage(...)`**（仅原地更新任务状态供 `/tasks` 与 `bg_task(list/tail)` 查阅，既不唤醒新分支，也不向新分支对话历史注入旧分支消息）；
     - 否则交由 `options?.decideWake ? options.decideWake(event, state) : { triggerTurn: true }`；
     - 构造紧凑自定义消息（`customType: "bg-task-done"`, `display: true`）：正文以 `taskId`、`status`、`exitCode`、`durationMs`、`logPath`（或 `fileError`）、`stale` 标记、最多 30 行 / 4KB 精简尾摘要及可选 `decision.extraNote` 为主（提醒大段输出按需用 `bg_task(tail)` 或 `read(logPath)` 查看），`details` 含完整结构化字段；调用 `pi.sendMessage(msg, { triggerTurn: decision.triggerTurn, deliverAs: "followUp" })`。
   - **已知 Pi 1.8.0 投递语义（`dist/core/agent-session.js:1985-2023`）**：会话空闲时 `triggerTurn: true` 立即启动 `messageType: "custom"` 新 run（不触发阶段 1 的 `user` 重置）；会话流式执行中时 `deliverAs: "followUp"` 排入当前 run 的 follow-up 队列；正在派发 `agent_settled` 时延迟至 settled 后执行。
6. **`bg_task` 工具与 `/tasks` 命令**：
   - `bg_task`：`list` / `tail`（默认 100 行，上限 500 行；若任务存在 `fileError` 明确标出，不伪称旧路径有效）/ `kill`（幂等取消运行中任务，绝不发唤醒通知）；
   - `/tasks`：展示运行中与已结束任务摘要（切树前启动的旧任务仍可在此查阅与终止）。

### 3.4 `extensions/modules/verify-gate.ts` 与 `extensions/index.ts` 联动

1. **`verify-gate.ts` 更新**：
   - `agent_before_settle` 检查是否存在覆盖最新版本的运行中后台验证任务，判定条件收紧为：
     `t.status === "running" && t.isVerification && t.branchEpoch === state.branchEpoch && t.startedAtRevision !== undefined && t.startedAtRevision === state.verify.editRevision`；
   - 提醒文案补充：若存在失败/超时/已过期的后台验证任务，简明指出原因并提示重新运行验证。
2. **`extensions/index.ts` 注册顺序与关闭时序**：
   - 固定顺序：`registerPlanMode(pi, state)` → `registerAsyncBash(pi, state)` → `registerSubagent(pi, state)` → `registerVerifyGate(pi, state)`；
   - `session_start`：`state.shuttingDown = false`、`state.branchEpoch += 1`、`resetVerifyRuntime(state)`、恢复 `plan` 状态、刷新 `plan` 与 `bg-tasks` 状态栏；
   - `session_tree`：`state.branchEpoch += 1`、`resetVerifyRuntime(state)`、恢复目标分支 `plan` 状态、保留 `state.bgTasks`（供 `/tasks` 查阅/终止，但因 `branchEpoch` 不同不再自动驱动新分支）并刷新状态栏；
   - `session_shutdown`：**注意已核实 `dist/core/agent-session-runtime.js:329` 在 runtime dispose 时先 `await session.abort()` 再派发 `session_shutdown`**，扩展收到 `session_shutdown` 后立即置 `state.shuttingDown = true` → `await asyncBash.manager.shutdown()` → 清空 `state.bgTasks` 与 `pendingToolStartRevision`。

---

## 4. 实施步骤与提交规划

1. **Commit 1（状态机底座、完整日志与纯 Node 单测）**：
   - 更新 `extensions/lib/runtime-state.ts`；新增 `extensions/lib/bg-task-manager.ts` 与 `tests/bg-task-manager.test.ts`；
   - 运行 `node --test tests/bg-task-manager.test.ts`（覆盖字节哈希双路径、背压、快速退出竞态、`wx` 所有权、迟发写错、同组后代存活升级与 `shutdown` 回收）全绿后提交（`feat(async-bash): add FullOutputBuffer and process-group BgTaskManager`）。
2. **Commit 2（`async-bash` 模块、单入口接入、`verify-gate` 联动与双模式 E2E）**：
   - 新增 `extensions/modules/async-bash.ts`、`tests/async-bash-e2e.test.ts`；更新 `extensions/index.ts`、`extensions/modules/verify-gate.ts`；
   - 显式运行阶段 1 + 阶段 2 + 阶段 3 全部单测与 E2E 测试全绿后提交（`feat(async-bash): override bash with mode split, bg_task and verify-gate linkage`）。

---

## 5. 验收矩阵

| 类别 | 执行命令 / 场景 | 必须满足的可观察验收标准 |
| :--- | :--- | :--- |
| **`FullOutputBuffer` 与 `BgTaskManager` 纯单测** | `node --test tests/bg-task-manager.test.ts` | 1) **双路径字节完整哈希验收（防假绿）**：生成含跨 chunk 多字节 UTF-8 与 `HEAD_MARKER` 的确定字节流：<br>   - 路径 A（前台同步跨 50 KiB）：返回尾预览 + `fullOutputPath`（`0o600`），核对磁盘文件**总字节数与 SHA-256 哈希完全等于原始输出**，且 `structuredContent.output` 在 60 KiB 时 `truncated === false`、在 >1 MiB 时首尾截断；<br>   - 路径 B（**先输出少量 <5 KiB 含 `HEAD_MARKER` 的数据，超 yield 转后台后再输出 >60 KiB**）：证明 `persistNow()` 正确将历史 `rawChunks` 刷盘；交接返回瞬间文件已含 `HEAD_MARKER`；结束后核对磁盘文件**总字节数与 SHA-256 哈希完全一致**；<br>2) **慢盘、背压与快速退出竞态**：通过可控写入延迟覆盖：① 慢盘写入触发 `write() === false` 背压暂停/恢复且无丢字节；② 在 `persistNow()` 延迟期间子进程立刻退出，断言任务绝不被覆写回 `running`，共享状态先于完成通知可见；③ 显式 `background: true` + `timeout <= yieldSeconds` 仍走后台并按短 `timeout` 超时；④ 自动 yield + `timeout <= yieldSeconds` 走同步超时；<br>3) **文件所有权与迟发写盘失败**：预先在目标路径放他人文件模拟 `wx` 冲突，断言不登记且不删除对方文件；模拟运行中后期写错（`ENOSPC`），断言任务记录与完成通知切换为 `fileError` 不再宣称旧路径完整；<br>4) **进程组与管道边界**：① 单独测“shell 组长先退出、同组后代仍存活且静默”：`100ms` 静默宽限释放正常等待；而触发 `kill`/`timeout`/`shutdown` 时按 `-pid` 存活检测升级 `SIGKILL` 杀死同组后代（`process.kill(-pgid, 0)` 报 `ESRCH`）；② 同组后代每 40ms 持续输出时完整读到所有输出；③ `kill` 幂等且不发完成通知；④ `shutdown()` 等待已退出但仍在关闭流的文件后统一删除全部自建日志 |
| **宿主双模式真实 `pi` E2E（全部通过 mock 模型发出 `bash` 工具调用，不走 RPC `user_bash`）** | `node --test tests/async-bash-e2e.test.ts`（加载 `extensions/index.ts`，`PI_BG_YIELD_SECONDS=1`） | 1) **长驻 `pi --mode rpc` 空闲唤醒 + 流式排队**：<br>   - 空闲唤醒：mock 调 `bash` 先打少量 `HEAD_MARKER_RPC` → sleep 1.5s 转后台 → 再输出 >60 KiB 退出 0；首轮返回 `taskId`/`logPath` 后 `agent_settled`；结束后自动唤醒新 run，mock 调 `read(logPath)` 取回 `HEAD_MARKER_RPC`；<br>   - 流式排队：在当前 run 仍在执行另一工具时有后台任务结束，验证通过 `followUp` 排队送达且不丢失；<br>   - 独立测试 `bg_task(list/tail/kill)` 与后台硬超时；<br>   - **带运行中任务的 EOF 关闭**：留一个仍在运行且有后代的后台任务，关闭 RPC stdin 触发关闭，从宿主外验证进程组已死且日志文件已删；<br>2) **一次性 `pi --mode json` 与 `pi -p` 同步验收**：<br>   - `pi --mode json`：执行持续 2.5s（超 `PI_BG_YIELD_SECONDS=1`）且输出 `HEAD_MARKER_JSON` + >60 KiB 的命令（含一次显式 `background: true`），从 JSON 事件流核对 `tool_execution_end` 拿到最终输出与 `fullOutputPath`（未转后台），次轮 `read(fullOutputPath)` 取回 `HEAD_MARKER_JSON` 后正常退出，退出后无残留进程与日志；<br>   - `pi -p`：执行超 yield 命令并校验最终 stdout 包含命令最终输出（不仅看退出码 0）；<br>3) **原生契约保真**：同步非零退出返回 `isError: true` 且 `structuredContent.exit_code === 7`；嵌套调用 `toolCallId` 含 `/` 强制同步并保留 `structuredContent`；`--no-session` 下清除继承的 `PI_SESSION_FILE`；验证 `settings.json` 的 `shellCommandPrefix` 生效 |
| **真实单入口 `async-bash` × `verify-gate` 严格时序联动验收** | 包含在 `node --test tests/async-bash-e2e.test.ts`（真实 `pi --mode rpc` 加载 `extensions/index.ts`） | 1) **正例（观测进入并离开 `running`）**：`edit` → 后台 `node --test`（验证确实先进入 `bgTasks` 的 `running`，首轮 settle 零提醒，随后收到 `bg-task-done` 离开 `running` 并推进 `verifiedRevision`，次轮收尾零提醒）；<br>2) **后台测试失败**：`edit` → 后台 `node --test` 退出 1 → 唤醒后直接收尾 → 断言 `bg-task-done` 报 `failed` 且 `verify-gate-reminder === 1`；<br>3) **过期验证严格时序（防假绿）**：`edit`（rev 1）→ 启动后台 `node --test`（绑定 `startedAtRevision = 1`）→ 趁运行中再次 `edit`（rev 2）并**由 mock 保持阻塞/等待直到 rev 1 的 `bg-task-done`（`exitCode=0, stale=true`）到达之后**再尝试首次收尾，断言事件先后顺序为 `rev-1 bg-task-done(stale=true)` → `verify-gate-reminder === 1`；<br>4) **无关后台任务**：`edit` → 后台 `sleep 2 && echo ok` 完成唤醒后再尝试收尾 → 断言 `verify-gate-reminder === 1`；<br>5) **缺失启动记录与 `session_tree`**：单测验证缺 `pendingToolStartRevision` 的后台命令既不压制 gate 也不推进 `verifiedRevision`；验证切树前启动的任务在 `session_tree` 后不自动唤醒新分支也不回写新分支验证 |
| **阶段 3 视角 `/plan` 与全回归** | `node --test tests/readonly-guard.test.ts tests/verify-rules.test.ts tests/verify-gate.test.ts tests/phase1-pi-e2e.test.ts tests/git-read.test.ts tests/subagent.test.ts tests/phase2-subagent-e2e.test.ts tests/bg-task-manager.test.ts tests/async-bash-e2e.test.ts` | 全部通过；**在阶段 3 覆写 `bash` + 新增 `bg_task` 后的版本上**重新验证：`/plan on` 拦截写 bash、拒绝 `bg_task`、允许的只读 bash 强制同步执行不转后台，且 `/plan off → on → off` 前后系统前缀与声明工具列表字节完全一致 |
