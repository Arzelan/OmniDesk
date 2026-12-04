/**
 * OmniDesk 2.0 前端主入口（协调多模态对话、提示词库、全局模型槽位、USER.md 与 SSE 检视器）
 */

import { $, $$, escapeHtml, fetchJson, showToast } from './api.js';
import { createPromptsModule } from './prompts.js';
import { createChatModule } from './chat.js';
import { createAgentsModule } from './agents.js';
import { createMcpToolsModule } from './mcp-tools.js';
import { createMemorySkillsModule } from './memory-skills.js';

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
  if (target === 'prompts') promptsMod.loadPrompts();
  if (target === 'agents') agentsMod.loadAgents();
  if (target === 'mcp') mcpToolsMod.loadAll();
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

  ['system.settings_updated', 'run.start', 'run.end', 'run.error', 'media.job_updated'].forEach((evName) => {
    es.addEventListener(evName, (e) => {
      try {
        const parsed = JSON.parse(e.data);
        pushEventLog(evName, parsed.payload || parsed);
        if (evName === 'media.job_updated') chatMod.loadMediaJobs();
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

async function handleVaultPillClick() {
  const v = state.status?.vault;
  const rc = state.status?.runtimeCache;
  if (!v?.enabled) return;
  if (!v.unlocked && !(rc && rc.cachedCount > 0)) {
    await openVaultUnlockModal('输入一次主密码后，2.0 会将模型凭证安全托管在后端内存中（不落盘、不下发前端），本次运行期间无需重复解锁即可持续对话。');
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
  if (v.unlocked) {
    pill?.classList.add('unlocked');
    if (pillText) pillText.textContent = '🔓 金库已解锁 · AI 已托管';
    banner?.classList.add('hidden');
  } else if (rc && rc.cachedCount > 0) {
    pill?.classList.add('unlocked');
    if (pillText) pillText.textContent = `⚡ AI 已托管 (${rc.cachedCount} 模型)`;
    banner?.classList.add('hidden');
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
      if (matched.length === 0) {
        statusHint = `<div class="text-xs" style="color:var(--warning);">1.0 模型库中暂无匹配 [${slot.allowedTypes.join('/')}] 类型的模型</div>`;
      } else if (selectedModel) {
        if (selectedModel.isDemo) {
          statusHint = `<div class="text-xs" style="color:var(--primary);">🧪 内置演示模型（无需解锁可直接体验）</div>`;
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
    renderInspector();
    chatMod.syncChatModelSelect();
  } catch (err) {
    showToast(`加载底座状态失败: ${err.message}`);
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
    showToast('全局多模态模型槽位已保存');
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
  getAgents: () => agentsMod.getCachedAgents()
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
  await Promise.all([promptsMod.loadPrompts(), agentsMod.loadAgents()]);
  await chatMod.loadSessions(true);
})();
