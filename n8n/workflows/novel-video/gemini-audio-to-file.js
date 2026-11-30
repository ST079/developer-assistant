// Gemini TTS answers with the narration as a base64 WAV (24 kHz mono) inside its JSON.
// Turn it into a file for "Save Audio".
const r = $json;
let data = '';
for (const step of r.steps || []) {
  for (const part of step.content || []) {
    if (part.type === 'audio' && part.data) data = part.data;
  }
}
if (!data) {
  throw new Error(`Gemini TTS returned no audio${r.error ? `: ${JSON.stringify(r.error).slice(0, 300)}` : ''}.`);
}
return {
  json: { model: r.model, audioBytes: Math.round((data.length * 3) / 4) },
  binary: { data: { data, mimeType: 'audio/wav', fileName: 'narration.wav', fileExtension: 'wav' } },
};
