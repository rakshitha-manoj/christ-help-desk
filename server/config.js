/**
 * Configuration: .env loading, provider presets and runtime (in-memory) settings.
 * API keys are only ever held in memory / environment and are never sent to the browser.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Minimal .env parser (no dependency). Real environment variables win. */
export function loadEnvFile(file = path.join(ROOT, '.env')) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

/**
 * Provider presets. `kind` selects the wire protocol:
 *   anthropic  Anthropic Messages API
 *   openai     OpenAI-style /chat/completions (OpenAI, Gemini, Groq, Ollama, and many others)
 * Model names change often; check the provider's docs and override in Settings or .env.
 */
export const PRESETS = {
  anthropic: {
    label: 'Anthropic Claude',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-haiku-5-5',
    keyEnv: ['ANTHROPIC_API_KEY'],
    needsKey: true,
    keyUrl: 'https://console.anthropic.com/settings/keys',
  },
  gemini: {
    label: 'Google Gemini',
    kind: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-3.8-flash',
    keyEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    needsKey: true,
    keyUrl: 'https://aistudio.google.com/apikey',
    note: 'Has a free tier.',
  },
  groq: {
    label: 'Groq (Llama)',
    kind: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
    keyEnv: ['GROQ_API_KEY'],
    needsKey: true,
    keyUrl: 'https://console.groq.com/keys',
    note: 'Has a free tier.',
  },
  openai: {
    label: 'OpenAI',
    kind: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    keyEnv: ['OPENAI_API_KEY'],
    needsKey: true,
    keyUrl: 'https://platform.openai.com/api-keys',
    sendUsageOption: true,
  },
  ollama: {
    label: 'Ollama (local)',
    kind: 'openai',
    baseUrl: 'http://localhost:11434/v1',
    model: 'llama3.2',
    keyEnv: [],
    needsKey: false,
    keyUrl: 'https://ollama.com/download',
    note: 'Runs on your own machine, no key needed.',
  },
  custom: {
    label: 'Custom (OpenAI-compatible)',
    kind: 'openai',
    baseUrl: '',
    model: '',
    keyEnv: ['LLM_API_KEY'],
    needsKey: false,
    keyUrl: '',
  },
};

const AUTODETECT_ORDER = ['anthropic', 'gemini', 'groq', 'openai'];

const num = (v, d) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);

export function readSettings(env = process.env) {
  return {
    port: num(env.PORT, 3000),
    host: env.HOST || '0.0.0.0',
    topK: Math.min(8, Math.max(1, num(env.TOP_K, 4))),
    rateLimitPerMin: num(env.RATE_LIMIT_PER_MIN, 40),
    disableSettings: /^(1|true|yes)$/i.test(env.DISABLE_SETTINGS || ''),
    requestTimeoutMs: num(env.LLM_TIMEOUT_MS, 60000),
  };
}

/** Holds the active LLM configuration. Starts from environment, can be changed at runtime. */
export class LlmConfig {
  constructor(env = process.env) {
    this.env = env;
    this.session = {}; // runtime overrides: { provider, model, baseUrl, apiKey }
    this.initialProvider = this.detectProvider();
  }

  detectProvider() {
    const explicit = (this.env.LLM_PROVIDER || '').toLowerCase().trim();
    if (explicit && PRESETS[explicit]) return explicit;
    for (const id of AUTODETECT_ORDER) {
      if (PRESETS[id].keyEnv.some((k) => this.env[k])) return id;
    }
    if (this.env.LLM_BASE_URL) return 'custom';
    return explicit && PRESETS[explicit] ? explicit : 'anthropic';
  }

  get providerId() {
    return this.session.provider || this.initialProvider;
  }

  /** Fully resolved connection details (includes the key: server-side use only). */
  resolve() {
    const id = this.providerId;
    const p = PRESETS[id];
    const fromSession = this.session.provider === id; // only reuse session overrides for the provider they were set for
    const envKey = p.keyEnv.map((k) => this.env[k]).find(Boolean) || (id === 'custom' ? this.env.LLM_API_KEY : '') || '';
    const apiKey = (fromSession && this.session.apiKey) || envKey;
    const model = (fromSession && this.session.model) || (id === this.initialProvider && this.env.LLM_MODEL) || p.model;
    const baseUrl = ((fromSession && this.session.baseUrl) || (id === this.initialProvider && this.env.LLM_BASE_URL) || p.baseUrl || '').replace(/\/+$/, '');
    const configured = !!model && !!baseUrl && (!p.needsKey || !!apiKey);
    return {
      id,
      label: p.label,
      kind: p.kind,
      baseUrl,
      model,
      apiKey,
      configured,
      needsKey: p.needsKey,
      sendUsageOption: !!p.sendUsageOption,
      keySource: fromSession && this.session.apiKey ? 'session' : envKey ? 'env' : 'none',
    };
  }

  /** Safe summary for the browser. */
  publicStatus() {
    const r = this.resolve();
    return {
      configured: r.configured,
      provider: r.id,
      providerLabel: r.label,
      model: r.model,
      baseUrl: r.baseUrl,
      needsKey: r.needsKey,
      hasKey: !!r.apiKey,
      keySource: r.keySource,
    };
  }

  publicPresets() {
    return Object.entries(PRESETS).map(([id, p]) => ({
      id,
      label: p.label,
      defaultModel: p.model,
      defaultBaseUrl: p.baseUrl,
      needsKey: p.needsKey,
      keyUrl: p.keyUrl,
      note: p.note || '',
    }));
  }

  update({ provider, model, baseUrl, apiKey }) {
    if (!PRESETS[provider]) throw new Error(`Unknown provider "${provider}"`);
    const prev = this.session.provider === provider ? this.session : {};
    this.session = {
      provider,
      model: typeof model === 'string' ? model.trim() : prev.model,
      baseUrl: typeof baseUrl === 'string' ? baseUrl.trim() : prev.baseUrl,
      // empty string = keep what we already have
      apiKey: typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : prev.apiKey,
    };
  }
}
