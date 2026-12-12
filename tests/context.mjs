/*
 * Regression tests for the v0.15.0 conversation model.
 *
 * The case that started this version: a chat about improving CarryMyChat that
 * contains an example React build failure from another project. The failure is
 * an example, so it must never be handed over as the active problem.
 *
 * Run: node tests/context.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const files = ['src/shared.js', 'src/handoff.js', 'src/bundle.js', 'src/context.js', 'src/universal.js'];
const sandbox = { console, Date, Math, JSON, setTimeout, clearTimeout };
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

/** The Gemini test: the active project is CarryMyChat, React is an example. */
const gemini = [
  { index: 0, role: 'user', text: 'I want to improve the CarryMyChat Chrome extension. It moves a chat to another AI.' },
  { index: 1, role: 'assistant', text: 'The panel now has a preview and a readiness check.' },
  { index: 2, role: 'user', text: 'For example, if the conversation is about developing CarryMyChat and contains an example involving a React build failure from another project, treat that React failure as an example.' },
  { index: 3, role: 'assistant', text: 'The React build fails with "Module not found: Cannot resolve ./installer".' },
  { index: 4, role: 'user', text: 'We must keep the Start export confirmation. The export button must stay hidden on an access page.' },
  { index: 5, role: 'assistant', text: 'The dark theme now covers the test card.' },
];

const model = CH.context.analyze(gemini, { title: 'CarryMyChat v0.15.0' });

test('the objective is the active project, not the example', () => {
  assert.match(model.objective.text, /CarryMyChat/);
  assert.doesNotMatch(model.objective.text, /React/);
});

test('an example React failure never becomes the active blocker', () => {
  assert.equal(model.activeBlockers.length, 0, JSON.stringify(model.activeBlockers));
  assert.ok(model.examples.some((item) => /React build fails/.test(item.text)));
});

test('a real failure with no proof is still active', () => {
  const chat = [
    { index: 0, role: 'user', text: 'I want to add a preview card to CarryMyChat.' },
    { index: 1, role: 'user', text: 'The panel build fails with a missing import in panel.js.' },
    { index: 2, role: 'assistant', text: 'Please paste the full error text.' },
  ];
  const local = CH.context.analyze(chat, { title: 'CarryMyChat' });
  assert.equal(local.activeBlockers.length, 1, JSON.stringify(local.activeBlockers));
  assert.match(local.activeBlockers[0].text, /panel build fails/);
});

test('a proven fix closes the problem', () => {
  const chat = [
    { index: 0, role: 'user', text: 'The panel build fails with a missing import in panel.js.' },
    { index: 1, role: 'assistant', text: 'I fixed the import in panel.js.' },
    { index: 2, role: 'user', text: 'The rebuild passed with no errors, so it works now.' },
  ];
  const local = CH.context.analyze(chat, { title: 'CarryMyChat' });
  assert.equal(local.activeBlockers.length, 0);
  assert.ok(local.resolved.length >= 1);
});

test('a quoted prompt is reference material', () => {
  const chat = [
    {
      index: 0,
      role: 'user',
      text: 'Improve the handoff prompt.\n\n```\nYou are a shell expert. The build fails on line 4.\n```',
    },
  ];
  const local = CH.context.analyze(chat, { title: 'Prompts' });
  assert.equal(local.activeBlockers.length, 0, JSON.stringify(local.activeBlockers));
});

test('decisions and corrections come from the user', () => {
  const chat = [
    { index: 0, role: 'user', text: 'Save each Reel under Downloads.' },
    { index: 1, role: 'user', text: 'Actually, use My Library for every Reel instead.' },
  ];
  const local = CH.context.analyze(chat, { title: 'Reels' });
  assert.ok(local.corrections.length >= 1);
  assert.ok(local.decisions.some((item) => /My Library/.test(item.text)));
});

test('the seven preview sections are in order', () => {
  const titles = CH.context.sections(model).map((section) => section.title);
  assert.equal(titles.join('|'), [
    'Current objective',
    'Progress so far',
    'Important decisions',
    'Previous attempts',
    'Current problem',
    'Relevant files',
    'Next step',
  ].join('|'));
});

test('readiness is red when an attachment is missing', () => {
  const ready = CH.context.readiness(model, {
    capture: { reachedStart: true },
    messages: gemini,
    files: { unavailable: ['shot.png'] },
  });
  assert.equal(ready.state, 'red');
  assert.equal(ready.label, 'Important information unavailable');
  assert.equal(ready.checks.length, 6);
});

test('readiness is green for a complete capture with no problem', () => {
  const chat = [
    { index: 0, role: 'user', text: 'I want to improve CarryMyChat. We must keep the confirm step.' },
    { index: 1, role: 'assistant', text: 'The rebuild passed and all tests passed.' },
  ];
  const local = CH.context.analyze(chat, { title: 'CarryMyChat' });
  const ready = CH.context.readiness(local, { capture: { reachedStart: true }, messages: chat, files: {} });
  assert.equal(ready.state, 'green', JSON.stringify(ready.checks));
});

test('the built handoff keeps the example out of the current problem', () => {
  const built = CH.bundle.build({
    messages: gemini,
    history: gemini,
    title: 'CarryMyChat v0.15.0',
    label: 'Gemini',
    site: 'gemini',
    capturedAt: '2026-12-11 10:00',
    redact: false,
    capture: { reachedStart: true, counts: { turns: gemini.length } },
    project: {},
  });
  const problem = built.handoff.split('## 5. Blockers')[1].split('## 6.')[0];
  const [active, reference] = problem.split('These failures are examples');
  assert.doesNotMatch(active, /React build fails/);
  assert.match(reference, /React build fails/);
  assert.match(built.transfer, /Not the current problem/);
  assert.match(built.transfer, /You are continuing an existing conversation/);
  assert.match(built.transfer, /You must keep the Start export confirmation|must keep the Start export confirmation/);
  assert.ok(built.modes.quick.length > 0);
  assert.equal(built.readiness.checks.length, 6);
});
