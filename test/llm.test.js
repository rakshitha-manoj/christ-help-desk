import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSse } from '../server/llm.js';

async function collect(chunks) {
  async function* gen() {
    for (const c of chunks) yield Buffer.from(c);
  }
  const out = [];
  for await (const e of parseSse(gen())) out.push(e);
  return out;
}

test('parses events split across arbitrary chunk boundaries', async () => {
  const raw = 'event: a\ndata: {"x":1}\n\ndata: {"y":2}\n\ndata: [DONE]\n\n';
  for (let cut = 1; cut < raw.length; cut += 7) {
    const evs = await collect([raw.slice(0, cut), raw.slice(cut)]);
    assert.deepEqual(evs.map((e) => e.data), ['{"x":1}', '{"y":2}', '[DONE]']);
    assert.equal(evs[0].event, 'a');
  }
});

test('handles CRLF line endings, comments and multi-byte characters split mid-character', async () => {
  const bytes = Buffer.from(': keep-alive\r\n\r\nevent: t\r\ndata: {"t":"\u20b95,000"}\r\n\r\n');
  const cut = bytes.indexOf(0xe2) + 1; // inside the 3-byte rupee sign
  async function* gen() {
    yield bytes.subarray(0, cut);
    yield bytes.subarray(cut);
  }
  const out = [];
  for await (const e of parseSse(gen())) out.push(e);
  assert.equal(out.length, 1);
  assert.equal(JSON.parse(out[0].data).t, '\u20b95,000');
});

test('flushes a final event with no trailing blank line', async () => {
  const evs = await collect(['data: last']);
  assert.deepEqual(evs, [{ event: 'message', data: 'last' }]);
});
