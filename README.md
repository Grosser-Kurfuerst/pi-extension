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
| **按需联网检索与抓页** | `web_search`、`web_fetch` | `web_search` 默认零配置走免费 Exa MCP，在 Pi 全局 `auth.json` 配置 DeepSeek 搜索凭据后自动优先走 DeepSeek Search API（详见[联网工具配置](#联网工具配置pi-全局配置文件)）；`web_fetch` 内置 SSRF / DNS 绑定校验与 HTML 正文 Markdown 提取。 |
| **TUI 展示与完工提醒** | 自动生效（`compactTools` / `bell` 可关） | TUI 输入框上方展示动态后台任务 Widget（`200ms` 动画与耗时/超时，替换底栏 `bg:N`）与单行 `bg-task-done` 摘要；工具调用（含报错）默认单行折叠，按 `Ctrl+O`（或 `fullscreen` 单击）展开并带左侧彩色竖线；对话下方常驻显示等待/完工/失败/耗尽时间与累计耗时，彻底结算时发送 `\x07` 响铃以在 `tmux` 后台窗口高亮 `!`（不覆盖窗口名；`piKit.ui.bell` 仅控制响铃）。 |
| **TUI 远程委派桥** | `/bridge [on [name] \| off \| status]`、`pi-bridge`、`pi-bridge-mcp` | 在本地活跃 Pi TUI（含 `tmux`）中按需监听私有 Unix Socket，供 Antigravity / Codex 通过 MCP 与 CLI 委派编码、测试或长耗时实验；默认关闭，不污染静态系统前缀与工具定义。 |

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

### 联网工具配置（Pi 全局配置文件）

`web_search` 从 Pi 当前用户配置目录（默认 `~/.pi/agent/`，遵循 `PI_CODING_AGENT_DIR`）的全局 `auth.json` 与 `settings.json` 读取配置；两个文件均由用户维护、扩展只读，修改后下次搜索生效。不配置时默认可直接匿名使用免费 Exa MCP。

**最小配置（启用 DeepSeek 搜索）**：在 `auth.json` 顶层加入以下条目（保留已有模型凭据、包列表与其他条目，建议权限 `0600`）：

```json
{
  "pi-kit-deepseek-search": {
    "type": "api_key",
    "key": "<DeepSeek Search API Key>"
  }
}
```

Exa 可匿名使用；需要密钥时在同一文件顶层加入 `"pi-kit-exa-search": { "type": "api_key", "key": "<Exa API Key>" }`。两个条目各自独立，不使用模型推理凭据。

**可选配置（后端与自定义端点）**：只需在 `settings.json` 的 `piKit.webSearch` 中填写希望覆盖的字段。两个 URL 均为完整请求地址，客户端不再拼接路径：

```json
{
  "piKit": {
    "webSearch": {
      "provider": "auto",
      "deepseekSearchBaseUrl": "https://api.deepseek.com/v1/tools/search",
      "exaMcpUrl": "https://mcp.exa.ai/mcp"
    }
  }
}
```

| `provider` | 选择规则 |
| :--- | :--- |
| 省略或 `auto` | 有非空 DeepSeek 搜索密钥就用 DeepSeek，否则用 Exa |
| `deepseek` | 固定 DeepSeek，缺少密钥时在发请求前报错 |
| `exa` | 固定 Exa，有 Exa 密钥才发送 `x-api-key` |

**环境变量覆盖**：保留环境变量以兼容临时覆盖、旧部署和本地评测，优先级为 **环境变量 > 全局配置文件 > 默认值**；显式空字符串会屏蔽文件中的对应值（例如评测时用 `DEEPSEEK_API_KEY=""`、`EXA_API_KEY=""` 隔离本机凭据）。

| 环境变量 | 对应全局文件字段 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `DEEPSEEK_API_KEY` | `auth.json` → `pi-kit-deepseek-search.key` | 空 | 配置后 `web_search` 在 `auto` 模式下自动优先使用 DeepSeek Search API |
| `PI_WEB_SEARCH_PROVIDER` | `settings.json` → `piKit.webSearch.provider` | `auto` | 显式路由：`auto` / `exa` / `deepseek`（不静默跨后端回退） |
| `EXA_API_KEY` | `auth.json` → `pi-kit-exa-search.key` | 空 | 可选，用于提高 Exa MCP 速率配额 |
| `EXA_MCP_URL` | `settings.json` → `piKit.webSearch.exaMcpUrl` | `https://mcp.exa.ai/mcp` | 可选，覆盖 Exa MCP 端点（用于代理或本地测试） |
| `DEEPSEEK_SEARCH_BASE_URL` | `settings.json` → `piKit.webSearch.deepseekSearchBaseUrl` | DeepSeek 官方检索端点 | 可选，覆盖 DeepSeek Search API 端点 |

### TUI 显示与响铃配置（可选）

两项均默认开启，仅读取全局 `settings.json`（忽略工作区 `.pi/settings.json`），修改后执行 `/reload` 生效：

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

> `tmux` 默认 `bell-action any`（当前与后台窗口都会向外层终端转发 `\x07`，但仅后台窗口状态栏反色高亮并带 `!`）。若只想要后台窗口高亮且不发声，可在 `~/.tmux.conf` 添加 `set -g bell-action none`（仅转发后台窗口则用 `other`）。

### TUI 远程委派桥（可选）

允许外部强模型（Antigravity / Codex）将明确方案的实现、修复或长实验委派给本地运行中的 Pi TUI，由 Pi 执行验证并按项目规范自主创建本地提交（不自动 `git push`），外部强模型随后独立验收。

- **开关与命令**：默认关闭；在目标 Pi TUI 中执行 `/bridge on [name]` 开启、`/bridge status` 查看状态、`/bridge off` 关闭。如需每次启动 TUI 自动开启，可在全局 `settings.json` 中配置 `piKit.bridge.autoStart: true`（仅 TUI 生效，忽略工作区 `.pi/settings.json`）。
- **CLI 最小用法**（`list --cwd` 仅查询，不改变后续命令默认目标；`run` 创建新任务并等待；`wait` 仅接管已有任务；多窗口请根据输出显式绑定 `bridgeId`）：
  ```bash
  # 场景一：发现目标窗口、启动新任务并等待完成
  ./bridge/cli.ts list --cwd /path/to/repo
  bridge_id='b-a1b2c3d4' # 根据上一步输出核对目标窗口后替换
  printf '实现并验证 X，通过后本地提交\n' |
    ./bridge/cli.ts run --stdin --target "$bridge_id"

  # 场景二：接管已经启动的任务
  bridge_id='b-a1b2c3d4'
  task_id='t-example'
  ./bridge/cli.ts wait "$task_id" --target "$bridge_id"
  ```
- **MCP 与跨端 Skill 接入**：详见 [阶段 6 详细实现文档](docs/phases/phase-6.md) 与 [skills/delegate-to-pi/SKILL.md](skills/delegate-to-pi/SKILL.md)。

---

## 测试与本地评测

> 注意：请勿在仓库根目录直接运行裸 `node --test`（会扫描 `evals/fixtures/` 中刻意失败的评测夹具）。`npm test` 会将 `node_modules/.bin` 置于 `PATH` 最前（优先使用仓库 Pi `1.8.0`），直接运行 `node --test` 则使用本机系统 `pi`。

```bash
# 静态类型检查（TypeScript 5.9+ 严格模式 + erasableSyntaxOnly + verbatimModuleSyntax）
npm run typecheck

# 仓库自动化单测 + 真实 Pi 单入口 E2E 回归
npm test

# 评测框架 CLI 与轨迹分析器确定性自测（无需模型调用）
npm run eval

# 查看全部真实模型评测用例（详见 evals/README.md）
node evals/run.ts --list
```

---

## 目录结构

```text
.
├── extensions/
│   ├── index.ts          # 唯一扩展入口：组装共享状态、注入静态纪律并固定顺序注册模块
│   ├── modules/          # 各功能模块（plan-mode / async-bash / subagent / goal-mode / web-search / compact-tools / remote-bridge）
│   └── lib/              # 无 UI 依赖的纯逻辑核心（只读守卫、进程组状态机、搜索/抓页客户端、Unix Socket 服务端等）
├── bridge/               # 本地 Bridge 客户端、极薄 CLI（pi-bridge）与零依赖并发 Stdio MCP Server（pi-bridge-mcp）
├── skills/               # 面向外部编排器（AGY / Codex）的跨端协作 Skill（delegate-to-pi，不注册到 pi.skills）
├── agents/               # 内置只读子智能体角色定义（reviewer.md / explorer.md）
├── prompts/              # 随扩展内置注入的静态工程执行纪律（APPEND_SYSTEM.md）
├── tests/                # 纯逻辑单测与真实 Pi 子进程 E2E 验收测试
├── evals/                # 面向真实模型的轻量回归与长驻 RPC 专项评测套件
└── docs/                 # 设计方案、阶段 1–6 实现文档、优化记录与历次实测报告
```

---

## 文档导航

完整文档入口见 [docs/README.md](docs/README.md)：
- [整体技术方案与分阶段规划](docs/design.md)
- [分阶段详细实现文档索引（Phase 1–6）](docs/phases/README.md)
- [增量优化方案与验收记录索引](docs/optimizations/README.md)
- [历次评测结果报告索引](docs/evaluations/README.md)
- [本地轻量评测套件说明](evals/README.md)
