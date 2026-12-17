# 优化 10 · TUI 后台任务动态提示与工具调用单行折叠

> **状态**：待实施（已完成首轮 `/codex-design-review` 评审修订，待用户确认默认项）
> **适用基准**：本机官方 `pi 1.10.0`（`@earendil-works/pi-coding-agent`）、Node `v24+`（原生执行 `.ts`）
> **归属说明**：两项改动均是在既有能力上的轻量 TUI 展示优化（不新增 LLM 工具、不新增协议或工作流、不改变 Prompt Cache 静态前缀、零新增第三方依赖），与[优化 01](1-read-line-numbers.md)（`read` 行号前缀）、[优化 09](9-web-search-pi-config.md)（全局配置文件）同属一类，因此归入 `docs/optimizations/`。

---

## 1. 背景与目标

当前在 Pi TUI 中运行长实验或多步编码任务时存在两个展示痛点：
1. **后台任务提示过弱**：[extensions/modules/async-bash.ts:307](../../extensions/modules/async-bash.ts#L307) 仅通过 `ctx.ui.setStatus("bg-tasks", "bg:N")` 在底栏显示纯文本，长跑实验时极易忽略。
2. **工具调用过程刷屏**：思考块默认可能展开；即使处于默认折叠态，内置 `bash` 仍预览 `5` 行、回退/自定义工具（`subagent`、`web_search`、`web_fetch`、`bg_task`、`goal_complete`）仍预览 `10` 行，且默认 `Box(1, 1)` 带上下各 1 行填充，连续 6 次工具调用最低也会占 24+ 行。

### 1.1 本次交付（两个子项可独立实施和提交，工具折叠支持配置关闭）
- **子项 A · 后台任务输入框上方动态 Widget**：在 TUI 模式下，通过 `ctx.ui.setWidget("bg-tasks", factory, { placement: "aboveEditor" })` 在输入框正上方展示运行中的后台任务（每任务一行，最多展开 3 行，超出折叠；`500ms` 慢速 spinner + 实时已跑时长与总超时），并替换 TUI 底栏的 `bg:N`；RPC 模式保持原有 `setStatus("bg-tasks", "bg:N")` 不变。
- **子项 B · 工具调用单行折叠渲染器**：通过 `pi.registerToolRenderer((toolName, next) => ...)` 统一接管全部工具（含内置 `read`/`bash`/`edit`/`write`/`grep`/`find`/`ls` 与 `pi-kit` 自定义工具）。默认折叠态每条工具调用输出 **1 行内容摘要**（保留 Pi 原生 1 行条目间隔，实际占 2 个物理行）；**报错始终完整展开**；`fullscreen` 模式下**鼠标左键单击单条**（收到结果/partial 后）或任意终端按 **`Ctrl+O`** 可按需展开，保留原生渲染内容、高亮与 diff（允许外层背景与间距有所变化）。受全局 `settings.json` 的 `piKit.ui.compactTools` 控制。

### 1.2 待用户确认的默认推荐值（本版文档暂按推荐值编写）
1. **子项 A 展示形式与总超时**：默认**每任务一行（最多 3 条 + 1 条折叠汇总）+ `500ms` 动画 + 显示 `/ 总超时`（如 `02:14:35 / 15h`）+ TUI 替换底栏 `bg:N`（RPC 保留）**。
2. **子项 B 边框与默认开关**：默认使用 `renderShell: "self"`（每条 1 行摘要 + 1 行宿主间隔，6 条占 12 行，展开态 `bash`/`read` 无外层彩色底框），且 `piKit.ui.compactTools` 缺省为 **`true`**（可在全局 `settings.json` 设为 `false` 关闭，`/reload` 生效）。
3. **报错交互契约**：首版按 `expanded || isError` 处理，**报错的工具结果始终完整展开，点击也无法收起**（避免为单条报错增加额外折叠状态）。

### 1.3 明确的非目标
- **不做“整轮多条连续工具调用合并为 1 个折叠组”**：Pi `1.10.0` `ExtensionAPI` 无官方 API 合并 `chatContainer` 内相邻多条组件；也不为消除 `self` 模式下的 1 行宿主间隔而侵入宿主实现。
- **不折叠 `read` 图片结果**：图片由 `ToolExecutionComponent` 在自定义 renderer 之外单独附加，与 `expanded` 无关，沿用宿主 `showImages` 设置。
- **不额外为 Widget 增加配置开关**，保持极简。
- **不引入 `@earendil-works/pi-tui` 或 `@earendil-works/pi-coding-agent` 运行时依赖**：继续遵守[docs/design.md:32](../design.md#L32) 的纯 Node/TS 约束，仅使用 `import type`（注：`pi-coding-agent` `renderers/index.js` 注释也指出导入顶层 `tools` 会拖入 ~17 MB 模块图）。
- **保持工具 Schema、模型可见文本及系统提示词稳定**，不影响 Prompt Cache；允许 `bg_task(list)` 的 `details.tasks[]` 兼容新增只读展示字段 `timeoutSeconds`（无需为隐藏它做额外对象拷贝）。
- **不替用户修改 `~/.pi/agent/settings.json` 的 `hideThinkingBlock`**（在文档第 6 节提示用户可自行设置或用 `Ctrl+T` 切换）。

---

## 2. 已核实的 `pi 1.10.0` 宿主源码事实

以下行为均已直接核对本机 `pi 1.10.0` 与 `pi-tui 1.10.0` 源码并通过真实 `ToolExecutionComponent` 内存渲染验证：

| 机制 / API | 已核实行为 | 源码依据 |
| :--- | :--- | :--- |
| **`hasUI` 与 `mode`** | `hasUI` 在 **`tui` 和 `rpc` 下均为 `true`**；必须用 `ctx.mode === "tui" && ctx.hasUI` 区分 TUI 专属组件 | `core/extensions/types.d.ts:242-245` |
| **`ctx` 与 `ctx.ui` 身份** | 每次创建工具调用/事件上下文都会返回**新的 `ctx` 对象**（`ctx1 === ctx2` 为 `false`），但同一会话内共享同一个 `ctx.ui`（`ctx1.ui === ctx2.ui` 为 `true`）；必须按 `ctx.ui` 判断是否已挂载 | `core/extensions/runner.js:628, 713` |
| **RPC `setWidget`** | RPC 模式仅支持 `string[]` 与 `undefined`，**静默忽略 `factory` 函数**；因此 RPC 下保留 `setStatus` | `modes/rpc/rpc-mode.js` (`setWidget`) |
| **TUI `setExtensionWidget` 与 `/reload`** | `placement` 默认 `"aboveEditor"`；同名 `key` 替换或传 `undefined` 时先调旧组件 `dispose?.()`。`/reload` 时宿主**先**调 `resetExtensionUI()`（触发 `clearExtensionWidgets()`），**后**发 `session_shutdown`；而 `BgTaskManager.shutdown()` 期间仍可能触发 `onTaskUpdated` | `modes/interactive/interactive-mode.js:5634` (`setExtensionWidget` / `clearExtensionWidgets`) |
| **异步扩展工厂** | `Pi 1.8.0` 与 `Pi 1.10.0` 均以 `await factory(load.api); load.commit();` 加载扩展。若工厂抛未捕获异常，宿主会丢弃**整个扩展**的全部注册结果 | `core/extensions/types.d.ts:1552`、`core/extensions/loader.js:557` |
| **终端超宽行崩溃** | 普通终端模式下，非图片行只要满足 `visibleWidth(line) > width`，`pi-tui` 会写 `pi-tui-crash.log`、停止 TUI 并抛异常 | `pi-tui/dist/tui-main-screen.js:547`、`pi-tui/dist/utils.js:216` |
| **`registerToolRenderer` 与壳体** | TUI 通过 `withBuiltInRenderers` 将内置 8 个工具的渲染器作为 `next()` 传入。`ToolExecutionComponent` 在构造时读一次 `renderShell`：`"default"` 用 `Box(1, 1)`，`"self"` 用 `Container()` 并在非空输出后追加 `lines.push("")`（**每条实际占 2 个物理行**）。`edit` 本身已使用 `"self"` 并自建 `Box`；`bash` / `read` 在 `"self"` 下保留内容、高亮与软折行，仅失去外层背景与 padding | `core/extensions/runner.js`、`modes/interactive/components/tool-execution.js:174`、`core/tools/edit.js:88` |
| **图片例外与单击模式** | 图片在自定义 renderer 之外单独追加，与 `expanded` 无关。`callRenderer` 与 `resultRenderer` 均包裹在 `MouseRegion` 中；单条点击仅在 `fullscreen` 模式且 `this.result` 存在（含 partial）后生效；`Ctrl+O` 全局通用 | `modes/interactive/components/tool-execution.js:116, 290`、`modes/interactive/tui-renderer.js:6` |
| **`lastComponent` 与 `undefined` 陷阱** | `bash` 等内置渲染器直接对 `context.lastComponent` 调 `.setText()` / `.clear()`（未做 `instanceof` 检查），且 `edit` 读写 `context.state`。`renderResult` 若返回 `undefined`，不会在 `updateDisplay` 被兜底，而是在后续 `MouseRegion.render()` 抛 `TypeError`，**必须返回有效 `Component`**（如 `EMPTY_COMPONENT`） | `core/tools/renderers/bash.js`、`modes/interactive/components/tool-execution.js:257`、`pi-tui/dist/components/mouse-region.js:10` |
| **`bash` 原生定时器生命周期** | `bash` / `powershell` 的 `renderCall()` 调 `startToolTimer()` 记录起点；`renderResult()` 收到 partial 时调 `toolTimerText()` 启动 `hasRef() === true` 的每秒 `setInterval`；**仅在 `renderResult()` 收到最终结果（`isPartial === false`）时清理**。若运行中展开再折叠且最终结果未委派原生 `renderResult`，该 `setInterval` 会永久泄漏 | `core/tools/renderers/bash.js:80`、`core/tools/render-utils.js:109` |
| **原生渲染器展开字段** | `bash` / `read` / `grep` / `find` 依据 `options.expanded` 决定预览截断（`bash` 仅留末 5 行），`write` 还会读 `context.expanded`；仅靠 `context.isError === true` 不会完整展开 | `core/tools/renderers/bash.js:42`、`read.js:95`、`write.js:138` |
| **HTML 导出 `/export`** | `registerToolRenderer` 同样参与 `/export`，导出器会先直接调 `renderCall().render(width)` 再调 `renderResult()`；未收到结果元信息时应使用中性图标，避免在导出 HTML 中永久显示“运行中” | `core/agent-session.js:3700`、`core/export-html/tool-renderer.js:62` |
| **主题 Token 与固定字符宽度** | `THEME_TOKENS` 含 `accent`、`success`、`error`、`warning`、`muted`、`dim`、`toolTitle`、`toolOutput`。实测 `pi-tui 1.10.0` `visibleWidth()` 下 `⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`、`✓`、`✗`、`…`、`·`、`•` 均为 **1 列** | `modes/interactive/theme/theme-tokens.d.ts` |

---

## 3. 详细设计

### 3.1 共享终端文本工具（`extensions/lib/tui-text.ts`，约 55 行）
零第三方依赖纯函数模块，供子项 A 和子项 B 共用：
- 使用 Node 内置 `stripVTControlCharacters`（`node:util`）剥离 ANSI 序列，再移除剩余 C0/C1 控制字符（`/[\x00-\x1f\x7f-\x9f]/g`）。
- `sanitizeInlineText(raw: string): string`：剥离 VT 序列，将 `\r`/`\n`/`\t` 折叠为单个空格，移除其余控制字符并 `trim()`。
- **保守宽度估算 `charDisplayWidth(ch: string): number`**（防 `pi-tui` 超宽崩溃）：
  - 可打印 ASCII（`0x20–0x7e`）→ `1`；
  - 已实测 1 列固定 UI 字符（`⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✓✗…·•`）→ `1`；
  - 其余所有非 ASCII Unicode 码点（含中文、全角、Emoji 及不确定字符）→ **保守按 `2` 列计算**（宁可略早截断，绝不低估触发 `pi-tui-crash.log`）。
- `truncateToWidth(raw: string, maxCols: number, ellipsis = "…"): string`：若 `maxCols <= 0` 返回 `""`；若 `maxCols === 1` 且超宽直接返回 `ellipsis`（或 1 列字符）；按保守宽度累加，超出时保留末尾 `ellipsis` 截断，严格保证输出宽度 `<= maxCols`。
- `wrapToWidth(raw: string, maxCols: number): string[]`：供展开态自定义工具使用。按 `\r?\n` 分行（保留原有换行与缩进），对每行剥离 VT 序列与除 `\t` 外的控制字符（`\t` 展为 2 空格），再按保守宽度软折行，确保每行 `<= Math.max(1, maxCols)` 且不丢内容。
- **铁律**：所有自绘行（包括汇总行、错误标题、固定前缀、尾部元信息、软折行）都必须**先截断/折行再调用 `theme.fg(...)` 上色**。
- `formatElapsed(elapsedMs: number): string`：`< 1h` 输出 `MM:SS`，`>= 1h` 输出 `HH:MM:SS`，负值钳位到 `00:00`。
- `formatTimeoutCompact(timeoutSeconds: number): string`：整小时 `15h`，整分钟 `10m`，其余如 `1h30m`、`90s`。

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
   - 常量：`BG_WIDGET_KEY = "bg-tasks"`、`BG_WIDGET_INTERVAL_MS = 500`、`SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]`。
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
         - 否则：先 `disposeWidget()`（若曾挂在旧 `ui` 上），再调 `targetCtx.ui.setWidget(BG_WIDGET_KEY, (tui, theme) => { ... }, { placement: "aboveEditor" })`。factory 内部持有 `frameIndex` 与 `setInterval(..., 500)`（调用 `timer.unref?.()`），幂等 `dispose()` 清理 timer 并在 `mountedWidget?.dispose === dispose` 时置空 `mountedWidget`；`render(width)` 实时读取 `manager.listTasks()`，无过期缓存。
   - **退出顺序**（[extensions/index.ts:91-96](../../extensions/index.ts#L91-L96)）：`session_shutdown` 必须**先** `state.shuttingDown = true; asyncBash.disposeWidget();`，**再** `await asyncBash.manager.shutdown(); state.bgTasks.clear();`。

### 3.3 公共异步配置复用（`extensions/lib/pi-config.ts`）
直接复用现有异步 `readConfigFile`，**无需新增同步读取逻辑**（与[阶段 6](../phases/phase-6.md) 规划 100% 对齐）：
```json
{
  "piKit": {
    "ui": {
      "compactTools": true
    }
  }
}
```
- 从 [extensions/lib/web-search-config.ts](../../extensions/lib/web-search-config.ts#L10-L34) 抽离 `isJsonObject`、`readConfigFile` 到 `extensions/lib/pi-config.ts`（若阶段 6 已先合入则直接追加 `loadUiConfig`）。
- 新增 `loadUiConfig(env = process.env): Promise<{ compactTools: boolean }>`：仅读全局 `resolveAgentDir(env)` 下的 `settings.json`（忽略项目 `.pi/settings.json`）；缺失或字段缺省返回 `{ compactTools: true }`；`piKit` / `piKit.ui` / `compactTools` 非法时抛出仅含文件名与字段路径的脱敏错误。
- 在 `extensions/index.ts` 将默认导出改为 `export default async function (pi: ExtensionAPI): Promise<void>`（保持既有工具注册顺序不变）：
  - 在注册阶段 `try { uiConfig = await loadUiConfig(); } catch (err) { uiConfig = { compactTools: false }; uiConfigError = ...; }`——**绝不让配置异常逃出扩展工厂**，避免 Pi 丢弃 `/plan`、`async-bash` 等全部注册结果；
  - 在 `session_start` 中若 `uiConfigError` 非空且 `ctx.hasUI`，调用 `ctx.ui.notify(uiConfigError, "error")` 提示用户；用户修改 `settings.json` 后通过 `/reload` 生效。

### 3.4 子项 B · 工具调用单行折叠渲染器（`extensions/modules/compact-tools.ts`，约 130 行）

1. **注册与关闭透传**：
   - `registerCompactTools(pi, options: { enabled: boolean })`；若 `!options.enabled || typeof pi.registerToolRenderer !== "function"` 则直接返回（零开销、100% 原生行为）。
   - `resolver(toolName, next)`：调用 `const base = next()`；返回 `{ renderShell: "self", renderCall, renderResult }`。
2. **状态与 `lastComponent` 隔离**：
   - 模块级 `compactComponents = new WeakSet<object>()` 与 `rowMeta = new WeakMap<object, RowMeta>()`（以 `context.state` 为 key，**绝不向 `context.state` 写入任何属性**）：
     ```ts
     interface RowMeta {
       hasResult: boolean;
       lineCount: number;
       hint?: string;
       initializedShellTimer?: boolean;
       delegatedShellPartial?: boolean;
     }
     ```
   - `delegateContext(ctx, expanded?)`：若 `ctx.lastComponent` 在 `compactComponents` 中则置为 `undefined`；若传入 `expanded` 则同步覆盖 `{ ...ctx, lastComponent, expanded }`。
   - `EMPTY_COMPONENT = markCompact({ render: () => [], invalidate() {} })`。
   - `isShellTool(name)`：`name === "bash" || name === "powershell"`。
3. **`bash` / `powershell` 原生定时器生命周期防泄漏（R1）**：
   - 在 `renderCall` 中，若 `isShellTool(toolName) && context.executionStarted && !meta.initializedShellTimer && base?.renderCall`：调用一次 `base.renderCall(args, theme, delegateContext(context))` 初始化原生时钟（`startToolTimer` 仅写 `startedAt`，不建 `setInterval`）并标记 `meta.initializedShellTimer = true`（折叠态下丢弃其返回组件）。
   - 在 `renderResult` 中，若 `isShellTool(toolName) && options.isPartial && effectiveExpanded && base?.renderResult`：标记 `meta.delegatedShellPartial = true`。
   - 在 `renderResult` 中，若 `isShellTool(toolName) && !options.isPartial && meta.delegatedShellPartial && !effectiveExpanded && base?.renderResult`：即使当前已折叠，仍**调用一次 `base.renderResult(result, options, theme, delegateContext(context))` 触发原生 `toolTimerText` 清理 `setInterval`**，将 `meta.delegatedShellPartial = false`，丢弃返回组件后再返回 `EMPTY_COMPONENT`。
4. **有效展开态与错误高亮（R2）**：
   - `const effectiveExpanded = context.expanded || context.isError;`（在 `renderResult` 中为 `options.expanded || context.expanded || context.isError`）。
   - 委派给 `base.renderCall` / `base.renderResult` 时，**同时**将 `options.expanded` 与 `context.expanded` 覆盖为 `effectiveExpanded`，确保 `bash`/`read`/`grep`/`find`/`write` 报错时输出完整内容而非末 5 行。
   - 因为 `"self"` 模式去掉了宿主红色错误背景框，当 `context.isError === true` 时，`renderCall` 返回的 `markCompact` 包装组件在 `base.renderCall`（或自定义回退）输出**上方**追加 1 行红色标题 `theme.fg("error", truncateToWidth(\` ✗ ${toolName} failed\`, width))`（不拼接修改 `base` 内部行，零宽度/ANSI 冲突）。
5. **`renderResult` 实现**：
   - 提取 `result.content` 文本计算 `lineCount`（空文本为 `0`），识别 `details` 简短提示：
     - `bash` 且 `details?.backgrounded === true && details.taskId` → `hint = String(details.taskId)`（ID 已带 `bg-` 前缀，不再重复加 `bg:`）；
     - `subagent` 且 `details?.turns` → `hint = \`${details.turns} turns\``；
     - `web_search` 且 `typeof details?.count === "number"` → `hint = \`${details.count} results\``；
   - 更新 `meta.hasResult = true; meta.lineCount = lineCount; meta.hint = hint;`。
   - 若 `!effectiveExpanded`：完成上述 R1 清理检查后返回 `EMPTY_COMPONENT`。
   - 若 `effectiveExpanded`：
     - 若 `base?.renderResult` 存在：调用 `base.renderResult(result, { ...options, expanded: effectiveExpanded }, theme, delegateContext(context, effectiveExpanded))`（若为 shell 工具且 `!options.isPartial` 顺手清 `meta.delegatedShellPartial = false`）；
     - 否则（无内置渲染器的自定义工具）：返回 `markCompact` 组件，使用 `wrapToWidth(outputText, Math.max(1, width - 1))` 软折行（保留换行与缩进、不丢内容）并以 `theme.fg("toolOutput", " " + line)` 输出。
6. **`renderCall` 实现**：
   - 若 `effectiveExpanded`：
     - 若 `base?.renderCall` 存在：调用 `base.renderCall(args, theme, delegateContext(context, effectiveExpanded))`（若 `isShellTool` 顺手标 `meta.initializedShellTimer = true`）；
     - 否则（自定义工具展开态）：**必须展示完整参数**（将 `args` 按键值或 `JSON.stringify(args, null, 2)` 格式化并用 `wrapToWidth` 软折行，保留换行与缩进，不能用 `summarizeToolArgs` 截断丢失 `subagent.task` 等长参数）。
     - 若 `context.isError`，在首行前插入上述红色 ` ✗ ${toolName} failed` 标题行。
   - 若 `!effectiveExpanded`：返回 `markCompact` 单行组件，其 `render(width)` 延迟读取 `rowMeta.get(context.state)`：
     - **图标与颜色**：`meta.hasResult && !context.isPartial` → `✓`（`success`）；其余（含尚未收到结果的运行中态及 `/export` 顺序导出）→ **中性图标 `•`**（`accent`；避免 `/export` 导出 HTML 中永久显示“运行中 `⋯`”）。
     - **目标摘要 `summarizeToolArgs(toolName, args)`**（极简 `switch`，未知工具取首个非空字符串参数）：
       - `read` / `write` / `edit`：`args.path`（`read` 若有 `offset` 附 `:${offset}`）；`bash`：`args.command`；`grep`：`args.pattern`；`find` / `ls`：`args.path ?? args.pattern`；`subagent`：`args.agent`；`bg_task`：`${args.action} ${args.taskId ?? ""}`；`web_search`：`args.query`；`web_fetch`：`args.url`。
     - **尾部元信息**（`muted`）：`context.durationMs`（如 `0.4s` / `12ms`）+（`meta.hasResult` 时）`meta.hint ?? \`${meta.lineCount} lines\``。
     - **宽度保护**：按 `width` 先分配固定前后缀，剩余给目标摘要；若固定前后缀本身超出 `width`，对整行纯文本执行 `truncateToWidth(fullPlain, Math.max(1, width))` 后再上色，确保绝不超宽。
     - **样例**：
       ```text
        • bash npm test
        ✓ read extensions/index.ts · 12ms · 97 lines
        ✓ bash npm run eval · 10.0s · bg-1-a3f892
        ✓ subagent reviewer · 14.2s · 4 turns
       ```

---

## 4. 文件改动清单与规模预估

| 文件 | 操作 | 预估行数 | 说明 |
| :--- | :--- | ---: | :--- |
| `extensions/lib/tui-text.ts` | 新增 | 55–70 | `stripVTControlCharacters` 清洗、保守宽字符估算、`truncateToWidth`、`wrapToWidth` 与时长格式化 |
| `extensions/lib/bg-task-manager.ts` | 修改 | +2 | `BgTaskRecord` 增加 `timeoutSeconds: number` 并在 `runBash` 写入 |
| `extensions/modules/async-bash.ts` | 修改 | +75–100 | `formatBgWidgetLines`、单挂载记录 `mountedWidget`（按 `ctx.ui` 判定）、`state.shuttingDown` 守卫、TUI 替换底栏 / RPC 保留、`disposeWidget()` |
| `extensions/lib/pi-config.ts` | 新增（若阶段 6 未合入） | 45–60 | 抽离异步 `isJsonObject` / `readConfigFile`，新增 `loadUiConfig` |
| `extensions/lib/web-search-config.ts` | 修改 | ±15 | 复用 `pi-config.ts`（零行为变化） |
| `extensions/modules/compact-tools.ts` | 新增 | 125–155 | `registerToolRenderer` 单行摘要、R1 定时器清理、R2 完整错误展开与红标题、`lastComponent` 隔离、自定义工具展开完整参数与结果 |
| `extensions/index.ts` | 修改 | +12 | 改为 `async` 扩展工厂读取 `loadUiConfig`（`try/catch` 回退 + `session_start` 通知）、注册 `compact-tools`、`session_shutdown` 先 `disposeWidget()` 再 `manager.shutdown()` |
| `tests/tui-ui.test.ts` | 新增 | 170–230 | 完整单测与真实 Pi `1.10.0` 组件兼容性校验 |
| **合计** | 4 新增 / 4 修改 | **约 460–620 行**（生产 ~290–390，测试 ~170–230） | 零新增运行时依赖 |

---

## 5. 分阶段实现规划与验收

> **版本注意**：仓库 `node_modules/@earendil-works/pi-coding-agent` 当前为 `1.8.0`，本机官方 `pi` 安装为 **`1.10.0`**。除纯单测与 RPC E2E 外，验收时须直接针对本机 `1.10.0` 的 `visibleWidth` 与 `ToolExecutionComponent` 做一次宿主兼容性校验（若该路径不存在则跳过并在输出中注明）。

### 阶段 1 · 共享文本工具 + 后台任务动态 Widget（子项 A）
- **改动点**：`extensions/lib/tui-text.ts`、`extensions/lib/bg-task-manager.ts`、`extensions/modules/async-bash.ts`、`extensions/index.ts`（`session_shutdown` 先 `disposeWidget()` 再 `manager.shutdown()`）、`tests/tui-ui.test.ts`。
- **必测验收用例**：
  1. 每次传入**不同 `ctx` 对象但共享同一 `ctx.ui`**：`0→1→2→1→0` 仅挂载 1 次；
  2. 宿主提前调用 `dispose()`（模拟 `/reload` 的 `resetExtensionUI()`），随后 `session_shutdown` 且期间触发 `onTaskUpdated`：无残留 timer、不重新挂载；
  3. `session_tree` 切分支时任务仍在运行：标出 `[other branch]`，动画不中断；
  4. 4 个后台任务（含中文/Emoji/ANSI），终端宽度 `1 / 5 / 10 / 20 / 30 / 80 / 120`：所有行经 Pi `1.10.0` `visibleWidth()` 校验均 `<= width`；
  5. RPC 模式仅调 `setStatus`，不调 `setWidget` factory；
  6. 运行 `node --test --test-isolation=none tests/tui-ui.test.ts tests/bg-task-manager.test.ts tests/async-bash-e2e.test.ts` 全绿。
- **提交**：`feat(async-bash): show animated above-editor widget for background tasks in TUI`。

### 阶段 2a · 公共异步配置抽离
- **改动点**：`extensions/lib/pi-config.ts`、`extensions/lib/web-search-config.ts`、`extensions/index.ts`（`async` 工厂 + `try/catch` + `session_start` 通知）、`tests/tui-ui.test.ts`。
- **验收条件**：
  - 缺省 `true`、`false` 关闭、非法 `piKit.ui` 配置返回脱敏错误并回退 `false` 且不影响其他扩展注册、忽略工作区 `.pi/settings.json`；
  - `node --test tests/web-search.test.ts tests/tui-ui.test.ts` 全绿。
- **提交**：`refactor(config): share async Pi global config reader and add ui config`。

### 阶段 2b · 工具调用单行折叠渲染器（子项 B）
- **改动点**：`extensions/modules/compact-tools.ts`、`extensions/index.ts`、`tests/tui-ui.test.ts`。
- **必测验收用例**（含真实 Pi `1.10.0` `ToolExecutionComponent` 兼容性校验）：
  1. `compactTools = false`：完整透传 `next()`；
  2. 折叠态 `renderCall` 返回 1 行、`renderResult` 返回 `[]`，`renderResult` 写入的 `lineCount` / `hint` 在 `renderCall` 的 `render(width)` 中可见；
  3. **R1 定时器回收**：`bash` 运行中（partial）展开 → 折叠 → 成功/失败结束，确认原生每秒 `setInterval` 已被清理；
  4. **R2 报错完整展开**：`bash` 失败且输出 12 行（`expanded = false, isError = true`），确认首行与末行同时可见，且上方显示红色 `✗` 标题；
  5. **`lastComponent` 与 `context.state` 隔离**：`edit` 完成后首次展开、再折叠展开，彩色 diff 正常且无重复内容；`bash` 折叠→展开不抛 `TypeError`；`context.state` 无多余扩展键；
  6. **自定义工具展开完整性**：`subagent` 长 `task` 参数与长报告展开后完整软折行可读，所有行 `visibleWidth <= width`；
  7. 全量回归：`node --test --test-isolation=none tests/*.test.ts` 与 `node --test evals/*.test.ts` 全绿（含 `phase1-pi-e2e` / `goal-e2e` 静态前缀稳定）。
  8. **真机 TUI 抽查**：启动 `pi` 跑 `sleep 20` + 连续 `read`/`edit`/`bash`/报错 `bash` + `/resume` + `/reload` + `/export`（确认无永久运行中图标）。
- **提交**：`feat(ui): add compact single-line tool renderer with on-demand expand`。

---

## 6. 顺带的零代码提示（思考块）

若同时希望隐藏模型思考过程（thinking），可在 `~/.pi/agent/settings.json` 中启用 Pi 原生选项（或随时按 `Ctrl+T` 切换）：
```json
{
  "hideThinkingBlock": true
}
```
