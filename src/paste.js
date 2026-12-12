/*
 * CarryMyChat — saving a handoff and pasting it into another AI chat.
 *
 * Two halves:
 *   1. A handoff is copied to the clipboard AND saved in chrome.storage.local,
 *      so a button on claude.ai or gemini.google.com can insert it without
 *      asking for clipboard-read permission.
 *   2. insert() types that text into the destination composer and then READS
 *      THE BOX BACK. It only reports success when the text is really there;
 *      otherwise the caller offers the clipboard or a .md download.
 *
 * Load order: shared.js, then this file, then the adapters and content.js.
 * Nothing at the top level touches document or chrome, so this file can also
 * be loaded in Node to check verify().
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});

  const STORAGE_KEY = 'lastHandoff';
  // chrome.storage.local allows 10 MB by default; keep the stored copy well
  // inside it. A 60k-token handoff is roughly 240k characters.
  const MAX_STORED_CHARS = 500000;

  function localStore() {
    try {
      return globalThis.chrome && chrome.storage ? chrome.storage.local : null;
    } catch {
      return null;
    }
  }

  const lastError = () => {
    try {
      return globalThis.chrome && chrome.runtime && chrome.runtime.lastError;
    } catch {
      return null;
    }
  };

  /**
   * Remember a handoff so the paste button on the destination site can find it.
   * Never throws: callers only lose the paste shortcut, never the export.
   *
   * @param {{text: string, source?: string, mode?: string, messages?: number, tokens?: number}} entry
   * @returns {Promise<boolean>} whether it was stored
   */
  async function remember(entry) {
    const store = localStore();
    const text = String((entry && entry.text) || '');
    if (!store || !text) return false;

    const record = {
      text: text.slice(0, MAX_STORED_CHARS),
      truncated: text.length > MAX_STORED_CHARS,
      source: String((entry && entry.source) || ''),
      mode: String((entry && entry.mode) || 'full'),
      messages: Number((entry && entry.messages) || 0),
      tokens: Number((entry && entry.tokens) || 0),
      savedAt: new Date().toISOString(),
    };

    try {
      await new Promise((resolve, reject) => {
        store.set({ [STORAGE_KEY]: record }, () => {
          const error = lastError();
          if (error) reject(new Error(error.message));
          else resolve();
        });
      });
      return true;
    } catch (error) {
      console.warn('[CarryMyChat] Could not save the handoff for pasting.', error);
      return false;
    }
  }

  /** @returns {Promise<object|null>} the last stored handoff, if any */
  async function recall() {
    const store = localStore();
    if (!store) return null;
    try {
      const data = await new Promise((resolve, reject) => {
        store.get(STORAGE_KEY, (items) => {
          const error = lastError();
          if (error) reject(new Error(error.message));
          else resolve(items || {});
        });
      });
      const record = data[STORAGE_KEY];
      return record && typeof record.text === 'string' && record.text ? record : null;
    } catch (error) {
      console.warn('[CarryMyChat] Could not read the saved handoff.', error);
      return null;
    }
  }

  /* ---------------------------------------------------------------- *
   * Reading and writing the destination composer
   * ---------------------------------------------------------------- */

  const normalize = (text) =>
    String(text || '')
      .replace(/\u00a0/g, ' ')
      .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .trim();

  /** Current text in the composer, whether it is a textarea or contenteditable. */
  function readBox(box) {
    if (!box) return '';
    if (typeof box.value === 'string') return box.value;
    return box.innerText || box.textContent || '';
  }

  /**
   * Does `actual` really contain `expected`?
   *
   * Rich editors reflow text (paragraph breaks collapse to spaces, trailing
   * whitespace vanishes), so the whole string is compared first, then a
   * signature from both ends. A truncated insert fails both checks.
   */
  function verify(expected, actual) {
    const want = normalize(expected);
    const got = normalize(actual);
    if (!want || !got) return false;
    if (got === want || got.includes(want)) return true;

    const edge = 90;
    if (want.length <= edge * 2) return false;
    return got.includes(want.slice(0, edge)) && got.includes(want.slice(-edge));
  }

  function caretToEnd(box) {
    try {
      if (typeof box.setSelectionRange === 'function' && typeof box.value === 'string') {
        box.setSelectionRange(box.value.length, box.value.length);
        return;
      }
      const range = document.createRange();
      range.selectNodeContents(box);
      range.collapse(false);
      const selection = document.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    } catch {
      // Placing the caret is a nicety; the insert attempts below still run.
    }
  }

  // Strategy 1: the browser's own text insertion, which is what typing and
  // pasting use. Works in ProseMirror (Claude) and Quill (Gemini) editors.
  function insertViaExec(box, text) {
    caretToEnd(box);
    return document.execCommand('insertText', false, text);
  }

  // Strategy 2: a real paste event carrying the text. Editors that ignore
  // execCommand often still handle paste.
  function insertViaPasteEvent(box) {
    let data;
    try {
      data = new DataTransfer();
      data.setData('text/plain', this.text);
    } catch {
      return false;
    }
    const event = new ClipboardEvent('paste', {
      clipboardData: data,
      bubbles: true,
      cancelable: true,
    });
    this.box.dispatchEvent(event);
    return true;
  }

  // Strategy 3: plain value assignment, for real <textarea> composers.
  function insertViaValue(box, text) {
    const start = box.value.length;
    box.setRangeText(text, start, start, 'end');
    box.dispatchEvent(
      new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }),
    );
    return true;
  }

  /**
   * Put a handoff into the destination composer and check that it landed.
   * Never throws for a missing box: the caller turns the reason into advice.
   *
   * @param {{getInputBox: () => Element|null}} adapter
   * @param {string} text
   * @returns {{ok: boolean, strategy?: string, length?: number, reason?: string}}
   */
  function insert(adapter, text) {
    if (!text) return { ok: false, reason: 'there was nothing to paste' };

    const box = adapter && typeof adapter.getInputBox === 'function'
      ? adapter.getInputBox()
      : null;
    if (!box) {
      return {
        ok: false,
        reason:
          "the message box was not found on this page (open a new chat, or the site's layout changed)",
      };
    }

    try {
      box.focus();
    } catch {
      // Not focusable in the usual way; the insert attempts still run.
    }

    const isField = typeof box.value === 'string' || box.tagName === 'TEXTAREA';
    const strategies = isField
      ? [
          { name: 'value', run: insertViaValue },
          { name: 'execCommand', run: insertViaExec },
        ]
      : [
          { name: 'execCommand', run: insertViaExec },
          { name: 'paste', run: insertViaPasteEvent },
        ];

    let lastReason = 'the editor did not accept the text';
    for (const strategy of strategies) {
      const before = readBox(box).length;
      try {
        if (strategy.run === insertViaPasteEvent) insertViaPasteEvent.call({ box, text });
        else strategy.run.call(null, box, text);
      } catch (error) {
        lastReason =
          (error && error.message) || 'the editor refused the text';
        continue;
      }

      const after = readBox(box);
      if (verify(text, after)) {
        return { ok: true, strategy: strategy.name, length: after.length };
      }

      // Text partly went in. Trying again would duplicate it, so stop here and
      // let the user keep, check or undo what is in the box.
      if (after.length > before + 40) {
        return {
          ok: false,
          strategy: strategy.name,
          length: after.length,
          reason:
            `only ${after.length.toLocaleString()} of ` +
            `${text.length.toLocaleString()} characters went in`,
        };
      }
    }

    return { ok: false, reason: lastReason };
  }

  CH.paste = {
    STORAGE_KEY,
    MAX_STORED_CHARS,
    remember,
    recall,
    readBox,
    verify,
    insert,
    normalize,
  };
})();
