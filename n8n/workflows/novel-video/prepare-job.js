// Reads the form submission and sets up the job. Every later node reads its settings from here.
const form = $input.first().json;
const pick = (value, fallback) =>
  value === undefined || value === null || String(value).trim() === '' ? fallback : String(value).trim();
const slugify = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);

const url = pick(form['Chapter link'], '');
const pastedText = pick(form['Or paste the chapter text'], '');
if (!url && !pastedText) throw new Error('Give a chapter link, or paste the chapter text into the form.');
const seriesTitle = pick(form['Novel title'], '');
// The novel's characters are stored under its title (or the name in its link). Pasted text with
// neither would share one folder with every other such novel and mix up their characters.
if (pastedText && !url && !seriesTitle) {
  throw new Error('When you paste the chapter text, also give the novel title (or the chapter link), so its characters keep their looks.');
}

// Art styles: the words every picture prompt starts with. The key also names the folder of
// character portraits, so each style keeps its own set of faces.
const STYLES = {
  manhwa: 'Korean manhwa webtoon illustration, clean confident line art, cel shading, rich saturated colours, dramatic lighting, detailed background',
  anime: 'high quality anime key visual, clean line art, soft cel shading, luminous colours, detailed painted background',
  painting: 'epic fantasy digital painting, painterly brushwork, cinematic lighting, rich colour, detailed environment, book cover quality',
  cinematic: 'cinematic film still, photorealistic, 35mm photograph, natural skin texture, dramatic film lighting, shallow depth of field',
  ink: 'dark fantasy ink illustration, heavy black ink lines and cross-hatching, muted desaturated colours with a single accent colour, gritty atmosphere',
};
const styleChoice = pick(form['Art style'], 'Manhwa');
const styleKey =
  Object.keys(STYLES).find((k) => styleChoice.toLowerCase().startsWith(k)) ||
  (styleChoice.startsWith('Fantasy') ? 'painting' : styleChoice.startsWith('Dark') ? 'ink' : styleChoice.startsWith('Cinematic') ? 'cinematic' : 'manhwa');

// Name of the job folder: the novel's name (the title, or the part of the link before "chapter")
// and the chapter's, e.g. royalroad.com/fiction/21220/mother-of-learning/chapter/301778/1-good-morning-brother
// -> "mother-of-learning-1-good-morning-brother".
const fromUrl = (() => {
  try {
    // (no URL class in the Code node's sandbox: take the path by hand)
    const pathname = url.replace(/^[a-z]+:\/\/[^/]+/i, '').replace(/[?#].*$/, '');
    const parts = pathname.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
    const cut = parts.findIndex((p) => /chapter|chap[-_.]?\d|^ch[-_.]?\d|^c\d+$|^episode|^ep[-_.]?\d/i.test(p));
    const generic = /^(novel|novels|book|books|fiction|series|read|story|stories|works|novel-book)$/i;
    const novel = (cut >= 0 ? parts.slice(0, cut) : parts.slice(0, -1)).filter((p) => /[a-z]{2}/i.test(p) && !generic.test(p)).pop() || '';
    const chapter = parts[parts.length - 1] || '';
    return `${seriesTitle || novel.replace(/^\d+[-_]/, '')} ${chapter === novel ? '' : chapter}`;
  } catch {
    return seriesTitle;
  }
})();
const slug = slugify(fromUrl || seriesTitle || 'novel') || 'novel';
const stamp =
  typeof $now !== 'undefined'
    ? $now.toFormat('yyyyMMdd-HHmmss') // workflow time zone
    : new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
const jobId = `${stamp}-${slug}`;
const vertical = pick(form['Video format'], '16:9').startsWith('9:16');

const job = {
  jobId,
  slug,
  url,
  pastedText,
  seriesTitle,
  chapterCount: parseInt(pick(form['Chapters to include'], '1'), 10) || 1,
  style: pick(form['Narration style'], 'Detailed recap'),
  notes: pick(form['Notes for the narrator'], ''),
  styleKey,
  stylePrompt: STYLES[styleKey],
  // 'comfyui': FLUX.2 klein on the Mac, reference portraits keep faces the same.
  // 'pollinations': free cloud images, no setup, one picture every 45 s.
  imageEngine: pick(form['Image engine'], 'Local').startsWith('Pollinations') ? 'pollinations' : 'comfyui',
  comfyUrl: 'http://host.docker.internal:8188',
  // ComfyUI model files (comfyui/setup.sh downloads these). .gguf files load with the ComfyUI-GGUF
  // nodes; to use full-size .safetensors files instead, put their names here.
  comfy: {
    unet: 'flux-2-klein-4b-Q8_0.gguf',
    clip: 'Qwen3-4B-Q6_K.gguf',
    vae: 'flux2-vae.safetensors',
    steps: 4,
  },
  format: vertical ? 'vertical' : 'landscape',
  width: vertical ? 1080 : 1920,
  height: vertical ? 1920 : 1080,
  language: pick(form['Narration language'], 'English').startsWith('Hindi') ? 'hindi' : 'english',
  // Narrator: "Gemini <Voice> (...)" uses Gemini's TTS (free tier); "Kokoro <id> (...)" the local Kokoro server.
  ...(() => {
    const parts = pick(form['Narrator voice'], 'Gemini Charon').split(' ');
    if (parts[0] === 'Gemini') return { engine: 'gemini', voice: parts[1] || 'Charon' };
    return { engine: 'kokoro', voice: parts[0] === 'Kokoro' ? parts[1] : parts[0] };
  })(),
  speed: parseFloat(pick(form['Voice speed'], '1.0')) || 1.0,
  uploadToYouTube: pick(form['Upload to YouTube'], 'No').startsWith('Yes'),
  burnSubtitles: !pick(form['Subtitles'], 'Burned').startsWith('Separate'),
  music: (() => {
    const choice = pick(form['Background music'], 'Soft ambient');
    if (choice.startsWith('Random')) return 'folder';
    if (choice.startsWith('None')) return 'none';
    return 'builtin';
  })(),
  // Read/Write Files nodes may only touch ~/.n8n-files, so temp files live there. Finished videos
  // and the series bibles (characters and their portraits) live in the n8n folder mounted from the Mac.
  jobDir: `/home/node/.n8n-files/novel-jobs/${jobId}`,
  outputDir: `/home/node/.n8n/novel-videos/${jobId}`,
  seriesRoot: '/home/node/.n8n/novel-series',
  ffmpeg: '/home/node/.n8n/bin/ffmpeg',
  ffprobe: '/home/node/.n8n/bin/ffprobe',
  fetchScript: '/home/node/.n8n/bin/novel-fetch.js',
  imagesScript: '/home/node/.n8n/bin/novel-images.js',
  renderScript: '/home/node/.n8n/bin/manga-render.js',
};

// Kokoro voices speak one language: a Hindi script needs hm_/hf_, an English one the others.
if (job.engine === 'kokoro') {
  const hindiVoice = /^h[fm]_/.test(job.voice);
  if (job.language === 'hindi' && !hindiVoice) job.voice = 'hm_omega';
  if (job.language !== 'hindi' && hindiVoice) job.voice = 'am_michael';
}
// Kokoro voice used if a Gemini TTS request fails.
job.fallbackVoice = job.engine === 'kokoro' ? job.voice : job.language === 'hindi' ? 'hm_omega' : 'am_michael';
// Delivery for Gemini TTS (it has no speed setting, so the pace is part of the style).
const pace = job.speed >= 1.15 ? ', at a fast pace' : job.speed >= 1.05 ? ', at a brisk pace' : job.speed < 0.95 ? ', at a calm, unhurried pace' : '';
job.ttsStyle = `immersive ${job.language === 'hindi' ? 'Hindi ' : ''}audiobook storyteller for a YouTube novel channel, warm and clear, building suspense and giving dramatic emphasis to key moments${pace}`;

// job.json for novel-fetch.js (the pasted text can be long, so it travels in a file).
job.jobFile = JSON.stringify({
  jobDir: job.jobDir,
  url: job.url,
  chapterCount: job.chapterCount,
  pastedText: job.pastedText,
  seriesTitle: job.seriesTitle,
  seriesRoot: job.seriesRoot,
  engine: job.imageEngine,
  comfyUrl: job.comfyUrl,
});

return [{ json: job }];
