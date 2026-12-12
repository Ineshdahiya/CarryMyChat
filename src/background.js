/*
 * CarryMyChat — background worker.
 *
 * The content script cannot call the API itself (the page's origin would be
 * the caller), so it sends the too-long part of the conversation here. This is
 * the only place the API key is used.
 *
 * Long input is split into chunks, each summarized, then the briefs are merged
 * with the same instructions, so a 300k-character conversation still fits one
 * request at the end.
 */

const SUMMARY_BRIEF = [
  'You summarise one part of a long conversation between a user and an AI assistant,',
  'so that a different AI can continue the conversation as if it had been there.',
  '',
  'Write a compact brief of under 350 words: plain prose plus short bullets.',
  'Cover, in this order:',
  '1. What is being worked on, and the goal right now.',
  '2. Decisions and constraints already settled.',
  '3. Current state: code, files, data, and anything already tried that failed.',
  '4. Open questions and next steps at the end of this part.',
  '',
  'Keep concrete details — names, numbers, file paths, error messages — and drop',
  'pleasantries and repetition. Start with the content: no "here is a summary".',
].join('\n');

const MERGE_BRIEF = [
  'You are given several briefs, each summarising a consecutive part of ONE long',
  'conversation between a user and an AI assistant.',
  '',
  'Merge them into a single brief of under 350 words with the same four parts:',
  '1. What is being worked on and the goal now.',
  '2. Decisions and constraints already settled.',
  '3. Current state, including failures already ruled out.',
  '4. Open questions and next steps at the end.',
  '',
  'Later briefs win when they contradict earlier ones. Keep concrete details,',
  'drop repetition, and start with the content — no preamble.',
].join('\n');

// ~30k characters per request (~7.5k tokens).
const CHUNK_CHARS = 30000;
// Never summarize more than this; the oldest content is dropped first.
const MAX_CHARS = 180000;
const REQUEST_TIMEOUT_MS = 90000;

/* ------------------------------------------------------------------ *\
 * Optional advanced analysis (off by default)
 * ------------------------------------------------------------------ */

const ADVANCED_BRIEF = [
  'You compare an AI reply with the original conversation handoff.',
  'Use only the supplied handoff facts. Do not invent facts.',
  'Answer with short lines in this exact shape:',
  'STATUS: Correct|Missing|Contradicted|Partially understood|Needs review',
  'AREA: one of objective, request, completed, pending, decisions, preferences,',
  '  technical, files, blockers, next',
  'DETAIL: what the reply says about it, briefly.',
  'Add one block per area. Add a final line: SUMMARY: one sentence.',
].join('\n');

function advancedEndpoint(settings) {
  const base = String(settings.baseUrl || '').replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) {
    throw new Error('The advanced analysis address is not an http(s) URL.');
  }
  return `${base}/chat/completions`;
}

/**
 * Ask a user-configured endpoint to compare the reply.
 * Images are only sent when the user turned on vision.
 */
async function analyzeAdvanced(settings, payload) {
  if (!settings || !settings.enabled) throw new Error('Advanced analysis is turned off.');
  if (!settings.consent) throw new Error('Advanced analysis needs your consent in Settings.');
  const model = String(settings.model || '').trim();
  if (!model) throw new Error('Set a model name in Settings first.');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const facts = String(payload.handoff || '').slice(0, 60000);
  const reply = String(payload.reply || '').slice(0, 40000);
  const images = Array.isArray(payload.images) ? payload.images.slice(0, 6) : [];
  const content = [{ type: 'text', text: `HANDOFF:\n${facts}\n\nAI REPLY:\n${reply || '(the reply is in the screenshots)'}` }];
  if (settings.vision && images.length) {
    for (const url of images) content.push({ type: 'image_url', image_url: { url } });
  }

  try {
    const response = await fetch(advancedEndpoint(settings), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        messages: [
          { role: 'system', content: ADVANCED_BRIEF },
          { role: 'user', content },
        ],
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`The advanced endpoint returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
    }
    const data = await response.json();
    const message = data && data.choices && data.choices[0] && data.choices[0].message;
    const text = message && (typeof message.content === 'string' ? message.content : '');
    if (!text || !String(text).trim()) throw new Error('The advanced endpoint returned an empty answer.');
    return String(text).trim();
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error('The advanced request took too long and was stopped.');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ *\
 * Offscreen OCR host: start it once, close it after a quiet minute
 * ------------------------------------------------------------------ */

let offscreenReady = null;
let offscreenTimer = 0;

async function ensureOffscreen() {
  if (offscreenReady) return offscreenReady;
  offscreenReady = (async () => {
    if (!chrome.offscreen) {
      throw new Error('This Chrome version cannot run the local OCR engine. Update Chrome.');
    }
    const created = await chrome.offscreen.hasDocument().catch(() => false);
    if (!created) {
      await chrome.offscreen.createDocument({
        url: 'src/offscreen.html',
        reasons: ['WORKERS', 'BLOBS'],
        justification: 'Read AI reply screenshots locally with Tesseract.js.',
      });
    }
    // The offscreen page loads its script before this resolves.
    await new Promise((resolve) => setTimeout(resolve, 150));
  })().catch((error) => {
    offscreenReady = null;
    throw error;
  });
  return offscreenReady;
}

function keepOffscreenAlive() {
  clearTimeout(offscreenTimer);
  offscreenTimer = setTimeout(async () => {
    try {
      if (chrome.offscreen && (await chrome.offscreen.hasDocument())) {
        await chrome.offscreen.closeDocument();
      }
    } catch {
      // Nothing to close.
    }
    offscreenReady = null;
  }, 60000);
}

function split(text, size) {
  const parts = [];
  let rest = String(text || '');
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n\n', size);
    if (cut < size * 0.5) cut = size;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest.trim()) parts.push(rest);
  return parts;
}

function endpointOf(settings) {
  const base = String(settings.baseUrl || '').replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) {
    throw new Error(`The API base URL "${base}" is not an http(s) address.`);
  }
  return `${base}/chat/completions`;
}

async function callModel(settings, system, user) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(endpointOf(settings), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.apiKey}`,
      },
      body: JSON.stringify({
        model: settings.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(
        `The API returned HTTP ${response.status}` +
          (detail ? `: ${detail.slice(0, 200)}` : ''),
      );
    }

    const data = await response.json();
    const text =
      data && data.choices && data.choices[0] && data.choices[0].message
        ? data.choices[0].message.content
        : '';
    if (!text || !String(text).trim()) {
      throw new Error('The API returned an empty summary.');
    }
    return String(text).trim();
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error('The API request took too long and was stopped.');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** transcript text -> one brief. */
async function summarize(settings, transcript) {
  const full = String(transcript || '');
  const capped =
    full.length > MAX_CHARS
      ? '[... earlier content left out to fit the request ...]\n\n' +
        full.slice(-MAX_CHARS)
      : full;

  if (!capped.trim()) throw new Error('There was nothing to summarize.');

  let chunks = split(capped, CHUNK_CHARS);
  let brief;

  if (chunks.length === 1) {
    brief = await callModel(settings, SUMMARY_BRIEF, capped);
  } else {
    const briefs = [];
    for (const chunk of chunks) {
      briefs.push(await callModel(settings, SUMMARY_BRIEF, chunk));
    }

    let merged = briefs.join('\n\n');
    // Merge in rounds until one short brief remains.
    while (split(merged, CHUNK_CHARS).length > 1) {
      const groups = split(merged, CHUNK_CHARS);
      const next = [];
      for (const group of groups) {
        next.push(await callModel(settings, MERGE_BRIEF, group));
      }
      merged = next.join('\n\n');
    }
    brief = await callModel(settings, MERGE_BRIEF, merged);
  }

  return brief;
}

if (globalThis.chrome && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    // OCR: the content script speaks to the offscreen page through here.
    if (message && /^ch-ocr-(start|poll|cancel)$/.test(message.type)) {
      (async () => {
        await ensureOffscreen();
        keepOffscreenAlive();
        const reply = await chrome.runtime.sendMessage(message);
        sendResponse(reply || { ok: false, error: 'The OCR page did not answer.' });
      })().catch((error) =>
        sendResponse({ ok: false, error: error && error.message ? error.message : String(error) }),
      );
      return true;
    }

    if (message && message.type === 'chat-handoff:analyze') {
      analyzeAdvanced(message.settings || {}, message.payload || {})
        .then((text) => sendResponse({ ok: true, text }))
        .catch((error) =>
          sendResponse({ ok: false, error: error && error.message ? error.message : String(error) }),
        );
      return true;
    }

    if (!message || message.type !== 'chat-handoff:summarize') return false;

    const settings = message.settings || {};
    if (!settings.apiKey) {
      sendResponse({ ok: false, error: 'no API key is set' });
      return false;
    }

    summarize(settings, message.transcript)
      .then((summary) => sendResponse({ ok: true, summary }))
      .catch((error) =>
        sendResponse({
          ok: false,
          error: error && error.message ? error.message : String(error),
        }),
      );

    return true; // keep the channel open for the async reply
  });
}

// The toolbar button has no popup: clicking it opens the settings page.
if (globalThis.chrome && chrome.action && chrome.action.onClicked) {
  chrome.action.onClicked.addListener(() => {
    chrome.runtime.openOptionsPage();
  });
}

// Loaded by the Node checks as well as by Chrome.
globalThis.CHBackground = {
  summarize,
  split,
  callModel,
  analyzeAdvanced,
  advancedEndpoint,
  CHUNK_CHARS,
  MAX_CHARS,
};

void ensureOffscreen;
void keepOffscreenAlive;
