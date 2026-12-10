/**
 * OmniDesk 2.0 提示词管理与模板变量引擎
 * - 持久化在 data/ai/prompts.json
 * - 支持分类、标签、斜杠快捷指令（/review）、版本历史回溯与点路径变量渲染（兼容 3.0 画布）
 */

const crypto = require('crypto');
const { AI_PATHS, ensureAiDirs, readJsonSafe, writeJsonAtomic } = require('../core/paths');
const { renderTemplate } = require('../core/runnable');

const STARTER_PROMPTS = [
  {
    id: 'prm-code-review',
    title: '生产级代码审查',
    slashCommand: 'review',
    category: '开发工程',
    tags: ['代码', '审查', '重构'],
    description: '从正确性、安全边界、性能与可维护性四个维度审查代码并给出重构建议',
    content: '请你作为资深架构师审查以下代码（语言/背景：{{lang}}）：\n\n```\n{{code}}\n```\n\n请按以下结构输出中文报告：\n1. 严重隐患（安全/并发/边界条件）\n2. 架构与可读性改进建议\n3. 优化后的参考实现',
    versions: [],
    createdAt: Date.now(),
    updatedAt: Date.now()
  },
  {
    id: 'prm-summarize',
    title: '长文结构化提炼',
    slashCommand: 'sum',
    category: '阅读写作',
    tags: ['总结', '要点'],
    description: '将冗长文章或会议记录提炼为结论、核心论据与行动项',
    content: '请帮我结构化总结以下内容，输出：\n- 一句话核心结论\n- 3~5 条关键要点\n- 待办行动项（如有）\n\n原文内容：\n{{text}}',
    versions: [],
    createdAt: Date.now(),
    updatedAt: Date.now()
  },
  {
    id: 'prm-polish',
    title: '中文技术文档润色',
    slashCommand: 'polish',
    category: '阅读写作',
    tags: ['润色', '文档'],
    description: '保持原意的前提下让表达更专业、简洁、有条理',
    content: '请帮我润色下面这段文字，使其更专业、清晰且符合中文技术文档规范（语气：{{tone}}）：\n\n{{text}}',
    versions: [],
    createdAt: Date.now(),
    updatedAt: Date.now()
  },
  {
    id: 'prm-task-plan',
    title: '复杂任务分阶段拆解',
    slashCommand: 'plan',
    category: '效率规划',
    tags: ['规划', '拆解'],
    description: '把模糊目标拆解为可执行的里程碑与风险清单',
    content: '我计划完成以下目标：{{goal}}\n当前约束条件：{{constraints}}\n\n请给出分阶段实施路线图、关键技术选型对比与主要风险规避方案。',
    versions: [],
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
];

/**
 * 自动提取模板中的 {{varName}} 变量名列表（排除内置 sys.*）
 */
function extractVariables(content) {
  const vars = [];
  const seen = new Set();
  const str = String(content || '');
  const re = /\{\{\s*([\u4e00-\u9fa5a-zA-Z0-9_.-]+)\s*\}\}/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    const key = m[1];
    if (key.startsWith('sys.') || seen.has(key)) continue;
    seen.add(key);
    vars.push(key);
  }
  return vars;
}

function readPrompts() {
  ensureAiDirs();
  const list = readJsonSafe(AI_PATHS.promptsFile, null);
  if (!Array.isArray(list) || list.length === 0) {
    // 首次为空时写入预置示例提示词（用户可自由修改或删除）
    const seeded = STARTER_PROMPTS.map((p) => ({ ...p, variables: extractVariables(p.content) }));
    if (!Array.isArray(list)) {
      writeJsonAtomic(AI_PATHS.promptsFile, seeded);
      return seeded;
    }
    return list;
  }
  return list;
}

function ensureStarterPromptsIfBrandNew() {
  ensureAiDirs();
  const list = readJsonSafe(AI_PATHS.promptsFile, null);
  if (!Array.isArray(list) || list.length === 0) {
    const seeded = STARTER_PROMPTS.map((p) => ({ ...p, variables: extractVariables(p.content) }));
    writeJsonAtomic(AI_PATHS.promptsFile, seeded);
    return seeded;
  }
  return list;
}

function listPrompts({ category = '', search = '' } = {}) {
  let list = readPrompts();
  if (category && category !== 'all') {
    list = list.filter((p) => p.category === category);
  }
  if (search) {
    const q = search.toLowerCase();
    list = list.filter((p) =>
      String(p.title || '').toLowerCase().includes(q) ||
      String(p.slashCommand || '').toLowerCase().includes(q) ||
      String(p.description || '').toLowerCase().includes(q) ||
      String(p.content || '').toLowerCase().includes(q) ||
      (Array.isArray(p.tags) && p.tags.some((t) => String(t).toLowerCase().includes(q)))
    );
  }
  return list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function getPromptById(id) {
  return readPrompts().find((p) => p.id === id) || null;
}

function sanitizeTags(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((t) => String(t || '').trim()).filter(Boolean))];
  }
  if (typeof raw === 'string') {
    return [...new Set(raw.split(/[,，\s]+/).map((t) => t.trim()).filter(Boolean))];
  }
  return [];
}

function createPrompt(payload = {}) {
  const title = String(payload.title || '').trim();
  const content = String(payload.content || '').trim();
  if (!title) throw new Error('提示词标题不能为空');
  if (!content) throw new Error('提示词内容不能为空');

  const now = Date.now();
  const item = {
    id: 'prm-' + now.toString(36) + '-' + crypto.randomBytes(3).toString('hex'),
    title,
    slashCommand: String(payload.slashCommand || '').trim().replace(/^\/+/, '').toLowerCase(),
    category: String(payload.category || '通用').trim() || '通用',
    tags: sanitizeTags(payload.tags),
    description: String(payload.description || '').trim(),
    content,
    variables: extractVariables(content),
    versions: [],
    createdAt: now,
    updatedAt: now
  };

  const list = readPrompts();
  list.unshift(item);
  writeJsonAtomic(AI_PATHS.promptsFile, list);
  return item;
}

function updatePrompt(id, patch = {}) {
  const list = readPrompts();
  const idx = list.findIndex((p) => p.id === id);
  if (idx < 0) return null;

  const cur = list[idx];
  const nextContent = patch.content !== undefined ? String(patch.content) : cur.content;
  const versions = Array.isArray(cur.versions) ? [...cur.versions] : [];

  // 内容发生变化时自动归档旧版本快照（最多保留 20 个历史版本）
  if (nextContent !== cur.content) {
    versions.unshift({
      content: cur.content,
      savedAt: cur.updatedAt || Date.now(),
      note: String(patch.versionNote || '自动快照').trim()
    });
    if (versions.length > 20) versions.length = 20;
  }

  const updated = {
    ...cur,
    title: patch.title !== undefined ? (String(patch.title).trim() || cur.title) : cur.title,
    slashCommand: patch.slashCommand !== undefined
      ? String(patch.slashCommand || '').trim().replace(/^\/+/, '').toLowerCase()
      : cur.slashCommand,
    category: patch.category !== undefined ? (String(patch.category).trim() || '通用') : cur.category,
    tags: patch.tags !== undefined ? sanitizeTags(patch.tags) : cur.tags,
    description: patch.description !== undefined ? String(patch.description).trim() : cur.description,
    content: nextContent,
    variables: extractVariables(nextContent),
    versions,
    updatedAt: Date.now()
  };

  list[idx] = updated;
  writeJsonAtomic(AI_PATHS.promptsFile, list);
  return updated;
}

function deletePrompt(id) {
  const list = readPrompts();
  const next = list.filter((p) => p.id !== id);
  if (next.length === list.length) return false;
  writeJsonAtomic(AI_PATHS.promptsFile, next);
  return true;
}

function renderPromptById(id, variables = {}) {
  const p = getPromptById(id);
  if (!p) throw new Error('提示词不存在');
  return {
    prompt: p,
    rendered: renderTemplate(p.content, variables)
  };
}

module.exports = {
  ensureStarterPromptsIfBrandNew,
  extractVariables,
  listPrompts,
  getPromptById,
  createPrompt,
  updatePrompt,
  deletePrompt,
  renderPromptById
};
