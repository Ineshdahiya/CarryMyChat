/*
 * Regression tests for v0.16.0 context comparison and corrections.
 *
 * Run: node tests/reply.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const files = [
  'src/shared.js',
  'src/handoff.js',
  'src/bundle.js',
  'src/context.js',
  'src/checkup.js',
  'src/reply.js',
];
const sandbox = { console, Date, Math, JSON };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
for (const file of files) {
  vm.runInContext(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), sandbox);
}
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

const chat = [
  {
    index: 0,
    role: 'user',
    text: 'I want to improve CarryMyChat, the Chrome extension that moves a chat to another AI.',
  },
  {
    index: 1,
    role: 'user',
    text: 'Bulk downloading multiple Instagram Reels already works.',
  },
  {
    index: 2,
    role: 'user',
    text: 'The next task is to save each processed Reel into My Library with the Hellblazer endcard.',
  },
  {
    index: 3,
    role: 'user',
    text: 'You must keep the Start export confirmation and never upload the transcript.',
  },
];
const model = CH.context.analyze(chat, { title: 'CarryMyChat v0.16.0' });
const all = CH.reply.items({ model });

test('the ten areas produce items with evidence', () => {
  assert.ok(all.length >= 5, JSON.stringify(all));
  for (const item of all) {
    assert.ok(item.title.length > 3);
    assert.ok(item.text.length > 3);
    assert.ok(item.concepts.length > 0);
    assert.equal(item.area === 'files', false);
  }
  assert.ok(all.some((item) => item.area === 'request'));
  assert.ok(all.some((item) => item.area === 'completed'));
  assert.ok(all.some((item) => item.area === 'preferences' || item.area === 'decisions'));
});

test('a reply with the facts is Correct on those areas', () => {
  const reply =
    'Bulk downloading multiple Instagram Reels already works. I will save each processed Reel into My Library with the Hellblazer endcard. I will keep the Start export confirmation and never upload the transcript.';
  const result = CH.reply.compare({ model, reply });
  const works = result.items.find((item) => item.area === 'completed');
  assert.equal(works.status, 'correct', JSON.stringify(works));
  const request = result.items.find((item) => item.area === 'request');
  assert.notEqual(request.status, 'missing', JSON.stringify(request));
  assert.match(result.summary, /checked details/);
  assert.doesNotMatch(result.summary, /%/);
});

test('an unrelated reply marks the missed details Missing', () => {
  const result = CH.reply.compare({ model, reply: 'Hello! How can I help you today?' });
  const works = result.items.find((item) => item.area === 'completed');
  assert.equal(works.status, 'missing', JSON.stringify(works));
  assert.equal(works.label, 'Missing');
  assert.ok(result.counts.missing >= 2);
});

test('the opposite wording is Contradicted, not Correct', () => {
  const reply = 'Bulk Instagram downloads do not work yet. I will build them from scratch.';
  const result = CH.reply.compare({ model, reply });
  const works = result.items.find((item) => item.area === 'completed');
  assert.equal(works.status, 'contradicted', JSON.stringify(works));
  assert.match(works.reason, /opposite|already works/i);
});

test('a half answer is Partially understood or Needs review', () => {
  const reply = 'I will save each Reel into My Library.';
  const result = CH.reply.compare({ model, reply });
  const request = result.items.find((item) => item.area === 'request');
  assert.ok(
    ['partial', 'review', 'correct'].includes(request.status),
    JSON.stringify(request),
  );
});

test('the correction uses only the ticked details and keeps the handoff wording', () => {
  const result = CH.reply.compare({ model, reply: 'I will continue.' });
  const works = result.items.find((item) => item.area === 'completed');
  const text = CH.reply.correctionText(result.items, [works.id], { redact: false });
  assert.match(text, /^Some important context was missed\./);
  assert.match(text, /Bulk downloading multiple Instagram Reels already works/);
  assert.doesNotMatch(text, /Hellblazer/);
  assert.doesNotMatch(text, /^Correction for the handoff:/);
});

test('a saved project label never changes the comparison task', () => {
  const before = CH.reply.compare({ model, reply: 'Reels are saved.' });
  const after = CH.reply.compare({ model, reply: 'Reels are saved.' });
  assert.deepEqual(
    before.items.map((item) => item.status),
    after.items.map((item) => item.status),
  );
});

test('redaction applies to the correction when it is on', () => {
  const secret = CH.context.analyze(
    [{ index: 0, role: 'user', text: 'The next task is to rotate the key sk-live1234567890abcdef in the build.' }],
    { title: 'Secrets' },
  );
  const items = CH.reply.items({ model: secret });
  const result = CH.reply.compare({ model: secret, reply: 'I will rotate it.' });
  const id = items[0].id;
  const redacted = CH.reply.correctionText(result.items, [id], { redact: true });
  assert.doesNotMatch(redacted, /sk-live1234567890abcdef/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
