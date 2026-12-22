# 状态与生命周期

## 目标字段

| 字段 | 含义 |
| --- | --- |
| `id`、`revision` | 稳定 ID；目标文本每次修改 `revision` 加 1 |
| `text` | 目标正文，最长 4000 字符 |
| `status` | `active`、`paused` 或 `completed` |
| `automatic` | 是否自动续跑；`active` 时为 true，其余为 false |
| `reason` | 仅 `paused` 有：`kind` 为暂停原因；`previous` 为退出或启动前的原因；`automaticStop` 为自动停跑诊断；`wait` 为暂停时撤销的等待 |
| `waiting`、`resumeAt`、`waitFor` | `goal_wait` 的等待类型（`user` 或 `jobs`）、期限与等待的 ID |
| `budget`、`usedTokens`、`turns` | 可选 token 上限、累计用量、响应次数 |
| `elapsedMs` | 累计有效运行时间 |
| `lastCompactionIssue` | 最近一次压缩异常的时间、类型、取消标记、错误类别与处置结果，仅供诊断 |
| `progress`、`error`、`completedAt` | 完成或阻塞证据、当前错误、完成时间 |

状态矛盾的记录在读取时报错：`active` 必须自动且没有 `reason`，`paused` 必须有 `reason` 且不自动，`completed` 不自动。存储与导入见 [存储](storage.md)。

## 生命周期与界面状态

持久生命周期只有 `active`、`paused`、`completed`。`GoalManager` 另有不持久化的调度状态：`running`、`waiting_user`、`waiting_jobs`、`waiting_host`、`idle`、`detached`（未绑定会话）。

界面只显示四种用户状态：

| 用户状态 | 来源 |
| --- | --- |
| `Running`（进行中） | `active`，正在运行或已安排下一轮 |
| `Waiting`（等待中） | `active`，等待用户、外部工作（`goal_wait`）或宿主（重试、压缩） |
| `Paused`（已暂停） | `paused` |
| `Completed`（已完成） | `completed` |

## 暂停原因与恢复

无论暂停原因，普通消息都只处理当次请求，不恢复目标，也不授予结案权限，见 [本轮权限](#本轮权限)。要继续未完成的目标，用 `/goal resume`；要开始新目标，用 `/goal <目标>`。只有 `request_failed` 允许通过匹配的请求重试恢复。

| 原因（`reason.kind`） | 何时产生 | 恢复方式 |
| --- | --- | --- |
| `manual` | `/goal pause` | 保持暂停，需要 `/goal resume` |
| `budget` | `usedTokens` 达到 `budget` | 保持暂停；先调高预算再 `/goal resume` |
| `shutdown` | 退出 Pi 时目标未完成 | 保持暂停，需要 `/goal resume` |
| `startup` | Pi 冷启动时目标未完成 | 保持暂停，需要 `/goal resume` |
| `historical_stop`、`permission` | 从旧版本记录导入 | 保持暂停，需要 `/goal resume` |
| `blocked` | `goal_blocked` | 处理阻塞后 `/goal resume` |
| `request_failed` | 原生重试与[补充重试](../runtime/index.md#模型请求补充重试)均未继续，最终请求失败 | `/goal resume` 或[重试匹配的失败请求](#失败请求重试) |
| `no_tools`、`repeated_tools` | [自动停跑](context.md#自动停跑) | `/goal resume`，停跑计数清零 |
| `cancelled` | 输入框 Esc，或 `ask_user` 被系统取消 | `/goal resume`；`/goal edit <文本>` 保持暂停 |
| `compaction_failed` | 压缩被取消、手动压缩失败或溢出恢复失败 | `/goal resume` |
| `response_aborted` | 最终模型响应中止，但宿主没有收到取消运行的请求 | `/goal resume` |
| `continuation_interrupted` | 目标未完成且没有等待，宿主最终空闲时既没启动下一轮，也没有排队的目标续跑请求 | `/goal resume` |

`/goal resume` 对任何暂停原因都有效（预算耗尽除外），并清除原因、错误和等待，重置停跑计数。后台通知、`/reload`、树切换和压缩都不会恢复暂停的目标。

### 失败请求重试

同一运行中的原生重试、补充重试与 Responses 修复沿用本轮权限。`goal.disableAutoStop` 默认为 `false`。开启后，仅主会话中持有 `execute` 的目标执行轮对模型请求失败[无限重试](../runtime/index.md#模型请求补充重试)，并跳过 `no_tools`、`repeated_tools` 两种暂停。临时对话和子代理仍用常规重试策略。

该设置不绕过 Esc、暂停、清除、替换、退出、预算、`goal_blocked` 或 `goal_wait`。未能处理的上下文溢出、手动压缩失败、压缩取消或目标存储无效仍会阻止自动续跑。

只有获得 `execute` 的运行最终失败并暂停为 `request_failed`，才可通过 `/retry` 恢复目标。启用 `runtime.retryOnEmptyEnter` 后，空编辑器中的 Enter 走同一路径。

- 在新运行首次生成目标说明前核对会话与分支绑定、失败的 assistant 消息 ID、目标 ID、`revision` 和暂停后的 `control`。仅错误文本相同或目标 ID 相同都不够。切换绑定、编辑、替换、清除目标或更新控制后，迟到的重试不能恢复目标。
- 匹配时清除暂停与错误，更新控制版本，首个重试请求即持有 `execute`，不并行安排续跑。仍受预算约束；重试最终失败时按本次失败重新暂停。
- 重试其他请求或被中止的请求不授予目标权限。通知即使来自目标启动的工作，也不能恢复暂停的目标；通知轮自身重试成功同样不能恢复。

## 本轮权限

每次宿主开始运行（`before_agent_start`）时，`GoalManager` 记录本轮关联的目标 ID、`revision`、控制版本和会话绑定，并决定本轮的 `access`。每次 `agent_start` 更新请求的 AbortSignal，重试更换信号不授予新控制版本的权限。`none` 轮在[显式恢复](context.md#自动续跑请求)后仍保持 `none`，不计入目标用量和响应次数，也不因目标操作而中止。

| `access` | 条件 | 可用的目标工具 |
| --- | --- | --- |
| `execute` | 目标 `active` 且本轮获准执行目标，包括显式恢复后空闲时启动的新运行、满足等待条件后的新运行和匹配的失败请求重试 | `goal_complete`、`goal_blocked`、`goal_wait` |
| `none` | 没有目标；目标暂停或完成后的普通对话、通知等；`goal_wait` 期间的临时对话 | 无 |

`access` 只约束目标工具，不限制普通工具。子代理会话不继承父会话的目标。`none` 轮不得根据历史目标说明推进或完成目标。运行中的 steer 和对 `ask_user` 的回答仍属于当前运行。

目标工具调用时重新核对：目标 ID 与 `revision` 未变、会话绑定未撤销、请求未取消、目标控制没有被更新的 pause/resume/edit/clear 取代。任一不符返回 `STALE_BINDING`。`/goal resume` 递增内部控制计数，旧运行迟到的 aborted 结算因此不能把刚恢复的目标再次暂停。

## 宿主事件

`GoalManager.unattended` 表示 Goal 无需用户操作：目标无故障、`active`、允许自动续跑，且没有在等用户（可以在等任务或宿主）。公共运行时在结算后用它判断是否抑制[终端响铃](../runtime/completion-notifier.md#触发边界)。

| 事件 | 处理 |
| --- | --- |
| 目标执行轮正常结束，目标未完成且没有等待 | 安排下一轮继续 |
| `agent_end` 后原生或补充重试 | 进入 `waiting_host`，等最终结算，不另外安排继续 |
| 目标执行轮按有限重试策略耗尽次数，最终请求失败 | 在 `agent_settled` 时暂停为 `request_failed`，保存最终错误；`agent_before_settle` 只进入 `waiting_host` |
| 手动或自动压缩成功 | 工具循环中恢复计时，由宿主继续；`willRetry` 时等宿主重试。空闲活动目标安排续跑，等待或暂停状态保持不变 |
| 自动阈值压缩失败且没有取消 | 继续使用原上下文，恢复压缩前的调度状态，不另发请求；执行权限、控制版本与自动停跑计数不变 |
| 压缩取消、手动压缩失败或溢出恢复失败 | 暂停为 `compaction_failed`，保留错误类别 |
| 续跑提议未生效 | `agent_start` 确认宿主接管，`agent_settled` 核对最终响应和待投递请求；不重复发送已提交的通知，无法继续时显示具体暂停原因 |
| 目标执行轮中按 Esc | 暂停为 `cancelled`；含 `goal_wait` 已写入但宿主尚未结算的窗口，保存等待信息，撤销期限和唤醒 |
| 临时对话请求失败或取消 | 不暂停目标，不阻止已排队的目标在宿主空闲后独立续跑 |
| `ask_user` 返回 `skipped` | 目标保持 `active`，本轮继续；已有答案不代表同意 |
| `ask_user` 返回 `timed_out` | 目标保持 `active`，自动答案作为推荐方案继续，不代表授权 |
| 目标执行轮的 `ask_user` 返回 `cancelled` | 暂停为 `cancelled`，`reason.wait` 记录等待用户 |
| `goal_wait` | `waiting_jobs`；临时对话保留等待对象与期限。对话期间满足[等待条件](operations.md#模型工具)时，等宿主空闲后由新的 `execute` 运行继续 |
| `/goal pause`、`goal_complete`、预算耗尽 | 暂停或完成；取消待交付的继续请求与等待期限 |
| 退出 Pi（quit） | 未完成目标暂停为 `shutdown`，`previous` 保留原暂停原因；保留错误、进度、用量与耗时 |
| Pi 冷启动 | 未完成目标暂停为 `startup`，不发请求、不安装期限 |
| `/reload`、`/resume`、树切换 | 撤销旧绑定，重新读取同一会话的当前状态；目标不随所选历史回滚 |
| `/new`、`/fork` | 新会话没有目标 |

中止结束的运行（含上表的 Esc 与询问取消）之后，通知可随用户的下一条消息送达，但送达不恢复目标，见 [通知投递](../runtime/index.md#通知投递)。

## 用量、耗时与定时器

- 预算只在设置后生效。目标执行轮的 `message_end` 把宿主报告的 `totalTokens`（含输入、输出与缓存）计入 `usedTokens`，每次响应累加 `turns`。`none` 轮不计量。修改目标文本后，原修订仍在途的响应继续计入，但不能覆盖暂停等已提交的状态。
- `elapsedMs` 用 `performance.now` 累计处于 `running` 的时间。等待、暂停与 Pi 未运行的时间不计入。TUI 中每秒刷新一次显示，刷新不写文件、不发请求。
- 对已在执行且没有等待的目标重复 resume 不会排队新请求。临时对话期间的恢复请求合并为一次独立续跑。
- 自动继续请求使用固定请求 ID `goal:<ID>`，与其他通知合并；宿主已有的继续和待处理消息优先。
- 期限与完成反馈定时器在撤销绑定时取消；回调核对绑定和目标 ID。修改目标文本会取消原目标的 job 等待。完成反馈 5 秒后从状态行清除，目标与证据仍保留。

[返回目标管理](./index.md)
