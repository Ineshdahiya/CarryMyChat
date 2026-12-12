/*
 * Gemini adapter (gemini.google.com).
 *
 * Reads Gemini conversations (as a source) and pastes a saved handoff into
 * Gemini's prompt box (as a destination).
 *
 * Every selector this site depends on lives in SELECTORS below. If Gemini
 * redesigns, fix it here and reload the extension — nothing else changes.
 *
 * Selector notes (checked against gemini.google.com markup in 2026):
 *   - Gemini renders each exchange with custom elements: <user-query> for the
 *     human turn (prose in .query-text) and <model-response> for the reply
 *     (prose in <message-content>, historically also .model-response-text and
 *     .markdown).
 *   - The prompt box is a Quill editor inside <rich-textarea>; the editable
 *     element is div.ql-editor with contenteditable="true" and role="textbox",
 *     usually aria-label="Enter a prompt here".
 *   - A plain <textarea> is kept as the last fallback for older variants.
 */
(() => {
  'use strict';

  const CH = globalThis.CH;
  if (!CH) return;

  const SITE = {
    id: 'gemini',
    label: 'Gemini',
    hosts: ['gemini.google.com'],
  };

  // ---- selectors: the one block to edit when the page changes -------------
  const SELECTORS = {
    // One message. Tag names as well as classes, since the tags are the stable
    // part of Gemini's markup.
    // Only per-message elements: a container of the whole conversation would
    // swallow every turn (outermost() would keep just the container).
    turn: ['user-query', 'model-response', 'message-content'],
    user: 'user-query',
    assistant: 'model-response',
    userContent: ['.query-text', '.query-content', 'p'],
    assistantContent: ['message-content', '.model-response-text', '.markdown', '.response-content'],
    // The element that scrolls the conversation, used to load older turns.
    scroller: ['infinite-scroller', 'chat-window', 'main'],
    // Composer, used by insertText(). Most specific first.
    input: [
      'rich-textarea .ql-editor[contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      'rich-textarea div[contenteditable="true"]',
      '[aria-label="Enter a prompt here"]',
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
      '.cdk-visually-hidden',
      '[aria-hidden="true"]',
      '[hidden]',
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
      const wrapper = turn.matches(SELECTORS.user)
        ? turn
        : turn.closest(SELECTORS.user) || turn;
      return queryFirst(SELECTORS.userContent, wrapper) || wrapper;
    }
    const wrapper = turn.matches(SELECTORS.assistant)
      ? turn
      : turn.closest(SELECTORS.assistant) || turn;
    return queryFirst(SELECTORS.assistantContent, wrapper) || wrapper;
  }

  function getMessages() {
    const turns = collectTurns();

    if (!turns.length) {
      throw new Error(
        "Couldn't find any messages on this page. Gemini's layout may have changed — " +
          'open a conversation and try again.',
      );
    }

    const messages = [];
    const seen = new Set();

    for (const turn of turns) {
      const role = roleOf(turn);
      if (!role) continue;

      const text = CH.dom.toText(contentOf(turn, role), { skip: SELECTORS.skip });
      // Uploaded files are chips inside the turn, not part of the prose.
      const files = CH.dom.collectFiles(turn, { skip: SELECTORS.skip });
      if (!text && !files.length) continue;

      // Gemini appends to a reply while it streams; avoid double counting.
      const key = `${role}:${text.slice(0, 160)}:${files.map((file) => file.name).join(',')}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const message = { role, text, index: messages.length };
      if (files.length) message.files = files;
      messages.push(message);
    }

    if (!messages.length) {
      throw new Error(
        "Found the conversation but couldn't read any text from it. Gemini's " +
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

  // The prompt box on this page, or null when Gemini is still loading.
  function getInputBox() {
    for (const selector of SELECTORS.input) {
      const found = Array.from(document.querySelectorAll(selector)).filter(visible);
      if (found.length) return found[found.length - 1];
    }
    const generic = Array.from(document.querySelectorAll(SELECTORS.anyInput)).filter(visible);
    return generic.length ? generic[generic.length - 1] : null;
  }

  /**
   * Insert text into the prompt box and confirm it is there.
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
