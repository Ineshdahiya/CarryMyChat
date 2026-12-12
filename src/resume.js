/*
 * CarryMyChat — Resume project.
 *
 * A Universal Handoff moves one chat. Resuming a project has to answer a
 * different question: "where exactly did the work stop, and what does the next
 * AI need to pick it up?" That means the last unfinished task comes first, the
 * state of the work is labelled by how it is known, and the files are separated
 * by what a receiver can actually do with them:
 *
 *   workspace   files in the folder I picked — paths and, optionally, text
 *   attachment  bytes from the old chat, downloadable one at a time
 *   code        fenced blocks and patches lifted out of the messages
 *
 * Everything here is pure: objects in, strings and plain objects out. The panel
 * renders it, content.js packages it, and the tests can read the exact text that
 * would be pasted. No DOM, no chrome.*, no network.
 *
 * Load order: shared.js, handoff.js, bundle.js, universal.js, projects.js,
 * codeblocks.js, then this file.
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});

  const VERSION = '0.16.1';
  const FORMAT = 'chat-handoff.resume';
  const SCHEMA_VERSION = '1.1';

  const LIMITS = {
    // The compact resume brief a browser chat receives in one paste.
    limit: 7000,
    minLimit: 600,
    maxLimit: 50000,
    excerptChars: 500,
    excerpts: 3,
    // Workspace files compared against historical code.
    compareFiles: 24,
    compareChars: 40000,
    claims: 8,
  };

  const CONTINUATION =
    /^(?:go on|continue|carry on|proceed|keep going|go ahead|do it|yes|yep|yeah|sure|ok(?:ay)?|next|please continue|sounds good|thanks|thank you)[.!]*$/i;

  const CHANGE_CLAIM =
    /\b(fixed|patched|updated|changed|added|removed|refactored|wrote|saved|committed|pushed|deployed|merged|shipped|renamed|moved|wired|implemented|replaced)\b/i;

  const PROPOSAL =
    /\b(you (?:should|could|can)|we (?:should|could|can)|next step|i would|i'd|suggest|propose|let's|we need to|to fix this)\b/i;

  const CONFIRMATION =
    /\b(works|working|fixed|great|perfect|thanks|thank you|confirmed|merged|applied|looks good|done|that did it|nice)\b/i;

  const BLOCKER =
    /\b(error|fails?|failing|blocked|cannot|can't|doesn't work|not working|missing|crash(?:es|ed)?|403|404|500)\b/i;

  const UNFINISHED =
    /\b(still (?:need|needs|missing|broken|failing)|not yet|remaining|left to do|todo|unfinished|pending|haven't|have not|didn't yet|did not yet)\b/i;

  const DECISION_LINE =
    /^(?:[-*>]\s*)?(?:decision|decided|we(?:'| a)re using|we'll use|chose|use)\b[:\s-]/i;

  const ATTEMPT_LINE =
    /\b(tried|attempted|didn't work|did not work|still fails|still broken|rolled back|reverted|failed)\b/i;

  const STATUS_LABELS = {
    embedded: 'text embedded',
    attach: 'can attach',
    path: 'repo path only',
    archive: 'archive only',
    unavailable: 'unavailable',
    unscanned: 'not scanned',
  };

  const EVIDENCE_LABELS = {
    proposed: 'proposed, not applied',
    claim: 'claimed, no evidence it reached the checkout',
    confirmed: 'user-confirmed in the old chat, checkout not inspected',
    verified: 'verified against a supplied file',
  };

  /* ------------------------------------------------------------------ *\
   * Small text helpers
   * ------------------------------------------------------------------ */

  const text = (value) => String(value == null ? '' : value);

  function clip(value, limit) {
    const body = text(value).replace(/\s+$/, '');
    if (body.length <= limit) return body;
    return `${body.slice(0, Math.max(0, limit - 1))}…`;
  }

  function oneLine(value, limit) {
    return clip(text(value).replace(/\s+/g, ' ').trim(), limit);
  }

  function basename(path) {
    return text(path).split('/').filter(Boolean).pop() || text(path);
  }

  function turnIdOf(turn, index) {
    return turn && turn.id ? String(turn.id) : `T${Number(index) + 1}`;
  }

  function roleWord(role) {
    if (role === 'user') return 'user';
    if (role === 'assistant') return 'assistant';
    return 'speaker';
  }

  function isContinuation(value) {
    return CONTINUATION.test(text(value).trim());
  }

  function countRoles(turns) {
    const counts = { user: 0, assistant: 0, unknown: 0 };
    for (const turn of turns || []) {
      const role = turn.role === 'user' || turn.role === 'assistant' ? turn.role : 'unknown';
      counts[role] += 1;
    }
    return counts;
  }

  function sizeText(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / 1048576).toFixed(1)} MB`;
  }

  function clean(value) {
    const body = text(value);
    if (CH.bundle && typeof CH.bundle.redact === 'function') return CH.bundle.redact(body).text;
    return body;
  }

  function mentions(value) {
    if (CH.projects && typeof CH.projects.mentionsOf === 'function') return CH.projects.mentionsOf(value);
    return [];
  }

  function normalisePath(value) {
    if (CH.projects && typeof CH.projects.normalizePath === 'function') {
      return CH.projects.normalizePath(value);
    }
    return text(value).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  }

  const ARCHIVE_EXT = /\.(zip|tar|gz|tgz|bz2|xz|7z|rar|jar|whl|war|ear|iso|dmg)$/i;

  function isTextPath(path) {
    if (CH.workspace && typeof CH.workspace.isTextPath === 'function') {
      return CH.workspace.isTextPath(path);
    }
    return /\.(md|txt|json|jsonc|ya?ml|toml|js|mjs|cjs|jsx|ts|tsx|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|cs|php|sh|bash|ps1|sql|css|scss|html?|xml|vue|svelte|ini|cfg)$/i.test(
      path,
    );
  }

  /* ------------------------------------------------------------------ *\
   * Input normalisation
   * ------------------------------------------------------------------ */

  /** All turns, newest chat last, each turn carrying its chat name. */
  function sourcesOf(input) {
    const settings = input || {};
    if (Array.isArray(settings.sources) && settings.sources.length) {
      const fromUniversal =
        CH.universal && typeof CH.universal.sourcesOf === 'function'
          ? CH.universal.sourcesOf({ sources: settings.sources })
          : null;
      if (fromUniversal) return fromUniversal;
      return settings.sources.map((source, index) => ({
        chat: text(source.chat || source.title || `Chat ${index + 1}`),
        site: text(source.site || ''),
        url: text(source.url || ''),
        savedAt: text(source.savedAt || ''),
        capture: source.capture || null,
        turns: (source.turns || []).map((turn, position) => ({
          ...turn,
          id: turnIdOf(turn, position),
          text: text(turn.text),
          files: turn.files || [],
        })),
      }));
    }
    const messages = settings.history || settings.messages || [];
    return [
      {
        chat: text(settings.title || 'Conversation'),
        site: text(settings.label || settings.site || ''),
        url: text(settings.url || ''),
        savedAt: text(settings.capturedAt || ''),
        turns: messages.map((turn, index) => ({
          ...turn,
          id: turnIdOf(turn, index),
          text: text(turn.text),
          files: turn.files || [],
        })),
      },
    ];
  }

  function allTurns(sources) {
    const out = [];
    for (const source of sources) {
      for (const turn of source.turns) out.push({ chat: source.chat, site: source.site, turn });
    }
    return out;
  }

  function projectOf(input) {
    const settings = input || {};
    const project = settings.project || {};
    const chats = Array.isArray(project.chats) ? project.chats : [];
    return {
      name: text(project.name || settings.title || ''),
      folder: text(project.folder || project.path || ''),
      start: text(project.start || ''),
      test: text(project.test || ''),
      url: text(project.url || ''),
      error: text(project.error || ''),
      note: text(settings.note || ''),
      chats,
    };
  }

  /** The task: my correction, else the pinned task, else the last real request. */
  function taskOf(input, sources) {
    const settings = input || {};
    const project = settings.project || {};
    const override = text(settings.taskOverride).trim();
    if (override) {
      return {
        text: override,
        status: text(project.task && project.task.status) || 'active',
        pinned: Boolean(project.task),
        chat: text(project.task && project.task.chatTitle),
        turnId: text(project.task && project.task.turnId),
        at: text(project.task && project.task.at),
        fromContinuation: false,
        lastMessage: '',
        corrected: true,
      };
    }

    if (project.task && text(project.task.text).trim()) {
      return {
        text: text(project.task.text).trim(),
        status: text(project.task.status || 'active'),
        pinned: true,
        chat: text(project.task.chatTitle || project.task.chat),
        turnId: text(project.task.turnId),
        at: text(project.task.at),
        fromContinuation: false,
        lastMessage: '',
        corrected: false,
      };
    }

    const ordered = [...sources].sort((a, b) => text(a.savedAt).localeCompare(text(b.savedAt)));
    const userTurns = [];
    for (const source of ordered) {
      for (const turn of source.turns) {
        if (turn.role === 'user' && text(turn.text).trim()) userTurns.push({ source, turn });
      }
    }
    const last = userTurns[userTurns.length - 1] || null;
    const substantive =
      [...userTurns].reverse().find((entry) => !isContinuation(entry.turn.text)) || last;
    if (!substantive) {
      return {
        text: '',
        status: 'active',
        pinned: false,
        chat: '',
        turnId: '',
        at: '',
        fromContinuation: false,
        lastMessage: '',
        corrected: false,
      };
    }
    const latest = last ? text(last.turn.text).trim() : '';
    const fromContinuation = Boolean(last && last !== substantive && isContinuation(latest));
    return {
      text: text(substantive.turn.text).trim(),
      status: 'active',
      pinned: false,
      chat: substantive.source.chat,
      turnId: substantive.turn.id,
      at: '',
      fromContinuation,
      lastMessage: fromContinuation ? latest : '',
      corrected: false,
    };
  }

  /**
   * Requests in the other chats that point somewhere else.
   *
   * Two chats in one project often carry different asks. The pinned task wins,
   * so the others are listed as superseded evidence — never as the task.
   */
  function otherTasks(input, sources, task) {
    const project = (input && input.project) || {};
    const activeText = oneLine(task.text, 400).toLowerCase();
    const out = [];
    const seen = new Set();
    const push = (entry) => {
      const key = oneLine(entry.text, 200).toLowerCase();
      if (!key || key === activeText || seen.has(key)) return;
      seen.add(key);
      out.push(entry);
    };

    for (const chat of project.chats || []) {
      if (task.chat && chat.title === task.chat) continue;
      const turns = (CH.projects && CH.projects.sortTurns
        ? CH.projects.sortTurns(chat.turns || [])
        : chat.turns || []
      ).filter((turn) => turn.role === 'user' && text(turn.text).trim());
      const substantive =
        [...turns].reverse().find((turn) => !isContinuation(turn.text)) || turns[turns.length - 1];
      if (!substantive) continue;
      push({
        text: clip(text(substantive.text).trim(), 400),
        chat: chat.title,
        turnId: substantive.id,
        status: 'superseded by the pinned task',
      });
    }

    if (!(project.chats || []).length) {
      // One chat: an older request that is clearly not the latest one is still
      // useful context, but only when the chat states it as a finished step.
      const ordered = [...sources].sort((a, b) => text(a.savedAt).localeCompare(text(b.savedAt)));
      const last = ordered[ordered.length - 1];
      if (last && !task.pinned) {
        for (const turn of last.turns) {
          if (turn.role !== 'user' || isContinuation(turn.text)) continue;
          const value = text(turn.text).trim();
          if (!value || value.length < 40) continue;
          if (oneLine(value, 400).toLowerCase() === activeText) continue;
          if (!/\b(also|bulk|batch|import|csv|download|library)\b/i.test(value)) continue;
          push({
            text: clip(value, 400),
            chat: last.chat,
            turnId: turn.id,
            status: 'earlier request in this chat — not the active task',
          });
        }
      }
    }
    return out.slice(0, 4);
  }

  function lastReplyOf(sources) {
    let found = { text: '', turnId: '', chat: '', role: '' };
    for (const source of sources) {
      for (const turn of source.turns) {
        if (text(turn.text).trim()) found = { text: turn.text, turnId: turn.id, chat: source.chat, role: turn.role };
      }
    }
    return found;
  }

  function lastAssistantOf(sources) {
    for (let index = sources.length - 1; index >= 0; index -= 1) {
      const source = sources[index];
      for (let at = source.turns.length - 1; at >= 0; at -= 1) {
        const turn = source.turns[at];
        if (turn.role === 'assistant' && text(turn.text).trim()) {
          return { text: turn.text, turnId: turn.id, chat: source.chat, source };
        }
      }
    }
    return null;
  }

  function deriveOf(input, sources) {
    const turns = [];
    for (const source of sources) for (const turn of source.turns) turns.push(turn);
    if (CH.bundle && typeof CH.bundle.derive === 'function') return CH.bundle.derive(turns, {});
    return { goal: '', nextStep: '', latestAssistant: '', latestAssistantTurn: '' };
  }

  /* ------------------------------------------------------------------ *\
   * Commands and the first check
   * ------------------------------------------------------------------ */

  const COMMAND_PATTERNS = [
    /(?:^|\s)(\.\/[\w./-]+\.sh)(?:\s|$)/,
    /(?:^|\s)(npm (?:run )?[\w:-]+)(?:\s|$)/,
    /(?:^|\s)(pnpm (?:run )?[\w:-]+)(?:\s|$)/,
    /(?:^|\s)(yarn [\w:-]+)(?:\s|$)/,
    /(?:^|\s)(bun (?:run )?[\w:-]+)(?:\s|$)/,
    /(?:^|\s)(pytest(?: -q)?)(?:\s|$)/,
    /(?:^|\s)(python3? -m pytest(?: -q)?)(?:\s|$)/,
    /(?:^|\s)(cargo (?:test|build|run))(?:\s|$)/,
    /(?:^|\s)(go test \.\/\.\.\.)(?:\s|$)/,
    /(?:^|\s)(make [\w:-]+)(?:\s|$)/,
  ];

  function commandsOf(input, task) {
    const project = (input && input.project) || {};
    let start = text(project.start).trim();
    let test = text(project.test).trim();
    const found = { start: false, test: false };
    const haystack = [
      task.text || '',
      ...(input && input.workspace && input.workspace.readme ? [text(input.workspace.readme).slice(0, 6000)] : []),
    ].join('\n');

    if (!start || !test) {
      for (const pattern of COMMAND_PATTERNS) {
        const match = pattern.exec(haystack);
        if (!match) continue;
        const command = match[1].trim();
        if (/test|pytest|jest|vitest|check|lint/i.test(command)) {
          if (!test) {
            test = command;
            found.test = true;
          }
        } else if (!start) {
          start = command;
          found.start = true;
        }
        if (start && test) break;
      }
    }

    const folder = text(project.folder).trim();
    const firstCheck = test
      ? `Run \`${test}\` in ${folder ? `\`${folder}\`` : 'the checkout'} before changing anything, and quote its output.`
      : 'Open the files named below in the checkout and confirm they still look like the last known state before editing.';

    return {
      start: start || '',
      test: test || '',
      startSource: start ? (found.start ? 'found in the old chat' : 'set for this project') : '',
      testSource: test ? (found.test ? 'found in the old chat' : 'set for this project') : '',
      folder,
      firstCheck,
      known: Boolean(start || test),
    };
  }

  /* ------------------------------------------------------------------ *\
   * Evidence: claims versus what a supplied file shows
   * ------------------------------------------------------------------ */

  function codeFrom(input, sources) {
    if (Array.isArray(input && input.code) && input.code.length) {
      return input.code.map((entry) => ({
        path: normalisePath(entry.path.replace(/^code\//, '')),
        archivePath: text(entry.path),
        kind: text(entry.kind || 'file'),
        turnId: text(entry.turnId || entry.turn || ''),
        text: text(entry.text),
        lang: text(entry.lang || ''),
      }));
    }
    if (!CH.codeblocks || typeof CH.codeblocks.extract !== 'function') return [];
    const out = [];
    for (const item of allTurns(sources)) {
      for (const block of CH.codeblocks.extract({ ...item.turn, id: item.turn.id })) {
        out.push({ ...block, path: normalisePath(block.path), archivePath: `code/${block.path}`, text: text(block.text) });
      }
    }
    return out;
  }

  /** Path -> text, from what the caller read out of the picked folder. */
  function workspaceTexts(input) {
    const workspace = (input && input.workspace) || {};
    const map = new Map();
    const add = (path, value) => {
      const key = normalisePath(path);
      if (!key) return;
      const body = text(value);
      if (!body) return;
      if (body.length > LIMITS.compareChars) return;
      map.set(key, body);
    };
    if (workspace.texts && typeof workspace.texts === 'object') {
      for (const [path, value] of Object.entries(workspace.texts)) add(path, value);
    }
    for (const file of workspace.embedded || []) add(file.path, file.text);
    for (const entry of workspace.entries || []) if (entry.text) add(entry.path, entry.text);
    return map;
  }

  function workspacePaths(input) {
    const workspace = (input && input.workspace) || {};
    const paths = new Map();
    for (const entry of workspace.entries || []) {
      const key = normalisePath(entry.path);
      if (!key) continue;
      paths.set(key, Number(entry.size) || 0);
    }
    return paths;
  }

  function lastCodeFor(code, path) {
    const key = normalisePath(path).toLowerCase();
    const matches = code.filter((entry) => normalisePath(entry.path).toLowerCase() === key);
    return matches[matches.length - 1] || null;
  }

  function looksLikeHtmlPage(value) {
    return /<html|<!doctype/i.test(text(value).slice(0, 200));
  }

  /** Run the last assistant reply through the files we actually have. */
  function evidenceOf(input, sources) {
    const code = codeFrom(input, sources);
    const texts = workspaceTexts(input);
    const paths = workspacePaths(input);
    const assistant = lastAssistantOf(sources);
    const evidence = [];
    if (!assistant) return { evidence, code, texts, paths };

    const lines = text(assistant.text).split('\n');
    for (const raw of lines) {
      const line = raw.replace(/^[-*>\s]+/, '').trim();
      if (line.length < 12 || line.length > 600) continue;
      if (!CHANGE_CLAIM.test(line)) continue;
      const named = mentions(line);
      const proposed = PROPOSAL.test(line);
      let kind = proposed ? 'proposed' : 'claim';
      const notes = [];
      if (named.length) {
        for (const path of named.slice(0, 3)) {
          const key = normalisePath(path);
          const block = lastCodeFor(code, key);
          const current = texts.get(key);
          if (current != null && block && block.text.trim()) {
            const needle = block.text.trim().slice(0, 160);
            if (needle && current.includes(needle)) {
              kind = 'verified';
              notes.push(`text from turn ${block.turnId || assistant.turnId} is present in \`${key}\``);
            } else {
              notes.push(
                `\`${key}\` exists but the code in the old chat differs from the supplied file — treat that snippet as historical`,
              );
            }
          } else if (current != null) {
            notes.push(`\`${key}\` exists in the supplied folder; nothing here proves this change is in it`);
          } else if (paths.size) {
            notes.push(`\`${key}\` is not in the supplied folder`);
          } else {
            notes.push(`\`${key}\` was not checked against a checkout`);
          }
        }
      } else {
        notes.push('no file was named, so the change cannot be checked');
      }

      // The user's next message is the closest thing to confirmation.
      if (kind !== 'verified') {
        const confirmed = userConfirmationAfter(sources, assistant);
        if (confirmed) {
          kind = 'confirmed';
          notes.push(`you replied “${oneLine(confirmed.text, 60)}” (turn ${confirmed.turnId})`);
        }
      }

      evidence.push({
        text: oneLine(line, 300),
        kind,
        label: EVIDENCE_LABELS[kind],
        turnId: assistant.turnId,
        chat: assistant.chat,
        paths: named.slice(0, 3),
        note: notes.join('; '),
      });
      if (evidence.length >= LIMITS.claims) break;
    }

    return { evidence, code, texts, paths };
  }

  function userConfirmationAfter(sources, assistant) {
    let seen = false;
    for (const source of sources) {
      for (const turn of source.turns) {
        if (!seen) {
          if (turn.id === assistant.turnId) seen = true;
          continue;
        }
        if (turn.role !== 'user') continue;
        if (CONFIRMATION.test(text(turn.text))) return { text: text(turn.text), turnId: turn.id };
        return null;
      }
    }
    return null;
  }

  /* ------------------------------------------------------------------ *\
   * State of the work
   * ------------------------------------------------------------------ */

  function blockerOf(input, sources, assistant) {
    const project = (input && input.project) || {};
    if (text(project.error).trim()) {
      return { text: oneLine(project.error, 300), turnId: '', chat: '', origin: 'entered for this project' };
    }
    if (!assistant) return null;
    const line = text(assistant.text)
      .split('\n')
      .map((entry) => entry.replace(/^[-*>\s]+/, '').trim())
      .find((entry) => entry.length > 12 && entry.length < 300 && BLOCKER.test(entry));
    if (!line) return null;
    return { text: oneLine(line, 300), turnId: assistant.turnId, chat: assistant.chat, origin: 'last reply' };
  }

  function unfinishedOf(input, sources, assistant, evidence, texts, code) {
    const out = [];
    if (assistant) {
      for (const raw of text(assistant.text).split('\n')) {
        const line = raw.replace(/^[-*>\s]+/, '').trim();
        if (line.length < 12 || line.length > 300) continue;
        if (!UNFINISHED.test(line)) continue;
        out.push({ text: oneLine(line, 240), turnId: assistant.turnId });
        if (out.length >= 4) break;
      }
    }

    // A patch in the chat that differs from the current file is unfinished work
    // in the most concrete sense there is.
    for (const [path, current] of texts) {
      const block = lastCodeFor(code, path);
      if (!block || !block.text.trim()) continue;
      const needle = block.text.trim().slice(0, 160);
      if (needle && current.includes(needle)) continue;
      out.push({
        text: `\`${path}\` in the chat (turn ${block.turnId || '?'}) differs from the file in the folder; decide which version is current`,
        turnId: block.turnId,
      });
      if (out.length >= 5) break;
    }

    if (!out.length) {
      for (const item of evidence) {
        if (item.kind === 'claim' || item.kind === 'proposed') {
          out.push({ text: `Not confirmed in a checkout: ${item.text}`, turnId: item.turnId });
          if (out.length >= 3) break;
        }
      }
    }
    return out;
  }

  function scanLines(sources, pattern, limit) {
    const hits = [];
    for (const source of sources) {
      for (const turn of source.turns) {
        for (const raw of text(turn.text).split('\n')) {
          const line = raw.trim();
          if (line.length < 8 || line.length > 400) continue;
          if (!pattern.test(line)) continue;
          hits.push({
            id: turn.id,
            chat: source.chat,
            role: turn.role,
            text: line.replace(/^[-*>\s]+/, ''),
          });
        }
      }
    }
    return hits.slice(-limit);
  }

  /* ------------------------------------------------------------------ *\
   * Files: workspace, attachments, code
   * ------------------------------------------------------------------ */

  function planOf(input, sources) {
    if (!CH.projects || typeof CH.projects.planFiles !== 'function') return null;
    const workspace = (input && input.workspace) || {};
    const entries = workspace.entries || [];
    if (!entries.length) return null;
    const task = text(input && input.taskOverride) || text(input && input.project && input.project.task && input.project.task.text);
    const recent = [];
    for (const source of sources) {
      for (const turn of source.turns.slice(-4)) recent.push(turn.text);
    }
    return CH.projects.planFiles({
      text: [task, ...recent].filter(Boolean).join('\n'),
      folder: text(workspace.source || ''),
      entries,
    });
  }

  /**
   * One table for the three sources, with the action a receiver can take.
   */
  function fileRows(input, sources) {
    const settings = input || {};
    const workspace = settings.workspace || {};
    const embedPaths = new Set((settings.embedPaths || []).map(normalisePath));
    const selected = new Set(
      (workspace.selected || (settings.project && settings.project.selectedPaths) || []).map(
        normalisePath,
      ),
    );
    const entries = new Map();
    for (const entry of workspace.entries || []) {
      const key = normalisePath(entry.path);
      if (key) entries.set(key, entry);
    }
    const rows = [];
    const seen = new Set();
    const push = (row) => {
      const key = `${row.source}:${row.path || row.name}:${row.turnId || ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      rows.push(row);
    };

    const code = codeFrom(settings, sources);
    const texts = workspaceTexts(settings);

    // 1. The selected folder.
    const wanted = selected.size ? [...selected] : [];
    for (const path of wanted) {
      const entry = entries.get(path);
      const known = entry != null;
      const binary = !isTextPath(path) || ARCHIVE_EXT.test(path);
      const embedded = embedPaths.has(path);
      let status = 'path';
      let reason = '';
      if (!known) {
        status = 'unavailable';
        reason = 'not in the selected folder any more — choose the folder again';
      } else if (binary) {
        status = 'unscanned';
        reason = ARCHIVE_EXT.test(path)
          ? 'nested archive — not unpacked or scanned'
          : 'binary file — contents not read or scanned';
      } else if (embedded) {
        status = 'embedded';
        reason = 'text is in the brief';
      }
      push({
        source: 'workspace',
        path,
        name: basename(path),
        bytes: known ? Number(entry.size || entry.bytes) || 0 : 0,
        status,
        reason,
        embeddable: known && !binary,
        selected: true,
        language: '',
      });
    }

    // Files in the folder that were left out on purpose still get a row when
    // they cannot be inspected: a binary or a nested archive is a decision, not
    // something to hide.
    let scanned = 0;
    for (const [path, size] of entries) {
      if (selected.has(path) || scanned >= 8) continue;
      if (!ARCHIVE_EXT.test(path) && isTextPath(path)) continue;
      scanned += 1;
      push({
        source: 'workspace',
        path,
        name: basename(path),
        bytes: size,
        status: 'unscanned',
        reason: 'not in this handoff — binary or nested archive, contents not scanned; include it if the task needs it',
        embeddable: false,
      });
    }

    // 2. Bytes from the old chat.
    const artifacts = Array.isArray(settings.artifacts) ? settings.artifacts : [];
    const failures = Array.isArray(settings.failures) ? settings.failures : [];
    for (const artifact of artifacts) {
      const path = text(artifact.path || artifact.name);
      push({
        source: 'attachment',
        path,
        name: text(artifact.name || basename(path)),
        bytes: Number(artifact.bytes) || 0,
        status: artifact.data || artifact.status === 'downloaded' ? 'attach' : 'unavailable',
        reason: artifact.notes || (artifact.alsoFrom && artifact.alsoFrom.length
          ? `also referenced by ${artifact.alsoFrom.join(', ')}`
          : ''),
        turnId: text(artifact.sourceTurn || artifact.turnId || ''),
        version: Number(artifact.version) || 1,
        origin: text(artifact.origin || artifact.url || ''),
        embeddable: false,
      });
    }
    for (const failure of failures) {
      push({
        source: 'attachment',
        path: text(failure.name),
        name: text(failure.name),
        bytes: 0,
        status: 'unavailable',
        reason: `expired or failed: ${text(failure.reason || 'unknown reason')} — supply a replacement by picking the file yourself`,
        turnId: text(failure.sourceTurn || ''),
        origin: text(failure.url || ''),
        embeddable: false,
      });
    }
    if (!artifacts.length && !failures.length) {
      for (const item of allTurns(sources)) {
        for (const file of item.turn.files || []) {
          push({
            source: 'attachment',
            path: text(file.name),
            name: text(file.name),
            bytes: 0,
            status: 'attach',
            reason: file.url
              ? 'still linked in the old chat — download it before the link expires'
              : 'no download link on the page; only its name was captured',
            turnId: item.turn.id,
            origin: text(file.url || ''),
            embeddable: false,
          });
        }
      }
    }

    // 3. Code and patches from the messages.
    for (const block of code) {
      const path = normalisePath(block.path);
      const current = texts.get(path);
      const historical = current != null && block.text.trim()
        ? !current.includes(block.text.trim().slice(0, 160))
        : false;
      push({
        source: 'code',
        path,
        name: basename(path),
        archivePath: block.archivePath,
        bytes: block.text.length,
        status: 'archive',
        reason: historical
          ? 'historical snippet — it differs from the file in your folder; both versions are kept'
          : block.kind === 'snippet'
            ? 'unnamed snippet — the message gave it no path; kept under code/snippets/ with its turn number'
            : 'extracted from the transcript; unpack the archive to read it',
        turnId: block.turnId,
        kind: block.kind,
        historical,
        sameAsWorkspace: current != null && !historical,
        embeddable: false,
      });
    }

    // 4. Paths named in the task that cannot be resolved.
    const plan = planOf(settings, sources);
    if (plan) {
      for (const item of plan.ambiguous) {
        push({
          source: 'workspace',
          path: item.mention,
          name: basename(item.mention),
          bytes: 0,
          status: 'unavailable',
          reason: `ambiguous: ${item.candidates.length} files match (${item.candidates.slice(0, 3).join(', ')})`,
          embeddable: false,
        });
      }
      for (const mention of plan.missing) {
        push({
          source: 'workspace',
          path: mention,
          name: basename(mention),
          bytes: 0,
          status: 'unavailable',
          reason: 'named in the task but not found in the selected folder',
          embeddable: false,
        });
      }
    }

    return { rows, plan };
  }

  function fileSummary(rows) {
    const counts = { embedded: 0, attach: 0, path: 0, archive: 0, unavailable: 0, unscanned: 0 };
    for (const row of rows) {
      if (counts[row.status] == null) counts[row.status] = 0;
      counts[row.status] += 1;
    }
    return counts;
  }

  function fileManifest(input, sources) {
    const list = Array.isArray(sources) ? sources : sourcesOf(input || {});
    const { rows } = fileRows(input || {}, list);
    return {
      generatedAt: text(input && input.capturedAt) || new Date().toISOString(),
      project: text(input && input.project && input.project.name),
      files: rows.map((row) => ({
        path: row.path,
        name: row.name,
        source: row.source,
        status: row.status,
        bytes: row.bytes || 0,
        turnId: row.turnId || '',
        version: row.version || 1,
        archivePath: row.archivePath || '',
        note: row.reason || '',
        historical: Boolean(row.historical),
      })),
      counts: fileSummary(rows),
      capture: captureOf(input, list),
    };
  }

  /* ------------------------------------------------------------------ *\
   * Capture status
   * ------------------------------------------------------------------ */

  function captureOf(input, sources) {
    const list = Array.isArray(sources) ? sources : sourcesOf(input || {});
    const capture = (input && input.capture) || {};
    const turns = [];
    for (const source of sources) for (const turn of source.turns) turns.push(turn);
    const counts = countRoles(turns);
    const gaps = Array.isArray(capture.gaps) ? capture.gaps.slice(0, 5) : [];
    const imported = capture.imported || null;
    const importedTurns = imported && Number(imported.turns) ? Number(imported.turns) : 0;

    // Saved chats can each have been read differently. A resume is only as
    // complete as its weakest chat, and a chat with no recorded capture cannot
    // claim the start was reached.
    const chatStatuses = list
      .filter((source) => source.capture)
      .map((source) => ({
        chat: source.chat,
        status: source.capture.reachedStart && !source.capture.partial ? 'complete' : 'partial',
        turns: Number(source.capture.turns) || source.turns.length,
        imported: source.capture.imported || null,
      }));
    const partialChats = chatStatuses.filter((item) => item.status === 'partial');
    const chatImported = chatStatuses.reduce(
      (total, item) => total + Number((item.imported && item.imported.turns) || 0),
      0,
    );

    // A capture is complete only when the page reached the start of the branch.
    const reachedStart =
      capture.reachedStart === true ||
      (capture.partial === false && capture.reachedStart !== false && !importedTurns);
    const partial = !(reachedStart && !gaps.length && !importedTurns) || partialChats.length > 0;
    return {
      status: partial ? 'partial' : 'complete',
      reachedStart: reachedStart && !partialChats.length,
      partial,
      sources: chatStatuses,
      method: text(capture.method || 'scroll passes up the conversation'),
      stopReason: text(capture.stopReason || ''),
      scrollPasses: Number((capture.counts && capture.counts.scrollPasses) || capture.passes) || 0,
      total: turns.length,
      user: counts.user,
      assistant: counts.assistant,
      unknown: counts.unknown,
      firstTurn: text(capture.firstTurn || (turns[0] && turnIdOf(turns[0], 0))),
      lastTurn: text(capture.lastTurn || (turns[turns.length - 1] && turnIdOf(turns[turns.length - 1], turns.length - 1))),
      importedTurns: importedTurns || chatImported,
      importedNote: imported ? text(imported.note || 'older turns were imported by hand') : '',
      gaps,
      warnings: Array.isArray(capture.warnings) ? capture.warnings.slice(0, 5) : [],
      resumeAvailable: Boolean(capture.partial) && !importedTurns,
    };
  }

  /**
   * The next step has to belong to the task that is actually pinned.
   *
   * A project can hold several chats, and the generic scan finds the last
   * "next step:" anywhere — which can be the older chat's instruction. When the
   * task came from a specific chat, that chat is scanned first; failing a
   * stated next step, the gap its last reply names is used.
   */
  function nextStepFor(sources, task, derived, assistant) {
    const NEXT = /\b(next step|next,|then run|now run|you should|to fix this|remaining step)\b/i;
    if (task.pinned && task.chat) {
      const source = sources.find((entry) => entry.chat === task.chat);
      if (source) {
        for (let index = source.turns.length - 1; index >= 0; index -= 1) {
          const turn = source.turns[index];
          if (turn.role !== 'assistant') continue;
          const lines = text(turn.text)
            .split('\n')
            .map((line) => line.replace(/^[-*\d.\s]+/, '').trim())
            .filter((line) => line.length > 12 && line.length < 300);
          const found = [...lines].reverse().find((line) => NEXT.test(line));
          if (found) {
            const marker = /(?:next step|next)\s*[:\-—]\s*/i.exec(found);
            return {
              text: marker ? found.slice(marker.index + marker[0].length) : found,
              turnId: turn.id,
              origin: `stated at the end of “${source.chat}”`,
            };
          }
        }
        const last = [...source.turns].reverse().find(
          (turn) => turn.role === 'assistant' && text(turn.text).trim(),
        );
        if (last) {
          const sentence = text(last.text)
            .split(/(?<=[.!?])\s+/)
            .map((line) => line.trim())
            .find(
              (line) =>
                line.length > 12 &&
                line.length < 300 &&
                /\b(not|isn't|still|yet|missing|unfinished)\b/i.test(line),
            );
          if (sentence) {
            return {
              text: `Close the gap named in the last reply: ${oneLine(sentence, 220)}`,
              turnId: last.id,
              origin: `the unfinished state “${source.chat}” ends on`,
            };
          }
        }
      }
    }
    return {
      text: text(derived.nextStep).trim(),
      turnId: text(derived.latestAssistantTurn),
      origin: 'stated at the end of the old chat',
    };
  }

  /* ------------------------------------------------------------------ *\
   * The checkpoint
   * ------------------------------------------------------------------ */

  function checkpoint(input) {
    const settings = input || {};
    const redactOn = settings.redact !== false;
    const safe = (value) => (redactOn ? clean(value) : text(value));
    const sources = sourcesOf(settings);
    const task = taskOf(settings, sources);
    const assistant = lastAssistantOf(sources);
    const derived = deriveOf(settings, sources);
    const { evidence, code, texts, paths } = evidenceOf(settings, sources);
    const project = projectOf(settings);
    const capture = captureOf(settings, sources);
    const files = fileRows(settings, sources);
    const commands = commandsOf(settings, task);
    const superseded = otherTasks(settings, sources, task);

    const aligned = nextStepFor(sources, task, derived, assistant);
    const nextText = text(settings.nextStepOverride).trim() || aligned.text;
    const nextStep = nextText
      ? {
          text: safe(nextText),
          turnId: text(aligned.turnId),
          origin: text(settings.nextStepOverride).trim()
            ? 'edited for this resume'
            : aligned.origin,
        }
      : {
          text: task.text
            ? `Start on the active task and report the first concrete step: ${oneLine(safe(task.text), 200)}`
            : 'Ask me what to work on; no task was captured.',
          turnId: '',
          origin: 'chosen because the old chat states no pending step',
        };

    const counts = countRoles(
      allTurns(sources).map((item) => item.turn),
    );

    const missing = [];
    if (capture.partial) {
      missing.push(
        capture.importedTurns
          ? `Older history was imported by hand (${capture.importedTurns} turns); the page never confirmed the start of the chat.`
          : 'The capture stopped before the start of the chat, so older turns may be missing.',
      );
    }
    if (!task.text) missing.push('No task could be read; the resume cannot start without one.');
    if (!files.rows.some((row) => row.source === 'workspace' && row.status !== 'unavailable')) {
      missing.push('No workspace file is selected, so file contents in the checkout are unknown.');
    }
    if (files.rows.some((row) => row.status === 'unavailable')) {
      missing.push('Some files are unavailable; their contents must be supplied by me before they can be trusted.');
    }
    if (!commands.known) missing.push('Start and test commands were not found; discover them in the repository.');
    missing.push('Nothing in this brief was run against the checkout; claims are labelled, not verified.');

    return {
      format: FORMAT,
      schemaVersion: SCHEMA_VERSION,
      generator: { name: 'CarryMyChat', version: VERSION },
      generatedAt: new Date().toISOString(),
      title: text(settings.title || project.name || sources[0].chat || 'Project'),
      task,
      superseded,
      lastReply: assistant
        ? { text: safe(assistant.text), turnId: assistant.turnId, chat: assistant.chat }
        : { text: '', turnId: '', chat: '' },
      lastResult: assistant
        ? {
            text: safe(oneLine(assistant.text.split('\n').filter(Boolean).slice(-1)[0] || assistant.text, 400)),
            turnId: assistant.turnId,
            chat: assistant.chat,
          }
        : { text: '', turnId: '', chat: '' },
      unfinished: unfinishedOf(settings, sources, assistant, evidence, texts, code).map((item) => ({
        ...item,
        text: safe(item.text),
      })),
      blocker: blockerOf(settings, sources, assistant),
      decisions: scanLines(sources, DECISION_LINE, 6).map((item) => ({ ...item, text: safe(item.text) })),
      attempts: scanLines(sources, ATTEMPT_LINE, 4).map((item) => ({ ...item, text: safe(item.text) })),
      nextStep: { ...nextStep, text: safe(nextStep.text) },
      commands,
      evidence: evidence.map((item) => ({ ...item, note: safe(item.note), text: safe(item.text) })),
      files: files.rows.map((row) => ({ ...row, reason: safe(row.reason) })),
      plan: files.plan
        ? { confirmed: files.plan.confirmed, ambiguous: files.plan.ambiguous, missing: files.plan.missing }
        : null,
      fileCounts: fileSummary(files.rows),
      capture,
      counts,
      project: {
        name: project.name,
        folder: project.folder,
        start: commands.start,
        test: commands.test,
        url: project.url,
        error: project.error,
      },
      note: safe(project.note),
      transcripts: {
        parts: Number(settings.transcriptParts) || 1,
      },
      missing,
      excerpts: buildExcerpts(sources, safe),
    };
  }

  function buildExcerpts(sources, safe) {
    const out = [];
    for (let index = sources.length - 1; index >= 0 && out.length < LIMITS.excerpts; index -= 1) {
      const source = sources[index];
      const turns = source.turns;
      const assistant =
        [...turns].reverse().find((turn) => turn.role === 'assistant' && text(turn.text).trim()) || null;
      const user =
        [...turns]
          .reverse()
          .find(
            (turn) => turn.role === 'user' && text(turn.text).trim() && !isContinuation(turn.text),
          ) || null;
      for (const turn of [user, assistant]) {
        if (!turn || out.length >= LIMITS.excerpts) continue;
        if (out.some((item) => item.turnId === turn.id)) continue;
        out.push({
          chat: source.chat,
          turnId: turn.id,
          role: turn.role,
          text: safe(clip(turn.text, LIMITS.excerptChars + 200)),
        });
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------ *\
   * The brief a browser AI receives
   * ------------------------------------------------------------------ */

  function quote(value, limit) {
    const body = clip(text(value).trim(), limit);
    if (!body) return '';
    return body
      .split('\n')
      .map((line) => (line ? `> ${line}` : '>'))
      .join('\n');
  }

  function evidenceLine(item) {
    return `- ${item.label}: “${item.text}” [${item.turnId}]${item.note ? ` — ${item.note}` : ''}`;
  }

  function briefBlocks(model) {
    const blocks = [];
    blocks.push(
      'You are resuming unfinished development work from another AI chat. This is a resume checkpoint, ' +
        'not a summary: it starts with the task I want finished, then what is known about the work, then ' +
        'which files exist and which do not. Read it all before acting.',
    );
    blocks.push(
      [
        'How to use it:',
        '- Start with the active task and keep the existing work; do not start the project over.',
        '- Every claim says how it is known. A claim from the old AI is not a verified change.',
        '- A path is not the file. Only text marked “text embedded” is in this message; ask me to attach anything else.',
        '- If a detail you need is missing, name it instead of inventing it.',
      ].join('\n'),
    );

    const taskLines = ['## 1. The task to finish', ''];
    taskLines.push(model.task.text || '_No task was captured. Ask me what to work on before changing anything._');
    taskLines.push('');
    if (model.task.text) {
      const origin = model.task.chat
        ? `“${model.task.chat}”${model.task.turnId ? ` · turn ${model.task.turnId}` : ''}`
        : 'this project';
      const bits = [
        model.task.corrected
          ? 'corrected by me for this resume'
          : model.task.pinned
            ? `pinned task — ${origin}`
            : `latest request in ${origin}`,
        `status ${model.task.status}`,
      ];
      if (model.task.pinned && model.task.at) bits.push(`pinned ${model.task.at}`);
      taskLines.push(`_(${bits.join(' · ')})_`);
    }
    if (model.task.fromContinuation) {
      taskLines.push('');
      taskLines.push(`My last message was only “${model.task.lastMessage}”, so the task is the request it approved.`);
    }
    if (model.superseded.length) {
      taskLines.push('');
      taskLines.push('Other requests in this project, kept only as history — none of them is the task now:');
      for (const item of model.superseded) {
        taskLines.push(`- “${oneLine(item.text, 200)}” [${item.turnId}] · “${item.chat}” · ${item.status}`);
      }
    }
    if (model.note) {
      taskLines.push('');
      taskLines.push(`Note from me: ${model.note}`);
    }
    const taskBlock = taskLines.join('\n');
    blocks.push(taskBlock);

    const state = ['## 2. Where the work stopped', ''];
    state.push('**Last reply in the old chat** — what it claimed, not what I verified:');
    state.push('');
    state.push(model.lastReply.text ? quote(model.lastReply.text, 900) : '_No reply was captured._');
    if (model.lastReply.turnId) state.push(`\n_Source: “${model.lastReply.chat}” · turn ${model.lastReply.turnId}._`);
    state.push('');
    state.push('**Unfinished:**');
    if (!model.unfinished.length) state.push('_Nothing was explicitly left unfinished; treat the task as open._');
    else for (const item of model.unfinished) state.push(`- ${item.text}${item.turnId ? ` [${item.turnId}]` : ''}`);
    state.push('');
    state.push('**Blocker:**');
    state.push(
      model.blocker
        ? `- ${model.blocker.text}${model.blocker.turnId ? ` [${model.blocker.turnId}]` : ''} (${model.blocker.origin})`
        : '_None reported._',
    );
    state.push('');
    state.push('**Next step proposed in the old chat:**');
    state.push(model.nextStep.text);
    state.push(`_(${model.nextStep.origin}${model.nextStep.turnId ? ` · turn ${model.nextStep.turnId}` : ''}; not performed.)_`);
    blocks.push(state.join('\n'));

    const evidence = ['## 3. Changes: what is claimed, confirmed, or verified', ''];
    if (!model.evidence.length) {
      evidence.push('_The last reply claims no code change, so there is nothing to reconcile._');
    } else {
      for (const item of model.evidence) evidence.push(evidenceLine(item));
      evidence.push('');
      evidence.push(
        'A “verified” line means the text from the chat also appears in a file I supplied. It does not mean the project builds or the tests pass.',
      );
    }
    blocks.push(evidence.join('\n'));

    const commands = ['## 4. Commands and first check', ''];
    commands.push(
      model.commands.folder ? `- Repository: \`${model.commands.folder}\`` : '- Repository: not named in the chat.',
    );
    commands.push(
      model.commands.start
        ? `- Start: \`${model.commands.start}\` (${model.commands.startSource})`
        : '- Start command: not known.',
    );
    commands.push(
      model.commands.test
        ? `- Test: \`${model.commands.test}\` (${model.commands.testSource})`
        : '- Test command: not known; find it in the repository.',
    );
    commands.push(`- First check before editing: ${model.commands.firstCheck}`);
    blocks.push(commands.join('\n'));

    const decisions = ['## 5. Decisions and errors that still matter', ''];
    if (model.decisions.length) {
      decisions.push('Decisions stated in the old chat:');
      for (const item of model.decisions) decisions.push(`- ${item.text} [${item.id}]`);
      decisions.push('');
    }
    if (model.attempts.length) {
      decisions.push('Already tried, do not simply repeat:');
      for (const item of model.attempts) decisions.push(`- ${item.text} [${item.id}]`);
    }
    if (!model.decisions.length && !model.attempts.length) decisions.push('_None stated._');
    blocks.push(decisions.join('\n'));

    const files = ['## 6. Files — read this before asking for one', ''];
    const groups = [
      ['Text embedded in this message (readable now)', model.files.filter((row) => row.status === 'embedded')],
      ['Bytes I can attach — the name alone is not the content', model.files.filter((row) => row.status === 'attach')],
      ['Verified paths in my repository (exist locally; you cannot open them)', model.files.filter((row) => row.status === 'path')],
      ['Historical code from the chat (in the archive; may differ from the checkout)', model.files.filter((row) => row.status === 'archive')],
      ['Unavailable, missing or ambiguous — do not assume these exist', model.files.filter((row) => row.status === 'unavailable')],
      ['Not scanned (binary or nested archive) — decide with me whether to include it', model.files.filter((row) => row.status === 'unscanned')],
    ];
    for (const [label, rows] of groups) {
      if (!rows.length) continue;
      files.push(`${label}:`);
      for (const row of rows) {
        const size = row.bytes ? ` · ${sizeText(row.bytes)}` : '';
        const from = row.turnId ? ` · turn ${row.turnId}` : '';
        const note = row.reason ? ` — ${row.reason}` : '';
        files.push(`- \`${row.path || row.name}\`${size}${from}${note}`);
      }
      files.push('');
    }
    if (!model.files.length) files.push('_No file is involved in this resume._');
    files.push(
      model.transcripts.parts > 1
        ? `The full conversation is ${model.transcripts.parts} numbered parts and is not pasted here; ask me for it if you need the earlier reasoning.`
        : 'The full conversation is a separate file; ask me for it if you need the earlier reasoning.',
    );
    blocks.push(files.join('\n'));

    const capture = ['## 7. Capture status', ''];
    capture.push(
      `- ${model.capture.total} turns captured (${model.capture.user} user, ${model.capture.assistant} AI)` +
        (model.capture.firstTurn ? `, ${model.capture.firstTurn}–${model.capture.lastTurn}` : ''),
    );
    capture.push(
      `- ${model.capture.status === 'complete' ? 'Complete: the page reached the start of this chat.' : 'Partial: the start of this chat was not reached; older turns may be missing.'}` +
        (model.capture.stopReason ? ` Stop reason: ${model.capture.stopReason}.` : ''),
    );
    if (model.capture.importedTurns) {
      capture.push(`- ${model.capture.importedTurns} older turns were imported by hand (${model.capture.importedNote}).`);
    }
    blocks.push(capture.join('\n'));

    if (model.excerpts.length) {
      const excerpts = ['## 8. Supporting excerpts (verbatim)', ''];
      for (const item of model.excerpts) {
        excerpts.push(`### [${item.turnId}] ${roleWord(item.role)} — “${item.chat}”`, '');
        excerpts.push(quote(item.text, LIMITS.excerptChars));
        excerpts.push('');
      }
      blocks.push(excerpts.join('\n').trimEnd());
    }

    const missing = ['## 9. Do not assume', ''];
    for (const item of model.missing) missing.push(`- ${item}`);
    blocks.push(missing.join('\n'));

    blocks.push(
      [
        '## 10. First reply I expect',
        '',
        '1. Restate the task in one line and say which existing work you are keeping.',
        '2. Say what you will inspect first, and name the exact path.',
        '3. Do not claim a change is in my checkout unless you can see it — ask me to paste the file if needed.',
        '4. If you cannot continue without a file or an answer, ask for exactly that one thing.',
      ].join('\n'),
    );

    const embedded = model.files.filter((row) => row.status === 'embedded' && row.text);
    for (const file of embedded) {
      blocks.push(`## Embedded file: \`${file.path}\`\n\n\`\`\`${fenceFor(file.path)}\n${file.text.replace(/\s+$/, '')}\n\`\`\``);
    }
    return blocks;
  }

  function fenceFor(path) {
    const ext = (/\.([a-z0-9]+)$/i.exec(text(path)) || [])[1] || '';
    const map = {
      js: 'js', jsx: 'jsx', ts: 'ts', tsx: 'tsx', mjs: 'js', cjs: 'js', py: 'python',
      rb: 'ruby', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', swift: 'swift',
      c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp', cs: 'csharp', php: 'php',
      sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell', sql: 'sql',
      json: 'json', jsonc: 'jsonc', yml: 'yaml', yaml: 'yaml', toml: 'toml',
      md: 'markdown', html: 'html', htm: 'html', css: 'css', scss: 'scss',
      vue: 'vue', svelte: 'svelte', xml: 'xml',
    };
    return map[ext.toLowerCase()] || '';
  }

  function limitOf(value) {
    const raw = Number(value);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return Math.min(LIMITS.maxLimit, Math.max(LIMITS.minLimit, Math.round(raw)));
  }

  /**
   * The copy-ready resume brief, split for a destination with a limit.
   *
   * @returns {{text: string, chunks: string[], model: object}}
   */
  function brief(input) {
    const model = checkpoint(input);
    // The embedded file text is attached to the table rows, not repeated here:
    // a resume brief stays small, the archive carries the bytes.
    const texts = workspaceTexts(input);
    const redactOn = !input || input.redact !== false;
    for (const row of model.files) {
      if (row.status !== 'embedded') continue;
      const body = texts.get(normalisePath(row.path));
      if (body) row.text = redactOn ? clean(body) : body;
    }
    const blocks = briefBlocks(model);
    // The task is the second block, straight after the one-line introduction,
    // so it lands in part 1 even when a tight limit needs numbered parts.
    const taskAt = blocks.findIndex((block) => block.startsWith('## 1. The task to finish'));
    if (taskAt > 1) blocks.splice(1, 0, blocks.splice(taskAt, 1)[0]);
    const limit = limitOf(input && input.limit) || LIMITS.limit;
    if (!limit) return { text: blocks.join('\n\n'), chunks: [blocks.join('\n\n')], model };

    const budget = Math.max(120, limit - 320);
    const groups = [];
    let current = [];
    let size = 0;
    for (const block of blocks) {
      if (current.length && size + block.length + 2 > budget) {
        groups.push(current);
        current = [];
        size = 0;
      }
      current.push(block);
      size += block.length + 2;
    }
    if (current.length) groups.push(current);
    const total = groups.length;
    const chunks = groups.map((group, index) => {
      if (total <= 1) return group.join('\n\n');
      const header = [
        `Resume checkpoint — part ${index + 1} of ${total}`,
        '',
        index === 0
          ? `This is ${total} messages because of a ${limit}-character limit. The task is below; wait for part ${total} before acting on details.`
          : `Continues part ${index}. The active task is still: ${oneLine(model.task.text, 140) || '(see part 1)'}`,
        '',
      ].join('\n');
      return header + group.join('\n\n');
    });
    return { text: chunks.join('\n\n---\n\n'), chunks, model };
  }

  /* ------------------------------------------------------------------ *\
   * The coding-agent brief
   * ------------------------------------------------------------------ */

  function agentBrief(input) {
    const model = checkpoint(input);
    const lines = [];
    lines.push(`# Resume project — ${model.title}`, '');
    lines.push(
      'You are taking over unfinished work in a real repository. The transcript this was written from ' +
        'is evidence, not a specification: inspect the checkout before editing, and treat the files on ' +
        'disk as the current state.',
    );
    lines.push('');
    lines.push('## Task', '');
    lines.push(model.task.text || '_No task captured — ask before changing anything._');
    lines.push('');
    if (model.task.text) {
      lines.push(
        `Source: ${model.task.chat ? `“${model.task.chat}”` : 'this project'}` +
          `${model.task.turnId ? ` · turn ${model.task.turnId}` : ''}` +
          `${model.task.pinned ? ' · pinned' : ''} · ${model.task.status}.`,
      );
    }
    if (model.superseded.length) {
      lines.push('');
      lines.push('Older requests in other chats — not the task:');
      for (const item of model.superseded) lines.push(`- “${oneLine(item.text, 180)}” [${item.turnId}] · “${item.chat}”`);
    }
    lines.push('');

    lines.push('## Before you edit', '');
    lines.push('1. Inspect your checkout: `git status`, then open every path in “Files to open”.');
    lines.push('2. Compare what those files contain with the last known state below. If they differ, my files win.');
    lines.push('3. Run the first check and quote its output before claiming anything is fixed.');
    lines.push('');
    lines.push('## Repository and commands', '');
    lines.push(model.commands.folder ? `- Checkout: \`${model.commands.folder}\`` : '- Checkout: the one you have open; say which directory it is.');
    lines.push(model.commands.start ? `- Start: \`${model.commands.start}\` (${model.commands.startSource})` : '- Start: not known from the chat.');
    lines.push(model.commands.test ? `- Test: \`${model.commands.test}\` (${model.commands.testSource})` : '- Test: not known; find it in the repository.');
    lines.push(`- **First verification step:** ${model.commands.firstCheck}`);
    lines.push('');

    lines.push('## Files to open (verified in my folder)', '');
    const paths = model.files.filter((row) => row.status === 'path' || row.status === 'embedded');
    if (paths.length) {
      for (const row of paths) lines.push(`- \`${row.path}\`${row.bytes ? ` (${sizeText(row.bytes)})` : ''}`);
    } else {
      lines.push('_No path was verified against my folder. Locate every path in the transcript yourself before trusting it._');
    }
    lines.push('');

    lines.push('## Known state', '');
    lines.push(`Last reply (turn ${model.lastReply.turnId || '?'}):`);
    lines.push('');
    lines.push(quote(model.lastReply.text, 700) || '_none_');
    lines.push('');
    lines.push('Unfinished:');
    if (model.unfinished.length) for (const item of model.unfinished) lines.push(`- ${item.text}${item.turnId ? ` [${item.turnId}]` : ''}`);
    else lines.push('- nothing was explicitly left open');
    lines.push('');
    lines.push(`Blocker: ${model.blocker ? model.blocker.text : 'none reported'}`);
    lines.push('');
    lines.push(`Next step proposed: ${model.nextStep.text}`);
    lines.push('');
    lines.push('## Evidence for the changes the old AI claimed', '');
    if (model.evidence.length) for (const item of model.evidence) lines.push(evidenceLine(item));
    else lines.push('- no code change was claimed');
    lines.push('');

    lines.push('## Decisions and attempts', '');
    if (model.decisions.length) for (const item of model.decisions) lines.push(`- decision: ${item.text} [${item.id}]`);
    if (model.attempts.length) for (const item of model.attempts) lines.push(`- tried: ${item.text} [${item.id}]`);
    if (!model.decisions.length && !model.attempts.length) lines.push('- none stated');
    lines.push('');

    lines.push('## Historical code versus the current files', '');
    const historical = model.files.filter((row) => row.source === 'code');
    if (historical.length) {
      lines.push('The archive carries these under `code/`. They are what the chat contained, not what is on disk.');
      for (const row of historical) {
        lines.push(
          `- \`${row.archivePath}\` ← \`${row.path}\` (turn ${row.turnId}${row.kind ? `, ${row.kind}` : ''})` +
            (row.historical ? ' — differs from my current file' : row.sameAsWorkspace ? ' — matches my current file' : ''),
        );
      }
    } else {
      lines.push('_No code block was extracted from the transcript._');
    }
    lines.push('');

    lines.push('## Evidence boundary', '');
    for (const item of model.missing) lines.push(`- ${item}`);
    lines.push('');

    lines.push('## The conversation', '');
    lines.push(
      `Transcript: ${model.capture.total} turns, ${model.capture.status} capture` +
        (model.transcripts.parts > 1 ? `, ${model.transcripts.parts} numbered parts` : '') +
        '. It is a separate file: read it for reasoning, not as a description of the code.',
    );
    lines.push('');
    return lines.join('\n');
  }

  /* ------------------------------------------------------------------ *\
   * Transcript import (when the page will not give up older history)
   * ------------------------------------------------------------------ */

  /**
   * Read a transcript this extension exported earlier (conversation.txt /
   * conversation.md / conversation-part-N.txt), so older turns can be added
   * when the page refuses to load them.
   */
  function parseTranscript(value) {
    const body = text(value).replace(/\r\n?/g, '\n');
    const turns = [];
    let chat = '';
    let current = null;
    let counter = 0;

    const flush = () => {
      if (!current) return;
      const content = current.lines.join('\n').trim();
      if (content) {
        turns.push({
          id: current.id,
          role: current.role,
          text: content,
          chat: current.chat,
          files: current.files,
        });
      }
      current = null;
    };

    for (const line of body.split('\n')) {
      const chatMatch = /^##\s+“(.+)”\s*$/.exec(line.trim());
      if (chatMatch) {
        flush();
        chat = chatMatch[1];
        continue;
      }
      const headed = /^###\s+\[([^\]]+)\]\s+(user|assistant|speaker)\b/i.exec(line.trim());
      const labelled = /^(user|assistant|you|ai)\s*:\s*(.+)$/i.exec(line.trim());
      const bracket = /^\[([^\]]+)\]\s*(user|assistant)\s*:\s*(.*)$/i.exec(line.trim());
      if (headed || labelled || bracket) {
        flush();
        counter += 1;
        const role = (headed ? headed[2] : labelled ? labelled[1] : bracket[2]).toLowerCase();
        current = {
          id: headed ? headed[1] : bracket ? bracket[1] : `I${counter}`,
          role: role === 'you' ? 'user' : role === 'ai' ? 'assistant' : role,
          chat,
          files: [],
          lines: labelled ? [labelled[2]] : bracket ? [bracket[3]] : [],
        };
        continue;
      }
      if (!current) continue;
      const attached = /^Attached:\s*(.+)$/i.exec(line.trim());
      if (attached) {
        current.files = attached[1]
          .split(',')
          .map((name) => ({ name: name.trim(), kind: 'file', url: '' }))
          .filter((file) => file.name);
        continue;
      }
      current.lines.push(line);
    }
    flush();
    return { turns, chats: [...new Set(turns.map((turn) => turn.chat).filter(Boolean))] };
  }

  /**
   * Put imported turns in front of the captured ones without duplicating.
   *
   * Ids are reassigned (`H1…`) so an imported `T3` cannot collide with a
   * captured `T3`; the original id is kept in `originId` for reference.
   */
  function mergeTranscript(existing, imported) {
    const current = Array.isArray(existing) ? existing : [];
    const incoming = (imported && imported.turns) || [];
    const known = new Set(
      current.map((turn) =>
        `${turn.role}|${text(turn.text).replace(/\s+/g, ' ').trim().slice(0, 160)}`,
      ),
    );
    const added = [];
    for (const turn of incoming) {
      const key = `${turn.role}|${text(turn.text).replace(/\s+/g, ' ').trim().slice(0, 160)}`;
      if (known.has(key)) continue;
      known.add(key);
      added.push({
        id: `H${added.length + 1}`,
        originId: turn.id,
        role: turn.role,
        text: turn.text,
        files: turn.files || [],
        imported: true,
      });
    }
    const merged = [...added, ...current];
    merged.forEach((turn, index) => {
      turn.index = index;
    });
    return { messages: merged, added: added.length };
  }

  /* ------------------------------------------------------------------ *\
   * Export
   * ------------------------------------------------------------------ */

  function checkpointMarkdown(input) {
    const model = checkpoint(input);
    const { chunks } = brief(input);
    const lines = [`# Resume checkpoint — ${model.title}`, ''];
    lines.push(`Generated ${model.generatedAt} · CarryMyChat ${VERSION}`, '');
    lines.push('## Task', '', model.task.text || '_none captured_', '');
    if (model.superseded.length) {
      lines.push('Not the task (older requests):', '');
      for (const item of model.superseded) lines.push(`- “${oneLine(item.text, 200)}” [${item.turnId}] · “${item.chat}”`);
      lines.push('');
    }
    lines.push('## State', '');
    lines.push(`- Last result: ${model.lastResult.text || '—'}${model.lastResult.turnId ? ` [${model.lastResult.turnId}]` : ''}`);
    lines.push(`- Blocker: ${model.blocker ? model.blocker.text : 'none reported'}`);
    lines.push(`- Next step: ${model.nextStep.text}`);
    lines.push(`- Commands: start ${model.commands.start || 'unknown'} · test ${model.commands.test || 'unknown'}`);
    lines.push(`- First check: ${model.commands.firstCheck}`);
    lines.push('');
    lines.push('## Evidence', '');
    if (model.evidence.length) for (const item of model.evidence) lines.push(evidenceLine(item));
    else lines.push('- no change was claimed');
    lines.push('');
    lines.push('## Files', '');
    lines.push('| Path | Source | Status | Size | Turn | Note |', '| --- | --- | --- | --- | --- | --- |');
    for (const row of model.files) {
      lines.push(
        `| \`${row.path || row.name}\` | ${row.source} | ${row.status} | ${row.bytes ? sizeText(row.bytes) : '—'} | ${row.turnId || '—'} | ${oneLine(row.reason || '', 90).replace(/\|/g, '\\|') || '—'} |`,
      );
    }
    lines.push('');
    lines.push('## Capture', '');
    lines.push(
      `- ${model.capture.total} turns (${model.capture.user} user, ${model.capture.assistant} AI) · ${model.capture.status}`,
    );
    for (const gap of model.capture.gaps) lines.push(`- ${gap}`);
    if (model.capture.importedTurns) lines.push(`- ${model.capture.importedTurns} turns imported from another transcript`);
    lines.push('');
    lines.push('## Copy-ready brief', '');
    lines.push(`The same checkpoint as ${chunks.length} paste-ready part(s):`, '');
    lines.push('```text');
    lines.push(chunks[0]);
    lines.push('```');
    if (chunks.length > 1) {
      lines.push('', `_${chunks.length - 1} more part(s) are in RESUME.txt._`);
    }
    lines.push('');
    return lines.join('\n');
  }

  CH.resume = {
    VERSION,
    FORMAT,
    SCHEMA_VERSION,
    LIMITS,
    STATUS_LABELS,
    EVIDENCE_LABELS,
    checkpoint,
    brief,
    agentBrief,
    fileRows,
    fileManifest,
    captureOf,
    taskOf,
    otherTasks,
    evidenceOf,
    parseTranscript,
    mergeTranscript,
    checkpointMarkdown,
    sourcesOf,
    commandsOf,
    isContinuation,
    sizeText,
  };
})();
