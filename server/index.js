/**
 * CHRIST University Student Help Desk: demo server.
 * Zero runtime dependencies (Node 20+).
 *
 *   GET  /api/status          app, handbook and LLM status
 *   GET  /api/search?q=&k=    retrieval only
 *   POST /api/chat            Server-Sent Events stream for one of: llm | rag | llm_rag
 *   POST /api/settings        change LLM provider/model/key at runtime (localhost only)
 *   POST /api/settings/test   one tiny LLM call to verify the connection (localhost only)
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ROOT, loadEnvFile, readSettings, LlmConfig } from './config.js';
import { Retriever, tokenize } from './rag.js';
import { streamChat, LlmError } from './llm.js';
import { MODES, MODE_INFO, buildMessages, retrievalQuery } from './prompts.js';
import { figureIndex, checkFigures, checkCitations, wordCount } from './grounding.js';

const PUBLIC_DIR = path.join(ROOT, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

/** Suggested questions: each one shows a different behaviour. Answers verified against the handbook text. */
export const SUGGESTIONS = [
  { q: 'What is the minimum attendance I need to sit for the end semester exams?', tag: 'A specific rule with a number' },
  { q: 'How many chances do I get to repeat a mid semester exam?', tag: 'Depends on programme length' },
  { q: 'Can I wear jeans to campus?', tag: 'Dress code' },
  { q: 'Who is eligible for the merit scholarship?', tag: 'Eligibility criteria' },
  { q: 'What are the library timings?', tag: 'Timings and contacts' },
  { q: 'What is the maximum number of CIA repeat courses I can register for at a time?', tag: 'Fine print' },
  { q: 'Who is the Vice-Chancellor of CHRIST University?', tag: 'Not in the handbook' },
  { q: 'What is the capital of France?', tag: 'Off topic' },
];

export function createApp({ env = process.env, dataFile = path.join(ROOT, 'data', 'chunks.json') } = {}) {
  const settings = readSettings(env);
  const llmConfig = new LlmConfig(env);
  const data = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  const retriever = new Retriever(data);
  const handbookFigures = figureIndex(retriever.fullText);

  // ------------------------------------------------------------ small helpers
  const hits = new Map(); // ip -> [timestamps]
  function rateLimited(ip) {
    const now = Date.now();
    const arr = (hits.get(ip) || []).filter((t) => now - t < 60_000);
    arr.push(now);
    hits.set(ip, arr);
    if (hits.size > 5000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > 60_000) hits.delete(k);
    return arr.length > settings.rateLimitPerMin;
  }

  const clientIp = (req) => req.socket.remoteAddress || 'unknown';

  function isLocalRequest(req) {
    const a = req.socket.remoteAddress || '';
    const loopback = a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
    // behind a reverse proxy every request looks local; forwarded headers give that away
    return loopback && !req.headers['x-forwarded-for'] && !req.headers['x-real-ip'] && !req.headers.forwarded;
  }

  function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': MIME['.json'], 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  }

  async function readJson(req, limit = 64 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > limit) throw Object.assign(new Error('Request body too large'), { status: 413 });
      chunks.push(c);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      throw Object.assign(new Error('Invalid JSON'), { status: 400 });
    }
  }

  function sanitizeHistory(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const m of raw.slice(-8)) {
      if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string' || !m.content.trim()) continue;
      const expected = out.length % 2 === 0 ? 'user' : 'assistant';
      if (m.role !== expected) continue;
      out.push({ role: m.role, content: m.content.slice(0, 4000) });
    }
    if (out.length && out[out.length - 1].role === 'user') out.pop(); // must end on an assistant turn
    return out;
  }

  // ---------------------------------------------------------------- handlers
  function status() {
    return {
      app: 'CHRIST University Student Help Desk',
      modes: MODE_INFO,
      topK: settings.topK,
      llm: llmConfig.publicStatus(),
      presets: llmConfig.publicPresets(),
      settingsEditable: !settings.disableSettings,
      handbook: retriever.info(),
      suggestions: SUGGESTIONS,
    };
  }

  async function handleChat(req, res) {
    let body;
    try {
      body = await readJson(req);
    } catch (e) {
      return sendJson(res, e.status || 400, { error: e.message });
    }
    const mode = body.mode;
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!MODES.includes(mode)) return sendJson(res, 400, { error: `mode must be one of ${MODES.join(', ')}` });
    if (!message) return sendJson(res, 400, { error: 'message is required' });
    if (message.length > 1500) return sendJson(res, 400, { error: 'message is too long (max 1500 characters)' });
    const history = sanitizeHistory(body.history);

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (event, data) => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const controller = new AbortController();
    res.on('close', () => controller.abort());
    const timeout = setTimeout(() => controller.abort(new Error('timeout')), settings.requestTimeoutMs);

    const t0 = performance.now();
    const ms = () => Math.round(performance.now() - t0);
    try {
      // 1. Retrieval (RAG and LLM+RAG)
      let retrieval = null;
      if (mode !== 'llm') {
        const q = retrievalQuery(message, history, (s) => tokenize(s).length);
        retrieval = retriever.search(q, { k: settings.topK });
        send('retrieval', { ...retrieval, searchedFor: q });
      }

      // 2. Prompt (shown in the UI so people can see exactly what the model receives)
      const prompt = buildMessages(mode, message, history, retrieval);
      send('prompt', { mode, system: mode === 'rag' ? null : prompt.system, messages: mode === 'rag' ? [] : prompt.messages });

      // 3a. RAG only: no model. The passages are the answer.
      if (mode === 'rag') {
        const text = retrieval.results.map((r) => r.text).join('\n');
        send('done', {
          mode,
          metrics: { ttftMs: ms(), totalMs: ms(), words: wordCount(text), retrievalMs: retrieval.ms },
          grounding: { citations: null, figures: null },
          model: null,
        });
        return;
      }

      // 3b. LLM / LLM+RAG
      const provider = llmConfig.resolve();
      if (!provider.configured) {
        throw new LlmError('No language model is configured yet.', {
          code: 'not_configured',
          hint: provider.needsKey
            ? `Open Settings and add an API key for ${provider.label} (or copy .env.example to .env). The RAG only tab works without one.`
            : 'Open Settings and check the model and base URL.',
        });
      }
      let answer = '';
      let ttft = null;
      let usage = null;
      for await (const ev of streamChat(provider, { system: prompt.system, messages: prompt.messages, signal: controller.signal })) {
        if (ev.type === 'token') {
          if (ttft === null) ttft = ms();
          answer += ev.text;
          send('token', { text: ev.text });
        } else if (ev.type === 'usage') usage = ev;
      }
      if (!answer.trim()) throw new LlmError('The model returned an empty response.', { code: 'empty', hint: 'Try again, or check the model name in Settings.' });

      const grounding = {
        citations: mode === 'llm_rag' ? checkCitations(answer, retrieval) : null,
        figures: checkFigures(answer, handbookFigures),
      };
      send('done', {
        mode,
        metrics: {
          ttftMs: ttft ?? ms(),
          totalMs: ms(),
          words: wordCount(answer),
          retrievalMs: retrieval?.ms ?? null,
          inputTokens: usage?.inputTokens || null,
          outputTokens: usage?.outputTokens || null,
        },
        grounding,
        model: `${provider.label} \u00b7 ${provider.model}`,
      });
    } catch (err) {
      if (controller.signal.aborted && res.writableEnded) return;
      let e = err;
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        if (res.destroyed) return; // client went away
        e = new LlmError('The model took too long to respond.', { code: 'timeout', hint: 'Try again, or pick a faster model in Settings.' });
      }
      if (!(e instanceof LlmError)) {
        console.error('[chat] unexpected error:', e);
        e = new LlmError('Something went wrong on the server.', { code: 'internal' });
      }
      send('error', { message: e.message, hint: e.hint, code: e.code, status: e.status });
    } finally {
      clearTimeout(timeout);
      res.end();
    }
  }

  async function handleSettings(req, res, test = false) {
    if (settings.disableSettings) return sendJson(res, 403, { error: 'Settings are disabled on this server.' });
    if (!isLocalRequest(req)) return sendJson(res, 403, { error: 'Settings can only be changed from the machine the server runs on.' });
    let body;
    try {
      body = await readJson(req);
    } catch (e) {
      return sendJson(res, e.status || 400, { error: e.message });
    }
    if (!test) {
      try {
        llmConfig.update(body);
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }
      return sendJson(res, 200, { llm: llmConfig.publicStatus() });
    }
    // test connection with the current settings
    const provider = llmConfig.resolve();
    if (!provider.configured) {
      return sendJson(res, 200, { ok: false, error: 'Not configured', hint: provider.needsKey ? 'Add an API key first.' : 'Add a model and base URL first.' });
    }
    const t0 = performance.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 20_000);
    try {
      let text = '';
      for await (const ev of streamChat(provider, { system: 'Reply with the single word: ready', messages: [{ role: 'user', content: 'ping' }], signal: ac.signal })) {
        if (ev.type === 'token') text += ev.text;
      }
      return sendJson(res, 200, { ok: true, ms: Math.round(performance.now() - t0), sample: text.trim().slice(0, 40), llm: llmConfig.publicStatus() });
    } catch (err) {
      const e = err?.name === 'AbortError' ? new LlmError('Timed out after 20 seconds', { hint: 'Check the base URL and your connection.' }) : err;
      return sendJson(res, 200, { ok: false, error: e.message, hint: e.hint || '' });
    } finally {
      clearTimeout(timer);
    }
  }

  function serveStatic(req, res, pathname) {
    let rel = decodeURIComponent(pathname);
    if (rel === '/') rel = '/index.html';
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
        return;
      }
      res.writeHead(200, {
        'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'content-length': st.size,
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const { pathname } = url;

      if (pathname === '/api/status' && req.method === 'GET') return sendJson(res, 200, status());

      if (pathname === '/api/search' && req.method === 'GET') {
        const q = (url.searchParams.get('q') || '').trim();
        if (!q) return sendJson(res, 400, { error: 'q is required' });
        const k = Math.min(10, Math.max(1, parseInt(url.searchParams.get('k') || String(settings.topK), 10) || settings.topK));
        return sendJson(res, 200, retriever.search(q.slice(0, 500), { k }));
      }

      if (pathname === '/api/chat' && req.method === 'POST') {
        if (rateLimited(clientIp(req))) return sendJson(res, 429, { error: 'Too many requests. Please wait a minute.' });
        return await handleChat(req, res);
      }

      if (pathname === '/api/settings' && req.method === 'POST') return await handleSettings(req, res, false);
      if (pathname === '/api/settings/test' && req.method === 'POST') {
        if (rateLimited(clientIp(req))) return sendJson(res, 429, { error: 'Too many requests. Please wait a minute.' });
        return await handleSettings(req, res, true);
      }

      if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Unknown endpoint' });
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Method not allowed' });
      return serveStatic(req, res, pathname);
    } catch (err) {
      console.error('[server] error:', err);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
      else res.end();
    }
  });

  return { server, settings, llmConfig, retriever };
}

// Run directly: `node server/index.js`
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  loadEnvFile();
  const { server, settings, llmConfig, retriever } = createApp();
  server.listen(settings.port, settings.host, () => {
    const llm = llmConfig.publicStatus();
    const shownHost = settings.host === '0.0.0.0' ? 'localhost' : settings.host;
    console.log('\n  CHRIST University Student Help Desk');
    console.log(`  \u2192 http://${shownHost}:${settings.port}\n`);
    console.log(`  Handbook : ${retriever.info().source} (${retriever.N} passages indexed)`);
    console.log(`  LLM      : ${llm.configured ? `${llm.providerLabel} \u00b7 ${llm.model}` : `not configured (${llm.providerLabel} selected, no API key). RAG only works; add a key in Settings or .env`}\n`);
  });
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${settings.port} is already in use. Set PORT=<another port> and retry.` : e);
    process.exit(1);
  });
}
