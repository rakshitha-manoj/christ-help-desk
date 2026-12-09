/**
 * Heuristic answer checks used to make the differences between the three bots visible.
 *
 *  - Citations: does every page the answer cites ("[p.52]") appear in the passages that were retrieved?
 *  - Figures:   do percentages, rupee amounts and quantities in the answer ("85%", "3 chances")
 *               appear anywhere in the handbook?
 *
 * These are indicators, not proof. A figure can exist in the handbook yet be used in the wrong
 * context, and a correct answer can paraphrase a number into words. The UI says so.
 */

const NUMBER_WORDS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const NUMBER_WORD_RE = new RegExp(`\\b(${Object.keys(NUMBER_WORDS).join('|')})\\b`, 'gi');

const UNITS = {
  hour: 'hour', hours: 'hour', hr: 'hour', hrs: 'hour',
  minute: 'minute', minutes: 'minute', min: 'minute', mins: 'minute',
  day: 'day', days: 'day',
  week: 'week', weeks: 'week',
  month: 'month', months: 'month',
  year: 'year', years: 'year',
  mark: 'mark', marks: 'mark',
  credit: 'credit', credits: 'credit',
  semester: 'semester', semesters: 'semester',
  trimester: 'trimester', trimesters: 'trimester',
  chance: 'chance', chances: 'chance',
  attempt: 'attempt', attempts: 'attempt',
  course: 'course', courses: 'course',
};
const UNIT_RE = Object.keys(UNITS).sort((a, b) => b.length - a.length).join('|');

function normalize(text) {
  return text
    .replace(/(\d),(?=\d{2,3}\b)/g, '$1') // 2,48,644 -> 248644
    .replace(NUMBER_WORD_RE, (w) => String(NUMBER_WORDS[w.toLowerCase()]))
    .replace(/\u2013|\u2014/g, '-');
}

/** @returns {Array<{raw: string, key: string, kind: 'percent'|'money'|'quantity'}>} */
export function extractFigures(text) {
  const t = normalize(text);
  const out = [];
  const seen = new Set();
  const add = (raw, key, kind) => {
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ raw: raw.trim(), key, kind });
  };
  let m;
  const pct = /(\d+(?:\.\d+)?)\s?(?:%|per\s?cent\b|percent\b)/gi;
  while ((m = pct.exec(t))) add(m[0], `${parseFloat(m[1])}%`, 'percent');

  const money = /(?:\u20b9|rs\.?|inr)\s?(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s?(?:rupees)\b/gi;
  while ((m = money.exec(t))) { const n = parseFloat(m[1] ?? m[2]); add(`\u20b9${n.toLocaleString('en-IN')}`, `\u20b9${n}`, 'money'); }

  const qty = new RegExp(`(?<![\\d.\u20b9])(\\d+(?:\\.\\d+)?)\\s?(${UNIT_RE})\\b`, 'gi');
  while ((m = qty.exec(t))) add(m[0], `${parseFloat(m[1])} ${UNITS[m[2].toLowerCase()]}`, 'quantity');
  return out;
}

/** Build the set of figure keys present in a body of text (done once for the handbook). */
export function figureIndex(text) {
  return new Set(extractFigures(text).map((f) => f.key));
}

export function checkFigures(answer, handbookKeys) {
  const items = extractFigures(answer).map((f) => ({ raw: f.raw, kind: f.kind, found: handbookKeys.has(f.key) }));
  return { total: items.length, found: items.filter((i) => i.found).length, items };
}

/** Pull page numbers out of citations like [p.52], [pp. 51\u201352], [p.51, p.57]. */
export function extractCitations(answer) {
  const pages = new Set();
  const re = /\[\s*(?:pp?\.?)\s*([^\]]{1,40})\]/gi;
  let m;
  while ((m = re.exec(answer))) {
    for (const part of m[1].split(/[,;&]|\band\b/)) {
      const r = part.replace(/pp?\.?/gi, '').match(/(\d{1,3})\s*(?:[-\u2013\u2014]\s*(\d{1,3}))?/);
      if (!r) continue;
      const lo = parseInt(r[1], 10);
      const hi = r[2] ? parseInt(r[2], 10) : lo;
      if (hi >= lo && hi - lo <= 6) for (let p = lo; p <= hi; p++) pages.add(p);
    }
  }
  return [...pages].sort((a, b) => a - b);
}

export function checkCitations(answer, retrieval) {
  const cited = extractCitations(answer);
  const inContext = (p) => (retrieval?.results || []).some((r) => p >= r.pages[0] && p <= r.pages[1]);
  return {
    cited,
    valid: cited.filter(inContext),
    invalid: cited.filter((p) => !inContext(p)),
  };
}

export function wordCount(text) {
  return (text.match(/\S+/g) || []).length;
}
