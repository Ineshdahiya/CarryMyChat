/*
 * CarryMyChat — pull code out of a transcript.
 *
 * Every fenced block in a conversation is already in the transcript text. Some
 * of them are whole files, some are patches, and most are just fragments. The
 * next AI needs to know which is which, so blocks are classified here:
 *
 *   file     the block names its own path, so it can be written to disk
 *   patch    a unified diff, saved as .patch so it can be applied
 *   snippet  no path: kept under code/snippets/ with its turn number
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});

  const LANG_EXT = {
    javascript: 'js', js: 'js', mjs: 'mjs', cjs: 'cjs', typescript: 'ts', ts: 'ts',
    tsx: 'tsx', jsx: 'jsx', json: 'json', jsonc: 'json', python: 'py', py: 'py',
    bash: 'sh', sh: 'sh', shell: 'sh', zsh: 'sh', console: 'txt', powershell: 'ps1',
    ps1: 'ps1', sql: 'sql', yaml: 'yml', yml: 'yml', toml: 'toml', ini: 'ini',
    css: 'css', scss: 'scss', less: 'less', html: 'html', xml: 'xml', svg: 'svg',
    markdown: 'md', md: 'md', text: 'txt', txt: 'txt', diff: 'patch', patch: 'patch',
    java: 'java', kotlin: 'kt', kt: 'kt', swift: 'swift', go: 'go', rust: 'rs',
    rs: 'rs', ruby: 'rb', rb: 'rb', php: 'php', c: 'c', h: 'h', cpp: 'cpp',
    cxx: 'cpp', hpp: 'hpp', csharp: 'cs', cs: 'cs', dockerfile: 'Dockerfile',
    docker: 'Dockerfile', makefile: 'Makefile', graphql: 'graphql', prisma: 'prisma',
    env: 'env', dotenv: 'env', proto: 'proto', lua: 'lua', perl: 'pl', r: 'r',
  };

  const KNOWN_EXT = new Set(Object.values(LANG_EXT));
  const FILE_EXT = /\.([a-z0-9]{1,8})$/i;

  function sanitize(value) {
    if (CH.zip && typeof CH.zip.sanitizePath === 'function') return CH.zip.sanitizePath(value);
    return String(value == null ? '' : value).replace(/[\\:*?"<>|\u0000-\u001f]/g, '_');
  }

  /** A token that looks like a real path and not like prose. */
  function looksLikePath(value) {
    const text = String(value || '').trim().replace(/^["'`(]+|["'`)]+$/g, '');
    if (!text || text.length > 200 || /\s/.test(text)) return '';
    if (!text.includes('/') && !FILE_EXT.test(text)) return '';
    const match = FILE_EXT.exec(text);
    if (match && !KNOWN_EXT.has(match[1].toLowerCase())) {
      // An unknown extension is still fine when it has a folder (src/thing.dat).
      if (!text.includes('/')) return '';
    }
    if (/^(https?:)?\/\//i.test(text)) return '';
    return sanitize(text);
  }

  function pathFromInfo(info) {
    const text = String(info || '');
    const titled = /(?:title|file|filename|path)\s*=\s*["']([^"']+)["']/i.exec(text);
    if (titled) {
      const found = looksLikePath(titled[1]);
      if (found) return found;
    }
    for (const token of text.split(/[\s,;]+/).slice(1)) {
      const found = looksLikePath(token);
      if (found) return found;
    }
    return '';
  }

  /** "src/app.js", "**File:** `src/app.js`", "`setup.sh`" on the line before. */
  function pathBefore(text, offset) {
    const before = text.slice(Math.max(0, offset - 220), offset).trimEnd();
    const lines = before.split('\n').filter((line) => line.trim());
    if (!lines.length) return '';

    const last = lines[lines.length - 1].trim();
    const explicit = /(?:^|\b)(?:file|filename|path)\s*:\s*`?([^\s`]+)`?/i.exec(last);
    if (explicit) {
      const found = looksLikePath(explicit[1]);
      if (found) return found;
    }

    // A line that is nothing but a path: `src/app.js` or **src/app.js**
    const bare = last.replace(/^[-*>#\s]+/, '').replace(/[*_`]/g, '').trim();
    if (bare.endsWith(':') || /^\w[\w ]*:$/.test(bare)) {
      // A heading like "**src/app.js**" is fine, "Step 2:" is not.
    }
    const found = looksLikePath(bare);
    if (found) return found;
    return '';
  }

  function pathFromBody(body, lang, ext) {
    const first = String(body || '').split('\n').slice(0, 3).join('\n');
    const comment = /^\s*(?:\/\/|#|--|;|\*)\s*(?:file(?:name)?\s*:\s*)?([\w./@-]+\.[a-z0-9]{1,8})\s*$/im.exec(first);
    if (comment) {
      const found = looksLikePath(comment[1]);
      if (found) return found;
    }
    if (ext === 'Dockerfile' || lang === 'dockerfile' || lang === 'docker') {
      if (/^\s*FROM\s+/im.test(body)) return 'Dockerfile';
    }
    if (lang === 'makefile' || /^\s*[\w.-]+:\s*$/m.test(body) && /^\t/m.test(body)) {
      if (lang === 'makefile') return 'Makefile';
    }
    return '';
  }

  function isPatch(body) {
    return (
      /^diff --git /m.test(body) ||
      (/^--- /m.test(body) && /^\+\+\+ /m.test(body)) ||
      /^@@ .* @@/m.test(body)
    );
  }

  /**
   * Every fenced block in one message's text.
   *
   * @param {{id?: string, index?: number, role?: string, text?: string}} message
   * @returns {{kind: 'file'|'patch'|'snippet', path: string, lang: string, text: string,
   *            turnId: string, reason?: string}[]}
   */
  function extract(message) {
    const text = String((message && message.text) || '');
    const turnId = message && (message.id || `T${Number(message.index) + 1}`);
    const pattern = /^(```|~~~)([^\n`]*)\n([\s\S]*?)\n?\1[ \t]*$/gm;
    const blocks = [];
    let match;
    let counter = 0;

    while ((match = pattern.exec(text))) {
      const info = (match[2] || '').trim();
      const body = match[3] || '';
      const lang = (info.split(/[\s,;=]/)[0] || '').replace(/^\{?\.?/, '').toLowerCase();
      const ext = LANG_EXT[lang] || (FILE_EXT.test(info) ? FILE_EXT.exec(info)[1].toLowerCase() : 'txt');
      const patch = isPatch(body);
      const named =
        pathFromInfo(info) ||
        pathBefore(text, match.index) ||
        pathFromBody(body, lang, ext);

      counter += 1;
      let path;
      let kind;
      if (patch) {
        kind = 'patch';
        const base = named || `turn-${String(turnId).replace(/[^\w.-]/g, '')}-${counter}`;
        path = /\.patch$/i.test(base) ? base : `${base.replace(FILE_EXT, '')}.patch`;
      } else if (named) {
        kind = 'file';
        path = named;
      } else {
        kind = 'snippet';
        const stamp = String(turnId).replace(/[^\w.-]/g, '') || `turn-${counter}`;
        path = `snippets/${stamp}-${counter}.${ext}`;
      }

      blocks.push({ kind, path: sanitize(path), lang, text: body, turnId });
    }

    return blocks;
  }

  /**
   * @param {object[]} messages
   * @returns {{files: object[], counts: {file: number, patch: number, snippet: number}}}
   */
  function fromMessages(messages) {
    const files = [];
    const counts = { file: 0, patch: 0, snippet: 0 };
    const used = new Map();

    for (const message of messages || []) {
      for (const block of extract(message)) {
        counts[block.kind] += 1;
        // Two blocks with one path are revisions: keep both, numbered in order.
        const seen = used.get(block.path) || 0;
        used.set(block.path, seen + 1);
        const path = seen
          ? block.path.replace(/(\.[^./]+)?$/, (ext) => `-v${seen + 1}${ext || ''}`)
          : block.path;
        files.push({ ...block, path: `code/${path}` });
      }
    }

    return { files, counts };
  }

  CH.codeblocks = { extract, fromMessages, LANG_EXT };
})();
