# Pi 1.11 子代理跨会话运行时

[待办索引](index.md) · [父运行时桥接](../current/agents/models.md) · [执行与记录](../current/agents/runtime.md) · [宿主验收](../current/validation.md#官方宿主与支持范围)

## 目标与原因

保持子代理、工作流和任务在父会话切换后的执行能力及原会话归属。Pi 1.11.0 的 `AgentSessionRuntime.apply` 在替换模型运行时时调用旧对象的 `dispose()`，后者中止运行时生命周期。`src/agents/models.ts` 和 `runner.ts` 仍把从原父会话捕获的对象交给子代理。已发出的请求可能完成，但排队启动、工具后的下一次请求或工作流的下一步可能因 `This operation was aborted` 失败。单独 `/reload` 与更换会话不同。

## 约束与验收

- 评估宿主支持的运行时生命周期管理方式；若不能安全跨会话持有，优先评估宿主提供的切换前控制，明确提示受影响的工作。不得覆盖宿主 `dispose()`、复用已释放对象、静默更换模型或切换到新会话的身份。保持当前最低版本基线。
- 使用官方 1.8.0 与 1.11.0，覆盖单独 reload、new、fork、切换原会话、退出；核对排队和执行中的子代理、工作流后续步骤、父子任务写入隔离和结果只投递一次。重点复验 `tests/agents/workflow-host.test.ts` 与 `tests/tasks/agents.test.ts` 的跨会话用例。

## 任务

- [ ] 确认宿主支持的生命周期方案并适配父子运行时边界。
- [ ] 完成跨版本与跨会话验收，同步已验证范围和中英文安装说明。
