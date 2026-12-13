// SPDX-License-Identifier: Apache-2.0
// Which language a viewer sees a card in, and what a language is called. Pure: nothing here reads
// the page. The caller passes `navigator.languages` (or its own list). The rule is the one in
// docs/languages.md.

/** A language tag's base subtag, lowercase (`fr-CA` and `fr_CA` give `fr`, `zh-Hant` gives `zh`). */
function baseOf(tag: string): string {
  return (tag.split(/[-_]/)[0] ?? "").toLowerCase();
}

/**
 * The language to show: `choice` when it is not "auto" and is the catalog's language or one of
 * `offered`; otherwise the first entry of the whole of `languages` (the browser's list, in order)
 * whose base subtag is the catalog's language or in `offered`; otherwise the catalog's language.
 * A stored choice that is no longer offered therefore follows the browser, and the caller keeps
 * the stored choice. `offered` never needs to contain the catalog's language. It may list a
 * product's interface languages rather than only its card files.
 */
export function viewerLanguage(
  offered: readonly string[],
  choice = "auto",
  languages: readonly string[] | undefined = [],
  catalog = "en",
): string {
  if (choice !== "auto" && (choice === catalog || offered.includes(choice))) return choice;
  for (const tag of languages ?? []) {
    if (typeof tag !== "string" || tag.length === 0) continue;
    const base = baseOf(tag);
    if (base.length > 0 && (base === catalog || offered.includes(base))) return base;
  }
  return catalog;
}

/**
 * A language's name in its own language, first letter capitalised for a list (`fr` gives
 * "Français", `zh` gives "中文", `ko` gives "한국어"). `displayLocale` names it in another
 * language instead. The code in capitals when `Intl` cannot name it.
 */
export function languageName(code: string, displayLocale: string = code): string {
  try {
    const name = new Intl.DisplayNames([displayLocale], { type: "language" }).of(code);
    if (name && name !== code) return name.charAt(0).toLocaleUpperCase(displayLocale) + name.slice(1);
  } catch {
    // Not a code this runtime knows.
  }
  return code.toUpperCase();
}
