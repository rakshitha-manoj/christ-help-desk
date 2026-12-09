/**
 * Prompts for the three chatbots.
 *
 * LLM only     : the model gets the question and nothing else.
 * RAG only     : no model at all; the handbook passages themselves are the answer.
 * LLM + RAG    : the model gets the question PLUS retrieved handbook passages and
 *                is told to answer only from them and cite page numbers.
 */

export const MODES = ['llm', 'rag', 'llm_rag'];

export const MODE_INFO = {
  llm: {
    label: 'LLM only',
    short: 'The model answers from what it learned in training. It has never seen the handbook.',
  },
  rag: {
    label: 'RAG only',
    short: 'Searches the handbook and shows the best matching passages. No language model is involved.',
  },
  llm_rag: {
    label: 'LLM + RAG',
    short: 'Searches the handbook, then a language model writes an answer from those passages and cites page numbers.',
  },
};

export const LLM_ONLY_SYSTEM = [
  'You are the Student Help Desk assistant for CHRIST (Deemed to be University) in Bengaluru, India.',
  'Answer students\u2019 questions about the university in a friendly, concise way (under about 150 words).',
  'Use plain text, with short paragraphs or simple bullet points.',
].join(' ');

export const LLM_RAG_SYSTEM = [
  'You are the Student Help Desk assistant for CHRIST (Deemed to be University) in Bengaluru, India.',
  'You answer using ONLY the handbook excerpts supplied in the user\u2019s message.',
  '',
  'Rules:',
  '1. Every university-specific fact (numbers, percentages, dates, fees, timings, eligibility, rules) must come from the excerpts. Never fill gaps from memory.',
  '2. Cite the printed handbook page after each fact, like [p.52]. For a range use [p.51\u201352]. Only cite pages shown in the excerpt headings.',
  '3. If the excerpts do not contain the answer, say clearly that you could not find it in the handbook and stop. Do not guess. Mention a contact only if an excerpt names one.',
  '4. If the answer depends on programme, campus or batch, say what it depends on.',
  '5. If excerpts disagree, point out the difference instead of choosing silently.',
  '6. Be concise (under about 150 words). Plain text, short paragraphs or bullet points.',
].join('\n');

export function formatPages(pages) {
  const [a, b] = pages;
  if (a < 1 && b < 1) return 'front matter';
  const lo = Math.max(1, a);
  return lo === b ? `p.${b}` : `p.${lo}\u2013${b}`;
}

/** The user message for LLM+RAG: excerpts first, then the question. */
export function buildRagUserMessage(question, retrieval) {
  const blocks = retrieval.results.map((r, i) => {
    const where = r.chapter?.title ? ` \u00b7 ${r.chapter.title}` : '';
    return `[Excerpt ${i + 1} \u00b7 ${formatPages(r.pages)}${where}]\n${r.text}`;
  });
  const note = retrieval.relevant
    ? ''
    : '\nNote: the search found no closely matching excerpts. These are only the nearest ones; if they do not answer the question, say so.\n';
  return `Handbook excerpts:\n\n${blocks.join('\n\n')}\n${note}\nStudent question: ${question}`;
}

/** Build the provider-ready messages for a mode. History is plain Q/A text only. */
export function buildMessages(mode, question, history, retrieval) {
  const past = history.map((m) => ({ role: m.role, content: m.content }));
  const current = mode === 'llm_rag' ? buildRagUserMessage(question, retrieval) : question;
  return {
    system: mode === 'llm_rag' ? LLM_RAG_SYSTEM : LLM_ONLY_SYSTEM,
    messages: [...past, { role: 'user', content: current }],
  };
}

/**
 * Retrieval query for follow-ups. A short follow-up such as "and for PG students?"
 * is searched together with the previous question so it still finds the right passages.
 */
export function retrievalQuery(question, history, countTerms) {
  if (countTerms(question) >= 3) return question;
  const prev = [...history].reverse().find((m) => m.role === 'user');
  return prev ? `${prev.content} ${question}` : question;
}
