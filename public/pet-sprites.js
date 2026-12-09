/**
 * OmniDesk 陪伴小宠统一精绘矢量图库（Q 版插画风 + 渐变光影 + 分层动效）
 * - 为侧边栏小宠卡片、选宠弹窗预览、底部放风巡游组件提供唯一视觉真相源；
 * - 每次渲染自动注入独立 SVG 渐变 ID 前缀，避免同页多实例渲染时 <defs> ID 冲突。
 */
(function initOmniPetSprites(global) {
  'use strict';

  let uidSeed = 0;

  const PET_META = {
    cat: {
      icon: '🐱',
      label: '赛博小猫',
      tagline: '高冷傲娇 · 护肝毒舌',
      defaultName: '小墨',
      accent: '#38bdf8',
      glow: 'rgba(56, 189, 248, 0.28)',
      alertPrefix: '🐱 喵！AI 助手让我传话：',
      doneText: '喵~ 消息都收好啦，专心做事吧！',
      levels: [
        { min: 0,   lv: 1, title: '见习小猫' },
        { min: 80,  lv: 2, title: '熬夜实习生' },
        { min: 220, lv: 3, title: '全栈橘猫' },
        { min: 450, lv: 4, title: '架构师喵' },
        { min: 800, lv: 5, title: '首席摸鱼官' }
      ],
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
      label: '赛博小柴犬',
      tagline: '热情治愈 · 摇尾打气',
      defaultName: '阿柴',
      accent: '#f59e0b',
      glow: 'rgba(245, 158, 11, 0.28)',
      alertPrefix: '🐶 汪！AI 助手让我传话：',
      doneText: '汪！消息都看完啦，继续加油哦~',
      levels: [
        { min: 0,   lv: 1, title: '见习小柴' },
        { min: 80,  lv: 2, title: '摇尾实习生' },
        { min: 220, lv: 3, title: '护肝柴犬' },
        { min: 450, lv: 4, title: '架构汪' },
        { min: 800, lv: 5, title: '首席汪汪官' }
      ],
      quotes: [
        '汪！主人今天状态超棒，摇尾巴为你打气！',
        '坐太久啦汪！快起来活动一下肩膀、喝口温水~',
        '完成一个番茄钟我就给你叼来一根大骨头 🦴',
        '汪汪！去学习中心拉片一张摄影大片吧，超好看的！',
        '遇到难解的 Bug 别急，摸摸阿柴的头马上就有灵感！',
        '光影最好的时候，记得抬头看看窗外呀汪~'
      ]
    },
    pikachu: {
      icon: '⚡',
      label: '皮卡丘',
      tagline: '十万伏特 · 元气满格',
      defaultName: '皮卡丘',
      accent: '#eab308',
      glow: 'rgba(250, 204, 21, 0.34)',
      alertPrefix: '⚡ 皮卡皮！AI 助手让我传话：',
      doneText: '皮卡~ 消息都收好啦，十万伏特为你充能！',
      levels: [
        { min: 0,   lv: 1, title: '元气皮丘' },
        { min: 80,  lv: 2, title: '电击小皮卡' },
        { min: 220, lv: 3, title: '十万伏特搭档' },
        { min: 450, lv: 4, title: '雷电架构师' },
        { min: 800, lv: 5, title: '究极雷丘王' }
      ],
      quotes: [
        '皮卡皮卡！精力满格，十万伏特帮你劈掉所有 Bug ⚡',
        '皮卡~ 专注 25 分钟番茄钟，一起进化变强吧！',
        '电量低的时候记得喝口水、伸个懒腰再继续冲刺皮卡！',
        '刚才给你发了一道静电提醒：记得保存代码呀 ⚡',
        '皮卡丘永远在侧边栏陪着你，今天也要元气满满！'
      ]
    },
    eevee: {
      icon: '🦊',
      label: '伊布',
      tagline: '软萌治愈 · 无限进化',
      defaultName: '小伊布',
      accent: '#d97706',
      glow: 'rgba(217, 119, 6, 0.28)',
      alertPrefix: '🦊 布伊！AI 助手让我传话：',
      doneText: '布伊~ 消息都记好啦，接下来想进化成什么方向呢？',
      levels: [
        { min: 0,   lv: 1, title: '软萌伊布' },
        { min: 80,  lv: 2, title: '好奇探索者' },
        { min: 220, lv: 3, title: '太阳伊布' },
        { min: 450, lv: 4, title: '月亮架构布' },
        { min: 800, lv: 5, title: '仙子进化王' }
      ],
      quotes: [
        '布伊~ 拥有无限进化可能的你，今天也会超棒的！',
        '蓬松大围脖借你靠一会儿，写完这段代码就休息下吧 🦊',
        '去学习中心打卡一个知识点，伊布的进化能量又涨啦~',
        '布伊布伊！保持好奇心，任何复杂系统都能拆解明白！',
        '温柔是最强大的力量，慢慢来，别着急哦~'
      ]
    },
    gengar: {
      icon: '👻',
      label: '耿鬼',
      tagline: '暗影毒舌 · 吞噬 Bug',
      defaultName: '耿鬼',
      accent: '#a855f7',
      glow: 'rgba(168, 85, 247, 0.34)',
      alertPrefix: '👻 桀桀！AI 助手让我传话：',
      doneText: '桀桀~ 消息全吞掉啦，继续去捉 Bug 吧！',
      levels: [
        { min: 0,   lv: 1, title: '顽皮鬼斯' },
        { min: 80,  lv: 2, title: '暗影鬼斯通' },
        { min: 220, lv: 3, title: '夜班耿鬼' },
        { min: 450, lv: 4, title: '影子球大师' },
        { min: 800, lv: 5, title: '超级极巨耿鬼' }
      ],
      quotes: [
        '桀桀桀~ 刚才有个隐藏极深的边界 Bug，已经被我一记暗影球带走！',
        '别熬太晚，不然耿鬼就要把你的咖啡藏进影子里啦 👻',
        '线上零报错的感觉，比吞掉十个噩梦还爽！',
        '摸摸头？小心我顺手偷走你的焦虑值，留给你全是好心情~',
        '高并发架构就像暗影分身，关键时刻稳得一批！'
      ]
    },
    snorlax: {
      icon: '😴',
      label: '卡比兽',
      tagline: '养生摸鱼 · 稳如泰山',
      defaultName: '卡比兽',
      accent: '#14b8a6',
      glow: 'rgba(20, 184, 166, 0.28)',
      alertPrefix: '😴 呼噜… AI 助手让我传话：',
      doneText: '呼噜~ 看完就放心啦，记得按时吃饭和午休哦~',
      levels: [
        { min: 0,   lv: 1, title: '贪睡小卡比' },
        { min: 80,  lv: 2, title: '干饭练习生' },
        { min: 220, lv: 3, title: '养生卡比兽' },
        { min: 450, lv: 4, title: '稳如泰山兽' },
        { min: 800, lv: 5, title: '极巨摸鱼宗师' }
      ],
      quotes: [
        '呼噜~ 劳逸结合才能跑得更远，工作 1 小时记得起来活动 5 分钟！',
        '中午吃什么？点 Alt + G 转一下美食转盘吧，卡比兽先流口水了 🍱',
        '系统稳如卡比兽，睡一觉起来依然 99.99% 可用！',
        '别给自己太大压力，慢慢来反而最快 😴',
        '完成一个番茄钟就奖励自己一杯好喝的吧~'
      ]
    }
  };

  function renderCatSvg(p, size) {
    return `<svg class="omni-pet-svg pet-species-cat" viewBox="0 0 100 100" width="${size}" height="${size}" aria-hidden="true">
      <defs>
        <radialGradient id="${p}fur" cx="42%" cy="32%" r="68%">
          <stop offset="0%" stop-color="#475569"/>
          <stop offset="55%" stop-color="#1e293b"/>
          <stop offset="100%" stop-color="#0f172a"/>
        </radialGradient>
        <radialGradient id="${p}eye" cx="40%" cy="35%" r="65%">
          <stop offset="0%" stop-color="#bae6fd"/>
          <stop offset="45%" stop-color="#38bdf8"/>
          <stop offset="100%" stop-color="#0284c7"/>
        </radialGradient>
        <linearGradient id="${p}ear" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="#fda4af"/>
          <stop offset="100%" stop-color="#fb7185"/>
        </linearGradient>
        <linearGradient id="${p}collar" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="#38bdf8"/>
          <stop offset="100%" stop-color="#818cf8"/>
        </linearGradient>
        <radialGradient id="${p}bell" cx="35%" cy="30%" r="65%">
          <stop offset="0%" stop-color="#fef08a"/>
          <stop offset="60%" stop-color="#facc15"/>
          <stop offset="100%" stop-color="#ca8a04"/>
        </radialGradient>
      </defs>
      <ellipse class="pet-shadow" cx="50" cy="89" rx="26" ry="5.5" fill="rgba(15,23,42,0.22)"/>
      <g class="pet-rig">
        <!-- 卷曲摇摆猫尾 -->
        <path class="pet-tail" d="M72 75 C87 72, 92 54, 83 44 C79 40, 74 44, 78 49" fill="none" stroke="#1e293b" stroke-width="6.5" stroke-linecap="round"/>
        <path class="pet-tail" d="M72 75 C87 72, 92 54, 83 44" fill="none" stroke="#475569" stroke-width="1.8" stroke-linecap="round" opacity="0.5"/>
        <!-- 软萌小身体 -->
        <ellipse cx="50" cy="73" rx="20" ry="15" fill="url(#${p}fur)"/>
        <ellipse cx="50" cy="75" rx="11" ry="9" fill="#334155" opacity="0.7"/>
        <!-- 小爪爪 -->
        <ellipse cx="39" cy="84" rx="6" ry="4" fill="#334155"/>
        <ellipse cx="61" cy="84" rx="6" ry="4" fill="#334155"/>
        <circle cx="39" cy="84.5" r="1.6" fill="#fda4af" opacity="0.7"/>
        <circle cx="61" cy="84.5" r="1.6" fill="#fda4af" opacity="0.7"/>
        <!-- 赛博蓝紫项圈与金铃铛 -->
        <path d="M35 64 Q50 71 65 64" fill="none" stroke="url(#${p}collar)" stroke-width="4" stroke-linecap="round"/>
        <circle cx="50" cy="70" r="4.2" fill="url(#${p}bell)" stroke="#a16207" stroke-width="0.8"/>
        <circle cx="48.8" cy="68.8" r="1.1" fill="#ffffff" opacity="0.8"/>
        <!-- 头部与耳朵 -->
        <g class="pet-head">
          <path class="pet-ear-l" d="M25 40 C20 22, 23 12, 31 15 C37 18, 41 25, 42 30 Z" fill="url(#${p}fur)"/>
          <path class="pet-ear-l" d="M27 36 C25 25, 26 19, 31 20 C35 22, 37 26, 38 29 Z" fill="url(#${p}ear)" opacity="0.85"/>
          <path class="pet-ear-r" d="M75 40 C80 22, 77 12, 69 15 C63 18, 59 25, 58 30 Z" fill="url(#${p}fur)"/>
          <path class="pet-ear-r" d="M73 36 C75 25, 74 19, 69 20 C65 22, 63 26, 62 29 Z" fill="url(#${p}ear)" opacity="0.85"/>
          <ellipse cx="50" cy="46" rx="28" ry="23" fill="url(#${p}fur)"/>
          <!-- 额头高光与小猫三道纹 -->
          <ellipse cx="42" cy="30" rx="11" ry="4.5" fill="#94a3b8" opacity="0.16" transform="rotate(-10 42 30)"/>
          <path d="M46 26 L46 31 M50 25 L50 32 M54 26 L54 31" stroke="#64748b" stroke-width="1.8" stroke-linecap="round" opacity="0.55"/>
          <!-- 晶亮赛博青蓝大眼 -->
          <g class="pet-eye">
            <ellipse cx="38" cy="46" rx="5.5" ry="6.2" fill="url(#${p}eye)"/>
            <ellipse cx="38" cy="46.5" rx="2.6" ry="3.4" fill="#0f172a"/>
            <circle cx="36.2" cy="43.5" r="2.1" fill="#ffffff"/>
            <circle cx="40.3" cy="48.5" r="1" fill="#e0f2fe"/>
            <ellipse cx="62" cy="46" rx="5.5" ry="6.2" fill="url(#${p}eye)"/>
            <ellipse cx="62" cy="46.5" rx="2.6" ry="3.4" fill="#0f172a"/>
            <circle cx="60.2" cy="43.5" r="2.1" fill="#ffffff"/>
            <circle cx="64.3" cy="48.5" r="1" fill="#e0f2fe"/>
          </g>
          <!-- 腮红、小鼻与猫嘴 -->
          <ellipse cx="29" cy="53" rx="4.6" ry="2.6" fill="#fb7185" opacity="0.5"/>
          <ellipse cx="71" cy="53" rx="4.6" ry="2.6" fill="#fb7185" opacity="0.5"/>
          <polygon points="48,52 52,52 50,54.5" fill="#fda4af"/>
          <path d="M45 55.8 Q47.5 58.6 50 55.5 Q52.5 58.6 55 55.8" fill="none" stroke="#cbd5e1" stroke-width="1.8" stroke-linecap="round"/>
          <!-- 俏皮小胡须 -->
          <path d="M24 50 L16 49 M24 54 L17 55.5 M76 50 L84 49 M76 54 L83 55.5" stroke="#64748b" stroke-width="1.3" stroke-linecap="round" opacity="0.7"/>
        </g>
      </g>
    </svg>`;
  }

  function renderDogSvg(p, size) {
    return `<svg class="omni-pet-svg pet-species-dog" viewBox="0 0 100 100" width="${size}" height="${size}" aria-hidden="true">
      <defs>
        <radialGradient id="${p}fur" cx="42%" cy="30%" r="70%">
          <stop offset="0%" stop-color="#fcd34d"/>
          <stop offset="55%" stop-color="#f59e0b"/>
          <stop offset="100%" stop-color="#d97706"/>
        </radialGradient>
        <radialGradient id="${p}cream" cx="50%" cy="40%" r="65%">
          <stop offset="0%" stop-color="#fffbeb"/>
          <stop offset="100%" stop-color="#fde68a"/>
        </radialGradient>
        <linearGradient id="${p}scarf" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="#ef4444"/>
          <stop offset="100%" stop-color="#f97316"/>
        </linearGradient>
      </defs>
      <ellipse class="pet-shadow" cx="50" cy="89" rx="26" ry="5.5" fill="rgba(180,83,9,0.2)"/>
      <g class="pet-rig">
        <!-- 蓬松卷柴尾 -->
        <path class="pet-tail" d="M71 74 C86 70, 88 53, 77 50 C71 48, 70 56, 75 59" fill="none" stroke="#d97706" stroke-width="7.5" stroke-linecap="round"/>
        <path class="pet-tail" d="M72 73 C84 69, 86 55, 78 52" fill="none" stroke="#fef3c7" stroke-width="2.5" stroke-linecap="round" opacity="0.8"/>
        <!-- 圆润身体与奶油肚肚 -->
        <ellipse cx="50" cy="74" rx="21" ry="15" fill="url(#${p}fur)"/>
        <ellipse cx="50" cy="76" rx="13" ry="10.5" fill="url(#${p}cream)"/>
        <!-- 奶油小爪 -->
        <ellipse cx="38" cy="84.5" rx="6" ry="4" fill="#fffbeb" stroke="#f59e0b" stroke-width="1"/>
        <ellipse cx="62" cy="84.5" rx="6" ry="4" fill="#fffbeb" stroke="#f59e0b" stroke-width="1"/>
        <!-- 元气小红领巾 -->
        <path d="M33 63 Q50 71 67 63 L64 68 Q50 76 36 68 Z" fill="url(#${p}scarf)"/>
        <polygon points="46,70 54,70 50,79" fill="#ef4444"/>
        <!-- 头部 -->
        <g class="pet-head">
          <path class="pet-ear-l" d="M24 39 C19 20, 23 11, 32 16 C38 19, 41 25, 42 30 Z" fill="#d97706"/>
          <path class="pet-ear-l" d="M26 35 C24 24, 26 18, 31 20 C35 22, 37 26, 38 29 Z" fill="#fef3c7"/>
          <path class="pet-ear-r" d="M76 39 C81 20, 77 11, 68 16 C62 19, 59 25, 58 30 Z" fill="#d97706"/>
          <path class="pet-ear-r" d="M74 35 C76 24, 74 18, 69 20 C65 22, 63 26, 62 29 Z" fill="#fef3c7"/>
          <ellipse cx="50" cy="46" rx="28" ry="23" fill="url(#${p}fur)"/>
          <!-- 柴犬标志性奶油脸颊 -->
          <path d="M24 50 C24 41, 36 41, 50 45 C64 41, 76 41, 76 50 C76 62, 65 68, 50 68 C35 68, 24 62, 24 50 Z" fill="url(#${p}cream)"/>
          <!-- 柴犬灵魂豆豆眉 -->
          <ellipse cx="38" cy="36" rx="3.4" ry="2.2" fill="#fffbeb" transform="rotate(-12 38 36)"/>
          <ellipse cx="62" cy="36" rx="3.4" ry="2.2" fill="#fffbeb" transform="rotate(12 62 36)"/>
          <!-- 水润黑亮大眼 -->
          <g class="pet-eye">
            <circle cx="38" cy="45" r="4.8" fill="#1e293b"/>
            <circle cx="36.4" cy="43.2" r="1.9" fill="#ffffff"/>
            <circle cx="39.8" cy="46.8" r="0.9" fill="#ffffff" opacity="0.8"/>
            <circle cx="62" cy="45" r="4.8" fill="#1e293b"/>
            <circle cx="60.4" cy="43.2" r="1.9" fill="#ffffff"/>
            <circle cx="63.8" cy="46.8" r="0.9" fill="#ffffff" opacity="0.8"/>
          </g>
          <!-- 腮红、黑鼻与开心小舌头 -->
          <ellipse cx="29" cy="52" rx="4.5" ry="2.5" fill="#fb7185" opacity="0.45"/>
          <ellipse cx="71" cy="52" rx="4.5" ry="2.5" fill="#fb7185" opacity="0.45"/>
          <ellipse cx="50" cy="51.5" rx="4.2" ry="3" fill="#1e293b"/>
          <ellipse cx="49" cy="50.5" rx="1.4" ry="0.8" fill="#ffffff" opacity="0.45"/>
          <ellipse cx="50" cy="59.5" rx="3.8" ry="4.5" fill="#fb7185"/>
          <path d="M44 55.5 Q47 59 50 55.5 Q53 59 56 55.5" fill="none" stroke="#1e293b" stroke-width="2" stroke-linecap="round"/>
        </g>
      </g>
    </svg>`;
  }

  function renderPikachuSvg(p, size) {
    return `<svg class="omni-pet-svg pet-species-pikachu" viewBox="0 0 100 100" width="${size}" height="${size}" aria-hidden="true">
      <defs>
        <radialGradient id="${p}body" cx="40%" cy="30%" r="72%">
          <stop offset="0%" stop-color="#fef08a"/>
          <stop offset="55%" stop-color="#facc15"/>
          <stop offset="100%" stop-color="#eab308"/>
        </radialGradient>
        <radialGradient id="${p}cheek" cx="40%" cy="35%" r="65%">
          <stop offset="0%" stop-color="#fca5a5"/>
          <stop offset="50%" stop-color="#ef4444"/>
          <stop offset="100%" stop-color="#dc2626"/>
        </radialGradient>
      </defs>
      <ellipse class="pet-shadow" cx="50" cy="89" rx="25" ry="5.5" fill="rgba(202,138,4,0.22)"/>
      <g class="pet-rig">
        <!-- 闪电折线尾 -->
        <g class="pet-tail">
          <path d="M68 74 L77 65 L73 63 L85 50 L79 48 L91 33" fill="none" stroke="#eab308" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>
          <path d="M68 74 L74 68" fill="none" stroke="#92400e" stroke-width="6" stroke-linecap="round"/>
          <path d="M77 65 L85 50 L91 33" fill="none" stroke="#fef08a" stroke-width="2" stroke-linecap="round" opacity="0.75"/>
        </g>
        <!-- 小身体与爪爪 -->
        <ellipse cx="50" cy="74" rx="19" ry="14.5" fill="url(#${p}body)"/>
        <ellipse cx="40" cy="74" rx="4.5" ry="6.5" fill="#facc15" stroke="#ca8a04" stroke-width="0.9" transform="rotate(18 40 74)"/>
        <ellipse cx="60" cy="74" rx="4.5" ry="6.5" fill="#facc15" stroke="#ca8a04" stroke-width="0.9" transform="rotate(-18 60 74)"/>
        <ellipse cx="41" cy="86" rx="5.5" ry="3.2" fill="#eab308"/>
        <ellipse cx="59" cy="86" rx="5.5" ry="3.2" fill="#eab308"/>
        <!-- 头部 -->
        <g class="pet-head">
          <!-- 左长耳与黑耳尖 -->
          <path class="pet-ear-l" d="M31 35 C22 20, 14 9, 17 7 C21 5, 31 14, 39 27 Z" fill="url(#${p}body)"/>
          <path class="pet-ear-l" d="M22 20 C17 13, 15 8, 17 7 C19 6, 24 10, 28 15 Z" fill="#1e293b"/>
          <!-- 右长耳与黑耳尖 -->
          <path class="pet-ear-r" d="M69 35 C78 20, 86 9, 83 7 C79 5, 69 14, 61 27 Z" fill="url(#${p}body)"/>
          <path class="pet-ear-r" d="M78 20 C83 13, 85 8, 83 7 C81 6, 76 10, 72 15 Z" fill="#1e293b"/>
          <!-- 圆滚滚脑袋 -->
          <ellipse cx="50" cy="47" rx="27" ry="22.5" fill="url(#${p}body)"/>
          <ellipse cx="42" cy="31" rx="10" ry="4" fill="#ffffff" opacity="0.35" transform="rotate(-12 42 31)"/>
          <!-- 闪亮大眼 -->
          <g class="pet-eye">
            <circle cx="38" cy="45" r="5" fill="#1e293b"/>
            <circle cx="36.4" cy="43" r="2" fill="#ffffff"/>
            <circle cx="39.8" cy="47" r="0.9" fill="#ffffff" opacity="0.75"/>
            <circle cx="62" cy="45" r="5" fill="#1e293b"/>
            <circle cx="60.4" cy="43" r="2" fill="#ffffff"/>
            <circle cx="63.8" cy="47" r="0.9" fill="#ffffff" opacity="0.75"/>
          </g>
          <!-- 标志性红电囊腮红 -->
          <circle cx="28.5" cy="54" r="5.5" fill="url(#${p}cheek)"/>
          <circle cx="71.5" cy="54" r="5.5" fill="url(#${p}cheek)"/>
          <!-- 小巧鼻嘴 -->
          <polygon points="48.4,50.5 51.6,50.5 50,52.5" fill="#1e293b"/>
          <path d="M44 55.2 Q47 58.2 50 55.2 Q53 58.2 56 55.2" fill="none" stroke="#1e293b" stroke-width="1.9" stroke-linecap="round"/>
        </g>
        <!-- 电光星芒 -->
        <path class="pet-spark" d="M16 44 L18 48 L22 49 L18 50 L16 54 L14 50 L10 49 L14 48 Z" fill="#fef08a"/>
      </g>
    </svg>`;
  }

  function renderEeveeSvg(p, size) {
    return `<svg class="omni-pet-svg pet-species-eevee" viewBox="0 0 100 100" width="${size}" height="${size}" aria-hidden="true">
      <defs>
        <radialGradient id="${p}fur" cx="42%" cy="32%" r="70%">
          <stop offset="0%" stop-color="#e09f5a"/>
          <stop offset="55%" stop-color="#c26a28"/>
          <stop offset="100%" stop-color="#92400e"/>
        </radialGradient>
        <radialGradient id="${p}mane" cx="50%" cy="35%" r="65%">
          <stop offset="0%" stop-color="#fffbeb"/>
          <stop offset="70%" stop-color="#fef3c7"/>
          <stop offset="100%" stop-color="#fde68a"/>
        </radialGradient>
        <radialGradient id="${p}eye" cx="40%" cy="35%" r="65%">
          <stop offset="0%" stop-color="#78350f"/>
          <stop offset="55%" stop-color="#451a03"/>
          <stop offset="100%" stop-color="#1c0a00"/>
        </radialGradient>
      </defs>
      <ellipse class="pet-shadow" cx="50" cy="89" rx="26" ry="5.5" fill="rgba(146,64,14,0.2)"/>
      <g class="pet-rig">
        <!-- 蓬松奶油尾尖大尾巴 -->
        <g class="pet-tail">
          <path d="M68 76 C84 72, 92 56, 86 43 C81 36, 73 43, 73 53 C72 60, 67 66, 65 70 Z" fill="url(#${p}fur)"/>
          <path d="M86 43 C89 48, 88 55, 83 59 C81 54, 79 51, 76 50 C78 44, 82 39, 86 43 Z" fill="url(#${p}mane)"/>
        </g>
        <!-- 小身体与小爪 -->
        <ellipse cx="50" cy="76" rx="18" ry="12.5" fill="url(#${p}fur)"/>
        <ellipse cx="40" cy="85" rx="5.5" ry="3.6" fill="#a85520"/>
        <ellipse cx="60" cy="85" rx="5.5" ry="3.6" fill="#a85520"/>
        <!-- 标志性毛茸茸大围脖 -->
        <path d="M26 63 C22 72, 30 78, 38 75 C42 81, 58 81, 62 75 C70 78, 78 72, 74 63 C66 57, 34 57, 26 63 Z" fill="url(#${p}mane)"/>
        <!-- 头部 -->
        <g class="pet-head">
          <!-- 长兔耳 -->
          <path class="pet-ear-l" d="M31 36 C19 20, 14 7, 23 6 C32 6, 39 18, 41 30 Z" fill="url(#${p}fur)"/>
          <path class="pet-ear-l" d="M31 32 C23 20, 20 12, 24 11 C29 11, 34 19, 36 28 Z" fill="#6d2e12"/>
          <path class="pet-ear-r" d="M69 36 C81 20, 86 7, 77 6 C68 6, 61 18, 59 30 Z" fill="url(#${p}fur)"/>
          <path class="pet-ear-r" d="M69 32 C77 20, 80 12, 76 11 C71 11, 66 19, 64 28 Z" fill="#6d2e12"/>
          <!-- 额头软萌绒毛刘海 -->
          <ellipse cx="50" cy="46" rx="25" ry="21" fill="url(#${p}fur)"/>
          <path d="M44 26 Q49 20 53 26 Q56 22 57 28" fill="none" stroke="#c26a28" stroke-width="3.2" stroke-linecap="round"/>
          <!-- 温润琥珀大眼 -->
          <g class="pet-eye">
            <ellipse cx="39" cy="46" rx="5" ry="5.8" fill="url(#${p}eye)"/>
            <circle cx="37.3" cy="43.6" r="2" fill="#ffffff"/>
            <circle cx="40.8" cy="48.2" r="1" fill="#fde68a"/>
            <ellipse cx="61" cy="46" rx="5" ry="5.8" fill="url(#${p}eye)"/>
            <circle cx="59.3" cy="43.6" r="2" fill="#ffffff"/>
            <circle cx="62.8" cy="48.2" r="1" fill="#fde68a"/>
          </g>
          <!-- 腮红与温柔微笑 -->
          <ellipse cx="30" cy="53" rx="4.2" ry="2.4" fill="#fb7185" opacity="0.48"/>
          <ellipse cx="70" cy="53" rx="4.2" ry="2.4" fill="#fb7185" opacity="0.48"/>
          <ellipse cx="50" cy="52" rx="2.6" ry="1.8" fill="#29150b"/>
          <path d="M45.5 55.8 Q50 59.2 54.5 55.8" fill="none" stroke="#29150b" stroke-width="1.8" stroke-linecap="round"/>
        </g>
      </g>
    </svg>`;
  }

  function renderGengarSvg(p, size) {
    return `<svg class="omni-pet-svg pet-species-gengar" viewBox="0 0 100 100" width="${size}" height="${size}" aria-hidden="true">
      <defs>
        <radialGradient id="${p}body" cx="42%" cy="30%" r="72%">
          <stop offset="0%" stop-color="#a78bfa"/>
          <stop offset="50%" stop-color="#7c3aed"/>
          <stop offset="100%" stop-color="#4c1d95"/>
        </radialGradient>
        <radialGradient id="${p}aura" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="#c084fc" stop-opacity="0.45"/>
          <stop offset="100%" stop-color="#7c3aed" stop-opacity="0"/>
        </radialGradient>
        <linearGradient id="${p}eye" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#fda4af"/>
          <stop offset="45%" stop-color="#ef4444"/>
          <stop offset="100%" stop-color="#991b1b"/>
        </linearGradient>
      </defs>
      <!-- 暗影光晕底座 -->
      <ellipse class="pet-shadow" cx="50" cy="89" rx="28" ry="6" fill="rgba(109,40,217,0.32)"/>
      <circle cx="50" cy="52" r="40" fill="url(#${p}aura)"/>
      <g class="pet-rig pet-float">
        <!-- 漂浮小鬼火 -->
        <circle class="pet-spark" cx="16" cy="36" r="3" fill="#c084fc" opacity="0.75"/>
        <circle class="pet-spark" cx="85" cy="40" r="2.4" fill="#e879f9" opacity="0.7"/>
        <!-- 尖耳与头顶刺 -->
        <polygon class="pet-ear-l" points="25,42 15,12 41,28" fill="url(#${p}body)"/>
        <polygon class="pet-ear-r" points="75,42 85,12 59,28" fill="url(#${p}body)"/>
        <polygon points="41,27 45,17 50,26 55,17 59,27" fill="#6d28d9"/>
        <!-- 经典圆胖暗影身躯与小短手脚 -->
        <ellipse cx="22" cy="58" rx="8" ry="6" fill="#6d28d9" transform="rotate(-25 22 58)"/>
        <ellipse cx="78" cy="58" rx="8" ry="6" fill="#6d28d9" transform="rotate(25 78 58)"/>
        <ellipse cx="36" cy="82" rx="7" ry="5.5" fill="#5b21b6"/>
        <ellipse cx="64" cy="82" rx="7" ry="5.5" fill="#5b21b6"/>
        <ellipse cx="50" cy="54" rx="30" ry="27" fill="url(#${p}body)"/>
        <ellipse cx="40" cy="35" rx="11" ry="4.5" fill="#ddd6fe" opacity="0.22" transform="rotate(-14 40 35)"/>
        <!-- 猩红坏笑三角眼 -->
        <g class="pet-eye">
          <path d="M28 44 L45 52 L31 55 Z" fill="url(#${p}eye)"/>
          <circle cx="37.5" cy="50.5" r="2" fill="#1e1b4b"/>
          <circle cx="36.5" cy="49.5" r="0.8" fill="#ffffff"/>
          <path d="M72 44 L55 52 L69 55 Z" fill="url(#${p}eye)"/>
          <circle cx="62.5" cy="50.5" r="2" fill="#1e1b4b"/>
          <circle cx="61.5" cy="49.5" r="0.8" fill="#ffffff"/>
        </g>
        <!-- 招牌洁白露齿大笑 -->
        <path d="M28 60 Q50 75 72 60 Q50 65.5 28 60 Z" fill="#f8fafc" stroke="#2e1065" stroke-width="1.6" stroke-linejoin="round"/>
        <line x1="37" y1="62" x2="37" y2="68.5" stroke="#2e1065" stroke-width="1.5"/>
        <line x1="45.5" y1="63.5" x2="45.5" y2="70.5" stroke="#2e1065" stroke-width="1.5"/>
        <line x1="54.5" y1="63.5" x2="54.5" y2="70.5" stroke="#2e1065" stroke-width="1.5"/>
        <line x1="63" y1="62" x2="63" y2="68.5" stroke="#2e1065" stroke-width="1.5"/>
      </g>
    </svg>`;
  }

  function renderSnorlaxSvg(p, size) {
    return `<svg class="omni-pet-svg pet-species-snorlax" viewBox="0 0 100 100" width="${size}" height="${size}" aria-hidden="true">
      <defs>
        <radialGradient id="${p}body" cx="42%" cy="28%" r="72%">
          <stop offset="0%" stop-color="#2dd4bf"/>
          <stop offset="50%" stop-color="#0f766e"/>
          <stop offset="100%" stop-color="#115e59"/>
        </radialGradient>
        <radialGradient id="${p}cream" cx="50%" cy="35%" r="65%">
          <stop offset="0%" stop-color="#fffbeb"/>
          <stop offset="70%" stop-color="#fef3c7"/>
          <stop offset="100%" stop-color="#fde68a"/>
        </radialGradient>
      </defs>
      <ellipse class="pet-shadow" cx="50" cy="89" rx="30" ry="5.5" fill="rgba(15,118,110,0.22)"/>
      <g class="pet-rig">
        <!-- 圆滚滚大肚腩与短手脚 -->
        <ellipse cx="22" cy="65" rx="9" ry="7" fill="#0f766e" transform="rotate(-25 22 65)"/>
        <ellipse cx="78" cy="65" rx="9" ry="7" fill="#0f766e" transform="rotate(25 78 65)"/>
        <ellipse cx="50" cy="69" rx="28" ry="20" fill="url(#${p}body)"/>
        <ellipse cx="50" cy="72" rx="21" ry="15" fill="url(#${p}cream)"/>
        <!-- 脚掌 -->
        <ellipse cx="33" cy="84" rx="7.5" ry="5.5" fill="#fef3c7" stroke="#0f766e" stroke-width="1.4"/>
        <ellipse cx="33" cy="84.5" rx="3.8" ry="2.6" fill="#d97706" opacity="0.55"/>
        <ellipse cx="67" cy="84" rx="7.5" ry="5.5" fill="#fef3c7" stroke="#0f766e" stroke-width="1.4"/>
        <ellipse cx="67" cy="84.5" rx="3.8" ry="2.6" fill="#d97706" opacity="0.55"/>
        <!-- 头部 -->
        <g class="pet-head">
          <polygon class="pet-ear-l" points="28,33 23,14 40,25" fill="#0f766e"/>
          <polygon class="pet-ear-r" points="72,33 77,14 60,25" fill="#0f766e"/>
          <ellipse cx="50" cy="42" rx="25" ry="20" fill="url(#${p}body)"/>
          <!-- 标志性奶油心形脸 -->
          <path d="M29 44 C29 33, 39 30, 50 35 C61 30, 71 33, 71 44 C71 55, 62 60, 50 60 C38 60, 29 55, 29 44 Z" fill="url(#${p}cream)"/>
          <!-- 治愈眯眯眼 -->
          <g class="pet-eye">
            <path d="M35 43 Q40 40 45 43" fill="none" stroke="#1e293b" stroke-width="2.5" stroke-linecap="round"/>
            <path d="M55 43 Q60 40 65 43" fill="none" stroke="#1e293b" stroke-width="2.5" stroke-linecap="round"/>
          </g>
          <!-- 腮红与两颗小虎牙 -->
          <ellipse cx="33" cy="48.5" rx="4" ry="2.3" fill="#fb7185" opacity="0.48"/>
          <ellipse cx="67" cy="48.5" rx="4" ry="2.3" fill="#fb7185" opacity="0.48"/>
          <path d="M41 51.5 Q50 56 59 51.5" fill="none" stroke="#1e293b" stroke-width="2.2" stroke-linecap="round"/>
          <polygon points="43,52 45,48.5 47,52.8" fill="#ffffff" stroke="#1e293b" stroke-width="0.7"/>
          <polygon points="53,52.8 55,48.5 57,52" fill="#ffffff" stroke="#1e293b" stroke-width="0.7"/>
        </g>
        <!-- 悠闲打盹 Z 字符 -->
        <text class="pet-spark" x="77" y="25" font-size="10" font-weight="700" fill="#14b8a6" opacity="0.8">z</text>
        <text class="pet-spark" x="84" y="18" font-size="12" font-weight="700" fill="#0d9488" opacity="0.65">Z</text>
      </g>
    </svg>`;
  }

  const RENDERERS = {
    cat: renderCatSvg,
    dog: renderDogSvg,
    pikachu: renderPikachuSvg,
    eevee: renderEeveeSvg,
    gengar: renderGengarSvg,
    snorlax: renderSnorlaxSvg
  };

  function getSpecies(species) {
    return PET_META[species] ? species : 'cat';
  }

  function getMeta(species) {
    return PET_META[getSpecies(species)];
  }

  function renderSvg(species, { size = 76, prefix = '' } = {}) {
    const key = getSpecies(species);
    const uid = prefix || `op_${key}_${++uidSeed}_`;
    return RENDERERS[key](uid, size);
  }

  global.OmniPetSprites = {
    META: PET_META,
    getSpecies,
    getMeta,
    renderSvg
  };
})(window);
