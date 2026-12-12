/*
 * CarryMyChat — the handoff text.
 *
 * Every function here is pure: no DOM, no chrome APIs, no globals except CH.
 * That keeps the exact words that get pasted in one place, and lets the text be
 * checked in plain Node (see the harness used while building Stage 2).
 *
 * Load order: shared.js (for CH.estimateTokens), then this file, then the
 * adapter and the content script.
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});

  const INSTRUCTION =
    'This is a conversation from another AI. Read it fully, then continue from ' +
    "the last message. Don't summarize it back to me.";

  /** { role, text }[] -> "User:\n…\n\nAssistant:\n…" */
  function transcript(messages) {
    return (messages || [])
      .map((message) => {
        const files = filesLine(message);
        return (
          `${message.role === 'user' ? 'User' : 'Assistant'}:\n${message.text}` +
          (files ? `\n${files}` : '')
        );
      })
      .join('\n\n');
  }

  /** "[files: a.png — https://…; b.pdf]" for one message, or ''. */
  function filesLine(message) {
    const files = (message && message.files) || [];
    if (!files.length) return '';
    const listed = files.map((file) => (file.url ? `${file.name} — ${file.url}` : file.name));
    return `[files: ${listed.join('; ')}]`;
  }

  /**
   * One block listing every attachment in the selection, so the next AI knows
   * the files exist and where they came from. Empty when there are none.
   */
  function filesSection(messages) {
    const entries = [];
    (messages || []).forEach((message, index) => {
      for (const file of message.files || []) {
        entries.push({
          name: file.name || 'attachment',
          url: file.url || '',
          index: index + 1,
        });
      }
    });
    if (!entries.length) return [];

    return [
      '--- FILES FROM THE ORIGINAL CHAT ---',
      'These files were attached in the previous chat. The links belong to the ' +
        'original site and may need my sign-in, so if you cannot open one, ask ' +
        'me to re-upload that file before relying on it.',
      ...entries.map(
        (entry) =>
          `- ${entry.name}${entry.url ? ` — ${entry.url}` : ''} (message ${entry.index})`,
      ),
      '--- END OF FILES ---',
    ];
  }

  /** Rough size of a message list, in tokens. */
  function tokenCount(messages) {
    return CH.estimateTokens(transcript(messages));
  }

  function stamp(date) {
    return (date || new Date()).toLocaleString(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    });
  }

  /** Short, filesystem-safe stem: chatgpt-handoff-2026-12-05-1432 */
  function fileBase(site, date) {
    const when = date || new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return [
      site,
      'handoff',
      `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`,
      `${pad(when.getHours())}${pad(when.getMinutes())}`,
    ].join('-');
  }

  /** The whole conversation, ready to paste. Used for .md downloads too. */
  function full(options) {
    const messages = options.messages || [];
    const text = transcript(messages);
    const tokens = CH.estimateTokens(text);
    const files = filesSection(messages);

    return [
      INSTRUCTION,
      '',
      '--- HANDOFF TRANSCRIPT ---',
      `Source: ${options.label} · ${messages.length} messages · ` +
        `~${tokens.toLocaleString()} tokens · exported ${stamp(options.date)}`,
      '',
      text,
      '',
      ...(files.length ? [...files, ''] : []),
      '--- END OF TRANSCRIPT ---',
    ].join('\n');
  }

  /**
   * Too big to paste: a prompt that turns the attached full transcript into a
   * brief, followed by the final messages verbatim so the new chat can pick up
   * even if the file never gets attached.
   */
  function tail(options) {
    const messages = options.messages || [];
    const kept = messages.slice(-(options.tailCount || 10));
    const omitted = messages.length - kept.length;
    const tokens = CH.estimateTokens(transcript(messages));

    return [
      INSTRUCTION,
      '',
      `This conversation is long — ${messages.length} messages, about ` +
        `${tokens.toLocaleString()} tokens — so the earlier part is not pasted ` +
        `here. The full transcript is in the file "${options.fileName}"; ask me ` +
        'to attach it and read it before you answer.',
      '',
      '--- SUMMARY PROMPT ---',
      'Read the full transcript, then reply with a short working brief:',
      '1. What we are working on, and the goal right now (2–3 sentences).',
      '2. Decisions and constraints that are already settled (flat bullets).',
      '3. The current state of the code, files or data, including anything ' +
        'already tried that did not work.',
      '4. Open questions and next steps from the end of the conversation.',
      'Keep it to about 400 words. The brief is the one exception to not ' +
        'summarizing: after it, continue from the last message below as if you ' +
        'had been in this conversation all along.',
      '--- END OF SUMMARY PROMPT ---',
      '',
      `--- LAST ${kept.length} MESSAGES, VERBATIM ` +
        `(${omitted} earlier message${omitted === 1 ? '' : 's'} omitted) ---`,
      transcript(kept),
      '',
      ...(filesSection(messages).length ? [...filesSection(messages), ''] : []),
      '--- END OF TRANSCRIPT ---',
    ].join('\n');
  }

  /**
   * API-key mode: the earlier messages were summarized here, so the summary
   * replaces them and only the tail is pasted word for word.
   */
  function summarized(options) {
    const messages = options.messages || [];
    const kept = messages.slice(-(options.tailCount || 10));
    const earlierCount = messages.length - kept.length;
    const earlierTokens = CH.estimateTokens(transcript(messages.slice(0, earlierCount)));

    return [
      INSTRUCTION,
      '',
      `The earlier part of this conversation (${earlierCount} messages, about ` +
        `${earlierTokens.toLocaleString()} tokens) is summarized below. Treat the ` +
        'summary as background you already know, then continue from the last ' +
        'message below.',
      '',
      '--- SUMMARY OF THE EARLIER PART ---',
      String(options.summary || '').trim(),
      '--- END OF SUMMARY ---',
      '',
      `--- LAST ${kept.length} MESSAGES, VERBATIM ---`,
      transcript(kept),
      '',
      ...(filesSection(messages).length ? [...filesSection(messages), ''] : []),
      '--- END OF TRANSCRIPT ---',
    ].join('\n');
  }

  /**
   * No-API fallback: no summary could be made, so keep the opening messages
   * (usually the original request) and the last ones, and say what is missing.
   */
  function trimmed(options) {
    const messages = options.messages || [];
    const headCount = options.headCount || 2;
    const tailCount = options.tailCount || 10;
    const tokens = CH.estimateTokens(transcript(messages));

    if (messages.length <= headCount + tailCount) {
      return full({ messages, label: options.label, date: options.date });
    }

    const head = messages.slice(0, headCount);
    const kept = messages.slice(-tailCount);
    const omitted = messages.length - head.length - kept.length;

    return [
      INSTRUCTION,
      '',
      `This conversation is long — ${messages.length} messages, about ` +
        `${tokens.toLocaleString()} tokens — and it was not summarized` +
        `${options.reason ? ` (${options.reason})` : ''}, so ${omitted} messages ` +
        'in the middle are missing. The opening messages and the last ones are ' +
        'below.',
      '',
      '--- OPENING MESSAGES ---',
      transcript(head),
      '',
      `--- LAST ${kept.length} MESSAGES, VERBATIM ` +
        `(${omitted} messages in between left out) ---`,
      transcript(kept),
      '',
      ...(filesSection(messages).length ? [...filesSection(messages), ''] : []),
      '--- END OF TRANSCRIPT ---',
    ].join('\n');
  }

  /**
   * The panel's own format: only the selected messages, with the header and
   * numbering as separate switches. Used for copying and for .md/.txt exports.
   */
  function compose(options) {
    const messages = options.messages || [];
    const date = options.date || new Date();
    const tokens = CH.estimateTokens(transcript(messages));
    const lines = [];

    if (options.includeHeader !== false) {
      lines.push(INSTRUCTION, '', '--- HANDOFF TRANSCRIPT ---');
      lines.push(
        `Source: ${options.label} · ${messages.length} messages · ` +
          `~${tokens.toLocaleString()} tokens · exported ${stamp(date)}`,
      );
      lines.push('');
    }

    messages.forEach((message, index) => {
      const who = message.role === 'user' ? 'User' : 'Assistant';
      const heading = options.number ? `${index + 1}. ${who}` : who;
      const files = filesLine(message);
      if (options.plain) {
        lines.push(`${heading}:`, message.text, '');
      } else {
        lines.push(`**${heading}**`, '', message.text, '');
      }
      if (files) lines.push(options.plain ? files : `> ${files}`, '');
    });

    if (options.includeHeader !== false) {
      const files = filesSection(messages);
      if (files.length) lines.push('', ...files);
      lines.push('--- END OF TRANSCRIPT ---');
    }

    return lines.join('\n').trim();
  }

  /** Portable machine-readable form, for .json downloads. */
  function json(options) {
    const messages = options.messages || [];

    return {
      format: 'chat-handoff',
      version: 1,
      source: {
        site: options.site,
        label: options.label,
        url: options.url,
        title: options.title,
      },
      exportedAt: (options.date || new Date()).toISOString(),
      messageCount: messages.length,
      estimatedTokens: tokenCount(messages),
      limits: {
        maxTokens: options.maxTokens,
        tailMessages: options.tailCount,
      },
      truncated: Boolean(options.truncated),
      messages,
    };
  }

  CH.handoff = {
    INSTRUCTION,
    transcript,
    filesLine,
    filesSection,
    tokenCount,
    stamp,
    fileBase,
    full,
    tail,
    summarized,
    trimmed,
    compose,
    json,
  };
})();
