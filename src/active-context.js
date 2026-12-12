/*
 * CarryMyChat — the one active conversation context.
 *
 * v0.16.0 gave every screen its own reading of the page. A preview could keep
 * an old task after the tab moved to another conversation, and a slow async
 * reply could overwrite a newer capture. This module is the one place that
 * says which conversation is active, and which capture it belongs to.
 *
 *   identify({platform, url})       -> { platform, conversationId }
 *   begin({platform, url, ...})     -> snapshot with a new token
 *   current()                       -> the snapshot or null
 *   isCurrent(token)                -> false after navigation or a new capture
 *   commit(token, patch)            -> apply only if the token is still current
 *   selectProject(project)          -> label a saved project on the snapshot
 *   watch(fn)                       -> called on every change
 *
 * Every derived result (preview, readiness, test questions, screenshot
 * analysis, downloads) records the snapshot's `captureId`, so a result from an
 * earlier capture can be recognised and dropped instead of shown.
 *
 * Pure: no DOM, no chrome.*, so Node can test it.
 */
(() => {
  'use strict';

  const CH = (globalThis.CH = globalThis.CH || {});

  const VERSION = '0.16.0';

  let sequence = 0;
  let snapshot = null;
  const listeners = new Set();

  function text(value) {
    return String(value == null ? '' : value).trim();
  }

  /** The conversation id a platform puts in its URL. Empty when there is none. */
  function conversationIdOf(platform, url) {
    let pathname = '';
    try {
      pathname = new URL(String(url || '')).pathname;
    } catch {
      pathname = String(url || '');
    }
    const site = text(platform).toLowerCase();
    if (site === 'gemini') {
      const match = pathname.match(/\/app\/([A-Za-z0-9_-]+)/);
      return match ? match[1] : '';
    }
    if (site === 'claude') {
      const match = pathname.match(/\/(?:chat|project)\/([A-Za-z0-9_-]+)/);
      return match ? match[1] : '';
    }
    const match = pathname.match(/\/(?:c|chat|conversation|g)\/([A-Za-z0-9_-]+)/);
    return match ? match[1] : '';
  }

  function identify(input) {
    const platform = text(input && input.platform) || 'chat';
    return {
      platform,
      conversationId: conversationIdOf(platform, input && input.url),
    };
  }

  function newCaptureId(platform, conversationId) {
    sequence += 1;
    return `${text(platform) || 'chat'}:${text(conversationId) || 'unknown'}:${Date.now().toString(36)}-${sequence}`;
  }

  function emit(reason) {
    for (const listener of [...listeners]) {
      try {
        listener(snapshot ? { ...snapshot } : null, reason);
      } catch (error) {
        console.warn('[CarryMyChat] Context listener failed.', error);
      }
    }
  }

  /**
   * Start a new active context. Any older token stops matching at once, so a
   * late result from the previous conversation can check and drop itself.
   */
  function begin(input = {}) {
    const ids = identify(input);
    const at = Date.now();
    snapshot = {
      version: VERSION,
      token: `ctx-${at.toString(36)}-${++sequence}`,
      platform: ids.platform,
      conversationId: ids.conversationId,
      captureId: newCaptureId(ids.platform, ids.conversationId),
      url: text(input.url),
      title: text(input.title) || 'Conversation',
      label: text(input.label) || ids.platform,
      messages: Array.isArray(input.messages) ? input.messages : [],
      capture: input.capture || {},
      project: input.project || null,
      at,
      reason: text(input.reason) || 'capture',
    };
    emit('begin');
    return { ...snapshot };
  }

  function current() {
    return snapshot ? { ...snapshot } : null;
  }

  function token() {
    return snapshot ? snapshot.token : '';
  }

  function captureId() {
    return snapshot ? snapshot.captureId : '';
  }

  function isCurrent(candidate) {
    return Boolean(snapshot && candidate && candidate === snapshot.token);
  }

  function belongsTo(candidateCaptureId) {
    return Boolean(snapshot && candidateCaptureId && candidateCaptureId === snapshot.captureId);
  }

  /** Apply a patch only when that token is still the active one. */
  function commit(candidate, patch) {
    if (!isCurrent(candidate)) return null;
    snapshot = { ...snapshot, ...(patch || {}), token: snapshot.token, captureId: snapshot.captureId };
    emit('commit');
    return { ...snapshot };
  }

  /** A snapshot may move to a new capture after "Continue loading". */
  function nextCapture(candidate, input = {}) {
    if (!isCurrent(candidate)) return null;
    sequence += 1;
    snapshot = {
      ...snapshot,
      captureId: newCaptureId(snapshot.platform, snapshot.conversationId),
      token: `ctx-${Date.now().toString(36)}-${sequence}`,
      messages: Array.isArray(input.messages) ? input.messages : snapshot.messages,
      capture: input.capture || snapshot.capture || {},
      at: Date.now(),
      reason: text(input.reason) || 'recapture',
    };
    emit('recapture');
    return { ...snapshot };
  }

  /** The saved project the user picked on purpose, shown as a visible label. */
  function selectProject(project) {
    if (!snapshot) return null;
    snapshot = {
      ...snapshot,
      project: project && project.id
        ? { id: project.id, name: text(project.name) || 'Project' }
        : null,
    };
    emit('project');
    return { ...snapshot };
  }

  /** Clear the context when the tab leaves the conversation. */
  function invalidate(reason) {
    if (!snapshot) return;
    snapshot = null;
    emit(text(reason) || 'invalidate');
  }

  function sameConversation(left, right) {
    if (!left || !right) return false;
    return left.platform === right.platform && left.conversationId === right.conversationId;
  }

  function watch(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  CH.active = {
    VERSION,
    identify,
    conversationIdOf,
    begin,
    current,
    token,
    captureId,
    isCurrent,
    belongsTo,
    commit,
    nextCapture,
    selectProject,
    invalidate,
    sameConversation,
    watch,
  };
})();
