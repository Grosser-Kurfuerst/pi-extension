# 优化 11 · 静态类型检查与存量类型错误修复

> **状态**：待细化（立项占位；建议在 [优化 10](10-tui-bg-widget-and-compact-tools.md) 收尾后、[阶段 6](../phases/phase-6.md) 实施前完成）
> **适用基准**：Node `v24+`（原生剥离类型执行 `.ts`）、TypeScript `5.9+`、`@earendil-works/pi-coding-agent`
> **归属说明**：工程基建增量优化（引入静态类型检查并修复存量类型缺陷，不新增 LLM 工具或运行时依赖），归入 `docs/optimizations/`。

---

## 1. 背景与目标

仓库当前依赖 Node.js 24 直接剥离类型运行 `.ts`，根目录缺少 `tsconfig.json`，[package.json](../../package.json) 亦无 `scripts`，导致类型与字段名错误无法在运行前发现。

在基线 `ecf2ab6` 下使用 TypeScript `5.9.3`（`strict + noEmit + NodeNext + skipLibCheck`）对生产入口、测试与 `evals/` 做只读检查，共发现 **38 条类型错误**（较 `ea71268` 的 33 条新增 5 条，集中在 `ecf2ab6` 改为动态加载宿主组件后的 `tests/tui-ui.test.ts:921-927`）：

| 文件 | 当前错误数 |
| :--- | ---: |
| `extensions/lib/web-text.ts` | 10 |
| `tests/subagent.test.ts` | 10 |
| `tests/tui-ui.test.ts` | 6 |
| `extensions/lib/bg-task-manager.ts` | 5 |
| `tests/goal-e2e.test.ts` | 4 |
| 其他三个模块 | 3 |
| **合计** | **38** |

## 2. 已确认的代表性缺陷

1. **测试假通过断言**：[tests/goal-e2e.test.ts:1522](../../tests/goal-e2e.test.ts#L1522)（及第 `1530 / 1548 / 1555` 行）误读 `req.systemPrompt`，而 Mock 请求对象的实际字段为 `systemText`（[tests/helpers/mock-openai-server.ts:4-13](../../tests/helpers/mock-openai-server.ts#L4-L13)），导致静态前缀一致性断言实际比较 `undefined === undefined`。修复时改为 `req.systemText` 并补充 `assert.ok(...)` 非空断言。
2. **未导出的宿主类型**：[extensions/modules/compact-tools.ts:1-8](../../extensions/modules/compact-tools.ts#L1-L8) 导入了 `ToolRenderContext`，但 Pi `1.8.0` 与 `1.10.0` 顶层 `dist/index.d.ts` 均未导出该类型（需改为从公开类型 `Parameters<NonNullable<ToolRenderers["renderCall"]>>[2]` 派生，而非导入内部路径）。

## 3. 范围与约束

- **主要内容**：
  1. 新增 `tsconfig.json`（`noEmit`、`allowImportingTsExtensions`、`NodeNext`、`strict`；覆盖 `extensions/`、`tests/`、`evals/`，并为后续阶段 6 预留/覆盖 `bridge/`）并在 `package.json` 添加 `test` / `eval` / `typecheck` 脚本；
  2. 显式安装并固定 `typescript` 与 `@types/node` 为 `devDependencies`，补齐缺失的第三方类型声明；
  3. 逐条修复存量类型错误及上述假断言。
- **硬约束与非目标**：
  - 严禁通过大量 `as any`、`@ts-ignore` / `@ts-expect-error` 或放宽 `strict` 掩盖错误；
  - `@earendil-works/pi-coding-agent` 从 `1.8.0` 升级到 `1.10.0` **单独评估**，不随本优化顺手升级；
  - **不顺带引入** ESLint、Prettier、构建工具或复杂 CI；
  - `package.json` 的 `files` 字段保持仅含 `extensions` / `agents` / `prompts`，不把 `tsconfig.json` 打入发布包。

## 4. 粗略规模预估

| 改动 | 预估 |
| :--- | ---: |
| `tsconfig.json` 与 `package.json` scripts | 25–40 行 |
| 生产代码类型修复 | 30–80 行 |
| 测试及 Mock 类型修复 | 40–100 行 |
| 缺失的有效断言与回归 | 10–30 行 |
| **合计** | **105–250 行（另计 `package-lock.json`）** |

## 5. 初步分阶段骨架与待细化事项

| 阶段 | 具体任务 | 验收条件 |
| :---: | :--- | :--- |
| **11a** | 固定开发依赖（`typescript`、`@types/node` 及缺失声明），新增 `tsconfig.json` 与 `npm` scripts | 可稳定复现完整类型错误基线 |
| **11b** | 修复生产代码、测试类型与 `goal-e2e.test.ts` 假通过断言 | `npm run typecheck` 零错误 |
| **11c** | 全量回归与文档/索引状态更新 | `npm test`、`npm run eval` 全通过 |

> **待细化**：待 [优化 10](10-tui-bg-widget-and-compact-tools.md) 的 Q1 合并完成后，在最新 `HEAD` 上重跑一次 `tsc --noEmit`，再补充具体错误逐条清单、各阶段改动文件清单与提交信息后再交付实施（避免当前行号漂移）。
