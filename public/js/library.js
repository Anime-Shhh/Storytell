// Browser-side book pipeline: extract -> chunk -> embed -> store (IndexedDB).
import { cleanPageText, detectChapter, paginatePlainText, chunkPages } from './text.js';

const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.min.mjs';
const PDFJS_WORKER = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.worker.min.mjs';
export const INDEX_VERSION = 2; // bump when chunking or the model changes

// ---------- extraction ----------

async function extractPdf(buffer, onProgress) {
  const pdfjs = await import(PDFJS);
  pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
  const task = pdfjs.getDocument({ data: new Uint8Array(buffer) });
  const doc = await task.promise;
  let title = '';
  try {
    title = (await doc.getMetadata())?.info?.Title || '';
  } catch {}
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    let text = '';
    for (const item of content.items) {
      if (!('str' in item)) continue;
      text += item.str + (item.hasEOL ? '\n' : item.str.endsWith(' ') ? '' : ' ');
    }
    pages.push(cleanPageText(text));
    page.cleanup();
    onProgress?.(i, doc.numPages);
  }
  try {
    await (task.destroy ? task.destroy() : doc.destroy?.());
  } catch {}
  return { pages, title };
}

export async function extractBook(file, onProgress) {
  const buffer = await file.arrayBuffer();
  const isPdf = /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
  let pages;
  let metaTitle = '';
  if (isPdf) {
    ({ pages, title: metaTitle } = await extractPdf(buffer, onProgress));
  } else {
    pages = paginatePlainText(new TextDecoder().decode(buffer)).map(cleanPageText);
    onProgress?.(pages.length, pages.length);
  }
  const words = pages.reduce((n, p) => n + (p ? p.split(/\s+/).length : 0), 0);
  if (words < 50) {
    throw new Error(
      isPdf
        ? 'This PDF has almost no selectable text. It is probably scanned images; try a text-based PDF or a .txt file.'
        : 'This file looks empty.'
    );
  }
  const chapters = [];
  pages.forEach((p, i) => {
    const c = detectChapter(p);
    if (c && (!chapters.length || chapters[chapters.length - 1].title !== c)) chapters.push({ title: c, page: i + 1 });
  });
  const title = niceTitle(metaTitle, file.name);
  return { buffer, pages, chapters, title, words };
}

function niceTitle(meta, filename) {
  const m = (meta || '').trim();
  if (m && m.length > 2 && !/^(untitled|microsoft word|document)/i.test(m)) return m;
  return filename.replace(/\.(pdf|txt)$/i, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export async function hashBuffer(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

// ---------- embeddings (web worker) ----------

let worker = null;
let nextId = 0;
const pending = new Map();
const listeners = new Set();

function getWorker() {
  if (!worker) {
    worker = new Worker(new URL('./embed-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => {
      for (const fn of listeners) fn(data);
      const p = pending.get(data.id);
      if (!p) return;
      if (data.type === 'embed-progress') return p.onProgress?.(data.done, data.total);
      pending.delete(data.id);
      if (data.type === 'error') p.reject(new Error(data.message));
      else p.resolve(data);
    };
    worker.onerror = (e) => {
      for (const p of pending.values()) p.reject(new Error(e.message || 'Embedding worker failed to start'));
      pending.clear();
      worker = null;
    };
  }
  return worker;
}

function call(msg, onProgress) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress });
    getWorker().postMessage({ ...msg, id });
  });
}

export function onWorkerEvent(fn) {
  listeners.add(fn);
  getWorker();
  return () => listeners.delete(fn);
}

export const warmModel = () => call({ type: 'load' });

export async function embedPassages(texts, onProgress) {
  return call({ type: 'embed', kind: 'passage', texts }, onProgress);
}

export async function embedQuery(text) {
  const r = await call({ type: 'embed', kind: 'query', texts: [text] });
  return r.vectors;
}

// ---------- storage ----------

const DB = 'storytell';
function db() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore('books', { keyPath: 'id' });
      d.createObjectStore('meta', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const r = fn(t.objectStore(store));
    t.oncomplete = () => resolve(r?.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Storage aborted (browser storage may be full)'));
  });
}

export const getBook = (id) => tx('books', 'readonly', (s) => s.get(id));
export const deleteBook = (id) => Promise.all([tx('books', 'readwrite', (s) => s.delete(id)), tx('meta', 'readwrite', (s) => s.delete(id))]);
export const listShelf = () => tx('meta', 'readonly', (s) => s.getAll());

export async function saveBook(book) {
  const { id, title, totalPages, chapters, progress, words, savedAt, chunks } = book;
  await tx('books', 'readwrite', (s) => s.put(book));
  await tx('meta', 'readwrite', (s) =>
    s.put({ id, title, totalPages, chapters: chapters.length, progress, words, savedAt, chunks: chunks.length })
  );
}

export async function updateBook(id, patch) {
  const book = await getBook(id);
  if (!book) return;
  Object.assign(book, patch);
  await saveBook(book);
}

/** Full pipeline. Calls onStage(stage, done, total). */
export async function indexBook(file, onStage) {
  const extracted = await extractBook(file, (d, t) => onStage('read', d, t));
  const id = await hashBuffer(extracted.buffer);
  const existing = await getBook(id).catch(() => null);
  if (existing && existing.version === INDEX_VERSION) return existing;

  const chunks = chunkPages(extracted.pages);
  onStage('embed', 0, chunks.length);
  const { vectors, dim, model } = await embedPassages(
    chunks.map((c) => c.text),
    (d, t) => onStage('embed', d, t)
  );
  const book = {
    id,
    version: INDEX_VERSION,
    title: extracted.title,
    totalPages: extracted.pages.length,
    words: extracted.words,
    chapters: extracted.chapters,
    chunks,
    vectors,
    dim,
    model,
    progress: existing?.progress || null,
    messages: existing?.messages || [],
    savedAt: Date.now(),
  };
  try {
    await saveBook(book);
  } catch (e) {
    console.warn('Could not save book for later', e);
  }
  return book;
}
