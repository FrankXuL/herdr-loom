[English](README.md)

# Herdr Loom

**为 [Herdr](https://herdr.dev) 打造的多项目、多 Agent 原生工作台。**

把项目切换、运行中会话、额度监控、文件与 Git、历史会话以及多 Provider 原生 Chat 收进同一套无分割线圆角界面——专为同时驱动 Pi、Claude Code、Codex 与 Antigravity 而设计。

![macOS](https://img.shields.io/badge/platform-macOS-black?style=flat-square)
![Herdr](https://img.shields.io/badge/Herdr-0.1.18%2B-0f766e?style=flat-square)
![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)

![Herdr Loom](preview.png)

## 快速开始

**环境要求：** macOS、Herdr 0.1.18+、Node.js 20+、`hc`，以及至少一个已安装到 `PATH` 的 Agent CLI（`pi`、`claude`、`codex` 或 `agy`）；建议安装 `rg` 以支持全文检索。

### 命令行一键安装

```sh
git clone https://github.com/FrankXuL/herdr-loom ~/code/herdr-loom
~/code/herdr-loom/scripts/install-quartz.sh
herdr-app do layout.switch '{"name":"quartz"}'
```

### 通过 `herdr.dev/layouts` 让 Agent 自动安装

把下面这句话发给 Herdr 里的任意 Agent：

```text
Read ~/.config/herdr-app/AGENTS.md, then add this layout: herdr.dev/layouts/FrankXuL/herdr-loom
```

> **布局 ID 说明：** 为兼容已有安装与脚本，Herdr Loom 在 Herdr 内部沿用 `quartz` 作为布局标识（`layouts/quartz.json` / `layout:quartz`）。完整布局配方与验收清单见 [`RECIPE.md`](RECIPE.md)。

## 核心亮点

### 原生多 Provider Chat
按 `⌘I` 即可打开原生 Chat（支持在当前窗格右侧 **Split right**），开箱支持 **Pi**、**Claude Code**、**Codex** 与 **Antigravity**，也可通过统一 Provider 注册表与通用 ACP 适配器接入自定义 Agent。界面采用 Monocode 信息层级、受控滚动容器、可点击直达内置编辑器的文件路径、窗格内 `⌘F` 查找，并内置 Codex 加速档位切换与 Antigravity ACP 表单交互、`/skill` 自动发现。

### 两种内置多 Agent 协作模式
- **Primary Chat + `@agent` 后台委托：** 由一位 **Primary Agent** 持续把控主线，消息开头 `@agent` 即可将后台 **Delegation Run** 交给该 Chat 下的 **Delegated Session**。双向上下文用 **Quote Chip** 显式传递，审批按钮直接内嵌在卡片里，随时 Peek 旁观或一键提升为独立 **Primary Chat** 标签页；也可按需开启有预算上限的自主委托。
- **对等 Group Chat：** 创建一个没有 **Primary Agent** 的 **Group Chat**，多个 **Group Member**（`provider #N`）共享对话上下文，用 `@member` 点名推进各自的 **Member Turn**，同样支持 Peek 与提升为独立 **Primary Chat**。

### 项目级检索、统一历史与重启恢复
- **合一 OmniSearch：** `⌘P`（文件名与最近文件）、`⌘⇧F`（正文搜索）、`⌃⇧F`（实时搜索）共用一个按当前项目隔离的弹窗，弹窗打开时按另一快捷键直接切模式，不用反复开关。
- **统一历史面板（`⌘⇧H`）：** 按项目汇总全部受支持 Provider 的历史会话，支持筛选、预览并一键恢复。
- **跨重启恢复：** 重启 Herdr 后自动恢复工作区、标签页与 Chat 委托状态，后台会话按需懒唤醒。

### 上下文与额度一目了然
- **内联上下文进度条：** 左侧会话列表实时显示内置 Chat 与本地 TUI Agent 的上下文占用。
- **左下角额度监控：** 点击底部 `usage-meter` 向上展开各 Provider 额度卡片，不遮挡主工作区。

### 极简圆角多项目布局
- 左侧常驻项目与会话栏、中间可折叠圆角「文件 / Git / 历史」面板、右侧标签栏与编辑/终端/Chat 主区。
- 自带跟随系统浅暗色切换的 `quartz-light` 与 `quartz-dark` 双主题。

## 常用快捷键

完整配置见 [`keys.json`](keys.json)（`layout:quartz`、`mod:ide-editor`、`mod:chat`）：

| 快捷键 | 作用 |
| --- | --- |
| `⌘I` | 打开 Chat 启动器（Primary Chat、Group Chat、右侧分屏） |
| `⌘P` / `⌘⇧F` / `⌃⇧F` | OmniSearch：搜文件名 / 搜正文 / 实时搜索 |
| `⌘F` | 在当前 Chat 或编辑器窗格内查找 |
| `⌘⇧E` / `⌘⇧G` / `⌘⇧H` | 切换侧栏到「文件」/「Git」/「历史」 |
| `⌘B` | 折叠或展开工具侧栏 |
| `⌘⇧P` | 打开命令面板 |
| `⌘N` | 打开文件夹作为新 Space |
| `⌘S` | 保存当前文件 |
| `⌘W` / `⌘⇧W` | 关闭当前标签页 / 关闭当前窗格 |

Chat 内部快捷键（`Enter` 实时插话、`⌥Enter` 排队追问、`⇧⌘M` 切模型、`⇧⌘T` 切思考强度、`⇧⌘A` 切权限模式、`⇧⌘R` 恢复会话等）详见 [`mods/chat/KEYS.md`](mods/chat/KEYS.md)。

## 自定义配置

- **主题：** 默认启用 `quartz-light` / `quartz-dark`，切换其他 Herdr 主题也不会破坏圆角与间距。
- **标签栏快捷按钮：** 在 `mods/wb-tabs/config.js` 中固定常用启动命令（如 `claude`、`codex`、终端）与常用项目入口。
- **栏宽与按键：** 在 `layouts/quartz.json` 调整 `projects` / `sidebar-panel` / `center` 宽度；自定义按键写在 `~/.config/herdr-app/keys.json` 中，重复执行安装脚本会自动保留。

## 包含模块

重装时会刷新 Loom 自有模块与离线 Chat 运行时；共享 `ide-*` 编辑器模块仅在缺失时补装，绝不覆盖已有本地副本。

<details>
<summary>展开查看全部模块与运行时目录</summary>

| 模块 / 目录 | 用途 |
| --- | --- |
| `wb-projects` | 左侧常驻项目栏（按 Herdr Space 展示） |
| `wb-tools` | 侧栏顶部的「文件 / Git / 历史」切换标签 |
| `wb-titlebar` | 顶部搜索入口、Git 分支选择器与 worktree 选择器 |
| `wb-tabs`, `wb-home`, `wb-tab-menu` | 标签栏、快捷启动器、未保存文件关闭保护与当前行列号 |
| `wb-search`, `wb-commands` | OmniSearch 统一搜索弹窗与命令面板 |
| `wb-explorer`, `wb-git` | 圆角文件树与 Git 变更面板 |
| `wb-history` | 跨 Provider 统一历史会话列表、预览与恢复 |
| `wb-agents`, `wb-pane` | 含内联上下文条的会话列表与圆角窗格标题栏 |
| `wb-session-restore`, `wb-links` | 跨重启状态恢复与可点击文件路径跳转 |
| `usage-meter` | 左下角 Provider 额度卡片与实时活跃状态 |
| `chat`, `new-chat`, `chat-menu` | 原生多 Provider Chat、`@agent` 委托、Group Chat、启动器与终端菜单 |
| `runtime/providers/`, `runtime/herdr-chat/` | 统一 Provider 注册表、历史路径解析、通用 ACP 适配器与离线 Host 运行时 |

底层编辑器基础模块（缺失时补装）：来自 [herdr-ide](https://github.com/shanto462/herdr-ide)（MIT）的 `ide-editor`、`ide-changes`、`ide-editor-menu`、`ide-outline`、`ide-branches`、`ide-worktrees`、`ide-spaces`、`ide-fileops`、`ide-explorer`。

</details>

## 已知边界

- Herdr 弹窗按内容自适应尺寸，因此 OmniSearch 结果列表使用固定高度而非铺满窗口。
- 每个 Space 只显示你打开的标签页，不常驻 Home 页；其他布局遗留的 Home 标签会在存在其他标签时自动关闭。
- Herdr 原生对话框、右键菜单与终端选区保持 Herdr 自身样式。

## 致谢与协议

Loom 原创与适配代码基于 MIT 协议开源，详见 [`LICENSE`](LICENSE)；随包附带的上游组件均保留原始 MIT 声明，详见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

- [herdr-ide](https://github.com/shanto462/herdr-ide)（MIT）— `ide-*` 编辑器、Diff/历史页、选择器、符号大纲与文件图标。
- [herdr-chat](https://github.com/ChmaraX/herdr-chat)（MIT）— `chat`、`new-chat`、`chat-menu` 与 `runtime/herdr-chat` 基础架构。
- [herdr-usage-meter](https://github.com/zylbeyondlimits/herdr-usage-meter)（MIT）— `usage-meter` 基础架构。
- Herdr 官方内置模块 — `wb-agents` 与 `wb-pane` 原始基座。
