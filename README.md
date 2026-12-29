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

### 安装与更新

日常使用推荐通过 Git 安装。Pi 会在开发工作区之外维护一份副本，扩展、Bridge CLI、MCP Server 和跨端 Skill 随同一个包更新。将 `<owner>` 替换为 GitHub 仓库的所有者。

```bash
pi_source='git:github.com/<owner>/pi-extension'
pi install "$pi_source"  # 首次安装
pi list
# 后续按需执行
# pi update "$pi_source"
# pi remove "$pi_source"
```

在 `pi list` 中查看安装目录。首次使用[远程委派桥](#tui-远程委派桥可选)时，按需将外部工具指向该目录。更新会重置安装副本，请在开发仓库里修改源码。

等任务结束再更新，随后在 Pi 中执行 `/reload`，并重连已启用的 MCP Server。安装路径不变时无需重建软链接。Pi 1.12.0 中，单独执行 `pi update` 只更新 Pi 本身，更新扩展请带上包来源。

开发调试时，在克隆的仓库中运行 `npm install`，再用 `pi -e ./extensions/index.ts` 单次加载，或用 `pi install /path/to/pi-extension` 直接引用开发目录。避免同时加载同一扩展的两个副本。

### 子智能体超时（可选）

内置 `reviewer` 每次评审最多运行 30 分钟。`explorer` 及未声明 `timeout` 的角色默认 10 分钟。计时覆盖整个子进程，包括模型思考和工具调用。

要单独调整评审时限，将安装目录中的 [agents/reviewer.md](agents/reviewer.md) 完整复制到 `~/.pi/agent/agents/reviewer.md`（设置了 `PI_CODING_AGENT_DIR` 时用该目录下的 `agents/reviewer.md`）。已有自定义文件时直接编辑。将文件头部两行 `---` 之间的 `timeout` 改为正整数秒，例如 `timeout: 3600` 表示 1 小时。

每次调用都会重新读取角色文件。用户文件会完整替换同名内置角色，不会自动合并后续的内置提示词更新。移除自定义文件即可恢复内置定义。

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

Antigravity 和 Codex 可将明确方案的实现、修复或长实验委派给本地运行中的 Pi TUI，由 Pi 实施和验证，委派方随后独立验收。是否提交按用户要求、项目规范和所选工作流确定。已验证的使用场景和待补验的真实模型交互见[阶段 6d 验收记录](docs/phases/phase-6.md#阶段-6d-跨端-skill-与真机验收)。

Bridge 默认关闭。在目标 Pi TUI 中执行 `/bridge on [name]` 开启、`/bridge status` 查看状态、`/bridge off` 关闭。也可在全局 `settings.json` 中设置 `piKit.bridge.autoStart` 为 `true`，让 TUI 启动时自动开启。工作区的 `.pi/settings.json` 不影响此开关。

开启后，输入框上方右侧显示 `• bridge` 或 `• bridge:名称`。有后台任务时，标识与第一条任务同排。没有后台任务时，标识与时间条同排，时间条为空时仅显示标识。

**只用 CLI 即可完成委派，无需启动 MCP Server。** 首次使用可将 CLI 链接到 `PATH` 中的目录。将 `pi_kit` 设为 `pi list` 显示的安装目录，确认其中已有 `bridge/cli.ts`。以下示例假设 `~/.local/bin` 已在 `PATH` 中。

```bash
pi_kit='/path/to/pi-extension'
mkdir -p "$HOME/.local/bin"
ln -s "$pi_kit/bridge/cli.ts" "$HOME/.local/bin/pi-bridge"
```

在目标项目目录中执行以下命令。也可以用 `node "$pi_kit/bridge/cli.ts"` 代替 `pi-bridge`。

```bash
pi-bridge list --cwd "$PWD"
bridge_id='b-a1b2c3d4'  # 替换为目标窗口的 bridgeId
printf '实现并验证 X，通过后本地提交\n' | pi-bridge start --stdin --target "$bridge_id"
task_id='t-example'     # 替换为 start 返回的 taskId
pi-bridge wait "$task_id" --target "$bridge_id"
```

`wait` 默认阻塞到任务结束。等待中断后用原来的两个 ID 再次执行 `wait`，不要重复 `start`。也可用 `run` 一次启动并等待新任务，或用 `pi-bridge cancel "$task_id" --target "$bridge_id"` 取消指定任务。

**MCP 和 Skill 按需接入。** [delegate-to-pi](skills/delegate-to-pi/SKILL.md) 默认用 CLI 选窗、派发、等待和取消。CLI 不可用时可走 MCP。等待中断时，MCP 用原任务 ID 接管。派发结果不确定时禁止自动重发。详见[阶段 6 接入配置](docs/phases/phase-6.md#7-接入配置示例)。

在 Codex 输入 `$delegate-to-pi` 或在 Antigravity 输入 `/delegate-to-pi` 显式启动委派。默认直接派发，不依赖额外的实施 Skill。多阶段方案按依赖和风险分批，保留指定验收点，逐批独立验收。可指定目标 Pi 已安装的工作流。

将整个 Skill 目录软链接到安装目录可跟随扩展更新。若要定制工作流，可将 `skills/delegate-to-pi/` 完整复制到[用户 Skill 目录](docs/phases/phase-6.md#73-安装跨端-skill可选)，在副本中修改 `SKILL.md`。更新扩展后，需手动合并新版 Skill 的改动。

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
