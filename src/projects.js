/*
 * CarryMyChat — local projects.
 *
 * A project is a folder-less container that ties together chats saved from
 * different AIs: a timeline of captures, one pinned task, and the files that
 * matter for that task. Everything lives in chrome.storage.local, so no server,
 * no account and no folder is required: saving a chat is one click.
 *
 * The functions that change a database take it and return a new one; nothing in
 * here reads the DOM, so the whole model is testable in Node. `load`/`save` are
 * the only functions that touch extension storage.
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});

  const STORAGE_KEY = 'chatHandoff.projects.v1';
  const MAX_SAVES_PER_CHAT = 20;
  const MAX_HANDOFFS = 20;

  // A bare acknowledgement answers the previous reply; it is never the task.
  const CONTINUATION =
    /^(?:go on|continue|carry on|proceed|keep going|go ahead|do it|yes|yep|yeah|sure|ok(?:ay)?|next|please continue|sounds good|thanks|thank you)[.!]*$/i;

  const TASK_STATUSES = ['active', 'done', 'superseded'];

  function stamp(date) {
    const when = date instanceof Date ? date : new Date(date || Date.now());
    const pad = (n) => String(n).padStart(2, '0');
    return (
      `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ` +
      `${pad(when.getHours())}:${pad(when.getMinutes())}`
    );
  }

  function uid(prefix) {
    const random =
      globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
        ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 10)
        : Math.random().toString(36).slice(2, 12);
    return `${prefix}_${random}`;
  }

  function clip(text, limit) {
    const value = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    if (value.length <= limit) return value;
    return `${value.slice(0, limit - 1)}…`;
  }

  function textOf(message) {
    return String((message && message.text) || '').trim();
  }

  function isContinuation(text) {
    return CONTINUATION.test(String(text || '').trim());
  }

  /* ------------------------------------------------------------------ *\
   * Shape
   * ------------------------------------------------------------------ */

  function emptyDb() {
    return { version: 1, projects: [] };
  }

  function normalizeTurn(raw, index) {
    const turn = raw && typeof raw === 'object' ? raw : {};
    return {
      id: String(turn.id || `T${Number(index) + 1}`),
      role: turn.role === 'user' || turn.role === 'assistant' ? turn.role : 'unknown',
      text: String(turn.text || ''),
      files: Array.isArray(turn.files)
        ? turn.files.map((file) => ({
            name: String((file && file.name) || 'attachment'),
            kind: (file && file.kind) || 'file',
            url: (file && file.url) || '',
          }))
        : [],
      seq: Number.isFinite(turn.seq) ? turn.seq : Number(index),
      savedAt: turn.savedAt || '',
    };
  }

  function normalizeChat(raw) {
    const chat = raw && typeof raw === 'object' ? raw : {};
    const turns = (Array.isArray(chat.turns) ? chat.turns : []).map(normalizeTurn);
    return {
      id: String(chat.id || uid('chat')),
      title: String(chat.title || 'Conversation'),
      site: String(chat.site || ''),
      url: String(chat.url || ''),
      firstSavedAt: chat.firstSavedAt || '',
      lastSavedAt: chat.lastSavedAt || '',
      turns,
      saves: Array.isArray(chat.saves) ? chat.saves.slice(-MAX_SAVES_PER_CHAT) : [],
      // How this chat was read, when the capture reported it. A resume has to
      // know whether the start of the chat was reached.
      capture: normalizeCapture(chat.capture),
    };
  }

  function normalizeCapture(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const counts = raw.counts || {};
    return {
      status: raw.status || (raw.partial ? 'partial' : 'complete'),
      reachedStart: raw.reachedStart === true,
      partial: Boolean(raw.partial),
      stopReason: String(raw.stopReason || ''),
      turns: Number(counts.turns || raw.turns) || 0,
      user: Number((raw.byRole && raw.byRole.user) || counts.user) || 0,
      assistant: Number((raw.byRole && raw.byRole.assistant) || counts.assistant) || 0,
      gaps: Array.isArray(raw.gaps) ? raw.gaps.slice(0, 5) : [],
      imported: raw.imported || null,
      at: String(raw.at || ''),
    };
  }

  function normalizeTask(raw) {
    if (!raw || !String(raw.text || '').trim()) return null;
    const status = TASK_STATUSES.includes(raw.status) ? raw.status : 'active';
    return {
      text: String(raw.text).trim(),
      status,
      chatId: String(raw.chatId || ''),
      chatTitle: String(raw.chatTitle || ''),
      turnId: String(raw.turnId || ''),
      at: raw.at || '',
      suggested: Boolean(raw.suggested),
    };
  }

  function normalizeProject(raw) {
    const project = raw && typeof raw === 'object' ? raw : {};
    return {
      id: String(project.id || uid('prj')),
      name: String(project.name || 'Untitled project').trim() || 'Untitled project',
      createdAt: project.createdAt || '',
      updatedAt: project.updatedAt || '',
      task: normalizeTask(project.task),
      chats: (Array.isArray(project.chats) ? project.chats : []).map(normalizeChat),
      files: (Array.isArray(project.files) ? project.files : [])
        .filter((file) => file && String(file.path || '').trim())
        .map((file) => ({
          path: String(file.path).trim(),
          selected: file.selected !== false,
          note: String(file.note || ''),
        })),
      handoffs: Array.isArray(project.handoffs) ? project.handoffs.slice(-MAX_HANDOFFS) : [],
    };
  }

  function normalize(db) {
    const base = db && typeof db === 'object' ? db : {};
    const projects = (Array.isArray(base.projects) ? base.projects : []).map(normalizeProject);
    return { version: 1, projects };
  }

  /* ------------------------------------------------------------------ *\
   * Storage
   * ------------------------------------------------------------------ */

  function area() {
    try {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        return chrome.storage.local;
      }
    } catch {
      // Extension APIs are absent in Node; the in-memory copy is used.
    }
    return null;
  }

  let memory = emptyDb();

  async function load() {
    const store = area();
    if (!store) return normalize(memory);
    try {
      const got = await store.get(STORAGE_KEY);
      return normalize(got && got[STORAGE_KEY]);
    } catch {
      return normalize(memory);
    }
  }

  async function save(db) {
    const next = normalize(db);
    memory = next;
    const store = area();
    if (!store) return next;
    try {
      await store.set({ [STORAGE_KEY]: next });
    } catch {
      // A full quota must not lose the in-page state; the panel reports it.
    }
    return next;
  }

  /* ------------------------------------------------------------------ *\
   * Chats and saving
   * ------------------------------------------------------------------ */

  /** Stable per-source-chat id: the same URL recaptured is the same chat. */
  function chatKeyFor(input) {
    const site = String(input.site || 'chat');
    const url = String(input.url || '').split('#')[0];
    if (url) return `${site}|${url}`;
    return `${site}|title:${String(input.title || '').trim().toLowerCase()}`;
  }

  /**
   * Look up a project without re-normalizing the database.
   *
   * Callers that change it pass a database they already normalized, and the
   * object they get back has to be the one in that database — normalizing here
   * would hand out a detached copy and silently drop the change.
   */
  function findProject(db, projectId) {
    const base = db && typeof db === 'object' ? db : {};
    const projects = Array.isArray(base.projects) ? base.projects : [];
    return projects.find((project) => project && project.id === projectId) || null;
  }

  function sortTurns(turns) {
    return turns
      .map((turn, index) => ({ turn, index }))
      .sort((a, b) => a.turn.seq - b.turn.seq || a.index - b.index)
      .map((entry) => entry.turn);
  }

  function filesSignature(files) {
    return (files || [])
      .map((file) => `${file.name}:${file.url || ''}`)
      .join('|');
  }

  /**
   * Save one capture into a project.
   *
   * Deduplication is by turn id, which is the source site's own message id when
   * it exposes one and `T<n>` otherwise. Repeated messages keep distinct ids and
   * survive; a recapture of the same turns adds nothing.
   *
   * @returns {{db: object, project: object, chat: object, created: boolean,
   *   added: string[], updated: string[], total: number, delta: object,
   *   suggestion: object|null}}
   */
  function saveChat(db, input) {
    const database = normalize(db);
    const settings = input || {};
    const messages = settings.messages || [];
    const at = settings.at || stamp();
    const title = String(settings.title || 'Conversation').trim() || 'Conversation';

    let project = settings.projectId ? findProject(database, settings.projectId) : null;
    let created = false;
    if (!project) {
      project = normalizeProject({
        id: uid('prj'),
        name: String(settings.name || title).trim() || 'Project',
        createdAt: at,
        chats: [],
      });
      database.projects.unshift(project);
      created = true;
    }

    const chatId = chatKeyFor({ site: settings.site, url: settings.url, title });
    let chat = project.chats.find((entry) => entry.id === chatId);
    if (!chat) {
      chat = normalizeChat({
        id: chatId,
        title,
        site: settings.site || '',
        url: settings.url || '',
        firstSavedAt: at,
      });
      project.chats.push(chat);
    }

    chat.title = title;
    chat.url = settings.url || chat.url;
    chat.site = settings.site || chat.site;
    if (settings.capture) {
      chat.capture = normalizeCapture({ ...settings.capture, at });
    }

    const byId = new Map(chat.turns.map((turn) => [turn.id, turn]));
    const added = [];
    const updated = [];

    messages.forEach((message, index) => {
      const id = String(message && message.id ? message.id : `T${index + 1}`);
      const record = normalizeTurn(
        {
          id,
          role: message.role,
          text: message.text || '',
          files: message.files || [],
          seq: index,
          savedAt: at,
        },
        index,
      );
      const existing = byId.get(id);
      if (existing) {
        // A reply captured mid-stream grows between saves: same id, new text.
        if (
          existing.text !== record.text ||
          existing.role !== record.role ||
          filesSignature(existing.files) !== filesSignature(record.files)
        ) {
          existing.text = record.text;
          existing.role = record.role;
          existing.files = record.files;
          updated.push(id);
        }
        existing.seq = index;
        return;
      }
      chat.turns.push(record);
      byId.set(id, record);
      added.push(id);
    });

    chat.turns = sortTurns(chat.turns);
    chat.lastSavedAt = at;
    chat.saves.push({ at, added: added.length, updated: updated.length, total: chat.turns.length });
    chat.saves = chat.saves.slice(-MAX_SAVES_PER_CHAT);
    project.updatedAt = at;

    return {
      db: database,
      project,
      chat,
      created,
      added,
      updated,
      total: chat.turns.length,
      delta: { at, added: added.length, updated: updated.length, total: chat.turns.length },
      suggestion: project.task ? null : suggestTask(project),
    };
  }

  /** The newest substantive user turn, across all saved chats. */
  function suggestTask(project) {
    const chats = [...(project.chats || [])].sort((a, b) =>
      String(a.lastSavedAt).localeCompare(String(b.lastSavedAt)),
    );
    for (let chatIndex = chats.length - 1; chatIndex >= 0; chatIndex -= 1) {
      const chat = chats[chatIndex];
      const turns = sortTurns(chat.turns || []);
      for (let index = turns.length - 1; index >= 0; index -= 1) {
        const turn = turns[index];
        if (turn.role !== 'user') continue;
        if (!textOf(turn) || isContinuation(turn.text)) continue;
        return {
          text: clip(turn.text, 400),
          chatId: chat.id,
          chatTitle: chat.title,
          turnId: turn.id,
          at: chat.lastSavedAt || '',
          suggested: true,
        };
      }
    }
    return null;
  }

  /* ------------------------------------------------------------------ *\
   * Task
   * ------------------------------------------------------------------ */

  function setTask(db, input) {
    const database = normalize(db);
    const project = findProject(database, input && input.projectId);
    if (!project) return { db: database, project: null };
    const text = String((input && input.text) || '').trim();
    if (!text) project.task = null;
    else {
      project.task = normalizeTask({
        text,
        status: (input && input.status) || 'active',
        chatId: input.chatId || '',
        chatTitle: input.chatTitle || '',
        turnId: input.turnId || '',
        at: stamp(),
        suggested: false,
      });
    }
    project.updatedAt = stamp();
    return { db: database, project };
  }

  function setTaskStatus(db, projectId, status) {
    const database = normalize(db);
    const project = findProject(database, projectId);
    if (!project || !project.task) return { db: database, project };
    project.task.status = TASK_STATUSES.includes(status) ? status : 'active';
    project.updatedAt = stamp();
    return { db: database, project };
  }

  function taskSource(project) {
    if (!project || !project.task) return '';
    const task = project.task;
    const where = task.chatTitle
      ? `“${task.chatTitle}”${task.turnId ? ` · turn ${task.turnId}` : ''}`
      : 'typed into the project';
    return where;
  }

  /* ------------------------------------------------------------------ *\
   * Project collections
   * ------------------------------------------------------------------ */

  function renameProject(db, projectId, name) {
    const database = normalize(db);
    const project = findProject(database, projectId);
    if (!project || !String(name || '').trim()) return { db: database, project };
    project.name = String(name).trim();
    project.updatedAt = stamp();
    return { db: database, project };
  }

  function removeProject(db, projectId) {
    const database = normalize(db);
    database.projects = database.projects.filter((project) => project.id !== projectId);
    return { db: database };
  }

  /** A record of what was sent, so "copy what changed" has a baseline. */
  function recordHandoff(db, projectId, handoff) {
    const database = normalize(db);
    const project = findProject(database, projectId);
    if (!project) return { db: database, project };
    project.handoffs.push({
      at: handoff.at || stamp(),
      chatId: handoff.chatId || '',
      kind: handoff.kind || 'project',
      text: String(handoff.text || ''),
      task: handoff.task || (project.task ? project.task.text : ''),
      files: Array.isArray(handoff.files) ? handoff.files.slice() : [],
      turnIds: handoff.turnIds || {},
    });
    project.handoffs = project.handoffs.slice(-MAX_HANDOFFS);
    project.updatedAt = stamp();
    return { db: database, project };
  }

  function allTurns(project) {
    const out = [];
    for (const chat of project.chats || []) {
      for (const turn of sortTurns(chat.turns || [])) out.push({ chat, turn });
    }
    return out;
  }

  function turnIdsByChat(project) {
    const out = {};
    for (const chat of project.chats || []) out[chat.id] = chat.turns.map((turn) => turn.id);
    return out;
  }

  function lastHandoff(project) {
    if (!project || !project.handoffs || !project.handoffs.length) return null;
    return project.handoffs[project.handoffs.length - 1];
  }

  /**
   * What a saved chat gained, versus the most recent handoff that included it.
   * Used for the "saved 3 times, +4 turns" line in the project timeline.
   */
  function deltaSinceHandoff(project, chatId) {
    const handoff = lastHandoff(project);
    const chat = (project.chats || []).find((entry) => entry.id === chatId);
    if (!chat) return null;
    if (!handoff) {
      return { baseline: false, newTurns: chat.turns.length, taskChanged: false };
    }
    const known = new Set((handoff.turnIds && handoff.turnIds[chatId]) || []);
    return {
      baseline: true,
      newTurns: chat.turns.filter((turn) => !known.has(turn.id)).length,
      taskChanged: String(handoff.task || '') !== String((project.task && project.task.text) || ''),
    };
  }

  /**
   * The diff for "Copy what changed": new turns per chat, the task before and
   * now, and file selection changes.
   *
   * @returns {{available: boolean, at: string, chats: object[], task: object, files: object}|null}
   */
  function changesSince(project) {
    const handoff = lastHandoff(project);
    if (!handoff) return { available: false };
    const chats = [];
    for (const chat of project.chats || []) {
      const known = new Set((handoff.turnIds && handoff.turnIds[chat.id]) || []);
      const newTurns = sortTurns(chat.turns || []).filter((turn) => !known.has(turn.id));
      if (newTurns.length) chats.push({ id: chat.id, title: chat.title, site: chat.site, turns: newTurns });
    }
    const beforeFiles = handoff.files || [];
    const afterFiles = (project.files || []).filter((file) => file.selected !== false).map((file) => file.path);
    return {
      available: true,
      at: handoff.at,
      kind: handoff.kind,
      chats,
      task: {
        before: String(handoff.task || ''),
        after: String((project.task && project.task.text) || ''),
        changed: String(handoff.task || '') !== String((project.task && project.task.text) || ''),
        status: (project.task && project.task.status) || 'active',
      },
      files: {
        before: beforeFiles,
        after: afterFiles,
        added: afterFiles.filter((path) => !beforeFiles.includes(path)),
        removed: beforeFiles.filter((path) => !afterFiles.includes(path)),
      },
    };
  }

  /* ------------------------------------------------------------------ *\
   * Files for the current task
   * ------------------------------------------------------------------ */

  // Paths as people write them: a/b/c.py, ./x.json, `src/app.ts`, "loader.py".
  // The extension list keeps bare names from matching ordinary words.
  const PATH_PATTERN =
    /(?:^|[\s`'"(,;])((?:[\w.@+-]+\/)+[\w.@+-]+\.[A-Za-z0-9]{1,10}|[\w.@+-]+\.(?:js|mjs|cjs|jsx|ts|tsx|json|jsonc|md|markdown|txt|css|scss|sass|less|html?|vue|svelte|astro|py|ipynb|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|ps1|sql|yml|yaml|toml|ini|cfg|conf|env|lock|xml|svg|png|jpe?g|gif|webp|pdf|zip|tar|gz|csv|tsv|proto|graphql|prisma|dockerfile|gitignore))(?![A-Za-z0-9])/g;

  function normalizePath(path) {
    return String(path || '')
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '')
      .trim();
  }

  function basename(path) {
    return normalizePath(path).split('/').pop() || '';
  }

  /** Every path-like mention in the given text, in first-seen order. */
  function mentionsOf(text) {
    const found = [];
    const seen = new Set();
    const value = String(text || '');
    let match;
    PATH_PATTERN.lastIndex = 0;
    while ((match = PATH_PATTERN.exec(value))) {
      const path = normalizePath(match[1]);
      if (!path || path.length < 3) continue;
      const key = path.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(path);
    }
    return found;
  }

  /**
   * Classify each mentioned path against the files of the picked folder.
   *
   * confirmed — exact path, or a unique basename
   * ambiguous — the basename exists more than once; the user picks
   * missing   — nothing in the folder matches
   */
  function planFiles(input) {
    const settings = input || {};
    const entries = settings.entries || [];
    const paths = entries.map((entry) => normalizePath(entry.path)).filter(Boolean);
    const mentions = settings.mentions || mentionsOf(settings.text || '');
    const planned = [];
    const used = new Set();

    for (const mention of mentions) {
      const wanted = mention.toLowerCase();
      const exact = paths.filter((path) => path.toLowerCase() === wanted);
      if (exact.length === 1) {
        const path = exact[0];
        used.add(path);
        planned.push({ mention, status: 'confirmed', path, candidates: [path] });
        continue;
      }
      if (exact.length > 1) {
        planned.push({ mention, status: 'ambiguous', path: '', candidates: exact });
        continue;
      }
      const bySuffix = paths.filter((path) => path.toLowerCase().endsWith(`/${wanted}`));
      if (bySuffix.length === 1) {
        used.add(bySuffix[0]);
        planned.push({ mention, status: 'confirmed', path: bySuffix[0], candidates: bySuffix });
        continue;
      }
      if (bySuffix.length > 1) {
        planned.push({ mention, status: 'ambiguous', path: '', candidates: bySuffix });
        continue;
      }
      const name = basename(mention).toLowerCase();
      const byName = paths.filter((path) => basename(path).toLowerCase() === name);
      if (byName.length === 1) {
        used.add(byName[0]);
        planned.push({ mention, status: 'confirmed', path: byName[0], candidates: byName });
      } else if (byName.length > 1) {
        planned.push({ mention, status: 'ambiguous', path: '', candidates: byName });
      } else {
        planned.push({ mention, status: 'missing', path: '', candidates: [] });
      }
    }

    return {
      mentions,
      planned,
      confirmed: planned.filter((item) => item.status === 'confirmed').map((item) => item.path),
      ambiguous: planned.filter((item) => item.status === 'ambiguous'),
      missing: planned.filter((item) => item.status === 'missing').map((item) => item.mention),
      folder: settings.folder || '',
    };
  }

  function setFiles(db, projectId, files) {
    const database = normalize(db);
    const project = findProject(database, projectId);
    if (!project) return { db: database, project };
    const seen = new Set();
    project.files = (files || [])
      .map((file) => ({
        path: normalizePath(file.path || file),
        selected: file.selected !== false,
        note: String((file && file.note) || ''),
      }))
      .filter((file) => file.path && !seen.has(file.path) && seen.add(file.path));
    project.updatedAt = stamp();
    return { db: database, project };
  }

  function selectedFilePaths(project) {
    return (project.files || []).filter((file) => file.selected !== false).map((file) => file.path);
  }

  /* ------------------------------------------------------------------ *\
   * Backup
   * ------------------------------------------------------------------ */

  function backup(db) {
    return JSON.stringify({ app: 'CarryMyChat', kind: 'projects', ...normalize(db) }, null, 2);
  }

  function importJson(text) {
    let parsed;
    try {
      parsed = JSON.parse(String(text || ''));
    } catch {
      return { ok: false, error: 'That file is not valid JSON.' };
    }
    if (!parsed || !Array.isArray(parsed.projects)) {
      return { ok: false, error: 'That file does not contain CarryMyChat projects.' };
    }
    return { ok: true, db: normalize(parsed) };
  }

  /** Merge a backup into the current database without duplicating projects. */
  function mergeDb(db, incoming) {
    const database = normalize(db);
    const next = normalize(incoming);
    for (const project of next.projects) {
      const existing = database.projects.find((entry) => entry.id === project.id);
      if (!existing) {
        database.projects.push(project);
        continue;
      }
      // Same project: add chats and turns this device does not have.
      for (const chat of project.chats) {
        const target = existing.chats.find((entry) => entry.id === chat.id);
        if (!target) {
          existing.chats.push(chat);
          continue;
        }
        const ids = new Set(target.turns.map((turn) => turn.id));
        for (const turn of chat.turns) if (!ids.has(turn.id)) target.turns.push(turn);
        target.turns = sortTurns(target.turns);
        if (String(chat.lastSavedAt) > String(target.lastSavedAt)) target.lastSavedAt = chat.lastSavedAt;
      }
      if (!existing.task && project.task) existing.task = project.task;
    }
    return { db: database, added: next.projects.length, total: database.projects.length };
  }

  CH.projects = {
    STORAGE_KEY,
    TASK_STATUSES,
    emptyDb,
    normalize,
    normalizeProject,
    normalizeCapture,
    load,
    save,
    stamp,
    uid,
    chatKeyFor,
    findProject,
    saveChat,
    suggestTask,
    setTask,
    setTaskStatus,
    taskSource,
    renameProject,
    removeProject,
    recordHandoff,
    allTurns,
    turnIdsByChat,
    lastHandoff,
    deltaSinceHandoff,
    changesSince,
    sortTurns,
    mentionsOf,
    normalizePath,
    basename,
    planFiles,
    setFiles,
    selectedFilePaths,
    backup,
    importJson,
    mergeDb,
    isContinuation,
    clip,
  };
})();
