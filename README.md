# Storytell

**Talk about the book, not the ending.** Storytell is a spoiler-safe reading companion. Open a book, tell it how far you've read, and ask about characters, events or themes. Answers are drawn only from the pages you've already read, and each claim cites the page it came from.

Live: https://storytell-o4k8.onrender.com (free tier: the first visit after a quiet spell can take up to a minute to wake up)

## How it works

```
 browser                                                       server (Flask)
 ───────────────────────────────────────────────────────────   ─────────────────────────
 PDF / .txt ─▶ pdf.js text extraction ─▶ chapter detection
           ─▶ sentence-aware overlapping chunks (page-tagged)
           ─▶ bge-small embeddings (transformers.js, WASM, in a Web Worker)
           ─▶ IndexedDB (your shelf: index + chat history)

 question ─▶ spoiler shield: drop every chunk past your page
          ─▶ hybrid retrieval: BM25 ⊕ cosine, reciprocal-rank fusion
          ─▶ top passages + question ─────────────────────────▶ /api/chat
                                                                 validate + rate-limit
                                                                 spoiler-safe system prompt
                                                                 Groq ──(429/retired)──▶ Gemini
          ◀──────────────────────── streamed answer (SSE) ◀──────
          ─▶ markdown + clickable [n] citations ─▶ source passage viewer
```

**Design choices**

- **The book never leaves the device.** Parsing, chunking, embedding and search all run in the browser. The server sees only the question and the handful of passages retrieved for it.
- **Spoilers are filtered before search, not after.** A passage is eligible only if it *ends* on or before your current page. The model is also told not to use outside knowledge of the book, since that is where spoilers leak in.
- **Hybrid retrieval.** BM25 handles names and rare words (characters, places); embeddings handle paraphrased questions. Their ranked lists are combined with reciprocal-rank fusion, so the two kinds of score never need calibrating against each other. Short follow-up questions are expanded with the previous question before retrieval.
- **No database, nothing to pause.** Indexes and chats live in the browser's IndexedDB, keyed by a SHA-256 of the file, so reopening a book is instant.
- **Free-tier resilient.** The server tries LLM providers in order, falling back when a free quota runs out or a model is retired. Visitors can paste their own free key in Settings, kept in their browser only. Per-IP rate limits protect the shared quota.

## Run locally

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt
cp .env.example .env          # add GROQ_API_KEY and/or GEMINI_API_KEY (both free)
python app.py                 # http://localhost:5000
```

No key yet? `STORYTELL_MOCK=1 python app.py` runs the whole UI with an echoing mock model.

Tests:

```bash
pytest -q                     # API: validation, streaming, provider fallback, rate limits
node --test tests/js/*.test.mjs         # chunking, chapter detection, BM25, hybrid search, spoiler filter
```

## Deploy (all free)

| Host | Setup | Notes |
| --- | --- | --- |
| **Render** (current) | New Web Service from this repo, or use `render.yaml`. Build `pip install -r requirements.txt`, start `gunicorn app:app`. Set `GROQ_API_KEY` / `GEMINI_API_KEY`. | Free instances sleep after 15 min idle (about a minute to wake). |
| **Vercel** | Import the repo, framework preset "Other". Add the same env vars. | `public/` is served from the CDN and `/api/*` runs `api/index.py` as a Python function. It doesn't sleep. |

Free keys: [Groq](https://console.groq.com/keys) · [Google AI Studio](https://aistudio.google.com/apikey)

Optional env: `PROVIDER_ORDER` (default `groq,gemini`), `GROQ_MODELS`, `GEMINI_MODELS` (comma-separated, tried in order), `RATE_PER_MINUTE`, `RATE_PER_DAY`.

## Project layout

```
app.py                 Flask app: pages, /api/health, /api/chat (SSE)
storytell/providers.py OpenAI-compatible streaming client with provider/model fallback
storytell/prompting.py request validation and the spoiler-safe prompt
storytell/ratelimit.py sliding-window per-IP limiter
public/                static site (landing with a Three.js hero, reader app)
  js/library.js        extract → chunk → embed → IndexedDB
  js/text.js           cleanup, chapter detection, chunking (pure, tested in Node)
  js/search.js         BM25, cosine, reciprocal-rank fusion (pure, tested in Node)
  js/embed-worker.js   transformers.js embedding worker
  samples/alice.txt    public-domain sample (Project Gutenberg)
api/index.py           Vercel entry point
```

## History

v1 (Feb 2025) used server-side PDF parsing, OpenAI embeddings and chat, and a Supabase pgvector store. It stopped working when the OpenAI credits ran out, and Supabase's free tier pauses inactive projects. v2 moved everything heavy into the browser and onto free LLM tiers, so the app costs nothing to run.
