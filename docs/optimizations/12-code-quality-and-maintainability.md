# 优化 12 · 整体代码质量与可维护性优化

> **状态**：已完成（`12a` `f7a03bb` + `181402f`；`12b` `dc1a27c`；`12c` `37f15f4`；`12d` `2f21a91`；`12e` `efd6f9b`）
> **适用基准**：`0029fe5`（Node `v24.22.2` 原生剥离类型执行 `.ts`、TypeScript `5.9.3`、仓库内 `@earendil-works/pi-coding-agent` `1.8.0` / 本机 Pi `1.10.0`）
> **来源评审**：[docs/code-quality-review.md](../code-quality-review.md)（评审基线 `075aebb`；正文带行号的源码链接已固定指向该基线提交，与 `0029fe5` 代码完全一致，避免重构后行号偏移失效）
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
- **不改动 Promise / 子进程 `settled` 幂等标记**：保持 [extensions/lib/bg-task-manager.ts:694-703](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L694-L703)、[extensions/lib/bg-task-manager.ts:1291-1308](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1291-L1308) 与 [extensions/modules/subagent.ts:364-370](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/subagent.ts#L364-L370) 原样（均为 2–3 行常规幂等保护，避免在搬运或整理中引入竞态风险）。
- **不改动 `web-fetch.ts` 空响应检查**：保持 [extensions/lib/web-fetch.ts:711-713](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/web-fetch.ts#L711-L713) 原样（3 行防空检查，无功能收益且与本轮其余模块无关）。

**以下 4 项大型重构维持暂缓：**

- 不重写 `runBash` 进程状态机或改变现有竞态处理逻辑。
- 不引入状态机库、事件总线、依赖注入容器或通用 Widget 管理器。
- 不拆分现有大型测试文件（如 `tests/tui-ui.test.ts`）。
- 不消除工具 Schema 中存量的 `as any`。

### 1.2 全局实现约束

- **零行为变化（除 `12a` GC 释放外）**：不新增工具、不新增用户配置、不新增运行时或开发依赖、不改变任何工具参数、输出格式、日志文件名、错误语义或持久化字符串（例如 `"stopped by user"`）。
- **不提前实现阶段 6 接口**：不新增 `bridgeTaskId`、`bridge/` 目录或任何阶段 6 字段。
- **保留所有安全与竞态防护**：包括 [extensions/lib/web-fetch.ts:662](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/web-fetch.ts#L662) 逐跳地址校验、[extensions/lib/bg-task-manager.ts:1378](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1378) `finalizePromise` 幂等收尾、[extensions/lib/goal-state.ts:166](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/goal-state.ts#L166) 分支隔离与唤醒预算保护、以及 [extensions/modules/compact-tools.ts:369](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/compact-tools.ts#L369) 原生 Shell 渲染器定时器清理。
- **Node 24 类型剥离兼容**：严格遵守 [tsconfig.json](../../tsconfig.json) 的 `strict`、`erasableSyntaxOnly`、`verbatimModuleSyntax`——仅用于类型的导入/导出必须使用 `import type` / `export type`，禁止 `enum`、构造函数参数属性、`as any`、`@ts-ignore` / `@ts-expect-error`。
- **直接更新导入，不留冗余中转 re-export**：`12c` / `12d` / `12e` 迁移符号后，直接更新引用方导入路径（本仓引用点均仅有 1–3 个文件），保持单一定义来源。
- **逐阶段独立提交**：每个阶段独立实施、验证并提交（Conventional Commits）；`git add` 显式列出文件，禁止 `git add -A`；不执行 `git push`。

---

## 2. 改动规模预估与目标依赖结构

### 2.1 分阶段规模预估

| 阶段 | 新增文件 | 修改文件数 | 实质代码改动 | 纯机械迁移 | 测试行净变化 | 风险 |
| :--- | :--- | ---: | :--- | :--- | :--- | :--- |
| **12a · 后台任务资源释放** | 0 | 2 | 生产 ~25–45 行 | 0 | +100～140 行（GC 回归） | 中（涉及并发收尾） |
| **12b · RPC 客户端去重** | `tests/helpers/rpc-pi-client.ts` | 7 | 生产 0 行 | 0 | 净减 ~360–460 行 | 低 |
| **12c · 拆分输出缓冲** | `extensions/lib/bash-output-buffer.ts` | 3 | 生产 ~15–25 行（导入） | ~770–800 行 | 0（仅改导入） | 低 |
| **12d · Goal/TUI/Subagent** | 0 | 8 | 生产 ~35–60 行 | ~2 行 | ~±15 行 | 低至中 |
| **12e · WebSearch 公共层** | `extensions/lib/web-search-common.ts` | 5 | 生产 ~25–40 行（导入） | ~100–120 行 | 0（仅改导入） | 低 |
| **文档关单（独立提交）** | 0 | 3（仅 `docs/`） | 0 | 0 | 0 | 极低 |
| **合计** | **3（2 生产 + 1 测试）** | — | **生产 ~100–170 行** | **~870–920 行** | **净减 ~230–340 行** | — |

*(说明：[tsconfig.json](../../tsconfig.json) 的 `include` 已包含 `extensions/**/*.ts` 与 `tests/**/*.ts`，因此 **3 个新增文件全部自动纳入类型检查**；[package.json:14-18](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/package.json#L14-L18) 的 `files` 仅整目录包含 `extensions`，因此 **仅 2 个生产文件进入发布包**，`tests/helpers/rpc-pi-client.ts` **不进入发布包**。基线 `npm pack --dry-run` 为 29 个文件，完成后预期 31 个，无需修改 `package.json` 或 `tsconfig.json`。)*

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

> **前提边界与已知已有异常路径（原暂不纳入 `12a`，已于终验后 `949238d` 补修）**：`12a` 的释放保证建立在发布回调 `onTaskPublished` 正常返回、日志流按正常生命周期完成或报错的前提下。评审已复现一个**基线已有**的异常路径：若 [extensions/lib/bg-task-manager.ts:1642-1644](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1642-L1644) 调用的 `onTaskPublished` 抛异常，后续 [1708-1711 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1708-L1711) 的 `publishGateResolve()` 不会执行，导致收尾逻辑永久停留在 [1432-1434 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1432-L1434) 且 `shutdown()`（[1747-1750 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1747-L1750)）挂起。为遵守零行为变化约束，本阶段暂不修改该逻辑；若后续单独修复，需保证发布异常时释放闸门，**同时保留 Abort 分支先释放闸门、再 `await cancelWork` 的顺序**（切勿把释放直接移到最外层 `finally`，否则 Abort 路径可能死锁）。

### 3.2 具体改动点

1. **[extensions/lib/bg-task-manager.ts:374-376](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L374-L376)**：
   - 将 `onBackpressure`、`onFileError`、`onFileOpened` 三个字段的 `readonly` 修饰符去掉，以便关闭后置 `undefined`。
2. **[extensions/lib/bg-task-manager.ts:576-603](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L576-L603)**（`FullOutputBuffer.close`）：
   - 用 `try { ... } finally { ... }` 包裹现有 `close()` 主体，在 `finally` 中统一清空：
     ```ts
     this.writerClosePromise = null;
     this.onBackpressure = undefined;
     this.onFileError = undefined;
     this.onFileOpened = undefined;
     ```
   - **关键原因**：`handleWriterFailure`（[730 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L730)）会提前把 `this.writer = null`，但未清空 `this.writerClosePromise`。放到 `finally`（而非 `if (this.writer)` 分支内）可同时覆盖正常关闭、未落盘关闭和写盘失败三条路径。
   - **不清空** `this.createStream`（它是 `BgTaskManager` 实例级选项，非单次 `runBash` 闭包）和有界内存尾部 `tailText`（`tailTask` 失败回退仍需使用）。
3. **[extensions/lib/bg-task-manager.ts:1056-1080](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1056-L1080)**：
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
4. **[extensions/lib/bg-task-manager.ts:1642](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1642)**（`publishBackgroundedTask`）：
   - 将 `this.tasks.set(record.id, handle);` 改为 `this.tasks.set(record.id, { record, buffer });`。
5. **[extensions/lib/bg-task-manager.ts:1144-1164](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1144-L1164)**（`killTask`）：
   - 从 `this.tasks.get(taskId)` 读取 `entry`；若 `entry.record.status !== "running"`，直接返回 `{ ok: true, alreadyFinished: true, task: entry.record }`。
   - 若 `entry.record.status === "running"`，从 `this.activeRuns.get(taskId)` 获取运行中句柄 `active`；**若 `!active`，不得静默返回 `alreadyFinished: true`**（会掩盖状态不变量破坏），应直接抛出错误（例如 ``throw new Error(`Internal error: running background task '${taskId}' has no active handle.`)``）；否则沿用原有 `getFinalizePromise()` / `cancelAndKill()` 逻辑。
   - **竞态核对**：`activeRuns.set`（[1606 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1606)）早于 `publishBackgroundedTask`（[1642 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1642)）；`activeRuns.delete`（[1429 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1429)）严格晚于 `transitionToTerminal`（[1415 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1415)），两者之间无 `await`。
6. **[tests/bg-task-manager.test.ts](../../tests/bg-task-manager.test.ts)**：
   - 参考 [tests/tui-ui.test.ts:1406-1470](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/tui-ui.test.ts#L1406-L1470) 的独立 `--expose-gc` 子进程模式，新增回归测试：
     - 创建长期存活的 `BgTaskManager`，日志写入临时目录（`finally` 中 `shutdown()` 并清理临时目录）。
     - 在独立函数作用域内分别执行共 **50** 个任务（每次 `runBash` 均断言返回 `backgrounded`）：
       - 显式后台 **20** 次（`background: true`）：其中 **15** 次为正常短 `printf`，**5** 次使用延迟打开日志的流制造**确定性的 `persistNow()` 期间快速退出**。*(模拟流必须遵守真实文件流事件顺序：先 `open` 再 `close`，或延迟底层文件打开的真实 `WriteStream`；不要为 [tests/bg-task-manager.test.ts:369-385](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/bg-task-manager.test.ts#L369-L385) 中 `write 40ms / open 50ms` 可能倒序的旧模拟流修改生产代码。)*
       - 自动转后台 **20** 次（`yieldSeconds: 0.035`，`sleep 0.12`）。
       - 写盘失败的显式后台 **10** 次：固定使用**预先创建的外部文件**触发真实 `wx` 冲突（不要用同步抛错的 `createWriteStream`，否则不会创建 `writerClosePromise`，无法覆盖本次清理目标）。
     - 每次调用用 `WeakRef` 跟踪 5 类对象：`req`、`env`、`onUpdate`、`signal`（`AbortController.signal`）、`onUpdate` 捕获的 `marker`。
     - 断言三组实际发布数量分别为 20 / 20 / 10；设置**有界等待超时**，确认全部 50 个任务进入预期终态、全部 50 条 `onBackgroundComplete` 通知均已收到，且在独立 JS 子进程内直接断言 `manager.activeRuns.size === 0` 与 `manager.inFlightFinalizations.size === 0`（无需新增生产接口）后再触发 GC。
     - 跨事件循环执行 8 轮 `setTimeout(10)` + `globalThis.gc()`。
     - 断言：在 `manager` 仍存活且 `listTasks().length === 50` 时，三组各自的 5 类 `WeakRef` 存活数均 **`<= 2`**（遵循本仓 GC 测试非脆弱阈值约定，避免 V8 瞬时栈/句柄波动导致误报）；失败组具备非空 `fileError`、空 `logPath` 且预先创建的外部文件未被删除；抽查正常任务与写盘失败任务的 `tailTask` 均返回预期输出；**将其中一个正常已完成任务的日志文件移走后再次调用 `tailTask`**，验证 [extensions/lib/bg-task-manager.ts:544-560](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L544-L560) 的内存尾部回退仍有效；对已完成任务重复调用 `killTask` 返回 `{ ok: true, alreadyFinished: true }`。

### 3.3 推荐提交信息

`fix(bash): release runtime closures and buffer callbacks after background tasks finish`

### 3.4 验收条件

- **测试有效性必验**：在应用 `bg-task-manager.ts` 修复前先运行一次新增 GC 回归测试，确认在基线下显式后台、自动转后台与 `wx` 冲突组均按预期失败（存活数接近 20/20/10），修复后全部降至 `<= 2`。
- `npm run typecheck` 通过（0 错误）。
- `node --test tests/bg-task-manager.test.ts` 全通过（含新增 GC 回归与移走日志后的 `tailTask` 回退断言）。
- `node --test tests/async-bash-e2e.test.ts` 全通过（覆盖真实 Pi 1.10.0）。
- 暂存后执行 `git diff --cached --check` 无输出。
- **建议在此阶段结束后先做一次独立验收，再继续 `12b`。**

---

## 4. 阶段 12b · 测试基础设施去重（P2）

### 4.1 目标与实现需求

将 4 个 E2E 测试文件中重复的 `RpcPiClient`（各 141–156 行）、`RpcRecord`、以及重复的 `getToolMessagesById` 集中到 `tests/helpers/rpc-pi-client.ts`，同时将 **5 处**重复的消息文本提取函数统一收口到 [tests/helpers/mock-openai-server.ts:37-49](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/helpers/mock-openai-server.ts#L37-L49)（4 个 E2E 的 `extractMessageText` + `mock-openai-server.ts` 自身的 `extractText`），保持各组 E2E 的超时、关闭方式（`EOF` vs `SIGTERM`）和文本拼接分隔符完全不变，并清理 3 处已确认的未使用测试声明。

`evals/` 内的 RPC 客户端负责评测采集，本阶段**不改动**。

### 4.2 已核实的 4 份 `RpcPiClient` 差异清单

| 文件 | `child` 可见性 | `send` 默认超时 | `waitForEvent` 默认超时 | `close()` 行为 | 额外方法 | `extractMessageText` 分隔符 | `getToolMessagesById` |
| :--- | :--- | ---: | ---: | :--- | :--- | :--- | :--- |
| [tests/phase1-pi-e2e.test.ts:28-168](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/phase1-pi-e2e.test.ts#L28-L168) | `private` | `15_000` | `15_000` | `stdin.end()` + `once("close")` + `5_000ms` | 无 | **`"\n"`**（[195 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/phase1-pi-e2e.test.ts#L195)） | 无 |
| [tests/phase2-subagent-e2e.test.ts:26-166](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/phase2-subagent-e2e.test.ts#L26-L166) | `private` | `20_000` | `30_000` | `SIGTERM` + `once("exit")` + `3_000ms` | 无 | **`""`**（[193 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/phase2-subagent-e2e.test.ts#L193)） | 有（[205 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/phase2-subagent-e2e.test.ts#L205)） |
| [tests/async-bash-e2e.test.ts:25-180](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/async-bash-e2e.test.ts#L25-L180) | `public` | `20_000` | `20_000` | `SIGTERM` + `once("exit")` + `3_000ms` | `closeByEof(10_000)` | **`""`**（[237 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/async-bash-e2e.test.ts#L237)） | 有（[240 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/async-bash-e2e.test.ts#L240)） |
| [tests/goal-e2e.test.ts:26-166](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/goal-e2e.test.ts#L26-L166) | `public` | `20_000` | `20_000` | `SIGTERM` + `once("exit")` + `3_000ms` | 无 | **`""`**（[179 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/goal-e2e.test.ts#L179)） | 有（[189 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/goal-e2e.test.ts#L189)） |

*(另有一处测试诊断文案差异：[tests/phase1-pi-e2e.test.ts:66](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/phase1-pi-e2e.test.ts#L66) 与 [tests/phase2-subagent-e2e.test.ts:64](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/phase2-subagent-e2e.test.ts#L64) 为 `pi rpc exited unexpectedly`，[tests/async-bash-e2e.test.ts:63](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/async-bash-e2e.test.ts#L63) 与 [tests/goal-e2e.test.ts:64](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/goal-e2e.test.ts#L64) 为 `pi rpc exited`。仅用于异常诊断，**明确允许统一**为 `pi rpc exited unexpectedly`，不为此增加配置项。)*

### 4.3 具体改动点

1. **复用 [tests/helpers/mock-openai-server.ts:37-49](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/helpers/mock-openai-server.ts#L37-L49)**（依赖方向：`mock-openai-server.ts ← rpc-pi-client.ts ← 4 个 E2E`，**严禁 `mock-openai-server.ts` 反向导入 `rpc-pi-client.ts`**）：
   - 将 `extractText` 改为导出 `export function extractMessageText(content: unknown, separator = ""): string`；保留 `extractSystemText`（[51-56 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/helpers/mock-openai-server.ts#L51-L56)）调用 `extractMessageText(m.content)` 的现有行为。
2. **新建 `tests/helpers/rpc-pi-client.ts`（以 `tests/async-bash-e2e.test.ts` 的 `RpcPiClient` 为底本）**：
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
   - `promptAndSettle` 必须保留**先注册 `waitForEvent((ev) => ev.type === "agent_settled")`、再调用 `send`** 的顺序（[tests/phase1-pi-e2e.test.ts:144-151](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/phase1-pi-e2e.test.ts#L144-L151)）。
   - `close()`：当 `closeMode === "eof"` 时执行 `stdin.end()` 并等待 `once("close", ...)`，超时发 `SIGKILL` 后 `resolve()`；当 `closeMode === "sigterm"` 时发 `SIGTERM` 并等待 `once("exit", ...)`，超时发 `SIGKILL` 后 `resolve()`。
   - 保留 `closeByEof(timeoutMs = 10_000): Promise<number | null>`（等待 `once("exit", code)`，超时发 `SIGKILL` 并 **`reject`**，不得与 `close()` 的超时 `resolve()` 合并）。
   - 从 `./mock-openai-server.ts` 导入 `extractMessageText` 与 `type CapturedChatRequest`，导出 `getToolMessagesById(req: CapturedChatRequest): Map<string, string>`（不做 `extractMessageText` 的冗余 re-export，4 个 E2E 直接从 `./helpers/mock-openai-server.ts` 导入）。
   - *(不强行抽离仅在 1–2 个文件出现的 `writeMockModelsJson`、`getAllUserTexts`、`getToolNames`、`waitForCondition`，避免过度聚合。)*
3. **更新 4 个 E2E 测试文件（逐文件迁移清单）**：
   - 删除本地 `RpcRecord`、`RpcPiClient`、`extractMessageText` 及（后 3 个文件的）`getToolMessagesById`，按需从 `./helpers/rpc-pi-client.ts` 与 `./helpers/mock-openai-server.ts` 导入。
   - | 文件 | 构造点数 | 迁移注意事项 |
     | :--- | ---: | :--- |
     | [tests/phase1-pi-e2e.test.ts](../../tests/phase1-pi-e2e.test.ts) | 13 | 全部使用 `{ defaultSendTimeoutMs: 15_000, defaultEventTimeoutMs: 15_000, closeMode: "eof", closeTimeoutMs: 5_000 }`（建议文件内写 2 行薄包装避免 13 处重复）；3 处文本提取保留 `"\n"` 分隔符 |
     | [tests/phase2-subagent-e2e.test.ts](../../tests/phase2-subagent-e2e.test.ts) | 6 | 全部保留 `defaultEventTimeoutMs: 30_000` |
     | [tests/async-bash-e2e.test.ts](../../tests/async-bash-e2e.test.ts) | 3 | 使用默认选项；**保留 `spawn`**（[301 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/async-bash-e2e.test.ts#L301)仍用）；删除失效的 `CapturedChatRequest` 导入 |
     | [tests/goal-e2e.test.ts](../../tests/goal-e2e.test.ts) | 11 | 使用默认选项；**保留 `spawn`**（[282 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/goal-e2e.test.ts#L282)仍用）；额外导入 `type RpcRecord`（[208 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/goal-e2e.test.ts#L208)仍用） |
   - 清理 4 个文件中因移除本地 `RpcPiClient` 而变为未使用的导入（如 `StringDecoder`、`ChildProcessWithoutNullStreams` 及 `phase1`/`phase2` 不再使用的 `spawn`）。
4. **清理 3 处存量未使用测试声明**（已在基线 `0029fe5` 实测确认）：
   - [tests/async-bash-e2e.test.ts:855](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/async-bash-e2e.test.ts#L855)：`server.setHandler((req) => {` → `server.setHandler(() => {`。
   - [tests/bg-task-manager.test.ts:4](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/bg-task-manager.test.ts#L4)：移除未使用的 `mkdir`。
   - [tests/tui-ui.test.ts:9](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/tui-ui.test.ts#L9)：移除未使用的 `ExtensionContext`。

### 4.4 推荐提交信息

`test(rpc): deduplicate RpcPiClient helper and remove unused test declarations`

### 4.5 验收条件

- `./node_modules/.bin/tsc --noEmit --noUnusedLocals --noUnusedParameters` 通过（**0 错误**，确认新旧均无未使用声明）。
- 四组 E2E 测试全部通过（含 `async-bash-e2e.test.ts` 的 `closeByEof` 清理测试）：
  ```bash
  node --test --test-isolation=none tests/phase1-pi-e2e.test.ts tests/phase2-subagent-e2e.test.ts tests/async-bash-e2e.test.ts tests/goal-e2e.test.ts
  ```
- 暂存后执行 `git diff --cached --check` 无输出；4 个 E2E 文件中不再定义 `class RpcPiClient`，`tests/helpers/mock-openai-server.ts` 不导入 `rpc-pi-client.ts`。

---

## 5. 阶段 12c · 后台 Bash 输出缓冲纯拆分（P2）

### 5.1 目标与实现需求

将 `extensions/lib/bg-task-manager.ts`（当前 1,769 行）中职责独立、且无任何 `BgTaskManager` / `runtime-state.ts` 依赖的输出缓冲与日志辅助逻辑**纯搬运**至 `extensions/lib/bash-output-buffer.ts`（约 770–800 行），使 `bg-task-manager.ts` 聚焦任务管理与进程生命周期（约 1,010 行）。

**严格约束：本阶段仅做纯代码搬运与导入路径更新，不改动任何函数体逻辑，也不碰任何 `settled` 标记。**

### 5.2 具体改动点

1. **新建 `extensions/lib/bash-output-buffer.ts`**（仅依赖 `node:fs`、`node:fs/promises`）：
   - 从 `bg-task-manager.ts` 迁入以下符号（保留原有实现与 `12a` 的 `close()` `finally` 清理）：
     - 常量：`export DEFAULT_SYNC_MAX_LINES`、`export DEFAULT_SYNC_MAX_BYTES`、`export STRUCTURED_OUTPUT_MAX_BYTES`、内部 `TAIL_READ_WINDOW_BYTES`；
     - 类型（**均需 `export`**）：`export interface TailSnapshot`、`export interface OwnedFileIdentity`、`export interface TailLinesResult`、`export interface PersistedFileState`、`export type WriteStreamFactory`、`export interface FullOutputBufferOptions`；
     - 函数：`export formatSize`、内部 `splitLinesForCounting`、`isBlankLine`、`truncateStringToBytesFromEnd`、`export truncateTail`、内部 `getOwnedFileIdentity`、`export unlinkIfOwned`（供 `bg-task-manager.ts` 的 `shutdown()` 复用）；
     - 类：`export class FullOutputBuffer`（原 [369-940 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L369-L940)）。
2. **更新 [extensions/lib/bg-task-manager.ts](../../extensions/lib/bg-task-manager.ts)**：
   - 删除已迁出的符号，不保留冗余 re-export，目标导入清单为：
     ```ts
     import { accessSync, constants } from "node:fs"; // 保留：shellPathExists (942-949)
     import { access as fsAccess } from "node:fs/promises"; // 保留：cwd 检查 (1183-1187)
     import {
       DEFAULT_SYNC_MAX_BYTES,
       DEFAULT_SYNC_MAX_LINES,
       STRUCTURED_OUTPUT_MAX_BYTES,
       FullOutputBuffer,
       unlinkIfOwned,
     } from "./bash-output-buffer.ts";
     import type {
       OwnedFileIdentity,
       PersistedFileState,
       TailLinesResult,
       TailSnapshot,
       WriteStreamFactory,
     } from "./bash-output-buffer.ts";
     ```
   - 移除不再使用的 `createWriteStream`、`fstatSync`、`lstatSync`、`WriteStream`、`lstat`、`open`、`rm`。
3. **更新全部 2 处外部引用**（已全仓 `grep` 核实无其他引用点）：
   - [extensions/modules/async-bash.ts:4-15](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/async-bash.ts#L4-L15)：将 `DEFAULT_SYNC_MAX_BYTES`、`DEFAULT_SYNC_MAX_LINES`、`formatSize`、`type PersistedFileState`、`type TailSnapshot` 改为从 `../lib/bash-output-buffer.ts` 导入。
   - [tests/bg-task-manager.test.ts:9-14](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/bg-task-manager.test.ts#L9-L14)：将 `FullOutputBuffer`、`STRUCTURED_OUTPUT_MAX_BYTES` 改为从 `../extensions/lib/bash-output-buffer.ts` 导入。

### 5.3 推荐提交信息

`refactor(bash): extract FullOutputBuffer and log helpers into bash-output-buffer`

### 5.4 验收条件

- `./node_modules/.bin/tsc --noEmit --noUnusedLocals --noUnusedParameters` 通过（0 错误）。
- `node --test --test-isolation=none tests/bg-task-manager.test.ts tests/async-bash-e2e.test.ts tests/tui-ui.test.ts` 全通过。
- `extensions/lib/bash-output-buffer.ts` 不导入 `bg-task-manager.ts` 或 `runtime-state.ts`。
- 暂存后执行 `git diff --cached --check` 无输出。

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
   - 在 `extensions/lib/goal-state.ts` 紧邻 `stopGoal`（[125-136 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/goal-state.ts#L125-L136)）新增（**严禁**将预算扣减、`persistGoal`、`refreshStatus` 或发消息移入这两个函数；尤其 [extensions/modules/goal-mode.ts:406-415](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/goal-mode.ts#L406-L415) 的唤醒消息处理仅刷新状态，不可重复扣减预算）：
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
   - 替换 **6 处**进入 `running` 赋值（`goal-mode.ts` 5 处 + `goal-state.ts` 1 处）：
     - [extensions/modules/goal-mode.ts:133](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/goal-mode.ts#L133)（并删除 123 行提前清空 `pendingBgWake = false`：`consumeGoalTurn` 为同步操作，125–133 行两条分支均会调用 `exhaustGoal` 或 `enterGoalRunning` 清理）
     - [extensions/modules/goal-mode.ts:398-400](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/goal-mode.ts#L398-L400)
     - [extensions/modules/goal-mode.ts:410-412](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/goal-mode.ts#L410-L412)
     - [extensions/modules/goal-mode.ts:430-432](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/goal-mode.ts#L430-L432)
     - [extensions/modules/goal-mode.ts:515-517](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/goal-mode.ts#L515-L517)
     - [extensions/lib/goal-state.ts:215-216](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/goal-state.ts#L215-L216)（203 行已排除交接间隙，新增清空 `inBeforeSettleToSettledGap` 不改变正常行为）
   - 替换 **2 处**进入 `exhausted` 赋值（均在 `goal-mode.ts`）：
     - [extensions/modules/goal-mode.ts:126-128](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/goal-mode.ts#L126-L128)
     - [extensions/modules/goal-mode.ts:473-477](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/goal-mode.ts#L473-L477)
   - 替换 **3 处** `"stopped by user"`，并在测试中保留独立持久化字面量断言（防止日后误改常量值却仍通过测试）：
     - [extensions/modules/goal-mode.ts:184](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/goal-mode.ts#L184)
     - [extensions/index.ts:226](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/index.ts#L226)
     - [tests/goal-mode.test.ts:166](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/goal-mode.test.ts#L166)：改用 `GOAL_STOP_REASON_USER`，并在紧邻处补充：
       ```ts
       assert.equal(serializeGoalEntry(stoppedState.goal).stopReason, "stopped by user");
       ```

2. **统一 Subagent 只读工具白名单（[extensions/lib/readonly-guard.ts](../../extensions/lib/readonly-guard.ts)、[extensions/lib/agent-loader.ts](../../extensions/lib/agent-loader.ts)、[tests/subagent.test.ts](../../tests/subagent.test.ts)）**：
   - 在 `extensions/lib/readonly-guard.ts:7-13` 定义单一来源（保持 `readonly-guard.ts` 零 import，不引入 `node:fs`）：
     ```ts
     export const SUBAGENT_READONLY_TOOLS = ["read", "grep", "find", "ls", "git_read"] as const;
     export type SubagentReadonlyTool = (typeof SUBAGENT_READONLY_TOOLS)[number];
     export const SUBAGENT_READONLY_TOOL_NAMES = new Set<string>(SUBAGENT_READONLY_TOOLS);
     ```
   - 在 [extensions/lib/agent-loader.ts:6-12](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/agent-loader.ts#L6-L12)：删除重复的 `SUBAGENT_READONLY_TOOLS`、`SubagentReadonlyTool`、`READONLY_TOOL_SET`，改为从 `./readonly-guard.ts` 导入 `SUBAGENT_READONLY_TOOLS` 与 `SUBAGENT_READONLY_TOOL_NAMES`，并将 [143 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/agent-loader.ts#L143) 改为 `SUBAGENT_READONLY_TOOL_NAMES.has(normalized)`。保留 [132-155 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/agent-loader.ts#L132-L155) 的 `glob → find` 规范化、去重、空名单报错逻辑，以及加载期与运行时两处检查不变。
   - 在 [tests/subagent.test.ts:13](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/subagent.test.ts#L13)：将 `SUBAGENT_READONLY_TOOLS` 改为从 `../extensions/lib/readonly-guard.ts` 导入。

3. **移除仅测试用的 `shouldEmitCompletionBell`（[extensions/index.ts](../../extensions/index.ts)、[tests/tui-ui.test.ts](../../tests/tui-ui.test.ts)）**：
   - 删除 [extensions/index.ts:57-64](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/index.ts#L57-L64) 的 `export function shouldEmitCompletionBell`。
   - 删除 [tests/tui-ui.test.ts:36](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/tui-ui.test.ts#L36) 的导入。
   - 将 [tests/tui-ui.test.ts:1120-1177](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/tui-ui.test.ts#L1120-L1177) 的用例改为直接断言 `classifySettlement(...)` 的返回值，仅保留 [2152-2174 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/tui-ui.test.ts#L2152-L2174) 尚未覆盖的过滤分支（`isIdle: false`、`hasPendingMessages: true`、`shuttingDown: true`、`bg-finished` → `"done"`），避免重复维护相同断言。
   - [tests/tui-ui.test.ts:1196-1213](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/tui-ui.test.ts#L1196-L1213) 已通过真实 `agent_settled` 事件验证 `isTTY = false` 时零输出，无需额外新增 `isTTY` 测试。

### 6.3 推荐提交信息

`refactor(goal,ui,guard): centralize goal transitions, share stop reason and readonly allowlist`

### 6.4 验收条件

- `./node_modules/.bin/tsc --noEmit --noUnusedLocals --noUnusedParameters` 通过（0 错误）。
- `node --test --test-isolation=none tests/goal-mode.test.ts tests/goal-e2e.test.ts tests/readonly-guard.test.ts tests/subagent.test.ts tests/tui-ui.test.ts` 全通过。
- `grep -rn "shouldEmitCompletionBell" extensions/ tests/` 无结果。
- `grep -rn "stopped by user" extensions/` 仅命中 `extensions/lib/goal-state.ts` 中的常量定义（注释除外）；`tests/goal-mode.test.ts` 保留 `serializeGoalEntry` 的字面量兼容断言。
- `extensions/lib/readonly-guard.ts` 保持零运行时 `import`。
- 暂存后执行 `git diff --cached --check` 无输出。

---

## 7. 阶段 12e · WebSearch 公共层抽离与收尾（P3）

### 7.1 目标与实现需求

由于后续可能接入更多 WebSearch 后端，将公共契约、常量、格式化与输入校验集中到 `extensions/lib/web-search-common.ts`，彻底消除：
- [extensions/lib/exa-search.ts:1-6](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/exa-search.ts#L1-L6) 对 `deepseek-search.ts` 的反向依赖；
- `deepseek-search.ts` / `exa-search.ts` 与 `web-search-router.ts` 之间的循环类型导入。

**严格约束：**
- 保留 `runWebSearch`、`runDeepSeekSearch`、`runExaSearch` 各自调用 `validateWebSearchInput`，**不引入**内部跳过校验入口或标记。
- **不修改** `extensions/lib/web-fetch.ts`（含第 711 行）。
- 保持 `DEFAULT_DEEPSEEK_SEARCH_ENDPOINT`、`MAX_SUMMARY_CHARS`、`MAX_CONTENT_CHARS` 留在 `deepseek-search.ts`，`MAX_EXA_HIGHLIGHT_CHARS` 留在 `exa-search.ts`（各自为后端特有常量）。

### 7.2 具体改动点

1. **新建 `extensions/lib/web-search-common.ts`**（仅依赖 `./web-text.ts` 中的 `capTextToUtf8Bytes`）：
   - 从 [extensions/lib/web-search-router.ts:6-45](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/web-search-router.ts#L6-L45) 迁入：`WebSearchProviderId`、`WebSearchResultFormat`、`WebSearchInput`、`WebSearchItem`、`WebSearchResult`、`WebSearchOptions`、`SearchProvider`。
   - 从 [extensions/lib/deepseek-search.ts:21-22](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/deepseek-search.ts#L21-L22) 迁入：`DEFAULT_SEARCH_TIMEOUT_MS`、`MAX_SEARCH_OUTPUT_BYTES`。
   - 从 [extensions/lib/deepseek-search.ts:47-98](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/deepseek-search.ts#L47-L98) 迁入：`formatSearchItems`、`validateWebSearchInput`。
2. **更新 [extensions/lib/deepseek-search.ts](../../extensions/lib/deepseek-search.ts)**：
   - 从 `./web-text.ts` **删除** `capTextToUtf8Bytes`、`truncateUtf8Bytes` 导入，保留仍在使用的 `stripHtmlAndNoise`、`MAX_SEARCH_RAW_BYTES`、`readResponseTextWithCap`、`redactSecret`、`truncateChars`。
   - 从 `./web-search-common.ts` 导入 `DEFAULT_SEARCH_TIMEOUT_MS`、`formatSearchItems`、`validateWebSearchInput` 及所需类型（`SearchProvider`、`WebSearchInput`、`WebSearchItem`、`WebSearchOptions`、`WebSearchResult`）；**无需再导入 `MAX_SEARCH_OUTPUT_BYTES`**，也不再导入 `./web-search-router.ts`。
   - 移除已无用的中转导出：`export { stripHtmlAndNoise, truncateUtf8Bytes }`（[18 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/deepseek-search.ts#L18)）、`export type DeepSeekSearchOptions`（[26 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/deepseek-search.ts#L26)，`runDeepSeekSearch` 直接使用 `WebSearchOptions`）、`export type { WebSearchInput, WebSearchItem, WebSearchResult }`（[27 行](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/deepseek-search.ts#L27)）。
3. **更新 [extensions/lib/exa-search.ts:1-21](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/exa-search.ts#L1-L21)**：
   - 合并原从 `./deepseek-search.ts` 与 `./web-search-router.ts` 的导入，统一改为从 `./web-search-common.ts` 导入；**保留**自身对 `./web-text.ts` 中 `capTextToUtf8Bytes` 等函数的导入。
4. **更新 [extensions/lib/web-search-router.ts:1-45](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/web-search-router.ts#L1-L45)**：
   - 从 `./deepseek-search.ts` 仅保留 `deepseekSearchProvider`，从 `./exa-search.ts` 保留原有 `exaSearchProvider` 导入；从 `./web-search-common.ts` 导入 `validateWebSearchInput`、`type SearchProvider`、`type WebSearchInput`、`type WebSearchOptions`、`type WebSearchProviderId`、`type WebSearchResult`。
   - 移除已迁出的类型定义与第 4 行 `export { validateWebSearchInput }`。
5. **更新 2 处调用方导入**：
   - [extensions/modules/web-search.ts:11-15](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/web-search.ts#L11-L15)：`runWebSearch` 保持从 `../lib/web-search-router.ts` 导入，`type WebSearchInput`、`type WebSearchOptions` 改为从 `../lib/web-search-common.ts` 导入。
   - [tests/web-search.test.ts:8-15](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/web-search.test.ts#L8-L15)：`MAX_SEARCH_OUTPUT_BYTES` 改为从 `../extensions/lib/web-search-common.ts` 导入；`stripHtmlAndNoise`、`truncateUtf8Bytes` 改为从 `../extensions/lib/web-text.ts` 导入；其余 `MAX_CONTENT_CHARS`、`MAX_SUMMARY_CHARS`、`runDeepSeekSearch` 保持从 `../extensions/lib/deepseek-search.ts` 导入。

### 7.3 推荐提交信息

`refactor(web-search): extract shared types, limits, and helpers into web-search-common`

*(先单独提交 `12e` 代码改动并完成 `§8` 全量终验，再单独提交关单文档，避免在提交前无法填写自身 commit hash。)*

### 7.4 验收条件

- `./node_modules/.bin/tsc --noEmit --noUnusedLocals --noUnusedParameters` 通过（0 错误）。
- `node --test tests/web-search.test.ts` 全通过。
- 人工核对 `extensions/lib/web-search-common.ts` 仅从 `./web-text.ts` 导入 `capTextToUtf8Bytes`，不依赖 Router 或任何具体后端。
- `grep -rn "deepseek-search" extensions/lib/exa-search.ts` 无结果。
- `grep -rn "web-search-router" extensions/lib/deepseek-search.ts extensions/lib/exa-search.ts` 无结果。
- `extensions/lib/web-fetch.ts` 无任何改动。
- 暂存后执行 `git diff --cached --check` 无输出。

---

## 8. 最终全量验收矩阵与关单顺序

### 8.1 统一执行与提交顺序（5 次代码提交 + 1 次独立关单提交）

1. 按 `12a` → `12b` → `12c` → `12d` → `12e` 依次实施、运行对应阶段验收、在 `git add` 后运行 `git diff --cached --check`，分别提交。
2. `12e` 代码提交完成后，执行下表 `§8.2` 全部终验命令。
3. 终验全部通过后，更新以下 3 份文档并**单独提交**（`docs(opt-12): close code quality optimization and record verification`）：
   - [docs/code-quality-review.md](../code-quality-review.md)：在第 1 节优先级表中标注各已处理项状态（指向 `12a`–`12e` 提交哈希），并说明 3 项未采纳的小项。
   - 本文档：头部状态更新为 `已完成`，在 `§9` 填写 5 个代码提交哈希与实测验收结果。
   - [docs/optimizations/README.md](README.md)：将本条目状态由 `待实施` 更新为 `已完成`。
4. 暂存后执行 `git diff --cached --check`，提交后执行 `git status --short` 确认工作区干净（不执行 `git push`）。

### 8.2 全量终验命令

| 检查项 | 命令 | 预期结果 |
| :--- | :--- | :--- |
| 严格类型检查 | `npm run typecheck` | 退出 0，0 错误 |
| 未使用声明检查 | `./node_modules/.bin/tsc --noEmit --noUnusedLocals --noUnusedParameters` | 退出 0，0 错误 |
| 全量测试（混合宿主） | `npm test` | 默认优先仓库 Pi 1.8.0（其中 `phase2-subagent-e2e` 与 `tui-ui` 使用本机 Pi 1.10.0）；全通过，预期 **145/145**（基线 144 + `12a` 1 条 GC 回归），0 失败 / 0 跳过 |
| 空 `HOME` 隔离测试 | 见下方 `mktemp -d` 命令 | 30 通过 / 9 跳过 / 0 失败 |
| 评测自测 | `npm run eval` | 11/11 通过 |
| 打包清单核对 | `npm pack --dry-run` | 较基线 29 个新增 2 个文件（`bash-output-buffer.ts`、`web-search-common.ts`，预期 **31** 个），不含 `tests/` 或 `tsconfig.json` |
| 工作区状态 | `git status --short` | 关单提交后无输出，工作区干净 |

空 `HOME` 隔离测试命令（禁止使用固定 `/tmp` 路径以免误删已有目录）：

```bash
(
  test_home=$(mktemp -d) || exit 1
  trap 'rm -rf -- "$test_home"' EXIT
  HOME="$test_home" node --test tests/tui-ui.test.ts
)
```

*(注：本轮不改动 TUI 渲染代码，因此无需每个阶段都重跑真实 Pi `1.10.0` + `tmux` 交互回归；如由独立验收 Agent 执行终验，可在 **`12a` 完成后**重点验收后台任务 GC/竞态，在 **`12e` 完成后**酌情抽测一次后台任务、`bg_task(tail)`、`/goal stop` 与完工时间条/响铃。)*

---

## 9. 实施与验收记录

### 9.1 代码提交

| 阶段 | 提交 | 内容 |
| :--- | :--- | :--- |
| `12a` | `f7a03bb` | 释放已完成后台任务对运行时闭包与 `FullOutputBuffer` 回调的持有，新增 `--expose-gc` 回归；`181402f` 精简 GC 测试并用真实 `stream.writableEnded` 严格验证快速退出收尾时序 |
| `12b` | `dc1a27c` | 新增 `tests/helpers/rpc-pi-client.ts`，合并 4 份 E2E `RpcPiClient` 与消息提取函数，清理 3 处未使用测试声明并补充 12a 的 P3 断言 |
| `12c` | `37f15f4` | 新增 `extensions/lib/bash-output-buffer.ts`，纯搬运 `FullOutputBuffer`、类型、常量与日志/截断辅助函数并更新导入 |
| `12d` | `2f21a91` | 集中 Goal `enterGoalRunning`/`exhaustGoal`、共享 `GOAL_STOP_REASON_USER`、统一只读工具白名单来源并移除仅测试使用的 `shouldEmitCompletionBell` |
| `12e` | `efd6f9b` | 新增 `extensions/lib/web-search-common.ts`，抽离 WebSearch 公共类型、限制、格式化与输入校验，消除后端反向依赖与循环类型导入 |
| 终验补修 | `949238d` | 显式后台发布路径在 `try/finally` 中释放 `publishGatePromise`（保留 Abort 分支先释放再 `await cancelWork`），避免 `onTaskPublished` 抛异常导致 `shutdown()` 挂起，并补充回归测试 |

### 9.2 阶段验收

- `12a`：GC 基线对照显示 explicit/auto 每组五类 WeakRef 各存活 20、wx 各存活 10；修复后三组全部为 0。快速退出反向验证确认延迟 Shell 仍等待真实收尾（约 103–107ms），提前打开与超时均失败。`node --test tests/bg-task-manager.test.ts` 12/12；`tests/async-bash-e2e.test.ts` 4/4；reviewer `NO_BLOCKING_ISSUES`。
- `12b`：`tsc --noEmit --noUnusedLocals --noUnusedParameters` 0 错误；`bg-task-manager`、`phase1`、`phase2`、`async-bash`、`goal` 五文件共 38/38 通过；4 个 E2E 不再定义 `class RpcPiClient`，`mock-openai-server.ts` 不导入 `rpc-pi-client.ts`。
- `12c`：`tsc --noEmit --noUnusedLocals --noUnusedParameters` 0 错误；`bg-task-manager`、`async-bash-e2e`、`tui-ui` 三文件共 55/55 通过；`bash-output-buffer.ts` 仅依赖 `node:fs` 与 `node:fs/promises`，搬运内容与 `12a` 修复完全一致（含 `close()` 的 `finally` 清理）。
- `12d`：`tsc --noEmit --noUnusedLocals --noUnusedParameters` 0 错误；`goal-mode`、`goal-e2e`、`readonly-guard`、`subagent`、`tui-ui` 五文件共 72/72 通过；`shouldEmitCompletionBell` 在 `extensions/` 与 `tests/` 无命中；`"stopped by user"` 仅命中 `goal-state.ts` 常量定义（测试保留持久化字面量断言）；`readonly-guard.ts` 零运行时导入。
- `12e`：`tsc --noEmit --noUnusedLocals --noUnusedParameters` 0 错误；`tests/web-search.test.ts` 19/19 通过；`web-search-common.ts` 仅导入 `./web-text.ts` 的 `capTextToUtf8Bytes`；`exa-search.ts` 不再引用 `deepseek-search`，两后端均不引用 `web-search-router`；`web-fetch.ts` 未改动。

### 9.3 §8.2 全量终验

- `npm run typecheck`：退出 0，0 错误。
- `./node_modules/.bin/tsc --noEmit --noUnusedLocals --noUnusedParameters`：退出 0，0 错误。
- `npm test`：退出 0，tests **145** / suites **34** / pass **145** / fail 0 / skipped 0（预期 144 + `12a` 1 条 GC 回归）。
- 空 `HOME` 隔离测试：退出 0，tests 39 / suites 7 / pass **30** / fail 0 / skipped **9**。
- `npm run eval`：退出 0，tests 11 / suites 3 / pass **11** / fail 0。
- `npm pack --dry-run`：退出 0，共 **31** 个文件（较基线 29 新增 `bash-output-buffer.ts`、`web-search-common.ts`），不含 `tests/` 与 `tsconfig.json`。
- 排除项核对：WebSearch 重复参数校验保留；`settled` / `foregroundSettled` 标记未改；`extensions/lib/web-fetch.ts` 未改动。`publishGatePromise` 异常路径已于终验后 `949238d` 单独补修并通过 `npm test` 146/146 与 `--noUnusedLocals --noUnusedParameters` 零错误复核。
