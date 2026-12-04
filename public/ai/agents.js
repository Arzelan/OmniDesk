/**
 * OmniDesk 2.0 小助手与灵魂（SOUL.md）配置模块
 * 支持每个小助手独立配置：SOUL.md、专属指令、9 大多模态模型槽位覆盖、工具/MCP 白名单
 */

import { $, $$, escapeHtml, fetchJson, showToast } from './api.js';

export function createAgentsModule({ getModels, getSlotDefs, onAgentsChanged, onStartChatWithAgent }) {
  let agents = [];
  let allTools = [];
  let mcpServers = [];
  let selectedId = 'default';

  async function loadAgents() {
    const [agData, toolData, mcpData] = await Promise.all([
      fetchJson('/api/ai/agents'),
      fetchJson('/api/ai/tools'),
      fetchJson('/api/ai/mcp/servers')
    ]);
    agents = agData.agents || [];
    allTools = toolData.tools || [];
    mcpServers = mcpData.servers || [];
    if (!agents.some((a) => a.id === selectedId) && agents.length) {
      selectedId = agents[0].id;
    }
    renderAgentsList();
    renderAgentEditor();
    onAgentsChanged?.(agents);
    return agents;
  }

  function getCachedAgents() {
    return agents;
  }

  function renderAgentsList() {
    const listEl = $('#agents-list');
    if (!listEl) return;
    listEl.innerHTML = agents
      .map((a) => {
        const active = a.id === selectedId ? 'true' : 'false';
        return `
          <div class="session-item" data-agent-select="${escapeHtml(a.id)}" data-active="${active}">
            <div class="row" style="gap:8px; align-items:center;">
              <span style="font-size:18px;">${escapeHtml(a.avatar || '🤖')}</span>
              <div style="min-width:0; flex:1;">
                <div class="session-item-title truncate">${escapeHtml(a.name)}</div>
                <div class="text-xs text-muted truncate">${escapeHtml(a.description || a.id)}</div>
              </div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderAgentEditor() {
    const agent = agents.find((a) => a.id === selectedId);
    const wrap = $('#agent-editor-wrap');
    if (!wrap) return;
    if (!agent) {
      wrap.innerHTML = '<div class="text-muted text-xs">请选择或新建一个小助手</div>';
      return;
    }

    const models = getModels();
    const slotDefs = getSlotDefs();
    const slots = agent.modelSlots || {};
    const slotsHtml = slotDefs
      .map((slot) => {
        const matched = models.filter((m) =>
          (m.modelTypes || [m.modelType]).some((t) => slot.allowedTypes.includes(t))
        );
        const curId = slots[slot.key] || '';
        const opts = [
          `<option value="">继承全局默认槽位</option>`,
          ...matched.map((m) => {
            const sel = m.id === curId ? ' selected' : '';
            return `<option value="${escapeHtml(m.id)}"${sel}>${escapeHtml(m.displayName)}${m.isDemo ? ' [演示]' : ''}</option>`;
          })
        ].join('');
        return `
          <div class="slot-item" style="padding:8px 10px;">
            <div class="slot-item-head">
              <span class="slot-label" style="font-size:12px;">${escapeHtml(slot.label)}</span>
              <span class="slot-key mono">${escapeHtml(slot.key)}</span>
            </div>
            <select data-agent-slot="${escapeHtml(slot.key)}" style="font-size:12px;">${opts}</select>
          </div>
        `;
      })
      .join('');

    const allToolsAllowed = Array.isArray(agent.enabledTools) && agent.enabledTools.includes('*');
    const nonMcpTools = allTools.filter((t) => t.source !== 'mcp');
    const toolsCheckHtml = nonMcpTools
      .map((t) => {
        const checked = allToolsAllowed || (agent.enabledTools || []).includes(t.name) ? ' checked' : '';
        return `
          <label class="row text-xs" style="gap:6px; padding:4px 8px; border:1px solid var(--border); border-radius:8px; background:var(--surface-2); cursor:pointer;">
            <input type="checkbox" data-agent-tool="${escapeHtml(t.name)}"${checked} />
            <span class="mono">${escapeHtml(t.name)}</span>
            <span class="text-muted">(${escapeHtml(t.category)})</span>
          </label>
        `;
      })
      .join('');

    const allMcpAllowed = Array.isArray(agent.enabledMcpServers) && agent.enabledMcpServers.includes('*');
    const mcpCheckHtml = mcpServers.length
      ? mcpServers
          .map((s) => {
            const checked = allMcpAllowed || (agent.enabledMcpServers || []).includes(s.id) ? ' checked' : '';
            return `
              <label class="row text-xs" style="gap:6px; padding:4px 8px; border:1px solid var(--border); border-radius:8px; background:var(--surface-2); cursor:pointer;">
                <input type="checkbox" data-agent-mcp="${escapeHtml(s.id)}"${checked} />
                <span>${escapeHtml(s.name)}</span>
                <span class="slot-key">${escapeHtml(s.status)}</span>
              </label>
            `;
          })
          .join('')
      : '<span class="text-xs text-muted">暂未配置 MCP 服务（可在「MCP & 工具」中添加）</span>';

    wrap.innerHTML = `
      <div class="ai-card-header">
        <div class="row" style="gap:10px;">
          <span style="font-size:24px;">${escapeHtml(agent.avatar || '🤖')}</span>
          <div>
            <h3 class="ai-card-title">${escapeHtml(agent.name)}</h3>
            <div class="ai-card-sub mono">目录：data/ai/agents/${escapeHtml(agent.id)}/</div>
          </div>
        </div>
        <div class="row" style="gap:6px;">
          <button type="button" class="btn btn-outline btn-xs" id="btn-agent-chat-now">💬 去对话</button>
          ${agent.id !== 'default' ? `<button type="button" class="btn btn-outline btn-xs" id="btn-agent-delete" style="color:var(--error);">删除</button>` : ''}
          <button type="button" class="btn btn-primary btn-xs" id="btn-agent-save">保存配置与灵魂</button>
        </div>
      </div>

      <div class="form-grid-2" style="gap:8px; margin-bottom:10px;">
        <div>
          <div class="text-xs text-muted" style="margin-bottom:3px;">小助手名称 *</div>
          <input id="ag-name" type="text" value="${escapeHtml(agent.name)}" />
        </div>
        <div class="form-grid-2" style="gap:6px;">
          <div>
            <div class="text-xs text-muted" style="margin-bottom:3px;">头像 Emoji</div>
            <input id="ag-avatar" type="text" value="${escapeHtml(agent.avatar || '🤖')}" />
          </div>
          <div>
            <div class="text-xs text-muted" style="margin-bottom:3px;">最大工具轮数</div>
            <input id="ag-max-steps" type="number" min="1" max="20" value="${Number(agent.maxToolSteps || 8)}" />
          </div>
        </div>
      </div>

      <div class="form-grid-2" style="gap:8px; margin-bottom:10px;">
        <div>
          <div class="text-xs text-muted" style="margin-bottom:3px;">一句话简介</div>
          <input id="ag-desc" type="text" value="${escapeHtml(agent.description || '')}" />
        </div>
        <div class="row" style="gap:12px; align-items:flex-end; padding-bottom:6px;">
          <label class="row text-xs" style="gap:6px; cursor:pointer;">
            <span>温度</span>
            <input id="ag-temp" type="number" min="0" max="2" step="0.1" value="${Number(agent.temperature ?? 0.7)}" style="width:72px;" />
          </label>
          <label class="row text-xs" style="gap:6px; cursor:pointer;">
            <input id="ag-thinking" type="checkbox" ${agent.enableThinking ? 'checked' : ''} />
            <span>默认开启思考过程</span>
          </label>
        </div>
      </div>

      <div style="margin-bottom:12px;">
        <div class="text-xs fw-600" style="margin-bottom:4px;">灵魂定义（SOUL.md · 独立文件落盘）</div>
        <textarea id="ag-soul" class="ai-md-editor" style="min-height:170px;">${escapeHtml(agent.soulMd || '')}</textarea>
      </div>

      <div style="margin-bottom:12px;">
        <div class="text-xs fw-600" style="margin-bottom:4px;">专属系统提示词（System Prompt）</div>
        <textarea id="ag-sysprompt" class="ai-md-editor" style="min-height:80px;">${escapeHtml(agent.systemPrompt || '')}</textarea>
      </div>

      <div style="margin-bottom:12px;">
        <div class="text-xs fw-600" style="margin-bottom:6px;">已授权工具白名单（内置 1.0 联动 &amp; 自定义工具）</div>
        <div class="row" style="gap:6px; flex-wrap:wrap;">${toolsCheckHtml}</div>
      </div>

      <div style="margin-bottom:12px;">
        <div class="text-xs fw-600" style="margin-bottom:6px;">已授权 MCP 服务</div>
        <div class="row" style="gap:6px; flex-wrap:wrap;">${mcpCheckHtml}</div>
      </div>

      <details style="margin-top:8px;">
        <summary class="text-xs fw-600" style="cursor:pointer; color:var(--primary);">⚙ 独立覆盖 9 大多模态模型槽位（默认全部继承全局槽位）</summary>
        <div class="slot-grid" style="margin-top:10px; grid-template-columns:repeat(auto-fill, minmax(220px, 1fr));">${slotsHtml}</div>
      </details>
    `;

    $('#btn-agent-save')?.addEventListener('click', saveCurrentAgent);
    $('#btn-agent-chat-now')?.addEventListener('click', () => onStartChatWithAgent?.(agent));
    $('#btn-agent-delete')?.addEventListener('click', async () => {
      if (!confirm(`确定删除小助手「${agent.name}」及其目录文件吗？`)) return;
      try {
        await fetchJson(`/api/ai/agents/${encodeURIComponent(agent.id)}`, { method: 'DELETE' });
        showToast('小助手已删除');
        selectedId = 'default';
        await loadAgents();
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  async function saveCurrentAgent() {
    const modelSlots = {};
    $$('#agent-editor-wrap select[data-agent-slot]').forEach((sel) => {
      modelSlots[sel.dataset.agentSlot] = sel.value || '';
    });

    const toolCbs = $$('#agent-editor-wrap input[data-agent-tool]');
    const checkedTools = toolCbs.filter((c) => c.checked).map((c) => c.dataset.agentTool);
    const enabledTools = checkedTools.length === toolCbs.length ? ['*'] : checkedTools;

    const mcpCbs = $$('#agent-editor-wrap input[data-agent-mcp]');
    const checkedMcp = mcpCbs.filter((c) => c.checked).map((c) => c.dataset.agentMcp);
    const enabledMcpServers = mcpCbs.length === 0 || checkedMcp.length === mcpCbs.length ? ['*'] : checkedMcp;

    const payload = {
      name: $('#ag-name')?.value?.trim(),
      avatar: $('#ag-avatar')?.value?.trim() || '🤖',
      description: $('#ag-desc')?.value?.trim() || '',
      temperature: Number($('#ag-temp')?.value ?? 0.7),
      maxToolSteps: Number($('#ag-max-steps')?.value || 8),
      enableThinking: Boolean($('#ag-thinking')?.checked),
      soulMd: $('#ag-soul')?.value || '',
      systemPrompt: $('#ag-sysprompt')?.value || '',
      modelSlots,
      enabledTools,
      enabledMcpServers
    };

    try {
      await fetchJson(`/api/ai/agents/${encodeURIComponent(selectedId)}`, {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
      showToast('小助手配置与 SOUL.md 已保存');
      await loadAgents();
    } catch (err) {
      showToast(`保存失败: ${err.message}`);
    }
  }

  function bindEvents() {
    $('#agents-list')?.addEventListener('click', (e) => {
      const item = e.target.closest('[data-agent-select]');
      if (!item) return;
      selectedId = item.dataset.agentSelect;
      renderAgentsList();
      renderAgentEditor();
    });

    $('#btn-new-agent')?.addEventListener('click', async () => {
      const name = window.prompt('请输入新小助手的名称（例如：写作编辑 / 理财顾问）：', '');
      if (!name || !name.trim()) return;
      try {
        const res = await fetchJson('/api/ai/agents', {
          method: 'POST',
          body: JSON.stringify({ name: name.trim() })
        });
        selectedId = res.agent.id;
        showToast(`已创建小助手「${res.agent.name}」`);
        await loadAgents();
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  bindEvents();

  return {
    loadAgents,
    getCachedAgents
  };
}
