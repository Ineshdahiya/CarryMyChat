/*
 * CarryMyChat — settings.
 *
 * One object in chrome.storage.local, shared by the content script and the
 * options page. The API key never leaves this browser except as the
 * Authorization header of a summary request the user triggered.
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});

  const STORAGE_KEY = 'settings';

  const DEFAULTS = {
    // 'prompt' — never call an API; ask the receiving AI to work from the
    //            prompt and the downloaded file.
    // 'api'    — summarize the too-long part here with the key below.
    method: 'prompt',
    apiKey: '',
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    // Optional semantic comparison of a received reply. Off by default; local
    // OCR and rule-based comparison never need it.
    advanced: {
      enabled: false,
      consent: false,
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: '',
      apiKey: '',
      vision: false,
    },
  };

  function normaliseAdvanced(raw) {
    const input = raw || {};
    return {
      enabled: Boolean(input.enabled),
      consent: Boolean(input.consent),
      baseUrl:
        String(input.baseUrl || DEFAULTS.advanced.baseUrl).trim() || DEFAULTS.advanced.baseUrl,
      model: String(input.model || '').trim(),
      apiKey: String(input.apiKey || '').trim(),
      vision: Boolean(input.vision),
    };
  }

  function normalise(raw) {
    const input = raw || {};
    const method = input.method === 'api' ? 'api' : 'prompt';
    return {
      method,
      apiKey: String(input.apiKey || '').trim(),
      model: String(input.model || DEFAULTS.model).trim() || DEFAULTS.model,
      baseUrl: (String(input.baseUrl || DEFAULTS.baseUrl).trim() || DEFAULTS.baseUrl)
        .replace(/\/+$/, ''),
      advanced: normaliseAdvanced(input.advanced),
    };
  }

  async function load() {
    try {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      return normalise(stored && stored[STORAGE_KEY]);
    } catch (error) {
      console.warn('[CarryMyChat] Settings could not be read; using defaults.', error);
      return normalise(null);
    }
  }

  async function save(raw) {
    const settings = normalise(raw);
    await chrome.storage.local.set({ [STORAGE_KEY]: settings });
    return settings;
  }

  CH.settings = { DEFAULTS, STORAGE_KEY, normalise, load, save };
})();
