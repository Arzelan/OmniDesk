// =========================================================================
// OmniDesk - 工作台主页 (Home Dashboard)
// 时钟农历 · 天气与通勤穿衣AI建议 · 常用网站 · 近7天随手记AI待办 · 提醒与到期预警
// =========================================================================
(function initHomeModule() {
  const LS_TODO_CACHE = 'omnidesk_home_ai_todos_v1';
  const LS_COMMUTE_CACHE = 'omnidesk_home_ai_commute_v1';
  const LS_HOTNEWS_SOURCE = 'omnidesk_home_hotnews_source';

  const hState = {
    cfg: {
      city: '北京',
      commuteStart: '09:00',
      commuteEnd: '18:00',
      aiTodoEnabled: true,
      aiCommuteAdviceEnabled: true
    },
    weather: null,
    bookmarks: [],
    summary: null,
    reminders: [],
    aiTodosCache: null,
    aiCommuteCache: null,
    hotNewsSource: localStorage.getItem(LS_HOTNEWS_SOURCE) || 'baidu',
    hotNewsMap: {}
  };

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function jumpToModule(mod) {
    const btn = document.querySelector(`#sidebar-nav .sidebar-item[data-module="${mod}"]`);
    btn?.click();
  }

  // ==================== 1. 实时电子钟 + 阳历 + 中国农历 ====================
  function getChineseLunarText(dateObj) {
    try {
      const fmt = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', {
        year: 'numeric',
        month: 'long',
        day: 'numeric'
      });
      const parts = fmt.formatToParts(dateObj);
      const yearName = parts.find(p => p.type === 'yearName')?.value || '';
      const month = parts.find(p => p.type === 'month')?.value || '';
      const dayRaw = parts.find(p => p.type === 'day')?.value || '';
      const dayNum = Number(dayRaw);
      const lunarDays = [
        '', '初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十',
        '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
        '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十'
      ];
      const dayText = (!Number.isNaN(dayNum) && lunarDays[dayNum]) ? lunarDays[dayNum] : dayRaw;
      return `${yearName ? yearName + '年 · ' : ''}农历 ${month}${dayText}`;
    } catch (_) {
      return '农历信息不可用';
    }
  }

  function updateClockAndDates() {
    const now = new Date();
    const h = now.getHours();
    const greeting = h < 6 ? '夜深了，注意休息'
      : h < 11 ? '早安，开启高效的一天'
      : h < 14 ? '午安，记得适当小憩'
      : h < 18 ? '下午好，保持专注节奏'
      : '晚上好，欢迎回到 OmniDesk';

    const weekNames = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
    const timeStr = `${pad2(h)}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
    const solarStr = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 ${weekNames[now.getDay()]}`;

    if ($('#home-greeting')) $('#home-greeting').textContent = greeting;
    if ($('#home-clock-time')) $('#home-clock-time').textContent = timeStr;
    if ($('#home-solar-date')) $('#home-solar-date').textContent = `阳历 ${solarStr}`;
    if ($('#home-lunar-date')) $('#home-lunar-date').textContent = getChineseLunarText(now);
  }

  // ==================== 2. 读取与保存主页配置 ====================
  async function loadHomeSettings() {
    try {
      const res = await fetch('/api/settings');
      if (!res.ok) return;
      const data = await res.json();
      if (data?.settings?.home) {
        hState.cfg = { ...hState.cfg, ...data.settings.home };
      }
    } catch (_) {}
    if ($('#home-ai-todo-toggle')) $('#home-ai-todo-toggle').checked = Boolean(hState.cfg.aiTodoEnabled);
    if ($('#home-ai-commute-toggle')) $('#home-ai-commute-toggle').checked = Boolean(hState.cfg.aiCommuteAdviceEnabled);
    syncAiSectionsVisibility();
  }

  async function saveHomeSettings(patch) {
    hState.cfg = { ...hState.cfg, ...patch };
    try {
      await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ home: hState.cfg })
      });
    } catch (_) {}
  }

  function syncAiSectionsVisibility() {
    const todoOn = Boolean(hState.cfg.aiTodoEnabled);
    $('#btn-home-ai-todo-run')?.classList.toggle('hidden', !todoOn);
    $('#home-ai-todo-time')?.classList.toggle('hidden', !todoOn);
    $('#home-ai-todos-wrap')?.classList.toggle('hidden', !todoOn);

    const commuteOn = Boolean(hState.cfg.aiCommuteAdviceEnabled);
    $('#btn-home-ai-commute-run')?.classList.toggle('hidden', !commuteOn);
    $('#home-ai-commute-body')?.classList.toggle('hidden', !commuteOn);
  }

  // ==================== 3. 天气 + 通勤两时段 + AI 穿衣/出行建议 ====================
  function renderWeatherCard() {
    const w = hState.weather;
    if (!w) return;
    const cur = w.current || {};
    $('#home-weather-icon').textContent = cur.weatherIcon || '⛅';
    $('#home-weather-city').textContent = w.city || hState.cfg.city;
    $('#home-weather-temp').textContent = cur.temp !== null && cur.temp !== undefined ? `${cur.temp}°C` : '--°C';
    $('#home-weather-desc').textContent = cur.weatherLabel || '';
    const minMax = (cur.tempMin !== null && cur.tempMax !== null) ? `${cur.tempMin}°C ~ ${cur.tempMax}°C` : '--';
    $('#home-weather-sub').textContent = `体感 ${cur.apparentTemp ?? '--'}°C · 今日 ${minMax} · 湿度 ${cur.humidity ?? '--'}% · 风速 ${cur.windSpeed ?? '--'} km/h`;

    const renderWin = (win, fallbackLabel) => {
      if (!win) {
        return `<div class="home-commute-box"><div class="text-xs text-muted">${escapeHtml(fallbackLabel)}</div><div class="text-xs text-muted">暂无逐小时数据</div></div>`;
      }
      const rainTag = win.precipProb >= 30
        ? `<span class="tag" style="background:rgba(59,130,246,0.16); color:var(--accent); font-size:10.5px;">降水 ${win.precipProb}%</span>`
        : `<span class="text-xs text-muted">降水 ${win.precipProb}%</span>`;
      return `
        <div class="home-commute-box">
          <div class="row-between" style="gap:4px;">
            <span class="text-xs fw-600">${escapeHtml(win.title)}</span>
            <span class="text-xs mono text-muted">${escapeHtml(win.timeRange)}</span>
          </div>
          <div class="row-between" style="margin-top:4px; align-items:center;">
            <span class="text-xs"><strong>${win.weatherIcon} ${win.temp ?? '--'}°C</strong> · ${escapeHtml(win.weatherLabel)}</span>
            ${rainTag}
          </div>
        </div>
      `;
    };

    const winWrap = $('#home-commute-windows');
    if (winWrap) {
      winWrap.innerHTML =
        renderWin(w.eveningWindow, `今日下班 (${w.commuteEnd})`) +
        renderWin(w.tomorrowMorningWindow, `明日上班 (${w.commuteStart})`);
    }
  }

  async function fetchWeather(force = false) {
    const descEl = $('#home-weather-desc');
    if (descEl) descEl.textContent = '获取天气中...';
    try {
      const qs = new URLSearchParams({
        city: hState.cfg.city || '北京',
        commuteStart: hState.cfg.commuteStart || '09:00',
        commuteEnd: hState.cfg.commuteEnd || '18:00',
        ...(force ? { force: '1' } : {})
      });
      const res = await fetch(`/api/home/weather?${qs.toString()}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '天气获取失败');
      hState.weather = data.weather;
      renderWeatherCard();
      renderCommuteAdviceFromCache();
    } catch (err) {
      if (descEl) descEl.textContent = `获取失败: ${err.message}`;
    }
  }

  function loadLocalCache(key) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function renderCommuteAdviceFromCache() {
    const bodyEl = $('#home-ai-commute-body');
    if (!bodyEl) return;
    const cached = hState.aiCommuteCache || loadLocalCache(LS_COMMUTE_CACHE);
    const today = getTodayDateStr();
    if (
      cached &&
      cached.date === today &&
      cached.city === (hState.weather?.city || hState.cfg.city) &&
      cached.commuteStart === hState.cfg.commuteStart &&
      cached.commuteEnd === hState.cfg.commuteEnd
    ) {
      hState.aiCommuteCache = cached;
      bodyEl.innerHTML = `
        <div class="col" style="gap:4px;">
          ${cached.clothing ? `<div><strong>👕 穿衣建议：</strong>${escapeHtml(cached.clothing)}</div>` : ''}
          ${cached.travel ? `<div><strong>🚇 出行提醒：</strong>${escapeHtml(cached.travel)}</div>` : ''}
          <div class="text-muted" style="font-size:11px;">${escapeHtml(cached.summary || '')} · 由 ${escapeHtml(cached.modelName || 'AI')} 生成</div>
        </div>
      `;
    } else {
      bodyEl.innerHTML = `<span class="text-muted">点击「生成穿衣/出行建议」，AI 将结合今日下班与明早上班时段天气给出穿衣与出行提醒（当日结果自动缓存）。</span>`;
    }
  }

  async function runAiCommuteAdvice() {
    if (!hState.weather) {
      toast('请先等待天气加载完成', 'warning');
      return;
    }
    const btn = $('#btn-home-ai-commute-run');
    const bodyEl = $('#home-ai-commute-body');
    btn.disabled = true;
    btn.textContent = 'AI 分析中...';
    if (bodyEl) bodyEl.textContent = '正在结合下班后 1 小时与明早上班前 1 小时天气生成建议...';
    try {
      const res = await fetch('/api/ai/commute-advice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ weather: hState.weather })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'AI 建议生成失败');
      const cacheObj = {
        ...data.advice,
        date: getTodayDateStr(),
        city: hState.weather.city || hState.cfg.city,
        commuteStart: hState.cfg.commuteStart,
        commuteEnd: hState.cfg.commuteEnd
      };
      hState.aiCommuteCache = cacheObj;
      localStorage.setItem(LS_COMMUTE_CACHE, JSON.stringify(cacheObj));
      renderCommuteAdviceFromCache();
      toast('穿衣与出行建议已更新', 'success');
    } catch (err) {
      toast(err.message, 'error');
      renderCommuteAdviceFromCache();
    } finally {
      btn.disabled = false;
      btn.textContent = '生成穿衣/出行建议';
    }
  }

  // ==================== 4. 常用网站快捷导航 ====================
  function getBookmarkColorIdx(str) {
    let hash = 0;
    for (let i = 0; i < String(str).length; i++) {
      hash = (hash * 31 + String(str).charCodeAt(i)) | 0;
    }
    return Math.abs(hash) % 10;
  }

  function renderBookmarks() {
    const grid = $('#home-bookmarks-grid');
    if (!grid) return;
    if (!hState.bookmarks.length) {
      grid.innerHTML = `<div class="text-xs text-muted">暂无常用网站，点击右上角「+ 添加网站」自定义你的快捷入口。</div>`;
      return;
    }
    grid.innerHTML = hState.bookmarks.map(bm => {
      let host = '';
      try { host = new URL(bm.url).hostname; } catch (_) {}
      const initial = (bm.name || host || '?').trim().slice(0, 1).toUpperCase();
      const colorCls = `dopamine-tag-${getBookmarkColorIdx(bm.name || bm.url)}`;
      const faviconUrl = host ? `https://www.google.com/s2/favicons?sz=64&domain=${encodeURIComponent(host)}` : '';
      return `
        <div class="home-bm-card" data-bm-id="${escapeHtml(bm.id)}">
          <a class="home-bm-link" href="${escapeHtml(bm.url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(bm.desc || bm.url)}">
            <span class="home-bm-icon ${colorCls}">
              ${faviconUrl ? `<img src="${escapeHtml(faviconUrl)}" alt="" onerror="this.remove()" />` : ''}
              <span class="home-bm-fallback">${escapeHtml(initial)}</span>
            </span>
            <div class="home-bm-info">
              <div class="home-bm-name truncate">${escapeHtml(bm.name)}</div>
              <div class="home-bm-desc truncate">${escapeHtml(bm.desc || host)}</div>
            </div>
          </a>
          <div class="home-bm-ops">
            <button type="button" data-bmaction="edit" data-bmid="${escapeHtml(bm.id)}" title="编辑">✎</button>
            <button type="button" data-bmaction="delete" data-bmid="${escapeHtml(bm.id)}" title="删除">×</button>
          </div>
        </div>
      `;
    }).join('');
  }

  async function fetchBookmarks() {
    try {
      const res = await fetch('/api/bookmarks');
      if (!res.ok) return;
      const data = await res.json();
      hState.bookmarks = Array.isArray(data.items) ? data.items : [];
      renderBookmarks();
    } catch (_) {}
  }

  function openBookmarkModal(bm = null) {
    $('#bookmark-modal-title').textContent = bm ? '编辑常用网站' : '添加常用网站';
    $('#bm-id').value = bm ? bm.id : '';
    $('#bm-name').value = bm ? (bm.name || '') : '';
    $('#bm-url').value = bm ? (bm.url || '') : 'https://';
    $('#bm-desc').value = bm ? (bm.desc || '') : '';
    $('#bookmark-modal').classList.remove('hidden');
    setTimeout(() => $('#bm-name')?.focus(), 40);
  }

  function closeBookmarkModal() {
    $('#bookmark-modal')?.classList.add('hidden');
  }

  // ==================== 5. 近 7 天随手记原生待办 + AI 待办洞察 ====================
  function renderNativeTodos() {
    const wrap = $('#home-native-todos-wrap');
    if (!wrap) return;
    const list = hState.summary?.nativeMemoTodos || [];
    if (!list.length) {
      wrap.innerHTML = `<div class="text-xs text-muted">近 7 天随手记中暂无未勾选的 <code>- [ ]</code> 待办事项。</div>`;
      return;
    }
    wrap.innerHTML = `<div class="text-xs fw-600 text-muted">📌 随手记未勾选待办 (${list.length})</div>` +
      list.slice(0, 8).map(t => `
        <div class="home-todo-row">
          <div class="col" style="gap:2px; min-width:0; flex:1;">
            <div class="text-xs" style="color:var(--text);">☐ ${escapeHtml(t.text)}</div>
            <div class="text-muted mono" style="font-size:11px;">来自 ${escapeHtml(t.date)} 随手记</div>
          </div>
          <button type="button" class="btn btn-outline btn-xs" data-jump-module="memos">去随手记</button>
        </div>
      `).join('');
  }

  function renderAiTodos() {
    const wrap = $('#home-ai-todos-wrap');
    const timeEl = $('#home-ai-todo-time');
    if (!wrap) return;
    const cached = hState.aiTodosCache || loadLocalCache(LS_TODO_CACHE);
    hState.aiTodosCache = cached;

    if (!cached) {
      if (timeEl) timeEl.textContent = '';
      wrap.innerHTML = `<div class="home-ai-empty text-xs text-muted">点击右上角「✨ 立即分析近 7 天」，AI 将深度阅读你近 7 天的随手记，找出遗漏的未办事项（结果自动缓存，节省 Token）。</div>`;
      return;
    }

    const d = new Date(cached.generatedAt || Date.now());
    if (timeEl) timeEl.textContent = `缓存于 ${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

    const todos = Array.isArray(cached.todos) ? cached.todos : [];
    if (!todos.length) {
      wrap.innerHTML = `<div class="home-ai-empty text-xs text-muted">✨ ${escapeHtml(cached.summary || '近 7 天随手记中暂未发现未完成的隐含待办')}</div>`;
      return;
    }

    const prioBadge = (p) => p === 'high'
      ? '<span class="tag" style="background:rgba(229,83,75,0.16); color:var(--error); font-size:10.5px;">高优先</span>'
      : p === 'low'
        ? '<span class="tag tag-outline" style="font-size:10.5px;">低</span>'
        : '<span class="tag" style="font-size:10.5px;">中</span>';

    wrap.innerHTML = `<div class="text-xs fw-600" style="color:var(--accent); margin-top:4px;">✨ AI 洞察待办：${escapeHtml(cached.summary || '')}</div>` +
      todos.map((t, idx) => `
        <div class="home-todo-row is-ai">
          <div class="col" style="gap:3px; min-width:0; flex:1;">
            <div class="row" style="gap:6px; align-items:center; flex-wrap:wrap;">
              <span class="text-xs fw-600">${escapeHtml(t.title)}</span>
              ${prioBadge(t.priority)}
              ${t.suggestedRemindAt ? `<span class="text-muted mono" style="font-size:10.5px;">建议 ${escapeHtml(t.suggestedRemindAt.replace('T', ' '))}</span>` : ''}
            </div>
            ${t.detail ? `<div class="text-xs text-muted">${escapeHtml(t.detail)}</div>` : ''}
          </div>
          <div class="row" style="gap:5px; flex-shrink:0;">
            <button type="button" data-aitodo-action="to-rem" data-idx="${idx}" class="btn btn-secondary btn-xs" title="一键转为定时提醒">→ 转提醒</button>
            <button type="button" data-aitodo-action="dismiss" data-idx="${idx}" class="btn btn-outline btn-xs" title="标记已处理/忽略">✓</button>
          </div>
        </div>
      `).join('');
  }

  async function runAiMemoTodosAnalysis() {
    const btn = $('#btn-home-ai-todo-run');
    btn.disabled = true;
    btn.textContent = 'AI 分析中...';
    try {
      const res = await fetch('/api/ai/memo-todos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ days: 7 })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'AI 分析失败');
      hState.aiTodosCache = data;
      localStorage.setItem(LS_TODO_CACHE, JSON.stringify(data));
      renderAiTodos();
      toast(`分析完成：共发现 ${(data.todos || []).length} 项待办`, 'success');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '✨ 立即分析近 7 天';
    }
  }

  // ==================== 6. 近期定时提醒 + 全局到期预警雷达 ====================
  async function fetchSummaryAndReminders() {
    try {
      const [sumRes, remRes] = await Promise.all([
        fetch('/api/home/summary'),
        fetch('/api/reminders')
      ]);
      if (sumRes.ok) {
        hState.summary = await sumRes.json();
        const st = hState.summary.stats || {};
        if ($('#home-kpi-models')) $('#home-kpi-models').textContent = `${st.modelsOnline ?? 0}/${st.modelsTotal ?? 0}`;
        if ($('#home-kpi-reminders')) $('#home-kpi-reminders').textContent = String(st.remindersPending ?? 0);
        if ($('#home-kpi-memos')) $('#home-kpi-memos').textContent = String(st.memosTotal ?? 0);
        if ($('#home-kpi-assets')) $('#home-kpi-assets').textContent = String(st.assetsTotal ?? 0);
        renderNativeTodos();
        renderAlerts();
      }
      if (remRes.ok) {
        const rd = await remRes.json();
        hState.reminders = Array.isArray(rd.items) ? rd.items : [];
        renderHomeRemindersPreview();
      }
    } catch (_) {}
  }

  function renderHomeRemindersPreview() {
    const wrap = $('#home-reminders-preview');
    if (!wrap) return;
    const pending = hState.reminders
      .filter(r => r.status === 'pending')
      .sort((a, b) => (a.remindAtMs || 0) - (b.remindAtMs || 0))
      .slice(0, 5);
    if (!pending.length) {
      wrap.innerHTML = `<div class="text-xs text-muted">暂无待触发的定时提醒，点击顶部「⏰ 新建提醒」快速创建。</div>`;
      return;
    }
    wrap.innerHTML = pending.map(r => {
      const diff = (r.remindAtMs || 0) - Date.now();
      const mins = Math.max(0, Math.ceil(diff / 60000));
      const cd = diff <= 0 ? '即将触发' : (mins < 60 ? `${mins} 分钟后` : mins < 1440 ? `${Math.floor(mins / 60)} 小时后` : `${Math.floor(mins / 1440)} 天后`);
      return `
        <div class="home-todo-row">
          <div class="col" style="gap:2px; min-width:0; flex:1;">
            <div class="text-xs fw-600 truncate">${escapeHtml(r.title)}</div>
            <div class="text-muted mono" style="font-size:11px;">${escapeHtml(String(r.remindAt || '').replace('T', ' '))}</div>
          </div>
          <span class="status-pill" style="font-size:11px;"><span class="dot dot-online"></span><span>${escapeHtml(cd)}</span></span>
        </div>
      `;
    }).join('');
  }

  function renderAlerts() {
    const wrap = $('#home-alerts-list');
    if (!wrap) return;
    const alerts = hState.summary?.alerts || [];
    if (!alerts.length) {
      wrap.innerHTML = `<div class="text-xs text-success">✓ 未来 15 天内暂无即将到期的模型、VPN 或软件订阅。</div>`;
      return;
    }
    wrap.innerHTML = alerts.map(a => {
      const badgeText = a.daysLeft < 0 ? `已过期 ${Math.abs(a.daysLeft)} 天` : a.daysLeft === 0 ? '今天到期' : `剩 ${a.daysLeft} 天`;
      const cls = a.daysLeft <= 3 ? 'text-error' : 'text-warning';
      return `
        <button type="button" class="home-alert-row" data-jump-module="${escapeHtml(a.moduleKey)}">
          <div class="row" style="gap:6px; min-width:0;">
            <span class="tag">${escapeHtml(a.moduleLabel)}</span>
            <span class="text-xs fw-600 truncate">${escapeHtml(a.name)}</span>
          </div>
          <span class="text-xs mono fw-600 ${cls}" style="flex-shrink:0;">${escapeHtml(badgeText)}</span>
        </button>
      `;
    }).join('');
  }

  // ==================== 7. 全网热点榜（百度 / GitHub / 36氪 / 少数派 / 虎嗅） ====================
  function renderHotNewsTabs() {
    $$('#home-hotnews-tabs .hotnews-tab').forEach(btn => {
      btn.dataset.active = String(btn.dataset.hotSource === hState.hotNewsSource);
    });
  }

  function renderHotNewsList(data) {
    const listEl = $('#home-hotnews-list');
    const timeEl = $('#home-hotnews-time');
    const moreEl = $('#home-hotnews-more');
    if (!listEl) return;

    if (moreEl && data?.homeUrl) moreEl.href = data.homeUrl;
    if (timeEl && data?.updatedAt) {
      const d = new Date(data.updatedAt);
      timeEl.textContent = `更新于 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    }

    const items = Array.isArray(data?.items) ? data.items : [];
    if (!items.length) {
      listEl.innerHTML = `<div class="text-xs text-muted">暂未抓取到该平台热点数据，可点击右上角「↻ 刷新」重试。</div>`;
      return;
    }

    const renderItem = (it, idx) => {
      const rank = it.rank || (idx + 1);
      const rankCls = rank === 1 ? 'is-top1' : rank === 2 ? 'is-top2' : rank === 3 ? 'is-top3' : '';
      const showDesc = data.source === 'github' && it.desc;
      return `
        <a class="hotnews-item" href="${escapeHtml(it.url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(it.desc || it.title)}">
          <span class="hotnews-rank mono ${rankCls}">${rank}</span>
          <div class="hotnews-main">
            <div class="hotnews-title truncate">${escapeHtml(it.title)}</div>
            ${showDesc ? `<div class="hotnews-desc truncate">${escapeHtml(it.desc)}</div>` : ''}
          </div>
          ${it.hot ? `<span class="hotnews-hot mono">${escapeHtml(it.hot)}</span>` : ''}
        </a>
      `;
    };

    const half = Math.ceil(items.length / 2);
    const leftItems = items.slice(0, half);
    const rightItems = items.slice(half);
    listEl.innerHTML = `
      <div class="hotnews-col">${leftItems.map((it, i) => renderItem(it, i)).join('')}</div>
      <div class="hotnews-col">${rightItems.map((it, i) => renderItem(it, half + i)).join('')}</div>
    `;
  }

  async function fetchHotNews(source = hState.hotNewsSource, force = false) {
    hState.hotNewsSource = source;
    localStorage.setItem(LS_HOTNEWS_SOURCE, source);
    renderHotNewsTabs();

    const listEl = $('#home-hotnews-list');
    if (!force && hState.hotNewsMap[source]) {
      listEl?.classList.remove('is-loading');
      renderHotNewsList(hState.hotNewsMap[source]);
      return;
    }
    // 切换时保留固定高度并仅轻度淡化，避免清空列表导致页面高度跳动和滚动条回弹
    if (listEl) {
      if (!listEl.children.length || listEl.querySelector('.hotnews-placeholder')) {
        listEl.innerHTML = `<div class="hotnews-placeholder text-xs text-muted">正在加载热点榜单...</div>`;
      } else {
        listEl.classList.add('is-loading');
      }
    }

    try {
      const qs = new URLSearchParams({ source, ...(force ? { force: '1' } : {}) });
      const res = await fetch(`/api/home/hotnews?${qs.toString()}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '加载失败');
      hState.hotNewsMap[source] = data;
      if (hState.hotNewsSource === source) {
        listEl?.classList.remove('is-loading');
        renderHotNewsList(data);
      }
    } catch (err) {
      if (hState.hotNewsSource === source && listEl) {
        listEl.classList.remove('is-loading');
        listEl.innerHTML = `<div class="hotnews-placeholder text-xs text-error">加载失败：${escapeHtml(err.message)}（可点击右上角刷新重试）</div>`;
      }
    }
  }

  // ==================== 事件绑定 ====================
  function bindHomeEvents() {
    // 左侧菜单栏收起 / 展开（自动记住状态，收起后给所有菜单项补齐悬停 title）
    const appShell = document.querySelector('.app-shell');
    const sidebarItems = $$('#sidebar-nav .sidebar-item');
    sidebarItems.forEach(item => {
      const txt = item.querySelector('.sidebar-item-text')?.textContent?.trim();
      if (txt && !item.title) item.title = txt;
    });
    if (localStorage.getItem('omnidesk_sidebar_collapsed') === 'true') {
      appShell?.classList.add('is-sidebar-collapsed');
    }
    $('#btn-sidebar-toggle')?.addEventListener('click', () => {
      const collapsed = appShell?.classList.toggle('is-sidebar-collapsed');
      localStorage.setItem('omnidesk_sidebar_collapsed', String(Boolean(collapsed)));
    });

    // 点击左上角工作台图标和标题返回工作台主页
    $('#sidebar-brand-home')?.addEventListener('click', () => {
      jumpToModule('home');
    });

    // 快捷跳转各模块
    $('#view-home')?.addEventListener('click', async (e) => {
      const jumpBtn = e.target.closest('[data-jump-module]');
      if (jumpBtn) {
        jumpToModule(jumpBtn.dataset.jumpModule);
        return;
      }

      // 书签编辑/删除
      const bmBtn = e.target.closest('button[data-bmaction]');
      if (bmBtn) {
        const action = bmBtn.dataset.bmaction;
        const id = bmBtn.dataset.bmid;
        const bm = hState.bookmarks.find(b => b.id === id);
        if (!bm) return;
        if (action === 'edit') {
          openBookmarkModal(bm);
        } else if (action === 'delete') {
          if (!confirm(`确定删除常用网站「${bm.name}」吗？`)) return;
          const res = await fetch(`/api/bookmarks/${encodeURIComponent(id)}`, { method: 'DELETE' });
          if (res.ok) {
            const data = await res.json();
            hState.bookmarks = data.items || [];
            renderBookmarks();
            toast('已删除常用网站');
          }
        }
        return;
      }

      // AI 待办操作：转定时提醒 / 忽略
      const aiBtn = e.target.closest('button[data-aitodo-action]');
      if (aiBtn && hState.aiTodosCache?.todos) {
        const idx = Number(aiBtn.dataset.idx);
        const item = hState.aiTodosCache.todos[idx];
        if (!item) return;
        if (aiBtn.dataset.aitodoAction === 'to-rem') {
          const defaultRemindAt = item.suggestedRemindAt || (() => {
            const d = new Date(Date.now() + 60 * 60000);
            return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
          })();
          if (window.omniReminders?.createFromMemoAi) {
            await window.omniReminders.createFromMemoAi({
              isReminder: true,
              title: item.title,
              content: item.detail || '',
              remindAt: defaultRemindAt,
              repeat: 'none'
            });
            toast(`已转为定时提醒：「${item.title}」`, 'success');
            fetchSummaryAndReminders();
          }
        } else if (aiBtn.dataset.aitodoAction === 'dismiss') {
          hState.aiTodosCache.todos.splice(idx, 1);
          localStorage.setItem(LS_TODO_CACHE, JSON.stringify(hState.aiTodosCache));
          renderAiTodos();
        }
      }
    });

    $('#btn-home-quick-memo')?.addEventListener('click', () => {
      jumpToModule('memos');
      setTimeout(() => $('#memo-input')?.focus(), 80);
    });
    $('#btn-home-quick-rem')?.addEventListener('click', () => {
      jumpToModule('reminders');
      setTimeout(() => $('#btn-add-reminder')?.click(), 80);
    });

    // 天气配置与刷新
    $('#btn-home-weather-refresh')?.addEventListener('click', () => fetchWeather(true));
    $('#btn-home-weather-cfg')?.addEventListener('click', () => {
      $('#hw-city').value = hState.cfg.city || '北京';
      $('#hw-commute-start').value = hState.cfg.commuteStart || '09:00';
      $('#hw-commute-end').value = hState.cfg.commuteEnd || '18:00';
      $('#home-weather-modal').classList.remove('hidden');
      setTimeout(() => $('#hw-city')?.focus(), 40);
    });
    $('#btn-close-hw-modal')?.addEventListener('click', () => $('#home-weather-modal')?.classList.add('hidden'));
    $('#btn-cancel-hw-modal')?.addEventListener('click', () => $('#home-weather-modal')?.classList.add('hidden'));
    $('#home-weather-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const city = $('#hw-city').value.trim() || '北京';
      const commuteStart = $('#hw-commute-start').value || '09:00';
      const commuteEnd = $('#hw-commute-end').value || '18:00';
      await saveHomeSettings({ city, commuteStart, commuteEnd });
      $('#home-weather-modal')?.classList.add('hidden');
      toast('地点与上下班时间已保存，正在更新天气...', 'success');
      await fetchWeather(true);
    });

    // AI 开关与手动分析按钮
    $('#home-ai-todo-toggle')?.addEventListener('change', async (e) => {
      await saveHomeSettings({ aiTodoEnabled: Boolean(e.target.checked) });
      syncAiSectionsVisibility();
    });
    $('#home-ai-commute-toggle')?.addEventListener('change', async (e) => {
      await saveHomeSettings({ aiCommuteAdviceEnabled: Boolean(e.target.checked) });
      syncAiSectionsVisibility();
    });
    $('#btn-home-ai-todo-run')?.addEventListener('click', runAiMemoTodosAnalysis);
    $('#btn-home-ai-commute-run')?.addEventListener('click', runAiCommuteAdvice);

    // 常用网站弹窗
    $('#btn-add-bookmark')?.addEventListener('click', () => openBookmarkModal(null));
    $('#btn-close-bm-modal')?.addEventListener('click', closeBookmarkModal);
    $('#btn-cancel-bm-modal')?.addEventListener('click', closeBookmarkModal);
    $('#bookmark-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = $('#bm-id').value;
      const payload = {
        name: $('#bm-name').value.trim(),
        url: $('#bm-url').value.trim(),
        desc: $('#bm-desc').value.trim()
      };
      if (!payload.name || !payload.url) return;
      try {
        const res = await fetch(id ? `/api/bookmarks/${encodeURIComponent(id)}` : '/api/bookmarks', {
          method: id ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '保存失败');
        hState.bookmarks = data.items || [];
        renderBookmarks();
        closeBookmarkModal();
        toast(id ? '常用网站已更新' : '已添加常用网站', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // 全网热点榜 Tab 切换与强制刷新
    $('#home-hotnews-tabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-hot-source]');
      if (!btn) return;
      fetchHotNews(btn.dataset.hotSource, false);
    });
    $('#btn-home-hotnews-refresh')?.addEventListener('click', () => {
      fetchHotNews(hState.hotNewsSource, true);
    });

    window.addEventListener('omnidesk:module-change', (e) => {
      if (e.detail?.module === 'home') {
        fetchSummaryAndReminders();
        renderAiTodos();
      }
    });
  }

  // ==================== 启动初始化 ====================
  updateClockAndDates();
  setInterval(updateClockAndDates, 1000);
  bindHomeEvents();
  renderAiTodos();
  loadHomeSettings().then(() => {
    fetchWeather(false);
  });
  fetchBookmarks();
  fetchSummaryAndReminders();
  fetchHotNews(hState.hotNewsSource, false);
  setInterval(() => {
    if (!$('#view-home')?.classList.contains('hidden')) {
      renderHomeRemindersPreview();
    }
  }, 30000);
})();
