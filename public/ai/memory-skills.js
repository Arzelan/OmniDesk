/**
 * OmniDesk 2.0 记忆与 Skill 管理前端模块
 * - 双轨记忆：小助手 MEMORY.md 编辑、全局 USER.md 编辑、每日日志查看与追加、AI 记忆草案审核、FTS5 全文检索
 * - Skill 库：SKILL.md 渐进式披露列表、草案一键批准、在线编辑新建、.curator_ledger.jsonl 审计账本一键回滚
 */

import { $, escapeHtml, fetchJson, showToast, formatTime } from './api.js';

export function createMemorySkillsModule({ getAgents }) {
  let currentAgentId = 'default';
  let skills = [];
  let ledger = [];
  let editingSkillSlug = '';

  async function loadAll() {
    syncAgentSelect();
    await Promise.all([loadAgentMemory(), loadUserMd(), loadSkills()]);
  }

  function syncAgentSelect() {
    const sel = $('#mem-agent-select');
    if (!sel) return;
    const agents = typeof getAgents === 'function' ? getAgents() : [];
    sel.innerHTML = agents.length
      ? agents
          .map((a) => `<option value="${escapeHtml(a.id)}"${a.id === currentAgentId ? ' selected' : ''}>${escapeHtml(a.avatar || '🤖')} ${escapeHtml(a.name)}</option>`)
          .join('')
      : '<option value="default">✨ 默认全能助手</option>';
  }

  async function loadUserMd() {
    const editor = $('#user-md-editor');
    if (!editor) return;
    try {
      const data = await fetchJson('/api/ai/user-profile');
      editor.value = data.content || '';
    } catch (_) {}
  }

  async function loadAgentMemory() {
    try {
      const data = await fetchJson(`/api/ai/memory/${encodeURIComponent(currentAgentId)}`);
      const mdEl = $('#agent-memory-md-editor');
      if (mdEl) mdEl.value = data.longTermMd || '';

      // 渲染记忆草案审核队列
      const draftBox = $('#mem-drafts-box');
      const draftList = $('#mem-drafts-list');
      const drafts = data.drafts || [];
      if (draftBox && draftList) {
        draftBox.classList.toggle('hidden', drafts.length === 0);
        draftList.innerHTML = drafts
          .map(
            (d) => `
            <div class="slot-item" style="gap:6px;">
              <div class="slot-item-head">
                <span class="text-xs text-muted">${formatTime(d.createdAt)} · 来源：${escapeHtml(d.source || 'AI')}</span>
                <div class="row" style="gap:4px;">
                  <button type="button" class="btn btn-primary btn-xs" data-mem-approve="${escapeHtml(d.id)}">✅ 批准合并</button>
                  <button type="button" class="btn btn-outline btn-xs" data-mem-reject="${escapeHtml(d.id)}" style="color:var(--error);">丢弃</button>
                </div>
              </div>
              <div style="font-size:13px; white-space:pre-wrap;">${escapeHtml(d.content)}</div>
              ${d.reason ? `<div class="text-xs text-muted">理由：${escapeHtml(d.reason)}</div>` : ''}
            </div>`
          )
          .join('');
      }

      // 渲染近期每日日志
      const dailyEl = $('#mem-daily-list');
      const logs = data.dailyLogs || [];
      if (dailyEl) {
        dailyEl.innerHTML = logs.length
          ? logs
              .map(
                (l) => `
                <details class="msg-tool-card">
                  <summary>📅 ${escapeHtml(l.date)}（${l.size} 字）</summary>
                  <pre class="msg-tool-pre mono">${escapeHtml(l.content)}</pre>
                </details>`
              )
              .join('')
          : '<div class="text-xs text-muted">暂无每日工作日志，可在上方追加或由小助手在对话中自动记录。</div>';
      }
    } catch (err) {
      showToast(`加载记忆失败: ${err.message}`);
    }
  }

  async function runMemorySearch() {
    const q = $('#mem-search-input')?.value?.trim() || '';
    const resEl = $('#mem-search-results');
    if (!resEl) return;
    if (!q) {
      resEl.classList.add('hidden');
      resEl.innerHTML = '';
      return;
    }
    try {
      const data = await fetchJson(`/api/ai/memory/search?q=${encodeURIComponent(q)}&agentId=${encodeURIComponent(currentAgentId)}`);
      const items = data.items || [];
      resEl.classList.remove('hidden');
      resEl.innerHTML = items.length
        ? items
            .map(
              (it) => `
              <div class="slot-item" style="gap:4px;">
                <div class="slot-item-head">
                  <strong style="font-size:12px;">${escapeHtml(it.title)}</strong>
                  <span class="slot-key mono">${escapeHtml(it.sourceType)}</span>
                </div>
                <div class="text-xs text-muted" style="white-space:pre-wrap;">${escapeHtml(it.snippet)}</div>
              </div>`
            )
            .join('')
        : '<div class="text-xs text-muted">未检索到匹配的记忆片段</div>';
    } catch (err) {
      showToast(err.message);
    }
  }

  /* ==================== Skill 管理与审计回滚 ==================== */
  async function loadSkills() {
    try {
      const [skData, ledData] = await Promise.all([
        fetchJson('/api/ai/skills'),
        fetchJson('/api/ai/skills/ledger')
      ]);
      skills = skData.skills || [];
      ledger = ledData.ledger || [];
      renderSkillsList();
      renderSkillLedger();
    } catch (err) {
      showToast(`加载 Skill 失败: ${err.message}`);
    }
  }

  function renderSkillsList() {
    const grid = $('#skills-grid');
    if (!grid) return;
    if (!skills.length) {
      grid.innerHTML = '<div class="text-xs text-muted">暂无 Skill，点击「+ 新建 Skill」创建。</div>';
      return;
    }

    grid.innerHTML = skills
      .map((s) => {
        const isDraft = s.status === 'draft';
        return `
          <div class="prompt-card" style="${isDraft ? 'border-color:var(--warning);' : ''}">
            <div class="prompt-card-head">
              <div style="min-width:0;">
                <div class="prompt-card-title">${escapeHtml(s.name)}</div>
                <div class="row" style="gap:6px; margin-top:4px; flex-wrap:wrap;">
                  <span class="prompt-slash-pill mono">${escapeHtml(s.slug)}</span>
                  <span class="slot-key" style="${isDraft ? 'color:var(--warning);' : 'color:var(--success);'}">${isDraft ? '⏳ 草案待审' : '✅ 已生效'}</span>
                  <span class="slot-key">${escapeHtml(s.scope)}</span>
                </div>
              </div>
              <div class="row" style="gap:4px; flex-shrink:0;">
                ${isDraft ? `<button type="button" class="btn btn-primary btn-xs" data-sk-act="approve" data-slug="${escapeHtml(s.slug)}">批准生效</button>` : ''}
                <button type="button" class="btn btn-outline btn-xs" data-sk-act="edit" data-slug="${escapeHtml(s.slug)}">编辑</button>
                <button type="button" class="btn btn-outline btn-xs" data-sk-act="del" data-slug="${escapeHtml(s.slug)}" style="color:var(--error);">删</button>
              </div>
            </div>
            <div class="text-xs text-muted">${escapeHtml(s.description || '')}</div>
            <pre class="prompt-preview mono">${escapeHtml(s.body || '')}</pre>
          </div>
        `;
      })
      .join('');
  }

  function renderSkillLedger() {
    const box = $('#skills-ledger-list');
    if (!box) return;
    if (!ledger.length) {
      box.innerHTML = '<div class="text-xs text-muted">暂无 Skill 变更审计记录</div>';
      return;
    }
    box.innerHTML = ledger
      .slice(0, 15)
      .map(
        (e) => `
        <div class="snap-row">
          <div style="min-width:0; flex:1;">
            <span class="mono fw-600">${escapeHtml(e.slug)}</span>
            <span class="slot-key">${escapeHtml(e.action)}</span>
            <span class="text-muted">${escapeHtml(e.reason || '')} · ${formatTime(e.ts)}</span>
          </div>
          ${e.prevContent ? `<button type="button" class="btn btn-outline btn-xs" data-sk-rollback="${escapeHtml(e.entryId)}" style="padding:1px 6px; font-size:11px;">↩ 回滚</button>` : ''}
        </div>`
      )
      .join('');
  }

  function openSkillEditor(skill = null) {
    editingSkillSlug = skill ? skill.slug : '';
    $('#sk-f-slug').value = skill?.slug || '';
    $('#sk-f-slug').disabled = Boolean(skill);
    $('#sk-f-name').value = skill?.name || '';
    $('#sk-f-desc').value = skill?.description || '';
    $('#sk-f-scope').value = skill?.scope || 'global';
    $('#sk-f-body').value = skill?.body || '';
    $('#skill-editor-card')?.classList.remove('hidden');
  }

  function bindEvents() {
    $('#mem-agent-select')?.addEventListener('change', (e) => {
      currentAgentId = e.target.value || 'default';
      loadAgentMemory();
    });

    $('#btn-save-agent-memory')?.addEventListener('click', async () => {
      try {
        await fetchJson(`/api/ai/memory/${encodeURIComponent(currentAgentId)}/long-term`, {
          method: 'PUT',
          body: JSON.stringify({ content: $('#agent-memory-md-editor')?.value || '' })
        });
        showToast('小助手 MEMORY.md 已保存并同步 FTS5 索引');
      } catch (err) {
        showToast(err.message);
      }
    });

    $('#btn-append-daily')?.addEventListener('click', async () => {
      const txt = window.prompt('输入要记录到今日工作日志的内容：', '');
      if (!txt || !txt.trim()) return;
      try {
        await fetchJson(`/api/ai/memory/${encodeURIComponent(currentAgentId)}/daily`, {
          method: 'POST',
          body: JSON.stringify({ content: txt.trim() })
        });
        showToast('已写入今日日志并同步 FTS5');
        await loadAgentMemory();
      } catch (err) {
        showToast(err.message);
      }
    });

    $('#btn-mem-search')?.addEventListener('click', runMemorySearch);
    $('#mem-search-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') runMemorySearch();
    });

    $('#btn-mem-reindex')?.addEventListener('click', async () => {
      const res = await fetchJson('/api/ai/memory/reindex', { method: 'POST' });
      showToast(`已重建 FTS5 索引（共 ${res.indexedDocs} 篇记忆文档）`);
    });

    $('#mem-drafts-list')?.addEventListener('click', async (e) => {
      const ap = e.target.closest('[data-mem-approve]');
      if (ap) {
        await fetchJson(`/api/ai/memory/${encodeURIComponent(currentAgentId)}/drafts/${encodeURIComponent(ap.dataset.memApprove)}/approve`, { method: 'POST' });
        showToast('已批准并合并写入 MEMORY.md');
        await loadAgentMemory();
        return;
      }
      const rj = e.target.closest('[data-mem-reject]');
      if (rj) {
        await fetchJson(`/api/ai/memory/${encodeURIComponent(currentAgentId)}/drafts/${encodeURIComponent(rj.dataset.memReject)}`, { method: 'DELETE' });
        showToast('已丢弃该记忆草案');
        await loadAgentMemory();
      }
    });

    $('#btn-new-skill')?.addEventListener('click', () => openSkillEditor(null));
    $('#btn-cancel-skill')?.addEventListener('click', () => $('#skill-editor-card')?.classList.add('hidden'));
    $('#btn-save-skill')?.addEventListener('click', async () => {
      const payload = {
        slug: editingSkillSlug || $('#sk-f-slug')?.value?.trim(),
        name: $('#sk-f-name')?.value?.trim(),
        description: $('#sk-f-desc')?.value?.trim(),
        scope: $('#sk-f-scope')?.value?.trim() || 'global',
        status: 'active',
        body: $('#sk-f-body')?.value || ''
      };
      try {
        await fetchJson('/api/ai/skills', { method: 'POST', body: JSON.stringify(payload) });
        $('#skill-editor-card')?.classList.add('hidden');
        showToast('Skill 已保存并记入审计账本');
        await loadSkills();
      } catch (err) {
        showToast(err.message);
      }
    });

    $('#skills-grid')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-sk-act]');
      if (!btn) return;
      const act = btn.dataset.skAct;
      const slug = btn.dataset.slug;
      const target = skills.find((s) => s.slug === slug);
      if (act === 'edit' && target) {
        openSkillEditor(target);
      } else if (act === 'approve') {
        await fetchJson(`/api/ai/skills/${encodeURIComponent(slug)}/approve`, { method: 'POST' });
        showToast(`Skill [${slug}] 已批准生效`);
        await loadSkills();
      } else if (act === 'del') {
        if (!confirm(`确定删除 Skill [${slug}] 吗？`)) return;
        await fetchJson(`/api/ai/skills/${encodeURIComponent(slug)}`, { method: 'DELETE' });
        showToast('Skill 已删除');
        await loadSkills();
      }
    });

    $('#skills-ledger-list')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-sk-rollback]');
      if (!btn) return;
      if (!confirm('确定回滚该 Skill 到此次变更前的版本吗？')) return;
      try {
        await fetchJson(`/api/ai/skills/rollback/${encodeURIComponent(btn.dataset.skRollback)}`, { method: 'POST' });
        showToast('Skill 已成功回滚');
        await loadSkills();
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  bindEvents();

  return {
    loadAll
  };
}
