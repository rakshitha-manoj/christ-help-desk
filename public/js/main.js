import { getStatus } from './api.js';
import { ChatTab } from './chat.js';
import { CompareTab } from './compare.js';
import { initSettings } from './settings.js';

const state = { status: null };
const TABS = ['llm', 'rag', 'llm_rag', 'compare'];
const $ = (s, r = document) => r.querySelector(s);

let settings;
const openSettings = () => settings?.open();
const tabs = {};

function renderStatus() {
  const s = state.status;
  const pill = $('#status-pill');
  const ok = s?.llm.configured;
  pill.classList.toggle('is-ok', !!ok);
  pill.classList.toggle('is-warn', !ok);
  $('#status-text').textContent = ok ? `${s.llm.providerLabel}: ${s.llm.model}` : 'No language model connected';
  pill.title = ok ? 'Language model in use. Click to change.' : 'The LLM tabs need a model. Click to set one up.';
  if (s) {
    $('#foot-text').textContent = `Answers draw on the ${s.handbook.source} (${s.handbook.chunks} searchable passages from ${s.handbook.pdfPages} pages). The printed edition is abridged; the handbook says the digital version on the university website is the authoritative one.`;
  }
}

function banner(msg) {
  const b = $('#banner');
  b.hidden = !msg;
  b.textContent = msg || '';
}

async function refresh() {
  try {
    state.status = await getStatus();
    banner('');
  } catch {
    banner('Cannot reach the help desk server. Start it with "npm start" and reload this page.');
  }
  renderStatus();
  Object.values(tabs).forEach((t) => t.refreshSuggestions?.());
}

function select(id, { focus = false, push = true } = {}) {
  if (!TABS.includes(id)) id = 'llm';
  for (const t of TABS) {
    const btn = $(`#tab-${t}`);
    const on = t === id;
    btn.setAttribute('aria-selected', String(on));
    btn.tabIndex = on ? 0 : -1;
    $(`#panel-${t}`).hidden = !on;
  }
  if (focus) $(`#tab-${id}`).focus();
  if (push && location.hash !== `#${id}`) history.replaceState(null, '', `#${id}`);
  document.body.dataset.mode = id;
}

async function boot() {
  settings = initSettings({ getState: () => state.status, onChange: refresh });
  $('#open-settings').addEventListener('click', openSettings);
  $('#status-pill').addEventListener('click', openSettings);

  await refresh();
  const ctx = { getStatus: () => state.status, openSettings };
  for (const mode of ['llm', 'rag', 'llm_rag']) tabs[mode] = new ChatTab({ mode, root: $(`#panel-${mode}`), ...ctx });
  tabs.compare = new CompareTab({ root: $('#panel-compare'), ...ctx });
  Object.values(tabs).forEach((t) => t.refreshSuggestions?.());

  const strip = $('.tabs');
  strip.addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (b) select(b.dataset.tab);
  });
  strip.addEventListener('keydown', (e) => {
    const i = TABS.indexOf(document.activeElement?.dataset?.tab);
    if (i < 0) return;
    const next = { ArrowRight: (i + 1) % 4, ArrowLeft: (i + 3) % 4, Home: 0, End: 3 }[e.key];
    if (next != null) {
      e.preventDefault();
      select(TABS[next], { focus: true });
    }
  });
  window.addEventListener('hashchange', () => select(location.hash.slice(1), { push: false }));
  select(location.hash.slice(1) || 'llm', { push: false });
}

boot();
