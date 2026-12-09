import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractFigures, figureIndex, checkFigures, extractCitations, checkCitations } from '../server/grounding.js';

test('extracts percentages, money and quantities', () => {
  const f = extractFigures('You need 85% attendance, pay \u20b93,000 and repeat within 30 days. Two hours long. Rs. 10,000 fine.');
  const keys = f.map((x) => x.key);
  assert.ok(keys.includes('85%'));
  assert.ok(keys.includes('\u20b93000'));
  assert.ok(keys.includes('30 day'));
  assert.ok(keys.includes('2 hour'), 'number words are normalised');
  assert.ok(keys.includes('\u20b910000'));
});

test('does not double count the number inside a money or percent figure', () => {
  const keys = extractFigures('\u20b93,000 per student and 75% marks').map((x) => x.key);
  assert.deepEqual(keys.sort(), ['75%', '\u20b93000'].sort());
});

test('checkFigures compares against the handbook', () => {
  const handbook = figureIndex('Minimum 85% attendance. Repeat within 30 days. Fee \u20b93,000.');
  const res = checkFigures('You need 75% attendance and 30 days; fee is \u20b95,000.', handbook);
  assert.equal(res.total, 3);
  assert.equal(res.found, 1);
  assert.equal(res.items.find((i) => i.raw.includes('30')).found, true);
  assert.equal(res.items.find((i) => i.raw.includes('75')).found, false);
});

test('figure-free text has nothing to check', () => {
  assert.deepEqual(checkFigures('Please contact the library.', new Set()), { total: 0, found: 0, items: [] });
});

test('extracts citations in several shapes', () => {
  assert.deepEqual(extractCitations('A [p.52]. B [pp. 51\u201352]. C [p.57, p.60]. D [p. 12-13]'), [12, 13, 51, 52, 57, 60]);
  assert.deepEqual(extractCitations('No citations here. [Note] [see below]'), []);
});

test('citations are validated against retrieved passages', () => {
  const retrieval = { results: [{ pages: [51, 52] }, { pages: [57, 57] }] };
  const c = checkCitations('Rule one [p.52]. Rule two [p.57]. Invented [p.99].', retrieval);
  assert.deepEqual(c.cited, [52, 57, 99]);
  assert.deepEqual(c.valid, [52, 57]);
  assert.deepEqual(c.invalid, [99]);
});
