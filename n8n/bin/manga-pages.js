#!/usr/bin/env node
// Turns the uploaded chapter files into the numbered pages the video is built from.
// Used by the "Prepare Pages" node of the n8n workflow "Manga & Manhwa to English Explainer Video (Gemini)".
//
//   node manga-pages.js <jobDir> <webtoon|pages>
//
// Input:  every image under <jobDir>/raw, in natural file-name order. ZIP files there are
//         extracted first (into a folder of the same name), and their images are used in order.
// Output: <jobDir>/pages/page_001.jpg, page_002.jpg, ... (used for the video),
//         <jobDir>/ai/page_001.jpg, ... (smaller copies sent to Gemini), and one line on stdout:
//         PAGES {"count":N,"mode":"...","sources":M,"stripHeight":H,"aiBytes":B,"aiQuality":Q}
//
// pages mode:   one output page per image, shrunk to fit 2000x1600.
// webtoon mode: all images are treated as one long vertical strip, scaled to WIDTH px wide,
//               and cut into single panels at the blank gutters between them. Stray speech
//               bubbles are merged into the nearest panel, very tall panels are split, and
//               blank margins around each panel are trimmed. Images whose width differs from
//               the chapter's usual width (scanlator credit cards, ads) always stay separate
//               panels, so they can be left out of the video cleanly.

'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const [jobDir, mode = 'webtoon'] = process.argv.slice(2);
if (!jobDir) {
  console.error('usage: node manga-pages.js <jobDir> <webtoon|pages>');
  process.exit(2);
}

const FF = process.env.FFMPEG || '/home/node/.n8n/bin/ffmpeg';
const WIDTH = 800; // strip width used for cutting and for the output screens
const MIN_GAP = 12; // a gutter must be at least this many blank rows
const BLANK_RANGE = 14; // a row is blank when its brightest and darkest pixel differ by less
const KEEP_MARGIN = 16; // blank rows kept above and below the content of each screen
const MIN_NOISE = 24; // content runs shorter than this (stray lines, specks) are dropped
const MIN_PANEL = 260; // shorter pieces (lone speech bubbles, captions) join a neighbouring panel
const MAX_PANEL = 2400; // taller panels are split into equal parts of at most SPLIT_TO rows
const SPLIT_TO = 1800;
const MAX_PAGES = 300; // Gemini gets every panel in one request
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.bmp']);
// Gemini takes all images inline in one request, capped at 20 MB including base64's 4/3 growth.
// The AI copies are re-encoded with these settings, in order, until they fit AI_BUDGET.
const AI_BUDGET = 12 * 1024 * 1024;
const AI_STEPS = [
  { w: 1200, h: 2000, q: 4 },
  { w: 1000, h: 2000, q: 6 },
  { w: 900, h: 1800, q: 9 },
  { w: 800, h: 1600, q: 12 },
  { w: 700, h: 1400, q: 16 },
];

const rawDir = path.join(jobDir, 'raw');
const pagesDir = path.join(jobDir, 'pages');
const aiDir = path.join(jobDir, 'ai');
fs.mkdirSync(pagesDir, { recursive: true });
fs.mkdirSync(aiDir, { recursive: true });

const natural = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
const FP = FF.replace(/ffmpeg$/, 'ffprobe');
const sourceWidth = (file) => {
  try {
    return Number(execFileSync(FP, ['-v', 'error', '-show_entries', 'stream=width', '-of', 'csv=p=0', file]).toString().trim().split('\n')[0]) || 0;
  } catch {
    return 0;
  }
};
const ff = (args, opts = {}) =>
  execFileSync(FF, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args], {
    maxBuffer: 1 << 30,
    ...opts,
  });

// 1. Extract ZIPs, then collect images in reading order.
for (const name of fs.readdirSync(rawDir).sort(natural)) {
  if (path.extname(name).toLowerCase() !== '.zip') continue;
  const target = path.join(rawDir, path.basename(name, path.extname(name)));
  fs.mkdirSync(target, { recursive: true });
  execFileSync('unzip', ['-o', '-q', path.join(rawDir, name), '-d', target]);
}

function listImages(dir, rel = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === '__MACOSX') continue;
    const full = path.join(dir, entry.name);
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listImages(full, relPath));
    else if (IMAGE_EXT.has(path.extname(entry.name).toLowerCase())) out.push({ full, rel: relPath });
  }
  return out;
}
const images = listImages(rawDir).sort((a, b) => natural(a.rel, b.rel));
if (!images.length) {
  console.error('No images found in the upload (supported: jpg, png, webp, avif, or a ZIP of them).');
  process.exit(1);
}

const baseName = (i) => `page_${String(i + 1).padStart(3, '0')}.jpg`;
const pageName = (i) => path.join(pagesDir, baseName(i));

// Writes ai/page_NNN.jpg for every page, as large as the request budget allows.
function makeAiCopies(count) {
  let total = 0;
  for (const step of AI_STEPS) {
    total = 0;
    for (let i = 0; i < count; i++) {
      const out = path.join(aiDir, baseName(i));
      ff([
        '-i', pageName(i), '-frames:v', '1',
        '-vf', `scale='min(${step.w},iw)':'min(${step.h},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`,
        '-q:v', String(step.q), out,
      ]);
      total += fs.statSync(out).size;
    }
    if (total <= AI_BUDGET) return { aiBytes: total, aiQuality: step.q };
  }
  console.error(`The pages are too large for one Gemini request (${(total / 1048576).toFixed(1)} MB even when shrunk). Split the chapter into parts.`);
  process.exit(1);
}
const report = (extra) =>
  console.log(`PAGES ${JSON.stringify({ mode, sources: images.length, ...extra, ...makeAiCopies(extra.count) })}`);

// 2a. Manga pages: one page per image.
if (mode !== 'webtoon') {
  if (images.length > MAX_PAGES) {
    console.error(`${images.length} pages; the limit is ${MAX_PAGES}. Split the chapter into parts.`);
    process.exit(1);
  }
  images.forEach((img, i) => {
    ff([
      '-i', img.full, '-frames:v', '1',
      '-vf', "scale='min(2000,iw)':'min(1600,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuvj420p",
      '-q:v', '3', pageName(i),
    ]);
  });
  report({ count: images.length });
  process.exit(0);
}

// 2b. Webtoon: measure every row of the strip.
const SCALE = `scale=${WIDTH}:-2:flags=area`;
const parts = []; // { full, top, height } in strip coordinates
const blankRows = [];
const leftEdge = [];
const rightEdge = [];
let stripHeight = 0;
for (const img of images) {
  const gray = ff(['-i', img.full, '-frames:v', '1', '-vf', `${SCALE},format=gray`, '-f', 'rawvideo', 'pipe:1']);
  const height = gray.length / WIDTH;
  if (!Number.isInteger(height) || height === 0) {
    console.error(`Could not read ${img.rel}`);
    process.exit(1);
  }
  for (let y = 0; y < height; y++) {
    let lo = 255;
    let hi = 0;
    const row = y * WIDTH;
    for (let x = 0; x < WIDTH; x += 2) {
      const v = gray[row + x];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    const isBlank = hi - lo < BLANK_RANGE;
    blankRows.push(isBlank ? 1 : 0);
    // Where the content starts and ends in this row (to trim blank side margins).
    let l = 0;
    let r = WIDTH - 1;
    if (!isBlank) {
      const bgL = gray[row];
      const bgR = gray[row + WIDTH - 1];
      while (l < WIDTH - 1 && Math.abs(gray[row + l] - bgL) < BLANK_RANGE) l++;
      while (r > l && Math.abs(gray[row + r] - bgR) < BLANK_RANGE) r--;
    }
    leftEdge.push(l);
    rightEdge.push(r);
  }
  parts.push({ full: img.full, top: stripHeight, height, width: sourceWidth(img.full) });
  stripHeight += height;
}
const blank = Uint8Array.from(blankRows);

// Rows where a panel must end: both edges of every image whose width is not the chapter's
// usual width. Skipped when widths vary a lot (then images are not slices of one strip).
const forcedCuts = new Set();
{
  const widths = parts.map((p) => p.width).filter(Boolean).sort((a, b) => a - b);
  const median = widths[Math.floor(widths.length / 2)] || 0;
  const odd = parts.filter((p) => p.width && Math.abs(p.width - median) > median * 0.02);
  if (median && odd.length <= Math.max(2, parts.length * 0.3)) {
    for (const p of odd) {
      forcedCuts.add(p.top);
      forcedCuts.add(p.top + p.height);
    }
  }
}
const cutBetween = (a, b) => [...forcedCuts].some((c) => c > a && c < b);

// 3. Find the panels: runs of content separated by blank gutters of at least MIN_GAP rows.
function contentRuns() {
  const runs = [];
  let y = 0;
  while (y < stripHeight) {
    while (y < stripHeight && blank[y]) y++;
    if (y >= stripHeight) break;
    const a = y;
    let last = y;
    while (y < stripHeight) {
      if (!blank[y]) {
        last = y++;
        continue;
      }
      let r = y;
      while (r < stripHeight && blank[r]) r++;
      if (r - y >= MIN_GAP || r >= stripHeight) break;
      y = r;
    }
    if (last + 1 - a >= MIN_NOISE) runs.push([a, last + 1]);
  }
  return runs;
}

function findPanels(minPanel) {
  // Content runs, also cut at the forced cuts (edges of odd-width images).
  const runs = [];
  for (const [a, b] of contentRuns()) {
    let start = a;
    for (const c of [...forcedCuts].filter((c) => c > a && c < b).sort((x, y) => x - y)) {
      if (c - start >= MIN_NOISE) runs.push([start, c]);
      start = c;
    }
    if (b - start >= MIN_NOISE) runs.push([start, b]);
  }
  // Merge pieces that are too short to stand alone into the neighbour across the smaller gap
  // (never across a forced cut).
  const stuck = new Set();
  for (;;) {
    let idx = -1;
    for (let i = 0; i < runs.length; i++) {
      const h = runs[i][1] - runs[i][0];
      if (h < minPanel && !stuck.has(runs[i][0]) && (idx < 0 || h < runs[idx][1] - runs[idx][0])) idx = i;
    }
    if (idx < 0 || runs.length < 2) break;
    const okPrev = idx > 0 && !cutBetween(runs[idx - 1][0], runs[idx][1]);
    const okNext = idx < runs.length - 1 && !cutBetween(runs[idx][0], runs[idx + 1][1]);
    const gapPrev = okPrev ? runs[idx][0] - runs[idx - 1][1] : Infinity;
    const gapNext = okNext ? runs[idx + 1][0] - runs[idx][1] : Infinity;
    if (gapPrev === Infinity && gapNext === Infinity) {
      stuck.add(runs[idx][0]); // stays as it is
      continue;
    }
    const lo = gapPrev <= gapNext ? idx - 1 : idx;
    runs.splice(lo, 2, [runs[lo][0], runs[lo + 1][1]]);
  }
  // Split very tall panels into equal parts.
  const panels = [];
  for (const [a, b] of runs) {
    const parts = Math.ceil((b - a) / (b - a > MAX_PANEL ? SPLIT_TO : Infinity)) || 1;
    for (let k = 0; k < parts; k++) {
      panels.push([a + Math.round(((b - a) * k) / parts), a + Math.round(((b - a) * (k + 1)) / parts)]);
    }
  }
  return panels;
}

let runs = [];
for (const factor of [1, 1.5, 2, 3, 4]) {
  runs = findPanels(Math.round(MIN_PANEL * factor));
  if (runs.length <= MAX_PAGES) break;
}
if (runs.length > MAX_PAGES) {
  console.error(`The chapter is too long (${runs.length} panels). Split it into parts.`);
  process.exit(1);
}

// Add a small margin around each panel and trim blank side margins.
const even = (v) => v & ~1; // yuv420 needs even sizes
const screens = runs.map(([a, b], i) => {
  const prevEnd = i > 0 ? runs[i - 1][1] : 0;
  const nextStart = i < runs.length - 1 ? runs[i + 1][0] : stripHeight;
  const top = even(Math.max(prevEnd, a - KEEP_MARGIN));
  const bottom = even(Math.min(nextStart, b + KEEP_MARGIN));
  let left = WIDTH;
  let right = 0;
  for (let y = a; y < b; y++) {
    if (blank[y]) continue;
    left = Math.min(left, leftEdge[y]);
    right = Math.max(right, rightEdge[y]);
  }
  left = even(Math.max(0, left - KEEP_MARGIN));
  right = Math.min(WIDTH, even(right + KEEP_MARGIN + 2));
  if (right - left < WIDTH * 0.3) {
    left = 0;
    right = WIDTH;
  }
  return [top, bottom, left, right];
});

// 4. Write each panel, stacking crops when it spans two or more source images.
screens.forEach(([top, bottom, left, right], i) => {
  const pieces = parts.filter((p) => p.top < bottom && p.top + p.height > top);
  const args = [];
  const filters = [];
  pieces.forEach((p, k) => {
    const y0 = Math.max(top, p.top) - p.top;
    const y1 = Math.min(bottom, p.top + p.height) - p.top;
    args.push('-i', p.full);
    filters.push(`[${k}:v]${SCALE},crop=${WIDTH}:${y1 - y0}:0:${y0}[p${k}]`);
  });
  const stack =
    pieces.length > 1
      ? `${pieces.map((_, k) => `[p${k}]`).join('')}vstack=inputs=${pieces.length},crop=${right - left}:${bottom - top}:${left}:0,format=yuvj420p[out]`
      : `[p0]crop=${right - left}:${bottom - top}:${left}:0,format=yuvj420p[out]`;
  ff([...args, '-filter_complex', `${filters.join(';')};${stack}`, '-map', '[out]', '-frames:v', '1', '-q:v', '3', pageName(i)]);
});

report({ count: screens.length, stripHeight });
