# Retype

Change the words inside a photo. Signs, labels, menus, handwriting: every line of text becomes editable, and everything else in the picture stays as it was.

## Run

```bash
node server.mjs
```

Then open http://127.0.0.1:8787. Needs Node 18 or newer, no packages to install.

## Backends

- **Vertex AI** (default): uses your `gcloud` Application Default Credentials and current project. Override with `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION`.
- **AI Studio**: set `GEMINI_API_KEY`.
- **None**: falls back to in-browser OCR and a simple local repaint (plain printed text on flat backgrounds only).

Models can be changed with `GEMINI_IMAGE_MODEL` and `GEMINI_OCR_MODEL` (comma-separated fallback lists).

## How it works

1. A Gemini text model reads every line of text and its position.
2. You retype the lines you want changed.
3. A Gemini image model rewrites those regions; a second model checks spelling and lettering against the original and retries if needed.
4. The new text is composited back onto your original pixels, with ink and paper colours locked to the original, so only the edited areas change.

## Test

```bash
node test.mjs
```

Runs API edge-case checks against a running server.

Retype refuses photos of receipts, bills, invoices, bank or tax papers, certificates, tickets and identity documents. Every downloaded result says in its PNG metadata that it was edited with Retype using AI.

## Hosted

- Page: https://retype-lilac.vercel.app (static, deployed with `vercel deploy --prod`).
- API: Cloud Run service `retype-api` in `asia-south1`, built from the `Dockerfile`. It scales to zero, answers only the origins listed in `ALLOW_ORIGIN`, and limits each address to `RATE_MAX` model calls per 10 minutes (default 40).
