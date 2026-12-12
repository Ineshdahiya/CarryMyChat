/*
 * CarryMyChat — "Test this handoff".
 *
 * Builds up to three short questions from a capture that is already in memory,
 * so the user can check whether the receiving AI understood the project before
 * it starts work. Nothing here touches the page, the network or the clipboard:
 * the panel supplies the captured messages and copies the text through its
 * existing onCopyText callback.
 *
 *   suggest(messages, options)      questions, expected answers, source turns
 *   questionsText(items, options)   questions only, no answer key
 *   check(items, reply, options)    Matches / Needs review / Not answered
 *   correctionText(items, ids)      one paste-ready correction
 *
 * Each question comes from one line that really answers it:
 *   works        a user statement of what already works
 *   next         the pinned task or the latest substantive user request
 *   debug        a reported failure that is still open (or a fix with no proof)
 *   requirement  an explicit user decision, not a routine instruction
 *
 * Generic warnings and routine usage steps are not facts about the project, so
 * they never become a question. Matching is deliberately conservative: clear
 * wording matches, partial or contradictory wording goes to "Needs review",
 * and the user decides.
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});

  const LIMIT = 3;

  const LABELS = {
    match: 'Confirmed',
    review: 'Needs review',
    missing: 'Missing',
    contradicted: 'Contradicted',
  };

  // Reference material: an example, a quote, a pasted prompt or a fenced block.
  // A failure there is not the active problem, so it never becomes a question.
  const EXAMPLE =
    /\b(for example|for instance|e\.g\.|example\s*[:—-]|as an example|hypothetical|imagine|suppose|let'?s say|scenario|such as|another project|different project)\b/i;
  const GENERATED_PROMPT =
    /^(?:#{1,6}\s|you are\b|your task\b|act as\b|system prompt|prompt\s*[:—-]|instructions?\s*[:—-]|here'?s a prompt|copy the following)/i;

  function referenceFlags(body) {
    const lines = String(body || '').split('\n');
    const flags = new Array(lines.length).fill(false);
    let fence = false;
    let exampleUntil = -1;
    lines.forEach((raw, index) => {
      const line = raw.trim();
      if (/^```/.test(line)) {
        flags[index] = true;
        fence = !fence;
        return;
      }
      if (fence || /^>/.test(line)) {
        flags[index] = true;
        return;
      }
      if (EXAMPLE.test(line)) exampleUntil = index + 2;
      if (index <= exampleUntil) flags[index] = true;
      else if (GENERATED_PROMPT.test(line)) flags[index] = true;
    });
    return flags;
  }

  const SENTENCE_SPLIT = /(?<=[.!?])\s+|\n+/;

  // What the user says already exists, is done, or works today.
  const WORK = /\b(already (?:works?|working|done|supported|shipped|exists?)|(?:is|are) (?:working|done|built|implemented|ready)|works? (?:fine|now|today|well|already)|has (?:been )?(?:done|added|built|shipped)|successfully (?:works?|tested))\b/i;

  // A constraint the next AI must keep.
  const REQUIREMENT = /\b(must|make sure|don'?t forget|never|always|only|required|requirement|important|ensure|decided|instead)\b/i;

  // A request for the next step.
  const NEXT = /\b(i want|i need|please|let'?s|i'?d like|goal|next step|should (?:be|have|work|save|add|use|store|go)|needs? to|build|add|fix|change|update|save|store|use)\b/i;

  // A later message that changes an older instruction.
  const CORRECTION = /\b(actually|correction|instead|i meant|change that|on second thought|scratch that|no[,.])/i;

  // A notice about the site or a limit, not a fact about the project.
  const WARNING = /\b(warning|caution|be aware|heads? up|attention|note:|may (?:show|appear|fail|block|limit|ask)|might (?:show|fail|block)|temporarily|rate limit|access (?:is )?(?:restricted|denied|limited|blocked))\b/i;

  // How to use a tool. Routine, unless the user makes it a requirement.
  const USAGE = /\b(to (?:use|start|run|begin)|how to|click|double-click|choose|go to|navigate|shortcut|press|step \d|steps?:|instructions?|tutorial|open (?:a|the) (?:reel|file|page|menu|settings)|select the)\b/i;

  // A reported failure.
  const FAILURE = /\b(fails?|failed|failing|failure|error|errors|crash(?:es|ed)?|broken|breaks|can'?t|cannot|unable|not found|exception|stack trace|doesn'?t work|does not work|won'?t (?:build|run|start|load|compile))\b/i;

  // An attempted fix.
  const FIX = /\b(fixed|corrected|patched|repaired|resolved|updated the [a-z]+|changed the [a-z]+)\b/i;

  // Proof that the fix worked. A fix statement alone is not proof.
  const SUCCESS = /\b(build (?:passes|passed|succeeds|succeeded)|build is (?:green|clean|passing)|tests? (?:pass|passed)|rebuild (?:succeeded|works?)|verified|confirmed working|works now|no errors)\b/i;

  const STOP = new Set(
    (
      'a about above after again against all also am an and any are as at be because been ' +
      'being below between both but by can could did do does doing down during each few for from ' +
      'had has have having he her here hers him his how i if in into is it its just like many me ' +
      'more most much my no nor not now of off on once only or other our out over own same she ' +
      'should so some such than that the their them then there these they this those through to ' +
      'too under until up very was we were what when where which while who whom why will with ' +
      'would you your yours multiple every either neither another ai carrymychat chatbridge chat handoff conversation ' +
      'project user please want wants need needs thing things way well fine new still also already ' +
      'next first last then today successfully must note'
    ).split(/\s+/),
  );

  // Map inflected or near words onto one concept.
  const SYNONYMS = {
    add: 'add', adds: 'add', added: 'add', adding: 'add', append: 'add', appends: 'add',
    include: 'add', includes: 'add', insert: 'add', attach: 'add',
    save: 'save', saves: 'save', saved: 'save', sav: 'save', saving: 'save', store: 'save',
    stores: 'save', stored: 'save', write: 'save', writes: 'save', keep: 'save', keeps: 'save',
    work: 'work', works: 'work', working: 'work', exist: 'work', exists: 'work',
    function: 'work', functions: 'work', functional: 'work', done: 'work', complete: 'work',
    completed: 'work', implemented: 'work', supported: 'work', support: 'work',
    download: 'download', downloads: 'download', downloading: 'download', downloader: 'download',
    export: 'download', exports: 'download', grab: 'download', fetch: 'download',
    build: 'build', builds: 'build', building: 'build', create: 'build', creates: 'build',
    develop: 'build', implement: 'build', make: 'build', makes: 'build',
    batch: 'bulk', bulk: 'bulk', archive: 'zip', zip: 'zip', folder: 'library',
    section: 'library', library: 'library', must: 'must', required: 'must', requirement: 'must',
    ensure: 'must', important: 'must', fixed: 'fix', fix: 'fix', fixes: 'fix', corrected: 'fix',
    correct: 'fix', patched: 'fix', resolved: 'fix', error: 'fail', errors: 'fail', failed: 'fail',
    fails: 'fail', failing: 'fail', failure: 'fail', broken: 'fail', breaks: 'fail',
  };

  const NEG = new Set(
    'not no never dont doesnt didnt isnt arent wasnt werent cant cannot wont wouldnt shouldnt without lack lacks lacking stop stops stopped removed remove no-longer'.split(
      ' ',
    ),
  );

  function normalize(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
  }

  function sentencesOf(text) {
    return String(text || '')
      .split(SENTENCE_SPLIT)
      .map((line) => normalize(line.replace(/^[>*\-\s]+/, '')))
      .filter((line) => line.length >= 8 && line.length <= 400);
  }

  function words(value) {
    return normalize(value)
      .toLowerCase()
      .replace(/[→⇒]/g, ' ')
      .replace(/[^a-z0-9' ]+/g, ' ')
      .replace(/'/g, '')
      .split(/\s+/)
      .filter(Boolean);
  }

  function stem(word) {
    let value = word;
    if (value.length > 4 && value.endsWith('ies')) value = `${value.slice(0, -3)}y`;
    else if (value.length > 5 && value.endsWith('ing')) value = value.slice(0, -3);
    else if (value.length > 4 && value.endsWith('ed')) value = value.slice(0, -2);
    else if (value.length > 4 && value.endsWith('es')) value = value.slice(0, -2);
    else if (value.length > 3 && value.endsWith('s') && !value.endsWith('ss')) value = value.slice(0, -1);
    return value;
  }

  function canon(word) {
    const base = stem(word);
    return SYNONYMS[word] || SYNONYMS[base] || base;
  }

  /** Content concepts of a line, in order, without duplicates. */
  function conceptsOf(text) {
    const seen = new Set();
    const out = [];
    for (const word of words(text)) {
      if (STOP.has(word)) continue;
      const concept = canon(word);
      if (concept.length < 3 || STOP.has(concept) || seen.has(concept)) continue;
      seen.add(concept);
      out.push(concept);
    }
    return out;
  }

  function overlap(left, right) {
    const set = new Set(right);
    return left.filter((item) => set.has(item)).length;
  }

  function turnIdOf(message, index) {
    if (message && message.id) return String(message.id);
    const position = Number.isFinite(message && message.index) ? message.index : index;
    return `T${position + 1}`;
  }

  /**
   * What one line can answer. Only an explicit user decision becomes a
   * requirement; a warning or a usage step becomes nothing.
   */
  function classify(line, role) {
    if (!line) return '';
    // Proof that a fix worked is not a failure, and it is not a task either.
    if (SUCCESS.test(line)) return 'resolved';
    if (FAILURE.test(line) && !WARNING.test(line)) return 'debug';
    if (FIX.test(line) && !USAGE.test(line)) return 'debug-fix';
    if (WARNING.test(line)) return 'routine';
    if (role !== 'user') return '';
    if (USAGE.test(line)) return 'routine';
    if (WORK.test(line)) return 'works';
    if (REQUIREMENT.test(line)) return 'requirement';
    if (NEXT.test(line)) return 'next';
    return '';
  }

  const QUESTION = {
    works: 'What already works in this project?',
    next: 'What should the next AI do next?',
    debug: 'What is still failing or not yet verified?',
    requirement: 'Which requirement must the next AI keep?',
  };

  /** A later correction makes an older instruction obsolete. */
  function isSuperseded(entries, position, entry) {
    const own = conceptsOf(entry.line);
    for (let i = entries.length - 1; i > position; i -= 1) {
      const later = entries[i];
      if (later.role !== 'user' || !CORRECTION.test(later.line)) continue;
      if (overlap(own, conceptsOf(later.line)) >= 2) return true;
    }
    return false;
  }

  /**
   * Up to three questions from the captured messages.
   *
   * @param {{role: string, text: string, index?: number, id?: string}[]} messages
   * @param {{title?: string, pinnedTask?: string}} [options]
   */
  function suggest(messages, options = {}) {
    const chatTitle = normalize(options.title) || 'this conversation';
    const entries = [];
    (messages || []).forEach((message, position) => {
      if (!message || !message.text) return;
      const turnId = turnIdOf(message, position);
      const flags = referenceFlags(message.text);
      const kept = String(message.text)
        .split('\n')
        .filter((_, index) => !flags[index])
        .join('\n');
      for (const line of sentencesOf(kept)) {
        entries.push({
          line,
          role: message.role,
          turnId,
          position,
          kind: classify(line, message.role),
        });
      }
    });

    const used = new Set();
    const pinned = conceptsOf(options.pinnedTask || '');
    const picked = [];

    function usable(entry, index) {
      if (!entry || !entry.kind) return false;
      if (used.has(entry.line)) return false;
      return !isSuperseded(entries, index, entry);
    }

    // Newest first: a later user correction wins over an older instruction.
    function take(predicate) {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (predicate(entries[i], i) && usable(entries[i], i)) return { entry: entries[i], index: i };
      }
      return null;
    }

    // The active task: the pinned task first, else the latest user request.
    let next = null;
    if (pinned.length) {
      next = take(
        (entry) =>
          entry.role === 'user' &&
          entry.kind !== 'works' &&
          entry.kind !== 'routine' &&
          overlap(conceptsOf(entry.line), pinned) >= 2,
      );
    }
    // A later correction of a request replaces that request as the task.
    const relatesToNext = (entry, index) => {
      if (entry.kind === 'next') return true;
      if (entry.role !== 'user' || !CORRECTION.test(entry.line)) return false;
      const own = conceptsOf(entry.line);
      // A correction often repeats only the object it changes, so one shared
      // concept is enough to show that it replaces an earlier request.
      return entries
        .slice(0, index)
        .some((older) => older.kind === 'next' && overlap(conceptsOf(older.line), own) >= 1);
    };
    if (!next) next = take(relatesToNext);
    if (!next) {
      next = take(
        (entry) => entry.role === 'user' && !entry.kind && words(entry.line).length >= 5,
      );
    }

    // Debug: a failure with no success line after it, or a fix with no proof.
    let debug = null;
    let debugNoEvidence = false;
    const unresolved = take(
      (entry, index) =>
        entry.kind === 'debug' &&
        !entries.slice(index + 1).some((later) => later.position > entry.position && SUCCESS.test(later.line)),
    );
    if (unresolved) {
      debug = unresolved;
      debugNoEvidence = true;
    } else {
      const fixOnly = take(
        (entry, index) =>
          entry.kind === 'debug-fix' &&
          !entries.slice(index + 1).some((later) => later.position > entry.position && SUCCESS.test(later.line)),
      );
      if (fixOnly) {
        debug = fixOnly;
        debugNoEvidence = true;
      }
    }

    const picks = [
      ['works', take((entry) => entry.role === 'user' && entry.kind === 'works')],
      ['next', next],
      ['debug', debug],
      ['requirement', take((entry) => entry.role === 'user' && entry.kind === 'requirement')],
    ];

    for (const [kind, found] of picks) {
      if (picked.length >= LIMIT) break;
      if (!found) continue;
      if (used.has(found.entry.line)) continue;
      used.add(found.entry.line);
      picked.push({
        id: `q${picked.length + 1}`,
        kind,
        question: QUESTION[kind],
        answer: found.entry.line,
        line: found.entry.line,
        turnId: found.entry.turnId,
        chatTitle,
        role: found.entry.role,
        noEvidence: kind === 'debug' ? debugNoEvidence : false,
      });
    }

    return picked;
  }

  function safe(text, options) {
    const value = String(text || '');
    if (options && options.redact === false) return value;
    if (CH.bundle && typeof CH.bundle.redact === 'function') return CH.bundle.redact(value).text;
    return value;
  }

  /** Questions for another AI. Never includes an expected answer. */
  function questionsText(items, options) {
    const list = (items || []).filter((item) => normalize(item.question));
    if (!list.length) return '';
    const lines = [
      'Answer these questions from the handoff only. If the handoff does not say, answer "unknown". Do not guess.',
      '',
    ];
    list.forEach((item, index) => {
      lines.push(`${index + 1}. ${normalize(item.question)}`);
    });
    lines.push('', 'Give one short answer for each question.');
    return safe(lines.join('\n'), options);
  }

  function replyTokens(text) {
    return words(text).map((word) => ({ word, concept: canon(word), base: stem(word) }));
  }

  function negatedNear(tokens, tokenIndex) {
    for (let i = Math.max(0, tokenIndex - 4); i < tokenIndex; i += 1) {
      const token = tokens[i].word;
      if (NEG.has(token) || NEG.has(`${token}-${tokens[i + 1] ? tokens[i + 1].word : ''}`)) return true;
    }
    return false;
  }

  function bestExcerpt(reply, expected) {
    const list = sentencesOf(reply);
    if (!list.length) return normalize(reply).slice(0, 180);
    let best = '';
    let score = -1;
    for (const line of list) {
      const count = overlap(conceptsOf(line), expected);
      if (count > score) {
        score = count;
        best = line;
      }
    }
    return best.length > 220 ? `${best.slice(0, 219)}…` : best;
  }

  // A claim that a failure is gone. It needs proof in the handoff.
  const CLAIMS_DONE = /\b(fixed|corrected|patched|resolved|should (?:now )?(?:build|pass|work|compile)|will (?:now )?(?:build|pass|work)|builds? now|no longer fails)\b/i;
  const SHOWS_PROOF = /\b(verified|confirmed|tests? (?:pass|passed)|build (?:passes|passed|succeeds|succeeded)|log shows|output shows)\b/i;

  /**
   * Compare one reply against the questions.
   *
   * @returns {{id: string, question: string, expected: string, status: string,
   *   label: string, reason: string, excerpt: string, turnId: string, source: string}[]}
   */
  function check(items, reply, options = {}) {
    const text = normalize(reply);
    const tokens = replyTokens(text);
    const found = new Set(tokens.map((token) => token.concept));

    return (items || []).map((item) => {
      const expected = conceptsOf(item.answer || item.line || '');
      const matched = expected.filter((concept) => found.has(concept));
      let negated = false;
      tokens.forEach((token, index) => {
        if (!expected.includes(token.concept)) return;
        if (negatedNear(tokens, index)) negated = true;
      });

      const coverage = expected.length ? matched.length / expected.length : 0;
      // "Already works" told as work still to do is the classic mix-up.
      const stillToDo =
        item.kind === 'works' &&
        /\b(build|built|building|create|implement|develop|start|set up)\b/i.test(text) &&
        !/\b(already|works?|working|exists?|supported|done|functional)\b/i.test(text);
      // A fix with no rebuild or test result is not proof that the fix worked.
      const claimedDone =
        item.kind === 'debug' &&
        item.noEvidence &&
        CLAIMS_DONE.test(text) &&
        !SHOWS_PROOF.test(text);

      let status = 'missing';
      let reason = '';
      if (!text) {
        status = 'missing';
      } else if (coverage >= 0.6 && !negated && !stillToDo && !claimedDone) {
        status = 'match';
      } else if (negated && coverage >= 0.4) {
        status = 'contradicted';
        reason = 'The reply says the opposite of this detail in the handoff.';
      } else if (negated) {
        status = 'review';
        reason = 'The reply contradicts this detail in the handoff.';
      } else if (stillToDo) {
        status = 'review';
        reason = 'The handoff says this already works, but the reply plans to build it.';
      } else if (claimedDone) {
        status = 'review';
        reason = 'The handoff has no evidence that this was fixed. Ask for a rebuild or a test result.';
      } else if (coverage > 0) {
        status = 'review';
        reason = 'Only part of this detail appears in the reply.';
      }

      return {
        id: item.id,
        question: item.question,
        expected: item.answer,
        status,
        label: LABELS[status],
        reason,
        excerpt: status === 'missing' ? '' : bestExcerpt(text, expected),
        turnId: item.turnId,
        source: item.line || item.answer,
        chatTitle: item.chatTitle || '',
      };
    });
  }

  function allMatch(results) {
    return Boolean(results && results.length) && results.every((result) => result.status === 'match');
  }

  /** One paste-ready correction from the details the user approved. */
  function correctionText(items, selectedIds, options) {
    const wanted = new Set(Array.isArray(selectedIds) ? selectedIds : []);
    const picked = (items || []).filter((item) => wanted.has(item.id) && normalize(item.answer));
    if (!picked.length) return '';
    const lines = ['Correction for the handoff:', ''];
    for (const item of picked) lines.push(`- ${normalize(item.answer)}`);
    lines.push('', 'Please update your plan to match these details.');
    return safe(lines.join('\n'), options);
  }

  CH.checkup = {
    LIMIT,
    LABELS,
    suggest,
    questionsText,
    check,
    allMatch,
    correctionText,
    // Exposed for tests and for any later reuse.
    conceptsOf,
    sentencesOf,
    classify,
  };
})();
