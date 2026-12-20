# 配置

[文档索引](index.md)

Pi Suite 不需要配置文件即可使用，下面的内容都是可选的。

## 文件与优先级

设置从三层读取，后一层按字段覆盖前一层，因此项目文件只需写要修改的字段。

1. 内置默认值。
2. 用户文件：`<agentDir>/pi-suite.json`（默认 `~/.pi/agent/pi-suite.json`；Pi 的 `PI_CODING_AGENT_DIR` 会改变 `<agentDir>`）。
3. 项目文件：会话工作目录下的 `.pi/pi-suite.json`。不向上级目录或 Git 根目录查找。

文件不存在表示没有覆盖。无效 JSON、未知字段、超出范围的值和读取错误都会报告，本套件不会覆盖这样的文件。

大多数设置在 `/reload` 后生效。从 `/subagents types` 编辑的 agent 类型设置（`agents.types`）对新运行立即生效。

## 用 `/suite` 编辑

`/suite` 打开设置列表，逐项显示有效值、默认值、用户值、项目值和来源。

- 输入文字搜索，↑/↓ 选择，Enter 编辑，Esc 返回。
- 每个字段都可以编辑用户层或项目层，也可以删除某一层的值，让该字段重新继承。
- 布尔和枚举使用选择器；数字、文本和按键使用输入框；包名单、CLI 预设和 agent 类型覆盖以 JSON 编辑。
- 保存时只改写被编辑的字段，使用与本套件其他部分相同的锁和原子写入。

没有 TUI 时，`/suite` 输出有效配置。

### 清理孤儿会话数据

在 `/resume` 删除主会话不会移除单独保存的子会话、Tasks、Jobs、Workflow、Goal 或计划任务文件。当前 Pi 无需重启或添加启动参数，终端空闲时直接运行 `/suite cleanup`。默认在隔离或恢复前，先退出**其他**使用同一存储的 Pi 实例。

- `/suite cleanup` 自动隔离确认的孤儿，扫描前先显示开始提示，不选会话、不二次确认。旧会话的工作目录不存在时会静默跳过，不影响其他工作目录。完成时显示实际隔离项数、文件大小和可恢复批次（如有）；隔离不会释放磁盘空间。被占用的会话即使主文件已被移除，也会静默保留，不影响隔离其他已确认的孤儿。仍有引用或归属不明的数据也不会移动。能识别为非 Suite 格式的任务文件会原样保留。单个 Suite 记录损坏时会报告并保留可能受影响的组，继续处理其他已确认的孤儿。
- `/suite cleanup list` 列出可恢复批次，无需关闭其他实例；`/suite cleanup restore <批次 ID>` 放回关联数据，不覆盖现有文件，也不写入被占用的归属组。主会话若已删除，须从系统回收站或备份另行恢复。清理命令不会永久删除隔离数据。
- 如需保留其他窗口，可在本机存储上一次性启用协调：先退出其他实例，等当前后台执行结算，运行 `/suite cleanup coordinate`，再 `/reload`。之后可重新打开其他窗口，清理仍用 `/suite cleanup`。访问同一存储的 Pi 都必须使用支持协调的 pi-suite 版本；不要在与旧版、未加载插件的 Pi 或其他机器共用的存储上启用。

## 带默认值的完整示例

```json
{
  "commands": { "exit": true },
  "modules": { "ask": true, "tasks": true, "jobs": true, "goal": true, "agents": true },
  "runtime": { "fallbackRetry": true, "retryOnEmptyEnter": false, "openAIResponsesAutoRecovery": false },
  "ui": { "maxRows": 12, "highlightBuiltinCommands": true },
  "ask": { "timeout": 600000, "historyKey": "ctrl+h" },
  "goal": { "display": "status", "disableAutoStop": false },
  "tasks": { "reminders": true },
  "notify": { "enabled": true },
  "agents": {
    "display": "status",
    "maxConcurrent": 10,
    "maxConcurrentForeground": 0,
    "maxDepth": 3,
    "persistSessions": true,
    "mentions": true,
    "scheduling": true,
    "workflows": true,
    "types": {}
  },
  "jobs": {
    "display": "status",
    "detachKey": "ctrl+]",
    "returnKey": "ctrl+g",
    "transferKey": "ctrl+t",
    "agents": {}
  }
}
```

## 字段

### commands 与 modules

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `commands.exit` | `true` | 注册 `/exit`。它先取消正在进行的轮次，再通过 Pi 的正常关闭流程退出，使 job 和 agent 得到清理。Pi 自带的 `/quit` 始终可用。 |
| `modules.ask` | `true` | 启用 `ask_user`。 |
| `modules.tasks` | `true` | 启用任务工具和 `/tasks`。 |
| `modules.jobs` | `true` | 启用 job 工具和 `/jobs`。关闭时，子代理创建的 job 仍可从 `/subagents` 查看。 |
| `modules.goal` | `true` | 启用 `/goal` 和目标工具。 |
| `modules.agents` | `true` | 启用子代理、定时调度、workflow 和 `/subagents`。 |

### runtime

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `runtime.retryOnEmptyEnter` | `false` | 在空编辑器中按 Enter 执行 `/retry`。 |
| `runtime.fallbackRetry` | `true` | 对 Pi 未自动重试的模型请求错误补充重试，见 [模型请求重试](#模型请求重试)。 |
| `runtime.openAIResponsesAutoRecovery` | `false` | 自动从两类 OpenAI Responses 历史错误中恢复，见 [下文](#openai-responses-恢复)。 |

### ui

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `ui.maxRows` | `12` | 空闲 Dock 的最大行数，1–30。不限制 `ask_user`。 |
| `ui.timeZone` | Pi 进程本地时区 | 可选的 IANA 显示时区，如 `Asia/Kathmandu`。Pi 在远程主机或容器中运行时可指定；无效时区会报错。时间显示为 `YYYY-MM-DD HH:mm:ss UTC±HH:mm`，job 输入和监控事件保留毫秒。仅影响显示，cron 仍按 Pi 本地时区运行，两者不同时在规则旁标明运行时区。 |
| `ui.highlightBuiltinCommands` | `true` | 对 Pi 内置 `bash` 和 `powershell` 工具调用中的命令做语法高亮。`false` 保留 Pi 原有的调用显示。job 命令始终高亮。 |

### ask、goal 与 tasks

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `ask.timeout` | `600000` | `ask_user` 的默认空闲超时，单位毫秒，0–2147483647。`0` 表示一直等待。 |
| `ask.historyKey` | `ctrl+h` | 显示问题时打开对话历史的按键。 |
| `goal.display` | `status` | 目标摘要的显示位置：`status`（footer 状态）、`dock` 或 `hidden`。 |
| `goal.disableAutoStop` | `false` | 仅在执行目标时[无限重试失败的模型请求](#模型请求重试)，并关闭连续五轮无工具或工具活动重复时的暂停保护。 |
| `tasks.reminders` | `true` | 连续若干轮未使用任务工具后，在模型的下一次请求中附加简短的任务提醒。 |

### notify

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `notify.enabled` | `true` | Pi 停下来等你操作（回复结束或出现 `ask_user` 表单），且终端窗口已确认在后台时，向终端写入一次响铃字符（BEL）。本地和 SSH 都有效。具体如何提示（声音、任务栏闪烁、标签页标记等）由终端自己的响铃设置决定。 |

只有终端已经上报“失去焦点”时才会提示。Pi Suite 读取终端的焦点上报；若一直没有收到（终端或多路复用器没有转发，例如 tmux 未设置 `set -g focus-events on`），状态保持未知，不提示。

以下情况会提示：

- 一轮回复结束且 Pi 在等你，包括模型请求失败且 Pi 不再重试；
- `ask_user` 的询问表单显示给你时。

以下情况不提示：

- 用 Esc 中断了本次运行；
- Pi 马上会自行开始下一轮，例如重试、压缩或排队的续跑；
- 进行中的目标仍在继续，或在 `goal_wait` 中等待 job 与子代理；模型阻塞在 `wait` 中；
- 子代理向父级提问且由父级自行回答。父级通过 `ask_user` 向你提问时，与其他询问一样提示。

已完成、已暂停或在等用户的目标，与普通回复一样提示。提示只在交互式终端中生效。

### agents

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `agents.display` | `status` | 活动子代理数量的显示位置：`status`、`dock` 或 `hidden`。 |
| `agents.maxConcurrent` | `10` | 后台子代理的最大并发数，超出的运行进入队列等待。 |
| `agents.maxConcurrentForeground` | `0` | 前台子代理的最大并发数，`0` 表示不限。 |
| `agents.maxDepth` | `3` | 包含主会话在内的最大会话层数，`3` 允许两层嵌套。 |
| `agents.persistSessions` | `true` | 默认把顶级子代理会话保存到磁盘。 |
| `agents.defaultModel` | 未设置 | 子代理的默认模型，格式为 `provider/modelId`。 |
| `agents.types` | `{}` | 按类型覆盖 `enabled`、`model` 和 `thinking`，见 [Agent 类型](modules/agents/types-and-models.md#配置覆盖)。 |
| `agents.packageAgents` | 全部 | 加载已安装 Pi 包声明的 agent 类型。`false` 或 `[]` 关闭；包名或来源数组用于选择包。 |
| `agents.mentions` | `true` | 启用编辑器中的 `@handle` 提及和补全。 |
| `agents.scheduling` | `true` | 启用 `agent_start` 的 `schedule` 参数和 Schedules 页面。 |
| `agents.workflows` | `true` | 启用 `agent_workflow` 和 Workflows 页面。 |
| `agents.packageWorkflows` | 全部 | 加载已安装 Pi 包声明的 workflow，取值同 `packageAgents`。 |

### jobs

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `jobs.display` | `status` | 活动 job 数量的显示位置：`status`、`dock` 或 `hidden`。 |
| `jobs.detachKey` | `ctrl+]` | 离开终端视图，job 继续运行。默认值避开 tmux 的 `Ctrl+B` 前缀。 |
| `jobs.returnKey` | `ctrl+g` | 留在终端视图中，把输入交还模型。 |
| `jobs.transferKey` | `ctrl+t` | 离开视图，并把当前屏幕发送给模型。 |
| `jobs.agents` | 内置预设 | `job_start` 的 `agent` 请求使用的 CLI 预设，见 [CLI 预设](modules/jobs/cli-and-hands-free.md#cli-预设)。 |

按键字段使用 Pi 的按键标识，例如 `ctrl+h`、`alt+x` 或 `shift+tab`。

## 模型请求重试

普通对话、Goal 和子代理默认开启补充重试。Pi 能处理的错误（例如 HTTP 502）由 Pi 重试，次数耗尽后默认不再追加一轮。对于 Pi 未识别的模型错误，套件不按语言或错误码筛选，因此认证失败、额度不足或参数错误也可能重试。中止、工具报错和上下文压缩不走这条路径。普通子代理与 Workflow 子代理都在当前运行内重试。

补充重试沿用 Pi `settings.json` 中的 `retry` 设置。等待时间从 `baseDelayMs` 开始，每次翻倍，最多等 `maxAgentDelayMs`，连续失败次数超过 `maxRetries` 时停止补充重试。原生请求失败也计入该次数。错误类型交替时，Pi 可能重新开始原生重试，因此总请求次数可能超过 `1 + maxRetries`。`retry.enabled: false` 或 `maxRetries: 0` 会关闭补充重试。Goal 只在最终失败后暂停。

- 补充退避期间，Esc 取消重试，插话或追加消息会结束等待并交给 Pi 处理。`/retry` 跳过剩余等待，使用已安排的次数。Pi 原生退避由宿主管理。
- 空闲时，`/retry` 可重试当前分支最后一次失败或中止的请求，即使自动重试已关闭。保留工具结果，不重复发送用户消息。直接重试导致当前目标因 `request_failed` 暂停的请求时，会恢复目标自动执行。其他暂停请用 `/goal resume`。
- `runtime.retryOnEmptyEnter` 默认关闭。启用后，空编辑器中的 Enter 与 `/retry` 等效。Dock 选中项和弹窗仍按原方式处理 Enter。请避免同时加载其他注册 `/retry` 或自动重试相同错误的插件。

如要关闭常规补充重试，在 `/suite` 将 `runtime.fallbackRetry` 设为 `false`，然后执行 `/reload`。

**Goal 例外。** 在 `/suite` 或 `pi-suite.json` 中将 `goal.disableAutoStop` 设为 `true`，然后执行 `/reload`。只有主会话在执行目标时才会无限重试失败的模型请求。临时对话和子代理仍按常规策略重试。Pi 原生重试优先。Pi 不重试或达到 `maxRetries` 后，套件继续重试，即使设置了 `retry.enabled: false` 或 `runtime.fallbackRetry: false`。套件按 Pi 的 `baseDelayMs` 和 `maxAgentDelayMs` 指数退避，最短等待 250 毫秒。Esc 可取消重试；`/retry` 可跳过套件的剩余等待，不影响 Pi 原生退避。

**费用风险：** 凭据无效等永久性错误也可能引发无限重试。此设置还会关闭 `no_tools` 和 `repeated_tools` 暂停保护，循环可能持续消耗 token。[其他停止和等待条件](modules/goal.md#暂停与恢复)仍然有效。

## OpenAI Responses 恢复

当请求历史是在其他资源或账号下产生的（例如网关在多个上游账号之间切换），OpenAI Responses 端点可能拒绝该请求。将 `runtime.openAIResponsesAutoRecovery` 设为 `true` 后，本套件处理两种情况：

- **来自其他资源的 item ID**：最终请求因明确的资源、所有权或依赖缺失错误而失败，仅有 HTTP 400 不够。本套件移除失败请求所带历史项的上游 `id`，并让模型继续。正文、加密 reasoning、调用 ID 和工具输出保持不变。
- **无法解密的加密 reasoning**：最终请求因 reasoning 密文无法验证或解密而失败。如果错误中带有截断的密文片段，它必须与失败请求中的 reasoning 匹配。本套件在重放的历史中移除这些 reasoning 项，移除其余历史项的上游 `id`，并让模型继续。消息、调用 ID 和工具输出保持不变。之后新产生的 reasoning 照常重放。
- 只针对 `openai-responses` 模型。
- 只在失败请求的历史可以独立重放时处理。依赖服务端状态的请求（例如带 `previous_response_id`、`item_reference` 项或服务端压缩）不处理。
- 如果失败的响应已经产生内容或工具调用，则不修复历史。限流、认证错误、额度错误、上下文超限和普通 schema 错误也不触发历史修复。[模型请求重试](#模型请求重试)是独立机制。
- 被隔离的 ID 和被移除密文的哈希记录在 `pi-suite:responses-isolation` 会话条目中，另保存 provider、API、模型和 base URL 的哈希，不保存提示文本、密文原文或凭据。原始历史仍保留在磁盘上。

修复之后的重试使用 Pi 自身的重试预算。在请求成功之前，每种修复最多执行一次，因此 ID 修复后紧接着出现的解密错误仍能恢复。

## 用 `/exit` 退出

Pi 忙碌时，`/exit` 先中止当前轮次并等待空闲，再请求 Pi 关闭。Pi 的退出流程会恢复终端，本套件在退出前停止 job、PTY、子代理和 workflow。job 共用 10 秒的停止期限，届时仍无法确认的清理记为 `unconfirmed`，Pi 照常退出。将 `commands.exit` 设为 `false` 并 `/reload` 可移除该命令。
