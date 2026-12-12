/*
 * CarryMyChat — reading ChatGPT's own data export.
 *
 * ChatGPT → Settings → Data controls → Export sends a zip whose
 * conversations.json is a list of conversations shaped like:
 *
 *   {
 *     "title": "Instagram Unban Proofs",
 *     "create_time": 1764979313.12,
 *     "current_node": "<id of the last message on the open branch>",
 *     "mapping": {
 *       "<id>": {
 *         "parent": "<id or null>",
 *         "children": ["<id>", ...],
 *         "message": {
 *           "author": { "role": "user" | "assistant" | "system" | "tool" },
 *           "content": { "content_type": "text", "parts": ["..."] },
 *           "create_time": 1764979313.12,
 *           "metadata": { "is_visually_hidden_from_conversation": true }
 *         }
 *       }
 *     }
 *   }
 *
 * A conversation is a tree because edits and regenerations branch it. Only
 * the branch that ends at current_node was on screen, so that is the one
 * walked here. Pure: no DOM, no chrome APIs, so it can be checked in Node.
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});

  // Content shapes that never belong in a handoff: hidden reasoning and the
  // synthetic messages that carry custom instructions.
  const SKIP_CONTENT_TYPES = new Set([
    'thoughts',
    'reasoning_recap',
    'model_editable_context',
    'user_editable_context',
  ]);

  function load(text) {
    let data;
    try {
      data = JSON.parse(String(text || ''));
    } catch {
      throw new Error(
        "That file is not valid JSON. Export it again from ChatGPT: " +
          'Settings → Data controls → Export data.',
      );
    }

    const list = Array.isArray(data)
      ? data
      : Array.isArray(data && data.conversations)
        ? data.conversations
        : null;

    if (!list) {
      throw new Error(
        "That doesn't look like ChatGPT's conversations.json — it should hold a " +
          'list of conversations.',
      );
    }

    const conversations = [];
    for (const [index, item] of list.entries()) {
      if (!item || typeof item !== 'object') continue;
      const messages = messagesOf(item);
      if (!messages.length) continue;

      conversations.push({
        index,
        id: String(item.id || item.conversation_id || `conversation-${index}`),
        title: cleanTitle(item.title),
        createdAt: timestamp(item.create_time),
        updatedAt: timestamp(item.update_time) || timestamp(item.create_time),
        messageCount: messages.length,
        messages,
      });
    }

    conversations.sort(
      (a, b) => (b.updatedAt ? b.updatedAt.getTime() : 0) - (a.updatedAt ? a.updatedAt.getTime() : 0),
    );

    return { conversations };
  }

  /** The messages on the branch that was last open, oldest first. */
  function messagesOf(item) {
    const mapping = item && item.mapping;
    if (!mapping || typeof mapping !== 'object') return [];

    let nodeId = item.current_node || item.currentNode || newestLeaf(mapping);

    const chain = [];
    const seen = new Set();
    while (nodeId && mapping[nodeId] && !seen.has(nodeId)) {
      seen.add(nodeId);
      const node = mapping[nodeId];
      chain.push(node);
      nodeId = node.parent;
    }
    chain.reverse();

    const messages = [];
    for (const node of chain) {
      const message = node && node.message;
      if (!message || !message.author) continue;

      const role = message.author.role;
      if (role !== 'user' && role !== 'assistant') continue;

      const metadata = message.metadata || {};
      if (metadata.is_visually_hidden_from_conversation) continue;

      const text = textOf(message);
      if (!text) continue;

      messages.push({ role, text });
    }

    return messages;
  }

  // Without current_node (older exports), take the most recent branch: a node
  // with no children whose message is the newest one in the tree.
  function newestLeaf(mapping) {
    let best = '';
    let bestTime = -1;

    for (const [id, node] of Object.entries(mapping)) {
      if (!node) continue;
      if ((node.children || []).length) continue;
      const message = node.message;
      const time = message ? Number(message.create_time) || 0 : 0;
      if (time > bestTime) {
        best = id;
        bestTime = time;
      }
    }

    return best || Object.keys(mapping).pop() || '';
  }

  function textOf(message) {
    const content = message.content || {};
    if (SKIP_CONTENT_TYPES.has(content.content_type)) return '';

    if (Array.isArray(content.parts)) {
      const text = content.parts
        .map(partText)
        .filter(Boolean)
        .join('\n')
        .trim();
      if (text) return text;
    }

    if (typeof content.text === 'string' && content.text.trim()) {
      return content.text.trim();
    }
    return '';
  }

  function partText(part) {
    if (typeof part === 'string') return part;
    if (!part || typeof part !== 'object') return '';
    if (typeof part.text === 'string') return part.text;
    if (part.content_type === 'image_asset_pointer') return '[image]';
    if (typeof part.name === 'string' && part.name) return `[${part.name}]`;
    return '';
  }

  function timestamp(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return null;
    return new Date(number * 1000);
  }

  function cleanTitle(title) {
    const text = String(title || '')
      .replace(/\s+/g, ' ')
      .trim();
    return text || 'Untitled conversation';
  }

  CH.importer = { load, messagesOf, newestLeaf, textOf };
})();
