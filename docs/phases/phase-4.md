# 阶段 4 详细实现文档：`/goal` 探索态统一预算闭环与 DeepSeek `web_search`

> **上游方案**：[docs/design.md](../design.md)（阶段 4，基准：`pi 1.8.0`、Node `v24.22.2`）

## 1. 阶段目标与边界

### 1.1 本阶段交付
1. 实现 `/goal` 探索态有限预算闭环（`extensions/lib/goal-state.ts` + `extensions/modules/goal-mode.ts`）：
   - `/goal <目标与验收标准> [--max-turns <N>]`：在空闲长驻会话（`tui` / `rpc`）中校验并激活目标，显式触发第 1 轮工作；
   - `/goal status` 与 `/goal stop`：实时查看目标进展与立即终止目标；
   - `goal_complete({ summary, evidence })`：提交完成摘要与验证依据后显式收尾；
   - **严格 1:1 对应的统一周期预算（`usedTurns / maxTurns`）**：
     - 首轮扣减在匹配 `goal-start` 与 `goalRunId` 的 `before_agent_start` 原子调用 `consumeGoalTurn()`；
     - **等待态（`phase === "waiting_bg"`）下用户手动发送普通消息**：视为向当前目标补充指引，在 `before_agent_start(user)` 调用 `consumeGoalTurn()` 消耗 1 轮预算并同步翻回 `phase = "running"`，继续受 `/goal` 闭环管理；
     - **流式执行期（`phase === "running"`）**完成的后台任务只用 `triggerTurn: false` 记录结果、**绝不扣预算也不往队列塞无法撤回的 `followUp`**，统一交由本次周期的 `agent_before_settle` 决定续跑、进入等待或耗尽；
     - **等待态（`phase === "waiting_bg"`）**下收到匹配后台任务完成（以及 `agent_before_settle → agent_settled` 交接缝隙内最后一个任务恰好结束）时，才原子扣减 1 轮并唤醒新一轮；
   - **完备的终态收敛与归属隔离**：只有显式 `/goal stop`、`goal_complete`、预算耗尽、主动 Abort（`agent_settled(aborted=true)`，Pi 会跳过 `agent_before_settle`）、模型错误（`agent_before_settle(outcome="error")`）以及跨重启/切树恢复失联快照才停止目标；`/plan` 与 `/goal` 双向互斥；run 归属（`currentRunGoalId`）与后台任务归属精确分离；
2. 实现按需联网搜索 `web_search`（`extensions/lib/deepseek-search.ts` + `extensions/modules/web-search.ts`）：
   - 采用独立官方 `DEEPSEEK_API_KEY` 直连 `POST https://api.deepseek.com/v1/tools/search`（`DEEPSEEK_SEARCH_BASE_URL` 为可选完整端点覆盖）；
   - Gate 0 仅约束搜索模块（Commit 2），搜索端点是否可用不阻塞独立的 `/goal`（Commit 1）；
3. 更新 `extensions/index.ts`、`extensions/modules/async-bash.ts` 与 `extensions/modules/plan-mode.ts` 完成全部 5 模块单入口集成；
4. 交付纯 Node 单测与基于本地 mock 端点的真实 `pi --mode rpc` / `pi --mode json` / `pi -p` 端到端测试。

### 1.2 本阶段明确不做与宿主边界说明
- **Gate 0 外部依赖（仅约束 `web_search` Commit 2）**：`POST https://api.deepseek.com/v1/tools/search` 尚未在本机使用真实 `DEEPSEEK_API_KEY` 实测。编写 `web-search` 前须提醒用户配合执行一次最小真实 HTTP 探测，核实真实 URL、请求字段（`query`/`count`/`need_content`）、响应字段与错误码；若不可用则暂停向用户确认备选搜索源，不预先堆砌多 provider 抽象；
- **所有驱动 `/goal` 的入口统一限定 `ctx.mode === "tui" || ctx.mode === "rpc"`**：一次性宿主（`json` / `print`）不仅在 `/goal` 命令入口显式拒绝（向 `stderr` 输出清晰错误，因一次性宿主中 `ctx.ui.notify` 为空操作），而且在 `before_agent_start` / `agent_before_settle` / `agent_settled` / `decideGoalWake` 全部受 `state.hostMode` 守卫，杜绝 `pi -p --continue` 恢复历史快照后触发多轮续跑；
- **会话落盘边界（已核实 `dist/core/session-manager.js:815`）**：在全新空会话中，仅有自定义条目（`goal-mode`、`goal-start`）时 Pi 尚未创建磁盘会话文件，首条普通 `user`/`assistant` 消息落下后才会首次刷盘；
- **耗尽摘要实事求是边界**：因 `objective` 为自由文本且 `touchedFiles` 在跨重启恢复后清空，预算耗尽摘要如实汇报已用轮次、原始目标、本目标观测到的已改文件（`touchedFiles`）与关联后台任务，并明确说明“尚未取得 `goal_complete` 完成证据”，不宣称能自动逐条枚举自由文本中的每个未通过验收项；
- 延续纯 Node 单测兼容约束：所有扩展代码对 `@earendil-works/pi-coding-agent` 仅用 `import type`，Schema 采用纯 JSON Schema，零运行时 `typebox` / Pi 包依赖。

---

## 2. 文件改动清单

| 文件 | 操作 | 预估行数 | 职责 |
| :--- | :---: | :---: | :--- |
| `extensions/lib/goal-state.ts` | 新增 | ~185 | 纯函数：`/goal` 参数解析、`consumeGoalTurn()`、`stopGoal()`、匹配运行中后台任务查询、`decideGoalWake()`（仅 `waiting_bg` 唤醒扣 1 轮，流式期间 `triggerTurn: false`）、预算耗尽摘要、分支序列化与 `restoreGoalState()`（恢复失联 `active` 快照时自动收敛为非激活可检视状态） |
| `extensions/modules/goal-mode.ts` | 新增 | ~215 | 注册 `/goal` 命令、`goal_complete` 工具、`tool_result`（目标期内记录成功 `edit`/`write` 的 `touchedFiles`）、`before_agent_start`（首轮 `goal-start` 扣 1 轮、`waiting_bg` 手动用户指引扣 1 轮并翻回 `running`、确立 `currentRunGoalId`）、`agent_before_settle`（先错误收敛/预算耗尽→再后台等待→再普通续跑）、`agent_settled`（`aborted=true` 收敛 + `waiting_bg` 交接缝隙补检） |
| `extensions/modules/plan-mode.ts` | 修改 | +10 | 补齐双向互斥：`state.goal.active` 为真时拒绝 `/plan on`（及从 off 切 on），提示先执行 `/goal stop` |
| `extensions/modules/async-bash.ts` | 修改 | +10 | 确认 `goalRunId` 读取 `state.currentRunGoalId ?? undefined`，支持将 `decideWake` 返回的 `extraNote` 拼入紧凑完成消息 |
| `extensions/lib/deepseek-search.ts` | 新增 | ~135 | 纯 Node 客户端与格式化器：`DEEPSEEK_SEARCH_BASE_URL` 完整端点语义、全链路超时（含响应体读取与取消原因分类）、非 2xx 默认仅报状态码且严防 Key 回显、先删 `<script>`/`<style>` 再去标签、按 `Buffer.byteLength <= 16 KiB` 截断 |
| `extensions/modules/web-search.ts` | 新增 | ~65 | 注册 `web_search` 工具（纯 JSON Schema、只读开放世界注解、`promptSnippet`/`promptGuidelines`） |
| `extensions/index.ts` | 修改 | +25 | 保持 5 模块固定注册顺序；将 `decideGoalWake` 注入 `registerAsyncBash`；在 `session_start`/`session_tree` 记录 `state.hostMode`、推进 `branchEpoch`、清空 `currentRunGoalId` 并恢复 `goal-mode` 分支态与底栏 |
| `tests/goal-mode.test.ts` | 新增 | ~210 | 纯单测：命令解析、`consumeGoalTurn`、`decideGoalWake`（流式 `running` 并发双完成零扣费、`waiting_bg` 首完成扣 1 轮翻 `running` 致次完成不重扣、交接缝隙补检、停止/耗尽/切树/非目标不唤醒）、`waiting_bg` 用户指引扣 1 轮翻 `running`、恢复 `active` 快照收敛、耗尽摘要、`/plan` ⇄ `/goal` 双向互斥 |
| `tests/web-search.test.ts` | 新增 | ~160 | 纯单测 + 本地 HTTP mock server：偏好 `summary`/回退 `snippet`、`needContent` 截断、含中文与 `<script>`/`<style>` 的 HTML 去噪及 `Buffer.byteLength <= 16 KiB`、缺 Key 报错、回显假 Key 的非 2xx 响应体脱敏、慢响应体超时、主动 `AbortSignal`、非法参数拒绝 |
| `tests/goal-e2e.test.ts` | 新增 | ~290 | 真实 `pi --mode rpc` / `pi --mode json` / `pi -p` 加载单入口 `extensions/index.ts` + 本地 mock 端点 E2E：并发后台与 `N=1/2` 预算、`waiting_bg` 手动发消息消耗 1 轮继续受目标闭环管理（及耗尽边界）、流式 `/goal stop`/RPC `abort`/首轮错误后放行后台零续跑、真实 `ctx.navigateTree()` 切树、重启与一次性宿主 `--continue -p`/`--mode json`、双向互斥与前缀字节稳定、以及 `/plan on` 下真实 Pi 调用 `web_search` 与阶段 2 子进程拒绝 `web_search` |

---

## 3. 详细模块与接口设计

### 3.1 `extensions/lib/goal-state.ts`（纯函数核心状态机）

```ts
export const DEFAULT_GOAL_MAX_TURNS = 12;

export type ParsedGoalCommand =
  | { kind: "start"; objective: string; maxTurns: number }
  | { kind: "status" }
  | { kind: "stop" }
  | { kind: "error"; message: string };

export function isLongLivedMode(mode: RuntimeState["hostMode"]): boolean;
export function parseGoalCommandArgs(rawArgs: string): ParsedGoalCommand;

/** 唯一预算扣减点：首轮 goal-start、waiting_bg 用户补充指引、普通续跑、等待态后台唤醒四处共用 */
export function consumeGoalTurn(goal: GoalState): { allowed: boolean; turnNumber: number };

/** 收敛活跃目标到 stopped（仅用于 /goal stop、Abort、模型错误、启动失败、重启/切树失联快照） */
export function stopGoal(goal: GoalState, reason: string): boolean;

/** 查询归属当前目标且当前分支仍在运行中的后台任务 */
export function getRunningGoalBgTasks(state: RuntimeState): BgTaskSummary[];

/** 注入给 registerAsyncBash 的唤醒策略判定 */
export function decideGoalWake(
  event: { record: BgTaskSummary },
  state: RuntimeState,
  onWakeCommitted?: (goal: GoalState) => void,
): { triggerTurn: boolean; extraNote?: string };

/** 构造极简队尾进度锚点（仅当 touchedFiles 非空时附前 maxItems=8 个路径与剩余计数，不改动系统前缀） */
export function formatGoalTouchedHint(touchedFiles: ReadonlySet<string>, maxItems?: number): string;

/** 构造预算耗尽终态摘要（如实汇报可观测事实：轮次、目标、已改文件 touchedFiles、关联后台任务与未取得完成证据） */
export function formatGoalExhaustedSummary(state: RuntimeState): string;

export function serializeGoalEntry(goal: GoalState): Record<string, unknown>;
/** 扫描分支恢复持久化快照；若快照曾为 active（旧执行者/后台进程已失联），收敛为非激活 stopped 供 /goal status 查阅 */
export function restoreGoalState(entries: readonly unknown[], state: RuntimeState): void;
```

**核心不变量与竞态消除设计**：

1. **周期（cycle）与 `usedTurns` 严格 1:1 对应（四路同源）**：
   - **① 首轮启动（遵守 `docs/design.md` 时机）**：
     - `/goal <obj> [--max-turns N]` 仅校验前置条件（长驻模式、空闲、非 `/plan`、无活跃目标、`ctx.model !== undefined`），占位创建 `goalRunId`、设 `active = true, status = "active", phase = "starting", usedTurns = 0, touchedFiles.clear()`，持久化 `appendEntry("goal-mode", ...)`，然后发送 `pi.sendMessage({ customType: "goal-start", display: true, content: ..., details: { goalRunId } }, { triggerTurn: true, deliverAs: "followUp" })`；
     - 在 `before_agent_start` 匹配到 `event.messageType === "custom" && event.message?.customType === "goal-start" && event.message?.details?.goalRunId === state.goal.goalRunId && state.goal.active && state.goal.phase === "starting"` 时，调用 `consumeGoalTurn(state.goal)` 扣减为 `usedTurns = 1`，切 `phase = "running"`，置 `state.currentRunGoalId = state.goal.goalRunId`，持久化 `appendEntry` 并更新底栏 `GOAL 1/N`；
     - 若 `_prepareRun` 在到达 `before_agent_start` 前失败导致卡在 `phase === "starting" && usedTurns === 0` 且 `ctx.isIdle()`，自动调用 `stopGoal(state.goal, "failed to start initial turn")` 收敛并持久化，防止卡死后续 `/goal`。
   - **② `waiting_bg` 等待态用户手动补充指引（已定稿方案 2）**：
     - 当目标处于 `state.goal.active && state.goal.phase === "waiting_bg"` 且长驻模式下，用户手动发送普通消息触发 `before_agent_start(event.messageType === "user")`：
       - 调用 `consumeGoalTurn(state.goal)` 消耗 1 轮预算（因进入 `waiting_bg` 前已保证 `usedTurns < maxTurns`，此处必成功）；
       - **同步翻回 `state.goal.phase = "running"`** 并设 `state.currentRunGoalId = state.goal.goalRunId`（因此在这轮用户指引执行期间完成的任何后台任务都会命中 `phase === "running"`，走 `triggerTurn: false`，绝不重复扣费或排队残留 `followUp`）；
       - 持久化 `appendEntry("goal-mode", ...)`、刷新底栏 `GOAL X/N`，并在队尾附加不可见短提示（`customType: "goal-context-hint", display: false`：`[goal] turn X/N (user guidance): continue toward objective or call goal_complete once verified.` + 可选 `formatGoalTouchedHint(state.goal.touchedFiles)`），**不改动 systemPrompt 或工具列表**；
       - 本轮结束进入 `agent_before_settle` 后，同样按统一规则决定 `exhausted` / `waiting_bg` / `continue`（例如 `maxTurns = 2` 时，首轮启动后台进入 `waiting_bg`，用户手动发 1 条补充指引消耗第 2 轮，该轮结束后若未调用 `goal_complete` 则准确进入 `exhausted`）。
   - **③ 流式期 vs 等待期分离 + `agent_before_settle` 统一裁决**：
     - 当 `state.goal.phase === "running"`（或 `"starting"`）：无论 1 个还是多个后台任务在流式期间结束，`decideGoalWake` **一律返回 `{ triggerTurn: false }`**（只通过 `_pendingCustomMessages` 附入结果，**零扣费、零 `followUp` 排队**）；
     - 直到本次周期自然到达 `agent_before_settle` 时做**唯一裁决**：
       1. 若 `!state.goal.active || !isLongLivedMode(state.hostMode)` → 放行；
       2. 若 `event.outcome !== "completed"`（如模型返回不可恢复错误）→ 调用 `stopGoal(state.goal, `run ended with outcome=${event.outcome}`)`，持久化并清除底栏，不续跑；
       3. **先判预算耗尽**（含 `N=1` 场景，即使仍有运行中后台任务）：若 `state.goal.usedTurns >= state.goal.maxTurns` → 置 `active = false, status = "exhausted", phase = "idle"`，持久化并清底栏，追加可见 `custom_message`（`customType: "goal-exhausted", display: true`, `formatGoalExhaustedSummary(state)`），返回 `{ entries: [...event.entries, exhaustedMsg], continue: false }`；
       4. **再判后台等待（零空转）**：若 `getRunningGoalBgTasks(state).length > 0` → 置 `state.goal.phase = "waiting_bg"`（不扣预算），置 `inBeforeSettleToSettledGap = true`，返回 `continue: false` 休眠等待；
       5. **最后普通续跑**：调用 `consumeGoalTurn(state.goal)` → 置 `phase = "running"` → 持久化并刷新底栏 `GOAL X/N` → 追加不可见续跑条目（`customType: "goal-continue", display: false`，含当前轮次 `X/N` 与可选 `formatGoalTouchedHint(state.goal.touchedFiles)` 简表，最多前 8 个文件，不改动静态前缀）并返回 `{ entries: [...event.entries, continueMsg], continue: true }`。
   - **④ 等待态后台唤醒与 `agent_before_settle → agent_settled` 交接缝隙闭环**：
     - 当 `state.goal.phase === "waiting_bg"` 时，若有匹配后台任务完成进入 `decideGoalWake`：
       - 若处于 `inBeforeSettleToSettledGap === true`：暂返回 `{ triggerTurn: false }` 记录完成结果，交由 `agent_settled` 统一补检；
       - 若 Pi 已空闲进入稳态等待：同步调用 `consumeGoalTurn(state.goal)`，**立即将 `state.goal.phase` 从 `"waiting_bg"` 翻转为 `"running"`**，持久化并刷新底栏，返回 `{ triggerTurn: true, extraNote: "[goal] turn X/N (resumed after background task <id>)" + 可选 formatGoalTouchedHint(...) }`。因 `phase` 已同步翻为 `"running"`，紧随其后并发完成的第二个任务必然命中 `"running"` 分支拿到 `{ triggerTurn: false }`，**绝对不会重复扣费**；
     - 在 `agent_settled` 事件处理器中：
       1. 清零 `state.currentRunGoalId = null`、`inBeforeSettleToSettledGap = false`；
       2. **处理主动 Abort（关键 Pi 1.8.0 行为：主动 Abort 跳过 `agent_before_settle` 直达 `agent_settled(aborted=true)`）**：若 `event.aborted === true && state.goal.active` → 立即调用 `stopGoal(state.goal, "aborted by user")`，持久化并清底栏，彻底阻断后续迟到后台任务重启目标；
       3. **处理 `waiting_bg` 交接缝隙补检**：若 `!event.aborted && state.goal.active && state.goal.phase === "waiting_bg" && isLongLivedMode(state.hostMode)` 且此时 `getRunningGoalBgTasks(state).length === 0`：
          - 若 `consumeGoalTurn(state.goal)` 成功：置 `phase = "running"`，持久化并刷新底栏，调用 `pi.sendMessage({ customType: "goal-wake", display: false, content: `[goal] turn ${turn}/${maxTurns}: all pending background tasks finished; inspect results and continue or call goal_complete.${formatGoalTouchedHint(state.goal.touchedFiles)}`, details: { goalRunId, turn } }, { triggerTurn: true, deliverAs: "followUp" })`；
          - 若预算已满：置 `active = false, status = "exhausted", phase = "idle"` 并持久化。

2. **`decideGoalWake` 完整真值表**：

| 场景 | 条件 | 返回值与副作用 |
| :--- | :--- | :--- |
| 非长驻模式 / 关机 / 跨分支 | `state.shuttingDown \|\| !isLongLivedMode(state.hostMode) \|\| record.branchEpoch !== state.branchEpoch` | `{ triggerTurn: false }`（跨分支由 `async-bash` 直接跳过 `sendMessage`，仅留 `/tasks`） |
| 非目标任务 + 无活跃目标 | `!record.goalRunId && !state.goal.active` | `{ triggerTurn: true }`（沿用阶段 3 普通后台唤醒） |
| 非目标任务 + 有活跃目标 | `!record.goalRunId && state.goal.active` | `{ triggerTurn: false }`（不干扰当前目标预算与周期） |
| 目标任务 + 归属失效或目标非活跃 | `record.goalRunId` 存在，但 `!state.goal.active \|\| record.goalRunId !== state.goal.goalRunId` | `{ triggerTurn: false }`（**迟到通知只记状态，绝不重启旧目标**） |
| 目标任务 + 目标仍在流式周期内或过渡缝隙中 | 归属匹配，但 `state.goal.phase !== "waiting_bg" \|\| inBeforeSettleToSettledGap` | `{ triggerTurn: false }`（不提前扣费、不排队残留 `followUp`，留待 `agent_before_settle` / `agent_settled` 统一决策） |
| 目标任务 + 稳态等待 + 预算已满 | 归属匹配、`phase === "waiting_bg"`，但 `usedTurns >= maxTurns` | `{ triggerTurn: false }` |
| 目标任务 + 稳态等待 + 预算未满 | 归属匹配、`phase === "waiting_bg"`、空闲且 `usedTurns < maxTurns` | 同步 `consumeGoalTurn` + 翻 `phase = "running"` + `onWakeCommitted` 持久化刷栏 → `{ triggerTurn: true, extraNote }` |

3. **Run 归属与后台任务归属**：
   - 每次真正新 run 的 `before_agent_start` 精确确立 `state.currentRunGoalId`：
     - 匹配当前活跃目标的 `goal-start` / `goal-wake` / 唤醒该目标的 `bg-task-done` / `waiting_bg` 下的 `user` 补充指引 → `state.currentRunGoalId = state.goal.goalRunId`，`state.goal.phase = "running"`；
     - 无活跃目标的普通 `user` 或无关 `custom` → `state.currentRunGoalId = null`；
     - 流式期 `steer` 进入当前活跃 run（不触发新 `before_agent_start`），自然保持同一个 `currentRunGoalId`。
   - `async-bash` 捕获 `goalRunId = state.currentRunGoalId ?? undefined`：即使流式期执行了 `/goal stop`，原 run 稍后才发出或转后台的 `bash` 仍绑定已停止目标的 `goalRunId`，完成后命中归属失效分支（`triggerTurn: false`），绝不沦为可自由唤醒的无主普通任务。

4. **持久化恢复与一次性宿主守卫**：
   - `restoreGoalState(entries, state)` 逆序取分支最后一条 `customType === "goal-mode"` 条目；
   - 若恢复出的快照曾为 `active: true`（跨重启或 `session_tree` 切回历史快照，原执行者与后台进程均已失联）：保留其 `objective`、`maxTurns`、`usedTurns`、`goalRunId`，同时自动收敛为 **`active: false, status: "stopped", phase: "idle", stopReason: "interrupted by reload or branch switch"`**，绝不静默继续或在 `pi -p --continue` 中触发多轮续跑。

### 3.2 `extensions/modules/goal-mode.ts`、`plan-mode.ts` 与 `async-bash.ts`

1. **`modules/goal-mode.ts`**：
   - `/goal` 命令：
     - `status`：输出 `status`、`usedTurns/maxTurns`、`phase`、`objective`、`stopReason`（如有）、关联后台任务与 `touchedFiles`；
     - `stop`：若 `!state.goal.active` 提示无活跃目标；否则调用 `stopGoal(state.goal, "stopped by user")`、持久化 `appendEntry("goal-mode", ...)`、清底栏并通知（流式执行中同样即时生效）；
     - `start`：
       - 若 `!isLongLivedMode(ctx.mode)`：向 `process.stderr.write("[goal-mode] /goal is only supported in interactive TUI or RPC sessions.\n")` 输出可断言拒绝信息并通知（`ctx.hasUI` 时），直接返回；
       - 若 `state.goal.active && state.goal.phase === "starting" && ctx.isIdle()`：先自动收敛上次卡死的启动态再继续；
       - 依次校验 `!state.goal.active`、`!state.plan.active`、`ctx.isIdle()`、`ctx.model !== undefined`（无模型立即拒绝）；
       - 初始化 `state.goal`（`phase: "starting", usedTurns: 0, active: true, status: "active", touchedFiles: new Set()`），持久化 `appendEntry`，发送 `goal-start`（`triggerTurn: true, deliverAs: "followUp"`）。
   - `tool_result`：当 `state.currentRunGoalId !== null && (event.toolName === "edit" || event.toolName === "write") && !event.isError` 且 `typeof event.input?.path === "string"` 时，记录 `state.goal.touchedFiles.add(event.input.path)`（用于每轮队尾轻量进度锚点与耗尽摘要如实汇报已改文件）。
   - `goal_complete` 工具：
     - 校验 `state.goal.active` 且 `summary.trim()`、`evidence.trim()` 均非空；置 `active = false, status = "completed", phase = "idle"`、持久化并清底栏。
2. **`modules/plan-mode.ts`（双向互斥）**：
   - `/plan on` 或 `/plan` 从 `false` 切为 `true` 时，若 `state.goal.active` 为真，拒绝切换并提示先执行 `/goal stop`。
3. **`modules/async-bash.ts`**：
   - 保持 `goalRunId = state.currentRunGoalId ?? undefined`、跨 `branchEpoch` 跳过 `sendMessage`、同分支把 `decideWake` 返回的 `extraNote` 拼入紧凑完成消息。

### 3.3 `extensions/lib/deepseek-search.ts` 与 `extensions/modules/web-search.ts`

```ts
export const DEFAULT_DEEPSEEK_SEARCH_ENDPOINT = "https://api.deepseek.com/v1/tools/search";
export const DEFAULT_SEARCH_TIMEOUT_MS = 15_000;
export const MAX_SEARCH_OUTPUT_BYTES = 16 * 1024;

export interface WebSearchInput {
  query: string;           // trimmed 1..128 chars
  count?: number;          // integer 1..10, default 5
  needContent?: boolean;   // default false
}

export interface WebSearchItem {
  title: string;
  url: string;
  summary: string;
  content?: string;
}

export interface WebSearchResult {
  query: string;
  items: WebSearchItem[];
  formattedText: string;
  durationMs: number;
}

export function stripHtmlAndNoise(text: string): string;
export function truncateUtf8Bytes(text: string, maxBytes: number): string;
export function runDeepSeekSearch(
  input: WebSearchInput,
  options?: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; timeoutMs?: number; signal?: AbortSignal },
): Promise<WebSearchResult>;
```

**关键实现约束**：
1. **Gate 0 实测探测（仅前置约束 Commit 2 `web_search`）**：实施 Commit 2 前提醒用户配合使用真实 `DEEPSEEK_API_KEY` 发送一次最小 `POST https://api.deepseek.com/v1/tools/search` 探测请求，核实真实端点 URL、请求体（`query`/`count`/`need_content`）、响应数组及字段映射；如端点不可用不影响已完成的 `/goal` Commit 1。
2. **`DEEPSEEK_SEARCH_BASE_URL` 明确为完整端点 URL**：未设置时默认 `https://api.deepseek.com/v1/tools/search`；设置时直接向该完整 URL 发 `POST`（不再隐式拼接路径），校验协议为 `https:` 或 `http:`。
3. **超时覆盖连接与响应体读取 + 明确取消分类**：
   - `const timeoutSignal = AbortSignal.timeout(timeoutMs)`；`const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal`；
   - `fetch(endpoint, { ..., signal: combined })` 与 `await response.text()` 全程共用同一 `combined`；
   - 捕获中止异常时**按首次取消原因分类**：优先判 `signal?.aborted` → 抛 `"web_search aborted"`；否则判 `timeoutSignal.aborted` → 返回错误 `"web_search timed out after <N>s"`。
4. **非 2xx 严格防 Key 泄露**：
   - 非 2xx 响应**默认仅报告 HTTP 状态码与状态短语**（例如 `DeepSeek search API error: HTTP 401 Unauthorized`）；严禁回显原始响应正文，并对输出执行 `apiKey` 子串脱敏替换，彻底杜绝上游回显错误正文泄露 Key 或注入大段 HTML。
5. **HTML 控噪与 UTF-8 字节上限**：
   - `stripHtmlAndNoise(text)` 先移除 `<script\b[^>]*>[\s\S]*?<\/script>` 与 `<style\b[^>]*>[\s\S]*?<\/style>` 整个块，再剥离其余 HTML 标签、解码常见实体并折叠多余空行；
   - 单条摘要（优先 `summary` 回退 `snippet`）限 600 字符、`needContent: true` 单条正文限 2000 字符；最终拼接文本按 **`Buffer.byteLength(formattedText, "utf8") <= 16 * 1024`**（UTF-8 字节边界安全截断，不劈裂多字节中文字符）。
6. **权限配合**：`web_search` 声明 `annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }`；`/plan`（`plan` profile）放行，`reviewer`/`explorer`（`subagent-readonly` profile）彻底排除。

### 3.4 `extensions/index.ts` 完整 5 模块编排

保持总设计第 3.3 节固定注册顺序（已核实 `dist/core/extensions/loader.js:545` 在整个入口工厂执行完成后才绑定运行时并派发 `session_start`，`decideGoalWake` 回调仅在未来任务完成时调用，无启动 TDZ）：
1. `registerPlanMode(pi, state)`
2. `const asyncBash = registerAsyncBash(pi, state, { decideWake: (event, st) => decideGoalWake(event, st, (g) => { pi.appendEntry("goal-mode", serializeGoalEntry(g)); goalMode.refreshStatus(); }) })`
3. `registerSubagent(pi, state)`
4. `const goalMode = registerGoalMode(pi, state)`
5. `registerWebSearch(pi, state)`

生命周期：
- `session_start`：设置 `state.shuttingDown = false`、`state.hostMode = ctx.mode`、`state.branchEpoch += 1`、`state.currentRunGoalId = null`、恢复 `plan` 与 `goal`（若恢复到旧 `active` 快照则收敛为非激活 `stopped`）、刷新 3 个状态栏；
- `session_tree`：设置 `state.branchEpoch += 1`、`state.currentRunGoalId = null`、恢复目标分支 `plan` 与 `goal`（同样不自动恢复失去执行者的 `active`）、保留 `state.bgTasks` 供 `/tasks` 查阅（跨分支不发消息、不唤醒）、刷新状态栏；
- `session_shutdown`：先置 `state.shuttingDown = true`，再 `await asyncBash.manager.shutdown()`，最后清空 `state.bgTasks` 与 `state.currentRunGoalId`。

---

## 4. 实施步骤与提交规划

1. **Commit 1（`/goal` 状态机、双向互斥、跨分支隔离与 RPC/JSON E2E，独立于外部搜索端点）**：
   - 更新 `extensions/modules/plan-mode.ts`、`extensions/modules/async-bash.ts`、`extensions/index.ts`；
   - 新增 `extensions/lib/goal-state.ts`、`extensions/modules/goal-mode.ts`、`tests/goal-mode.test.ts`、`tests/goal-e2e.test.ts`；
   - 运行 `node --test tests/goal-mode.test.ts tests/goal-e2e.test.ts` 并复跑阶段 1–3 全测试，全绿后提交（`feat(goal): add unified-budget /goal loop and background wake coordination`）。
2. **Gate 0（仅前置约束 Commit 2）**：提醒用户配合使用 `DEEPSEEK_API_KEY` 对 `POST https://api.deepseek.com/v1/tools/search` 做一次真实 HTTP 探测，核实真实请求与响应契约；若不可用则停止向用户确认备选方案。
3. **Commit 2（DeepSeek `web_search` 与全仓库回归验收）**：
   - 新增 `extensions/lib/deepseek-search.ts`、`extensions/modules/web-search.ts`、`tests/web-search.test.ts`；
   - 更新 `extensions/index.ts` 注册 `registerWebSearch(pi, state)` 并补全 `tests/goal-e2e.test.ts` 中 `/plan on` 调 `web_search` 与子进程拒绝 `web_search` 的整链用例；
   - 跑通阶段 1–4 全部单测、E2E、真实 `web_search` 冒烟与基线/扩展组 `evals/run.ts` 对照后提交（`feat(search): add DeepSeek web_search tool`）。

---

## 5. 验收矩阵

| 类别 | 执行命令 / 场景 | 必须满足的可观察验收标准 |
| :--- | :--- | :--- |
| **`/goal` 纯逻辑单测** | `node --test tests/goal-mode.test.ts` | 1) 命令解析覆盖正常目标、`--max-turns N`/`=N`、`status`、`stop` 及非法参数；<br>2) `decideGoalWake` 覆盖：流式 `phase="running"` 并发双完成均返回 `triggerTurn: false`（零扣费）；稳态 `waiting_bg` 首个完成扣 1 轮并立刻翻为 `running`、紧随其后的并发完成返回 `triggerTurn: false`（零双扣）；交接缝隙 `inBeforeSettleToSettledGap` 延迟到 `agent_settled` 补检；`stopped`/`completed`/`exhausted`/跨 `branchEpoch`/不同 `goalRunId`/非目标任务有活跃目标均返回 `triggerTurn: false`；<br>3) `waiting_bg` 收到用户手动消息：扣 1 轮预算、同步翻回 `phase = "running"`、绑定 `currentRunGoalId`，不停止目标；<br>4) `restoreGoalState` 对历史 `active` 快照保留 `usedTurns`/`objective` 且收敛为非激活 `stopped`；<br>5) `/plan` ⇄ `/goal` 双向互斥与 `formatGoalExhaustedSummary` 如实字段校验 |
| **真实 `pi` 单入口 `/goal` E2E（本地 Mock 端点 + 可控后台信号文件）** | `node --test tests/goal-e2e.test.ts`（加载 `extensions/index.ts`） | 1) **并发后台与 `N=1` / `N=2` 统一预算（可控信号释放）**：<br>   - 用门闩文件可控释放后台任务 A、B，分别测：① **首次收尾前双完成**（断言 0 提前扣费、单次周期收尾统一判定）；② **`agent_before_settle` 决定 `waiting_bg` 后、`agent_settled` 前最后任务完成**（断言交接补检触发唤醒不丢失）；③ **空闲稳态等待后完成**（断言等待期间零空转，唤醒精确推进 `usedTurns`）；<br>   - 覆盖 `maxTurns=1`（首轮启动后台任务后直接 `exhausted`，放行后台任务后零唤醒）与 `maxTurns=2`（首轮 bg-1 → 唤醒第 2 轮 bg-2 → `exhausted`），核对持久化 `goal-mode` 轮次序列、`entry_appended(goal-exhausted) === 1`（归属当前分支）、工具调用产生的多轮请求与目标 cycle 分别计数；<br>2) **`waiting_bg` 手动补充指引（已定稿方案 2）**：<br>   - `maxTurns=2`：首轮（1/2）启动受控后台任务 `bg-1` 进入 `waiting_bg` → 用户手动发送 1 条补充指引 → 断言 `usedTurns` 升至 `2/2` 且 `phase` 翻回 `running`、队尾带目标指引提示、仍由 `/goal` 管辖；放行 `bg-1` 在本轮流式期间完成断言零额外扣费；本轮结束未调 `goal_complete` 则准确进入 `exhausted`；<br>   - `maxTurns=3`：首轮（1/3）进入 `waiting_bg` → 用户补充指引消耗第 2 轮（2/3）→ 模型据此修复并调用 `goal_complete`（`evidence` 取自真实工具输出唯一 token）→ 目标以 `completed` 收尾；<br>3) **停止、Abort 与首轮错误（防假绿：先观测停止/中断，再放行后台并观测终态，最后断言零续跑）**：<br>   - 流式期执行 `/goal stop`（即使原 run 随后发出 bash 转后台，仍绑定旧 `goalRunId`）→ 放行后台任务并观测实际终态 → 断言零目标续跑；<br>   - 后台在途时发送 RPC `abort` → 观测 `agent_settled(aborted=true)` 与 `stopped` 收敛 → 放行后台任务并观测终态 → 断言零唤醒；<br>   - 首轮模型返回错误 → 观测收敛为非活跃 `stopped` 且可再次发起新 `/goal`；<br>4) **真实 `session_tree`、重启恢复与一次性宿主**：<br>   - 通过测试扩展命令调用真实 `ctx.navigateTree()`（非 RPC `fork`）切出并切回含历史 `active` 快照的分支，断言切出后旧分支运行中后台任务既不唤醒新分支也不向新分支注入 `bg-task-done` 消息、切回后历史 `active` 收敛为非激活不自动续跑；<br>   - 持久会话重启 `--continue` 后 `/goal status` 保留历史 `usedTurns` 且不自动续跑；<br>   - 使用 `--continue -p` 与 `--mode json` 读取含历史目标的会话，断言绝不触发多轮自动续跑；在 `pi --mode json` 中尝试 `/goal ...` 验证 `stderr` 输出明确拒绝信息；<br>5) **前缀稳定与双向互斥**：<br>   - provider 侧断言 `content` 唯一标记、非空有序 `tools[]` 与 system 字节在开关 `/goal`（含续跑）前后完全一致；活跃 `/goal` 中发 `/plan on` 明确被拒绝 |
| **`web_search` 单测与真实 Pi 整链** | `node --test tests/web-search.test.ts` + `tests/goal-e2e.test.ts` 搜索子用例 | 1) 客户端 HTTP 单测：本地 mock 验证 `POST` 到 `DEEPSEEK_SEARCH_BASE_URL` 完整端点、`Authorization` 请求头、偏好 `summary`/回退 `snippet`、`needContent` 截断、含中文与 `<script>`/`<style>` 正文的 HTML 彻底去噪且 `Buffer.byteLength <= 16 KiB`；<br>2) 安全与取消：缺 Key 报错；mock 返回回显假 Key 的 401/500 错误正文，断言返回错误仅含状态码且**绝不含假 Key 与 HTML**；慢响应体触发超时分类为 `timed out`；主动 `AbortSignal` 分类为 `aborted`；非法 `query`/`count` 拒绝；<br>3) **真实 Pi 整链**：真实 `pi --mode rpc` 在 `/plan on` 下调用注册的 `web_search` 命中本地 mock 并核对实际请求与精炼返回；阶段 2 只读子进程中断言 `web_search` 不可用 |
| **Gate 0 + 全仓库最终回归** | 1) 真实 `DEEPSEEK_API_KEY` 实测 `web_search` 一次查询；<br>2) 运行阶段 1–4 全部 `tests/*.test.ts` 与基线/扩展组 `evals/run.ts` 对照 | 1) 真实 `web_search` 返回精炼结构化结果无 HTML 污染；<br>2) 全部单测与 RPC/JSON/print E2E 全绿；<br>3) `evals/run.ts` 公共用例与扩展专属用例全绿，提供方返回 `cacheRead > 0` 时无缓存退化 |
