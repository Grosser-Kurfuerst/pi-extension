# 优化 10 · TUI 后台任务动态提示与工具调用单行折叠

> **状态**：已完成（五次提交：`b374bef`、`9e24f58`、`ea71268`、`ecf2ab6`、`8d3e59b`）
> **适用基准**：本机官方 `pi 1.10.0`（`@earendil-works/pi-coding-agent`）、Node `v24+`（原生执行 `.ts`）
> **归属说明**：各项改动均是在既有能力上的轻量 TUI 展示与交互优化（不新增 LLM 工具、不新增协议或工作流、不改变 Prompt Cache 静态前缀、零新增第三方依赖），与[优化 01](1-read-line-numbers.md)（`read` 行号前缀）、[优化 09](9-web-search-pi-config.md)（全局配置文件）同属一类，因此归入 `docs/optimizations/`。

---

## 1. 背景与目标

当前在 Pi TUI 中运行长实验或多步编码任务时存在两个展示痛点：
1. **后台任务提示过弱**：[extensions/modules/async-bash.ts:307](../../extensions/modules/async-bash.ts#L307) 仅通过 `ctx.ui.setStatus("bg-tasks", "bg:N")` 在底栏显示纯文本，长跑实验时极易忽略。
2. **工具调用过程刷屏**：思考块默认可能展开；即使处于默认折叠态，内置 `bash` 仍预览 `5` 行、回退/自定义工具（`subagent`、`web_search`、`web_fetch`、`bg_task`、`goal_complete`）仍预览 `10` 行，且默认 `Box(1, 1)` 带上下各 1 行填充，连续 6 次工具调用最低也会占 24+ 行。

### 1.1 本次交付（可分阶段独立实施和提交，工具折叠与响铃支持配置关闭）
- **子项 A · 后台任务动态 Widget 与 `bg-task-done` 唤醒消息精简**：
  - 在 TUI 模式下，通过 `ctx.ui.setWidget("bg-tasks", factory, { placement: "aboveEditor" })` 在输入框正上方展示运行中的后台任务（每任务一行，最多展开 3 行，超出折叠；**`200ms`** Braille spinner + 实时已跑时长与总超时），并替换 TUI 底栏的 `bg:N`；RPC 模式保持原有 `setStatus("bg-tasks", "bg:N")` 不变。
  - 通过 `pi.registerMessageRenderer("bg-task-done", ...)` 将后台任务结束唤醒消息在默认折叠态渲染为 1 行醒目摘要（成功绿色 `✓`，失败/超时/取消红色 `✗` + 状态/退出码 + 耗时 + 命令/日志错误预览）；按 **`Ctrl+O`** 展开时返回 `undefined` 交由 Pi 原生框显示完整输出尾与 `logPath`。
- **子项 B · 工具调用单行折叠渲染器**：通过 `pi.registerToolRenderer((toolName, next) => ...)` 统一接管全部工具（含内置 `read`/`bash`/`powershell`/`edit`/`write`/`grep`/`find`/`ls` 与 `pi-kit` 自定义工具）。默认折叠态（**含报错工具**）每条工具调用输出 **1 行内容摘要**（保留 Pi 原生 1 行条目间隔，实际占 2 个物理行）：正常为绿色 `✓`，报错为红色 `✗` 并拼接首条非空输出预览；`fullscreen` 模式下**鼠标左键单击单条**（收到结果/partial 后）或任意终端按 **`Ctrl+O`** 可自由**展开与收起**，展开态在保留原生渲染内容、高亮与 diff 的基础上，对非自绘壳体每行左侧加 2 列宽的彩色竖线 `│ `（普通 `borderMuted`，报错 `error`）以区分普通正文，并对全部展开态（含 `edit`）做统一极窄屏保护。受全局 `settings.json` 的 `piKit.ui.compactTools` 控制。
- **子项 C · Agent 任务完工终端响铃（`\x07`）**：在 **Agent 这次任务彻底结束、等待用户输入**（含因模型/provider 错误停止，不含 `agent_settled.aborted === true` 的中止）时，向 `process.stdout` 写入单个 `\x07`，用于在多窗口 `tmux` 下高亮后台窗口标签（`!`）而不覆盖手动重命名的窗口名。该提醒面向“整个 Agent 任务完工”，而非单个后台任务结束：当前分支仍有可自动唤醒 Agent 的普通（非 Goal）`running` 后台任务或 `/goal` 仍处于 `active` 时不响。受全局 `settings.json` 的 `piKit.ui.bell` 控制，缺省为 **`true`**。

### 1.2 已确认默认项
1. **子项 A（已确认）**：每任务一行（最多 3 条 + 1 条折叠汇总）+ **`200ms`** 动画 + 显示 `/ 总超时`（如 `02:14:35 / 15h`）+ TUI 替换底栏 `bg:N`（RPC 保留）+ 合并 `bg-task-done` 唤醒消息单行渲染。
2. **子项 B（已确认）**：保留 `renderShell: "self"` + 展开态左侧彩色竖线 `│ `；`piKit.ui.compactTools` 缺省为 **`true`**（`/reload` 生效）；**报错工具默认与普通工具一样收起**（红色 `✗` + 首条非空输出预览截断），支持点击 / `Ctrl+O` 展开与再收起。
3. **子项 C（已确认）**：`piKit.ui.bell` 缺省为 **`true`**（`/reload` 生效），通过带状态过滤的 `agent_settled` 触发（仅 `tui` + `isTTY`）；“仅提醒其他窗口”依赖 `tmux` 的 `set -g bell-action other`（若仅需状态栏高亮不发声则用 `none`，见第 6 节，需用户在 `~/.tmux.conf` 中自行添加，扩展不自动修改）。

### 1.3 明确的非目标
- **不做“整轮多条连续工具调用合并为 1 个折叠组”**：Pi `1.10.0` `ExtensionAPI` 无官方 API 合并 `chatContainer` 内相邻多条组件；也不为消除 `self` 模式下的 1 行宿主间隔而侵入宿主实现。
- **不折叠 `read` 图片结果**：图片由 `ToolExecutionComponent` 在自定义 renderer 之外单独附加，与 `expanded` 无关，沿用宿主 `showImages` 设置。
- **不额外为 Widget 增加配置开关**，保持极简。
- **不引入 `@earendil-works/pi-tui` 或 `@earendil-works/pi-coding-agent` 运行时依赖**：继续遵守[docs/design.md:32](../design.md#L32) 的纯 Node/TS 约束，仅使用 `import type`（注：`pi-coding-agent` `renderers/index.js` 注释也指出导入顶层 `tools` 会拖入 ~17 MB 模块图）。
- **保持工具 Schema、模型可见文本及系统提示词稳定**，不影响 Prompt Cache；允许 `bg_task(list)` 的 `details.tasks[]` 兼容新增只读展示字段 `timeoutSeconds`（无需为隐藏它做额外对象拷贝）。
- **不替用户修改 `~/.pi/agent/settings.json` 的 `hideThinkingBlock` 或 `~/.tmux.conf`（`bell-action other`）**，也不派生 `tmux` 子进程探测当前窗口是否处于激活态（在文档第 6 节给出对应 1 行配置提示）。

---

## 2. 已核实的 `pi 1.10.0` 宿主源码事实

以下行为均已直接核对本机 `pi 1.10.0` 与 `pi-tui 1.10.0` 源码并通过真实 `ToolExecutionComponent` 内存渲染验证：

| 机制 / API | 已核实行为 | 源码依据 |
| :--- | :--- | :--- |
| **`hasUI` 与 `mode`** | `hasUI` 在 **`tui` 和 `rpc` 下均为 `true`**；必须用 `ctx.mode === "tui" && ctx.hasUI` 区分 TUI 专属组件 | `core/extensions/types.d.ts:242-245` |
| **`ctx` 与 `ctx.ui` 身份** | 每次创建工具调用/事件上下文都会返回**新的 `ctx` 对象**（`ctx1 === ctx2` 为 `false`），但同一会话内共享同一个 `ctx.ui`（`ctx1.ui === ctx2.ui` 为 `true`）；必须按 `ctx.ui` 判断是否已挂载 | `core/extensions/runner.js:628, 713` |
| **RPC `setWidget`** | RPC 模式仅支持 `string[]` 与 `undefined`，**静默忽略 `factory` 函数**；因此 RPC 下保留 `setStatus` | `modes/rpc/rpc-mode.js` (`setWidget`) |
| **TUI `setExtensionWidget` 与 `/reload`** | `placement` 默认 `"aboveEditor"`；同名 `key` 替换或传 `undefined` 时先调旧组件 `dispose?.()`。`/reload` 时宿主**先**调 `resetExtensionUI()`（触发 `clearExtensionWidgets()`），**后**发 `session_shutdown`；而 `BgTaskManager.shutdown()` 期间仍可能触发 `onTaskUpdated` | `modes/interactive/interactive-mode.js:5634` (`setExtensionWidget` / `clearExtensionWidgets`) |
| **异步扩展工厂** | `Pi 1.8.0` 与 `Pi 1.10.0` 均以 `await factory(load.api); load.commit();` 加载扩展。若工厂抛未捕获异常，宿主会丢弃**整个扩展**的全部注册结果 | `core/extensions/types.d.ts:1552`、`core/extensions/loader.js:561`（`1.8.0` 为 `:545`） |
| **终端超宽行崩溃** | 普通终端模式下，非图片行只要满足 `visibleWidth(line) > width`，`pi-tui` 会写 `pi-tui-crash.log`、停止 TUI 并抛异常。注意原生软折行遇到超宽单字符（如 1 列下的中文/Emoji）仍会输出该字符，`Box` 亦保留左侧 padding，极窄屏（`width < 4`）下原生展开组件可能超宽 | `pi-tui/dist/tui-main-screen.js:547`、`pi-tui/dist/utils.js:1117`、`pi-tui/dist/components/box.js:67` |
| **`registerToolRenderer` 与壳体** | TUI 通过 `withBuiltInRenderers` 将内置 8 个工具的渲染器作为 `next()` 传入。`ToolExecutionComponent` 在构造时读一次 `renderShell`：`"default"` 用 `Box(1, 1)`，`"self"` 用 `Container()` 并在非空输出后追加 `lines.push("")`（**每条实际占 2 个物理行**）。`edit` 本身已使用 `"self"` 并自建 `Box`，但**当 tool definition 缺失时**（如受限工具集下恢复含历史 `edit` 的会话），`withBuiltInRenderers("edit", undefined)` 返回裸 renderer，`renderShell` 为 `undefined`。另注意 `ToolExecutionComponent` 会捕获 renderer 异常并静默回退，测试须断言实际内容与状态 | `core/extensions/runner.js`、`core/tools/renderers/index.js:35`、`modes/interactive/components/tool-execution.js:174, 234`、`core/tools/edit.js:88` |
| **图片例外与单击模式** | 图片在自定义 renderer 之外单独追加，与 `expanded` 无关。`callRenderer` 与 `resultRenderer` 均包裹在 `MouseRegion` 中；单条点击仅在 `fullscreen` 模式且 `this.result` 存在（含 partial）后生效；`Ctrl+O` 全局通用 | `modes/interactive/components/tool-execution.js:116, 290`、`modes/interactive/tui-renderer.js:6` |
| **`lastComponent` 与 `undefined` 陷阱** | `bash` 等内置渲染器直接对 `context.lastComponent` 调 `.setText()` / `.clear()`（未做 `instanceof` 检查），且 `edit` 读写 `context.state`。`renderResult` 若返回 `undefined`，不会在 `updateDisplay` 被兜底，而是在后续 `MouseRegion.render()` 抛 `TypeError`，**必须返回有效 `Component`**（如 `EMPTY_COMPONENT`） | `core/tools/renderers/bash.js`、`modes/interactive/components/tool-execution.js:257`、`pi-tui/dist/components/mouse-region.js:10` |
| **`bash` 原生定时器生命周期** | `bash` / `powershell` 的 `renderCall()` 调 `startToolTimer()` 记录起点；`renderResult()` 收到 partial 时调 `toolTimerText()` 启动 `hasRef() === true` 的每秒 `setInterval`；**仅在 `renderResult()` 收到最终结果（`isPartial === false`）时清理**。若运行中展开再折叠且最终结果未委派原生 `renderResult`，该 `setInterval` 会永久泄漏 | `core/tools/renderers/bash.js:80`、`core/tools/render-utils.js:109` |
| **原生渲染器展开字段** | `bash` / `read` / `grep` / `find` 依据 `options.expanded` 决定预览截断（`bash` 仅留末 5 行），`write` 还会读 `context.expanded`；仅靠 `context.isError === true` 不会完整展开 | `core/tools/renderers/bash.js:42`、`read.js:95`、`write.js:138` |
| **HTML 导出 `/export`** | `registerToolRenderer` 同样参与 `/export`，导出器会先直接调 `renderCall().render(width)` 再调 `renderResult()`；未收到结果元信息时应使用中性图标，避免在导出 HTML 中永久显示“运行中”。对于 `subagent` 等自定义工具，折叠结果为空时导出器会直接展示 expanded 结果，但调用标题仍使用折叠摘要（接受该差异，不增设导出模式探测）。`bg-task-done` 导出不受自定义消息渲染器影响，直接读取 `custom_message.content` | `core/agent-session.js:3700`、`core/export-html/tool-renderer.js:62`、`core/export-html/template.js:1148, 1441` |
| **主题 Token 与固定字符宽度** | `THEME_TOKENS` 含 `accent`、`success`、`error`、`warning`、`muted`、`dim`、`borderMuted`、`toolTitle`、`toolOutput`。实测 `pi-tui 1.10.0` `visibleWidth()` 下 `⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`、`✓`、`✗`、`…`、`·`、`•`、`│` 均为 **1 列**（`│ ` 为 **2 列**）；`theme.fg` 末尾仅重置前景色（`ESC[39m`），不清除子组件背景 | `modes/interactive/theme/theme-tokens.d.ts`、`theme.js:202` |
| **`CustomMessageComponent`** | `registerMessageRenderer(customType, (msg, opts, theme) => Component \| undefined)` 返回 `undefined` 时自动回退到 Pi 原生紫色 `Box` 完整渲染；返回组件时直接挂载在构造器自带的 `Spacer(1)` 下（**单行摘要实际占 2 个物理行**）。**不包裹 `MouseRegion`**，展开/折叠仅通过 `Ctrl+O` 切换 | `core/extensions/types.d.ts`、`modes/interactive/components/custom-message.js:29-74` |
| **`agent_settled` 与 `\x07` 响铃** | `agent_settled` 在本轮 run 彻底结束（无自动重试、压缩或排队续跑）后触发；`_emitAgentSettled()` 先置 `_isAgentRunActive = false`，再 `await _extensionRunner.emit(...)`（按注册顺序逐个 `await`），期间新触发的 `sendCustomMessage(..., { triggerTurn: true })` 会暂存到 `_deferredSettledActions`。`ctx.isIdle()`（`!_isAgentRunActive && !isCompacting`）与 `ctx.hasPendingMessages()`（仅统计用户 `_steeringMessages` + `_followUpMessages`，**不统计**自定义消息或 `_deferredSettledActions`）在 Pi `1.8.0` 与 `1.10.0` 均可用，仅作轻量过滤。自动重试/压缩期间 `Escape` 会调 `abortRetry()`/`abortCompaction()`，结算时 `aborted` 可能为 `false`。Pi 的 `terminal.js:479-501` 与 `tui-alt-screen.js:1572-1573` 均同步提交完整控制序列，在独立事件回调中写入单个 `\x07` 不打断终端帧 | `core/extensions/types.d.ts:843-848`、`runner.js:828`、`core/agent-session.js:755-779, 1148, 2027-2031, 2116, 2133`、`interactive-mode.js:3164, 3229`、`pi-tui/dist/terminal.js:479`、`tui-alt-screen.js:1572` |

---

## 3. 详细设计

### 3.1 共享终端文本工具（`extensions/lib/tui-text.ts`，约 55 行）
零第三方依赖纯函数模块，供子项 A 和子项 B 共用：
- 使用 Node 内置 `stripVTControlCharacters`（`node:util`）剥离 ANSI 序列，再移除剩余 C0/C1 控制字符（`/[\x00-\x1f\x7f-\x9f]/g`）。
- `sanitizeInlineText(raw: string): string`：剥离 VT 序列，将 `\r`/`\n`/`\t` 折叠为单个空格，移除其余控制字符并 `trim()`。
- **保守宽度估算 `charDisplayWidth(ch: string): number`**（防 `pi-tui` 超宽崩溃）：
  - 可打印 ASCII（`0x20–0x7e`）→ `1`；
  - 已实测 1 列固定 UI 字符（`⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✓✗…·•│`）→ `1`；
  - 其余所有非 ASCII Unicode 码点（含中文、全角、Emoji 及不确定字符）→ **保守按 `2` 列计算**（宁可略早截断，绝不低估触发 `pi-tui-crash.log`）。
- `truncateToWidth(raw: string, maxCols: number, ellipsis = "…"): string`：若 `maxCols <= 0` 返回 `""`；若 `maxCols === 1` 且超宽直接返回 `ellipsis`（或 1 列字符）；按保守宽度累加，超出时保留末尾 `ellipsis` 截断，严格保证输出宽度 `<= maxCols`。
- `wrapToWidth(raw: string, maxCols: number): string[]`：供展开态自定义工具使用。按 `\r?\n` 分行（保留原有换行与缩进），对每行剥离 VT 序列与除 `\t` 外的控制字符（`\t` 展为 2 空格），再按保守宽度软折行，确保每行 `<= Math.max(1, maxCols)`。常规宽度下不丢内容；当 `maxCols === 1` 遇到 2 列字符（如中文/Emoji）无法同时满足完整保留与不超宽时，允许以 1 列占位符（如 `"…"`）降级。
- **铁律**：所有自绘行（包括汇总行、错误标题、固定前缀、尾部元信息、软折行）都必须**先截断/折行再调用 `theme.fg(...)` 上色**。
- `formatElapsed(elapsedMs: number): string`：`< 1h` 输出 `MM:SS`，`>= 1h` 输出 `HH:MM:SS`，负值钳位到 `00:00`。
- `formatTimeoutCompact(timeoutSeconds: number): string`：整小时 `15h`，整分钟 `10m`，其余如 `1h30m`、`90s`。
- `firstNonEmptyLine(raw: string): string | undefined`：按 `\r?\n` 分行，对每行执行 `sanitizeInlineText`，返回首条非空字符串（供报错工具折叠行拼接**首条非空输出预览**；注意**不要**对 `bg-task-done` 的 `message.content` 调用，因其首行固定为 `[bg-task-done] Task ...`）。

### 3.2 子项 A · 后台任务动态 Widget（`async-bash.ts` + `bg-task-manager.ts` + `index.ts`）

1. **补充 `timeoutSeconds` 字段**（[extensions/lib/bg-task-manager.ts](../../extensions/lib/bg-task-manager.ts#L98-L106)）：
   - `BgTaskRecord` 增加 `timeoutSeconds: number`；`runBash()` 构造 `record` 时（第 1199–1212 行）写入已校验的 `timeoutSeconds`（`+2` 行）。
2. **纯格式化函数**（导出供单测直接覆盖）：
   - `formatBgWidgetLines(tasks, currentBranchEpoch, nowMs, frameIndex, width, colorize?)`：
     - 过滤 `t.status === "running"`，按 `startedAt` 升序（相同时按 `id` 升序）保证行序稳定；
     - 最多展开 `MAX_BG_WIDGET_ROWS = 3` 行，示例：
       ```text
       ⠋ bg-1-a3f892 · 02:14:35 / 15h · npm run eval
       ```
       若 `t.branchEpoch !== currentBranchEpoch`，追加 `[other branch]`（`warning` 色）；
     - 宽度预算：`cols = Math.max(1, width)`，先按纯文本扣减前缀与标记宽度，剩余预算用于 `truncateToWidth(sanitizeInlineText(t.command), remain)`；若极窄导致 `remain <= 0`，直接对整行纯文本执行 `truncateToWidth(fullPlain, cols)` 再上色；
     - 超出 3 个时追加第 4 行：`… 另有 ${extra} 个后台任务（/tasks 查看）`，**同样必须经 `truncateToWidth(..., cols)`** 后再以 `muted` 色输出。
3. **单挂载记录生命周期（按 `ctx.ui` 识别）**：
   - 在 `registerAsyncBash` 闭包内仅维护单个挂载记录：
     ```ts
     let mountedWidget: {
       ui: ExtensionContext["ui"];
       requestRender: () => void;
       dispose: () => void;
     } | undefined;
     ```
   - 常量：`BG_WIDGET_KEY = "bg-tasks"`、`BG_WIDGET_INTERVAL_MS = 200`（5 FPS，10 帧 2 秒一圈）、`SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]`。
   - `disposeWidget()`：
     ```ts
     const current = mountedWidget;
     mountedWidget = undefined;
     if (!current) return;
     current.dispose();
     current.ui.setWidget(BG_WIDGET_KEY, undefined);
     ```
     （注意通过 `current.ui` 卸载，避免对新 `ctx.ui` 误卸载；若宿主已在 `/reload` 的 `resetExtensionUI()` 中提前调用了 `dispose()`，`mountedWidget` 已被清为 `undefined`，`disposeWidget()` 为安全幂等空操作。）
   - 改造 `refreshStatus(ctx?)`：
     - 若 `ctx` 存在则更新 `latestCtx = ctx`；
     - 若 `state.shuttingDown` → 调用 `disposeWidget()` 并**立即返回**（防止 `BgTaskManager.shutdown()` 期间 `onTaskUpdated` 重新挂载）；
     - 取 `targetCtx = ctx ?? latestCtx`；若缺失或 `!targetCtx.hasUI` → 返回；
     - 获取 `running = manager.listTasks().filter((t) => t.status === "running")`；
     - **非 TUI 分支（`targetCtx.mode !== "tui"`，如 `rpc`）**：若 `mountedWidget` 存在先 `disposeWidget()`；保持 `targetCtx.ui.setStatus(BG_WIDGET_KEY, running.length > 0 ? \`bg:${running.length}\` : undefined)`；
     - **TUI 分支（`targetCtx.mode === "tui"`）**：
       - 清空底栏重复项：`targetCtx.ui.setStatus(BG_WIDGET_KEY, undefined)`；
       - 若 `running.length === 0` → `disposeWidget()`；
       - 若 `running.length > 0`：
         - 若 `mountedWidget?.ui === targetCtx.ui` → 仅调 `mountedWidget.requestRender()`，**不重建组件**（spinner 不跳帧重置）；
         - 否则：先 `disposeWidget()`（若曾挂在旧 `ui` 上），再调 `targetCtx.ui.setWidget(BG_WIDGET_KEY, (tui, theme) => { ... }, { placement: "aboveEditor" })`。factory 创建组件时**同步写入 `mountedWidget`**，内部持有 `frameIndex` 与 `setInterval(..., 200)`（调用 `timer.unref?.()`，每次 tick 递增 `frameIndex` 并调用 `tui.requestRender()`），提供幂等 `dispose()` 清理 timer 并在 `mountedWidget?.dispose === dispose` 时置空 `mountedWidget`，同时提供 `invalidate()`（无缓存时可为空实现）；`render(width)` 实时读取 `manager.listTasks()`，无过期缓存。
   - **退出顺序**（[extensions/index.ts:91-96](../../extensions/index.ts#L91-L96)）：`session_shutdown` 必须**先** `state.shuttingDown = true; asyncBash.disposeWidget();`，**再** `await asyncBash.manager.shutdown(); state.bgTasks.clear();`。
4. **`bg-task-done` 唤醒消息单行渲染**（约 25–30 行，在 `registerAsyncBash` 内调用）：
   - 仅当 `typeof pi.registerMessageRenderer === "function"` 时注册 `pi.registerMessageRenderer("bg-task-done", (message, options, theme) => ...)`。
   - 若 `options.expanded === true` → 返回 `undefined`，交由 Pi 原生紫色 `Box` 展示完整输出尾与 `logPath`（极窄屏行为由宿主原生 `Box` 负责，不在本组件验收范围内）。
   - 若 `!options.expanded`：读取 `message.details`（若非对象或缺少 `taskId` / `status`，返回 `undefined` 回退原生渲染），返回的组件同样提供 `invalidate()`（空实现）：
     - **状态标签优先级**：先判断 `status === "timed_out"`（输出 `timed_out`）与 `status === "cancelled"`（输出 `cancelled`），再判断退出码（[bg-task-manager.ts:1411-1419](../../extensions/lib/bg-task-manager.ts#L1411-L1419) 允许 shell 已正常退出、后代持续写入而出现 `timed_out + exitCode === 0`）；
     - **成功**（`status === "completed" && exitCode === 0`）：绿色 `✓` + `taskId` + `exit 0` + 耗时（`formatElapsed`）+ 截断后的命令预览；
     - **非成功**（`status !== "completed" || exitCode !== 0`）：红色 `✗` + 红色 `taskId` + 状态标签（`timed_out` / `cancelled` / `exit <n>`）+ 耗时 + 截断后的命令预览；若存在 `fileError`（**表示日志文件写入失败，而非进程报错**）可展示 `fileError`。**不要**对 `message.content` 调用 `firstNonEmptyLine`（首行固定为 `[bg-task-done] Task ...`）。示例：`✗ bg-1-a3f892 · timed_out · 02:14:35 · npm run eval`；
     - 同样对纯文本先按 `width` 执行 `truncateToWidth` 再上色，确保自定义折叠行 `visibleWidth <= width`。
     - *(说明：`CustomMessageComponent` 不包裹 `MouseRegion`，按 `Ctrl+O` 展开/收起；当前 `killTask()` 会抑制完成通知（[bg-task-manager.ts:1160](../../extensions/lib/bg-task-manager.ts#L1160)），`cancelled` 仅做兼容渲染，不要求普通取消操作发出唤醒消息。)*

### 3.3 公共异步配置复用（`extensions/lib/pi-config.ts`）
直接复用现有异步 `readConfigFile`，**无需新增同步读取逻辑**（与[阶段 6](../phases/phase-6.md) 规划 100% 对齐）：
```json
{
  "piKit": {
    "ui": {
      "compactTools": true,
      "bell": true
    }
  }
}
```
- 从 [extensions/lib/web-search-config.ts](../../extensions/lib/web-search-config.ts#L10-L34) 抽离 `isJsonObject`、`readConfigFile` 到 `extensions/lib/pi-config.ts`（若阶段 6 已先合入则直接追加 `loadUiConfig`）。
- 新增 `loadUiConfig(env = process.env): Promise<{ compactTools: boolean; bell: boolean }>`：仅读全局 `resolveAgentDir(env)` 下的 `settings.json`（忽略项目 `.pi/settings.json`）；缺失或字段缺省返回 `{ compactTools: true, bell: true }`；`piKit` / `piKit.ui` / `compactTools` / `bell` 非法时抛出仅含文件名与字段路径的脱敏错误。
- 在 `extensions/index.ts` 将默认导出改为 `export default async function (pi: ExtensionAPI): Promise<void>`（保持既有工具注册顺序不变）：
  - 在注册阶段 `try { uiConfig = await loadUiConfig(); } catch (err) { uiConfig = { compactTools: false, bell: false }; uiConfigError = ...; }`——**绝不让配置异常逃出扩展工厂**，避免 Pi 丢弃 `/plan`、`async-bash` 等全部注册结果；
  - 在 `session_start` 中若 `uiConfigError` 非空且 `ctx.hasUI`，调用 `ctx.ui.notify(uiConfigError, "error")` 提示用户；用户修改 `settings.json` 后通过 `/reload` 生效。

### 3.4 子项 B · 工具调用单行折叠渲染器（`extensions/modules/compact-tools.ts`，约 150–195 行）

1. **注册与关闭透传**：
   - `registerCompactTools(pi, options: { enabled: boolean })`；若 `!options.enabled || typeof pi.registerToolRenderer !== "function"` 则直接返回（**不调用 `registerToolRenderer`**，零开销、100% 原生行为）。
   - `resolver(toolName, next)`：调用 `const base = next()`；返回 `{ renderShell: "self", renderCall, renderResult }`。
2. **状态、`lastComponent` 与统一展开态包装（R5、R7）**：
   - 模块级 `compactComponents = new WeakSet<object>()`、`innerComponents = new WeakMap<object, Component>()`（用于展开态外壳映射回内层原生 `Component`，让展开态流式更新继续复用原生 `Text`/`Container`）与 `rowMeta = new WeakMap<object, RowMeta>()`（以 `context.state` 为 key，**绝不向 `context.state` 写入任何属性**）：
     ```ts
     interface RowMeta {
       hasResult: boolean;
       lineCount: number;
       hint?: string;
       errorPreview?: string;
       initializedShellTimer?: boolean;
       delegatedShellPartial?: boolean;
     }
     ```
     **约束**：`getRowMeta(state)` 必须按 `context.state` 获取并**原地更新**字段，禁止在 `renderResult` 中创建新对象替换而丢失 `initializedShellTimer` / `delegatedShellPartial`。
   - `delegateContext(ctx, expanded?)`：若 `ctx.lastComponent` 在 `compactComponents` 中，取出 `innerComponents.get(ctx.lastComponent)`（展开态外壳返回内层原生组件，单行/空组件返回 `undefined`）；**无论是否传入 `expanded`**，均返回已还原 `lastComponent` 的上下文：
     ```ts
     return { ...ctx, lastComponent, expanded: expanded ?? ctx.expanded };
     ```
   - **是否绘制左侧竖线（R7）**：跳过自绘壳体及缺失 definition 的历史 `edit`（避免给自带 `Box` 的 `edit` 叠加双边框；已核实 8 个内置工具中仅 `edit` 使用 `"self"`）：
     ```ts
     const showBar =
       base?.renderShell !== "self" &&
       !(toolName === "edit" && base?.renderShell === undefined);
     ```
   - **统一展开态包装 `wrapExpanded(child, { isCall, isError, showBar, barColor, theme })`（R5）**：所有展开态组件（**含 `edit`**，仅 `showBar = false`）均经此包装以获得统一极窄屏保护。每次渲染**复用内层 `child`、创建新的轻量外壳**（使 `barColor` 随 `context.isError` 实时更新，例如 partial 转最终报错时竖线变红），经 `markCompact` 登记并写入 `innerComponents.set(wrapper, child)`：
     ```ts
     render(width) {
       if (width < 4) {
         return isCall ? [isError ? "✗" : "…"] : [];
       }
       if (!showBar) return child.render(width);
       const prefix = theme.fg(barColor, "│ ");
       return child.render(width - 2).map((line) => prefix + line);
     }
     ```
     - `invalidate()`：转发 `child.invalidate?.()`。
     - 降级仅发生在最终 `render(width)`，原生 `renderCall` / `renderResult` 仍正常委派，不影响定时器清理；窗口拉宽后直接恢复完整内容。
   - `EMPTY_COMPONENT = markCompact({ render: () => [], invalidate() {} })`（注：所有自绘 `Component` 均须提供 `invalidate()`，无缓存时为空实现）。
   - `isShellTool(name)`：`name === "bash" || name === "powershell"`。
3. **`bash` / `powershell` 原生定时器生命周期防泄漏（R1）**：
   - `renderCall` 的初始化与展开委派合并为第 6 步中的**单个互斥分支**（每次渲染最多调用一次 `base.renderCall`，且**仅当 `context.executionStarted === true`** 时置 `meta.initializedShellTimer = true`）。
   - 在 `renderResult` 中，若 `isShellTool(toolName) && options.isPartial && expanded && base?.renderResult`：标记 `meta.delegatedShellPartial = true`。
   - 在 `renderResult` 中，若 `isShellTool(toolName) && !options.isPartial && meta.delegatedShellPartial && !expanded && base?.renderResult`：无论成功还是报错（原生清理条件为 `!isPartial || context.isError`，`core/tools/render-utils.js:121-132`），只要当前已折叠，仍**调用一次 `base.renderResult(result, options, theme, delegateContext(context))` 触发原生 `toolTimerText` 清理 `setInterval`**，将 `meta.delegatedShellPartial = false`，丢弃返回组件后再返回 `EMPTY_COMPONENT`。
4. **折叠/展开判定（报错默认收起，支持展开与再收起）**：
   - `const expanded = context.expanded;`（在 `renderResult` 中为 `options.expanded || context.expanded`）——**不再被 `context.isError` 强制锁定展开**，报错工具与普通工具一样默认收起为 1 行，点击或 `Ctrl+O` 可自由展开和收起。
   - 展开时（`expanded === true`）委派给 `base.renderCall` / `base.renderResult`，同时覆盖 `options.expanded = true` 与 `context.expanded = true`（确保 `bash`/`read`/`grep`/`find`/`write` 完整输出，不截断末 5 行），并统一以 `wrapExpanded` 包装（非自绘壳体按状态显示 `borderMuted` 或 `error` 红色 `│ `）。
5. **`renderResult` 实现**：
   - 提取 `result.content` 文本计算 `lineCount`（空文本为 `0`）；若 `context.isError` 则记录 `meta.errorPreview = firstNonEmptyLine(outputText)`（否则置 `undefined`；该字段为**首条非空输出预览**，不一定等于根因错误行，例如 `async-bash.ts:501-511` 将退出码附在末尾、`npm test` 首行可能为 banner——接受此局限，不引入额外错误解析规则）；识别 `details` 简短提示：
     - `bash` 且 `details?.backgrounded === true && details.taskId` → `hint = String(details.taskId)`（ID 已带 `bg-` 前缀，不再重复加 `bg:`）；
     - `subagent` 且 `details?.turns` → `hint = \`${details.turns} turns\``；
     - `web_search` 且 `typeof details?.count === "number"` → `hint = \`${details.count} results\``；
   - 原地更新 `meta.hasResult = true; meta.lineCount = lineCount; meta.hint = hint;`。
   - 若 `!expanded`：完成上述 R1 清理检查后返回 `EMPTY_COMPONENT`。
   - 若 `expanded`：
     - 若 `base?.renderResult` 存在：调用 `base.renderResult(result, { ...options, expanded: true }, theme, delegateContext(context, true))`（若为 shell 工具且 `!options.isPartial` 顺手清 `meta.delegatedShellPartial = false`）；否则（自定义工具）返回 `markCompact` 组件（含 `invalidate() {}`），用 `wrapToWidth(outputText, width)` 软折行并以 `theme.fg("toolOutput", line)` 输出（保留换行与缩进）。
     - 统一返回 `wrapExpanded(child, { isCall: false, isError: context.isError, showBar, barColor: context.isError ? "error" : "borderMuted", theme })`。
6. **`renderCall` 实现（R6 互斥分支）**：
   - 展开与 shell 时钟初始化合并为互斥分支（避免参数流式生成 `executionStarted === false` 期间展开导致 `initializedShellTimer` 提前置位，也避免单次渲染重复调用 `base.renderCall`）：
     ```ts
     if (expanded) {
       const child = base?.renderCall
         ? base.renderCall(args, theme, delegateContext(context, true))
         : renderCustomExpandedCall(toolName, args, theme); // 完整参数（JSON.stringify(args, null, 2) 或多行键值），经 wrapToWidth 软折行，不能截断丢失 subagent.task 等长参数，含 invalidate() {}
       if (isShellTool(toolName) && context.executionStarted && base?.renderCall) {
         meta.initializedShellTimer = true;
       }
       return wrapExpanded(child, {
         isCall: true,
         isError: context.isError,
         showBar,
         barColor: context.isError ? "error" : "borderMuted",
         theme,
       });
     }
     if (isShellTool(toolName) && context.executionStarted && !meta.initializedShellTimer && base?.renderCall) {
       base.renderCall(args, theme, delegateContext(context));
       meta.initializedShellTimer = true;
     }
     ```
   - 若 `!expanded`：返回 `markCompact` 单行组件（含 `invalidate() {}`），其 `render(width)` 延迟读取 `rowMeta.get(context.state)`：
     - **图标与颜色**：
       - `context.isError` → 红色 `✗`（`error`），工具名与首条非空输出预览同样用 `error` 色突出；
       - `meta.hasResult && !context.isPartial` → 绿色 `✓`（`success`）；
       - 其余（含尚未收到结果的运行中态及 `/export` 顺序导出）→ 中性图标 `•`（`accent`）。
     - **目标摘要 `summarizeToolArgs(toolName, args)`**（极简 `switch`，未知工具取首个非空字符串参数）：
       - `read` / `write` / `edit`：`args.path`（`read` 若有 `offset` 附 `:${offset}`）；`bash`：`args.command`；`grep`：`args.pattern`；`find` / `ls`：`args.path ?? args.pattern`；`subagent`：`args.agent`；`bg_task`：`${args.action} ${args.taskId ?? ""}`；`web_search`：`args.query`；`web_fetch`：`args.url`。
     - **尾部元信息**：
       - 正常：`context.durationMs`（如 `0.4s` / `12ms`）+（`meta.hasResult` 时）`meta.hint ?? \`${meta.lineCount} lines\``（`muted`）；
       - 报错：`context.durationMs` + 优先显示 `meta.errorPreview`（首条非空输出预览，红色截断），无非空文本时回退 `${meta.lineCount} lines`。
     - **宽度保护**：按 `width` 先分配固定前后缀，剩余给目标摘要（报错时与 `errorPreview` 合理平分/截断）；若固定前后缀本身超出 `width`，对整行纯文本执行 `truncateToWidth(fullPlain, Math.max(1, width))` 后再上色，确保绝不超宽。
     - **样例**：
       ```text
        • bash npm test
        ✓ read extensions/index.ts · 12ms · 97 lines
        ✓ bash npm run eval · 10.0s · bg-1-a3f892
        ✓ subagent reviewer · 14.2s · 4 turns
        ✗ read foo.ts · 2ms · ENOENT: no such file…
        ✗ bash npm test · 1.2s · AssertionError: expected 1…
       ```

### 3.5 子项 C · Agent 任务完工终端响铃（`extensions/index.ts`，约 15 行）

不新增文件，在 [extensions/index.ts](../../extensions/index.ts) 中直接导出纯判断函数并注册监听：
```ts
export function shouldEmitCompletionBell(
  state: RuntimeState,
  event: { aborted: boolean },
  ctx: Pick<ExtensionContext, "mode" | "isIdle" | "hasPendingMessages">,
  isTTY: boolean,
): boolean {
  if (state.shuttingDown || event.aborted) return false;
  if (ctx.mode !== "tui" || !isTTY) return false;
  if (state.goal.active || !ctx.isIdle() || ctx.hasPendingMessages()) return false;
  for (const task of state.bgTasks.values()) {
    if (
      task.status === "running" &&
      task.branchEpoch === state.branchEpoch &&
      !task.goalRunId
    ) {
      return false;
    }
  }
  return true;
}
```
- **注册位置与过滤说明（R8）**：
  - 必须在 `registerGoalMode(pi, state)` **之后**注册（Pi 按注册顺序逐个 `await handler`）：确保 `goal-mode` 的 `agent_settled` 钩子（[extensions/modules/goal-mode.ts:530-556](../../extensions/modules/goal-mode.ts#L530-L556)）先执行 `tryDispatchPendingGoalWake` 与中止处理——**成功派发续跑时 `state.goal.active` 保持 `true`（跳过响铃），预算不可用转为 `exhausted` 时 `active` 变为 `false`（触发响铃）**。
  - **为什么加 `!task.goalRunId`（R8）**：执行到循环时 `state.goal.active` 已为 `false`。按 [extensions/lib/goal-state.ts:188-192](../../extensions/lib/goal-state.ts#L188-L192)，已终结 Goal（`exhausted` / `completed` / 异常 `stopped`）所属的残留后台任务完成后会返回 `triggerTurn: false`，不会再唤醒 Agent；若不排除，会导致永久漏响（仅排除带 `goalRunId` 的任务，不排除普通非 Goal 后台任务，与 `decideGoalWake()` 契约完全一致）。
  - `ctx.isIdle()` 与 `ctx.hasPendingMessages()` 为轻量过滤条件（后者仅覆盖用户 steering/follow-up 队列，不统计 `sendCustomMessage` 或 `_deferredSettledActions`）。
  ```ts
  if (uiConfig.bell) {
    pi.on("agent_settled", (event, ctx) => {
      if (shouldEmitCompletionBell(state, event, ctx, Boolean(process.stdout.isTTY))) {
        process.stdout.write("\x07");
      }
    });
  }
  ```
- **各场景行为（R9：以 `agent_settled.aborted` 为唯一中止判据，不监听物理按键）**：

  | 操作 / 场景 | 预期行为 |
  | :--- | :--- |
  | 普通任务正常结束，或 provider 请求失败且停止重试 | 响 1 次（仅 `tui + isTTY`） |
  | 启动前模型/认证校验失败（未进入 run） | 不响 |
  | 推理期间按 `Escape`（`session.abort()` → `aborted=true`） | 不响 |
  | 自动重试等待/自动压缩期间按 `Escape`（`abortRetry()` / `abortCompaction()`） | 若宿主以 `aborted=false` 结算则可能响（接受该宿主语义） |
  | 当前分支有普通（非 Goal）`running` 后台任务 | 不响，待全部结束且唤醒处理完后再响 1 次；旧 `branchEpoch` 任务不阻塞（[async-bash.ts:318-320](../../extensions/modules/async-bash.ts#L318-L320)） |
  | `/goal` 轮间续跑、`waiting_bg` 或间隙唤醒成功派发 | 不响 |
  | `/goal` 终结（`completed` / `exhausted` / 异常 `stopped`），即使仍有其残留后台任务（`goalRunId`） | 响 1 次；晚到完成消息不再响 |
  | `/goal stop`（处于 `waiting_bg`） | 不响 |
  | `/goal stop`（仍在流式推理中） | 仅改状态不调 `abort()`（[goal-mode.ts:172-184](../../extensions/modules/goal-mode.ts#L172-L184)），当前 run 正常结束后可能响 1 次 |
  | `/goal status`、`/tasks`、`/plan`、`/reload`、`/compact` | 命令本身不响；若斜杠命令启动了新 run，按正常结算规则处理 |
- **已知取舍（不额外引入复杂状态机）**：
  1. 同一分支内若常驻挂着普通（非 Goal）`running` 后台服务/watcher，期间该分支普通短任务完工响铃也会被抑制（`async-bash` 面向一次性长命令，不为此引入每轮 `taskId` 追踪）。
  2. 扩展不探测 `tmux` 激活窗口，也不修改 `~/.tmux.conf`；“仅提醒其他窗口 / 仅高亮不发声”由用户在 `~/.tmux.conf` 中自行配置（见第 6 节）。
  3. 若其他扩展注册了 `async` `agent_settled` 钩子且普通后台任务恰好在其 `await` 间隙结束，`_deferredSettledActions` 暂存唤醒可能引发 1 次额外响铃（属极罕见竞态，不为此增设异步状态机）；另 `state.shuttingDown` 守卫保留，但宿主交互退出请求可能早于 `session_shutdown`，不为此增加额外退出状态跟踪。

---

## 4. 文件改动清单与规模预估

| 文件 | 操作 | 预估行数 | 说明 |
| :--- | :--- | ---: | :--- |
| `extensions/lib/tui-text.ts` | 新增 | 60–75 | `stripVTControlCharacters` 清洗、保守宽字符估算、`truncateToWidth`、`wrapToWidth`、`firstNonEmptyLine` 与时长格式化 |
| `extensions/lib/bg-task-manager.ts` | 修改 | +2 | `BgTaskRecord` 增加 `timeoutSeconds: number` 并在 `runBash` 写入 |
| `extensions/modules/async-bash.ts` | 修改 | +100–130 | `formatBgWidgetLines`、`mountedWidget`（`200ms`，按 `ctx.ui` 判定）、`state.shuttingDown` 守卫、TUI 替换底栏 / RPC 保留、`disposeWidget()` 与 `bg-task-done` 单行消息渲染 |
| `extensions/lib/pi-config.ts` | 新增（若阶段 6 未合入） | 45–60 | 抽离异步 `isJsonObject` / `readConfigFile`，新增 `loadUiConfig` |
| `extensions/lib/web-search-config.ts` | 修改 | ±15 | 复用 `pi-config.ts`（零行为变化） |
| `extensions/modules/compact-tools.ts` | 新增 | 150–195 | `registerToolRenderer` 单行摘要、报错默认收起（红 `✗` + 首条非空输出预览）、`wrapExpanded`（左侧竖线 `│ ` + R5 窄屏保护 + R7 `edit` 缺失定义特例）、R1/R6 定时器生命周期、`lastComponent` 隔离、自定义工具展开完整参数与结果 |
| `extensions/index.ts` | 修改 | +28–35 | 改为 `async` 扩展工厂读取 `loadUiConfig`（`try/catch` 回退 + `session_start` 通知）、注册 `compact-tools`、导出 `shouldEmitCompletionBell` 并在 `registerGoalMode` 之后注册 `agent_settled` 响铃、`session_shutdown` 先 `disposeWidget()` 再 `manager.shutdown()` |
| `tests/tui-ui.test.ts` | 新增 | 265–375 | 完整单测（含响铃过滤、R8 残留任务、注册顺序与 BEL 字节）与真实 Pi `1.10.0` 组件兼容性校验 |
| **合计** | 4 新增 / 4 修改 | **约 640–875 行**（生产 ~375–505，测试 ~265–375） | 零新增运行时依赖 |

> 注：以上行数为规模参考而非硬性上限；测试代码因涉及真实宿主组件、定时器、生命周期与配置组合，允许合理超出，优先保证关键行为覆盖并避免大量重复 Mock。

---

## 5. 分阶段实现规划与验收

> **版本注意**：仓库 `node_modules/@earendil-works/pi-coding-agent` 当前为 `1.8.0`，本机官方 `pi` 安装为 **`1.10.0`**。除纯单测与 RPC E2E 外，验收时须直接针对本机 `1.10.0` 的 `visibleWidth` 与 `ToolExecutionComponent` 做一次宿主兼容性校验（若该路径不存在则跳过并在输出中注明）。

### 阶段 1 · 共享文本工具 + 后台任务动态 Widget + `bg-task-done` 渲染（子项 A）
- **改动点**：`extensions/lib/tui-text.ts`、`extensions/lib/bg-task-manager.ts`、`extensions/modules/async-bash.ts`、`extensions/index.ts`（`session_shutdown` 先 `disposeWidget()` 再 `manager.shutdown()`）、`tests/tui-ui.test.ts`。
- **必测验收用例**：
  1. 每次传入**不同 `ctx` 对象但共享同一 `ctx.ui`**：`0→1→2→1→0` 仅挂载 1 次；
  2. 宿主提前调用 `dispose()`（模拟 `/reload` 的 `resetExtensionUI()`），随后 `session_shutdown` 且期间触发 `onTaskUpdated`：无残留 timer、不重新挂载；
  3. `session_tree` 切分支时任务仍在运行：标出 `[other branch]`，动画不中断；
  4. 4 个后台任务（含中文/Emoji/ANSI），终端宽度 `1 / 5 / 10 / 20 / 30 / 80 / 120`：所有行经 Pi `1.10.0` `visibleWidth()` 校验均 `<= width`；
  5. `bg-task-done` 消息渲染：成功折叠返回 1 行绿色 `✓`、失败/超时折叠返回 1 行红色 `✗`（**含 `timed_out + exitCode === 0` 仍显示 `timed_out` 而非 `exit 0`**，有 `fileError` 时展示日志错误，且不扫描 `message.content`）；自定义折叠行均满足 `visibleWidth <= width`（不验收原生展开 `Box` 的极窄屏）；`expanded: true` 或缺少 `details` 时返回 `undefined` 回退原生框；
  6. RPC 模式仅调 `setStatus`，不调 `setWidget` factory；
  7. 运行 `node --test --test-isolation=none tests/tui-ui.test.ts tests/bg-task-manager.test.ts tests/async-bash-e2e.test.ts` 全绿。
- **提交**：`feat(async-bash): show animated above-editor widget for background tasks in TUI`。

### 阶段 2a · 公共异步配置抽离与任务完工响铃（子项 C）
- **改动点**：`extensions/lib/pi-config.ts`、`extensions/lib/web-search-config.ts`、`extensions/index.ts`（`async` 工厂 + `try/catch` + `session_start` 通知 + `shouldEmitCompletionBell` 与 `agent_settled` 响铃）、`tests/tui-ui.test.ts`。
- **验收条件**：
  - **配置与独立性**：`compactTools` 与 `bell` 均缺省 `true`；`compactTools = false, bell = true` 仍注册响铃，`bell = false` 时 `loadUiConfig()` 仍返回 `compactTools: true`（“不妨碍工具折叠注册”的运行时交叉验收延后至阶段 2b）；非法 `piKit` / `piKit.ui` / 任一字段类型及损坏 JSON 均返回脱敏错误并回退 `{ compactTools: false, bell: false }` 且不影响其他扩展注册；忽略工作区 `.pi/settings.json`；重载后使用新配置，单次结算不重复响铃；
  - **注册顺序**：`bell = false` 时仍保留 `goal-mode` 自身的 `agent_settled` handler（**不能断言总数为 0**）；`bell = true` 时在其**之后**追加 1 个响铃 handler；
  - **过滤与实际字节**：`tui + isTTY` 正常结束（含 `aborted = false` 错误结束）捕获写入值，断言**恰好一次、单字节 `0x07`、无换行**；`rpc`/非 TTY/`shuttingDown`/`aborted = true`/`!isIdle()`/`hasPendingMessages()` 时不响；
  - **Goal 与 R8 残留后台任务**：顺序执行真实 `goal-mode` handler 与响铃 handler，成功派发 `goal-wake` 时不响；`exhausted` / `completed` / 错误 `stopped` 且仅残留 Goal 所属 `running` 任务（`goalRunId`）时响 1 次（晚到完成消息不再响）；当前分支存在普通（非 Goal）`running` 后台任务时不响；旧 `branchEpoch` 存在 `running` 后台任务时照常响；
  - **回归与真机抽查**：`node --test tests/web-search.test.ts tests/tui-ui.test.ts` 全绿；在真实 `pi` 终端抽查一次普通任务、一次后台任务自动唤醒、一次 `/goal` 多轮结束及一次推理期间 `Escape` 中止。
- **提交**：`feat(ui): share async global config and add settled completion bell`。

### 阶段 2b · 工具调用单行折叠渲染器（子项 B）
- **改动点**：`extensions/modules/compact-tools.ts`、`extensions/index.ts`、`tests/tui-ui.test.ts`。
- **必测验收用例**（含真实 Pi `1.10.0` `ToolExecutionComponent` 兼容性校验；因宿主 `tool-execution.js:234-266` 会捕获 renderer 异常并静默回退，**所有用例须断言预期内容、竖线颜色、组件复用与 timer 状态，不能仅断言“不抛异常”**）：
  1. `compactTools = false`：断言 `registerToolRenderer` 注册次数为 **0**；`bell = false, compactTools = true` 时 `registerToolRenderer` 仍正常注册（补齐阶段 2a 的运行时交叉验收）；
  2. 折叠态 `renderCall` 返回 1 行、`renderResult` 返回 `EMPTY_COMPONENT`（其 `render(width)` 返回 `[]`），`renderResult` 写入的 `lineCount` / `hint` 在 `renderCall` 的 `render(width)` 中可见；
  3. **R1 / R6 定时器生命周期**：`bash` 运行中（partial）展开 → 折叠 → 成功/失败结束，确认原生每秒 `setInterval` 已被清理；另测**参数生成期间展开（`executionStarted = false`）→ 执行前收起 → 开始执行（`executionStarted = true`）**，确认原生 `startedAt` 已初始化；
  4. **报错默认收起与展开**：`bash` / `read` 失败且输出 12 行（`expanded = false, isError = true`），默认折叠为 1 行红色 `✗` + 首条非空输出预览；切换 `expanded = true` 后首行与末行同时可见且每行左侧带红色 `│ `；再切回 `expanded = false` 可重新收起；
  5. **展开态左侧竖线与 R5/R7 保护**：普通 `bash` 展开带 `borderMuted` `│ `；**`partial` 展开 → 最终报错保持展开，确认内层组件复用且竖线切换为红色**；`edit`（`renderShell: "self"`）及**缺失 definition 的历史 `edit`** 均不叠加双竖线且彩色 diff 正常；`width = 1 / 2 / 3 / 4`（含中文/Emoji 及 `edit` 报错输出）下所有行 `visibleWidth <= width`；`bash` 展开态流式更新复用内层 `Text`/`Container`；`bash` 折叠→展开不抛 `TypeError`；`context.state` 无多余扩展键；
  6. **自定义工具展开完整性**：`subagent` 长 `task` 参数与长报告展开后完整软折行可读，所有行 `visibleWidth <= width`；
  7. 全量回归：`node --test --test-isolation=none tests/*.test.ts` 与 `node --test evals/*.test.ts` 全绿（含 `phase1-pi-e2e` / `goal-e2e` 静态前缀稳定）。
  8. **真机 TUI 抽查**：启动 `pi` 跑 `sleep 20` + 连续 `read`/`edit`/`bash`/报错 `bash` + `/resume` + `/reload` + `/export`（确认无永久运行中图标）。
- **提交**：`feat(ui): add compact single-line tool renderer with on-demand expand`。

---

## 6. 顺带的零代码 / 宿主环境提示

- **在 `tmux` 中仅提醒后台窗口（推荐配置）**：
  ```tmux
  # ~/.tmux.conf（当前窗口不响、后台窗口转发 BEL 且标签反色 + !）
  set -g bell-action other
  # 若仅希望后台窗口状态栏反色 + !、完全不向终端转发声音，可改用：
  # set -g bell-action none
  ```
  本机 `tmux 3.5a` 默认已开启 `monitor-bell on` 与 `window-status-bell-style reverse`（实测切到后台窗口后 `window_bell_flag` 自动清零，手动窗口名保持不变），但 `bell-action` 默认为 `any`（`visual-bell` 为 `off`）。三种模式实测对比：

  | `bell-action` | 当前窗口转发 BEL | 后台窗口转发 BEL | 后台窗口反色及 `!` |
  | :--- | :---: | :---: | :---: |
  | `any`（默认） | 是 | 是 | 是 |
  | `other` | 否 | 是 | 是 |
  | `none` | 否 | 否 | 是 |

  添加后执行 `tmux source-file ~/.tmux.conf`（或临时运行 `tmux set -g bell-action other`）生效。注：“当前窗口”指 `tmux` 会话中的当前 window（同一 window 内切 pane 不算切换 window）；终端最终是否发声仍取决于外层终端设置。在非 `tmux` 终端中，`\x07` 按终端自身设置响应；如需关闭，在 `~/.pi/agent/settings.json` 中设 `"piKit": { "ui": { "bell": false } }` 并执行 `/reload`。
- **隐藏思考块（thinking）**：可在 `~/.pi/agent/settings.json` 中启用 Pi 原生选项（或随时按 `Ctrl+T` 切换）：
  ```json
  {
    "hideThinkingBlock": true
  }
  ```

---

## 7. 验收记录与收尾清单

### 7.1 首轮独立验收（基线 `ea71268`）
- **三阶段提交**：阶段 1 `b374bef`、阶段 2a `9e24f58`、阶段 2b `ea71268`（共 8 文件，`+2780/-41`，其中生产净增约 880 行、测试 1,899 行）。
- **验证结果**：`node --test --test-isolation=none tests/*.test.ts`（138/138）、`node --test evals/*.test.ts`（11/11）、`git diff --check 19a54f9..HEAD` 全通过；在真实 Pi `1.10.0` + 隔离 `tmux` + 本地 Mock 模型下，后台 Widget、单行折叠、报错摘要与展开、鼠标单击与 `Ctrl+O`、`edit` 彩色 diff、`bg-task-done` 唤醒、普通/后台/`/goal` 响铃控制与 `!` 标记、`/reload` / `/resume` / `/export`、配置关闭与重载均验收通过。
- **阻塞/待收尾项**：流式渲染闭包内存滞留（P1）、缺失 Pi `1.10.0` 时测试顶层抛错（P2）、少量代码重复（Q1）。

### 7.2 待办收尾清单（按序执行）
1. - [x] **P1 · 修复折叠态 `renderCall` 历史引用链**（已于 `ecf2ab6` 提交并验证）：[extensions/modules/compact-tools.ts:348-357](../../extensions/modules/compact-tools.ts#L348-L357) 仅解构 `{ state, isError, isPartial, durationMs }` 并预计算 `name` 与 `target`，不捕获完整 `context` 与 `args`；在 [tests/tui-ui.test.ts](../../tests/tui-ui.test.ts) 补独立 `--expose-gc` 子进程 `WeakRef` 回归（独立函数作用域 ≥100 帧、跨事件循环 GC、存活数 `<= 2`，先证修复前失败）。
2. - [x] **P2 · 隔离 Pi `1.10.0` 宿主兼容性测试**（已于 `ecf2ab6` 提交；正常 `HOME` `34/34` 通过，临时空 `HOME` `25` 通过 / `9` 跳过 / `0` 失败）：[tests/tui-ui.test.ts:32-40](../../tests/tui-ui.test.ts#L32-L40) 缺失 `1.10.0` 时改为 `{ skip: hostSkipReason }` 并打印跳过原因（已安装时失败照常报错）；纯测试改用真实 ANSI SGR stub `theme` 并补充固定输入/预期输出断言，保留真实 `1.10.0` `visibleWidth` 与组件校验。
3. - [x] **Q1 · 代码重复收口与小幅 UX 优化**（已于 `8d3e59b` 提交并验收通过）：
   - [extensions/lib/tui-text.ts](../../extensions/lib/tui-text.ts) 导出 `estimateTextWidth`，删除 `async-bash.ts` 与 `compact-tools.ts` 中 2 份副本；
   - [extensions/modules/compact-tools.ts:215-268](../../extensions/modules/compact-tools.ts#L215-L268) 合并 `buildPlain` 与 `paint` 为单一 `formatLine`、`tailItems` 固定宽度简化为 `3 * tailItems.length`、去掉重复的 `sanitizeInlineText(meta.errorPreview)`；
   - 报错行 `target` 与 `preview` 宽度预算支持双向让渡（短侧未用完的列让给长侧），并补充短路径 + 长错误、长路径 + 短错误、极窄终端不超宽单测（实测 60 列由 `43/60 → 60/60`，70 列由 `49/70 → 70/70`）。
4. - [x] **最终验收与状态落账**（基线 `8d3e59b`）：
   - TUI 专项测试 `35/35`、临时空 `HOME` `26` 通过 / `9` 跳过 / `0` 失败、全量仓库测试 `140/140`、`evals` `11/11`、`git diff --check` 通过；
   - 真实 Pi `1.10.0` `ToolExecutionComponent` 与 `visibleWidth` 扩展校验：16,000 组工具摘要渲染与 6,400 行后台 Widget 渲染全部零超宽，10,912 组预期不变场景输出完全一致；静态类型检查保持 `38` 条存量错误（零新增）；
   - 本文与 [docs/optimizations/README.md](README.md) 已更新为 `已完成`，后续进入 [优化 11 · 静态类型检查](11-static-typecheck.md) → [阶段 6](../phases/phase-6.md)。

### 7.3 明确暂缓项
- **Q3 · 拆分 `tests/tui-ui.test.ts`（1,899 行）**：内部 `describe` 分组已清晰，当前全绿；为避免无收益 diff 与漏断言，**暂缓至下次实际修改 TUI 功能时**再按模块做纯搬运拆分。
- **Q1 验收两项 P3 建议**（测试宽度计算独立性、嵌套三元表达式抽取）：已有固定预期断言与真实 Pi 宽度交叉验证，三元表达式规模小且集中，均暂缓处理。

### 7.4 后续小增补：完工 / 等待时间与耗时条
- **实现**：在 [extensions/lib/tui-text.ts](../../extensions/lib/tui-text.ts) 新增 `formatClockTime`（`HH:MM`）与 `formatTaskDuration`（`< 60s` 显示 `s`，`>= 60s` 显示 `m` / `h`）；在 [extensions/index.ts](../../extensions/index.ts) 将 `shouldEmitCompletionBell` 抽象为 `classifySettlement`（`"done" | "waiting" | "none"`，复用统一 `agent_settled` 监听，与 `piKit.ui.bell` 解耦）；并在 `registerGoalMode` 增加可选 `onGoalStopped` 回调与 `agent_before_settle` 结果记录（`lastRunOutcome` / `lastRunGoalId`）。
- **展示与排序**：在 `restoreBranch`（`session_start` / `session_tree` 共用）中于 `asyncBash.refreshStatus(ctx)` **之前**挂载 `pi-kit-done`（`aboveEditor` 第 0 位，无内容返回 `[]` 零额外空行，默认常驻无单独开关），确保其始终显示在对话正下方、`bg-tasks` 正上方；等待后台显示 `• waiting HH:MM · <耗时>`（不响铃、不重置起点），正常完工显示 `✓ done HH:MM · <总耗时>`（`muted`），模型请求失败显示 `✗ failed HH:MM · <总耗时>`（`error`），Goal 预算耗尽显示 `! exhausted HH:MM · <总耗时>`（`warning`，不污染后续普通任务）；新 run 开始时隐藏时间条（仅在无起点时记录起点，后台唤醒等续跑保留累计起点）；`aborted` 或用户手动 `/goal stop`（含 `waiting_bg` 与流式期间）隐藏并重置起点（不响铃）。
