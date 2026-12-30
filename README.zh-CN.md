<p align="right"><a href="README.md">English</a></p>

# Herdr Loom

## 在一个 Herdr 窗口里，让 Claude Code、Codex、Antigravity 和 Pi 协同干活。

<p>
  <a href="#支持矩阵">支持矩阵</a> ·
  <a href="#核心场景">核心场景</a> ·
  <a href="#安装">安装</a> ·
  <a href="#快捷键">快捷键</a> ·
  <a href="#自定义">自定义</a> ·
  <a href="RECIPE.md">Recipe</a>
</p>

Herdr Loom 把 [Herdr](https://herdr.dev) 变成一个多项目、多 Agent 工作台：内置原生多 Provider Chat、文件编辑与 Git Diff、项目级搜索、跨工具统一历史和订阅额度监控。

每个 Agent 依然跑你本机已有的 CLI——沿用你自己的登录态、配置、MCP、Skill 和历史会话文件。Loom 不套壳 API，只负责把界面画好，并让多个 Agent 在同一个窗口里配合。

**它不是完整的 IDE。** 如果你大部分代码都手写，继续用你的 IDE；如果你的日常是在几个仓库里同时指挥多个 Coding Agent、受够了在终端、Diff 工具和几个聊天窗口之间来回切换，这正是为你准备的。

![Herdr Loom](preview.png)

## 支持矩阵

| Provider | CLI | 原生 Chat | `@agent` 委托与群聊 | 统一历史 | 额度监控 | 补充能力 |
| --- | --- | :---: | :---: | :---: | :---: | --- |
| **Claude Code** | `claude` | 支持 | 支持 | 支持 | 支持 | 权限模式、思考强度 |
| **Codex** | `codex` | 支持 | 支持 | 支持 | 支持 | 加速档位、后台活动跟踪 |
| **Antigravity** | `agy` | 支持 | 支持 | 支持 | 支持 | Orchestrator（Planner/Executor）、ACP 交互表单、`/skill` 发现 |
| **Pi** | `pi` | 支持 | 支持 | 支持 | 可扩展\* | 原生 RPC 传输 |
| **自定义 ACP** | 任意 ACP CLI | 支持 | 支持 | 可选 | 可扩展\* | 通过统一注册表接入 |

<sub>* 其他自定义额度来源可在本地通过 `usage-meter` 的 `custom-providers.json` 挂载。</sub>

当 Antigravity Chat 运行 **Orchestrator** 模型时，底栏会显示 Planner/Executor 切换芯片与 `/orchestrator` 选择器（通过空闲重载与 Antigravity CLI 配置保持同步），并渲染可读的计划交接与步骤进度卡片。

## 核心场景

### 一个 Primary Chat 里让多个 Agent 分工

**找另一个 Agent 搭把手，不用打断当前思路。** 比如正和 Claude 推演重构方案，直接在同一个输入框敲 `@codex 给这个解析器补一组边界单测`。

- **主线不乱：** Claude 依然作为 **Primary Agent** 掌握这个 **Primary Chat**，Codex 则在 Chat 所属的 **Delegated Session** 里跑后台 **Delegation Run**。
- **上下文显式交接：** 点一下任意回复或完成卡片上的引用按钮，生成 **Quote Chip** 把指定结果带给下一位 Agent，不偷偷拼隐式上下文。
- **卡片内审批与随时提升：** 工具权限直接在卡片上允许/拒绝，点 Peek 看实时输出，觉得值得继续深聊就一键提升为独立 **Primary Chat** 标签页。
- **可选自主委托：** 需要时打开 `Auto`，允许 **Primary Agent** 在每 Chat 配额上限内自己发起后台 **Delegation Run**。

在支持回退的 **Primary Chat** 中输入 `/rewind`，从轮次预览里选目标。也可以悬停自己的消息并点 `Rewind to this turn…`，或从 Chat 菜单选 `Rewind to turn…`。六轮对话中预览第 4 条并确认，会保留前 3 轮、移除第 4 至第 6 轮，并把原第 4 条放回可编辑草稿。修改后手动发送即可继续。工作区文件保持不变。

后端支持时，`/fork` 从指定轮次创建分支。`/clone-session` 复制整段会话。

仅对支持带前文新建 Chat 的后端，无法精确回退时，Loom 会先展示预览，确认后才创建新 Chat。用户手动发送修正内容时，已确认的历史引用只带入一次。若选中首轮，或预览中没有可带入的正文，就不附加历史引用。底层旧记录可能保留。

### 多 Agent 对等 Group Chat

**把两三个 Agent 拉进同一场讨论。** 按 <kbd>⌘</kbd>+<kbd>I</kbd> 新建 **Group Chat**，加入 `claude #1` 和 `codex #1`，先发 `@claude #1 评审这套接口设计`，再发 `@codex #1 查并发和边界问题`。

- **没有单一主角：** 所有 **Group Member** 共享同一份对话正文，用 `@member` 点名触发各自的 **Member Turn**。
- **随时介入：** 支持 Peek 实时旁观、随时中止某次运行，或把任意 **Group Member** 提升为独立 **Primary Chat** 标签页继续。

### 不切应用看完代码、Diff 和全部历史

**Agent 刚改了什么，就在旁边直接看。** 左侧常驻项目栏可拖动项目行调整顺序，Herdr 会保存顺序。原有 <kbd>⌃</kbd>+数字快捷键继续有效。中间可折叠侧栏在「文件 / Git / 历史」间一键切换。

- **合一搜索弹窗：** <kbd>⌘</kbd>+<kbd>P</kbd> 搜文件名（空输入列出最近文件），<kbd>⌘</kbd>+<kbd>⇧</kbd>+<kbd>F</kbd> 全文 grep，<kbd>⌃</kbd>+<kbd>⇧</kbd>+<kbd>F</kbd> 实时搜索；弹窗开着时按另一个快捷键直接切模式，不用关了重开。

![OmniSearch 搜索弹窗](docs/images/omnisearch.png)

- **点路径直达编辑器：** 在 Chat 或终端里点击文件路径，直接在旁边标签页的内置编辑器跳到对应行号；顶栏带分支与 worktree 切换器。
- **文件预览与链接：** 原生 Chat 回复中的普通 HTTP(S) 地址可点击。点击文件树中的文件或 Chat 普通链接即可预览。Markdown 默认以渲染视图打开。点击 **View Source**，即可在同一标签中编辑源码，并沿用内置编辑器的草稿、保存和冲突处理。支持的 Mermaid 图表在本地渲染。不支持的语法或渲染失败时保留源码。`herdr-web-browser` 可用时 HTML 会以完整页面打开。不可用时显示源码，并提供手动打开系统默认浏览器的按钮。带行号的文件链接会打开可编辑源文件并跳到对应行。

![工作台文件侧栏与文档预览](docs/images/workbench-files.png)

![Git 变更面板与分支状态](docs/images/git-panel.png)

- **统一历史（<kbd>⌘</kbd>+<kbd>⇧</kbd>+<kbd>H</kbd>）：** 按当前项目汇总所有受支持 Provider 的历史会话；通过筛选框下拉切换 harness（全部 / 群聊 / 各 Provider），支持关键词搜索、预览、恢复与二次确认删除；重启 Herdr 后自动恢复工作区与会话，后台委托按需懒唤醒。

### 上下文和订阅额度随时可见

**对话快满、额度见底之前一眼知道。**

- **内联上下文条：** 左侧会话列表每一行直接显示内置 Chat 与本地 TUI Agent 的当前上下文占比。
- **Agent 任务与注意力：** Claude Code / Codex 的任务清单直接展开在 Agent 行下（其余显示当前任务与 `2/5` 进度）；idle 行可点圆环标未读并在 Priority 中移到 Done；标题自动跟随会话主题（Antigravity 取会话标题），支持在列表内搜索、切换「全部 Space / 当前 Space」。
- **左下角额度卡：** 点击底栏 `usage-meter` 向上展开各 Provider 剩余额度，不挡主工作区。
- **长输出好读：** 支持从 <kbd>⌘</kbd>+<kbd>I</kbd> 直接 **Split right** 分屏、长工具输出独立滚动槽、可拖拽正文栏宽，以及窗格内 <kbd>⌘</kbd>+<kbd>F</kbd> 查找。

## 安装

环境要求：**macOS**、**Herdr 0.1.18+**、**Node.js 20+**、`hc`，以及至少一个已安装到 `PATH` 的受支持 CLI（`pi`、`claude`、`codex` 或 `agy`）；建议安装 `rg` 用于全文搜索。

### 命令行安装

```sh
git clone https://github.com/FrankXuL/herdr-loom ~/code/herdr-loom
~/code/herdr-loom/scripts/install-quartz.sh
herdr-app do layout.switch '{"name":"herdr-loom"}'
```

### 让 Agent 自动安装（`herdr.dev/layouts`）

把这句话发给 Herdr 里的任意 Agent：

```text
Read ~/.config/herdr-app/AGENTS.md, then add this layout: herdr.dev/layouts/FrankXuL/herdr-loom
```

Herdr Loom 使用 `herdr-loom` 布局 ID（`layouts/herdr-loom.json` / `layout:herdr-loom`）。安装器注册此布局，但不会切换当前布局或改动其他布局。运行上面的命令即可切换到 Herdr Loom。已有的 Herdr Loom 快捷键会保留，用户键位优先于仓库默认值。重装会刷新 Loom 自有模块与离线 Chat 运行时，并仅在缺失时补装共享 `ide-*` 编辑器模块。完整配方见 [`RECIPE.md`](RECIPE.md)，上游声明见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

## 快捷键

配置位于 [`keys.json`](keys.json)（`layout:herdr-loom`、`mod:ide-editor`、`mod:chat`）：

| 快捷键 | 作用 |
| --- | --- |
| <kbd>⌘</kbd>+<kbd>I</kbd> | 打开 Chat 启动器（Primary Chat、Group Chat、右侧分屏） |
| <kbd>⌘</kbd>+<kbd>P</kbd> | 搜文件名（空输入显示最近文件） |
| <kbd>⌘</kbd>+<kbd>⇧</kbd>+<kbd>F</kbd> | 搜文件内容 |
| <kbd>⌃</kbd>+<kbd>⇧</kbd>+<kbd>F</kbd> | 实时工作区 / 会话搜索 |
| <kbd>⌘</kbd>+<kbd>F</kbd> | 在当前 Chat 或编辑器窗格内查找 |
| <kbd>⌘</kbd>+<kbd>⇧</kbd>+<kbd>E</kbd> / <kbd>G</kbd> / <kbd>H</kbd> | 切换侧栏「文件」/「Git」/「历史」 |
| <kbd>⌘</kbd>+<kbd>B</kbd> | 折叠或展开工具侧栏 |
| <kbd>⌘</kbd>+<kbd>⇧</kbd>+<kbd>P</kbd> | 命令面板 |
| <kbd>⌘</kbd>+<kbd>N</kbd> | 从文件夹新建 Space |
| <kbd>⌘</kbd>+<kbd>S</kbd> | 保存当前文件 |
| <kbd>⌘</kbd>+<kbd>⌥</kbd>+<kbd>P</kbd> | 跳到下一个需要关注的 Agent |
| <kbd>⌘</kbd>+<kbd>⌥</kbd>+<kbd>1</kbd>–<kbd>9</kbd> | 跳到 Agent 列表前九个 Agent |
| <kbd>⌘</kbd>+<kbd>⇧</kbd>+<kbd>M</kbd> | 把当前 Agent 标为未读 / 已读 |
| <kbd>⌘</kbd>+<kbd>W</kbd> / <kbd>⌘</kbd>+<kbd>⇧</kbd>+<kbd>W</kbd> | 关闭标签页 / 关闭窗格 |

Chat 内部快捷键（<kbd>Enter</kbd> 插话、<kbd>⌥</kbd>+<kbd>Enter</kbd> 排队追问、<kbd>⇧</kbd>+<kbd>⌘</kbd>+<kbd>M</kbd> 切模型、<kbd>⇧</kbd>+<kbd>⌘</kbd>+<kbd>T</kbd> 思考强度、<kbd>⇧</kbd>+<kbd>⌘</kbd>+<kbd>A</kbd> 权限模式、<kbd>⇧</kbd>+<kbd>⌘</kbd>+<kbd>R</kbd> 恢复会话）见 [`mods/chat/KEYS.md`](mods/chat/KEYS.md)。

## 自定义

- **主题：** 默认使用 VS Code Light Modern / Dark Modern 配对，跟随 Herdr 当前亮暗外观。安装器还会安装可选的 Gruvbox（dark/light、hard/medium/soft）与 Catppuccin（Mocha/Latte）主题，只补充缺失文件并保留已有自定义内容。要成对切换，可在 `~/.config/herdr-app/settings.json` 设置 `"theme": { "light": "herdr-catppuccin-latte", "dark": "herdr-catppuccin" }`（Gruvbox 用 `gruvbox-light` / `gruvbox`），或临时运行 `herdr-app do app.theme '{"name":"gruvbox-medium"}'`。
- **快捷启动器：** 在 `mods/wb-tabs/config.js` 里固定常用标签启动按钮（`claude`、`codex`、shell 或项目入口）。
- **栏宽与键位：** 在 `layouts/herdr-loom.json` 调整 `projects` / `sidebar-panel` / `center` 宽度，或在 `~/.config/herdr-app/keys.json` 覆盖任意快捷键。

## 包含模块

<details>
<summary>展开查看全部模块与运行时目录</summary>

| 模块 / 目录 | 作用 |
| --- | --- |
| `wb-projects` | 左侧常驻项目栏（按 Herdr Space 展示） |
| `wb-tools` | 侧栏顶部的「文件 / Git / 历史」切换标签 |
| `wb-titlebar` | 搜索入口、分支选择器与 worktree 选择器 |
| `wb-tabs`, `wb-home`, `wb-tab-menu` | 标签栏、快捷启动器、未保存关闭提示与行列号显示 |
| `wb-search`, `wb-commands` | OmniSearch 统一搜索弹窗与命令面板 |
| `wb-explorer`, `wb-git` | 文件树与 Git 变更面板 |
| `wb-history` | 跨 Provider 统一历史会话列表（harness 下拉筛选）、预览、恢复与删除 |
| `wb-agents`, `wb-pane` | Agent 列表（上下文条、任务清单、未读标记、搜索 / 范围切换、自动标题）与窗格标题栏 |
| `wb-icons` | Material Icon Theme 文件图标与查表，供文件树、标签页、Git 面板等复用 |
| `wb-session-restore`, `wb-links` | 跨重启状态恢复与可点击文件路径跳转 |
| `usage-meter` | 左下角 Provider 额度弹窗与实时状态 |
| `chat`, `new-chat`, `chat-menu` | 原生 Chat、`@agent` 委托、Group Chat、启动器与终端菜单 |
| `runtime/providers/`, `runtime/herdr-chat/` | 统一 Provider 注册表、历史路径解析、通用 ACP 适配器与离线 Host 运行时 |

共享编辑器底层（缺失时补装）：来自 [herdr-ide](https://github.com/shanto462/herdr-ide)（MIT）的 `ide-editor`、`ide-changes`、`ide-editor-menu`、`ide-outline`、`ide-branches`、`ide-worktrees`、`ide-spaces`、`ide-fileops`、`ide-explorer`。

</details>

## 已知边界

- Herdr 弹窗按内容自适应尺寸，因此 OmniSearch 列表采用固定高度而非铺满窗口。
- 每个 Space 仅显示你打开过的标签页，不常驻 Home 页；旧布局遗留的 Home 标签在存在其他标签时自动关闭。
- Herdr 原生对话框、右键菜单与终端选区样式沿用 Herdr 自身外观。

## 致谢与协议

Loom 原创与适配代码基于 MIT 协议开源，见 [`LICENSE`](LICENSE)。随包上游组件的许可证与声明见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

- [herdr-ide](https://github.com/shanto462/herdr-ide)（MIT）— 编辑器、Diff/历史页、选择器、符号大纲与文件图标
- [herdr-chat](https://github.com/ChmaraX/herdr-chat)（MIT）— `chat`、`new-chat`、`chat-menu` 与 `runtime/herdr-chat` 基础架构
- [herdr-usage-meter](https://github.com/zylbeyondlimits/herdr-usage-meter)（MIT）— `usage-meter` 基础架构
- Herdr 官方自带模块 — `wb-agents` 与 `wb-pane` 原始基座
