/**
 * OmniDesk 2.0 前端主入口（协调多模态对话、提示词库、全局模型槽位、USER.md 与 SSE 检视器）
 */

import { $, $$, escapeHtml, fetchJson, formatTime, showToast } from './api.js';
import { renderMarkdown } from './markdown.js';
import { createPromptsModule } from './prompts.js';
import { createChatModule } from './chat.js';
import { createAgentsModule } from './agents.js';
import { createMcpToolsModule } from './mcp-tools.js';
import { createMemorySkillsModule } from './memory-skills.js';
import { createEmailModule } from './email.js';
import { createWorkflowsModule } from './workflows.js';
import { createPixelOfficeModule } from './pixel-office.js';
import { createGatewayModule } from './gateway.js';

const state = {
  status: null,
  models: [],
  slotDefs: [],
  settings: null,
  eventSource: null,
  events: [],
  inboxItems: [],
  inboxFilter: 'all',
  inboxSelectedIds: new Set(),
  inboxExpandedIds: new Set(),
  activeInboxNotifications: new Map()
};

function initTheme() {
  const saved = localStorage.getItem('omnidesk_theme') || localStorage.getItem('modelhub_theme');
  const preferDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.theme = saved || (preferDark ? 'dark' : 'light');

  $('#btn-ai-theme')?.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('omnidesk_theme', next);
  });
}

function switchView(target) {
  $$('#ai-nav-tabs .ai-nav-btn').forEach((b) => {
    b.dataset.active = String(b.dataset.view === target);
  });
  $$('.ai-view').forEach((v) => {
    v.dataset.active = String(v.dataset.view === target);
  });
  if (target === 'memory') memorySkillsMod.loadAll();
  if (target === 'slots') loadStatusAndModels();
  if (target === 'prompts') promptsMod.loadPrompts();
  if (target === 'agents') {
    agentsMod.loadAgents();
    loadStatusAndModels();
  }
  if (target === 'mcp') mcpToolsMod.loadAll();
  if (target === 'email') {
    emailMod.loadConfig();
    gatewayMod.loadFeishuStatus();
  }
  if (target === 'gateway') gatewayMod.loadAll();
  if (target === 'workflows') workflowsMod.loadAll();
  if (target === 'office') pixelOfficeMod.start();
  else pixelOfficeMod.stop();
}

function initNavigation() {
  $$('#ai-nav-tabs .ai-nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });
  $('#btn-toggle-inspector')?.addEventListener('click', () => {
    $('#ai-shell')?.classList.toggle('inspector-collapsed');
  });
}

function pushEventLog(type, payload) {
  const time = new Date().toTimeString().slice(0, 8);
  state.events.unshift({ time, type, summary: JSON.stringify(payload).slice(0, 140) });
  if (state.events.length > 30) state.events.pop();

  const box = $('#inspector-event-log');
  if (!box) return;
  box.innerHTML = state.events
    .map(
      (ev) =>
        `<div class="ai-event-row"><div><strong>[${ev.time}] ${escapeHtml(ev.type)}</strong></div><div class="text-muted">${escapeHtml(ev.summary)}</div></div>`
    )
    .join('');
}

let unsubAiSse = null;

function connectSse() {
  if (typeof unsubAiSse === 'function') unsubAiSse();
  const dot = $('#ai-sse-dot');
  const text = $('#ai-sse-text');
  if (!window.OmniSse) return;

  unsubAiSse = window.OmniSse.subscribe('ai', (evName, parsed) => {
    if (evName === 'system.connected') {
      dot?.classList.remove('offline');
      dot?.classList.add('online');
      if (text) text.textContent = '在线';
      pushEventLog('system.connected', parsed);
      return;
    }
    if (evName === 'system.offline') {
      dot?.classList.remove('online');
      dot?.classList.add('offline');
      if (text) text.textContent = '重连中';
      return;
    }

    pushEventLog(evName, parsed?.payload || parsed);
    if (
      evName === 'agent.state' ||
      evName === 'run.start' ||
      evName === 'run.end' ||
      evName === 'run.error' ||
      evName === 'delegation.start' ||
      evName === 'delegation.end' ||
      evName === 'node.approval_required'
    ) {
      pixelOfficeMod.handleSseEvent(evName, parsed);
    }
    if (evName.startsWith('workflow.')) {
      workflowsMod.handleSseEvent(evName, { ...(parsed?.payload || {}), runId: parsed?.runId || parsed?.payload?.runId || '' });
    }
    if (evName === 'media.job_updated') chatMod.loadMediaJobs();
    if (evName === 'inbox.new') {
      loadInbox();
      const it = parsed?.payload?.item;
      const desktopAlreadyNotified = Boolean(parsed?.payload?.desktopNotified);
      if (it) {
        const modalOpen = !$('#ai-inbox-modal')?.classList.contains('hidden');
        const isPageActive = document.visibilityState === 'visible' && (typeof document.hasFocus !== 'function' || document.hasFocus());
        if (isPageActive) {
          if (!modalOpen) {
            showToast(`📬 ${it.agentAvatar || '✨'} ${it.title}`, 3500);
          }
        } else if (!desktopAlreadyNotified && 'Notification' in window && Notification.permission === 'granted') {
          const plainBody = String(it.content || '').replace(/[#*`|>_-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
          const n = new Notification(`${it.agentAvatar || '✨'} ${it.title}`, {
            body: plainBody,
            tag: `omnidesk-inbox-${it.id}`
          });
          state.activeInboxNotifications.set(it.id, n);
          n.onclick = () => {
            window.focus();
            loadInbox();
            $('#ai-inbox-modal')?.classList.remove('hidden');
            n.close();
          };
        }
      }
    }
    if (evName === 'inbox.updated') {
      const ids = Array.isArray(parsed?.payload?.ids) ? parsed.payload.ids : [];
      const action = parsed?.payload?.action || '';
      if (action === 'read-all') {
        for (const n of state.activeInboxNotifications.values()) {
          try { n.close(); } catch (_) {}
        }
        state.activeInboxNotifications.clear();
      } else {
        for (const id of ids) {
          const n = state.activeInboxNotifications.get(id);
          if (n) {
            try { n.close(); } catch (_) {}
            state.activeInboxNotifications.delete(id);
          }
        }
      }
      loadInbox();
    }
  });
}

let vaultUnlockResolver = null;

function openVaultUnlockModal(reason = '') {
  const modal = $('#ai-vault-modal');
  const pwdInput = $('#ai-vault-pwd');
  const errEl = $('#ai-vault-err');
  const reasonEl = $('#ai-vault-modal-reason');
  if (!modal || !pwdInput) return Promise.resolve(false);

  if (reasonEl && reason) reasonEl.textContent = reason;
  errEl?.classList.add('hidden');
  pwdInput.value = '';
  modal.classList.remove('hidden');
  setTimeout(() => pwdInput.focus(), 30);

  return new Promise((resolve) => {
    vaultUnlockResolver = resolve;
  });
}

function closeVaultUnlockModal(result = false) {
  $('#ai-vault-modal')?.classList.add('hidden');
  if (vaultUnlockResolver) {
    const fn = vaultUnlockResolver;
    vaultUnlockResolver = null;
    fn(result);
  }
}

async function submitVaultUnlock() {
  const pwdInput = $('#ai-vault-pwd');
  const errEl = $('#ai-vault-err');
  const btn = $('#btn-vault-confirm');
  const password = pwdInput?.value || '';
  if (!password) {
    if (errEl) { errEl.textContent = '请输入金库主密码'; errEl.classList.remove('hidden'); }
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = '验证中...'; }
  try {
    await fetchJson('/api/vault/unlock', {
      method: 'POST',
      body: JSON.stringify({ password })
    });
    showToast('🔓 加密金库已解锁，现可正常调用真实模型');
    closeVaultUnlockModal(true);
    await loadStatusAndModels();
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message || '主密码错误';
      errEl.classList.remove('hidden');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '验证并解锁'; }
  }
}

function getUncachedRealModels(modelIds = null) {
  const v = state.status?.vault;
  if (!v?.enabled || v.unlocked) return [];
  const cachedSet = new Set(state.status?.runtimeCache?.cachedModelIds || []);
  const targets = modelIds
    ? state.models.filter((m) => modelIds.includes(m.id) && !m.isDemo)
    : state.models.filter((m) => !m.isDemo);
  return targets.filter((m) => !cachedSet.has(m.id));
}

async function handleVaultPillClick() {
  const v = state.status?.vault;
  const rc = state.status?.runtimeCache;
  if (!v?.enabled) return;
  const uncachedAll = getUncachedRealModels();
  if (!v.unlocked && (!(rc && rc.cachedCount > 0) || uncachedAll.length > 0)) {
    const tip = uncachedAll.length > 0 && rc?.cachedCount > 0
      ? `检测到有 ${uncachedAll.length} 个新配置/更新的模型尚未进入内存托管，验证一次主密码即可直接重新托管全部模型（无需清空旧缓存）。`
      : '输入一次主密码后，系统会将模型凭证安全托管在后端内存中（不落盘、不下发前端），本次运行期间无需重复解锁即可持续对话。';
    await openVaultUnlockModal(tip);
  } else {
    if (!confirm('确定锁定金库并清空内存托管凭证吗？清空后再次对话需要重新输入主密码。')) return;
    await fetchJson('/api/ai/runtime-cache/clear', { method: 'POST' });
    showToast('🔒 已锁定金库并清空内存托管缓存');
    await loadStatusAndModels();
  }
}

function renderVaultUi() {
  const v = state.status?.vault;
  const rc = state.status?.runtimeCache;
  const pill = $('#btn-ai-vault');
  const pillText = $('#ai-vault-text');
  const banner = $('#slots-vault-banner');

  if (!v || !v.enabled) {
    pill?.classList.add('hidden');
    banner?.classList.add('hidden');
    return;
  }
  pill?.classList.remove('hidden');
  const uncachedCount = getUncachedRealModels().length;
  if (v.unlocked) {
    pill?.classList.add('unlocked');
    if (pillText) pillText.textContent = '🔓 金库已解锁 · AI 已托管';
    banner?.classList.add('hidden');
  } else if (rc && rc.cachedCount > 0 && uncachedCount === 0) {
    pill?.classList.add('unlocked');
    if (pillText) pillText.textContent = `⚡ AI 已托管 (${rc.cachedCount} 模型)`;
    banner?.classList.add('hidden');
  } else if (rc && rc.cachedCount > 0 && uncachedCount > 0) {
    pill?.classList.remove('unlocked');
    if (pillText) pillText.textContent = `🔄 有 ${uncachedCount} 个新模型待同步托管`;
    banner?.classList.remove('hidden');
  } else {
    pill?.classList.remove('unlocked');
    if (pillText) pillText.textContent = '🔒 需解锁一次激活 AI';
    banner?.classList.remove('hidden');
  }
}

function renderModelSlots() {
  const container = $('#model-slots-grid');
  if (!container) return;

  const currentSlots = state.settings?.modelSlots || {};
  const vaultLockedAndNotCached = !!(
    state.status?.vault?.enabled &&
    !state.status?.vault?.unlocked &&
    !(state.status?.runtimeCache?.cachedCount > 0)
  );
  const usingRuntimeCache = !!(
    state.status?.vault?.enabled &&
    !state.status?.vault?.unlocked &&
    state.status?.runtimeCache?.cachedCount > 0
  );
  container.innerHTML = state.slotDefs
    .map((slot) => {
      const matched = state.models.filter((m) =>
        (m.modelTypes || [m.modelType]).some((t) => slot.allowedTypes.includes(t))
      );
      const selectedId = currentSlots[slot.key] || '';
      const selectedModel = matched.find((m) => m.id === selectedId) || null;
      const optionsHtml = [
        `<option value="">（未绑定 / 使用默认回退）</option>`,
        ...matched.map((m) => {
          const tag = m.source ? ` · ${m.source}` : '';
          const demo = m.isDemo ? ' [演示]' : '';
          const selected = m.id === selectedId ? ' selected' : '';
          return `<option value="${escapeHtml(m.id)}"${selected}>${escapeHtml(m.displayName)}${escapeHtml(tag)}${demo}</option>`;
        })
      ].join('');

      let statusHint = '';
      const cachedSet = new Set(state.status?.runtimeCache?.cachedModelIds || []);
      const isSelectedUncached = Boolean(
        selectedModel &&
        !selectedModel.isDemo &&
        state.status?.vault?.enabled &&
        !state.status?.vault?.unlocked &&
        !cachedSet.has(selectedModel.id)
      );
      if (matched.length === 0) {
        statusHint = `<div class="text-xs" style="color:var(--warning);">模型库中暂无匹配 [${slot.allowedTypes.join('/')}] 类型的模型</div>`;
      } else if (selectedModel) {
        if (selectedModel.isDemo) {
          statusHint = `<div class="text-xs" style="color:var(--primary);">🧪 内置演示模型（无需解锁可直接体验）</div>`;
        } else if (isSelectedUncached) {
          statusHint = `<div class="text-xs" style="color:var(--warning);">🔄 新配置模型尚未托管，点击「保存槽位配置」将直接弹窗验证密码并重新托管</div>`;
        } else if (vaultLockedAndNotCached) {
          statusHint = `<div class="text-xs" style="color:var(--warning);">🔒 已绑定，需先输入一次密码激活内存托管</div>`;
        } else if (usingRuntimeCache) {
          statusHint = `<div class="text-xs" style="color:var(--success);">⚡ 已内存托管就绪（金库已自动锁，可免密持续对话）</div>`;
        } else {
          const stMap = { online: '🟢 最近检测可用', error: '🔴 最近检测异常', untested: '⚪ 尚未测速（可直接尝试调用）' };
          statusHint = `<div class="text-xs text-muted">${stMap[selectedModel.status] || stMap.untested}</div>`;
        }
      }

      return `
        <div class="slot-item">
          <div class="slot-item-head">
            <span class="slot-label">${escapeHtml(slot.label)}</span>
            <span class="slot-key mono">${escapeHtml(slot.key)}</span>
          </div>
          <div class="slot-desc">${escapeHtml(slot.desc)}</div>
          <select data-slot-key="${escapeHtml(slot.key)}">${optionsHtml}</select>
          ${statusHint}
        </div>
      `;
    })
    .join('');
}

function renderInspector() {
  const st = state.status;
  if (!st) return;

  renderVaultUi();
  $('#stat-node').textContent = st.nodeVersion || '-';
  $('#stat-fts5').textContent = st.db?.fts5Available ? '已启用' : '降级';
  $('#stat-models').textContent = String(st.modelsTotal ?? 0);
  $('#stat-runs').textContent = String(st.db?.counts?.runs ?? 0);
  const nodesCountEl = $('#registered-nodes-count');
  if (nodesCountEl) nodesCountEl.textContent = String(st.registeredNodeTypes?.length ?? 0);

  const rc = st.runtimeCache || {};
  const vaultText = st.vault?.enabled
    ? st.vault.unlocked
      ? `加密金库：已解锁（已托管 ${rc.cachedCount || 0} 模型）`
      : rc.cachedCount > 0
        ? `加密金库：已自动锁定 · 内存托管就绪（${rc.cachedCount} 模型免密可用）`
        : '加密金库：已锁定（需输入一次主密码激活模型）'
    : '加密金库：未开启';
  const proxyText = `系统代理：${st.systemProxy || '直连'}`;
  $('#inspector-vault-proxy').innerHTML = `<div>${escapeHtml(vaultText)}</div><div style="margin-top:4px;">${escapeHtml(proxyText)}</div>`;
  $('#left-footer-info').textContent = `SQLite ${st.db?.fts5Available ? 'FTS5 就绪' : '就绪'} · 模型 ${st.modelsTotal ?? 0} 个`;
}

async function loadStatusAndModels() {
  try {
    const [statusData, modelsData] = await Promise.all([
      fetchJson('/api/ai/status'),
      fetchJson('/api/ai/models')
    ]);
    state.status = statusData;
    state.models = modelsData.models || [];
    state.slotDefs = statusData.slotDefs || [];
    state.settings = statusData.settings || {};

    renderModelSlots();
    renderHeartbeatSettings();
    renderInspector();
    chatMod.syncChatModelSelect();
  } catch (err) {
    showToast(`加载底座状态失败: ${err.message}`);
  }
}

function renderHeartbeatSettings() {
  const hb = state.settings?.heartbeat || {};
  if ($('#hb-enabled')) $('#hb-enabled').checked = Boolean(hb.enabled);
  if ($('#hb-wintoast')) $('#hb-wintoast').checked = hb.windowsToastEnabled !== false;
  if ($('#hb-interval')) $('#hb-interval').value = String(hb.intervalMinutes || 30);
  if ($('#hb-max-day')) $('#hb-max-day').value = String(hb.maxProactivePerDay || 5);
  if ($('#hb-quiet-start')) $('#hb-quiet-start').value = hb.quietHoursStart || '23:00';
  if ($('#hb-quiet-end')) $('#hb-quiet-end').value = hb.quietHoursEnd || '08:30';
}

async function saveHeartbeatSettings() {
  const heartbeat = {
    enabled: Boolean($('#hb-enabled')?.checked),
    windowsToastEnabled: Boolean($('#hb-wintoast')?.checked),
    intervalMinutes: Math.max(5, Number($('#hb-interval')?.value || 30)),
    maxProactivePerDay: Math.max(1, Number($('#hb-max-day')?.value || 5)),
    quietHoursStart: $('#hb-quiet-start')?.value || '23:00',
    quietHoursEnd: $('#hb-quiet-end')?.value || '08:30'
  };
  try {
    const res = await fetchJson('/api/ai/settings', {
      method: 'PUT',
      body: JSON.stringify({ heartbeat })
    });
    state.settings = res.settings;
    showToast(heartbeat.enabled ? '💓 后台定时反思与主动沟通已开启' : '心跳配置已保存');
  } catch (err) {
    showToast(`保存失败: ${err.message}`);
  }
}

async function triggerManualReflect() {
  const btn = $('#btn-trigger-reflect');
  const box = $('#hb-reflect-result');
  if (btn) { btn.disabled = true; btn.textContent = '反思中...'; }
  if (box) { box.classList.remove('hidden'); box.textContent = '⏳ 正在唤醒默认全能助手执行后台反思与经验复盘...'; }
  try {
    const res = await fetchJson('/api/ai/curator/reflect', {
      method: 'POST',
      body: JSON.stringify({ agentId: 'default' })
    });
    if (res.skipped) {
      if (box) box.textContent = `⚠ 已跳过：${res.reason}`;
      showToast(res.reason);
    } else {
      const a = res.actionsTaken || {};
      const summary = [
        a.dailyLogged ? '✅ 写入今日反思日志' : '',
        a.memoryDraftCreated ? '✨ 生成长期记忆草案' : '',
        a.skillDraftCreated ? '✨ 沉淀新 Skill 草案' : '',
        a.proactiveSent ? '📬 已推送主动消息至收件箱' : '（本次无需打扰用户）'
      ].filter(Boolean).join(' · ');
      if (box) box.textContent = `✅ 反思完成：${summary}`;
      showToast('后台反思已完成');
      await loadInbox();
      await loadStatusAndModels();
    }
  } catch (err) {
    if (box) box.textContent = `❌ 反思失败：${err.message}`;
    showToast(err.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🧠 立即反思一次'; }
  }
}

function getFilteredInboxItems() {
  if (state.inboxFilter === 'unread') return state.inboxItems.filter((x) => !x.read);
  if (state.inboxFilter === 'read') return state.inboxItems.filter((x) => x.read);
  return state.inboxItems;
}

function syncInboxBatchToolbar() {
  const visible = getFilteredInboxItems();
  const visibleIds = new Set(visible.map((x) => x.id));
  for (const id of Array.from(state.inboxSelectedIds)) {
    if (!visibleIds.has(id)) state.inboxSelectedIds.delete(id);
  }
  const selCount = state.inboxSelectedIds.size;
  const selAllCb = $('#inbox-select-all');
  if (selAllCb) {
    selAllCb.checked = visible.length > 0 && selCount === visible.length;
    selAllCb.indeterminate = selCount > 0 && selCount < visible.length;
  }
  const batchReadBtn = $('#btn-inbox-batch-read');
  const batchDelBtn = $('#btn-inbox-batch-del');
  const cntRead = $('#inbox-sel-cnt-read');
  const cntDel = $('#inbox-sel-cnt-del');
  if (cntRead) cntRead.textContent = String(selCount);
  if (cntDel) cntDel.textContent = String(selCount);
  batchReadBtn?.classList.toggle('hidden', selCount === 0);
  batchDelBtn?.classList.toggle('hidden', selCount === 0);
}

function renderInboxList() {
  const items = state.inboxItems || [];
  const unreadCount = items.filter((x) => !x.read).length;
  const readCount = items.length - unreadCount;

  const badge = $('#ai-inbox-badge');
  if (badge) {
    badge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
    badge.classList.toggle('hidden', unreadCount === 0);
  }
  const statsEl = $('#ai-inbox-modal-stats');
  if (statsEl) statsEl.textContent = unreadCount > 0 ? `${unreadCount} 条未读 · 共 ${items.length} 条` : `全部已读 · 共 ${items.length} 条`;

  if ($('#inbox-cnt-all')) $('#inbox-cnt-all').textContent = String(items.length);
  if ($('#inbox-cnt-unread')) $('#inbox-cnt-unread').textContent = String(unreadCount);
  if ($('#inbox-cnt-read')) $('#inbox-cnt-read').textContent = String(readCount);

  $$('#inbox-filter-tabs .inbox-tab-btn').forEach((btn) => {
    btn.dataset.active = String(btn.dataset.inboxFilter === state.inboxFilter);
  });

  const listEl = $('#ai-inbox-list');
  if (!listEl) return;

  const visible = getFilteredInboxItems();
  if (!visible.length) {
    const emptyTip =
      state.inboxFilter === 'unread'
        ? '太棒了，当前没有未读消息！'
        : state.inboxFilter === 'read'
          ? '暂无已读消息。'
          : '暂无消息。执行工作流通知或在「模型槽位与底座」触发后台反思后会汇集到这里。';
    listEl.innerHTML = `<div class="text-xs text-muted" style="padding:28px; text-align:center;">${emptyTip}</div>`;
    syncInboxBatchToolbar();
    return;
  }

  listEl.innerHTML = visible
    .map((it) => {
      const checked = state.inboxSelectedIds.has(it.id);
      const isLong = String(it.content || '').length > 180 || String(it.content || '').includes('\n');
      // 未读默认展开全文，已读默认折叠以突出未读（点击展开可随时查看）
      const expanded = !it.read || state.inboxExpandedIds.has(it.id);
      const statusPill = it.read
        ? '<span class="inbox-status-pill read">已读</span>'
        : '<span class="inbox-status-pill unread">未读</span>';

      return `
        <div class="inbox-card ${it.read ? 'is-read' : 'is-unread'}" data-inbox-item="${escapeHtml(it.id)}">
          <div class="inbox-card-head">
            <div class="row" style="gap:8px; align-items:flex-start; flex:1; min-width:200px;">
              <input type="checkbox" class="inbox-item-cb" data-inbox-cb="${escapeHtml(it.id)}" ${checked ? 'checked' : ''} style="margin-top:3px; cursor:pointer;" />
              <div style="min-width:0; flex:1;">
                <div class="row" style="gap:6px; flex-wrap:wrap; align-items:center;">
                  ${statusPill}
                  <strong style="font-size:14px;">${escapeHtml(it.agentAvatar || '✨')} ${escapeHtml(it.title)}</strong>
                </div>
                <div class="text-xs text-muted" style="margin-top:2px;">
                  来源：${escapeHtml(it.agentName || 'OmniDesk')} · ${escapeHtml(formatTime(it.createdAt))}
                </div>
              </div>
            </div>
            <div class="row" style="gap:5px; flex-shrink:0; flex-wrap:wrap;">
              ${!it.read ? `<button type="button" class="btn btn-outline btn-xs" data-inbox-read="${escapeHtml(it.id)}" title="标为已读并同步消除小宠物提醒">✓ 已读</button>` : ''}
              ${isLong && it.read ? `<button type="button" class="btn btn-outline btn-xs" data-inbox-toggle="${escapeHtml(it.id)}">${expanded ? '收起' : '展开全文'}</button>` : ''}
              <button type="button" class="btn btn-primary btn-xs" data-inbox-run="${escapeHtml(it.id)}" title="进入对话并立即让小助手按建议开始执行">▶ 立即帮我办</button>
              <button type="button" class="btn btn-outline btn-xs" data-inbox-chat="${escapeHtml(it.id)}" title="进入对话，先自己补充要求或选择快捷回复">💬 接着聊</button>
              <button type="button" class="btn btn-outline btn-xs" data-inbox-del="${escapeHtml(it.id)}" style="color:var(--error);">删</button>
            </div>
          </div>
          <div class="inbox-md-body md-body ${expanded ? '' : 'is-collapsed'}">${renderMarkdown(it.content || '')}</div>
        </div>`;
    })
    .join('');

  syncInboxBatchToolbar();
}

async function loadInbox() {
  try {
    const data = await fetchJson('/api/ai/inbox');
    state.inboxItems = Array.isArray(data.items) ? data.items : [];
    renderInboxList();
  } catch (_) {}
}

function initInboxResizable() {
  const card = $('#ai-inbox-card');
  if (!card) return;
  try {
    const saved = JSON.parse(localStorage.getItem('omnidesk_inbox_size') || 'null');
    if (saved && saved.w >= 460 && saved.h >= 360) {
      card.style.width = `${Math.min(saved.w, window.innerWidth * 0.96)}px`;
      card.style.height = `${Math.min(saved.h, window.innerHeight * 0.92)}px`;
    }
  } catch (_) {}

  if (typeof ResizeObserver !== 'undefined') {
    let saveTimer = null;
    const ro = new ResizeObserver(() => {
      if (card.classList.contains('is-maximized')) return;
      if ($('#ai-inbox-modal')?.classList.contains('hidden')) return;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        const rect = card.getBoundingClientRect();
        if (rect.width >= 460 && rect.height >= 360) {
          localStorage.setItem('omnidesk_inbox_size', JSON.stringify({ w: Math.round(rect.width), h: Math.round(rect.height) }));
        }
      }, 250);
    });
    ro.observe(card);
  }
}

async function saveModelSlots() {
  const modelSlots = {};
  $$('#model-slots-grid select[data-slot-key]').forEach((sel) => {
    modelSlots[sel.dataset.slotKey] = sel.value || '';
  });
  try {
    const res = await fetchJson('/api/ai/settings', {
      method: 'PUT',
      body: JSON.stringify({ modelSlots })
    });
    state.settings = res.settings;
    renderModelSlots();

    // 若开启了金库且新选中的槽位模型尚未进入 2.0 内存托管，直接弹出密码框验证并重新托管全部模型（无需先清空！）
    const selectedIds = Object.values(modelSlots).filter(Boolean);
    const uncachedSelected = getUncachedRealModels(selectedIds);
    if (uncachedSelected.length > 0) {
      const names = uncachedSelected.map((m) => m.displayName || m.modelName).slice(0, 3).join('、');
      showToast('槽位已保存，请验证金库密码以同步托管新模型');
      const ok = await openVaultUnlockModal(
        `检测到你选择了新模型（${names}${uncachedSelected.length > 3 ? ' 等' : ''}），输入金库主密码验证后将自动重新托管全部模型凭证。`
      );
      if (ok) {
        showToast('✅ 已验证密码并重新托管全部模型，现可直接使用');
      }
    } else {
      showToast('全局多模态模型槽位已保存');
    }
  } catch (err) {
    showToast(`保存失败: ${err.message}`);
  }
}

async function loadUserMd() {
  const editor = $('#user-md-editor');
  if (!editor) return;
  try {
    const data = await fetchJson('/api/ai/user-profile');
    editor.value = data.content || '';
  } catch (err) {
    showToast(`读取 USER.md 失败: ${err.message}`);
  }
}

async function saveUserMd() {
  const editor = $('#user-md-editor');
  if (!editor) return;
  try {
    await fetchJson('/api/ai/user-profile', {
      method: 'PUT',
      body: JSON.stringify({ content: editor.value })
    });
    showToast('USER.md 已保存到本地磁盘');
  } catch (err) {
    showToast(`保存 USER.md 失败: ${err.message}`);
  }
}

// 初始化业务子模块
const promptsMod = createPromptsModule({
  onUseInChat: (prompt) => chatMod.applyPromptToInput(prompt, { source: 'prompts-page' })
});

const agentsMod = createAgentsModule({
  getModels: () => state.models,
  getSlotDefs: () => state.slotDefs,
  onAgentsChanged: () => chatMod.syncChatAgentSelect(),
  onStartChatWithAgent: (agent) => chatMod.createNewSession(agent.id)
});

const mcpToolsMod = createMcpToolsModule({
  onChanged: () => loadStatusAndModels()
});

const memorySkillsMod = createMemorySkillsModule({
  getAgents: () => agentsMod.getCachedAgents(),
  onGotoSlots: () => switchView('slots'),
  onRequestVaultUnlock: (reason) => openVaultUnlockModal(reason),
  onOpenSession: async (sessionId) => {
    switchView('chat');
    await chatMod.loadSessions(false);
    const item = document.querySelector(`.session-item[data-id="${sessionId}"]`);
    if (item) {
      item.click();
    } else {
      showToast('已切换到对话工作台，请在左侧会话列表查看该历史对话');
    }
  }
});

const emailMod = createEmailModule({
  onRequestVaultUnlock: (reason) => openVaultUnlockModal(reason),
  onAnalyzeEmailInChat: (mail) => {
    switchView('chat');
    const input = $('#chat-input');
    if (input) {
      const bodyPreview = String(mail.text || '').slice(0, 3500);
      input.value = `请帮我分析以下邮件，总结核心要点、待办事项以及是否需要设置定时提醒：\n\n主题：${mail.subject || '(无主题)'}\n发件人：${mail.from || '-'}\n时间：${mail.date || '-'}\n\n正文：\n${bodyPreview}`;
      input.focus();
      showToast('已将邮件内容填入对话输入框，按回车即可让 AI 分析');
    }
  }
});

const workflowsMod = createWorkflowsModule({
  onStatusChanged: () => loadStatusAndModels(),
  ensureVaultUnlocked: (reason) => openVaultUnlockModal(reason)
});

const gatewayMod = createGatewayModule({
  getModels: () => state.models
});

const pixelOfficeMod = createPixelOfficeModule({
  canvasEl: $('#po-canvas'),
  statsEl: $('#po-stats'),
  rosterEl: $('#po-roster'),
  detailEl: $('#po-detail'),
  onTalkToAgent: (agentId) => {
    switchView('chat');
    chatMod.createNewSession(agentId);
  }
});
$('#btn-po-demo')?.addEventListener('click', () => pixelOfficeMod.runDemoSequence());
$('#btn-po-refresh')?.addEventListener('click', () => pixelOfficeMod.refreshFromServer());

const chatMod = createChatModule({
  getModels: () => state.models,
  getPrompts: () => promptsMod.getCachedPrompts(),
  getAgents: () => agentsMod.getCachedAgents(),
  onSwitchToChat: () => switchView('chat'),
  onRunsChanged: () => loadStatusAndModels(),
  onRequestVaultUnlock: (reason) => openVaultUnlockModal(reason)
});

$('#btn-save-slots')?.addEventListener('click', saveModelSlots);
$('#btn-save-heartbeat')?.addEventListener('click', saveHeartbeatSettings);
$('#btn-trigger-reflect')?.addEventListener('click', triggerManualReflect);
$('#btn-ai-inbox')?.addEventListener('click', () => {
  loadInbox();
  $('#ai-inbox-modal')?.classList.remove('hidden');
});
$('#btn-inbox-close')?.addEventListener('click', () => $('#ai-inbox-modal')?.classList.add('hidden'));
$('#btn-inbox-maximize')?.addEventListener('click', (e) => {
  const card = $('#ai-inbox-card');
  if (!card) return;
  const max = card.classList.toggle('is-maximized');
  e.currentTarget.textContent = max ? '🗗 还原' : '⛶ 放大';
});
$('#btn-inbox-read-all')?.addEventListener('click', async () => {
  await fetchJson('/api/ai/inbox/read-all', { method: 'POST' });
  showToast('已全部标为已读并同步全端');
  await loadInbox();
});
$('#inbox-filter-tabs')?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-inbox-filter]');
  if (!btn) return;
  state.inboxFilter = btn.dataset.inboxFilter;
  renderInboxList();
});
$('#inbox-select-all')?.addEventListener('change', (e) => {
  const visible = getFilteredInboxItems();
  if (e.target.checked) {
    visible.forEach((x) => state.inboxSelectedIds.add(x.id));
  } else {
    state.inboxSelectedIds.clear();
  }
  renderInboxList();
});
$('#btn-inbox-batch-read')?.addEventListener('click', async () => {
  const ids = Array.from(state.inboxSelectedIds);
  if (!ids.length) return;
  await fetchJson('/api/ai/inbox/batch-read', { method: 'POST', body: JSON.stringify({ ids }) });
  state.inboxSelectedIds.clear();
  showToast(`已将 ${ids.length} 条消息标为已读`);
  await loadInbox();
});
$('#btn-inbox-batch-del')?.addEventListener('click', async () => {
  const ids = Array.from(state.inboxSelectedIds);
  if (!ids.length) return;
  if (!confirm(`确定批量删除选中的 ${ids.length} 条消息吗？`)) return;
  await fetchJson('/api/ai/inbox/batch-delete', { method: 'POST', body: JSON.stringify({ ids }) });
  state.inboxSelectedIds.clear();
  showToast(`已删除 ${ids.length} 条消息`);
  await loadInbox();
});
$('#btn-inbox-clear-read')?.addEventListener('click', async () => {
  const readCount = state.inboxItems.filter((x) => x.read).length;
  if (!readCount) {
    showToast('当前没有可清空的已读消息');
    return;
  }
  if (!confirm(`确定清空全部 ${readCount} 条已读消息吗？`)) return;
  await fetchJson('/api/ai/inbox/clear-read', { method: 'POST' });
  showToast(`已清空 ${readCount} 条已读消息`);
  await loadInbox();
});
$('#ai-inbox-list')?.addEventListener('change', (e) => {
  const cb = e.target.closest('[data-inbox-cb]');
  if (!cb) return;
  const id = cb.dataset.inboxCb;
  if (cb.checked) state.inboxSelectedIds.add(id);
  else state.inboxSelectedIds.delete(id);
  syncInboxBatchToolbar();
});
$('#ai-inbox-list')?.addEventListener('click', async (e) => {
  const copyBtn = e.target.closest('.btn-copy-code');
  if (copyBtn) {
    const code = decodeURIComponent(copyBtn.dataset.code || '');
    navigator.clipboard?.writeText(code);
    showToast('已复制代码块');
    return;
  }
  const readBtn = e.target.closest('[data-inbox-read]');
  if (readBtn) {
    await fetchJson(`/api/ai/inbox/${encodeURIComponent(readBtn.dataset.inboxRead)}/read`, { method: 'POST' });
    await loadInbox();
    return;
  }
  const toggleBtn = e.target.closest('[data-inbox-toggle]');
  if (toggleBtn) {
    const id = toggleBtn.dataset.inboxToggle;
    if (state.inboxExpandedIds.has(id)) state.inboxExpandedIds.delete(id);
    else state.inboxExpandedIds.add(id);
    renderInboxList();
    return;
  }
  const runBtn = e.target.closest('[data-inbox-run]');
  const chatBtn = e.target.closest('[data-inbox-chat]');
  if (runBtn || chatBtn) {
    const inboxId = (runBtn || chatBtn).dataset[runBtn ? 'inboxRun' : 'inboxChat'];
    const autoRun = Boolean(runBtn);
    const res = await fetchJson(`/api/ai/inbox/${encodeURIComponent(inboxId)}/open-chat`, { method: 'POST' });
    $('#ai-inbox-modal')?.classList.add('hidden');
    await loadInbox();
    await chatMod.loadSessions(false);
    if (res.session?.id) {
      switchView('chat');
      await chatMod.selectSession(res.session.id);
      if (autoRun) {
        // 如果会话里还没有用户回复，立即触发 AI 落实建议；若已经聊过则直接回到原会话
        const hasUserMsg = (chatMod.getCurrentMessages?.() || []).some((m) => m.role === 'user');
        if (!hasUserMsg && res.autoPrompt) {
          chatMod.sendChat({ contentOverride: res.autoPrompt, sessionIdOverride: res.session.id });
        } else {
          showToast('已回到该提醒关联的对话');
          $('#chat-input')?.focus();
        }
      } else {
        if (res.reused) showToast('已回到该提醒关联的对话');
        $('#chat-input')?.focus();
      }
    }
    return;
  }
  const delBtn = e.target.closest('[data-inbox-del]');
  if (delBtn) {
    await fetchJson(`/api/ai/inbox/${encodeURIComponent(delBtn.dataset.inboxDel)}`, { method: 'DELETE' });
    state.inboxSelectedIds.delete(delBtn.dataset.inboxDel);
    await loadInbox();
  }
});
$('#btn-save-user-md')?.addEventListener('click', saveUserMd);
$('#btn-ai-vault')?.addEventListener('click', handleVaultPillClick);
$('#btn-banner-unlock-vault')?.addEventListener('click', () =>
  openVaultUnlockModal('解锁加密金库后，即可解密并使用你配置的模型槽位。')
);
$('#btn-vault-cancel')?.addEventListener('click', () => closeVaultUnlockModal(false));
$('#btn-vault-confirm')?.addEventListener('click', submitVaultUnlock);
$('#ai-vault-pwd')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    submitVaultUnlock();
  }
});
$('#btn-refresh-status')?.addEventListener('click', () => {
  loadStatusAndModels();
  showToast('运行状态已刷新');
});

/**
 * 2.0 / 3.0 AI 工作台全局交互式引导（首次访问自动弹出，支持跳过与随时点「📖 引导」重学）
 */
function startAiWorkbenchTour(force = false) {
  if (!window.OmniTour) return;
  window.OmniTour.start({
    id: 'ai_workbench_v3',
    title: '✨ AI 工作台引导',
    force,
    steps: [
      {
        selector: '#ai-nav-tabs',
        title: '1. 一站式 8 大 AI 能力视图',
        content:
          '顶部一键切换：<strong>多模态对话</strong>、<strong>⚡ 自动化工作流</strong>、提示词库、9 大模型槽位、小助手灵魂、MCP 工具、长期记忆/Skill 与 <strong>📧 邮箱管理</strong>。'
      },
      {
        selector: '.ai-left-pane',
        title: '2. 本地持久化会话历史',
        content:
          '所有对话均以 JSONL 存储在本地并支持分支回溯、全文搜索与 WebDAV 同步，点 <strong>+ 新对话</strong> 随时开启新话题。'
      },
      {
        selector: '.chat-header-bar',
        title: '3. 小助手切换、模型覆盖与本地目录授权',
        content:
          '可按会话切换不同灵魂的 AI 小助手或临时覆盖模型；点击 <strong>📁 绑定目录</strong> 即可让小助手像编程助手一样读写代码与执行命令（带 Diff 审批与快照回滚）。',
        beforeStep: () => switchView('chat')
      },
      {
        selector: '.chat-composer-wrap',
        title: '4. 多模态输入编排区',
        content:
          '支持 <code>Ctrl+V</code> 直接粘贴截图、上传附件、语音转文字；输入 <code>/</code> 可快速呼出个人提示词模板库。'
      },
      {
        selector: '#btn-ai-inbox',
        title: '5. 统一消息收件箱（全端状态同步）',
        content:
          '自动化工作流推送、小助手后台反思通知都会汇集在这里，支持 Markdown 表格渲染、自由拖动缩放与批量管理；一处标为已读，小宠物与系统通知同步消失。'
      },
      {
        selector: '#ai-nav-tabs .ai-nav-btn[data-view="workflows"]',
        title: '6. 探索卡片式工作流',
        content:
          '点击 <strong>⚡ 工作流</strong> 即可用积木卡片编排定时早报、订阅巡检与自动发邮件任务（进入后还有专属工作流玩法引导，随时点右上角 <strong>📖 引导</strong> 可重学）。'
      }
    ]
  });
}

$('#btn-ai-tour')?.addEventListener('click', () => startAiWorkbenchTour(true));

// 启动流程
initTheme();
initNavigation();
initInboxResizable();
connectSse();
(async () => {
  await loadStatusAndModels();
  await Promise.all([promptsMod.loadPrompts(), agentsMod.loadAgents(), loadInbox()]);
  await chatMod.loadSessions(true);
  setTimeout(() => startAiWorkbenchTour(false), 550);
})();
