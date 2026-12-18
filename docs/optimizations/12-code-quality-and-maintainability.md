# 优化 12 · 整体代码质量与可维护性优化

> **状态**：待实施（`12a`–`12e` 均未开始）
> **适用基准**：`0029fe5`（Node `v24.22.2` 原生剥离类型执行 `.ts`、TypeScript `5.9.3`、仓库内 `@earendil-works/pi-coding-agent` `1.8.0` / 本机 Pi `1.10.0`）
> **来源评审**：[docs/code-quality-review.md](../code-quality-review.md)（评审基线 `075aebb`）
> **归属说明**：在项目进入相对稳定维护期、且[阶段 6](../phases/phase-6.md)暂缓前，基于已完成的全仓代码评审做一次有边界的集中整理（1 个已实证运行时缺陷 + 4 项结构/去重优化），完成后停止主动重构；按仓库约定归入 `docs/optimizations/`。

---

## 1. 背景、目标与边界

优化 11（静态类型检查）完成后，全仓 `extensions/`（24 文件，9,173 行）、`tests/`（14 文件，13,083 行）与 `evals/`（排除 fixtures 后 6 文件，4,225 行）已实现 `tsc --noEmit` 零错误与 144/144 测试通过。本次优化聚焦**已确认的高价值问题与后续扩展摩擦点**（包括未来恢复阶段 6 以及接入更多 WebSearch 后端）：

1. **修复运行时对象滞留（`12a`）**：解除已完成后台任务历史记录对 `runBash` 运行时闭包与 `FullOutputBuffer` 回调的持有。
2. **消除 E2E RPC 测试客户端重复（`12b`）**：合并 4 份 `RpcPiClient` 及重复消息提取函数，并清理 3 处未使用测试声明。
3. **拆分后台 Bash 输出缓冲（`12c`）**：将 `FullOutputBuffer` 及日志/截断辅助函数纯搬运至 `extensions/lib/bash-output-buffer.ts`，降低 `bg-task-manager.ts` 阅读与维护体量。
4. **收口 Goal / TUI / Subagent 隐性耦合（`12d`）**：集中 Goal `running`/`exhausted` 状态更新、共享用户停止原因常量、统一只读工具白名单单一来源、移除仅测试调用的 `shouldEmitCompletionBell`。
5. **抽离 WebSearch 公共层（`12e`）**：新建 `extensions/lib/web-search-common.ts`，消除 `exa-search.ts` 对 `deepseek-search.ts` 的反向依赖以及后端与路由之间的循环类型导入，为后续接入多个搜索后端铺平结构。

### 1.1 明确不做（Non-Goals）

**以下 3 项评审中的微末小项已确认收益为零或反增复杂度，本次明确跳过：**

- **不消除 WebSearch 重复参数校验**：`runWebSearch` 与各后端（`runDeepSeekSearch` / `runExaSearch`）均继续调用 `validateWebSearchInput`。为省一次微秒级字符串校验而额外引入“内部已校验入口”或 `alreadyValidated` 标记反而增加复杂度。
- **不改动 Promise / 子进程 `settled` 幂等标记**：保持 [extensions/lib/bg-task-manager.ts:694-703](../../extensions/lib/bg-task-manager.ts#L694-L703)、[extensions/lib/bg-task-manager.ts:1291-1308](../../extensions/lib/bg-task-manager.ts#L1291-L1308) 与 [extensions/modules/subagent.ts:364-370](../../extensions/modules/subagent.ts#L364-L370) 原样（均为 2–3 行常规幂等保护，避免在搬运或整理中引入竞态风险）。
- **不改动 `web-fetch.ts` 空响应检查**：保持 [extensions/lib/web-fetch.ts:711-713](../../extensions/lib/web-fetch.ts#L711-L713) 原样（3 行防空检查，无功能收益且与本轮其余模块无关）。

**以下 4 项大型重构维持暂缓：**

- 不重写 `runBash` 进程状态机或改变现有竞态处理逻辑。
- 不引入状态机库、事件总线、依赖注入容器或通用 Widget 管理器。
- 不拆分现有大型测试文件（如 `tests/tui-ui.test.ts`）。
- 不消除工具 Schema 中存量的 `as any`。

### 1.2 全局实现约束

- **零行为变化（除 `12a` GC 释放外）**：不新增工具、不新增用户配置、不新增运行时或开发依赖、不改变任何工具参数、输出格式、日志文件名、错误语义或持久化字符串（例如 `"stopped by user"`）。
- **不提前实现阶段 6 接口**：不新增 `bridgeTaskId`、`bridge/` 目录或任何阶段 6 字段。
- **保留所有安全与竞态防护**：包括 [extensions/lib/web-fetch.ts:662](../../extensions/lib/web-fetch.ts#L662) 逐跳地址校验、[extensions/lib/bg-task-manager.ts:1378](../../extensions/lib/bg-task-manager.ts#L1378) `finalizePromise` 幂等收尾、[extensions/lib/goal-state.ts:166](../../extensions/lib/goal-state.ts#L166) 分支隔离与唤醒预算保护、以及 [extensions/modules/compact-tools.ts:369](../../extensions/modules/compact-tools.ts#L369) 原生 Shell 渲染器定时器清理。
- **Node 24 类型剥离兼容**：严格遵守 [tsconfig.json](../../tsconfig.json) 的 `strict`、`erasableSyntaxOnly`、`verbatimModuleSyntax`——仅用于类型的导入/导出必须使用 `import type` / `export type`，禁止 `enum`、构造函数参数属性、`as any`、`@ts-ignore` / `@ts-expect-error`。
- **直接更新导入，不留冗余中转 re-export**：`12c` / `12d` / `12e` 迁移符号后，直接更新引用方导入路径（本仓引用点均仅有 1–3 个文件），保持单一定义来源。
- **逐阶段独立提交**：每个阶段独立实施、验证并提交（Conventional Commits）；`git add` 显式列出文件，禁止 `git add -A`；不执行 `git push`。

---

## 2. 改动规模预估与目标依赖结构

### 2.1 分阶段规模预估

| 阶段 | 新增文件 | 修改文件数 | 实质代码改动 | 纯机械迁移 | 测试行净变化 | 风险 |
| :--- | :--- | ---: | :--- | :--- | :--- | :--- |
| **12a · 后台任务资源释放** | 0 | 2 | 生产 ~25–45 行 | 0 | +80～120 行（GC 回归） | 中（涉及并发收尾） |
| **12b · RPC 客户端去重** | `tests/helpers/rpc-pi-client.ts` | 6 | 生产 0 行 | 0 | 净减 ~350–450 行 | 低 |
| **12c · 拆分输出缓冲** | `extensions/lib/bash-output-buffer.ts` | 3 | 生产 ~15–25 行（导入） | ~650–700 行 | 0（仅改导入） | 低 |
| **12d · Goal/TUI/Subagent** | 0 | 7 | 生产 ~35–60 行 | ~2 行 | ~±15 行 | 低至中 |
| **12e · WebSearch 公共层** | `extensions/lib/web-search-common.ts` | 7 | 生产 ~25–40 行（导入） | ~100–120 行 | 0（仅改导入） | 低 |
| **合计** | **3（2 生产 + 1 测试）** | — | **生产 ~100–170 行** | **~750–820 行** | **净减 ~250–350 行** | — |

*(说明：[package.json:14-18](../../package.json#L14-L18) 的 `files` 已整目录包含 `extensions`，[tsconfig.json](../../tsconfig.json) 的 `include` 已包含 `extensions/**/*.ts` 与 `tests/**/*.ts`，因此 3 个新增文件会自动纳入类型检查与发布包，无需修改 `package.json` 或 `tsconfig.json`。)*

### 2.2 拆分后的模块依赖（严格无环 DAG）

```mermaid
flowchart LR
  subgraph Bash["异步 Bash（12c 后）"]
    BOB["bash-output-buffer.ts"] --> BTM["bg-task-manager.ts"]
    RS["runtime-state.ts"] --> BTM
    BOB --> AB["modules/async-bash.ts"]
    BTM --> AB
  end

  subgraph Search["WebSearch（12e 后）"]
    WT["web-text.ts"] --> WSC["web-search-common.ts"]
    WT --> DS["deepseek-search.ts"]
    WT --> ES["exa-search.ts"]
    WSC --> DS
    WSC --> ES
    DS --> WSR["web-search-router.ts"]
    ES --> WSR
    WSC --> WSR
    WSR --> MWS["modules/web-search.ts"]
    WSC --> MWS
  end
```

---

## 3. 阶段 12a · 后台任务资源释放（P1）

### 3.1 目标与实现需求

解决 [docs/code-quality-review.md](../code-quality-review.md) 第 3 节实证的问题：后台任务结束后，历史表 `this.tasks` 仍持有完整 `ManagedTaskHandle`（含 `cancelAndKill` / `getFinalizePromise`），且 `FullOutputBuffer` 仍持有 `runBash` 作用域内的 3 个回调（`onBackpressure`、`onFileError`、`onFileOpened`）。由于 V8 共享外层函数闭包上下文，只要其中任一引用存活，整份 `req`、`env` 副本、`signal`、`onUpdate` 与 `child` 都无法回收。

同时必须保持：
- 跨分支历史查询（`listTasks` / `getTask`）；
- `tailTask`（含磁盘读取失败时的有界内存尾部回退）；
- `killTask` 幂等性与正在收尾期间的等待语义；
- 写盘失败路径（`handleWriterFailure`）与快速退出（`persistNow` 期间退出）路径同样释放引用；
- `shutdown()` 清理语义不变。

### 3.2 具体改动点

1. **[extensions/lib/bg-task-manager.ts:374-376](../../extensions/lib/bg-task-manager.ts#L374-L376)**：
   - 将 `onBackpressure`、`onFileError`、`onFileOpened` 三个字段的 `readonly` 修饰符去掉，以便关闭后置 `undefined`。
2. **[extensions/lib/bg-task-manager.ts:576-603](../../extensions/lib/bg-task-manager.ts#L576-L603)**（`FullOutputBuffer.close`）：
   - 用 `try { ... } finally { ... }` 包裹现有 `close()` 主体，在 `finally` 中统一清空：
     ```ts
     this.writerClosePromise = null;
     this.onBackpressure = undefined;
     this.onFileError = undefined;
     this.onFileOpened = undefined;
     ```
   - **关键原因**：`handleWriterFailure`（[730 行](../../extensions/lib/bg-task-manager.ts#L730)）会提前把 `this.writer = null`，但未清空 `this.writerClosePromise`。放到 `finally`（而非 `if (this.writer)` 分支内）可同时覆盖正常关闭、未落盘关闭和写盘失败三条路径。
   - **不清空** `this.createStream`（它是 `BgTaskManager` 实例级选项，非单次 `runBash` 闭包）和有界内存尾部 `tailText`（`tailTask` 失败回退仍需使用）。
3. **[extensions/lib/bg-task-manager.ts:1056-1080](../../extensions/lib/bg-task-manager.ts#L1056-L1080)**：
   - 拆分历史条目类型与运行中句柄类型：
     ```ts
     interface TaskHistoryEntry {
       record: BgTaskRecord;
       buffer: FullOutputBuffer;
     }

     interface ManagedTaskHandle extends TaskHistoryEntry {
       cancelAndKill: (graceMs?: number, suppressNotification?: boolean) => Promise<void>;
       getFinalizePromise: () => Promise<void> | null;
     }
     ```
   - 将 `private readonly tasks` 的类型改为 `new Map<string, TaskHistoryEntry>()`；`this.activeRuns` 保持 `new Map<string, ManagedTaskHandle>()`。
4. **[extensions/lib/bg-task-manager.ts:1642](../../extensions/lib/bg-task-manager.ts#L1642)**（`publishBackgroundedTask`）：
   - 将 `this.tasks.set(record.id, handle);` 改为 `this.tasks.set(record.id, { record, buffer });`。
5. **[extensions/lib/bg-task-manager.ts:1144-1164](../../extensions/lib/bg-task-manager.ts#L1144-L1164)**（`killTask`）：
   - 从 `this.tasks.get(taskId)` 读取 `entry`；当 `entry.record.status === "running"` 时，从 `this.activeRuns.get(taskId)` 获取运行中句柄 `active` 并沿用原有 `getFinalizePromise()` / `cancelAndKill()` 逻辑；若 `entry.record.status !== "running" || !active`，直接返回 `{ ok: true, alreadyFinished: true, task: entry.record }`。
   - **竞态核对**：`activeRuns.set`（[1606 行](../../extensions/lib/bg-task-manager.ts#L1606)）早于 `publishBackgroundedTask`（[1642 行](../../extensions/lib/bg-task-manager.ts#L1642)）；`activeRuns.delete`（[1429 行](../../extensions/lib/bg-task-manager.ts#L1429)）严格晚于 `transitionToTerminal`（[1415 行](../../extensions/lib/bg-task-manager.ts#L1415)），两者之间无 `await`。
6. **[tests/bg-task-manager.test.ts](../../tests/bg-task-manager.test.ts)**：
   - 参考 [tests/tui-ui.test.ts:1406-1470](../../tests/tui-ui.test.ts#L1406-L1470) 的独立 `--expose-gc` 子进程模式，新增回归测试：
     - 创建长期存活的 `BgTaskManager`，日志写入临时目录（`finally` 中 `shutdown()` 并清理临时目录）。
     - 在独立函数作用域内分别执行：显式后台 20 次（`background: true`，短 `printf`）、自动转后台 20 次（`yieldSeconds: 0.035`，`sleep 0.12`）、写盘失败的显式后台 10 次（`createWriteStream` 注入报错或触发 `wx` 冲突）。
     - 每次调用用 `WeakRef` 跟踪 5 类对象：`req`、`env`、`onUpdate`、`signal`（`AbortController.signal`）、`onUpdate` 捕获的 `marker`。
     - 等待全部 50 个任务完成（`listTasks().every((t) => t.status !== "running")`），跨事件循环执行 8 轮 `setTimeout(10)` + `globalThis.gc()`。
     - 断言：在 `manager` 仍存活且 `listTasks().length === 50` 时，三组各自的 5 类 `WeakRef` 存活数均 **`<= 2`**（遵循本仓 GC 测试非脆弱阈值约定，避免 V8 瞬时栈/句柄波动导致误报）；抽查正常与写盘失败任务的 `tailTask` 仍可返回预期输出；对已完成任务重复调用 `killTask` 返回 `{ ok: true, alreadyFinished: true }`。
     - *(实施建议：在修改代码前先跑一次该脚本或验证逻辑，确认基线下显式/自动后台存活数为 20/20，避免测试假通过。)*

### 3.3 推荐提交信息

`fix(bash): release runtime closures and buffer callbacks after background tasks finish`

### 3.4 验收条件

- `npm run typecheck` 通过（0 错误）。
- `node --test tests/bg-task-manager.test.ts` 全通过（含新增 GC 回归，三组 5 类存活数均 `<= 2`）。
- `node --test tests/async-bash-e2e.test.ts` 全通过（覆盖真实 Pi 1.10.0）。
- `git diff --check` 无输出。
- **建议在此阶段结束后先做一次独立验收，再继续 `12b`。**

---

## 4. 阶段 12b · 测试基础设施去重（P2）

### 4.1 目标与实现需求

将 4 个 E2E 测试文件中重复的 `RpcPiClient`（各 141–156 行）、`RpcRecord`、以及重复的消息提取辅助函数集中到 [tests/helpers/rpc-pi-client.ts](../../tests/helpers/rpc-pi-client.ts)，保持各组 E2E 的超时、关闭方式（`EOF` vs `SIGTERM`）和文本拼接分隔符完全不变，并清理 3 处已确认的未使用测试声明。

`evals/` 内的 RPC 客户端负责评测采集，本阶段**不改动**。

### 4.2 已核实的 4 份 `RpcPiClient` 差异清单

| 文件 | `child` 可见性 | `send` 默认超时 | `waitForEvent` 默认超时 | `close()` 行为 | 额外方法 | `extractMessageText` 分隔符 | `getToolMessagesById` |
| :--- | :--- | ---: | ---: | :--- | :--- | :--- | :--- |
| [tests/phase1-pi-e2e.test.ts:28-168](../../tests/phase1-pi-e2e.test.ts#L28-L168) | `private` | `15_000` | `15_000` | `stdin.end()` + `once("close")` + `5_000ms` | 无 | **`"\n"`**（[195 行](../../tests/phase1-pi-e2e.test.ts#L195)） | 无 |
| [tests/phase2-subagent-e2e.test.ts:26-166](../../tests/phase2-subagent-e2e.test.ts#L26-L166) | `private` | `20_000` | `30_000` | `SIGTERM` + `once("exit")` + `3_000ms` | 无 | **`""`**（[193 行](../../tests/phase2-subagent-e2e.test.ts#L193)） | 有（[205 行](../../tests/phase2-subagent-e2e.test.ts#L205)） |
| [tests/async-bash-e2e.test.ts:25-180](../../tests/async-bash-e2e.test.ts#L25-L180) | `public` | `20_000` | `20_000` | `SIGTERM` + `once("exit")` + `3_000ms` | `closeByEof(10_000)` | **`""`**（[237 行](../../tests/async-bash-e2e.test.ts#L237)） | 有（[240 行](../../tests/async-bash-e2e.test.ts#L240)） |
| [tests/goal-e2e.test.ts:26-166](../../tests/goal-e2e.test.ts#L26-L166) | `public` | `20_000` | `20_000` | `SIGTERM` + `once("exit")` + `3_000ms` | 无 | **`""`**（[179 行](../../tests/goal-e2e.test.ts#L179)） | 有（[189 行](../../tests/goal-e2e.test.ts#L189)） |

### 4.3 具体改动点

1. **新建 `tests/helpers/rpc-pi-client.ts`**：
   - 导出 `RpcRecord`、`RpcPiClientOptions`、`RpcPiClient`：
     ```ts
     export interface RpcPiClientOptions {
       cwd: string;
       env: NodeJS.ProcessEnv;
       defaultSendTimeoutMs?: number;  // 默认 20_000
       defaultEventTimeoutMs?: number; // 默认 20_000
       closeMode?: "sigterm" | "eof";  // 默认 "sigterm"
       closeTimeoutMs?: number;        // 默认 3_000
     }
     ```
   - `public child: ChildProcessWithoutNullStreams`、`public events: RpcRecord[] = []`、`public stderr = ""`。
   - `close()`：当 `closeMode === "eof"` 时执行 `stdin.end()` 并等待 `once("close", ...)`，超时发 `SIGKILL` 后 `resolve()`；当 `closeMode === "sigterm"` 时发 `SIGTERM` 并等待 `once("exit", ...)`，超时发 `SIGKILL` 后 `resolve()`。
   - 保留 `closeByEof(timeoutMs = 10_000): Promise<number | null>`（等待 `once("exit", code)`，超时发 `SIGKILL` 并 `reject`）。
   - 导出 `extractMessageText(content: unknown, separator = ""): string`。
   - 导出 `getToolMessagesById(req: CapturedChatRequest): Map<string, string>`（从 `./mock-openai-server.ts` 使用 `import type` 引入 `CapturedChatRequest`，内部调用 `extractMessageText(m.content)`）。
   - *(不强行抽离仅在 1–2 个文件出现的 `writeMockModelsJson`、`getAllUserTexts`、`getToolNames`、`waitForCondition`，避免过度聚合。)*
2. **更新 4 个 E2E 测试文件**：
   - 删除本地 `RpcRecord`、`RpcPiClient`、`extractMessageText` 及（后 3 个文件的）`getToolMessagesById`，改为从 `./helpers/rpc-pi-client.ts` 导入。
   - [tests/phase1-pi-e2e.test.ts](../../tests/phase1-pi-e2e.test.ts)：在文件内构造或薄封装传入 `{ defaultSendTimeoutMs: 15_000, defaultEventTimeoutMs: 15_000, closeMode: "eof", closeTimeoutMs: 5_000 }`；调用 `extractMessageText(content, "\n")` 保留换行分隔。
   - [tests/phase2-subagent-e2e.test.ts](../../tests/phase2-subagent-e2e.test.ts)：传入 `defaultEventTimeoutMs: 30_000`。
   - [tests/async-bash-e2e.test.ts](../../tests/async-bash-e2e.test.ts) 与 [tests/goal-e2e.test.ts](../../tests/goal-e2e.test.ts)：直接使用默认选项。
   - 清理 4 个文件中因移除本地 `RpcPiClient` 而变为未使用的导入（如 `StringDecoder`、`ChildProcessWithoutNullStreams` 及不再使用的 `spawn`）。
3. **清理 3 处存量未使用测试声明**（已在基线 `0029fe5` 实测确认）：
   - [tests/async-bash-e2e.test.ts:855](../../tests/async-bash-e2e.test.ts#L855)：`server.setHandler((req) => {` → `server.setHandler(() => {`。
   - [tests/bg-task-manager.test.ts:4](../../tests/bg-task-manager.test.ts#L4)：移除未使用的 `mkdir`。
   - [tests/tui-ui.test.ts:9](../../tests/tui-ui.test.ts#L9)：移除未使用的 `ExtensionContext`。

### 4.4 推荐提交信息

`test(rpc): deduplicate RpcPiClient helper and remove unused test declarations`

### 4.5 验收条件

- `./node_modules/.bin/tsc --noEmit --noUnusedLocals --noUnusedParameters` 通过（**0 错误**，确认新旧均无未使用声明）。
- 四组 E2E 测试全部通过（含 `async-bash-e2e.test.ts` 的 `closeByEof` 清理测试）：
  ```bash
  node --test --test-isolation=none tests/phase1-pi-e2e.test.ts tests/phase2-subagent-e2e.test.ts tests/async-bash-e2e.test.ts tests/goal-e2e.test.ts
  ```
- `git diff --check` 无输出；4 个 E2E 文件中不再定义 `class RpcPiClient`。

---

## 5. 阶段 12c · 后台 Bash 输出缓冲纯拆分（P2）

### 5.1 目标与实现需求

将 `extensions/lib/bg-task-manager.ts`（当前 1,769 行）中职责独立、且无任何 `BgTaskManager` / `runtime-state.ts` 依赖的输出缓冲与日志辅助逻辑**纯搬运**至 `extensions/lib/bash-output-buffer.ts`（约 650–700 行），使 `bg-task-manager.ts` 聚焦任务管理与进程生命周期（约 1,050–1,100 行）。

**严格约束：本阶段仅做纯代码搬运与导入路径更新，不改动任何函数体逻辑，也不碰任何 `settled` 标记。**

### 5.2 具体改动点

1. **新建 `extensions/lib/bash-output-buffer.ts`**（仅依赖 `node:fs`、`node:fs/promises`）：
   - 从 `bg-task-manager.ts` 迁入以下符号（保留原有实现与 `12a` 的 `close()` `finally` 清理）：
     - 常量：`export DEFAULT_SYNC_MAX_LINES`、`export DEFAULT_SYNC_MAX_BYTES`、`export STRUCTURED_OUTPUT_MAX_BYTES`、内部 `TAIL_READ_WINDOW_BYTES`；
     - 类型：`export interface TailSnapshot`、`OwnedFileIdentity`、`TailLinesResult`、`PersistedFileState`、`export type WriteStreamFactory`、`export interface FullOutputBufferOptions`；
     - 函数：`export formatSize`、内部 `splitLinesForCounting`、`isBlankLine`、`truncateStringToBytesFromEnd`、`export truncateTail`、内部 `getOwnedFileIdentity`、`export unlinkIfOwned`（供 `bg-task-manager.ts` 的 `shutdown()` 复用）；
     - 类：`export class FullOutputBuffer`（原 [369-940 行](../../extensions/lib/bg-task-manager.ts#L369-L940)）。
2. **更新 [extensions/lib/bg-task-manager.ts](../../extensions/lib/bg-task-manager.ts)**：
   - 删除已迁出的符号，改为从 `./bash-output-buffer.ts` 导入所需值与类型（不保留冗余 re-export）。
   - 移除 `bg-task-manager.ts` 中不再使用的 `node:fs` / `node:fs/promises` 导入（如 `createWriteStream`、`fstatSync`、`lstatSync`、`WriteStream`、`lstat`、`open`、`rm`）。
3. **更新全部 2 处外部引用**（已全仓 `grep` 核实无其他引用点）：
   - [extensions/modules/async-bash.ts:4-15](../../extensions/modules/async-bash.ts#L4-L15)：将 `DEFAULT_SYNC_MAX_BYTES`、`DEFAULT_SYNC_MAX_LINES`、`formatSize`、`type PersistedFileState`、`type TailSnapshot` 改为从 `../lib/bash-output-buffer.ts` 导入。
   - [tests/bg-task-manager.test.ts:9-14](../../tests/bg-task-manager.test.ts#L9-L14)：将 `FullOutputBuffer`、`STRUCTURED_OUTPUT_MAX_BYTES` 改为从 `../extensions/lib/bash-output-buffer.ts` 导入。

### 5.3 推荐提交信息

`refactor(bash): extract FullOutputBuffer and log helpers into bash-output-buffer`

### 5.4 验收条件

- `./node_modules/.bin/tsc --noEmit --noUnusedLocals --noUnusedParameters` 通过（0 错误）。
- `node --test --test-isolation=none tests/bg-task-manager.test.ts tests/async-bash-e2e.test.ts tests/tui-ui.test.ts` 全通过。
- `extensions/lib/bash-output-buffer.ts` 不导入 `bg-task-manager.ts` 或 `runtime-state.ts`。
- `git diff --check` 无输出。

---

## 6. 阶段 12d · Goal / TUI / Subagent 耦合收口（P2）

### 6.1 目标与实现需求

消除 4 处极小但易静默漂移的跨文件耦合与重复逻辑（**不改动 `extensions/modules/subagent.ts` 中的 `settled` 标记**）：

1. 集中 Goal 进入 `running` 与 `exhausted` 时的字段更新（分别重复 6 处与 2 处）。
2. 共享用户主动停止 Goal 的原因常量，消除 `goal-mode.ts` 与 `index.ts` 之间的魔法字符串耦合。
3. 将 Subagent 只读工具白名单收口为单一来源，同时保持 `readonly-guard.ts` 零外部依赖（不引入 `node:fs`）。
4. 移除仅剩测试调用的 `shouldEmitCompletionBell`，让测试直接覆盖生产实际使用的 `classifySettlement` 与真实 `agent_settled` 事件路径。

### 6.2 具体改动点

1. **Goal 状态转换与停止原因常量（[extensions/lib/goal-state.ts](../../extensions/lib/goal-state.ts)、[extensions/modules/goal-mode.ts](../../extensions/modules/goal-mode.ts)、[extensions/index.ts](../../extensions/index.ts)、[tests/goal-mode.test.ts](../../tests/goal-mode.test.ts)）**：
   - 在 `extensions/lib/goal-state.ts:18` 新增：
     ```ts
     export const GOAL_STOP_REASON_USER = "stopped by user";
     ```
     *(必须保持精确字面量 `"stopped by user"`，兼容已落盘的历史会话条目。)*
   - 在 `extensions/lib/goal-state.ts` 紧邻 `stopGoal`（[136 行](../../extensions/lib/goal-state.ts#L136)）新增（不负责预算扣减、持久化或发消息，保持调用方边界与 `stopGoal` 一致）：
     ```ts
     export function enterGoalRunning(goal: GoalState): void {
       goal.phase = "running";
       goal.inBeforeSettleToSettledGap = false;
       goal.pendingBgWake = false;
     }

     export function exhaustGoal(goal: GoalState): void {
       goal.active = false;
       goal.status = "exhausted";
       goal.phase = "idle";
       goal.inBeforeSettleToSettledGap = false;
       goal.pendingBgWake = false;
     }
     ```
   - 替换 **6 处**进入 `running` 赋值：
     - [extensions/modules/goal-mode.ts:133](../../extensions/modules/goal-mode.ts#L133)（连同 123 行 `pendingBgWake = false` 可顺手精简，因 125–133 行两条分支均会调用 `exhaustGoal` 或 `enterGoalRunning`）
     - [extensions/modules/goal-mode.ts:398-400](../../extensions/modules/goal-mode.ts#L398-L400)
     - [extensions/modules/goal-mode.ts:410-412](../../extensions/modules/goal-mode.ts#L410-L412)
     - [extensions/modules/goal-mode.ts:430-432](../../extensions/modules/goal-mode.ts#L430-L432)
     - [extensions/modules/goal-mode.ts:515-517](../../extensions/modules/goal-mode.ts#L515-L517)
     - [extensions/lib/goal-state.ts:215-216](../../extensions/lib/goal-state.ts#L215-L216)（203 行已保证 `inBeforeSettleToSettledGap` 为 `false`，语义一致）
   - 替换 **2 处**进入 `exhausted` 赋值：
     - [extensions/modules/goal-mode.ts:126-128](../../extensions/modules/goal-mode.ts#L126-L128)
     - [extensions/modules/goal-mode.ts:473-477](../../extensions/modules/goal-mode.ts#L473-L477)
   - 替换 **3 处** `"stopped by user"`：
     - [extensions/modules/goal-mode.ts:184](../../extensions/modules/goal-mode.ts#L184)
     - [extensions/index.ts:226](../../extensions/index.ts#L226)
     - [tests/goal-mode.test.ts:166](../../tests/goal-mode.test.ts#L166)

2. **统一 Subagent 只读工具白名单（[extensions/lib/readonly-guard.ts](../../extensions/lib/readonly-guard.ts)、[extensions/lib/agent-loader.ts](../../extensions/lib/agent-loader.ts)、[tests/subagent.test.ts](../../tests/subagent.test.ts)）**：
   - 在 `extensions/lib/readonly-guard.ts:7-13` 定义单一来源（保持 `readonly-guard.ts` 零 import，不引入 `node:fs`）：
     ```ts
     export const SUBAGENT_READONLY_TOOLS = ["read", "grep", "find", "ls", "git_read"] as const;
     export type SubagentReadonlyTool = (typeof SUBAGENT_READONLY_TOOLS)[number];
     export const SUBAGENT_READONLY_TOOL_NAMES = new Set<string>(SUBAGENT_READONLY_TOOLS);
     ```
   - 在 [extensions/lib/agent-loader.ts:6-12](../../extensions/lib/agent-loader.ts#L6-L12)：删除重复的 `SUBAGENT_READONLY_TOOLS`、`SubagentReadonlyTool`、`READONLY_TOOL_SET`，改为从 `./readonly-guard.ts` 导入 `SUBAGENT_READONLY_TOOLS` 与 `SUBAGENT_READONLY_TOOL_NAMES`，并将 [143 行](../../extensions/lib/agent-loader.ts#L143) 改为 `SUBAGENT_READONLY_TOOL_NAMES.has(normalized)`。保留加载期与运行时两处检查不变。
   - 在 [tests/subagent.test.ts:13](../../tests/subagent.test.ts#L13)：将 `SUBAGENT_READONLY_TOOLS` 改为从 `../extensions/lib/readonly-guard.ts` 导入。

3. **移除仅测试用的 `shouldEmitCompletionBell`（[extensions/index.ts](../../extensions/index.ts)、[tests/tui-ui.test.ts](../../tests/tui-ui.test.ts)）**：
   - 删除 [extensions/index.ts:57-64](../../extensions/index.ts#L57-L64) 的 `export function shouldEmitCompletionBell`。
   - 删除 [tests/tui-ui.test.ts:36](../../tests/tui-ui.test.ts#L36) 的导入。
   - 将 [tests/tui-ui.test.ts:1120-1177](../../tests/tui-ui.test.ts#L1120-L1177) 的用例改为直接断言 `classifySettlement(...)` 的返回值（保留全部过滤分支：`aborted`、`rpc`、`isIdle: false`、`hasPendingMessages: true`、`shuttingDown: true`、`goal.active: true`、`bg-normal` → `"waiting"`、`bg-goal-residual` / `bg-old-branch` / `bg-finished` → `"done"`）。
   - 确认 [tests/tui-ui.test.ts:1179](../../tests/tui-ui.test.ts#L1179) 及后续真实 `agent_settled` 用例已覆盖 `isTTY = false` 时不写入 `\x07`（若未覆盖则在该用例中补一行 `captureStdoutWrites(false, ...)` 断言）。

### 6.3 推荐提交信息

`refactor(goal,ui,guard): centralize goal transitions, share stop reason and readonly allowlist`

### 6.4 验收条件

- `./node_modules/.bin/tsc --noEmit --noUnusedLocals --noUnusedParameters` 通过（0 错误）。
- `node --test --test-isolation=none tests/goal-mode.test.ts tests/goal-e2e.test.ts tests/readonly-guard.test.ts tests/subagent.test.ts tests/tui-ui.test.ts` 全通过。
- `grep -rn "shouldEmitCompletionBell" extensions/ tests/` 无结果。
- `grep -rn "stopped by user" extensions/ tests/` 仅命中 `extensions/lib/goal-state.ts` 中的常量定义（注释除外）。
- `extensions/lib/readonly-guard.ts` 保持零运行时 `import`。
- `git diff --check` 无输出。

---

## 7. 阶段 12e · WebSearch 公共层抽离与收尾（P3）

### 7.1 目标与实现需求

由于后续可能接入更多 WebSearch 后端，将公共契约、常量、格式化与输入校验集中到 `extensions/lib/web-search-common.ts`，彻底消除：
- [extensions/lib/exa-search.ts:1-6](../../extensions/lib/exa-search.ts#L1-L6) 对 `deepseek-search.ts` 的反向依赖；
- `deepseek-search.ts` / `exa-search.ts` 与 `web-search-router.ts` 之间的循环类型导入。

**严格约束：**
- 保留 `runWebSearch`、`runDeepSeekSearch`、`runExaSearch` 各自调用 `validateWebSearchInput`，**不引入**内部跳过校验入口或标记。
- **不修改** `extensions/lib/web-fetch.ts`（含第 711 行）。
- 保持 `DEFAULT_DEEPSEEK_SEARCH_ENDPOINT`、`MAX_SUMMARY_CHARS`、`MAX_CONTENT_CHARS` 留在 `deepseek-search.ts`，`MAX_EXA_HIGHLIGHT_CHARS` 留在 `exa-search.ts`（各自为后端特有常量）。

### 7.2 具体改动点

1. **新建 `extensions/lib/web-search-common.ts`**（仅依赖 `./web-text.ts` 中的 `capTextToUtf8Bytes`）：
   - 从 [extensions/lib/web-search-router.ts:6-45](../../extensions/lib/web-search-router.ts#L6-L45) 迁入：`WebSearchProviderId`、`WebSearchResultFormat`、`WebSearchInput`、`WebSearchItem`、`WebSearchResult`、`WebSearchOptions`、`SearchProvider`。
   - 从 [extensions/lib/deepseek-search.ts:21-22](../../extensions/lib/deepseek-search.ts#L21-L22) 迁入：`DEFAULT_SEARCH_TIMEOUT_MS`、`MAX_SEARCH_OUTPUT_BYTES`。
   - 从 [extensions/lib/deepseek-search.ts:47-98](../../extensions/lib/deepseek-search.ts#L47-L98) 迁入：`formatSearchItems`、`validateWebSearchInput`。
2. **更新 [extensions/lib/deepseek-search.ts](../../extensions/lib/deepseek-search.ts)**：
   - 改为从 `./web-search-common.ts` 导入上述常量、函数与类型（不再导入 `./web-search-router.ts`）。
   - 移除已无用的中转导出：`export { stripHtmlAndNoise, truncateUtf8Bytes }`（[18 行](../../extensions/lib/deepseek-search.ts#L18)）、`export type DeepSeekSearchOptions`（[26 行](../../extensions/lib/deepseek-search.ts#L26)，`runDeepSeekSearch` 直接使用 `WebSearchOptions`）、`export type { WebSearchInput, WebSearchItem, WebSearchResult }`（[27 行](../../extensions/lib/deepseek-search.ts#L27)）。
3. **更新 [extensions/lib/exa-search.ts:1-21](../../extensions/lib/exa-search.ts#L1-L21)**：
   - 合并原从 `./deepseek-search.ts` 与 `./web-search-router.ts` 的导入，统一改为从 `./web-search-common.ts` 导入。
4. **更新 [extensions/lib/web-search-router.ts:1-45](../../extensions/lib/web-search-router.ts#L1-L45)**：
   - 仅从 `./deepseek-search.ts` 导入 `deepseekSearchProvider`；从 `./web-search-common.ts` 导入 `validateWebSearchInput`、`type SearchProvider`、`type WebSearchInput`、`type WebSearchOptions`、`type WebSearchProviderId`、`type WebSearchResult`。
   - 移除已迁出的类型定义与第 4 行 `export { validateWebSearchInput }`。
5. **更新 2 处调用方导入**：
   - [extensions/modules/web-search.ts:11-15](../../extensions/modules/web-search.ts#L11-L15)：`runWebSearch` 保持从 `../lib/web-search-router.ts` 导入，`type WebSearchInput`、`type WebSearchOptions` 改为从 `../lib/web-search-common.ts` 导入。
   - [tests/web-search.test.ts:8-15](../../tests/web-search.test.ts#L8-L15)：`MAX_SEARCH_OUTPUT_BYTES` 改为从 `../extensions/lib/web-search-common.ts` 导入；`stripHtmlAndNoise`、`truncateUtf8Bytes` 改为从 `../extensions/lib/web-text.ts` 导入；其余 `MAX_CONTENT_CHARS`、`MAX_SUMMARY_CHARS`、`runDeepSeekSearch` 保持从 `../extensions/lib/deepseek-search.ts` 导入。
6. **文档关单同步**：
   - 在 [docs/code-quality-review.md](../code-quality-review.md) 第 1 节优先级表中标注各已处理项的状态（指向本优化 12 提交），并说明 3 项未采纳的小项。
   - 在本文档头部将状态更新为 `已完成`，在 `§9` 填写各阶段提交哈希与实测验收结果。
   - 在 [docs/optimizations/README.md](README.md) 中将本条目状态由 `待实施` 更新为 `已完成`。

### 7.3 推荐提交信息

`refactor(web-search): extract shared types, limits, and helpers into web-search-common`

*(文档关单可并入 `12e` 提交，或单独提交为 `docs(opt-12): close code quality optimization and update review status`。)*

### 7.4 验收条件

- `./node_modules/.bin/tsc --noEmit --noUnusedLocals --noUnusedParameters` 通过（0 错误）。
- `node --test tests/web-search.test.ts` 全通过。
- `grep -rn "deepseek-search" extensions/lib/exa-search.ts` 无结果。
- `grep -rn "web-search-router" extensions/lib/deepseek-search.ts extensions/lib/exa-search.ts` 无结果。
- `extensions/lib/web-fetch.ts` 无任何改动。
- 通过 `§8` 全量终验。

---

## 8. 最终全量验收矩阵

完成 `12a`–`12e` 后执行以下全部命令：

| 检查项 | 命令 | 预期结果 |
| :--- | :--- | :--- |
| 严格类型检查 | `npm run typecheck` | 退出 0，0 错误 |
| 未使用声明检查 | `./node_modules/.bin/tsc --noEmit --noUnusedLocals --noUnusedParameters` | 退出 0，0 错误 |
| 全量测试（仓库 Pi 1.8.0） | `npm test` | 全通过（含 `12a` 新增 GC 用例，0 失败 / 0 跳过） |
| 空 `HOME` 隔离测试 | `mkdir -p /tmp/pi-empty-home && HOME=/tmp/pi-empty-home node --test tests/tui-ui.test.ts; rc=$?; rm -rf /tmp/pi-empty-home; exit $rc` | 30 通过 / 9 跳过 / 0 失败 |
| 评测自测 | `npm run eval` | 11/11 通过 |
| 打包清单核对 | `npm pack --dry-run` | 较基线 29 个新增 2 个文件（`bash-output-buffer.ts`、`web-search-common.ts`，预期 31 个），不含 `tests/` 或 `tsconfig.json` |
| Diff 格式与工作区 | `git diff --check && git status --short` | 无输出，工作区干净 |

*(注：本轮不改动 TUI 渲染代码，因此无需每个阶段都重跑真实 Pi `1.10.0` + `tmux` 交互回归；如由独立验收 Agent 执行终验，可在 **`12a` 完成后**重点验收后台任务 GC/竞态，在 **`12e` 完成后**酌情抽测一次后台任务、`bg_task(tail)`、`/goal stop` 与完工时间条/响铃。)*

---

## 9. 实施与验收记录

*(待实施完成后回填各阶段 commit hash 与实际验收数据。)*
