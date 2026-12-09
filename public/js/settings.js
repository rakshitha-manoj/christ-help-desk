// Settings dialog: choose the language model and paste a key.
import { saveSettings, testSettings } from './api.js';

export function initSettings({ getState, onChange }) {
  const $ = (id) => document.getElementById(id);
  const dlg = $('settings');
  const sel = $('set-provider');
  const key = $('set-key');
  const keyToggle = $('set-key-toggle');
  const model = $('set-model');
  const url = $('set-url');
  const result = $('set-result');
  const note = $('set-note');
  const link = $('set-key-link');
  const hint = $('set-key-hint');
  const locked = $('set-locked');
  const testBtn = $('set-test');
  const saveBtn = $('set-save');

  const preset = () => getState().presets.find((p) => p.id === sel.value);

  function setKeyVisible(visible) {
    key.type = visible ? 'text' : 'password';
    keyToggle.textContent = visible ? 'Hide' : 'Show';
    keyToggle.setAttribute('aria-pressed', String(visible));
    keyToggle.setAttribute('aria-label', visible ? 'Hide API key' : 'Show API key');
  }

  function applyPreset(keepValues) {
    const p = preset();
    const { llm, settingsEditable } = getState();
    const same = llm.provider === p.id;
    note.textContent = p.note;
    link.hidden = !p.keyUrl;
    link.href = p.keyUrl || '#';
    locked.hidden = settingsEditable !== false;
    const disabled = settingsEditable === false;
    sel.disabled = disabled;
    key.disabled = disabled;
    keyToggle.disabled = disabled;
    model.disabled = disabled;
    url.disabled = disabled;
    testBtn.disabled = disabled;
    saveBtn.disabled = disabled;
    key.placeholder = !p.needsKey ? 'Not needed (optional)' : same && llm.hasKey ? 'A key is already set. Leave blank to keep it.' : 'Paste your key';
    hint.textContent = p.needsKey ? '' : 'No key needed for this provider.';
    model.placeholder = p.defaultModel || 'model name';
    url.placeholder = p.defaultBaseUrl || 'https://…/v1';
    if (!keepValues) {
      model.value = same ? llm.model : '';
      url.value = same && llm.baseUrl !== p.defaultBaseUrl ? llm.baseUrl : '';
      key.value = '';
      setKeyVisible(false);
    }
  }

  function open() {
    const state = getState();
    if (!state) return;
    const { presets, llm } = state;
    sel.replaceChildren(...presets.map((p) => Object.assign(document.createElement('option'), { value: p.id, textContent: p.label })));
    sel.value = llm.provider;
    result.textContent = '';
    result.className = 'set-result';
    applyPreset(false);
    if (!dlg.open) dlg.showModal();
    if (!key.disabled) key.focus();
  }

  const body = () => ({ provider: sel.value, apiKey: key.value, model: model.value || '', baseUrl: url.value || '' });
  const show = (msg, kind) => {
    result.textContent = msg;
    result.className = `set-result ${kind}`;
  };

  async function save() {
    await saveSettings(body());
    key.value = '';
    setKeyVisible(false);
    await onChange();
    applyPreset(true);
  }

  function setBusy(busy) {
    const lockedOut = getState().settingsEditable === false;
    testBtn.disabled = busy || lockedOut;
    saveBtn.disabled = busy || lockedOut;
  }

  keyToggle.addEventListener('click', () => setKeyVisible(key.type === 'password'));
  sel.addEventListener('change', () => applyPreset(false));
  $('set-cancel').addEventListener('click', () => dlg.close());
  $('set-close-x').addEventListener('click', () => dlg.close());
  saveBtn.addEventListener('click', async () => {
    setBusy(true);
    try {
      await save();
      show('Saved.', 'ok');
      setTimeout(() => dlg.open && dlg.close(), 600);
    } catch (e) {
      show(e.message, 'bad');
    } finally {
      setBusy(false);
    }
  });
  testBtn.addEventListener('click', async () => {
    setBusy(true);
    show('Testing…', 'neutral');
    try {
      await save();
      const t = await testSettings();
      show(t.ok ? `Connected. The model replied in ${(t.ms / 1000).toFixed(1)} s.` : `${t.error}${t.hint ? ' ' + t.hint : ''}`, t.ok ? 'ok' : 'bad');
    } catch (e) {
      show(e.message, 'bad');
    } finally {
      setBusy(false);
    }
  });
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) dlg.close();
  });
  dlg.addEventListener('close', () => setKeyVisible(false));
  return { open };
}
