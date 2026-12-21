[English](README.md)

# Herdr Loom

一个面向 [Herdr](https://herdr.dev) 的多项目、多 Agent 原生工作台套件：最左侧常驻项目列表、运行中会话与底栏配额监控；中间圆角侧栏统一切换「文件」「Git」「历史」；主工作区将终端、文件编辑器、Diff 与内置多 Provider 原生 Chat（支持 `@agent` 委托、Quote Chip 与对等 Group Chat）整合在同一套无分割线圆角界面中。

> 为兼容已有安装与脚本，Herdr Loom 仍使用 `quartz` 作为底层布局标识（`layouts/quartz.json` / `layout:quartz`）。

![Herdr Loom](preview.png)

```text
┌──────────────────────────────────────────────────────────────────────┐
│                   ⌕  Search files in <project>…  ⌘P        master ▾  │
├─────────────┬──────────────────┬─────────────────────────────────────┤
│ PROJECTS    │ 文件   Git  历史  │  Chat   main.js   terminal     + ▾  │
│ ● api       │                  ├─────────────────────────────────────┤
│   web       │  文件树 /         │                                     │
│   infra     │  Git 变更 /       │   Primary Chat（@agent、Quote Chip）│
│             │  统一历史会话     │   Group Chat、终端、编辑器或 Diff    │
│ Agents      │                  │                                     │
│   ~ context │                  │                                     │
│ Usage       │                  │                         Ln 12, Col 3│
└─────────────┴──────────────────┴─────────────────────────────────────┘
```

## 核心能力

- **原生多 Provider Chat**：内置 `herdr-chat`（位于 `mods/chat`、`mods/new-chat`、`mods/chat-menu`、`runtime/herdr-chat/`），开箱支持 **Pi**、**Claude Code**、**Codex** 与 **Antigravity**，并可通过统一 Provider 注册表（`runtime/providers/builtin.json`）与通用 ACP 适配器（`runtime/herdr-chat/host/acp-adapter.js`）扩展自定义 ACP Provider。包含 Monocode 阅读层级、受控滚动容器、可拖拽宽度手柄、可点击文件链接（`wb-links`）、`⌘I` 启动器 **Split right**、Codex fast service tier、Antigravity ACP elicitation 与 `/skill` 发现，以及窗格内 `⌘F` 查找。
- **Primary Chat `@agent` 委托、Quote Chip 与可选自主委托**：在消息开头输入 `@agent`，即可在不交出 **Primary Agent** 会话所有权的前提下，把后台 **Delegation Run** 启动到新建或已有的 **Delegated Session**。双向上下文通过 **Quote Chip** 显式传递，支持卡片内联 Allow/Deny 审批、Peek 实时查看、一键提升为独立 **Primary Chat** 标签页，以及 Sidecar 持久化与重启后按需懒恢复。主动开启自主委托后，**Primary Agent** 可在每 Chat 配额预算内通过本地委托桥发起后台 **Delegation Run**。
- **对等 Group Chat**：创建没有 **Primary Agent** 的 **Group Chat**，由多个对等 **Group Member**（`provider #N`）共享对话正文，并通过 `@member` 执行定向 **Member Turn**；支持 Peek 查看与一键提升为独立 **Primary Chat** 标签页。
- **统一历史面板、OmniSearch 与会话恢复**：
  - `wb-history`（`⌘⇧H`）按项目浏览、筛选、预览并恢复受支持 Provider 的历史会话。
  - `wb-search` 将文件名检索（`⌘P`，空输入显示当前项目最近文件）、全文 grep（`⌘⇧F`）与实时搜索（`⌃⇧F`）合并进同一个按项目隔离的弹窗；弹窗开启时按另一搜索快捷键会直接切换模式而非关闭。
  - `wb-session-restore` 支持跨重启恢复工作区与会话状态。
- **配额监控与可观测性**：左下角 `usage-meter` 向上弹出（`bottom_left`）展示各 Provider 额度；`wb-agents` 为内置 Chat 与本地 TUI Agent 提供内联上下文进度条，并配合 Chat Token 遥测与 Codex 后台活动可观测性。
- **极简圆角工作台框架**：常驻项目栏（`wb-projects`）、顶部工具切换条（`文件` / `Git` / `历史`）、标签栏末尾的行列号指示（`wb-tabs`），以及无多余分割线的 `quartz-light` / `quartz-dark` 双主题。

## 安装

环境要求：macOS、Herdr 0.1.18+、Node.js 20+、`hc`，以及至少一个已安装到 `PATH` 的受支持 Agent CLI（`pi`、`claude`、`codex` 或 `agy`）；建议安装 `rg` 以获得完整全文搜索能力。

### 脚本安装

```sh
git clone https://github.com/FrankXuL/herdr-loom ~/code/herdr-loom
~/code/herdr-loom/scripts/install-quartz.sh

herdr-app do layout.switch '{"name":"quartz"}'   # 切换到 Herdr Loom（quartz 布局）
```

### 通过 `herdr.dev/layouts` 引导 Agent 安装

```text
Read ~/.config/herdr-app/AGENTS.md, then add this layout: herdr.dev/layouts/FrankXuL/herdr-loom
```

完整布局规格与验收步骤见 [`RECIPE.md`](RECIPE.md)。

安装脚本会将 Loom 自有的 `wb-*` 模块、适配版 `usage-meter`、内置 Chat 模块（`chat`、`new-chat`、`chat-menu`）、离线 Host 运行时（`runtime/herdr-chat`）、统一 Provider 注册表（`runtime/providers`）、布局、明暗双主题以及 `layout:quartz` 快捷键安装到 `~/.config/herdr-app`。重装时会刷新 Loom 模块与 Chat 运行时；来自 [herdr-ide](https://github.com/shanto462/herdr-ide)（MIT）的共享 `ide-*` 编辑器模块仅在缺失时补装。详见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

## 快捷键

位于 [`keys.json`](keys.json)（`layout:quartz`、`mod:ide-editor`、`mod:chat`）：

| 快捷键 | 作用 |
| --- | --- |
| `⌘P` | 按文件名搜索 |
| `⌘⇧F` | 按文件内容搜索 |
| `⌃⇧F` | 实时工作区 / 会话搜索 |
| `⌘F` | 在当前 Chat 或编辑器窗格内查找 |
| `⌘⇧E` / `⌘⇧G` / `⌘⇧H` | 切换侧栏「文件」/「Git」/「历史」 |
| `⌘B` | 折叠或展开工具侧栏 |
| `⌘⇧P` | 打开命令面板 |
| `⌘N` | 从文件夹新建 Space |
| `⌘S` | 保存当前文件 |
| `⌘I` | 打开内置 Chat 启动器 |

Chat 内部快捷键（`Enter` steer、`⌥Enter` follow-up、`⇧⌘M` 切模型、`⇧⌘T` 切思考强度、`⇧⌘A` 切权限模式、`⇧⌘R` 恢复会话等）见 [`mods/chat/KEYS.md`](mods/chat/KEYS.md)。

## 包含模块

| 模块 / 目录 | 用途 |
| --- | --- |
| `wb-projects` | 左侧常驻项目栏（按 Herdr Space 展示） |
| `wb-tools` | 侧栏顶部的「文件 / Git / 历史」切换标签 |
| `wb-titlebar` | 顶部搜索框、分支选择器与 worktree 选择器 |
| `wb-tabs` | 标签栏（含自定义快捷启动器与当前文件行列号） |
| `wb-search` | OmniSearch 统一搜索弹窗（文件名、正文、实时搜索、替换） |
| `wb-commands` | 命令面板 |
| `wb-explorer`, `wb-git` | 圆角风格文件树与 Git 变更面板 |
| `wb-history` | 统一多 Provider 历史会话列表、预览与恢复 |
| `wb-agents`, `wb-pane` | 含内联上下文进度条的会话列表与圆角窗格标题栏 |
| `wb-session-restore`, `wb-links` | 跨重启会话恢复与可点击文件路径跳转 |
| `usage-meter` | 左下角 Provider 配额卡片与实时活跃状态 |
| `chat`, `new-chat`, `chat-menu` | 原生多 Provider Chat 界面、`@agent` 委托、Group Chat、启动器（`⌘I`）与终端菜单 |
| `runtime/providers/`, `runtime/herdr-chat/` | 统一 Provider 注册表、历史路径解析、通用 ACP 适配器与 Host 运行时 |

底层编辑器、对比/提交历史页、分支/worktree 选择器、符号大纲与文件图标由 `ide-editor`、`ide-changes`、`ide-editor-menu`、`ide-outline`、`ide-branches`、`ide-worktrees`、`ide-spaces`、`ide-fileops`、`ide-explorer` 提供。

## 主题与自定义

- **主题**：`themes/quartz-light.json` 与 `themes/quartz-dark.json` 自动跟随系统外观；在 Herdr 设置中切换其他主题同样不会破坏圆角与间距。
- **标签栏启动器**：可在 `mods/wb-tabs/config.js` 配置常用标签快捷按钮（如 `claude`、`codex`、终端）和常用项目快捷入口。
- **栏宽与按键**：可在 `layouts/quartz.json` 调整 `projects` / `sidebar-panel` / `center` 宽度，或将 `keys.json` 里的任意按键复制到个人配置中覆盖。

## 说明与限制

- Herdr 中的弹窗按内容自适应尺寸，因此搜索列表采用固定高度而非铺满窗口。
- 每个 Space 仅展示你打开过的标签页：不包含 Home 页，旧布局遗留的 Home 标签会在切换到该布局时自动关闭（但不会关闭 Space 的最后一个标签）。
- Herdr 原生对话框、右键菜单与终端选区样式仍沿用 Herdr 自身外观。

## 致谢与协议

Loom 原创与适配代码基于 MIT 协议开源，详见 [`LICENSE`](LICENSE)；随包附带的上游模块均在各自目录保留原始 MIT 声明，详见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

- `ide-*` 编辑器、Git 页面、选择器、大纲与文件图标：来自 [herdr-ide](https://github.com/shanto462/herdr-ide)（MIT）。
- `chat`、`new-chat`、`chat-menu`、`runtime/herdr-chat`：基于 [herdr-chat](https://github.com/ChmaraX/herdr-chat)（MIT）适配。
- `usage-meter`：基于 [herdr-usage-meter](https://github.com/zylbeyondlimits/herdr-usage-meter)（MIT）适配。
- `wb-agents` 与 `wb-pane`：基于 Herdr 自带模块复制并扩展内联上下文条与 Chat 路由支持。
