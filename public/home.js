// =========================================================================
// OmniDesk - 工作台主页 (Home Dashboard)
// 时钟农历 · 天气与通勤穿衣AI建议 · 常用网站 · 近7天随手记AI待办 · 提醒与到期预警
// =========================================================================
(function initHomeModule() {
  const LS_TODO_CACHE = 'omnidesk_home_ai_todos_v1';
  const LS_COMMUTE_CACHE = 'omnidesk_home_ai_commute_v1';
  const LS_HOTNEWS_SOURCE = 'omnidesk_home_hotnews_source';
  const LS_WIDGETS_CFG = 'omnidesk_home_widgets_v1';
  const LS_SEARCH_ENG = 'omnidesk_home_search_eng';

  const SEARCH_ENGINES = {
    google:   { label: 'Google', url: q => `https://www.google.com/search?q=${encodeURIComponent(q)}` },
    baidu:    { label: '百度',   url: q => `https://www.baidu.com/s?wd=${encodeURIComponent(q)}` },
    github:   { label: 'GitHub', url: q => `https://github.com/search?q=${encodeURIComponent(q)}` },
    bilibili: { label: 'B站',    url: q => `https://search.bilibili.com/all?keyword=${encodeURIComponent(q)}` },
    zhihu:    { label: '知乎',   url: q => `https://www.zhihu.com/search?type=content&q=${encodeURIComponent(q)}` }
  };

  const DEFAULT_WIDGETS = {
    commuteProgress: true,
    searchBar: true,
    pomodoro: true,
    hotnews: true
  };

  function loadWidgetsCfg() {
    try {
      const raw = localStorage.getItem(LS_WIDGETS_CFG);
      return raw ? { ...DEFAULT_WIDGETS, ...JSON.parse(raw) } : { ...DEFAULT_WIDGETS };
    } catch (_) {
      return { ...DEFAULT_WIDGETS };
    }
  }

  const hState = {
    cfg: {
      city: '北京',
      cities: ['北京'],
      commuteStart: '09:00',
      commuteEnd: '18:00',
      aiTodoEnabled: true,
      aiCommuteAdviceEnabled: true
    },
    activeCity: '北京',
    weatherByCity: {},
    widgets: loadWidgetsCfg(),
    searchEngine: localStorage.getItem(LS_SEARCH_ENG) || 'google',
    weather: null,
    bookmarks: [],
    summary: null,
    reminders: [],
    aiTodosCache: null,
    aiCommuteCache: null,
    hotNewsSource: localStorage.getItem(LS_HOTNEWS_SOURCE) || 'baidu',
    hotNewsMap: {},
    pomo: {
      totalSec: 25 * 60,
      remainSec: 25 * 60,
      running: false,
      timer: null,
      modeMins: 25
    }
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
    updateWorkProgress(now);
  }

  // ==================== 1.5 下班倒计时 + 今日工作进度条 ====================
  function parseHHMMToMinutes(str, fallbackH) {
    const m = String(str || '').match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return fallbackH * 60;
    return Math.max(0, Math.min(23, Number(m[1]))) * 60 + Math.max(0, Math.min(59, Number(m[2])));
  }

  function updateWorkProgress(now = new Date()) {
    const textEl = $('#home-work-countdown');
    const pctEl = $('#home-work-pct');
    const barEl = $('#home-work-bar');
    if (!textEl || !pctEl || !barEl) return;

    const startMin = parseHHMMToMinutes(hState.cfg.commuteStart, 9);
    const endMin = Math.max(startMin + 30, parseHHMMToMinutes(hState.cfg.commuteEnd, 18));
    const curMin = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;

    if (curMin < startMin) {
      const diff = Math.ceil(startMin - curMin);
      const hh = Math.floor(diff / 60);
      const mm = diff % 60;
      textEl.textContent = `🌅 距上班 (${hState.cfg.commuteStart}) 还有 ${hh > 0 ? hh + ' 小时 ' : ''}${mm} 分`;
      pctEl.textContent = '0%';
      barEl.style.width = '0%';
    } else if (curMin >= endMin) {
      textEl.textContent = `🎉 已下班 (${hState.cfg.commuteEnd}) · 好好享受自由时光`;
      pctEl.textContent = '100%';
      barEl.style.width = '100%';
    } else {
      const left = Math.ceil(endMin - curMin);
      const hh = Math.floor(left / 60);
      const mm = left % 60;
      const pct = Math.min(100, Math.max(0, Math.round(((curMin - startMin) / (endMin - startMin)) * 100)));
      textEl.textContent = `🕒 距下班 (${hState.cfg.commuteEnd}) 还有 ${hh > 0 ? hh + ' 小时 ' : ''}${mm} 分`;
      pctEl.textContent = `${pct}%`;
      barEl.style.width = `${pct}%`;
    }
  }

  // ==================== 1.6 自选组件显隐 ====================
  function applyWidgetsVisibility() {
    Object.entries(hState.widgets).forEach(([key, visible]) => {
      const el = $(`#home-widget-${key}`);
      if (el) el.classList.toggle('hidden', !visible);
      const cb = document.querySelector(`input[data-home-widget="${key}"]`);
      if (cb) cb.checked = Boolean(visible);
    });
    // 如果热点榜被隐藏，下方自动切换为 2 栏更协调
    const grid = document.querySelector('.home-bento-3col');
    if (grid) grid.classList.toggle('is-no-hotnews', !hState.widgets.hotnews);
  }

  // ==================== 1.7 轻量番茄钟专注计时 ====================
  function renderPomodoro() {
    const disp = $('#home-pomo-display');
    const bar = $('#home-pomo-bar');
    const btn = $('#btn-pomo-toggle');
    if (!disp || !bar || !btn) return;
    const m = Math.floor(hState.pomo.remainSec / 60);
    const s = hState.pomo.remainSec % 60;
    disp.textContent = `${pad2(m)}:${pad2(s)}`;
    const pct = hState.pomo.totalSec > 0
      ? Math.round(((hState.pomo.totalSec - hState.pomo.remainSec) / hState.pomo.totalSec) * 100)
      : 0;
    bar.style.width = `${Math.min(100, Math.max(0, pct))}%`;
    btn.textContent = hState.pomo.running ? '暂停' : (hState.pomo.remainSec < hState.pomo.totalSec ? '继续' : '开始专注');
  }

  function stopPomodoroTimer() {
    if (hState.pomo.timer) {
      clearInterval(hState.pomo.timer);
      hState.pomo.timer = null;
    }
    hState.pomo.running = false;
  }

  function setPomodoroMode(mins) {
    stopPomodoroTimer();
    hState.pomo.modeMins = mins;
    hState.pomo.totalSec = mins * 60;
    hState.pomo.remainSec = mins * 60;
    $$('.pomo-mode-btn').forEach(b => {
      b.className = `btn ${Number(b.dataset.pomoMins) === mins ? 'btn-secondary' : 'btn-outline'} btn-xs pomo-mode-btn`;
    });
    renderPomodoro();
  }

  function togglePomodoro() {
    if (hState.pomo.running) {
      stopPomodoroTimer();
      renderPomodoro();
      window.dispatchEvent(new CustomEvent('omnidesk:pomo-state', { detail: { state: 'pause', modeMins: hState.pomo.modeMins } }));
      return;
    }
    if (hState.pomo.remainSec <= 0) {
      hState.pomo.remainSec = hState.pomo.totalSec;
    }
    hState.pomo.running = true;
    renderPomodoro();
    window.dispatchEvent(new CustomEvent('omnidesk:pomo-state', { detail: { state: 'start', modeMins: hState.pomo.modeMins } }));
    hState.pomo.timer = setInterval(() => {
      hState.pomo.remainSec--;
      if (hState.pomo.remainSec <= 0) {
        hState.pomo.remainSec = 0;
        stopPomodoroTimer();
        renderPomodoro();
        const isBreak = hState.pomo.modeMins !== 25;
        const msg = isBreak ? '休息结束，准备开始下一轮专注！' : '25 分钟专注完成！起来活动一下喝口水吧~';
        toast(`🍅 ${msg}`, 'success');
        window.dispatchEvent(new CustomEvent('omnidesk:pomo-state', { detail: { state: 'complete', isBreak, modeMins: hState.pomo.modeMins } }));
        if ('Notification' in window && Notification.permission === 'granted') {
          try {
            new Notification('🍅 OmniDesk 番茄钟提醒', { body: msg, requireInteraction: false });
          } catch (_) {}
        }
        return;
      }
      renderPomodoro();
    }, 1000);
  }

  // ==================== 2. 读取与保存主页配置 ====================
  function normalizeHomeCities(cities, primaryCity) {
    const main = String(primaryCity || '北京').trim() || '北京';
    const raw = Array.isArray(cities) ? cities : [main];
    const list = [];
    const seen = new Set();
    for (const c of [main, ...raw]) {
      const s = String(c || '').trim();
      if (s && !seen.has(s)) {
        seen.add(s);
        list.push(s);
      }
    }
    return list.length ? list.slice(0, 8) : ['北京'];
  }

  async function loadHomeSettings() {
    try {
      const res = await fetch('/api/settings');
      if (!res.ok) return;
      const data = await res.json();
      if (data?.settings?.home) {
        hState.cfg = { ...hState.cfg, ...data.settings.home };
      }
    } catch (_) {}
    hState.cfg.city = String(hState.cfg.city || '北京').trim() || '北京';
    hState.cfg.cities = normalizeHomeCities(hState.cfg.cities, hState.cfg.city);
    hState.activeCity = hState.cfg.city;
    if ($('#home-ai-todo-toggle')) $('#home-ai-todo-toggle').checked = Boolean(hState.cfg.aiTodoEnabled);
    if ($('#home-ai-commute-toggle')) $('#home-ai-commute-toggle').checked = Boolean(hState.cfg.aiCommuteAdviceEnabled);
    syncAiSectionsVisibility();
    renderWeatherCityChips();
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

  function renderWeatherCityChips() {
    const wrap = $('#home-weather-cities');
    if (!wrap) return;
    const cities = normalizeHomeCities(hState.cfg.cities, hState.cfg.city);
    if (cities.length <= 1) {
      wrap.innerHTML = '';
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');
    wrap.innerHTML = cities.map(c => {
      const active = c === hState.activeCity;
      const isDefault = c === hState.cfg.city;
      const w = hState.weatherByCity[c];
      const icon = w?.current?.weatherIcon || '';
      const temp = (w?.current?.temp !== null && w?.current?.temp !== undefined) ? `${w.current.temp}°C` : '';
      return `
        <button type="button" class="home-city-chip" data-weather-city="${escapeHtml(c)}" data-active="${active}" title="${isDefault ? '默认城市 · 点击切换预览' : '点击切换查看该城市天气'}">
          ${isDefault ? '<span style="color:var(--warning);">★</span>' : ''}
          <span>${escapeHtml(c)}</span>
          ${icon ? `<span>${icon}</span>` : ''}
          ${temp ? `<span class="city-temp mono">${escapeHtml(temp)}</span>` : ''}
        </button>
      `;
    }).join('');
  }

  async function fetchCityWeatherOnce(cityName, force = false) {
    const qs = new URLSearchParams({
      city: cityName,
      commuteStart: hState.cfg.commuteStart || '09:00',
      commuteEnd: hState.cfg.commuteEnd || '18:00',
      ...(force ? { force: '1' } : {})
    });
    const res = await fetch(`/api/home/weather?${qs.toString()}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '天气获取失败');
    hState.weatherByCity[cityName] = data.weather;
    return data.weather;
  }

  async function fetchWeather(force = false, targetCity = '') {
    const city = targetCity || hState.activeCity || hState.cfg.city || '北京';
    hState.activeCity = city;
    renderWeatherCityChips();

    if (!force && hState.weatherByCity[city]) {
      hState.weather = hState.weatherByCity[city];
      renderWeatherCard();
      renderCommuteAdviceFromCache();
      return;
    }

    const descEl = $('#home-weather-desc');
    if (descEl) descEl.textContent = '获取天气中...';
    try {
      const weather = await fetchCityWeatherOnce(city, force);
      if (hState.activeCity === city) {
        hState.weather = weather;
        renderWeatherCard();
        renderCommuteAdviceFromCache();
      }
      renderWeatherCityChips();

      // 后台静默拉取其余关注城市的微缩温度预览
      const others = normalizeHomeCities(hState.cfg.cities, hState.cfg.city).filter(c => c !== city && (force || !hState.weatherByCity[c]));
      if (others.length) {
        Promise.allSettled(others.map(c => fetchCityWeatherOnce(c, force))).then(() => {
          renderWeatherCityChips();
        });
      }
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

    listEl.innerHTML = items.map((it, i) => renderItem(it, i)).join('');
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

    // 天气卡片：点击多城市胶囊秒切城市
    $('#home-weather-cities')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-weather-city]');
      if (!btn) return;
      const city = btn.dataset.weatherCity;
      if (city) fetchWeather(false, city);
    });

    // 天气配置与多城市管理弹窗
    let draftCities = [];
    let draftDefaultCity = '北京';

    const renderDraftCitiesList = () => {
      const wrap = $('#hw-cities-list');
      if (!wrap) return;
      wrap.innerHTML = draftCities.map(c => {
        const isDef = c === draftDefaultCity;
        return `
          <div class="hw-city-row">
            <div class="row" style="gap:6px; align-items:center;">
              <span class="fw-600">${escapeHtml(c)}</span>
              ${isDef ? '<span class="tag" style="background:rgba(234,179,8,0.16); color:var(--warning); font-size:10.5px;">★ 默认展示</span>' : ''}
            </div>
            <div class="row" style="gap:5px;">
              ${!isDef ? `<button type="button" data-hw-action="default" data-hw-city="${escapeHtml(c)}" class="btn btn-outline btn-xs">设为默认</button>` : ''}
              <button type="button" data-hw-action="remove" data-hw-city="${escapeHtml(c)}" class="btn btn-ghost-danger btn-xs">删除</button>
            </div>
          </div>
        `;
      }).join('');
    };

    const addDraftCity = () => {
      const input = $('#hw-add-city-input');
      const val = (input?.value || '').trim();
      if (!val) return;
      if (!draftCities.includes(val)) {
        if (draftCities.length >= 8) {
          toast('最多支持添加 8 个关注城市', 'warning');
          return;
        }
        draftCities.push(val);
      }
      if (input) input.value = '';
      renderDraftCitiesList();
    };

    $('#btn-hw-add-city')?.addEventListener('click', addDraftCity);
    $('#hw-add-city-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addDraftCity();
      }
    });
    $('#hw-cities-list')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-hw-action]');
      if (!btn) return;
      const act = btn.dataset.hwAction;
      const c = btn.dataset.hwCity;
      if (act === 'default') {
        draftDefaultCity = c;
        renderDraftCitiesList();
      } else if (act === 'remove') {
        if (draftCities.length <= 1) {
          toast('至少需要保留 1 个城市', 'warning');
          return;
        }
        draftCities = draftCities.filter(x => x !== c);
        if (draftDefaultCity === c) draftDefaultCity = draftCities[0];
        renderDraftCitiesList();
      }
    });

    $('#btn-home-weather-refresh')?.addEventListener('click', () => fetchWeather(true, hState.activeCity));
    $('#btn-home-weather-cfg')?.addEventListener('click', () => {
      draftCities = [...normalizeHomeCities(hState.cfg.cities, hState.cfg.city)];
      draftDefaultCity = hState.cfg.city || draftCities[0] || '北京';
      if ($('#hw-add-city-input')) $('#hw-add-city-input').value = '';
      renderDraftCitiesList();
      $('#hw-commute-start').value = hState.cfg.commuteStart || '09:00';
      $('#hw-commute-end').value = hState.cfg.commuteEnd || '18:00';
      $('#home-weather-modal').classList.remove('hidden');
      setTimeout(() => $('#hw-add-city-input')?.focus(), 40);
    });
    $('#btn-close-hw-modal')?.addEventListener('click', () => $('#home-weather-modal')?.classList.add('hidden'));
    $('#btn-cancel-hw-modal')?.addEventListener('click', () => $('#home-weather-modal')?.classList.add('hidden'));
    $('#home-weather-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      // 如果输入框里还填了未点“+添加”的城市名，自动帮用户加上
      const pendingCity = ($('#hw-add-city-input')?.value || '').trim();
      if (pendingCity && !draftCities.includes(pendingCity) && draftCities.length < 8) {
        draftCities.push(pendingCity);
      }
      const cities = normalizeHomeCities(draftCities, draftDefaultCity);
      const city = cities.includes(draftDefaultCity) ? draftDefaultCity : cities[0];
      const commuteStart = $('#hw-commute-start').value || '09:00';
      const commuteEnd = $('#hw-commute-end').value || '18:00';
      await saveHomeSettings({ city, cities, commuteStart, commuteEnd });
      hState.activeCity = city;
      hState.weatherByCity = {};
      $('#home-weather-modal')?.classList.add('hidden');
      toast('关注城市与上下班时间已保存，正在更新天气...', 'success');
      await fetchWeather(true, city);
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

    // 自选主页组件菜单
    $('#btn-home-widgets-cfg')?.addEventListener('click', (e) => {
      e.stopPropagation();
      $('#home-widgets-menu')?.classList.toggle('hidden');
    });
    $('#home-widgets-menu')?.addEventListener('change', (e) => {
      const key = e.target?.dataset?.homeWidget;
      if (!key) return;
      hState.widgets[key] = Boolean(e.target.checked);
      localStorage.setItem(LS_WIDGETS_CFG, JSON.stringify(hState.widgets));
      applyWidgetsVisibility();
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#btn-home-widgets-cfg') && !e.target.closest('#home-widgets-menu')) {
        $('#home-widgets-menu')?.classList.add('hidden');
      }
    });

    // 聚合搜索栏（切换引擎 + 回车直达 + 一键清空）
    const searchInput = $('#home-search-input');
    const searchClearBtn = $('#btn-home-search-clear');
    const syncSearchClearBtn = () => {
      if (!searchClearBtn || !searchInput) return;
      searchClearBtn.classList.toggle('hidden', !searchInput.value);
    };
    const syncSearchEngines = () => {
      $$('#home-search-engines .home-eng-btn').forEach(btn => {
        btn.dataset.active = String(btn.dataset.eng === hState.searchEngine);
      });
      const eng = SEARCH_ENGINES[hState.searchEngine] || SEARCH_ENGINES.google;
      if (searchInput) searchInput.placeholder = `使用 ${eng.label} 搜索，回车直达...`;
    };
    syncSearchEngines();
    syncSearchClearBtn();

    searchInput?.addEventListener('input', syncSearchClearBtn);
    searchInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && searchInput.value) {
        e.preventDefault();
        searchInput.value = '';
        syncSearchClearBtn();
      }
    });
    searchClearBtn?.addEventListener('click', () => {
      if (!searchInput) return;
      searchInput.value = '';
      syncSearchClearBtn();
      searchInput.focus();
    });

    $('#home-search-engines')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-eng]');
      if (!btn) return;
      hState.searchEngine = btn.dataset.eng;
      localStorage.setItem(LS_SEARCH_ENG, hState.searchEngine);
      syncSearchEngines();
      searchInput?.focus();
    });
    $('#home-search-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const q = (searchInput?.value || '').trim();
      if (!q) return;
      const eng = SEARCH_ENGINES[hState.searchEngine] || SEARCH_ENGINES.google;
      window.open(eng.url(q), '_blank', 'noopener,noreferrer');
      syncSearchClearBtn();
    });

    // 番茄钟事件
    $$('.pomo-mode-btn').forEach(btn => {
      btn.addEventListener('click', () => setPomodoroMode(Number(btn.dataset.pomoMins || 25)));
    });
    $('#btn-pomo-toggle')?.addEventListener('click', togglePomodoro);
    $('#btn-pomo-reset')?.addEventListener('click', () => setPomodoroMode(hState.pomo.modeMins));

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
  applyWidgetsVisibility();
  renderPomodoro();
  updateClockAndDates();
  setInterval(updateClockAndDates, 1000);
  bindHomeEvents();
  renderAiTodos();
  loadHomeSettings().then(() => {
    updateWorkProgress();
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
