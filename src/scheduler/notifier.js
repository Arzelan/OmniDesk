/**
 * OmniDesk 2.0 主动消息收件箱（Inbox）与 Windows 原生桌面通知推送
 * - 持久化在 data/ai/inbox.json
 * - 网页打开时通过 SSE 实时推送至收件箱红点与浏览器通知；
 * - 网页关闭时可选通过 Windows 原生 PowerShell 桌面气泡触达，零外部依赖。
 */

const crypto = require('crypto');
const { execFile } = require('child_process');
const { AI_PATHS, ensureAiDirs, readJsonSafe, writeJsonAtomic } = require('../core/paths');
const { aiEventBus } = require('../core/event-bus');
const { readAiSettings } = require('../core/ai-settings');

function readInbox() {
  ensureAiDirs();
  const list = readJsonSafe(AI_PATHS.inboxFile, []);
  return Array.isArray(list) ? list : [];
}

function saveInbox(list) {
  ensureAiDirs();
  writeJsonAtomic(AI_PATHS.inboxFile, Array.isArray(list) ? list.slice(0, 100) : []);
}

function listInbox({ unreadOnly = false } = {}) {
  let list = readInbox();
  if (unreadOnly) list = list.filter((x) => !x.read);
  return list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function countTodayProactive() {
  const today = new Date().toISOString().slice(0, 10);
  return readInbox().filter((x) => x.kind === 'proactive' && new Date(x.createdAt || 0).toISOString().slice(0, 10) === today).length;
}

/**
 * 在 Windows 桌面发送原生系统通知气泡（零依赖，网页关闭也能看到）
 */
function sendWindowsToast(title, body) {
  if (process.platform !== 'win32') return;
  const safeTitle = String(title || 'OmniDesk AI 小助手').replace(/['"`$\r\n]/g, ' ').slice(0, 60);
  const safeBody = String(body || '').replace(/['"`$\r\n]/g, ' ').slice(0, 180);

  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$n = New-Object System.Windows.Forms.NotifyIcon',
    '$n.Icon = [System.Drawing.SystemIcons]::Information',
    '$n.BalloonTipTitle = "' + safeTitle + '"',
    '$n.BalloonTipText = "' + safeBody + '"',
    '$n.Visible = $true',
    '$n.ShowBalloonTip(5000)',
    'Start-Sleep -Milliseconds 5200',
    '$n.Dispose()'
  ].join('; ');

  try {
    const child = execFile('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], {
      windowsHide: true,
      timeout: 10000
    });
    if (child && typeof child.unref === 'function') child.unref();
  } catch (_) {}
}

/**
 * 写入一条主动消息并触发 SSE + 可选 Windows 原生通知
 */
function pushInboxMessage(payload = {}) {
  const now = Date.now();
  const item = {
    id: 'inb-' + now.toString(36) + '-' + crypto.randomBytes(3).toString('hex'),
    agentId: String(payload.agentId || 'default'),
    agentName: String(payload.agentName || 'OmniDesk 小助手'),
    agentAvatar: String(payload.agentAvatar || '✨'),
    kind: payload.kind || 'proactive', // 'proactive' | 'reflection' | 'skill_draft'
    title: String(payload.title || '小助手主动发起沟通').trim(),
    content: String(payload.content || '').trim(),
    sessionId: String(payload.sessionId || ''),
    read: false,
    createdAt: now
  };

  const list = readInbox();
  list.unshift(item);
  saveInbox(list);

  aiEventBus.emit('inbox.new', { item }, { agentId: item.agentId, sessionId: item.sessionId });

  const settings = readAiSettings();
  if (settings.heartbeat?.windowsToastEnabled !== false && payload.notifyDesktop !== false) {
    sendWindowsToast(`${item.agentAvatar} ${item.agentName} · ${item.title}`, item.content);
  }
  return item;
}

function markInboxRead(id) {
  const list = readInbox();
  const target = list.find((x) => x.id === id);
  if (!target) return false;
  target.read = true;
  saveInbox(list);
  return true;
}

function markAllInboxRead() {
  const list = readInbox().map((x) => ({ ...x, read: true }));
  saveInbox(list);
  return true;
}

function deleteInboxItem(id) {
  const list = readInbox();
  const next = list.filter((x) => x.id !== id);
  if (next.length === list.length) return false;
  saveInbox(next);
  return true;
}

module.exports = {
  listInbox,
  countTodayProactive,
  pushInboxMessage,
  markInboxRead,
  markAllInboxRead,
  deleteInboxItem,
  sendWindowsToast
};
