# 任务存储与会话

持久会话的任务文件为 `<cwd>/.pi/tasks/tasks-<sessionId>.json`；未持久化的会话只使用进程内存，reload 复用该会话的清单。没有任务写入的会话不创建任务目录或文件。

## 数据与提交

存储写入 `version: 4`。`generation` 标识清单代次；持久文件尚无代次时，取 `initial:` 加文件路径的 SHA-256，使各进程第一次读取时得到同一值。

| 位置 | 字段 |
| --- | --- |
| 文件 | `version`、`generation`、可选 `resetReason`、`nextId`（下一个组号）、`tasks` |
| 各任务 | `id`、`title`、可选 `description`、`blockedBy`、可选 `owner`（agent ID）、`jobIds`、`createdAt`、`updatedAt` |
| 组 | `nextChild`（下一个子序号）；无 `status` |
| 子任务 | `parentId`、`status`、可选 `blockedReason`；无 `nextChild` |

组进度和反向依赖在[查询时计算](index.md#结构与状态)，不单独存盘。编辑回执也列出未直接编辑但依赖状态发生变化的子任务和受影响的组进度。

读取时校验 JSON、版本、字段和两级结构：ID 须唯一；组号小于 `nextId`；子任务的 ID 前缀须等于 `parentId`，父级须为组，子序号须小于组的 `nextChild`。文件无效时报 `TASK_STORE_INVALID`，保留有效缓存且不覆盖该文件；文件缺失时使用当前内存值。

读取支持版本 2 和 3，均先按对应 schema 校验。版本 2 保留组 ID 和 `nextId`，按创建时间、原数字 ID 给每组子任务分配 `组.序号`，重写 `blockedBy`，设 `nextChild` 为子任务数加一。两种格式均在读取时补上代次，提交时写版本 4。job、agent 和 schedule 历史中的任务 ID 按记录展示；缺 `taskGeneration` 的引用无效。

同一进程中，相同目标键复用 `TaskStore`（任务存储实例），每个实例的读写串行。跨进程锁、Windows 读锁、临时文件、原子替换及取消检查见[公共 JSON 存储](../runtime/index.md#json-存储)。任务锁超时报 `TASK_LOCK_TIMEOUT`（约 5 秒）；编辑在锁内重读并校验代次，整批通过才提交，校验失败或提交前取消时文件和缓存都不变。

`TasksModule` 和查看器注册带错误回调的订阅后才启用目录监听。有效快照变化时刷新订阅；无订阅者时停止监听和刷新计时器。文件事件不持续轮询或调用模型；解析和监听错误通过通知报告。

## 会话边界

删除 Pi 的会话文件不删除独立的任务清单；主会话或持久子会话的孤儿清单可通过[孤儿会话数据维护](../runtime/session-cleanup.md)隔离。

| 操作 | 清单 |
| --- | --- |
| new | 新会话使用独立清单。 |
| resume / reload | 按当前 `cwd` 和会话 ID 复用清单，保留未完成清单的 ID 和代次。 |
| fork，源会话有文件 | 从源会话复制完整快照到独立清单，流程见下文。 |
| fork，源会话仅在内存 | 使用独立清单并通知源任务未复制。不为继承写盘。 |
| 切换 `cwd` | 按新目录定位清单，不向另一工作区的文件写入。 |

持久 fork：

1. 只读打开 `previousSessionFile`（源会话 JSONL），读取第一个非空头，要求 `type: "session"`、`cwd` 和 `id`。按 LF 分行，允许头在 EOF 结束；UTF-8 流保留跨块字符和字符串中的 U+2028/U+2029。不调用可能初始化或修复源文件的 `SessionManager.open`。读取或校验出错时通过通知报告，不向目标写入副本。
2. 按头中的 `cwd` 和 `id` 取得源清单快照，包含 `nextId` 和各组 `nextChild`。即使源任务已逐项删除，计数器仍会复制。
3. 在目标的串行入口和文件锁内重读目标。仅当目标为空、`nextId` 为 1 且仍是初始代次时，`seed`（复制快照的操作）才写入，所以已使用或清空过的目标不会重新播种。目标保留自己的代次；相同数字 ID 也不能混用。后续任务编辑和绑定恢复都不会改写源清单。

读取或校验出错时不报告继承成功。

解除会话绑定时，取消订阅并清除显示计时器；执行引用仍指向启动时捕获的清单。child 和嵌套 child 各自按实际 `cwd`、child 会话 ID 和启动时确定的持久化设置选择私有存储，不依赖 SDK 何时创建会话文件。持久 child 使用 `tasks-<childSessionId>.json`；内存 child 使用 `memory:<绝对cwd>:<childSessionId>` 键。只有目标键相同才复用存储实例；空的私有清单不创建文件。私有清单的订阅和提醒只归该 child。

带 `taskId` 启动的 child 另外捕获直接父级的清单及 `taskGeneration`；顶级 child 的父级清单就是主会话清单。

主会话 reload 或 fork 不改变仍在运行的 child 所引用的父清单和代次。回到原父会话恢复 agent 时，复用其 child 会话 ID、私有清单和原任务引用，并校验任务存在且代次匹配；引用过期时拒绝恢复，不隐式重新分配。没有单独的重新关联机制或额外的存储副本。接口权限和操作见 [child 任务范围](operations.md#child-任务范围)。

## 清空与引用有效性

非空清单的有效状态全部为 `done` 时，同一编辑事务会清空 `tasks`（包括依赖和执行引用），将 `nextId` 重置为 1，并生成新代次。空组不算完成，空清单不会自动清空。本地范围的 `clear` 在同一把锁内替换整份清单，对空清单也会换代次。两种清空分别记录 `resetReason: "completed"` 或 `"clear"`；回执首行是新的 `generation`，`cleared` 给出原因。存储只保留 `resetReason`，不保存任务历史或归档。逐项 `delete` 只删除指定任务并移除指向它的依赖，保留递增计数器，同代次中不复用编号。

以下操作都须携带取得引用时的源代次：按 ID 的 `task_get`/`task_edit`、按组或 `cursor` 翻页、执行启动与关联。

| 错误 | 处理 |
| --- | --- |
| `TASK_GENERATION_REQUIRED` | 引用缺少源代次。先用 `task_list({})` 读取本地清单；分配任务使用分配时的代次。缺少必填参数时，工具参数校验会先拒绝。 |
| `TASK_STALE` | 清单代次不符。重新读取清单并确认是哪个任务，不能把旧执行绑定到重用的 ID。 |

等待锁后才校验写入的代次，所以排队期间发生的清空也会被识别。reload 若遇到进程中没有代次的存储实例，先阻止它接受新读写并等待已接纳事务，再交给当前实例，避免迟到写入命中重用 ID。

绑定恢复时只清空当前清单中已全部完成的数据，不扫描其他会话或工作区，也不改 fork 源。恢复不触发 [Dock 完成反馈](operations.md#常驻摘要)。清空与执行的关系见[执行引用](index.md#执行引用)。

[返回任务索引](index.md)
