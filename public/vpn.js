/**
 * OmniDesk - 左侧模块导航 & VPN 订阅管理模块
 * 复用 app.js 中的工具函数（$ / $$ / escapeHtml / maskKey / copyText / toast / getTodayDateStr / renderExpireTag / updateFloatingShareBar）
 */
(function initVpnModule() {
  const vpnState = {
    activeModule: 'models',
    subs: [],
    systemProxy: '',
    fetchTargetSubId: '',
    fetchViewTab: 'nodes',
    lastFetchResult: null
  };

  const RENEW_CYCLE_LABELS = {
    manual: '手动指定',
    monthly: '每月循环',
    quarterly: '每季循环',
    halfyearly: '每半年循环',
    yearly: '每年循环'
  };

  function addMonthsToDateStr(dateStr, months) {
    const base = dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)
      ? new Date(dateStr + 'T00:00:00')
      : new Date();
    if (Number.isNaN(base.getTime())) return getTodayDateStr();
    const d = new Date(base.getTime());
    d.setMonth(d.getMonth() + months);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function calcNextRenewDate(cycle, baseDateStr) {
    if (cycle === 'monthly') return addMonthsToDateStr(baseDateStr, 1);
    if (cycle === 'quarterly') return addMonthsToDateStr(baseDateStr, 3);
    if (cycle === 'halfyearly') return addMonthsToDateStr(baseDateStr, 6);
    if (cycle === 'yearly') return addMonthsToDateStr(baseDateStr, 12);
    return baseDateStr || '';
  }

  function getCycleMonths(cycle) {
    return { monthly: 1, quarterly: 3, halfyearly: 6, yearly: 12 }[cycle] || 0;
  }

  function getDateDiffDays(dateStr) {
    if (!dateStr) return null;
    const today = new Date(getTodayDateStr() + 'T00:00:00');
    const target = new Date(dateStr + 'T00:00:00');
    if (Number.isNaN(target.getTime())) return null;
    return Math.round((target - today) / 86400000);
  }

  function getAirportGroupKey(sub) {
    const name = String(sub.airportName || '').trim().toLowerCase();
    if (name) return 'name:' + name;
    try {
      return 'host:' + new URL(sub.airportUrl).hostname.toLowerCase();
    } catch (_) {
      return 'raw:' + String(sub.airportUrl || '未命名机场').toLowerCase();
    }
  }

  // ==================== 左侧模块切换（支持 6 大模块并同步左下角存储路径） ====================
  const MODULE_STORAGE_FILES = {
    home: 'data/settings.json',
    models: 'data/models.json',
    vpn: 'data/vpn-subs.json',
    software: 'data/software-subs.json',
    assets: 'data/assets.json',
    memos: 'data/memos.json',
    reminders: 'data/reminders.json',
    learning: 'data/vocab.json',
    settings: 'data/settings.json'
  };

  function switchModule(mod) {
    vpnState.activeModule = mod;
    $$('#sidebar-nav .sidebar-item').forEach(btn => {
      btn.dataset.active = String(btn.dataset.module === mod);
    });
    const pathEl = $('#storage-path-text');
    const badgeEl = $('#storage-badge');
    if (pathEl && MODULE_STORAGE_FILES[mod]) {
      pathEl.textContent = `本地持久化：${MODULE_STORAGE_FILES[mod]}`;
      if (badgeEl) badgeEl.title = `当前模块数据文件：OmniDesk/${MODULE_STORAGE_FILES[mod]}（全部数据统一保存在 data/ 目录，不进 Git）`;
    }
    const isModels = mod === 'models';
    $('#main-nav')?.classList.toggle('hidden', !isModels);
    $('#home-topbar-title')?.classList.toggle('hidden', mod !== 'home');
    $('#vpn-topbar-title')?.classList.toggle('hidden', mod !== 'vpn');
    $('#software-topbar-title')?.classList.toggle('hidden', mod !== 'software');
    $('#assets-topbar-title')?.classList.toggle('hidden', mod !== 'assets');
    $('#memos-topbar-title')?.classList.toggle('hidden', mod !== 'memos');
    $('#reminders-topbar-title')?.classList.toggle('hidden', mod !== 'reminders');
    $('#learning-topbar-title')?.classList.toggle('hidden', mod !== 'learning');
    $('#settings-topbar-title')?.classList.toggle('hidden', mod !== 'settings');

    $('#view-home')?.classList.toggle('hidden', mod !== 'home');
    $('#view-vpn')?.classList.toggle('hidden', mod !== 'vpn');
    $('#view-software')?.classList.toggle('hidden', mod !== 'software');
    $('#view-assets')?.classList.toggle('hidden', mod !== 'assets');
    $('#view-memos')?.classList.toggle('hidden', mod !== 'memos');
    $('#view-reminders')?.classList.toggle('hidden', mod !== 'reminders');
    $('#view-learning')?.classList.toggle('hidden', mod !== 'learning');
    $('#view-settings')?.classList.toggle('hidden', mod !== 'settings');

    ['models', 'parser', 'playground', 'compare', 'benchmark'].forEach(t => {
      const sec = $(`#view-${t}`);
      if (!sec) return;
      if (isModels) {
        sec.classList.toggle('hidden', t !== state.activeTab);
      } else {
        sec.classList.add('hidden');
      }
    });

    if (typeof updateFloatingShareBar === 'function') {
      if (isModels) updateFloatingShareBar();
      else $('#floating-share-bar')?.classList.add('hidden');
    }

    if (mod === 'vpn') {
      refreshVpnProxyStatus();
      renderVpnGroups();
    }
    window.dispatchEvent(new CustomEvent('omnidesk:module-change', { detail: { module: mod } }));
  }

  // ==================== API 请求 ====================
  async function apiFetchVpnSubs() {
    const res = await fetch('/api/vpn/subs');
    if (!res.ok) return [];
    const data = await res.json();
    vpnState.subs = data.subs || [];
    updateVpnSidebarCount();
    return vpnState.subs;
  }

  async function apiCreateVpnSub(payload) {
    const res = await fetch('/api/vpn/subs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '保存订阅失败');
    vpnState.subs = data.subs || vpnState.subs;
    updateVpnSidebarCount();
    return data.created;
  }

  async function apiUpdateVpnSub(id, patch) {
    const res = await fetch(`/api/vpn/subs/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '更新订阅失败');
    vpnState.subs = data.subs || vpnState.subs;
    updateVpnSidebarCount();
    return data.sub;
  }

  async function apiDeleteVpnSub(id) {
    const res = await fetch(`/api/vpn/subs/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '删除订阅失败');
    vpnState.subs = data.subs || vpnState.subs.filter(s => s.id !== id);
    updateVpnSidebarCount();
  }

  async function refreshVpnProxyStatus() {
    try {
      const res = await fetch('/api/health');
      if (!res.ok) return;
      const data = await res.json();
      vpnState.systemProxy = data.systemProxy || '';
      const el = $('#vpn-stat-proxy');
      if (el) {
        el.textContent = vpnState.systemProxy || '未开启系统代理';
        el.className = vpnState.systemProxy ? 'mono text-xs fw-600 text-success truncate' : 'mono text-xs text-muted truncate';
      }
    } catch (_) {}
  }

  function updateVpnSidebarCount() {
    const el = $('#sidebar-vpn-count');
    if (el) el.textContent = String(vpnState.subs.length);
  }

  // ==================== 渲染机场分组视图 ====================
  function renderVpnGroups() {
    const subs = vpnState.subs;
    const q = ($('#vpn-search')?.value || '').trim().toLowerCase();
    const statusFilter = $('#vpn-filter-status')?.value || 'all';

    // 统计数据
    const airportKeys = new Set(subs.map(getAirportGroupKey));
    let soonCount = 0;
    let expiredCount = 0;
    let okCount = 0;
    for (const s of subs) {
      const expDays = getDateDiffDays(s.expiresAt);
      const renewDays = getDateDiffDays(s.nextRenewAt);
      if (expDays !== null && expDays < 0) expiredCount++;
      else if ((expDays !== null && expDays <= 7) || (renewDays !== null && renewDays >= 0 && renewDays <= 7)) soonCount++;
      if (s.lastCheckStatus === 'ok') okCount++;
    }
    if ($('#vpn-stat-total')) $('#vpn-stat-total').textContent = String(subs.length);
    if ($('#vpn-stat-airports')) $('#vpn-stat-airports').textContent = `${airportKeys.size} 个机场`;
    if ($('#vpn-stat-soon')) $('#vpn-stat-soon').textContent = String(soonCount);
    if ($('#vpn-stat-expired')) $('#vpn-stat-expired').textContent = `${expiredCount} 已过期`;
    if ($('#vpn-stat-ok')) $('#vpn-stat-ok').textContent = String(okCount);

    // 填充机场名自动补全 datalist
    const datalist = $('#vpn-airport-presets');
    if (datalist) {
      const names = Array.from(new Set(subs.map(s => s.airportName).filter(Boolean)));
      datalist.innerHTML = names.map(n => `<option value="${escapeHtml(n)}"></option>`).join('');
    }

    // 过滤
    const filtered = subs.filter(s => {
      const expDays = getDateDiffDays(s.expiresAt);
      const renewDays = getDateDiffDays(s.nextRenewAt);
      if (statusFilter === 'expired' && !(expDays !== null && expDays < 0)) return false;
      if (statusFilter === 'active' && (expDays !== null && expDays < 0)) return false;
      if (statusFilter === 'soon') {
        const isSoon = (expDays !== null && expDays >= 0 && expDays <= 7) || (renewDays !== null && renewDays >= 0 && renewDays <= 7);
        if (!isSoon) return false;
      }
      if (q) {
        const hay = `${s.airportName} ${s.airportUrl} ${s.accountLabel} ${s.username} ${s.couponCode} ${s.price} ${s.notes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const wrap = $('#vpn-groups-wrap');
    const empty = $('#vpn-empty');
    if (!wrap || !empty) return;

    if (filtered.length === 0) {
      wrap.innerHTML = '';
      empty.classList.remove('hidden');
      return;
    }
    empty.classList.add('hidden');

    // 按同一机场归组，实现「同一个机场的不同账号、不同订阅放在同一栏展示」
    const groupsMap = new Map();
    for (const s of filtered) {
      const gKey = getAirportGroupKey(s);
      if (!groupsMap.has(gKey)) {
        groupsMap.set(gKey, {
          key: gKey,
          airportName: s.airportName || s.airportUrl || '未命名机场',
          airportUrl: s.airportUrl || '',
          items: []
        });
      }
      const g = groupsMap.get(gKey);
      if (!g.airportUrl && s.airportUrl) g.airportUrl = s.airportUrl;
      g.items.push(s);
    }

    const isMasked = document.body.classList.contains('privacy-masked');

    wrap.innerHTML = Array.from(groupsMap.values()).map(group => `
      <section class="vpn-airport-group">
        <div class="vpn-airport-header">
          <div class="row" style="gap:8px; flex-wrap:wrap;">
            <strong style="font-size:14px;">${escapeHtml(group.airportName)}</strong>
            <span class="tag" style="font-size:11px;">${group.items.length} 条账号 / 订阅</span>
            ${group.airportUrl
              ? `<a href="${escapeHtml(group.airportUrl)}" target="_blank" rel="noopener noreferrer" class="tag source-link-tag mono" style="font-size:11px;" title="在新窗口打开机场官网">${escapeHtml(group.airportUrl)} ↗</a>`
              : ''}
          </div>
          <div class="row" style="gap:6px;">
            <button type="button" class="btn btn-secondary btn-xs" data-vpn-add-group="${escapeHtml(group.airportName)}" data-vpn-add-url="${escapeHtml(group.airportUrl)}">+ 同机场新增账号/订阅</button>
          </div>
        </div>

        <div class="vpn-airport-items">
          ${group.items.map(s => renderVpnSubRow(s, isMasked)).join('')}
        </div>
      </section>
    `).join('');
  }

  function renderVpnSubRow(s, isMasked) {
    const dotCls = s.lastCheckStatus === 'ok' ? 'dot-online'
      : s.lastCheckStatus === 'error' ? 'dot-error'
      : 'dot-idle';
    const checkText = s.lastCheckStatus === 'ok'
      ? `通畅 (${s.lastCheckMs}ms${s.lastNodeCount ? ` · ${s.lastNodeCount}节点` : ''})`
      : s.lastCheckStatus === 'error'
      ? '拉取失败'
      : '未检测';

    const renewTag = (() => {
      if (!s.nextRenewAt) return '';
      const d = getDateDiffDays(s.nextRenewAt);
      const cls = d !== null && d < 0 ? 'expire-expired' : (d !== null && d <= 7 ? 'expire-soon' : '');
      const cycleLabel = RENEW_CYCLE_LABELS[s.renewCycle] || '手动';
      return `<span class="tag tag-outline mono ${cls}" title="再次订阅周期：${escapeHtml(cycleLabel)}">续费: ${escapeHtml(s.nextRenewAt)} (${escapeHtml(cycleLabel)})</span>`;
    })();

    const hasCycle = getCycleMonths(s.renewCycle) > 0;

    return `
      <div class="vpn-sub-row">
        <div class="row-between" style="flex-wrap:wrap; gap:8px;">
          <div class="row" style="gap:6px; flex-wrap:wrap;">
            <strong class="text-sm">${escapeHtml(s.accountLabel || '默认订阅')}</strong>
            ${s.price ? `<span class="type-badge type-tts">${escapeHtml(s.price)}</span>` : ''}
            ${s.couponCode ? `<span class="tag tag-outline mono" title="优惠码">优惠码: ${escapeHtml(s.couponCode)}</span>` : ''}
            <span class="tag tag-outline mono" title="创建日">创建: ${escapeHtml(s.createdAt || '--')}</span>
            ${renderExpireTag(s.expiresAt)}
            ${renewTag}
            ${s.lastTrafficSummary ? `<span class="tag mono" style="font-size:11px;">${escapeHtml(s.lastTrafficSummary)}</span>` : ''}
          </div>
          <span class="status-pill" title="${escapeHtml(s.lastCheckError || '')}">
            <span class="dot ${dotCls}"></span>
            <span>${escapeHtml(checkText)}</span>
          </span>
        </div>

        <div class="vpn-sub-grid text-xs">
          ${(s.username || s.password) ? `
            <div class="kv-line">
              <span class="kv-text mono sensitive-field" title="${isMasked ? '已开启隐私遮罩' : escapeHtml(s.username)}">账号: ${escapeHtml(s.username || '--')}</span>
              ${s.username ? `<button type="button" data-vaction="copy-user" data-vid="${escapeHtml(s.id)}" class="copy-btn">复制账号</button>` : ''}
            </div>
            <div class="kv-line">
              <span class="kv-text mono sensitive-field">密码: ${escapeHtml(s.password ? maskKey(s.password) : '--')}</span>
              ${s.password ? `<button type="button" data-vaction="copy-pass" data-vid="${escapeHtml(s.id)}" class="copy-btn">复制密码</button>` : ''}
            </div>
          ` : ''}

          <div class="kv-line">
            <span class="kv-text mono sensitive-field" title="${isMasked ? '已开启隐私遮罩' : escapeHtml(s.subUrlDirect || '')}">国内订阅: ${escapeHtml(s.subUrlDirect || '未填写')}</span>
            ${s.subUrlDirect ? `<button type="button" data-vaction="copy-direct" data-vid="${escapeHtml(s.id)}" class="copy-btn">复制</button>` : ''}
          </div>

          <div class="kv-line">
            <span class="kv-text mono sensitive-field" title="${isMasked ? '已开启隐私遮罩' : escapeHtml(s.subUrlProxy || '')}">代理订阅: ${escapeHtml(s.subUrlProxy || '未填写')}</span>
            ${s.subUrlProxy ? `<button type="button" data-vaction="copy-proxy" data-vid="${escapeHtml(s.id)}" class="copy-btn">复制</button>` : ''}
          </div>
        </div>

        ${s.notes ? `<div class="text-xs text-muted">备注：${escapeHtml(s.notes)}</div>` : ''}
        ${s.lastCheckStatus === 'error' && s.lastCheckError ? `<div class="error-box">${escapeHtml(s.lastCheckError.slice(0, 180))}</div>` : ''}

        <div class="row-between divider-top" style="flex-wrap:wrap; gap:6px;">
          <div class="row" style="gap:6px; flex-wrap:wrap;">
            <button type="button" data-vaction="fetch" data-vid="${escapeHtml(s.id)}" class="btn btn-primary btn-xs">拉取检查 / 查看内容</button>
            ${s.couponCode ? `<button type="button" data-vaction="copy-coupon" data-vid="${escapeHtml(s.id)}" class="btn btn-outline btn-xs">复制优惠码</button>` : ''}
            ${hasCycle ? `<button type="button" data-vaction="renew-advance" data-vid="${escapeHtml(s.id)}" class="btn btn-secondary btn-xs" title="将到期日与下次续费日按循环周期顺延">完成续费 (+周期)</button>` : ''}
          </div>
          <div class="row" style="gap:4px;">
            <button type="button" data-vaction="edit" data-vid="${escapeHtml(s.id)}" class="btn btn-outline btn-xs">编辑</button>
            <button type="button" data-vaction="delete" data-vid="${escapeHtml(s.id)}" class="btn btn-outline btn-xs">删除</button>
          </div>
        </div>
      </div>
    `;
  }

  // ==================== 添加 / 编辑弹窗 ====================
  function openVpnModal(sub = null, prefill = null) {
    $('#vpn-modal-title').textContent = sub ? '编辑 VPN 订阅' : (prefill ? `为「${prefill.airportName}」新增账号/订阅` : '添加 VPN 订阅');
    $('#vf-id').value = sub ? sub.id : '';
    $('#vf-airportName').value = sub ? (sub.airportName || '') : (prefill?.airportName || '');
    $('#vf-airportUrl').value = sub ? (sub.airportUrl || '') : (prefill?.airportUrl || '');
    $('#vf-accountLabel').value = sub ? (sub.accountLabel || '') : '';
    $('#vf-username').value = sub ? (sub.username || '') : '';
    $('#vf-password').value = sub ? (sub.password || '') : '';
    $('#vf-subUrlDirect').value = sub ? (sub.subUrlDirect || '') : '';
    $('#vf-subUrlProxy').value = sub ? (sub.subUrlProxy || '') : '';
    $('#vf-createdAt').value = sub ? (sub.createdAt || getTodayDateStr()) : getTodayDateStr();
    $('#vf-expiresAt').value = sub ? (sub.expiresAt || '') : '';
    $('#vf-renewCycle').value = sub ? (sub.renewCycle || 'manual') : 'manual';
    $('#vf-nextRenewAt').value = sub ? (sub.nextRenewAt || '') : '';
    $('#vf-price').value = sub ? (sub.price || '') : '';
    $('#vf-couponCode').value = sub ? (sub.couponCode || '') : '';
    $('#vf-notes').value = sub ? (sub.notes || '') : '';
    $('#vpn-modal').classList.remove('hidden');
  }

  function closeVpnModal() {
    $('#vpn-modal').classList.add('hidden');
  }

  // ==================== 拉取订阅内容弹窗 ====================
  function openVpnFetchModal(sub) {
    vpnState.fetchTargetSubId = sub.id;
    vpnState.lastFetchResult = null;
    $('#vpn-fetch-title').textContent = `拉取检测：${sub.airportName} · ${sub.accountLabel || '默认订阅'}`;

    const sel = $('#vpn-fetch-url-kind');
    if (sub.subUrlDirect) {
      sel.value = 'direct';
      $('#vpn-fetch-use-proxy').checked = false;
    } else if (sub.subUrlProxy) {
      sel.value = 'proxy';
      $('#vpn-fetch-use-proxy').checked = true;
    }

    $('#vpn-fetch-meta').textContent = `准备就绪（当前系统代理：${vpnState.systemProxy || '未开启'}），正在自动拉取...`;
    $('#vpn-fetch-nodes-box').textContent = '拉取中...';
    $('#vpn-fetch-decoded-box').textContent = '拉取中...';
    $('#vpn-fetch-raw-box').textContent = '拉取中...';
    $('#vpn-node-filter').value = '';
    switchVpnFetchViewTab('nodes');
    $('#vpn-fetch-modal').classList.remove('hidden');

    executeVpnSubFetch();
  }

  function closeVpnFetchModal() {
    $('#vpn-fetch-modal').classList.add('hidden');
  }

  function switchVpnFetchViewTab(tab) {
    vpnState.fetchViewTab = tab;
    $$('.vpn-view-tab').forEach(btn => {
      const active = btn.dataset.vtab === tab;
      btn.className = `btn ${active ? 'btn-secondary' : 'btn-outline'} btn-xs vpn-view-tab`;
    });
    $('#vpn-fetch-nodes-box').classList.toggle('hidden', tab !== 'nodes');
    $('#vpn-fetch-decoded-box').classList.toggle('hidden', tab !== 'decoded');
    $('#vpn-fetch-raw-box').classList.toggle('hidden', tab !== 'raw');
  }

  function renderVpnNodeList() {
    const r = vpnState.lastFetchResult;
    const box = $('#vpn-fetch-nodes-box');
    if (!r || !box) return;
    const q = ($('#vpn-node-filter')?.value || '').trim().toLowerCase();
    const list = (r.nodes || []).filter(n => !q || n.toLowerCase().includes(q));
    if (list.length === 0) {
      box.textContent = (r.nodes && r.nodes.length)
        ? `没有匹配「${q}」的节点`
        : '未提取到标准节点名称，请切换到「解码后完整内容」或「原始返回内容」查看。';
      return;
    }
    box.textContent = list.map((n, i) => `${String(i + 1).padStart(3, ' ')}. ${n}`).join('\n');
  }

  async function executeVpnSubFetch() {
    const sub = vpnState.subs.find(s => s.id === vpnState.fetchTargetSubId);
    if (!sub) return;
    const urlKind = $('#vpn-fetch-url-kind').value;
    const useProxy = $('#vpn-fetch-use-proxy').checked;
    const targetUrl = urlKind === 'proxy' ? sub.subUrlProxy : sub.subUrlDirect;

    if (!targetUrl) {
      $('#vpn-fetch-meta').innerHTML = `<span class="text-error">该订阅未填写「${urlKind === 'proxy' ? '代理可用' : '国内可用'}订阅地址」，请切换另一个地址或先编辑补充。</span>`;
      return;
    }

    const btn = $('#btn-vpn-do-fetch');
    btn.disabled = true;
    btn.textContent = '拉取中...';
    $('#vpn-fetch-meta').textContent = `正在通过 ${useProxy ? `系统代理 (${vpnState.systemProxy || '自动检测'})` : '直连'} 拉取订阅...`;

    try {
      const res = await fetch('/api/vpn/fetch-sub', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subId: sub.id, urlKind, url: targetUrl, useProxy })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${data.status || res.status}`);
      }
      vpnState.lastFetchResult = data;

      const routeText = data.route === 'direct' ? '直连' : `系统代理 (${data.route})`;
      const trafficStr = data.userinfo
        ? `流量: 已用 ${data.userinfo.usedText} / 总计 ${data.userinfo.totalText} (剩 ${data.userinfo.remainingText})${data.userinfo.expireDate ? ` · 服务端到期 ${data.userinfo.expireDate}` : ''}`
        : '';

      $('#vpn-fetch-meta').innerHTML = `
        <span class="text-success fw-600">拉取通畅 (HTTP ${data.status})</span>
        &nbsp;|&nbsp; 耗时: <strong>${data.ms}ms</strong>
        &nbsp;|&nbsp; 路由: <strong>${escapeHtml(routeText)}</strong>
        &nbsp;|&nbsp; 格式: <strong>${escapeHtml(data.format)}</strong>
        &nbsp;|&nbsp; 节点数: <strong>${data.nodeCount}</strong>
        &nbsp;|&nbsp; 大小: <strong>${(data.sizeBytes / 1024).toFixed(1)} KB</strong>
        ${trafficStr ? `<br/><span class="text-success">${escapeHtml(trafficStr)}</span>` : ''}
      `;

      renderVpnNodeList();
      $('#vpn-fetch-decoded-box').textContent = data.decodedText || '（空）';
      $('#vpn-fetch-raw-box').textContent = data.rawText || '（空）';

      // 将测活结果写回本地持久化
      await apiUpdateVpnSub(sub.id, {
        lastCheckStatus: 'ok',
        lastCheckMs: data.ms,
        lastCheckTime: Date.now(),
        lastNodeCount: data.nodeCount || 0,
        lastTrafficSummary: data.userinfo ? `剩 ${data.userinfo.remainingText} / ${data.userinfo.totalText}` : '',
        lastCheckError: ''
      });
      renderVpnGroups();
    } catch (err) {
      $('#vpn-fetch-meta').innerHTML = `<span class="text-error">拉取失败：${escapeHtml(err.message || String(err))}</span>`;
      $('#vpn-fetch-nodes-box').textContent = '拉取失败';
      $('#vpn-fetch-decoded-box').textContent = '拉取失败';
      $('#vpn-fetch-raw-box').textContent = '拉取失败';
      await apiUpdateVpnSub(sub.id, {
        lastCheckStatus: 'error',
        lastCheckTime: Date.now(),
        lastCheckError: err.message || String(err)
      });
      renderVpnGroups();
    } finally {
      btn.disabled = false;
      btn.textContent = '立即拉取检查';
    }
  }

  // ==================== 事件绑定 ====================
  function bindVpnEvents() {
    // 左侧侧栏切换
    $('#sidebar-nav')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.sidebar-item[data-module]');
      if (!btn) return;
      switchModule(btn.dataset.module);
    });

    // 搜索与筛选
    $('#vpn-search')?.addEventListener('input', renderVpnGroups);
    $('#vpn-filter-status')?.addEventListener('change', renderVpnGroups);
    $('#btn-vpn-add')?.addEventListener('click', () => openVpnModal());

    // 弹窗关闭（禁止点外部遮罩误关）
    $('#btn-close-vpn-modal')?.addEventListener('click', closeVpnModal);
    $('#btn-cancel-vpn-modal')?.addEventListener('click', closeVpnModal);

    // 循环周期变更时自动推算「再次订阅日期」
    $('#vf-renewCycle')?.addEventListener('change', () => {
      const cycle = $('#vf-renewCycle').value;
      if (cycle !== 'manual') {
        const base = $('#vf-expiresAt').value || $('#vf-createdAt').value || getTodayDateStr();
        $('#vf-nextRenewAt').value = calcNextRenewDate(cycle, base);
      }
    });
    $('#vf-expiresAt')?.addEventListener('change', () => {
      const cycle = $('#vf-renewCycle').value;
      if (cycle !== 'manual' && !$('#vf-nextRenewAt').value) {
        $('#vf-nextRenewAt').value = calcNextRenewDate(cycle, $('#vf-expiresAt').value);
      }
    });

    // 表单保存
    $('#vpn-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = $('#vf-id').value;
      const payload = {
        airportName: $('#vf-airportName').value.trim(),
        airportUrl: $('#vf-airportUrl').value.trim(),
        accountLabel: $('#vf-accountLabel').value.trim() || '默认订阅',
        username: $('#vf-username').value.trim(),
        password: $('#vf-password').value.trim(),
        subUrlDirect: $('#vf-subUrlDirect').value.trim(),
        subUrlProxy: $('#vf-subUrlProxy').value.trim(),
        createdAt: $('#vf-createdAt').value || getTodayDateStr(),
        expiresAt: $('#vf-expiresAt').value || '',
        renewCycle: $('#vf-renewCycle').value || 'manual',
        nextRenewAt: $('#vf-nextRenewAt').value || '',
        price: $('#vf-price').value.trim(),
        couponCode: $('#vf-couponCode').value.trim(),
        notes: $('#vf-notes').value.trim()
      };
      try {
        if (id) {
          await apiUpdateVpnSub(id, payload);
          toast('VPN 订阅已更新', 'success');
        } else {
          await apiCreateVpnSub(payload);
          toast('VPN 订阅已保存到本地磁盘', 'success');
        }
        renderVpnGroups();
        closeVpnModal();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // 分组列表事件委托
    $('#vpn-groups-wrap')?.addEventListener('click', async (e) => {
      const addGroupBtn = e.target.closest('button[data-vpn-add-group]');
      if (addGroupBtn) {
        openVpnModal(null, {
          airportName: addGroupBtn.dataset.vpnAddGroup,
          airportUrl: addGroupBtn.dataset.vpnAddUrl
        });
        return;
      }

      const btn = e.target.closest('button[data-vaction]');
      if (!btn) return;
      const { vaction, vid } = btn.dataset;
      const sub = vpnState.subs.find(s => s.id === vid);
      if (!sub) return;

      if (vaction === 'copy-user') copyText(sub.username, '用户名');
      else if (vaction === 'copy-pass') copyText(sub.password, '密码');
      else if (vaction === 'copy-direct') copyText(sub.subUrlDirect, '国内订阅地址');
      else if (vaction === 'copy-proxy') copyText(sub.subUrlProxy, '代理订阅地址');
      else if (vaction === 'copy-coupon') copyText(sub.couponCode, '优惠码');
      else if (vaction === 'fetch') openVpnFetchModal(sub);
      else if (vaction === 'edit') openVpnModal(sub);
      else if (vaction === 'renew-advance') {
        const months = getCycleMonths(sub.renewCycle);
        if (!months) return;
        const nextExp = addMonthsToDateStr(sub.expiresAt || getTodayDateStr(), months);
        const nextRenew = addMonthsToDateStr(sub.nextRenewAt || nextExp, months);
        try {
          await apiUpdateVpnSub(sub.id, { expiresAt: nextExp, nextRenewAt: nextRenew });
          renderVpnGroups();
          toast(`已顺延到期日至 ${nextExp}，下次续费日 ${nextRenew}`, 'success');
        } catch (err) {
          toast(err.message, 'error');
        }
      } else if (vaction === 'delete') {
        if (!confirm(`确定要删除「${sub.airportName} - ${sub.accountLabel}」吗？`)) return;
        try {
          await apiDeleteVpnSub(sub.id);
          renderVpnGroups();
          toast('已删除该 VPN 订阅');
        } catch (err) {
          toast(err.message, 'error');
        }
      }
    });

    // 拉取检测弹窗事件
    $('#btn-close-vpn-fetch')?.addEventListener('click', closeVpnFetchModal);
    $('#btn-vpn-do-fetch')?.addEventListener('click', executeVpnSubFetch);
    $('#vpn-fetch-url-kind')?.addEventListener('change', () => {
      $('#vpn-fetch-use-proxy').checked = $('#vpn-fetch-url-kind').value === 'proxy';
    });
    $$('.vpn-view-tab').forEach(btn => {
      btn.addEventListener('click', () => switchVpnFetchViewTab(btn.dataset.vtab));
    });
    $('#vpn-node-filter')?.addEventListener('input', renderVpnNodeList);
    $('#btn-vpn-copy-content')?.addEventListener('click', () => {
      const r = vpnState.lastFetchResult;
      if (!r) { toast('尚无拉取内容', 'error'); return; }
      if (vpnState.fetchViewTab === 'nodes') copyText($('#vpn-fetch-nodes-box').textContent, '节点列表');
      else if (vpnState.fetchViewTab === 'decoded') copyText(r.decodedText || '', '解码后订阅内容');
      else copyText(r.rawText || '', '原始订阅内容');
    });

    // 隐私遮罩切换时同步更新 VPN 页面 tooltip
    $('#btn-privacy-mask')?.addEventListener('click', () => {
      if (vpnState.activeModule === 'vpn') {
        setTimeout(renderVpnGroups, 30);
      }
    });

    // 金库锁定/解锁时重新拉取脱敏或解密后的 VPN 数据
    window.addEventListener('omnidesk:vault-changed', async (e) => {
      const v = e.detail || {};
      if (v.enabled && !v.unlocked) {
        // 仅在编辑已有订阅时关闭弹窗清明文；新建订阅保留已填表单
        if ($('#vf-id')?.value) closeVpnModal();
        closeVpnFetchModal();
      }
      try {
        await apiFetchVpnSubs();
        renderVpnGroups();
      } catch (_) {}
    });
  }

  // 初始化
  bindVpnEvents();
  apiFetchVpnSubs().then(() => {
    refreshVpnProxyStatus();
  });
})();
