/**
 * OmniDesk 全站共享 SSE 连接总线（SharedWorker）
 * 彻底解决 HTTP/1.1 同域名 6 并发连接限制：
 * - 无论用户打开 1 个还是 20 个 OmniDesk 标签页，全站永远只维护 1 条 /api/ai/events + 1 条 /api/reminders/events；
 * - 监听服务端 bootId：服务重启后 1 秒内自动重连，一旦发现新 bootId 立即广播 system.reload 原地刷新所有已开标签页。
 */

const ports = new Set();
let aiEs = null;
let remEs = null;
let aiReconnectTimer = null;
let remReconnectTimer = null;
let lastBootId = '';
let aiConnected = false;

const AI_EVENTS = [
  'system.connected',
  'system.reload',
  'system.settings_updated',
  'run.start',
  'run.end',
  'run.error',
  'agent.state',
  'delegation.start',
  'delegation.tool',
  'delegation.end',
  'node.approval_required',
  'media.job_updated',
  'inbox.new',
  'inbox.updated',
  'workflow.run_start',
  'workflow.step_start',
  'workflow.step_end',
  'workflow.run_end'
];

const REM_EVENTS = ['reminder.connected', 'reminder.triggered'];

function broadcast(msg) {
  for (const port of Array.from(ports)) {
    try {
      port.postMessage(msg);
    } catch (_) {
      ports.delete(port);
    }
  }
}

function scheduleAiReconnect() {
  if (aiReconnectTimer || ports.size === 0) return;
  aiReconnectTimer = setInterval(() => {
    if (ports.size === 0) {
      clearInterval(aiReconnectTimer);
      aiReconnectTimer = null;
      return;
    }
    fetch('/api/ai/status', { cache: 'no-store' })
      .then((r) => {
        if (r.ok) {
          clearInterval(aiReconnectTimer);
          aiReconnectTimer = null;
          connectAiSse();
        }
      })
      .catch(() => {});
  }, 1000);
}

function connectAiSse() {
  if (aiEs) {
    try { aiEs.close(); } catch (_) {}
    aiEs = null;
  }
  if (ports.size === 0) return;

  const es = new EventSource('/api/ai/events');
  aiEs = es;

  for (const evName of AI_EVENTS) {
    es.addEventListener(evName, (e) => {
      let data = {};
      try { data = JSON.parse(e.data || '{}'); } catch (_) {}

      if (evName === 'system.connected') {
        aiConnected = true;
        if (aiReconnectTimer) {
          clearInterval(aiReconnectTimer);
          aiReconnectTimer = null;
        }
        const bootId = data?.payload?.bootId || data?.bootId || '';
        if (bootId && lastBootId && bootId !== lastBootId) {
          lastBootId = bootId;
          broadcast({ channel: 'ai', event: 'system.reload', data: { reason: 'server_restarted', bootId } });
          return;
        }
        if (bootId) lastBootId = bootId;
      }

      broadcast({ channel: 'ai', event: evName, data });
    });
  }

  es.onerror = () => {
    aiConnected = false;
    broadcast({ channel: 'ai', event: 'system.offline', data: {} });
    try { es.close(); } catch (_) {}
    aiEs = null;
    scheduleAiReconnect();
  };
}

function scheduleRemReconnect() {
  if (remReconnectTimer || ports.size === 0) return;
  remReconnectTimer = setTimeout(() => {
    remReconnectTimer = null;
    if (ports.size > 0) connectRemSse();
  }, 2000);
}

function connectRemSse() {
  if (remEs) {
    try { remEs.close(); } catch (_) {}
    remEs = null;
  }
  if (ports.size === 0) return;

  const es = new EventSource('/api/reminders/events?browserNotify=1');
  remEs = es;

  for (const evName of REM_EVENTS) {
    es.addEventListener(evName, (e) => {
      let data = {};
      try { data = JSON.parse(e.data || '{}'); } catch (_) {}
      broadcast({ channel: 'reminders', event: evName, data });
    });
  }

  es.onerror = () => {
    try { remEs.close(); } catch (_) {}
    remEs = null;
    scheduleRemReconnect();
  };
}

function ensureConnections() {
  if (!aiEs && !aiReconnectTimer) connectAiSse();
  if (!remEs && !remReconnectTimer) connectRemSse();
}

function closeAllIfNoPorts() {
  if (ports.size > 0) return;
  if (aiReconnectTimer) { clearInterval(aiReconnectTimer); aiReconnectTimer = null; }
  if (remReconnectTimer) { clearTimeout(remReconnectTimer); remReconnectTimer = null; }
  if (aiEs) { try { aiEs.close(); } catch (_) {} aiEs = null; }
  if (remEs) { try { remEs.close(); } catch (_) {} remEs = null; }
  aiConnected = false;
}

self.onconnect = (event) => {
  const port = event.ports[0];
  if (!port) return;
  ports.add(port);

  port.onmessage = (ev) => {
    const msg = ev.data || {};
    if (msg.type === 'disconnect') {
      ports.delete(port);
      closeAllIfNoPorts();
    } else if (msg.type === 'ping') {
      port.postMessage({ channel: 'ai', event: aiConnected ? 'system.connected' : 'system.offline', data: { bootId: lastBootId } });
    }
  };

  port.start();
  ensureConnections();
  if (aiConnected) {
    port.postMessage({ channel: 'ai', event: 'system.connected', data: { bootId: lastBootId } });
  }
};
