#!/usr/bin/env node
// Draws the pictures for the n8n workflow "Novel to Story Video (Gemini)".
// Run by the "Draw Scenes" node:
//
//   node novel-images.js <jobDir>/images.json
//
// images.json (written by "Build Image Plan"):
//   { jobDir, seriesDir, ffmpeg, engine: 'comfyui' | 'pollinations', comfyUrl,
//     comfy: { unet, clip, vae, steps }, styleKey, stylePrompt, landscape, seed,
//     characters: [{ id, name, look }], locations: [{ id, name, look }],
//     scenes: [{ n, characters: [id], location, shot, image }],
//     thumbnails: [{ n, character, prompt }], bible }
//
// How the characters stay the same from picture to picture, and from chapter to chapter:
// 1. Every character has one fixed written look in the series bible (Gemini keeps it unchanged).
// 2. Every character gets one reference portrait, drawn once per series and art style and kept in
//    <seriesDir>/characters/<styleKey>/<id>.png (Pollinations keeps its own in <styleKey>-pollinations/).
//    Delete a portrait to have it redrawn. To use your own picture of a character instead,
//    put it at <seriesDir>/characters/<id>.png (or .jpg / .webp).
// 3. ComfyUI (FLUX.2 klein, on the Mac) draws each scene from the portraits of the people in it,
//    so faces, hair and clothes carry over. Pollinations (free cloud) can't take reference
//    pictures: it gets the written looks and one fixed seed per series, which keeps them close.
//
// Writes <jobDir>/pages/page_NNN.jpg (one per scene; 901-903 are the thumbnail portraits) and
// prints: RESULT {"scenes":...,"drawn":...,"failed":...,"portraits":...}

'use strict';
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const plan = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const FF = plan.ffmpeg || '/home/node/.n8n/bin/ffmpeg';
const COMFY = String(plan.comfyUrl || 'http://host.docker.internal:8188').replace(/\/+$/, '');
const POLLINATIONS_GAP = 46000; // the free tier allows one image every 45 s
const MAX_REFS = 3; // more reference pictures make each image slower and blur who is who
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad3 = (n) => String(n).padStart(3, '0');
const seedOf = (...parts) => crypto.createHash('sha1').update(parts.join('|')).digest().readUInt32BE(0) % 2147483647;

// Picture sizes: ComfyUI draws about 1 megapixel; Pollinations' free tier allows at most 768 x 768 in area.
const SIZES = {
  comfyui: { landscape: [1344, 768], portrait: [768, 1344], character: [768, 1024] },
  pollinations: { landscape: [1024, 576], portrait: [576, 1024], character: [640, 864] },
};
const engine = plan.engine === 'pollinations' ? 'pollinations' : 'comfyui';
const size = SIZES[engine];
const sceneSize = plan.landscape === false ? size.portrait : size.landscape;

const pagesDir = path.join(plan.jobDir, 'pages');
// One set of portraits per art style; Pollinations keeps its own (smaller, with a logo), so its
// pictures never become ComfyUI's references.
const refDir = path.join(plan.seriesDir, 'characters', `${plan.styleKey || 'default'}${engine === 'pollinations' ? '-pollinations' : ''}`);
fs.mkdirSync(pagesDir, { recursive: true });
fs.mkdirSync(refDir, { recursive: true });

const characters = new Map((plan.characters || []).map((c) => [c.id, c]));
const locations = new Map((plan.locations || []).map((l) => [l.id, l]));

// ---------- Series bible: saved first, so the next chapter starts from it ----------
if (plan.bible) {
  fs.writeFileSync(path.join(plan.seriesDir, 'bible.json'), JSON.stringify({ ...plan.bible, updated: new Date().toISOString() }, null, 1));
}

// ---------- Prompts ----------
const NO_TEXT = 'No text, letters, captions, speech bubbles, signatures or watermarks.';
const lookOf = (c) => `${c.name}: ${c.look}`;

function portraitPrompt(c) {
  return [
    `Character reference portrait of ${lookOf(c)}.`,
    'Upper body, facing the viewer, calm expression, even soft lighting, plain light grey background, the whole head and shoulders in frame.',
    `Style: ${plan.stylePrompt}.`,
    NO_TEXT,
  ].join(' ');
}

// Subject and action first, then who the people are, then the place and the style: image models
// weigh the start of a prompt most, and a small model (Pollinations' free one) may read little else.
function scenePrompt(scene, refs) {
  const cast = (scene.characters || []).map((id) => characters.get(id)).filter(Boolean);
  const place = locations.get(scene.location);
  const short = engine === 'pollinations';
  const clip = (s, n) => (short ? String(s).split(/\s+/).slice(0, n).join(' ') : s);
  const parts = [];
  if (short && cast.length) parts.push(`${cast.map((c) => c.name).join(' and ')} in the foreground.`);
  parts.push(`${scene.shot ? `${scene.shot[0].toUpperCase()}${scene.shot.slice(1)} shot: ` : ''}${scene.image}`);
  if (cast.length) {
    parts.push(
      `${cast.length > 1 ? 'The characters' : 'The character'}: ${cast
        .map((c) => {
          const k = refs.findIndex((r) => r.id === c.id);
          return `${c.name}${k >= 0 ? ` (the person in reference image ${k + 1})` : ''} is ${clip(c.look, 30)}`;
        })
        .join('; ')}.`,
    );
    if (refs.length) parts.push("Keep each character's face, hair, build and clothing exactly as in their reference image.");
  }
  if (place) parts.push(`Setting: ${clip(place.look, 25)}.`);
  parts.push(`Style: ${plan.stylePrompt}.`);
  parts.push(NO_TEXT);
  return parts.join(' ');
}

function thumbPrompt(t, refs) {
  const c = characters.get(t.character);
  return [
    `Dramatic close-up of ${c ? lookOf(c) : 'the main character'}${refs.length ? ' (the person in reference image 1)' : ''}. ${t.prompt || ''}`,
    'The face and shoulders fill the upper half of the picture, strong cinematic lighting, vivid colours, blurred background.',
    `Style: ${plan.stylePrompt}.`,
    NO_TEXT,
  ].join(' ');
}

// ---------- ComfyUI (FLUX.2 klein 4B, distilled: 4 steps, cfg 1) ----------
const objectInfo = new Map();
async function nodeInfo(cls) {
  if (!objectInfo.has(cls)) {
    const res = await fetch(`${COMFY}/object_info/${encodeURIComponent(cls)}`, { signal: AbortSignal.timeout(20000) });
    const data = res.ok ? await res.json() : {};
    objectInfo.set(cls, data[cls] || null);
  }
  return objectInfo.get(cls);
}

// Keeps only the inputs this ComfyUI version knows, so small API changes don't break the graph.
async function node(cls, inputs) {
  const info = await nodeInfo(cls);
  if (!info) {
    const hint = /GGUF/.test(cls) ? ' Install the ComfyUI-GGUF custom node (comfyui/setup.sh does it).' : ' Update ComfyUI.';
    throw new Error(`ComfyUI has no "${cls}" node.${hint}`);
  }
  const known = { ...(info.input?.required || {}), ...(info.input?.optional || {}) };
  const out = {};
  for (const [k, v] of Object.entries(inputs)) if (k in known) out[k] = v;
  return { class_type: cls, inputs: out };
}

// A .gguf model file loads through the ComfyUI-GGUF nodes, a .safetensors one through ComfyUI's own.
const isGguf = (file) => /\.gguf$/i.test(String(file));

let comfyChecked = false;
async function checkComfyModels() {
  if (comfyChecked) return;
  const c = plan.comfy;
  const loaders = [
    isGguf(c.unet) ? ['UnetLoaderGGUF', 'unet_name', c.unet] : ['UNETLoader', 'unet_name', c.unet],
    isGguf(c.clip) ? ['CLIPLoaderGGUF', 'clip_name', c.clip] : ['CLIPLoader', 'clip_name', c.clip],
    ['VAELoader', 'vae_name', c.vae],
  ];
  for (const [cls, input, file] of loaders) {
    const info = await nodeInfo(cls);
    if (!info) throw new Error(`ComfyUI has no "${cls}" node. Run comfyui/setup.sh on the Mac.`);
    const choices = (info.input?.required?.[input] || [[]])[0];
    if (Array.isArray(choices) && !choices.includes(file)) {
      throw new Error(`ComfyUI can't find the model file "${file}" (${cls}). Run comfyui/setup.sh, or change the file names in "Prepare Job".`);
    }
  }
  comfyChecked = true;
}

const uploaded = new Map();
async function uploadImage(file) {
  if (uploaded.has(file)) return uploaded.get(file);
  const form = new FormData();
  const name = `novel_${crypto.createHash('sha1').update(file).digest('hex').slice(0, 12)}${path.extname(file) || '.png'}`;
  form.append('image', new Blob([fs.readFileSync(file)]), name);
  form.append('overwrite', 'true');
  const res = await fetch(`${COMFY}/upload/image`, { method: 'POST', body: form, signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`ComfyUI upload failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const r = await res.json();
  const ref = r.subfolder ? `${r.subfolder}/${r.name}` : r.name;
  uploaded.set(file, ref);
  return ref;
}

async function comfyGraph(prompt, refFiles, width, height, seed) {
  const c = plan.comfy;
  const g = {};
  let id = 0;
  const add = (n) => {
    id += 1;
    g[String(id)] = n;
    return String(id);
  };
  const unet = add(isGguf(c.unet) ? await node('UnetLoaderGGUF', { unet_name: c.unet }) : await node('UNETLoader', { unet_name: c.unet, weight_dtype: 'default' }));
  const clip = add(
    isGguf(c.clip)
      ? await node('CLIPLoaderGGUF', { clip_name: c.clip, type: 'flux2' })
      : await node('CLIPLoader', { clip_name: c.clip, type: 'flux2', device: 'default' }),
  );
  const vae = add(await node('VAELoader', { vae_name: c.vae }));
  let pos = add(await node('CLIPTextEncode', { text: prompt, clip: [clip, 0] }));
  let neg = add(await node('ConditioningZeroOut', { conditioning: [pos, 0] }));
  for (const file of refFiles) {
    const img = add(await node('LoadImage', { image: await uploadImage(file) }));
    const scaled = add(await node('ImageScaleToTotalPixels', { image: [img, 0], upscale_method: 'lanczos', megapixels: 0.6, resolution_steps: 1 }));
    const latent = add(await node('VAEEncode', { pixels: [scaled, 0], vae: [vae, 0] }));
    pos = add(await node('ReferenceLatent', { conditioning: [pos, 0], latent: [latent, 0] }));
    neg = add(await node('ReferenceLatent', { conditioning: [neg, 0], latent: [latent, 0] }));
  }
  const empty = add(await node('EmptyFlux2LatentImage', { width, height, batch_size: 1 }));
  const sigmas = add(await node('Flux2Scheduler', { steps: c.steps || 4, width, height }));
  const sampler = add(await node('KSamplerSelect', { sampler_name: 'euler' }));
  const noise = add(await node('RandomNoise', { noise_seed: seed }));
  const guider = add(await node('CFGGuider', { model: [unet, 0], positive: [pos, 0], negative: [neg, 0], cfg: 1 }));
  const out = add(
    await node('SamplerCustomAdvanced', { noise: [noise, 0], guider: [guider, 0], sampler: [sampler, 0], sigmas: [sigmas, 0], latent_image: [empty, 0] }),
  );
  const decoded = add(await node('VAEDecode', { samples: [out, 0], vae: [vae, 0] }));
  const save = add(await node('SaveImage', { images: [decoded, 0], filename_prefix: 'novel/scene' }));
  return { graph: g, save };
}

async function drawComfy(prompt, refFiles, width, height, seed, outFile) {
  await checkComfyModels();
  const { graph, save } = await comfyGraph(prompt, refFiles, width, height, seed);
  const res = await fetch(`${COMFY}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: graph, client_id: 'n8n-novel-video' }),
    signal: AbortSignal.timeout(60000),
  });
  const queued = await res.json().catch(() => ({}));
  if (!res.ok || !queued.prompt_id) {
    throw new Error(`ComfyUI refused the job: ${JSON.stringify(queued.error || queued.node_errors || queued).slice(0, 400)}`);
  }
  const deadline = Date.now() + 20 * 60000; // the very first picture also loads the models
  while (Date.now() < deadline) {
    await sleep(1500);
    const h = await fetch(`${COMFY}/history/${queued.prompt_id}`, { signal: AbortSignal.timeout(20000) }).then((r) => r.json());
    const entry = h[queued.prompt_id];
    if (!entry) continue;
    if (entry.status?.status_str === 'error') {
      const msg = (entry.status.messages || []).find((m) => m[0] === 'execution_error')?.[1];
      throw new Error(`ComfyUI failed: ${msg ? `${msg.node_type}: ${msg.exception_message}` : 'unknown error'}`.slice(0, 400));
    }
    const img = entry.outputs?.[save]?.images?.[0];
    if (!img) {
      if (entry.status?.completed) throw new Error('ComfyUI finished without an image.');
      continue;
    }
    const q = new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' });
    const bytes = Buffer.from(await (await fetch(`${COMFY}/view?${q}`, { signal: AbortSignal.timeout(60000) })).arrayBuffer());
    saveAs(bytes, outFile);
    return;
  }
  throw new Error('ComfyUI took longer than 20 minutes for one picture.');
}

// ---------- Pollinations (free, no key: one image every 45 s, small logo in a corner) ----------
let lastPollinations = 0;
// The free tier counts its 45 s from the end of the previous picture, and when the whole service is
// busy it answers 503 with a Retry-After; both are waited out, for up to about 15 minutes per picture.
async function drawPollinations(prompt, width, height, seed, outFile) {
  const giveUp = Date.now() + 15 * 60000;
  let lastProblem = '';
  while (Date.now() < giveUp) {
    const wait = lastPollinations + POLLINATIONS_GAP - Date.now();
    if (wait > 0) await sleep(wait);
    const q = new URLSearchParams({ width: String(width), height: String(height), seed: String(seed) });
    const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt.slice(0, 1800))}?${q}`;
    let res;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(180000) });
    } catch (error) {
      lastPollinations = Date.now();
      lastProblem = error.message;
      console.log(`  pollinations: ${error.message}, trying again`);
      continue;
    }
    const type = res.headers.get('content-type') || '';
    if (res.ok && type.startsWith('image/')) {
      saveAs(Buffer.from(await res.arrayBuffer()), outFile);
      lastPollinations = Date.now();
      return;
    }
    lastPollinations = Date.now();
    const retry = Number(res.headers.get('retry-after')) || 0;
    const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ');
    const message = (/"message"\s*:\s*"([^"]+)"/.exec(body) || [])[1] || body.slice(0, 160);
    lastProblem = `HTTP ${res.status} ${message}`;
    if (res.status === 400) throw new Error(`Pollinations refused the prompt: ${message}`);
    if (res.status === 402 || res.status === 429) {
      // Too soon: the 45 s gap restarts now; wait out any extra seconds it asks for too.
      if (retry > 1) await sleep(retry * 1000);
    } else {
      console.log(`  pollinations: ${lastProblem.slice(0, 120)}; waiting`);
      await sleep(Math.max(10, Math.min(120, retry || 20)) * 1000);
    }
  }
  throw new Error(`Pollinations gave no picture for 15 minutes (last answer: ${lastProblem.slice(0, 200)}).`);
}

// Every picture is stored as JPEG for the renderer (a PNG from ComfyUI is converted).
function saveAs(bytes, outFile) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  if (/\.jpe?g$/i.test(outFile) && !isJpeg) {
    const tmp = `${outFile}.src`;
    fs.writeFileSync(tmp, bytes);
    execFileSync(FF, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', tmp, '-q:v', '2', outFile]);
    fs.unlinkSync(tmp);
  } else {
    fs.writeFileSync(outFile, bytes);
  }
}

async function draw(prompt, refFiles, [width, height], seed, outFile) {
  if (engine === 'pollinations') return drawPollinations(prompt, width, height, seed, outFile);
  return drawComfy(prompt, refFiles, width, height, seed, outFile);
}

async function withRetries(label, fn, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (error) {
      // A missing node or model won't fix itself: stop at once.
      if (i >= tries || /has no "|can't find the model|refused the prompt/.test(error.message)) throw error;
      console.log(`  ${label}: ${error.message}; trying again (${i + 1}/${tries})`);
      await sleep(3000 * i);
    }
  }
}

// ---------- Character portraits ----------
const portraitFiles = new Map();
let newPortraits = 0;
function customPortrait(id) {
  for (const ext of ['png', 'jpg', 'jpeg', 'webp']) {
    const f = path.join(plan.seriesDir, 'characters', `${id}.${ext}`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

async function portraitOf(id) {
  if (portraitFiles.has(id)) return portraitFiles.get(id);
  const c = characters.get(id);
  if (!c) return null;
  let file = customPortrait(id);
  if (!file) {
    file = path.join(refDir, `${id}.${engine === 'pollinations' ? 'jpg' : 'png'}`);
    if (!fs.existsSync(file)) {
      console.log(`portrait: ${c.name} (${id})`);
      try {
        await withRetries(`portrait ${id}`, () => draw(portraitPrompt(c), [], size.character, seedOf(plan.seed, 'portrait', id), file));
        newPortraits += 1;
      } catch (error) {
        if (/has no "|can't find the model|does not answer/.test(error.message)) throw error;
        // The scenes still get the written look; the portrait is tried again next time.
        console.log(`portrait ${id} skipped: ${error.message}`);
        file = null;
      }
    }
  }
  portraitFiles.set(id, file);
  return file;
}

(async () => {
  const started = Date.now();
  if (engine === 'comfyui') {
    try {
      await fetch(`${COMFY}/system_stats`, { signal: AbortSignal.timeout(8000) });
    } catch (error) {
      throw new Error(`ComfyUI does not answer at ${COMFY} (${error.message}). Start it on the Mac with comfyui/start.sh.`);
    }
  }
  const scenes = plan.scenes || [];
  const thumbs = plan.thumbnails || [];
  console.log(`engine: ${engine}; ${scenes.length} scenes, ${thumbs.length} thumbnail portraits, ${characters.size} characters`);

  // Portraits are only drawn for characters who appear in a picture.
  const needed = new Set([...scenes.flatMap((s) => (s.characters || []).slice(0, MAX_REFS)), ...thumbs.map((t) => t.character)]);
  for (const id of needed) if (characters.has(id)) await portraitOf(id);

  let drawn = 0;
  const failed = [];
  let lastGood = null;
  for (const [i, scene] of scenes.entries()) {
    const out = path.join(pagesDir, `page_${pad3(scene.n)}.jpg`);
    if (fs.existsSync(out)) {
      lastGood = out;
      continue;
    }
    const cast = (scene.characters || []).filter((id) => characters.has(id)).slice(0, MAX_REFS);
    const refs = engine === 'comfyui' ? cast.map((id) => ({ id, file: portraitFiles.get(id) })).filter((r) => r.file) : [];
    if (refs.length) console.log(`  references: ${refs.map((r) => r.id).join(', ')}`);
    const t0 = Date.now();
    try {
      await withRetries(`scene ${scene.n}`, () =>
        draw(scenePrompt(scene, refs), refs.map((r) => r.file), sceneSize, seedOf(plan.seed, 'scene', scene.n, scene.image), out),
      );
      drawn += 1;
      lastGood = out;
      console.log(`scene ${i + 1}/${scenes.length} (${cast.join(', ') || 'no characters'}): ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    } catch (error) {
      if (/has no "|can't find the model|does not answer/.test(error.message)) throw error;
      failed.push(scene.n);
      console.log(`scene ${scene.n} failed: ${error.message}`);
      if (lastGood) fs.copyFileSync(lastGood, out); // keep the video going with the previous picture
    }
  }
  if (failed.length > Math.max(2, scenes.length * 0.2)) {
    throw new Error(`${failed.length} of ${scenes.length} pictures failed (scenes ${failed.join(', ')}).`);
  }
  // The first scenes may have failed before any picture existed: borrow the next good one.
  for (const scene of scenes) {
    const out = path.join(pagesDir, `page_${pad3(scene.n)}.jpg`);
    if (!fs.existsSync(out)) {
      const donor = scenes.map((s) => path.join(pagesDir, `page_${pad3(s.n)}.jpg`)).find((f) => fs.existsSync(f));
      if (!donor) throw new Error('No picture could be drawn.');
      fs.copyFileSync(donor, out);
    }
  }

  // Thumbnail portraits (tall), drawn from the character's reference portrait.
  const thumbPages = [];
  for (const t of thumbs) {
    const out = path.join(pagesDir, `page_${pad3(t.n)}.jpg`);
    try {
      const ref = engine === 'comfyui' && portraitFiles.get(t.character) ? [{ id: t.character, file: portraitFiles.get(t.character) }] : [];
      await withRetries(`thumbnail ${t.n}`, () =>
        draw(thumbPrompt(t, ref), ref.map((r) => r.file), engine === 'pollinations' ? size.character : [768, 1152], seedOf(plan.seed, 'thumb', t.n), out),
      );
      thumbPages.push(t.n);
    } catch (error) {
      console.log(`thumbnail portrait ${t.n} skipped: ${error.message}`);
    }
  }

  console.log(
    `RESULT ${JSON.stringify({ engine, scenes: scenes.length, drawn, failed, portraits: [...portraitFiles.values()].filter(Boolean).length, newPortraits, thumbnails: thumbPages, minutes: Math.round((Date.now() - started) / 6000) / 10 })}`,
  );
})().catch((error) => {
  console.error(error.message || String(error));
  process.exit(1);
});
