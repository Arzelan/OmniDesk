/**
 * OmniDesk 2.0 提示词管理模块（分类、搜索、变量提取、版本历史、一键发送到对话）
 */

import { $, escapeHtml, fetchJson, showToast, formatTime } from './api.js';

export function createPromptsModule({ onUseInChat }) {
  let prompts = [];
  let editingId = null;

  async function loadPrompts() {
    const search = $('#prompt-search')?.value?.trim() || '';
    const category = $('#prompt-category-filter')?.value || 'all';
    const qs = new URLSearchParams();
    if (search) qs.set('search', search);
    if (category && category !== 'all') qs.set('category', category);

    const data = await fetchJson(`/api/ai/prompts?${qs.toString()}`);
    prompts = data.prompts || [];
    renderCategoryOptions();
    renderPromptList();
    return prompts;
  }

  function getCachedPrompts() {
    return prompts;
  }

  function renderCategoryOptions() {
    const sel = $('#prompt-category-filter');
    if (!sel) return;
    const cur = sel.value || 'all';
    const cats = [...new Set(prompts.map((p) => p.category || '通用'))];
    const existing = Array.from(sel.options).map((o) => o.value);
    for (const c of cats) {
      if (!existing.includes(c)) {
        const opt = document.createElement('option');
        opt.value = c;
        opt.textContent = c;
        sel.appendChild(opt);
      }
    }
    sel.value = cur;
  }

  function renderPromptList() {
    const grid = $('#prompts-grid');
    if (!grid) return;
    if (!prompts.length) {
      grid.innerHTML = '<div class="text-muted text-xs" style="padding:16px;">暂无匹配的提示词，点击右上角「+ 新建提示词」创建。</div>';
      return;
    }

    grid.innerHTML = prompts
      .map((p) => {
        const varsHtml = (p.variables || [])
          .map((v) => `<span class="prompt-var-pill mono">{{${escapeHtml(v)}}}</span>`)
          .join('');
        const slashHtml = p.slashCommand
          ? `<span class="prompt-slash-pill mono">/${escapeHtml(p.slashCommand)}</span>`
          : '';
        const verCount = Array.isArray(p.versions) ? p.versions.length : 0;

        return `
          <div class="prompt-card" data-id="${escapeHtml(p.id)}">
            <div class="prompt-card-head">
              <div style="min-width:0;">
                <div class="prompt-card-title">${escapeHtml(p.title)}</div>
                <div class="row" style="gap:6px; margin-top:4px; flex-wrap:wrap;">
                  <span class="slot-key">${escapeHtml(p.category || '通用')}</span>
                  ${slashHtml}
                  ${verCount ? `<span class="text-xs text-muted">${verCount} 个历史版本</span>` : ''}
                </div>
              </div>
              <div class="row" style="gap:4px; flex-shrink:0;">
                <button type="button" class="btn btn-primary btn-xs" data-act="use" data-id="${escapeHtml(p.id)}">发送到对话</button>
                <button type="button" class="btn btn-outline btn-xs" data-act="edit" data-id="${escapeHtml(p.id)}">编辑</button>
                <button type="button" class="btn btn-outline btn-xs" data-act="del" data-id="${escapeHtml(p.id)}" style="color:var(--error);">删</button>
              </div>
            </div>
            ${p.description ? `<div class="text-xs text-muted">${escapeHtml(p.description)}</div>` : ''}
            <pre class="prompt-preview mono">${escapeHtml(p.content)}</pre>
            ${varsHtml ? `<div class="row" style="gap:4px; flex-wrap:wrap;">${varsHtml}</div>` : ''}
          </div>
        `;
      })
      .join('');
  }

  function openEditor(prompt = null) {
    editingId = prompt ? prompt.id : null;
    $('#prompt-editor-title').textContent = prompt ? '编辑提示词' : '新建提示词';
    $('#pf-title').value = prompt?.title || '';
    $('#pf-slash').value = prompt?.slashCommand || '';
    $('#pf-category').value = prompt?.category || '通用';
    $('#pf-tags').value = Array.isArray(prompt?.tags) ? prompt.tags.join(', ') : '';
    $('#pf-desc').value = prompt?.description || '';
    $('#pf-content').value = prompt?.content || '';

    const verBox = $('#pf-versions-box');
    const verList = $('#pf-versions-list');
    if (prompt && Array.isArray(prompt.versions) && prompt.versions.length > 0) {
      verBox.classList.remove('hidden');
      verList.innerHTML = prompt.versions
        .map(
          (v, i) => `
          <div class="ai-roadmap-item" style="font-size:12px;">
            <div style="min-width:0; flex:1;">
              <div class="text-muted">${formatTime(v.savedAt)} · ${escapeHtml(v.note || '历史版本')}</div>
              <div class="truncate mono">${escapeHtml(v.content)}</div>
            </div>
            <button type="button" class="btn btn-outline btn-xs" data-restore-idx="${i}">恢复此版</button>
          </div>`
        )
        .join('');
    } else {
      verBox.classList.add('hidden');
      verList.innerHTML = '';
    }

    $('#prompt-editor-card').classList.remove('hidden');
    $('#pf-title').focus();
  }

  function closeEditor() {
    editingId = null;
    $('#prompt-editor-card').classList.add('hidden');
  }

  async function saveEditor() {
    const payload = {
      title: $('#pf-title').value.trim(),
      slashCommand: $('#pf-slash').value.trim(),
      category: $('#pf-category').value.trim() || '通用',
      tags: $('#pf-tags').value.trim(),
      description: $('#pf-desc').value.trim(),
      content: $('#pf-content').value
    };
    try {
      if (editingId) {
        await fetchJson(`/api/ai/prompts/${encodeURIComponent(editingId)}`, {
          method: 'PUT',
          body: JSON.stringify(payload)
        });
        showToast('提示词已更新（旧版已自动快照）');
      } else {
        await fetchJson('/api/ai/prompts', {
          method: 'POST',
          body: JSON.stringify(payload)
        });
        showToast('提示词已创建');
      }
      closeEditor();
      await loadPrompts();
    } catch (err) {
      showToast(err.message);
    }
  }

  function bindEvents() {
    $('#btn-new-prompt')?.addEventListener('click', () => openEditor(null));
    $('#btn-cancel-prompt')?.addEventListener('click', closeEditor);
    $('#btn-save-prompt')?.addEventListener('click', saveEditor);
    $('#prompt-search')?.addEventListener('input', () => loadPrompts());
    $('#prompt-category-filter')?.addEventListener('change', () => loadPrompts());

    $('#prompts-grid')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      const id = btn.dataset.id;
      const act = btn.dataset.act;
      const target = prompts.find((p) => p.id === id);
      if (!target) return;

      if (act === 'use') {
        onUseInChat?.(target);
      } else if (act === 'edit') {
        openEditor(target);
      } else if (act === 'del') {
        if (!confirm(`确定删除提示词「${target.title}」吗？`)) return;
        try {
          await fetchJson(`/api/ai/prompts/${encodeURIComponent(id)}`, { method: 'DELETE' });
          showToast('已删除');
          await loadPrompts();
        } catch (err) {
          showToast(err.message);
        }
      }
    });

    $('#pf-versions-list')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-restore-idx]');
      if (!btn || !editingId) return;
      const target = prompts.find((p) => p.id === editingId);
      const ver = target?.versions?.[Number(btn.dataset.restoreIdx)];
      if (ver) {
        $('#pf-content').value = ver.content;
        showToast('已填充历史版本内容，点击保存即可生效');
      }
    });
  }

  bindEvents();

  return {
    loadPrompts,
    getCachedPrompts
  };
}
