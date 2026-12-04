/**
 * OmniDesk 2.0 前端主入口（协调多模态对话、提示词库、全局模型槽位、USER.md 与 SSE 检视器）
 */

import { $, $$, escapeHtml, fetchJson, showToast } from './api.js';
import { createPromptsModule } from './prompts.js';
import { createChatModule } from './chat.js';
import { createAgentsModule } from './agents.js';
import { createMcpToolsModule } from './mcp-tools.js';
import { createMemorySkillsModule } from './memory-skills.js';
import { createEmailModule } from './email.js';

const state = {
  status: null,
  models: [],
  slotDefs: [],
  settings: null,
  eventSource: null,
  events: []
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
  if (target === 'agents') agentsMod.loadAgents();
  if (target === 'mcp') mcpToolsMod.loadAll();
  if (target === 'email') emailMod.loadConfig();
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

function connectSse() {
  if (state.eventSource) state.eventSource.close();
  const dot = $('#ai-sse-dot');
  const text = $('#ai-sse-text');
  const es = new EventSource('/api/ai/events');
  state.eventSource = es;

  es.addEventListener('system.connected', (e) => {
    dot?.classList.remove('offline');
    dot?.classList.add('online');
    if (text) text.textContent = 'SSE 已连接';
    try { pushEventLog('system.connected', JSON.parse(e.data)); } catch (_) {}
  });

  ['system.settings_updated', 'run.start', 'run.end', 'run.error', 'media.job_updated', 'inbox.new'].forEach((evName) => {
    es.addEventListener(evName, (e) => {
      try {
        const parsed = JSON.parse(e.data);
        pushEventLog(evName, parsed.payload || parsed);
        if (evName === 'media.job_updated') chatMod.loadMediaJobs();
        if (evName === 'inbox.new') {
          loadInbox();
          const it = parsed.payload?.item;
          if (it) {
            showToast(`📬 ${it.agentAvatar || '✨'} ${it.agentName}：${it.title}`, 4000);
            if ('Notification' in window && Notification.permission === 'granted') {
              new Notification(`${it.agentAvatar || '✨'} ${it.agentName} · ${it.title}`, { body: it.content });
            }
          }
        }
      } catch (_) {}
    });
  });

  es.onerror = () => {
    dot?.classList.remove('online');
    dot?.classList.add('offline');
    if (text) text.textContent = 'SSE 重连中...';
  };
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
    showToast('🔓 加密金库已解锁，2.0 现可正常调用真实模型');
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
      ? `检测到有 ${uncachedAll.length} 个新配置/更新的模型尚未进入 2.0 托管，验证一次主密码即可直接重新托管全部模型（无需清空旧缓存）。`
      : '输入一次主密码后，2.0 会将模型凭证安全托管在后端内存中（不落盘、不下发前端），本次运行期间无需重复解锁即可持续对话。';
    await openVaultUnlockModal(tip);
  } else {
    if (!confirm('确定锁定金库并清空 2.0 内存托管凭证吗？清空后再次对话需要重新输入主密码。')) return;
    await fetchJson('/api/ai/runtime-cache/clear', { method: 'POST' });
    showToast('🔒 已锁定金库并清空 2.0 内存托管缓存');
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
        statusHint = `<div class="text-xs" style="color:var(--warning);">1.0 模型库中暂无匹配 [${slot.allowedTypes.join('/')}] 类型的模型</div>`;
      } else if (selectedModel) {
        if (selectedModel.isDemo) {
          statusHint = `<div class="text-xs" style="color:var(--primary);">🧪 内置演示模型（无需解锁可直接体验）</div>`;
        } else if (isSelectedUncached) {
          statusHint = `<div class="text-xs" style="color:var(--warning);">🔄 新配置模型尚未托管，点击「保存槽位配置」将直接弹窗验证密码并重新托管</div>`;
        } else if (vaultLockedAndNotCached) {
          statusHint = `<div class="text-xs" style="color:var(--warning);">🔒 已绑定，需先输入一次密码激活 2.0 托管</div>`;
        } else if (usingRuntimeCache) {
          statusHint = `<div class="text-xs" style="color:var(--success);">⚡ 已内存托管就绪（1.0 金库已自动锁，2.0 可免密持续对话）</div>`;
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
      ? `加密金库：已解锁（2.0 托管 ${rc.cachedCount || 0} 模型）`
      : rc.cachedCount > 0
        ? `加密金库：已自动锁定 · 2.0 内存托管就绪（${rc.cachedCount} 模型免密可用）`
        : '加密金库：已锁定（需输入一次主密码激活 2.0 模型）'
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

async function loadInbox() {
  try {
    const data = await fetchJson('/api/ai/inbox');
    const items = data.items || [];
    const unread = Number(data.unreadCount) || 0;
    const badge = $('#ai-inbox-badge');
    if (badge) {
      badge.textContent = unread > 99 ? '99+' : String(unread);
      badge.classList.toggle('hidden', unread === 0);
    }
    const listEl = $('#ai-inbox-list');
    if (!listEl) return;
    if (!items.length) {
      listEl.innerHTML = '<div class="text-xs text-muted" style="padding:16px; text-align:center;">暂无小助手主动发来的消息。可在「模型槽位与底座」中点击「🧠 立即反思一次」体验！</div>';
      return;
    }
    listEl.innerHTML = items
      .map(
        (it) => `
        <div class="slot-item" style="gap:6px; ${it.read ? 'opacity:0.78;' : 'border-color:var(--border-glow);'}">
          <div class="slot-item-head">
            <strong>${escapeHtml(it.agentAvatar || '✨')} ${escapeHtml(it.agentName)} · ${escapeHtml(it.title)}</strong>
            <div class="row" style="gap:4px;">
              <button type="button" class="btn btn-primary btn-xs" data-inbox-chat="${escapeHtml(it.id)}">💬 接着聊</button>
              <button type="button" class="btn btn-outline btn-xs" data-inbox-del="${escapeHtml(it.id)}" style="color:var(--error);">删</button>
            </div>
          </div>
          <div style="font-size:13px; line-height:1.55; white-space:pre-wrap;">${escapeHtml(it.content)}</div>
        </div>`
      )
      .join('');
  } catch (_) {}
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
  onUseInChat: (prompt) => chatMod.applyPromptToInput(prompt)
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
$('#btn-inbox-read-all')?.addEventListener('click', async () => {
  await fetchJson('/api/ai/inbox/read-all', { method: 'POST' });
  await loadInbox();
});
$('#ai-inbox-list')?.addEventListener('click', async (e) => {
  const chatBtn = e.target.closest('[data-inbox-chat]');
  if (chatBtn) {
    const res = await fetchJson(`/api/ai/inbox/${encodeURIComponent(chatBtn.dataset.inboxChat)}/open-chat`, { method: 'POST' });
    $('#ai-inbox-modal')?.classList.add('hidden');
    await loadInbox();
    await chatMod.loadSessions(false);
    if (res.session?.id) {
      await fetchJson(`/api/ai/sessions/${encodeURIComponent(res.session.id)}`);
      // 切换到该新会话继续聊
      switchView('chat');
      const item = document.querySelector(`.session-item[data-id="${res.session.id}"]`);
      if (item) item.click();
    }
    return;
  }
  const delBtn = e.target.closest('[data-inbox-del]');
  if (delBtn) {
    await fetchJson(`/api/ai/inbox/${encodeURIComponent(delBtn.dataset.inboxDel)}`, { method: 'DELETE' });
    await loadInbox();
  }
});
$('#btn-save-user-md')?.addEventListener('click', saveUserMd);
$('#btn-ai-vault')?.addEventListener('click', handleVaultPillClick);
$('#btn-banner-unlock-vault')?.addEventListener('click', () =>
  openVaultUnlockModal('解锁 1.0 加密金库后，2.0 即可解密并使用你配置的模型槽位。')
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

// 启动流程
initTheme();
initNavigation();
connectSse();
(async () => {
  await loadStatusAndModels();
  await Promise.all([promptsMod.loadPrompts(), agentsMod.loadAgents(), loadInbox()]);
  await chatMod.loadSessions(true);
})();
