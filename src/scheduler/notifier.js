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
 * 将 XML 文本进行安全转义，防止 Toast 模板解析失败
 */
function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * 将 PowerShell 单引号字符串进行安全转义
 */
function escapePsSingleQuote(str) {
  return String(str || '').replace(/'/g, "''");
}

/**
 * 在 Windows 桌面发送原生系统通知（零外部依赖，网页关闭也能准时弹出）
 * - 使用 UTF-16LE Base64 (-EncodedCommand) 传参，彻底避免中文乱码与命令注入
 * - 优先使用 Windows 10/11 原生 WinRT Toast 通知（现代卡片、带提示音、驻留通知中心）
 * - 若系统不支持 WinRT（如精简版/旧版系统），自动降级为 NotifyIcon 托盘气泡
 */
function sendWindowsToast(title, body, options = {}) {
  if (process.platform !== 'win32') return false;
  const cleanTitle = String(title || 'OmniDesk 定时提醒').replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  const cleanBody = String(body || '您有一条到点的定时提醒').replace(/[\r\n]+/g, ' ').trim().slice(0, 240);
  const xmlTitle = escapeXml(cleanTitle);
  const xmlBody = escapeXml(cleanBody);
  const psTitle = escapePsSingleQuote(cleanTitle);
  const psBody = escapePsSingleQuote(cleanBody);
  const scenario = options.urgent ? ' scenario="reminder"' : '';

  const psScript = [
    '$ErrorActionPreference = "Stop"',
    'try {',
    '  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
    `  $template = '<toast${scenario}><visual><binding template="ToastGeneric"><text>${xmlTitle}</text><text>${xmlBody}</text></binding></visual><audio src="ms-winsoundevent:Notification.Reminder"/></toast>'`,
    '  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
    '  $xml.LoadXml($template)',
    '  $toast = New-Object Windows.UI.Notifications.ToastNotification $xml',
    '  $appId = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"',
    '  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)',
    '} catch {',
    '  try {',
    '    Add-Type -AssemblyName System.Windows.Forms',
    '    Add-Type -AssemblyName System.Drawing',
    '    $n = New-Object System.Windows.Forms.NotifyIcon',
    '    $n.Icon = [System.Drawing.SystemIcons]::Information',
    `    $n.BalloonTipTitle = '${psTitle}'`,
    `    $n.BalloonTipText = '${psBody}'`,
    '    $n.Visible = $true',
    '    $n.ShowBalloonTip(8000)',
    '    Start-Sleep -Milliseconds 8200',
    '    $n.Dispose()',
    '  } catch {}',
    '}'
  ].join('\n');

  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

  try {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      {
        windowsHide: true,
        timeout: 15000
      }
    );
    if (child && typeof child.unref === 'function') child.unref();
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 跨平台系统原生桌面通知（支持 Windows / macOS / Linux）
 */
function sendDesktopNotification(title, body, options = {}) {
  const cleanTitle = String(title || 'OmniDesk 定时提醒').replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  const cleanBody = String(body || '您有一条到点的定时提醒').replace(/[\r\n]+/g, ' ').trim().slice(0, 240);

  if (process.platform === 'win32') {
    return sendWindowsToast(cleanTitle, cleanBody, options);
  }
  if (process.platform === 'darwin') {
    try {
      const esc = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const script = `display notification "${esc(cleanBody)}" with title "${esc(cleanTitle)}" sound name "default"`;
      const child = execFile('osascript', ['-e', script], { timeout: 8000 });
      if (child && typeof child.unref === 'function') child.unref();
      return true;
    } catch (_) {
      return false;
    }
  }
  if (process.platform === 'linux') {
    try {
      const child = execFile('notify-send', ['-a', 'OmniDesk', cleanTitle, cleanBody], { timeout: 8000 });
      if (child && typeof child.unref === 'function') child.unref();
      return true;
    } catch (_) {
      return false;
    }
  }
  return false;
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
  sendWindowsToast,
  sendDesktopNotification
};
