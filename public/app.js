// =========================================================================
// OmniDesk Frontend (Backend Persisted + CORS-Free Proxy + Easy Copy)
// =========================================================================

const state = {
  models: [],
  providers: [],
  groupByProvider: localStorage.getItem('omnidesk_group_by_provider') !== 'false',
  dataFile: 'data/models.json',
  activeTab: 'models',
  pgMode: 'chat',
  pgAbort: null,
  pgLastRaw: '',
  pgLastText: '',
  visionBase64: '',
  sttBlob: null,
  sttFilename: '',
  mediaRecorder: null,
  cmpSelected: new Set(),
  cmpAborts: [],
  benchSelected: new Set(),
  benchAborts: [],
  benchResults: [],
  parsedDrafts: []
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

// =========================================================================
// UTILITIES & CLIPBOARD
// =========================================================================
function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function maskKey(key) {
  if (!key) return '--';
  if (key.length <= 10) return key.slice(0, 3) + '****';
  return key.slice(0, 6) + '••••' + key.slice(-4);
}

// 保留用户填写的完整路径（如 /chat/completions），仅清理空格、多余斜杠并补全协议头
function getTodayDateStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function renderExpireTag(expiresAt) {
  if (!expiresAt) return '';
  const today = new Date(getTodayDateStr() + 'T00:00:00');
  const exp = new Date(expiresAt + 'T00:00:00');
  if (Number.isNaN(exp.getTime())) {
    return `<span class="tag tag-outline mono" title="到期日期">到期: ${escapeHtml(expiresAt)}</span>`;
  }
  const diffDays = Math.round((exp - today) / 86400000);
  if (diffDays < 0) {
    return `<span class="tag tag-outline mono expire-expired" title="已过期 ${Math.abs(diffDays)} 天">已过期: ${escapeHtml(expiresAt)}</span>`;
  }
  if (diffDays <= 7) {
    const hint = diffDays === 0 ? '今日到期' : `剩${diffDays}天`;
    return `<span class="tag tag-outline mono expire-soon" title="即将到期">到期: ${escapeHtml(expiresAt)} (${hint})</span>`;
  }
  return `<span class="tag tag-outline mono" title="到期日期">到期: ${escapeHtml(expiresAt)}</span>`;
}

// 规范化用于查重的 Base URL（与后端 stripKnownEndpointSuffix 保持一致）
function getCanonicalBaseUrl(url) {
  const clean = normalizeBaseUrl(String(url || '').replace(/#$/, ''));
  return (typeof stripKnownEndpointSuffix === 'function' ? stripKnownEndpointSuffix(clean) : clean)
    .replace(/\/+$/, '')
    .toLowerCase();
}

function isLockedPlaceholderVal(v) {
  return String(v || '').includes('🔒') || String(v || '').includes('已加密');
}

function findDuplicateInModels(candidate, excludeId = '') {
  if (isLockedPlaceholderVal(candidate.baseUrl) || isLockedPlaceholderVal(candidate.modelName) || isLockedPlaceholderVal(candidate.apiKey)) {
    return { exact: null, sameEndpoint: null };
  }
  const base = getCanonicalBaseUrl(candidate.baseUrl || '');
  const model = String(candidate.modelName || '').trim().toLowerCase();
  const key = String(candidate.apiKey || '').trim();
  if (!base || !model) return { exact: null, sameEndpoint: null };
  let exact = null;
  let sameEndpoint = null;
  for (const m of state.models) {
    if (excludeId && String(m.id) === String(excludeId)) continue;
    if (isLockedPlaceholderVal(m.baseUrl) || isLockedPlaceholderVal(m.modelName) || isLockedPlaceholderVal(m.apiKey)) continue;
    const mBase = getCanonicalBaseUrl(m.baseUrl || '');
    const mModel = String(m.modelName || '').trim().toLowerCase();
    if (mBase === base && mModel === model) {
      if (String(m.apiKey || '').trim() === key) {
        exact = m;
        break;
      }
      if (!sameEndpoint) sameEndpoint = m;
    }
  }
  return { exact, sameEndpoint };
}

function scanAllDuplicates() {
  const exactMap = new Map();
  const softMap = new Map();
  for (const m of state.models) {
    const base = getCanonicalBaseUrl(m.baseUrl || '');
    const model = String(m.modelName || '').trim().toLowerCase();
    const key = String(m.apiKey || '').trim();
    const exactFp = `${base}||${model}||${key}`;
    const softFp = `${base}||${model}`;
    if (!exactMap.has(exactFp)) exactMap.set(exactFp, []);
    exactMap.get(exactFp).push(m);
    if (!softMap.has(softFp)) softMap.set(softFp, []);
    softMap.get(softFp).push(m);
  }
  const exactGroups = Array.from(exactMap.values()).filter(g => g.length > 1);
  // 同地址同模型但 Key 不同的分组（排除已完全归入同一 exact 组的纯重复）
  const softGroups = Array.from(softMap.values()).filter(g => {
    if (g.length <= 1) return false;
    const uniqueKeys = new Set(g.map(x => String(x.apiKey || '').trim()));
    return uniqueKeys.size > 1;
  });
  return { exactGroups, softGroups };
}

function normalizeBaseUrl(url) {
  let u = String(url || '').trim().replace(/\/+$/, '');
  if (u && !/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u;
}

// 计算实际请求的 Chat Completions 预览地址（与后端 buildUpstreamUrl 逻辑一致）
function buildChatPreviewUrl(url) {
  const clean = normalizeBaseUrl(url);
  if (!clean) return '--';
  if (/\/chat\/completions$/i.test(clean)) return clean;
  return `${clean}/chat/completions`;
}

// 模型类型元数据：统一定义标签、默认接口路径、可用测试模式与是否支持对话
const MODEL_TYPE_META = {
  chat:      { key: 'chat',      label: '对话文本',   endpoint: '/chat/completions',     pgMode: 'chat',      canChat: true,  allowedModes: ['chat', 'json', 'tools'] },
  vision:    { key: 'vision',    label: '视觉多模态', endpoint: '/chat/completions',     pgMode: 'vision',    canChat: true,  allowedModes: ['vision', 'chat', 'json', 'tools'] },
  embedding: { key: 'embedding', label: 'Embedding',  endpoint: '/embeddings',           pgMode: 'embedding', canChat: false, allowedModes: ['embedding'] },
  rerank:    { key: 'rerank',    label: 'Rerank',     endpoint: '/rerank',               pgMode: 'rerank',    canChat: false, allowedModes: ['rerank'] },
  image:     { key: 'image',     label: '图片生成',   endpoint: '/images/generations',   pgMode: 'image',     canChat: false, allowedModes: ['image'] },
  video:     { key: 'video',     label: '视频生成',   endpoint: '/videos/generations',   pgMode: 'video',     canChat: false, allowedModes: ['video', 'chat'] },
  tts:       { key: 'tts',       label: '语音合成',   endpoint: '/audio/speech',         pgMode: 'tts',       canChat: false, allowedModes: ['tts'] },
  stt:       { key: 'stt',       label: '语音识别',   endpoint: '/audio/transcriptions', pgMode: 'stt',       canChat: false, allowedModes: ['stt'] }
};

function getModelTypeMeta(type) {
  return MODEL_TYPE_META[type] || MODEL_TYPE_META.chat;
}

// 统一获取模型的类型数组（优先使用非空 modelTypes，兼容旧单值 modelType）
function getModelTypes(modelOrTypes) {
  const collectValid = (src) => {
    const raw = [];
    if (Array.isArray(src)) raw.push(...src);
    else if (typeof src === 'string' && src.trim()) raw.push(...src.split(/[,，\s]+/));
    const seen = new Set();
    const res = [];
    for (const t of raw) {
      const k = String(t || '').trim().toLowerCase();
      if (MODEL_TYPE_META[k] && !seen.has(k)) {
        seen.add(k);
        res.push(k);
      }
    }
    return res;
  };
  if (modelOrTypes && typeof modelOrTypes === 'object' && !Array.isArray(modelOrTypes)) {
    const fromArr = collectValid(modelOrTypes.modelTypes);
    if (fromArr.length) return fromArr;
    const fromSingle = collectValid(modelOrTypes.modelType);
    return fromSingle.length ? fromSingle : ['chat'];
  }
  const direct = collectValid(modelOrTypes);
  return direct.length ? direct : ['chat'];
}

function getModelTypeLabelsText(model) {
  return getModelTypes(model).map(t => getModelTypeMeta(t).label).join('/');
}

function renderModelTypeBadgesHtml(model) {
  return getModelTypes(model)
    .map(t => {
      const meta = getModelTypeMeta(t);
      return `<span class="type-badge type-${escapeHtml(meta.key)}">${escapeHtml(meta.label)}</span>`;
    })
    .join('');
}

function getModalSelectedModelTypes() {
  const checked = $$('#f-modelTypes input[type="checkbox"]:checked').map(el => el.value);
  return getModelTypes(checked);
}

function setModalSelectedModelTypes(types) {
  const selected = new Set(getModelTypes(types));
  $$('#f-modelTypes input[type="checkbox"]').forEach(el => {
    el.checked = selected.has(el.value);
  });
}

// 暴露给 ai-assistant.js 智能填表调用
window.setModalSelectedModelTypes = setModalSelectedModelTypes;

function getChatCapableModels() {
  return state.models.filter(m => getModelTypes(m).some(t => getModelTypeMeta(t).canChat));
}

// 协议适配器元信息与默认端点表（与后端 server.js 保持 100% 同构）
const PROTOCOL_LABELS = {
  openai: 'OpenAI 兼容',
  'fish-audio': 'Fish Audio',
  custom: '自定义协议'
};

const PROTOCOL_DEFAULT_ENDPOINTS = {
  openai: {
    chat: '/chat/completions',
    vision: '/chat/completions',
    completions: '/completions',
    embedding: '/embeddings',
    rerank: '/rerank',
    image: '/images/generations',
    tts: '/audio/speech',
    stt: '/audio/transcriptions'
  },
  'fish-audio': {
    chat: '/chat/completions',
    vision: '/chat/completions',
    completions: '/completions',
    embedding: '/embeddings',
    rerank: '/rerank',
    image: '/images/generations',
    tts: '/tts',
    stt: '/asr'
  },
  custom: {
    chat: '/chat/completions',
    vision: '/chat/completions',
    completions: '/completions',
    embedding: '/embeddings',
    rerank: '/rerank',
    image: '/images/generations',
    tts: '/audio/speech',
    stt: '/audio/transcriptions'
  }
};

function endpointPathToCapability(endpointPath) {
  const ep = String(endpointPath || '').trim().toLowerCase();
  if (ep === '/audio/speech' || ep === '/tts') return 'tts';
  if (ep === '/audio/transcriptions' || ep === '/asr') return 'stt';
  if (ep === '/embeddings') return 'embedding';
  if (ep === '/rerank') return 'rerank';
  if (ep === '/images/generations') return 'image';
  if (ep === '/completions') return 'completions';
  if (ep === '/chat/completions') return 'chat';
  return '';
}

function resolveProtocol(protocol, baseUrl = '') {
  const p = String(protocol || '').trim().toLowerCase();
  if (p === 'openai' || p === 'fish-audio' || p === 'custom') return p;
  if (/fish\.audio/i.test(String(baseUrl || ''))) return 'fish-audio';
  return 'openai';
}

function sanitizeEndpointsMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const allowed = new Set(['chat', 'vision', 'completions', 'embedding', 'rerank', 'image', 'video', 'tts', 'stt']);
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim().toLowerCase();
    const val = String(v || '').trim();
    if (!allowed.has(key) || !val) continue;
    out[key] = val;
  }
  return out;
}

function stripKnownEndpointSuffix(cleanUrl) {
  return String(cleanUrl || '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/completions$/i, '')
    .replace(/\/embeddings$/i, '')
    .replace(/\/rerank$/i, '')
    .replace(/\/images\/generations$/i, '')
    .replace(/\/audio\/(speech|transcriptions)$/i, '')
    .replace(/\/(tts|asr|t2a_v2)$/i, '')
    .replace(/\/+$/, '');
}

// 判断模型/地址是否为 Fish Audio 协议（兼容旧调用与显式 protocol）
function isFishAudioTtsUrl(urlOrModel, explicitProtocol = '') {
  if (urlOrModel && typeof urlOrModel === 'object') {
    return resolveProtocol(urlOrModel.protocol, urlOrModel.baseUrl) === 'fish-audio';
  }
  const clean = normalizeBaseUrl(String(urlOrModel || '').replace(/#$/, ''));
  if (!clean) return resolveProtocol(explicitProtocol, '') === 'fish-audio';
  return resolveProtocol(explicitProtocol, clean) === 'fish-audio' || /\/tts$/i.test(clean);
}

// 通用实际请求地址拼接（与后端 buildUpstreamUrl 保持 100% 一致，支持协议适配器、端点覆盖、# 禁用补全）
function buildEndpointPreviewUrl(url, endpointPath, options = {}) {
  const raw = String(url || '').trim();
  if (!raw) return '--';
  if (raw.endsWith('#')) {
    return normalizeBaseUrl(raw.slice(0, -1)) || '--';
  }
  const clean = normalizeBaseUrl(raw);
  if (!clean) return '--';

  const capability = options.capability || endpointPathToCapability(endpointPath);
  const protocol = resolveProtocol(options.protocol, clean);
  const customEndpoints = sanitizeEndpointsMap(options.endpoints);

  if (capability && customEndpoints[capability]) {
    const override = customEndpoints[capability];
    if (/^https?:\/\//i.test(override)) return normalizeBaseUrl(override);
    const rel = override.startsWith('/') ? override : `/${override}`;
    return `${stripKnownEndpointSuffix(clean)}${rel}`;
  }

  const adapterEp = (capability && PROTOCOL_DEFAULT_ENDPOINTS[protocol]?.[capability]) || String(endpointPath || '').trim();
  if (!adapterEp) return clean;

  let root = stripKnownEndpointSuffix(clean);
  if (protocol === 'fish-audio' && /fish\.audio$/i.test(root)) {
    root = `${root}/v1`;
  }

  const escapedEp = adapterEp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`${escapedEp}$`, 'i').test(clean)) {
    if (!(adapterEp === '/completions' && /\/chat\/completions$/i.test(clean))) return clean;
  }
  if (capability === 'tts' && (/\/(tts|t2a_v2)$/i.test(clean) || /\/text-to-speech(\/[^/]+)?$/i.test(clean))) {
    return clean;
  }
  if (capability === 'stt' && /\/asr$/i.test(clean)) {
    return clean;
  }
  return `${root}${adapterEp}`;
}

// 将界面选择的「思考过程控制参数」写入实际发送给模型的 JSON Payload
function applyThinkingParam(payload, thinkingParam) {
  if (!thinkingParam || thinkingParam === 'default') return payload;
  if (thinkingParam === 'enable_thinking_false') {
    payload.enable_thinking = false;
  } else if (thinkingParam === 'enable_thinking_true') {
    payload.enable_thinking = true;
  } else if (thinkingParam === 'thinking_disabled') {
    payload.thinking = { type: 'disabled' };
  } else if (thinkingParam === 'thinking_enabled') {
    payload.thinking = { type: 'enabled' };
  } else if (thinkingParam === 'reasoning_effort_none') {
    payload.reasoning_effort = 'none';
  } else if (thinkingParam === 'reasoning_effort_low') {
    payload.reasoning_effort = 'low';
  }
  return payload;
}

function estimateTokens(text) {
  if (!text) return 0;
  const cjk = (text.match(/[\u4e00-\u9fff\u3040-\u30ff]/g) || []).length;
  const other = text.length - cjk;
  return Math.max(1, Math.round(cjk * 1.3 + other / 3.8));
}

// ==================== 全局消息通知中心（持久记录所有弹窗、AI 分析与提醒历史） ====================
const NOTIF_STORAGE_KEY = 'omnidesk_notif_history_v1';
let notifHistory = [];
let notifOnlyAi = false;

function loadNotifHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(NOTIF_STORAGE_KEY) || '[]');
    notifHistory = Array.isArray(raw) ? raw.slice(0, 100) : [];
  } catch (_) {
    notifHistory = [];
  }
}

function saveNotifHistory() {
  try {
    localStorage.setItem(NOTIF_STORAGE_KEY, JSON.stringify(notifHistory.slice(0, 100)));
  } catch (_) {}
}

function updateNotifBadge() {
  const badge = $('#notif-unread-badge');
  if (!badge) return;
  const unread = notifHistory.filter((n) => !n.read).length;
  if (unread > 0) {
    badge.textContent = unread > 99 ? '99+' : String(unread);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

function renderNotifList() {
  const box = $('#notif-list');
  if (!box) return;
  const list = notifOnlyAi
    ? notifHistory.filter((n) => /AI|提醒|分析|优化|模型|识图/i.test(n.msg || ''))
    : notifHistory;
  if (!list.length) {
    box.innerHTML = `<div class="text-xs text-muted" style="padding:16px; text-align:center;">${notifOnlyAi ? '暂无 AI 与提醒相关记录' : '暂无消息记录'}</div>`;
    return;
  }
  const pad2 = (v) => String(v).padStart(2, '0');
  box.innerHTML = list
    .map((n) => {
      const d = new Date(n.ts || Date.now());
      const tStr = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
      const typeCls = ['success', 'warning', 'error', 'info'].includes(n.type) ? n.type : 'info';
      return `
        <div class="notif-row ${n.read ? '' : 'is-unread'}">
          <span class="notif-dot ${typeCls}"></span>
          <div style="min-width:0; flex:1;">
            <div style="word-break:break-word;">${escapeHtml(n.msg)}</div>
            <div class="text-xs text-muted mono" style="margin-top:2px;">${tStr}</div>
          </div>
        </div>
      `;
    })
    .join('');
}

function recordNotif(msg, type = 'info', silent = false) {
  const text = String(msg || '').trim();
  if (!text) return;
  const popover = $('#notif-popover');
  const isOpen = popover && !popover.classList.contains('hidden');
  notifHistory.unshift({
    id: 'ntf-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 5),
    msg: text,
    type,
    ts: Date.now(),
    read: Boolean(isOpen && !document.hidden)
  });
  if (notifHistory.length > 100) notifHistory.length = 100;
  saveNotifHistory();
  updateNotifBadge();
  if (isOpen) renderNotifList();
  if (!silent) {
    const wrap = $('#toast-container');
    if (wrap) {
      const el = document.createElement('div');
      el.className = `toast ${type}`;
      el.textContent = text;
      wrap.appendChild(el);
      setTimeout(() => {
        el.style.opacity = '0';
        setTimeout(() => el.remove(), 250);
      }, 3200);
    }
  }
}

function initNotifCenter() {
  loadNotifHistory();
  updateNotifBadge();

  const btn = $('#btn-notif-center');
  const popover = $('#notif-popover');
  btn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!popover) return;
    const willOpen = popover.classList.contains('hidden');
    popover.classList.toggle('hidden');
    if (willOpen) {
      renderNotifList();
      // 打开后延迟标记已读，方便用户先一眼看清哪些是刚刚错过的未读消息
      setTimeout(() => {
        notifHistory.forEach((n) => { n.read = true; });
        saveNotifHistory();
        updateNotifBadge();
      }, 600);
    }
  });

  $('#btn-notif-filter-ai')?.addEventListener('click', (e) => {
    e.stopPropagation();
    notifOnlyAi = !notifOnlyAi;
    e.currentTarget.dataset.onlyAi = String(notifOnlyAi);
    e.currentTarget.className = `btn ${notifOnlyAi ? 'btn-primary' : 'btn-outline'} btn-xs`;
    renderNotifList();
  });

  $('#btn-notif-clear')?.addEventListener('click', (e) => {
    e.stopPropagation();
    notifHistory = [];
    saveNotifHistory();
    updateNotifBadge();
    renderNotifList();
  });

  document.addEventListener('click', (e) => {
    if (popover && !popover.classList.contains('hidden') && !$('#notif-center-wrap')?.contains(e.target)) {
      popover.classList.add('hidden');
    }
  });
}

window.recordNotif = recordNotif;

function toast(msg, type = 'info') {
  recordNotif(msg, type, false);
}

async function copyText(text, label = '内容') {
  if (window.__vaultStatus?.enabled && !window.__vaultStatus?.unlocked && /Key|密码|订阅|URL|配置|env|模型|账号|授权码|JSON/i.test(label)) {
    toast('金库已锁定，请先输入主密码解锁后再复制敏感信息', 'warning');
    if (typeof window.openVaultUnlockModal === 'function') window.openVaultUnlockModal();
    return;
  }
  if (!text) {
    toast(`${label}为空`, 'error');
    return;
  }
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast(`已复制 ${label}`, 'success');
  } catch (err) {
    toast(`复制失败：${err.message}`, 'error');
  }
}

function formatTimeAgo(ts) {
  if (!ts) return '未检测';
  const sec = Math.floor((Date.now() - ts) / 1000);
  if (sec < 60) return `${sec}秒前`;
  if (sec < 3600) return `${Math.floor(sec / 60)}分钟前`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}小时前`;
  return `${Math.floor(sec / 86400)}天前`;
}

function highlightJson(obj) {
  const str = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2);
  return escapeHtml(str).replace(
    /("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?)/g,
    (match) => {
      let cls = 'json-num';
      if (/^"/.test(match)) cls = /:$/.test(match) ? 'json-key' : 'json-str';
      else if (/true|false|null/.test(match)) cls = 'json-bool';
      return `<span class="${cls}">${match}</span>`;
    }
  );
}

function renderMarkdownLite(text) {
  let html = escapeHtml(text || '');
  html = html.replace(/```(\w*)\n([\s\S]*?)```/g, (_, lang, code) =>
    `<pre class="code-block"><code>${code}</code></pre>`
  );
  html = html.replace(/`([^`\n]+)`/g, '<code class="inline-code">$1</code>');
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/\n/g, '<br />');
  return html;
}

function createSampleWavBlob(durationSec = 1.6, freq = 440) {
  const sampleRate = 16000;
  const numSamples = Math.floor(sampleRate * durationSec);
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);
  const notes = [freq, freq * 1.25, freq * 1.5, freq * 1.25];
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const f = notes[Math.floor((i / numSamples) * notes.length)];
    const env = Math.sin(Math.PI * ((i % (numSamples / 4)) / (numSamples / 4)));
    const sample = Math.sin(2 * Math.PI * f * t) * 0.25 * env;
    view.setInt16(44 + i * 2, sample * 32767, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

// =========================================================================
// BACKEND STORAGE API
// =========================================================================
async function apiFetchModels() {
  const res = await fetch('/api/models');
  if (!res.ok) throw new Error('无法连接本地服务端');
  const data = await res.json();
  state.models = data.models || [];
  state.providers = data.providers || [];
  if (data.dataFile) {
    state.dataFile = data.dataFile;
    $('#storage-path-text').textContent = `本地持久化：${data.dataFile.split(/[\\/]/).slice(-2).join('/')}`;
    $('#storage-badge').title = `完整路径：${data.dataFile}（每次修改自动备份）`;
  }
}

async function apiCreateProvider(payload) {
  const res = await fetch('/api/providers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || '保存服务商失败');
  state.providers = data.providers || state.providers;
  if (data.models) state.models = data.models;
  return data.provider;
}

async function apiUpdateProvider(id, patch) {
  const res = await fetch(`/api/providers/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || '更新服务商失败');
  state.providers = data.providers || state.providers;
  if (data.models) state.models = data.models;
  return data.provider;
}

async function apiDeleteProvider(id, cascade = false) {
  const res = await fetch(`/api/providers/${encodeURIComponent(id)}${cascade ? '?cascade=1' : ''}`, {
    method: 'DELETE'
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || '删除服务商失败');
  state.providers = data.providers || state.providers.filter(p => p.id !== id);
  if (data.models) state.models = data.models;
}

async function apiCreateModels(payload) {
  const res = await fetch('/api/models', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || '保存失败');
  state.models = data.models || state.models;
  return { created: data.created || [], skipped: data.skipped || [] };
}

async function apiUpdateModel(id, patch) {
  const res = await fetch(`/api/models/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || '更新失败');
  const idx = state.models.findIndex((m) => m.id === id);
  if (idx !== -1 && data.model) state.models[idx] = data.model;
  return data.model;
}

async function apiDeleteModel(id) {
  const res = await fetch(`/api/models/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error('删除失败');
  state.models = state.models.filter((m) => m.id !== id);
}

async function apiFetchExamples() {
  const res = await fetch('/api/examples');
  if (!res.ok) return [];
  const data = await res.json();
  state.examples = data.examples || [];
  return state.examples;
}

async function apiCreateExample(payload) {
  const res = await fetch('/api/examples', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok) throw new Error('保存调用示例失败');
  const data = await res.json();
  state.examples = data.examples || state.examples || [];
  return data.created;
}

async function apiDeleteExample(id) {
  const res = await fetch(`/api/examples/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error('删除示例失败');
  const data = await res.json();
  state.examples = data.examples || (state.examples || []).filter((x) => x.id !== id);
}

// =========================================================================
// UNIFIED PROXY API CLIENT (+ DEMO SIMULATOR)
// =========================================================================
async function callModel({
  model,
  mode = 'chat',
  endpointType = 'chat',
  prompt = '',
  systemPrompt = '',
  stream = true,
  temperature = 0.7,
  topP = 1.0,
  maxTokens = 1024,
  thinkingParam = 'default',
  imageUrl = '',
  toolsJson = '',
  ttsVoice = 'alloy',
  ttsSpeed = 1.0,
  ttsReferenceId = '',
  ttsFormat = 'mp3',
  audioBlob = null,
  audioFilename = 'audio.wav',
  embeddingDimensions = '',
  embeddingEncoding = 'float',
  rerankDocs = [],
  rerankTopN = 3,
  rerankReturnDocs = true,
  imageSize = '1024x1024',
  imageN = 1,
  videoCallMode = 'standard',
  videoRatio = '16:9',
  videoDuration = 5,
  customPayload = null,
  signal = null,
  onUpdate = () => {}
}) {
  const startTime = performance.now();

  if (model.isDemo) {
    return runDemoSimulation({
      model, mode, prompt, stream, ttsVoice, audioFilename, signal, startTime, onUpdate
    });
  }

  // 1. TTS via local proxy（自动适配 OpenAI /audio/speech 与 Fish Audio /v1/tts 协议）
  if (mode === 'tts') {
    const protocol = resolveProtocol(model.protocol, model.baseUrl);
    const isFishAudio = protocol === 'fish-audio' || isFishAudioTtsUrl(model);
    const extraHeaders = isFishAudio && model.modelName ? { model: model.modelName } : {};
    const defaultTtsPayload = isFishAudio
      ? {
          text: prompt,
          ...(ttsReferenceId ? { reference_id: ttsReferenceId } : {}),
          format: ttsFormat || 'mp3'
        }
      : {
          model: model.modelName,
          input: prompt,
          voice: ttsVoice,
          speed: Number(ttsSpeed)
        };
    const ttsPayload = customPayload || defaultTtsPayload;
    const res = await fetch('/api/proxy/audio/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelId: model.id,
        providerId: model.providerId || '',
        protocol,
        endpoints: model.endpoints || {},
        baseUrl: model.baseUrl,
        apiKey: model.apiKey,
        useProxy: Boolean(model.useProxy),
        extraHeaders,
        payload: ttsPayload
      }),
      signal
    });
    const upstreamUrl = res.headers.get('x-upstream-url') || '';
    const proxyUsed = res.headers.get('x-proxy-used') || 'direct';
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}${upstreamUrl ? `\n请求地址: ${upstreamUrl}` : ''}`);
    const blob = await res.blob();
    const totalMs = Math.round(performance.now() - startTime);
    return {
      audioBlob: blob,
      ttft: totalMs,
      totalMs,
      tokens: estimateTokens(prompt),
      tps: 0,
      upstreamUrl,
      proxyUsed,
      raw: { status: res.status, type: blob.type, size: blob.size },
      inspect: {
        status: res.status,
        contentType: blob.type || 'audio/mpeg',
        isStream: false,
        upstreamUrl,
        proxyUsed,
        rawResponseText: JSON.stringify({ status: res.status, contentType: blob.type, sizeBytes: blob.size }, null, 2),
        thinkingSource: 'none',
        rawThinkingField: '',
        rawContentField: `[二进制音频，${(blob.size / 1024).toFixed(1)} KB]`,
        chunkCount: 1
      }
    };
  }

  // 2. STT via local proxy（自动适配 OpenAI /audio/transcriptions 与 Fish Audio /v1/asr 协议）
  if (mode === 'stt') {
    if (!audioBlob) throw new Error('请先上传音频、录音或生成示例音频');
    // 若金库处于锁定态，先弹出解锁窗并拉取最新明文模型，避免脱敏中文占位符写入 HTTP Header 触发 ISO-8859-1 错误
    let effModel = model;
    if (
      model.id &&
      (isLockedPlaceholderVal(model.baseUrl) || isLockedPlaceholderVal(model.apiKey) || isLockedPlaceholderVal(model.modelName)) &&
      typeof window.requestVaultUnlock === 'function'
    ) {
      const unlocked = await window.requestVaultUnlock('语音识别 (STT) 测试需要先解锁加密金库');
      if (!unlocked) throw new Error('加密金库已锁定，请先解锁后再测试语音识别');
      await apiFetchModels();
      effModel = state.models.find(m => m.id === model.id) || model;
    }

    const protocol = resolveProtocol(effModel.protocol, effModel.baseUrl);
    const isFishAudio = protocol === 'fish-audio';
    const fd = new FormData();
    if (isFishAudio) {
      // Fish Audio 官方 ASR 协议要求表单字段名为 audio
      fd.append('audio', audioBlob, audioFilename || 'audio.wav');
    } else {
      fd.append('file', audioBlob, audioFilename || 'audio.wav');
      fd.append('model', effModel.modelName);
    }
    // HTTP Header 仅允许 ISO-8859-1 字符，自动剔除任何锁定占位符或非 ASCII 字符
    const safeAsciiHeader = (val) => {
      const s = String(val || '').trim();
      if (!s || isLockedPlaceholderVal(s)) return '';
      return /^[\x20-\x7E]*$/.test(s) ? s : '';
    };
    const reqHeaders = {
      'X-Model-Id': safeAsciiHeader(effModel.id),
      'X-Provider-Id': safeAsciiHeader(effModel.providerId),
      'X-Protocol': safeAsciiHeader(protocol),
      'X-Base-Url': safeAsciiHeader(effModel.baseUrl),
      'X-Api-Key': safeAsciiHeader(effModel.apiKey),
      'X-Use-Proxy': String(Boolean(effModel.useProxy))
    };
    if (effModel.endpoints && Object.keys(effModel.endpoints).length) {
      const epJson = JSON.stringify(effModel.endpoints);
      if (/^[\x20-\x7E]*$/.test(epJson)) reqHeaders['X-Endpoints'] = epJson;
    }
    const res = await fetch('/api/proxy/audio/transcriptions', {
      method: 'POST',
      headers: reqHeaders,
      body: fd,
      signal
    });
    const upstreamUrl = res.headers.get('x-upstream-url') || '';
    const proxyUsed = res.headers.get('x-proxy-used') || 'direct';
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}${upstreamUrl ? `\n请求地址: ${upstreamUrl}` : ''}`);
    const data = await res.json();
    const totalMs = Math.round(performance.now() - startTime);
    const text = data.text || JSON.stringify(data, null, 2);
    return {
      text,
      thinking: '',
      ttft: totalMs,
      totalMs,
      tokens: estimateTokens(text),
      tps: 0,
      upstreamUrl,
      proxyUsed,
      raw: data,
      inspect: {
        status: res.status,
        contentType: res.headers.get('content-type') || 'application/json',
        isStream: false,
        upstreamUrl,
        proxyUsed,
        rawResponseText: JSON.stringify(data, null, 2),
        thinkingSource: 'none',
        rawThinkingField: '',
        rawContentField: text,
        chunkCount: 1
      }
    };
  }

  // 2.5 Embedding via local proxy
  if (mode === 'embedding') {
    const lines = String(prompt || '').split('\n').map(s => s.trim()).filter(Boolean);
    const embPayload = customPayload || {
      model: model.modelName,
      input: lines.length <= 1 ? (lines[0] || '') : lines,
      encoding_format: embeddingEncoding || 'float',
      ...(embeddingDimensions ? { dimensions: Number(embeddingDimensions) } : {})
    };
    return executeJsonProxy('/api/proxy/embeddings', model, embPayload, signal, startTime, 'embedding');
  }

  // 2.6 Rerank via local proxy
  if (mode === 'rerank') {
    const rerankPayload = customPayload || {
      model: model.modelName,
      query: prompt,
      documents: Array.isArray(rerankDocs) ? rerankDocs : [],
      top_n: Number(rerankTopN) || 3,
      return_documents: Boolean(rerankReturnDocs)
    };
    return executeJsonProxy('/api/proxy/rerank', model, rerankPayload, signal, startTime, 'rerank');
  }

  // 2.7 Image Generation via local proxy
  if (mode === 'image') {
    const imgPayload = customPayload || {
      model: model.modelName,
      prompt,
      size: imageSize || '1024x1024',
      n: Number(imageN) || 1
    };
    return executeJsonProxy('/api/proxy/images', model, imgPayload, signal, startTime, 'image');
  }

  // 2.8 Video Generation via local proxy (标准 /videos/generations 或中转 /chat/completions)
  if (mode === 'video') {
    if (videoCallMode === 'chat') {
      const chatPayload = customPayload || {
        model: model.modelName,
        messages: [{ role: 'user', content: prompt }],
        stream: Boolean(stream)
      };
      const effStream = customPayload ? Boolean(customPayload.stream) : Boolean(stream);
      return executeTextProxy('/api/proxy/chat', model, chatPayload, effStream, signal, startTime, onUpdate, false);
    }
    const vidPayload = customPayload || {
      model: model.modelName,
      prompt,
      aspect_ratio: videoRatio || '16:9',
      duration: Number(videoDuration) || 5
    };
    return executeJsonProxy('/api/proxy/videos', model, vidPayload, signal, startTime, 'video');
  }

  // 3. Legacy Completions via local proxy
  if (mode === 'chat' && endpointType === 'completions') {
    const payload = customPayload || {
      model: model.modelName,
      prompt: systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt,
      temperature: Number(temperature),
      top_p: Number(topP),
      max_tokens: Number(maxTokens),
      stream: Boolean(stream)
    };
    const effectiveStream = customPayload ? Boolean(customPayload.stream) : Boolean(stream);
    return executeTextProxy('/api/proxy/completions', model, payload, effectiveStream, signal, startTime, onUpdate, true);
  }

  // 4. Chat Completions via local proxy
  let payload = customPayload;
  if (!payload) {
    const messages = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });

    if (mode === 'vision' && imageUrl) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: prompt || '请描述这张图片的内容。' },
          { type: 'image_url', image_url: { url: imageUrl } }
        ]
      });
    } else {
      messages.push({ role: 'user', content: prompt });
    }

    payload = {
      model: model.modelName,
      messages,
      temperature: Number(temperature),
      top_p: Number(topP),
      max_tokens: Number(maxTokens),
      stream: Boolean(stream)
    };
    applyThinkingParam(payload, thinkingParam);

    if (mode === 'json') payload.response_format = { type: 'json_object' };

    if (mode === 'tools' && toolsJson.trim()) {
      try {
        payload.tools = JSON.parse(toolsJson);
        payload.tool_choice = 'auto';
      } catch (e) {
        throw new Error('Tools JSON 格式有误：' + e.message);
      }
    }
  }

  const effectiveStream = customPayload ? Boolean(customPayload.stream) : Boolean(stream);
  return executeTextProxy('/api/proxy/chat', model, payload, effectiveStream, signal, startTime, onUpdate, false);
}

// 通用 JSON 接口代理（Embedding / Rerank / Image Generation）
async function executeJsonProxy(proxyUrl, model, payload, signal, startTime, kind) {
  const res = await fetch(proxyUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      modelId: model.id,
      providerId: model.providerId || '',
      protocol: resolveProtocol(model.protocol, model.baseUrl),
      endpoints: model.endpoints || {},
      baseUrl: model.baseUrl,
      apiKey: model.apiKey,
      useProxy: Boolean(model.useProxy),
      payload
    }),
    signal
  });
  const upstreamUrl = res.headers.get('x-upstream-url') || '';
  const proxyUsed = res.headers.get('x-proxy-used') || 'direct';
  const rawText = await res.text();
  if (!res.ok) {
    let detail = rawText.slice(0, 400);
    try {
      const p = JSON.parse(rawText);
      detail = p?.error?.message || p?.error || p?.message || detail;
      if (typeof detail === 'object') detail = JSON.stringify(detail);
    } catch (_) {}
    throw new Error(`HTTP ${res.status}: ${detail || res.statusText}${upstreamUrl ? `\n请求地址: ${upstreamUrl}` : ''}`);
  }
  let data;
  try { data = JSON.parse(rawText); } catch (_) {
    throw new Error(`返回内容不是合法 JSON: ${rawText.slice(0, 200)}`);
  }
  if (data?.error) {
    const msg = typeof data.error === 'string' ? data.error : (data.error.message || JSON.stringify(data.error));
    throw new Error(`接口返回错误: ${msg}`);
  }
  const totalMs = Math.round(performance.now() - startTime);
  const tokens = data.usage?.total_tokens || data.usage?.prompt_tokens || 0;
  // 为原始响应截断超长浮点向量展示，防止页面卡顿
  let displayRaw = rawText;
  if (kind === 'embedding' && Array.isArray(data.data)) {
    const slim = {
      ...data,
      data: data.data.map(item => ({
        ...item,
        embedding: Array.isArray(item.embedding)
          ? [...item.embedding.slice(0, 6), `... (共 ${item.embedding.length} 维)`]
          : item.embedding
      }))
    };
    displayRaw = JSON.stringify(slim, null, 2);
  } else {
    displayRaw = JSON.stringify(data, null, 2);
    if (displayRaw.length > 60000) displayRaw = displayRaw.slice(0, 60000) + '\n... (已截断)';
  }

  return {
    text: displayRaw,
    thinking: '',
    data,
    kind,
    ttft: totalMs,
    totalMs,
    tokens,
    tps: 0,
    raw: data,
    upstreamUrl,
    proxyUsed,
    inspect: {
      status: res.status,
      contentType: res.headers.get('content-type') || 'application/json',
      isStream: false,
      upstreamUrl,
      proxyUsed,
      rawResponseText: displayRaw,
      thinkingSource: 'none',
      rawThinkingField: '',
      rawContentField: displayRaw,
      chunkCount: 1
    }
  };
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return (na && nb) ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

// 按模型类型自动执行对应的连通性测试（Chat/Vision/Embedding/Rerank/Image/TTS/STT）
async function testModelConnectivity(model, signal = null) {
  const type = getModelTypes(model)[0];
  if (type === 'embedding') {
    const res = await callModel({ model, mode: 'embedding', prompt: 'hello world', signal });
    const firstVec = res.data?.data?.[0]?.embedding;
    const dim = Array.isArray(firstVec) ? `${firstVec.length} 维` : '已返回';
    return { ...res, summary: `Embedding 连通成功 (${res.ttft}ms · ${dim})` };
  }
  if (type === 'rerank') {
    const res = await callModel({
      model,
      mode: 'rerank',
      prompt: '人工智能',
      rerankDocs: ['人工智能与深度学习技术', '今天北京天气晴朗'],
      rerankTopN: 2,
      signal
    });
    const list = res.data?.results || res.data?.data || [];
    return { ...res, summary: `Rerank 连通成功 (${res.ttft}ms · 返回 ${list.length} 条重排)` };
  }
  if (type === 'image') {
    const res = await callModel({ model, mode: 'image', prompt: 'a simple blue circle on white background', imageSize: '512x512', imageN: 1, signal });
    const count = res.data?.data?.length || 1;
    return { ...res, summary: `生图接口连通成功 (${res.ttft}ms · 返回 ${count} 张)` };
  }
  if (type === 'tts') {
    const res = await callModel({ model, mode: 'tts', prompt: '你好', signal });
    const kb = res.audioBlob ? `${(res.audioBlob.size / 1024).toFixed(1)} KB` : '';
    return { ...res, summary: `TTS 连通成功 (${res.ttft}ms${kb ? ' · ' + kb : ''})` };
  }
  if (type === 'stt') {
    const wavBlob = typeof createSampleWavBlob === 'function' ? createSampleWavBlob() : null;
    const res = await callModel({ model, mode: 'stt', audioBlob: wavBlob, audioFilename: 'ping.wav', signal });
    return { ...res, summary: `STT 连通成功 (${res.ttft}ms)` };
  }
  const res = await callModel({ model, mode: 'chat', prompt: 'Say OK', stream: true, maxTokens: 32, signal });
  return { ...res, summary: `连通成功 (${res.ttft}ms · ${res.tps} t/s)` };
}

async function executeTextProxy(proxyUrl, model, payload, stream, signal, startTime, onUpdate, isLegacy) {
  const res = await fetch(proxyUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      modelId: model.id,
      providerId: model.providerId || '',
      protocol: resolveProtocol(model.protocol, model.baseUrl),
      endpoints: model.endpoints || {},
      baseUrl: model.baseUrl,
      apiKey: model.apiKey,
      useProxy: Boolean(model.useProxy),
      payload
    }),
    signal
  });

  const upstreamUrl = res.headers.get('x-upstream-url') || '';
  const proxyUsed = res.headers.get('x-proxy-used') || 'direct';

  if (!res.ok) {
    let errBody = '';
    try { errBody = await res.text(); } catch (_) {}
    let detail = errBody.slice(0, 400);
    try {
      const parsed = JSON.parse(errBody);
      detail = parsed?.error?.message || parsed?.error || parsed?.message || detail;
      if (typeof detail === 'object') detail = JSON.stringify(detail);
    } catch (_) {}
    const urlHint = upstreamUrl ? `\n请求地址: ${upstreamUrl}` : '';
    throw new Error(`HTTP ${res.status}: ${detail || res.statusText}${urlHint}`);
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const isEventStream = contentType.includes('text/event-stream');

  // 非流式请求，或网关忽略 stream:true 直接返回 JSON 时，统一按 JSON 解析
  if (!stream || (contentType.includes('application/json') && !isEventStream)) {
    const rawJsonText = await res.text();
    let data;
    try { data = JSON.parse(rawJsonText); } catch (_) {
      throw new Error(`返回内容不是合法 JSON: ${rawJsonText.slice(0, 200)}`);
    }
    if (data?.error) {
      const msg = typeof data.error === 'string' ? data.error : (data.error.message || JSON.stringify(data.error));
      throw new Error(`接口返回错误: ${msg}`);
    }
    const totalMs = Math.round(performance.now() - startTime);
    const choice = data.choices?.[0];
    const rawContentField = isLegacy ? (choice?.text || '') : (choice?.message?.content || '');
    const msgReasoningContent = choice?.message?.reasoning_content || '';
    const msgReasoning = choice?.message?.reasoning || '';
    let text = rawContentField;
    let thinking = msgReasoningContent || msgReasoning;
    const toolCalls = choice?.message?.tool_calls || [];

    let thinkingSource = 'none';
    if (msgReasoningContent) thinkingSource = 'message.reasoning_content';
    else if (msgReasoning) thinkingSource = 'message.reasoning';

    const split = extractThinkTags(text);
    if (!thinking && split.thinking) {
      thinking = split.thinking;
      text = split.text;
      thinkingSource = 'message.content (<think>标签)';
    }
    const tokens = data.usage?.completion_tokens || estimateTokens(text + thinking);
    const tps = totalMs > 0 ? +(tokens / (totalMs / 1000)).toFixed(1) : 0;
    onUpdate({ text, thinking, toolCalls, ttft: totalMs, totalMs, tokens, tps });
    return {
      text,
      thinking,
      toolCalls,
      ttft: totalMs,
      totalMs,
      tokens,
      tps,
      raw: data,
      upstreamUrl,
      proxyUsed,
      inspect: {
        status: res.status,
        contentType: res.headers.get('content-type') || 'application/json',
        isStream: false,
        upstreamUrl,
        proxyUsed,
        rawResponseText: JSON.stringify(data, null, 2),
        thinkingSource,
        rawThinkingField: msgReasoningContent || msgReasoning || split.thinking || '',
        rawContentField,
        chunkCount: 1
      }
    };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let fullRawResponse = '';
  let rawText = '';
  let thinking = '';
  let hasDeltaReasoningContent = false;
  let hasDeltaReasoning = false;
  let ttft = null;
  let usageTokens = 0;
  let sseChunkCount = 0;
  const toolCallMap = new Map();
  const rawChunks = [];

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const decoded = decoder.decode(value, { stream: true });
    if (fullRawResponse.length < 60000) fullRawResponse += decoded;
    buffer += decoded;
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('data:')) continue;
      const chunkStr = trimmed.slice(5).trim();
      if (chunkStr === '[DONE]') continue;
      let chunk;
      try { chunk = JSON.parse(chunkStr); } catch (_) { continue; }
      sseChunkCount++;
      if (chunk?.error) {
        const msg = typeof chunk.error === 'string' ? chunk.error : (chunk.error.message || JSON.stringify(chunk.error));
        throw new Error(`流式返回错误: ${msg}`);
      }
      if (rawChunks.length < 30) rawChunks.push(chunk);

      if (chunk.usage?.completion_tokens) usageTokens = chunk.usage.completion_tokens;
      const choice = chunk.choices?.[0];
      if (!choice) continue;

      const delta = isLegacy ? { content: choice.text } : (choice.delta || {});
      const pieceContent = delta.content || '';
      if (delta.reasoning_content) hasDeltaReasoningContent = true;
      if (delta.reasoning) hasDeltaReasoning = true;
      const pieceReason = delta.reasoning_content || delta.reasoning || '';

      if ((pieceContent || pieceReason || delta.tool_calls) && ttft === null) {
        ttft = Math.round(performance.now() - startTime);
      }

      if (pieceReason) thinking += pieceReason;
      if (pieceContent) rawText += pieceContent;

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const cur = toolCallMap.get(idx) || { id: tc.id || `call_${idx}`, type: 'function', function: { name: '', arguments: '' } };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.function.name += tc.function.name;
          if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
          toolCallMap.set(idx, cur);
        }
      }

      const split = extractThinkTags(rawText);
      const displayThinking = thinking || split.thinking;
      const displayText = thinking ? rawText : split.text;
      const elapsedMs = Math.round(performance.now() - startTime);
      const tokens = usageTokens || estimateTokens(displayText + displayThinking);
      const genSec = Math.max(0.05, (elapsedMs - (ttft || 0)) / 1000);
      const tps = +(tokens / genSec).toFixed(1);

      onUpdate({
        text: displayText,
        thinking: displayThinking,
        toolCalls: Array.from(toolCallMap.values()),
        ttft: ttft ?? elapsedMs,
        totalMs: elapsedMs,
        tokens,
        tps
      });
    }
  }

  const totalMs = Math.round(performance.now() - startTime);

  // 如果流式模式未解析到任何 SSE 数据块，尝试按非流式 JSON/错误文本兜底识别
  if (sseChunkCount === 0) {
    const rawTrimmed = fullRawResponse.trim();
    if (!rawTrimmed) {
      throw new Error(`上游返回空响应（请检查模型名或接口地址）${upstreamUrl ? `\n请求地址: ${upstreamUrl}` : ''}`);
    }
    try {
      const fallbackJson = JSON.parse(rawTrimmed);
      if (fallbackJson?.error) {
        const msg = typeof fallbackJson.error === 'string'
          ? fallbackJson.error
          : (fallbackJson.error.message || JSON.stringify(fallbackJson.error));
        throw new Error(`接口返回错误: ${msg}`);
      }
      const c = fallbackJson.choices?.[0];
      const fallbackText = isLegacy ? (c?.text || '') : (c?.message?.content || '');
      const fallbackThinking = c?.message?.reasoning_content || c?.message?.reasoning || '';
      if (fallbackText || fallbackThinking) {
        const tokens = fallbackJson.usage?.completion_tokens || estimateTokens(fallbackText + fallbackThinking);
        const tps = totalMs > 0 ? +(tokens / (totalMs / 1000)).toFixed(1) : 0;
        onUpdate({ text: fallbackText, thinking: fallbackThinking, toolCalls: c?.message?.tool_calls || [], ttft: totalMs, totalMs, tokens, tps });
        return { text: fallbackText, thinking: fallbackThinking, toolCalls: c?.message?.tool_calls || [], ttft: totalMs, totalMs, tokens, tps, raw: fallbackJson, upstreamUrl };
      }
    } catch (e) {
      if (e.message.startsWith('接口返回错误')) throw e;
    }
    throw new Error(`返回格式非 OpenAI SSE/JSON: ${rawTrimmed.slice(0, 200)}${upstreamUrl ? `\n请求地址: ${upstreamUrl}` : ''}`);
  }

  const split = extractThinkTags(rawText);
  const finalThinking = thinking || split.thinking;
  const finalText = thinking ? rawText : split.text;
  const finalTokens = usageTokens || estimateTokens(finalText + finalThinking);
  const genSec = Math.max(0.05, (totalMs - (ttft || 0)) / 1000);
  const finalTps = +(finalTokens / genSec).toFixed(1);

  let thinkingSource = 'none';
  if (hasDeltaReasoningContent) thinkingSource = 'delta.reasoning_content';
  else if (hasDeltaReasoning) thinkingSource = 'delta.reasoning';
  else if (split.thinking) thinkingSource = 'delta.content (<think>标签)';

  return {
    text: finalText,
    thinking: finalThinking,
    toolCalls: Array.from(toolCallMap.values()),
    ttft: ttft ?? totalMs,
    totalMs,
    tokens: finalTokens,
    tps: finalTps,
    raw: { chunks_sampled: rawChunks.length, sample: rawChunks.slice(0, 5) },
    upstreamUrl,
    proxyUsed,
    inspect: {
      status: res.status,
      contentType: res.headers.get('content-type') || 'text/event-stream',
      isStream: true,
      upstreamUrl,
      proxyUsed,
      rawResponseText: fullRawResponse.trim() + (fullRawResponse.length >= 60000 ? '\n... (已截断，仅展示前 60KB)' : ''),
      thinkingSource,
      rawThinkingField: thinking || split.thinking || '',
      rawContentField: rawText,
      chunkCount: sseChunkCount
    }
  };
}

function extractThinkTags(str) {
  if (!str.includes('<think>')) return { thinking: '', text: str };
  const openIdx = str.indexOf('<think>');
  const closeIdx = str.indexOf('</think>');
  if (closeIdx === -1) {
    return { thinking: str.slice(openIdx + 7).trim(), text: str.slice(0, openIdx).trim() };
  }
  return {
    thinking: str.slice(openIdx + 7, closeIdx).trim(),
    text: (str.slice(0, openIdx) + str.slice(closeIdx + 8)).trim()
  };
}

async function runDemoSimulation({ model, mode, prompt, stream, ttsVoice, audioFilename, signal, startTime, onUpdate }) {
  const prof = model.demoProfile || { ttft: 380, tps: 70, hasThinking: false };
  const jitter = () => 0.88 + Math.random() * 0.24;
  const targetTtft = Math.round(prof.ttft * jitter());

  const wait = (ms) => new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal) {
      if (signal.aborted) { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }
      signal.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
    }
  });

  await wait(targetTtft);

  if (mode === 'tts') {
    const freqMap = { alloy: 440, echo: 392, fable: 523, onyx: 330, nova: 587, shimmer: 659 };
    const blob = createSampleWavBlob(1.8, freqMap[ttsVoice] || 440);
    const totalMs = Math.round(performance.now() - startTime);
    return { audioBlob: blob, ttft: targetTtft, totalMs, tokens: estimateTokens(prompt), tps: 0, raw: { demo: true, voice: ttsVoice, bytes: blob.size } };
  }

  if (mode === 'stt') {
    const text = `【演示识别结果】音频文件「${audioFilename || 'sample.wav'}」转写成功：你好，这是一段用于测试语音识别接口与响应延迟的示例音频。`;
    const totalMs = Math.round(performance.now() - startTime);
    return { text, thinking: '', ttft: targetTtft, totalMs, tokens: estimateTokens(text), tps: 0, raw: { demo: true, text } };
  }

  if (mode === 'tools') {
    const toolCalls = [{
      id: 'call_demo_01',
      type: 'function',
      function: {
        name: 'get_weather',
        arguments: JSON.stringify({ city: prompt.includes('上海') ? '上海' : '北京', unit: 'celsius' })
      }
    }];
    const totalMs = Math.round(performance.now() - startTime);
    const think = prof.hasThinking ? '用户询问天气信息，应调用 get_weather 工具获取实时数据。' : '';
    const tps = +(prof.tps * jitter()).toFixed(1);
    onUpdate({ text: '', thinking: think, toolCalls, ttft: targetTtft, totalMs, tokens: 26, tps });
    return { text: '', thinking: think, toolCalls, ttft: targetTtft, totalMs, tokens: 26, tps, raw: { demo: true, tool_calls: toolCalls } };
  }

  let demoThinking = '';
  let demoText = '';

  if (mode === 'json') {
    demoText = JSON.stringify({
      model: model.modelName,
      status: 'ok',
      parsed_intent: prompt.slice(0, 32),
      items: [
        { name: '响应速度', score: 9.2, unit: 'tps' },
        { name: '结构化稳定度', score: 9.8, unit: 'ratio' }
      ],
      generated_at: new Date().toISOString()
    }, null, 2);
  } else if (mode === 'vision') {
    demoThinking = prof.hasThinking ? '正在分析输入图像中的几何元素、柱状图数据与文字标注...' : '';
    demoText = `**图像理解结果（${model.displayName}）**\n\n1. **画面主体**：检测到一张包含柱状图与标题标注的基准测试图片。\n2. **文字提取**：顶部标题为 \`AI Model Benchmark (TPS)\`，数据清晰。\n3. **视觉结论**：多模态接口连通性正常。`;
  } else if (prompt.includes('9.11') && prompt.includes('9.9')) {
    demoThinking = prof.hasThinking ? '比较小数 9.11 和 9.9：整数部分相同均为 9，比较十分位 1 < 9，因此 9.9 > 9.11。' : '';
    demoText = `**9.9 更大**。\n\n- **原因**：比较小数应从左到右逐位比较，十分位上 \`9 > 1\`（\`9.9 = 9.90 > 9.11\`）。\n- **类似容易混淆的例子**：软件版本号 \`v1.10\` 大于 \`v1.9\`，因为版本号按分段整数比较。`;
  } else {
    demoThinking = prof.hasThinking ? `正在梳理问题「${prompt.slice(0, 24)}」的核心要点...` : '';
    demoText = `这是来自 **${model.displayName}** (\`${model.modelName}\`) 的模拟流式响应。\n\n你现在使用的是 **本地持久化版本**：所有真实模型请求都会通过本地后端代理转发，完全无跨域限制，数据保存在 \`data/models.json\`。`;
  }

  if (!stream) {
    const totalTokens = estimateTokens(demoText + demoThinking);
    await wait(Math.min(1600, Math.round((totalTokens / prof.tps) * 1000)));
    const totalMs = Math.round(performance.now() - startTime);
    const tps = +(totalTokens / Math.max(0.1, (totalMs - targetTtft) / 1000)).toFixed(1);
    onUpdate({ text: demoText, thinking: demoThinking, toolCalls: [], ttft: targetTtft, totalMs, tokens: totalTokens, tps });
    return { text: demoText, thinking: demoThinking, toolCalls: [], ttft: targetTtft, totalMs, tokens: totalTokens, tps, raw: { demo: true } };
  }

  let curThink = '';
  let curText = '';
  const stepMs = 35;
  const charsPerTick = Math.max(2, Math.round((prof.tps * 0.75 * stepMs) / 1000));

  for (let i = 0; i < demoThinking.length; i += charsPerTick) {
    curThink += demoThinking.slice(i, i + charsPerTick);
    const elapsedMs = Math.round(performance.now() - startTime);
    const tokens = estimateTokens(curThink);
    const tps = +(tokens / Math.max(0.05, (elapsedMs - targetTtft) / 1000)).toFixed(1);
    onUpdate({ text: '', thinking: curThink, toolCalls: [], ttft: targetTtft, totalMs: elapsedMs, tokens, tps });
    await wait(stepMs);
  }

  for (let i = 0; i < demoText.length; i += charsPerTick) {
    curText += demoText.slice(i, i + charsPerTick);
    const elapsedMs = Math.round(performance.now() - startTime);
    const tokens = estimateTokens(curThink + curText);
    const tps = +(tokens / Math.max(0.05, (elapsedMs - targetTtft) / 1000)).toFixed(1);
    onUpdate({ text: curText, thinking: curThink, toolCalls: [], ttft: targetTtft, totalMs: elapsedMs, tokens, tps });
    await wait(stepMs);
  }

  const totalMs = Math.round(performance.now() - startTime);
  const tokens = estimateTokens(curThink + curText);
  const tps = +(tokens / Math.max(0.05, (totalMs - targetTtft) / 1000)).toFixed(1);
  return { text: curText, thinking: curThink, toolCalls: [], ttft: targetTtft, totalMs, tokens, tps, raw: { demo: true, tokens } };
}

// =========================================================================
// SMART TEXT PARSER
// =========================================================================
function inferSourceFromUrl(url, blockText) {
  const explicit = blockText.match(/(?:来源|渠道|平台|网站|厂商|提供方|source|provider)\s*[:：=]\s*([^\n,，;；]+)/i);
  if (explicit) return explicit[1].trim().slice(0, 24);

  const u = (url || '').toLowerCase();
  if (u.includes('openai.com')) return 'OpenAI 官方';
  if (u.includes('deepseek.com')) return 'DeepSeek 官方';
  if (u.includes('openrouter.ai')) return 'OpenRouter';
  if (u.includes('siliconflow')) return '硅基流动';
  if (u.includes('dashscope')) return '阿里云百炼';
  if (u.includes('volces.com') || u.includes('ark.cn')) return '火山引擎';
  if (u.includes('groq.com')) return 'Groq';
  if (u.includes('generativelanguage')) return 'Google Gemini';
  if (u.includes('anthropic.com')) return 'Anthropic 官方';
  if (u.includes('moonshot.cn')) return 'Moonshot (Kimi)';
  if (u.includes('bigmodel.cn')) return '智谱 AI';
  if (u.includes('localhost') || u.includes('127.0.0.1')) return '本地部署';

  const firstLine = blockText.split('\n')[0].trim();
  const leadCn = firstLine.match(/^[\d.、\-\*\s#]*([\u4e00-\u9fffA-Za-z0-9_-]{2,16})(?:\s|$|[:：])/);
  if (leadCn && !/^(url|key|api|http|https|curl|model|sk)/i.test(leadCn[1])) {
    return leadCn[1];
  }

  try {
    return new URL(normalizeBaseUrl(url)).hostname.replace(/^api\./, '') || '自定义中转';
  } catch (_) {
    return '未知来源';
  }
}

function parseConfigText(rawText, splitMultiModels = true) {
  const text = (rawText || '').trim();
  if (!text) return [];

  let blocks = text
    .split(/\n\s*\n+|\n\s*---+\s*\n|(?=\bcurl\s+)/i)
    .map(b => b.trim())
    .filter(Boolean);

  if (blocks.length === 1) {
    const keyMatches = blocks[0].match(/\b(?:sk-[A-Za-z0-9\-_]{10,}|gsk_[A-Za-z0-9\-_]{10,}|AIza[A-Za-z0-9\-_]{15,}|nvapi-[A-Za-z0-9\-_]{10,}|xai-[A-Za-z0-9\-_]{10,})/g) || [];
    if (keyMatches.length > 1) {
      blocks = blocks[0].split('\n').map(l => l.trim()).filter(Boolean);
    }
  }

  const results = [];
  const modelRegex = /\b((?:gpt-[\w.-]+|o[134](?:-[\w.-]+)?|claude-[\w.-]+|deepseek-[\w.-]+|qwen[\w./-]*|gemini-[\w.-]+|llama[\w./-]*|glm-[\w.-]+|moonshot-[\w.-]+|doubao-[\w.-]+|yi-[\w.-]+|mistral[\w./-]*|whisper-[\w.-]+|tts-[\w.-]+|step-[\w.-]+|ernie-[\w.-]+|anthropic\/[\w.-]+|openai\/[\w.-]+|deepseek-ai\/[\w.-]+|meta-llama\/[\w.-]+))/gi;

  for (const block of blocks) {
    const urlMatch = block.match(/https?:\/\/[^\s"'`<>\\]+/i)
      || block.match(/(?:url|base_url|endpoint|host|地址)\s*[:：=]\s*["']?([a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?:\/[^\s"'`<>]*)?)["']?/i);
    const baseUrl = urlMatch ? normalizeBaseUrl(urlMatch[1] || urlMatch[0]) : '';

    const keyMatch = block.match(/\b(sk-[A-Za-z0-9\-_]{10,}|gsk_[A-Za-z0-9\-_]{10,}|AIza[A-Za-z0-9\-_]{15,}|nvapi-[A-Za-z0-9\-_]{10,}|xai-[A-Za-z0-9\-_]{10,})/)
      || block.match(/Bearer\s+([A-Za-z0-9\-_.]{10,})/i)
      || block.match(/(?:api[_-]?key|key|token|密钥)\s*[:：=]\s*["']?([A-Za-z0-9\-_.]{8,})["']?/i);
    const apiKey = keyMatch ? keyMatch[1].trim() : '';

    const quotaMatch = block.match(/(?:额度|余额|配额|quota|balance|费用)\s*[:：=]?\s*([^\n,，;；]+)/i)
      || block.match(/((?:\$|￥|¥)\s*\d+(?:\.\d+)?(?:\s*\/\s*(?:\$|￥|¥)?\d+(?:\.\d+)?)?|\d+(?:\.\d+)?\s*(?:刀|美元|美金|元|块|RMB|万\s*tokens?|M\s*tokens?)|免费[^\s,，;；]*|无限[^\s,，;；]*)/i);
    const quota = quotaMatch ? quotaMatch[1].trim().slice(0, 28) : '未填写';

    const blockNoUrls = block.replace(/https?:\/\/[^\s"'`<>\\]+/gi, ' ');
    let models = [];
    const jsonModel = blockNoUrls.match(/"model"\s*:\s*"([^"]+)"/i);
    const explicitModel = !jsonModel && blockNoUrls.match(/(?:模型(?:名称|名字|ID)?|models?)\s*[:：=]\s*["']?([^\n"'}]+)["']?/i);
    if (jsonModel) {
      models = [jsonModel[1].trim()];
    } else if (explicitModel) {
      const rawList = explicitModel[1].replace(/(?:额度|余额|来源|key|url|免费|\$|￥|¥).*$/i, '').trim();
      models = rawList.split(/(?:\s+\/\s+|[,，、|;；\s]+)/).map(s => s.trim()).filter(s => s.length >= 2 && !/^https?:/i.test(s) && !/^sk-/i.test(s));
    }
    if (models.length === 0) {
      const found = blockNoUrls.match(modelRegex) || [];
      models = Array.from(new Set(found.map(m => m.replace(/[.,;:'")\]}]+$/, ''))));
    }
    if (models.length === 0 && (baseUrl || apiKey)) models = ['gpt-4o'];
    if (!splitMultiModels && models.length > 1) models = [models[0]];

    const source = inferSourceFromUrl(baseUrl, block);
    const explicitName = block.match(/(?:显示名(?:字|称)?|备注名|名称|name)\s*[:：=]\s*([^\n,，;；]+)/i);

    if (!baseUrl && !apiKey && models.length === 0) continue;

    for (const mName of models) {
      const displayName = (explicitName && models.length === 1)
        ? explicitName[1].trim()
        : `${source} · ${mName.split('/').pop()}`;

      results.push({
        checked: true,
        displayName,
        modelName: mName,
        baseUrl: baseUrl || 'https://api.openai.com/v1',
        apiKey,
        source,
        quota,
        complete: Boolean(baseUrl && apiKey && mName)
      });
    }
  }
  return results;
}

// =========================================================================
// RENDER: MODELS TAB (WITH ONE-CLICK COPY FOR KEY / URL / MODEL / ENV)
// =========================================================================
function renderAllSelectors() {
  $('#nav-count').textContent = state.models.length;
  const sideCount = $('#sidebar-models-count');
  if (sideCount) sideCount.textContent = state.models.length;

  const sources = Array.from(new Set(state.models.map(m => m.source || '未分类')));
  const curSource = $('#filter-source').value;
  $('#filter-source').innerHTML = '<option value="all">全部来源</option>' +
    sources.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
  if (sources.includes(curSource)) $('#filter-source').value = curSource;

  const curPg = $('#pg-model').value;
  $('#pg-model').innerHTML = state.models.length
    ? state.models.map(m => {
        const typeText = getModelTypeLabelsText(m);
        return `<option value="${escapeHtml(m.id)}">[${escapeHtml(typeText)}] ${escapeHtml(m.displayName)} (${escapeHtml(m.modelName)})</option>`;
      }).join('')
    : '<option value="">请先添加模型</option>';
  if (state.models.some(m => m.id === curPg)) $('#pg-model').value = curPg;
  if (typeof syncPlaygroundModesForSelectedModel === 'function') syncPlaygroundModesForSelectedModel();
  if (typeof renderRequestInspector === 'function') renderRequestInspector();

  const chatModels = getChatCapableModels();
  const chatIdSet = new Set(chatModels.map(m => m.id));
  // 清理非对话模型的误选中状态
  for (const id of Array.from(state.cmpSelected)) {
    if (!chatIdSet.has(id)) state.cmpSelected.delete(id);
  }
  for (const id of Array.from(state.benchSelected)) {
    if (!chatIdSet.has(id)) state.benchSelected.delete(id);
  }
  if (state.cmpSelected.size === 0 && chatModels.length > 0) {
    chatModels.slice(0, Math.min(3, chatModels.length)).forEach(m => state.cmpSelected.add(m.id));
  }
  if (state.benchSelected.size === 0 && chatModels.length > 0) {
    chatModels.forEach(m => state.benchSelected.add(m.id));
  }
  renderCompareSelector();
  renderBenchSelector();
  renderProviderSelectOptions();
}

function renderModels() {
  const q = ($('#search-models').value || '').trim().toLowerCase();
  const typeFilter = $('#filter-type')?.value || 'all';
  const statusFilter = $('#filter-status').value;
  const sourceFilter = $('#filter-source').value;

  const total = state.models.length;
  const online = state.models.filter(m => m.status === 'online').length;
  const failed = state.models.filter(m => m.status === 'error').length;
  const sourcesCount = new Set([
    ...state.providers.map(p => p.name),
    ...state.models.map(m => m.source || '未分类')
  ]).size;
  const ttfts = state.models.filter(m => m.lastTtft > 0).map(m => m.lastTtft);
  const tpss = state.models.filter(m => m.lastTps > 0).map(m => m.lastTps);

  $('#stat-total').textContent = total;
  $('#stat-sources').textContent = state.providers.length
    ? `${state.providers.length} 个服务商 · ${sourcesCount} 个来源`
    : `${sourcesCount} 个来源`;
  $('#stat-online').textContent = online;
  $('#stat-failed').textContent = `${failed} 异常`;
  $('#stat-avg-ttft').textContent = ttfts.length ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : '--';
  $('#stat-avg-tps').textContent = tpss.length ? (tpss.reduce((a, b) => a + b, 0) / tpss.length).toFixed(1) : '--';

  const filtered = state.models.filter(m => {
    if (typeFilter !== 'all' && !getModelTypes(m).includes(typeFilter)) return false;
    if (statusFilter !== 'all' && (m.status || 'untested') !== statusFilter) return false;
    if (sourceFilter !== 'all' && (m.source || '未分类') !== sourceFilter) return false;
    if (q) {
      const hay = `${m.displayName} ${m.modelName} ${m.source} ${m.providerName || ''} ${m.sourceUrl || ''} ${m.baseUrl} ${m.quota} ${m.createdAt || ''} ${m.expiresAt || ''} ${m.notes || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const grid = $('#models-grid');
  const providersView = $('#providers-view');
  const empty = $('#models-empty');
  const btnToggleView = $('#btn-toggle-group-view');
  const useGrouped = Boolean(state.groupByProvider);
  if (btnToggleView) {
    btnToggleView.textContent = useGrouped ? '分组视图' : '平铺视图';
  }

  const hasFilter = Boolean(q || typeFilter !== 'all' || statusFilter !== 'all' || sourceFilter !== 'all');
  const selectedSet = state.shareSelected || (state.shareSelected = new Set());
  const isMasked = Boolean(privacyState.masked);

  const renderCard = (m) => {
    const dotCls = m.status === 'online' ? 'dot-online'
      : m.status === 'error' ? 'dot-error'
      : m.status === 'checking' ? 'dot-checking'
      : 'dot-idle';
    const statusLabel = m.status === 'online' ? '可用'
      : m.status === 'error' ? '异常'
      : m.status === 'checking' ? '检测中...'
      : '未检测';
    const isChecked = selectedSet.has(m.id);

    return `
      <article class="card model-card ${isChecked ? 'is-selected' : ''}" data-card-id="${escapeHtml(m.id)}">
        <div class="col" style="gap:8px;">
          <div class="row-between" style="align-items:flex-start; gap:8px;">
            <div style="min-width:0; flex:1;">
              <div class="row" style="gap:5px; flex-wrap:wrap; align-items:center;">
                <span class="fw-600 truncate" style="font-size:14px;" title="${escapeHtml(m.displayName)}">${escapeHtml(m.displayName)}</span>
                ${renderModelTypeBadgesHtml(m)}
                ${m.useProxy ? '<span class="tag" style="font-size:10.5px;">代理</span>' : ''}
                ${m.isDemo ? '<span class="tag" style="font-size:10.5px;">演示</span>' : ''}
              </div>
            </div>
            <div class="row" style="gap:6px; flex-shrink:0;">
              <span class="status-pill" title="${escapeHtml(m.lastError || '')}">
                <span class="dot ${dotCls}"></span>
                <span>${statusLabel}</span>
              </span>
              <span class="card-select-indicator" title="${isChecked ? '点击卡片取消选中' : '点击卡片选中用于分享'}">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
              </span>
            </div>
          </div>

          <div class="row" style="flex-wrap:wrap; gap:5px;">
            ${m.sourceUrl
              ? `<a href="${escapeHtml(m.sourceUrl)}" target="_blank" rel="noopener noreferrer" class="tag source-link-tag" title="打开来源网址：${escapeHtml(m.sourceUrl)}">${escapeHtml(m.source || '来源')} ↗</a>`
              : `<span class="tag">${escapeHtml(m.source || '未分类')}</span>`}
            ${m.quota && m.quota !== '未填写' ? `<span class="tag tag-outline">${escapeHtml(m.quota)}</span>` : ''}
            ${renderExpireTag(m.expiresAt)}
          </div>

          <div class="card-code-box">
            <div class="card-mini-kv" data-action="copy-model" data-id="${escapeHtml(m.id)}" title="${isMasked ? '点击复制模型 ID' : escapeHtml(m.modelName)}">
              <span class="card-mini-kv-label mono">ID</span>
              <span class="card-mini-kv-val mono sensitive-field">${escapeHtml(m.modelName)}</span>
              <span class="card-mini-kv-hint">复制</span>
            </div>
            <div class="card-mini-kv" data-action="copy-url" data-id="${escapeHtml(m.id)}" title="${isMasked ? '点击复制 Base URL' : escapeHtml(m.baseUrl)}">
              <span class="card-mini-kv-label mono">URL</span>
              <span class="card-mini-kv-val mono sensitive-field">${escapeHtml(m.baseUrl)}</span>
              <span class="card-mini-kv-hint">复制</span>
            </div>
            <div class="card-mini-kv" data-action="copy-key" data-id="${escapeHtml(m.id)}" title="点击直接复制 API Key">
              <span class="card-mini-kv-label mono">KEY</span>
              <span class="card-mini-kv-val mono sensitive-field" data-key-display="${escapeHtml(m.id)}">${escapeHtml(maskKey(m.apiKey))}</span>
              <span class="card-mini-kv-actions">
                <button type="button" data-action="toggle-key" data-id="${escapeHtml(m.id)}" class="card-mini-eye" title="切换显示/隐藏 API Key">显隐</button>
                <span class="card-mini-kv-hint">复制</span>
              </span>
            </div>
          </div>

          ${m.status === 'error' && m.lastError
            ? `<div class="error-box" title="${escapeHtml(m.lastError)}">${escapeHtml(m.lastError.slice(0, 140))}</div>`
            : `<div class="card-meta-strip tabular">
                <span>TTFT <strong style="color:var(--text);">${m.lastTtft ? m.lastTtft + 'ms' : '--'}</strong></span>
                <span>TPS <strong style="color:var(--text);">${m.lastTps ? m.lastTps + ' t/s' : '--'}</strong></span>
                <span>${formatTimeAgo(m.lastChecked)}</span>
              </div>`
          }
        </div>

        <div class="row-between divider-top" style="padding-top:8px;">
          <div class="row" style="gap:6px;">
            <button data-action="test" data-id="${escapeHtml(m.id)}" class="btn btn-primary btn-xs">去测试</button>
            <button data-action="copy-all" data-id="${escapeHtml(m.id)}" class="btn btn-outline btn-xs" title="一键复制 Base URL + Key + 模型名">复制配置</button>
          </div>
          <div class="row" style="gap:6px;">
            <button data-action="edit" data-id="${escapeHtml(m.id)}" class="btn btn-outline btn-xs">编辑</button>
            <div class="dropdown-wrap">
              <button type="button" data-action="toggle-card-menu" data-id="${escapeHtml(m.id)}" class="btn btn-outline btn-xs" title="更多操作">⋯</button>
              <div class="dropdown-menu is-up hidden" data-card-menu="${escapeHtml(m.id)}">
                <button type="button" data-action="ping" data-id="${escapeHtml(m.id)}" class="dropdown-item">⚡ 立即测活</button>
                <button type="button" data-action="copy-env" data-id="${escapeHtml(m.id)}" class="dropdown-item">⚙ 复制 .env 格式</button>
                <div class="dropdown-divider"></div>
                <button type="button" data-action="delete" data-id="${escapeHtml(m.id)}" class="dropdown-item is-danger">🗑 删除模型</button>
              </div>
            </div>
          </div>
        </div>
      </article>
    `;
  };

  if (useGrouped && providersView) {
    grid.classList.add('hidden');
    grid.innerHTML = '';

    const groupsHtml = [];
    const providerIdSet = new Set(state.providers.map(p => p.id));

    for (const prov of state.providers) {
      const children = filtered.filter(m => m.providerId === prov.id);
      if (hasFilter && children.length === 0) {
        const provHay = `${prov.name} ${prov.baseUrl || ''} ${prov.notes || ''}`.toLowerCase();
        if (!q || !provHay.includes(q)) continue;
      }
      const protoLabel = PROTOCOL_LABELS[resolveProtocol(prov.protocol, prov.baseUrl)] || 'OpenAI 兼容';
      const displayUrl = isMasked ? 'https://••••••' : (prov.baseUrl || '--');
      const displayKey = isMasked ? '••••••' : maskKey(prov.apiKey);
      groupsHtml.push(`
        <section class="provider-group-card" data-provider-group="${escapeHtml(prov.id)}">
          <div class="provider-group-header">
            <div class="provider-group-meta">
              <span class="fw-600" style="font-size:14px;">${escapeHtml(prov.name)}</span>
              <span class="provider-protocol-badge">${escapeHtml(protoLabel)}</span>
              <span class="tag">${children.length} 个模型</span>
              ${prov.useProxy ? '<span class="tag" style="font-size:11px;">走系统代理</span>' : ''}
              <span class="text-xs mono text-muted" title="${escapeHtml(prov.baseUrl || '')}">${escapeHtml(displayUrl)}</span>
              <span class="text-xs mono text-muted">KEY: ${escapeHtml(displayKey)}</span>
              ${prov.sourceUrl ? `<a href="${escapeHtml(prov.sourceUrl)}" target="_blank" rel="noopener noreferrer" class="tag tag-outline" style="text-decoration:none;">控制台 ↗</a>` : ''}
            </div>
            <div class="row" style="gap:6px;">
              <button data-provider-action="add-model" data-provider-id="${escapeHtml(prov.id)}" class="btn btn-primary btn-xs">+ 添加模型</button>
              <button data-provider-action="edit" data-provider-id="${escapeHtml(prov.id)}" class="btn btn-outline btn-xs">编辑服务商</button>
              <button data-provider-action="delete" data-provider-id="${escapeHtml(prov.id)}" class="btn btn-ghost-danger btn-xs">删除</button>
            </div>
          </div>
          ${children.length
            ? `<div class="models-grid">${children.map(renderCard).join('')}</div>`
            : `<div class="provider-empty-models">该服务商下暂无模型，点击右上角「+ 添加模型」即可共享此服务商的 Base URL 与 API Key 快速添加。</div>`
          }
        </section>
      `);
    }

    const standaloneModels = filtered.filter(m => !m.providerId || !providerIdSet.has(m.providerId));
    if (standaloneModels.length > 0) {
      groupsHtml.push(`
        <section class="provider-group-card">
          <div class="provider-group-header">
            <div class="provider-group-meta">
              <span class="fw-600" style="font-size:14px;">独立配置模型</span>
              <span class="tag">${standaloneModels.length} 个模型</span>
              <span class="text-xs text-muted">未绑定服务商的历史或独立模型，可在「编辑」中随时归入服务商</span>
            </div>
          </div>
          <div class="models-grid">${standaloneModels.map(renderCard).join('')}</div>
        </section>
      `);
    }

    if (groupsHtml.length === 0) {
      providersView.innerHTML = '';
      providersView.classList.add('hidden');
      empty.classList.remove('hidden');
    } else {
      providersView.classList.remove('hidden');
      providersView.innerHTML = groupsHtml.join('');
      empty.classList.add('hidden');
    }
  } else {
    if (providersView) {
      providersView.innerHTML = '';
      providersView.classList.add('hidden');
    }
    if (filtered.length === 0) {
      grid.innerHTML = '';
      grid.classList.add('hidden');
      empty.classList.remove('hidden');
    } else {
      empty.classList.add('hidden');
      grid.classList.remove('hidden');
      grid.innerHTML = filtered.map(renderCard).join('');
    }
  }
  const count = selectedSet.size;
  const btnShare = $('#btn-share-selected');
  if (btnShare) {
    btnShare.textContent = `📤 分享已选 (${count})`;
    btnShare.disabled = count === 0;
  }
  const btnSelectAll = $('#btn-select-all-models');
  const allSelected = filtered.length > 0 && filtered.every(m => selectedSet.has(m.id));
  if (btnSelectAll) {
    btnSelectAll.textContent = allSelected ? '☐ 取消全选' : '☑ 全选当前模型';
  }
  updateFloatingShareBar(count, allSelected);
}

function updateFloatingShareBar(count = (state.shareSelected?.size || 0), allSelected = false) {
  const bar = $('#floating-share-bar');
  if (!bar) return;
  const show = count > 0 && state.activeTab === 'models';
  bar.classList.toggle('hidden', !show);
  if (show) {
    $('#floating-share-count').textContent = String(count);
    const btnFloatAll = $('#btn-float-select-all');
    if (btnFloatAll) btnFloatAll.textContent = allSelected ? '取消全选' : '全选当前';
    const btnFloatShare = $('#btn-float-share');
    if (btnFloatShare) btnFloatShare.textContent = `分享 JSON (${count})`;
  }
}

// =========================================================================
// PRIVACY MASK (15s AUTO-LOCK) & SHARE MODELS JSON
// =========================================================================
const PRIVACY_IDLE_SECONDS = 15;
const privacyState = {
  masked: true,
  remaining: PRIVACY_IDLE_SECONDS,
  timer: null
};

function updatePrivacyButtonUI() {
  const btn = $('#btn-privacy-mask');
  if (!btn) return;
  if (privacyState.masked) {
    btn.textContent = '已遮罩 · 点击显示';
    btn.className = 'btn btn-secondary btn-xs';
  } else {
    btn.textContent = `隐藏敏感信息 (${privacyState.remaining}s)`;
    btn.className = 'btn btn-outline btn-xs privacy-btn-open';
  }
}

function setPrivacyMasked(masked, silent = false) {
  privacyState.masked = Boolean(masked);
  document.body.classList.toggle('privacy-masked', privacyState.masked);

  if (privacyState.timer) {
    clearInterval(privacyState.timer);
    privacyState.timer = null;
  }

  if (privacyState.masked) {
    privacyState.remaining = PRIVACY_IDLE_SECONDS;
    // 遮罩时顺便重新渲染卡片，把展开过的明文 Key 与 tooltip 一并隐藏
    if (state.models && state.models.length) renderModels();
  } else {
    privacyState.remaining = PRIVACY_IDLE_SECONDS;
    if (state.models && state.models.length) renderModels();
    privacyState.timer = setInterval(() => {
      privacyState.remaining -= 1;
      if (privacyState.remaining <= 0) {
        setPrivacyMasked(true, true);
        toast('15 秒无操作，已自动遮罩敏感信息');
      } else {
        updatePrivacyButtonUI();
      }
    }, 1000);
  }
  updatePrivacyButtonUI();
  if (!silent) {
    toast(privacyState.masked ? '已开启隐私遮罩' : '已临时显示敏感信息（15 秒无操作将自动遮罩）');
  }
}

function resetPrivacyIdleTimer() {
  if (privacyState.masked) return;
  privacyState.remaining = PRIVACY_IDLE_SECONDS;
  updatePrivacyButtonUI();
}

function initPrivacyMask() {
  document.body.classList.add('privacy-masked');
  updatePrivacyButtonUI();

  let lastMoveTs = 0;
  ['mousedown', 'keydown', 'scroll', 'touchstart', 'click'].forEach(evt => {
    window.addEventListener(evt, resetPrivacyIdleTimer, { passive: true });
  });
  window.addEventListener('mousemove', () => {
    const now = Date.now();
    if (now - lastMoveTs > 500) {
      lastMoveTs = now;
      resetPrivacyIdleTimer();
    }
  }, { passive: true });
  // 切换标签页离开窗口时自动遮罩，防离座泄露
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && !privacyState.masked) {
      setPrivacyMasked(true, true);
    }
  });
}

function buildShareJsonText() {
  const selectedSet = state.shareSelected || new Set();
  const includeKey = Boolean($('#share-include-key')?.checked);
  const picked = state.models.filter(m => selectedSet.has(m.id));
  const payload = picked.map(m => {
    const types = getModelTypes(m);
    return {
      displayName: m.displayName || m.modelName,
      modelName: m.modelName,
      modelType: types[0],
      modelTypes: types,
      baseUrl: m.baseUrl,
      apiKey: includeKey ? (m.apiKey || '') : '',
      source: m.source || '未分类',
      sourceUrl: m.sourceUrl || '',
      quota: m.quota || '未填写',
      createdAt: m.createdAt || '',
      expiresAt: m.expiresAt || '',
      useProxy: Boolean(m.useProxy),
      notes: m.notes || ''
    };
  });
  return { count: payload.length, text: JSON.stringify(payload, null, 2) };
}

function openShareModal() {
  if (window.__vaultStatus?.enabled && !window.__vaultStatus?.unlocked) {
    toast('金库已锁定，请先解锁后再分享模型 JSON', 'warning');
    if (typeof window.openVaultUnlockModal === 'function') window.openVaultUnlockModal();
    return;
  }
  const { count, text } = buildShareJsonText();
  if (count === 0) {
    toast('请先勾选至少 1 个要分享的模型', 'error');
    return;
  }
  $('#share-summary').textContent = `已选择 ${count} 个模型，仅包含来源、URL、Key、模型名、模型 ID、类型等必要信息`;
  $('#share-json-output').value = text;
  $('#share-modal').classList.remove('hidden');
}

function closeShareModal() {
  $('#share-modal').classList.add('hidden');
}

function renderDuplicateModal() {
  const { exactGroups, softGroups } = scanAllDuplicates();
  const summaryEl = $('#dup-summary');
  const listEl = $('#dup-list');
  const btnAuto = $('#btn-dup-auto-clean');
  const exactExtraCount = exactGroups.reduce((sum, g) => sum + (g.length - 1), 0);

  if (exactGroups.length === 0 && softGroups.length === 0) {
    summaryEl.textContent = '当前模型库非常干净，未发现任何重复配置！';
    listEl.innerHTML = '<div class="text-xs text-success" style="padding:20px; text-align:center;">未发现重复模型</div>';
    btnAuto.classList.add('hidden');
    return;
  }

  summaryEl.textContent = `扫描完成：发现 ${exactGroups.length} 组完全重复（可清理 ${exactExtraCount} 条多余配置），${softGroups.length} 组同地址同模型（API Key 不同）。`;
  btnAuto.classList.toggle('hidden', exactExtraCount === 0);
  if (exactExtraCount > 0) btnAuto.textContent = `一键清理完全重复项 (${exactExtraCount} 条)`;

  const sections = [];
  exactGroups.forEach((group, idx) => {
    sections.push(`
      <div class="example-item col" style="gap:6px; border-color:rgba(239,68,68,0.4);">
        <div class="row-between text-xs">
          <strong class="text-error">完全重复组 #${idx + 1}（共 ${group.length} 条 · URL + 模型 ID + Key 均相同）</strong>
        </div>
        ${group.map((m, i) => `
          <div class="row-between text-xs" style="padding:4px 0; border-top:1px dashed var(--border); gap:8px;">
            <div style="min-width:0; flex:1;">
              <strong>${escapeHtml(m.displayName)}</strong>
              ${i === 0 ? '<span class="tag" style="font-size:10px; margin-left:4px;">建议保留</span>' : ''}
              <div class="mono text-muted truncate">${escapeHtml(m.modelName)} · ${escapeHtml(m.baseUrl)}</div>
            </div>
            <button type="button" data-dup-del="${escapeHtml(m.id)}" class="btn btn-outline btn-xs">删除</button>
          </div>
        `).join('')}
      </div>
    `);
  });

  softGroups.forEach((group, idx) => {
    sections.push(`
      <div class="example-item col" style="gap:6px; border-color:rgba(245,158,11,0.4);">
        <div class="row-between text-xs">
          <strong class="text-warning">同地址同模型组 #${idx + 1}（共 ${group.length} 条 · API Key 不同，可能为主备账号）</strong>
        </div>
        ${group.map((m) => `
          <div class="row-between text-xs" style="padding:4px 0; border-top:1px dashed var(--border); gap:8px;">
            <div style="min-width:0; flex:1;">
              <strong>${escapeHtml(m.displayName)}</strong>
              <span class="mono text-muted" style="margin-left:6px;">KEY: ${escapeHtml(maskKey(m.apiKey))}</span>
              <div class="mono text-muted truncate">${escapeHtml(m.modelName)} · ${escapeHtml(m.baseUrl)}</div>
            </div>
            <button type="button" data-dup-del="${escapeHtml(m.id)}" class="btn btn-outline btn-xs">删除</button>
          </div>
        `).join('')}
      </div>
    `);
  });

  listEl.innerHTML = sections.join('');
}

function openDuplicateModal() {
  const { exactGroups, softGroups } = scanAllDuplicates();
  if (exactGroups.length === 0 && softGroups.length === 0) {
    toast('未发现重复的模型配置', 'success');
    return;
  }
  renderDuplicateModal();
  $('#dup-modal').classList.remove('hidden');
}

function closeDuplicateModal() {
  $('#dup-modal').classList.add('hidden');
}

async function pingSingleModel(id) {
  const model = state.models.find(m => m.id === id);
  if (!model) return;
  model.status = 'checking';
  model.lastError = '';
  renderModels();

  try {
    const res = await testModelConnectivity(model);
    await apiUpdateModel(id, {
      status: 'online',
      lastTtft: res.ttft,
      lastTps: res.tps || 0,
      lastChecked: Date.now(),
      lastError: ''
    });
  } catch (err) {
    await apiUpdateModel(id, {
      status: 'error',
      lastError: err.message || String(err),
      lastChecked: Date.now()
    });
  }
  renderModels();
}

// =========================================================================
// PARSER, PLAYGROUND, COMPARE, BENCHMARK
// =========================================================================
const PARSER_SAMPLES = {
  notes: `硅基流动 https://api.siliconflow.cn/v1 sk-sf-998877665544332211 模型: Qwen/Qwen2.5-72B-Instruct, deepseek-ai/DeepSeek-R1 额度：免费2000万token

DeepSeek 官方
地址: https://api.deepseek.com/v1
key: sk-ds-1234567890abcdef
模型：deepseek-chat
余额：¥38.50

某公益中转站
https://api.my-relay-hub.com/v1/chat/completions
sk-relay-aabbccddeeff112233
gpt-4o-mini 额度 $5 免费签到`,
  env: `OPENAI_BASE_URL=https://openrouter.ai/api/v1
OPENAI_API_KEY=sk-or-v1-887766554433221100aa
MODEL=anthropic/claude-3.7-sonnet
QUOTA=$18.20`,
  curl: `curl https://api.groq.com/openai/v1/chat/completions \\
  -H "Authorization: Bearer gsk_demo9876543210abcdef" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "llama-3.3-70b-versatile", "messages": [{"role": "user", "content": "hi"}]}'`
};

function annotateParsedDuplicates(autoUncheck = false) {
  const seenInBatch = new Set();
  let dupCount = 0;
  for (const item of state.parsedDrafts) {
    const base = getCanonicalBaseUrl(item.baseUrl || '');
    const model = String(item.modelName || '').trim().toLowerCase();
    const key = String(item.apiKey || '').trim();
    const fp = `${base}||${model}||${key}`;

    const { exact, sameEndpoint } = findDuplicateInModels(item);
    if (exact) {
      item.dupStatus = 'exact-db';
      item.dupReason = `与库中「${exact.displayName}」完全重复`;
      if (autoUncheck) item.checked = false;
      dupCount++;
    } else if (base && model && seenInBatch.has(fp)) {
      item.dupStatus = 'exact-batch';
      item.dupReason = '与本次解析列表上方条目完全重复';
      if (autoUncheck) item.checked = false;
      dupCount++;
    } else if (sameEndpoint) {
      item.dupStatus = 'soft-db';
      item.dupReason = `库中已有同地址同模型「${sameEndpoint.displayName}」（Key 不同）`;
    } else {
      item.dupStatus = 'none';
      item.dupReason = '';
    }
    if (base && model) seenInBatch.add(fp);
  }
  return dupCount;
}

function renderParsedTable(autoUncheck = false) {
  const card = $('#parser-results-card');
  if (state.parsedDrafts.length === 0) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  const dupCount = annotateParsedDuplicates(autoUncheck);
  $('#parser-count-badge').textContent = dupCount > 0
    ? `${state.parsedDrafts.length} 条（${dupCount} 条重复）`
    : `${state.parsedDrafts.length} 条`;

  $('#parser-tbody').innerHTML = state.parsedDrafts.map((item, idx) => {
    let statusHtml = item.complete
      ? '<span class="text-success">完整</span>'
      : '<span class="text-warning">待补全</span>';
    if (item.dupStatus === 'exact-db') {
      statusHtml = `<span class="text-error" title="${escapeHtml(item.dupReason)}">已存在</span>`;
    } else if (item.dupStatus === 'exact-batch') {
      statusHtml = `<span class="text-error" title="${escapeHtml(item.dupReason)}">批内重复</span>`;
    } else if (item.dupStatus === 'soft-db') {
      statusHtml = `<span class="text-warning" title="${escapeHtml(item.dupReason)}">同模型异Key</span>`;
    }
    const rowStyle = (item.dupStatus === 'exact-db' || item.dupStatus === 'exact-batch')
      ? ' style="opacity:0.62;"'
      : '';
    return `
    <tr${rowStyle}>
      <td><input type="checkbox" data-pidx="${idx}" data-pfield="checked" ${item.checked ? 'checked' : ''} /></td>
      <td><input type="text" data-pidx="${idx}" data-pfield="displayName" value="${escapeHtml(item.displayName)}" /></td>
      <td><input type="text" data-pidx="${idx}" data-pfield="modelName" value="${escapeHtml(item.modelName)}" class="mono" /></td>
      <td><input type="text" data-pidx="${idx}" data-pfield="baseUrl" value="${escapeHtml(item.baseUrl)}" class="mono" /></td>
      <td><input type="text" data-pidx="${idx}" data-pfield="apiKey" value="${escapeHtml(item.apiKey)}" placeholder="缺少 Key" class="mono" /></td>
      <td><input type="text" data-pidx="${idx}" data-pfield="source" value="${escapeHtml(item.source)}" /></td>
      <td><input type="text" data-pidx="${idx}" data-pfield="quota" value="${escapeHtml(item.quota)}" /></td>
      <td>${statusHtml}</td>
    </tr>
  `;
  }).join('');
}

const DEFAULT_TOOLS_SCHEMA = JSON.stringify([
  {
    type: 'function',
    function: {
      name: 'get_weather',
      description: '获取指定城市的实时天气信息',
      parameters: {
        type: 'object',
        properties: {
          city: { type: 'string', description: '城市名称，例如 北京、上海' },
          unit: { type: 'string', enum: ['celsius', 'fahrenheit'] }
        },
        required: ['city']
      }
    }
  }
], null, 2);

const MODE_PRESETS = {
  chat: [
    { label: '逻辑推理 (思考测试)', prompt: '9.11 和 9.9 哪个大？请简明扼要地解释原因，并给出一个容易让人混淆的类似例子。' },
    { label: '代码生成', prompt: '请用 Python 写一个支持 TTL 过期时间的简易 LRU 缓存类，代码简洁并附带使用示例。' },
    { label: '长文流式测速', prompt: '请分 5 个要点总结如何评估大语言模型 API 的可用性、稳定性与性价比，每点约 40 字。' }
  ],
  json: [
    { label: '信息结构化提取', prompt: '请严格输出 JSON 对象，从下面句子中提取 name、role、budget、skills 字段："张明是一名全栈工程师，熟悉 TypeScript、Go 和 Docker，本月 API 预算为 200 元。"' },
    { label: '生成测试数据集', prompt: '请严格输出 JSON 对象，包含 models 数组，列出 3 个常见开源大模型及其 parameter_size、context_window、license 字段。' }
  ],
  vision: [
    { label: '图表内容理解', prompt: '请描述这张图片的内容，提取其中的文字信息并总结主要数据趋势。' },
    { label: 'OCR 文字提取', prompt: '请准确识别并逐行输出图片中出现的所有文字与数字。' }
  ],
  embedding: [
    { label: '相似度对比（3条文本）', prompt: '人工智能与大模型技术\n机器学习与神经网络算法\n今天中午吃西红柿炒鸡蛋' },
    { label: '单句向量化', prompt: '检索增强生成（RAG）结合向量数据库提升问答准确性。' }
  ],
  rerank: [
    { label: 'RAG 检索重排', prompt: '什么是大模型重排模型？' },
    { label: '编程问题检索', prompt: 'AI 后端开发常用什么编程语言？' }
  ],
  image: [
    { label: '赛博朋克城市', prompt: 'A futuristic neon cyberpunk city at night in the rain, ultra detailed, cinematic lighting' },
    { label: '极简科技图标', prompt: 'Minimalist modern app icon of a glowing neural network crystal, clean white background, vector style' }
  ],
  video: [
    { label: '森林精灵猫', prompt: 'A cute sprite cat with glowing fur bounds gracefully through a sunlit enchanted forest, Studio Ghibli style, slow tracking shot, 4 seconds.' },
    { label: '霓虹雨夜航拍', prompt: 'Slow cinematic drone shot flying over a neon cyberpunk street at night in light rain, reflections on wet asphalt, 4K.' }
  ],
  tts: [
    { label: '中文播报测试', prompt: '你好，欢迎使用 AI 模型管理与测速工作台。当前正在测试文本转语音合成接口的音质与响应速度。' },
    { label: '英文播报测试', prompt: 'Hello! Testing text-to-speech synthesis latency and audio quality from OmniDesk.' }
  ],
  stt: [{ label: '加载示例测试音频', action: 'gen-audio' }],
  tools: [
    { label: '查北京天气', prompt: '帮我查一下今天北京的天气怎么样，用摄氏度显示。' },
    { label: '查上海天气', prompt: '我明天要去上海出差，帮我查一下上海天气。' }
  ]
};

function generateTestVisionImage() {
  const canvas = document.createElement('canvas');
  canvas.width = 480;
  canvas.height = 260;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#18181b';
  ctx.fillRect(0, 0, 480, 260);
  ctx.fillStyle = '#f4f4f5';
  ctx.font = 'bold 18px sans-serif';
  ctx.fillText('AI Model Benchmark (TPS)', 24, 36);
  const bars = [
    { name: 'Qwen2.5-72B', val: 115, color: '#3b82f6' },
    { name: 'GPT-4o', val: 82, color: '#10b981' },
    { name: 'Claude 3.7', val: 66, color: '#f59e0b' },
    { name: 'DeepSeek-R1', val: 52, color: '#ec4899' }
  ];
  bars.forEach((b, i) => {
    const y = 64 + i * 44;
    ctx.fillStyle = '#d4d4d8';
    ctx.font = '13px monospace';
    ctx.fillText(b.name, 24, y + 18);
    ctx.fillStyle = b.color;
    ctx.fillRect(145, y, b.val * 2.4, 24);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(`${b.val} t/s`, 155 + b.val * 2.4, y + 17);
  });
  return canvas.toDataURL('image/png');
}

// 根据当前选中的模型类型（支持多选），自动合并测试工坊可用模式
function syncPlaygroundModesForSelectedModel() {
  const model = state.models.find(m => m.id === $('#pg-model')?.value);
  const types = getModelTypes(model);
  const primaryMeta = getModelTypeMeta(types[0]);
  const allowed = new Set();
  types.forEach(t => getModelTypeMeta(t).allowedModes.forEach(m => allowed.add(m)));
  const labelsText = getModelTypeLabelsText(model);

  $$('.mode-pill').forEach(btn => {
    const m = btn.dataset.mode;
    const ok = !model || allowed.has(m);
    btn.disabled = !ok;
    btn.title = ok ? '' : `当前模型为「${labelsText}」类型，不支持此测试模式`;
  });

  // 如果当前激活的模式不被该模型支持，自动切换到该模型主类型的默认模式
  if (model && !allowed.has(state.pgMode)) {
    updatePlaygroundMode(primaryMeta.pgMode);
  }
  syncTtsExtraPanel(model);
}

// 按当前 TTS 模型的接口协议切换额外参数面板（OpenAI vs Fish Audio）
function syncTtsExtraPanel(model = null) {
  const m = model || state.models.find(item => item.id === $('#pg-model')?.value);
  const isFish = isFishAudioTtsUrl(m?.baseUrl);
  $('#tts-openai-opts')?.classList.toggle('hidden', isFish);
  $('#tts-fish-opts')?.classList.toggle('hidden', !isFish);
}

function updatePlaygroundMode(mode) {
  state.pgMode = mode;
  $$('.mode-pill').forEach(btn => btn.dataset.active = String(btn.dataset.mode === mode));
  $('#extra-vision').classList.toggle('hidden', mode !== 'vision');
  $('#extra-embedding').classList.toggle('hidden', mode !== 'embedding');
  $('#extra-rerank').classList.toggle('hidden', mode !== 'rerank');
  $('#extra-image').classList.toggle('hidden', mode !== 'image');
  $('#extra-video')?.classList.toggle('hidden', mode !== 'video');
  $('#extra-tts').classList.toggle('hidden', mode !== 'tts');
  $('#extra-stt').classList.toggle('hidden', mode !== 'stt');
  $('#extra-tools').classList.toggle('hidden', mode !== 'tools');
  $('#pg-prompt-wrap').classList.toggle('hidden', mode === 'stt');
  if (mode === 'tts') syncTtsExtraPanel();

  const promptLabels = {
    embedding: '待向量化文本（每行一条，2 条以上自动算余弦相似度）',
    rerank: '查询问题 (Query)',
    image: '生图提示词 (Prompt)',
    video: '生视频提示词 (Prompt)',
    tts: '待合成语音文本 (Input)'
  };
  if ($('#pg-prompt-label')) {
    $('#pg-prompt-label').textContent = promptLabels[mode] || '测试提示词 (User Prompt)';
  }

  const presets = MODE_PRESETS[mode] || [];
  $('#pg-presets').innerHTML = presets.map((p, i) =>
    `<button data-preset-idx="${i}" class="btn btn-secondary btn-xs pg-preset-btn">${escapeHtml(p.label)}</button>`
  ).join('');

  if (mode === 'tools' && !$('#pg-tools-json').value.trim()) $('#pg-tools-json').value = DEFAULT_TOOLS_SCHEMA;
  if (mode === 'vision' && !state.visionBase64 && !$('#vision-url').value.trim()) {
    state.visionBase64 = generateTestVisionImage();
    $('#vision-preview').src = state.visionBase64;
    $('#vision-preview-wrap').classList.remove('hidden');
  }
  if (presets[0]?.prompt) $('#pg-prompt').value = presets[0].prompt;
  inspectorState.isCustomEdited = false;
  renderRequestInspector();
}

// =========================================================================
// PROTOCOL INSPECTOR (REQUEST PREVIEW, CURL, RAW RESPONSE & THINKING DIAG)
// =========================================================================
const inspectorState = {
  activeTab: 'request',
  showFullKey: false,
  isCustomEdited: false,
  lastSpec: null,
  lastResponseText: '',
  lastThinkingText: '',
  lastContentText: ''
};

function buildPlaygroundRequestSpec() {
  const model = state.models.find(m => m.id === $('#pg-model')?.value) || null;
  const mode = state.pgMode || 'chat';
  const endpointType = $('#pg-endpoint-type')?.value || 'chat';
  const prompt = ($('#pg-prompt')?.value || '').trim();
  const systemPrompt = ['chat', 'json', 'tools'].includes(mode) ? ($('#pg-system')?.value || '').trim() : '';
  const stream = Boolean($('#pg-stream')?.checked);
  const temperature = Number($('#pg-temp')?.value ?? 0.7);
  const topP = Number($('#pg-topp')?.value ?? 1.0);
  const maxTokens = Number($('#pg-maxtok')?.value ?? 1024);
  const thinkingParam = $('#pg-thinking-param')?.value || 'default';

  let endpointPath = '/chat/completions';
  let contentType = 'application/json';
  let payload = null;
  let extraHeaders = {};
  let ttsProtocol = 'openai';

  if (mode === 'embedding') {
    endpointPath = '/embeddings';
    const lines = prompt.split('\n').map(s => s.trim()).filter(Boolean);
    const dimVal = ($('#emb-dimensions')?.value || '').trim();
    payload = {
      model: model?.modelName || '<model_id>',
      input: lines.length <= 1 ? (lines[0] || '<待向量化文本>') : lines,
      encoding_format: $('#emb-encoding')?.value || 'float',
      ...(dimVal ? { dimensions: Number(dimVal) } : {})
    };
  } else if (mode === 'rerank') {
    endpointPath = '/rerank';
    const docs = ($('#rerank-docs')?.value || '').split('\n').map(s => s.trim()).filter(Boolean);
    payload = {
      model: model?.modelName || '<model_id>',
      query: prompt || '<查询问题>',
      documents: docs.length ? docs : ['<候选文档1>', '<候选文档2>'],
      top_n: Number($('#rerank-topn')?.value || 3),
      return_documents: Boolean($('#rerank-return-docs')?.checked)
    };
  } else if (mode === 'image') {
    endpointPath = '/images/generations';
    payload = {
      model: model?.modelName || '<model_id>',
      prompt: prompt || '<生图提示词>',
      size: $('#img-size')?.value || '1024x1024',
      n: Number($('#img-n')?.value || 1)
    };
  } else if (mode === 'video') {
    const vidMode = $('#vid-call-mode')?.value || 'standard';
    if (vidMode === 'chat') {
      endpointPath = '/chat/completions';
      payload = {
        model: model?.modelName || '<model_id>',
        messages: [{ role: 'user', content: prompt || '<生视频提示词>' }],
        stream
      };
    } else {
      endpointPath = '/videos/generations';
      payload = {
        model: model?.modelName || '<model_id>',
        prompt: prompt || '<生视频提示词>',
        aspect_ratio: $('#vid-ratio')?.value || '16:9',
        duration: Number($('#vid-duration')?.value || 5)
      };
    }
  } else if (mode === 'tts') {
    endpointPath = '/audio/speech';
    const proto = resolveProtocol(model?.protocol, model?.baseUrl);
    if (proto === 'fish-audio' || isFishAudioTtsUrl(model)) {
      ttsProtocol = 'fish';
      extraHeaders = { model: model?.modelName || '<model_id>' };
      const refId = ($('#tts-reference-id')?.value || '').trim();
      payload = {
        text: prompt || '<待合成文本>',
        ...(refId ? { reference_id: refId } : {}),
        format: $('#tts-format')?.value || 'mp3'
      };
    } else {
      payload = {
        model: model?.modelName || '<model_id>',
        input: prompt || '<待合成文本>',
        voice: $('#tts-voice')?.value || 'alloy',
        speed: Number($('#tts-speed')?.value ?? 1.0)
      };
    }
  } else if (mode === 'stt') {
    endpointPath = '/audio/transcriptions';
    contentType = 'multipart/form-data';
    const proto = resolveProtocol(model?.protocol, model?.baseUrl);
    if (proto === 'fish-audio') {
      ttsProtocol = 'fish';
      payload = {
        audio: state.sttFilename || 'audio.wav (二进制音频文件)'
      };
    } else {
      payload = {
        file: state.sttFilename || 'audio.wav (二进制音频文件)',
        model: model?.modelName || '<model_id>'
      };
    }
  } else if (mode === 'chat' && endpointType === 'completions') {
    endpointPath = '/completions';
    payload = {
      model: model?.modelName || '<model_id>',
      prompt: systemPrompt ? `${systemPrompt}\n\n${prompt}` : (prompt || '<提示词>'),
      temperature,
      top_p: topP,
      max_tokens: maxTokens,
      stream
    };
  } else {
    endpointPath = '/chat/completions';
    const messages = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    if (mode === 'vision') {
      const imgVal = $('#vision-url')?.value.trim() || (state.visionBase64 ? 'data:image/png;base64,<已生成/上传图片数据>' : '<图片URL>');
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: prompt || '请描述这张图片的内容。' },
          { type: 'image_url', image_url: { url: imgVal.startsWith('data:') ? imgVal.slice(0, 48) + '...<base64>' : imgVal } }
        ]
      });
    } else {
      messages.push({ role: 'user', content: prompt || '<测试提示词>' });
    }
    payload = {
      model: model?.modelName || '<model_id>',
      messages,
      temperature,
      top_p: topP,
      max_tokens: maxTokens,
      stream
    };
    applyThinkingParam(payload, thinkingParam);
    if (mode === 'json') payload.response_format = { type: 'json_object' };
    if (mode === 'tools') {
      const toolsStr = ($('#pg-tools-json')?.value || '').trim();
      if (toolsStr) {
        try {
          payload.tools = JSON.parse(toolsStr);
          payload.tool_choice = 'auto';
        } catch (_) {
          payload.tools = '<Tools JSON 格式待修正>';
        }
      }
    }
  }

  const url = model
    ? buildEndpointPreviewUrl(model.baseUrl, endpointPath, {
        protocol: model.protocol,
        endpoints: model.endpoints
      })
    : `https://<base-url>${endpointPath}`;
  const rawKey = model?.apiKey || '';
  const displayKey = inspectorState.showFullKey ? (rawKey || '<API_KEY>') : (rawKey ? maskKey(rawKey) : '<API_KEY>');

  return {
    method: 'POST',
    url,
    endpointPath,
    ttsProtocol,
    contentType,
    headers: {
      'Content-Type': contentType,
      Authorization: `Bearer ${displayKey}`,
      ...extraHeaders
    },
    extraHeaders,
    rawKey,
    payload,
    stream,
    thinkingParam,
    useProxy: Boolean(model?.useProxy),
    isDemo: Boolean(model?.isDemo)
  };
}

function getEffectiveEditorPayload() {
  const editor = $('#insp-req-editor');
  if (!editor || !inspectorState.isCustomEdited) return null;
  const raw = editor.value.trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`自定义请求 JSON 语法有误：${err.message}`);
  }
}

function buildCurlCommand(spec) {
  const key = inspectorState.showFullKey ? (spec.rawKey || 'YOUR_API_KEY') : 'YOUR_API_KEY';
  if (spec.contentType === 'multipart/form-data') {
    if (spec.ttsProtocol === 'fish') {
      return `curl -X POST "${spec.url}" \\\n  -H "Authorization: Bearer ${key}" \\\n  -F "audio=@audio.wav"`;
    }
    return `curl -X POST "${spec.url}" \\\n  -H "Authorization: Bearer ${key}" \\\n  -F "file=@audio.wav" \\\n  -F "model=${spec.payload?.model || ''}"`;
  }
  let bodyObj = spec.payload;
  try {
    const custom = getEffectiveEditorPayload();
    if (custom) bodyObj = custom;
  } catch (_) {}
  const bodyJson = JSON.stringify(bodyObj, null, 2).replace(/'/g, `'\\''`);
  const extraHeaderLines = Object.entries(spec.extraHeaders || {})
    .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
    .map(([k, v]) => `  -H "${k}: ${v}" \\`)
    .join('\n');
  return `curl -X POST "${spec.url}" \\\n  -H "Content-Type: application/json" \\\n  -H "Authorization: Bearer ${key}" \\\n${extraHeaderLines ? extraHeaderLines + '\n' : ''}  -d '${bodyJson}'`;
}

function updateCustomBadge() {
  const badge = $('#insp-custom-badge');
  if (!badge) return;
  if (inspectorState.isCustomEdited) {
    badge.textContent = '已手动修改 JSON（发送时以此为准）';
    badge.style.color = 'var(--warning)';
  } else {
    badge.textContent = '跟随上方表单';
    badge.style.color = '';
  }
}

function renderRequestInspector(forceSyncEditor = false) {
  const metaEl = $('#insp-req-meta');
  const guideEl = $('#insp-param-guide');
  const editorEl = $('#insp-req-editor');
  if (!metaEl || !guideEl || !editorEl) return;

  const spec = buildPlaygroundRequestSpec();
  inspectorState.lastSpec = spec;

  const routeText = spec.isDemo ? '本地模拟（不发真实网络请求）' : (spec.useProxy ? '走系统代理' : '直连');
  const extraHeaderHtml = Object.entries(spec.extraHeaders || {})
    .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
    .map(([k, v]) => ` &nbsp;|&nbsp; ${escapeHtml(k)}: <code>${escapeHtml(String(v))}</code>`)
    .join('');
  metaEl.innerHTML = `<strong>${spec.method}</strong> ${escapeHtml(spec.url)} &nbsp;|&nbsp; 路由: <strong>${escapeHtml(routeText)}</strong> &nbsp;|&nbsp; Authorization: <code>${escapeHtml(spec.headers.Authorization)}</code>${extraHeaderHtml}`;

  const pills = [];
  if (spec.endpointPath === '/chat/completions' || spec.endpointPath === '/completions') {
    pills.push(`<span class="param-pill">流式控制：<code>"stream": ${spec.stream}</code></span>`);
  }
  if (spec.endpointPath === '/embeddings') {
    pills.push(`<span class="param-pill">向量化端点：<code>POST /embeddings</code>（传入 <code>input</code> 字符串或数组）</span>`);
  } else if (spec.endpointPath === '/rerank') {
    pills.push(`<span class="param-pill">重排端点：<code>POST /rerank</code>（传入 <code>query</code> + <code>documents</code> + <code>top_n</code>）</span>`);
  } else if (spec.endpointPath === '/images/generations') {
    pills.push(`<span class="param-pill">生图端点：<code>POST /images/generations</code>（传入 <code>prompt</code> + <code>size</code>）</span>`);
  } else if (spec.endpointPath === '/audio/speech') {
    if (spec.ttsProtocol === 'fish') {
      pills.push(`<span class="param-pill">Fish Audio TTS 协议：Header 传 <code>model</code>，Body 传 <code>text</code> + <code>reference_id</code> + <code>format</code></span>`);
    } else {
      pills.push(`<span class="param-pill">OpenAI TTS 协议：<code>POST /audio/speech</code>（传入 <code>model</code> + <code>input</code> + <code>voice</code>）</span>`);
    }
  } else if (spec.endpointPath === '/audio/transcriptions') {
    if (spec.ttsProtocol === 'fish') {
      pills.push(`<span class="param-pill">Fish Audio ASR 协议：<code>POST /v1/asr</code>，表单字段为 <code>audio=@speech.wav</code></span>`);
    } else {
      pills.push(`<span class="param-pill">OpenAI STT 协议：<code>POST /audio/transcriptions</code>，表单字段为 <code>file</code> + <code>model</code></span>`);
    }
  }
  if (spec.thinkingParam === 'enable_thinking_false') {
    pills.push(`<span class="param-pill">思考控制：<code>"enable_thinking": false</code></span>`);
  } else if (spec.thinkingParam === 'enable_thinking_true') {
    pills.push(`<span class="param-pill">思考控制：<code>"enable_thinking": true</code></span>`);
  } else if (spec.thinkingParam === 'thinking_disabled') {
    pills.push(`<span class="param-pill">思考控制：<code>"thinking": {"type":"disabled"}</code></span>`);
  } else if (spec.thinkingParam === 'thinking_enabled') {
    pills.push(`<span class="param-pill">思考控制：<code>"thinking": {"type":"enabled"}</code></span>`);
  } else if (spec.thinkingParam === 'reasoning_effort_none') {
    pills.push(`<span class="param-pill">思考控制：<code>"reasoning_effort": "none"</code></span>`);
  } else if (spec.thinkingParam === 'reasoning_effort_low') {
    pills.push(`<span class="param-pill">思考控制：<code>"reasoning_effort": "low"</code></span>`);
  }
  guideEl.innerHTML = pills.join('');

  if (forceSyncEditor || !inspectorState.isCustomEdited) {
    if (forceSyncEditor) inspectorState.isCustomEdited = false;
    editorEl.value = JSON.stringify(spec.payload, null, 2);
  }
  updateCustomBadge();
}

function renderSavedExamples() {
  const listEl = $('#insp-examples-list');
  const countEl = $('#insp-examples-count');
  const examples = state.examples || [];
  if (countEl) countEl.textContent = String(examples.length);
  if (!listEl) return;
  if (!examples.length) {
    listEl.innerHTML = '<div class="text-xs text-muted" style="padding:16px; text-align:center;">暂无保存的调用示例，可在「请求报文」Tab 点击「保存为调用示例」</div>';
    return;
  }
  listEl.innerHTML = examples.map(ex => `
    <div class="example-item col" style="gap:6px;">
      <div class="row-between" style="flex-wrap:wrap; gap:6px;">
        <div class="row" style="gap:6px; flex-wrap:wrap;">
          <strong class="text-xs">${escapeHtml(ex.title)}</strong>
          <span class="tag" style="font-size:11px;">${escapeHtml(ex.mode || 'chat')}</span>
          <code class="text-xs mono text-muted">${escapeHtml(ex.endpointPath || '/chat/completions')}</code>
          ${ex.modelDisplay ? `<span class="text-xs text-muted">(${escapeHtml(ex.modelDisplay)})</span>` : ''}
        </div>
        <div class="row" style="gap:4px;">
          <button type="button" data-ex-action="load" data-ex-id="${escapeHtml(ex.id)}" class="btn btn-primary btn-xs">加载到编辑器</button>
          <button type="button" data-ex-action="curl" data-ex-id="${escapeHtml(ex.id)}" class="btn btn-outline btn-xs">复制 cURL</button>
          <button type="button" data-ex-action="delete" data-ex-id="${escapeHtml(ex.id)}" class="btn btn-outline btn-xs">删除</button>
        </div>
      </div>
      ${ex.notes ? `<div class="text-xs text-muted">${escapeHtml(ex.notes)}</div>` : ''}
      <pre class="code-block" style="max-height:110px; font-size:11px; margin:0;">${escapeHtml(JSON.stringify(ex.payload, null, 2))}</pre>
    </div>
  `).join('');
}

function renderResponseInspector(res) {
  const resMeta = $('#insp-res-meta');
  const resCode = $('#insp-res-code');
  const fieldsDiag = $('#insp-fields-diag');
  const thinkFieldName = $('#insp-think-field-name');
  const fieldThink = $('#insp-field-thinking');
  const fieldContent = $('#insp-field-content');
  if (!resMeta || !resCode) return;

  const insp = res?.inspect;
  if (!insp) {
    const fallback = JSON.stringify(res?.raw || res || {}, null, 2);
    inspectorState.lastResponseText = fallback;
    resMeta.textContent = '模拟演示或非文本模式响应';
    resCode.textContent = fallback;
    return;
  }

  const routeStr = insp.proxyUsed && insp.proxyUsed !== 'direct' ? `系统代理 (${insp.proxyUsed})` : '直连';
  const modeStr = insp.isStream ? `流式 SSE (${insp.chunkCount} chunks)` : '非流式 JSON';
  const sourceLabels = {
    'delta.reasoning_content': '独立字段 delta.reasoning_content（流式）',
    'delta.reasoning': '独立字段 delta.reasoning（流式）',
    'message.reasoning_content': '独立字段 message.reasoning_content（非流式）',
    'message.reasoning': '独立字段 message.reasoning（非流式）',
    'delta.content (<think>标签)': '混在 delta.content 的 <think>...</think> 标签内',
    'message.content (<think>标签)': '混在 message.content 的 <think>...</think> 标签内',
    'none': '本次未输出思考过程（纯 content 输出）'
  };
  const diagText = sourceLabels[insp.thinkingSource] || insp.thinkingSource;

  resMeta.innerHTML = `HTTP <strong>${insp.status}</strong> &nbsp;|&nbsp; ${escapeHtml(modeStr)} &nbsp;|&nbsp; Content-Type: <code>${escapeHtml(insp.contentType)}</code> &nbsp;|&nbsp; 路由: <strong>${escapeHtml(routeStr)}</strong><br/>实际地址: <code>${escapeHtml(insp.upstreamUrl || '--')}</code>`;

  inspectorState.lastResponseText = insp.rawResponseText || '（空）';
  resCode.textContent = inspectorState.lastResponseText;

  if (fieldsDiag) {
    fieldsDiag.innerHTML = `<span class="diag-badge">思考位置诊断</span><strong>${escapeHtml(diagText)}</strong>`;
  }
  if (thinkFieldName) {
    thinkFieldName.textContent = insp.thinkingSource === 'none' ? '未检测到' : insp.thinkingSource;
  }
  inspectorState.lastThinkingText = insp.rawThinkingField || '（本次响应无思考过程字段）';
  inspectorState.lastContentText = insp.rawContentField || '（空）';
  if (fieldThink) fieldThink.textContent = inspectorState.lastThinkingText;
  if (fieldContent) fieldContent.textContent = inspectorState.lastContentText;
}

function switchInspectorTab(tab) {
  inspectorState.activeTab = tab;
  $$('.insp-tab-btn').forEach(btn => {
    const active = btn.dataset.inspTab === tab;
    btn.dataset.active = String(active);
    btn.className = `btn ${active ? 'btn-secondary' : 'btn-outline'} btn-xs insp-tab-btn`;
  });
  ['request', 'response', 'fields', 'examples'].forEach(t => {
    const pane = $(`#insp-pane-${t}`);
    if (pane) pane.classList.toggle('hidden', t !== tab);
  });
  if (tab === 'examples') renderSavedExamples();
}

async function runPlayground() {
  const model = state.models.find(m => m.id === $('#pg-model').value);
  if (!model) { toast('请先选择一个模型', 'error'); return; }
  if (state.pgAbort) state.pgAbort.abort();
  state.pgAbort = new AbortController();

  const mode = state.pgMode;
  const prompt = $('#pg-prompt').value.trim();
  let customPayload = null;
  try {
    customPayload = getEffectiveEditorPayload();
  } catch (err) {
    toast(err.message, 'error');
    return;
  }
  if (!customPayload && mode !== 'stt' && !prompt) { toast('请输入测试内容', 'error'); return; }

  $('#btn-pg-run').classList.add('hidden');
  $('#btn-pg-stop').classList.remove('hidden');
  $('#pg-status-dot').className = 'dot dot-checking';
  $('#pg-status-text').textContent = '请求中...';
  $('#pg-ttft').textContent = '--';
  $('#pg-tps').textContent = '--';
  $('#pg-tokens').textContent = '--';
  $('#pg-total-ms').textContent = '--';
  $('#pg-thinking-box').classList.add('hidden');
  $('#pg-thinking-content').textContent = '';
  $('#pg-output-area').innerHTML = '<div class="text-xs text-muted">等待响应...</div>';
  $('#pg-raw-box').classList.add('hidden');

  const showThinking = $('#pg-thinking').checked;
  const rerankDocs = ($('#rerank-docs')?.value || '').split('\n').map(s => s.trim()).filter(Boolean);

  try {
    const res = await callModel({
      model,
      mode,
      endpointType: $('#pg-endpoint-type').value,
      prompt,
      systemPrompt: ['chat', 'json', 'tools'].includes(mode) ? $('#pg-system').value.trim() : '',
      stream: $('#pg-stream').checked,
      temperature: $('#pg-temp').value,
      topP: $('#pg-topp').value,
      maxTokens: $('#pg-maxtok').value,
      thinkingParam: $('#pg-thinking-param')?.value || 'default',
      imageUrl: $('#vision-url').value.trim() || state.visionBase64,
      toolsJson: $('#pg-tools-json').value,
      ttsVoice: $('#tts-voice').value,
      ttsSpeed: $('#tts-speed').value,
      ttsReferenceId: ($('#tts-reference-id')?.value || '').trim(),
      ttsFormat: $('#tts-format')?.value || 'mp3',
      audioBlob: state.sttBlob,
      audioFilename: state.sttFilename,
      embeddingDimensions: $('#emb-dimensions')?.value || '',
      embeddingEncoding: $('#emb-encoding')?.value || 'float',
      rerankDocs,
      rerankTopN: $('#rerank-topn')?.value || 3,
      rerankReturnDocs: Boolean($('#rerank-return-docs')?.checked),
      imageSize: $('#img-size')?.value || '1024x1024',
      imageN: $('#img-n')?.value || 1,
      videoCallMode: $('#vid-call-mode')?.value || 'standard',
      videoRatio: $('#vid-ratio')?.value || '16:9',
      videoDuration: $('#vid-duration')?.value || 5,
      customPayload,
      signal: state.pgAbort.signal,
      onUpdate: (u) => {
        $('#pg-ttft').textContent = `${u.ttft} ms`;
        $('#pg-tps').textContent = `${u.tps} t/s`;
        $('#pg-tokens').textContent = u.tokens;
        $('#pg-total-ms').textContent = `${(u.totalMs / 1000).toFixed(2)} s`;
        if (showThinking && u.thinking) {
          $('#pg-thinking-box').classList.remove('hidden');
          $('#pg-thinking-content').textContent = u.thinking;
          $('#pg-thinking-meta').textContent = `${u.thinking.length} 字`;
        }
        renderPlaygroundOutput(mode, u.text, u.toolCalls, null, null);
      }
    });

    $('#pg-status-dot').className = 'dot dot-online';
    $('#pg-status-text').textContent = '完成';
    $('#pg-ttft').textContent = `${res.ttft} ms`;
    $('#pg-tps').textContent = res.tps ? `${res.tps} t/s` : '--';
    $('#pg-tokens').textContent = res.tokens || '--';
    $('#pg-total-ms').textContent = `${(res.totalMs / 1000).toFixed(2)} s`;
    if (showThinking && res.thinking) {
      $('#pg-thinking-box').classList.remove('hidden');
      $('#pg-thinking-content').textContent = res.thinking;
    }

    renderPlaygroundOutput(mode, res.text || '', res.toolCalls || [], res.audioBlob || null, res.data || null);
    state.pgLastText = res.text || (res.toolCalls?.length ? JSON.stringify(res.toolCalls, null, 2) : '');
    state.pgLastRaw = JSON.stringify(res.raw || res, null, 2);
    $('#pg-raw-box').textContent = state.pgLastRaw;
    renderRequestInspector();
    renderResponseInspector(res);

    await apiUpdateModel(model.id, {
      status: 'online',
      lastTtft: res.ttft,
      lastTps: res.tps || model.lastTps,
      lastChecked: Date.now(),
      lastError: ''
    });
    renderModels();
  } catch (err) {
    if (err.name === 'AbortError') {
      $('#pg-status-dot').className = 'dot dot-idle';
      $('#pg-status-text').textContent = '已停止';
    } else {
      $('#pg-status-dot').className = 'dot dot-error';
      $('#pg-status-text').textContent = '失败';
      $('#pg-output-area').innerHTML = `<div class="error-box">${escapeHtml(err.message)}</div>`;
    }
  } finally {
    $('#btn-pg-run').classList.remove('hidden');
    $('#btn-pg-stop').classList.add('hidden');
    state.pgAbort = null;
  }
}

function renderPlaygroundOutput(mode, text, toolCalls, audioBlob, structuredData = null) {
  const area = $('#pg-output-area');
  if (mode === 'embedding' && structuredData && Array.isArray(structuredData.data)) {
    const items = structuredData.data;
    const rows = items.map((item, i) => {
      const vec = Array.isArray(item.embedding) ? item.embedding : [];
      const preview = vec.length ? `[${vec.slice(0, 5).map(v => Number(v).toFixed(4)).join(', ')}, ...]` : String(item.embedding || '').slice(0, 60);
      return `<div class="example-item text-xs"><div class="fw-600">文本 #${i + 1} · 维度: ${vec.length || 'base64'}</div><div class="mono text-muted" style="margin-top:4px; word-break:break-all;">${escapeHtml(preview)}</div></div>`;
    }).join('');
    let simHtml = '';
    if (items.length >= 2 && Array.isArray(items[0].embedding)) {
      const pairs = [];
      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          const sim = cosineSimilarity(items[i].embedding, items[j].embedding);
          pairs.push(`<div class="row-between text-xs" style="padding:4px 0; border-bottom:1px dashed var(--border);"><span>文本 #${i + 1} ↔ 文本 #${j + 1} 余弦相似度</span><strong class="mono">${sim.toFixed(4)}</strong></div>`);
        }
      }
      simHtml = `<div class="example-item col" style="gap:4px;"><div class="text-xs fw-600">余弦相似度对比（越接近 1 越相似）</div>${pairs.join('')}</div>`;
    }
    area.innerHTML = `<div class="col" style="gap:8px;">${simHtml}${rows}</div>`;
    return;
  }
  if (mode === 'rerank' && structuredData) {
    const list = structuredData.results || structuredData.data || [];
    const inputDocs = ($('#rerank-docs')?.value || '').split('\n').map(s => s.trim()).filter(Boolean);
    if (!list.length) {
      area.innerHTML = `<pre class="code-block">${escapeHtml(JSON.stringify(structuredData, null, 2))}</pre>`;
      return;
    }
    area.innerHTML = `<div class="col" style="gap:8px;">${list.map((item, rank) => {
      const score = Number(item.relevance_score ?? item.score ?? 0);
      const pct = Math.max(0, Math.min(100, score <= 1 ? score * 100 : score));
      const docText = typeof item.document === 'string' ? item.document : (item.document?.text || inputDocs[item.index] || `文档 #${item.index}`);
      return `
        <div class="example-item col" style="gap:4px;">
          <div class="row-between text-xs">
            <span><strong>Rank #${rank + 1}</strong>（原索引 ${item.index ?? '--'}）</span>
            <strong class="mono">Score: ${score.toFixed(4)}</strong>
          </div>
          <div class="text-xs">${escapeHtml(docText)}</div>
          <div class="rerank-bar-bg"><div class="rerank-bar-fill" style="width:${pct.toFixed(1)}%;"></div></div>
        </div>
      `;
    }).join('')}</div>`;
    return;
  }
  if (mode === 'image' && structuredData && Array.isArray(structuredData.data)) {
    area.innerHTML = `<div class="col" style="gap:10px;">${structuredData.data.map((img, i) => {
      const src = img.url || (img.b64_json ? `data:image/png;base64,${img.b64_json}` : '');
      return `
        <div class="example-item col" style="gap:8px;">
          <div class="row-between text-xs">
            <span class="fw-600">生成图片 #${i + 1}</span>
            ${src ? `<a href="${escapeHtml(src)}" target="_blank" download="generated-${i + 1}.png" class="btn btn-secondary btn-xs" style="text-decoration:none;">下载 / 原图</a>` : ''}
          </div>
          ${src ? `<img src="${escapeHtml(src)}" alt="generated" style="max-width:100%; max-height:360px; border-radius:8px; object-fit:contain; border:1px solid var(--border);" />` : `<pre class="code-block">${escapeHtml(JSON.stringify(img, null, 2))}</pre>`}
          ${img.revised_prompt ? `<div class="text-xs text-muted">改写提示词：${escapeHtml(img.revised_prompt)}</div>` : ''}
        </div>
      `;
    }).join('')}</div>`;
    return;
  }
  if (mode === 'video') {
    const rawStr = text || (structuredData ? JSON.stringify(structuredData, null, 2) : '');
    let videoUrl =
      structuredData?.video_url ||
      structuredData?.url ||
      structuredData?.data?.[0]?.url ||
      structuredData?.output?.video_url ||
      '';
    if (!videoUrl && rawStr) {
      const m =
        rawStr.match(/<(?:video|source)[^>]+src=["'](https?:\/\/[^"'\s>]+)["']/i) ||
        rawStr.match(/\]\((https?:\/\/[^\s)]+\.(?:mp4|webm|mov|m3u8)(?:\?[^\s)]*)?)\)/i) ||
        rawStr.match(/(https?:\/\/[^\s"'<>()]+\.(?:mp4|webm|mov|m3u8)(?:\?[^\s"'<>()]*)?)/i);
      if (m && m[1]) videoUrl = m[1];
    }
    const taskId = structuredData?.id || structuredData?.task_id || structuredData?.data?.task_id || '';
    if (videoUrl) {
      area.innerHTML = `
        <div class="example-item col" style="gap:8px;">
          <div class="row-between text-xs">
            <span class="fw-600">🎬 视频生成成功</span>
            <a href="${escapeHtml(videoUrl)}" target="_blank" class="btn btn-secondary btn-xs" style="text-decoration:none;">打开 / 下载视频</a>
          </div>
          <video controls src="${escapeHtml(videoUrl)}" style="width:100%; max-height:360px; border-radius:8px; border:1px solid var(--border);"></video>
        </div>
      `;
      return;
    }
    if (taskId) {
      area.innerHTML = `
        <div class="example-item col" style="gap:6px;">
          <div class="text-xs fw-600">⏳ 异步视频任务已提交</div>
          <div class="text-xs mono">Task ID: ${escapeHtml(String(taskId))}</div>
          <pre class="code-block">${escapeHtml(JSON.stringify(structuredData, null, 2))}</pre>
        </div>
      `;
      return;
    }
    if (text) {
      area.innerHTML = `<div class="output-text">${escapeHtml(text)}</div>`;
      return;
    }
  }
  if (mode === 'tts' && audioBlob) {
    const url = URL.createObjectURL(audioBlob);
    area.innerHTML = `
      <div class="col" style="padding:14px; border-radius:8px; background:var(--surface-2); border:1px solid var(--border);">
        <div class="text-xs fw-600">语音合成成功（${(audioBlob.size / 1024).toFixed(1)} KB）</div>
        <audio controls autoplay src="${url}" style="width:100%;"></audio>
        <div><a href="${url}" download="tts-output.wav" class="btn btn-secondary btn-xs" style="text-decoration:none;">下载音频文件</a></div>
      </div>
    `;
    return;
  }
  if (mode === 'json' && text) {
    try {
      const parsed = JSON.parse(text);
      area.innerHTML = `<div class="col"><div><span class="tag" style="background:var(--success); color:#fff;">合法 JSON</span></div><pre class="code-block">${highlightJson(parsed)}</pre></div>`;
    } catch (_) {
      area.innerHTML = `<div class="col"><div><span class="tag" style="background:var(--warning); color:#000;">接收中 / 非完整 JSON</span></div><pre class="code-block">${escapeHtml(text)}</pre></div>`;
    }
    return;
  }

  let html = '';
  if (toolCalls && toolCalls.length > 0) {
    html += toolCalls.map(tc => {
      let argsHtml = escapeHtml(tc.function?.arguments || '');
      try { argsHtml = highlightJson(JSON.parse(tc.function.arguments)); } catch (_) {}
      return `
        <div class="col" style="padding:10px; border-radius:8px; background:var(--surface-2); border:1px solid var(--border); margin-bottom:8px;">
          <div class="row-between text-xs"><strong style="color:var(--primary);">Tool Call: ${escapeHtml(tc.function?.name || '')}</strong><span class="mono text-muted">${escapeHtml(tc.id || '')}</span></div>
          <pre class="code-block" style="margin:0;">${argsHtml}</pre>
        </div>
      `;
    }).join('');
  }
  if (text) html += `<div>${renderMarkdownLite(text)}</div>`;
  if (html) area.innerHTML = html;
}

// =========================================================================
// COMPARE & BENCHMARK
// =========================================================================
const CMP_PRESETS = {
  logic: '9.11 和 9.9 哪个大？请简明扼要地解释原因，并给出一个容易让人混淆的类似例子。',
  code: '请用 JavaScript 写一个防抖函数 debounce(fn, delay)，要求支持 immediate 参数，并简述核心原理。',
  copywriting: '请把下面这句话改写成 3 种不同风格（专业商务、轻松幽默、极简有力）的产品标语："我们的工具可以管理很多 AI API 并且测试速度。"',
  translate: '请将下面这段技术说明翻译成自然流畅的中文："Time to First Token (TTFT) measures how quickly users see the model begin responding, while Tokens Per Second (TPS) captures sustained generation throughput."'
};

function renderCompareSelector() {
  const wrap = $('#cmp-model-list');
  const chatModels = getChatCapableModels();
  wrap.innerHTML = chatModels.length
    ? chatModels.map(m => {
        const checked = state.cmpSelected.has(m.id);
        return `<label class="check-pill ${checked ? 'active' : ''}"><input type="checkbox" data-cmp-id="${escapeHtml(m.id)}" ${checked ? 'checked' : ''} /><span>${escapeHtml(m.displayName)}</span>${renderModelTypeBadgesHtml(m)}</label>`;
      }).join('')
    : '<span class="text-xs text-muted">暂无可对话模型（Embedding / Rerank / TTS 等非对话模型已自动过滤）</span>';
}

async function runComparison() {
  const selected = state.models.filter(m => state.cmpSelected.has(m.id));
  if (selected.length < 1) { toast('请至少选择 1 个模型', 'error'); return; }
  const prompt = $('#cmp-prompt').value.trim();
  if (!prompt) { toast('请输入对比问题', 'error'); return; }

  state.cmpAborts.forEach(a => a.abort());
  state.cmpAborts = [];
  $('#btn-cmp-run').classList.add('hidden');
  $('#btn-cmp-stop').classList.remove('hidden');
  $('#cmp-summary').classList.add('hidden');

  $('#cmp-grid').innerHTML = selected.map(m => `
    <div class="card col" style="min-height:240px;">
      <div class="row-between" style="padding-bottom:8px; border-bottom:1px solid var(--border);">
        <div style="min-width:0;">
          <div class="text-xs fw-600 truncate">${escapeHtml(m.displayName)}</div>
          <div class="text-xs mono text-muted truncate">${escapeHtml(m.modelName)} · ${escapeHtml(m.source || '')}</div>
        </div>
        <span id="cmp-status-${escapeHtml(m.id)}" class="tag">生成中...</span>
      </div>
      <div class="row text-xs text-muted tabular">
        <span>TTFT: <strong id="cmp-ttft-${escapeHtml(m.id)}" style="color:var(--text);">--</strong></span>
        <span>TPS: <strong id="cmp-tps-${escapeHtml(m.id)}" style="color:var(--text);">--</strong></span>
        <span>Tokens: <strong id="cmp-tok-${escapeHtml(m.id)}" style="color:var(--text);">--</strong></span>
        <span>耗时: <strong id="cmp-ms-${escapeHtml(m.id)}" style="color:var(--text);">--</strong></span>
      </div>
      <details id="cmp-think-box-${escapeHtml(m.id)}" class="think-box hidden">
        <summary style="cursor:pointer;" class="text-muted">思考过程</summary>
        <div id="cmp-think-${escapeHtml(m.id)}" class="think-content"></div>
      </details>
      <div id="cmp-out-${escapeHtml(m.id)}" class="text-xs" style="max-height:300px; overflow-y:auto; line-height:1.6;">等待响应...</div>
    </div>
  `).join('');

  const outcomes = [];
  const maxTokens = Number($('#cmp-maxtok').value) || 512;

  await Promise.all(selected.map(async (m) => {
    const ac = new AbortController();
    state.cmpAborts.push(ac);
    try {
      const res = await callModel({
        model: m,
        mode: 'chat',
        prompt,
        stream: true,
        maxTokens,
        signal: ac.signal,
        onUpdate: (u) => {
          $(`#cmp-ttft-${m.id}`).textContent = `${u.ttft}ms`;
          $(`#cmp-tps-${m.id}`).textContent = `${u.tps} t/s`;
          $(`#cmp-tok-${m.id}`).textContent = u.tokens;
          $(`#cmp-ms-${m.id}`).textContent = `${(u.totalMs / 1000).toFixed(2)}s`;
          if (u.thinking) {
            $(`#cmp-think-box-${m.id}`).classList.remove('hidden');
            $(`#cmp-think-${m.id}`).textContent = u.thinking;
          }
          $(`#cmp-out-${m.id}`).innerHTML = renderMarkdownLite(u.text);
        }
      });
      $(`#cmp-status-${m.id}`).textContent = '完成';
      $(`#cmp-status-${m.id}`).classList.add('text-success');
      outcomes.push({ model: m, ok: true, ...res });
      await apiUpdateModel(m.id, { status: 'online', lastTtft: res.ttft, lastTps: res.tps, lastChecked: Date.now(), lastError: '' });
    } catch (err) {
      $(`#cmp-status-${m.id}`).textContent = err.name === 'AbortError' ? '已停止' : '失败';
      $(`#cmp-status-${m.id}`).classList.add('text-error');
      $(`#cmp-out-${m.id}`).innerHTML = `<div class="error-box">${escapeHtml(err.message)}</div>`;
      outcomes.push({ model: m, ok: false });
    }
  }));

  renderModels();
  const okList = outcomes.filter(o => o.ok);
  if (okList.length >= 2) {
    const fastestTtft = okList.reduce((a, b) => a.ttft < b.ttft ? a : b);
    const fastestTps = okList.reduce((a, b) => a.tps > b.tps ? a : b);
    $('#cmp-summary').classList.remove('hidden');
    $('#cmp-summary').innerHTML = `
      <strong>对比小结：</strong>
      <span>首字最快：<strong class="text-success">${escapeHtml(fastestTtft.model.displayName)}</strong> (${fastestTtft.ttft} ms)</span>
      <span>吞吐最快：<strong style="color:var(--primary);">${escapeHtml(fastestTps.model.displayName)}</strong> (${fastestTps.tps} tok/s)</span>
    `;
  }
  $('#btn-cmp-run').classList.remove('hidden');
  $('#btn-cmp-stop').classList.add('hidden');
}

const BENCH_PROMPTS = {
  standard: { prompt: '请用简洁清晰的中文，分 5 点介绍计算机网络中 TCP 与 UDP 协议的主要区别，每点约 35 字。', maxTokens: 320 },
  ttft: { prompt: '请只回复“测速正常”四个字。', maxTokens: 24 },
  code: { prompt: '请用 Python 实现快速排序算法，包含注释与一个测试用例。', maxTokens: 320 }
};

function renderBenchSelector() {
  const wrap = $('#bench-model-list');
  const chatModels = getChatCapableModels();
  wrap.innerHTML = chatModels.length
    ? chatModels.map(m => {
        const checked = state.benchSelected.has(m.id);
        return `<label class="check-pill ${checked ? 'active' : ''}"><input type="checkbox" data-bench-id="${escapeHtml(m.id)}" ${checked ? 'checked' : ''} /><span>${escapeHtml(m.displayName)}</span>${renderModelTypeBadgesHtml(m)}</label>`;
      }).join('')
    : '<span class="text-xs text-muted">暂无可测速的对话模型（Embedding / Rerank / TTS 等非对话模型已自动过滤）</span>';
}

function renderBenchResults() {
  if (state.benchResults.length === 0) return;
  const sorted = [...state.benchResults].sort((a, b) => (b.tps || -1) - (a.tps || -1));
  $('#bench-tbody').innerHTML = sorted.map(r => `
    <tr>
      <td><div class="fw-600">${escapeHtml(r.model.displayName)}</div><div class="text-xs mono text-muted">${escapeHtml(r.model.modelName)}</div></td>
      <td class="text-muted">${escapeHtml(r.model.source || '')}</td>
      <td>${r.status === 'running' ? '<span class="text-warning">测速中...</span>' : r.status === 'ok' ? '<span class="text-success">成功</span>' : `<span class="text-error" title="${escapeHtml(r.error || '')}">失败</span>`}</td>
      <td class="mono tabular">${r.ttft ? r.ttft + ' ms' : '--'}</td>
      <td class="mono tabular fw-600">${r.tps ? r.tps + ' tok/s' : '--'}</td>
      <td class="mono tabular">${r.tokens || '--'}</td>
      <td class="mono tabular">${r.totalMs ? (r.totalMs / 1000).toFixed(2) + ' s' : '--'}</td>
    </tr>
  `).join('');

  const ok = state.benchResults.filter(r => r.status === 'ok');
  if (ok.length === 0) {
    $('#bench-charts-wrap').classList.add('hidden');
    return;
  }
  $('#bench-charts-wrap').classList.remove('hidden');
  const colors = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)', 'var(--chart-5)', 'var(--chart-6)'];

  const byTps = [...ok].sort((a, b) => b.tps - a.tps);
  const maxTps = Math.max(...byTps.map(r => r.tps), 1);
  $('#chart-tps').innerHTML = byTps.map((r, i) => `
    <div class="col" style="gap:4px;">
      <div class="row-between text-xs"><span class="truncate">${escapeHtml(r.model.displayName)}</span><span class="mono tabular">${r.tps} tok/s</span></div>
      <div class="bar-track"><div class="bar-fill" style="width:${Math.max(6, Math.round((r.tps / maxTps) * 100))}%; background:${colors[i % colors.length]};"></div></div>
    </div>
  `).join('');

  const byTtft = [...ok].sort((a, b) => a.ttft - b.ttft);
  const maxTtft = Math.max(...byTtft.map(r => r.ttft), 1);
  $('#chart-ttft').innerHTML = byTtft.map((r, i) => `
    <div class="col" style="gap:4px;">
      <div class="row-between text-xs"><span class="truncate">${escapeHtml(r.model.displayName)}</span><span class="mono tabular">${r.ttft} ms</span></div>
      <div class="bar-track"><div class="bar-fill" style="width:${Math.max(6, Math.round((r.ttft / maxTtft) * 100))}%; background:${colors[i % colors.length]};"></div></div>
    </div>
  `).join('');
}

async function runBenchmark() {
  const selected = state.models.filter(m => state.benchSelected.has(m.id));
  if (selected.length === 0) { toast('请先选择要测速的模型', 'error'); return; }
  const preset = BENCH_PROMPTS[$('#bench-preset').value] || BENCH_PROMPTS.standard;
  const rounds = Number($('#bench-rounds').value) || 1;
  const mode = $('#bench-mode').value;

  state.benchAborts.forEach(a => a.abort());
  state.benchAborts = [];
  state.benchResults = selected.map(m => ({ model: m, status: 'running', ttft: 0, tps: 0, tokens: 0, totalMs: 0, error: '' }));

  $('#btn-bench-run').classList.add('hidden');
  $('#btn-bench-stop').classList.remove('hidden');
  $('#bench-progress').textContent = `正在测试 0 / ${selected.length}...`;
  renderBenchResults();

  let doneCount = 0;
  const testOne = async (row) => {
    const ac = new AbortController();
    state.benchAborts.push(ac);
    let sumTtft = 0, sumTps = 0, sumTok = 0, sumMs = 0;
    try {
      for (let r = 0; r < rounds; r++) {
        const res = await callModel({ model: row.model, mode: 'chat', prompt: preset.prompt, stream: true, maxTokens: preset.maxTokens, temperature: 0.3, signal: ac.signal });
        sumTtft += res.ttft; sumTps += res.tps; sumTok += res.tokens; sumMs += res.totalMs;
      }
      row.status = 'ok';
      row.ttft = Math.round(sumTtft / rounds);
      row.tps = +(sumTps / rounds).toFixed(1);
      row.tokens = Math.round(sumTok / rounds);
      row.totalMs = Math.round(sumMs / rounds);
      await apiUpdateModel(row.model.id, { status: 'online', lastTtft: row.ttft, lastTps: row.tps, lastChecked: Date.now(), lastError: '' });
    } catch (err) {
      row.status = 'error';
      row.error = err.message;
      if (err.name !== 'AbortError') {
        await apiUpdateModel(row.model.id, { status: 'error', lastError: err.message, lastChecked: Date.now() });
      }
    }
    doneCount++;
    $('#bench-progress').textContent = `已完成 ${doneCount} / ${selected.length}`;
    renderBenchResults();
  };

  if (mode === 'parallel') await Promise.all(state.benchResults.map(testOne));
  else {
    for (const row of state.benchResults) {
      if (state.benchAborts.some(a => a.signal.aborted)) break;
      await testOne(row);
    }
  }

  renderModels();
  $('#btn-bench-run').classList.remove('hidden');
  $('#btn-bench-stop').classList.add('hidden');
  toast('速度基准测试完成，已自动保存', 'success');
}

// =========================================================================
// MODAL, THEME & EVENTS
// =========================================================================
function renderProviderSelectOptions(selectedId = null) {
  const sel = $('#f-providerId');
  if (!sel) return;
  const cur = selectedId !== null ? selectedId : sel.value;
  sel.innerHTML = '<option value="">独立配置（不绑定服务商，手动填写 URL 与 Key）</option>' +
    state.providers.map(p => {
      const protoLabel = PROTOCOL_LABELS[resolveProtocol(p.protocol, p.baseUrl)] || 'OpenAI 兼容';
      return `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} [${escapeHtml(protoLabel)}] — ${escapeHtml(p.baseUrl || '')}</option>`;
    }).join('');
  if (cur && state.providers.some(p => p.id === cur)) {
    sel.value = cur;
  } else {
    sel.value = '';
  }
}

function getModalCustomEndpoints() {
  return sanitizeEndpointsMap({
    tts: ($('#f-ep-tts')?.value || '').trim(),
    stt: ($('#f-ep-stt')?.value || '').trim(),
    chat: ($('#f-ep-chat')?.value || '').trim(),
    embedding: ($('#f-ep-embedding')?.value || '').trim()
  });
}

function setModalCustomEndpoints(endpoints) {
  const ep = sanitizeEndpointsMap(endpoints);
  if ($('#f-ep-tts')) $('#f-ep-tts').value = ep.tts || '';
  if ($('#f-ep-stt')) $('#f-ep-stt').value = ep.stt || '';
  if ($('#f-ep-chat')) $('#f-ep-chat').value = ep.chat || '';
  if ($('#f-ep-embedding')) $('#f-ep-embedding').value = ep.embedding || '';
  if ($('#f-endpoints-details')) {
    $('#f-endpoints-details').open = Object.keys(ep).length > 0;
  }
}

// 获取模型弹窗当前生效的连接信息（绑定服务商时自动继承，否则取表单手填值）
function getModalEffectiveConnection() {
  const providerId = $('#f-providerId')?.value || '';
  const prov = providerId ? state.providers.find(p => p.id === providerId) : null;
  const modelEndpoints = getModalCustomEndpoints();
  if (prov) {
    return {
      provider: prov,
      providerId: prov.id,
      baseUrl: prov.baseUrl || '',
      apiKey: prov.apiKey || '',
      protocol: resolveProtocol(prov.protocol, prov.baseUrl),
      useProxy: Boolean(prov.useProxy),
      endpoints: { ...sanitizeEndpointsMap(prov.endpoints), ...modelEndpoints }
    };
  }
  const baseUrl = ($('#f-baseUrl')?.value || '').trim();
  return {
    provider: null,
    providerId: '',
    baseUrl,
    apiKey: ($('#f-apiKey')?.value || '').trim(),
    protocol: resolveProtocol($('#f-protocol')?.value || '', baseUrl),
    useProxy: Boolean($('#f-useProxy')?.checked),
    endpoints: modelEndpoints
  };
}

function syncModelModalProviderFields() {
  const providerId = $('#f-providerId')?.value || '';
  const prov = providerId ? state.providers.find(p => p.id === providerId) : null;
  const standaloneBox = $('#f-standalone-fields');
  const inheritedBox = $('#f-provider-inherited-box');
  const proxyRow = $('#f-proxy-row');
  if (standaloneBox) standaloneBox.classList.toggle('hidden', Boolean(prov));
  if (proxyRow) proxyRow.classList.toggle('hidden', Boolean(prov));
  if ($('#f-baseUrl')) $('#f-baseUrl').required = !prov;
  if ($('#f-apiKey')) $('#f-apiKey').required = !prov;

  if (inheritedBox) {
    if (prov) {
      const protoLabel = PROTOCOL_LABELS[resolveProtocol(prov.protocol, prov.baseUrl)] || 'OpenAI 兼容';
      inheritedBox.innerHTML = `已继承服务商 <strong>${escapeHtml(prov.name)}</strong>（协议：<strong>${escapeHtml(protoLabel)}</strong> · Base URL: <code>${escapeHtml(prov.baseUrl || '--')}</code> · ${prov.useProxy ? '走系统代理' : '直连'}）。只需填写显示名、Model ID 与能力类型即可。`;
      inheritedBox.classList.remove('hidden');
    } else {
      inheritedBox.innerHTML = '';
      inheritedBox.classList.add('hidden');
    }
  }
  updateModalUrlPreview();
  checkModalDuplicateHint();
}

function updateModalUrlPreview() {
  const conn = getModalEffectiveConnection();
  const raw = conn.baseUrl.trim();
  const types = getModalSelectedModelTypes();
  if (!raw) {
    $('#f-url-preview').textContent = '--';
    return;
  }
  const opts = { protocol: conn.protocol, endpoints: conn.endpoints };
  if (types.length <= 1) {
    const meta = getModelTypeMeta(types[0]);
    $('#f-url-preview').textContent = buildEndpointPreviewUrl(raw, meta.endpoint, { ...opts, capability: types[0] });
    return;
  }
  const lines = types.map(t => {
    const meta = getModelTypeMeta(t);
    return `[${meta.label}] ${buildEndpointPreviewUrl(raw, meta.endpoint, { ...opts, capability: t })}`;
  });
  $('#f-url-preview').textContent = lines.join('  |  ');
}

function setModalTestStatus(text, level = '') {
  const el = $('#modal-test-result');
  if (!text) {
    el.textContent = '';
    el.className = 'modal-test-result hidden';
    return;
  }
  el.textContent = text;
  el.className = `modal-test-result${level ? ' is-' + level : ''}`;
}

async function refreshSystemProxyHint() {
  const hint = $('#f-proxy-hint');
  if (!hint) return;
  try {
    const res = await fetch('/api/health');
    if (!res.ok) return;
    const data = await res.json();
    if (data.systemProxy) {
      hint.textContent = `当前系统代理: ${data.systemProxy}`;
      hint.className = 'text-xs mono text-success';
    } else {
      hint.textContent = '当前未开启系统代理';
      hint.className = 'text-xs mono text-muted';
    }
  } catch (_) {
    hint.textContent = '';
  }
}

function checkModalDuplicateHint() {
  const el = $('#modal-dup-hint');
  if (!el) return { exact: null, sameEndpoint: null };
  const excludeId = $('#f-id')?.value || '';
  const conn = getModalEffectiveConnection();
  const candidate = {
    modelName: $('#f-modelName')?.value || '',
    baseUrl: conn.baseUrl || '',
    apiKey: conn.apiKey || ''
  };
  const { exact, sameEndpoint } = findDuplicateInModels(candidate, excludeId);
  if (exact) {
    el.textContent = `⚠ 检测到完全重复：与已有模型「${exact.displayName}」的 URL、模型 ID 和 API Key 完全一致（无法重复保存）`;
    el.className = 'modal-test-result is-error';
  } else if (sameEndpoint) {
    el.textContent = `提示：库中已存在同地址、同模型 ID 的配置「${sameEndpoint.displayName}」（API Key 不同，如为主备 Key 可继续保存）`;
    el.className = 'modal-test-result is-warning';
  } else {
    el.textContent = '';
    el.className = 'modal-test-result hidden';
  }
  return { exact, sameEndpoint };
}

let afterProviderSavedCallback = null;

function openProviderModal(provider = null, onSaved = null) {
  afterProviderSavedCallback = onSaved;
  $('#provider-modal-title').textContent = provider ? '编辑服务商 (Provider)' : '添加服务商 (Provider)';
  $('#pf-id').value = provider ? provider.id : '';
  $('#pf-name').value = provider ? (provider.name || '') : '';
  $('#pf-protocol').value = provider ? resolveProtocol(provider.protocol, provider.baseUrl) : 'openai';
  $('#pf-baseUrl').value = provider ? (provider.baseUrl || '') : 'https://api.openai.com/v1';
  $('#pf-apiKey').value = provider ? (provider.apiKey || '') : '';
  $('#pf-sourceUrl').value = provider ? (provider.sourceUrl || '') : '';
  $('#pf-quota').value = provider ? (provider.quota || '') : '';
  $('#pf-expiresAt').value = provider ? (provider.expiresAt || '') : '';
  $('#pf-notes').value = provider ? (provider.notes || '') : '';
  $('#pf-useProxy').checked = Boolean(provider?.useProxy);
  const ep = sanitizeEndpointsMap(provider?.endpoints);
  $('#pf-ep-tts').value = ep.tts || '';
  $('#pf-ep-stt').value = ep.stt || '';
  $('#pf-ep-chat').value = ep.chat || '';
  $('#pf-ep-embedding').value = ep.embedding || '';
  if ($('#pf-endpoints-details')) $('#pf-endpoints-details').open = Object.keys(ep).length > 0;
  $('#provider-modal').classList.remove('hidden');
  setTimeout(() => $('#pf-name')?.focus(), 30);
}

function closeProviderModal() {
  afterProviderSavedCallback = null;
  $('#provider-modal')?.classList.add('hidden');
}

function openModal(model = null, presetProviderId = '') {
  $('#modal-title').textContent = model ? '编辑模型配置' : '添加模型配置';
  $('#f-id').value = model ? model.id : '';
  renderProviderSelectOptions(model ? (model.providerId || '') : presetProviderId);
  $('#f-displayName').value = model ? model.displayName : '';
  setModalSelectedModelTypes(model ? getModelTypes(model) : ['chat']);
  $('#f-modelName').value = model ? model.modelName : '';
  if ($('#f-protocol')) $('#f-protocol').value = model ? resolveProtocol(model.protocol, model.baseUrl) : 'openai';
  $('#f-baseUrl').value = model ? model.baseUrl : 'https://api.openai.com/v1';
  $('#f-apiKey').value = model ? model.apiKey : '';
  $('#f-source').value = model ? (model.source || '') : '';
  if ($('#f-sourceUrl')) $('#f-sourceUrl').value = model ? (model.sourceUrl || '') : '';
  $('#f-quota').value = model ? (model.quota || '') : '';
  if ($('#f-createdAt')) $('#f-createdAt').value = model ? (model.createdAt || getTodayDateStr()) : getTodayDateStr();
  if ($('#f-expiresAt')) $('#f-expiresAt').value = model ? (model.expiresAt || '') : '';
  $('#f-notes').value = model ? (model.notes || '') : '';
  if ($('#f-thinkingControl')) $('#f-thinkingControl').value = model?.thinkingControl || 'auto';
  $('#f-useProxy').checked = Boolean(model?.useProxy);
  $('#f-isDemo').checked = Boolean(model?.isDemo);
  // 编辑绑定了服务商的模型时，仅回显模型级自定义覆盖（不重复填服务商默认值）
  const prov = model?.providerId ? state.providers.find(p => p.id === model.providerId) : null;
  const provEp = sanitizeEndpointsMap(prov?.endpoints);
  const modelOwnEp = {};
  for (const [k, v] of Object.entries(sanitizeEndpointsMap(model?.endpoints))) {
    if (!prov || provEp[k] !== v) modelOwnEp[k] = v;
  }
  setModalCustomEndpoints(modelOwnEp);
  if ($('#f-optional-details')) $('#f-optional-details').open = false;
  setModalTestStatus('');
  syncModelModalProviderFields();
  refreshSystemProxyHint();
  $('#model-modal').classList.remove('hidden');
}

let modalTestController = null;

function abortModalTest() {
  if (modalTestController) {
    modalTestController.abort();
    modalTestController = null;
  }
}

function closeModal() {
  abortModalTest();
  $('#model-modal').classList.add('hidden');
}

function switchTab(tab) {
  state.activeTab = tab;
  $$('#main-nav .tab-btn').forEach(btn => btn.dataset.active = String(btn.dataset.tab === tab));
  ['models', 'parser', 'playground', 'compare', 'benchmark'].forEach(t => {
    $(`#view-${t}`).classList.toggle('hidden', t !== tab);
  });
  updateFloatingShareBar();
}

function initTheme() {
  const saved = localStorage.getItem('omnidesk_theme') || localStorage.getItem('modelhub_theme');
  const preferDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.theme = saved || (preferDark ? 'dark' : 'light');
  $('#btn-theme').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('omnidesk_theme', next);
  });
}

function bindEvents() {
  $('#main-nav').addEventListener('click', (e) => {
    const btn = e.target.closest('.tab-btn');
    if (btn) switchTab(btn.dataset.tab);
  });

  $('#search-models').addEventListener('input', renderModels);
  $('#filter-type')?.addEventListener('change', renderModels);
  $('#filter-status').addEventListener('change', renderModels);
  $('#filter-source').addEventListener('change', renderModels);
  $('#btn-privacy-mask')?.addEventListener('click', () => {
    if (window.__vaultStatus?.enabled) {
      if (window.__vaultStatus.unlocked) {
        if (typeof window.lockVaultNow === 'function') window.lockVaultNow(false);
      } else {
        if (typeof window.openVaultUnlockModal === 'function') window.openVaultUnlockModal();
      }
      return;
    }
    setPrivacyMasked(!privacyState.masked);
  });

  // 监听金库锁定/解锁状态变化：立即重新向后端拉取脱敏或解密后的模型数据并重绘 DOM
  window.addEventListener('omnidesk:vault-changed', async (e) => {
    const v = e.detail || {};
    if (v.enabled && !v.unlocked) {
      // 仅在编辑已有记录（可能含旧明文 Key）时关闭弹窗；新建时保留已填表单不丢失
      if ($('#f-id')?.value) closeModal();
      if ($('#pf-id')?.value) closeProviderModal();
      closeShareModal();
    }
    try {
      await apiFetchModels();
      renderAllSelectors();
      renderModels();
    } catch (_) {}
  });

  // 切换「按服务商分组」与「平铺卡片」视图
  $('#btn-toggle-group-view')?.addEventListener('click', () => {
    state.groupByProvider = !state.groupByProvider;
    localStorage.setItem('omnidesk_group_by_provider', String(state.groupByProvider));
    renderModels();
  });

  // 关闭所有下拉菜单（工具栏「更多」与卡片「⋯」）
  const closeAllDropdownMenus = (exceptEl = null) => {
    $$('.dropdown-menu').forEach(menu => {
      if (menu !== exceptEl) menu.classList.add('hidden');
    });
  };
  $('#btn-models-more')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('#models-more-menu');
    if (!menu) return;
    const willOpen = menu.classList.contains('hidden');
    closeAllDropdownMenus(menu);
    menu.classList.toggle('hidden', !willOpen);
  });
  $('#models-more-menu')?.addEventListener('click', () => {
    closeAllDropdownMenus();
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.dropdown-wrap')) {
      closeAllDropdownMenus();
    }
  });

  // 服务商管理弹窗事件
  $('#btn-add-provider')?.addEventListener('click', () => openProviderModal(null));
  $('#btn-close-provider-modal')?.addEventListener('click', closeProviderModal);
  $('#btn-cancel-provider-modal')?.addEventListener('click', closeProviderModal);
  $('#pf-protocol')?.addEventListener('change', (e) => {
    const val = e.target.value;
    const baseInput = $('#pf-baseUrl');
    if (val === 'fish-audio' && (!baseInput.value.trim() || baseInput.value.includes('api.openai.com'))) {
      baseInput.value = 'https://api.fish.audio/v1';
    }
  });
  $('#provider-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const pid = $('#pf-id').value;
    const baseUrl = normalizeBaseUrl($('#pf-baseUrl').value.trim());
    const payload = {
      name: $('#pf-name').value.trim(),
      protocol: $('#pf-protocol').value || 'openai',
      baseUrl,
      apiKey: $('#pf-apiKey').value.trim(),
      sourceUrl: ($('#pf-sourceUrl').value || '').trim() ? normalizeBaseUrl($('#pf-sourceUrl').value.trim()) : '',
      quota: $('#pf-quota').value.trim() || '未填写',
      expiresAt: ($('#pf-expiresAt').value || '').trim(),
      notes: $('#pf-notes').value.trim(),
      useProxy: $('#pf-useProxy').checked,
      endpoints: sanitizeEndpointsMap({
        tts: ($('#pf-ep-tts').value || '').trim(),
        stt: ($('#pf-ep-stt').value || '').trim(),
        chat: ($('#pf-ep-chat').value || '').trim(),
        embedding: ($('#pf-ep-embedding').value || '').trim()
      })
    };
    try {
      let saved;
      if (pid) {
        saved = await apiUpdateProvider(pid, payload);
        toast('服务商配置已更新，旗下模型已实时同步', 'success');
      } else {
        saved = await apiCreateProvider(payload);
        toast('服务商已保存，可直接在其下添加多个模型', 'success');
      }
      renderAllSelectors();
      renderModels();
      const cb = afterProviderSavedCallback;
      closeProviderModal();
      if (typeof cb === 'function' && saved) cb(saved);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // 全卡片点击快速选中/取消选中（忽略按钮点击和拖选文字），配合底部悬浮栏
  const toggleSelectAllVisible = () => {
    if (!state.shareSelected) state.shareSelected = new Set();
    const visibleCards = $$('#providers-view article[data-card-id], #models-grid article[data-card-id]');
    const visibleIds = visibleCards.map(el => el.dataset.cardId);
    const allSelected = visibleIds.length > 0 && visibleIds.every(id => state.shareSelected.has(id));
    if (allSelected) {
      visibleIds.forEach(id => state.shareSelected.delete(id));
    } else {
      visibleIds.forEach(id => state.shareSelected.add(id));
    }
    renderModels();
  };

  $('#btn-select-all-models')?.addEventListener('click', toggleSelectAllVisible);
  $('#btn-float-select-all')?.addEventListener('click', toggleSelectAllVisible);
  $('#btn-float-clear')?.addEventListener('click', () => {
    if (state.shareSelected) state.shareSelected.clear();
    renderModels();
  });
  $('#btn-float-share')?.addEventListener('click', openShareModal);
  $('#btn-share-selected')?.addEventListener('click', openShareModal);
  $('#btn-check-duplicates')?.addEventListener('click', openDuplicateModal);
  $('#btn-close-dup')?.addEventListener('click', closeDuplicateModal);
  $('#btn-dup-ok')?.addEventListener('click', closeDuplicateModal);
  $('#dup-list')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-dup-del]');
    if (!btn) return;
    const delId = btn.dataset.dupDel;
    try {
      await apiDeleteModel(delId);
      state.cmpSelected.delete(delId);
      state.benchSelected.delete(delId);
      if (state.shareSelected) state.shareSelected.delete(delId);
      renderAllSelectors();
      renderModels();
      renderDuplicateModal();
      toast('已删除该条配置');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('#btn-dup-auto-clean')?.addEventListener('click', async () => {
    const { exactGroups } = scanAllDuplicates();
    const toDelete = [];
    exactGroups.forEach(g => {
      g.slice(1).forEach(m => toDelete.push(m.id));
    });
    if (!toDelete.length) return;
    try {
      for (const id of toDelete) {
        await apiDeleteModel(id);
        state.cmpSelected.delete(id);
        state.benchSelected.delete(id);
        if (state.shareSelected) state.shareSelected.delete(id);
      }
      renderAllSelectors();
      renderModels();
      renderDuplicateModal();
      toast(`已清理 ${toDelete.length} 条完全重复的模型配置`, 'success');
    } catch (err) {
      toast('清理失败：' + err.message, 'error');
    }
  });
  $('#btn-close-share')?.addEventListener('click', closeShareModal);
  $('#share-include-key')?.addEventListener('change', () => {
    const { text } = buildShareJsonText();
    $('#share-json-output').value = text;
  });
  $('#btn-share-copy')?.addEventListener('click', () => {
    copyText($('#share-json-output').value, '分享 JSON 配置');
  });
  $('#btn-share-download')?.addEventListener('click', () => {
    const text = $('#share-json-output').value;
    const blob = new Blob([text], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `omnidesk-share-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    toast('已下载分享 JSON 文件', 'success');
  });

  $('#btn-add-model').addEventListener('click', () => openModal());
  $('#btn-goto-parser').addEventListener('click', () => switchTab('parser'));

  $('#btn-check-all').addEventListener('click', async () => {
    if (state.models.length === 0) return;
    toast(`开始检测全部 ${state.models.length} 个模型...`);
    await Promise.all(state.models.map(m => pingSingleModel(m.id)));
    toast('全部模型测活完成', 'success');
  });

  $('#btn-export-json').addEventListener('click', () => {
    if (window.__vaultStatus?.enabled && !window.__vaultStatus?.unlocked) {
      toast('金库已锁定，请先解锁后再导出 JSON 备份', 'warning');
      if (typeof window.openVaultUnlockModal === 'function') window.openVaultUnlockModal();
      return;
    }
    const blob = new Blob([JSON.stringify(state.models, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `omnidesk-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    toast('已导出 JSON 备份', 'success');
  });

  $('#input-import-json').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const arr = JSON.parse(await file.text());
      if (!Array.isArray(arr)) throw new Error('JSON 必须是数组');
      const { created, skipped } = await apiCreateModels({ models: arr });
      renderAllSelectors();
      renderModels();
      const skipMsg = skipped.length ? `，自动跳过 ${skipped.length} 条重复` : '';
      toast(`成功导入 ${created.length} 条配置到本地库${skipMsg}`, 'success');
    } catch (err) {
      toast('导入失败：' + err.message, 'error');
    }
    e.target.value = '';
  });

  const revealedKeys = new Set();
  const handleModelCardContainerClick = async (e) => {
    // 优先处理服务商分组头部按钮
    const provBtn = e.target.closest('button[data-provider-action]');
    if (provBtn) {
      const pAction = provBtn.dataset.providerAction;
      const pid = provBtn.dataset.providerId;
      const prov = state.providers.find(p => p.id === pid);
      if (!prov) return;
      if (pAction === 'add-model') {
        openModal(null, prov.id);
      } else if (pAction === 'edit') {
        if (window.__vaultStatus?.enabled && !window.__vaultStatus?.unlocked && typeof window.requestVaultUnlock === 'function') {
          const ok = await window.requestVaultUnlock('编辑服务商需要先解锁加密金库以读取明文配置');
          if (!ok) return;
          await apiFetchModels();
          const freshProv = state.providers.find(p => p.id === pid);
          if (freshProv) openProviderModal(freshProv);
          return;
        }
        openProviderModal(prov);
      } else if (pAction === 'delete') {
        const count = state.models.filter(m => m.providerId === pid).length;
        const msg = count > 0
          ? `确定删除服务商「${prov.name}」吗？\n其下 ${count} 个模型不会被删除，而是自动保留当前配置转为「独立配置模型」。`
          : `确定删除服务商「${prov.name}」吗？`;
        if (!confirm(msg)) return;
        try {
          await apiDeleteProvider(pid, false);
          renderAllSelectors();
          renderModels();
          toast('服务商已删除', 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
      }
      return;
    }

    // 点击来源外链时正常新窗口打开，不触发卡片多选
    if (e.target.closest('a[href]')) return;
    const btn = e.target.closest('[data-action]');
    if (!btn) {
      // 点击卡片任意非按钮空白处：直接快速选中/取消选中（若正在划选文字则不触发）
      const card = e.target.closest('article[data-card-id]');
      if (!card) return;
      if (window.getSelection && window.getSelection().toString().trim()) return;
      if (!state.shareSelected) state.shareSelected = new Set();
      const cardId = card.dataset.cardId;
      if (state.shareSelected.has(cardId)) state.shareSelected.delete(cardId);
      else state.shareSelected.add(cardId);
      renderModels();
      return;
    }
    const { action, id } = btn.dataset;
    if (action === 'toggle-card-menu') {
      e.stopPropagation();
      const menu = btn.parentElement?.querySelector(`[data-card-menu="${CSS.escape(id)}"]`);
      if (!menu) return;
      const willOpen = menu.classList.contains('hidden');
      closeAllDropdownMenus(menu);
      menu.classList.toggle('hidden', !willOpen);
      return;
    }
    closeAllDropdownMenus();
    const model = state.models.find(m => m.id === id);
    if (!model) return;

    if (action === 'copy-model') {
      copyText(model.modelName, '模型名');
    } else if (action === 'copy-url') {
      copyText(model.baseUrl, 'Base URL');
    } else if (action === 'copy-key') {
      copyText(model.apiKey, 'API Key');
    } else if (action === 'copy-all') {
      const text = `显示名: ${model.displayName}\n来源: ${model.source}\n模型: ${model.modelName}\nURL: ${model.baseUrl}\nKEY: ${model.apiKey}\n额度: ${model.quota}`;
      copyText(text, '完整配置');
    } else if (action === 'copy-env') {
      const envText = `OPENAI_BASE_URL=${model.baseUrl}\nOPENAI_API_KEY=${model.apiKey}\nMODEL=${model.modelName}`;
      copyText(envText, '.env 配置');
    } else if (action === 'toggle-key') {
      const el = document.querySelector(`[data-key-display="${id}"]`);
      if (el) {
        if (revealedKeys.has(id)) {
          revealedKeys.delete(id);
          el.textContent = maskKey(model.apiKey);
        } else {
          revealedKeys.add(id);
          el.textContent = model.apiKey;
        }
      }
    } else if (action === 'ping') {
      pingSingleModel(id);
    } else if (action === 'test') {
      $('#pg-model').value = id;
      syncPlaygroundModesForSelectedModel();
      updatePlaygroundMode(getModelTypeMeta(getModelTypes(model)[0]).pgMode);
      switchTab('playground');
    } else if (action === 'edit') {
      if (window.__vaultStatus?.enabled && !window.__vaultStatus?.unlocked && typeof window.requestVaultUnlock === 'function') {
        const ok = await window.requestVaultUnlock('编辑模型配置需要先解锁加密金库以读取明文');
        if (!ok) return;
        await apiFetchModels();
        const freshModel = state.models.find(m => m.id === id);
        if (freshModel) openModal(freshModel);
        return;
      }
      openModal(model);
    } else if (action === 'delete') {
      await apiDeleteModel(id);
      state.cmpSelected.delete(id);
      state.benchSelected.delete(id);
      if (state.shareSelected) state.shareSelected.delete(id);
      renderAllSelectors();
      renderModels();
      toast('已从本地库删除');
    }
  };
  $('#models-grid').addEventListener('click', handleModelCardContainerClick);
  $('#providers-view')?.addEventListener('click', handleModelCardContainerClick);

  // Modal：仅通过关闭按钮、取消按钮或保存成功关闭，禁止点击外部遮罩误关导致输入丢失
  $('#btn-close-modal').addEventListener('click', closeModal);
  $('#btn-cancel-modal').addEventListener('click', closeModal);
  $('#f-providerId')?.addEventListener('change', syncModelModalProviderFields);
  $('#btn-quick-add-provider')?.addEventListener('click', () => {
    openProviderModal(null, (createdProv) => {
      renderProviderSelectOptions(createdProv.id);
      syncModelModalProviderFields();
    });
  });
  $('#f-protocol')?.addEventListener('change', updateModalUrlPreview);
  ['#f-ep-tts', '#f-ep-stt', '#f-ep-chat', '#f-ep-embedding'].forEach(sel => {
    $(sel)?.addEventListener('input', updateModalUrlPreview);
  });
  $('#f-baseUrl').addEventListener('input', () => { updateModalUrlPreview(); checkModalDuplicateHint(); });
  $('#f-modelName').addEventListener('input', checkModalDuplicateHint);
  $('#f-apiKey').addEventListener('input', checkModalDuplicateHint);
  $('#f-modelTypes')?.addEventListener('change', (e) => {
    const checked = $$('#f-modelTypes input[type="checkbox"]:checked');
    if (checked.length === 0 && e.target?.type === 'checkbox') {
      e.target.checked = true;
      toast('请至少保留 1 种模型类型', 'warning');
    }
    updateModalUrlPreview();
  });

  $('#btn-modal-test').addEventListener('click', async () => {
    const btn = $('#btn-modal-test');
    if (modalTestController) {
      abortModalTest();
      setModalTestStatus('已取消连通性测试', 'warning');
      return;
    }

    const conn = getModalEffectiveConnection();
    const modelTypes = getModalSelectedModelTypes();
    const modelType = modelTypes[0];
    const tempModel = {
      id: '', // 测试时强制使用当前表单输入的 URL、类型和 Key，避免混用旧配置
      providerId: conn.providerId,
      protocol: conn.protocol,
      endpoints: conn.endpoints,
      displayName: $('#f-displayName').value.trim() || '测试模型',
      modelType,
      modelTypes,
      modelName: $('#f-modelName').value.trim(),
      baseUrl: normalizeBaseUrl(conn.baseUrl),
      apiKey: conn.apiKey,
      useProxy: conn.useProxy,
      isDemo: $('#f-isDemo').checked
    };
    if (!tempModel.modelName || !tempModel.baseUrl) {
      setModalTestStatus('请先填写「模型名字 (Model ID)」和「API Base URL」', 'error');
      return;
    }
    const previewUrl = buildEndpointPreviewUrl(tempModel.baseUrl, getModelTypeMeta(modelType).endpoint, {
      capability: modelType,
      protocol: tempModel.protocol,
      endpoints: tempModel.endpoints
    });
    const controller = new AbortController();
    modalTestController = controller;
    let isTimeout = false;
    const timer = setTimeout(() => {
      isTimeout = true;
      controller.abort();
    }, 30000);

    btn.textContent = '取消测试';
    setModalTestStatus(`正在按「${getModelTypeMeta(modelType).label}」协议测试连通性（最多 30s）...\n请求地址: ${previewUrl}`, 'warning');
    try {
      const res = await testModelConnectivity(tempModel, controller.signal);
      const replyPreview = (modelType === 'chat' || modelType === 'vision')
        ? (res.text || res.thinking || '').replace(/\s+/g, ' ').trim().slice(0, 60)
        : '';
      const routeLabel = res.proxyUsed && res.proxyUsed !== 'direct' ? `系统代理 (${res.proxyUsed})` : '直连';
      setModalTestStatus(
        `${res.summary} · ${routeLabel}${replyPreview ? `\n回复预览: ${replyPreview}` : ''}\n请求地址: ${res.upstreamUrl || previewUrl}`,
        'success'
      );
    } catch (err) {
      if (isTimeout) {
        setModalTestStatus(`测试超时 (30s 无响应)，请检查接口地址、网络连通性或代理配置\n请求地址: ${previewUrl}`, 'error');
      } else if (err.name === 'AbortError') {
        setModalTestStatus('已取消连通性测试', 'warning');
      } else {
        setModalTestStatus(`测试失败: ${err.message || String(err)}`, 'error');
      }
    } finally {
      clearTimeout(timer);
      if (modalTestController === controller) modalTestController = null;
      btn.textContent = '测试连通性';
    }
  });

  $('#model-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    abortModalTest();
    const id = $('#f-id').value;
    const modelTypes = getModalSelectedModelTypes();
    const conn = getModalEffectiveConnection();
    const payload = {
      providerId: conn.providerId,
      protocol: conn.protocol,
      endpoints: getModalCustomEndpoints(),
      displayName: $('#f-displayName').value.trim(),
      modelType: modelTypes[0],
      modelTypes,
      modelName: $('#f-modelName').value.trim(),
      baseUrl: normalizeBaseUrl(conn.baseUrl),
      apiKey: conn.apiKey,
      source: conn.provider ? conn.provider.name : ($('#f-source').value.trim() || inferSourceFromUrl(conn.baseUrl, '')),
      sourceUrl: conn.provider ? (conn.provider.sourceUrl || '') : (($('#f-sourceUrl')?.value || '').trim() ? normalizeBaseUrl($('#f-sourceUrl').value.trim()) : ''),
      quota: $('#f-quota').value.trim() || conn.provider?.quota || '未填写',
      createdAt: ($('#f-createdAt')?.value || '').trim() || getTodayDateStr(),
      expiresAt: ($('#f-expiresAt')?.value || '').trim() || conn.provider?.expiresAt || '',
      notes: $('#f-notes').value.trim(),
      thinkingControl: $('#f-thinkingControl')?.value || 'auto',
      useProxy: conn.useProxy,
      isDemo: $('#f-isDemo').checked
    };
    const { exact } = checkModalDuplicateHint();
    if (exact) {
      toast(`保存失败：与已有模型「${exact.displayName}」完全重复`, 'error');
      return;
    }
    try {
      if (id) {
        await apiUpdateModel(id, payload);
        toast('配置已更新并写入磁盘', 'success');
      } else {
        await apiCreateModels(payload);
        toast('已保存到本地库', 'success');
      }
      renderAllSelectors();
      renderModels();
      closeModal();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // Parser
  $$('.sample-btn').forEach(btn => btn.addEventListener('click', () => {
    $('#parser-input').value = PARSER_SAMPLES[btn.dataset.sample] || '';
    $('#btn-run-parse').click();
  }));
  $('#btn-clear-parser').addEventListener('click', () => {
    $('#parser-input').value = '';
    state.parsedDrafts = [];
    renderParsedTable();
  });
  $('#btn-run-parse').addEventListener('click', () => {
    state.parsedDrafts = parseConfigText($('#parser-input').value, $('#parser-split-models').checked);
    renderParsedTable(true);
    const dupCount = state.parsedDrafts.filter(d => d.dupStatus === 'exact-db' || d.dupStatus === 'exact-batch').length;
    if (!state.parsedDrafts.length) {
      toast('未识别出有效配置', 'error');
    } else if (dupCount > 0) {
      toast(`解析出 ${state.parsedDrafts.length} 条配置，其中 ${dupCount} 条重复已自动取消勾选`, 'warning');
    } else {
      toast(`成功解析出 ${state.parsedDrafts.length} 条配置`, 'success');
    }
  });
  $('#parser-check-all').addEventListener('change', (e) => {
    state.parsedDrafts.forEach(d => d.checked = e.target.checked);
    renderParsedTable();
  });
  $('#parser-tbody').addEventListener('input', (e) => {
    const idx = Number(e.target.dataset.pidx);
    const field = e.target.dataset.pfield;
    if (Number.isNaN(idx) || !field) return;
    state.parsedDrafts[idx][field] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
  });
  $('#btn-import-parsed').addEventListener('click', async () => {
    const chosen = state.parsedDrafts.filter(d => d.checked && d.modelName);
    if (chosen.length === 0) { toast('没有勾选可导入的配置', 'error'); return; }
    const { created, skipped } = await apiCreateModels({
      models: chosen.map(d => ({
        displayName: d.displayName || d.modelName,
        modelName: d.modelName,
        baseUrl: normalizeBaseUrl(d.baseUrl),
        apiKey: d.apiKey,
        source: d.source || '文本解析',
        quota: d.quota || '未填写',
        notes: '通过本地规则解析导入',
        isDemo: false
      }))
    });
    renderAllSelectors();
    renderModels();
    const skipMsg = skipped.length ? `，自动跳过 ${skipped.length} 条重复` : '';
    toast(`已成功写入 ${created.length} 个模型到本地库${skipMsg}`, 'success');
    switchTab('models');
  });

  // Playground
  $$('.mode-pill').forEach(btn => btn.addEventListener('click', () => updatePlaygroundMode(btn.dataset.mode)));
  $('#btn-toggle-params').addEventListener('click', () => $('#pg-params-panel').classList.toggle('hidden'));
  $('#pg-temp').addEventListener('input', (e) => { $('#pg-temp-val').textContent = e.target.value; renderRequestInspector(); });
  $('#pg-topp').addEventListener('input', (e) => { $('#pg-topp-val').textContent = Number(e.target.value).toFixed(2); renderRequestInspector(); });
  $('#pg-maxtok').addEventListener('input', (e) => { $('#pg-maxtok-val').textContent = e.target.value; renderRequestInspector(); });
  $('#tts-speed').addEventListener('input', (e) => { $('#tts-speed-val').textContent = e.target.value; renderRequestInspector(); });

  // 切换测试工坊模型时，先按模型类型锁定可用测试模式，再刷新请求报文预览
  $('#pg-model')?.addEventListener('change', () => {
    syncPlaygroundModesForSelectedModel();
    renderRequestInspector(false);
  });
  // 任何请求参数变化时，实时更新下方协议检视器的请求报文预览
  ['#pg-stream', '#pg-thinking-param', '#pg-endpoint-type', '#tts-voice', '#tts-format', '#emb-encoding', '#rerank-return-docs', '#img-size', '#vid-call-mode', '#vid-ratio'].forEach(sel => {
    const el = $(sel);
    if (el) el.addEventListener('change', () => renderRequestInspector(false));
  });
  ['#pg-system', '#pg-prompt', '#pg-tools-json', '#vision-url', '#tts-reference-id', '#emb-dimensions', '#rerank-topn', '#rerank-docs', '#img-n', '#vid-duration'].forEach(sel => {
    const el = $(sel);
    if (el) el.addEventListener('input', () => renderRequestInspector(false));
  });

  // 协议检视器：可编辑 JSON 编辑器与示例库交互
  $('#insp-req-editor')?.addEventListener('input', () => {
    inspectorState.isCustomEdited = true;
    updateCustomBadge();
  });
  $('#btn-insp-format')?.addEventListener('click', () => {
    const editor = $('#insp-req-editor');
    if (!editor) return;
    try {
      const obj = JSON.parse(editor.value);
      editor.value = JSON.stringify(obj, null, 2);
      toast('JSON 已格式化', 'success');
    } catch (err) {
      toast('JSON 语法有误：' + err.message, 'error');
    }
  });
  $('#btn-insp-reset')?.addEventListener('click', () => {
    renderRequestInspector(true);
    toast('已重置为上方表单生成的参数');
  });
  $('#btn-insp-send-custom')?.addEventListener('click', () => {
    inspectorState.isCustomEdited = true;
    updateCustomBadge();
    runPlayground();
  });
  $('#btn-insp-open-save')?.addEventListener('click', () => {
    const bar = $('#insp-save-bar');
    if (!bar) return;
    bar.classList.remove('hidden');
    const model = state.models.find(m => m.id === $('#pg-model')?.value);
    const titleInput = $('#insp-ex-title');
    if (titleInput && !titleInput.value.trim()) {
      titleInput.value = `${model?.displayName || '模型'} - ${state.pgMode} 调用示例`;
    }
    titleInput?.focus();
  });
  $('#btn-insp-cancel-save')?.addEventListener('click', () => {
    $('#insp-save-bar')?.classList.add('hidden');
  });
  $('#btn-insp-confirm-save')?.addEventListener('click', async () => {
    const title = ($('#insp-ex-title')?.value || '').trim();
    const notes = ($('#insp-ex-notes')?.value || '').trim();
    if (!title) { toast('请填写示例名称', 'error'); return; }
    let payloadObj;
    try {
      payloadObj = JSON.parse($('#insp-req-editor').value);
    } catch (err) {
      toast('当前 JSON 语法有误，请修正后再保存：' + err.message, 'error');
      return;
    }
    const spec = buildPlaygroundRequestSpec();
    const model = state.models.find(m => m.id === $('#pg-model')?.value);
    try {
      await apiCreateExample({
        title,
        notes,
        mode: state.pgMode,
        endpointPath: spec.endpointPath,
        modelId: model?.id || '',
        modelDisplay: model?.displayName || '',
        url: spec.url,
        useProxy: spec.useProxy,
        payload: payloadObj
      });
      $('#insp-ex-title').value = '';
      $('#insp-ex-notes').value = '';
      $('#insp-save-bar')?.classList.add('hidden');
      renderSavedExamples();
      toast('调用示例已保存到本地磁盘', 'success');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('#insp-examples-list')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-ex-action]');
    if (!btn) return;
    const { exAction, exId } = btn.dataset;
    const ex = (state.examples || []).find(x => x.id === exId);
    if (!ex) return;
    if (exAction === 'load') {
      if (ex.modelId && state.models.some(m => m.id === ex.modelId)) {
        $('#pg-model').value = ex.modelId;
      }
      if (ex.mode) updatePlaygroundMode(ex.mode);
      $('#insp-req-editor').value = JSON.stringify(ex.payload, null, 2);
      inspectorState.isCustomEdited = true;
      updateCustomBadge();
      switchInspectorTab('request');
      toast(`已加载示例「${ex.title}」，可直接点击「按此 JSON 发送」`, 'success');
    } else if (exAction === 'curl') {
      const model = state.models.find(m => m.id === ex.modelId);
      const key = inspectorState.showFullKey ? (model?.apiKey || 'YOUR_API_KEY') : 'YOUR_API_KEY';
      const bodyJson = JSON.stringify(ex.payload, null, 2).replace(/'/g, `'\\''`);
      const curl = `curl -X POST "${ex.url}" \\\n  -H "Content-Type: application/json" \\\n  -H "Authorization: Bearer ${key}" \\\n  -d '${bodyJson}'`;
      copyText(curl, '示例 cURL');
    } else if (exAction === 'delete') {
      try {
        await apiDeleteExample(exId);
        renderSavedExamples();
        toast('已删除调用示例');
      } catch (err) {
        toast(err.message, 'error');
      }
    }
  });

  // 协议检视器 Tab 与工具按钮
  $$('.insp-tab-btn').forEach(btn => {
    btn.addEventListener('click', () => switchInspectorTab(btn.dataset.inspTab));
  });
  $('#btn-insp-toggle-key')?.addEventListener('click', () => {
    inspectorState.showFullKey = !inspectorState.showFullKey;
    $('#btn-insp-toggle-key').textContent = inspectorState.showFullKey ? '隐藏完整 Key' : '显示完整 Key';
    renderRequestInspector(false);
  });
  $('#btn-insp-copy-curl')?.addEventListener('click', () => {
    const spec = inspectorState.lastSpec || buildPlaygroundRequestSpec();
    copyText(buildCurlCommand(spec), 'cURL 命令');
  });
  $('#btn-insp-copy-body')?.addEventListener('click', () => {
    if (inspectorState.activeTab === 'request') {
      copyText($('#insp-req-editor')?.value || '', '请求 JSON Body');
    } else if (inspectorState.activeTab === 'response') {
      copyText(inspectorState.lastResponseText || '', '原始响应报文');
    } else if (inspectorState.activeTab === 'fields') {
      const combined = `【思考字段】\n${inspectorState.lastThinkingText}\n\n【正文 content 字段】\n${inspectorState.lastContentText}`;
      copyText(combined, '思考与正文拆解内容');
    } else {
      copyText(JSON.stringify(state.examples || [], null, 2), '全部调用示例 JSON');
    }
  });
  $('#pg-presets').addEventListener('click', (e) => {
    const btn = e.target.closest('.pg-preset-btn');
    if (!btn) return;
    const preset = (MODE_PRESETS[state.pgMode] || [])[Number(btn.dataset.presetIdx)];
    if (!preset) return;
    if (preset.action === 'gen-audio') $('#btn-gen-test-audio').click();
    else if (preset.prompt) $('#pg-prompt').value = preset.prompt;
  });
  $('#btn-gen-random-case').addEventListener('click', () => {
    const list = MODE_PRESETS[state.pgMode] || [];
    const pick = list[Math.floor(Math.random() * list.length)];
    if (pick?.prompt) $('#pg-prompt').value = pick.prompt;
  });
  $('#btn-gen-test-img').addEventListener('click', () => {
    state.visionBase64 = generateTestVisionImage();
    $('#vision-url').value = '';
    $('#vision-preview').src = state.visionBase64;
    $('#vision-preview-wrap').classList.remove('hidden');
  });
  $('#vision-file').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      state.visionBase64 = reader.result;
      $('#vision-url').value = '';
      $('#vision-preview').src = state.visionBase64;
      $('#vision-preview-wrap').classList.remove('hidden');
    };
    reader.readAsDataURL(file);
  });
  $('#btn-gen-test-audio').addEventListener('click', () => {
    state.sttBlob = createSampleWavBlob(1.8, 440);
    state.sttFilename = 'demo-speech-sample.wav';
    $('#stt-file-status').textContent = `已加载示例音频：${state.sttFilename} (${(state.sttBlob.size / 1024).toFixed(1)} KB)`;
    const audio = $('#stt-audio-preview');
    audio.src = URL.createObjectURL(state.sttBlob);
    audio.classList.remove('hidden');
  });
  $('#stt-file').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    state.sttBlob = file;
    state.sttFilename = file.name;
    $('#stt-file-status').textContent = `已选择音频：${file.name} (${(file.size / 1024).toFixed(1)} KB)`;
    const audio = $('#stt-audio-preview');
    audio.src = URL.createObjectURL(file);
    audio.classList.remove('hidden');
  });
  $('#btn-record-audio').addEventListener('click', async () => {
    const btn = $('#btn-record-audio');
    if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
      state.mediaRecorder.stop();
      btn.textContent = '麦克风录音';
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const chunks = [];
      const rec = new MediaRecorder(stream);
      rec.ondataavailable = (ev) => chunks.push(ev.data);
      rec.onstop = () => {
        stream.getTracks().forEach(t => t.stop());
        state.sttBlob = new Blob(chunks, { type: 'audio/webm' });
        state.sttFilename = 'recording.webm';
        $('#stt-file-status').textContent = `录音完成 (${(state.sttBlob.size / 1024).toFixed(1)} KB)`;
        const audio = $('#stt-audio-preview');
        audio.src = URL.createObjectURL(state.sttBlob);
        audio.classList.remove('hidden');
      };
      rec.start();
      state.mediaRecorder = rec;
      btn.textContent = '停止录音...';
    } catch (err) {
      toast('无法访问麦克风：' + err.message, 'error');
    }
  });
  $('#btn-reset-tools').addEventListener('click', () => { $('#pg-tools-json').value = DEFAULT_TOOLS_SCHEMA; });
  $('#btn-pg-run').addEventListener('click', runPlayground);
  $('#btn-pg-stop').addEventListener('click', () => state.pgAbort?.abort());
  $('#btn-pg-copy').addEventListener('click', () => copyText(state.pgLastText, '输出结果'));
  $('#btn-pg-raw').addEventListener('click', () => {
    const card = $('#pg-inspector-card');
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      switchInspectorTab('response');
    }
  });

  // Compare
  $('#cmp-model-list').addEventListener('change', (e) => {
    const id = e.target.dataset.cmpId;
    if (!id) return;
    if (e.target.checked) state.cmpSelected.add(id);
    else state.cmpSelected.delete(id);
    renderCompareSelector();
  });
  $('#btn-cmp-select-all').addEventListener('click', () => { getChatCapableModels().forEach(m => state.cmpSelected.add(m.id)); renderCompareSelector(); });
  $('#btn-cmp-clear-sel').addEventListener('click', () => { state.cmpSelected.clear(); renderCompareSelector(); });
  $$('.cmp-preset-btn').forEach(btn => btn.addEventListener('click', () => { $('#cmp-prompt').value = CMP_PRESETS[btn.dataset.cmpPreset] || ''; }));
  $('#btn-cmp-run').addEventListener('click', runComparison);
  $('#btn-cmp-stop').addEventListener('click', () => state.cmpAborts.forEach(a => a.abort()));

  // Benchmark
  $('#bench-model-list').addEventListener('change', (e) => {
    const id = e.target.dataset.benchId;
    if (!id) return;
    if (e.target.checked) state.benchSelected.add(id);
    else state.benchSelected.delete(id);
    renderBenchSelector();
  });
  $('#btn-bench-toggle-all').addEventListener('click', () => {
    const chatModels = getChatCapableModels();
    if (state.benchSelected.size === chatModels.length) state.benchSelected.clear();
    else chatModels.forEach(m => state.benchSelected.add(m.id));
    renderBenchSelector();
  });
  $('#btn-bench-run').addEventListener('click', runBenchmark);
  $('#btn-bench-stop').addEventListener('click', () => state.benchAborts.forEach(a => a.abort()));
}

/**
 * 为主页面所有新增/编辑弹窗统一启用自由拖动调整大小，并自动记忆各自尺寸
 */
function initResizableModals() {
  const skipIds = new Set(['memo-lightbox', 'vault-unlock-modal', 'rem-ack-modal']);
  const cards = $$('.modal-backdrop > .modal-card, .modal-backdrop > .modal');
  cards.forEach((card) => {
    const backdrop = card.closest('.modal-backdrop');
    const modalId = backdrop?.id || '';
    if (!modalId || skipIds.has(modalId)) return;

    // 将行内 max-width 转为初始 width，解除放大时的最大宽度锁死限制
    const inlineMaxW = card.style.maxWidth;
    if (inlineMaxW && /^\d+px$/i.test(inlineMaxW.trim())) {
      card.style.width = `min(${inlineMaxW.trim()}, 92vw)`;
      card.style.maxWidth = '96vw';
    }
    card.style.maxHeight = '94vh';
    card.style.resize = 'both';
    card.style.overflow = 'auto';

    // 恢复上次拖动保存的尺寸
    const storageKey = `omnidesk_modal_size_${modalId}`;
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || 'null');
      if (saved && saved.w >= 360 && saved.h >= 220) {
        card.style.width = `${Math.min(saved.w, Math.floor(window.innerWidth * 0.96))}px`;
        card.style.height = `${Math.min(saved.h, Math.floor(window.innerHeight * 0.94))}px`;
      }
    } catch (_) {}

    if (typeof ResizeObserver !== 'undefined') {
      let timer = null;
      const ro = new ResizeObserver(() => {
        if (backdrop.classList.contains('hidden')) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          const rect = card.getBoundingClientRect();
          if (rect.width >= 360 && rect.height >= 220) {
            localStorage.setItem(storageKey, JSON.stringify({ w: Math.round(rect.width), h: Math.round(rect.height) }));
          }
        }, 250);
      });
      ro.observe(card);
    }
  });
}

/**
 * 1.0 全能主工作台全局交互式引导（首次访问自动弹出，可跳过，随时点侧边栏「新手引导」重学）
 */
function startMainWorkbenchTour(force = false) {
  if (!window.OmniTour) return;
  window.OmniTour.start({
    id: 'main_workbench_v3',
    title: '🚀 OmniDesk 工作台引导',
    force,
    steps: [
      {
        selector: '#sidebar-nav',
        title: '1. 一站式个人数字与实物资产工作台',
        content:
          '左侧汇集了 <strong>主页仪表盘、AI 模型管理与测速、VPN 订阅、软件账单、物品高清展台、随手记 (Memos)、定时提醒、全能学习中心</strong>，所有数据纯本地存储，完全私密。'
      },
      {
        selector: '#nav-enter-ai-workbench',
        title: '2. 进入沉浸式 AI 工作台 3.0',
        content:
          '点击这里直达 <strong>多模态对话、2.0 小助手灵魂与长期记忆、MCP 工具、邮箱自动化</strong> 以及全新 <strong>⚡ 3.0 卡片式工作流引擎</strong>（进入后同样有专属交互教学）。'
      },
      {
        selector: '#sidebar-nav [data-module="settings"]',
        title: '3. 加密金库 + WebDAV 跨机全量同步',
        content:
          '在 <strong>配置管理</strong> 中可开启 <code>AES-256-GCM</code> 敏感字段加密金库，并配置 <strong>WebDAV 云端同步</strong>（已覆盖 1.0 资产 + 2.0/3.0 小助手/记忆/Skill/邮箱/工作流），换电脑一键无损复原。'
      },
      {
        selector: '#cyber-pet-card',
        title: '4. 赛博陪伴小宠 & 统一消息联动',
        content:
          '完成番茄钟与学习打卡可喂养小宠升级；它还会实时同步 AI 收件箱提醒——在任意一处看完标为已读，小宠气泡与系统通知会自动同步消隐。'
      },
      {
        selector: '#btn-home-tour',
        title: '5. 随时重学 & 贴心细节',
        content:
          '工作台所有新增/编辑弹窗均支持<strong>右下角自由拖动调整大小</strong>并自动记忆尺寸。以后随时点击侧边栏的 <strong>新手引导</strong>，都能再次打开本教程！'
      }
    ]
  });
}

async function bootstrap() {
  initTheme();
  initResizableModals();
  initNotifCenter();
  initPrivacyMask();
  bindEvents();
  $('#btn-home-tour')?.addEventListener('click', () => startMainWorkbenchTour(true));
  try {
    await Promise.all([apiFetchModels(), apiFetchExamples()]);
    renderAllSelectors();
    renderModels();
    renderSavedExamples();
    updatePlaygroundMode('chat');
    setTimeout(() => startMainWorkbenchTour(false), 650);
  } catch (err) {
    toast('连接本地服务端失败：' + err.message, 'error');
  }
}

bootstrap();
