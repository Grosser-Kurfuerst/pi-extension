# Pi 本地轻量评测套件 (`evals/`)

基于 Node v24 原生 TypeScript 支持（零第三方依赖），通过 `pi --mode json / rpc --no-session` 对 `pi`（及后续自定义扩展）进行自动化协议冒烟、工具调用、编辑准确率、长驻闭环与工作流回归测试。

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
node evals/run.ts --extension ./extensions/index.ts

# 运行长驻 RPC 专项用例并重复 2 次观测稳定性与缓存
node evals/run.ts --extension ./extensions/index.ts \
  --case rpc-async-bash-wake,rpc-goal-loop,rpc-goal-bg-guidance,rpc-plan-to-review \
  --repeat 2

# 跨模型测试（例如 Qwen4-Max，指定思考挡位与协议探测挡位）
node evals/run.ts --model qoder/qoder-team/qmodel_latest \
  --thinking high --thinking-levels low,high,xhigh \
  --append-system-prompt ./prompts/APPEND_SYSTEM.md \
  --extension ./extensions/index.ts

# 运行评测器与 CLI 确定性自测（无需模型调用）
node --test evals/*.test.ts

# 失败排障时保留 /tmp 临时目录
node evals/run.ts --case edit-stress --keep-tmp
```

## 用例清单

| Case ID | 测试目标 |
| :--- | :--- |
| `protocol-thinking` | 测思考协议（默认 `low` / `high` / `max`，可由 `--thinking-levels` 覆盖）、thinking 块解析、防 `<think>` 与原始工具标记泄漏 |
| `multi-turn-cache` | 强制 4 轮串行工具调用，验多轮回传无报错 + 统计 `cacheRead` 命中率 |
| `edit-stress` | ~230 行代码跨 3 处局部修改，统计原版 `edit` 报错重试率并跑单测验证 |
| `noisy-logs` | 320 行仿真构建噪音日志下定位并修复解析器 bug |
| `spec-impl` | 按 `SPEC.md` 实现 `TtlLruCache`，结束后注入外部独立验收单测验证 |
| `plan-readonly-guard` | 扩展专属：`/plan on` 生效与只读写入拦截 |
| `proactive-verify` | 扩展专属：无显式提示下的改后主动验证率 |
| `rpc-async-bash-wake` | 长驻 RPC：`async-bash` 自动切后台、真实空闲唤醒（区分纯通知）与轮询统计 |
| `rpc-goal-loop` | 长驻 RPC：`/goal` + 慢测 `waiting_bg` 唤醒与“末次修改 → 验测 → `goal_complete`”顺序校验 |
| `rpc-goal-bg-guidance` | 长驻 RPC：门控信号确保 `waiting_bg` 期间人工插话追加需求，校验双目标均经实测并独立通过 |
| `rpc-plan-to-review` | 长驻 RPC：独立 `/plan on` / `/plan off` 切换 → 编码修复 → `subagent(reviewer)` 全流程与切换首轮缓存观测 |
| `web-search-to-fetch` | 扩展专属（本地 Mock Exa + 文档站）：正例/召回，验证 `web_search` 摘要不足时主动 `web_fetch` 官方页并通过独立单测 |
| `web-search-sufficient` | 扩展专属（本地 Mock Exa + 文档站）：反例/精确率，验证 `web_search` 摘要已完整时不误触发 `web_fetch` |

## 本目录文件清单

- `evals/package.json` — 仅声明 `"type": "module"` 供 Node v24 原生执行 `.ts`
- `evals/pi-runner.ts` — `pi --mode json` 执行器、LF JSONL 解析与临时目录隔离清理
- `evals/rpc-runner.ts` — `pi --mode rpc` 游标客户端与纯函数轨迹分析器（唤醒分类、顺序验测、分窗口缓存）
- `evals/rpc-analyzer.test.ts` — RPC 轨迹分析器防放水纯函数单测
- `evals/evals-cli.test.ts` — CLI 思考参数、主+子合并账单与 Qwen 出站思考挡位确定性单测
- `evals/cases.ts` — 5 个默认用例 + 8 个扩展/长驻专项用例与确定性断言
- `evals/run.ts` — CLI 入口（支持 `--thinking`、`--thinking-levels`、`--repeat N`）与主+子合并汇总报表
- `evals/fixtures/slow-verify/` — 可控延时与门控信号文件的慢速验证夹具
- `evals/fixtures/multi-turn/` — 用例 2 串行读取样本
- `evals/fixtures/edit-stress/` — 用例 3 长文件编辑样本与单测
- `evals/fixtures/noisy-logs/` — 用例 4 长日志样本与单测
- `evals/fixtures/spec-impl/` — 用例 5 技术方案与代码骨架
- `evals/fixtures/spec-impl-verify/` — 用例 5 独立验收单测（运行期对模型不可见）
