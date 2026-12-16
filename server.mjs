// Retype: edit the text inside a photo. No dependencies: `node server.mjs`, open http://127.0.0.1:8787
// Gemini backend: Vertex AI via your gcloud login (default), or the AI Studio API if GEMINI_API_KEY is set.
// Neither available → the page falls back to Tesseract + a local repaint.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

const PORT = Number(process.env.PORT || 8787);
const KEY = process.env.GEMINI_API_KEY || '';
// Model ids get retired; each list is tried in order and a "not found" moves on to the next.
const list = (env, def) => (process.env[env] || def).split(',').map(s => s.trim()).filter(Boolean);
const IMAGE_MODELS = list('GEMINI_IMAGE_MODEL', 'gemini-nano-banana-3,gemini-3-pro-image,gemini-3.1-flash-image');
const OCR_MODELS = list('GEMINI_OCR_MODEL', 'gemini-3.8-flash,gemini-3.5-flash,gemini-2.5-flash');
const LOCATION = process.env.GOOGLE_CLOUD_LOCATION || 'global';
const HEDGE_MS = Number(process.env.HEDGE_MS || 30e3); // start a backup text-model call if the first is this slow
const MAX_ATTEMPTS = 3; // edit attempts when the result fails verification
const gcloud = args => { try { return execFileSync('gcloud', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
const PROJECT = KEY ? '' : (process.env.GOOGLE_CLOUD_PROJECT || gcloud(['config', 'get-value', 'project']));
const BACKEND = KEY ? 'AI Studio' : PROJECT ? `Vertex AI (${PROJECT}, ${LOCATION})` : null;
// Pages and assets: flat lowercase names (and img/ ones) with a known extension, so no request path can leave the folder.
const TYPES = { html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', webp: 'image/webp' };
const asset = url => {
  const [, name, ext = 'html'] = url.split('?')[0].match(/^\/((?:img\/)?[a-z0-9-]*)(?:\.(html|css|js|webp))?$/) || [];
  return name === undefined ? null : { file: new URL(`./${name || 'index'}.${ext}`, import.meta.url), type: TYPES[ext] };
};
// Hosted mode (Cloud Run sets K_SERVICE, Railway sets RAILWAY_ENVIRONMENT, anywhere else: HOSTED=1): listen on all interfaces, take tokens from the metadata server,
// answer only the origins in ALLOW_ORIGIN, and cap how many model calls one address can make.
const HOSTED = !!(process.env.K_SERVICE || process.env.RAILWAY_ENVIRONMENT || process.env.HOSTED);
const ORIGINS = list('ALLOW_ORIGIN', '');
const RATE = { max: Number(process.env.RATE_MAX || 40), windowMs: 10 * 60e3, hits: new Map() };

const fail = (status, message) => Object.assign(new Error(message), { status });
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Local: shells out to gcloud for a token, cached 45 min. Hosted: the metadata server (see metadataToken).
let token = { value: '', until: 0 };
async function metadataToken() {
  const res = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', { headers: { 'Metadata-Flavor': 'Google' } });
  const j = await res.json();
  token = { value: j.access_token, until: Date.now() + Math.max(60, j.expires_in - 300) * 1e3 };
}
function vertexToken(force) {
  if (HOSTED) { // refreshed in the background; a forced refresh lands before the caller's next retry
    if (force || Date.now() > token.until) metadataToken().catch(e => console.error('token refresh failed:', e.message));
    if (!token.value) throw fail(503, 'Service is starting, try again in a moment');
    return token.value;
  }
  if (force || Date.now() > token.until) token = { value: gcloud(['auth', 'application-default', 'print-access-token']), until: Date.now() + 45 * 60e3 };
  if (!token.value) throw fail(500, 'No gcloud credentials: run `gcloud auth application-default login`');
  return token.value;
}

function endpoint(model, freshToken, stream) {
  const method = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  if (KEY) return { url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:${method}`, headers: { 'x-goog-api-key': KEY } };
  const host = LOCATION === 'global' ? 'aiplatform.googleapis.com' : `${LOCATION}-aiplatform.googleapis.com`;
  return {
    url: `https://${host}/v1/projects/${PROJECT}/locations/${LOCATION}/publishers/google/models/${model}:${method}`,
    headers: { Authorization: `Bearer ${vertexToken(freshToken)}` },
  };
}

function parseImage(image) {
  const [, mimeType, data] = String(image || '').match(/^data:(image\/[\w+.-]+);base64,([A-Za-z0-9+/=]+)$/) || [];
  if (!data) throw fail(400, 'image must be a base64 data URL');
  return { mimeType, data };
}

// One Gemini call (image + instruction) → first candidate's parts.
// Survives: retired model ids (next in list), 429/5xx/timeouts/network errors (backoff), expired token (refresh once).
// Hedged call for the text model: the provider occasionally takes 50 s+ on a request that normally takes 5 s
// (seen right after bursts, near quota). If the first call is still running after hedgeMs, race a second one on
// the next model and take whichever answers first.
// ponytail: the slower call is left to finish rather than aborted; thread an AbortSignal through if cost matters.
function hedged(models, image, text, generationConfig, timeoutMs, hedgeMs) {
  const first = generate(models, image, text, generationConfig, timeoutMs, true);
  const second = new Promise((resolve, reject) => {
    let pending = true;
    const timer = setTimeout(() => {
      pending = false;
      console.log(`${new Date().toISOString().slice(11, 19)} ${models[0]} still running after ${hedgeMs / 1000}s → hedging`);
      generate([...models.slice(1), models[0]], image, text, generationConfig, timeoutMs, true).then(resolve, reject);
    }, hedgeMs);
    first.then(() => clearTimeout(timer), e => { if (pending) { clearTimeout(timer); reject(e); } });
  });
  return Promise.any([first, second]).catch(e => { throw e.errors?.[0] ?? e; });
}

async function generate(models, image, text, generationConfig, timeoutMs = 120e3, stream = false) {
  const images = [].concat(image).map(i => ({ inlineData: parseImage(i) }));
  const body = JSON.stringify({ contents: [{ role: 'user', parts: [...images, { text }] }], generationConfig });
  let last = fail(502, 'No model available');
  for (const model of models) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleep(1500 * attempt);
      let res, json; const t0 = Date.now();
      try {
        const { url, headers } = endpoint(model, last.status === 401, stream);
        const stop = new AbortController();
        res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body, signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), stop.signal]) });
        json = stream && res.ok ? await readJsonStream(res, stop) : await res.json().catch(() => ({}));
      } catch (e) {
        if (e.status) throw e; // our own error (e.g. no credentials)
        last = fail(504, `${model}: ${e.name === 'TimeoutError' ? 'timed out' : 'network error'}`);
        console.log(`${new Date().toISOString().slice(11, 19)} ${last.message} after ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        continue;
      }
      console.log(`${new Date().toISOString().slice(11, 19)} ${model} → ${res.status} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      if (res.ok) {
        const cand = json.candidates?.[0];
        if (cand?.content?.parts?.length) return cand.content.parts;
        const reason = cand?.finishReason || json.promptFeedback?.blockReason || 'unknown';
        // Recitation ("looks like an existing picture") is a per-model, per-run check, not a policy block: try the next model.
        if (/RECITATION|IMAGE_OTHER/i.test(reason)) { last = fail(422, `Every image model declined this edit as too close to an existing picture (${reason}). Try again, or change the text slightly`); console.log(`${model}: ${reason}, next model`); break; }
        if (/SAFETY|PROHIBITED|BLOCK|SPII/i.test(reason)) throw fail(422, `Blocked by the model's content filter (${reason})`);
        last = fail(502, `${model}: empty response (${reason})`);
        continue;
      }
      last = fail(res.status === 401 ? 401 : 502, `${model}: ${json.error?.message || `HTTP ${res.status}`}`);
      if (res.status === 404 || res.status === 429) break;             // retired id, or its quota is spent → next model
      if (![401, 408, 429, 500, 502, 503, 504].includes(res.status)) throw fail(502, last.message); // not retryable
    }
  }
  throw fail(last.status === 401 ? 502 : last.status, last.message);
}

// Read a streamed JSON answer and hang up as soon as it is complete. Forced-JSON output can otherwise pad with
// whitespace until the token limit (a minute-long stall); this cuts it off at the closing bracket.
async function readJsonStream(res, stop) {
  const decoder = new TextDecoder();
  let buf = '', text = '', finishReason, blockReason;
  const shaped = () => ({ candidates: [{ content: { parts: text ? [{ text }] : [] }, finishReason }], promptFeedback: { blockReason } });
  let finished = false;
  try {
   for await (const chunk of res.body) {
    if (finished) break; // leaving the loop cancels the stream cleanly
    buf += decoder.decode(chunk, { stream: true });
    for (let nl; (nl = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      let event; try { event = JSON.parse(line.slice(5)); } catch { continue; }
      const cand = event.candidates?.[0];
      for (const p of cand?.content?.parts || []) if (!p.thought && p.text) text += p.text;
      finishReason = cand?.finishReason || finishReason;
      blockReason = event.promptFeedback?.blockReason || blockReason;
      const done = text.trimEnd();
      const complete = /[\]}]$/.test(done) && (() => { try { JSON.parse(done); return true; } catch { return false; } })();
      if (complete || text.length - done.length > 400) { text = done; finished = true; break; }
    }
   }
  } catch (e) {
    if (!finished) throw e; // a real network failure; an error while hanging up after a complete answer is not
  } finally {
    stop.abort();
  }
  return shaped();
}

// Lenient parse of the model's JSON array: tolerate code fences, and salvage complete rows if the answer was cut off.
function parseRows(parts) {
  const text = parts.filter(p => !p.thought).map(p => p.text || '').join('');
  if (process.env.DEBUG) console.log(`raw answer (${text.length} chars, ${parts.length} parts): ${JSON.stringify(text.slice(0, 900))} … ${JSON.stringify(text.slice(-400))}`);
  const start = text.indexOf('[');
  if (start < 0) throw fail(502, 'Model returned no JSON array');
  const body = text.slice(start);
  for (const candidate of [body.slice(0, body.lastIndexOf(']') + 1), body.slice(0, body.lastIndexOf('}') + 1) + ']']) {
    try { const rows = JSON.parse(candidate); if (Array.isArray(rows)) return rows; } catch { /* try the salvage form */ }
  }
  console.log(`unparseable model answer (${text.length} chars): ${JSON.stringify(text.slice(0, 700))} … ${JSON.stringify(text.slice(-300))}`);
  throw fail(502, 'Model returned invalid JSON');
}

// Scene-text OCR: one entry per line, boxes as [x, y, w, h] in 0-1 (same shape the original's /api/ocr returns).
async function ocr(image) {
  const parts = await hedged(OCR_MODELS, image,
    'Detect every piece of visible text in this image, including handwriting, signs, labels, small print, rotated, ' +
    'curved and stylised lettering, in any language or script. Return one entry per line of text (words on the same ' +
    'line that belong together), transcribed exactly as written, with a tight bounding box as ' +
    'box_2d = [ymin, xmin, ymax, xmax] normalised to 0-1000. Answer with only a JSON array of objects ' +
    '{"text": string, "box_2d": [int, int, int, int]} and nothing else; use [] if there is no text.',
    {
      temperature: 0,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: { text: { type: 'STRING' }, box_2d: { type: 'ARRAY', items: { type: 'INTEGER' } } },
          required: ['text', 'box_2d'],
        },
      },
    }, 90e3, HEDGE_MS);
  const rows = parseRows(parts);
  const clamp = v => Math.min(1, Math.max(0, Number(v) / 1000));
  const out = rows
    .map(r => ({ text: r?.text ?? r?.label, box_2d: r?.box_2d ?? r?.box })) // without a schema the model drifts between key names
    .filter(r => typeof r.text === 'string' && r.text.trim() && r.box_2d?.length === 4)
    .map(r => {
      const [ya, xa, yb, xb] = r.box_2d.map(clamp);
      const [x0, x1, y0, y1] = [Math.min(xa, xb), Math.max(xa, xb), Math.min(ya, yb), Math.max(ya, yb)];
      return { text: r.text.trim(), box: [x0, y0, x1 - x0, y1 - y0] };
    })
    .filter(r => r.box[2] > 0 && r.box[3] > 0);
  if (rows.length && !out.length) console.log(`OCR: ${rows.length} rows parsed, none usable. First: ${JSON.stringify(rows[0]).slice(0, 300)}`);
  return out;
}

// Retype does not edit financial, official or identity documents. A cheap text-model call decides from the whole
// photo (the page sends a thumbnail of it with each edit, since an edit's crop alone may not show what it is).
// ponytail: a direct API caller decides what "context" it sends; this guards the page, not a determined forger.
const DOC_REFUSAL = 'Retype does not edit receipts, bills, invoices, bank or tax papers, certificates, tickets or identity documents.';
async function refuseDocuments(image) {
  const parts = await hedged(OCR_MODELS, image,
    'Is this image a photo, scan or screenshot of a financial, official or identity document, or of part of one? ' +
    'That covers receipts, bills, invoices, bank statements, cheques, payslips, tax forms, tickets and boarding passes, ' +
    'certificates and diplomas, ID cards, passports, driving licences, visas, official letters and forms, contracts, ' +
    'prescriptions and medical records. Shop signs, menus, posters, product labels, packaging, handwritten notes, ' +
    'slides and ordinary photos are not. Answer with only JSON {"document": boolean, "kind": string}.',
    {
      temperature: 0,
      responseMimeType: 'application/json',
      responseSchema: { type: 'OBJECT', properties: { document: { type: 'BOOLEAN' }, kind: { type: 'STRING' } }, required: ['document', 'kind'] },
    }, 60e3, HEDGE_MS);
  const text = parts.map(p => p.text || '').join('');
  let r = null;
  try { r = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); } catch { console.log(`document check: unreadable answer ${text.slice(0, 200)}`); }
  console.log(`document check: ${JSON.stringify(r)}`);
  if (r?.document === true) throw fail(422, `This looks like ${/^[aeiou]/i.test(r.kind || '') ? 'an' : 'a'} ${String(r.kind || 'document').toLowerCase().slice(0, 60)}. ${DOC_REFUSAL}`);
}

// Words a line keeps (same word at the same place counting from the start or from the end) must not be redrawn or
// moved: left to itself the model re-letters the whole line and the unchanged words drift by a few pixels.
const widthHint = e => {
  if (!e.new) return '';
  const o = e.old.split(/\s+/), n = e.new.split(/\s+/), kept = new Set();
  for (let i = 0; i < Math.min(o.length, n.length) && o[i] === n[i]; i++) kept.add(o[i]);
  for (let i = 1; i <= Math.min(o.length, n.length) && o.at(-i) === n.at(-i); i++) kept.add(o.at(-i));
  return kept.size ? ` Only the other words change: ${[...kept].map(w => JSON.stringify(w)).join(', ')} must stay exactly where ${kept.size > 1 ? 'they are' : 'it is'} in the original, pixel for pixel.` : '';
};

// Unusual case inside a word (DiLL, iPhone, McKAY) gets spelled letter by letter: left alone the models
// "correct" it to ordinary case, and the checker used to wave that through as a style difference.
const spell = t => !t || !t.split(/\s+/).some(w => /[a-z]/.test(w) && /[A-Z]/.test(w.slice(1))) ? ''
  : ` (letter by letter: ${[...t].filter(c => c.trim()).map(c => /[A-Z]/.test(c) ? `capital ${c}` : /[a-z]/.test(c) ? `small ${c}` : c).join(', ')})`;
const CASE_ISSUE = /\b(case|capital|capitali[sz]ed|upper ?case|lower ?case)\b/i;

// Pixel size of a PNG (from its header); null for other formats. Lets the prompts give letter heights in pixels.
const pngSize = image => { const b = Buffer.from(String(image).split(',')[1]?.slice(0, 40) || '', 'base64'); return b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 ? [b.readUInt32BE(16), b.readUInt32BE(20)] : null; };
const heightHint = (e, size) => e.new && size ? ` The original line is about ${Math.round(e.box[3] * size[1])} px tall in this ${size[0]}x${size[1]} px image: draw the new letters at that same height.` : '';

function prompt(edits, problems, size) {
  const lines = edits.map((e, i) => {
    const [x, y, w, h] = e.box.map(v => Math.round(v * 1000));
    const where = `(region: x ${x}-${x + w}, y ${y}-${y + h}, on a 0-1000 scale)`;
    return e.new
      ? `${i + 1}. Replace the text ${JSON.stringify(e.old)} with ${JSON.stringify(e.new)}${spell(e.new)} ${where}.${widthHint(e)}${heightHint(e, size)}`
      : `${i + 1}. Remove the text ${JSON.stringify(e.old)} ${where} and fill the gap with the surrounding background.`;
  });
  return [
    'Edit this image by changing text, exactly as listed:',
    ...lines,
    'Spell each new text exactly as given, character for character, including upper and lower case of every letter, digits, accents and punctuation. Do not normalise unusual capitalisation.',
    'Match the original lettering exactly: same font or handwriting style, stroke texture, size, weight, colour, letter spacing, alignment, rotation, perspective, lighting and background texture.',
    'Keep the letters the same height and spacing as the text they replace. Never enlarge, shrink or stretch the new text to fill the space; a shorter text simply takes less room, placed the way the original was aligned.',
    'Change nothing else: keep every other pixel, all other text, and the image size and framing identical.',
    ...(problems?.length ? [`A previous attempt was rejected for these problems, so fix them: ${problems.map(p => `${JSON.stringify(p.text)}: ${p.issue}`).join('; ')}.`] : []),
  ].join('\n');
}

// Second pass: show the model the original next to its own draft and have it redraw the new text to match the
// original lettering. The first pass spells correctly but drifts in letter size, weight and spacing.
async function refine(original, draft, edits, problems = []) {
  const size = pngSize(original);
  const text = [
    'The first image is the original photo. The second image is the same photo after these text changes:',
    ...edits.map((e, i) => `${i + 1}. ${JSON.stringify(e.old)} became ${e.new ? JSON.stringify(e.new) + spell(e.new) : 'nothing (removed)'}.${widthHint(e)}${heightHint(e, size)}`),
    'Compare the changed text in the second image with the text it replaced in the first image, then output a corrected version of the second image.',
    'In it the new text is lettered exactly like the original text was: same typeface or handwriting, letter height, stroke weight, letter spacing, colour, relief and shadow depth, texture, sharpness, baseline, rotation and perspective. Measure the letter height, letter width and the gaps between letters against the first image and make them equal; the new text must not be stretched or spaced out to fill the space the old text had.',
    'Keep the new spelling exactly as listed, character for character, with every letter in the same upper or lower case as listed, even where that capitalisation looks unusual.',
    ...(problems.length ? [`A checker compared the two images and found these faults in the second one, so fix them: ${problems.map(p => `${JSON.stringify(p.text)}: ${p.issue}`).join('; ')}.`] : []),
    'Everything outside the changed text must be identical to the first image, with the same size and framing.',
  ].join('\n');
  const img = (await generate(IMAGE_MODELS, [original, draft], text, { responseModalities: ['IMAGE'] })).find(p => p.inlineData)?.inlineData;
  if (!img) throw fail(502, 'No image returned');
  return `data:${img.mimeType || 'image/png'};base64,${img.data}`;
}

// Judge the result against the original: is each new text spelled exactly, and does its lettering match what it replaced?
async function verify(original, edited, edits) {
  const parts = await hedged(OCR_MODELS, [original, edited],
    'The first image is the original and the second is an edited copy in which some text was changed. For each edit below, ' +
    'look at that region in both images and report:\n' +
    '- text_ok: the edited image shows the new text spelled exactly as given, character for character, with every letter in the right upper or lower case: a single letter in the wrong case fails text_ok (for a removal: the old text is gone and the gap is cleanly filled).\n' +
    '- style_ok: the new lettering matches the text it replaced in the original: same font or handwriting, weight, letter height, letter spacing, slant, colour, relief, sharpness/blur and print texture. Fail it only for a difference a careful viewer comparing both images would notice.\n' +
    '- issue: a short description of what is wrong, or an empty string.\n' +
    '- match: an integer 0-100 for how closely the new lettering resembles the lettering it replaced, judged as a forensic examiner would: 100 means indistinguishable from the original in typeface, letter height, weight, spacing, colour, texture and sharpness; 90 means differences only visible when zoomed in; 70 means noticeable on a careful look; below 50 means obviously edited. Wrong spelling or wrong letter case caps it at 30.\n' +
    'Answer with only a JSON array of objects {"index": int, "text_ok": bool, "style_ok": bool, "issue": string, "match": int}, one per edit.\n' +
    edits.map((e, i) => `Edit ${i}: ${JSON.stringify(e.old)} → ${e.new ? JSON.stringify(e.new) + spell(e.new) : '(removed)'} at box [x,y,w,h] ${JSON.stringify(e.box.map(v => Math.round(v * 1000)))} on a 0-1000 scale.`).join('\n'),
    {
      temperature: 0,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: { index: { type: 'INTEGER' }, text_ok: { type: 'BOOLEAN' }, style_ok: { type: 'BOOLEAN' }, issue: { type: 'STRING' }, match: { type: 'INTEGER' } },
          required: ['index', 'text_ok', 'style_ok', 'issue', 'match'],
        },
      },
    }, 90e3, HEDGE_MS);
  const rows = parseRows(parts);
  // Lenient about key names (they drift without a schema). A missing or unreadable verdict is not a failure.
  const flag = (r, ...keys) => { for (const k of keys) if (typeof r?.[k] === 'boolean') return r[k]; return true; };
  const row = i => rows.find(r => Number(r?.index ?? r?.edit ?? r?.id) === i) ?? (rows.length === edits.length ? rows[i] : null);
  // The model's own estimate of how original each edit looks; null when it gave no usable number.
  const scores = edits.map((e, i) => { const m = Number(row(i)?.match); return { text: e.new || `(remove ${e.old})`, match: Number.isFinite(m) ? Math.min(100, Math.max(0, Math.round(m))) : null }; });
  const problems = edits.map((e, i) => {
    const r = row(i);
    // A case fault is a spelling fault even when the checker filed it under style: it needs a redraw, not a touch-up.
    const textOk = flag(r, 'text_ok', 'textOk', 'text') && !(e.new && CASE_ISSUE.test(String(r?.issue || ''))), styleOk = flag(r, 'style_ok', 'styleOk', 'style');
    return textOk && styleOk ? null : { text: e.new || `(remove ${e.old})`, wrongText: !textOk, issue: String(r?.issue || (textOk ? 'style differs' : 'text is wrong')) };
  }).filter(Boolean);
  console.log(`verify: ${problems.length ? problems.map(p => `${JSON.stringify(p.text)} ${p.wrongText ? 'TEXT' : 'style'}: ${p.issue}`).join(' | ') : 'ok'}  match ${scores.map(s => s.match).join(',')}`);
  return { problems, scores };
}

// Edit, then judge the result against the original; retry (telling the model what it got wrong) and keep the best attempt.
async function edit(image, edits, onStage = () => {}, notes = []) {
  let best = null, problems = notes, scores = [];
  let prev = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let out = prev;
    // Wrong spelling (or nothing to build on) means a fresh drawing. A doubt about the look alone goes straight
    // back through the correcting pass with the checker's notes, on the image we already have.
    if (!prev || problems.some(p => p.wrongText)) {
      onStage('draw', attempt);
      let parts;
      try { parts = await generate(IMAGE_MODELS, image, prompt(edits, problems, pngSize(image)), { responseModalities: ['IMAGE'] }); }
      catch (e) { if (best) break; throw e; } // a later redraw that every model declines still leaves the earlier attempt
      const img = parts.find(p => p.inlineData)?.inlineData;
      if (!img) { if (attempt === MAX_ATTEMPTS && !best) throw fail(502, 'No image returned'); continue; }
      out = `data:${img.mimeType || 'image/png'};base64,${img.data}`;
    }
    // ponytail: the corrected image replaces the draft unchecked against it; verify both and keep the better if this ever regresses.
    onStage('correct', attempt);
    try { out = await refine(image, out, edits, problems); } catch (e) { console.log(`refine skipped: ${e.message}`); }
    prev = out;
    onStage('check', attempt);
    try { ({ problems, scores } = await verify(image, out, edits)); }
    catch { return best || { image: out, verified: null, problems: [], attempts: attempt }; } // can't verify → hand back unverified
    if (!best || problems.length < best.problems.length) best = { image: out, verified: !problems.length, problems, scores, attempts: attempt };
    if (!problems.length) break;
    if (attempt >= 2 && !problems.some(p => p.wrongText)) break; // style-only doubts get one retry, wrong text gets all
  }
  return best;
}

function readBody(req, limit = 40 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(fail(413, 'Image too large (40 MB limit)')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', reject);
  });
}

const validBox = b => Array.isArray(b) && b.length === 4 && b.every(v => Number.isFinite(v) && v >= 0 && v <= 1) && b[2] > 0 && b[3] > 0;

if (HOSTED && !KEY) await metadataToken().catch(e => console.error('no metadata token:', e.message));

http.createServer(async (req, res) => {
  const send = (status, body, type = 'application/json') => {
    if (res.headersSent) return;
    res.writeHead(status, { 'Content-Type': type });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  const origin = req.headers.origin;
  if (origin && ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type'); res.setHeader('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  try {
    if (HOSTED && req.method === 'POST') {
      if (origin && !ORIGINS.includes(origin)) throw fail(403, 'Origin not allowed');
      // ponytail: in-memory per-instance counter keyed on the forwarded address; move to a shared store if this scales out.
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim(), now = Date.now();
      const recent = (RATE.hits.get(ip) || []).filter(t => now - t < RATE.windowMs);
      if (recent.length >= RATE.max) throw fail(429, 'Too many requests from this address, try again in a few minutes');
      recent.push(now); RATE.hits.set(ip, recent);
      if (RATE.hits.size > 5000) RATE.hits.clear();
    }
    if (req.method === 'GET' && req.url === '/api/config') return send(200, { model: BACKEND ? IMAGE_MODELS[0] : null, backend: HOSTED ? 'hosted' : BACKEND });
    if (req.method === 'POST' && (req.url === '/api/ocr' || req.url === '/api/edit')) {
      if (!BACKEND) return send(400, { error: 'No Gemini backend: set GEMINI_API_KEY or a gcloud project' });
      let body;
      try { body = JSON.parse(await readBody(req)); } catch (e) { throw e.status ? e : fail(400, 'Body must be JSON'); }
      if (!body || typeof body !== 'object') throw fail(400, 'Body must be a JSON object');
      parseImage(body.image); // validate before spending a model call
      if (req.url === '/api/ocr') return send(200, (await Promise.all([ocr(body.image), refuseDocuments(body.image)]))[0]);
      if (body.context !== undefined) parseImage(body.context);
      const edits = (Array.isArray(body.edits) ? body.edits : [])
        .filter(e => e && validBox(e.box) && typeof e.new === 'string' && typeof e.old === 'string' && e.new !== e.old)
        .map(e => ({ old: e.old.slice(0, 500), new: e.new.slice(0, 500), box: e.box }));
      if (!edits.length) throw fail(400, 'No valid edits');
      await refuseDocuments(body.context || body.image); // before any reply, so a refusal is a plain 422
      // Optional notes from the page's own measurements (e.g. letters drawn too tall), fed in as known problems.
      const notes = (Array.isArray(body.notes) ? body.notes : []).slice(0, 20).map(n => ({ text: String(n?.text ?? '').slice(0, 200), wrongText: false, issue: String(n?.issue ?? '').slice(0, 300) })).filter(n => n.issue);
      if (!body.progress) return send(200, await edit(body.image, edits, undefined, notes));
      // Progress mode: one JSON object per line, a {stage} for each step as it starts, then {result} or {error}.
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
      const line = o => res.write(JSON.stringify(o) + '\n');
      try { line({ result: await edit(body.image, edits, (stage, attempt) => line({ stage, attempt }), notes) }); }
      catch (e) { line({ error: e.message }); }
      return res.end();
    }
    const a = req.method === 'GET' && asset(req.url);
    if (a) { const body = await readFile(a.file).catch(() => null); if (body) return send(200, body, a.type); }
    send(404, { error: 'not found' });
  } catch (e) {
    send(e.status || 500, { error: e.message });
  }
}).listen(PORT, HOSTED ? '0.0.0.0' : '127.0.0.1', () => console.log(`Retype on http://127.0.0.1:${PORT}  (${BACKEND ? `${IMAGE_MODELS[0]} via ${BACKEND}` : 'no Gemini backend: local fallback mode'})`));
