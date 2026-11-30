# Novel to Story Video (n8n)

Paste a web-novel chapter link into a form and get a narrated, illustrated MP4. The same character
has the same face in every scene and in every chapter. Everything is free or runs on this Mac.

```
form (link) ─► novel-fetch.js ─► Gemini (free) ─► Gemini TTS / Kokoro ─► novel-images.js ─► manga-render.js
               chapter text      scenes, narration   narration audio       portraits + scenes    MP4 + .srt +
               (+ next chapters)  series bible                             ComfyUI / Pollinations thumbnail
```

## Keeping the characters consistent

1. **Series bible**: `n8n/novel-series/<novel>/bible.json`. Gemini gives every character one fixed
   written look the first time they appear. Later chapters get the bible back, and old entries are
   kept exactly as they were (`parse-script.js` enforces this).
2. **Reference portraits**: `n8n/novel-series/<novel>/characters/<art-style>/<id>.png`, drawn once per
   character. Delete one to have it redrawn. To use your own picture, put it at `characters/<id>.png`.
3. **Drawing from the portraits**: ComfyUI with FLUX.2 klein 4B gets the portraits of the people in each
   scene as reference images (up to three). Pollinations can't take references: it only gets the written
   looks and one seed per novel.

Use the same **Novel title** in the form for every chapter of a novel (or leave it empty and use
links from the same site). The bible folder is named after it.

## Setup

- Local images (recommended): run `comfyui/setup.sh` once (about 9.5 GB), then `comfyui/start.sh`
  whenever you make videos. ComfyUI listens on 127.0.0.1:8188; n8n reaches it at `host.docker.internal:8188`.
- Gemini and YouTube: the same credentials as the manga workflow.
- Form: `http://localhost:5678/form/novel-video` once the workflow is published.

## Editing

The code nodes are built from the `.js` files in this folder. Edit them here, then:

```bash
node n8n/workflows/novel-video/build.js
docker exec n8n n8n import:workflow --input=/home/node/.n8n/workflows/novel-video.json
```

Then publish the workflow again in the editor (importing unpublishes it).

| File | Node |
|---|---|
| `prepare-job.js` | Prepare Job: form → settings, art styles, ComfyUI model file names |
| `build-gemini-request.js` | Build Gemini Request: prompt, pacing, JSON schema, model list |
| `choose-model.js` | Choose Model: same fallback logic as the manga workflow |
| `parse-script.js` | Parse Script: checks the answer, merges the bible, voice segments |
| `build-image-plan.js` | Build Image Plan → `images.json` for `bin/novel-images.js` |
| `build-render-plan.js` | Build Render Plan → `plan.json` for `bin/manga-render.js` (`motion: 'drift'`) |
| `render-result.js` | Render Result |
| `gemini-audio-to-file.js` | Gemini Audio to File (same as the manga workflow) |
