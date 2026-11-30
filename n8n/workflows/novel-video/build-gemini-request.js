// Builds one Gemini request with the chapter text and the series bible (the characters and places
// from earlier chapters), plus the writing brief. Gemini answers with JSON that matches SCRIPT_SCHEMA.

// Gemini API free-tier models, tried in this order. When one fails (busy, quota used up,
// not available), "Choose Model" moves on to the next. Edit the list to change the order.
const MODELS = ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'];

const job = $('Prepare Job').first().json;
const story = JSON.parse($input.first().json.data);
const hindi = job.language === 'hindi';
const bible = story.bible;

if (!story.chapters?.length) throw new Error('No chapter text came out of "Fetch Chapters".');

const SYSTEM_PROMPT = `You adapt web-novel and light-novel chapters into narrated, illustrated story videos for ${hindi ? 'a Hindi-language' : 'an English-language'} YouTube channel. The video is a sequence of still illustrations, one per scene, each shown full screen while a text-to-speech voice reads your narration, which also appears as subtitles. An image model draws every illustration from your descriptions alone, so your descriptions decide what viewers see.

You return the series bible (cast and places), the scenes with their narration, the YouTube texts and the thumbnail plan.

The series bible
- When you get a bible from earlier chapters, copy every existing character and place unchanged: same id, name and look, even if they don't appear in these chapters. Only add new ones.
- Add every character who is visible in a scene of these chapters. Give each a short id in lowercase kebab-case ("zorian", "kirielle", "old-librarian") that never changes.
- "look" is the one fixed visual description the image model gets for this character in every picture, so it must be concrete and complete on its own: apparent age, gender, build and height, skin tone, face shape and notable features, eye colour, hair colour, length and style, the everyday outfit with its colours, and any signature item (weapon, glasses, scar, jewellery). 35 to 60 words. No names of other characters, no personality, no story. Use what the text says; where it says nothing, choose sensible details that fit the setting, the character's age and status, and keep them distinct from the other characters.
- Places that come back get the same treatment: id, name, and a 20 to 40 word look (architecture, materials, light, colours, atmosphere).
- "story_so_far" sums up the whole story up to the end of these chapters (the earlier summary plus what happens now), in at most 250 words, so the next chapter's video can continue from it.

Scenes
- Split the chapters into scenes in story order. A scene is one illustration: one moment that can be drawn. Stay within the scene count the brief gives.
- "characters": ids of the characters visible in the picture, the most important first, at most 3. Leave out characters who are only mentioned or heard. Use [] when nobody is in the picture (a landscape, a building, an object).
- "location": the id of a place from the bible, or "" for a one-off place (then describe it in "image").
- "shot": wide, medium or close-up. Mix them: close-ups for emotional beats, wide shots to set up a place.
- "image": what the picture shows, for the image model, in 25 to 60 words: who is where, doing what, pose, expression and gaze, camera angle, lighting, time of day, weather, mood and important objects. Refer to characters by name and do not repeat their looks (the bible's look is added automatically), except for changes such as armour, wounds, a disguise or a ball gown. Describe one frozen moment, not a sequence. Nothing written may appear: no signs, letters, readable books, interface windows with text or speech bubbles; show a game-style status window as a glowing translucent blue panel without text.
- "narration": what the narrator says while this picture is on screen. The brief gives the length.

Writing the narration
- Retell the story in your own words, in present tense and third person, as a gripping storyteller. Never copy sentences from the chapter. Quote a line of dialogue only when it carries the moment, and keep quotes short.
${hindi ? `- Write the narration in Hindi, in Devanagari script, in the simple conversational Hindi of Indian story channels. Common English words (power, system, level, magic) are welcome, but write them in Devanagari too, and write names in Devanagari. Never use Latin letters in the narration: a Hindi voice reads it. Write "image" and the bible in English.
` : ''}- A text-to-speech voice reads it, so write plain spoken sentences: no markdown, emojis, brackets, stage directions or scene numbers. Write numbers the way they are said. Spell names exactly as the chapter does.
- The scenes are read one after another as one continuous voice-over. Keep the story flowing from scene to scene and never describe the pictures ("we see", "in this scene", "this image").
- Open with a one- or two-sentence hook. End with a short cliffhanger or wrap-up line. When there is a story so far, the opening may remind viewers in one sentence where the story left off.
- Leave out author's notes, translator notes, ads and calls to support the author or site.

${hindi ? 'Also write a YouTube title in English, under 90 characters, ending with "| Explained in Hindi"; a YouTube description in Hindi (Devanagari) of 2 to 4 sentences that does not spoil the ending; and 5 to 10 tags in English and Hindi.' : 'Also write a YouTube title under 90 characters, a YouTube description of 2 to 4 sentences that does not spoil the ending, and 5 to 10 tags.'}

Finally, plan the YouTube thumbnail: three dramatic close-up portraits side by side, each with one big word under it (like BETRAYED, AWAKENS, GENIUS). Pick the characters who carry the chapter's hook (the same character twice is fine). For each give the character id, the word (one English word, at most 10 letters, uppercase, even for Hindi videos) and "prompt": expression, pose and a dramatic background or effect, 10 to 25 words.`;

// Pacing. Scenes per source word and narration words per scene, by style. Each picture stays on
// screen for its narration, so 20 to 35 words is about 8 to 14 seconds.
const PACING = {
  'Quick recap': { per: 450, words: '15 to 25', guide: 'Keep it brisk and tell only the main plot beats.' },
  'Detailed recap': { per: 260, words: '20 to 35', guide: 'Cover the plot, the important dialogue and how the characters feel.' },
  'Full story narration': {
    per: 180,
    words: '25 to 45',
    guide: 'Retell the whole chapter as an immersive story, scene by scene, keeping its important dialogue, tension and emotions, but in your own words.',
  },
};
const styleKey = Object.keys(PACING).find((k) => job.style.startsWith(k.split(' ')[0])) || 'Detailed recap';
const pace = PACING[styleKey];
const target = Math.min(120, Math.max(8, Math.round(story.words / pace.per)));
const range = `${Math.max(6, Math.round(target * 0.8))} to ${Math.round(target * 1.2)}`;

const bibleText = bible
  ? JSON.stringify({ characters: bible.characters || [], locations: bible.locations || [], story_so_far: bible.storySoFar || '' }, null, 1)
  : 'None: these are the first chapters made into a video for this novel.';

const chapterText = story.chapters
  .map((c, i) => `=== Chapter part ${i + 1}${c.title ? `: ${c.title}` : ''} ===\n${c.text}`)
  .join('\n\n');

const S = (description, extra = {}) => ({ type: 'string', description, ...extra });
const ENTITY = (lookWords) => ({
  type: 'object',
  properties: { id: S('lowercase kebab-case id that never changes'), name: S('Name as the story spells it'), look: S(`Fixed visual description, ${lookWords} words`) },
  required: ['id', 'name', 'look'],
});
const SCRIPT_SCHEMA = {
  type: 'object',
  properties: {
    series_title: S("The novel's title"),
    characters: { type: 'array', description: 'Every character, old ones unchanged first', items: ENTITY('35 to 60') },
    locations: { type: 'array', description: 'Places that come back, old ones unchanged first', items: ENTITY('20 to 40') },
    story_so_far: S('Summary of the whole story up to the end of these chapters, at most 250 words'),
    scenes: {
      type: 'array',
      description: 'The video, one illustration per scene, in story order',
      items: {
        type: 'object',
        properties: {
          characters: { type: 'array', description: 'Ids of visible characters, most important first, at most 3', items: { type: 'string' } },
          location: S('Place id from the bible, or empty'),
          shot: S('Camera distance', { enum: ['wide', 'medium', 'close-up'] }),
          image: S('What the picture shows, 25 to 60 words, for the image model'),
          narration: S('What the narrator says while this picture is on screen'),
        },
        required: ['characters', 'location', 'shot', 'image', 'narration'],
      },
    },
    video_title: S('YouTube title, under 90 characters'),
    youtube_description: S('2 to 4 sentences, no spoilers for the ending'),
    tags: { type: 'array', items: { type: 'string' } },
    thumbnail: {
      type: 'array',
      description: 'Three thumbnail portraits, left to right',
      items: {
        type: 'object',
        properties: {
          character: S('Character id'),
          word: S('One big uppercase word, at most 10 letters'),
          prompt: S('Expression, pose and dramatic background, 10 to 25 words'),
        },
        required: ['character', 'word', 'prompt'],
      },
    },
  },
  required: ['series_title', 'characters', 'locations', 'story_so_far', 'scenes', 'video_title', 'youtube_description', 'tags', 'thumbnail'],
};

const brief = [
  'Adapt these chapters into a story video.',
  '',
  `Novel: ${story.seriesTitle}`,
  `Chapters: ${story.chapters.map((c) => c.title || '(untitled)').join(' / ')} (${story.words} words in all)`,
  `Style: ${styleKey}. ${pace.guide}`,
  `Scenes: ${range} scenes in all. Narration per scene: usually ${pace.words} words${hindi ? ' (Hindi words)' : ''}.`,
  `Narration language: ${hindi ? 'Hindi, in Devanagari script' : 'English'}`,
  `Look of the pictures (the image model adds this; don't repeat it): ${job.stylePrompt}`,
  `Notes from the channel owner: ${job.notes || 'none'}`,
  '',
  'SERIES BIBLE FROM EARLIER CHAPTERS:',
  bibleText,
  '',
  'CHAPTER TEXT:',
  chapterText,
].join('\n');

const body = {
  systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
  contents: [{ role: 'user', parts: [{ text: brief }] }],
  generationConfig: {
    responseMimeType: 'application/json',
    responseJsonSchema: SCRIPT_SCHEMA,
    maxOutputTokens: 65536,
  },
};
const requestBody = JSON.stringify(body);

return [
  {
    json: {
      models: MODELS,
      sceneTarget: target,
      requestKB: Math.round(requestBody.length / 1024),
      story: { seriesTitle: story.seriesTitle, seriesSlug: story.seriesSlug, seriesDir: story.seriesDir, words: story.words, chapters: story.chapters.map(({ text, ...c }) => c), bible },
      requestBody,
    },
  },
];
