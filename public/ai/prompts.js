/**
 * OmniDesk 2.0 常用提示词管理模块
 * - 顶部一键分类药丸 + 实时搜索（缓存全量提示词，确保聊天区 / 快捷呼出不受筛选影响）
 * - 渐进式披露编辑器：首屏仅展示名称、分类、正文与一键插入填空项，斜杠指令/标签/版本历史折叠收纳
 * - 卡片极简易读，支持一键使用、一键复制、编辑与删除
 */

import { $, escapeHtml, fetchJson, showToast, formatTime } from './api.js';

export function createPromptsModule({ onUseInChat }) {
  let allPrompts = [];
  let activeCategory = 'all';
  let editingId = null;

  async function loadPrompts() {
    const data = await fetchJson('/api/ai/prompts');
    allPrompts = Array.isArray(data.prompts) ? data.prompts : [];
    renderCategoryPills();
    renderPromptList();
    return allPrompts;
  }

  function getCachedPrompts() {
    return allPrompts;
  }

  function getFilteredPrompts() {
    const q = ($('#prompt-search')?.value || '').trim().toLowerCase();
    return allPrompts.filter((p) => {
      if (activeCategory !== 'all' && (p.category || '通用') !== activeCategory) {
        return false;
      }
      if (!q) return true;
      return (
        String(p.title || '').toLowerCase().includes(q) ||
        String(p.slashCommand || '').toLowerCase().includes(q) ||
        String(p.description || '').toLowerCase().includes(q) ||
        String(p.content || '').toLowerCase().includes(q) ||
        (Array.isArray(p.tags) && p.tags.some((t) => String(t).toLowerCase().includes(q)))
      );
    });
  }

  function renderCategoryPills() {
    const wrap = $('#prompt-category-pills');
    if (!wrap) return;
    const counts = new Map();
    for (const p of allPrompts) {
      const cat = p.category || '通用';
      counts.set(cat, (counts.get(cat) || 0) + 1);
    }
    if (activeCategory !== 'all' && !counts.has(activeCategory)) {
      activeCategory = 'all';
    }
    const items = [
      { key: 'all', label: '全部', count: allPrompts.length },
      ...Array.from(counts.entries()).map(([cat, count]) => ({ key: cat, label: cat, count }))
    ];
    wrap.innerHTML = items
      .map(
        (it) =>
          `<button type="button" class="prompt-cat-pill" data-prompt-cat="${escapeHtml(it.key)}" data-active="${String(activeCategory === it.key)}">${escapeHtml(it.label)} <span class="prompt-cat-cnt">${it.count}</span></button>`
      )
      .join('');
  }

  function renderPromptList() {
    const grid = $('#prompts-grid');
    if (!grid) return;
    const list = getFilteredPrompts();
    if (!list.length) {
      grid.innerHTML = '<div class="text-muted text-xs" style="padding:20px; text-align:center;">暂无匹配的提示词，点击右上角「+ 新建提示词」即可添加常用模板。</div>';
      return;
    }

    grid.innerHTML = list
      .map((p) => {
        const varCount = Array.isArray(p.variables) ? p.variables.length : 0;
        const slashHtml = p.slashCommand
          ? `<span class="prompt-slash-pill mono">/${escapeHtml(p.slashCommand)}</span>`
          : '';
        const fillHintHtml = varCount
          ? `<span class="prompt-fill-badge">需填 ${varCount} 项</span>`
          : '';
        const summaryLine = p.description
          ? `<div class="prompt-card-desc">${escapeHtml(p.description)}</div>`
          : '';

        return `
          <div class="prompt-card" data-id="${escapeHtml(p.id)}">
            <div class="prompt-card-head">
              <div style="min-width:0; flex:1;">
                <div class="prompt-card-title">${escapeHtml(p.title)}</div>
                <div class="row" style="gap:6px; margin-top:4px; flex-wrap:wrap; align-items:center;">
                  <span class="slot-key">${escapeHtml(p.category || '通用')}</span>
                  ${slashHtml}
                  ${fillHintHtml}
                </div>
              </div>
              <div class="row" style="gap:4px; flex-shrink:0;">
                <button type="button" class="btn btn-primary btn-xs" data-act="use" data-id="${escapeHtml(p.id)}">✨ 使用</button>
                <button type="button" class="btn btn-outline btn-xs" data-act="copy" data-id="${escapeHtml(p.id)}" title="复制提示词正文">复制</button>
                <button type="button" class="btn btn-outline btn-xs" data-act="edit" data-id="${escapeHtml(p.id)}">编辑</button>
                <button type="button" class="btn btn-outline btn-xs" data-act="del" data-id="${escapeHtml(p.id)}" style="color:var(--error);">删</button>
              </div>
            </div>
            ${summaryLine}
            <div class="prompt-preview-clean">${escapeHtml(p.content)}</div>
          </div>
        `;
      })
      .join('');
  }

  function insertTextAtCursor(textarea, snippet) {
    if (!textarea) return;
    const start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : textarea.value.length;
    const end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : textarea.value.length;
    const val = textarea.value;
    textarea.value = val.slice(0, start) + snippet + val.slice(end);
    const nextPos = start + snippet.length;
    textarea.focus();
    textarea.setSelectionRange(nextPos, nextPos);
  }

  function openEditor(prompt = null) {
    editingId = prompt ? prompt.id : null;
    $('#prompt-editor-title').textContent = prompt ? '编辑提示词' : '新建提示词';
    $('#pf-title').value = prompt?.title || '';
    $('#pf-slash').value = prompt?.slashCommand || '';
    $('#pf-category').value = prompt?.category || (activeCategory !== 'all' ? activeCategory : '通用');
    $('#pf-tags').value = Array.isArray(prompt?.tags) ? prompt.tags.join(', ') : '';
    $('#pf-desc').value = prompt?.description || '';
    $('#pf-content').value = prompt?.content || '';

    const advBox = $('#pf-advanced-box');
    const advSummary = $('#pf-advanced-summary');
    const verBox = $('#pf-versions-box');
    const verList = $('#pf-versions-list');
    const verCount = Array.isArray(prompt?.versions) ? prompt.versions.length : 0;

    if (advBox) advBox.open = false;
    if (advSummary) {
      const extras = [];
      if (prompt?.slashCommand) extras.push(`/${prompt.slashCommand}`);
      if (verCount) extras.push(`${verCount} 条历史记录`);
      advSummary.textContent = extras.length
        ? `更多设置（已配置：${extras.join(' · ')}）`
        : '更多设置（可选：快捷指令、说明、标签、历史版本）';
    }

    if (prompt && verCount > 0) {
      verBox?.classList.remove('hidden');
      verList.innerHTML = prompt.versions
        .map(
          (v, i) => `
          <div class="ai-roadmap-item" style="font-size:12px;">
            <div style="min-width:0; flex:1;">
              <div class="text-muted">${formatTime(v.savedAt)} · ${escapeHtml(v.note || '历史版本')}</div>
              <div class="truncate">${escapeHtml(v.content)}</div>
            </div>
            <button type="button" class="btn btn-outline btn-xs" data-restore-idx="${i}">恢复此版</button>
          </div>`
        )
        .join('');
    } else {
      verBox?.classList.add('hidden');
      if (verList) verList.innerHTML = '';
    }

    $('#prompt-editor-card')?.classList.remove('hidden');
    $('#pf-title')?.focus();
  }

  function closeEditor() {
    editingId = null;
    $('#prompt-editor-card')?.classList.add('hidden');
  }

  async function saveEditor() {
    const title = ($('#pf-title')?.value || '').trim();
    const content = $('#pf-content')?.value || '';
    if (!title) {
      showToast('请先填写提示词名称');
      $('#pf-title')?.focus();
      return;
    }
    if (!content.trim()) {
      showToast('请先填写提示词内容');
      $('#pf-content')?.focus();
      return;
    }

    const payload = {
      title,
      slashCommand: ($('#pf-slash')?.value || '').trim(),
      category: ($('#pf-category')?.value || '').trim() || '通用',
      tags: ($('#pf-tags')?.value || '').trim(),
      description: ($('#pf-desc')?.value || '').trim(),
      content
    };
    try {
      if (editingId) {
        await fetchJson(`/api/ai/prompts/${encodeURIComponent(editingId)}`, {
          method: 'PUT',
          body: JSON.stringify(payload)
        });
        showToast('提示词已保存');
      } else {
        await fetchJson('/api/ai/prompts', {
          method: 'POST',
          body: JSON.stringify(payload)
        });
        showToast('已新建提示词');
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
    $('#prompt-search')?.addEventListener('input', () => renderPromptList());

    $('#prompt-category-pills')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-prompt-cat]');
      if (!btn) return;
      activeCategory = btn.dataset.promptCat || 'all';
      renderCategoryPills();
      renderPromptList();
    });

    $('#pf-quick-cats')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-pick-cat]');
      if (!btn) return;
      const input = $('#pf-category');
      if (input) input.value = btn.dataset.pickCat || '通用';
    });

    $('#prompt-editor-card')?.addEventListener('click', (e) => {
      const varBtn = e.target.closest('[data-insert-var]');
      if (varBtn) {
        const key = varBtn.dataset.insertVar;
        if (key) insertTextAtCursor($('#pf-content'), `{{${key}}}`);
        return;
      }
      if (e.target.closest('#btn-insert-custom-var')) {
        const raw = window.prompt('输入填空项名称（支持中文或英文，如：主题、文章内容、code）：', '');
        const clean = String(raw || '').trim().replace(/[^\u4e00-\u9fa5a-zA-Z0-9_.-]/g, '');
        if (clean) {
          insertTextAtCursor($('#pf-content'), `{{${clean}}}`);
        }
      }
    });

    $('#prompts-grid')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      const id = btn.dataset.id;
      const act = btn.dataset.act;
      const target = allPrompts.find((p) => p.id === id);
      if (!target) return;

      if (act === 'use') {
        onUseInChat?.(target);
      } else if (act === 'copy') {
        try {
          await navigator.clipboard.writeText(target.content || '');
          showToast('已复制提示词内容');
        } catch (_) {
          showToast('复制失败，请手动复制');
        }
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
      const target = allPrompts.find((p) => p.id === editingId);
      const ver = target?.versions?.[Number(btn.dataset.restoreIdx)];
      if (ver) {
        $('#pf-content').value = ver.content;
        showToast('已恢复到该版本内容，点击保存即可生效');
      }
    });
  }

  bindEvents();

  return {
    loadPrompts,
    getCachedPrompts
  };
}
