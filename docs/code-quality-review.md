# pi-extension 整体代码质量评审

评审基线为 `075aebb`（2026-12-18），运行环境为 Node.js `v24.22.2`。本文为该版本的历史快照，文中带行号的源码链接已固定指向基线提交 `075aebb`；后续实施与验收记录归入[优化文档索引](optimizations/README.md)。

## 1. 结论与优先级

**整体质量中上（工程评审主观评分 8/10），可以继续日常使用，无需全局重构。** 近期建议先修复已完成后台任务持有运行时对象的问题，再合并四份重复的 Pi RPC 测试客户端。完成这两项后，建议暂停专项重构，其余改动随相关功能演进。[阶段 6](phases/README.md) 维持暂缓。

| 优先级 | 建议 | 何时处理 | 粗估规模 | 处理状态 |
| --- | --- | --- | --- | --- |
| P1 | 释放已完成后台任务的运行时引用 | 近期优先修复，显式后台和自动转后台均已复现 | 改动约 50～120 行生产代码，另加回归测试 | 已完成：`12a`（`f7a03bb` 修复 + `181402f` GC 回归与快速退出时序修正） |
| P2 | 合并 E2E 测试的 Pi RPC 客户端 | 建议作为第二项独立改动 | 测试代码净减少约 350～450 行 | 已完成：`12b`（`dc1a27c`） |
| P2 | 集中 Goal 状态转换 | 下次扩展 Goal 或恢复阶段 6 前 | 改动约 30～60 行 | 已完成：`12d`（`2f21a91`） |
| P2 | 分离 Bash 输出缓冲与进程管理 | 下次需要调整输出处理时 | 迁移约 600～900 行，新增逻辑很少 | 已完成：`12c`（`37f15f4`） |
| P3 | 整理 WebSearch 公共逻辑 | 新增搜索后端时 | 调整约 100～150 行 | 已完成：`12e`（`efd6f9b`） |
| P3 | 统一白名单、精简重复保护 | 修改相关模块时顺带处理 | 调整约 30～60 行 | 部分完成：白名单与 TUI 响铃辅助已由 `12d`（`2f21a91`）处理；下列 3 项未采纳 |

规模用于比较改动成本。前三项分别解决资源释放、重复维护和状态一致性问题，可以独立实施。拆分文件无需作为修复资源滞留的前置步骤。

**未采纳的 3 项小项**（见[优化 12](optimizations/12-code-quality-and-maintainability.md) §1.1）：① 不消除 WebSearch 重复参数校验，保留 `runWebSearch`、`runDeepSeekSearch`、`runExaSearch` 各自调用 `validateWebSearchInput`；② 不改动 Promise / 子进程 `settled` / `foregroundSettled` 幂等标记（`bg-task-manager.ts`、`bash-output-buffer.ts`、`subagent.ts`）；③ 不改动 `extensions/lib/web-fetch.ts` 的空响应检查。

**后续补修**：`publishGatePromise` 异常路径已于 `949238d` 补修（显式后台发布路径外层 `try/finally` 释放闸门，同时保留 Abort 分支先释放再 `await cancelWork` 的顺序，避免 `onTaskPublished` 抛异常时 `shutdown()` 挂起）。

## 2. 架构与维护成本

按 TypeScript 物理行统计，含注释和空行。`extensions/` 有 24 个文件、9,173 行，`tests/` 有 14 个文件、13,083 行，`evals/` 排除测试素材 `fixtures/` 后有 6 个文件、4,225 行。评估运行时规模时只计入 `extensions/`。

- **分层与扩展性良好。** [extensions/index.ts:158](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/index.ts#L158) 统一注册模块，`modules/` 负责 Pi 事件与工具编排，`lib/` 提供独立逻辑。业务模块之间没有直接相互导入，新增独立工具或配置项成本较低。项目只有三个直接运行时依赖，已启用严格类型检查。
- **复杂度集中在异步 Bash。** [extensions/lib/bg-task-manager.ts:1166](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1166) 的 `runBash` 长 571 行，共同管理进程、输出、定时器、后台发布和终态通知。它所在的文件与 [extensions/modules/async-bash.ts:510](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/async-bash.ts#L510) 合计 2,621 行，约占生产代码的 29%。后续可将已有的 [extensions/lib/bg-task-manager.ts:369](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L369) 中的 `FullOutputBuffer` 及日志辅助函数移入独立文件，保留现有进程生命周期。
- **跨模块行为的维护成本偏高。** Goal、Bash 和 TUI 共享 [extensions/lib/runtime-state.ts:16](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/runtime-state.ts#L16) 中的状态。修改后台唤醒或任务结束逻辑时，需要同时理解预算扣减、当前分支、任务归属及事件先后顺序。应优先集中重复的状态变更，暂不引入状态机库、事件总线或通用 Widget 管理器。

## 3. P1 实证：后台任务完成后仍持有请求与回调

长驻 Pi 会话需要通过 `/tasks` 和 `bg_task(tail)` 查询历史任务。当前实现把运行中的控制函数和历史查询数据保存在同一个对象里，任务结束后仍能从管理器访问原始请求、环境变量副本、更新回调和取消信号。

### 3.1 引用从哪里来

1. Bash 工具构建环境变量副本，向管理器传入 `env`、`signal` 和 `onUpdate`，见 [extensions/modules/async-bash.ts:558](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/async-bash.ts#L558)。
2. [extensions/lib/bg-task-manager.ts:1593](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1593) 创建包含任务记录、输出缓冲区、取消函数和收尾函数的 `handle`。发布到后台时，[extensions/lib/bg-task-manager.ts:1642](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1642) 将整个 `handle` 写入历史表 `tasks`。
3. [extensions/lib/bg-task-manager.ts:1429](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1429) 在收尾时从 `activeRuns` 删除任务，历史表仍持有 `handle`。即使移除控制函数，[extensions/lib/bg-task-manager.ts:1219](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1219) 传给输出缓冲区的背压、文件打开和写入错误回调仍可保留运行时对象。

### 3.2 复现与对照结果

在独立的 `node --expose-gc` 进程中创建一个长期存活的 `BgTaskManager`，日志写入临时目录。每组执行 20 个真实 Shell 子进程。前台组和显式后台组执行短 `printf` 命令，自动转后台组先 `sleep 0.12`，将 `yieldSeconds` 设为 `0.035`。

每次调用都创建独立请求，在函数作用域外仅用 `WeakRef` 跟踪请求、环境对象、回调、取消信号和回调捕获的标记对象。等待 40 个后台任务全部完成、`activeRuns.size === 0`，跨事件循环多次触发 GC。表中数字为仍然存活的对象数，每一类各有 20 个。

| 执行方式 | 请求 | 环境对象 | 更新回调 | 取消信号 | 回调捕获的标记 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 前台完成 | 0 | 0 | 0 | 0 | 0 |
| 显式后台 | 20 | 20 | 20 | 20 | 20 |
| 自动转后台 | 20 | 20 | 20 | 20 | 20 |

随后只在实验进程内替换历史表条目，保留任务记录和输出缓冲区。移除控制函数后，40 份后台请求仍全部存活。再解除缓冲区的三个运行时回调后，五类对象的存活数均降至 0，抽查历史日志尾部仍能读取。

**实验确认了引用滞留，尚未量化长时间运行时的内存增量。** 对照实验只用于定位原因，尚未验证正式修复在写盘失败、快速退出等路径的行为。

### 3.3 修复边界与验收

- 运行中的任务由 `activeRuns` 持有控制函数。历史表保留任务记录及读取日志所需的数据。输出缓冲区完成关闭后，解除不再需要的运行时回调。
- 保留跨分支历史查询、磁盘读取失败时的有界尾部回退、重复 `kill` 和 `shutdown` 清理语义。无需通过定期删除历史任务来释放运行时引用。
- 参考 [tests/tui-ui.test.ts:1406](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/tui-ui.test.ts#L1406) 的独立进程 GC 测试。管理器和历史记录仍存活时，两条后台路径的请求及回调都应可回收，同时验证 `list`、`tail` 与重复 `kill`。复跑 [tests/bg-task-manager.test.ts:300](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/bg-task-manager.test.ts#L300) 和 [tests/async-bash-e2e.test.ts:25](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/async-bash-e2e.test.ts#L25) 所在测试文件，覆盖日志、竞态与宿主行为。

## 4. P2 重复最多的代码在 E2E 测试

四个文件分别维护了 141～156 行的 `RpcPiClient`，重复实现 Pi 启动、JSONL 解码、请求匹配、事件等待、超时和关闭。

| 客户端位置 | 现有差异 |
| --- | --- |
| [tests/phase1-pi-e2e.test.ts:28](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/phase1-pi-e2e.test.ts#L28) | 事件等待默认 15 秒，关闭 stdin 后等待 `close` |
| [tests/phase2-subagent-e2e.test.ts:26](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/phase2-subagent-e2e.test.ts#L26) | 事件等待默认 30 秒，发送 `SIGTERM` 后等待 `exit` |
| [tests/goal-e2e.test.ts:26](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/goal-e2e.test.ts#L26) | 事件等待默认 20 秒，发送 `SIGTERM` 后等待 `exit` |
| [tests/async-bash-e2e.test.ts:25](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/tests/async-bash-e2e.test.ts#L25) | 事件等待默认 20 秒，除信号关闭外还用 `closeByEof()` 验证关闭 stdin 后的退出行为 |

建议在 `tests/helpers/rpc-pi-client.ts` 集中维护协议处理和相同的消息提取逻辑。保留各组的超时、EOF 与信号关闭方式，业务场景和断言留在各自测试文件中。验收时四组 E2E 均需通过，尤其保留后台任务运行时关闭 stdin 的清理测试。`evals/` 的客户端还负责评测采集，暂时独立维护。

## 5. 随功能演进处理的事项

| 范围 | 发现与建议 |
| --- | --- |
| Goal 状态 | [extensions/modules/goal-mode.ts:398](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/goal-mode.ts#L398) 及同文件第 410、430、515 行重复设置 `running` 并清除两个唤醒标记。沿用 [extensions/lib/goal-state.ts:125](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/goal-state.ts#L125) 的 `stopGoal` 写法，集中进入运行态和预算耗尽时的字段更新，预算扣减、持久化和发消息仍由调用方负责。 |
| TUI 结算 | [extensions/index.ts:223](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/index.ts#L223) 依赖 [extensions/modules/goal-mode.ts:184](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/goal-mode.ts#L184) 写入的英文停止原因，可共享常量。另有 [extensions/index.ts:57](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/index.ts#L57) 的响铃辅助函数仅由测试调用，后续优先验证真实事件处理路径。 |
| WebSearch | [extensions/lib/exa-search.ts:1](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/exa-search.ts#L1) 从 DeepSeek 实现导入通用校验、格式化与限制。[extensions/lib/web-search-router.ts:74](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/web-search-router.ts#L74) 校验后，两个后端还会再次校验。新增后端时可移出公共逻辑，让每条调用路径只校验一次，同时保留直接调用后端时的校验。 |
| 只读工具规则 | [extensions/lib/agent-loader.ts:6](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/agent-loader.ts#L6) 与 [extensions/lib/readonly-guard.ts:7](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/readonly-guard.ts#L7) 分别定义相同的工具名单。统一名单来源，保留加载和实际调用两处检查。 |
| 重复保护 | [extensions/lib/bg-task-manager.ts:694](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L694) 与 [extensions/lib/bg-task-manager.ts:1291](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1291) 的标记仅保护 Promise 重复完成，可精简。[extensions/modules/subagent.ts:364](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/subagent.ts#L364) 的 `settled` 与 `closed` 同步变化，可合并。 |
| WebFetch 控制流 | [extensions/lib/web-fetch.ts:711](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/web-fetch.ts#L711) 在循环结束后再次检查响应是否为空。当前循环只有在赋值后才会正常退出，可随下次修改简化。 |

**应保留的防护**包括 [extensions/lib/web-fetch.ts:662](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/web-fetch.ts#L662) 的逐跳地址校验、[extensions/lib/bg-task-manager.ts:1378](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/bg-task-manager.ts#L1378) 防止重复释放资源的收尾逻辑、[extensions/lib/goal-state.ts:166](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/lib/goal-state.ts#L166) 的分支隔离与唤醒预算保护，以及 [extensions/modules/compact-tools.ts:369](https://github.com/Grosser-Kurfuerst/pi-extension/blob/075aebb24158e7aa6188df7a81757060fb92b3b7/extensions/modules/compact-tools.ts#L369) 的原生 Shell 渲染器定时器清理。删减这些保护会改变可观察行为。

## 6. 本次验证范围

- `npm run typecheck` 通过。额外启用 `--noUnusedLocals --noUnusedParameters` 时，生产代码无相关诊断，测试中发现三个未使用声明（已在 `12b` 清理）。
- `node --test tests/bg-task-manager.test.ts` 通过 11/11，`npm run eval` 通过 11/11。现有后台任务测试覆盖了功能与进程清理，尚未覆盖本次发现的对象滞留。
- 本次单独做了第 3 节的 GC 对照实验，未重跑全量 `npm test`。基线 `075aebb` 相对上次全量验收的 `a7c96fa` 仅修改了优化 10 的文档。
