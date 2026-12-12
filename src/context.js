/*
 * CarryMyChat — conversation understanding.
 *
 * Reads a whole captured conversation and answers the questions a continuing
 * AI would ask: what is this about, what did the user want, what is decided,
 * what is done, what is blocked, and what is the next step.
 *
 * Everything here is deterministic and local: plain text in, a plain object
 * out. No DOM, no chrome.*, no network, so it can be tested in Node.
 *
 * The hard part is telling an *example* from the *active problem*. A failure
 * that sits inside "for example…", a quote, a pasted prompt or a fenced block
 * is reference material. It is reported separately and never becomes the
 * current blocker. A real failure is only active when no later line shows a
 * success.
 *
 *   analyze(messages, options)        -> model (see below)
 *   readiness(model, input)           -> { state, checks[] }
 *   sections(model)                   -> [{ title, body }] for the preview
 *   sectionsText(sections)            -> the editable preview text
 *   quickText(model, options)         -> the Quick transfer text
 *
 * Load order: shared.js, bundle.js, context.js, panel.js.
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});

  const VERSION = '0.16.0';

  /* ------------------------------------------------------------------ *\
   * Line kinds
   * ------------------------------------------------------------------ */

  // A failure the user reports, or one an assistant admits.
  const FAILURE =
    /\b(fails?|failed|failing|failure|error|errors|crash(?:es|ed)?|broken|breaks?|can'?t|cannot|unable|not found|exception|stack trace|doesn'?t work|does not work|won'?t (?:build|run|start|load|compile)|missing)\b/i;

  // Proof that a failure is gone. A fix claim alone is not proof.
  const SUCCESS =
    /\b(build (?:passes|passed|succeeds|succeeded)|build is (?:green|clean|passing)|tests? (?:pass|passed)|rebuild (?:succeeded|works?)|verified|confirmed working|works? now|no errors|works? fine|already works?)\b/i;

  const FIX = /\b(fixed|corrected|patched|repaired|resolved)\b/i;

  const COMPLETED =
    /\b(already (?:works?|working|done|supported|shipped|exists?|added)|(?:is|are) (?:working|done|built|implemented|ready)|has (?:been )?(?:done|added|built|shipped)|successfully (?:works?|tested)|works? (?:fine|now|today|well))\b/i;

  const PREFERENCE =
    /\b(must|make sure|don'?t forget|never|always|only|required|requirement|important|ensure|prefer)\b/i;

  const DECISION =
    /\b(we(?:'ll| will| are) using|we decided|decision\s*[:—-]|let'?s use|chose|going with|use .{1,40} instead|keep .{1,40} instead)\b/i;

  const ATTEMPT =
    /\b(tried|attempted|didn'?t work|did not work|still fails?|still broken|rolled back|reverted|removed .{1,40} and|instead of)\b/i;

  const PENDING =
    /\b(still need|still to|not yet|yet to|remaining|pending|todo|next step|next,|then we|after that|needs? to)/i;

  const CORRECTION =
    /\b(actually|correction|instead|i meant|change that|on second thought|scratch that|no,)/i;

  const REQUEST =
    /\b(i want|i need|please|let'?s|i'?d like|can you|could you|should|build|add|fix|change|update|improve|remove|create|write|make|use|save|store|support|show|display|keep)\b/i;

  // "For example, if the conversation is about X and contains an example…"
  const EXAMPLE =
    /\b(for example|for instance|e\.g\.|example\s*[:—-]|as an example|hypothetical|imagine|suppose|let'?s say|say (?:the|you|a)|scenario|such as|another project|different project|unrelated)\b/i;

  // An assistant writing a prompt for another AI, not a fact about the work.
  const GENERATED_PROMPT =
    /^(?:#{1,6}\s|you are\b|your task\b|act as\b|system prompt|prompt\s*[:—-]|instructions?\s*[:—-]|here'?s a prompt|copy the following)/i;

  const USAGE =
    /\b(to (?:use|start|run|begin)|how to|click|double-click|choose|go to|navigate|shortcut|press|step \d|steps?:|tutorial|open (?:a|the) (?:reel|file|page|menu|settings)|select the)\b/i;

  const WARNING =
    /\b(warning|caution|be aware|heads? up|attention|note:|may (?:show|appear|fail|block|limit|ask)|might (?:show|fail|block)|temporarily|rate limit|access (?:is )?(?:restricted|denied|limited|blocked))\b/i;

  const CONTINUATION =
    /^(?:go on|continue|carry on|proceed|keep going|go ahead|do it|yes|yep|yeah|sure|ok(?:ay)?|next|please continue|sounds good)[.!]*$/i;

  // An assistant asking for the error text is not reporting a failure.
  const INFO_REQUEST =
    /^(?:please |can you |could you |send |share |paste |provide |what |which |how )/i;

  const SENTENCE_SPLIT = /(?<=[.!?])\s+/;

  /* ------------------------------------------------------------------ *\
   * Text helpers
   * ------------------------------------------------------------------ */

  function clean(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function clip(value, limit) {
    const body = clean(value);
    return body.length > limit ? `${body.slice(0, limit - 1)}…` : body;
  }

  function turnIdOf(message, index) {
    if (message && message.id) return String(message.id);
    const at = Number.isFinite(message && message.index) ? message.index : index;
    return `T${at + 1}`;
  }

  function words(value) {
    return clean(value).toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean);
  }

  /** Words worth comparing: no filler, no short noise. */
  function contentWords(value) {
    return words(value).filter((word) => word.length > 3 && !STOP.has(word));
  }

  function sentences(text) {
    return String(text || '')
      .split('\n')
      .flatMap((line) => line.split(SENTENCE_SPLIT))
      .map((line) => clean(line.replace(/^[>*\-\s]+/, '')))
      .filter((line) => line.length >= 8 && line.length <= 400);
  }

  /* ------------------------------------------------------------------ *\
   * Which lines are reference material
   * ------------------------------------------------------------------ */

  /**
   * Mark the lines of one message that are examples, quotes or generated
   * prompts. An example marker covers itself and the next two lines, which is
   * where a pasted "for example…" paragraph puts its failure.
   */
  function referenceLines(text) {
    const lines = String(text || '').split('\n');
    const marked = new Array(lines.length).fill('');
    let fence = false;
    let exampleUntil = -1;

    lines.forEach((raw, index) => {
      const line = raw.trim();
      if (/^```/.test(line)) {
        marked[index] = fence ? 'quote' : 'quote';
        fence = !fence;
        return;
      }
      if (fence) {
        marked[index] = 'quote';
        return;
      }
      if (/^>/.test(line)) {
        marked[index] = 'quote';
        return;
      }
      if (EXAMPLE.test(line)) exampleUntil = index + 2;
      if (index <= exampleUntil) {
        marked[index] = 'example';
        return;
      }
      if (GENERATED_PROMPT.test(line)) {
        marked[index] = 'generated';
        return;
      }
      // A pasted exchange inside one message ("User: … / Assistant: …").
      if (/^(?:user|assistant|me|ai|human)\s*:/i.test(line)) marked[index] = 'quote';
    });

    return marked;
  }

  /* ------------------------------------------------------------------ *\
   * Analyze
   * ------------------------------------------------------------------ */

  /**
   * @param {{role: string, text: string, index?: number, id?: string, files?: object[]}[]} messages
   * @param {{title?: string, pinnedTask?: string}} [options]
   */
  function analyze(messages, options = {}) {
    const list = Array.isArray(messages) ? messages : [];
    const pinned = clean(options.pinnedTask || '');
    const entries = [];

    list.forEach((message, position) => {
      if (!message || !message.text) return;
      const turnId = turnIdOf(message, position);
      const marks = referenceLines(message.text);
      const lines = String(message.text).split('\n');
      let sentenceIndex = -1;
      lines.forEach((raw, lineIndex) => {
        const scope = marks[lineIndex] || '';
        for (const line of sentences(raw)) {
          sentenceIndex += 1;
          entries.push({
            line,
            role: message.role || 'unknown',
            turnId,
            position,
            scope,
            kind: classify(line, message.role, scope),
            at: `${position}.${sentenceIndex}`,
          });
        }
      });
    });

    const userEntries = entries.filter((entry) => entry.role === 'user');
    const substantive = userEntries.filter(
      (entry) =>
        !CONTINUATION.test(entry.line) &&
        entry.scope !== 'quote' &&
        entry.scope !== 'generated' &&
        words(entry.line).length >= 3,
    );

    const objectiveEntry =
      (pinned ? userEntries.find((entry) => similarity(entry.line, pinned) >= 0.5) : null) ||
      substantive.find((entry) => REQUEST.test(entry.line)) ||
      substantive[0] ||
      null;

    const latestEntry = pinned
      ? null
      : [...substantive].reverse().find((entry) => REQUEST.test(entry.line)) ||
        [...substantive].reverse()[0] ||
        null;

    const latestRequest = latestEntry
      ? { text: latestEntry.line, turnId: latestEntry.turnId }
      : pinned
        ? { text: pinned, turnId: '' }
        : null;

    const corrections = pick(entries, (entry) => entry.role === 'user' && CORRECTION.test(entry.line), 4);
    const decisions = pick(
      entries,
      (entry) =>
        entry.scope !== 'example' &&
        entry.scope !== 'quote' &&
        (DECISION.test(entry.line) || (entry.role === 'user' && PREFERENCE.test(entry.line))),
      6,
    );
    const completed = pick(
      entries,
      (entry) =>
        entry.scope !== 'example' &&
        (SUCCESS.test(entry.line) ||
          (entry.role === 'user' && COMPLETED.test(entry.line) && !FAILURE.test(entry.line))),
      6,
    );

    // Failures: split into the active problem and reference examples. A failure
    // inside an example, quote or generated prompt never becomes the blocker.
    const failures = entries.filter(
      (entry) =>
        FAILURE.test(entry.line) &&
        !WARNING.test(entry.line) &&
        !USAGE.test(entry.line) &&
        !SUCCESS.test(entry.line) &&
        !(entry.role === 'user' && COMPLETED.test(entry.line)) &&
        // "Can you paste the error?" asks a question; it is not a failure.
        !/\?$/.test(entry.line) &&
        !(entry.role === 'assistant' && INFO_REQUEST.test(entry.line)),
    );
    const examples = failures
      .filter((entry) => entry.scope)
      .map((entry) => ({ text: entry.line, turnId: entry.turnId }));
    // An assistant repeats the example it was asked about. That restatement is
    // reference too, not a second problem, even though its own message carries
    // no example marker.
    const echoesExample = (entry) => {
      if (entry.role !== 'assistant') return false;
      const own = contentWords(entry.line);
      return examples.some((example) => {
        const shared = contentWords(example.text || example.line).filter((word) => own.includes(word));
        return shared.length >= 2;
      });
    };
    for (const entry of failures) {
      if (!entry.scope && echoesExample(entry)) {
        examples.push({ text: entry.line, turnId: entry.turnId });
      }
    }
    const exampleTexts = new Set(examples.map((item) => item.text));
    const real = failures.filter((entry) => !entry.scope && !exampleTexts.has(entry.line));

    const activeBlockers = [];
    const resolved = [];
    for (const entry of real) {
      const laterSuccess = entries.some(
        (other) =>
          (other.position > entry.position || (other.position === entry.position && other.at > entry.at)) &&
          (SUCCESS.test(other.line) || (other.role === 'user' && COMPLETED.test(other.line))),
      );
      const laterFix = entries.some(
        (other) =>
          other.position > entry.position && other.role === 'assistant' && FIX.test(other.line),
      );
      const record = { text: entry.line, turnId: entry.turnId, noEvidence: !laterSuccess };
      if (laterSuccess) resolved.push({ ...record, fixed: true });
      else if (!activeBlockers.some((item) => item.text === entry.line)) {
        activeBlockers.push({ ...record, fixed: false, fixClaimed: laterFix });
      }
    }

    const pending = pick(
      entries,
      (entry) =>
        entry.scope !== 'example' &&
        PENDING.test(entry.line) &&
        !SUCCESS.test(entry.line) &&
        (entry.role === 'user' || entry.position >= list.length - 4),
      4,
    );

    const attempts = pick(entries, (entry) => entry.scope !== 'example' && ATTEMPT.test(entry.line), 5);
    const usage = pick(entries, (entry) => USAGE.test(entry.line) || WARNING.test(entry.line), 0);

    const nextStep = chooseNextStep({
      pinned,
      latestRequest,
      pending,
      activeBlockers,
      assistant: entries.filter((entry) => entry.role === 'assistant'),
    });

    const files = [];
    list.forEach((message) => {
      for (const file of message.files || []) {
        if (!file || !file.name) continue;
        if (files.some((item) => item.name === file.name)) continue;
        files.push({ name: file.name, turnId: turnIdOf(message, list.indexOf(message)), kind: file.kind || '' });
      }
    });

    const topic = clean(options.title || '') || topicOf(substantive, entries);

    return {
      version: VERSION,
      topic,
      objective: objectiveEntry
        ? { text: objectiveEntry.line, turnId: objectiveEntry.turnId }
        : latestRequest,
      latestRequest,
      corrections,
      decisions,
      completed,
      pending,
      activeBlockers,
      examples,
      resolved,
      attempts,
      nextStep,
      files,
      counts: {
        turns: list.length,
        user: list.filter((message) => message.role === 'user').length,
        assistant: list.filter((message) => message.role === 'assistant').length,
        sentences: entries.length,
        reference: entries.filter((entry) => entry.scope).length,
      },
    };
  }

  function pick(entries, predicate, limit) {
    const hits = [];
    for (const entry of entries) {
      if (!predicate(entry)) continue;
      if (hits.some((item) => item.text === entry.line)) continue;
      hits.push({ text: entry.line, turnId: entry.turnId });
    }
    return limit ? hits.slice(-limit) : [];
  }

  function similarity(left, right) {
    const a = new Set(words(left));
    const b = words(right);
    if (!a.size || !b.length) return 0;
    const shared = b.filter((word) => a.has(word)).length;
    return shared / Math.max(a.size, b.length);
  }

  /** The subject the user keeps naming, e.g. "CarryMyChat". */
  function topicOf(substantive, entries) {
    const counts = new Map();
    for (const entry of entries) {
      if (entry.role !== 'user' || entry.scope) continue;
      for (const word of words(entry.line)) {
        if (word.length < 4 || STOP.has(word)) continue;
        counts.set(word, (counts.get(word) || 0) + 1);
      }
    }
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (best && best[1] >= 2) return best[0];
    return substantive.length ? clip(substantive[0].line, 60) : 'this conversation';
  }

  const STOP = new Set(
    ('about above after again against also and any are because been before being both but can ' +
      'could did does doing down during each for from had has have here how into just like ' +
      'more most much must need needs not now only other our out over please same should some ' +
      'such than that the their them then there these they this those through too under until ' +
      'very was were what when where which while with would your you want wants thing things ' +
      'add added build fixed make make sure using use used user assistant extension conversation ' +
      'carrymychat chatbridge chat handoff project work works working next first last still already')
      .split(/\s+/),
  );

  function classify(line, role, scope) {
    if (!line) return '';
    if (/^(?:user|assistant|system|note)\s*:/i.test(line) && scope === 'quote') return 'reference';
    if (scope === 'quote' || scope === 'generated') return 'reference';
    if (scope === 'example') return 'example';
    if (SUCCESS.test(line)) return 'completed';
    if (FAILURE.test(line)) return 'problem';
    if (WARNING.test(line) || USAGE.test(line)) return 'routine';
    if (CORRECTION.test(line) && role === 'user') return 'correction';
    if (DECISION.test(line)) return 'decision';
    if (PREFERENCE.test(line) && role === 'user') return 'requirement';
    if (ATTEMPT.test(line)) return 'attempt';
    if (COMPLETED.test(line)) return 'completed';
    if (PENDING.test(line) && role === 'user') return 'pending';
    if (role === 'user' && REQUEST.test(line)) return 'request';
    return '';
  }

  function chooseNextStep(input) {
    const { pinned, latestRequest, pending, activeBlockers, assistant } = input;
    if (latestRequest && latestRequest.text) {
      const pendingText = pending.find((item) => similarity(item.text, latestRequest.text) >= 0.2);
      if (pendingText) return pendingText.text;
      // A request that names an action is the step; keep its turn id out of the
      // text so the receiving AI reads an instruction, not a citation.
      return clip(latestRequest.text, 300);
    }
    if (pinned) return clip(pinned, 300);
    if (activeBlockers.length) {
      const fixLine = [...assistant]
        .reverse()
        .find((entry) => /next step|next,|to fix|you should|try\b/i.test(entry.line));
      if (fixLine) return clip(fixLine.line, 300);
      return `Resolve the open problem: ${clip(activeBlockers[activeBlockers.length - 1].text, 220)}`;
    }
    return '';
  }

  /* ------------------------------------------------------------------ *\
   * Readiness
   * ------------------------------------------------------------------ */

  const STATE_RANK = { red: 0, yellow: 1, green: 2 };
  const STATE_LABEL = {
    green: 'Ready to transfer',
    yellow: 'Some context may be missing',
    red: 'Important information unavailable',
  };

  /**
   * Six checks, each green / yellow / red, from the capture and the files that
   * really exist. No percentages are invented.
   */
  function readiness(model, input = {}) {
    const capture = input.capture || {};
    const files = input.files || {};
    const messages = input.messages || [];
    const checks = [];
    const add = (key, label, state, note) => checks.push({ key, label, state, note });

    const task = model && (model.latestRequest || model.objective);
    add(
      'task',
      'Current task identified',
      task && model.latestRequest ? 'green' : task ? 'yellow' : 'red',
      task ? clip(task.text, 120) : 'No user request was captured.',
    );

    const assistantTurns = messages.filter((message) => message.role === 'assistant').length;
    const reachedStart = capture.reachedStart === true;
    add(
      'history',
      'Conversation history captured',
      reachedStart && assistantTurns ? 'green' : messages.length && assistantTurns ? 'yellow' : 'red',
      reachedStart
        ? `${messages.length} messages, start of the chat reached`
        : messages.length
          ? `${messages.length} messages, but the start was not confirmed`
          : 'No messages were captured.',
    );

    add(
      'decisions',
      'Important decisions included',
      model && model.decisions && model.decisions.length ? 'green' : 'yellow',
      model && model.decisions && model.decisions.length
        ? `${model.decisions.length} decision or preference line(s)`
        : 'No explicit decision was found; ask before choosing one.',
    );

    const codeCount = (files.code || []).length + (files.embedded || []).length;
    add(
      'code',
      'Relevant code included',
      codeCount ? 'green' : model && model.files && model.files.length ? 'yellow' : 'green',
      codeCount
        ? `${codeCount} code file(s) or embedded source file(s)`
        : 'No code file is in the handoff; the next AI must read the real files.',
    );

    const unavailable = (files.unavailable || []).length + (files.failures || []).length;
    const detected = (files.attach || []).length + (model && model.files ? model.files.length : 0);
    add(
      'attachments',
      'Required attachments available',
      unavailable ? 'red' : detected ? 'green' : 'green',
      unavailable
        ? `${unavailable} attachment(s) could not be downloaded or found`
        : detected
          ? `${detected} attachment(s) detected and available`
          : 'No attachment was detected.',
    );

    const gaps = (capture.gaps || []).length;
    const openBlockers = model && model.activeBlockers ? model.activeBlockers.length : 0;
    add(
      'missing',
      'Missing context detected',
      gaps ? 'red' : openBlockers ? 'yellow' : 'green',
      gaps
        ? `${gaps} gap(s) reported by the capture`
        : openBlockers
          ? `${openBlockers} open problem(s) with no proof of a fix`
          : 'No gap was reported.',
    );

    const worst = checks.reduce(
      (state, check) => (STATE_RANK[check.state] < STATE_RANK[state] ? check.state : state),
      'green',
    );
    return { state: worst, label: STATE_LABEL[worst], checks };
  }

  /* ------------------------------------------------------------------ *\
   * Sections for the preview and the Quick text
   * ------------------------------------------------------------------ */

  function listOf(items, prefix = '') {
    if (!items || !items.length) return '_None found._';
    return items.map((item) => `- ${prefix}${item.text}`).join('\n');
  }

  function sections(model) {
    const safe = model || {};
    const out = [];
    out.push({
      title: 'Current objective',
      body: safe.objective && safe.objective.text
        ? clip(safe.objective.text, 400)
        : '_No user objective was captured._',
    });
    const progress = [...(safe.completed || [])];
    out.push({
      title: 'Progress so far',
      body: progress.length ? listOf(progress.slice(-6)) : '_No completed work was stated._',
    });
    out.push({
      title: 'Important decisions',
      body: safe.decisions && safe.decisions.length
        ? listOf(safe.decisions)
        : '_No decision was stated. Do not invent one._',
    });
    const corrections = safe.corrections || [];
    out.push({
      title: 'Previous attempts',
      body:
        (safe.attempts && safe.attempts.length) || corrections.length
          ? [
              ...(safe.attempts || []).map((item) => `- ${item.text}`),
              ...corrections.map((item) => `- Correction: ${item.text}`),
            ].join('\n')
          : '_None stated._',
    });
    out.push({
      title: 'Current problem',
      body: safe.activeBlockers && safe.activeBlockers.length
        ? safe.activeBlockers
            .map((item) =>
              `- ${item.text}${item.fixClaimed ? ' (a fix was claimed, with no result shown)' : ''}`,
            )
            .join('\n')
        : '_No open problem was reported._',
    });
    out.push({
      title: 'Relevant files',
      body:
        (safe.files && safe.files.length)
          ? safe.files.map((file) => `- \`${file.name}\`${file.turnId ? ` — turn ${file.turnId}` : ''}`).join('\n')
          : '_No file was linked in this conversation._',
    });
    out.push({
      title: 'Next step',
      body: safe.nextStep || '_Ask the user what to do next; no pending step was stated._',
    });
    return out;
  }

  function sectionsText(list) {
    return (list || [])
      .map((section) => `## ${section.title}\n\n${section.body}`)
      .join('\n\n');
  }

  /** The Quick transfer mode: task, problem, next step. */
  function quickText(model, options = {}) {
    const safe = model || {};
    const lines = [];
    lines.push('You are continuing an existing conversation. Understand the supplied context and resume from the latest unfinished user request.');
    lines.push('');
    lines.push(`## Current objective`);
    lines.push('');
    lines.push(safe.latestRequest && safe.latestRequest.text
      ? clip(safe.latestRequest.text, 400)
      : '_No user request was captured._');
    lines.push('');
    lines.push('## Current problem');
    lines.push('');
    lines.push(
      safe.activeBlockers && safe.activeBlockers.length
        ? safe.activeBlockers.map((item) => `- ${item.text}`).join('\n')
        : '_No open problem was reported._',
    );
    lines.push('');
    lines.push('## Next step');
    lines.push('');
    lines.push(safe.nextStep || '_Ask the user what to do next._');
    lines.push('');
    lines.push('Preserve previous decisions and preferences. Avoid repeating completed work. Ask a question only when essential information is missing.');
    const text = lines.join('\n');
    if (options.redact === false) return text;
    return CH.bundle && CH.bundle.redact ? CH.bundle.redact(text).text : text;
  }

  CH.context = {
    VERSION,
    analyze,
    readiness,
    sections,
    sectionsText,
    quickText,
    classify,
    referenceLines,
    STATE_LABEL,
  };
})();
