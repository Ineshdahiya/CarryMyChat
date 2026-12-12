/*
 * CarryMyChat — options page.
 *
 * Saves the summary settings, asks for host access to a custom API address,
 * and can send one tiny request to check that the key works.
 */
(() => {
  'use strict';

  const CH = globalThis.CH;
  const form = document.getElementById('form');
  const apiFields = document.getElementById('api-fields');
  const status = document.getElementById('status');
  const keyInput = document.getElementById('apiKey');
  const modelInput = document.getElementById('model');
  const baseUrlInput = document.getElementById('baseUrl');
  const testButton = document.getElementById('test');
  const clearButton = document.getElementById('clear');

  let saved = null;

  function setStatus(message, kind, timeout) {
    status.textContent = message;
    status.dataset.kind = kind || '';
    window.clearTimeout(setStatus.timer);
    if (timeout) {
      setStatus.timer = window.setTimeout(() => {
        status.textContent = '';
        status.dataset.kind = '';
      }, timeout);
    }
  }

  function readForm() {
    const method = form.querySelector('input[name="method"]:checked').value;
    return {
      method,
      apiKey: keyInput.value.trim(),
      model: modelInput.value.trim(),
      baseUrl: baseUrlInput.value.trim(),
      // The long-conversation form must not switch the optional advanced
      // analysis off when it saves.
      advanced: saved && saved.advanced ? saved.advanced : undefined,
    };
  }

  function paint(settings) {
    saved = settings;
    form.querySelector(`input[name="method"][value="${settings.method}"]`).checked = true;
    keyInput.value = settings.apiKey;
    modelInput.value = settings.model;
    baseUrlInput.value = settings.baseUrl;
    apiFields.hidden = settings.method !== 'api';
    testButton.disabled = !settings.apiKey || settings.method !== 'api';
  }

  /** Host access for an API address other than OpenAI's. */
  async function ensureHostAccess(baseUrl) {
    let origin;
    try {
      origin = new URL(baseUrl).origin + '/*';
    } catch {
      throw new Error('That base URL is not a valid address.');
    }

    if (origin === 'https://api.openai.com/*') return true;

    // Must run while the click is still a user gesture.
    return chrome.permissions.request({ origins: [origin] });
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const draft = readForm();

    try {
      if (draft.method === 'api') {
        if (!draft.apiKey) throw new Error('Add an API key, or choose the prompt style.');
        const newOrigin = new URL(draft.baseUrl).origin;
        const oldOrigin = saved && saved.baseUrl ? new URL(saved.baseUrl).origin : '';
        if (newOrigin !== oldOrigin && !(await ensureHostAccess(draft.baseUrl))) {
          throw new Error(
            'Chrome did not allow access to that API host, so summaries cannot be made there.',
          );
        }
      }
    } catch (error) {
      setStatus(error.message, 'error');
      return;
    }

    try {
      const settings = await CH.settings.save(draft);
      paint(settings);
      setStatus('Saved.', 'ok', 3000);
    } catch (error) {
      setStatus(`Could not save: ${error.message}`, 'error');
    }
  });

  form.querySelectorAll('input[name="method"]').forEach((input) => {
    input.addEventListener('change', () => {
      const method = form.querySelector('input[name="method"]:checked').value;
      apiFields.hidden = method !== 'api';
      testButton.disabled = method !== 'api' || !keyInput.value.trim();
    });
  });

  testButton.addEventListener('click', async () => {
    const draft = readForm();
    if (!draft.apiKey) {
      setStatus('Add an API key first.', 'error');
      return;
    }

    testButton.disabled = true;
    setStatus('Testing…');
    try {
      const reply = await chrome.runtime.sendMessage({
        type: 'chat-handoff:summarize',
        settings: draft,
        transcript: 'User: say OK\n\nAssistant: OK',
      });
      if (reply && reply.ok) {
        setStatus('The key works — the model answered.', 'ok', 6000);
      } else {
        setStatus(`That did not work: ${(reply && reply.error) || 'no reply'}`, 'error');
      }
    } catch (error) {
      setStatus(`That did not work: ${error.message}`, 'error');
    } finally {
      testButton.disabled = false;
    }
  });

  clearButton.addEventListener('click', async () => {
    keyInput.value = '';
    try {
      const settings = await CH.settings.save({ ...readForm(), apiKey: '' });
      paint(settings);
      setStatus('Key removed. Long conversations use the prompt style now.', 'ok', 5000);
    } catch (error) {
      setStatus(`Could not save: ${error.message}`, 'error');
    }
  });

  CH.settings.load().then((settings) => {
    // A missing key with method "api" is the same as the prompt style in use.
    if (settings.method === 'api' && !settings.apiKey) {
      paint({ ...settings, method: 'prompt', apiKey: '' });
      saved = settings;
      paintAdvanced(settings.advanced);
      return;
    }
    paint(settings);
    paintAdvanced(settings.advanced);
  });

  /* ---------------------------------------------------------------- *
   * Optional advanced analysis
   * ---------------------------------------------------------------- */

  const advEnabled = document.getElementById('advEnabled');
  const advFields = document.getElementById('adv-fields');
  const advBaseUrl = document.getElementById('advBaseUrl');
  const advModel = document.getElementById('advModel');
  const advApiKey = document.getElementById('advApiKey');
  const advVision = document.getElementById('advVision');
  const advConsent = document.getElementById('advConsent');
  const advSave = document.getElementById('advSave');
  const advTest = document.getElementById('advTest');
  const advOff = document.getElementById('advOff');
  const advStatus = document.getElementById('adv-status');

  function setAdvStatus(message, kind, timeout) {
    advStatus.textContent = message;
    advStatus.dataset.kind = kind || '';
    window.clearTimeout(setAdvStatus.timer);
    if (timeout) {
      setAdvStatus.timer = window.setTimeout(() => {
        advStatus.textContent = '';
        advStatus.dataset.kind = '';
      }, timeout);
    }
  }

  function paintAdvanced(advanced) {
    const value = advanced || {};
    advEnabled.checked = Boolean(value.enabled);
    advBaseUrl.value = value.baseUrl || 'http://127.0.0.1:11434/v1';
    advModel.value = value.model || '';
    advApiKey.value = value.apiKey || '';
    advVision.checked = Boolean(value.vision);
    advConsent.checked = Boolean(value.consent);
    advFields.hidden = !value.enabled;
  }

  function advancedDraft() {
    return {
      enabled: advEnabled.checked,
      consent: advConsent.checked,
      baseUrl: advBaseUrl.value.trim(),
      model: advModel.value.trim(),
      apiKey: advApiKey.value.trim(),
      vision: advVision.checked,
    };
  }

  advEnabled.addEventListener('change', () => {
    advFields.hidden = !advEnabled.checked;
    if (advEnabled.checked) advBaseUrl.focus();
  });

  advSave.addEventListener('click', async () => {
    const draft = advancedDraft();
    if (draft.enabled) {
      if (!draft.model) {
        setAdvStatus('Add the model name you want to use.', 'error');
        advModel.focus();
        return;
      }
      if (!draft.consent) {
        setAdvStatus('Tick “I understand and agree” before you turn this on.', 'error');
        advConsent.focus();
        return;
      }
      try {
        const origin = new URL(draft.baseUrl).origin;
        if (origin !== 'https://api.openai.com' && !(await ensureHostAccess(draft.baseUrl))) {
          setAdvStatus('Chrome did not allow access to that endpoint.', 'error');
          return;
        }
      } catch {
        setAdvStatus('That base URL is not a valid http(s) address.', 'error');
        return;
      }
    }
    try {
      const current = await CH.settings.load();
      const next = await CH.settings.save({ ...current, advanced: draft });
      paintAdvanced(next.advanced);
      setAdvStatus(draft.enabled ? 'Advanced analysis is on.' : 'Advanced analysis is off.', 'ok', 4000);
    } catch (error) {
      setAdvStatus(`Could not save: ${error.message}`, 'error');
    }
  });

  advOff.addEventListener('click', async () => {
    advEnabled.checked = false;
    advConsent.checked = false;
    advFields.hidden = true;
    try {
      const current = await CH.settings.load();
      const next = await CH.settings.save({
        ...current,
        advanced: { ...advancedDraft(), enabled: false, consent: false },
      });
      paintAdvanced(next.advanced);
      setAdvStatus('Advanced analysis is off. Replies stay in this browser.', 'ok', 5000);
    } catch (error) {
      setAdvStatus(`Could not save: ${error.message}`, 'error');
    }
  });

  advTest.addEventListener('click', async () => {
    const draft = advancedDraft();
    if (!draft.model) {
      setAdvStatus('Add the model name first.', 'error');
      return;
    }
    if (!draft.consent) {
      setAdvStatus('Tick “I understand and agree” first. The test sends a short example to the endpoint.', 'error');
      return;
    }
    advTest.disabled = true;
    setAdvStatus('Testing the endpoint…');
    try {
      const reply = await chrome.runtime.sendMessage({
        type: 'chat-handoff:analyze',
        settings: { ...draft, enabled: true },
        payload: {
          handoff: '- Current objective: test the endpoint.',
          reply: 'I will test the endpoint.',
        },
      });
      if (reply && reply.ok) setAdvStatus('The endpoint answered.', 'ok', 6000);
      else setAdvStatus(`That did not work: ${(reply && reply.error) || 'no reply'}`, 'error');
    } catch (error) {
      setAdvStatus(`That did not work: ${error.message}`, 'error');
    } finally {
      advTest.disabled = false;
    }
  });

  /* ---------------------------------------------------------------- *
   * Import a ChatGPT data export (conversations.json)
   * ---------------------------------------------------------------- */

  const exportFile = document.getElementById('exportFile');
  const picker = document.getElementById('import-picker');
  const convSelect = document.getElementById('convSelect');
  const preview = document.getElementById('preview');
  const importCopy = document.getElementById('importCopy');
  const importMd = document.getElementById('importMd');
  const importJson = document.getElementById('importJson');
  const importStatus = document.getElementById('import-status');

  // The preview is shortened for the textarea; copying and downloading use the
  // whole handoff kept in `current`.
  const PREVIEW_CHARS = 6000;

  let imported = null;
  let current = null;

  function setImportStatus(message, kind, timeout) {
    importStatus.textContent = message;
    importStatus.dataset.kind = kind || '';
    window.clearTimeout(setImportStatus.timer);
    if (timeout) {
      setImportStatus.timer = window.setTimeout(() => {
        importStatus.textContent = '';
        importStatus.dataset.kind = '';
      }, timeout);
    }
  }

  function download(filename, text, type) {
    const blob = new Blob([text], { type: `${type};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function showConversation(index) {
    const conversation = imported && imported.conversations[index];
    if (!conversation) return;

    const date = conversation.updatedAt || conversation.createdAt || new Date();
    const text = CH.handoff.compose({
      messages: conversation.messages,
      label: 'ChatGPT',
      date,
      includeHeader: true,
      number: true,
    });

    current = {
      conversation,
      date,
      text,
      base: CH.handoff.fileBase('chatgpt', date),
    };

    preview.value =
      text.length > PREVIEW_CHARS
        ? `${text.slice(0, PREVIEW_CHARS)}\n\n… preview shortened; ` +
          `the full ${text.length.toLocaleString()} characters are copied or downloaded.`
        : text;
  }

  exportFile.addEventListener('change', async () => {
    const file = exportFile.files && exportFile.files[0];
    if (!file) return;

    picker.hidden = true;
    current = null;
    setImportStatus(`Reading ${file.name}…`);

    try {
      const parsed = CH.importer.load(await file.text());

      if (!parsed.conversations.length) {
        setImportStatus(
          'That file has no conversations with readable messages in it.',
          'error',
        );
        return;
      }

      imported = parsed;
      convSelect.replaceChildren();
      for (const [index, conversation] of parsed.conversations.entries()) {
        const option = document.createElement('option');
        option.value = String(index);
        const count = conversation.messageCount;
        option.textContent = `${conversation.title} — ${count} message${count === 1 ? '' : 's'}`;
        convSelect.append(option);
      }

      picker.hidden = false;
      convSelect.selectedIndex = 0;
      showConversation(0);
      setImportStatus(
        `${parsed.conversations.length} conversations found. Pick one to preview it.`,
        'ok',
        6000,
      );
    } catch (error) {
      setImportStatus(
        (error && error.message) || 'Could not read that file.',
        'error',
      );
    }
  });

  convSelect.addEventListener('change', () => {
    showConversation(Number(convSelect.value));
  });

  importCopy.addEventListener('click', async () => {
    if (!current) return;
    try {
      await navigator.clipboard.writeText(current.text);
      setImportStatus('Copied. Paste it into the other chat.', 'ok', 5000);
    } catch {
      setImportStatus(
        'Could not copy. Select the preview and copy it by hand.',
        'error',
      );
    }
  });

  importMd.addEventListener('click', () => {
    if (!current) return;
    download(`${current.base}.md`, current.text, 'text/markdown');
    setImportStatus(`Saved ${current.base}.md`, 'ok', 5000);
  });

  importJson.addEventListener('click', () => {
    if (!current) return;
    const payload = JSON.stringify(
      CH.handoff.json({
        messages: current.conversation.messages,
        site: 'chatgpt',
        label: 'ChatGPT',
        url: '',
        title: current.conversation.title,
        date: current.date,
        maxTokens: 60000,
        tailCount: 10,
        truncated: false,
      }),
      null,
      2,
    );
    download(`${current.base}.json`, payload, 'application/json');
    setImportStatus(`Saved ${current.base}.json`, 'ok', 5000);
  });
})();
