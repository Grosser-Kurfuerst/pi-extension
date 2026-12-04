# Pi 本地轻量评测套件 (`evals/`)

基于 Node v24 原生 TypeScript 支持（零第三方依赖），通过 `pi --mode json --no-session` 对 `pi`（及后续自定义扩展）进行自动化协议冒烟、工具调用、编辑准确率和工作流回归测试。

## 副作用消除说明

- **不修改本仓库文件**：每个用例都会在 `/tmp/pi-eval-*` 下创建独立临时工作目录并复制对应 fixture 运行。
- **不污染 Pi 会话记录**：调用 `pi` 时固定传递 `--no-session --no-mcp --no-approve`。
- **自动清理**：用例结束或 `Ctrl+C` 中断时自动删除所有 `/tmp/pi-eval-*` 目录（仅显式加 `--keep-tmp` 时保留）。
- **整目录可一键删除**：本套件所有文件均收敛在 `evals/` 目录内，后续不需要时直接 `rm -rf evals` 即可彻底移除。

## 用法

```bash
# 查看全部用例
node evals/run.ts --list

# 跑全部 5 个用例（默认模型 qoder/qoder-team/dfmodel）
node evals/run.ts

# 只跑单个或指定用例
node evals/run.ts --case protocol-thinking
node evals/run.ts --case protocol-thinking,multi-turn-cache

# 后续挂载自定义扩展做 A/B 对比
node evals/run.ts --extension ./extensions/patch-edit.ts

# 失败排障时保留 /tmp 临时目录
node evals/run.ts --case edit-stress --keep-tmp
```

## 用例清单

| Case ID | 测试目标 |
| :--- | :--- |
| `protocol-thinking` | 测 `low` / `high` / `max` 三挡思考协议、thinking 块解析与防 `<think>` 泄漏 |
| `multi-turn-cache` | 强制 4 轮串行工具调用，验多轮回传无报错 + 统计 `cacheRead` 命中率 |
| `edit-stress` | ~230 行代码跨 3 处局部修改，统计原版 `edit` 报错重试率并跑单测验证 |
| `noisy-logs` | 320 行仿真构建噪音日志下定位并修复解析器 bug |
| `spec-impl` | 按 `SPEC.md` 实现 `TtlLruCache`，结束后注入外部独立验收单测验证 |

## 本目录文件清单

- `evals/package.json` — 仅声明 `"type": "module"` 供 Node v24 原生执行 `.ts`
- `evals/pi-runner.ts` — `pi --mode json` 执行器、LF JSONL 解析与临时目录隔离清理
- `evals/cases.ts` — 5 个用例与确定性断言
- `evals/run.ts` — CLI 入口与汇总报表
- `evals/fixtures/multi-turn/` — 用例 2 串行读取样本
- `evals/fixtures/edit-stress/` — 用例 3 长文件编辑样本与单测
- `evals/fixtures/noisy-logs/` — 用例 4 长日志样本与单测
- `evals/fixtures/spec-impl/` — 用例 5 技术方案与代码骨架
- `evals/fixtures/spec-impl-verify/` — 用例 5 独立验收单测（运行期对模型不可见）
