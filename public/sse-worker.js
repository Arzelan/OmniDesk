/**
 * OmniDesk 全站共享 SSE 连接总线（SharedWorker）
 * 彻底解决 HTTP/1.1 同域名 6 并发连接限制，并聚合全站多标签页的前台活跃状态（Presence）：
 * - 无论用户打开 1 个还是 20 个 OmniDesk 标签页，全站永远只维护 1 条 /api/ai/events + 1 条 /api/reminders/events；
 * - 实时汇总所有已开标签页的 visibilityState、窗口焦点与通知权限并上报后端，
 *   确保当用户切走标签页、最小化浏览器或切到其他桌面软件时，后端立即通过系统原生桌面通知触达；
 * - 监听服务端 bootId：服务重启后 1 秒内自动重连，一旦发现新 bootId 立即广播 system.reload 原地刷新所有已开标签页。
 */

const ports = new Set();
/** @type {Map<MessagePort, { visible: boolean, focused: boolean, active: boolean, hasRemindersUi: boolean, hasAiUi: boolean, browserNotify: boolean }>} */
const portStates = new Map();

let aiEs = null;
let remEs = null;
let aiReconnectTimer = null;
let remReconnectTimer = null;
let presenceSyncTimer = null;
let lastBootId = '';
let aiClientId = '';
let remClientId = '';
let aiConnected = false;
let lastSyncedRemKey = '';
let lastSyncedAiKey = '';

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

function computeAggregatePresence() {
  let remActive = false;
  let remVisible = false;
  let remBrowserNotify = false;
  let aiActive = false;
  let aiVisible = false;

  for (const st of portStates.values()) {
    if (!st) continue;
    if (st.hasRemindersUi) {
      if (st.active) remActive = true;
      if (st.visible) remVisible = true;
      if (st.browserNotify) remBrowserNotify = true;
    }
    if (st.hasAiUi) {
      if (st.active) aiActive = true;
      if (st.visible) aiVisible = true;
    }
  }
  return { remActive, remVisible, remBrowserNotify, aiActive, aiVisible };
}

function syncPresenceToServer(force = false) {
  const agg = computeAggregatePresence();

  if (remClientId) {
    const remKey = `${remClientId}:${agg.remActive ? 1 : 0}:${agg.remVisible ? 1 : 0}:${agg.remBrowserNotify ? 1 : 0}`;
    if (force || remKey !== lastSyncedRemKey) {
      lastSyncedRemKey = remKey;
      fetch('/api/reminders/presence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: remClientId,
          active: agg.remActive,
          visible: agg.remVisible,
          browserNotify: agg.remBrowserNotify
        }),
        keepalive: true
      }).catch(() => {});
    }
  }

  if (aiClientId) {
    const aiKey = `${aiClientId}:${agg.aiActive ? 1 : 0}:${agg.aiVisible ? 1 : 0}`;
    if (force || aiKey !== lastSyncedAiKey) {
      lastSyncedAiKey = aiKey;
      fetch('/api/ai/presence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: aiClientId,
          active: agg.aiActive,
          visible: agg.aiVisible
        }),
        keepalive: true
      }).catch(() => {});
    }
  }
}

function schedulePresenceSync(delayMs = 120) {
  if (presenceSyncTimer) clearTimeout(presenceSyncTimer);
  presenceSyncTimer = setTimeout(() => {
    presenceSyncTimer = null;
    syncPresenceToServer(false);
  }, delayMs);
}

function removePort(port) {
  ports.delete(port);
  portStates.delete(port);
  if (ports.size === 0) {
    closeAllIfNoPorts();
  } else {
    syncPresenceToServer(false);
  }
}

function broadcast(msg) {
  for (const port of Array.from(ports)) {
    try {
      port.postMessage(msg);
    } catch (_) {
      ports.delete(port);
      portStates.delete(port);
    }
  }
  if (ports.size === 0) {
    closeAllIfNoPorts();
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
  aiClientId = '';
  lastSyncedAiKey = '';
  if (ports.size === 0) return;

  const agg = computeAggregatePresence();
  const qs = `active=${agg.aiActive ? '1' : '0'}&visible=${agg.aiVisible ? '1' : '0'}`;
  const es = new EventSource(`/api/ai/events?${qs}`);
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
        const cid = data?.payload?.clientId || data?.clientId || '';
        if (cid) {
          aiClientId = cid;
          syncPresenceToServer(true);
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
    aiClientId = '';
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
  remClientId = '';
  lastSyncedRemKey = '';
  if (ports.size === 0) return;

  const agg = computeAggregatePresence();
  const qs = `browserNotify=${agg.remBrowserNotify ? '1' : '0'}&active=${agg.remActive ? '1' : '0'}&visible=${agg.remVisible ? '1' : '0'}`;
  const es = new EventSource(`/api/reminders/events?${qs}`);
  remEs = es;

  for (const evName of REM_EVENTS) {
    es.addEventListener(evName, (e) => {
      let data = {};
      try { data = JSON.parse(e.data || '{}'); } catch (_) {}
      if (evName === 'reminder.connected') {
        if (data?.clientId) {
          remClientId = data.clientId;
          syncPresenceToServer(true);
        }
      }
      broadcast({ channel: 'reminders', event: evName, data });
    });
  }

  es.onerror = () => {
    remClientId = '';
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
  if (presenceSyncTimer) { clearTimeout(presenceSyncTimer); presenceSyncTimer = null; }
  if (aiReconnectTimer) { clearInterval(aiReconnectTimer); aiReconnectTimer = null; }
  if (remReconnectTimer) { clearTimeout(remReconnectTimer); remReconnectTimer = null; }
  if (aiEs) { try { aiEs.close(); } catch (_) {} aiEs = null; }
  if (remEs) { try { remEs.close(); } catch (_) {} remEs = null; }
  aiClientId = '';
  remClientId = '';
  lastSyncedAiKey = '';
  lastSyncedRemKey = '';
  aiConnected = false;
}

self.onconnect = (event) => {
  const port = event.ports[0];
  if (!port) return;
  ports.add(port);
  portStates.set(port, {
    visible: false,
    focused: false,
    active: false,
    hasRemindersUi: false,
    hasAiUi: false,
    browserNotify: false
  });

  port.onmessage = (ev) => {
    const msg = ev.data || {};
    if (msg.type === 'disconnect') {
      removePort(port);
    } else if (msg.type === 'presence' && msg.state) {
      portStates.set(port, {
        visible: Boolean(msg.state.visible),
        focused: Boolean(msg.state.focused),
        active: Boolean(msg.state.active),
        hasRemindersUi: Boolean(msg.state.hasRemindersUi),
        hasAiUi: Boolean(msg.state.hasAiUi),
        browserNotify: Boolean(msg.state.browserNotify)
      });
      schedulePresenceSync(msg.immediate ? 0 : 120);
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
