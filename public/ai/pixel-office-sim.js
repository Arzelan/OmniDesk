/**
 * OmniDesk 像素办公室纯逻辑仿真与网格寻路引擎（无 DOM/Canvas 依赖，支持 Node 单元测试）
 * - 地图网格：24 x 14 瓦片（Tile）
 * - 4 大语义区域：工位区（Desks）、前台审批区（Reception）、茶水间咖啡机（Coffee）、沙发休息区（Lounge）
 * - 状态驱动：真实 SSE 事件（working / waiting_approval / idle / delegation）+ 空闲态本地 FSM 零 Token 摸鱼行为
 */

export const GRID_COLS = 24;
export const GRID_ROWS = 14;

/** 地图语义区域与交互工位坐标 */
export const ZONES = {
  desks: [
    { id: 'desk-0', deskX: 3, deskY: 3, seatX: 3, seatY: 4 },
    { id: 'desk-1', deskX: 7, deskY: 3, seatX: 7, seatY: 4 },
    { id: 'desk-2', deskX: 11, deskY: 3, seatX: 11, seatY: 4 },
    { id: 'desk-3', deskX: 3, deskY: 7, seatX: 3, seatY: 8 },
    { id: 'desk-4', deskX: 7, deskY: 7, seatX: 7, seatY: 8 },
    { id: 'desk-5', deskX: 11, deskY: 7, seatX: 11, seatY: 8 }
  ],
  reception: { x: 17, y: 4 },
  coffeeSpots: [
    { x: 19, y: 9, label: '☕ 接杯冰美式' },
    { x: 20, y: 9, label: '🧋 茶水间摸鱼中' }
  ],
  loungeSpots: [
    { x: 17, y: 11, label: '💤 沙发小憩 Zzz' },
    { x: 19, y: 11, label: '📱 刷会技术博客' },
    { x: 21, y: 11, label: '🎧 听白噪音发呆' }
  ],
  walkSpots: [
    { x: 15, y: 6, label: '🚶 活动一下颈椎' },
    { x: 16, y: 8, label: '📝 看一眼白板' },
    { x: 10, y: 11, label: '🌿 给绿植浇水' },
    { x: 6, y: 11, label: '🤔 等老板派活中' }
  ]
};

/** 静态障碍物格子（墙体与家具占位，寻路时绕行） */
export function buildBlockedSet() {
  const blocked = new Set();
  const add = (x, y) => blocked.add(`${x},${y}`);

  // 上墙（y=0,1）与左右边界（x=0, x=23, y=13）
  for (let x = 0; x < GRID_COLS; x++) {
    add(x, 0);
    add(x, 1);
    add(x, GRID_ROWS - 1);
  }
  for (let y = 0; y < GRID_ROWS; y++) {
    add(0, y);
    add(GRID_COLS - 1, y);
  }
  // 6 张工位桌占位（2 格宽）
  for (const d of ZONES.desks) {
    add(d.deskX, d.deskY);
    add(d.deskX + 1, d.deskY);
  }
  // 前台审批台（x=17..19, y=3）
  add(17, 3);
  add(18, 3);
  add(19, 3);
  // 咖啡吧台（x=19..21, y=8）
  add(19, 8);
  add(20, 8);
  add(21, 8);
  return blocked;
}

/**
 * BFS 网格最短路径寻路（4 方向，避开障碍物，返回不含起点的格子序列）
 */
export function findGridPath(startX, startY, goalX, goalY, blockedSet = buildBlockedSet()) {
  const sx = Math.round(startX);
  const sy = Math.round(startY);
  const gx = Math.max(1, Math.min(GRID_COLS - 2, Math.round(goalX)));
  const gy = Math.max(2, Math.min(GRID_ROWS - 2, Math.round(goalY)));
  if (sx === gx && sy === gy) return [];

  const key = (x, y) => `${x},${y}`;
  const queue = [[sx, sy]];
  const parent = new Map();
  parent.set(key(sx, sy), null);

  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1]
  ];

  let found = false;
  while (queue.length > 0) {
    const [cx, cy] = queue.shift();
    if (cx === gx && cy === gy) {
      found = true;
      break;
    }
    for (const [dx, dy] of dirs) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 1 || nx >= GRID_COLS - 1 || ny < 2 || ny >= GRID_ROWS - 1) continue;
      const k = key(nx, ny);
      if (parent.has(k)) continue;
      if (blockedSet.has(k) && !(nx === gx && ny === gy)) continue;
      parent.set(k, [cx, cy]);
      queue.push([nx, ny]);
    }
  }

  if (!found) return [];
  const path = [];
  let cur = [gx, gy];
  while (cur && !(cur[0] === sx && cur[1] === sy)) {
    path.push({ x: cur[0], y: cur[1] });
    cur = parent.get(key(cur[0], cur[1]));
  }
  path.reverse();
  return path;
}

const PALETTES = [
  { shirt: '#3b82f6', hair: '#1e293b', accent: '#93c5fd' },
  { shirt: '#8b5cf6', hair: '#312e81', accent: '#c4b5fd' },
  { shirt: '#10b981', hair: '#064e3b', accent: '#6ee7b7' },
  { shirt: '#f59e0b', hair: '#451a03', accent: '#fcd34d' },
  { shirt: '#ec4899', hair: '#500724', accent: '#f9a8d4' },
  { shirt: '#06b6d4', hair: '#164e63', accent: '#67e8f9' }
];

const IDLE_CHATS = [
  '☕ 咖啡续命中…',
  '💤 老板不在，摸会鱼',
  '📚 复习一下 SOUL.md',
  '✨ 随时待命，叫我 @我就行',
  '🎵 哼着 8-bit 小调',
  '🌿 看看窗外发会呆'
];

export class PixelOfficeSim {
  constructor() {
    this.blocked = buildBlockedSet();
    /** @type {Map<string, object>} */
    this.agents = new Map();
    /** @type {Map<string, object>} callId -> delegation link */
    this.delegations = new Map();
    // 办公室赛博吉祥物「小墨」
    this.pet = {
      id: '__pet_xiaomo__',
      name: '小墨',
      x: 15,
      y: 10,
      path: [],
      facing: 'right',
      mood: 'idle',
      bubble: '🐾 巡逻中~',
      bubbleUntil: 0,
      nextActionAt: Date.now() + 2500
    };
    this.tickCount = 0;
  }

  /**
   * 同步小助手名录并分配专属工位
   */
  syncAgents(agentList = []) {
    const list = Array.isArray(agentList) ? agentList : [];
    const seen = new Set();
    list.forEach((a, idx) => {
      const id = String(a.id || '').trim();
      if (!id) return;
      seen.add(id);
      const desk = ZONES.desks[idx % ZONES.desks.length];
      const existing = this.agents.get(id);
      if (existing) {
        existing.name = a.name || id;
        existing.avatar = a.avatar || '🤖';
        existing.description = a.description || '';
        existing.desk = desk;
      } else {
        const startSpot = ZONES.loungeSpots[idx % ZONES.loungeSpots.length] || desk;
        this.agents.set(id, {
          id,
          name: a.name || id,
          avatar: a.avatar || '🤖',
          description: a.description || '',
          palette: PALETTES[idx % PALETTES.length],
          desk,
          x: startSpot.x,
          y: startSpot.y,
          path: [],
          facing: 'down',
          state: 'idle', // 'idle' | 'working' | 'waiting_approval'
          subState: 'lounge', // 'desk' | 'coffee' | 'lounge' | 'walk' | 'reception'
          action: '',
          bubble: '✨ 刚打卡到岗',
          bubbleUntil: Date.now() + 4000,
          activeRunId: '',
          activeSessionId: '',
          workStartedAt: 0,
          totalWorkMs: 0,
          nextIdleSwitchAt: Date.now() + 3000 + Math.floor(Math.random() * 4000)
        });
      }
    });
    for (const id of Array.from(this.agents.keys())) {
      if (!seen.has(id)) this.agents.delete(id);
    }
  }

  /**
   * 同步当前正在后台运行的活跃 Run（进入页面初始化时防漏状态）
   */
  syncActiveRuns(activeRuns = []) {
    const activeIds = new Set();
    for (const r of Array.isArray(activeRuns) ? activeRuns : []) {
      const aid = String(r.agentId || 'default');
      activeIds.add(aid);
      this.setAgentState(aid, 'working', '后台执行任务中...', {
        runId: r.runId,
        sessionId: r.sessionId
      });
    }
    for (const ag of this.agents.values()) {
      if (ag.state === 'working' && ag.activeRunId && !activeIds.has(ag.id)) {
        this.setAgentState(ag.id, 'idle', '');
      }
    }
  }

  /**
   * 驱动指定 Agent 状态变更并自动触发寻路
   */
  setAgentState(agentId, nextState, action = '', meta = {}) {
    const id = String(agentId || 'default');
    let ag = this.agents.get(id);
    if (!ag) {
      // 动态兜底（若收到未在列表里的 Agent 事件）
      this.syncAgents([...Array.from(this.agents.values()), { id, name: meta.agentName || id, avatar: '🤖' }]);
      ag = this.agents.get(id);
    }
    if (!ag) return null;

    const now = Date.now();
    if (ag.state === 'working' && nextState !== 'working' && ag.workStartedAt) {
      ag.totalWorkMs += Math.max(0, now - ag.workStartedAt);
      ag.workStartedAt = 0;
    }
    if (nextState === 'working' && ag.state !== 'working') {
      ag.workStartedAt = now;
    }

    ag.state = nextState;
    ag.action = String(action || '');
    if (meta.runId !== undefined) ag.activeRunId = meta.runId;
    if (meta.sessionId !== undefined) ag.activeSessionId = meta.sessionId;

    if (nextState === 'working') {
      ag.subState = 'desk';
      ag.bubble = ag.action || '💻 疯狂搬砖中...';
      ag.bubbleUntil = now + 12000;
      ag.path = findGridPath(ag.x, ag.y, ag.desk.seatX, ag.desk.seatY, this.blocked);
    } else if (nextState === 'waiting_approval') {
      ag.subState = 'reception';
      ag.bubble = `🔐 ${ag.action || '老板快来审批！'}`;
      ag.bubbleUntil = now + 60000;
      ag.path = findGridPath(ag.x, ag.y, ZONES.reception.x, ZONES.reception.y, this.blocked);
    } else {
      ag.activeRunId = '';
      ag.bubble = '✅ 搞定，去接杯咖啡~';
      ag.bubbleUntil = now + 4500;
      ag.nextIdleSwitchAt = now + 1500;
    }
    return ag;
  }

  /**
   * 消费来自 SharedWorker / SSE 的真实事件
   */
  handleSseEvent(eventName, raw = {}) {
    const payload = raw?.payload || raw || {};
    const agentId = payload.agentId || raw.agentId || '';

    if (eventName === 'agent.state' && agentId) {
      this.setAgentState(agentId, payload.state || 'idle', payload.action || '', {
        agentName: payload.agentName,
        runId: raw.runId || payload.runId || '',
        sessionId: raw.sessionId || payload.sessionId || ''
      });
      return;
    }
    if (eventName === 'run.start' && agentId) {
      this.setAgentState(agentId, 'working', payload.title || '开始处理任务', {
        runId: raw.runId || '',
        sessionId: raw.sessionId || ''
      });
      return;
    }
    if ((eventName === 'run.end' || eventName === 'run.error') && agentId) {
      this.setAgentState(agentId, 'idle', '');
      return;
    }
    if (eventName === 'node.approval_required') {
      const targetId = payload.agentId || agentId || 'default';
      this.setAgentState(targetId, 'waiting_approval', payload.title || payload.toolName || '等待工具审批', {
        runId: payload.runId || raw.runId || '',
        sessionId: payload.sessionId || raw.sessionId || ''
      });
      return;
    }
    if (eventName === 'delegation.start') {
      const cid = payload.callId || payload.subRunId || `dlg-${Date.now()}`;
      this.delegations.set(cid, {
        callId: cid,
        fromAgentId: payload.fromAgentId || 'default',
        toAgentId: payload.toAgentId || '',
        task: payload.task || '协同子任务',
        startedAt: Date.now()
      });
      if (payload.toAgentId) {
        this.setAgentState(payload.toAgentId, 'working', `🤝 ${String(payload.task || '').slice(0, 22)}`, {
          runId: payload.subRunId || ''
        });
      }
      return;
    }
    if (eventName === 'delegation.end') {
      const cid = payload.callId || payload.subRunId || '';
      if (cid) this.delegations.delete(cid);
      if (payload.toAgentId) {
        this.setAgentState(payload.toAgentId, 'idle', '');
      }
    }
  }

  /**
   * 推进仿真一步（dtMs 为帧间隔毫秒数）
   */
  step(dtMs = 16, now = Date.now()) {
    this.tickCount += 1;
    const speedTilesPerSec = 4.2;
    const moveStep = (speedTilesPerSec * Math.min(100, dtMs)) / 1000;

    for (const ag of this.agents.values()) {
      // 1. 沿寻路路径移动
      if (ag.path.length > 0) {
        const next = ag.path[0];
        const dx = next.x - ag.x;
        const dy = next.y - ag.y;
        const dist = Math.hypot(dx, dy);
        if (Math.abs(dx) > Math.abs(dy)) ag.facing = dx > 0 ? 'right' : 'left';
        else if (Math.abs(dy) > 0.01) ag.facing = dy > 0 ? 'down' : 'up';

        if (dist <= moveStep) {
          ag.x = next.x;
          ag.y = next.y;
          ag.path.shift();
          if (ag.path.length === 0 && ag.state === 'working') {
            ag.facing = 'up'; // 坐到工位面向电脑屏幕
          }
        } else {
          ag.x += (dx / dist) * moveStep;
          ag.y += (dy / dist) * moveStep;
        }
      } else if (ag.state === 'idle' && now >= ag.nextIdleSwitchAt) {
        // 2. 空闲态本地 FSM 随机摸鱼（零 Token 成本）
        const pool = [...ZONES.coffeeSpots, ...ZONES.loungeSpots, ...ZONES.walkSpots];
        const pick = pool[Math.floor(Math.random() * pool.length)];
        ag.path = findGridPath(ag.x, ag.y, pick.x, pick.y, this.blocked);
        ag.subState = ZONES.coffeeSpots.includes(pick)
          ? 'coffee'
          : ZONES.loungeSpots.includes(pick)
            ? 'lounge'
            : 'walk';
        ag.bubble = Math.random() < 0.6 ? pick.label : IDLE_CHATS[Math.floor(Math.random() * IDLE_CHATS.length)];
        ag.bubbleUntil = now + 4500;
        ag.nextIdleSwitchAt = now + 6500 + Math.floor(Math.random() * 6000);
      }
    }

    // 3. 吉祥物小墨巡逻
    const pet = this.pet;
    if (pet.path.length > 0) {
      const next = pet.path[0];
      const dx = next.x - pet.x;
      const dy = next.y - pet.y;
      const dist = Math.hypot(dx, dy);
      if (Math.abs(dx) > 0.01) pet.facing = dx > 0 ? 'right' : 'left';
      const petStep = (2.6 * Math.min(100, dtMs)) / 1000;
      if (dist <= petStep) {
        pet.x = next.x;
        pet.y = next.y;
        pet.path.shift();
      } else {
        pet.x += (dx / dist) * petStep;
        pet.y += (dy / dist) * petStep;
      }
    } else if (now >= pet.nextActionAt) {
      const spots = [
        { x: 14, y: 5 },
        { x: 15, y: 10 },
        { x: 9, y: 10 },
        { x: 5, y: 11 },
        { x: 18, y: 10 }
      ];
      const pick = spots[Math.floor(Math.random() * spots.length)];
      pet.path = findGridPath(pet.x, pet.y, pick.x, pick.y, this.blocked);
      pet.nextActionAt = now + 5000 + Math.floor(Math.random() * 5000);
    }
  }

  /**
   * 命中检测（用于 Canvas 点击选中像素小人或小墨）
   */
  hitTest(tileX, tileY) {
    for (const ag of this.agents.values()) {
      if (Math.hypot(ag.x - tileX, ag.y - tileY) <= 0.95) return { type: 'agent', target: ag };
    }
    if (Math.hypot(this.pet.x - tileX, this.pet.y - tileY) <= 0.95) {
      return { type: 'pet', target: this.pet };
    }
    return null;
  }

  getSummaryStats() {
    let working = 0;
    let waiting = 0;
    let idle = 0;
    for (const ag of this.agents.values()) {
      if (ag.state === 'working') working += 1;
      else if (ag.state === 'waiting_approval') waiting += 1;
      else idle += 1;
    }
    return {
      total: this.agents.size,
      working,
      waiting,
      idle,
      activeDelegations: this.delegations.size
    };
  }
}
