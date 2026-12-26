// Pure text utilities: page cleanup, chapter detection and chunking.
// No DOM access, so they run (and are tested) in Node as well as the browser.

const CHAPTER_RE =
  /^\s*(?:chapter|chap\.|book|part)\s+(?:[0-9]{1,3}|[ivxlcdm]{1,7}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty[\w-]*|thirty[\w-]*|forty[\w-]*|fifty[\w-]*)\b[^\n]{0,80}$/i;

/** Collapse whitespace, re-join words hyphenated across line breaks. */
export function cleanPageText(text) {
  return text
    .replace(/\u00ad/g, '')
    .replace(/(\w)-\n(\w)/g, '$1$2')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Find a chapter heading in the first lines of a page. */
export function detectChapter(pageText) {
  const lines = pageText.split('\n').slice(0, 6);
  for (const line of lines) {
    const l = line.trim();
    if (l.length > 2 && l.length < 90 && CHAPTER_RE.test(l)) {
      return l.replace(/\s+/g, ' ');
    }
  }
  return null;
}

/** Split a plain-text book into synthetic pages of roughly `wordsPerPage` words. */
export function paginatePlainText(text, wordsPerPage = 300) {
  const paragraphs = text.replace(/\r\n?/g, '\n').split(/\n\s*\n/);
  const pages = [];
  let current = [];
  let count = 0;
  for (const para of paragraphs) {
    const p = para.replace(/\s*\n\s*/g, ' ').trim();
    if (!p) continue;
    const words = p.split(/\s+/).length;
    // Start a fresh page at chapter headings so chapter detection lines up.
    if ((count + words > wordsPerPage && count > 0) || (CHAPTER_RE.test(p) && count > 0)) {
      pages.push(current.join('\n\n'));
      current = [];
      count = 0;
    }
    current.push(p);
    count += words;
  }
  if (current.length) pages.push(current.join('\n\n'));
  return pages;
}

const SENTENCE_RE = /[^.!?…]+(?:[.!?…]+["'”’)\]]*|$)/g;

function sentencesOf(text) {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return [];
  return (flat.match(SENTENCE_RE) || [flat]).map((s) => s.trim()).filter(Boolean);
}

/**
 * Turn pages into overlapping passages that remember which pages they span.
 * pages: string[] (index 0 = page 1). Returns [{text, ps, pe}] with 1-based pages.
 */
export function chunkPages(pages, { targetWords = 170, overlapWords = 35, maxWords = 260 } = {}) {
  const units = [];
  pages.forEach((text, i) => {
    for (const s of sentencesOf(text)) {
      const words = s.split(' ');
      // Very long "sentences" (tables, broken extraction) are cut into pieces.
      for (let k = 0; k < words.length; k += maxWords) {
        const piece = words.slice(k, k + maxWords);
        units.push({ text: piece.join(' '), words: piece.length, page: i + 1 });
      }
    }
  });

  const chunks = [];
  let start = 0;
  while (start < units.length) {
    let end = start;
    let words = 0;
    while (end < units.length && (words < targetWords || end === start)) {
      words += units[end].words;
      end++;
    }
    const slice = units.slice(start, end);
    chunks.push({
      text: slice.map((u) => u.text).join(' '),
      ps: slice[0].page,
      pe: slice[slice.length - 1].page,
    });
    if (end >= units.length) break;
    // Step back over a few sentences so ideas that straddle a boundary stay findable.
    let back = end;
    let overlap = 0;
    // At least one sentence is repeated, unless it is very long.
    while (back - 1 > start && overlap < overlapWords && units[back - 1].words <= overlapWords * 2.5) {
      back--;
      overlap += units[back].words;
    }
    start = back;
  }
  return chunks;
}
