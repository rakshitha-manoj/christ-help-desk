/**
 * Retrieval engine for the Student Handbook (the "R" in RAG).
 *
 * Okapi BM25 over handbook chunks, plus three things that matter for a
 * student help desk:
 *   1. light stemming          ("repeating", "repeats" -> "repeat")
 *   2. synonym / acronym groups ("phone" ~ "mobile", "ESE" ~ "end semester")
 *   3. phrase boost            (adjacent query words that also appear adjacent)
 *
 * Everything is explainable: every hit lists the words that matched, so the UI
 * can show *why* a passage was retrieved. No external services, no embeddings.
 */

const STOPWORDS = new Set(
  (
    'a about above after again all also am an and any are as at be because been before being below between both but by can ' +
    'could did do does doing down during each few for from further had has have having he her here hers him his how i if in ' +
    'into is it its itself just me more most my no nor not of off on once only or other our out over own same she should so ' +
    'some such than that the their them then there these they this those through to too under until up very was we were what ' +
    'when where which while who whom why will with would you your yours please tell give know want need get got let say ' +
    'explain describe mention ok okay hi hello hey thanks thank university christ many much'
  ).split(/\s+/)
);

/** Synonym / acronym groups. Matching any member also (weakly) matches the others. */
const SYNONYM_GROUPS = [
  ['exam', 'examination', 'test'],
  ['ese', 'end semester', 'end trimester', 'final exam'],
  ['mse', 'mid semester', 'midterm', 'mid term'],
  ['cia', 'continuous internal assessment', 'internal'],
  ['coe', 'controller of examinations'],
  ['attendance', 'attend', 'absent', 'absence', 'skip', 'bunk', 'miss'],
  ['fee', 'tuition', 'payment', 'pay'],
  ['scholarship', 'concession', 'waiver', 'bursary', 'financial aid'],
  ['phone', 'mobile', 'cellphone', 'smartphone', 'device'],
  ['dress', 'uniform', 'attire', 'clothes', 'clothing', 'wear'],
  ['hostel', 'accommodation', 'residence', 'dormitory'],
  ['supplementary', 'supply', 'arrear', 'backlog', 'reappear', 'repeat'],
  ['grievance', 'complaint', 'redressal', 'appeal'],
  ['mark', 'score', 'grade', 'result', 'cgpa', 'gpa'],
  ['cheat', 'plagiarism', 'malpractice', 'misconduct', 'academic integrity'],
  ['timing', 'hours', 'open', 'opening', 'schedule'],
  ['holiday', 'vacation', 'break'],
  ['ug', 'undergraduate', 'bachelor'],
  ['pg', 'postgraduate', 'master'],
  ['percent', 'percentage'],
  ['id', 'identity card', 'id card'],
  ['ragging', 'anti ragging'],
  ['library', 'knimbus', 'librarian'],
  ['fail', 'failed', 'failure', 'detained', 'detention'],
];

const K1 = 1.2;
const B = 0.75;
const PHRASE_BONUS = 0.35;
const EXPANSION_WEIGHT = 0.45;

/** Below these, the best passage is treated as "not really about this question". */
export const RELEVANCE = { minWeightedCoverage: 0.4, minScore: 4.0 };

export function stem(raw) {
  let w = raw.toLowerCase();
  if (w.length <= 3) return w;
  if (w.endsWith('ies') && w.length > 4) w = w.slice(0, -3) + 'y';
  else if (w.endsWith('sses')) w = w.slice(0, -2);
  else if (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) w = w.slice(0, -1);
  if (w.endsWith('ing') && w.length > 5) w = w.slice(0, -3);
  else if (w.endsWith('ed') && w.length > 4) w = w.slice(0, -2);
  if (w.endsWith('e') && w.length > 4) w = w.slice(0, -1);
  return w;
}

const WORD_RE = /[a-z0-9][a-z0-9'’]*/gi;

/** Lower-case words (keeps surface order) with stopwords removed. */
function words(text) {
  return (text.replace(/%/g, ' percent ').match(WORD_RE) || []).map((w) => w.toLowerCase().replace(/['’]s$/, '').replace(/['’]/g, ''));
}

export function tokenize(text) {
  return words(text)
    .filter((w) => w && !STOPWORDS.has(w))
    .map(stem);
}

// Build the expansion tables from the synonym groups.
//   EXPANSIONS:      single-word stem   -> stems it also (weakly) matches
//   PHRASE_TRIGGERS: multi-word phrases -> stems they also (weakly) match
//                    e.g. "mid semester" -> "mse"
const DISPLAY = new Map(); // stem -> readable word, for showing synonyms in the UI
const { EXPANSIONS, PHRASE_TRIGGERS } = (() => {
  const map = new Map();
  const phrases = [];
  for (const group of SYNONYM_GROUPS) {
    const stemmed = group.map((phrase) => tokenize(phrase));
    for (let i = 0; i < group.length; i++) {
      const targets = new Set();
      for (let j = 0; j < group.length; j++) {
        if (i === j) continue;
        for (const t of stemmed[j]) targets.add(t);
      }
      if (stemmed[i].length === 1) {
        const key = stemmed[i][0];
        if (!DISPLAY.has(key)) DISPLAY.set(key, group[i]);
        targets.delete(key);
        const prev = map.get(key) || new Set();
        for (const t of targets) prev.add(t);
        map.set(key, prev);
      } else {
        for (const t of stemmed[i]) targets.delete(t);
        phrases.push({ seq: stemmed[i], targets });
      }
    }
  }
  return { EXPANSIONS: map, PHRASE_TRIGGERS: phrases };
})();

function containsSequence(tokens, seq) {
  outer: for (let i = 0; i + seq.length <= tokens.length; i++) {
    for (let j = 0; j < seq.length; j++) if (tokens[i + j] !== seq[j]) continue outer;
    return true;
  }
  return false;
}

export class Retriever {
  /** @param {{chunks: Array, meta?: object, chapters?: Array}} data  contents of data/chunks.json */
  constructor(data) {
    this.meta = data.meta || {};
    this.chapters = data.chapters || [];
    this.chunks = data.chunks;
    this.N = this.chunks.length;

    this.docs = this.chunks.map((c) => {
      const toks = tokenize(c.text);
      const tf = new Map();
      for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
      const bigrams = new Set();
      for (let i = 0; i < toks.length - 1; i++) bigrams.add(toks[i] + ' ' + toks[i + 1]);
      return { len: toks.length, tf, bigrams };
    });
    this.avgdl = this.docs.reduce((a, d) => a + d.len, 0) / Math.max(1, this.N);

    this.df = new Map();
    for (const d of this.docs) for (const t of d.tf.keys()) this.df.set(t, (this.df.get(t) || 0) + 1);

    // Plain text of the whole handbook, used to verify figures quoted in answers.
    this.fullText = this.chunks.map((c) => c.text).join('\n');
  }

  idf(term) {
    const n = Math.max(1, this.df.get(term) || 0); // unseen terms are capped at the idf of a 1-doc term
    return Math.log(1 + (this.N - n + 0.5) / (n + 0.5));
  }

  /**
   * @param {string} query
   * @param {{k?: number}} opts
   */
  search(query, { k = 4 } = {}) {
    const t0 = performance.now();
    const base = [...new Set(tokenize(query))];
    const surface = new Map(); // stem -> the word the student actually typed
    for (const w of words(query)) if (!STOPWORDS.has(w) && !surface.has(stem(w))) surface.set(stem(w), w);
    const baseSet = new Set(base);

    // weighted query terms: originals at 1.0, expansions at EXPANSION_WEIGHT
    const weights = new Map(base.map((t) => [t, 1]));
    const expandedFrom = new Map();
    for (const t of base) {
      for (const e of EXPANSIONS.get(t) || []) {
        if (!baseSet.has(e) && (weights.get(e) || 0) < EXPANSION_WEIGHT) {
          weights.set(e, EXPANSION_WEIGHT);
          expandedFrom.set(e, t);
        }
      }
    }
    const qTokens = tokenize(query); // ordered, with repeats, for bigrams and phrase triggers
    for (const { seq, targets } of PHRASE_TRIGGERS) {
      if (!containsSequence(qTokens, seq)) continue;
      for (const e of targets) {
        if (!baseSet.has(e) && (weights.get(e) || 0) < EXPANSION_WEIGHT) {
          weights.set(e, EXPANSION_WEIGHT);
          expandedFrom.set(e, seq[0]);
        }
      }
    }
    const qBigrams = [];
    for (let i = 0; i < qTokens.length - 1; i++) if (qTokens[i] !== qTokens[i + 1]) qBigrams.push(qTokens[i] + ' ' + qTokens[i + 1]);

    const totalBaseIdf = base.reduce((a, t) => a + this.idf(t), 0) || 1;

    const scored = [];
    for (let i = 0; i < this.N; i++) {
      const d = this.docs[i];
      let score = 0;
      let matchedIdf = 0;
      const matchedTerms = new Set();
      for (const [t, w] of weights) {
        const tf = d.tf.get(t);
        if (!tf) continue;
        const idf = this.idf(t);
        score += w * idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * d.len) / this.avgdl)));
        matchedTerms.add(t);
        if (baseSet.has(t)) matchedIdf += idf;
        else if (expandedFrom.has(t) && baseSet.has(expandedFrom.get(t))) matchedIdf += 0; // expansions add score, not coverage
      }
      // a synonym can also "cover" the word it was expanded from
      for (const [e, from] of expandedFrom) {
        if (d.tf.has(e) && !d.tf.has(from)) matchedIdf += this.idf(from) * EXPANSION_WEIGHT;
      }
      for (const bg of qBigrams) {
        if (d.bigrams.has(bg)) {
          const [a, b] = bg.split(' ');
          score += PHRASE_BONUS * (this.idf(a) + this.idf(b));
        }
      }
      if (score > 0) scored.push({ i, score, coverage: Math.min(1, matchedIdf / totalBaseIdf), matchedTerms });
    }
    scored.sort((a, b) => b.score - a.score);

    const top = scored.slice(0, k);
    const results = top.map((s, rank) => {
      const c = this.chunks[s.i];
      return {
        rank: rank + 1,
        id: c.id,
        pages: c.pages,
        chapter: c.chapter,
        text: c.text,
        score: +s.score.toFixed(2),
        coverage: +s.coverage.toFixed(2),
        confidence: s.coverage >= 0.6 ? 'strong' : s.coverage >= RELEVANCE.minWeightedCoverage ? 'partial' : 'weak',
        highlight: this.surfaceForms(c.text, s.matchedTerms),
      };
    });

    const best = results[0];
    const relevant = !!best && best.coverage >= RELEVANCE.minWeightedCoverage && best.score >= RELEVANCE.minScore;
    return {
      query,
      terms: base,
      words: base.map((t) => surface.get(t) || t),
      expanded: [...expandedFrom.entries()].map(([term, from]) => ({ term: DISPLAY.get(term) || term, from: surface.get(from) || DISPLAY.get(from) || from })),
      relevant,
      results,
      ms: +(performance.now() - t0).toFixed(1),
    };
  }

  /** Distinct words in `text` whose stem is one of `stems` (used for highlighting). */
  surfaceForms(text, stems) {
    const out = new Set();
    for (const w of words(text)) {
      if (!STOPWORDS.has(w) && stems.has(stem(w))) out.add(w);
    }
    return [...out].slice(0, 40);
  }

  info() {
    return {
      source: this.meta.title || this.meta.source || 'Student Handbook',
      file: this.meta.source,
      chunks: this.N,
      pdfPages: this.meta.pdfPages,
      generatedAt: this.meta.generatedAt,
      engine: this.meta.engine,
      chapters: this.chapters,
    };
  }
}
