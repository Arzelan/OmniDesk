/**
 * OmniDesk - 随手记 (Memos) 本地时间线笔记模块
 * 支持：月度活跃日历、#标签筛选、交互式 Markdown 待办、图片/文件拖拽与粘贴上传、置顶、全屏灯箱
 */
(function initMemosModule() {
  const nowDate = new Date();
  const mState = {
    items: [],
    draftAttachments: [],
    editingId: '',
    calYear: nowDate.getFullYear(),
    calMonth: nowDate.getMonth(), // 0-11
    filterDate: '',
    filterTag: '',
    filterView: 'all', // all | todo | media | pinned
    searchQuery: ''
  };

  function fmtSize(bytes) {
    const b = Number(bytes) || 0;
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  }

  function fmtTimeHM(ts) {
    const d = new Date(ts || Date.now());
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function hasUncheckedTodo(content) {
    return /^\s*[-*]\s*\[\s\]\s+/m.test(String(content || ''));
  }

  // ==================== API ====================
  async function apiFetchMemos() {
    const res = await fetch('/api/memos');
    if (!res.ok) return [];
    const data = await res.json();
    mState.items = data.items || [];
    updateSidebarCount();
    return mState.items;
  }

  async function apiCreateMemo(payload) {
    const res = await fetch('/api/memos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '发布失败');
    mState.items = data.items || mState.items;
    updateSidebarCount();
    return data.created;
  }

  async function apiUpdateMemo(id, patch) {
    const res = await fetch(`/api/memos/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '更新失败');
    mState.items = data.items || mState.items;
    updateSidebarCount();
    return data.item;
  }

  async function apiDeleteMemo(id) {
    const res = await fetch(`/api/memos/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '删除失败');
    mState.items = data.items || mState.items.filter(x => x.id !== id);
    updateSidebarCount();
  }

  async function uploadMemoFile(file) {
    if (file.size > 30 * 1024 * 1024) {
      throw new Error(`文件「${file.name}」超过 30MB 限制`);
    }
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('读取文件失败'));
      reader.readAsDataURL(file);
    });
    const res = await fetch('/api/memos/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: file.name || 'paste.png', dataUrl })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '上传失败');
    return data;
  }

  function updateSidebarCount() {
    const el = $('#sidebar-memos-count');
    if (el) el.textContent = String(mState.items.length);
  }

  // ==================== 多巴胺标签配色索引（同标签全局稳定同色） ====================
  const DOPAMINE_TAG_COUNT = 10;

  function getDopamineTagClass(tag) {
    const s = String(tag || '');
    let hash = 2166136261;
    for (let i = 0; i < s.length; i++) {
      hash ^= s.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const idx = Math.abs(hash) % DOPAMINE_TAG_COUNT;
    return `dopamine-tag-${idx}`;
  }

  // 统一随手记 #标签 匹配规则（支持点号 . 如 #Node.js / #v3.0 及 / 嵌套标签，与后端 extractMemoTags 保持一致）
  const MEMO_TAG_PATTERN = /(^|[\s\u3000])#([^\s#`'"<>()[\]{},;:!?，。；：！？]+)/g;

  // 从正文提取标签（与后端保持一致，用于兜底补齐）
  function extractInlineTags(content) {
    const tags = [];
    const seen = new Set();
    const withoutCode = String(content || '').replace(/```[\s\S]*?```/g, '');
    const re = new RegExp(MEMO_TAG_PATTERN.source, 'g');
    let m;
    while ((m = re.exec(withoutCode)) !== null) {
      const t = m[2].replace(/\/+$/, '').trim();
      if (t && !/^\d+$/.test(t) && !/^\.+$/.test(t) && !seen.has(t)) {
        seen.add(t);
        tags.push(t);
      }
    }
    return tags;
  }

  // 剥离单行文本中的 #标签（保留纯数字如 #123 与纯点号如 #...），避免正文夹杂标签影响阅读
  function stripInlineTagsFromLine(line) {
    return String(line || '')
      .replace(new RegExp(MEMO_TAG_PATTERN.source, 'g'), (match, pre, tag) => {
        if (/^\d+$/.test(tag) || /^\.+$/.test(tag)) return match;
        return pre ? ' ' : '';
      })
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }

  // ==================== 轻量安全 Markdown + 交互待办渲染（标签统一移至卡片底部） ====================
  function renderMemoContentHtml(memo) {
    const raw = String(memo.content || '');
    const lines = raw.split('\n');
    let inCode = false;
    let codeLang = '';
    let codeBuf = [];
    let quoteBuf = [];
    const out = [];
    let todoLineIdx = -1;

    const isSafeUrl = (u) => /^(https?:\/\/|\/api\/memo-files\/|\/api\/uploads\/)/i.test(String(u || '').trim());

    const buildFigureHtml = (alt, url) => {
      const cleanAlt = String(alt || '').trim();
      const showCap = cleanAlt && cleanAlt !== '图片' && cleanAlt.length <= 80;
      return `<figure class="memo-md-figure"><img src="${url}" alt="${cleanAlt}" data-lightbox-src="${url}" loading="lazy" />${showCap ? `<figcaption class="memo-md-caption">${cleanAlt}</figcaption>` : ''}</figure>`;
    };

    const formatInline = (text) => {
      const tokens = [];
      const hold = (html) => {
        const idx = tokens.length;
        tokens.push(html);
        return `\u0000MTOKEN_${idx}\u0000`;
      };

      let s = escapeHtml(text);

      // 1. 行内代码先占位保护
      s = s.replace(/`([^`]+)`/g, (_m, code) =>
        hold(`<code class="memo-md-inline-code">${code}</code>`)
      );

      // 2. 清理网页剪藏中常见的“图片嵌套在链接里”的残留，如 [![alt](imgUrl) ...](linkUrl)
      s = s.replace(/\[!\[([^\]]*)\]\(([^)\s]+)\)[^\]]*\]\((https?:\/\/[^)\s]+)\)/g, (full, alt, imgUrl) => {
        if (!isSafeUrl(imgUrl)) return full;
        return hold(buildFigureHtml(alt, imgUrl));
      });

      // 3. Markdown 图片 ![alt](url) -> 画廊居中图框 + 灯箱大图预览
      s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (full, alt, url) => {
        if (!isSafeUrl(url)) return full;
        return hold(buildFigureHtml(alt, url));
      });

      // 4. Markdown 链接 [文字](url) -> Typora 柔和虚线链接
      s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, label, url) =>
        hold(`<a class="memo-md-link" href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`)
      );

      // 5. 粗体 / 删除线 / 斜体
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
      s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

      // 6. 裸 URL 链接（遇中文标点/括号即止）
      s = s.replace(/(https?:\/\/[^\s<>"')\]，。！？、；：（）【】]+)/g, (url) =>
        `<a class="memo-md-link" href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`
      );

      return s.replace(/\u0000MTOKEN_(\d+)\u0000/g, (_m, i) => tokens[Number(i)] || '');
    };

    const flushQuote = () => {
      if (!quoteBuf.length) return;
      out.push(`<blockquote class="memo-md-quote">${quoteBuf.map((q) => `<p>${formatInline(q)}</p>`).join('')}</blockquote>`);
      quoteBuf = [];
    };

    const flushCode = () => {
      const langLabel = codeLang || 'code';
      out.push(`<div class="memo-md-code-wrap"><div class="memo-md-code-head"><span>${escapeHtml(langLabel)}</span></div><pre>${escapeHtml(codeBuf.join('\n'))}</pre></div>`);
      codeBuf = [];
      codeLang = '';
    };

    const isTableSep = (l) => /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(String(l || ''));
    const splitTableCells = (l) => String(l || '').trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim().startsWith('```')) {
        flushQuote();
        if (!inCode) {
          inCode = true;
          codeLang = line.trim().slice(3).trim().split(/\s+/)[0] || '';
          codeBuf = [];
        } else {
          inCode = false;
          flushCode();
        }
        continue;
      }
      if (inCode) {
        codeBuf.push(line);
        continue;
      }

      // 交互式待办行：- [ ] 或 - [x]
      const todoMatch = line.match(/^(\s*[-*]\s*)\[([ xX])\]\s+(.*)$/);
      if (todoMatch) {
        flushQuote();
        todoLineIdx++;
        const done = todoMatch[2].toLowerCase() === 'x';
        const cleanTodoText = stripInlineTagsFromLine(todoMatch[3]);
        out.push(`<label class="memo-todo-line ${done ? 'is-done' : ''}"><input type="checkbox" data-memo-todo="${escapeHtml(memo.id)}" data-line-idx="${i}" ${done ? 'checked' : ''} /><span>${formatInline(cleanTodoText)}</span></label>`);
        continue;
      }

      // Markdown 表格块（header + separator + rows）
      if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        flushQuote();
        const headers = splitTableCells(line);
        const bodyRows = [];
        i += 2;
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          bodyRows.push(splitTableCells(lines[i]));
          i++;
        }
        i--; // 回退一行给外层 for 循环自增
        const thead = `<thead><tr>${headers.map((h) => `<th>${formatInline(h)}</th>`).join('')}</tr></thead>`;
        const tbody = bodyRows.length
          ? `<tbody>${bodyRows.map((r) => `<tr>${headers.map((_, idx) => `<td>${formatInline(r[idx] || '')}</td>`).join('')}</tr>`).join('')}</tbody>`
          : '';
        out.push(`<div class="memo-md-table-wrap"><table class="memo-md-table">${thead}${tbody}</table></div>`);
        continue;
      }

      // Markdown 标题行（# ~ ######）
      const headingMatch = line.match(/^\s*(#{1,6})\s+(.+)$/);
      if (headingMatch) {
        flushQuote();
        const lvl = headingMatch[1].length;
        out.push(`<div class="memo-md-h memo-md-h${lvl}">${formatInline(headingMatch[2].trim())}</div>`);
        continue;
      }

      // 分割线
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
        flushQuote();
        out.push('<hr class="memo-md-hr" />');
        continue;
      }

      // 如果整行原本包含 #标签 且剥离后为空，跳过
      const hadTag = new RegExp(MEMO_TAG_PATTERN.source).test(line);
      const cleanLine = stripInlineTagsFromLine(line);
      if (hadTag && !cleanLine) {
        flushQuote();
        continue;
      }

      // 引用行（连续合并为一个 Typora 卡片式引用块）
      if (cleanLine.startsWith('> ')) {
        quoteBuf.push(cleanLine.slice(2));
        continue;
      }
      flushQuote();

      // 独立图片行 -> 直接输出画廊居中图框
      const soloImgMatch = cleanLine.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
      if (soloImgMatch && isSafeUrl(soloImgMatch[2])) {
        out.push(buildFigureHtml(escapeHtml(soloImgMatch[1]), escapeHtml(soloImgMatch[2])));
        continue;
      }

      // 无序/有序列表行
      const ulMatch = cleanLine.match(/^(\s*)[-*+]\s+(.+)$/);
      if (ulMatch) {
        const pad = Math.min(36, ulMatch[1].length * 8);
        out.push(`<div class="memo-md-li" style="padding-left:${6 + pad}px;"><span class="memo-md-li-bullet">•</span><span>${formatInline(ulMatch[2])}</span></div>`);
        continue;
      }
      const olMatch = cleanLine.match(/^(\s*)(\d+)\.\s+(.+)$/);
      if (olMatch) {
        const pad = Math.min(36, olMatch[1].length * 8);
        out.push(`<div class="memo-md-li" style="padding-left:${6 + pad}px;"><span class="memo-md-li-bullet">${olMatch[2]}.</span><span>${formatInline(olMatch[3])}</span></div>`);
        continue;
      }

      if (!cleanLine) {
        if (out.length > 0 && out[out.length - 1] !== '<div class="memo-empty-gap"></div>') {
          out.push('<div class="memo-empty-gap"></div>');
        }
        continue;
      }
      out.push(`<div class="memo-text-line">${formatInline(cleanLine)}</div>`);
    }

    flushQuote();
    if (inCode && codeBuf.length) flushCode();
    while (out.length > 0 && out[out.length - 1] === '<div class="memo-empty-gap"></div>') {
      out.pop();
    }
    return out.join('');
  }

  // ==================== 渲染草稿附件预览 ====================
  function renderDraftAttachments() {
    const wrap = $('#memo-draft-attachments');
    if (!wrap) return;
    if (!mState.draftAttachments.length) {
      wrap.innerHTML = '';
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    wrap.innerHTML = mState.draftAttachments.map((att, idx) => `
      <div class="memo-att-chip">
        ${att.isImage ? `<img src="${escapeHtml(att.url)}" alt="${escapeHtml(att.name)}" />` : '<span>📎</span>'}
        <span class="truncate" style="max-width:140px;" title="${escapeHtml(att.name)}">${escapeHtml(att.name)}</span>
        <span class="text-muted">(${fmtSize(att.size)})</span>
        <button type="button" data-draft-att-del="${idx}" class="btn btn-outline btn-xs" style="padding:0 5px;">&times;</button>
      </div>
    `).join('');
  }

  // ==================== 渲染月度活跃日历 ====================
  function renderCalendar() {
    const titleEl = $('#memo-cal-title');
    const gridEl = $('#memo-cal-grid');
    if (!titleEl || !gridEl) return;

    const y = mState.calYear;
    const m = mState.calMonth;
    titleEl.textContent = `${y} 年 ${m + 1} 月`;

    // 统计每天的记录条数
    const dayCounts = {};
    let monthTotal = 0;
    const prefix = `${y}-${String(m + 1).padStart(2, '0')}-`;
    for (const item of mState.items) {
      const d = item.date || '';
      dayCounts[d] = (dayCounts[d] || 0) + 1;
      if (d.startsWith(prefix)) monthTotal++;
    }

    const firstDay = new Date(y, m, 1);
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    // 周一作为每周第 1 列（0..6）
    const startOffset = (firstDay.getDay() + 6) % 7;
    const todayStr = getTodayDateStr();

    const cells = [];
    for (let i = 0; i < startOffset; i++) {
      cells.push('<div class="memo-cal-cell is-empty"></div>');
    }
    for (let day = 1; day <= daysInMonth; day++) {
      const dateStr = `${y}-${String(m + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const cnt = dayCounts[dateStr] || 0;
      const lvl = cnt >= 4 ? 'lvl-3' : cnt >= 2 ? 'lvl-2' : cnt === 1 ? 'lvl-1' : '';
      const isToday = dateStr === todayStr ? 'is-today' : '';
      const isSel = dateStr === mState.filterDate ? 'is-selected' : '';
      cells.push(`
        <button type="button" class="memo-cal-cell ${lvl} ${isToday} ${isSel}" data-cal-date="${dateStr}" title="${dateStr}${cnt ? ` · ${cnt} 条记录` : ' · 无记录'}">
          <span>${day}</span>
        </button>
      `);
    }
    gridEl.innerHTML = cells.join('');

    const sumEl = $('#memo-cal-summary');
    if (sumEl) {
      sumEl.textContent = mState.filterDate
        ? `当前查看：${mState.filterDate}`
        : `本月共 ${monthTotal} 条记录`;
    }
  }

  // ==================== 渲染标签云 ====================
  function renderTagsCloud() {
    const cloudEl = $('#memo-tags-cloud');
    const countEl = $('#memo-tags-count');
    if (!cloudEl) return;
    const tagMap = new Map();
    for (const item of mState.items) {
      for (const t of (item.tags || [])) {
        tagMap.set(t, (tagMap.get(t) || 0) + 1);
      }
    }
    const sorted = Array.from(tagMap.entries()).sort((a, b) => b[1] - a[1]);
    if (countEl) countEl.textContent = `${sorted.length} 个`;
    if (!sorted.length) {
      cloudEl.innerHTML = '<span class="text-xs text-muted">暂无标签（正文输入 #标签 自动生成）</span>';
      renderComposerQuickTags([]);
      return;
    }
    cloudEl.innerHTML = sorted.map(([tag, cnt]) => {
      const active = mState.filterTag === tag;
      const colorCls = getDopamineTagClass(tag);
      return `<button type="button" data-memo-tag="${escapeHtml(tag)}" class="memo-dopamine-tag ${colorCls} ${active ? 'is-active' : ''}">#${escapeHtml(tag)} <span class="memo-tag-cnt">${cnt}</span></button>`;
    }).join('');
    renderComposerQuickTags(sorted);
  }

  // ==================== 渲染发布区「已有标签快速选择条」 ====================
  function renderComposerQuickTags(sortedTags = null) {
    const wrap = $('#memo-quick-tags');
    if (!wrap) return;
    let list = sortedTags;
    if (!list) {
      const tagMap = new Map();
      for (const item of mState.items) {
        for (const t of (item.tags || [])) {
          tagMap.set(t, (tagMap.get(t) || 0) + 1);
        }
      }
      list = Array.from(tagMap.entries()).sort((a, b) => b[1] - a[1]);
    }
    if (!list.length) {
      wrap.innerHTML = '';
      wrap.classList.add('hidden');
      return;
    }
    const curVal = $('#memo-input')?.value || '';
    const activeSet = new Set(extractInlineTags(curVal));
    wrap.classList.remove('hidden');
    wrap.innerHTML = `<span class="memo-quick-tags-label">常用标签：</span>` + list.map(([tag]) => {
      const isSelected = activeSet.has(tag);
      const colorCls = getDopamineTagClass(tag);
      return `<button type="button" data-quick-tag="${escapeHtml(tag)}" class="memo-dopamine-tag ${colorCls} ${isSelected ? 'is-active' : ''}" title="${isSelected ? '点击从当前输入移除' : '点击快速添加到当前输入'}">${isSelected ? '✓ ' : '+ '}#${escapeHtml(tag)}</button>`;
    }).join('');
  }

  // 点击快速标签：已有则移除，未有则追加到输入框末尾
  function toggleComposerQuickTag(tag) {
    const ta = $('#memo-input');
    if (!ta || !tag) return;
    const val = ta.value;
    const curTags = new Set(extractInlineTags(val));
    if (curTags.has(tag)) {
      const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const next = val
        .replace(new RegExp(`(^|[\\s\\u3000])#${escaped}(?=$|[\\s\\u3000#\`'"<>()\\[\\]{},;:!?，。；：！？])`, 'g'), (_, pre) => (pre ? ' ' : ''))
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/[ \t]+\n/g, '\n')
        .trim();
      ta.value = next;
    } else {
      const sep = !val ? '' : (/[\s\n]$/.test(val) ? '' : ' ');
      ta.value = `${val}${sep}#${tag} `;
    }
    ta.focus();
    renderComposerQuickTags();
  }

  // ==================== 渲染时间线动态流 ====================
  function renderTimeline() {
    const q = mState.searchQuery.trim().toLowerCase();
    const filtered = mState.items.filter(item => {
      if (mState.filterDate && item.date !== mState.filterDate) return false;
      if (mState.filterTag && !(item.tags || []).includes(mState.filterTag)) return false;
      if (mState.filterView === 'todo' && !hasUncheckedTodo(item.content)) return false;
      if (mState.filterView === 'media' && !(item.attachments && item.attachments.length > 0)) return false;
      if (mState.filterView === 'pinned' && !item.pinned) return false;
      if (q) {
        const attNames = (item.attachments || []).map(a => a.name).join(' ');
        const hay = `${item.content} ${(item.tags || []).join(' ')} ${attNames} ${item.date}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    // 筛选状态条
    const filterBar = $('#memo-active-filters');
    const pillsEl = $('#memo-filter-pills');
    const pills = [];
    if (mState.filterDate) pills.push(`<span class="tag">日期: ${escapeHtml(mState.filterDate)}</span>`);
    if (mState.filterTag) pills.push(`<span class="tag">标签: #${escapeHtml(mState.filterTag)}</span>`);
    if (mState.filterView !== 'all') {
      const labels = { todo: '含未完成待办', media: '含图片/文件', pinned: '已置顶' };
      pills.push(`<span class="tag">视图: ${labels[mState.filterView]}</span>`);
    }
    if (q) pills.push(`<span class="tag">搜索: ${escapeHtml(q)}</span>`);
    if (filterBar && pillsEl) {
      filterBar.classList.toggle('hidden', pills.length === 0);
      pillsEl.innerHTML = pills.join('') + `<span class="text-muted">共 ${filtered.length} 条</span>`;
    }

    const wrap = $('#memo-timeline');
    const empty = $('#memo-empty');
    if (!wrap || !empty) return;
    if (!filtered.length) {
      wrap.innerHTML = '';
      empty.classList.remove('hidden');
      return;
    }
    empty.classList.add('hidden');

    // 置顶排前，其余按日期与时间倒序
    const pinnedList = filtered.filter(i => i.pinned).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const normalList = filtered.filter(i => !i.pinned).sort((a, b) => {
      if (a.date !== b.date) return (b.date || '').localeCompare(a.date || '');
      return (b.createdAt || 0) - (a.createdAt || 0);
    });

    const sections = [];
    if (pinnedList.length) {
      sections.push(`
        <div class="memo-day-group" style="border-left-color:var(--warning);">
          <div class="memo-day-header" style="color:var(--warning);">
            <span class="memo-day-dot" style="background:var(--warning);"></span>
            <span>置顶记录 (${pinnedList.length})</span>
          </div>
          ${pinnedList.map(renderMemoCard).join('')}
        </div>
      `);
    }

    // 普通记录按日期分组展示时间轴
    const todayStr = getTodayDateStr();
    const dayGroups = new Map();
    for (const item of normalList) {
      const d = item.date || todayStr;
      if (!dayGroups.has(d)) dayGroups.set(d, []);
      dayGroups.get(d).push(item);
    }
    for (const [dateStr, items] of dayGroups.entries()) {
      const dayTitle = dateStr === todayStr ? `${dateStr} · 今天` : dateStr;
      sections.push(`
        <div class="memo-day-group">
          <div class="memo-day-header">
            <span class="memo-day-dot"></span>
            <span>${escapeHtml(dayTitle)} (${items.length})</span>
          </div>
          ${items.map(renderMemoCard).join('')}
        </div>
      `);
    }

    wrap.innerHTML = sections.join('');
  }

  function renderMemoCard(memo) {
    const isEditing = mState.editingId === memo.id;
    const rawContentStr = String(memo.content || '');
    // 已在 Markdown 正文中原位渲染的图片，不再在底部九宫格重复展示
    const imgs = (memo.attachments || []).filter((a) => a.isImage && !(a.url && rawContentStr.includes(`](${a.url})`)));
    const files = (memo.attachments || []).filter((a) => !a.isImage);
    const tagSet = new Set([...(memo.tags || []), ...extractInlineTags(memo.content)]);
    const cardTags = Array.from(tagSet);
    const bodyHtml = renderMemoContentHtml(memo);

    return `
      <article class="memo-card ${memo.pinned ? 'is-pinned' : ''}" data-memo-id="${escapeHtml(memo.id)}">
        <div class="row-between text-xs text-muted">
          <div class="row" style="gap:6px;">
            <span class="mono">${escapeHtml(memo.date)} ${fmtTimeHM(memo.createdAt)}</span>
            ${memo.pinned ? '<span class="tag tag-outline expire-soon" style="font-size:10px;">置顶</span>' : ''}
          </div>
          <div class="row" style="gap:4px;">
            <button type="button" data-maction="ai-analyze" data-mid="${escapeHtml(memo.id)}" class="btn btn-outline btn-xs" title="调用 AI 分析此条随手记正文及附带的图片/附件（提取要点并检测定时提醒）">✨ AI分析</button>
            <button type="button" data-maction="pin" data-mid="${escapeHtml(memo.id)}" class="btn btn-outline btn-xs">${memo.pinned ? '取消置顶' : '置顶'}</button>
            <button type="button" data-maction="edit" data-mid="${escapeHtml(memo.id)}" class="btn btn-outline btn-xs">${isEditing ? '取消编辑' : '编辑'}</button>
            <button type="button" data-maction="copy" data-mid="${escapeHtml(memo.id)}" class="btn btn-outline btn-xs">复制</button>
            <button type="button" data-maction="delete" data-mid="${escapeHtml(memo.id)}" class="btn btn-outline btn-xs">删除</button>
          </div>
        </div>

        ${isEditing ? `
          <div class="col" style="gap:6px;">
            <textarea data-memo-edit-area="${escapeHtml(memo.id)}" rows="4" style="width:100%; font-size:13px;">${escapeHtml(memo.content)}</textarea>
            <div class="row" style="justify-content:flex-end; gap:6px;">
              <button type="button" data-maction="save-edit" data-mid="${escapeHtml(memo.id)}" class="btn btn-primary btn-xs">保存修改</button>
            </div>
          </div>
        ` : (bodyHtml ? `<div class="memo-body">${bodyHtml}</div>` : '')}

        ${imgs.length ? `
          <div class="memo-img-grid">
            ${imgs.map(img => `<img class="memo-img-thumb" src="${escapeHtml(img.url)}" alt="${escapeHtml(img.name)}" data-lightbox-src="${escapeHtml(img.url)}" loading="lazy" />`).join('')}
          </div>
        ` : ''}

        ${files.length ? `
          <div class="memo-file-list">
            ${files.map(f => `<a class="memo-file-pill" href="${escapeHtml(f.url)}?name=${encodeURIComponent(f.name)}" target="_blank" download="${escapeHtml(f.name)}"><span>📎</span><span>${escapeHtml(f.name)}</span><span class="text-muted">(${fmtSize(f.size)})</span></a>`).join('')}
          </div>
        ` : ''}

        ${!isEditing && cardTags.length ? `
          <div class="memo-footer-tags">
            ${cardTags.map(tag => {
              const active = mState.filterTag === tag;
              const colorCls = getDopamineTagClass(tag);
              return `<button type="button" data-memo-tag="${escapeHtml(tag)}" class="memo-dopamine-tag ${colorCls} ${active ? 'is-active' : ''}" title="点击按 #${escapeHtml(tag)} 筛选">#${escapeHtml(tag)}</button>`;
            }).join('')}
          </div>
        ` : ''}
      </article>
    `;
  }

  function renderAllMemosUI() {
    renderCalendar();
    renderTagsCloud();
    renderTimeline();
  }

  // ==================== 工具辅助：插入文本 & 批量上传文件 ====================
  function insertIntoComposer(snippet) {
    const ta = $('#memo-input');
    if (!ta) return;
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? ta.value.length;
    ta.value = ta.value.slice(0, start) + snippet + ta.value.slice(end);
    ta.focus();
    ta.selectionStart = ta.selectionEnd = start + snippet.length;
  }

  async function handleFilesAdd(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    toast(`正在上传 ${files.length} 个附件...`);
    for (const f of files) {
      try {
        const uploaded = await uploadMemoFile(f);
        mState.draftAttachments.push(uploaded);
      } catch (err) {
        toast(err.message, 'error');
      }
    }
    renderDraftAttachments();
    toast('附件已上传就绪', 'success');
  }

  async function submitMemo() {
    const ta = $('#memo-input');
    const content = (ta?.value || '').trim();
    if (!content && mState.draftAttachments.length === 0) {
      toast('请先输入文字内容或添加图片/文件', 'error');
      return;
    }
    const dateStr = $('#memo-date-input')?.value || getTodayDateStr();
    const btn = $('#btn-memo-submit');
    btn.disabled = true;
    btn.textContent = '保存中...';
    try {
      const savedAttachments = [...mState.draftAttachments];
      const createdMemo = await apiCreateMemo({
        content,
        attachments: savedAttachments,
        date: dateStr
      });
      ta.value = '';
      mState.draftAttachments = [];
      renderDraftAttachments();
      renderAllMemosUI();
      toast('已保存到本地随手记', 'success');

      // 若开启了「✨ AI 提醒分析」，后台异步调用 AI 判断是否为定时提醒任务（勾选含附件时连同图片/附件一并分析）
      const includeAtt = Boolean($('#memo-ai-include-att')?.checked);
      const remindAttachments = includeAtt ? savedAttachments : [];
      if ($('#memo-ai-remind-toggle')?.checked && (content || remindAttachments.length > 0)) {
        analyzeMemoForReminder(content, createdMemo?.id || '', remindAttachments);
      }
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '记录下来';
    }
  }

  // 带加密金库自动解锁重试的随手记 AI 请求封装（当含图片附件且多模态视觉模型被锁定时，直接弹出解锁框并在解锁后自动继续）
  async function fetchMemoAiWithVaultRetry(url, payload) {
    const doReq = async () => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => ({}));
      return { res, data };
    };
    let { res, data } = await doReq();
    if ((res.status === 423 || data.code === 'VAULT_LOCKED') && typeof window.requestVaultUnlock === 'function') {
      const ok = await window.requestVaultUnlock(data.error || '随手记包含图片附件，请先解锁一次加密金库以启用多模态视觉模型');
      if (ok) {
        ({ res, data } = await doReq());
      }
    }
    return { res, data };
  }

  // 后台异步调用 AI 分析随手记（及附带图片/附件）是否包含定时提醒意图
  async function analyzeMemoForReminder(content, memoId = '', attachments = []) {
    toast(`⏳ AI 提醒分析已启动${attachments.length ? `（含 ${attachments.length} 个附件）` : ''}...`, 'info');
    try {
      const { res, data } = await fetchMemoAiWithVaultRetry('/api/ai/detect-reminder', { text: content, attachments });
      if (!res.ok) {
        if (data.error) toast(`AI 提醒分析未完成：${data.error}`, 'warning');
        return;
      }
      if (data.visionNote) {
        toast(`⚠ ${data.visionNote}`, 'warning');
      }
      const list = Array.isArray(data.reminders) && data.reminders.length
        ? data.reminders
        : (data.isReminder && data.remindAt ? [data] : []);
      if (list.length > 0 && window.omniReminders?.createFromMemoAi) {
        const createdItems = [];
        for (const item of list) {
          const created = await window.omniReminders.createFromMemoAi({ ...item, isReminder: true }, memoId);
          if (created) createdItems.push(created);
        }
        if (createdItems.length === 1) {
          const c = createdItems[0];
          const timeStr = String(c.remindAt || '').replace('T', ' ');
          toast(`✨ AI 已识别提醒并自动添加：「${c.title}」(${timeStr})`, 'success');
        } else if (createdItems.length > 1) {
          const firstTime = String(createdItems[0].remindAt || '').replace('T', ' ');
          toast(`✨ AI 批量识别并添加了 ${createdItems.length} 条定时提醒（首条：${createdItems[0].title} · ${firstTime}）`, 'success');
        }
      } else {
        const reason = data.reason ? `（${data.reason}）` : '';
        toast(`✅ AI 提醒分析完成（${data.modelName || 'AI'} · ${data.ms || 0}ms）：未识别到需要创建的定时提醒${reason}`, 'info');
      }
    } catch (err) {
      console.warn('[Memo AI Reminder Error]', err);
      toast(`AI 提醒分析异常：${err.message || '请求失败'}`, 'error');
    }
  }

  // ==================== 事件绑定 ====================
  function bindEvents() {
    if ($('#memo-date-input')) $('#memo-date-input').value = getTodayDateStr();

    // 随手记 AI 提醒分析开关 + iOS Siri 跑马灯炫彩边框状态持久化
    const aiRemindToggle = $('#memo-ai-remind-toggle');
    const composerCard = $('#memo-composer');
    const syncSiriGlow = () => {
      const enabled = Boolean(aiRemindToggle?.checked);
      composerCard?.classList.toggle('is-siri-active', enabled);
      localStorage.setItem('omnidesk_memo_ai_remind', String(enabled));
    };
    if (aiRemindToggle) {
      aiRemindToggle.checked = localStorage.getItem('omnidesk_memo_ai_remind') === 'true';
      syncSiriGlow();
      aiRemindToggle.addEventListener('change', syncSiriGlow);
    }

    window.addEventListener('omnidesk:module-change', (e) => {
      if (e.detail?.module === 'memos') renderAllMemosUI();
    });

    // 发布与快捷插入
    $('#btn-memo-submit')?.addEventListener('click', submitMemo);

    // 「含附件/图片分析」开关状态持久化（默认开启）
    const aiIncAttToggle = $('#memo-ai-include-att');
    if (aiIncAttToggle) {
      const savedInc = localStorage.getItem('omnidesk_memo_ai_include_att');
      aiIncAttToggle.checked = savedInc === null ? true : savedInc === 'true';
      aiIncAttToggle.addEventListener('change', () => {
        localStorage.setItem('omnidesk_memo_ai_include_att', String(aiIncAttToggle.checked));
      });
    }

    // AI 模型优化随手记输入（支持含附件/图片分析、部分划选复制、一键替换、撤销替换、追加末尾）
    let backupBeforeAiReplace = null;
    $('#btn-memo-ai-opt')?.addEventListener('click', async () => {
      const ta = $('#memo-input');
      const text = (ta?.value || '').trim();
      const includeAtt = Boolean($('#memo-ai-include-att')?.checked);
      const attachments = includeAtt ? mState.draftAttachments : [];
      if (!text && attachments.length === 0) {
        toast('请先输入随手记文字，或上传图片/附件后再点击 AI 优化', 'error');
        ta?.focus();
        return;
      }
      const btn = $('#btn-memo-ai-opt');
      const mode = $('#memo-ai-mode')?.value || 'polish';
      btn.disabled = true;
      btn.textContent = attachments.length ? 'AI 解析附件中...' : 'AI 优化中...';
      try {
        const { res, data } = await fetchMemoAiWithVaultRetry('/api/ai/optimize-memo', { text, mode, attachments });
        if (!res.ok) throw new Error(data.error || 'AI 优化失败');
        $('#memo-ai-output').value = data.result || '';
        const attHint = attachments.length ? ` · 含 ${attachments.length} 个附件` : '';
        $('#memo-ai-result-meta').textContent = `AI 优化建议 (${data.modelName}${attHint} · ${data.ms}ms) — 可直接划选复制部分内容，或点击替换`;
        $('#memo-ai-result-box').classList.remove('hidden');
        $('#btn-memo-ai-undo')?.classList.add('hidden');
        backupBeforeAiReplace = null;
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '✨ AI 优化';
      }
    });
    $('#btn-memo-ai-replace')?.addEventListener('click', () => {
      const ta = $('#memo-input');
      const out = $('#memo-ai-output')?.value || '';
      if (!ta || !out) return;
      backupBeforeAiReplace = ta.value;
      ta.value = out;
      $('#btn-memo-ai-undo')?.classList.remove('hidden');
      toast('已替换为 AI 优化内容（可随时点「撤销替换」恢复原文）', 'success');
    });
    $('#btn-memo-ai-undo')?.addEventListener('click', () => {
      if (backupBeforeAiReplace === null) return;
      $('#memo-input').value = backupBeforeAiReplace;
      backupBeforeAiReplace = null;
      $('#btn-memo-ai-undo')?.classList.add('hidden');
      toast('已恢复您的原始输入');
    });
    $('#btn-memo-ai-append')?.addEventListener('click', () => {
      const ta = $('#memo-input');
      const out = $('#memo-ai-output')?.value || '';
      if (!ta || !out) return;
      backupBeforeAiReplace = ta.value;
      ta.value = ta.value.trim() ? `${ta.value.trim()}\n${out}` : out;
      $('#btn-memo-ai-undo')?.classList.remove('hidden');
      toast('已追加到您的输入末尾', 'success');
    });
    $('#btn-memo-ai-copy')?.addEventListener('click', () => {
      copyText($('#memo-ai-output')?.value || '', 'AI 优化建议');
    });
    $('#btn-memo-ai-close')?.addEventListener('click', () => {
      $('#memo-ai-result-box')?.classList.add('hidden');
    });
    $('#memo-input')?.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        submitMemo();
      }
    });
    $('#btn-memo-ins-tag')?.addEventListener('click', () => insertIntoComposer(' #'));
    $('#btn-memo-ins-todo')?.addEventListener('click', () => insertIntoComposer('\n- [ ] '));
    $('#btn-memo-ins-code')?.addEventListener('click', () => insertIntoComposer('\n```\n\n```\n'));

    // 图片/文件选择上传
    $('#memo-img-input')?.addEventListener('change', (e) => { handleFilesAdd(e.target.files); e.target.value = ''; });
    $('#memo-file-input')?.addEventListener('change', (e) => { handleFilesAdd(e.target.files); e.target.value = ''; });

    // 支持直接 Ctrl+V 粘贴剪贴板截图
    $('#memo-input')?.addEventListener('paste', (e) => {
      const items = Array.from(e.clipboardData?.items || []);
      const files = items.filter(i => i.kind === 'file').map(i => i.getAsFile()).filter(Boolean);
      if (files.length) {
        e.preventDefault();
        handleFilesAdd(files);
      }
    });

    // 支持拖拽图片/文件到发布框
    const composer = $('#memo-composer');
    if (composer) {
      composer.addEventListener('dragover', (e) => { e.preventDefault(); composer.classList.add('is-dragover'); });
      composer.addEventListener('dragleave', () => composer.classList.remove('is-dragover'));
      composer.addEventListener('drop', (e) => {
        e.preventDefault();
        composer.classList.remove('is-dragover');
        if (e.dataTransfer?.files?.length) handleFilesAdd(e.dataTransfer.files);
      });
    }

    // 删除待发送附件
    $('#memo-draft-attachments')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-draft-att-del]');
      if (!btn) return;
      mState.draftAttachments.splice(Number(btn.dataset.draftAttDel), 1);
      renderDraftAttachments();
    });

    // 搜索与快捷视图
    $('#memo-search')?.addEventListener('input', (e) => {
      mState.searchQuery = e.target.value;
      renderTimeline();
    });
    $$('.memo-quick-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        mState.filterView = btn.dataset.mview;
        $$('.memo-quick-btn').forEach(b => {
          b.className = `btn ${b.dataset.mview === mState.filterView ? 'btn-secondary' : 'btn-outline'} btn-xs memo-quick-btn`;
        });
        renderTimeline();
      });
    });
    $('#btn-memo-clear-filter')?.addEventListener('click', () => {
      mState.filterDate = '';
      mState.filterTag = '';
      mState.filterView = 'all';
      mState.searchQuery = '';
      if ($('#memo-search')) $('#memo-search').value = '';
      $$('.memo-quick-btn').forEach(b => {
        b.className = `btn ${b.dataset.mview === 'all' ? 'btn-secondary' : 'btn-outline'} btn-xs memo-quick-btn`;
      });
      renderAllMemosUI();
    });

    // 月度日历翻页与点击某天
    $('#btn-cal-prev')?.addEventListener('click', () => {
      mState.calMonth--;
      if (mState.calMonth < 0) { mState.calMonth = 11; mState.calYear--; }
      renderCalendar();
    });
    $('#btn-cal-next')?.addEventListener('click', () => {
      mState.calMonth++;
      if (mState.calMonth > 11) { mState.calMonth = 0; mState.calYear++; }
      renderCalendar();
    });
    $('#btn-cal-today')?.addEventListener('click', () => {
      const d = new Date();
      mState.calYear = d.getFullYear();
      mState.calMonth = d.getMonth();
      mState.filterDate = getTodayDateStr();
      if ($('#memo-date-input')) $('#memo-date-input').value = mState.filterDate;
      renderAllMemosUI();
    });
    $('#memo-cal-grid')?.addEventListener('click', (e) => {
      const cell = e.target.closest('button[data-cal-date]');
      if (!cell) return;
      const d = cell.dataset.calDate;
      mState.filterDate = (mState.filterDate === d) ? '' : d;
      if (mState.filterDate && $('#memo-date-input')) {
        $('#memo-date-input').value = mState.filterDate;
      }
      renderAllMemosUI();
    });

    // 点击标签云筛选
    $('#memo-tags-cloud')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-memo-tag]');
      if (!btn) return;
      const tag = btn.dataset.memoTag;
      mState.filterTag = (mState.filterTag === tag) ? '' : tag;
      renderAllMemosUI();
    });

    // 发布区：点击已有标签快速添加/取消，输入变化时同步选中状态
    $('#memo-quick-tags')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-quick-tag]');
      if (!btn) return;
      toggleComposerQuickTag(btn.dataset.quickTag);
    });
    $('#memo-input')?.addEventListener('input', () => {
      renderComposerQuickTags();
    });

    // 时间线内交互（点击 #标签、勾选待办、图片灯箱、置顶/编辑/保存/复制/删除）
    $('#memo-timeline')?.addEventListener('click', async (e) => {
      const tagEl = e.target.closest('[data-memo-tag]');
      if (tagEl) {
        const tag = tagEl.dataset.memoTag;
        mState.filterTag = (mState.filterTag === tag) ? '' : tag;
        renderAllMemosUI();
        return;
      }
      const imgEl = e.target.closest('img[data-lightbox-src]');
      if (imgEl) {
        $('#memo-lightbox-img').src = imgEl.dataset.lightboxSrc;
        $('#memo-lightbox').classList.remove('hidden');
        return;
      }
      const btn = e.target.closest('button[data-maction]');
      if (!btn) return;
      const { maction, mid } = btn.dataset;
      const memo = mState.items.find(x => x.id === mid);
      if (!memo) return;

      if (maction === 'ai-analyze') {
        const origText = btn.textContent;
        btn.disabled = true;
        btn.textContent = '分析中...';
        const atts = Array.isArray(memo.attachments) ? memo.attachments : [];
        // 立即展开顶部 AI 建议区展示实时分析进度，切走软件回来也能一眼看到进度或结果
        $('#memo-ai-result-meta').textContent = `⏳ 正在调用 AI 分析历史随手记${atts.length ? `（含 ${atts.length} 个附件/图片）` : ''}，请稍候...`;
        $('#memo-ai-output').value = '正在等待 AI 模型返回分析结果...';
        $('#memo-ai-result-box').classList.remove('hidden');
        $('#memo-composer')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        toast(`⏳ 开始 AI 分析历史随手记${atts.length ? `（含 ${atts.length} 个附件）` : ''}...`, 'info');
        try {
          const { res, data } = await fetchMemoAiWithVaultRetry('/api/ai/optimize-memo', {
            text: memo.content || '',
            mode: 'summary',
            attachments: atts
          });
          if (!res.ok) throw new Error(data.error || 'AI 分析失败');
          $('#memo-ai-output').value = data.result || '';
          const attHint = atts.length ? ` · 含 ${atts.length} 个附件` : '';
          const noteHint = data.visionNote ? ` · ⚠ ${data.visionNote}` : '';
          $('#memo-ai-result-meta').textContent = `✅ 历史随手记 AI 分析 (${data.modelName}${attHint} · ${data.ms}ms)${noteHint}`;
          $('#memo-ai-result-box').classList.remove('hidden');
          // 同时顺便检测是否包含提醒意图
          if ($('#memo-ai-remind-toggle')?.checked) {
            analyzeMemoForReminder(memo.content || '', memo.id, atts);
          }
          if (data.visionNote) {
            toast(`⚠ ${data.visionNote}`, 'warning');
          } else {
            toast(`AI 已完成正文与附件分析 (${data.modelName} · ${data.ms}ms)`, 'success');
          }
        } catch (err) {
          $('#memo-ai-result-meta').textContent = `❌ AI 分析失败：${err.message}`;
          $('#memo-ai-output').value = err.message;
          toast(err.message, 'error');
        } finally {
          btn.disabled = false;
          btn.textContent = origText;
        }
        return;
      }

      if (maction === 'pin') {
        await apiUpdateMemo(mid, { pinned: !memo.pinned });
        renderAllMemosUI();
      } else if (maction === 'edit') {
        mState.editingId = (mState.editingId === mid) ? '' : mid;
        renderTimeline();
      } else if (maction === 'save-edit') {
        const ta = document.querySelector(`textarea[data-memo-edit-area="${mid}"]`);
        if (!ta) return;
        await apiUpdateMemo(mid, { content: ta.value });
        mState.editingId = '';
        renderAllMemosUI();
        toast('修改已保存', 'success');
      } else if (maction === 'copy') {
        copyText(memo.content, '随手记原文');
      } else if (maction === 'delete') {
        if (!confirm('确定删除这条随手记吗？')) return;
        await apiDeleteMemo(mid);
        renderAllMemosUI();
        toast('已删除');
      }
    });

    // 交互式待办复选框：勾选直接改写该行 Markdown 并落盘
    $('#memo-timeline')?.addEventListener('change', async (e) => {
      const cb = e.target.closest('input[data-memo-todo]');
      if (!cb) return;
      const mid = cb.dataset.memoTodo;
      const lineIdx = Number(cb.dataset.lineIdx);
      const memo = mState.items.find(x => x.id === mid);
      if (!memo) return;
      const lines = String(memo.content || '').split('\n');
      if (lines[lineIdx] !== undefined) {
        lines[lineIdx] = lines[lineIdx].replace(/^(\s*[-*]\s*)\[([ xX])\]/, `$1[${cb.checked ? 'x' : ' '}]`);
        await apiUpdateMemo(mid, { content: lines.join('\n') });
        renderTimeline();
      }
    });

    // 点击全屏灯箱关闭
    $('#memo-lightbox')?.addEventListener('click', () => {
      $('#memo-lightbox').classList.add('hidden');
      $('#memo-lightbox-img').src = '';
    });
  }

  bindEvents();
  apiFetchMemos();
})();
