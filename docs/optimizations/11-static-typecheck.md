# 优化 11 · 静态类型检查与存量类型错误修复

> **状态**：待实施（已完成基线 `fd3aeaa` 下 `tsc 5.9.3` 逐条取证与方案细化；建议在[阶段 6](../phases/phase-6.md) 实施前完成）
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

### 1.2 两个容易踩坑的 `tsconfig.json` 实测事实
1. **必须包含 `"DOM"` lib**：[extensions/lib/web-text.ts:211](../../extensions/lib/web-text.ts#L211)（及 `Readability` / `@types/turndown`）引用了全局 `Document` 等 DOM 类型；若仅配 `"lib": ["ES2024"]` 会多出 14 条级联报错，配 `"lib": ["ES2024", "DOM"]` 即可消除。
2. **必须排除 `evals/fixtures/**`**：[evals/fixtures/spec-impl-verify/cache.verify.test.ts:3](../../evals/fixtures/spec-impl-verify/cache.verify.test.ts#L3) 故意 `import { TtlLruCache } from "./cache.ts"`（该文件由被测模型在评测运行时创建），并非仓库源码，必须放入 `exclude`。
3. **启用 `"erasableSyntaxOnly": true`（零额外错误）**：TypeScript 5.8+ 提供的原生开关，直接禁止 Node 24 无法剥离的 `enum`、`namespace`、构造函数参数属性等语法；实测在当前仓库 **0 条新增报错**，可防止阶段 6 误写运行时不兼容语法。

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
  *(注：若 `@types/node@^24` 因现有传递依赖版本导致与 `26.6.11` 产生新的类型差异，如实记录；若 `node_modules/@types/node` 被 npm 嵌套保留在 `^24`，以 `npm run typecheck` 为准。)*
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


### 3.1 `extensions/lib/web-text.ts`（10 条：`TS7016` ×1，`TS7006` ×9）
- **位置**：`:3`（`import TurndownService from "turndown"`），`:112, 115(×2), 132(×2), 148(×2), 157(×2)`（`turndown.addRule` 的 `filter` / `replacement` 参数）。
- **修复**：
  1. 在阶段 11a 安装 `@types/turndown`（安装后 `TS7016` 与回调 `TS7006` 将直接消除）。
  2. 若安装后 `@types/turndown` 将 `node` 类型定义为不含 `getAttribute` 的联合类型，在回调中用最小类型守卫窄化（例如 `if (!("getAttribute" in node)) return ...`），**严禁使用 `as any`**。
  3. *(仅当私有源确实不存在 `@types/turndown` 时)*：改用最小声明文件 `extensions/types/turndown.d.ts`（仅声明本文件用到的 `TurndownService` 构造选项、`remove`、`escape`、`addRule`），禁止一行空壳 `declare module "turndown";`。

### 3.2 `extensions/lib/bg-task-manager.ts`（5 条：`TS2367` ×2，`TS2349` ×3）
- **`:1157, 1164`（`TS2367`）**：`killTask()` 在 `:1149` 做了 `if (handle.record.status !== "running") return ...`，随后 `await existingFinalization` / `await handle.cancelAndKill(...)` 会在异步期间修改 `handle.record.status`，但 TS 不会跨 `await` 放宽对象属性窄化。
  - **修复**：`BgTaskStatus` 已在 `:14` 导入；在两处 `await` 之后分别读取 `const finalStatus: BgTaskStatus = handle.record.status;`（无需 `as` 断言，`"running"` 可直接赋给 `BgTaskStatus`），再返回 `alreadyFinished: finalStatus !== "cancelled"`。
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
  3. *(注意)*：若修复后运行 `tests/goal-e2e.test.ts` 暴露真实的系统提示词前缀不一致，**立即停止并回报**，不要通过放宽断言掩盖。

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
| `tsconfig.json` | 新增 | ~24 | `ES2024` + `DOM`、`NodeNext`、`strict`、`noEmit`、`erasableSyntaxOnly` |
| `package.json` | 修改 | +10 | `scripts`（`test`/`eval`/`typecheck`）+ `devDependencies`（3 项） |
| `package-lock.json` | 修改 | 自动生成 | 锁定 3 项新增开发依赖（不计入下方手工行数） |
| `extensions/lib/web-text.ts` | 修改 | 0–10 | 若 `@types/turndown` 需窄化 `getAttribute` 则补守卫 |
| `extensions/lib/bg-task-manager.ts` | 修改 | ±6 | `finalStatus: BgTaskStatus` + `Promise.withResolvers<void>()` |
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

### 阶段 11a · 固定开发依赖、新增 `tsconfig.json` 与 `npm` scripts
- **改动点**：`tsconfig.json`、`package.json`、`package-lock.json`。
- **实现需求**：按第 2 节安装 `typescript@5.9.3`、`@types/node@^24.0.0`、`@types/turndown`，写入 `tsconfig.json` 与 `scripts`（`test` / `eval` / `typecheck`）。
- **验收条件**：
  - `git diff package.json` 确认 `dependencies`、`peerDependencies`、`files` 未变动，未升级 `@earendil-works/pi-coding-agent`；
  - `npx tsc --version` 输出 `5.9.3`；
  - 运行 `npm run typecheck` **预期非零退出**，可稳定复现剩余基线错误（安装 `@types/turndown` 后预计从 38 条降至约 28–32 条；若出现意外额外错误如 `@types/node` 差异，记录并纳入 11b 处理）；
  - 独立提交：`chore(typecheck): add tsconfig, npm scripts, and typescript dev dependencies`。

### 阶段 11b · 修复全部类型错误与 `goal-e2e.test.ts` 假通过断言
- **改动点**：第 3 节列出的 5 个生产文件与 3 个测试文件（共 8 文件）。
- **实现需求**：按第 3.1–3.7 节逐项修复，严禁新增 `as any` / `@ts-ignore` / `@ts-expect-error` 或放宽 `tsconfig.json` 严格选项。
- **验收条件**：
  - `npm run typecheck` **退出码 0，零错误**；
  - `git diff` 核查确认未新增任何 `as any`、`@ts-ignore`、`@ts-expect-error`；
  - `node --test --test-isolation=none tests/goal-e2e.test.ts tests/subagent.test.ts tests/bg-task-manager.test.ts tests/tui-ui.test.ts tests/web-fetch.test.ts` 全绿（重点确认 `goal-e2e.test.ts` 修复 `req.systemText` 与非空断言后真实通过）；
  - `HOME=$(mktemp -d) node --test tests/tui-ui.test.ts` 仍为 0 失败（仅跳过宿主兼容性用例）；
  - 独立提交：`fix(types): resolve strict tsc errors and goal-e2e systemText assertion`。

### 阶段 11c · 全量回归与文档状态更新
- **改动点**：`docs/optimizations/11-static-typecheck.md`（状态改为 `已完成` 并补记提交与验证结果）、`docs/optimizations/README.md`（同步索引状态）。
- **实现需求**：验证全仓脚本与回归均通过，并完成优化 11 文档落账。
- **验收条件**：
  - `npm run typecheck`、`npm test`、`npm run eval` 全部退出码 0（其中 `npm test` 正常 `HOME` 下 `tests/tui-ui.test.ts` 0 skipped）；
  - `npm pack --dry-run` 确认打包清单不包含 `tsconfig.json`；
  - `git diff --check` 通过；
  - 独立提交：`docs(optimizations): close opt11 and update index`。
