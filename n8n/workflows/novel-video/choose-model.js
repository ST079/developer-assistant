// Chooses the Gemini model for the next attempt.
// - Coming from "Build Gemini Request": the first model in the list.
// - Coming back from the error output of "Gemini: Write Narration": the next model in the list.
// - When every model has failed: waits a minute and goes through the list once more, but only
//   if some failures could pass with time (busy, rate limit, timeout). Otherwise it stops.
const { models } = $('Build Gemini Request').first().json;
const ROUNDS = 2;
const prev = $input.first().json;

if (!prev.error) {
  return [{ json: { model: models[0], attempt: 1, round: 1, waitFirst: false, failures: [] } }];
}

// The failed call: HTTP status and Google's own error message, when there is one.
const err = prev.error;
const causeText = String(err.cause?.message || '');
const status = Number((causeText.match(/^(\d{3})\b/) || [])[1]) || Number(err.httpCode) || null;
let googleMessage = '';
try {
  googleMessage = JSON.parse(JSON.parse(causeText.replace(/^\d{3} - /, ''))).error.message;
} catch {
  googleMessage = '';
}
const reason = String(googleMessage || err.description || err.message || 'unknown error')
  .replace(/\s+/g, ' ')
  .slice(0, 200);
const failures = [...(prev.failures || []), { model: prev.model, round: prev.round, status, reason }];
const report = failures
  .map((f) => `- ${f.model} (try ${f.round}): ${f.status ? `HTTP ${f.status}, ` : ''}${f.reason}`)
  .join('\n');

// Problems that another model can't fix.
const allText = `${reason} ${causeText} ${err.message || ''}`;
if (status === 401 || (status === 400 && /api key|location|billing|payload|too large/i.test(allText))) {
  throw new Error(`Gemini rejected the request:\n${report}`);
}

const index = models.indexOf(prev.model);
if (index >= 0 && index < models.length - 1) {
  return [{ json: { model: models[index + 1], attempt: prev.attempt + 1, round: prev.round, waitFirst: false, failures } }];
}

// Every model failed in this round.
const transient = failures.some(
  (f) => f.round === prev.round && (f.status === null || f.status === 429 || f.status >= 500),
);
if (prev.round < ROUNDS && transient) {
  return [{ json: { model: models[0], attempt: prev.attempt + 1, round: prev.round + 1, waitFirst: true, failures } }];
}
throw new Error(
  `Every Gemini model failed${transient ? " (Google's free tier is probably busy; try again later)" : ''}:\n${report}`,
);
