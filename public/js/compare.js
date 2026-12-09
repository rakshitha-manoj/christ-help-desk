// Compare tab: one question, all three chatbots, side by side.
import { streamChat } from './api.js';
import { renderMarkdown } from './md.js';
import { h, MODE_LABEL, fmtMs, fmtPages, pipeline, passageList, checksView, metricChips, focusPassage, errorBox, copyButton } from './ui.js';

const MODES = ['llm', 'rag', 'llm_rag'];
const BLURB = {
  llm: 'Answers from training alone. No handbook.',
  rag: 'Shows the best matching handbook passages. No model.',
  llm_rag: 'A model writes the answer from retrieved passages and cites pages.',
};
const GLANCE = {
  reads: { llm: 'No', rag: 'Yes, keyword search', llm_rag: 'Yes, then a model rewrites it' },
};

export class CompareTab {
  constructor({ root, getStatus, openSettings }) {
    this.root = root;
    this.getStatus = getStatus;
    this.openSettings = openSettings;
    this.runs = [];
    this.abort = null;
    this.busy = false;
    this.build();
  }

  build() {
    this.input = h('input', { type: 'text', class: 'compare-input', placeholder: 'Type one question to send to all three…', 'aria-label': 'Question for all three chatbots', maxlength: '1500' });
    this.go = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Compare all three');
    const form = h('form', { class: 'compare-form', onsubmit: (e) => (e.preventDefault(), this.onSubmit()) }, this.input, this.go);
    this.chips = h('div', { class: 'chip-row' });

    this.cols = {};
    const colEls = MODES.map((mode) => {
      const pl = pipeline(mode);
      const answer = h('div', { class: 'col-answer' }, h('p', { class: 'muted' }, 'Waiting for a question.'));
      const foot = h('div', { class: 'col-foot' });
      const el = h(
        'section',
        { class: `col mode-${mode}`, 'aria-label': MODE_LABEL[mode] },
        h('header', { class: 'col-head' }, h('h3', {}, MODE_LABEL[mode]), h('p', { class: 'small' }, BLURB[mode]), pl.el),
        answer,
        foot
      );
      this.cols[mode] = { el, answer, foot, pl, result: null };
      return el;
    });

    this.glance = h('div', { class: 'glance' });
    this.passages = h('div', { class: 'compare-passages' });
    this.historyEl = h('div', { class: 'history' });
    this.exportBtn = h('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => this.exportCsv() }, 'Download CSV');

    this.root.className = 'panel panel-compare';
    this.root.append(
      h('div', { class: 'mode-head' }, h('div', {}, h('h2', {}, 'Compare'), h('p', { class: 'lead' }, 'Ask once and watch all three work on the same question. The differences are the point: which one cites the handbook, which one invents, and which one is quickest.'))),
      form,
      this.chips,
      h('div', { class: 'columns' }, colEls),
      h('h3', { class: 'section-title' }, 'At a glance'),
      this.glance,
      h('h3', { class: 'section-title' }, 'Handbook passages that were retrieved'),
      this.passages,
      h('div', { class: 'history-head' }, h('h3', { class: 'section-title' }, 'This session'), this.exportBtn),
      this.historyEl
    );
    this.renderGlance(null);
    this.passages.append(h('p', { class: 'muted' }, 'Shown here after you run a comparison. RAG only and LLM + RAG use the same passages.'));
    this.renderHistory();
    this.root.addEventListener('click', (e) => {
      const chip = e.target.closest('.cite');
      if (chip) focusPassage(this.passages, chip.dataset.pages.split(',').map(Number));
    });
    this.refreshSuggestions();
  }

  refreshSuggestions() {
    const list = this.getStatus()?.suggestions || [];
    this.chips.replaceChildren(...list.map((s) => h('button', { type: 'button', class: 'chip', title: s.tag, onclick: () => ((this.input.value = s.q), this.onSubmit()) }, s.q)));
  }

  onSubmit() {
    if (this.busy) return void this.abort?.abort();
    const q = this.input.value.trim();
    if (q) this.run(q);
  }

  setBusy(b) {
    this.busy = b;
    this.go.textContent = b ? 'Stop' : 'Compare all three';
    this.go.classList.toggle('is-stop', b);
  }

  async run(question) {
    this.abort = new AbortController();
    this.setBusy(true);
    this.passages.replaceChildren(h('p', { class: 'muted' }, 'Searching…'));
    const results = await Promise.all(MODES.map((m) => this.runColumn(m, question)));
    this.setBusy(false);
    const byMode = Object.fromEntries(MODES.map((m, i) => [m, results[i]]));
    const retrieval = byMode.rag.retrieval || byMode.llm_rag.retrieval;
    this.passages.replaceChildren(
      retrieval?.results.length
        ? h('div', {}, retrieval.relevant ? null : h('p', { class: 'rag-lead rag-warn' }, 'Nothing matched closely. These are only the nearest passages.'), passageList(retrieval, { openFirst: false }))
        : h('p', { class: 'muted' }, 'No passages matched.')
    );
    this.renderGlance(byMode);
    this.runs.unshift({ at: new Date(), question, byMode });
    this.renderHistory();
  }

  async runColumn(mode, question) {
    const col = this.cols[mode];
    col.pl.start();
    col.foot.replaceChildren();
    const status = h('p', { class: 'thinking', role: 'status' }, mode === 'llm' ? 'Thinking' : 'Searching the handbook');
    const body = h('div', { class: 'bubble-body' }, status);
    col.answer.replaceChildren(body);
    const res = { mode, text: '', retrieval: null, done: null, error: null };
    let raf = 0;
    let first = false;
    const paint = () => ((raf = 0), (body.innerHTML = renderMarkdown(res.text)));
    const on = {
      retrieval: (r) => {
        res.retrieval = r;
        col.pl.retrieval();
        if (mode === 'rag') {
          status.remove();
          body.append(
            r.results.length
              ? h('div', {}, h('p', { class: r.relevant ? 'rag-lead' : 'rag-lead rag-warn' }, r.relevant ? `${r.results.length} passages, best first:` : 'No close match. Nearest passages:'), passageList(r, { openFirst: true }))
              : h('p', {}, 'No passage shares any words with that question.')
          );
        } else if (mode === 'llm_rag') status.textContent = 'Writing from the passages';
      },
      token: ({ text }) => {
        if (!first) {
          first = true;
          col.pl.firstToken();
          status.remove();
        }
        res.text += text;
        if (!raf) raf = requestAnimationFrame(paint);
      },
      done: (d) => {
        res.done = d;
        cancelAnimationFrame(raf);
        col.pl.done();
        if (mode !== 'rag') body.innerHTML = renderMarkdown(res.text, { badPages: d.grounding?.citations?.invalid || null });
        const footTop = h('div', { class: 'col-foot-top' }, metricChips(d), mode !== 'rag' && res.text.trim() ? copyButton(() => res.text) : null);
        col.foot.append(footTop, checksView(mode, d));
      },
      error: (e) => {
        res.error = e;
        cancelAnimationFrame(raf);
        col.pl.error();
        status.remove();
        if (res.text) paint();
        body.append(errorBox(e, { onSettings: () => this.openSettings() }));
      },
    };
    try {
      await streamChat({ mode, message: question, signal: this.abort.signal, on });
    } catch (e) {
      if (e.name !== 'AbortError') throw e;
      cancelAnimationFrame(raf);
      status.remove();
      if (res.text) paint();
      body.append(h('p', { class: 'muted small' }, 'Stopped.'));
      col.pl.error();
      res.error = { message: 'Stopped' };
    }
    return res;
  }

  // ------------------------------------------------------------ summary table
  cell(mode, r, what) {
    if (!r) return '–';
    if (r.error) return what === 'reads' ? GLANCE.reads[mode] : 'Error';
    const d = r.done;
    if (!d) return '–';
    switch (what) {
      case 'reads':
        return GLANCE.reads[mode];
      case 'first':
        return mode === 'rag' ? fmtMs(d.metrics.totalMs) : fmtMs(d.metrics.ttftMs);
      case 'total':
        return fmtMs(d.metrics.totalMs);
      case 'words':
        return String(d.metrics.words);
      case 'pages': {
        if (mode === 'llm') return 'None';
        if (mode === 'rag') return r.retrieval.results.length ? r.retrieval.results.map((x) => fmtPages(x.pages)).join(', ') : 'None found';
        const c = d.grounding.citations;
        if (!c.cited.length) return 'None cited';
        return c.cited.map((p) => `p.${p}${c.invalid.includes(p) ? ' \u2717' : ''}`).join(', ');
      }
      case 'figures': {
        if (mode === 'rag') return 'n/a (handbook text as written)';
        const f = d.grounding.figures;
        return f.total ? `${f.found} of ${f.total} found in handbook` : 'No figures given';
      }
    }
    return '–';
  }

  renderGlance(byMode) {
    const rows = [
      ['Reads the handbook', 'reads'],
      ['First words after', 'first'],
      ['Total time', 'total'],
      ['Words returned', 'words'],
      ['Handbook pages shown or cited', 'pages'],
      ['Figures checked against handbook', 'figures'],
    ];
    const table = h(
      'table',
      { class: 'glance-table' },
      h('caption', { class: 'sr-only' }, 'Comparison of the three chatbots for the latest question'),
      h('thead', {}, h('tr', {}, h('td', {}), MODES.map((m) => h('th', { scope: 'col', class: `th-${m}` }, MODE_LABEL[m])))),
      h(
        'tbody',
        {},
        rows.map(([label, key]) => h('tr', {}, h('th', { scope: 'row' }, label), MODES.map((m) => h('td', {}, this.cell(m, byMode?.[m], key)))))
      )
    );
    this.glance.replaceChildren(table, h('p', { class: 'small muted glance-note' }, 'Figure and citation checks are automatic and approximate. For RAG only, "first words" is the time to retrieve passages.'));
  }

  renderHistory() {
    this.exportBtn.disabled = !this.runs.length;
    if (!this.runs.length) {
      this.historyEl.replaceChildren(h('p', { class: 'muted' }, 'Each comparison you run is listed here so you can talk through them afterwards.'));
      return;
    }
    const t = (r, f) => (r?.done ? f(r.done) : '–');
    this.historyEl.replaceChildren(
      h(
        'div',
        { class: 'table-scroll' },
        h(
          'table',
          { class: 'history-table' },
          h('thead', {}, h('tr', {}, ['Time', 'Question', 'LLM only', 'RAG only', 'LLM + RAG'].map((x) => h('th', { scope: 'col' }, x)))),
          h(
            'tbody',
            {},
            this.runs.map((run) =>
              h(
                'tr',
                {},
                h('td', {}, run.at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })),
                h('td', { class: 'hq' }, h('button', { type: 'button', class: 'link-btn', onclick: () => ((this.input.value = run.question), this.input.focus()) }, run.question)),
                MODES.map((m) => {
                  const r = run.byMode[m];
                  if (r.error) return h('td', {}, 'Error');
                  const f = r.done?.grounding?.figures;
                  return h('td', {}, `${t(r, (d) => fmtMs(d.metrics.totalMs))}`, f?.total ? h('span', { class: 'muted' }, ` \u00b7 ${f.found}/${f.total} figures`) : null);
                })
              )
            )
          )
        )
      )
    );
  }

  exportCsv() {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [['time', 'question', 'mode', 'first_text_ms', 'total_ms', 'words', 'pages', 'figures_found', 'figures_total', 'error'].join(',')];
    for (const run of [...this.runs].reverse()) {
      for (const m of MODES) {
        const r = run.byMode[m];
        const d = r.done;
        const f = d?.grounding?.figures;
        lines.push(
          [
            run.at.toISOString(),
            run.question,
            m,
            d ? (m === 'rag' ? d.metrics.totalMs : d.metrics.ttftMs) : '',
            d?.metrics.totalMs ?? '',
            d?.metrics.words ?? '',
            this.cell(m, r, 'pages'),
            f?.found ?? '',
            f?.total ?? '',
            r.error?.message ?? '',
          ].map(esc).join(',')
        );
      }
    }
    const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
    const a = h('a', { href: url, download: 'help-desk-comparison.csv' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
