// Writes images.json for novel-images.js (~/.n8n/bin), which draws the character portraits,
// one picture per scene and the thumbnail portraits.
const job = $('Prepare Job').first().json;
const meta = $('Parse Script').first().json.meta;

const plan = {
  jobDir: job.jobDir,
  seriesDir: meta.seriesDir,
  ffmpeg: job.ffmpeg,
  engine: job.imageEngine,
  comfyUrl: job.comfyUrl,
  comfy: job.comfy,
  styleKey: job.styleKey,
  stylePrompt: job.stylePrompt,
  landscape: job.format !== 'vertical',
  seed: meta.seriesSlug, // same seed for the whole series: steadier style between chapters
  characters: meta.bible.characters,
  locations: meta.bible.locations,
  scenes: meta.scenes.map(({ n, characters, location, shot, image }) => ({ n, characters, location, shot, image })),
  thumbnails: meta.thumbnails.map((t, i) => ({ n: 901 + i, character: t.character, prompt: t.prompt })),
  bible: meta.bible,
};

return [{ json: { plan: JSON.stringify(plan, null, 1) } }];
