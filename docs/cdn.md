<!-- SPDX-License-Identifier: Apache-2.0 -->

# A host of your own: `cardvision cdn`

A browser extension built on this runtime can read a small settings file, card pictures and
newer releases from a host of its own. `cardvision cdn` publishes them there and checks what is
served, driven by one file of the product's, `cdn/cdn.config.json`. The extension's side of the
contract is [remote-releases.md](remote-releases.md).

**Experimental.** The command and its config file may change in a minor release
([stability.md](stability.md#experimental)).

The host is a Cloudflare bucket served from a domain of the product's own, such as
`https://cdn.example.org`. Uploads go through the bucket's S3 API; every check reads the
public address over HTTPS, as an extension would. Host only card pictures you have the right
to serve ([extension.md](extension.md#card-pictures)).

## Install

Publishing needs `boto3`, the `cdn` extra, and cardvision 0.5.0 or later (earlier versions have
no `cdn` command):

```
python -m pip install "cardvision[cdn]>=0.5.0"
```

In a checkout of the toolkit, `python -m pip install -e ".[cdn]"` does the same.

`plan --offline`, `verify`, `verify-geo` and `verify-release-live` need no extra. The checks that
start the runtime need Node and the product's vendored `verify-release.mjs`
([extension.md](extension.md#the-maintenance-kit)).

## Set up a host of your own

Once, about 30 minutes, by the product's maintainer:

1. **An account of the product's own,** under an email you would be willing to hand over, not
   linked to another project's account.
2. **A domain in that account,** with a neutral name. Pictures and the settings file are
   served from `cdn.<domain>`.
3. **A bucket** in the account's object storage. Leave its development public URL disabled, and
   connect `cdn.<domain>` as the bucket's custom domain.
4. **A CORS policy** on the bucket, so that the extension and the video sites' pages can read
   the settings file:

   ```json
   [{"AllowedOrigins": ["*"], "AllowedMethods": ["GET", "HEAD"], "AllowedHeaders": ["*"], "MaxAgeSeconds": 3600}]
   ```

5. **An API token** with object read and write on that one bucket only. Note its access key
   id, its secret access key and the account id.
6. **An environment file** on your machine, outside every repository or ignored by git (below).
   Never paste its values into a chat or an issue.
7. **Network Error Logging off** for the zone, or its `NEL` and `Report-To` headers removed by a
   response header rule. Otherwise every viewer's browser sends error reports to a third
   party. `verify` fails while the headers are there.

Handing the product over later means making the new maintainer an administrator of the account.
Whoever owns the domain owns the settings file, and so where pictures come from.

## The environment

Every name starts with the product's `envPrefix` (`EXAMPLECDN` below). The tool reads only
these, from the environment or from `--env-file FILE` (other lines of the file are ignored):

| Variable | Holds |
| --- | --- |
| `EXAMPLECDN_R2_ACCOUNT_ID` | the account id, 32 lowercase hex characters |
| `EXAMPLECDN_R2_ACCESS_KEY_ID` | the token's access key id, 32 hex characters |
| `EXAMPLECDN_R2_SECRET_ACCESS_KEY` | the token's secret access key, 64 hex characters |
| `EXAMPLECDN_BUCKET` | the bucket's name only |
| `EXAMPLECDN_PUBLIC_BASE` | the public address, `https://` and the host only, with no path, for example `https://cdn.example.org`. The extension reads its files at the host's root, so a path is refused. |
| `EXAMPLECDN_EXTENSION_IDS` | the extension ids (store and unpacked), comma-separated; `verify-release-live` checks CORS for each |

What each command needs ("the credentials" are the first four rows of the table: the account
id, the two keys and the bucket):

| Command | Needs |
| --- | --- |
| `plan --offline` | nothing; it checks the settings file's `primary` against `_PUBLIC_BASE` when that is set |
| `verify`, `verify-geo` | `_PUBLIC_BASE` |
| `verify-release-live` | `_PUBLIC_BASE` and `_EXTENSION_IDS` |
| `plan`, `publish`, `publish-geo` | the credentials and `_PUBLIC_BASE` |
| `publish --config` with a pointer that is not the live one | the credentials, `_PUBLIC_BASE` and `_EXTENSION_IDS` |
| `publish-release` | the credentials, `_PUBLIC_BASE` and `_EXTENSION_IDS` |

A dry run needs what the run itself needs, so it fails where the run would. A value in the
wrong format is refused with its length, never its value.

## cdn.config.json

The product's file, at `<product repository>/cdn/cdn.config.json`. Paths in it are relative to
the repository's root, the file's grandparent. `--cdn-config FILE` names another one; by default
it is `cdn/cdn.config.json` under the current folder.

```json
{
  "schemaVersion": 1,
  "product": "examplegame",
  "envPrefix": "EXAMPLECDN",
  "forbiddenWords": ["otherproject"],
  "settings": {"obsoleteCardLink": false},
  "dataFiles": {},
  "pages": [],
  "geometric": false
}
```

**Required keys.** Each of these differs between products and turns a check on, so a key left
out would turn a check off silently. The tool refuses a file that lacks one; an explicit `[]`,
`{}` or `false` is fine.

| Key | Meaning |
| --- | --- |
| `schemaVersion` | exactly `1` |
| `product` | lowercase letters, digits and `-`; the log prefix and the default user agent, `<product>-cdn-verify/1` |
| `envPrefix` | capital letters and digits, for example `EXAMPLECDN` ([the environment](#the-environment)) |
| `forbiddenWords` | lowercase names of other projects. A bucket, a public base or a template that holds one is refused. |
| `dataFiles` | the data files the settings file may name ([below](#data-files-and-pages)); `{}` for none |
| `pages` | the HTML pages served at the host's root, by file name; `[]` for none |
| `geometric` | `true` turns on the geometric stage: `publish-geo`, `verify-geo`, `publish-release --geometric` and a pointer's `geometric` block. With `false`, a pointer that carries `geometric` is refused. |
| `settings.obsoleteCardLink` | `true` checks a `cardLink` field that old extension builds required: absent or malformed, a warning; pointing at another project, refused |

**Optional keys,** with their defaults:

| Key | Default |
| --- | --- |
| `userAgent` | `<product>-cdn-verify/1`, sent with every HTTPS check |
| `art.prefix`, `art.indexKey` | `art/`, `art/index.json` |
| `art.cacheControl`, `art.maxImageBytes` | `public, max-age=86400`, `5242880` |
| `art.derived` | none; [smaller pictures made from the art](#derived-art-sets) |
| `settings.placeholders` | `["{art}", "{file}", "{cardId}", "{printedId}"]`; a product that adds `{sourceFile}` may not use it in `primary` |
| `settings.corsOrigin` | `https://www.youtube.com`, the origin `verify` asks CORS for |
| `releases.legalDir` | `release-legal` |
| `releases.runtimes` | `cdn/RUNTIMES.json`, [the runtime table](#the-runtime-table) |
| `releases.bundledDocument` | `dist/release/release.json`, the release the current build bundles |
| `runtime.dir`, `runtime.verifyScript` | `vendor/cardvision-browser`, `node/verify-release.mjs` |
| `runtime.userAgent` | `<product>-cdn-verify/1`, passed to the script as `--user-agent`, whatever the top-level `userAgent`; `false` passes none |

An unknown key is refused: a misspelled switch must not publish with a default. Nothing in the
file can weaken a check. `primary` is always under `<public base>/<art prefix>`, a release
document is read up to 262144 bytes, the extension's limit, and release folders are always under
`vision/releases/`, where the extension looks for them; a `releases.prefix` key is refused.

### Data files and pages

A data file is a JSON file that the settings file names by `{path, sha256}`, under the data
file's own key:

```json
"dataFiles": {"details": {"prefix": "data/", "namePattern": "details-<sha8>.json", "schemaVersion": 1,
                          "requiredObjectKeys": ["cards"], "maxBytes": 33554432}}
```

Its name holds the first 8 hex digits of its own SHA-256 (`<sha8>`), so every change is a new
name and a file is never replaced in place. It must be a JSON object with that `schemaVersion`
and an object under each required key. It is served immutable.

A page is a plain HTML document of at most 1 MB with no script, published at the host's root
with `--page FILE` (one of `pages`).

### The runtime table

`cdn/RUNTIMES.json` lists every extension version that reads a pointer: the ONNX Runtime it
runs and the release it bundles. Add a row with each store release:

```json
{
  "1.2.0": {"ortWeb": "1.29.0",
            "bundledRelease": {"id": "0123456789abcdef", "detectorSha256": "<64 hex>", "recognizerSha256": "<64 hex>"}}
}
```

`publish-release` refuses a release that a version its pointer would reach could not load
(another ONNX Runtime major.minor): raise `--min-version`, or ship the release bundled first.

## The commands

Each takes `--cdn-config FILE` and `--env-file FILE`.

### plan and publish

```
cardvision cdn plan --offline --catalog catalog.json --images IMAGES
cardvision cdn publish --env-file .env --catalog catalog.json --images IMAGES --config config.json --dry-run
cardvision cdn publish --env-file .env --catalog catalog.json --images IMAGES --config config.json
cardvision cdn verify --env-file .env
```

- `plan --offline` needs no credentials and treats the host as empty: every art path is a
  clean relative path to a JPEG, PNG or WebP under `--images`, at most `art.maxImageBytes`,
  whose bytes are an image. The content type comes from the bytes, not the name.
- `plan`, and `publish --dry-run`, compare with the live `art/index.json` and list what is new
  and changed. Nothing is written.
- `publish` writes, in this order: the new and changed images; `art/index.json`, listing only
  what landed; the data files (`--data-file`, once per kind); the page (`--page`); and
  `config.json` (`--config`) last. A failed image keeps its path out of the index and stops
  before `config.json`; a re-run retries it. Nothing is ever deleted.
- `publish --config config.json` alone publishes the settings file, for a switch such as
  `namesOnly: true` or `primary: null`. Start from a fresh copy of the live file, since card
  updates change it on the host (see [Safety checks](#safety-checks)):
  `curl -s "https://<host>/config.json?cb=$RANDOM" -o live.json` (the query skips the cache),
  edit that, and publish it.
- A replaced image reaches viewers within a day (`max-age=86400`), or at once after a cache
  purge.

### Derived art sets

A tooltip needs a smaller picture than the full art. List one or more sets in `art.derived` and
`publish` makes and uploads them from the same `--images`, so that a product can serve, for
example, 640 px wide WebP and keep the full art as the fallback:

```json
"art": {"derived": [{"name": "tooltip", "width": 640, "format": "webp", "quality": 75}]}
```

| Field | Rule |
| --- | --- |
| `name` | `[a-z][a-z0-9-]*`, unique; the set's folder under the art prefix |
| `width` | 64 to 4096, or `null` to keep each source's own size and only re-encode |
| `format` | `"webp"`, the only one: it keeps the alpha channel that a card's rounded corners may use |
| `quality` | 1 to 100 |

- **Keys.** One file per catalog card with art, `art/tooltip/<cardId>.webp`, so a settings
  template can use `{cardId}`: `https://cdn.example.org/art/tooltip/{cardId}.webp`. Cards that
  share art each get a file. A card id that is not a clean file name (a `/`, a space, `?`, `#`,
  `%`, `\`) refuses the run, as does a card with two different art paths and an art path inside
  a set's folder. These checks apply only when `art.derived` lists a set: a product without one
  publishes such a catalog as before.
- **Deriving.** The source is read as an image, turned upright by its EXIF orientation,
  converted to RGB (RGBA when it has alpha, a palette image with transparency included), made at
  most `width` wide with LANCZOS and the same proportions, and never enlarged. It is encoded with
  `quality` and `method=6`, and keeps the source's ICC profile when it is an RGB one (a CMYK,
  gray or Lab profile does not describe the RGB pixels and is dropped). A 16-bit or 32-bit integer source
  cannot be derived ("save the source as 8-bit") and counts as a failed file. The same source and spec give the same bytes with one Pillow version.
  A derived file must be smaller than `art.maxImageBytes`; one that cannot be made or is too big
  counts as a failed upload.
- **What counts as changed.** Each set has its own index, `art/tooltip/index.json`, which
  records each file's `sha256`, `bytes`, `contentType`, `cardId` and `sourceSha256`, and the set's
  `spec` and `specHash`. A file is made again when its source's sha256 differs, or for every
  file when the spec does; a spec change lists only the files that land at the new spec. The
  derived bytes themselves are never compared, so a Pillow update re-uploads nothing.
  `art/index.json` is unchanged. A card that loses its art or leaves the catalog keeps its file:
  nothing is deleted.
- **Order.** Full images, then each set's files, then `art/index.json` and each set's index
  (each lists only what landed), then data files, the page and `config.json` last. A failed file
  stays out of its index and holds back `config.json`; a re-run retries it. `plan`,
  `plan --offline` and `publish --dry-run` list each set's new, to-redo and unchanged files; the
  files are made when they are uploaded, so the plan does not know their sizes.
- **Switching is safe only on a complete set.** A tooltip stops asking a source that fails a few
  times in a row, so a partial set would send viewers to the full art. Every publish of
  `config.json` (`publish`, `publish --config` alone, and `publish-release --config`) is refused
  when `primary` or a fallback template is on the public host under `<art prefix>/<name>/` and
  that set's index does not list every catalog card with art at the current spec. The check needs
  `--catalog` (`publish` may leave out `--images` for a settings-only publish; `publish-release`
  takes `--catalog` only for this check) and runs before any write, a dry run included. In a run
  that also uploads the set, it counts what the run uploads. Cards without art have no file; a
  tooltip asks for it and gets a miss before it falls back.
  - A template under a set must be exactly `https://<host>/<art prefix><name>/{cardId}.webp`: no
    other placeholder, extension, query or fragment. Host case, a default port, dot segments, doubled
    slashes and percent escapes are normalized before the comparison, so a different spelling of the
    address is gated the same way. The check knows only the configured public address: a template on
    another address that serves the same bucket is not checked, so point settings at the public one.
  - A template under `<art prefix>X/` where `X/index.json` is on the bucket but `X` is no longer in
    `art.derived` is refused: the set is still live but no longer configured.
  - `--catalog` without `--images` is accepted only for a settings file that points at a derived
    set; otherwise it is refused (`--catalog needs --images`).
- **`verify`** reads each set's index and checks `--samples` of the files it lists (SHA-256,
  content type, caching). A set not yet published is a note. When the live `config.json` points at
  a derived set, `verify` fails if the set's index is missing, unreadable or made at another spec,
  or the set is no longer configured; with `--catalog` it also fails when a card is missing, and
  without it prints that completeness was not checked.

```
cardvision cdn publish --env-file .env --catalog catalog.json --images IMAGES            # make and upload the sets
cardvision cdn publish --env-file .env --catalog catalog.json --config config.json   # switch: refused unless complete
cardvision cdn verify --env-file .env --catalog catalog.json                     # also checks a set the live settings use
```

### verify

`verify` reads what is served: `config.json` against the contract, its content type,
`Cache-Control: public, max-age=300` and CORS for `settings.corsOrigin`; each data file it
names, by SHA-256; each page; `art/index.json`; and `--samples N` images (default 8) by SHA-256,
content type and caching. Any `NEL` or `Report-To` header fails it.

### publish-geo and verify-geo

For a product with `"geometric": true`. The geometric index is the folder that
`cardvision pack-features` writes (`manifest.json` and `shard-N.bin`):

```
cardvision cdn publish-geo --env-file .env --dir PACKED --expect-sha256 MANIFEST_SHA256 --dry-run
cardvision cdn publish-geo --env-file .env --dir PACKED --expect-sha256 MANIFEST_SHA256
cardvision cdn verify-geo --env-file .env --dir PACKED --expect-sha256 MANIFEST_SHA256
```

The folder is `vision/geo/<first 16 hex of the manifest's source.sha256>/`. The shards go
first, each checked by HEAD (size, SHA-256, type, caching); the manifest only once every shard
checks out. An object already there with other bytes refuses the run; one with the right bytes
and wrong metadata refuses it too, unless `--fix-metadata`, which rewrites the metadata in place.
`publish-geo` writes a flat index; a folder that holds a series index is refused
([index folders](remote-releases.md#index-folders)).

With `--series`, the index is a series: the pack came from `pack-features --content-names` (the
first time) or `--base` (a later set), and the folder is named once, `--folder`, with the first
16 hex of the series' first index SHA-256:

```
cardvision cdn publish-geo --series --env-file .env --dir PACKED --folder SERIES16 \
    --manifest manifest-SRC16.json --expect-sha256 MANIFEST_SHA256 --dry-run
cardvision cdn publish-geo --series --env-file .env --dir PACKED --folder SERIES16 \
    --manifest manifest-SRC16.json --expect-sha256 MANIFEST_SHA256
cardvision cdn verify-geo --series --env-file .env --dir PACKED --folder SERIES16 \
    --manifest manifest-SRC16.json --expect-sha256 MANIFEST_SHA256
```

Only `shard-<16 hex>.bin` names whose 16 hex are the first of their own SHA-256 are taken.
Only the shards the folder lacks are uploaded, then the manifest; nothing is overwritten
(an object there with other bytes refuses the run). The run also prints the shard bytes
uploaded (or, in a dry run, to upload) against the manifest's total, and what a returning
browser downloads: the new shards plus the manifest, against the whole index. A folder that holds a
flat index (`manifest.json` or `shard-N.bin`) is refused. A new series needs `--new-series` and a
new, empty folder (a non-empty one is refused: the browser's cache would never free the old
series' shards). Without `--new-series`, the folder must already hold at least one of the
manifest's shards; an empty folder or one that shares none is refused as a likely mistyped
folder, which would cost users a full download.
`--fix-metadata` works as for a flat index; `verify-geo --series` reads every file of the
manifest back.

Limits: the first series is one full download from a flat index, because the browser's cache is
keyed by address. An appended index refuses a changed card image, so a set with preview-to-final
art swaps starts a new series, in a new folder. Then `publish-release --geometric` takes the series manifest's
path as before.

### publish-release

```
cardvision cdn publish-release --env-file .env --release RELEASE_DIR --min-version 1.2.0 --config cdn/config.json --set-pointer \
    --verdict-r UPDATE/replay/VERDICT-R.json --verdict-n UPDATE/newcard/VERDICT-N.json --dry-run
```

When the settings file points at a derived set, add `--catalog catalog.json`: the run is refused
before any write unless the live set lists every card with art ([derived art sets](#derived-art-sets)).
Without such a set, `--catalog` is refused.

`RELEASE_DIR` is a release folder named after its id (`cardvision build-release`). Every check
runs first, a dry run included:

1. **The seal:** the document is at most 262144 bytes, its id is the folder's name, every
   pinned file is a flat name with its size and SHA-256, and `releases.legalDir` (or `--legal`)
   holds `LICENSE`, `NOTICE` and `PROVENANCE.md`, with the release id on `NOTICE`'s first line.
2. **The refresh gate,** whenever the run would write `config.json` (`--config`, which moves the
   pointer): `--verdict-r` and `--verdict-n` name the update's two verdict files
   (`cardvision refresh verdict`, [the card-update playbook](../playbooks/refresh-set.md)). Each
   must be a PASS of its own gate, with `rehearsal` present and false, and both must name the
   same rule SHA-256. A release that is not a gated card refresh, such as a first release or one
   with new models, passes `--no-refresh-gate "REASON"` instead; the reason must not be empty and
   is logged. When a verdict carries `candidate` (`cardvision refresh verdict` always writes it,
   as `{"releases": ["<release id>"]}`, the release id the judged runs record), `candidate.releases`
   must be exactly the release being published: another id, several ids, an empty list or a
   `null` (a judged run that recorded no release id) refuses the run, and the message says which.
   A verdict without `candidate`, written by another tool or by an earlier version, is accepted
   as before, with a warning that the gate cannot check it is for this release; a tool that writes
   verdicts can add the field to have it checked. The log
   names each verdict file with its SHA-256, for the update's record. Without `--config` there is no gate.

   **`--verdict-r` alone** is accepted when the update adds no cards (for example, only
   official renames): gate N has nothing to judge then. The tool decides that, not the
   operator: it reads the live pointer's release and its catalog, and accepts R alone only when
   the candidate's catalog has no card id the live one lacks (renames and other edits of
   existing cards are allowed). The log then says `N not needed: 0 new cards against the live
   release ID`. When the candidate adds cards, the run is refused with their number, an example
   id and a request for `--verdict-n`. A live release or catalog that cannot be read (an HTTP
   error, a timeout, not JSON, bytes off the pin), or no live pointer at all, refuses the run;
   it never counts as "no new cards". This check needs the live release, so unlike the checks
   above it runs after the live state is read and before anything is written, a dry run
   included. `--verdict-n` alone is still refused. New cards that all lack art leave gate N
   with nothing to judge, yet count as new here, so that update uses `--no-refresh-gate`.
3. **The runtimes:** every version in [the runtime table](#the-runtime-table) that the pointer
   reaches runs the release's ONNX Runtime major.minor.
4. **The models:** when the detector or the recognizer differs from what installs run now (the
   live pointer's release, else each reached version's bundled one), `--sessions` is required.
5. **The runtime's own check,** in Node: the vendored `verify-release.mjs --dir`, with
   `--sessions` starting both ONNX Runtime sessions.
6. **The geometric stage** (`--geometric FILE --geo-manifest-sha256 SHA`): the index is already
   on the host (`publish-geo` first), in a folder of one layout, with that manifest SHA-256,
   bound to the release's bank, with a row for every bank card. Without `--geometric`, installs
   run the release with the stage off.
7. **The settings file** it would write (`--config`, with `--set-pointer` to write the pointer
   and the data files' entries into it) passes the contract. The file is written only after
   `config.json` is uploaded, so a failed upload leaves your copy as it was.
8. **The data files** it names are published by this run or already live with those bytes.
9. **The remote state,** through the S3 API only, so that no 404 is cached at the edge: a key
   that holds other bytes refuses the whole run. A folder is never overwritten.
10. **The release index,** `vision/releases/index.json`, the tool's own record of what it
   published: read now, so that one that cannot be read (an error other than "no such key", or
   not a JSON object with a `releases` object) refuses the run with nothing written. When there
   is none yet, a new one is started. Each entry may carry a `refreshGate` record of how the
   release cleared the refresh gate (see Safety checks).

Then, without `--dry-run`: the release's `refreshGate` state in the index (before the folder, so that
a crash after it cannot leave a folder with no state; when that write fails the run is refused and nothing is uploaded); the pinned and legal files, `geometric.json`, `release.json` last in
the folder (each checked by HEAD); the release index again (`publishedAt`, `bytes`), when this run uploaded files or the index
does not list the release fully yet (a run after a crash that found every file there); a live check of the folder
(`verify-release-live`); the data files; `config.json` last; and `verify`. Without `--config`
the folder is published and the pointer does not move; verdict options given without `--config`
are checked the same way and recorded in the index.

### verify-release-live

```
cardvision cdn verify-release-live --env-file .env --expect-id 0123456789abcdef
```

It reads the live pointer (or `--candidate ID`, a folder with no pointer, or the pointer of
`--config-url URL`), fetches the document and checks its SHA-256, runs the vendored script with
`--url` (and `--sessions` when given), then checks every file of the folder: SHA-256, content
type, `Cache-Control`, no `NEL`, CORS for each id in `_EXTENSION_IDS`, and compression for
JSON. With a geometric pointer it also checks `geometric.json` and its index's binding.

## Safety checks

- **Another project's account.** The run is refused when the account id or the access key
  equals the unprefixed variables of another project found in the environment, or when the
  bucket or the public base holds one of `forbiddenWords`.
- **The settings file** is checked against the contract before it goes out, and its `primary`
  must be on `_PUBLIC_BASE`. No template may point at another project.
- **The refresh gate** guards `publish-release --config`, and the index remembers its outcome.
  `publish-release` writes a `refreshGate` key into the release's index entry (`schemaVersion`
  stays 1; the key is optional): with the verdicts, `{at, rule, r, n}` (the SHA-256 of each
  verdict file; `n` is null for R alone, which adds `againstLive`, the live release it was
  compared with); with `--no-refresh-gate`, `{at, waived: true}` (the reason stays in the log,
  since the index is public); with neither, `null`. Verdict options without `--config` are
  checked and recorded the same way, so a folder can be uploaded first and cleared by that run
  or a later one. An existing record is never set back to `null`.
- **A pointer move checks that record.** `publish --config` with a pointer that is not the live
  one reads the index: a record passes ("cleared <date>"); an entry or key from before the gate
  passes ("recorded before the gate"), so rollbacks to old releases keep working; `null`
  refuses (exit 3, a dry run too): the release "was uploaded without the refresh verdicts", so
  run `publish-release --config` for it with `--verdict-r/--verdict-n` or `--no-refresh-gate`.
  An index that cannot be read, or an entry that is not understood, passes with a warning, so
  a rollback never depends on that file. The live pointer again never reads the index. The log
  names the verdict hashes that cleared the release, and warns when an R-alone record was made
  against another release than the live one.
- **A pointer only moves to a folder that verifies live.** `publish --config` with a `release`
  field checks it live first, unless it is the live pointer already (so an emergency
  `namesOnly` never waits). A rollback is checked the same way.
- **A settings file never names a data file that is not there.** Each one it names is
  published by the same run, before it, or is already live with exactly those bytes. This holds
  for a dry run too.
- **A settings file is never behind the live one.** Card updates change the live `config.json`
  on their own (`publish-release --set-pointer` writes the pointer and the data files' entries),
  and a product's own copy of it catches up only later. Publishing a copy that is behind would
  move installs back to an older release, drop or roll back a data file, or undo an emergency
  `namesOnly`. So before anything is written, a dry run too, the file is compared with the live
  one (read with a cache-busting query; `publish` reads it once for this and the pointer checks):
  - `publish --config`: its `release` block must equal the live one, so a pointer move by
    `publish --config`, forward or back, passes the override below;
  - `publish --config` and `publish-release --config` (with or without `--set-pointer`): every
    data file the live file names must still be named, by the same entry or by the file this run
    publishes (new kinds may be added), and a live `namesOnly: true` must stay on, as must a live
    `geometric: false` (the geometric stage switched off). A live field
    shaped like a data-file entry (`path` and `sha256`) counts even when this `cdn.config.json`
    does not declare its kind, since a checkout that is behind has an old one too.
  `publish-release` sets the pointer itself, so its `release` block is not compared. A host with
  no `config.json` yet (HTTP 404) passes, and so does a `publish` over one that is not a JSON
  object; one that cannot be read is refused. When files go out before `config.json` (pictures,
  data files, a page, a release folder), the live file is read again just before `config.json`
  is written: if another run changed it meanwhile so that this file is now behind, `config.json`
  is not written and the run exits 1 (not with `--allow-settings-change`, whose differences were
  accepted). A rollback or a deliberate switch passes
  `--allow-settings-change "REASON"`: the reason must be one line of printable text, and the log
  prints it with what the check would have refused.
- **Upload order:** pictures, then their index, then data files and pages, then `config.json`.
  Within a release folder: pinned and legal files, then `geometric.json`, then `release.json`.
  A failure stops the run before anything that depends on it.
- **Release folders and geometric index folders are never overwritten.** A changed release is
  a new id, a changed index a new folder. A publish does replace other files: changed images,
  `art/index.json`, the page, `config.json` and `vision/releases/index.json`; a data file is
  written again under its name, which holds its hash. `--fix-metadata` rewrites the metadata of
  a file already there, never its bytes. Nothing is ever deleted.
- **Caches.** Every check of `verify`, `verify-release-live` and the publish gates adds a query
  that bypasses the cache. `verify-geo` adds none: it reads each file of the index at its own address.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | done, or every check passed |
| 1 | a failure: an upload failed, or a check of what is served failed |
| 2 | a usage error |
| 3 | refused by a check before anything was written (`REFUSED: <why>`) |

## Rolling back

Publish the settings file as it was before, then check it. Its `release` block differs from the
live one on purpose, so the run passes `--allow-settings-change` with the reason; check that the
log lists only the changes you mean, since a data file the live file gained since then is dropped
too:

```
cardvision cdn publish --env-file .env --config previous-config.json --dry-run \
    --allow-settings-change "roll back to 0123456789abcdef: <why>"
cardvision cdn publish --env-file .env --config previous-config.json \
    --allow-settings-change "roll back to 0123456789abcdef: <why>"
cardvision cdn verify --env-file .env
cardvision cdn verify-release-live --env-file .env --expect-id 0123456789abcdef
```

A rollback needs no verdict options: the release it names was live before, so the index holds its
record or predates the gate (see Safety checks). A settings file with no `release` field returns
installs to their bundled release. Folders stay on the host, unused.
