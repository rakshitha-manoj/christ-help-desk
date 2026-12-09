#!/usr/bin/env node
/**
 * Ingest the Student Handbook PDF into data/chunks.json.
 *
 *   node scripts/ingest.js [path/to/handbook.pdf] [--engine=auto|pdftotext|pdfjs]
 *
 * Pipeline:  PDF -> text per page -> strip headers/footers -> chunk -> JSON
 *
 * Engines:
 *   pdftotext  Best layout fidelity (tables). Needs poppler-utils installed.
 *   pdfjs      Pure JavaScript (devDependency "pdfjs-dist"). Works everywhere.
 *   auto       pdftotext if available, otherwise pdfjs. (default)
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const engineArg = (args.find((a) => a.startsWith('--engine=')) || '--engine=auto').split('=')[1];
const pdfPath = path.resolve(args.find((a) => !a.startsWith('--')) || path.join(ROOT, 'data', 'handbook.pdf'));
const OUT = path.join(ROOT, 'data', 'chunks.json');

const TARGET_WORDS = 150; // flush at the next paragraph break after this many words
const MAX_WORDS = 220; // hard ceiling
const OVERLAP_WORDS = 30; // carried over into the next chunk

const wc = (s) => (s.match(/\S+/g) || []).length;

// ---------------------------------------------------------------- extraction

function havePdftotext() {
  try {
    execFileSync('pdftotext', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function extractWithPdftotext(file) {
  const out = execFileSync('pdftotext', ['-layout', file, '-'], { maxBuffer: 256 * 1024 * 1024 }).toString('utf8');
  const pages = out.split('\f');
  if (pages.length && pages[pages.length - 1].trim() === '') pages.pop();
  return pages;
}

async function extractWithPdfjs(file) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const data = new Uint8Array(fs.readFileSync(file));
  const doc = await pdfjs.getDocument({ data, useSystemFonts: true, disableFontFace: true, verbosity: 0 }).promise;
  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    const items = content.items
      .filter((i) => typeof i.str === 'string' && i.str.length)
      .map((i) => ({ str: i.str, x: i.transform[4], y: i.transform[5], w: i.width, h: i.height || 8 }));
    // group into lines by y position
    items.sort((a, b) => b.y - a.y || a.x - b.x);
    const lines = [];
    for (const it of items) {
      const last = lines[lines.length - 1];
      if (last && Math.abs(last.y - it.y) <= Math.max(2.5, it.h * 0.35)) last.items.push(it);
      else lines.push({ y: it.y, items: [it] });
    }
    const text = lines
      .map((l) => {
        l.items.sort((a, b) => a.x - b.x);
        let s = '';
        let prevEnd = null;
        for (const it of l.items) {
          if (prevEnd !== null) {
            const gap = it.x - prevEnd;
            if (gap > 14) s += '    ';
            else if (gap > 1.2) s += ' ';
          }
          s += it.str;
          prevEnd = it.x + it.w;
        }
        return s;
      })
      .join('\n');
    pages.push(text);
    page.cleanup();
  }
  return pages;
}

// ------------------------------------------------------------------ cleaning

const FOOTER_RES = [
  /^\s*Handbook\s+\d{4}\s*-\s*\d{2,4}\s+(\d+)\s*$/i, // "Handbook 2026-27     51"
  /^\s*(\d+)\s+CHRIST\s*\(Deemed to be University\)\s*$/i, // "52       CHRIST (Deemed to be University)"
];

/** Returns { lines, printedPage|null } after removing running footers. */
function cleanPage(raw) {
  let printed = null;
  const kept = [];
  for (const line of raw.split('\n')) {
    let isFooter = false;
    for (const re of FOOTER_RES) {
      const m = line.match(re);
      if (m) {
        printed = parseInt(m[1], 10);
        isFooter = true;
      }
    }
    if (isFooter) continue;
    if (/^[\s.\-_…]{6,}$/.test(line)) continue; // dotted form lines
    kept.push(normalizeLine(line));
  }
  return { lines: kept, printed };
}

/**
 * Collapse whitespace. Wide gaps (table columns) become " | ", unless the line
 * is just justified prose with stretched spaces (many tiny segments).
 */
function normalizeLine(line) {
  const t = line.replace(/\t/g, '    ').replace(/\u00a0/g, ' ').trim();
  const segs = t.split(/\s{5,}/).map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (segs.length <= 1) return segs[0] || '';
  const avgWords = segs.reduce((a, x) => a + wc(x), 0) / segs.length;
  return avgWords < 2 && segs.length > 3 ? segs.join(' ') : segs.join(' | ');
}

// ----------------------------------------------------------------- structure

function mode(nums) {
  const counts = new Map();
  for (const n of nums) counts.set(n, (counts.get(n) || 0) + 1);
  let best = null;
  for (const [k, v] of counts) if (!best || v > best[1]) best = [k, v];
  return best ? best[0] : 0;
}

/** Parse "1. The University ..... 1" style lines on the Table of Contents page. */
function parseToc(rawPages) {
  const idx = rawPages.findIndex((p) => /table of contents/i.test(p));
  if (idx < 0) return [];
  const chapters = [];
  let pending = null; // chapter whose page number wrapped onto a later line
  for (const raw of rawPages[idx].split('\n')) {
    const line = normalizeLine(raw).replace(/\s*\|\s*/g, ' ').trim();
    if (!line) continue;
    let m = line.match(/^(\d{1,2})\.\s+(.+?)\s+(\d{1,3})$/);
    if (m) {
      chapters.push({ num: +m[1], title: m[2].trim(), startPage: +m[3] });
      pending = null;
      continue;
    }
    m = line.match(/^(\d{1,2})\.\s+(.+)$/);
    if (m) {
      pending = { num: +m[1], title: m[2].trim() };
      continue;
    }
    m = pending && line.match(/\s(\d{1,3})$/);
    if (m) {
      chapters.push({ ...pending, startPage: +m[1] });
      pending = null;
    }
  }
  // keep a strictly increasing sequence only
  const out = [];
  for (const c of chapters) {
    const prev = out[out.length - 1];
    if (!prev || (c.num === prev.num + 1 && c.startPage >= prev.startPage)) out.push(c);
  }
  return out;
}

// ------------------------------------------------------------------ chunking

function buildChunks(pages, offset, chapters) {
  // units: one per line, with a flag marking "starts after a blank line"
  const units = [];
  pages.forEach((p, i) => {
    const pdfPage = i + 1;
    const printed = pdfPage - offset;
    let afterBlank = true;
    for (const line of p.lines) {
      if (!line) {
        afterBlank = true;
        continue;
      }
      units.push({ text: line, printed, pdfPage, para: afterBlank, words: wc(line) });
      afterBlank = false;
    }
  });

  const chunks = [];
  let cur = [];
  let curWords = 0;
  let fresh = 0; // units added since the last flush (i.e. not just carried-over overlap)

  const flush = () => {
    if (!cur.length || !fresh) return;
    fresh = 0;
    const text = cur.map((u) => u.text).join('\n');
    const printedPages = cur.map((u) => u.printed);
    const lo = Math.min(...printedPages);
    const hi = Math.max(...printedPages);
    chunks.push({ pages: [lo, hi], pdfPages: [Math.min(...cur.map((u) => u.pdfPage)), Math.max(...cur.map((u) => u.pdfPage))], text, words: wc(text) });
    // overlap: keep trailing lines up to OVERLAP_WORDS
    const keep = [];
    let w = 0;
    for (let i = cur.length - 1; i >= 0 && w < OVERLAP_WORDS; i--) {
      keep.unshift(cur[i]);
      w += cur[i].words;
    }
    cur = keep.length === cur.length ? [] : keep;
    curWords = cur.reduce((a, u) => a + u.words, 0);
  };

  for (const u of units) {
    const newPage = cur.length && u.pdfPage !== cur[cur.length - 1].pdfPage;
    if (curWords >= MAX_WORDS || (curWords >= TARGET_WORDS && (u.para || newPage))) flush();
    cur.push(u);
    curWords += u.words;
    fresh++;
  }
  flush();

  // attach chapter + id; drop near-empty chunks
  const out = [];
  for (const c of chunks) {
    if (c.words < 12) continue;
    let chapter = null;
    for (const ch of chapters) if (ch.startPage <= c.pages[0]) chapter = { num: ch.num, title: ch.title };
    if (c.pages[0] < 1) chapter = { num: 0, title: 'Front matter' };
    out.push({ id: `c${String(out.length + 1).padStart(3, '0')}`, ...c, chapter });
  }
  return out;
}

// ---------------------------------------------------------------------- main

async function main() {
  if (!fs.existsSync(pdfPath)) {
    console.error(`PDF not found: ${pdfPath}`);
    process.exit(1);
  }
  let engine = engineArg;
  if (engine === 'auto') engine = havePdftotext() ? 'pdftotext' : 'pdfjs';
  console.log(`Reading ${path.relative(ROOT, pdfPath)} with ${engine} ...`);
  const rawPages = engine === 'pdftotext' ? extractWithPdftotext(pdfPath) : await extractWithPdfjs(pdfPath);

  const cleaned = rawPages.map(cleanPage);
  const offsets = cleaned.map((c, i) => (c.printed != null ? i + 1 - c.printed : null)).filter((x) => x != null);
  const offset = mode(offsets);
  const chapters = parseToc(rawPages);

  const chunks = buildChunks(cleaned, offset, chapters);
  const meta = {
    source: path.basename(pdfPath),
    title: 'Christite Handbook 2026-27',
    pdfPages: rawPages.length,
    printedPageOffset: offset,
    engine,
    chunkCount: chunks.length,
    generatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(OUT, JSON.stringify({ meta, chapters, chunks }, null, 1));

  const words = chunks.reduce((a, c) => a + c.words, 0);
  console.log(`PDF pages: ${rawPages.length}  | printed-page offset: ${offset}  | chapters found: ${chapters.length}`);
  console.log(`Chunks: ${chunks.length}  | avg ${Math.round(words / chunks.length)} words/chunk`);
  console.log(`Wrote ${path.relative(ROOT, OUT)} (${(fs.statSync(OUT).size / 1024).toFixed(0)} KB)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
