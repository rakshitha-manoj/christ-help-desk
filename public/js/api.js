// Thin client for the help desk server.
export async function getStatus() {
  const r = await fetch('/api/status');
  if (!r.ok) throw new Error(`Server returned ${r.status}`);
  return r.json();
}

async function postJson(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Server returned ${r.status}`);
  return j;
}
export const saveSettings = (s) => postJson('/api/settings', s);
export const testSettings = () => postJson('/api/settings/test', {});

/**
 * Stream one chat request. `on` may define: retrieval, prompt, token, done, error.
 * Resolves when the stream ends; rejects only with AbortError (when the caller cancels).
 */
export async function streamChat({ mode, message, history = [], signal, on = {} }) {
  let finished = false;
  const fail = (e) => {
    if (finished) return;
    finished = true;
    on.error?.(e);
  };
  let res;
  try {
    res = await fetch('/api/chat', {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode, message, history }),
    });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    return fail({ message: 'Could not reach the help desk server.', hint: 'Is it still running? Check the terminal where you started it.', code: 'network' });
  }
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    return fail({ message: j.error || `Server returned ${res.status}`, hint: res.status === 429 ? 'Wait a minute, then try again.' : '', code: `http_${res.status}` });
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const handle = (block) => {
    let event = 'message';
    const data = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (!data.length) return;
    let payload;
    try {
      payload = JSON.parse(data.join('\n'));
    } catch {
      return;
    }
    if (event === 'done' || event === 'error') finished = true;
    on[event]?.(payload);
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        handle(buf.slice(0, i));
        buf = buf.slice(i + 2);
      }
    }
    if (buf.trim()) handle(buf);
  } catch (e) {
    if (e.name === 'AbortError') throw e;
  }
  fail({ message: 'The connection closed before the answer finished.', hint: 'Try again.', code: 'truncated' });
}
