# Third-party mod sources

Herdr Loom includes and adapts these upstream Herdr mods. Each mod's upstream MIT license is retained
as `LICENSE` in its folder.

| Component | Upstream source | Base version / commit | Local adaptations | License |
| --- | --- | --- | --- | --- |
| `usage-meter` | [zylbeyondlimits/herdr-usage-meter](https://github.com/zylbeyondlimits/herdr-usage-meter/tree/871e88d6868e1c80e827c315efe9798b70425cf0/mods/usage-meter) | [`871e88d6868e1c80e827c315efe9798b70425cf0`](https://github.com/zylbeyondlimits/herdr-usage-meter/commit/871e88d6868e1c80e827c315efe9798b70425cf0) | Bottom-left sidebar placement, `bottom_left` popover anchor, width clamping | MIT, zylbeyondlimits and Herdr Plugins Contributors |
| `chat`, `new-chat`, `chat-menu`, `runtime/herdr-chat` | [ChmaraX/herdr-chat](https://github.com/ChmaraX/herdr-chat/releases/tag/v0.7.0) | `v0.7.0` | Built into Herdr Loom layout/installer; Herdr Loom width UI, file-link routing, split launcher, Antigravity ACP elicitation & skills support | MIT, ChmaraX |

The offline Mermaid renderer in `mods/wb-file-preview/renderer/` bundles these official npm packages:

| Package | Source | Version | License |
| --- | --- | --- | --- |
| `beautiful-mermaid` | [lukilabs/beautiful-mermaid](https://github.com/lukilabs/beautiful-mermaid) | `1.1.3` | MIT |
| `elkjs` | [kieler/elkjs](https://github.com/kieler/elkjs) | `0.11.0` | EPL-2.0 |
| `entities` | [fb55/entities](https://github.com/fb55/entities) | `7.0.1` | BSD-2-Clause |

Their license texts and npm tarball integrity values are recorded in [`runtime/mermaid/README.md`](runtime/mermaid/README.md) and `runtime/mermaid/licenses/`. The bundled ESM output includes the runtime dependencies; `esbuild` is used only in the documented temporary rebuild step.

`herdr-app check` generates `gpui-kit.d.ts` and `jsconfig.json`; those local build files are not
committed. Bundled shared `ide-*` mods are installed only when missing; Herdr Loom's own mods
(`wb-*`, `usage-meter`) and bundled Chat mods/runtime are refreshed on install.

## VS Code Modern themes

`themes/herdr-vscode-dark-modern.json` and `themes/herdr-vscode-light-modern.json` are copied from [`barnuri/herdr-vscode` at commit `1e5bd0856c16323ac756b9d3d1f311bf6eda662b`](https://github.com/barnuri/herdr-vscode/tree/1e5bd0856c16323ac756b9d3d1f311bf6eda662b/themes). That source derives the Herdr palette from VS Code's Dark Modern and Light Modern themes. The underlying theme data is from the [Microsoft VS Code theme-defaults extension](https://github.com/microsoft/vscode/tree/main/extensions/theme-defaults/themes).

### herdr-vscode theme files

MIT License

Copyright (c) 2026 Dwaipayan Sardar

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Microsoft VS Code theme data

MIT License

Copyright (c) 2015 - present Microsoft Corporation

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Optional themes

`themes/gruvbox.json`, `themes/gruvbox-medium.json`, `themes/gruvbox-soft.json`,
`themes/gruvbox-light.json`, `themes/gruvbox-light-medium.json`, and
`themes/gruvbox-light-soft.json` are copied from
[`Codesmith28/gruvbox-herdr-app`](https://github.com/Codesmith28/gruvbox-herdr-app/tree/main/themes),
derived from `gruvbox_v2.nvim`. They are licensed under Apache-2.0.

`themes/herdr-catppuccin.json` and `themes/herdr-catppuccin-latte.json` are copied from
[`MarcozVD/herdr-layout-catppuccin`](https://github.com/MarcozVD/herdr-layout-catppuccin/tree/main/themes).
The [Catppuccin](https://catppuccin.com) palette is MIT licensed (Copyright (c) 2021 Catppuccin Org).

## File icons

`mods/wb-icons/icons/` and `mods/wb-icons/icons.json` are generated from
[Material Icon Theme](https://github.com/material-extensions/vscode-material-icon-theme) 5.40.0
(MIT License, Copyright (c) 2025 Material Extensions). The lookup rules follow VS Code's
Material Icon Theme matching. The license text is included at
`mods/wb-icons/LICENSE-material-icon-theme.txt`.

## Agents sidebar adaptations

The task-list parsing in `mods/wb-agents/tasks.js` is adapted from
[Herdr Power Tools](https://github.com/stefanoginella/herdr-powertools) `packages/mark-agents-unread`
(Apache-2.0, stefanoginella). The shared title rules in `mods/wb-*/titles.js` follow
[jenthous/herdr-app-auto-tab-titles](https://github.com/jenthous/herdr-app-auto-tab-titles) (MIT)
and Herdr Power Tools' title priority.
