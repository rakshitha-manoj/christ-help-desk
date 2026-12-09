import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Retriever, stem, tokenize } from '../server/rag.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'chunks.json'), 'utf8'));
const r = new Retriever(data);

test('data file looks sane', () => {
  assert.ok(data.chunks.length > 100, 'expected 100+ chunks');
  assert.equal(data.chapters.length, 16, 'all 16 chapters from the table of contents');
  for (const c of data.chunks) {
    assert.ok(c.id && c.text && Array.isArray(c.pages), `bad chunk ${c.id}`);
    assert.ok(c.words >= 12 && c.words < 400, `chunk ${c.id} has ${c.words} words`);
  }
});

test('stemming groups word forms', () => {
  assert.equal(stem('repeating'), stem('repeat'));
  assert.equal(stem('repeats'), stem('repeated'));
  assert.equal(stem('scholarships'), stem('scholarship'));
  assert.equal(stem('classes'), stem('class'));
  assert.equal(stem('required'), stem('requires'));
});

test('tokenizer drops stopwords and turns % into a word', () => {
  assert.deepEqual(tokenize('What is the attendance?'), ['attendanc']);
  assert.ok(tokenize('85% attendance').includes('percent'));
});

// Realistic student questions, each with a pattern that must appear in the top 4 passages.
const GOLD = [
  ['What is the minimum attendance required for end semester exams?', /85% aggregate attendance|85% of the attendance in aggregate/i],
  ['How many times can I repeat a mid semester exam?', /Maximum Repeat/i],
  ['What are the library timings?', /Monday-Saturday 08\.00 am/i],
  ['Can I wear jeans on campus?', /jeans/i],
  ['Are mobile phones allowed in classrooms?', /switched-off condition/i],
  ['Who is eligible for the merit scholarship?', /70% aggregate/i],
  ['What is the minimum pass percentage in ESE?', /Minimum of 40% (aggregate )?marks|Minimum 40% marks in ESE/i],
  ['How do I apply for CIA repeat?', /CIA repeat/i],
  ['What is the penalty for plagiarism?', /Plagiarism/i],
  ['How many internal marks do I get for 90% attendance?', /90% - 94%|90% \u2013 94%/],
  ['What are the rules on ragging?', /ragging/i],
  ['scholarship support contact email', /scholarship\.support@/i],
  ['What is the ID card policy?', /Identity card/i],
  ['How many credits is the research project in the 4th year?', /12 credits/i],
  ['Which citation style should law students use?', /Bluebook/i],
  ['When do classes start for 5th semester BCA?', /V semester UG BCA/i],
  ['How many libraries does the university have?', /seven libraries/i],
  ['How many hours of tutorial are needed for CIA repeat?', /30 hours/i],
  ['What happens if I miss my mid semester exam?', /asterisk/i],
  ['Can I eat food in the classroom?', /Food, eatables/i],
  ['What is the policy for students with special needs?', /special needs/i],
  ['What happens if I skip too many classes?', /attendance/i],
  ['Is there a hostel at the campus?', /hostel/i],
  ['how do I report a grievance about my marks', /Grievance/i],
  ['What is the dress code for girls?', /salwar kameez/i],
  ['When is the convocation at Kengeri campus?', /Convocation - Bangalore Kengeri/i],
  ['What is the duration of the mid semester exam?', /Two hours/i],
  ['Are international students required to register with FRRO?', /(FRRO|foreigners)/i],
  ['What is the NIRF ranking of the university?', /NIRF/i],
  ['What is the maximum number of CIA repeat courses I can register for at a time?', /maximum of two courses may be registered for CIA repeat/i],
];

test(`retrieval finds the answer in the top 4 for at least 90% of ${GOLD.length} gold questions`, () => {
  const misses = [];
  for (const [q, re] of GOLD) {
    const res = r.search(q, { k: 4 });
    if (!res.results.some((x) => re.test(x.text))) misses.push(q);
  }
  const rate = 1 - misses.length / GOLD.length;
  assert.ok(rate >= 0.9, `hit@4 = ${(rate * 100).toFixed(0)}%. Misses:\n  ${misses.join('\n  ')}`);
});

test('results are well-formed and explain themselves', () => {
  const res = r.search('attendance for end semester exam', { k: 3 });
  assert.equal(res.results.length, 3);
  assert.ok(res.relevant);
  const top = res.results[0];
  assert.ok(top.score >= res.results[1].score, 'sorted by score');
  assert.ok(top.highlight.includes('attendance'));
  assert.ok(['strong', 'partial', 'weak'].includes(top.confidence));
  assert.ok(top.chapter?.title);
  assert.ok(res.terms.length > 0);
});

test('acronyms expand: "mid semester" also finds MSE passages', () => {
  const res = r.search('mid semester exam duration', { k: 4 });
  assert.ok(res.expanded.some((e) => e.term === 'mse'));
});

test('clearly unrelated questions are flagged as not relevant', () => {
  for (const q of ['How do I make biryani?', 'Write a python function to reverse a string', 'Who won the cricket world cup?']) {
    assert.equal(r.search(q).relevant, false, q);
  }
});

test('empty and symbol-only queries do not crash', () => {
  for (const q of ['', '???', '   ', 'the of and']) {
    const res = r.search(q);
    assert.equal(res.results.length, 0);
    assert.equal(res.relevant, false);
  }
});

test('k limits the number of results', () => {
  assert.equal(r.search('library', { k: 2 }).results.length, 2);
  assert.equal(r.search('library', { k: 6 }).results.length, 6);
});
