/*
 * Regression tests for v0.16.0 screenshot text merging.
 *
 * The OCR engine itself needs a browser (WebAssembly worker); this covers the
 * deterministic part that joins several screenshots in order.
 *
 * Run: node tests/ocr.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const sandbox = { console, Date, Math, JSON, URL };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(new URL('../src/ocr.js', import.meta.url), 'utf8'), sandbox);
const CH = sandbox.CH;

let passed = 0;
let failed = 0;
function test(name, run) {
  try {
    run();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}`);
    console.log(String(error && error.stack ? error.stack : error).split('\n').slice(0, 6).join('\n'));
  }
}

test('one screenshot keeps its paragraphs and numbered list', () => {
  const text = 'The build fails on line 4.\n\n1. Open the file.\n2. Fix the import.';
  const merged = CH.ocr.mergeTexts([{ text }]);
  assert.equal(merged.text, 'The build fails on line 4.\n\n1. Open the file.\n2. Fix the import.');
});

test('a repeated line between screenshots is kept once', () => {
  const merged = CH.ocr.mergeTexts([
    { text: 'First paragraph.\nShared footer line here.' },
    { text: 'Shared footer line here.\nSecond paragraph.' },
  ]);
  assert.equal(merged.text, 'First paragraph.\nShared footer line here.\nSecond paragraph.');
  assert.equal(merged.overlaps[0].lines, 1);
});

test('several repeated lines are dropped in order', () => {
  const merged = CH.ocr.mergeTexts([
    { text: 'A line.\nB line.\nC line.' },
    { text: 'A line.\nB line.\nC line.\nD line.' },
  ]);
  assert.equal(merged.text, 'A line.\nB line.\nC line.\nD line.');
  assert.equal(merged.overlaps[0].lines, 3);
});

test('unrelated screenshots keep both texts', () => {
  const merged = CH.ocr.mergeTexts([
    { text: 'The first screenshot.' },
    { text: 'A different second screenshot.' },
  ]);
  assert.equal(merged.text, 'The first screenshot.\n\nA different second screenshot.');
  assert.equal(merged.overlaps[0].lines, 0);
  assert.equal(merged.overlaps[0].words, 0);
});

test('a long repeated paragraph is matched word for word', () => {
  const shared =
    'This sentence continues across the bottom of one screenshot and the top of the next one without any change.';
  const merged = CH.ocr.mergeTexts([
    { text: `Intro line.\n${shared}` },
    { text: `${shared}\nClosing line.` },
  ]);
  assert.equal(merged.text.split('This sentence').length - 1, 1, merged.text);
  assert.match(merged.text, /Closing line\./);
});

test('empty pages are ignored instead of adding blank lines', () => {
  const merged = CH.ocr.mergeTexts([{ text: 'Only page.' }, { text: '  \n ' }]);
  assert.equal(merged.text, 'Only page.');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
