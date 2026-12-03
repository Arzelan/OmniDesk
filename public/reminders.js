// =========================================================================
// OmniDesk - 定时提醒任务模块（Chrome 系统桌面通知 + 循环调度 + AI 自动创建）
// =========================================================================
(function initRemindersModule() {
  const rState = {
    items: [],
    filter: 'pending', // pending | all | done
    search: '',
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

  // ==================== Chrome 系统通知权限管理 ====================
  function updatePermissionBanner() {
    const dot = $('#rem-perm-dot');
    const title = $('#rem-perm-title');
    const desc = $('#rem-perm-desc');
    const btnReq = $('#btn-rem-request-perm');
    if (!title) return;

    if (!('Notification' in window)) {
      if (dot) dot.className = 'dot dot-error';
      title.textContent = '当前浏览器不支持系统通知 API';
      if (desc) desc.textContent = '建议使用最新版 Chrome / Edge 访问，到点时将使用页面内弹窗提醒。';
      btnReq?.classList.add('hidden');
      return;
    }

    const perm = Notification.permission;
    if (perm === 'granted') {
      if (dot) dot.className = 'dot dot-online';
      title.textContent = 'Chrome 系统桌面通知已开启';
      if (desc) desc.textContent = '任务到点将自动弹出系统级桌面通知（点击通知可回到工作台）。';
      btnReq?.classList.add('hidden');
    } else if (perm === 'denied') {
      if (dot) dot.className = 'dot dot-error';
      title.textContent = '系统通知权限已被浏览器拦截';
      if (desc) desc.textContent = '请点击 Chrome 地址栏左侧的锁/设置图标，将「通知」权限改为「允许」后刷新。';
      btnReq?.classList.add('hidden');
    } else {
      if (dot) dot.className = 'dot dot-checking';
      title.textContent = '尚未开启 Chrome 系统桌面通知';
      if (desc) desc.textContent = '点击右侧「开启系统通知」授权后，定时任务到点将直接弹出系统提醒。';
      btnReq?.classList.remove('hidden');
    }
  }

  async function requestNotificationPermission() {
    if (!('Notification' in window)) {
      toast('当前浏览器不支持系统通知', 'error');
      return false;
    }
    try {
      const res = await Notification.requestPermission();
      updatePermissionBanner();
      if (res === 'granted') {
        toast('Chrome 系统通知权限已开启', 'success');
        return true;
      }
      toast('未获得系统通知权限，将使用页内提醒', 'warning');
      return false;
    } catch (err) {
      toast(`请求通知权限失败: ${err.message}`, 'error');
      return false;
    }
  }

  function fireSystemNotification(title, body, tag = '') {
    playGentleChime();
    toast(`⏰ 提醒：${title}${body ? ' — ' + body.slice(0, 40) : ''}`, 'warning');
    if ('Notification' in window && Notification.permission === 'granted') {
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
    updateSidebarBadge();
    renderRemindersList();
  }

  function updateSidebarBadge() {
    const el = $('#sidebar-reminders-count');
    if (!el) return;
    const pendingCount = rState.items.filter(r => r.status === 'pending').length;
    el.textContent = String(pendingCount);
  }

  // ==================== 渲染提醒任务列表 ====================
  function renderRemindersList() {
    const listEl = $('#reminders-list');
    const emptyEl = $('#reminders-empty');
    if (!listEl || !emptyEl) return;

    const q = rState.search.trim().toLowerCase();
    const filtered = rState.items.filter(item => {
      if (rState.filter === 'pending' && item.status !== 'pending' && item.status !== 'paused') return false;
      if (rState.filter === 'done' && item.status !== 'done' && item.status !== 'triggered') return false;
      if (q) {
        const hay = `${item.title} ${item.content || ''} ${item.remindAt || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    // 待提醒按时间从近到远排序；已完成按创建时间倒序
    filtered.sort((a, b) => {
      const aActive = a.status === 'pending' || a.status === 'paused';
      const bActive = b.status === 'pending' || b.status === 'paused';
      if (aActive && !bActive) return -1;
      if (!aActive && bActive) return 1;
      if (aActive && bActive) return (a.remindAtMs || 0) - (b.remindAtMs || 0);
      return (b.createdAt || 0) - (a.createdAt || 0);
    });

    if (!filtered.length) {
      listEl.innerHTML = '';
      emptyEl.classList.remove('hidden');
      return;
    }
    emptyEl.classList.add('hidden');

    listEl.innerHTML = filtered.map(item => {
      const isPending = item.status === 'pending';
      const isPaused = item.status === 'paused';
      const isDone = item.status === 'done' || item.status === 'triggered';
      const statusText = isPending ? formatCountdown(item.remindAtMs)
        : isPaused ? '已暂停'
        : item.status === 'triggered' ? '已提醒' : '已完成';
      const dotCls = isPending ? 'dot-online' : isPaused ? 'dot-checking' : 'dot-idle';
      const repeatLabel = REPEAT_LABELS[item.repeat] || '仅一次';

      return `
        <article class="card reminder-card ${isDone ? 'is-done' : ''}" data-rem-id="${escapeHtml(item.id)}">
          <div class="row-between" style="align-items:flex-start; gap:10px; flex-wrap:wrap;">
            <div class="col" style="gap:5px; flex:1; min-width:220px;">
              <div class="row" style="gap:8px; flex-wrap:wrap; align-items:center;">
                <span class="fw-600" style="font-size:14.5px; ${isDone ? 'text-decoration:line-through; opacity:0.65;' : ''}">${escapeHtml(item.title)}</span>
                <span class="status-pill"><span class="dot ${dotCls}"></span><span>${escapeHtml(statusText)}</span></span>
                <span class="tag">${escapeHtml(repeatLabel)}</span>
                ${item.source === 'memo-ai' ? '<span class="provider-protocol-badge">✨ AI 随手记识别</span>' : '<span class="tag tag-outline">手动创建</span>'}
              </div>
              <div class="text-xs mono text-muted">⏰ 提醒时间：${escapeHtml(formatDisplayDateTime(item.remindAtMs))}</div>
              ${item.content ? `<div class="text-xs" style="color:var(--text); opacity:0.88; line-height:1.55;">${escapeHtml(item.content)}</div>` : ''}
            </div>
            <div class="row" style="gap:6px; flex-shrink:0; flex-wrap:wrap;">
              ${isPending ? `<button type="button" data-raction="snooze" data-rid="${escapeHtml(item.id)}" class="btn btn-outline btn-xs" title="延后 10 分钟">+10 分钟</button>` : ''}
              ${isPending ? `<button type="button" data-raction="pause" data-rid="${escapeHtml(item.id)}" class="btn btn-outline btn-xs">暂停</button>` : ''}
              ${isPaused ? `<button type="button" data-raction="resume" data-rid="${escapeHtml(item.id)}" class="btn btn-secondary btn-xs">恢复</button>` : ''}
              ${!isDone ? `<button type="button" data-raction="done" data-rid="${escapeHtml(item.id)}" class="btn btn-secondary btn-xs">完成</button>` : ''}
              <button type="button" data-raction="edit" data-rid="${escapeHtml(item.id)}" class="btn btn-outline btn-xs">编辑</button>
              <button type="button" data-raction="delete" data-rid="${escapeHtml(item.id)}" class="btn btn-ghost-danger btn-xs">删除</button>
            </div>
          </div>
        </article>
      `;
    }).join('');
  }

  // ==================== 弹窗管理 ====================
  function openReminderModal(item = null) {
    $('#reminder-modal-title').textContent = item ? '编辑定时提醒' : '新建定时提醒';
    $('#rf-id').value = item ? item.id : '';
    $('#rf-title').value = item ? (item.title || '') : '';
    $('#rf-content').value = item ? (item.content || '') : '';
    $('#rf-repeat').value = item ? (item.repeat || 'none') : 'none';
    const defaultDate = item?.remindAtMs ? new Date(item.remindAtMs) : new Date(Date.now() + 15 * 60000);
    $('#rf-remindAt').value = formatDateTimeLocal(defaultDate);
    $('#reminder-modal').classList.remove('hidden');
    setTimeout(() => $('#rf-title')?.focus(), 40);
  }

  function closeReminderModal() {
    $('#reminder-modal')?.classList.add('hidden');
  }

  // ==================== 后台定时轮询触发引擎（每 5 秒检查一次） ====================
  async function checkDueReminders() {
    const now = Date.now();
    for (const item of rState.items) {
      if (item.status !== 'pending') continue;
      if (!item.remindAtMs || item.remindAtMs > now) continue;
      if (rState.firingIds.has(item.id)) continue;

      rState.firingIds.add(item.id);
      try {
        fireSystemNotification(item.title, item.content, `rem-${item.id}-${item.remindAtMs}`);
        if (item.repeat && item.repeat !== 'none') {
          const nextMs = computeNextRepeatMs(item.remindAtMs, item.repeat);
          await apiUpdateReminder(item.id, {
            remindAt: formatDateTimeLocal(new Date(nextMs)),
            triggeredAt: now,
            status: 'pending'
          });
        } else {
          await apiUpdateReminder(item.id, {
            status: 'triggered',
            triggeredAt: now
          });
        }
      } catch (err) {
        console.warn('[Reminder Trigger Error]', err);
      } finally {
        rState.firingIds.delete(item.id);
      }
    }
  }

  // ==================== 事件绑定 ====================
  function bindReminderEvents() {
    $('#btn-rem-request-perm')?.addEventListener('click', requestNotificationPermission);
    $('#btn-rem-test-notify')?.addEventListener('click', async () => {
      if ('Notification' in window && Notification.permission === 'default') {
        await requestNotificationPermission();
      }
      fireSystemNotification('OmniDesk 测试通知', '恭喜！你的 Chrome 系统桌面通知已正常工作。', 'rem-test');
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
        } else if (action === 'done') {
          await apiUpdateReminder(id, { status: 'done' });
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
          await apiUpdateReminder(id, { remindAt: formatDateTimeLocal(next), status: 'pending' });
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
      if (!aiData || !aiData.isReminder || !aiData.remindAt) return null;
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
  // 每 5 秒检查一次到点提醒，每 30 秒刷新列表倒计时
  setInterval(checkDueReminders, 5000);
  setInterval(() => {
    if (!$('#view-reminders')?.classList.contains('hidden')) {
      renderRemindersList();
    }
  }, 30000);
})();
