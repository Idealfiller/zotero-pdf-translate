/**
 * Pick2Anki Multi-Source Dictionary Service for zotero-pdf-translate (Zotero 10 / v2.4.8)
 *
 * Adapted from soyami/zotero-pick2anki (MIT License)
 * https://github.com/soyami/zotero-pick2anki
 *
 * Drop-in path: src/modules/services/pick2ankidict.ts
 */

import { getPref } from "../../utils/prefs";
import { AllowedSettingsMethods } from "../../utils/settingsDialog";
import { TranslateTask } from "../../utils/task";
import { TranslateService } from "./base";

type DictSourceId = "youdao" | "bing" | "cambridge" | "collins" | "oxford";

interface DictAudioUrl {
  uk?: string;
  us?: string;
}

interface DictDefinition {
  pos?: string;
  meaning: string;
  zh?: string;
  example?: string;
  exampleZh?: string;
}

interface DictExample {
  en: string;
  zh?: string;
}

interface DictResult {
  word: string;
  phoneticUk?: string;
  phoneticUs?: string;
  audioUrl?: DictAudioUrl;
  definitions: DictDefinition[];
  examples?: DictExample[];
  extras?: string[];
  source: DictSourceId;
  sourceName: string;
  sourceUrl: string;
}

interface Pick2AnkiConfig {
  sources: DictSourceId[];
  maxSources: number;
  maxDefsPerSource: number;
  maxExamples: number;
  includeExamples: boolean;
  includeExtras: boolean;
}

const ALL_SOURCES: DictSourceId[] = [
  "youdao",
  "bing",
  "cambridge",
  "collins",
  "oxford",
];

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0";

const HTTP_TIMEOUT_MS = 8000;

const HTML_CACHE = new Map<string, string>();
const MAX_CACHE_SIZE = 120;

export function getPick2AnkiHtml(word: string): string | null {
  const key = word.trim().toLowerCase();
  if (!key) return null;
  return HTML_CACHE.get(key) ?? null;
}

function setHtmlCache(word: string, html: string) {
  const key = word.trim().toLowerCase();
  if (!key) return;
  if (HTML_CACHE.size >= MAX_CACHE_SIZE) {
    const oldest = HTML_CACHE.keys().next().value;
    if (oldest !== undefined) HTML_CACHE.delete(oldest);
  }
  HTML_CACHE.set(key, html);
}

function readConfig(): Pick2AnkiConfig {
  const enabledSources = ALL_SOURCES.filter(
    (id) => getPref(`pick2ankidict.${id}` as any) !== false,
  );
  const maxSourcesRaw = Number(getPref("pick2ankidict.maxSources" as any));
  const maxExamplesRaw = Number(getPref("pick2ankidict.maxExamples" as any));

  return {
    sources: enabledSources.length > 0 ? enabledSources : ["youdao", "bing"],
    maxSources:
      !isNaN(maxSourcesRaw) && maxSourcesRaw >= 1 && maxSourcesRaw <= 5
        ? maxSourcesRaw
        : 2,
    maxDefsPerSource: 6,
    maxExamples:
      !isNaN(maxExamplesRaw) && maxExamplesRaw >= 0 && maxExamplesRaw <= 5
        ? maxExamplesRaw
        : 2,
    includeExamples: getPref("pick2ankidict.includeExamples" as any) !== false,
    includeExtras: getPref("pick2ankidict.includeExtras" as any) !== false,
  };
}

function cleanText(text?: unknown): string {
  if (typeof text !== "string") return "";
  return text.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
}

function strOf(val: unknown): string {
  if (typeof val === "string") return cleanText(val);
  if (Array.isArray(val)) {
    return val
      .map((x) => (typeof x === "string" ? cleanText(x) : ""))
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function highlightWordInSentence(sentence: string, word: string): string {
  const safeSentence = escapeHtml(sentence);
  const trimmed = word.trim();
  if (!trimmed) return safeSentence;
  try {
    const re = new RegExp(`\\b(${escapeRegex(escapeHtml(trimmed))})\\b`, "gi");
    return safeSentence.replace(
      re,
      '<strong style="font-weight:700;color:#111827;">$1</strong>',
    );
  } catch {
    return safeSentence;
  }
}

function slugify(word: string): string {
  return word
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-");
}

function normalizeUrl(
  url: string | null | undefined,
  base: string,
): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return trimmed;
  }
  if (trimmed.startsWith("//")) return "https:" + trimmed;
  if (trimmed.startsWith("/")) return base.replace(/\/$/, "") + trimmed;
  return base.replace(/\/$/, "") + "/" + trimmed;
}

function parseHTML(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

function queryAll(root: Document | Element, selector: string): Element[] {
  return (Array.from(root.querySelectorAll(selector)) as Element[]).filter(
    Boolean,
  );
}

async function fetchText(url: string): Promise<string> {
  const res = await Zotero.HTTP.request("GET", url, {
    headers: {
      "User-Agent": BROWSER_UA,
    },
    timeout: HTTP_TIMEOUT_MS,
    successCodes: [200],
  });
  return res.responseText || "";
}

function youdaoVoiceUrl(word: string, type: 1 | 2): string {
  const audioParam = word.trim().replace(/\s+/g, "+");
  return `https://dict.youdao.com/dictvoice?audio=${audioParam}&type=${type}`;
}

/* 1. 有道词典 (Youdao jsonversion=2: collins_primary + expand_ec + ec + blng/auth 例句) */
async function lookupYoudao(word: string): Promise<DictResult | null> {
  const apiUrl = `https://dict.youdao.com/jsonapi?q=${encodeURIComponent(word)}&doctype=json&jsonversion=2`;
  const sourceUrl = `https://dict.youdao.com/result?word=${encodeURIComponent(word)}&lang=en`;
  const rawText = await fetchText(apiUrl);
  if (!rawText) return null;

  let root: any;
  try {
    root = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!root || typeof root !== "object") return null;
  if (root.errorCode && String(root.errorCode) !== "0") return null;

  const definitions: DictDefinition[] = [];
  const examples: DictExample[] = [];
  const extras: string[] = [];
  const exSeen = new Set<string>();
  const senseSeen = new Set<string>();

  const addExtraEx = (en?: unknown, zh?: unknown) => {
    const en0 = cleanText(en);
    const zh0 = cleanText(zh);
    if (!en0 && !zh0) return;
    const key = en0 || zh0;
    if (!exSeen.has(key)) {
      exSeen.add(key);
      examples.push({ en: en0, zh: zh0 || undefined });
    }
  };

  const attachExamples = (def: DictDefinition, arr: unknown) => {
    if (!Array.isArray(arr)) return;
    for (const rawEx of arr) {
      const en = cleanText(rawEx?.example ?? rawEx?.sentence);
      const zh = cleanText(rawEx?.sense?.word ?? rawEx?.translation);
      if (!def.example && en) {
        def.example = en;
        def.exampleZh = zh || undefined;
      }
      addExtraEx(en, zh);
    }
  };

  const pushSense = (
    pos: string | undefined,
    zh: string,
    en: string,
    exArr: unknown,
  ) => {
    const key = `${pos || ""}|${zh}|${en}`;
    if (senseSeen.has(key) || (!zh && !en)) return;
    senseSeen.add(key);
    const def: DictDefinition = { meaning: en || zh };
    if (zh && en) def.zh = zh;
    if (pos) def.pos = pos;
    attachExamples(def, exArr);
    definitions.push(def);
  };

  let phoneticUk = "";
  let phoneticUs = "";
  const audioUrl: DictAudioUrl = {};

  // 1) 主源 collins_primary（含 derivatives）
  const gramcats = Array.isArray(root?.collins_primary?.gramcat)
    ? root.collins_primary.gramcat
    : [];
  const cpForms = new Set<string>();
  for (const gc of gramcats) {
    const pos = cleanText(gc?.partofspeech) || undefined;
    if (!phoneticUk && gc?.pronunciation) {
      phoneticUk = cleanText(gc.pronunciation);
    }
    if (!audioUrl.uk && typeof gc?.audiourl === "string" && gc.audiourl) {
      audioUrl.uk = gc.audiourl;
    }
    if (Array.isArray(gc?.forms)) {
      for (const f of gc.forms) {
        const form = cleanText(f?.form);
        if (form) cpForms.add(form);
      }
    }
    if (Array.isArray(gc?.senses)) {
      for (const s of gc.senses) {
        pushSense(pos, cleanText(s?.word), cleanText(s?.definition), s?.examples);
        if (Array.isArray(s?.derivatives)) {
          for (const d of s.derivatives) {
            const dPos = cleanText(d?.partofspeech) || pos;
            if (Array.isArray(d?.sense)) {
              for (const ds of d.sense) {
                pushSense(
                  dPos,
                  cleanText(ds?.word),
                  cleanText(ds?.definition),
                  ds?.examples,
                );
              }
            }
            pushSense(dPos, cleanText(d?.word), cleanText(d?.definition), d?.examples);
          }
        }
      }
    }
  }
  if (cpForms.size > 0) {
    extras.push("词形: " + Array.from(cpForms).slice(0, 8).join("; "));
  }

  // 2) 音标补充：simple + ec
  const simp = Array.isArray(root?.simple?.word) ? root.simple.word[0] : null;
  const ecWord = Array.isArray(root?.ec?.word) ? root.ec.word[0] : null;
  if (!phoneticUk) {
    phoneticUk =
      cleanText(simp?.ukphone) ||
      cleanText(ecWord?.ukphone) ||
      cleanText(root?.ec?.phonetic);
  }
  if (!phoneticUs) {
    phoneticUs = cleanText(simp?.usphone) || cleanText(ecWord?.usphone);
  }

  // 3) 兜底释义：优先 expand_ec，再回退 ec.word[0].trs
  if (definitions.length === 0) {
    const expGroups = Array.isArray(root?.expand_ec?.word)
      ? root.expand_ec.word
      : [];
    const fallbackForms: string[] = [];
    const examSet = new Set<string>();

    if (expGroups.length > 0) {
      for (const g of expGroups) {
        const gpos = cleanText(g?.pos);
        if (Array.isArray(g?.wfs)) {
          for (const wf of g.wfs) {
            const name = cleanText(wf?.name);
            const value = cleanText(wf?.value);
            if (name && value) fallbackForms.push(`${name}: ${value}`);
          }
        }
        if (Array.isArray(g?.transList)) {
          for (const t of g.transList) {
            const trans = cleanText(t?.trans ?? t?.tran);
            if (!trans) continue;
            const pos = cleanText(t?.content?.detailPos) || gpos || undefined;
            const def: DictDefinition = { meaning: trans, pos };
            const sents = Array.isArray(t?.content?.sents)
              ? t.content.sents
              : [];
            if (sents.length > 0) {
              const st = sents[0];
              def.example =
                cleanText(st?.sentOrig ?? st?.sentSpeech ?? st?.sentence) ||
                undefined;
              def.exampleZh =
                cleanText(st?.sentTrans ?? st?.sentenceTrans) || undefined;
            }
            definitions.push(def);
            if (Array.isArray(t?.content?.examType)) {
              for (const et of t.content.examType) {
                const tag = cleanText(et?.zh) || cleanText(et?.en);
                if (tag) examSet.add(tag);
              }
            }
          }
        }
      }
    } else if (ecWord) {
      if (Array.isArray(ecWord.trs)) {
        for (const item of ecWord.trs) {
          if (!Array.isArray(item?.tr)) continue;
          for (const tr of item.tr) {
            const text = strOf(tr?.l?.i);
            if (!text) continue;
            const m = text.match(
              /^\s*((?:n|v|vt|vi|adj|adv|prep|pron|conj|int|num|art|abbr|aux)\.)\s*/i,
            );
            definitions.push({
              pos: m ? m[1] : undefined,
              meaning: m ? text.slice(m[0].length).trim() : text,
            });
          }
        }
      }
      if (Array.isArray(ecWord.wfs)) {
        for (const rawWf of ecWord.wfs) {
          const name = cleanText(rawWf?.wf?.name);
          const value = cleanText(rawWf?.wf?.value);
          if (name && value) fallbackForms.push(`${name}: ${value}`);
        }
      }
    }

    if (fallbackForms.length > 0 && cpForms.size === 0) {
      extras.push("词形: " + fallbackForms.slice(0, 8).join("; "));
    }
    if (examSet.size > 0) {
      extras.push("考试范围: " + Array.from(examSet).slice(0, 8).join(" / "));
    }
  }

  // 4) 常用短语 + 双语例句补充（blng_sents_part + auth_sents_part）
  if (Array.isArray(root?.phrs?.phrs)) {
    const phrs: string[] = [];
    for (const rawP of root.phrs.phrs) {
      const phr = rawP?.phr ?? rawP;
      const head = strOf(phr?.headword?.l?.i);
      if (!head || head.length > 60) continue;
      const tr0 = Array.isArray(phr?.trs) ? phr.trs[0] : null;
      const transl = strOf(tr0?.tr?.l?.i);
      phrs.push(transl ? `${head} → ${transl}` : head);
    }
    if (phrs.length > 0) {
      extras.push("常用短语: " + phrs.slice(0, 4).join("; "));
    }
  }

  const blngPairs = Array.isArray(root?.blng_sents_part?.["sentence-pair"])
    ? root.blng_sents_part["sentence-pair"]
    : [];
  const authPairs = Array.isArray(root?.auth_sents_part?.["sentence-pair"])
    ? root.auth_sents_part["sentence-pair"]
    : [];
  for (const sp of [...blngPairs, ...authPairs]) {
    addExtraEx(
      sp?.["sentence-eng"] ?? sp?.sentence ?? sp?.sentenceEng,
      sp?.["sentence-translation"] ?? sp?.sentenceTrans,
    );
  }

  if (definitions.length === 0) return null;
  if (!audioUrl.uk) audioUrl.uk = youdaoVoiceUrl(word, 1);
  if (!audioUrl.us) audioUrl.us = youdaoVoiceUrl(word, 2);

  return {
    word,
    phoneticUk: phoneticUk || undefined,
    phoneticUs: phoneticUs || undefined,
    audioUrl,
    definitions,
    examples: examples.length > 0 ? examples : undefined,
    extras: extras.length > 0 ? extras : undefined,
    source: "youdao",
    sourceName: "有道词典（含柯林斯英汉双解）",
    sourceUrl,
  };
}

/* 2. 必应词典 (Bing Dict HTML) */
async function lookupBing(word: string): Promise<DictResult | null> {
  const sourceUrl = `https://cn.bing.com/dict/search?q=${encodeURIComponent(word)}`;
  const html = await fetchText(sourceUrl);
  if (!html) return null;

  const doc = parseHTML(html);
  const qdef = doc.querySelector(".qdef");
  if (!qdef) return null;

  const definitions: DictDefinition[] = [];
  const seen = new Set<string>();
  const phoneticUs = cleanText(qdef.querySelector(".hd_prUS")?.textContent)
    .replace(/^美\s*/, "")
    .replace(/^\[|\]$/g, "");
  const phoneticUk = cleanText(qdef.querySelector(".hd_pr")?.textContent)
    .replace(/^英\s*/, "")
    .replace(/^\[|\]$/g, "");

  for (const li of queryAll(qdef, "ul > li")) {
    const pos = cleanText(li.querySelector(".pos")?.textContent);
    const def = cleanText(li.querySelector(".def")?.textContent);
    if (!def || /^(web|网络)$/i.test(pos)) continue;
    const key = `${pos}|${def}`;
    if (seen.has(key)) continue;
    seen.add(key);
    definitions.push({ pos: pos || undefined, meaning: def });
  }

  if (definitions.length === 0) return null;

  const ukMp3 = normalizeUrl(
    doc.querySelector("#bigaud_uk")?.getAttribute("data-mp3link"),
    "https://cn.bing.com",
  );
  const usMp3 = normalizeUrl(
    doc.querySelector("#bigaud_us")?.getAttribute("data-mp3link"),
    "https://cn.bing.com",
  );
  const extras: string[] = [];
  const hdIf = cleanText(doc.querySelector(".hd_if")?.textContent);
  if (hdIf) extras.push(hdIf);

  return {
    word,
    phoneticUk: phoneticUk || undefined,
    phoneticUs: phoneticUs || undefined,
    audioUrl: ukMp3 || usMp3 ? { uk: ukMp3, us: usMp3 } : undefined,
    definitions,
    extras,
    source: "bing",
    sourceName: "必应英汉词典",
    sourceUrl,
  };
}

/* 3. 剑桥词典 (Cambridge Dict HTML) */
async function lookupCambridge(word: string): Promise<DictResult | null> {
  const slug = slugify(word);
  if (!slug) return null;
  const sourceUrl = `https://dictionary.cambridge.org/dictionary/english/${slug}`;
  const html = await fetchText(sourceUrl);
  if (!html) return null;

  const doc = parseHTML(html);
  const title = cleanText(doc.querySelector("title")?.textContent).toLowerCase();
  if (title.includes("doesn't have a definition")) return null;

  const definitions: DictDefinition[] = [];
  for (const block of queryAll(doc, ".def-block.ddef_block").slice(0, 6)) {
    const meaning = cleanText(
      block.querySelector(".def.ddef_d.db")?.textContent,
    );
    if (!meaning) continue;
    const pos = cleanText(
      block.closest(".pr.dsense")?.querySelector(".pos.dsense_pos")
        ?.textContent,
    );
    const example = cleanText(
      block.querySelector(".examp .eg, .examp")?.textContent,
    );
    definitions.push({
      pos: pos || undefined,
      meaning,
      example: example || undefined,
    });
  }
  if (definitions.length === 0) return null;

  const ukEl = doc.querySelector('[class~="uk"]');
  const usEl = doc.querySelector('[class~="us"]');
  const phoneticUk = cleanText(
    ukEl?.querySelector(".pron.dpron .ipa")?.textContent,
  );
  const phoneticUs = cleanText(
    usEl?.querySelector(".pron.dpron .ipa")?.textContent,
  );
  const ukMp3 = normalizeUrl(
    ukEl?.querySelector("source[src]")?.getAttribute("src") ||
      ukEl?.querySelector("[data-src-mp3]")?.getAttribute("data-src-mp3"),
    "https://dictionary.cambridge.org",
  );
  const usMp3 = normalizeUrl(
    usEl?.querySelector("source[src]")?.getAttribute("src") ||
      usEl?.querySelector("[data-src-mp3]")?.getAttribute("data-src-mp3"),
    "https://dictionary.cambridge.org",
  );

  return {
    word,
    phoneticUk: phoneticUk || undefined,
    phoneticUs: phoneticUs || undefined,
    audioUrl: ukMp3 || usMp3 ? { uk: ukMp3, us: usMp3 } : undefined,
    definitions,
    source: "cambridge",
    sourceName: "剑桥词典",
    sourceUrl,
  };
}

/* 4. 柯林斯官网 (Collins English-Chinese HTML) */
async function lookupCollins(word: string): Promise<DictResult | null> {
  const slug = slugify(word);
  if (!slug) return null;
  const sourceUrl = `https://www.collinsdictionary.com/dictionary/english-chinese/${slug}`;
  const html = await fetchText(sourceUrl);
  if (!html) return null;

  const doc = parseHTML(html);
  const definitions: DictDefinition[] = [];
  for (const sense of queryAll(doc, ".hom .sense").slice(0, 6)) {
    const pos = cleanText(
      sense.querySelector("[class*='gram'], [class*='pos'], [class*='type']")
        ?.textContent,
    );
    const enDef = cleanText(
      sense.querySelector(".def, .cobuild")?.textContent,
    );
    const zhEl = queryAll(sense, ".lang, .cit-type-translation").find((el) =>
      /[\u4e00-\u9fa5]/.test(el.textContent || ""),
    );
    const zhDef = cleanText(zhEl?.textContent);
    const example = cleanText(
      sense.querySelector(".cit-type-example .quote")?.textContent,
    );
    if (enDef || zhDef) {
      definitions.push({
        pos: pos || undefined,
        meaning: enDef || zhDef,
        zh: enDef && zhDef ? zhDef : undefined,
        example: example || undefined,
      });
    }
  }
  if (definitions.length === 0) return null;

  const phoneticUk = cleanText(doc.querySelector(".pron")?.textContent);
  const mp3 = normalizeUrl(
    doc.querySelector(".pron [data-src-mp3]")?.getAttribute("data-src-mp3") ||
      doc
        .querySelector(".pron audio[src], .pron source[src]")
        ?.getAttribute("src"),
    "https://www.collinsdictionary.com",
  );

  return {
    word,
    phoneticUk: phoneticUk || undefined,
    audioUrl: mp3 ? { uk: mp3 } : undefined,
    definitions,
    source: "collins",
    sourceName: "柯林斯英汉双解",
    sourceUrl,
  };
}

/* 5. 牛津高阶词典 (Oxford Learner's Dictionaries HTML) */
async function lookupOxford(word: string): Promise<DictResult | null> {
  const slug = slugify(word);
  if (!slug) return null;
  const base = `https://www.oxfordlearnersdictionaries.com/definition/english/${slug}`;
  let html = "";
  let sourceUrl = base;

  for (const url of [base, `${base}_1`, `${base}_2`]) {
    try {
      html = await fetchText(url);
      if (html) {
        sourceUrl = url;
        break;
      }
    } catch {
      // 尝试下一个后缀
    }
  }
  if (!html) return null;

  const doc = parseHTML(html);
  const topPos = cleanText(
    doc.querySelector(".pos, .top-container .pos, .webtop .pos")?.textContent,
  );
  const definitions: DictDefinition[] = [];
  for (const sense of queryAll(
    doc,
    "li.sense, .senses_multiple > li, .senses > li, section .sense",
  ).slice(0, 6)) {
    const meaning = cleanText(sense.querySelector(".def")?.textContent);
    if (!meaning) continue;
    const example = cleanText(sense.querySelector(".x")?.textContent);
    definitions.push({
      pos: topPos || undefined,
      meaning,
      example: example || undefined,
    });
  }
  if (definitions.length === 0) return null;

  const phoneticUk = cleanText(
    doc.querySelector(".phons_br .phon, .pron-uk .phon")?.textContent,
  );
  const phoneticUs = cleanText(
    doc.querySelector(".phons_n_am .phon, .pron-us .phon")?.textContent,
  );
  const ukMp3 = normalizeUrl(
    doc.querySelector(".phons_br [data-src-mp3]")?.getAttribute("data-src-mp3") ||
      doc.querySelector("[data-src-mp3]")?.getAttribute("data-src-mp3"),
    "https://www.oxfordlearnersdictionaries.com",
  );
  const usMp3 = normalizeUrl(
    doc.querySelector(".phons_n_am [data-src-mp3]")?.getAttribute("data-src-mp3"),
    "https://www.oxfordlearnersdictionaries.com",
  );

  return {
    word,
    phoneticUk: phoneticUk || undefined,
    phoneticUs: phoneticUs || undefined,
    audioUrl: ukMp3 || usMp3 ? { uk: ukMp3, us: usMp3 } : undefined,
    definitions,
    source: "oxford",
    sourceName: "牛津高阶词典",
    sourceUrl,
  };
}

const ADAPTER_MAP: Record<
  DictSourceId,
  (word: string) => Promise<DictResult | null>
> = {
  youdao: lookupYoudao,
  bing: lookupBing,
  cambridge: lookupCambridge,
  collins: lookupCollins,
  oxford: lookupOxford,
};

function buildAudioList(
  word: string,
  results: DictResult[],
): { text: string; url: string }[] {
  let ukUrl = "";
  let usUrl = "";
  let ukPhon = "";
  let usPhon = "";

  for (const r of results) {
    if (!ukPhon && r.phoneticUk) ukPhon = r.phoneticUk;
    if (!usPhon && r.phoneticUs) usPhon = r.phoneticUs;
    if (!ukUrl && r.audioUrl?.uk) ukUrl = r.audioUrl.uk;
    if (!usUrl && r.audioUrl?.us) usUrl = r.audioUrl.us;
  }

  if (!ukUrl) ukUrl = youdaoVoiceUrl(word, 1);
  if (!usUrl) usUrl = youdaoVoiceUrl(word, 2);

  const audio: { text: string; url: string }[] = [];
  if (ukUrl) {
    audio.push({
      text: ukPhon ? `uk /${ukPhon.replace(/^\/|\/$/g, "")}/` : "uk",
      url: ukUrl,
    });
  }
  if (usUrl && usUrl !== ukUrl) {
    audio.push({
      text: usPhon ? `us /${usPhon.replace(/^\/|\/$/g, "")}/` : "us",
      url: usUrl,
    });
  }
  return audio;
}

function formatPlainResults(
  results: DictResult[],
  cfg: Pick2AnkiConfig,
): string {
  const sections: string[] = [];
  const activeResults = results.slice(0, cfg.maxSources);

  let ukPhon = "";
  let usPhon = "";
  for (const r of results) {
    if (!ukPhon && r.phoneticUk) ukPhon = r.phoneticUk.replace(/^\/|\/$/g, "");
    if (!usPhon && r.phoneticUs) usPhon = r.phoneticUs.replace(/^\/|\/$/g, "");
  }
  const phonParts: string[] = [];
  if (ukPhon) phonParts.push(`uk /${ukPhon}/`);
  if (usPhon) phonParts.push(`us /${usPhon}/`);
  if (phonParts.length > 0) sections.push(phonParts.join("  "));

  for (const r of activeResults) {
    const lines: string[] = [];
    if (activeResults.length > 1) lines.push(`【${r.sourceName}】`);

    const defs = r.definitions.slice(0, cfg.maxDefsPerSource);
    for (const d of defs) {
      const posPrefix = d.pos ? `[${d.pos}] ` : "";
      lines.push(
        d.zh ? `${posPrefix}${d.zh} — ${d.meaning}` : `${posPrefix}${d.meaning}`,
      );
      if (cfg.includeExamples && d.example && cfg.maxExamples > 0) {
        lines.push(`  例: ${d.example}${d.exampleZh ? ` (${d.exampleZh})` : ""}`);
      }
    }

    if (
      cfg.includeExamples &&
      cfg.maxExamples > 0 &&
      !defs.some((d) => d.example) &&
      r.examples &&
      r.examples.length > 0
    ) {
      for (const ex of r.examples.slice(0, cfg.maxExamples)) {
        lines.push(`  例: ${ex.en}${ex.zh ? ` (${ex.zh})` : ""}`);
      }
    }

    if (cfg.includeExtras && r.extras && r.extras.length > 0) {
      lines.push(`  [拓展] ${r.extras.join(" | ")}`);
    }

    sections.push(lines.join("\n"));
  }

  return sections.join("\n\n").trim();
}

function renderPick2AnkiHtml(
  word: string,
  results: DictResult[],
  cfg: Pick2AnkiConfig,
): string {
  const activeResults = results.slice(0, cfg.maxSources);
  const cardsHtml = activeResults
    .map((r, idx) => {
      const defs = r.definitions.slice(0, cfg.maxDefsPerSource);
      const defItemsHtml = defs
        .map((d) => {
          const posBadge = d.pos
            ? `<span style="display:inline-block;background:#1d4ed8;color:#ffffff;font-size:11px;font-weight:600;line-height:1.4;padding:1px 6px;border-radius:4px;margin-right:6px;vertical-align:1px;">${escapeHtml(d.pos)}</span>`
            : "";
          const mainDef = d.zh
            ? `<span style="color:#111827;font-weight:500;">${escapeHtml(d.zh)}</span> <span style="color:#4b5563;">${escapeHtml(d.meaning)}</span>`
            : `<span style="color:#111827;">${escapeHtml(d.meaning)}</span>`;
          const inlineEx =
            cfg.includeExamples && d.example && cfg.maxExamples > 0
              ? `<div style="margin:4px 0 2px 0;padding:5px 8px;background:#eef3f9;border-radius:6px;font-size:12px;line-height:1.5;color:#1f2937;">▪ ${highlightWordInSentence(d.example, word)}${d.exampleZh ? ` <span style="color:#1d4ed8;">${escapeHtml(d.exampleZh)}</span>` : ""}</div>`
              : "";
          return `<div style="margin:6px 0;font-size:13px;line-height:1.55;">${posBadge}${mainDef}${inlineEx}</div>`;
        })
        .join("");

      let moreExamplesHtml = "";
      if (
        cfg.includeExamples &&
        cfg.maxExamples > 0 &&
        r.examples &&
        r.examples.length > 0
      ) {
        const exList = r.examples
          .slice(0, cfg.maxExamples)
          .map(
            (ex) =>
              `<div style="margin:3px 0;font-size:12px;line-height:1.55;color:#1f2937;">▪ ${highlightWordInSentence(ex.en, word)}${ex.zh ? ` <span style="color:#1d4ed8;">${escapeHtml(ex.zh)}</span>` : ""}</div>`,
          )
          .join("");
        moreExamplesHtml = `
          <div style="margin-top:8px;">
            <div style="font-size:11px;color:#6b7280;margin-bottom:4px;">更多例句</div>
            <div style="background:#eef3f9;border-radius:7px;padding:7px 10px;">${exList}</div>
          </div>`;
      }

      const extrasHtml =
        cfg.includeExtras && r.extras && r.extras.length > 0
          ? `<div style="margin-top:7px;padding-top:6px;border-top:1px dashed #e5e7eb;font-size:11.5px;color:#4b5563;line-height:1.5;">${escapeHtml(r.extras.join(" · "))}</div>`
          : "";

      const divider =
        idx > 0
          ? "margin-top:10px;padding-top:10px;border-top:1px solid #e5e7eb;"
          : "";

      return `
        <div style="${divider}">
          <div style="font-size:13px;font-weight:700;color:#1d4ed8;line-height:1.4;">${escapeHtml(r.sourceName)}</div>
          <div style="font-size:11px;color:#9ca3af;margin:2px 0 6px 0;word-break:break-all;">${escapeHtml(r.sourceUrl)}</div>
          ${defItemsHtml}
          ${moreExamplesHtml}
          ${extrasHtml}
        </div>`;
    })
    .join("");

  return `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei',sans-serif;color:#111827;text-align:left;user-select:text;-webkit-user-select:text;">
      <div style="display:flex;align-items:center;justify-content:space-between;padding:2px 2px 6px 2px;border-bottom:1px solid #e5e7eb;margin-bottom:8px;">
        <span style="font-size:12px;color:#6b7280;font-weight:500;">📖 在线词典</span>
        <span style="font-size:13px;font-weight:700;color:#1d4ed8;">${escapeHtml(word)}</span>
      </div>
      <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:10px 12px;">
        ${cardsHtml}
      </div>
    </div>`;
}

async function translate(data: TranslateTask): Promise<void> {
  const word = data.raw.trim();
  if (!word) {
    throw new Error("Empty word for Pick2AnkiDict");
  }

  const cfg = readConfig();
  const settled = await Promise.all(
    cfg.sources.map(async (id) => {
      try {
        return await ADAPTER_MAP[id](word);
      } catch {
        return null;
      }
    }),
  );

  const validResults = settled.filter((r): r is DictResult => r !== null);
  if (validResults.length === 0) {
    throw new Error(`No dictionary definition found for "${word}"`);
  }

  data.audio = buildAudioList(word, validResults);
  data.result = formatPlainResults(validResults, cfg);
  setHtmlCache(word, renderPick2AnkiHtml(word, validResults, cfg));
}

function config(settings: AllowedSettingsMethods) {
  settings
    .addCheckboxSetting({
      prefKey: "pick2ankidict.youdao" as any,
      nameKey: "service-pick2ankidict-dialog-youdao" as any,
    })
    .addCheckboxSetting({
      prefKey: "pick2ankidict.bing" as any,
      nameKey: "service-pick2ankidict-dialog-bing" as any,
    })
    .addCheckboxSetting({
      prefKey: "pick2ankidict.cambridge" as any,
      nameKey: "service-pick2ankidict-dialog-cambridge" as any,
    })
    .addCheckboxSetting({
      prefKey: "pick2ankidict.collins" as any,
      nameKey: "service-pick2ankidict-dialog-collins" as any,
    })
    .addCheckboxSetting({
      prefKey: "pick2ankidict.oxford" as any,
      nameKey: "service-pick2ankidict-dialog-oxford" as any,
    })
    .addCheckboxSetting({
      prefKey: "pick2ankidict.includeExamples" as any,
      nameKey: "service-pick2ankidict-dialog-examples" as any,
    })
    .addCheckboxSetting({
      prefKey: "pick2ankidict.includeExtras" as any,
      nameKey: "service-pick2ankidict-dialog-extras" as any,
    })
    .addCheckboxSetting({
      prefKey: "pick2ankidict.enablePhrase" as any,
      nameKey: "service-pick2ankidict-dialog-phrase" as any,
    })
    .addNumberSetting({
      prefKey: "pick2ankidict.maxSources" as any,
      nameKey: "service-pick2ankidict-dialog-maxSources" as any,
      min: 1,
      max: 5,
      step: 1,
    })
    .addNumberSetting({
      prefKey: "pick2ankidict.maxExamples" as any,
      nameKey: "service-pick2ankidict-dialog-maxExamples" as any,
      min: 0,
      max: 5,
      step: 1,
    });
}

export const Pick2AnkiDict: TranslateService = {
  id: "pick2ankidict",
  type: "word",
  helpUrl: "https://github.com/soyami/zotero-pick2anki",
  translate,
  config,
};