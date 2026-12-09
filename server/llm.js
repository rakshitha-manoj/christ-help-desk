/**
 * Streaming LLM client with zero dependencies (Node's built-in fetch).
 *
 *   streamChat(provider, { system, messages, signal })
 *     -> async generator yielding
 *        { type: 'token', text }
 *        { type: 'usage', inputTokens, outputTokens }
 *
 * Two wire protocols are supported:
 *   - Anthropic Messages API        (kind: 'anthropic')
 *   - OpenAI-style chat completions (kind: 'openai'; also Gemini, Groq, Ollama, ...)
 */

export class LlmError extends Error {
  constructor(message, { status = 0, hint = '', code = 'llm_error' } = {}) {
    super(message);
    this.name = 'LlmError';
    this.status = status;
    this.hint = hint;
    this.code = code;
  }
}

const ANTHROPIC_VERSION = '2023-06-01';
const MAX_OUTPUT_TOKENS = 700;

/** Parse a fetch() Response body as server-sent events. Yields { event, data } with data as a string. */
export async function* parseSse(body) {
  const decoder = new TextDecoder();
  let buf = '';
  const flush = function* (block) {
    let event = 'message';
    const data = [];
    for (const raw of block.split('\n')) {
      const line = raw.replace(/\r$/, '');
      if (!line || line.startsWith(':')) continue;
      const idx = line.indexOf(':');
      const field = idx < 0 ? line : line.slice(0, idx);
      let value = idx < 0 ? '' : line.slice(idx + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    if (data.length) yield { event, data: data.join('\n') };
  };
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    buf = buf.replace(/\r\n/g, '\n');
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      yield* flush(block);
    }
  }
  buf += decoder.decode();
  if (buf.trim()) yield* flush(buf.replace(/\r\n/g, '\n'));
}

function friendlyHttpError(status, message, provider) {
  let hint = '';
  if (status === 401 || status === 403) hint = `The ${provider.label} API key was rejected. Check it in Settings.`;
  else if (status === 404) hint = `Model "${provider.model}" or the endpoint was not found. Check the model name in Settings.`;
  else if (status === 400 && /model/i.test(message)) hint = `Check that "${provider.model}" is a valid model name for ${provider.label}.`;
  else if (status === 429) hint = 'Rate limit or quota reached. Wait a moment and try again.';
  else if (status >= 500) hint = `${provider.label} is having trouble right now. Try again shortly.`;
  return new LlmError(message || `HTTP ${status}`, { status, hint, code: `http_${status}` });
}

async function readErrorMessage(res) {
  const text = await res.text().catch(() => '');
  try {
    const j = JSON.parse(text);
    const e = Array.isArray(j) ? j[0]?.error : j.error;
    if (typeof e === 'string') return e;
    if (e?.message) return e.message;
    if (j.message) return j.message;
  } catch {
    /* not JSON */
  }
  return text.slice(0, 300) || res.statusText;
}

function networkError(err, provider) {
  if (err?.name === 'AbortError') return err;
  const code = err?.cause?.code || err?.code || '';
  if (code === 'ECONNREFUSED') {
    return new LlmError(`Could not connect to ${provider.baseUrl}`, {
      code: 'connect',
      hint: provider.id === 'ollama' ? 'Is Ollama running? Start it, then run: ollama pull ' + provider.model : 'Check the base URL in Settings.',
    });
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new LlmError(`Could not resolve ${new URL(provider.baseUrl).host}`, { code: 'dns', hint: 'Check your internet connection.' });
  }
  return new LlmError(err?.message || 'Network error', { code: 'network', hint: 'Check your internet connection and the base URL in Settings.' });
}

export async function* streamChat(provider, { system, messages, signal }) {
  if (provider.kind === 'anthropic') yield* streamAnthropic(provider, { system, messages, signal });
  else yield* streamOpenAI(provider, { system, messages, signal });
}

async function* streamAnthropic(provider, { system, messages, signal }) {
  let res;
  try {
    res = await fetch(`${provider.baseUrl}/v1/messages`, {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': provider.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify({ model: provider.model, max_tokens: MAX_OUTPUT_TOKENS, system, messages, stream: true }),
    });
  } catch (err) {
    throw networkError(err, provider);
  }
  if (!res.ok) throw friendlyHttpError(res.status, await readErrorMessage(res), provider);

  let inputTokens = 0;
  let outputTokens = 0;
  for await (const { event, data } of parseSse(res.body)) {
    let j;
    try {
      j = JSON.parse(data);
    } catch {
      continue;
    }
    const type = j.type || event;
    if (type === 'content_block_delta' && j.delta?.type === 'text_delta' && j.delta.text) {
      yield { type: 'token', text: j.delta.text };
    } else if (type === 'message_start') {
      inputTokens = j.message?.usage?.input_tokens ?? inputTokens;
      outputTokens = j.message?.usage?.output_tokens ?? outputTokens;
    } else if (type === 'message_delta') {
      outputTokens = j.usage?.output_tokens ?? outputTokens;
      inputTokens = j.usage?.input_tokens ?? inputTokens;
    } else if (type === 'error') {
      throw new LlmError(j.error?.message || 'The model returned an error', { code: j.error?.type || 'stream_error' });
    }
  }
  yield { type: 'usage', inputTokens, outputTokens };
}

async function* streamOpenAI(provider, { system, messages, signal }) {
  const headers = { 'content-type': 'application/json' };
  if (provider.apiKey) headers.authorization = `Bearer ${provider.apiKey}`;
  const body = {
    model: provider.model,
    messages: [{ role: 'system', content: system }, ...messages],
    stream: true,
  };
  if (provider.sendUsageOption) body.stream_options = { include_usage: true };

  let res;
  try {
    res = await fetch(`${provider.baseUrl}/chat/completions`, { method: 'POST', signal, headers, body: JSON.stringify(body) });
  } catch (err) {
    throw networkError(err, provider);
  }
  if (!res.ok) throw friendlyHttpError(res.status, await readErrorMessage(res), provider);

  let inputTokens = 0;
  let outputTokens = 0;
  for await (const { data } of parseSse(res.body)) {
    if (data.trim() === '[DONE]') break;
    let j;
    try {
      j = JSON.parse(data);
    } catch {
      continue;
    }
    if (j.error) throw new LlmError(j.error.message || 'The model returned an error', { code: 'stream_error' });
    const text = j.choices?.[0]?.delta?.content;
    if (typeof text === 'string' && text) yield { type: 'token', text };
    if (j.usage) {
      inputTokens = j.usage.prompt_tokens ?? inputTokens;
      outputTokens = j.usage.completion_tokens ?? outputTokens;
    }
  }
  yield { type: 'usage', inputTokens, outputTokens };
}
