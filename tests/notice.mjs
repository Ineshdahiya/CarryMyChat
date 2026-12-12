/*
 * Regression test: a login, share-link or access page must not be reported as
 * a changed ChatGPT layout.
 *
 * Run: node tests/notice.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const code = fs.readFileSync(new URL('../src/adapters/chatgpt.js', import.meta.url), 'utf8');

/** Load the adapter against a fake page. */
function load({ turns = 0, text = '', alert = '', emptyTurns = 0 }) {
  const main = { innerText: text, textContent: text };
  const alertBox = alert ? { innerText: alert, textContent: alert } : null;
  const sandbox = {
    console,
    CH: { adapters: {} },
    document: {
      querySelector: (selector) => {
        if (selector === 'main') return main;
        if (selector === '[role="alert"]') return alertBox;
        return null;
      },
      querySelectorAll: () => {
        const list = Array.from({ length: turns }, () => ({ textContent: 'A real message' }));
        for (let i = 0; i < emptyTurns; i += 1) list.push({ textContent: '  ' });
        return list;
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox.CH.adapters.chatgpt;
}

const refusal =
  "You don't have access to this conversation. Make sure you're logged in to " +
  'the right account, or ask the conversation owner to send you a share link.';

const blocked = load({ turns: 0, text: refusal });
assert.ok(blocked.notice(), 'an access refusal is detected');
assert.match(blocked.notice(), /access/i);

const fresh = load({ turns: 0, text: "What's on your mind today? Ask ChatGPT" });
assert.equal(fresh.notice(), '', 'a new empty chat is not blocked');

const chatty = load({ turns: 4, text: refusal });
assert.equal(chatty.notice(), '', 'a readable thread is never blocked');

// The refusal sits in an alert above the thread, outside <main>.
const above = load({ turns: 0, emptyTurns: 2, text: 'Where should we begin?', alert: refusal });
assert.ok(above.notice(), 'the alert above the thread is detected');

// Empty turn shells must not hide the alert.
const shells = load({ turns: 0, emptyTurns: 3, text: '', alert: refusal });
assert.ok(shells.notice(), 'empty turn shells do not hide the alert');

let message = '';
try {
  blocked.getMessages();
} catch (error) {
  message = error.message;
}
assert.match(message, /access to this conversation/i);
assert.doesNotMatch(message, /layout may have changed/i);

console.log('6 passed, 0 failed');
