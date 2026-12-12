/*
 * Claude adapter (claude.ai).
 *
 * Reads Claude conversations (as a source) and pastes a saved handoff into
 * Claude's composer (as a destination).
 *
 * Every selector this site depends on lives in SELECTORS below. If Claude
 * redesigns, fix it here and reload the extension — nothing else changes.
 *
 * Selector notes (checked against claude.ai markup in 2026):
 *   - A human turn is `[data-testid="user-message"]`, whose prose sits in
 *     `.whitespace-pre-wrap`.
 *   - Claude's replies carry `.font-claude-message` (older builds:
 *     `.font-claude-response`); the prose inside is `.standard-markdown`
 *     (older: `.prose`).
 *   - While a reply streams, its wrapper has data-is-streaming="true".
 *   - The composer is a ProseMirror contenteditable inside a <fieldset>. It has
 *     also been reachable by aria-label="Write your prompt to Claude" and
 *     data-testid="chat-input"; all are listed.
 */
(() => {
  'use strict';

  const CH = globalThis.CH;
  if (!CH) return;

  const SITE = {
    id: 'claude',
    label: 'Claude',
    hosts: ['claude.ai'],
  };

  // ---- selectors: the one block to edit when the page changes -------------
  const SELECTORS = {
    // One message. Several because the user and assistant markup differ.
    turn: [
      '[data-testid="user-message"]',
      '.font-claude-message',
      '.font-claude-response',
      '[data-testid="assistant-message"]',
      '[data-is-streaming]',
    ],
    user: '[data-testid="user-message"]',
    assistant:
      '.font-claude-message, .font-claude-response, [data-testid="assistant-message"]',
    // Prose inside a turn, most specific first.
    userContent: ['.whitespace-pre-wrap', 'p'],
    assistantContent: ['.standard-markdown', '.prose', '.markdown'],
    // The element that scrolls the conversation, used to load older turns.
    scroller: ['[data-testid="conversation"]', 'main', '.overflow-y-auto'],
    // Composer, used by insertText(). Most specific first.
    input: [
      'div[contenteditable="true"].ProseMirror',
      'fieldset div[contenteditable="true"]',
      '[aria-label="Write your prompt to Claude"]',
      '[data-testid="chat-input"]',
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]',
      'textarea',
    ],
    // Last-resort generic editor query if every input selector misses.
    anyInput: 'div[contenteditable="true"], [contenteditable="true"], textarea, [role="textbox"]',
    // Never read any of this.
    skip: [
      'button',
      'svg',
      'img[aria-hidden="true"]',
      '.sr-only',
      '[aria-hidden="true"]',
      '[hidden]',
      '[data-testid*="copy"]',
      '[data-testid*="action"]',
      'script',
      'style',
      'noscript',
    ].join(', '),
  };
  // ------------------------------------------------------------------------

  function isMatch(location = globalThis.location) {
    if (!location) return false;
    return SITE.hosts.includes(location.hostname.replace(/^www\./, ''));
  }

  function queryFirst(selectors, root = document) {
    for (const selector of selectors) {
      const found = root.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  // Drop candidates nested inside another candidate, so a turn and the prose
  // inside it are not read twice.
  function outermost(nodes) {
    const set = new Set(nodes);
    return nodes.filter((node) => {
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (set.has(parent)) return false;
      }
      return true;
    });
  }

  function collectTurns() {
    const found = new Set();
    for (const selector of SELECTORS.turn) {
      for (const node of document.querySelectorAll(selector)) found.add(node);
    }
    return outermost(Array.from(found)).filter((el) => el.getClientRects().length > 0);
  }

  function roleOf(turn) {
    if (turn.matches(SELECTORS.user) || turn.closest(SELECTORS.user)) return 'user';
    if (turn.matches(SELECTORS.assistant) || turn.closest(SELECTORS.assistant)) {
      return 'assistant';
    }
    return null;
  }

  function contentOf(turn, role) {
    if (role === 'user') {
      // The user message element itself holds the text; prefer its prose wrapper.
      const wrapper = turn.matches(SELECTORS.user)
        ? turn
        : turn.closest(SELECTORS.user) || turn;
      return queryFirst(SELECTORS.userContent, wrapper) || wrapper;
    }
    return queryFirst(SELECTORS.assistantContent, turn) || turn;
  }

  function getMessages() {
    const turns = collectTurns();

    if (!turns.length) {
      throw new Error(
        "Couldn't find any messages on this page. Claude's layout may have changed — " +
          'open a conversation and try again.',
      );
    }

    const messages = [];
    const seen = new Set();

    for (const turn of turns) {
      const role = roleOf(turn);
      if (!role) continue;

      const text = CH.dom.toText(contentOf(turn, role), { skip: SELECTORS.skip });
      // Uploaded files sit in a chip inside the turn, not in the prose.
      const files = CH.dom.collectFiles(turn, { skip: SELECTORS.skip });
      if (!text && !files.length) continue;

      // Claude re-renders while streaming, so the same text can appear twice.
      const key = `${role}:${text.slice(0, 160)}:${files.map((file) => file.name).join(',')}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const message = { role, text, index: messages.length };
      if (files.length) message.files = files;
      messages.push(message);
    }

    if (!messages.length) {
      throw new Error(
        "Found the conversation but couldn't read any text from it. Claude's " +
          'message markup may have changed.',
      );
    }

    return messages;
  }

  // Cheap count for polling while history loads.
  function countMessages() {
    return collectTurns().length;
  }

  function scrollsVertically(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    if (el.scrollHeight <= el.clientHeight + 40) return false;
    const overflow = getComputedStyle(el).overflowY;
    return overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay';
  }

  function getScroller() {
    const firstTurn = document.querySelector(SELECTORS.user) ||
      document.querySelector(SELECTORS.assistant);
    for (let el = firstTurn && firstTurn.parentElement; el; el = el.parentElement) {
      if (scrollsVertically(el)) return el;
    }

    const candidate = queryFirst(SELECTORS.scroller);
    if (candidate && scrollsVertically(candidate)) return candidate;

    return document.scrollingElement || document.documentElement;
  }

  function visible(el) {
    if (!el || el.disabled || el.readOnly) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (el.closest('[aria-hidden="true"], [hidden], [inert]')) return false;
    return el.getClientRects().length > 0;
  }

  // The message box on this page, or null when Claude is still loading.
  function getInputBox() {
    for (const selector of SELECTORS.input) {
      const found = Array.from(document.querySelectorAll(selector)).filter(visible);
      if (found.length) return found[found.length - 1];
    }
    const generic = Array.from(document.querySelectorAll(SELECTORS.anyInput)).filter(visible);
    return generic.length ? generic[generic.length - 1] : null;
  }

  /**
   * Insert text into the composer and confirm it is there.
   * @returns {{ok: boolean, strategy?: string, length?: number, reason?: string}}
   */
  function insertText(text) {
    if (!CH.paste) {
      return { ok: false, reason: 'the paste module did not load (reload the extension)' };
    }
    return CH.paste.insert({ getInputBox }, text);
  }

  CH.adapters[SITE.id] = {
    id: SITE.id,
    label: SITE.label,
    hosts: SITE.hosts,
    selectors: SELECTORS,
    canExport: true,
    canPaste: true,
    isMatch,
    getMessages,
    countMessages,
    getScroller,
    getInputBox,
    insertText,
  };
})();
