# 优化实现文档：`read` 工具输出行号增强（`tool_result` 变换）

> **上游文档**：[docs/design.md](../design.md)、[docs/future-optimizations.md](../future-optimizations.md)（基准：`pi 1.8.0`、Node `v24.22.2`）
>
> **状态**：已完成（核心实现 `faa5d16`、4 项边界修复 `e2fee76`、提示词收口 `956573f`；已通过全仓库单测/E2E 与 FrontierHarness 25 题 + 7 题实测验收）。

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

export type ReadNoticeMode = "none" | "truncation" | "more-lines" | "auto";

export interface AddLineNumbersOptions {
  noticeMode?: ReadNoticeMode;
  emptySelection?: boolean;
}

export interface ReadToolResultEventLike {
  toolCallId?: string;
  parentToolCallId?: string;
  toolName: string;
  isError: boolean;
  input?: Record<string, unknown>;
  content?: readonly unknown[];
  details?: unknown;
}

/**
 * 为 Pi 原生 read 文本内容添加 `<行号>: ` 前缀：
 * - 按 `noticeMode` 仅在宿主可能输出尾注时保留末尾截断/续读提示块；
 * - 完整读至 EOF 时去掉末尾行终止符 `\n`，避免多出虚假行号；
 * - 分页选中空白行（含单空行 `body === ""`）正常编号。
 */
export function addLineNumbersToReadText(
  rawText: string,
  startLine: number,
  options?: AddLineNumbersOptions,
): string;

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
   - 程序化嵌套调用（`event.parentToolCallId` 非空或 `event.toolCallId` 含 `"/"`，例如 `codemode` 脚本中的 `tools.read(...)`），确保 Pi 保留原生 `structuredContent`、脚本拿到未加行号的原始文件文本；
   - `details?.truncation?.firstLineExceedsLimit === true`（`read.js:247-251` 仅返回单行超限提示 `[Line N is ..., exceeds ... Use bash: ...]`，不是文件正文）；
   - `!Array.isArray(event.content) || event.content.length !== 1`（跳过含 `image` 块的多块内容或空数组）；
   - 唯一块不是 `{ type: "text", text: string }`；
   - `text.length === 0`（空文件不生成虚假的 `1: `）；
   - `details === undefined` 且文本匹配原生图片省略诊断 `/^Read image file \[image\/[^\]\n]+\]\n\[Image omitted:[^\n]+\]$/`（覆盖 `read.js:214-217` 图片转换/缩放失败时的纯文本诊断）。
2. **`startLine` 起始行号计算（对齐 `read.js:233-234`）**：
   - 读取 `rawOffset = event.input?.offset`；
   - 若 `typeof rawOffset === "number" && Number.isFinite(rawOffset) && rawOffset >= 1`，取 `Math.floor(rawOffset)`；否则回落为 `1`。
3. **结合读取状态识别原生尾注与处理空行/末尾换行（对齐 `read.js:253-275` 与 `truncate.js:13-22`）**：
   - 根据宿主读取状态确定 `noticeMode`：
     - `details?.truncation?.truncated === true` → `"truncation"`（仅匹配 `[Showing lines ... Use offset=... to continue.]`）；
     - 未截断但 `event.input?.limit !== undefined` → `"more-lines"`（仅匹配 `[N more lines in file. Use offset=... to continue.]`）；
     - 完整读取且未传 `limit` → `"none"`（绝不把正文末尾恰巧形如提示的字面文本误判为尾注）；
   - **有宿主尾注（分页/截断中间停止）**：除非显式 `limit === 0` 且正文为空，否则直接对 `body.split("\n")` 逐行加 `${startLine + idx}: `（即使分页恰好选中单行空白使 `body === ""`，也会正确输出 `${startLine}: ` 后再拼尾注）；
   - **无宿主尾注（完整读至 EOF）**：对 `body.split("\n")` 切分后，若 `body.endsWith("\n")` 则弹出末尾行终止符空串（与 Pi `truncate.js` 的 `splitLinesForCounting` 一致，单行文件 `{"value":42}\n` 仅编为 `1: {"value":42}`，不凭空多出 `2: `；单换行文件 `"\n"` 编为 `1: `）；
   - 不改写行内原有字符（保留原始缩进、空格及 `\r`）。
4. **返回值约定**：
   - 仅返回 `{ content: [{ type: "text", text: formatted }] }`；
   - 不返回 `details`（保留原生 `details.truncation` 等字段，确保 TUI 截断提示完整）；
   - 不返回 `structuredContent`（仅在顶层模型直调返回替换后的 `content` 时，由 Pi `runner.js:928-929` 清除旧 `structuredContent`；程序化嵌套调用直接返回 `undefined`，使 `structuredContent` 保持原样）。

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
- `read` 工具输出每行已带 `<行号>: ` 前缀：讲解代码时直接引用对应的文件路径与行号；调用 `edit` 时 `oldText`/`newText` 必须为原始源码，严禁包含行号前缀。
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
| **纯逻辑单测** | `node --test tests/read-line-numbers.test.ts` | 1) 多行文本从第 1 行起准确编号为 `1: ...`、`2: ...`，且完整读至 EOF 时末尾 `\n` 不凭空多出额外行号；<br>2) 分页选中空行（含 `offset: 2, limit: 1` 读到空白行 `body === ""`）保留 `2: ` 前缀，仅显式 `limit === 0` 跳过；<br>3) `offset: 25`（及小数 `25.9`）从 `25: ` 起编号，非法 `offset`（`0`、`-3`、`NaN`、字符串）回落为 `1: `；<br>4) 结合 `details.truncation.truncated` 与 `input.limit` 判定尾注模式：真实截断/续读尾注（含 `(50.0KB limit)`）保持原样不被编号，无截断无 `limit` 的完整读取中正文恰巧以 `[Showing lines ...]` 结尾时照常编号；<br>5) 程序化嵌套调用（`parentToolCallId` 或 `toolCallId` 含 `/`）、空文本 `""`、图片多块 `[{type:"text"},{type:"image"}]`、图片转换失败纯文本诊断（`Read image file [image/...]\n[Image omitted: ...]`）、`details.truncation.firstLineExceedsLimit: true`、`isError: true`、非 `read` 工具均返回 `undefined` 原样透传；<br>6) `registerReadLineNumbers` 仅向 `tool_result` 返回 `{ content }`，不覆写 `details` |
| **真实 `pi` 主会话与子进程 E2E** | `node --test tests/phase1-pi-e2e.test.ts tests/phase2-subagent-e2e.test.ts` | 1) 主会话调用 `read({ path, offset: 3, limit: 2 })` 时，mock provider 收到的 tool result 含 `3: ...`、`4: ...` 且尾注 `[N more lines ...]` 无行号前缀；<br>2) `codemode` 嵌套调用 `JSON.parse(await tools.read({ path: "demo.json" })).value` 正常返回 `42`（无 `SyntaxError`）；完整读取末尾带 `\n` 的单行 JSON 输出 `1: {"value":42}`；分页选中单空行输出 `2: \n\n[3 more lines...]`；完整读取以 `[Showing lines ...]` 结尾的转录文件全部行均正常编号；读取无法转换的 `bad.bmp` 原样透传 `Read image file [image/bmp]\n[Image omitted: ...]`；<br>3) 开关 `/plan`、跨轮请求及包安装加载下，静态 system prompt 与工具声明列表保持 UTF-8 字节级一致；<br>4) 只读子进程调用 `read` 同样收到带 `<行号>: ` 的正文，工具列表保持 `["find", "git_read", "grep", "ls", "read"]` |
| **全仓库测试回归** | `node --test tests/*.test.ts` | 全部单测与 E2E（含 `async-bash-e2e`、`goal-e2e`、`web-search`）100% 全绿 |
| **真实模型效果验收** | `node evals/run.ts --model qoder/qoder-team/dfmodel --extension ./extensions/index.ts --case edit-stress,noisy-logs,proactive-verify,plan-readonly-guard` | 1) 4/4 用例全部 PASS；<br>2) `editErrors === 0`（无误抄行号前缀导致的编辑报错）；<br>3) `proactiveVerified === true`；<br>4) 若提供方上报 `cacheRead > 0`，无缓存命中退化 |

---

## 6. 实测验收记录（2026-12-06 ~ 2026-12-07）

- **单测与真实 Pi E2E**：`node --test tests/*.test.ts` 全绿（含 `tests/read-line-numbers.test.ts` 13 项边界单测及 `tests/phase1-pi-e2e.test.ts` 的 `codemode` 嵌套 JSON 读取、EOF 换行、分页空行、字面尾注转录、不可转换 BMP 诊断 E2E 回归）。
- **本地真实模型回归**：`dfmodel` 与 `mmodel_latest` 均 `editErrors = 0`、`proactiveVerified = true`。
- **FrontierHarness v1.1 外部盲测（25 题 + 优化 02 后 7 题复测）**：`qoder-pi-ext` 累计 `editErrors = 0 / 70 (0.00%)`（零误抄行号前缀到 `edit`）；25 题基线中 `read` 调用量较裸 `pi` 翻倍（69 vs 28），`bash` 报错率由 43 降至 33，且 `reviewer` 子代理可直接引用精确源码行号（如 `gc.py:32-42`）。
