# 待办事项

本目录保存所有未完成的计划与待办。已完成的专项移到 [doc/finished](../finished/index.md)，那里的索引是归档的唯一入口，本文件不重复列出。当前实现见 [doc/current](../current/index.md)。

## 任务索引

- [运行热路径性能](./hot-path-performance.md) — 优先消除 Workflow 对会话分支的重复扫描；按场景优化输出监控、阅读器、补全及 Tasks Dock。
- [孤儿会话数据清理](./session-cascade-cleanup.md) — `/suite cleanup` 自动判断归属和外部引用，将确认的孤儿数据移入可恢复的隔离区。

## 规则

- 每个文件聚焦一个主题或一组强相关的任务。
- 文件名用小写短横线，能看出主题范围。
- 内容写清目标、现状、影响范围、约束、验收方式和相关 current 文档。
- 每个文件末尾有任务列表，用 `[ ]`/`[x]` 标记进度。
- `doc/current` 不维护待办，只记录当前事实与稳定规则。
- 完成后把文件移到 `doc/finished/`，并把形成的稳定事实写入 `doc/current` 对应页面。
