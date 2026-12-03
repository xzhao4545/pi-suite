# 待办事项

本目录保存所有未完成的计划与待办。已完成的专项移到 [doc/finished](../finished/index.md)，那里的索引是归档的唯一入口，本文件不重复列出。当前实现见 [doc/current](../current/index.md)。

## 任务索引

- [Dock 显示修正](./dock-display.md) — 运行时间每秒刷新与单位显示、token 紧凑显示、Agents 行显示模型；Tasks 分区按组 ID 排序并只展开焦点组。
- [回复结束提示](./notify-reminder.md) — 窗口在后台时，回复结束或 `ask_user` 等待用户，写一次 BEL，具体如何提示由终端决定；终端焦点上报、Goal 续跑与 Esc 中断的抑制规则。
- [Jobs / Subagents 列表与主界面性能](./list-performance.md) — 拆分常驻事件刷新、历史加载和可见行绘制，降低聊天流式输出、输入和大列表的延迟。

## 规则

- 每个文件聚焦一个主题或一组强相关的任务。
- 文件名用小写短横线，能看出主题范围。
- 内容写清目标、现状、影响范围、约束、验收方式和相关 current 文档。
- 每个文件末尾有任务列表，用 `[ ]`/`[x]` 标记进度。
- `doc/current` 不维护待办，只记录当前事实与稳定规则。
- 完成后把文件移到 `doc/finished/`，并把形成的稳定事实写入 `doc/current` 对应页面。
