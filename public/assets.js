/**
 * OmniDesk - 软件订阅/购买记录 & 物品购买展台（含折价估算与专属待办）模块
 */
(function initSoftwareAndAssetsModule() {
  const modState = {
    software: [],
    assets: []
  };

  const USD_TO_CNY = 7.2;
  const CYCLE_LABELS = {
    monthly: '月付',
    quarterly: '季付',
    yearly: '年付',
    once: '买断'
  };
  const DEFAULT_LIFESPAN = {
    '数码电子': 3,
    '汽车出行': 8,
    '家电家居': 6,
    '摄影影音': 5,
    '穿戴配饰': 4,
    '其他': 3
  };
  const ASSET_STATUS_LABELS = {
    using: '在用',
    idle: '闲置',
    sold: '已出'
  };

  function diffDaysFromToday(dateStr) {
    if (!dateStr) return null;
    const today = new Date(getTodayDateStr() + 'T00:00:00');
    const target = new Date(dateStr + 'T00:00:00');
    if (Number.isNaN(target.getTime())) return null;
    return Math.round((target - today) / 86400000);
  }

  function formatMoney(num) {
    const n = Number(num) || 0;
    return '¥' + Math.round(n).toLocaleString('zh-CN');
  }

  // =========================================================================
  // MODULE 3: 软件订阅 / 购买记录
  // =========================================================================
  async function apiFetchSoftware() {
    const res = await fetch('/api/software');
    if (!res.ok) return [];
    const data = await res.json();
    modState.software = data.items || [];
    updateSoftwareCount();
    return modState.software;
  }

  async function apiSaveSoftware(id, payload) {
    const url = id ? `/api/software/${encodeURIComponent(id)}` : '/api/software';
    const res = await fetch(url, {
      method: id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '保存软件记录失败');
    modState.software = data.items || modState.software;
    updateSoftwareCount();
    return data;
  }

  async function apiDeleteSoftware(id) {
    const res = await fetch(`/api/software/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '删除失败');
    modState.software = data.items || modState.software.filter(x => x.id !== id);
    updateSoftwareCount();
  }

  function updateSoftwareCount() {
    const el = $('#sidebar-software-count');
    if (el) el.textContent = String(modState.software.length);
  }

  function renderSoftware() {
    const list = modState.software;
    const q = ($('#sw-search')?.value || '').trim().toLowerCase();
    const planFilter = $('#sw-filter-plan')?.value || 'all';

    let activeCount = 0;
    let monthlyRmb = 0;
    let lifetimeRmb = 0;
    let soonCount = 0;

    for (const s of list) {
      const priceRmb = (Number(s.price) || 0) * (s.currency === '$' ? USD_TO_CNY : 1);
      if (s.status !== 'paused') {
        activeCount++;
        if (s.planType === 'lifetime') {
          lifetimeRmb += priceRmb;
        } else {
          if (s.billingCycle === 'monthly') monthlyRmb += priceRmb;
          else if (s.billingCycle === 'quarterly') monthlyRmb += priceRmb / 3;
          else if (s.billingCycle === 'yearly') monthlyRmb += priceRmb / 12;
        }
      }
      const d = diffDaysFromToday(s.expiresAt);
      if (d !== null && d <= 30 && s.status !== 'paused') soonCount++;
    }

    if ($('#sw-stat-total')) $('#sw-stat-total').textContent = String(list.length);
    if ($('#sw-stat-active')) $('#sw-stat-active').textContent = `${activeCount} 使用中`;
    if ($('#sw-stat-monthly')) $('#sw-stat-monthly').textContent = formatMoney(monthlyRmb);
    if ($('#sw-stat-lifetime')) $('#sw-stat-lifetime').textContent = formatMoney(lifetimeRmb);
    if ($('#sw-stat-soon')) $('#sw-stat-soon').textContent = String(soonCount);

    const filtered = list.filter(s => {
      if (planFilter !== 'all' && s.planType !== planFilter) return false;
      if (q) {
        const hay = `${s.name} ${s.category} ${s.account} ${s.notes} ${s.websiteUrl}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const grid = $('#sw-grid');
    const empty = $('#sw-empty');
    if (!grid || !empty) return;
    if (!filtered.length) {
      grid.innerHTML = '';
      empty.classList.remove('hidden');
      return;
    }
    empty.classList.add('hidden');
    const isMasked = document.body.classList.contains('privacy-masked');

    grid.innerHTML = filtered.map(s => {
      const isLifetime = s.planType === 'lifetime';
      const priceText = `${s.currency || '¥'}${s.price || 0}${isLifetime ? ' (买断)' : '/' + (CYCLE_LABELS[s.billingCycle] || '年付')}`;
      return `
        <article class="card col" style="gap:10px;">
          <div class="row-between" style="align-items:flex-start; gap:8px;">
            <div class="row" style="gap:6px; flex-wrap:wrap;">
              <strong style="font-size:15px;">${escapeHtml(s.name)}</strong>
              <span class="type-badge type-${isLifetime ? 'tts' : 'chat'}">${isLifetime ? '一次性买断' : '周期订阅'}</span>
              <span class="tag" style="font-size:11px;">${escapeHtml(s.category || '效率工具')}</span>
              ${s.autoRenew ? '<span class="tag tag-outline expire-soon" style="font-size:11px;">自动续费</span>' : ''}
            </div>
            <span class="status-pill">
              <span class="dot ${s.status === 'paused' ? 'dot-idle' : 'dot-online'}"></span>
              <span>${s.status === 'paused' ? '已停用' : '使用中'}</span>
            </span>
          </div>

          <div class="row" style="flex-wrap:wrap; gap:6px;">
            <span class="tag fw-600 mono">${escapeHtml(priceText)}</span>
            <span class="tag tag-outline mono">购买: ${escapeHtml(s.purchaseDate || '--')}</span>
            ${isLifetime ? '<span class="tag tag-outline text-success">永久有效</span>' : renderExpireTag(s.expiresAt)}
            ${s.websiteUrl ? `<a href="${escapeHtml(s.websiteUrl)}" target="_blank" rel="noopener noreferrer" class="tag source-link-tag">官网 / 账单 ↗</a>` : ''}
          </div>

          ${(s.account || s.licenseKey) ? `
            <div class="col" style="gap:6px;">
              ${s.account ? `
                <div class="kv-line">
                  <span class="kv-text mono sensitive-field" title="${isMasked ? '已开启隐私遮罩' : escapeHtml(s.account)}">账号: ${escapeHtml(s.account)}</span>
                  <button type="button" data-sw-action="copy-acc" data-sw-id="${escapeHtml(s.id)}" class="copy-btn">复制账号</button>
                </div>
              ` : ''}
              ${s.licenseKey ? `
                <div class="kv-line">
                  <span class="kv-text mono sensitive-field">授权码: ${escapeHtml(maskKey(s.licenseKey))}</span>
                  <button type="button" data-sw-action="copy-key" data-sw-id="${escapeHtml(s.id)}" class="copy-btn">复制授权码</button>
                </div>
              ` : ''}
            </div>
          ` : ''}

          ${s.notes ? `<div class="text-xs text-muted">备注：${escapeHtml(s.notes)}</div>` : ''}

          <div class="row-between divider-top">
            <span class="text-xs text-muted">${s.status === 'paused' ? '已停止计入月均支出' : '已计入支出统计'}</span>
            <div class="row" style="gap:4px;">
              <button type="button" data-sw-action="edit" data-sw-id="${escapeHtml(s.id)}" class="btn btn-outline btn-xs">编辑</button>
              <button type="button" data-sw-action="delete" data-sw-id="${escapeHtml(s.id)}" class="btn btn-outline btn-xs">删除</button>
            </div>
          </div>
        </article>
      `;
    }).join('');
  }

  function openSoftwareModal(item = null) {
    $('#sw-modal-title').textContent = item ? '编辑软件记录' : '添加软件订阅 / 购买记录';
    $('#sf-id').value = item ? item.id : '';
    $('#sf-name').value = item ? (item.name || '') : '';
    $('#sf-category').value = item ? (item.category || '开发工具') : '开发工具';
    $('#sf-planType').value = item ? (item.planType || 'subscription') : 'subscription';
    $('#sf-billingCycle').value = item ? (item.billingCycle || 'yearly') : 'yearly';
    $('#sf-currency').value = item ? (item.currency || '¥') : '¥';
    $('#sf-price').value = item ? (item.price ?? '') : '';
    $('#sf-status').value = item ? (item.status || 'active') : 'active';
    $('#sf-purchaseDate').value = item ? (item.purchaseDate || getTodayDateStr()) : getTodayDateStr();
    $('#sf-expiresAt').value = item ? (item.expiresAt || '') : '';
    $('#sf-account').value = item ? (item.account || '') : '';
    $('#sf-licenseKey').value = item ? (item.licenseKey || '') : '';
    $('#sf-websiteUrl').value = item ? (item.websiteUrl || '') : '';
    $('#sf-notes').value = item ? (item.notes || '') : '';
    $('#sf-autoRenew').checked = Boolean(item?.autoRenew);
    $('#software-modal').classList.remove('hidden');
  }

  function closeSoftwareModal() {
    $('#software-modal').classList.add('hidden');
  }

  // =========================================================================
  // MODULE 4: 物品购买展台（高清大图 + 自动折价/日均成本 + 专属待办）
  // =========================================================================
  async function apiFetchAssets() {
    const res = await fetch('/api/assets');
    if (!res.ok) return [];
    const data = await res.json();
    modState.assets = data.items || [];
    updateAssetsCount();
    return modState.assets;
  }

  async function apiSaveAsset(id, payload) {
    const url = id ? `/api/assets/${encodeURIComponent(id)}` : '/api/assets';
    const res = await fetch(url, {
      method: id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '保存物品失败');
    modState.assets = data.items || modState.assets;
    updateAssetsCount();
    return data;
  }

  async function apiDeleteAsset(id) {
    const res = await fetch(`/api/assets/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '删除失败');
    modState.assets = data.items || modState.assets.filter(x => x.id !== id);
    updateAssetsCount();
  }

  function updateAssetsCount() {
    const el = $('#sidebar-assets-count');
    if (el) el.textContent = String(modState.assets.length);
  }

  // 折价与日均成本计算（支持直线折旧，最低保留 10% 残值，或优先采用手动二手估值）
  function computeAssetDepreciation(asset) {
    const price = Number(asset.price) || 0;
    const lifespanYears = Math.max(0.5, Number(asset.lifespanYears) || DEFAULT_LIFESPAN[asset.category] || 3);
    const diff = diffDaysFromToday(asset.purchaseDate);
    const ownedDays = diff === null ? 1 : Math.max(1, -diff + 1);
    const dailyCost = price > 0 ? price / ownedDays : 0;

    let currentValue = 0;
    let isManualVal = false;
    if (asset.estimatedValue !== null && asset.estimatedValue !== undefined && asset.estimatedValue !== '') {
      currentValue = Math.max(0, Number(asset.estimatedValue) || 0);
      isManualVal = true;
    } else if (price > 0) {
      const ratio = Math.min(1, ownedDays / (lifespanYears * 365));
      // 保留 10% 残值下限
      currentValue = Math.max(price * 0.1, price * (1 - 0.9 * ratio));
    }
    const depreciation = Math.max(0, price - currentValue);
    return { ownedDays, dailyCost, currentValue, depreciation, isManualVal, lifespanYears };
  }

  function renderAssets() {
    const list = modState.assets;
    const q = ($('#ast-search')?.value || '').trim().toLowerCase();
    const catFilter = $('#ast-filter-cat')?.value || 'all';
    const ownerSelect = $('#ast-filter-owner');
    const curOwner = ownerSelect?.value || 'all';

    // 更新持有人下拉选项
    if (ownerSelect) {
      const owners = Array.from(new Set(list.map(a => a.owner || '我')));
      ownerSelect.innerHTML = '<option value="all">全部持有人</option>' +
        owners.map(o => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join('');
      if (owners.includes(curOwner)) ownerSelect.value = curOwner;
    }
    const ownerFilter = ownerSelect?.value || 'all';

    // 汇总统计
    let usingCount = 0;
    let totalCost = 0;
    let totalValue = 0;
    let pendingTodos = 0;
    for (const a of list) {
      if (a.status === 'using') usingCount++;
      const dep = computeAssetDepreciation(a);
      if (a.status !== 'sold') {
        totalCost += Number(a.price) || 0;
        totalValue += dep.currentValue;
      }
      pendingTodos += (a.todos || []).filter(t => !t.done).length;
    }
    if ($('#ast-stat-total')) $('#ast-stat-total').textContent = String(list.length);
    if ($('#ast-stat-using')) $('#ast-stat-using').textContent = `${usingCount} 件在用`;
    if ($('#ast-stat-cost')) $('#ast-stat-cost').textContent = formatMoney(totalCost);
    if ($('#ast-stat-value')) $('#ast-stat-value').textContent = formatMoney(totalValue);
    if ($('#ast-stat-dep')) $('#ast-stat-dep').textContent = `折旧 ${formatMoney(Math.max(0, totalCost - totalValue))}`;
    if ($('#ast-stat-todos')) $('#ast-stat-todos').textContent = String(pendingTodos);

    // 筛选
    const filtered = list.filter(a => {
      if (catFilter !== 'all' && a.category !== catFilter) return false;
      if (ownerFilter !== 'all' && (a.owner || '我') !== ownerFilter) return false;
      if (q) {
        const todoText = (a.todos || []).map(t => t.title).join(' ');
        const hay = `${a.name} ${a.category} ${a.owner} ${a.location} ${a.notes} ${todoText}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const grid = $('#ast-showcase-grid');
    const empty = $('#ast-empty');
    if (!grid || !empty) return;
    if (!filtered.length) {
      grid.innerHTML = '';
      empty.classList.remove('hidden');
      return;
    }
    empty.classList.add('hidden');

    grid.innerHTML = filtered.map(a => {
      const dep = computeAssetDepreciation(a);
      const todos = Array.isArray(a.todos) ? a.todos : [];
      const undoneCount = todos.filter(t => !t.done).length;
      const statusLabel = ASSET_STATUS_LABELS[a.status] || '在用';

      return `
        <article class="asset-card" data-asset-id="${escapeHtml(a.id)}">
          <!-- 展台高清大图区 -->
          <div class="asset-stage">
            ${a.imageUrl
              ? `<img class="asset-stage-img" src="${escapeHtml(a.imageUrl)}" alt="${escapeHtml(a.name)}" loading="lazy" />`
              : `<div class="asset-stage-placeholder">
                   <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
                   <span>点击编辑可上传高清图片或粘贴图链</span>
                 </div>`}
            <div class="asset-stage-overlay-top">
              <span class="asset-glass-pill">${escapeHtml(a.category || '数码电子')}</span>
              <span class="asset-glass-pill">${escapeHtml(statusLabel)}</span>
            </div>
            <div class="asset-stage-overlay-bottom">
              <div style="min-width:0;">
                <div class="asset-stage-title truncate">${escapeHtml(a.name)}</div>
              </div>
              <span class="asset-glass-pill" style="flex-shrink:0;">持有人: ${escapeHtml(a.owner || '我')}</span>
            </div>
          </div>

          <div class="asset-body">
            <!-- 4格折价与成本仪表条 -->
            <div class="asset-metrics-strip tabular">
              <div class="asset-metric-cell">
                <span class="asset-metric-label">购入原价</span>
                <span class="asset-metric-val">${formatMoney(a.price)}</span>
              </div>
              <div class="asset-metric-cell">
                <span class="asset-metric-label">${dep.isManualVal ? '手动估值' : `折价残值(${dep.lifespanYears}年)`}</span>
                <span class="asset-metric-val text-success">${formatMoney(dep.currentValue)}</span>
              </div>
              <div class="asset-metric-cell">
                <span class="asset-metric-label">已持有</span>
                <span class="asset-metric-val">${dep.ownedDays} 天</span>
              </div>
              <div class="asset-metric-cell">
                <span class="asset-metric-label">日均成本</span>
                <span class="asset-metric-val">¥${dep.dailyCost.toFixed(dep.dailyCost >= 100 ? 0 : 1)}/天</span>
              </div>
            </div>

            <!-- 基础属性标签 -->
            <div class="row text-xs" style="flex-wrap:wrap; gap:6px;">
              ${a.location ? `<span class="tag">位置: ${escapeHtml(a.location)}</span>` : ''}
              <span class="tag tag-outline mono">购于: ${escapeHtml(a.purchaseDate || '--')}</span>
              ${a.warrantyUntil ? `<span class="tag tag-outline mono">质保至: ${escapeHtml(a.warrantyUntil)}</span>` : ''}
            </div>

            ${a.notes ? `<div class="text-xs text-muted">${escapeHtml(a.notes)}</div>` : ''}

            <!-- 物品专属待办区（保养、交保险、贴膜、换电池等） -->
            <div class="asset-todo-panel">
              <div class="row-between text-xs">
                <span class="fw-600">物品待办 / 维护提醒 ${undoneCount > 0 ? `<span class="badge-count">${undoneCount}</span>` : ''}</span>
                <span class="text-muted">保养 · 保险 · 年检</span>
              </div>

              ${todos.length ? todos.map(t => {
                const d = diffDaysFromToday(t.dueDate);
                const dueCls = (!t.done && d !== null && d < 0) ? 'text-error fw-600'
                  : (!t.done && d !== null && d <= 7) ? 'text-warning fw-600'
                  : 'text-muted';
                return `
                  <div class="asset-todo-item ${t.done ? 'is-done' : ''}">
                    <label class="row" style="gap:6px; cursor:pointer; min-width:0; flex:1;">
                      <input type="checkbox" data-ast-todo-toggle="${escapeHtml(t.id)}" data-ast-id="${escapeHtml(a.id)}" ${t.done ? 'checked' : ''} />
                      <span class="truncate">${escapeHtml(t.title)}</span>
                    </label>
                    <div class="row" style="gap:6px; flex-shrink:0;">
                      ${t.dueDate ? `<span class="mono text-xs ${dueCls}">${escapeHtml(t.dueDate)}</span>` : ''}
                      <button type="button" data-ast-todo-del="${escapeHtml(t.id)}" data-ast-id="${escapeHtml(a.id)}" class="btn btn-outline btn-xs" style="padding:1px 6px;">&times;</button>
                    </div>
                  </div>
                `;
              }).join('') : '<div class="text-xs text-muted">暂无待办，可在下方快速添加（如：5万公里保养、续交车险）</div>'}

              <div class="asset-todo-add-row">
                <input type="text" data-ast-todo-input="${escapeHtml(a.id)}" placeholder="添加待办，如：汽车保养 / 交保险..." />
                <input type="date" data-ast-todo-date="${escapeHtml(a.id)}" title="截止/提醒日期（可选）" />
                <button type="button" data-ast-todo-add="${escapeHtml(a.id)}" class="btn btn-secondary btn-xs">添加</button>
              </div>
            </div>

            <div class="row-between divider-top" style="margin-top:auto;">
              <span class="text-xs text-muted">累计折旧 ${formatMoney(dep.depreciation)}</span>
              <div class="row" style="gap:4px;">
                <button type="button" data-ast-action="edit" data-ast-id="${escapeHtml(a.id)}" class="btn btn-outline btn-xs">编辑</button>
                <button type="button" data-ast-action="delete" data-ast-id="${escapeHtml(a.id)}" class="btn btn-outline btn-xs">删除</button>
              </div>
            </div>
          </div>
        </article>
      `;
    }).join('');
  }

  function updateAssetImgPreview(url) {
    const wrap = $('#af-img-preview-wrap');
    const img = $('#af-img-preview');
    if (!wrap || !img) return;
    if (url && url.trim()) {
      img.src = url.trim();
      wrap.classList.remove('hidden');
    } else {
      img.src = '';
      wrap.classList.add('hidden');
    }
  }

  function openAssetModal(item = null) {
    $('#ast-modal-title').textContent = item ? '编辑展台物品' : '添加展台物品';
    $('#af-id').value = item ? item.id : '';
    $('#af-name').value = item ? (item.name || '') : '';
    $('#af-category').value = item ? (item.category || '数码电子') : '数码电子';
    $('#af-imageUrl').value = item ? (item.imageUrl || '') : '';
    $('#af-owner').value = item ? (item.owner || '我') : '我';
    $('#af-location').value = item ? (item.location || '') : '';
    $('#af-price').value = item ? (item.price ?? '') : '';
    $('#af-purchaseDate').value = item ? (item.purchaseDate || getTodayDateStr()) : getTodayDateStr();
    $('#af-lifespanYears').value = item ? (item.lifespanYears || 3) : 3;
    $('#af-estimatedValue').value = (item && item.estimatedValue !== null && item.estimatedValue !== undefined) ? item.estimatedValue : '';
    $('#af-warrantyUntil').value = item ? (item.warrantyUntil || '') : '';
    $('#af-status').value = item ? (item.status || 'using') : 'using';
    $('#af-notes').value = item ? (item.notes || '') : '';
    if ($('#ai-input-asset')) $('#ai-input-asset').value = '';
    $('#af-img-candidates-wrap')?.classList.add('hidden');
    window.__pendingAssetTodos = [];
    updateAssetImgPreview($('#af-imageUrl').value);
    $('#asset-modal').classList.remove('hidden');
  }

  function closeAssetModal() {
    $('#asset-modal').classList.add('hidden');
  }

  // =========================================================================
  // 事件绑定
  // =========================================================================
  function bindEvents() {
    // 切换左侧模块时按需刷新
    window.addEventListener('omnidesk:module-change', (e) => {
      const mod = e.detail?.module;
      if (mod === 'software') renderSoftware();
      else if (mod === 'assets') renderAssets();
    });

    // 隐私遮罩切换时刷新软件页
    $('#btn-privacy-mask')?.addEventListener('click', () => {
      setTimeout(() => {
        if (!$('#view-software')?.classList.contains('hidden')) renderSoftware();
      }, 30);
    });

    // 金库锁定/解锁时重新拉取脱敏或解密后的软件记录
    window.addEventListener('omnidesk:vault-changed', async (e) => {
      const v = e.detail || {};
      if (v.enabled && !v.unlocked && $('#sf-id')?.value) closeSoftwareModal();
      try {
        await apiFetchSoftware();
        renderSoftware();
      } catch (_) {}
    });

    // ---- 软件订阅事件 ----
    $('#sw-search')?.addEventListener('input', renderSoftware);
    $('#sw-filter-plan')?.addEventListener('change', renderSoftware);
    $('#btn-sw-add')?.addEventListener('click', () => openSoftwareModal());
    $('#btn-close-sw-modal')?.addEventListener('click', closeSoftwareModal);
    $('#btn-cancel-sw-modal')?.addEventListener('click', closeSoftwareModal);
    $('#sf-planType')?.addEventListener('change', () => {
      if ($('#sf-planType').value === 'lifetime') $('#sf-billingCycle').value = 'once';
      else if ($('#sf-billingCycle').value === 'once') $('#sf-billingCycle').value = 'yearly';
    });
    $('#sw-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = $('#sf-id').value;
      const payload = {
        name: $('#sf-name').value.trim(),
        category: $('#sf-category').value,
        planType: $('#sf-planType').value,
        billingCycle: $('#sf-billingCycle').value,
        currency: $('#sf-currency').value,
        price: Number($('#sf-price').value) || 0,
        status: $('#sf-status').value,
        purchaseDate: $('#sf-purchaseDate').value || getTodayDateStr(),
        expiresAt: $('#sf-expiresAt').value || '',
        account: $('#sf-account').value.trim(),
        licenseKey: $('#sf-licenseKey').value.trim(),
        websiteUrl: $('#sf-websiteUrl').value.trim(),
        notes: $('#sf-notes').value.trim(),
        autoRenew: $('#sf-autoRenew').checked
      };
      try {
        await apiSaveSoftware(id, payload);
        renderSoftware();
        closeSoftwareModal();
        toast(id ? '软件记录已更新' : '软件记录已保存', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    $('#sw-grid')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-sw-action]');
      if (!btn) return;
      const { swAction, swId } = btn.dataset;
      const item = modState.software.find(x => x.id === swId);
      if (!item) return;
      if (swAction === 'copy-acc') copyText(item.account, '软件账号');
      else if (swAction === 'copy-key') copyText(item.licenseKey, '授权码');
      else if (swAction === 'edit') openSoftwareModal(item);
      else if (swAction === 'delete') {
        if (!confirm(`确定删除软件记录「${item.name}」吗？`)) return;
        try {
          await apiDeleteSoftware(swId);
          renderSoftware();
          toast('已删除软件记录');
        } catch (err) {
          toast(err.message, 'error');
        }
      }
    });

    // ---- 物品展台事件 ----
    $('#ast-search')?.addEventListener('input', renderAssets);
    $('#ast-filter-cat')?.addEventListener('change', renderAssets);
    $('#ast-filter-owner')?.addEventListener('change', renderAssets);
    $('#btn-ast-add')?.addEventListener('click', () => openAssetModal());
    $('#btn-close-ast-modal')?.addEventListener('click', closeAssetModal);
    $('#btn-cancel-ast-modal')?.addEventListener('click', closeAssetModal);

    $('#af-category')?.addEventListener('change', () => {
      if (!$('#af-id').value) {
        const def = DEFAULT_LIFESPAN[$('#af-category').value] || 3;
        $('#af-lifespanYears').value = String(def);
      }
    });
    $('#af-imageUrl')?.addEventListener('input', () => updateAssetImgPreview($('#af-imageUrl').value));

    // 上传本地高清图到服务端 data/uploads/
    $('#af-image-file')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      if (file.size > 15 * 1024 * 1024) {
        toast('图片不能超过 15MB', 'error');
        e.target.value = '';
        return;
      }
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          toast('正在上传本地高清图片...');
          const res = await fetch('/api/assets/upload-image', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ filename: file.name, dataUrl: reader.result })
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || '上传失败');
          $('#af-imageUrl').value = data.url;
          updateAssetImgPreview(data.url);
          toast('本地高清图已上传保存', 'success');
        } catch (err) {
          toast('上传失败：' + err.message, 'error');
        }
      };
      reader.readAsDataURL(file);
      e.target.value = '';
    });

    $('#ast-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = $('#af-id').value;
      const existing = id ? modState.assets.find(x => x.id === id) : null;
      const aiTodos = Array.isArray(window.__pendingAssetTodos) ? window.__pendingAssetTodos : [];
      const mergedTodos = existing ? [...(existing.todos || []), ...aiTodos] : aiTodos;
      const payload = {
        name: $('#af-name').value.trim(),
        category: $('#af-category').value,
        imageUrl: $('#af-imageUrl').value.trim(),
        owner: $('#af-owner').value.trim() || '我',
        location: $('#af-location').value.trim(),
        price: Number($('#af-price').value) || 0,
        purchaseDate: $('#af-purchaseDate').value || getTodayDateStr(),
        lifespanYears: Number($('#af-lifespanYears').value) || 3,
        estimatedValue: $('#af-estimatedValue').value.trim() === '' ? null : Number($('#af-estimatedValue').value),
        warrantyUntil: $('#af-warrantyUntil').value || '',
        status: $('#af-status').value,
        notes: $('#af-notes').value.trim(),
        todos: mergedTodos
      };
      try {
        await apiSaveAsset(id, payload);
        window.__pendingAssetTodos = [];
        renderAssets();
        closeAssetModal();
        toast(id ? '物品信息已更新' : '物品已添加到展台', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // 物品展台卡片交互（编辑/删除/添加待办/勾选待办/删除待办）
    async function addTodoForAsset(assetId) {
      const asset = modState.assets.find(x => x.id === assetId);
      if (!asset) return;
      const input = document.querySelector(`input[data-ast-todo-input="${assetId}"]`);
      const dateInput = document.querySelector(`input[data-ast-todo-date="${assetId}"]`);
      const title = (input?.value || '').trim();
      if (!title) { toast('请输入待办内容', 'error'); return; }
      const todos = [...(asset.todos || []), {
        id: 'td-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 5),
        title,
        dueDate: dateInput?.value || '',
        done: false
      }];
      try {
        await apiSaveAsset(assetId, { todos });
        renderAssets();
        toast('已添加物品待办', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    }

    $('#ast-showcase-grid')?.addEventListener('click', async (e) => {
      const addTodoBtn = e.target.closest('button[data-ast-todo-add]');
      if (addTodoBtn) {
        await addTodoForAsset(addTodoBtn.dataset.astTodoAdd);
        return;
      }
      const delTodoBtn = e.target.closest('button[data-ast-todo-del]');
      if (delTodoBtn) {
        const assetId = delTodoBtn.dataset.astId;
        const todoId = delTodoBtn.dataset.astTodoDel;
        const asset = modState.assets.find(x => x.id === assetId);
        if (!asset) return;
        const todos = (asset.todos || []).filter(t => t.id !== todoId);
        try {
          await apiSaveAsset(assetId, { todos });
          renderAssets();
        } catch (err) {
          toast(err.message, 'error');
        }
        return;
      }
      const actBtn = e.target.closest('button[data-ast-action]');
      if (actBtn) {
        const { astAction, astId } = actBtn.dataset;
        const asset = modState.assets.find(x => x.id === astId);
        if (!asset) return;
        if (astAction === 'edit') openAssetModal(asset);
        else if (astAction === 'delete') {
          if (!confirm(`确定从展台删除「${asset.name}」吗？`)) return;
          try {
            await apiDeleteAsset(astId);
            renderAssets();
            toast('已从展台移除');
          } catch (err) {
            toast(err.message, 'error');
          }
        }
      }
    });

    $('#ast-showcase-grid')?.addEventListener('change', async (e) => {
      const cb = e.target.closest('input[data-ast-todo-toggle]');
      if (!cb) return;
      const assetId = cb.dataset.astId;
      const todoId = cb.dataset.astTodoToggle;
      const asset = modState.assets.find(x => x.id === assetId);
      if (!asset) return;
      const todos = (asset.todos || []).map(t => t.id === todoId ? { ...t, done: cb.checked } : t);
      try {
        await apiSaveAsset(assetId, { todos });
        renderAssets();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('#ast-showcase-grid')?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const input = e.target.closest('input[data-ast-todo-input]');
      if (input) {
        e.preventDefault();
        addTodoForAsset(input.dataset.astTodoInput);
      }
    });
  }

  bindEvents();
  apiFetchSoftware();
  apiFetchAssets();
})();
