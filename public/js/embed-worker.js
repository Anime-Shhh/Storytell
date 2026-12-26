// Runs the embedding model off the main thread, entirely in the browser.
// bge-small-en-v1.5 (quantised): 384-dim, ~34 MB, cached by the browser after first use.
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';

env.allowLocalModels = false;

const MODEL = 'Xenova/bge-small-en-v1.5';
const QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';
let extractorPromise = null;

function progress(p) {
  if (p.status === 'progress' && p.total) {
    self.postMessage({ type: 'model-progress', loaded: p.loaded, total: p.total, file: p.file });
  }
}

async function load() {
  if (!extractorPromise) {
    // The quantised model is the smallest download (~34 MB) and runs everywhere via
    // WebAssembly; on a typical laptop it indexes a novel in well under a minute.
    extractorPromise = (async () => {
      const ex = await pipeline('feature-extraction', MODEL, { device: 'wasm', dtype: 'q8', progress_callback: progress });
      self.postMessage({ type: 'device', device: 'wasm' });
      return ex;
    })();
    extractorPromise.catch(() => (extractorPromise = null));
  }
  return extractorPromise;
}

self.onmessage = async ({ data }) => {
  const { id, type } = data;
  try {
    if (type === 'load') {
      await load();
      self.postMessage({ id, type: 'loaded', model: MODEL });
      return;
    }
    if (type === 'embed') {
      const ex = await load();
      const texts = data.kind === 'query' ? data.texts.map((t) => QUERY_PREFIX + t) : data.texts;
      const batch = data.batchSize || 16;
      let dim = 0;
      let out = null;
      for (let i = 0; i < texts.length; i += batch) {
        const tensor = await ex(texts.slice(i, i + batch), { pooling: 'cls', normalize: true });
        dim = tensor.dims[tensor.dims.length - 1];
        if (!out) out = new Float32Array(texts.length * dim);
        out.set(tensor.data, i * dim);
        self.postMessage({ id, type: 'embed-progress', done: Math.min(i + batch, texts.length), total: texts.length });
      }
      self.postMessage({ id, type: 'embedded', vectors: out, dim, model: MODEL }, [out.buffer]);
    }
  } catch (err) {
    self.postMessage({ id, type: 'error', message: String(err?.message || err) });
  }
};
