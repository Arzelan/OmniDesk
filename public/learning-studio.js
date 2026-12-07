// =========================================================================
// OmniDesk - 学习中心专业进阶模块
// 1. 🏗️ 架构师知识图谱 + AI 深度精讲 + 系统设计评审室
// 2. 📷 摄影知识库 + 场景参数速查 + 自动抓取精选大片 AI 视觉拉片（下一张）+ 上传照片评片
// =========================================================================
(function initLearningStudioModule() {
  const sState = {
    archOverview: null,
    activeArchTopicId: '',
    designHistory: [], // { role: 'user'|'reviewer', text, review }
    photoOverview: null,
    activePhotoTopicId: '',
    currentDiscoverPhoto: null,
    discoverLoading: false
  };

  /* ==================== 通用图片放大（复用随手记 lightbox） ==================== */
  function openImageLightbox(src) {
    const lb = $('#memo-lightbox');
    const img = $('#memo-lightbox-img');
    if (lb && img && src) {
      img.src = src;
      lb.classList.remove('hidden');
    }
  }

  /**
   * 前端 Canvas 无损等比压缩上传照片（最大宽 1280px，JPEG 0.86），提速视觉大模型识别并节省磁盘
   */
  function compressImageFileToDataUrl(file, maxWidth = 1280) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('读取照片失败'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('无法解析该图片格式'));
        img.onload = () => {
          let w = img.width;
          let h = img.height;
          if (w > maxWidth) {
            h = Math.round((h * maxWidth) / w);
            w = maxWidth;
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.86));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  /* ==================== A. 架构师知识图谱 & 系统设计评审室 ==================== */
  async function loadArchOverview() {
    try {
      const res = await fetch('/api/learning/arch/overview');
      if (!res.ok) return;
      sState.archOverview = await res.json();
      renderArchCatalog();
      renderArchDesignCases();
    } catch (_) {}
  }

  function renderArchCatalog() {
    const ov = sState.archOverview;
    const listEl = $('#arch-catalog-list');
    const badgeEl = $('#arch-progress-badge');
    if (!ov || !listEl) return;

    if (badgeEl) {
      badgeEl.textContent = `已掌握 ${ov.stats.mastered} / ${ov.stats.total} · 学习中 ${ov.stats.learning}`;
    }

    const cachedSet = new Set(ov.cachedTopicIds || []);
    listEl.innerHTML = (ov.catalog || []).map((group) => `
      <div class="card col stu-domain-card">
        <div class="row-between">
          <strong style="font-size:13.5px;">${escapeHtml(group.icon)} ${escapeHtml(group.domain)}</strong>
          <span class="text-xs text-muted">${group.topics.filter((t) => ov.progress[t.id] === 'mastered').length}/${group.topics.length}</span>
        </div>
        <div class="col" style="gap:6px;">
          ${group.topics.map((t) => {
            const st = ov.progress[t.id] || 'todo';
            const cls = [
              'stu-topic-item',
              sState.activeArchTopicId === t.id ? 'is-active' : '',
              st === 'mastered' ? 'is-mastered' : st === 'learning' ? 'is-learning' : ''
            ].filter(Boolean).join(' ');
            const stLabel = st === 'mastered' ? '✅ 已掌握' : st === 'learning' ? '📖 学习中' : '未学';
            return `
              <button type="button" class="${cls}" data-arch-topic="${escapeHtml(t.id)}">
                <div class="row-between" style="gap:6px; width:100%;">
                  <span class="fw-600" style="font-size:12.5px;">${escapeHtml(t.title)}</span>
                  <span class="text-xs text-muted" style="flex-shrink:0;">${cachedSet.has(t.id) ? '⚡' : ''}${stLabel}</span>
                </div>
                <div class="text-xs text-muted">${escapeHtml(t.brief)}</div>
              </button>
            `;
          }).join('')}
        </div>
      </div>
    `).join('');
  }

  async function openArchTopic(topicId, force = false) {
    sState.activeArchTopicId = topicId;
    renderArchCatalog();
    const card = $('#arch-detail-card');
    if (!card) return;
    card.innerHTML = '<div class="text-xs text-muted" style="padding:36px 12px; text-align:center;">✨ 首席架构师 AI 正在整理核心原理、架构拓扑图、生产踩坑与面试追问...</div>';

    try {
      const res = await fetch('/api/learning/arch/explain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topicId, force })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '生成架构精讲失败');
      if (data.overview) {
        sState.archOverview = data.overview;
        renderArchCatalog();
      }
      renderArchDetail(data.topic, data.detail, data.cached);
    } catch (err) {
      card.innerHTML = `<div class="text-xs" style="color:var(--danger, #ef4444); padding:20px;">加载失败：${escapeHtml(err.message)}</div>`;
      toast(err.message, 'error');
    }
  }

  function renderArchDetail(topic, detail, cached) {
    const card = $('#arch-detail-card');
    if (!card || !topic || !detail) return;
    const curStatus = sState.archOverview?.progress?.[topic.id] || 'learning';

    card.innerHTML = `
      <div class="row-between" style="gap:8px; flex-wrap:wrap; align-items:flex-start;">
        <div class="col" style="gap:4px;">
          <div class="row" style="gap:6px; align-items:center; flex-wrap:wrap;">
            <span class="tag">${escapeHtml(topic.domain || '架构师')}</span>
            <span class="tag">${escapeHtml(topic.level || '核心')}</span>
            ${cached ? '<span class="text-xs text-muted">⚡ 已缓存</span>' : `<span class="text-xs text-muted">${escapeHtml(detail.modelName || '')}</span>`}
          </div>
          <strong style="font-size:16px;">${escapeHtml(topic.title)}</strong>
        </div>
        <div class="row" style="gap:5px; flex-wrap:wrap;">
          <select id="arch-detail-status" data-topic-id="${escapeHtml(topic.id)}" style="width:auto; padding:4px 8px; font-size:12px;">
            <option value="todo" ${curStatus === 'todo' ? 'selected' : ''}>未学</option>
            <option value="learning" ${curStatus === 'learning' ? 'selected' : ''}>📖 学习中</option>
            <option value="mastered" ${curStatus === 'mastered' ? 'selected' : ''}>✅ 已掌握</option>
          </select>
          <button type="button" class="btn btn-outline btn-xs" data-arch-regen="${escapeHtml(topic.id)}">↻ 重新精讲</button>
        </div>
      </div>

      <div class="stu-section-box">
        <div class="fw-600" style="color:var(--primary);">💡 核心原理与设计本质</div>
        <div>${escapeHtml(detail.coreConcept)}</div>
      </div>

      ${detail.asciiDiagram ? `
        <div class="col" style="gap:5px;">
          <div class="text-xs fw-600">📐 分层与数据流拓扑</div>
          <pre class="stu-ascii-pre mono">${escapeHtml(detail.asciiDiagram)}</pre>
        </div>
      ` : ''}

      <div class="tr-examples-grid">
        <div class="stu-section-box">
          <div class="fw-600" style="color:#16a34a;">✅ 生产最佳实践</div>
          <ul>${(detail.bestPractices || []).map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>
        </div>
        <div class="stu-section-box">
          <div class="fw-600" style="color:#ef4444;">⚠️ 真实生产踩坑 TOP3</div>
          <ul>${(detail.pitfalls || []).map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>
        </div>
      </div>

      ${detail.tradeoffs ? `
        <div class="stu-section-box">
          <div class="fw-600" style="color:#d97706;">⚖️ 架构选型权衡（避免过度设计）</div>
          <div>${escapeHtml(detail.tradeoffs)}</div>
        </div>
      ` : ''}

      ${(detail.interviewQuestions || []).length ? `
        <div class="stu-section-box">
          <div class="fw-600">🎯 架构评审 / 面试高频追问</div>
          ${detail.interviewQuestions.map((qa, i) => `
            <div style="padding-top:4px; ${i > 0 ? 'border-top:1px dashed var(--border);' : ''}">
              <div class="fw-600">Q${i + 1}: ${escapeHtml(qa.q || '')}</div>
              <div class="text-muted">答：${escapeHtml(qa.a || '')}</div>
            </div>
          `).join('')}
        </div>
      ` : ''}
    `;
  }

  function renderArchDesignCases() {
    const sel = $('#arch-design-case');
    const hintEl = $('#arch-design-hint');
    const cases = sState.archOverview?.cases || [];
    if (!sel || !cases.length) return;
    if (!sel.options.length) {
      sel.innerHTML = cases.map((c) => `<option value="${escapeHtml(c.title)}">${escapeHtml(c.title)}</option>`).join('');
    }
    const syncHint = () => {
      const cur = cases.find((c) => c.title === sel.value);
      if (hintEl) hintEl.textContent = cur ? `💡 切入提示：${cur.hint}` : '';
    };
    syncHint();
    sel.onchange = () => {
      sState.designHistory = [];
      renderDesignThread();
      syncHint();
    };
  }

  function renderDesignThread() {
    const box = $('#arch-design-thread');
    if (!box) return;
    if (!sState.designHistory.length) {
      box.innerHTML = '<div class="text-xs text-muted" style="text-align:center; padding:32px 12px;">在下方写下你的架构设计思路，AI 首席架构师评审官将为你打分、挑刺并逐层追问！</div>';
      return;
    }
    box.innerHTML = sState.designHistory.map((item) => {
      if (item.role === 'user') {
        return `<div class="lrn-msg-bubble is-user"><div style="white-space:pre-wrap;">${escapeHtml(item.text)}</div></div>`;
      }
      const r = item.review || {};
      return `
        <div class="lrn-msg-bubble is-ai" style="max-width:94%;">
          <div class="row-between" style="gap:8px; flex-wrap:wrap;">
            <strong>🏛️ 首席架构师评审意见</strong>
            <span class="photo-score-badge">当前评分：${r.score || 0} / 100</span>
          </div>
          ${r.referenceArchitecture ? `<div style="white-space:pre-wrap;">${escapeHtml(r.referenceArchitecture)}</div>` : ''}
          ${r.asciiDiagram ? `<pre class="stu-ascii-pre mono">${escapeHtml(r.asciiDiagram)}</pre>` : ''}
          ${(r.strengths || []).length ? `<div class="text-xs"><strong style="color:#16a34a;">✅ 亮点：</strong>${r.strengths.map(escapeHtml).join('；')}</div>` : ''}
          ${(r.risks || []).length ? `<div class="text-xs"><strong style="color:#ef4444;">⚠️ 短板与隐患：</strong>${r.risks.map(escapeHtml).join('；')}</div>` : ''}
          ${r.suggestions ? `<div class="text-xs text-muted"><strong>改进建议：</strong>${escapeHtml(r.suggestions)}</div>` : ''}
          ${(r.followUpQuestions || []).length ? `
            <div class="lrn-polish-box">
              <div class="fw-600">🔥 评审官追问（你可以继续在下方回复）</div>
              ${r.followUpQuestions.map((q, i) => `<div>${i + 1}. ${escapeHtml(q)}</div>`).join('')}
            </div>
          ` : ''}
        </div>
      `;
    }).join('');
    box.scrollTop = box.scrollHeight;
  }

  async function submitSystemDesign({ wantReference = false } = {}) {
    const caseTitle = $('#arch-design-case')?.value || '';
    const inp = $('#arch-design-input');
    const userAnswer = (inp?.value || '').trim();
    if (!wantReference && !userAnswer) {
      toast('请先写下你的架构设计思路', 'warning');
      return;
    }
    const btn = wantReference ? $('#btn-arch-design-ref') : $('#btn-arch-design-submit');
    const orig = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '评审中...'; }

    if (!wantReference) {
      sState.designHistory.push({ role: 'user', text: userAnswer });
      if (inp) inp.value = '';
      renderDesignThread();
    }

    try {
      const res = await fetch('/api/learning/arch/design-review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          caseTitle,
          userAnswer,
          wantReference,
          history: sState.designHistory.map((x) => ({
            role: x.role,
            content: x.role === 'user' ? x.text : (x.review?.suggestions || x.review?.referenceArchitecture || '')
          }))
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '评审失败');
      sState.designHistory.push({ role: 'reviewer', review: data });
      renderDesignThread();
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = orig; }
    }
  }

  /* ==================== B. 摄影知识库 & 自动抓图 AI 拉片 + 评片室 ==================== */
  async function loadPhotoOverview() {
    try {
      const res = await fetch('/api/learning/photo/overview');
      if (!res.ok) return;
      sState.photoOverview = await res.json();
      renderPhotoMetaAndCatalog();
      renderPhotoGallery();
      renderMyCritiques();
    } catch (_) {}
  }

  function renderPhotoMetaAndCatalog() {
    const ov = sState.photoOverview;
    if (!ov) return;
    const studiedEl = $('#photo-studied-badge');
    const savedCntEl = $('#photo-saved-count');
    if (studiedEl) studiedEl.textContent = `已拉片学习 ${ov.studiedCount || 0} 张`;
    if (savedCntEl) savedCntEl.textContent = String((ov.savedGallery || []).length);

    const themeSel = $('#photo-discover-theme');
    if (themeSel && !themeSel.options.length && Array.isArray(ov.themes)) {
      themeSel.innerHTML = ov.themes.map((t) => `<option value="${escapeHtml(t.key)}">${escapeHtml(t.label)}</option>`).join('');
    }

    const listEl = $('#photo-catalog-list');
    if (!listEl) return;
    const cachedSet = new Set(ov.cachedTopicIds || []);
    listEl.innerHTML = (ov.catalog || []).map((t) => {
      const st = ov.progress[t.id] || 'todo';
      const cls = [
        'stu-topic-item',
        sState.activePhotoTopicId === t.id ? 'is-active' : '',
        st === 'mastered' ? 'is-mastered' : st === 'learning' ? 'is-learning' : ''
      ].filter(Boolean).join(' ');
      const stLabel = st === 'mastered' ? '✅ 已掌握' : st === 'learning' ? '📖 学习中' : '未学';
      return `
        <button type="button" class="${cls}" data-photo-topic="${escapeHtml(t.id)}">
          <div class="row-between" style="gap:6px; width:100%;">
            <span class="fw-600" style="font-size:12.5px;">[${escapeHtml(t.tag)}] ${escapeHtml(t.title)}</span>
            <span class="text-xs text-muted" style="flex-shrink:0;">${cachedSet.has(t.id) ? '⚡' : ''}${stLabel}</span>
          </div>
          <div class="text-xs text-muted">${escapeHtml(t.brief)}</div>
        </button>
      `;
    }).join('');
  }

  async function discoverNextMasterPhoto() {
    if (sState.discoverLoading) return;
    sState.discoverLoading = true;
    const runBtn = $('#btn-photo-discover-run');
    const stage = $('#photo-discover-stage');
    const theme = $('#photo-discover-theme')?.value || 'featured';
    if (runBtn) { runBtn.disabled = true; runBtn.textContent = '抓取与 AI 拉片中...'; }
    if (stage) {
      stage.innerHTML = '<div class="text-xs text-muted" style="text-align:center; padding:48px 16px;">🎞️ 正在从全球精选摄影图库拉取高清大片，并调用视觉大模型拆解构图、用光与复刻技法（约 5~15 秒）...</div>';
    }

    try {
      const res = await fetch('/api/learning/photo/discover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ theme })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '拉片解析失败');
      sState.currentDiscoverPhoto = data.item;
      if (sState.photoOverview) {
        sState.photoOverview.studiedCount = data.studiedCount;
        renderPhotoMetaAndCatalog();
      }
      renderDiscoverPhotoStage(data.item);
    } catch (err) {
      if (stage) {
        stage.innerHTML = `<div class="text-xs" style="color:var(--danger, #ef4444); padding:24px; text-align:center;">拉片失败：${escapeHtml(err.message)}</div>`;
      }
      toast(err.message, 'error');
    } finally {
      sState.discoverLoading = false;
      if (runBtn) { runBtn.disabled = false; runBtn.textContent = '✨ 抓取并解析一张大片'; }
    }
  }

  function renderDiscoverPhotoStage(item) {
    const stage = $('#photo-discover-stage');
    if (!stage || !item) return;
    const a = item.analysis || {};
    const imgSrc = item.imageDataUrl || item.imageUrl;

    stage.innerHTML = `
      <div class="photo-discover-layout">
        <div class="photo-frame-box">
          <img class="photo-frame-img" src="${escapeHtml(imgSrc)}" alt="${escapeHtml(item.title)}" data-photo-zoom="1" />
          <div class="photo-frame-meta">
            <div class="row-between" style="gap:6px; flex-wrap:wrap;">
              <strong style="font-size:13.5px;">${escapeHtml(item.title)}</strong>
              <span class="tag">${escapeHtml(item.source || '精选摄影')}</span>
            </div>
            <div class="text-xs text-muted">${escapeHtml(item.credit || '')} · 点击图片可高清放大</div>
            <div class="row" style="gap:8px; margin-top:6px; flex-wrap:wrap;">
              <button type="button" id="btn-photo-save-insp" class="btn btn-secondary btn-xs">⭐ 收藏到灵感库</button>
              <button type="button" id="btn-photo-next-discover" class="btn btn-primary btn-xs">⏭ 学完了，看下一张大片</button>
            </div>
          </div>
        </div>

        <div class="col" style="gap:10px;">
          <div class="row-between" style="gap:8px; flex-wrap:wrap; align-items:center;">
            <div class="row" style="gap:6px; align-items:center;">
              <span class="tag">${escapeHtml(a.styleTag || '大片拉片')}</span>
              <span class="photo-score-badge">参考分 ${a.score || 90}</span>
            </div>
            <span class="text-xs text-muted">${escapeHtml(item.modelName || '')}${item.ms ? ` · ${(item.ms / 1000).toFixed(1)}s` : ''}</span>
          </div>

          ${a.oneLineSummary ? `<div class="fw-600" style="font-size:14.5px; color:var(--primary);">✨ ${escapeHtml(a.oneLineSummary)}</div>` : ''}

          <div class="stu-section-box">
            <div class="fw-600">📐 构图拆解</div>
            <div>${escapeHtml(a.composition || '')}</div>
          </div>

          <div class="stu-section-box">
            <div class="fw-600">☀️ 用光与色彩</div>
            <div>${escapeHtml(a.lightingAndColor || '')}</div>
          </div>

          <div class="stu-section-box">
            <div class="fw-600">📷 推测拍摄参数思路</div>
            <div>${escapeHtml(a.estimatedParams || '')}</div>
          </div>

          ${(a.howToRecreate || []).length ? `
            <div class="stu-section-box">
              <div class="fw-600" style="color:#16a34a;">🎯 普通人怎么拍出类似大片（复刻指南）</div>
              <ol>${a.howToRecreate.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ol>
            </div>
          ` : ''}

          ${a.postProcessing ? `
            <div class="stu-section-box">
              <div class="fw-600">🎨 后期调色方向</div>
              <div>${escapeHtml(a.postProcessing)}</div>
            </div>
          ` : ''}

          ${a.takeaway ? `<div class="text-xs" style="padding:8px 10px; border-radius:8px; background:rgba(37,99,235,0.1); color:var(--text);">💎 <strong>本图黄金法则：</strong>${escapeHtml(a.takeaway)}</div>` : ''}
        </div>
      </div>
    `;
  }

  function renderPhotoGallery() {
    const grid = $('#photo-gallery-grid');
    const list = sState.photoOverview?.savedGallery || [];
    if (!grid) return;
    if (!list.length) {
      grid.innerHTML = '<div class="card text-xs text-muted" style="grid-column:1/-1; text-align:center; padding:36px 12px;">还没有收藏过摄影大片，去「🎞️ 大片自动拉片」遇到喜欢的作品点击「⭐ 收藏到灵感库」吧！</div>';
      return;
    }
    grid.innerHTML = list.map((it) => {
      const src = it.imageUrl || it.thumbnail;
      const a = it.analysis || {};
      return `
        <article class="card photo-gallery-card">
          <img class="photo-gallery-thumb" src="${escapeHtml(src)}" alt="${escapeHtml(it.title)}" data-photo-zoom="1" />
          <div class="col" style="padding:10px 12px; gap:6px;">
            <div class="row-between" style="gap:6px;">
              <strong style="font-size:13px;" class="truncate">${escapeHtml(it.title)}</strong>
              <button type="button" class="btn btn-ghost-danger btn-xs" data-insp-del="${escapeHtml(it.id)}">删</button>
            </div>
            ${a.oneLineSummary ? `<div class="text-xs" style="color:var(--primary);">${escapeHtml(a.oneLineSummary)}</div>` : ''}
            ${a.takeaway ? `<div class="text-xs text-muted">💎 ${escapeHtml(a.takeaway)}</div>` : ''}
          </div>
        </article>
      `;
    }).join('');
  }

  function renderMyCritiques() {
    const box = $('#photo-critique-list');
    const list = sState.photoOverview?.myCritiques || [];
    if (!box) return;
    if (!list.length) {
      box.innerHTML = '<div class="card text-xs text-muted" style="text-align:center; padding:32px 12px;">暂无个人评片记录。以后出门拍到满意或拿不准的照片，随时传上来让 AI 帮你点评改进！</div>';
      return;
    }
    box.innerHTML = list.map((it) => {
      const a = it.analysis || {};
      return `
        <article class="card photo-discover-layout" style="padding:14px;">
          <div class="photo-frame-box">
            <img class="photo-frame-img" style="max-height:360px;" src="${escapeHtml(it.imageDataUrl)}" alt="${escapeHtml(it.title)}" data-photo-zoom="1" />
            <div class="photo-frame-meta">
              <div class="row-between">
                <strong style="font-size:13px;">${escapeHtml(it.title)}</strong>
                <button type="button" class="btn btn-ghost-danger btn-xs" data-crit-del="${escapeHtml(it.id)}">删除</button>
              </div>
              <div class="text-xs text-muted">${new Date(it.createdAt).toLocaleString()}</div>
            </div>
          </div>
          <div class="col" style="gap:8px;">
            <div class="row-between">
              <span class="photo-score-badge">综合得分：${a.score || 80} / 100</span>
              <span class="text-xs text-muted">${escapeHtml(it.modelName || '')}</span>
            </div>
            ${a.oneLineSummary ? `<div class="fw-600" style="color:var(--primary);">${escapeHtml(a.oneLineSummary)}</div>` : ''}
            <div class="stu-section-box">
              <div><strong>📐 构图：</strong>${escapeHtml(a.composition || '')}</div>
              <div><strong>☀️ 光影色彩：</strong>${escapeHtml(a.lightingAndColor || '')}</div>
              <div><strong>🎭 叙事与主体：</strong>${escapeHtml(a.storytelling || '')}</div>
            </div>
            ${(a.improvementSteps || []).length ? `
              <div class="stu-section-box">
                <div class="fw-600" style="color:#d97706;">🚀 立即可做的改进建议</div>
                <ol>${a.improvementSteps.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ol>
              </div>
            ` : ''}
            ${a.postProcessing ? `<div class="text-xs text-muted">🎨 <strong>后期建议：</strong>${escapeHtml(a.postProcessing)}</div>` : ''}
          </div>
        </article>
      `;
    }).join('');
  }

  async function openPhotoTopic(topicId, force = false) {
    sState.activePhotoTopicId = topicId;
    renderPhotoMetaAndCatalog();
    const card = $('#photo-detail-card');
    if (!card) return;
    card.innerHTML = '<div class="text-xs text-muted" style="padding:36px 12px; text-align:center;">✨ AI 摄影导师正在整理实战原理、手机平替技巧与实拍作业...</div>';

    try {
      const res = await fetch('/api/learning/photo/explain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topicId, force })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '加载摄影精讲失败');
      if (data.overview) {
        sState.photoOverview = data.overview;
        renderPhotoMetaAndCatalog();
      }
      const d = data.detail;
      const curSt = sState.photoOverview?.progress?.[topicId] || 'learning';
      card.innerHTML = `
        <div class="row-between" style="gap:8px; flex-wrap:wrap;">
          <strong style="font-size:15px;">${escapeHtml(data.topic.title)}</strong>
          <div class="row" style="gap:6px;">
            <select id="photo-detail-status" data-topic-id="${escapeHtml(topicId)}" style="width:auto; padding:4px 8px; font-size:12px;">
              <option value="todo" ${curSt === 'todo' ? 'selected' : ''}>未学</option>
              <option value="learning" ${curSt === 'learning' ? 'selected' : ''}>📖 学习中</option>
              <option value="mastered" ${curSt === 'mastered' ? 'selected' : ''}>✅ 已掌握</option>
            </select>
            <button type="button" class="btn btn-outline btn-xs" data-photo-regen="${escapeHtml(topicId)}">↻ 重新生成</button>
          </div>
        </div>
        <div class="stu-section-box"><div class="fw-600" style="color:var(--primary);">💡 核心原理</div><div>${escapeHtml(d.coreConcept)}</div></div>
        <div class="stu-section-box"><div class="fw-600" style="color:#16a34a;">🎯 实战步骤</div><ol>${(d.actionSteps || []).map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ol></div>
        <div class="stu-section-box"><div class="fw-600" style="color:#ef4444;">⚠️ 新手常见误区</div><ul>${(d.commonMistakes || []).map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul></div>
        ${d.phoneTip ? `<div class="stu-section-box"><div class="fw-600">📱 手机拍摄平替技巧</div><div>${escapeHtml(d.phoneTip)}</div></div>` : ''}
        ${d.practiceMission ? `<div class="text-xs" style="padding:8px 10px; border-radius:8px; background:rgba(34,197,94,0.12);">📸 <strong>5 分钟实拍作业：</strong>${escapeHtml(d.practiceMission)}</div>` : ''}
      `;
    } catch (err) {
      card.innerHTML = `<div class="text-xs" style="color:var(--danger, #ef4444); padding:20px;">加载失败：${escapeHtml(err.message)}</div>`;
      toast(err.message, 'error');
    }
  }

  /* ==================== 事件绑定 ==================== */
  function bindStudioEvents() {
    // 架构师子视图切换
    $$('.arch-sub-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sub = btn.dataset.archSub;
        $$('.arch-sub-btn').forEach((b) => { b.dataset.active = String(b.dataset.archSub === sub); });
        $('#arch-view-map')?.classList.toggle('hidden', sub !== 'map');
        $('#arch-view-design')?.classList.toggle('hidden', sub !== 'design');
      });
    });

    $('#arch-catalog-list')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-arch-topic]');
      if (btn) openArchTopic(btn.dataset.archTopic, false);
    });
    $('#arch-detail-card')?.addEventListener('click', (e) => {
      const regen = e.target.closest('button[data-arch-regen]');
      if (regen) openArchTopic(regen.dataset.archRegen, true);
    });
    $('#arch-detail-card')?.addEventListener('change', async (e) => {
      const sel = e.target.closest('#arch-detail-status');
      if (!sel) return;
      const res = await fetch('/api/learning/arch/progress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topicId: sel.dataset.topicId, status: sel.value })
      });
      if (res.ok) {
        sState.archOverview = await res.json();
        renderArchCatalog();
        toast('已更新专题掌握状态', 'success');
      }
    });

    $('#arch-design-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      submitSystemDesign({ wantReference: false });
    });
    $('#btn-arch-design-ref')?.addEventListener('click', () => submitSystemDesign({ wantReference: true }));
    $('#btn-arch-design-reset')?.addEventListener('click', () => {
      sState.designHistory = [];
      renderDesignThread();
    });

    // 摄影子视图切换
    $$('.photo-sub-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sub = btn.dataset.photoSub;
        $$('.photo-sub-btn').forEach((b) => { b.dataset.active = String(b.dataset.photoSub === sub); });
        ['discover', 'critique', 'knowledge', 'gallery'].forEach((k) => {
          $(`#photo-view-${k}`)?.classList.toggle('hidden', k !== sub);
        });
      });
    });

    $('#btn-photo-discover-run')?.addEventListener('click', discoverNextMasterPhoto);
    $('#photo-discover-stage')?.addEventListener('click', async (e) => {
      if (e.target.closest('#btn-photo-next-discover')) {
        discoverNextMasterPhoto();
        return;
      }
      if (e.target.closest('#btn-photo-save-insp') && sState.currentDiscoverPhoto) {
        try {
          const res = await fetch('/api/learning/photo/inspirations', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(sState.currentDiscoverPhoto)
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || '收藏失败');
          if (sState.photoOverview) {
            sState.photoOverview.savedGallery = data.savedGallery || [];
            renderPhotoMetaAndCatalog();
            renderPhotoGallery();
          }
          toast(data.duplicated ? '这张作品已在灵感库中' : '已收藏到摄影灵感库', 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }
      const zoomImg = e.target.closest('img[data-photo-zoom]');
      if (zoomImg) openImageLightbox(zoomImg.src);
    });

    $('#photo-gallery-grid')?.addEventListener('click', async (e) => {
      const del = e.target.closest('button[data-insp-del]');
      if (del) {
        const res = await fetch(`/api/learning/photo/inspirations/${encodeURIComponent(del.dataset.inspDel)}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (res.ok && sState.photoOverview) {
          sState.photoOverview.savedGallery = data.savedGallery || [];
          renderPhotoMetaAndCatalog();
          renderPhotoGallery();
          toast('已从灵感库移除');
        }
        return;
      }
      const zoomImg = e.target.closest('img[data-photo-zoom]');
      if (zoomImg) openImageLightbox(zoomImg.src);
    });

    // 上传个人照片 AI 评片
    $('#photo-critique-file')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      const loadingEl = $('#photo-critique-loading');
      loadingEl?.classList.remove('hidden');
      try {
        const imageDataUrl = await compressImageFileToDataUrl(file, 1280);
        const title = $('#photo-critique-title')?.value.trim() || file.name.replace(/\.[^.]+$/, '');
        const res = await fetch('/api/learning/photo/critique', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ imageDataUrl, title })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'AI 评片失败');
        if (sState.photoOverview) {
          sState.photoOverview.myCritiques = data.myCritiques || [];
          renderMyCritiques();
        }
        if ($('#photo-critique-title')) $('#photo-critique-title').value = '';
        toast(`AI 评片完成！得分 ${data.item?.analysis?.score || 80} 分`, 'success');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        loadingEl?.classList.add('hidden');
      }
    });

    $('#photo-critique-list')?.addEventListener('click', async (e) => {
      const del = e.target.closest('button[data-crit-del]');
      if (del) {
        const res = await fetch(`/api/learning/photo/critique/${encodeURIComponent(del.dataset.critDel)}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (res.ok && sState.photoOverview) {
          sState.photoOverview.myCritiques = data.myCritiques || [];
          renderMyCritiques();
          toast('已删除该评片记录');
        }
        return;
      }
      const zoomImg = e.target.closest('img[data-photo-zoom]');
      if (zoomImg) openImageLightbox(zoomImg.src);
    });

    // 摄影知识库 & 场景参数速查
    $('#photo-catalog-list')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-photo-topic]');
      if (btn) openPhotoTopic(btn.dataset.photoTopic, false);
    });
    $('#photo-detail-card')?.addEventListener('click', (e) => {
      const regen = e.target.closest('button[data-photo-regen]');
      if (regen) openPhotoTopic(regen.dataset.photoRegen, true);
    });
    $('#photo-detail-card')?.addEventListener('change', async (e) => {
      const sel = e.target.closest('#photo-detail-status');
      if (!sel) return;
      const res = await fetch('/api/learning/photo/progress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topicId: sel.dataset.topicId, status: sel.value })
      });
      if (res.ok) {
        sState.photoOverview = await res.json();
        renderPhotoMetaAndCatalog();
        toast('已更新摄影知识点状态', 'success');
      }
    });

    $('#photo-params-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const scene = $('#photo-params-scene')?.value.trim() || '';
      const gear = $('#photo-params-gear')?.value.trim() || '微单或手机';
      if (!scene) { toast('请先输入你想拍摄的场景', 'warning'); return; }
      const btn = $('#btn-photo-params-run');
      const box = $('#photo-params-result');
      if (btn) { btn.disabled = true; btn.textContent = '生成中...'; }
      try {
        const res = await fetch('/api/learning/photo/params', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scene, gear })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '生成失败');
        if (box) {
          box.classList.remove('hidden');
          box.innerHTML = `
            <div class="tr-examples-grid">
              <div class="stu-section-box">
                <div><strong>🔵 建议光圈：</strong>${escapeHtml(data.aperture || '')}</div>
                <div><strong>⚡ 建议快门：</strong>${escapeHtml(data.shutter || '')}</div>
                <div><strong>🌙 建议 ISO：</strong>${escapeHtml(data.iso || '')}</div>
                <div><strong>🎯 测光对焦：</strong>${escapeHtml(data.meteringAndFocus || '')}</div>
              </div>
              <div class="stu-section-box">
                <div class="fw-600" style="color:var(--primary);">📐 机位与构图要点</div>
                <ul>${(data.compositionTips || []).map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>
                ${data.postTip ? `<div class="text-xs text-muted">🎨 后期：${escapeHtml(data.postTip)}</div>` : ''}
              </div>
            </div>
          `;
        }
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = '生成参数与构图建议'; }
      }
    });

    // 切入对应学习中心 Tab 时懒加载数据
    window.addEventListener('omnidesk:learning-tab', (e) => {
      const tab = e.detail?.tab;
      if (tab === 'arch' && !sState.archOverview) loadArchOverview();
      if (tab === 'photo' && !sState.photoOverview) loadPhotoOverview();
    });
  }

  bindStudioEvents();
})();
