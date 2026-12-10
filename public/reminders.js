// =========================================================================
// OmniDesk - 定时提醒任务模块（Chrome 系统桌面通知 + 循环调度 + AI 自动创建）
// =========================================================================
(function initRemindersModule() {
  const LS_REM_VIEW = 'omnidesk_reminders_view_mode';
  const nowInit = new Date();
  const rState = {
    items: [],
    filter: 'pending', // pending | all | done
    viewMode: localStorage.getItem(LS_REM_VIEW) === 'calendar' ? 'calendar' : 'list', // list | calendar
    search: '',
    filterDate: '',    // YYYY-MM-DD（点击日历日期筛选）
    calYear: nowInit.getFullYear(),
    calMonth: nowInit.getMonth(), // 0-11
    selectedIds: new Set(),
    firingIds: new Set()
  };

  const REPEAT_LABELS = {
    none: '仅一次',
    daily: '每天',
    weekly: '每周',
    monthly: '每月'
  };

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function formatDateTimeLocal(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function formatDisplayDateTime(ms) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '--';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function formatCountdown(ms) {
    const diff = ms - Date.now();
    if (diff <= 0) return '已到点';
    const totalMin = Math.ceil(diff / 60000);
    if (totalMin < 60) return `${totalMin} 分钟后`;
    const hours = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    if (hours < 24) return mins > 0 ? `${hours} 小时 ${mins} 分后` : `${hours} 小时后`;
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    return remH > 0 ? `${days} 天 ${remH} 小时后` : `${days} 天后`;
  }

  // 计算循环任务的下一次触发时间（确保严格晚于当前时间）
  function computeNextRepeatMs(baseMs, repeat) {
    const d = new Date(baseMs);
    const now = Date.now();
    let guard = 0;
    while (d.getTime() <= now && guard < 1000) {
      guard++;
      if (repeat === 'daily') d.setDate(d.getDate() + 1);
      else if (repeat === 'weekly') d.setDate(d.getDate() + 7);
      else if (repeat === 'monthly') d.setMonth(d.getMonth() + 1);
      else break;
    }
    return d.getTime();
  }

  // 使用 Web Audio API 播放柔和双音提示音（零外部音频依赖）
  function playGentleChime() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const now = ctx.currentTime;
      const playTone = (freq, start, dur) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, start);
        gain.gain.setValueAtTime(0.001, start);
        gain.gain.exponentialRampToValueAtTime(0.14, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, start + dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + dur + 0.02);
      };
      playTone(880, now, 0.22);
      playTone(1174.66, now + 0.18, 0.32);
    } catch (_) {}
  }

  // ==================== 系统通知权限管理（前后台智能路由：前台页内提醒，后台/离线系统原生通知） ====================
  function hasBrowserNotifyPermission() {
    return 'Notification' in window && Notification.permission === 'granted';
  }

  function isPageForegroundActive() {
    if (document.visibilityState !== 'visible') return false;
    return typeof document.hasFocus === 'function' ? document.hasFocus() : true;
  }

  function updatePermissionBanner() {
    const dot = $('#rem-perm-dot');
    const title = $('#rem-perm-title');
    const desc = $('#rem-perm-desc');
    const btnReq = $('#btn-rem-request-perm');
    if (!title) return;

    if (!('Notification' in window)) {
      if (dot) dot.className = 'dot dot-online';
      title.textContent = '系统原生桌面通知已就绪（当前浏览器不支持网页通知 API）';
      if (desc) desc.textContent = '正在浏览工作台时页内弹出确认框；切走标签页、切到其他软件或关闭网页时，后台自动弹出系统原生桌面通知。';
      btnReq?.classList.add('hidden');
      return;
    }

    const perm = Notification.permission;
    if (perm === 'granted') {
      if (dot) dot.className = 'dot dot-online';
      title.textContent = '智能前后台通知已就绪（系统原生通知 + 浏览器通知兜底）';
      if (desc) desc.textContent = '正在浏览工作台时仅页内提醒不打扰；切走标签页、切到其他软件或关闭网页时，自动推送系统原生桌面通知。';
      btnReq?.classList.add('hidden');
    } else if (perm === 'denied') {
      if (dot) dot.className = 'dot dot-online';
      title.textContent = '系统原生桌面通知已就绪（浏览器通知权限被拦截）';
      if (desc) desc.textContent = '切走标签页、切到其他软件或关闭网页时，后台仍会自动弹出系统原生桌面通知，无需依赖浏览器权限。';
      btnReq?.classList.add('hidden');
    } else {
      if (dot) dot.className = 'dot dot-online';
      title.textContent = '系统原生桌面通知已就绪（后台/切走页面自动系统弹窗）';
      if (desc) desc.textContent = '正在浏览工作台时页内提醒；切到其他标签页、其他软件或关闭网页时自动弹出系统桌面通知（可选开启浏览器通知作兜底）。';
      btnReq?.classList.remove('hidden');
    }
  }

  async function requestNotificationPermission() {
    if (!('Notification' in window)) {
      toast('当前浏览器不支持网页通知，但系统原生桌面通知仍正常工作', 'warning');
      return false;
    }
    try {
      const res = await Notification.requestPermission();
      updatePermissionBanner();
      window.OmniSse?.syncPresence?.();
      if (res === 'granted') {
        toast('Chrome 浏览器通知权限已开启（作为兜底通道）', 'success');
        return true;
      }
      toast('未获得浏览器通知权限，切走页面或离线时仍将由后台弹出系统原生桌面通知', 'warning');
      return false;
    } catch (err) {
      toast(`请求通知权限失败: ${err.message}`, 'error');
      return false;
    }
  }

  function fireSystemNotification(title, body, tag = '', { useBrowserNotify = true, playSound = true, showInPageToast = true } = {}) {
    if (playSound) playGentleChime();
    if (showInPageToast) {
      toast(`⏰ 提醒：${title}${body ? ' — ' + body.slice(0, 40) : ''}`, 'warning');
    }
    if (useBrowserNotify && hasBrowserNotifyPermission()) {
      try {
        const n = new Notification(`⏰ ${title}`, {
          body: body || 'OmniDesk 定时提醒时间已到',
          tag: tag || `omnidesk-rem-${Date.now()}`,
          requireInteraction: true
        });
        n.onclick = () => {
          window.focus();
          const navBtn = document.querySelector('#sidebar-nav .sidebar-item[data-module="reminders"]');
          navBtn?.click();
          n.close();
        };
      } catch (err) {
        console.warn('[Reminder Notify Error]', err);
      }
    }
  }

  // ==================== 后端 API ====================
  async function apiFetchReminders() {
    try {
      const res = await fetch('/api/reminders');
      if (!res.ok) return;
      const data = await res.json();
      rState.items = Array.isArray(data.items) ? data.items : [];
      updateSidebarBadge();
      renderRemindersList();
    } catch (_) {}
  }

  async function apiCreateReminder(payload) {
    const res = await fetch('/api/reminders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '创建提醒失败');
    rState.items = data.items || rState.items;
    updateSidebarBadge();
    renderRemindersList();
    return data.item;
  }

  async function apiUpdateReminder(id, patch) {
    const res = await fetch(`/api/reminders/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '更新提醒失败');
    rState.items = data.items || rState.items;
    updateSidebarBadge();
    renderRemindersList();
    return data.item;
  }

  async function apiDeleteReminder(id) {
    const res = await fetch(`/api/reminders/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '删除提醒失败');
    rState.items = data.items || rState.items.filter(r => r.id !== id);
    rState.selectedIds.delete(id);
    updateSidebarBadge();
    renderRemindersList();
  }

  async function apiBatchDeleteReminders(ids) {
    const res = await fetch('/api/reminders/batch-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '批量删除失败');
    rState.items = data.items || [];
    rState.selectedIds.clear();
    updateSidebarBadge();
    renderRemindersList();
    return data.deletedCount || ids.length;
  }

  function updateSidebarBadge() {
    const el = $('#sidebar-reminders-count');
    if (!el) return;
    const pendingCount = rState.items.filter(r => r.status === 'pending').length;
    el.textContent = String(pendingCount);
  }

  function getDateKeyFromMs(ms) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '未定日期';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function getHhmmFromMs(ms) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '--:--';
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function formatDayHeaderLabel(dateKey) {
    const m = dateKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return dateKey;
    const target = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    const weeks = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const diffDays = Math.round((target.getTime() - today.getTime()) / 86400000);
    const rel = diffDays === 0 ? '今天' : diffDays === 1 ? '明天' : diffDays === 2 ? '后天' : diffDays === -1 ? '昨天' : diffDays > 0 ? `${diffDays} 天后` : `${Math.abs(diffDays)} 天前`;
    return `${dateKey} · ${weeks[target.getDay()]} · ${rel}`;
  }

  function getFilteredReminders() {
    const q = rState.search.trim().toLowerCase();
    const filtered = rState.items.filter(item => {
      if (rState.filter === 'pending' && item.status !== 'pending' && item.status !== 'paused') return false;
      if (rState.filter === 'done' && item.status !== 'done' && item.status !== 'triggered') return false;
      if (rState.filterDate && getDateKeyFromMs(item.remindAtMs) !== rState.filterDate) return false;
      if (q) {
        const hay = `${item.title} ${item.content || ''} ${item.remindAt || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    filtered.sort((a, b) => {
      const aActive = a.status === 'pending' || a.status === 'paused';
      const bActive = b.status === 'pending' || b.status === 'paused';
      if (aActive && !bActive) return -1;
      if (!aActive && bActive) return 1;
      if (aActive && bActive) return (a.remindAtMs || 0) - (b.remindAtMs || 0);
      return (b.createdAt || 0) - (a.createdAt || 0);
    });
    return filtered;
  }

  function syncSelectionToolbar(filtered) {
    const validIds = new Set(rState.items.map(r => r.id));
    for (const id of Array.from(rState.selectedIds)) {
      if (!validIds.has(id)) rState.selectedIds.delete(id);
    }
    const selCount = rState.selectedIds.size;
    const delBtn = $('#btn-rem-batch-delete');
    const countEl = $('#rem-selected-count');
    if (countEl) countEl.textContent = String(selCount);
    if (delBtn) delBtn.classList.toggle('hidden', selCount === 0);

    const selAllBtn = $('#btn-rem-select-all');
    if (selAllBtn) {
      const allSelected = filtered.length > 0 && filtered.every(r => rState.selectedIds.has(r.id));
      selAllBtn.textContent = allSelected ? '取消全选' : '全选当前';
    }

    const datePill = $('#rem-date-filter-pill');
    if (datePill) {
      if (rState.filterDate) {
        datePill.textContent = `📅 ${rState.filterDate} ✕`;
        datePill.classList.remove('hidden');
      } else {
        datePill.classList.add('hidden');
      }
    }
  }

  function renderReminderCalendar() {
    const grid = $('#rem-cal-grid');
    const titleEl = $('#rem-cal-title');
    if (!grid || !titleEl) return;

    const y = rState.calYear;
    const m = rState.calMonth;
    titleEl.textContent = `${y} 年 ${m + 1} 月`;

    // 统计每天提醒数量（按当前状态过滤条件统计）
    const dayCounts = new Map();
    for (const item of rState.items) {
      if (rState.filter === 'pending' && item.status !== 'pending' && item.status !== 'paused') continue;
      if (rState.filter === 'done' && item.status !== 'done' && item.status !== 'triggered') continue;
      const dk = getDateKeyFromMs(item.remindAtMs);
      dayCounts.set(dk, (dayCounts.get(dk) || 0) + 1);
    }

    const firstDay = new Date(y, m, 1).getDay();
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    const todayKey = getDateKeyFromMs(Date.now());

    const cells = [];
    for (let i = 0; i < firstDay; i++) {
      cells.push('<button type="button" class="rem-cal-cell" disabled></button>');
    }
    for (let d = 1; d <= daysInMonth; d++) {
      const dk = `${y}-${pad2(m + 1)}-${pad2(d)}`;
      const cnt = dayCounts.get(dk) || 0;
      const cls = [
        'rem-cal-cell',
        dk === todayKey ? 'is-today' : '',
        cnt > 0 ? 'has-items' : '',
        rState.filterDate === dk ? 'is-active' : ''
      ].filter(Boolean).join(' ');
      cells.push(
        `<button type="button" class="${cls}" data-rem-cal-date="${dk}" title="${dk}${cnt ? ` · ${cnt} 条提醒` : ''}">
          <span>${d}</span>
          ${cnt > 0 ? `<span class="rem-cal-count">${cnt}条</span>` : ''}
        </button>`
      );
    }
    grid.innerHTML = cells.join('');
  }

  // ==================== 视图切换 & Google Calendar 风格大月历 ====================
  function syncReminderViewMode() {
    const isCal = rState.viewMode === 'calendar';
    $('#rem-list-layout')?.classList.toggle('hidden', isCal);
    $('#rem-bigcal-wrap')?.classList.toggle('hidden', !isCal);
    $('#btn-rem-select-all')?.classList.toggle('hidden', isCal);
    if (isCal) {
      $('#btn-rem-batch-delete')?.classList.add('hidden');
    }
    $$('.rem-view-btn').forEach((btn) => {
      btn.dataset.active = String(btn.dataset.remView === rState.viewMode);
    });
  }

  function renderBigCalendar() {
    const grid = $('#rem-bigcal-grid');
    const titleEl = $('#rem-bigcal-title');
    const countEl = $('#rem-bigcal-month-count');
    if (!grid || !titleEl) return;

    const y = rState.calYear;
    const m = rState.calMonth;
    titleEl.textContent = `${y} 年 ${m + 1} 月`;

    // 按当前状态过滤与关键词搜索聚合所有匹配提醒到日期桶
    const q = rState.search.trim().toLowerCase();
    const dayMap = new Map();
    const monthPrefix = `${y}-${pad2(m + 1)}-`;
    let monthTotal = 0;

    for (const item of rState.items) {
      if (rState.filter === 'pending' && item.status !== 'pending' && item.status !== 'paused') continue;
      if (rState.filter === 'done' && item.status !== 'done' && item.status !== 'triggered') continue;
      if (q) {
        const hay = `${item.title} ${item.content || ''} ${item.remindAt || ''}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const dk = getDateKeyFromMs(item.remindAtMs);
      if (!dayMap.has(dk)) dayMap.set(dk, []);
      dayMap.get(dk).push(item);
      if (dk.startsWith(monthPrefix)) monthTotal++;
    }

    // 每日内按时间升序排列
    for (const list of dayMap.values()) {
      list.sort((a, b) => (a.remindAtMs || 0) - (b.remindAtMs || 0));
    }

    if (countEl) countEl.textContent = `本月 ${monthTotal} 条`;

    // 计算完整月历矩阵（含上月尾与下月头，共 35 或 42 格）
    const firstDayOfWeek = new Date(y, m, 1).getDay(); // 0=周日
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    const totalCells = Math.ceil((firstDayOfWeek + daysInMonth) / 7) * 7;
    const startDate = new Date(y, m, 1 - firstDayOfWeek);
    const todayKey = getDateKeyFromMs(Date.now());
    const MAX_EVENTS_PER_CELL = 4;

    const cellsHtml = [];
    for (let i = 0; i < totalCells; i++) {
      const cellDate = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate() + i);
      const cy = cellDate.getFullYear();
      const cm = cellDate.getMonth();
      const cd = cellDate.getDate();
      const dk = `${cy}-${pad2(cm + 1)}-${pad2(cd)}`;
      const isOtherMonth = cm !== m;
      const isToday = dk === todayKey;
      const dow = cellDate.getDay();
      const isWeekend = dow === 0 || dow === 6;

      const dayItems = dayMap.get(dk) || [];
      const visibleItems = dayItems.slice(0, MAX_EVENTS_PER_CELL);
      const hiddenCount = dayItems.length - visibleItems.length;

      const eventsHtml = visibleItems.map((item) => {
        const isDone = item.status === 'done' || item.status === 'triggered';
        const isPaused = item.status === 'paused';
        const stateCls = isDone ? 'is-done' : isPaused ? 'is-paused' : '';
        const hhmm = getHhmmFromMs(item.remindAtMs);
        const icons = [
          item.repeat && item.repeat !== 'none' ? '🔁' : '',
          item.emailNotify ? '📧' : ''
        ].filter(Boolean).join('');
        const tip = `${hhmm} ${item.title}${item.content ? '\n' + item.content : ''}`;
        return `
          <button type="button" class="rem-bigcal-event ${stateCls}" data-bigcal-edit="${escapeHtml(item.id)}" title="${escapeHtml(tip)}">
            <span class="rem-bigcal-ev-time mono">${escapeHtml(hhmm)}</span>
            <span class="rem-bigcal-ev-title">${icons ? icons + ' ' : ''}${escapeHtml(item.title)}</span>
          </button>
        `;
      }).join('');

      const moreHtml = hiddenCount > 0
        ? `<button type="button" class="rem-bigcal-more" data-bigcal-more="${dk}">+${hiddenCount} 条更多</button>`
        : '';

      const dayLabel = cd === 1 && isOtherMonth ? `${cm + 1}月1日` : String(cd);
      const cellCls = [
        'rem-bigcal-cell',
        isOtherMonth ? 'is-other-month' : '',
        isToday ? 'is-today' : '',
        isWeekend ? 'is-weekend' : ''
      ].filter(Boolean).join(' ');

      cellsHtml.push(`
        <div class="${cellCls}" data-bigcal-date="${dk}">
          <div class="rem-bigcal-cell-top">
            <span class="rem-bigcal-daynum">${escapeHtml(dayLabel)}</span>
            <button type="button" class="rem-bigcal-add-btn" data-bigcal-add="${dk}" title="在 ${dk} 新建提醒">+</button>
          </div>
          <div class="rem-bigcal-events">
            ${eventsHtml}
            ${moreHtml}
          </div>
        </div>
      `);
    }

    grid.innerHTML = cellsHtml.join('');
  }

  // ==================== 渲染按日分组时间线 + 日历表 ====================
  function renderRemindersList() {
    const listEl = $('#reminders-list');
    const emptyEl = $('#reminders-empty');
    if (!listEl || !emptyEl) return;

    syncReminderViewMode();
    renderReminderCalendar();
    renderBigCalendar();
    const filtered = getFilteredReminders();
    syncSelectionToolbar(filtered);

    if (!filtered.length) {
      listEl.innerHTML = '';
      emptyEl.classList.remove('hidden');
      return;
    }
    emptyEl.classList.add('hidden');

    // 按日期分组聚合
    const groups = new Map();
    for (const item of filtered) {
      const dk = getDateKeyFromMs(item.remindAtMs);
      if (!groups.has(dk)) groups.set(dk, []);
      groups.get(dk).push(item);
    }

    listEl.innerHTML = Array.from(groups.entries()).map(([dateKey, items]) => {
      const allDaySelected = items.every(it => rState.selectedIds.has(it.id));
      const itemsHtml = items.map(item => {
        const isPending = item.status === 'pending';
        const isPaused = item.status === 'paused';
        const isDone = item.status === 'done' || item.status === 'triggered';
        const isSel = rState.selectedIds.has(item.id);
        const statusText = isPending ? formatCountdown(item.remindAtMs)
          : isPaused ? '已暂停'
          : item.status === 'triggered' ? '已提醒' : '已完成';
        const dotCls = isPending ? 'dot-online' : isPaused ? 'dot-checking' : 'dot-idle';
        const repeatLabel = REPEAT_LABELS[item.repeat] || '仅一次';

        return `
          <article class="card reminder-card rem-tl-card ${isDone ? 'is-done' : ''} ${isSel ? 'is-selected' : ''}" data-rem-id="${escapeHtml(item.id)}">
            <label style="display:flex; align-items:center; padding-top:4px; cursor:pointer;">
              <input type="checkbox" data-rem-select="${escapeHtml(item.id)}" ${isSel ? 'checked' : ''} />
            </label>
            <div class="rem-time-col mono">
              <span class="rem-time-hhmm">${escapeHtml(getHhmmFromMs(item.remindAtMs))}</span>
              <span style="font-size:10px; color:var(--muted);">${escapeHtml(repeatLabel)}</span>
            </div>
            <div class="row-between" style="align-items:flex-start; gap:10px; flex-wrap:wrap; flex:1; min-width:0;">
              <div class="col" style="gap:4px; flex:1; min-width:200px;">
                <div class="row" style="gap:6px; flex-wrap:wrap; align-items:center;">
                  <span class="fw-600" style="font-size:14px; ${isDone ? 'text-decoration:line-through; opacity:0.65;' : ''}">${escapeHtml(item.title)}</span>
                  <span class="status-pill"><span class="dot ${dotCls}"></span><span>${escapeHtml(statusText)}</span></span>
                  ${item.source === 'memo-ai' ? '<span class="provider-protocol-badge">✨ AI识别</span>' : ''}
                  ${item.emailNotify ? '<span class="provider-protocol-badge" title="重要提醒：到点同步推飞书（如已启用），超时未确认自动发邮件兜底">🔔 飞书/邮件</span>' : ''}
                  ${item.acknowledgedAt ? '<span class="provider-protocol-badge" style="color:var(--success, #22c55e);">✅ 已确认</span>' : ''}
                  ${item.emailSentAt ? '<span class="provider-protocol-badge" style="color:var(--warning, #f59e0b);">✉️ 已发邮件</span>' : ''}
                </div>
                ${item.content ? `<div class="text-xs text-muted" style="line-height:1.5;">${escapeHtml(item.content)}</div>` : ''}
              </div>
              <div class="row" style="gap:4px; flex-shrink:0; flex-wrap:wrap;">
                ${item.status === 'triggered' && !item.acknowledgedAt ? `<button type="button" data-raction="ack" data-rid="${escapeHtml(item.id)}" class="btn btn-primary btn-xs">✅ 我知道了</button>` : ''}
                ${isPending ? `<button type="button" data-raction="snooze" data-rid="${escapeHtml(item.id)}" class="btn btn-outline btn-xs" title="延后 10 分钟">+10分</button>` : ''}
                ${isPending ? `<button type="button" data-raction="pause" data-rid="${escapeHtml(item.id)}" class="btn btn-outline btn-xs">暂停</button>` : ''}
                ${isPaused ? `<button type="button" data-raction="resume" data-rid="${escapeHtml(item.id)}" class="btn btn-secondary btn-xs">恢复</button>` : ''}
                ${!isDone ? `<button type="button" data-raction="done" data-rid="${escapeHtml(item.id)}" class="btn btn-secondary btn-xs">完成</button>` : ''}
                <button type="button" data-raction="edit" data-rid="${escapeHtml(item.id)}" class="btn btn-outline btn-xs">编辑</button>
                <button type="button" data-raction="delete" data-rid="${escapeHtml(item.id)}" class="btn btn-ghost-danger btn-xs">删</button>
              </div>
            </div>
          </article>
        `;
      }).join('');

      return `
        <div class="rem-day-group">
          <div class="rem-day-header">
            <label class="row" style="gap:8px; cursor:pointer; font-weight:600;">
              <input type="checkbox" data-rem-day-select="${escapeHtml(dateKey)}" ${allDaySelected ? 'checked' : ''} />
              <span>📅 ${escapeHtml(formatDayHeaderLabel(dateKey))}</span>
            </label>
            <span class="badge-count">${items.length} 条</span>
          </div>
          <div class="rem-day-items">${itemsHtml}</div>
        </div>
      `;
    }).join('');
  }

  // ==================== 弹窗管理 ====================
  const ackQueue = [];
  let currentAckItem = null;

  function renderNextAckModal() {
    const modal = $('#rem-ack-modal');
    if (!modal) return;
    if (currentAckItem) return;
    const next = ackQueue.shift();
    if (!next) {
      modal.classList.add('hidden');
      return;
    }
    currentAckItem = next;
    const titleEl = $('#rem-ack-title');
    const contentEl = $('#rem-ack-content');
    const timeEl = $('#rem-ack-time');
    const emailTag = $('#rem-ack-email-tag');
    if (titleEl) titleEl.textContent = next.title || '定时提醒';
    if (contentEl) contentEl.textContent = next.content || '（无详细备注）';
    if (timeEl) timeEl.textContent = `预定时间：${next.remindAt || ''}`;
    if (emailTag) emailTag.classList.toggle('hidden', !next.emailNotify);
    modal.classList.remove('hidden');
  }

  function enqueueDueReminderAck(item) {
    if (!item || !item.id) return;
    if (currentAckItem?.id === item.id) return;
    if (ackQueue.some((x) => x.id === item.id)) return;
    ackQueue.push(item);
    renderNextAckModal();
  }

  function openReminderModal(item = null, presetDateKey = '') {
    $('#reminder-modal-title').textContent = item ? '编辑定时提醒' : '新建定时提醒';
    $('#rf-id').value = item ? item.id : '';
    $('#rf-title').value = item ? (item.title || '') : '';
    $('#rf-content').value = item ? (item.content || '') : '';
    $('#rf-repeat').value = item ? (item.repeat || 'none') : 'none';
    const emailCb = $('#rf-emailNotify');
    if (emailCb) emailCb.checked = Boolean(item?.emailNotify);
    let defaultDate;
    if (item?.remindAtMs) {
      defaultDate = new Date(item.remindAtMs);
    } else if (presetDateKey && /^\d{4}-\d{2}-\d{2}$/.test(presetDateKey)) {
      const todayKey = getDateKeyFromMs(Date.now());
      if (presetDateKey === todayKey) {
        defaultDate = new Date(Date.now() + 15 * 60000);
      } else {
        const [py, pm, pd] = presetDateKey.split('-').map(Number);
        defaultDate = new Date(py, pm - 1, pd, 9, 0, 0);
      }
    } else {
      defaultDate = new Date(Date.now() + 15 * 60000);
    }
    $('#rf-remindAt').value = formatDateTimeLocal(defaultDate);
    $('#reminder-modal').classList.remove('hidden');
    setTimeout(() => $('#rf-title')?.focus(), 40);
  }

  function closeReminderModal() {
    $('#reminder-modal')?.classList.add('hidden');
  }

  // ==================== 后端调度中心 SSE 实时订阅（触发权完全由后端常驻进程掌控） ====================
  let unsubReminderSse = null;

  function connectReminderSse() {
    if (!window.OmniSse) return;
    if (typeof unsubReminderSse === 'function') unsubReminderSse();

    unsubReminderSse = window.OmniSse.subscribe('reminders', (evName, data) => {
      if (evName === 'reminder.connected') {
        apiFetchReminders();
        return;
      }
      if (evName === 'reminder.triggered') {
        if (Array.isArray(data.reminders)) {
          rState.items = data.reminders;
          updateSidebarBadge();
          renderRemindersList();
        } else {
          apiFetchReminders();
        }
        const firedItems = Array.isArray(data.items) ? data.items : [];
        const pageActive = isPageForegroundActive();
        // 仅当页面不在前台且后端未能发送系统原生通知时，才使用浏览器 Notification API 兜底，避免双重弹窗
        const shouldUseBrowserNotify = !pageActive && !data.desktopNotified;
        // 若后端已发送带提示音的系统原生 Toast，页内不再叠加播放第二声提示音
        const shouldPlaySound = pageActive || !data.desktopNotified;
        for (const item of firedItems) {
          const tag = `rem-${item.id}-${item.dueMs || item.remindAtMs || Date.now()}`;
          fireSystemNotification(item.title, item.content, tag, {
            useBrowserNotify: shouldUseBrowserNotify,
            playSound: shouldPlaySound,
            showInPageToast: pageActive
          });
          enqueueDueReminderAck(item);
        }
      }
    });
  }

  // ==================== 事件绑定 ====================
  function bindReminderEvents() {
    $('#btn-rem-request-perm')?.addEventListener('click', requestNotificationPermission);
    $('#btn-rem-test-desktop')?.addEventListener('click', async () => {
      try {
        const res = await fetch('/api/reminders/test-desktop-notify', { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok) {
          toast('已发送后端系统原生桌面通知，请查看桌面右下角弹窗', 'success');
        } else {
          toast('当前平台暂不支持系统原生桌面通知', 'warning');
        }
      } catch (err) {
        toast(`发送系统原生通知失败: ${err.message}`, 'error');
      }
    });
    $('#btn-rem-test-notify')?.addEventListener('click', async () => {
      if ('Notification' in window && Notification.permission === 'default') {
        await requestNotificationPermission();
      }
      fireSystemNotification('OmniDesk 测试通知', '恭喜！你的 Chrome 浏览器通知已正常工作。', 'rem-test');
    });

    $('#btn-add-reminder')?.addEventListener('click', () => openReminderModal(null));
    $('#btn-close-reminder-modal')?.addEventListener('click', closeReminderModal);
    $('#btn-cancel-reminder-modal')?.addEventListener('click', closeReminderModal);

    $$('.rem-quick-time').forEach(btn => {
      btn.addEventListener('click', () => {
        const mins = Number(btn.dataset.mins || 15);
        $('#rf-remindAt').value = formatDateTimeLocal(new Date(Date.now() + mins * 60000));
      });
    });

    $$('.rem-filter-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        rState.filter = btn.dataset.remFilter || 'pending';
        $$('.rem-filter-btn').forEach(b => {
          b.className = `btn ${b.dataset.remFilter === rState.filter ? 'btn-primary' : 'btn-outline'} btn-xs rem-filter-btn`;
        });
        renderRemindersList();
      });
    });

    $('#rem-search')?.addEventListener('input', (e) => {
      rState.search = e.target.value || '';
      renderRemindersList();
    });

    $('#reminder-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = $('#rf-id').value;
      const payload = {
        title: $('#rf-title').value.trim(),
        remindAt: $('#rf-remindAt').value.trim(),
        repeat: $('#rf-repeat').value || 'none',
        content: $('#rf-content').value.trim(),
        emailNotify: Boolean($('#rf-emailNotify')?.checked),
        acknowledgedAt: 0,
        emailSentAt: 0,
        status: 'pending'
      };
      if (!payload.title || !payload.remindAt) {
        toast('请填写提醒标题与时间', 'error');
        return;
      }
      try {
        if (id) {
          await apiUpdateReminder(id, payload);
          toast('定时提醒已更新', 'success');
        } else {
          await apiCreateReminder(payload);
          toast('定时提醒已创建', 'success');
          if ('Notification' in window && Notification.permission === 'default') {
            requestNotificationPermission();
          }
        }
        closeReminderModal();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // 勾选单条 / 全选本日
    $('#reminders-list')?.addEventListener('change', (e) => {
      const singleCb = e.target.closest('input[data-rem-select]');
      if (singleCb) {
        const id = singleCb.dataset.remSelect;
        if (singleCb.checked) rState.selectedIds.add(id);
        else rState.selectedIds.delete(id);
        renderRemindersList();
        return;
      }
      const dayCb = e.target.closest('input[data-rem-day-select]');
      if (dayCb) {
        const dk = dayCb.dataset.remDaySelect;
        const filtered = getFilteredReminders().filter(it => getDateKeyFromMs(it.remindAtMs) === dk);
        for (const it of filtered) {
          if (dayCb.checked) rState.selectedIds.add(it.id);
          else rState.selectedIds.delete(it.id);
        }
        renderRemindersList();
      }
    });

    // 全选当前视图 & 批量删除
    $('#btn-rem-select-all')?.addEventListener('click', () => {
      const filtered = getFilteredReminders();
      const allSelected = filtered.length > 0 && filtered.every(r => rState.selectedIds.has(r.id));
      for (const r of filtered) {
        if (allSelected) rState.selectedIds.delete(r.id);
        else rState.selectedIds.add(r.id);
      }
      renderRemindersList();
    });

    $('#btn-rem-batch-delete')?.addEventListener('click', async () => {
      const ids = Array.from(rState.selectedIds);
      if (!ids.length) return;
      if (!confirm(`确定批量删除已选中的 ${ids.length} 条定时提醒吗？`)) return;
      try {
        const cnt = await apiBatchDeleteReminders(ids);
        toast(`已批量删除 ${cnt} 条定时提醒`, 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // 列表 / 大月历视图切换
    $$('.rem-view-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextView = btn.dataset.remView === 'calendar' ? 'calendar' : 'list';
        rState.viewMode = nextView;
        localStorage.setItem(LS_REM_VIEW, nextView);
        renderRemindersList();
      });
    });

    // 日历翻月 / 回今天 / 点击日期筛选（小日历与大月历共享年月状态）
    const goPrevMonth = () => {
      rState.calMonth--;
      if (rState.calMonth < 0) { rState.calMonth = 11; rState.calYear--; }
      renderReminderCalendar();
      renderBigCalendar();
    };
    const goNextMonth = () => {
      rState.calMonth++;
      if (rState.calMonth > 11) { rState.calMonth = 0; rState.calYear++; }
      renderReminderCalendar();
      renderBigCalendar();
    };
    const goTodayMonth = () => {
      const now = new Date();
      rState.calYear = now.getFullYear();
      rState.calMonth = now.getMonth();
      rState.filterDate = '';
      renderRemindersList();
    };

    $('#btn-rem-cal-prev')?.addEventListener('click', goPrevMonth);
    $('#btn-rem-cal-next')?.addEventListener('click', goNextMonth);
    $('#btn-rem-cal-today')?.addEventListener('click', goTodayMonth);
    $('#btn-rem-bigcal-prev')?.addEventListener('click', goPrevMonth);
    $('#btn-rem-bigcal-next')?.addEventListener('click', goNextMonth);
    $('#btn-rem-bigcal-today')?.addEventListener('click', goTodayMonth);

    // 大月历格子交互：点击事件编辑、点击 +N 更多切回列表看当天、点击空白或 + 在当日新建
    $('#rem-bigcal-grid')?.addEventListener('click', (e) => {
      const editBtn = e.target.closest('button[data-bigcal-edit]');
      if (editBtn) {
        e.stopPropagation();
        const item = rState.items.find((r) => r.id === editBtn.dataset.bigcalEdit);
        if (item) openReminderModal(item);
        return;
      }
      const moreBtn = e.target.closest('button[data-bigcal-more]');
      if (moreBtn) {
        e.stopPropagation();
        rState.filterDate = moreBtn.dataset.bigcalMore || '';
        rState.viewMode = 'list';
        localStorage.setItem(LS_REM_VIEW, 'list');
        renderRemindersList();
        return;
      }
      const addBtn = e.target.closest('button[data-bigcal-add]');
      if (addBtn) {
        e.stopPropagation();
        openReminderModal(null, addBtn.dataset.bigcalAdd || '');
        return;
      }
      const cell = e.target.closest('.rem-bigcal-cell[data-bigcal-date]');
      if (cell) {
        openReminderModal(null, cell.dataset.bigcalDate || '');
      }
    });

    $('#rem-cal-grid')?.addEventListener('click', (e) => {
      const cell = e.target.closest('button[data-rem-cal-date]');
      if (!cell) return;
      const dk = cell.dataset.remCalDate;
      rState.filterDate = rState.filterDate === dk ? '' : dk;
      renderRemindersList();
    });
    $('#rem-date-filter-pill')?.addEventListener('click', () => {
      rState.filterDate = '';
      renderRemindersList();
    });

    $('#reminders-list')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-raction]');
      if (!btn) return;
      const action = btn.dataset.raction;
      const id = btn.dataset.rid;
      const item = rState.items.find(r => r.id === id);
      if (!item) return;

      try {
        if (action === 'edit') {
          openReminderModal(item);
        } else if (action === 'ack') {
          await apiUpdateReminder(id, { acknowledgedAt: Date.now() });
          toast('已确认收到提醒，将不再补发邮件', 'success');
        } else if (action === 'done') {
          await apiUpdateReminder(id, { status: 'done', acknowledgedAt: Date.now() });
          toast('已标记为完成', 'success');
        } else if (action === 'pause') {
          await apiUpdateReminder(id, { status: 'paused' });
          toast('已暂停该提醒');
        } else if (action === 'resume') {
          await apiUpdateReminder(id, { status: 'pending' });
          toast('已恢复该提醒', 'success');
        } else if (action === 'snooze') {
          const base = Math.max(Date.now(), item.remindAtMs || Date.now());
          const next = new Date(base + 10 * 60000);
          await apiUpdateReminder(id, {
            remindAt: formatDateTimeLocal(next),
            status: 'pending',
            acknowledgedAt: 0,
            emailSentAt: 0
          });
          toast('已延后 10 分钟提醒', 'success');
        } else if (action === 'delete') {
          if (!confirm(`确定删除提醒「${item.title}」吗？`)) return;
          await apiDeleteReminder(id);
          toast('提醒已删除');
        }
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // 网页内置到点确认弹窗按钮事件
    $('#btn-rem-ack-ok')?.addEventListener('click', async () => {
      const target = currentAckItem;
      currentAckItem = null;
      $('#rem-ack-modal')?.classList.add('hidden');
      if (target) {
        try {
          await apiUpdateReminder(target.id, { acknowledgedAt: Date.now() });
          toast('已确认「我知道了」，不会补发邮件提醒', 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
      }
      renderNextAckModal();
    });

    $('#btn-rem-ack-snooze')?.addEventListener('click', async () => {
      const target = currentAckItem;
      currentAckItem = null;
      $('#rem-ack-modal')?.classList.add('hidden');
      if (target) {
        try {
          const next = new Date(Date.now() + 10 * 60000);
          await apiUpdateReminder(target.id, {
            remindAt: formatDateTimeLocal(next),
            status: 'pending',
            acknowledgedAt: 0,
            emailSentAt: 0
          });
          toast('已延后 10 分钟再提醒', 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
      }
      renderNextAckModal();
    });

    window.addEventListener('omnidesk:module-change', (e) => {
      if (e.detail?.module === 'reminders') {
        updatePermissionBanner();
        apiFetchReminders();
      }
    });
  }

  // 暴露给随手记 AI 提醒分析调用
  window.omniReminders = {
    refresh: apiFetchReminders,
    createFromMemoAi: async (aiData, sourceMemoId = '') => {
      if (!aiData || aiData.isReminder === false || !aiData.remindAt) return null;
      // 防止重复点击 AI 分析时创建完全相同的重复提醒
      const dup = rState.items.find(
        (r) => r.status === 'pending' && r.remindAt === aiData.remindAt && r.title === (aiData.title || '随手记提醒')
      );
      if (dup) return dup;
      const created = await apiCreateReminder({
        title: aiData.title || '随手记提醒',
        content: aiData.content || '',
        remindAt: aiData.remindAt,
        repeat: aiData.repeat || 'none',
        source: 'memo-ai',
        sourceMemoId
      });
      if ('Notification' in window && Notification.permission === 'default') {
        requestNotificationPermission();
      }
      return created;
    }
  };

  bindReminderEvents();
  updatePermissionBanner();
  apiFetchReminders();
  connectReminderSse();
  // 每 30 秒刷新一次列表倒计时显示（实际到点触发完全由后端常驻调度引擎负责）
  setInterval(() => {
    if (!$('#view-reminders')?.classList.contains('hidden')) {
      renderRemindersList();
    }
  }, 30000);
})();
