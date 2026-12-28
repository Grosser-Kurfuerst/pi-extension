# 阶段 2 详细实现文档：声明式只读 `subagent`、受限 `git_read` 与 Review 工作流打通

> **上游方案**：[docs/design.md](../design.md)（阶段 2，基准：`pi 1.8.0`、Node `v24.22.2`、Git `2.47.3`）

## 1. 阶段目标与边界

### 1.1 本阶段交付
1. 实现无 Shell 的受限只读 Git 工具 `extensions/lib/git-read.ts`（`git_read`，基于 `child_process.execFile("git", ...)`，附加 `--no-pager --no-optional-locks --no-lazy-fetch --literal-pathspecs -c core.fsmonitor=false`）；
2. 实现子智能体专用只读扩展入口 `extensions/subagent-readonly-entry.ts`（不加入 `extensions/package.json`，仅由 `subagent` 子进程通过 `-e` 显式加载），注册 `git_read` 并以 `subagent-readonly` profile 在 `tool_call` 硬拦截白名单外一切工具；
3. 实现声明式只读 `subagent` 工具模块 `extensions/modules/subagent.ts`（发现 `$AGENT_DIR/agents/*.md`、frontmatter 解析与只读工具清洗、模型与思考挡位继承/覆盖、通过 `stdin` 传递原文任务、子进程 JSONL LF 协议严格终态契约校验、Abort/超时进程组终止与临时文件清理），并接入 `extensions/index.ts`；
4. 迁入并适配 `agents/reviewer.md`（从 `~/.omp/agent/agents/reviewer.md` 迁移，移除 `bash` 依赖并切到 `git_read` + `grep`），新增轻量 `agents/explorer.md`，同步扩展 `scripts/link.sh` 软链 `agents/*.md`；
5. 交付纯 Node 单元测试与基于本地 mock 端点的真实 `pi` 端到端测试（覆盖正常评审路径、拒绝越权路径、`/plan` 下委派、模型与思考继承/覆盖及异常生命周期），最终在真实会话中跑通 `/skill:implementation-review-loop`。

### 1.2 本阶段明确不做与信任前提
- 不实现多代理并发编排 DSL、工作流图或嵌套子智能体（子进程硬禁止 `subagent`，杜绝递归）；
- 不支持写权限子智能体（无论 `agents/*.md` frontmatter 写了什么工具，本阶段一律强制裁剪到 `SUBAGENT_READONLY_TOOLS` 且子进程加载 `subagent-readonly-entry.ts`）；
- **安全边界与信任前提**：本方案提供的是**应用层工具白名单 + 无 Shell `execFile` 约束**，并非操作系统级内核沙箱；`git_read` 已通过 `--no-optional-locks`、`--no-lazy-fetch`、`--no-ext-diff`、`--no-textconv`、`-c core.fsmonitor=false` 阻断常见隐式写入/外部 diff/远程对象拉取，但工作树比较在极端不可信仓库下仍可能触发仓库自带的内容过滤器（clean/smudge filter），因此前提是面向用户本人工作仓库而非恶意不可信仓库；
- **纯 Node 单测兼容约束（延续阶段 1）**：所有扩展文件对 `@earendil-works/pi-coding-agent` 仅用 `import type`，工具参数 Schema 采用 Pi 原生支持的纯 JSON Schema 对象（已核实 `@earendil-works/pi-ai/dist/utils/validation.js:40-53`：`validateToolArguments` 原生支持 plain object JSON Schema 并做类型 coercion 与枚举校验），**零运行时导入 `typebox` 或 Pi 包**，保证所有模块均可直接在仓库根目录跑 `node --test tests/<file>.test.ts`。

---

## 2. 文件改动清单

| 文件 | 操作 | 预估行数 | 职责 |
| :--- | :---: | :---: | :--- |
| `extensions/lib/git-read.ts` | 新增 | ~150 | 无 Shell 只读 git 执行器 `runGitRead()`、按 action 区分的参数校验、50 KiB 头截断与 4 MiB 硬上限处理、`GIT_READ_TOOL_SCHEMA` |
| `extensions/lib/agent-loader.ts` | 新增 | ~120 | 纯 Node YAML frontmatter 解析、`~` 路径展开与 `$AGENT_DIR/agents/*.md` 发现（支持符号链接）、严格工具白名单清洗与模型/思考解析 |
| `extensions/lib/jsonl-parser.ts` | 新增 | ~80 | 严格按 LF (`\n`) 切分的 Pi JSONL 流解析器（基于 `StringDecoder`，禁用 `readline`），按最新 assistant 消息覆盖提取终稿文本、`stopReason`、`settled`/`aborted`、`parseErrors` 与累计 `usage` |
| `extensions/subagent-readonly-entry.ts` | 新增 | ~60 | 子进程专用只读入口：注册 `git_read`（含 `description` 与 `promptSnippet`）+ `tool_call` 调用 `checkReadonlyToolCall(..., "subagent-readonly")` |
| `extensions/modules/subagent.ts` | 新增 | ~190 | 注册主会话 `subagent` 工具（含 `label`/`description`）：构建子进程 CLI 参数、`stdin` 原文传任务、临时 prompt 目录 `try/finally` 清理、严格成功契约校验、Abort 与超时升级杀进程组 |
| `extensions/index.ts` | 修改 | +5 | 按总设计第 3.3 节顺序接入 `registerSubagent(pi, state)` |
| `agents/reviewer.md` | 新增 | ~360 | 迁自 `~/.omp/agent/agents/reviewer.md`：保留第 40–364 行完整评审准则与输出契约，仅改 frontmatter 工具与工具使用说明段落 |
| `agents/explorer.md` | 新增 | ~30 | 轻量只读代码库探索角色定义（使用 `read, grep, find, ls, git_read`） |
| `scripts/link.sh` | 修改 | +20 | 增加软链 `$AGENT_DIR/agents/reviewer.md` 与 `explorer.md`（及 `--unlink` 清理） |
| `tests/git-read.test.ts` | 新增 | ~160 | 临时 git 仓库单测：工作区/暂存区独立标记 diff、`index` 无写回验证、字面特殊文件名、`staged + range` 拒绝、单边/逆序 blame 拒绝、二进制 blob 拒绝、50 KiB 展示截断与 4 MiB 硬上限报错 |
| `tests/subagent.test.ts` | 新增 | ~180 | 纯单测：符号链接角色发现、`PI_CODING_AGENT_DIR=~/...` 展开、显式 `tools` 清洗为空报错、模型/思考继承与覆盖、多字节 UTF-8 跨 chunk 与尾部残缺 JSONL、直接测试 `subagent-readonly-entry.ts` 的 `tool_call` 拦截、可注入 `piBinary` 覆盖启动失败/超时升级/Abort 与同组后代回收 |
| `tests/phase2-subagent-e2e.test.ts` | 新增 | ~210 | 真实 `pi --mode rpc` + 本地 mock 端点 E2E：`@` 开头与大 diff `stdin` 原文投递、mock 依据真实 `git_read`/`grep` 工具结果输出带行号 `NEEDS_FIX`、`APPEND_SYSTEM.md` 隔离与 `AGENTS.md` 保留、`/plan on` 后委派只读子智能体、未授权工具按 callId 报错且零文件变更、模型与思考（`low`/`high`）继承与覆盖 |

---

## 3. 详细模块与接口设计

### 3.1 `extensions/lib/git-read.ts`

```ts
export type GitReadAction = "status" | "diff" | "show" | "log" | "blame";

export interface GitReadInput {
  action: GitReadAction;
  ref?: string;
  path?: string;
  staged?: boolean;
  limit?: number;
  startLine?: number;
  endLine?: number;
}

export interface GitReadResult {
  output: string;
  truncated: boolean;
  totalLines: number;
  shownLines: number;
}

export const GIT_READ_TOOL_SCHEMA = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["status", "diff", "show", "log", "blame"],
      description: "Read-only git operation to perform in the current working directory",
    },
    ref: {
      type: "string",
      description:
        "Commit, branch, tag, or range. Must not start with '-'. For diff(staged=true) and blame, only a single revision (no '..') is accepted; for show, rejects ':path' syntax (binary output is rejected; text object IDs return text content).",
    },
    path: {
      type: "string",
      description: "Optional literal file or directory path passed after '--'. Required for blame.",
    },
    staged: {
      type: "boolean",
      description: "For action='diff', inspect staged changes (--cached).",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 200,
      description: "For action='log', maximum number of commits (default 20, max 200).",
    },
    startLine: {
      type: "integer",
      minimum: 1,
      description: "For action='blame', 1-based start line (must be provided together with endLine).",
    },
    endLine: {
      type: "integer",
      minimum: 1,
      description: "For action='blame', 1-based end line (must be provided together with startLine, >= startLine).",
    },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

export function buildGitReadArgs(input: GitReadInput): string[];
export function runGitRead(
  input: GitReadInput,
  cwd: string,
  options?: { signal?: AbortSignal; timeoutMs?: number; maxLines?: number; maxBytes?: number; maxBufferBytes?: number },
): Promise<GitReadResult>;
```

> **设计收敛（移除 `git_read.cwd`）**：目标目录选择已由父工具 `subagent({ cwd })` 承担（启动子进程时设置其 `cwd`）；`git_read` 直接沿用子进程 `ctx.cwd`，彻底消除“子目录承诺 vs 绝对/越界/符号链接逃逸”的重复边界校验。

**参数校验与安全构造规则（全部在 `buildGitReadArgs` 纯函数完成）**：
1. **绝不经 Shell**：统一调用 `execFile("git", args, { cwd, encoding: "buffer", maxBuffer: options?.maxBufferBytes ?? 4 * 1024 * 1024, timeout: options?.timeoutMs ?? 15_000, signal, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat" } })`。
2. **只读公共前缀（已在本机 Git `2.47.3` 验证）**：
   - 固定前置 `["--no-pager", "--no-optional-locks", "--no-lazy-fetch", "--literal-pathspecs", "-c", "core.fsmonitor=false"]`：
     - `--no-optional-locks`：阻止 `git status` 后台刷新并写回 `.git/index`；
     - `--no-lazy-fetch`：阻止 partial clone 在读取缺省对象时隐式联网拉取；
     - `--literal-pathspecs`：确保 `path` 按字面文件名/目录处理，不解释 glob 或 magic pathspec；
     - `-c core.fsmonitor=false`：禁止触发 fsmonitor 外部守护进程。
   - `diff` 与 `show` 追加 `--no-ext-diff`、`--no-textconv`；`blame` 追加 `--no-textconv`。
3. **`ref` 与 `path` 严格校验**：
   - `ref`：若提供，trim 后必须非空、**不以 `-` 开头**、不含空白字符与 `\0`；
   - `path`：若提供，**保留原始字符串不做 `trim()`**（支持真实含首尾空格的字面文件名），仅校验非空且不含 `\0`；**总是放在 `--` 之后**；
   - **末尾 `--` 消歧**：只要某个 action 传入了 `ref`（即便未传 `path`），也在参数末尾固定补上 `"--"`，避免 Git 将与文件同名的修订名误判为路径产生歧义。
4. **按 `action` 精确定义允许形态与拒绝规则**：
   - **`status`**：禁止传 `ref` / `staged` / `limit` / `startLine` / `endLine`；构造 `["status", "--short", "--branch", ...(path ? ["--", path] : [])]`；
   - **`diff`**：
     - 若 `staged === true` 且传入了 `ref`：**仅接受单个基准修订**（拒绝含 `..` 的范围表达式，因实测 `git diff --cached HEAD~1..HEAD` 会以退出码 129 失败）；
     - 构造 `["diff", "--no-ext-diff", "--no-textconv", ...(staged ? ["--cached"] : []), ...(ref ? [ref] : []), ...(ref || path ? ["--"] : []), ...(path ? [path] : [])]`；
   - **`show`**：
     - 默认 `ref = "HEAD"`；拒绝包含 `:` 的路径对象语法（如 `HEAD:bin/file`）；二进制对象输出仍会被 NUL 检测拦截，文本对象 ID 按 `git show` 原生语义返回文本内容；
     - 构造 `["show", "--no-ext-diff", "--no-textconv", "--stat", "--patch", targetRef, "--", ...(path ? [path] : [])]`；
   - **`log`**：
     - `limit` 默认 `20`，必须为 `1..200` 整数；拒绝 `staged` / `startLine` / `endLine`；
     - 构造 `["log", "-n", String(limit), "--oneline", "--decorate", ...(ref ? [ref] : []), ...(ref || path ? ["--"] : []), ...(path ? [path] : [])]`；
   - **`blame`**：
     - **必填 `path`**；若传 `ref`，仅接受单个修订（拒绝含 `..` 的范围）；
     - `startLine` 与 `endLine` **必须同时省略或同时提供**（且均为正整数、`startLine <= endLine`；单边或逆序在启动 Git 前直接报错）；
     - 构造 `["blame", "--no-textconv", "-n", ...(hasRange ? ["-L", `${startLine},${endLine}`] : []), ...(ref ? [ref] : []), "--", path]`。
5. **二进制防护、50 KiB 展示头截断与 4 MiB 硬上限**：
   - **二进制检测**：以 `encoding: "buffer"` 接收 stdout，若检测到 NUL 字节 (`0x00`)，直接拒绝并返回明确错误（提示该输出包含二进制内容，请限定文本路径）；
   - **展示头截断上限**：默认 `maxLines = 2000`、`maxBytes = 50 * 1024`（UTF-8 按行截断，不劈裂多字节字符）；超限时保留头部并在末尾附加 `[Truncated: showing first <shownLines> of <totalLines> lines. Narrow with path, ref, limit, or startLine/endLine.]`；
   - **执行硬上限（4 MiB）**：保留 `execFile` 简洁实现，`maxBuffer` 默认 4 MiB；超过 4 MiB 捕获 `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` 并返回可行动错误（`"git_read output exceeded 4 MiB hard limit; narrow the query with path, ref, limit, or line range."`），不宣称对任意 GB 级输出计算精确总行数。
6. **错误处理**：`git` 非零退出时返回含退出码与裁剪后 `stderr`（最多 2KB）的明确错误。

### 3.2 `extensions/lib/agent-loader.ts`

```ts
export const SUBAGENT_READONLY_TOOLS = ["read", "grep", "find", "ls", "git_read"] as const;
export const VALID_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export interface AgentDefinition {
  name: string;
  description: string;
  tools: string[];          // 经 SUBAGENT_READONLY_TOOLS 白名单清洗后的只读工具列表
  model?: string;           // 原始 frontmatter 值（undefined 或 "@default" 表示继承）
  thinking?: string;        // 原始 frontmatter 值（undefined 或 "@default" 表示继承）
  timeoutMs?: number;       // 将角色文件中的 timeout 从正整数秒换算为毫秒
  systemPrompt: string;     // 去除 frontmatter 后的正文
  filePath: string;
}

export interface ResolvedModelArgs {
  cliArgs: string[];        // ["--provider", p, "--model", id] 或 ["--model", override] + 可选 ["--thinking", level]
  displayModel: string;     // 用于 details 展示
  requestedThinking?: string; // 请求传给子进程的 thinking 挡位（Pi 可能按目标模型能力夹紧）
}

export function resolveAgentDir(env?: NodeJS.ProcessEnv): string;
export function parseAgentMarkdown(content: string, filePath: string): AgentDefinition;
export function loadAgentDefinitions(agentDir?: string): Map<string, AgentDefinition>;
export function resolveSubagentModelAndThinking(
  def: AgentDefinition,
  parentModel: { provider: string; id: string } | undefined,
  parentThinking: string | undefined,
): ResolvedModelArgs;
```

**关键规则**：
1. **目录定位与 `~` 展开（对齐 `pi 1.8.0` `dist/config.js:517`）**：
   - `resolveAgentDir(env)` 读取 `env.PI_CODING_AGENT_DIR`；若为 `~` 或以 `~/` 开头，先展开为 `os.homedir()` 再 `path.resolve()`；未设置时使用 `path.join(os.homedir(), ".pi", "agent")`；
   - 扫描 `<agentDir>/agents/` 下所有以 `.md` 结尾且经 `statSync`（跟随符号链接）确认为普通文件（`isFile()`）的条目，确保 `scripts/link.sh` 创建的 `.md` 软链被正确加载。
2. **极简 YAML Frontmatter 解析（零第三方依赖）**：
   - 解析开头的 `---\n...\n---\n`；支持 `key: value`、去首尾单/双引号、逗号分隔列表与简单多行 `- item` 列表；缺少 `name` 回退文件名（去 `.md`）；正文为空时抛出角色配置错误。
3. **只读工具强制清洗（区分“省略”与“显式清空”）**：
   - 若 frontmatter **未声明 `tools` 字段**：默认赋予全部 5 项 `["read", "grep", "find", "ls", "git_read"]`；
   - 若 frontmatter **显式声明了 `tools` 字段**：将旧名 `glob` 映射为 `find`，仅保留 `SUBAGENT_READONLY_TOOLS` 成员并去重保序（过滤掉 `bash`/`edit`/`write`/`subagent`/`web_search` 及未知工具）；**若显式声明后清洗结果为空数组，必须抛出明确角色配置错误**（绝不静默回退为全量 5 项只读工具，防止配置错误被掩盖）。
4. **模型与思考挡位继承/覆盖规则（双字段独立，不承诺 `:thinking` 内联后缀）**：
   - **独立字段契约**：沿用总设计 `model` 与 `thinking` 两个独立 frontmatter 字段（例如 `model: "provider/ns/id"` + `thinking: "high"`），避免显式 `model: p/ns/id:high` 与继承的 `--thinking low` 发生 CLI 优先级冲突（已核实 `dist/main.js:451` 显式 `--thinking` 会压过 `--model` 内联后缀）；
   - **模型**：`def.model` 缺失、空串或 `"@default"` 时继承主会话 `parentModel`，输出 `["--provider", parentModel.provider, "--model", parentModel.id]`（兼容含 `/` 如 `qoder-team/dfmodel` 或含 `:` 的自定义模型 ID）；显式指定其他值时输出 `["--model", def.model]`；
   - **思考挡位**：`def.thinking` 缺失、空串或 `"@default"` 时继承 `parentThinking`（来自 `ctx.thinkingLevel ?? pi.getThinkingLevel()`）；显式指定时校验必须命中 `VALID_THINKING_LEVELS`，非法值直接抛出配置错误；
   - **已知边界说明**：子进程 `details.requestedThinking` 表示请求挡位（Pi 会按目标模型能力自动夹紧，见 `dist/core/sdk.js:138`）；且仅在父进程内存里临时注册的 provider 或仅父进程 CLI 传入的 `--api-key` 不会自动继承到子进程（常规配置均来自 `models.json`/`auth.json`/环境变量）。

### 3.3 `extensions/lib/jsonl-parser.ts`

依据 `pi 1.8.0` `docs/json.md:15-17`（严禁使用 Node `readline`，避免 `\u2028`/`\u2029` 错拆 JSON 行）：
```ts
export interface SubagentUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
}

export interface ParsedSubagentStream {
  finalText: string;            // 仅来自最后一条 assistant message_end（绝不沿用早期工具调用前文本）
  stopReason?: string;          // 来自最后一条 assistant message_end
  errorMessage?: string;
  turns: number;
  toolCallCount: number;
  toolErrorCount: number;
  usage: SubagentUsage;
  settled: boolean;
  aborted: boolean;
  parseErrors: number;
}

export class JsonlLineSplitter {
  push(chunk: Buffer | string, onLine: (line: string) => void): void;
  flush(onLine: (line: string) => void): void;
}
export function createSubagentStreamCollector(): {
  consumeLine(line: string): void;
  getResult(): ParsedSubagentStream;
};
export function validateReviewerVerdict(text: string): boolean;
```
- `JsonlLineSplitter` 使用 `new StringDecoder("utf8")` 累积缓冲（天然处理多字节中文字符跨 `Buffer` 边界），**仅按 `\n` 切分**，剥离可选尾随 `\r`；`flush()` 将剩余非空尾行交付 `onLine`（捕获末尾残缺 JSON 记入 `parseErrors`）；
- `consumeLine` 处理规则：
  - `JSON.parse` 失败 → `parseErrors += 1`；
  - `type === "message_end"` 且 `message?.role === "assistant"`：
    - `turns += 1`，累加 `usage`；
    - **每条新的 `assistant` `message_end` 无条件覆写 `finalText`、`stopReason`、`errorMessage`**（提取该条消息 `content` 中 `type === "text"` 拼接结果；若该条无文本则覆写为 `""`，防止最终消息被截断/出错/空文本时误把早期“我先查看 diff…”当作有效终稿）；
  - `type === "tool_execution_start"`：`toolCallCount += 1`；
  - `type === "tool_execution_end"` 且 `isError === true`：`toolErrorCount += 1`；
  - `type === "agent_settled"`：`settled = true`、`aborted = Boolean(event.aborted)`。
- `validateReviewerVerdict(text)`：取首个非空行，严格校验等于 `"NEEDS_FIX"` 或 `"NO_BLOCKING_ISSUES"`（对齐 `agents/reviewer.md:321-330`）。

### 3.4 `extensions/subagent-readonly-entry.ts`

> **关键约束**：此文件**绝不**列在 `extensions/package.json` 的 `pi.extensions` 中，只在子进程通过 `--no-extensions --extension <absPath>` 加载。

1. 调用 `pi.registerTool(...)` 注册 `git_read`（满足 `types.d.ts:478` 全部必填字段）：
   - `name: "git_read"`、`label: "git_read"`；
   - `description: "Run read-only git inspection commands (status, diff, show, log, blame) directly without shell access."`；
   - `promptSnippet: "Inspect git status, diff, show, log, and blame without shell access"`；
   - `parameters: GIT_READ_TOOL_SCHEMA as any`；
   - `annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }`；
   - `execute(_toolCallId, params, signal, _onUpdate, ctx)` 调用 `runGitRead(params, ctx.cwd, { signal })` 返回 `{ content: [{ type: "text", text: res.output }], details: res }`；
2. 监听 `pi.on("tool_call", (event) => ...)`:
   - 调用 `checkReadonlyToolCall(event.toolName, event.input as Record<string, unknown>, "subagent-readonly")`；
   - 若 `!decision.allowed`，返回 `{ block: true, reason: `[subagent-readonly] ${decision.reason}` }`。
3. **两层防线的实际触发顺序（已核实 `pi-agent-core/dist/agent-loop.js:488`）**：
   - 第一层（主防线）：CLI `--tools <cleaned>` 使未授权工具（`edit`/`write`/`bash`/`web_search`/`subagent` 等）根本不进入子进程活跃工具集，模型强行调用时在 Pi 内核即以 `Tool "..." not found` 返回 `isError: true`（不进入 `tool_call`）；
   - 第二层（纵深防线）：若某工具已注册且参数通过校验但不在 `subagent-readonly` 白名单内，`subagent-readonly-entry.ts` 的 `tool_call` 钩子将其硬拦截并返回 `[subagent-readonly]` 拒绝原因。

### 3.5 `extensions/modules/subagent.ts`

```ts
export interface SubagentOptions {
  piBinary?: string;           // 默认 process.env.PI_BIN || "pi"
  defaultTimeoutMs?: number;   // 角色未配置 timeout 时使用，默认 600s
  killGraceMs?: number;        // SIGTERM → SIGKILL 宽限期，默认 2000ms（单测可调短）
  agentDir?: string;           // 默认每次调用按 resolveAgentDir() 读取
  readonlyEntryPath?: string;  // 默认 path.resolve(dirname(fileURLToPath(import.meta.url)), "../subagent-readonly-entry.ts")
}

export function buildSubagentCliArgs(params: {
  agent: AgentDefinition;
  modelArgs: ResolvedModelArgs;
  readonlyEntryPath: string;
  systemPromptPath: string;
}): string[];

export function registerSubagent(
  pi: ExtensionAPI,
  state: RuntimeState,
  options?: SubagentOptions,
): void;
```

**工具定义（满足 `types.d.ts:478` 全部必填字段）**：
- `name: "subagent"`、`label: "subagent"`；
- `description: "Run an isolated read-only subagent (such as reviewer or explorer) with restricted tools (read, grep, find, ls, git_read) and return its final report."`；
- `promptSnippet: "Delegate a read-only code review or exploration task to a specialized subagent (e.g. reviewer, explorer)"`；
- `promptGuidelines: ["Use subagent with agent='reviewer' for independent read-only code review and agent='explorer' for read-only codebase research. Subagents cannot edit files or run shell commands."]`；
- `parameters`（纯 JSON Schema）：`{ agent: string (必填), task: string (必填非空), cwd?: string (可选，默认 ctx.cwd，支持相对或绝对目录，须存在且为目录) }`；
- `annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }`。

**子进程启动参数与 `stdin` 任务投递（均已对照本机 `pi 1.8.0` 核实）**：
```text
pi
  --mode json
  --no-session
  --no-mcp
  --no-approve
  --offline
  --no-extensions
  --extension <abs>/extensions/subagent-readonly-entry.ts
  --no-skills
  --no-prompt-templates
  --no-themes
  --tools <agent.tools.join(",")>
  --system-prompt <tmpPromptFile>
  --append-system-prompt ""
  [--provider <p> --model <id> | --model <override>]
  [--thinking <level>]
```
- **任务原文通过 `stdin` 传递（不走 `-- <task>`）**：
  - 依据：`dist/cli/args.js:61` 已核实即使放在 `--` 之后，以 `@` 开头的位置参数仍会被解析为 `fileArgs` 附件；且 `implementation-review-loop` 需要传入大段 diff 与验证结果，放单个 argv 易触发 `E2BIG`；
  - 依据：`dist/main.js:57, 69, 816` 已核实 `--mode json` 原生读取 piped `stdin` 至 EOF 并调用 `data.trim()` 作为第一条用户消息（完整保留 `@` 开头、大 diff 与正文内部缩进/换行；不承诺保留任务整体的首尾空白）；
  - 执行前校验 `params.task.trim().length > 0`（拒绝纯空白任务）；子进程以 `stdio: ["pipe", "pipe", "pipe"]` 启动，挂载 `child.stdin.on("error", () => {})` 防止子进程早退触发 `EPIPE` 未捕获异常，并调用 `child.stdin.end(params.task)`。
- **`--append-system-prompt ""`**：argv 中显式传入真实空字符串 `""`，依据 `dist/cli/args.js:112` 与 `dist/core/resource-loader.js:497, 114`，跳过全局 `~/.pi/agent/APPEND_SYSTEM.md` 自动发现并过滤空项，同时保留项目 `AGENTS.md`/`CLAUDE.md`（不传 `--no-context-files`）。
- **`--offline`**：依据 `dist/utils/tools-manager.js:12-17, 297`，设置离线标记阻止 Pi 内置 `grep`/`find` 在缺少本地 `rg`/`fd` 时隐式从网络下载二进制，也不触发启动期目录刷新（正常 LLM provider API 调用不受影响）。

**严格生命周期、资源清理与成功判定契约**：
1. **前置检查**：校验 `signal?.aborted`（已中止立刻抛 `Error("Subagent aborted")`）；校验 `task.trim()` 非空；动态调用 `loadAgentDefinitions(...)` 查找 `params.agent`（缺失或角色配置非法时直接返回明确错误）；校验 `targetCwd` 存在且为目录；校验 `readonlyEntryPath` 存在；解析 `modelArgs`。
2. **`try/finally` 覆盖临时目录全生命周期**：
   - 一旦 `mkdtemp` 创建 `tmpDir` 即进入 `try/finally`（覆盖写 `prompt.md` 失败、写完后再次检查 `signal?.aborted`、`spawn` 触发 `error` 事件、中途超时/Abort）；
   - `finally` 无条件移除 `signal` 监听、清除超时与 `SIGKILL` 定时器、并 `await rm(tmpDir, { recursive: true, force: true })`。
3. **进程组清理与 `close` 等待**：
   - 角色文件中的 `timeout` 接受 1–2147483 的整数秒，内置 `reviewer` 设为 1800 秒。未声明时使用 `defaultTimeoutMs`，缺省为 600 秒。
   - POSIX 下使用 `detached: true` 启动子进程。Abort 或超时时先执行 `process.kill(-pid, "SIGTERM")`（回退 `pid`），经 `killGraceMs`（默认 2000ms）若仍未关闭则升级为 `process.kill(-pid, "SIGKILL")`（回退 `pid`）。
   - 始终消费完 `stdout`/`stderr` 并等待子进程 `close`（或 `error`）事件后再退出 `execute`，防止孤儿进程或残留 fd。
4. **严格成功契约（修复 `print-mode.js:117` 在 JSON 模式下不把 `length`/`error`/`aborted` 转非零退出的隐患）**：
   - 若 `abortedBySignal` → 抛 `Error("Subagent aborted")`；
   - 若 `timedOut` → 抛 `Error("Subagent timed out after <N>s")`；
   - 若发生 `spawn` 错误 → 返回明确错误（`isError: true`）；
   - 其余情形**必须同时满足全部条件**才判成功，任一不满足均返回 `isError: true` 并说明具体原因与裁剪后的 `stderr`/已有片段：
     1. 子进程正常关闭且 `exitCode === 0`（无 `exitSignal`）；
     2. `parsed.parseErrors === 0`（JSONL 无残缺或损坏行）；
     3. `parsed.settled === true && parsed.aborted === false`；
     4. 最后一条 assistant 消息的 `stopReason === "stop"`（显式拒绝 `length` 截断、`error`、`aborted`）且 `parsed.finalText.trim().length > 0`；
     5. 若 `def.name === "reviewer"`，还须满足 `validateReviewerVerdict(parsed.finalText)`（首非空行严格为 `NEEDS_FIX` 或 `NO_BLOCKING_ISSUES`；`explorer` 与其他只读角色不做此限制）。

### 3.6 `extensions/index.ts` 与 `/plan` 联动
- `extensions/index.ts` 注册顺序：`registerPlanMode(pi, state)` → `registerSubagent(pi, state)`（阶段 3 在 `plan-mode` 与 `subagent` 之间插入 `registerAsyncBash`）；
- `/plan on` 时 `readonly-guard.ts` 放行 `subagent`（`input.agent` 非空），而 `subagent` 强制对所有子进程施加 `SUBAGENT_READONLY_TOOLS` + `subagent-readonly-entry.ts`，两端契约一致。

### 3.7 `agents/reviewer.md` 迁移清单、`agents/explorer.md` 与 `scripts/link.sh`

1. **`agents/reviewer.md`（迁自 `~/.omp/agent/agents/reviewer.md`）**：
   - 第 4 行：`tools: read, grep, glob, bash` → `tools: read, grep, find, ls, git_read`；保留 `model: "@default"`；
   - 第 16–22 行工具说明段落：删除 `Bash 只用于只读查看和搜索... PYTHONDONTWRITEBYTECODE=1 python3 -c`，改写为明确使用 `read`、`grep`（带行号）、`find`、`ls` 与受限 `git_read`（`status`/`diff`/`show`/`log`/`blame`）；明确说明“你没有 `bash`、`web_search` 或任何写文件工具，不修改工作区、不运行命令、不主动访问网络；需要补充验证的命令写进评审结论由父智能体执行”；
   - 第 38 行：将 ``先用 `git status` 和 `git diff`（必要时 `git diff --cached`）`` 改为 ``先用 `git_read`（`action: "status"` 与 `action: "diff"`，必要时设 `staged: true`）``；
   - 第 40–364 行完整原样保留。
2. **`agents/explorer.md`（~30 行新建）**：
   - `name: explorer`、`tools: read, grep, find, ls, git_read`、`model: "@default"`；说明只读代码库定位职责，引用代码位置前通过 `grep` 核对准确路径与行号。
3. **`scripts/link.sh` 更新**：
   - 幂等软链 `$AGENT_DIR/agents/reviewer.md` 与 `explorer.md` → `$REPO_DIR/agents/*.md`；`--unlink` 仅删除指向 `$REPO_DIR/agents/` 的软链。

---

## 4. 实施步骤与提交规划

1. **Commit 1（受限 `git_read`、Agent 加载器与 JSONL 解析器 + 纯单测）**：
   - 新增 `extensions/lib/git-read.ts`、`extensions/lib/agent-loader.ts`、`extensions/lib/jsonl-parser.ts`、`tests/git-read.test.ts`、`tests/subagent.test.ts`；
   - 显式运行 `node --test tests/git-read.test.ts tests/subagent.test.ts` 全绿后提交（`feat(subagent): add git_read, agent loader and LF jsonl parser`）。
2. **Commit 2（只读子进程入口、`subagent` 模块、角色迁入、软链与 E2E）**：
   - 新增 `extensions/subagent-readonly-entry.ts`、`extensions/modules/subagent.ts`、`agents/reviewer.md`、`agents/explorer.md`、`tests/phase2-subagent-e2e.test.ts`；
   - 更新 `extensions/index.ts` 与 `scripts/link.sh`；
   - 运行阶段 1 + 阶段 2 全部测试全绿后提交（`feat(subagent): add declarative read-only subagent and reviewer migration`）。
3. **真实工作流端到端验收**：
   - 执行 `./scripts/link.sh`，在真实 `pi` 会话中对含刻意缺陷的小型改动执行 `/skill:implementation-review-loop`，核实 skill 展开并完整跑通“首次评审 `NEEDS_FIX` → 修复与验证 → 二次评审 `NO_BLOCKING_ISSUES`”。

---

## 5. 验收矩阵

| 类别 | 执行命令 / 场景 | 必须满足的可观察验收标准 |
| :--- | :--- | :--- |
| **受限 `git_read` 单测** | `node --test tests/git-read.test.ts` | 1) 在临时 git 仓库分开制造**暂存区唯一标记**与**工作区唯一标记**：`diff` 仅返回工作区标记、`diff(staged: true)` 仅返回暂存区标记；`status`/`show`/`log(limit)`/`blame(path, startLine, endLine)` 均返回准确结果；<br>2) **保护 `.git/index`**：制造 stat 脏文件后调用 `git_read(action="status")`，比对调用前后 `.git/index` 字节内容（及 mtime）完全不变，证明 `--no-optional-locks` 生效；<br>3) **参数边界与字面安全**：拒绝 `-` 开头 `ref`、含空白/`\0` 的 `ref`、`diff(staged:true)` 传 `HEAD~1..HEAD`、`show` 传 `HEAD:file` blob、`blame` 传范围 `ref` / 缺 `path` / 单边或逆序行号；真实创建含特殊字符及空格的字面文件名（如 `" a;touch pwn.txt "`、`*.txt`），确认按 `--literal-pathspecs` 字面读取且未执行任何命令；<br>4) **二进制与双层上限**：二进制文件（含 `0x00`）明确拒绝；超 50 KiB 输出触发展示头截断（`truncated: true` + 准确 `shownLines`/`totalLines`）；通过 `maxBufferBytes` 触发 4 MiB 硬上限时返回“请缩小范围”明确错误 |
| **加载器、解析器与生命周期单测** | `node --test tests/subagent.test.ts` | 1) **发现与清洗**：通过临时目录软链加载 `reviewer.md`/`explorer.md`；验证 `PI_CODING_AGENT_DIR=~/...` 波浪号展开；省略 `tools` 得 5 项默认只读工具；`glob` 映射为 `find`；混入 `bash`/`edit`/`write`/`web_search`/`subagent` 被剔除；**显式声明 `tools: bash, write` 清洗为空时抛出配置错误**；<br>2) **模型与思考**：省略或 `"@default"` 继承父模型（输出 `--provider <p> --model <id>`，覆盖 `qoder-team/dfmodel` 与 `ns/v:2`）；显式 `model` 与 `thinking` 独立覆盖；非法 `thinking` 报错；<br>3) **严格 LF JSONL 与成功契约**：将单个中文字符 UTF-8 字节拆到两个 `Buffer` 仍正确还原；JSON 字符串内含 `\u2028`/`\u2029` 不误拆行；末尾残缺 JSON 记入 `parseErrors > 0`；验证 `stopReason: "length"` 即使首行含 `NO_BLOCKING_ISSUES`、或最终消息为空文本（即使早期工具调用前有文本）、或缺少 `agent_settled`、或 `reviewer` 缺首行 verdict 均被判为失败；<br>4) **纵深防线直测**：直接实例化 `subagent-readonly-entry.ts` 测试其注册的 `tool_call` handler，断言 `read`/`git_read` 放行，白名单外已注册工具返回 `[subagent-readonly]` 拦截；<br>5) **进程生命周期**：通过可注入 `piBinary` 脚本覆盖：① 启动失败（不存在二进制，验证无临时目录残留）；② 超时触发 `SIGTERM` → 升级 `SIGKILL` 并杀死同组后代子进程；③ 主动 `AbortSignal` 取消并回收同组后代子进程与临时目录 |
| **确定性真实 `pi` E2E（本地 Mock 端点）** | `node --test tests/phase2-subagent-e2e.test.ts` | 在临时 `PI_CODING_AGENT_DIR`（含软链 `APPEND_SYSTEM.md` 唯一主标记与 `agents/reviewer.md`/`explorer.md`；环境具备本地 `rg`/`fd` 供 `--offline` 使用）+ 含 `AGENTS.md` 唯一项目标记的临时 git 仓库下，用 `pi --mode rpc` 加载 `extensions/index.ts`：<br>1) **Stdin 原文与正常评审路径**：传入以 `@literal-not-a-file` 开头并附大段 diff 的 `task`；断言子进程请求体中收到完整原文任务、**不含 `APPEND_SYSTEM.md` 主标记、包含 `reviewer.md` 标记与项目 `AGENTS.md` 标记**、且 `tools[]` 仅为 `read/grep/find/ls/git_read`；mock 端点**必须先校验工具调用返回中确实出现工作区 diff 标记、暂存区 diff 标记以及 `grep` 返回的真实行号后**，才输出带该行号的 `NEEDS_FIX`，并断言父会话收到完整 `NEEDS_FIX` 返回；<br>2) **越权拒绝路径**：mock 在子进程发出 `edit`、`write`、`bash`、`web_search`、`subagent`、`custom_evil` 调用，断言按每个 `toolCallId` 全部收到 `isError: true` 且工作区无任何文件增改；<br>3) **`/plan on` 下委派**：主会话开启 `/plan on` 后调用 `subagent(agent="explorer")`，断言放行成功且子进程仍受限于只读工具集；<br>4) **模型与思考继承/覆盖**：用支持 `reasoning` 的 mock 模型验证：父 `low` → `reviewer`（`"@default"`）请求为父模型且 `low`；临时角色显式 `model` + `thinking: "high"` → 子进程请求体命中覆盖模型与 `high`；<br>5) **未知角色**：调用 `agent: "ghost"` 立即返回明确错误 |
| **真实模型与 Skill 端到端闭环** | `./scripts/link.sh` 后在真实 `pi` 会话（对含明确 bug 的样本）执行 `/skill:implementation-review-loop` | 1) 从会话/事件记录确认父会话确实展开了 `~/.agents/skills/implementation-review-loop/SKILL.md`（非未找到 skill 退回原样文本）；<br>2) 工具调用轨迹清晰呈现“首次 `subagent(reviewer)` 返回 `NEEDS_FIX` → 主智能体修复并跑验证 → 二次 `subagent(reviewer)` 返回 `NO_BLOCKING_ISSUES`”；<br>3) 全程 `reviewer` 子进程零写操作、零 `bash` 调用 |
