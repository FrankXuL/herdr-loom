# Offline Mermaid renderer

`beautiful-mermaid.mjs` is a minified, self-contained Node ESM bundle built from the official npm package `beautiful-mermaid@1.1.3`. It contains the package's SVG renderer and its runtime dependencies, `elkjs@0.11.0` and `entities@7.0.1`. `render.mjs` invokes this bundle locally; previews do not fetch packages, fonts, or diagram resources.

The published README lists flowcharts, state diagrams, sequence diagrams, class diagrams, ER diagrams, and XY charts. The GPUI preview stores generated SVGs under the app's `data/wb-file-preview/mermaid/` cache, named by a content and palette hash so reopening the same preview reuses the same files. The local renderer removes only its own generated cache directories older than 30 days or beyond the newest 128 entries; cache paths referenced by a recently displayed preview stay available. Its adapter removes the renderer's Google Fonts import and resolves the renderer's fixed color variables to opaque theme colors for native SVG display.

## Source packages

All tarballs are from `https://registry.npmjs.org/`:

| Package | Version | SHA-512 integrity | License |
| --- | --- | --- | --- |
| `beautiful-mermaid` | `1.1.3` | `sha512-TItrtrAyHp1vwFfFVYauWGrquouk/6SS21Aq3RsxindSYZODcN4xYrPZD6BiZRU+o5mKJzDPz9MUSMvELdylyg==` | MIT |
| `elkjs` | `0.11.0` | `sha512-u4J8h9mwEDaYMqo0RYJpqNMFDoMK7f+pu4GjcV+N8jIC7TRdORgzkfSjTJemhqONFfH6fBI3wpysgWbhgVWIXw==` | EPL-2.0 |
| `entities` | `7.0.1` | `sha512-TWrgLOFUQTH994YUyl1yT4uyavY5nNB5muff+RtWaqNVCAK408b5ZnnbNAUEWLTCpum9w6arT70i1XdQ4UeOPA==` | BSD-2-Clause |

The corresponding license texts are in [`licenses/`](licenses/).

## Rebuild

With Node 20 or newer and npm, install the pinned source packages into a temporary directory; nothing is installed globally or into this repository:

```sh
mkdir -p /tmp/herdr-mermaid-build
npm install --prefix /tmp/herdr-mermaid-build --ignore-scripts --no-save --registry=https://registry.npmjs.org beautiful-mermaid@1.1.3 elkjs@0.11.0 entities@7.0.1 esbuild@0.25.12
printf '%s\n' 'import { renderMermaidSVG } from "beautiful-mermaid";' 'export { renderMermaidSVG };' > /tmp/herdr-mermaid-build/entry.mjs
/tmp/herdr-mermaid-build/node_modules/.bin/esbuild /tmp/herdr-mermaid-build/entry.mjs --bundle --format=esm --platform=node --target=node20 --minify --legal-comments=none --supported:template-literal=false --outfile=runtime/mermaid/beautiful-mermaid.mjs
```

The built renderer has no runtime package lookup; copy the complete `runtime/mermaid/` directory to `mods/wb-file-preview/renderer/` when packaging the mod.
