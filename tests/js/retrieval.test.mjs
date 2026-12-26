import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cleanPageText, detectChapter, paginatePlainText, chunkPages } from '../../public/js/text.js';
import { BM25, tokenize, hybridSearch, cosineScores } from '../../public/js/search.js';

const alice = readFileSync(new URL('../../public/samples/alice.txt', import.meta.url), 'utf8');

test('cleanPageText joins hyphenated line breaks and squashes spaces', () => {
  assert.equal(cleanPageText('won-\nderland   is   \n\n\n\nhere'), 'wonderland is\n\nhere');
});

test('detectChapter finds common heading styles and ignores prose', () => {
  assert.equal(detectChapter('CHAPTER IV. The Rabbit Sends in a Little Bill\nThe text'), 'CHAPTER IV. The Rabbit Sends in a Little Bill');
  assert.equal(detectChapter('Chapter 12\nIt was dark.'), 'Chapter 12');
  assert.equal(detectChapter('Part Two\n'), 'Part Two');
  assert.equal(detectChapter('She said the chapter was long and boring.'), null);
});

test('plain text pagination starts pages at chapters and finds all 12 in Alice', () => {
  const pages = paginatePlainText(alice);
  assert.ok(pages.length > 60 && pages.length < 140, `pages=${pages.length}`);
  const chapters = pages.map(detectChapter).filter(Boolean);
  assert.equal(chapters.length, 12);
  assert.match(chapters[0], /^CHAPTER I\. Down the Rabbit-Hole/);
});

test('chunks cover every page in order, overlap, and stay bounded', () => {
  const pages = paginatePlainText(alice);
  const chunks = chunkPages(pages);
  assert.ok(chunks.length > 100);
  for (let i = 1; i < chunks.length; i++) {
    assert.ok(chunks[i].ps >= chunks[i - 1].ps, 'pages never go backwards');
    assert.ok(chunks[i].pe >= chunks[i].ps);
  }
  assert.equal(chunks[0].ps, 1);
  assert.equal(chunks.at(-1).pe, pages.length);
  const lens = chunks.map((c) => c.text.split(' ').length);
  assert.ok(Math.max(...lens) <= 260 + 170, `max chunk ${Math.max(...lens)} words`);
  // most consecutive chunks share their boundary sentence (overlap)
  let overlapping = 0;
  for (let i = 1; i < chunks.length; i++) {
    if (chunks[i].text.includes(chunks[i - 1].text.split(' ').slice(-6).join(' '))) overlapping++;
  }
  assert.ok(overlapping / (chunks.length - 1) > 0.6, `overlap ratio ${overlapping / (chunks.length - 1)}`);
});

test('a single huge run-on sentence is split rather than producing one giant chunk', () => {
  const chunks = chunkPages([Array(2000).fill('word').join(' ')]);
  assert.ok(chunks.length >= 7);
});

test('tokenize drops stopwords and possessives', () => {
  assert.deepEqual(tokenize("The Cheshire Cat's grin, and Alice!"), ['cheshire', 'cat', 'grin', 'alice']);
});

test('BM25 ranks the passage that mentions the rare name first', () => {
  const docs = ['the queen shouted off with his head', 'alice drank from the bottle', 'the cheshire cat grinned at alice'];
  const s = new BM25(docs).scores('cheshire cat');
  assert.equal([...s].indexOf(Math.max(...s)), 2);
});

test('hybrid search never returns passages past the reader\'s page (spoiler shield)', () => {
  const pages = paginatePlainText(alice);
  const chunks = chunkPages(pages);
  const bm25 = new BM25(chunks.map((c) => c.text));
  // The trial and the Knave of Hearts come at the very end of the book.
  const late = hybridSearch({ query: 'Who stole the tarts? the trial of the Knave', chunks, bm25, maxPage: pages.length, k: 6 });
  assert.ok(late.length > 0);
  assert.ok(late.some((i) => chunks[i].ps > pages.length * 0.8), 'finds the trial when the whole book is read');

  const limit = 20;
  const early = hybridSearch({ query: 'Who stole the tarts? the trial of the Knave', chunks, bm25, maxPage: limit, k: 6 });
  for (const i of early) assert.ok(chunks[i].pe <= limit, `chunk ${i} ends on page ${chunks[i].pe}`);
});

test('dense scores respect the allowed mask and fuse with BM25', () => {
  const dim = 2;
  const vectors = new Float32Array([1, 0, 0, 1, 0.7071, 0.7071]);
  const chunks = [{ text: 'apple', ps: 1, pe: 1 }, { text: 'banana', ps: 2, pe: 2 }, { text: 'cherry', ps: 9, pe: 9 }];
  const cs = cosineScores(new Float32Array([0, 1]), vectors, dim, [true, true, false]);
  assert.equal(cs[2], -Infinity);
  const top = hybridSearch({ query: 'banana', queryVec: new Float32Array([0, 1]), chunks, vectors, dim, bm25: new BM25(chunks.map((c) => c.text)), maxPage: 5, k: 3 });
  assert.equal(top[0], 1);
  assert.ok(!top.includes(2));
});
