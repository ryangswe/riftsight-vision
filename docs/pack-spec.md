<!-- SPDX-License-Identifier: Apache-2.0 -->

# TabletopCV Game Pack v1 (`tabletopcv-pack.json`)

A Game Pack v1 bundle lets any TabletopCV runtime (CLI, `@tabletopcv/core`, hosted demo, or Mode A browser extension) load a game's catalog, reference embedding bank, and optional spatial index on top of the shared universal detector and recognizer — **without shipping model weights inside the pack**.

## Design invariants

1. **Flat and self-contained:** Every asset URL/path, byte length, SHA-256 hash, and accept threshold lives directly in `tabletopcv-pack.json`. There is no nested `release.json` indirection, so a client can display every origin (`packOrigins(manifest)`) on an install consent card before fetching a single binary.
2. **Mode separation (zero network fallback for local packs):** Every file reference inside one pack uses either remote HTTPS `url` fields (`catalog.url`, `banks[].url`, optional `banks[].spatialUrl`) **or** local flat relative basenames (`catalog.path`, `banks[].path`, optional `banks[].spatialPath`) — never mixed. Local folder packs never fall back to the network.
3. **No executable or custom model files:** Packs never reference `.onnx` binaries (`FORBIDDEN_ONNX_ASSET`). Mode A packs default strictly to `art: { "mode": "namesOnly" }` with no `details` field.
4. **Hard caps and pre-allocation checks:** Decoded bytes are stream-counted against hard caps (`manifest <= 256 KiB`, `catalog <= 15 MiB`, `bank <= 50 MiB`, `spatial <= 40 MiB`), and SHA-256 + binary headers (`CVBANK\0\x01`, `CVSPAT\0\x01|\x02`) are validated before allocating float arrays.
5. **Safe URLs and HTTPS-only redirects:** Remote asset URLs and `homepage` require `https://` on a public hostname (rejecting `http:`, `javascript:`, `data:`, raw IPv4/IPv6 including integer/hex/octal IPv4 forms, `localhost`, `*.local`, embedded credentials, and path traversal). Redirects (such as Hugging Face `resolve/` `307`/`302` to `us.aws.cdn.hf.co`) must remain HTTPS on safe public hosts and serve `Access-Control-Allow-Origin: *`.
6. **Bounded plain-text stream matchers:** `streamMatchers` accepts at most `10` combined entries across `twitchCategories` and `youtubeTitlePatterns`, each at least `4` characters after NFKC normalization, matched via NFKC + case-fold plain substring search only (zero RegEx, no `priority` field).

## Schema summary (`schemaVersion: 1`)

The canonical Draft 2020-12 JSON Schema lives at `cardvision/pack/pack_schema.json`. Python (`cardvision.pack.schema`) and TypeScript (`@tabletopcv/core` `browser/src/pack.ts`) enforce identical rules and machine-readable error codes.

```json
{
  "schemaVersion": 1,
  "packId": "my-game-en",
  "displayName": "My Game",
  "shortName": "My Game",
  "version": "1.0.0+a1b2c3d4",
  "cardFormat": "standard",
  "languages": ["en"],
  "catalog": {
    "path": "catalog.json",
    "sha256": "<64 lowercase hex>",
    "bytes": 12345,
    "cardCount": 250
  },
  "banks": [
    {
      "modelProfile": "universal-v0.20",
      "recognizerId": "universal-dinov2-s-spatial",
      "dim": 384,
      "path": "bank.bin",
      "sha256": "<64 lowercase hex>",
      "bytes": 192512,
      "spatialPath": "spatial.bin",
      "spatialSha256": "<64 lowercase hex>",
      "spatialBytes": 1152512,
      "acceptTau": 0.56,
      "acceptDelta": 0.05,
      "rotationRetry": true
    }
  ],
  "art": { "mode": "namesOnly" },
  "streamMatchers": {
    "twitchCategories": ["My Game TCG"],
    "youtubeTitlePatterns": ["My Game Deck Profile"]
  },
  "homepage": "https://example.com/my-game-pack",
  "license": "Apache-2.0"
}
```

## CLI commands

Build a portable local pack from a `tabletopcv try` or `release/` folder:

```bash
tabletopcv pack build --release "$WORK/cardvision-try" --out "$WORK/my-game-pack"
```

Build a hosted HTTPS pack ready to upload to object storage, GitHub Releases, or Hugging Face:

```bash
tabletopcv pack build --release "$WORK/cardvision-try" \
  --out "$WORK/my-game-pack-hosted" \
  --base-url https://cdn.example.com/packs/my-game/
```

Verify a local pack folder or live HTTPS pack URL (including CORS `*`, HTTPS redirects, byte caps, and SHA-256):

```bash
tabletopcv pack verify "$WORK/my-game-pack"
tabletopcv pack verify https://cdn.example.com/packs/my-game/tabletopcv-pack.json
```
