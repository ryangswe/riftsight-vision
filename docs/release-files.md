<!-- SPDX-License-Identifier: Apache-2.0 -->

# Getting the released weights

The default released weights are the universal zero-shot models of
[v0.20.0](https://github.com/ryangswe/tabletopcv/releases/tag/v0.20.0), release
`universal-v0.20.0` (game-agnostic: no game catalog or bank). Each file's address is
`https://github.com/ryangswe/tabletopcv/releases/download/v0.20.0/` followed by its name:

| File | What it is | SHA-256 |
| --- | --- | --- |
| `universal_dinov2_s_spatial.onnx` | Universal DINOv2-Small dual-output recognizer (`int8w`, 22.3 MB) | `bd3415e78207d38d8144239aa5b9eb445e1c5d124a600b6f62618d4540ed2e06` |
| `yolox_s_quad_v3_960x544-int8w.onnx` | 4-corner quad YOLOX-S detector (`int8w`, 960×544, 9.1 MB) | `ff70a77cf4422baf2eff77f7d927f8315b116185003079d4ed58286451c32f03` |
| `yolox_nano_quad_v3_640x384-fp16w.onnx` | 4-corner quad YOLOX-Nano detector (`fp16w`, 640×384, 1.9 MB) | `6964140bbabac250b97b87d1cd62c488749675505de6a0f70bc63bac09b797ae` |
| `SHA256SUMS` | The three model files' SHA-256, in the form `shasum -c` reads | `f0f937afb7d295690b57ae21661a232715373b8a2e11c46fd956e90cbefc461f` |

**One command.** `cardvision fetch-weights "$HOME/Downloads/cardvision-weights"` (or `tabletopcv fetch-weights ...`) does what the
block below does. It prints what it fetches and from where before the first request, downloads
one file at a time, refuses to keep a file whose size or SHA-256 differs from the pins in
`cardvision/release_assets.py` (the table above) or from `SHA256SUMS`, skips a file that is
already there with the right hash, and confirms all three ONNX files against `SHA256SUMS`. It
leaves a file that differs alone unless you add `--overwrite`. `--list` prints the files, sizes
and addresses without making a request; `--release v0.1.0` fetches the legacy Riftbound bundle
below.

**Download and check them by hand.** This block does the same without `fetch-weights`. It puts
the four files (~33.4 MB) in one folder outside the repository, `cardvision-weights` in your
Downloads folder, checks `SHA256SUMS` against the hash pinned in the table above, and checks
every model file against `SHA256SUMS`. On Linux and in WSL, write `sha256sum` in place of
`shasum -a 256` if `shasum` is missing. (Checked, not run here: it needs the network.) Paste
this into the terminal, from the repository's root:

```
export WEIGHTS="$HOME/Downloads/cardvision-weights"
mkdir -p "$WEIGHTS"
for name in universal_dinov2_s_spatial.onnx yolox_s_quad_v3_960x544-int8w.onnx yolox_nano_quad_v3_640x384-fp16w.onnx SHA256SUMS; do
    curl -fL --proto '=https' -o "$WEIGHTS/$name" "https://github.com/ryangswe/tabletopcv/releases/download/v0.20.0/$name"
done
(cd "$WEIGHTS" && echo "f0f937afb7d295690b57ae21661a232715373b8a2e11c46fd956e90cbefc461f  SHA256SUMS" | shasum -a 256 -c - && shasum -a 256 -c SHA256SUMS)
```

Every file should be reported `OK`. Anything else: delete the folder and download again.

Point `cardvision try` at `$WEIGHTS` and your card images ([Your game](your-game.md)): it builds
a `dinov2_224` binary bank (`bank.bin`), a multi-scale spatial index (`spatial.bin` v2 +
`spatial.json`), and a 4-corner quad `release.json` automatically (pass `--detector-tier quad-nano`
to use the 1.9 MB `yolox_nano_quad_v3_640x384-fp16w.onnx` detector instead of `yolox_s_quad`).

Reading video needs OpenCV, which `requirements-lock.txt` installs. All released weights are
published as ONNX only: no PyTorch checkpoint and no pickle.

## Legacy v0.1.0 (Riftbound-specific bundle)

The original MobileNetV3-Small + AABB YOLOX-Nano weights, Riftbound bank, catalog, and release
document remain pinned as release assets of
[v0.1.0](https://github.com/ryangswe/tabletopcv/releases/tag/v0.1.0), release
`201478a00d6ef6ba`. Fetch them with `cardvision fetch-weights --release v0.1.0 "$WEIGHTS"`. Each
file's address is `https://github.com/ryangswe/tabletopcv/releases/download/v0.1.0/` followed by
its name:

| File | What it is | SHA-256 |
| --- | --- | --- |
| `release.json` | The release document | `5054fc41bc3d85a66d934e494ef9f114a7b27ac08eca0a6328c95750428e0a73` |
| `detector.onnx` | The legacy AABB detector | `dd9dc32b74756d83316bf8347784f09fad69d6f54c55384c1d093cb312727185` |
| `recognizer.onnx` | The legacy MobileNetV3-Small recognizer | `a65ee03103893c39f8a0bbde9b3d18b8540130205df7883c4467b2673c47fd3b` |
| `bank.json` | The Riftbound bank | `8dd173a237a19bcd86c52b3cdb88b54f726e690c1d9e19f1bec6d75e63ce969e` |
| `identity-groups.json` | The Riftbound identity groups | `1c4cf595abc76aa71a338e4ca16344f7a652b8023416d7cd57a1555148cefc61` |
| `catalog.json` | The Riftbound catalog | `75e563c8aa39cda85e6f24b683dbb1311cc7c4c18d809df2808a5f36fbfc855d` |
| `accept.json` | The Riftbound accept rule, for commands that take `--accept` | `b3a3ec47fcfdaafc0923707218eeb056684e5b1407611a6e716c47fdb8b26dc3` |
| `SHA256SUMS` | The other seven files' SHA-256, in the form `shasum -c` reads | `c8e5555b2aa6d11dbd78962e2502eac010ead82804c78233d9f5699f91d5b126` |

**Download and check legacy v0.1.0 by hand:**

```
export WEIGHTS="$HOME/Downloads/cardvision-weights-v0.1.0"
mkdir -p "$WEIGHTS"
for name in release.json detector.onnx recognizer.onnx bank.json identity-groups.json catalog.json accept.json SHA256SUMS; do
    curl -fL --proto '=https' -o "$WEIGHTS/$name" "https://github.com/ryangswe/tabletopcv/releases/download/v0.1.0/$name"
done
(cd "$WEIGHTS" && echo "5054fc41bc3d85a66d934e494ef9f114a7b27ac08eca0a6328c95750428e0a73  release.json" | shasum -a 256 -c - && shasum -a 256 -c SHA256SUMS)
cardvision verify-release "$WEIGHTS/release.json"
```

Every file should be reported `OK`, and the last line should read
`release 201478a00d6ef6ba: ok`, followed by what the release holds.

Then run the legacy Riftbound models on a Riftbound video (not run here: it needs the release
assets):

```
cardvision infer YOUR-VIDEO.mp4 --release "$WEIGHTS/release.json" --annotate "$WEIGHTS/annotated"
```

`--release` checks the release the same way `verify-release` does, and takes the detector,
recognizer, bank, catalog, accept rule and every other setting from it. The separate files
also work (`--detector`, `--recognizer`, `--bank`, `--catalog` and `--accept`), but not
together with `--release`. Nothing needs card art to run a pre-built release: the bank and
card names are enough.

## The binary bank (`bank.bin`)

A bank is a JSON file whose vectors are base64 text. The same bank can also be one binary file,
`bank.bin`, that holds the same half-precision (fp16) bytes without the base64. It is smaller
(this repository's released bank goes from 628,787 to 425,823 bytes), and it is not a text file, which matters where a large text file is refused: a
browser add-on store's linter, for one, refuses any text file over 5 MiB.
`cardvision convert-release` writes it ([commands.md](commands.md#cardvision-convert-release)).
Every reader of a release, in Python and in the browser, takes either form: a file that starts
with the magic below is binary, and any other is JSON. Both forms give the same card ids and
the same vectors, bit for bit, so a release scores the same with either.

Format version 1, byte by byte:

| Bytes | What they hold |
| --- | --- |
| 0 to 5 | `CVBANK` in ASCII |
| 6 | `0x00` |
| 7 | The format version, `0x01` |
| 8 to 11 | H, the length of the header in bytes: an unsigned 32-bit integer, little-endian |
| 12 to 12 + H − 1 | The header: one JSON object, in UTF-8 |
| the rest | entryCount × dim values, each an IEEE 754 half-precision float, little-endian, row by row |

The header is the bank's JSON document with its `entries` list taken out. In the place of
`entries`, among the other keys, it has `cardIds`: the card id of each row, in row order. When
any row records the image it was made from (`artV`), `artVs` follows `cardIds`: one value per
row, the row's `artV` or `null`. Every other key of the document is kept, in order. The values
of row *i* are exactly the bytes that row *i*'s base64 `vec` decodes to.

A reader refuses the whole file, with no fallback, when:
- the magic is wrong, or the format version is not one it knows (it never guesses at a newer
  one);
- the header is not a bank's: `kind` is not `embedding-bank`, `version` or `dim` is not a whole
  number above 0, there is no `preprocessing`, `entryCount` is not the number of `cardIds`;
- the header's `dtype` is not `fp16`, or the header holds an `entries` list;
- `artVs` is present but is not a list with one value per card id, each a string or `null`;
- the file does not end exactly after entryCount × dim values: a short file and a file with
  bytes after the last row are both refused.

A converted release needs cardvision 0.4.0rc2 or later and the browser runtime of the same
version. Older readers refuse it (they report that the bank is not JSON) rather than guess.

**A geometric index must be built against the converted release.** A geometric index
(`build-features`) and its packed form record the SHA-256 of the bank they serve, and
converting changes the bank's SHA-256. An index built against the JSON bank therefore does not
serve the converted release (the browser refuses it): build the index again with `--bank`
naming the converted `bank.bin`, and pack it again.

## Multi-scale spatial index (`spatial.bin`, `CVSPAT\0\x02`)

`cardvision build-spatial --preset dinov2` (or `--scales`) writes a multi-scale binary spatial
index alongside a release. Format version 2 (`CVSPAT\0\x02`) packs each card's quantized patch
scales contiguously (`scale_0[i] || scale_1[i] || ...`) so HTTP 206 Range clients
(`LazyRangeSpatialIndex`) fetch every scale for a candidate card in one request. Format
version 1 (`CVSPAT\0\x01`) stays supported unchanged.

`--write-settings` writes the `spatial.json` that goes with it. The settings sit in four blocks:
`candidates`, `match`, `fusion` and `gate`. A setting anywhere else is ignored and its default
applies, so `cardvision cdn publish-release` refuses such a file, and the loaders (Python and
browser) warn and name the key. A publisher of your own can make the same check with
`cardvision.spatial.spatial_config_problems(document)`, which returns an empty list for a good file.
`publish-release` also refuses settings whose `index.sha256` or `index.bytes` doesn't match the
`spatial.bin` they ship with: write the settings again whenever you rebuild the index.

## 4-corner quad detector output (`13 + C` columns)

Under `detector.arm: "yolox"`, a release may optionally pin a 4-corner quad detector whose
decoded output columns are `cx, cy, w, h, x0, y0, x1, y1, x2, y2, x3, y3, obj, cls_face,
cls_back` (plus optional `cls_hand`) with `nms.polygon: true`. Both Python and `@tabletopcv/core`
apply Polygon NMS (keeping hands separate from card suppression) and pure projective homography
rectification (`warp_quad_rgb` / `warpQuadRgba`) before recognition, leaving existing 2-class
AABB releases untouched. When `"hand"` is in `detector.decode.classes`, `detector.decode` may also
specify an optional per-class `handThreshold` in `(0, 1)`.

## Optional `calibration` metadata block

A `release.json` document may include an optional top-level `calibration` object carrying
calibrated operating points (`tau`, `delta`, `minRawScore`, `handThreshold`). Omitting the block
leaves legacy release hashes unchanged; when `calibration.handThreshold` is present and
`detector.decode.handThreshold` is omitted on a quad release with a `"hand"` class, both Python
and browser runtimes apply it to hand detections automatically.
