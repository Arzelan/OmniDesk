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
 * 写入一条主动消息并触发 SSE + 智能去重的 Windows 原生桌面通知
 * 统一消息策略：
 * - 始终写入收件箱（唯一真相源）并广播 SSE `inbox.new`；
 * - 若当前有活跃网页连接（sseClients > 0），交由网页端统一展示，不再重复弹出 Windows 原生 Toast；
 * - 若网页全部关闭（sseClients === 0）且开启了桌面通知，则由 Windows 原生 Toast 兜底触达。
 */
/**
 * 规范化主动消息附带的快捷建议动作（最多保留 3 条，兼容字符串或 { label, prompt }）
 */
function normalizeSuggestedActions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    let label = '';
    let prompt = '';
    if (typeof entry === 'string') {
      label = entry.trim();
      prompt = label;
    } else if (entry && typeof entry === 'object') {
      label = String(entry.label || entry.title || entry.text || '').trim();
      prompt = String(entry.prompt || entry.message || label).trim();
    }
    if (!label || !prompt) continue;
    const shortLabel = label.slice(0, 24);
    if (seen.has(shortLabel)) continue;
    seen.add(shortLabel);
    out.push({ label: shortLabel, prompt: prompt.slice(0, 400) });
    if (out.length >= 3) break;
  }
  return out;
}

/**
 * 为未自带 suggestedActions 的历史/普通主动消息生成兜底快捷回复胶囊
 */
function buildFallbackSuggestedActions(item = {}) {
  const title = String(item.title || '').trim();
  const topic = title ? `关于「${title}」` : '针对你刚才的提醒';
  return [
    {
      label: '▶ 立即按建议帮我做',
      prompt: `好的，${topic}，请直接按照你刚才的建议帮我落地执行并给出具体方案。`
    },
    {
      label: '✏️ 先聊聊我的具体情况',
      prompt: `${topic}，我想先补充一下我目前的时间安排和限制条件，你可以先问我 2~3 个关键问题再开始规划。`
    },
    {
      label: '📋 先帮我列成待办清单',
      prompt: `${topic}，请先帮我整理成 3~5 条按优先级排序的可执行待办步骤。`
    }
  ];
}

/**
 * 提取主动提醒的中英文 2-gram 与英文/数字词元集合，用于语义近似去重
 */
function extractProactiveTokens(text = '') {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim();
  const tokens = new Set();
  const enWords = clean.match(/[a-z0-9]{2,}/g) || [];
  for (const w of enWords) tokens.add(w);
  const zhChunks = clean.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const chunk of zhChunks) {
    for (let i = 0; i < chunk.length - 1; i++) {
      tokens.add(chunk.slice(i, i + 2));
    }
  }
  return tokens;
}

/**
 * 在最近 windowMs（默认 24 小时）内查找同主题/高度相似的主动提醒，防止换个标题重复骚扰
 */
function findDuplicateProactiveMessage(candidate = {}, existingList = [], windowMs = 24 * 60 * 60 * 1000) {
  const now = Number(candidate.createdAt || Date.now());
  const normTitle = String(candidate.title || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const candTokens = extractProactiveTokens(`${candidate.title || ''} ${candidate.content || ''}`);
  if (!normTitle && candTokens.size === 0) return null;

  for (const ex of Array.isArray(existingList) ? existingList : []) {
    if (!ex || ex.kind !== 'proactive') continue;
    if (now - Number(ex.createdAt || 0) > windowMs) continue;

    const exTitle = String(ex.title || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
    if (normTitle && exTitle && normTitle.length >= 4 && exTitle.length >= 4) {
      if (normTitle === exTitle || normTitle.includes(exTitle) || exTitle.includes(normTitle)) {
        return ex;
      }
    }

    const exTokens = extractProactiveTokens(`${ex.title || ''} ${ex.content || ''}`);
    if (candTokens.size >= 4 && exTokens.size >= 4) {
      let inter = 0;
      for (const t of candTokens) {
        if (exTokens.has(t)) inter++;
      }
      const overlap = inter / Math.min(candTokens.size, exTokens.size);
      const dice = (2 * inter) / (candTokens.size + exTokens.size);
      if (overlap >= 0.45 || dice >= 0.42) {
        return ex;
      }
    }
  }
  return null;
}

function pushInboxMessage(payload = {}) {
  const now = Date.now();
  const suggestedActions = normalizeSuggestedActions(payload.suggestedActions);
  const item = {
    id: 'inb-' + now.toString(36) + '-' + crypto.randomBytes(3).toString('hex'),
    agentId: String(payload.agentId || 'default'),
    agentName: String(payload.agentName || 'OmniDesk 小助手'),
    agentAvatar: String(payload.agentAvatar || '✨'),
    kind: payload.kind || 'proactive', // 'proactive' | 'reflection' | 'skill_draft'
    title: String(payload.title || '小助手主动发起沟通').trim(),
    content: String(payload.content || '').trim(),
    sessionId: String(payload.sessionId || ''),
    suggestedActions,
    read: false,
    createdAt: now
  };

  const list = readInbox();
  if (item.kind === 'proactive' && !payload.allowDuplicate) {
    const dup = findDuplicateProactiveMessage(item, list);
    if (dup) {
      return { ...dup, skipped: true, duplicateOf: dup.id };
    }
  }

  list.unshift(item);
  saveInbox(list);

  const unreadCount = list.filter((x) => !x.read).length;

  const settings = readAiSettings();
  const sseStats = typeof aiEventBus.getStats === 'function' ? aiEventBus.getStats() : { clients: 0, foregroundClients: 0 };
  const hasForegroundWebClient = Number(sseStats?.foregroundClients || 0) > 0;
  const forceDesktop = Boolean(payload.forceDesktop);

  let desktopNotified = false;
  if (
    settings.heartbeat?.windowsToastEnabled !== false &&
    payload.notifyDesktop !== false &&
    (forceDesktop || !hasForegroundWebClient)
  ) {
    desktopNotified = sendDesktopNotification(`${item.agentAvatar} ${item.agentName} · ${item.title}`, item.content);
  }

  aiEventBus.emit('inbox.new', { item, unreadCount, desktopNotified }, { agentId: item.agentId, sessionId: item.sessionId });
  return item;
}

function emitInboxUpdated(action, ids = []) {
  const unreadCount = readInbox().filter((x) => !x.read).length;
  aiEventBus.emit('inbox.updated', {
    action,
    ids: Array.isArray(ids) ? ids : [],
    unreadCount
  });
  return unreadCount;
}

function bindInboxSession(id, sessionId) {
  const list = readInbox();
  const target = list.find((x) => x.id === id);
  if (!target) return false;
  const sid = String(sessionId || '').trim();
  if (target.sessionId !== sid) {
    target.sessionId = sid;
    saveInbox(list);
  }
  return true;
}

function markInboxRead(id) {
  const list = readInbox();
  const target = list.find((x) => x.id === id);
  if (!target) return false;
  if (!target.read) {
    target.read = true;
    saveInbox(list);
  }
  emitInboxUpdated('read', [id]);
  return true;
}

function markInboxBatchRead(ids = []) {
  const idSet = new Set((Array.isArray(ids) ? ids : []).map(String));
  if (!idSet.size) return 0;
  let changed = 0;
  const list = readInbox().map((x) => {
    if (idSet.has(x.id) && !x.read) {
      changed += 1;
      return { ...x, read: true };
    }
    return x;
  });
  if (changed > 0) saveInbox(list);
  emitInboxUpdated('read-batch', Array.from(idSet));
  return changed;
}

function markAllInboxRead() {
  const list = readInbox();
  const unreadIds = list.filter((x) => !x.read).map((x) => x.id);
  const next = list.map((x) => ({ ...x, read: true }));
  saveInbox(next);
  emitInboxUpdated('read-all', unreadIds);
  return true;
}

function deleteInboxItem(id) {
  const list = readInbox();
  const next = list.filter((x) => x.id !== id);
  if (next.length === list.length) return false;
  saveInbox(next);
  emitInboxUpdated('delete', [id]);
  return true;
}

function deleteInboxBatch(ids = []) {
  const idSet = new Set((Array.isArray(ids) ? ids : []).map(String));
  if (!idSet.size) return 0;
  const list = readInbox();
  const next = list.filter((x) => !idSet.has(x.id));
  const deleted = list.length - next.length;
  if (deleted > 0) saveInbox(next);
  emitInboxUpdated('delete-batch', Array.from(idSet));
  return deleted;
}

function clearReadInbox() {
  const list = readInbox();
  const removedIds = list.filter((x) => x.read).map((x) => x.id);
  if (!removedIds.length) return 0;
  const next = list.filter((x) => !x.read);
  saveInbox(next);
  emitInboxUpdated('clear-read', removedIds);
  return removedIds.length;
}

module.exports = {
  listInbox,
  countTodayProactive,
  normalizeSuggestedActions,
  buildFallbackSuggestedActions,
  findDuplicateProactiveMessage,
  pushInboxMessage,
  bindInboxSession,
  markInboxRead,
  markInboxBatchRead,
  markAllInboxRead,
  deleteInboxItem,
  deleteInboxBatch,
  clearReadInbox,
  sendWindowsToast,
  sendDesktopNotification
};
