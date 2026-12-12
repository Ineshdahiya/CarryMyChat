/*
 * CarryMyChat — capture the whole conversation.
 *
 * Long chats (ChatGPT project threads especially) do not keep every turn in the
 * page. The site mounts the turns near the viewport and unmounts the rest, then
 * mounts older ones while you scroll up. Two consequences shaped this file:
 *
 *   1. The number of mounted turns is NOT a measure of how much history is
 *      loaded, so it cannot be the only "did anything happen" signal.
 *   2. A single read at the end — after the scroll has been put back — sees
 *      only the turns that are mounted at that moment next to the old position.
 *      That is how a 60-turn project chat reached the panel as "1 message ·
 *      1 AI reply" in 0.11.0: the scroll pass only *counted* turns, and the one
 *      read afterwards ran on the tail of the page.
 *
 * So this walks up the conversation in viewport-sized steps, reads every pass
 * while its turns are still mounted, merges the passes by turn identity, and
 * only then restores the scroll position. A stop (time limit, cancel, no
 * scroller) keeps what was recovered and reports the gap instead of silently
 * handing over a fragment.
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});

  const DEFAULTS = {
    // How often a scroll pass re-reads the page.
    pollMs: 350,
    // Consecutive unchanged reads that mean "nothing older is coming".
    stablePolls: 3,
    // Extra wait in place while a lazy loader is still fetching history.
    settleMs: 800,
    // Share of the viewport moved per pass. One viewport is the largest step
    // that cannot skip a screen of turns.
    stepRatio: 0.85,
    // Hard stop on the number of passes, so a huge chat cannot spin forever.
    maxPasses: 150,
    timeoutMs: 45000,
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Keys built once per pass; the map keeps the merge stable on a resume.
  const keyCache = new WeakMap();
  function keysFor(messageList) {
    if (!keyCache.has(messageList)) keyCache.set(messageList, keysForPass(messageList));
    return keyCache.get(messageList);
  }

  const isPageScroll = (box) =>
    !box ||
    box === document.scrollingElement ||
    box === document.documentElement ||
    box === document.body;

  function readScroll(box) {
    try {
      return isPageScroll(box) ? window.scrollY || 0 : Number(box.scrollTop) || 0;
    } catch {
      return 0;
    }
  }

  function writeScroll(box, top) {
    try {
      if (isPageScroll(box)) window.scrollTo(0, top);
      else box.scrollTop = top;
      // Frameworks load history on the event, not only on the movement.
      const target = isPageScroll(box) ? document : box;
      if (target && typeof target.dispatchEvent === 'function') {
        target.dispatchEvent(new Event('scroll', { bubbles: true }));
      }
    } catch {
      // A scroller that cannot be written is reported, not fatal.
    }
  }

  function scrollHeightOf(box) {
    try {
      if (isPageScroll(box)) {
        return Math.max(
          (document.documentElement && document.documentElement.scrollHeight) || 0,
          (document.body && document.body.scrollHeight) || 0,
        );
      }
      return Number(box.scrollHeight) || 0;
    } catch {
      return 0;
    }
  }

  function viewportOf(box) {
    try {
      if (isPageScroll(box)) return Number(window.innerHeight) || 800;
      return Number(box.clientHeight) || Number(window.innerHeight) || 800;
    } catch {
      return 800;
    }
  }

  function countTurns(adapter) {
    try {
      if (typeof adapter.countMessages === 'function') return adapter.countMessages();
      return adapter.getMessages().length;
    } catch {
      return 0;
    }
  }

  /**
   * Collapse repeats of one message, and nothing else.
   *
   * Only a real message id is trustworthy: two turns with the same id are the
   * same turn seen twice. Text is not identity — a user may legitimately send
   * the same instruction twice — so identical turns without ids are kept.
   */
  function dedupe(messages) {
    const out = [];
    const ids = new Set();
    for (const message of messages || []) {
      if (!message) continue;
      if (message.id) {
        if (ids.has(message.id)) continue;
        ids.add(message.id);
      }
      out.push(message);
    }
    return out;
  }

  function keyFor(message) {
    if (message.id) return `id:${message.id}`;
    const files = (message.files || [])
      .map((file) => file.name || file.url || '')
      .join(',');
    return `tx:${message.role || '?'}|${String(message.text || '').trim()}|${files}`;
  }

  /** Keys for one pass, so two identical turns inside it stay two turns. */
  function keysForPass(messages) {
    const counts = new Map();
    return messages.map((message) => {
      const base = keyFor(message);
      const seen = (counts.get(base) || 0) + 1;
      counts.set(base, seen);
      return seen === 1 ? base : `${base}#${seen}`;
    });
  }

  /**
   * Merge one scroll pass into the turns already recovered.
   *
   * A pass is a contiguous window of the conversation. When it overlaps what is
   * known, the overlap anchors it: unknown turns before the first anchor are
   * older and go in front, the rest go in after the turn they follow. With no
   * overlap at all, the direction of travel decides (scrolling up finds older
   * turns).
   *
   * @returns {number} how many turns this pass added
   */
  function mergePass(merged, pass, keys, olderFirst) {
    if (!pass.length) return 0;

    const asEntry = (message, index) => ({ key: keys[index], message });

    if (!merged.length) {
      for (let index = 0; index < pass.length; index += 1) {
        merged.push(asEntry(pass[index], index));
      }
      return pass.length;
    }

    const at = new Map();
    merged.forEach((entry, index) => {
      if (!at.has(entry.key)) at.set(entry.key, index);
    });
    const known = keys.map((key) => (at.has(key) ? at.get(key) : -1));
    const firstKnown = known.findIndex((index) => index >= 0);

    if (firstKnown === -1) {
      const block = pass.map(asEntry);
      if (olderFirst) merged.unshift(...block);
      else merged.push(...block);
      return block.length;
    }

    let added = 0;
    if (firstKnown > 0) {
      const block = pass.slice(0, firstKnown).map((message, index) => asEntry(message, index));
      merged.splice(known[firstKnown], 0, ...block);
      added += block.length;
    }

    let shift = firstKnown;
    let cursor = known[firstKnown] + shift;
    for (let index = firstKnown + 1; index < pass.length; index += 1) {
      if (known[index] >= 0) {
        cursor = known[index] + shift;
        continue;
      }
      merged.splice(cursor + 1, 0, asEntry(pass[index], index));
      cursor += 1;
      shift += 1;
      added += 1;
    }
    return added;
  }

  function roleCounts(messages) {
    const counts = { user: 0, assistant: 0, unknown: 0 };
    for (const message of messages) {
      const role = message.role === 'user' || message.role === 'assistant' ? message.role : 'unknown';
      counts[role] += 1;
    }
    return counts;
  }

  /** How many replies the page itself appears to show, when the adapter knows. */
  function visibleCensus(adapter) {
    try {
      if (typeof adapter.roleCensus === 'function') return adapter.roleCensus();
    } catch {
      // A census is a nicety; the capture does not depend on it.
    }
    return null;
  }

  /** Cheap "did the page change" reading: no message text is read. */
  function signatureOf(adapter, box) {
    let peek = null;
    try {
      if (typeof adapter.peek === 'function') peek = adapter.peek();
    } catch {
      peek = null;
    }
    const count = peek && Number.isFinite(peek.count) ? peek.count : countTurns(adapter);
    return [
      count,
      (peek && peek.first) || '',
      (peek && peek.last) || '',
      scrollHeightOf(box),
    ].join('|');
  }

  /**
   * The element holding one known turn, when the site still has it mounted.
   *
   * Used to put the viewport back on the oldest recovered turn before a resume:
   * scrolling from there is what makes the site load the turns just above it.
   */
  function turnElement(id) {
    if (!id) return null;
    const value = String(id);
    const escaped =
      globalThis.CSS && typeof globalThis.CSS.escape === 'function'
        ? globalThis.CSS.escape(value)
        : value.replace(/["\\]/g, '\\$&');
    const selectors = [
      `[data-message-id="${escaped}"]`,
      `[data-turn-id="${escaped}"]`,
      `[data-testid="conversation-turn-${escaped}"]`,
      `[data-testid="${escaped}"]`,
    ];
    for (const selector of selectors) {
      try {
        const found = document.querySelector(selector);
        if (found) return found;
      } catch {
        // A selector the fake DOM cannot parse must not break a resume.
      }
    }
    return null;
  }

  /**
   * Put the viewport back on the oldest turn we already have.
   *
   * The site loads history relative to what is mounted, so continuing from the
   * bottom would just re-read the newest turns. When the anchor turn is gone
   * (the page re-rendered), the capture rescans from wherever it is and merges
   * by identity instead of pretending it resumed exactly.
   */
  async function anchorAtOldest(box, id, settleMs) {
    const element = turnElement(id);
    if (!element) return false;
    try {
      if (typeof element.scrollIntoView === 'function') {
        element.scrollIntoView({ block: 'center' });
      } else if (box && typeof box.scrollTop === 'number') {
        // No scrollIntoView in a minimal DOM: move to the top instead.
        box.scrollTop = 0;
      }
    } catch {
      return false;
    }
    await sleep(settleMs || 120);
    return true;
  }

  /**
   * @param {object} options
   * @param {object} options.adapter
   * @param {(state: {phase: string, turns: number, note?: string}) => void} [options.onProgress]
   * @param {() => boolean} [options.isCancelled]
   * @param {object} [options.config]
   * @param {{messages: object[], info?: object}} [options.resume] turns recovered by an
   *   earlier run that stopped at the time limit; older turns are added in front
   * @returns {Promise<{messages: object[], info: object}>}
   */
  async function run(options) {
    const adapter = options.adapter;
    const config = { ...DEFAULTS, ...(options.config || {}) };
    const report = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const cancelled = typeof options.isCancelled === 'function' ? options.isCancelled : () => false;

    let box = null;
    try {
      if (typeof adapter.getScroller === 'function') box = adapter.getScroller();
    } catch {
      box = null;
    }

    const startedAt = readScroll(box);
    const pageStart = window.scrollY;
    const visibleAtStart = countTurns(adapter);

    // A resume starts from the turns already recovered, never from an empty
    // list: a second timeout must not lose the first run's work.
    const previous = options.resume && Array.isArray(options.resume.messages)
      ? options.resume.messages.filter(Boolean)
      : [];
    const previousKeys = keysForPass(previous);
    const merged = previous.map((message, index) => ({
      key: previousKeys[index],
      message,
    }));
    const resumed = merged.length > 0;
    const stats = { passes: 0, added: 0, scrolled: false, resumed };
    let stopReason = 'top';
    let readError = null;
    let anchored = false;
    let failedAnchor = false;
    let reachedTop = false;

    report({ phase: 'loading', turns: merged.length });

    function takePass(olderFirst) {
      let pass;
      try {
        pass = adapter.getMessages() || [];
      } catch (error) {
        // A pass that fails mid-scroll (a re-render ate the container) keeps
        // what was already recovered instead of failing the whole capture.
        readError = error;
        return 0;
      }
      pass = dedupe(pass).filter(
        (message) => message.text || (message.files || []).length,
      );
      if (!pass.length) return 0;
      const added = mergePass(merged, pass, keysForPass(pass), olderFirst);
      stats.passes += 1;
      stats.added += added;
      return added;
    }

    try {
      // What the page shows before anything moves: the user's current view.
      takePass(false);
      report({ phase: 'loading', turns: merged.length });

      if (resumed) {
        const oldest = merged[0].message;
        const id = oldest.id || '';
        anchored = await anchorAtOldest(box, id, config.pollMs);
        failedAnchor = !anchored;
        // The turns around the oldest known one either overlap it (and anchor
        // the merge) or are new and go in front.
        takePass(true);
        report({ phase: 'loading', turns: merged.length });
      }

      const deadline = Date.now() + config.timeoutMs;
      let stagnant = 0;
      let lastSignature = signatureOf(adapter, box);
      const step = Math.max(
        200,
        Math.round(viewportOf(box) * config.stepRatio),
      );

      while (Date.now() < deadline) {
        if (cancelled()) {
          stopReason = 'cancelled';
          break;
        }
        if (stats.passes >= config.maxPasses) {
          stopReason = 'passes';
          break;
        }

        const before = readScroll(box);
        const target = Math.max(0, before - step);
        if (target !== before) stats.scrolled = true;
        writeScroll(box, target);
        await sleep(config.pollMs);

        const signature = signatureOf(adapter, box);
        if (signature !== lastSignature) {
          lastSignature = signature;
          const added = takePass(true);
          stagnant = 0;
          report({ phase: 'loading', turns: merged.length });
          if (added) continue;
        } else {
          stagnant += 1;
        }

        // Nothing new yet. Either the scroller is already at the top and the
        // site is still mounting history, or there is genuinely nothing older.
        if (stagnant >= config.stablePolls) {
          const atTop = readScroll(box) <= 1;
          if (!atTop) {
            // The last step may have been smaller than a screen; finish the
            // climb before concluding the history is complete.
            writeScroll(box, 0);
            await sleep(config.pollMs);
            stagnant = 0;
            lastSignature = signatureOf(adapter, box);
            takePass(true);
            continue;
          }
          stopReason = 'top';
          reachedTop = true;
          break;
        }
        // Stay put a moment longer: a lazy loader needs time, and jumping away
        // would cancel the request it just made.
        await sleep(config.settleMs);
      }

      if (stopReason === 'top' && Date.now() >= deadline) stopReason = 'timeout';
    } finally {
      // Put the page back, even if reading failed or the user cancelled.
      try {
        writeScroll(box, startedAt);
        if (!isPageScroll(box) && window.scrollY !== pageStart) window.scrollTo(0, pageStart);
      } catch {
        // Scrolling back is best effort.
      }
    }

    report({ phase: 'reading', turns: merged.length });

    const messages = merged.map((entry) => entry.message);
    messages.forEach((message, index) => {
      message.index = index;
    });

    if (!messages.length) {
      const fatal = new Error(
        readError && readError.message
          ? readError.message
          : "Found the conversation but couldn't read any text from it. ChatGPT's message markup may have changed.",
      );
      fatal.captureFatal = true;
      throw fatal;
    }

    const counts = roleCounts(messages);
    const census = visibleCensus(adapter);
    const gaps = [];
    const notes = [];
    const height = scrollHeightOf(box);
    const viewport = viewportOf(box);

    // Complete means there is evidence, not that the loop ended quietly: the
    // scroller reached its top and no older turn arrived for several passes.
    const reachedStart = stopReason === 'top' && reachedTop && !readError;
    if (failedAnchor && resumed) {
      notes.push(
        'The oldest recovered turn was no longer mounted, so the resume rescanned the page and merged the passes by turn identity.',
      );
    }

    if (stopReason === 'timeout') {
      gaps.push(
        `History loading hit the ${Math.round(config.timeoutMs / 1000)}s limit after ${stats.passes} scroll passes; the oldest turns above the first captured turn may be missing.` +
          ' "Continue loading older messages" picks up from the oldest turn already captured.',
      );
    }
    if (stopReason === 'passes') {
      gaps.push(
        `Capture stopped after ${config.maxPasses} scroll passes; the oldest turns above the first captured turn may be missing.`,
      );
    }
    if (stopReason === 'cancelled') {
      gaps.push('Capture was cancelled; only the turns recovered so far are included.');
    }
    if (counts.assistant === 0 && census && census.assistant > 0) {
      gaps.push(
        `The page shows ${census.assistant} reply(s) but none were captured — this is a reading problem, not an empty chat. ` +
          'Use "Copy diagnostics" and try again after reloading the page.',
      );
    }
    if (counts.user === 0 && counts.assistant > 0) {
      gaps.push(
        'No user turn was captured, only replies, so the task is missing. The conversation may still be loading.',
      );
    }
    if (
      census &&
      (census.user > counts.user + 1 || census.assistant > counts.assistant + 1)
    ) {
      gaps.push(
        `The page currently shows ${census.user} user and ${census.assistant} assistant turn(s), more than the ` +
          `${counts.user} and ${counts.assistant} that were read.`,
      );
    }
    if (!stats.scrolled && messages.length <= 2 && height > viewport * 1.5) {
      gaps.push(
        'The conversation could not be scrolled, so only the turns on screen were read. Reload the page and try again.',
      );
    }
    if (counts.unknown) {
      notes.push(
        `${counts.unknown} turn(s) have an unclear speaker and are marked "unknown" in the transcript.`,
      );
    }
    if (readError) {
      notes.push(
        `One scroll pass could not be read (${readError.message || readError}); the turns recovered around it are kept.`,
      );
    }

    const first = messages[0];
    const last = messages[messages.length - 1];
    const info = {
      method: 'scroll passes up the conversation, merged by turn identity',
      stopReason,
      turns: messages.length,
      byRole: counts,
      counts: {
        visibleAtStart,
        turnsAtEnd: countTurns(adapter),
        scrollPasses: stats.passes,
        turns: messages.length,
        user: counts.user,
        assistant: counts.assistant,
      },
      // The start of the active branch was reached, or it was not. Every export
      // reads this instead of guessing from the turn count.
      reachedStart,
      evidence: reachedStart
        ? 'the scroller reached the top and no older turn loaded for several passes'
        : 'history loading stopped before the top of the conversation',
      resumedFrom: resumed && options.resume && options.resume.info
        ? {
            turns: previous.length,
            firstTurn: CH.bundle.turnIdOf(previous[0], 0),
            stopReason: String((options.resume.info && options.resume.info.stopReason) || ''),
          }
        : null,
      resumed,
      partial: !(reachedStart && gaps.length === 0),
      gaps,
      warnings: [...gaps, ...notes],
      firstTurn: first ? CH.bundle.turnIdOf(first, 0) : '',
      lastTurn: last ? CH.bundle.turnIdOf(last, messages.length - 1) : '',
      // Enough to continue later, even after the page re-renders.
      resume: {
        oldestTurnId: first ? CH.bundle.turnIdOf(first, 0) : '',
        oldestIndex: 0,
        turns: messages.length,
        stopReason,
        passes: stats.passes,
        anchored,
      },
      census: census || null,
      scrolled: stats.scrolled,
    };

    report({
      phase: 'done',
      turns: messages.length,
      note: gaps[0] || '',
      reachedStart,
    });
    return { messages, info };
  }

  CH.capture = { run, dedupe, roleCounts, mergePass, keysForPass, turnElement, anchorAtOldest };
})();
