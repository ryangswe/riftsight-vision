// SPDX-License-Identifier: Apache-2.0
// The viewer-language rule and language names. The last two groups run the cases of the two
// extensions that copied the rule through small adapters, since their signatures differ.

import { describe, expect, it } from "vitest";

import { languageName, viewerLanguage } from "../src/language.js";

describe("viewerLanguage on Automatic", () => {
  it.each([
    [["zh-TW", "en"], ["zh"], "zh"],
    [["zh-HK"], ["zh"], "zh"],
    [["zh-CN"], ["zh"], "zh"],
    [["zh-Hant"], ["zh"], "zh"],
    [["zh_TW"], ["zh"], "zh"],
    [["ja", "ko"], ["ko"], "ko"],
    [["en-US", "fr"], ["fr"], "en"],
    [["fr-FR"], ["fr"], "fr"],
    [["FR"], ["fr"], "fr"],
    [["", "fr"], ["fr"], "fr"],
    [["de-DE", "ja"], ["fr"], "en"],
    [[], ["fr"], "en"],
    [undefined, ["fr"], "en"],
    [["pt-BR"], ["pt-BR"], "en"],
    [[42 as unknown as string, "fr"], ["fr"], "fr"],
  ])("%j with %j offered gives %s", (languages, offered, expected) => {
    expect(viewerLanguage(offered, "auto", languages)).toBe(expected);
  });

  it("uses the given catalog language", () => {
    expect(viewerLanguage(["en"], "auto", ["en-GB"], "fr")).toBe("en");
    expect(viewerLanguage([], "auto", ["en-GB"], "fr")).toBe("fr");
  });
});

describe("viewerLanguage with a stored choice", () => {
  it("wins when it is the catalog's language or offered, whatever the browser says", () => {
    expect(viewerLanguage(["fr"], "en", ["fr-FR"])).toBe("en");
    expect(viewerLanguage(["fr"], "fr", ["en-US"])).toBe("fr");
  });

  it("follows the browser once it is no longer offered", () => {
    expect(viewerLanguage([], "fr", ["en-US"])).toBe("en");
    expect(viewerLanguage(["ja"], "fr", ["ja"])).toBe("ja");
    expect(viewerLanguage(["ja"], "fr", ["fr-FR", "ja"])).toBe("ja");
  });
});

describe("languageName", () => {
  it("names a language in its own language, capitalised", () => {
    expect(languageName("zh")).toBe("中文");
    expect(languageName("ko")).toBe("한국어");
    expect(languageName("fr")).toBe("Français");
    expect(languageName("de")).toBe("Deutsch");
  });

  it("names it in another language when asked", () => {
    expect(languageName("fr", "en")).toBe("French");
  });

  it("gives the code when Intl cannot name it", () => {
    expect(languageName("not a code!")).toBe("NOT A CODE!");
    expect(languageName("xx")).toBe("XX");
  });
});

// Kenbunshoku's copy: viewerLanguage(offered, choice, preferred) in src/l10n/language.ts.
describe("Kenbunshoku's cases", () => {
  const kenbunshoku = (offered: string[], choice: string, preferred: string[] | undefined) => viewerLanguage(offered, choice, preferred);

  it.each([
    [["fr-FR", "en-US"], ["fr"], "fr"],
    [["fr-CA"], ["fr", "ja"], "fr"],
    [["FR"], ["fr"], "fr"],
    [["fr_CA"], ["fr"], "fr"],
    [["ja"], ["fr", "ja"], "ja"],
    [["ja", "fr"], ["fr"], "fr"],
    [["en-US", "fr-FR"], ["fr"], "en"],
    [["de-DE", "ja"], ["fr"], "en"],
    [["", "fr"], ["fr"], "fr"],
    [[], ["fr"], "en"],
    [undefined, ["fr"], "en"],
  ])("%j with %j offered gives %s", (preferred, offered, expected) => {
    expect(kenbunshoku(offered, "auto", preferred)).toBe(expected);
  });

  it("chosen language", () => {
    expect(kenbunshoku(["fr"], "en", ["fr-FR"])).toBe("en");
    expect(kenbunshoku(["fr"], "fr", ["en-US"])).toBe("fr");
    expect(kenbunshoku([], "fr", ["en-US"])).toBe("en");
    expect(kenbunshoku(["ja"], "fr", ["ja"])).toBe("ja");
  });
});

// DuelSight's copy: automaticLanguage(languages, offered) in src/details/language.ts, where
// `offered` is an object keyed by language.
describe("DuelSight's cases", () => {
  const automaticLanguage = (languages: string[], offered: Record<string, unknown>) =>
    viewerLanguage(Object.keys(offered), "auto", languages);

  it("is the first preferred language that is English or offered, by base subtag", () => {
    const offered = { fr: 1, de: 1 };
    expect(automaticLanguage(["fr-CA", "en-US"], offered)).toBe("fr");
    expect(automaticLanguage(["FR"], offered)).toBe("fr");
    expect(automaticLanguage(["en-US", "fr-FR"], offered)).toBe("en");
    expect(automaticLanguage(["", "de-DE"], offered)).toBe("de");
    expect(automaticLanguage(["ja-JP", "fr"], offered)).toBe("fr");
    expect(automaticLanguage(["ja", "ko"], offered)).toBe("en");
    expect(automaticLanguage([], offered)).toBe("en");
    expect(automaticLanguage(["constructor", "toString"], offered)).toBe("en");
  });
});
