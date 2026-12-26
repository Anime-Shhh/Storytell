import { indexBook, getBook, listShelf, deleteBook, updateBook, embedQuery, onWorkerEvent, warmModel } from './library.js';
import { BM25, hybridSearch } from './search.js';
import { renderMarkdown } from './markdown.js';

const $ = (id) => document.getElementById(id);
const views = { home: $('view-home'), indexing: $('view-indexing'), reader: $('view-reader') };

const state = {
  book: null, // {id, title, chunks, vectors, dim, chapters, totalPages, progress, messages}
  bm25: null,
  busy: false,
  health: null,
};

// ---------- helpers ----------

function show(view) {
  for (const [name, el] of Object.entries(views)) el.hidden = name !== view;
  $('btn-shelf').hidden = view === 'home';
  if (view !== 'reader') $('topbar-title').textContent = '';
}

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3200);
}

function coverStyle(title) {
  let h = 0;
  for (const ch of title) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const hues = [18, 28, 165, 200, 340, 260, 45, 120];
  const hue = hues[h % hues.length];
  return `background: linear-gradient(160deg, hsl(${hue} 38% 34%), hsl(${hue} 42% 20%))`;
}

function initials(title) {
  const w = title.replace(/^(the|a|an)\s+/i, '').trim();
  return (w[0] || '?').toUpperCase();
}

const fmt = (n) => n.toLocaleString();

function getKey() {
  try {
    return JSON.parse(localStorage.getItem('storytell:key') || 'null');
  } catch {
    return null;
  }
}

// ---------- health / banner ----------

async function checkHealth() {
  try {
    const r = await fetch('/api/health');
    state.health = await r.json();
  } catch {
    state.health = { ok: false, llm: false };
  }
  updateBanner();
}

function updateBanner(message) {
  const b = $('banner');
  if (message) {
    b.innerHTML = message;
  } else if (state.health && !state.health.llm && !getKey()) {
    b.innerHTML = 'This server has no AI key configured yet. You can still index books; to chat, <button data-open-settings>add your own free key</button>.';
  } else {
    b.hidden = true;
    return;
  }
  b.hidden = false;
}
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-open-settings]')) openSettings();
});

// ---------- home / shelf ----------

async function renderShelf() {
  let items = [];
  try {
    items = (await listShelf()).sort((a, b) => b.savedAt - a.savedAt);
  } catch {}
  $('shelf').hidden = !items.length;
  const list = $('shelf-list');
  list.innerHTML = '';
  for (const it of items) {
    const li = document.createElement('li');
    li.className = 'shelf-li';
    const where = it.progress ? `p. ${it.progress} of ${it.totalPages}` : `${it.totalPages} pages`;
    li.innerHTML = `
      <button class="shelf-item" type="button">
        <span class="cover" style="${coverStyle(it.title)}"></span>
        <span><b></b><small>${where} · ${fmt(it.words)} words</small></span>
      </button>
      <button class="btn btn-ghost btn-sm shelf-del" type="button" aria-label="Remove from shelf"><svg class="icon"><use href="#i-trash"/></svg></button>`;
    li.querySelector('b').textContent = it.title;
    li.querySelector('.cover').textContent = initials(it.title);
    li.querySelector('.shelf-item').onclick = () => openSaved(it.id);
    li.querySelector('.shelf-del').onclick = async () => {
      if (!confirm(`Remove “${it.title}” from this browser?`)) return;
      await deleteBook(it.id);
      renderShelf();
    };
    list.append(li);
  }
}

async function openSaved(id) {
  const book = await getBook(id);
  if (!book) return toast('That book is no longer saved.');
  openReader(book);
}

function goHome() {
  state.book = null;
  history.replaceState(null, '', '/app');
  show('home');
  renderShelf();
}

// ---------- indexing ----------

function setStage(id, status, detail) {
  const li = $(id);
  li.classList.toggle('active', status === 'active');
  li.classList.toggle('done', status === 'done');
  if (detail != null) $(`${id}-d`).textContent = detail;
}

async function handleFile(file) {
  if (!file || state.busy) return;
  if (!/\.(pdf|txt)$/i.test(file.name) && !/^(application\/pdf|text\/plain)$/.test(file.type)) {
    return toast('Please choose a PDF or .txt file.');
  }
  if (file.size > 150 * 1024 * 1024) return toast('That file is over 150 MB, which is too big to index in the browser.');
  state.busy = true;
  show('indexing');
  $('index-title').textContent = file.name.replace(/\.(pdf|txt)$/i, '');
  for (const s of ['st-read', 'st-model', 'st-embed']) setStage(s, '', null);
  $('st-read-d').textContent = 'starting';
  $('st-embed-d').textContent = 'waiting';
  $('index-bar').style.width = '0%';

  let modelReady = false;
  const stopListening = onWorkerEvent((m) => {
    if (m.type === 'model-progress' && !modelReady && /onnx/.test(m.file || '')) {
      setStage('st-model', 'active', `downloading ${Math.round((m.loaded / m.total) * 100)}% · cached for next time`);
    }
    if (m.type === 'device') {
      modelReady = true;
      setStage('st-model', 'done', 'ready · running in your browser');
    }
  });
  // Start downloading the model while the PDF is being read.
  warmModel().catch(() => {});

  const t0 = performance.now();
  try {
    const book = await indexBook(file, (stage, done, total) => {
      if (stage === 'read') {
        setStage('st-read', 'active', `page ${fmt(done)} of ${fmt(total)}`);
        $('index-bar').style.width = `${(done / total) * 30}%`;
      } else {
        setStage('st-read', 'done', null);
        if (!$('st-read-d').textContent.startsWith('done')) $('st-read-d').textContent = `done · ${$('st-read-d').textContent.replace(/^page \d[\d,]* of /, '')} pages`;
        if (!modelReady) setStage('st-model', 'active', null);
        if (done > 0) {
          if (!modelReady) setStage('st-model', 'done', 'ready');
          setStage('st-embed', 'active', `${fmt(done)} of ${fmt(total)} passages`);
        }
        $('index-bar').style.width = `${30 + (total ? (done / total) * 70 : 0)}%`;
      }
    });
    setStage('st-embed', 'done', `${fmt(book.chunks.length)} passages in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
    $('index-bar').style.width = '100%';
    await new Promise((r) => setTimeout(r, 350));
    openReader(book);
  } catch (err) {
    console.error(err);
    show('home');
    toast(err.message || 'Something went wrong while reading that file.');
  } finally {
    stopListening();
    state.busy = false;
    $('file').value = '';
  }
}

async function loadSample() {
  try {
    const r = await fetch('/samples/alice.txt');
    if (!r.ok) throw new Error();
    const blob = await r.blob();
    await handleFile(new File([blob], "Alice's Adventures in Wonderland.txt", { type: 'text/plain' }));
  } catch {
    toast('Could not load the sample book.');
  }
}

// ---------- reader ----------

function openReader(book) {
  state.book = book;
  state.bm25 = new BM25(book.chunks.map((c) => c.text));
  history.replaceState(null, '', `/app#${book.id}`);
  show('reader');
  $('topbar-title').textContent = book.title;
  $('book-title').textContent = book.title;
  $('book-meta').textContent = `${fmt(book.totalPages)} pages · ${fmt(book.words || 0)} words · ${book.chapters.length || 'no'} chapters detected`;
  const cover = $('cover');
  cover.setAttribute('style', coverStyle(book.title));
  cover.textContent = initials(book.title);

  const range = $('progress');
  range.max = book.totalPages;
  $('progress-num').max = book.totalPages;
  $('scale-max').textContent = `p. ${book.totalPages}`;

  const chWrap = $('chapters-wrap');
  chWrap.hidden = !book.chapters.length;
  const ol = $('chapters');
  ol.innerHTML = '';
  book.chapters.forEach((c, i) => {
    const li = document.createElement('li');
    const end = (book.chapters[i + 1]?.page || book.totalPages + 1) - 1;
    li.dataset.start = c.page;
    li.dataset.end = end;
    li.innerHTML = '<button type="button"><span></span><small></small></button>';
    li.querySelector('span').textContent = prettyChapter(c.title);
    li.querySelector('small').textContent = `p. ${c.page}`;
    li.querySelector('button').title = 'Mark this chapter as finished';
    li.querySelector('button').onclick = () => setProgress(end);
    ol.append(li);
  });

  setProgress(book.progress || null, { save: false });
  renderMessages();
  $('input').focus({ preventScroll: true });
}

function prettyChapter(t) {
  return t.replace(/\s+/g, ' ').replace(/^(chapter|part|book)\b/i, (m) => m[0].toUpperCase() + m.slice(1).toLowerCase());
}

function chapterAt(page) {
  const chs = state.book?.chapters || [];
  let cur = null;
  for (const c of chs) if (c.page <= page) cur = c;
  return cur;
}

function setProgress(page, { save = true } = {}) {
  const book = state.book;
  if (!book) return;
  const p = page == null ? null : Math.max(1, Math.min(book.totalPages, Math.round(page)));
  book.progress = p;
  $('progress').value = p || 1;
  $('progress-num').value = p || '';
  const ch = p ? chapterAt(p) : null;
  const finished = p === book.totalPages;
  $('shield-where').textContent = !p
    ? 'Set where you are'
    : finished
      ? 'Finished: the whole book is open'
      : ch
        ? `${prettyChapter(ch.title).replace(/\.\s.*$/, '')} · page ${p}`
        : `Up to page ${p} of ${book.totalPages}`;
  $('side-toggle-label').textContent = p ? (finished ? 'Whole book' : `Up to p. ${p}`) : 'Set your place';
  $('composer-note').textContent = p
    ? finished
      ? 'Answers can use the whole book.'
      : `Answers use only pages 1–${p}. Nothing after that is searched.`
    : 'Set how far you’ve read first, so nothing gets spoiled.';
  for (const li of $('chapters').children) {
    const start = +li.dataset.start;
    const end = +li.dataset.end;
    li.className = p && end <= p ? 'read' : p && start <= p ? 'current' : 'locked';
  }
  updateComposer();
  if (save) {
    updateBook(book.id, { progress: p }).catch(() => {});
    if (!book.messages.length) renderMessages();
  }
}

function updateComposer() {
  const ready = !!state.book?.progress;
  $('send').disabled = state.busy || !ready || !$('input').value.trim();
  $('input').disabled = !ready;
  $('input').placeholder = ready ? 'Ask about what you’ve read…' : 'Set your place in the book first';
  renderSuggestions();
}

function renderSuggestions() {
  const box = $('suggestions');
  box.innerHTML = '';
  if (!state.book?.progress || state.book.messages.length || state.busy) return;
  const qs = ['Recap what has happened so far', 'Who are the main characters?', 'What is the central conflict right now?', 'What themes are emerging?'];
  for (const q of qs) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = q;
    b.onclick = () => ask(q);
    box.append(b);
  }
}

function renderMessages() {
  const box = $('messages');
  box.innerHTML = '';
  const book = state.book;
  if (!book.messages.length) {
    const w = document.createElement('div');
    w.className = 'welcome';
    w.innerHTML = `<h2></h2><p>Ask about characters, events, places or anything you want to revisit. Answers come only from the pages you've read, with citations.</p>`;
    w.querySelector('h2').textContent = book.progress ? `Ready when you are.` : `Where are you in the book?`;
    if (!book.progress) w.append(whereCard());
    box.append(w);
  }
  for (const m of book.messages) box.append(messageEl(m));
  box.scrollTop = box.scrollHeight;
  updateComposer();
}

function whereCard() {
  const book = state.book;
  const card = document.createElement('div');
  card.className = 'where-card';
  card.innerHTML = `<h3>Set your spoiler shield</h3><p class="muted">Storytell will only search pages up to this point. You can move it as you read.</p><div class="where-grid"></div>`;
  const grid = card.querySelector('.where-grid');
  const add = (label, page) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn';
    b.textContent = label;
    b.onclick = () => setProgress(page);
    grid.append(b);
  };
  if (book.chapters.length >= 2) {
    book.chapters.forEach((c, i) => {
      const end = (book.chapters[i + 1]?.page || book.totalPages + 1) - 1;
      add(`Finished ${prettyChapter(c.title).replace(/\.\s.*$/, '').replace(/^chapter\s+/i, 'Ch. ')}`, end);
    });
  } else {
    for (const f of [0.25, 0.5, 0.75]) add(`${f * 100}% (p. ${Math.round(book.totalPages * f)})`, book.totalPages * f);
  }
  add('I’ve finished it', book.totalPages);
  return card;
}

function messageEl(m) {
  const wrap = document.createElement('div');
  wrap.className = `msg msg-${m.role === 'user' ? 'user' : 'ai'}`;
  const body = document.createElement('div');
  body.className = 'msg-body';
  wrap.append(body);
  if (m.role === 'user') {
    body.textContent = m.content;
  } else if (m.error) {
    body.classList.add('error');
    body.textContent = m.content;
  } else {
    body.innerHTML = renderMarkdown(m.content, m.sources?.length || 0);
    if (m.sources?.length) {
      const src = document.createElement('div');
      src.className = 'msg-sources';
      m.sources.forEach((s, i) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'src';
        b.dataset.cite = i + 1;
        b.textContent = `[${i + 1}] p. ${s.ps}${s.pe !== s.ps ? `–${s.pe}` : ''}`;
        src.append(b);
      });
      wrap.append(src);
    }
    if (m.upTo) {
      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      meta.textContent = `Searched pages 1–${m.upTo}`;
      wrap.append(meta);
    }
  }
  wrap.addEventListener('click', (e) => {
    const c = e.target.closest('[data-cite]');
    if (c && m.sources) showPassage(m.sources[+c.dataset.cite - 1], +c.dataset.cite, m.query);
  });
  return wrap;
}

function showPassage(src, n, query) {
  if (!src) return;
  $('passage-title').textContent = `[${n}] Page ${src.ps}${src.pe !== src.ps ? `–${src.pe}` : ''}`;
  const q = $('passage-text');
  q.textContent = src.text;
  // Highlight the question's longer words inside the passage.
  if (query) {
    const words = [...new Set(query.toLowerCase().match(/[a-z]{5,}/g) || [])].slice(0, 8);
    if (words.length) {
      const re = new RegExp(`\\b(${words.map((w) => w.replace(/[^a-z]/g, '')).join('|')})\\w*`, 'gi');
      const safe = src.text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
      q.innerHTML = safe.replace(re, '<mark>$&</mark>');
    }
  }
  $('passage').hidden = false;
}

// ---------- asking ----------

async function ask(question) {
  const book = state.book;
  question = question.trim();
  if (!book || !question || state.busy || !book.progress) return;
  state.busy = true;
  $('input').value = '';
  autosize();
  $('side').classList.remove('open');

  const prior = book.messages.filter((m) => !m.error);
  if (!book.messages.length) $('messages').innerHTML = '';
  const userMsg = { role: 'user', content: question };
  book.messages.push(userMsg);
  $('messages').append(messageEl(userMsg));
  updateComposer();

  const aiEl = document.createElement('div');
  aiEl.className = 'msg msg-ai';
  aiEl.innerHTML = '<div class="msg-body"><span class="thinking"><i></i><i></i><i></i></span></div>';
  $('messages').append(aiEl);
  const scroll = () => ($('messages').scrollTop = $('messages').scrollHeight);
  scroll();

  const ai = { role: 'assistant', content: '', sources: [], upTo: book.progress, query: question };
  try {
    // Follow-ups like "why did she do that?" need the previous question for retrieval.
    const lastUser = [...prior].reverse().find((m) => m.role === 'user');
    const retrievalQuery = lastUser && question.split(/\s+/).length < 12 ? `${lastUser.content} ${question}` : question;
    const queryVec = await embedQuery(retrievalQuery);
    const idx = hybridSearch({
      query: retrievalQuery,
      queryVec,
      chunks: book.chunks,
      vectors: book.vectors,
      dim: book.dim,
      bm25: state.bm25,
      maxPage: book.progress,
      k: 6,
    });
    // Present excerpts in reading order, which helps the model reason about sequence.
    ai.sources = idx.map((i) => book.chunks[i]).sort((a, b) => a.ps - b.ps);

    const headers = { 'Content-Type': 'application/json' };
    const key = getKey();
    if (key?.value) {
      headers['X-Provider'] = key.provider;
      headers['X-Provider-Key'] = key.value;
    }
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        question,
        title: book.title,
        progress: { page: book.progress, total: book.totalPages, chapter: chapterAt(book.progress)?.title || '' },
        passages: ai.sources.map((s) => ({ page: s.ps, text: s.text })),
        history: prior.slice(-6).map((m) => ({ role: m.role, content: m.content.slice(0, 1500) })),
      }),
    });
    if (!res.ok) {
      let msg = `The server answered ${res.status}.`;
      try {
        const j = await res.json();
        msg = j.error || msg;
        if (j.code === 'quota' || j.code === 'rate_limited' || j.code === 'config') updateBanner(`${msg} <button data-open-settings>Open settings</button>`);
      } catch {}
      throw new Error(msg);
    }

    const body = aiEl.querySelector('.msg-body');
    body.classList.add('streaming');
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let frame = 0;
    const paint = () => {
      frame = 0;
      body.innerHTML = renderMarkdown(ai.content, ai.sources.length);
      scroll();
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let cut;
      while ((cut = buf.indexOf('\n\n')) >= 0) {
        const line = buf.slice(0, cut).trim();
        buf = buf.slice(cut + 2);
        if (!line.startsWith('data:')) continue;
        const ev = JSON.parse(line.slice(5));
        if (ev.error) throw new Error(ev.error);
        if (ev.text) {
          ai.content += ev.text;
          if (!frame) frame = requestAnimationFrame(paint);
        }
      }
    }
    if (!ai.content.trim()) throw new Error('The model returned an empty answer. Try rephrasing.');
    book.messages.push(ai);
  } catch (err) {
    console.error(err);
    book.messages.push({ role: 'assistant', content: err.message || 'Something went wrong.', error: true });
  } finally {
    aiEl.replaceWith(messageEl(book.messages[book.messages.length - 1]));
    state.busy = false;
    updateComposer();
    scroll();
    updateBook(book.id, { messages: book.messages.slice(-60) }).catch(() => {});
    $('input').focus({ preventScroll: true });
  }
}

// ---------- settings ----------

function openSettings() {
  const k = getKey();
  $('key-provider').value = k?.provider || 'groq';
  $('key-value').value = k?.value || '';
  if (navigator.storage?.estimate) {
    navigator.storage.estimate().then(({ usage }) => {
      $('storage-info').textContent = `Books you open are indexed and saved in this browser (${(usage / 1048576).toFixed(1)} MB used) so you can come back to them.`;
    });
  }
  $('settings').showModal();
}

$('settings-form').addEventListener('submit', (e) => {
  if (e.submitter?.value !== 'save') return;
  const value = $('key-value').value.trim();
  if (value) {
    localStorage.setItem('storytell:key', JSON.stringify({ provider: $('key-provider').value, value }));
    toast('Key saved in this browser.');
  } else {
    localStorage.removeItem('storytell:key');
  }
  updateBanner();
});
$('key-clear').onclick = () => {
  localStorage.removeItem('storytell:key');
  $('key-value').value = '';
  toast('Key removed.');
  updateBanner();
};
$('wipe').onclick = async () => {
  if (!confirm('Delete every saved book and conversation from this browser?')) return;
  for (const it of await listShelf()) await deleteBook(it.id);
  $('settings').close();
  goHome();
  toast('All saved books deleted.');
};

// ---------- wiring ----------

function autosize() {
  const t = $('input');
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 180) + 'px';
}

$('file').addEventListener('change', (e) => handleFile(e.target.files[0]));
$('btn-sample').onclick = loadSample;
$('btn-shelf').onclick = () => !state.busy && goHome();
$('btn-settings').onclick = openSettings;
$('passage-close').onclick = () => ($('passage').hidden = true);
$('side-toggle').onclick = () => $('side').classList.toggle('open');
$('progress').addEventListener('input', (e) => setProgress(+e.target.value, { save: false }));
$('progress').addEventListener('change', (e) => setProgress(+e.target.value));
$('progress-num').addEventListener('change', (e) => e.target.value && setProgress(+e.target.value));
$('btn-clear').onclick = () => {
  if (!state.book?.messages.length) return;
  state.book.messages = [];
  updateBook(state.book.id, { messages: [] }).catch(() => {});
  renderMessages();
};
$('input').addEventListener('input', () => {
  autosize();
  updateComposer();
});
$('input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    ask($('input').value);
  }
});
$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  ask($('input').value);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') $('passage').hidden = true;
});

const drop = $('drop');
['dragenter', 'dragover'].forEach((ev) =>
  document.addEventListener(ev, (e) => {
    if (views.home.hidden) return;
    e.preventDefault();
    drop.classList.add('over');
  })
);
['dragleave', 'drop'].forEach((ev) =>
  document.addEventListener(ev, (e) => {
    e.preventDefault();
    if (ev === 'dragleave' && e.relatedTarget) return;
    drop.classList.remove('over');
    if (ev === 'drop' && !views.home.hidden) handleFile(e.dataTransfer?.files?.[0]);
  })
);

// ---------- boot ----------

(async function boot() {
  checkHealth();
  const wantSample = new URLSearchParams(location.search).get('sample') === 'alice';
  const id = location.hash.slice(1);
  if (id && !wantSample) {
    const book = await getBook(id).catch(() => null);
    if (book) return openReader(book);
  }
  goHome();
  if (wantSample) loadSample();
})();
