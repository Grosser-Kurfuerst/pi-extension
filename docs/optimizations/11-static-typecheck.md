# 优化 11 · 静态类型检查与存量类型错误修复

> **状态**：已完成（阶段 11a 提交 `3b3fe35`；安装后基线 29 条错误，修复后类型检查零错误）
> **适用基准**：Node `v24.22.2`（原生剥离类型执行 `.ts`）、TypeScript `5.9.3`、`@earendil-works/pi-coding-agent` `1.8.0`（`node_modules`）
> **归属说明**：工程基建增量优化（引入静态类型检查并修复存量类型缺陷，不新增 LLM 工具或运行时依赖），归入 `docs/optimizations/`。

---

## 1. 背景、目标与基线取证

仓库当前依赖 Node.js 24 直接剥离类型运行 `.ts`，根目录缺少 `tsconfig.json`，[package.json](../../package.json) 亦无 `scripts`，导致字段名拼写错误、未导出宿主类型、回调签名不匹配等问题只能靠运行时暴露。在将体量较大的[阶段 6](../phases/phase-6.md)（约 1,180–1,580 行）交付实现前，需建立零噪声的静态类型检查安全网。

### 1.1 已核实 `node_modules` 依赖与类型状态（基线 `fd3aeaa`）

| 包名 | 当前版本 | 自带类型声明 | 说明 |
| :--- | :--- | :--- | :--- |
| `@types/node` | `26.6.11` | `index.d.ts` | 目前为**间接依赖**，需显式写入 `devDependencies`（建议对齐运行时的 `^24.0.0`，防误用 Node 25/26 API） |
| `@mozilla/readability` | `0.6.0` | `index.d.ts` | 无需额外 `@types` |
| `turndown` | `7.2.5` | **无** | 需在 `devDependencies` 安装 `@types/turndown` |
| `linkedom` | `0.18.15` | `./types/index.d.ts` | 无需额外 `@types` |
| `@earendil-works/pi-coding-agent` | `1.8.0` | `./dist/index.d.ts` | 本优化**不升级**到 `1.10.0`（单独评估） |
| `@earendil-works/pi-tui` | `1.8.0` | `./dist/index.d.ts` | 无需额外 `@types` |

### 1.2 四个容易踩坑的 `tsconfig.json` / 宿主实测事实
1. **必须包含 `"DOM"` lib**：[extensions/lib/web-text.ts:211](../../extensions/lib/web-text.ts#L211)（及 `Readability` / `@types/turndown`）引用了全局 `Document` 等 DOM 类型；若仅配 `"lib": ["ES2024"]` 会多出 14 条级联报错（全部来自 `web-text.ts`），配 `"lib": ["ES2024", "DOM"]` 即可消除。（注：这会让 TS 接受 `window`/`document` 等 Node 不存在的全局对象，但当前无需为此维护多套 `tsconfig`。）
2. **必须排除 `evals/fixtures/**`**：[evals/fixtures/spec-impl-verify/cache.verify.test.ts:3](../../evals/fixtures/spec-impl-verify/cache.verify.test.ts#L3) 故意 `import { TtlLruCache } from "./cache.ts"`（该文件由被测模型在评测运行时创建），并非仓库源码，必须放入 `exclude`。已核实全仓共 51 个 `.ts` 文件，排除 7 个 fixture 后实际检查 44 个，无根目录或 `scripts/` 文件遗漏。
3. **同时启用 `"erasableSyntaxOnly": true` 与 `"verbatimModuleSyntax": true`（均零额外错误）**：前者禁止 Node 24 无法剥离的 `enum`、`namespace`、构造函数参数属性等语法；后者强制仅用于类型的导入显式使用 `import type`（Node 原生类型剥离的硬要求）。两者互补，已在 `tsc 5.9.3` 下实测 **0 条新增报错**。
4. **`npm test` 与 `node --test` 的 `pi` 查找优先级不同**：`npm test` 会将 `node_modules/.bin` 放到 `PATH` 最前面，因此 [tests/goal-e2e.test.ts:42](../../tests/goal-e2e.test.ts#L42) 等使用 `spawn("pi", ...)` 的测试在 `npm test` 下默认优先找到仓库内的 Pi **`1.8.0`**，而直接运行 `node --test ...` 默认找到本机安装的 Pi **`1.10.0`**。第 6 节保留两套命令以同时覆盖两个版本，无需修改测试基础设施。

---

## 2. 配置文件与依赖设计

### 2.1 新增根目录 `tsconfig.json`
```json
{
  "compilerOptions": {
    "target": "ES2024",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "lib": ["ES2024", "DOM"],
    "types": ["node"],
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "resolveJsonModule": true,
    "skipLibCheck": true
  },
  "include": [
    "extensions/**/*.ts",
    "tests/**/*.ts",
    "evals/**/*.ts",
    "bridge/**/*.ts"
  ],
  "exclude": [
    "node_modules",
    "evals/fixtures/**"
  ]
}
```
*(说明：TypeScript 仅在所有 `include` 模式合起来匹配 0 个文件时才报 `TS18003`，预留 `bridge/**/*.ts` 已实测合法，阶段 6 新增 `bridge/` 时自动纳入检查。)*

### 2.2 更新 [package.json](../../package.json)
- 新增 `scripts`：
  ```json
  "scripts": {
    "test": "node --test --test-isolation=none tests/*.test.ts",
    "eval": "node --test evals/*.test.ts",
    "typecheck": "tsc --noEmit"
  }
  ```
- 安装开发依赖（需要网络访问 npm；**仅安装以下 3 个包，不要顺带升级 `@earendil-works/pi-coding-agent` 或其他依赖**）：
  ```bash
  npm install --save-dev --save-exact typescript@5.9.3 && npm install --save-dev @types/node@^24.0.0 @types/turndown
  ```
  *(注：已用 `npm 11.19.1` 在隔离副本中实测，上述两条命令仅产生 4 项锁文件变化：`typescript` `5.9.3`、`@types/turndown` `5.0.6`、`@types/node` `26.6.11 → 24.19.5`（`package.json` 写入 `"^24.19.5"`）、传递依赖 `undici-types` `8.9.0 → 7.24.6`（对齐 Node 24 类型的正常变化，验收允许）；Pi 保持 `1.8.0`，其余原有包版本未变。保留两条命令以便单独精确固定 TypeScript 版本。)*
- 保持 `files` 字段仍为 `["extensions", "agents", "prompts"]`，**不把 `tsconfig.json` 打入发布包**。

---

## 3. 存量 38 条错误逐文件清单与精确修复方案

在基线 `fd3aeaa` 上使用 `tsc 5.9.3` 与第 2.1 节配置（尚未安装 `@types/turndown`）实测，共 **38 条**错误，全部集中于 **8 个文件（5 个生产文件 + 3 个测试文件）**：

| 文件 | 错误数 | 根因摘要 |
| :--- | ---: | :--- |
| [extensions/lib/web-text.ts](../../extensions/lib/web-text.ts) | 10 | 缺少 `turndown` 类型声明及其回调隐式 `any` |
| [extensions/lib/bg-task-manager.ts](../../extensions/lib/bg-task-manager.ts) | 5 | `await` 后状态未放宽（2）+ 回调内赋值 CFA 窄化为 `null`（3） |
| [extensions/modules/async-bash.ts](../../extensions/modules/async-bash.ts) | 1 | `registerCommand("tasks")` 处理器返回 `void` 而非 `Promise<void>` |
| [extensions/modules/goal-mode.ts](../../extensions/modules/goal-mode.ts) | 1 | `registerCommand("goal")` 处理器返回 `void` 而非 `Promise<void>` |
| [extensions/modules/compact-tools.ts](../../extensions/modules/compact-tools.ts) | 1 | 导入了 Pi 顶层未导出的 `ToolRenderContext` |
| [tests/goal-e2e.test.ts](../../tests/goal-e2e.test.ts) | 4 | **真实测试缺陷**：误读 `req.systemPrompt`（应为 `req.systemText`） |
| [tests/subagent.test.ts](../../tests/subagent.test.ts) | 10 | 回调内赋值的 `let ... \| null = null` 被 CFA 窄化为 `never` |
| [tests/tui-ui.test.ts](../../tests/tui-ui.test.ts) | 6 | `Buffer.from` 编码参数类型为 `string`（1）+ `CustomMessageComponent: any` 丢返回类型（5） |
| **合计** | **38** | 零 `erasableSyntaxOnly` 错误 |


### 3.1 `extensions/lib/web-text.ts`（10 条：`TS7016` ×1，`TS7006` ×9；装 `@types/turndown` 后新增 1 条 `TS2322`）
- **位置**：`:3`（`import TurndownService from "turndown"`），`:112, 115(×2), 132(×2), 148(×2), 157(×2)`（`turndown.addRule` 回调参数），以及 `:103`（`turndown.remove([... "svg"])`）。
- **已核实 `@types/turndown@5.0.6` 行为（R2）**：安装后 `FilterFunction` 参数为 `HTMLElement`，默认导入与 `getAttribute()` 均可直接通过，上述 10 条旧错误直接清零；但因 `TagName = keyof HTMLElementTagNameMap` 不含 SVG 标签，`:103` 的 `"svg"` 会新增 1 条 `TS2322`（全仓错误数由 `38` 降至 **`29`**）。
- **修复**：将 [extensions/lib/web-text.ts:103](../../extensions/lib/web-text.ts#L103) 拆为两行（Turndown 原生数组过滤同样按 `node.nodeName.toLowerCase()` 匹配，语义一致）：
  ```ts
  turndown.remove([
    "script", "style", "noscript", "template",
    "iframe", "nav", "aside",
  ]);
  turndown.remove((node) => node.nodeName.toLowerCase() === "svg");
  ```

### 3.2 `extensions/lib/bg-task-manager.ts`（5 条：`TS2367` ×2，`TS2349` ×3）
- **`:1157, 1164`（`TS2367`，R1）**：`killTask()` 在 `:1149` 做了 `if (handle.record.status !== "running") return ...`，随后 `await existingFinalization` / `await handle.cancelAndKill(...)` 会在异步期间修改 `handle.record.status`，但 TS 不会跨 `await` 放宽对象属性窄化。（注意：`const finalStatus: BgTaskStatus = handle.record.status` 仍会被 TS 5.9.3 窄化为 `"running"`，**无法**消除 `TS2367`。）
  - **修复**：合并两条异步路径，等待结束后通过新绑定 `const task = handle.record` 重新读取 `BgTaskRecord`（无需 `as` 断言，同时消除重复返回结构）：
    ```ts
    const existingFinalization = handle.getFinalizePromise();
    if (existingFinalization) {
      await existingFinalization;
    } else {
      await handle.cancelAndKill(this.killGraceMs, true);
    }
    const task = handle.record;
    return {
      ok: true,
      alreadyFinished: task.status !== "cancelled",
      task,
    };
    ```
- **`:1694, 1706, 1712`（`TS2349`）**：`:1287` 声明 `let publishGateResolve: (() => void) | null = null;`，仅在 `:1681-1683` 的 `new Promise` 回调中赋值，TS CFA 无法追踪回调内赋值，将其窄化为 `null`（调用变为 `never`）。
  - **修复**：利用 ES2024 / Node 24 原生 `Promise.withResolvers<void>()`，将 `:1681-1683` 改为：
    ```ts
    const publishGate = Promise.withResolvers<void>();
    publishGatePromise = publishGate.promise;
    publishGateResolve = publishGate.resolve;
    ```
    直接赋值后 CFA 可精确识别为 `() => void`，其余 `:1694 / 1695 / 1706 / 1707 / 1712 / 1713` 与运行时语义保持完全不变。

### 3.3 `extensions/modules/async-bash.ts`（1 条）与 `extensions/modules/goal-mode.ts`（1 条）
- **位置**：[async-bash.ts:792](../../extensions/modules/async-bash.ts#L792)（`tasks` 命令）、[goal-mode.ts:148](../../extensions/modules/goal-mode.ts#L148)（`goal` 命令），均为 `TS2322`（`void` 不可赋给 `Promise<void>`）。
- **修复**：两处 `handler` 前分别加 `async`（与 `plan-mode.ts` 一致；函数体内无 `await`，同步执行顺序完全不变，同时兼容 Pi `1.8.0` 的 `Promise<void>` 与 `1.10.0`）。

### 3.4 `extensions/modules/compact-tools.ts`（1 条：`TS2305`）
- **位置**：`:5`（`ToolRenderContext` 未从 `@earendil-works/pi-coding-agent` 顶层导出，已核实 Pi `1.8.0` 与 `1.10.0` `dist/index.d.ts` 均未导出）。
- **修复**：从 `import type` 中移除 `ToolRenderContext`，将 `AnyRenderContext`（约第 26 行）改为从公开类型 `ToolRenderers` 派生（不导入 Pi 内部路径）：
  ```ts
  type AnyRenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
  ```

### 3.5 `tests/goal-e2e.test.ts`（4 条：`TS2339`，真实测试缺陷）
- **位置**：`:1522, 1530, 1548, 1555` 误读 `req.systemPrompt`（[tests/helpers/mock-openai-server.ts:4-13](../../tests/helpers/mock-openai-server.ts#L4-L13) 实际字段为 `systemText`，同文件 `:485` 与 `:1941` 已正确使用 `req.systemText`），导致 `:1599 / 1601 / 1618` 实际在比较 `undefined === undefined`。
- **修复**：
  1. 将 `:1522, 1530, 1548, 1555` 全部改为 `req.systemText`；
  2. 在 `:1599` 之前增加非空断言（`baselineSystem` 在 `:1491` 声明为 `let baselineSystem = ""`）：
     ```ts
     assert.ok(baselineSystem.length > 0, "baselineSystem must be non-empty");
     ```
  3. *(隔离实跑已确认)*：修正为 `req.systemText` 并加非空断言后，`/plan on`、工具调用后、`/plan off` 三次前缀比较均通过，未暴露真实的缓存前缀缺陷。

### 3.6 `tests/subagent.test.ts`（10 条：`TS2339` ×7，`TS7022` ×1，`TS2349` ×2）
- **`:70-95` → 影响 `:218, 222, 545, 579, 603, 629, 663`**：`createFakeSubagentToolHarness` 中 `let registeredTool: ... | null = null` 在 `fakePi.registerTool` 回调内赋值，被 CFA 窄化为 `never`。
  - **修复**：提取局部类型别名 `FakeSubagentTool`，改为 `const registeredTools: FakeSubagentTool[] = [];`，回调内 `registeredTools.push(def)`，返回前 `assert.equal(registeredTools.length, 1, "subagent tool should be registered"); return registeredTools[0]!;`。
- **`:393-420` → 影响 `:413(×2), 418`**：`let toolCallHandler: ... | null = null` 在 `fakePi.on` 回调内赋值，同理被窄化为 `never`。
  - **修复**：改为 `const toolCallHandlers: Array<(event: { toolName: string; input: Record<string, unknown> }) => unknown> = [];`，回调内 `push(handler)`，随后 `assert.equal(toolCallHandlers.length, 1); const toolCallHandler = toolCallHandlers[0]!;`。

### 3.7 `tests/tui-ui.test.ts`（6 条：`TS2769` ×1，`TS7006` ×5）
- **`:287`（`TS2769`）**：`captureStdoutWrites` 中 `typeof encoding === "string" ? encoding : "utf8"` 推导为 `string`，不可赋给 `BufferEncoding`。
  - **修复**：使用 `Buffer.isEncoding` 类型守卫（已核实 `@types/node` 声明为 `encoding is BufferEncoding`）：
    ```ts
    const enc: BufferEncoding =
      typeof encoding === "string" && Buffer.isEncoding(encoding) ? encoding : "utf8";
    ```
    再传入 `Buffer.from(String(chunk), enc)`。
- **`:47` → 影响 `:909, 910, 911, 914, 915`（`TS7006`）**：`ecf2ab6` 将 `CustomMessageComponent` 改为 `let CustomMessageComponent: any;`，导致 `component.render(...)` 失去 `string[]` 返回类型，后续 `.map((line) => ...)` / `.some((line) => ...)` 触发隐式 `any`。
  - **修复**：恢复 `:47` 的显式构造器类型（可为 `undefined`）：
    ```ts
    let CustomMessageComponent:
      | (new (
          message: any,
          renderer: any,
          markdownTheme?: any,
          outputPad?: number,
        ) => { render(width: number): string[]; dispose?(): void; setExpanded?(expanded: boolean): void })
      | undefined;
    ```
    在 `:903` 调用 `new CustomMessageComponent(...)` 前加 `assert.ok(CustomMessageComponent);` 窄化即可消除全部 5 条错误。

---

## 4. 约束与明确非目标

- **严禁**通过新增 `as any`、`@ts-ignore`、`@ts-expect-error` 或关闭/放宽 `strict` / `noImplicitAny` / `strictNullChecks` 消除上述错误。
- **不升级** `@earendil-works/pi-coding-agent`（`1.8.0 → 1.10.0` 单独评估）。
- **不顺带引入** ESLint、Prettier、构建/打包工具（esbuild/tsup）或复杂 CI 工作流。
- **不改动** `evals/fixtures/` 下的任何评测样例文件。
- **不趁机重写** `tests/subagent.test.ts` 或 `tests/tui-ui.test.ts` 的既有 `fakePi as any`、helper 或分组结构，仅做消除 38 条错误所需的最小修改。
- **不修改** `package.json` 的 `files` 字段（确保 `tsconfig.json` 与 `devDependencies` 不污染 `pi package` 发布包）。

---

## 5. 文件改动清单与规模预估

| 文件 | 操作 | 预估行数 | 说明 |
| :--- | :--- | ---: | :--- |
| `tsconfig.json` | 新增 | ~25 | `ES2024` + `DOM`、`NodeNext`、`strict`、`noEmit`、`erasableSyntaxOnly`、`verbatimModuleSyntax` |
| `package.json` | 修改 | +10 | `scripts`（`test`/`eval`/`typecheck`）+ `devDependencies`（3 项） |
| `package-lock.json` | 修改 | 自动生成 | 锁定 3 项新增开发依赖及 `undici-types` 对齐（不计入下方手工行数） |
| `extensions/lib/web-text.ts` | 修改 | ±5 | `:103` 将 `"svg"` 拆为 `nodeName.toLowerCase()` 过滤函数（R2） |
| `extensions/lib/bg-task-manager.ts` | 修改 | ±10 | 合并 `killTask` 两条异步返回并重新绑定 `task = handle.record`（R1）+ `Promise.withResolvers<void>()` |
| `extensions/modules/async-bash.ts` | 修改 | ±1 | `tasks` handler 加 `async` |
| `extensions/modules/goal-mode.ts` | 修改 | ±1 | `goal` handler 加 `async` |
| `extensions/modules/compact-tools.ts` | 修改 | ±2 | 移除 `ToolRenderContext` import，改为 `Parameters<...>` 派生 |
| `tests/goal-e2e.test.ts` | 修改 | ±5 | 4 处 `req.systemPrompt` → `req.systemText` + 非空断言 |
| `tests/subagent.test.ts` | 修改 | ±12 | 2 处回调赋值改数组收集 |
| `tests/tui-ui.test.ts` | 修改 | ±12 | `Buffer.isEncoding` 守卫 + `CustomMessageComponent` 构造器类型 |
| **合计** | 1 新增 / 10 修改 | **约 75–115 行（另计 `package-lock.json`）** | 零新增运行时依赖 |

*(注：经逐条核实后，实际手工改动小于立项时的 105–250 行粗估。)*

---

## 6. 分阶段实现规划与验收

> 将“装依赖 + 建配置 + 修复全部错误”合并为单个绿色提交（`11a`），避免出现“故意提交带 29 条 `typecheck` 报错的中间提交”而与 `/skill:implement-plan-iterations` 门禁产生歧义。

### 阶段 11a · 固定依赖、新增配置并修复全部类型错误
- **改动点**：`tsconfig.json`、`package.json`、`package-lock.json`，以及第 3 节列出的 5 个生产文件与 3 个测试文件（共 1 新增 / 10 修改）。
- **实现需求**：
  1. 按第 2 节安装 `typescript@5.9.3`、`@types/node@^24.0.0`、`@types/turndown`，写入 `tsconfig.json` 与 `scripts`（`test` / `eval` / `typecheck`）；
  2. 先跑一次 `npm run typecheck` 记录安装 `@types/turndown` 后的基线诊断（预期从 `38` 降至约 **`29`** 条）；
  3. 按第 3.1–3.7 节（含 R1、R2）逐项修复全部错误与 `tests/goal-e2e.test.ts` 4 处假通过断言，严禁新增 `as any` / `@ts-ignore` / `@ts-expect-error` 或放宽 `tsconfig.json` 严格选项。
- **验收条件**：
  - `npx tsc --version` 输出 `5.9.3`；
  - `git diff package.json` 确认 `dependencies`、`peerDependencies`、`files` 未变动，未升级 `@earendil-works/pi-coding-agent`；锁文件仅含 `typescript`、`@types/turndown`、`@types/node` 及传递依赖 `undici-types` 变化；
  - `npm run typecheck` **退出码 0，零错误**；
  - `git diff` 核查确认未新增任何 `as any`、`@ts-ignore`、`@ts-expect-error`；
  - 直接运行（走系统 Pi `1.10.0`）：`node --test --test-isolation=none tests/goal-e2e.test.ts tests/subagent.test.ts tests/bg-task-manager.test.ts tests/tui-ui.test.ts tests/web-fetch.test.ts` 全绿；
  - 空 `HOME` 环境：`HOME=$(mktemp -d) node --test tests/tui-ui.test.ts` 0 失败（仅跳过宿主兼容性用例）；
  - 独立提交：`feat(typecheck): add strict tsconfig and fix baseline type errors`。

### 阶段 11b · 全量回归、打包检查与文档关单
- **改动点**：`docs/optimizations/11-static-typecheck.md`（状态改为 `已完成` 并补记提交与验证结果）、`docs/optimizations/README.md`（同步索引状态）。
- **实现需求**：验证全仓脚本与回归均通过，并完成优化 11 自动关单（全部验收项均可自动验证，无需额外人工门禁）。
- **验收条件**：
  - `npm run typecheck`（0 错误）、`npm test`（走 `node_modules/.bin` 优先的 Pi `1.8.0`，正常 `HOME` 下 `tests/tui-ui.test.ts` 0 skipped）、`npm run eval` 全部退出码 0；
  - `npm pack --dry-run` 确认打包清单不包含 `tsconfig.json`；
  - `git diff --check` 通过；
  - 独立提交：`docs(optimizations): close opt11 and update index`。

---

## 7. 验收记录

- **阶段 11a（`3b3fe35`）**：按第 2.2 节安装 `typescript@5.9.3`、`@types/node@^24.0.0`（锁文件 `24.19.5`）与 `@types/turndown@5.0.6`，新增根 `tsconfig.json` 与 `package.json` 脚本；安装后首次 `npm run typecheck` 基线为 **29 条错误**（与文档预期一致），修复第 3.1–3.7 节全部 8 个文件后 `npm run typecheck` 退出码 0、零错误，未新增 `as any` / `@ts-ignore` / `@ts-expect-error`。
- **11a 验收**：
  - `npx tsc --version`：`Version 5.9.3`
  - `git diff package.json`：`files`、`dependencies`、`peerDependencies` 未改动，Pi `1.8.0` 未升级；`package-lock.json` 仅含 `typescript`、`@types/turndown`、`@types/node`、`undici-types` 变化
  - `npm run typecheck`：退出码 0，零错误
  - `node --test --test-isolation=none tests/goal-e2e.test.ts tests/subagent.test.ts tests/bg-task-manager.test.ts tests/tui-ui.test.ts tests/web-fetch.test.ts`：73/73 通过（直接运行，走系统 Pi `1.10.0`；`tests/tui-ui.test.ts` 0 skipped）
  - `HOME=$(mktemp -d) node --test tests/tui-ui.test.ts`：tests 35、pass 26、fail 0、skipped 9（仅 Pi 1.10.0 宿主兼容性测试跳过，含跳过原因）
- **阶段 11b 全量验收**：
  - `npm run typecheck`：退出码 0，零错误
  - `npm test`：tests 140、suites 32、pass 140、fail 0、skipped 0（优先使用仓库内 Pi `1.8.0`；`tests/tui-ui.test.ts` 0 skipped）
  - `npm run eval`：tests 11、suites 3、pass 11、fail 0
  - `npm pack --dry-run`：29 个文件，不包含 `tsconfig.json`
  - `git diff --check`：通过
- **文档关单**：本文件与 [docs/optimizations/README.md](README.md) 索引状态同步更新为已完成。
