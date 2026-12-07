/**
 * OmniDesk 2.0 邮箱管理模块（IMAP/SMTP 接入、最近邮件阅读与管理、重要提醒邮件兜底配置、白名单来信转随手记）
 */

import { $, escapeHtml, fetchJson, showToast } from './api.js';

export function createEmailModule({ onRequestVaultUnlock, onAnalyzeEmailInChat }) {
  const eState = {
    config: null,
    presets: {},
    messages: [],
    selectedUid: null,
    selectedMail: null,
    loadingList: false
  };

  async function callWithVaultRetry(fn, reason = '解锁加密金库后，才能访问已加密托管的邮箱授权码。') {
    try {
      return await fn();
    } catch (err) {
      if (err.code === 'VAULT_LOCKED' || err.status === 423) {
        if (onRequestVaultUnlock) {
          const unlocked = await onRequestVaultUnlock(err.message || reason);
          if (unlocked) return await fn();
        }
      }
      throw err;
    }
  }

  function formatMailDate(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fillConfigForm(cfg) {
    if (!cfg) return;
    const setVal = (sel, val) => { const el = $(sel); if (el) el.value = val ?? ''; };
    const setChk = (sel, val) => { const el = $(sel); if (el) el.checked = Boolean(val); };

    setChk('#em-enabled', cfg.enabled);
    setVal('#em-address', cfg.address || '');
    setVal('#em-password', '');
    const pwdEl = $('#em-password');
    if (pwdEl) {
      pwdEl.placeholder = cfg.hasPassword
        ? '已保存加密授权码（留空则保持不变；输入新值将覆盖）'
        : '请输入邮箱授权码 / 应用专用密码（加密存储）';
    }
    setVal('#em-imap-host', cfg.imapHost || '');
    setVal('#em-imap-port', cfg.imapPort || 993);
    setChk('#em-imap-secure', cfg.imapSecure !== false);
    setVal('#em-smtp-host', cfg.smtpHost || '');
    setVal('#em-smtp-port', cfg.smtpPort || 465);
    setChk('#em-smtp-secure', cfg.smtpSecure !== false);

    // 重要提醒未确认兜底配置
    setChk('#em-rem-enabled', cfg.reminderEmail?.enabled !== false);
    setVal('#em-rem-to', cfg.reminderEmail?.toAddress || '');
    setVal('#em-rem-grace', cfg.reminderEmail?.graceMinutes ?? 5);

    // 指定发件人来信自动转随手记
    setChk('#em-in-enabled', cfg.inboundToMemo?.enabled);
    setVal('#em-in-senders', (cfg.inboundToMemo?.allowedSenders || []).join('\n'));
    setVal('#em-in-interval', cfg.inboundToMemo?.pollIntervalMinutes ?? 5);
    setVal('#em-in-tag', cfg.inboundToMemo?.defaultTag || '邮件来信');
    setChk('#em-in-detect-rem', cfg.inboundToMemo?.autoDetectReminder !== false);

    const statusBadge = $('#em-config-status');
    if (statusBadge) {
      if (cfg.enabled && cfg.address && cfg.hasPassword) {
        statusBadge.textContent = `已启用 · ${cfg.address}`;
        statusBadge.style.color = 'var(--success, #22c55e)';
      } else {
        statusBadge.textContent = '未启用或尚未完成配置';
        statusBadge.style.color = 'var(--muted)';
      }
    }
  }

  function applyPreset(providerKey) {
    const p = eState.presets[providerKey];
    if (!p) return;
    const setVal = (sel, val) => { const el = $(sel); if (el) el.value = val; };
    const setChk = (sel, val) => { const el = $(sel); if (el) el.checked = Boolean(val); };
    setVal('#em-imap-host', p.imapHost);
    setVal('#em-imap-port', p.imapPort);
    setChk('#em-imap-secure', Number(p.imapPort) === 993);
    setVal('#em-smtp-host', p.smtpHost);
    setVal('#em-smtp-port', p.smtpPort);
    setChk('#em-smtp-secure', Number(p.smtpPort) === 465);
    showToast(`已填充「${p.label || providerKey}」IMAP/SMTP 服务器参数`);
  }

  async function loadConfig() {
    try {
      const data = await fetchJson('/api/ai/email/config');
      eState.config = data.config;
      eState.presets = data.config?.presets || data.presets || {};
      fillConfigForm(eState.config);
    } catch (err) {
      showToast(`加载邮箱配置失败：${err.message}`, 3500);
    }
  }

  function collectConfigPayload() {
    const sendersRaw = ($('#em-in-senders')?.value || '')
      .split(/[\n,;]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const payload = {
      enabled: Boolean($('#em-enabled')?.checked),
      address: ($('#em-address')?.value || '').trim(),
      imapHost: ($('#em-imap-host')?.value || '').trim(),
      imapPort: Number($('#em-imap-port')?.value || 993),
      imapSecure: Boolean($('#em-imap-secure')?.checked),
      smtpHost: ($('#em-smtp-host')?.value || '').trim(),
      smtpPort: Number($('#em-smtp-port')?.value || 465),
      smtpSecure: Boolean($('#em-smtp-secure')?.checked),
      reminderEmail: {
        enabled: Boolean($('#em-rem-enabled')?.checked),
        toAddress: ($('#em-rem-to')?.value || '').trim(),
        graceMinutes: Math.max(1, Number($('#em-rem-grace')?.value || 5))
      },
      inboundToMemo: {
        enabled: Boolean($('#em-in-enabled')?.checked),
        allowedSenders: sendersRaw,
        pollIntervalMinutes: Math.max(1, Number($('#em-in-interval')?.value || 5)),
        defaultTag: ($('#em-in-tag')?.value || '邮件来信').trim(),
        autoDetectReminder: Boolean($('#em-in-detect-rem')?.checked)
      }
    };
    const newPwd = ($('#em-password')?.value || '').trim();
    if (newPwd) payload.password = newPwd;
    return payload;
  }

  async function saveConfig() {
    const btn = $('#btn-em-save');
    if (btn) { btn.disabled = true; btn.textContent = '保存中...'; }
    try {
      const payload = collectConfigPayload();
      const data = await callWithVaultRetry(
        () => fetchJson('/api/ai/email/config', { method: 'PUT', body: JSON.stringify(payload) }),
        '保存邮箱授权码需要先解锁 1.0 加密金库，以便使用 AES-256-GCM 加密存储。'
      );
      eState.config = data.config;
      fillConfigForm(eState.config);
      showToast('邮箱配置已加密保存');
    } catch (err) {
      showToast(`保存失败：${err.message}`, 4000);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '💾 保存邮箱配置'; }
    }
  }

  async function testConnection() {
    const btn = $('#btn-em-test');
    const out = $('#em-test-result');
    if (btn) { btn.disabled = true; btn.textContent = '测试中...'; }
    if (out) { out.textContent = '正在连接 IMAP 与 SMTP 服务器，请稍候...'; out.classList.remove('hidden'); }
    try {
      const payload = collectConfigPayload();
      const data = await callWithVaultRetry(() => fetchJson('/api/ai/email/test', { method: 'POST', body: JSON.stringify(payload) }));
      const imapMsg = data.imap?.ok ? `IMAP ✅ (${data.imap.detail || '成功'})` : `IMAP ❌ (${data.imap?.error || '失败'})`;
      const smtpMsg = data.smtp?.ok ? `SMTP ✅ (${data.smtp.detail || '成功'})` : `SMTP ❌ (${data.smtp?.error || '失败'})`;
      if (out) out.textContent = `${imapMsg}  |  ${smtpMsg}`;
      showToast(data.ok ? 'IMAP & SMTP 均连接正常！' : '部分连接异常，请查看下方详细诊断提示', 4500);
    } catch (err) {
      if (out) out.textContent = `测试失败：${err.message}`;
      showToast(`连通性测试失败：${err.message}`, 4000);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '🧪 测试连通性'; }
    }
  }

  async function syncInboundToMemos() {
    const btn = $('#btn-em-sync-memos');
    if (btn) { btn.disabled = true; btn.textContent = '同步中...'; }
    try {
      const data = await callWithVaultRetry(() => fetchJson('/api/ai/email/sync-memos', { method: 'POST' }));
      if (data.skipped) {
        showToast(`未执行同步：${data.reason || '已跳过'}`, 3500);
      } else {
        const importedCount = Number(data.importedCount ?? data.added ?? 0);
        const remCount = (data.imported || []).reduce((acc, x) => acc + (Number(x.remindersCreatedCount) || 0), 0);
        showToast(`同步完成：新增 ${importedCount} 条随手记，AI 识别提醒 ${remCount} 条`, 4500);
      }
    } catch (err) {
      showToast(`同步失败：${err.message}`, 4000);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '📥 立即同步白名单邮件至随手记'; }
    }
  }

  function renderMailList() {
    const listEl = $('#em-mail-list');
    if (!listEl) return;
    if (!eState.messages.length) {
      listEl.innerHTML = '<div class="text-xs text-muted" style="padding:18px; text-align:center;">暂无邮件。配置并启用邮箱后点击「🔄 拉取最近邮件」。</div>';
      return;
    }
    listEl.innerHTML = eState.messages.map((m) => {
      const isSel = Number(m.uid) === Number(eState.selectedUid);
      const unreadDot = m.seen ? '' : '<span style="display:inline-block; width:7px; height:7px; border-radius:50%; background:var(--primary); margin-right:5px;"></span>';
      const star = m.flagged ? '⭐ ' : '';
      const fromText = m.from || (m.fromName && m.fromAddress && m.fromName !== m.fromAddress ? `${m.fromName} <${m.fromAddress}>` : (m.fromName || m.fromAddress || ''));
      return `
        <div class="session-item ${isSel ? 'active' : ''}" data-mail-uid="${m.uid}" style="cursor:pointer; flex-direction:column; align-items:stretch; gap:3px; padding:8px 10px;">
          <div class="row-between" style="gap:6px;">
            <span class="truncate" style="font-size:12px; font-weight:${m.seen ? '500' : '700'};">${unreadDot}${star}${escapeHtml(m.subject || '(无主题)')}</span>
            <span class="text-xs text-muted" style="flex-shrink:0;">${escapeHtml(formatMailDate(m.date).slice(5, 16))}</span>
          </div>
          <div class="text-xs text-muted truncate">${escapeHtml(fromText)}</div>
        </div>
      `;
    }).join('');
  }

  function renderMailReader() {
    const box = $('#em-mail-reader');
    if (!box) return;
    const mail = eState.selectedMail;
    if (!mail) {
      box.innerHTML = '<div class="text-xs text-muted" style="padding:28px; text-align:center;">点击左侧邮件查看正文，或让 AI 帮你总结分析、提取待办。</div>';
      return;
    }
    const attachHtml = (mail.attachments || []).length
      ? `<div class="row" style="gap:6px; flex-wrap:wrap; margin-top:8px;">
          <span class="text-xs text-muted">📎 附件：</span>
          ${mail.attachments.map((a) => `<span class="badge-count">${escapeHtml(a.filename)} (${Math.round((a.size || 0) / 1024)}KB)</span>`).join('')}
        </div>`
      : '';

    const fromDisplay = mail.from || (mail.fromName && mail.fromAddress && mail.fromName !== mail.fromAddress ? `${mail.fromName} <${mail.fromAddress}>` : (mail.fromName || mail.fromAddress || '-'));
    box.innerHTML = `
      <div class="row-between" style="gap:8px; flex-wrap:wrap; padding-bottom:10px; border-bottom:1px solid var(--border);">
        <div style="min-width:0;">
          <div style="font-size:15px; font-weight:700; margin-bottom:4px;">${escapeHtml(mail.subject || '(无主题)')}</div>
          <div class="text-xs text-muted">发件人：${escapeHtml(fromDisplay)} &nbsp;|&nbsp; 时间：${escapeHtml(formatMailDate(mail.date))}</div>
          ${mail.to ? `<div class="text-xs text-muted">收件人：${escapeHtml(mail.to)}</div>` : ''}
          ${attachHtml}
        </div>
        <div class="row" style="gap:6px; flex-wrap:wrap;">
          <button type="button" class="btn btn-primary btn-xs" id="btn-em-analyze-ai">🤖 让 AI 分析此邮件</button>
          <button type="button" class="btn btn-outline btn-xs" data-em-act="mark_read">标为已读</button>
          <button type="button" class="btn btn-outline btn-xs" data-em-act="mark_unread">标为未读</button>
          <button type="button" class="btn btn-outline btn-xs" data-em-act="flag">⭐ 星标</button>
          <button type="button" class="btn btn-outline btn-xs" data-em-act="delete" style="color:var(--error);">删除</button>
        </div>
      </div>
      <pre style="white-space:pre-wrap; word-break:break-word; font-family:inherit; font-size:13px; line-height:1.65; margin:12px 0 0; max-height:380px; overflow-y:auto;">${escapeHtml(mail.text || '(此邮件无纯文本正文)')}</pre>
    `;
  }

  async function loadRecentEmails() {
    if (eState.loadingList) return;
    eState.loadingList = true;
    const btn = $('#btn-em-fetch');
    if (btn) { btn.disabled = true; btn.textContent = '拉取中...'; }
    try {
      const limit = Number($('#em-fetch-limit')?.value || 15);
      const unreadOnly = Boolean($('#em-fetch-unread')?.checked);
      const data = await callWithVaultRetry(() =>
        fetchJson(`/api/ai/email/messages?limit=${limit}&unreadOnly=${unreadOnly ? '1' : '0'}`)
      );
      eState.messages = data.items || data.messages || [];
      renderMailList();
      showToast(`已拉取 ${eState.messages.length} 封最近邮件`);
    } catch (err) {
      showToast(`拉取邮件失败：${err.message}`, 4000);
    } finally {
      eState.loadingList = false;
      if (btn) { btn.disabled = false; btn.textContent = '🔄 拉取最近邮件'; }
    }
  }

  async function openEmailDetail(uid) {
    eState.selectedUid = uid;
    renderMailList();
    const box = $('#em-mail-reader');
    if (box) box.innerHTML = '<div class="text-xs text-muted" style="padding:24px; text-align:center;">正在加载邮件正文...</div>';
    try {
      const data = await callWithVaultRetry(() =>
        fetchJson(`/api/ai/email/messages/${encodeURIComponent(uid)}`)
      );
      eState.selectedMail = data.mail || data.email;
      renderMailReader();
    } catch (err) {
      if (box) box.innerHTML = `<div class="text-xs" style="color:var(--error); padding:16px;">读取失败：${escapeHtml(err.message)}</div>`;
    }
  }

  async function handleMailAction(action) {
    if (!eState.selectedUid) return;
    if (action === 'delete' && !confirm('确定彻底删除这封邮件吗？删除后可能无法从服务器恢复。')) return;
    try {
      await callWithVaultRetry(() =>
        fetchJson(`/api/ai/email/messages/${encodeURIComponent(eState.selectedUid)}/action`, {
          method: 'POST',
          body: JSON.stringify({ action })
        })
      );
      showToast('邮件操作成功');
      if (action === 'delete') {
        eState.messages = eState.messages.filter((m) => Number(m.uid) !== Number(eState.selectedUid));
        eState.selectedUid = null;
        eState.selectedMail = null;
        renderMailList();
        renderMailReader();
      } else {
        const target = eState.messages.find((m) => Number(m.uid) === Number(eState.selectedUid));
        if (target) {
          if (action === 'mark_read') target.seen = true;
          if (action === 'mark_unread') target.seen = false;
          if (action === 'flag') target.flagged = true;
        }
        renderMailList();
      }
    } catch (err) {
      showToast(`操作失败：${err.message}`, 3500);
    }
  }

  // 事件绑定
  $('#em-provider')?.addEventListener('change', (e) => applyPreset(e.target.value));
  $('#btn-em-save')?.addEventListener('click', saveConfig);
  $('#btn-em-test')?.addEventListener('click', testConnection);
  $('#btn-em-sync-memos')?.addEventListener('click', syncInboundToMemos);
  $('#btn-em-fetch')?.addEventListener('click', loadRecentEmails);

  $('#em-mail-list')?.addEventListener('click', (e) => {
    const row = e.target.closest('[data-mail-uid]');
    if (!row) return;
    openEmailDetail(Number(row.dataset.mailUid));
  });

  $('#em-mail-reader')?.addEventListener('click', (e) => {
    if (e.target.closest('#btn-em-analyze-ai') && eState.selectedMail) {
      onAnalyzeEmailInChat?.(eState.selectedMail);
      return;
    }
    const actBtn = e.target.closest('[data-em-act]');
    if (actBtn) {
      handleMailAction(actBtn.dataset.emAct);
    }
  });

  return {
    loadConfig,
    loadRecentEmails
  };
}
