#!/usr/bin/env node
// Fetches the chapter text for the n8n workflow "Novel to Story Video (Gemini)".
// Run by the "Fetch Chapters" node:
//
//   node novel-fetch.js <jobDir>/job.json
//
// job.json (written by "Prepare Job"):
//   { jobDir, url, chapterCount, pastedText, seriesTitle, seriesRoot, engine, comfyUrl, styleKey }
//
// - Downloads the chapter at `url`, pulls the story text out of the page, then follows the
//   site's "Next chapter" link until it has `chapterCount` chapters.
// - When a site blocks the download (Cloudflare and similar) or no story text is found,
//   it asks the free Jina Reader (r.jina.ai) for the page instead.
// - With `pastedText`, no page is downloaded: the pasted text is the chapter.
// - Loads the series bible (characters, places, story so far) from
//   <seriesRoot>/<seriesSlug>/bible.json, so every chapter of a novel draws the same faces.
// - With engine 'comfyui', checks that ComfyUI answers before any Gemini quota is spent.
//
// Writes <jobDir>/story.json and prints: RESULT {"seriesSlug":...,"chapters":...,"words":...}

'use strict';
const fs = require('fs');
const path = require('path');

const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const MAX_CHAPTERS = 10;
const MIN_WORDS = 250; // less than this is not a chapter (a blocked page, an index, a login wall)
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const words = (t) => (String(t).match(/\S+/g) || []).length;
const slugify = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);

// ---------- HTML helpers (no dependencies: the n8n container has none to spare) ----------
const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', middot: '·', bull: '•',
  copy: '©', reg: '®', trade: '™', times: '×', deg: '°', shy: '',
};
function decode(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ' ';
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

// Story text from a piece of HTML: paragraphs and line breaks become new lines.
function htmlToText(html) {
  const text = decode(
    String(html)
      .replace(/<(script|style|noscript|svg|iframe|button|select|form|template)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|h[1-6]|li|blockquote|section|article|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  );
  return cleanLines(text);
}

// Lines that are site furniture, not story: credits, links, "report this chapter", ads.
const JUNK =
  /^(advertisement|sponsored|share( this)?|bookmark|report( chapter| error)?|prev(ious)?( chapter)?|next( chapter)?|table of contents|index|comments?|tip:|a\s?\/\s?a)$|patreon|discord\.gg|ko-?fi|please (report|support|read|bookmark|whitelist)|read (the )?(latest|more|it) (chapters? )?(at|on)|(translated|edited|proofread) by|translator:|editor:|tl note|if you (find|found) any errors|this (chapter|content) (is|was) (taken|stolen|from)|novel ?(bin|full|fire|pub)|lightnovel|webnovel\.com|royalroad\.com|use arrow keys|chapter \d+ end/i;
function cleanLines(text) {
  return String(text)
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/[ \t ]+/g, ' ').trim())
    .filter((l) => l && !(l.length < 140 && JUNK.test(l)))
    .join('\n')
    .replace(/\n{2,}/g, '\n');
}

// Inner HTML of the first element whose id or class matches, found by counting nested tags.
function elementByAttr(html, attr, pattern) {
  const open = new RegExp(`<(div|article|section|main|td)\\b[^>]*\\b${attr}\\s*=\\s*["']([^"']*)["'][^>]*>`, 'gi');
  let m;
  while ((m = open.exec(html))) {
    const value = m[2];
    if (!pattern.test(attr === 'class' ? ` ${value} ` : value)) continue;
    const tag = m[1].toLowerCase();
    const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
    re.lastIndex = m.index + m[0].length;
    let depth = 1;
    let t;
    while ((t = re.exec(html))) {
      if (t[0].endsWith('/>')) continue;
      depth += t[1] ? -1 : 1;
      if (depth === 0) return html.slice(m.index + m[0].length, t.index);
    }
    return html.slice(m.index + m[0].length);
  }
  return null;
}

// Story containers of common novel sites, tried before the generic search.
const KNOWN = [
  ['class', / chapter-content /], // Royal Road, Wuxiaworld
  ['id', /^chr-content$|^chapter-content$|^chaptercontent$/i], // NovelBin, NovelFull, ...
  ['id', /^chp_raw$/], // Scribble Hub
  ['id', /^storytext$/], // FanFiction.net
  ['class', / cha-words | chapter_content | chapter__content | reading-content | text-left /],
  ['class', / txt /], // FreeWebNovel
  ['class', / entry-content | userstuff /], // WordPress translator blogs, AO3
  ['id', /^content$|^chapter$|^article$/i],
];

// Generic search: the run of <p> paragraphs with the most text, where paragraphs that sit
// close together in the page belong to the same run.
function paragraphRun(html) {
  const re = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
  let m;
  let best = { text: '', n: 0 };
  let cur = { parts: [], end: -1 };
  const flush = () => {
    const text = cleanLines(cur.parts.join('\n'));
    if (words(text) > words(best.text)) best = { text, n: cur.parts.length };
    cur = { parts: [], end: -1 };
  };
  while ((m = re.exec(html))) {
    if (cur.end >= 0 && m.index - cur.end > 1500) flush();
    cur.parts.push(htmlToText(m[1]).replace(/\n/g, ' '));
    cur.end = m.index + m[0].length;
  }
  flush();
  return best.text;
}

function extractStory(html) {
  const body = String(html).replace(/<(header|footer|nav|aside)\b[\s\S]*?<\/\1>/gi, ' ');
  let best = '';
  for (const [attr, pattern] of KNOWN) {
    const inner = elementByAttr(body, attr, pattern);
    if (!inner) continue;
    const text = htmlToText(inner);
    if (words(text) >= MIN_WORDS && words(text) > words(best)) best = text;
    if (words(best) >= MIN_WORDS) break;
  }
  const generic = paragraphRun(body);
  if (words(generic) > words(best) * 1.3) best = generic;
  return best;
}

function pageTitle(html) {
  const og = /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(html);
  const h1 = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const pick = (m) => (m ? decode(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : '');
  return { og: pick(og), h1: pick(h1), title: pick(title) };
}

// The "Next chapter" link: rel="next" first, then id/class names with "next", then link text.
function nextLink(html, base) {
  const links = [];
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const attrs = m[1];
    const href = /\bhref\s*=\s*["']([^"'#][^"']*)["']/i.exec(attrs);
    if (!href || /^(javascript|mailto):/i.test(href[1])) continue;
    const text = decode(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    const idClass = (/\b(?:id|class)\s*=\s*["']([^"']*)["']/gi.exec(attrs) || [])[1] || '';
    let score = 0;
    if (/\brel\s*=\s*["'][^"']*\bnext\b/i.test(attrs)) score = 4;
    else if (/next[-_ ]?(chap|chapter|page|ch)?\b|\bnext\b/i.test(idClass) && !/prev/i.test(idClass)) score = 3;
    else if (/^next( chapter)?\s*[>»→]*$|^next\s*chapter|^[>»→]+$/i.test(text)) score = 2;
    else if (/\bnext\b/i.test(text) && !/prev/i.test(text) && text.length < 30) score = 1;
    if (!score) continue;
    try {
      const url = new URL(decode(href[1]), base);
      if (url.host === new URL(base).host && url.href !== base) links.push({ url: url.href, score });
    } catch {
      /* not a URL */
    }
  }
  links.sort((a, b) => b.score - a.score);
  return links[0]?.url || null;
}

// Next link in Jina Reader markdown: [Next Chapter](https://...)
function nextLinkMarkdown(md, base) {
  const re = /\[([^\]]{0,40})\]\((https?:\/\/[^)\s]+)\)/g;
  let m;
  while ((m = re.exec(md))) {
    if (/^\s*next\b|next\s*chapter|^\s*[>»→]+\s*$/i.test(m[1]) && !/prev/i.test(m[1])) {
      try {
        if (new URL(m[2]).host === new URL(base).host) return m[2];
      } catch {
        /* skip */
      }
    }
  }
  return null;
}

function markdownToText(md) {
  return cleanLines(
    String(md)
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ') // images
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // links -> their text
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/^\s*[-*_]{3,}\s*$/gm, '')
      .replace(/[*_]{1,3}([^*_\n]+)[*_]{1,3}/g, '$1'),
  );
}

async function get(url, headers = {}) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      ...headers,
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(45000),
  });
  const body = await res.text();
  return { status: res.status, body, url: res.url || url };
}

const BLOCKED = /just a moment|cf-chl|challenge-platform|attention required|access denied|enable javascript and cookies|captcha/i;

// One chapter: { url, title, text, next, via }
async function fetchChapter(url) {
  let direct = null;
  try {
    const r = await get(url);
    const blocked = r.status >= 400 || (BLOCKED.test(r.body.slice(0, 5000)) && words(extractStory(r.body)) < MIN_WORDS);
    if (!blocked) {
      const text = extractStory(r.body);
      direct = { url: r.url, titles: pageTitle(r.body), text, next: nextLink(r.body, r.url), via: 'direct' };
      if (words(text) >= MIN_WORDS) return direct;
    } else {
      console.log(`  ${url}: the site blocked the download (HTTP ${r.status}); trying Jina Reader`);
    }
  } catch (error) {
    console.log(`  ${url}: ${error.message}; trying Jina Reader`);
  }
  // Jina Reader loads the page on its side (free, no key, about 20 pages a minute). Ask for the
  // page's HTML first, so the same story search runs on it; markdown is the last resort.
  for (const format of ['html', 'markdown']) {
    try {
      const r = await get(`https://r.jina.ai/${url}`, { Accept: 'text/plain', 'X-Return-Format': format });
      if (r.status >= 400) {
        console.log(`  Jina Reader (${format}): HTTP ${r.status}`);
        continue;
      }
      const titleLine = /^Title:\s*(.+)$/m.exec(r.body);
      const t = titleLine ? titleLine[1].trim() : '';
      let found;
      if (format === 'html') {
        const html = r.body.replace(/^[\s\S]*?(?=<(!doctype|html|head|body)\b)/i, '');
        const titles = pageTitle(html);
        found = { url, titles: titles.title || titles.og ? titles : { og: '', h1: titles.h1, title: t }, text: extractStory(html), next: nextLink(html, url), via: 'jina' };
      } else {
        const md = r.body.replace(/^[\s\S]*?Markdown Content:\s*/m, '');
        found = { url, titles: { og: '', h1: '', title: t }, text: markdownToText(md), next: nextLinkMarkdown(md, url), via: 'jina' };
      }
      if (words(found.text) >= MIN_WORDS && (!direct || words(found.text) > words(direct.text))) return found;
    } catch (error) {
      console.log(`  Jina Reader (${format}): ${error.message}`);
    }
  }
  if (direct && words(direct.text) > 80) return direct;
  throw new Error(
    `No chapter text found at ${url}. The site may need a login or block downloads; paste the chapter text into the form instead.`,
  );
}

// Novel key from the link: the path up to the chapter part, e.g.
// royalroad.com/fiction/123/the-novel/chapter/456/ch-1 -> "the-novel".
const GENERIC = /^(novel|novels|book|books|fiction|series|read|story|stories|works|b|n|s|en|novel-book|light-novel|web-novel|manga)$/i;
function slugFromUrl(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const cut = parts.findIndex((p) => /chapter|chap[-_.]?\d|^ch[-_.]?\d|^c\d+$|^episode|^ep[-_.]?\d/i.test(p));
    const head = cut >= 0 ? parts.slice(0, cut) : parts.slice(0, -1);
    const named = head.filter((p) => !GENERIC.test(p) && /[a-z]{2}/i.test(p));
    const pick = named.length ? named[named.length - 1] : head.join('-');
    return slugify(pick.replace(/^\d+[-_]/, '').replace(/\.html?$/, ''));
  } catch {
    return '';
  }
}

function chapterTitle(titles, text) {
  const first = String(text).split('\n')[0] || '';
  for (const t of [titles.h1, titles.og, titles.title]) {
    if (/chapter|ch\.?\s*\d|episode|prologue|epilogue/i.test(t)) return t.slice(0, 120);
  }
  if (/^(chapter|ch\.?)\s*\d/i.test(first)) return first.slice(0, 120);
  return (titles.h1 || titles.og || titles.title || '').slice(0, 120);
}

// Series name from the page title: "Chapter 3: X - The Novel | Site" -> "The Novel".
// The part that matches the novel's name in the link wins; otherwise the last part that is
// neither the site nor the chapter (titles usually read "chapter - novel | site").
function seriesFromTitles(titles, urlSlug) {
  const raw = titles.title || titles.og || '';
  const parts = raw.split(/\s+[|–—-]\s+|\s*\|\s*/).map((s) => s.trim()).filter(Boolean);
  const site = /royal ?road|novel ?(bin|full|fire|pub|updates)|webnovel|wuxiaworld|scribble ?hub|fanfiction|archive of our own|free ?web ?novel|light ?novel|read (free )?online/i;
  const cand = parts.filter((p) => !site.test(p) && !/^(chapter|ch\.?|episode)\s*\d|^\d+[.:]\s|chapter \d/i.test(p));
  if (urlSlug) {
    const match = cand.find((p) => slugify(p) === urlSlug || (slugify(p).length > 3 && urlSlug.includes(slugify(p))));
    if (match) return match;
  }
  return cand.length > 1 ? cand[cand.length - 1] : cand[0] || '';
}

async function checkComfy() {
  if (job.engine !== 'comfyui') return;
  try {
    const res = await fetch(`${job.comfyUrl}/system_stats`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (error) {
    throw new Error(
      `ComfyUI does not answer at ${job.comfyUrl} (${error.message}). Start it on the Mac (comfyui/start.sh), or pick the Pollinations image engine in the form.`,
    );
  }
}

(async () => {
  await checkComfy();
  const chapters = [];
  let seriesGuess = '';
  if (String(job.pastedText || '').trim()) {
    const text = cleanLines(job.pastedText);
    chapters.push({ n: 1, title: String(job.chapterTitle || '').trim(), url: job.url || '', text, words: words(text), via: 'pasted' });
  } else {
    if (!/^https?:\/\//i.test(String(job.url || ''))) throw new Error('Give a chapter link (https://...) or paste the chapter text.');
    const count = Math.min(MAX_CHAPTERS, Math.max(1, Number(job.chapterCount) || 1));
    let url = job.url.trim();
    const seen = new Set();
    for (let i = 0; i < count && url && !seen.has(url); i++) {
      seen.add(url);
      if (i) await sleep(1500); // be gentle with the site
      const c = await fetchChapter(url);
      if (!seriesGuess) seriesGuess = seriesFromTitles(c.titles, slugFromUrl(job.url));
      chapters.push({ n: i + 1, title: chapterTitle(c.titles, c.text), url: c.url, text: c.text, words: words(c.text), via: c.via });
      console.log(`chapter ${i + 1}/${count}: ${chapters[i].title || '(no title)'} - ${chapters[i].words} words (${c.via})`);
      url = c.next;
    }
    if (chapters.length < count) console.log(`stopped after ${chapters.length} chapter(s): no further "Next chapter" link`);
  }

  const seriesTitle = String(job.seriesTitle || '').trim() || seriesGuess || 'Untitled novel';
  const seriesSlug = slugify(job.seriesTitle) || slugFromUrl(job.url) || slugify(seriesGuess) || 'untitled-novel';
  const seriesDir = path.join(job.seriesRoot, seriesSlug);
  let bible = null;
  try {
    bible = JSON.parse(fs.readFileSync(path.join(seriesDir, 'bible.json'), 'utf8'));
  } catch {
    bible = null; // first chapter of this series
  }

  const story = {
    seriesTitle: bible?.seriesTitle && !job.seriesTitle ? bible.seriesTitle : seriesTitle,
    seriesSlug,
    seriesDir,
    chapters,
    words: chapters.reduce((a, c) => a + c.words, 0),
    bible,
  };
  fs.writeFileSync(path.join(job.jobDir, 'story.json'), JSON.stringify(story));
  console.log(
    `RESULT ${JSON.stringify({ seriesTitle: story.seriesTitle, seriesSlug, chapters: chapters.length, words: story.words, knownCharacters: bible?.characters?.length || 0, via: [...new Set(chapters.map((c) => c.via))].join(',') })}`,
  );
})().catch((error) => {
  console.error(error.message || String(error));
  process.exit(1);
});
