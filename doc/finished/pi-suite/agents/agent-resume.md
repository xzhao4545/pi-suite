# 子代理手动恢复的模型、统计与换模反馈

目标：同一个 agent 失败后，无论从 `agent_send`、`@handle` 还是查看器发送消息，都能继续原任务，确认下一次使用的模型，并分别查看整个会话与本次执行的消耗。

## 问题与影响范围

- [模型解析](../../../current/agents/models.md)：`manager.ts` 的 `send` 恢复已结束的 agent 时没有传入原始 model 和 thinking。`resolveSettings` 只拿到上轮的 individual 和当前默认配置。启动参数与 individual 分开保存，单独覆盖模型也可能丢失启动时指定的 thinking。`queueAutoResume` 和 workflow 的 `resume` 则保留原选择。
- [执行记录](../../../current/agents/runtime.md)与[进度](../../../current/agents/progress.md)：`createRun` 重置轮数、工具次数和本次输入，`runner.ts` 按 SDK 统计差值记账。Context 要等到首次更新才可见。Dock、Runs 代表行和跟随最新 run 的 Transcript 读取单次执行数据。在持久会话中，离线 Provider 收到的恢复请求仍包含原任务与已完成工具的结果；统计归零本身不能证明历史丢失。
- [交互](../../../current/agents/operations.md)：可写的最新记录用 `c` 能换模，但窄屏可能截掉提示。选择器预选 individual 而非实际模型，已结束记录的 Model 字段只显示历史值。编辑较早 run 不会影响最新 run。`agent_send` 只接受 id 和 message。

## 设计与验收

1. 按字段保留启动时显式指定的模型身份与 thinking，后续单独编辑优先，清除后回到显式选择。未指定的字段可继续按类型与父级解析。持久恢复不依赖内存中的 `Execution.request`，不可用时明确报错。不要直接复制整份旧请求或绕过类型启用、归属与任务检查。
2. 保留独立 runId、历史输入输出、通知和单次计费；agent 视图提供累计用量、工具次数和原任务。上下文占用不是累计消耗，应在恢复后从 SDK 读取当前快照，换模后按实际窗口计算。验证连续恢复、自动重试及内存回收后恢复，不重复计数。
3. 让最新可写记录能明确展示下次模型与 thinking，历史实际值保持不变。验证窄屏可发现入口、两步确认、取消、只换模型和只换 thinking；历史记录的编辑不得误改后继 run。`agent_send` 的 model、thinking 参数只允许用于已结束的 agent，指定字段成为后续的 individual 覆盖。
4. 使用离线 Provider 模拟调用工具后失败，核对恢复请求收到的历史、实际模型和 thinking，不只检查 UI 或记录。覆盖有无持久文件的场景，区分历史确实不可用与统计尚未刷新。

## 验收结论

Pi SDK 离线 Provider 与 TUI 组件测试通过。覆盖调用工具后失败、持久记录回收后恢复、内存会话继续、换模与清除覆盖、原任务与工具结果、上下文快照和累计值。缺失会话文件时不发送请求。类型检查及全量回归通过；未使用线上模型服务。

## 任务

- [x] 手动恢复的选择与持久化
- [x] 会话统计与单次执行展示
- [x] 换模交互与反馈
- [x] 回归验证与文档同步
