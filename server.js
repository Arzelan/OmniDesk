#!/usr/bin/env node
/**
 * OmniDesk - 个人全能工作台 (本地持久化 + 无跨域代理服务端)
 * 零外部依赖，仅需 Node.js 18+
 */

const http = require('http');
const https = require('https');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { execFileSync, spawn } = require('child_process');
const {
  THINKING_CONTROL_OPTIONS,
  THINKING_FEATURES,
  getDefaultThinkingPolicy,
  sanitizeThinkingControl,
  sanitizeThinkingPolicy,
  resolveFeatureThinking,
  applyThinkingParams,
  stripThinkingParams,
  shouldRetryWithoutThinking
} = require('./src/core/thinking-policy');

const PORT = Number(process.env.PORT || 3456);
const HOST = process.env.HOST || '127.0.0.1';
const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const DATA_FILE = path.join(DATA_DIR, 'models.json');
const PROVIDERS_FILE = path.join(DATA_DIR, 'providers.json');
const BACKUP_FILE = path.join(DATA_DIR, 'models.backup.json');
const EXAMPLES_FILE = path.join(DATA_DIR, 'examples.json');
const VPN_SUBS_FILE = path.join(DATA_DIR, 'vpn-subs.json');
const SOFTWARE_FILE = path.join(DATA_DIR, 'software-subs.json');
const ASSETS_FILE = path.join(DATA_DIR, 'assets.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const MEMOS_FILE = path.join(DATA_DIR, 'memos.json');
const REMINDERS_FILE = path.join(DATA_DIR, 'reminders.json');
const BOOKMARKS_FILE = path.join(DATA_DIR, 'bookmarks.json');
const WEBDAV_CONFIG_FILE = path.join(DATA_DIR, 'webdav.local.json');

const DEFAULT_BOOKMARKS = [
  { id: 'bm_github', name: 'GitHub', url: 'https://github.com', desc: '代码托管与开源社区' },
  { id: 'bm_deepseek', name: 'DeepSeek', url: 'https://chat.deepseek.com', desc: '深度求索 AI 对话' },
  { id: 'bm_fish', name: 'Fish Audio', url: 'https://fish.audio', desc: '语音合成与语音识别' },
  { id: 'bm_openrouter', name: 'OpenRouter', url: 'https://openrouter.ai', desc: '多模型统一 API 网关' },
  { id: 'bm_bilibili', name: 'Bilibili', url: 'https://www.bilibili.com', desc: '技术教程与视频' },
  { id: 'bm_google', name: 'Google', url: 'https://www.google.com', desc: '搜索引擎' }
];
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const MEMO_FILES_DIR = path.join(DATA_DIR, 'memo-files');
const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const APP_LOG_FILE = path.join(LOGS_DIR, 'app.log');
const APP_LOG_ARCHIVE = path.join(LOGS_DIR, 'app.log.1');
// 日志总容量严格控制在 50MB 以内：主文件 25MB + 归档文件 25MB 自动轮转
const LOG_MAX_FILE_BYTES = 25 * 1024 * 1024;

const DEFAULT_MODELS = [
  {
    id: 'demo-deepseek-r1',
    displayName: 'DeepSeek-R1 (演示)',
    modelName: 'deepseek-reasoner',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-demo-deepseek-r1-8899aabb',
    source: 'DeepSeek 官方',
    quota: '¥50.00 余额',
    notes: '内置演示模型：支持思考过程与流式输出，可直接体验或删除',
    isDemo: true,
    demoProfile: { ttft: 620, tps: 52, hasThinking: true },
    status: 'online',
    lastTtft: 615,
    lastTps: 52.4,
    lastError: '',
    lastChecked: Date.now() - 120000
  },
  {
    id: 'demo-gpt-4o',
    displayName: 'GPT-4o (演示)',
    modelName: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-proj-demo-openai-4455ccdd',
    source: 'OpenAI 官方',
    quota: '$24.50 / $50',
    notes: '内置演示模型：全能多模态（视觉/JSON/工具调用）',
    isDemo: true,
    demoProfile: { ttft: 320, tps: 82, hasThinking: false },
    status: 'online',
    lastTtft: 318,
    lastTps: 81.9,
    lastError: '',
    lastChecked: Date.now() - 120000
  },
  {
    id: 'demo-claude-37',
    displayName: 'Claude 3.7 Sonnet (演示)',
    modelName: 'anthropic/claude-3.7-sonnet',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or-v1-demo-claude-7766eeff',
    source: 'OpenRouter',
    quota: '$12.80 余额',
    notes: '内置演示模型：代码与长文推理优秀',
    isDemo: true,
    demoProfile: { ttft: 480, tps: 66, hasThinking: true },
    status: 'online',
    lastTtft: 475,
    lastTps: 66.2,
    lastError: '',
    lastChecked: Date.now() - 120000
  },
  {
    id: 'demo-qwen-72b',
    displayName: 'Qwen2.5-72B (演示)',
    modelName: 'Qwen/Qwen2.5-72B-Instruct',
    baseUrl: 'https://api.siliconflow.cn/v1',
    apiKey: 'sk-demo-siliconflow-11223344',
    source: '硅基流动',
    quota: '免费 / 2000万 Tokens',
    notes: '内置演示模型：首字快、吞吐高',
    isDemo: true,
    demoProfile: { ttft: 210, tps: 115, hasThinking: false },
    status: 'online',
    lastTtft: 214,
    lastTps: 114.6,
    lastError: '',
    lastChecked: Date.now() - 120000
  }
];

function ensureDataFile() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(DATA_FILE)) {
    writeModels(DEFAULT_MODELS);
  }
}

function readModels() {
  ensureDataFile();
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error('[OmniDesk] 读取 models.json 失败，尝试从备份恢复:', err.message);
    if (fs.existsSync(BACKUP_FILE)) {
      try {
        const bak = JSON.parse(fs.readFileSync(BACKUP_FILE, 'utf8'));
        if (Array.isArray(bak)) return bak;
      } catch (_) {}
    }
    return [];
  }
}

function writeModels(models) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const content = JSON.stringify(models, null, 2);
  const tmpFile = `${DATA_FILE}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, content, 'utf8');
  if (fs.existsSync(DATA_FILE)) {
    try {
      fs.copyFileSync(DATA_FILE, BACKUP_FILE);
    } catch (_) {}
  }
  fs.renameSync(tmpFile, DATA_FILE);
  if (typeof isVaultUnlocked === 'function' && isVaultUnlocked() && typeof refreshAiRuntimeModelCache === 'function') {
    try { refreshAiRuntimeModelCache(); } catch (_) {}
  }
  if (typeof scheduleWebdavAutoSync === 'function') scheduleWebdavAutoSync();
}

function readExamples() {
  if (!fs.existsSync(EXAMPLES_FILE)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(EXAMPLES_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function writeExamples(examples) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const tmpFile = `${EXAMPLES_FILE}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, JSON.stringify(examples, null, 2), 'utf8');
  fs.renameSync(tmpFile, EXAMPLES_FILE);
  if (typeof scheduleWebdavAutoSync === 'function') scheduleWebdavAutoSync();
}

function readVpnSubs() {
  if (!fs.existsSync(VPN_SUBS_FILE)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(VPN_SUBS_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function writeVpnSubs(subs) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const tmpFile = `${VPN_SUBS_FILE}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, JSON.stringify(subs, null, 2), 'utf8');
  fs.renameSync(tmpFile, VPN_SUBS_FILE);
  if (typeof scheduleWebdavAutoSync === 'function') scheduleWebdavAutoSync();
}

function readJsonArrayFile(filePath) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function writeJsonArrayFile(filePath, arr) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const tmpFile = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, JSON.stringify(arr, null, 2), 'utf8');
  fs.renameSync(tmpFile, filePath);
  if (typeof scheduleWebdavAutoSync === 'function') scheduleWebdavAutoSync();
}

function readSettings() {
  const defaults = {
    assistantModelId: '',
    imageSearchUseProxy: false,
    home: {
      city: '北京',
      cities: ['北京'],
      commuteStart: '09:00',
      commuteEnd: '18:00',
      aiTodoEnabled: true,
      aiCommuteAdviceEnabled: true
    },
    vault: {
      enabled: false,
      salt: '',
      verifyToken: '',
      autoLockSeconds: 15
    },
    thinkingPolicy: getDefaultThinkingPolicy()
  };
  if (!fs.existsSync(SETTINGS_FILE)) return defaults;
  try {
    const parsed = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return defaults;
    return {
      ...defaults,
      ...parsed,
      home: { ...defaults.home, ...(parsed.home && typeof parsed.home === 'object' ? parsed.home : {}) },
      vault: { ...defaults.vault, ...(parsed.vault && typeof parsed.vault === 'object' ? parsed.vault : {}) },
      thinkingPolicy: sanitizeThinkingPolicy(parsed.thinkingPolicy)
    };
  } catch (_) {
    return defaults;
  }
}

function readBookmarks() {
  if (!fs.existsSync(BOOKMARKS_FILE)) {
    writeJsonArrayFile(BOOKMARKS_FILE, DEFAULT_BOOKMARKS);
    return [...DEFAULT_BOOKMARKS];
  }
  return readJsonArrayFile(BOOKMARKS_FILE);
}

function writeSettings(settings) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const tmpFile = `${SETTINGS_FILE}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, JSON.stringify(settings, null, 2), 'utf8');
  fs.renameSync(tmpFile, SETTINGS_FILE);
  if (typeof scheduleWebdavAutoSync === 'function') scheduleWebdavAutoSync();
}

// =========================================================================
// 方案 B：敏感字段加密金库（scrypt + AES-256-GCM）& 防 F12 服务端脱敏下发
// =========================================================================
const ENC_PREFIX = 'enc:v1:';
const VAULT_VERIFY_PLAIN = 'OMNIDESK_VAULT_VERIFIED_V1';
const LOCKED_PLACEHOLDER = '•••••••• (已锁定)';
const MODEL_SENSITIVE_FIELDS = ['apiKey', 'baseUrl', 'modelName'];
const PROVIDER_SENSITIVE_FIELDS = ['apiKey', 'baseUrl'];
const VPN_SENSITIVE_FIELDS = ['username', 'password', 'subUrlDirect', 'subUrlProxy'];
const SOFTWARE_SENSITIVE_FIELDS = ['account', 'licenseKey'];

const vaultRuntime = {
  key: null, // Buffer(32) 仅驻留内存，绝不落盘
  unlockedUntil: 0
};

function deriveVaultKey(password, saltHex) {
  return crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), 32, { N: 16384, r: 8, p: 1 });
}

function encryptText(plain, key) {
  const str = String(plain ?? '');
  if (!str || str.startsWith(ENC_PREFIX)) return str;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;
}

function decryptText(val, key) {
  const str = String(val ?? '');
  if (!str.startsWith(ENC_PREFIX)) return str;
  const parts = str.slice(ENC_PREFIX.length).split(':');
  if (parts.length !== 3) throw new Error('密文格式异常');
  const iv = Buffer.from(parts[0], 'base64');
  const tag = Buffer.from(parts[1], 'base64');
  const ct = Buffer.from(parts[2], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

function isVaultEnabled() {
  return Boolean(readSettings().vault?.enabled);
}

function lockVault() {
  if (vaultRuntime.key) {
    vaultRuntime.key.fill(0);
    vaultRuntime.key = null;
  }
  vaultRuntime.unlockedUntil = 0;
}

function isVaultUnlocked() {
  if (!isVaultEnabled()) return true;
  if (!vaultRuntime.key) return false;
  if (Date.now() > vaultRuntime.unlockedUntil) {
    lockVault();
    return false;
  }
  return true;
}

function touchVaultUnlock() {
  if (!isVaultEnabled() || !vaultRuntime.key) return;
  const sec = Math.max(10, Number(readSettings().vault?.autoLockSeconds) || 15);
  vaultRuntime.unlockedUntil = Date.now() + sec * 1000;
}

function getVaultStatus() {
  const s = readSettings();
  const enabled = Boolean(s.vault?.enabled);
  const autoLockSeconds = Math.max(10, Number(s.vault?.autoLockSeconds) || 15);
  const unlocked = enabled ? isVaultUnlocked() : true;
  const remainingSeconds = (enabled && unlocked)
    ? Math.max(0, Math.ceil((vaultRuntime.unlockedUntil - Date.now()) / 1000))
    : 0;
  return { enabled, unlocked, autoLockSeconds, remainingSeconds };
}

function encryptRecordForDisk(rec, fields, key = vaultRuntime.key) {
  if (!isVaultEnabled() || !key) return rec;
  const out = { ...rec };
  for (const f of fields) {
    if (out[f]) out[f] = encryptText(out[f], key);
  }
  return out;
}

function decryptRecordFromDisk(rec, fields, key = vaultRuntime.key) {
  if (!rec) return rec;
  const out = { ...rec };
  for (const f of fields) {
    if (typeof out[f] === 'string' && out[f].startsWith(ENC_PREFIX)) {
      if (!key) {
        out[f] = LOCKED_PLACEHOLDER;
      } else {
        try { out[f] = decryptText(out[f], key); } catch (_) { out[f] = '[解密失败]'; }
      }
    }
  }
  return out;
}

function maskRecordForLockedClient(rec, fields) {
  const out = { ...rec };
  for (const f of fields) {
    if (out[f]) out[f] = LOCKED_PLACEHOLDER;
  }
  return out;
}

// 统一对外下发：若金库已锁定，后端直接下发脱敏占位符，彻底防止 F12 查看 DOM/Network 泄露
function prepareListForClient(list, fields) {
  if (!isVaultEnabled()) return list;
  if (!isVaultUnlocked()) {
    return list.map(item => maskRecordForLockedClient(item, fields));
  }
  return list.map(item => decryptRecordFromDisk(item, fields, vaultRuntime.key));
}

function readProviders() {
  return readJsonArrayFile(PROVIDERS_FILE);
}

function writeProviders(list) {
  writeJsonArrayFile(PROVIDERS_FILE, Array.isArray(list) ? list : []);
}

function encryptAllSensitiveStores(key) {
  const providers = readProviders().map(p => encryptRecordForDisk(p, PROVIDER_SENSITIVE_FIELDS, key));
  writeProviders(providers);
  const models = readModels().map(m => encryptRecordForDisk(m, MODEL_SENSITIVE_FIELDS, key));
  writeModels(models);
  const vpns = readVpnSubs().map(v => encryptRecordForDisk(v, VPN_SENSITIVE_FIELDS, key));
  writeVpnSubs(vpns);
  const sws = readJsonArrayFile(SOFTWARE_FILE).map(s => encryptRecordForDisk(s, SOFTWARE_SENSITIVE_FIELDS, key));
  writeJsonArrayFile(SOFTWARE_FILE, sws);
}

function decryptAllSensitiveStores(key) {
  const providers = readProviders().map(p => decryptRecordFromDisk(p, PROVIDER_SENSITIVE_FIELDS, key));
  writeProviders(providers);
  const models = readModels().map(m => decryptRecordFromDisk(m, MODEL_SENSITIVE_FIELDS, key));
  writeModels(models);
  const vpns = readVpnSubs().map(v => decryptRecordFromDisk(v, VPN_SENSITIVE_FIELDS, key));
  writeVpnSubs(vpns);
  const sws = readJsonArrayFile(SOFTWARE_FILE).map(s => decryptRecordFromDisk(s, SOFTWARE_SENSITIVE_FIELDS, key));
  writeJsonArrayFile(SOFTWARE_FILE, sws);
}

function verifyPasswordAndDerive(password) {
  const s = readSettings();
  if (!s.vault?.enabled || !s.vault.salt || !s.vault.verifyToken) {
    throw new Error('加密金库尚未启用');
  }
  const key = deriveVaultKey(password, s.vault.salt);
  let check = '';
  try {
    check = decryptText(s.vault.verifyToken, key);
  } catch (_) {
    throw new Error('主密码错误');
  }
  if (check !== VAULT_VERIFY_PLAIN) {
    throw new Error('主密码错误');
  }
  return key;
}

function getLocalDateStr(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getLocalDateTimeStr(d = new Date()) {
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${getLocalDateStr(d)} ${hh}:${mm}:${ss}`;
}

// 脱敏序列化附加信息，防止 API Key 写入日志
function sanitizeLogMeta(meta) {
  if (!meta || typeof meta !== 'object') return '';
  const clean = {};
  for (const [k, v] of Object.entries(meta)) {
    if (/key|token|secret|authorization|password/i.test(k)) continue;
    if (v !== undefined && v !== '') clean[k] = v;
  }
  return Object.keys(clean).length ? ' ' + JSON.stringify(clean) : '';
}

// 滚动操作日志写入（单文件上限 25MB，保留 1 份归档 app.log.1，总计严格 <= 50MB）
function writeAppLog(level, category, message, meta = null) {
  try {
    if (!fs.existsSync(LOGS_DIR)) {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
    }
    const line = `[${getLocalDateTimeStr()}] [${level}] [${category}] ${message}${sanitizeLogMeta(meta)}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');

    if (fs.existsSync(APP_LOG_FILE)) {
      const stat = fs.statSync(APP_LOG_FILE);
      if (stat.size + lineBytes > LOG_MAX_FILE_BYTES) {
        if (fs.existsSync(APP_LOG_ARCHIVE)) {
          try { fs.unlinkSync(APP_LOG_ARCHIVE); } catch (_) {}
        }
        try { fs.renameSync(APP_LOG_FILE, APP_LOG_ARCHIVE); } catch (_) {}
      }
    }
    fs.appendFileSync(APP_LOG_FILE, line, 'utf8');
  } catch (_) {
    // 日志写入失败不应阻塞主业务
  }
}

function getAppLogSizeBytes() {
  let total = 0;
  for (const f of [APP_LOG_FILE, APP_LOG_ARCHIVE]) {
    try {
      if (fs.existsSync(f)) total += fs.statSync(f).size;
    } catch (_) {}
  }
  return total;
}

function uid(prefix = 'm') {
  return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
}

// 合法的模型能力类型列表（2.0 新增 video 视频生成）
const ALLOWED_MODEL_TYPES = ['chat', 'vision', 'embedding', 'rerank', 'image', 'video', 'tts', 'stt'];
const ALLOWED_MODEL_TYPE_SET = new Set(ALLOWED_MODEL_TYPES);

// 归一化模型类型数组（优先使用非空的 modelTypes，兼容旧单值 modelType，确保非空且去重）
function normalizeModelTypes(modelTypes, fallbackType = 'chat') {
  const collectValid = (src) => {
    const rawList = [];
    if (Array.isArray(src)) {
      rawList.push(...src);
    } else if (typeof src === 'string' && src.trim()) {
      rawList.push(...src.split(/[,，\s]+/));
    }
    const out = [];
    const seen = new Set();
    for (const item of rawList) {
      const key = String(item || '').trim().toLowerCase();
      if (ALLOWED_MODEL_TYPE_SET.has(key) && !seen.has(key)) {
        seen.add(key);
        out.push(key);
      }
    }
    return out;
  };
  const primary = collectValid(modelTypes);
  if (primary.length) return primary;
  const fallback = collectValid(fallbackType);
  return fallback.length ? fallback : ['chat'];
}

// 仅清理首尾空格、多余末尾斜杠并补全协议头，保留用户填写的完整路径
function normalizeBaseUrl(url) {
  let u = String(url || '').trim().replace(/\/+$/, '');
  if (u && !/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u;
}

// 协议适配器默认端点表（支持 OpenAI 兼容、Fish Audio 及自定义覆盖）
const PROTOCOL_DEFAULT_ENDPOINTS = {
  openai: {
    chat: '/chat/completions',
    vision: '/chat/completions',
    completions: '/completions',
    embedding: '/embeddings',
    rerank: '/rerank',
    image: '/images/generations',
    video: '/videos/generations',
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
    video: '/videos/generations',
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
    video: '/videos/generations',
    tts: '/audio/speech',
    stt: '/audio/transcriptions'
  }
};

// 将代理路由 endpointPath 映射到标准能力 key
function endpointPathToCapability(endpointPath) {
  const ep = String(endpointPath || '').trim().toLowerCase();
  if (ep === '/audio/speech' || ep === '/tts') return 'tts';
  if (ep === '/audio/transcriptions' || ep === '/asr') return 'stt';
  if (ep === '/embeddings') return 'embedding';
  if (ep === '/rerank') return 'rerank';
  if (ep === '/images/generations') return 'image';
  if (ep === '/videos/generations') return 'video';
  if (ep === '/completions') return 'completions';
  if (ep === '/chat/completions') return 'chat';
  return '';
}

// 推断协议类型（显式指定优先，否则根据 URL 自动识别 fish.audio）
function resolveProtocol(protocol, baseUrl = '') {
  const p = String(protocol || '').trim().toLowerCase();
  if (p === 'openai' || p === 'fish-audio' || p === 'custom') return p;
  if (/fish\.audio/i.test(String(baseUrl || ''))) return 'fish-audio';
  return 'openai';
}

// 清洗按能力自定义的端点映射对象
function sanitizeEndpointsMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const allowedKeys = new Set(['chat', 'vision', 'completions', 'embedding', 'rerank', 'image', 'video', 'tts', 'stt']);
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim().toLowerCase();
    const val = String(v || '').trim();
    if (!allowedKeys.has(key) || !val) continue;
    out[key] = val;
  }
  return out;
}

// 剥离已知端点后缀，得到干净的 Base Root（如 https://api.fish.audio/v1）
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

// 智能拼接上游实际请求地址，支持协议适配器、按能力端点覆盖、以及末尾 # 强制原样使用
function buildUpstreamUrl(baseUrl, endpointPath, options = {}) {
  const raw = String(baseUrl || '').trim();
  if (!raw) return '';
  // 约定：末尾带 # 表示禁用自动补全，原样使用用户输入地址（去掉末尾 #）
  if (raw.endsWith('#')) {
    return normalizeBaseUrl(raw.slice(0, -1));
  }
  const clean = normalizeBaseUrl(raw);
  if (!clean) return '';

  const capability = options.capability || endpointPathToCapability(endpointPath);
  const protocol = resolveProtocol(options.protocol, clean);
  const customEndpoints = sanitizeEndpointsMap(options.endpoints);

  // 1. 优先使用按能力自定义的端点覆盖（支持完整 URL 或相对路径）
  if (capability && customEndpoints[capability]) {
    const override = customEndpoints[capability];
    if (/^https?:\/\//i.test(override)) return normalizeBaseUrl(override);
    const rel = override.startsWith('/') ? override : `/${override}`;
    return `${stripKnownEndpointSuffix(clean)}${rel}`;
  }

  // 2. 使用协议适配器默认端点（如 fish-audio: tts -> /tts, stt -> /asr）
  const adapterEp = (capability && PROTOCOL_DEFAULT_ENDPOINTS[protocol]?.[capability]) || String(endpointPath || '').trim();
  if (!adapterEp) return clean;

  // Fish Audio 填写到裸域名 https://api.fish.audio 时，自动补 /v1 前缀
  let root = stripKnownEndpointSuffix(clean);
  if (protocol === 'fish-audio' && /fish\.audio$/i.test(root)) {
    root = `${root}/v1`;
  }

  // 如果未指定特殊协议且用户输入已以目标 endpoint 结尾，原样返回
  const escapedEp = adapterEp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`${escapedEp}$`, 'i').test(clean)) {
    if (!(adapterEp === '/completions' && /\/chat\/completions$/i.test(clean))) {
      return clean;
    }
  }
  // 兼容直接填写完整非标 TTS 路径（未走 fish-audio 协议时）
  if (capability === 'tts' && (/\/(tts|t2a_v2)$/i.test(clean) || /\/text-to-speech(\/[^/]+)?$/i.test(clean))) {
    return clean;
  }
  if (capability === 'stt' && /\/asr$/i.test(clean)) {
    return clean;
  }
  return `${root}${adapterEp}`;
}

// 提取用于查重的规范化 Base URL（忽略大小写、末尾斜杠和常见端点后缀）
function getCanonicalBaseUrl(url) {
  return stripKnownEndpointSuffix(normalizeBaseUrl(String(url || '').replace(/#$/, '')))
    .toLowerCase();
}

// 完全重复指纹：同规范化 URL + 同模型 ID + 同 API Key
function getExactDuplicateFingerprint(item) {
  const base = getCanonicalBaseUrl(item.baseUrl || '');
  const model = String(item.modelName || '').trim().toLowerCase();
  const key = String(item.apiKey || '').trim();
  return `${base}||${model}||${key}`;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBodyBuffer(req, maxBytes = 50 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readBodyBuffer(req);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}

// 读取当前系统代理（优先环境变量，其次 Windows 注册表 Internet Settings），缓存 5 秒
let _proxyCache = { ts: 0, url: '' };
function getSystemProxyUrl(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && now - _proxyCache.ts < 5000) return _proxyCache.url;

  let detected =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    '';

  if (!detected && process.platform === 'win32') {
    try {
      const regPath = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
      const enableOut = execFileSync('reg', ['query', regPath, '/v', 'ProxyEnable'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 1500
      });
      if (/ProxyEnable\s+REG_DWORD\s+0x1/i.test(enableOut)) {
        const serverOut = execFileSync('reg', ['query', regPath, '/v', 'ProxyServer'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 1500
        });
        const m = serverOut.match(/ProxyServer\s+REG_SZ\s+(.+)/i);
        if (m && m[1]) {
          let raw = m[1].trim();
          // 兼容 "http=127.0.0.1:7890;https=127.0.0.1:7890" 格式
          if (raw.includes('=')) {
            const httpsMatch = raw.match(/https=([^;\s]+)/i);
            const httpMatch = raw.match(/http=([^;\s]+)/i);
            raw = (httpsMatch && httpsMatch[1]) || (httpMatch && httpMatch[1]) || '';
          }
          detected = raw;
        }
      }
    } catch (_) {
      detected = '';
    }
  }

  detected = String(detected || '').trim();
  if (detected && !/^https?:\/\//i.test(detected)) {
    detected = 'http://' + detected;
  }
  _proxyCache = { ts: now, url: detected };
  return detected;
}

// 零依赖通过 HTTP 代理（支持 HTTPS CONNECT 隧道）发起流式请求
function requestViaHttpProxy(targetUrlStr, { method = 'POST', headers = {}, body = null, proxyUrlStr, signal }) {
  return new Promise((resolve, reject) => {
    const targetUrl = new URL(targetUrlStr);
    const proxyUrl = new URL(proxyUrlStr);
    const isHttps = targetUrl.protocol === 'https:';
    const targetPort = Number(targetUrl.port || (isHttps ? 443 : 80));
    const proxyPort = Number(proxyUrl.port || (proxyUrl.protocol === 'https:' ? 443 : 80));

    let settled = false;
    let activeReq = null;
    let activeSocket = null;

    const cleanupAbort = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      reject(err);
    };
    const onAbort = () => {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      if (activeReq) activeReq.destroy();
      if (activeSocket) activeSocket.destroy();
      fail(abortErr);
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const proxyHeaders = {};
    if (proxyUrl.username || proxyUrl.password) {
      const auth = Buffer.from(
        `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`
      ).toString('base64');
      proxyHeaders['Proxy-Authorization'] = `Basic ${auth}`;
    }

    const bodyBuf = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    const reqHeaders = { ...headers };
    if (bodyBuf) reqHeaders['Content-Length'] = bodyBuf.length;

    if (!isHttps) {
      // HTTP 上游直接通过代理绝对路径转发
      const req = http.request(
        {
          host: proxyUrl.hostname,
          port: proxyPort,
          method,
          path: targetUrl.href,
          headers: { ...proxyHeaders, ...reqHeaders, Host: targetUrl.host }
        },
        (proxyRes) => {
          settled = true;
          resolve(proxyRes);
        }
      );
      activeReq = req;
      req.on('error', fail);
      if (bodyBuf) req.write(bodyBuf);
      req.end();
      return;
    }

    // HTTPS 上游：先与代理建立 CONNECT 隧道，再在隧道上发起 HTTPS 请求
    const connectReq = http.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetUrl.hostname}:${targetPort}`,
      headers: {
        Host: `${targetUrl.hostname}:${targetPort}`,
        ...proxyHeaders
      }
    });
    activeReq = connectReq;

    connectReq.on('connect', (connectRes, socket) => {
      activeSocket = socket;
      if (connectRes.statusCode !== 200) {
        socket.destroy();
        return fail(new Error(`系统代理 CONNECT 握手失败 (HTTP ${connectRes.statusCode})`));
      }

      const httpsReq = https.request(
        {
          socket,
          servername: targetUrl.hostname,
          method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers: {
            Host: targetUrl.host,
            ...reqHeaders
          }
        },
        (upstreamRes) => {
          settled = true;
          resolve(upstreamRes);
        }
      );
      activeReq = httpsReq;
      httpsReq.on('error', fail);
      if (bodyBuf) httpsReq.write(bodyBuf);
      httpsReq.end();
    });

    connectReq.on('error', fail);
    connectReq.end();
  });
}

// 解析 subscription-userinfo 响应头（upload=..; download=..; total=..; expire=..）
function parseSubscriptionUserinfo(headerVal) {
  if (!headerVal) return null;
  const result = {};
  for (const part of String(headerVal).split(';')) {
    const [k, v] = part.split('=').map(s => (s || '').trim());
    if (k && v && !Number.isNaN(Number(v))) {
      result[k.toLowerCase()] = Number(v);
    }
  }
  if (!Object.keys(result).length) return null;
  const fmtBytes = (b) => {
    if (!b || b <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let val = b;
    while (val >= 1024 && i < units.length - 1) { val /= 1024; i++; }
    return `${val.toFixed(val >= 100 ? 1 : 2)} ${units[i]}`;
  };
  const upload = result.upload || 0;
  const download = result.download || 0;
  const total = result.total || 0;
  const used = upload + download;
  const remaining = Math.max(0, total - used);
  const expireDate = result.expire ? getLocalDateStr(new Date(result.expire * 1000)) : '';
  return {
    upload,
    download,
    used,
    total,
    remaining,
    usedText: fmtBytes(used),
    totalText: fmtBytes(total),
    remainingText: fmtBytes(remaining),
    expireDate,
    raw: headerVal
  };
}

// 解析拉取到的 VPN 订阅内容（兼容 Clash YAML / Base64 节点列表 / 纯文本）
function parseVpnSubscriptionContent(rawText) {
  const trimmed = String(rawText || '').trim();
  const protoRegex = /^(vmess|vless|trojan|ss|ssr|hysteria|hysteria2|hy2|tuic|socks|http|wireguard):\/\//i;

  // 1. Clash YAML 检测
  if (/^\s*proxies\s*:/m.test(trimmed) || (/^\s*port\s*:/m.test(trimmed) && /^\s*proxy-groups\s*:/m.test(trimmed))) {
    const names = [];
    const nameRegex = /^\s*-\s*\{?\s*name\s*:\s*['"]?([^'",}\r\n]+)['"]?/gm;
    let m;
    while ((m = nameRegex.exec(trimmed)) !== null && names.length < 300) {
      names.push(m[1].trim());
    }
    return {
      format: 'Clash YAML',
      nodeCount: names.length,
      nodes: names,
      decodedText: trimmed
    };
  }

  // 2. 明文多行节点协议链接
  const plainLines = trimmed.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const plainProtoLines = plainLines.filter(l => protoRegex.test(l));
  if (plainProtoLines.length > 0) {
    const nodes = plainProtoLines.slice(0, 300).map((line, i) => extractNodeDisplayName(line, i));
    return {
      format: '节点链接列表 (明文)',
      nodeCount: plainProtoLines.length,
      nodes,
      decodedText: trimmed
    };
  }

  // 3. 尝试 Base64 解码（常见 V2Ray / SSR / Shadowrocket 订阅格式）
  const compact = trimmed.replace(/\s+/g, '');
  if (compact.length >= 16 && /^[A-Za-z0-9+/=_-]+$/.test(compact)) {
    try {
      const normalized = compact.replace(/-/g, '+').replace(/_/g, '/');
      const decoded = Buffer.from(normalized, 'base64').toString('utf8').trim();
      const decLines = decoded.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const decProtoLines = decLines.filter(l => protoRegex.test(l));
      if (decProtoLines.length > 0) {
        const nodes = decProtoLines.slice(0, 300).map((line, i) => extractNodeDisplayName(line, i));
        return {
          format: 'Base64 订阅 (已自动解码)',
          nodeCount: decProtoLines.length,
          nodes,
          decodedText: decoded
        };
      }
    } catch (_) {}
  }

  return {
    format: '纯文本 / 其他格式',
    nodeCount: 0,
    nodes: [],
    decodedText: trimmed
  };
}

function extractNodeDisplayName(uri, idx) {
  try {
    if (/^vmess:\/\//i.test(uri)) {
      const b64 = uri.slice(8).trim();
      const obj = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
      if (obj && obj.ps) return `vmess · ${obj.ps}`;
    }
    const hashIdx = uri.indexOf('#');
    if (hashIdx !== -1) {
      const proto = uri.split('://')[0];
      return `${proto} · ${decodeURIComponent(uri.slice(hashIdx + 1))}`;
    }
  } catch (_) {}
  return `节点 #${idx + 1}: ${uri.slice(0, 48)}`;
}

// 拉取 VPN 订阅内容（支持直连或走 Windows 系统代理，自动跟随最多 5 次重定向）
async function fetchVpnSubscription(urlStr, { useProxy = false, userAgent = 'ClashForWindows/0.20.39' } = {}) {
  const startMs = Date.now();
  const cleanUrl = normalizeBaseUrl(urlStr);
  if (!cleanUrl) throw new Error('订阅地址不能为空');

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 20000);

  let route = 'direct';
  let proxyUrl = '';
  if (useProxy) {
    proxyUrl = getSystemProxyUrl(true);
    if (!proxyUrl) {
      clearTimeout(timer);
      throw new Error('已勾选「通过代理拉取」，但未检测到开启的 Windows 系统代理或 HTTPS_PROXY 环境变量');
    }
    route = proxyUrl;
  }

  try {
    let currentUrl = cleanUrl;
    let status = 0;
    let resHeaders = {};
    let bodyBuf = Buffer.alloc(0);

    for (let redirectCount = 0; redirectCount <= 5; redirectCount++) {
      const reqHeaders = {
        'User-Agent': userAgent || 'ClashForWindows/0.20.39',
        Accept: '*/*'
      };

      if (useProxy) {
        const proxyRes = await requestViaHttpProxy(currentUrl, {
          method: 'GET',
          headers: reqHeaders,
          body: null,
          proxyUrlStr: proxyUrl,
          signal: controller.signal
        });
        status = proxyRes.statusCode || 0;
        resHeaders = proxyRes.headers || {};
        if ([301, 302, 303, 307, 308].includes(status) && resHeaders.location && redirectCount < 5) {
          proxyRes.resume();
          currentUrl = new URL(resHeaders.location, currentUrl).href;
          continue;
        }
        const chunks = [];
        let totalLen = 0;
        for await (const chunk of proxyRes) {
          totalLen += chunk.length;
          if (totalLen <= 2 * 1024 * 1024) chunks.push(chunk);
        }
        bodyBuf = Buffer.concat(chunks);
        break;
      } else {
        const r = await fetch(currentUrl, {
          method: 'GET',
          headers: reqHeaders,
          redirect: 'follow',
          signal: controller.signal
        });
        status = r.status;
        resHeaders = {};
        r.headers.forEach((v, k) => { resHeaders[k.toLowerCase()] = v; });
        const arrBuf = await r.arrayBuffer();
        bodyBuf = Buffer.from(arrBuf.slice(0, 2 * 1024 * 1024));
        break;
      }
    }

    clearTimeout(timer);
    const ms = Date.now() - startMs;
    const rawText = bodyBuf.toString('utf8');
    const parsed = parseVpnSubscriptionContent(rawText);
    const userinfo = parseSubscriptionUserinfo(resHeaders['subscription-userinfo']);

    const maxPreview = 120000;
    return {
      ok: status >= 200 && status < 300,
      status,
      ms,
      route,
      sizeBytes: bodyBuf.length,
      contentType: resHeaders['content-type'] || '',
      userinfo,
      format: parsed.format,
      nodeCount: parsed.nodeCount,
      nodes: parsed.nodes,
      decodedText: parsed.decodedText.length > maxPreview
        ? parsed.decodedText.slice(0, maxPreview) + '\n... (内容过长，已截断前 120KB)'
        : parsed.decodedText,
      rawText: rawText.length > maxPreview
        ? rawText.slice(0, maxPreview) + '\n... (原始内容过长，已截断前 120KB)'
        : rawText
    };
  } catch (err) {
    clearTimeout(timer);
    if (timedOut) {
      throw new Error('拉取订阅超时 (20s 无响应)，可尝试切换直连/系统代理');
    }
    const causeMsg = err.cause ? (err.cause.message || err.cause.code || String(err.cause)) : '';
    throw new Error(`拉取订阅失败: ${err.message}${causeMsg ? ` [${causeMsg}]` : ''}`);
  }
}

// 通用带代理支持的 GET/POST 请求工具（返回 { status, headers, buffer }）
async function httpRequestBuffer(urlStr, { method = 'GET', headers = {}, body = null, useProxy = false, timeoutMs = 25000, maxBytes = 15 * 1024 * 1024 } = {}) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let proxyUrl = '';
  if (useProxy) {
    proxyUrl = getSystemProxyUrl(true);
    if (!proxyUrl) {
      clearTimeout(timer);
      throw new Error('已开启走系统代理，但未检测到开启的 Windows 系统代理或 HTTPS_PROXY');
    }
  }

  try {
    let currentUrl = urlStr;
    for (let i = 0; i <= 5; i++) {
      if (useProxy) {
        const proxyRes = await requestViaHttpProxy(currentUrl, {
          method,
          headers,
          body,
          proxyUrlStr: proxyUrl,
          signal: controller.signal
        });
        const status = proxyRes.statusCode || 0;
        const resHeaders = proxyRes.headers || {};
        if ([301, 302, 303, 307, 308].includes(status) && resHeaders.location && i < 5) {
          proxyRes.resume();
          currentUrl = new URL(resHeaders.location, currentUrl).href;
          continue;
        }
        const chunks = [];
        let total = 0;
        for await (const chunk of proxyRes) {
          total += chunk.length;
          if (total > maxBytes) throw new Error('响应内容超过最大限制');
          chunks.push(chunk);
        }
        clearTimeout(timer);
        return { status, headers: resHeaders, buffer: Buffer.concat(chunks) };
      } else {
        const r = await fetch(currentUrl, {
          method,
          headers,
          body,
          redirect: 'follow',
          signal: controller.signal
        });
        const resHeaders = {};
        r.headers.forEach((v, k) => { resHeaders[k.toLowerCase()] = v; });
        const arrBuf = await r.arrayBuffer();
        if (arrBuf.byteLength > maxBytes) throw new Error('响应内容超过最大限制');
        clearTimeout(timer);
        return { status: r.status, headers: resHeaders, buffer: Buffer.from(arrBuf) };
      }
    }
    throw new Error('重定向次数过多');
  } catch (err) {
    clearTimeout(timer);
    if (timedOut) throw new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)`);
    throw err;
  }
}

// 从模型返回文本中稳健提取 JSON 对象（自动剥离 <think> 和 markdown 代码块）
function extractJsonObjectFromText(rawText) {
  let s = String(rawText || '').trim();
  s = s.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence && fence[1]) s = fence[1].trim();
  try {
    return JSON.parse(s);
  } catch (_) {
    const first = s.indexOf('{');
    const last = s.lastIndexOf('}');
    if (first !== -1 && last > first) {
      return JSON.parse(s.slice(first, last + 1));
    }
    throw new Error('AI 返回的内容不是合法 JSON：' + s.slice(0, 180));
  }
}

function isLockedPlaceholderStr(val) {
  const s = String(val || '');
  return s === LOCKED_PLACEHOLDER || s.includes('已锁定') || s.includes('••••••');
}

// 仅服务端使用：提取指定模型（含所属服务商）的明文运行快照，供全局 AI 助手在金库锁定时免密后台运行
function buildAssistantRuntimeSnapshot(modelId) {
  const mid = String(modelId || '').trim();
  if (!mid) return null;
  let model = readModels().find(m => m.id === mid);
  if (!model) return null;
  if (isVaultEnabled()) {
    if (!isVaultUnlocked()) return null;
    model = decryptRecordFromDisk(model, MODEL_SENSITIVE_FIELDS, vaultRuntime.key);
  }
  if (model.providerId) {
    let prov = readProviders().find(p => p.id === model.providerId);
    if (prov) {
      if (isVaultEnabled()) prov = decryptRecordFromDisk(prov, PROVIDER_SENSITIVE_FIELDS, vaultRuntime.key);
      model = hydrateModelWithProvider(model, prov);
    }
  }
  return {
    modelId: model.id,
    displayName: model.displayName || model.modelName,
    modelName: model.modelName,
    baseUrl: model.baseUrl,
    apiKey: model.apiKey,
    protocol: resolveProtocol(model.protocol, model.baseUrl),
    endpoints: sanitizeEndpointsMap(model.endpoints),
    thinkingControl: sanitizeThinkingControl(model.thinkingControl),
    useProxy: Boolean(model.useProxy),
    isDemo: Boolean(model.isDemo),
    updatedAt: Date.now()
  };
}

/**
 * 统一非流式 /chat/completions 调用封装：
 * 1. 按场景注册表（thinkingPolicy）自动决定是否开启思考模式；
 * 2. 按模型协议适配（enable_thinking / thinking.type / reasoning_effort / none）注入参数；
 * 3. 若上游返回 400/422 且因不识别思考字段导致失败，自动剥离字段重试一次并记日志。
 */
async function postChatCompletionWithThinking(model, upstreamUrl, basePayload, options = {}) {
  const {
    featureKey = '',
    enableThinking = undefined,
    timeoutMs = 60000,
    logCategory = 'AI'
  } = options || {};
  const wantThink = resolveFeatureThinking(readSettings(), featureKey, enableThinking);
  const { payload, injectedKeys, mode } = applyThinkingParams(basePayload, model, wantThink);

  let resp = await httpRequestBuffer(upstreamUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${model.apiKey}`
    },
    body: JSON.stringify(payload),
    useProxy: Boolean(model.useProxy),
    timeoutMs
  });

  if (resp.status >= 400) {
    const errText = resp.buffer.toString('utf8');
    if (shouldRetryWithoutThinking(resp.status, errText, injectedKeys)) {
      writeAppLog('WARN', logCategory, `上游不识别思考控制参数 (${mode})，已自动剥离并降级重试`, {
        featureKey,
        model: model.displayName || model.modelName,
        status: resp.status,
        injectedKeys
      });
      const fallbackPayload = stripThinkingParams(payload);
      resp = await httpRequestBuffer(upstreamUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${model.apiKey}`
        },
        body: JSON.stringify(fallbackPayload),
        useProxy: Boolean(model.useProxy),
        timeoutMs
      });
    }
  }
  return { resp, wantThink, mode };
}

// 下发给前端的配置视图：严格剥离服务端托管的 assistantRuntime，确保 F12 零明文泄露
function prepareSettingsForClient(settings) {
  const s = settings || readSettings();
  const { assistantRuntime, ...safe } = s;
  return {
    ...safe,
    thinkingPolicy: sanitizeThinkingPolicy(s.thinkingPolicy),
    thinkingFeatures: THINKING_FEATURES,
    thinkingControlOptions: THINKING_CONTROL_OPTIONS,
    assistantReady: Boolean(assistantRuntime && assistantRuntime.modelId === s.assistantModelId && assistantRuntime.apiKey)
  };
}

// 同步更新全局 AI 助手托管凭证（当该模型或其所属服务商被编辑/删除时调用）
function syncAssistantRuntimeIfNeeded(changedModelId = '', changedProviderId = '', deletedModelId = '') {
  const s = readSettings();
  if (!s.assistantModelId) return;
  if (deletedModelId && s.assistantModelId === deletedModelId) {
    s.assistantModelId = '';
    delete s.assistantRuntime;
    writeSettings(s);
    return;
  }
  const targetModel = readModels().find(m => m.id === s.assistantModelId);
  if (!targetModel) return;
  const affected = (changedModelId && changedModelId === s.assistantModelId) ||
    (changedProviderId && targetModel.providerId === changedProviderId);
  if (affected && (!isVaultEnabled() || isVaultUnlocked())) {
    const snap = buildAssistantRuntimeSnapshot(s.assistantModelId);
    if (snap) {
      s.assistantRuntime = snap;
      writeSettings(s);
    }
  }
}

// AI 助手结构化提取（支持 model / vpn / software / asset 四个模块）
async function callAssistantExtract(target, inputText, overrideModelId = '') {
  const model = resolveAssistantModelOrThrow('AI 智能填表', overrideModelId);

  const today = getLocalDateStr();
  const schemas = {
    model: `提取 AI 模型 API 配置信息，严格输出 JSON 对象，字段如下（未提及的字段填空字符串 ""，布尔值默认 false）：
{
  "displayName": "简短易读的显示名字，如 DeepSeek-R1",
  "modelType": "主类型，仅限 chat|vision|embedding|rerank|image|tts|stt 之一，默认 chat",
  "modelTypes": ["支持多选的能力类型数组，如 [\"tts\", \"stt\"] 或 [\"chat\", \"vision\"]"],
  "modelName": "真实调用的 Model ID",
  "baseUrl": "API Base URL（含协议头）",
  "apiKey": "API Key",
  "source": "来源平台名，如 DeepSeek 官方 / 硅基流动 / 电信",
  "sourceUrl": "平台控制台或来源网址（可选）",
  "quota": "额度或余额描述",
  "createdAt": "YYYY-MM-DD，默认 ${today}",
  "expiresAt": "YYYY-MM-DD，没有则空字符串",
  "notes": "其他备注信息"
}`,
    vpn: `提取 VPN 机场订阅信息，严格输出 JSON 对象，字段如下（未提及填空字符串 ""）：
{
  "airportName": "机场名称",
  "airportUrl": "机场官网地址 URL",
  "accountLabel": "账号或套餐标识，如 主号-月付",
  "username": "登录用户名或邮箱（可选）",
  "password": "登录密码（可选）",
  "subUrlDirect": "国内可用的订阅地址 URL",
  "subUrlProxy": "代理可用的订阅地址 URL",
  "createdAt": "YYYY-MM-DD，默认 ${today}",
  "expiresAt": "到期日 YYYY-MM-DD",
  "renewCycle": "仅限 manual|monthly|quarterly|halfyearly|yearly 之一",
  "nextRenewAt": "下次续费日期 YYYY-MM-DD",
  "price": "价格描述，如 ¥15/月",
  "couponCode": "优惠码",
  "notes": "套餐流量等备注"
}`,
    software: `提取软件订阅或买断购买记录，严格输出 JSON 对象，字段如下（未提及填空字符串 ""）：
{
  "name": "软件名称",
  "category": "仅限 开发工具|AI 效率|效率工具|影音设计|云存储|系统安全|其他 之一",
  "planType": "仅限 subscription|lifetime 之一（周期订阅或一次性买断）",
  "billingCycle": "仅限 monthly|quarterly|yearly|once 之一",
  "currency": "仅限 ¥|$ 之一",
  "price": 0,
  "purchaseDate": "购买日期 YYYY-MM-DD，默认 ${today}",
  "expiresAt": "到期或下次续费日 YYYY-MM-DD（买断留空）",
  "account": "绑定账号或邮箱",
  "licenseKey": "激活码或 License Key",
  "websiteUrl": "官网或账单地址",
  "autoRenew": false,
  "status": "active",
  "notes": "备注"
}`,
    asset: `提取实物购买记录与物品待办信息，严格输出 JSON 对象，字段如下（未提及填空字符串 ""）：
{
  "name": "物品完整型号名称，如 iPhone 16 Pro Max 256G / 理想 L6 Pro",
  "category": "仅限 数码电子|汽车出行|家电家居|摄影影音|穿戴配饰|其他 之一",
  "owner": "持有人，未提及默认填 我",
  "location": "存放位置，如 书房桌面 / 地下车库",
  "price": 0,
  "purchaseDate": "购买日期 YYYY-MM-DD（结合今天 ${today} 推算相对时间）",
  "warrantyUntil": "质保到期日 YYYY-MM-DD（没有留空）",
  "lifespanYears": 3,
  "status": "仅限 using|idle|sold 之一，默认 using",
  "notes": "颜色、配置、序列号、购买渠道等备注",
  "imageSearchQuery": "用于搜索该物品高清官图/实拍图的精准搜索词（如 iPhone 16 Pro Max desert titanium official）",
  "todos": [
    { "title": "提到的保养/保险/年检/配件等待办事项", "dueDate": "YYYY-MM-DD 或空字符串" }
  ]
}`
  };

  const schemaPrompt = schemas[target];
  if (!schemaPrompt) throw new Error('不支持的提取目标类型');

  const upstreamUrl = buildUpstreamUrl(model.baseUrl, '/chat/completions');
  const payload = {
    model: model.modelName,
    messages: [
      {
        role: 'system',
        content: `你是一个精准的结构化信息提取助手。今天日期是 ${today}。请从用户提供的自然语言或杂乱文本中提取信息，严格只返回一个合法的 JSON 对象，不要包含任何多余解释文字。\n${schemaPrompt}`
      },
      { role: 'user', content: String(inputText || '').trim() }
    ],
    temperature: 0.1,
    max_tokens: 1500,
    stream: false
  };

  const startMs = Date.now();
  const { resp } = await postChatCompletionWithThinking(model, upstreamUrl, payload, {
    featureKey: 'smart_extract',
    timeoutMs: 35000,
    logCategory: 'AI_EXTRACT'
  });

  const text = resp.buffer.toString('utf8');
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`AI 助手请求失败 (HTTP ${resp.status}): ${text.slice(0, 260)}`);
  }
  let data;
  try { data = JSON.parse(text); } catch (_) {
    throw new Error('AI 助手返回了非 JSON 响应：' + text.slice(0, 200));
  }
  const content = data?.choices?.[0]?.message?.content || '';
  if (!content) throw new Error('AI 助手返回内容为空');

  const extracted = extractJsonObjectFromText(content);
  writeAppLog('INFO', 'AI_EXTRACT', `AI 结构化提取完成 (${target})`, {
    model: model.displayName,
    ms: Date.now() - startMs
  });
  return { extracted, modelName: model.displayName, ms: Date.now() - startMs };
}

// 将随手记正文与本地附件（图片/文本代码文件）打包为多模态 user content，供 AI 优化与 AI 提醒分析共用
const MEMO_TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.csv', '.log', '.xml', '.yml', '.yaml',
  '.ini', '.conf', '.env', '.js', '.ts', '.jsx', '.tsx', '.py', '.java', '.go',
  '.rs', '.c', '.cpp', '.h', '.cs', '.html', '.css', '.sql', '.sh', '.bat', '.ps1'
]);
const MEMO_IMG_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
};

function buildMemoMultimodalUserContent(inputText, attachments = []) {
  const cleanText = String(inputText || '').trim();
  const list = Array.isArray(attachments) ? attachments : [];
  if (!list.length) {
    return { content: cleanText, hasImages: false, readFilesCount: 0, imageCount: 0 };
  }

  const textBlocks = [];
  if (cleanText) textBlocks.push(cleanText);

  const imageParts = [];
  let readFilesCount = 0;

  for (const att of list) {
    if (!att || typeof att !== 'object') continue;
    const rawUrl = String(att.url || '');
    const diskName = path.basename(rawUrl.split('?')[0] || att.filename || '');
    if (!diskName) continue;
    const fullPath = path.join(MEMO_FILES_DIR, diskName);
    if (!fs.existsSync(fullPath)) continue;

    const displayName = String(att.name || diskName);
    const ext = path.extname(displayName || diskName).toLowerCase() || path.extname(diskName).toLowerCase();
    const stat = fs.statSync(fullPath);

    // 1. 图片附件 -> 转为多模态 image_url（最多 4 张，单张 ≤ 8MB）
    const imgMime = MEMO_IMG_MIME_BY_EXT[ext] || (att.isImage ? 'image/jpeg' : '');
    if (imgMime && imageParts.length < 4 && stat.size <= 8 * 1024 * 1024) {
      try {
        const b64 = fs.readFileSync(fullPath).toString('base64');
        imageParts.push({
          type: 'image_url',
          image_url: { url: `data:${imgMime};base64,${b64}` }
        });
        readFilesCount++;
      } catch (_) {}
      continue;
    }

    // 2. 文本/代码/JSON/日志类附件 -> 读取文本内容拼入上下文（单文件最多截取 8000 字符）
    if (MEMO_TEXT_EXTS.has(ext) && stat.size <= 2 * 1024 * 1024) {
      try {
        const raw = fs.readFileSync(fullPath, 'utf8');
        const snippet = raw.length > 8000 ? raw.slice(0, 8000) + '\n...(文件内容过长已截断)' : raw;
        textBlocks.push(`【附件文件内容：${displayName}】\n${snippet}`);
        readFilesCount++;
      } catch (_) {}
      continue;
    }

    // 3. 其他二进制文件（如 PDF/压缩包等）-> 提供文件名与大小提示
    textBlocks.push(`【附带文件：${displayName} (${Math.round(stat.size / 1024)} KB)】`);
  }

  const combinedText = textBlocks.join('\n\n') || '请结合附带的图片与附件内容进行分析。';
  if (imageParts.length > 0) {
    return {
      content: [{ type: 'text', text: combinedText }, ...imageParts],
      hasImages: true,
      readFilesCount,
      imageCount: imageParts.length
    };
  }
  return {
    content: combinedText,
    hasImages: false,
    readFilesCount,
    imageCount: 0
  };
}

// 查询指定模型是否具备 vision 视觉能力（兼容 assistantRuntime 快照未保存 modelTypes 的情况）
function modelSupportsVision(model) {
  if (!model) return false;
  let types = Array.isArray(model.modelTypes) ? model.modelTypes : null;
  if (!types || !types.length) {
    const id = model.id || model.modelId || '';
    const disk = id ? readModels().find((m) => m.id === id) : null;
    types = disk ? normalizeModelTypes(disk.modelTypes, disk.modelType) : normalizeModelTypes(model.modelTypes, model.modelType);
  }
  return types.includes('vision');
}

// 当随手记包含图片时，优先使用 2.0 显式配置的 vision 槽位，其次才看 1.0 助手模型本身或其他视觉模型
function resolveMemoModelForMultimodal(baseModel, hasImages) {
  if (!hasImages || !baseModel) {
    return { model: baseModel, canVision: !hasImages, needsVaultUnlock: false, lockedVisionName: '', reason: '' };
  }

  let lockedVisionName = '';
  try {
    // 1. 优先尊重用户在 2.0「模型槽位」中显式指定的 vision 模型
    const { readAiSettings } = require('./src/core/ai-settings');
    const aiSettings = readAiSettings();
    const visionSlotId = String(aiSettings.modelSlots?.vision || '').trim();
    if (visionSlotId) {
      const m = aiBridge.getModelById(visionSlotId, { includeSecrets: true });
      if (m && !m.isDemo) {
        if (!isLockedPlaceholderStr(m.apiKey) && m.baseUrl) {
          return { model: m, canVision: true, needsVaultUnlock: false, lockedVisionName: '', reason: '' };
        }
        lockedVisionName = m.displayName || m.modelName || '视觉模型';
      }
    }
  } catch (_) {}

  // 2. 其次使用 1.0 全局助手模型（若标记了 vision）
  if (modelSupportsVision(baseModel)) {
    return { model: baseModel, canVision: true, needsVaultUnlock: false, lockedVisionName: '', reason: '' };
  }

  // 3. 兜底从已解锁/已托管的真实模型中挑选首个具备 vision 能力的模型；若存在视觉模型但被金库锁定，则标记 needsVaultUnlock
  try {
    const allPlain = aiBridge.getModels({ includeSecrets: true });
    const fallbackVision = allPlain.find(
      (m) => m && !m.isDemo && !isLockedPlaceholderStr(m.apiKey) && m.baseUrl && modelSupportsVision(m)
    );
    if (fallbackVision) {
      return { model: fallbackVision, canVision: true, needsVaultUnlock: false, lockedVisionName: '', reason: '' };
    }
    if (!lockedVisionName) {
      const lockedCandidate = allPlain.find(
        (m) => m && !m.isDemo && modelSupportsVision(m) && (isLockedPlaceholderStr(m.apiKey) || isLockedPlaceholderStr(m.baseUrl))
      );
      if (lockedCandidate) {
        lockedVisionName = lockedCandidate.displayName || '多模态视觉模型';
      }
    }
  } catch (_) {}

  const reason = lockedVisionName
    ? `随手记包含图片附件，已配置的多模态视觉模型 [${lockedVisionName}] 受加密金库保护，请先输入主密码解锁一次金库以激活视觉识图`
    : `当前助手模型 [${baseModel.displayName}] 仅支持纯文本，且未检测到可用的视觉模型（请在 2.0 模型槽位绑定视觉模型）`;
  return { model: baseModel, canVision: false, needsVaultUnlock: Boolean(lockedVisionName), lockedVisionName, reason };
}

// 将多模态 content 降级为纯文本字符串（避免把 image_url 数组发给纯文本模型导致 HTTP 400 参数错误）
function downgradeMultimodalToText(content, note = '') {
  if (typeof content === 'string') return note ? `${content}\n\n${note}` : content;
  if (Array.isArray(content)) {
    const textPart = content
      .filter((p) => p && p.type === 'text' && p.text)
      .map((p) => p.text)
      .join('\n\n');
    return note ? `${textPart}\n\n${note}`.trim() : textPart;
  }
  return String(content || '');
}

// 随手记 AI 优化输入（润色整理 / 转待办 / 精简要点 / 推荐标签，支持多模态图片与文本附件）
async function callAssistantOptimizeMemo(inputText, mode = 'polish', attachments = []) {
  const baseModel = resolveAssistantModelOrThrow('随手记 AI 优化');
  const packed = buildMemoMultimodalUserContent(inputText, attachments);
  const { model, canVision, needsVaultUnlock, reason: visionReason } = resolveMemoModelForMultimodal(baseModel, packed.hasImages);

  // 若存在已配置的多模态视觉模型，仅因金库锁定无法读取密钥，则直接要求解锁金库，绝不静默降级为纯文本
  if (packed.hasImages && !canVision && needsVaultUnlock) {
    const err = new Error(visionReason);
    err.statusCode = 423;
    err.code = 'VAULT_LOCKED';
    throw err;
  }

  let userContent = packed.content;
  let visionNote = '';
  if (packed.hasImages && !canVision) {
    if (!String(inputText || '').trim() && packed.readFilesCount <= packed.imageCount) {
      throw new Error(visionReason);
    }
    userContent = downgradeMultimodalToText(
      packed.content,
      `（注：该随手记附带 ${packed.imageCount} 张图片，但本次未启用视觉模型，已仅基于文字与文本附件进行分析）`
    );
    visionNote = visionReason;
  }

  const modePrompts = {
    polish: '请帮我润色并整理下面这段随手记：保持原意与个人口吻，理顺表达使其更清晰简洁；如果里面包含待办/计划，整理为 Markdown 的 "- [ ] 事项" 格式；最后在末尾补充 1~3 个贴切的 #标签。只输出整理后的正文，不要额外客套话。',
    todo: '请将下面这段文字中的行动项和计划，整理为清晰的 Markdown 待办清单（每行以 "- [ ] " 开头），并在末尾补充 1~3 个贴切的 #标签。只输出待办内容，不要多余解释。',
    summary: '请将下面这段随手记精简提炼为核心要点（使用简短的 Markdown 列表），并在末尾补充 1~3 个 #标签。只输出提炼后的内容。',
    tags: '请根据下面这段随手记的内容，仅推荐 2~5 个最贴切的简短 #标签（例如 #工作 #想法/AI），用空格分隔，不要输出其他任何文字。'
  };
  const multimodalAddon = packed.hasImages && canVision
    ? '\n【重要】用户附带了图片（如课程表、通知截图、票据等），请务必先完整识别图片中的所有文字、日期、时间段与线上/现场安排，并与正文合并整理输出，绝不要省略或让用户自己看图。'
    : '';
  const sysPrompt = (modePrompts[mode] || modePrompts.polish) + multimodalAddon;
  const upstreamUrl = buildUpstreamUrl(model.baseUrl, '/chat/completions', {
    protocol: model.protocol,
    endpoints: model.endpoints
  });
// 统一解析大模型非流式响应正文，并记录详细的诊断日志（含 finish_reason / usage / reasoningLen / 空响应原始快照）
function extractAssistantMessageContent(data, rawText, meta = {}) {
  const choice = data?.choices?.[0] || {};
  const msg = choice.message || {};
  const finishReason = choice.finish_reason || '';
  const usage = data?.usage || null;

  let rawContent = '';
  if (typeof msg.content === 'string') {
    rawContent = msg.content;
  } else if (Array.isArray(msg.content)) {
    rawContent = msg.content
      .map((part) => (typeof part === 'string' ? part : (part?.text || '')))
      .join('');
  }
  const reasoning = String(msg.reasoning_content || '');
  let content = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  // 处理思考标签未闭合就被截断的情况
  if (!content && rawContent.includes('<think>')) {
    const afterOpen = rawContent.split('<think>').pop() || '';
    if (afterOpen.trim()) {
      writeAppLog('WARN', meta.category || 'AI', '检测到未闭合 <think> 标签（可能触发 max_tokens 截断）', {
        ...meta,
        finishReason,
        usage,
        rawContentLen: rawContent.length
      });
    }
  }

  if (!content) {
    writeAppLog('ERROR', meta.category || 'AI', `模型返回正文为空 [${meta.model || ''}]`, {
      ...meta,
      finishReason,
      usage,
      rawContentLen: rawContent.length,
      reasoningLen: reasoning.length,
      rawPreview: String(rawText || '').slice(0, 600)
    });
    if (finishReason === 'length' && (reasoning.length > 0 || rawContent.length > 0)) {
      throw new Error(`模型 [${meta.model || 'AI'}] 思考过程耗尽了输出额度 (finish_reason=length, reasoningLen=${reasoning.length})，未能输出正文，请重试或换更轻量的视觉模型`);
    }
    throw new Error(`模型 [${meta.model || 'AI'}] 返回内容为空 (finish_reason=${finishReason || 'unknown'}, reasoningLen=${reasoning.length})，详情已记入 app.log`);
  }

  return { content, reasoning, finishReason, usage };
}

  const payload = {
    model: model.modelName,
    messages: [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: userContent }
    ],
    temperature: 0.3,
    max_tokens: 4096,
    stream: false
  };

  const startMs = Date.now();
  writeAppLog('INFO', 'AI_MEMO', `发起随手记 AI 优化请求 (${mode})`, {
    model: model.displayName || model.modelName,
    modelId: model.id || model.modelId || '',
    upstreamUrl,
    hasImages: packed.hasImages,
    canVision,
    imageCount: packed.imageCount,
    readFilesCount: packed.readFilesCount,
    useProxy: Boolean(model.useProxy)
  });
  const { resp } = await postChatCompletionWithThinking(model, upstreamUrl, payload, {
    featureKey: 'memo_assist',
    timeoutMs: 60000,
    logCategory: 'AI_MEMO'
  });
  const text = resp.buffer.toString('utf8');
  if (resp.status < 200 || resp.status >= 300) {
    writeAppLog('ERROR', 'AI_MEMO', `上游返回异常 HTTP ${resp.status}`, {
      model: model.displayName || model.modelName,
      upstreamUrl,
      status: resp.status,
      ms: Date.now() - startMs,
      bodyPreview: text.slice(0, 500)
    });
    throw new Error(`AI 优化请求失败 [${model.displayName || model.modelName}] (HTTP ${resp.status}): ${text.slice(0, 240)}`);
  }
  let data;
  try { data = JSON.parse(text); } catch (_) {
    writeAppLog('ERROR', 'AI_MEMO', '上游返回非 JSON 响应', {
      model: model.displayName || model.modelName,
      upstreamUrl,
      bodyPreview: text.slice(0, 500)
    });
    throw new Error('AI 助手返回了非 JSON 响应');
  }
  const extracted = extractAssistantMessageContent(data, text, {
    category: 'AI_MEMO',
    mode,
    model: model.displayName || model.modelName,
    upstreamUrl,
    hasImages: packed.hasImages,
    ms: Date.now() - startMs
  });

  writeAppLog('INFO', 'AI_MEMO', `随手记 AI 优化完成 (${mode})`, {
    model: model.displayName || model.modelName,
    finishReason: extracted.finishReason,
    usage: extracted.usage,
    contentLen: extracted.content.length,
    reasoningLen: extracted.reasoning.length,
    ms: Date.now() - startMs
  });
  return { result: extracted.content, modelName: model.displayName, ms: Date.now() - startMs, visionNote };
}

// 使用 Bing 图片搜索获取物品高清候选图片（国内直连可用，零外部依赖）
async function searchProductImages(query, useProxy = false) {
  const q = String(query || '').trim();
  if (!q) throw new Error('搜索关键词不能为空');
  const searchUrl = `https://cn.bing.com/images/async?q=${encodeURIComponent(q)}&first=0&count=14&mmasync=1`;
  const resp = await httpRequestBuffer(searchUrl, {
    method: 'GET',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
    },
    useProxy,
    timeoutMs: 15000
  });
  const html = resp.buffer.toString('utf8');
  const results = [];
  const seen = new Set();

  // 解析 Bing HTML 中 m="{...}" 属性里的 murl / turl / t
  const attrRegex = /\bm="([^"]+)"/g;
  let m;
  while ((m = attrRegex.exec(html)) !== null && results.length < 8) {
    try {
      const decoded = m[1]
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&')
        .replace(/&#39;/g, "'");
      const meta = JSON.parse(decoded);
      const imgUrl = meta.murl || '';
      if (!imgUrl || !/^https?:\/\//i.test(imgUrl) || seen.has(imgUrl)) continue;
      seen.add(imgUrl);
      results.push({
        url: imgUrl,
        thumb: meta.turl || imgUrl,
        title: meta.t || q
      });
    } catch (_) {}
  }
  writeAppLog('INFO', 'ASSET_IMG', '搜索物品高清图片', { query: q, count: results.length, useProxy });
  return results;
}

// 下载远程高清图片并保存到本地 data/uploads/ 目录
async function downloadImageToUploads(imageUrl, useProxy = false) {
  const cleanUrl = normalizeBaseUrl(imageUrl);
  if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
    throw new Error('无效的图片地址');
  }
  const uObj = new URL(cleanUrl);
  const resp = await httpRequestBuffer(cleanUrl, {
    method: 'GET',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Referer: `${uObj.protocol}//${uObj.host}/`,
      Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
    },
    useProxy,
    timeoutMs: 20000,
    maxBytes: 15 * 1024 * 1024
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`下载图片失败 (HTTP ${resp.status})`);
  }
  const ct = String(resp.headers['content-type'] || '').toLowerCase();
  if (!ct.includes('image/') && resp.buffer.length < 256) {
    throw new Error('目标地址返回的不是有效图片文件');
  }
  let ext = 'jpg';
  if (ct.includes('png')) ext = 'png';
  else if (ct.includes('webp')) ext = 'webp';
  else if (ct.includes('gif')) ext = 'gif';
  else {
    const extMatch = uObj.pathname.match(/\.(png|jpg|jpeg|webp|gif)$/i);
    if (extMatch) ext = extMatch[1].toLowerCase() === 'jpeg' ? 'jpg' : extMatch[1].toLowerCase();
  }
  if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  const fileName = `asset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}.${ext}`;
  fs.writeFileSync(path.join(UPLOADS_DIR, fileName), resp.buffer);
  writeAppLog('INFO', 'ASSET_IMG', '自动下载高清图片到本地', { fileName, sizeKB: Math.round(resp.buffer.length / 1024), useProxy });
  return { url: `/api/uploads/${fileName}`, fileName, sizeKB: Math.round(resp.buffer.length / 1024) };
}

const VERSION_FILE = path.join(ROOT_DIR, 'version.json');

function readLocalAppVersion() {
  let version = 'v1.0.0';
  let releaseDate = '';
  try {
    if (fs.existsSync(VERSION_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8'));
      if (parsed?.version) version = String(parsed.version).trim();
      if (parsed?.releaseDate) releaseDate = String(parsed.releaseDate).trim();
    }
  } catch (_) {}
  let commit = '';
  let branch = 'main';
  try {
    commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT_DIR, encoding: 'utf8', windowsHide: true }).trim();
  } catch (_) {}
  try {
    const b = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ROOT_DIR, encoding: 'utf8', windowsHide: true }).trim();
    if (b && b !== 'HEAD') branch = b;
  } catch (_) {}
  return { version, releaseDate, commit, branch };
}

function runGitAsync(args, opts = {}) {
  const { useProxy = false, timeoutMs = 25000 } = opts;
  return new Promise((resolve, reject) => {
    const finalArgs = [];
    let proxyUsed = 'direct';
    if (useProxy) {
      const proxyUrl = getSystemProxyUrl(true);
      if (!proxyUrl) {
        return reject(new Error('未检测到已开启的本机系统代理，请先开启代理软件后重试'));
      }
      proxyUsed = proxyUrl;
      finalArgs.push('-c', `http.proxy=${proxyUrl}`, '-c', `https.proxy=${proxyUrl}`);
    }
    finalArgs.push(...args);

    const child = spawn('git', finalArgs, {
      cwd: ROOT_DIR,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    });
    let stdout = '';
    let stderr = '';
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { child.kill(); } catch (_) {}
      const err = new Error(`Git 操作超时 (${Math.round(timeoutMs / 1000)}s)`);
      err.isNetworkError = true;
      reject(err);
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(new Error(`无法调用 git 命令：${err.message}`));
    });
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout: stdout.trim(), stderr: stderr.trim(), proxyUsed });
      } else {
        const msg = (stderr || stdout || `git 退出码 ${code}`).trim();
        const err = new Error(msg);
        err.isNetworkError = /unable to access|failed to connect|timed out|could not resolve|connection reset|ssl_connect|recv failure|early eof|proxy/i.test(msg);
        reject(err);
      }
    });
  });
}

// 安全热重启当前 Node 服务（关闭监听释放端口后立即拉起新进程）
function scheduleSelfRestart() {
  const pidFile = path.join(ROOT_DIR, '.omnidesk.pid');
  const logOut = path.join(LOGS_DIR, 'server.log');
  const logErr = path.join(LOGS_DIR, 'server.err.log');
  fs.mkdirSync(LOGS_DIR, { recursive: true });

  let spawned = false;
  const spawnNewServer = () => {
    if (spawned) return;
    spawned = true;
    try {
      const outFd = fs.openSync(logOut, 'a');
      const errFd = fs.openSync(logErr, 'a');
      const child = spawn(process.execPath, [__filename], {
        cwd: ROOT_DIR,
        env: process.env,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', outFd, errFd]
      });
      child.unref();
      fs.closeSync(outFd);
      fs.closeSync(errFd);
      fs.writeFileSync(pidFile, String(child.pid));
    } catch (err) {
      console.error('[Restart Error]', err.message);
    }
    setTimeout(() => process.exit(0), 150);
  };

  setTimeout(() => {
    try {
      server.close(() => spawnNewServer());
      // 防止长连接阻塞 close 回调，最多等 1.2 秒强制拉起新进程
      setTimeout(() => spawnNewServer(), 1200).unref();
    } catch (_) {
      spawnNewServer();
    }
  }, 250);
}

// ==================== WebDAV 云端同步引擎（兼容坚果云 / Nextcloud / Alist / 群晖） ====================
const WEBDAV_JSON_FILES = [
  'models.json',
  'providers.json',
  'vpn-subs.json',
  'software-subs.json',
  'assets.json',
  'memos.json',
  'reminders.json',
  'bookmarks.json',
  'examples.json',
  'settings.json',
  'translations.json',
  'vocab.json',
  'learning-meta.json',
  'learning-arch.json',
  'learning-photo.json'
];
const WEBDAV_ATTACHMENT_DIRS = ['uploads', 'memo-files'];
// 2.0 / 3.0 AI 工作站核心认知与工作流资产（纯文本/JSON，安全可跨机同步；严禁同步 SQLite WAL 锁文件）
const WEBDAV_AI_CORE_FILES = [
  'ai/ai-settings.json',
  'ai/USER.md',
  'ai/prompts.json',
  'ai/mcp-servers.json',
  'ai/custom-tools.json',
  'ai/email-config.json'
];
const WEBDAV_AI_CORE_DIRS = ['ai/agents', 'ai/skills', 'ai/workflows'];
// 可选：AI 对话历史与主动收件箱
const WEBDAV_AI_SESSION_FILES = ['ai/inbox.json'];
const WEBDAV_AI_SESSION_DIRS = ['ai/sessions'];

function isWebdavIgnoredFile(name) {
  const n = String(name || '');
  return !n || n.startsWith('.') || n.includes('.tmp.') || /\.(?:db|db-wal|db-shm)$/i.test(n);
}

function collectLocalRelFiles(relDir, acc = []) {
  const fullDir = path.join(DATA_DIR, ...relDir.split('/'));
  if (!fs.existsSync(fullDir)) return acc;
  let entries = [];
  try { entries = fs.readdirSync(fullDir, { withFileTypes: true }); } catch (_) { return acc; }
  for (const ent of entries) {
    if (isWebdavIgnoredFile(ent.name)) continue;
    const childRel = `${relDir}/${ent.name}`;
    if (ent.isDirectory()) {
      collectLocalRelFiles(childRel, acc);
    } else if (ent.isFile()) {
      acc.push(childRel);
    }
  }
  return acc;
}

function guessContentTypeByRelPath(relPath) {
  const low = String(relPath || '').toLowerCase();
  if (low.endsWith('.json') || low.endsWith('.jsonl')) return 'application/json; charset=utf-8';
  if (low.endsWith('.md') || low.endsWith('.txt')) return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

let webdavAutoSyncTimer = null;
let webdavSyncRunning = false;

function readWebdavConfig() {
  const defaults = {
    enabled: false,
    url: 'https://dav.jianguoyun.com/dav/',
    remoteDir: 'OmniDesk',
    username: '',
    password: '',
    autoSync: true,
    syncAttachments: true,
    syncAiCore: true,
    syncAiSessions: true,
    useProxy: false,
    lastSyncAt: 0,
    lastSyncStatus: '',
    lastSyncSummary: ''
  };
  if (!fs.existsSync(WEBDAV_CONFIG_FILE)) return defaults;
  try {
    const parsed = JSON.parse(fs.readFileSync(WEBDAV_CONFIG_FILE, 'utf8'));
    return { ...defaults, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch (_) {
    return defaults;
  }
}

function writeWebdavConfig(cfg) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmpFile = `${WEBDAV_CONFIG_FILE}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, JSON.stringify(cfg, null, 2), 'utf8');
  fs.renameSync(tmpFile, WEBDAV_CONFIG_FILE);
}

function prepareWebdavConfigForClient(cfg = readWebdavConfig()) {
  const { password, ...safe } = cfg;
  return {
    ...safe,
    hasPassword: Boolean(password),
    password: '',
    syncing: webdavSyncRunning
  };
}

function buildWebdavUrl(baseUrl, remoteDir, relPath = '', isDir = false) {
  let root = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (root && !/^https?:\/\//i.test(root)) root = 'https://' + root;
  const segments = [];
  const dirParts = String(remoteDir || '').split('/').map(s => s.trim()).filter(Boolean);
  const relParts = String(relPath || '').split('/').map(s => s.trim()).filter(Boolean);
  for (const p of [...dirParts, ...relParts]) {
    segments.push(encodeURIComponent(p));
  }
  const joined = segments.length ? `${root}/${segments.join('/')}` : root;
  return isDir ? `${joined}/` : joined;
}

async function webdavRequest(cfg, method, relPath = '', opts = {}) {
  const url = buildWebdavUrl(cfg.url, opts.skipRemoteDir ? '' : cfg.remoteDir, relPath, Boolean(opts.isDir));
  const auth = Buffer.from(`${cfg.username || ''}:${cfg.password || ''}`).toString('base64');
  const headers = {
    Authorization: `Basic ${auth}`,
    'User-Agent': 'OmniDesk-WebDAV/1.0',
    ...(opts.headers || {})
  };
  return httpRequestBuffer(url, {
    method,
    headers,
    body: opts.body,
    useProxy: Boolean(cfg.useProxy),
    timeoutMs: opts.timeoutMs || 25000
  });
}

// 逐级确保 WebDAV 远端目录存在（兼容坚果云 201 / 405 / 301）
async function webdavEnsureDir(cfg, subDir = '') {
  const dirParts = String(cfg.remoteDir || '').split('/').map(s => s.trim()).filter(Boolean);
  const subParts = String(subDir || '').split('/').map(s => s.trim()).filter(Boolean);
  const allParts = [...dirParts, ...subParts];
  let acc = '';
  for (const part of allParts) {
    acc = acc ? `${acc}/${part}` : part;
    const resp = await webdavRequest(cfg, 'MKCOL', acc, { skipRemoteDir: true, isDir: true });
    if (resp.status === 401 || resp.status === 403) {
      throw new Error(`WebDAV 认证失败 (HTTP ${resp.status})，请检查账号和应用密码`);
    }
    if (resp.status >= 500) {
      throw new Error(`WebDAV 创建目录失败 (HTTP ${resp.status})`);
    }
  }
}

// 通过 PROPFIND (Depth: 1) 获取远端某目录下的子目录与文件集合（兼容坚果云 / Nextcloud / Alist / 群晖）
async function webdavListDirEntries(cfg, subDir = '') {
  const resp = await webdavRequest(cfg, 'PROPFIND', subDir, {
    isDir: true,
    headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
    body: '<?xml version="1.0" encoding="utf-8"?><propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>'
  });
  if (resp.status === 404) return { files: new Set(), dirs: new Set() };
  if (resp.status === 401 || resp.status === 403) {
    throw new Error(`WebDAV 认证失败 (HTTP ${resp.status})，请检查账号和应用密码`);
  }
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`WebDAV 列举目录失败 (HTTP ${resp.status})`);
  }

  const reqPathNormalized = (() => {
    try {
      return decodeURIComponent(new URL(buildWebdavUrl(cfg.url, cfg.remoteDir, subDir, true)).pathname).replace(/\/+$/, '');
    } catch (_) {
      return '';
    }
  })();

  const xml = resp.buffer.toString('utf8');
  const files = new Set();
  const dirs = new Set();
  const respBlocks = xml.match(/<(?:[a-zA-Z0-9_-]+:)?response\b[\s\S]*?<\/(?:[a-zA-Z0-9_-]+:)?response>/gi) || [];

  for (const block of respBlocks) {
    const hm = block.match(/<(?:[a-zA-Z0-9_-]+:)?href[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?href>/i);
    if (!hm) continue;
    const rawHref = hm[1].trim();
    if (!rawHref) continue;

    let decodedPath = rawHref;
    try {
      decodedPath = decodeURIComponent(/^https?:\/\//i.test(rawHref) ? new URL(rawHref).pathname : rawHref);
    } catch (_) {}
    const trimmedPath = decodedPath.replace(/\/+$/, '');
    if (reqPathNormalized && trimmedPath === reqPathNormalized) continue; // 跳过目录自身

    const lastSeg = trimmedPath.split('/').filter(Boolean).pop();
    if (!lastSeg || isWebdavIgnoredFile(lastSeg)) continue;

    const isCollection = /<(?:[a-zA-Z0-9_-]+:)?collection\b/i.test(block) || rawHref.endsWith('/');
    if (isCollection) dirs.add(lastSeg);
    else files.add(lastSeg);
  }
  return { files, dirs };
}

async function webdavListDirNames(cfg, subDir = '') {
  const { files } = await webdavListDirEntries(cfg, subDir);
  return files;
}

// 递归列举远端某目录下的所有相对文件路径（相对于 data/）
async function webdavCollectRemoteFiles(cfg, relDir, acc = [], depth = 0) {
  if (depth > 6) return acc;
  const { files, dirs } = await webdavListDirEntries(cfg, relDir);
  for (const f of files) {
    acc.push(`${relDir}/${f}`);
  }
  for (const d of dirs) {
    await webdavCollectRemoteFiles(cfg, `${relDir}/${d}`, acc, depth + 1);
  }
  return acc;
}

async function testWebdavConnection(overrideCfg = null) {
  const saved = readWebdavConfig();
  const cfg = {
    ...saved,
    ...(overrideCfg || {}),
    password: (overrideCfg && overrideCfg.password) ? overrideCfg.password : saved.password
  };
  if (!cfg.url || !cfg.username || !cfg.password) {
    throw new Error('请先填写完整的 WebDAV 地址、账号和应用密码');
  }
  await webdavEnsureDir(cfg, '');
  const names = await webdavListDirNames(cfg, '');
  return { ok: true, remoteFileCount: names.size };
}

// 上传本地 data/ 到 WebDAV（JSON 全量上传 + settings 自动剥离明文快照 + 附件增量上传）
async function pushDataToWebdav(reason = 'manual') {
  const cfg = readWebdavConfig();
  if (!cfg.url || !cfg.username || !cfg.password) {
    throw new Error('请先完善 WebDAV 配置（地址、账号、应用密码）');
  }
  if (webdavSyncRunning) {
    throw new Error('当前已有同步任务正在进行，请稍候');
  }
  webdavSyncRunning = true;
  let jsonCount = 0;
  let aiFileCount = 0;
  let attUploaded = 0;
  let attSkipped = 0;
  try {
    await webdavEnsureDir(cfg, '');
    for (const filename of WEBDAV_JSON_FILES) {
      const localPath = path.join(DATA_DIR, filename);
      if (!fs.existsSync(localPath)) continue;
      let buf = fs.readFileSync(localPath);
      // 安全保护：settings.json 上传云端前严格剥离 assistantRuntime 明文快照
      if (filename === 'settings.json') {
        try {
          const parsed = JSON.parse(buf.toString('utf8'));
          delete parsed.assistantRuntime;
          buf = Buffer.from(JSON.stringify(parsed, null, 2), 'utf8');
        } catch (_) {}
      }
      const resp = await webdavRequest(cfg, 'PUT', filename, {
        body: buf,
        headers: { 'Content-Type': 'application/json; charset=utf-8' }
      });
      if (resp.status < 200 || resp.status >= 300) {
        throw new Error(`上传 ${filename} 失败 (HTTP ${resp.status})`);
      }
      jsonCount++;
    }

    // 2.0 / 3.0 AI 工作站资产（模型槽位、小助手灵魂与记忆、Skill、MCP、邮箱配置、3.0 工作流、可选会话）
    const aiFilesToPush = [];
    if (cfg.syncAiCore !== false) {
      for (const rel of WEBDAV_AI_CORE_FILES) {
        if (fs.existsSync(path.join(DATA_DIR, ...rel.split('/')))) aiFilesToPush.push(rel);
      }
      for (const dirRel of WEBDAV_AI_CORE_DIRS) {
        collectLocalRelFiles(dirRel, aiFilesToPush);
      }
    }
    if (cfg.syncAiSessions !== false) {
      for (const rel of WEBDAV_AI_SESSION_FILES) {
        if (fs.existsSync(path.join(DATA_DIR, ...rel.split('/')))) aiFilesToPush.push(rel);
      }
      for (const dirRel of WEBDAV_AI_SESSION_DIRS) {
        collectLocalRelFiles(dirRel, aiFilesToPush);
      }
    }
    if (aiFilesToPush.length > 0) {
      const ensuredDirs = new Set();
      for (const rel of aiFilesToPush) {
        const parentRel = rel.split('/').slice(0, -1).join('/');
        if (parentRel && !ensuredDirs.has(parentRel)) {
          await webdavEnsureDir(cfg, parentRel);
          ensuredDirs.add(parentRel);
        }
        const localPath = path.join(DATA_DIR, ...rel.split('/'));
        const resp = await webdavRequest(cfg, 'PUT', rel, {
          body: fs.readFileSync(localPath),
          headers: { 'Content-Type': guessContentTypeByRelPath(rel) },
          timeoutMs: 30000
        });
        if (resp.status < 200 || resp.status >= 300) {
          throw new Error(`上传 ${rel} 失败 (HTTP ${resp.status})`);
        }
        aiFileCount++;
      }
    }

    if (cfg.syncAttachments) {
      for (const dirName of WEBDAV_ATTACHMENT_DIRS) {
        const localDir = path.join(DATA_DIR, dirName);
        if (!fs.existsSync(localDir)) continue;
        const files = fs.readdirSync(localDir).filter(f => !f.startsWith('.'));
        if (!files.length) continue;
        await webdavEnsureDir(cfg, dirName);
        const remoteNames = await webdavListDirNames(cfg, dirName);
        for (const f of files) {
          if (remoteNames.has(f)) {
            attSkipped++;
            continue;
          }
          const full = path.join(localDir, f);
          if (!fs.statSync(full).isFile()) continue;
          const resp = await webdavRequest(cfg, 'PUT', `${dirName}/${f}`, {
            body: fs.readFileSync(full),
            headers: { 'Content-Type': 'application/octet-stream' },
            timeoutMs: 45000
          });
          if (resp.status >= 200 && resp.status < 300) attUploaded++;
        }
      }
    }

    const summary = `已上传 1.0 数据 ${jsonCount} 个${aiFileCount > 0 ? `，2.0/3.0 AI 资产 ${aiFileCount} 个` : ''}${cfg.syncAttachments ? `，增量附件 ${attUploaded} 个（跳过 ${attSkipped} 个）` : ''}`;
    const updatedCfg = {
      ...readWebdavConfig(),
      lastSyncAt: Date.now(),
      lastSyncStatus: 'success',
      lastSyncSummary: `${reason === 'auto' ? '[自动] ' : '[手动上传] '}${summary}`
    };
    writeWebdavConfig(updatedCfg);
    writeAppLog('INFO', 'WEBDAV', `WebDAV 上传同步完成 (${reason})`, { jsonCount, aiFileCount, attUploaded, attSkipped });
    return { ok: true, jsonCount, aiFileCount, attUploaded, attSkipped, summary, config: prepareWebdavConfigForClient(updatedCfg) };
  } catch (err) {
    const updatedCfg = {
      ...readWebdavConfig(),
      lastSyncAt: Date.now(),
      lastSyncStatus: 'error',
      lastSyncSummary: `同步失败: ${err.message}`
    };
    writeWebdavConfig(updatedCfg);
    writeAppLog('ERROR', 'WEBDAV', `WebDAV 上传失败: ${err.message}`, { reason });
    throw err;
  } finally {
    webdavSyncRunning = false;
  }
}

// 从 WebDAV 拉取数据恢复到本地（拉取前自动备份当前本地 JSON 防误覆盖）
async function pullDataFromWebdav() {
  const cfg = readWebdavConfig();
  if (!cfg.url || !cfg.username || !cfg.password) {
    throw new Error('请先完善 WebDAV 配置（地址、账号、应用密码）');
  }
  if (webdavSyncRunning) {
    throw new Error('当前已有同步任务正在进行，请稍候');
  }
  webdavSyncRunning = true;
  let jsonCount = 0;
  let aiFileCount = 0;
  let attDownloaded = 0;
  let attSkipped = 0;
  try {
    const remoteRootFiles = await webdavListDirNames(cfg, '');
    // 拉取前自动备份本机现有 JSON 到 data/.pre-restore-backup/
    const backupDir = path.join(DATA_DIR, '.pre-restore-backup');
    if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
    for (const filename of WEBDAV_JSON_FILES) {
      const localPath = path.join(DATA_DIR, filename);
      if (fs.existsSync(localPath)) {
        try { fs.copyFileSync(localPath, path.join(backupDir, filename)); } catch (_) {}
      }
    }

    const oldSettings = readSettings();
    for (const filename of WEBDAV_JSON_FILES) {
      if (!remoteRootFiles.has(filename)) continue;
      const resp = await webdavRequest(cfg, 'GET', filename);
      if (resp.status < 200 || resp.status >= 300) continue;
      let buf = resp.buffer;
      if (filename === 'settings.json') {
        try {
          const remoteSettings = JSON.parse(buf.toString('utf8'));
          // 若本机已有同模型的 assistantRuntime，则保留
          if (oldSettings.assistantRuntime && oldSettings.assistantRuntime.modelId === remoteSettings.assistantModelId) {
            remoteSettings.assistantRuntime = oldSettings.assistantRuntime;
          }
          buf = Buffer.from(JSON.stringify(remoteSettings, null, 2), 'utf8');
        } catch (_) {}
      }
      const localPath = path.join(DATA_DIR, filename);
      const tmp = `${localPath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, localPath);
      jsonCount++;
    }

    // 拉取恢复 2.0 / 3.0 AI 工作站资产（配置、小助手灵魂与记忆、Skill、工作流、可选会话）
    const aiRemoteFiles = [];
    if (cfg.syncAiCore !== false || cfg.syncAiSessions !== false) {
      const { files: remoteAiRootFiles } = await webdavListDirEntries(cfg, 'ai');
      if (cfg.syncAiCore !== false) {
        for (const rel of WEBDAV_AI_CORE_FILES) {
          const fname = rel.split('/').pop();
          if (remoteAiRootFiles.has(fname)) aiRemoteFiles.push(rel);
        }
        for (const dirRel of WEBDAV_AI_CORE_DIRS) {
          await webdavCollectRemoteFiles(cfg, dirRel, aiRemoteFiles);
        }
      }
      if (cfg.syncAiSessions !== false) {
        for (const rel of WEBDAV_AI_SESSION_FILES) {
          const fname = rel.split('/').pop();
          if (remoteAiRootFiles.has(fname)) aiRemoteFiles.push(rel);
        }
        for (const dirRel of WEBDAV_AI_SESSION_DIRS) {
          await webdavCollectRemoteFiles(cfg, dirRel, aiRemoteFiles);
        }
      }
    }

    for (const rel of aiRemoteFiles) {
      const resp = await webdavRequest(cfg, 'GET', rel, { timeoutMs: 30000 });
      if (resp.status < 200 || resp.status >= 300) continue;
      const localPath = path.join(DATA_DIR, ...rel.split('/'));
      const localDir = path.dirname(localPath);
      if (!fs.existsSync(localDir)) fs.mkdirSync(localDir, { recursive: true });
      // 覆盖前备份到本地 .pre-restore-backup/
      if (fs.existsSync(localPath)) {
        try {
          const bkPath = path.join(backupDir, ...rel.split('/'));
          fs.mkdirSync(path.dirname(bkPath), { recursive: true });
          fs.copyFileSync(localPath, bkPath);
        } catch (_) {}
      }
      const tmp = `${localPath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, resp.buffer);
      fs.renameSync(tmp, localPath);
      aiFileCount++;
    }

    if (cfg.syncAttachments) {
      for (const dirName of WEBDAV_ATTACHMENT_DIRS) {
        const remoteFiles = await webdavListDirNames(cfg, dirName);
        if (!remoteFiles.size) continue;
        const localDir = path.join(DATA_DIR, dirName);
        if (!fs.existsSync(localDir)) fs.mkdirSync(localDir, { recursive: true });
        for (const f of remoteFiles) {
          const target = path.join(localDir, f);
          if (fs.existsSync(target)) {
            attSkipped++;
            continue;
          }
          const resp = await webdavRequest(cfg, 'GET', `${dirName}/${f}`, { timeoutMs: 45000 });
          if (resp.status >= 200 && resp.status < 300) {
            fs.writeFileSync(target, resp.buffer);
            attDownloaded++;
          }
        }
      }
    }

    // 拉取完成后若云端开启了加密金库，需重新锁定内存态让用户按云端主密码解锁
    const newSettings = readSettings();
    if (newSettings.vault?.enabled && newSettings.vault.salt !== oldSettings.vault?.salt) {
      vaultRuntime.key = null;
      vaultRuntime.lastActiveAt = 0;
    }

    // 若恢复了 2.0/3.0 AI 资产，自动从 Markdown/JSONL 重建本地 SQLite FTS5 记忆索引
    let memoryRebuilt = false;
    if (aiFileCount > 0) {
      try {
        const memoryManager = require('./src/memory/manager');
        if (typeof memoryManager.rebuildMemoryIndex === 'function') {
          memoryManager.rebuildMemoryIndex();
          memoryRebuilt = true;
        }
      } catch (e) {
        writeAppLog('WARN', 'WEBDAV', `拉取后自动重建记忆索引失败: ${e.message}`);
      }
    }

    const summary = `已恢复 1.0 数据 ${jsonCount} 个${aiFileCount > 0 ? `，2.0/3.0 AI 资产 ${aiFileCount} 个${memoryRebuilt ? '（记忆索引已重建）' : ''}` : ''}${cfg.syncAttachments ? `，增量附件 ${attDownloaded} 个（跳过 ${attSkipped} 个）` : ''}`;
    const updatedCfg = {
      ...readWebdavConfig(),
      lastSyncAt: Date.now(),
      lastSyncStatus: 'success',
      lastSyncSummary: `[云端拉取] ${summary}`
    };
    writeWebdavConfig(updatedCfg);
    writeAppLog('INFO', 'WEBDAV', '从 WebDAV 拉取恢复完成', { jsonCount, aiFileCount, memoryRebuilt, attDownloaded, attSkipped });
    return { ok: true, jsonCount, aiFileCount, memoryRebuilt, attDownloaded, attSkipped, summary, config: prepareWebdavConfigForClient(updatedCfg) };
  } catch (err) {
    writeAppLog('ERROR', 'WEBDAV', `从 WebDAV 拉取失败: ${err.message}`);
    throw err;
  } finally {
    webdavSyncRunning = false;
  }
}

// 本地数据变更后的防抖自动上传（合并 10 秒内多次写操作，杜绝坚果云限流）
function scheduleWebdavAutoSync() {
  const cfg = readWebdavConfig();
  if (!cfg.enabled || !cfg.autoSync || !cfg.url || !cfg.username || !cfg.password) return;
  if (webdavAutoSyncTimer) clearTimeout(webdavAutoSyncTimer);
  webdavAutoSyncTimer = setTimeout(() => {
    webdavAutoSyncTimer = null;
    if (!webdavSyncRunning) {
      pushDataToWebdav('auto').catch(() => {});
    }
  }, 10000);
}

// ==================== 主页天气（Open-Meteo 免 Key + 通勤时段 + 30 分钟缓存） ====================
const weatherCacheMap = new Map();
const WEATHER_CACHE_TTL_MS = 30 * 60 * 1000;

function wmoWeatherInfo(code) {
  const c = Number(code);
  if (c === 0) return { label: '晴朗', icon: '☀️' };
  if (c === 1) return { label: '大致晴朗', icon: '🌤️' };
  if (c === 2) return { label: '局部多云', icon: '⛅' };
  if (c === 3) return { label: '阴天', icon: '☁️' };
  if (c === 45 || c === 48) return { label: '有雾', icon: '🌫️' };
  if (c >= 51 && c <= 57) return { label: '毛毛雨', icon: '🌦️' };
  if (c >= 61 && c <= 65) return { label: c >= 65 ? '大雨' : c >= 63 ? '中雨' : '小雨', icon: '🌧️' };
  if (c === 66 || c === 67) return { label: '冻雨', icon: '🌨️' };
  if (c >= 71 && c <= 77) return { label: c >= 75 ? '大雪' : '降雪', icon: '❄️' };
  if (c >= 80 && c <= 82) return { label: '阵雨', icon: '🌦️' };
  if (c === 85 || c === 86) return { label: '阵雪', icon: '🌨️' };
  if (c >= 95) return { label: '雷阵雨', icon: '⛈️' };
  return { label: '多云', icon: '⛅' };
}

async function fetchJsonWithProxyFallback(url, preferProxy = false) {
  const tryOnce = async (useProxy) => {
    const resp = await httpRequestBuffer(url, {
      method: 'GET',
      headers: { 'User-Agent': 'OmniDesk/1.0', Accept: 'application/json' },
      useProxy,
      timeoutMs: 12000
    });
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return JSON.parse(resp.buffer.toString('utf8'));
  };
  try {
    return await tryOnce(preferProxy);
  } catch (err) {
    const hasProxy = Boolean(getSystemProxyUrl(true));
    if (hasProxy) {
      return await tryOnce(!preferProxy);
    }
    throw err;
  }
}

function parseHourMinute(hhmm, fallbackHour) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return { hour: fallbackHour, min: 0 };
  const h = Math.max(0, Math.min(23, Number(m[1])));
  const min = Math.max(0, Math.min(59, Number(m[2])));
  return { hour: h, min };
}

function extractHourlyWindow(hourly, dateStr, startHour, endHour, labelTitle) {
  const times = Array.isArray(hourly?.time) ? hourly.time : [];
  const temps = hourly?.temperature_2m || [];
  const feels = hourly?.apparent_temperature || [];
  const precips = hourly?.precipitation_probability || [];
  const codes = hourly?.weather_code || [];
  const winds = hourly?.wind_speed_10m || [];

  const pad2 = n => String(n).padStart(2, '0');
  const h1 = Math.max(0, Math.min(23, startHour));
  const h2 = Math.max(0, Math.min(23, endHour));
  const targetPrefix1 = `${dateStr}T${pad2(h1)}:00`;
  const targetPrefix2 = `${dateStr}T${pad2(h2)}:00`;

  const idx1 = times.indexOf(targetPrefix1);
  const idx2 = times.indexOf(targetPrefix2);
  const picks = [idx1, idx2].filter(i => i >= 0);
  if (!picks.length) return null;

  const avg = (arr) => {
    const vals = picks.map(i => Number(arr[i])).filter(v => !Number.isNaN(v));
    return vals.length ? +(vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(1) : null;
  };
  const maxVal = (arr) => {
    const vals = picks.map(i => Number(arr[i])).filter(v => !Number.isNaN(v));
    return vals.length ? Math.max(...vals) : 0;
  };
  const primaryIdx = picks[0];
  const wmo = wmoWeatherInfo(codes[primaryIdx]);

  return {
    title: labelTitle,
    timeRange: `${pad2(h1)}:00 ~ ${pad2(Math.min(23, h1 + 1))}:00`,
    date: dateStr,
    temp: avg(temps),
    apparentTemp: avg(feels),
    precipProb: Math.round(maxVal(precips)),
    windSpeed: avg(winds),
    weatherLabel: wmo.label,
    weatherIcon: wmo.icon
  };
}

// 内置中国主流城市精确经纬度速查表（0ms 命中，跳过海外地理编码请求，极大提速）
const CN_CITY_COORDS = {
  北京: { name: '北京', latitude: 39.9042, longitude: 116.4074, admin1: '北京市' },
  上海: { name: '上海', latitude: 31.2304, longitude: 121.4737, admin1: '上海市' },
  广州: { name: '广州', latitude: 23.1291, longitude: 113.2644, admin1: '广东省' },
  深圳: { name: '深圳', latitude: 22.5431, longitude: 114.0579, admin1: '广东省' },
  杭州: { name: '杭州', latitude: 30.2741, longitude: 120.1551, admin1: '浙江省' },
  南京: { name: '南京', latitude: 32.0603, longitude: 118.7969, admin1: '江苏省' },
  苏州: { name: '苏州', latitude: 31.2989, longitude: 120.5853, admin1: '江苏省' },
  成都: { name: '成都', latitude: 30.5728, longitude: 104.0668, admin1: '四川省' },
  重庆: { name: '重庆', latitude: 29.5630, longitude: 106.5516, admin1: '重庆市' },
  武汉: { name: '武汉', latitude: 30.5928, longitude: 114.3055, admin1: '湖北省' },
  西安: { name: '西安', latitude: 34.3416, longitude: 108.9398, admin1: '陕西省' },
  天津: { name: '天津', latitude: 39.3434, longitude: 117.3616, admin1: '天津市' },
  郑州: { name: '郑州', latitude: 34.7466, longitude: 113.6253, admin1: '河南省' },
  长沙: { name: '长沙', latitude: 28.2282, longitude: 112.9388, admin1: '湖南省' },
  青岛: { name: '青岛', latitude: 36.0671, longitude: 120.3826, admin1: '山东省' },
  大连: { name: '大连', latitude: 38.9140, longitude: 121.6147, admin1: '辽宁省' },
  厦门: { name: '厦门', latitude: 24.4798, longitude: 118.0894, admin1: '福建省' },
  宁波: { name: '宁波', latitude: 29.8683, longitude: 121.5440, admin1: '浙江省' },
  无锡: { name: '无锡', latitude: 31.4912, longitude: 120.3119, admin1: '江苏省' },
  合肥: { name: '合肥', latitude: 31.8206, longitude: 117.2272, admin1: '安徽省' },
  福州: { name: '福州', latitude: 26.0745, longitude: 119.2965, admin1: '福建省' },
  济南: { name: '济南', latitude: 36.6512, longitude: 117.1201, admin1: '山东省' },
  哈尔滨: { name: '哈尔滨', latitude: 45.8038, longitude: 126.5349, admin1: '黑龙江省' },
  长春: { name: '长春', latitude: 43.8171, longitude: 125.3235, admin1: '吉林省' },
  沈阳: { name: '沈阳', latitude: 41.8057, longitude: 123.4315, admin1: '辽宁省' },
  昆明: { name: '昆明', latitude: 24.8801, longitude: 102.8329, admin1: '云南省' },
  贵阳: { name: '贵阳', latitude: 26.6470, longitude: 106.6302, admin1: '贵州省' },
  南宁: { name: '南宁', latitude: 22.8170, longitude: 108.3665, admin1: '广西' },
  海口: { name: '海口', latitude: 20.0440, longitude: 110.1999, admin1: '海南省' },
  太原: { name: '太原', latitude: 37.8706, longitude: 112.5489, admin1: '山西省' },
  石家庄: { name: '石家庄', latitude: 38.0428, longitude: 114.5149, admin1: '河北省' },
  南昌: { name: '南昌', latitude: 28.6820, longitude: 115.8579, admin1: '江西省' },
  兰州: { name: '兰州', latitude: 36.0611, longitude: 103.8343, admin1: '甘肃省' },
  乌鲁木齐: { name: '乌鲁木齐', latitude: 43.8256, longitude: 87.6168, admin1: '新疆' },
  香港: { name: '香港', latitude: 22.3193, longitude: 114.1694, admin1: '香港' },
  台北: { name: '台北', latitude: 25.0330, longitude: 121.5654, admin1: '台湾' }
};

async function fetchHomeWeather(city, commuteStart = '09:00', commuteEnd = '18:00', force = false) {
  const cleanCity = String(city || '北京').trim().replace(/市$/, '') || '北京';
  const cacheKey = `${cleanCity}||${commuteStart}||${commuteEnd}`;
  const cached = weatherCacheMap.get(cacheKey);
  if (!force && cached && (Date.now() - cached.fetchedAt) < WEATHER_CACHE_TTL_MS) {
    return cached.data;
  }

  // Open-Meteo 位于海外：检测到已开启系统代理时优先走代理（失败自动回退直连），避免国内直连白等 12s 超时
  const hasSystemProxy = Boolean(getSystemProxyUrl(true));
  const preferProxy = hasSystemProxy || Boolean(readSettings().imageSearchUseProxy);

  let loc = CN_CITY_COORDS[cleanCity] || null;
  if (!loc) {
    const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(cleanCity)}&count=1&language=zh&format=json`;
    const geo = await fetchJsonWithProxyFallback(geoUrl, preferProxy);
    loc = geo?.results?.[0];
  }
  if (!loc) {
    throw new Error(`未找到城市「${cleanCity}」，请尝试输入标准城市名（如 北京 / 上海 / 深圳）`);
  }

  const fcUrl = `https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m&hourly=temperature_2m,apparent_temperature,precipitation_probability,weather_code,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=2`;
  const fc = await fetchJsonWithProxyFallback(fcUrl, preferProxy);
  const cur = fc?.current || {};
  const curWmo = wmoWeatherInfo(cur.weather_code);
  const todayStr = fc?.daily?.time?.[0] || getLocalDateStr();
  const tomorrowStr = fc?.daily?.time?.[1] || getLocalDateStr(new Date(Date.now() + 86400000));

  const endHM = parseHourMinute(commuteEnd, 18);
  const startHM = parseHourMinute(commuteStart, 9);
  const morningStartHour = Math.max(0, startHM.hour - 1);

  const eveningWindow = extractHourlyWindow(
    fc.hourly,
    todayStr,
    endHM.hour,
    Math.min(23, endHM.hour + 1),
    `今日下班 (${commuteEnd} 后1小时)`
  );
  const tomorrowMorningWindow = extractHourlyWindow(
    fc.hourly,
    tomorrowStr,
    morningStartHour,
    startHM.hour,
    `明日上班 (${commuteStart} 前1小时)`
  );

  const data = {
    city: loc.name || cleanCity,
    admin: loc.admin1 || loc.country || '',
    commuteStart,
    commuteEnd,
    current: {
      temp: cur.temperature_2m !== undefined ? +Number(cur.temperature_2m).toFixed(1) : null,
      apparentTemp: cur.apparent_temperature !== undefined ? +Number(cur.apparent_temperature).toFixed(1) : null,
      humidity: cur.relative_humidity_2m ?? null,
      windSpeed: cur.wind_speed_10m !== undefined ? +Number(cur.wind_speed_10m).toFixed(1) : null,
      weatherLabel: curWmo.label,
      weatherIcon: curWmo.icon,
      tempMax: fc?.daily?.temperature_2m_max?.[0] ?? null,
      tempMin: fc?.daily?.temperature_2m_min?.[0] ?? null
    },
    eveningWindow,
    tomorrowMorningWindow,
    updatedAt: Date.now()
  };

  weatherCacheMap.set(cacheKey, { fetchedAt: Date.now(), data });
  return data;
}

// 获取已配置的全局 AI 助手模型（金库锁定时自动使用服务端托管的只读运行凭证，实现免密后台运行且前端零明文泄露）
function resolveAssistantModelOrThrow(actionLabel = 'AI 分析', overrideModelId = '') {
  const settings = readSettings();
  const modelId = overrideModelId || settings.assistantModelId;
  if (!modelId) {
    throw new Error('请先在左侧「配置管理」中选择一个可用的对话模型作为 AI 助手');
  }
  let model = readModels().find(m => m.id === modelId);
  if (!model) {
    throw new Error('已配置的 AI 助手模型不存在，请在「配置管理」重新选择');
  }
  if (isVaultEnabled()) {
    if (!isVaultUnlocked()) {
      // 金库锁定时：若目标正是全局 AI 助手且已存在服务端托管运行凭证，则免密直接运行
      const rt = settings.assistantRuntime;
      if (!overrideModelId && rt && rt.modelId === modelId && rt.baseUrl && rt.apiKey) {
        if (rt.isDemo) throw new Error('演示模型无法执行真实 AI 分析，请在「配置管理」选择真实对话模型');
        return rt;
      }
      const err = new Error(`请先解锁加密金库并在「配置管理」重新保存一次全局 AI 助手（保存后即可免密后台运行 ${actionLabel}）`);
      err.statusCode = 423;
      throw err;
    }
    model = decryptRecordFromDisk(model, MODEL_SENSITIVE_FIELDS, vaultRuntime.key);
  }
  if (model.providerId) {
    let prov = readProviders().find(p => p.id === model.providerId);
    if (prov) {
      if (isVaultEnabled()) prov = decryptRecordFromDisk(prov, PROVIDER_SENSITIVE_FIELDS, vaultRuntime.key);
      model = hydrateModelWithProvider(model, prov);
    }
  }
  if (model.isDemo) {
    throw new Error('演示模型无法执行真实 AI 分析，请在「配置管理」选择真实对话模型');
  }
  // 顺手补齐服务端托管快照（针对升级前已配置过助手的用户，解锁调用一次后以后即可免密）
  if (!overrideModelId && model.id === settings.assistantModelId && (!settings.assistantRuntime || settings.assistantRuntime.modelId !== model.id)) {
    settings.assistantRuntime = {
      modelId: model.id,
      displayName: model.displayName || model.modelName,
      modelName: model.modelName,
      baseUrl: model.baseUrl,
      apiKey: model.apiKey,
      protocol: resolveProtocol(model.protocol, model.baseUrl),
      endpoints: sanitizeEndpointsMap(model.endpoints),
      thinkingControl: sanitizeThinkingControl(model.thinkingControl),
      useProxy: Boolean(model.useProxy),
      isDemo: Boolean(model.isDemo),
      updatedAt: Date.now()
    };
    writeSettings(settings);
  }
  return model;
}

// AI 通勤穿衣与出行建议
async function callAssistantCommuteAdvice(weatherData) {
  const model = resolveAssistantModelOrThrow('AI 通勤天气建议');
  const systemPrompt = `你是一位贴心、精炼的个人天气与通勤出行顾问。
请根据提供的城市当前天气、今日下班后 1 小时天气以及明日上班前 1 小时天气，给出实用具体的穿衣建议与出行提醒。
严格只输出一个 JSON 对象，不要附加其他说明：
{
  "clothing": "穿衣建议（不超过45字，结合下班与明早温差给出具体穿着建议）",
  "travel": "出行提醒（不超过45字，重点提醒带伞、防风、路滑或防晒）",
  "summary": "一句温暖简短的总览（不超过25字）"
}`;
  const userText = JSON.stringify({
    city: weatherData.city,
    commuteStart: weatherData.commuteStart,
    commuteEnd: weatherData.commuteEnd,
    current: weatherData.current,
    todayEveningCommute: weatherData.eveningWindow,
    tomorrowMorningCommute: weatherData.tomorrowMorningWindow
  });
  const upstreamUrl = buildUpstreamUrl(model.baseUrl, '/chat/completions', {
    protocol: model.protocol,
    endpoints: model.endpoints
  });
  const startMs = Date.now();
  const { resp } = await postChatCompletionWithThinking(
    model,
    upstreamUrl,
    {
      model: model.modelName,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userText }
      ],
      temperature: 0.3,
      stream: false
    },
    { featureKey: 'commute_advice', timeoutMs: 35000, logCategory: 'AI_COMMUTE' }
  );
  const text = resp.buffer.toString('utf8');
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`AI 接口返回 HTTP ${resp.status}: ${text.slice(0, 200)}`);
  }
  const data = JSON.parse(text);
  let content = String(data?.choices?.[0]?.message?.content || '').trim();
  content = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const parsed = extractJsonObjectFromText(content);
  return {
    clothing: String(parsed?.clothing || '').trim(),
    travel: String(parsed?.travel || '').trim(),
    summary: String(parsed?.summary || '').trim(),
    modelName: model.displayName,
    ms: Date.now() - startMs,
    generatedAt: Date.now()
  };
}

// AI 分析近 7 天随手记，提取未完成待办事项
async function callAssistantMemoTodos(days = 7) {
  const model = resolveAssistantModelOrThrow('AI 随手记待办分析');
  const allMemos = readJsonArrayFile(MEMOS_FILE);
  const cutoffMs = Date.now() - Math.max(1, Number(days) || 7) * 86400000;
  const recent = allMemos.filter(m => {
    const t = m.createdAt || new Date(`${m.date || ''}T00:00:00`).getTime() || 0;
    return t >= cutoffMs;
  }).slice(0, 40);

  if (!recent.length) {
    return { todos: [], summary: '最近 7 天暂无随手记记录', modelName: model.displayName, ms: 0, generatedAt: Date.now() };
  }

  const now = new Date();
  const pad2 = n => String(n).padStart(2, '0');
  const nowStr = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
  const memoDigest = recent.map(m => `[${m.date}] ${String(m.content || '').slice(0, 300)}`).join('\n---\n');

  const systemPrompt = `你是一位高效的个人工作台助理。当前本地时间是 ${nowStr}。
请阅读用户最近 7 天的随手记，找出其中尚未完成、需要办理的待办事项或隐含任务（已打勾 - [x] 或明确表示已完成的不要列出）。
严格只输出一个 JSON 对象：
{
  "summary": "一句简短总结（如：近7天共梳理出3项待办，其中1项较紧急）",
  "todos": [
    {
      "title": "待办事项标题（简洁明确，不超过24字）",
      "detail": "来源日期或补充说明（不超过40字）",
      "priority": "high|medium|low",
      "suggestedRemindAt": "建议提醒时间 YYYY-MM-DDTHH:mm（若无明确时间可留空）"
    }
  ]
}`;

  const upstreamUrl = buildUpstreamUrl(model.baseUrl, '/chat/completions', {
    protocol: model.protocol,
    endpoints: model.endpoints
  });
  const startMs = Date.now();
  const { resp } = await postChatCompletionWithThinking(
    model,
    upstreamUrl,
    {
      model: model.modelName,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: memoDigest.slice(0, 8000) }
      ],
      temperature: 0.2,
      stream: false
    },
    { featureKey: 'memo_assist', timeoutMs: 40000, logCategory: 'AI_HOME_TODOS' }
  );
  const text = resp.buffer.toString('utf8');
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`AI 接口返回 HTTP ${resp.status}: ${text.slice(0, 200)}`);
  }
  const data = JSON.parse(text);
  let content = String(data?.choices?.[0]?.message?.content || '').trim();
  content = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const parsed = extractJsonObjectFromText(content);
  const todos = Array.isArray(parsed?.todos)
    ? parsed.todos.slice(0, 12).map(t => ({
        title: String(t?.title || '').trim(),
        detail: String(t?.detail || '').trim(),
        priority: ['high', 'medium', 'low'].includes(t?.priority) ? t.priority : 'medium',
        suggestedRemindAt: String(t?.suggestedRemindAt || '').trim()
      })).filter(t => t.title)
    : [];
  writeAppLog('INFO', 'AI_HOME_TODOS', `AI 分析近7天随手记待办完成 (${todos.length} 项)`, { model: model.displayName, ms: Date.now() - startMs });
  return {
    todos,
    summary: String(parsed?.summary || `近 7 天梳理出 ${todos.length} 项待办`).trim(),
    modelName: model.displayName,
    ms: Date.now() - startMs,
    generatedAt: Date.now()
  };
}

// ==================== 主页全网热点新闻抓取（GitHub / 百度 / 虎嗅 / 少数派 / 36氪 + 15 分钟缓存） ====================
const hotNewsCacheMap = new Map();
const HOT_NEWS_CACHE_TTL_MS = 15 * 60 * 1000;

const HOT_NEWS_SOURCES = {
  baidu: { key: 'baidu', label: '百度热搜', homeUrl: 'https://top.baidu.com/board?tab=realtime' },
  github: { key: 'github', label: 'GitHub 热点', homeUrl: 'https://github.com/trending' },
  '36kr': { key: '36kr', label: '36氪', homeUrl: 'https://36kr.com' },
  sspai: { key: 'sspai', label: '少数派', homeUrl: 'https://sspai.com' },
  huxiu: { key: 'huxiu', label: '虎嗅', homeUrl: 'https://www.huxiu.com' }
};

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseRssItems(xmlText, limit = 14) {
  const items = [];
  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRegex.exec(xmlText)) !== null && items.length < limit) {
    const block = m[1];
    const titleM = block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const linkM = block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i);
    const pubM = block.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i);
    const title = decodeXmlEntities(titleM ? titleM[1] : '');
    const url = decodeXmlEntities(linkM ? linkM[1] : '');
    if (!title || !url) continue;
    let timeText = '';
    if (pubM && pubM[1]) {
      const d = new Date(decodeXmlEntities(pubM[1]));
      if (!Number.isNaN(d.getTime())) {
        const pad2 = n => String(n).padStart(2, '0');
        timeText = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
      }
    }
    items.push({ rank: items.length + 1, title, url, hot: timeText });
  }
  return items;
}

async function fetchTextWithProxyFallback(url, preferProxy = false, extraHeaders = {}) {
  const tryOnce = async (useProxy) => {
    const resp = await httpRequestBuffer(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...extraHeaders
      },
      useProxy,
      timeoutMs: 12000
    });
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return resp.buffer.toString('utf8');
  };
  try {
    return await tryOnce(preferProxy);
  } catch (err) {
    if (getSystemProxyUrl(true)) {
      return await tryOnce(!preferProxy);
    }
    throw err;
  }
}

async function fetchHotNews(sourceKey = 'baidu', force = false) {
  const key = HOT_NEWS_SOURCES[sourceKey] ? sourceKey : 'baidu';
  const meta = HOT_NEWS_SOURCES[key];
  const cached = hotNewsCacheMap.get(key);
  if (!force && cached && (Date.now() - cached.fetchedAt) < HOT_NEWS_CACHE_TTL_MS) {
    return cached.data;
  }

  let items = [];
  const hasProxy = Boolean(getSystemProxyUrl(true));

  if (key === 'baidu') {
    // 方式 1：百度官方热搜 API（兼容嵌套 content[0].content 结构）
    try {
      const raw = await fetchTextWithProxyFallback('https://top.baidu.com/api/board?platform=wise&tab=realtime', false, {
        Accept: 'application/json',
        Referer: 'https://top.baidu.com/board?tab=realtime'
      });
      const json = JSON.parse(raw);
      const rawContent = json?.data?.cards?.[0]?.content || [];
      const flatList = [];
      for (const node of rawContent) {
        if (Array.isArray(node?.content)) flatList.push(...node.content);
        else if (node && (node.word || node.query)) flatList.push(node);
      }
      items = flatList.slice(0, 14).map((it, idx) => {
        const score = Number(it.hotScore || 0);
        const hotText = score >= 10000 ? `${(score / 10000).toFixed(1)}万` : (score ? String(score) : '');
        const title = String(it.word || it.query || '').trim();
        const pcUrl = `https://www.baidu.com/s?wd=${encodeURIComponent(it.query || title)}`;
        return {
          rank: idx + 1,
          title,
          url: pcUrl,
          hot: hotText,
          desc: String(it.desc || '').trim()
        };
      }).filter(it => it.title);
    } catch (_) {}

    // 方式 2 兜底：解析百度热搜官方 SSR 页面内嵌 s-data JSON
    if (!items.length) {
      const html = await fetchTextWithProxyFallback('https://top.baidu.com/board?tab=realtime', false);
      const m = html.match(/<!--s-data:([\s\S]*?)-->/);
      if (m && m[1]) {
        const sdata = JSON.parse(m[1]);
        const list = sdata?.data?.cards?.[0]?.content || [];
        items = list.slice(0, 14).map((it, idx) => {
          const score = Number(it.hotScore || 0);
          const hotText = score >= 10000 ? `${(score / 10000).toFixed(1)}万` : (score ? String(score) : '');
          const title = String(it.word || it.query || '').trim();
          const pcUrl = `https://www.baidu.com/s?wd=${encodeURIComponent(it.query || title)}`;
          return {
            rank: idx + 1,
            title,
            url: pcUrl,
            hot: hotText,
            desc: String(it.desc || '').trim()
          };
        }).filter(it => it.title);
      }
    }
  } else if (key === 'github') {
    try {
      const html = await fetchTextWithProxyFallback('https://github.com/trending?since=daily', hasProxy);
      const artRe = /<article\b[^>]*class="[^"]*Box-row[^"]*"[^>]*>([\s\S]*?)<\/article>/gi;
      let m;
      while ((m = artRe.exec(html)) !== null && items.length < 14) {
        const block = m[1];
        const linkM = block.match(/<h2[^>]*>[\s\S]*?<a[^>]*href="\/([^"#?]+)"[^>]*>/i);
        if (!linkM) continue;
        const repoPath = linkM[1].trim();
        const descM = block.match(/<p[^>]*class="[^"]*col-9[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
        const starsTodayM = block.match(/([\d,]+)\s+stars\s+today/i);
        const langM = block.match(/itemprop="programmingLanguage"[^>]*>([\s\S]*?)<\/span>/i);
        const desc = decodeXmlEntities(descM ? descM[1] : '');
        const lang = decodeXmlEntities(langM ? langM[1] : '');
        const starsToday = starsTodayM ? `+${starsTodayM[1]} ★` : '';
        items.push({
          rank: items.length + 1,
          title: repoPath,
          url: `https://github.com/${repoPath}`,
          hot: [lang, starsToday].filter(Boolean).join(' · '),
          desc
        });
      }
    } catch (_) {}

    // 兜底：若 Trending HTML 解析为空，回退到 GitHub 官方公开搜索 API（近 7 天最热仓库）
    if (!items.length) {
      const sinceDate = getLocalDateStr(new Date(Date.now() - 7 * 86400000));
      const apiRaw = await fetchTextWithProxyFallback(
        `https://api.github.com/search/repositories?q=created:>${sinceDate}&sort=stars&order=desc&per_page=14`,
        hasProxy,
        { Accept: 'application/vnd.github+json' }
      );
      const apiJson = JSON.parse(apiRaw);
      items = (apiJson.items || []).slice(0, 14).map((r, idx) => ({
        rank: idx + 1,
        title: r.full_name,
        url: r.html_url,
        hot: [r.language, `${r.stargazers_count} ★`].filter(Boolean).join(' · '),
        desc: String(r.description || '').trim()
      }));
    }
  } else if (key === 'sspai') {
    const raw = await fetchTextWithProxyFallback(
      'https://sspai.com/api/v1/article/index/page/get?limit=14&offset=0&created_at=0',
      false,
      { Accept: 'application/json' }
    );
    const json = JSON.parse(raw);
    const list = Array.isArray(json?.data) ? json.data : [];
    items = list.slice(0, 14).map((it, idx) => ({
      rank: idx + 1,
      title: String(it.title || '').trim(),
      url: `https://sspai.com/post/${it.id}`,
      hot: it.like_count ? `👍 ${it.like_count}` : '',
      desc: String(it.summary || '').trim()
    })).filter(it => it.title);
  } else if (key === '36kr') {
    const xml = await fetchTextWithProxyFallback('https://36kr.com/feed', false);
    items = parseRssItems(xml, 14);
  } else if (key === 'huxiu') {
    // 方式 1：虎嗅官方 24 小时快讯 JSON 接口（稳定快速、零 RSS 超时）
    try {
      const raw = await fetchTextWithProxyFallback('https://moment-api.huxiu.com/web-v3/moment/feed?platform=www', false, {
        Accept: 'application/json',
        Referer: 'https://www.huxiu.com/'
      });
      const json = JSON.parse(raw);
      const groups = json?.data?.moment_list?.datalist || [];
      const flat = [];
      for (const g of groups) {
        if (Array.isArray(g?.datalist)) flat.push(...g.datalist);
        else if (g && g.content) flat.push(g);
      }
      items = flat.slice(0, 14).map((it, idx) => {
        const cleanText = decodeXmlEntities(it.content || '');
        const titleM = cleanText.match(/^【([^】]+)】(.*)$/);
        const title = titleM ? titleM[1].trim() : cleanText.slice(0, 48);
        const url = it.url || (it.object_id ? `https://www.huxiu.com/moment/${it.object_id}.html` : 'https://www.huxiu.com/moment/');
        return {
          rank: idx + 1,
          title,
          url,
          hot: it.format_time || '',
          desc: cleanText
        };
      }).filter(it => it.title);
    } catch (_) {}

    // 方式 2 兜底：抓取虎嗅文章页提取最新热文链接
    if (!items.length) {
      const html = await fetchTextWithProxyFallback('https://www.huxiu.com/article/', false);
      const seen = new Set();
      const linkRe = /<a[^>]+href="(https?:\/\/www\.huxiu\.com\/article\/\d+\.html|\/article\/\d+\.html)"[^>]*>([\s\S]*?)<\/a>/gi;
      let m;
      while ((m = linkRe.exec(html)) !== null && items.length < 14) {
        const url = m[1].startsWith('http') ? m[1] : `https://www.huxiu.com${m[1]}`;
        const title = decodeXmlEntities(m[2]);
        if (!title || title.length < 6 || seen.has(url)) continue;
        seen.add(url);
        items.push({ rank: items.length + 1, title, url, hot: '' });
      }
    }
  }

  const data = {
    source: key,
    label: meta.label,
    homeUrl: meta.homeUrl,
    items,
    updatedAt: Date.now()
  };
  hotNewsCacheMap.set(key, { fetchedAt: Date.now(), data });
  return data;
}

// 聚合主页全局状态与 15 天内到期预警（仅返回非敏感展示字段，严防泄露 Key/密码）
function buildHomeSummary() {
  const models = readModels();
  const vpns = readVpnSubs();
  const sws = readJsonArrayFile(SOFTWARE_FILE);
  const assets = readJsonArrayFile(ASSETS_FILE);
  const memos = readJsonArrayFile(MEMOS_FILE);
  const reminders = readJsonArrayFile(REMINDERS_FILE);

  const today = new Date(`${getLocalDateStr()}T00:00:00`).getTime();
  const alerts = [];
  const checkExpire = (name, expiresAt, moduleKey, moduleLabel) => {
    if (!expiresAt) return;
    const ms = new Date(`${expiresAt}T00:00:00`).getTime();
    if (Number.isNaN(ms)) return;
    const daysLeft = Math.round((ms - today) / 86400000);
    if (daysLeft <= 15) {
      alerts.push({ name, expiresAt, daysLeft, moduleKey, moduleLabel });
    }
  };
  models.forEach(m => checkExpire(m.displayName || '未命名模型', m.expiresAt, 'models', '模型'));
  vpns.forEach(v => checkExpire(v.airportName || v.accountLabel || 'VPN 订阅', v.expiresAt, 'vpn', 'VPN'));
  sws.forEach(s => checkExpire(s.name || '软件订阅', s.nextBillingDate || s.expiresAt, 'software', '软件'));
  alerts.sort((a, b) => a.daysLeft - b.daysLeft);

  // 扫描最近 7 天随手记中原生未勾选的 - [ ] 待办
  const cutoffMs = Date.now() - 7 * 86400000;
  const nativeMemoTodos = [];
  for (const m of memos) {
    const t = m.createdAt || new Date(`${m.date || ''}T00:00:00`).getTime() || 0;
    if (t < cutoffMs) continue;
    const lines = String(m.content || '').split('\n');
    lines.forEach((line, lineIdx) => {
      const match = line.match(/^\s*[-*]\s*\[\s\]\s+(.+)$/);
      if (match) {
        nativeMemoTodos.push({
          memoId: m.id,
          lineIdx,
          date: m.date,
          text: match[1].trim()
        });
      }
    });
  }

  return {
    stats: {
      modelsTotal: models.length,
      modelsOnline: models.filter(m => m.status === 'online').length,
      remindersPending: reminders.filter(r => r.status === 'pending').length,
      memosTotal: memos.length,
      assetsTotal: assets.length
    },
    alerts: alerts.slice(0, 10),
    nativeMemoTodos: nativeMemoTodos.slice(0, 15)
  };
}

// 随手记 AI 提醒意图识别：判断文本是否包含定时提醒任务，并提取精确触发时间
async function callAssistantDetectReminder(inputText, attachments = []) {
  const baseModel = resolveAssistantModelOrThrow('AI 提醒分析');
  const packed = buildMemoMultimodalUserContent(String(inputText || '').slice(0, 4000), attachments);
  const { model, canVision, needsVaultUnlock, reason: visionReason } = resolveMemoModelForMultimodal(baseModel, packed.hasImages);

  if (packed.hasImages && !canVision && needsVaultUnlock) {
    const err = new Error(visionReason);
    err.statusCode = 423;
    err.code = 'VAULT_LOCKED';
    throw err;
  }
  const userContent = (packed.hasImages && !canVision)
    ? downgradeMultimodalToText(packed.content)
    : packed.content;

  if (packed.hasImages && !canVision && /图|截图|课表|日程表|附件/.test(String(inputText || ''))) {
    writeAppLog('WARN', 'AI_REMINDER', '随手记引用了图片但当前未启用视觉模型，已跳过提醒识别以防纯文本模型编造时间', {
      model: model.displayName,
      reason: visionReason
    });
    return {
      isReminder: false,
      reminders: [],
      title: '',
      content: '',
      remindAt: '',
      repeat: 'none',
      reason: '未启用视觉模型，已跳过基于图片的提醒识别以防模型脑补假时间',
      visionNote: visionReason,
      modelName: model.displayName,
      ms: 0
    };
  }

  if (typeof userContent === 'string' && !userContent.trim()) {
    return { isReminder: false, reminders: [], title: '', content: '', remindAt: '', repeat: 'none', reason: visionReason || '纯图片且当前模型不支持视觉识别', visionNote: visionReason, modelName: model.displayName, ms: 0 };
  }

  const now = new Date();
  const pad2 = n => String(n).padStart(2, '0');
  const weekNames = ['日', '一', '二', '三', '四', '五', '六'];
  const nowStr = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}（星期${weekNames[now.getDay()]}）`;

  const systemPrompt = `你是一个精准的个人日程与提醒识别助手。
当前本地时间是：${nowStr}（当前年份为 ${now.getFullYear()} 年）。
请综合用户的随手记文字以及附带的图片/附件内容（如课程表、会议通知截图、票据、日程安排等），识别出**所有**明确的「提醒 / 上课 / 会议 / 定时任务」意图。
重要规则：
1. 如果图片或文字中包含多条日程（例如课程表有多天、每天有多节不同时间段的课），必须**逐条拆分**放入 reminders 数组中（最多 30 条），不要遗漏，也不要只返回一条！
2. 如果用户说了提前量（例如“上课时间 10 分钟前提醒我”），remindAt 必须是**已经减去提前量后的精确提醒时间**（例如 15:00 上课提前 10 分钟 -> 14:50；09:00 上课提前 10 分钟 -> 08:50）。
3. 如果某条时间信息只在图片里且你当前未看到图片，不要凭空编造时间，直接返回 isReminder: false。

严格只输出一个 JSON 对象，不要包含任何其他说明文字：
{
  "isReminder": true或false,
  "reminders": [
    {
      "title": "简短提醒标题（不超过24字，如：AI中级班上课(在线)）",
      "content": "详细说明（包含原上课时间段、线上/现场地点等关键信息）",
      "remindAt": "精确本地时间，格式严格为 YYYY-MM-DDTHH:mm（例如 2026-12-07T14:50）",
      "repeat": "仅限 none|daily|weekly|monthly 之一，默认 none"
    }
  ],
  "reason": "一句简短判断理由"
}`;

  const upstreamUrl = buildUpstreamUrl(model.baseUrl, '/chat/completions', {
    protocol: model.protocol,
    endpoints: model.endpoints
  });
  const payload = {
    model: model.modelName,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent }
    ],
    temperature: 0.1,
    max_tokens: 8192,
    stream: false
  };
  const startMs = Date.now();
  writeAppLog('INFO', 'AI_REMINDER', '发起 AI 提醒意图分析请求', {
    model: model.displayName || model.modelName,
    upstreamUrl,
    hasImages: packed.hasImages,
    canVision,
    imageCount: packed.imageCount,
    useProxy: Boolean(model.useProxy)
  });
  const { resp } = await postChatCompletionWithThinking(model, upstreamUrl, payload, {
    featureKey: 'memo_assist',
    timeoutMs: 60000,
    logCategory: 'AI_REMINDER'
  });
  const text = resp.buffer.toString('utf8');
  if (resp.status < 200 || resp.status >= 300) {
    writeAppLog('ERROR', 'AI_REMINDER', `上游返回异常 HTTP ${resp.status}`, {
      model: model.displayName || model.modelName,
      upstreamUrl,
      status: resp.status,
      ms: Date.now() - startMs,
      bodyPreview: text.slice(0, 500)
    });
    throw new Error(`AI 助手接口返回 [${model.displayName || model.modelName}] HTTP ${resp.status}: ${text.slice(0, 200)}`);
  }
  let data;
  try { data = JSON.parse(text); } catch (_) {
    writeAppLog('ERROR', 'AI_REMINDER', '上游返回非 JSON 响应', {
      model: model.displayName || model.modelName,
      bodyPreview: text.slice(0, 500)
    });
    throw new Error('AI 助手返回了非 JSON 响应');
  }
  const choice = data?.choices?.[0] || {};
  const msg = choice.message || {};
  const rawContent = typeof msg.content === 'string'
    ? msg.content
    : (Array.isArray(msg.content) ? msg.content.map((p) => (typeof p === 'string' ? p : (p?.text || ''))).join('') : '');
  const reasoning = String(msg.reasoning_content || '');
  const content = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (!content) {
    writeAppLog('ERROR', 'AI_REMINDER', `模型返回正文为空 [${model.displayName || model.modelName}]`, {
      finishReason: choice.finish_reason || '',
      usage: data?.usage || null,
      reasoningLen: reasoning.length,
      rawPreview: text.slice(0, 600)
    });
    throw new Error(`模型 [${model.displayName || model.modelName}] 返回内容为空 (finish_reason=${choice.finish_reason || 'unknown'}, reasoningLen=${reasoning.length})`);
  }
  let parsed;
  try {
    parsed = extractJsonObjectFromText(content);
  } catch (parseErr) {
    writeAppLog('ERROR', 'AI_REMINDER', `提醒 JSON 解析失败: ${parseErr.message}`, {
      model: model.displayName || model.modelName,
      finishReason: choice.finish_reason || '',
      contentLen: content.length,
      contentPreview: content.slice(0, 600)
    });
    throw parseErr;
  }

  // 归一化多条提醒数组（向后兼容旧单条字段）
  const rawList = Array.isArray(parsed?.reminders) ? parsed.reminders : [];
  if (!rawList.length && parsed?.isReminder && parsed?.remindAt) {
    rawList.push({
      title: parsed.title,
      content: parsed.content,
      remindAt: parsed.remindAt,
      repeat: parsed.repeat
    });
  }
  const reminders = rawList
    .slice(0, 30)
    .map((item) => ({
      title: String(item?.title || '').trim(),
      content: String(item?.content || '').trim(),
      remindAt: String(item?.remindAt || '').trim(),
      repeat: ['none', 'daily', 'weekly', 'monthly'].includes(item?.repeat) ? item.repeat : 'none'
    }))
    .filter((item) => item.title && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(item.remindAt));

  const first = reminders[0] || {};
  const result = {
    isReminder: Boolean(parsed?.isReminder && reminders.length > 0),
    reminders,
    title: first.title || '',
    content: first.content || '',
    remindAt: first.remindAt || '',
    repeat: first.repeat || 'none',
    reason: String(parsed?.reason || '').trim(),
    visionNote: (packed.hasImages && !canVision) ? visionReason : '',
    modelName: model.displayName,
    ms: Date.now() - startMs
  };
  writeAppLog('INFO', 'AI_REMINDER', `AI 提醒意图分析完成 (isReminder=${result.isReminder}, count=${reminders.length})`, {
    model: model.displayName,
    remindAt: result.remindAt,
    count: reminders.length,
    ms: result.ms
  });
  return result;
}

// 从 Memo 正文中自动提取 #标签（支持中文、英文、数字、下划线、点号 . 如 #Node.js / #v3.0 及 / 嵌套标签）
function extractMemoTags(content) {
  const tags = new Set();
  const str = String(content || '');
  // 排除代码块里的 # 注释
  const withoutCode = str.replace(/```[\s\S]*?```/g, '');
  const re = /(?:^|[\s\u3000])#([^\s#`'"<>()[\]{},;:!?，。；：！？]+)/g;
  let m;
  while ((m = re.exec(withoutCode)) !== null) {
    const t = m[1].replace(/\/+$/, '').trim();
    // 排除纯数字（如 #123）与纯点号（如 #...）
    if (t && !/^\d+$/.test(t) && !/^\.+$/.test(t)) tags.add(t);
  }
  return Array.from(tags);
}

// 将服务商配置合并到模型视图（模型级 endpoints 优先覆盖服务商级 endpoints）
function hydrateModelWithProvider(model, provider) {
  if (!model || !provider) {
    return {
      ...model,
      protocol: resolveProtocol(model?.protocol, model?.baseUrl || ''),
      endpoints: sanitizeEndpointsMap(model?.endpoints)
    };
  }
  const mergedEndpoints = {
    ...sanitizeEndpointsMap(provider.endpoints),
    ...sanitizeEndpointsMap(model.endpoints)
  };
  return {
    ...model,
    providerId: provider.id,
    providerName: provider.name || '',
    baseUrl: provider.baseUrl || model.baseUrl || '',
    apiKey: provider.apiKey || model.apiKey || '',
    protocol: resolveProtocol(model.protocol || provider.protocol, provider.baseUrl || model.baseUrl || ''),
    useProxy: provider.useProxy !== undefined ? Boolean(provider.useProxy) : Boolean(model.useProxy),
    source: provider.name || model.source || '未分类',
    sourceUrl: provider.sourceUrl || model.sourceUrl || '',
    endpoints: mergedEndpoints
  };
}

// 统一对外下发模型列表（自动合并所属服务商配置，且严格遵守金库脱敏）
function prepareModelsForClient() {
  const clientProviders = prepareListForClient(readProviders(), PROVIDER_SENSITIVE_FIELDS);
  const providerMap = new Map(clientProviders.map(p => [p.id, p]));
  const clientModels = prepareListForClient(readModels(), MODEL_SENSITIVE_FIELDS);
  return clientModels.map(m => {
    const p = m.providerId ? providerMap.get(m.providerId) : null;
    return hydrateModelWithProvider(m, p);
  });
}

function resolveUpstreamCredentials(meta) {
  const getDecryptedProviderById = (pid) => {
    if (!pid) return null;
    let prov = readProviders().find(p => p.id === pid);
    if (!prov) return null;
    if (isVaultEnabled()) {
      if (!isVaultUnlocked()) {
        const err = new Error('加密金库已锁定，请先输入主密码解锁后再调用模型');
        err.statusCode = 423;
        throw err;
      }
      prov = decryptRecordFromDisk(prov, PROVIDER_SENSITIVE_FIELDS, vaultRuntime.key);
    }
    return prov;
  };

  if (meta.modelId) {
    const models = readModels();
    let found = models.find((m) => m.id === meta.modelId);
    if (found) {
      if (isVaultEnabled()) {
        if (!isVaultUnlocked()) {
          const err = new Error('加密金库已锁定，请先输入主密码解锁后再调用模型');
          err.statusCode = 423;
          throw err;
        }
        found = decryptRecordFromDisk(found, MODEL_SENSITIVE_FIELDS, vaultRuntime.key);
      }
      const prov = getDecryptedProviderById(meta.providerId || found.providerId);
      const effective = hydrateModelWithProvider(found, prov);
      const mergedEndpoints = {
        ...sanitizeEndpointsMap(effective.endpoints),
        ...sanitizeEndpointsMap(meta.endpoints)
      };
      const finalBase = normalizeBaseUrl(meta.baseUrl && !isLockedPlaceholderStr(meta.baseUrl) ? meta.baseUrl : effective.baseUrl);
      return {
        baseUrl: finalBase,
        apiKey: (meta.apiKey && !isLockedPlaceholderStr(meta.apiKey)) ? meta.apiKey : effective.apiKey,
        modelName: effective.modelName,
        protocol: resolveProtocol(meta.protocol || effective.protocol, finalBase),
        endpoints: mergedEndpoints,
        useProxy: meta.useProxy !== undefined ? Boolean(meta.useProxy) : Boolean(effective.useProxy)
      };
    }
  }

  // 未保存的新模型在弹窗里点「测试连通性」时，若绑定了 providerId 则自动取服务商凭证
  if (meta.providerId) {
    const prov = getDecryptedProviderById(meta.providerId);
    if (prov) {
      const finalBase = normalizeBaseUrl(meta.baseUrl && !isLockedPlaceholderStr(meta.baseUrl) ? meta.baseUrl : prov.baseUrl);
      return {
        baseUrl: finalBase,
        apiKey: (meta.apiKey && !isLockedPlaceholderStr(meta.apiKey)) ? meta.apiKey : prov.apiKey,
        protocol: resolveProtocol(meta.protocol || prov.protocol, finalBase),
        endpoints: {
          ...sanitizeEndpointsMap(prov.endpoints),
          ...sanitizeEndpointsMap(meta.endpoints)
        },
        useProxy: meta.useProxy !== undefined ? Boolean(meta.useProxy) : Boolean(prov.useProxy)
      };
    }
  }

  const finalBase = normalizeBaseUrl(meta.baseUrl || '');
  return {
    baseUrl: finalBase,
    apiKey: meta.apiKey || '',
    protocol: resolveProtocol(meta.protocol, finalBase),
    endpoints: sanitizeEndpointsMap(meta.endpoints),
    useProxy: Boolean(meta.useProxy)
  };
}

async function handleProxyRequest(req, res, endpointPath) {
  const startMs = Date.now();
  const abortController = new AbortController();
  let upstreamUrl = '';
  let targetModelName = '';
  let routeLabel = 'direct';
  let timedOut = false;
  // 注意：Node.js 18+ 中 req 读完请求体即触发 close，监听客户端断开必须监听 res 的 close 事件
  res.on('close', () => {
    if (!res.writableEnded) abortController.abort();
  });

  // 等待上游响应头超时保护（25 秒）
  const connectTimer = setTimeout(() => {
    timedOut = true;
    abortController.abort();
  }, 25000);

  try {
    let headers = {};
    let body = null;
    let useProxy = false;

    if (endpointPath === '/audio/transcriptions') {
      const modelId = req.headers['x-model-id'] || '';
      const providerId = req.headers['x-provider-id'] || '';
      const rawBase = req.headers['x-base-url'] || '';
      const rawKey = req.headers['x-api-key'] || '';
      const rawUseProxy = req.headers['x-use-proxy'];
      const rawProtocol = req.headers['x-protocol'] || '';
      let rawEndpoints = {};
      if (req.headers['x-endpoints']) {
        try { rawEndpoints = JSON.parse(String(req.headers['x-endpoints'])); } catch (_) {}
      }
      const creds = resolveUpstreamCredentials({
        modelId,
        providerId,
        baseUrl: rawBase,
        apiKey: rawKey,
        protocol: rawProtocol,
        endpoints: rawEndpoints,
        useProxy: rawUseProxy !== undefined ? rawUseProxy === 'true' : undefined
      });
      if (!creds.baseUrl) {
        clearTimeout(connectTimer);
        return sendJson(res, 400, { error: '缺少 API Base URL' });
      }
      upstreamUrl = buildUpstreamUrl(creds.baseUrl, endpointPath, {
        capability: 'stt',
        protocol: creds.protocol,
        endpoints: creds.endpoints
      });
      useProxy = creds.useProxy;
      headers = {
        Authorization: `Bearer ${creds.apiKey}`,
        'Content-Type': req.headers['content-type'] || 'multipart/form-data'
      };
      body = await readBodyBuffer(req);
    } else {
      const data = await readJsonBody(req);
      const creds = resolveUpstreamCredentials({
        modelId: data.modelId,
        providerId: data.providerId,
        baseUrl: data.baseUrl,
        apiKey: data.apiKey,
        protocol: data.protocol,
        endpoints: data.endpoints,
        useProxy: data.useProxy
      });
      if (!creds.baseUrl) {
        clearTimeout(connectTimer);
        return sendJson(res, 400, { error: '缺少 API Base URL' });
      }
      upstreamUrl = buildUpstreamUrl(creds.baseUrl, endpointPath, {
        protocol: creds.protocol,
        endpoints: creds.endpoints
      });
      useProxy = creds.useProxy;
      headers = {
        Authorization: `Bearer ${creds.apiKey}`,
        'Content-Type': 'application/json'
      };
      // 支持透传安全的自定义请求头（例如 Fish Audio TTS 需要在 Header 中传 model）
      if (data.extraHeaders && typeof data.extraHeaders === 'object' && !Array.isArray(data.extraHeaders)) {
        const forbidden = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'authorization', 'content-type']);
        for (const [k, v] of Object.entries(data.extraHeaders)) {
          const hk = String(k || '').trim();
          const hv = String(v ?? '').trim();
          if (!hk || !hv || forbidden.has(hk.toLowerCase())) continue;
          if (/[\r\n]/.test(hk) || /[\r\n]/.test(hv)) continue;
          headers[hk] = hv;
        }
      }
      targetModelName = String(data.payload?.model || headers.model || creds.modelName || '');
      body = JSON.stringify(data.payload || {});
    }

    if (useProxy) {
      const proxyUrl = getSystemProxyUrl(true);
      if (!proxyUrl) {
        clearTimeout(connectTimer);
        writeAppLog('WARN', 'PROXY', '系统代理未开启，拒绝转发', { endpoint: endpointPath, upstreamUrl, model: targetModelName });
        return sendJson(res, 400, {
          error: '已勾选「走系统代理」，但未检测到开启的 Windows 系统代理或 HTTPS_PROXY 环境变量',
          upstreamUrl
        });
      }
      routeLabel = `proxy(${proxyUrl})`;
      const proxyRes = await requestViaHttpProxy(upstreamUrl, {
        method: 'POST',
        headers,
        body,
        proxyUrlStr: proxyUrl,
        signal: abortController.signal
      });
      clearTimeout(connectTimer);

      const status = proxyRes.statusCode || 502;
      const contentType = proxyRes.headers['content-type'] || 'application/octet-stream';
      res.writeHead(status, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache',
        'X-Accel-Buffering': 'no',
        'X-Upstream-Url': upstreamUrl,
        'X-Proxy-Used': proxyUrl
      });
      proxyRes.on('end', () => {
        writeAppLog(status >= 400 ? 'WARN' : 'INFO', 'PROXY', `代理调用完成`, {
          endpoint: endpointPath,
          model: targetModelName,
          upstreamUrl,
          route: routeLabel,
          status,
          ms: Date.now() - startMs
        });
      });
      proxyRes.on('error', (err) => {
        if (!res.writableEnded) res.end();
        if (err.name !== 'AbortError') {
          console.error('[Proxy Stream Error]', err.message);
          writeAppLog('ERROR', 'PROXY', `流式传输中断: ${err.message}`, { endpoint: endpointPath, upstreamUrl, route: routeLabel });
        }
      });
      proxyRes.pipe(res);
      return;
    }

    const upstreamRes = await fetch(upstreamUrl, {
      method: 'POST',
      headers,
      body,
      signal: abortController.signal
    });
    clearTimeout(connectTimer);

    const contentType = upstreamRes.headers.get('content-type') || 'application/octet-stream';
    res.writeHead(upstreamRes.status, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
      'X-Upstream-Url': upstreamUrl,
      'X-Proxy-Used': 'direct'
    });

    if (!upstreamRes.body) {
      res.end();
      writeAppLog(upstreamRes.status >= 400 ? 'WARN' : 'INFO', 'PROXY', '代理调用完成', {
        endpoint: endpointPath,
        model: targetModelName,
        upstreamUrl,
        route: routeLabel,
        status: upstreamRes.status,
        ms: Date.now() - startMs
      });
      return;
    }

    const nodeStream = Readable.fromWeb(upstreamRes.body);
    nodeStream.on('end', () => {
      writeAppLog(upstreamRes.status >= 400 ? 'WARN' : 'INFO', 'PROXY', '代理调用完成', {
        endpoint: endpointPath,
        model: targetModelName,
        upstreamUrl,
        route: routeLabel,
        status: upstreamRes.status,
        ms: Date.now() - startMs
      });
    });
    nodeStream.on('error', (err) => {
      if (!res.writableEnded) res.end();
      if (err.name !== 'AbortError') {
        console.error('[Proxy Stream Error]', err.message);
        writeAppLog('ERROR', 'PROXY', `流式传输中断: ${err.message}`, { endpoint: endpointPath, upstreamUrl, route: routeLabel });
      }
    });
    nodeStream.pipe(res);
  } catch (err) {
    clearTimeout(connectTimer);
    if (err.name === 'AbortError' && !timedOut) {
      writeAppLog('INFO', 'PROXY', '客户端取消请求', { endpoint: endpointPath, model: targetModelName, upstreamUrl, ms: Date.now() - startMs });
      return;
    }
    const causeMsg = err.cause ? (err.cause.message || err.cause.code || String(err.cause)) : '';
    const detail = err.statusCode === 423
      ? err.message
      : timedOut
      ? `连接上游超时 (25s) -> ${upstreamUrl}`
      : `代理请求上游失败 (${upstreamUrl || '未知地址'}): ${err.message}${causeMsg ? ` [${causeMsg}]` : ''}`;
    writeAppLog('ERROR', 'PROXY', detail, { endpoint: endpointPath, model: targetModelName, route: routeLabel, ms: Date.now() - startMs });
    if (!res.headersSent) {
      sendJson(res, err.statusCode || (timedOut ? 504 : 502), { error: detail, upstreamUrl });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.zip': 'application/zip',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4'
};

function serveStatic(req, res, pathname) {
  let relPath = pathname === '/' ? '/index.html' : pathname;
  relPath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, relPath);
  if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache'
  });
  fs.createReadStream(fullPath).pipe(res);
}

// ==================== OmniDesk 2.0 服务端纯内存运行态模型缓存 ====================
// 仅驻留 Node.js 进程内存（绝不落盘、绝不下发前端），避免 1.0 金库 15 秒自动上锁打断 2.0 连续对话与后台反思
const aiRuntimeModelCache = new Map();
let aiRuntimeCacheUpdatedAt = 0;

function refreshAiRuntimeModelCache() {
  if (isVaultEnabled() && !isVaultUnlocked()) return 0;
  const rawProviders = readProviders();
  const rawModels = readModels();
  const plainProviders = isVaultEnabled()
    ? rawProviders.map((p) => decryptRecordFromDisk(p, PROVIDER_SENSITIVE_FIELDS, vaultRuntime.key))
    : rawProviders;
  const pMap = new Map(plainProviders.map((p) => [p.id, p]));
  const plainModels = isVaultEnabled()
    ? rawModels.map((item) => decryptRecordFromDisk(item, MODEL_SENSITIVE_FIELDS, vaultRuntime.key))
    : rawModels;

  aiRuntimeModelCache.clear();
  for (const m of plainModels) {
    const hydrated = m.providerId ? hydrateModelWithProvider(m, pMap.get(m.providerId)) : m;
    aiRuntimeModelCache.set(hydrated.id, { ...hydrated });
  }
  aiRuntimeCacheUpdatedAt = Date.now();
  return aiRuntimeModelCache.size;
}

function clearAiRuntimeModelCache() {
  aiRuntimeModelCache.clear();
  aiRuntimeCacheUpdatedAt = 0;
}

// ==================== OmniDesk 2.0 模块化 AI 路由桥接 ====================
const { createAiRouter } = require('./src/routes/ai-router');
const { createReminderScheduler } = require('./src/scheduler/reminders');
const { createLearningManager } = require('./src/learning/manager');
const { createLearningStudio } = require('./src/learning/studio');

const reminderScheduler = createReminderScheduler({
  readReminders: () => readJsonArrayFile(REMINDERS_FILE),
  writeReminders: (list) => writeJsonArrayFile(REMINDERS_FILE, list),
  writeAppLog
});

/**
 * 通用结构化 JSON 大模型调用（供快速翻译、英语生词包生成、AI 口语陪练复用）
 */
async function callAssistantJson({ actionLabel = 'AI 分析', featureKey = '', enableThinking = undefined, systemPrompt, userText, overrideModelId = '', temperature = 0.3, timeoutMs = 90000 }) {
  const model = resolveAssistantModelOrThrow(actionLabel, overrideModelId);
  const upstreamUrl = buildUpstreamUrl(model.baseUrl, '/chat/completions', {
    protocol: model.protocol,
    endpoints: model.endpoints
  });
  const startMs = Date.now();
  const { resp } = await postChatCompletionWithThinking(
    model,
    upstreamUrl,
    {
      model: model.modelName,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userText }
      ],
      temperature,
      stream: false
    },
    {
      featureKey,
      enableThinking,
      timeoutMs: Math.max(15000, Number(timeoutMs) || 90000),
      logCategory: 'AI_JSON'
    }
  );
  const text = resp.buffer.toString('utf8');
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`AI 接口返回 HTTP ${resp.status}: ${text.slice(0, 200)}`);
  }
  const data = JSON.parse(text);
  let content = String(data?.choices?.[0]?.message?.content || '').trim();
  content = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const parsed = extractJsonObjectFromText(content);
  return {
    parsed,
    modelName: model.displayName || model.modelName,
    ms: Date.now() - startMs
  };
}

const learningManager = createLearningManager({
  dataDir: DATA_DIR,
  readJsonArrayFile,
  writeJsonArrayFile,
  callAssistantJson,
  writeAppLog
});

/**
 * 多模态视觉结构化 JSON 调用（供 AI 摄影拉片与个人评片室使用）
 * 优先使用 2.0 视觉槽位 / 支持 vision 的助手模型 / 模型库首个可用视觉模型
 */
async function callVisionJson({ actionLabel = 'AI 视觉分析', featureKey = 'vision_photo_review', enableThinking = undefined, systemPrompt, userText, imageDataUrl, temperature = 0.4 }) {
  const baseModel = resolveAssistantModelOrThrow(actionLabel);
  const resolved = resolveMemoModelForMultimodal(baseModel, true);
  if (!resolved.canVision) {
    const err = new Error(resolved.reason || '未检测到可用的视觉模型，请先在模型库配置并启用支持 Vision 的模型');
    if (resolved.needsVaultUnlock) err.statusCode = 423;
    throw err;
  }
  const model = resolved.model;
  const upstreamUrl = buildUpstreamUrl(model.baseUrl, '/chat/completions', {
    protocol: model.protocol,
    endpoints: model.endpoints
  });
  const startMs = Date.now();
  const { resp } = await postChatCompletionWithThinking(
    model,
    upstreamUrl,
    {
      model: model.modelName,
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: [
            { type: 'text', text: userText },
            { type: 'image_url', image_url: { url: imageDataUrl } }
          ]
        }
      ],
      temperature,
      stream: false
    },
    { featureKey, enableThinking, timeoutMs: 60000, logCategory: 'AI_VISION' }
  );
  const text = resp.buffer.toString('utf8');
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`视觉模型返回 HTTP ${resp.status}: ${text.slice(0, 220)}`);
  }
  const data = JSON.parse(text);
  let content = String(data?.choices?.[0]?.message?.content || '').trim();
  content = content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const parsed = extractJsonObjectFromText(content);
  return {
    parsed,
    usedVision: true,
    modelName: model.displayName || model.modelName,
    ms: Date.now() - startMs
  };
}

const learningStudio = createLearningStudio({
  dataDir: DATA_DIR,
  callAssistantJson,
  callVisionJson,
  httpRequestBuffer,
  getSystemProxyUrl,
  writeAppLog
});

const aiBridge = {
  sendJson,
  readJsonBody,
  writeAppLog,
  getVaultStatus,
  isVaultEnabled,
  isVaultUnlocked,
  isLockedPlaceholderStr,
  getRuntimeCacheStatus: () => ({
    cachedCount: aiRuntimeModelCache.size,
    cachedModelIds: Array.from(aiRuntimeModelCache.keys()),
    updatedAt: aiRuntimeCacheUpdatedAt,
    ready: !isVaultEnabled() || isVaultUnlocked() || aiRuntimeModelCache.size > 0
  }),
  refreshRuntimeCache: refreshAiRuntimeModelCache,
  clearRuntimeCache: () => {
    clearAiRuntimeModelCache();
    try { require('./src/email/manager').clearRuntimePasswordCache(); } catch (_) {}
    lockVault();
  },
  encryptSecretText: (plain) => (isVaultEnabled() && vaultRuntime.key ? encryptText(plain, vaultRuntime.key) : plain),
  decryptSecretText: (cipher) => (vaultRuntime.key ? decryptText(cipher, vaultRuntime.key) : cipher),
  /**
   * 将邮件附件安全保存至 1.0 随手记附件目录（data/memo-files/）
   */
  saveMemoAttachmentBuffer: (buffer, filename = 'attachment.bin', mimeType = 'application/octet-stream') => {
    if (!fs.existsSync(MEMO_FILES_DIR)) fs.mkdirSync(MEMO_FILES_DIR, { recursive: true });
    const ext = path.extname(String(filename || '')).toLowerCase() || '.bin';
    const savedName = `memo-mail-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}${ext}`;
    const fullPath = path.join(MEMO_FILES_DIR, savedName);
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    fs.writeFileSync(fullPath, buf);
    const isImage = /^image\//i.test(String(mimeType || '')) || ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext);
    return {
      name: String(filename || savedName),
      url: `/api/memo-files/${savedName}`,
      isImage,
      size: buf.length,
      mime: String(mimeType || 'application/octet-stream')
    };
  },
  /**
   * 邮件转存为 1.0 随手记
   */
  createMemoFromEmail: ({ content, attachments = [] }) => {
    const list = readJsonArrayFile(MEMOS_FILE);
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const item = {
      id: `memo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      content: String(content || ''),
      tags: extractMemoTags(content || ''),
      attachments: Array.isArray(attachments) ? attachments : [],
      date: dateStr,
      pinned: false,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    list.unshift(item);
    writeJsonArrayFile(MEMOS_FILE, list);
    writeAppLog('INFO', 'MEMO', '邮件自动转存随手记', { id: item.id, attachments: item.attachments.length });
    return item;
  },
  /**
   * 邮件转随手记后自动执行 AI 提醒意图分析并写入 1.0 定时提醒
   */
  detectAndCreateRemindersFromEmail: async (content, attachments = [], sourceMemoId = '') => {
    const aiOut = await callAssistantDetectReminder(content, attachments);
    const remList = Array.isArray(aiOut?.reminders) && aiOut.reminders.length
      ? aiOut.reminders
      : (aiOut?.isReminder && aiOut?.remindAt ? [aiOut] : []);
    if (!remList.length) return { createdCount: 0 };

    const existing = readJsonArrayFile(REMINDERS_FILE);
    let createdCount = 0;
    for (const r of remList) {
      const parsedMs = new Date(r.remindAt).getTime();
      if (Number.isNaN(parsedMs)) continue;
      const dup = existing.find((x) => x.status === 'pending' && x.remindAt === r.remindAt && x.title === r.title);
      if (dup) continue;
      existing.unshift({
        id: `rem_${uid()}`,
        title: r.title,
        content: r.content || '',
        remindAt: r.remindAt,
        remindAtMs: parsedMs,
        repeat: ['none', 'daily', 'weekly', 'monthly'].includes(r.repeat) ? r.repeat : 'none',
        status: 'pending',
        source: 'memo-ai',
        sourceMemoId,
        emailNotify: false,
        acknowledgedAt: 0,
        emailSentAt: 0,
        createdAt: Date.now(),
        triggeredAt: 0
      });
      createdCount++;
    }
    if (createdCount > 0) writeJsonArrayFile(REMINDERS_FILE, existing);
    return { createdCount };
  },
  getRemindersRaw: () => readJsonArrayFile(REMINDERS_FILE),
  markReminderEmailSent: (remId) => {
    const list = readJsonArrayFile(REMINDERS_FILE);
    const target = list.find((r) => r.id === remId);
    if (!target) return false;
    target.emailSentAt = Date.now();
    writeJsonArrayFile(REMINDERS_FILE, list);
    return true;
  },
  getSystemProxyUrl: () => getSystemProxyUrl(false),
  buildUpstreamUrl,
  requestViaHttpProxy,
  /**
   * 获取 1.0 模型列表：
   * - includeSecrets=false：始终返回前端安全脱敏视图，防 F12 泄露
   * - includeSecrets=true：优先用当前已解锁金库解密并刷新内存托管；若 1.0 金库已自动上锁但内存中已有托管快照，则无缝复用内存快照
   */
  getModels({ includeSecrets = false } = {}) {
    const rawModels = readModels();
    const rawProviders = readProviders();
    if (!includeSecrets) {
      const clientModels = prepareListForClient(rawModels, MODEL_SENSITIVE_FIELDS);
      const clientProviders = prepareListForClient(rawProviders, PROVIDER_SENSITIVE_FIELDS);
      const pMap = new Map(clientProviders.map((p) => [p.id, p]));
      return clientModels.map((m) => (m.providerId ? hydrateModelWithProvider(m, pMap.get(m.providerId)) : m));
    }
    if (isVaultEnabled() && !isVaultUnlocked()) {
      if (aiRuntimeModelCache.size > 0) {
        return rawModels.map((item) => aiRuntimeModelCache.get(item.id) || maskRecordForLockedClient(item, MODEL_SENSITIVE_FIELDS));
      }
      return rawModels.map((item) => maskRecordForLockedClient(item, MODEL_SENSITIVE_FIELDS));
    }
    if (isVaultEnabled()) {
      touchVaultUnlock();
      refreshAiRuntimeModelCache();
      return Array.from(aiRuntimeModelCache.values());
    }
    const pMap = new Map(rawProviders.map((p) => [p.id, p]));
    return rawModels.map((m) => (m.providerId ? hydrateModelWithProvider(m, pMap.get(m.providerId)) : m));
  },
  getModelById(id, { includeSecrets = false } = {}) {
    if (!id) return null;
    const list = this.getModels({ includeSecrets });
    return list.find((m) => m.id === id) || null;
  },
  /**
   * 供 2.0 内置 1.0 数据联动工具只读查询（随手记、提醒、物品、订阅）
   */
  getLegacyDataSnapshot() {
    return {
      memos: readJsonArrayFile(MEMOS_FILE),
      reminders: readJsonArrayFile(REMINDERS_FILE),
      assets: readJsonArrayFile(ASSETS_FILE),
      vpnSubs: prepareListForClient(readVpnSubs(), VPN_SENSITIVE_FIELDS),
      softwareSubs: prepareListForClient(readJsonArrayFile(SOFTWARE_FILE), SOFTWARE_SENSITIVE_FIELDS)
    };
  }
};

const handleAiRoute = createAiRouter(aiBridge);

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  try {
    // OmniDesk 2.0 AI 路由优先分发（/api/ai/*）
    if (pathname.startsWith('/api/ai')) {
      const handled = await handleAiRoute(req, res, pathname, urlObj);
      if (handled) return;
    }

    // Health endpoint
    if (req.method === 'GET' && pathname === '/api/health') {
      ensureDataFile();
      return sendJson(res, 200, {
        ok: true,
        port: PORT,
        dataFile: DATA_FILE,
        backupFile: BACKUP_FILE,
        logFile: APP_LOG_FILE,
        logSizeBytes: getAppLogSizeBytes(),
        logMaxBytes: LOG_MAX_FILE_BYTES * 2,
        count: readModels().length,
        systemProxy: getSystemProxyUrl(true),
        vault: getVaultStatus()
      });
    }

    // ==================== 方案 B：敏感字段加密金库控制接口 ====================
    if (req.method === 'GET' && pathname === '/api/vault/status') {
      return sendJson(res, 200, getVaultStatus());
    }
    if (req.method === 'POST' && pathname === '/api/vault/setup') {
      const body = await readJsonBody(req);
      const pwd = String(body.password || '');
      if (pwd.length < 4) return sendJson(res, 400, { error: '主密码长度至少为 4 位' });
      const s = readSettings();
      if (s.vault?.enabled) return sendJson(res, 400, { error: '加密金库已开启，如需修改请使用修改主密码功能' });

      const salt = crypto.randomBytes(32).toString('hex');
      const key = deriveVaultKey(pwd, salt);
      const verifyToken = encryptText(VAULT_VERIFY_PLAIN, key);
      const autoLockSeconds = Math.max(10, Number(body.autoLockSeconds) || 15);
      s.vault = { enabled: true, salt, verifyToken, autoLockSeconds };
      writeSettings(s);

      vaultRuntime.key = key;
      touchVaultUnlock();
      encryptAllSensitiveStores(key);
      writeAppLog('INFO', 'VAULT', '已启用敏感字段加密金库并加密现有数据', { autoLockSeconds });
      return sendJson(res, 200, { ok: true, vault: getVaultStatus() });
    }
    if (req.method === 'POST' && pathname === '/api/vault/unlock') {
      const body = await readJsonBody(req);
      try {
        const key = verifyPasswordAndDerive(body.password || '');
        vaultRuntime.key = key;
        touchVaultUnlock();
        refreshAiRuntimeModelCache();
        try { require('./src/email/manager').refreshRuntimePasswordIfUnlocked(aiBridge); } catch (_) {}
        writeAppLog('INFO', 'VAULT', '加密金库已解锁并同步 2.0 内存运行态模型与邮箱缓存');
        return sendJson(res, 200, { ok: true, vault: getVaultStatus(), runtimeCache: aiBridge.getRuntimeCacheStatus() });
      } catch (err) {
        writeAppLog('WARN', 'VAULT', '加密金库解锁失败（密码错误）');
        return sendJson(res, 401, { error: err.message });
      }
    }
    if (req.method === 'POST' && pathname === '/api/vault/lock') {
      lockVault();
      writeAppLog('INFO', 'VAULT', '加密金库已锁定');
      return sendJson(res, 200, { ok: true, vault: getVaultStatus() });
    }
    if (req.method === 'POST' && pathname === '/api/vault/touch') {
      if (isVaultUnlocked()) touchVaultUnlock();
      return sendJson(res, 200, getVaultStatus());
    }
    if (req.method === 'POST' && pathname === '/api/vault/disable') {
      const body = await readJsonBody(req);
      try {
        const key = verifyPasswordAndDerive(body.password || '');
        decryptAllSensitiveStores(key);
        const s = readSettings();
        s.vault = { enabled: false, salt: '', verifyToken: '', autoLockSeconds: s.vault?.autoLockSeconds || 15 };
        writeSettings(s);
        lockVault();
        writeAppLog('INFO', 'VAULT', '已验证主密码并关闭加密金库（数据已还原为明文）');
        return sendJson(res, 200, { ok: true, vault: getVaultStatus() });
      } catch (err) {
        return sendJson(res, 401, { error: err.message });
      }
    }
    if (req.method === 'POST' && pathname === '/api/vault/change-password') {
      const body = await readJsonBody(req);
      const newPwd = String(body.newPassword || '');
      if (newPwd.length < 4) return sendJson(res, 400, { error: '新主密码长度至少为 4 位' });
      try {
        const oldKey = verifyPasswordAndDerive(body.oldPassword || '');
        decryptAllSensitiveStores(oldKey);
        const newSalt = crypto.randomBytes(32).toString('hex');
        const newKey = deriveVaultKey(newPwd, newSalt);
        const s = readSettings();
        s.vault = {
          enabled: true,
          salt: newSalt,
          verifyToken: encryptText(VAULT_VERIFY_PLAIN, newKey),
          autoLockSeconds: Math.max(10, Number(body.autoLockSeconds) || s.vault?.autoLockSeconds || 15)
        };
        writeSettings(s);
        vaultRuntime.key = newKey;
        touchVaultUnlock();
        encryptAllSensitiveStores(newKey);
        writeAppLog('INFO', 'VAULT', '已更换金库主密码并重新加密全部敏感字段');
        return sendJson(res, 200, { ok: true, vault: getVaultStatus() });
      } catch (err) {
        return sendJson(res, 401, { error: err.message });
      }
    }

    // ==================== Providers (服务商两级管理) ====================
    if (req.method === 'GET' && pathname === '/api/providers') {
      return sendJson(res, 200, {
        providers: prepareListForClient(readProviders(), PROVIDER_SENSITIVE_FIELDS),
        vault: getVaultStatus()
      });
    }

    if (req.method === 'POST' && pathname === '/api/providers') {
      if (isVaultEnabled() && !isVaultUnlocked()) {
        return sendJson(res, 423, { error: '加密金库已锁定，请先输入主密码解锁后再添加服务商' });
      }
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      const baseUrl = normalizeBaseUrl(body.baseUrl || '');
      if (!name || !baseUrl) {
        return sendJson(res, 400, { error: '请填写服务商名称与 API Base URL' });
      }
      const rawProviders = readProviders();
      const providers = isVaultEnabled()
        ? rawProviders.map(p => decryptRecordFromDisk(p, PROVIDER_SENSITIVE_FIELDS, vaultRuntime.key))
        : rawProviders;
      const protocol = resolveProtocol(body.protocol, baseUrl);
      const record = {
        id: body.id || `prv_${uid()}`,
        name,
        protocol,
        baseUrl,
        apiKey: String(body.apiKey || '').trim(),
        sourceUrl: body.sourceUrl ? normalizeBaseUrl(body.sourceUrl) : '',
        quota: String(body.quota || '未填写').trim(),
        createdAt: String(body.createdAt || getLocalDateStr()).trim(),
        expiresAt: String(body.expiresAt || '').trim(),
        useProxy: Boolean(body.useProxy),
        endpoints: sanitizeEndpointsMap(body.endpoints),
        notes: String(body.notes || '').trim()
      };
      providers.unshift(record);
      const toDisk = isVaultEnabled()
        ? providers.map(p => encryptRecordForDisk(p, PROVIDER_SENSITIVE_FIELDS, vaultRuntime.key))
        : providers;
      writeProviders(toDisk);
      writeAppLog('INFO', 'PROVIDER', '新增服务商', { id: record.id, name: record.name, protocol: record.protocol });
      return sendJson(res, 201, {
        provider: record,
        providers,
        models: prepareModelsForClient()
      });
    }

    const providerMatch = pathname.match(/^\/api\/providers\/([^/]+)$/);
    if (providerMatch) {
      const pid = decodeURIComponent(providerMatch[1]);
      const rawDiskProviders = readProviders();
      const idx = rawDiskProviders.findIndex(p => p.id === pid);

      if (req.method === 'PUT' || req.method === 'PATCH') {
        if (idx === -1) return sendJson(res, 404, { error: '服务商不存在' });
        if (isVaultEnabled() && !isVaultUnlocked()) {
          return sendJson(res, 423, { error: '加密金库已锁定，请先输入主密码解锁后再编辑服务商' });
        }
        const patch = await readJsonBody(req);
        const cur = isVaultEnabled()
          ? decryptRecordFromDisk(rawDiskProviders[idx], PROVIDER_SENSITIVE_FIELDS, vaultRuntime.key)
          : rawDiskProviders[idx];
        const nextBaseUrl = (patch.baseUrl !== undefined && patch.baseUrl !== LOCKED_PLACEHOLDER)
          ? normalizeBaseUrl(patch.baseUrl)
          : cur.baseUrl;
        const nextApiKey = (patch.apiKey !== undefined && patch.apiKey !== LOCKED_PLACEHOLDER)
          ? String(patch.apiKey || '').trim()
          : cur.apiKey;
        const updated = {
          ...cur,
          ...patch,
          id: cur.id,
          name: patch.name !== undefined ? String(patch.name).trim() || cur.name : cur.name,
          baseUrl: nextBaseUrl,
          apiKey: nextApiKey,
          protocol: resolveProtocol(patch.protocol !== undefined ? patch.protocol : cur.protocol, nextBaseUrl),
          sourceUrl: patch.sourceUrl !== undefined ? (patch.sourceUrl ? normalizeBaseUrl(patch.sourceUrl) : '') : (cur.sourceUrl || ''),
          useProxy: patch.useProxy !== undefined ? Boolean(patch.useProxy) : Boolean(cur.useProxy),
          endpoints: patch.endpoints !== undefined ? sanitizeEndpointsMap(patch.endpoints) : sanitizeEndpointsMap(cur.endpoints)
        };
        rawDiskProviders[idx] = isVaultEnabled()
          ? encryptRecordForDisk(updated, PROVIDER_SENSITIVE_FIELDS, vaultRuntime.key)
          : updated;
        writeProviders(rawDiskProviders);
        syncAssistantRuntimeIfNeeded('', updated.id, '');
        writeAppLog('INFO', 'PROVIDER', '更新服务商配置', { id: updated.id, name: updated.name, protocol: updated.protocol });
        return sendJson(res, 200, {
          provider: updated,
          providers: prepareListForClient(rawDiskProviders, PROVIDER_SENSITIVE_FIELDS),
          models: prepareModelsForClient()
        });
      }

      if (req.method === 'DELETE') {
        if (idx === -1) return sendJson(res, 404, { error: '服务商不存在' });
        const cascade = urlObj.searchParams.get('cascade') === '1';
        if (isVaultEnabled() && !isVaultUnlocked()) {
          return sendJson(res, 423, { error: '加密金库已锁定，请先输入主密码解锁后再删除服务商' });
        }
        const removed = isVaultEnabled()
          ? decryptRecordFromDisk(rawDiskProviders[idx], PROVIDER_SENSITIVE_FIELDS, vaultRuntime.key)
          : rawDiskProviders[idx];
        rawDiskProviders.splice(idx, 1);
        writeProviders(rawDiskProviders);

        // 处理旗下模型：cascade=1 一并删除；否则将服务商配置固化到模型转为独立配置，防止丢失
        const rawDiskModels = readModels();
        let plainModels = isVaultEnabled()
          ? rawDiskModels.map(m => decryptRecordFromDisk(m, MODEL_SENSITIVE_FIELDS, vaultRuntime.key))
          : rawDiskModels;
        if (cascade) {
          plainModels = plainModels.filter(m => m.providerId !== pid);
        } else {
          plainModels = plainModels.map(m => {
            if (m.providerId !== pid) return m;
            const merged = hydrateModelWithProvider(m, removed);
            delete merged.providerId;
            delete merged.providerName;
            return merged;
          });
        }
        const modelsToDisk = isVaultEnabled()
          ? plainModels.map(m => encryptRecordForDisk(m, MODEL_SENSITIVE_FIELDS, vaultRuntime.key))
          : plainModels;
        writeModels(modelsToDisk);
        writeAppLog('INFO', 'PROVIDER', cascade ? '删除服务商及旗下模型' : '删除服务商（旗下模型已转为独立配置）', { id: pid, name: removed.name });
        return sendJson(res, 200, {
          ok: true,
          id: pid,
          providers: prepareListForClient(rawDiskProviders, PROVIDER_SENSITIVE_FIELDS),
          models: prepareModelsForClient()
        });
      }
    }

    // List models (锁定态不向前端下发敏感明文，防止 F12 偷窥；已绑定服务商的模型自动合并最新服务商配置)
    if (req.method === 'GET' && pathname === '/api/models') {
      return sendJson(res, 200, {
        models: prepareModelsForClient(),
        providers: prepareListForClient(readProviders(), PROVIDER_SENSITIVE_FIELDS),
        dataFile: DATA_FILE,
        vault: getVaultStatus()
      });
    }

    // Create single or batch models (with duplicate check + vault encrypt)
    if (req.method === 'POST' && pathname === '/api/models') {
      if (isVaultEnabled() && !isVaultUnlocked()) {
        return sendJson(res, 423, { error: '加密金库已锁定，请先输入主密码解锁后再添加模型' });
      }
      const body = await readJsonBody(req);
      const rawDiskModels = readModels();
      const models = isVaultEnabled()
        ? rawDiskModels.map(m => decryptRecordFromDisk(m, MODEL_SENSITIVE_FIELDS, vaultRuntime.key))
        : rawDiskModels;
      const plainProviders = isVaultEnabled()
        ? readProviders().map(p => decryptRecordFromDisk(p, PROVIDER_SENSITIVE_FIELDS, vaultRuntime.key))
        : readProviders();
      const providerMap = new Map(plainProviders.map(p => [p.id, p]));
      const isBatch = Array.isArray(body.models);
      const items = isBatch ? body.models : [body];
      const existingMap = new Map(models.map((m) => {
        const eff = m.providerId ? hydrateModelWithProvider(m, providerMap.get(m.providerId)) : m;
        return [getExactDuplicateFingerprint(eff), eff];
      }));
      const created = [];
      const skipped = [];

      for (const item of items) {
        if (!item || !item.modelName) continue;
        const prov = item.providerId ? providerMap.get(String(item.providerId).trim()) : null;
        const effectiveItem = prov ? hydrateModelWithProvider(item, prov) : item;
        const fp = getExactDuplicateFingerprint(effectiveItem);
        const dup = existingMap.get(fp);
        if (dup) {
          if (!isBatch) {
            return sendJson(res, 409, {
              error: `检测到完全重复的模型配置（与已有「${dup.displayName}」的 URL、模型 ID 和 API Key 完全一致），已阻止重复添加`,
              duplicateOf: dup.id
            });
          }
          skipped.push({ displayName: item.displayName || item.modelName, duplicateOf: dup.displayName });
          continue;
        }
        const normalizedTypes = normalizeModelTypes(item.modelTypes, item.modelType || 'chat');
        const resolvedBaseUrl = prov ? prov.baseUrl : normalizeBaseUrl(item.baseUrl || '');
        const resolvedApiKey = prov ? prov.apiKey : String(item.apiKey || '').trim();
        const record = {
          id: item.id || uid(),
          providerId: prov ? prov.id : '',
          displayName: item.displayName || item.modelName,
          modelName: String(item.modelName).trim(),
          modelType: normalizedTypes[0],
          modelTypes: normalizedTypes,
          protocol: resolveProtocol(item.protocol || prov?.protocol, resolvedBaseUrl),
          endpoints: sanitizeEndpointsMap(item.endpoints),
          baseUrl: resolvedBaseUrl,
          apiKey: resolvedApiKey,
          source: prov ? prov.name : String(item.source || '未分类').trim(),
          sourceUrl: prov ? (prov.sourceUrl || '') : (item.sourceUrl ? normalizeBaseUrl(item.sourceUrl) : ''),
          quota: String(item.quota || prov?.quota || '未填写').trim(),
          createdAt: String(item.createdAt || getLocalDateStr()).trim(),
          expiresAt: String(item.expiresAt || prov?.expiresAt || '').trim(),
          notes: String(item.notes || '').trim(),
          thinkingControl: sanitizeThinkingControl(item.thinkingControl),
          useProxy: prov ? Boolean(prov.useProxy) : Boolean(item.useProxy),
          isDemo: Boolean(item.isDemo),
          demoProfile: item.demoProfile || undefined,
          status: item.status || 'untested',
          lastTtft: item.lastTtft || 0,
          lastTps: item.lastTps || 0,
          lastError: item.lastError || '',
          lastChecked: item.lastChecked || 0
        };
        models.unshift(record);
        existingMap.set(fp, prov ? hydrateModelWithProvider(record, prov) : record);
        created.push(prov ? hydrateModelWithProvider(record, prov) : record);
      }
      const toDisk = isVaultEnabled()
        ? models.map(m => encryptRecordForDisk(m, MODEL_SENSITIVE_FIELDS, vaultRuntime.key))
        : models;
      writeModels(toDisk);
      writeAppLog('INFO', 'MODEL', isBatch ? '批量导入模型' : '新增模型', {
        created: created.length,
        skipped: skipped.length,
        names: created.slice(0, 5).map(m => m.displayName)
      });
      return sendJson(res, 201, { created, skipped, models: prepareModelsForClient() });
    }

    // Update or Delete model by ID
    const modelMatch = pathname.match(/^\/api\/models\/([^/]+)$/);
    if (modelMatch) {
      const id = decodeURIComponent(modelMatch[1]);
      const rawDiskModels = readModels();
      const idx = rawDiskModels.findIndex((m) => m.id === id);

      if (req.method === 'PUT' || req.method === 'PATCH') {
        if (idx === -1) return sendJson(res, 404, { error: '模型不存在' });
        const patch = await readJsonBody(req);
        const touchesSensitive = MODEL_SENSITIVE_FIELDS.some(f => patch[f] !== undefined) || patch.providerId !== undefined;
        if (touchesSensitive && isVaultEnabled() && !isVaultUnlocked()) {
          return sendJson(res, 423, { error: '加密金库已锁定，请先输入主密码解锁后再编辑敏感配置' });
        }
        const currentPlain = isVaultEnabled() && isVaultUnlocked()
          ? decryptRecordFromDisk(rawDiskModels[idx], MODEL_SENSITIVE_FIELDS, vaultRuntime.key)
          : rawDiskModels[idx];
        const nextTypes = (patch.modelTypes !== undefined || patch.modelType !== undefined)
          ? normalizeModelTypes(patch.modelTypes, patch.modelType)
          : normalizeModelTypes(currentPlain.modelTypes, currentPlain.modelType);
        const nextProviderId = patch.providerId !== undefined ? String(patch.providerId || '').trim() : (currentPlain.providerId || '');
        const plainProviders = (isVaultEnabled() && isVaultUnlocked())
          ? readProviders().map(p => decryptRecordFromDisk(p, PROVIDER_SENSITIVE_FIELDS, vaultRuntime.key))
          : (!isVaultEnabled() ? readProviders() : []);
        const providerMap = new Map(plainProviders.map(p => [p.id, p]));
        const targetProv = nextProviderId ? providerMap.get(nextProviderId) : null;
        const resolvedBase = targetProv
          ? targetProv.baseUrl
          : (patch.baseUrl !== undefined && patch.baseUrl !== LOCKED_PLACEHOLDER ? normalizeBaseUrl(patch.baseUrl) : currentPlain.baseUrl);
        const resolvedKey = targetProv
          ? targetProv.apiKey
          : (patch.apiKey !== undefined && patch.apiKey !== LOCKED_PLACEHOLDER ? String(patch.apiKey || '').trim() : currentPlain.apiKey);
        const resolvedModelName = (patch.modelName !== undefined && patch.modelName !== LOCKED_PLACEHOLDER)
          ? String(patch.modelName).trim()
          : currentPlain.modelName;
        const updated = {
          ...currentPlain,
          ...patch,
          id: currentPlain.id,
          providerId: targetProv ? targetProv.id : '',
          modelName: resolvedModelName,
          modelType: nextTypes[0],
          modelTypes: nextTypes,
          protocol: resolveProtocol(patch.protocol !== undefined ? patch.protocol : (targetProv?.protocol || currentPlain.protocol), resolvedBase),
          endpoints: patch.endpoints !== undefined ? sanitizeEndpointsMap(patch.endpoints) : sanitizeEndpointsMap(currentPlain.endpoints),
          baseUrl: resolvedBase,
          apiKey: resolvedKey,
          source: targetProv ? targetProv.name : (patch.source !== undefined ? patch.source : currentPlain.source),
          sourceUrl: targetProv ? (targetProv.sourceUrl || '') : (patch.sourceUrl !== undefined ? (patch.sourceUrl ? normalizeBaseUrl(patch.sourceUrl) : '') : (currentPlain.sourceUrl || '')),
          thinkingControl: patch.thinkingControl !== undefined ? sanitizeThinkingControl(patch.thinkingControl) : sanitizeThinkingControl(currentPlain.thinkingControl),
          useProxy: targetProv ? Boolean(targetProv.useProxy) : (patch.useProxy !== undefined ? Boolean(patch.useProxy) : Boolean(currentPlain.useProxy))
        };
        // 如果编辑了核心连接信息，检查是否与其他已有模型完全重复
        if (touchesSensitive) {
          const plainAll = isVaultEnabled()
            ? rawDiskModels.map(m => decryptRecordFromDisk(m, MODEL_SENSITIVE_FIELDS, vaultRuntime.key))
            : rawDiskModels;
          const effUpdated = targetProv ? hydrateModelWithProvider(updated, targetProv) : updated;
          const newFp = getExactDuplicateFingerprint(effUpdated);
          const dup = plainAll.find((m, i) => {
            if (i === idx) return false;
            const effM = m.providerId ? hydrateModelWithProvider(m, providerMap.get(m.providerId)) : m;
            return getExactDuplicateFingerprint(effM) === newFp;
          });
          if (dup) {
            return sendJson(res, 409, {
              error: `修改后的配置与已有模型「${dup.displayName}」完全重复（URL、模型 ID 和 API Key 一致），已阻止保存`,
              duplicateOf: dup.id
            });
          }
        }
        rawDiskModels[idx] = (isVaultEnabled() && isVaultUnlocked())
          ? encryptRecordForDisk(updated, MODEL_SENSITIVE_FIELDS, vaultRuntime.key)
          : updated;
        writeModels(rawDiskModels);
        syncAssistantRuntimeIfNeeded(updated.id, '', '');
        const isPingOnly = Object.keys(patch).every(k => ['status', 'lastTtft', 'lastTps', 'lastError', 'lastChecked'].includes(k));
        writeAppLog('INFO', 'MODEL', isPingOnly ? '更新模型测活状态' : '编辑模型配置', {
          id: updated.id,
          displayName: updated.displayName,
          modelType: updated.modelType,
          providerId: updated.providerId || undefined,
          status: isPingOnly ? updated.status : undefined
        });
        const clientModel = (isVaultEnabled() && !isVaultUnlocked())
          ? maskRecordForLockedClient(updated, MODEL_SENSITIVE_FIELDS)
          : (targetProv ? hydrateModelWithProvider(updated, targetProv) : hydrateModelWithProvider(updated, null));
        return sendJson(res, 200, { model: clientModel });
      }

      if (req.method === 'DELETE') {
        if (idx === -1) return sendJson(res, 404, { error: '模型不存在' });
        const removed = rawDiskModels[idx];
        rawDiskModels.splice(idx, 1);
        writeModels(rawDiskModels);
        syncAssistantRuntimeIfNeeded('', '', id);
        writeAppLog('INFO', 'MODEL', '删除模型配置', { id: removed.id, displayName: removed.displayName });
        return sendJson(res, 200, { ok: true, id });
      }
    }

    // Call Examples CRUD（保存常用请求参数与调用示例）
    if (req.method === 'GET' && pathname === '/api/examples') {
      return sendJson(res, 200, { examples: readExamples(), examplesFile: EXAMPLES_FILE });
    }
    if (req.method === 'POST' && pathname === '/api/examples') {
      const body = await readJsonBody(req);
      if (!body || !body.title) return sendJson(res, 400, { error: '示例名称不能为空' });
      const examples = readExamples();
      const record = {
        id: body.id || uid('ex'),
        title: String(body.title).trim(),
        mode: String(body.mode || 'chat').trim(),
        endpointPath: String(body.endpointPath || '/chat/completions').trim(),
        modelId: String(body.modelId || '').trim(),
        modelDisplay: String(body.modelDisplay || '').trim(),
        url: String(body.url || '').trim(),
        useProxy: Boolean(body.useProxy),
        payload: body.payload || {},
        notes: String(body.notes || '').trim(),
        createdAt: Date.now()
      };
      examples.unshift(record);
      writeExamples(examples);
      writeAppLog('INFO', 'EXAMPLE', '保存调用示例', { id: record.id, title: record.title, mode: record.mode, endpoint: record.endpointPath });
      return sendJson(res, 201, { created: record, examples });
    }
    const exampleMatch = pathname.match(/^\/api\/examples\/([^/]+)$/);
    if (exampleMatch && req.method === 'DELETE') {
      const id = decodeURIComponent(exampleMatch[1]);
      const examples = readExamples();
      const idx = examples.findIndex((x) => x.id === id);
      if (idx === -1) return sendJson(res, 404, { error: '示例不存在' });
      const removed = examples[idx];
      examples.splice(idx, 1);
      writeExamples(examples);
      writeAppLog('INFO', 'EXAMPLE', '删除调用示例', { id: removed.id, title: removed.title });
      return sendJson(res, 200, { ok: true, id, examples });
    }

    // VPN Subscriptions CRUD & Live Fetch (支持方案 B 敏感字段加密与锁定脱敏)
    if (req.method === 'GET' && pathname === '/api/vpn/subs') {
      return sendJson(res, 200, {
        subs: prepareListForClient(readVpnSubs(), VPN_SENSITIVE_FIELDS),
        subsFile: VPN_SUBS_FILE,
        vault: getVaultStatus()
      });
    }
    if (req.method === 'POST' && pathname === '/api/vpn/subs') {
      if (isVaultEnabled() && !isVaultUnlocked()) {
        return sendJson(res, 423, { error: '加密金库已锁定，请先输入主密码解锁后再添加订阅' });
      }
      const body = await readJsonBody(req);
      if (!body || (!body.airportName && !body.airportUrl)) {
        return sendJson(res, 400, { error: '请填写机场名称或机场地址' });
      }
      const rawSubs = readVpnSubs();
      const record = {
        id: body.id || uid('vpn'),
        airportName: String(body.airportName || '').trim(),
        airportUrl: body.airportUrl ? normalizeBaseUrl(body.airportUrl) : '',
        accountLabel: String(body.accountLabel || '默认订阅').trim(),
        username: String(body.username || '').trim(),
        password: String(body.password || '').trim(),
        subUrlDirect: body.subUrlDirect ? normalizeBaseUrl(body.subUrlDirect) : '',
        subUrlProxy: body.subUrlProxy ? normalizeBaseUrl(body.subUrlProxy) : '',
        createdAt: String(body.createdAt || getLocalDateStr()).trim(),
        expiresAt: String(body.expiresAt || '').trim(),
        couponCode: String(body.couponCode || '').trim(),
        renewCycle: String(body.renewCycle || 'manual').trim(),
        nextRenewAt: String(body.nextRenewAt || '').trim(),
        price: String(body.price || '').trim(),
        notes: String(body.notes || '').trim(),
        lastCheckStatus: body.lastCheckStatus || 'untested',
        lastCheckMs: body.lastCheckMs || 0,
        lastCheckTime: body.lastCheckTime || 0,
        lastNodeCount: body.lastNodeCount || 0,
        lastTrafficSummary: body.lastTrafficSummary || '',
        lastCheckError: body.lastCheckError || ''
      };
      const diskRec = isVaultEnabled() ? encryptRecordForDisk(record, VPN_SENSITIVE_FIELDS, vaultRuntime.key) : record;
      rawSubs.unshift(diskRec);
      writeVpnSubs(rawSubs);
      writeAppLog('INFO', 'VPN', '新增 VPN 订阅配置', { id: record.id, airportName: record.airportName, accountLabel: record.accountLabel });
      return sendJson(res, 201, { created: record, subs: prepareListForClient(rawSubs, VPN_SENSITIVE_FIELDS) });
    }
    const vpnMatch = pathname.match(/^\/api\/vpn\/subs\/([^/]+)$/);
    if (vpnMatch) {
      const id = decodeURIComponent(vpnMatch[1]);
      const rawSubs = readVpnSubs();
      const idx = rawSubs.findIndex((s) => s.id === id);
      if (req.method === 'PUT' || req.method === 'PATCH') {
        if (idx === -1) return sendJson(res, 404, { error: '订阅记录不存在' });
        const patch = await readJsonBody(req);
        const touchesSensitive = VPN_SENSITIVE_FIELDS.some(f => patch[f] !== undefined);
        if (touchesSensitive && isVaultEnabled() && !isVaultUnlocked()) {
          return sendJson(res, 423, { error: '加密金库已锁定，请先输入主密码解锁后再编辑敏感信息' });
        }
        const currentPlain = (isVaultEnabled() && isVaultUnlocked())
          ? decryptRecordFromDisk(rawSubs[idx], VPN_SENSITIVE_FIELDS, vaultRuntime.key)
          : rawSubs[idx];
        const updated = {
          ...currentPlain,
          ...patch,
          id: currentPlain.id,
          airportUrl: patch.airportUrl !== undefined ? (patch.airportUrl ? normalizeBaseUrl(patch.airportUrl) : '') : currentPlain.airportUrl,
          subUrlDirect: patch.subUrlDirect !== undefined ? (patch.subUrlDirect ? normalizeBaseUrl(patch.subUrlDirect) : '') : currentPlain.subUrlDirect,
          subUrlProxy: patch.subUrlProxy !== undefined ? (patch.subUrlProxy ? normalizeBaseUrl(patch.subUrlProxy) : '') : currentPlain.subUrlProxy
        };
        rawSubs[idx] = (isVaultEnabled() && isVaultUnlocked())
          ? encryptRecordForDisk(updated, VPN_SENSITIVE_FIELDS, vaultRuntime.key)
          : updated;
        writeVpnSubs(rawSubs);
        const isCheckOnly = Object.keys(patch).every(k => k.startsWith('last'));
        writeAppLog('INFO', 'VPN', isCheckOnly ? '更新 VPN 订阅检查状态' : '编辑 VPN 订阅配置', {
          id: updated.id,
          airportName: updated.airportName,
          accountLabel: updated.accountLabel
        });
        const clientSub = (isVaultEnabled() && !isVaultUnlocked())
          ? maskRecordForLockedClient(updated, VPN_SENSITIVE_FIELDS)
          : updated;
        return sendJson(res, 200, { sub: clientSub, subs: prepareListForClient(rawSubs, VPN_SENSITIVE_FIELDS) });
      }
      if (req.method === 'DELETE') {
        if (idx === -1) return sendJson(res, 404, { error: '订阅记录不存在' });
        const removed = rawSubs[idx];
        rawSubs.splice(idx, 1);
        writeVpnSubs(rawSubs);
        writeAppLog('INFO', 'VPN', '删除 VPN 订阅配置', { id: removed.id, airportName: removed.airportName, accountLabel: removed.accountLabel });
        return sendJson(res, 200, { ok: true, id, subs: prepareListForClient(rawSubs, VPN_SENSITIVE_FIELDS) });
      }
    }
    if (req.method === 'POST' && pathname === '/api/vpn/fetch-sub') {
      const body = await readJsonBody(req);
      const useProxy = Boolean(body.useProxy);
      let targetUrl = String(body.url || '').trim();
      if (targetUrl === LOCKED_PLACEHOLDER) targetUrl = '';
      let airportHint = '';
      if (!targetUrl && body.subId) {
        let found = readVpnSubs().find(s => s.id === body.subId);
        if (found) {
          if (isVaultEnabled()) {
            if (!isVaultUnlocked()) return sendJson(res, 423, { ok: false, error: '加密金库已锁定，请先输入主密码解锁后再拉取订阅' });
            found = decryptRecordFromDisk(found, VPN_SENSITIVE_FIELDS, vaultRuntime.key);
          }
          airportHint = found.airportName || found.airportUrl;
          targetUrl = body.urlKind === 'proxy'
            ? (found.subUrlProxy || found.subUrlDirect)
            : (found.subUrlDirect || found.subUrlProxy);
        }
      }
      if (!targetUrl) return sendJson(res, 400, { error: '缺少可拉取的订阅地址' });
      try {
        const result = await fetchVpnSubscription(targetUrl, {
          useProxy,
          userAgent: body.userAgent || 'ClashForWindows/0.20.39'
        });
        writeAppLog(result.ok ? 'INFO' : 'WARN', 'VPN', '拉取订阅内容完成', {
          airport: airportHint || new URL(normalizeBaseUrl(targetUrl)).hostname,
          route: result.route,
          status: result.status,
          ms: result.ms,
          nodes: result.nodeCount,
          format: result.format
        });
        return sendJson(res, 200, result);
      } catch (err) {
        writeAppLog('ERROR', 'VPN', err.message, { airport: airportHint, useProxy });
        return sendJson(res, 502, { ok: false, error: err.message });
      }
    }

    // ==================== Memos 随手记 CRUD & 图片/文件上传 ====================
    if (req.method === 'POST' && pathname === '/api/memos/upload') {
      const body = await readJsonBody(req);
      const dataUrl = String(body.dataUrl || '');
      const origName = String(body.filename || 'file').trim();
      const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/i);
      if (!m) return sendJson(res, 400, { error: '无效的文件上传数据格式' });
      const mime = m[1].toLowerCase();
      const buf = Buffer.from(m[2], 'base64');
      if (buf.length > 30 * 1024 * 1024) return sendJson(res, 400, { error: '单个附件不能超过 30MB' });
      if (!fs.existsSync(MEMO_FILES_DIR)) fs.mkdirSync(MEMO_FILES_DIR, { recursive: true });
      const rawExt = path.extname(origName).replace(/[^a-zA-Z0-9.]/g, '').toLowerCase();
      const mimeExtMap = {
        'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
        'application/pdf': '.pdf', 'text/plain': '.txt', 'text/markdown': '.md', 'application/zip': '.zip'
      };
      const ext = rawExt || mimeExtMap[mime] || '.bin';
      const savedName = `memo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}${ext}`;
      fs.writeFileSync(path.join(MEMO_FILES_DIR, savedName), buf);
      const isImage = mime.startsWith('image/');
      writeAppLog('INFO', 'MEMO', '上传随手记附件', { savedName, origName, sizeKB: Math.round(buf.length / 1024), isImage });
      return sendJson(res, 201, {
        id: uid('att'),
        name: origName || savedName,
        url: `/api/memo-files/${savedName}`,
        mime,
        size: buf.length,
        isImage
      });
    }
    const memoFileMatch = pathname.match(/^\/api\/memo-files\/([A-Za-z0-9._-]+)$/);
    if (memoFileMatch && req.method === 'GET') {
      const safeName = path.basename(memoFileMatch[1]);
      const fullPath = path.join(MEMO_FILES_DIR, safeName);
      if (!fullPath.startsWith(MEMO_FILES_DIR) || !fs.existsSync(fullPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(fullPath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const isInline = contentType.startsWith('image/') || contentType === 'application/pdf' || contentType.startsWith('text/');
      const dlName = urlObj.searchParams.get('name') || safeName;
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Disposition': `${isInline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(dlName)}`,
        'Cache-Control': 'public, max-age=86400'
      });
      fs.createReadStream(fullPath).pipe(res);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/memos') {
      const items = readJsonArrayFile(MEMOS_FILE).map((item) => {
        if (!item || typeof item.content !== 'string') return item;
        return { ...item, tags: extractMemoTags(item.content) };
      });
      return sendJson(res, 200, { items });
    }
    if (req.method === 'POST' && pathname === '/api/memos') {
      const body = await readJsonBody(req);
      const content = String(body.content || '').trim();
      const attachments = Array.isArray(body.attachments) ? body.attachments : [];
      if (!content && attachments.length === 0) {
        return sendJson(res, 400, { error: '请输入文字内容或添加图片/文件附件' });
      }
      const list = readJsonArrayFile(MEMOS_FILE);
      const now = Date.now();
      const dateStr = String(body.date || getLocalDateStr()).trim();
      const record = {
        id: body.id || uid('memo'),
        content,
        tags: extractMemoTags(content),
        attachments,
        pinned: Boolean(body.pinned),
        date: dateStr,
        createdAt: now,
        updatedAt: now
      };
      list.unshift(record);
      writeJsonArrayFile(MEMOS_FILE, list);
      writeAppLog('INFO', 'MEMO', '新增随手记', { id: record.id, date: record.date, tags: record.tags.length, attachments: attachments.length });
      return sendJson(res, 201, { created: record, items: list });
    }
    const memoMatch = pathname.match(/^\/api\/memos\/([^/]+)$/);
    if (memoMatch) {
      const id = decodeURIComponent(memoMatch[1]);
      const list = readJsonArrayFile(MEMOS_FILE);
      const idx = list.findIndex(x => x.id === id);
      if (req.method === 'PUT' || req.method === 'PATCH') {
        if (idx === -1) return sendJson(res, 404, { error: '记录不存在' });
        const patch = await readJsonBody(req);
        const nextContent = patch.content !== undefined ? String(patch.content) : list[idx].content;
        const updated = {
          ...list[idx],
          ...patch,
          id: list[idx].id,
          content: nextContent,
          tags: extractMemoTags(nextContent),
          updatedAt: Date.now()
        };
        list[idx] = updated;
        writeJsonArrayFile(MEMOS_FILE, list);
        writeAppLog('INFO', 'MEMO', '更新随手记', { id: updated.id, pinned: updated.pinned });
        return sendJson(res, 200, { item: updated, items: list });
      }
      if (req.method === 'DELETE') {
        if (idx === -1) return sendJson(res, 404, { error: '记录不存在' });
        list.splice(idx, 1);
        writeJsonArrayFile(MEMOS_FILE, list);
        writeAppLog('INFO', 'MEMO', '删除随手记', { id });
        return sendJson(res, 200, { ok: true, id, items: list });
      }
    }

    // ==================== 版本检查、Git 更新与一键重启服务 ====================
    if (req.method === 'GET' && pathname === '/api/system/version') {
      return sendJson(res, 200, {
        ...readLocalAppVersion(),
        systemProxy: getSystemProxyUrl(true) || ''
      });
    }
    if (req.method === 'POST' && pathname === '/api/system/check-update') {
      const body = await readJsonBody(req).catch(() => ({}));
      const useProxy = Boolean(body.useProxy);
      const local = readLocalAppVersion();
      try {
        const fetchRes = await runGitAsync(['fetch', '--tags', 'origin', local.branch], { useProxy, timeoutMs: 22000 });
        const countRes = await runGitAsync(['rev-list', '--count', `HEAD..origin/${local.branch}`]);
        const behindCount = Number(countRes.stdout) || 0;
        let commits = [];
        if (behindCount > 0) {
          const logRes = await runGitAsync(['log', `HEAD..origin/${local.branch}`, '--pretty=format:%h|%ad|%s', '--date=short', '-n', '10']);
          commits = logRes.stdout
            .split(/\r?\n/)
            .filter(Boolean)
            .map(line => {
              const [hash, date, ...rest] = line.split('|');
              return { hash, date, message: rest.join('|') };
            });
        }
        let latestTag = '';
        try {
          const tagRes = await runGitAsync(['tag', '--sort=-v:refname']);
          latestTag = (tagRes.stdout.split(/\r?\n/)[0] || '').trim();
        } catch (_) {}
        let remoteVersion = latestTag || local.version;
        try {
          const verRes = await runGitAsync(['show', `origin/${local.branch}:version.json`]);
          const parsedVer = JSON.parse(verRes.stdout);
          if (parsedVer?.version) remoteVersion = parsedVer.version;
        } catch (_) {}

        let remoteCommit = '';
        try {
          const rcRes = await runGitAsync(['rev-parse', '--short', `origin/${local.branch}`]);
          remoteCommit = rcRes.stdout.trim();
        } catch (_) {}

        writeAppLog('INFO', 'UPDATE', '检查 GitHub 更新完成', { behindCount, latestTag, route: fetchRes.proxyUsed });
        return sendJson(res, 200, {
          ok: true,
          currentVersion: local.version,
          currentCommit: local.commit,
          branch: local.branch,
          remoteVersion,
          remoteCommit,
          latestTag,
          behindCount,
          hasUpdate: behindCount > 0,
          commits,
          proxyUsed: fetchRes.proxyUsed
        });
      } catch (err) {
        writeAppLog('ERROR', 'UPDATE', `检查更新失败: ${err.message}`, { useProxy });
        return sendJson(res, 502, {
          error: err.message,
          isNetworkError: Boolean(err.isNetworkError),
          systemProxy: getSystemProxyUrl(true) || ''
        });
      }
    }
    if (req.method === 'POST' && pathname === '/api/system/apply-update') {
      const body = await readJsonBody(req).catch(() => ({}));
      const useProxy = Boolean(body.useProxy);
      const local = readLocalAppVersion();
      try {
        // 检查跟踪文件是否有本地未提交修改（data/ 与 logs/ 不受影响）
        const statusRes = await runGitAsync(['status', '--porcelain', '--untracked-files=no']);
        if (statusRes.stdout) {
          return sendJson(res, 409, {
            error: `检测到本地代码文件有未提交的修改，为防止覆盖已中止自动更新：\n${statusRes.stdout.slice(0, 300)}`
          });
        }
        const pullRes = await runGitAsync(['pull', '--ff-only', 'origin', local.branch], { useProxy, timeoutMs: 35000 });
        const updatedLocal = readLocalAppVersion();
        writeAppLog('INFO', 'UPDATE', '本地代码更新成功', { version: updatedLocal.version, commit: updatedLocal.commit, route: pullRes.proxyUsed });
        return sendJson(res, 200, {
          ok: true,
          version: updatedLocal.version,
          commit: updatedLocal.commit,
          output: pullRes.stdout || '更新成功',
          proxyUsed: pullRes.proxyUsed
        });
      } catch (err) {
        writeAppLog('ERROR', 'UPDATE', `执行代码更新失败: ${err.message}`, { useProxy });
        return sendJson(res, 502, {
          error: err.message,
          isNetworkError: Boolean(err.isNetworkError),
          systemProxy: getSystemProxyUrl(true) || ''
        });
      }
    }
    if (req.method === 'POST' && pathname === '/api/system/restart') {
      writeAppLog('INFO', 'SERVER', '收到前端请求，正在执行热重启...');
      sendJson(res, 200, { ok: true, message: '服务正在重启...' });
      scheduleSelfRestart();
      return;
    }

    // ==================== WebDAV 云端同步接口 ====================
    if (req.method === 'GET' && pathname === '/api/webdav/config') {
      return sendJson(res, 200, { config: prepareWebdavConfigForClient() });
    }
    if ((req.method === 'PUT' || req.method === 'POST') && pathname === '/api/webdav/config') {
      const patch = await readJsonBody(req);
      const cur = readWebdavConfig();
      const next = {
        ...cur,
        ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
        ...(patch.url !== undefined ? { url: String(patch.url || '').trim() } : {}),
        ...(patch.remoteDir !== undefined ? { remoteDir: String(patch.remoteDir || 'OmniDesk').trim() || 'OmniDesk' } : {}),
        ...(patch.username !== undefined ? { username: String(patch.username || '').trim() } : {}),
        ...(patch.password !== undefined && String(patch.password).trim() !== '' ? { password: String(patch.password).trim() } : {}),
        ...(patch.autoSync !== undefined ? { autoSync: Boolean(patch.autoSync) } : {}),
        ...(patch.syncAttachments !== undefined ? { syncAttachments: Boolean(patch.syncAttachments) } : {}),
        ...(patch.syncAiCore !== undefined ? { syncAiCore: Boolean(patch.syncAiCore) } : {}),
        ...(patch.syncAiSessions !== undefined ? { syncAiSessions: Boolean(patch.syncAiSessions) } : {}),
        ...(patch.useProxy !== undefined ? { useProxy: Boolean(patch.useProxy) } : {})
      };
      writeWebdavConfig(next);
      writeAppLog('INFO', 'WEBDAV', '更新 WebDAV 同步配置', { enabled: next.enabled, url: next.url, remoteDir: next.remoteDir, autoSync: next.autoSync });
      return sendJson(res, 200, { config: prepareWebdavConfigForClient(next) });
    }
    if (req.method === 'POST' && pathname === '/api/webdav/test') {
      const body = await readJsonBody(req).catch(() => ({}));
      try {
        const result = await testWebdavConnection(body);
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 502, { error: err.message });
      }
    }
    if (req.method === 'POST' && pathname === '/api/webdav/push') {
      try {
        const result = await pushDataToWebdav('manual');
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 502, { error: err.message });
      }
    }
    if (req.method === 'POST' && pathname === '/api/webdav/pull') {
      try {
        const result = await pullDataFromWebdav();
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 502, { error: err.message });
      }
    }

    // ==================== 系统配置管理 & AI 助手提取 & 搜图下载 ====================
    if (req.method === 'GET' && pathname === '/api/settings') {
      return sendJson(res, 200, { settings: prepareSettingsForClient(readSettings()) });
    }
    if ((req.method === 'PUT' || req.method === 'POST') && pathname === '/api/settings') {
      const patch = await readJsonBody(req);
      const cur = readSettings();
      const changingAssistant = patch.assistantModelId !== undefined &&
        String(patch.assistantModelId || '').trim() !== String(cur.assistantModelId || '').trim();
      const refreshingAssistant = patch.assistantModelId !== undefined &&
        String(patch.assistantModelId || '').trim() !== '' &&
        (!cur.assistantRuntime || cur.assistantRuntime.modelId !== String(patch.assistantModelId || '').trim());

      // 切换或首次绑定全局 AI 助手时，若开启了加密金库则必须先解锁验证主密码
      if ((changingAssistant || refreshingAssistant) && isVaultEnabled() && !isVaultUnlocked()) {
        return sendJson(res, 423, { error: '切换或绑定全局 AI 助手模型需要先输入金库主密码验证' });
      }

      const nextAssistantId = patch.assistantModelId !== undefined
        ? String(patch.assistantModelId || '').trim()
        : cur.assistantModelId;
      let nextRuntime = cur.assistantRuntime;
      if (patch.assistantModelId !== undefined) {
        if (!nextAssistantId) {
          nextRuntime = undefined;
        } else {
          nextRuntime = buildAssistantRuntimeSnapshot(nextAssistantId) || undefined;
        }
      }

      const next = {
        ...cur,
        ...(patch.assistantModelId !== undefined ? { assistantModelId: nextAssistantId } : {}),
        ...(patch.imageSearchUseProxy !== undefined ? { imageSearchUseProxy: Boolean(patch.imageSearchUseProxy) } : {}),
        home: {
          ...cur.home,
          ...(patch.home && typeof patch.home === 'object' ? {
            ...(patch.home.city !== undefined ? { city: String(patch.home.city || '北京').trim() || '北京' } : {}),
            ...(Array.isArray(patch.home.cities) ? {
              cities: Array.from(new Set(patch.home.cities.map(c => String(c || '').trim()).filter(Boolean))).slice(0, 8)
            } : {}),
            ...(patch.home.commuteStart !== undefined ? { commuteStart: String(patch.home.commuteStart || '09:00').trim() } : {}),
            ...(patch.home.commuteEnd !== undefined ? { commuteEnd: String(patch.home.commuteEnd || '18:00').trim() } : {}),
            ...(patch.home.aiTodoEnabled !== undefined ? { aiTodoEnabled: Boolean(patch.home.aiTodoEnabled) } : {}),
            ...(patch.home.aiCommuteAdviceEnabled !== undefined ? { aiCommuteAdviceEnabled: Boolean(patch.home.aiCommuteAdviceEnabled) } : {})
          } : {})
        },
        vault: {
          ...cur.vault,
          ...(patch.vaultAutoLockSeconds !== undefined ? { autoLockSeconds: Math.max(10, Number(patch.vaultAutoLockSeconds) || 15) } : {})
        },
        thinkingPolicy: patch.thinkingPolicy && typeof patch.thinkingPolicy === 'object'
          ? sanitizeThinkingPolicy({ ...cur.thinkingPolicy, ...patch.thinkingPolicy })
          : sanitizeThinkingPolicy(cur.thinkingPolicy)
      };
      if (nextRuntime) next.assistantRuntime = nextRuntime;
      else delete next.assistantRuntime;

      writeSettings(next);
      if (patch.vaultAutoLockSeconds !== undefined && isVaultUnlocked()) touchVaultUnlock();
      writeAppLog('INFO', 'SETTINGS', '更新系统配置', { assistantModelId: next.assistantModelId, assistantReady: Boolean(next.assistantRuntime), imageSearchUseProxy: next.imageSearchUseProxy, autoLockSeconds: next.vault.autoLockSeconds });
      return sendJson(res, 200, { settings: prepareSettingsForClient(next) });
    }
    if (req.method === 'POST' && pathname === '/api/ai/extract') {
      const body = await readJsonBody(req);
      if (!body || !body.text || !String(body.text).trim()) {
        return sendJson(res, 400, { error: '请输入要识别的文字内容' });
      }
      try {
        const result = await callAssistantExtract(body.target, body.text, body.modelId || '');
        return sendJson(res, 200, result);
      } catch (err) {
        writeAppLog('ERROR', 'AI_EXTRACT', err.message, { target: body.target });
        return sendJson(res, 502, { error: err.message });
      }
    }
    if (req.method === 'POST' && pathname === '/api/ai/optimize-memo') {
      const body = await readJsonBody(req);
      const hasText = Boolean(body && String(body.text || '').trim());
      const attachments = Array.isArray(body?.attachments) ? body.attachments : [];
      if (!hasText && attachments.length === 0) {
        return sendJson(res, 400, { error: '请先输入随手记文字或添加图片/附件' });
      }
      try {
        const out = await callAssistantOptimizeMemo(body.text || '', body.mode || 'polish', attachments);
        return sendJson(res, 200, out);
      } catch (err) {
        writeAppLog('ERROR', 'AI_MEMO', err.message, { mode: body.mode });
        return sendJson(res, err.statusCode || 502, { code: err.code || '', error: err.message });
      }
    }
    if (req.method === 'POST' && pathname === '/api/ai/detect-reminder') {
      const body = await readJsonBody(req);
      const hasText = Boolean(body && String(body.text || '').trim());
      const attachments = Array.isArray(body?.attachments) ? body.attachments : [];
      if (!hasText && attachments.length === 0) {
        return sendJson(res, 400, { error: '缺少待分析文本或图片/附件' });
      }
      try {
        const out = await callAssistantDetectReminder(body.text || '', attachments);
        return sendJson(res, 200, out);
      } catch (err) {
        writeAppLog('ERROR', 'AI_REMINDER', err.message);
        return sendJson(res, err.statusCode || 502, { code: err.code || '', error: err.message });
      }
    }

    // ==================== 主页：天气/通勤建议/7天待办洞察/常用网站/汇总 ====================
    if (req.method === 'GET' && pathname === '/api/home/weather') {
      const settings = readSettings();
      const city = urlObj.searchParams.get('city') || settings.home?.city || '北京';
      const commuteStart = urlObj.searchParams.get('commuteStart') || settings.home?.commuteStart || '09:00';
      const commuteEnd = urlObj.searchParams.get('commuteEnd') || settings.home?.commuteEnd || '18:00';
      const force = urlObj.searchParams.get('force') === '1';
      try {
        const weather = await fetchHomeWeather(city, commuteStart, commuteEnd, force);
        return sendJson(res, 200, { weather });
      } catch (err) {
        writeAppLog('ERROR', 'WEATHER', err.message, { city });
        return sendJson(res, 502, { error: err.message });
      }
    }
    if (req.method === 'GET' && pathname === '/api/home/summary') {
      return sendJson(res, 200, buildHomeSummary());
    }
    if (req.method === 'GET' && pathname === '/api/home/hotnews') {
      const source = urlObj.searchParams.get('source') || 'baidu';
      const force = urlObj.searchParams.get('force') === '1';
      try {
        const news = await fetchHotNews(source, force);
        return sendJson(res, 200, news);
      } catch (err) {
        writeAppLog('ERROR', 'HOTNEWS', err.message, { source });
        return sendJson(res, 502, { error: `获取热点失败: ${err.message}` });
      }
    }
    if (req.method === 'POST' && pathname === '/api/ai/commute-advice') {
      const body = await readJsonBody(req);
      if (!body || !body.weather) {
        return sendJson(res, 400, { error: '缺少天气数据' });
      }
      try {
        const advice = await callAssistantCommuteAdvice(body.weather);
        return sendJson(res, 200, { advice });
      } catch (err) {
        writeAppLog('ERROR', 'AI_COMMUTE', err.message);
        return sendJson(res, err.statusCode || 502, { error: err.message });
      }
    }
    if (req.method === 'POST' && pathname === '/api/ai/memo-todos') {
      const body = await readJsonBody(req);
      try {
        const result = await callAssistantMemoTodos(body?.days || 7);
        return sendJson(res, 200, result);
      } catch (err) {
        writeAppLog('ERROR', 'AI_HOME_TODOS', err.message);
        return sendJson(res, err.statusCode || 502, { error: err.message });
      }
    }
    if (req.method === 'GET' && pathname === '/api/bookmarks') {
      return sendJson(res, 200, { items: readBookmarks() });
    }
    if (req.method === 'POST' && pathname === '/api/bookmarks') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      const url = normalizeBaseUrl(body.url || '');
      if (!name || !url) return sendJson(res, 400, { error: '请填写网站名称与网址' });
      const list = readBookmarks();
      const item = {
        id: `bm_${uid()}`,
        name,
        url,
        desc: String(body.desc || '').trim()
      };
      list.push(item);
      writeJsonArrayFile(BOOKMARKS_FILE, list);
      return sendJson(res, 201, { item, items: list });
    }
    const bmMatch = pathname.match(/^\/api\/bookmarks\/([^/]+)$/);
    if (bmMatch) {
      const id = decodeURIComponent(bmMatch[1]);
      const list = readBookmarks();
      const idx = list.findIndex(b => b.id === id);
      if (req.method === 'PUT' || req.method === 'PATCH') {
        if (idx === -1) return sendJson(res, 404, { error: '书签不存在' });
        const patch = await readJsonBody(req);
        list[idx] = {
          ...list[idx],
          name: patch.name !== undefined ? (String(patch.name).trim() || list[idx].name) : list[idx].name,
          url: patch.url !== undefined ? normalizeBaseUrl(patch.url) : list[idx].url,
          desc: patch.desc !== undefined ? String(patch.desc).trim() : list[idx].desc
        };
        writeJsonArrayFile(BOOKMARKS_FILE, list);
        return sendJson(res, 200, { item: list[idx], items: list });
      }
      if (req.method === 'DELETE') {
        if (idx === -1) return sendJson(res, 404, { error: '书签不存在' });
        list.splice(idx, 1);
        writeJsonArrayFile(BOOKMARKS_FILE, list);
        return sendJson(res, 200, { ok: true, id, items: list });
      }
    }

    // ==================== 快速翻译 & 学习中心 API ====================
    if (req.method === 'GET' && pathname === '/api/learning/summary') {
      return sendJson(res, 200, learningManager.getSummary());
    }
    if (req.method === 'POST' && pathname === '/api/learning/translate') {
      const body = await readJsonBody(req);
      try {
        const record = await learningManager.translateText({
          text: body.text,
          targetLang: body.targetLang || 'auto',
          overrideModelId: body.modelId || ''
        });
        return sendJson(res, 200, { ok: true, record, summary: learningManager.getSummary() });
      } catch (err) {
        writeAppLog('ERROR', 'LEARNING', `快速翻译失败: ${err.message}`);
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }
    if (req.method === 'GET' && pathname === '/api/learning/translations') {
      return sendJson(res, 200, { items: learningManager.listTranslations() });
    }
    if (req.method === 'POST' && pathname === '/api/learning/translations/clear') {
      learningManager.clearTranslations();
      return sendJson(res, 200, { ok: true, items: [] });
    }
    const trMatch = pathname.match(/^\/api\/learning\/translations\/([^/]+)$/);
    if (trMatch && req.method === 'DELETE') {
      const id = decodeURIComponent(trMatch[1]);
      const items = learningManager.deleteTranslation(id);
      return sendJson(res, 200, { ok: true, id, items });
    }
    if (req.method === 'GET' && pathname === '/api/learning/vocab') {
      return sendJson(res, 200, { items: learningManager.listVocab(), summary: learningManager.getSummary() });
    }
    if (req.method === 'POST' && pathname === '/api/learning/vocab/ai-generate') {
      const body = await readJsonBody(req);
      try {
        const out = await learningManager.aiGenerateVocabPack({
          topic: body.topic,
          count: body.count,
          level: body.level,
          overrideModelId: body.modelId || ''
        });
        return sendJson(res, 200, { ok: true, ...out, summary: learningManager.getSummary() });
      } catch (err) {
        writeAppLog('ERROR', 'LEARNING', `AI 生成词包失败: ${err.message}`);
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }
    if (req.method === 'POST' && pathname === '/api/learning/vocab') {
      const body = await readJsonBody(req);
      try {
        const out = learningManager.addVocab(body || {});
        return sendJson(res, out.duplicated ? 200 : 201, { ok: true, ...out, summary: learningManager.getSummary() });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
    const vocabReviewMatch = pathname.match(/^\/api\/learning\/vocab\/([^/]+)\/review$/);
    if (vocabReviewMatch && req.method === 'POST') {
      const id = decodeURIComponent(vocabReviewMatch[1]);
      const body = await readJsonBody(req);
      try {
        const out = learningManager.reviewVocab(id, body?.rating);
        return sendJson(res, 200, { ok: true, ...out, summary: learningManager.getSummary() });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
    const vocabMatch = pathname.match(/^\/api\/learning\/vocab\/([^/]+)$/);
    if (vocabMatch) {
      const id = decodeURIComponent(vocabMatch[1]);
      if (req.method === 'PUT' || req.method === 'PATCH') {
        const body = await readJsonBody(req);
        try {
          const out = learningManager.updateVocab(id, body || {});
          return sendJson(res, 200, { ok: true, ...out, summary: learningManager.getSummary() });
        } catch (err) {
          return sendJson(res, 404, { error: err.message });
        }
      }
      if (req.method === 'DELETE') {
        const out = learningManager.deleteVocab(id);
        return sendJson(res, 200, { ok: true, id, ...out, summary: learningManager.getSummary() });
      }
    }
    if (req.method === 'POST' && pathname === '/api/learning/speaking/chat') {
      const body = await readJsonBody(req);
      try {
        const out = await learningManager.speakingChat({
          scenario: body.scenario,
          level: body.level,
          history: body.history,
          userMessage: body.userMessage,
          overrideModelId: body.modelId || ''
        });
        return sendJson(res, 200, { ok: true, ...out, summary: learningManager.getSummary() });
      } catch (err) {
        writeAppLog('ERROR', 'LEARNING', `AI 口语陪练失败: ${err.message}`);
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }

    // ==================== 架构师知识图谱 & 系统设计评审室 API ====================
    if (req.method === 'GET' && pathname === '/api/learning/arch/overview') {
      return sendJson(res, 200, learningStudio.getArchOverview());
    }
    if (req.method === 'POST' && pathname === '/api/learning/arch/progress') {
      const body = await readJsonBody(req);
      try {
        return sendJson(res, 200, { ok: true, ...learningStudio.setArchProgress(body.topicId, body.status) });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
    if (req.method === 'POST' && pathname === '/api/learning/arch/explain') {
      const body = await readJsonBody(req);
      try {
        const out = await learningStudio.explainArchTopic(body.topicId, { force: Boolean(body.force) });
        return sendJson(res, 200, { ok: true, ...out, overview: learningStudio.getArchOverview() });
      } catch (err) {
        writeAppLog('ERROR', 'LEARNING', `架构师精讲失败: ${err.message}`);
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }
    if (req.method === 'POST' && pathname === '/api/learning/arch/design-review') {
      const body = await readJsonBody(req);
      try {
        const out = await learningStudio.reviewSystemDesign({
          caseTitle: body.caseTitle,
          userAnswer: body.userAnswer,
          history: body.history,
          wantReference: Boolean(body.wantReference)
        });
        return sendJson(res, 200, { ok: true, ...out });
      } catch (err) {
        writeAppLog('ERROR', 'LEARNING', `系统设计评审失败: ${err.message}`);
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }

    // ==================== 摄影知识库 & 自动抓图 AI 拉片 + 评片室 API ====================
    if (req.method === 'GET' && pathname === '/api/learning/photo/overview') {
      return sendJson(res, 200, learningStudio.getPhotoOverview());
    }
    if (req.method === 'POST' && pathname === '/api/learning/photo/progress') {
      const body = await readJsonBody(req);
      try {
        return sendJson(res, 200, { ok: true, ...learningStudio.setPhotoProgress(body.topicId, body.status) });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
    if (req.method === 'POST' && pathname === '/api/learning/photo/explain') {
      const body = await readJsonBody(req);
      try {
        const out = await learningStudio.explainPhotoTopic(body.topicId, { force: Boolean(body.force) });
        return sendJson(res, 200, { ok: true, ...out, overview: learningStudio.getPhotoOverview() });
      } catch (err) {
        writeAppLog('ERROR', 'LEARNING', `摄影知识精讲失败: ${err.message}`);
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }
    if (req.method === 'POST' && pathname === '/api/learning/photo/params') {
      const body = await readJsonBody(req);
      try {
        const out = await learningStudio.suggestShootingParams({ scene: body.scene, gear: body.gear });
        return sendJson(res, 200, { ok: true, ...out });
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }
    if (req.method === 'POST' && pathname === '/api/learning/photo/discover') {
      const body = await readJsonBody(req);
      try {
        const out = await learningStudio.discoverAndAnalyzePhoto({ theme: body.theme || 'featured' });
        return sendJson(res, 200, { ok: true, ...out });
      } catch (err) {
        writeAppLog('ERROR', 'LEARNING', `自动抓图拉片失败: ${err.message}`);
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }
    if (req.method === 'POST' && pathname === '/api/learning/photo/inspirations') {
      const body = await readJsonBody(req);
      try {
        const out = learningStudio.savePhotoInspiration(body || {});
        return sendJson(res, 200, { ok: true, ...out });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
    const photoInspMatch = pathname.match(/^\/api\/learning\/photo\/inspirations\/([^/]+)$/);
    if (photoInspMatch && req.method === 'DELETE') {
      const id = decodeURIComponent(photoInspMatch[1]);
      return sendJson(res, 200, { ok: true, ...learningStudio.deletePhotoInspiration(id) });
    }
    if (req.method === 'POST' && pathname === '/api/learning/photo/critique') {
      const body = await readJsonBody(req);
      try {
        const out = await learningStudio.critiqueUserPhoto({
          imageDataUrl: body.imageDataUrl,
          title: body.title
        });
        return sendJson(res, 200, { ok: true, ...out });
      } catch (err) {
        writeAppLog('ERROR', 'LEARNING', `AI 摄影评片失败: ${err.message}`);
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }
    const photoCritMatch = pathname.match(/^\/api\/learning\/photo\/critique\/([^/]+)$/);
    if (photoCritMatch && req.method === 'DELETE') {
      const id = decodeURIComponent(photoCritMatch[1]);
      return sendJson(res, 200, { ok: true, ...learningStudio.deleteUserCritique(id) });
    }

    // ==================== 休闲摸鱼角：AI 每日海龟汤接口 ====================
    if (req.method === 'POST' && pathname === '/api/fun/turtle-soup') {
      const body = await readJsonBody(req);
      const action = String(body.action || 'new');
      const BUILTIN_SOUPS = [
        {
          title: '凌晨两点的绿色屏幕',
          surface: '程序员小李凌晨两点盯着屏幕，突然长舒一口气，笑着把电脑合上，然后立刻买了张最早的机票飞去三亚。为什么？',
          bottom: '小李负责核心大促系统的零点上线，他盯着监控大盘熬到凌晨两点，所有指标终于全部变绿（恢复平稳），他顺利完成了封网前的最后一次值守，正好开始休自己攒了一年的年假飞去三亚。',
          hint: '想想“绿色”在运维监控里代表什么，以及他为什么能立刻飞去三亚。'
        },
        {
          title: '半杯水的电梯',
          surface: '一个男人每天住 20 楼。下雨天他总是直接坐电梯到 20 楼，但晴天他却只坐到 12 楼，然后爬 8 层楼梯回家。为什么？',
          bottom: '他是一个身材矮小的小男孩（或侏儒），平时伸手最高只能按到 12 楼的电梯按钮；下雨天他随身带着长柄雨伞，可以用雨伞尖戳到 20 楼的按钮。',
          hint: '注意“下雨天”他手里会多出什么常见物品？'
        },
        {
          title: '静音的闹钟',
          surface: '女孩每天早上都会把手机闹钟调到最大声，但今天闹钟一响，她却吓得脸色苍白，立刻把手机关机躲进了衣柜。为什么？',
          bottom: '她正在参加一场大型室内密室逃脱/捉迷藏游戏，躲在暗处眼看就要赢了，结果平时设好的午休提醒闹钟突然响了，直接暴露了她的位置。',
          hint: '想想在什么日常场景里，突然响起手机铃声会让人极度紧张？'
        },
        {
          title: '空无一人的照片',
          surface: '摄影师在著名景点拍了一张非常满意的风光大片，可回到家放大照片一看，整个人僵住了，立刻删掉了照片。他看到了什么？',
          bottom: '他为了拍无人空镜特意调了慢门长曝，结果放大后发现镜头盖边缘沾了一大块油污，整张照片右上角全是模糊光斑，根本没法修。',
          hint: '从摄影器材和成片质量的角度想想，不是灵异事件哦。'
        },
        {
          title: '消失的咖啡杯',
          surface: '办公室里，小王刚冲好一杯滚烫的黑咖啡放在桌上，去上了趟厕所回来，咖啡还在冒热气，但杯子却完全换了一个颜色。怎么回事？',
          bottom: '小王用的是同事送的温感变色马克杯，冷的时候是纯黑色，倒进热水后几分钟图案和颜色慢慢显现变成了白色。',
          hint: '杯子本身没有被人拿走，是什么让它自己变了颜色？'
        }
      ];
      try {
        if (action === 'new') {
          const style = String(body.style || '脑洞推理').slice(0, 30);
          try {
            const { parsed } = await callAssistantJson({
              actionLabel: 'AI 海龟汤出题',
              featureKey: 'fun_turtle_soup',
              systemPrompt: `你是海龟汤主持人。请原创一道简短精妙、无血腥的「${style}」海龟汤。严格只输出一个 JSON 对象：{"title":"6~12字标题","surface":"40~80字汤面","bottom":"60~120字汤底","hint":"20字内方向提示"}`,
              userText: `请出一道「${style}」海龟汤（随机号 ${Date.now() % 10000}）。`,
              temperature: 0.85,
              timeoutMs: 30000
            });
            if (parsed?.surface && parsed?.bottom) {
              return sendJson(res, 200, {
                ok: true,
                source: 'ai',
                title: String(parsed.title || '神秘的海龟汤').trim(),
                surface: String(parsed.surface).trim(),
                bottom: String(parsed.bottom).trim(),
                hint: String(parsed.hint || '试着从人物身份和所处场景提问').trim()
              });
            }
          } catch (aiErr) {
            writeAppLog('WARN', 'FUN', `AI 海龟汤出题超时/失败，已降级经典题库: ${aiErr.message}`);
          }
          const picked = BUILTIN_SOUPS[Math.floor(Math.random() * BUILTIN_SOUPS.length)];
          return sendJson(res, 200, { ok: true, source: 'builtin', ...picked });
        }
        if (action === 'ask') {
          const surface = String(body.surface || '');
          const bottom = String(body.bottom || '');
          const question = String(body.question || '').trim();
          if (!surface || !bottom || !question) {
            return sendJson(res, 400, { error: '请先开始一局海龟汤并输入你的提问' });
          }
          const { parsed } = await callAssistantJson({
            actionLabel: 'AI 海龟汤裁判',
            featureKey: 'fun_turtle_soup',
            systemPrompt: `你是海龟汤主持人。根据汤面和汤底判断玩家提问。严格只输出 JSON：{"verdict":"是/否/无关/部分正确/恭喜猜中真相！","comment":"25字内简短回应不剧透","solved":false}`,
            userText: JSON.stringify({ surface, bottom, question }),
            temperature: 0.2,
            timeoutMs: 60000
          });
          return sendJson(res, 200, {
            ok: true,
            verdict: String(parsed?.verdict || '无关').trim(),
            comment: String(parsed?.comment || '').trim(),
            solved: Boolean(parsed?.solved)
          });
        }
        return sendJson(res, 400, { error: '不支持的海龟汤动作' });
      } catch (err) {
        writeAppLog('ERROR', 'FUN', `AI 海龟汤失败: ${err.message}`);
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }

    // ==================== 定时提醒任务 CRUD 与后端推送 ====================
    if (req.method === 'GET' && pathname === '/api/reminders/events') {
      const browserNotify = urlObj.searchParams.get('browserNotify') === '1';
      const active = urlObj.searchParams.get('active') === '1';
      const visible = urlObj.searchParams.get('visible') === '1';
      reminderScheduler.subscribeSse(req, res, { browserNotify, active, visible });
      return;
    }
    if (req.method === 'POST' && pathname === '/api/reminders/presence') {
      const body = await readJsonBody(req).catch(() => ({}));
      const ok = reminderScheduler.updateClientPresence(body?.clientId, {
        active: typeof body?.active === 'boolean' ? body.active : undefined,
        visible: typeof body?.visible === 'boolean' ? body.visible : undefined,
        browserNotify: typeof body?.browserNotify === 'boolean' ? body.browserNotify : undefined
      });
      return sendJson(res, 200, { ok, scheduler: reminderScheduler.getStats() });
    }
    if (req.method === 'POST' && pathname === '/api/reminders/test-desktop-notify') {
      const result = reminderScheduler.sendTestDesktopNotification();
      return sendJson(res, 200, result);
    }
    if (req.method === 'GET' && pathname === '/api/reminders') {
      const list = readJsonArrayFile(REMINDERS_FILE);
      return sendJson(res, 200, { items: list, scheduler: reminderScheduler.getStats() });
    }
    if (req.method === 'POST' && pathname === '/api/reminders/batch-delete') {
      const body = await readJsonBody(req);
      const idSet = new Set(Array.isArray(body?.ids) ? body.ids.map((x) => String(x || '')) : []);
      if (!idSet.size) return sendJson(res, 400, { error: '请先选择要删除的提醒' });
      const list = readJsonArrayFile(REMINDERS_FILE);
      const next = list.filter((r) => !idSet.has(r.id));
      const deletedCount = list.length - next.length;
      writeJsonArrayFile(REMINDERS_FILE, next);
      writeAppLog('INFO', 'REMINDER', `批量删除定时提醒 (${deletedCount} 条)`, { deletedCount });
      return sendJson(res, 200, { ok: true, deletedCount, items: next });
    }
    if (req.method === 'POST' && pathname === '/api/reminders') {
      const body = await readJsonBody(req);
      const title = String(body.title || '').trim();
      const remindAt = String(body.remindAt || '').trim();
      if (!title || !remindAt) {
        return sendJson(res, 400, { error: '请填写提醒标题与提醒时间' });
      }
      const parsedMs = new Date(remindAt).getTime();
      if (Number.isNaN(parsedMs)) {
        return sendJson(res, 400, { error: '提醒时间格式不正确' });
      }
      const list = readJsonArrayFile(REMINDERS_FILE);
      const repeat = ['none', 'daily', 'weekly', 'monthly'].includes(body.repeat) ? body.repeat : 'none';
      const item = {
        id: `rem_${uid()}`,
        title,
        content: String(body.content || '').trim(),
        remindAt,
        remindAtMs: parsedMs,
        repeat,
        status: ['pending', 'triggered', 'done', 'paused'].includes(body.status) ? body.status : 'pending',
        source: body.source === 'memo-ai' ? 'memo-ai' : 'manual',
        sourceMemoId: String(body.sourceMemoId || '').trim(),
        emailNotify: Boolean(body.emailNotify),
        acknowledgedAt: 0,
        emailSentAt: 0,
        createdAt: Date.now(),
        triggeredAt: 0
      };
      list.unshift(item);
      writeJsonArrayFile(REMINDERS_FILE, list);
      writeAppLog('INFO', 'REMINDER', '新建定时提醒', { id: item.id, title: item.title, remindAt: item.remindAt, source: item.source });
      return sendJson(res, 201, { item, items: list });
    }
    const remMatch = pathname.match(/^\/api\/reminders\/([^/]+)$/);
    if (remMatch) {
      const id = decodeURIComponent(remMatch[1]);
      const list = readJsonArrayFile(REMINDERS_FILE);
      const idx = list.findIndex(r => r.id === id);
      if (req.method === 'PUT' || req.method === 'PATCH') {
        if (idx === -1) return sendJson(res, 404, { error: '提醒任务不存在' });
        const patch = await readJsonBody(req);
        const cur = list[idx];
        const nextRemindAt = patch.remindAt !== undefined ? String(patch.remindAt).trim() : cur.remindAt;
        const nextMs = patch.remindAt !== undefined ? new Date(nextRemindAt).getTime() : cur.remindAtMs;
        if (Number.isNaN(nextMs)) return sendJson(res, 400, { error: '提醒时间格式不正确' });
        const updated = {
          ...cur,
          ...patch,
          id: cur.id,
          title: patch.title !== undefined ? (String(patch.title).trim() || cur.title) : cur.title,
          content: patch.content !== undefined ? String(patch.content).trim() : cur.content,
          remindAt: nextRemindAt,
          remindAtMs: nextMs,
          repeat: patch.repeat !== undefined && ['none', 'daily', 'weekly', 'monthly'].includes(patch.repeat) ? patch.repeat : cur.repeat,
          status: patch.status !== undefined && ['pending', 'triggered', 'done', 'paused'].includes(patch.status) ? patch.status : cur.status
        };
        list[idx] = updated;
        writeJsonArrayFile(REMINDERS_FILE, list);
        writeAppLog('INFO', 'REMINDER', '更新定时提醒', { id: updated.id, title: updated.title, status: updated.status });
        return sendJson(res, 200, { item: updated, items: list });
      }
      if (req.method === 'DELETE') {
        if (idx === -1) return sendJson(res, 404, { error: '提醒任务不存在' });
        const removed = list[idx];
        list.splice(idx, 1);
        writeJsonArrayFile(REMINDERS_FILE, list);
        writeAppLog('INFO', 'REMINDER', '删除定时提醒', { id, title: removed.title });
        return sendJson(res, 200, { ok: true, id, items: list });
      }
    }
    if (req.method === 'POST' && pathname === '/api/assets/search-images') {
      const body = await readJsonBody(req);
      const settings = readSettings();
      const useProxy = body.useProxy !== undefined ? Boolean(body.useProxy) : Boolean(settings.imageSearchUseProxy);
      try {
        const images = await searchProductImages(body.query, useProxy);
        return sendJson(res, 200, { images });
      } catch (err) {
        writeAppLog('ERROR', 'ASSET_IMG', err.message, { query: body.query });
        return sendJson(res, 502, { error: err.message });
      }
    }
    if (req.method === 'POST' && pathname === '/api/assets/fetch-image') {
      const body = await readJsonBody(req);
      const settings = readSettings();
      const useProxy = body.useProxy !== undefined ? Boolean(body.useProxy) : Boolean(settings.imageSearchUseProxy);
      try {
        const saved = await downloadImageToUploads(body.imageUrl, useProxy);
        return sendJson(res, 201, saved);
      } catch (err) {
        writeAppLog('ERROR', 'ASSET_IMG', err.message);
        return sendJson(res, 502, { error: err.message });
      }
    }

    // ==================== 软件订阅 / 购买记录 CRUD (支持方案 B 加密与脱敏) ====================
    if (req.method === 'GET' && pathname === '/api/software') {
      return sendJson(res, 200, {
        items: prepareListForClient(readJsonArrayFile(SOFTWARE_FILE), SOFTWARE_SENSITIVE_FIELDS),
        vault: getVaultStatus()
      });
    }
    if (req.method === 'POST' && pathname === '/api/software') {
      if (isVaultEnabled() && !isVaultUnlocked()) {
        return sendJson(res, 423, { error: '加密金库已锁定，请先输入主密码解锁后再添加软件记录' });
      }
      const body = await readJsonBody(req);
      if (!body || !body.name) return sendJson(res, 400, { error: '请填写软件名称' });
      const rawList = readJsonArrayFile(SOFTWARE_FILE);
      const record = {
        id: body.id || uid('sw'),
        name: String(body.name).trim(),
        category: String(body.category || '效率工具').trim(),
        planType: String(body.planType || 'subscription').trim(),
        billingCycle: String(body.billingCycle || 'yearly').trim(),
        price: Number(body.price) || 0,
        currency: String(body.currency || '¥').trim(),
        account: String(body.account || '').trim(),
        licenseKey: String(body.licenseKey || '').trim(),
        websiteUrl: body.websiteUrl ? normalizeBaseUrl(body.websiteUrl) : '',
        purchaseDate: String(body.purchaseDate || getLocalDateStr()).trim(),
        expiresAt: String(body.expiresAt || '').trim(),
        autoRenew: Boolean(body.autoRenew),
        status: String(body.status || 'active').trim(),
        notes: String(body.notes || '').trim()
      };
      const diskRec = isVaultEnabled() ? encryptRecordForDisk(record, SOFTWARE_SENSITIVE_FIELDS, vaultRuntime.key) : record;
      rawList.unshift(diskRec);
      writeJsonArrayFile(SOFTWARE_FILE, rawList);
      writeAppLog('INFO', 'SOFTWARE', '新增软件订阅/购买记录', { id: record.id, name: record.name, planType: record.planType });
      return sendJson(res, 201, { created: record, items: prepareListForClient(rawList, SOFTWARE_SENSITIVE_FIELDS) });
    }
    const swMatch = pathname.match(/^\/api\/software\/([^/]+)$/);
    if (swMatch) {
      const id = decodeURIComponent(swMatch[1]);
      const rawList = readJsonArrayFile(SOFTWARE_FILE);
      const idx = rawList.findIndex(x => x.id === id);
      if (req.method === 'PUT' || req.method === 'PATCH') {
        if (idx === -1) return sendJson(res, 404, { error: '软件记录不存在' });
        const patch = await readJsonBody(req);
        const touchesSensitive = SOFTWARE_SENSITIVE_FIELDS.some(f => patch[f] !== undefined);
        if (touchesSensitive && isVaultEnabled() && !isVaultUnlocked()) {
          return sendJson(res, 423, { error: '加密金库已锁定，请先输入主密码解锁后再编辑' });
        }
        const currentPlain = (isVaultEnabled() && isVaultUnlocked())
          ? decryptRecordFromDisk(rawList[idx], SOFTWARE_SENSITIVE_FIELDS, vaultRuntime.key)
          : rawList[idx];
        const updated = {
          ...currentPlain,
          ...patch,
          id: currentPlain.id,
          price: patch.price !== undefined ? (Number(patch.price) || 0) : currentPlain.price,
          websiteUrl: patch.websiteUrl !== undefined ? (patch.websiteUrl ? normalizeBaseUrl(patch.websiteUrl) : '') : currentPlain.websiteUrl
        };
        rawList[idx] = (isVaultEnabled() && isVaultUnlocked())
          ? encryptRecordForDisk(updated, SOFTWARE_SENSITIVE_FIELDS, vaultRuntime.key)
          : updated;
        writeJsonArrayFile(SOFTWARE_FILE, rawList);
        writeAppLog('INFO', 'SOFTWARE', '编辑软件记录', { id: updated.id, name: updated.name });
        return sendJson(res, 200, { item: updated, items: prepareListForClient(rawList, SOFTWARE_SENSITIVE_FIELDS) });
      }
      if (req.method === 'DELETE') {
        if (idx === -1) return sendJson(res, 404, { error: '软件记录不存在' });
        const removed = rawList[idx];
        rawList.splice(idx, 1);
        writeJsonArrayFile(SOFTWARE_FILE, rawList);
        writeAppLog('INFO', 'SOFTWARE', '删除软件记录', { id: removed.id, name: removed.name });
        return sendJson(res, 200, { ok: true, id, items: prepareListForClient(rawList, SOFTWARE_SENSITIVE_FIELDS) });
      }
    }

    // ==================== 物品购买记录 & 本地高清图片上传 ====================
    if (req.method === 'POST' && pathname === '/api/assets/upload-image') {
      const body = await readJsonBody(req);
      const dataUrl = String(body.dataUrl || '');
      const m = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/i);
      if (!m) return sendJson(res, 400, { error: '仅支持 PNG / JPG / WebP / GIF 格式图片' });
      const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
      const buf = Buffer.from(m[2], 'base64');
      if (buf.length > 15 * 1024 * 1024) return sendJson(res, 400, { error: '图片大小不能超过 15MB' });
      if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
      const fileName = `asset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}.${ext}`;
      fs.writeFileSync(path.join(UPLOADS_DIR, fileName), buf);
      writeAppLog('INFO', 'ASSET', '上传物品本地图片', { fileName, sizeKB: Math.round(buf.length / 1024) });
      return sendJson(res, 201, { url: `/api/uploads/${fileName}`, fileName });
    }
    const uploadMatch = pathname.match(/^\/api\/uploads\/([A-Za-z0-9._-]+)$/);
    if (uploadMatch && req.method === 'GET') {
      const safeName = path.basename(uploadMatch[1]);
      const fullPath = path.join(UPLOADS_DIR, safeName);
      if (!fullPath.startsWith(UPLOADS_DIR) || !fs.existsSync(fullPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(fullPath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'public, max-age=86400'
      });
      fs.createReadStream(fullPath).pipe(res);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/assets') {
      return sendJson(res, 200, { items: readJsonArrayFile(ASSETS_FILE) });
    }
    if (req.method === 'POST' && pathname === '/api/assets') {
      const body = await readJsonBody(req);
      if (!body || !body.name) return sendJson(res, 400, { error: '请填写物品名称' });
      const list = readJsonArrayFile(ASSETS_FILE);
      const record = {
        id: body.id || uid('ast'),
        name: String(body.name).trim(),
        category: String(body.category || '数码电子').trim(),
        imageUrl: String(body.imageUrl || '').trim(),
        owner: String(body.owner || '我').trim(),
        location: String(body.location || '').trim(),
        price: Number(body.price) || 0,
        purchaseDate: String(body.purchaseDate || getLocalDateStr()).trim(),
        warrantyUntil: String(body.warrantyUntil || '').trim(),
        lifespanYears: Number(body.lifespanYears) || 3,
        estimatedValue: body.estimatedValue === '' || body.estimatedValue == null ? null : Number(body.estimatedValue),
        status: String(body.status || 'using').trim(),
        notes: String(body.notes || '').trim(),
        todos: Array.isArray(body.todos) ? body.todos : []
      };
      list.unshift(record);
      writeJsonArrayFile(ASSETS_FILE, list);
      writeAppLog('INFO', 'ASSET', '新增物品购买记录', { id: record.id, name: record.name, category: record.category, price: record.price });
      return sendJson(res, 201, { created: record, items: list });
    }
    const assetMatch = pathname.match(/^\/api\/assets\/([^/]+)$/);
    if (assetMatch) {
      const id = decodeURIComponent(assetMatch[1]);
      const list = readJsonArrayFile(ASSETS_FILE);
      const idx = list.findIndex(x => x.id === id);
      if (req.method === 'PUT' || req.method === 'PATCH') {
        if (idx === -1) return sendJson(res, 404, { error: '物品记录不存在' });
        const patch = await readJsonBody(req);
        const updated = {
          ...list[idx],
          ...patch,
          id: list[idx].id,
          price: patch.price !== undefined ? (Number(patch.price) || 0) : list[idx].price,
          lifespanYears: patch.lifespanYears !== undefined ? (Number(patch.lifespanYears) || 3) : list[idx].lifespanYears,
          estimatedValue: patch.estimatedValue !== undefined
            ? (patch.estimatedValue === '' || patch.estimatedValue == null ? null : Number(patch.estimatedValue))
            : list[idx].estimatedValue
        };
        list[idx] = updated;
        writeJsonArrayFile(ASSETS_FILE, list);
        writeAppLog('INFO', 'ASSET', '更新物品记录', { id: updated.id, name: updated.name });
        return sendJson(res, 200, { item: updated, items: list });
      }
      if (req.method === 'DELETE') {
        if (idx === -1) return sendJson(res, 404, { error: '物品记录不存在' });
        const removed = list[idx];
        list.splice(idx, 1);
        writeJsonArrayFile(ASSETS_FILE, list);
        writeAppLog('INFO', 'ASSET', '删除物品记录', { id: removed.id, name: removed.name });
        return sendJson(res, 200, { ok: true, id, items: list });
      }
    }

    // Proxy endpoints (no CORS issues!)
    if (req.method === 'POST' && pathname === '/api/proxy/chat') {
      return handleProxyRequest(req, res, '/chat/completions');
    }
    if (req.method === 'POST' && pathname === '/api/proxy/completions') {
      return handleProxyRequest(req, res, '/completions');
    }
    if (req.method === 'POST' && pathname === '/api/proxy/embeddings') {
      return handleProxyRequest(req, res, '/embeddings');
    }
    if (req.method === 'POST' && pathname === '/api/proxy/rerank') {
      return handleProxyRequest(req, res, '/rerank');
    }
    if (req.method === 'POST' && pathname === '/api/proxy/images') {
      return handleProxyRequest(req, res, '/images/generations');
    }
    if (req.method === 'POST' && pathname === '/api/proxy/audio/speech') {
      return handleProxyRequest(req, res, '/audio/speech');
    }
    if (req.method === 'POST' && pathname === '/api/proxy/audio/transcriptions') {
      return handleProxyRequest(req, res, '/audio/transcriptions');
    }
    if (req.method === 'POST' && pathname === '/api/proxy/videos') {
      return handleProxyRequest(req, res, '/videos/generations');
    }

    // Static files
    if (req.method === 'GET') {
      return serveStatic(req, res, pathname);
    }

    sendJson(res, 404, { error: '接口不存在' });
  } catch (err) {
    console.error('[Server Error]', err);
    writeAppLog('ERROR', 'SERVER', `未捕获请求异常: ${err.message || String(err)}`, { method: req.method, pathname });
    if (!res.headersSent) {
      sendJson(res, 500, { error: err.message || '服务器内部错误' });
    }
  }
});

/**
 * 后台静默启动器（供 start.bat 通过 `node server.js --daemon` 调用）
 * 避免批处理中文编码截断与 for /f 管道句柄继承导致的黑窗卡死问题
 */
async function runDaemonLauncher() {
  const pidFile = path.join(ROOT_DIR, '.omnidesk.pid');
  const logOut = path.join(LOGS_DIR, 'server.log');
  const logErr = path.join(LOGS_DIR, 'server.err.log');
  fs.mkdirSync(LOGS_DIR, { recursive: true });

  const isAlive = (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  // 查找正在监听目标端口的进程 PID（跨平台兼容 Windows / macOS / Linux）
  const findPortPid = () => {
    try {
      if (process.platform === 'win32') {
        const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], {
          encoding: 'utf8',
          windowsHide: true
        });
        for (const line of out.split(/\r?\n/)) {
          const cols = line.trim().split(/\s+/);
          if (cols.length >= 5 && cols[3].toUpperCase() === 'LISTENING' && cols[1].endsWith(`:${PORT}`)) {
            return Number(cols[4]) || 0;
          }
        }
      } else {
        const out = execFileSync('lsof', [`-tiTCP:${PORT}`, '-sTCP:LISTEN'], {
          encoding: 'utf8'
        }).trim();
        const firstPid = Number((out.split(/\r?\n/)[0] || '').trim());
        if (firstPid > 0) return firstPid;
      }
    } catch {
      // 忽略探测异常（如无权限或未安装 lsof）
    }
    return 0;
  };

  const probeTcp = () => new Promise((resolve) => {
    const socket = net.createConnection({ host: HOST, port: PORT });
    socket.setTimeout(800);
    socket.on('connect', () => { socket.destroy(); resolve(true); });
    socket.on('timeout', () => { socket.destroy(); resolve(false); });
    socket.on('error', () => resolve(false));
  });

  const checkOmniDesk = () => new Promise((resolve) => {
    const req = http.get({ host: HOST, port: PORT, path: '/', timeout: 1500 }, (res) => {
      let body = '';
      res.on('data', (chunk) => {
        if (body.length < 4096) body += chunk.toString('utf8');
      });
      res.on('end', () => resolve(res.statusCode === 200 && body.includes('OmniDesk')));
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });

  // 1. 端口已被监听：识别是已运行的 OmniDesk 还是端口冲突
  if (await probeTcp()) {
    if (await checkOmniDesk()) {
      let pid = 0;
      if (fs.existsSync(pidFile)) {
        const oldPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        if (isAlive(oldPid)) pid = oldPid;
      }
      if (!pid) {
        pid = findPortPid();
        if (pid > 0) fs.writeFileSync(pidFile, String(pid));
      }
      console.log(`OmniDesk 已在运行中${pid > 0 ? ` (PID: ${pid})` : ''}`);
      console.log(`访问地址: http://${HOST}:${PORT}`);
      process.exit(0);
    }

    const occupyPid = findPortPid();
    const changePortHint = process.platform === 'win32'
      ? 'set PORT=3457 && start.bat'
      : 'PORT=3457 ./start.sh';
    console.error(`[错误] 端口 ${PORT} 已被其他程序占用${occupyPid > 0 ? ` (PID: ${occupyPid})` : ''}`);
    console.error(`建议: 关闭占用程序，或在命令行执行 ${changePortHint} 更换端口`);
    process.exit(1);
  }

  // 2. 后台静默拉起 server.js（脱离控制台且隐藏窗口）
  console.log('正在启动 OmniDesk...');
  const outFd = fs.openSync(logOut, 'w');
  const errFd = fs.openSync(logErr, 'w');
  const child = spawn(process.execPath, [__filename], {
    cwd: ROOT_DIR,
    env: process.env,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', outFd, errFd]
  });
  child.unref();
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  fs.writeFileSync(pidFile, String(child.pid));

  // 3. 轮询等待端口就绪（最多 6 秒）
  for (let i = 0; i < 40; i++) {
    if (!isAlive(child.pid)) {
      try { fs.unlinkSync(pidFile); } catch {}
      console.error('[错误] OmniDesk 启动后异常退出，错误信息如下：');
      if (fs.existsSync(logErr)) {
        console.error(fs.readFileSync(logErr, 'utf8'));
      }
      process.exit(1);
    }
    if (await probeTcp()) {
      console.log(`OmniDesk 启动成功 (PID: ${child.pid})`);
      console.log(`访问地址: http://${HOST}:${PORT}`);
      console.log(`数据文件: ${DATA_FILE}`);
      process.exit(0);
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  console.log(`OmniDesk 已启动 (PID: ${child.pid})，正在初始化...`);
  process.exit(0);
}

/**
 * 跨平台开机静默自启管理（无需管理员/sudo权限，开机仅后台启动服务，绝不弹出浏览器）
 * - Windows: %APPDATA%\...\Startup\OmniDesk-AutoStart.vbs
 * - macOS:   ~/Library/LaunchAgents/com.omnidesk.server.plist (launchctl)
 * - Linux:   ~/.config/systemd/user/omnidesk.service (systemd --user)，无 systemd 时自动回退 crontab @reboot
 */
const os = require('os');

function getAutostartTarget() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || '';
    const filePath = appData
      ? path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'OmniDesk-AutoStart.vbs')
      : '';
    return { platform: 'win32', filePath, hintScript: 'autostart.bat' };
  }
  if (process.platform === 'darwin') {
    const home = os.homedir();
    const filePath = home ? path.join(home, 'Library', 'LaunchAgents', 'com.omnidesk.server.plist') : '';
    return { platform: 'darwin', filePath, hintScript: './autostart.sh' };
  }
  const home = os.homedir();
  const filePath = home ? path.join(home, '.config', 'systemd', 'user', 'omnidesk.service') : '';
  return { platform: 'linux', filePath, hintScript: './autostart.sh' };
}

function hasSystemctlUser() {
  try {
    execFileSync('systemctl', ['--user', '--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function isAutostartInstalled() {
  const t = getAutostartTarget();
  if (t.platform === 'win32' || t.platform === 'darwin') {
    return Boolean(t.filePath && fs.existsSync(t.filePath));
  }
  if (t.filePath && fs.existsSync(t.filePath)) return true;
  // 兜底检查 Linux crontab
  try {
    const out = execFileSync('crontab', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.includes('# OmniDesk-AutoStart');
  } catch {
    return false;
  }
}

function installAutostart() {
  const t = getAutostartTarget();
  if (!t.filePath) {
    throw new Error('无法定位当前用户的开机启动配置目录');
  }

  if (t.platform === 'win32') {
    const nodeExe = process.execPath.replace(/"/g, '""');
    const serverJs = __filename.replace(/"/g, '""');
    const workDir = ROOT_DIR.replace(/"/g, '""');
    const vbsContent = [
      'Set WshShell = CreateObject("WScript.Shell")',
      `WshShell.CurrentDirectory = "${workDir}"`,
      `WshShell.Run """${nodeExe}"" ""${serverJs}"" --daemon", 0, False`,
      'Set WshShell = Nothing'
    ].join('\r\n') + '\r\n';
    fs.mkdirSync(path.dirname(t.filePath), { recursive: true });
    fs.writeFileSync(t.filePath, vbsContent, 'utf8');
    return t.filePath;
  }

  if (t.platform === 'darwin') {
    const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const logOut = path.join(LOGS_DIR, 'server.log');
    const logErr = path.join(LOGS_DIR, 'server.err.log');
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.omnidesk.server</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEsc(process.execPath)}</string>
    <string>${xmlEsc(__filename)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEsc(ROOT_DIR)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PORT</key>
    <string>${xmlEsc(String(PORT))}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>StandardOutPath</key>
  <string>${xmlEsc(logOut)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEsc(logErr)}</string>
</dict>
</plist>
`;
    fs.mkdirSync(path.dirname(t.filePath), { recursive: true });
    fs.writeFileSync(t.filePath, plist, 'utf8');
    try { execFileSync('launchctl', ['unload', t.filePath], { stdio: 'ignore' }); } catch {}
    try { execFileSync('launchctl', ['load', '-w', t.filePath], { stdio: 'ignore' }); } catch {}
    return t.filePath;
  }

  // Linux: 优先 systemd --user，不可用时回退 crontab @reboot
  if (hasSystemctlUser()) {
    const unit = `[Unit]
Description=OmniDesk Personal Workspace Server
After=network.target

[Service]
Type=simple
WorkingDirectory=${ROOT_DIR}
Environment=PORT=${PORT}
ExecStart="${process.execPath}" "${__filename}"
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`;
    fs.mkdirSync(path.dirname(t.filePath), { recursive: true });
    fs.writeFileSync(t.filePath, unit, 'utf8');
    try { execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' }); } catch {}
    try { execFileSync('systemctl', ['--user', 'enable', 'omnidesk.service'], { stdio: 'ignore' }); } catch {}
    return t.filePath;
  }

  let curCron = '';
  try {
    curCron = execFileSync('crontab', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {}
  const lines = curCron.split(/\r?\n/).filter(l => l.trim() && !l.includes('# OmniDesk-AutoStart'));
  lines.push(`@reboot cd "${ROOT_DIR}" && PORT=${PORT} "${process.execPath}" "${__filename}" --daemon >/dev/null 2>&1 # OmniDesk-AutoStart`);
  execFileSync('crontab', ['-'], { input: lines.join('\n') + '\n', encoding: 'utf8' });
  return 'crontab (@reboot)';
}

function uninstallAutostart() {
  const t = getAutostartTarget();
  let removed = false;

  if (t.platform === 'win32') {
    if (t.filePath && fs.existsSync(t.filePath)) {
      fs.unlinkSync(t.filePath);
      removed = true;
    }
    return removed;
  }

  if (t.platform === 'darwin') {
    if (t.filePath && fs.existsSync(t.filePath)) {
      try { execFileSync('launchctl', ['unload', '-w', t.filePath], { stdio: 'ignore' }); } catch {}
      fs.unlinkSync(t.filePath);
      removed = true;
    }
    return removed;
  }

  if (t.filePath && fs.existsSync(t.filePath)) {
    try { execFileSync('systemctl', ['--user', 'disable', 'omnidesk.service'], { stdio: 'ignore' }); } catch {}
    fs.unlinkSync(t.filePath);
    try { execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' }); } catch {}
    removed = true;
  }
  try {
    const curCron = execFileSync('crontab', ['-l'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (curCron.includes('# OmniDesk-AutoStart')) {
      const kept = curCron.split(/\r?\n/).filter(l => !l.includes('# OmniDesk-AutoStart')).join('\n').trim();
      execFileSync('crontab', ['-'], { input: kept ? kept + '\n' : '', encoding: 'utf8' });
      removed = true;
    }
  } catch {}
  return removed;
}

function handleAutostartCli(action) {
  const t = getAutostartTarget();

  if (action === 'status') {
    process.exit(isAutostartInstalled() ? 0 : 1);
  }

  if (action === 'uninstall') {
    const removed = uninstallAutostart();
    console.log(removed ? '[开机自启] 已成功取消 OmniDesk 开机自动启动。' : '[开机自启] 当前未注册开机自动启动。');
    process.exit(0);
  }

  if (action === 'install') {
    try {
      const targetLoc = installAutostart();
      console.log('[开机自启] 注册成功！下次开机将自动在后台静默启动服务（不弹出浏览器）。');
      console.log(`[开机自启] 配置位置: ${targetLoc}`);
    } catch (err) {
      console.error(`[开机自启] 注册失败: ${err.message}`);
      process.exit(1);
    }
    if (process.argv.includes('--install-autostart')) process.exit(0);
    return;
  }

  if (action === 'prompt') {
    if (isAutostartInstalled()) {
      console.log(`[开机自启] 已注册（开机自动静默启动服务；如需管理或取消请运行 ${t.hintScript}）`);
      process.exit(0);
    }
    if (!process.stdin.isTTY) {
      process.exit(0);
    }
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('\n是否将 OmniDesk 注册为开机自动启动（后台静默运行，不弹浏览器）？[Y/N，默认 N]: ', (ans) => {
      rl.close();
      if (/^y(es)?$/i.test(String(ans || '').trim())) {
        handleAutostartCli('install');
      }
      process.exit(0);
    });
    return;
  }

  if (action === 'menu') {
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const showMenu = () => {
      const installed = isAutostartInstalled();
      console.log('\n==================================================');
      console.log('        OmniDesk 开机自动启动管理工具');
      console.log('==================================================');
      console.log(`  当前状态: ${installed ? '[ 已注册开机自动启动（后台静默运行，不弹浏览器） ]' : '[ 未注册开机自动启动 ]'}`);
      console.log('');
      console.log('  [1] 注册开机自动启动');
      console.log('  [2] 取消开机自动启动');
      console.log('  [0] 退出');
      console.log('');
      rl.question('请输入数字并按回车 [1 / 2 / 0]: ', (ans) => {
        const c = String(ans || '').trim();
        if (c === '1') {
          console.log('');
          try {
            const targetLoc = installAutostart();
            console.log('[开机自启] 注册成功！下次开机将自动在后台静默启动服务（不弹出浏览器）。');
            console.log(`[开机自启] 配置位置: ${targetLoc}`);
          } catch (err) {
            console.error(`[开机自启] 注册失败: ${err.message}`);
          }
          showMenu();
        } else if (c === '2') {
          console.log('');
          const removed = uninstallAutostart();
          console.log(removed ? '[开机自启] 已成功取消 OmniDesk 开机自动启动。' : '[开机自启] 当前未注册开机自动启动。');
          showMenu();
        } else if (c === '0') {
          rl.close();
          process.exit(0);
        } else {
          showMenu();
        }
      });
    };
    showMenu();
  }
}

/**
 * CLI 辅助：询问正在运行的服务是否已有打开的工作台页面
 * - 有活跃页面：触发自动刷新，进程退出码 0（启动脚本不再重复开浏览器）
 * - 无活跃页面：进程退出码 10（启动脚本继续调用系统浏览器打开工作台）
 */
async function handleOpenOrReloadCli() {
  try {
    const resp = await fetch(`http://${HOST}:${PORT}/api/ai/system/open-or-reload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ waitMs: 1400 }),
      signal: AbortSignal.timeout(3000)
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.ok && data.reloaded) {
      console.log(`[OmniDesk] 检测到浏览器已打开工作台，已通知现有页面自动刷新，无需重复打开新标签页。`);
      process.exit(0);
    }
  } catch (_) {}
  process.exit(10);
}

if (process.argv.includes('--open-or-reload')) {
  handleOpenOrReloadCli();
} else if (process.argv.includes('--autostart-status')) {
  handleAutostartCli('status');
} else if (process.argv.includes('--autostart-prompt')) {
  handleAutostartCli('prompt');
} else if (process.argv.includes('--autostart-menu')) {
  handleAutostartCli('menu');
} else if (process.argv.includes('--install-autostart')) {
  handleAutostartCli('install');
} else if (process.argv.includes('--uninstall-autostart')) {
  handleAutostartCli('uninstall');
} else if (process.argv.includes('--daemon')) {
  runDaemonLauncher().catch((err) => {
    console.error('[错误] 启动失败:', err && err.message ? err.message : err);
    process.exit(1);
  });
} else {
  ensureDataFile();
  server.listen(PORT, HOST, () => {
    reminderScheduler.start(5000);
    console.log(`OmniDesk 已启动: http://${HOST}:${PORT}`);
    console.log(`本地数据文件: ${DATA_FILE}`);
    writeAppLog('INFO', 'SERVER', `OmniDesk 服务启动成功`, {
      url: `http://${HOST}:${PORT}`,
      pid: process.pid,
      modelsCount: readModels().length,
      systemProxy: getSystemProxyUrl(true) || 'none',
      maxLogMB: Math.round((LOG_MAX_FILE_BYTES * 2) / (1024 * 1024))
    });
  });
}
