# openclaw-codeshape

OpenClaw plugin that deterministically formats outbound agent reply prose using the Zig `codeshape` clause-aware layout engine while keeping code blocks, tables, links, and OpenClaw rich-output syntax intact.

## How it works

The plugin registers a single late-priority hook on `reply_payload_sending` (`priority: -100`) so upstream plugins can append annotations before prose is shaped once:

1. **Resolve toggle scope:** `session override > channel config > global config > disabled`. Missing `sessionKey` falls back cleanly to channel and global settings.
2. **Guard edge payloads:** Skips empty/whitespace text, media-only payloads, `textMode: "delta"` preview fragments, voice/TTS payloads (`audioAsVoice`, `[[audio_as_voice]]`, audio-only `spokenText`, `ttsSupplement`), incomplete streamed blocks (unclosed fences or `<details>` tags), malformed UTF-8 / NUL bytes, and payloads over `budgetKiB` (default 256 KiB).
3. **Prevent double-shaping:** `codeshape` is deterministic (`f(x) == f(x)`) but not idempotent (`f(f(x)) != f(x)`). A bounded LRU replay guard keyed by `(runId, kind, sha256(output))` skips retries of already-shaped output.
4. **Segment, mask, shape, restore:**
   - **Verbatim block pass-through:** fenced code blocks (```` ``` ```` / `~~~`, including nested backticks and unclosed fences), indented code blocks, GFM tables, standalone `MEDIA:` lines, `[embed ...]` directives, `[[reply_to_*]]` / `[[audio_as_voice]]` directives, and `<details>` / `<summary>` tag lines.
   - **Blockquotes (`> ...`):** strips quote prefixes, shapes inner content at `max(20, width - 2 * depth)`, and re-prefixes every emitted line with `> `.
   - **Inline masking:** protects inline code spans, bare URLs, Markdown link targets `](url)`, inline `[embed ...]` and `[[...]]` directives, and Slack angle-bracket tokens (`<@U...>`, `<#C...>`, `<https://...>`) with collision-free atomic placeholders before restoring exact bytes.
5. **Fail open:** Any engine error or soft-budget timeout (`softBudgetMs`, default 1500 ms with hard `SIGKILL` process-group cleanup) returns `undefined` so the unshaped reply still delivers, logging metadata-only diagnostics with no message text.

## Scope and limitations

- **Intercepted surfaces:** Logical reply payloads (`final`, `block`, `tool` as configured) dispatched through OpenClaw's `reply_payload_sending` hook on routed channel adapters.
- **Not intercepted:** Provider token deltas, direct out-of-band `message(action=send)` tool calls, and UI-only `chat.inject` notes. Ordinary Control UI / WebChat live streams and `chat.history` coverage depends on host dispatch paths and is not guaranteed by `reply_payload_sending` alone.
- **Block streaming:** When block streaming splits a paragraph across adjacent `block` payloads, each payload is shaped independently. Set `kinds: ["final"]` or disable block streaming for whole-response clause shaping.

## Engine binary discovery

The current release executes the Zig `codeshape` CLI through the `CodeshapeEngine` adapter interface (ready for a drop-in `wasm32-freestanding` engine without changing the pipeline or hook).

Binary lookup order:

1. Plugin config `binaryPath`
2. Environment variable `CODESHAPE_BIN`
3. `codeshape` on `PATH`

## Configuration

Plugin id: `codeshape` (requires OpenClaw `>=2026.12.6` and Node `>=24.22.1`).

```json
{
  "plugins": {
    "entries": {
      "codeshape": {
        "enabled": true,
        "config": {
          "enabled": false,
          "layout": "codeshape",
          "width": 56,
          "kinds": ["final", "block"],
          "channels": {
            "telegram": { "enabled": true, "layout": "codeshape", "width": 48 }
          },
          "softBudgetMs": 1500,
          "budgetKiB": 256
        }
      }
    }
  }
}
```

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | boolean | `false` | Global formatting switch. |
| `layout` | `"plain" \| "clauses" \| "codeshape" \| "calm"` | `"codeshape"` | Clause layout mode passed to `codeshape --layout`. |
| `width` | integer (`20..120`) | `56` | Target prose measure in columns. |
| `kinds` | array of `"final" \| "block" \| "tool"` | `["final", "block"]` | Reply payload kinds eligible for shaping. |
| `channels` | map of channel id → `{ enabled?, layout?, width? }` | `{}` | Per-channel overrides. |
| `binaryPath` | string | *(unset)* | Optional explicit path to the `codeshape` executable. |
| `softBudgetMs` | integer (`100..14000`) | `1500` | Per-payload soft timeout in ms (below OpenClaw's 15 s hook budget). |
| `budgetKiB` | integer (`4..1024`) | `256` | Max UTF-8 payload size in KiB eligible for shaping. |

## Slash command

Per-session overrides are persisted in OpenClaw's session extension store under `pluginExtensions.codeshape.settings` (surviving Gateway restarts and automatically cleaned up on session `reset`, `delete`, or plugin `disable`):

```text
/codeshape status
/codeshape on
/codeshape off
/codeshape reset
/codeshape layout <plain|clauses|codeshape|calm>
/codeshape width <20..120>
```

## Development and testing

Run the full unit, parity, and fake-channel end-to-end test suite with Node 24's built-in test runner:

```bash
CODESHAPE_BIN=/path/to/codeshape npm test
```

If `codeshape` is on `PATH` or built in a sibling `../codeshape-cli/zig-out/bin/codeshape` checkout, plain `npm test` discovers it automatically.

Typecheck and emit compiled JavaScript (for published package artifacts):

```bash
npm run typecheck
npm run build
```
