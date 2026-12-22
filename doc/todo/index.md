# 待办事项

本目录保存所有未完成的计划与待办。已完成的专项移到 [doc/finished](../finished/index.md)，那里的索引是归档的唯一入口，本文件不重复列出。当前实现见 [doc/current](../current/index.md)。

## 任务索引

- [自动压缩失败时保持 Goal 续跑](goal-threshold-compaction.md)
- [Goal 结算与唤醒中断](goal-settlement.md)

## 规则

- 每个文件聚焦一个主题或一组强相关的任务。
- 文件名用小写短横线，能看出主题范围。
- 内容写清目标、现状、影响范围、约束、验收方式和相关 current 文档。
- 每个文件末尾有任务列表，用 `[ ]`/`[x]` 标记进度。
- `doc/current` 不维护待办，只记录当前事实与稳定规则。
- 完成后把文件移到 `doc/finished/`，并把形成的稳定事实写入 `doc/current` 对应页面。
