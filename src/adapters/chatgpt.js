/*
 * ChatGPT adapter (chatgpt.com / chat.openai.com).
 *
 * Every selector this site depends on lives in SELECTORS below. If ChatGPT
 * redesigns, fix it here and reload the extension — nothing else needs to
 * change.
 *
 * Selector notes (checked against live ChatGPT markup in 2026):
 *   - A turn is a <section data-testid="conversation-turn-N"> with
 *     data-turn="user|assistant". Older builds used <article>, so both are kept.
 *   - The message itself carries data-message-author-role="user|assistant".
 *     Some 2026 builds also expose [data-chatgpt-search-unit-key="…:user"],
 *     which is why that is a fallback candidate for a turn.
 *   - Assistant prose lives in .markdown (older builds: .prose). User prose
 *     lives in .whitespace-pre-wrap.
 *   - Code is normally <pre><code class="language-x">; newer builds may mount a
 *     CodeMirror editor (.cm-editor > .cm-content > .cm-line).
 *   - Decorative UI (copy/regenerate buttons, icons, screen-reader-only labels
 *     such as "You said:") is filtered out by SKIP.
 */
(() => {
  'use strict';

  const CH = globalThis.CH;
  if (!CH) return;

  const SITE = {
    id: 'chatgpt',
    label: 'ChatGPT',
    hosts: ['chatgpt.com', 'chat.openai.com'],
  };

  // ---- selectors: the one block to edit when the page changes -------------
  const SELECTORS = {
    // One conversation turn. Tried in order; the first list that matches wins.
    turn: [
      'section[data-testid^="conversation-turn-"]',
      'article[data-testid^="conversation-turn-"]',
      'div[data-testid^="conversation-turn-"]',
      'div[data-testid="conversation-turn"]',
      '[data-turn="user"], [data-turn="assistant"]',
      '[data-chatgpt-search-unit-key$=":user"], [data-chatgpt-search-unit-key$=":assistant"]',
      '[data-message-author-role]',
    ],
    // Element that owns the role attribute, inside a turn.
    roleHolder: '[data-message-author-role]',
    // Content root inside the role element, most specific first.
    content: [
      '.markdown',
      '.prose',
      '[class*="markdown"]',
      '.whitespace-pre-wrap',
      '[data-message-content]',
    ],
    // The element that scrolls the conversation. Older messages are loaded
    // lazily by scrolling this to the top.
    scroller: [
      '#thread',
      'main',
      '[data-scrollable]',
      '[data-testid="conversation-panel"]',
      '[class*="react-scroll-to-bottom"]',
      '[class*="overflow-y-auto"]',
    ],
    // Composer, used by insertText().
    input: [
      '#prompt-textarea',
      'form [contenteditable="true"]',
      'div[contenteditable="true"][data-placeholder]',
      'textarea[data-id="root"]',
    ],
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
      '[data-testid*="turn-actions"]',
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

  function queryAllFirst(selectors, root = document) {
    for (const selector of selectors) {
      const found = root.querySelectorAll(selector);
      if (found.length) return Array.from(found);
    }
    return [];
  }

  // Drop candidates nested inside another candidate, so a turn and the message
  // element inside it are not read twice.
  function outermost(nodes) {
    const set = new Set(nodes);
    return nodes.filter((node) => {
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (set.has(parent)) return false;
      }
      return true;
    });
  }

  /**
   * Who spoke. Metadata only.
   *
   * A user can paste code and an assistant can answer in plain prose, so the
   * shape of the text must never decide the role. When no attribute says who
   * spoke the turn is 'unknown' and is reported as such, rather than guessed.
   */
  function roleOf(turn) {
    const holder = turn.matches(SELECTORS.roleHolder)
      ? turn
      : turn.querySelector(SELECTORS.roleHolder);
    const fromHolder = holder && holder.getAttribute('data-message-author-role');
    if (fromHolder === 'user' || fromHolder === 'assistant') return fromHolder;

    const fromTurn = turn.getAttribute('data-turn');
    if (fromTurn === 'user' || fromTurn === 'assistant') return fromTurn;

    const unit = turn.getAttribute('data-chatgpt-search-unit-key') || '';
    if (unit.endsWith(':user')) return 'user';
    if (unit.endsWith(':assistant')) return 'assistant';

    return 'unknown';
  }

  /** The element that holds the role attribute, if the turn has one. */
  function holderOf(turn, role) {
    if (turn.matches(SELECTORS.roleHolder)) return turn;
    const holders = Array.from(turn.querySelectorAll(SELECTORS.roleHolder));
    return holders.find((el) => el.getAttribute('data-message-author-role') === role) || holders[0] || null;
  }

  /**
   * Read one turn.
   *
   * The content class is only a hint: when it matches nothing, or matches an
   * empty element, the whole turn is read instead (minus buttons and hidden
   * chrome). That is what keeps replies from vanishing when ChatGPT renames
   * .markdown — the turn itself is always there.
   */
  function readTurn(turn) {
    const role = roleOf(turn);
    const holder = holderOf(turn, role);
    const scope = holder || turn;
    const root = queryFirst(SELECTORS.content, scope);

    let text = root ? CH.dom.toText(root, { skip: SELECTORS.skip }) : '';
    if (!text) {
      // Only the page chrome is skipped here: skipping the role holder too would
      // throw away the message body, which is what hid replies in 0.8.1.
      text = CH.dom.toText(turn, { skip: SELECTORS.skip });
    }

    const files = CH.dom.collectFiles(turn, { skip: SELECTORS.skip });
    // A real message id survives re-renders; data-testid only encodes position,
    // so it is not used as an identity.
    const id =
      (holder && holder.getAttribute('data-message-id')) ||
      turn.getAttribute('data-message-id') ||
      turn.getAttribute('data-turn-id') ||
      '';

    return { role, text, files, id };
  }

  /** How many of each role the page currently shows, for capture warnings. */
  function roleCensus() {
    const nodes = outermost(Array.from(document.querySelectorAll(SELECTORS.roleHolder)));
    const counts = { user: 0, assistant: 0, unknown: 0 };
    for (const node of nodes) {
      const role = node.getAttribute('data-message-author-role');
      if (role === 'user' || role === 'assistant') counts[role] += 1;
      else counts.unknown += 1;
    }
    return counts;
  }

  function getMessages() {
    let turns = outermost(
      queryAllFirst(SELECTORS.turn).filter(
        (el) => el.getClientRects().length > 0 || el.querySelector(SELECTORS.roleHolder),
      ),
    );

    if (!turns.length) {
      // Last resort: read the message elements directly, wherever they are.
      turns = outermost(Array.from(document.querySelectorAll(SELECTORS.roleHolder)));
    }

    if (!turns.length) {
      if (blockedNotice()) {
        throw new Error(
          "This page says you don't have access to this conversation. Log in to the account that owns it, or open the share link, then try again.",
        );
      }
      throw new Error(
        "Couldn't find any messages on this page. ChatGPT's layout may have changed — open a conversation and try again.",
      );
    }

    const messages = [];
    const seen = new Set();

    for (const turn of turns) {
      const read = readTurn(turn);
      // A turn with no text and no attachment carries nothing a handoff can use.
      if (!read.text && !read.files.length) continue;

      if (read.id) {
        if (seen.has(read.id)) continue;
        seen.add(read.id);
      }

      // No text-based collapsing here: a real message id is the only identity.
      // A user who sends the same instruction twice keeps both turns.
      const message = { role: read.role, text: read.text, index: messages.length };
      if (read.id) message.id = read.id;
      if (read.files.length) message.files = read.files;
      messages.push(message);
    }

    // Still nothing from the replies, although the page has them: read the
    // message elements directly instead of the turn wrappers.
    const roles = new Set(messages.map((message) => message.role));
    if (!roles.has('assistant') && roleCensus().assistant > 0) {
      const direct = readFromHolders();
      if (direct.some((message) => message.role === 'assistant')) return renumber(direct);
    }

    if (!messages.length) {
      throw new Error(
        "Found the conversation but couldn't read any text from it. ChatGPT's message markup may have changed.",
      );
    }

    return messages;
  }

  /**
   * Second pass: read the role-bearing message elements wherever they are.
   *
   * A turn wrapper that loses its role attribute makes every message look like
   * the same speaker, or hides the replies completely. When that happens, the
   * message elements themselves are still correct, so read those instead.
   */
  function readFromHolders() {
    const holders = outermost(Array.from(document.querySelectorAll(SELECTORS.roleHolder)));
    const messages = [];
    const seen = new Set();

    for (const holder of holders) {
      const role = holder.getAttribute('data-message-author-role');
      if (role !== 'user' && role !== 'assistant') continue;

      const root = queryFirst(SELECTORS.content, holder);
      let text = root ? CH.dom.toText(root, { skip: SELECTORS.skip }) : '';
      if (!text) {
        text = CH.dom.toText(holder, { skip: SELECTORS.skip });
      }
      const files = CH.dom.collectFiles(holder, { skip: SELECTORS.skip });
      if (!text && !files.length) continue;

      const id = holder.getAttribute('data-message-id') || '';
      if (id) {
        if (seen.has(id)) continue;
        seen.add(id);
      }

      const message = { role, text, index: messages.length };
      if (id) message.id = id;
      if (files.length) message.files = files;
      messages.push(message);
    }

    return messages;
  }

  function renumber(messages) {
    messages.forEach((message, index) => {
      message.index = index;
    });
    return messages;
  }

  // A cheap count for polling while history loads, without reading any text.
  function countMessages() {
    return outermost(queryAllFirst(SELECTORS.turn)).length;
  }

  // Pages that show one of these have no conversation this account can read.
  // Reporting a changed layout there sends the user to fix the wrong thing.
  const BLOCKED = [
    /don'?t have access to this conversation/i,
    /make sure you'?re logged in to the right account/i,
    /ask the conversation owner/i,
    /send you a share link/i,
    /conversation (?:is )?(?:not found|unavailable|deleted)/i,
    /you need to (?:log|sign) in/i,
  ];

  /**
   * The access or login message on the page, when there is no thread to read.
   * Returns '' on a normal chat, including a new chat with no messages yet.
   */
  function blockedNotice() {
    try {
      // Only a turn with real text can hold a conversation. Empty shells left
      // by the SPA must not hide an access message.
      const readable = queryAllFirst(SELECTORS.turn).some(
        (turn) => (turn.textContent || '').trim().length > 0,
      );
      if (readable) return '';
    } catch {
      return '';
    }

    // The refusal can sit in an alert above the thread, outside <main>, so
    // every place that shows page text is checked.
    const places = [
      document.querySelector('[role="alert"]'),
      document.querySelector('[role="status"]'),
      document.querySelector('main'),
      document.body,
    ];
    for (const place of places) {
      if (!place) continue;
      const text = (place.innerText || place.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 20000) continue;
      if (BLOCKED.some((pattern) => pattern.test(text))) return text.slice(0, 240);
    }
    return '';
  }

  function scrollsVertically(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    if (!(Number(el.scrollHeight) > Number(el.clientHeight) + 40)) return false;
    const overflow = getComputedStyle(el).overflowY;
    return overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay';
  }

  /**
   * The element that scrolls the conversation.
   *
   * Long project chats mount only the turns near the viewport; older turns are
   * fetched when *this* element reaches the top. Picking the wrong element (the
   * page, or a wrapper that never scrolls) means history never loads, so every
   * scrollable ancestor and every configured candidate is collected and the
   * tallest one wins — that is the thread, not the composer or the sidebar.
   */
  function getScroller() {
    const candidates = [];
    const add = (el) => {
      if (el && !candidates.includes(el)) candidates.push(el);
    };

    const firstTurn = queryFirst(SELECTORS.turn);
    for (let el = firstTurn && firstTurn.parentElement; el; el = el.parentElement) add(el);
    for (const selector of SELECTORS.scroller) {
      try {
        for (const found of document.querySelectorAll(selector)) add(found);
      } catch {
        // A selector this build cannot parse must not break the capture.
      }
    }

    let best = null;
    for (const el of candidates) {
      if (!scrollsVertically(el)) continue;
      if (!best || Number(el.scrollHeight) > Number(best.scrollHeight)) best = el;
    }
    if (best) return best;

    // A page-level chat: only when the document itself is the tall part.
    const root = document.scrollingElement || document.documentElement;
    if (root && Number(root.scrollHeight) > (Number(window.innerHeight) || 0) + 40) return root;

    return firstTurn ? firstTurn.parentElement : root;
  }

  /** Cheap change signal while scrolling: no message text is read. */
  function peek() {
    const turns = outermost(queryAllFirst(SELECTORS.turn));
    const edge = (turn) => {
      if (!turn) return '';
      const holder = turn.querySelector(SELECTORS.roleHolder) || turn;
      return (
        holder.getAttribute('data-message-id') ||
        turn.getAttribute('data-message-id') ||
        turn.getAttribute('data-testid') ||
        ''
      );
    };
    return { count: turns.length, first: edge(turns[0]), last: edge(turns[turns.length - 1]) };
  }

  function getInputBox() {
    return queryFirst(SELECTORS.input);
  }

  function insertText(text) {
    const box = getInputBox();
    if (!box) {
      throw new Error("Couldn't find the message box on this page.");
    }
    box.focus();
    const inserted = document.execCommand('insertText', false, text);
    box.dispatchEvent(
      new InputEvent('input', { bubbles: true, cancelable: false, data: text }),
    );
    return inserted;
  }

  CH.adapters[SITE.id] = {
    id: SITE.id,
    label: SITE.label,
    hosts: SITE.hosts,
    selectors: SELECTORS,
    isMatch,
    getMessages,
    countMessages,
    notice: blockedNotice,
    roleCensus,
    peek,
    getScroller,
    getInputBox,
    insertText,
  };
})();
