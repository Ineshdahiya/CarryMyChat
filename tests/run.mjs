/*
 * Regression tests for CarryMyChat v0.14.0 "Test this handoff".
 *
 * Run: node tests/run.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const code = fs.readFileSync(new URL('../src/checkup.js', import.meta.url), 'utf8');
const sandbox = { console };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox);
const CH = sandbox.CH;

// The real redactor lives in bundle.js; this stub proves the option is used.
CH.bundle = {
  redact(text) {
    return {
      text: String(text).replace(/sk-[A-Za-z0-9]+/g, '<redacted>'),
      count: 0,
    };
  },
};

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

/** The GTA-Auto-Clipper example the user gave, as captured turns. */
const gta = [
  { index: 0, role: 'user', text: 'Bulk downloading multiple Instagram Reels already works.' },
  { index: 1, role: 'assistant', text: 'Good, the bulk downloader handles several Reels in one pass.' },
  { index: 2, role: 'user', text: 'Each successfully processed Reel should be saved under My Library → Instagram.' },
  { index: 3, role: 'user', text: 'The Hellblazer endcard must be added before saving.' },
];

const items = CH.checkup.suggest(gta, { title: 'GTA-Auto-Clipper' });
const byKind = (kind) => items.find((item) => item.kind === kind);

test('builds three questions with sources from the active chat', () => {
  assert.equal(items.length, 3);
  assert.equal(items.map((item) => item.kind).join(','), 'works,next,requirement');
  for (const item of items) {
    assert.ok(item.question.length > 10, 'question text');
    assert.ok(item.answer.length > 10, 'expected answer');
    assert.ok(/^T\d+$/.test(item.turnId), `turn id: ${item.turnId}`);
    assert.equal(item.chatTitle, 'GTA-Auto-Clipper');
    assert.equal(item.line, item.answer);
  }
});

test('works question quotes what already works, not the older reply', () => {
  assert.match(byKind('works').answer, /Bulk downloading/i);
  assert.equal(byKind('works').turnId, 'T1');
});

test('paraphrase matches the expected answer', () => {
  const [result] = CH.checkup.check([byKind('next')], 'I will store every processed Reel in the Instagram library.', {});
  assert.equal(result.status, 'match', JSON.stringify(result));
  assert.equal(result.label, 'Confirmed');
});

test('the opposite wording is Contradicted', () => {
  const [result] = CH.checkup.check(
    [byKind('works')],
    'Bulk downloads do not work yet; I will build them from scratch.',
    {},
  );
  assert.equal(result.status, 'contradicted', JSON.stringify(result));
  assert.equal(result.label, 'Contradicted');
});

test('an unanswered question says Not answered', () => {
  const [result] = CH.checkup.check([byKind('requirement')], 'Hello, how can I help you today?', {});
  assert.equal(result.status, 'missing', JSON.stringify(result));
  assert.equal(result.label, 'Missing');
});

test('older instruction superseded by a user correction', () => {
  const chat = [
    { index: 0, role: 'user', text: 'Save each Reel under Downloads.' },
    { index: 1, role: 'assistant', text: 'Okay, I will save every Reel under Downloads.' },
    { index: 2, role: 'user', text: 'Actually, use My Library → Instagram instead of Downloads.' },
  ];
  const next = CH.checkup.suggest(chat, { title: 'Correction test' }).find((item) => item.kind === 'next');
  assert.ok(next, 'a next question exists');
  assert.match(next.answer, /My Library/);
  assert.doesNotMatch(next.answer, /^Save each Reel under Downloads/);
});

test('conflicting AI reply surfaces the missed details', () => {
  const reply = "I'll build the bulk downloader and deliver a ZIP.";
  const results = CH.checkup.check(items, reply, {});
  assert.equal(results.length, 3);
  const works = results.find((result) => result.id === byKind('works').id);
  assert.equal(works.status, 'review', JSON.stringify(works));
  assert.match(works.reason, /already works/i);
  assert.equal(results.filter((result) => result.status !== 'match').length >= 2, true);
});

test('accepting wording that keeps the details matches every answer', () => {
  const reply =
    'Bulk downloads already work; I will append the endcard and save each Reel in the Instagram library.';
  const results = CH.checkup.check(items, reply, {});
  assert.equal(CH.checkup.allMatch(results), true, JSON.stringify(results));
});

test('Copy questions excludes the answer key', () => {
  const text = CH.checkup.questionsText(items, { redact: true });
  assert.match(text, /If the handoff does not say, answer "unknown"/);
  assert.match(text, /What already works in this project\?/);
  assert.doesNotMatch(text, /Hellblazer/);
  assert.doesNotMatch(text, /My Library/);
  assert.doesNotMatch(text, /Bulk downloading/);
});

test('Copy correction includes only the selected details', () => {
  const text = CH.checkup.correctionText(items, [byKind('works').id], { redact: true });
  assert.match(text, /Bulk downloading multiple Instagram Reels already works/);
  assert.doesNotMatch(text, /Hellblazer/);
  assert.doesNotMatch(text, /My Library/);
  assert.match(text, /^Correction for the handoff:/);
});

test('copied output uses the existing redaction setting', () => {
  const secret = [
    { index: 0, role: 'user', text: 'Bulk downloading multiple Reels already works with sk-secret123.' },
  ];
  const secretItems = CH.checkup.suggest(secret, { title: 'Secrets' });
  const redacted = CH.checkup.questionsText(secretItems, { redact: true });
  const plain = CH.checkup.correctionText(secretItems, [secretItems[0].id], { redact: false });
  assert.match(plain, /sk-secret123/);
  assert.doesNotMatch(redacted, /sk-secret123/);
});

test('a chat with one good question shows one', () => {
  const small = [{ index: 0, role: 'user', text: 'The Hellblazer endcard must be added before saving.' }];
  const list = CH.checkup.suggest(small, { title: 'One' });
  assert.equal(list.length, 1);
  assert.equal(list[0].kind, 'requirement');
});

/** Live report: a site warning and a usage recipe came from one assistant turn. */
const installer = [
  { index: 0, role: 'user', text: 'We need to ship the v1 installer for the React app.' },
  {
    index: 1,
    role: 'assistant',
    text: 'Note: Instagram may show an access warning when you download Reels. To use the downloader, open a Reel, click the menu, and choose Download.',
  },
  {
    index: 2,
    role: 'user',
    text: "The React build fails with \"Module not found: Can't resolve './installer'\".",
  },
  { index: 3, role: 'user', text: 'Please fix the build.' },
  { index: 4, role: 'assistant', text: 'I corrected the installer import path.' },
];

const installerItems = CH.checkup.suggest(installer, { title: 'Installer fix' });
const installerDebug = installerItems.find((item) => item.kind === 'debug');

 test('warnings and usage steps never become a question', () => {
  assert.ok(installerItems.length >= 1);
  for (const item of installerItems) {
    assert.doesNotMatch(item.answer, /access warning|click the menu|choose Download|To use the downloader/i);
    assert.doesNotMatch(item.question, /access warning|download Reels/i);
  }
  assert.equal(installerItems.filter((item) => item.kind === 'requirement').length, 0);
});

test('the active task is the latest user request, not the warning turn', () => {
  const next = installerItems.find((item) => item.kind === 'next');
  assert.ok(next, 'a next question exists');
  assert.match(next.answer, /fix the build/i);
  assert.equal(next.turnId, 'T4');
  assert.equal(next.role, 'user');
});

test('a reported build failure makes a debugging question with its source', () => {
  assert.ok(installerDebug, 'a debug question exists');
  assert.match(installerDebug.answer, /React build fails/i);
  assert.match(installerDebug.answer, /Module not found/i);
  assert.equal(installerDebug.turnId, 'T3');
  assert.equal(installerDebug.line, installerDebug.answer);
  assert.equal(installerDebug.noEvidence, true);
});

test('a reply that asks for snippets is Not answered', () => {
  assert.ok(installerDebug);
  const [result] = CH.checkup.check(
    [installerDebug],
    'Can you share the relevant snippets from the files?',
    {},
  );
  assert.equal(result.status, 'missing', JSON.stringify(result));
  assert.equal(result.label, 'Missing');
});

test('a fix claim without a rebuild result needs review', () => {
  assert.ok(installerDebug);
  const [result] = CH.checkup.check(
    [installerDebug],
    'I fixed the installer, so the build should pass now.',
    {},
  );
  assert.equal(result.status, 'review', JSON.stringify(result));
  assert.match(result.reason, /no evidence/i);
});

test('a successful rebuild removes the open debugging question', () => {
  const resolved = installer.concat([
    { index: 5, role: 'user', text: 'The rebuild passed with no errors, so the installer is fine now.' },
  ]);
  const list = CH.checkup.suggest(resolved, { title: 'Installer fixed' });
  assert.equal(list.filter((item) => item.kind === 'debug').length, 0);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
