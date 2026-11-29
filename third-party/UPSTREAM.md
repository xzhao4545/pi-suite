# 上游来源

下表记录核对过的版本。npm 发布元数据、tarball integrity 和已提供的 gitHead 固定在 [sources.json](./sources.json)；没有 gitHead 或 repository 的来源保持空值，不推测其提交或仓库。

| 包 | 核对版本 | 源仓库 |
| --- | --- | --- |
| pi-ask-user | 0.17.2 | https://github.com/edlsh/pi-ask-user |
| @tintinweb/pi-tasks | 0.9.1 | https://github.com/tintinweb/pi-tasks |
| pi-interactive-shell | 0.18.0 | https://github.com/nicobailon/pi-interactive-shell |
| @narumitw/pi-goal | 0.54.15 | https://github.com/narumiruna/pi-extensions/tree/main/packages/pi-goal |
| @tintinweb/pi-subagents | 0.23.0 | https://github.com/tintinweb/pi-subagents |
| pi-background-jobs | 0.1.3 | npm 发布元数据未提供仓库，以发布包为核对来源 |
| @narumitw/pi-starship（开发验收参考） | 0.65.2 | https://github.com/narumiruna/pi-extensions/tree/main/packages/pi-starship |
| pi-model-manager（协议行为参考，未导入源码） | 0.4.6 | https://github.com/Qihuanxishini/pi-model-manager |

## 模块来源与许可证

以下来源均为 MIT，完整许可证保留在 [licenses/](./licenses/)。导入的源文件在文件头注明原路径与改动；逐文件处置与丢弃项见 [上游导入](../doc/finished/pi-suite/design/upstream-import.md)。

| 模块 | 来源 | 方式 | 许可证 |
| --- | --- | --- | --- |
| ask（src/ask、src/ui） | pi-ask-user 0.17.2 | 以参数与 response/details 契约为来源，交互重构，不串联加载其 UI、设置与旧作用域逻辑 | [pi-ask-user](./licenses/pi-ask-user.txt) |
| goal（src/goal） | @narumitw/pi-goal 0.54.15 | 参考目标工具契约与控制语义，持久目标、运行归属与结算重构 | [pi-goal](./licenses/pi-goal.txt) |
| jobs（src/jobs） | pi-background-jobs 0.1.3、pi-interactive-shell 0.18.0 | 部分源文件导入改造（进程管理、PTY、终端文本、monitor、CLI 预设）；监督与预设按本包工具独立重写 | [pi-background-jobs](./licenses/pi-background-jobs.txt)、[pi-interactive-shell](./licenses/pi-interactive-shell.txt) |
| tasks（src/tasks、src/runtime/json-store.ts） | @tintinweb/pi-tasks 0.9.1 | 导入改造存储、依赖、会话与提醒机制；改为两级 ID 与 version 3 存储 | [pi-tasks](./licenses/pi-tasks.txt) |
| agents（src/agents） | @tintinweb/pi-subagents 0.23.0 | 按职责导入或重构执行层、类型发现、资源加载、@handle、调度、RPC 与 workflow；不保留 git worktree 隔离 | [pi-subagents](./licenses/pi-subagents.txt) |
| 主题（themes/oh-my-pi.json） | Oh My Pi Titanium，固定提交 `602aaee4cd3101c14e6c821a41a200f311896146` | 仅参考配色并按 Pi 1.5.0 主题 schema 映射，不导入其运行时代码 | [oh-my-pi](./licenses/oh-my-pi.txt) |

以下内容为本项目实现，不计作上游源码导入：工具与通知（按本包规范重写）、`skills/` 下的 jobs 与 workflow 技能（独立撰写）、agents 历史发现与父级上下文捕获、jobs 的输出 reader 与 CLI prompt 处理、公共 UI/runtime 框架。

## 仅参考、不导入

- **pi-model-manager 0.4.6**：npm 元数据标明许可证为 **AGPL-3.0-only**（gitHead `ce5e42d688ff67209caa7da286864976e6ed3f84`）。`src/runtime/responses/` 依据公开 Responses 请求协议及 Pi 1.5.0 的宿主机制独立实现，未复制其源码、未将其作为依赖，也不标记为 MIT 导入。
- **oh-my-pi todo 协议**：任务短操作、blocked 语义与状态呈现参考固定提交 `f6d0dd718302126605e8c67a50aaca76062af828`；Dock Tasks 折叠规则参考固定提交 `0ba99d7b351c25478859ace113b24b1aefec07e3` 的 todo HUD。仅参考交互规则，未导入源码。
- **@narumitw/pi-starship 0.65.2**：仅作开发验收依赖，用于验证 footer 与 extension_status 并存，不是运行依赖；其版权保留在安装包 LICENSE/NOTICES。

## 更新方式

取得指定版本的 npm 发布包，与登记的 tarball integrity 对照来源；检查工具契约及公共宿主 API 差异，局部吸收所需改动，更新 sources.json、许可证及本登记，再运行对应契约与宿主检查。来源校验用于确保版权和基线可追踪，不以构建产物哈希代替功能验证。导入新模块时同步记录路径、许可证及重构边界。
