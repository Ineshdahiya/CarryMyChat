/*
 * CarryMyChat — diagnostics report.
 *
 * When a site has redesignated itself, a screenshot of a toast is not enough to
 * fix a selector. This module turns the state of the page into one short,
 * copyable text block: which adapter ran, how many nodes each configured
 * selector matched, whether the composer and the scroller were found, and the
 * exact error that was thrown. The user presses "Copy diagnostics" and pastes
 * it back.
 *
 * It is deliberately free of chrome.* calls and DOM writes so it can be
 * exercised from Node with a fake document (see the checks in this repo).
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});

  // Selectors are cheap to count, but a runaway config should not produce a
  // wall of text.
  const MAX_PER_KEY = 40;
  // Long lines get truncated so a paste stays readable.
  const MAX_VALUE = 160;

  function countOf(selector, root) {
    try {
      return root.querySelectorAll(selector).length;
    } catch (error) {
      return `!${error && error.name ? error.name : 'error'}`;
    }
  }

  function clip(value) {
    const text = String(value);
    return text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE)}…` : text;
  }

  // A short, recognisable description of an element: tag#id.first-classes [WxH]
  function elementInfo(el) {
    if (!el) return 'not found';
    if (typeof el !== 'object') return clip(el);

    let out = el.tagName ? el.tagName.toLowerCase() : 'element';
    if (el.id) out += `#${el.id}`;
    const classes =
      typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean) : [];
    if (classes.length) out += `.${classes.slice(0, 4).join('.')}`;

    if (typeof el.getAttribute === 'function') {
      for (const attribute of ['role', 'aria-label', 'data-testid', 'contenteditable']) {
        const value = el.getAttribute(attribute);
        if (value) {
          out += ` [${attribute}="${clip(value)}"]`;
          break;
        }
      }
    }

    if (typeof el.getBoundingClientRect === 'function') {
      const rect = el.getBoundingClientRect();
      out += ` ${Math.round(rect.width)}x${Math.round(rect.height)}`;
    }
    return out;
  }

  function attempt(fn) {
    try {
      return { ok: true, value: fn() };
    } catch (error) {
      return { ok: false, error: (error && error.message) || String(error) };
    }
  }

  function selectorLines(selectors, root) {
    const lines = [];
    for (const [key, value] of Object.entries(selectors || {})) {
      // `skip` is a filter, not a candidate: counting it means nothing.
      if (key === 'skip') continue;
      const list = (Array.isArray(value) ? value : [value]).slice(0, MAX_PER_KEY);
      const parts = list.map((selector) => `${countOf(selector, root)}× \`${selector}\``);
      lines.push(`  ${key}: ${parts.join(' | ')}`);
    }
    return lines.length ? lines : ['  (adapter exposes no selectors)'];
  }

  /**
   * Build the report. Every input is optional and defaults to the live page, so
   * the content script only has to pass the adapter and the error.
   *
   * @param {{
   *   adapter?: object, error?: string, root?: Document, location?: Location,
   *   version?: string, now?: string, userAgent?: string,
   * }} input
   * @returns {string}
   */
  function build(input = {}) {
    const adapter = input.adapter || {};
    const root = input.root || globalThis.document || {};
    const location = input.location || globalThis.location || {};
    const lines = [];

    lines.push(`CarryMyChat ${input.version || '?'} — diagnostics`);
    lines.push(`time:    ${input.now || new Date().toISOString()}`);
    lines.push(`url:     ${clip(location.href || '?')}`);
    lines.push(`title:   ${clip(root.title || '?')}`);
    lines.push(`adapter: ${adapter.id || 'none'} (${adapter.label || '—'})`);
    if (input.error) lines.push(`error:   ${clip(input.error)}`);

    if (typeof adapter.countMessages === 'function') {
      const counted = attempt(() => adapter.countMessages());
      lines.push(`count:   ${counted.ok ? counted.value : `threw: ${counted.error}`}`);
    }
    if (typeof adapter.getMessages === 'function') {
      const read = attempt(() => adapter.getMessages());
      lines.push(
        `read:    ${read.ok ? `${read.value.length} messages` : `threw: ${read.error}`}`,
      );
      if (read.ok && read.value.length) {
        const sample = read.value[0];
        lines.push(
          `first:   ${sample.role} "${clip(String(sample.text).replace(/\s+/g, ' ').slice(0, 80))}"`,
        );
      }
    }

    const composer =
      typeof adapter.getInputBox === 'function'
        ? attempt(() => adapter.getInputBox())
        : { ok: true, value: null };
    lines.push(`composer: ${composer.ok ? elementInfo(composer.value) : `threw: ${composer.error}`}`);

    const scroller =
      typeof adapter.getScroller === 'function'
        ? attempt(() => adapter.getScroller())
        : { ok: true, value: null };
    lines.push(`scroller: ${scroller.ok ? elementInfo(scroller.value) : `threw: ${scroller.error}`}`);

    if (input.extra && input.extra.length) lines.push(...input.extra);

    lines.push('selectors:');
    lines.push(...selectorLines(adapter.selectors, root));

    if (input.userAgent) lines.push(`agent:   ${clip(input.userAgent)}`);

    return lines.join('\n');
  }

  CH.diagnostics = { build, elementInfo, selectorLines };
})();
