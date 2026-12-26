<!-- SPDX-License-Identifier: Apache-2.0 -->

# Live broadcast & OBS card scanner (`@tabletopcv/core`)

Minimal TypeScript starter for live OBS browser sources, co-stream producer tools, and "Newly
Seen Cards" suggestion rails using `CardAppearanceScanner`:

- Debounced `appear` / `update` / `disappear` events (`confirmFrames`, `confirmWindowSec`,
  `disappearAfterSec`) backed by `TileMadGate` (skips static scenes) and `CropDiffCache` (skips
  re-embedding unchanged cards).
- Soft decklist prior (`allowlistMode: "boost"`, default `allowlistBoost: 0.06`) — boosts known
  decklist cards under glare or partial occlusion while still recognizing sideboard, token, or
  unexpected off-list cards.
- `excludeRects` in normalized `[0..1]` coordinates to mask facecams, scorebugs, and your own
  card call-out overlay (preventing self-detection feedback loops).
- Operator suppression (`suppress(cardId)`) and live decklist updates (`setAllowlist`).

## Use it

```bash
npm install @tabletopcv/core
```

Import `createBroadcastScanner` from `scanner.ts` into your OBS browser source, Electron/web
desk, or Web Worker, push frames from a `<video>` capture (`getDisplayMedia` / WebRTC / capture
card) at 1–2 Hz, and render `step.suggestions` or `onEvent` notifications.

`scanner.ts` is typechecked by `browser/test/pack-core.test.ts` against the packed
`@tabletopcv/core` tarball on every CI run.
