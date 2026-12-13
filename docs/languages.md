<!-- SPDX-License-Identifier: Apache-2.0 -->

# Showing cards in the viewer's language

A card game is often printed in several languages. An extension built on this runtime can
show the hovered card in the viewer's language (its picture, its text, or both) while
recognition stays exactly as it is. This page is a recipe: the toolkit publishes and checks the
files, and the extension picks what to show, with the language rule and names from
`browser/src/language.ts`. It is written from work on two
extensions built on this runtime, one adding translated card text and one translated card
pictures.

## What changes and what doesn't

- **Recognition doesn't change.** The release, the bank and the catalog stay in one language,
  and recognition names a card by its catalog id as before. Only what the hover shows changes.
- **Each language is a set of files keyed by the catalog's card ids:** a text file, a set of
  pictures with a list of the cards that have one, or both. A card that is not in the catalog is
  never added through a language.
- **What has no translation stays in the catalog's language.** This applies to each part
  separately: a card can show translated text over the original picture.
- **Adding a language later needs no new version of the extension** when it reads languages
  generically; update any store or privacy text that lists the languages. An extension that
  doesn't know about languages ignores the new fields.

## The rules we follow

- **Only the publisher's own art and translations.** No fan translations and no unofficial
  scans. Before a language ships, check a sample from each source word for word against the
  publisher's own wording, and rank the sources by the result. Take each card from the
  best-ranked source that has it. Drop a row your checks can show is wrong (for example, text
  in the catalog's language left inside a translated row) to the next source, or to the
  catalog's language. Differences no check can catch card by card, such as older wording or
  typos, are a reason to rank a source lower, never to patch a card by hand. A publisher's
  database can show a field differently from the printed card (a type line split into an icon
  and a word, for example): compare against what is printed, and note which fields the check
  covered.
- **Check that a language's pictures are really in that language.** A publisher's site for one
  language can list its cards under translated names and still show another edition's pictures.
  In one game, of the 5,138 pictures whose card id was also on another edition's site, 4,185 were
  byte-identical to that site's files, and a random sample of the rest, checked by eye, was that
  edition too (re-encoded copies and promotional cards with a regional stamp). Before a
  language's pictures ship, compare their hashes with the editions you already hold and look at a
  sample. If they are another edition's, don't offer pictures in that language: the hover keeps
  the catalog's pictures, and any translated text still applies.
- **The browser's languages are the default, and a setting may override them.** Offer a card
  language choice: Automatic (the default), the catalog's language, then each offered language.
  Name each one in its own language (`languageName(code)`, below), so that a language added later
  appears with no new version. Automatic walks the whole of
  `navigator.languages`, not only its first entry, and takes the first one whose base subtag is
  the catalog's language or an offered translation. A stored choice that the settings file no
  longer offers follows the browser until it is offered again; keep the stored choice. The card
  language is separate from the extension's own interface unless the product chooses to drive its
  interface from the same setting (see "Offered languages need not be card files").

  The rule is `viewerLanguage(offered, choice, languages, catalog = "en")` in
  [`browser/src/language.ts`](../browser/src/language.ts), a pure function: pass `navigator.languages`
  as `languages` and the stored choice (or `"auto"`) as `choice`. `languageName(code)` in the same
  file gives the own-language name for the menu, with its first letter capitalised ("Français").

  With French offered: `["fr-CA"]` gives `fr`, `["ja", "fr"]` gives `fr`, and `["en-US", "fr"]`
  gives `en`, the catalog's language, because it comes first. A tag's base subtag is all that is
  compared, so `zh-TW`, `zh-Hant` and `zh_TW` all give `zh` when `zh` is offered. It works the
  same in Chrome and Firefox. The catalog's own language is never one of the offered translations. Offered codes are base
  subtags (`fr`, `zh`): Automatic compares only base subtags, so a region code such as `pt-BR` in
  the offered list is reachable only as a stored choice.
- **Offered languages need not be card files.** The `offered` list may be a product's interface
  languages rather than only the languages it has card files for, so a language with an interface
  but no card files still resolves; its cards then show in the catalog's language.
- **Names that show without details can live in their own small file.** The example under
  "Publishing" keeps a language's names inside its details file, which suits a product that shows
  names only with details. A product whose hover shows the name and picture with details off can
  instead keep a small per-language file of names and picture hashes, loaded whenever the language
  is in use, apart from the details file, which is loaded only while details show. Then a
  language's names and pictures don't wait on, or pay for, the larger details.
- **Credit every source** in the extension's notices and store listing. If a source's license
  is share-alike, keep its data in its own files with that license named inside them, apart
  from the extension's code. Read the publisher's terms for its pictures and text before you
  use them, and don't fetch from a site that blocks automated access. Fetch one request at a
  time with a pause between requests, and stop on a refusal or a rate-limit response. Where a
  site publishes rules for automated access, follow them: name the tool and a contact in the
  User-Agent, stay within its rate, and cache for as long as it asks.

## Publishing with `cardvision cdn`

Each language's files are published like any other data, and the settings file names them by
path and SHA-256 ([cdn.md](cdn.md)). An install only reads data files the settings file
vouches for. Pictures are trusted through the pinned list of which cards have one, not byte by
byte: `cardvision cdn publish` replaces a picture in place under the same path. A product that
wants the picture bytes pinned too can give each picture a content-addressed name (such as
`<id>.<sha8>.webp`), serve it immutable and put the names in the list; that is outside
`cardvision cdn` today.

**Text.** Add one data file kind per language to the CDN config, next to the original:

```json
"dataFiles": {
  "details":   {"prefix": "data/", "namePattern": "details-<sha8>.json",    "schemaVersion": 1,
                "requiredObjectKeys": ["cards"], "maxBytes": 33554432},
  "detailsFr": {"prefix": "data/", "namePattern": "details-fr-<sha8>.json", "schemaVersion": 1,
                "requiredObjectKeys": ["cards", "names"], "maxBytes": 33554432}
}
```

`cardvision cdn publish --data-file details-fr-<sha8>.json` publishes it, and the settings file
names it as `"detailsFr": {"path": "data/details-fr-<sha8>.json", "sha256": "…"}`. Put the
language code and the source's credit inside the file too, so the file explains itself.

To add languages without a new version of the extension, name the settings keys by one pattern
(`detailsFr`, `detailsDe`, …) and have the extension read every key that matches. Put any words
the panel needs (stat labels, headings) in the language's file, so the extension needs no
strings per language. A new language is then its file, one `dataFiles` entry in the CDN config
and its entry in the settings file.

**Pictures.** Publish each language's pictures under a prefix of their own, with a second CDN
config whose `art.prefix` and `art.indexKey` are, for example, `art/fr/` and
`art/fr/index.json`, and a catalog that lists only the cards that have a picture in that
language:

```
cardvision cdn publish --cdn-config cdn/cdn.fr.json --catalog catalog-fr.json --images pictures-fr --dry-run
cardvision cdn publish --cdn-config cdn/cdn.fr.json --catalog catalog-fr.json --images pictures-fr
```

Leave `--config` off that run: the settings file is published once, last, from the main config.
Then publish the list of cards that have a picture in that language as a data file of its own
(for example a kind `artListFr`), so the settings file can pin it by SHA-256. The order matters:
the pictures, then the list, then the settings file that names the list.

`cardvision cdn` checks the data files the settings file names. A product's own fields in the
settings file, such as a template for the localized pictures, are passed through unchecked:
check them in the product's own tests and publish step. Before the settings file goes out, the
publish step should check that the list it names is live with the pinned SHA-256, and refuse
otherwise.

## In the extension

- **The kill switch comes first.** When the settings file turns pictures off (`namesOnly`),
  no localized picture is shown and no list is fetched.
- **Check the list before any request.** The localized pictures go first in the picture
  sources, and a card that isn't in that language's list is skipped there without a request.
  Never find out by trying the URL and falling back on a 404: if the extension switches a source
  off after repeated failures, missing translations would count as failures and switch the
  language off for everyone.
- **Check the hash.** Verify the list's and the text file's SHA-256 against the settings file
  before using them, as for any data file. If the list fails to load or its hash doesn't match,
  show the original language, and don't count it as a source failure either.
- **Drop old pictures when the list changes.** When the settings file names a different list or
  template, clear cached localized pictures before showing new ones.
- **Fall back per part.** A card with translated text and no translated picture shows the
  translated text over the original picture, and the reverse.

## Alternate arts

Card numbers usually match across a game's language editions, but not always for alternate
arts (parallels, reprints with new artwork). The same number in another language can be a
different artwork, so a number alone is not enough. Compare the artwork itself, leaving out the
text box and anything printed in different places across editions, such as a watermark on preview
pictures. In one game, one edition printed its watermark lower on the card than the others, so for
that language the comparison used only the artwork between 10% and 40% of the card's height,
which ends above the watermark.

Crop before you compare. Some sources serve each picture, in several sizes, with a transparent
margin around the card, so the file's shape is not the card's and a strip measured on the file's
height lands in the wrong place on the card. Crop every picture to the bounding box of its
non-transparent pixels first; the cropped picture then has the card's own shape at every size. In
that game, another language's pictures carried the same watermark and used the same strip; on its
4,906 printings, the artwork comparison matched 33 without the crop and 3,264 with it.

Match each printing in three steps:

1. **Same number, confirmed by the artwork.** Take the printing with the same number in that
   language when its artwork scores above a high threshold.
2. **Otherwise, search by artwork alone.** This finds art that moved to another number. Accept
   a match only when all three hold: the best score clears a threshold, it beats the runner-up
   by a clear margin, and the match holds both ways (that candidate's own best match is this
   card). The both-ways check stops two near-identical alternate arts from swapping.
3. **Otherwise, leave the card in the original language.**

The number comes first because a publisher often prints the same artwork more than once in a
language (a reprint, a starter-deck copy). Those pictures score almost the same, so a search by
artwork alone sees no clear winner and refuses a correct match. In one game, checking the
number first matched a fifth more printings than artwork alone, and a hand-checked sample had
no wrong pair.

Pick the thresholds from your own game's scores. Compare the highest score any two different
artworks reach with the scores of the same artwork, and put the step 1 threshold between them.
In that game, different artworks never scored above 0.90; the step 1 threshold was set at
0.98, and the same artwork usually scored above it. Same-artwork pairs below it (a slightly
different crop or print) were mostly matched by step 2. Check the match rate on one set before trusting alternate arts for that language at all.

## Upkeep

Each language adds a step to every card update: fetch that set's translations, check them, and
publish the files. Everything above fails toward the original language, so a step that is late
or skipped shows untranslated cards, never broken ones.
