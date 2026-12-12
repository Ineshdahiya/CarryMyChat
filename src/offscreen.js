/*
 * CarryMyChat — offscreen OCR worker host.
 *
 * The content script cannot start a WebAssembly worker inside the chat page,
 * so background.js opens this hidden extension page. Everything here is local:
 * Tesseract, its worker, the core and the language data come from src/vendor/.
 *
 * One worker is reused between jobs. A cancel terminates it, so a stopped job
 * cannot keep a CPU busy in the background.
 */
(() => {
  'use strict';

  const JOBS = new Map();
  let workerPromise = null;
  let activeJob = '';

  function vendor(path) {
    return chrome.runtime.getURL(`src/vendor/${path}`);
  }

  function progressFor(jobId, message) {
    const job = JOBS.get(jobId);
    if (!job) return;
    if (!message) return;
    const status = String(message.status || '');
    const value = Number(message.progress) || 0;
    if (status === 'recognizing text') {
      job.progress = value;
    } else if (status) {
      job.label = status.replace(/_/g, ' ');
      job.progress = value * 0.15;
    }
  }

  async function getWorker(jobId) {
    if (workerPromise) return workerPromise;
    const job = JOBS.get(jobId);
    if (job) job.label = 'Loading the OCR engine (first time only)…';
    workerPromise = Tesseract.createWorker('eng', 1, {
      workerPath: vendor('worker.min.js'),
      corePath: chrome.runtime.getURL('src/vendor'),
      langPath: chrome.runtime.getURL('src/vendor'),
      workerBlobURL: false,
      cacheMethod: 'none',
      logger: (message) => progressFor(activeJob, message),
      errorHandler: (error) => console.warn('[CarryMyChat] OCR worker:', error),
    }).catch((error) => {
      workerPromise = null;
      throw error;
    });
    return workerPromise;
  }

  async function terminateWorker() {
    const pending = workerPromise;
    workerPromise = null;
    if (!pending) return;
    try {
      const worker = await pending;
      await worker.terminate();
    } catch {
      // A worker that never started needs no cleanup.
    }
  }

  function collectWords(blocks) {
    const out = [];
    const walk = (node, depth) => {
      if (!node || depth > 8) return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item, depth + 1);
        return;
      }
      if (typeof node !== 'object') return;
      if (typeof node.text === 'string' && typeof node.confidence === 'number' && !node.words) {
        if (node.confidence > 0 && node.confidence < 65 && node.text.trim().length > 2) {
          out.push({ word: node.text.trim(), confidence: Math.round(node.confidence) });
        }
      }
      for (const value of Object.values(node)) {
        if (value && typeof value === 'object') walk(value, depth + 1);
      }
    };
    walk(blocks, 0);
    const seen = new Set();
    return out.filter((item) => {
      const key = item.word.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 40);
  }

  async function runJob(job) {
    activeJob = job.id;
    try {
      const worker = await getWorker(job.id);
      const pages = [];
      for (let index = 0; index < job.images.length; index += 1) {
        if (job.cancelled) return;
        job.page = index + 1;
        job.label = `Reading screenshot ${index + 1} of ${job.images.length}…`;
        job.progress = 0;
        const result = await worker.recognize(job.images[index], {}, { text: true, blocks: true });
        if (job.cancelled) return;
        const data = (result && result.data) || {};
        pages.push({
          index,
          text: String(data.text || ''),
          confidence: Math.round(Number(data.confidence) || 0),
          uncertain: collectWords(data.blocks),
        });
      }
      job.pages = pages;
      job.text = pages.map((page) => page.text).join('\n\n');
      job.state = 'done';
      job.label = 'Screenshot text is ready.';
      job.progress = 1;
    } catch (error) {
      job.state = 'error';
      job.error = `The local OCR engine failed: ${error && error.message ? error.message : error}`;
      workerPromise = null;
    } finally {
      activeJob = '';
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return false;

    if (message.type === 'ch-ocr-start') {
      const job = {
        id: message.jobId,
        images: Array.isArray(message.images) ? message.images : [],
        state: 'running',
        page: 0,
        total: (message.images || []).length,
        progress: 0,
        label: 'Starting the local OCR engine…',
        text: '',
        pages: [],
        cancelled: false,
        error: '',
      };
      JOBS.set(job.id, job);
      runJob(job);
      sendResponse({ ok: true, jobId: job.id });
      return false;
    }

    if (message.type === 'ch-ocr-poll') {
      const job = JOBS.get(message.jobId);
      if (!job) {
        sendResponse({ ok: true, state: 'pending' });
        return false;
      }
      if (job.state === 'done' && job.text) {
        const merged = CHMerge(job.pages);
        sendResponse({
          ok: true,
          state: 'done',
          text: merged.text,
          pages: job.pages,
          overlap: merged.overlaps,
        });
        // Keep the result for a repeated poll, then release the memory.
        setTimeout(() => JOBS.delete(job.id), 30000);
        return false;
      }
      sendResponse({
        ok: job.state !== 'error',
        state: job.state,
        error: job.error,
        page: job.page,
        total: job.total,
        progress: job.progress,
        label: job.label,
      });
      return false;
    }

    if (message.type === 'ch-ocr-cancel') {
      const job = JOBS.get(message.jobId);
      if (job) {
        job.cancelled = true;
        job.state = 'cancelled';
      }
      terminateWorker();
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  /** The page cannot load ocr.js (it runs in the tab), so merge here too. */
  function CHMerge(pages) {
    const tidy = (text) =>
      String(text || '')
        .split('\n')
        .map((line) => line.replace(/[ \t]+$/g, ''))
        .filter((line, index, lines) => line.trim() || (index > 0 && lines[index - 1].trim()))
        .join('\n')
        .trim();
    const list = (pages || []).map((page) => tidy(page.text)).filter(Boolean);
    if (!list.length) return { text: '', overlaps: [] };
    let text = list[0];
    const overlaps = [];
    for (let i = 1; i < list.length; i += 1) {
      const next = list[i].split('\n');
      const left = text.split('\n');
      const max = Math.min(left.length, next.length, 80);
      let count = 0;
      for (let size = max; size >= 1; size -= 1) {
        let same = true;
        for (let j = 0; j < size; j += 1) {
          const a = left[left.length - size + j].toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
          const b = next[j].toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
          if (!a || a !== b) {
            same = false;
            break;
          }
        }
        if (same) {
          count = size;
          break;
        }
      }
      overlaps.push({ page: i, lines: count });
      text += `\n${next.slice(count).join('\n')}`;
    }
    return { text: tidy(text), overlaps };
  }
})();
