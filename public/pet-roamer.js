/**
 * OmniDesk 跨页陪伴小宠「小墨」—— 边缘放风巡游 & 后台 Agent 出警提醒组件
 * 设计原则：
 * 1. 零侵入、跨页复用（同时挂载于 index.html 与 ai.html），共享全站 SharedWorker SSE 总线；
 * 2. 克制不打扰：放风模式仅在浏览器最底部贴边轨道行走，鼠标靠近自动礼让，绝不遮挡内容区；
 * 3. 语义出警：即使未开启放风，后台 Agent 触发高危审批（node.approval_required）或跨页任务完成（run.end）时，小墨会临时出警提醒，点击直达处理。
 */
(function initOmniPetRoamer() {
  if (window.__OMNI_PET_ROAMER_LOADED__) return;
  window.__OMNI_PET_ROAMER_LOADED__ = true;

  const ROAM_KEY = 'omnidesk_pet_roam_enabled_v1';
  const PET_STORE_KEY = 'omnidesk_cyber_pet_v1';

  const SPECIES_EMOJI = {
    cat: '🐱',
    dog: '🐶',
    pikachu: '⚡',
    eevee: '🦊',
    gengar: '👻',
    snorlax: '😴'
  };

  function getPetProfile() {
    try {
      const raw = JSON.parse(localStorage.getItem(PET_STORE_KEY) || '{}');
      const species = SPECIES_EMOJI[raw.species] ? raw.species : 'cat';
      const meta = window.OmniPetSprites?.getMeta?.(species);
      return {
        species,
        icon: meta?.icon || SPECIES_EMOJI[species] || '🐱',
        nickname: raw.nickname || meta?.defaultName || '小墨',
        glow: meta?.glow || 'rgba(99, 102, 241, 0.28)'
      };
    } catch (_) {
      return { species: 'cat', icon: '🐱', nickname: '小墨', glow: 'rgba(56, 189, 248, 0.28)' };
    }
  }

  function isRoamEnabled() {
    return localStorage.getItem(ROAM_KEY) === '1';
  }

  function setRoamEnabled(flag) {
    localStorage.setItem(ROAM_KEY, flag ? '1' : '0');
    syncRoamButtons();
    if (flag) {
      showActor();
      say(`${getPetProfile().nickname}出来贴边散步啦~ 双击我回窝`, 3500);
      startWalkLoop();
    } else if (!state.alertActive) {
      hideActor();
      stopWalkLoop();
    }
  }

  // 注入轻量自包含样式（不污染页面全局样式）
  const style = document.createElement('style');
  style.textContent = `
    #omni-pet-roamer {
      position: fixed;
      bottom: 6px;
      left: 40px;
      z-index: 9500;
      display: none;
      flex-direction: column;
      align-items: center;
      pointer-events: none;
      user-select: none;
      transition: opacity 0.25s ease;
    }
    #omni-pet-roamer.is-visible { display: flex; }
    #omni-pet-roamer .pr-bubble {
      pointer-events: auto;
      max-width: 240px;
      margin-bottom: 6px;
      padding: 7px 10px;
      border-radius: 10px;
      background: rgba(15, 23, 42, 0.94);
      color: #f8fafc;
      border: 1px solid rgba(99, 102, 241, 0.45);
      font-size: 12px;
      line-height: 1.45;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
      display: none;
    }
    #omni-pet-roamer .pr-bubble.is-open { display: block; }
    #omni-pet-roamer .pr-bubble.is-alert {
      border-color: #f59e0b;
      background: rgba(30, 27, 18, 0.96);
    }
    #omni-pet-roamer .pr-bubble-actions {
      margin-top: 6px;
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }
    #omni-pet-roamer .pr-btn {
      border: 1px solid rgba(148, 163, 184, 0.35);
      background: rgba(255, 255, 255, 0.08);
      color: #f8fafc;
      border-radius: 6px;
      padding: 2px 8px;
      font-size: 11px;
      cursor: pointer;
    }
    #omni-pet-roamer .pr-btn.is-primary {
      background: #6366f1;
      border-color: #6366f1;
    }
    #omni-pet-roamer .pr-sprite {
      pointer-events: auto;
      width: 56px;
      height: 56px;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      background: radial-gradient(circle at 50% 62%, var(--pr-glow, rgba(99, 102, 241, 0.24)) 0%, transparent 72%);
      border: 1.5px solid transparent;
      cursor: grab;
      transition: filter 0.2s ease, border-color 0.2s ease, box-shadow 0.2s ease;
    }
    #omni-pet-roamer .pr-sprite:hover {
      filter: drop-shadow(0 6px 12px var(--pr-glow, rgba(99, 102, 241, 0.35)));
    }
    #omni-pet-roamer .pr-sprite:active { cursor: grabbing; }
    #omni-pet-roamer .pr-sprite-inner {
      display: flex;
      align-items: center;
      justify-content: center;
      transition: transform 0.2s ease;
    }
    #omni-pet-roamer .pr-sprite-inner.is-flipped { transform: scaleX(-1); }
    #omni-pet-roamer .pr-sprite.is-hopping { animation: omniPetHop 0.42s ease-in-out infinite alternate; }
    #omni-pet-roamer .pr-sprite.is-alert {
      background: rgba(30, 27, 18, 0.72);
      border-color: #f59e0b;
      box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.28);
    }
    @keyframes omniPetHop {
      from { transform: translateY(0); }
      to { transform: translateY(-5px); }
    }
  `;
  document.head.appendChild(style);

  // 创建悬浮贴边小墨 DOM
  const root = document.createElement('div');
  root.id = 'omni-pet-roamer';
  root.innerHTML = `
    <div class="pr-bubble" id="pr-bubble">
      <div id="pr-bubble-text"></div>
      <div class="pr-bubble-actions" id="pr-bubble-actions"></div>
    </div>
    <div class="pr-sprite" id="pr-sprite" title="点击互动 · 拖拽移动 · 双击回窝">
      <div class="pr-sprite-inner" id="pr-sprite-inner">🐱</div>
    </div>
  `;
  document.body.appendChild(root);

  const bubbleEl = root.querySelector('#pr-bubble');
  const bubbleTextEl = root.querySelector('#pr-bubble-text');
  const bubbleActionsEl = root.querySelector('#pr-bubble-actions');
  const spriteEl = root.querySelector('#pr-sprite');
  const spriteInnerEl = root.querySelector('#pr-sprite-inner');

  const state = {
    x: Math.max(40, Math.min(window.innerWidth - 120, 120)),
    dir: 1, // 1 向右, -1 向左
    paused: false,
    dragging: false,
    dragOffsetX: 0,
    alertActive: false,
    rafId: 0,
    lastTs: 0,
    bubbleTimer: null,
    nextPauseAt: Date.now() + 7000
  };

  function refreshSpriteIcon() {
    const p = getPetProfile();
    if (!spriteEl || !spriteInnerEl) return;
    spriteEl.style.setProperty('--pr-glow', p.glow);
    if (spriteInnerEl.dataset.species === p.species && spriteInnerEl.dataset.hasSvg === '1') return;
    if (window.OmniPetSprites && typeof window.OmniPetSprites.renderSvg === 'function') {
      spriteInnerEl.innerHTML = window.OmniPetSprites.renderSvg(p.species, { size: 54, prefix: `roam_${p.species}_` });
      spriteInnerEl.dataset.hasSvg = '1';
    } else {
      spriteInnerEl.textContent = p.icon;
      spriteInnerEl.dataset.hasSvg = '0';
    }
    spriteInnerEl.dataset.species = p.species;
  }

  function showActor() {
    refreshSpriteIcon();
    root.style.left = `${Math.round(state.x)}px`;
    root.classList.add('is-visible');
  }

  function hideActor() {
    root.classList.remove('is-visible');
    bubbleEl.classList.remove('is-open', 'is-alert');
    spriteEl.classList.remove('is-hopping', 'is-alert');
  }

  function clearBubble() {
    state.alertActive = false;
    bubbleEl.classList.remove('is-open', 'is-alert');
    spriteEl.classList.remove('is-alert');
    bubbleActionsEl.innerHTML = '';
    if (!isRoamEnabled()) {
      hideActor();
      stopWalkLoop();
    }
  }

  function say(text, durationMs = 4500, options = {}) {
    if (state.bubbleTimer) {
      clearTimeout(state.bubbleTimer);
      state.bubbleTimer = null;
    }
    showActor();
    bubbleTextEl.textContent = text;
    bubbleActionsEl.innerHTML = '';
    bubbleEl.classList.add('is-open');
    bubbleEl.classList.toggle('is-alert', Boolean(options.isAlert));
    spriteEl.classList.toggle('is-alert', Boolean(options.isAlert));

    if (Array.isArray(options.actions) && options.actions.length) {
      options.actions.forEach((act) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `pr-btn ${act.primary ? 'is-primary' : ''}`;
        btn.textContent = act.label;
        btn.addEventListener('click', () => {
          try { act.onClick?.(); } catch (_) {}
          clearBubble();
        });
        bubbleActionsEl.appendChild(btn);
      });
    }

    if (durationMs > 0) {
      state.bubbleTimer = setTimeout(() => {
        clearBubble();
      }, durationMs);
    }
  }

  function tick(ts) {
    if (!isRoamEnabled() || document.hidden) {
      state.lastTs = ts;
      state.rafId = requestAnimationFrame(tick);
      return;
    }
    const dt = state.lastTs ? Math.min(64, ts - state.lastTs) : 16;
    state.lastTs = ts;

    if (!state.paused && !state.dragging && !state.alertActive) {
      const speedPxPerSec = 44;
      state.x += state.dir * (speedPxPerSec * dt) / 1000;
      const minX = 16;
      const maxX = Math.max(100, window.innerWidth - 64);
      if (state.x <= minX) {
        state.x = minX;
        state.dir = 1;
      } else if (state.x >= maxX) {
        state.x = maxX;
        state.dir = -1;
      }
      root.style.left = `${Math.round(state.x)}px`;
      spriteEl.classList.add('is-hopping');
      spriteInnerEl?.classList.toggle('is-flipped', state.dir < 0);

      if (Date.now() >= state.nextPauseAt) {
        state.paused = true;
        spriteEl.classList.remove('is-hopping');
        setTimeout(() => {
          state.paused = false;
          state.nextPauseAt = Date.now() + 7000 + Math.floor(Math.random() * 6000);
        }, 2400);
      }
    } else {
      spriteEl.classList.remove('is-hopping');
    }

    state.rafId = requestAnimationFrame(tick);
  }

  function startWalkLoop() {
    if (state.rafId) return;
    state.lastTs = 0;
    state.rafId = requestAnimationFrame(tick);
  }

  function stopWalkLoop() {
    if (state.rafId) cancelAnimationFrame(state.rafId);
    state.rafId = 0;
  }

  // 鼠标靠近礼让（暂停并抬头，不挡点击）
  spriteEl.addEventListener('mouseenter', () => {
    state.paused = true;
  });
  spriteEl.addEventListener('mouseleave', () => {
    if (!state.dragging) state.paused = false;
  });

  // 拖拽移动底部位置
  spriteEl.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    state.dragging = true;
    state.dragOffsetX = e.clientX - state.x;
    e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!state.dragging) return;
    const maxX = Math.max(100, window.innerWidth - 64);
    state.x = Math.max(12, Math.min(maxX, e.clientX - state.dragOffsetX));
    root.style.left = `${Math.round(state.x)}px`;
  });
  window.addEventListener('mouseup', () => {
    if (!state.dragging) return;
    state.dragging = false;
    state.paused = false;
  });

  // 单击卖萌互动 / 双击回窝
  const CHAT_QUOTES = [
    '🐾 贴边散步中，绝不挡你视线~',
    '☕ 记得喝口水，活动一下肩膀！',
    '✨ 后台有 Agent 干活我会帮你盯着哦~',
    '💡 双击我就可以让我乖乖回窝'
  ];
  spriteEl.addEventListener('click', () => {
    if (state.alertActive) return;
    const q = CHAT_QUOTES[Math.floor(Math.random() * CHAT_QUOTES.length)];
    say(q, 3200);
  });
  spriteEl.addEventListener('dblclick', () => {
    setRoamEnabled(false);
  });

  // 支持往小墨身上拖拽文字投喂
  spriteEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    spriteEl.classList.add('is-alert');
  });
  spriteEl.addEventListener('dragleave', () => {
    if (!state.alertActive) spriteEl.classList.remove('is-alert');
  });
  spriteEl.addEventListener('drop', (e) => {
    e.preventDefault();
    spriteEl.classList.remove('is-alert');
    const txt = (e.dataTransfer?.getData('text/plain') || '').trim();
    if (!txt) return;
    try { navigator.clipboard?.writeText(txt); } catch (_) {}
    say(`🐾 收到投喂（${txt.slice(0, 18)}…），已复制剪贴板！`, 5000, {
      actions: [
        {
          label: '去 AI 工作台提问',
          primary: true,
          onClick: () => { window.location.href = '/ai.html'; }
        }
      ]
    });
  });

  // 自动向主工作台侧边栏小墨卡片 & AI 工作台顶栏注入「🐾 放风」切换按钮
  function mountRoamToggleButtons() {
    // 1. 主工作台侧边栏小墨卡片头部
    const petHead = document.querySelector('#cyber-pet-card .cyber-pet-head, #cyber-pet-card .row-between');
    if (petHead && !document.getElementById('btn-pet-roam-toggle')) {
      const btn = document.createElement('button');
      btn.id = 'btn-pet-roam-toggle';
      btn.type = 'button';
      btn.className = 'btn btn-ghost btn-xs';
      btn.style.cssText = 'padding:1px 6px; font-size:11px;';
      btn.title = '允许小墨在浏览器底部边缘散步（不遮挡内容）';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        setRoamEnabled(!isRoamEnabled());
      });
      petHead.appendChild(btn);
    }

    // 2. AI 工作台顶部右侧工具条
    const aiTopRight = document.querySelector('.ai-topbar-right');
    if (aiTopRight && !document.getElementById('btn-ai-pet-roam')) {
      const btn = document.createElement('button');
      btn.id = 'btn-ai-pet-roam';
      btn.type = 'button';
      btn.className = 'btn btn-outline btn-xs';
      btn.title = '切换小墨底部边缘陪伴放风模式';
      btn.addEventListener('click', () => setRoamEnabled(!isRoamEnabled()));
      aiTopRight.insertBefore(btn, aiTopRight.firstChild);
    }

    syncRoamButtons();
  }

  function syncRoamButtons() {
    const on = isRoamEnabled();
    const p = getPetProfile();
    const b1 = document.getElementById('btn-pet-roam-toggle');
    if (b1) b1.textContent = on ? '🏠 回窝' : '🐾 放风';
    const b2 = document.getElementById('btn-ai-pet-roam');
    if (b2) b2.textContent = on ? `${p.icon} 散步中` : '🐾 放风';
  }

  // 订阅全站 SharedWorker SSE：审批出警 & 后台任务完成提醒
  function subscribeGlobalSse() {
    if (!window.OmniSse || typeof window.OmniSse.subscribe !== 'function') return;
    const isOnAiPage = window.location.pathname.includes('ai.html');

    window.OmniSse.subscribe('ai', (evName, parsed) => {
      const payload = parsed?.payload || parsed || {};
      if (evName === 'node.approval_required') {
        state.alertActive = true;
        // 移到右下角醒目但不挡中间内容的位置
        state.x = Math.max(24, window.innerWidth - 260);
        const title = payload.title || payload.toolName || '高危操作';
        const who = payload.agentName ? `「${payload.agentName}」` : '后台 Agent';
        say(`🔐 紧急出警！${who}正在等你审批：${title}`, 0, {
          isAlert: true,
          actions: [
            ...(!isOnAiPage
              ? [{ label: '前往审批', primary: true, onClick: () => { window.location.href = '/ai.html'; } }]
              : []),
            { label: '知道了', primary: isOnAiPage, onClick: () => {} }
          ]
        });
        return;
      }

      if (evName === 'run.end' && !isOnAiPage) {
        state.x = Math.max(24, window.innerWidth - 260);
        say(`✅ 后台 AI 任务已经悄悄跑完落盘啦！`, 6500, {
          actions: [
            { label: '去查看结果', primary: true, onClick: () => { window.location.href = '/ai.html'; } }
          ]
        });
        return;
      }

      if (evName === 'delegation.start' && isRoamEnabled()) {
        const toName = payload.toAgentName || payload.toAgentId || '子助手';
        say(`🤝 情报：主助手刚把活派给了「${toName}」~`, 4000);
      }
    });
  }

  // 监听小宠切换事件（同页或跨标签页即时同步造型）
  window.addEventListener('omnidesk:pet-updated', () => {
    refreshSpriteIcon();
    syncRoamButtons();
  });
  window.addEventListener('storage', (e) => {
    if (e.key === PET_STORE_KEY) {
      refreshSpriteIcon();
      syncRoamButtons();
    }
  });

  // 启动
  mountRoamToggleButtons();
  setTimeout(mountRoamToggleButtons, 800);
  subscribeGlobalSse();

  if (isRoamEnabled()) {
    showActor();
    startWalkLoop();
  }

  // 暴露轻量 API 供外部模块或调试调用
  window.OmniPetRoamer = {
    isEnabled: isRoamEnabled,
    setEnabled: setRoamEnabled,
    say
  };
})();
