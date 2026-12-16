# 优化 09 · `web_search` 使用 Pi 全局配置文件（已完成）

**已完成** · 基于 `f06a727`，扩展[阶段 5 的搜索配置](../phases/phase-5.md#L43-L45)；阶段一提交 `22f217e`，阶段二提交 `3c81463`。

用户只需编辑 Pi 的全局 `auth.json` 即可启用 DeepSeek 搜索。需要指定后端或自定义端点时，再编辑同目录的 `settings.json`。两个文件均由用户维护，扩展只读。

## 1. 用户配置

默认目录为 `~/.pi/agent/`。以下示例只展示需要合并到原文件的字段，保留已有模型凭据、包列表和其他设置。

### 最小配置

在 `auth.json` 中加入 DeepSeek 搜索专用凭据。无需设置任何搜索环境变量。

```json
{
  "pi-kit-deepseek-search": {
    "type": "api_key",
    "key": "<DeepSeek Search API Key>"
  }
}
```

Exa 可匿名使用。需要密钥时，在同一文件顶层加入 `"pi-kit-exa-search": { "type": "api_key", "key": "<Exa API Key>" }`。两个条目各自独立，不使用模型推理凭据。密钥只放在私有的 `auth.json`，建议权限为 `0600`。

### 可选配置

以下 `settings.json` 片段展示默认值。只需填写希望覆盖的字段，例如只写 `provider` 即可固定后端。两个 URL 都是完整请求地址，客户端不再拼接路径。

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
| --- | --- |
| 省略或 `auto` | 有非空 DeepSeek 搜索密钥就用 DeepSeek，否则用 Exa |
| `deepseek` | 固定 DeepSeek，缺少密钥时在发请求前报错 |
| `exa` | 固定 Exa，有 Exa 密钥才发送 `x-api-key` |

沿用现有路由器的大小写和空白处理。未知后端直接报错。已选后端请求失败时返回该错误，不自动切换服务。配置在每次执行 `web_search` 时读取，修改后下次搜索生效。

## 2. 配置来源与优先级

文件配置仅从 Pi 当前用户配置目录读取。复用 [extensions/lib/agent-loader.ts:47-54](../../extensions/lib/agent-loader.ts#L47-L54) 的 `resolveAgentDir(env)`，沿用 Pi 的 `PI_CODING_AGENT_DIR` 与默认目录规则。忽略工作区的 `.pi/settings.json` 和 `.pi/auth.json`，避免仓库指定的端点接收用户密钥。

`pi.getSettings()` 返回全局与项目合并后的设置，无法单凭返回值区分端点来源。Pi 的 `readStoredCredential()` 在文件缺失和解析失败时都返回 `undefined`。用同一个小函数读取两个全局文件，既能明确报告配置错误，也符合 [docs/design.md:32](../design.md#L32) 的纯 Node 约束。

| 现有环境变量 | 对应的全局文件字段 |
| --- | --- |
| `PI_WEB_SEARCH_PROVIDER` | `settings.json` → `piKit.webSearch.provider` |
| `DEEPSEEK_API_KEY` | `auth.json` → `pi-kit-deepseek-search.key` |
| `EXA_API_KEY` | `auth.json` → `pi-kit-exa-search.key` |
| `DEEPSEEK_SEARCH_BASE_URL` | `settings.json` → `piKit.webSearch.deepseekSearchBaseUrl` |
| `EXA_MCP_URL` | `settings.json` → `piKit.webSearch.exaMcpUrl` |

按字段使用 **环境变量 → 全局文件 → 现有默认值**。保留环境变量以兼容临时覆盖、旧部署和本地评测。用 `??` 合并，只有变量未定义时才读取对应文件字段。

- 显式空字符串会屏蔽文件值。空密钥表示本次不带该密钥，空后端按 `auto` 处理，空端点使用官方地址。[evals/cases.ts:1616-1621](../../evals/cases.ts#L1616-L1621) 正是用空密钥隔离本机凭据。
- 地址和密钥独立覆盖。临时用环境变量改地址时，文件密钥仍可生效。连接本地模拟服务时应同时把对应密钥设为空串或测试值。
- 模块调用方显式传入的 `webSearchOptions.env` 是完整配置，即使为 `{}` 也直接使用，跳过宿主环境和文件读取。底层 `runWebSearch`、`runDeepSeekSearch` 和 `runExaSearch` 继续支持现有独立调用方式。

## 3. 分阶段实施

### 阶段一 · 读取文件并生成单次请求配置

**目标**是让配置来源与网络请求解耦，现有路由器和客户端继续接收 `WebSearchOptions.env`。

1. 新增 `extensions/lib/web-search-config.ts`，只导出 `loadWebSearchEnv(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv>`。通过 `resolveAgentDir(env)` 定位目录，用同一个私有函数读取 `settings.json` 和 `auth.json`。使用 `node:fs/promises` 的 `readFile` 和 `JSON.parse`，读取 UTF-8 文本时去掉开头的 BOM。
2. 文件不存在按空对象处理。其他读取错误、JSON 语法错误或顶层不是对象时，抛出只包含文件名和错误类别的提示。不要回传原始解析错误，Node 的错误消息可能包含密钥片段。
3. 从 `settings.piKit?.webSearch ?? {}` 取设置，只读取表中的三个字符串字段。凭据不存在时 `readKey` 返回 `undefined`。存在时要求 `type === "api_key"` 和字符串 `key`，去除首尾空白。只支持直接填写的密钥，遇到 `!` 开头的命令式凭据明确报错，不执行命令。其他模型凭据不参与解析。
4. 返回仅含上述 5 个字段的新对象。不要写入 `process.env`，不要把整个 `auth.json` 或配置对象挂到共享状态。后端选择、URL 校验、请求头和响应脱敏继续交给已有代码。

合并逻辑保持直接映射，以下片段中的 `search` 对应全局 `piKit.webSearch`，`readKey` 是上述凭据提取函数。

```ts
return {
  PI_WEB_SEARCH_PROVIDER: env.PI_WEB_SEARCH_PROVIDER ?? search.provider,
  DEEPSEEK_API_KEY: env.DEEPSEEK_API_KEY ?? readKey(auth, "pi-kit-deepseek-search"),
  EXA_API_KEY: env.EXA_API_KEY ?? readKey(auth, "pi-kit-exa-search"),
  DEEPSEEK_SEARCH_BASE_URL: env.DEEPSEEK_SEARCH_BASE_URL ?? search.deepseekSearchBaseUrl,
  EXA_MCP_URL: env.EXA_MCP_URL ?? search.exaMcpUrl,
};
```

#### 阶段一验收

在 [tests/web-search.test.ts:819-880](../../tests/web-search.test.ts#L819-L880) 附近补充配置用例。每组用独立临时目录，通过传入的 `env.PI_CODING_AGENT_DIR` 定位，避免读写个人配置。把合并结果传给现有路由器和本地模拟服务。

| 场景 | 预期结果 |
| --- | --- |
| 无配置文件，或仅有模型凭据 | 默认选 Exa，无 `x-api-key` |
| 只有 DeepSeek 搜索凭据，无 `settings.json` | 自动选 DeepSeek，模拟请求收到正确的 Bearer 头 |
| 两个密钥均存在，文件指定 `exa` | 只请求 Exa，发送对应的 `x-api-key` |
| 环境变量覆盖文件中的后端、地址和其中一个密钥 | 覆盖的字段生效，未覆盖字段沿用文件值，输入对象不变 |
| 文件有两个密钥，按网页评测方式显式清空两者 | 实际请求本地 Exa，不发送任何鉴权头 |
| 选定 DeepSeek 但无密钥，或后端名无效 | 调用失败，两个服务均未收到请求 |
| 文件 JSON 损坏，或搜索凭据类型、值不合法 | 只指出配置文件或字段及原因，错误中无测试密钥 |

运行 `node --test tests/web-search.test.ts`，新增用例和现有客户端测试都应通过。请求官方默认地址的用例使用 `fetchImpl` 截获请求，不访问公网。

### 阶段二 · 接入真实 Pi 工具并验收

**目标**是通过正式入口完成文件配置搜索，保持现有的工具权限、取消信号和结果格式。

1. 在 [extensions/modules/web-search.ts:76-109](../../extensions/modules/web-search.ts#L76-L109) 的 `web_search.execute` 中接入配置。保留 `mergeSignals`，在展开原选项后显式传入最终的 `env` 和 `signal`。工具注册阶段不读文件，配置错误只影响搜索调用。

   ```ts
   const searchOptions = options?.webSearchOptions;
   const env = searchOptions?.env ?? await loadWebSearchEnv(process.env);
   const result = await runWebSearch(rawParams as WebSearchInput, {
     ...searchOptions,
     env,
     signal: mergeSignals(searchOptions?.signal, signal),
   });
   ```

2. 将 `web_search.description` 中仅提及环境变量的部分改为静态能力描述，例如 `Search the public web and return cleaned titles, URLs, and summaries.` 保持工具参数、`promptGuidelines`、`details` 和 `web_fetch` 不变。不要把密钥、配置内容或当前端点拼入模型可见文本。
3. 更新 [extensions/lib/web-search-router.ts:52-67](../../extensions/lib/web-search-router.ts#L52-L67) 的无效后端提示、[extensions/lib/deepseek-search.ts:104-110](../../extensions/lib/deepseek-search.ts#L104-L110) 的缺密钥提示，以及两个客户端的端点错误提示（[extensions/lib/deepseek-search.ts:29-42](../../extensions/lib/deepseek-search.ts#L29-L42)、[extensions/lib/exa-search.ts:33-46](../../extensions/lib/exa-search.ts#L33-L46)）。同时指出文件字段和对应环境变量，列出合法选项或协议，不回显原始配置值。同步更新原测试中的报错断言，保留错误原因与不跨后端回退的断言。
4. 在 [tests/goal-e2e.test.ts:1090-1209](../../tests/goal-e2e.test.ts#L1090-L1209) 复用现有 DeepSeek 本地 HTTP 服务和真实 Pi RPC 流程。将测试参数化为原环境变量配置和纯文件配置两种，不复制整段服务逻辑。保留 [tests/goal-e2e.test.ts:1212-1344](../../tests/goal-e2e.test.ts#L1212-L1344) 的匿名 Exa 回归。
5. 实现通过验收后，更新 [README.md:18](../../README.md#L18) 和 [README.md:48-58](../../README.md#L48-L58)，先展示最小文件配置，再说明可选覆盖。同步更新本方案和 [docs/optimizations/README.md](README.md) 的状态。

#### 阶段二验收

复用 [tests/goal-e2e.test.ts:230-274](../../tests/goal-e2e.test.ts#L230-L274) 的 `setupEnv`。纯文件组通过 `extraEnv` 将表中 5 个变量全部设为 `undefined`，让辅助函数删除继承值。启动 Pi 前，在临时 `agentDir` 写入假凭据和本地模拟端点。

- 全局文件提供 DeepSeek 密钥，省略 `provider`。两个后端均指向本地模拟服务的不同路径。在临时 `workDir/.pi/settings.json` 中指定 `exa` 和冲突的本地地址。仅在该临时目录的测试进程加 `--approve`，确保 Pi 实际加载项目设置。断言只有全局 DeepSeek 路径收到请求，鉴权头正确，工具结果的 `details.provider` 为 `deepseek`。
- `/plan on` 下主会话仍可搜索，只读子代理仍拒绝搜索。检查模拟模型收到的请求、RPC 工具结果和错误输出，均不包含假密钥。
- 在单测中用假的 `pi.registerTool` 捕获 `web_search.execute`，用 `fetchImpl` 截获请求。连续两次调用之间修改临时文件，确认后一次采用新配置。显式注入 `webSearchOptions.env = {}` 时，即使临时目录中有 DeepSeek 密钥，也应得到匿名 Exa 请求。保留已有超时、取消、响应脱敏和静态前缀回归。

在仓库根目录使用 Node.js 24 和可执行的 `pi` 运行以下命令。全部通过后才标记完成。

```bash
node --test --test-isolation=none tests/*.test.ts
node --test evals/*.test.ts
```

本次验收使用本地模拟模型与搜索服务，不需要真实密钥、外部模型评测或 Harbor 盲测。

## 4. 改动规模

预计新增 1 个配置模块，修改 4 个生产文件，生产代码约 60–90 行改动。两个现有测试文件预计增加 90–140 行。文档涉及根 README、本方案及优化索引。无需新增依赖、缓存、监听器、配置命令或模型注册逻辑。

---

## 5. 实现与验收记录

- **生产实现**：新增 [extensions/lib/web-search-config.ts](../../extensions/lib/web-search-config.ts)（只导出 `loadWebSearchEnv`，复用 `resolveAgentDir`，读取全局 `auth.json` / `settings.json` 并以 `??` 合并为 5 字段 env，配置文件错误仅含文件名与错误类别）；在 [extensions/modules/web-search.ts](../../extensions/modules/web-search.ts) 的 `web_search.execute` 每次调用读取配置并保持注入 `webSearchOptions.env` 为完整配置；同步更新 `web_search` 静态描述及路由器 / 两个客户端的错误提示。
- **测试覆盖**：[tests/web-search.test.ts](../../tests/web-search.test.ts) 新增配置合并、优先级 / 空字符串屏蔽、BOM、默认匿名 Exa、文件指定 Exa、无密钥 / 无效后端不发请求、配置错误脱敏、官方默认端点 `fetchImpl` 截获，以及假 `pi.registerTool` 捕获 `execute` 的重新读取、显式 `env = {}`、超时 / 取消 / 响应脱敏回归；[tests/goal-e2e.test.ts](../../tests/goal-e2e.test.ts) 将 DeepSeek 本地 Mock 搜索 E2E 参数化为环境变量与纯文件两种配置（文件组加 `--approve` 验证项目 `.pi/settings.json` 被忽略，断言仅全局路径命中、密钥不出现在模型请求 / RPC 事件 / stderr），保留匿名 Exa 回归。
- **验收结果**（Node.js `v24.22.2`，本地模拟服务，无真实密钥 / 付费调用）：
  - `node --test tests/web-search.test.ts`：22/22 通过；
  - `node --test --test-isolation=none tests/*.test.ts`：108/108 通过；
  - `node --test evals/*.test.ts`：11/11 通过；
  - `git diff --check`：无输出。
- **后续定向修复与测试精简**（`eea9e1c` / `2a3fbee`）：
  - 修复配置优先级：`settings.json` 的 `piKit.webSearch` 字段改为在 `??` 右侧按需读取与校验（`readWebSearchField`），环境变量已定义的字段（含显式空字符串）不再被子配置中的错误类型阻断；未覆盖字段仍保持原有类型检查与错误提示。表驱动回归覆盖三字段覆盖成功与未覆盖报错场景。
  - 精简配置回归测试：合并重复的配置路由 / 错误报告 / 优先级用例为表驱动，配置与请求头验证改用共享 `fetchImpl` 替身与共享配置数据，保留真实 HTTP Mock（协议 / SSE / 超时 / 取消）与真实 Pi RPC E2E（环境变量组、纯文件组、匿名 Exa 组）覆盖。
  - 复验结果：`node --test tests/web-search.test.ts` 19/19 通过；`node --test --test-isolation=none tests/*.test.ts` 105/105 通过；`node --test evals/*.test.ts` 11/11 通过；`git diff --check` 无输出（用例数变化来自表驱动合并，原行为覆盖均保留）。
