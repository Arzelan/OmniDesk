/**
 * OmniDesk 原生 HTML5 Canvas 2D 像素办公室渲染与交互模块（零外部游戏引擎依赖）
 * - 支持内嵌在 ai.html「像素办公室」Tab 与独立监控小窗 /pixel-office.html 双模式复用
 * - 实时消费 SharedWorker SSE 事件（agent.state / delegation.* / run.* / node.approval_required）
 * - 页面隐藏或切走 Tab 自动暂停 requestAnimationFrame，零后台 CPU 占用
 */

import { fetchJson, escapeHtml, showToast } from './api.js';
import { GRID_COLS, GRID_ROWS, ZONES, PixelOfficeSim } from './pixel-office-sim.js';

const TILE = 32;
const CANVAS_W = GRID_COLS * TILE; // 768
const CANVAS_H = GRID_ROWS * TILE; // 448

export function createPixelOfficeModule({
  canvasEl,
  statsEl,
  rosterEl,
  detailEl,
  onTalkToAgent = null
} = {}) {
  const sim = new PixelOfficeSim();
  let running = false;
  let rafId = 0;
  let lastFrameAt = 0;
  let selectedAgentId = '';
  let demoTimers = [];

  function clearDemoTimers() {
    demoTimers.forEach((t) => clearTimeout(t));
    demoTimers = [];
  }

  async function refreshFromServer() {
    try {
      const [agentsRes, activeRes] = await Promise.all([
        fetchJson('/api/ai/agents'),
        fetchJson('/api/ai/runs/active').catch(() => ({ activeRuns: [] }))
      ]);
      sim.syncAgents(agentsRes.agents || []);
      sim.syncActiveRuns(activeRes.activeRuns || []);
      renderSidePanels();
    } catch (_) {}
  }

  function handleSseEvent(evName, parsed) {
    sim.handleSseEvent(evName, parsed);
    renderSidePanels();
  }

  function formatDuration(ms) {
    const sec = Math.floor((Number(ms) || 0) / 1000);
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    return `${m}m ${sec % 60}s`;
  }

  function renderSidePanels() {
    const st = sim.getSummaryStats();
    if (statsEl) {
      statsEl.innerHTML = `
        <span class="po-stat-pill is-work">💻 上班中 <strong>${st.working}</strong></span>
        <span class="po-stat-pill is-wait">🔐 待审批 <strong>${st.waiting}</strong></span>
        <span class="po-stat-pill is-idle">☕ 摸鱼中 <strong>${st.idle}</strong></span>
        <span class="po-stat-pill">🤝 协同中 <strong>${st.activeDelegations}</strong></span>
      `;
    }

    if (rosterEl) {
      const items = Array.from(sim.agents.values());
      rosterEl.innerHTML = items.length
        ? items
            .map((ag) => {
              const badge =
                ag.state === 'working'
                  ? '<span class="po-dot is-work"></span>上班'
                  : ag.state === 'waiting_approval'
                    ? '<span class="po-dot is-wait"></span>审批'
                    : '<span class="po-dot is-idle"></span>摸鱼';
              const activeCls = ag.id === selectedAgentId ? ' is-selected' : '';
              return `<button type="button" class="po-roster-item${activeCls}" data-po-agent="${escapeHtml(ag.id)}">
                <span class="truncate">${escapeHtml(ag.avatar)} ${escapeHtml(ag.name)}</span>
                <span class="po-roster-state">${badge}</span>
              </button>`;
            })
            .join('')
        : '<div class="text-xs text-muted">暂无小助手</div>';
    }

    if (detailEl) {
      const ag = selectedAgentId ? sim.agents.get(selectedAgentId) : null;
      if (!ag) {
        detailEl.innerHTML = `<div class="text-xs text-muted">点击画布中的像素小人或右侧花名册，查看实时工位状态与快捷对话入口。</div>`;
      } else {
        const liveWorkMs = ag.totalWorkMs + (ag.state === 'working' && ag.workStartedAt ? Date.now() - ag.workStartedAt : 0);
        const stateText =
          ag.state === 'working'
            ? '💻 正在工位敲键盘'
            : ag.state === 'waiting_approval'
              ? '🔐 在前台等你审批'
              : '☕ 茶水间/沙发摸鱼中';
        detailEl.innerHTML = `
          <div class="row-between" style="gap:8px; margin-bottom:6px;">
            <strong style="font-size:13px;">${escapeHtml(ag.avatar)} ${escapeHtml(ag.name)}</strong>
            <span class="text-xs mono text-muted">${escapeHtml(ag.id)}</span>
          </div>
          <div class="text-xs" style="margin-bottom:4px;">状态：<strong>${stateText}</strong></div>
          <div class="text-xs text-muted" style="margin-bottom:4px;">当前动态：${escapeHtml(ag.action || ag.bubble || '待命中')}</div>
          <div class="text-xs text-muted" style="margin-bottom:8px;">本场累计工时：${formatDuration(liveWorkMs)}</div>
          ${
            typeof onTalkToAgent === 'function'
              ? `<button type="button" class="btn btn-primary btn-xs" id="btn-po-talk-agent" data-agent-id="${escapeHtml(ag.id)}" style="width:100%;">💬 去和 TA 对话</button>`
              : ''
          }
        `;
      }
    }
  }

  /* ==================== 像素画场景绘制 ==================== */
  function drawScene(ctx, now) {
    ctx.imageSmoothingEnabled = false;

    // 1. 地板（暖木地板 + 茶水间浅瓷砖 + 休息区地毯）
    for (let y = 2; y < GRID_ROWS - 1; y++) {
      for (let x = 1; x < GRID_COLS - 1; x++) {
        const isChecker = (x + y) % 2 === 0;
        if (x >= 16 && y >= 7) {
          // 茶水间 & 休闲区瓷砖
          ctx.fillStyle = isChecker ? '#23293a' : '#1f2536';
        } else {
          // 办公区木纹地板
          ctx.fillStyle = isChecker ? '#2c2536' : '#282132';
        }
        ctx.fillRect(x * TILE, y * TILE, TILE, TILE);
      }
    }

    // 休息区地毯
    ctx.fillStyle = '#3b2d52';
    ctx.fillRect(16 * TILE + 6, 10 * TILE + 6, 6 * TILE - 12, 2 * TILE - 4);
    ctx.strokeStyle = '#6366f1';
    ctx.lineWidth = 2;
    ctx.strokeRect(16 * TILE + 8, 10 * TILE + 8, 6 * TILE - 16, 2 * TILE - 8);

    // 2. 墙体与边框
    ctx.fillStyle = '#141824';
    ctx.fillRect(0, 0, CANVAS_W, 2 * TILE);
    ctx.fillRect(0, 0, TILE, CANVAS_H);
    ctx.fillRect((GRID_COLS - 1) * TILE, 0, TILE, CANVAS_H);
    ctx.fillRect(0, (GRID_ROWS - 1) * TILE, CANVAS_W, TILE);
    // 踢脚线
    ctx.fillStyle = '#334155';
    ctx.fillRect(TILE, 2 * TILE - 4, (GRID_COLS - 2) * TILE, 4);

    // 3. 墙面装饰：窗户（按真实本地时间切换昼夜天空）、霓虹标牌、白板、时钟
    const hour = new Date().getHours();
    const skyColor = hour >= 6 && hour < 17 ? '#38bdf8' : hour >= 17 && hour < 20 ? '#fb923c' : '#0f172a';
    // 窗户 x=2..5
    ctx.fillStyle = '#475569';
    ctx.fillRect(2 * TILE, 10, 4 * TILE, 42);
    ctx.fillStyle = skyColor;
    ctx.fillRect(2 * TILE + 4, 14, 4 * TILE - 8, 34);
    if (hour >= 20 || hour < 6) {
      // 夜晚像素星星
      ctx.fillStyle = '#fef08a';
      ctx.fillRect(2 * TILE + 14, 20, 3, 3);
      ctx.fillRect(3 * TILE + 8, 28, 2, 2);
      ctx.fillRect(4 * TILE + 22, 18, 3, 3);
      ctx.fillRect(5 * TILE + 6, 32, 2, 2);
    } else {
      // 白天像素云朵
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.fillRect(2 * TILE + 14, 22, 22, 6);
      ctx.fillRect(4 * TILE + 8, 30, 26, 6);
    }
    ctx.fillStyle = '#475569';
    ctx.fillRect(4 * TILE - 1, 14, 2, 34);

    // 霓虹标牌 OMNIDESK HQ (x=8..13)
    ctx.fillStyle = '#1e293b';
    ctx.fillRect(8 * TILE, 12, 6 * TILE, 36);
    ctx.strokeStyle = '#6366f1';
    ctx.lineWidth = 2;
    ctx.strokeRect(8 * TILE + 1, 13, 6 * TILE - 2, 34);
    ctx.fillStyle = '#a5b4fc';
    ctx.font = 'bold 13px monospace';
    ctx.textAlign = 'center';
    ctx.fillText('✦ OMNIDESK HQ ✦', 11 * TILE, 35);

    // 白板 (x=15..18)
    ctx.fillStyle = '#e2e8f0';
    ctx.fillRect(15 * TILE + 6, 12, 3 * TILE, 38);
    ctx.strokeStyle = '#64748b';
    ctx.strokeRect(15 * TILE + 6, 12, 3 * TILE, 38);
    ctx.fillStyle = '#3b82f6';
    ctx.fillRect(15 * TILE + 14, 20, 24, 3);
    ctx.fillStyle = '#10b981';
    ctx.fillRect(15 * TILE + 14, 28, 38, 3);
    ctx.fillStyle = '#f59e0b';
    ctx.fillRect(15 * TILE + 14, 36, 30, 3);

    // 实时像素时钟 (x=20..21)
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(20 * TILE, 14, 2 * TILE, 32);
    ctx.strokeStyle = '#38bdf8';
    ctx.strokeRect(20 * TILE, 14, 2 * TILE, 32);
    ctx.fillStyle = '#38bdf8';
    ctx.font = 'bold 12px monospace';
    ctx.fillText(new Date().toTimeString().slice(0, 5), 21 * TILE, 34);

    // 4. 绘制 6 张工位桌与显示器
    const workingDesks = new Set();
    for (const ag of sim.agents.values()) {
      if (ag.state === 'working' && ag.desk) workingDesks.add(ag.desk.id);
    }

    for (const d of ZONES.desks) {
      const px = d.deskX * TILE;
      const py = d.deskY * TILE;
      const isBusy = workingDesks.has(d.id);

      // 桌面
      ctx.fillStyle = '#7c5c44';
      ctx.fillRect(px + 2, py + 4, TILE * 2 - 4, TILE - 6);
      ctx.fillStyle = '#5c4033';
      ctx.fillRect(px + 2, py + TILE - 4, TILE * 2 - 4, 4);

      // 显示器
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(px + 10, py + 6, 20, 13);
      ctx.fillRect(px + 34, py + 6, 20, 13);
      if (isBusy) {
        // 忙碌时闪烁的代码条
        const pulse = Math.floor(now / 180) % 3;
        ctx.fillStyle = '#22c55e';
        ctx.fillRect(px + 12, py + 9, 10 + pulse * 2, 2);
        ctx.fillStyle = '#38bdf8';
        ctx.fillRect(px + 12, py + 13, 14 - pulse * 2, 2);
        ctx.fillStyle = '#a855f7';
        ctx.fillRect(px + 36, py + 9, 14, 2);
        ctx.fillStyle = '#38bdf8';
        ctx.fillRect(px + 36, py + 13, 8 + pulse * 3, 2);
      } else {
        ctx.fillStyle = '#1e293b';
        ctx.fillRect(px + 12, py + 8, 16, 9);
        ctx.fillRect(px + 36, py + 8, 16, 9);
      }
      // 椅子
      ctx.fillStyle = '#475569';
      ctx.fillRect(d.seatX * TILE + 8, d.seatY * TILE + 12, 16, 12);
    }

    // 5. 前台审批台 (x=17..19, y=3)
    const hasWaiting = Array.from(sim.agents.values()).some((a) => a.state === 'waiting_approval');
    ctx.fillStyle = '#334155';
    ctx.fillRect(17 * TILE, 3 * TILE + 4, 3 * TILE, TILE - 4);
    ctx.fillStyle = hasWaiting && Math.floor(now / 350) % 2 === 0 ? '#f59e0b' : '#64748b';
    ctx.fillRect(17 * TILE + 4, 3 * TILE + 6, 3 * TILE - 8, 4);
    ctx.fillStyle = '#e2e8f0';
    ctx.font = 'bold 10px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('🔐 审批前台', 18.5 * TILE, 3 * TILE + 24);

    // 6. 茶水间咖啡吧台 (x=19..21, y=8)
    ctx.fillStyle = '#4b3621';
    ctx.fillRect(19 * TILE, 8 * TILE + 4, 3 * TILE, TILE - 4);
    // 咖啡机
    ctx.fillStyle = '#dc2626';
    ctx.fillRect(19 * TILE + 8, 8 * TILE + 6, 18, 16);
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(19 * TILE + 11, 8 * TILE + 12, 12, 8);
    // 咖啡热气粒子
    const steamOff = Math.floor(now / 260) % 4;
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    ctx.fillRect(19 * TILE + 14, 8 * TILE + 2 - steamOff, 3, 3);
    ctx.fillRect(19 * TILE + 19, 8 * TILE + 4 - ((steamOff + 2) % 4), 3, 3);

    // 7. 绿植装饰
    const plants = [
      [1, 2],
      [14, 2],
      [22, 2],
      [1, 11],
      [22, 11]
    ];
    for (const [px, py] of plants) {
      ctx.fillStyle = '#92400e';
      ctx.fillRect(px * TILE + 10, py * TILE + 18, 12, 10);
      ctx.fillStyle = '#16a34a';
      ctx.fillRect(px * TILE + 6, py * TILE + 8, 20, 12);
      ctx.fillStyle = '#22c55e';
      ctx.fillRect(px * TILE + 10, py * TILE + 4, 12, 8);
    }

    // 8. 委派协同脉冲连线（Delegation Beam）
    for (const dlg of sim.delegations.values()) {
      const fromAg = sim.agents.get(dlg.fromAgentId);
      const toAg = sim.agents.get(dlg.toAgentId);
      if (!fromAg || !toAg) continue;
      const x1 = (fromAg.x + 0.5) * TILE;
      const y1 = (fromAg.y + 0.3) * TILE;
      const x2 = (toAg.x + 0.5) * TILE;
      const y2 = (toAg.y + 0.3) * TILE;
      ctx.save();
      ctx.strokeStyle = '#818cf8';
      ctx.lineWidth = 2.5;
      ctx.setLineDash([6, 4]);
      ctx.lineDashOffset = -(now / 40);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.quadraticCurveTo((x1 + x2) / 2, Math.min(y1, y2) - 26, x2, y2);
      ctx.stroke();
      ctx.restore();
    }

    // 9. 按 Y 轴深度排序绘制所有角色与吉祥物小墨（正确遮挡关系）
    const entities = [
      ...Array.from(sim.agents.values()).map((ag) => ({ kind: 'agent', y: ag.y, obj: ag })),
      { kind: 'pet', y: sim.pet.y, obj: sim.pet }
    ].sort((a, b) => a.y - b.y);

    for (const ent of entities) {
      if (ent.kind === 'pet') drawPixelPet(ctx, ent.obj, now);
      else drawPixelAgent(ctx, ent.obj, now, ent.obj.id === selectedAgentId);
    }
  }

  function drawPixelAgent(ctx, ag, now, isSelected) {
    const cx = Math.round((ag.x + 0.5) * TILE);
    const cy = Math.round((ag.y + 0.5) * TILE);
    const isMoving = ag.path.length > 0;
    const walkBob = isMoving ? (Math.floor(now / 120) % 2 === 0 ? -2 : 0) : 0;
    const typingJitter = ag.state === 'working' && !isMoving ? (Math.floor(now / 90) % 2 === 0 ? -1 : 1) : 0;

    // 选中光环
    if (isSelected) {
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2;
      ctx.strokeRect(cx - 13, cy - 16, 26, 30);
    }

    // 阴影
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.fillRect(cx - 8, cy + 10, 16, 4);

    // 腿部
    ctx.fillStyle = '#1e293b';
    const legShift = isMoving ? (Math.floor(now / 120) % 2 === 0 ? 2 : -2) : 0;
    ctx.fillRect(cx - 6, cy + 4 + walkBob + legShift * 0.5, 5, 7);
    ctx.fillRect(cx + 1, cy + 4 + walkBob - legShift * 0.5, 5, 7);

    // 身体（不同颜色工装）
    ctx.fillStyle = ag.palette.shirt;
    ctx.fillRect(cx - 8, cy - 5 + walkBob, 16, 10);
    // 工牌高光
    ctx.fillStyle = ag.palette.accent;
    ctx.fillRect(cx - 2, cy - 3 + walkBob, 4, 4);

    // 手臂（上班敲键盘或审批举手）
    ctx.fillStyle = '#fcd5b5';
    if (ag.state === 'waiting_approval') {
      ctx.fillRect(cx - 11, cy - 11 + walkBob, 3, 8);
      ctx.fillRect(cx + 8, cy - 11 + walkBob, 3, 8);
      // 举起黄色审批牌
      ctx.fillStyle = '#f59e0b';
      ctx.fillRect(cx - 10, cy - 22, 20, 9);
      ctx.fillStyle = '#0f172a';
      ctx.font = 'bold 8px monospace';
      ctx.textAlign = 'center';
      ctx.fillText('!', cx, cy - 15);
    } else {
      ctx.fillRect(cx - 11, cy - 3 + walkBob + typingJitter, 3, 7);
      ctx.fillRect(cx + 8, cy - 3 + walkBob - typingJitter, 3, 7);
    }

    // 头部与头发
    ctx.fillStyle = '#fcd5b5';
    ctx.fillRect(cx - 7, cy - 15 + walkBob, 14, 10);
    ctx.fillStyle = ag.palette.hair;
    ctx.fillRect(cx - 8, cy - 18 + walkBob, 16, 5);
    if (ag.facing !== 'up') {
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(cx - 4, cy - 11 + walkBob, 2, 2);
      ctx.fillRect(cx + 2, cy - 11 + walkBob, 2, 2);
    }

    // 状态灯 + 姓名标签
    const statusColor =
      ag.state === 'working' ? '#22c55e' : ag.state === 'waiting_approval' ? '#f59e0b' : '#94a3b8';
    const shortName = String(ag.name || ag.id).slice(0, 8);
    ctx.font = '10px sans-serif';
    ctx.textAlign = 'center';
    const labelW = Math.max(36, ctx.measureText(shortName).width + 14);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
    ctx.fillRect(cx - labelW / 2, cy + 15, labelW, 13);
    ctx.fillStyle = statusColor;
    ctx.fillRect(cx - labelW / 2 + 3, cy + 19, 5, 5);
    ctx.fillStyle = '#f1f5f9';
    ctx.fillText(shortName, cx + 3, cy + 25);

    // 头顶气泡
    if (ag.bubble && (ag.state !== 'idle' || now < ag.bubbleUntil)) {
      drawBubble(ctx, cx, cy - 24 + walkBob, ag.bubble.slice(0, 18), ag.state === 'waiting_approval');
    }
  }

  function drawPixelPet(ctx, pet, now) {
    const cx = Math.round((pet.x + 0.5) * TILE);
    const cy = Math.round((pet.y + 0.5) * TILE);
    const bob = pet.path.length > 0 ? (Math.floor(now / 110) % 2 === 0 ? -2 : 0) : 0;
    const tailWave = Math.floor(now / 240) % 2 === 0 ? -2 : 2;

    ctx.fillStyle = 'rgba(0,0,0,0.3)';
    ctx.fillRect(cx - 7, cy + 7, 14, 3);
    // 小墨身体（黑猫赛博风）
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(cx - 7, cy - 3 + bob, 14, 10);
    // 猫耳
    ctx.fillRect(cx - 7, cy - 7 + bob, 4, 4);
    ctx.fillRect(cx + 3, cy - 7 + bob, 4, 4);
    // 赛博荧光蓝眼
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(cx - 4, cy - 1 + bob, 2, 2);
    ctx.fillRect(cx + 2, cy - 1 + bob, 2, 2);
    // 摇尾巴
    ctx.fillStyle = '#334155';
    ctx.fillRect(pet.facing === 'right' ? cx - 10 : cx + 7, cy - 1 + bob + tailWave, 3, 5);

    if (pet.bubble && now < pet.bubbleUntil) {
      drawBubble(ctx, cx, cy - 15 + bob, pet.bubble, false);
    }
  }

  function drawBubble(ctx, cx, bottomY, text, isAlert) {
    ctx.font = '10px sans-serif';
    ctx.textAlign = 'center';
    const tw = ctx.measureText(text).width;
    const bw = Math.min(148, tw + 12);
    const bx = Math.max(8, Math.min(CANVAS_W - bw - 8, cx - bw / 2));
    const by = Math.max(6, bottomY - 18);
    ctx.fillStyle = isAlert ? 'rgba(245, 158, 11, 0.95)' : 'rgba(15, 23, 42, 0.9)';
    ctx.fillRect(bx, by, bw, 17);
    ctx.strokeStyle = isAlert ? '#fef08a' : '#475569';
    ctx.lineWidth = 1;
    ctx.strokeRect(bx, by, bw, 17);
    ctx.fillStyle = isAlert ? '#0f172a' : '#f8fafc';
    ctx.fillText(text, bx + bw / 2, by + 12);
  }

  function frame(ts) {
    if (!running) return;
    if (document.hidden) {
      lastFrameAt = ts;
      rafId = requestAnimationFrame(frame);
      return;
    }
    const dt = lastFrameAt ? Math.min(80, ts - lastFrameAt) : 16;
    lastFrameAt = ts;
    sim.step(dt, Date.now());

    if (canvasEl) {
      const ctx = canvasEl.getContext('2d');
      if (ctx) drawScene(ctx, Date.now());
    }
    rafId = requestAnimationFrame(frame);
  }

  function start() {
    if (canvasEl) {
      canvasEl.width = CANVAS_W;
      canvasEl.height = CANVAS_H;
    }
    refreshFromServer();
    if (running) return;
    running = true;
    lastFrameAt = 0;
    rafId = requestAnimationFrame(frame);
  }

  function stop() {
    running = false;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
  }

  /**
   * 一键模拟演示（方便无真实任务时体验上班 -> 委派 -> 审批 -> 摸鱼全流程）
   */
  function runDemoSequence() {
    clearDemoTimers();
    const list = Array.from(sim.agents.values());
    if (!list.length) {
      showToast('暂无可演示的小助手');
      return;
    }
    const main = list[0];
    const sub = list[1] || list[0];
    showToast('🎬 像素办公室开始 10 秒实时协作演示');

    sim.handleSseEvent('agent.state', { agentId: main.id, state: 'working', action: '分析需求并拆解任务' });
    renderSidePanels();

    demoTimers.push(
      setTimeout(() => {
        if (sub.id !== main.id) {
          sim.handleSseEvent('delegation.start', {
            callId: 'demo-dlg-1',
            fromAgentId: main.id,
            toAgentId: sub.id,
            task: '审查代码并跑单元测试'
          });
          renderSidePanels();
        }
      }, 2200)
    );

    demoTimers.push(
      setTimeout(() => {
        sim.handleSseEvent('node.approval_required', {
          agentId: sub.id,
          title: '请求写入文件'
        });
        renderSidePanels();
      }, 5200)
    );

    demoTimers.push(
      setTimeout(() => {
        if (sub.id !== main.id) {
          sim.handleSseEvent('delegation.end', { callId: 'demo-dlg-1', toAgentId: sub.id });
        }
        sim.handleSseEvent('agent.state', { agentId: main.id, state: 'idle', action: '' });
        sim.handleSseEvent('agent.state', { agentId: sub.id, state: 'idle', action: '' });
        renderSidePanels();
      }, 9500)
    );
  }

  // 绑定 Canvas 点击与花名册点击
  if (canvasEl) {
    canvasEl.addEventListener('click', (e) => {
      const rect = canvasEl.getBoundingClientRect();
      const tileX = ((e.clientX - rect.left) / rect.width) * GRID_COLS - 0.5;
      const tileY = ((e.clientY - rect.top) / rect.height) * GRID_ROWS - 0.5;
      const hit = sim.hitTest(tileX, tileY);
      if (!hit) {
        selectedAgentId = '';
        renderSidePanels();
        return;
      }
      if (hit.type === 'pet') {
        const lines = ['🐾 喵~ 老板辛苦啦！', '☕ 要不要给 Agent 们派点活？', '✨ 小墨正在巡查工位~'];
        sim.pet.bubble = lines[Math.floor(Math.random() * lines.length)];
        sim.pet.bubbleUntil = Date.now() + 3500;
        return;
      }
      selectedAgentId = hit.target.id;
      renderSidePanels();
    });
  }

  rosterEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-po-agent]');
    if (!btn) return;
    selectedAgentId = btn.dataset.poAgent || '';
    renderSidePanels();
  });

  detailEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('#btn-po-talk-agent');
    if (!btn) return;
    const aid = btn.dataset.agentId || '';
    if (aid && typeof onTalkToAgent === 'function') onTalkToAgent(aid);
  });

  return {
    sim,
    start,
    stop,
    refreshFromServer,
    handleSseEvent,
    runDemoSequence
  };
}
