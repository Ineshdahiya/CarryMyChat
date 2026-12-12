/*
 * CarryMyChat — download the files a conversation links to.
 *
 * The transcript can only name a file. To continue a project elsewhere, the
 * bytes have to travel too, so each link is fetched with the user's own session
 * (cookies included) and checked before it is trusted:
 *
 *   - HTTP errors and empty bodies are failures, not files
 *   - an HTML page where a file should be is a login or error page
 *   - identical bytes are stored once and every source turn is recorded
 *   - same name, different bytes: both kept, numbered in transcript order
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});

  const LIMITS = {
    perFile: 60 * 1024 * 1024,
    total: 220 * 1024 * 1024,
    files: 60,
  };

  // Types that mean "you got a web page, not the file".
  const HTML = /^text\/html|^application\/xhtml\+xml/i;

  function safeName(value, fallback) {
    const raw = String(value || '').trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
    const trimmed = raw.replace(/^\.+/, '').slice(0, 120).trim();
    return trimmed || fallback;
  }

  function extFor(mime) {
    const type = String(mime || '').toLowerCase().split(';')[0].trim();
    const table = {
      'application/zip': 'zip',
      'application/json': 'json',
      'text/plain': 'txt',
      'text/markdown': 'md',
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/webp': 'webp',
      'application/pdf': 'pdf',
      'application/gzip': 'gz',
      'application/x-tar': 'tar',
    };
    return table[type] || '';
  }

  async function sha256(bytes) {
    if (!globalThis.crypto || !crypto.subtle) return '';
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  }

  function looksLikeHtml(bytes, mime) {
    if (HTML.test(String(mime || ''))) return true;
    const head = new TextDecoder().decode(bytes.subarray(0, 200)).trim().toLowerCase();
    return head.startsWith('<!doctype html') || head.startsWith('<html');
  }

  /**
   * @returns {Promise<{ok: boolean, bytes?: Uint8Array, mime?: string, reason?: string, retryable?: boolean}>}
   */
  async function download(url, options) {
    const settings = options || {};
    let response;
    try {
      response = await fetch(url, {
        credentials: 'include',
        redirect: 'follow',
        cache: 'no-store',
        signal: settings.signal,
      });
    } catch (error) {
      return {
        ok: false,
        reason: `request failed (${(error && error.message) || 'network error'})`,
        retryable: true,
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        reason: `HTTP ${response.status}${response.status === 403 || response.status === 401 ? ' — expired link or sign-in needed' : ''}`,
        retryable: response.status >= 500 || response.status === 429,
      };
    }

    let bytes;
    try {
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      return {
        ok: false,
        reason: `the download stopped early (${(error && error.message) || 'read error'})`,
        retryable: true,
      };
    }

    const mime = response.headers.get('content-type') || '';
    if (!bytes.length) {
      return { ok: false, reason: 'the server returned an empty file', retryable: true };
    }
    const nameLooksHtml = /\.html?$/i.test(settings.name || '');
    if (!nameLooksHtml && bytes.length < 4 * 1024 * 1024 && looksLikeHtml(bytes, mime)) {
      return {
        ok: false,
        reason: 'the link returned a web page (login or error page), not the file',
        retryable: false,
      };
    }
    if (bytes.length > LIMITS.perFile) {
      return {
        ok: false,
        reason: `too large to bundle safely (${CH.bundle.humanSize(bytes.length)})`,
        retryable: false,
      };
    }

    return { ok: true, bytes, mime };
  }

  /**
   * Download every linked file in the selected turns.
   *
   * @param {object} options
   * @param {object[]} options.messages
   * @param {boolean} [options.includeUploads] also fetch user-uploaded files
   * @param {(state: {done: number, total: number, name: string}) => void} [options.onProgress]
   * @param {() => boolean} [options.isCancelled]
   * @returns {Promise<{artifacts: object[], failures: object[]}>}
   */
  async function downloadAll(options) {
    const messages = options.messages || [];
    const includeUploads = Boolean(options.includeUploads);
    const report = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const cancelled = typeof options.isCancelled === 'function' ? options.isCancelled : () => false;

    const wanted = [];
    messages.forEach((message, index) => {
      const turnId = CH.bundle.turnIdOf(message, index);
      for (const file of message.files || []) {
        if (file.kind === 'image' && !includeUploads) continue;
        if (!file.url) {
          wanted.push({ file, turnId, skippable: true });
          continue;
        }
        wanted.push({ file, turnId });
      }
    });

    const artifacts = [];
    const failures = [];
    const byHash = new Map();
    const nameCount = new Map();
    let totalBytes = 0;
    let done = 0;

    for (const item of wanted) {
      const file = item.file;
      if (cancelled()) {
        failures.push({
          name: file.name,
          reason: 'not downloaded — export cancelled',
          retryable: true,
          sourceTurn: item.turnId,
        });
        continue;
      }
      if (artifacts.length + failures.length >= LIMITS.files) {
        failures.push({
          name: file.name,
          reason: `skipped — this bundle already holds ${LIMITS.files} files`,
          retryable: false,
          sourceTurn: item.turnId,
        });
        continue;
      }
      if (!file.url) {
        failures.push({
          name: file.name,
          reason: 'no download link on the page (likely an upload preview only)',
          retryable: false,
          sourceTurn: item.turnId,
        });
        continue;
      }

      done += 1;
      report({ done, total: wanted.length, name: file.name });

      const result = await download(file.url, { name: file.name });
      if (!result.ok) {
        failures.push({
          name: file.name,
          reason: result.reason,
          retryable: Boolean(result.retryable),
          sourceTurn: item.turnId,
          url: file.url,
        });
        continue;
      }

      const bytes = result.bytes;
      if (totalBytes + bytes.length > LIMITS.total) {
        failures.push({
          name: file.name,
          reason: 'skipped — the bundle size limit was reached',
          retryable: false,
          sourceTurn: item.turnId,
        });
        continue;
      }
      totalBytes += bytes.length;

      const hash = await sha256(bytes);
      if (hash && byHash.has(hash)) {
        const original = byHash.get(hash);
        // One copy on disk, every source turn recorded next to it.
        original.alsoFrom = Array.from(new Set([...(original.alsoFrom || []), item.turnId]));
        file.path = original.path;
        file.status = 'downloaded';
        file.duplicateOf = original.path;
        continue;
      }

      const base = safeName(file.name, `file-${done}`);
      const count = (nameCount.get(base) || 0) + 1;
      nameCount.set(base, count);
      let name = base;
      if (count > 1) {
        const dot = base.lastIndexOf('.');
        name = dot > 0
          ? `${base.slice(0, dot)}-v${count}${base.slice(dot)}`
          : `${base}-v${count}`;
      }
      if (!/\.[a-z0-9]{1,8}$/i.test(name)) {
        const ext = extFor(result.mime);
        if (ext) name = `${name}.${ext}`;
      }

      const path = `artifacts/${String(artifacts.length + 1).padStart(2, '0')}-${name}`;
      const entry = {
        name,
        path,
        sourceTurn: item.turnId,
        origin: file.url,
        bytes: bytes.length,
        data: bytes,
        mime: result.mime || '',
        sha256: hash,
        status: 'downloaded',
        version: count,
        notes: includeUploads && file.kind === 'image' ? 'user-uploaded preview' : '',
      };
      artifacts.push(entry);
      if (hash) byHash.set(hash, entry);
      file.path = path;
      file.status = 'downloaded';
    }

    return { artifacts, failures };
  }

  CH.artifacts = { downloadAll, download, sha256, LIMITS };
})();
