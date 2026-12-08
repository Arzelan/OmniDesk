/**
 * OmniDesk 3.0 声明式工作流持久化存储（Workflow Store）
 * - 每个工作流以可读 JSON 保存在 data/ai/workflows/<id>.json（原子写入，防损坏）
 * - 内置严格 Schema 归一化与合法性校验，同时兼容手动编排与 AI 对话生成
 * - 首次启动自动预置 3 条可直接试跑的个人效率模板（早报、订阅巡检、深度研报）
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AI_PATHS, ensureAiDirs, readJsonSafe, writeJsonAtomic } = require('../core/paths');

const VALID_STEP_TYPES = new Set(['tool', 'llm', 'agent', 'condition', 'http', 'template', 'notify', 'email']);
const VALID_TRIGGER_TYPES = new Set(['manual', 'cron', 'webhook']);

function slugifyId(raw, fallbackPrefix = 'wf') {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  if (cleaned) return cleaned;
  return `${fallbackPrefix}_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
}

function makeToolNameFromWorkflow(id, customToolName = '') {
  const base = String(customToolName || '').trim() || `wf_${id}`;
  const safe = base
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return safe.startsWith('wf_') ? safe : `wf_${safe || 'custom'}`;
}

/**
 * 递归归一化单个步骤（支持 condition 节点内部嵌套 thenSteps / elseSteps）
 */
function normalizeStep(rawStep, index = 0, usedIds = new Set()) {
  const src = rawStep && typeof rawStep === 'object' ? rawStep : {};
  const type = VALID_STEP_TYPES.has(src.type) ? src.type : 'template';

  let stepId = String(src.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!stepId || usedIds.has(stepId)) {
    let seq = index + 1;
    stepId = `step_${seq}`;
    while (usedIds.has(stepId)) {
      seq += 1;
      stepId = `step_${seq}`;
    }
  }
  usedIds.add(stepId);

  const cfg = src.config && typeof src.config === 'object' ? { ...src.config } : {};

  if (type === 'condition') {
    const thenRaw = Array.isArray(cfg.thenSteps) ? cfg.thenSteps : [];
    const elseRaw = Array.isArray(cfg.elseSteps) ? cfg.elseSteps : [];
    cfg.left = String(cfg.left ?? '');
    cfg.operator = String(cfg.operator || 'not_empty');
    cfg.right = String(cfg.right ?? '');
    cfg.thenSteps = thenRaw.map((st, idx) => normalizeStep(st, idx, usedIds));
    cfg.elseSteps = elseRaw.map((st, idx) => normalizeStep(st, idx, usedIds));
  } else if (type === 'tool') {
    cfg.toolName = String(cfg.toolName || '');
    cfg.arguments = cfg.arguments && typeof cfg.arguments === 'object' ? cfg.arguments : {};
  } else if (type === 'llm') {
    cfg.slot = String(cfg.slot || 'chat');
    cfg.modelId = String(cfg.modelId || '');
    cfg.systemPrompt = String(cfg.systemPrompt || '');
    cfg.prompt = String(cfg.prompt || '');
    cfg.temperature = Number.isFinite(Number(cfg.temperature)) ? Number(cfg.temperature) : 0.6;
    cfg.enableThinking = Boolean(cfg.enableThinking);
  } else if (type === 'agent') {
    cfg.agentId = String(cfg.agentId || 'default');
    cfg.prompt = String(cfg.prompt || '');
    cfg.workspaceDir = String(cfg.workspaceDir || '');
    cfg.maxSteps = Math.max(1, Math.min(12, Number(cfg.maxSteps) || 6));
  } else if (type === 'http') {
    cfg.method = String(cfg.method || 'GET').toUpperCase();
    cfg.url = String(cfg.url || '');
    cfg.headers = cfg.headers && typeof cfg.headers === 'object' ? cfg.headers : {};
    cfg.body = cfg.body !== undefined ? cfg.body : '';
    cfg.timeoutMs = Math.max(1000, Math.min(60000, Number(cfg.timeoutMs) || 15000));
  } else if (type === 'template') {
    cfg.template = String(cfg.template ?? '');
    cfg.parseJson = Boolean(cfg.parseJson);
  } else if (type === 'notify') {
    cfg.title = String(cfg.title || '工作流执行通知');
    cfg.content = String(cfg.content || '');
    cfg.agentId = String(cfg.agentId || 'default');
  } else if (type === 'email') {
    cfg.to = String(cfg.to || '').trim();
    cfg.subject = String(cfg.subject || '📧 OmniDesk 工作流通知');
    cfg.content = String(cfg.content || '');
    cfg.renderMarkdownHtml = cfg.renderMarkdownHtml !== false;
  }

  return {
    id: stepId,
    name: String(src.name || '').trim() || `步骤 ${index + 1}`,
    type,
    enabled: src.enabled !== false,
    onError: src.onError === 'continue' ? 'continue' : 'stop',
    config: cfg
  };
}

/**
 * 归一化完整工作流对象
 */
function normalizeWorkflow(raw, existing = null) {
  const now = Date.now();
  const src = raw && typeof raw === 'object' ? raw : {};
  const id = existing?.id || slugifyId(src.id || src.name, 'wf');

  const trigRaw = src.trigger && typeof src.trigger === 'object' ? src.trigger : {};
  const triggerType = VALID_TRIGGER_TYPES.has(trigRaw.type) ? trigRaw.type : 'manual';
  const webhookToken =
    String(trigRaw.webhookToken || existing?.trigger?.webhookToken || '').trim() ||
    crypto.randomBytes(12).toString('hex');

  const inputsRaw = Array.isArray(src.inputs) ? src.inputs : [];
  const inputs = inputsRaw
    .filter((i) => i && typeof i === 'object' && String(i.key || '').trim())
    .map((i) => ({
      key: String(i.key).trim().replace(/[^a-zA-Z0-9_]/g, '_'),
      label: String(i.label || i.key).trim(),
      type: ['string', 'text', 'number', 'boolean'].includes(i.type) ? i.type : 'string',
      default: i.default !== undefined ? i.default : '',
      required: Boolean(i.required),
      description: String(i.description || '').trim()
    }));

  const usedIds = new Set();
  const stepsRaw = Array.isArray(src.steps) ? src.steps : [];
  const steps = stepsRaw.map((st, idx) => normalizeStep(st, idx, usedIds));

  return {
    id,
    name: String(src.name || '未命名工作流').trim() || '未命名工作流',
    icon: String(src.icon || '⚡').trim().slice(0, 6) || '⚡',
    description: String(src.description || '').trim(),
    enabled: src.enabled !== false,
    exposeAsTool: Boolean(src.exposeAsTool),
    toolName: makeToolNameFromWorkflow(id, src.toolName),
    trigger: {
      type: triggerType,
      cron: String(trigRaw.cron || '0 8 * * *').trim(),
      webhookToken
    },
    inputs,
    steps,
    lastRunId: existing?.lastRunId || src.lastRunId || '',
    lastRunAt: existing?.lastRunAt || Number(src.lastRunAt) || 0,
    lastRunStatus: existing?.lastRunStatus || src.lastRunStatus || '',
    createdAt: existing?.createdAt || Number(src.createdAt) || now,
    updatedAt: now
  };
}

function getWorkflowFilePath(id) {
  const safe = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safe) throw new Error('无效的工作流 ID');
  return path.join(AI_PATHS.workflowsDir, `${safe}.json`);
}

function listWorkflows() {
  ensureAiDirs();
  const files = fs.readdirSync(AI_PATHS.workflowsDir).filter((f) => f.endsWith('.json'));
  const list = [];
  for (const file of files) {
    const data = readJsonSafe(path.join(AI_PATHS.workflowsDir, file), null);
    if (data && data.id) list.push(data);
  }
  list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return list;
}

function getWorkflowById(id) {
  ensureAiDirs();
  try {
    const file = getWorkflowFilePath(id);
    if (!fs.existsSync(file)) return null;
    return readJsonSafe(file, null);
  } catch (_) {
    return null;
  }
}

function createWorkflow(payload = {}) {
  ensureAiDirs();
  const normalized = normalizeWorkflow(payload, null);
  let finalId = normalized.id;
  if (fs.existsSync(getWorkflowFilePath(finalId))) {
    finalId = `${finalId}_${crypto.randomBytes(2).toString('hex')}`;
    normalized.id = finalId;
    normalized.toolName = makeToolNameFromWorkflow(finalId, payload.toolName);
  }
  writeJsonAtomic(getWorkflowFilePath(finalId), normalized);
  return normalized;
}

function updateWorkflow(id, patch = {}) {
  ensureAiDirs();
  const existing = getWorkflowById(id);
  if (!existing) return null;
  const merged = normalizeWorkflow({ ...existing, ...patch, id: existing.id }, existing);
  writeJsonAtomic(getWorkflowFilePath(existing.id), merged);
  return merged;
}

function recordWorkflowRunMeta(id, meta = {}) {
  const existing = getWorkflowById(id);
  if (!existing) return null;
  const updated = {
    ...existing,
    lastRunId: meta.runId || existing.lastRunId || '',
    lastRunAt: meta.startedAt || Date.now(),
    lastRunStatus: meta.status || existing.lastRunStatus || ''
  };
  writeJsonAtomic(getWorkflowFilePath(existing.id), updated);
  return updated;
}

function deleteWorkflow(id) {
  ensureAiDirs();
  const file = getWorkflowFilePath(id);
  if (!fs.existsSync(file)) return false;
  fs.unlinkSync(file);
  return true;
}

/**
 * 首次初始化时预置 3 条开箱即用的生产级个人效率工作流
 */
function ensureStarterWorkflows() {
  ensureAiDirs();
  const existing = listWorkflows();
  if (existing.length > 0) return;

  const starters = [
    {
      id: 'wf_morning_brief',
      name: '每日个人早报',
      icon: '☀️',
      description: '自动汇总待办提醒与近期随手记，由 AI 提炼今日重点行动清单并推送到主动收件箱（同时已暴露为 2.0 Agent 工具）。',
      enabled: true,
      exposeAsTool: true,
      toolName: 'wf_morning_brief',
      trigger: { type: 'manual', cron: '0 8 * * *' },
      inputs: [
        { key: 'focus', label: '今日关注重点', type: 'string', default: '工作优先级与临期事项', required: false, description: '可选，提示 AI 重点突出哪类信息' }
      ],
      steps: [
        {
          id: 'step_reminders',
          name: '读取待办定时提醒',
          type: 'tool',
          config: { toolName: 'omnidesk_list_reminders', arguments: { status: 'pending', limit: 15 } }
        },
        {
          id: 'step_memos',
          name: '读取近期随手记',
          type: 'tool',
          config: { toolName: 'omnidesk_search_memos', arguments: { limit: 8 } }
        },
        {
          id: 'step_summary',
          name: 'AI 生成结构化早报',
          type: 'llm',
          config: {
            slot: 'chat',
            systemPrompt: '你是高效克制的个人助理。请根据提供的待办提醒与随手记，输出一份简洁清晰的 Markdown 每日早报，包含：1）今日必做 Top 3；2）待跟进随手记；3）一句简短建议。',
            prompt: '当前日期：{{sys.date}}\n用户关注重点：{{input.focus}}\n\n【待办提醒】\n{{step_reminders}}\n\n【近期随手记】\n{{step_memos}}',
            temperature: 0.4,
            enableThinking: false
          }
        },
        {
          id: 'step_notify',
          name: '推送早报至收件箱',
          type: 'notify',
          config: {
            title: '☀️ {{sys.date}} 每日个人早报',
            content: '{{step_summary.content}}'
          }
        }
      ]
    },
    {
      id: 'wf_sub_audit',
      name: '订阅与资产巡检',
      icon: '💳',
      description: '自动拉取软件/VPN 订阅与物品资产数据，经条件判断后由 AI 梳理即将到期项与月度支出优化建议。',
      enabled: true,
      exposeAsTool: true,
      toolName: 'wf_sub_audit',
      trigger: { type: 'manual', cron: '0 9 * * 1' },
      inputs: [
        { key: 'days', label: '预警天数窗口', type: 'number', default: 30, required: false, description: '重点关注多少天内到期的订阅' }
      ],
      steps: [
        {
          id: 'step_subs',
          name: '拉取订阅与资产清单',
          type: 'tool',
          config: { toolName: 'omnidesk_list_subscriptions', arguments: {} }
        },
        {
          id: 'step_check',
          name: '检查是否存在订阅数据',
          type: 'condition',
          config: {
            left: '{{step_subs}}',
            operator: 'not_empty',
            right: '',
            thenSteps: [
              {
                id: 'step_audit_llm',
                name: 'AI 评估到期风险与支出',
                type: 'llm',
                config: {
                  slot: 'chat',
                  systemPrompt: '你是细心的个人财务与订阅管家，请基于订阅数据输出到期预警表与精简建议。',
                  prompt: '今天是 {{sys.date}}，请重点排查未来 {{input.days}} 天内到期的订阅项目，并给出精简建议：\n{{step_subs}}',
                  temperature: 0.3
                }
              },
              {
                id: 'step_audit_notify',
                name: '推送巡检报告',
                type: 'notify',
                config: {
                  title: '💳 {{sys.date}} 订阅巡检报告',
                  content: '{{step_audit_llm.content}}'
                }
              }
            ],
            elseSteps: [
              {
                id: 'step_empty_tpl',
                name: '无数据提示',
                type: 'template',
                config: { template: '当前未查询到订阅数据，无需生成巡检报告。' }
              }
            ]
          }
        }
      ]
    },
    {
      id: 'wf_agent_research',
      name: '深度主题研报（Agent + 模板）',
      icon: '🧠',
      description: '演示“Workflow 控骨架，2.0 Agent 做大脑”：先由默认小助手自主多步调研，再用确定性模板格式化归档输出。',
      enabled: true,
      exposeAsTool: false,
      toolName: 'wf_agent_research',
      trigger: { type: 'manual', cron: '0 20 * * 5' },
      inputs: [
        { key: 'topic', label: '研究主题', type: 'string', default: '梳理我近期随手记中的高频技术思考', required: true, description: '交给 2.0 小助手深度调研的问题或主题' }
      ],
      steps: [
        {
          id: 'step_agent',
          name: '调用 2.0 小助手自主调研',
          type: 'agent',
          config: {
            agentId: 'default',
            prompt: '请围绕主题「{{input.topic}}」按需调用本地数据或工具展开调研，输出条理清晰的核心结论与行动建议。',
            maxSteps: 6
          }
        },
        {
          id: 'step_format',
          name: '确定性模板封装输出',
          type: 'template',
          config: {
            template: '# 主题研报：{{input.topic}}\n- 生成日期：{{sys.date}} {{sys.time}}\n- 工具调用次数：{{step_agent.toolCallsCount}}\n\n---\n\n{{step_agent.content}}'
          }
        }
      ]
    }
  ];

  for (const tpl of starters) {
    createWorkflow(tpl);
  }
}

module.exports = {
  VALID_STEP_TYPES,
  VALID_TRIGGER_TYPES,
  normalizeWorkflow,
  normalizeStep,
  listWorkflows,
  getWorkflowById,
  createWorkflow,
  updateWorkflow,
  recordWorkflowRunMeta,
  deleteWorkflow,
  ensureStarterWorkflows
};
