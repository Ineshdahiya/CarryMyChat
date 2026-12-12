/*
 * CarryMyChat — local screenshot text (OCR).
 *
 * The OCR engine runs in an offscreen extension page, never in the chat tab's
 * main thread. Tesseract.js, its worker, the WebAssembly core and the English
 * language data all ship inside the extension (src/vendor/). No key, no account
 * and no upload: the images stay in this browser.
 *
 *   prepareImage(file, crop)      darker/lighter fix, crop, contrast, PNG
 *   mergeTexts(pages)             join screenshots and drop repeated lines
 *   recognize(images, options)    progress + cancellation through background
 *
 * The chat page never talks to Tesseract directly; background.js starts the
 * offscreen document and forwards polls.
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});

  const VERSION = '0.16.0';
  const POLL_MS = 320;

  function clean(value) {
    return String(value == null ? '' : value).replace(/\r\n?/g, '\n');
  }

  function normalizedLine(line) {
    return clean(line)
      .toLowerCase()
      .replace(/[“”"'`]/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** How many trailing lines of `left` repeat at the start of `right`. */
  function overlapCount(leftLines, rightLines) {
    const max = Math.min(leftLines.length, rightLines.length, 80);
    for (let size = max; size >= 1; size -= 1) {
      let same = true;
      for (let i = 0; i < size; i += 1) {
        const a = normalizedLine(leftLines[leftLines.length - size + i]);
        const b = normalizedLine(rightLines[i]);
        if (!a || a !== b) {
          same = false;
          break;
        }
      }
      if (same) return size;
    }
    return 0;
  }

  /** Word-level overlap for a re-rendered or slightly moved screenshot. */
  function wordOverlap(left, right) {
    const a = normalizedLine(left).split(' ').filter(Boolean);
    const b = normalizedLine(right).split(' ').filter(Boolean);
    if (!a.length || !b.length) return 0;
    for (let size = Math.min(a.length, b.length, 40); size >= 6; size -= 1) {
      const tail = a.slice(a.length - size).join(' ');
      const head = b.slice(0, size).join(' ');
      if (tail === head) return size;
    }
    return 0;
  }

  /** Cut the first `count` words off a page, to drop a repeated overlap. */
  function skipWords(text, count) {
    let seen = 0;
    let index = 0;
    while (index < text.length && seen < count) {
      if (/[a-z0-9]/i.test(text[index]) && (index === 0 || !/[a-z0-9]/i.test(text[index - 1]))) {
        seen += 1;
      }
      index += 1;
    }
    return index;
  }

  function tidyParagraphs(text) {
    return clean(text)
      .split('\n')
      .map((line) => line.replace(/[ \t]+$/g, ''))
      .filter((line, index, lines) => {
        // At most one empty line between paragraphs, but keep code indentation.
        if (line.trim()) return true;
        return index > 0 && lines[index - 1].trim();
      })
      .join('\n')
      .trim();
  }

  /**
   * In order, one page after another. A repeated footer/header or a paragraph
   * that continues across two screenshots is kept once.
   */
  function mergeTexts(pages) {
    const list = (pages || [])
      .map((page) => (typeof page === 'string' ? { text: page } : page || {}))
      .map((page) => ({ ...page, text: tidyParagraphs(page.text) }))
      .filter((page) => page.text);
    if (!list.length) return { text: '', pages: [], overlaps: [] };

    const overlaps = [];
    let merged = list[0].text;
    for (let i = 1; i < list.length; i += 1) {
      const next = list[i].text;
      const leftLines = merged.split('\n');
      const rightLines = next.split('\n');
      const count = overlapCount(leftLines, rightLines);
      if (count) {
        overlaps.push({ page: i, lines: count, words: 0 });
        merged += `\n${rightLines.slice(count).join('\n')}`;
      } else {
        const shared = wordOverlap(merged.slice(-1600), next.slice(0, 1600));
        if (shared) {
          overlaps.push({ page: i, lines: 0, words: shared });
          merged += `\n${next.slice(skipWords(next, shared)).replace(/^\s+/, '')}`;
        } else {
          overlaps.push({ page: i, lines: 0, words: 0 });
          merged += `\n\n${next}`;
        }
      }
    }
    return { text: tidyParagraphs(merged), pages: list, overlaps };
  }

  function clamp(value) {
    return Math.max(0, Math.min(255, Math.round(value)));
  }

  /**
   * Read one image file and make it easier for OCR: crop, upscale small text,
   * fix a dark screenshot, and stretch the contrast.
   *
   * @param {File|Blob} file
   * @param {{crop?: {x:number,y:number,w:number,h:number}, maxSide?: number}} [options]
   */
  async function prepareImage(file, options = {}) {
    const bitmap = await createImageBitmap(file);
    try {
      const crop = options.crop || { x: 0, y: 0, w: 1, h: 1 };
      const sx = Math.max(0, Math.min(1, crop.x || 0)) * bitmap.width;
      const sy = Math.max(0, Math.min(1, crop.y || 0)) * bitmap.height;
      const sw = Math.max(24, Math.min(1, crop.w || 1) * bitmap.width);
      const sh = Math.max(24, Math.min(1, crop.h || 1) * bitmap.height);

      const maxSide = options.maxSide || 1800;
      let scale = 1;
      if (sw < 900) scale = Math.min(2, 1100 / Math.max(1, sw));
      else if (sh > maxSide * 1.6) scale = maxSide / sh;
      if (scale > 2) scale = 2;

      const width = Math.max(32, Math.round(sw * scale));
      const height = Math.max(32, Math.round(sh * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(bitmap, sx, sy, sw, sh, 0, 0, width, height);

      const image = context.getImageData(0, 0, width, height);
      const data = image.data;
      let total = 0;
      for (let i = 0; i < data.length; i += 4) {
        total += data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
      }
      const mean = total / Math.max(1, data.length / 4);
      // A dark theme screenshot is light text on a dark box; invert it so the
      // OCR engine sees the light-background case it is trained on.
      const invert = options.invert == null ? mean < 105 : Boolean(options.invert);
      for (let i = 0; i < data.length; i += 4) {
        let gray = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
        if (invert) gray = 255 - gray;
        // Stretch the range around the page's own brightness.
        data[i] = data[i + 1] = data[i + 2] = clamp((gray - mean * (invert ? 0 : 1)) * 1.28 + 128);
        data[i + 3] = 255;
      }
      context.putImageData(image, 0, 0);
      return {
        dataUrl: canvas.toDataURL('image/png'),
        width,
        height,
        inverted: invert,
      };
    } finally {
      if (bitmap.close) bitmap.close();
    }
  }

  function available() {
    return Boolean(globalThis.chrome && chrome.runtime && chrome.runtime.id);
  }

  async function send(message) {
    return chrome.runtime.sendMessage(message);
  }

  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * OCR the prepared images in order.
   *
   * @param {string[]} images data URLs, in the order the user arranged them
   * @param {{onProgress?: (state: object) => void, cancelled?: () => boolean}} [options]
   */
  async function recognize(images, options = {}) {
    if (!available()) throw new Error('The OCR engine is not available on this page.');
    if (!Array.isArray(images) || !images.length) throw new Error('There is no screenshot to read.');
    const jobId = `job-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
    const cancelled = () => Boolean(options.cancelled && options.cancelled());
    const report = (state) => {
      if (typeof options.onProgress === 'function') options.onProgress(state);
    };

    try {
      await send({ type: 'ch-ocr-start', jobId, images, language: 'eng' });
    } catch (error) {
      throw new Error(
        `The local OCR engine could not start: ${error && error.message ? error.message : error}`,
      );
    }

    let idle = 0;
    for (;;) {
      if (cancelled()) {
        send({ type: 'ch-ocr-cancel', jobId }).catch(() => {});
        const stop = new Error('Screenshot reading was stopped.');
        stop.cancelled = true;
        throw stop;
      }
      let state = null;
      try {
        state = await send({ type: 'ch-ocr-poll', jobId });
      } catch {
        state = null;
      }
      if (state && state.state === 'pending') idle += 1;
      else idle = 0;
      if (state && state.ok === false && state.error) throw new Error(state.error);
      if (state && state.state === 'done') {
        report({ phase: 'done', text: state.text || '', pages: state.pages || [], overlap: state.overlap || [] });
        return {
          text: state.text || '',
          pages: state.pages || [],
          overlap: state.overlap || [],
          insecure: Boolean(state.insecure),
        };
      }
      if (state && state.state === 'cancelled') {
        const stop = new Error('Screenshot reading was stopped.');
        stop.cancelled = true;
        throw stop;
      }
      if (state && state.state === 'running') {
        report({
          phase: 'recognizing',
          page: state.page || 0,
          total: state.total || images.length,
          progress: state.progress || 0,
          label: state.label || 'Reading the screenshot…',
        });
      } else if (idle > 90) {
        throw new Error('The OCR engine did not answer. Close the panel and try again.');
      }
      await wait(POLL_MS);
    }
  }

  CH.ocr = {
    VERSION,
    available,
    prepareImage,
    mergeTexts,
    recognize,
    overlapCount,
    tidyParagraphs,
  };
})();
