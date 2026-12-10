/**
 * OmniDesk 本地个人 AI Gateway 前端控制台
 * - 接入配置（Base URL / Bearer API Key 复制与轮换 / 开关 / Cursor & Python 代码示例）
 * - 4 项核心 KPI 看板（请求数与成功率 / Token 消耗 / Prompt Caching 命中与节省 / 估算费用）
 * - 虚拟路由别名（auto / fast / smart / coding）主模型 + 降级备用模型可视化编排
 * - 实时 Trace 轨迹流水与详情展开
 */

import { $, escapeHtml, fetchJson, formatTime, showToast } from './api.js';

export function createGatewayModule({ getModels }) {
  const state = {
    config: null,
    baseUrl: '',
    stats: null,
    logs: [],
    days: 7,
    keyVisible: false
  };

  function copyText(text, label = '已复制') {
    if (!text) return;
    navigator.clipboard?.writeText(text).then(
      () => showToast(label),
      () => showToast('复制失败，请手动复制', 'error')
    );
  }

  function formatTokens(n) {
    const v = Number(n || 0);
    if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
    if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K';
    return String(v);
  }

  function renderConfig() {
    const cfg = state.config;
    if (!cfg) return;

    const baseUrlEl = $('#gw-base-url');
    if (baseUrlEl) baseUrlEl.value = state.baseUrl || `${location.origin}/v1`;

    const keyEl = $('#gw-api-key');
    if (keyEl) {
      keyEl.type = state.keyVisible ? 'text' : 'password';
      keyEl.value = cfg.apiKey || '';
    }

    const enabledEl = $('#gw-enabled');
    if (enabledEl) enabledEl.checked = Boolean(cfg.enabled);
    const authEl = $('#gw-require-auth');
    if (authEl) authEl.checked = Boolean(cfg.requireAuth);

    const snippetEl = $('#gw-code-snippet');
    if (snippetEl) {
      const base = state.baseUrl || `${location.origin}/v1`;
      const maskedKey = state.keyVisible ? cfg.apiKey : 'sk-omni-••••••••••••••••';
      snippetEl.textContent =
`# cURL / 终端测试
curl ${base}/chat/completions \\
  -H "Authorization: Bearer ${maskedKey}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"auto","messages":[{"role":"user","content":"你好"}]}'

# Cursor / OpenAI Python SDK
# Base URL: ${base}
# API Key:  ${maskedKey}
# Model:    auto / fast / smart / coding`;
    }

    renderAliases();
  }

  function renderAliases() {
    const container = $('#gw-alias-list');
    if (!container || !state.config) return;
    const models = (typeof getModels === 'function' ? getModels() : []) || [];
    const primaryOptionsHtml = [
      '<option value="">（未指定 · 自动选用首个可用对话模型）</option>',
      ...models.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.displayName || m.modelName)} [${escapeHtml(m.source || m.type || 'chat')}]</option>`)
    ].join('');
    const fallbackOptionsHtml = [
      '<option value="">（不启用备用）</option>',
      ...models.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.displayName || m.modelName)} [${escapeHtml(m.source || m.type || 'chat')}]</option>`)
    ].join('');

    container.innerHTML = (state.config.aliases || []).map((al) => {
      return `
        <div class="card" style="padding:12px 14px; display:flex; flex-direction:column; gap:9px;" data-alias-id="${escapeHtml(al.id)}">
          <div class="row" style="justify-content:space-between; flex-wrap:wrap; gap:8px;">
            <div class="row" style="gap:8px; flex-wrap:wrap; align-items:center;">
              <strong style="font-size:13px;">${escapeHtml(al.label || al.id)}</strong>
              <span style="padding:2px 8px; border-radius:999px; font-size:11px; font-family:monospace; background:rgba(99,102,241,0.14); color:#6366f1;">代号: ${escapeHtml(al.id)}</span>
              <span class="text-xs text-muted">${escapeHtml(al.description || '')}</span>
            </div>
            <div class="row" style="gap:6px;">
              <button type="button" class="btn btn-outline btn-xs gw-btn-copy-alias" data-alias="${escapeHtml(al.id)}" title="复制模型代号，粘贴到 Cursor 等外部软件的模型名输入框">📋 复制代号</button>
              <button type="button" class="btn btn-outline btn-xs gw-btn-test-alias" data-alias="${escapeHtml(al.id)}" title="发送一条真实测试请求验证该代号是否畅通">🧪 测一下</button>
            </div>
          </div>
          <div class="row" style="gap:8px; flex-wrap:wrap; align-items:flex-end;">
            <label class="text-xs" style="flex:1.2; min-width:190px;">① 优先使用（主模型）
              <select class="gw-alias-primary" data-alias="${escapeHtml(al.id)}" style="margin-top:4px; width:100%; font-size:12px;">${primaryOptionsHtml}</select>
            </label>
            <span class="text-muted" style="padding-bottom:7px; font-size:13px;" title="主模型报错或限流时自动切换">➜</span>
            <label class="text-xs" style="flex:1; min-width:170px;">② 报错/限流时自动换（备用 1）
              <select class="gw-alias-fb1" data-alias="${escapeHtml(al.id)}" style="margin-top:4px; width:100%; font-size:12px;">${fallbackOptionsHtml}</select>
            </label>
            <span class="text-muted" style="padding-bottom:7px; font-size:13px;" title="备用 1 也失败时继续切换">➜</span>
            <label class="text-xs" style="flex:1; min-width:170px;">③ 仍失败时再换（备用 2）
              <select class="gw-alias-fb2" data-alias="${escapeHtml(al.id)}" style="margin-top:4px; width:100%; font-size:12px;">${fallbackOptionsHtml}</select>
            </label>
          </div>
          <div class="gw-alias-test-result text-xs" data-test-result="${escapeHtml(al.id)}" style="display:none; padding:6px 9px; border-radius:6px; background:var(--bg-subtle, rgba(127,127,127,0.08));"></div>
        </div>
      `;
    }).join('');

    for (const al of state.config.aliases || []) {
      const card = container.querySelector(`[data-alias-id="${CSS.escape(al.id)}"]`);
      if (!card) continue;
      const pSel = card.querySelector('.gw-alias-primary');
      const f1Sel = card.querySelector('.gw-alias-fb1');
      const f2Sel = card.querySelector('.gw-alias-fb2');
      if (pSel) pSel.value = al.primaryModelId || '';
      if (f1Sel) f1Sel.value = (al.fallbackModelIds || [])[0] || '';
      if (f2Sel) f2Sel.value = (al.fallbackModelIds || [])[1] || '';
    }

    container.querySelectorAll('select').forEach((sel) => {
      sel.addEventListener('change', () => {
        saveConfigFromUi(true).catch((e) => showToast(e.message, 'error'));
      });
    });
    container.querySelectorAll('.gw-btn-copy-alias').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.alias || '';
        copyText(id, `已复制代号 "${id}"，可直接粘贴到外部软件的模型名里`);
      });
    });
    container.querySelectorAll('.gw-btn-test-alias').forEach((btn) => {
      btn.addEventListener('click', () => testAliasRoute(btn.dataset.alias || '', btn));
    });
  }

  async function testAliasRoute(aliasId, btnEl) {
    const resBox = document.querySelector(`[data-test-result="${CSS.escape(aliasId)}"]`);
    if (!state.config?.apiKey) {
      showToast('Gateway API Key 未就绪', 'error');
      return;
    }
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = '⏳ 测试中...';
    }
    if (resBox) {
      resBox.style.display = 'block';
      resBox.style.color = 'var(--text-muted)';
      resBox.textContent = `正在通过 /v1/chat/completions 测试代号 "${aliasId}"...`;
    }
    const started = Date.now();
    try {
      const resp = await fetch('/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${state.config.apiKey}`,
          'X-Client-Name': 'OmniDesk-Console-Test'
        },
        body: JSON.stringify({
          model: aliasId,
          messages: [{ role: 'user', content: '请只回复 OK 两个字母' }],
          max_tokens: 16,
          stream: false
        })
      });
      const resolvedModel = resp.headers.get('x-omnidesk-resolved-model') || '-';
      const fbCount = Number(resp.headers.get('x-omnidesk-fallback-count') || 0);
      const data = await resp.json().catch(() => ({}));
      const ms = Date.now() - started;
      if (!resp.ok) {
        throw new Error(data?.error?.message || `HTTP ${resp.status}`);
      }
      const reply = String(data?.choices?.[0]?.message?.content || '').trim().slice(0, 60);
      if (resBox) {
        resBox.style.color = 'var(--success, #10b981)';
        resBox.textContent = `✅ 连通成功！实际路由模型：${resolvedModel}${fbCount > 0 ? `（触发备用降级 ×${fbCount}）` : ''} · 耗时 ${ms}ms · 回复：「${reply || 'OK'}」`;
      }
      // 仅刷新 KPI 与调用明细，不重绘代号卡片，保留上方测试结果提示
      const [statsRes, logsRes] = await Promise.all([
        fetchJson(`/api/ai/gateway/stats?days=${state.days}`),
        fetchJson('/api/ai/gateway/logs?limit=50')
      ]);
      state.stats = statsRes;
      state.logs = logsRes.logs || [];
      renderStats();
      renderLogs();
    } catch (err) {
      if (resBox) {
        resBox.style.color = 'var(--error, #ef4444)';
        resBox.textContent = `❌ 测试失败：${err.message}`;
      }
    } finally {
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = '🧪 测一下';
      }
    }
  }

  function renderStats() {
    const s = state.stats?.summary;
    const kpiBox = $('#gw-kpi-grid');
    if (!kpiBox) return;
    if (!s) {
      kpiBox.innerHTML = '<div class="text-xs text-muted">暂无统计数据</div>';
      return;
    }
    const successRate = s.totalRequests > 0 ? Math.round((s.successRequests / s.totalRequests) * 100) : 100;
    const cacheRate = s.promptTokens > 0 ? Math.round((s.cachedTokens / s.promptTokens) * 100) : 0;

    kpiBox.innerHTML = `
      <div class="card" style="padding:12px;">
        <div class="text-xs text-muted">近 ${state.days} 天请求总量</div>
        <div style="font-size:22px; font-weight:700; margin:4px 0;">${s.totalRequests}</div>
        <div class="text-xs text-muted">成功率 ${successRate}% · 降级 ${s.fallbackRequests} 次 · 均 TTFT ${s.avgTtftMs}ms</div>
      </div>
      <div class="card" style="padding:12px;">
        <div class="text-xs text-muted">总 Token 消耗</div>
        <div style="font-size:22px; font-weight:700; margin:4px 0;">${formatTokens(s.totalTokens)}</div>
        <div class="text-xs text-muted">输入 ${formatTokens(s.promptTokens)} · 输出 ${formatTokens(s.completionTokens)}</div>
      </div>
      <div class="card" style="padding:12px;">
        <div class="text-xs text-muted">Prompt Cache 命中</div>
        <div style="font-size:22px; font-weight:700; margin:4px 0; color:var(--success, #10b981);">${formatTokens(s.cachedTokens)}</div>
        <div class="text-xs text-muted">命中率 ${cacheRate}% · 节省 ≈ $${s.totalSavedUsd.toFixed(4)}</div>
      </div>
      <div class="card" style="padding:12px;">
        <div class="text-xs text-muted">估算总费用 (USD)</div>
        <div style="font-size:22px; font-weight:700; margin:4px 0;">$${s.totalCostUsd.toFixed(4)}</div>
        <div class="text-xs text-muted">按模型参考单价自动估算</div>
      </div>
    `;

    const byModelBox = $('#gw-model-breakdown');
    if (byModelBox) {
      const rows = state.stats?.byModel || [];
      if (!rows.length) {
        byModelBox.innerHTML = '<div class="text-xs text-muted">还没有经由本地 Gateway 的调用记录，复制上方配置到 Cursor / 脚本即可自动统计。</div>';
      } else {
        byModelBox.innerHTML = rows.map((r) => `
          <div class="row" style="justify-content:space-between; padding:6px 0; border-bottom:1px solid var(--border); font-size:12px;">
            <span class="fw-600">${escapeHtml(r.modelName)}</span>
            <span class="text-muted">${r.requests} 次 · ${formatTokens(r.totalTokens)} tok (缓存 ${formatTokens(r.cachedTokens)}) · 均 ${Math.round(r.avgTtftMs || 0)}ms · $${Number(r.costUsd || 0).toFixed(4)}</span>
          </div>
        `).join('');
      }
    }
  }

  function renderLogs() {
    const box = $('#gw-logs-list');
    if (!box) return;
    if (!state.logs.length) {
      box.innerHTML = '<div class="text-xs text-muted" style="padding:10px 0;">暂无 Trace 流水记录。</div>';
      return;
    }
    box.innerHTML = state.logs.map((log) => {
      const ok = Number(log.status_code) >= 200 && Number(log.status_code) < 400;
      const statusBadge = `<span style="padding:1px 6px; border-radius:4px; font-size:11px; background:${ok ? 'rgba(16,185,129,0.15)' : 'rgba(239,68,68,0.15)'}; color:${ok ? '#10b981' : '#ef4444'};">${log.status_code}</span>`;
      const fbBadge = Number(log.fallback_count) > 0
        ? `<span style="padding:1px 5px; border-radius:4px; font-size:11px; background:rgba(245,158,11,0.15); color:#f59e0b; margin-left:4px;">降级×${log.fallback_count}</span>`
        : '';
      return `
        <details style="border:1px solid var(--border); border-radius:8px; padding:8px 10px; margin-bottom:6px; font-size:12px;">
          <summary style="cursor:pointer; display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
            <span>
              ${statusBadge}${fbBadge}
              <strong style="margin-left:6px;">${escapeHtml(log.requested_model || '-')}</strong>
              <span class="text-muted">→ ${escapeHtml(log.resolved_model_name || '-')}</span>
              <span class="text-muted" style="margin-left:6px;">[${escapeHtml(log.client_app || 'unknown')}]</span>
            </span>
            <span class="text-muted">
              TTFT ${log.ttft_ms || 0}ms · ${formatTokens(log.total_tokens)} tok${log.cached_tokens ? ` (缓存 ${formatTokens(log.cached_tokens)})` : ''} · $${Number(log.estimated_cost_usd || 0).toFixed(5)} · ${formatTime(log.created_at)}
            </span>
          </summary>
          <div style="margin-top:8px; padding-top:8px; border-top:1px dashed var(--border); display:flex; flex-direction:column; gap:6px;">
            <div class="text-xs text-muted">Trace ID: <code>${escapeHtml(log.trace_id)}</code> · 规则: <code>${escapeHtml(log.route_rule)}</code> · 总耗时: ${log.duration_ms}ms · ${log.stream ? '流式 SSE' : '非流式'}</div>
            ${log.error_text ? `<div class="text-xs" style="color:var(--error);">错误：${escapeHtml(log.error_text)}</div>` : ''}
            ${log.request_preview ? `<div class="text-xs"><strong>请求摘要：</strong><pre style="white-space:pre-wrap; margin:4px 0 0; opacity:0.85;">${escapeHtml(log.request_preview)}</pre></div>` : ''}
            ${log.response_preview ? `<div class="text-xs"><strong>响应摘要：</strong><pre style="white-space:pre-wrap; margin:4px 0 0; opacity:0.85;">${escapeHtml(log.response_preview)}</pre></div>` : ''}
          </div>
        </details>
      `;
    }).join('');
  }

  async function loadFeishuStatus() {
    try {
      const data = await fetchJson('/api/ai/channels/feishu');
      const cfg = data.configForClient || {};
      if ($('#feishu-enabled')) $('#feishu-enabled').checked = Boolean(cfg.enabled);
      if ($('#feishu-push-approvals')) $('#feishu-push-approvals').checked = cfg.pushApprovals !== false;
      if ($('#feishu-push-reminders')) $('#feishu-push-reminders').checked = cfg.pushReminders !== false;
      if ($('#feishu-app-id')) $('#feishu-app-id').value = cfg.appId || '';
      if ($('#feishu-app-secret')) $('#feishu-app-secret').placeholder = cfg.hasAppSecret ? '已保存（留空不修改）' : '填入飞书 App Secret';
      if ($('#feishu-receive-id')) $('#feishu-receive-id').value = cfg.defaultReceiveId || '';
      if ($('#feishu-receive-type')) $('#feishu-receive-type').value = cfg.defaultReceiveIdType || 'chat_id';

      const badge = $('#feishu-status-badge');
      if (badge) {
        const map = { connected: '🟢 长连接在线', sdk_missing: '🟡 需安装 @larksuiteoapi/node-sdk', error: '🔴 连接失败', disconnected: '⚪ 未连接' };
        badge.textContent = map[data.status] || data.status;
      }
      const errBox = $('#feishu-error-banner');
      if (errBox) {
        if (data.lastError) {
          errBox.style.display = 'block';
          errBox.textContent = `提示：${data.lastError}`;
        } else {
          errBox.style.display = 'none';
        }
      }
    } catch (_) {}
  }

  async function loadAll() {
    try {
      const [cfgRes, statsRes, logsRes] = await Promise.all([
        fetchJson('/api/ai/gateway/config'),
        fetchJson(`/api/ai/gateway/stats?days=${state.days}`),
        fetchJson('/api/ai/gateway/logs?limit=50')
      ]);
      state.config = cfgRes.config;
      state.baseUrl = cfgRes.baseUrl || `${location.origin}/v1`;
      state.stats = statsRes;
      state.logs = logsRes.logs || [];
      renderConfig();
      renderStats();
      renderLogs();
      await loadFeishuStatus();
    } catch (err) {
      showToast(`加载 AI Gateway 数据失败: ${err.message}`, 'error');
    }
  }

  async function saveConfigFromUi(silent = false) {
    if (!state.config) return;
    const container = $('#gw-alias-list');
    const aliases = (state.config.aliases || []).map((al) => {
      const card = container?.querySelector(`[data-alias-id="${CSS.escape(al.id)}"]`);
      const primaryModelId = card?.querySelector('.gw-alias-primary')?.value || '';
      const fb1 = card?.querySelector('.gw-alias-fb1')?.value || '';
      const fb2 = card?.querySelector('.gw-alias-fb2')?.value || '';
      return {
        ...al,
        primaryModelId,
        fallbackModelIds: [fb1, fb2].filter(Boolean)
      };
    });
    const payload = {
      enabled: Boolean($('#gw-enabled')?.checked),
      requireAuth: Boolean($('#gw-require-auth')?.checked),
      aliases
    };
    const res = await fetchJson('/api/ai/gateway/config', {
      method: 'PUT',
      body: JSON.stringify(payload)
    });
    state.config = res.config;
    if (!silent) renderConfig();
    showToast(silent ? '已自动保存模型代号配置' : 'AI Gateway 路由与配置已保存');
  }

  function bindEvents() {
    $('#btn-gw-refresh')?.addEventListener('click', () => loadAll());
    $('#btn-gw-copy-url')?.addEventListener('click', () => copyText($('#gw-base-url')?.value, '已复制 Gateway Base URL'));
    $('#btn-gw-copy-key')?.addEventListener('click', () => copyText(state.config?.apiKey, '已复制 Gateway API Key'));
    $('#btn-gw-toggle-key')?.addEventListener('click', () => {
      state.keyVisible = !state.keyVisible;
      renderConfig();
    });
    $('#btn-gw-rotate-key')?.addEventListener('click', async () => {
      if (!confirm('轮换后旧的 sk-omni-... Key 将立即失效，确定重新生成？')) return;
      const res = await fetchJson('/api/ai/gateway/rotate-key', { method: 'POST', body: '{}' });
      state.config = res.config;
      state.keyVisible = true;
      renderConfig();
      showToast('已生成新的 Gateway API Key');
    });
    $('#btn-gw-save')?.addEventListener('click', () => saveConfigFromUi().catch((e) => showToast(e.message, 'error')));
    $('#gw-days-select')?.addEventListener('change', (e) => {
      state.days = Number(e.target.value) || 7;
      loadAll();
    });
    $('#btn-gw-clear-logs')?.addEventListener('click', async () => {
      if (!confirm('确定清空所有本地 AI Gateway Trace 日志与账单记录？')) return;
      await fetchJson('/api/ai/gateway/logs', { method: 'DELETE' });
      await loadAll();
      showToast('已清空 Gateway Trace 记录');
    });
    $('#btn-feishu-save')?.addEventListener('click', async () => {
      try {
        const res = await fetchJson('/api/ai/channels/feishu', {
          method: 'PUT',
          body: JSON.stringify({
            enabled: Boolean($('#feishu-enabled')?.checked),
            pushApprovals: Boolean($('#feishu-push-approvals')?.checked),
            pushReminders: Boolean($('#feishu-push-reminders')?.checked),
            appId: $('#feishu-app-id')?.value?.trim() || '',
            appSecret: $('#feishu-app-secret')?.value?.trim() || '',
            defaultReceiveId: $('#feishu-receive-id')?.value?.trim() || '',
            defaultReceiveIdType: $('#feishu-receive-type')?.value || 'chat_id'
          })
        });
        if ($('#feishu-app-secret')) $('#feishu-app-secret').value = '';
        await loadFeishuStatus();
        showToast(res.status === 'connected' ? '飞书长连接机器人已上线' : '飞书配置已保存');
      } catch (err) {
        showToast(`保存飞书配置失败: ${err.message}`, 'error');
      }
    });
    $('#btn-feishu-test')?.addEventListener('click', async () => {
      try {
        await fetchJson('/api/ai/channels/feishu/test', { method: 'POST', body: '{}' });
        showToast('已发送测试消息到飞书');
      } catch (err) {
        showToast(`发送失败: ${err.message}`, 'error');
      }
    });
  }

  bindEvents();
  return { loadAll, loadFeishuStatus };
}
