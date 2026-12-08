// =========================================================================
// OmniDesk - 轻娱乐与氛围陪伴系统
// 1. 🎧 纯 Web Audio API 氛围白噪音混音台（与番茄钟联动）
// 2. 🐾 侧边栏赛博陪伴小宠「小墨」（与番茄钟/学习中心成长联动）
// 3. ☕ 摸鱼回血角（Alt+G）：架构师 2048 / AI 每日海龟汤 / 极客老黄历 / 今天吃什么转盘
// =========================================================================
(function initFunLoungeModule() {
  /* ==================== 1. 🎧 氛围白噪音混音台（零外部音频依赖） ==================== */
  const AMBIENT_DEFS = [
    { id: 'rain',  label: '🌧️ 细雨声',   type: 'rain' },
    { id: 'fire',  label: '🔥 壁炉柴火', type: 'fire' },
    { id: 'cafe',  label: '☕ 咖啡底噪', type: 'pink' },
    { id: 'ocean', label: '🌊 深海浪涛', type: 'ocean' },
    { id: 'wind',  label: '🍃 夜晚微风', type: 'wind' },
    { id: 'alpha', label: '🎵 轻柔 α 波', type: 'alpha' }
  ];

  const AMBIENT_PRESETS = {
    'rain-night': { rain: 38, fire: 28, cafe: 0, ocean: 0, wind: 12, alpha: 8 },
    'cafe':       { rain: 16, fire: 10, cafe: 42, ocean: 0, wind: 0, alpha: 6 },
    'ocean':      { rain: 0, fire: 0, cafe: 0, ocean: 52, wind: 18, alpha: 12 }
  };

  const ambientState = {
    ctx: null,
    nodes: {}, // { [id]: { gain, stop } }
    volumes: { rain: 0, fire: 0, cafe: 0, ocean: 0, wind: 0, alpha: 0 },
    lastActivePreset: { ...AMBIENT_PRESETS['rain-night'] }
  };

  function ensureAudioCtx() {
    if (!ambientState.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      ambientState.ctx = new Ctx();
    }
    if (ambientState.ctx.state === 'suspended') {
      ambientState.ctx.resume().catch(() => {});
    }
    return ambientState.ctx;
  }

  function createNoiseBuffer(ctx, mode = 'pink', durationSec = 4) {
    const len = ctx.sampleRate * durationSec;
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const out = buf.getChannelData(0);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, lastOut = 0;
    for (let i = 0; i < len; i++) {
      const white = Math.random() * 2 - 1;
      if (mode === 'pink') {
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.96900 * b2 + white * 0.1538520;
        b3 = 0.86650 * b3 + white * 0.3104856;
        b4 = 0.55000 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.0168980;
        out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.036;
        b6 = white * 0.115926;
      } else if (mode === 'brown') {
        out[i] = (lastOut + 0.02 * white) / 1.02;
        lastOut = out[i];
        out[i] *= 2.1;
      } else {
        out[i] = white * 0.2;
      }
    }
    return buf;
  }

  function startAmbientTrack(def) {
    const ctx = ensureAudioCtx();
    if (!ctx) return null;
    const gain = ctx.createGain();
    gain.gain.value = 0;
    gain.connect(ctx.destination);

    // 1. 轻柔 α 专注双耳低频（144Hz / 154Hz，10Hz 柔和差频）
    if (def.type === 'alpha') {
      const osc1 = ctx.createOscillator();
      const osc2 = ctx.createOscillator();
      osc1.type = 'sine';
      osc2.type = 'sine';
      osc1.frequency.value = 144;
      osc2.frequency.value = 154;
      const subGain = ctx.createGain();
      subGain.gain.value = 0.045;
      osc1.connect(subGain);
      osc2.connect(subGain);
      subGain.connect(gain);
      osc1.start();
      osc2.start();
      return {
        gain,
        stop: () => { try { osc1.stop(); osc2.stop(); } catch (_) {} }
      };
    }

    // 2. 细雨声：粉红噪声 + 双级低通切掉刺耳高频 + 缓慢雨势起伏 LFO + 极轻雨滴声
    if (def.type === 'rain') {
      const src = ctx.createBufferSource();
      src.buffer = createNoiseBuffer(ctx, 'pink', 5);
      src.loop = true;

      const lp1 = ctx.createBiquadFilter();
      lp1.type = 'lowpass';
      lp1.frequency.value = 820;

      const shelf = ctx.createBiquadFilter();
      shelf.type = 'highshelf';
      shelf.frequency.value = 1100;
      shelf.gain.value = -10;

      const bedGain = ctx.createGain();
      bedGain.gain.value = 0.52;

      // 12 秒慢周期模拟阵阵绵绵细雨的起伏
      const lfo = ctx.createOscillator();
      const lfoGain = ctx.createGain();
      lfo.frequency.value = 0.08;
      lfoGain.gain.value = 140;
      lfo.connect(lfoGain);
      lfoGain.connect(lp1.frequency);

      src.connect(lp1);
      lp1.connect(shelf);
      shelf.connect(bedGain);
      bedGain.connect(gain);
      src.start();
      lfo.start();

      // 柔和随机微雨滴声（极低音量，模拟雨水轻敲窗沿）
      const dropTimer = setInterval(() => {
        if (Math.random() > 0.42 || ctx.state !== 'running') return;
        try {
          const osc = ctx.createOscillator();
          const dg = ctx.createGain();
          const t = ctx.currentTime;
          osc.type = 'sine';
          osc.frequency.setValueAtTime(520 + Math.random() * 580, t);
          osc.frequency.exponentialRampToValueAtTime(180, t + 0.032);
          dg.gain.setValueAtTime(0.012, t);
          dg.gain.exponentialRampToValueAtTime(0.0001, t + 0.035);
          osc.connect(dg);
          dg.connect(gain);
          osc.start(t);
          osc.stop(t + 0.04);
        } catch (_) {}
      }, 140);

      return {
        gain,
        stop: () => {
          clearInterval(dropTimer);
          try { src.stop(); lfo.stop(); } catch (_) {}
        }
      };
    }

    // 3. 壁炉柴火：深沉棕噪低频暖炉 + 稀疏微弱木炭劈啪爆裂纹理
    if (def.type === 'fire') {
      const src = ctx.createBufferSource();
      src.buffer = createNoiseBuffer(ctx, 'brown', 5);
      src.loop = true;

      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 220;

      const bedGain = ctx.createGain();
      bedGain.gain.value = 0.65;

      src.connect(lp);
      lp.connect(bedGain);
      bedGain.connect(gain);
      src.start();

      const crackleTimer = setInterval(() => {
        if (Math.random() > 0.35 || ctx.state !== 'running') return;
        try {
          const burstLen = Math.floor(ctx.sampleRate * 0.009);
          const b = ctx.createBuffer(1, burstLen, ctx.sampleRate);
          const d = b.getChannelData(0);
          for (let i = 0; i < burstLen; i++) {
            d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / burstLen, 2.2);
          }
          const bs = ctx.createBufferSource();
          bs.buffer = b;
          const bp = ctx.createBiquadFilter();
          bp.type = 'bandpass';
          bp.frequency.value = 2100 + Math.random() * 1400;
          bp.Q.value = 2.6;
          const cg = ctx.createGain();
          cg.gain.value = 0.05 + Math.random() * 0.09;
          bs.connect(bp);
          bp.connect(cg);
          cg.connect(gain);
          bs.start();
        } catch (_) {}
      }, 220);

      return {
        gain,
        stop: () => {
          clearInterval(crackleTimer);
          try { src.stop(); } catch (_) {}
        }
      };
    }

    // 4. 午后咖啡馆：温暖室内棕噪底 + 远距柔化低沉人声频段带通（420Hz）+ 缓慢呼吸起伏
    if (def.type === 'pink') {
      const roomSrc = ctx.createBufferSource();
      roomSrc.buffer = createNoiseBuffer(ctx, 'brown', 5);
      roomSrc.loop = true;
      const roomLp = ctx.createBiquadFilter();
      roomLp.type = 'lowpass';
      roomLp.frequency.value = 260;
      const roomGain = ctx.createGain();
      roomGain.gain.value = 0.42;
      roomSrc.connect(roomLp);
      roomLp.connect(roomGain);
      roomGain.connect(gain);

      const murmurSrc = ctx.createBufferSource();
      murmurSrc.buffer = createNoiseBuffer(ctx, 'pink', 5);
      murmurSrc.loop = true;
      const murmurBp = ctx.createBiquadFilter();
      murmurBp.type = 'bandpass';
      murmurBp.frequency.value = 420;
      murmurBp.Q.value = 0.75;
      const murmurLp = ctx.createBiquadFilter();
      murmurLp.type = 'lowpass';
      murmurLp.frequency.value = 780;
      const murmurGain = ctx.createGain();
      murmurGain.gain.value = 0.28;

      const lfo = ctx.createOscillator();
      const lfoGain = ctx.createGain();
      lfo.frequency.value = 0.16;
      lfoGain.gain.value = 0.08;
      lfo.connect(lfoGain);
      lfoGain.connect(murmurGain.gain);

      murmurSrc.connect(murmurBp);
      murmurBp.connect(murmurLp);
      murmurLp.connect(murmurGain);
      murmurGain.connect(gain);

      roomSrc.start();
      murmurSrc.start();
      lfo.start();
      return {
        gain,
        stop: () => { try { roomSrc.stop(); murmurSrc.stop(); lfo.stop(); } catch (_) {} }
      };
    }

    // 5. 深海浪涛（保留好评的温暖潮汐 LFO 低通滤波）
    if (def.type === 'ocean') {
      const src = ctx.createBufferSource();
      src.buffer = createNoiseBuffer(ctx, 'pink', 5);
      src.loop = true;
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 420;
      const lfo = ctx.createOscillator();
      const lfoGain = ctx.createGain();
      lfo.frequency.value = 0.12;
      lfoGain.gain.value = 230;
      lfo.connect(lfoGain);
      lfoGain.connect(filter.frequency);
      src.connect(filter);
      filter.connect(gain);
      src.start();
      lfo.start();
      return {
        gain,
        stop: () => { try { src.stop(); lfo.stop(); } catch (_) {} }
      };
    }

    // 6. 夜晚微风：粉红噪声 + 低速扫频轻柔林间风
    const src = ctx.createBufferSource();
    src.buffer = createNoiseBuffer(ctx, 'pink', 5);
    src.loop = true;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 380;
    filter.Q.value = 1.6;
    const lfo = ctx.createOscillator();
    const lfoGain = ctx.createGain();
    lfo.frequency.value = 0.09;
    lfoGain.gain.value = 120;
    lfo.connect(lfoGain);
    lfoGain.connect(filter.frequency);
    const windGain = ctx.createGain();
    windGain.gain.value = 0.45;
    src.connect(filter);
    filter.connect(windGain);
    windGain.connect(gain);
    src.start();
    lfo.start();
    return {
      gain,
      stop: () => { try { src.stop(); lfo.stop(); } catch (_) {} }
    };
  }

  function setAmbientVolume(id, val) {
    const v = Math.max(0, Math.min(100, Number(val) || 0));
    ambientState.volumes[id] = v;
    const def = AMBIENT_DEFS.find((d) => d.id === id);
    if (!def) return;

    if (v > 0) {
      if (!ambientState.nodes[id]) {
        ambientState.nodes[id] = startAmbientTrack(def);
      }
      const node = ambientState.nodes[id];
      if (node && ambientState.ctx) {
        node.gain.gain.setTargetAtTime((v / 100) * 0.55, ambientState.ctx.currentTime, 0.12);
      }
      ambientState.lastActivePreset = { ...ambientState.volumes };
    } else if (ambientState.nodes[id]) {
      const node = ambientState.nodes[id];
      if (ambientState.ctx) {
        node.gain.gain.setTargetAtTime(0, ambientState.ctx.currentTime, 0.1);
      }
      setTimeout(() => {
        if (ambientState.volumes[id] === 0 && ambientState.nodes[id] === node) {
          node.stop();
          delete ambientState.nodes[id];
        }
      }, 350);
    }

    syncAmbientIndicator();
  }

  function syncAmbientIndicator() {
    const anyOn = Object.values(ambientState.volumes).some((x) => x > 0);
    $('#ambient-live-dot')?.classList.toggle('hidden', !anyOn);
    AMBIENT_DEFS.forEach((d) => {
      const slider = $(`#amb-slider-${d.id}`);
      const valEl = $(`#amb-val-${d.id}`);
      if (slider) slider.value = String(ambientState.volumes[d.id] || 0);
      if (valEl) valEl.textContent = `${ambientState.volumes[d.id] || 0}%`;
    });
  }

  function applyAmbientPreset(presetObj) {
    AMBIENT_DEFS.forEach((d) => setAmbientVolume(d.id, presetObj[d.id] || 0));
  }

  function stopAllAmbient() {
    AMBIENT_DEFS.forEach((d) => setAmbientVolume(d.id, 0));
  }

  function initAmbientUI() {
    const wrap = $('#ambient-tracks');
    if (wrap) {
      wrap.innerHTML = AMBIENT_DEFS.map((d) => `
        <div class="ambient-track-row">
          <span class="ambient-track-label">${d.label}</span>
          <input id="amb-slider-${d.id}" type="range" min="0" max="100" value="0" data-amb-id="${d.id}" />
          <span id="amb-val-${d.id}" class="mono text-muted" style="width:32px; text-align:right; font-size:11px;">0%</span>
        </div>
      `).join('');
      wrap.addEventListener('input', (e) => {
        const inp = e.target.closest('input[data-amb-id]');
        if (inp) setAmbientVolume(inp.dataset.ambId, inp.value);
      });
    }

    $('#btn-ambient-toggle')?.addEventListener('click', (e) => {
      e.stopPropagation();
      $('#ambient-popover')?.classList.toggle('hidden');
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#ambient-wrap')) {
        $('#ambient-popover')?.classList.add('hidden');
      }
    });
    $('#btn-ambient-stop-all')?.addEventListener('click', stopAllAmbient);
    $$('.ambient-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = AMBIENT_PRESETS[btn.dataset.preset];
        if (p) applyAmbientPreset(p);
      });
    });

    // 与番茄钟联动
    window.addEventListener('omnidesk:pomo-state', (e) => {
      const linked = $('#ambient-link-pomo')?.checked;
      const st = e.detail?.state;
      if (st === 'start' && linked) {
        const anyOn = Object.values(ambientState.volumes).some((x) => x > 0);
        if (!anyOn) applyAmbientPreset(ambientState.lastActivePreset || AMBIENT_PRESETS['rain-night']);
      } else if ((st === 'pause' || st === 'complete') && linked) {
        stopAllAmbient();
      }
      if (st === 'complete' && !e.detail?.isBreak) {
        addPetBonusExp(25, '🍅 哇！你完成了一整个番茄钟！+25 EXP，快去喝口水伸个懒腰吧~');
      }
    });
  }

  /* ==================== 2. 🐾 侧边栏赛博陪伴小宠（支持配置小猫/小狗 + 自定义昵称） ==================== */
  const LS_PET = 'omnidesk_cyber_pet_v1';
  const PET_SPECIES = {
    cat: {
      icon: '🐱',
      defaultName: '小墨',
      levels: [
        { min: 0,   lv: 1, title: '见习小猫' },
        { min: 80,  lv: 2, title: '熬夜实习生' },
        { min: 220, lv: 3, title: '全栈橘猫' },
        { min: 450, lv: 4, title: '架构师喵' },
        { min: 800, lv: 5, title: '首席摸鱼官' }
      ],
      svg: `<svg viewBox="0 0 64 64" width="52" height="52" aria-hidden="true">
        <path class="pet-tail" d="M49 47 C58 45, 60 34, 54 30" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round"/>
        <polygon points="16,24 12,8 26,16" fill="currentColor"/>
        <polygon points="48,24 52,8 38,16" fill="currentColor"/>
        <ellipse cx="32" cy="36" rx="19" ry="17" fill="currentColor"/>
        <circle class="pet-eye" cx="25" cy="34" r="3.2" fill="#38bdf8"/>
        <circle class="pet-eye" cx="39" cy="34" r="3.2" fill="#38bdf8"/>
        <path d="M29 41 Q32 44 35 41" fill="none" stroke="#94a3b8" stroke-width="2" stroke-linecap="round"/>
        <circle cx="20" cy="39" r="2.2" fill="#fb7185" opacity="0.55"/>
        <circle cx="44" cy="39" r="2.2" fill="#fb7185" opacity="0.55"/>
      </svg>`,
      quotes: [
        '喵~ 写代码前先喝口水，Bug 少一半！',
        '刚才顺手帮你把一个 NullPointerException 拍飞了 🐾',
        '累了就按 Alt + G 玩一把架构师 2048 回回血！',
        '小声说：去学习中心刷 3 个单词我就给你翻个跟头~',
        '架构设计的本质是权衡，摸鱼的本质是蓄力 😸',
        '服务器稳如老狗，小猫稳如泰山。'
      ]
    },
    dog: {
      icon: '🐶',
      defaultName: '阿柴',
      levels: [
        { min: 0,   lv: 1, title: '见习小柴' },
        { min: 80,  lv: 2, title: '摇尾实习生' },
        { min: 220, lv: 3, title: '护肝柴犬' },
        { min: 450, lv: 4, title: '架构汪' },
        { min: 800, lv: 5, title: '首席汪汪官' }
      ],
      svg: `<svg viewBox="0 0 64 64" width="52" height="52" aria-hidden="true">
        <path d="M48 45 C57 42, 59 31, 52 28" fill="none" stroke="#d97706" stroke-width="4.5" stroke-linecap="round"/>
        <polygon points="15,24 11,9 26,17" fill="#d97706"/>
        <polygon points="49,24 53,9 38,17" fill="#d97706"/>
        <polygon points="16,21 14,13 23,18" fill="#fef3c7"/>
        <polygon points="48,21 50,13 41,18" fill="#fef3c7"/>
        <ellipse cx="32" cy="36" rx="19" ry="17" fill="#f59e0b"/>
        <ellipse cx="32" cy="42" rx="13" ry="10" fill="#fef3c7"/>
        <circle class="pet-eye" cx="25" cy="33" r="3" fill="#1e293b"/>
        <circle class="pet-eye" cx="39" cy="33" r="3" fill="#1e293b"/>
        <ellipse cx="32" cy="38" rx="3.2" ry="2.2" fill="#1e293b"/>
        <path d="M29 42 Q32 45 35 42" fill="none" stroke="#1e293b" stroke-width="1.8" stroke-linecap="round"/>
        <ellipse cx="32" cy="45.5" rx="2.6" ry="3" fill="#fb7185"/>
      </svg>`,
      quotes: [
        '汪！主人今天状态超棒，摇尾巴为你打气！',
        '坐太久啦汪！快起来活动一下肩膀、喝口温水~',
        '完成一个番茄钟我就给你叼来一根大骨头 🦴',
        '汪汪！去学习中心拉片一张摄影大片吧，超好看的！',
        '遇到难解的 Bug 别急，摸摸阿柴的头马上就有灵感！',
        '光影最好的时候，记得抬头看看窗外呀汪~'
      ]
    }
  };

  function loadPetStore() {
    try {
      const p = JSON.parse(localStorage.getItem(LS_PET) || '{}');
      const species = p.species === 'dog' ? 'dog' : 'cat';
      return {
        species,
        nickname: String(p.nickname || '').trim() || PET_SPECIES[species].defaultName,
        syncAiInbox: p.syncAiInbox !== false,
        bonusExp: Number(p.bonusExp) || 0,
        collapsed: Boolean(p.collapsed),
        remoteExp: 0,
        unreadAlerts: [] // 未读的 AI 助手主动提醒队列
      };
    } catch (_) {
      return { species: 'cat', nickname: '小墨', syncAiInbox: true, bonusExp: 0, collapsed: false, remoteExp: 0, unreadAlerts: [] };
    }
  }
  const petState = loadPetStore();

  function savePetStore() {
    try {
      localStorage.setItem(LS_PET, JSON.stringify({
        species: petState.species,
        nickname: petState.nickname,
        syncAiInbox: petState.syncAiInbox,
        bonusExp: petState.bonusExp,
        collapsed: petState.collapsed
      }));
    } catch (_) {}
  }

  function renderPetAlertOverlay() {
    const cardEl = $('#cyber-pet-card');
    const badgeEl = $('#cyber-pet-alert-badge');
    const actionsEl = $('#cyber-pet-alert-actions');
    const bubbleEl = $('#cyber-pet-bubble');
    const active = petState.syncAiInbox && petState.unreadAlerts.length > 0 ? petState.unreadAlerts[0] : null;

    cardEl?.classList.toggle('has-ai-alert', Boolean(active));
    if (badgeEl) {
      badgeEl.textContent = String(petState.unreadAlerts.length);
      badgeEl.classList.toggle('hidden', !active);
    }
    actionsEl?.classList.toggle('hidden', !active);

    if (active && bubbleEl) {
      const prefix = petState.species === 'dog' ? '🐶 汪！AI 助手让我传话：' : '🐱 喵！AI 助手让我传话：';
      const title = active.title ? `【${active.title}】` : '';
      const plain = String(active.content || '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/[#*`|>_-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 90);
      bubbleEl.textContent = `${prefix}${title}${plain}`;
    }
  }

  async function fetchUnreadAiAlerts() {
    if (!petState.syncAiInbox) return;
    try {
      const res = await fetch('/api/ai/inbox?unreadOnly=1');
      if (!res.ok) return;
      const data = await res.json();
      petState.unreadAlerts = Array.isArray(data.items) ? data.items : [];
      renderPetAlertOverlay();
    } catch (_) {}
  }

  function connectPetAiInboxSse() {
    if (typeof EventSource === 'undefined') return;
    try {
      const es = new EventSource('/api/ai/events');
      es.addEventListener('inbox.new', (evt) => {
        if (!petState.syncAiInbox) return;
        try {
          const env = JSON.parse(evt.data || '{}');
          const item = env?.payload?.item;
          if (!item || !item.id) return;
          if (!petState.unreadAlerts.some((x) => x.id === item.id)) {
            petState.unreadAlerts.unshift(item);
          }
          // 收到 AI 主动提醒时若小宠处于折叠状态则自动展开并弹跳引起注意
          if (petState.collapsed) {
            petState.collapsed = false;
            savePetStore();
            renderPetUI();
          }
          renderPetAlertOverlay();
          const av = $('#btn-cyber-pet-avatar');
          if (av) {
            av.classList.remove('is-happy');
            void av.offsetWidth;
            av.classList.add('is-happy');
          }
        } catch (_) {}
      });

      // 统一消息状态同步：在收件箱或其它标签页已读/删除后，小宠物提醒气泡同步自动消失
      es.addEventListener('inbox.updated', (evt) => {
        if (!petState.syncAiInbox) return;
        try {
          const env = JSON.parse(evt.data || '{}');
          const action = env?.payload?.action || '';
          const ids = Array.isArray(env?.payload?.ids) ? env.payload.ids : [];
          const hadAlerts = petState.unreadAlerts.length > 0;

          if (action === 'read-all') {
            petState.unreadAlerts = [];
          } else if (ids.length > 0) {
            const idSet = new Set(ids);
            petState.unreadAlerts = petState.unreadAlerts.filter((x) => !idSet.has(x.id));
          } else {
            fetchUnreadAiAlerts();
            return;
          }

          renderPetAlertOverlay();
          if (hadAlerts && petState.unreadAlerts.length === 0 && $('#cyber-pet-bubble')) {
            const sp = PET_SPECIES[petState.species] || PET_SPECIES.cat;
            $('#cyber-pet-bubble').textContent = sp.quotes[0] || '消息都看完啦，继续加油~';
          }
        } catch (_) {}
      });
    } catch (_) {}
  }

  function renderPetUI(customBubble = '') {
    const sp = PET_SPECIES[petState.species] || PET_SPECIES.cat;
    const totalExp = petState.bonusExp + petState.remoteExp;
    let cur = sp.levels[0];
    let next = sp.levels[1];
    for (let i = 0; i < sp.levels.length; i++) {
      if (totalExp >= sp.levels[i].min) {
        cur = sp.levels[i];
        next = sp.levels[i + 1] || null;
      }
    }
    const pct = next ? Math.min(100, Math.round(((totalExp - cur.min) / (next.min - cur.min)) * 100)) : 100;
    const nameEl = $('#cyber-pet-name');
    const titleEl = $('#cyber-pet-title');
    const expEl = $('#cyber-pet-exp');
    const barEl = $('#cyber-pet-bar');
    const cardEl = $('#cyber-pet-card');
    const minBtn = $('#btn-pet-collapse');
    const avEl = $('#btn-cyber-pet-avatar');
    if (nameEl) nameEl.textContent = `${sp.icon} ${petState.nickname || sp.defaultName} · Lv.${cur.lv}`;
    if (titleEl) titleEl.textContent = cur.title;
    if (expEl) expEl.textContent = `${totalExp} EXP`;
    if (barEl) barEl.style.width = `${Math.max(8, pct)}%`;
    if (cardEl) cardEl.classList.toggle('is-collapsed', petState.collapsed);
    if (minBtn) minBtn.textContent = petState.collapsed ? '+' : '—';
    if (avEl && avEl.dataset.renderedSpecies !== petState.species) {
      avEl.innerHTML = sp.svg;
      avEl.dataset.renderedSpecies = petState.species;
    }
    if (customBubble && $('#cyber-pet-bubble')) {
      $('#cyber-pet-bubble').textContent = customBubble;
    }
  }

  function addPetBonusExp(delta, bubbleText = '') {
    petState.bonusExp += delta;
    savePetStore();
    renderPetUI(bubbleText);
    const av = $('#btn-cyber-pet-avatar');
    if (av) {
      av.classList.remove('is-happy');
      void av.offsetWidth;
      av.classList.add('is-happy');
    }
  }

  async function syncPetExpFromWorkspace() {
    try {
      const [lrnRes, archRes, photoRes] = await Promise.all([
        fetch('/api/learning/summary').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/learning/arch/overview').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/learning/photo/overview').then((r) => (r.ok ? r.json() : null)).catch(() => null)
      ]);
      let exp = 0;
      if (lrnRes) exp += (lrnRes.vocabTotal || 0) * 5 + (lrnRes.masteredCount || 0) * 15 + (lrnRes.streakDays || 0) * 12;
      if (archRes?.stats) exp += (archRes.stats.mastered || 0) * 30 + (archRes.stats.learning || 0) * 10;
      if (photoRes?.stats) exp += (photoRes.stats.studiedPhotos || 0) * 12 + (photoRes.stats.critiqueCount || 0) * 20;
      petState.remoteExp = exp;
      renderPetUI();
    } catch (_) {}
  }

  function initPetUI() {
    renderPetUI();
    syncPetExpFromWorkspace();
    fetchUnreadAiAlerts();
    connectPetAiInboxSse();

    $('#btn-pet-collapse')?.addEventListener('click', () => {
      petState.collapsed = !petState.collapsed;
      savePetStore();
      renderPetUI();
    });
    $('#btn-cyber-pet-avatar')?.addEventListener('click', () => {
      const sp = PET_SPECIES[petState.species] || PET_SPECIES.cat;
      const quote = sp.quotes[Math.floor(Math.random() * sp.quotes.length)];
      addPetBonusExp(2, quote);
    });

    // AI 主动提醒气泡快捷按钮：去聊两句 / 知道了
    $('#btn-pet-alert-read')?.addEventListener('click', async () => {
      const cur = petState.unreadAlerts.shift();
      if (cur?.id) {
        await fetch(`/api/ai/inbox/${encodeURIComponent(cur.id)}/read`, { method: 'POST' }).catch(() => {});
      }
      renderPetAlertOverlay();
      if (!petState.unreadAlerts.length && $('#cyber-pet-bubble')) {
        $('#cyber-pet-bubble').textContent = petState.species === 'dog'
          ? '汪！消息都看完啦，继续加油哦~'
          : '喵~ 消息都收好啦，专心做事吧！';
      }
    });
    $('#btn-pet-alert-open')?.addEventListener('click', async () => {
      const cur = petState.unreadAlerts.shift();
      if (!cur?.id) return;
      try {
        await fetch(`/api/ai/inbox/${encodeURIComponent(cur.id)}/open-chat`, { method: 'POST' });
      } catch (_) {}
      renderPetAlertOverlay();
      window.open('/ai.html', '_blank', 'noopener,noreferrer');
    });

    // 小宠配置弹窗
    let draftSpecies = petState.species;
    const syncSpeciesCards = () => {
      $$('.pet-species-card').forEach((btn) => {
        btn.dataset.active = String(btn.dataset.petSpecies === draftSpecies);
      });
    };
    const openPetModal = () => {
      draftSpecies = petState.species;
      syncSpeciesCards();
      if ($('#pet-nickname-input')) $('#pet-nickname-input').value = petState.nickname;
      if ($('#pet-sync-ai-inbox')) $('#pet-sync-ai-inbox').checked = petState.syncAiInbox;
      $('#pet-config-modal')?.classList.remove('hidden');
    };
    const closePetModal = () => $('#pet-config-modal')?.classList.add('hidden');

    $('#btn-pet-config')?.addEventListener('click', openPetModal);
    $('#btn-close-pet-modal')?.addEventListener('click', closePetModal);
    $('#btn-cancel-pet-modal')?.addEventListener('click', closePetModal);
    $('#pet-config-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'pet-config-modal') closePetModal();
    });
    $$('.pet-species-card').forEach((btn) => {
      btn.addEventListener('click', () => {
        const prevDefault = PET_SPECIES[draftSpecies]?.defaultName;
        draftSpecies = btn.dataset.petSpecies === 'dog' ? 'dog' : 'cat';
        syncSpeciesCards();
        const inp = $('#pet-nickname-input');
        if (inp && (!inp.value.trim() || inp.value.trim() === prevDefault)) {
          inp.value = PET_SPECIES[draftSpecies].defaultName;
        }
      });
    });
    $('#btn-save-pet-modal')?.addEventListener('click', () => {
      petState.species = draftSpecies;
      const nick = ($('#pet-nickname-input')?.value || '').trim();
      petState.nickname = nick || PET_SPECIES[draftSpecies].defaultName;
      petState.syncAiInbox = $('#pet-sync-ai-inbox')?.checked !== false;
      petState.collapsed = false;
      savePetStore();
      renderPetUI(draftSpecies === 'dog' ? `汪！我是${petState.nickname}，以后由我陪你一起工作和学习啦~` : `喵~ 我是${petState.nickname}，记得按时喝水摸鱼哦~`);
      renderPetAlertOverlay();
      if (petState.syncAiInbox) fetchUnreadAiAlerts();
      closePetModal();
      toast(`已切换陪伴伙伴为 ${PET_SPECIES[draftSpecies].icon} ${petState.nickname}`, 'success');
    });
  }

  /* ==================== 3. 🎮 架构师版 2048 ==================== */
  const LS_2048_BEST = 'omnidesk_2048_best';
  const ARCH_2048_LABELS = {
    2: 'Hello World',
    4: 'CRUD',
    8: '索引优化',
    16: 'Redis缓存',
    32: '消息队列',
    64: '微服务',
    128: '分布式锁',
    256: '分库分表',
    512: '异地多活',
    1024: '高并发架构',
    2048: '首席架构师',
    4096: '扫地僧'
  };

  const g2048 = {
    board: Array(16).fill(0),
    score: 0,
    best: Number(localStorage.getItem(LS_2048_BEST)) || 0,
    prevBoard: null,
    prevScore: 0
  };

  function spawn2048Tile() {
    const empty = [];
    for (let i = 0; i < 16; i++) if (g2048.board[i] === 0) empty.push(i);
    if (!empty.length) return;
    const idx = empty[Math.floor(Math.random() * empty.length)];
    g2048.board[idx] = Math.random() < 0.9 ? 2 : 4;
  }

  function reset2048() {
    g2048.board = Array(16).fill(0);
    g2048.score = 0;
    g2048.prevBoard = null;
    spawn2048Tile();
    spawn2048Tile();
    render2048();
  }

  function render2048() {
    const el = $('#g2048-board');
    if (!el) return;
    if (g2048.score > g2048.best) {
      g2048.best = g2048.score;
      localStorage.setItem(LS_2048_BEST, String(g2048.best));
    }
    if ($('#g2048-score')) $('#g2048-score').textContent = String(g2048.score);
    if ($('#g2048-best')) $('#g2048-best').textContent = String(g2048.best);

    el.innerHTML = g2048.board.map((v) => {
      if (!v) return '<div class="g2048-cell"></div>';
      const cls = v >= 2048 ? 'g2048-v2048' : `g2048-v${v}`;
      const lbl = ARCH_2048_LABELS[v] || '架构传奇';
      return `<div class="g2048-cell ${cls}"><span class="g2048-num mono">${v}</span><span class="g2048-lbl">${lbl}</span></div>`;
    }).join('');
  }

  function slideLine(line) {
    const nonZero = line.filter((x) => x !== 0);
    const out = [];
    let gained = 0;
    for (let i = 0; i < nonZero.length; i++) {
      if (nonZero[i] === nonZero[i + 1]) {
        const merged = nonZero[i] * 2;
        out.push(merged);
        gained += merged;
        i++;
      } else {
        out.push(nonZero[i]);
      }
    }
    while (out.length < 4) out.push(0);
    return { out, gained };
  }

  function move2048(dir) {
    const snapshot = [...g2048.board];
    const prevScore = g2048.score;
    let moved = false;
    let gainedTotal = 0;

    const get = (r, c) => g2048.board[r * 4 + c];
    const set = (r, c, v) => { g2048.board[r * 4 + c] = v; };

    for (let i = 0; i < 4; i++) {
      let line = [];
      for (let j = 0; j < 4; j++) {
        if (dir === 'left')  line.push(get(i, j));
        if (dir === 'right') line.push(get(i, 3 - j));
        if (dir === 'up')    line.push(get(j, i));
        if (dir === 'down')  line.push(get(3 - j, i));
      }
      const { out, gained } = slideLine(line);
      gainedTotal += gained;
      for (let j = 0; j < 4; j++) {
        const oldVal = line[j];
        if (oldVal !== out[j]) moved = true;
        if (dir === 'left')  set(i, j, out[j]);
        if (dir === 'right') set(i, 3 - j, out[j]);
        if (dir === 'up')    set(j, i, out[j]);
        if (dir === 'down')  set(3 - j, i, out[j]);
      }
    }

    if (moved) {
      g2048.prevBoard = snapshot;
      g2048.prevScore = prevScore;
      g2048.score += gainedTotal;
      spawn2048Tile();
      render2048();
    }
  }

  /* ==================== 4. 🥣 AI 每日海龟汤 ==================== */
  const turtleState = {
    active: null, // { title, surface, bottom, hint }
    logs: [],
    busy: false
  };

  function renderTurtleLogs() {
    const box = $('#turtle-log');
    if (!box) return;
    if (!turtleState.logs.length) {
      box.innerHTML = '<div class="text-xs text-muted" style="text-align:center; padding:24px 8px;">端上一碗汤后，在下方输入“是不是……？”向主持人提问推理。</div>';
      return;
    }
    box.innerHTML = turtleState.logs.map((m) => `
      <div class="lrn-msg-bubble ${m.role === 'user' ? 'is-user' : 'is-ai'}">
        ${m.verdict ? `<span class="tag" style="align-self:flex-start;">${escapeHtml(m.verdict)}</span>` : ''}
        <div>${escapeHtml(m.text)}</div>
      </div>
    `).join('');
    box.scrollTop = box.scrollHeight;
  }

  async function startNewTurtleSoup() {
    if (turtleState.busy) return;
    turtleState.busy = true;
    const btn = $('#btn-turtle-new');
    const box = $('#turtle-surface-box');
    if (btn) { btn.disabled = true; btn.textContent = '熬汤中...'; }
    if (box) {
      box.innerHTML = '<div class="text-xs text-muted">✨ 正在熬制一碗新鲜海龟汤（若 AI 响应较慢将自动切换精选经典汤）...</div>';
    }
    try {
      const style = $('#turtle-style')?.value || '脑洞推理';
      const res = await fetch('/api/fun/turtle-soup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'new', style })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '出题失败');
      turtleState.active = data;
      turtleState.logs = [];
      if (box) {
        const srcTag = data.source === 'builtin' ? '<span class="tag">精选经典汤库</span>' : '<span class="tag">✨ AI 原创</span>';
        box.innerHTML = `
          <div class="row-between" style="gap:8px; flex-wrap:wrap;">
            <div class="fw-600" style="color:var(--primary); font-size:14px;">🥣 ${escapeHtml(data.title)}</div>
            ${srcTag}
          </div>
          <div style="font-size:13.5px;">${escapeHtml(data.surface)}</div>
        `;
      }
      $('#btn-turtle-hint')?.classList.remove('hidden');
      $('#btn-turtle-reveal')?.classList.remove('hidden');
      renderTurtleLogs();
    } catch (err) {
      if (box) {
        box.innerHTML = `<div class="text-xs" style="color:var(--danger, #ef4444);">熬汤失败：${escapeHtml(err.message)}（请检查网络或切换更快的对话模型）</div>`;
      }
      toast(err.message, 'error');
    } finally {
      turtleState.busy = false;
      if (btn) { btn.disabled = false; btn.textContent = '🥣 端上一碗新汤'; }
    }
  }

  async function askTurtleSoup(question) {
    if (!turtleState.active || turtleState.busy) {
      if (!turtleState.active) toast('请先点击「端上一碗新汤」开始游戏', 'warning');
      return;
    }
    turtleState.busy = true;
    turtleState.logs.push({ role: 'user', text: question });
    turtleState.logs.push({ role: 'ai', verdict: '⏳ 裁判思考中', text: '主持人正在核对汤底...' });
    renderTurtleLogs();
    const btn = $('#btn-turtle-ask');
    if (btn) btn.disabled = true;
    try {
      const res = await fetch('/api/fun/turtle-soup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'ask',
          surface: turtleState.active.surface,
          bottom: turtleState.active.bottom,
          question
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '提问失败');
      turtleState.logs.pop();
      turtleState.logs.push({ role: 'ai', verdict: data.verdict, text: data.comment || data.verdict });
      if (data.solved) {
        turtleState.logs.push({ role: 'ai', verdict: '🎉 汤底真相', text: turtleState.active.bottom });
        addPetBonusExp(15, '🥣 你居然猜中了海龟汤真相！太聪明啦 +15 EXP~');
      }
      renderTurtleLogs();
    } catch (err) {
      turtleState.logs.pop();
      turtleState.logs.push({ role: 'ai', verdict: '⚠️ 裁判超时', text: `未能收到回复：${err.message}` });
      renderTurtleLogs();
      toast(err.message, 'error');
    } finally {
      turtleState.busy = false;
      if (btn) btn.disabled = false;
    }
  }

  /* ==================== 5. 🎴 今日极客老黄历 ==================== */
  const ALMANAC_FORTUNES = ['上上签 · 大吉', '上吉 · 诸事顺遂', '中吉 · 稳中向好', '小吉 · 灵感乍现'];
  const ALMANAC_GOOD = [
    '重构祖传代码（一次过测试）', '早点下班吃顿好的', '学 10 分钟英语口语', '整理随手记与待办',
    '给核心接口加上缓存', '拍一张下班路上的晚霞', '提出一个优雅的架构方案', '帮同事看一个陈年 Bug',
    '喝一杯热美式/拿铁', '清理浏览器 50 个标签页'
  ];
  const ALMANAC_BAD = [
    '周五下午 5 点上线发版', '不写单测直接推主分支', '在生产库裸跑 UPDATE', '熬夜刷短视频到两点',
    '过度设计一个简单 CRUD', '空腹开超过 1 小时的需求会', '忘记提交代码就关机'
  ];
  const ALMANAC_COLORS = ['晴空蓝', '森系绿', '落日橙', '极光紫', '琥珀金', '云朵白'];
  const ALMANAC_LINES = [
    '代码如诗，架构如画，但按时吃饭最重要。',
    '万物皆可抽象，唯独好心情无需解耦。',
    '慢一点没关系，方向对了每一步都算数。',
    '把复杂留给系统，把简单留给生活。'
  ];

  function renderAlmanac(seedOffset = 0) {
    const box = $('#almanac-card');
    if (!box) return;
    const d = new Date();
    const dateStr = `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
    const seed = d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate() + seedOffset * 137;
    const pick = (arr, k) => arr[Math.abs(seed + k * 31) % arr.length];

    const fortune = pick(ALMANAC_FORTUNES, 1);
    const g1 = pick(ALMANAC_GOOD, 2);
    const g2 = pick(ALMANAC_GOOD.filter((x) => x !== g1), 5);
    const b1 = pick(ALMANAC_BAD, 3);
    const b2 = pick(ALMANAC_BAD.filter((x) => x !== b1), 7);
    const color = pick(ALMANAC_COLORS, 4);
    const line = pick(ALMANAC_LINES, 6);
    const stars = '⭐'.repeat(3 + (Math.abs(seed) % 3));

    box.innerHTML = `
      <div class="row-between" style="flex-wrap:wrap; gap:8px;">
        <div class="col" style="gap:2px;">
          <strong style="font-size:16px;">📅 ${dateStr}</strong>
          <span class="text-xs text-muted">今日幸运色：${color} · 摸鱼舒适度：${stars}</span>
        </div>
        <span class="almanac-fortune-badge">${fortune}</span>
      </div>
      <div class="almanac-grid">
        <div class="stu-section-box">
          <div class="fw-600" style="color:#16a34a;">✅ 今日宜</div>
          <div>· ${g1}</div>
          <div>· ${g2}</div>
        </div>
        <div class="stu-section-box">
          <div class="fw-600" style="color:#ef4444;">🚫 今日忌</div>
          <div>· ${b1}</div>
          <div>· ${b2}</div>
        </div>
      </div>
      <div class="text-xs" style="padding:8px 10px; border-radius:8px; background:var(--surface); border:1px solid var(--border); text-align:center;">
        「${line}」
      </div>
    `;
  }

  /* ==================== 6. 🍜 今天吃什么转盘 ==================== */
  const LS_FOOD_LIST = 'omnidesk_food_wheel_v1';
  const DEFAULT_FOODS = ['黄焖鸡米饭', '兰州牛肉面', '轻食鸡胸沙拉', '川味麻辣烫', '日式肥牛盖饭', '猪脚饭', '汉堡炸鸡', '现炒盖浇饭'];
  const WHEEL_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#06b6d4', '#f97316', '#6366f1'];

  const wheelState = {
    items: (() => {
      try {
        const arr = JSON.parse(localStorage.getItem(LS_FOOD_LIST) || 'null');
        return Array.isArray(arr) && arr.length >= 2 ? arr : [...DEFAULT_FOODS];
      } catch (_) {
        return [...DEFAULT_FOODS];
      }
    })(),
    angle: 0,
    spinning: false
  };

  function saveFoodItems() {
    try { localStorage.setItem(LS_FOOD_LIST, JSON.stringify(wheelState.items)); } catch (_) {}
  }

  function drawFoodWheel() {
    const canvas = $('#food-wheel-canvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const cx = canvas.width / 2;
    const cy = canvas.height / 2;
    const r = cx - 8;
    const items = wheelState.items;
    const n = items.length;
    const arc = (Math.PI * 2) / n;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(wheelState.angle);

    for (let i = 0; i < n; i++) {
      const start = i * arc;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, r, start, start + arc);
      ctx.closePath();
      ctx.fillStyle = WHEEL_COLORS[i % WHEEL_COLORS.length];
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.45)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.save();
      ctx.rotate(start + arc / 2);
      ctx.textAlign = 'right';
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 12px sans-serif';
      ctx.fillText(String(items[i]).slice(0, 7), r - 12, 4);
      ctx.restore();
    }

    ctx.beginPath();
    ctx.arc(0, 0, 20, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.fillStyle = '#1e293b';
    ctx.font = 'bold 11px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('吃啥', 0, 4);
    ctx.restore();
  }

  function renderFoodTags() {
    const box = $('#food-tags-list');
    if (!box) return;
    box.innerHTML = wheelState.items.map((name, idx) => `
      <span class="tr-phrase-chip">
        <span>${escapeHtml(name)}</span>
        <button type="button" class="btn btn-outline btn-xs" style="padding:0 4px; font-size:10px; border:none;" data-food-del="${idx}" title="移除">✕</button>
      </span>
    `).join('');
  }

  function spinFoodWheel() {
    if (wheelState.spinning || wheelState.items.length < 2) return;
    wheelState.spinning = true;
    const btn = $('#btn-wheel-spin');
    if (btn) btn.disabled = true;

    const startAngle = wheelState.angle;
    const extraTurns = (5 + Math.random() * 4) * Math.PI * 2;
    const duration = 3200;
    const t0 = performance.now();

    const step = (now) => {
      const p = Math.min(1, (now - t0) / duration);
      const easeOut = 1 - Math.pow(1 - p, 3);
      wheelState.angle = startAngle + extraTurns * easeOut;
      drawFoodWheel();
      if (p < 1) {
        requestAnimationFrame(step);
      } else {
        wheelState.spinning = false;
        if (btn) btn.disabled = false;
        // 指针位于正上方 (-Math.PI / 2)
        const n = wheelState.items.length;
        const arc = (Math.PI * 2) / n;
        const norm = (((-Math.PI / 2 - wheelState.angle) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
        const picked = wheelState.items[Math.floor(norm / arc) % n];
        if ($('#food-wheel-result')) {
          $('#food-wheel-result').textContent = `🎉 命运之选：就吃「${picked}」！`;
        }
      }
    };
    requestAnimationFrame(step);
  }

  /* ==================== 弹窗总控与事件绑定 ==================== */
  let almanacOffset = 0;

  function switchLoungeTab(tab) {
    $$('.lounge-tab-btn').forEach((b) => { b.dataset.active = String(b.dataset.loungeTab === tab); });
    ['game2048', 'turtle', 'almanac', 'wheel'].forEach((k) => {
      $(`#lounge-panel-${k}`)?.classList.toggle('hidden', k !== tab);
    });
    if (tab === 'wheel') drawFoodWheel();
    if (tab === 'almanac') renderAlmanac(almanacOffset);
  }

  function openLoungeModal(initialTab = 'game2048') {
    $('#fun-lounge-modal')?.classList.remove('hidden');
    switchLoungeTab(initialTab);
  }

  function closeLoungeModal() {
    $('#fun-lounge-modal')?.classList.add('hidden');
  }

  function bindLoungeEvents() {
    $('#btn-lounge-open')?.addEventListener('click', () => openLoungeModal('game2048'));
    $('#btn-home-fortune')?.addEventListener('click', () => openLoungeModal('almanac'));
    $('#btn-close-lounge-modal')?.addEventListener('click', closeLoungeModal);
    $('#fun-lounge-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'fun-lounge-modal') closeLoungeModal();
    });

    $$('.lounge-tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchLoungeTab(btn.dataset.loungeTab));
    });

    // 2048 按钮与键盘
    $('#btn-g2048-reset')?.addEventListener('click', reset2048);
    $('#btn-g2048-undo')?.addEventListener('click', () => {
      if (!g2048.prevBoard) return;
      g2048.board = [...g2048.prevBoard];
      g2048.score = g2048.prevScore;
      g2048.prevBoard = null;
      render2048();
    });

    document.addEventListener('keydown', (e) => {
      if (e.altKey && (e.key === 'g' || e.key === 'G')) {
        e.preventDefault();
        const modal = $('#fun-lounge-modal');
        if (modal?.classList.contains('hidden')) openLoungeModal('game2048');
        else closeLoungeModal();
        return;
      }
      const modal = $('#fun-lounge-modal');
      if (!modal || modal.classList.contains('hidden')) return;
      if (e.key === 'Escape') {
        closeLoungeModal();
        return;
      }
      if (!$('#lounge-panel-game2048')?.classList.contains('hidden')) {
        const tag = (document.activeElement?.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea') return;
        const map = { ArrowLeft: 'left', a: 'left', A: 'left', ArrowRight: 'right', d: 'right', D: 'right', ArrowUp: 'up', w: 'up', W: 'up', ArrowDown: 'down', s: 'down', S: 'down' };
        if (map[e.key]) {
          e.preventDefault();
          move2048(map[e.key]);
        }
      }
    });

    // 海龟汤事件
    $('#btn-turtle-new')?.addEventListener('click', startNewTurtleSoup);
    $('#btn-turtle-hint')?.addEventListener('click', () => {
      if (!turtleState.active?.hint) return;
      turtleState.logs.push({ role: 'ai', verdict: '💡 方向提示', text: turtleState.active.hint });
      renderTurtleLogs();
    });
    $('#btn-turtle-reveal')?.addEventListener('click', () => {
      if (!turtleState.active?.bottom) return;
      turtleState.logs.push({ role: 'ai', verdict: '🔓 完整汤底', text: turtleState.active.bottom });
      renderTurtleLogs();
    });
    $('#turtle-ask-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const inp = $('#turtle-ask-input');
      const q = (inp?.value || '').trim();
      if (!q) return;
      inp.value = '';
      askTurtleSoup(q);
    });

    // 老黄历再摇一签
    $('#btn-almanac-reroll')?.addEventListener('click', () => {
      almanacOffset++;
      renderAlmanac(almanacOffset);
    });

    // 美食转盘事件
    $('#btn-wheel-spin')?.addEventListener('click', spinFoodWheel);
    $('#food-add-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const inp = $('#food-add-input');
      const val = (inp?.value || '').trim();
      if (!val) return;
      if (wheelState.items.includes(val)) { toast('已在候选清单中', 'warning'); return; }
      wheelState.items.push(val);
      inp.value = '';
      saveFoodItems();
      renderFoodTags();
      drawFoodWheel();
    });
    $('#food-tags-list')?.addEventListener('click', (e) => {
      const del = e.target.closest('button[data-food-del]');
      if (!del) return;
      if (wheelState.items.length <= 2) { toast('至少保留 2 个候选项才能转动转盘', 'warning'); return; }
      wheelState.items.splice(Number(del.dataset.foodDel), 1);
      saveFoodItems();
      renderFoodTags();
      drawFoodWheel();
    });
  }

  initAmbientUI();
  initPetUI();
  reset2048();
  renderTurtleLogs();
  renderAlmanac(0);
  renderFoodTags();
  drawFoodWheel();
  bindLoungeEvents();
})();
