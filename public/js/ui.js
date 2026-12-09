// Shared UI building blocks.
import { escapeHtml } from './md.js';

/** Hyperscript-style element builder. */
export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(kid));
  return el;
}

export const MODE_LABEL = { llm: 'LLM only', rag: 'RAG only', llm_rag: 'LLM + RAG' };

export function fmtMs(ms) {
  if (ms == null) return '–';
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

export function fmtPages([a, b]) {
  if (a < 1 && b < 1) return 'front matter';
  const lo = Math.max(1, a);
  return lo === b ? `p.${b}` : `p.${lo}\u2013${b}`;
}

const SEP = '<span class="sep" aria-hidden="true"></span>';
const norm = (w) => w.toLowerCase().replace(/['\u2019]s$/, '').replace(/['\u2019]/g, '');

/** Escape text, highlight matched words, and draw table-column gaps (" | ") as thin dividers. */
/** Undo the PDF's hard line wraps mid-sentence (display only; the model still sees the original). */
function reflow(text) {
  const lines = text.split('\n');
  let out = lines[0] || '';
  for (let i = 1; i < lines.length; i++) {
    const joinable = !/[.:;?!)\]|]$/.test(out.trimEnd()) && /^[a-z(]/.test(lines[i]);
    out += (joinable ? ' ' : '\n') + lines[i];
  }
  return out;
}

export function highlightHtml(text, words = []) {
  const set = new Set(words);
  return reflow(text)
    .split(/([A-Za-z0-9][A-Za-z0-9'\u2019]*)/)
    .map((part, i) => {
      if (i % 2) return set.has(norm(part)) ? `<mark>${escapeHtml(part)}</mark>` : escapeHtml(part);
      return escapeHtml(part).replace(/ \| /g, SEP);
    })
    .join('');
}

const CONF = { strong: 'Strong match', partial: 'Partial match', weak: 'Weak match' };

/** One retrieved passage. `topScore` scales the score bar. */
export function passageCard(r, { topScore = r.score, expanded = false, showRank = true } = {}) {
  const [lo, hi] = r.pages;
  const body = h('div', { class: 'passage-text', html: highlightHtml(r.text, r.highlight) });
  const toggle = h('button', { type: 'button', class: 'link-btn', 'aria-expanded': String(expanded) }, expanded ? 'Show less' : 'Show full passage');
  const card = h(
    'article',
    { class: `passage conf-${r.confidence}${expanded ? ' is-open' : ''}`, 'data-lo': lo, 'data-hi': hi, 'data-id': r.id, tabindex: '-1' },
    h(
      'header',
      { class: 'passage-head' },
      h('span', { class: 'page-chip' }, fmtPages(r.pages)),
      r.chapter?.title ? h('span', { class: 'passage-chapter' }, r.chapter.title) : null,
      h('span', { class: 'conf' }, CONF[r.confidence] || '')
    ),
    h(
      'div',
      { class: 'score', title: `BM25 relevance score ${r.score}` },
      h('span', { class: 'score-track' }, h('span', { class: 'score-fill', style: `width:${Math.max(6, Math.round((r.score / (topScore || 1)) * 100))}%` })),
      h('span', { class: 'score-num' }, showRank ? `#${r.rank} \u00b7 score ${r.score}` : `score ${r.score}`)
    ),
    body,
    toggle
  );
  toggle.addEventListener('click', () => {
    const open = card.classList.toggle('is-open');
    toggle.textContent = open ? 'Show less' : 'Show full passage';
    toggle.setAttribute('aria-expanded', String(open));
  });
  return card;
}

export function passageList(retrieval, { openFirst = true } = {}) {
  const top = retrieval.results[0]?.score || 1;
  return h('div', { class: 'passages' }, retrieval.results.map((r, i) => passageCard(r, { topScore: top, expanded: openFirst && i === 0 })));
}

/** Words the search used, plus synonyms it added. */
export function searchSummary(retrieval) {
  const kids = [];
  if (retrieval.searchedFor && retrieval.searchedFor !== retrieval.query) {
    kids.push(h('p', { class: 'small muted' }, 'Short follow-up, so the search also used your previous question.'));
  }
  kids.push(
    h(
      'div',
      { class: 'term-row' },
      h('span', { class: 'term-label' }, 'Words searched'),
      retrieval.words.length ? retrieval.words.map((w) => h('span', { class: 'term' }, w)) : h('span', { class: 'muted small' }, 'none (only filler words)')
    )
  );
  if (retrieval.expanded.length) {
    kids.push(
      h(
        'div',
        { class: 'term-row' },
        h('span', { class: 'term-label' }, 'Related words added'),
        retrieval.expanded.slice(0, 10).map((e) => h('span', { class: 'term term-added', title: `added because of "${e.from}"` }, e.term))
      )
    );
  }
  kids.push(h('p', { class: 'small muted' }, `Ranked ${retrieval.results.length} of the handbook's passages in ${retrieval.ms} ms using BM25 keyword scoring.`));
  return h('div', { class: 'search-summary' }, kids);
}

/** What was actually sent to the model. */
export function promptView(prompt) {
  if (!prompt?.messages?.length) return h('p', { class: 'muted small' }, 'No model is called in this mode.');
  const last = prompt.messages[prompt.messages.length - 1];
  const earlier = prompt.messages.length - 1;
  return h(
    'div',
    { class: 'prompt' },
    h('div', { class: 'prompt-label' }, 'System instructions'),
    h('pre', {}, prompt.system),
    earlier > 0 ? h('p', { class: 'small muted' }, `Plus ${earlier} earlier message${earlier > 1 ? 's' : ''} from this chat.`) : null,
    h('div', { class: 'prompt-label' }, 'Message containing your question'),
    h('pre', {}, last.content)
  );
}

/** Summary of the automatic checks on an answer. */
export function checksView(mode, done) {
  const g = done?.grounding;
  if (!g) return h('p', { class: 'muted small' }, 'Nothing to check: this mode returns handbook text as written.');
  const rows = [];
  if (mode === 'llm_rag' && g.citations) {
    const c = g.citations;
    let txt;
    let cls = 'ok';
    if (!c.cited.length) {
      txt = 'The answer cites no handbook pages.';
      cls = 'warn';
    } else if (c.invalid.length) {
      txt = `Cites ${c.cited.map((p) => 'p.' + p).join(', ')}. Not among the retrieved passages: ${c.invalid.map((p) => 'p.' + p).join(', ')}.`;
      cls = 'bad';
    } else txt = `Cites ${c.cited.map((p) => 'p.' + p).join(', ')}. All of them are in the retrieved passages.`;
    rows.push(h('li', { class: cls }, h('strong', {}, 'Citations. '), txt));
  } else if (mode === 'llm') {
    rows.push(h('li', { class: 'warn' }, h('strong', {}, 'Citations. '), 'None possible: the model was not shown the handbook.'));
  }
  const f = g.figures;
  if (f) {
    if (!f.total) rows.push(h('li', { class: 'neutral' }, h('strong', {}, 'Figures. '), 'No percentages, amounts or quantities to check.'));
    else {
      const cls = f.found === f.total ? 'ok' : f.found === 0 ? 'bad' : 'warn';
      rows.push(
        h(
          'li',
          { class: cls },
          h('strong', {}, 'Figures. '),
          `${f.found} of ${f.total} appear somewhere in the handbook: `,
          f.items.map((i) => h('span', { class: `fig ${i.found ? 'fig-ok' : 'fig-bad'}` }, `${i.raw} ${i.found ? '\u2713' : '\u2717'}`))
        )
      );
    }
  }
  return h('div', {}, h('ul', { class: 'checks' }, rows), h('p', { class: 'small muted' }, 'Automatic checks are approximate. A figure can exist in the handbook yet be used in the wrong place.'));
}

export function metricChips(done) {
  const m = done.metrics;
  const chips = [];
  if (m.retrievalMs != null) chips.push(`search ${m.retrievalMs} ms`);
  if (done.mode !== 'rag') chips.push(`first words after ${fmtMs(m.ttftMs)}`);
  chips.push(`total ${fmtMs(m.totalMs)}`, `${m.words} words`);
  if (m.outputTokens) chips.push(`${m.outputTokens} output tokens`);
  return h('div', { class: 'metric-chips' }, chips.map((c) => h('span', {}, c)));
}

const STAGES = {
  llm: [['question', 'Your question'], ['model', 'Language model'], ['answer', 'Answer']],
  rag: [['question', 'Your question'], ['search', 'Handbook search'], ['answer', 'Matching passages']],
  llm_rag: [['question', 'Your question'], ['search', 'Handbook search'], ['model', 'Model + passages'], ['answer', 'Answer']],
};

/** Row of stages that light up as a request moves through them. */
export function pipeline(mode) {
  const el = h(
    'ol',
    { class: `pipeline pipeline-${mode}`, 'aria-label': 'Steps this chatbot takes' },
    STAGES[mode].map(([key, label]) => h('li', { 'data-stage': key }, h('span', { class: 'stage-dot', 'aria-hidden': 'true' }), label))
  );
  const set = (key, state) => {
    const li = el.querySelector(`[data-stage="${key}"]`);
    if (li) li.dataset.state = state;
  };
  return {
    el,
    reset() {
      el.querySelectorAll('li').forEach((li) => delete li.dataset.state);
    },
    start() {
      this.reset();
      set('question', 'done');
      set(STAGES[mode][1][0], 'active');
    },
    retrieval() {
      set('search', 'done');
      set(mode === 'rag' ? 'answer' : 'model', 'active');
    },
    firstToken() {
      set('model', 'done');
      set('answer', 'active');
    },
    done() {
      el.querySelectorAll('li').forEach((li) => (li.dataset.state = 'done'));
    },
    error() {
      const active = el.querySelector('[data-state="active"]');
      if (active) active.dataset.state = 'error';
    },
  };
}

/** Scroll to and flash the passage that contains page `p` inside `root`. */
export function focusPassage(root, pages) {
  const cards = [...root.querySelectorAll('.passage')];
  const card = cards.find((c) => pages.some((p) => p >= +c.dataset.lo && p <= +c.dataset.hi));
  if (!card) return false;
  card.closest('details')?.setAttribute('open', '');
  card.classList.add('is-open');
  card.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  card.classList.remove('flash');
  void card.offsetWidth;
  card.classList.add('flash');
  card.focus({ preventScroll: true });
  return true;
}

export function errorBox(err, { onSettings } = {}) {
  return h(
    'div',
    { class: 'error-box', role: 'alert' },
    h('strong', {}, err.message),
    err.hint ? h('p', {}, err.hint) : null,
    err.code === 'not_configured' && onSettings ? h('button', { type: 'button', class: 'btn btn-small', onclick: onSettings }, 'Open settings') : null
  );
}

export function copyButton(getText) {
  let timer = 0;
  const btn = h('button', { type: 'button', class: 'copy-btn', 'aria-label': 'Copy answer' }, 'Copy');
  btn.addEventListener('click', async () => {
    const text = String(getText() || '').trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = 'Copied!';
      btn.classList.add('is-copied');
      clearTimeout(timer);
      timer = setTimeout(() => {
        btn.textContent = 'Copy';
        btn.classList.remove('is-copied');
      }, 1500);
    } catch {
      btn.textContent = 'Copy failed';
      clearTimeout(timer);
      timer = setTimeout(() => (btn.textContent = 'Copy'), 1500);
    }
  });
  return btn;
}
