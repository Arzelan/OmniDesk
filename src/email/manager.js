/**
 * OmniDesk 2.0 Email 管理引擎（IMAP 收信/管理 + SMTP 发信 + 白名单来信转随手记 + 未确认重要提醒邮件兜底）
 * - 邮箱授权码支持复用 1.0 AES-256-GCM 加密金库落盘 + 服务端纯内存托管缓存
 * - 严格按 UID/Message-ID 去重，防止重复转随手记或重复发提醒邮件
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AI_PATHS, ensureAiDirs, readJsonSafe, writeJsonAtomic } = require('../core/paths');
const notifier = require('../scheduler/notifier');

const EMAIL_PROVIDER_PRESETS = {
  qq:      { label: 'QQ 邮箱',       imapHost: 'imap.qq.com',           imapPort: 993, smtpHost: 'smtp.qq.com',           smtpPort: 465 },
  '163':   { label: '网易 163 邮箱',  imapHost: 'imap.163.com',          imapPort: 993, smtpHost: 'smtp.163.com',          smtpPort: 465 },
  '126':   { label: '网易 126 邮箱',  imapHost: 'imap.126.com',          imapPort: 993, smtpHost: 'smtp.126.com',          smtpPort: 465 },
  gmail:   { label: 'Gmail',         imapHost: 'imap.gmail.com',        imapPort: 993, smtpHost: 'smtp.gmail.com',        smtpPort: 465 },
  outlook: { label: 'Outlook',       imapHost: 'outlook.office365.com', imapPort: 993, smtpHost: 'smtp.office365.com',    smtpPort: 587 },
  aliyun:  { label: '阿里企业邮箱',    imapHost: 'imap.qiye.aliyun.com',  imapPort: 993, smtpHost: 'smtp.qiye.aliyun.com',  smtpPort: 465 }
};

// 服务端纯内存托管邮箱授权码（绝不下发前端）
let runtimeCachedPassword = '';
let bgTimer = null;
let lastInboundPollAt = 0;

function createDefaultEmailConfig() {
  return {
    enabled: false,
    address: '',
    password: '', // 若开启 1.0 金库则以密文存储
    displayName: 'OmniDesk',
    imapHost: '',
    imapPort: 993,
    imapSecure: true,
    smtpHost: '',
    smtpPort: 465,
    smtpSecure: true,
    // 重要定时提醒「未点知道了」邮件兜底推送配置
    reminderEmail: {
      enabled: true,
      toAddress: '', // 留空默认发给自己的 address
      graceMinutes: 5 // 到点后超过 N 分钟仍未在网页点「我知道了」，才发邮件兜底
    },
    // 指定发件人来信自动转随手记 + AI 提醒分析
    inboundToMemo: {
      enabled: false,
      allowedSenders: [], // 指定发件人邮箱地址白名单（小写匹配）
      pollIntervalMinutes: 5,
      autoDetectReminder: true,
      defaultTag: '邮件来信'
    },
    updatedAt: Date.now()
  };
}

function readRawEmailConfig() {
  ensureAiDirs();
  const defaults = createDefaultEmailConfig();
  const raw = readJsonSafe(AI_PATHS.emailConfigFile, null);
  if (!raw || typeof raw !== 'object') return defaults;
  return {
    ...defaults,
    ...raw,
    reminderEmail: { ...defaults.reminderEmail, ...(raw.reminderEmail || {}) },
    inboundToMemo: {
      ...defaults.inboundToMemo,
      ...(raw.inboundToMemo || {}),
      allowedSenders: Array.isArray(raw.inboundToMemo?.allowedSenders) ? raw.inboundToMemo.allowedSenders : []
    }
  };
}

function readEmailState() {
  ensureAiDirs();
  const raw = readJsonSafe(AI_PATHS.emailStateFile, null);
  return {
    processedIds: Array.isArray(raw?.processedIds) ? raw.processedIds : [],
    lastSyncAt: Number(raw?.lastSyncAt) || 0,
    lastSyncCount: Number(raw?.lastSyncCount) || 0,
    lastError: String(raw?.lastError || '')
  };
}

function writeEmailState(state) {
  ensureAiDirs();
  const trimmed = {
    ...state,
    processedIds: Array.isArray(state.processedIds) ? state.processedIds.slice(-500) : []
  };
  writeJsonAtomic(AI_PATHS.emailStateFile, trimmed);
}

/**
 * 解析当前可用的明文邮箱配置（严格遵守 1.0 金库锁定状态 + 2.0 内存托管）
 */
function resolveEmailRuntimeConfig(bridge) {
  const cfg = readRawEmailConfig();
  let pass = String(cfg.password || '');

  if (pass && typeof bridge?.decryptSecretText === 'function' && pass.startsWith('enc:v1:')) {
    if (bridge.isVaultUnlocked?.()) {
      pass = bridge.decryptSecretText(pass);
      if (pass && !pass.includes('解密失败')) {
        runtimeCachedPassword = pass;
      }
    } else if (runtimeCachedPassword) {
      pass = runtimeCachedPassword;
    } else {
      const err = new Error('邮箱授权码受 1.0 加密金库保护，请先解锁一次金库激活内存托管');
      err.code = 'VAULT_LOCKED';
      throw err;
    }
  } else if (pass && !pass.startsWith('enc:v1:')) {
    runtimeCachedPassword = pass;
  }

  return { ...cfg, password: pass };
}

/**
 * 返回给前端的安全配置视图（绝不下发明文授权码）
 */
function getEmailConfigForClient(bridge) {
  const cfg = readRawEmailConfig();
  const state = readEmailState();
  return {
    ...cfg,
    password: cfg.password ? '••••••••' : '',
    hasPassword: Boolean(cfg.password),
    passwordCachedReady: Boolean(runtimeCachedPassword || (cfg.password && !cfg.password.startsWith('enc:v1:')) || bridge?.isVaultUnlocked?.()),
    presets: EMAIL_PROVIDER_PRESETS,
    syncState: state
  };
}

/**
 * 保存邮箱配置（若开启了 1.0 金库则自动加密授权码落盘）
 */
function saveEmailConfig(patch = {}, bridge) {
  const cur = readRawEmailConfig();
  let nextPassword = cur.password;

  if (patch.password !== undefined && patch.password !== '' && !String(patch.password).includes('••••')) {
    const plain = String(patch.password).trim();
    runtimeCachedPassword = plain;
    if (bridge?.isVaultEnabled?.()) {
      if (!bridge.isVaultUnlocked?.()) {
        const err = new Error('加密金库已锁定，请先解锁后再修改邮箱授权码');
        err.code = 'VAULT_LOCKED';
        throw err;
      }
      nextPassword = bridge.encryptSecretText(plain);
    } else {
      nextPassword = plain;
    }
  }

  const normalizeSenders = (raw) => {
    if (Array.isArray(raw)) {
      return [...new Set(raw.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))];
    }
    if (typeof raw === 'string') {
      return [...new Set(raw.split(/[,，;\n\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))];
    }
    return cur.inboundToMemo.allowedSenders;
  };

  const next = {
    ...cur,
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
    address: patch.address !== undefined ? String(patch.address).trim() : cur.address,
    password: nextPassword,
    displayName: patch.displayName !== undefined ? (String(patch.displayName).trim() || 'OmniDesk') : cur.displayName,
    imapHost: patch.imapHost !== undefined ? String(patch.imapHost).trim() : cur.imapHost,
    imapPort: patch.imapPort !== undefined ? (Number(patch.imapPort) || 993) : cur.imapPort,
    imapSecure: patch.imapSecure !== undefined ? Boolean(patch.imapSecure) : cur.imapSecure,
    smtpHost: patch.smtpHost !== undefined ? String(patch.smtpHost).trim() : cur.smtpHost,
    smtpPort: patch.smtpPort !== undefined ? (Number(patch.smtpPort) || 465) : cur.smtpPort,
    smtpSecure: patch.smtpSecure !== undefined ? Boolean(patch.smtpSecure) : cur.smtpSecure,
    reminderEmail: {
      ...cur.reminderEmail,
      ...(patch.reminderEmail || {}),
      graceMinutes: Math.max(1, Math.min(120, Number(patch.reminderEmail?.graceMinutes ?? cur.reminderEmail.graceMinutes) || 5))
    },
    inboundToMemo: {
      ...cur.inboundToMemo,
      ...(patch.inboundToMemo || {}),
      allowedSenders: patch.inboundToMemo?.allowedSenders !== undefined
        ? normalizeSenders(patch.inboundToMemo.allowedSenders)
        : cur.inboundToMemo.allowedSenders,
      pollIntervalMinutes: Math.max(1, Math.min(120, Number(patch.inboundToMemo?.pollIntervalMinutes ?? cur.inboundToMemo.pollIntervalMinutes) || 5))
    },
    updatedAt: Date.now()
  };

  writeJsonAtomic(AI_PATHS.emailConfigFile, next);
  return getEmailConfigForClient(bridge);
}

function clearRuntimePasswordCache() {
  runtimeCachedPassword = '';
}

function refreshRuntimePasswordIfUnlocked(bridge) {
  try {
    const cfg = readRawEmailConfig();
    if (cfg.password && cfg.password.startsWith('enc:v1:') && bridge?.isVaultUnlocked?.()) {
      const plain = bridge.decryptSecretText(cfg.password);
      if (plain && !plain.includes('解密失败')) {
        runtimeCachedPassword = plain;
      }
    }
  } catch (_) {}
}

/* ==================== IMAP & SMTP 核心连接封装 ==================== */
function formatEmailFriendlyError(err, host = '') {
  const raw = String(err?.responseText || err?.response || err?.message || err || '').trim();
  const isNetease = /(163|126|yeah)\.com/i.test(host) || /(163|126|188)\.com/i.test(raw);
  if (/unsafe login/i.test(raw)) {
    return `网易邮箱拒绝登录 (Unsafe Login)：已自动补充 IMAP ID 标识，若仍报错请确认已在网页版开启 IMAP/SMTP 服务并使用授权密码 (${raw})`;
  }
  if (/535|auth|authentication failed|invalid login|login failed|command failed/i.test(raw)) {
    if (isNetease) {
      return '认证失败：网易 163/126 不支持直接使用登录密码，请登录网页版 163 邮箱 → 设置 → POP3/SMTP/IMAP → 开启 IMAP/SMTP 服务并「新增授权密码」（16位）填入密码框';
    }
    return `认证失败：请确认填写的是邮箱「客户端授权码 / 应用专用密码」（而非网页登录密码），且已开启 IMAP/SMTP 服务（原错误：${raw.slice(0, 120)}）`;
  }
  if (/ETIMEDOUT|ECONNREFUSED|ENOTFOUND|timeout/i.test(raw)) {
    return `无法连接到服务器 ${host || ''}：请检查服务器地址/端口是否正确以及本地网络/代理设置（${raw.slice(0, 100)}）`;
  }
  return raw || '连接失败';
}

function mergeOverrideConfig(baseCfg, overrideCfg) {
  if (!overrideCfg || typeof overrideCfg !== 'object') return baseCfg;
  const nextPass = overrideCfg.password && !String(overrideCfg.password).includes('••••')
    ? String(overrideCfg.password).trim()
    : baseCfg.password;
  return {
    ...baseCfg,
    ...(overrideCfg.address !== undefined ? { address: String(overrideCfg.address).trim() } : {}),
    ...(overrideCfg.imapHost !== undefined ? { imapHost: String(overrideCfg.imapHost).trim() } : {}),
    ...(overrideCfg.imapPort !== undefined ? { imapPort: Number(overrideCfg.imapPort) || 993 } : {}),
    ...(overrideCfg.imapSecure !== undefined ? { imapSecure: Boolean(overrideCfg.imapSecure) } : {}),
    ...(overrideCfg.smtpHost !== undefined ? { smtpHost: String(overrideCfg.smtpHost).trim() } : {}),
    ...(overrideCfg.smtpPort !== undefined ? { smtpPort: Number(overrideCfg.smtpPort) || 465 } : {}),
    ...(overrideCfg.smtpSecure !== undefined ? { smtpSecure: Boolean(overrideCfg.smtpSecure) } : {}),
    password: nextPass
  };
}

async function withImapClient(bridge, fn, overrideCfg = null) {
  let cfg;
  if (overrideCfg && overrideCfg.password && !String(overrideCfg.password).includes('••••')) {
    cfg = mergeOverrideConfig(readRawEmailConfig(), overrideCfg);
  } else {
    cfg = mergeOverrideConfig(resolveEmailRuntimeConfig(bridge), overrideCfg);
  }
  if (!cfg.address || !cfg.password || !cfg.imapHost) {
    throw new Error('请先完善邮箱地址、客户端授权密码与 IMAP 服务器配置');
  }
  const { ImapFlow } = require('imapflow');
  const client = new ImapFlow({
    host: cfg.imapHost,
    port: Number(cfg.imapPort) || 993,
    secure: cfg.imapSecure !== false,
    auth: { user: cfg.address, pass: cfg.password },
    // 网易 163/126/yeah.net 强制要求 RFC 2971 IMAP ID 身份标识，否则会报 Unsafe Login
    clientInfo: {
      name: 'OmniDesk',
      version: '2.0.0',
      vendor: 'OmniDesk',
      contact: cfg.address
    },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    logger: false
  });
  await client.connect();
  try {
    return await fn(client, cfg);
  } finally {
    try { await client.logout(); } catch (_) {}
  }
}

function createSmtpTransporter(cfg) {
  const nodemailer = require('nodemailer');
  if (!cfg.address || !cfg.password || !cfg.smtpHost) {
    throw new Error('请先完善邮箱地址、客户端授权密码与 SMTP 服务器配置');
  }
  const port = Number(cfg.smtpPort) || 465;
  return nodemailer.createTransport({
    host: cfg.smtpHost,
    port,
    secure: port === 465 ? true : Boolean(cfg.smtpSecure),
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    auth: { user: cfg.address, pass: cfg.password }
  });
}

async function testConnection(bridge, overrideCfg = null) {
  let cfg;
  if (overrideCfg && overrideCfg.password && !String(overrideCfg.password).includes('••••')) {
    cfg = mergeOverrideConfig(readRawEmailConfig(), overrideCfg);
  } else {
    cfg = mergeOverrideConfig(resolveEmailRuntimeConfig(bridge), overrideCfg);
  }
  const res = { imap: { ok: false, error: '' }, smtp: { ok: false, error: '' } };

  try {
    await withImapClient(bridge, async (client) => {
      await client.mailboxOpen('INBOX');
    }, cfg);
    res.imap.ok = true;
  } catch (err) {
    res.imap.error = formatEmailFriendlyError(err, cfg.imapHost);
  }

  try {
    const transporter = createSmtpTransporter(cfg);
    await transporter.verify();
    res.smtp.ok = true;
  } catch (err) {
    res.smtp.error = formatEmailFriendlyError(err, cfg.smtpHost);
  }

  return { ok: res.imap.ok && res.smtp.ok, ...res };
}

/**
 * 获取最近邮件列表（支持按文件夹、仅看未读与关键词筛选）
 */
async function listRecentEmails({ folder = 'INBOX', limit = 15, unreadOnly = false, search = '' } = {}, bridge) {
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 15));
  return withImapClient(bridge, async (client) => {
    const lock = await client.getMailboxLock(folder || 'INBOX');
    try {
      const total = client.mailbox?.exists || 0;
      if (total === 0) return { folder, total: 0, items: [] };

      let uids = [];
      if (unreadOnly) {
        uids = await client.search({ seen: false }, { uid: true });
      } else {
        const startSeq = Math.max(1, total - safeLimit * 2 + 1);
        const fetched = [];
        for await (const msg of client.fetch(`${startSeq}:${total}`, { uid: true, envelope: true, flags: true, internalDate: true })) {
          fetched.push(formatEnvelopeItem(msg));
        }
        fetched.sort((a, b) => (b.dateMs || 0) - (a.dateMs || 0));
        let filtered = fetched;
        if (search) {
          const q = search.toLowerCase();
          filtered = fetched.filter((m) =>
            m.subject.toLowerCase().includes(q) || m.fromAddress.toLowerCase().includes(q) || m.fromName.toLowerCase().includes(q)
          );
        }
        return { folder, total, items: filtered.slice(0, safeLimit) };
      }

      const targetUids = uids.slice(-safeLimit);
      if (!targetUids.length) return { folder, total, items: [] };
      const items = [];
      for await (const msg of client.fetch(targetUids, { uid: true, envelope: true, flags: true, internalDate: true }, { uid: true })) {
        items.push(formatEnvelopeItem(msg));
      }
      items.sort((a, b) => (b.dateMs || 0) - (a.dateMs || 0));
      return { folder, total, items };
    } finally {
      lock.release();
    }
  });
}

function formatEnvelopeItem(msg) {
  const env = msg.envelope || {};
  const fromObj = Array.isArray(env.from) && env.from[0] ? env.from[0] : {};
  const flags = msg.flags instanceof Set ? Array.from(msg.flags) : [];
  const dt = env.date || msg.internalDate || new Date();
  return {
    uid: msg.uid,
    messageId: env.messageId || `uid-${msg.uid}`,
    subject: env.subject || '（无主题）',
    fromName: fromObj.name || fromObj.address || '未知发件人',
    fromAddress: String(fromObj.address || '').toLowerCase(),
    date: new Date(dt).toISOString(),
    dateMs: new Date(dt).getTime() || 0,
    seen: flags.includes('\\Seen'),
    flagged: flags.includes('\\Flagged')
  };
}

/**
 * 读取指定 UID 邮件的完整解析正文与附件清单
 */
async function readEmailByUid(uid, { folder = 'INBOX', includeAttachmentsData = false } = {}, bridge) {
  const { simpleParser } = require('mailparser');
  const numUid = Number(uid);
  if (!numUid) throw new Error('无效的邮件 UID');

  return withImapClient(bridge, async (client) => {
    const lock = await client.getMailboxLock(folder || 'INBOX');
    try {
      const msg = await client.fetchOne(numUid, { uid: true, source: true, flags: true }, { uid: true });
      if (!msg || !msg.source) throw new Error(`未找到 UID=${numUid} 的邮件`);
      const parsed = await simpleParser(msg.source);
      const fromVal = parsed.from?.value?.[0] || {};
      const textBody = (parsed.text || '').trim() || stripHtmlToText(parsed.html || '');
      const attachments = (parsed.attachments || []).map((a) => ({
        filename: a.filename || 'attachment.bin',
        contentType: a.contentType || 'application/octet-stream',
        size: a.size || (a.content ? a.content.length : 0),
        ...(includeAttachmentsData ? { content: a.content } : {})
      }));

      return {
        uid: numUid,
        messageId: parsed.messageId || `uid-${numUid}`,
        subject: parsed.subject || '（无主题）',
        fromName: fromVal.name || fromVal.address || '',
        fromAddress: String(fromVal.address || '').toLowerCase(),
        to: parsed.to?.text || '',
        date: parsed.date ? parsed.date.toISOString() : '',
        text: textBody.slice(0, 16000),
        attachments
      };
    } finally {
      lock.release();
    }
  });
}

function stripHtmlToText(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 管理邮件：标为已读 / 未读 / 星标 / 取消星标 / 删除
 */
async function manageEmail(uid, action, { folder = 'INBOX' } = {}, bridge) {
  const numUid = Number(uid);
  if (!numUid) throw new Error('无效的邮件 UID');

  return withImapClient(bridge, async (client) => {
    const lock = await client.getMailboxLock(folder || 'INBOX');
    try {
      if (action === 'mark_read') {
        await client.messageFlagsAdd(numUid, ['\\Seen'], { uid: true });
      } else if (action === 'mark_unread') {
        await client.messageFlagsRemove(numUid, ['\\Seen'], { uid: true });
      } else if (action === 'flag') {
        await client.messageFlagsAdd(numUid, ['\\Flagged'], { uid: true });
      } else if (action === 'unflag') {
        await client.messageFlagsRemove(numUid, ['\\Flagged'], { uid: true });
      } else if (action === 'delete') {
        await client.messageDelete(numUid, { uid: true });
      } else {
        throw new Error(`不支持的邮件管理动作: ${action}`);
      }
      return { ok: true, uid: numUid, action };
    } finally {
      lock.release();
    }
  });
}

/**
 * 发送邮件（SMTP）
 */
async function sendEmail({ to, subject, text, html }, bridge) {
  const cfg = resolveEmailRuntimeConfig(bridge);
  const targetTo = String(to || cfg.reminderEmail?.toAddress || cfg.address || '').trim();
  if (!targetTo) throw new Error('缺少收件人邮箱地址');

  const transporter = createSmtpTransporter(cfg);
  const info = await transporter.sendMail({
    from: `"${cfg.displayName || 'OmniDesk'}" <${cfg.address}>`,
    to: targetTo,
    subject: String(subject || 'OmniDesk 通知'),
    text: String(text || ''),
    ...(html ? { html } : {})
  });
  bridge.writeAppLog?.('INFO', 'EMAIL', `已发送邮件至 ${targetTo}: ${subject}`, { messageId: info.messageId });
  return { ok: true, to: targetTo, messageId: info.messageId };
}

/* ==================== 指定发件人来信 -> 自动转随手记 + AI 提醒分析 ==================== */
async function syncInboundEmailsToMemos(bridge, { manual = false } = {}) {
  const cfg = readRawEmailConfig();
  if (!cfg.enabled || !cfg.inboundToMemo?.enabled) {
    return { skipped: true, reason: '未开启「指定邮箱来信转随手记」功能' };
  }
  const allowList = cfg.inboundToMemo.allowedSenders || [];
  if (!allowList.length) {
    return { skipped: true, reason: '尚未配置允许转随手记的发件人邮箱白名单' };
  }

  // 若金库未解锁且无内存托管密码，静默跳过避免后台报错
  if (!manual && cfg.password?.startsWith('enc:v1:') && !bridge.isVaultUnlocked?.() && !runtimeCachedPassword) {
    return { skipped: true, reason: '加密金库未解锁且无内存托管授权码，跳过本次后台收信' };
  }

  const state = readEmailState();
  const processedSet = new Set(state.processedIds);
  const imported = [];

  try {
    const recent = await listRecentEmails({ folder: 'INBOX', limit: 20 }, bridge);
    const candidates = (recent.items || []).filter((it) => {
      if (processedSet.has(it.messageId)) return false;
      return allowList.includes(it.fromAddress);
    });

    for (const cand of candidates) {
      const full = await readEmailByUid(cand.uid, { folder: 'INBOX', includeAttachmentsData: true }, bridge);
      const savedAttachments = [];
      for (const att of (full.attachments || []).slice(0, 5)) {
        if (att.content && typeof bridge.saveMemoAttachmentBuffer === 'function') {
          const saved = bridge.saveMemoAttachmentBuffer(att.content, att.filename, att.contentType);
          if (saved) savedAttachments.push(saved);
        }
      }

      const tag = String(cfg.inboundToMemo.defaultTag || '邮件来信').replace(/^#/, '');
      const memoContent = [
        `📧 **邮件主题**：${full.subject}`,
        `发件人：${full.fromName} <${full.fromAddress}>`,
        '',
        full.text.slice(0, 4000),
        '',
        `#${tag}`
      ].join('\n');

      const createdMemo = bridge.createMemoFromEmail
        ? bridge.createMemoFromEmail({ content: memoContent, attachments: savedAttachments })
        : null;

      let remindersCreatedCount = 0;
      if (cfg.inboundToMemo.autoDetectReminder && typeof bridge.detectAndCreateRemindersFromEmail === 'function') {
        try {
          const remRes = await bridge.detectAndCreateRemindersFromEmail(memoContent, savedAttachments, createdMemo?.id || '');
          remindersCreatedCount = remRes?.createdCount || 0;
        } catch (remErr) {
          bridge.writeAppLog?.('WARN', 'EMAIL_SYNC', `邮件转提醒分析异常: ${remErr.message}`);
        }
      }

      processedSet.add(cand.messageId);
      imported.push({
        subject: full.subject,
        from: full.fromAddress,
        memoId: createdMemo?.id || '',
        attachmentsCount: savedAttachments.length,
        remindersCreatedCount
      });

      notifier.pushInboxMessage({
        agentId: 'default',
        agentName: '邮件同步助手',
        agentAvatar: '📧',
        kind: 'reflection',
        title: `新邮件已转存随手记：${full.subject.slice(0, 22)}`,
        content: `收到来自 ${full.fromAddress} 的邮件，已自动保存至随手记（含 ${savedAttachments.length} 个附件）${remindersCreatedCount ? `，并自动创建了 ${remindersCreatedCount} 条定时提醒` : ''}。`
      });
    }

    state.processedIds = Array.from(processedSet);
    state.lastSyncAt = Date.now();
    state.lastSyncCount = imported.length;
    state.lastError = '';
    writeEmailState(state);

    if (imported.length > 0) {
      bridge.writeAppLog?.('INFO', 'EMAIL_SYNC', `已同步 ${imported.length} 封白名单邮件至随手记`, { imported });
    }
    return { ok: true, importedCount: imported.length, imported };
  } catch (err) {
    state.lastError = err.message || String(err);
    writeEmailState(state);
    bridge.writeAppLog?.('ERROR', 'EMAIL_SYNC', `收信同步失败: ${err.message}`);
    throw err;
  }
}

/* ==================== 重要定时提醒「未点知道了」邮件兜底推送 ==================== */
async function checkOverdueRemindersForEmail(bridge) {
  const cfg = readRawEmailConfig();
  if (!cfg.enabled || !cfg.reminderEmail?.enabled) return { sent: 0 };
  if (cfg.password?.startsWith('enc:v1:') && !bridge.isVaultUnlocked?.() && !runtimeCachedPassword) {
    return { sent: 0, skipped: 'vault_locked' };
  }

  const graceMs = Math.max(1, Number(cfg.reminderEmail.graceMinutes) || 5) * 60 * 1000;
  const reminders = bridge.getRemindersRaw ? bridge.getRemindersRaw() : [];
  const now = Date.now();
  let sent = 0;

  for (const rem of reminders) {
    // 严格控制：只对前期明确勾选了 emailNotify === true 的重要提醒发送邮件！
    if (!rem.emailNotify) continue;
    if (rem.acknowledgedAt || rem.emailSentAt) continue;
    if (rem.status === 'done' || rem.status === 'paused') continue;
    const dueMs = Number(rem.remindAtMs) || Date.parse(rem.remindAt);
    if (!dueMs || Number.isNaN(dueMs)) continue;
    // 仅在到点且超过宽限期（用户未在网页点「我知道了」）后才兜底发邮件；且不补发超过 24 小时的陈旧提醒
    if (now < dueMs + graceMs || now - dueMs > 24 * 3600 * 1000) continue;

    try {
      const timeStr = String(rem.remindAt || '').replace('T', ' ');
      const subject = `⏰ [重要提醒未确认] ${rem.title}`;
      const text = `您在 OmniDesk 设置的重要定时提醒已到点超过 ${cfg.reminderEmail.graceMinutes || 5} 分钟，尚未在网页端点击「我知道了」：\n\n标题：${rem.title}\n预定时间：${timeStr}\n详情：${rem.content || '无'}\n\n—— 来自 OmniDesk 个人工作站`;
      const html = `<div style="font-family:sans-serif;line-height:1.6;color:#1e293b;">
        <h3 style="color:#2563eb;">⏰ 重要定时提醒（尚未在网页确认）</h3>
        <p><strong>标题：</strong>${rem.title}</p>
        <p><strong>预定时间：</strong>${timeStr}</p>
        ${rem.content ? `<p><strong>详细内容：</strong>${rem.content}</p>` : ''}
        <p style="font-size:12px;color:#64748b;margin-top:16px;">由于该提醒开启了重要邮件兜底，且您到点 ${cfg.reminderEmail.graceMinutes || 5} 分钟内未在网页点击「我知道了」，系统特发此邮件提醒。</p>
      </div>`;

      await sendEmail({ to: cfg.reminderEmail.toAddress || cfg.address, subject, text, html }, bridge);
      bridge.markReminderEmailSent?.(rem.id);
      sent++;
    } catch (err) {
      bridge.writeAppLog?.('ERROR', 'EMAIL_REMINDER', `发送重要提醒邮件失败 (${rem.title}): ${err.message}`);
    }
  }
  return { sent };
}

/**
 * 启动 Email 后台轮询（每 60 秒检查未确认提醒邮件兜底 + 按配置间隔拉取白名单来信转随手记）
 */
function startEmailBackgroundJobs(bridge) {
  if (bgTimer) return;
  bgTimer = setInterval(async () => {
    try {
      await checkOverdueRemindersForEmail(bridge).catch(() => {});
      const cfg = readRawEmailConfig();
      if (cfg.enabled && cfg.inboundToMemo?.enabled) {
        const intervalMs = Math.max(1, Number(cfg.inboundToMemo.pollIntervalMinutes) || 5) * 60 * 1000;
        if (Date.now() - lastInboundPollAt >= intervalMs) {
          lastInboundPollAt = Date.now();
          await syncInboundEmailsToMemos(bridge, { manual: false }).catch(() => {});
        }
      }
    } catch (_) {}
  }, 60 * 1000);
  if (bgTimer.unref) bgTimer.unref();
}

function stopEmailBackgroundJobs() {
  if (bgTimer) {
    clearInterval(bgTimer);
    bgTimer = null;
  }
}

module.exports = {
  EMAIL_PROVIDER_PRESETS,
  getEmailConfigForClient,
  saveEmailConfig,
  clearRuntimePasswordCache,
  refreshRuntimePasswordIfUnlocked,
  testConnection,
  listRecentEmails,
  readEmailByUid,
  manageEmail,
  sendEmail,
  syncInboundEmailsToMemos,
  checkOverdueRemindersForEmail,
  startEmailBackgroundJobs,
  stopEmailBackgroundJobs
};
