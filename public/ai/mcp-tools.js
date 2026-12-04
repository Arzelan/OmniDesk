/**
 * OmniDesk 2.0 MCP Host 与统一工具总线前端管理模块
 * - 支持新增 stdio / Streamable HTTP / SSE MCP 服务、标准 mcpServers JSON 一键导入、连接/断开与工具发现
 * - 支持新增自定义 HTTP / 脚本工具、查看全部内置 1.0 联动工具与在线试跑测试
 */

import { $, escapeHtml, fetchJson, showToast } from './api.js';

export function createMcpToolsModule({ onChanged }) {
  let servers = [];
  let tools = [];

  async function loadAll() {
    const [mcpData, toolData] = await Promise.all([
      fetchJson('/api/ai/mcp/servers'),
      fetchJson('/api/ai/tools')
    ]);
    servers = mcpData.servers || [];
    tools = toolData.tools || [];
    renderMcpList();
    renderToolsList();
  }

  function renderMcpList() {
    const box = $('#mcp-servers-list');
    if (!box) return;
    if (!servers.length) {
      box.innerHTML = '<div class="text-xs text-muted" style="padding:12px;">暂未配置 MCP 服务。你可以点击上方「+ 新增 MCP」或「粘贴标准 JSON 导入」。</div>';
      return;
    }

    box.innerHTML = servers
      .map((s) => {
        const isConn = s.status === 'connected';
        const statusColor = isConn ? 'var(--success)' : s.status === 'error' ? 'var(--error)' : 'var(--muted)';
        const endpointInfo =
          s.transport === 'stdio'
            ? `${s.command} ${(s.args || []).join(' ')}`
            : s.url;
        const toolsBadges = (s.tools || [])
          .map((t) => `<span class="prompt-var-pill mono" title="${escapeHtml(t.description || '')}">${escapeHtml(t.name)}</span>`)
          .join('');

        return `
          <div class="slot-item" style="gap:8px;">
            <div class="slot-item-head">
              <div class="row" style="gap:8px; min-width:0;">
                <strong style="font-size:14px;">${escapeHtml(s.name)}</strong>
                <span class="slot-key mono">${escapeHtml(s.transport)}</span>
                <span class="text-xs fw-600" style="color:${statusColor};">● ${escapeHtml(s.status)}</span>
              </div>
              <div class="row" style="gap:6px; flex-shrink:0;">
                ${
                  isConn
                    ? `<button type="button" class="btn btn-outline btn-xs" data-mcp-act="disconnect" data-id="${escapeHtml(s.id)}">断开</button>`
                    : `<button type="button" class="btn btn-primary btn-xs" data-mcp-act="connect" data-id="${escapeHtml(s.id)}">连接并发现工具</button>`
                }
                <button type="button" class="btn btn-outline btn-xs" data-mcp-act="delete" data-id="${escapeHtml(s.id)}" style="color:var(--error);">删除</button>
              </div>
            </div>
            <div class="text-xs text-muted mono truncate">${escapeHtml(endpointInfo)}</div>
            ${s.error ? `<div class="text-xs" style="color:var(--error);">❌ ${escapeHtml(s.error)}</div>` : ''}
            ${toolsBadges ? `<div class="row" style="gap:4px; flex-wrap:wrap;">${toolsBadges}</div>` : ''}
          </div>
        `;
      })
      .join('');
  }

  function renderToolsList() {
    const box = $('#tools-registry-list');
    if (!box) return;
    if (!tools.length) {
      box.innerHTML = '<div class="text-xs text-muted">暂无可用工具</div>';
      return;
    }

    box.innerHTML = tools
      .map((t) => {
        const srcBadge = t.source === 'builtin' ? '内置 1.0 联动' : t.source === 'mcp' ? 'MCP 工具' : '自定义工具';
        return `
          <div class="slot-item" style="gap:6px;">
            <div class="slot-item-head">
              <div class="row" style="gap:6px; min-width:0;">
                <strong class="mono" style="font-size:13px;">${escapeHtml(t.name)}</strong>
                <span class="slot-key">${escapeHtml(srcBadge)}</span>
                <span class="slot-key mono">${escapeHtml(t.permissionLevel || 'L0')}</span>
              </div>
              <div class="row" style="gap:6px;">
                <button type="button" class="btn btn-outline btn-xs" data-tool-test="${escapeHtml(t.name)}">▶ 试跑</button>
                ${t.source === 'custom' ? `<button type="button" class="btn btn-outline btn-xs" data-tool-del="${escapeHtml(t.id)}" style="color:var(--error);">删</button>` : ''}
              </div>
            </div>
            <div class="text-xs text-muted">${escapeHtml(t.description || '')}</div>
          </div>
        `;
      })
      .join('');
  }

  function bindEvents() {
    $('#btn-toggle-mcp-form')?.addEventListener('click', () => {
      $('#mcp-import-box')?.classList.add('hidden');
      $('#mcp-add-form')?.classList.toggle('hidden');
    });
    $('#btn-toggle-mcp-import')?.addEventListener('click', () => {
      $('#mcp-add-form')?.classList.add('hidden');
      $('#mcp-import-box')?.classList.toggle('hidden');
    });
    $('#mcp-f-transport')?.addEventListener('change', (e) => {
      const isStdio = e.target.value === 'stdio';
      $('#mcp-f-stdio-row')?.classList.toggle('hidden', !isStdio);
      $('#mcp-f-http-row')?.classList.toggle('hidden', isStdio);
    });

    $('#btn-mcp-save')?.addEventListener('click', async () => {
      const transport = $('#mcp-f-transport')?.value || 'stdio';
      const payload = {
        name: $('#mcp-f-name')?.value?.trim(),
        transport,
        command: $('#mcp-f-cmd')?.value?.trim(),
        args: $('#mcp-f-args')?.value?.trim(),
        url: $('#mcp-f-url')?.value?.trim(),
        description: $('#mcp-f-desc')?.value?.trim()
      };
      try {
        await fetchJson('/api/ai/mcp/servers', { method: 'POST', body: JSON.stringify(payload) });
        $('#mcp-add-form')?.classList.add('hidden');
        showToast('MCP 配置已保存，请点击「连接并发现工具」');
        await loadAll();
        onChanged?.();
      } catch (err) {
        showToast(err.message);
      }
    });

    $('#btn-mcp-import-run')?.addEventListener('click', async () => {
      const jsonText = $('#mcp-import-json')?.value?.trim();
      if (!jsonText) return showToast('请粘贴标准 mcpServers JSON');
      try {
        const res = await fetchJson('/api/ai/mcp/import', { method: 'POST', body: JSON.stringify({ jsonText }) });
        $('#mcp-import-box')?.classList.add('hidden');
        $('#mcp-import-json').value = '';
        showToast(`成功导入 ${res.imported?.length || 0} 个 MCP 服务`);
        await loadAll();
        onChanged?.();
      } catch (err) {
        showToast(`导入失败: ${err.message}`);
      }
    });

    $('#mcp-servers-list')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-mcp-act]');
      if (!btn) return;
      const act = btn.dataset.mcpAct;
      const id = btn.dataset.id;
      const orig = btn.textContent;
      btn.disabled = true;
      try {
        if (act === 'connect') {
          btn.textContent = '连接中...';
          const res = await fetchJson(`/api/ai/mcp/servers/${encodeURIComponent(id)}/connect`, { method: 'POST' });
          showToast(`MCP 已连接，发现 ${res.server?.tools?.length || 0} 个工具`);
        } else if (act === 'disconnect') {
          await fetchJson(`/api/ai/mcp/servers/${encodeURIComponent(id)}/disconnect`, { method: 'POST' });
          showToast('MCP 已断开');
        } else if (act === 'delete') {
          if (!confirm('确定删除该 MCP 配置吗？')) return;
          await fetchJson(`/api/ai/mcp/servers/${encodeURIComponent(id)}`, { method: 'DELETE' });
          showToast('MCP 配置已删除');
        }
        await loadAll();
        onChanged?.();
      } catch (err) {
        showToast(err.message);
        await loadAll();
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
      }
    });

    // 自定义工具表单
    $('#btn-toggle-custom-tool-form')?.addEventListener('click', () => {
      $('#custom-tool-form')?.classList.toggle('hidden');
    });
    $('#ct-kind')?.addEventListener('change', (e) => {
      const isHttp = e.target.value === 'http';
      $('#ct-http-fields')?.classList.toggle('hidden', !isHttp);
      $('#ct-script-fields')?.classList.toggle('hidden', isHttp);
    });
    $('#btn-ct-save')?.addEventListener('click', async () => {
      const payload = {
        name: $('#ct-name')?.value?.trim(),
        description: $('#ct-desc')?.value?.trim(),
        kind: $('#ct-kind')?.value || 'http',
        method: $('#ct-method')?.value || 'GET',
        urlTemplate: $('#ct-url')?.value?.trim(),
        bodyTemplate: $('#ct-body')?.value || '',
        commandTemplate: $('#ct-cmd')?.value?.trim()
      };
      try {
        await fetchJson('/api/ai/tools/custom', { method: 'POST', body: JSON.stringify(payload) });
        $('#custom-tool-form')?.classList.add('hidden');
        showToast('自定义工具已注册到统一工具总线');
        await loadAll();
        onChanged?.();
      } catch (err) {
        showToast(err.message);
      }
    });

    $('#tools-registry-list')?.addEventListener('click', async (e) => {
      const delBtn = e.target.closest('[data-tool-del]');
      if (delBtn) {
        if (!confirm('确定删除该自定义工具吗？')) return;
        await fetchJson(`/api/ai/tools/custom/${encodeURIComponent(delBtn.dataset.toolDel)}`, { method: 'DELETE' });
        showToast('工具已删除');
        await loadAll();
        onChanged?.();
        return;
      }
      const testBtn = e.target.closest('[data-tool-test]');
      if (testBtn) {
        const name = testBtn.dataset.toolTest;
        const argStr = window.prompt(`测试调用工具 [${name}]，请输入 JSON 参数（留空默认 {}）：`, '{}');
        if (argStr === null) return;
        let args = {};
        try { args = argStr.trim() ? JSON.parse(argStr) : {}; } catch (_) { return showToast('JSON 参数格式错误'); }
        const outEl = $('#tool-test-output');
        if (outEl) {
          outEl.classList.remove('hidden');
          outEl.textContent = `⏳ 正在执行 ${name}...`;
        }
        try {
          const res = await fetchJson('/api/ai/tools/execute', {
            method: 'POST',
            body: JSON.stringify({ toolName: name, arguments: args })
          });
          if (outEl) outEl.textContent = `✅ [${name}] 执行完成 (${res.durationMs}ms):\n` + JSON.stringify(res.result, null, 2);
          showToast(`工具 ${name} 执行成功`);
        } catch (err) {
          if (outEl) outEl.textContent = `❌ [${name}] 执行失败: ${err.message}`;
          showToast(err.message);
        }
      }
    });
  }

  bindEvents();

  return {
    loadAll
  };
}
