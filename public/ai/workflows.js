/**
 * OmniDesk 3.0 自动化工作流前端 Studio（所见即所得流程图 + 右侧人话配置抽屉 + 场景模板与 3 步向导）
 * - 居中精简竖向流程图：每张卡片只展示图标、名称与人话摘要，节点间带 `+` 号随时插入积木
 * - 右侧双 Tab 抽屉：点节点自动展示极简中文表单（工具 Schema 自动表单化、定时可视化选择器、高级参数折叠、下拉一键引用前步结果）
 * - 零门槛创建向导：6 大场景模板一键套用 + 3 步填空自动装配 + AI 一句话生成/改写
 */

import { $, $$, escapeHtml, fetchJson, formatTime, showToast } from './api.js';

const STEP_META = {
  tool:      { icon: '🔧', label: '查数据 / 调工具', desc: '读取随手记、提醒、订阅、邮件或调用 MCP 工具' },
  llm:       { icon: '🤖', label: 'AI 智能处理',     desc: '让大模型总结、提炼、翻译、打分或写报告' },
  agent:     { icon: '🧠', label: '2.0 小助手执行',  desc: '交给具备记忆与工具权限的小助手自主完成复杂任务' },
  condition: { icon: '🔀', label: '条件分叉',        desc: '按结果是否为空或包含关键词分两条路线执行' },
  http:      { icon: '🌐', label: 'HTTP 网页/接口',  desc: '请求外部 API、抓网页数据或调用 Webhook' },
  template:  { icon: '🧩', label: '文本排版模板',    desc: '零 Token 确定性拼接格式化文本或 JSON' },
  notify:    { icon: '📬', label: '推送到收件箱',    desc: '发送至 OmniDesk 统一消息收件箱与小宠物联动' },
  email:     { icon: '📧', label: '发到提醒邮箱',    desc: '通过已配置 SMTP 自动转为精美 HTML 邮件发出' }
};

const OPERATORS = [
  { value: 'not_empty', label: '有内容（不为空）' },
  { value: 'is_empty', label: '没有内容（为空）' },
  { value: 'contains', label: '包含文字' },
  { value: 'not_contains', label: '不包含文字' },
  { value: 'equals', label: '完全等于' },
  { value: 'not_equals', label: '不等于' },
  { value: 'gt', label: '数值大于 (>)' },
  { value: 'lt', label: '数值小于 (<)' },
  { value: 'regex', label: '匹配正则' }
];

const BUILTIN_SCENARIO_TEMPLATES = [
  {
    badge: '最受欢迎',
    icon: '☀️',
    name: '每日早报（收件箱 + 邮箱双推送）',
    desc: '每天早上 8 点汇总待办提醒和近期随手记，生成今日必做 Top 3，同时推到收件箱和提醒邮箱。',
    workflow: {
      name: '每日个人早报（双推送）',
      icon: '☀️',
      description: '汇总待办提醒与近期随手记，生成简洁早报推送至收件箱与提醒邮箱',
      enabled: true,
      exposeAsTool: true,
      trigger: { type: 'cron', cron: '0 8 * * *' },
      inputs: [{ key: 'focus', label: '今日重点关注', type: 'string', default: '工作优先级与临期事项', required: false }],
      steps: [
        { id: 'step_reminders', name: '读取待办提醒', type: 'tool', config: { toolName: 'omnidesk_list_reminders', arguments: { status: 'pending', limit: 15 } } },
        { id: 'step_memos', name: '读取近期随手记', type: 'tool', config: { toolName: 'omnidesk_search_memos', arguments: { limit: 8 } } },
        {
          id: 'step_summary',
          name: 'AI 汇总每日早报',
          type: 'llm',
          config: {
            slot: 'chat',
            systemPrompt: '你是高效克制的个人助理，请输出结构化 Markdown 早报：1）今日必做 Top 3；2）待跟进随手记；3）一句建议。',
            prompt: '日期：{{sys.date}}\n重点：{{input.focus}}\n\n【待办提醒】\n{{step_reminders}}\n\n【近期随手记】\n{{step_memos}}',
            temperature: 0.4
          }
        },
        { id: 'step_inbox', name: '推送至收件箱', type: 'notify', config: { title: '☀️ {{sys.date}} 每日早报', content: '{{step_summary.content}}' } },
        { id: 'step_email', name: '发送到提醒邮箱', type: 'email', config: { to: '', subject: '☀️ {{sys.date}} 每日个人早报', content: '{{step_summary.content}}', renderMarkdownHtml: true } }
      ]
    }
  },
  {
    badge: '省钱防忘',
    icon: '💳',
    name: '每周订阅到期巡检预警',
    desc: '每周一早上 9 点检查软件与 VPN 订阅，筛出 30 天内到期项并给精简建议。',
    workflow: {
      name: '每周订阅到期巡检',
      icon: '💳',
      description: '自动排查近期到期的软件与 VPN 订阅并推送预警报告',
      enabled: true,
      exposeAsTool: true,
      trigger: { type: 'cron', cron: '0 9 * * 1' },
      inputs: [{ key: 'days', label: '预警天数', type: 'number', default: 30, required: false }],
      steps: [
        { id: 'step_subs', name: '拉取订阅清单', type: 'tool', config: { toolName: 'omnidesk_list_subscriptions', arguments: {} } },
        {
          id: 'step_audit',
          name: 'AI 评估到期风险',
          type: 'llm',
          config: {
            slot: 'chat',
            systemPrompt: '你是细心的订阅管家，请用 Markdown 表格列出即将到期的项目并给出续费/精简建议。',
            prompt: '今天是 {{sys.date}}，请重点检查未来 {{input.days}} 天内到期的订阅：\n{{step_subs}}',
            temperature: 0.3
          }
        },
        { id: 'step_notify', name: '推送巡检报告', type: 'notify', config: { title: '💳 {{sys.date}} 订阅巡检报告', content: '{{step_audit.content}}' } }
      ]
    }
  },
  {
    badge: '打工人必备',
    icon: '📝',
    name: '周五随手记自动整理周报',
    desc: '每周五 18:00 汇总近期随手记，自动提炼成「本周成果 / 下周计划 / 风险点」发到邮箱。',
    workflow: {
      name: '周五随手记自动周报',
      icon: '📝',
      description: '汇总近期随手记并自动整理为结构化周报',
      enabled: true,
      exposeAsTool: true,
      trigger: { type: 'cron', cron: '0 18 * * 5' },
      inputs: [{ key: 'tag', label: '按标签筛选（可留空）', type: 'string', default: '', required: false }],
      steps: [
        { id: 'step_memos', name: '检索近期随手记', type: 'tool', config: { toolName: 'omnidesk_search_memos', arguments: { tag: '{{input.tag}}', limit: 20 } } },
        {
          id: 'step_weekly',
          name: 'AI 生成结构化周报',
          type: 'llm',
          config: {
            slot: 'chat',
            systemPrompt: '请将用户的零散随手记整理成一份可直接汇报的周报，包含：一、本周核心成果；二、进行中与待办；三、下周重点计划。',
            prompt: '周报日期：{{sys.date}}\n\n【近期随手记】\n{{step_memos}}',
            temperature: 0.45
          }
        },
        { id: 'step_notify', name: '推送周报到收件箱', type: 'notify', config: { title: '📝 {{sys.date}} 本周工作周报', content: '{{step_weekly.content}}' } }
      ]
    }
  },
  {
    badge: '2.0 联动',
    icon: '🧠',
    name: '2.0 小助手深度主题研报',
    desc: '输入任意主题，交给 2.0 小助手自主调工具/查记忆深度调研，再按模板输出整洁研报。',
    workflow: {
      name: '主题深度研报助手',
      icon: '🧠',
      description: '调用 2.0 小助手自主检索与分析并输出结构化主题研报',
      enabled: true,
      exposeAsTool: false,
      trigger: { type: 'manual', cron: '0 20 * * 5' },
      inputs: [{ key: 'topic', label: '研究主题', type: 'string', default: '梳理我近期随手记里的技术想法', required: true }],
      steps: [
        { id: 'step_agent', name: '2.0 小助手自主调研', type: 'agent', config: { agentId: 'default', prompt: '请围绕主题「{{input.topic}}」按需调用工具与记忆展开深入调研，给出清晰结论与建议。', maxSteps: 6 } },
        { id: 'step_tpl', name: '排版封装研报', type: 'template', config: { template: '# 研报：{{input.topic}}\n- 生成时间：{{sys.date}} {{sys.time}}\n\n---\n\n{{step_agent.content}}' } },
        { id: 'step_notify', name: '推送到收件箱', type: 'notify', config: { title: '🧠 研报：{{input.topic}}', content: '{{step_tpl.text}}' } }
      ]
    }
  },
  {
    badge: '邮箱自动化',
    icon: '📨',
    name: '未读邮件核心要点速递',
    desc: '拉取最近未读邮件，由 AI 提取重要发件人、紧急待办与无需理会的通知，一键推送摘要。',
    workflow: {
      name: '未读邮件核心要点速递',
      icon: '📨',
      description: '拉取近期未读邮件并提炼核心行动项',
      enabled: true,
      exposeAsTool: true,
      trigger: { type: 'manual', cron: '0 9 * * 1-5' },
      inputs: [{ key: 'limit', label: '拉取封数', type: 'number', default: 10, required: false }],
      steps: [
        { id: 'step_mail', name: '拉取最近未读邮件', type: 'tool', config: { toolName: 'omnidesk_email_list', arguments: { unreadOnly: true, limit: '{{input.limit}}' } } },
        {
          id: 'step_digest',
          name: 'AI 提炼邮件重点',
          type: 'llm',
          config: {
            slot: 'chat',
            systemPrompt: '请按「🔴 紧急需回复 / 🟡 待办事项 / ⚪ 一般通知」三类总结邮件列表，简洁明了。',
            prompt: '今天是 {{sys.date}}，以下是未读邮件清单：\n{{step_mail}}',
            temperature: 0.3
          }
        },
        { id: 'step_notify', name: '推送邮件速递', type: 'notify', config: { title: '📨 {{sys.date}} 未读邮件重点', content: '{{step_digest.content}}' } }
      ]
    }
  },
  {
    badge: '外部数据',
    icon: '🌐',
    name: '外部接口 / 网页定时摘要',
    desc: '定时请求一个 HTTP JSON/文本地址，让 AI 提炼重点变化并通知你。',
    workflow: {
      name: '外部接口定时摘要',
      icon: '🌐',
      description: '请求指定 URL 并由 AI 提炼核心要点',
      enabled: true,
      exposeAsTool: false,
      trigger: { type: 'manual', cron: '0 9 * * *' },
      inputs: [{ key: 'url', label: '目标网址 / API', type: 'string', default: 'https://api.github.com/zen', required: true }],
      steps: [
        { id: 'step_http', name: '请求外部数据', type: 'http', config: { method: 'GET', url: '{{input.url}}', headers: {}, body: '' } },
        { id: 'step_llm', name: 'AI 解读与翻译', type: 'llm', config: { slot: 'chat', systemPrompt: '请用简洁中文解读以下接口返回内容的核心含义。', prompt: '{{step_http.text}}', temperature: 0.5 } },
        { id: 'step_notify', name: '推送解读结果', type: 'notify', config: { title: '🌐 外部数据摘要', content: '{{step_llm.content}}' } }
      ]
    }
  }
];

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function getVarExprForStep(step) {
  if (!step) return '';
  if (step.type === 'llm' || step.type === 'agent') return `{{${step.id}.content}}`;
  if (step.type === 'template') return `{{${step.id}.text}}`;
  if (step.type === 'http') return `{{${step.id}.text}}`;
  return `{{${step.id}}}`;
}

/**
 * 把 5 位 Cron 表达式翻译成大白话
 */
function describeCron(cronExpr) {
  const s = String(cronExpr || '').trim();
  const parts = s.split(/\s+/);
  if (parts.length !== 5) return s || '定时执行';
  const [m, h, dom, mon, dow] = parts;
  const pad = (v) => String(v).padStart(2, '0');
  if (m.startsWith('*/') && h === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `每隔 ${m.slice(2)} 分钟`;
  }
  if (/^\d+$/.test(m) && /^\d+$/.test(h) && dom === '*' && mon === '*') {
    const hm = `${pad(h)}:${pad(m)}`;
    if (dow === '*') return `每天 ${hm}`;
    if (dow === '1-5') return `每个工作日 ${hm}`;
    const weekMap = { '0': '周日', '7': '周日', '1': '周一', '2': '周二', '3': '周三', '4': '周四', '5': '周五', '6': '周六' };
    if (weekMap[dow]) return `每${weekMap[dow]} ${hm}`;
  }
  return `定时 (${s})`;
}

/**
 * 解析 Cron 为可视化表单状态
 */
function parseCronToVisual(cronExpr) {
  const parts = String(cronExpr || '0 8 * * *').trim().split(/\s+/);
  if (parts.length !== 5) return { mode: 'custom', time: '08:00', dow: '1', intervalMin: 30 };
  const [m, h, dom, mon, dow] = parts;
  const pad = (v) => String(v).padStart(2, '0');
  if (m.startsWith('*/') && h === '*' && dom === '*' && mon === '*' && dow === '*') {
    return { mode: 'interval', time: '08:00', dow: '1', intervalMin: Number(m.slice(2)) || 30 };
  }
  if (/^\d+$/.test(m) && /^\d+$/.test(h) && dom === '*' && mon === '*') {
    const time = `${pad(h)}:${pad(m)}`;
    if (dow === '*') return { mode: 'daily', time, dow: '1', intervalMin: 30 };
    if (dow === '1-5') return { mode: 'workdays', time, dow: '1', intervalMin: 30 };
    if (/^[0-7]$/.test(dow)) return { mode: 'weekly', time, dow: dow === '7' ? '0' : dow, intervalMin: 30 };
  }
  return { mode: 'custom', time: '08:00', dow: '1', intervalMin: 30 };
}

function buildCronFromVisual(mode, time = '08:00', dow = '1', intervalMin = 30) {
  const [hh = '8', mm = '0'] = String(time || '08:00').split(':');
  const h = Number(hh) || 0;
  const m = Number(mm) || 0;
  if (mode === 'daily') return `${m} ${h} * * *`;
  if (mode === 'workdays') return `${m} ${h} * * 1-5`;
  if (mode === 'weekly') return `${m} ${h} * * ${dow}`;
  if (mode === 'interval') return `*/${Math.max(1, Math.min(59, Number(intervalMin) || 30))} * * * *`;
  return `${m} ${h} * * *`;
}

function createDefaultStep(type, seq = 1, prevStep = null) {
  const id = `step_${type}_${seq}_${Math.random().toString(36).slice(2, 5)}`;
  const meta = STEP_META[type] || STEP_META.template;
  const prevVar = getVarExprForStep(prevStep);
  const base = { id, name: `${meta.label}`, type, enabled: true, onError: 'stop', config: {} };

  if (type === 'tool') {
    base.name = '读取待办提醒';
    base.config = { toolName: 'omnidesk_list_reminders', arguments: { status: 'pending', limit: 15 } };
  } else if (type === 'llm') {
    base.name = 'AI 智能总结';
    base.config = {
      slot: 'chat',
      modelId: '',
      systemPrompt: '你是高效克制的个人助理，请输出清晰易读的 Markdown 结论。',
      prompt: prevVar ? `请根据以下内容整理核心要点与行动建议：\n\n${prevVar}` : '请帮我整理以下内容：',
      temperature: 0.5,
      enableThinking: false
    };
  } else if (type === 'agent') {
    base.name = '2.0 小助手执行';
    base.config = {
      agentId: 'default',
      prompt: prevVar ? `请基于以下前置信息展开深入处理：\n${prevVar}` : '请帮我完成以下任务：',
      workspaceDir: '',
      maxSteps: 6
    };
  } else if (type === 'condition') {
    base.name = '条件判断分叉';
    base.config = { left: prevVar || '', operator: 'not_empty', right: '', thenSteps: [], elseSteps: [] };
  } else if (type === 'http') {
    base.name = '请求外部接口';
    base.config = { method: 'GET', url: 'https://', headers: {}, body: '', timeoutMs: 15000 };
  } else if (type === 'template') {
    base.name = '整理排版输出';
    base.config = { template: prevVar ? `# 结果汇总 ({{sys.date}})\n\n${prevVar}` : '', parseJson: false };
  } else if (type === 'notify') {
    base.name = '推送到收件箱';
    base.config = { title: '⚡ {{sys.date}} 工作流通知', content: prevVar || '', agentId: 'default' };
  } else if (type === 'email') {
    base.name = '发送到提醒邮箱';
    base.config = { to: '', subject: '📧 {{sys.date}} OmniDesk 工作流报告', content: prevVar || '', renderMarkdownHtml: true };
  }
  return base;
}

export function createWorkflowsModule({ onStatusChanged, ensureVaultUnlocked }) {
  const state = {
    workflows: [],
    current: null,
    isNewDraft: false,
    selectedTarget: 'trigger', // 'trigger' | step pathKey e.g. '0' | '1.then.0'
    drawerTab: 'config',       // 'config' | 'runs'
    pendingInsertTarget: null, // { listPath: '' | '1.then' | '1.else', insertIndex: number }
    tools: [],
    agents: [],
    models: [],
    runs: [],
    selectedRunId: '',
    runningRunId: '',
    stepLiveStatus: {}
  };

  /* ==================== 数据加载 ==================== */

  async function loadDependencies() {
    try {
      const [toolRes, agentRes, modelRes] = await Promise.all([
        fetchJson('/api/ai/tools').catch(() => ({ tools: [] })),
        fetchJson('/api/ai/agents').catch(() => ({ agents: [] })),
        fetchJson('/api/ai/models').catch(() => ({ models: [] }))
      ]);
      state.tools = (toolRes.tools || []).filter((t) => t.source !== 'workflow');
      state.agents = agentRes.agents || [];
      state.models = modelRes.models || [];
    } catch (_) {}
  }

  async function loadAll(selectId = '') {
    await loadDependencies();
    const res = await fetchJson('/api/ai/workflows');
    state.workflows = res.workflows || [];
    renderList();

    const targetId = selectId || state.current?.id || state.workflows[0]?.id || '';
    if (targetId) {
      const found = state.workflows.find((w) => w.id === targetId);
      if (found) {
        selectWorkflow(found, false);
        setTimeout(() => startWorkflowTour(false), 320);
        return;
      }
    }
    if (!state.workflows.length && !state.current) {
      $('#wf-empty-state')?.classList.remove('hidden');
      $('#wf-canvas-wrap')?.classList.add('hidden');
    }
    setTimeout(() => startWorkflowTour(false), 320);
  }

  async function loadRuns(workflowId) {
    if (!workflowId || state.isNewDraft) {
      state.runs = [];
      renderRunsList();
      return;
    }
    try {
      const res = await fetchJson(`/api/ai/workflows/${encodeURIComponent(workflowId)}/runs?limit=15`);
      state.runs = res.runs || [];
      renderRunsList();
      if (state.runs.length && (!state.selectedRunId || !state.runs.some((r) => r.runId === state.selectedRunId))) {
        await loadRunDetail(state.runs[0].runId);
      } else if (!state.runs.length) {
        $('#wf-run-waterfall').innerHTML =
          '<div class="text-xs text-muted" style="padding:18px; text-align:center;">暂无历史记录，点上方「▶ 试跑」立刻看效果。</div>';
        $('#wf-run-summary').textContent = '';
      }
    } catch (_) {}
  }

  async function loadRunDetail(runId) {
    if (!runId) return;
    state.selectedRunId = runId;
    renderRunsList();
    try {
      const res = await fetchJson(`/api/ai/workflows/runs/${encodeURIComponent(runId)}`);
      renderWaterfall(res.detail);
    } catch (err) {
      showToast(`读取执行详情失败: ${err.message}`);
    }
  }

  /* ==================== 路径与前置变量解析 ==================== */

  function resolveStepContainer(pathKey) {
    if (!state.current || !pathKey || pathKey === 'trigger') return null;
    const parts = String(pathKey).split('.');
    let list = state.current.steps;
    for (let i = 0; i < parts.length - 1; i++) {
      const token = parts[i];
      if (token === 'then' || token === 'else') continue;
      const idx = Number(token);
      const step = list[idx];
      if (!step) return null;
      const nextToken = parts[i + 1];
      if (nextToken === 'then') {
        if (!Array.isArray(step.config.thenSteps)) step.config.thenSteps = [];
        list = step.config.thenSteps;
      } else if (nextToken === 'else') {
        if (!Array.isArray(step.config.elseSteps)) step.config.elseSteps = [];
        list = step.config.elseSteps;
      }
    }
    const index = Number(parts[parts.length - 1]);
    return { list, index, step: list[index] };
  }

  function resolveListByPath(listPath) {
    if (!state.current) return null;
    if (!listPath) {
      if (!Array.isArray(state.current.steps)) state.current.steps = [];
      return state.current.steps;
    }
    const parts = String(listPath).split('.');
    const side = parts.pop();
    const target = resolveStepContainer(parts.join('.'));
    if (!target?.step) return null;
    const key = side === 'then' ? 'thenSteps' : 'elseSteps';
    if (!Array.isArray(target.step.config[key])) target.step.config[key] = [];
    return target.step.config[key];
  }

  function collectVariableOptions(excludeStepId = '') {
    const opts = [
      { expr: '{{sys.date}}', label: '📅 今日日期' },
      { expr: '{{sys.time}}', label: '🕒 当前时间' }
    ];
    for (const inp of state.current?.inputs || []) {
      if (inp.key) opts.push({ expr: `{{input.${inp.key}}}`, label: `📥 输入：${inp.label || inp.key}` });
    }
    let seq = 0;
    const walk = (steps) => {
      for (const s of steps || []) {
        seq++;
        if (s.id !== excludeStepId) {
          const meta = STEP_META[s.type] || STEP_META.template;
          opts.push({ expr: getVarExprForStep(s), label: `${meta.icon} 第 ${seq} 步·${s.name} 的结果` });
        }
        if (s.type === 'condition') {
          walk(s.config?.thenSteps || []);
          walk(s.config?.elseSteps || []);
        }
      }
    };
    walk(state.current?.steps || []);
    return opts;
  }

  function buildVarSelectHtml(targetFieldId, excludeStepId = '') {
    const opts = collectVariableOptions(excludeStepId);
    return `
      <select class="wf-var-insert-select" data-insert-for="${escapeHtml(targetFieldId)}" title="选择前面步骤的结果自动插入">
        <option value="">+ 引用前步结果 ▾</option>
        ${opts.map((o) => `<option value="${escapeHtml(o.expr)}">${escapeHtml(o.label)}</option>`).join('')}
      </select>
    `;
  }

  /* ==================== 人话摘要生成器 ==================== */

  function describeTrigger(wf) {
    if (!wf) return '';
    const t = wf.trigger?.type || 'manual';
    if (t === 'cron') return `⏱ ${describeCron(wf.trigger?.cron)} 自动执行`;
    if (t === 'webhook') return '🔗 外部 Webhook HTTP 触发';
    return wf.exposeAsTool ? '▶ 手动运行 / 2.0 小助手随时调用' : '▶ 点击试跑按钮手动运行';
  }

  function describeStep(step) {
    const cfg = step.config || {};
    if (step.type === 'tool') {
      const t = state.tools.find((x) => x.name === cfg.toolName);
      return t ? `${t.displayName || t.name}` : `调用工具：${cfg.toolName || '未选择'}`;
    }
    if (step.type === 'llm') {
      const txt = String(cfg.prompt || '').replace(/\s+/g, ' ').trim();
      return txt ? txt.slice(0, 44) + (txt.length > 44 ? '…' : '') : '尚未填写让 AI 做什么';
    }
    if (step.type === 'agent') {
      const ag = state.agents.find((a) => a.id === cfg.agentId);
      return `交给「${ag?.name || cfg.agentId || '默认小助手'}」自主完成`;
    }
    if (step.type === 'condition') {
      const opObj = OPERATORS.find((o) => o.value === cfg.operator);
      return `如果 ${cfg.left || '某值'} ${opObj?.label || cfg.operator} ${cfg.right || ''}`.trim();
    }
    if (step.type === 'http') {
      return `${cfg.method || 'GET'} ${cfg.url || '未填写地址'}`;
    }
    if (step.type === 'template') {
      const txt = String(cfg.template || '').replace(/\s+/g, ' ').trim();
      return txt ? txt.slice(0, 42) + (txt.length > 42 ? '…' : '') : '零 Token 文本排版';
    }
    if (step.type === 'notify') {
      return `标题：${cfg.title || '工作流通知'}`;
    }
    if (step.type === 'email') {
      return `发往：${cfg.to || '系统已配置提醒邮箱'} · ${cfg.subject || ''}`;
    }
    return '';
  }

  /* ==================== 渲染：左栏列表 + 中栏流程图 ==================== */

  function renderList() {
    const box = $('#wf-list');
    const badge = $('#wf-count-badge');
    if (badge) badge.textContent = `${state.workflows.length} 条`;
    if (!box) return;

    if (!state.workflows.length) {
      box.innerHTML = '<div class="text-xs text-muted" style="padding:14px; text-align:center;">暂无工作流，点顶部「✨ + 新建 / 选模板」开始。</div>';
      return;
    }

    box.innerHTML = state.workflows
      .map((wf) => {
        const active = state.current && state.current.id === wf.id && !state.isNewDraft;
        const trig =
          wf.trigger?.type === 'cron'
            ? `<span class="wf-tag cron">⏱ ${escapeHtml(describeCron(wf.trigger.cron))}</span>`
            : '<span class="wf-tag">▶ 手动</span>';
        const st =
          wf.lastRunStatus === 'completed'
            ? '<span class="wf-tag ok">✓</span>'
            : wf.lastRunStatus === 'failed'
              ? '<span class="wf-tag err">✕</span>'
              : '';
        return `
          <div class="wf-list-item ${active ? 'active' : ''}" data-wf-id="${escapeHtml(wf.id)}">
            <div class="row-between" style="gap:4px; margin-bottom:4px;">
              <strong class="truncate" style="font-size:12.5px;">${escapeHtml(wf.icon || '⚡')} ${escapeHtml(wf.name)}</strong>
              ${st}
            </div>
            <div class="row" style="gap:4px; flex-wrap:wrap;">
              ${trig}
              ${wf.exposeAsTool ? '<span class="wf-tag tool">🤖工具</span>' : ''}
              ${wf.enabled === false ? '<span class="wf-tag">停用</span>' : ''}
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderFlowHeader() {
    if (!state.current) return;
    if ($('#wf-header-icon')) $('#wf-header-icon').textContent = state.current.icon || '⚡';
    if ($('#wf-header-name')) $('#wf-header-name').textContent = state.current.name || '未命名工作流';
    if ($('#wf-header-sub')) {
      const stepCount = (state.current.steps || []).length;
      $('#wf-header-sub').textContent = `${describeTrigger(state.current)} · 共 ${stepCount} 个主步骤${state.isNewDraft ? '（未保存草稿）' : ''}`;
    }
    if ($('#wf-enabled')) $('#wf-enabled').checked = state.current.enabled !== false;
  }

  function renderFlowNodeHtml(step, idx, total, listPath = '') {
    const pathKey = listPath ? `${listPath}.${idx}` : `${idx}`;
    const meta = STEP_META[step.type] || STEP_META.template;
    const selected = state.selectedTarget === pathKey;
    const live = state.stepLiveStatus[step.id] || '';
    const liveBadge =
      live === 'running'
        ? '<span class="wf-tag cron">⏳</span>'
        : live === 'completed'
          ? '<span class="wf-tag ok">✓</span>'
          : live === 'failed'
            ? '<span class="wf-tag err">✕</span>'
            : '';

    let branchHtml = '';
    if (step.type === 'condition') {
      const thenSteps = Array.isArray(step.config?.thenSteps) ? step.config.thenSteps : [];
      const elseSteps = Array.isArray(step.config?.elseSteps) ? step.config.elseSteps : [];
      branchHtml = `
        <div class="wf-flow-branch-box">
          <div class="wf-flow-branch-lane then-lane">
            <div class="text-xs fw-600" style="color:var(--success);">✅ 满足时执行</div>
            ${thenSteps.map((st, i) => renderFlowNodeHtml(st, i, thenSteps.length, `${pathKey}.then`)).join('') || '<div class="text-xs text-muted">无步骤</div>'}
            <button type="button" class="wf-end-add-btn" style="padding:4px 8px; font-size:11px;" data-open-picker="${pathKey}.then" data-insert-idx="${thenSteps.length}">+ 加分支步骤</button>
          </div>
          <div class="wf-flow-branch-lane else-lane">
            <div class="text-xs fw-600" style="color:var(--warning);">❌ 不满足时执行</div>
            ${elseSteps.map((st, i) => renderFlowNodeHtml(st, i, elseSteps.length, `${pathKey}.else`)).join('') || '<div class="text-xs text-muted">无步骤</div>'}
            <button type="button" class="wf-end-add-btn" style="padding:4px 8px; font-size:11px;" data-open-picker="${pathKey}.else" data-insert-idx="${elseSteps.length}">+ 加分支步骤</button>
          </div>
        </div>
      `;
    }

    return `
      <div class="wf-node-card ${selected ? 'is-selected' : ''} ${live ? 'is-' + live : ''}" data-select-node="${pathKey}" data-step-id="${escapeHtml(step.id)}" data-step-type="${escapeHtml(step.type)}">
        <div class="row-between" style="gap:8px; align-items:center;">
          <div class="row" style="gap:9px; min-width:0; flex:1; align-items:center;">
            <span class="wf-node-icon">${meta.icon}</span>
            <div style="min-width:0; flex:1;">
              <div class="row" style="gap:5px; align-items:center;">
                <strong class="truncate" style="font-size:13px;">${escapeHtml(step.name)}</strong>
                ${liveBadge}
              </div>
              <div class="text-xs text-muted truncate" style="margin-top:2px;">${escapeHtml(describeStep(step))}</div>
            </div>
          </div>
          <div class="wf-node-actions">
            <button type="button" class="wf-node-mini-btn" data-move-step="${pathKey}" data-dir="-1" ${idx === 0 ? 'disabled' : ''} title="上移">↑</button>
            <button type="button" class="wf-node-mini-btn" data-move-step="${pathKey}" data-dir="1" ${idx === total - 1 ? 'disabled' : ''} title="下移">↓</button>
            <button type="button" class="wf-node-mini-btn" data-del-step="${pathKey}" style="color:var(--error);" title="删除步骤">✕</button>
          </div>
        </div>
        ${branchHtml}
      </div>
    `;
  }

  function renderFlowchart() {
    const box = $('#wf-flow-nodes');
    if (!box || !state.current) return;
    renderFlowHeader();

    const triggerSelected = state.selectedTarget === 'trigger';
    const inpCount = (state.current.inputs || []).length;
    const triggerCard = `
      <div class="wf-node-card is-trigger ${triggerSelected ? 'is-selected' : ''}" data-select-node="trigger">
        <div class="row" style="gap:10px; align-items:center;">
          <span class="wf-node-icon">${escapeHtml(state.current.icon || '⚡')}</span>
          <div style="min-width:0; flex:1;">
            <div class="row-between" style="gap:6px;">
              <strong style="font-size:13px;">起点 · 触发方式与参数</strong>
              ${state.current.exposeAsTool ? '<span class="wf-tag tool">🤖 已暴露给小助手</span>' : ''}
            </div>
            <div class="text-xs text-muted truncate" style="margin-top:2px;">
              ${escapeHtml(describeTrigger(state.current))}${inpCount > 0 ? ` · ${inpCount} 个输入参数` : ''}
            </div>
          </div>
        </div>
      </div>
    `;

    const steps = state.current.steps || [];
    let chainHtml = triggerCard;
    chainHtml += `<div class="wf-edge-wrap"><button type="button" class="wf-edge-add-btn" data-open-picker="" data-insert-idx="0" title="在此处插入积木步骤">+</button></div>`;

    steps.forEach((st, idx) => {
      chainHtml += renderFlowNodeHtml(st, idx, steps.length, '');
      chainHtml += `<div class="wf-edge-wrap"><button type="button" class="wf-edge-add-btn" data-open-picker="" data-insert-idx="${idx + 1}" title="在此处插入积木步骤">+</button></div>`;
    });

    chainHtml += `<button type="button" class="wf-end-add-btn" data-open-picker="" data-insert-idx="${steps.length}">+ 添加下一步积木</button>`;
    box.innerHTML = chainHtml;
  }

  /* ==================== 渲染：右侧人话属性配置抽屉 ==================== */

  function switchDrawerTab(tab) {
    state.drawerTab = tab === 'runs' ? 'runs' : 'config';
    $$('#wf-studio-drawer .wf-drawer-tab').forEach((b) => {
      b.dataset.active = String(b.dataset.drawerTab === state.drawerTab);
    });
    $('#wf-drawer-config')?.classList.toggle('hidden', state.drawerTab !== 'config');
    $('#wf-drawer-runs')?.classList.toggle('hidden', state.drawerTab !== 'runs');
  }

  function renderTriggerConfigDrawer() {
    const wf = state.current;
    const trigType = wf.trigger?.type || 'manual';
    const vis = parseCronToVisual(wf.trigger?.cron || '0 8 * * *');
    const webhookUrl = `${window.location.origin}/api/ai/workflows/${encodeURIComponent(wf.id)}/webhook?token=${encodeURIComponent(wf.trigger?.webhookToken || '保存后生成')}`;

    const inputsHtml = (wf.inputs || [])
      .map(
        (inp, idx) => `
        <div class="row" style="gap:4px;" data-inp-idx="${idx}">
          <input type="text" data-inp-field="label" value="${escapeHtml(inp.label || '')}" placeholder="中文名" style="flex:1; font-size:11.5px; padding:4px 6px;" />
          <input type="text" class="mono" data-inp-field="key" value="${escapeHtml(inp.key || '')}" placeholder="键名" style="width:76px; font-size:11px; padding:4px 6px;" />
          <input type="text" data-inp-field="default" value="${escapeHtml(inp.default ?? '')}" placeholder="默认值" style="width:76px; font-size:11px; padding:4px 6px;" />
          <button type="button" class="btn btn-outline btn-xs" data-del-inp="${idx}" style="color:var(--error); padding:2px 6px;">✕</button>
        </div>
      `
      )
      .join('');

    return `
      <div class="text-xs fw-600" style="color:var(--primary);">⚡ 起点配置：名称、定时与触发方式</div>

      <div class="wf-field-group">
        <label class="wf-field-label">工作流图标与名称</label>
        <div class="row" style="gap:6px;">
          <input id="cfg-wf-icon" type="text" value="${escapeHtml(wf.icon || '⚡')}" style="width:46px; text-align:center; font-size:15px;" />
          <input id="cfg-wf-name" type="text" value="${escapeHtml(wf.name || '')}" placeholder="起一个直观的中文名字" style="flex:1;" />
        </div>
      </div>

      <div class="wf-field-group">
        <label class="wf-field-label">用途简介</label>
        <input id="cfg-wf-desc" type="text" value="${escapeHtml(wf.description || '')}" placeholder="一句话说明这个工作流做什么" style="font-size:12px;" />
      </div>

      <div class="wf-field-group">
        <label class="wf-field-label">什么时候运行？</label>
        <select id="cfg-trig-type" style="font-size:12.5px;">
          <option value="manual" ${trigType === 'manual' ? 'selected' : ''}>▶ 手动点击 / 小助手调用</option>
          <option value="cron" ${trigType === 'cron' ? 'selected' : ''}>⏱ 定时自动执行（无需写公式）</option>
          <option value="webhook" ${trigType === 'webhook' ? 'selected' : ''}>🔗 外部 Webhook HTTP 触发</option>
        </select>
      </div>

      ${
        trigType === 'cron'
          ? `
        <div class="wf-meta-box col" style="gap:8px;">
          <div class="row" style="gap:6px;">
            <select id="cfg-cron-mode" style="flex:1; font-size:12px;">
              <option value="daily" ${vis.mode === 'daily' ? 'selected' : ''}>每天固定时间</option>
              <option value="workdays" ${vis.mode === 'workdays' ? 'selected' : ''}>每个工作日 (周一至周五)</option>
              <option value="weekly" ${vis.mode === 'weekly' ? 'selected' : ''}>每周固定某天</option>
              <option value="interval" ${vis.mode === 'interval' ? 'selected' : ''}>每隔 N 分钟</option>
              <option value="custom" ${vis.mode === 'custom' ? 'selected' : ''}>高级自定义 Cron</option>
            </select>
            ${
              vis.mode === 'weekly'
                ? `<select id="cfg-cron-dow" style="width:76px; font-size:12px;">
                    <option value="1" ${vis.dow === '1' ? 'selected' : ''}>周一</option>
                    <option value="2" ${vis.dow === '2' ? 'selected' : ''}>周二</option>
                    <option value="3" ${vis.dow === '3' ? 'selected' : ''}>周三</option>
                    <option value="4" ${vis.dow === '4' ? 'selected' : ''}>周四</option>
                    <option value="5" ${vis.dow === '5' ? 'selected' : ''}>周五</option>
                    <option value="6" ${vis.dow === '6' ? 'selected' : ''}>周六</option>
                    <option value="0" ${vis.dow === '0' ? 'selected' : ''}>周日</option>
                  </select>`
                : ''
            }
            ${
              vis.mode === 'interval'
                ? `<input id="cfg-cron-interval" type="number" min="1" max="59" value="${vis.intervalMin}" style="width:70px; font-size:12px;" />`
                : vis.mode !== 'custom'
                  ? `<input id="cfg-cron-time" type="time" value="${vis.time}" style="width:104px; font-size:12px;" />`
                  : ''
            }
          </div>
          <div class="text-xs text-muted">当前规则：<strong>${escapeHtml(describeCron(wf.trigger?.cron))}</strong> <code style="margin-left:4px;">${escapeHtml(wf.trigger?.cron || '')}</code></div>
          ${
            vis.mode === 'custom'
              ? `<input id="cfg-cron-raw" type="text" class="mono" value="${escapeHtml(wf.trigger?.cron || '0 8 * * *')}" placeholder="分 时 日 月 周，如 0 8 * * *" style="font-size:12px;" />`
              : ''
          }
        </div>
      `
          : ''
      }

      ${
        trigType === 'webhook'
          ? `
        <div class="wf-meta-box col" style="gap:6px;">
          <div class="text-xs text-muted">外部 POST 请求此地址即可触发运行：</div>
          <div class="row" style="gap:6px;">
            <input id="cfg-webhook-url" type="text" class="mono" readonly value="${escapeHtml(webhookUrl)}" style="flex:1; font-size:11px;" />
            <button type="button" class="btn btn-outline btn-xs" id="btn-cfg-copy-webhook">复制</button>
          </div>
        </div>
      `
          : ''
      }

      <label class="row text-xs" style="gap:6px; cursor:pointer; padding:8px 10px; border-radius:8px; background:var(--surface-2); border:1px solid var(--border);">
        <input id="cfg-expose-tool" type="checkbox" ${wf.exposeAsTool ? 'checked' : ''} />
        <span><strong>允许 2.0 小助手调用</strong>（聊天说“帮我跑一下这个流程”即可触发）</span>
      </label>

      <details class="wf-adv-details" ${(wf.inputs || []).length ? 'open' : ''}>
        <summary>📥 可选：运行前需要用户填写的参数（${(wf.inputs || []).length} 个）</summary>
        <div class="col" style="gap:6px; margin-top:8px;">
          ${inputsHtml || '<div class="text-xs text-muted">无需手动输入参数时可留空。</div>'}
          <button type="button" class="btn btn-outline btn-xs" id="btn-cfg-add-input" style="align-self:flex-start;">+ 添加一个输入参数</button>
        </div>
      </details>
    `;
  }

  function renderToolSchemaFields(pathKey, step) {
    const cfg = step.config || {};
    const tool = state.tools.find((t) => t.name === cfg.toolName);
    const props = tool?.inputSchema?.properties || {};
    const propKeys = Object.keys(props);
    const argsObj = cfg.arguments && typeof cfg.arguments === 'object' ? cfg.arguments : {};

    let formHtml = '';
    if (propKeys.length) {
      formHtml = propKeys
        .map((k) => {
          const def = props[k] || {};
          const curVal = argsObj[k] !== undefined ? argsObj[k] : '';
          const fieldId = `tool-arg-${k}`;
          let inputCtrl = '';
          if (Array.isArray(def.enum) && def.enum.length) {
            inputCtrl = `<select id="${fieldId}" data-tool-arg="${escapeHtml(k)}" style="font-size:12px;">
              <option value="">（默认）</option>
              ${def.enum.map((ev) => `<option value="${escapeHtml(ev)}" ${String(curVal) === String(ev) ? 'selected' : ''}>${escapeHtml(ev)}</option>`).join('')}
            </select>`;
          } else if (def.type === 'boolean') {
            inputCtrl = `<select id="${fieldId}" data-tool-arg="${escapeHtml(k)}" data-arg-type="boolean" style="font-size:12px;">
              <option value="">（默认）</option>
              <option value="true" ${curVal === true || curVal === 'true' ? 'selected' : ''}>是 (true)</option>
              <option value="false" ${curVal === false || curVal === 'false' ? 'selected' : ''}>否 (false)</option>
            </select>`;
          } else {
            inputCtrl = `<input id="${fieldId}" type="text" data-tool-arg="${escapeHtml(k)}" data-arg-type="${escapeHtml(def.type || 'string')}" value="${escapeHtml(curVal)}" placeholder="${escapeHtml(def.description || k)}" style="font-size:12px;" />`;
          }
          return `
            <div class="wf-field-group">
              <div class="wf-field-label">
                <span>${escapeHtml(def.description ? def.description.slice(0, 26) : k)}</span>
                ${!def.enum && def.type !== 'boolean' ? buildVarSelectHtml(fieldId, step.id) : ''}
              </div>
              ${inputCtrl}
            </div>
          `;
        })
        .join('');
    } else {
      formHtml = '<div class="text-xs text-muted">此工具无需填写额外参数，可直接执行。</div>';
    }

    const argsJson = JSON.stringify(argsObj, null, 2);
    return `
      ${formHtml}
      <details class="wf-adv-details">
        <summary>⚙ 高级：原始 JSON 参数</summary>
        <textarea class="mono" rows="3" data-step-path="${pathKey}" data-cfg="arguments" data-is-json="true" style="width:100%; font-size:11.5px; margin-top:6px;">${escapeHtml(argsJson)}</textarea>
      </details>
    `;
  }

  function renderStepConfigDrawer(pathKey, step) {
    const meta = STEP_META[step.type] || STEP_META.template;
    const cfg = step.config || {};
    let fieldsHtml = '';

    if (step.type === 'tool') {
      const toolOpts = state.tools
        .map(
          (t) =>
            `<option value="${escapeHtml(t.name)}" ${cfg.toolName === t.name ? 'selected' : ''}>${escapeHtml(t.category || t.source)} · ${escapeHtml(t.displayName || t.name)}</option>`
        )
        .join('');
      const hasCur = state.tools.some((t) => t.name === cfg.toolName);
      fieldsHtml = `
        <div class="wf-field-group">
          <label class="wf-field-label">选择要调用的功能 / 工具</label>
          <select data-step-path="${pathKey}" data-cfg="toolName" data-rerender-drawer="true" style="font-size:12.5px;">
            ${!hasCur && cfg.toolName ? `<option value="${escapeHtml(cfg.toolName)}" selected>${escapeHtml(cfg.toolName)}</option>` : ''}
            ${toolOpts}
          </select>
        </div>
        ${renderToolSchemaFields(pathKey, step)}
      `;
    } else if (step.type === 'llm') {
      const modelOpts =
        '<option value="">自动使用默认对话模型</option>' +
        state.models.map((m) => `<option value="${escapeHtml(m.id)}" ${cfg.modelId === m.id ? 'selected' : ''}>${escapeHtml(m.name || m.modelId)}</option>`).join('');
      fieldsHtml = `
        <div class="wf-field-group">
          <div class="wf-field-label">
            <span>让 AI 做什么（核心指令）</span>
            ${buildVarSelectHtml('cfg-llm-prompt', step.id)}
          </div>
          <textarea id="cfg-llm-prompt" rows="6" data-step-path="${pathKey}" data-cfg="prompt" placeholder="例如：请把上面查到的待办和随手记总结成 3 条今日必做..." style="font-size:12.5px;">${escapeHtml(cfg.prompt || '')}</textarea>
        </div>
        <details class="wf-adv-details">
          <summary>⚙ 高级选项（角色设定 / 指定模型 / 温度 / 思考）</summary>
          <div class="col" style="gap:8px; margin-top:8px;">
            <div class="wf-field-group">
              <label class="text-xs text-muted">AI 角色与输出格式要求（System Prompt）</label>
              <textarea rows="2" data-step-path="${pathKey}" data-cfg="systemPrompt" style="font-size:12px;">${escapeHtml(cfg.systemPrompt || '')}</textarea>
            </div>
            <div class="row" style="gap:6px;">
              <select data-step-path="${pathKey}" data-cfg="slot" style="width:110px; font-size:12px;">
                <option value="chat" ${cfg.slot === 'chat' ? 'selected' : ''}>对话槽位</option>
                <option value="utility" ${cfg.slot === 'utility' ? 'selected' : ''}>轻量槽位</option>
                <option value="vision" ${cfg.slot === 'vision' ? 'selected' : ''}>视觉槽位</option>
              </select>
              <select data-step-path="${pathKey}" data-cfg="modelId" style="flex:1; font-size:12px;">${modelOpts}</select>
            </div>
            <div class="row-between">
              <label class="row text-xs" style="gap:4px;">温度 <input type="number" step="0.1" min="0" max="2" data-step-path="${pathKey}" data-cfg="temperature" value="${escapeHtml(cfg.temperature ?? 0.5)}" style="width:58px; font-size:12px;" /></label>
              <label class="row text-xs" style="gap:4px; cursor:pointer;"><input type="checkbox" data-step-path="${pathKey}" data-cfg="enableThinking" ${cfg.enableThinking ? 'checked' : ''} /> 开启深度思考</label>
            </div>
          </div>
        </details>
      `;
    } else if (step.type === 'agent') {
      const agentOpts = state.agents
        .map((a) => `<option value="${escapeHtml(a.id)}" ${cfg.agentId === a.id ? 'selected' : ''}>${escapeHtml(a.avatar || '🤖')} ${escapeHtml(a.name)}</option>`)
        .join('');
      fieldsHtml = `
        <div class="wf-field-group">
          <label class="wf-field-label">派哪位 2.0 小助手出马？</label>
          <select data-step-path="${pathKey}" data-cfg="agentId" style="font-size:12.5px;">${agentOpts || '<option value="default">默认小助手</option>'}</select>
        </div>
        <div class="wf-field-group">
          <div class="wf-field-label">
            <span>交给小助手的任务</span>
            ${buildVarSelectHtml('cfg-agent-prompt', step.id)}
          </div>
          <textarea id="cfg-agent-prompt" rows="5" data-step-path="${pathKey}" data-cfg="prompt" style="font-size:12.5px;">${escapeHtml(cfg.prompt || '')}</textarea>
        </div>
        <details class="wf-adv-details">
          <summary>⚙ 高级选项（最大工具步数 / 工作区目录）</summary>
          <div class="col" style="gap:8px; margin-top:8px;">
            <label class="row text-xs" style="gap:6px;">最大工具步数 <input type="number" min="1" max="12" data-step-path="${pathKey}" data-cfg="maxSteps" value="${escapeHtml(cfg.maxSteps ?? 6)}" style="width:62px;" /></label>
            <input type="text" data-step-path="${pathKey}" data-cfg="workspaceDir" value="${escapeHtml(cfg.workspaceDir || '')}" placeholder="可选：授权本地目录路径" style="font-size:12px;" />
          </div>
        </details>
      `;
    } else if (step.type === 'condition') {
      const opOpts = OPERATORS.map((o) => `<option value="${o.value}" ${cfg.operator === o.value ? 'selected' : ''}>${o.label}</option>`).join('');
      fieldsHtml = `
        <div class="wf-field-group">
          <div class="wf-field-label">
            <span>检查哪一步的结果？</span>
            ${buildVarSelectHtml('cfg-cond-left', step.id)}
          </div>
          <input id="cfg-cond-left" type="text" class="mono" data-step-path="${pathKey}" data-cfg="left" value="${escapeHtml(cfg.left || '')}" placeholder="点右上角下拉选择要检查的步骤结果" style="font-size:12px;" />
        </div>
        <div class="wf-field-group">
          <label class="wf-field-label">判断条件</label>
          <select data-step-path="${pathKey}" data-cfg="operator" style="font-size:12.5px;">${opOpts}</select>
        </div>
        <div class="wf-field-group">
          <label class="wf-field-label">对比值（判断“非空/为空”时无需填写）</label>
          <input type="text" data-step-path="${pathKey}" data-cfg="right" value="${escapeHtml(cfg.right || '')}" placeholder="例如：紧急 / 0 / 成功" style="font-size:12px;" />
        </div>
      `;
    } else if (step.type === 'http') {
      fieldsHtml = `
        <div class="wf-field-group">
          <div class="wf-field-label">
            <span>请求地址 (URL)</span>
            ${buildVarSelectHtml('cfg-http-url', step.id)}
          </div>
          <div class="row" style="gap:6px;">
            <select data-step-path="${pathKey}" data-cfg="method" style="width:82px; font-size:12px;">
              ${['GET', 'POST', 'PUT', 'DELETE'].map((m) => `<option value="${m}" ${cfg.method === m ? 'selected' : ''}>${m}</option>`).join('')}
            </select>
            <input id="cfg-http-url" type="text" class="mono" data-step-path="${pathKey}" data-cfg="url" value="${escapeHtml(cfg.url || '')}" style="flex:1; font-size:12px;" />
          </div>
        </div>
        <details class="wf-adv-details">
          <summary>⚙ 高级选项（Headers / Body）</summary>
          <div class="col" style="gap:6px; margin-top:8px;">
            <textarea class="mono" rows="2" data-step-path="${pathKey}" data-cfg="headers" data-is-json="true" placeholder="Headers JSON" style="font-size:11.5px;">${escapeHtml(JSON.stringify(cfg.headers || {}, null, 2))}</textarea>
            <textarea class="mono" rows="3" data-step-path="${pathKey}" data-cfg="body" placeholder="请求体 Body" style="font-size:11.5px;">${escapeHtml(typeof cfg.body === 'object' ? JSON.stringify(cfg.body, null, 2) : String(cfg.body ?? ''))}</textarea>
          </div>
        </details>
      `;
    } else if (step.type === 'template') {
      fieldsHtml = `
        <div class="wf-field-group">
          <div class="wf-field-label">
            <span>排版模板内容（0 Token）</span>
            ${buildVarSelectHtml('cfg-tpl-body', step.id)}
          </div>
          <textarea id="cfg-tpl-body" rows="6" data-step-path="${pathKey}" data-cfg="template" style="font-size:12.5px;">${escapeHtml(cfg.template || '')}</textarea>
        </div>
        <label class="row text-xs" style="gap:4px; cursor:pointer;">
          <input type="checkbox" data-step-path="${pathKey}" data-cfg="parseJson" ${cfg.parseJson ? 'checked' : ''} /> 输出结果按 JSON 解析
        </label>
      `;
    } else if (step.type === 'notify') {
      fieldsHtml = `
        <div class="wf-field-group">
          <div class="wf-field-label">
            <span>消息标题</span>
            ${buildVarSelectHtml('cfg-notify-title', step.id)}
          </div>
          <input id="cfg-notify-title" type="text" data-step-path="${pathKey}" data-cfg="title" value="${escapeHtml(cfg.title || '')}" style="font-size:12.5px;" />
        </div>
        <div class="wf-field-group">
          <div class="wf-field-label">
            <span>消息正文（支持 Markdown 表格与排版）</span>
            ${buildVarSelectHtml('cfg-notify-content', step.id)}
          </div>
          <textarea id="cfg-notify-content" rows="5" data-step-path="${pathKey}" data-cfg="content" style="font-size:12.5px;">${escapeHtml(cfg.content || '')}</textarea>
        </div>
      `;
    } else if (step.type === 'email') {
      fieldsHtml = `
        <div class="wf-field-group">
          <div class="wf-field-label">
            <span>邮件主题</span>
            ${buildVarSelectHtml('cfg-email-subject', step.id)}
          </div>
          <input id="cfg-email-subject" type="text" data-step-path="${pathKey}" data-cfg="subject" value="${escapeHtml(cfg.subject || '')}" style="font-size:12.5px;" />
        </div>
        <div class="wf-field-group">
          <div class="wf-field-label">
            <span>邮件正文（支持 Markdown）</span>
            ${buildVarSelectHtml('cfg-email-content', step.id)}
          </div>
          <textarea id="cfg-email-content" rows="5" data-step-path="${pathKey}" data-cfg="content" style="font-size:12.5px;">${escapeHtml(cfg.content || '')}</textarea>
        </div>
        <div class="wf-field-group">
          <label class="wf-field-label">收件邮箱（留空自动发往系统已配置提醒邮箱）</label>
          <input type="text" data-step-path="${pathKey}" data-cfg="to" value="${escapeHtml(cfg.to || '')}" placeholder="留空 = 使用「📧 邮箱」中配置的提醒邮箱" style="font-size:12px;" />
        </div>
        <label class="row text-xs" style="gap:4px; cursor:pointer;">
          <input type="checkbox" data-step-path="${pathKey}" data-cfg="renderMarkdownHtml" ${cfg.renderMarkdownHtml !== false ? 'checked' : ''} /> 自动将 Markdown 转为精美 HTML 邮件
        </label>
      `;
    }

    return `
      <div class="row-between">
        <span class="text-xs fw-600" style="color:var(--primary);">${meta.icon} ${meta.label}</span>
        <button type="button" class="btn btn-outline btn-xs" data-del-step="${pathKey}" style="color:var(--error);">删除此步</button>
      </div>

      <div class="wf-field-group">
        <label class="wf-field-label">步骤名称</label>
        <input type="text" data-step-path="${pathKey}" data-step-prop="name" value="${escapeHtml(step.name)}" style="font-size:13px; font-weight:600;" />
      </div>

      ${fieldsHtml}

      <details class="wf-adv-details">
        <summary>🛠 步骤标识与容错策略</summary>
        <div class="col" style="gap:6px; margin-top:8px;">
          <div class="text-xs text-muted">变量引用 ID：<code>${escapeHtml(getVarExprForStep(step))}</code></div>
          <label class="row text-xs" style="gap:6px;">
            出错时如何处理
            <select data-step-path="${pathKey}" data-step-prop="onError" style="width:auto; font-size:11.5px;">
              <option value="stop" ${step.onError !== 'continue' ? 'selected' : ''}>立即停止整条流程</option>
              <option value="continue" ${step.onError === 'continue' ? 'selected' : ''}>跳过错误继续下一步</option>
            </select>
          </label>
        </div>
      </details>
    `;
  }

  function renderConfigDrawer() {
    const box = $('#wf-drawer-config');
    if (!box || !state.current) return;
    if (state.selectedTarget === 'trigger') {
      box.innerHTML = renderTriggerConfigDrawer();
      return;
    }
    const resolved = resolveStepContainer(state.selectedTarget);
    if (!resolved?.step) {
      state.selectedTarget = 'trigger';
      box.innerHTML = renderTriggerConfigDrawer();
      return;
    }
    box.innerHTML = renderStepConfigDrawer(state.selectedTarget, resolved.step);
  }

  function renderRunInputsForm() {
    const box = $('#wf-run-inputs-form');
    if (!box || !state.current) return;
    const inputs = state.current.inputs || [];
    if (!inputs.length) {
      box.innerHTML = '<div class="text-xs text-muted">此流程无需手动填参数，点上方「▶ 试跑」即可运行。</div>';
      return;
    }
    box.innerHTML = inputs
      .map((inp) => {
        const val = inp.default ?? '';
        return `
          <div class="wf-field-group">
            <label class="text-xs fw-600">${escapeHtml(inp.label || inp.key)} ${inp.required ? '<span style="color:var(--error);">*</span>' : ''}</label>
            <input type="${inp.type === 'number' ? 'number' : 'text'}" data-run-input="${escapeHtml(inp.key)}" value="${escapeHtml(val)}" placeholder="${escapeHtml(inp.description || '')}" style="font-size:12px;" />
          </div>
        `;
      })
      .join('');
  }

  function renderRunsList() {
    const box = $('#wf-runs-list');
    if (!box) return;
    if (!state.runs.length) {
      box.innerHTML = '<span class="text-xs text-muted">暂无执行记录</span>';
      return;
    }
    box.innerHTML = state.runs
      .slice(0, 8)
      .map((r) => {
        const active = r.runId === state.selectedRunId;
        const icon = r.status === 'completed' ? '✅' : r.status === 'failed' ? '❌' : '⏳';
        const t = formatTime(r.startedAt).slice(5);
        return `<button type="button" class="btn ${active ? 'btn-primary' : 'btn-outline'} btn-xs" data-run-id="${escapeHtml(r.runId)}" style="font-size:11px;">${icon} ${escapeHtml(t)}</button>`;
      })
      .join('');
  }

  function renderWaterfall(detail) {
    const box = $('#wf-run-waterfall');
    const summary = $('#wf-run-summary');
    if (!box || !detail) return;
    const dur = detail.durationMs != null ? `${(detail.durationMs / 1000).toFixed(1)}s` : '-';
    if (summary) summary.textContent = `${detail.status === 'completed' ? '✅ 成功' : '❌ 失败'} · ${dur}`;

    const steps = detail.steps || [];
    const errHtml = detail.errorText
      ? `<div class="wf-waterfall-step" style="border-color:var(--error); color:var(--error); font-size:12px;">❌ ${escapeHtml(detail.errorText)}</div>`
      : '';
    box.innerHTML =
      errHtml +
      steps
        .map((st, i) => {
          const icon = st.status === 'completed' ? '✅' : st.status === 'failed' ? '❌' : '⏳';
          const outObj = st.output?.output ?? st.output;
          const outText =
            typeof outObj === 'string'
              ? outObj
              : outObj && typeof outObj.content === 'string'
                ? outObj.content
                : JSON.stringify(outObj ?? {}, null, 2);
          return `
            <details class="wf-waterfall-step" ${i === steps.length - 1 || st.status === 'failed' ? 'open' : ''}>
              <summary class="row-between" style="cursor:pointer; font-size:12px;">
                <span>${icon} <strong>${escapeHtml(st.nodeId)}</strong></span>
                <span class="text-xs text-muted">${st.durationMs != null ? st.durationMs + 'ms' : '-'}</span>
              </summary>
              ${st.errorText ? `<div class="text-xs" style="color:var(--error); margin-top:4px;">${escapeHtml(st.errorText)}</div>` : ''}
              <pre>${escapeHtml(String(outText || '').slice(0, 3500))}</pre>
            </details>
          `;
        })
        .join('');
  }

  function selectWorkflow(wf, isNewDraft = false, selectTarget = 'trigger') {
    state.current = deepClone(wf);
    state.isNewDraft = Boolean(isNewDraft);
    state.selectedTarget = selectTarget;
    state.stepLiveStatus = {};
    state.selectedRunId = '';

    $('#wf-empty-state')?.classList.add('hidden');
    $('#wf-canvas-wrap')?.classList.remove('hidden');

    renderList();
    renderFlowchart();
    renderConfigDrawer();
    renderRunInputsForm();
    switchDrawerTab('config');
    loadRuns(state.current.id);
  }

  /* ==================== 保存 / 删除 / 试跑 / 向导 / AI 生成 ==================== */

  async function saveCurrentWorkflow() {
    if (!state.current) return;
    try {
      const res = state.isNewDraft
        ? await fetchJson('/api/ai/workflows', { method: 'POST', body: JSON.stringify(state.current) })
        : await fetchJson(`/api/ai/workflows/${encodeURIComponent(state.current.id)}`, { method: 'PUT', body: JSON.stringify(state.current) });
      showToast(`✅ 工作流「${res.workflow.name}」已保存`);
      state.isNewDraft = false;
      await loadAll(res.workflow.id);
      onStatusChanged?.();
    } catch (err) {
      showToast(`保存失败: ${err.message}`, 3500);
    }
  }

  async function deleteCurrentWorkflow() {
    if (!state.current) return;
    if (state.isNewDraft) {
      state.current = null;
      state.isNewDraft = false;
      await loadAll();
      return;
    }
    if (!confirm(`确定删除工作流「${state.current.name}」吗？`)) return;
    try {
      await fetchJson(`/api/ai/workflows/${encodeURIComponent(state.current.id)}`, { method: 'DELETE' });
      showToast('已删除工作流');
      state.current = null;
      await loadAll();
      onStatusChanged?.();
    } catch (err) {
      showToast(`删除失败: ${err.message}`);
    }
  }

  async function runCurrentWorkflow() {
    if (!state.current) return;
    switchDrawerTab('runs');
    const inputs = {};
    document.querySelectorAll('[data-run-input]').forEach((el) => {
      inputs[el.dataset.runInput] = el.value;
    });

    const runBtn = $('#btn-wf-run');
    const abortBtn = $('#btn-wf-abort');
    if (runBtn) { runBtn.disabled = true; runBtn.textContent = '⏳ 运行中...'; }
    abortBtn?.classList.remove('hidden');
    state.stepLiveStatus = {};
    renderFlowchart();

    try {
      const targetId = state.current.id || 'draft';
      const res = await fetchJson(`/api/ai/workflows/${encodeURIComponent(targetId)}/run`, {
        method: 'POST',
        body: JSON.stringify({ inputs, workflowOverride: state.current })
      });
      if (res.detail) renderWaterfall(res.detail);
      showToast(`✅ 试跑完成（耗时 ${((res.durationMs || 0) / 1000).toFixed(1)}s）`);
      if (!state.isNewDraft) await loadAll(state.current.id);
    } catch (err) {
      if (err.code === 'VAULT_LOCKED' && typeof ensureVaultUnlocked === 'function') {
        const ok = await ensureVaultUnlocked('工作流需要调用大模型，请先解锁 1.0 加密金库。');
        if (ok) return runCurrentWorkflow();
      }
      showToast(`试跑失败: ${err.message}`, 4000);
      if (!state.isNewDraft) await loadRuns(state.current.id);
    } finally {
      state.runningRunId = '';
      if (runBtn) { runBtn.disabled = false; runBtn.textContent = '▶ 试跑'; }
      abortBtn?.classList.add('hidden');
    }
  }

  async function runAiGenerate(requirement, modifyCurrent = false) {
    const reqText = String(requirement || '').trim();
    if (!reqText) {
      showToast('请先输入一句话需求描述');
      return;
    }
    const btn = $('#btn-wf-ai-gen');
    if (btn) { btn.disabled = true; btn.textContent = '✨ AI 编排中...'; }
    try {
      const res = await fetchJson('/api/ai/workflows/ai-generate', {
        method: 'POST',
        body: JSON.stringify({ requirement: reqText, existingWorkflow: modifyCurrent ? state.current : null })
      });
      if (res.workflow) {
        $('#ai-wf-wizard-modal')?.classList.add('hidden');
        selectWorkflow(res.workflow, !modifyCurrent || state.isNewDraft, '0');
        showToast('✨ AI 已编排好流程图！点任意节点可微调，满意后点「💾 保存」', 4200);
      }
    } catch (err) {
      if (err.code === 'VAULT_LOCKED' && typeof ensureVaultUnlocked === 'function') {
        const ok = await ensureVaultUnlocked('AI 生成工作流需要调用对话模型，请先解锁金库。');
        if (ok) return runAiGenerate(requirement, modifyCurrent);
      }
      showToast(`AI 生成失败: ${err.message}`, 4000);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '✨ 开始 AI 生成'; }
    }
  }

  function openWizardModal(defaultTab = 'templates') {
    const tplBox = $('#wf-wiz-pane-templates');
    if (tplBox) {
      tplBox.innerHTML = BUILTIN_SCENARIO_TEMPLATES.map(
        (t, idx) => `
        <button type="button" class="wf-tpl-card" data-use-tpl="${idx}">
          <div class="row-between" style="width:100%;">
            <strong style="font-size:13.5px;">${t.icon} ${escapeHtml(t.name)}</strong>
            <span class="wf-tag tool">${escapeHtml(t.badge)}</span>
          </div>
          <div class="text-xs text-muted" style="line-height:1.5;">${escapeHtml(t.desc)}</div>
        </button>
      `
      ).join('');
    }
    switchWizardTab(defaultTab);
    $('#ai-wf-wizard-modal')?.classList.remove('hidden');
  }

  function switchWizardTab(tab) {
    $$('#wf-wizard-tabs .wf-drawer-tab').forEach((b) => {
      b.dataset.active = String(b.dataset.wizTab === tab);
    });
    ['templates', 'guided', 'ai'].forEach((k) => {
      $(`#wf-wiz-pane-${k}`)?.classList.toggle('hidden', k !== tab);
    });
  }

  function buildFromGuidedWizard() {
    const name = ($('#wiz-name')?.value || '').trim() || '我的自动化工作流';
    const sched = $('#wiz-schedule')?.value || 'manual';
    const sources = $$('.wiz-src:checked').map((el) => el.value);
    const goal = ($('#wiz-ai-goal')?.value || '').trim() || '请汇总以上信息并给出重点建议。';
    const outInbox = Boolean($('#wiz-out-inbox')?.checked);
    const outEmail = Boolean($('#wiz-out-email')?.checked);
    const exposeAgent = Boolean($('#wiz-expose-agent')?.checked);

    const steps = [];
    const promptParts = [`日期：{{sys.date}}`];
    if (sources.includes('reminders')) {
      steps.push({ id: 'step_reminders', name: '读取待办提醒', type: 'tool', config: { toolName: 'omnidesk_list_reminders', arguments: { status: 'pending', limit: 15 } } });
      promptParts.push('【待办提醒】\n{{step_reminders}}');
    }
    if (sources.includes('memos')) {
      steps.push({ id: 'step_memos', name: '读取近期随手记', type: 'tool', config: { toolName: 'omnidesk_search_memos', arguments: { limit: 10 } } });
      promptParts.push('【近期随手记】\n{{step_memos}}');
    }
    if (sources.includes('subs')) {
      steps.push({ id: 'step_subs', name: '拉取订阅清单', type: 'tool', config: { toolName: 'omnidesk_list_subscriptions', arguments: {} } });
      promptParts.push('【订阅清单】\n{{step_subs}}');
    }
    if (sources.includes('assets')) {
      steps.push({ id: 'step_assets', name: '读取物品资产', type: 'tool', config: { toolName: 'omnidesk_list_assets', arguments: {} } });
      promptParts.push('【物品资产】\n{{step_assets}}');
    }

    steps.push({
      id: 'step_ai',
      name: 'AI 智能汇总整理',
      type: 'llm',
      config: { slot: 'chat', systemPrompt: '你是高效的个人助理，请使用清晰的 Markdown 输出。', prompt: `${goal}\n\n${promptParts.join('\n\n')}`, temperature: 0.45 }
    });

    if (outInbox) {
      steps.push({ id: 'step_inbox', name: '推送到收件箱', type: 'notify', config: { title: `⚡ {{sys.date}} ${name}`, content: '{{step_ai.content}}' } });
    }
    if (outEmail) {
      steps.push({ id: 'step_email', name: '发送到提醒邮箱', type: 'email', config: { to: '', subject: `📧 {{sys.date}} ${name}`, content: '{{step_ai.content}}', renderMarkdownHtml: true } });
    }

    const wf = {
      id: `wf_${Date.now().toString(36)}`,
      name,
      icon: '⚡',
      description: goal.slice(0, 60),
      enabled: true,
      exposeAsTool: exposeAgent,
      trigger: sched === 'manual' ? { type: 'manual', cron: '0 8 * * *' } : { type: 'cron', cron: sched },
      inputs: [],
      steps
    };

    $('#ai-wf-wizard-modal')?.classList.add('hidden');
    selectWorkflow(wf, true, 'trigger');
    showToast('⚡ 已为你装配好完整流程图！可以直接点「▶ 试跑」看效果，满意后点「💾 保存」', 4200);
  }

  function openPickerModal(listPath, insertIndex) {
    state.pendingInsertTarget = { listPath, insertIndex };
    const grid = $('#wf-picker-grid');
    if (grid) {
      grid.innerHTML = Object.entries(STEP_META)
        .filter(([type]) => !(listPath && type === 'condition')) // 分支内暂不套娃条件，保持清爽
        .map(
          ([type, meta]) => `
          <button type="button" class="wf-picker-card" data-pick-type="${type}">
            <strong style="font-size:13.5px;">${meta.icon} ${meta.label}</strong>
            <span class="text-xs text-muted">${meta.desc}</span>
          </button>
        `
        )
        .join('');
    }
    $('#ai-wf-picker-modal')?.classList.remove('hidden');
  }

  /* ==================== 精简 5 步交互式玩法引导 ==================== */

  function startWorkflowTour(force = false) {
    if (!window.OmniTour) return;
    window.OmniTour.start({
      id: 'workflow_studio_v3',
      title: '⚡ 3.0 自动化工作流教学',
      force,
      steps: [
        {
          selector: '#btn-wf-open-wizard',
          title: '1. 零门槛上手：选模板 / 3 步填空 / AI 生成',
          content: '不需要懂任何代码或公式！点击这里可以直接套用 <strong>6 大现成场景模板</strong>、通过 <strong>3 步填空</strong>自动生成流程，或者直接一句话让 AI 帮你搭好。'
        },
        {
          selector: '#wf-flow-stage',
          title: '2. 中间是「一眼看懂」的流程图',
          content: '从上到下就是执行顺序：每张卡片只展示人话摘要。点卡片之间的 <strong>「+」号圆钮</strong> 可以在任意位置插入新积木（会自动衔接上一步的输出结果！）。'
        },
        {
          selector: '#wf-studio-drawer',
          title: '3. 点哪张卡片，就在右侧轻松改配置',
          content: '点击起点可设置<strong>可视化定时（如每天 08:00）</strong>与小助手调用开关；点击任意积木可填中文表单，右上角下拉菜单支持一键引用前面步骤的结果。'
        },
        {
          selector: '#btn-wf-run',
          title: '4. 随时试跑，实时看每一步结果',
          content: '修改完无需先保存，点 <strong>▶ 试跑</strong> 即可看到流程图节点逐个亮起，并在右侧「试跑与历史」里查看每一步输出与耗时。满意后点 <strong>💾 保存</strong> 即生效！'
        }
      ]
    });
  }

  /* ==================== SSE 实时脉冲 ==================== */

  function handleSseEvent(eventName, payload) {
    if (!state.current || !payload) return;
    if (payload.workflowId && payload.workflowId !== state.current.id) return;
    if (eventName === 'workflow.run_start') {
      state.runningRunId = payload.runId || '';
      state.stepLiveStatus = {};
      renderFlowchart();
    } else if (eventName === 'workflow.step_start' && payload.stepId) {
      state.stepLiveStatus[payload.stepId] = 'running';
      const el = document.querySelector(`.wf-node-card[data-step-id="${CSS.escape(payload.stepId)}"]`);
      if (el) { el.classList.remove('is-completed', 'is-failed'); el.classList.add('is-running'); }
    } else if (eventName === 'workflow.step_end' && payload.stepId) {
      const st = payload.status === 'failed' ? 'failed' : 'completed';
      state.stepLiveStatus[payload.stepId] = st;
      const el = document.querySelector(`.wf-node-card[data-step-id="${CSS.escape(payload.stepId)}"]`);
      if (el) { el.classList.remove('is-running', 'is-completed', 'is-failed'); el.classList.add(`is-${st}`); }
    }
  }

  /* ==================== 事件绑定 ==================== */

  function bindEvents() {
    $('#btn-wf-refresh')?.addEventListener('click', () => loadAll());
    $('#btn-wf-tour')?.addEventListener('click', () => startWorkflowTour(true));
    $('#btn-wf-open-wizard')?.addEventListener('click', () => openWizardModal('templates'));
    $('#btn-wf-empty-wizard')?.addEventListener('click', () => openWizardModal('templates'));
    $('#btn-wf-wizard-close')?.addEventListener('click', () => $('#ai-wf-wizard-modal')?.classList.add('hidden'));
    $('#btn-wf-picker-close')?.addEventListener('click', () => $('#ai-wf-picker-modal')?.classList.add('hidden'));

    $('#wf-wizard-tabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-wiz-tab]');
      if (btn) switchWizardTab(btn.dataset.wizTab);
    });

    // 套用场景模板
    $('#wf-wiz-pane-templates')?.addEventListener('click', (e) => {
      const card = e.target.closest('[data-use-tpl]');
      if (!card) return;
      const tpl = BUILTIN_SCENARIO_TEMPLATES[Number(card.dataset.useTpl)];
      if (!tpl) return;
      const wf = deepClone(tpl.workflow);
      wf.id = `wf_${Date.now().toString(36)}`;
      $('#ai-wf-wizard-modal')?.classList.add('hidden');
      selectWorkflow(wf, true, 'trigger');
      showToast(`📦 已套用模板「${wf.name}」，可先点「▶ 试跑」测试再保存`, 3800);
    });

    // 3 步向导装配 & 新建空白
    $('#btn-wf-wiz-build')?.addEventListener('click', buildFromGuidedWizard);
    $('#btn-wf-new-blank')?.addEventListener('click', () => {
      $('#ai-wf-wizard-modal')?.classList.add('hidden');
      selectWorkflow(
        {
          id: `wf_${Date.now().toString(36)}`,
          name: '新建工作流',
          icon: '⚡',
          description: '',
          enabled: true,
          exposeAsTool: false,
          trigger: { type: 'manual', cron: '0 8 * * *' },
          inputs: [],
          steps: [createDefaultStep('llm', 1)]
        },
        true,
        '0'
      );
    });

    // AI 灵感芯片 & 生成
    $('#wf-ai-ideas')?.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-ai-idea]');
      if (chip && $('#wf-ai-prompt')) {
        $('#wf-ai-prompt').value = chip.dataset.aiIdea;
        $('#wf-ai-prompt').focus();
      }
    });
    $('#btn-wf-ai-gen')?.addEventListener('click', () => runAiGenerate($('#wf-ai-prompt')?.value, false));
    $('#btn-wf-ai-quick-mod')?.addEventListener('click', () => {
      if (!state.current) return;
      const req = prompt(`用一句话告诉 AI 你想怎么修改「${state.current.name}」：\n（例如：最后再加一步发送到提醒邮箱，并改成每天早上 8 点半跑）`);
      if (req && req.trim()) runAiGenerate(req.trim(), true);
    });

    // 积木 8 宫格选择确认
    $('#wf-picker-grid')?.addEventListener('click', (e) => {
      const card = e.target.closest('[data-pick-type]');
      if (!card || !state.pendingInsertTarget || !state.current) return;
      const { listPath, insertIndex } = state.pendingInsertTarget;
      const list = resolveListByPath(listPath);
      if (!list) return;
      const prevStep = insertIndex > 0 ? list[insertIndex - 1] : null;
      const newStep = createDefaultStep(card.dataset.pickType, list.length + 1, prevStep);
      list.splice(insertIndex, 0, newStep);
      const newPathKey = listPath ? `${listPath}.${insertIndex}` : `${insertIndex}`;
      $('#ai-wf-picker-modal')?.classList.add('hidden');
      state.selectedTarget = newPathKey;
      renderFlowchart();
      renderConfigDrawer();
      switchDrawerTab('config');
    });

    // 画布顶部主操作
    $('#wf-enabled')?.addEventListener('change', (e) => {
      if (state.current) state.current.enabled = e.target.checked;
    });
    $('#btn-wf-save')?.addEventListener('click', saveCurrentWorkflow);
    $('#btn-wf-delete')?.addEventListener('click', deleteCurrentWorkflow);
    $('#btn-wf-run')?.addEventListener('click', runCurrentWorkflow);
    $('#btn-wf-abort')?.addEventListener('click', async () => {
      if (!state.runningRunId) return;
      await fetchJson(`/api/ai/workflows/runs/${encodeURIComponent(state.runningRunId)}/abort`, { method: 'POST' });
      showToast('已发送停止指令');
    });

    // 左栏工作流切换
    $('#wf-list')?.addEventListener('click', (e) => {
      const item = e.target.closest('.wf-list-item');
      if (!item) return;
      const wf = state.workflows.find((w) => w.id === item.dataset.wfId);
      if (wf) selectWorkflow(wf, false, 'trigger');
    });

    // 中栏流程图点击委托（选中节点 / 点 + 插入 / 上下移动 / 删除）
    $('#wf-flow-nodes')?.addEventListener('click', (e) => {
      if (!state.current) return;
      const pickerBtn = e.target.closest('[data-open-picker]');
      if (pickerBtn) {
        e.stopPropagation();
        openPickerModal(pickerBtn.dataset.openPicker, Number(pickerBtn.dataset.insertIdx));
        return;
      }
      const moveBtn = e.target.closest('[data-move-step]');
      if (moveBtn) {
        e.stopPropagation();
        const target = resolveStepContainer(moveBtn.dataset.moveStep);
        if (!target) return;
        const nextIdx = target.index + Number(moveBtn.dataset.dir);
        if (nextIdx >= 0 && nextIdx < target.list.length) {
          const [moved] = target.list.splice(target.index, 1);
          target.list.splice(nextIdx, 0, moved);
          const parts = moveBtn.dataset.moveStep.split('.');
          parts[parts.length - 1] = String(nextIdx);
          state.selectedTarget = parts.join('.');
          renderFlowchart();
          renderConfigDrawer();
        }
        return;
      }
      const delBtn = e.target.closest('[data-del-step]');
      if (delBtn) {
        e.stopPropagation();
        const target = resolveStepContainer(delBtn.dataset.delStep);
        if (!target) return;
        target.list.splice(target.index, 1);
        state.selectedTarget = 'trigger';
        renderFlowchart();
        renderConfigDrawer();
        return;
      }
      const nodeCard = e.target.closest('[data-select-node]');
      if (nodeCard) {
        state.selectedTarget = nodeCard.dataset.selectNode;
        renderFlowchart();
        renderConfigDrawer();
        switchDrawerTab('config');
      }
    });

    // 右栏抽屉 Tab 切换
    $('#wf-studio-drawer')?.addEventListener('click', (e) => {
      const tab = e.target.closest('[data-drawer-tab]');
      if (tab) switchDrawerTab(tab.dataset.drawerTab);
    });

    // 右栏配置表单事件委托
    const cfgDrawer = $('#wf-drawer-config');
    cfgDrawer?.addEventListener('click', (e) => {
      if (!state.current) return;
      if (e.target.id === 'btn-cfg-copy-webhook') {
        navigator.clipboard?.writeText($('#cfg-webhook-url')?.value || '');
        showToast('已复制 Webhook 地址');
        return;
      }
      if (e.target.id === 'btn-cfg-add-input') {
        if (!Array.isArray(state.current.inputs)) state.current.inputs = [];
        state.current.inputs.push({ key: `arg_${state.current.inputs.length + 1}`, label: '参数', type: 'string', default: '', required: false });
        renderConfigDrawer();
        renderFlowchart();
        renderRunInputsForm();
        return;
      }
      const delInp = e.target.closest('[data-del-inp]');
      if (delInp) {
        state.current.inputs.splice(Number(delInp.dataset.delInp), 1);
        renderConfigDrawer();
        renderFlowchart();
        renderRunInputsForm();
        return;
      }
      const delStep = e.target.closest('[data-del-step]');
      if (delStep) {
        const target = resolveStepContainer(delStep.dataset.delStep);
        if (!target) return;
        target.list.splice(target.index, 1);
        state.selectedTarget = 'trigger';
        renderFlowchart();
        renderConfigDrawer();
      }
    });

    const handleDrawerChange = (e) => {
      if (!state.current) return;
      const el = e.target;

      // 1. 下拉快捷插入前置步骤变量
      if (el.dataset.insertFor && el.value) {
        const targetInput = document.getElementById(el.dataset.insertFor);
        if (targetInput) {
          const start = targetInput.selectionStart ?? targetInput.value.length;
          const end = targetInput.selectionEnd ?? targetInput.value.length;
          targetInput.value = targetInput.value.slice(0, start) + el.value + targetInput.value.slice(end);
          targetInput.focus();
          targetInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
        el.value = '';
        return;
      }

      // 2. 起点触发器与元数据更新
      if (el.id === 'cfg-wf-icon') { state.current.icon = el.value.trim() || '⚡'; renderFlowchart(); renderList(); return; }
      if (el.id === 'cfg-wf-name') { state.current.name = el.value.trim() || '未命名工作流'; renderFlowchart(); renderList(); return; }
      if (el.id === 'cfg-wf-desc') { state.current.description = el.value.trim(); return; }
      if (el.id === 'cfg-expose-tool') { state.current.exposeAsTool = el.checked; renderFlowchart(); renderList(); return; }
      if (el.id === 'cfg-trig-type') {
        state.current.trigger = { ...(state.current.trigger || {}), type: el.value };
        renderConfigDrawer();
        renderFlowchart();
        renderList();
        return;
      }
      if (['cfg-cron-mode', 'cfg-cron-time', 'cfg-cron-dow', 'cfg-cron-interval'].includes(el.id)) {
        const mode = $('#cfg-cron-mode')?.value || 'daily';
        if (mode !== 'custom') {
          const time = $('#cfg-cron-time')?.value || '08:00';
          const dow = $('#cfg-cron-dow')?.value || '1';
          const intervalMin = $('#cfg-cron-interval')?.value || 30;
          state.current.trigger.cron = buildCronFromVisual(mode, time, dow, intervalMin);
        }
        renderConfigDrawer();
        renderFlowchart();
        renderList();
        return;
      }
      if (el.id === 'cfg-cron-raw') {
        state.current.trigger.cron = el.value.trim();
        renderFlowchart();
        renderList();
        return;
      }

      // 3. 输入参数编辑
      const inpRow = el.closest('[data-inp-idx]');
      if (inpRow && el.dataset.inpField) {
        const idx = Number(inpRow.dataset.inpIdx);
        if (state.current.inputs[idx]) {
          state.current.inputs[idx][el.dataset.inpField] = el.value;
          renderRunInputsForm();
        }
        return;
      }

      // 4. 工具 Schema 自动表单字段更新
      if (el.dataset.toolArg) {
        const target = resolveStepContainer(state.selectedTarget);
        if (!target?.step) return;
        if (!target.step.config.arguments || typeof target.step.config.arguments !== 'object') {
          target.step.config.arguments = {};
        }
        const key = el.dataset.toolArg;
        let val = el.value;
        if (val === '') {
          delete target.step.config.arguments[key];
        } else {
          if (el.dataset.argType === 'number' && !val.includes('{{')) {
            const n = Number(val);
            if (Number.isFinite(n)) val = n;
          } else if (el.dataset.argType === 'boolean') {
            val = val === 'true';
          }
          target.step.config.arguments[key] = val;
        }
        renderFlowchart();
        return;
      }

      // 5. 常规步骤属性更新
      const pathKey = el.dataset.stepPath;
      if (!pathKey) return;
      const target = resolveStepContainer(pathKey);
      if (!target?.step) return;

      if (el.dataset.stepProp) {
        target.step[el.dataset.stepProp] = el.value;
      } else if (el.dataset.cfg) {
        if (el.type === 'checkbox') {
          target.step.config[el.dataset.cfg] = el.checked;
        } else if (el.dataset.isJson === 'true') {
          try { target.step.config[el.dataset.cfg] = JSON.parse(el.value || '{}'); } catch (_) {}
        } else {
          target.step.config[el.dataset.cfg] = el.value;
        }
      }
      renderFlowchart();
      if (el.dataset.rerenderDrawer === 'true') {
        if (target.step.type === 'tool') target.step.config.arguments = {};
        renderConfigDrawer();
      }
    };

    cfgDrawer?.addEventListener('input', handleDrawerChange);
    cfgDrawer?.addEventListener('change', handleDrawerChange);

    // 历史记录点击查看瀑布流
    $('#wf-runs-list')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-run-id]');
      if (btn) loadRunDetail(btn.dataset.runId);
    });
  }

  bindEvents();

  return {
    loadAll,
    handleSseEvent
  };
}
