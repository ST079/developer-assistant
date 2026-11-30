#!/usr/bin/env node
// Renders the narrated video for the n8n workflow "Manga & Manhwa to English Explainer Video (Gemini)".
// Run by the "Render Video (ffmpeg)" node:
//
//   node manga-render.js <jobDir>/plan.json
//
// plan.json (written by "Build Render Plan"):
//   { jobDir, outputDir, name, ffmpeg, ffprobe, width, height, burnSubtitles,
//     music: 'builtin' | 'folder' | 'none', musicDir, builtInMusic,
//     thumbnail: { panels: [n, n, n], words: [..], focus: ['top'|'middle'|'bottom', ..], tag },
//     segments: [{ index, panels: [1, 2, ...], weights: [words per panel], narration, audio }],
//     scriptText, youtubeText }
//
// Every panel is shown as large as the frame allows:
// - if filling the whole frame crops at most ~15% of the panel, it fills the frame;
// - otherwise it fills the height (or the width), over a blurred copy of itself;
// - panels taller than the frame scroll slowly from top to bottom;
// - with plan.motion 'drift' (the novel workflow's drawn scenes), a panel that fills the frame is
//   shown a little larger and the camera drifts slowly across it, in a direction set by its number.
// Each segment's panels share the time its narration takes, in proportion to their weights
// (the words written for each panel). Each panel cross-dissolves into the next one. Subtitles are burned in
// (two-line chunks in a dark box) unless burnSubtitles is false; an .srt is always written.
// The narration is raised to VOICE_LUFS; background music (built-in ambient pad, or a random
// track from musicDir) is looped under it at MUSIC_LUFS and ducked while the narrator speaks.
// Prints progress lines and finally: RESULT {"video":...,"captions":...,"seconds":...,"bytes":...,"segments":...}

'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const plan = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const W = Number(plan.width);
const H = Number(plan.height);
const FF = plan.ffmpeg || '/home/node/.n8n/bin/ffmpeg';
const FP = plan.ffprobe || '/home/node/.n8n/bin/ffprobe';
const FONTS = path.join(__dirname, 'fonts'); // extra fonts (Devanagari); system fonts come via fonts.conf
const FPS = 30;
const PAUSE = 0.35; // seconds of silence after each narration segment
const MIN_PANEL_FRAMES = 30; // never show a panel for less than 1 s
const XFADE = 0.4; // seconds of cross-dissolve into the next panel
const EDGE_FADE = 0.6; // fade in from black at the start, out to black at the end
const HOLD = 0.12; // share of a scrolling panel's time spent still at the top before it moves
const SCROLL_SPEED = 0.045; // fastest scroll, in frame heights per second (about 50 px/s at 1080p)
const SCROLL_SHARE = 0.75; // scroll at most this share of the hidden part (never to the very bottom)
const DRIFT = plan.motion === 'drift';
const DRIFT_ZOOM = 1.12; // drifting panels are shown this much larger than the frame
// Where the drift starts and ends, as shares of the spare width and height: [x0, y0, x1, y1].
const DRIFT_PATHS = [
  [0.1, 0.5, 0.9, 0.5],
  [0.9, 0.3, 0.1, 0.7],
  [0.5, 0.9, 0.5, 0.15],
  [0.15, 0.15, 0.85, 0.85],
  [0.85, 0.85, 0.15, 0.2],
  [0.5, 0.1, 0.5, 0.85],
];
const VERTICAL = H > W;
const MIN_WIDTH = VERTICAL ? 1.0 : 0.36; // tall panels use at least this share of the frame width
const COVER_LIMIT = 1.18; // fill the frame when that crops at most ~15% of the panel
const CAPTION_CHARS = VERTICAL ? 54 : 72; // longest subtitle chunk (about two lines)
const VOICE_LUFS = -16; // narration loudness (YouTube plays around -14)
const MUSIC_LUFS = -28; // background music loudness before ducking
const MUSIC_EXT = /\.(mp3|m4a|aac|wav|ogg|oga|flac|opus)$/i;

process.chdir(plan.jobDir);
for (const dir of ['clips', 'audio_pad', plan.outputDir]) fs.mkdirSync(dir, { recursive: true });

// libass (subtitles) needs a fontconfig file; ours sits next to this script.
const ENV = { ...process.env, FONTCONFIG_FILE: path.join(__dirname, 'fonts.conf') };
const run = (bin, args) => execFileSync(bin, args, { maxBuffer: 1 << 26, env: ENV }).toString();
const ff = (args) => run(FF, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args]);
const probe = (file, entries) =>
  run(FP, ['-v', 'error', '-show_entries', entries, '-of', 'default=nw=1:nk=1', file]).trim().split('\n');
const even = (v) => Math.max(2, Math.round(v / 2) * 2);
const pad3 = (n) => String(n).padStart(3, '0');
const pageFile = (n) => `pages/page_${pad3(n)}.jpg`;

// Integrated loudness (LUFS) of an audio file.
function loudness(file) {
  const r = require('child_process').spawnSync(
    FF,
    ['-nostdin', '-hide_banner', '-i', file, '-af', 'loudnorm=print_format=json', '-f', 'null', '-'],
    { encoding: 'utf8', maxBuffer: 1 << 26 },
  );
  const m = /"input_i"\s*:\s*"(-?[\d.]+)"/.exec(r.stderr || '');
  return m ? Number(m[1]) : -23;
}

function listFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

// The background music file for this video, or null for none.
function pickMusic() {
  const choice = plan.music || 'builtin';
  if (choice === 'none') return null;
  if (choice === 'folder' && plan.musicDir && fs.existsSync(plan.musicDir)) {
    const files = listFiles(plan.musicDir).filter((f) => MUSIC_EXT.test(f));
    if (files.length) return files[Math.floor(Math.random() * files.length)];
  }
  const builtIn = plan.builtInMusic || '/home/node/.n8n/bin/ambient-pad.m4a';
  return fs.existsSync(builtIn) ? builtIn : null;
}

// ---------- 1. Layout of every panel ----------
const layouts = new Map();
function layout(n) {
  if (layouts.has(n)) return layouts.get(n);
  const [w, h] = probe(pageFile(n), 'stream=width,height').map(Number);
  const fit = Math.min(W / w, H / h);
  const cover = Math.max(W / w, H / h);
  let s = cover / fit <= COVER_LIMIT ? cover : Math.max(fit, Math.min(cover, (MIN_WIDTH * W) / w));
  const drift = DRIFT && s === cover;
  if (drift) s *= DRIFT_ZOOM;
  const dw = even(w * s);
  const dh = even(h * s);
  const l = drift
    ? { dw, dh, scroll: 0, cropX: 0, drift: { x: dw - W, y: dh - H, path: DRIFT_PATHS[n % DRIFT_PATHS.length] } }
    : { dw, dh, scroll: Math.max(0, dh - H), cropX: Math.max(0, dw - W) };
  layouts.set(n, l);
  return l;
}

// ---------- 2. Timeline: segment lengths from the narration audio, split between its panels ----------
let frameCursor = 0;
const timeline = plan.segments.map((seg) => {
  const audio = seg.audio || `audio/seg_${pad3(seg.index)}.mp3`;
  const spoken = Number(probe(audio, 'format=duration')[0]);
  const panels = seg.panels.length ? seg.panels : [1];
  // Panels with more words stay longer; tall (scrolling) panels get a little extra.
  const weights = panels.map((n, k) => {
    const words = Array.isArray(seg.weights) ? Math.max(2, Number(seg.weights[k]) || 2) : 6;
    return words * (1 + 0.4 * Math.min(1, layout(n).scroll / H));
  });
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const frames = Math.max(Math.round((spoken + PAUSE) * FPS), MIN_PANEL_FRAMES * panels.length);
  // Share the frames by weight, with a minimum per panel, and make them add up exactly.
  const shares = weights.map((wt) => Math.max(MIN_PANEL_FRAMES, Math.floor((frames * wt) / totalWeight)));
  let diff = frames - shares.reduce((a, b) => a + b, 0);
  for (let i = 0; diff !== 0 && i < 10000; i++) {
    const k = i % shares.length;
    if (diff > 0) {
      shares[k]++;
      diff--;
    } else if (shares[k] > MIN_PANEL_FRAMES) {
      shares[k]--;
      diff++;
    }
  }
  const start = frameCursor;
  frameCursor += frames;
  return { ...seg, audio, spoken, frames, start, panels, shares };
});

// ---------- 3. Captions: short chunks timed by length over the spoken part ----------
function chunkText(text) {
  // Sentences first; a sentence longer than CAPTION_CHARS is cut into balanced pieces,
  // preferring to cut after a comma.
  const sentences = String(text).replace(/\s+/g, ' ').trim().split(/(?<=[.!?।]["')]?)\s+/);
  const out = [];
  for (const sentence of sentences) {
    if (sentence.length <= CAPTION_CHARS) {
      out.push(sentence);
      continue;
    }
    const words = sentence.split(' ');
    const pieces = Math.ceil(sentence.length / CAPTION_CHARS);
    const target = sentence.length / pieces;
    let cur = [];
    let len = 0;
    words.forEach((word, i) => {
      cur.push(word);
      len += word.length + 1;
      const next = words[i + 1];
      if (!next) return;
      const wouldOverflow = len + next.length > CAPTION_CHARS;
      const nearTarget = len >= target * 0.9;
      const goodBreak = /[,;:]$/.test(word) && len >= target * 0.55;
      if (wouldOverflow || nearTarget || goodBreak) {
        out.push(cur.join(' '));
        cur = [];
        len = 0;
      }
    });
    if (cur.length) out.push(cur.join(' '));
  }
  // Join very short neighbours (e.g. "Yes." "He nods.") when they fit together.
  const merged = [];
  for (const c of out) {
    const last = merged[merged.length - 1];
    if (last && (last.length < 22 || c.length < 14) && `${last} ${c}`.length <= CAPTION_CHARS) merged[merged.length - 1] = `${last} ${c}`;
    else merged.push(c);
  }
  return merged;
}
const cues = [];
for (const seg of timeline) {
  const parts = chunkText(seg.narration);
  const total = parts.reduce((a, p) => a + p.length, 0) || 1;
  let t = seg.start / FPS;
  for (const p of parts) {
    const d = (seg.spoken * p.length) / total;
    cues.push({ start: t, end: t + d, text: p });
    t += d;
  }
}
const assTime = (t) => {
  const cs = Math.round(t * 100);
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
};
const srtTime = (t) => {
  const ms = Math.round(t * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
};
const assText = (s) => s.replace(/\\/g, '/').replace(/[{}]/g, (c) => (c === '{' ? '(' : ')'));
const fontSize = VERTICAL ? 58 : 54;
const marginV = VERTICAL ? Math.round(H * 0.2) : Math.round(H * 0.09);
const marginLR = VERTICAL ? 70 : Math.round(W * 0.2);
fs.writeFileSync(
  'captions.ass',
  [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${W}`,
    `PlayResY: ${H}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${plan.subtitleFont || 'Arial'},${fontSize},&H00FFFFFF,&H00FFFFFF,&H60000000,&H00000000,1,0,0,0,100,100,0,0,3,9,0,2,${marginLR},${marginLR},${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...cues.map((c) => `Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Default,,0,0,0,,${assText(c.text)}`),
    '',
  ].join('\n'),
);
const srtPath = path.join(plan.outputDir, `${plan.name}.srt`);
fs.writeFileSync(
  srtPath,
  cues.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`).join('\n'),
);

// ---------- 4. One clip per panel appearance ----------
// Every clip ends with a cross-dissolve into the first frame of the next panel, which is
// exactly where the next clip starts (scrolling panels hold still at the top first).
const appearances = [];
for (const seg of timeline) {
  let at = seg.start;
  seg.panels.forEach((n, k) => {
    appearances.push({ n, frames: seg.shares[k], start: at });
    at += seg.shares[k];
  });
}
const bw = even(W / 10);
const bh = even(H / 10);
// Filter chain that draws panel n (input `input`) on its blurred background, as stream [tag].
function composite(input, n, tag, secs, moving) {
  const { dw, dh, scroll, cropX, drift } = layout(n);
  if (drift) {
    // The frame-sized window glides (eased) from the path's start to its end over the panel's time.
    // Not moving (the next panel's side of a dissolve): it holds at the start, where that clip begins.
    const [x0, y0, x1, y1] = drift.path;
    const along = (spare, a, b) =>
      moving
        ? `'st(0,clip(t/${secs.toFixed(3)},0,1));${spare}*(${a}+${(b - a).toFixed(3)}*ld(0)*ld(0)*(3-2*ld(0)))'`
        : String(Math.floor(spare * a)); // crop truncates its x and y the same way
    // exact=1: move by single pixels (crop otherwise snaps to even ones on YUV pictures, which judders).
    return [
      `[${input}:v]scale=${dw}:${dh}:flags=lanczos,setsar=1,crop=${W}:${H}:${along(drift.x, x0, x1)}:${along(drift.y, y0, y1)}:exact=1,fps=${FPS},format=yuv420p,setsar=1[${tag}]`,
    ];
  }
  const f = [
    `[${input}:v]split=2[${tag}a][${tag}b]`,
    `[${tag}a]scale=${bw}:${bh}:force_original_aspect_ratio=increase,crop=${bw}:${bh},gblur=sigma=3,scale=${W}:${H},eq=brightness=-0.16:saturation=0.8[${tag}bg]`,
  ];
  let fg = `[${tag}b]scale=${dw}:${dh}:flags=lanczos,setsar=1`;
  if (scroll > 0) {
    let y = '0';
    if (moving) {
      // Hold at the top, then drift slowly down (eased) until the panel's time is up.
      // The distance is capped by speed and by SCROLL_SHARE, so it never races to the bottom.
      const t0 = secs * HOLD;
      const span = Math.max(0.1, secs - t0);
      const dist = Math.round(Math.min(scroll * SCROLL_SHARE, (SCROLL_SPEED * H * span) / 1.5));
      y = `'st(0,clip((t-${t0.toFixed(3)})/${span.toFixed(3)},0,1));${dist}*ld(0)*ld(0)*(3-2*ld(0))'`;
    }
    fg += `,crop=${Math.min(dw, W)}:${H}:${cropX / 2}:${y}`;
  } else if (cropX > 0) {
    fg += `,crop=${W}:${dh}:${cropX / 2}:0`;
  }
  f.push(`${fg}[${tag}fg]`);
  f.push(`[${tag}bg][${tag}fg]overlay=(W-w)/2:(H-h)/2,fps=${FPS},format=yuv420p,setsar=1[${tag}]`);
  return f;
}

const clipList = [];
appearances.forEach(({ n, frames, start }, k) => {
  const next = appearances[k + 1];
  const secs = frames / FPS;
  const inputs = ['-loop', '1', '-framerate', String(FPS), '-t', (secs + 0.5).toFixed(3), '-i', pageFile(n)];
  const filters = composite(0, n, 'A', secs, true);
  filters.push(`[A]trim=end_frame=${frames},setpts=PTS-STARTPTS[A1]`);
  let last = 'A1';
  const fadeFrames = Math.min(Math.round(XFADE * FPS), Math.floor(frames / 3));
  if (next && fadeFrames >= 3) {
    const fade = fadeFrames / FPS;
    inputs.push('-loop', '1', '-framerate', String(FPS), '-t', (fade + 0.5).toFixed(3), '-i', pageFile(next.n));
    filters.push(...composite(1, next.n, 'B', next.frames / FPS, false));
    filters.push(`[B]trim=end_frame=${fadeFrames},setpts=PTS-STARTPTS[B1]`);
    filters.push(`[A1][B1]xfade=transition=fade:duration=${fade.toFixed(4)}:offset=${((frames - fadeFrames) / FPS).toFixed(4)}[X]`);
    last = 'X';
  }
  let out = `[${last}]`;
  const extra = [];
  if (k === 0) extra.push(`fade=t=in:st=0:d=${EDGE_FADE}`);
  if (!next) extra.push(`fade=t=out:st=${Math.max(0, secs - EDGE_FADE).toFixed(3)}:d=${EDGE_FADE}`);
  if (plan.burnSubtitles !== false) {
    const offset = (start / FPS).toFixed(4);
    // The ass filter with complex shaping renders Devanagari (and other scripts) correctly.
    extra.push(`setpts=PTS+${offset}/TB`, `ass=filename=captions.ass:fontsdir=${FONTS}:shaping=complex`, 'setpts=PTS-STARTPTS');
  }
  out += extra.length ? `${extra.join(',')}[v]` : 'null[v]';
  filters.push(out);
  const clip = `clips/clip_${String(k + 1).padStart(4, '0')}.mp4`;
  ff([
    ...inputs,
    '-filter_complex', filters.join(';'),
    '-map', '[v]', '-frames:v', String(frames), '-r', String(FPS),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', clip,
  ]);
  clipList.push(`file '${clip}'`);
});
const clipNo = appearances.length;

// Narration audio per segment, padded to the segment's length.
const audioList = [];
for (const seg of timeline) {
  const secs = (seg.frames / FPS).toFixed(4);
  const wav = `audio_pad/seg_${pad3(seg.index)}.wav`;
  ff(['-i', seg.audio, '-af', `apad=whole_dur=${secs}`, '-t', secs, '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', wav]);
  audioList.push(`file '${wav}'`);
  console.log(`segment ${seg.index}/${timeline.length}: panels ${seg.panels.join(',')}, ${secs} s`);
}

// ---------- 5. Join everything ----------
fs.writeFileSync('video_list.txt', `${clipList.join('\n')}\n`);
fs.writeFileSync('audio_list.txt', `${audioList.join('\n')}\n`);
ff(['-f', 'concat', '-safe', '0', '-i', 'video_list.txt', '-c', 'copy', 'video.mp4']);
ff(['-f', 'concat', '-safe', '0', '-i', 'audio_list.txt', '-c', 'copy', 'voice.wav']);

// Audio: narration at VOICE_LUFS, music looped under it and ducked while the narrator speaks.
const total = (frameCursor / FPS).toFixed(3);
const voiceGain = (VOICE_LUFS - loudness('voice.wav')).toFixed(2);
const music = pickMusic();
const audioInputs = ['-i', 'voice.wav'];
let audioFilter;
if (music) {
  const musicGain = (MUSIC_LUFS - loudness(music)).toFixed(2);
  audioInputs.push('-stream_loop', '-1', '-i', music);
  audioFilter = [
    `[1:a]aformat=sample_rates=44100:channel_layouts=stereo,volume=${voiceGain}dB,asplit=2[v][vs]`,
    `[2:a]aformat=sample_rates=44100:channel_layouts=stereo,volume=${musicGain}dB,atrim=0:${total},asetpts=PTS-STARTPTS,` +
      `afade=t=in:d=3,afade=t=out:st=${Math.max(0, total - 5).toFixed(3)}:d=5[m]`,
    '[m][vs]sidechaincompress=threshold=0.06:ratio=3:attack=40:release=500[md]',
    '[v][md]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95:level=false[a]',
  ].join(';');
} else {
  audioFilter = `[1:a]volume=${voiceGain}dB,alimiter=limit=0.95:level=false[a]`;
}
ff([
  '-i', 'video.mp4', ...audioInputs,
  '-filter_complex', audioFilter,
  '-map', '0:v', '-map', '[a]', '-t', total,
  '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', 'final.mp4',
]);

const videoPath = path.join(plan.outputDir, `${plan.name}.mp4`);
fs.copyFileSync('final.mp4', videoPath);
if (plan.scriptText) fs.writeFileSync(path.join(plan.outputDir, 'script.txt'), plan.scriptText);
if (plan.youtubeText) fs.writeFileSync(path.join(plan.outputDir, 'youtube.txt'), plan.youtubeText);

// YouTube thumbnail (1280x720) in the reference style; a failure here never fails the video.
let thumbnail = null;
if (plan.thumbnail && Array.isArray(plan.thumbnail.panels) && plan.thumbnail.panels.length) {
  try {
    thumbnail = require(path.join(__dirname, 'manga-thumbnail.js')).makeThumbnail({
      jobDir: plan.jobDir,
      out: path.join(plan.outputDir, 'thumbnail.jpg'),
      panels: plan.thumbnail.panels,
      words: plan.thumbnail.words || [],
      focus: plan.thumbnail.focus || [],
      tag: plan.thumbnail.tag || '',
      ffmpeg: FF,
    });
    // A copy in the job folder, where n8n's file nodes may read it (for the YouTube upload).
    fs.copyFileSync(thumbnail, path.join(plan.jobDir, 'thumbnail.jpg'));
  } catch (error) {
    console.log(`thumbnail skipped: ${String(error.message || error).split('\n')[0]}`);
  }
}

const seconds = Number(probe('final.mp4', 'format=duration')[0]);
const bytes = fs.statSync('final.mp4').size;

// YouTube chapter timestamps: when each story beat's first image comes on screen.
// YouTube's rules: the first is 0:00, each lasts at least 10 s, and there are at least 3.
function chapterTimes(total) {
  const found = [];
  for (const c of plan.chapters || []) {
    const hit = appearances.find((a) => a.n >= Number(c.image));
    if (hit && c.title) found.push({ at: hit.start / FPS, title: String(c.title).trim() });
  }
  found.sort((a, b) => a.at - b.at);
  const kept = [];
  for (const c of found) {
    if (!kept.length) kept.push({ ...c, at: 0 });
    else if (c.at - kept[kept.length - 1].at >= 10 && total - c.at >= 10) kept.push(c);
  }
  if (kept.length < 3) return [];
  const two = (n) => String(n).padStart(2, '0');
  const stamp = (t) => {
    const s = Math.floor(t);
    return total >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}` : `${two(Math.floor(s / 60))}:${two(s % 60)}`;
  };
  return kept.map((c) => ({ time: stamp(c.at), seconds: Math.floor(c.at), title: c.title }));
}
const chapters = chapterTimes(seconds);
console.log(
  `RESULT ${JSON.stringify({ video: videoPath, captions: srtPath, seconds, bytes, segments: timeline.length, clips: clipNo, music: music ? path.basename(music) : 'none', thumbnail, chapters, srt: fs.readFileSync(srtPath, 'utf8') })}`,
);
