/*
 * CarryMyChat — compare a received AI reply with the original handoff.
 *
 * The reply can be typed text or text read from screenshots. This module is
 * deterministic and local: it compares content words, not meaning. It says
 * "Needs review" when the words are too different to be sure, and it never
 * prints a percentage or claims that it understood the reply.
 *
 *   items({model, messages})       ten context areas, with their evidence
 *   compare({model, reply})        { items, summary }
 *   correctionText(items, ids)     one paste-ready correction
 *
 * The ten areas come from the same context model the handoff uses, so the
 * comparison cannot point at a different task than the copy button.
 *
 * Pure: no DOM, no chrome.*, no network.
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});

  const VERSION = '0.16.0';

  const LABELS = {
    correct: 'Correct',
    partial: 'Partially understood',
    review: 'Needs review',
    missing: 'Missing',
    contradicted: 'Contradicted',
  };

  const GROUPS = {
    correct: 'ok',
    partial: 'warn',
    review: 'warn',
    contradicted: 'warn',
    missing: 'bad',
  };

  const AREAS = [
    { key: 'objective', title: 'Main project objective' },
    { key: 'request', title: 'Latest user request' },
    { key: 'completed', title: 'Completed work' },
    { key: 'pending', title: 'Pending work' },
    { key: 'decisions', title: 'Important decisions' },
    { key: 'preferences', title: 'User preferences' },
    { key: 'technical', title: 'Technical requirements' },
    { key: 'files', title: 'Existing code and files' },
    { key: 'blockers', title: 'Known errors and blockers' },
    { key: 'next', title: 'Expected next step' },
  ];

  const STOP = new Set(
    ('a about above after again against all also am an and any are as at be because been ' +
      'being below between both but by can could did do does doing down during each few for from ' +
      'had has have having he her here hers him his how i if in into is it its just like many me ' +
      'more most much my no nor not now of off on once only or other our out over own same she ' +
      'should so some such than that the their them then there these they this those through to ' +
      'too under until up very was we were what when where which while who whom why will with ' +
      'would you your yours ai carrymychat chatbridge chat handoff conversation project user please want wants need ' +
      'needs thing things way well fine new still also already next first last then today')
      .split(/\s+/),
  );

  const NEG = new Set(
    'not no never dont doesnt didnt isnt arent wasnt werent cant cannot wont wouldnt shouldnt without lack lacks lacking stop stops stopped removed remove'.split(
      ' ',
    ),
  );

  const WORK =
    /\b(already (?:works?|exists?|done|supported|shipped|built)|(?:is|are) (?:working|done|built|implemented)|works? (?:fine|now|today)|has (?:been )?(?:done|added|built)|successfully (?:works?|tested))\b/i;

  const PREFERENCE = /\b(must|never|always|only|prefer|make sure|don'?t forget|important|ensure)\b/i;

  const TECH =
    /\b(api|chrome|manifest|extension|file|files|code|build|compile|typescript|javascript|node|css|html|react|server|endpoint|token|permission|database|storage|test|tests|version)\b/i;

  function clean(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function clip(value, limit) {
    const body = clean(value);
    return body.length > limit ? `${body.slice(0, limit - 1)}…` : body;
  }

  function words(value) {
    return clean(value)
      .toLowerCase()
      .replace(/[^a-z0-9' ]+/g, ' ')
      .replace(/'/g, '')
      .split(/\s+/)
      .filter(Boolean);
  }

  function stem(word) {
    if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
    if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3);
    if (word.length > 4 && word.endsWith('ed')) return word.slice(0, -2);
    if (word.length > 4 && word.endsWith('es')) return word.slice(0, -2);
    if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
    return word;
  }

  const SYNONYMS = {
    add: 'add', adds: 'add', added: 'add', include: 'add', insert: 'add', attach: 'add',
    save: 'save', saves: 'save', saved: 'save', store: 'save', stores: 'save', keep: 'save',
    work: 'work', works: 'work', working: 'work', exist: 'work', exists: 'work',
    function: 'work', functional: 'work', done: 'work', complete: 'work', implemented: 'work',
    download: 'download', downloads: 'download', downloading: 'download', export: 'download',
    build: 'build', builds: 'build', create: 'build', implement: 'build', make: 'build',
    batch: 'bulk', bulk: 'bulk', fix: 'fix', fixes: 'fix', fixed: 'fix', correct: 'fix',
    error: 'fail', errors: 'fail', failed: 'fail', fails: 'fail', broken: 'fail',
    folder: 'library', section: 'library', library: 'library', must: 'must', required: 'must',
  };

  function canon(word) {
    return SYNONYMS[word] || SYNONYMS[stem(word)] || stem(word);
  }

  /** Content concepts of a line, in order, without duplicates. */
  function conceptsOf(value) {
    if (CH.checkup && typeof CH.checkup.conceptsOf === 'function') {
      return CH.checkup.conceptsOf(value);
    }
    const seen = new Set();
    const out = [];
    for (const word of words(value)) {
      if (STOP.has(word)) continue;
      const concept = canon(word);
      if (concept.length < 3 || seen.has(concept)) continue;
      seen.add(concept);
      out.push(concept);
    }
    return out;
  }

  function sentencesOf(value) {
    return String(value || '')
      .split(/\n+/)
      .flatMap((line) => line.split(/(?<=[.!?])\s+/))
      .map((line) => clean(line.replace(/^[>*\-\s]+/, '')))
      .filter((line) => line.length >= 8);
  }

  function turnIdOf(item) {
    const value = item && (item.turnId || item.id);
    return value ? String(value) : '';
  }

  function pushArea(out, area, entry, limit) {
    if (!entry) return;
    const body = clean(entry.text || entry.line || entry.answer || '');
    if (!body) return;
    if (out.filter((item) => item.area === area).length >= limit) return;
    out.push({
      area,
      text: body,
      turnId: turnIdOf(entry),
    });
  }

  /**
   * The ten context areas for this conversation. Empty areas are left out:
   * a handoff that says nothing about files should not accuse the reply of
   * forgetting them.
   */
  function items(input = {}) {
    const model = input.model || {};
    const out = [];
    if (model.objective) pushArea(out, 'objective', model.objective, 1);
    if (model.latestRequest) pushArea(out, 'request', model.latestRequest, 1);

    for (const entry of (model.completed || []).slice(-2)) pushArea(out, 'completed', entry, 2);
    for (const entry of (model.pending || []).slice(-2)) pushArea(out, 'pending', entry, 2);
    for (const entry of (model.decisions || []).slice(-3)) pushArea(out, 'decisions', entry, 3);

    const preferences = (model.decisions || []).filter((entry) => PREFERENCE.test(entry.text || ''));
    for (const entry of preferences.slice(-2)) pushArea(out, 'preferences', entry, 2);

    const technical = (model.decisions || []).filter((entry) => TECH.test(entry.text || ''));
    for (const entry of technical.slice(-2)) pushArea(out, 'technical', entry, 2);

    for (const file of (model.files || []).slice(0, 3)) {
      pushArea(out, 'files', { text: file.name, turnId: file.turnId }, 3);
    }

    for (const entry of (model.activeBlockers || []).slice(-2)) pushArea(out, 'blockers', entry, 2);
    if (model.nextStep) pushArea(out, 'next', { text: model.nextStep }, 1);

    return out.map((item, index) => ({
      ...item,
      id: `c${index + 1}`,
      title: (AREAS.find((area) => area.key === item.area) || {}).title || item.area,
      concepts: conceptsOf(item.text),
    }));
  }

  function negatedNear(tokens, index) {
    for (let i = Math.max(0, index - 4); i < index; i += 1) {
      if (NEG.has(tokens[i])) return true;
    }
    return false;
  }

  function bestExcerpt(reply, expected) {
    const list = sentencesOf(reply);
    if (!list.length) return clip(reply, 160);
    let best = '';
    let score = -1;
    for (const line of list) {
      const set = new Set(expected);
      const count = conceptsOf(line).filter((concept) => set.has(concept)).length;
      if (count > score) {
        score = count;
        best = line;
      }
    }
    return clip(best, 220);
  }

  /** One reply sentence that sounds like the opposite of an original line. */
  function contradictionExcerpt(reply, expected) {
    for (const line of sentencesOf(reply)) {
      const tokens = words(line);
      const found = conceptsOf(line);
      if (found.some((concept) => expected.includes(concept)) && tokens.some((word) => NEG.has(word))) {
        return clip(line, 220);
      }
    }
    return '';
  }

  function classifyOne(item, reply) {
    const expected = item.concepts;
    if (!expected.length) {
      return { status: 'review', reason: 'The handoff line has too few words to compare.' };
    }
    const tokens = words(reply);
    const found = new Set(tokens.map(canon));
    const matched = expected.filter((concept) => found.has(concept));
    const coverage = matched.length / expected.length;
    const negated = tokens.some((token, index) => expected.includes(canon(token)) && negatedNear(tokens, index));
    const contrary = contradictionExcerpt(reply, expected);

    // "Already works" told as work still to do is the classic mix-up.
    const stillToDo =
      item.area === 'completed' &&
      /\b(build|built|create|implement|develop|start|set up)\b/i.test(reply) &&
      !WORK.test(reply) &&
      !/\b(already|works?|working|exists?|supported|done)\b/i.test(reply);

    if ((negated || stillToDo) && coverage >= 0.34) {
      return {
        status: 'contradicted',
        reason:
          item.area === 'completed' && stillToDo
            ? 'The handoff says this already works; the reply plans to build it.'
            : 'The reply says the opposite of this handoff detail.',
        excerpt: contrary || bestExcerpt(reply, expected),
      };
    }
    if (coverage >= 0.64) {
      return { status: 'correct', reason: '', excerpt: bestExcerpt(reply, expected) };
    }
    if (coverage >= 0.34) {
      return {
        status: 'partial',
        reason: 'Only part of this handoff detail appears in the reply.',
        excerpt: bestExcerpt(reply, expected),
      };
    }
    if (coverage >= 0.12) {
      return {
        status: 'review',
        reason: 'A little of this detail appears, but the words are too different to be sure.',
        excerpt: bestExcerpt(reply, expected),
      };
    }
    return {
      status: 'missing',
      reason: 'This handoff detail does not appear in the reply.',
      excerpt: bestExcerpt(reply, expected),
    };
  }

  /**
   * @param {{model: object, reply: string}} input
   * @returns {{items: object[], summary: object}}
   */
  function compare(input = {}) {
    const reply = String(input.reply || '');
    const list = items(input).map((item) => {
      const result = classifyOne(item, reply);
      return {
        ...item,
        status: result.status,
        label: LABELS[result.status],
        group: GROUPS[result.status],
        reason: result.reason,
        excerpt: result.excerpt,
        replyHasText: Boolean(reply.trim()),
      };
    });

    const counts = { correct: 0, partial: 0, review: 0, missing: 0, contradicted: 0 };
    for (const item of list) counts[item.status] += 1;
    return {
      version: VERSION,
      items: list,
      counts,
      total: list.length,
      // Plain words, not a percentage: this is a check of wording, not meaning.
      summary:
        list.length === 0
          ? 'There is nothing in the handoff to compare yet.'
          : counts.correct === list.length
            ? 'Every checked detail is in the reply.'
            : `${counts.correct} of ${list.length} checked details are clearly in the reply. Review the rest before you continue.`,
    };
  }

  /** The checked details the user wants to correct. */
  function defaultSelection(results) {
    return (results || [])
      .filter((item) => item.status !== 'correct')
      .map((item) => item.id);
  }

  /**
   * One correction message from the details the user selected.
   * The opening matches the request pattern: what was missed, then the facts.
   */
  function correctionText(results, selectedIds, options = {}) {
    const wanted = new Set(Array.isArray(selectedIds) ? selectedIds : []);
    const picked = (results || []).filter((item) => wanted.has(item.id) && clean(item.text));
    if (!picked.length) return '';
    const lines = ['Some important context was missed.', ''];
    for (const item of picked) {
      const source = item.turnId ? ` (handoff turn ${item.turnId})` : '';
      lines.push(`- ${item.title}: ${clean(item.text)}${source}`);
      if (item.status === 'contradicted' && item.excerpt) {
        lines.push(`  Your reply said: “${item.excerpt}”`);
      }
    }
    lines.push('', 'Please correct your understanding and continue from these facts. Do not redo work that is already done.');
    const text = lines.join('\n');
    if (options.redact === false) return text;
    if (CH.bundle && typeof CH.bundle.redact === 'function') return CH.bundle.redact(text).text;
    return text;
  }

  CH.reply = {
    VERSION,
    LABELS,
    GROUPS,
    AREAS,
    items,
    compare,
    defaultSelection,
    correctionText,
    // Exposed for tests.
    conceptsOf,
  };
})();
