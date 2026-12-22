# Custom usage providers (`custom-providers.json`)

`usage-meter` reads one user-local file and turns each entry into a section of
the popover. Nothing in this repository talks to a billing backend: private
credits, organization quotas, and tokens stay on your machine.

```
${HERDR_APP_HOME}/data/usage-meter/custom-providers.json
# default: ~/.config/herdr-app/data/usage-meter/custom-providers.json
```

The file is a JSON array, or an object with a `providers` array. Every entry
needs a unique `id`; set `enabled: false` to keep an entry without loading it.

This page documents the **`command`** type: a program you own prints normalized
JSON on stdout. (An `http` type also exists for declarative JSON endpoints with
env/file header auth and dot-path mapping, see `providers/custom.js`.)

## Minimal command provider

```json
{
  "providers": [
    {
      "id": "myflicker",
      "type": "command",
      "title": "MyFlicker",
      "subtitle": "credits",
      "icon": "mods/chat/icons/providers/myflicker.png",
      "liveMatch": "myflicker",
      "command": "${HOME}/.local/bin/my-credits",
      "args": ["--json"],
      "timeoutMs": 15000
    }
  ]
}
```

- `command`, `args`, and `cwd` support `${HOME}`, `$HOME`, `~`,
  `${HERDR_APP_HOME}`, and `${DATA_DIR}` (the `data/usage-meter` folder).
- `timeoutMs` defaults to `15000`; on timeout the section shows the error and
  keeps its last warm card (see [Transient failures](#transient-failures)).
- `icon` is optional. A provider whose `id` is a bundled brand (`myflicker`,
  `claude`, `codex`, `kiro`, `antigravity`, `kimi`, `amp`, `crush`, `pig`) gets
  that glyph automatically; anything else uses the monochrome relay glyph.
- `liveMatch` ties the section to a running Chat/TUI session so live activity
  lights up the card (`myflicker`, or a trailing `*` prefix match such as
  `myflicker*`). Defaults to `id`.
- `actions` declared here always render (see [Recovery actions](#recovery-actions)).

### Icons

An icon path is rendered in full color (`image()`) when it ends in
`claude.svg`, `codex.svg`, `kiro.svg`, `antigravity.svg`, `kimi.svg`,
`amp.svg`, `crush.svg`, `pig.svg`, or `myflicker.png`, or in
`.png`/`.jpg`/`.jpeg`/`.webp`; any other SVG is tinted with the theme accent
(`svg().text_color()`). The bundled MyFlicker glyph lives at
`mods/chat/icons/providers/myflicker.png`, so a provider with `id: "myflicker"`
(and no `icon`) picks it up, and an explicit `icon` may name that path verbatim.
Either form is accepted:

```json
"icon": "mods/chat/icons/providers/myflicker.png"
"icon": { "kind": "image", "path": "/absolute/or/app-home-relative.svg" }
```

## Output contract

Print one JSON object on stdout. The parser tolerates surrounding log noise
(it falls back to the outermost `{...}`), so a script may log before printing.
A non-zero exit **with** JSON on stdout is still parsed — convenient for
`setupRequired` / `setupExpired`. A non-zero exit without stdout, invalid
JSON, or a timeout becomes a transient error.

```json
{
  "available": true,
  "title": "MyFlicker",
  "subtitle": "credits",
  "badge": "Pro",
  "liveMatch": "myflicker",
  "cards": [
    {
      "title": "you@example.com",
      "badge": "Pro",
      "readAt": "2026-01-01T12:00:00Z",
      "rows": [
        {
          "label": "Credits",
          "rightText": "$12.00 / $20.00",
          "pct": 60,
          "resetsAt": "2026-02-01T00:00:00Z",
          "subText": "monthly"
        }
      ]
    }
  ]
}
```

Field aliases are accepted so common scripts work unchanged:

| Group field | Aliases | Notes |
| --- | --- | --- |
| `cards[]` | `windows[]` (rows), `channels[]` (pills) | arrays of objects |
| `cards[].title` | `user` | defaults to `Account` |
| `cards[].badge` | `plan` | defaults to `Active` |
| `rows[].label` | `name` | `5 hours` / `7 days` are shortened |
| `rows[].rightText` | `rightDetail`, `display` | right-aligned value |
| `rows[].pct` | `remaining` | **remaining** percent, clamped `0..100` |
| `rows[].used` | — | **used** percent; `pct` becomes `100 - used` |
| `rows[].resetsAt` | — | ISO date or epoch ms |
| `rows[].subText` | — | small hint under the label |
| `pills[].label` | `name`, `id` | extra chips on the card |
| `pills[].subText` | `capLabel` | chip detail |

`available: false` hides the section entirely. `badge` and `subtitle` are
optional. Keep `readAt` accurate: the header age label uses the newest card.

## Setup states (missing or expired auth)

When authentication is missing or has expired, return a setup state instead of
numbers — no cards are needed, and the section shows your message with its
recovery buttons:

```json
{
  "available": true,
  "setupRequired": true,
  "setupMessage": "Sign in to your local credits CLI, then refresh.",
  "actions": [
    {
      "id": "copy-login",
      "kind": "copy",
      "label": "Copy login command",
      "text": "my-credits login",
      "copiedLabel": "Copied"
    },
    {
      "id": "open-dashboard",
      "kind": "url",
      "label": "Open usage page",
      "url": "https://example.com/account/usage",
      "primary": true
    }
  ]
}
```

Use `"setupExpired": true` for an expired session; it renders the same drawer
with a blocked (red) border, so a stale state is unmistakable.

### Recovery actions

An action is one of:

| `kind` | Fields | Behavior |
| --- | --- | --- |
| `copy` | `text` | Copies `text` to the clipboard (button shows `copiedLabel`) |
| `url` | `url` | Opens `url`; only `http`/`https` are accepted |
| `paste_token_file` | `command`, `args` | Runs **your config's** program with the clipboard saved to a private `0600` temp file appended as the last argument |

Output (your command's JSON) is untrusted data: it may offer `copy` and `url`
buttons, but a button that runs a program (`paste_token_file`) can only come
from `custom-providers.json`, matched by `id`. Unsafe URLs (for example
`javascript:`) and unknown `kind`s are dropped. Actions declared in the config
but not offered by the output are still shown.

`setupPills` is an optional array (`{ id, label, liveMatch? }`) rendered as
chips next to the message.

## Transient failures

A failed run (non-zero exit without stdout, unparsable JSON, timeout, thrown
exec) yields `available: true`, `error`, and zero cards. `usage-meter` then
keeps the **last warm card** and shows the error in red underneath, so a
temporary network or script failure never erases the quota you were reading.
Setup states are not transient: they intentionally replace the numbers.

To make the failure explicit in your own script, exit non-zero and print
nothing; to keep numbers flowing, always print the same normalized JSON shape.

## Safety and privacy

- Treat this file as local configuration. Do **not** commit private billing
  endpoints, organization domains, SSO scripts, tokens, or credential paths to
  a public repository.
- Prefer passing secrets through `${env:NAME}` / `${file:path#json.path}`
  interpolation (used by the `http` type) or read them inside your own script;
  never inline a token in `command`/`args`.
- `chmod 600` the config and your scripts when they hold credentials.
