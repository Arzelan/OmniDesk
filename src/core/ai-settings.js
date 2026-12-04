/**
 * OmniDesk 2.0 全局 AI 设置与多模态模型槽位管理
 * 支持为全局与各小助手独立配置：对话、视觉、Embedding、Rerank、TTS、STT、生图、生视频、后台轻量槽位
 */

const { AI_PATHS, ensureAiDirs, readJsonSafe, writeJsonAtomic } = require('./paths');

/**
 * 标准 9 大模型能力槽位定义（与 1.0 模型管理中的 modelTypes 对齐）
 */
const MODEL_SLOT_DEFS = [
  { key: 'chat',      label: '主对话 / 推理模型',   allowedTypes: ['chat', 'vision'], desc: '默认对话、复杂推理与工具调用' },
  { key: 'vision',    label: '视觉多模态模型',      allowedTypes: ['vision', 'chat'], desc: '可选；主对话不支持看图时自动路由到此模型' },
  { key: 'embedding', label: '向量化 (Embedding)', allowedTypes: ['embedding'],      desc: '用于记忆与知识库向量化检索' },
  { key: 'rerank',    label: '重排 (Rerank)',      allowedTypes: ['rerank'],         desc: '用于记忆与检索结果相关性精排' },
  { key: 'tts',       label: '语音合成 (TTS)',     allowedTypes: ['tts'],            desc: '文本转语音朗读与音频生成' },
  { key: 'stt',       label: '语音识别 (STT)',     allowedTypes: ['stt'],            desc: '麦克风语音输入与音频转写' },
  { key: 'image',     label: '图片生成 (Image)',   allowedTypes: ['image'],          desc: '文生图 / 图生图能力' },
  { key: 'video',     label: '视频生成 (Video)',   allowedTypes: ['video'],          desc: '文生视频 / 图生视频异步任务' },
  { key: 'utility',   label: '后台轻量模型',        allowedTypes: ['chat', 'vision'], desc: '可选；用于上下文压缩、记忆提炼、反思与标题生成，省 Token' }
];

const MODEL_SLOT_KEYS = MODEL_SLOT_DEFS.map((d) => d.key);

function createDefaultAiSettings() {
  return {
    // 全局默认模型槽位（保存 1.0 models.json 中的 model.id）
    modelSlots: {
      chat: '',
      vision: '',
      embedding: '',
      rerank: '',
      tts: '',
      stt: '',
      image: '',
      video: '',
      utility: ''
    },
    // 记忆与 Skill 策略
    memory: {
      enableHybridVector: false,      // 是否开启语义向量混合检索（开启时需配置 embedding 模型槽位）
      enableRerank: false,            // 是否开启 Rerank 精排打分（开启时需配置 rerank 模型槽位）
      autoEmbedNewMessages: true,     // 开启语义检索后，新对话与新记忆自动异步向量化
      rerankMinScore: 0.15,           // Rerank 最低保留分数（低于此值且已有高分结果时择优过滤）
      dailyLogAutoWrite: true,        // 自动记录每日工作日志
      longTermApprovalMode: 'draft'   // 'draft'（草案待审核）| 'auto'（自动生效+审计回滚）
    },
    skills: {
      autoExtractEnabled: true,       // 复杂任务后自动反思提炼 Skill
      approvalMode: 'draft'           // 'draft' | 'auto'
    },
    // 后台心跳反思与主动沟通防打扰策略
    heartbeat: {
      enabled: false,                 // Phase 5 启用后台反思心跳
      intervalMinutes: 30,
      quietHoursStart: '23:00',
      quietHoursEnd: '08:30',
      maxProactivePerDay: 5,
      windowsToastEnabled: true
    },
    // 本地目录工作区默认安全策略
    security: {
      defaultWriteApproval: 'ask',    // 'ask'（逐次 Diff 审批）| 'session_trust'
      defaultExecApproval: 'ask',     // 'ask' | 'whitelist_only'
      enableSnapshotBeforeWrite: true,
      enableLegacy10ReadTools: true   // 默认允许小助手只读联动 1.0 随手记/提醒/账单/物品
    },
    updatedAt: Date.now()
  };
}

function sanitizeModelSlots(raw) {
  const out = {};
  const src = raw && typeof raw === 'object' ? raw : {};
  for (const key of MODEL_SLOT_KEYS) {
    out[key] = typeof src[key] === 'string' ? src[key].trim() : '';
  }
  return out;
}

function readAiSettings() {
  ensureAiDirs();
  const defaults = createDefaultAiSettings();
  const raw = readJsonSafe(AI_PATHS.settingsFile, null);
  if (!raw || typeof raw !== 'object') {
    return defaults;
  }
  return {
    modelSlots: { ...defaults.modelSlots, ...sanitizeModelSlots(raw.modelSlots) },
    memory: { ...defaults.memory, ...(raw.memory && typeof raw.memory === 'object' ? raw.memory : {}) },
    skills: { ...defaults.skills, ...(raw.skills && typeof raw.skills === 'object' ? raw.skills : {}) },
    heartbeat: { ...defaults.heartbeat, ...(raw.heartbeat && typeof raw.heartbeat === 'object' ? raw.heartbeat : {}) },
    security: { ...defaults.security, ...(raw.security && typeof raw.security === 'object' ? raw.security : {}) },
    updatedAt: Number(raw.updatedAt) || defaults.updatedAt
  };
}

function writeAiSettings(patch) {
  const current = readAiSettings();
  const next = {
    modelSlots: patch.modelSlots ? { ...current.modelSlots, ...sanitizeModelSlots(patch.modelSlots) } : current.modelSlots,
    memory: patch.memory ? { ...current.memory, ...patch.memory } : current.memory,
    skills: patch.skills ? { ...current.skills, ...patch.skills } : current.skills,
    heartbeat: patch.heartbeat ? { ...current.heartbeat, ...patch.heartbeat } : current.heartbeat,
    security: patch.security ? { ...current.security, ...patch.security } : current.security,
    updatedAt: Date.now()
  };
  writeJsonAtomic(AI_PATHS.settingsFile, next);
  return next;
}

/**
 * 解析最终生效的模型：小助手槽位覆盖 > 全局默认槽位 > （utility/vision 兜底回退 chat）
 */
function resolveModelSlot(slotName, agentModelSlots = {}, bridge = null, options = {}) {
  const settings = readAiSettings();
  const agentSlots = agentModelSlots && typeof agentModelSlots === 'object' ? agentModelSlots : {};
  let modelId = (agentSlots[slotName] || '').trim() || (settings.modelSlots[slotName] || '').trim();

  // utility / vision 槽位未单独配置时，可优雅回退到 chat 槽位
  if (!modelId && (slotName === 'utility' || slotName === 'vision')) {
    modelId = (agentSlots.chat || '').trim() || (settings.modelSlots.chat || '').trim();
  }

  if (!modelId || !bridge || typeof bridge.getModelById !== 'function') {
    return { slotName, modelId: modelId || '', model: null };
  }

  const model = bridge.getModelById(modelId, { includeSecrets: !!options.includeSecrets });
  return { slotName, modelId, model: model || null };
}

module.exports = {
  MODEL_SLOT_DEFS,
  MODEL_SLOT_KEYS,
  readAiSettings,
  writeAiSettings,
  sanitizeModelSlots,
  resolveModelSlot
};
