/*
 * CarryMyChat — the handoff panel.
 *
 * One job on the first screen: copy a handoff. The source chat, a compact
 * capture status and a single primary button are visible without scrolling;
 * everything else (ZIP, transcripts, formats, message review, diagnostics) sits
 * one level down, where it is needed rather than in the way.
 *
 * Views
 *   handoff  the default screen: chat title, capture status, Copy handoff,
 *            Save to project, and the two collapsible sections
 *   project  the saved chats of a local project, its pinned task, the files
 *            that matter, and the project / what-changed handoffs
 *
 * The panel owns selection, the project model and its text. Copying, downloads,
 * artifact fetching and folder reading stay in content.js and are reached
 * through callbacks.
 *
 * Load order: shared.js, handoff.js, bundle.js, projects.js, … content.js.
 */
(() => {
  'use strict';

  const CH = globalThis.CH;
  if (!CH) return;

  const SNIPPET = 140;

  const FORMATS = {
    md: { label: 'Markdown', ext: 'md' },
    json: { label: 'JSON', ext: 'json' },
    txt: { label: 'Plain text', ext: 'txt' },
  };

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

  function snippetOf(message) {
    const text = String(message.text || '').replace(/\s+/g, ' ').trim();
    if (!text) {
      const files = message.files || [];
      if (files.length) return `(attachment only: ${files.map((file) => file.name).join(', ')})`;
      return message.role === 'user' ? '(empty message)' : '(empty reply)';
    }
    return text.length > SNIPPET ? `${text.slice(0, SNIPPET)}…` : text;
  }

  function plural(count, one, many) {
    return `${count} ${count === 1 ? one : many || `${one}s`}`;
  }

  function firstWords(text, limit = 70) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
  }

  /**
   * @param {object} options
   * @param {Element} options.mount
   * @param {Element} [options.before]
   * @param {string} options.title   source chat title
   * @param {string} options.label   source site, e.g. "ChatGPT"
   * @param {{role: string, text: string}[]} options.messages
   * @param {object} [options.capture] last capture info (warnings, roles, stopReason)
   * @param {number} options.limit token limit for the paste warning
   * @param {(messages: object[]) => number} options.estimate
   * @param {(selected: object[], opts: object) => any} options.onCopy
   * @param {(selected: object[], opts: object) => any} options.onExport
   * @param {(selected: object[], opts: object, ui: object) => any} options.onBundle
   * @param {(text: string, meta: object) => Promise<{ok: boolean, error?: string}>} options.onCopyText
   * @param {(name: string, text: string, mime: string) => void} options.onDownloadText
   * @param {(entries: object[], paths: string[], name: string) => Promise<any>} options.onFilesZip
   * @param {(entries: object[], path: string) => Promise<any>} options.onFileDownload
   * @param {() => Promise<any>} options.onPickWorkspace
   * @param {() => void} [options.onRetry]
   * @param {() => void} [options.onDiagnostics]
   * @param {() => void} [options.onClose]
   */
  function open(options) {
    const messages = options.messages || [];
    const selected = messages.map(() => true);
    const state = { format: 'md', includeHeader: true, number: true };
    const bundleState = {
      includeAttachments: true,
      redact: true,
      workspace: null,
      workspaceLabel: '',
      project: { path: '', url: '', start: '', test: '', error: '' },
      // Characters per copied message; 0 keeps one message.
      messageLimit: CH.universal ? CH.universal.LIMITS.limit : 12000,
      // Paths whose text the user chose to embed.
      embedPaths: [],
      // The whole captured chat, so the task does not depend on the filter.
      history: options.history || messages,
    };
    // Checked rows only narrow the handoff when that is chosen on purpose.
    const scopeState = { mode: 'all' };
    const projectState = {
      db: CH.projects ? CH.projects.emptyDb() : { version: 1, projects: [] },
      project: null,
      folder: null, // { entries, label }
      plan: null,
      view: 'handoff',
      confirmDelete: false,
    };
    // Resume project preview: built from the saved chats, never from the page.
    const resumeState = {
      open: false,
      preparing: false,
      projectId: '',
      model: null,
      chunks: [],
      checkpoint: '',
      manifest: null,
      agent: '',
      taskOverride: '',
      note: '',
      embedPaths: [],
      destination: 'chat',
      fullSnapshot: false,
      copied: 0,
      error: '',
      // Files the user supplied for attachments the old chat would not give up.
      replacements: new Map(),
    };

    let busy = false;
    let lastTransfer = '';
    let lastError = '';
    // Built from one capture and reused by the parts list and preset previews.
    let lastPrepared = null;
    let presets = [];
    let editingPreset = null;

    const root = node('section', 'ch-panel');
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'CarryMyChat');
    root.tabIndex = -1;

    /* ================================================================ *\
     * Header
     * ================================================================ */

    function buildHead() {
      const head = node('div', 'ch-panel-head');
      const logo = node('div', 'ch-panel-logo');
      logo.innerHTML = CH.LOGO_SVG;
      logo.setAttribute('aria-hidden', 'true');

      const titles = node('div', 'ch-panel-titles');
      titles.append(
        node('div', 'ch-panel-title', 'CarryMyChat'),
        node('div', 'ch-panel-sub', 'Move this chat to another AI'),
      );
      const badge = node('span', 'ch-panel-badge', options.label || 'Chat');
      const closeButton = button('×', 'ch-panel-close');
      closeButton.setAttribute('aria-label', 'Close');
      closeButton.addEventListener('click', close);
      head.append(logo, titles, badge, closeButton);
      return head;
    }

    /* ================================================================ *\
     * Handoff view
     * ================================================================ */

    const handoffView = node('div', 'ch-view');

    // Source card: which conversation is being exported, and how well it read.
    const source = node('div', 'ch-panel-convo');
    const sourceTitle = node('div', 'ch-panel-convo-title', options.title || 'Conversation');
    sourceTitle.title = options.title || 'Conversation';
    const sourceMeta = node('div', 'ch-panel-convo-meta');
    // A saved project the user picked on purpose stays visible, so a project
    // brief can never look like a handoff of the chat on screen.
    const contextLabel = node('div', 'ch-panel-context-label');
    contextLabel.hidden = true;
    source.append(sourceTitle, sourceMeta, contextLabel);

    const alertBox = node('div', 'ch-panel-warn');
    alertBox.hidden = true;

    const copyButton = button('Copy handoff', 'ch-panel-copy ch-copy-main');
    const copyHint = node('div', 'ch-panel-hintline', 'Paste into a new AI chat to continue.');

    /* -------------------------- Readiness -------------------------- */

    // Six checks from the capture itself. Green / yellow / red, never a made-up
    // percentage: each row says what was found and what is missing.
    const readinessBox = node('div', 'ch-readiness');
    readinessBox.hidden = true;
    const readinessHead = node('div', 'ch-readiness-head');
    const readinessDot = node('span', 'ch-readiness-dot');
    const readinessLabel = node('span', 'ch-readiness-label', '');
    readinessHead.append(readinessDot, readinessLabel);
    const readinessList = node('div', 'ch-readiness-list');
    const readinessToggle = button('Show checks', 'ch-panel-link ch-readiness-toggle');
    readinessToggle.setAttribute('aria-expanded', 'false');
    readinessList.hidden = true;
    readinessToggle.addEventListener('click', () => {
      const opening = readinessList.hidden;
      readinessList.hidden = !opening;
      readinessToggle.setAttribute('aria-expanded', String(opening));
      readinessToggle.textContent = opening ? 'Hide checks' : 'Show checks';
    });
    readinessBox.append(readinessHead, readinessToggle, readinessList);

    const transferState = { mode: 'smart' };
    const modeRow = node('div', 'ch-modes');
    modeRow.setAttribute('role', 'radiogroup');
    modeRow.setAttribute('aria-label', 'Transfer mode');
    const modeButtons = {};
    for (const [key, label, hint] of [
      ['quick', 'Quick', 'task and essentials'],
      ['smart', 'Smart', 'history and decisions'],
      ['full', 'Full', 'whole conversation'],
    ]) {
      const modeButton = button('', 'ch-mode');
      modeButton.type = 'button';
      modeButton.setAttribute('role', 'radio');
      modeButton.setAttribute('aria-checked', String(key === transferState.mode));
      modeButton.classList.toggle('is-active', key === transferState.mode);
      modeButton.append(
        node('span', 'ch-mode-label', label),
        node('span', 'ch-mode-hint', hint),
      );
      modeButton.addEventListener('click', () => {
        transferState.mode = key;
        for (const [name, item] of Object.entries(modeButtons)) {
          item.classList.toggle('is-active', name === key);
          item.setAttribute('aria-checked', String(name === key));
        }
        previewState.built = false;
        invalidatePrepared();
      });
      modeButtons[key] = modeButton;
      modeRow.append(modeButton);
    }

    /* -------------------------- Preview -------------------------- */

    const previewButton = button('Preview handoff', 'ch-panel-secondary-btn ch-preview-open');
    const previewState = { built: false, edited: false, result: null, loading: false };
    const previewCard = node('div', 'ch-preview');
    previewCard.hidden = true;
    const previewHint = node(
      'div',
      'ch-panel-more-sub',
      'This is exactly what Copy handoff puts on the clipboard. Edit it if something is wrong.',
    );
    const previewSections = node('div', 'ch-preview-sections');
    const previewLabel = node('label', 'ch-panel-format-label', 'Handoff text (editable)');
    previewLabel.htmlFor = 'ch-preview-text';
    const previewText = node('textarea', 'ch-panel-input ch-preview-text');
    previewText.id = 'ch-preview-text';
    previewText.rows = 12;
    previewText.setAttribute('aria-label', 'Handoff text, editable');
    const previewMeta = node('div', 'ch-panel-more-sub');
    previewMeta.setAttribute('aria-live', 'polite');
    const previewActions = node('div', 'ch-panel-actions ch-panel-actions-tight');
    const previewCopyButton = button('Copy this text', 'ch-panel-secondary-btn ch-panel-primary-small');
    const previewResetButton = button('Reset to generated', 'ch-panel-link');
    previewActions.append(previewCopyButton, previewResetButton);
    previewCard.append(previewHint, previewSections, previewLabel, previewText, previewMeta, previewActions);

    function describeSize(text) {
      const chars = String(text || '').length;
      const tokens = (CH.estimateTokens || ((value) => Math.ceil(value.length / 4)))(text || '');
      return `${chars.toLocaleString()} characters · about ${Number(tokens).toLocaleString()} tokens (estimate)`;
    }

    function renderPreview(result) {
      const sections = (result && result.preview && result.preview.sections) || [];
      previewSections.replaceChildren();
      for (const section of sections) {
        const block = node('div', 'ch-preview-section');
        block.append(
          node('div', 'ch-preview-section-title', section.title),
          node('div', 'ch-preview-section-body', section.body),
        );
        previewSections.append(block);
      }
      const generated = (result && result.preview && result.preview.text) || '';
      previewText.value = generated;
      previewState.edited = false;
      previewState.built = true;
      previewState.result = result || null;
      previewMeta.textContent = generated ? describeSize(generated) : '';
    }

    async function openPreview() {
      if (previewState.loading) return;
      const opening = previewCard.hidden;
      previewCard.hidden = !opening;
      previewButton.setAttribute('aria-expanded', String(opening));
      if (!opening) return;
      if (previewState.built) return;
      if (busy || typeof options.onBundle !== 'function') return;
      const chosen = handoffMessages();
      if (!chosen.length) {
        setStatus('Select at least one message under Review messages, or choose Whole chat.', 'error');
        return;
      }
      previewState.loading = true;
      previewSections.replaceChildren(node('div', 'ch-panel-more-sub', 'Building the preview…'));
      try {
        const result = await options.onBundle(chosen, bundleSettings('preview'), ui);
        if (options.activeToken && CH.active && !CH.active.isCurrent(options.activeToken)) {
          previewSections.replaceChildren(
            node(
              'div',
              'ch-panel-more-sub',
              'The active conversation changed while the preview was built. Close the panel and export again.',
            ),
          );
          return;
        }
        if (!result || !result.ok) {
          previewSections.replaceChildren(
            node('div', 'ch-panel-more-sub', (result && result.error) || 'The preview could not be built.'),
          );
          return;
        }
        renderPreview(result);
        if (result.readiness) renderReadinessChecks(result.readiness);
      } catch (error) {
        previewSections.replaceChildren(
          node(
            'div',
            'ch-panel-more-sub',
            `The preview could not be built: ${error && error.message ? error.message : error}`,
          ),
        );
      } finally {
        previewState.loading = false;
        progress.hidden = true;
      }
    }

    previewButton.addEventListener('click', openPreview);
    previewText.addEventListener('input', () => {
      previewState.edited = true;
      previewMeta.textContent = describeSize(previewText.value);
    });
    previewResetButton.addEventListener('click', () => {
      if (!previewState.result) return;
      renderPreview(previewState.result);
      setStatus('Preview reset to the generated handoff.', 'ok');
    });
    previewCopyButton.addEventListener('click', async () => {
      const value = previewText.value.trim();
      if (!value) {
        setStatus('The preview is empty.', 'error');
        return;
      }
      if (typeof options.onCopyText !== 'function') return;
      const result = await options.onCopyText(value, { quiet: true });
      setStatus(
        result && result.ok
          ? 'Copied the preview text. Paste it into the other chat.'
          : (result && result.error) || 'Copy failed.',
        result && result.ok ? 'ok' : 'error',
      );
    });

    /* -------------------------- Test this handoff -------------------------- */

    // Optional, and below Copy handoff: the copy-and-paste flow never waits for
    // it. The questions come from the capture already in memory, so opening
    // this never reads the page again.
    const testToggle = button('Test this handoff', 'ch-panel-link ch-panel-test-open');
    testToggle.setAttribute('aria-expanded', 'false');

    const testState = {
      built: false,
      items: [],
      results: [],
      picked: new Set(),
    };

    const testCard = node('div', 'ch-panel-test');
    testCard.hidden = true;
    const testTitle = node('div', 'ch-test-title', 'Test this handoff');
    const testSub = node(
      'div',
      'ch-test-sub',
      'Check that the receiving AI understood the project before it starts work. Nothing leaves this browser.',
    );
    const testList = node('div', 'ch-test-list');
    const testRow = node('div', 'ch-panel-actions ch-panel-actions-tight');
    const copyQuestionsButton = button('Copy questions', 'ch-panel-secondary-btn');
    copyQuestionsButton.title = 'Questions only — the expected answers stay in the extension';
    testRow.append(copyQuestionsButton);

    // Screenshots, local OCR, the ten-area comparison and the correction live
    // in replyui.js; the panel gives it the questions and the copy action.
    const replyCard = CH.replyUI
      ? CH.replyUI.create({
          getItems: () => testState.items,
          getModel: () =>
            CH.context
              ? CH.context.analyze(messages, { title: options.title || '' })
              : null,
          getCaptureId: () =>
            (options.capture && options.capture.captureId) ||
            (CH.active ? CH.active.captureId() : ''),
          getRedact: () => bundleState.redact,
          copy: (text, done) => testCopy(text, done),
        })
      : null;
    const replyFallback = node(
      'div',
      'ch-panel-empty',
      'The reply module did not load. Reload the extension.',
    );

    const testStatus = node('div', 'ch-panel-status');
    testStatus.setAttribute('role', 'status');
    testStatus.setAttribute('aria-live', 'polite');

    testCard.append(testTitle, testSub, testList, testRow, testStatus);
    testCard.append(replyCard ? replyCard.element : replyFallback);

    const status = node('div', 'ch-panel-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');

    const selectArea = node('div', 'ch-panel-selectarea');
    selectArea.hidden = true;
    const selectText = node('textarea', 'ch-panel-selecttext');
    selectText.readOnly = true;
    selectText.setAttribute('aria-label', 'Generated handoff text');
    selectText.rows = 4;
    selectArea.append(selectText);

    const secondary = node('div', 'ch-panel-secondary');
    const addFilesButton = button('Add files', 'ch-panel-secondary-btn ch-panel-addfiles');
    addFilesButton.title = 'Pick a project folder, so paths are checked and text files can be embedded';
    const saveButton = button('Save to project', 'ch-panel-secondary-btn ch-panel-save');
    const reviewButton = button('Review messages', 'ch-panel-secondary-btn ch-panel-review');
    reviewButton.setAttribute('aria-expanded', 'false');
    secondary.append(addFilesButton, saveButton, reviewButton);

    // Save-to-project card, revealed by the secondary button.
    const saveCard = node('div', 'ch-panel-savecard');
    saveCard.hidden = true;
    const saveList = node('div', 'ch-project-picker');
    const newRow = node('div', 'ch-row ch-row-tight');
    const newName = node('input', 'ch-panel-input');
    newName.type = 'text';
    newName.placeholder = 'New project name';
    newName.setAttribute('aria-label', 'New project name');
    newName.value = options.title || '';
    const createButton = button('Create & save', 'ch-panel-secondary-btn');
    newRow.append(newName, createButton);
    const saveStatus = node('div', 'ch-save-status');
    saveStatus.setAttribute('aria-live', 'polite');
    const saveCancel = button('Cancel', 'ch-panel-link');
    saveCard.append(
      node('div', 'ch-label', 'Save this chat to'),
      saveList,
      node('div', 'ch-label ch-label-sub', 'or start a new project'),
      newRow,
      saveStatus,
      saveCancel,
    );

    /* ----------------------------- Export options ----------------------------- */

    const exportDetails = node('details', 'ch-panel-more');
    const exportSummary = node('summary', 'ch-panel-more-summary');
    exportSummary.append(
      node('span', 'ch-panel-more-title', 'Transfer options'),
      node('span', 'ch-panel-more-sub', 'Any chat, coding agent, API, archive'),
    );
    exportDetails.append(exportSummary);
    const exportBody = node('div', 'ch-panel-more-body');

    // Where the handoff is going. The copy button above works without this;
    // these are the extra shapes for destinations that want one.
    const destState = { mode: 'chat' };
    const destGroup = node('div', 'ch-panel-scope ch-panel-dest');
    destGroup.setAttribute('role', 'radiogroup');
    destGroup.setAttribute('aria-label', 'Transfer destination');
    const destPanels = {
      chat: node('div', 'ch-panel-dest-body'),
      agent: node('div', 'ch-panel-dest-body'),
      api: node('div', 'ch-panel-dest-body'),
      archive: node('div', 'ch-panel-dest-body'),
    };
    for (const [key, title, hint] of [
      ['chat', 'Any chat or bot', 'plain text, paste anywhere'],
      ['agent', 'Coding agent', 'markdown brief + paths'],
      ['api', 'API or workflow', 'handoff.json + presets'],
      ['archive', 'Full archive', 'ZIP backup with files'],
    ]) {
      const label = node('label', 'ch-scope-option');
      const input = node('input');
      input.type = 'radio';
      input.name = 'ch-dest';
      input.value = key;
      input.checked = key === 'chat';
      input.addEventListener('change', () => {
        if (!input.checked) return;
        destState.mode = key;
        for (const [name, panel] of Object.entries(destPanels)) panel.hidden = name !== key;
      });
      label.append(input, node('span', 'ch-scope-text', title), node('span', 'ch-scope-hint', hint));
      destGroup.append(label);
    }
    for (const [name, panel] of Object.entries(destPanels)) panel.hidden = name !== 'chat';

    /* -------------------------- Any chat or bot -------------------------- */

    const limitRow = node('div', 'ch-panel-limitrow');
    const limitLabel = node('label', 'ch-panel-format-label', 'Message limit');
    limitLabel.htmlFor = 'ch-limit';
    const limitInput = node('input', 'ch-panel-input ch-panel-limit');
    limitInput.id = 'ch-limit';
    limitInput.type = 'number';
    limitInput.min = '0';
    limitInput.max = '50000';
    limitInput.step = '500';
    limitInput.value = String(CH.universal ? CH.universal.LIMITS.limit : 12000);
    limitInput.setAttribute('aria-label', 'Characters per message');
    const limitHint = node('span', 'ch-panel-more-sub', 'characters per paste · 0 keeps one message');
    limitRow.append(limitLabel, limitInput, limitHint);
    limitInput.addEventListener('change', () => {
      const value = Number(limitInput.value) || 0;
      bundleState.messageLimit = value;
      invalidatePrepared();
    });

    const chatRow = node('div', 'ch-panel-actions ch-panel-actions-tight');
    const partsButton = button('Prepare numbered parts', 'ch-panel-secondary-btn');
    partsButton.title = 'Split the handoff at this limit and copy one part at a time';
    partsButton.addEventListener('click', () => prepareParts());
    const txtButton = button('Download HANDOFF.txt', 'ch-panel-secondary-btn');
    txtButton.title = 'Same content as Copy handoff, as a text file';
    txtButton.addEventListener('click', () => runBundle('handoff-txt'));
    const transcriptButton = button('Download full transcript', 'ch-panel-secondary-btn');
    transcriptButton.addEventListener('click', () => runBundle('transcript-txt'));
    chatRow.append(partsButton, txtButton, transcriptButton);

    const partsStatus = node('div', 'ch-panel-more-sub');
    partsStatus.setAttribute('aria-live', 'polite');
    const partsBox = node('div', 'ch-panel-parts');
    partsBox.hidden = true;
    destPanels.chat.append(
      node(
        'div',
        'ch-panel-more-sub',
        'Copy handoff puts one self-contained message on the clipboard. For a bot with a hard limit, set it here, prepare the parts and send them in order — part 1 holds the task and every part says how many there are.',
      ),
      limitRow,
      chatRow,
      partsStatus,
      partsBox,
    );

    /* -------------------------- Coding agent -------------------------- */

    const agentRow = node('div', 'ch-panel-actions ch-panel-actions-tight');
    const agentCopy = button('Copy agent brief', 'ch-panel-secondary-btn ch-panel-primary-small');
    agentCopy.addEventListener('click', () => runBundle('agent-copy'));
    const agentDownload = button('Download AGENT_BRIEF.md', 'ch-panel-secondary-btn');
    agentDownload.addEventListener('click', () => runBundle('agent-md'));
    agentRow.append(agentCopy, agentDownload);
    destPanels.agent.append(
      agentRow,
      node(
        'div',
        'ch-panel-more-sub',
        'Markdown for an agent with a checkout open. It leads with the task, names the folder, start and test commands, the verified paths it must open itself, and what to verify next. Files can be embedded as text below or downloaded one at a time.',
      ),
    );

    /* -------------------------- API or workflow -------------------------- */

    const apiRow = node('div', 'ch-panel-actions ch-panel-actions-tight');
    for (const [label, mode, title] of [
      ['Copy handoff.json', 'json-copy', 'Copy the structured handoff'],
      ['Download handoff.json', 'json-file', 'Save the structured handoff'],
      ['Schema', 'schema', 'Download the JSON Schema it validates against'],
      ['Schema notes', 'schema-doc', 'Plain-language description of every field'],
      ['Sample payload', 'sample', 'Download a filled example'],
    ]) {
      const apiButton = button(label, 'ch-panel-secondary-btn');
      apiButton.title = title;
      apiButton.addEventListener('click', () => runBundle(mode));
      apiRow.append(apiButton);
    }
    const presetsList = node('div', 'ch-preset-list');
    const presetForm = node('div', 'ch-preset-form');
    presetForm.hidden = true;
    const presetNew = button('New preset', 'ch-panel-secondary-btn');
    presetNew.addEventListener('click', () => openPresetEditor(null));
    destPanels.api.append(
      apiRow,
      node(
        'div',
        'ch-panel-more-sub',
        'Versioned handoff.json with the active task, project state, turns, sources, capture status and artifacts. handoff.schema.json, handoff.schema.md and a filled sample ship with the archive; presets map those fields onto another system — saved in this browser only, and the request is still sent by you.',
      ),
      node('div', 'ch-label', 'Destination presets'),
      presetsList,
      presetNew,
      presetForm,
    );

    /* -------------------------- Files -------------------------- */

    const fileList = node('div', 'ch-file-transfer');
    const embedSummary = node('div', 'ch-panel-more-sub');
    embedSummary.setAttribute('aria-live', 'polite');
    const filesPanel = node('div', 'ch-panel-transfer-files');
    filesPanel.append(
      node('div', 'ch-label', 'Files in this handoff'),
      node(
        'div',
        'ch-panel-more-sub',
        'A name here is not the bytes. Only rows marked “embedded” are readable by the receiving AI; “can attach” means I can download and upload one; “path only” means it exists in my folder but not in this message.',
      ),
      fileList,
      embedSummary,
    );

    const bundleOpts = node('div', 'ch-panel-opts');
    bundleOpts.append(
      checkboxOption('Download linked files', true, (checked) => {
        bundleState.includeAttachments = checked;
      }),
      checkboxOption('Redact secrets', true, (checked) => {
        bundleState.redact = checked;
      }),
    );

    const wsRow = node('div', 'ch-panel-ws');
    const wsButton = button('Add project folder…', 'ch-panel-ghost');
    wsButton.title = 'Optional: include a snapshot of the project folder in the ZIP';
    const wsStatus = node('span', 'ch-panel-ws-status', 'No snapshot');
    wsRow.append(wsButton, wsStatus);

    const archiveRow = node('div', 'ch-panel-archive');
    const zipButton = button('Download Handoff ZIP', 'ch-panel-secondary-btn ch-panel-zip');
    const bundleLinks = node('div', 'ch-panel-links');
    for (const link of [
      ['HANDOFF.txt', 'handoff-txt'],
      ['conversation.txt', 'transcript-txt'],
      ['HANDOFF.md', 'handoff'],
      ['conversation.md', 'conversation'],
      ['CONTINUE_PROMPT.txt', 'prompt-file'],
    ]) {
      const partButton = button(link[0], 'ch-panel-link');
      partButton.title = `Download ${link[0]} on its own`;
      partButton.addEventListener('click', () => runBundle(link[1]));
      bundleLinks.append(partButton);
    }
    archiveRow.append(zipButton, bundleLinks);

    // The pre-0.10 formats stay available, without occupying the first screen.
    const legacy = node('div', 'ch-panel-legacy');
    legacy.append(node('div', 'ch-label', 'Plain-text and JSON exports'));
    const opts = node('div', 'ch-panel-opts');
    opts.append(
      checkboxOption('Include header & date', true, (checked) => {
        state.includeHeader = checked;
      }),
      checkboxOption('Number messages', true, (checked) => {
        state.number = checked;
      }),
    );
    const formatRow = node('div', 'ch-panel-format');
    const formatLabel = node('label', 'ch-panel-format-label', 'Format');
    const select = node('select', 'ch-panel-select');
    select.id = 'ch-format';
    formatLabel.htmlFor = 'ch-format';
    for (const [value, format] of Object.entries(FORMATS)) {
      const option = node('option', null, `${format.label} (.${format.ext})`);
      option.value = value;
      select.append(option);
    }
    const legacyCopy = button('Copy Markdown', 'ch-panel-copy ch-panel-copy-small');
    const legacyExport = button('Export locally', 'ch-panel-export ch-panel-copy-small');
    select.addEventListener('change', () => {
      state.format = select.value;
      legacyCopy.textContent = `Copy ${FORMATS[state.format].label}`;
    });
    const legacyRow = node('div', 'ch-panel-actions ch-panel-actions-tight');
    legacyRow.append(legacyCopy, legacyExport);
    formatRow.append(formatLabel, select);
    legacy.append(opts, formatRow, legacyRow);

    const progress = node('div', 'ch-panel-progress');
    progress.hidden = true;
    const progressLabel = node('div', 'ch-panel-progress-label', '');
    const bar = node('div', 'ch-panel-bar');
    const barFill = node('div', 'ch-panel-bar-fill');
    bar.append(barFill);
    const cancelButton = button('Cancel', 'ch-panel-cancel');
    progress.append(progressLabel, bar, cancelButton);

    destPanels.archive.append(
      node(
        'div',
        'ch-panel-more-sub',
        'The ZIP is for backup and for tools that can open one. The copied handoff still works on its own when a destination cannot read ZIP contents.',
      ),
      archiveRow,
      bundleOpts,
    );
    filesPanel.append(wsRow);

    exportBody.append(
      destGroup,
      destPanels.chat,
      destPanels.agent,
      destPanels.api,
      destPanels.archive,
      filesPanel,
      legacy,
      progress,
    );
    exportDetails.append(exportBody);

    /* ----------------------------- Review messages ----------------------------- */

    const reviewDetails = node('details', 'ch-panel-more');
    const reviewSummary = node('summary', 'ch-panel-more-summary');
    reviewSummary.append(
      node('span', 'ch-panel-more-title', 'Review messages'),
      node('span', 'ch-panel-more-sub', 'scope, filters, capture status'),
    );
    reviewDetails.append(reviewSummary);
    const reviewBody = node('div', 'ch-panel-more-body');

    // Which turns the handoff covers. Default: everything that was captured,
    // whatever the checkboxes say.
    const scopeRow = node('div', 'ch-panel-scope');
    scopeRow.setAttribute('role', 'radiogroup');
    scopeRow.setAttribute('aria-label', 'What the handoff includes');
    for (const [key, text, hint] of [
      ['all', 'Whole chat', 'every captured turn — recommended'],
      ['selected', 'Selected messages', 'only the rows checked under All'],
    ]) {
      const label = node('label', 'ch-scope-option');
      const input = node('input');
      input.type = 'radio';
      input.name = 'ch-scope';
      input.value = key;
      input.checked = key === 'all';
      input.addEventListener('change', () => {
        if (!input.checked) return;
        scopeState.mode = key;
        if (key === 'selected') reviewDetails.open = true;
        updateMeta();
      });
      label.append(input, node('span', 'ch-scope-text', text), node('span', 'ch-scope-hint', hint));
      scopeRow.append(label);
    }

    const filters = node('div', 'ch-panel-filters');
    const filterButtons = {};
    for (const [key, text] of [
      ['all', 'All'],
      ['user', 'User only'],
      ['assistant', 'AI only'],
    ]) {
      const filterButton = button(text, 'ch-panel-filter');
      filterButton.dataset.filter = key;
      filterButton.addEventListener('click', () => applyFilter(key));
      filterButtons[key] = filterButton;
      filters.append(filterButton);
    }
    const clearButton = button('Clear', 'ch-panel-filter');
    clearButton.addEventListener('click', () => {
      setSelection(() => false);
      clearActiveFilter();
    });
    filters.append(clearButton);

    const list = node('div', 'ch-panel-list');
    const rows = [];
    messages.forEach((message, index) => {
      const row = node('label', 'ch-panel-row');
      const check = node('input', 'ch-panel-check');
      check.type = 'checkbox';
      check.checked = true;
      check.addEventListener('change', () => {
        selected[index] = check.checked;
        clearActiveFilter();
        updateMeta();
      });
      const body = node('span', 'ch-panel-row-body');
      const isUser = message.role === 'user';
      body.append(
        node('span', `ch-panel-src ${isUser ? 'ch-src-you' : 'ch-src-ai'}`, isUser ? 'YOU' : options.label || 'AI'),
        node('span', 'ch-panel-text', snippetOf(message)),
      );
      const fileCount = (message.files || []).length;
      if (fileCount) {
        body.append(node('span', 'ch-panel-files', `⧉ ${plural(fileCount, 'file')}`));
      }
      row.append(check, body);
      rows.push({ row, check });
      list.append(row);
    });
    if (!messages.length) {
      list.append(node('div', 'ch-panel-empty', 'No messages found in this conversation.'));
    }

    // Project details are optional handoff context, not setup.
    const projectGrid = node('div', 'ch-panel-project');
    projectGrid.hidden = true;
    for (const field of [
      ['path', 'Project folder, e.g. ~/GTA-Auto-Clipper'],
      ['url', 'Local server, e.g. http://127.0.0.1:5173'],
      ['start', 'Start command, e.g. ./start.sh'],
      ['test', 'Test command, e.g. npm test'],
      ['error', 'Current error (optional)'],
    ]) {
      const input = node('input', 'ch-panel-input');
      input.type = 'text';
      input.placeholder = field[1];
      input.setAttribute('aria-label', field[1]);
      input.addEventListener('input', () => {
        bundleState.project[field[0]] = input.value.trim();
      });
      if (field[0] === 'error') input.className = 'ch-panel-input ch-panel-input-wide';
      projectGrid.append(input);
    }
    const projectToggle = button('Project details (optional)', 'ch-panel-link ch-panel-project-toggle');
    projectToggle.setAttribute('aria-expanded', 'false');
    projectToggle.addEventListener('click', () => {
      const opening = projectGrid.hidden;
      projectGrid.hidden = !opening;
      projectToggle.setAttribute('aria-expanded', String(opening));
      projectToggle.textContent = opening ? 'Hide project details' : 'Project details (optional)';
    });

    const diag = button('Page reading off? Copy diagnostics', 'ch-panel-diag');
    if (typeof options.onDiagnostics === 'function') {
      diag.addEventListener('click', () => options.onDiagnostics());
      reviewBody.append(diag);
    }

    reviewBody.prepend(scopeRow, filters, list, projectToggle, projectGrid);
    reviewDetails.append(reviewBody);

    const note = node('div', 'ch-panel-note', 'Runs in your browser · nothing is uploaded');

    /* -------------------------- Capture confirm -------------------------- */

    // Shown before anything is read from the page. "Start export" is the only
    // path to a capture; the header close button, Escape and Cancel all dismiss
    // the panel without touching the conversation.
    const captureCard = node('div', 'ch-panel-capture');
    const captureTitle = node(
      'div',
      'ch-panel-capture-title',
      'Export this conversation?',
    );
    const captureText = node(
      'div',
      'ch-panel-capture-text',
      'CarryMyChat will read this conversation and prepare it to continue in another AI.',
    );
    const startExportButton = button(
      'Start export',
      'ch-panel-copy ch-copy-main ch-panel-start',
    );
    const cancelCaptureButton = button('Cancel', 'ch-panel-secondary-btn');
    const captureActions = node('div', 'ch-panel-capture-actions');
    captureActions.append(startExportButton, cancelCaptureButton);
    const captureProgressBox = node('div', 'ch-panel-capture-progress');
    captureProgressBox.hidden = true;
    const captureProgressLabel = node('div', 'ch-panel-capture-progress-label', '');
    const captureProgressBar = node('div', 'ch-panel-bar');
    const captureProgressFill = node('div', 'ch-panel-bar-fill');
    captureProgressBar.append(captureProgressFill);
    captureProgressBox.append(captureProgressLabel, captureProgressBar);
    captureCard.append(captureTitle, captureText, captureActions, captureProgressBox);

    const readyElements = [
      source,
      alertBox,
      readinessBox,
      modeRow,
      copyButton,
      copyHint,
      previewButton,
      previewCard,
      testToggle,
      testCard,
      status,
      selectArea,
      secondary,
      saveCard,
      exportDetails,
      reviewDetails,
      note,
    ];

    const initialMode =
      options.mode === 'confirm' || options.mode === 'capturing' ? options.mode : 'ready';
    let captureBusy = false;

    function setCaptureMode(mode) {
      const hiding = mode !== 'ready';
      captureCard.hidden = !hiding;
      for (const element of readyElements) {
        element.classList.toggle('ch-capture-hidden', hiding);
      }
      if (mode === 'capturing') {
        captureBusy = true;
        startExportButton.hidden = true;
        startExportButton.disabled = true;
        captureText.hidden = true;
        captureProgressBox.hidden = false;
      } else if (mode === 'confirm') {
        captureBusy = false;
        startExportButton.hidden = false;
        startExportButton.disabled = false;
        startExportButton.textContent = 'Start export';
        captureText.hidden = false;
        captureText.dataset.state = '';
        captureProgressBox.hidden = true;
      }
    }

    function showCaptureProgress(label, percent) {
      if (captureCard.hidden) setCaptureMode('capturing');
      captureBusy = true;
      startExportButton.hidden = true;
      startExportButton.disabled = true;
      captureText.hidden = true;
      captureProgressBox.hidden = false;
      captureProgressLabel.textContent = label || 'Reading the conversation…';
      const width = Number.isFinite(percent) ? Math.min(98, Math.max(6, percent)) : 6;
      captureProgressFill.style.width = `${width}%`;
    }

    function showCaptureError(message) {
      captureBusy = false;
      captureProgressBox.hidden = true;
      captureText.hidden = false;
      captureText.dataset.state = 'error';
      captureText.textContent = `Could not read this conversation: ${message}`;
      startExportButton.hidden = false;
      startExportButton.disabled = false;
      startExportButton.textContent = 'Try again';
    }

    startExportButton.addEventListener('click', () => {
      if (captureBusy) return;
      captureBusy = true;
      startExportButton.disabled = true;
      startExportButton.hidden = true;
      captureText.hidden = true;
      captureProgressBox.hidden = false;
      captureProgressLabel.textContent = 'Reading the conversation…';
      captureProgressFill.style.width = '6%';
      if (typeof options.onStartExport !== 'function') {
        showCaptureError('the capture module did not load.');
        return;
      }
      try {
        const result = options.onStartExport();
        if (result && typeof result.catch === 'function') {
          result.catch((error) =>
            showCaptureError(error && error.message ? error.message : String(error)),
          );
        }
      } catch (error) {
        showCaptureError(error && error.message ? error.message : String(error));
      }
    });

    cancelCaptureButton.addEventListener('click', () => {
      if (captureBusy) {
        if (typeof options.onCancelCapture === 'function') options.onCancelCapture();
        captureProgressLabel.textContent =
          'Stopping after this pass — the turns already read are kept.';
        return;
      }
      close();
    });

    handoffView.append(captureCard);
    handoffView.append(
      source,
      alertBox,
      readinessBox,
      modeRow,
      copyButton,
      copyHint,
      previewButton,
      previewCard,
      testToggle,
      testCard,
      status,
      selectArea,
      secondary,
      saveCard,
      exportDetails,
      reviewDetails,
      note,
    );

    /* ================================================================ *\
     * Test this handoff
     * ================================================================ */

    function setTestStatus(text, kind) {
      testStatus.textContent = text || '';
      testStatus.dataset.state = kind || '';
    }

    function testCopy(text, done) {
      if (!text) return;
      if (typeof options.onCopyText !== 'function') {
        setTestStatus('Copying is not available on this page.', 'error');
        return;
      }
      Promise.resolve(options.onCopyText(text, { kind: 'test', quiet: true }))
        .then((result) => {
          if (result && result.ok === false) {
            setTestStatus(result.error || 'Could not copy to the clipboard.', 'error');
            return;
          }
          setTestStatus(done, 'ok');
        })
        .catch((error) => {
          setTestStatus(
            `Could not copy: ${error && error.message ? error.message : error}`,
            'error',
          );
        });
    }

    function buildTestItems() {
      testState.items = [];
      testState.results = [];
      testState.picked.clear();
      testList.replaceChildren();
      if (replyCard) replyCard.clearResults();
      if (!CH.checkup) {
        testList.append(
          node('div', 'ch-panel-empty', 'The test module did not load. Reload the extension.'),
        );
        return;
      }
      const task = projectState.project && projectState.project.task;
      const pinned = typeof task === 'string' ? task : (task && task.text) || '';
      testState.items = CH.checkup.suggest(messages, {
        title: options.title || 'this conversation',
        pinnedTask: pinned,
      });
    }

    function renderTestQuestions() {
      testList.replaceChildren();
      if (!testState.items.length) {
        testList.append(
          node(
            'div',
            'ch-panel-empty',
            'No strong question was found in this conversation. The handoff itself is unaffected.',
          ),
        );
        const addOwn = button('Add your own question', 'ch-panel-secondary-btn ch-test-add');
        addOwn.addEventListener('click', () => {
          testState.items.push({
            id: `q${Date.now()}`,
            kind: 'custom',
            question: '',
            answer: '',
            line: '',
            turnId: '',
            chatTitle: options.title || 'this conversation',
            role: 'user',
            noEvidence: false,
          });
          clearTestResults();
          renderTestQuestions();
          const boxes = testList.querySelectorAll('.ch-test-q');
          const last = boxes[boxes.length - 1];
          if (last) last.querySelector('textarea').focus();
        });
        testList.append(addOwn);
        copyQuestionsButton.disabled = true;
        return;
      }
      copyQuestionsButton.disabled = false;
      testState.items.forEach((item, index) => {
        const box = node('div', 'ch-test-q');
        const head = node('div', 'ch-test-q-head');
        head.append(node('span', 'ch-test-num', String(index + 1)));
        const questionInput = node('textarea', 'ch-panel-input ch-test-input');
        questionInput.rows = 2;
        questionInput.value = item.question;
        questionInput.setAttribute('aria-label', `Question ${index + 1}`);
        questionInput.addEventListener('input', () => {
          item.question = questionInput.value;
          clearTestResults();
        });
        const remove = button('Remove', 'ch-panel-link ch-test-remove');
        remove.title = 'Remove this question';
        remove.addEventListener('click', () => {
          testState.items.splice(index, 1);
          clearTestResults();
          renderTestQuestions();
        });
        head.append(questionInput, remove);

        const answerRow = node('div', 'ch-test-answer-row');
        const answerBox = node('label', 'ch-test-answer');
        answerBox.append(node('span', 'ch-test-label', 'Expected answer'));
        const answerInput = node('textarea', 'ch-panel-input ch-test-input');
        answerInput.rows = 2;
        answerInput.value = item.answer;
        answerInput.setAttribute('aria-label', `Expected answer for question ${index + 1}`);
        answerInput.addEventListener('input', () => {
          item.answer = answerInput.value;
          clearTestResults();
        });
        answerBox.append(answerInput);
        const sourceBox = node('div', 'ch-test-source');
        if (item.line) {
          sourceBox.append(
            node('span', 'ch-test-label', 'Supporting line'),
            node('span', 'ch-test-source-text', `“${item.line}”`),
            node('span', 'ch-test-source-meta', `${item.chatTitle} · turn ${item.turnId}`),
          );
        } else {
          sourceBox.append(
            node('span', 'ch-test-label', 'Your own question'),
            node(
              'span',
              'ch-test-source-meta',
              'No source line. The expected answer is what you type here.',
            ),
          );
        }
        answerRow.append(answerBox, sourceBox);

        box.append(head, answerRow);
        testList.append(box);
      });
    }

    function clearTestResults() {
      testState.results = [];
      testState.picked.clear();
      if (replyCard) replyCard.clearResults();
      setTestStatus('', '');
    }

    testToggle.addEventListener('click', () => {
      const opening = testCard.hidden;
      testCard.hidden = !opening;
      testToggle.setAttribute('aria-expanded', String(opening));
      if (!opening) return;
      if (!testState.built) {
        buildTestItems();
        testState.built = true;
      }
      renderTestQuestions();
      if (replyCard) replyCard.focus();
    });

    copyQuestionsButton.addEventListener('click', () => {
      if (!CH.checkup) return;
      const text = CH.checkup.questionsText(testState.items, { redact: bundleState.redact });
      if (!text) {
        setTestStatus('Add a question first.', 'error');
        return;
      }
      testCopy(text, 'Questions copied. Paste them into the AI that received the handoff.');
    });

    /** A new capture invalidates every question built from the old one. */
    function resetTest() {
      testState.built = false;
      testState.items = [];
      testState.results = [];
      testState.picked.clear();
      testCard.hidden = true;
      testToggle.setAttribute('aria-expanded', 'false');
      testList.replaceChildren();
      if (replyCard) replyCard.reset();
      setTestStatus('', '');
    }

    setCaptureMode(initialMode);
    if (initialMode === 'capturing') {
      const progress = options.captureProgress || {};
      showCaptureProgress(progress.label, progress.percent);
    }

    /* ================================================================ *\
     * Project view
     * ================================================================ */

    const projectView = node('div', 'ch-view');
    projectView.hidden = true;

    const projectHead = node('div', 'ch-panel-project-head');
    const backButton = button('←', 'ch-panel-close ch-panel-back');
    backButton.setAttribute('aria-label', 'Back to the handoff');
    const projectTitles = node('div', 'ch-panel-titles');
    const projectName = node('div', 'ch-panel-title', 'Project');
    projectTitles.append(projectName, node('div', 'ch-panel-sub', 'saved chats, task and files'));
    // No second close button: the panel header already has one.
    projectHead.append(backButton, projectTitles);

    const projectBody = node('div', 'ch-project');
    const projectStatus = node('div', 'ch-panel-status');
    projectStatus.setAttribute('role', 'status');
    projectStatus.setAttribute('aria-live', 'polite');

    projectView.append(projectHead, projectBody, projectStatus);
    backButton.addEventListener('click', () => showView('handoff'));

    /* ================================================================ *\
     * Mount
     * ================================================================ */

    root.append(buildHead(), handoffView, projectView);
    if (options.before) options.mount.insertBefore(root, options.before);
    else options.mount.append(root);

    /* ================================================================ *\
     * Selection helpers
     * ================================================================ */

    function checkboxOption(text, checked, onChange) {
      const label = node('label', 'ch-panel-check-line');
      const input = node('input');
      input.type = 'checkbox';
      input.checked = checked;
      input.addEventListener('change', () => onChange(input.checked));
      label.append(input, node('span', null, text));
      return label;
    }

    function setSelection(predicate) {
      messages.forEach((message, index) => {
        selected[index] = predicate(message, index);
        rows[index].check.checked = selected[index];
      });
      updateMeta();
    }

    function applyFilter(key) {
      if (key === 'all') setSelection(() => true);
      else setSelection((message) => message.role === key);
      for (const [name, filterButton] of Object.entries(filterButtons)) {
        filterButton.classList.toggle('is-active', name === key);
      }
    }

    function clearActiveFilter() {
      for (const filterButton of Object.values(filterButtons)) {
        filterButton.classList.remove('is-active');
      }
    }

    function currentSelected() {
      return messages.filter((_, index) => selected[index]);
    }

    // Attachments the user removed from this handoff. The capture keeps them;
    // only the exported copy leaves them out.
    const hiddenFiles = new Set();
    function fileKey(message, file, position) {
      const turn = message.id || message.index || position || 0;
      return `${turn}:${file.name || file.url || ''}`;
    }
    function visibleFiles(message, position) {
      return (message.files || []).filter((file) => !hiddenFiles.has(fileKey(message, file, position)));
    }

    /** What Copy handoff, the transcript, HANDOFF.txt and the ZIP export. */
    function handoffMessages() {
      const base = scopeState.mode === 'selected' ? currentSelected() : messages;
      return base.map((message) => ({
        ...message,
        files: visibleFiles(message, messages.indexOf(message)),
      }));
    }

    function renderContextLabel() {
      const project = projectState.project;
      contextLabel.hidden = !project;
      contextLabel.textContent = project ? `Project: ${project.name}` : '';
      if (CH.active) CH.active.selectProject(project || null);
    }

    function updateMeta() {
      // Selection, scope or capture changed: the built handoff is stale.
      invalidatePrepared();
      renderContextLabel();
      const counts = countRoles(messages);
      const capture = options.capture || {};
      const files = messages.reduce((total, message) => total + (message.files || []).length, 0);
      // The card describes the same snapshot every export uses: the total first,
      // then the split, so "31 user turns" can never read as "31 messages".
      const unavailable = messages.reduce(
        (total, message) =>
          total + (message.files || []).filter((file) => file.unavailable || file.reason).length,
        0,
      );
      sourceMeta.textContent =
        `${plural(messages.length, 'message')} captured · ${counts.user} user · ` +
        `${plural(counts.assistant, 'AI reply', 'AI replies')}` +
        (files ? ` · ${plural(files, 'attachment')}${unavailable ? ` (${unavailable} unavailable)` : ''}` : '') +
        ` · ${options.label || 'chat'}` +
        (capture.partial ? ' · partial capture' : '');
      const included = handoffMessages().length;
      // Captured and included stay separate: the copied summary may hold fewer
      // messages than the capture, and the note must not hide that.
      note.textContent =
        (scopeState.mode === 'selected'
          ? `${plural(included, 'message')} of ${messages.length} captured in the copied summary`
          : `${plural(included, 'message')} in the copied summary of ${messages.length} captured`) +
        (selected.some((value) => !value) ? ` · ${plural(selected.filter(Boolean).length, 'row')} checked` : '') +
        ' · runs in your browser';
      renderReadiness();
    }

    /** Compact indicator, recomputed from the capture already in memory. */
    function renderReadiness() {
      if (!CH.context || typeof CH.context.analyze !== 'function') {
        readinessBox.hidden = true;
        return;
      }
      const model = CH.context.analyze(messages, { title: options.title || '' });
      renderReadinessChecks(
        CH.context.readiness(model, {
          capture: options.capture || {},
          messages,
          files: {},
        }),
      );
    }

    function renderReadinessChecks(result) {
      if (!result) {
        readinessBox.hidden = true;
        return;
      }
      readinessBox.hidden = false;
      readinessBox.dataset.state = result.state;
      readinessDot.dataset.state = result.state;
      readinessLabel.textContent = result.label;
      readinessLabel.dataset.state = result.state;
      readinessList.replaceChildren();
      for (const check of result.checks || []) {
        const row = node('div', 'ch-readiness-item');
        row.dataset.state = check.state;
        row.append(
          node('span', 'ch-readiness-item-dot'),
          node('span', 'ch-readiness-item-label', check.label),
          node('span', 'ch-readiness-item-note', check.note),
        );
        readinessList.append(row);
      }
    }

    function countRoles(list) {
      const counts = { user: 0, assistant: 0, unknown: 0 };
      for (const message of list) {
        counts[message.role === 'user' || message.role === 'assistant' ? message.role : 'unknown'] += 1;
      }
      return counts;
    }

    /* ================================================================ *\
     * Capture warning
     * ================================================================ */

    function captureIssue() {
      const counts = countRoles(messages);
      const capture = options.capture || {};
      const warnings = (options.warnings || []).slice();
      if (messages.length && counts.assistant === 0) {
        warnings.unshift(
          'No AI replies were captured. The page may have changed, so the handoff would only contain your messages.',
        );
      } else if (capture.byRole && capture.byRole.assistant > counts.assistant) {
        warnings.unshift(
          `The page showed ${capture.byRole.assistant} replies but ${counts.assistant} were read.`,
        );
      }
      if (capture.stopReason === 'timeout' && !warnings.some((text) => /limit/.test(text))) {
        warnings.push('History loading hit its time limit; the oldest turns may be missing.');
      }
      if (capture.partial && !warnings.length) {
        warnings.push('Older turns in this chat may not have loaded before the capture finished.');
      }
      return warnings.filter(Boolean);
    }

    /** "Read 55 messages (31 user, 24 AI) in 12 scroll passes." */
    function captureSummary() {
      const capture = options.capture || {};
      const counts = countRoles(messages);
      const passes = capture.counts && capture.counts.scrollPasses;
      const attachments = messages.reduce(
        (total, message) => total + (message.files || []).length,
        0,
      );
      return (
        `Read ${plural(messages.length, 'message')} (${counts.user} user, ` +
        `${plural(counts.assistant, 'AI reply', 'AI replies')})` +
        (attachments ? `, ${plural(attachments, 'attachment')} detected` : '') +
        (passes ? ` in ${plural(passes, 'scroll pass', 'scroll passes')}` : '') +
        (capture.reachedStart ? ' — the start of the chat was reached.' : '.')
      );
    }

    /**
     * Replace the panel's snapshot with a resumed or imported one.
     *
     * The old array is mutated in place because every renderer, the review list
     * and the exports hold a reference to it. Nothing is thrown away until the
     * new turns are actually here.
     */
    function applyCapture(nextMessages, info) {
      const list = Array.isArray(nextMessages) ? nextMessages : [];
      if (!list.length) return;
      const had = messages.length;
      messages.splice(0, messages.length, ...list);
      options.history = messages;
      options.capture = info || options.capture || {};
      options.warnings = (options.capture && options.capture.warnings) || [];
      selected.length = 0;
      list.forEach(() => selected.push(true));
      rebuildReviewRows();
      renderWarning();
      updateMeta();
      renderTooBig();
      renderFileList();
      if (typeof options.onSnapshotUpdate === 'function') {
        options.onSnapshotUpdate(messages, options.capture);
      }
      // Questions come from this snapshot, so they are rebuilt with it.
      resetTest();
      selectArea.hidden = true;
      status.dataset.state = 'ok';
      status.textContent =
        `Now ${plural(messages.length, 'message')} (${countRoles(messages).user} user, ` +
        `${plural(countRoles(messages).assistant, 'AI reply', 'AI replies')})` +
        (!had
          ? '.'
          : messages.length > had
            ? ` — ${plural(messages.length - had, 'older turn')} added.`
            : ' — nothing new was found above the oldest turn.');
      invalidatePrepared();
    }

    /** The review list is rebuilt whenever the snapshot grows. */
    function rebuildReviewRows() {
      rows.length = 0;
      list.replaceChildren();
      messages.forEach((message, index) => {
        const row = node('label', 'ch-panel-row');
        const check = node('input', 'ch-panel-check');
        check.type = 'checkbox';
        check.checked = selected[index] !== false;
        check.addEventListener('change', () => {
          selected[index] = check.checked;
          clearActiveFilter();
          updateMeta();
        });
        const body = node('span', 'ch-panel-row-body');
        const isUser = message.role === 'user';
        body.append(
          node('span', `ch-panel-src ${isUser ? 'ch-src-you' : 'ch-src-ai'}`, isUser ? 'YOU' : options.label || 'AI'),
          node('span', 'ch-panel-text', snippetOf(message)),
        );
        const fileCount = (message.files || []).length;
        if (fileCount) body.append(node('span', 'ch-panel-files', `⧉ ${plural(fileCount, 'file')}`));
        row.append(check, body);
        rows.push({ row, check });
        list.append(row);
      });
      if (!messages.length) {
        list.append(node('div', 'ch-panel-empty', 'No messages found in this conversation.'));
      }
    }

    function renderWarning() {
      const warnings = captureIssue();
      alertBox.replaceChildren();
      alertBox.hidden = !warnings.length;
      if (!warnings.length) return;
      const capture = options.capture || {};
      alertBox.append(node('strong', null, capture.partial ? 'Partial capture — older messages may be missing' : 'Some messages may be missing'));
      alertBox.append(node('div', 'ch-panel-warn-counts', captureSummary()));
      for (const text of warnings.slice(0, 3)) alertBox.append(node('div', null, text));

      const progressBox = node('div', 'ch-panel-continue');
      progressBox.hidden = true;
      const progressLabel = node('div', 'ch-panel-more-sub', '');
      const progressFill = node('div', 'ch-panel-bar-fill');
      const progressBar = node('div', 'ch-panel-bar');
      progressBar.append(progressFill);
      const cancel = button('Cancel', 'ch-panel-link');
      progressBox.append(progressLabel, progressBar, cancel);
      let cancelled = false;
      let running = false;
      cancel.addEventListener('click', () => {
        cancelled = true;
        progressLabel.textContent = 'Stopping after this pass — the turns already read are kept.';
      });

      let continueButton = null;
      if (typeof options.onContinueCapture === 'function' && capture.partial !== false) {
        continueButton = button('Continue loading older messages', 'ch-panel-secondary-btn ch-panel-alert-btn');
        continueButton.title = 'Resume from the oldest turn already captured; nothing read so far is lost';
        continueButton.addEventListener('click', async () => {
          if (running) return;
          running = true;
          cancelled = false;
          continueButton.disabled = true;
          progressBox.hidden = false;
          progressLabel.textContent = 'Loading older messages…';
          progressFill.style.width = '8%';
          const result = await options.onContinueCapture({
            progress: (label, percent) => {
              progressLabel.textContent = label;
              progressFill.style.width = `${Math.max(8, Math.min(96, percent || 8))}%`;
            },
            cancelled: () => cancelled,
          });
          running = false;
          progressBox.hidden = true;
          continueButton.disabled = false;
          if (result && result.ok) applyCapture(result.messages, result.info);
          else {
            status.dataset.state = 'error';
            status.textContent =
              `Couldn't load older messages: ${(result && result.error) || 'unknown error'}. ` +
              'The handoff you already have is unchanged.';
          }
        });
      }

      const actions = node('div', 'ch-row ch-row-tight');
      if (continueButton) actions.append(continueButton);
      if (typeof options.onRetry === 'function') {
        const retry = button('Recapture', 'ch-panel-secondary-btn ch-panel-alert-btn');
        retry.addEventListener('click', () => options.onRetry());
        actions.append(retry);
      }
      const importButton = button('Import older transcript…', 'ch-panel-link');
      importButton.title =
        'Add older turns from a conversation.txt this extension exported before, when the page will not load them';
      const importInput = node('input');
      importInput.type = 'file';
      importInput.accept = '.txt,.md,.json,text/plain,text/markdown,application/json';
      importInput.hidden = true;
      importInput.addEventListener('change', async () => {
        const file = importInput.files && importInput.files[0];
        if (!file || !CH.resume) return;
        let body = '';
        try {
          body = await file.text();
        } catch {
          body = '';
        }
        const parsed = CH.resume.parseTranscript(body);
        if (!parsed.turns.length) {
          status.dataset.state = 'error';
          status.textContent =
            'No turns were found in that file. Use conversation.txt or conversation.md exported from CarryMyChat.';
          return;
        }
        const merged = CH.resume.mergeTranscript(messages, parsed);
        if (!merged.added) {
          status.textContent = 'That transcript is already part of this handoff — nothing was added.';
          return;
        }
        const capture = { ...(options.capture || {}) };
        capture.imported = {
          turns: merged.added,
          note: `${file.name} imported by hand; the page did not confirm the start of the chat`,
        };
        capture.partial = true;
        applyCapture(merged.messages, capture);
      });
      importButton.addEventListener('click', () => importInput.click());
      actions.append(importButton, importInput);
      const review = button('Review messages', 'ch-panel-link');
      review.addEventListener('click', () => {
        reviewDetails.open = true;
        reviewButton.setAttribute('aria-expanded', 'true');
        root.scrollTop = reviewDetails.offsetTop - 40;
        reviewDetails.scrollIntoView({ block: 'nearest' });
      });
      actions.append(review);
      alertBox.append(progressBox, actions);
    }

    function estimateTokens(list) {
      return typeof options.estimate === 'function' ? options.estimate(list) : 0;
    }

    function renderTooBig() {
      const tokens = estimateTokens(currentSelected());
      if (tokens && tokens > options.limit) {
        status.textContent =
          `This selection is about ${tokens.toLocaleString()} tokens. The copy still works; ` +
          'the ZIP keeps everything.';
        status.dataset.state = 'warn';
      }
    }

    /* ================================================================ *\
     * Status line helpers
     * ================================================================ */

    function setStatus(text, kind, actions = []) {
      status.replaceChildren();
      status.hidden = !text;
      status.dataset.state = kind || '';
      if (!text) return;
      status.append(node('span', 'ch-panel-status-text', text));
      if (actions.length) {
        const row = node('div', 'ch-row ch-row-tight');
        for (const action of actions) {
          const actionButton = button(action.label, 'ch-panel-link');
          actionButton.addEventListener('click', action.run);
          row.append(actionButton);
        }
        status.append(row);
      }
    }

    function offerText(text) {
      lastTransfer = text || lastTransfer;
      if (!lastTransfer) return;
      selectText.value = lastTransfer;
      selectArea.hidden = false;
      selectText.focus();
      selectText.select();
    }

    function download(name, text, mime) {
      if (typeof options.onDownloadText === 'function') options.onDownloadText(name, text, mime);
    }

    /* ================================================================ *\
     * Handoff actions
     * ================================================================ */

    const ui = {
      progress(label, percent) {
        progress.hidden = false;
        progressLabel.textContent = label;
        const width = Number.isFinite(percent) ? Math.min(100, Math.max(4, percent)) : 6;
        barFill.style.width = `${width}%`;
      },
      cancelled: () => cancelRequested,
      status(label, percent) {
        if (percent >= 100) return;
        setStatus(label, 'busy');
      },
    };

    let cancelRequested = false;

    /* ---------------------------------------------------------------- *
     * Transfer helpers
     * ---------------------------------------------------------------- */

    /** Any change to the selection or options invalidates a built handoff. */
    function invalidatePrepared() {
      lastPrepared = null;
      partsBox.hidden = true;
      partsStatus.textContent = '';
      // The preview belongs to the snapshot it was built from.
      previewState.built = false;
      previewState.edited = false;
    }

    function bundleSettings(mode) {
      const plan = projectState.plan;
      return {
        ...state,
        ...bundleState,
        mode,
        transferMode: transferState.mode,
        filePaths: plan ? plan.confirmed : [],
        unavailablePaths: plan
          ? [...plan.missing, ...plan.ambiguous.map((item) => item.mention)]
          : [],
      };
    }

    async function prepareParts() {
      if (busy || typeof options.onBundle !== 'function') return;
      const chosen = handoffMessages();
      if (!chosen.length) {
        setStatus('Select at least one message under Review messages, or choose Whole chat.', 'error');
        reviewDetails.open = true;
        return;
      }
      cancelRequested = false;
      exportDetails.open = true;
      setBusy(true, 'Preparing…');
      setStatus('Preparing the numbered parts…', 'busy');
      try {
        const result = await options.onBundle(chosen, bundleSettings('prepare'), ui);
        if (!result || !result.ok) {
          setStatus((result && result.error) || 'Could not prepare the handoff.', 'error');
          return;
        }
        lastPrepared = result;
        showParts(result);
        setStatus(
          result.chunkCount > 1
            ? `Ready: ${result.chunkCount} parts. Copy them in order.`
            : 'Ready: the handoff fits in one message at this limit.',
          'ok',
        );
      } catch (error) {
        setStatus(
          `Could not prepare the handoff: ${error && error.message ? error.message : error}`,
          'error',
        );
      } finally {
        setBusy(false);
        progress.hidden = true;
      }
    }

    /** One button per chunk: the clipboard only ever holds one message. */
    function showParts(result) {
      const chunks = (result && result.chunks) || [];
      partsBox.replaceChildren();
      if (!chunks.length) {
        partsStatus.textContent = 'Nothing to split.';
        return;
      }
      const limit = Number(bundleState.messageLimit) || 0;
      partsStatus.textContent =
        `${plural(chunks.length, 'part')}` +
        (limit && chunks.length > 1 ? ` at up to ${limit.toLocaleString()} characters` : '') +
        '. Send them in order: part 1 carries the active task and says how many to expect.';
      partsBox.hidden = false;
      chunks.forEach((chunk, index) => {
        const row = node('div', 'ch-part-row');
        const copy = button(
          `Copy part ${index + 1} of ${chunks.length}`,
          'ch-panel-secondary-btn ch-part-copy',
        );
        copy.addEventListener('click', async () => {
          let outcome = { ok: false };
          if (typeof options.onCopyText === 'function') {
            outcome = await options.onCopyText(chunk, { quiet: true });
          }
          setStatus(
            outcome && outcome.ok
              ? `Part ${index + 1} of ${chunks.length} copied.`
              : 'Copy failed — select the text below and copy it by hand.',
            outcome && outcome.ok ? 'ok' : 'error',
          );
          if (!outcome || !outcome.ok) offerText(chunk);
        });
        row.append(copy, node('span', 'ch-panel-more-sub', `${chunk.length.toLocaleString()} chars`));
        partsBox.append(row);
      });
      const all = button('Download all parts', 'ch-panel-link');
      all.addEventListener('click', () => {
        chunks.forEach((chunk, index) => {
          window.setTimeout(
            () => download(`handoff-part-${index + 1}-of-${chunks.length}.txt`, chunk, 'text/plain'),
            index * 250,
          );
        });
        setStatus(`Saved ${plural(chunks.length, 'part')}.`, 'ok');
      });
      partsBox.append(all);
    }

    /* ---------------------------- Files ---------------------------- */

    const STATUS_LABELS = {
      embedded: 'text embedded',
      attach: 'can attach',
      path: 'path only',
      unavailable: 'unavailable',
    };

    function transferCandidates() {
      const rows = [];
      const seen = new Set();
      const add = (row) => {
        const key = `${row.status}:${row.path || row.name}`;
        if (!key.trim() || seen.has(key)) return;
        seen.add(key);
        rows.push(row);
      };

      for (const path of bundleState.embedPaths) {
        add({ status: 'embedded', path, name: CH.projects ? CH.projects.basename(path) : path });
      }
      messages.forEach((message, turnIndex) => {
        for (const file of message.files || []) {
          add({
            status: file.unavailable || file.reason ? 'unavailable' : 'attach',
            path: file.url || '',
            name: file.name || 'attachment',
            from: message.id || `T${turnIndex + 1}`,
            reason: file.reason || '',
            file,
            message,
            turnIndex,
            removed: hiddenFiles.has(fileKey(message, file, turnIndex)),
          });
        }
      });
      const plan = projectState.plan;
      if (plan) {
        for (const path of plan.confirmed) add({ status: 'path', path });
        for (const item of plan.ambiguous) {
          add({
            status: 'unavailable',
            path: item.mention,
            reason: `${plural(item.candidates.length, 'match', 'matches')} in the folder`,
          });
        }
        for (const mention of plan.missing) {
          add({ status: 'unavailable', path: mention, reason: 'not found in the folder' });
        }
      }
      if (projectState.project && CH.projects) {
        for (const path of CH.projects.selectedFilePaths(projectState.project)) {
          add({ status: 'path', path });
        }
      }
      if (!plan && !projectState.project) {
        // Paths hinted at in the chat, listed as unverified rather than
        // pretending they exist. A folder turns these into “path only”.
        const haystack = [options.title || '']
          .concat(messages.slice(-6).map((message) => message.text))
          .join('\n');
        for (const mention of CH.projects ? CH.projects.mentionsOf(haystack) : []) {
          add({ status: 'unavailable', path: mention, reason: 'no folder selected to verify it' });
        }
      }
      return rows;
    }

    function renderFileList() {
      const rows = transferCandidates();
      fileList.replaceChildren();
      if (!rows.length) {
        fileList.append(
          node(
            'div',
            'ch-panel-empty',
            'No file is involved in this handoff. A destination that wants one will be told to ask you.',
          ),
        );
        renderEmbedSummary();
        return;
      }
      const folder =
        projectState.folder && projectState.folder.entries
          ? projectState.folder.entries
          : bundleState.workspace;
      for (const row of rows) {
        const line = node('div', 'ch-file-row ch-file-transfer-row');
        line.append(
          node('span', `ch-file-badge ch-badge-${row.status}`, STATUS_LABELS[row.status] || row.status),
        );
        line.append(node('code', 'ch-file-path', row.path || row.name));
        if (row.from) line.append(node('span', 'ch-panel-more-sub', `turn ${row.from}`));
        if (row.reason) line.append(node('span', 'ch-panel-more-sub', row.reason));
        if (row.removed) line.classList.add('is-removed');

        // Act on one attachment without touching the capture.
        if (row.file) {
          const toggle = button(row.removed ? 'Include' : 'Remove', 'ch-panel-link');
          toggle.title = row.removed ? 'Include this attachment in the handoff again' : 'Leave this attachment out of the handoff';
          toggle.addEventListener('click', () => {
            const key = fileKey(row.message, row.file, row.turnIndex);
            if (hiddenFiles.has(key)) hiddenFiles.delete(key);
            else hiddenFiles.add(key);
            invalidatePrepared();
            renderFileList();
          });
          line.append(toggle);
          if (row.file.url && typeof options.onDownloadAttachment === 'function') {
            const grab = button('Download', 'ch-panel-link');
            grab.title = 'Save this file, or retry its download';
            grab.addEventListener('click', async () => {
              grab.disabled = true;
              try {
                await options.onDownloadAttachment(row.file);
                setStatus(`Saved ${row.file.name || 'the file'}.`, 'ok');
              } catch (error) {
                setStatus(
                  `Could not download that file: ${error && error.message ? error.message : error}`,
                  'error',
                );
              } finally {
                grab.disabled = false;
              }
            });
            line.append(grab);
          }
          const entry = (row.file.name || 'attachment');
          line.title = `${entry} — ${row.removed ? 'removed from this handoff' : 'included'}`;
        }

        const textual =
          row.path && /\.(md|markdown|txt|json|jsonc|ya?ml|toml|ini|csv|tsv|js|jsx|mjs|cjs|ts|tsx|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|ps1|sql|css|scss|less|html?|xml|vue|svelte)$/i.test(row.path);
        if (folder && row.path && (row.status === 'path' || row.status === 'embedded')) {
          if (textual) {
            const embedLabel = node('label', 'ch-embed-toggle');
            const check = node('input');
            check.type = 'checkbox';
            check.checked = bundleState.embedPaths.includes(row.path);
            check.addEventListener('change', () => {
              if (!toggleEmbed(row.path, check.checked)) check.checked = false;
            });
            embedLabel.append(check, node('span', null, 'embed text'));
            line.append(embedLabel);

            const holder = node('div', 'ch-file-preview-holder');
            holder.hidden = true;
            const preview = button('Preview', 'ch-panel-link');
            preview.addEventListener('click', () => {
              holder.hidden = !holder.hidden;
              if (!holder.hidden && !holder.childElementCount) previewFile(row.path, holder);
            });
            line.append(preview, holder);
          }
          const dl = button('Download', 'ch-panel-link');
          dl.addEventListener('click', async () => {
            if (typeof options.onFileDownload !== 'function') return;
            try {
              await options.onFileDownload(folder, row.path);
            } catch (error) {
              setStatus(
                `Could not save that file: ${error && error.message ? error.message : error}`,
                'error',
              );
            }
          });
          line.append(dl);
        }
        fileList.append(line);
      }
      renderEmbedSummary();
    }

    function renderEmbedSummary() {
      const count = bundleState.embedPaths.length;
      const max = CH.universal ? CH.universal.LIMITS.embedFiles : 6;
      embedSummary.textContent = count
        ? `${plural(count, 'file')} will be embedded as redacted text (limit ${max}); every other row stays a path or an attachment.`
        : `No file is embedded yet. Tick “embed text” on up to ${max} small text files; binaries and large files stay downloads.`;
    }

    function toggleEmbed(path, on) {
      const at = bundleState.embedPaths.indexOf(path);
      const max = CH.universal ? CH.universal.LIMITS.embedFiles : 6;
      if (on && at < 0) {
        if (bundleState.embedPaths.length >= max) {
          setStatus(
            `Embed at most ${max} files. Download the others and attach them, or embed one instead.`,
            'error',
          );
          return false;
        }
        bundleState.embedPaths.push(path);
      } else if (!on && at >= 0) {
        bundleState.embedPaths.splice(at, 1);
      }
      invalidatePrepared();
      renderEmbedSummary();
      renderFileList();
      return true;
    }

    async function previewFile(path, holder) {
      if (typeof options.onReadFileText !== 'function') {
        holder.append(node('div', 'ch-panel-more-sub', 'Reload the extension to preview file text.'));
        return;
      }
      holder.append(node('div', 'ch-panel-more-sub', 'Reading…'));
      let result = null;
      try {
        result = await options.onReadFileText([path]);
      } catch (error) {
        result = null;
      }
      holder.replaceChildren();
      const file = result && result.files && result.files[0];
      if (!file) {
        const skipped = result && result.skipped && result.skipped[0];
        holder.append(
          node('div', 'ch-panel-more-sub', skipped ? skipped.reason : 'That file could not be read.'),
        );
        return;
      }
      const pre = node('pre', 'ch-file-preview');
      pre.textContent =
        `${file.path} — ${file.text.length.toLocaleString()} characters` +
        (file.redacted ? `, ${plural(file.redacted, 'secret')} redacted` : '') +
        (file.truncated ? ' (truncated to the embed limit)' : '') +
        `\n\n${file.text.slice(0, 1500)}`;
      holder.append(pre);
    }

    /* ---------------------------- Presets ---------------------------- */

    function presetSlug(name) {
      return (
        String(name || 'preset')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 40) || 'preset'
      );
    }

    function renderPresets() {
      presetsList.replaceChildren();
      if (!presets.length) {
        presetsList.append(
          node(
            'div',
            'ch-panel-empty',
            'No preset yet. A preset only changes the shape of the handoff — it never sends anything.',
          ),
        );
        return;
      }
      for (const preset of presets) {
        const row = node('div', 'ch-preset-row');
        row.append(
          node('span', 'ch-preset-name', preset.name),
          node(
            'span',
            'ch-preset-meta',
            `${preset.format === 'json' ? 'JSON' : 'Text'} · ${preset.limit.toLocaleString()} chars · ` +
              `${plural(preset.mapping.length, 'field')}${preset.url ? ' · URL saved' : ''}`,
          ),
        );
        const actions = node('div', 'ch-row ch-row-tight');
        const preview = button('Preview', 'ch-panel-link');
        preview.addEventListener('click', () => previewPreset(preset));
        actions.append(preview);
        if (preset.url) {
          const open = button('Open destination', 'ch-panel-link');
          open.title = preset.url;
          open.addEventListener('click', () => window.open(preset.url, '_blank', 'noopener'));
          actions.append(open);
        }
        const edit = button('Edit', 'ch-panel-link');
        edit.addEventListener('click', () => openPresetEditor(preset));
        const exportButton = button('Export', 'ch-panel-link');
        exportButton.title = 'Save this preset as a JSON file';
        exportButton.addEventListener('click', () =>
          download(
            `${presetSlug(preset.name)}.preset.json`,
            JSON.stringify(preset, null, 2),
            'application/json',
          ),
        );
        const remove = button('Delete', 'ch-panel-link ch-danger');
        remove.addEventListener('click', async () => {
          presets = presets.filter((item) => item.id !== preset.id);
          presets = await CH.universal.savePresets(presets);
          renderPresets();
        });
        actions.append(edit, exportButton, remove);
        row.append(actions);
        presetsList.append(row);
      }
    }

    function openPresetEditor(existing) {
      editingPreset = existing
        ? { ...existing, mapping: existing.mapping.map((row) => ({ ...row })) }
        : CH.universal.normalizePreset({});
      presetForm.hidden = false;
      presetForm.replaceChildren();

      const nameInput = node('input', 'ch-panel-input');
      nameInput.type = 'text';
      nameInput.value = editingPreset.name;
      nameInput.placeholder = 'Preset name';
      nameInput.setAttribute('aria-label', 'Preset name');

      const formatSelect = node('select', 'ch-panel-select');
      for (const [value, label] of Object.entries(CH.universal.PRESET_FORMATS)) {
        const option = node('option', null, label);
        option.value = value;
        formatSelect.append(option);
      }
      formatSelect.value = editingPreset.format;

      const limitField = node('input', 'ch-panel-input ch-panel-limit');
      limitField.type = 'number';
      limitField.min = String(CH.universal.LIMITS.minLimit);
      limitField.max = String(CH.universal.LIMITS.maxLimit);
      limitField.step = '500';
      limitField.value = String(editingPreset.limit);
      limitField.setAttribute('aria-label', 'Preset message limit');

      const urlField = node('input', 'ch-panel-input');
      urlField.type = 'url';
      urlField.placeholder = 'https://… (optional) — you still send the handoff yourself';
      urlField.value = editingPreset.url;

      const mappingBox = node('div', 'ch-preset-mapping');
      const drawMapping = () => {
        mappingBox.replaceChildren();
        editingPreset.mapping.forEach((row, index) => {
          const line = node('div', 'ch-preset-maprow');
          const field = node('input', 'ch-panel-input ch-preset-field');
          field.type = 'text';
          field.value = row.field;
          field.placeholder = 'field name';
          field.setAttribute('aria-label', 'Destination field');
          field.addEventListener('input', () => {
            row.field = field.value;
          });
          const select = node('select', 'ch-panel-select');
          for (const [value, label] of CH.universal.SOURCES) {
            const option = node('option', null, label);
            option.value = value;
            select.append(option);
          }
          select.value = row.from;
          select.addEventListener('change', () => {
            row.from = select.value;
          });
          const remove = button('×', 'ch-panel-link');
          remove.setAttribute('aria-label', `Remove field ${index + 1}`);
          remove.addEventListener('click', () => {
            editingPreset.mapping.splice(index, 1);
            drawMapping();
          });
          line.append(field, select, remove);
          mappingBox.append(line);
        });
        const add = button('Add field', 'ch-panel-link');
        add.addEventListener('click', () => {
          const used = new Set(editingPreset.mapping.map((row) => row.from));
          const next = CH.universal.SOURCES.find(([value]) => !used.has(value)) || CH.universal.SOURCES[0];
          editingPreset.mapping.push({ field: next[0].split('.')[0] || 'value', from: next[0] });
          drawMapping();
        });
        mappingBox.append(add);
      };
      drawMapping();

      const save = button('Save preset', 'ch-panel-secondary-btn ch-panel-primary-small');
      save.addEventListener('click', async () => {
        const saved = CH.universal.normalizePreset({
          ...editingPreset,
          name: nameInput.value.trim() || 'Untitled destination',
          format: formatSelect.value,
          limit: Number(limitField.value) || CH.universal.LIMITS.limit,
          url: urlField.value.trim(),
        });
        const at = presets.findIndex((item) => item.id === saved.id);
        if (at >= 0) presets[at] = saved;
        else presets.push(saved);
        presets = await CH.universal.savePresets(presets);
        presetForm.hidden = true;
        renderPresets();
        setStatus(`Preset “${saved.name}” saved in this browser.`, 'ok');
      });
      const cancel = button('Cancel', 'ch-panel-link');
      cancel.addEventListener('click', () => {
        presetForm.hidden = true;
      });

      const footer = node('div', 'ch-row ch-row-tight');
      footer.append(save, cancel);
      presetForm.append(
        node('div', 'ch-label', 'Name'),
        nameInput,
        node('div', 'ch-label', 'Format'),
        formatSelect,
        node('div', 'ch-label', 'Message limit (characters)'),
        limitField,
        node('div', 'ch-label', 'Destination URL (optional)'),
        urlField,
        node('div', 'ch-label', 'Field mapping'),
        mappingBox,
        footer,
      );
      nameInput.focus();
    }

    async function previewPreset(preset) {
      const prepared = await ensurePrepared();
      if (!prepared) return;
      const body = CH.universal.applyPreset(preset, {
        model: prepared.model,
        text: prepared.transfer,
      });
      const chunks = CH.universal.chunkText(body, preset.limit);
      offerText(chunks[0]);
      setStatus(
        `${preset.name}: ${body.length.toLocaleString()} characters in ` +
          `${plural(chunks.length, 'message')} of up to ${preset.limit.toLocaleString()}. ` +
          'Review it below; nothing was sent.',
        'ok',
      );
    }

    async function ensurePrepared() {
      if (lastPrepared) return lastPrepared;
      if (busy || typeof options.onBundle !== 'function') return null;
      const chosen = handoffMessages();
      if (!chosen.length) {
        setStatus('Select at least one message under Review messages, or choose Whole chat.', 'error');
        reviewDetails.open = true;
        return null;
      }
      cancelRequested = false;
      setBusy(true, 'Preparing…');
      try {
        const result = await options.onBundle(chosen, bundleSettings('prepare'), ui);
        if (result && result.ok) {
          lastPrepared = result;
          return result;
        }
        setStatus((result && result.error) || 'Could not prepare the handoff.', 'error');
        return null;
      } catch (error) {
        setStatus(
          `Could not prepare the handoff: ${error && error.message ? error.message : error}`,
          'error',
        );
        return null;
      } finally {
        setBusy(false);
        progress.hidden = true;
      }
    }

    function setBusy(next, label) {
      busy = next;
      copyButton.disabled = next;
      saveButton.disabled = next;
      legacyCopy.disabled = next;
      legacyExport.disabled = next;
      select.disabled = next;
      zipButton.disabled = next;
      wsButton.disabled = next;
      copyButton.textContent = next ? label || 'Preparing…' : 'Copy handoff';
      copyButton.classList.toggle('is-busy', next);
    }

    async function copyHandoff() {
      if (busy) return;
      if (typeof options.onBundle !== 'function') {
        setStatus('The bundle module did not load — reload the extension.', 'error');
        return;
      }
            const chosen = handoffMessages();
      if (!chosen.length) {
        setStatus('Select at least one message under Review messages, or choose Whole chat.', 'error');
        reviewDetails.open = true;
        return;
      }

      // An edited preview is what the user wants to send, so Copy uses it.
      if (previewState.edited && previewText.value.trim()) {
        if (typeof options.onCopyText !== 'function') return;
        setBusy(true, 'Copying…');
        try {
          const result = await options.onCopyText(previewText.value.trim(), { quiet: true });
          setStatus(
            result && result.ok
              ? 'Copied the edited preview. Paste it into the other chat.'
              : (result && result.error) || 'The handoff could not be copied.',
            result && result.ok ? 'ok' : 'error',
          );
        } finally {
          setBusy(false);
          progress.hidden = true;
        }
        return;
      }

      cancelRequested = false;
      lastError = '';
      setBusy(true, 'Building…');
      setStatus('Preparing the handoff…', 'busy');
      try {
        const result = await options.onBundle(chosen, bundleSettings('transfer-copy'), ui);
        if (result && result.ok) {
          lastTransfer = result.transfer || '';
          const chunkCount = Number(result.chunkCount) || 1;
          if (chunkCount > 1) {
            // Part 1 is on the clipboard; keep the rest reachable without a
            // second capture.
            lastPrepared = result;
            showParts(result);
            exportDetails.open = true;
            setStatus(
              `Copied part 1 of ${chunkCount}. Send it, then copy parts 2–${chunkCount} under Transfer options — part 1 tells the AI how many to expect.`,
              'ok',
            );
          } else {
            setStatus('Copied. Open another AI chat and paste.', 'ok');
            const parts = result.parts || 1;
            if (parts > 1) {
              status.append(
                node(
                  'div',
                  'ch-panel-status-note',
                  `The full transcript is ${parts} numbered parts — download it under Transfer options if the next AI wants the earlier turns.`,
                ),
              );
            }
          }
        } else {
          lastTransfer = (result && result.transfer) || lastTransfer;
          lastError = (result && result.error) || 'The handoff could not be copied.';
          showCopyFailure(lastError);
        }
      } catch (error) {
        lastError = error && error.message ? error.message : String(error);
        showCopyFailure(lastError);
      } finally {
        setBusy(false);
        progress.hidden = true;
      }
    }

    function showCopyFailure(message) {
      const actions = [];
      if (lastTransfer) {
        actions.push({
          label: 'Select the handoff text',
          run: () => offerText(lastTransfer),
        });
        actions.push({
          label: 'Download HANDOFF.txt',
          run: () => download('HANDOFF.txt', lastTransfer, 'text/plain'),
        });
      }
      setStatus(`Copy failed: ${message}`, 'error', actions);
      if (lastTransfer) offerText(lastTransfer);
    }

    copyButton.addEventListener('click', copyHandoff);

    /* ----------------------------- Legacy copy / export ----------------------------- */

    async function runLegacy(kind) {
      if (busy) return;
      const chosen = handoffMessages();
      if (!chosen.length) {
        setStatus('Select at least one message under Review messages, or choose Whole chat.', 'error');
        reviewDetails.open = true;
        return;
      }
      const snapshot = { ...state };
      setBusy(true, kind === 'copy' ? 'Copying…' : 'Exporting…');
      try {
        const handler = kind === 'copy' ? options.onCopy : options.onExport;
        await handler(chosen, snapshot);
        setStatus(kind === 'copy' ? 'Copied as plain text.' : 'Saved as a file.', 'ok');
      } finally {
        setBusy(false);
      }
    }

    legacyCopy.addEventListener('click', () => runLegacy('copy'));
    legacyExport.addEventListener('click', () => runLegacy('export'));

    /* ----------------------------- Bundle downloads ----------------------------- */

    function setBundleBusy(next) {
      busy = next;
      zipButton.disabled = next;
      bundleLinks.querySelectorAll('button').forEach((item) => {
        item.disabled = next;
      });
      zipButton.textContent = next ? 'Building…' : 'Download Handoff ZIP';
      copyButton.disabled = next;
    }

    async function runBundle(mode) {
      if (busy) return;
      if (typeof options.onBundle !== 'function') {
        setStatus('The bundle module did not load — reload the extension.', 'error');
        return;
      }
      const chosen = handoffMessages();
      if (!chosen.length) {
        setStatus('Select at least one message under Review messages, or choose Whole chat.', 'error');
        reviewDetails.open = true;
        return;
      }
      cancelRequested = false;
      setBundleBusy(true);
      exportDetails.open = true;
      ui.progress(mode === 'zip' ? 'Preparing the bundle…' : 'Preparing…', 4);
      try {
        const result = await options.onBundle(chosen, bundleSettings(mode), ui);
        if (result && result.ok === false) {
          setStatus(result.error || 'That export failed.', 'error');
        } else if (mode === 'agent-copy') {
          setStatus('Agent brief copied. Paste it to the coding agent with the repo open.', 'ok');
        } else if (mode === 'json-copy') {
          setStatus('handoff.json copied — paste it into the workflow step.', 'ok');
        } else if (mode !== 'zip') {
          setStatus(
            mode === 'transcript-txt'
              ? 'Saved conversation.txt.'
              : `Saved ${result && result.name ? result.name : 'the file'}.`,
            'ok',
          );
        } else {
          setStatus('ZIP saved. Keep it for the complete archive.', 'ok');
        }
      } catch (error) {
        setStatus(`Export failed: ${error && error.message ? error.message : error}`, 'error');
      } finally {
        progress.hidden = true;
        setBundleBusy(false);
      }
    }

    zipButton.addEventListener('click', () => runBundle('zip'));
    cancelButton.addEventListener('click', () => {
      cancelRequested = true;
      progressLabel.textContent = 'Cancelling…';
    });

    wsButton.addEventListener('click', async () => {
      if (busy || typeof options.onPickWorkspace !== 'function') return;
      wsButton.disabled = true;
      wsStatus.textContent = 'Reading…';
      try {
        const picked = await options.onPickWorkspace();
        if (picked) {
          bundleState.workspace = picked.entries;
          bundleState.workspaceLabel = picked.label || '';
          projectState.folder = { entries: picked.entries, label: picked.label || 'selected folder' };
          projectState.plan = handoffPlan();
          wsStatus.textContent = picked.summary;
          wsStatus.dataset.state = 'ok';
          renderFileList();
          setStatus('Folder added: paths are verified and text files can be embedded.', 'ok');
        } else {
          wsStatus.textContent = bundleState.workspace ? 'Snapshot ready' : 'No snapshot';
        }
      } catch (error) {
        wsStatus.textContent = `Couldn't read that folder: ${error && error.message ? error.message : error}`;
        wsStatus.dataset.state = 'error';
      } finally {
        wsButton.disabled = false;
      }
    });

    /* ================================================================ *\
     * Save to project
     * ================================================================ */

    addFilesButton.addEventListener('click', () => {
      // The folder picker lives with the other transfer options; this is the
      // one-click way there.
      exportDetails.open = true;
      wsButton.click();
    });

    saveButton.addEventListener('click', () => {
      saveCard.hidden = !saveCard.hidden;
      if (!saveCard.hidden) {
        renderSaveList();
        newName.focus();
        newName.select();
      }
    });
    saveCancel.addEventListener('click', () => {
      saveCard.hidden = true;
    });

    function renderSaveList() {
      saveList.replaceChildren();
      const projects = projectState.db.projects || [];
      if (!projects.length) {
        saveList.append(node('div', 'ch-panel-empty', 'No project yet. Name one below.'));
        return;
      }
      for (const project of projects) {
        const row = button('', 'ch-project-pick');
        row.append(
          node('span', 'ch-project-pick-name', project.name),
          node(
            'span',
            'ch-project-pick-meta',
            `${plural(project.chats.length, 'chat')} · ${plural(
              project.chats.reduce((total, chat) => total + chat.turns.length, 0),
              'turn',
            )}`,
          ),
        );
        row.addEventListener('click', () => saveToProject(project.id));
        saveList.append(row);
      }
    }

    createButton.addEventListener('click', () => {
      const name = newName.value.trim();
      if (!name) {
        saveStatus.textContent = 'Give the project a name first.';
        newName.focus();
        return;
      }
      saveToProject('', name);
    });
    newName.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') createButton.click();
    });

    async function saveToProject(projectId, name) {
      if (!CH.projects) {
        saveStatus.textContent = 'The project module did not load — reload the extension.';
        return;
      }
      if (!messages.length) {
        saveStatus.textContent = 'There is no captured message to save.';
        return;
      }
      saveStatus.textContent = 'Saving…';
      try {
        const result = CH.projects.saveChat(projectState.db, {
          projectId,
          name,
          title: options.title || 'Conversation',
          site: options.site || options.label || '',
          url: options.url || (typeof location !== 'undefined' ? location.href : ''),
          messages,
          // The capture status travels with the chat, so a later resume can say
          // whether older turns may be missing.
          capture: options.capture || null,
          at: CH.projects.stamp(),
        });
        projectState.db = await CH.projects.save(result.db);
        projectState.project = CH.projects.findProject(projectState.db, result.project.id);
        renderContextLabel();
        const addedText = result.added.length
          ? `${plural(result.added.length, 'new turn')} added`
          : result.updated.length
            ? `${plural(result.updated.length, 'turn')} updated`
            : 'nothing new';
        saveStatus.replaceChildren();
        saveStatus.append(
          node(
            'div',
            'ch-save-ok',
            `${result.created ? 'Created' : 'Saved to'} “${result.project.name}” — ${addedText} · ` +
              `${plural(result.total, 'turn')} in this chat.`,
          ),
        );
        if (result.added.length || result.updated.length) {
          saveStatus.append(node('div', 'ch-save-detail', `Turns: ${[...result.added, ...result.updated].join(', ')}`));
        }
        const row = node('div', 'ch-row ch-row-tight');
        const open = button('Open project', 'ch-panel-secondary-btn');
        open.addEventListener('click', () => {
          saveCard.hidden = true;
          showProject(result.project.id);
        });
        row.append(open);
        if (result.suggestion && !result.suggestion.text) {
          row.append(node('span', 'ch-save-detail', 'No user message to suggest a task from.'));
        }
        saveStatus.append(row);
        renderSaveList();
        if (result.suggestion && result.suggestion.text) {
          projectState.suggestion = result.suggestion;
        }
      } catch (error) {
        saveStatus.textContent = `Could not save: ${error && error.message ? error.message : error}`;
      }
    }

    /* ================================================================ *\
     * Project view rendering
     * ================================================================ */

    function showView(view) {
      projectState.view = view;
      handoffView.hidden = view !== 'handoff';
      projectView.hidden = view !== 'project';
      root.scrollTop = 0;
    }

    async function showProject(projectId) {
      if (!CH.projects) return;
      let project = CH.projects.findProject(projectState.db, projectId);
      if (!project) {
        // The library may still be loading when the panel opens.
        projectState.db = await CH.projects.load();
        project = CH.projects.findProject(projectState.db, projectId);
      }
      if (!project) return;
      projectState.project = project;
      projectState.plan = null;
      projectState.confirmDelete = false;
      renderContextLabel();
      if (resumeState.projectId !== project.id) {
        resumeState.open = false;
        resumeState.model = null;
        resumeState.chunks = [];
        resumeState.taskOverride = '';
        resumeState.note = '';
        resumeState.embedPaths = [];
        resumeState.copied = 0;
        resumeState.replacements.clear();
        resumeState.projectId = project.id;
      }
      showView('project');
      renderProject();
      root.focus({ preventScroll: true });
    }

    function persist() {
      if (!CH.projects) return Promise.resolve();
      return CH.projects.save(projectState.db).then((db) => {
        projectState.db = db;
        if (projectState.project) {
          projectState.project = CH.projects.findProject(db, projectState.project.id);
        }
        renderSaveList();
        return db;
      });
    }

    function renderProject() {
      const project = projectState.project;
      projectBody.replaceChildren();
      if (!project) return;
      projectName.textContent = project.name;
      projectName.title = project.name;

      const task = project.task;

      /* ------------------------------ Task card ------------------------------ */

      const card = node('div', 'ch-task-card');
      card.append(node('div', 'ch-label', 'Current task'));
      const taskText = node('div', 'ch-task-text');
      const taskMeta = node('div', 'ch-task-meta');
      if (task) {
        taskText.textContent = task.text;
        taskMeta.textContent =
          [
            `pinned ${task.at || ''}`.trim(),
            task.chatTitle ? `from “${task.chatTitle}”` : 'typed here',
            task.turnId ? `turn ${task.turnId}` : '',
          ]
            .filter(Boolean)
            .join(' · ');
      } else {
        taskText.textContent = projectState.suggestion && projectState.suggestion.text
          ? projectState.suggestion.text
          : 'No task pinned yet. A project handoff leads with the task, so set one.';
        taskText.classList.add('ch-task-suggested');
        if (projectState.suggestion) {
          taskMeta.textContent = `Suggested from “${projectState.suggestion.chatTitle}” · turn ${projectState.suggestion.turnId} — confirm or edit it.`;
        } else {
          const suggestion = CH.projects ? CH.projects.suggestTask(project) : null;
          if (suggestion) {
            projectState.suggestion = suggestion;
            taskText.textContent = suggestion.text;
            taskText.classList.add('ch-task-suggested');
            taskMeta.textContent = `Suggested from “${suggestion.chatTitle}” · turn ${suggestion.turnId} — confirm or edit it.`;
          }
        }
      }
      card.append(taskText, taskMeta);

      const statusRow = node('div', 'ch-task-status');
      statusRow.setAttribute('role', 'group');
      statusRow.setAttribute('aria-label', 'Task status');
      for (const value of CH.projects ? CH.projects.TASK_STATUSES : ['active', 'done', 'superseded']) {
        const pill = button(value, 'ch-pill');
        pill.dataset.status = value;
        pill.setAttribute('aria-pressed', String(Boolean(task && task.status === value)));
        pill.disabled = !task;
        pill.addEventListener('click', async () => {
          if (!project.task) return;
          projectState.db = CH.projects.setTaskStatus(projectState.db, project.id, value).db;
          await persist();
          renderProject();
          projectStatus.textContent = `Task marked ${value}.`;
        });
        statusRow.append(pill);
      }
      card.append(statusRow);

      const taskActions = node('div', 'ch-row ch-row-tight');
      const editButton = button(task ? 'Edit task' : 'Type a task', 'ch-panel-secondary-btn');
      const pickButton = button('Set as current task', 'ch-panel-secondary-btn');
      taskActions.append(editButton, pickButton);
      if (!task && projectState.suggestion) {
        const useButton = button('Use suggested task', 'ch-panel-secondary-btn ch-panel-primary-small');
        useButton.addEventListener('click', async () => {
          const suggestion = projectState.suggestion;
          projectState.db = CH.projects.setTask(projectState.db, {
            projectId: project.id,
            text: suggestion.text,
            chatId: suggestion.chatId,
            chatTitle: suggestion.chatTitle,
            turnId: suggestion.turnId,
          }).db;
          projectState.suggestion = null;
          await persist();
          renderProject();
          projectStatus.textContent = 'Task pinned.';
        });
        taskActions.append(useButton);
      }
      card.append(taskActions);

      const editBox = node('div', 'ch-task-edit');
      editBox.hidden = true;
      const editArea = node('textarea', 'ch-panel-selecttext');
      editArea.rows = 3;
      editArea.value = task ? task.text : '';
      editArea.setAttribute('aria-label', 'Task text');
      const editRow = node('div', 'ch-row ch-row-tight');
      const editSave = button('Save task', 'ch-panel-secondary-btn ch-panel-primary-small');
      const editCancel = button('Cancel', 'ch-panel-link');
      editRow.append(editSave, editCancel);
      editBox.append(editArea, editRow);
      card.append(editBox);

      editButton.addEventListener('click', () => {
        editBox.hidden = !editBox.hidden;
        if (!editBox.hidden) {
          editArea.focus();
          editArea.select();
        }
      });
      editCancel.addEventListener('click', () => {
        editBox.hidden = true;
      });
      editSave.addEventListener('click', async () => {
        const text = editArea.value.trim();
        projectState.db = CH.projects.setTask(projectState.db, {
          projectId: project.id,
          text,
          chatId: task ? task.chatId : '',
          chatTitle: task ? task.chatTitle : '',
          turnId: task ? task.turnId : '',
          status: task ? task.status : 'active',
        }).db;
        projectState.suggestion = null;
        await persist();
        renderProject();
        projectStatus.textContent = text ? 'Task saved.' : 'Task cleared.';
      });

      const picker = node('div', 'ch-task-picker');
      picker.hidden = true;
      card.append(picker);
      pickButton.addEventListener('click', () => {
        picker.hidden = !picker.hidden;
        if (picker.hidden) return;
        picker.replaceChildren();
        const candidates = recentUserTurns(project, 10);
        if (!candidates.length) {
          picker.append(node('div', 'ch-panel-empty', 'No user message was saved in this project.'));
          return;
        }
        picker.append(node('div', 'ch-label', 'Pick the task from a saved message'));
        for (const item of candidates) {
          const row = button('', 'ch-task-candidate');
          row.append(
            node('span', 'ch-task-candidate-text', firstWords(item.turn.text, 90)),
            node('span', 'ch-task-candidate-meta', `“${item.chat.title}” · ${item.turn.id}`),
          );
          row.addEventListener('click', async () => {
            projectState.db = CH.projects.setTask(projectState.db, {
              projectId: project.id,
              text: item.turn.text,
              chatId: item.chat.id,
              chatTitle: item.chat.title,
              turnId: item.turn.id,
            }).db;
            projectState.suggestion = null;
            await persist();
            renderProject();
            projectStatus.textContent = 'Task pinned from that message.';
          });
          picker.append(row);
        }
      });

      projectBody.append(card);

      // Resume is the primary action inside a project: one click to a preview
      // of exactly what the next AI will receive.
      projectBody.append(buildResumeSection(project));

      // Two chats can point in different directions. Showing both is the only
      // honest way to let the pinned task settle it.
      const disagreements = conflictingSteps(project);
      if (disagreements.length) {
        const box = node('div', 'ch-disagree');
        box.append(node('div', 'ch-label', 'The saved chats disagree on the next step'));
        box.append(
          node(
            'div',
            'ch-panel-more-sub',
            'Each is quoted below with its chat and turn, so the pinned task decides — not the newest message.',
          ),
        );
        for (const item of disagreements) {
          const row = node('div', 'ch-disagree-item');
          row.append(
            node('div', 'ch-disagree-meta', `“${item.chat.title}” · ${item.turnId || 'last reply'}`),
            node('div', 'ch-disagree-text', item.text),
          );
          box.append(row);
        }
        projectBody.append(box);
      }

      /* ------------------------------ Timeline ------------------------------ */

      const timeline = node('div', 'ch-section');
      timeline.append(
        node('div', 'ch-section-title', `Saved chats (${project.chats.length})`),
        node('div', 'ch-panel-more-sub', 'Newest first. Saving the same chat again only adds what is new.'),
      );
      if (!project.chats.length) {
        timeline.append(node('div', 'ch-panel-empty', 'No chat saved in this project yet.'));
      }
      const chats = [...project.chats].sort((a, b) =>
        String(b.lastSavedAt).localeCompare(String(a.lastSavedAt)),
      );
      for (const chat of chats) {
        const item = node('div', 'ch-chat');
        const head = node('div', 'ch-chat-head');
        head.append(
          node('div', 'ch-chat-title', chat.title),
          node('span', 'ch-panel-badge ch-panel-badge-quiet', chat.site || 'chat'),
        );
        item.append(head);
        const saves = chat.saves ? chat.saves.length : 1;
        const lastSave = chat.saves && chat.saves[chat.saves.length - 1];
        const delta = CH.projects ? CH.projects.deltaSinceHandoff(project, chat.id) : null;
        item.append(
          node(
            'div',
            'ch-chat-meta',
            `${plural(chat.turns.length, 'turn')} · saved ${saves}×` +
              (lastSave && lastSave.added ? ` · last save added ${plural(lastSave.added, 'turn')}` : ' · last save added nothing') +
              (delta && delta.baseline && delta.newTurns ? ` · ${plural(delta.newTurns, 'turn')} since the last handoff` : ''),
          ),
        );
        item.append(node('div', 'ch-chat-meta ch-chat-time', `Last saved ${chat.lastSavedAt || '—'}`));
        const toggle = button('Show last turns', 'ch-panel-link');
        const preview = node('div', 'ch-chat-preview');
        preview.hidden = true;
        toggle.addEventListener('click', () => {
          preview.hidden = !preview.hidden;
          toggle.textContent = preview.hidden ? 'Show last turns' : 'Hide last turns';
          if (!preview.hidden && !preview.childElementCount) {
            for (const turn of (CH.projects ? CH.projects.sortTurns(chat.turns) : chat.turns).slice(-6)) {
              const line = node('div', 'ch-chat-turn');
              line.append(
                node('span', `ch-panel-src ${turn.role === 'user' ? 'ch-src-you' : 'ch-src-ai'}`, turn.role === 'user' ? 'YOU' : 'AI'),
                node('span', 'ch-panel-text', `${turn.id} · ${firstWords(turn.text, 110)}`),
              );
              preview.append(line);
            }
          }
        });
        item.append(toggle, preview);
        timeline.append(item);
      }
      projectBody.append(timeline);

      /* ------------------------------ Files ------------------------------ */

      const filesSection = node('div', 'ch-section');
      filesSection.append(
        node('div', 'ch-section-title', 'Files for the task'),
        node(
          'div',
          'ch-panel-more-sub',
          'Paths are matched against an optional project folder. A path is not the file.',
        ),
      );

      const folderRow = node('div', 'ch-panel-ws');
      const folderButton = button(
        projectState.folder ? 'Change folder…' : 'Choose project folder…',
        'ch-panel-ghost',
      );
      const folderStatus = node(
        'span',
        'ch-panel-ws-status',
        projectState.folder ? projectState.folder.label : 'Optional',
      );
      folderRow.append(folderButton, folderStatus);
      filesSection.append(folderRow);

      folderButton.addEventListener('click', async () => {
        if (typeof options.onPickWorkspace !== 'function') return;
        folderButton.disabled = true;
        folderStatus.textContent = 'Reading…';
        try {
          const picked = await options.onPickWorkspace();
          if (picked) {
            projectState.folder = { entries: picked.entries, label: picked.label || 'selected folder' };
            bundleState.workspace = picked.entries;
            bundleState.workspaceLabel = picked.label || '';
            await applyPlan(project);
            renderFileList();
          }
        } catch (error) {
          folderStatus.textContent = `Couldn't read that folder: ${error && error.message ? error.message : error}`;
          folderStatus.dataset.state = 'error';
        } finally {
          folderButton.disabled = false;
          renderProject();
        }
      });

      const plan = projectState.plan || buildPlan(project);
      const listBox = node('div', 'ch-file-list');
      if (!plan) {
        listBox.append(
          node('div', 'ch-panel-empty', 'Choose the project folder to verify which mentioned paths exist.'),
        );
        const mentions = CH.projects ? CH.projects.mentionsOf(task ? task.text : '') : [];
        if (mentions.length) {
          listBox.append(node('div', 'ch-label', 'Paths mentioned in the task'));
          for (const mention of mentions) listBox.append(node('div', 'ch-file-missing', mention));
        }
      } else {
        if (project.files.length) {
          listBox.append(node('div', 'ch-label', 'Included in the handoff'));
          for (const file of project.files) {
            const row = node('label', 'ch-file-row');
            const check = node('input');
            check.type = 'checkbox';
            check.checked = file.selected !== false;
            check.addEventListener('change', async () => {
              projectState.db = CH.projects.setFiles(
                projectState.db,
                project.id,
                project.files.map((entry) =>
                  entry.path === file.path ? { ...entry, selected: check.checked } : entry,
                ),
              ).db;
              await persist();
              renderProject();
            });
            row.append(check, node('code', 'ch-file-path', file.path));
            const dl = button('Download', 'ch-panel-link');
            dl.addEventListener('click', async (event) => {
              event.preventDefault();
              const entries = projectState.folder ? projectState.folder.entries : bundleState.workspace;
              if (!entries || typeof options.onFileDownload !== 'function') {
                projectStatus.textContent = 'Choose the project folder first so the file bytes can be read.';
                return;
              }
              try {
                await options.onFileDownload(entries, file.path);
              } catch (error) {
                projectStatus.textContent = `Could not save that file: ${error && error.message ? error.message : error}`;
              }
            });
            row.append(dl);
            listBox.append(row);
          }
        }
        for (const item of plan.planned) {
          if (item.status === 'confirmed') continue;
          if (item.status === 'ambiguous') {
            const row = node('div', 'ch-file-row ch-file-ambiguous');
            row.append(
              node('span', 'ch-file-path', `${item.mention} — ${plural(item.candidates.length, 'match', 'matches')}`),
            );
            for (const candidate of item.candidates) {
              const pick = button(candidate, 'ch-panel-link ch-file-candidate');
              pick.addEventListener('click', async () => {
                await addFile(project, candidate);
              });
              row.append(pick);
            }
            listBox.append(row);
          } else {
            listBox.append(
              node('div', 'ch-file-row ch-file-missing', `${item.mention} — not found in the folder`),
            );
          }
        }
        if (!plan.planned.length) {
          listBox.append(
            node('div', 'ch-panel-empty', 'No path is mentioned in the task or its supporting turns.'),
          );
        }
      }

      async function addFile(target, path) {
        const next = [
          ...target.files,
          { path, selected: true },
        ];
        projectState.db = CH.projects.setFiles(projectState.db, target.id, next).db;
        await persist();
        renderProject();
        projectStatus.textContent = `Added ${path}.`;
      }

      async function downloadSelected(paths) {
        if (typeof options.onFilesZip !== 'function') return;
        const entries = projectState.folder ? projectState.folder.entries : bundleState.workspace;
        if (!entries) {
          projectStatus.textContent = 'Choose the project folder first so the file bytes can be read.';
          return;
        }
        try {
          await options.onFilesZip(entries, paths, `${project.name.replace(/\s+/g, '-').toLowerCase()}-files.zip`);
          projectStatus.textContent = `Saved ${plural(paths.length, 'file')}.`;
        } catch (error) {
          projectStatus.textContent = `Could not save those files: ${error && error.message ? error.message : error}`;
        }
      }

      filesSection.append(listBox);

      const fileActions = node('div', 'ch-row ch-row-tight');
      const selectedPaths = CH.projects ? CH.projects.selectedFilePaths(project) : [];
      const smallZip = button(`Download selected ZIP (${selectedPaths.length})`, 'ch-panel-secondary-btn');
      smallZip.disabled = !selectedPaths.length || !projectState.folder;
      smallZip.addEventListener('click', () => downloadSelected(selectedPaths));
      const copyList = button('Copy path list', 'ch-panel-link');
      copyList.disabled = !selectedPaths.length;
      copyList.addEventListener('click', async () => {
        const text = selectedPaths.join('\n');
        if (typeof options.onCopyText === 'function') {
          const result = await options.onCopyText(text, { kind: 'paths', quiet: true });
          projectStatus.textContent = result && result.ok
            ? 'Path list copied — a coding agent with the repo can open them.'
            : 'Could not copy the path list.';
        }
      });
      fileActions.append(smallZip, copyList);
      filesSection.append(fileActions);
      filesSection.append(
        node(
          'div',
          'ch-panel-more-sub',
          'Browser-based AI chats cannot read these paths — attach the small ZIP or the files when they ask.',
        ),
      );
      projectBody.append(filesSection);

      /* ------------------------------ Project copy ------------------------------ */

      const copySection = node('div', 'ch-section');
      copySection.append(
        node('div', 'ch-section-title', 'Send this project'),
        node(
          'div',
          'ch-panel-more-sub',
          'One self-contained message. No ZIP, no setup, works in a chat that cannot read files.',
        ),
      );
      const copyRow = node('div', 'ch-panel-actions');
      const projectCopy = button('Copy project handoff', 'ch-panel-copy ch-panel-primary-small');
      const changesCopy = button('Copy what changed', 'ch-panel-secondary-btn');
      const changes = CH.projects ? CH.projects.changesSince(project) : { available: false };
      if (!changes.available) {
        changesCopy.disabled = true;
        changesCopy.title = 'Copy the project handoff first; this compares against it.';
      }
      copyRow.append(projectCopy, changesCopy);
      copySection.append(copyRow);

      projectCopy.addEventListener('click', () => copyProject('project'));
      changesCopy.addEventListener('click', () => copyProject('changes'));
      projectBody.append(copySection);

      /* ------------------------------ Backup / danger ------------------------------ */

      const backupRow = node('div', 'ch-section ch-row ch-row-tight');
      const backupButton = button('Back up', 'ch-panel-link');
      backupButton.addEventListener('click', () => {
        download(
          'carrymychat-projects.json',
          CH.projects.backup(projectState.db),
          'application/json',
        );
        projectStatus.textContent = 'Backup saved — import it on another machine.';
      });
      const importInput = node('input');
      importInput.type = 'file';
      importInput.accept = 'application/json,.json';
      importInput.hidden = true;
      importInput.addEventListener('change', async () => {
        const file = importInput.files && importInput.files[0];
        if (!file) return;
        const text = await file.text();
        const parsed = CH.projects.importJson(text);
        if (!parsed.ok) {
          projectStatus.textContent = parsed.error;
          return;
        }
        const merged = CH.projects.mergeDb(projectState.db, parsed.db);
        projectState.db = merged.db;
        await persist();
        renderProject();
        projectStatus.textContent = `Imported ${plural(merged.total, 'project')}.`;
      });
      const importButton = button('Import', 'ch-panel-link');
      importButton.addEventListener('click', () => importInput.click());
      const deleteButton = button('Delete project', 'ch-panel-link ch-danger');
      deleteButton.addEventListener('click', async () => {
        if (!projectState.confirmDelete) {
          projectState.confirmDelete = true;
          deleteButton.textContent = 'Click again to delete';
          return;
        }
        projectState.db = CH.projects.removeProject(projectState.db, project.id).db;
        await persist();
        projectState.project = null;
        showView('handoff');
        setStatus('Project deleted. Its chats are gone from this browser.', 'ok');
      });
      backupRow.append(backupButton, importButton, deleteButton, importInput);
      projectBody.append(backupRow);

      // Task pills reflect the current status.
      statusRow.querySelectorAll('.ch-pill').forEach((pill) => {
        pill.classList.toggle('is-active', Boolean(task && pill.dataset.status === task.status));
      });
    }

    /** Each chat's own stated next step, when they are not the same. */
    function conflictingSteps(project) {
      const found = [];
      for (const chat of project.chats) {
        const turns = CH.projects.sortTurns(chat.turns);
        const derived = CH.bundle.derive(turns, {});
        const text = String(derived.nextStep || '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        found.push({ chat, text, turnId: derived.latestAssistantTurn });
      }
      const distinct = new Set(found.map((item) => item.text.toLowerCase()));
      return distinct.size > 1 ? found : [];
    }

    function recentUserTurns(project, limit) {
      const out = [];
      for (const chat of [...project.chats].sort((a, b) =>
        String(b.lastSavedAt).localeCompare(String(a.lastSavedAt)),
      )) {
        const turns = CH.projects.sortTurns(chat.turns);
        for (let index = turns.length - 1; index >= 0; index -= 1) {
          if (turns[index].role === 'user' && String(turns[index].text || '').trim()) {
            out.push({ chat, turn: turns[index] });
            if (out.length >= limit) return out;
          }
        }
      }
      return out;
    }

    /**
     * Text used for path matching: the task, then the turns around it.
     *
     * The next step is usually an assistant reply ("patch src/clipper.py"), so
     * both roles count as supporting context, not only the user's messages.
     */
    function mentionText(project) {
      const parts = [];
      if (project.task) parts.push(project.task.text);
      const newest = [...project.chats].sort((a, b) =>
        String(b.lastSavedAt).localeCompare(String(a.lastSavedAt)),
      )[0];
      if (newest) {
        for (const turn of CH.projects.sortTurns(newest.turns).slice(-6)) {
          if (String(turn.text || '').trim()) parts.push(turn.text);
        }
      }
      for (const item of recentUserTurns(project, 3)) parts.push(item.turn.text);
      return parts.join('\n');
    }

    /** Path matching for the handoff view, where there may be no saved project. */
    function handoffPlan() {
      if (!projectState.folder || !CH.projects) return null;
      const task = messages.find((message) => message.role === 'user');
      const text = [options.title || '', task ? task.text : '']
        .concat(messages.slice(-4).map((message) => message.text))
        .join('\n');
      return CH.projects.planFiles({
        text,
        folder: projectState.folder.label,
        entries: projectState.folder.entries,
      });
    }

    function buildPlan(project) {
      // Without a folder there is nothing to verify against, and every path
      // would look "missing". The view lists the mentions unverified instead.
      if (!CH.projects || !projectState.folder) return null;
      return CH.projects.planFiles({
        text: mentionText(project),
        folder: projectState.folder.label,
        entries: projectState.folder.entries,
      });
    }

    async function applyPlan(project) {
      const plan = buildPlan(project);
      projectState.plan = plan;
      if (!plan) return;
      // Confirmed matches become the default selection; manual choices survive.
      const existing = new Map(project.files.map((file) => [file.path, file]));
      const files = [
        ...plan.confirmed.map((path) => ({
          path,
          selected: existing.has(path) ? existing.get(path).selected !== false : true,
        })),
        ...project.files.filter((file) => !plan.confirmed.includes(file.path)),
      ];
      projectState.db = CH.projects.setFiles(projectState.db, project.id, files).db;
      await persist();
    }

    /* ================================================================ *\
     * Resume project
     * ================================================================ */

    function projectTurns(project) {
      const sources = CH.universal ? CH.universal.sourcesFromProject(project) : [];
      const messages = [];
      for (const source of sources) for (const turn of source.turns) messages.push(turn);
      return { sources, messages };
    }

    /** Everything content.js needs to build any resume document. */
    function resumeSettings(mode) {
      const project = projectState.project;
      const { sources, messages: turns } = projectTurns(project);
      return {
        mode,
        project: {
          ...project,
          folder: projectState.folder ? projectState.folder.label : '',
          selectedPaths: CH.projects ? CH.projects.selectedFilePaths(project) : [],
        },
        sources,
        messages: turns,
        history: turns,
        folderLabel: projectState.folder ? projectState.folder.label : '',
        embedPaths: resumeState.embedPaths,
        note: resumeState.note,
        taskOverride: resumeState.taskOverride,
        messageLimit: bundleState.messageLimit,
        redact: bundleState.redact,
        fullSnapshot: resumeState.fullSnapshot,
        replacements: [...resumeState.replacements.values()],
      };
    }

    async function prepareResume() {
      if (!CH.resume) {
        resumeState.error = 'The resume module did not load — reload the extension.';
        return;
      }
      if (typeof options.onBundle !== 'function') {
        resumeState.error = 'Reload the extension to build a checkpoint.';
        return;
      }
      resumeState.preparing = true;
      resumeState.error = '';
      try {
        const result = await options.onBundle([], resumeSettings('resume-prepare'), { progress: () => {} });
        if (!result || !result.ok) {
          resumeState.error = (result && result.error) || 'The checkpoint could not be built.';
          return;
        }
        resumeState.model = result.model;
        resumeState.chunks = result.chunks || [];
        resumeState.checkpoint = result.checkpoint || '';
        resumeState.manifest = result.manifest || null;
        resumeState.agent = result.agent || '';
        resumeState.copied = 0;
      } catch (error) {
        resumeState.error = error && error.message ? error.message : 'The checkpoint could not be built.';
      } finally {
        resumeState.preparing = false;
      }
    }

    async function runResumeAction(mode, optionsUsed) {
      if (typeof options.onBundle !== 'function') return;
      projectStatus.dataset.state = '';
      projectStatus.textContent = mode === 'resume-zip' ? 'Collecting the archive…' : 'Working…';
      const result = await options.onBundle([], resumeSettings(mode), {
        progress: (label) => {
          projectStatus.textContent = label;
        },
      });
      if (!result || !result.ok) {
        projectStatus.dataset.state = 'error';
        projectStatus.textContent = `Couldn't finish that: ${(result && result.error) || 'unknown error'}.`;
        return;
      }
      if (mode === 'resume-brief') {
        resumeState.chunks = result.chunks && result.chunks.length ? result.chunks : resumeState.chunks;
        resumeState.model = result.model || resumeState.model;
        resumeState.copied = 1;
        const total = result.chunkCount || resumeState.chunks.length || 1;
        projectStatus.dataset.state = 'ok';
        projectStatus.textContent =
          total > 1
            ? `Copied part 1 of ${total}. Send it, then copy part 2 below — part 1 says how many to expect.`
            : 'Resume brief copied. Paste it into a new chat, then attach the files marked “can attach”.';
        renderProject();
        return;
      }
      projectStatus.dataset.state = 'ok';
      const messages = {
        'resume-agent': 'Coding-agent brief copied. It tells the agent to inspect its checkout first.',
        'resume-agent-file': 'AGENT_BRIEF.md saved.',
        'resume-checkpoint': 'RESUME.md saved.',
        'resume-brief-file': 'RESUME.txt saved — the same text as the copied brief.',
        'resume-manifest': 'resume-manifest.json saved.',
        'resume-json': 'handoff.json saved, with the resume checkpoint inside.',
        'resume-transcript': 'conversation.txt saved.',
        'resume-zip': `Archive saved${result.name ? ` as ${result.name}` : ''}. The copied brief works without it.`,
      };
      projectStatus.textContent = messages[mode] || 'Done.';
    }

    async function copyResumePart(index) {
      const chunk = resumeState.chunks[index];
      if (!chunk) return;
      const result = await options.onCopyText(chunk, { kind: 'resume', quiet: true });
      if (!result || !result.ok) {
        projectStatus.dataset.state = 'error';
        projectStatus.textContent = 'Copy failed — open Transfer options and use “Prepare numbered parts”.';
        return;
      }
      resumeState.copied = index + 1;
      const total = resumeState.chunks.length;
      projectStatus.dataset.state = 'ok';
      projectStatus.textContent =
        resumeState.copied >= total
          ? `Copied part ${total} of ${total}. The receiving AI now has the whole checkpoint.`
          : `Copied part ${resumeState.copied} of ${total}. Next: part ${resumeState.copied + 1}.`;
      renderProject();
    }

    function resumeFact(label, value, meta) {
      const row = node('div', 'ch-resume-fact');
      row.append(node('span', 'ch-resume-label', label));
      row.append(node('span', 'ch-resume-value', value || '—'));
      if (meta) row.append(node('span', 'ch-resume-meta', meta));
      return row;
    }

    function renderResumePreview(project) {
      const box = node('div', 'ch-resume-body');
      if (resumeState.preparing) {
        box.append(node('div', 'ch-panel-empty', 'Building the checkpoint from the saved chats…'));
        return box;
      }
      if (resumeState.error) {
        box.append(node('div', 'ch-panel-empty', resumeState.error));
        return box;
      }
      const model = resumeState.model;
      if (!model) {
        box.append(node('div', 'ch-panel-empty', 'No checkpoint yet.'));
        return box;
      }

      /* ---- the task, with a correction that does not touch the pin ---- */

      const taskBox = node('div', 'ch-resume-task');
      taskBox.append(node('div', 'ch-label', 'Task the next AI will pick up'));
      const taskArea = node('textarea', 'ch-panel-selecttext');
      taskArea.rows = 3;
      taskArea.value = resumeState.taskOverride || model.task.text;
      taskArea.setAttribute('aria-label', 'Task for this resume');
      const taskMeta = node('div', 'ch-resume-meta');
      taskMeta.textContent =
        (model.task.corrected
          ? 'corrected for this resume'
          : model.task.pinned
            ? `pinned${model.task.chat ? ` from “${model.task.chat}”` : ''}${model.task.turnId ? ` · turn ${model.task.turnId}` : ''}`
            : `latest request${model.task.chat ? ` in “${model.task.chat}”` : ''}${model.task.turnId ? ` · turn ${model.task.turnId}` : ''}`) +
        (model.superseded.length ? ` · ${plural(model.superseded.length, 'older request')} kept as history` : '');
      const taskRow = node('div', 'ch-row ch-row-tight');
      const useTask = button('Use for this resume', 'ch-panel-secondary-btn ch-panel-primary-small');
      useTask.addEventListener('click', async () => {
        resumeState.taskOverride = taskArea.value.trim();
        await prepareResume();
        renderProject();
        projectStatus.textContent = resumeState.taskOverride
          ? 'Checkpoint rebuilt with the corrected task. The pinned task was not changed.'
          : 'Correction cleared — the pinned task is used again.';
      });
      const pinTask = button(model.task.pinned ? 'Update pinned task' : 'Pin as project task', 'ch-panel-link');
      pinTask.addEventListener('click', async () => {
        const text = taskArea.value.trim();
        if (!text) return;
        projectState.db = CH.projects.setTask(projectState.db, {
          projectId: project.id,
          text,
          chatId: model.task.chat ? project.chats.find((chat) => chat.title === model.task.chat)?.id || '' : '',
          chatTitle: model.task.chat || '',
          turnId: model.task.turnId || '',
          status: model.task.status || 'active',
        }).db;
        resumeState.taskOverride = '';
        projectState.suggestion = null;
        await persist();
        await prepareResume();
        renderProject();
        projectStatus.textContent = 'Pinned task updated; recapturing this chat will not replace it.';
      });
      const resetTask = button('Reset', 'ch-panel-link');
      resetTask.addEventListener('click', async () => {
        resumeState.taskOverride = '';
        await prepareResume();
        renderProject();
        projectStatus.textContent = 'Using the pinned task again.';
      });
      taskRow.append(useTask, pinTask, resetTask);
      taskBox.append(taskArea, taskMeta, taskRow);
      box.append(taskBox);

      /* ---- a note that travels with the checkpoint ---- */

      const noteBox = node('div', 'ch-resume-note');
      const noteInput = node('input', 'ch-panel-input ch-panel-input-wide');
      noteInput.type = 'text';
      noteInput.placeholder = 'Note for the next AI (optional)';
      noteInput.value = resumeState.note;
      noteInput.setAttribute('aria-label', 'Note for the next AI');
      noteInput.addEventListener('change', () => {
        resumeState.note = noteInput.value.trim();
      });
      noteBox.append(noteInput);
      box.append(noteBox);

      /* ---- what is known about the work ---- */

      const facts = node('div', 'ch-resume-facts');
      facts.append(
        resumeFact(
          'Last result',
          model.lastResult.text || 'No reply was captured.',
          model.lastResult.turnId ? `turn ${model.lastResult.turnId}` : '',
        ),
      );
      if (model.unfinished.length) {
        facts.append(
          resumeFact(
            'Unfinished',
            model.unfinished.map((item) => item.text).join(' · '),
            model.unfinished.map((item) => item.turnId).filter(Boolean).slice(0, 3).join(', '),
          ),
        );
      }
      if (model.blocker) {
        facts.append(resumeFact('Blocker', model.blocker.text, model.blocker.turnId ? `turn ${model.blocker.turnId}` : model.blocker.origin));
      }
      facts.append(resumeFact('Next step', model.nextStep.text, model.nextStep.turnId ? `turn ${model.nextStep.turnId}` : model.nextStep.origin));
      facts.append(
        resumeFact(
          'Commands',
          `start: ${model.commands.start || 'unknown'} · test: ${model.commands.test || 'unknown'}`,
          model.commands.known ? 'found in the project or the old chat' : 'not known — the agent must discover them',
        ),
      );
      facts.append(resumeFact('First check', model.commands.firstCheck));
      box.append(facts);

      const captureLine = node('div', 'ch-resume-capture');
      captureLine.append(
        node(
          'span',
          `ch-file-badge ${model.capture.status === 'complete' ? 'ch-badge-embedded' : 'ch-badge-unavailable'}`,
          model.capture.status === 'complete' ? 'capture complete' : 'capture partial',
        ),
      );
      captureLine.append(
        node(
          'span',
          'ch-panel-more-sub',
          `${plural(model.capture.total, 'message')} · ${model.capture.user} user · ` +
            `${plural(model.capture.assistant, 'AI reply', 'AI replies')}` +
            (model.capture.status === 'complete'
              ? ' · the start of the chat was reached'
              : ' · older messages may be missing') +
            (model.capture.importedTurns ? ` · ${plural(model.capture.importedTurns, 'turn')} imported by hand` : ''),
        ),
      );
      box.append(captureLine);

      if (model.evidence.length) {
        const evidence = node('div', 'ch-resume-evidence');
        evidence.append(node('div', 'ch-label', 'Changes claimed by the old AI'));
        for (const item of model.evidence) {
          const line = node('div', 'ch-resume-evidence-row');
          line.append(node('span', `ch-file-badge ch-badge-${item.kind === 'verified' ? 'embedded' : item.kind === 'confirmed' ? 'attach' : 'available'}`, CH.resume.EVIDENCE_LABELS[item.kind] || item.kind));
          line.append(node('span', 'ch-resume-value', item.text));
          line.append(node('span', 'ch-resume-meta', `[${item.turnId}]${item.note ? ` ${item.note}` : ''}`));
          evidence.append(line);
        }
        box.append(evidence);
      }

      if (model.superseded.length) {
        const other = node('div', 'ch-resume-superseded');
        other.append(node('div', 'ch-label', 'Older requests — not the task'));
        for (const item of model.superseded) {
          other.append(
            node('div', 'ch-resume-value', `“${item.text}” — “${item.chat}” · ${item.turnId} · ${item.status}`),
          );
        }
        box.append(other);
      }

      /* ---- three file sources ---- */

      const filesBox = node('div', 'ch-resume-files');
      filesBox.append(
        node('div', 'ch-label', 'Files — from the folder, the chat and the messages'),
        node(
          'div',
          'ch-panel-more-sub',
          'A path is not the file. “text embedded” is readable in the brief; “can attach” needs the original bytes; “repo path only” exists in the checkout; “not scanned” was left alone because it is binary or an archive.',
        ),
      );
      const groups = [
        ['Workspace', model.files.filter((row) => row.source === 'workspace')],
        ['From the old chat', model.files.filter((row) => row.source === 'attachment')],
        ['Code and patches in the messages', model.files.filter((row) => row.source === 'code')],
      ];
      for (const [label, rows] of groups) {
        if (!rows.length) continue;
        filesBox.append(node('div', 'ch-resume-group', label));
        for (const row of rows) {
          const line = node('div', 'ch-file-row ch-resume-file');
          line.append(
            node('span', `ch-file-badge ch-badge-${row.status}`, (CH.resume.STATUS_LABELS[row.status] || row.status)),
          );
          line.append(node('code', 'ch-file-path', row.path || row.name));
          if (row.reason) line.append(node('span', 'ch-panel-more-sub', row.reason));
          if (row.turnId) line.append(node('span', 'ch-resume-meta', `turn ${row.turnId}${row.version > 1 ? ` · v${row.version}` : ''}`));

          if (row.source === 'workspace' && row.embeddable && (row.status === 'path' || row.status === 'embedded')) {
            const embedLabel = node('label', 'ch-embed-toggle');
            const check = node('input');
            check.type = 'checkbox';
            check.checked = resumeState.embedPaths.includes(row.path);
            check.addEventListener('change', async () => {
              const at = resumeState.embedPaths.indexOf(row.path);
              if (check.checked && at < 0) {
                const max = CH.universal ? CH.universal.LIMITS.embedFiles : 6;
                if (resumeState.embedPaths.length >= max) {
                  check.checked = false;
                  projectStatus.dataset.state = 'error';
                  projectStatus.textContent = `Embed at most ${max} files. Use the archive for the rest.`;
                  return;
                }
                resumeState.embedPaths.push(row.path);
              } else if (!check.checked && at >= 0) resumeState.embedPaths.splice(at, 1);
              await prepareResume();
              renderProject();
            });
            embedLabel.append(check, node('span', null, 'embed text'));
            line.append(embedLabel);
          }

          if (row.source === 'workspace' && (row.status === 'path' || row.status === 'embedded')) {
            const preview = button('Preview', 'ch-panel-link');
            const holder = node('div', 'ch-file-preview-holder');
            holder.hidden = true;
            preview.addEventListener('click', async () => {
              holder.hidden = !holder.hidden;
              if (holder.hidden || holder.childElementCount) return;
              if (typeof options.onReadFileText !== 'function') return;
              holder.append(node('div', 'ch-panel-more-sub', 'Reading…'));
              const read = await options.onReadFileText([row.path]);
              holder.replaceChildren();
              const file = read && read.files && read.files[0];
              holder.append(
                file
                  ? node('pre', 'ch-file-preview', `${file.path} — ${file.text.length.toLocaleString()} characters\n\n${file.text.slice(0, 800)}`)
                  : node('div', 'ch-panel-more-sub', (read && read.skipped && read.skipped[0] && read.skipped[0].reason) || 'That file could not be read.'),
              );
            });
            const dl = button('Download', 'ch-panel-link');
            dl.addEventListener('click', async () => {
              const entries = projectState.folder ? projectState.folder.entries : bundleState.workspace;
              if (!entries || typeof options.onFileDownload !== 'function') {
                projectStatus.textContent = 'Choose the project folder first so the bytes can be read.';
                return;
              }
              try {
                await options.onFileDownload(entries, row.path);
              } catch (error) {
                projectStatus.textContent = `Could not save that file: ${error && error.message ? error.message : error}`;
              }
            });
            line.append(preview, dl, holder);
          }

          if (row.source === 'attachment' && row.status === 'attach' && row.origin) {
            const dl = button('Download', 'ch-panel-link');
            dl.addEventListener('click', async () => {
              try {
                await options.onDownloadAttachment({ name: row.name, url: row.origin });
                projectStatus.textContent = `Saved ${row.name}. Attach it to the new chat, or use the resume archive.`;
              } catch (error) {
                projectStatus.textContent = `Could not download ${row.name}: ${error && error.message ? error.message : error}`;
              }
            });
            line.append(dl);
          }

          if (row.source === 'attachment' && row.status === 'unavailable') {
            const replace = button('Replace with a file…', 'ch-panel-link');
            const picker = node('input');
            picker.type = 'file';
            picker.hidden = true;
            picker.addEventListener('change', async () => {
              const file = picker.files && picker.files[0];
              if (!file) return;
              const bytes = new Uint8Array(await file.arrayBuffer());
              resumeState.replacements.set(row.name, { name: row.name || file.name, bytes });
              await prepareResume();
              renderProject();
              projectStatus.textContent = `${row.name} replaced by ${file.name} — it is now part of the resume archive.`;
            });
            replace.addEventListener('click', () => picker.click());
            line.append(replace, picker);
          }

          if (row.source === 'code') {
            line.append(node('span', 'ch-resume-meta', row.historical ? 'historical — differs from your file' : 'kept in the archive under code/'));
          }
          filesBox.append(line);
        }
      }
      if (model.plan && model.plan.confirmed.length) {
        const suggested = node('div', 'ch-resume-suggest');
        suggested.append(node('div', 'ch-label', 'Suggested from the task — matched in your folder'));
        const selectedNow = new Set(CH.projects.selectedFilePaths(project));
        for (const path of model.plan.confirmed) {
          const chip = node('span', 'ch-resume-chip');
          chip.append(node('code', 'ch-file-path', path));
          if (selectedNow.has(path)) chip.append(node('span', 'ch-resume-meta', 'included'));
          else {
            const add = button('Add', 'ch-panel-link');
            add.addEventListener('click', async () => {
              projectState.db = CH.projects.setFiles(projectState.db, project.id, [
                ...project.files,
                { path, selected: true },
              ]).db;
              await persist();
              await prepareResume();
              renderProject();
              projectStatus.textContent = `Added ${path} to this resume.`;
            });
            chip.append(add);
          }
          suggested.append(chip);
        }
        filesBox.append(suggested);
      }

      const counts = model.fileCounts || {};
      filesBox.append(
        node(
          'div',
          'ch-panel-more-sub',
          `${plural(counts.embedded || 0, 'file')} embedded · ${plural(counts.attach || 0, 'file')} can attach · ` +
            `${plural(counts.path || 0, 'file')} repo path only · ${plural(counts.archive || 0, 'file')} archive only · ` +
            `${plural(counts.unavailable || 0, 'file')} unavailable · ${plural(counts.unscanned || 0, 'file')} not scanned`,
        ),
      );
      box.append(filesBox);

      /* ---- three ways to continue ---- */

      const dest = node('div', 'ch-resume-dest');
      dest.append(node('div', 'ch-label', 'Continue in'));
      const destGroup = node('div', 'ch-panel-scope ch-panel-dest');
      destGroup.setAttribute('role', 'radiogroup');
      destGroup.setAttribute('aria-label', 'Where the resume is going');
      const destPanels = {};
      for (const [key, label, hint] of [
        ['chat', 'Browser AI or bot', 'one self-contained brief'],
        ['agent', 'Coding agent with my repo', 'AGENT_BRIEF.md + paths'],
        ['archive', 'Full archive', 'ZIP with files and transcript'],
      ]) {
        const wrapLabel = node('label', 'ch-scope-option');
        const input = node('input');
        input.type = 'radio';
        input.name = 'ch-resume-dest';
        input.value = key;
        input.checked = resumeState.destination === key;
        input.addEventListener('change', () => {
          if (!input.checked) return;
          resumeState.destination = key;
          for (const [name, panel] of Object.entries(destPanels)) panel.hidden = name !== key;
        });
        wrapLabel.append(input, node('span', 'ch-scope-text', label), node('span', 'ch-scope-hint', hint));
        destGroup.append(wrapLabel);
        destPanels[key] = node('div', 'ch-panel-dest-body');
        destPanels[key].hidden = resumeState.destination !== key;
      }
      dest.append(destGroup);

      const chatPanel = destPanels.chat;
      const chatRow = node('div', 'ch-panel-actions ch-panel-actions-tight');
      const copyBrief = button(
        resumeState.copied ? `Copy part ${resumeState.copied} of ${resumeState.chunks.length} again` : 'Copy resume brief',
        'ch-panel-copy ch-panel-primary-small',
      );
      copyBrief.addEventListener('click', () => runResumeAction('resume-brief'));
      const txt = button('Download RESUME.txt', 'ch-panel-secondary-btn');
      txt.addEventListener('click', () => runResumeAction('resume-brief-file'));
      const transcript = button('Download full transcript', 'ch-panel-secondary-btn');
      transcript.addEventListener('click', () => runResumeAction('resume-transcript'));
      chatRow.append(copyBrief, txt, transcript);
      chatPanel.append(
        chatRow,
        node(
          'div',
          'ch-panel-more-sub',
          `One self-contained message${resumeState.chunks.length > 1 ? `, copied in ${resumeState.chunks.length} parts` : ''}. ` +
            'Send it first, then attach the files marked “can attach”. The transcript is separate so the first paste stays readable.',
        ),
      );
      if (resumeState.chunks.length > 1) {
        const partsRow = node('div', 'ch-row ch-row-tight ch-resume-parts');
        resumeState.chunks.forEach((chunk, index) => {
          const part = button(
            `Copy part ${index + 1} of ${resumeState.chunks.length}`,
            index === resumeState.copied ? 'ch-panel-secondary-btn ch-panel-primary-small' : 'ch-panel-secondary-btn',
          );
          part.addEventListener('click', () => copyResumePart(index));
          partsRow.append(part);
        });
        chatPanel.append(partsRow);
      }
      const attachRows = model.files.filter((row) => row.status === 'attach');
      if (attachRows.length) {
        const attach = node('div', 'ch-resume-attach');
        attach.append(node('div', 'ch-label', 'Attach these after the brief'));
        for (const row of attachRows) {
          const line = node('div', 'ch-resume-file');
          line.append(node('code', 'ch-file-path', row.name));
          if (row.turnId) line.append(node('span', 'ch-resume-meta', `turn ${row.turnId}`));
          attach.append(line);
        }
        chatPanel.append(attach);
      }

      const agentPanel = destPanels.agent;
      const agentRow = node('div', 'ch-panel-actions ch-panel-actions-tight');
      const copyAgent = button('Copy AGENT_BRIEF.md', 'ch-panel-secondary-btn ch-panel-primary-small');
      copyAgent.addEventListener('click', () => runResumeAction('resume-agent'));
      const saveAgent = button('Download AGENT_BRIEF.md', 'ch-panel-secondary-btn');
      saveAgent.addEventListener('click', () => runResumeAction('resume-agent-file'));
      agentRow.append(copyAgent, saveAgent);
      agentPanel.append(
        agentRow,
        node(
          'div',
          'ch-panel-more-sub',
          'For an agent with the checkout open. It leads with the task, the commands, the verified repo-relative paths and the first check; it tells the agent to inspect its checkout before editing and to use the transcript as evidence, not as a description of the code.',
        ),
      );

      const archivePanel = destPanels.archive;
      const snapshotLabel = node('label', 'ch-panel-check-line');
      const snapshotCheck = node('input');
      snapshotCheck.type = 'checkbox';
      snapshotCheck.checked = resumeState.fullSnapshot;
      snapshotCheck.addEventListener('change', () => {
        resumeState.fullSnapshot = snapshotCheck.checked;
      });
      snapshotLabel.append(snapshotCheck, node('span', null, 'Include the whole folder snapshot (optional, larger)'));
      const archiveRow = node('div', 'ch-panel-actions ch-panel-actions-tight');
      const zip = button('Download resume archive', 'ch-panel-secondary-btn ch-panel-primary-small');
      zip.addEventListener('click', () => runResumeAction('resume-zip'));
      const manifestButton = button('Download file list', 'ch-panel-secondary-btn');
      manifestButton.title = 'resume-manifest.json — every file, its source, size and status';
      manifestButton.addEventListener('click', () => runResumeAction('resume-manifest'));
      const jsonButton = button('Download handoff.json', 'ch-panel-secondary-btn');
      jsonButton.addEventListener('click', () => runResumeAction('resume-json'));
      const checkpointButton = button('Download RESUME.md', 'ch-panel-secondary-btn');
      checkpointButton.addEventListener('click', () => runResumeAction('resume-checkpoint'));
      archiveRow.append(zip, checkpointButton, manifestButton, jsonButton);
      archivePanel.append(
        archiveRow,
        snapshotLabel,
        node(
          'div',
          'ch-panel-more-sub',
          'The archive holds RESUME.md, RESUME.txt, AGENT_BRIEF.md, the full conversation, original attachments, extracted code and the selected files, plus a manifest that says where each file came from and whether it is historical.',
        ),
      );

      dest.append(destPanels.chat, destPanels.agent, destPanels.archive);
      box.append(dest);

      const previewToggle = node('details', 'ch-panel-more');
      const previewSummary = node('summary', 'ch-panel-more-summary');
      previewSummary.append(
        node('span', 'ch-panel-more-title', 'Preview the exact brief'),
        node('span', 'ch-panel-more-sub', `${resumeState.chunks.length} part(s)`),
      );
      const area = node('textarea', 'ch-panel-selecttext ch-resume-preview');
      area.readOnly = true;
      area.rows = 8;
      area.value = resumeState.chunks[0] || '';
      previewToggle.append(previewSummary, area);
      box.append(previewToggle);

      return box;
    }

    /** One prominent entry point, then the preview with all of its choices. */
    function buildResumeSection(project) {
      const section = node('div', 'ch-section ch-resume');
      const head = node('div', 'ch-resume-head');
      head.append(
        node('div', 'ch-section-title', 'Resume project'),
        node(
          'div',
          'ch-panel-more-sub',
          'Pick up the last unfinished task with the conversation, the real files and the state of the work. Everything is built here, in this browser.',
        ),
      );
      const toggle = button(
        resumeState.open ? 'Hide checkpoint preview' : 'Resume project',
        resumeState.open ? 'ch-panel-secondary-btn' : 'ch-panel-copy ch-panel-primary-small ch-resume-open',
      );
      toggle.setAttribute('aria-expanded', String(resumeState.open));
      toggle.addEventListener('click', async () => {
        resumeState.open = !resumeState.open;
        resumeState.projectId = project.id;
        if (resumeState.open) {
          await prepareResume();
        }
        renderProject();
        if (resumeState.open) section.scrollIntoView({ block: 'nearest' });
      });
      head.append(toggle);
      section.append(head);
      if (resumeState.open) section.append(renderResumePreview(project));
      return section;
    }

    async function copyProject(kind) {
      const project = projectState.project;
      if (!project || !CH.projects || !CH.bundle) return;
      const plan = projectState.plan || buildPlan(project);
      const selected = CH.projects.selectedFilePaths(project);
      const files = plan ? { ...plan, selected } : { selected, folder: '' };
      const suggestion = project.task ? null : CH.projects.suggestTask(project);
      let transfer;
      if (kind === 'changes') {
        transfer = CH.bundle.projectTransfer({
          kind: 'changes',
          project,
          changes: CH.projects.changesSince(project),
          files,
          suggestion,
          redact: bundleState.redact,
          workspace: bundleState.workspace
            ? { included: true, source: bundleState.workspaceLabel, files: bundleState.workspace }
            : { included: false },
        });
      } else if (CH.universal) {
        // Same universal shape as a chat handoff: pinned task first, then the
        // chats it came from, with every excerpt carrying its chat and turn id.
        let embedded = { files: [], skipped: [] };
        if (typeof options.onReadFileText === 'function' && bundleState.embedPaths.length) {
          try {
            embedded = await options.onReadFileText(bundleState.embedPaths);
          } catch {
            embedded = { files: [], skipped: [] };
          }
        }
        const built = CH.universal.message({
          title: project.name,
          label: 'Project',
          capturedAt: CH.projects.stamp(),
          sources: CH.universal.sourcesFromProject(project),
          project: {
            ...(project.task ? { task: project.task } : {}),
            name: project.name,
            path: projectState.folder ? projectState.folder.label : '',
            start: bundleState.project.start,
            test: bundleState.project.test,
            url: bundleState.project.url,
            error: bundleState.project.error,
          },
          files: {
            embedded: embedded.files,
            paths: selected,
            unavailable: embedded.skipped,
          },
          limit: bundleState.messageLimit,
          redact: bundleState.redact,
        });
        transfer = { kind: 'project', text: built.text };
        lastPrepared = null;
      } else {
        transfer = CH.bundle.projectTransfer({
          kind: 'project',
          project,
          files,
          suggestion,
          redact: bundleState.redact,
          workspace: bundleState.workspace
            ? { included: true, source: bundleState.workspaceLabel, files: bundleState.workspace }
            : { included: false },
        });
      }

      if (!transfer.text) {
        projectStatus.textContent = 'Nothing to copy yet.';
        return;
      }
      const result =
        typeof options.onCopyText === 'function'
          ? await options.onCopyText(transfer.text, { kind: transfer.kind })
          : { ok: false };
      if (!result || !result.ok) {
        projectStatus.replaceChildren();
        projectStatus.dataset.state = 'error';
        projectStatus.append(
          node('span', 'ch-panel-status-text', 'Copy failed — the text is selected below so you can copy it by hand.'),
        );
        const area = node('textarea', 'ch-panel-selecttext');
        area.rows = 6;
        area.value = transfer.text;
        projectStatus.append(area);
        area.focus();
        area.select();
        return;
      }

      projectState.db = CH.projects.recordHandoff(projectState.db, project.id, {
        at: CH.projects.stamp(),
        kind: transfer.kind,
        text: transfer.text,
        task: project.task ? project.task.text : '',
        files: selected,
        turnIds: CH.projects.turnIdsByChat(project),
      }).db;
      await persist();
      renderProject();
      projectStatus.dataset.state = 'ok';
      projectStatus.textContent =
        transfer.kind === 'changes'
          ? 'Update copied. Paste it into the chat that already has the earlier brief.'
          : 'Project handoff copied. Paste it into any AI chat to continue.';
    }

    /* ================================================================ *\
     * Load the project library
     * ================================================================ */

    function startProjects() {
      if (!CH.projects) return;
      CH.projects
        .load()
        .then((db) => {
          projectState.db = db;
          renderSaveList();
        })
        .catch(() => {});
    }

    /* ================================================================ *\
     * Open / close
     * ================================================================ */

    function close() {
      document.removeEventListener('keydown', onKeyDown, true);
      root.remove();
      if (typeof options.onClose === 'function') options.onClose();
    }

    function onKeyDown(event) {
      if (event.key === 'Escape') close();
    }

    reviewButton.addEventListener('click', () => {
      const opening = !reviewDetails.open;
      reviewDetails.open = opening;
      reviewButton.setAttribute('aria-expanded', String(opening));
      if (opening) {
        exportDetails.open = false;
        reviewDetails.scrollIntoView({ block: 'nearest' });
      }
    });
    reviewDetails.addEventListener('toggle', () => {
      if (!reviewDetails.open) reviewButton.setAttribute('aria-expanded', 'false');
    });

    document.addEventListener('keydown', onKeyDown, true);

    renderWarning();
    updateMeta();
    renderTooBig();
    renderFileList();
    renderPresets();
    if (CH.universal) {
      CH.universal
        .loadPresets()
        .then((list) => {
          presets = list;
          renderPresets();
        })
        .catch(() => {});
    }
    startProjects();

    root.focus({ preventScroll: true });

    return {
      element: root,
      close,
      selected: currentSelected,
      /** The capture that filled this panel became the active context. */
      setActiveToken(value) {
        options.activeToken = value || '';
        invalidatePrepared();
        updateMeta();
      },
      options: () => ({ ...state }),
      /** Replace the confirm card with the captured handoff. */
      showReady(nextMessages, info) {
        const list = Array.isArray(nextMessages) ? nextMessages : [];
        if (!list.length) {
          showCaptureError('no messages were found on this page.');
          return;
        }
        applyCapture(list, info);
        setCaptureMode('ready');
        captureBusy = false;
      },
      showCaptureProgress,
      showCaptureError,
      captureMode: () =>
        captureCard.hidden ? 'ready' : captureBusy ? 'capturing' : 'confirm',
      setWarnings(next) {
        options.warnings = next || [];
        renderWarning();
      },
      openProject(projectId) {
        return showProject(projectId);
      },
    };
  }

  CH.panel = { open, FORMATS };
})();
