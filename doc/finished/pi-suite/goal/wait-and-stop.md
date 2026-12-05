# 中止后等待用户与 Goal 等待修正

已实施，typecheck 与全量测试 287/287 通过。当前规则见 [通知投递](../../../current/runtime/index.md#通知投递)、[goal_wait](../../../current/goal/operations.md) 与 [请求与续跑](../../../current/goal/context.md#自动续跑请求)。

## 目标

- **中止后等待用户**：按 Esc 或其他方式中止运行后，所有模块已排队和之后到达的通知都不再唤醒模型，随用户的下一条消息一起送达。这条规则在 `/reload` 和重启后保持。直接子代理提问是例外，仍会唤醒模型。`/goal resume` 解除等待。
- **`goal_wait` 任一结束即恢复**：`waitFor` 中任一对象结算就恢复目标。以前要等所有对象都结算，先完成的子代理结果会一直排队，直到最慢的那个结束。
- **运行中 `/goal resume` 权限一致**：当前运行在开始时是 `complete`，用户中途执行 `/goal resume` 后，这次运行原地升级为 `execute`。以前这次运行一直保持 `complete`，压缩补发的说明却写 `execute`，模型调用 `goal_wait` 会收到自相矛盾的 NOT_RUNNING 报错。

## 实现要点

- 等待状态由共享 `Notifications` 统一实现，取代原先只在 jobs 中生效的 Esc 静默规则，也取代 Goal 准入中针对询问取消的暂缓规则。状态以 custom entry `pi-suite:await-user` 记录在当前分支。
- 压缩补发与工具权限都使用当前运行的实际权限。NOT_RUNNING 只在目标确实没有运行时出现。

## 验收

- 契约测试覆盖：已排队和之后到达的通知在中止后不唤醒模型，提问照常唤醒，下一条用户消息携带整批通知，重新绑定后恢复等待，`/goal resume` 解除等待；两个对象中一个结算即恢复；运行中 resume 后，同一次运行在阈值压缩后调用 `goal_wait` 成功，且不会额外发起续跑。
- 实际 CLI 未做手动验收。
