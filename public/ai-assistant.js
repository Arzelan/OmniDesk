/**
 * OmniDesk - 配置管理、全局 AI 智能填表 & 物品高清图自动搜图下载模块
 */
(function initAiAssistantModule() {
  const cfgState = {
    settings: { assistantModelId: '', imageSearchUseProxy: false }
  };

  async function apiFetchSettings() {
    try {
      const res = await fetch('/api/settings');
      if (!res.ok) return cfgState.settings;
      const data = await res.json();
      cfgState.settings = data.settings || cfgState.settings;
      return cfgState.settings;
    } catch (_) {
      return cfgState.settings;
    }
  }

  async function apiSaveSettings(patch) {
    const res = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '保存配置失败');
    cfgState.settings = data.settings || cfgState.settings;
    return cfgState.settings;
  }

  async function renderSettingsView() {
    await apiFetchSettings();
    const sel = $('#cfg-assistant-model');
    if (sel) {
      const chatModels = (typeof getChatCapableModels === 'function' ? getChatCapableModels() : (state.models || []))
        .filter(m => !m.isDemo);
      const opts = ['<option value="">-- 请选择一个可用的对话模型作为 AI 助手 --</option>']
        .concat(chatModels.map(m => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.displayName)} (${escapeHtml(m.modelName)} · ${escapeHtml(m.source || '未分类')})</option>`));
      sel.innerHTML = opts.join('');
      if (cfgState.settings.assistantModelId && chatModels.some(m => m.id === cfgState.settings.assistantModelId)) {
        sel.value = cfgState.settings.assistantModelId;
      }
    }
    if ($('#cfg-img-proxy')) {
      $('#cfg-img-proxy').checked = Boolean(cfgState.settings.imageSearchUseProxy);
    }

    renderThinkingPolicyList();

    const infoEl = $('#cfg-system-info');
    if (infoEl) {
      try {
        const res = await fetch('/api/health');
        if (res.ok) {
          const h = await res.json();
          const logKB = ((h.logSizeBytes || 0) / 1024).toFixed(1);
          const maxMB = Math.round((h.logMaxBytes || 50 * 1024 * 1024) / (1024 * 1024));
          infoEl.innerHTML = [
            `数据目录: ${escapeHtml(h.dataFile || '')}`,
            `操作日志: ${escapeHtml(h.logFile || '')} (当前 ${logKB} KB / 上限 ${maxMB} MB)`,
            `系统代理: ${escapeHtml(h.systemProxy || '未检测到开启的系统代理')}`
          ].join('<br/>');
        }
      } catch (_) {}
    }
  }

  function renderThinkingPolicyList() {
    const box = $('#cfg-thinking-policy-list');
    if (!box) return;
    const features = Array.isArray(cfgState.settings.thinkingFeatures) ? cfgState.settings.thinkingFeatures : [];
    const policy = cfgState.settings.thinkingPolicy || {};
    if (!features.length) {
      box.innerHTML = '<div class="text-muted">暂无可配置的思考模式场景</div>';
      return;
    }
    box.innerHTML = features.map((feat) => {
      const enabled = policy[feat.key] !== undefined ? Boolean(policy[feat.key]) : Boolean(feat.defaultEnabled);
      const badge = enabled
        ? '<span class="badge" style="background:rgba(99,102,241,0.14); color:var(--primary); padding:2px 6px; border-radius:4px;">🧠 深度思考</span>'
        : '<span class="badge" style="background:rgba(16,185,129,0.14); color:var(--success, #10b981); padding:2px 6px; border-radius:4px;">⚡ 极速直出</span>';
      return `
        <label class="row-between" style="padding:8px 10px; border-radius:8px; background:var(--surface-2); border:1px solid var(--border); cursor:pointer; gap:10px;">
          <div class="col" style="gap:2px; flex:1; min-width:0;">
            <div class="row" style="gap:6px; align-items:center;">
              <span class="fw-600">${escapeHtml(feat.label)}</span>
              ${badge}
            </div>
            <div class="text-muted" style="font-size:11px;">${escapeHtml(feat.desc || '')}</div>
          </div>
          <input type="checkbox" class="cfg-thinking-toggle" data-feature-key="${escapeHtml(feat.key)}" ${enabled ? 'checked' : ''} />
        </label>
      `;
    }).join('');
  }

  function collectThinkingPolicyFromDom() {
    const next = {};
    document.querySelectorAll('.cfg-thinking-toggle[data-feature-key]').forEach((el) => {
      const key = el.getAttribute('data-feature-key');
      if (key) next[key] = Boolean(el.checked);
    });
    return next;
  }

  // ==================== 将 AI 提取的 JSON 自动填入 4 个模块的表单 ====================
  function fillModelForm(d) {
    if (d.displayName) $('#f-displayName').value = d.displayName;
    if ((d.modelTypes || d.modelType) && typeof window.setModalSelectedModelTypes === 'function') {
      window.setModalSelectedModelTypes(d.modelTypes || d.modelType);
    }
    if (d.modelName) $('#f-modelName').value = d.modelName;
    if (d.baseUrl) $('#f-baseUrl').value = d.baseUrl;
    if (d.apiKey) $('#f-apiKey').value = d.apiKey;
    if (d.source) $('#f-source').value = d.source;
    if (d.sourceUrl && $('#f-sourceUrl')) $('#f-sourceUrl').value = d.sourceUrl;
    if (d.quota) $('#f-quota').value = d.quota;
    if (d.createdAt && $('#f-createdAt')) $('#f-createdAt').value = d.createdAt;
    if (d.expiresAt && $('#f-expiresAt')) $('#f-expiresAt').value = d.expiresAt;
    if (d.notes) $('#f-notes').value = d.notes;
    $('#f-baseUrl').dispatchEvent(new Event('input'));
    $('#f-modelTypes')?.dispatchEvent(new Event('change'));
  }

  function fillVpnForm(d) {
    if (d.airportName) $('#vf-airportName').value = d.airportName;
    if (d.airportUrl) $('#vf-airportUrl').value = d.airportUrl;
    if (d.accountLabel) $('#vf-accountLabel').value = d.accountLabel;
    if (d.username) $('#vf-username').value = d.username;
    if (d.password) $('#vf-password').value = d.password;
    if (d.subUrlDirect) $('#vf-subUrlDirect').value = d.subUrlDirect;
    if (d.subUrlProxy) $('#vf-subUrlProxy').value = d.subUrlProxy;
    if (d.createdAt) $('#vf-createdAt').value = d.createdAt;
    if (d.expiresAt) $('#vf-expiresAt').value = d.expiresAt;
    if (d.renewCycle) $('#vf-renewCycle').value = d.renewCycle;
    if (d.nextRenewAt) $('#vf-nextRenewAt').value = d.nextRenewAt;
    if (d.price) $('#vf-price').value = d.price;
    if (d.couponCode) $('#vf-couponCode').value = d.couponCode;
    if (d.notes) $('#vf-notes').value = d.notes;
  }

  function fillSoftwareForm(d) {
    if (d.name) $('#sf-name').value = d.name;
    if (d.category) $('#sf-category').value = d.category;
    if (d.planType) $('#sf-planType').value = d.planType;
    if (d.billingCycle) $('#sf-billingCycle').value = d.billingCycle;
    if (d.currency) $('#sf-currency').value = d.currency;
    if (d.price !== undefined && d.price !== '' && d.price !== null) $('#sf-price').value = d.price;
    if (d.purchaseDate) $('#sf-purchaseDate').value = d.purchaseDate;
    if (d.expiresAt) $('#sf-expiresAt').value = d.expiresAt;
    if (d.account) $('#sf-account').value = d.account;
    if (d.licenseKey) $('#sf-licenseKey').value = d.licenseKey;
    if (d.websiteUrl) $('#sf-websiteUrl').value = d.websiteUrl;
    if (d.status) $('#sf-status').value = d.status;
    if (d.notes) $('#sf-notes').value = d.notes;
    if (typeof d.autoRenew === 'boolean') $('#sf-autoRenew').checked = d.autoRenew;
  }

  function fillAssetForm(d) {
    if (d.name) $('#af-name').value = d.name;
    if (d.category) $('#af-category').value = d.category;
    if (d.owner) $('#af-owner').value = d.owner;
    if (d.location) $('#af-location').value = d.location;
    if (d.price !== undefined && d.price !== '' && d.price !== null) $('#af-price').value = d.price;
    if (d.purchaseDate) $('#af-purchaseDate').value = d.purchaseDate;
    if (d.warrantyUntil) $('#af-warrantyUntil').value = d.warrantyUntil;
    if (d.lifespanYears) $('#af-lifespanYears').value = d.lifespanYears;
    if (d.status) $('#af-status').value = d.status;
    if (d.notes) $('#af-notes').value = d.notes;

    // 如果 AI 提取了物品待办（如保养/保险），暂存下来随物品一起保存
    if (Array.isArray(d.todos) && d.todos.length) {
      window.__pendingAssetTodos = d.todos
        .filter(t => t && t.title)
        .map(t => ({
          id: 'td-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 5),
          title: String(t.title).trim(),
          dueDate: String(t.dueDate || '').trim(),
          done: false
        }));
      if (window.__pendingAssetTodos.length) {
        toast(`AI 同时识别了 ${window.__pendingAssetTodos.length} 条物品待办，保存后将自动挂载到卡片下方`, 'success');
      }
    }
  }

  // ==================== 物品高清图自动搜图 + 一键下载落盘 ====================
  async function downloadRemoteImageToForm(imageUrl, pickedBtn = null) {
    toast('正在下载高清图片到本地...');
    const res = await fetch('/api/assets/fetch-image', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageUrl })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '下载图片失败');
    $('#af-imageUrl').value = data.url;
    $('#af-imageUrl').dispatchEvent(new Event('input'));
    if (pickedBtn) {
      $$('#af-img-candidates .img-cand-item').forEach(b => b.classList.remove('is-picked'));
      pickedBtn.classList.add('is-picked');
    }
    toast(`高清图片已自动下载保存到本地 (${data.sizeKB} KB)`, 'success');
    return data;
  }

  async function searchAndAutoDownloadAssetImage(query, autoPickFirst = true) {
    const q = String(query || $('#af-name')?.value || '').trim();
    if (!q) {
      toast('请先填写物品名称或通过 AI 填表识别物品名', 'error');
      return;
    }
    const btn = $('#btn-af-search-img');
    if (btn) { btn.disabled = true; btn.textContent = '搜图中...'; }
    try {
      const res = await fetch('/api/assets/search-images', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: q })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '搜图失败');
      const images = data.images || [];
      if (!images.length) {
        toast(`未搜到「${q}」的高清图片，可尝试修改关键词或在配置管理开启搜图代理`, 'warning');
        return;
      }

      const wrap = $('#af-img-candidates-wrap');
      const grid = $('#af-img-candidates');
      wrap?.classList.remove('hidden');
      grid.innerHTML = images.map((img, i) => `
        <button type="button" class="img-cand-item" data-cand-url="${escapeHtml(img.url)}" title="点击下载此图到本地：${escapeHtml(img.title || '')}">
          <img src="${escapeHtml(img.thumb || img.url)}" alt="候选图${i + 1}" loading="lazy" />
        </button>
      `).join('');

      // 自动尝试下载第 1 张可用高清图到本地 data/uploads/
      if (autoPickFirst) {
        const candBtns = $$('#af-img-candidates .img-cand-item');
        let downloaded = false;
        for (let i = 0; i < Math.min(3, images.length); i++) {
          try {
            await downloadRemoteImageToForm(images[i].url, candBtns[i]);
            downloaded = true;
            break;
          } catch (_) {
            // 第一张防盗链失败时自动尝试下一张
          }
        }
        if (!downloaded) {
          toast('已找到候选高清图，请点击下方任意一张尝试下载', 'warning');
        }
      }
    } catch (err) {
      toast('搜图失败：' + err.message, 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '搜高清图并下载'; }
    }
  }

  // ==================== 统一 AI 智能填表执行 ====================
  async function runAiFill(target, btn) {
    const inputEl = $(`#ai-input-${target}`);
    const text = (inputEl?.value || '').trim();
    if (!text) {
      toast('请先在 AI 智能填表框中粘贴或输入一段描述文字', 'error');
      inputEl?.focus();
      return;
    }

    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'AI 识别中...';
    try {
      const res = await fetch('/api/ai/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target, text })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'AI 提取失败');

      const extracted = data.extracted || {};
      if (target === 'model') fillModelForm(extracted);
      else if (target === 'vpn') fillVpnForm(extracted);
      else if (target === 'software') fillSoftwareForm(extracted);
      else if (target === 'asset') fillAssetForm(extracted);

      toast(`AI (${data.modelName}) 已自动填充字段 (${data.ms}ms)`, 'success');

      // 如果是物品模块且勾选了「自动搜高清图并下载」，自动搜图并下载落盘
      if (target === 'asset' && $('#ai-asset-auto-img')?.checked) {
        const imgQuery = extracted.imageSearchQuery || extracted.name || '';
        if (imgQuery) {
          await searchAndAutoDownloadAssetImage(imgQuery, true);
        }
      }
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  // ==================== 事件绑定 ====================
  function applySettingsTab(tabKey) {
    const key = tabKey || localStorage.getItem('omnidesk_settings_tab') || 'ai';
    localStorage.setItem('omnidesk_settings_tab', key);
    document.querySelectorAll('#settings-nav-tabs .settings-tab-btn').forEach((btn) => {
      btn.dataset.active = String(btn.dataset.settingsTab === key);
    });
    document.querySelectorAll('#view-settings .settings-group').forEach((grp) => {
      const show = key === 'all' || grp.dataset.settingsGroup === key;
      grp.classList.toggle('hidden', !show);
    });
  }

  function bindEvents() {
    window.addEventListener('omnidesk:module-change', (e) => {
      if (e.detail?.module === 'settings') {
        applySettingsTab();
        renderSettingsView();
      }
    });

    $('#settings-nav-tabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.settings-tab-btn[data-settings-tab]');
      if (!btn) return;
      applySettingsTab(btn.dataset.settingsTab);
    });
    applySettingsTab();

    // 保存配置管理
    $('#btn-cfg-save')?.addEventListener('click', async () => {
      try {
        await apiSaveSettings({
          assistantModelId: $('#cfg-assistant-model')?.value || '',
          imageSearchUseProxy: Boolean($('#cfg-img-proxy')?.checked),
          thinkingPolicy: collectThinkingPolicyFromDom()
        });
        renderThinkingPolicyList();
        toast('配置已保存到本地 data/settings.json', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // 单个场景思考开关变更时实时刷新徽章并持久化
    $('#cfg-thinking-policy-list')?.addEventListener('change', async (e) => {
      const input = e.target.closest('.cfg-thinking-toggle[data-feature-key]');
      if (!input) return;
      try {
        await apiSaveSettings({ thinkingPolicy: collectThinkingPolicyFromDom() });
        renderThinkingPolicyList();
        toast('思考模式策略已实时生效', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // 一键全部极速直出（全部关闭思考）
    $('#btn-cfg-thinking-fast')?.addEventListener('click', async () => {
      const features = Array.isArray(cfgState.settings.thinkingFeatures) ? cfgState.settings.thinkingFeatures : [];
      const allOff = {};
      features.forEach((f) => { allOff[f.key] = false; });
      try {
        await apiSaveSettings({ thinkingPolicy: allOff });
        renderThinkingPolicyList();
        toast('已将全部场景切换为「⚡ 极速直出（关闭思考）」', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // 恢复推荐默认思考策略
    $('#btn-cfg-thinking-default')?.addEventListener('click', async () => {
      const features = Array.isArray(cfgState.settings.thinkingFeatures) ? cfgState.settings.thinkingFeatures : [];
      const defaults = {};
      features.forEach((f) => { defaults[f.key] = Boolean(f.defaultEnabled); });
      try {
        await apiSaveSettings({ thinkingPolicy: defaults });
        renderThinkingPolicyList();
        toast('已恢复推荐思考模式策略', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // 测试 AI 助手结构化输出
    $('#btn-cfg-test-ai')?.addEventListener('click', async () => {
      const modelId = $('#cfg-assistant-model')?.value || '';
      const statusEl = $('#cfg-test-status');
      if (!modelId) {
        toast('请先在下拉框选择一个对话模型', 'error');
        return;
      }
      statusEl.textContent = '正在测试 AI 助手结构化 JSON 提取能力...';
      statusEl.className = 'modal-test-result is-warning';
      try {
        const res = await fetch('/api/ai/extract', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            target: 'software',
            modelId,
            text: '今天买了 Cursor Pro，每月 20 美元，用于写代码'
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '测试失败');
        statusEl.textContent = `测试成功 (${data.ms}ms · ${data.modelName})！结构化输出预览：\n${JSON.stringify(data.extracted, null, 2)}`;
        statusEl.className = 'modal-test-result is-success';
      } catch (err) {
        statusEl.textContent = `测试失败：${err.message}`;
        statusEl.className = 'modal-test-result is-error';
      }
    });

    // 4 个弹窗的 AI 一键填表按钮
    $$('.ai-fill-btn').forEach(btn => {
      btn.addEventListener('click', () => runAiFill(btn.dataset.aiTarget, btn));
    });

    // 物品弹窗：手动点「搜高清图并下载」
    $('#btn-af-search-img')?.addEventListener('click', () => {
      searchAndAutoDownloadAssetImage($('#af-name')?.value, true);
    });

    // 物品弹窗：点击候选缩略图，下载该图到本地 data/uploads/
    $('#af-img-candidates')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-cand-url]');
      if (!btn) return;
      try {
        await downloadRemoteImageToForm(btn.dataset.candUrl, btn);
      } catch (err) {
        toast('下载该图失败（可能防盗链），请换另一张候选图：' + err.message, 'error');
      }
    });
  }

  // ==================== 方案 B：敏感字段加密金库前端全生命周期管理 ====================
  let vaultCountdownTimer = null;
  let lastTouchTs = 0;

  function applyVaultUi(v) {
    window.__vaultStatus = v;
    const btn = $('#btn-privacy-mask');
    const badge = $('#vault-cfg-badge');
    const setupPanel = $('#vault-setup-panel');
    const managePanel = $('#vault-manage-panel');

    if (vaultCountdownTimer) {
      clearInterval(vaultCountdownTimer);
      vaultCountdownTimer = null;
    }

    if (!v.enabled) {
      if (badge) {
        badge.textContent = '未开启（明文存储）';
        badge.className = 'tag';
      }
      setupPanel?.classList.remove('hidden');
      managePanel?.classList.add('hidden');
      return;
    }

    setupPanel?.classList.add('hidden');
    managePanel?.classList.remove('hidden');
    if ($('#vault-manage-autolock')) {
      $('#vault-manage-autolock').value = String(v.autoLockSeconds || 15);
    }

    if (v.unlocked) {
      document.body.classList.remove('privacy-masked');
      if (badge) {
        badge.textContent = '已开启 · 已解锁';
        badge.className = 'type-badge type-tts';
      }
      let rem = Math.max(1, v.remainingSeconds || v.autoLockSeconds || 15);
      const updateBtnText = () => {
        if (btn) {
          btn.textContent = `🔓 已解锁 (${rem}s) · 点击锁定`;
          btn.className = 'btn btn-outline btn-xs privacy-btn-open';
        }
      };
      updateBtnText();
      vaultCountdownTimer = setInterval(() => {
        rem -= 1;
        if (rem <= 0) {
          window.lockVaultNow(true);
        } else {
          updateBtnText();
        }
      }, 1000);
    } else {
      document.body.classList.add('privacy-masked');
      if (badge) {
        badge.textContent = '已开启 · 已锁定 (防F12)';
        badge.className = 'type-badge type-rerank';
      }
      if (btn) {
        btn.textContent = '🔒 金库已锁定 · 点击解锁';
        btn.className = 'btn btn-secondary btn-xs';
      }
    }
  }

  async function refreshVaultStatus(broadcast = false) {
    try {
      const res = await fetch('/api/vault/status');
      if (!res.ok) return;
      const v = await res.json();
      applyVaultUi(v);
      if (broadcast) {
        window.dispatchEvent(new CustomEvent('omnidesk:vault-changed', { detail: v }));
      }
      return v;
    } catch (_) {}
  }

  const DEFAULT_VAULT_UNLOCK_DESC = '金库已锁定，当前页面与浏览器 F12 中均不含任何明文 Key/密码/URL。输入主密码即可临时解密使用。';
  let pendingVaultUnlockPromise = null;
  let pendingVaultUnlockResolvers = [];

  function resolvePendingVaultUnlocks(unlocked) {
    const list = pendingVaultUnlockResolvers.splice(0);
    pendingVaultUnlockPromise = null;
    list.forEach(fn => {
      try { fn(Boolean(unlocked)); } catch (_) {}
    });
  }

  window.openVaultUnlockModal = function openVaultUnlockModal(reasonText = '') {
    const descEl = $('#vault-unlock-desc');
    if (descEl) {
      descEl.textContent = reasonText
        ? `${reasonText}。输入主密码解锁后将自动继续刚才的操作，当前已填写的信息不会丢失。`
        : DEFAULT_VAULT_UNLOCK_DESC;
    }
    $('#vault-unlock-pwd').value = '';
    $('#vault-unlock-err').classList.add('hidden');
    $('#vault-unlock-modal').classList.remove('hidden');
    setTimeout(() => $('#vault-unlock-pwd')?.focus(), 50);
  };

  // 以 Promise 方式请求解锁金库：支持多个并发 423 请求共享同一个解锁弹窗，不关闭底层表单
  window.requestVaultUnlock = function requestVaultUnlock(reasonText = '') {
    if (window.__vaultStatus?.enabled && window.__vaultStatus?.unlocked) {
      return Promise.resolve(true);
    }
    if (!pendingVaultUnlockPromise) {
      pendingVaultUnlockPromise = new Promise((resolve) => {
        pendingVaultUnlockResolvers.push(resolve);
      });
      window.openVaultUnlockModal(reasonText);
    } else {
      return new Promise((resolve) => {
        pendingVaultUnlockResolvers.push(resolve);
      });
    }
    return pendingVaultUnlockPromise;
  };

  function closeVaultUnlockModal(fromSuccess = false) {
    $('#vault-unlock-modal')?.classList.add('hidden');
    if (!fromSuccess) {
      resolvePendingVaultUnlocks(false);
    }
  }

  // 全局拦截本站 /api/ 的 423（金库已锁定）响应：自动弹出解锁窗，解锁成功后无缝重试原请求
  if (!window.__omniVaultFetchInstalled && typeof window.fetch === 'function') {
    window.__omniVaultFetchInstalled = true;
    const rawFetch = window.fetch.bind(window);
    window.fetch = async function vaultAwareFetch(input, init) {
      const urlStr = typeof input === 'string' ? input : (input?.url || '');
      const isProtectedApi = /^\/api\//.test(urlStr) && !/^\/api\/vault\//.test(urlStr);
      const res = await rawFetch(input, init);
      if (!isProtectedApi || res.status !== 423) {
        return res;
      }
      // 读取后端返回的锁定提示（使用 clone 避免消耗原响应体）
      let reason = '加密金库已锁定，需要先解锁';
      try {
        const cloned = res.clone();
        const body = await cloned.json();
        if (body?.error) reason = body.error;
      } catch (_) {}

      const unlocked = await window.requestVaultUnlock(reason);
      if (!unlocked) {
        return res;
      }
      // 解锁成功后自动重试原请求，调用方无感知，已填表单直接完成保存
      return rawFetch(input, init);
    };
  }

  window.lockVaultNow = async function lockVaultNow(isAuto = false) {
    try {
      const res = await fetch('/api/vault/lock', { method: 'POST' });
      const data = await res.json();
      const v = data.vault || { enabled: true, unlocked: false, autoLockSeconds: 15, remainingSeconds: 0 };
      applyVaultUi(v);
      window.dispatchEvent(new CustomEvent('omnidesk:vault-changed', { detail: v }));
      toast(isAuto ? '无操作超时，已自动锁定金库并清除页面明文' : '金库已锁定，页面明文已清除');
    } catch (_) {}
  };

  function touchVaultOnActivity() {
    const v = window.__vaultStatus;
    if (!v || !v.enabled || !v.unlocked) return;
    const now = Date.now();
    if (now - lastTouchTs < 2000) return;
    lastTouchTs = now;
    fetch('/api/vault/touch', { method: 'POST' })
      .then(r => r.json())
      .then(nv => { if (nv && nv.enabled && nv.unlocked) applyVaultUi(nv); })
      .catch(() => {});
  }

  function bindVaultEvents() {
    ['mousedown', 'keydown', 'scroll', 'touchstart', 'click'].forEach(evt => {
      window.addEventListener(evt, touchVaultOnActivity, { passive: true });
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && window.__vaultStatus?.enabled && window.__vaultStatus?.unlocked) {
        window.lockVaultNow(true);
      }
    });

    $('#btn-close-vault-unlock')?.addEventListener('click', () => closeVaultUnlockModal(false));
    $('#btn-cancel-vault-unlock')?.addEventListener('click', () => closeVaultUnlockModal(false));
    $('#btn-vault-open-unlock')?.addEventListener('click', () => window.openVaultUnlockModal());
    $('#btn-vault-lock-now')?.addEventListener('click', () => window.lockVaultNow(false));

    $('#vault-unlock-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const pwd = $('#vault-unlock-pwd').value;
      const errEl = $('#vault-unlock-err');
      errEl.classList.add('hidden');
      try {
        const res = await fetch('/api/vault/unlock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: pwd })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '解锁失败');
        closeVaultUnlockModal(true);
        applyVaultUi(data.vault);
        window.dispatchEvent(new CustomEvent('omnidesk:vault-changed', { detail: data.vault }));
        toast('金库已解锁', 'success');
        resolvePendingVaultUnlocks(true);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    });

    // 首次开启加密金库
    $('#btn-vault-enable')?.addEventListener('click', async () => {
      const p1 = $('#vault-setup-pwd1').value;
      const p2 = $('#vault-setup-pwd2').value;
      const autoLockSeconds = Number($('#vault-setup-autolock')?.value || 15);
      if (p1.length < 4) { toast('主密码至少 4 位', 'error'); return; }
      if (p1 !== p2) { toast('两次输入的主密码不一致', 'error'); return; }
      try {
        const res = await fetch('/api/vault/setup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: p1, autoLockSeconds })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '开启失败');
        $('#vault-setup-pwd1').value = '';
        $('#vault-setup-pwd2').value = '';
        applyVaultUi(data.vault);
        window.dispatchEvent(new CustomEvent('omnidesk:vault-changed', { detail: data.vault }));
        toast('加密金库已开启！磁盘敏感字段已全部加密为 AES-256-GCM 密文', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // 修改自动上锁时间
    $('#vault-manage-autolock')?.addEventListener('change', async () => {
      const sec = Number($('#vault-manage-autolock').value || 15);
      try {
        const sRes = await fetch('/api/settings');
        const sData = await sRes.json();
        const nextVault = { ...(sData.settings?.vault || {}), autoLockSeconds: sec };
        // 通过修改密码或专用配置更新（仅修改 autoLockSeconds 走 settings）
        await fetch('/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ vaultAutoLockSeconds: sec })
        });
        await refreshVaultStatus(false);
        toast(`自动上锁时间已调整为 ${sec} 秒`, 'success');
      } catch (_) {}
    });

    // 更换主密码
    $('#btn-vault-change-pwd')?.addEventListener('click', async () => {
      const oldPassword = $('#vault-old-pwd').value;
      const newPassword = $('#vault-new-pwd').value;
      if (!oldPassword || newPassword.length < 4) {
        toast('请填写当前主密码和至少 4 位的新主密码', 'error');
        return;
      }
      try {
        const res = await fetch('/api/vault/change-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ oldPassword, newPassword })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '修改失败');
        $('#vault-old-pwd').value = '';
        $('#vault-new-pwd').value = '';
        applyVaultUi(data.vault);
        toast('主密码已更换，所有敏感字段已重新加密', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    // 关闭加密金库（验证主密码后还原明文）
    $('#btn-vault-disable')?.addEventListener('click', async () => {
      const password = $('#vault-old-pwd').value;
      if (!password) { toast('请先在上方输入框填写当前主密码', 'error'); return; }
      if (!confirm('关闭加密会将磁盘中的敏感字段解密还原为明文 JSON，确认关闭吗？')) return;
      try {
        const res = await fetch('/api/vault/disable', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '关闭失败');
        $('#vault-old-pwd').value = '';
        $('#vault-new-pwd').value = '';
        applyVaultUi(data.vault);
        window.dispatchEvent(new CustomEvent('omnidesk:vault-changed', { detail: data.vault }));
        toast('已关闭加密金库，数据已还原为明文', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  // ==================== WebDAV 云端同步配置与操作 ====================
  function applyWebdavUi(cfg) {
    if (!cfg) return;
    if ($('#wd-url')) $('#wd-url').value = cfg.url || 'https://dav.jianguoyun.com/dav/';
    if ($('#wd-remoteDir')) $('#wd-remoteDir').value = cfg.remoteDir || 'OmniDesk';
    if ($('#wd-username')) $('#wd-username').value = cfg.username || '';
    if ($('#wd-password')) {
      $('#wd-password').value = '';
      $('#wd-password').placeholder = cfg.hasPassword ? '已保存密码（留空则保持不变）' : '请输入应用专用密码';
    }
    if ($('#wd-enabled')) $('#wd-enabled').checked = Boolean(cfg.enabled);
    if ($('#wd-autoSync')) $('#wd-autoSync').checked = Boolean(cfg.autoSync);
    if ($('#wd-syncAttachments')) $('#wd-syncAttachments').checked = Boolean(cfg.syncAttachments);
    if ($('#wd-syncAiCore')) $('#wd-syncAiCore').checked = cfg.syncAiCore !== false;
    if ($('#wd-syncAiSessions')) $('#wd-syncAiSessions').checked = cfg.syncAiSessions !== false;
    if ($('#wd-useProxy')) $('#wd-useProxy').checked = Boolean(cfg.useProxy);

    const badge = $('#webdav-status-badge');
    if (badge) {
      if (cfg.enabled) {
        badge.textContent = cfg.autoSync ? '已开启 · 自动同步' : '已开启 · 手动同步';
        badge.style.color = 'var(--success)';
      } else {
        badge.textContent = '未启用';
        badge.style.color = '';
      }
    }
    const meta = $('#webdav-sync-meta');
    if (meta && cfg.lastSyncAt) {
      const d = new Date(cfg.lastSyncAt);
      const pad2 = n => String(n).padStart(2, '0');
      const ts = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
      meta.textContent = `上次同步 (${ts})：${cfg.lastSyncSummary || (cfg.lastSyncStatus === 'success' ? '同步成功' : '同步异常')}`;
      meta.style.color = cfg.lastSyncStatus === 'error' ? 'var(--error)' : 'var(--muted)';
    }
  }

  async function apiFetchWebdavConfig() {
    try {
      const res = await fetch('/api/webdav/config');
      if (!res.ok) return;
      const data = await res.json();
      applyWebdavUi(data.config);
    } catch (_) {}
  }

  function getWebdavFormPayload() {
    return {
      url: ($('#wd-url')?.value || '').trim(),
      remoteDir: ($('#wd-remoteDir')?.value || '').trim() || 'OmniDesk',
      username: ($('#wd-username')?.value || '').trim(),
      password: ($('#wd-password')?.value || '').trim(),
      enabled: Boolean($('#wd-enabled')?.checked),
      autoSync: Boolean($('#wd-autoSync')?.checked),
      syncAttachments: Boolean($('#wd-syncAttachments')?.checked),
      syncAiCore: Boolean($('#wd-syncAiCore')?.checked),
      syncAiSessions: Boolean($('#wd-syncAiSessions')?.checked),
      useProxy: Boolean($('#wd-useProxy')?.checked)
    };
  }

  function bindWebdavEvents() {
    $('#btn-webdav-fill-jgy')?.addEventListener('click', () => {
      if ($('#wd-url')) $('#wd-url').value = 'https://dav.jianguoyun.com/dav/';
      if ($('#wd-remoteDir') && !$('#wd-remoteDir').value.trim()) $('#wd-remoteDir').value = 'OmniDesk';
      toast('已填入坚果云 WebDAV 地址，请填写注册邮箱与应用专用密码');
    });

    $('#webdav-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await fetch('/api/webdav/config', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(getWebdavFormPayload())
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '保存失败');
        applyWebdavUi(data.config);
        toast('WebDAV 同步配置已保存到本机', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    $('#btn-webdav-test')?.addEventListener('click', async () => {
      const btn = $('#btn-webdav-test');
      btn.disabled = true;
      btn.textContent = '测试中...';
      try {
        const res = await fetch('/api/webdav/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(getWebdavFormPayload())
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '连接失败');
        toast(`WebDAV 连接成功！远端目录当前有 ${data.remoteFileCount} 个文件`, 'success');
      } catch (err) {
        toast(`连接失败: ${err.message}`, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '测试连接';
      }
    });

    $('#btn-webdav-push')?.addEventListener('click', async () => {
      const btn = $('#btn-webdav-push');
      btn.disabled = true;
      btn.textContent = '上传中...';
      try {
        // 先保存最新表单项再上传
        await fetch('/api/webdav/config', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(getWebdavFormPayload())
        });
        const res = await fetch('/api/webdav/push', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '上传失败');
        if (data.config) applyWebdavUi(data.config);
        toast(`上传成功：${data.summary}`, 'success');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '⬆ 立即上传到云端';
      }
    });

    $('#btn-webdav-pull')?.addEventListener('click', async () => {
      if (!confirm('确定从 WebDAV 云端拉取数据并恢复到本机吗？\n拉取前会自动备份当前本机 JSON 数据到 data/.pre-restore-backup/，恢复完成后页面将自动刷新。')) {
        return;
      }
      const btn = $('#btn-webdav-pull');
      btn.disabled = true;
      btn.textContent = '拉取中...';
      try {
        await fetch('/api/webdav/config', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(getWebdavFormPayload())
        });
        const res = await fetch('/api/webdav/pull', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '拉取失败');
        if (data.config) applyWebdavUi(data.config);
        toast(`恢复成功：${data.summary}，即将刷新页面...`, 'success');
        setTimeout(() => window.location.reload(), 1200);
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = '⬇ 从云端拉取恢复';
      }
    });

    window.addEventListener('omnidesk:module-change', (e) => {
      if (e.detail?.module === 'settings') apiFetchWebdavConfig();
    });
  }

  // ==================== 版本检查、Git 更新与一键热重启 ====================
  async function apiFetchAppVersion() {
    try {
      const res = await fetch('/api/system/version');
      if (!res.ok) return;
      const v = await res.json();
      const badge = $('#app-version-badge');
      if (badge) {
        badge.textContent = `当前版本：${v.version || 'v1.0.0'}${v.commit ? ` (${v.commit})` : ''}`;
      }
    } catch (_) {}
  }

  function showUpdateBox(statusHtml, commitsHtml = '', actionsHtml = '') {
    const box = $('#app-update-box');
    const st = $('#app-update-status');
    const cm = $('#app-update-commits');
    const ac = $('#app-update-actions');
    if (!box || !st) return;
    box.classList.remove('hidden');
    st.innerHTML = statusHtml;
    if (cm) {
      if (commitsHtml) {
        cm.innerHTML = commitsHtml;
        cm.classList.remove('hidden');
      } else {
        cm.innerHTML = '';
        cm.classList.add('hidden');
      }
    }
    if (ac) ac.innerHTML = actionsHtml;
  }

  async function runCheckUpdate(useProxy = false) {
    const btn = $('#btn-check-update');
    if (btn) {
      btn.disabled = true;
      btn.textContent = useProxy ? '代理检查中...' : '检查中...';
    }
    showUpdateBox(`正在${useProxy ? '通过本机系统代理' : '直连 GitHub'}检查远程仓库更新，请稍候...`);
    try {
      const res = await fetch('/api/system/check-update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ useProxy })
      });
      const data = await res.json();
      if (!res.ok) {
        const proxyBtnHtml = (!useProxy && (data.isNetworkError || data.systemProxy))
          ? `<button type="button" id="btn-update-retry-proxy" class="btn btn-primary btn-xs">🌐 使用本机系统代理重试${data.systemProxy ? ` (${escapeHtml(data.systemProxy)})` : ''}</button>`
          : '';
        showUpdateBox(
          `<span class="text-error fw-600">检查更新失败：</span>${escapeHtml(data.error || '未知错误')}${!useProxy ? '<br/><span class="text-muted">如直连 GitHub 网络受限，可点击下方按钮尝试走本机系统代理更新。</span>' : ''}`,
          '',
          proxyBtnHtml
        );
        $('#btn-update-retry-proxy')?.addEventListener('click', () => runCheckUpdate(true));
        return;
      }

      if (!data.hasUpdate) {
        showUpdateBox(
          `<span class="text-success fw-600">✓ 当前已是最新版本</span>（${escapeHtml(data.currentVersion)} · commit <code>${escapeHtml(data.currentCommit)}</code> · 路由：${escapeHtml(data.proxyUsed === 'direct' ? '直连' : data.proxyUsed)}）`
        );
        return;
      }

      const commitsHtml = (data.commits || []).map(c =>
        `<div><span style="color:var(--accent);">${escapeHtml(c.hash)}</span> <span class="text-muted">${escapeHtml(c.date)}</span> ${escapeHtml(c.message)}</div>`
      ).join('');
      const verHint = data.remoteVersion && data.remoteVersion !== data.currentVersion
        ? `${escapeHtml(data.currentVersion)} → <strong>${escapeHtml(data.remoteVersion)}</strong>`
        : `落后远端 <strong>${data.behindCount}</strong> 个提交`;
      showUpdateBox(
        `<span class="fw-600" style="color:var(--accent);">🎉 发现新版本！</span> ${verHint}（分支 <code>${escapeHtml(data.branch)}</code>）`,
        commitsHtml,
        `<button type="button" id="btn-apply-update" class="btn btn-primary btn-xs">⬇ 立即更新本地代码</button>`
      );
      $('#btn-apply-update')?.addEventListener('click', () => runApplyUpdate(useProxy));
    } catch (err) {
      showUpdateBox(`<span class="text-error">检查异常：${escapeHtml(err.message)}</span>`);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '🔍 检查新版本';
      }
    }
  }

  async function runApplyUpdate(useProxy = false) {
    if (!confirm('确认拉取 GitHub 最新代码更新本地项目吗？（你的 data/ 个人数据不会被覆盖）')) return;
    showUpdateBox(`正在${useProxy ? '通过本机系统代理' : '直连'}执行 <code>git pull</code> 更新代码，请稍候...`);
    try {
      const res = await fetch('/api/system/apply-update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ useProxy })
      });
      const data = await res.json();
      if (!res.ok) {
        const proxyBtnHtml = (!useProxy && (data.isNetworkError || data.systemProxy))
          ? `<button type="button" id="btn-pull-retry-proxy" class="btn btn-primary btn-xs">🌐 使用本机系统代理重试更新</button>`
          : '';
        showUpdateBox(`<span class="text-error fw-600">更新失败：</span>${escapeHtml(data.error || '未知错误')}`, '', proxyBtnHtml);
        $('#btn-pull-retry-proxy')?.addEventListener('click', () => runApplyUpdate(true));
        return;
      }

      apiFetchAppVersion();
      showUpdateBox(
        `<span class="text-success fw-600">✓ 本地代码已成功更新至 ${escapeHtml(data.version)} (${escapeHtml(data.commit)})！</span><br/><span class="text-muted">需要重启本地服务以生效最新代码，是否立即自动重启服务？</span>`,
        '',
        `<button type="button" id="btn-restart-server-now" class="btn btn-primary btn-xs">🔄 立即重启服务</button>`
      );
      $('#btn-restart-server-now')?.addEventListener('click', runServerRestart);
    } catch (err) {
      showUpdateBox(`<span class="text-error">更新请求异常：${escapeHtml(err.message)}</span>`);
    }
  }

  async function runServerRestart() {
    if (!confirm('确认立即重启 OmniDesk 本地服务吗？（重启约耗时 1~2 秒，完成后页面将自动刷新）')) return;
    showUpdateBox('🔄 正在重启 OmniDesk 服务，请稍候（就绪后将自动刷新页面）...');
    try {
      await fetch('/api/system/restart', { method: 'POST' });
    } catch (_) {}

    // 轮询 /api/health 等待新进程就绪后自动刷新
    let tries = 0;
    const poll = setInterval(async () => {
      tries++;
      if (tries > 25) {
        clearInterval(poll);
        showUpdateBox('<span class="text-warning">等待重启超时，请手动重新运行 start.bat / start.sh 后刷新页面。</span>');
        return;
      }
      try {
        const res = await fetch('/api/health', { cache: 'no-store' });
        if (res.ok) {
          clearInterval(poll);
          toast('服务已重启完成，正在刷新页面...', 'success');
          window.location.reload();
        }
      } catch (_) {}
    }, 800);
  }

  // ==================== 每日一次自动静默检查新版本 + 缓存 + 忽略此版本 ====================
  const LS_AUTO_UPDATE_ENABLED = 'omnidesk_auto_update_enabled';
  const LS_AUTO_UPDATE_CACHE = 'omnidesk_auto_update_cache_v1';
  const LS_IGNORED_VERSION = 'omnidesk_ignored_update_key';
  const AUTO_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
  let lastAutoUpdateData = null;

  function getUpdateVersionKey(data) {
    if (!data) return '';
    return `${data.remoteVersion || ''}@${data.remoteCommit || data.behindCount || ''}`;
  }

  function showAutoUpdateFloatCard(data) {
    const card = $('#update-float-card');
    if (!card || !data || !data.hasUpdate) return;
    const key = getUpdateVersionKey(data);
    if (localStorage.getItem(LS_IGNORED_VERSION) === key) return;

    lastAutoUpdateData = data;
    const verEl = $('#ufc-ver-compare');
    const cmEl = $('#ufc-commits');
    const stEl = $('#ufc-status');
    const acEl = $('#ufc-actions');
    if (stEl) { stEl.textContent = ''; stEl.classList.add('hidden'); }
    if (acEl) acEl.classList.remove('hidden');

    const curText = `${data.currentVersion || 'v1.0.0'}${data.currentCommit ? ` (${data.currentCommit})` : ''}`;
    const remText = `${data.remoteVersion || '最新版'}${data.remoteCommit ? ` (${data.remoteCommit})` : ''}`;
    if (verEl) {
      verEl.textContent = `${curText}  →  ${remText}（领先 ${data.behindCount || 1} 个更新）`;
    }
    if (cmEl) {
      const list = Array.isArray(data.commits) ? data.commits : [];
      cmEl.innerHTML = list.length
        ? list.slice(0, 6).map(c => `<div class="truncate" title="${escapeHtml(c.message)}"><span style="color:var(--accent);">${escapeHtml(c.hash)}</span> ${escapeHtml(c.message)}</div>`).join('')
        : '<div class="text-muted">检测到远端有新代码提交，建议更新。</div>';
    }
    card.classList.remove('hidden');
  }

  async function runDailySilentAutoCheck() {
    if (localStorage.getItem(LS_AUTO_UPDATE_ENABLED) === 'false') return;
    // 读取 24 小时缓存：一天内不再重复请求 GitHub
    try {
      const raw = localStorage.getItem(LS_AUTO_UPDATE_CACHE);
      if (raw) {
        const cached = JSON.parse(raw);
        if (cached && cached.checkedAt && (Date.now() - cached.checkedAt) < AUTO_UPDATE_INTERVAL_MS) {
          if (cached.data?.hasUpdate) showAutoUpdateFloatCard(cached.data);
          return;
        }
      }
    } catch (_) {}

    const tryCheck = async (useProxy) => {
      const res = await fetch('/api/system/check-update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ useProxy })
      });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, data };
    };

    try {
      let r = await tryCheck(false);
      // 直连失败且检测到本机开启了系统代理时，静默尝试走一次代理
      if (!r.ok && r.data?.systemProxy) {
        r = await tryCheck(true);
      }
      if (!r.ok) return;
      localStorage.setItem(LS_AUTO_UPDATE_CACHE, JSON.stringify({
        checkedAt: Date.now(),
        data: r.data
      }));
      if (r.data.hasUpdate) {
        showAutoUpdateFloatCard(r.data);
      }
    } catch (_) {}
  }

  function bindUpdateEvents() {
    $('#btn-check-update')?.addEventListener('click', () => runCheckUpdate(false));

    // 自动检查开关
    const autoToggle = $('#auto-check-update-toggle');
    if (autoToggle) {
      autoToggle.checked = localStorage.getItem(LS_AUTO_UPDATE_ENABLED) !== 'false';
      autoToggle.addEventListener('change', (e) => {
        localStorage.setItem(LS_AUTO_UPDATE_ENABLED, String(Boolean(e.target.checked)));
        toast(e.target.checked ? '已开启每天自动检查新版本' : '已关闭自动检查新版本');
      });
    }

    // 右下角新版本卡片交互
    const hideFloatCard = () => $('#update-float-card')?.classList.add('hidden');
    $('#btn-ufc-close')?.addEventListener('click', hideFloatCard);
    $('#btn-ufc-later')?.addEventListener('click', hideFloatCard);
    $('#btn-ufc-ignore')?.addEventListener('click', () => {
      const key = getUpdateVersionKey(lastAutoUpdateData);
      if (key) localStorage.setItem(LS_IGNORED_VERSION, key);
      hideFloatCard();
      toast('已忽略此版本，下次有更新版本时再提醒');
    });
    $('#btn-ufc-update')?.addEventListener('click', async () => {
      if (!confirm('确认立即拉取 GitHub 最新代码更新本地项目吗？（你的 data/ 个人数据不会被覆盖）')) return;
      const useProxy = Boolean(lastAutoUpdateData?.proxyUsed && lastAutoUpdateData.proxyUsed !== 'direct');
      const stEl = $('#ufc-status');
      const btn = $('#btn-ufc-update');
      if (btn) { btn.disabled = true; btn.textContent = '更新中...'; }
      if (stEl) { stEl.textContent = '正在拉取最新代码，请稍候...'; stEl.classList.remove('hidden'); }
      try {
        let res = await fetch('/api/system/apply-update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ useProxy })
        });
        let data = await res.json().catch(() => ({}));
        if (!res.ok && !useProxy && data.systemProxy) {
          res = await fetch('/api/system/apply-update', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ useProxy: true })
          });
          data = await res.json().catch(() => ({}));
        }
        if (!res.ok) throw new Error(data.error || '更新失败');

        localStorage.removeItem(LS_AUTO_UPDATE_CACHE);
        apiFetchAppVersion();
        if (stEl) {
          stEl.innerHTML = `<span class="text-success fw-600">✓ 已更新至 ${escapeHtml(data.version)} (${escapeHtml(data.commit)})！</span>是否立即重启服务使新代码生效？`;
        }
        const acEl = $('#ufc-actions');
        if (acEl) {
          acEl.innerHTML = `
            <button type="button" id="btn-ufc-close2" class="btn btn-outline btn-xs">稍后手动重启</button>
            <button type="button" id="btn-ufc-restart-now" class="btn btn-primary btn-xs">🔄 立即重启服务</button>
          `;
          $('#btn-ufc-close2')?.addEventListener('click', hideFloatCard);
          $('#btn-ufc-restart-now')?.addEventListener('click', () => {
            hideFloatCard();
            runServerRestart();
          });
        }
      } catch (err) {
        if (stEl) stEl.innerHTML = `<span class="text-error">更新失败：${escapeHtml(err.message)}</span>`;
        if (btn) { btn.disabled = false; btn.textContent = '⬇ 立即更新'; }
      }
    });

    window.addEventListener('omnidesk:module-change', (e) => {
      if (e.detail?.module === 'settings') apiFetchAppVersion();
    });

    // 页面加载后延迟 2.5 秒再静默检查，不抢占首屏渲染
    setTimeout(runDailySilentAutoCheck, 2500);
  }

  bindEvents();
  bindVaultEvents();
  bindWebdavEvents();
  bindUpdateEvents();
  apiFetchSettings();
  apiFetchWebdavConfig();
  apiFetchAppVersion();
  refreshVaultStatus(false);
})();
