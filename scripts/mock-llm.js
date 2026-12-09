/**
 * A tiny fake LLM API for tests and offline UI development.
 * Speaks both the Anthropic Messages protocol and the OpenAI chat-completions protocol,
 * with streaming. The "answers" are canned: this verifies the app's plumbing, NOT model quality.
 *
 *   node scripts/mock-llm.js            # listens on :4010
 *   then in the app: Settings -> Custom, base URL http://localhost:4010/v1, model "mock"
 *
 * Magic values for testing:
 *   key "bad-key"          -> 401        model "missing-model" -> 404       model "rate-limited" -> 429
 *   question has SLOWTEST  -> very slow stream (for abort / timeout tests)
 *   question has INVALIDCITE -> cites a page that was not retrieved
 */
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function cannedAnswer(messages) {
  const last = String(messages.at(-1)?.content || '');
  if (last.includes('Handbook excerpts:')) {
    const m = last.match(/\[Excerpt 1 \u00b7 p\.(\d+)/);
    const page = last.includes('INVALIDCITE') ? 999 : m ? m[1] : '1';
    return `According to the handbook, you must secure at least 85% aggregate attendance to be eligible for the end semester examination [p.${page}]. This answer comes from the mock model.`;
  }
  return 'Most universities require at least 75% attendance and charge a late fee of about \u20b95,000. This answer comes from the mock model.';
}

export async function startMockLlm(port = 0) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    } catch {
      /* ignore */
    }
    const isAnthropic = req.url.startsWith('/v1/messages');
    const isOpenAI = req.url.endsWith('/chat/completions');
    if (req.method !== 'POST' || (!isAnthropic && !isOpenAI)) {
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }
    const key = isAnthropic ? req.headers['x-api-key'] : String(req.headers.authorization || '').replace(/^Bearer\s+/, '');
    requests.push({ url: req.url, headers: req.headers, body, key });

    const fail = (status, message) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(isAnthropic ? { type: 'error', error: { type: 'api_error', message } } : { error: { message } }));
    };
    if (key === 'bad-key') return fail(401, 'Incorrect API key provided');
    if (body.model === 'missing-model') return fail(404, `The model \`${body.model}\` does not exist`);
    if (body.model === 'rate-limited') return fail(429, 'Rate limit reached');

    const messages = body.messages || [];
    const text = cannedAnswer(messages);
    const slow = String(messages.at(-1)?.content || '').includes('SLOWTEST');
    const words = text.split(/(?<= )/);

    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const ev = (event, data) => res.write(`${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
    let closed = false;
    res.on('close', () => (closed = true));

    if (isAnthropic) {
      ev('message_start', { type: 'message_start', message: { id: 'msg_mock', role: 'assistant', content: [], usage: { input_tokens: 123, output_tokens: 1 } } });
      ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      ev('ping', { type: 'ping' });
      for (const w of words) {
        if (closed) return;
        await sleep(slow ? 400 : 8);
        ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: w } });
      }
      ev('content_block_stop', { type: 'content_block_stop', index: 0 });
      ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: words.length } });
      ev('message_stop', { type: 'message_stop' });
    } else {
      ev('', { choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] });
      for (const w of words) {
        if (closed) return;
        await sleep(slow ? 400 : 8);
        ev('', { choices: [{ index: 0, delta: { content: w } }] });
      }
      ev('', { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      if (body.stream_options?.include_usage) ev('', { choices: [], usage: { prompt_tokens: 123, completion_tokens: words.length } });
      ev('', '[DONE]');
    }
    res.end();
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const { port: actual } = server.address();
  return { server, port: actual, url: `http://127.0.0.1:${actual}`, requests, close: () => new Promise((r) => server.close(r)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const m = await startMockLlm(4010);
  console.log(`Mock LLM listening on ${m.url}  (OpenAI: ${m.url}/v1/chat/completions, Anthropic: ${m.url}/v1/messages)`);
}
