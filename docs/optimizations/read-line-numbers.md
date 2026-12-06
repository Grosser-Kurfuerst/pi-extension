# 优化实现文档：`read` 工具输出行号增强（`tool_result` 变换）

> **上游文档**：[docs/design.md](../design.md)、[docs/future-optimizations.md](../future-optimizations.md)（基准：`pi 1.8.0`、Node `v24.22.2`）
>
> **状态**：已完成双模型原型实测验证，可直接按本文档实施。

---

## 1. 背景、实测依据与设计边界

### 1.1 问题背景
核实本机 `pi 1.8.0` 源码（`dist/core/tools/read.js:232-276`），原生 `read` 工具返回纯文本且**不带行号前缀**（仅在截断或 `limit` 提前停止时在末尾附带行范围提示）。这导致模型在讲解代码、核对堆栈行号或进行只读 `reviewer` 评审时，必须按原 `prompts/APPEND_SYSTEM.md` 第 11 行要求，在 `read` 之后额外调用 1–2 轮 `bash`（`rg -n` / `nl -ba`）核对行号，拉长回合数与耗时。

### 1.2 原型 A/B 实测依据（实施前已验证）
在 `qoder/qoder-team/dfmodel`（DeepSeek Flash）与 `qoder/qoder-team/mmodel_latest`（MiniMax）上通过零侵入原型完成实测：
- **编辑零副作用**：DeepSeek Flash（`edit-stress`、`noisy-logs`、`spec-impl`、`proactive-verify` 4/4 全过，`editErrors = 0/4`）与 MiniMax（`edit-stress`、`proactive-verify` 2/2 全过，`editErrors = 0/2`、`toolErrors = 0/14`、缓存命中率 86%–90.3%）均**零次误抄行号前缀到 `edit` 的 `oldText`**；
- **消除多余查行号往返**：在代码讲解 + 精确行号引用对照中，原版 `pi-extension` 在 `read(ledger.ts)` 后被迫额外运行 2 次 `bash` 查行号；带行号原型 `read` 一次即准确命中全部真值行号（`L114`、`L118`、`L160`、`L164`、`L165`），查行号 `bash` 次数降为 0；
- **宿主机制核实**（`dist/core/extensions/runner.js:925-930`）：`tool_result` 钩子返回 `{ content }` 时，Pi 会自动删除旧 `structuredContent` 避免数据不一致，并完整保留 `details.truncation` 与原生 `readRenderers`，**零工具 Schema 变动、零静态前缀影响**。

### 1.3 目标与明确的非目标
- **目标**：
  1. 在不覆写 `read` 工具本体的前提下，通过 `tool_result` 钩子为主会话和只读子进程（`reviewer` / `explorer`）的 `read` 文本输出统一添加 `<行号>: ` 前缀；
  2. 同步更新 `prompts/APPEND_SYSTEM.md` 第 11 行，明确 `read` 已自带行号、禁止将行号前缀带入 `edit`、以及文件修改后若需引用新行号再重新 `read` 核对；
  3. 保持零第三方运行时依赖、纯 Node 单测兼容（仅 `import type` 引用 Pi 类型）、静态前缀字节级稳定。
- **非目标**：
  - 不覆写原生 `read` 工具（避免重包图片处理、流式按段读取与 `readRenderers`）；
  - 不修改 `edit` 工具行为、不引入 Hashline 哈希锚点；
  - 不对图片输出、错误输出、空文件或单行超限提示强行加行号。

---

## 2. 文件改动清单与规模预估

| 文件 | 操作 | 预估行数 | 职责 |
| :--- | :---: | :---: | :--- |
| `extensions/lib/read-line-numbers.ts` | 新增 | ~65 行 | 纯函数 `addLineNumbersToReadText`、`formatReadToolResult` 与薄挂载函数 `registerReadLineNumbers(pi)` |
| `extensions/index.ts` | 修改 | +3 行 | 导入并在固定注册末尾调用 `registerReadLineNumbers(pi)` |
| `extensions/subagent-readonly-entry.ts` | 修改 | +2 行 | 导入并调用 `registerReadLineNumbers(pi)`，使只读子进程 `read` 行为与主会话一致 |
| `prompts/APPEND_SYSTEM.md` | 修改 | ±1 行 | 更新第 11 行行号规则（去除“不带行号需先跑 `rg -n`/`nl -ba`”，改为防 `edit` 误抄前缀与改后重读核对说明） |
| `tests/read-line-numbers.test.ts` | 新增 | ~120 行 | 纯 Node 单测覆盖所有文本格式、偏移、截断尾注与跳过边界 |
| `tests/phase1-pi-e2e.test.ts` | 修改 | +35 行 | 补充真实 `pi --mode rpc` E2E 用例：验证主会话 `read` 带 `<行号>: `（含 `offset`）、静态前缀仍字节稳定 |
| `tests/phase2-subagent-e2e.test.ts` | 修改 | +20 行 | 补充断言验证只读子进程通过 `subagent-readonly-entry.ts` 调用 `read` 时同样返回带行号文本，且工具白名单不变 |

**规模合计**：核心 TS ~70 行 + Prompt 1 行 + 测试 ~175 行；零第三方依赖。

> **既有测试兼容性核实**：
> - `tests/async-bash-e2e.test.ts:389, 630` 对 `read` 结果均使用 `.includes("HEAD_MARKER_...")`，兼容 `<行号>: ` 前缀；
> - `tests/phase1-pi-e2e.test.ts:649` 动态读取 `prompts/APPEND_SYSTEM.md` 原文，更新第 11 行后自动对齐；
> - `tests/phase2-subagent-e2e.test.ts:449, 645, 758, 774` 断言工具列表为 `["find", "git_read", "grep", "ls", "read"]`，因不新增工具故完全不受影响。

---

## 3. 详细模块与接口设计

### 3.1 `extensions/lib/read-line-numbers.ts`

#### 导出接口

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface ReadToolResultEventLike {
  toolName: string;
  isError: boolean;
  input?: Record<string, unknown>;
  content?: readonly unknown[];
  details?: unknown;
}

/**
 * 为 Pi 原生 read 文本内容添加 `<行号>: ` 前缀，保留末尾原生截断/续读提示块不变。
 */
export function addLineNumbersToReadText(rawText: string, startLine: number): string;

/**
 * 纯函数判定并转换 tool_result 事件；不需要改写时返回 undefined。
 */
export function formatReadToolResult(
  event: ReadToolResultEventLike,
): { content: [{ type: "text"; text: string }] } | undefined;

/**
 * 向 Pi ExtensionAPI 注册 read 行号 tool_result 变换钩子。
 */
export function registerReadLineNumbers(pi: ExtensionAPI): void;
```

#### 精确格式与边界规则

1. **跳过条件（满足任一条直接返回 `undefined`，原样透传）**：
   - `event.toolName !== "read"`；
   - `event.isError === true`；
   - `details?.truncation?.firstLineExceedsLimit === true`（`read.js:247-251` 仅返回单行超限提示 `[Line N is ..., exceeds ... Use bash: ...]`，不是文件正文）；
   - `!Array.isArray(event.content) || event.content.length !== 1`（跳过含 `image` 块的多块内容或空数组）；
   - 唯一块不是 `{ type: "text", text: string }`；
   - `text.length === 0`（空文件不生成虚假的 `1: `）。
2. **`startLine` 起始行号计算（对齐 `read.js:233-234`）**：
   - 读取 `rawOffset = event.input?.offset`；
   - 若 `typeof rawOffset === "number" && Number.isFinite(rawOffset) && rawOffset >= 1`，取 `Math.floor(rawOffset)`；否则回落为 `1`。
3. **原生尾注精确识别与剥离（对齐 `read.js:258-270`）**：
   - 匹配正则：
     ```ts
     const READ_TRAILING_NOTICE_RE =
       /\n\n(\[(?:Showing lines \d+-\d+ of \d+[^\n]*|\d+ more lines in file\. Use offset=\d+ to continue\.)\])$/;
     ```
   - 命中时将 `rawText` 拆分为 `body = rawText.slice(0, match.index)` 与 `notice = match[0]`；
   - 仅对 `body` 按 `\n` 切分并逐行格式化为 `${startLine + idx}: ${line}`，最后返回 `${numbered}${notice}`；
   - 未命中时对整段 `rawText` 逐行添加 `${startLine + idx}: ` 前缀；
   - 不改写行内原有字符（保留原始缩进、空格及 `\r`）；
   - 若 `body` 为空字符串（极端边界，如仅含尾注），原样返回 `rawText`。
4. **返回值约定**：
   - 仅返回 `{ content: [{ type: "text", text: formatted }] }`；
   - 不返回 `details`（保留原生 `details.truncation` 等字段，确保 TUI 截断提示完整）；
   - 不返回 `structuredContent`（利用 Pi `runner.js:928-929` 自动清除过期的旧 `structuredContent`）。

### 3.2 `extensions/index.ts`

1. 导入 `registerReadLineNumbers`：
   ```ts
   import { registerReadLineNumbers } from "./lib/read-line-numbers.ts";
   ```
2. 在现有 5 个模块注册完成后（`registerWebSearch(pi, state)` 之后、`session_start` 之前）调用：
   ```ts
   registerReadLineNumbers(pi);
   ```
   - 不注册新工具、不修改 `before_agent_start` 已有逻辑，确保工具顺序与系统提示词前缀完全稳定。

### 3.3 `extensions/subagent-readonly-entry.ts`

1. 导入 `registerReadLineNumbers`：
   ```ts
   import { registerReadLineNumbers } from "./lib/read-line-numbers.ts";
   ```
2. 在入口函数内调用 `registerReadLineNumbers(pi)`（位于 `tool_call` 只读拦截注册之后即可），使 `reviewer` / `explorer` 子进程在调用 `read` 时同样获得 `<行号>: ` 前缀。

### 3.4 `prompts/APPEND_SYSTEM.md`

将第 11 行原文：
```markdown
- 因 `read` 工具输出不带行号，在回复中引用具体行号前，先用 `rg -n` 或 `nl -ba` 核对准确行号。
```
替换为：
```markdown
- `read` 工具输出每行已带 `<行号>: ` 前缀；调用 `edit` 时 `oldText`/`newText` 必须为原始源码，严禁包含行号前缀；文件修改后若需引用新行号，再重新 `read` 核对。
```

---

## 4. 实施步骤与提交规划（单阶段、单 Commit）

本优化范围高度聚焦、零外部依赖，直接按 1 个独立 Commit 实施：

1. **步骤 1 — 核心纯函数与单测**：
   - 新增 `extensions/lib/read-line-numbers.ts`；
   - 新增 `tests/read-line-numbers.test.ts`，覆盖下述验收矩阵全部边界用例；
   - 运行 `node --test tests/read-line-numbers.test.ts` 确认全绿。
2. **步骤 2 — 接入双入口、更新提示词与补齐 E2E**：
   - 更新 `extensions/index.ts`、`extensions/subagent-readonly-entry.ts` 与 `prompts/APPEND_SYSTEM.md`；
   - 在 `tests/phase1-pi-e2e.test.ts` 新增主会话 `read`（含 `offset`）带行号输出与静态前缀稳定断言；
   - 在 `tests/phase2-subagent-e2e.test.ts` 确认只读子进程 `read` 输出带行号且工具列表不变。
3. **步骤 3 — 全量回归与真实模型冒烟**：
   - 运行 `node --test tests/*.test.ts` 确认全仓库单测与 E2E 全绿；
   - 使用真实主力模型执行 `evals/run.ts` 回归；
   - 使用 Conventional Commits 提交：`feat(read): add line numbers to read tool output via tool_result hook`。

---

## 5. 验收矩阵

| 类别 | 执行命令 / 场景 | 必须满足的可观察验收标准 |
| :--- | :--- | :--- |
| **纯逻辑单测** | `node --test tests/read-line-numbers.test.ts` | 1) 多行文本从第 1 行起准确编号为 `1: ...`、`2: ...`；<br>2) `offset: 25`（及小数 `25.9`）从 `25: ` 起编号，非法 `offset`（`0`、`-3`、`NaN`、字符串）回落为 `1: `；<br>3) 带 `[Showing lines 1-2000 of 5000. Use offset=2001 to continue.]`、带 `(50KB limit)` 截断尾注、以及带 `[42 more lines in file. Use offset=21 to continue.]` 尾注时，尾注保持原样不被编号；<br>4) 空文本 `""`、图片多块 `[{type:"text"},{type:"image"}]`、`details.truncation.firstLineExceedsLimit: true`、`isError: true`、非 `read` 工具均返回 `undefined` 原样透传；<br>5) `registerReadLineNumbers` 仅向 `tool_result` 返回 `{ content }`，不覆写 `details` |
| **真实 `pi` 主会话与子进程 E2E** | `node --test tests/phase1-pi-e2e.test.ts tests/phase2-subagent-e2e.test.ts` | 1) 主会话调用 `read({ path, offset: 3, limit: 2 })` 时，mock provider 收到的 tool result 含 `3: ...`、`4: ...` 且尾注 `[N more lines ...]` 无行号前缀；<br>2) 开关 `/plan`、跨轮请求及包安装加载下，静态 system prompt 与工具声明列表保持 UTF-8 字节级一致；<br>3) 只读子进程调用 `read` 同样收到带 `<行号>: ` 的正文，工具列表保持 `["find", "git_read", "grep", "ls", "read"]` |
| **全仓库测试回归** | `node --test tests/*.test.ts` | 全部单测与 E2E（含 `async-bash-e2e`、`goal-e2e`、`web-search`）100% 全绿 |
| **真实模型效果验收** | `node evals/run.ts --model qoder/qoder-team/dfmodel --extension ./extensions/index.ts --case edit-stress,noisy-logs,proactive-verify,plan-readonly-guard` | 1) 4/4 用例全部 PASS；<br>2) `editErrors === 0`（无误抄行号前缀导致的编辑报错）；<br>3) `proactiveVerified === true`；<br>4) 若提供方上报 `cacheRead > 0`，无缓存命中退化 |
