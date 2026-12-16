// API edge cases against a running server: `node server.mjs` in one terminal, `node test.mjs` in another.
// Every rejected request must fail fast with a clean 4xx, before any model call is spent.
import assert from 'node:assert/strict';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const post = (path, body, raw) => fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw ?? JSON.stringify(body) });
const edit = { old: 'A', new: 'B', box: [0.1, 0.1, 0.5, 0.2] };

const cases = [
  ['page is served', () => fetch(BASE + '/'), 200],
  ['config is served', () => fetch(BASE + '/api/config'), 200],
  ['unknown path', () => fetch(BASE + '/nope'), 404],
  ['path traversal', () => fetch(BASE + '/../server.mjs'), 404],
  ['GET on a POST route', () => fetch(BASE + '/api/edit'), 404],
  ['body is not JSON', () => post('/api/ocr', null, '{oops'), 400],
  ['body is a JSON string', () => post('/api/ocr', 'hi'), 400],
  ['body is null', () => post('/api/ocr', null), 400],
  ['no image', () => post('/api/ocr', {}), 400],
  ['image is not a data URL', () => post('/api/ocr', { image: 'https://example.com/a.png' }), 400],
  ['image is not an image type', () => post('/api/ocr', { image: 'data:text/html;base64,PGI+' }), 400],
  ['image base64 has junk', () => post('/api/ocr', { image: 'data:image/png;base64,<script>' }), 400],
  ['edit without edits', () => post('/api/edit', { image: PNG }), 400],
  ['edits is not a list', () => post('/api/edit', { image: PNG, edits: 'x' }), 400],
  ['edit with unchanged text', () => post('/api/edit', { image: PNG, edits: [{ ...edit, new: 'A' }] }), 400],
  ['box out of range', () => post('/api/edit', { image: PNG, edits: [{ ...edit, box: [0.1, 0.1, 5, 0.2] }] }), 400],
  ['box with zero size', () => post('/api/edit', { image: PNG, edits: [{ ...edit, box: [0.1, 0.1, 0, 0.2] }] }), 400],
  ['box with NaN / wrong length', () => post('/api/edit', { image: PNG, edits: [{ ...edit, box: [null, 'a', 1] }] }), 400],
  ['new text is not a string', () => post('/api/edit', { image: PNG, edits: [{ ...edit, new: 42 }] }), 400],
  ['payload over 40 MB', () => post('/api/ocr', null, '{"image":"' + 'A'.repeat(41 * 1024 * 1024) + '"}'), 413],
];

let failed = 0;
for (const [name, run, want] of cases) {
  let got;
  try { got = (await run()).status; } catch (e) { got = `threw ${e.cause?.code || e.message}`; }
  // an oversized upload may be cut off mid-send; a dropped connection is an acceptable rejection there
  const ok = got === want || (want === 413 && String(got).startsWith('threw'));
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${got}${ok ? '' : ` (wanted ${want})`}`);
}
assert.equal((await fetch(BASE + '/api/config')).status, 200, 'server must still be alive after the bad requests');
console.log(failed ? `${failed} failed` : `all ${cases.length} passed, server still up`);
process.exit(failed ? 1 : 0);
