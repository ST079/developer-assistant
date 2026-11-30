#!/usr/bin/env node
// Builds the n8n workflow "Novel to Story Video (Gemini)" from the code-node files in this folder:
//
//   node n8n/workflows/novel-video/build.js            -> n8n/workflows/novel-video.json
//
// Then import it (and republish it in the editor, see the setup note in the workflow):
//   docker exec n8n n8n import:workflow --input=/home/node/.n8n/workflows/novel-video.json
//
// Edit the .js files here rather than the code nodes in the editor, or your edits are lost on the next build.

'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const HERE = __dirname;
const OUT = path.join(HERE, '..', 'novel-video.json');
const code = (file) => fs.readFileSync(path.join(HERE, file), 'utf8');
// Stable ids, so a rebuild changes only what changed.
const uuid = (name) => {
  const h = crypto.createHash('sha1').update(`novel-video:${name}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

const GEMINI_CRED = { googlePalmApi: { id: '0HVRGD8g3lLIOSF2', name: 'Google Gemini(PaLM) Api account' } };
const YOUTUBE_CRED = { youTubeOAuth2Api: { id: 'PbRPsrIIPWAb2r10', name: 'YouTube account' } };
const JOB = (field) => `{{ $('Prepare Job').first().json.${field} }}`;

const nodes = [];
const connections = {};
function add(name, type, typeVersion, position, parameters, extra = {}) {
  nodes.push({ parameters, id: uuid(name), name, type, typeVersion, position, ...extra });
}
function link(from, to, output = 0) {
  connections[from] ??= { main: [] };
  while (connections[from].main.length <= output) connections[from].main.push([]);
  connections[from].main[output].push({ node: to, type: 'main', index: 0 });
}
const dropdown = (fieldLabel, options, extra = {}) => ({
  fieldLabel,
  fieldType: 'dropdown',
  fieldOptions: { values: options.map((option) => ({ option })) },
  requiredField: true,
  ...extra,
});
const ifTrue = (name, leftValue) => ({
  conditions: {
    options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
    conditions: [{ id: uuid(`${name}:cond`), leftValue, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
    combinator: 'and',
  },
  options: {},
});

// ---------- Row 1: fetch the novel ----------
const Y1 = 380;
add('Novel Form', 'n8n-nodes-base.formTrigger', 2.3, [260, Y1], {
  formTitle: 'Novel to story video',
  formDescription:
    'Paste the link to a web-novel chapter (Royal Road, NovelBin, FreeWebNovel, Wuxiaworld, a translator blog, ...). The chapter text is downloaded, Gemini turns it into scenes with narration, every scene is drawn with the same faces for each character, a Gemini or Kokoro voice reads it and ffmpeg renders the video. Use the same novel title for every chapter of a novel: its characters then keep their looks from video to video.',
  formFields: {
    values: [
      { fieldLabel: 'Chapter link', placeholder: 'https://www.royalroad.com/fiction/.../chapter/...' },
      dropdown('Chapters to include', ['1 (just this chapter)', '2', '3', '4', '5', '8', '10']),
      { fieldLabel: 'Novel title', placeholder: 'Optional: read from the page if empty. Keep it the same for every chapter.' },
      { fieldLabel: 'Or paste the chapter text', fieldType: 'textarea', placeholder: 'Only if the site blocks downloads: paste the chapter here (the link is then just for the credits).' },
      dropdown('Narration style', ['Detailed recap', 'Full story narration', 'Quick recap']),
      dropdown('Art style', ['Manhwa / webtoon', 'Anime', 'Fantasy painting', 'Cinematic realistic', 'Dark ink']),
      dropdown('Image engine', [
        'Local ComfyUI (FLUX.2 klein on this Mac, same faces in every scene)',
        'Pollinations (free cloud, no setup, slower, faces vary more)',
      ]),
      dropdown('Narration language', ['English', 'Hindi (हिन्दी)']),
      dropdown('Video format', ['16:9 (YouTube video)', '9:16 (Shorts / TikTok / Reels)']),
      dropdown('Narrator voice', [
        'Gemini Charon (informative male)',
        'Gemini Fenrir (energetic male, Hindi & English)',
        'Gemini Orus (firm male)',
        'Gemini Iapetus (clear male)',
        'Gemini Puck (upbeat male)',
        'Gemini Kore (firm female)',
        'Gemini Leda (youthful female)',
        'Gemini Zephyr (bright female)',
        'Kokoro am_onyx (US male, deep, local)',
        'Kokoro am_michael (US male, local)',
        'Kokoro bm_george (UK male, local)',
        'Kokoro af_heart (US female, local)',
        'Kokoro hm_omega (Hindi male, local)',
        'Kokoro hf_alpha (Hindi female, local)',
      ]),
      dropdown('Voice speed', ['1.0 (normal)', '1.1 (a bit faster)', '1.2 (fast)', '0.9 (slower)']),
      dropdown('Upload to YouTube', ['No, just save the MP4', 'Yes, upload as private']),
      dropdown('Subtitles', ['Burned into the video', 'Separate .srt file only']),
      dropdown('Background music', ['Soft ambient (built in)', 'Random track from my music folder', 'None']),
      { fieldLabel: 'Notes for the narrator', fieldType: 'textarea', placeholder: 'Optional: what to emphasise, how a character looks, names to spell a certain way' },
    ],
  },
  responseMode: 'onReceived',
  options: {
    path: 'novel-video',
    buttonLabel: 'Make my video',
    appendAttribution: false,
    respondWithOptions: {
      values: {
        respondWith: 'text',
        formSubmittedText:
          'Got it! Your video is being made. Drawing the scenes takes a while (about half a minute to a minute per scene). It will be saved in your n8n folder under novel-videos/.',
      },
    },
  },
}, { webhookId: uuid('Novel Form:webhook') });

add('Prepare Job', 'n8n-nodes-base.code', 2, [500, Y1], { jsCode: code('prepare-job.js') });
add('Create Job Folders', 'n8n-nodes-base.executeCommand', 1, [740, Y1], {
  command: `=find /home/node/.n8n-files/novel-jobs -mindepth 1 -maxdepth 1 -type d -mmin +720 -exec rm -rf {} \\; 2>/dev/null; mkdir -p ${JOB('jobDir')}/pages ${JOB('jobDir')}/audio && echo ok`,
}, { executeOnce: true });
add('Restore Job', 'n8n-nodes-base.code', 2, [980, Y1], {
  jsCode: "// The folder step above outputs the command's result; bring back the job item.\nreturn $('Prepare Job').all();\n",
});
add('Job to File', 'n8n-nodes-base.convertToFile', 1.1, [1220, Y1], {
  operation: 'toText',
  sourceProperty: 'jobFile', // job.json for novel-fetch.js, built by "Prepare Job"
  binaryPropertyName: 'data',
  options: { fileName: 'job.json' },
});
add('Save Job File', 'n8n-nodes-base.readWriteFile', 1, [1460, Y1], {
  operation: 'write',
  fileName: `=${JOB('jobDir')}/job.json`,
  dataPropertyName: 'data',
  options: {},
});
add('Fetch Chapters', 'n8n-nodes-base.executeCommand', 1, [1700, Y1], {
  command: `=node ${JOB('fetchScript')} ${JOB('jobDir')}/job.json`,
}, { executeOnce: true });
add('Read Story', 'n8n-nodes-base.readWriteFile', 1, [1940, Y1], {
  fileSelector: `=${JOB('jobDir')}/story.json`,
  options: { dataPropertyName: 'data' },
});
add('Story to Text', 'n8n-nodes-base.extractFromFile', 1, [2180, Y1], {
  operation: 'text',
  binaryPropertyName: 'data',
  destinationKey: 'data',
  options: {},
});

// ---------- Row 2: Gemini writes the script, the voice reads it ----------
const Y2 = 760;
add('Build Gemini Request', 'n8n-nodes-base.code', 2, [260, Y2], { jsCode: code('build-gemini-request.js') });
add('Choose Model', 'n8n-nodes-base.code', 2, [500, Y2], { jsCode: code('choose-model.js') });
add('Wait Before Next Round?', 'n8n-nodes-base.if', 2.2, [740, Y2], ifTrue('Wait Before Next Round?', '={{ $json.waitFirst }}'));
add('Wait 1 Minute', 'n8n-nodes-base.wait', 1.1, [860, Y2 + 250], { amount: 60, unit: 'seconds' }, { webhookId: uuid('Wait 1 Minute:webhook') });
add('Gemini: Write Script', 'n8n-nodes-base.httpRequest', 4.2, [980, Y2], {
  method: 'POST',
  url: '=https://generativelanguage.googleapis.com/v1beta/models/{{ $json.model }}:generateContent',
  authentication: 'predefinedCredentialType',
  nodeCredentialType: 'googlePalmApi',
  sendBody: true,
  specifyBody: 'json',
  jsonBody: "={{ $('Build Gemini Request').first().json.requestBody }}",
  options: { timeout: 900000 },
}, { onError: 'continueErrorOutput', credentials: GEMINI_CRED });
add('Parse Script', 'n8n-nodes-base.code', 2, [1220, Y2], { jsCode: code('parse-script.js') });
add('Gemini Voice?', 'n8n-nodes-base.if', 2.2, [1460, Y2], {
  conditions: {
    options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
    conditions: [{ id: uuid('Gemini Voice?:cond'), leftValue: "={{ $('Prepare Job').first().json.engine }}", rightValue: 'gemini', operator: { type: 'string', operation: 'equals' } }],
    combinator: 'and',
  },
  options: {},
});
add('Gemini: Narrate Segment', 'n8n-nodes-base.httpRequest', 4.2, [1700, Y2 - 60], {
  method: 'POST',
  url: 'https://generativelanguage.googleapis.com/v1beta/interactions',
  authentication: 'predefinedCredentialType',
  nodeCredentialType: 'googlePalmApi',
  sendHeaders: true,
  headerParameters: { parameters: [{ name: 'Api-Revision', value: '2026-05-20' }] },
  sendBody: true,
  specifyBody: 'json',
  jsonBody:
    "={{ JSON.stringify({ model: 'gemini-3.8-flash-tts', input: [{ type: 'user_input', content: [{ type: 'text', text: $json.narration, annotations: [{ type: 'speech_metadata', style: $('Prepare Job').first().json.ttsStyle }] }] }], response_format: { type: 'audio' }, generation_config: { speech_config: [{ voice: $('Prepare Job').first().json.voice }] } }) }}",
  options: { batching: { batch: { batchSize: 1, batchInterval: 3000 } }, timeout: 300000 },
}, { retryOnFail: true, maxTries: 3, waitBetweenTries: 5000, onError: 'continueErrorOutput', credentials: GEMINI_CRED });
add('Gemini Audio to File', 'n8n-nodes-base.code', 2, [1940, Y2 - 60], { mode: 'runOnceForEachItem', jsCode: code('gemini-audio-to-file.js') });
add('Kokoro: Narrate Segment', 'n8n-nodes-base.httpRequest', 4.2, [1940, Y2 + 110], {
  method: 'POST',
  url: 'http://kokoro:8880/v1/audio/speech',
  sendBody: true,
  specifyBody: 'json',
  jsonBody:
    "={{ JSON.stringify({ model: 'kokoro', input: $('Parse Script').item.json.narration, voice: $('Prepare Job').first().json.fallbackVoice, speed: $('Prepare Job').first().json.speed, response_format: 'mp3', lang_code: $('Prepare Job').first().json.language === 'hindi' ? 'h' : undefined }) }}",
  options: {
    batching: { batch: { batchSize: 2, batchInterval: 0 } },
    response: { response: { responseFormat: 'file', outputPropertyName: 'data' } },
    timeout: 1800000,
  },
}, { retryOnFail: true, maxTries: 2, waitBetweenTries: 3000 });
add('Save Audio', 'n8n-nodes-base.readWriteFile', 1, [2180, Y2], {
  operation: 'write',
  fileName: "={{ $('Parse Script').item.json.audioFile }}",
  dataPropertyName: 'data',
  options: {},
});

// ---------- Row 3: draw, render, save, upload ----------
const Y3 = 1320;
add('Build Image Plan', 'n8n-nodes-base.code', 2, [260, Y3], { jsCode: code('build-image-plan.js') });
add('Image Plan to File', 'n8n-nodes-base.convertToFile', 1.1, [500, Y3], {
  operation: 'toText',
  sourceProperty: 'plan',
  binaryPropertyName: 'data',
  options: { fileName: 'images.json' },
});
add('Save Image Plan', 'n8n-nodes-base.readWriteFile', 1, [740, Y3], {
  operation: 'write',
  fileName: `=${JOB('jobDir')}/images.json`,
  dataPropertyName: 'data',
  options: {},
});
add('Draw Scenes', 'n8n-nodes-base.executeCommand', 1, [980, Y3], {
  command: `=node ${JOB('imagesScript')} ${JOB('jobDir')}/images.json`,
}, { executeOnce: true });
add('Build Render Plan', 'n8n-nodes-base.code', 2, [1220, Y3], { jsCode: code('build-render-plan.js') });
add('Plan to File', 'n8n-nodes-base.convertToFile', 1.1, [1460, Y3], {
  operation: 'toText',
  sourceProperty: 'plan',
  binaryPropertyName: 'data',
  options: { fileName: 'plan.json' },
});
add('Save Render Plan', 'n8n-nodes-base.readWriteFile', 1, [1700, Y3], {
  operation: 'write',
  fileName: `=${JOB('jobDir')}/plan.json`,
  dataPropertyName: 'data',
  options: {},
});
add('Render Video (ffmpeg)', 'n8n-nodes-base.executeCommand', 1, [1940, Y3], {
  command: `=node ${JOB('renderScript')} ${JOB('jobDir')}/plan.json`,
}, { executeOnce: true });
add('Render Result', 'n8n-nodes-base.code', 2, [2180, Y3], { jsCode: code('render-result.js') });
add('Upload to YouTube?', 'n8n-nodes-base.if', 2.2, [2420, Y3], ifTrue('Upload to YouTube?', '={{ $json.uploadToYouTube }}'));
add('Read Final Video', 'n8n-nodes-base.readWriteFile', 1, [2660, Y3 - 100], {
  fileSelector: `=${JOB('jobDir')}/final.mp4`,
  options: { dataPropertyName: 'data' },
});
const META = "$('Parse Script').first().json.meta";
add('Upload to YouTube', 'n8n-nodes-base.youTube', 1, [2900, Y3 - 100], {
  resource: 'video',
  operation: 'upload',
  title: `={{ ${META}.videoTitle }}`,
  regionCode: 'US',
  categoryId: '24',
  binaryProperty: 'data',
  options: {
    description: `={{ ${META}.youtubeDescription }}\n\nBased on the novel "{{ ${META}.seriesTitle }}".`,
    tags: `={{ ${META}.tags.join(',') }}`,
    privacyStatus: 'private',
    selfDeclaredMadeForKids: false,
    defaultLanguage: 'en',
  },
}, { credentials: YOUTUBE_CRED });
add('Read Thumbnail', 'n8n-nodes-base.readWriteFile', 1, [3140, Y3 - 100], {
  fileSelector: `=${JOB('jobDir')}/thumbnail.jpg`,
  options: { dataPropertyName: 'data' },
}, { onError: 'continueRegularOutput' });
add('Set YouTube Thumbnail', 'n8n-nodes-base.httpRequest', 4.2, [3380, Y3 - 100], {
  method: 'POST',
  url: "=https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId={{ $('Upload to YouTube').first().json.uploadId || $('Upload to YouTube').first().json.id }}&uploadType=media",
  authentication: 'predefinedCredentialType',
  nodeCredentialType: 'youTubeOAuth2Api',
  sendBody: true,
  contentType: 'binaryData',
  inputDataFieldName: 'data',
  options: { timeout: 120000 },
}, { onError: 'continueRegularOutput', retryOnFail: true, maxTries: 2, waitBetweenTries: 5000, credentials: YOUTUBE_CRED });
add('Clean Up Temp Files', 'n8n-nodes-base.executeCommand', 1, [3620, Y3], {
  command: `=rm -rf ${JOB('jobDir')} && echo "Done. Video folder on your Mac: ~/Mero/developer-assistant/n8n/novel-videos/${JOB('jobId')}"`,
}, { executeOnce: true });

// ---------- Notes ----------
const W = 3640;
add('Setup Notes', 'n8n-nodes-base.stickyNote', 1, [220, -300], {
  content: [
    '## Novel to story video',
    'Paste a chapter link in the form, get a narrated MP4: Gemini splits the chapter into scenes and writes the narration, every scene is drawn, a voice reads it, ffmpeg renders it with subtitles and a slow camera drift.',
    '',
    '**Same faces in every scene, and in every chapter**',
    'Gemini keeps a *series bible* per novel: one fixed look per character and place, plus the story so far. Each character gets one reference portrait, and the local engine draws every scene from the portraits of the people in it. All of it lives in `~/Mero/developer-assistant/n8n/novel-series/<novel>/` (`bible.json`, `characters/<style>/<id>.png`). Don\'t like a face? Delete its portrait and it is redrawn next time, or put your own picture at `characters/<id>.png`.',
    '',
    '**Before the first run**',
    '1. Image engine, pick one in the form:',
    '   - *Local ComfyUI* (best): run `comfyui/setup.sh` once on the Mac (installs ComfyUI, the GGUF nodes and FLUX.2 klein 4B, about 9 GB), then `comfyui/start.sh` whenever you make videos. n8n reaches it at `http://host.docker.internal:8188`.',
    '   - *Pollinations*: nothing to install. Free tier: one picture every 45 s, at most 1024x576, a small logo in a corner, and no reference pictures, so faces vary more.',
    '2. Gemini: the same free *Google Gemini(PaLM) Api* credential as the manga workflow.',
    '3. YouTube (only if you upload): the same *YouTube OAuth2* credential.',
    '4. Publish the workflow, then open the form: `http://localhost:5678/form/novel-video`',
    '',
    '**Output**: `~/Mero/developer-assistant/n8n/novel-videos/<job>/` with the MP4, .srt captions, script.txt (narration and picture prompts), youtube.txt (with links to the original chapters) and thumbnail.jpg.',
    '',
    'The code nodes are built from `n8n/workflows/novel-video/*.js` by `build.js`: edit those files, rebuild and re-import, or your edits in the editor are lost on the next build.',
  ].join('\n'),
  width: 760,
  height: 560,
  color: 4,
});
add('Row 1 Note', 'n8n-nodes-base.stickyNote', 1, [220, Y1 - 120], {
  content: '### 1. Fetch the novel\nDownload the chapter (and the next ones), pull out the story text; if the site blocks it, Jina Reader fetches it. Load the series bible from earlier chapters.',
  width: W,
  height: 300,
  color: 7,
});
add('Row 2 Note', 'n8n-nodes-base.stickyNote', 1, [220, Y2 - 120], {
  content: '### 2. Gemini writes the scenes and the voice reads them\nOne Gemini call sees the chapters and the bible: it adds new characters (old ones stay unchanged), splits the story into scenes and writes the narration. Each segment is voiced by Gemini TTS (free) or the local Kokoro server.',
  width: W,
  height: 460,
  color: 7,
});
add('Row 3 Note', 'n8n-nodes-base.stickyNote', 1, [220, Y3 - 210], {
  content: '### 3. Draw, render, save, upload\nPortraits for new characters, then one picture per scene drawn from those portraits (ComfyUI) or from the written looks (Pollinations). Then the video: each picture fills the screen with a slow camera drift, subtitles burned in.',
  width: W,
  height: 420,
  color: 7,
});

// ---------- Wiring ----------
[
  ['Novel Form', 'Prepare Job'],
  ['Prepare Job', 'Create Job Folders'],
  ['Create Job Folders', 'Restore Job'],
  ['Restore Job', 'Job to File'],
  ['Job to File', 'Save Job File'],
  ['Save Job File', 'Fetch Chapters'],
  ['Fetch Chapters', 'Read Story'],
  ['Read Story', 'Story to Text'],
  ['Story to Text', 'Build Gemini Request'],
  ['Build Gemini Request', 'Choose Model'],
  ['Choose Model', 'Wait Before Next Round?'],
  ['Wait 1 Minute', 'Gemini: Write Script'],
  ['Gemini: Write Script', 'Parse Script'],
  ['Parse Script', 'Gemini Voice?'],
  ['Gemini Audio to File', 'Save Audio'],
  ['Kokoro: Narrate Segment', 'Save Audio'],
  ['Save Audio', 'Build Image Plan'],
  ['Build Image Plan', 'Image Plan to File'],
  ['Image Plan to File', 'Save Image Plan'],
  ['Save Image Plan', 'Draw Scenes'],
  ['Draw Scenes', 'Build Render Plan'],
  ['Build Render Plan', 'Plan to File'],
  ['Plan to File', 'Save Render Plan'],
  ['Save Render Plan', 'Render Video (ffmpeg)'],
  ['Render Video (ffmpeg)', 'Render Result'],
  ['Render Result', 'Upload to YouTube?'],
  ['Read Final Video', 'Upload to YouTube'],
  ['Upload to YouTube', 'Read Thumbnail'],
  ['Read Thumbnail', 'Set YouTube Thumbnail'],
  ['Set YouTube Thumbnail', 'Clean Up Temp Files'],
].forEach(([a, b]) => link(a, b));
link('Wait Before Next Round?', 'Wait 1 Minute', 0);
link('Wait Before Next Round?', 'Gemini: Write Script', 1);
link('Gemini: Write Script', 'Choose Model', 1); // error output: try the next model
link('Gemini Voice?', 'Gemini: Narrate Segment', 0);
link('Gemini Voice?', 'Kokoro: Narrate Segment', 1);
link('Gemini: Narrate Segment', 'Gemini Audio to File', 0);
link('Gemini: Narrate Segment', 'Kokoro: Narrate Segment', 1); // Gemini TTS failed: Kokoro reads it
link('Upload to YouTube?', 'Read Final Video', 0);
link('Upload to YouTube?', 'Clean Up Temp Files', 1);

// Choose Model reads the request from "Build Gemini Request" and the failed call from the node
// named in its code; the manga version calls it "Gemini: Write Narration".
const chooser = nodes.find((n) => n.name === 'Choose Model');
chooser.parameters.jsCode = chooser.parameters.jsCode.replace(/Gemini: Write Narration/g, 'Gemini: Write Script');

const workflow = {
  id: 'NovelVideoClaude',
  name: 'Novel to Story Video (Gemini)',
  nodes,
  connections,
  active: false,
  settings: { executionOrder: 'v1', binaryMode: 'separate', saveManualExecutions: true },
  pinData: {},
  meta: { templateCredsSetupCompleted: true },
  tags: [],
};
fs.writeFileSync(OUT, `${JSON.stringify(workflow, null, 1)}\n`);
console.log(`wrote ${path.relative(process.cwd(), OUT)}: ${nodes.length} nodes`);
