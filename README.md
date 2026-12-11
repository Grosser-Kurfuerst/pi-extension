# pi-kit (`pi-extension`)

面向官方 Pi（`@earendil-works/pi-coding-agent` `1.8.0+`）的**单一入口研发扩展包（Pi Package）**。

本项目在不 fork、不修改 Pi 内核源码的前提下，仅通过官方 `ExtensionAPI` 与纯 Node/TypeScript 模块，为日常研发工作流补齐只读规划、独立只读评审子智能体、长耗时后台命令、探索型自主闭环、按需联网检索与 `read` 行号增强等能力，同时坚持**静态提示词与工具前缀稳定**（保护 Prompt Cache）和**实证数据驱动演进**。

---

## 核心能力

| 模块 | 命令 / 工具 | 说明 |
| :--- | :--- | :--- |
| **工程纪律与行号增强** | 自动生效（`read` 钩子 + 内置系统追加提示词） | 单入口自动注入 [prompts/APPEND_SYSTEM.md](prompts/APPEND_SYSTEM.md) 工程执行纪律；`read` 文本输出自动附带 `<行号>: ` 前缀，减少 `nl`/`rg -n` 往返。 |
| **只读规划模式** | `/plan [on \| off \| status]` | 在交互会话中拦截 `edit`/`write` 及写副作用命令，安全调研与讨论方案；动态状态只追加到对话队尾，不改写静态系统前缀。 |
| **独立只读子智能体** | `subagent`（角色：`reviewer` / `explorer`） | 以独立无扩展子进程运行，严格限定只读工具白名单并提供无 Shell 的受限 `git_read`；内置 7 维代码评审角色 [agents/reviewer.md](agents/reviewer.md) 与调研角色 [agents/explorer.md](agents/explorer.md)。 |
| **长耗时异步命令** | `bash`（增强）、`bg_task`、`/tasks` | 在长驻会话（TUI / RPC）下超时命令自动转入后台进程组状态机、从第 1 字节无损落盘并在结束后主动唤醒 Agent；在一次性模式（`-p` / `--mode json`）下同步跑完再退出。 |
| **探索型自主闭环** | `/goal [任务] [--max-turns N]`、`/goal status \| stop`、`goal_complete` | 为开放式长程任务提供统一轮次预算（默认 12 轮）、`waiting_bg` 后台等待唤醒及运行期人工插话协作。 |
| **按需联网检索与抓页** | `web_search`、`web_fetch` | `web_search` 默认零配置走免费 Exa MCP，配置 `DEEPSEEK_API_KEY` 后自动优先走 DeepSeek Search API；`web_fetch` 内置 SSRF / DNS 绑定校验与 HTML 正文 Markdown 提取。 |

---

## 快速开始

### 环境要求
- 官方 `pi`（已验证基线：`1.8.0`）
- Node.js `v24+`（原生 TypeScript 执行）

### 安装与启用

```bash
# 1. 克隆并安装依赖（HTML 正文提取依赖 readability / linkedom / turndown）
npm install

# 2. 作为 Pi Package 安装到本地 Pi 配置（全局生效，随源码更新）
pi install /path/to/pi-extension

# 查看已安装扩展 / 卸载
pi list
pi remove /path/to/pi-extension
```

开发或临时试用也可以直接单次挂载：

```bash
pi -e ./extensions/index.ts
```

### 可选环境变量（联网工具）

不配置任何环境变量即可开箱使用全部功能（`web_search` 默认走免费 Exa MCP）：

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `DEEPSEEK_API_KEY` | 空 | 配置后 `web_search` 在 `auto` 模式下自动优先使用 DeepSeek Search API |
| `PI_WEB_SEARCH_PROVIDER` | `auto` | 显式路由：`auto` / `exa` / `deepseek`（不静默跨后端回退） |
| `EXA_API_KEY` | 空 | 可选，用于提高 Exa MCP 速率配额 |
| `EXA_MCP_URL` | `https://mcp.exa.ai/mcp` | 可选，覆盖 Exa MCP 端点（用于代理或本地测试） |
| `DEEPSEEK_SEARCH_BASE_URL` | DeepSeek 官方检索端点 | 可选，覆盖 DeepSeek Search API 端点 |

---

## 测试与本地评测

> 注意：请勿在仓库根目录直接运行裸 `node --test`（会扫描 `evals/fixtures/` 中刻意失败的评测夹具）。

```bash
# 仓库自动化单测 + 真实 Pi 单入口 E2E 回归
node --test --test-isolation=none tests/*.test.ts

# 评测框架 CLI 与轨迹分析器确定性自测（无需模型调用）
node --test evals/*.test.ts

# 查看全部真实模型评测用例（详见 evals/README.md）
node evals/run.ts --list
```

---

## 目录结构

```text
.
├── extensions/
│   ├── index.ts          # 唯一扩展入口：组装共享状态、注入静态纪律并固定顺序注册模块
│   ├── modules/          # 各功能模块（plan-mode / async-bash / subagent / goal-mode / web-search）
│   └── lib/              # 无 UI 依赖的纯逻辑核心（只读守卫、进程组状态机、搜索/抓页客户端等）
├── agents/               # 内置只读子智能体角色定义（reviewer.md / explorer.md）
├── prompts/              # 随扩展内置注入的静态工程执行纪律（APPEND_SYSTEM.md）
├── tests/                # 纯逻辑单测与真实 Pi 子进程 E2E 验收测试
├── evals/                # 面向真实模型的轻量回归与长驻 RPC 专项评测套件
└── docs/                 # 设计方案、阶段 1–5 实现文档、优化记录与历次实测报告
```

---

## 文档导航

完整文档入口见 [docs/README.md](docs/README.md)：
- [整体技术方案与分阶段规划](docs/design.md)
- [分阶段详细实现文档索引（Phase 1–5）](docs/phases/README.md)
- [实证驱动的增量优化文档索引（优化 1–8）](docs/optimizations/README.md)
- [历次评测结果报告索引](docs/evaluations/README.md)
- [本地轻量评测套件说明](evals/README.md)
