// =========================================================================
// OmniDesk - 快速翻译（双模式 + Alt+T 全局弹窗）& 学习中心（英语生词 SM-2 + AI 口语陪练）
// =========================================================================
(function initLearningModule() {
  const LS_TTS_ENGINE = 'omnidesk_learning_tts_engine';
  const LS_HOME_BAR_MODE = 'omnidesk_home_bar_mode';

  const LANG_SPEECH_MAP = {
    en: 'en-US',
    zh: 'zh-CN',
    ja: 'ja-JP',
    ko: 'ko-KR',
    fr: 'fr-FR',
    de: 'de-DE',
    es: 'es-ES'
  };

  const LANG_NAME_MAP = {
    zh: '中文',
    en: '英语',
    ja: '日语',
    ko: '韩语',
    fr: '法语',
    de: '德语',
    es: '西班牙语'
  };

  const lState = {
    activeTab: 'vocab', // vocab | speaking | history | tracks
    ttsEngine: localStorage.getItem(LS_TTS_ENGINE) || 'browser', // browser | ai-tts
    vocab: [],
    vocabFilter: 'all', // all | due | mastered
    vocabSearch: '',
    flashcardFlipped: false,
    translations: [],
    historySearch: '',
    summary: null,
    speakingMessages: [], // { role: 'ai'|'user', text, zh, polish, ts }
    speakingBusy: false,
    recognition: null,
    isRecording: false,
    activeAudio: null,
    lastHomeRecord: null,
    lastModalRecord: null
  };

  // ==================== 统一语音朗读（默认浏览器免费语音，支持切换 OmniDesk TTS 大模型） ====================
  function speakWithBrowser(text, langCode = 'en') {
    if (!('speechSynthesis' in window)) {
      toast('当前浏览器不支持原生语音朗读', 'warning');
      return;
    }
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(String(text || '').trim());
      utter.lang = LANG_SPEECH_MAP[langCode] || 'en-US';
      utter.rate = langCode === 'en' ? 0.96 : 1.0;
      window.speechSynthesis.speak(utter);
    } catch (err) {
      console.warn('[SpeechSynthesis Error]', err);
    }
  }

  async function speakText(text, langCode = 'en') {
    const clean = String(text || '').trim();
    if (!clean) return;

    if (lState.ttsEngine === 'ai-tts') {
      try {
        if (lState.activeAudio) {
          lState.activeAudio.pause();
          lState.activeAudio = null;
        }
        const res = await fetch('/api/ai/media/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ input: clean, text: clean })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.asset?.url) {
          throw new Error(data.error || '未配置 TTS 语音模型');
        }
        const audio = new Audio(data.asset.url);
        lState.activeAudio = audio;
        await audio.play();
        return;
      } catch (err) {
        toast(`TTS 大模型不可用（${err.message}），已自动切换浏览器免费语音朗读`, 'warning');
      }
    }
    speakWithBrowser(clean, langCode);
  }

  function detectForeignLang(record) {
    if (!record) return 'en';
    if (record.targetLang && record.targetLang !== 'zh') return record.targetLang;
    if (record.sourceLang && record.sourceLang !== 'zh') return record.sourceLang;
    return 'en';
  }

  // ==================== 统计与侧边栏同步 ====================
  function updateSummaryUI(summary) {
    if (!summary) return;
    lState.summary = summary;
    const badge = $('#sidebar-learning-count');
    if (badge) badge.textContent = String(summary.dueCount || 0);

    const setEl = (sel, val) => { const el = $(sel); if (el) el.textContent = val; };
    setEl('#lrn-stat-streak', `${summary.streakDays || 0} 天`);
    setEl('#lrn-stat-due', `${summary.dueCount || 0} 词`);
    setEl('#lrn-stat-total', `${summary.vocabTotal || 0} 词`);
    setEl('#lrn-stat-mastered', `${summary.masteredCount || 0} 词`);
    const todayTotal = (summary.today?.reviews || 0) + (summary.today?.speaking || 0);
    setEl('#lrn-stat-today', `${todayTotal} 次`);
  }

  async function apiFetchSummary() {
    try {
      const res = await fetch('/api/learning/summary');
      if (!res.ok) return;
      updateSummaryUI(await res.json());
    } catch (_) {}
  }

  async function apiFetchVocab() {
    try {
      const res = await fetch('/api/learning/vocab');
      if (!res.ok) return;
      const data = await res.json();
      lState.vocab = Array.isArray(data.items) ? data.items : [];
      if (data.summary) updateSummaryUI(data.summary);
      renderFlashcard();
      renderVocabList();
    } catch (_) {}
  }

  async function apiFetchTranslations() {
    try {
      const res = await fetch('/api/learning/translations');
      if (!res.ok) return;
      const data = await res.json();
      lState.translations = Array.isArray(data.items) ? data.items : [];
      renderTranslationHistory();
    } catch (_) {}
  }

  async function apiSaveVocab(payload) {
    const res = await fetch('/api/learning/vocab', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '保存生词失败');
    lState.vocab = data.items || lState.vocab;
    if (data.summary) updateSummaryUI(data.summary);
    renderFlashcard();
    renderVocabList();
    return data;
  }

  // ==================== 翻译结果卡片渲染（主页与全局弹窗共用） ====================
  function buildVocabPayloadFromTranslation(record) {
    const isTargetForeign = record.targetLang && record.targetLang !== 'zh';
    return {
      term: isTargetForeign ? record.translation : record.sourceText,
      meaning: isTargetForeign ? record.sourceText : record.translation,
      phonetic: record.phonetic || '',
      lang: detectForeignLang(record),
      tag: '翻译收藏',
      writtenExamples: record.writtenExamples || [],
      spokenExamples: record.spokenExamples || [],
      usageTip: record.usageTip || '',
      source: 'translate'
    };
  }

  function renderTranslationResult(containerEl, record, { closable = false, scope = 'home' } = {}) {
    if (!containerEl) return;
    if (!record) {
      containerEl.classList.add('hidden');
      containerEl.innerHTML = '';
      return;
    }

    const foreignLang = detectForeignLang(record);
    const speakTargetText = record.targetLang !== 'zh' ? record.translation : record.sourceText;
    const srcLabel = LANG_NAME_MAP[record.sourceLang] || record.sourceLang || '自动';
    const tgtLabel = LANG_NAME_MAP[record.targetLang] || record.targetLang || '目标语';

    const phrasesHtml = (record.keyPhrases || []).length
      ? `<div class="tr-phrases-row">
          ${record.keyPhrases.map((p, idx) => `
            <span class="tr-phrase-chip">
              <strong>${escapeHtml(p.phrase)}</strong>
              ${p.phonetic ? `<span class="text-xs text-muted mono">${escapeHtml(p.phonetic)}</span>` : ''}
              <span class="text-xs text-muted">${escapeHtml(p.meaning)}</span>
              <button type="button" class="btn btn-outline btn-xs" style="padding:1px 5px; font-size:11px;" data-tr-speak="${escapeHtml(p.phrase)}" data-tr-lang="${escapeHtml(foreignLang)}" title="朗读">🔊</button>
              <button type="button" class="btn btn-outline btn-xs" style="padding:1px 5px; font-size:11px;" data-tr-save-phrase="${idx}" data-tr-scope="${scope}" title="收藏到生词本">⭐</button>
            </span>
          `).join('')}
        </div>`
      : '';

    const renderExList = (list) => (list || []).length
      ? list.map((ex) => `
          <div class="tr-ex-item">
            <div class="row-between" style="gap:6px; align-items:flex-start;">
              <span style="font-size:12.5px; line-height:1.45; color:var(--text);">${escapeHtml(ex.text)}</span>
              <button type="button" class="btn btn-outline btn-xs" style="padding:1px 6px; flex-shrink:0;" data-tr-speak="${escapeHtml(ex.text)}" data-tr-lang="${escapeHtml(foreignLang)}" title="朗读例句">🔊</button>
            </div>
            ${ex.zh ? `<div class="text-xs text-muted">${escapeHtml(ex.zh)}</div>` : ''}
          </div>
        `).join('')
      : '<div class="text-xs text-muted">暂无例句</div>';

    containerEl.innerHTML = `
      <div class="row-between" style="gap:8px; flex-wrap:wrap; align-items:flex-start;">
        <div class="col" style="gap:3px; flex:1; min-width:200px;">
          <div class="row" style="gap:6px; flex-wrap:wrap; align-items:center;">
            <span class="tag">${escapeHtml(srcLabel)} → ${escapeHtml(tgtLabel)}</span>
            ${record.phonetic ? `<span class="text-xs text-muted mono">${escapeHtml(record.phonetic)}</span>` : ''}
            ${record.modelName ? `<span class="text-xs text-muted">· ${escapeHtml(record.modelName)}${record.ms ? ` (${(record.ms / 1000).toFixed(1)}s)` : ''}</span>` : ''}
          </div>
          <div class="tr-main-translation">${escapeHtml(record.translation)}</div>
        </div>
        <div class="row" style="gap:5px; flex-wrap:wrap; flex-shrink:0;">
          <button type="button" class="btn btn-outline btn-xs" data-tr-speak="${escapeHtml(speakTargetText)}" data-tr-lang="${escapeHtml(foreignLang)}">🔊 朗读</button>
          <button type="button" class="btn btn-outline btn-xs" data-tr-copy="${escapeHtml(record.translation)}">📋 复制</button>
          <button type="button" class="btn btn-secondary btn-xs" data-tr-save-main="${scope}">⭐ 存生词本</button>
          ${closable ? '<button type="button" class="btn btn-outline btn-xs" data-tr-close="1" title="收起结果">收起</button>' : ''}
        </div>
      </div>
      ${phrasesHtml}
      <div class="tr-examples-grid">
        <div class="tr-ex-col">
          <div class="text-xs fw-600" style="color:var(--primary);">📝 常用书面例句（正式 / 邮件 / 文档）</div>
          ${renderExList(record.writtenExamples)}
        </div>
        <div class="tr-ex-col">
          <div class="text-xs fw-600" style="color:#16a34a;">💬 常用口语例句（日常 / 对话 / 开会）</div>
          ${renderExList(record.spokenExamples)}
        </div>
      </div>
      ${record.usageTip ? `<div class="text-xs text-muted">💡 <strong>用法提示：</strong>${escapeHtml(record.usageTip)}</div>` : ''}
    `;
    containerEl.classList.remove('hidden');
  }

  async function runTranslateFlow({ text, targetLang, resultEl, btnEl, scope, closable }) {
    const raw = String(text || '').trim();
    if (!raw) {
      toast('请先输入需要翻译的内容', 'warning');
      return;
    }
    const origText = btnEl ? btnEl.textContent : '';
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = '翻译中...';
    }
    if (resultEl) {
      resultEl.classList.remove('hidden');
      resultEl.innerHTML = '<div class="text-xs text-muted" style="padding:10px 4px;">✨ 正在调用 AI 生成精准译文及书面/口语例句...</div>';
    }
    try {
      const res = await fetch('/api/learning/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: raw, targetLang })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '翻译失败');
      const rec = data.record;
      if (scope === 'home') lState.lastHomeRecord = rec;
      else lState.lastModalRecord = rec;
      renderTranslationResult(resultEl, rec, { closable, scope });
      if (data.summary) updateSummaryUI(data.summary);
      apiFetchTranslations();
    } catch (err) {
      if (resultEl) {
        resultEl.innerHTML = `<div class="text-xs" style="color:var(--danger, #ef4444);">翻译失败：${escapeHtml(err.message)}</div>`;
      }
      toast(err.message, 'error');
    } finally {
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = origText || '翻译';
      }
    }
  }

  // ==================== SM-2 翻卡复习 & 生词本渲染 ====================
  function getDueVocabQueue() {
    const now = Date.now();
    return lState.vocab
      .filter((v) => !v.mastered && (Number(v.nextReviewAt) || 0) <= now)
      .sort((a, b) => (a.nextReviewAt || 0) - (b.nextReviewAt || 0));
  }

  function formatNextReviewHint(ms) {
    const diff = (Number(ms) || 0) - Date.now();
    if (diff <= 0) return '现在待复习';
    const mins = Math.ceil(diff / 60000);
    if (mins < 60) return `${mins} 分钟后复习`;
    const hours = Math.ceil(mins / 60);
    if (hours < 24) return `${hours} 小时后复习`;
    const days = Math.ceil(hours / 24);
    return `${days} 天后复习`;
  }

  function renderFlashcard() {
    const stage = $('#lrn-flashcard-stage');
    const badge = $('#lrn-review-queue-badge');
    if (!stage) return;

    const queue = getDueVocabQueue();
    if (badge) badge.textContent = `待复习 ${queue.length}`;

    if (!queue.length) {
      lState.flashcardFlipped = false;
      stage.innerHTML = `
        <div class="col" style="align-items:center; justify-content:center; gap:8px; padding:18px 8px; text-align:center;">
          <div style="font-size:26px;">🎉</div>
          <div class="fw-600">太棒了！当前所有待复习生词已完成</div>
          <div class="text-xs text-muted">
            你可以使用「🌐 快速翻译」一键收藏新表达，或点击右上角「✨ AI 生成词包」按主题扩充词汇库。
          </div>
        </div>
      `;
      return;
    }

    const card = queue[0];
    const lang = card.lang || 'en';
    const exWritten = (card.writtenExamples || [])[0];
    const exSpoken = (card.spokenExamples || [])[0];

    if (!lState.flashcardFlipped) {
      stage.innerHTML = `
        <div class="row-between" style="align-items:center; gap:8px;">
          <span class="tag">${escapeHtml(card.tag || '日常')}</span>
          <span class="text-xs text-muted">队列剩余 ${queue.length} 词 · 已复习 ${card.reviewCount || 0} 次</span>
        </div>
        <div class="col" style="align-items:center; gap:8px; padding:14px 0;">
          <div class="lrn-fc-term">${escapeHtml(card.term)}</div>
          ${card.phonetic ? `<div class="text-xs text-muted mono">${escapeHtml(card.phonetic)}</div>` : ''}
          <button type="button" class="btn btn-outline btn-xs" data-tr-speak="${escapeHtml(card.term)}" data-tr-lang="${escapeHtml(lang)}">🔊 听发音</button>
        </div>
        <div class="row" style="justify-content:center;">
          <button type="button" id="btn-lrn-fc-flip" class="btn btn-primary" style="min-width:180px;">查看释义与例句</button>
        </div>
      `;
    } else {
      stage.innerHTML = `
        <div class="row-between" style="align-items:center; gap:8px;">
          <div class="row" style="gap:8px; align-items:baseline; flex-wrap:wrap;">
            <strong style="font-size:19px;">${escapeHtml(card.term)}</strong>
            ${card.phonetic ? `<span class="text-xs text-muted mono">${escapeHtml(card.phonetic)}</span>` : ''}
            <button type="button" class="btn btn-outline btn-xs" data-tr-speak="${escapeHtml(card.term)}" data-tr-lang="${escapeHtml(lang)}">🔊</button>
          </div>
          <span class="tag">${escapeHtml(card.tag || '日常')}</span>
        </div>
        <div style="font-size:15px; font-weight:600; color:var(--primary);">${escapeHtml(card.meaning)}</div>
        ${(exWritten || exSpoken) ? `
          <div class="tr-examples-grid">
            ${exWritten ? `
              <div class="tr-ex-col">
                <div class="text-xs fw-600" style="color:var(--primary);">📝 书面例句</div>
                <div class="row-between" style="gap:6px;">
                  <span class="text-xs">${escapeHtml(exWritten.text)}</span>
                  <button type="button" class="btn btn-outline btn-xs" style="padding:1px 5px;" data-tr-speak="${escapeHtml(exWritten.text)}" data-tr-lang="${escapeHtml(lang)}">🔊</button>
                </div>
                ${exWritten.zh ? `<div class="text-xs text-muted">${escapeHtml(exWritten.zh)}</div>` : ''}
              </div>
            ` : ''}
            ${exSpoken ? `
              <div class="tr-ex-col">
                <div class="text-xs fw-600" style="color:#16a34a;">💬 口语例句</div>
                <div class="row-between" style="gap:6px;">
                  <span class="text-xs">${escapeHtml(exSpoken.text)}</span>
                  <button type="button" class="btn btn-outline btn-xs" style="padding:1px 5px;" data-tr-speak="${escapeHtml(exSpoken.text)}" data-tr-lang="${escapeHtml(lang)}">🔊</button>
                </div>
                ${exSpoken.zh ? `<div class="text-xs text-muted">${escapeHtml(exSpoken.zh)}</div>` : ''}
              </div>
            ` : ''}
          </div>
        ` : ''}
        ${card.usageTip ? `<div class="text-xs text-muted">💡 ${escapeHtml(card.usageTip)}</div>` : ''}
        <div class="lrn-fc-rating-row">
          <button type="button" class="lrn-rate-btn is-again" data-fc-rate="again" data-fc-id="${escapeHtml(card.id)}">
            <span>😵 忘记</span><span class="text-xs text-muted">10 分钟后</span>
          </button>
          <button type="button" class="lrn-rate-btn is-hard" data-fc-rate="hard" data-fc-id="${escapeHtml(card.id)}">
            <span>🤔 模糊</span><span class="text-xs text-muted">短期强化</span>
          </button>
          <button type="button" class="lrn-rate-btn is-good" data-fc-rate="good" data-fc-id="${escapeHtml(card.id)}">
            <span>🙂 认识</span><span class="text-xs text-muted">按曲线延后</span>
          </button>
          <button type="button" class="lrn-rate-btn is-easy" data-fc-rate="easy" data-fc-id="${escapeHtml(card.id)}">
            <span>⚡ 秒懂</span><span class="text-xs text-muted">大幅延后</span>
          </button>
        </div>
      `;
    }
  }

  function renderVocabList() {
    const listEl = $('#lrn-vocab-list');
    if (!listEl) return;
    const q = lState.vocabSearch.trim().toLowerCase();
    const now = Date.now();

    const filtered = lState.vocab.filter((v) => {
      const isDue = !v.mastered && (Number(v.nextReviewAt) || 0) <= now;
      if (lState.vocabFilter === 'due' && !isDue) return false;
      if (lState.vocabFilter === 'mastered' && !v.mastered) return false;
      if (q) {
        const hay = `${v.term} ${v.meaning} ${v.tag || ''} ${v.usageTip || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!filtered.length) {
      listEl.innerHTML = '<div class="text-xs text-muted" style="grid-column:1/-1; text-align:center; padding:26px 8px;">暂无匹配的生词记录，试试在快速翻译中点「⭐ 存生词本」或点击上方「✨ AI 生成词包」。</div>';
      return;
    }

    listEl.innerHTML = filtered.map((v) => {
      const isDue = !v.mastered && (Number(v.nextReviewAt) || 0) <= now;
      const cls = v.mastered ? 'is-mastered' : isDue ? 'is-due' : '';
      return `
        <article class="lrn-vocab-card ${cls}">
          <div class="row-between" style="gap:6px; align-items:flex-start;">
            <div class="row" style="gap:6px; align-items:baseline; flex-wrap:wrap;">
              <strong style="font-size:14.5px;">${escapeHtml(v.term)}</strong>
              ${v.phonetic ? `<span class="text-xs text-muted mono">${escapeHtml(v.phonetic)}</span>` : ''}
            </div>
            <div class="row" style="gap:4px; flex-shrink:0;">
              <button type="button" class="btn btn-outline btn-xs" style="padding:2px 6px;" data-tr-speak="${escapeHtml(v.term)}" data-tr-lang="${escapeHtml(v.lang || 'en')}" title="朗读">🔊</button>
              <button type="button" class="btn btn-ghost-danger btn-xs" style="padding:2px 6px;" data-vocab-del="${escapeHtml(v.id)}" title="删除">删</button>
            </div>
          </div>
          <div class="text-xs" style="color:var(--text); line-height:1.45;">${escapeHtml(v.meaning)}</div>
          <div class="row-between text-xs text-muted" style="margin-top:2px;">
            <span class="tag">${escapeHtml(v.tag || '日常')}</span>
            <span>${v.mastered ? '✅ 已掌握' : formatNextReviewHint(v.nextReviewAt)}</span>
          </div>
        </article>
      `;
    }).join('');
  }

  // ==================== 翻译历史渲染 ====================
  function renderTranslationHistory() {
    const listEl = $('#lrn-history-list');
    const countEl = $('#lrn-history-count');
    if (!listEl) return;

    const q = lState.historySearch.trim().toLowerCase();
    const filtered = lState.translations.filter((t) => {
      if (!q) return true;
      return `${t.sourceText} ${t.translation} ${t.usageTip || ''}`.toLowerCase().includes(q);
    });
    if (countEl) countEl.textContent = `${filtered.length} 条`;

    if (!filtered.length) {
      listEl.innerHTML = '<div class="text-xs text-muted" style="text-align:center; padding:26px 8px;">暂无翻译历史记录，试试在主页切换「🌐 翻译」或按 Alt + T 开始翻译。</div>';
      return;
    }

    listEl.innerHTML = filtered.map((rec) => {
      const fLang = detectForeignLang(rec);
      const speakTarget = rec.targetLang !== 'zh' ? rec.translation : rec.sourceText;
      return `
        <article class="card col" style="gap:6px; padding:10px 13px;">
          <div class="row-between" style="gap:8px; flex-wrap:wrap;">
            <div class="row" style="gap:6px; align-items:center;">
              <span class="tag">${escapeHtml(LANG_NAME_MAP[rec.sourceLang] || rec.sourceLang)} → ${escapeHtml(LANG_NAME_MAP[rec.targetLang] || rec.targetLang)}</span>
              <span class="text-xs text-muted">${new Date(rec.createdAt).toLocaleString()}</span>
            </div>
            <div class="row" style="gap:4px;">
              <button type="button" class="btn btn-outline btn-xs" data-tr-speak="${escapeHtml(speakTarget)}" data-tr-lang="${escapeHtml(fLang)}">🔊 朗读</button>
              <button type="button" class="btn btn-outline btn-xs" data-tr-copy="${escapeHtml(rec.translation)}">复制</button>
              <button type="button" class="btn btn-secondary btn-xs" data-hist-save="${escapeHtml(rec.id)}">⭐ 存生词</button>
              <button type="button" class="btn btn-ghost-danger btn-xs" data-hist-del="${escapeHtml(rec.id)}">删</button>
            </div>
          </div>
          <div class="text-xs text-muted">原文：${escapeHtml(rec.sourceText)}</div>
          <div class="fw-600" style="font-size:14px;">${escapeHtml(rec.translation)}</div>
          ${rec.usageTip ? `<div class="text-xs text-muted">💡 ${escapeHtml(rec.usageTip)}</div>` : ''}
        </article>
      `;
    }).join('');
  }

  // ==================== AI 口语陪练渲染与语音识别 ====================
  function renderSpeakingMessages() {
    const box = $('#lrn-speak-messages');
    if (!box) return;
    if (!lState.speakingMessages.length) {
      box.innerHTML = `
        <div class="text-xs text-muted" style="text-align:center; padding:36px 12px;">
          选择上方的场景与难度，点击「🎬 开始 / 重新开场」，或直接在下方输入英文/中文、点击 🎤 开口说英语！<br />
          每轮对话都会附带 <strong>中文翻译</strong> 与 <strong>✨ 母语者润色建议</strong>，好表达可一键收藏进生词本。
        </div>
      `;
      return;
    }

    box.innerHTML = lState.speakingMessages.map((m, idx) => {
      if (m.role === 'user') {
        return `
          <div class="lrn-msg-bubble is-user">
            <div>${escapeHtml(m.text)}</div>
          </div>
        `;
      }
      const p = m.polish;
      const polishHtml = p && (p.better || p.explanation)
        ? `<div class="lrn-polish-box">
            <div class="fw-600">✨ 表达润色建议</div>
            ${p.better ? `<div><strong>地道说法：</strong>${escapeHtml(p.better)} <button type="button" class="btn btn-outline btn-xs" style="padding:1px 5px;" data-tr-speak="${escapeHtml(p.better)}" data-tr-lang="en">🔊</button></div>` : ''}
            ${p.explanation ? `<div class="text-muted">${escapeHtml(p.explanation)}</div>` : ''}
            ${p.keyPhrase ? `
              <div class="row" style="gap:6px; align-items:center; flex-wrap:wrap; margin-top:2px;">
                <span class="tag">${escapeHtml(p.keyPhrase)} · ${escapeHtml(p.keyPhraseZh || '')}</span>
                <button type="button" class="btn btn-secondary btn-xs" style="padding:1px 7px;" data-speak-save-phrase="${idx}">⭐ 收藏此表达</button>
              </div>
            ` : ''}
          </div>`
        : '';

      return `
        <div class="lrn-msg-bubble is-ai">
          <div class="row-between" style="gap:8px; align-items:flex-start;">
            <div>${escapeHtml(m.text)}</div>
            <button type="button" class="btn btn-outline btn-xs" style="padding:2px 6px; flex-shrink:0;" data-tr-speak="${escapeHtml(m.text)}" data-tr-lang="en" title="朗读">🔊</button>
          </div>
          ${m.zh ? `<div class="text-xs text-muted">译：${escapeHtml(m.zh)}</div>` : ''}
          ${polishHtml}
        </div>
      `;
    }).join('');
    box.scrollTop = box.scrollHeight;
  }

  async function sendSpeakingTurn(userText = '') {
    if (lState.speakingBusy) return;
    lState.speakingBusy = true;
    const sendBtn = $('#btn-lrn-speak-send');
    const startBtn = $('#btn-lrn-speak-start');
    if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = '思考中...'; }
    if (startBtn) startBtn.disabled = true;

    const scenario = $('#lrn-speak-scenario')?.value || '日常自由对话';
    const level = $('#lrn-speak-level')?.value || '中级';
    const history = lState.speakingMessages.map((m) => ({
      role: m.role === 'ai' ? 'assistant' : 'user',
      content: m.text
    }));

    if (userText) {
      lState.speakingMessages.push({ role: 'user', text: userText, ts: Date.now() });
      renderSpeakingMessages();
    }

    try {
      const res = await fetch('/api/learning/speaking/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenario, level, history, userMessage: userText })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '口语陪练请求失败');

      lState.speakingMessages.push({
        role: 'ai',
        text: data.reply,
        zh: data.replyZh || '',
        polish: data.polish || null,
        ts: Date.now()
      });
      renderSpeakingMessages();
      if (data.summary) updateSummaryUI(data.summary);

      if ($('#lrn-speak-autoplay')?.checked) {
        speakText(data.reply, 'en');
      }
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      lState.speakingBusy = false;
      if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = '发送'; }
      if (startBtn) startBtn.disabled = false;
    }
  }

  function toggleVoiceRecognition() {
    const micBtn = $('#btn-lrn-speak-mic');
    const inputEl = $('#lrn-speak-input');
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      toast('当前浏览器不支持免费语音识别，建议使用最新版 Chrome / Edge 或直接打字输入', 'warning');
      return;
    }
    if (lState.isRecording && lState.recognition) {
      lState.recognition.stop();
      return;
    }
    const rec = new SR();
    rec.lang = 'en-US';
    rec.interimResults = true;
    rec.continuous = false;
    lState.recognition = rec;
    lState.isRecording = true;
    micBtn?.classList.add('lrn-mic-active');
    if (micBtn) micBtn.textContent = '⏹ 正在听 (点击停止)';

    rec.onresult = (e) => {
      const transcript = Array.from(e.results).map((r) => r[0]?.transcript || '').join(' ').trim();
      if (inputEl && transcript) inputEl.value = transcript;
    };
    rec.onerror = (e) => {
      toast(`语音识别中断: ${e.error || '请检查麦克风权限'}`, 'warning');
    };
    rec.onend = () => {
      lState.isRecording = false;
      micBtn?.classList.remove('lrn-mic-active');
      if (micBtn) micBtn.textContent = '🎤 语音输入';
      inputEl?.focus();
    };
    rec.start();
  }

  // ==================== 全局翻译弹窗控制 ====================
  function openGlobalTranslateModal(prefill = '') {
    const modal = $('#global-translate-modal');
    if (!modal) return;
    modal.classList.remove('hidden');
    const inp = $('#gtr-input');
    if (inp && prefill) inp.value = prefill;
    setTimeout(() => inp?.focus(), 40);
  }

  function closeGlobalTranslateModal() {
    $('#global-translate-modal')?.classList.add('hidden');
  }

  // ==================== 事件绑定 ====================
  function bindEvents() {
    // 1. 主页搜索 / 翻译双模式切换
    const applyHomeBarMode = (mode) => {
      const isTr = mode === 'translate';
      localStorage.setItem(LS_HOME_BAR_MODE, isTr ? 'translate' : 'search');
      $$('.home-mode-btn').forEach((b) => {
        b.dataset.active = String(b.dataset.homeBarMode === (isTr ? 'translate' : 'search'));
      });
      $('#home-search-form')?.classList.toggle('hidden', isTr);
      $('#home-translate-form')?.classList.toggle('hidden', !isTr);
      if (!isTr) $('#home-translate-result')?.classList.add('hidden');
    };
    applyHomeBarMode(localStorage.getItem(LS_HOME_BAR_MODE) === 'translate' ? 'translate' : 'search');

    $$('.home-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        applyHomeBarMode(btn.dataset.homeBarMode);
        if (btn.dataset.homeBarMode === 'translate') $('#home-translate-input')?.focus();
        else $('#home-search-input')?.focus();
      });
    });

    const homeTrInput = $('#home-translate-input');
    const homeTrClear = $('#btn-home-translate-clear');
    const syncHomeTrClear = () => homeTrClear?.classList.toggle('hidden', !(homeTrInput?.value));
    homeTrInput?.addEventListener('input', syncHomeTrClear);
    homeTrInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && homeTrInput.value) {
        homeTrInput.value = '';
        syncHomeTrClear();
      }
    });
    homeTrClear?.addEventListener('click', () => {
      if (!homeTrInput) return;
      homeTrInput.value = '';
      syncHomeTrClear();
      $('#home-translate-result')?.classList.add('hidden');
      homeTrInput.focus();
    });

    $('#home-translate-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      runTranslateFlow({
        text: homeTrInput?.value || '',
        targetLang: $('#home-translate-lang')?.value || 'auto',
        resultEl: $('#home-translate-result'),
        btnEl: $('#btn-home-translate-run'),
        scope: 'home',
        closable: true
      });
    });

    // 2. 顶栏与快捷键 Alt + T 全局翻译弹窗
    $('#btn-global-translate-open')?.addEventListener('click', () => openGlobalTranslateModal());
    $('#btn-lrn-open-translate')?.addEventListener('click', () => openGlobalTranslateModal());
    $('#btn-close-gtr-modal')?.addEventListener('click', closeGlobalTranslateModal);
    $('#global-translate-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'global-translate-modal') closeGlobalTranslateModal();
    });
    $('#btn-gtr-clear')?.addEventListener('click', () => {
      const inp = $('#gtr-input');
      if (inp) { inp.value = ''; inp.focus(); }
      $('#gtr-result')?.classList.add('hidden');
    });
    $('#gtr-input')?.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        $('#gtr-form')?.requestSubmit();
      }
    });
    $('#gtr-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      runTranslateFlow({
        text: $('#gtr-input')?.value || '',
        targetLang: $('#gtr-target-lang')?.value || 'auto',
        resultEl: $('#gtr-result'),
        btnEl: $('#btn-gtr-submit'),
        scope: 'modal',
        closable: false
      });
    });

    document.addEventListener('keydown', (e) => {
      if (e.altKey && (e.key === 't' || e.key === 'T')) {
        e.preventDefault();
        const modal = $('#global-translate-modal');
        if (modal?.classList.contains('hidden')) openGlobalTranslateModal();
        else closeGlobalTranslateModal();
      } else if (e.key === 'Escape' && !$('#global-translate-modal')?.classList.contains('hidden')) {
        closeGlobalTranslateModal();
      }
    });

    // 3. 全局委托：朗读 / 复制 / 收藏翻译结果或词组 / 收起
    document.addEventListener('click', async (e) => {
      const speakBtn = e.target.closest('button[data-tr-speak]');
      if (speakBtn) {
        speakText(speakBtn.dataset.trSpeak, speakBtn.dataset.trLang || 'en');
        return;
      }
      const copyBtn = e.target.closest('button[data-tr-copy]');
      if (copyBtn) {
        try {
          await navigator.clipboard.writeText(copyBtn.dataset.trCopy || '');
          toast('已复制译文', 'success');
        } catch (_) {
          toast('复制失败，请手动选择复制', 'warning');
        }
        return;
      }
      const closeBtn = e.target.closest('button[data-tr-close]');
      if (closeBtn) {
        closeBtn.closest('.tr-result-box')?.classList.add('hidden');
        return;
      }
      const saveMainBtn = e.target.closest('button[data-tr-save-main]');
      if (saveMainBtn) {
        const rec = saveMainBtn.dataset.trSaveMain === 'modal' ? lState.lastModalRecord : lState.lastHomeRecord;
        if (!rec) return;
        try {
          const out = await apiSaveVocab(buildVocabPayloadFromTranslation(rec));
          toast(out.duplicated ? '该表达已在生词本中' : '已收藏到英语生词本，随时可去学习中心复习', 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }
      const savePhraseBtn = e.target.closest('button[data-tr-save-phrase]');
      if (savePhraseBtn) {
        const idx = Number(savePhraseBtn.dataset.trSavePhrase);
        const rec = savePhraseBtn.dataset.trScope === 'modal' ? lState.lastModalRecord : lState.lastHomeRecord;
        const p = rec?.keyPhrases?.[idx];
        if (!p) return;
        try {
          const out = await apiSaveVocab({
            term: p.phrase,
            phonetic: p.phonetic || '',
            meaning: p.meaning || rec.translation,
            lang: detectForeignLang(rec),
            tag: '翻译词组',
            writtenExamples: rec.writtenExamples?.slice(0, 1) || [],
            spokenExamples: rec.spokenExamples?.slice(0, 1) || [],
            usageTip: rec.usageTip || '',
            source: 'translate'
          });
          toast(out.duplicated ? `「${p.phrase}」已在生词本中` : `已收藏词组「${p.phrase}」`, 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
      }
    });

    // 4. 学习中心语音引擎切换与子 Tab 切换
    const ttsSel = $('#lrn-tts-engine');
    if (ttsSel) {
      ttsSel.value = lState.ttsEngine;
      ttsSel.addEventListener('change', () => {
        lState.ttsEngine = ttsSel.value;
        localStorage.setItem(LS_TTS_ENGINE, lState.ttsEngine);
        toast(lState.ttsEngine === 'ai-tts' ? '已切换为 OmniDesk TTS 大模型朗读' : '已切换为浏览器免费语音朗读', 'success');
      });
    }

    $$('.lrn-tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        lState.activeTab = btn.dataset.lrnTab || 'vocab';
        $$('.lrn-tab-btn').forEach((b) => { b.dataset.active = String(b.dataset.lrnTab === lState.activeTab); });
        ['vocab', 'speaking', 'arch', 'photo', 'history'].forEach((t) => {
          $(`#lrn-panel-${t}`)?.classList.toggle('hidden', t !== lState.activeTab);
        });
        if (lState.activeTab === 'history') apiFetchTranslations();
        window.dispatchEvent(new CustomEvent('omnidesk:learning-tab', { detail: { tab: lState.activeTab } }));
      });
    });

    // 5. SM-2 翻卡交互
    $('#lrn-flashcard-stage')?.addEventListener('click', async (e) => {
      if (e.target.closest('#btn-lrn-fc-flip')) {
        lState.flashcardFlipped = true;
        renderFlashcard();
        return;
      }
      const rateBtn = e.target.closest('button[data-fc-rate]');
      if (rateBtn) {
        const id = rateBtn.dataset.fcId;
        const rating = rateBtn.dataset.fcRate;
        try {
          const res = await fetch(`/api/learning/vocab/${encodeURIComponent(id)}/review`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ rating })
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || '提交复习结果失败');
          lState.vocab = data.items || lState.vocab;
          lState.flashcardFlipped = false;
          if (data.summary) updateSummaryUI(data.summary);
          renderFlashcard();
          renderVocabList();
        } catch (err) {
          toast(err.message, 'error');
        }
      }
    });

    // 6. 生词本筛选 / 搜索 / 手动添加 / 删除 / AI 生成词包
    $$('.lrn-vocab-filter').forEach((btn) => {
      btn.addEventListener('click', () => {
        lState.vocabFilter = btn.dataset.vfilter || 'all';
        $$('.lrn-vocab-filter').forEach((b) => {
          b.className = `btn ${b.dataset.vfilter === lState.vocabFilter ? 'btn-primary' : 'btn-outline'} btn-xs lrn-vocab-filter`;
        });
        renderVocabList();
      });
    });
    $('#lrn-vocab-search')?.addEventListener('input', (e) => {
      lState.vocabSearch = e.target.value || '';
      renderVocabList();
    });
    $('#lrn-vocab-list')?.addEventListener('click', async (e) => {
      const delBtn = e.target.closest('button[data-vocab-del]');
      if (!delBtn) return;
      const id = delBtn.dataset.vocabDel;
      try {
        const res = await fetch(`/api/learning/vocab/${encodeURIComponent(id)}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '删除失败');
        lState.vocab = data.items || [];
        if (data.summary) updateSummaryUI(data.summary);
        renderFlashcard();
        renderVocabList();
        toast('已移除生词');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('#btn-lrn-add-vocab')?.addEventListener('click', () => {
      $('#vocab-add-form')?.reset();
      $('#vocab-add-modal')?.classList.remove('hidden');
      setTimeout(() => $('#vf-term')?.focus(), 40);
    });
    const closeVocabModal = () => $('#vocab-add-modal')?.classList.add('hidden');
    $('#btn-close-vocab-modal')?.addEventListener('click', closeVocabModal);
    $('#btn-cancel-vocab-modal')?.addEventListener('click', closeVocabModal);
    $('#vocab-add-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const out = await apiSaveVocab({
          term: $('#vf-term').value.trim(),
          phonetic: $('#vf-phonetic').value.trim(),
          tag: $('#vf-tag').value.trim() || '日常',
          meaning: $('#vf-meaning').value.trim(),
          usageTip: $('#vf-tip').value.trim(),
          source: 'manual'
        });
        toast(out.duplicated ? '该词条已存在' : '已添加到生词本', 'success');
        closeVocabModal();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('#btn-lrn-ai-pack-toggle')?.addEventListener('click', () => {
      $('#lrn-ai-pack-bar')?.classList.toggle('hidden');
      $('#lrn-ai-pack-topic')?.focus();
    });
    $('#btn-lrn-ai-pack-run')?.addEventListener('click', async () => {
      const btn = $('#btn-lrn-ai-pack-run');
      const topic = $('#lrn-ai-pack-topic')?.value.trim() || '日常高频职场口语';
      const level = $('#lrn-ai-pack-level')?.value || '中级';
      const count = Number($('#lrn-ai-pack-count')?.value || 5);
      if (btn) { btn.disabled = true; btn.textContent = 'AI 生成中...'; }
      try {
        const res = await fetch('/api/learning/vocab/ai-generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ topic, level, count })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '生成失败');
        lState.vocab = data.items || lState.vocab;
        if (data.summary) updateSummaryUI(data.summary);
        renderFlashcard();
        renderVocabList();
        toast(`已为你生成并入库 ${data.createdCount || 0} 个「${topic}」高频表达！`, 'success');
        $('#lrn-ai-pack-bar')?.classList.add('hidden');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = '立即生成并入库'; }
      }
    });

    // 7. AI 口语陪练事件
    $('#btn-lrn-speak-start')?.addEventListener('click', () => {
      lState.speakingMessages = [];
      renderSpeakingMessages();
      sendSpeakingTurn('');
    });
    $('#btn-lrn-speak-clear')?.addEventListener('click', () => {
      lState.speakingMessages = [];
      renderSpeakingMessages();
    });
    $('#btn-lrn-speak-mic')?.addEventListener('click', toggleVoiceRecognition);
    $('#lrn-speak-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const inp = $('#lrn-speak-input');
      const txt = (inp?.value || '').trim();
      if (!txt) return;
      inp.value = '';
      sendSpeakingTurn(txt);
    });
    $('#lrn-speak-messages')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-speak-save-phrase]');
      if (!btn) return;
      const msg = lState.speakingMessages[Number(btn.dataset.speakSavePhrase)];
      const p = msg?.polish;
      if (!p?.keyPhrase) return;
      try {
        const out = await apiSaveVocab({
          term: p.keyPhrase,
          meaning: p.keyPhraseZh || p.explanation || p.better,
          tag: '口语陪练',
          spokenExamples: p.better ? [{ text: p.better, zh: p.explanation || '' }] : [],
          usageTip: p.explanation || '',
          source: 'speaking'
        });
        toast(out.duplicated ? '该表达已在生词本中' : `已收藏口语表达「${p.keyPhrase}」`, 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // 8. 翻译历史搜索/收藏/删除/清空
    $('#lrn-history-search')?.addEventListener('input', (e) => {
      lState.historySearch = e.target.value || '';
      renderTranslationHistory();
    });
    $('#btn-lrn-history-clear')?.addEventListener('click', async () => {
      if (!confirm('确定清空全部翻译历史吗？')) return;
      await fetch('/api/learning/translations/clear', { method: 'POST' });
      lState.translations = [];
      renderTranslationHistory();
      toast('翻译历史已清空');
    });
    $('#lrn-history-list')?.addEventListener('click', async (e) => {
      const saveBtn = e.target.closest('button[data-hist-save]');
      if (saveBtn) {
        const rec = lState.translations.find((x) => x.id === saveBtn.dataset.histSave);
        if (!rec) return;
        try {
          const out = await apiSaveVocab(buildVocabPayloadFromTranslation(rec));
          toast(out.duplicated ? '该表达已在生词本中' : '已收藏到生词本', 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }
      const delBtn = e.target.closest('button[data-hist-del]');
      if (delBtn) {
        const id = delBtn.dataset.histDel;
        const res = await fetch(`/api/learning/translations/${encodeURIComponent(id)}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        lState.translations = data.items || [];
        renderTranslationHistory();
      }
    });

    // 切入学习中心模块时自动刷新最新数据
    window.addEventListener('omnidesk:module-change', (e) => {
      if (e.detail?.module === 'learning') {
        apiFetchVocab();
        apiFetchTranslations();
      }
    });
  }

  bindEvents();
  apiFetchSummary();
})();
