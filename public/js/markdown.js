// Tiny, safe markdown for model answers: escapes all HTML first, then adds
// paragraphs, lists, bold/italic/code and clickable [n] citations.

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function inline(s, maxCite) {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[(\d{1,2}(?:\s*[,–-]\s*\d{1,2})*)\]/g, (m, group) => {
      const nums = group.split(/\s*,\s*/).flatMap((part) => {
        const [a, b] = part.split(/\s*[–-]\s*/).map(Number);
        if (b && b > a && b - a < 10) return Array.from({ length: b - a + 1 }, (_, i) => a + i);
        return [a];
      });
      const valid = nums.filter((n) => n >= 1 && n <= maxCite);
      if (!valid.length) return m;
      return valid.map((n) => `<button type="button" class="cite-btn" data-cite="${n}">${n}</button>`).join('');
    });
}

export function renderMarkdown(text, maxCite = 0) {
  const lines = esc(text.replace(/\r/g, '')).split('\n');
  let html = '';
  let list = null;
  let para = [];
  const flushPara = () => {
    if (para.length) html += `<p>${inline(para.join(' '), maxCite)}</p>`;
    para = [];
  };
  const flushList = () => {
    if (list) html += `</${list}>`;
    list = null;
  };
  for (const raw of lines) {
    const line = raw.trim();
    const ul = line.match(/^[-*•]\s+(.*)$/);
    const ol = line.match(/^\d+[.)]\s+(.*)$/);
    const heading = line.match(/^#{1,4}\s+(.*)$/);
    if (ul || ol) {
      flushPara();
      const kind = ul ? 'ul' : 'ol';
      if (list !== kind) {
        flushList();
        html += `<${kind}>`;
        list = kind;
      }
      html += `<li>${inline((ul || ol)[1], maxCite)}</li>`;
    } else if (heading) {
      flushPara();
      flushList();
      html += `<p><strong>${inline(heading[1], maxCite)}</strong></p>`;
    } else if (!line) {
      flushPara();
      flushList();
    } else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();
  return html;
}
