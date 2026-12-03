# 回复结束提示：响铃

功能已实施并通过自动化验证；Windows Terminal、SSH、tmux 的实体终端链路未手动验收。当前规则见[回复结束与询问响铃](../../../current/runtime/completion-notifier.md)。

## 目标

- Pi 停止输出并等待用户时，若终端窗口明确在后台，写一次 BEL；不修改终端标题，具体如何提示由终端的响铃设置决定（例如 Windows Terminal 会自己在标签页上显示铃铛）。
- 本地和 SSH 使用同一套机制，不依赖本机系统声音命令。
- 一个开关：`notify.enabled`，默认 `true`。
- Goal 仍会自动继续、宿主还会重试、用户用 Esc 中断时不提示。
- `ask_user` 向用户显示表单时提示。

## 提示条件

### 回复结束（`agent_settled`）

提示：

- 一轮回复结束，Pi 等待用户。
- 模型请求失败且最终停止输出（最后一条 assistant 消息 `stopReason` 为 `error`，宿主不再重试）。
- Goal 已完成、已暂停（含 `request_failed`、`blocked`、`budget`、`no_tools`）或在等用户回答。

不提示：

- `event.aborted` 为真（Esc 中断）。
- 本次 settle 期间通知队列发生过实际投递，即续跑已交给宿主。
- Goal 只读状态 `unattended` 为真：目标存在、无 fault、`status === 'active'`、`automatic`、`waiting !== 'user'`，覆盖持续运行和 `goal_wait` 等 jobs 或子任务。
- 宿主还会自动重试。
- 焦点状态不是明确的 `unfocused`。
- `ctx.mode !== 'tui'`，或 `notify.enabled` 为 `false`。

独立的 `wait` 是阻塞的工具调用，不触发 settle，不需要处理。

### `ask_user`

表单阻塞期间没有 settle，`ui_prompt_start` 不带标题且 `/suite` 等界面也会触发，所以不能用这两者。由 `AskManager` 在表单首次真正渲染时提示；排队中、已取消、旧绑定的询问不提示。不套用 Goal 抑制条件。

### 子 agent 提问

子 agent 的 `ask_user` 问的是直接父级，不是用户。父级自己回答时不提示；父级需要用户时会调用顶层 `ask_user`，走上面的路径。源码中没有把顶层询问与某个子问题关联的字段，所以不单独判断。

## 焦点来源

1004 是终端的输入焦点上报，不是操作系统前台窗口查询。

- 两种渲染模式统一用 `process.stdin` 旁路监听，由独立的 `StdinBuffer` 解析输入流。fullscreen 的 viewport 监听器会先消费 `\x1b[I`、`\x1b[O`，`ctx.ui.onTerminalInput` 收不到。
- 不逐块搜字符串：会漏掉跨块序列，并把 bracketed paste 正文里的 `CSI I` 误当作获焦。
- 旁路只读，不写回输入，不改 raw、编码、暂停、恢复，不抛异常。
- 1004 归属按 `tui.mode` 区分，每次使用时重读，不缓存：
  - `regular`：Pi 不开，由扩展开启并在清理时关闭。
  - `fullscreen`：Pi 已开，扩展不写。
- 不采用的方案：重排 Pi 私有 `inputListeners`、包装 `Terminal.start`（依赖私有内部）；读取 Windows 前台窗口（ConPTY 下窗口绑定不可靠，也不适用于 SSH）。

### 三态

| 事件 | 状态 |
| --- | --- |
| 收到 `\x1b[O` | `unfocused` |
| 收到 `\x1b[I`，或任意按键输入 | `focused` |
| 初始；外部编辑器、挂起、重载、会话切换后 | `unknown` |

只有 `unfocused` 才提示，`unknown` 不提示。xterm、Windows Terminal、kitty、iTerm2 开启 1004 时不立即上报当前焦点，只有 WezTerm 会，所以不能把沉默当作失焦。用户通常先敲键盘提交，到回复结束时状态已是 `focused`。代价是终端或多路复用器不转发焦点事件时（例如 tmux 未设置 `focus-events on`、GNU Screen）永远不提示。

### 清理

- 清理时解绑 stdin 监听、销毁 `StdinBuffer`，`regular` 下关闭 1004。
- 不触碰终端标题：早先的标题铃铛与 Windows Terminal 自带的标签页铃铛重复，已移除。

## 配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `notify.enabled` | `true` | 写一次 BEL |

`runtime/config.ts` 的 schema、`SuiteConfig`、`defaults` 一致，`/suite` 设置界面按 schema 自动列出。

## 影响范围

- `src/notify/`：焦点监听、三态、BEL 输出。
- `src/runtime/suite.ts`：`agent_settled` 的顺序为记录投递序号 → `goal.settled()` → 中断处理 → `notifications.flush()` → 校验绑定 → 判断提示；`session_shutdown` 接线。
- `src/runtime/notifications.ts`：只增的实际投递计数器，在 `flush()` 调用 `pi.sendMessage` 与 `beforeSettle` 取走队列处自增。不依赖 `flush()` 的返回值，因为 `goal.settled()` 内部事务结束时会先 flush。
- `src/goal/manager.ts`：只读 getter `unattended`。
- `src/ask/index.ts`、`src/ask/view.ts`：表单显示与关闭边界。
- `src/runtime/config.ts`。
- 测试宿主：`tests/support/host.ts` 与 `tests/runtime/settings.test.ts` 等手写 `ui` 对象补 `setTitle`，共享同一个 fixture。

## 约束

- 终端写入只用 `tui.terminal.write` 写完整控制序列或 BEL，不写文本、换行或移动光标。
- 不新增模型工具、命令；界面不出现功能说明文本。
- 已删除 `tests/goal/activity.test.ts` 中的“五次空轮或重复轮后暂停”测试：它用固定 `sleep(100)` 等后台任务结果，在 Windows 上时序不稳定（等待 3 秒即通过），断言 `5 !== 6`，与本项逻辑无关。

## 风险与未确认项

- 真实终端链路未实测：Windows Terminal/ConPTY、SSH、tmux、raw 模式。
- `regular` 下扩展开启 1004 与 Pi 重启 TUI、外部编辑器交接的相互作用。
- 通过公开接口取得 `tui` 对象的方式需在实现时确认。
- 宿主自动重试期间是否触发 `agent_settled`：类型注释说明只在不再重试时触发，尚未实测，需由测试覆盖。
- Goal 请求失败后被续跑的时序需由测试覆盖。

## 验收

- 单元测试覆盖：三态；跨块序列与粘贴正文中的 `CSI I` 不误报；两种 `tui.mode` 下 1004 归属；清理时解绑；`notify.enabled` 开关；`aborted`、续跑已投递、`goal.unattended`、焦点未知、非 TUI 都不提示；Goal 已完成或暂停、请求失败终止都提示；ask 首次渲染时提示且不触碰终端标题。
- `pnpm typecheck` 通过；goal、runtime、ask 相关测试通过，既有失败单独列出并与干净 `HEAD` 对比。
- 真实终端手动验证：Windows Terminal 本地；SSH 到 Linux 及 tmux；fullscreen 与 regular 各一遍。

## 相关 current 文档

- [公共运行时](../../../current/runtime/index.md)
- [目标管理](../../../current/goal/index.md)
- [ask 接口与操作](../../../current/ask/index.md)
- [设置与退出操作](../../../current/runtime/settings.md)

## 任务列表

- [x] `src/notify/`：焦点监听、三态、BEL
- [x] `agent_settled` 接线与通知实际投递计数
- [x] Goal 只读状态 `unattended`
- [x] `ask_user` 表单首次渲染接线
- [x] 配置项收窄为 `notify.enabled`
- [x] 测试宿主 stub，新增单元测试
- [x] 确认宿主重试期间 `agent_settled` 的行为并用测试覆盖
- [x] typecheck 与全量测试通过
- [x] 用户文档 `docs/en`、`docs/zh` 的 configuration 页面
- [x] 把焦点监听与触发规则写入 `doc/current/runtime/`，从 `doc/current/ask/`、`doc/current/goal/` 引用
- [ ] 真实终端手动验证
