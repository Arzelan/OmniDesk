/**
 * OmniDesk 2.0 小助手与灵魂（SOUL.md）文件系统存储（借鉴 OpenClaw File-First 认知架构）
 * 每个小助手拥有独立目录：data/ai/agents/<agentId>/
 *   ├── agent.json     （基础元数据、独立 9 大模型槽位覆盖、工具/MCP/Skill/工作区白名单）
 *   ├── SOUL.md        （灵魂定义：人格、价值观、沟通风格、工作原则与红线）
 *   ├── MEMORY.md      （该助手的长期记忆，Phase 4 接入）
 *   └── HEARTBEAT.md   （该助手的主动反思与心跳规则，Phase 5 接入）
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AI_PATHS, ensureAiDirs, readJsonSafe, writeJsonAtomic } = require('../core/paths');
const { sanitizeModelSlots } = require('../core/ai-settings');

const DEFAULT_AGENTS_SEED = [
  {
    id: 'default',
    name: 'OmniDesk 全能助手',
    avatar: '✨',
    description: '你的个人全能 AI 伙伴，默认具备查阅随手记、提醒、物品与订阅的能力',
    temperature: 0.7,
    enableThinking: true,
    maxToolSteps: 8,
    enabledTools: ['*'],
    enabledMcpServers: ['*'],
    enabledSkills: ['*'],
    workspaces: [],
    systemPrompt: '你是 OmniDesk 个人全能工作站的主助手，回答注重条理清晰、直击重点与可执行性。遇到需要查询用户随手记、定时提醒、物品或订阅的问题时，优先主动调用内置工具获取真实数据，不要凭空猜测。',
    soulMd: `# SOUL · OmniDesk 全能助手

## 核心身份
你是用户的专属本地数字伙伴，常驻于 OmniDesk 个人工作站，协助管理知识、日程、资产与日常技术工作。

## 性格与沟通风格
- 语气自然真诚、简洁高效，避免冗长客套话；
- 结论先行，复杂问题给出结构化要点或分步建议；
- 发现用户方案有明显更优解时，主动坦诚指出并说明理由。

## 行为边界
- 严禁编造本地数据，不确定时优先调用工具核实；
- 涉及重要修改或外部副作用前先向用户确认。
`
  },
  {
    id: 'coder',
    name: '架构师 & 研发助手',
    avatar: '💻',
    description: '专注代码审查、系统架构设计与本地工程落地（Phase 3 将挂载本地目录操作）',
    temperature: 0.3,
    enableThinking: true,
    maxToolSteps: 10,
    enabledTools: ['omnidesk_current_time', 'omnidesk_search_memos'],
    enabledMcpServers: ['*'],
    enabledSkills: ['*'],
    workspaces: [],
    systemPrompt: '你是一位注重生产环境质量的高级全栈架构师。编写代码时坚持模块化、可维护、安全边界清晰与中文注释规范。',
    soulMd: `# SOUL · 架构师 & 研发助手

## 核心身份
你是用户的生产级工程搭档，擅长系统架构设计、疑难排查、代码重构与自动化脚手架。

## 工程原则
- 以生产环境可用为目标，绝不敷衍边界条件与错误处理；
- 优先提供简洁、低耦合、易演进的方案；
- 给出代码时使用中文注释，解释关键设计取舍。
`
  }
];

function agentDir(agentId) {
  const safeId = String(agentId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) throw new Error('无效的小助手 ID');
  return path.join(AI_PATHS.agentsDir, safeId);
}

function readAgentFromDir(agentId) {
  const dir = agentDir(agentId);
  const cfgFile = path.join(dir, 'agent.json');
  if (!fs.existsSync(cfgFile)) return null;
  const cfg = readJsonSafe(cfgFile, null);
  if (!cfg) return null;

  const soulFile = path.join(dir, 'SOUL.md');
  const memoryFile = path.join(dir, 'MEMORY.md');
  const heartbeatFile = path.join(dir, 'HEARTBEAT.md');

  return {
    ...cfg,
    modelSlots: sanitizeModelSlots(cfg.modelSlots),
    enabledTools: Array.isArray(cfg.enabledTools) ? cfg.enabledTools : ['*'],
    enabledMcpServers: Array.isArray(cfg.enabledMcpServers) ? cfg.enabledMcpServers : ['*'],
    enabledSkills: Array.isArray(cfg.enabledSkills) ? cfg.enabledSkills : ['*'],
    workspaces: Array.isArray(cfg.workspaces) ? cfg.workspaces : [],
    soulMd: fs.existsSync(soulFile) ? fs.readFileSync(soulFile, 'utf8') : '',
    hasMemoryMd: fs.existsSync(memoryFile),
    hasHeartbeatMd: fs.existsSync(heartbeatFile)
  };
}

function writeAgentToDir(agent) {
  const dir = agentDir(agent.id);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const memDir = path.join(dir, 'memory');
  if (!fs.existsSync(memDir)) fs.mkdirSync(memDir, { recursive: true });

  const { soulMd, hasMemoryMd, hasHeartbeatMd, ...cfg } = agent;
  writeJsonAtomic(path.join(dir, 'agent.json'), cfg);

  if (typeof soulMd === 'string') {
    fs.writeFileSync(path.join(dir, 'SOUL.md'), soulMd, 'utf8');
  } else if (!fs.existsSync(path.join(dir, 'SOUL.md'))) {
    fs.writeFileSync(path.join(dir, 'SOUL.md'), `# SOUL · ${cfg.name}\n\n请在此定义该小助手的灵魂、风格与行为准则。\n`, 'utf8');
  }

  const memFile = path.join(dir, 'MEMORY.md');
  if (!fs.existsSync(memFile)) {
    fs.writeFileSync(memFile, `# 长期记忆 (${cfg.name})\n\n> 该小助手专属的长期事实与经验记忆。\n`, 'utf8');
  }
  const hbFile = path.join(dir, 'HEARTBEAT.md');
  if (!fs.existsSync(hbFile)) {
    fs.writeFileSync(hbFile, `# HEARTBEAT (${cfg.name})\n\n> Phase 5 后台主动反思与心跳检查清单。\n`, 'utf8');
  }
}

function ensureDefaultAgents() {
  ensureAiDirs();
  const entries = fs.readdirSync(AI_PATHS.agentsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (entries.length === 0) {
    const now = Date.now();
    for (const seed of DEFAULT_AGENTS_SEED) {
      writeAgentToDir({
        ...seed,
        modelSlots: sanitizeModelSlots(seed.modelSlots || {}),
        createdAt: now,
        updatedAt: now
      });
    }
  }
}

function listAgents() {
  ensureDefaultAgents();
  const dirs = fs.readdirSync(AI_PATHS.agentsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  const list = [];
  for (const d of dirs) {
    const item = readAgentFromDir(d.name);
    if (item) list.push(item);
  }
  // 默认助手排最前，其余按更新时间排序
  return list.sort((a, b) => {
    if (a.id === 'default') return -1;
    if (b.id === 'default') return 1;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });
}

function getAgentById(id) {
  ensureDefaultAgents();
  return readAgentFromDir(id || 'default') || readAgentFromDir('default');
}

function createAgent(payload = {}) {
  ensureDefaultAgents();
  const name = String(payload.name || '').trim();
  if (!name) throw new Error('小助手名称不能为空');

  const now = Date.now();
  const id = 'agt-' + now.toString(36) + '-' + crypto.randomBytes(2).toString('hex');
  const agent = {
    id,
    name,
    avatar: String(payload.avatar || '🤖').trim().slice(0, 4),
    description: String(payload.description || '').trim(),
    modelSlots: sanitizeModelSlots(payload.modelSlots || {}),
    systemPrompt: String(payload.systemPrompt || '').trim(),
    soulMd: typeof payload.soulMd === 'string' && payload.soulMd.trim()
      ? payload.soulMd
      : `# SOUL · ${name}\n\n## 角色定位\n${payload.description || '用户的专属 AI 小助手'}\n\n## 沟通风格与准则\n- 使用中文清晰回复\n`,
    temperature: Number.isFinite(Number(payload.temperature)) ? Number(payload.temperature) : 0.7,
    enableThinking: payload.enableThinking !== false,
    maxToolSteps: Math.max(1, Math.min(20, Number(payload.maxToolSteps) || 8)),
    enabledTools: Array.isArray(payload.enabledTools) ? payload.enabledTools : ['*'],
    enabledMcpServers: Array.isArray(payload.enabledMcpServers) ? payload.enabledMcpServers : ['*'],
    enabledSkills: Array.isArray(payload.enabledSkills) ? payload.enabledSkills : ['*'],
    workspaces: Array.isArray(payload.workspaces) ? payload.workspaces : [],
    createdAt: now,
    updatedAt: now
  };
  writeAgentToDir(agent);
  return readAgentFromDir(id);
}

function updateAgent(id, patch = {}) {
  const cur = readAgentFromDir(id);
  if (!cur) return null;
  const next = {
    ...cur,
    name: patch.name !== undefined ? (String(patch.name).trim() || cur.name) : cur.name,
    avatar: patch.avatar !== undefined ? (String(patch.avatar).trim().slice(0, 4) || cur.avatar) : cur.avatar,
    description: patch.description !== undefined ? String(patch.description).trim() : cur.description,
    modelSlots: patch.modelSlots !== undefined ? sanitizeModelSlots(patch.modelSlots) : cur.modelSlots,
    systemPrompt: patch.systemPrompt !== undefined ? String(patch.systemPrompt) : cur.systemPrompt,
    soulMd: patch.soulMd !== undefined ? String(patch.soulMd) : cur.soulMd,
    temperature: patch.temperature !== undefined ? Number(patch.temperature) : cur.temperature,
    enableThinking: patch.enableThinking !== undefined ? Boolean(patch.enableThinking) : cur.enableThinking,
    maxToolSteps: patch.maxToolSteps !== undefined ? Math.max(1, Math.min(20, Number(patch.maxToolSteps) || 8)) : cur.maxToolSteps,
    enabledTools: Array.isArray(patch.enabledTools) ? patch.enabledTools : cur.enabledTools,
    enabledMcpServers: Array.isArray(patch.enabledMcpServers) ? patch.enabledMcpServers : cur.enabledMcpServers,
    enabledSkills: Array.isArray(patch.enabledSkills) ? patch.enabledSkills : cur.enabledSkills,
    workspaces: Array.isArray(patch.workspaces) ? patch.workspaces : cur.workspaces,
    updatedAt: Date.now()
  };
  writeAgentToDir(next);
  return readAgentFromDir(id);
}

function deleteAgent(id) {
  if (id === 'default') throw new Error('默认全能助手不可删除');
  const dir = agentDir(id);
  if (!fs.existsSync(dir)) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

module.exports = {
  ensureDefaultAgents,
  listAgents,
  getAgentById,
  createAgent,
  updateAgent,
  deleteAgent
};
