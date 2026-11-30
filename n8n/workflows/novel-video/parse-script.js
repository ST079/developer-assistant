// Checks Gemini's answer, merges its cast into the series bible, and turns the scenes into
// narration segments (one item per segment, for the voice). The first item also carries `meta`:
// the bible, the scenes for the image step, and the YouTube texts.
const job = $('Prepare Job').first().json;
const req = $('Build Gemini Request').first().json;
const story = req.story;
const res = $input.first().json;

const blocked = res.promptFeedback?.blockReason;
if (blocked) {
  throw new Error(`Gemini refused to read these chapters (block reason: ${blocked}). Try another chapter, or paste a shorter part of it.`);
}
const candidate = (res.candidates || [])[0];
if (!candidate) throw new Error('Gemini sent back no answer. Run the workflow again in a minute.');
const reason = candidate.finishReason || 'STOP';
if (reason === 'MAX_TOKENS') throw new Error('Gemini ran out of output tokens before finishing. Include fewer chapters per video.');
if (reason === 'RECITATION') {
  throw new Error('Gemini stopped because its answer quoted the novel too closely. Try again, or pick the "Quick recap" style.');
}
if (reason !== 'STOP') {
  throw new Error(`Gemini stopped before finishing (finish reason: ${reason}). If it says SAFETY or PROHIBITED_CONTENT, Google's filters flagged the chapter.`);
}
const text = (candidate.content?.parts || [])
  .filter((part) => !part.thought && typeof part.text === 'string')
  .map((part) => part.text)
  .join('')
  .trim()
  .replace(/^```(?:json)?\s*/i, '')
  .replace(/\s*```$/, '');
if (!text) throw new Error('Gemini returned an empty script. Run the workflow again.');
let script;
try {
  script = JSON.parse(text);
} catch (error) {
  throw new Error(`Could not read Gemini's script as JSON: ${error.message}`);
}

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const toId = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

// ---------- Series bible: old entries stay exactly as they were, so faces never drift ----------
// Gemini sometimes renames an old id ("zorian" -> "zorian-kazinski"); a same-named entry is
// mapped back to the old id instead of becoming a second person.
function merge(old, fresh) {
  const list = (old || []).map((e) => ({ id: e.id, name: e.name, look: e.look }));
  const byId = new Map(list.map((e) => [e.id, e]));
  const byName = new Map(list.map((e) => [oneLine(e.name).toLowerCase(), e]));
  const idMap = new Map(list.map((e) => [e.id, e.id]));
  for (const e of fresh || []) {
    const id = toId(e.id || e.name);
    const name = oneLine(e.name || e.id);
    if (!id) continue;
    const known = byId.get(id) || byName.get(name.toLowerCase());
    if (known) {
      idMap.set(id, known.id);
      continue;
    }
    const entry = { id, name, look: oneLine(e.look) };
    if (!entry.look) continue;
    list.push(entry);
    byId.set(id, entry);
    byName.set(name.toLowerCase(), entry);
    idMap.set(id, id);
  }
  return { list, idMap };
}
const cast = merge(story.bible?.characters, script.characters);
const places = merge(story.bible?.locations, script.locations);

// ---------- Scenes: numbered 1..n, ids checked against the bible ----------
const scenes = (script.scenes || [])
  .map((s) => ({
    characters: [...new Set((s.characters || []).map((c) => cast.idMap.get(toId(c))).filter(Boolean))].slice(0, 3),
    location: places.idMap.get(toId(s.location)) || '',
    shot: ['wide', 'medium', 'close-up'].includes(s.shot) ? s.shot : 'medium',
    image: oneLine(s.image),
    narration: oneLine(s.narration),
  }))
  .filter((s) => s.image)
  .map((s, i) => ({ n: i + 1, ...s }));
if (!scenes.length) throw new Error('The script has no scenes.');
if (scenes.length > 150) throw new Error(`The script has ${scenes.length} scenes; the limit is 150. Include fewer chapters per video.`);

// ---------- Voice segments: consecutive scenes until a sentence ends after 30+ words ----------
// (at most 3 scenes or 70 words). Each scene keeps its word count as the weight that sets how long
// its picture stays on screen while the segment's narration plays.
const words = (t) => (t ? t.split(' ').length : 0);
const segments = [];
let cur = null;
for (const s of scenes) {
  if (!cur) cur = { panels: [], weights: [], texts: [] };
  cur.panels.push(s.n);
  cur.weights.push(Math.max(3, words(s.narration)));
  if (s.narration) cur.texts.push(s.narration);
  const n = words(cur.texts.join(' '));
  const sentenceEnd = /[.!?।]["'”’)]?$/.test(s.narration);
  if ((sentenceEnd && n >= 30) || n >= 70 || cur.panels.length >= 3) {
    segments.push(cur);
    cur = null;
  }
}
if (cur) segments.push(cur);
// A segment with no words at all joins the one before it.
for (let k = segments.length - 1; k > 0; k--) {
  if (!segments[k].texts.length) {
    segments[k - 1].panels.push(...segments[k].panels);
    segments[k - 1].weights.push(...segments[k].weights);
    segments.splice(k, 1);
  }
}
const usable = segments.filter((s) => s.texts.length);
if (!usable.length) throw new Error('The script has no narration.');

// ---------- Thumbnail: three portraits of characters with a picture ----------
const seen = new Map();
for (const s of scenes) for (const c of s.characters) seen.set(c, (seen.get(c) || 0) + 1);
const thumbs = (script.thumbnail || [])
  .map((t) => ({
    character: cast.idMap.get(toId(t.character)),
    word: String(t.word || '').toUpperCase().replace(/[^A-Z0-9!?' -]/g, '').trim().slice(0, 12),
    prompt: oneLine(t.prompt),
  }))
  .filter((t) => t.character)
  .slice(0, 3);
const leads = [...seen.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
while (thumbs.length < 3 && leads.length) thumbs.push({ character: leads[thumbs.length % leads.length], word: '', prompt: 'intense expression, dramatic light' });

const seriesTitle = oneLine(story.bible?.seriesTitle || job.seriesTitle || script.series_title || story.seriesTitle);
const bible = {
  seriesTitle,
  seriesSlug: story.seriesSlug,
  characters: cast.list,
  locations: places.list,
  storySoFar: oneLine(script.story_so_far) || story.bible?.storySoFar || '',
  chapters: [...(story.bible?.chapters || []), ...story.chapters.map((c) => ({ title: c.title, url: c.url, video: job.jobId }))],
};

const meta = {
  seriesTitle,
  seriesSlug: story.seriesSlug,
  seriesDir: story.seriesDir,
  chapters: story.chapters,
  videoTitle: oneLine(script.video_title || `${seriesTitle} ${story.chapters[0]?.title || ''}`).slice(0, 100),
  youtubeDescription: String(script.youtube_description || '').trim(),
  tags: (script.tags || []).map(oneLine).filter(Boolean).slice(0, 15),
  thumbnails: thumbs,
  scenes,
  bible,
  newCharacters: cast.list.length - (story.bible?.characters?.length || 0),
  servedBy: res.modelVersion,
  usage: res.usageMetadata,
};

return usable.map((s, i) => ({
  json: {
    index: i + 1,
    panels: s.panels,
    weights: s.weights,
    narration: s.texts.join(' '),
    first: s.panels[0],
    last: s.panels[s.panels.length - 1],
    audioFile: `${job.jobDir}/audio/seg_${String(i + 1).padStart(3, '0')}.${job.engine === 'gemini' ? 'wav' : 'mp3'}`,
    ...(i === 0 ? { meta } : {}),
  },
}));
