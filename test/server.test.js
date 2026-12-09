import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../server/index.js';
import { parseSse } from '../server/llm.js';
import { startMockLlm } from '../scripts/mock-llm.js';

let mock;
const apps = [];

/** Start an app instance on a random port with the given env. */
async function launch(env = {}) {
  const app = createApp({ env: { RATE_LIMIT_PER_MIN: '1000', ...env } });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  apps.push(app);
  return { ...app, base };
}

const customEnv = (extra = {}) => ({
  LLM_PROVIDER: 'custom',
  LLM_BASE_URL: `${mock.url}/v1`,
  LLM_MODEL: 'mock',
  LLM_API_KEY: 'good-key',
  ...extra,
});

async function chat(base, body) {
  const res = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.headers.get('content-type')?.includes('text/event-stream')) return { status: res.status, json: await res.json(), events: [] };
  const events = [];
  for await (const { event, data } of parseSse(res.body)) events.push({ event, data: JSON.parse(data) });
  const of = (name) => events.filter((e) => e.event === name).map((e) => e.data);
  return {
    status: res.status,
    events,
    text: of('token').map((t) => t.text).join(''),
    retrieval: of('retrieval')[0],
    prompt: of('prompt')[0],
    done: of('done')[0],
    error: of('error')[0],
  };
}

before(async () => {
  mock = await startMockLlm();
});
after(async () => {
  for (const a of apps) a.server.closeAllConnections?.();
  await Promise.all(apps.map((a) => new Promise((r) => a.server.close(r))));
  mock.server.closeAllConnections?.();
  await mock.close();
});

// ------------------------------------------------------------------ status

test('status describes handbook, modes and LLM, and never leaks the API key', async () => {
  const app = await launch(customEnv({ LLM_API_KEY: 'super-secret-key-123' }));
  const raw = await (await fetch(`${app.base}/api/status`)).text();
  assert.ok(!raw.includes('super-secret-key-123'));
  const s = JSON.parse(raw);
  assert.equal(s.llm.configured, true);
  assert.equal(s.llm.hasKey, true);
  assert.equal(s.handbook.chunks > 100, true);
  assert.deepEqual(Object.keys(s.modes), ['llm', 'rag', 'llm_rag']);
  assert.ok(s.suggestions.length >= 6);
  assert.ok(s.presets.some((p) => p.id === 'anthropic'));
});

test('without any key the LLM is reported as not configured', async () => {
  const app = await launch({});
  const s = await (await fetch(`${app.base}/api/status`)).json();
  assert.equal(s.llm.configured, false);
  assert.equal(s.llm.hasKey, false);
});

test('provider is auto-detected from whichever API key is present', async () => {
  const g = await launch({ GEMINI_API_KEY: 'x' });
  assert.equal((await (await fetch(`${g.base}/api/status`)).json()).llm.provider, 'gemini');
  const q = await launch({ GROQ_API_KEY: 'x' });
  assert.equal((await (await fetch(`${q.base}/api/status`)).json()).llm.provider, 'groq');
});

// ------------------------------------------------------------------ search

test('GET /api/search returns passages', async () => {
  const app = await launch();
  const j = await (await fetch(`${app.base}/api/search?q=${encodeURIComponent('library timings')}&k=3`)).json();
  assert.equal(j.results.length, 3);
  assert.match(j.results[0].text, /Monday-Saturday/);
  assert.equal((await fetch(`${app.base}/api/search`)).status, 400);
});

// -------------------------------------------------------------------- modes

test('RAG only: retrieval + prompt + done, no model call, works with no LLM configured', async () => {
  const app = await launch({});
  const before = mock.requests.length;
  const r = await chat(app.base, { mode: 'rag', message: 'What are the library timings?' });
  assert.equal(r.status, 200);
  assert.ok(r.retrieval.results.length > 0);
  assert.match(r.retrieval.results[0].text, /Monday-Saturday/);
  assert.equal(r.text, '');
  assert.equal(r.done.model, null);
  assert.equal(r.done.grounding.figures, null);
  assert.ok(r.done.metrics.totalMs >= 0 && r.done.metrics.words > 20);
  assert.equal(mock.requests.length, before, 'no LLM request was made');
});

test('LLM only: model gets the question and NO handbook text', async () => {
  const app = await launch(customEnv());
  const r = await chat(app.base, { mode: 'llm', message: 'What is the minimum attendance for exams?' });
  assert.equal(r.error, undefined);
  assert.equal(r.retrieval, undefined, 'no retrieval event');
  assert.match(r.text, /mock model/);
  const sent = mock.requests.at(-1).body;
  assert.equal(sent.stream, true);
  assert.equal(sent.model, 'mock');
  assert.equal(sent.messages[0].role, 'system');
  assert.equal(sent.messages.at(-1).content, 'What is the minimum attendance for exams?');
  assert.ok(!JSON.stringify(sent).includes('Handbook excerpts'));
  assert.equal(r.done.model, 'Custom (OpenAI-compatible) \u00b7 mock');
  // The mock's answer says "75%" which is not the handbook's rule
  assert.equal(r.done.grounding.citations, null);
  assert.ok(r.done.grounding.figures.total >= 1);
});

test('LLM + RAG: excerpts with page numbers are injected, citations are verified', async () => {
  const app = await launch(customEnv());
  const r = await chat(app.base, { mode: 'llm_rag', message: 'What is the minimum attendance required for end semester exams?' });
  assert.equal(r.error, undefined);
  assert.ok(r.retrieval.results.length > 0);
  const user = mock.requests.at(-1).body.messages.at(-1).content;
  assert.match(user, /^Handbook excerpts:/);
  assert.match(user, /\[Excerpt 1 \u00b7 p\.\d+/);
  assert.match(user, /Student question: What is the minimum attendance/);
  assert.match(mock.requests.at(-1).body.messages[0].content, /ONLY the handbook excerpts/);
  assert.match(r.text, /85%/);
  const g = r.done.grounding;
  assert.deepEqual(g.citations.invalid, []);
  assert.ok(g.citations.valid.length >= 1);
  assert.equal(g.figures.found, g.figures.total, '85% exists in the handbook');
  assert.ok(r.prompt.messages.at(-1).content.includes('Handbook excerpts'), 'prompt event shows what was sent');
});

test('LLM + RAG: a citation to a page that was not retrieved is flagged', async () => {
  const app = await launch(customEnv());
  const r = await chat(app.base, { mode: 'llm_rag', message: 'INVALIDCITE attendance for end semester exam' });
  assert.deepEqual(r.done.grounding.citations.invalid, [999]);
});

test('unrelated question: LLM+RAG tells the model that no close match was found', async () => {
  const app = await launch(customEnv());
  const r = await chat(app.base, { mode: 'llm_rag', message: 'How do I make biryani?' });
  assert.equal(r.retrieval.relevant, false);
  assert.match(mock.requests.at(-1).body.messages.at(-1).content, /no closely matching excerpts/);
});

test('follow-up questions: history is forwarded and short follow-ups reuse the previous question for search', async () => {
  const app = await launch(customEnv());
  const r = await chat(app.base, {
    mode: 'llm_rag',
    message: 'and for PG?',
    history: [
      { role: 'user', content: 'What is the minimum attendance for end semester exams?' },
      { role: 'assistant', content: 'You need 85% [p.52].' },
    ],
  });
  assert.match(r.retrieval.searchedFor, /minimum attendance.*and for PG/);
  const msgs = mock.requests.at(-1).body.messages;
  assert.deepEqual(msgs.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
});

test('malformed history is cleaned instead of breaking the provider call', async () => {
  const app = await launch(customEnv());
  await chat(app.base, {
    mode: 'llm',
    message: 'hello there',
    history: [{ role: 'assistant', content: 'orphan' }, { role: 'user', content: 'q1' }, { role: 'user', content: 'dup' }, { role: 'assistant', content: 'a1' }, { role: 'user', content: 'dangling' }],
  });
  const roles = mock.requests.at(-1).body.messages.map((m) => m.role);
  assert.deepEqual(roles, ['system', 'user', 'assistant', 'user']);
});

// ---------------------------------------------------------------- anthropic

test('Anthropic protocol: headers, body shape, streaming and usage', async () => {
  const app = await launch({ LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-test', LLM_BASE_URL: mock.url, LLM_MODEL: 'claude-mock' });
  const r = await chat(app.base, { mode: 'llm_rag', message: 'What is the minimum attendance required for end semester exams?' });
  assert.equal(r.error, undefined);
  assert.match(r.text, /85%/);
  const req = mock.requests.at(-1);
  assert.equal(req.url, '/v1/messages');
  assert.equal(req.headers['x-api-key'], 'sk-ant-test');
  assert.equal(req.headers['anthropic-version'], '2023-06-01');
  assert.equal(req.body.model, 'claude-mock');
  assert.equal(typeof req.body.system, 'string');
  assert.ok(req.body.max_tokens > 0);
  assert.equal(req.body.stream, true);
  assert.ok(req.body.messages.every((m) => m.role !== 'system'), 'system prompt is a top-level field');
  assert.equal(r.done.metrics.inputTokens, 123);
  assert.ok(r.done.metrics.outputTokens > 5);
  assert.match(r.done.model, /Anthropic Claude/);
});

// ------------------------------------------------------------------- errors

test('no LLM configured: clear error event with guidance; server stays healthy', async () => {
  const app = await launch({});
  const r = await chat(app.base, { mode: 'llm', message: 'hello' });
  assert.equal(r.error.code, 'not_configured');
  assert.match(r.error.hint, /Settings/);
  assert.equal(r.text, '');
  assert.equal((await fetch(`${app.base}/api/status`)).status, 200);
});

test('bad key, missing model and rate limit produce friendly errors', async () => {
  const bad = await launch(customEnv({ LLM_API_KEY: 'bad-key' }));
  const a = await chat(bad.base, { mode: 'llm', message: 'hi there' });
  assert.equal(a.error.status, 401);
  assert.match(a.error.hint, /API key was rejected/);
  assert.match(a.error.message, /Incorrect API key/);

  const nomodel = await launch(customEnv({ LLM_MODEL: 'missing-model' }));
  const b = await chat(nomodel.base, { mode: 'llm_rag', message: 'library timings' });
  assert.equal(b.error.status, 404);
  assert.match(b.error.hint, /model/i);
  assert.ok(b.retrieval, 'retrieval still shown even when the model fails');

  const rl = await launch(customEnv({ LLM_MODEL: 'rate-limited' }));
  const c = await chat(rl.base, { mode: 'llm', message: 'hi there' });
  assert.equal(c.error.status, 429);
});

test('unreachable endpoint gives a connection error, not a crash', async () => {
  const app = await launch({ LLM_PROVIDER: 'ollama' });
  // a port that was just open and is now guaranteed closed
  const tmp = http.createServer();
  await new Promise((r) => tmp.listen(0, '127.0.0.1', r));
  const closedPort = tmp.address().port;
  await new Promise((r) => tmp.close(r));
  app.llmConfig.update({ provider: 'ollama', baseUrl: `http://127.0.0.1:${closedPort}/v1`, model: 'llama3.2' });
  const r = await chat(app.base, { mode: 'llm', message: 'hi there' });
  assert.equal(r.error.code, 'connect');
  assert.match(r.error.hint, /Ollama/);
});

test('slow model: request times out cleanly', async () => {
  const app = await launch(customEnv({ LLM_TIMEOUT_MS: '600' }));
  const r = await chat(app.base, { mode: 'llm', message: 'SLOWTEST please' });
  assert.equal(r.error.code, 'timeout');
});

test('client disconnect mid-stream does not crash the server', async () => {
  const app = await launch(customEnv());
  const ac = new AbortController();
  const res = await fetch(`${app.base}/api/chat`, { method: 'POST', signal: ac.signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'llm', message: 'SLOWTEST please' }) });
  const reader = res.body.getReader();
  await reader.read();
  ac.abort();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await fetch(`${app.base}/api/status`)).status, 200);
});

test('input validation', async () => {
  const app = await launch(customEnv());
  assert.equal((await chat(app.base, { mode: 'nope', message: 'x' })).status, 400);
  assert.equal((await chat(app.base, { mode: 'llm', message: '   ' })).status, 400);
  assert.equal((await chat(app.base, { mode: 'llm', message: 'x'.repeat(1501) })).status, 400);
  const bad = await fetch(`${app.base}/api/chat`, { method: 'POST', body: '{not json' });
  assert.equal(bad.status, 400);
  assert.equal((await fetch(`${app.base}/api/chat`)).status, 404, 'GET on a POST-only endpoint');
});

test('rate limiting', async () => {
  const app = await launch({ RATE_LIMIT_PER_MIN: '3' });
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await chat(app.base, { mode: 'rag', message: 'library timings' })).status);
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
});

// ----------------------------------------------------------------- settings

test('settings: switch provider at runtime, test the connection, key never echoed', async () => {
  const app = await launch({});
  let r = await fetch(`${app.base}/api/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'custom', baseUrl: `${mock.url}/v1`, model: 'mock', apiKey: 'runtime-secret-xyz' }),
  });
  const raw = await r.text();
  assert.equal(r.status, 200);
  assert.ok(!raw.includes('runtime-secret-xyz'));
  assert.equal(JSON.parse(raw).llm.configured, true);

  r = await fetch(`${app.base}/api/settings/test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const t = await r.json();
  assert.equal(t.ok, true);
  assert.ok(t.sample.length > 0, 'got a sample of the reply');
  assert.ok(t.ms >= 0);
  assert.equal(mock.requests.at(-1).key, 'runtime-secret-xyz');

  const c = await chat(app.base, { mode: 'llm', message: 'hello again' });
  assert.equal(c.error, undefined);
});

test('settings: keeps the previous key when the key field is left blank', async () => {
  const app = await launch({});
  const post = (b) => fetch(`${app.base}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  await post({ provider: 'custom', baseUrl: `${mock.url}/v1`, model: 'mock', apiKey: 'first-key' });
  await post({ provider: 'custom', baseUrl: `${mock.url}/v1`, model: 'mock-2', apiKey: '' });
  await chat(app.base, { mode: 'llm', message: 'hello again' });
  const last = mock.requests.at(-1);
  assert.equal(last.key, 'first-key');
  assert.equal(last.body.model, 'mock-2');
});

test('settings: test endpoint reports failures with a hint', async () => {
  const app = await launch({});
  await fetch(`${app.base}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'custom', baseUrl: `${mock.url}/v1`, model: 'mock', apiKey: 'bad-key' }) });
  const t = await (await fetch(`${app.base}/api/settings/test`, { method: 'POST', body: '{}' })).json();
  assert.equal(t.ok, false);
  assert.match(t.hint, /rejected/);
});

test('settings: unknown provider rejected; proxied requests and disabled mode are refused', async () => {
  const app = await launch({});
  const post = (b, headers = {}) => fetch(`${app.base}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(b) });
  assert.equal((await post({ provider: 'nope' })).status, 400);
  assert.equal((await post({ provider: 'groq', apiKey: 'k' }, { 'x-forwarded-for': '1.2.3.4' })).status, 403);
  const locked = await launch({ DISABLE_SETTINGS: 'true' });
  const r = await fetch(`${locked.base}/api/settings`, { method: 'POST', body: JSON.stringify({ provider: 'groq' }) });
  assert.equal(r.status, 403);
});

// ------------------------------------------------------------------- static

test('serves the web app and blocks path traversal', async () => {
  const app = await launch();
  const home = await fetch(`${app.base}/`);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type'), /text\/html/);
  assert.match(await home.text(), /Student Help Desk/);
  assert.equal((await fetch(`${app.base}/js/main.js`)).status, 200);
  assert.equal((await fetch(`${app.base}/css/styles.css`)).status, 200);
  assert.ok([403, 404].includes((await fetch(`${app.base}/..%2fpackage.json`)).status));
  assert.ok([403, 404].includes((await fetch(`${app.base}/%2e%2e/%2e%2e/etc/passwd`)).status));
  assert.equal((await fetch(`${app.base}/nope.html`)).status, 404);
});
