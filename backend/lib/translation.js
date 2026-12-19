// Document translation that keeps the source's paragraph structure.
//
// The model is never trusted with layout: the source is split into paragraphs first, each is
// tagged [[n]], and the translation is reassembled paragraph-for-paragraph, so the output has
// exactly as many paragraphs, in the same order, separated the same way.

const llm = require('./llm');

// ── Paragraphs ────────────────────────────────────────────
const LIST_START = /^(\(?\d{1,3}(\.\d{1,3})*[.)]|\(?[a-z]{1,2}\)|\(?[ivxlc]{1,6}\)|[IVXLC]{1,6}\.|[A-Z]\.|[•▪●◦\-–*]|Clause\s+\d|Section\s+\d|Article\s+\d|SCHEDULE|ANNEXURE)\s*/;
const ENDS_SENTENCE = /[.:;?!।॥)\]"”']\s*$/;

const isHeading = line => line.length <= 80 && /[A-Z]/.test(line) && line === line.toUpperCase();

// PDF text arrives one visual line per line, with a blank line at page breaks. Rejoin lines
// that were only wrapped, so each paragraph of the source becomes one paragraph here.
const reflowPdfText = text => {
  const lines = text.replace(/\r/g, '').split('\n').map(l => l.replace(/\s+/g, ' ').trim());
  const lengths = lines.filter(Boolean).map(l => l.length).sort((a, b) => a - b);
  const fullLine = lengths[Math.floor(lengths.length * 0.75)] || 80;

  const paragraphs = [];
  let current = '', last = '', gap = false;
  for (const line of lines) {
    if (!line) { gap = true; continue; }
    const wrapped = last.length >= fullLine * 0.7 && !isHeading(last) && !isHeading(line) && !LIST_START.test(line);
    // Across a blank line (page break) only continue if the sentence clearly runs on
    const continues = current && wrapped && (gap ? /^[a-z]/.test(line) && !ENDS_SENTENCE.test(last) : (!ENDS_SENTENCE.test(last) || /^[a-z]/.test(line)));
    if (continues) {
      current = /[a-z]-$/.test(current) && /^[a-z]/.test(line) ? current.slice(0, -1) + line : `${current} ${line}`;
    } else {
      if (current) paragraphs.push(current);
      current = line;
    }
    last = line;
    gap = false;
  }
  if (current) paragraphs.push(current);
  return paragraphs;
};

// Word (via mammoth), text files and transcriptions separate paragraphs with blank lines;
// single line breaks inside a paragraph (address blocks, signature blocks) are kept.
const splitParagraphs = text => text.replace(/\r/g, '').split(/\n[ \t]*\n+/)
  .map(p => p.split('\n').map(l => l.trim()).join('\n').trim())
  .filter(Boolean);

// Better for PDFs: use the layout itself. A paragraph break shows as extra vertical space; inside a
// paragraph a line that stops short of the right margin is a deliberate line break (address and
// signature blocks), while a line that reaches the margin was only wrapped.
const pdfParagraphs = async buffer => {
  const pdfParse = require('pdf-parse');
  const pages = [];
  await pdfParse(buffer, {
    max: 0,
    pagerender: async pg => {
      const tc = await pg.getTextContent();
      const items = tc.items.filter(i => i.str.trim()).map(i => ({ x: i.transform[4], y: i.transform[5], w: i.width, s: i.str }));
      const lines = [];
      for (const it of items.sort((a, b) => b.y - a.y || a.x - b.x)) {
        const line = lines.find(l => Math.abs(l.y - it.y) <= 2);
        if (line) line.items.push(it); else lines.push({ y: it.y, items: [it] });
      }
      pages.push({ n: pg.pageIndex, lines: lines.map(l => {
        const sorted = l.items.sort((a, b) => a.x - b.x);
        const text = sorted.reduce((acc, it, i) => {
          if (i === 0) return it.s;
          const prev = sorted[i - 1];
          return acc + (it.x - (prev.x + prev.w) > 1.2 && !/\s$/.test(acc) ? ' ' : '') + it.s;
        }, '').replace(/\s+/g, ' ').trim();
        return { y: l.y, left: sorted[0].x, right: Math.max(...sorted.map(i => i.x + i.w)), text };
      }).sort((a, b) => b.y - a.y) });
      return '';
    }
  });
  pages.sort((a, b) => a.n - b.n);

  const all = pages.flatMap(p => p.lines);
  if (all.length < 2) return null;
  const gaps = pages.flatMap(p => p.lines.slice(1).map((l, i) => p.lines[i].y - l.y)).filter(g => g > 0).sort((a, b) => a - b);
  const lineGap = gaps[Math.floor(gaps.length * 0.3)] || 12;
  const rightEdge = [...all.map(l => l.right)].sort((a, b) => a - b)[Math.floor(all.length * 0.9)];
  const leftEdge = [...all.map(l => l.left)].sort((a, b) => a - b)[Math.floor(all.length * 0.1)];
  const reachesMargin = l => l.right >= leftEdge + (rightEdge - leftEdge) * 0.85;

  const paragraphs = [];
  let current = null, prev = null;
  pages.forEach((page, pi) => page.lines.forEach((line, li) => {
    const newPage = li === 0 && pi > 0;
    const gap = prev && !newPage ? prev.y - line.y : 0;
    const breakHere = !current
      || (newPage ? !(reachesMargin(prev) && !ENDS_SENTENCE.test(prev.text) && !LIST_START.test(line.text))
                  : gap > lineGap * 1.35);
    if (breakHere) {
      if (current) paragraphs.push(current);
      current = line.text;
    } else if (reachesMargin(prev) && !isHeading(prev.text)) {
      current = /[a-z]-$/.test(current) && /^[a-z]/.test(line.text) ? current.slice(0, -1) + line.text : `${current} ${line.text}`;
    } else {
      current += `\n${line.text}`; // deliberate line break inside the paragraph
    }
    prev = line;
  }));
  if (current) paragraphs.push(current);
  return paragraphs;
};

const toParagraphs = (text, kind) => kind === 'pdf' ? reflowPdfText(text) : splitParagraphs(text);

// ── Translation ───────────────────────────────────────────
const needsTranslation = p => /\p{L}{2,}/u.test(p);

const systemPrompt = (sourceLanguage, targetLanguage) => {
  const intoIndian = targetLanguage !== 'English';
  return `You are a professional legal translator for Indian courts and law firms, translating ${sourceLanguage} to ${targetLanguage}.

The text is divided into numbered paragraphs, each starting with a marker such as [[12]].

RULES
1. Output every marker exactly once, in the same order, each followed by the translation of that paragraph only. Never merge, split, reorder or skip paragraphs, and add nothing outside the markers.
2. Keep line breaks inside a paragraph where the source has them (addresses, signature blocks).
3. Translate everything completely and faithfully. Do not summarise, explain, add or omit anything.
4. Keep the numbering of clauses and sub-clauses exactly as written ("1.", "(a)", "(ii)").
5. Do not translate personal names, place names, company names or addresses; transliterate them into the target script only if the source is in a different script.
6. Keep numbers, dates, amounts, section and case references as they are (e.g. "Section 318(4) BNS", "Rs. 5,00,000").
7. ${intoIndian
    ? `Use the formal legal vocabulary of ${targetLanguage} used in Indian courts and government gazettes. Where a legal term has no settled ${targetLanguage} equivalent, write the ${targetLanguage} rendering followed by the English term in brackets the first time it appears.`
    : 'Use standard Indian legal English (e.g. "plaintiff", "respondent", "cognizable", "anticipatory bail").'}
8. Do not use markdown.`;
};

const parseMarked = text => {
  const out = {};
  for (const m of text.matchAll(/\[\[(\d+)\]\][ \t]*\n?([\s\S]*?)(?=\n?\s*\[\[\d+\]\]|$)/g)) {
    out[Number(m[1])] = m[2].trim();
  }
  return out;
};

const translateBatch = async (items, system, context) => {
  const body = items.map(({ n, text }) => `[[${n}]] ${text}`).join('\n\n');
  const reply = await llm.chat({
    system,
    messages: [{ role: 'user', content: `${context ? `END OF THE PREVIOUS TRANSLATED PART (for continuity only, do not repeat it):\n${context}\n\n` : ''}TRANSLATE THESE PARAGRAPHS:\n\n${body}` }],
    // Indian scripts use several tokens per word, so leave generous room
    maxTokens: 12000,
    temperature: 0.1,
  });
  return parseMarked(reply);
};

const BATCH_CHARS = 5000;

const translateParagraphs = async (paragraphs, sourceLanguage, targetLanguage) => {
  const system = systemPrompt(sourceLanguage, targetLanguage);
  const result = paragraphs.slice();
  const pending = paragraphs.map((text, i) => ({ n: i + 1, text })).filter(p => needsTranslation(p.text));

  const batches = [];
  let batch = [], size = 0;
  for (const p of pending) {
    if (batch.length && size + p.text.length > BATCH_CHARS) { batches.push(batch); batch = []; size = 0; }
    batch.push(p);
    size += p.text.length;
  }
  if (batch.length) batches.push(batch);

  let context = '';
  let missingTotal = 0;
  for (const b of batches) {
    let got = await translateBatch(b, system, context);
    // Paragraphs the model skipped get one more try on their own
    const missing = b.filter(p => !got[p.n]);
    if (missing.length) got = { ...got, ...(await translateBatch(missing, system, context)) };
    for (const p of b) {
      if (got[p.n]) result[p.n - 1] = got[p.n];
      else missingTotal++; // keep the source paragraph rather than lose it
    }
    context = result[b[b.length - 1].n - 1].slice(-300);
  }

  return { paragraphs: result, untranslated: missingTotal, batches: batches.length };
};

module.exports = { toParagraphs, pdfParagraphs, reflowPdfText, splitParagraphs, translateParagraphs };
