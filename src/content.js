/*
 * CarryMyChat — content script.
 *
 * Inject a small floating button into a shadow root (so site CSS cannot touch
 * it). What it does depends on the site:
 *
 *   - Source sites (ChatGPT today): load the whole conversation, then open the
 *     export panel. The panel selects messages, filters them, and gives
 *     Copy / Export locally. The handoff is also saved for the other site.
 *   - Destination sites (Claude, Gemini): paste the last saved handoff into the
 *     composer, read the box back to be sure it landed, and fall back to the
 *     clipboard or a .md download when it did not.
 */
(() => {
  'use strict';

  const CH = globalThis.CH;
  if (!CH || !CH.adapters || !CH.handoff) return;

  const HOST_ID = 'chat-handoff-root';

  // ---- tunables -----------------------------------------------------------
  const CONFIG = {
    // A handoff over this estimate is copied as the summary prompt plus the
    // last CONFIG.tailMessages messages instead of the whole transcript.
    maxTokens: 60000,
    // Messages kept word for word in that shorter handoff.
    tailMessages: 10,
    // Opening messages kept when the earlier part could not be summarized.
    headMessages: 2,
    // History loading: how often the message count is read, how many
    // consecutive unchanged reads count as "no more history", and the hard
    // stop for the whole scroll.
    pollMs: 700,
    stablePolls: 3,
    scrollTimeoutMs: 45000,
  };

  if (document.getElementById(HOST_ID)) return;

  const adapter = Object.values(CH.adapters).find((candidate) => {
    try {
      return candidate.isMatch();
    } catch {
      return false;
    }
  });
  if (!adapter) return;

  const canExport = typeof adapter.getMessages === 'function';
  const canPaste =
    typeof adapter.insertText === 'function' && typeof adapter.getInputBox === 'function';
  if (!canExport && !canPaste) return;

  const handoff = CH.handoff;
  const buttonLabel = canExport ? 'Export for handoff' : 'Paste handoff';

  /* ---------------------------------------------------------------- *
   * UI
   * ---------------------------------------------------------------- */

  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = [
    'position: fixed',
    'right: 24px',
    'bottom: 96px',
    'z-index: 2147483647',
    'margin: 0',
    'padding: 0',
    'border: 0',
    'background: none',
    'color-scheme: light dark',
  ].join(';');

  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  shadow.append(style);

  const wrap = document.createElement('div');
  wrap.className = 'ch-wrap';

  const toast = document.createElement('div');
  toast.className = 'ch-toast';
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');
  toast.hidden = true;

  const toastText = document.createElement('div');
  toastText.className = 'ch-toast-text';

  const toastButtons = document.createElement('div');
  toastButtons.className = 'ch-toast-actions';
  toastButtons.hidden = true;

  toast.append(toastText, toastButtons);

  const buttons = document.createElement('div');
  buttons.className = 'ch-buttons';

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ch-export';
  button.title = canExport
    ? `Export this ${adapter.label} conversation for handoff`
    : `Paste the handoff saved from your other chat into ${adapter.label}`;
  button.innerHTML =
    `<span class="ch-export-icon" aria-hidden="true">${canExport ? CH.LOGO_SVG : '↧'}</span>` +
    `<span class="ch-export-label">${buttonLabel}</span>`;
  buttons.append(button);

  // Sites that are both a source and a destination (Claude, Gemini) get a
  // second, quieter button for pasting a handoff into this chat.
  let pasteButton = null;
  if (canExport && canPaste) {
    pasteButton = document.createElement('button');
    pasteButton.type = 'button';
    pasteButton.className = 'ch-export ch-export-secondary';
    pasteButton.title = `Paste the handoff saved from your other chat into ${adapter.label}`;
    pasteButton.innerHTML =
      '<span class="ch-export-icon" aria-hidden="true">↧</span>' +
      '<span class="ch-export-label">Paste</span>';
    buttons.append(pasteButton);
  }

  wrap.append(toast, buttons);
  shadow.append(wrap);
  document.documentElement.append(host);

  document.addEventListener('DOMContentLoaded', () => {
    // The host lives on <html> so it survives body re-renders in SPA navigation.
    if (!host.isConnected) document.documentElement.append(host);
  });

  loadStyles();

  // Handy when checking whether the content script ran on a page at all.
  console.info(
    `[CarryMyChat] ready on ${adapter.label}. The "${buttonLabel}" button is at the bottom right of the page.`,
  );

  async function loadStyles() {
    try {
      const url = chrome.runtime.getURL('src/handoff.css');
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      style.textContent = await response.text();
    } catch (error) {
      console.warn(
        '[CarryMyChat] Stylesheet could not be loaded; using the built-in look.',
        error,
      );
      applyFallbackStyles();
    }
  }

  // If src/handoff.css cannot be read, the essentials still have to be usable,
  // so they are set inline rather than left unstyled.
  function applyFallbackStyles() {
    wrap.style.cssText =
      'display:flex;flex-direction:column;align-items:flex-end;gap:10px;' +
      'max-width:min(380px,78vw);';
    toast.style.cssText =
      'padding:10px 12px;border-radius:12px;background:#0f172a;' +
      'color:#f8fafc;font:12.5px/1.45 system-ui,sans-serif;';
    const actionStyle = [
      'padding:5px 9px',
      'border-radius:8px',
      'border:1px solid rgba(255,255,255,0.22)',
      'background:rgba(255,255,255,0.10)',
      'color:inherit',
      'font:600 12px/1.4 system-ui,sans-serif',
      'cursor:pointer',
    ].join(';');
    for (const actionButton of toastButtons.querySelectorAll('button')) {
      actionButton.style.cssText = actionStyle;
    }
    toastButtons.style.cssText =
      'display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;';
    button.style.cssText = [
      'display:inline-flex',
      'align-items:center',
      'gap:8px',
      'padding:10px 14px',
      'border:1px solid rgba(15,118,110,0.5)',
      'border-radius:999px',
      'background:#fff',
      'color:#0f766e',
      'font:600 13px/1.45 system-ui,sans-serif',
      'cursor:pointer',
    ].join(';');
  }

  let toastTimer = 0;

  /**
   * @param {string} message
   * @param {'ok'|'error'} kind
   * @param {number} timeout ms before the toast hides itself
   * @param {{label: string, run: () => void}[]} actions small buttons
   */
  function showToast(message, kind = 'ok', timeout = 4500, actions = []) {
    window.clearTimeout(toastTimer);
    toastText.textContent = message;
    toast.dataset.kind = kind;

    toastButtons.replaceChildren();
    for (const action of actions) {
      const actionButton = document.createElement('button');
      actionButton.type = 'button';
      actionButton.textContent = action.label;
      actionButton.addEventListener('click', () => {
        let result;
        try {
          result = action.run();
        } catch (error) {
          showToast(
            `That didn't work: ${error && error.message ? error.message : error}`,
            'error',
            8000,
          );
          return;
        }
        // Some actions are async (copying the diagnostics report).
        if (result && typeof result.catch === 'function') {
          result.catch((error) => {
            showToast(
              `That didn't work: ${error && error.message ? error.message : error}`,
              'error',
              8000,
            );
          });
        }
      });
      toastButtons.append(actionButton);
    }
    toastButtons.hidden = actions.length === 0;
    if (actions.length) applyFallbackStylesIfUnstyled();

    toast.hidden = false;
    toastTimer = window.setTimeout(() => {
      toast.hidden = true;
    }, timeout);
  }

  let fallbackApplied = false;

  function applyFallbackStylesIfUnstyled() {
    // Only needed when the stylesheet is missing; the CSS file styles the
    // action buttons itself. Running it twice is harmless.
    if (style.textContent) return;
    if (fallbackApplied) return;
    fallbackApplied = true;
    applyFallbackStyles();
  }

  function setBusy(busy, label) {
    button.disabled = busy;
    if (pasteButton) pasteButton.disabled = busy;
    button.querySelector('.ch-export-label').textContent = busy ? label || 'Reading…' : buttonLabel;
  }

  /* ---------------------------------------------------------------- *
   * The capture itself lives in capture.js; this keeps the last result so a
   * bundle can describe how the conversation was read.
   * ---------------------------------------------------------------- */

  let lastCapture = null;

  /* ---------------------------------------------------------------- *
   * Files and clipboard
   * ---------------------------------------------------------------- */

  function downloadBlob(filename, data, type) {
    const blob =
      data instanceof Blob
        ? data
        : new Blob([data], { type: type || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function downloadFile(filename, text, type) {
    downloadBlob(filename, text, `${type};charset=utf-8`);
  }

  /* ---------------------------------------------------------------- *
   * Project folder snapshot
   * ---------------------------------------------------------------- */

  let workspaceEntries = null;

  function askForFiles() {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.multiple = true;
      input.setAttribute('webkitdirectory', '');
      input.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;';
      input.addEventListener(
        'change',
        () => {
          const files = Array.from(input.files || []);
          input.remove();
          resolve(files.length ? files : null);
        },
        { once: true },
      );
      document.body.append(input);
      input.click();
    });
  }

  /**
   * Only runs from the panel's button click, so the browser still counts it as
   * a user gesture. Returns what the panel needs to describe the snapshot.
   */
  async function pickProjectFolder() {
    if (!CH.workspace) throw new Error('The workspace module did not load — reload the extension.');

    let entries;
    let label;
    try {
      if (CH.workspace.supported()) {
        const handle = await CH.workspace.pickFolder();
        entries = await CH.workspace.entriesFromHandle(handle);
        label = handle.name;
      } else {
        const files = await askForFiles();
        if (!files) return null;
        entries =
          files.length === 1 && /\.zip$/i.test(files[0].name)
            ? await CH.workspace.entriesFromZip(files[0])
            : CH.workspace.entriesFromFileList(files);
        label = files.length === 1 ? files[0].name : `${files.length} files`;
      }
    } catch (error) {
      if (error && (error.name === 'AbortError' || error.name === 'NotAllowedError')) return null;
      throw error;
    }

    workspaceEntries = entries;
    const preview = CH.workspace.preview(entries);
    return {
      entries,
      label,
      summary:
        `${label}: ${preview.included} file${preview.included === 1 ? '' : 's'} · ` +
        CH.bundle.humanSize(preview.bytes) +
        (preview.skipped ? ` · ${preview.skipped} excluded` : ''),
    };
  }

  /**
   * Read the few source files the user chose to embed in the handoff.
   * Text only, redacted, size-capped — a binary is reported as "attach it
   * instead" rather than pasted as noise.
   */
  async function readEmbeddedFiles(paths) {
    const limits =
      (CH.universal && CH.universal.LIMITS) || {
        embedFiles: 6,
        embedFileChars: 12000,
        embedTotalChars: 40000,
      };
    const files = [];
    const skipped = [];
    const wanted = (paths || []).filter(Boolean).slice(0, limits.embedFiles);
    if (!wanted.length) return { files, skipped };
    if (!workspaceEntries) {
      for (const path of wanted) skipped.push({ path, reason: 'no project folder is selected' });
      return { files, skipped };
    }

    const normalise = (value) =>
      CH.projects && CH.projects.normalizePath ? CH.projects.normalizePath(value) : String(value);
    const byPath = new Map(workspaceEntries.map((entry) => [normalise(entry.path), entry]));
    let total = 0;

    for (const path of wanted) {
      const entry = byPath.get(normalise(path));
      if (!entry) {
        skipped.push({ path, reason: 'not found in the selected folder' });
        continue;
      }
      if (entry.size && entry.size > 2 * 1024 * 1024) {
        skipped.push({ path, reason: 'larger than 2 MB — attach it instead' });
        continue;
      }
      let data;
      try {
        data = await entry.read();
      } catch (error) {
        skipped.push({ path, reason: 'could not be read' });
        continue;
      }
      if (!data || !data.length) {
        skipped.push({ path, reason: 'empty file' });
        continue;
      }
      if (data.length > 2 * 1024 * 1024) {
        skipped.push({ path, reason: 'larger than 2 MB — attach it instead' });
        continue;
      }
      let body = '';
      try {
        body = new TextDecoder('utf-8', { fatal: false }).decode(data);
      } catch {
        body = '';
      }
      if (!body || body.includes('\u0000')) {
        skipped.push({ path, reason: 'binary file — attach it instead' });
        continue;
      }

      const room = Math.max(0, Math.min(limits.embedFileChars, limits.embedTotalChars - total));
      if (room <= 0) {
        skipped.push({ path, reason: 'over the embedded-text limit' });
        continue;
      }
      const redacted = CH.bundle ? CH.bundle.redact(body) : { text: body, count: 0 };
      let value = redacted.text;
      const truncated = value.length > room;
      if (truncated) value = value.slice(0, room);
      total += value.length;
      files.push({
        path: entry.path,
        text: value,
        bytes: data.length,
        redacted: redacted.count,
        truncated,
      });
    }

    return { files, skipped };
  }

  /**
   * Read a few selected files as text, only to compare them with code from the
   * chat. Never exported as-is; a file that cannot be read is simply absent.
   */
  async function readTextsForCompare(paths) {
    const out = {};
    if (!workspaceEntries || !(paths || []).length) return out;
    const normalise = (value) =>
      CH.projects && CH.projects.normalizePath ? CH.projects.normalizePath(value) : String(value);
    const byPath = new Map(workspaceEntries.map((entry) => [normalise(entry.path), entry]));
    const isText = CH.workspace && CH.workspace.isTextPath
      ? (path) => CH.workspace.isTextPath(path)
      : () => true;
    let done = 0;

    for (const path of paths.slice(0, 24)) {
      if (done >= 24) break;
      const entry = byPath.get(normalise(path));
      if (!entry || !isText(entry.path)) continue;
      if (entry.size && entry.size > 400 * 1024) continue;
      let data;
      try {
        data = await entry.read();
      } catch {
        continue;
      }
      if (!data || !data.length || data.length > 400 * 1024) continue;
      let body = '';
      try {
        body = new TextDecoder('utf-8', { fatal: false }).decode(data);
      } catch {
        body = '';
      }
      if (!body || body.includes('\u0000')) continue;
      out[entry.path] = body.slice(0, 40000);
      done += 1;
    }
    return out;
  }

  /** Save the original bytes of one file linked in the old chat. */
  async function downloadAttachment(file) {
    if (!file || !file.url) {
      throw new Error('That attachment has no download link any more — pick the file yourself and attach it.');
    }
    if (!CH.artifacts) throw new Error('The download module did not load — reload the extension.');
    const result = await CH.artifacts.download(file.url, { name: file.name || '' });
    if (!result.ok) throw new Error(result.reason || 'the download failed');
    downloadBlob(
      (file.name || 'attachment').replace(/[\\/:*?"<>|]+/g, '_'),
      result.bytes,
      result.mime || 'application/octet-stream',
    );
    return { ok: true, bytes: result.bytes.length };
  }

  async function copyText(text) {
    // The button click is a user gesture, so this normally works.
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return;
      }
    } catch {
      // Fall through to execCommand.
    }

    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText =
      'position:fixed;top:0;left:-9999px;width:1px;height:1px;opacity:0;';
    document.body.append(area);
    area.select();
    let copied = false;
    try {
      copied = document.execCommand('copy');
    } finally {
      area.remove();
    }
    if (!copied) {
      throw new Error(
        "Couldn't copy to the clipboard. Allow clipboard access for this site and try again.",
      );
    }
  }

  async function loadSettings() {
    if (!CH.settings) return { method: 'prompt', apiKey: '', model: '', baseUrl: '' };
    try {
      return await CH.settings.load();
    } catch {
      return { method: 'prompt', apiKey: '', model: '', baseUrl: '' };
    }
  }

  /** Save the handoff so the paste button on the destination site finds it. */
  function remember(text, messages, mode) {
    if (!CH.paste || typeof CH.paste.remember !== 'function') return;
    CH.paste
      .remember({
        text,
        source: adapter.label,
        mode,
        messages: messages.length,
        tokens: handoff.tokenCount(messages),
      })
      .catch(() => {});
  }

  /** " 3 files from the original chat are listed by name and link." */
  function filesNote(messages) {
    const count = messages.reduce(
      (total, message) => total + (message.files ? message.files.length : 0),
      0,
    );
    if (!count) return '';
    const one = count === 1;
    return (
      ` ${count} file${one ? '' : 's'} from the original chat ` +
      `${one ? 'is' : 'are'} listed by name and link — re-upload ` +
      `${one ? 'it' : 'them'} if the next AI cannot open the link.`
    );
  }

  function conversationTitle() {
    const title = String(document.title || '').trim();
    if (!title) return 'Conversation';
    return title
      .replace(/\s*[|·—-]\s*ChatGPT\s*$/i, '')
      .replace(/^ChatGPT$/i, 'Conversation')
      .trim();
  }

  /* ---------------------------------------------------------------- *
   * Diagnostics
   * ---------------------------------------------------------------- */

  /**
   * One copyable text block describing what this page looks like to the
   * adapter, so a broken selector can be fixed without a screenshot. Returns ''
   * when the module is missing (an old build).
   */
  /** First few turns as the adapter sees them, with the role it derived. */
  function turnSample() {
    const configured = adapter.selectors && adapter.selectors.turn;
    const selectors = Array.isArray(configured) ? configured : configured ? [configured] : [];
    let nodes = [];
    let used = '';
    for (const selector of selectors) {
      try {
        nodes = Array.from(document.querySelectorAll(selector));
      } catch {
        nodes = [];
      }
      if (nodes.length) {
        used = selector;
        break;
      }
    }
    if (!nodes.length) return ['turns:   none of the turn selectors matched'];

    const lines = [`turns:   ${nodes.length} via \`${used}\``];
    nodes.slice(0, 10).forEach((el, index) => {
      const attr = (name) => (el.getAttribute(name) || '').trim();
      const role = attr('data-message-author-role') || attr('data-turn') || '? ';
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
      lines.push(
        `  ${index}: role=${role} testid=${attr('data-testid') || '-'} "${text}"`,
      );
    });
    return lines;
  }

  function diagnosticsReport(error) {
    if (!CH.diagnostics) return '';
    try {
      return CH.diagnostics.build({
        adapter,
        error: error && error.message ? error.message : error || '',
        version: chrome.runtime.getManifest().version,
        userAgent: navigator.userAgent,
        extra: turnSample(),
      });
    } catch {
      return '';
    }
  }

  /** Copy the report, used by the panel's footer link. */
  function copyDiagnostics(reason) {
    const report = diagnosticsReport(reason);
    if (!report) {
      showToast('The diagnostics module did not load. Reload the extension.', 'error', 9000);
      return;
    }
    copyText(report).then(
      () => showToast('Diagnostics copied — paste them into the chat.', 'ok', 10000),
      (error) =>
        showToast(
          `Couldn't copy the diagnostics: ${error && error.message ? error.message : error}`,
          'error',
          10000,
        ),
    );
  }

  /** Toast action that copies that report to the clipboard. */
  function diagnosticsActions(error) {
    const report = diagnosticsReport(error);
    if (!report) return [];
    return [
      {
        label: 'Copy diagnostics',
        run: () =>
          copyText(report).then(
            () =>
              showToast(
                'Diagnostics copied — paste them into the chat with whoever fixes this.',
                'ok',
                10000,
              ),
            (failure) =>
              showToast(
                `Couldn't copy the diagnostics: ${
                  failure && failure.message ? failure.message : failure
                }`,
                'error',
                10000,
              ),
          ),
      },
    ];
  }

  /* ---------------------------------------------------------------- *
   * Turning the selection into text
   * ---------------------------------------------------------------- */

  /** Full text for a file: a file has no paste limit, so nothing is shortened. */
  function composeFile(selected, options) {
    const date = new Date();
    const base = handoff.fileBase(adapter.id, date);

    if (options.format === 'json') {
      return {
        base,
        extension: 'json',
        mime: 'application/json',
        payload: JSON.stringify(
          handoff.json({
            messages: selected,
            site: adapter.id,
            label: adapter.label,
            url: location.href,
            title: conversationTitle(),
            date,
            maxTokens: CONFIG.maxTokens,
            tailCount: CONFIG.tailMessages,
            truncated: false,
          }),
          null,
          2,
        ),
      };
    }

    const plain = options.format === 'txt';
    return {
      base,
      extension: plain ? 'txt' : 'md',
      mime: plain ? 'text/plain' : 'text/markdown',
      payload: handoff.compose({
        messages: selected,
        label: adapter.label,
        date,
        includeHeader: options.includeHeader,
        number: options.number,
        plain,
      }),
    };
  }

  /**
   * Text for the clipboard. Over CONFIG.maxTokens the whole transcript will not
   * fit in a useful prompt, so the summary prompt (or an API summary) is used.
   */
  async function composeCopy(selected, options, onProgress) {
    const tokens = handoff.tokenCount(selected);
    const kept = Math.min(CONFIG.tailMessages, selected.length);

    if (options.format === 'json' || tokens <= CONFIG.maxTokens) {
      const file = composeFile(selected, options);
      return {
        ...file,
        mode: 'full',
        summary:
          `${selected.length} messages · ~${tokens.toLocaleString()} tokens ` +
          `copied as ${options.format.toUpperCase()}.`,
      };
    }

    const date = new Date();
    const base = handoff.fileBase(adapter.id, date);
    const plain = options.format === 'txt';
    const extension = plain ? 'txt' : 'md';
    const mime = plain ? 'text/plain' : 'text/markdown';
    const settings = await loadSettings();

    if (settings.method === 'api') {
      onProgress('Summarizing…');
      const earlier = selected.slice(0, Math.max(0, selected.length - CONFIG.tailMessages));
      let summary = '';
      let error = 'no API key is set';

      try {
        const reply = await chrome.runtime.sendMessage({
          type: 'chat-handoff:summarize',
          settings,
          transcript: handoff.transcript(earlier),
        });
        if (reply && reply.ok && reply.summary) summary = reply.summary;
        else error = (reply && reply.error) || 'the summary request failed';
      } catch (caught) {
        error = (caught && caught.message) || 'the summary request failed';
      }

      if (summary) {
        return {
          base,
          extension,
          mime,
          payload: handoff.summarized({
            messages: selected,
            summary,
            tailCount: CONFIG.tailMessages,
          }),
          mode: 'summary',
          summary:
            `${selected.length} messages — the earlier part was summarized and ` +
            `the last ${kept} messages copied verbatim.`,
        };
      }

      return {
        base,
        extension,
        mime,
        payload: handoff.trimmed({
          messages: selected,
          label: adapter.label,
          date,
          reason: error,
          headCount: CONFIG.headMessages,
          tailCount: CONFIG.tailMessages,
        }),
        mode: 'trimmed',
        summary:
          `Too long, and the earlier part could not be summarized (${error}), so ` +
          `the opening ${Math.min(CONFIG.headMessages, selected.length)} and the ` +
          `last ${kept} messages were copied. Full transcript:`,
        actions: [{ label: 'Open settings', run: () => chrome.runtime.openOptionsPage() }],
      };
    }

    return {
      base,
      extension,
      mime,
      payload: handoff.tail({
        messages: selected,
        label: adapter.label,
        fileName: `${base}.${extension}`,
        tailCount: CONFIG.tailMessages,
      }),
      mode: 'prompt',
      summary:
        `Over the ${CONFIG.maxTokens.toLocaleString()}-token limit, so the summary ` +
        `prompt and the last ${kept} messages were copied. Full transcript:`,
    };
  }

  /* ---------------------------------------------------------------- *
   * Export panel
   * ---------------------------------------------------------------- */

  let panel = null;
  // The one capture every export shares: Copy handoff, HANDOFF.txt, the
  // transcript and the ZIP are all built from this, never from a fresh read of
  // a page that may have unloaded turns since.
  let lastSnapshot = null;

  /**
   * Every capture becomes the one active context, and carries the platform,
   * conversation id and capture id into the panel and every download.
   */
  function beginActive(list, info, reason) {
    const patch = info || {};
    if (!CH.active) return patch;
    const snapshot = CH.active.begin({
      platform: adapter.id,
      url: location.href,
      title: conversationTitle(),
      label: adapter.label,
      messages: list || [],
      capture: patch,
      reason: reason || 'capture',
    });
    patch.platform = snapshot.platform;
    patch.conversationId = snapshot.conversationId;
    patch.captureId = snapshot.captureId;
    return patch;
  }

  function openPanel(messages, info, extra = {}) {
    if (!CH.panel) {
      throw new Error('The panel did not load. Reload the extension and try again.');
    }

    const captureInfo = info || {};
    // A panel opened before the capture still gets an identity, so a late
    // result from a different tab can be recognised and dropped.
    if (!captureInfo.captureId) beginActive(messages, captureInfo, 'panel');

    panel = CH.panel.open({
      mount: wrap,
      before: buttons,
      title: conversationTitle(),
      label: adapter.label,
      site: adapter.id,
      url: location.href,
      // "confirm" asks before reading anything; "capturing" reattaches to a job
      // that is already running after the panel was closed.
      mode: extra.mode || 'ready',
      captureProgress: extra.progress || null,
      capture: captureInfo,
      activeToken: CH.active ? CH.active.token() : '',
      messages,
      // Full captured history, used for the task when only some turns are
      // exported.
      history: messages,
      limit: CONFIG.maxTokens,
      estimate: (list) => handoff.tokenCount(list),
      onClose: () => {
        panel = null;
      },
      onDiagnostics: () => copyDiagnostics('requested from the panel'),
      warnings: (info && info.warnings) || [],
      onStartExport: () => startExport(),
      onCancelCapture: () => {
        captureCancelRequested = true;
      },
      onRetry: () => startExport(),
      onPickWorkspace: () => pickProjectFolder(),
      onReadFileText: (paths) => readEmbeddedFiles(paths),
      onBundle: (selected, settings, ui) => runBundle(selected, settings, ui),
      onContinueCapture: (ui) => continueCapture(ui),
      onDownloadAttachment: (file) => downloadAttachment(file),
      onSnapshotUpdate: (nextMessages, info) => {
        // A resume or an imported transcript changes what every later export
        // reads, so the one snapshot moves with it.
        lastCapture = info || lastCapture;
        lastSnapshot = { messages: nextMessages, info: lastCapture || {}, at: Date.now() };
        if (panel) panel.setActiveToken(CH.active ? CH.active.token() : '');
      },
      // The panel owns its status line; this only copies and reports.
      onCopyText: async (text, meta) => {
        try {
          await copyText(text);
          // A project brief is worth keeping for the "Paste handoff" button on
          // the destination site, exactly like a chat handoff.
          if (meta && (meta.kind === 'project' || meta.kind === 'changes')) {
            remember(text, [], 'project');
          }
          if (!(meta && meta.quiet)) {
            showToast('Copied. Open another AI chat and paste.', 'ok', 12000);
          }
          return { ok: true };
        } catch (error) {
          return { ok: false, error: error && error.message ? error.message : String(error) };
        }
      },
      onDownloadText: (name, text, mime) => downloadFile(name, text, mime),
      onFilesZip: (entries, paths, name) => downloadSelectedFiles(entries, paths, name),
      onFileDownload: (entries, path) => downloadOneFile(entries, path),
      onCopy: async (selected, options) => {
        try {
          const result = await composeCopy(selected, options, (label) => {
            showToast(label, 'ok', 60000);
          });
          await copyText(result.payload);
          remember(result.payload, selected, result.mode);
          showToast(result.summary + filesNote(selected), 'ok', 16000, result.actions || []);
        } catch (error) {
          showToast(
            `${error && error.message ? error.message : 'Could not copy.'} ` +
              'Export locally saves the same text as a file.',
            'error',
            12000,
          );
        }
      },
      onExport: async (selected, options) => {
        try {
          const file = composeFile(selected, options);
          downloadFile(`${file.base}.${file.extension}`, file.payload, file.mime);
          remember(file.payload, selected, 'full');
          showToast(
            `Saved ${file.base}.${file.extension} — ${selected.length} messages.` +
              filesNote(selected),
            'ok',
            11000,
          );
        } catch (error) {
          showToast(
            `Export failed: ${error && error.message ? error.message : error}`,
            'error',
            10000,
          );
        }
      },
    });
  }

  /* ---------------------------------------------------------------- *
   * Handoff bundle
   * ---------------------------------------------------------------- */

  function bundleName(extension) {
    const when = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    const stamp =
      `${when.getFullYear()}${pad(when.getMonth() + 1)}${pad(when.getDate())}-` +
      `${pad(when.getHours())}${pad(when.getMinutes())}`;
    return `handoff-${adapter.id}-${stamp}.${extension}`;
  }

  /** A ZIP of just the files selected for the current task. */
  async function downloadSelectedFiles(entries, paths, name) {
    if (!CH.zip) throw new Error('The ZIP module did not load — reload the extension.');
    const wanted = new Set((paths || []).map((path) => CH.projects.normalizePath(path)));
    const picked = (entries || []).filter((entry) => wanted.has(CH.projects.normalizePath(entry.path)));
    if (!picked.length) throw new Error('None of the selected paths are in the folder.');
    const files = [];
    const failed = [];
    for (const entry of picked) {
      try {
        files.push({ path: entry.path, data: await entry.read() });
      } catch (error) {
        failed.push(entry.path);
      }
    }
    if (!files.length) throw new Error('None of the selected files could be read.');
    const bytes = await CH.zip.create(files);
    downloadBlob(name || 'selected-files.zip', bytes, 'application/zip');
    showToast(
      `Saved ${files.length} file${files.length === 1 ? '' : 's'} in a small ZIP.` +
        (failed.length ? ` ${failed.length} could not be read.` : ''),
      failed.length ? 'error' : 'ok',
      10000,
    );
    return { ok: true, count: files.length };
  }

  async function downloadOneFile(entries, path) {
    const wanted = CH.projects.normalizePath(path);
    const entry = (entries || []).find((item) => CH.projects.normalizePath(item.path) === wanted);
    if (!entry) throw new Error('That file is not in the selected folder.');
    const data = await entry.read();
    downloadBlob(entry.path.split('/').pop() || 'file', data);
    return { ok: true };
  }

  /** Everything the panel's bundle buttons need, built once per action. */
  async function makeBundle(selected, settings, ui) {
    const report =
      ui && typeof ui.progress === 'function' ? ui.progress : () => {};
    const cancelled = () => Boolean(ui && ui.cancelled && ui.cancelled());

    // Turn ids come from the whole conversation, so selection cannot renumber
    // the citations in HANDOFF.md.
    const turns = selected.map((message) => ({
      ...message,
      id: message.id || `T${Number.isFinite(message.index) ? message.index + 1 : 1}`,
    }));

    // The task comes from the whole captured chat even when the export is a
    // subset: a filter must not hide what the user asked for.
    const history = (
      Array.isArray(settings.history) && settings.history.length ? settings.history : selected
    ).map((message, index) => ({
      ...message,
      id: message.id || `T${Number.isFinite(message.index) ? message.index + 1 : index + 1}`,
    }));

    let artifacts = [];
    let failures = [];

    const linked = turns.reduce((sum, message) => sum + (message.files || []).length, 0);
    if (settings.includeAttachments && linked && CH.artifacts) {
      const result = await CH.artifacts.downloadAll({
        messages: turns,
        includeUploads: true,
        isCancelled: cancelled,
        onProgress: ({ done, total, name }) =>
          report(`Downloading ${done}/${total} — ${name}`, 6 + (done / Math.max(1, total)) * 34),
      });
      artifacts = result.artifacts;
      failures = result.failures;
    }

    report('Extracting code from the transcript…', 45);
    const code = CH.codeblocks
      ? CH.codeblocks.fromMessages(turns)
      : { files: [], counts: { file: 0, patch: 0, snippet: 0 } };

    let workspace = { included: false };
    if (settings.workspace && settings.workspace.length && CH.workspace) {
      workspace = await CH.workspace.collect({
        entries: settings.workspace,
        source: settings.workspaceLabel || 'selected folder',
        redact: settings.redact !== false,
        isCancelled: cancelled,
        onProgress: ({ done, total, path }) =>
          report(`Reading ${done}/${total} — ${path}`, 52 + (done / Math.max(1, total)) * 26),
      });
    }

    // Only the files the user ticked, only text, already redacted.
    let embedded = { files: [], skipped: [] };
    if (CH.universal && (settings.embedPaths || []).length) {
      report('Embedding the selected source files…', 80);
      embedded = await readEmbeddedFiles(settings.embedPaths);
    }

    report('Writing HANDOFF.md and the transcript…', 84);
    const built = CH.bundle.build({
      site: adapter.id,
      label: adapter.label,
      title: conversationTitle(),
      url: location.href,
      capturedAt: CH.bundle.stamp(new Date()),
      messages: turns,
      history,
      capture: lastCapture || {},
      artifacts,
      failures,
      code: code.files,
      workspace,
      project: settings.project || {},
      messageLimit: settings.messageLimit,
      embedded: embedded.files,
      filePaths: settings.filePaths || [],
      unavailablePaths: [
        ...(settings.unavailablePaths || []),
        ...embedded.skipped,
      ],
      redact: settings.redact !== false,
    });

    return { ...built, artifacts, failures, workspace, code: code.files, embedded };
  }

  /*
   * Resume project: the checkpoint, the three file sources and the three
   * destinations. Built from the saved project, not from the page: a resume can
   * be made on any tab, and offline once the chats are saved.
   */

  async function runResume(selected, settings, ui) {
    const mode = settings.mode || 'resume-prepare';
    const report = (label, percent) => {
      if (ui && typeof ui.progress === 'function') ui.progress(label, percent);
    };
    if (!CH.resume) {
      return { ok: false, error: 'The resume module did not load — reload the extension.' };
    }

    try {
      const project = settings.project || {};
      const selectedPaths = project.selectedPaths || [];
      const messages = settings.messages || selected || [];
      const sources = settings.sources || CH.resume.sourcesOf({
        title: project.name || conversationTitle(),
        messages,
      });

      report('Reading the files for this project…', 20);
      const compare = await readTextsForCompare(selectedPaths);

      // Files I supplied myself for attachments the old chat would not hand
      // over. They travel as original bytes, clearly labelled in the manifest.
      const supplied = (Array.isArray(settings.replacements) ? settings.replacements : [])            .filter((item) => item && item.bytes && item.bytes.length)
        .map((item, index) => {
          const name = String(item.name || `replacement-${index + 1}`).replace(/[\\/:*?"<>|]+/g, '_');
          return {
            name,
            path: `artifacts/replaced-${String(index + 1).padStart(2, '0')}-${name}`,
            sourceTurn: '',
            origin: '',
            bytes: item.bytes.length,
            data: item.bytes,
            status: 'downloaded',
            version: 1,
            notes: 'supplied by me to replace an expired or failed download',
          };
        });
      const suppliedArtifacts = [...(settings.artifacts || []), ...supplied];

      // Only the files chosen for this task go in; the whole folder stays an
      // explicit opt-in.
      const wanted = new Set(selectedPaths.map((path) => CH.projects.normalizePath(path)));
      const pickedEntries = (workspaceEntries || []).filter((entry) =>
        wanted.has(CH.projects.normalizePath(entry.path)),
      );
      const snapshotEntries =
        settings.fullSnapshot && workspaceEntries ? workspaceEntries : pickedEntries;

      let embedded = { files: [], skipped: [] };
      if ((settings.embedPaths || []).length) {
        embedded = await readEmbeddedFiles(settings.embedPaths);
      }

      const code = CH.codeblocks
        ? CH.codeblocks.fromMessages(messages)
        : { files: [], counts: { file: 0, patch: 0, snippet: 0 } };

      const resumeInput = {
        title: project.name || conversationTitle(),
        project: {
          ...project,
          name: project.name || conversationTitle(),
        },
        sources,
        messages,
        history: settings.history || messages,
        capture: lastCapture || {},
        workspace: {
          source: settings.folderLabel || '',
          entries: workspaceEntries || [],
          selected: selectedPaths,
          texts: compare,
          embedded: embedded.files,
        },
        embedPaths: settings.embedPaths || [],
        artifacts: suppliedArtifacts,
        failures: settings.failures || [],
        code: code.files.map((entry) => ({
          path: entry.path,
          kind: entry.kind,
          turnId: entry.turnId,
          text: entry.text,
          lang: entry.lang,
        })),
        note: settings.note || '',
        taskOverride: settings.taskOverride || '',
        nextStepOverride: settings.nextStepOverride || '',
        limit: settings.messageLimit,
        redact: settings.redact !== false,
        transcriptParts: transcriptPartCount(sources),
      };

      const brief = CH.resume.brief(resumeInput);
      const model = brief.model;

      if (mode === 'resume-prepare') {
        report('Checkpoint ready.', 100);
        return {
          ok: true,
          chunks: brief.chunks,
          text: brief.text,
          model,
          agent: CH.resume.agentBrief(resumeInput),
          checkpoint: CH.resume.checkpointMarkdown(resumeInput),
          manifest: CH.resume.fileManifest(resumeInput, sources),
        };
      }

      if (mode === 'resume-brief') {
        await copyText(brief.chunks[0]);
        remember(brief.chunks[0], messages, 'resume');
        report(
          brief.chunks.length > 1
            ? `Copied part 1 of ${brief.chunks.length}.`
            : `Resume brief copied — ${brief.chunks[0].length.toLocaleString()} characters.`,
          100,
        );
        return {
          ok: true,
          text: brief.chunks[0],
          chunks: brief.chunks,
          chunkCount: brief.chunks.length,
          model,
        };
      }

      if (mode === 'resume-brief-file') {
        downloadFile('RESUME.txt', brief.text, 'text/plain');
        report('RESUME.txt saved.', 100);
        return { ok: true, name: 'RESUME.txt' };
      }

      if (mode === 'resume-checkpoint') {
        downloadFile('RESUME.md', CH.resume.checkpointMarkdown(resumeInput), 'text/markdown');
        report('RESUME.md saved.', 100);
        return { ok: true, name: 'RESUME.md' };
      }

      if (mode === 'resume-agent' || mode === 'resume-agent-file') {
        const agent = CH.resume.agentBrief(resumeInput);
        if (mode === 'resume-agent') {
          await copyText(agent);
          remember(agent, messages, 'resume-agent');
          report('Resume brief for a coding agent copied.', 100);
          return { ok: true, text: agent };
        }
        downloadFile('AGENT_BRIEF.md', agent, 'text/markdown');
        report('AGENT_BRIEF.md saved.', 100);
        return { ok: true, name: 'AGENT_BRIEF.md' };
      }

      if (mode === 'resume-manifest') {
        const manifest = CH.resume.fileManifest(resumeInput, sources);
        downloadFile('resume-manifest.json', JSON.stringify(manifest, null, 2), 'application/json');
        report('resume-manifest.json saved.', 100);
        return { ok: true, name: 'resume-manifest.json' };
      }

      if (mode === 'resume-json') {
        const payload = CH.universal
          ? CH.universal.handoffJson({ ...resumeInput, resume: model })
          : model;
        downloadFile('handoff.json', JSON.stringify(payload, null, 2), 'application/json');
        report('handoff.json saved.', 100);
        return { ok: true, name: 'handoff.json' };
      }

      if (mode === 'resume-transcript') {
        const transcript = CH.universal
          ? CH.universal.transcript({ sources, limit: 40000 })
          : { text: '', chunks: [] };
        downloadFile('conversation.txt', transcript.text, 'text/plain');
        for (let index = 0; index < transcript.chunks.length - 1 && index < 12; index += 1) {
          await new Promise((resolve) => window.setTimeout(resolve, 300));
          downloadFile(
            `conversation-part-${index + 1}-of-${transcript.chunks.length}.txt`,
            transcript.chunks[index],
            'text/plain',
          );
        }
        report(`conversation.txt saved — ${transcript.chunks.length} part(s).`, 100);
        return { ok: true, name: 'conversation.txt' };
      }

      // The full archive: original attachments, extracted code, the selected
      // workspace files, every text document and the manifest.
      report('Collecting the files for the archive…', 35);
      let artifacts = suppliedArtifacts;
      let failures = settings.failures || [];
      if (!artifacts.length && !failures.length && CH.artifacts && messages.some((message) => (message.files || []).some((file) => file.url))) {
        const downloaded = await CH.artifacts.downloadAll({
          messages,
          includeUploads: true,
          isCancelled: () => Boolean(ui && ui.cancelled && ui.cancelled()),
          onProgress: ({ done, total, name }) =>
            report(`Downloading ${done}/${total} — ${name}`, 35 + (done / Math.max(1, total)) * 30),
        });
        artifacts = downloaded.artifacts;
        failures = downloaded.failures;
      }

      let workspace = { included: false };
      if (snapshotEntries.length && CH.workspace) {
        workspace = await CH.workspace.collect({
          entries: snapshotEntries,
          source: settings.folderLabel || 'selected folder',
          redact: settings.redact !== false,
          isCancelled: () => Boolean(ui && ui.cancelled && ui.cancelled()),
          onProgress: ({ done, total, path }) =>
            report(`Reading ${done}/${total} — ${path}`, 66 + (done / Math.max(1, total)) * 16),
        });
      }

      const archiveInput = {
        ...resumeInput,
        artifacts,
        failures,
        workspace: {
          ...resumeInput.workspace,
          entries: workspace.included ? workspace.files : resumeInput.workspace.entries,
        },
      };
      const built = CH.bundle.resumeBundle({
        ...archiveInput,
        site: adapter.id,
        label: adapter.label,
        url: location.href,
        capturedAt: CH.bundle.stamp(new Date()),
        capture: lastCapture || {},
        includeAttachments: false,
        messageLimit: settings.messageLimit,
        filePaths: selectedPaths,
        unavailablePaths: embedded.skipped,
        redact: settings.redact !== false,
      });

      report('Compressing the archive…', 90);
      const bytes = await CH.zip.create(built.files);
      const name = `resume-${(project.name || 'project').replace(/[^\w-]+/g, '-').toLowerCase()}-${CH.bundle.stamp(new Date()).replace(/[^0-9]/g, '')}.zip`;
      downloadBlob(name, bytes, 'application/zip');
      remember(built.handoff, messages, 'resume-bundle');
      report(`Saved ${name} · ${CH.bundle.humanSize(bytes.length)}`, 100);
      return { ok: true, name };
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      report(`Failed: ${message}`, 100);
      return { ok: false, error: message };
    }
  }

  function transcriptPartCount(sources) {
    if (!CH.universal) return 1;
    try {
      return CH.universal.transcript({ sources, limit: 40000 }).chunks.length;
    } catch {
      return 1;
    }
  }

  async function runBundle(selected, settings, ui) {
    const mode = settings.mode || 'zip';
    const report = (label, percent) => {
      if (ui && typeof ui.progress === 'function') ui.progress(label, percent);
    };

    if (String(mode).indexOf('resume-') === 0) {
      return runResume(selected, settings, ui);
    }

    try {
      const built = await makeBundle(selected, settings, ui);

      // One message that works even when the receiving chat cannot open a ZIP:
      // instructions, the whole HANDOFF.md, the latest turns and the list of
      // files worth attaching separately.
      // No side effect: the panel uses this to fill the preview card and the
      // readiness checks from the same capture the copy buttons use.
      if (mode === 'preview') {
        report('Preview ready.', 100);
        return {
          ok: true,
          preview: built.preview || { sections: [], text: '' },
          readiness: built.readiness || null,
          context: built.context || null,
          sizes: {
            quick: (built.modes && built.modes.quick ? built.modes.quick.length : 0),
            smart: built.transfer ? built.transfer.length : 0,
            full: built.transcript ? String(built.transcript.text || '').length : 0,
          },
          parts: built.transcript && built.transcript.parts ? built.transcript.parts.length : 1,
        };
      }

      if (mode === 'transfer-copy') {
        const parts = built.transcript.parts.length;
        // Quick, Smart or Full: all three come from the same capture, so the
        // chosen mode can never describe a different task.
        const transferMode = settings.transferMode === 'quick' || settings.transferMode === 'full'
          ? settings.transferMode
          : 'smart';
        if (transferMode === 'quick') {
          const text = (built.modes && built.modes.quick) || built.transfer;
          await copyText(text);
          remember(text, selected, 'quick');
          report(`Handoff copied — ${text.length.toLocaleString()} characters.`, 100);
          return { ok: true, transfer: text, chunks: [text], chunkCount: 1, parts };
        }
        if (transferMode === 'full') {
          const text = (built.modes && built.modes.full) || built.transfer;
          await copyText(text);
          remember(text, selected, 'full');
          report(`Full transcript copied — ${text.length.toLocaleString()} characters.`, 100);
          return { ok: true, transfer: text, chunks: [text], chunkCount: 1, parts };
        }
        const chunks = built.chunks && built.chunks.length ? built.chunks : [built.transfer];
        try {
          // One message, unless the character limit split it: then part 1 goes
          // on the clipboard and the panel offers the rest one at a time.
          await copyText(chunks[0]);
        } catch (error) {
          // Keep the built text: the panel offers it for manual copying and a
          // HANDOFF.txt download instead of losing the work.
          report('Copy failed.', 100);
          return {
            ok: false,
            transfer: chunks[0],
            chunks,
            chunkCount: chunks.length,
            parts,
            error: error && error.message ? error.message : String(error),
          };
        }
        remember(chunks[0], selected, 'transfer');
        report(
          chunks.length > 1
            ? `Part 1 of ${chunks.length} copied.`
            : `Handoff copied — ${chunks[0].length.toLocaleString()} characters.`,
          100,
        );
        return {
          ok: true,
          transfer: chunks[0],
          chunks,
          chunkCount: chunks.length,
          parts,
          model: built.model,
          agentBrief: built.agentBrief,
          handoffJson: built.handoffJson,
          embedded: built.embedded,
        };
      }

      // No side effect: the panel uses this to fill the preview, the numbered
      // parts and the preset previews from the same capture.
      if (mode === 'prepare') {
        report('Handoff ready.', 100);
        return {
          ok: true,
          transfer: built.transfer,
          chunks: built.chunks,
          chunkCount: (built.chunks || []).length,
          model: built.model,
          agentBrief: built.agentBrief,
          handoffJson: built.handoffJson,
          embedded: built.embedded,
        };
      }

      if (mode === 'agent-copy') {
        await copyText(built.agentBrief);
        remember(built.agentBrief, selected, 'agent');
        report('Coding-agent brief copied.', 100);
        return { ok: true, transfer: built.agentBrief };
      }

      if (mode === 'agent-md') {
        downloadFile('AGENT_BRIEF.md', built.agentBrief, 'text/markdown');
        report('AGENT_BRIEF.md saved.', 100);
        return { ok: true, name: 'AGENT_BRIEF.md' };
      }

      if (mode === 'json-copy') {
        const body = JSON.stringify(built.handoffJson, null, 2);
        await copyText(body);
        report('handoff.json copied.', 100);
        return { ok: true, transfer: body };
      }

      if (mode === 'json-file') {
        downloadFile('handoff.json', JSON.stringify(built.handoffJson, null, 2), 'application/json');
        report('handoff.json saved.', 100);
        return { ok: true, name: 'handoff.json' };
      }

      if (mode === 'schema') {
        downloadFile('handoff.schema.json', JSON.stringify(built.schema, null, 2), 'application/json');
        report('handoff.schema.json saved.', 100);
        return { ok: true, name: 'handoff.schema.json' };
      }

      if (mode === 'schema-doc') {
        downloadFile('handoff.schema.md', built.schemaNotes, 'text/markdown');
        report('handoff.schema.md saved.', 100);
        return { ok: true, name: 'handoff.schema.md' };
      }

      if (mode === 'sample') {
        downloadFile('handoff.sample.json', JSON.stringify(built.sample, null, 2), 'application/json');
        report('handoff.sample.json saved.', 100);
        return { ok: true, name: 'handoff.sample.json' };
      }

      if (mode === 'handoff-txt') {
        downloadFile('HANDOFF.txt', built.transfer, 'text/plain');
        report('HANDOFF.txt saved.', 100);
        showToast('HANDOFF.txt saved — same text as the copied handoff.', 'ok', 9000);
        return { ok: true, name: 'HANDOFF.txt' };
      }
      if (mode === 'transcript-txt') {
        downloadFile('conversation.txt', built.transcript.text, 'text/plain');
        const parts = built.transcript.parts;
        if (parts.length > 1) {
          // Numbered parts, so a chat with a paste limit can still be given the
          // whole conversation one message at a time.
          for (let index = 0; index < parts.length && index < 12; index += 1) {
            await new Promise((resolve) => window.setTimeout(resolve, 300));
            downloadFile(
              `conversation-part-${index + 1}-of-${parts.length}.txt`,
              parts[index],
              'text/plain',
            );
          }
          report(`conversation.txt and ${parts.length} parts saved.`, 100);
          showToast(
            `Saved conversation.txt and ${parts.length} numbered parts. Paste them in order, ` +
              'part 1 first — each file says where it continues.',
            'ok',
            14000,
          );
          return { ok: true, name: 'conversation.txt' };
        }
        report('conversation.txt saved.', 100);
        showToast('conversation.txt saved.', 'ok', 9000);
        return { ok: true, name: 'conversation.txt' };
      }
      if (mode === 'handoff') {
        downloadFile('HANDOFF.md', built.handoff, 'text/markdown');
        report('HANDOFF.md saved.', 100);
        showToast('HANDOFF.md saved.', 'ok', 9000);
        return { ok: true, name: 'HANDOFF.md' };
      }
      if (mode === 'prompt-file') {
        downloadFile('CONTINUE_PROMPT.txt', built.prompt, 'text/plain');
        report('CONTINUE_PROMPT.txt saved.', 100);
        showToast('CONTINUE_PROMPT.txt saved.', 'ok', 9000);
        return { ok: true, name: 'CONTINUE_PROMPT.txt' };
      }
      if (mode === 'conversation') {
        downloadFile('conversation.md', built.conversationMarkdown, 'text/markdown');
        report('conversation.md saved.', 100);
        showToast('conversation.md saved.', 'ok', 9000);
        return { ok: true, name: 'conversation.md' };
      }

      report('Compressing the ZIP…', 90);
      const bytes = await CH.zip.create(built.files);
      if (bytes.length > 350 * 1024 * 1024) {
        throw new Error(
          `The bundle would be ${CH.bundle.humanSize(bytes.length)}, which is too large to save safely. ` +
            'Turn off linked files or the project snapshot and try again.',
        );
      }

      const name = bundleName('zip');
      downloadBlob(name, bytes, 'application/zip');
      remember(built.handoff, selected, 'bundle');

      const parts = [
        `${built.artifacts.length} file${built.artifacts.length === 1 ? '' : 's'}`,
        `${built.code.length} code file${built.code.length === 1 ? '' : 's'}`,
      ];
      if (built.workspace.included) {
        parts.push(`${built.workspace.files.length} workspace files`);
      }
      report(`Saved ${name} · ${CH.bundle.humanSize(bytes.length)}`, 100);
      showToast(
        `Saved ${name} (${CH.bundle.humanSize(bytes.length)}) — ${parts.join(', ')}.` +
          (built.failures.length
            ? ` ${built.failures.length} linked file(s) could not be downloaded; manifest.json says why.`
            : '') +
          (lastCapture && lastCapture.warnings && lastCapture.warnings.length
            ? ' The capture reported a warning — see HANDOFF.md §10.'
            : ''),
        built.failures.length ? 'error' : 'ok',
        20000,
      );
      return { ok: true, name };
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      report(`Failed: ${message}`, 100);
      showToast(`Bundle failed: ${message}`, 'error', 16000, diagnosticsActions(message));
      return { ok: false, error: message };
    }
  }

  /* ---------------------------------------------------------------- *
   * Opening the panel
   * ---------------------------------------------------------------- */

  let capturing = false;
  let captureCancelRequested = false;
  // Last progress a running capture reported, so a reopened panel shows it.
  let captureProgress = null;

  /**
   * An access page has no conversation, so the export button is hidden there.
   * The button comes back when a readable chat appears, for example after the
   * user logs in or opens the right link in the same tab.
   */
  let exportShown = true;
  function syncExportAvailability() {
    if (!canExport) return;
    let blocked = false;
    try {
      blocked = Boolean(blockedMessage());
    } catch {
      blocked = false;
    }
    if (blocked === !exportShown) return;
    exportShown = !blocked;
    button.style.display = blocked ? 'none' : '';
    button.title = blocked
      ? 'This conversation is not available to this account'
      : `Export this ${adapter.label} conversation for handoff`;
  }

  /**
   * A login, share-link or access error on the page means there is nothing to
   * read. Say that plainly instead of blaming the site layout.
   */
  function blockedMessage() {
    try {
      if (typeof adapter.notice !== 'function' || !adapter.notice()) return '';
    } catch {
      return '';
    }
    return (
      "This page says you don't have access to this conversation. " +
      'Log in to the account that owns it, or open the share link, then click the button again.'
    );
  }

  /** The floating button: confirm first, or show the job already running. */
  function openExportPanel() {
    // Clicking the floating button again closes an open panel.
    if (panel) {
      panel.close();
      panel = null;
      return;
    }
    syncExportAvailability();
    const blocked = blockedMessage();
    if (blocked) {
      showToast(blocked, 'error', 14000);
      return;
    }
    if (capturing) {
      // Do not start a second job: attach to the one that is running.
      openPanel([], lastCapture || {}, {
        mode: 'capturing',
        progress: captureProgress,
      });
      return;
    }
    openPanel([], {}, { mode: 'confirm' });
  }

  /** Called only by "Start export" (or a retry) in the panel. */
  async function startExport() {
    if (capturing) return { ok: false, error: 'A capture is already running.' };

    if (!CH.capture) {
      const message = 'The capture module did not load. Reload the extension.';
      showToast(message, 'error', 9000);
      if (panel) panel.showCaptureError(message);
      return { ok: false, error: message };
    }

    capturing = true;
    captureCancelRequested = false;
    captureProgress = { label: 'Reading the conversation…', percent: 6 };
    setBusy(true, 'Reading…');
    button.disabled = false;
    button.querySelector('.ch-export-label').textContent = 'Reading…';

    try {
      const result = await CH.capture.run({
        adapter,
        config: {
          pollMs: CONFIG.pollMs,
          stablePolls: CONFIG.stablePolls,
          timeoutMs: CONFIG.scrollTimeoutMs,
        },
        isCancelled: () => captureCancelRequested,
        onProgress: (state) => {
          const label =
            state.phase === 'reading'
              ? 'Preparing the handoff…'
              : `Reading the conversation… ${state.turns} ${state.turns === 1 ? 'turn' : 'turns'} found`;
          const percent =
            state.phase === 'reading' ? 90 : Math.min(85, 8 + Math.max(0, state.turns));
          captureProgress = { label, percent };
          if (panel) panel.showCaptureProgress(label, percent);
        },
      });

      lastCapture = beginActive(result.messages, result.info || {}, 'export');
      lastSnapshot = { messages: result.messages, info: lastCapture, at: Date.now() };
      capturing = false;
      captureProgress = null;
      setBusy(false);
      button.querySelector('.ch-export-label').textContent = buttonLabel;

      if (panel) {
        panel.setActiveToken(CH.active ? CH.active.token() : '');
        panel.showReady(result.messages, lastCapture);
      } else {
        openPanel(result.messages, lastCapture, { mode: 'ready' });
      }
      return { ok: true };
    } catch (error) {
      capturing = false;
      captureProgress = null;
      setBusy(false);
      button.querySelector('.ch-export-label').textContent = buttonLabel;
      const message =
        blockedMessage() ||
        (error && error.message
          ? error.message
          : 'Something went wrong while reading this conversation.');
      console.warn('[CarryMyChat]', error);
      if (panel) {
        panel.showCaptureError(message);
      } else {
        showToast(message, 'error', 12000, diagnosticsActions(error));
      }
      return { ok: false, error: message };
    }
  }

  /**
   * Load older turns after the capture stopped at its time limit.
   *
   * The turns already recovered are passed back in, so a second stop keeps
   * them; the panel replaces its snapshot only when this resolves.
   */
  let continuing = false;
  async function continueCapture(ui) {
    if (continuing) return { ok: false, error: 'A resume is already running.' };
    if (!lastSnapshot || !lastSnapshot.messages.length) {
      return { ok: false, error: 'There is no capture to continue. Close the panel and capture again.' };
    }
    if (!CH.capture) {
      return { ok: false, error: 'The capture module did not load. Reload the extension.' };
    }
    continuing = true;
    const report = ui && typeof ui.progress === 'function' ? ui.progress : () => {};
    const cancelled = () => Boolean(ui && ui.cancelled && ui.cancelled());
    setBusy(true, 'Loading older messages…');
    button.disabled = false;
    button.querySelector('.ch-export-label').textContent = 'Cancel';

    try {
      const result = await CH.capture.run({
        adapter,
        resume: lastSnapshot,
        config: {
          pollMs: CONFIG.pollMs,
          stablePolls: CONFIG.stablePolls,
          timeoutMs: CONFIG.scrollTimeoutMs,
        },
        isCancelled: cancelled,
        onProgress: (state) => {
          report(state.note || `Reading older messages — ${state.turns} turns`, Math.min(95, 10 + state.turns));
          button.querySelector('.ch-export-label').textContent = `Cancel (${state.turns} turns)`;
        },
      });
      lastCapture = beginActive(result.messages, result.info || {}, 'continue');
      lastSnapshot = { messages: result.messages, info: lastCapture, at: Date.now() };
      // The panel's preview guard must follow the new capture, not the old one.
      if (panel) panel.setActiveToken(CH.active ? CH.active.token() : '');
      return { ok: true, messages: result.messages, info: lastCapture };
    } catch (error) {
      return {
        ok: false,
        error: error && error.message ? error.message : 'The older messages could not be loaded.',
      };
    } finally {
      continuing = false;
      setBusy(false);
      button.querySelector('.ch-export-label').textContent = buttonLabel;
    }
  }

  /* ---------------------------------------------------------------- *
   * One active conversation
   * ---------------------------------------------------------------- */

  // The page can change conversation without a reload. An old capture must
  // never stay attached to the new chat, so the active context is cleared and
  // an open panel is closed before it can show the wrong task.
  let activePageKey = `${adapter.id}|${location.href}`;
  function watchConversationNavigation() {
    const key = `${adapter.id}|${location.href}`;
    if (key === activePageKey) return;
    activePageKey = key;
    const current = CH.active ? CH.active.current() : null;
    if (!current) return;
    const ids = CH.active.identify({ platform: adapter.id, url: location.href });
    if (current.url === location.href) return;
    if (current.conversationId && ids.conversationId && current.conversationId === ids.conversationId) {
      // The same conversation got a new message id in the address; the capture
      // is still about this chat.
      return;
    }
    CH.active.invalidate('navigation');
    lastSnapshot = null;
    lastCapture = null;
    if (capturing) {
      captureCancelRequested = true;
      capturing = false;
      setBusy(false);
      button.querySelector('.ch-export-label').textContent = buttonLabel;
    }
    if (panel) {
      panel.close();
      panel = null;
      showToast(
        'The conversation changed, so the handoff panel was closed. Export the chat you are in now.',
        'ok',
        9000,
      );
    }
  }
  window.setInterval(watchConversationNavigation, 1200);

  /* ---------------------------------------------------------------- *
   * Paste into the destination site
   * ---------------------------------------------------------------- */

  async function runPaste() {
    if (!CH.paste) {
      showToast('The paste module did not load. Reload the extension.', 'error', 9000);
      return;
    }

    setBusy(true, 'Reading…');
    let saved = null;
    try {
      saved = await CH.paste.recall();
    } catch (error) {
      showToast(
        `Couldn't read the saved handoff: ${error && error.message ? error.message : error}`,
        'error',
        9000,
      );
      setBusy(false);
      return;
    }

    if (!saved || !saved.text) {
      setBusy(false);
      showToast(
        'No handoff saved yet. Open the other chat, click "Export for handoff", ' +
          'copy it, then come back here.',
        'error',
        10000,
      );
      return;
    }

    setBusy(true, 'Pasting…');
    let result;
    try {
      result = await adapter.insertText(saved.text);
    } catch (error) {
      result = {
        ok: false,
        reason: error && error.message ? error.message : String(error),
      };
    }
    setBusy(false);

    const from = saved.source || 'the other chat';
    const size =
      `${saved.messages || 0} messages · ~${(saved.tokens || 0).toLocaleString()} tokens`;

    if (result && result.ok) {
      showToast(
        `Pasted the handoff from ${from} into ${adapter.label} (${size}). ` +
          'Check it over, then send it.',
        'ok',
        14000,
      );
      return;
    }

    // Insertion failed: put it on the clipboard so one Ctrl+V finishes the job.
    let copied = true;
    try {
      await copyText(saved.text);
    } catch {
      copied = false;
    }

    const why = (result && result.reason) || 'the input box did not accept the text';
    showToast(
      `Couldn't insert the handoff — ${why}. ` +
        (copied
          ? 'It is on your clipboard: click the message box and press Ctrl+V.'
          : 'Copying also failed, so save the file and paste it in by hand.') +
        (saved.truncated ? ' (The saved copy was shortened to fit browser storage.)' : ''),
      'error',
      20000,
      [
        {
          label: 'Download .md',
          run: () =>
            downloadFile(
              `${handoff.fileBase(adapter.id, new Date())}.md`,
              saved.text,
              'text/markdown',
            ),
        },
        { label: 'Try again', run: () => runPaste() },
        ...diagnosticsActions(result && result.reason),
      ],
    );
  }

  button.addEventListener('click', async () => {
    if (canPaste && !canExport) return runPaste();
    return openExportPanel();
  });

  // The page can start on an access error and become readable later, so the
  // button follows the page instead of keeping its first state.
  if (canExport) {
    syncExportAvailability();
    window.setInterval(syncExportAvailability, 2500);
  }

  if (pasteButton) {
    pasteButton.addEventListener('click', async () => {
      if (pasteButton.disabled) return;
      return runPaste();
    });
  }
})();
