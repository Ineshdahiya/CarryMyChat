/*
 * CarryMyChat — "Add the AI's reply" and its analysis results.
 *
 * This is the optional second half of "Test this handoff": the user pastes a
 * reply or drops screenshots, the screenshots are read locally, and the text is
 * compared with the same context model that built the handoff.
 *
 * Everything shown here is deterministic and local unless the user turned on
 * advanced analysis in Settings AND ticks the box for this reply. No upload
 * happens on its own.
 *
 * Built for the panel: the panel supplies the questions, the copy action and
 * the current redaction setting; this module owns the images, the OCR status,
 * the comparison and the correction.
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});
  const IMAGE_TYPES = /^image\/(png|jpe?g|webp)$/i;

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = text;
    return element;
  }

  function button(text, className) {
    const element = node('button', className, text);
    element.type = 'button';
    return element;
  }

  function icon(name) {
    const span = node('span', 'ch-reply-icon');
    span.setAttribute('aria-hidden', 'true');
    span.textContent = name;
    return span;
  }

  function clean(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function clip(value, limit) {
    const body = clean(value);
    return body.length > limit ? `${body.slice(0, limit - 1)}…` : body;
  }

  function plural(count, one, many) {
    return `${count} ${count === 1 ? one : many || `${one}s`}`;
  }

  /**
   * @param {object} options
   * @param {() => object[]} options.getItems        questions from the panel
   * @param {() => object} options.getModel          the current context model
   * @param {() => string} options.getCaptureId      active capture id
   * @param {() => boolean} options.getRedact
   * @param {(text: string, done: string) => Promise<any>} options.copy
   * @param {(text: string, kind: string) => void} [options.onStatus]
   */
  function create(options = {}) {
    const state = {
      images: [], // {id, name, file, url, crop, width, height}
      prepared: new Map(),
      replyText: '',
      extracted: '',
      uncertain: [],
      overlaps: [],
      reading: false,
      readToken: '',
      results: null,
      correction: '',
      picked: new Set(),
      advanced: null,
      advancedNote: '',
      settings: null,
      captureId: '',
      analysing: false,
    };
    let nextImage = 0;

    const root = node('div', 'ch-reply');
    const title = node('div', 'ch-test-title', "Add the AI's reply");
    const sub = node(
      'div',
      'ch-test-sub',
      'Paste the response, drop screenshots, or both. Screenshots are read on this device; nothing is uploaded.',
    );

    /* ------------------------------ Input card ------------------------------ */

    const drop = node('div', 'ch-reply-drop');
    const input = node('textarea', 'ch-test-reply ch-reply-input');
    input.rows = 5;
    input.placeholder = "Paste the AI's response or drop a screenshot here.";
    input.setAttribute('aria-label', "Add the AI's reply");
    const dropHint = node('div', 'ch-reply-drophint', 'Drop PNG, JPG or WEBP screenshots here');
    drop.append(input, dropHint);

    const fileInput = node('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/png,image/jpeg,image/webp';
    fileInput.multiple = true;
    fileInput.hidden = true;

    const uploadButton = button('Upload image', 'ch-panel-secondary-btn');
    uploadButton.title = 'Choose one or more PNG, JPG or WEBP screenshots';
    const pasteButton = button('Paste screenshot', 'ch-panel-secondary-btn');
    pasteButton.title = 'Read an image from the clipboard, or press Ctrl+V (Cmd+V on Mac)';
    const inputActions = node('div', 'ch-panel-actions ch-panel-actions-tight');
    inputActions.append(uploadButton, pasteButton, fileInput);

    const thumbs = node('div', 'ch-reply-thumbs');

    const progressBox = node('div', 'ch-reply-progress');
    progressBox.hidden = true;
    const progressLabel = node('div', 'ch-reply-progress-label');
    progressLabel.setAttribute('aria-live', 'polite');
    const progressBar = node('div', 'ch-panel-bar');
    const progressFill = node('div', 'ch-panel-bar-fill');
    progressBar.append(progressFill);
    const cancelRead = button('Cancel', 'ch-panel-link');
    progressBox.append(progressLabel, progressBar, cancelRead);

    const extractBox = node('div', 'ch-reply-extract');
    extractBox.hidden = true;
    const extractLabel = node('label', 'ch-panel-format-label', 'Text from your screenshots (editable)');
    const extractId = `ch-reply-extract-${Math.random().toString(36).slice(2, 8)}`;
    extractLabel.htmlFor = extractId;
    const extract = node('textarea', 'ch-panel-input ch-reply-extract-text');
    extract.id = extractId;
    extract.rows = 6;
    extract.setAttribute('aria-label', 'Text read from the screenshots, editable');
    const uncertainBox = node('div', 'ch-reply-uncertain');
    const overlapBox = node('div', 'ch-reply-overlap');
    extractBox.append(extractLabel, extract, uncertainBox, overlapBox);

    const analyzeButton = button('Analyze reply', 'ch-panel-copy ch-copy-main ch-reply-analyze');

    const advancedRow = node('label', 'ch-panel-check-line ch-reply-advanced');
    advancedRow.hidden = true;
    const advancedCheck = node('input');
    advancedCheck.type = 'checkbox';
    const advancedText = node('span');
    advancedRow.append(advancedCheck, advancedText);
    const advancedNote = node('div', 'ch-panel-more-sub ch-reply-privacy');
    advancedNote.hidden = true;

    const statusLine = node('div', 'ch-panel-status ch-reply-status');
    statusLine.setAttribute('role', 'status');
    statusLine.setAttribute('aria-live', 'polite');

    /* ------------------------------ Results ------------------------------ */

    const resultsBox = node('div', 'ch-reply-results');
    const groupBoxes = {
      ok: node('div', 'ch-reply-group'),
      warn: node('div', 'ch-reply-group'),
      bad: node('div', 'ch-reply-group'),
    };
    const summaryLine = node('div', 'ch-reply-summary');
    summaryLine.setAttribute('aria-live', 'polite');
    const advancedResult = node('div', 'ch-reply-advanced-result');
    advancedResult.hidden = true;
    const correctionBox = node('div', 'ch-reply-correction');
    correctionBox.hidden = true;
    const correctionLabel = node('label', 'ch-panel-format-label', 'Correction message (editable)');
    const correctionId = `ch-reply-correction-${Math.random().toString(36).slice(2, 8)}`;
    correctionLabel.htmlFor = correctionId;
    const correctionText = node('textarea', 'ch-panel-input ch-reply-correction-text');
    correctionText.id = correctionId;
    correctionText.rows = 6;
    correctionText.setAttribute('aria-label', 'Correction message, editable');
    const correctionHint = node(
      'div',
      'ch-panel-more-sub',
      'Only the details you ticked are included. Copying uses your secret-redaction setting.',
    );
    correctionBox.append(correctionLabel, correctionText, correctionHint);

    const resultActions = node('div', 'ch-panel-actions ch-panel-actions-tight');
    const copyCorrection = button('Copy correction', 'ch-panel-secondary-btn');
    copyCorrection.disabled = true;
    const analyzeAnother = button('Analyze another reply', 'ch-panel-secondary-btn');
    resultActions.append(copyCorrection, analyzeAnother);

    resultsBox.append(summaryLine, groupBoxes.ok, groupBoxes.warn, groupBoxes.bad, advancedResult, correctionBox, resultActions);
    resultsBox.hidden = true;

    root.append(
      title,
      sub,
      drop,
      inputActions,
      thumbs,
      progressBox,
      extractBox,
      analyzeButton,
      advancedRow,
      advancedNote,
      statusLine,
      resultsBox,
    );

    /* ------------------------------ Helpers ------------------------------ */

    function setStatus(text, kind) {
      statusLine.textContent = text || '';
      statusLine.dataset.state = kind || '';
      if (typeof options.onStatus === 'function') options.onStatus(text || '', kind || '');
    }

    function reportCopy(text, done) {
      if (typeof options.copy === 'function') {
        Promise.resolve(options.copy(text, done)).then((result) => {
          if (result && result.ok === false) setStatus(result.error || 'Could not copy.', 'error');
        });
      }
    }

    function captureId() {
      try {
        return typeof options.getCaptureId === 'function' ? String(options.getCaptureId() || '') : '';
      } catch {
        return '';
      }
    }

    function model() {
      try {
        return typeof options.getModel === 'function' ? options.getModel() : null;
      } catch {
        return null;
      }
    }

    function questions() {
      try {
        return typeof options.getItems === 'function' ? options.getItems() || [] : [];
      } catch {
        return [];
      }
    }

    /* ------------------------------ Images ------------------------------ */

    function addFiles(files) {
      const list = [...(files || [])].filter((file) => file && IMAGE_TYPES.test(file.type || ''));
      const rejected = [...(files || [])].length - list.length;
      for (const file of list) {
        state.images.push({
          id: `img-${++nextImage}`,
          name: file.name || `screenshot-${nextImage}.png`,
          file,
          url: URL.createObjectURL(file),
          crop: { x: 0, y: 0, w: 1, h: 1 },
          width: 0,
          height: 0,
        });
      }
      renderThumbs();
      if (rejected) setStatus('Only PNG, JPG, JPEG and WEBP images can be added.', 'error');
      if (list.length) {
        input.placeholder = "Add more, or type the reply here…";
        startRead();
      }
    }

    function removeImage(id) {
      const image = state.images.find((item) => item.id === id);
      if (image && image.url) URL.revokeObjectURL(image.url);
      state.images = state.images.filter((item) => item.id !== id);
      state.prepared.delete(id);
      renderThumbs();
      if (!state.images.length) {
        state.extracted = '';
        extract.value = '';
        state.uncertain = [];
        state.overlaps = [];
        extractBox.hidden = true;
      } else {
        startRead();
      }
    }

    function moveImage(id, direction) {
      const index = state.images.findIndex((item) => item.id === id);
      const next = index + direction;
      if (index < 0 || next < 0 || next >= state.images.length) return;
      const [image] = state.images.splice(index, 1);
      state.images.splice(next, 0, image);
      renderThumbs();
      startRead();
    }

    function renderThumbs() {
      thumbs.replaceChildren();
      thumbs.hidden = state.images.length === 0;
      state.images.forEach((image, index) => {
        const card = node('div', 'ch-reply-thumb');
        const view = node('div', 'ch-reply-thumb-view');
        const picture = node('img');
        picture.src = image.url;
        picture.alt = `Screenshot ${index + 1}`;
        picture.loading = 'lazy';
        view.append(picture, node('span', 'ch-reply-thumb-num', String(index + 1)));
        if (image.crop.w < 0.999 || image.crop.h < 0.999 || image.crop.x > 0 || image.crop.y > 0) {
          view.append(node('span', 'ch-reply-thumb-badge', 'cropped'));
        }

        const tools = node('div', 'ch-reply-thumb-tools');
        const up = button('←', 'ch-panel-link');
        up.setAttribute('aria-label', `Move screenshot ${index + 1} left`);
        up.disabled = index === 0;
        up.addEventListener('click', () => moveImage(image.id, -1));
        const down = button('→', 'ch-panel-link');
        down.setAttribute('aria-label', `Move screenshot ${index + 1} right`);
        down.disabled = index === state.images.length - 1;
        down.addEventListener('click', () => moveImage(image.id, 1));
        const crop = button('Crop', 'ch-panel-link');
        crop.addEventListener('click', () => toggleCrop(card, image));
        const remove = button('Remove', 'ch-panel-link');
        remove.addEventListener('click', () => removeImage(image.id));
        tools.append(up, down, crop, remove);
        card.append(view, tools);
        thumbs.append(card);
      });
    }

    function toggleCrop(card, image) {
      const existing = card.querySelector('.ch-reply-crop');
      if (existing) {
        existing.remove();
        return;
      }
      const panel = node('div', 'ch-reply-crop');
      const fields = [
        ['x', 'Left'],
        ['y', 'Top'],
        ['w', 'Width'],
        ['h', 'Height'],
      ];
      const inputs = {};
      for (const [key, label] of fields) {
        const row = node('label', 'ch-reply-crop-row');
        row.append(node('span', null, label));
        const range = node('input');
        range.type = 'range';
        range.min = '0';
        range.max = '100';
        range.step = '1';
        range.value = String(Math.round((image.crop[key] || 0) * 100));
        const value = node('span', 'ch-reply-crop-value', `${range.value}%`);
        range.addEventListener('input', () => {
          value.textContent = `${range.value}%`;
        });
        inputs[key] = range;
        row.append(range, value);
        panel.append(row);
      }
      const apply = button('Apply crop', 'ch-panel-secondary-btn');
      apply.addEventListener('click', () => {
        const x = Number(inputs.x.value) / 100;
        const y = Number(inputs.y.value) / 100;
        const w = Math.max(0.1, Number(inputs.w.value) / 100);
        const h = Math.max(0.1, Number(inputs.h.value) / 100);
        image.crop = {
          x: Math.min(x, 0.98),
          y: Math.min(y, 0.98),
          w: Math.min(w, 1 - x),
          h: Math.min(h, 1 - y),
        };
        panel.remove();
        renderThumbs();
        startRead();
      });
      const reset = button('Full image', 'ch-panel-link');
      reset.addEventListener('click', () => {
        image.crop = { x: 0, y: 0, w: 1, h: 1 };
        panel.remove();
        renderThumbs();
        startRead();
      });
      const note = node(
        'div',
        'ch-panel-more-sub',
        'Crop away the sidebar, tabs and navigation, so only the AI response is read.',
      );
      const actions = node('div', 'ch-panel-actions ch-panel-actions-tight');
      actions.append(apply, reset);
      panel.append(note, actions);
      card.append(panel);
    }

    /* ------------------------------ OCR ------------------------------ */

    async function startRead() {
      if (state.reading) {
        // A crop, a reorder or a new image arrived while the last read ran.
        state.readToken = 'stale';
        return;
      }
      if (!state.images.length) return;
      if (!CH.ocr) {
        setStatus('The OCR module did not load. Reload the extension.', 'error');
        return;
      }
      state.reading = true;
      state.readToken = `read-${Date.now()}`;
      const token = state.readToken;
      progressBox.hidden = false;
      progressLabel.textContent = 'Preparing the screenshots…';
      progressFill.style.width = '6%';
      try {
        const prepared = [];
        for (const image of state.images) {
          if (state.readToken !== token) return;
          let item = state.prepared.get(image.id);
          const cropKey = `${image.crop.x},${image.crop.y},${image.crop.w},${image.crop.h}`;
          if (!item || item.cropKey !== cropKey) {
            item = await CH.ocr.prepareImage(image.file, { crop: image.crop });
            item.cropKey = cropKey;
            state.prepared.set(image.id, item);
          }
          prepared.push(item.dataUrl);
        }
        if (state.readToken !== token) return;
        const result = await CH.ocr.recognize(prepared, {
          onProgress: (update) => {
            if (state.readToken !== token) return;
            const page = update.total ? ` (${update.page || 0}/${update.total})` : '';
            progressLabel.textContent = `${update.label || 'Reading the screenshot…'}${page}`;
            const percent = update.progress ? Math.round(update.progress * 100) : 8;
            progressFill.style.width = `${Math.max(6, Math.min(98, percent))}%`;
          },
          cancelled: () => state.readToken !== token,
        });
        if (state.readToken !== token) return;
        const merged = CH.ocr.mergeTexts(result.pages || []);
        state.extracted = merged.text || result.text || '';
        state.uncertain = (result.pages || []).flatMap((page) =>
          (page.uncertain || []).map((word) => ({ ...word, page: (page.index || 0) + 1 })),
        );
        state.overlaps = (merged.overlaps || []).filter(
          (item) => item.lines > 0 || item.words > 0,
        );
        extract.value = state.extracted;
        extractBox.hidden = !state.extracted;
        renderUncertain();
        renderOverlap();
        progressFill.style.width = '100%';
        setStatus(
          state.extracted
            ? `Read ${plural(state.images.length, 'screenshot')}. Check the text before you analyze.`
            : 'No text was found. Crop the screenshot to the reply, or paste the text.',
          state.extracted ? 'ok' : 'error',
        );
      } catch (error) {
        if (!(error && error.cancelled)) {
          setStatus(error && error.message ? error.message : 'The screenshot could not be read.', 'error');
        }
      } finally {
        state.reading = false;
        progressBox.hidden = true;
        // Anything that changed during the read runs once more.
        if (state.readToken === 'stale') {
          state.readToken = '';
          startRead();
        }
      }
    }

    function renderUncertain() {
      uncertainBox.replaceChildren();
      if (!state.uncertain.length) return;
      uncertainBox.append(
        node(
          'div',
          'ch-reply-uncertain-title',
          `Check these ${plural(state.uncertain.length, 'word')} — the screenshot reader was not sure:`,
        ),
      );
      const row = node('div', 'ch-reply-chips');
      for (const word of state.uncertain.slice(0, 24)) {
        row.append(
          node(
            'span',
            'ch-reply-chip',
            `${word.word}${word.confidence ? ` · ${word.confidence}%` : ''}`,
          ),
        );
      }
      uncertainBox.append(row);
    }

    function renderOverlap() {
      overlapBox.replaceChildren();
      if (!state.overlaps.length) return;
      for (const item of state.overlaps) {
        overlapBox.append(
          node(
            'div',
            'ch-reply-overlap-line',
            `Page ${item.page + 1} repeated ${item.lines ? plural(item.lines, 'line') : plural(item.words, 'word')} from the page before. It is kept once.`,
          ),
        );
      }
    }

    cancelRead.addEventListener('click', () => {
      state.readToken = 'cancelled';
      state.reading = false;
      progressBox.hidden = true;
      setStatus('Screenshot reading stopped. The text you already have is kept.', '');
    });

    /* ------------------------------ Advanced ------------------------------ */

    function loadSettings() {
      if (!CH.settings || typeof CH.settings.load !== 'function') return;
      CH.settings.load().then((settings) => {
        state.settings = settings;
        const advanced = settings && settings.advanced;
        const usable = Boolean(advanced && advanced.enabled && advanced.consent && advanced.model);
        advancedRow.hidden = !usable;
        if (usable) {
          advancedText.textContent = `Use advanced analysis with ${advanced.model}`;
          advancedNote.hidden = false;
          advancedNote.textContent =
            `Advanced analysis sends the handoff facts, your reply text and (if enabled) the screenshots to ` +
            `${advanced.baseUrl}. It is off by default and only runs when this box is ticked. ` +
            'You can turn it off in Settings.';
        }
      });
    }

    async function runAdvanced(text, images) {
      if (!state.settings || !state.settings.advanced) return null;
      const advanced = { ...state.settings.advanced };
      if (!advanced.enabled || !advanced.consent || !advanced.model) return null;
      const payload = {
        handoff: (CH.context && model() ? CH.context.sectionsText(CH.context.sections(model())) : '') || '',
        reply: text,
        images: advanced.vision ? images : [],
      };
      setStatus('Advanced analysis is running…', '');
      try {
        const answer = await chrome.runtime.sendMessage({
          type: 'chat-handoff:analyze',
          settings: advanced,
          payload,
        });
        if (!answer || !answer.ok) throw new Error((answer && answer.error) || 'No answer.');
        return answer.text;
      } catch (error) {
        return { error: error && error.message ? error.message : String(error) };
      }
    }

    /* ------------------------------ Analyze ------------------------------ */

    function combinedReply() {
      return [state.replyText, extract.value].map((part) => part.trim()).filter(Boolean).join('\n\n');
    }

    function mapCheckResults(results) {
      return (results || []).map((result) => ({
        id: `q-${result.id}`,
        area: 'question',
        title: result.question || 'Test question',
        text: result.expected || '',
        status:
          result.status === 'match'
            ? 'correct'
            : result.status === 'contradicted'
              ? 'contradicted'
              : result.status === 'missing'
                ? 'missing'
                : 'review',
        label:
          result.status === 'match'
            ? 'Correct'
            : result.status === 'contradicted'
              ? 'Contradicted'
              : result.status === 'missing'
                ? 'Missing'
                : 'Needs review',
        reason: result.reason || '',
        excerpt: result.excerpt || '',
        turnId: result.turnId || '',
        question: true,
      }));
    }

    async function analyze() {
      if (state.analysing) return;
      const reply = combinedReply();
      if (!reply) {
        setStatus('Add the reply text or a screenshot first.', 'error');
        input.focus();
        return;
      }
      if (!CH.reply) {
        setStatus('The comparison module did not load. Reload the extension.', 'error');
        return;
      }
      state.analysing = true;
      state.captureId = captureId();
      const startedFor = state.captureId;
      analyzeButton.disabled = true;
      analyzeButton.textContent = 'Analyzing…';
      resultsBox.hidden = true;
      setStatus('', '');
      try {
        const contextModel = model();
        const comparison = CH.reply.compare({ model: contextModel, reply });
        let questionResults = [];
        if (CH.checkup && questions().length) {
          questionResults = mapCheckResults(CH.checkup.check(questions(), reply, {}));
        }
        const items = [...comparison.items, ...questionResults];

        let advanced = null;
        if (!advancedRow.hidden && advancedCheck.checked) {
          const images = [...state.prepared.values()].map((item) => item.dataUrl);
          advanced = await runAdvanced(reply, images);
        }
        // A reply from another conversation must not land in this one.
        if (startedFor && startedFor !== captureId()) {
          setStatus('The active conversation changed. Nothing was shown — analyze again.', 'error');
          renderResults(null);
          return;
        }
        const correct = items.filter((item) => item.status === 'correct').length;
        const summary =
          items.length === 0
            ? comparison.summary
            : correct === items.length
              ? 'Every checked detail is in the reply.'
              : `${correct} of ${items.length} checked details are clearly in the reply. ` +
                'Review the rest before you continue.';
        renderResults({ items, summary, advanced });
      } catch (error) {
        setStatus(error && error.message ? error.message : 'The reply could not be analyzed.', 'error');
      } finally {
        state.analysing = false;
        analyzeButton.disabled = false;
        analyzeButton.textContent = 'Analyze reply';
      }
    }

    function groupOf(item) {
      if (item.status === 'correct') return 'ok';
      if (item.status === 'missing') return 'bad';
      return 'warn';
    }

    function renderResults(result) {
      for (const box of Object.values(groupBoxes)) box.replaceChildren();
      summaryLine.replaceChildren();
      advancedResult.hidden = true;
      advancedResult.replaceChildren();
      correctionBox.hidden = true;
      state.results = result;
      state.picked.clear();
      copyCorrection.disabled = true;
      if (!result) {
        resultsBox.hidden = true;
        return;
      }
      resultsBox.hidden = false;
      summaryLine.textContent = result.summary || '';

      const groups = [
        ['ok', '✓', 'Correctly understood'],
        ['warn', '⚠', 'Needs clarification'],
        ['bad', '✕', 'Missing information'],
      ];
      for (const [key, mark, label] of groups) {
        const items = result.items.filter((item) => groupOf(item) === key);
        if (!items.length) continue;
        const head = node('div', 'ch-reply-group-head');
        head.append(
          node('span', `ch-reply-group-mark ch-reply-mark-${key}`, mark),
          node('span', null, `${label} (${items.length})`),
        );
        groupBoxes[key].append(head);
        for (const item of items) groupBoxes[key].append(renderItem(item));
      }

      if (result.advanced) {
        advancedResult.hidden = false;
        if (typeof result.advanced === 'string') {
          advancedResult.append(
            node('div', 'ch-reply-group-head', 'Advanced analysis (from your own model — check it)'),
            node('div', 'ch-reply-advanced-text', result.advanced),
          );
        } else {
          advancedResult.append(
            node('div', 'ch-reply-group-head', 'Advanced analysis'),
            node('div', 'ch-reply-advanced-text', `Not used: ${result.advanced.error || 'no answer'}`),
          );
        }
      }

      updateCorrection();
    }

    function renderItem(item) {
      const details = node('details', 'ch-reply-item');
      details.dataset.status = item.status;
      const summary = node('summary', 'ch-reply-item-head');
      summary.append(
        node('span', 'ch-reply-dot'),
        node('span', 'ch-reply-item-title', item.title),
        node('span', 'ch-reply-item-status', item.label || ''),
      );
      details.append(summary);

      const body = node('div', 'ch-reply-item-body');
      if (item.text) {
        body.append(
          node('div', 'ch-reply-item-label', item.question ? 'Expected answer' : 'Handoff says'),
          node('div', 'ch-reply-item-text', item.text),
        );
      }
      if (item.excerpt) {
        body.append(
          node('div', 'ch-reply-item-label', 'Their reply'),
          node('div', 'ch-reply-item-text ch-reply-item-reply', `“${item.excerpt}”`),
        );
      } else if (item.status === 'missing') {
        body.append(node('div', 'ch-reply-item-text ch-reply-item-reply', 'No matching text in the reply.'));
      }
      if (item.reason) body.append(node('div', 'ch-reply-item-reason', item.reason));
      if (item.turnId) body.append(node('div', 'ch-reply-item-meta', `Original turn ${item.turnId}`));
      if (item.status !== 'correct') {
        const label = node('label', 'ch-panel-check-line');
        const check = node('input');
        check.type = 'checkbox';
        check.checked = true;
        state.picked.add(item.id);
        check.addEventListener('change', () => {
          if (check.checked) state.picked.add(item.id);
          else state.picked.delete(item.id);
          updateCorrection();
        });
        label.append(check, node('span', null, 'Include in correction'));
        body.append(label);
      }
      details.append(body);
      return details;
    }

    function updateCorrection() {
      if (!state.results) {
        correctionBox.hidden = true;
        copyCorrection.disabled = true;
        return;
      }
      const redact = typeof options.getRedact === 'function' ? options.getRedact() : true;
      const text = CH.reply.correctionText(state.results.items, [...state.picked], { redact });
      state.correction = text;
      correctionText.value = text;
      correctionBox.hidden = !text;
      copyCorrection.disabled = !text.trim();
      correctionText.oninput = () => {
        state.correction = correctionText.value;
        copyCorrection.disabled = !state.correction.trim();
      };
    }

    /* ------------------------------ Events ------------------------------ */

    input.addEventListener('input', () => {
      state.replyText = input.value;
      if (state.results) {
        resultsBox.hidden = true;
        state.results = null;
      }
    });
    input.addEventListener('paste', (event) => {
      const files = [...((event.clipboardData && event.clipboardData.files) || [])];
      if (files.length) {
        event.preventDefault();
        addFiles(files);
      }
    });
    extract.addEventListener('paste', (event) => {
      const files = [...((event.clipboardData && event.clipboardData.files) || [])];
      if (files.length) {
        event.preventDefault();
        addFiles(files);
      }
    });
    extract.addEventListener('input', () => {
      state.extracted = extract.value;
    });

    drop.addEventListener('dragover', (event) => {
      event.preventDefault();
      drop.classList.add('is-dragover');
    });
    drop.addEventListener('dragleave', () => drop.classList.remove('is-dragover'));
    drop.addEventListener('drop', (event) => {
      event.preventDefault();
      drop.classList.remove('is-dragover');
      const files = [...((event.dataTransfer && event.dataTransfer.files) || [])];
      if (files.length) addFiles(files);
    });

    uploadButton.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      addFiles(fileInput.files);
      fileInput.value = '';
    });

    pasteButton.addEventListener('click', async () => {
      try {
        if (!navigator.clipboard || !navigator.clipboard.read) throw new Error('no clipboard read');
        const items = await navigator.clipboard.read();
        const files = [];
        for (const item of items) {
          for (const type of item.types) {
            if (IMAGE_TYPES.test(type)) {
              const blob = await item.getType(type);
              files.push(new File([blob], `clipboard-${Date.now()}.png`, { type }));
            }
          }
        }
        if (!files.length) throw new Error('no image on the clipboard');
        addFiles(files);
      } catch {
        setStatus('Press Ctrl+V (Cmd+V on Mac) in the box above to paste a screenshot.', '');
        input.focus();
      }
    });

    analyzeButton.addEventListener('click', analyze);

    copyCorrection.addEventListener('click', () => {
      const value = state.correction.trim();
      if (!value) return;
      reportCopy(value, 'Correction copied. Paste it into the AI chat.');
    });

    analyzeAnother.addEventListener('click', () => {
      state.results = null;
      state.picked.clear();
      state.replyText = '';
      input.value = '';
      extract.value = '';
      state.extracted = '';
      extractBox.hidden = true;
      state.uncertain = [];
      state.overlaps = [];
      uncertainBox.replaceChildren();
      overlapBox.replaceChildren();
      for (const image of state.images) {
        if (image.url) URL.revokeObjectURL(image.url);
      }
      state.images = [];
      state.prepared.clear();
      renderThumbs();
      resultsBox.hidden = true;
      setStatus('', '');
      input.focus();
    });

    function reset() {
      analyzeAnother.click();
    }

    /** Hide a result that belongs to an older reply, but keep the reply text. */
    function clearResults() {
      state.results = null;
      state.picked.clear();
      for (const box of Object.values(groupBoxes)) box.replaceChildren();
      summaryLine.replaceChildren();
      advancedResult.hidden = true;
      correctionBox.hidden = true;
      resultsBox.hidden = true;
      copyCorrection.disabled = true;
    }

    loadSettings();
    return {
      element: root,
      reset,
      clearResults,
      focus: () => input.focus(),
      /** Re-read settings if the user changed them in another tab. */
      reloadSettings: loadSettings,
      getReply: combinedReply,
    };
  }

  CH.replyUI = { create };
})();
