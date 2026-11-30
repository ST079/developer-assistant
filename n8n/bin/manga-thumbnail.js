#!/usr/bin/env node
// YouTube thumbnail (1280x720) for the n8n workflow "Manga & Manhwa to English Explainer Video (Gemini)".
// Style: up to three character panels side by side, split by glowing jagged "torn" lines,
// one big yellow word under each panel (thick black outline), and a red tag in the top-left corner.
//
// Used by manga-render.js. Also runs on its own, e.g. to redo a thumbnail with other panels or words:
//   node manga-thumbnail.js <jobDir> <out.jpg> <panel,panel,panel> <WORD,WORD,WORD> [TAG] [top,middle,bottom]
// Panels are numbers of <jobDir>/pages/page_NNN.jpg.

'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const TW = 1280;
const TH = 720;
const FONT = process.env.THUMB_FONT || 'Impact';
const NARROW = FONT === 'Impact' ? 0.5 : 0.66; // average capital width per font size, after \fscx
const FONTS = path.join(__dirname, 'fonts');
const YELLOW = '&H2FD4FF&'; // #FFD42F (ASS colours are &HBBGGRR&)
const TAG_RED = '&H2B3BFF&'; // #FF3B2B
const GLOW = '&HFFE04A&'; // #4AE0FF
const ZOOM = 1.25; // panels are shown a little closer than "just covering" their column

const clean = (s) =>
  String(s || '')
    .toUpperCase()
    .replace(/[{}\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

// A jagged, glowing vertical line at x, as ASS drawing commands (deterministic jitter).
function tornLine(x, seed, width) {
  let r = seed;
  const rand = () => {
    r = (r * 9301 + 49297) % 233280;
    return r / 233280;
  };
  const pts = [];
  for (let y = -20; y <= TH + 20; y += 34) pts.push([x + (rand() - 0.5) * 22, y]);
  const left = pts.map(([px, py]) => `${(px - width / 2).toFixed(1)} ${py}`);
  const right = pts.reverse().map(([px, py]) => `${(px + width / 2 + (rand() - 0.5) * 3).toFixed(1)} ${py}`);
  return `m ${left[0]} l ${left.slice(1).join(' ')} ${right.join(' ')}`;
}

// Vertical crop offset for a panel scaled to cover w x TH: the window with the least
// near-white area (speech bubbles, captions, blank gutters), slightly preferring the upper part.
function bestCropY(FF, file, w, env) {
  const probe = execFileSync(FF.replace(/ffmpeg$/, 'ffprobe'), ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], { env })
    .toString()
    .trim()
    .split(',')
    .map(Number);
  const scale = Math.max(w / probe[0], TH / probe[1]) * ZOOM;
  const hs = Math.round(probe[1] * scale);
  const ws = Math.round(probe[0] * scale);
  if (hs - TH < 8) return { y: 0, hs, ws };
  const S = 8; // analyse at 1/8 size
  const gw = Math.max(1, Math.round(ws / S));
  const x0 = Math.floor((gw - Math.round(w / S)) / 2); // only the columns that stay visible
  const x1 = x0 + Math.round(w / S);
  const gh = Math.max(1, Math.round(hs / S));
  const gray = execFileSync(FF, ['-nostdin', '-loglevel', 'error', '-i', file, '-vf', `scale=${gw}:${gh},format=gray`, '-f', 'rawvideo', 'pipe:1'], {
    env,
    maxBuffer: 1 << 26,
  });
  const rowWhite = new Float64Array(gh);
  for (let y = 0; y < gh; y++) {
    let c = 0;
    for (let x = x0; x < x1; x++) if (gray[y * gw + x] > 225) c++;
    rowWhite[y] = c / Math.max(1, x1 - x0);
  }
  const win = Math.round(TH / S);
  let best = 0;
  let bestScore = Infinity;
  for (let y0 = 0; y0 + win <= gh; y0++) {
    let white = 0;
    for (let y = y0; y < y0 + win; y++) white += rowWhite[y];
    const score = white / win + 0.15 * Math.abs(y0 / Math.max(1, gh - win) - 0.3);
    if (score < bestScore) {
      bestScore = score;
      best = y0;
    }
  }
  return { y: Math.min(hs - TH, best * S), hs, ws };
}

// focus: for each panel, where the face is: 'top', 'middle' or 'bottom' (otherwise the crop avoids bubbles).
function makeThumbnail({ jobDir, out, panels, words = [], focus = [], tag = '', ffmpeg }) {
  const FF = ffmpeg || '/home/node/.n8n/bin/ffmpeg';
  const env = { ...process.env, FONTCONFIG_FILE: path.join(__dirname, 'fonts.conf') };
  const list = panels.filter((n) => fs.existsSync(path.join(jobDir, 'pages', `page_${String(n).padStart(3, '0')}.jpg`))).slice(0, 3);
  if (!list.length) throw new Error('No usable panels for the thumbnail.');
  const k = list.length;
  const edges = Array.from({ length: k + 1 }, (_, i) => Math.round((TW * i) / k / 2) * 2);

  // Each panel fills its column (cropped a little above centre, where faces usually are), colours boosted.
  const args = [];
  const filters = [];
  list.forEach((n, i) => {
    const w = edges[i + 1] - edges[i];
    const file = path.join(jobDir, 'pages', `page_${String(n).padStart(3, '0')}.jpg`);
    const crop = bestCropY(FF, file, w, env);
    const { hs, ws } = crop;
    const at = { top: 0.06, middle: 0.5, bottom: 0.94 }[String(focus[panels.indexOf(n)] || '').toLowerCase()];
    const y = at === undefined ? crop.y : Math.round((hs - TH) * at);
    args.push('-i', file);
    filters.push(
      `[${i}:v]scale=${ws}:${hs}:flags=lanczos,crop=${w}:${TH}:(iw-ow)/2:${y},` +
        `eq=saturation=1.35:contrast=1.08:brightness=0.02,unsharp=5:5:0.5,setsar=1,format=yuv444p[c${i}]`,
    );
  });
  const stacked = k > 1 ? `${list.map((_, i) => `[c${i}]`).join('')}hstack=inputs=${k}[bg]` : '[c0]null[bg]';
  filters.push(stacked);

  // Overlay drawn with ASS (libass): torn dividers, words, tag.
  const events = [];
  const ev = (layer, text) => events.push(`Dialogue: ${layer},0:00:00.00,0:00:10.00,Default,,0,0,0,,${text}`);
  for (let i = 1; i < k; i++) {
    ev(0, `{\\an7\\pos(0,0)\\p1\\1c${GLOW}\\1a&H30&\\bord6\\3c${GLOW}\\3a&H40&\\blur9}${tornLine(edges[i], 17 * i + 3, 10)}{\\p0}`);
    ev(1, `{\\an7\\pos(0,0)\\p1\\1c&HFFFFFF&\\bord0\\blur1}${tornLine(edges[i], 17 * i + 3, 3)}{\\p0}`);
  }
  list.forEach((_, i) => {
    const word = clean(words[i]).slice(0, 14);
    if (!word) return;
    const w = edges[i + 1] - edges[i];
    // Tall, slightly condensed letters, as big as the column allows.
    const size = Math.max(48, Math.min(k === 1 ? 170 : 130, Math.floor((0.88 * w) / (NARROW * word.length))));
    ev(2, `{\\an2\\pos(${(edges[i] + edges[i + 1]) / 2},${TH - 26})\\fn${FONT}\\fs${size}\\fscx90\\fscy118\\1c${YELLOW}\\bord${Math.max(5, Math.round(size / 9))}\\3c&H000000&\\shad5\\4c&H000000&\\4a&H50&}${word}`);
  });
  const t = clean(tag).slice(0, 16);
  if (t) ev(3, `{\\an7\\pos(22,16)\\fn${FONT}\\fs58\\1c${TAG_RED}\\bord6\\3c&H000000&\\shad2\\4c&H000000&}${t}`);

  const assFile = path.join(path.dirname(out), 'thumbnail.ass');
  fs.writeFileSync(
    assFile,
    [
      '[Script Info]',
      'ScriptType: v4.00+',
      `PlayResX: ${TW}`,
      `PlayResY: ${TH}`,
      'WrapStyle: 2',
      'ScaledBorderAndShadow: yes',
      '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      `Style: Default,${FONT},60,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,4,0,7,0,0,0,1`,
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      ...events,
      '',
    ].join('\n'),
  );
  filters.push(`[bg]format=yuv420p,ass=filename='${assFile}':fontsdir=${FONTS}:shaping=complex[v]`);
  execFileSync(
    FF,
    ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args, '-filter_complex', filters.join(';'), '-map', '[v]', '-frames:v', '1', '-q:v', '2', out],
    { env },
  );
  fs.rmSync(assFile, { force: true });
  return out;
}

module.exports = { makeThumbnail };

if (require.main === module) {
  const [jobDir, out, panels, words, tag, focus] = process.argv.slice(2);
  if (!jobDir || !out || !panels) {
    console.error('usage: node manga-thumbnail.js <jobDir> <out.jpg> <panel,panel,panel> <WORD,WORD,WORD> [TAG] [top,middle,bottom]');
    process.exit(2);
  }
  makeThumbnail({
    jobDir,
    out,
    panels: panels.split(',').map(Number),
    words: String(words || '').split(','),
    tag,
    focus: String(focus || '').split(','),
  });
  console.log(`wrote ${out}`);
}
