// Hybrid retrieval: BM25 keyword search fused with dense vector similarity.
// Names and rare words (characters, places) are where keyword search shines;
// paraphrased questions are where embeddings shine. Reciprocal-rank fusion
// combines both without having to calibrate their scores against each other.

const STOP = new Set(
  ('a an and are as at be but by for from had has have he her hers him his i if in into is it its ' +
    'me my no not of on or our she so that the their them then there these they this to was we were ' +
    'what when where which who whom why will with would you your did does do about after before ' +
    'been being can could should than up out over very just also how all any some more most such ' +
    'only own same too s t don now')
    .split(' ')
);

export function tokenize(text) {
  return (text.toLowerCase().normalize('NFKD').match(/[a-z0-9]+(?:'[a-z]+)?/g) || [])
    .map((t) => t.replace(/'s$/, '').replace(/'/g, ''))
    .filter((t) => t.length > 1 && !STOP.has(t));
}

export class BM25 {
  constructor(docs, { k1 = 1.4, b = 0.75 } = {}) {
    this.k1 = k1;
    this.b = b;
    this.docTerms = docs.map((d) => {
      const tf = new Map();
      for (const t of tokenize(d)) tf.set(t, (tf.get(t) || 0) + 1);
      return tf;
    });
    this.lengths = this.docTerms.map((tf) => {
      let n = 0;
      for (const v of tf.values()) n += v;
      return n;
    });
    this.avgLen = this.lengths.reduce((a, b) => a + b, 0) / Math.max(1, docs.length);
    this.df = new Map();
    for (const tf of this.docTerms) for (const t of tf.keys()) this.df.set(t, (this.df.get(t) || 0) + 1);
    this.N = docs.length;
  }

  scores(query, allowed) {
    const terms = [...new Set(tokenize(query))];
    const out = new Float64Array(this.N);
    for (const t of terms) {
      const df = this.df.get(t);
      if (!df) continue;
      const idf = Math.log(1 + (this.N - df + 0.5) / (df + 0.5));
      for (let i = 0; i < this.N; i++) {
        if (allowed && !allowed[i]) continue;
        const f = this.docTerms[i].get(t);
        if (!f) continue;
        const norm = f + this.k1 * (1 - this.b + (this.b * this.lengths[i]) / this.avgLen);
        out[i] += (idf * f * (this.k1 + 1)) / norm;
      }
    }
    return out;
  }
}

/** Dot product of a query vector with every row of a flat Float32Array (rows pre-normalised). */
export function cosineScores(queryVec, matrix, dim, allowed) {
  const n = matrix.length / dim;
  const out = new Float64Array(n).fill(-Infinity);
  for (let i = 0; i < n; i++) {
    if (allowed && !allowed[i]) continue;
    let s = 0;
    const off = i * dim;
    for (let j = 0; j < dim; j++) s += queryVec[j] * matrix[off + j];
    out[i] = s;
  }
  return out;
}

function rankOf(scores, allowed, limit) {
  const idx = [];
  for (let i = 0; i < scores.length; i++) {
    if ((!allowed || allowed[i]) && scores[i] > 0 && Number.isFinite(scores[i])) idx.push(i);
  }
  idx.sort((a, b) => scores[b] - scores[a]);
  return idx.slice(0, limit);
}

/**
 * chunks: [{text, ps, pe}], vectors: Float32Array (n*dim, normalised), maxPage: spoiler limit.
 * Returns the top-k chunk indices, ordered by fused rank.
 */
export function hybridSearch({ query, queryVec, chunks, vectors, dim, bm25, maxPage, k = 6, rrfK = 60 }) {
  const allowed = chunks.map((c) => c.pe <= maxPage);
  const lists = [];
  if (bm25) lists.push(rankOf(bm25.scores(query, allowed), allowed, 50));
  if (queryVec && vectors) lists.push(rankOf(cosineScores(queryVec, vectors, dim, allowed), allowed, 50));

  const fused = new Map();
  for (const list of lists) {
    list.forEach((docIdx, rank) => fused.set(docIdx, (fused.get(docIdx) || 0) + 1 / (rrfK + rank + 1)));
  }
  return [...fused.entries()].sort((a, b) => b[1] - a[1]).slice(0, k).map(([i]) => i);
}
