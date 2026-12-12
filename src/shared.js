/*
 * CarryMyChat — shared helpers.
 *
 * Loaded by the manifest before the adapters and the content script, so every
 * file in this extension shares one namespace on globalThis.CH inside the
 * content script's isolated world. No modules, no build step.
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});
  CH.adapters = CH.adapters || {};

  /* ------------------------------------------------------------------ *
   * Token estimation
   * Deliberately crude: ~4 characters per token for English prose.
   * Code and non-Latin text can be much denser, so treat this as a hint.
   * ------------------------------------------------------------------ */
  CH.CHARS_PER_TOKEN = 4;
  CH.estimateTokens = (text) =>
    Math.ceil(String(text || '').length / CH.CHARS_PER_TOKEN);

  /* ------------------------------------------------------------------ *
   * Logo
   *
   * The 3D tile from icons/icon.svg, inline so the panel and the floating
   * button can draw it without a web-accessible image request. Size comes
   * from CSS on the wrapping element.
   * ------------------------------------------------------------------ */
  CH.LOGO_SVG = `
    <svg viewBox="0 0 128 128" role="img" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="chlg-tile" x1="0.15" y1="0" x2="0.85" y2="1">
          <stop offset="0" stop-color="#3ee0cc"/>
          <stop offset="0.42" stop-color="#14b8a6"/>
          <stop offset="1" stop-color="#0a5450"/>
        </linearGradient>
        <linearGradient id="chlg-edge" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#ffffff" stop-opacity="0.65"/>
          <stop offset="1" stop-color="#ffffff" stop-opacity="0.05"/>
        </linearGradient>
        <linearGradient id="chlg-gloss" x1="0.2" y1="0" x2="0.55" y2="1">
          <stop offset="0" stop-color="#ffffff" stop-opacity="0.5"/>
          <stop offset="0.45" stop-color="#ffffff" stop-opacity="0.12"/>
          <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
        </linearGradient>
        <linearGradient id="chlg-front" x1="0.2" y1="0" x2="0.8" y2="1">
          <stop offset="0" stop-color="#ffffff"/>
          <stop offset="1" stop-color="#cdeee8"/>
        </linearGradient>
        <linearGradient id="chlg-back" x1="0.1" y1="0" x2="0.9" y2="1">
          <stop offset="0" stop-color="#0e8a80"/>
          <stop offset="1" stop-color="#075652"/>
        </linearGradient>
      </defs>
      <rect x="7" y="11" width="114" height="112" rx="26" fill="#053d3a"/>
      <rect x="7" y="5" width="114" height="112" rx="26" fill="url(#chlg-tile)"/>
      <rect x="7" y="5" width="114" height="112" rx="26" fill="none" stroke="url(#chlg-edge)" stroke-width="1.6"/>
      <rect x="7" y="5" width="114" height="112" rx="26" fill="url(#chlg-gloss)"/>
      <rect x="62" y="27" width="48" height="35" rx="12" fill="url(#chlg-back)" stroke="#ffffff" stroke-opacity="0.35" stroke-width="1.2"/>
      <circle cx="82" cy="44.5" r="2.6" fill="#9ff5ea"/>
      <circle cx="91.5" cy="44.5" r="2.6" fill="#9ff5ea"/>
      <path d="M35 48h36a13 13 0 0 1 13 13v12a13 13 0 0 1-13 13H46L31 99V86a13 13 0 0 1-11-12.9V61a13 13 0 0 1 13-13Z" fill="url(#chlg-front)" stroke="#ffffff" stroke-opacity="0.9" stroke-width="1.4"/>
      <path d="M32 67h27" stroke="#0c7d74" stroke-width="6" stroke-linecap="round" fill="none"/>
      <path d="M54 58.5 65 67l-11 8.5" stroke="#0c7d74" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
      <path d="M33 7h62a24 24 0 0 1 22 15" fill="none" stroke="#ffffff" stroke-opacity="0.55" stroke-width="2.5" stroke-linecap="round"/>
    </svg>`;

  /* ------------------------------------------------------------------ *
   * DOM -> clean text
   *
   * Converts a rendered message into plain text that keeps:
   *   - code blocks, fenced and with their language tag when available
   *   - paragraph and line breaks
   *   - "- " list items (nesting is flattened)
   *   - "#" headings and "> " quotes
   *   - "| a | b |" table rows
   * and drops:
   *   - buttons, icons, scripts, visually hidden accessibility labels
   *   - anything matching the adapter's skip selector
   * ------------------------------------------------------------------ */

  const INLINE_TAGS = new Set([
    'A', 'ABBR', 'B', 'BDI', 'BDO', 'CITE', 'CODE', 'DEL', 'DFN', 'EM', 'FONT',
    'I', 'INS', 'KBD', 'MARK', 'Q', 'S', 'SAMP', 'SMALL', 'SPAN', 'STRONG',
    'SUB', 'SUP', 'TIME', 'U', 'VAR', 'WBR',
  ]);

  // Anything not listed as inline is treated as a block that ends a line.
  const HEADING = /^H([1-6])$/;

  CH.dom = {
    toText(root, options) {
      if (!root) return '';
      const skip = (options && options.skip) || '';
      const buffer = [];
      walk(root, buffer, skip);
      return tidy(buffer.join(''));
    },

    /**
     * Attachments referenced by a rendered message.
     *
     * The handoff carries text, so a file that was uploaded to the source chat
     * would otherwise vanish from it. These are the references that can be
     * carried instead: a name, a kind, and a link when the page exposes one.
     *
     * @returns {{kind: 'file'|'image', name: string, url: string}[]}
     */
    collectFiles(root, options) {
      return gatherFiles(root, options);
    },
  };

  /* ------------------------------------------------------------------ *
   * Attachments
   * ------------------------------------------------------------------ */

  // Extensions that mean "this is a file someone attached", not a page link.
  const FILE_EXTENSIONS =
    /\.(png|jpe?g|gif|webp|avif|heic|svg|bmp|tiff?|pdf|txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|css|scss|less|js|jsx|ts|tsx|vue|svelte|py|ipynb|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|ps1|sql|toml|ini|docx?|xlsx?|pptx?|odt|ods|epub|zip|tar|gz|tgz|rar|7z|mp3|wav|ogg|flac|mp4|mov|webm|mkv)$/i;

  // Only these survive into a handoff: blob: and data: die with the tab.
  const SHAREABLE_URL = /^https?:\/\//i;

  function cleanName(value) {
    return String(value || '')
      .split('\n')[0]
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
  }

  function fileNameOf(value) {
    const text = String(value || '').trim();
    if (!text || /^(blob:|data:)/i.test(text)) return '';
    try {
      const base = globalThis.location ? globalThis.location.href : 'https://example.invalid/';
      const url = new URL(text, base);
      const last = url.pathname.split('/').filter(Boolean).pop() || '';
      return cleanName(decodeURIComponent(last));
    } catch {
      return '';
    }
  }

  function shareableUrl(value) {
    const text = String(value || '').trim();
    if (!SHAREABLE_URL.test(text)) return '';
    try {
      return new URL(text).href;
    } catch {
      return '';
    }
  }

  function gatherFiles(root, options) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];

    const settings = options || {};
    const skip = settings.skip || '';
    const limit = settings.limit || 25;
    const files = [];
    const seen = new Set();

    const allowed = (element) => {
      if (!element) return false;
      if (element.getAttribute('aria-hidden') === 'true') return false;
      if (skip && typeof element.matches === 'function' && element.matches(skip)) return false;
      return true;
    };

    const add = (kind, name, rawUrl) => {
      if (files.length >= limit) return;
      const url = shareableUrl(rawUrl);
      const label = cleanName(name) || fileNameOf(url);
      if (!url && !label) return;
      const key = `${kind}:${(url || label).toLowerCase()}`;
      if (seen.has(key)) return;
      seen.add(key);
      files.push({ kind, name: label || 'attachment', url });
    };

    // 1. Direct links to a downloadable file.
    let links = [];
    try {
      links = Array.from(root.querySelectorAll('a[href]'));
    } catch {
      links = [];
    }
    for (const anchor of links) {
      if (!allowed(anchor)) continue;
      const href = anchor.getAttribute('href') || '';
      if (!href || href.charAt(0) === '#') continue;
      const label = cleanName(anchor.textContent);
      const fromUrl = fileNameOf(href);
      if (!FILE_EXTENSIONS.test(fromUrl) && !FILE_EXTENSIONS.test(label)) continue;
      add('file', label || fromUrl, href);
    }

    // 2. Uploaded images: the preview is big, site chrome is not.
    let images = [];
    try {
      images = Array.from(root.querySelectorAll('img[src]'));
    } catch {
      images = [];
    }
    for (const image of images) {
      if (!allowed(image)) continue;
      const rect =
        typeof image.getBoundingClientRect === 'function' ? image.getBoundingClientRect() : null;
      if (rect && rect.width && rect.height && rect.width < 64 && rect.height < 64) continue;
      const src = image.getAttribute('src') || '';
      const alt = cleanName(image.getAttribute('alt'));
      const named = alt || fileNameOf(src);
      if (!src || !named) continue;
      add('image', named, src);
    }

    // 3. File chips: a wrapper with the name inside, sometimes with a link.
    let chips = [];
    try {
      chips = Array.from(
        root.querySelectorAll(
          '[data-testid*="file" i], [data-testid*="attach" i], ' +
            '[class*="attachment" i], [class*="file-chip" i], [class*="file-card" i]',
        ),
      );
    } catch {
      chips = [];
    }
    for (const chip of chips) {
      if (!allowed(chip)) continue;
      const link = typeof chip.querySelector === 'function' ? chip.querySelector('a[href]') : null;
      const image = typeof chip.querySelector === 'function' ? chip.querySelector('img') : null;
      const name = cleanName(chip.textContent);
      const url = link
        ? link.getAttribute('href')
        : image
          ? image.getAttribute('src')
          : '';
      if (!name && !url) continue;
      add(image ? 'image' : 'file', name, url);
    }

    return files;
  }

  function walk(node, buffer, skip) {
    if (!node) return;
    if (node.nodeType === 3 /* text */) {
      buffer.push(textOf(node));
      return;
    }
    if (node.nodeType !== 1 /* element */) return;

    const el = node;
    const tag = el.tagName;

    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return;
    if (el.getAttribute('aria-hidden') === 'true') return;
    if (el.hasAttribute('hidden')) return;
    if (skip && el.matches(skip)) return;
    if (isDisplayNone(el)) return;

    // Code: prefer the raw text so indentation and newlines survive.
    if (tag === 'PRE') {
      buffer.push('\n\n' + fencedCode(el) + '\n');
      return;
    }

    // Some builds render code inside a CodeMirror editor instead of <pre>.
    if (el.classList && el.classList.contains('cm-editor')) {
      buffer.push('\n\n' + codeMirrorBlock(el) + '\n');
      return;
    }

    if (tag === 'BR') {
      buffer.push('\n');
      return;
    }

    if (tag === 'HR') {
      buffer.push('\n\n---\n\n');
      return;
    }

    // Inline code. Fenced code returned above, so this is a single snippet.
    if (tag === 'CODE') {
      const inner = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (inner) buffer.push('`' + inner + '`');
      return;
    }

    if (tag === 'IMG') {
      const alt = (el.getAttribute('alt') || '').trim();
      if (alt) buffer.push(`[image: ${alt}] `);
      return;
    }

    if (tag === 'TD' || tag === 'TH') {
      buffer.push(' ' + childText(el, skip) + ' |');
      return;
    }

    if (tag === 'TR') {
      const cells = childText(el, skip);
      if (cells.trim()) buffer.push('|' + cells + '\n');
      return;
    }

    if (tag === 'LI') {
      const inner = childText(el, skip).trim();
      if (inner) buffer.push('- ' + inner + '\n');
      return;
    }

    if (tag === 'BLOCKQUOTE') {
      const inner = childText(el, skip).trim();
      if (inner) {
        buffer.push(
          '\n\n' +
            inner
              .split('\n')
              .map((line) => '> ' + line)
              .join('\n') +
            '\n\n',
        );
      }
      return;
    }

    const heading = HEADING.exec(tag);
    if (heading) {
      const inner = childText(el, skip).trim();
      if (inner) {
        buffer.push('\n\n' + '#'.repeat(Number(heading[1])) + ' ' + inner + '\n\n');
      }
      return;
    }

    const inner = childText(el, skip);
    if (!inner.trim()) {
      // Keep whitespace-only inline nodes (they separate words) but not blocks.
      if (INLINE_TAGS.has(tag) && inner) buffer.push(inner);
      return;
    }

    if (INLINE_TAGS.has(tag)) {
      buffer.push(inner);
    } else {
      buffer.push('\n' + inner + '\n');
    }
  }

  function childText(el, skip) {
    const buffer = [];
    for (const child of el.childNodes) walk(child, buffer, skip);
    return buffer.join('');
  }

  // In normal flow HTML collapses whitespace, so do the same. Inside pre-wrap
  // (ChatGPT's user bubbles keep their line breaks) newlines are meaningful.
  function textOf(node) {
    const value = String(node.nodeValue)
      .replace(/\u00a0/g, ' ')
      .replace(/\u200b/g, '');
    const parent = node.parentElement;
    const whiteSpace = parent ? getComputedStyle(parent).whiteSpace : 'normal';
    if (/^(pre|pre-wrap|pre-line|break-spaces)$/.test(whiteSpace)) {
      return value.replace(/\r\n/g, '\n');
    }
    return value.replace(/\s+/g, ' ');
  }

  function isDisplayNone(el) {
    try {
      return getComputedStyle(el).display === 'none' ||
        getComputedStyle(el).visibility === 'hidden';
    } catch {
      return false;
    }
  }

  function fencedCode(pre) {
    const codeEl = pre.querySelector('code');
    const raw = ((codeEl || pre).textContent || '')
      .replace(/\r\n/g, '\n')
      .replace(/^\n+/, '')
      .replace(/\s+$/, '');
    return fence(raw, languageOf(pre, codeEl));
  }

  function codeMirrorBlock(editor) {
    const content = editor.querySelector('.cm-content') || editor;
    const lines = Array.from(content.querySelectorAll('.cm-line')).map((line) =>
      (line.textContent || '').replace(/\u200b/g, ''),
    );
    const raw = (lines.length ? lines.join('\n') : content.textContent || '')
      .replace(/\r\n/g, '\n')
      .replace(/\s+$/, '');
    const lang =
      (content.getAttribute('data-language') || '').trim() ||
      (editor.getAttribute('data-language') || '').trim();
    return fence(raw, lang);
  }

  function languageOf(pre, codeEl) {
    const attr =
      (codeEl && codeEl.getAttribute('data-language')) ||
      pre.getAttribute('data-language') ||
      '';
    if (attr.trim()) return attr.trim().toLowerCase();

    const className = codeEl ? String(codeEl.className || '') : '';
    const match = /(?:^|\s)(?:language|lang)-([\w+#.-]+)/.exec(className);
    if (match) return match[1].toLowerCase();

    const dataMatch = pre.querySelector('[data-language]');
    if (dataMatch) return (dataMatch.getAttribute('data-language') || '').trim().toLowerCase();
    return '';
  }

  // A fence the code itself will not close early.
  function fence(raw, lang) {
    const marker = raw.includes('```') ? '~~~' : '```';
    return marker + (lang || '') + '\n' + raw + '\n' + marker;
  }

  // Normalize prose without touching fenced code: code indentation is data.
  function tidy(text) {
    const fences = [];
    const marked = String(text)
      .replace(/\u0000/g, '')
      .replace(
        /(?<=^|\n)(```|~~~)[^\n]*\n[\s\S]*?\n\1(?=\n|$)/g,
        (match) => {
          fences.push(match);
          return `\u0000FENCE${fences.length - 1}\u0000`;
        },
      );

    const cleaned = marked
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      // A blank line before a heading, quote or code fence keeps the block
      // structure intact whatever the DOM looked like.
      .replace(/([^\n])\n(#{1,6} |> |\u0000FENCE)/g, '$1\n\n$2')
      .trim();

    return cleaned.replace(/\u0000FENCE(\d+)\u0000/g, (_, index) =>
      fences[Number(index)],
    );
  }
})();
