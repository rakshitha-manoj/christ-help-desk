// Tiny, safe markdown renderer (escapes everything first) with citation chips.
export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** Expand "p.51–52" / "p.51, p.57" into a sorted list of page numbers. */
export function pagesFromCitation(inner) {
  const pages = new Set();
  for (const part of inner.split(/[,;&]|\band\b/)) {
    const m = part.replace(/pp?\.?/gi, '').match(/(\d{1,3})\s*(?:[-\u2013\u2014]\s*(\d{1,3}))?/);
    if (!m) continue;
    const lo = +m[1];
    const hi = m[2] ? +m[2] : lo;
    if (hi >= lo && hi - lo <= 6) for (let p = lo; p <= hi; p++) pages.add(p);
  }
  return [...pages].sort((a, b) => a - b);
}

function inline(escaped, badPages) {
  let t = escaped.replace(/\[\s*(pp?\.?)\s*([^\]]{1,40})\]/gi, (all, _p, inner) => {
    const pages = pagesFromCitation(inner.replace(/&ndash;|&#8211;/g, '\u2013'));
    if (!pages.length) return all;
    const bad = badPages && pages.some((p) => badPages.includes(p));
    const label = escapeHtml(all.replace(/^\[\s*|\s*\]$/g, '').replace(/^pp\./i, 'pp.'));
    return `<button type="button" class="cite${bad ? ' cite-bad' : ''}" data-pages="${pages.join(',')}" title="${bad ? 'This page was not among the retrieved passages' : 'Show the passage this came from'}">${label}</button>`;
  });
  t = t.replace(/`([^`]+)`/g, '<code>$1</code>');
  t = t.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/(^|[^*\w])\*(?!\s)([^*]+?)\*(?!\*)/g, '$1<em>$2</em>');
  return t;
}

export function renderMarkdown(src, { badPages = null } = {}) {
  const lines = String(src).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let list = null; // 'ul' | 'ol'
  let para = [];
  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map((l) => inline(escapeHtml(l), badPages)).join('<br>')}</p>`);
    para = [];
  };
  const closeList = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  for (const line of lines) {
    const bullet = line.match(/^\s*(?:[-*\u2022])\s+(.*)$/);
    const num = line.match(/^\s*\d+[.)]\s+(.*)$/);
    const head = line.match(/^\s{0,3}#{1,4}\s+(.*)$/);
    if (!line.trim()) {
      flushPara();
      closeList();
    } else if (bullet || num) {
      flushPara();
      const want = bullet ? 'ul' : 'ol';
      if (list !== want) {
        closeList();
        out.push(`<${want}>`);
        list = want;
      }
      out.push(`<li>${inline(escapeHtml((bullet || num)[1]), badPages)}</li>`);
    } else if (head) {
      flushPara();
      closeList();
      out.push(`<h4 class="md-h">${inline(escapeHtml(head[1]), badPages)}</h4>`);
    } else {
      closeList();
      para.push(line);
    }
  }
  flushPara();
  closeList();
  return out.join('');
}
