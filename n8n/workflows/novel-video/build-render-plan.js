// Writes plan.json for manga-render.js (~/.n8n/bin), which renders the video: each scene's
// picture fills the screen while its narration plays, with the camera drifting slowly across it.
const job = $('Prepare Job').first().json;
const segs = $('Parse Script').all().map((item) => item.json);
const meta = segs[0].meta;
const oneLine = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim();

// What "Draw Scenes" reported: which thumbnail portraits it drew.
const stdout = String($('Draw Scenes').first().json.stdout || '');
const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
const drawn = line ? JSON.parse(line.slice('RESULT '.length)) : {};

// Thumbnail: the drawn portraits (pages 901-903); if none was drawn, scenes a quarter, half and
// three quarters of the way in.
let thumbPanels = (drawn.thumbnails || []).slice(0, 3);
let thumbWords = thumbPanels.map((n) => meta.thumbnails[n - 901]?.word || '');
let focus = thumbPanels.map(() => 'top');
if (!thumbPanels.length) {
  const shown = meta.scenes.map((s) => s.n);
  thumbPanels = [0.25, 0.5, 0.75].map((f) => shown[Math.floor(shown.length * f)]);
  thumbWords = meta.thumbnails.map((t) => t.word).concat(['', '', '']).slice(0, 3);
  focus = ['', '', ''];
}
const chapterNo = (/(\d+)/.exec(meta.chapters[0]?.title || '') || [])[1];

const plan = {
  jobDir: job.jobDir,
  outputDir: job.outputDir,
  name: job.slug,
  ffmpeg: job.ffmpeg,
  ffprobe: job.ffprobe,
  width: job.width,
  height: job.height,
  motion: 'drift',
  burnSubtitles: job.burnSubtitles,
  language: job.language,
  subtitleFont: job.language === 'hindi' ? 'Kohinoor Devanagari' : 'Arial',
  music: job.music,
  musicDir: '/home/node/.n8n/music',
  builtInMusic: '/home/node/.n8n/bin/ambient-pad.m4a',
  thumbnail: {
    panels: thumbPanels,
    words: thumbWords,
    focus,
    tag: job.language === 'hindi' ? 'HINDI' : chapterNo ? `CHAPTER ${chapterNo}` : 'STORY',
  },
  segments: segs.map((s) => ({ index: s.index, panels: s.panels, weights: s.weights, narration: oneLine(s.narration), audio: s.audioFile })),
  scriptText: [
    `${meta.seriesTitle}: ${meta.chapters.map((c) => c.title).join(' / ')}`,
    '',
    ...segs.map((s) => `[${s.first === s.last ? `scene ${s.first}` : `scenes ${s.first}-${s.last}`}] ${oneLine(s.narration)}`),
    '',
    'SCENES (picture prompts):',
    ...meta.scenes.map((s) => `${s.n}. [${s.shot}; ${s.characters.join(', ') || 'nobody'}${s.location ? ` @ ${s.location}` : ''}] ${s.image}`),
  ].join('\n'),
  youtubeText: [
    `TITLE: ${oneLine(meta.videoTitle)}`,
    '',
    'DESCRIPTION:',
    String(meta.youtubeDescription || ''),
    '',
    `Based on the novel "${meta.seriesTitle}". Original chapters:`,
    ...meta.chapters.map((c) => `${c.title || 'Chapter'}: ${c.url || '(pasted text)'}`),
    '',
    `TAGS: ${(meta.tags || []).map(oneLine).join(', ')}`,
    '',
    'THUMBNAIL: thumbnail.jpg (in this folder)',
  ].join('\n'),
};

return [{ json: { plan: JSON.stringify(plan, null, 1) } }];
