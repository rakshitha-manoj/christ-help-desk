// One chat tab (LLM only, RAG only, or LLM + RAG).
import { streamChat } from './api.js';
import { renderMarkdown } from './md.js';
import { h, pipeline, passageList, searchSummary, promptView, checksView, metricChips, focusPassage, errorBox, copyButton } from './ui.js';

const COPY = {
  llm: {
    title: 'LLM only',
    lead: 'The language model answers from what it learned during training. It has never been shown the handbook, so anything specific about CHRIST is a guess dressed up as fact.',
  },
  rag: {
    title: 'RAG only',
    lead: 'Searches the handbook and returns the passages that best match your words. No language model is involved, so nothing is invented, but you read the source text yourself.',
  },
  llm_rag: {
    title: 'LLM + RAG',
    lead: 'Searches the handbook, hands the best passages to a language model, and asks it to answer only from them and cite page numbers. Click a page chip to jump to its passage.',
  },
};

export class ChatTab {
  constructor({ mode, root, getStatus, openSettings }) {
    this.mode = mode;
    this.root = root;
    this.getStatus = getStatus;
    this.openSettings = openSettings;
    this.history = [];
    this.busy = false;
    this.abort = null;
    this.build();
  }

  build() {
    const { mode } = this;
    this.pl = pipeline(mode);
    this.messages = h('div', { class: 'messages', role: 'log', 'aria-live': 'polite', 'aria-label': `${COPY[mode].title} conversation` });
    this.input = h('textarea', { rows: '1', placeholder: 'Ask about attendance, exams, fees, library…', 'aria-label': 'Your question', maxlength: '1500' });
    this.send = h('button', { type: 'submit', class: 'btn btn-mode' }, 'Ask');
    this.clearBtn = h('button', { type: 'button', class: 'btn btn-ghost', onclick: () => this.clear() }, 'New chat');
    const form = h('form', { class: 'composer', onsubmit: (e) => (e.preventDefault(), this.onSubmit()) }, this.input, this.send, this.clearBtn);
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        form.requestSubmit();
      }
    });
    this.input.addEventListener('input', () => {
      this.input.style.height = 'auto';
      this.input.style.height = Math.min(this.input.scrollHeight, 140) + 'px';
    });

    this.inspector = h(
      'aside',
      { class: 'inspector', 'aria-label': 'Under the hood' },
      h('div', { class: 'inspector-head' }, h('h3', {}, 'Under the hood'), h('span', { class: 'inspector-tag' }, 'Live trace'))
    );
    this.inspectBody = h('div', { class: 'inspect-body' });
    this.inspector.append(this.inspectBody);
    this.resetInspector();

    const composerWrap = h(
      'div',
      { class: 'composer-wrap' },
      form,
      h('p', { class: 'composer-hint' }, 'Press Enter to ask · Shift+Enter for a new line')
    );

    this.root.className = `panel mode-${mode}`;
    this.root.append(
      h('div', { class: 'mode-head' }, h('div', {}, h('h2', {}, COPY[mode].title), h('p', { class: 'lead' }, COPY[mode].lead)), this.pl.el),
      h('div', { class: 'chat-layout' }, h('div', { class: 'chat' }, this.messages, composerWrap), this.inspector)
    );
    this.showEmpty();
    this.messages.addEventListener('click', (e) => {
      const chip = e.target.closest('.cite');
      if (!chip) return;
      const pages = chip.dataset.pages.split(',').map(Number);
      if (!focusPassage(this.inspector, pages)) focusPassage(this.messages, pages);
    });
  }

  suggestions() {
    return (this.getStatus()?.suggestions || []);
  }

  showEmpty() {
    const list = this.suggestions();
    this.messages.replaceChildren(
      h(
        'div',
        { class: 'empty' },
        h(
          'div',
          { class: 'empty-head' },
          h('p', { class: 'empty-title' }, 'Ask a question, or start with one of these'),
          h('p', { class: 'empty-sub' }, 'Each example highlights how this mode handles rules, edge cases, or off-topic questions.')
        ),
        h(
          'ul',
          { class: 'suggest' },
          list.map((s) =>
            h('li', {}, h('button', { type: 'button', onclick: () => this.ask(s.q) }, h('span', { class: 'suggest-q' }, s.q), h('span', { class: 'suggest-tag' }, s.tag)))
          )
        )
      )
    );
  }

  refreshSuggestions() {
    if (!this.history.length && this.messages.querySelector('.empty')) this.showEmpty();
  }

  resetInspector(message) {
    const m = this.mode;
    const placeholder = {
      llm: 'After you ask, you will see exactly what the model was sent. There is no handbook text in it.',
      rag: 'After you ask, you will see which words were searched and how the passages were ranked.',
      llm_rag: 'After you ask, you will see the passages sent to the model, the full prompt, and checks on the answer.',
    }[m];
    this.inspectBody.replaceChildren(h('p', { class: 'muted' }, message || placeholder));
  }

  clear() {
    this.abort?.abort();
    this.history = [];
    this.pl.reset();
    this.showEmpty();
    this.resetInspector();
    this.setBusy(false);
    this.input.focus();
  }

  setBusy(b) {
    this.busy = b;
    this.send.textContent = b ? 'Stop' : 'Ask';
    this.send.classList.toggle('is-stop', b);
    this.root.classList.toggle('is-busy', b);
    this.messages.setAttribute('aria-busy', String(b));
  }

  ask(text) {
    this.input.value = text;
    this.onSubmit();
  }

  onSubmit() {
    if (this.busy) {
      this.abort?.abort();
      return;
    }
    const text = this.input.value.trim();
    if (!text) return;
    this.input.value = '';
    this.input.style.height = 'auto';
    this.run(text);
  }

  scrollDown() {
    this.messages.scrollTop = this.messages.scrollHeight;
  }

  async run(question) {
    const { mode } = this;
    this.messages.querySelector('.empty')?.remove();
    this.messages.append(h('div', { class: 'msg msg-user' }, h('div', { class: 'bubble' }, question)));

    const body = h('div', { class: 'bubble-body' });
    const status = h('p', { class: 'thinking', role: 'status' }, mode === 'llm' ? 'Thinking' : 'Searching the handbook');
    body.append(status);
    const foot = h('div', { class: 'msg-foot' });
    this.messages.append(h('div', { class: 'msg msg-bot' }, h('div', { class: 'bubble' }, body, foot)));
    this.scrollDown();

    this.abort = new AbortController();
    this.setBusy(true);
    this.pl.start();
    this.inspectBody.replaceChildren(h('p', { class: 'muted' }, 'Working…'));

    const state = { text: '', retrieval: null, prompt: null, done: null, error: null, raf: 0, firstToken: false };
    const paint = () => {
      state.raf = 0;
      body.innerHTML = renderMarkdown(state.text);
      this.scrollDown();
    };
    const sections = {};
    const inspect = (key, title, node, open = true) => {
      if (!sections[key]) {
        sections[key] = h('details', { class: 'insp', open }, h('summary', {}, title), h('div', { class: 'insp-body' }));
        if (!this.inspectBody.querySelector('details')) this.inspectBody.replaceChildren();
        this.inspectBody.append(sections[key]);
      }
      sections[key].querySelector('.insp-body').replaceChildren(node);
    };

    const on = {
      retrieval: (r) => {
        state.retrieval = r;
        this.pl.retrieval();
        if (mode === 'rag') {
          status.remove();
          this.renderRagAnswer(body, r);
          inspect('search', 'How the search worked', searchSummary(r));
        } else {
          status.textContent = 'Writing an answer from the passages';
          inspect('passages', `Passages sent to the model (${r.results.length})`, r.results.length ? passageList(r, { openFirst: true }) : h('p', { class: 'muted' }, 'Nothing matched.'));
        }
        this.scrollDown();
      },
      prompt: (p) => {
        state.prompt = p;
        if (mode !== 'rag') {
          inspect('prompt', 'Exactly what the model was sent', promptView(p), mode === 'llm');
          status.textContent = mode === 'llm' ? 'Thinking' : 'Writing an answer from the passages';
        }
      },
      token: ({ text }) => {
        if (!state.firstToken) {
          state.firstToken = true;
          this.pl.firstToken();
          status.remove();
        }
        state.text += text;
        if (!state.raf) state.raf = requestAnimationFrame(paint);
      },
      done: (d) => {
        state.done = d;
        cancelAnimationFrame(state.raf);
        this.pl.done();
        if (mode !== 'rag') {
          const bad = d.grounding?.citations?.invalid || null;
          body.innerHTML = renderMarkdown(state.text, { badPages: bad });
          inspect('checks', 'Checks on this answer', checksView(mode, d));
        }
        foot.append(metricChips(d));
        if (d.model) foot.append(h('span', { class: 'model-name' }, d.model));
        if (mode !== 'rag' && state.text.trim()) foot.append(copyButton(() => state.text));
        this.history.push({ role: 'user', content: question });
        this.history.push({
          role: 'assistant',
          content: mode === 'rag' ? `Showed handbook passages from ${state.retrieval.results.map((r) => 'p.' + r.pages[1]).join(', ')}.` : state.text,
        });
        this.scrollDown();
      },
      error: (e) => {
        state.error = e;
        cancelAnimationFrame(state.raf);
        this.pl.error();
        status.remove();
        if (state.text) paint();
        body.append(errorBox(e, { onSettings: () => this.openSettings() }));
        this.scrollDown();
      },
    };

    try {
      await streamChat({ mode, message: question, history: this.history, signal: this.abort.signal, on });
    } catch (e) {
      if (e.name === 'AbortError') {
        cancelAnimationFrame(state.raf);
        status.remove();
        if (state.text) paint();
        body.append(h('p', { class: 'muted small' }, 'Stopped.'));
        this.pl.error();
      } else throw e;
    } finally {
      this.setBusy(false);
      this.input.focus({ preventScroll: true });
    }
  }

  renderRagAnswer(body, r) {
    if (!r.results.length) {
      body.append(h('p', {}, 'No passage in the handbook shares any words with that question.'));
      return;
    }
    body.append(
      r.relevant
        ? h('p', { class: 'rag-lead' }, `Best matches in the handbook (${r.results.length} passages). Highlighted words are the ones you searched for.`)
        : h('p', { class: 'rag-lead rag-warn' }, 'Nothing in the handbook matches closely. These are the nearest passages by keyword and may have nothing to do with your question.'),
      passageList(r, { openFirst: true })
    );
  }
}
