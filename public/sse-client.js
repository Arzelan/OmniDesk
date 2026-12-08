/**
 * OmniDesk 前端统一 SSE 订阅客户端（优先复用全站唯一 SharedWorker，自动降级直连）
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
  let fallbackBootId = '';
  let initialized = false;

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
    if (!fallbackAiEs) {
      const es = new EventSource('/api/ai/events');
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
      es.onerror = () => dispatch('ai', 'system.offline', {});
    }
    if (!fallbackRemEs && listeners.reminders.size > 0) {
      const es = new EventSource('/api/reminders/events?browserNotify=1');
      fallbackRemEs = es;
      ['reminder.connected', 'reminder.triggered'].forEach((evName) => {
        es.addEventListener(evName, (e) => {
          let data = {};
          try { data = JSON.parse(e.data || '{}'); } catch (_) {}
          dispatch('reminders', evName, data);
        });
      });
    }
  }

  function ensureInit() {
    if (initialized) return;
    initialized = true;

    if (typeof SharedWorker !== 'undefined') {
      try {
        const worker = new SharedWorker('/sse-worker.js', { name: 'omnidesk-sse-bus-v1' });
        workerPort = worker.port;
        workerPort.onmessage = (ev) => {
          const msg = ev.data || {};
          if (msg.channel && msg.event) {
            dispatch(msg.channel, msg.event, msg.data || {});
          }
        };
        workerPort.start();
        workerPort.postMessage({ type: 'ping' });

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
    return () => {
      listeners[channel].delete(handler);
    };
  }

  global.OmniSse = { subscribe };
})(window);
