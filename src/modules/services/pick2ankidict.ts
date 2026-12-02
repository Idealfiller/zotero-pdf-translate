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
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

const HTTP_TIMEOUT_MS = 8000;

// 缓存每个词的富文本卡片 HTML，供 popup.ts 渲染 Pick2Anki 风格背景卡片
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

function cleanText(text?: string | null): string {
  if (!text) return "";
  return text.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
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
    return safeSentence.replace(re, '<strong style="font-weight:700;color:#111827;">$1</strong>');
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
      Accept:
        "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
    timeout: HTTP_TIMEOUT_MS,
    successCodes: [200],
  });
  return res.responseText || "";
}

function youdaoVoiceUrl(word: string, type: 1 | 2): string {
  return `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(word)}&type=${type}`;
}

/* 1. 有道词典 (Youdao JSON API: 柯林斯双解 + 简明释义 + 双语例句 + 发音) */
async function lookupYoudao(word: string): Promise<DictResult | null> {
  const apiUrl = `https://dict.youdao.com/jsonapi?q=${encodeURIComponent(word)}&doctype=json&jsonversion=4`;
  const sourceUrl = `https://dict.youdao.com/result?word=${encodeURIComponent(word)}&lang=en`;
  const rawText = await fetchText(apiUrl);
  if (!rawText) return null;

  let json: any;
  try {
    json = JSON.parse(rawText);
  } catch {
    return null;
  }

  const definitions: DictDefinition[] = [];
  const examples: DictExample[] = [];
  const extras: string[] = [];
  let phoneticUk = "";
  let phoneticUs = "";
  const audioUrl: DictAudioUrl = {};

  const simpleWord = json?.simple?.word?.[0];
  if (simpleWord) {
    if (simpleWord.ukphone) phoneticUk = cleanText(simpleWord.ukphone);
    if (simpleWord.usphone) phoneticUs = cleanText(simpleWord.usphone);
    if (simpleWord.ukspeech) {
      audioUrl.uk = `https://dict.youdao.com/dictvoice?audio=${simpleWord.ukspeech}`;
    }
    if (simpleWord.usspeech) {
      audioUrl.us = `https://dict.youdao.com/dictvoice?audio=${simpleWord.usspeech}`;
    }
  }

  const gramcats = json?.collins_primary?.gramcat;
  if (Array.isArray(gramcats) && gramcats.length > 0) {
    for (const gram of gramcats) {
      const pos = cleanText(gram?.partofspeech);
      if (!phoneticUk && gram?.pronunciation) {
        phoneticUk = cleanText(gram.pronunciation);
      }
      if (!audioUrl.uk && gram?.audiourl) {
        audioUrl.uk = gram.audiourl;
      }
      if (!Array.isArray(gram?.senses)) continue;
      for (const sense of gram.senses) {
        const enDef = cleanText(sense?.definition);
        const zhDef = cleanText(sense?.word);
        const exEn = cleanText(sense?.examples?.[0]?.example);
        const exZh = cleanText(sense?.examples?.[0]?.sense?.word);
        if (enDef || zhDef) {
          definitions.push({
            pos: pos || undefined,
            meaning: enDef || zhDef,
            zh: enDef && zhDef ? zhDef : undefined,
            example: exEn || undefined,
            exampleZh: exZh || undefined,
          });
        }
      }
    }
  }

  const ecWord = json?.ec?.word?.[0];
  if (ecWord) {
    if (!phoneticUk && ecWord.ukphone) phoneticUk = cleanText(ecWord.ukphone);
    if (!phoneticUs && ecWord.usphone) phoneticUs = cleanText(ecWord.usphone);
    if (!audioUrl.uk && ecWord.ukspeech) {
      audioUrl.uk = `https://dict.youdao.com/dictvoice?audio=${ecWord.ukspeech}`;
    }
    if (!audioUrl.us && ecWord.usspeech) {
      audioUrl.us = `https://dict.youdao.com/dictvoice?audio=${ecWord.usspeech}`;
    }
    if (definitions.length === 0 && Array.isArray(ecWord.trs)) {
      for (const trItem of ecWord.trs) {
        const rawLine = cleanText(trItem?.tr?.[0]?.l?.i?.[0]);
        if (!rawLine) continue;
        const posMatch = rawLine.match(/^([a-zA-Z]+\.)\s*(.+)$/);
        if (posMatch) {
          definitions.push({ pos: posMatch[1], meaning: posMatch[2] });
        } else {
          definitions.push({ meaning: rawLine });
        }
      }
    }
    if (Array.isArray(ecWord.wfs) && ecWord.wfs.length > 0) {
      const forms = ecWord.wfs
        .map((w: any) =>
          w?.wf?.name && w?.wf?.value ? `${w.wf.name}: ${w.wf.value}` : "",
        )
        .filter(Boolean);
      if (forms.length > 0) extras.push(forms.join(" | "));
    }
  }

  if (Array.isArray(json?.ec?.exam_type) && json.ec.exam_type.length > 0) {
    extras.unshift(json.ec.exam_type.join(" / "));
  }

  const sentPairs = json?.blng_sents_part?.["sentence-pair"];
  if (Array.isArray(sentPairs)) {
    for (const pair of sentPairs.slice(0, 3)) {
      const en = cleanText(pair?.sentence);
      const zh = cleanText(pair?.["sentence-translation"]);
      if (en) examples.push({ en, zh: zh || undefined });
    }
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
    examples,
    extras,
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

/**
 * 渲染 Pick2Anki 风格的结构化富文本卡片 HTML：
 * - 顶部栏：📖 在线词典 + 蓝字词头
 * - 分词典卡片：蓝色标题 + 灰色来源链接 + 蓝底白字词性徽章 + 释义
 * - 浅蓝灰圆角例句框：加粗命中单词 + 蓝字中文翻译
 */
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
        idx > 0 ? "margin-top:10px;padding-top:10px;border-top:1px solid #e5e7eb;" : "";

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