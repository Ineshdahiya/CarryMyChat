/*
 * Regression tests for v0.16.0 active conversation identity.
 *
 * Run: node tests/active.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const sandbox = { console, Date, Math, JSON, URL };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(
  fs.readFileSync(new URL('../src/active-context.js', import.meta.url), 'utf8'),
  sandbox,
);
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

test('conversation ids come from each platform URL', () => {
  assert.equal(
    CH.active.conversationIdOf('chatgpt', 'https://chatgpt.com/c/68a1b2c3-1234'),
    '68a1b2c3-1234',
  );
  assert.equal(
    CH.active.conversationIdOf('claude', 'https://claude.ai/chat/abc-123'),
    'abc-123',
  );
  assert.equal(
    CH.active.conversationIdOf('gemini', 'https://gemini.google.com/app/9f8e7d'),
    '9f8e7d',
  );
  assert.equal(CH.active.conversationIdOf('chatgpt', 'https://chatgpt.com/'), '');
});

test('a capture has a platform, conversation id and capture id', () => {
  const context = CH.active.begin({
    platform: 'chatgpt',
    url: 'https://chatgpt.com/c/abc',
    title: 'One',
    messages: [{ role: 'user', text: 'Hi' }],
  });
  assert.equal(context.platform, 'chatgpt');
  assert.equal(context.conversationId, 'abc');
  assert.match(context.captureId, /^chatgpt:abc:/);
  assert.equal(CH.active.isCurrent(context.token), true);
});

test('an old async result cannot overwrite the current capture', () => {
  const first = CH.active.begin({ platform: 'chatgpt', url: 'https://chatgpt.com/c/one' });
  const second = CH.active.begin({ platform: 'chatgpt', url: 'https://chatgpt.com/c/two' });
  assert.equal(CH.active.isCurrent(first.token), false);
  assert.equal(CH.active.isCurrent(second.token), true);
  assert.equal(CH.active.commit(first.token, { title: 'late' }), null);
  assert.equal(CH.active.current().title, 'Conversation');
  assert.equal(CH.active.belongsTo(first.captureId), false);
  assert.equal(CH.active.belongsTo(second.captureId), true);
});

test('a new capture in the same conversation has a new id and token', () => {
  const first = CH.active.begin({ platform: 'gemini', url: 'https://gemini.google.com/app/x' });
  const next = CH.active.nextCapture(first.token, { messages: [{ role: 'user', text: 'more' }] });
  assert.ok(next);
  assert.notEqual(next.captureId, first.captureId);
  assert.equal(CH.active.isCurrent(first.token), false);
  assert.equal(next.conversationId, 'x');
});

test('navigating away invalidates the context', () => {
  CH.active.begin({ platform: 'claude', url: 'https://claude.ai/chat/one' });
  CH.active.invalidate('navigation');
  assert.equal(CH.active.current(), null);
  assert.equal(CH.active.captureId(), '');
});

test('a selected project is labelled and does not change the conversation', () => {
  const context = CH.active.begin({ platform: 'chatgpt', url: 'https://chatgpt.com/c/abc' });
  CH.active.selectProject({ id: 'p1', name: 'CarryMyChat' });
  const current = CH.active.current();
  assert.equal(current.project.name, 'CarryMyChat');
  assert.equal(current.conversationId, context.conversationId);
  assert.equal(current.captureId, context.captureId);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
