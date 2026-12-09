/**
 * OmniDesk 前端统一 SSE 订阅客户端（优先复用全站唯一 SharedWorker，自动降级直连）
 * 同时负责实时感知并上报当前标签页的可见性（Page Visibility）与窗口焦点（Focus）状态。
 */
(function (global) {
  'use strict';

  const listeners = {
    ai: new Set(),
    reminders: new Set()
  };

  let workerPort = null;
  let fallbackAiEs = null;
  let fallbackRemEs = null;
  let fallbackAiClientId = '';
  let fallbackRemClientId = '';
  let fallbackBootId = '';
  let fallbackSyncTimer = null;
  let initialized = false;
  let presenceBound = false;

  function getLocalPresence() {
    const visible = typeof document !== 'undefined' ? document.visibilityState === 'visible' : true;
    const focused = typeof document !== 'undefined' && typeof document.hasFocus === 'function'
      ? document.hasFocus()
      : true;
    const browserNotify = typeof Notification !== 'undefined' && Notification.permission === 'granted';
    return {
      visible,
      focused,
      active: visible && focused,
      hasRemindersUi: listeners.reminders.size > 0,
      hasAiUi: listeners.ai.size > 0,
      browserNotify
    };
  }

  function postFallbackPresence(immediate = false) {
    const send = () => {
      const st = getLocalPresence();
      if (fallbackRemClientId) {
        fetch('/api/reminders/presence', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientId: fallbackRemClientId,
            active: st.hasRemindersUi && st.active,
            visible: st.hasRemindersUi && st.visible,
            browserNotify: st.hasRemindersUi && st.browserNotify
          }),
          keepalive: true
        }).catch(() => {});
      }
      if (fallbackAiClientId) {
        fetch('/api/ai/presence', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientId: fallbackAiClientId,
            active: st.hasAiUi && st.active,
            visible: st.hasAiUi && st.visible
          }),
          keepalive: true
        }).catch(() => {});
      }
    };
    if (fallbackSyncTimer) {
      clearTimeout(fallbackSyncTimer);
      fallbackSyncTimer = null;
    }
    if (immediate) {
      send();
    } else {
      fallbackSyncTimer = setTimeout(send, 120);
    }
  }

  function reportPresence(immediate = false) {
    const state = getLocalPresence();
    if (workerPort) {
      try {
        workerPort.postMessage({ type: 'presence', state, immediate });
      } catch (_) {}
      return;
    }
    postFallbackPresence(immediate);
  }

  function bindPresenceListeners() {
    if (presenceBound || typeof window === 'undefined') return;
    presenceBound = true;
    document.addEventListener('visibilitychange', () => reportPresence(true));
    window.addEventListener('focus', () => reportPresence(true));
    window.addEventListener('blur', () => reportPresence(true));
    window.addEventListener('pageshow', () => reportPresence(true));
    window.addEventListener('pagehide', () => reportPresence(true));
  }

  function dispatch(channel, event, data) {
    if (channel === 'ai' && event === 'system.reload') {
      window.location.reload();
      return;
    }
    const set = listeners[channel];
    if (!set) return;
    for (const fn of set) {
      try { fn(event, data); } catch (_) {}
    }
  }

  function initFallback() {
    if (typeof EventSource === 'undefined') return;
    const st = getLocalPresence();
    if (!fallbackAiEs) {
      const qs = `active=${st.hasAiUi && st.active ? '1' : '0'}&visible=${st.hasAiUi && st.visible ? '1' : '0'}`;
      const es = new EventSource(`/api/ai/events?${qs}`);
      fallbackAiEs = es;
      [
        'system.connected', 'system.reload', 'system.settings_updated',
        'run.start', 'run.end', 'run.error',
        'agent.state', 'delegation.start', 'delegation.tool', 'delegation.end', 'node.approval_required',
        'media.job_updated',
        'inbox.new', 'inbox.updated', 'workflow.run_start',
        'workflow.step_start', 'workflow.step_end', 'workflow.run_end'
      ].forEach((evName) => {
        es.addEventListener(evName, (e) => {
          let data = {};
          try { data = JSON.parse(e.data || '{}'); } catch (_) {}
          if (evName === 'system.connected') {
            const cid = data?.payload?.clientId || data?.clientId || '';
            if (cid) {
              fallbackAiClientId = cid;
              postFallbackPresence(true);
            }
            const bid = data?.payload?.bootId || data?.bootId || '';
            if (bid && fallbackBootId && bid !== fallbackBootId) {
              window.location.reload();
              return;
            }
            if (bid) fallbackBootId = bid;
          }
          dispatch('ai', evName, data);
        });
      });
      es.onerror = () => {
        fallbackAiClientId = '';
        dispatch('ai', 'system.offline', {});
      };
    }
    if (!fallbackRemEs && listeners.reminders.size > 0) {
      const qs = `browserNotify=${st.browserNotify ? '1' : '0'}&active=${st.active ? '1' : '0'}&visible=${st.visible ? '1' : '0'}`;
      const es = new EventSource(`/api/reminders/events?${qs}`);
      fallbackRemEs = es;
      ['reminder.connected', 'reminder.triggered'].forEach((evName) => {
        es.addEventListener(evName, (e) => {
          let data = {};
          try { data = JSON.parse(e.data || '{}'); } catch (_) {}
          if (evName === 'reminder.connected' && data?.clientId) {
            fallbackRemClientId = data.clientId;
            postFallbackPresence(true);
          }
          dispatch('reminders', evName, data);
        });
      });
      es.onerror = () => {
        fallbackRemClientId = '';
      };
    }
  }

  function ensureInit() {
    if (initialized) return;
    initialized = true;
    bindPresenceListeners();

    if (typeof SharedWorker !== 'undefined') {
      try {
        const worker = new SharedWorker('/sse-worker.js?v=2', { name: 'omnidesk-sse-bus-v2' });
        workerPort = worker.port;
        workerPort.onmessage = (ev) => {
          const msg = ev.data || {};
          if (msg.channel && msg.event) {
            dispatch(msg.channel, msg.event, msg.data || {});
          }
        };
        workerPort.start();
        workerPort.postMessage({ type: 'ping' });
        reportPresence(true);

        window.addEventListener('beforeunload', () => {
          try { workerPort.postMessage({ type: 'disconnect' }); } catch (_) {}
        });
        return;
      } catch (_) {}
    }

    initFallback();
    window.addEventListener('beforeunload', () => {
      try { fallbackAiEs?.close(); } catch (_) {}
      try { fallbackRemEs?.close(); } catch (_) {}
    });
  }

  function subscribe(channel, handler) {
    if (!listeners[channel] || typeof handler !== 'function') return () => {};
    listeners[channel].add(handler);
    ensureInit();
    if (!workerPort && channel === 'reminders' && !fallbackRemEs) {
      initFallback();
    }
    if (workerPort && channel === 'ai') {
      try { workerPort.postMessage({ type: 'ping' }); } catch (_) {}
    }
    reportPresence(true);
    return () => {
      listeners[channel].delete(handler);
      reportPresence(true);
    };
  }

  global.OmniSse = {
    subscribe,
    syncPresence: () => reportPresence(true),
    isPageActive: () => getLocalPresence().active
  };
})(window);
