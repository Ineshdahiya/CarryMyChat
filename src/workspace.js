/*
 * CarryMyChat — optional snapshot of the project folder.
 *
 * Only a folder the user picks is read, and only when they press the button.
 * The snapshot is scanned for the things nobody wants in a ZIP that is about to
 * be uploaded somewhere: secrets, private keys, VCS history, dependencies and
 * build output. Text files are additionally run through the redactor so a key
 * pasted into a README does not travel either.
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});

  const LIMITS = {
    files: 1500,
    totalBytes: 60 * 1024 * 1024,
    perFileBytes: 4 * 1024 * 1024,
  };

  const SKIP_DIRS = new Set([
    '.git', '.hg', '.svn', 'node_modules', 'bower_components', 'jspm_packages',
    'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit', '.parcel-cache',
    '.turbo', '.cache', 'coverage', '.nyc_output', 'venv', '.venv', 'env',
    '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'target',
    '.gradle', '.idea', '.vscode', 'Pods', 'DerivedData', 'tmp', 'temp',
    '.terraform', '.serverless', 'vendor/bundle', 'site-packages',
  ]);

  const SECRET_FILES = [
    /^\.env(\..*)?$/i,
    /^\.envrc$/i,
    /\.pem$/i,
    /\.key$/i,
    /\.p12$/i,
    /\.pfx$/i,
    /\.keystore$/i,
    /\.jks$/i,
    /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
    /^\.npmrc$/i,
    /^\.netrc$/i,
    /^\.git-credentials$/i,
    /^credentials(\.json)?$/i,
    /^secrets?(\..*)?$/i,
    /^\.?htpasswd$/i,
    /^service-account.*\.json$/i,
  ];

  const TEXT_EXT =
    /\.(md|markdown|txt|json|jsonc|ya?ml|toml|ini|cfg|conf|env|sh|bash|zsh|ps1|bat|js|mjs|cjs|jsx|ts|tsx|vue|svelte|css|scss|sass|less|html?|xml|svg|py|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|php|sql|graphql|prisma|proto|lua|pl|r|dockerfile|gitignore|editorconfig)$/i;

  function dirReason(path) {
    const parts = String(path).split('/');
    for (const part of parts.slice(0, -1)) {
      if (SKIP_DIRS.has(part)) return `"${part}/" is a dependency, build or cache folder`;
    }
    return '';
  }

  function fileReason(path, size) {
    const name = String(path).split('/').pop() || '';
    for (const rule of SECRET_FILES) {
      if (rule.test(name)) return 'possible secret or credential file';
    }
    if (Number(size) > LIMITS.perFileBytes) return 'larger than 4 MB';
    return '';
  }

  /** @returns {string} why the path is left out, or '' when it is included. */
  function exclusionReason(path, size) {
    return dirReason(path) || fileReason(path, size) || '';
  }

  function isTextPath(path) {
    const name = String(path).split('/').pop() || '';
    if (/^(Dockerfile|Makefile|\.gitignore|\.editorconfig)$/i.test(name)) return true;
    return TEXT_EXT.test(name);
  }

  function decodeText(bytes) {
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    } catch {
      return '';
    }
  }

  /**
   * Turn raw entries into the workspace part of a bundle.
   *
   * @param {object} options
   * @param {{path: string, size: number, read: () => Promise<Uint8Array>}[]} options.entries
   * @param {string} options.source label shown in HANDOFF.md
   * @param {(state: {done: number, total: number, path: string}) => void} [options.onProgress]
   * @param {() => boolean} [options.isCancelled]
   * @param {boolean} [options.redact]
   */
  async function collect(options) {
    const entries = options.entries || [];
    const report = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const cancelled = typeof options.isCancelled === 'function' ? options.isCancelled : () => false;
    const redactOn = options.redact !== false;

    const files = [];
    const excluded = [];
    let bytes = 0;
    let redacted = 0;
    let done = 0;

    for (const entry of entries) {
      done += 1;
      report({ done, total: entries.length, path: entry.path });

      const reason = exclusionReason(entry.path, entry.size);
      if (reason) {
        excluded.push({ path: entry.path, reason });
        continue;
      }
      if (cancelled()) continue;
      if (files.length >= LIMITS.files) {
        excluded.push({ path: entry.path, reason: `over the ${LIMITS.files}-file snapshot limit` });
        continue;
      }

      let data;
      try {
        data = await entry.read();
      } catch (error) {
        excluded.push({
          path: entry.path,
          reason: `could not be read (${(error && error.message) || 'unknown error'})`,
        });
        continue;
      }
      if (!data || !data.length) continue;
      if (bytes + data.length > LIMITS.totalBytes) {
        excluded.push({ path: entry.path, reason: 'over the 60 MB snapshot limit' });
        continue;
      }
      bytes += data.length;

      if (redactOn && isTextPath(entry.path) && data.length < 2 * 1024 * 1024) {
        const text = decodeText(data);
        if (text && !text.includes('\u0000')) {
          const result = CH.bundle.redact(text);
          if (result.count) {
            redacted += result.count;
            files.push({
              path: entry.path,
              bytes: data.length,
              data: new TextEncoder().encode(result.text),
            });
            continue;
          }
        }
      }

      files.push({ path: entry.path, bytes: data.length, data });
    }

    return {
      included: true,
      source: options.source || 'selected folder',
      files,
      excluded,
      bytes,
      redacted,
      truncated: files.length >= LIMITS.files,
    };
  }

  /* ------------------------------------------------------------------ *\
   * Inputs
   * ------------------------------------------------------------------ */

  function supported() {
    return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
  }

  async function pickFolder() {
    if (!supported()) {
      throw new Error(
        'This browser has no folder picker. Use "Choose files" instead, or drag the folder in.',
      );
    }
    const handle = await window.showDirectoryPicker({ mode: 'read', id: 'chat-handoff-project' });
    return handle;
  }

  async function entriesFromHandle(handle) {
    const out = [];
    async function walk(directory, prefix) {
      const iterator = directory.entries ? directory.entries() : directory.values();
      for await (const [name, child] of iterator) {
        const path = prefix ? `${prefix}/${name}` : name;
        if (child.kind === 'directory') {
          const reason = dirReason(`${path}/x`);
          if (reason) {
            out.push({ path: `${path}/`, size: 0, skipped: reason });
            continue;
          }
          await walk(child, path);
          continue;
        }
        let size = 0;
        try {
          const file = await child.getFile();
          size = file.size;
        } catch {
          size = 0;
        }
        out.push({ path, size, read: async () => new Uint8Array(await (await child.getFile()).arrayBuffer()) });
      }
    }
    await walk(handle, '');
    return out;
  }

  function entriesFromFileList(fileList) {
    const files = Array.from(fileList || []);
    return files
      .filter((file) => file && file.size >= 0)
      .map((file) => {
        const relative = file.webkitRelativePath || file.name;
        return {
          path: relative,
          size: file.size,
          read: async () => new Uint8Array(await file.arrayBuffer()),
        };
      });
  }

  async function entriesFromZip(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const entries = await CH.zip.read(bytes);
    return entries
      .filter((entry) => !entry.path.endsWith('/'))
      .map((entry) => ({
        path: entry.path,
        size: entry.data.length,
        read: async () => entry.data,
      }));
  }

  /** Preview numbers for the panel, without reading file bodies. */
  function preview(entries) {
    let included = 0;
    let skipped = 0;
    let bytes = 0;
    for (const entry of entries || []) {
      const reason = exclusionReason(entry.path, entry.size);
      if (reason) {
        skipped += 1;
        continue;
      }
      included += 1;
      bytes += entry.size || 0;
    }
    return { included, skipped, bytes };
  }

  CH.workspace = {
    collect,
    preview,
    supported,
    pickFolder,
    entriesFromHandle,
    entriesFromFileList,
    entriesFromZip,
    exclusionReason,
    isTextPath,
    LIMITS,
  };
})();
