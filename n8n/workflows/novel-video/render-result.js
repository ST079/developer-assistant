// Reads the RESULT line manga-render.js prints and reports where the files are.
const job = $('Prepare Job').first().json;
const meta = $('Parse Script').first().json.meta;
const stdout = String($input.first().json.stdout || '');
const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
if (!line) throw new Error(`Render finished without a RESULT line. Output was:\n${stdout.slice(-2000)}`);

const result = JSON.parse(line.slice('RESULT '.length));
const minutes = Math.floor(result.seconds / 60);
const seconds = Math.round(result.seconds % 60);

return [
  {
    json: {
      ...result,
      length: `${minutes}:${String(seconds).padStart(2, '0')}`,
      sizeMB: Math.round((result.bytes / 1048576) * 10) / 10,
      folderOnMac: `~/Mero/developer-assistant/n8n/novel-videos/${job.jobId}`,
      seriesFolderOnMac: `~/Mero/developer-assistant/n8n/novel-series/${meta.seriesSlug}`,
      characters: meta.bible.characters.length,
      newCharacters: meta.newCharacters,
      uploadToYouTube: job.uploadToYouTube,
    },
  },
];
