# Third-party mod sources

Quartz includes and adapts these upstream Herdr mods. Each mod's upstream MIT license is retained
as `LICENSE` in its folder.

| Component | Upstream source | Base version / commit | Local adaptations | License |
| --- | --- | --- | --- | --- |
| `usage-meter` | [zylbeyondlimits/herdr-usage-meter](https://github.com/zylbeyondlimits/herdr-usage-meter/tree/871e88d6868e1c80e827c315efe9798b70425cf0/mods/usage-meter) | [`871e88d6868e1c80e827c315efe9798b70425cf0`](https://github.com/zylbeyondlimits/herdr-usage-meter/commit/871e88d6868e1c80e827c315efe9798b70425cf0) | Bottom-left sidebar placement, `bottom_left` popover anchor, width clamping | MIT, zylbeyondlimits and Herdr Plugins Contributors |
| `chat`, `new-chat`, `chat-menu`, `runtime/herdr-chat` | [ChmaraX/herdr-chat](https://github.com/ChmaraX/herdr-chat/releases/tag/v0.7.0) | `v0.7.0` | Built into Quartz layout/installer; Quartz width UI, file-link routing, split launcher, Antigravity ACP elicitation & skills support | MIT, ChmaraX |

The offline Mermaid renderer in `mods/wb-file-preview/renderer/` bundles these official npm packages:

| Package | Source | Version | License |
| --- | --- | --- | --- |
| `beautiful-mermaid` | [lukilabs/beautiful-mermaid](https://github.com/lukilabs/beautiful-mermaid) | `1.1.3` | MIT |
| `elkjs` | [kieler/elkjs](https://github.com/kieler/elkjs) | `0.11.0` | EPL-2.0 |
| `entities` | [fb55/entities](https://github.com/fb55/entities) | `7.0.1` | BSD-2-Clause |

Their license texts and npm tarball integrity values are recorded in [`runtime/mermaid/README.md`](runtime/mermaid/README.md) and `runtime/mermaid/licenses/`. The bundled ESM output includes the runtime dependencies; `esbuild` is used only in the documented temporary rebuild step.

`herdr-app check` generates `gpui-kit.d.ts` and `jsconfig.json`; those local build files are not
committed. Bundled shared `ide-*` mods are installed only when missing; Quartz's own mods
(`wb-*`, `usage-meter`) and bundled Chat mods/runtime are refreshed on install.
