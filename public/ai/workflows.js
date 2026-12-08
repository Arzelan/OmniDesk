/**
 * OmniDesk 3.0 声明式工作流前端模块（方案 A · 快捷指令式卡片编排器）
 * - 支持 7 种积木卡片编排、条件分支双栏嵌套、变量胶囊一键插入
 * - 支持 AI 一句话生成 / 改写工作流草案
 * - 支持实时试跑、SSE 步骤脉冲状态高亮、执行历史瀑布流回溯
 * - 支持暴露为 2.0 Agent 工具、Cron 定时与 Webhook 触发配置
 */

import { $, escapeHtml, fetchJson, formatTime, showToast } from './api.js';

const STEP_META = {
  tool: { icon: '🔧', label: '工具 / MCP' },
  llm: { icon: '🤖', label: '大模型推理' },
  agent: { icon: '🧠', label: '2.0 小助手' },
  condition: { icon: '🔀', label: '条件分支' },
  http: { icon: '🌐', label: 'HTTP 请求' },
  template: { icon: '🧩', label: '模板转换' },
  notify: { icon: '📬', label: '推送收件箱' },
  email: { icon: '📧', label: '推送提醒邮箱' }
};

const OPERATORS = [
  { value: 'not_empty', label: '非空 (not_empty)' },
  { value: 'is_empty', label: '为空 (is_empty)' },
  { value: 'equals', label: '等于 (equals)' },
  { value: 'not_equals', label: '不等于 (not_equals)' },
  { value: 'contains', label: '包含 (contains)' },
  { value: 'not_contains', label: '不包含 (not_contains)' },
  { value: 'gt', label: '大于 (>)' },
  { value: 'gte', label: '大于等于 (>=)' },
  { value: 'lt', label: '小于 (<)' },
  { value: 'lte', label: '小于等于 (<=)' },
  { value: 'regex', label: '正则匹配 (regex)' }
];

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function createDefaultStep(type, seq = 1) {
  const id = `step_${type}_${seq}_${Math.random().toString(36).slice(2, 5)}`;
  const meta = STEP_META[type] || STEP_META.template;
  const base = { id, name: `${meta.label} ${seq}`, type, enabled: true, onError: 'stop', config: {} };
  if (type === 'tool') {
    base.config = { toolName: 'omnidesk_current_time', arguments: {} };
  } else if (type === 'llm') {
    base.config = { slot: 'chat', modelId: '', systemPrompt: '', prompt: '', temperature: 0.5, enableThinking: false };
  } else if (type === 'agent') {
    base.config = { agentId: 'default', prompt: '', workspaceDir: '', maxSteps: 6 };
  } else if (type === 'condition') {
    base.config = { left: '', operator: 'not_empty', right: '', thenSteps: [], elseSteps: [] };
  } else if (type === 'http') {
    base.config = { method: 'GET', url: 'https://', headers: {}, body: '', timeoutMs: 15000 };
  } else if (type === 'template') {
    base.config = { template: '', parseJson: false };
  } else if (type === 'notify') {
    base.config = { title: '⚡ 工作流通知', content: '', agentId: 'default' };
  } else if (type === 'email') {
    base.config = { to: '', subject: '📧 {{sys.date}} OmniDesk 工作流通知', content: '', renderMarkdownHtml: true };
  }
  return base;
}

export function createWorkflowsModule({ onStatusChanged, ensureVaultUnlocked }) {
  const state = {
    workflows: [],
    current: null,
    isNewDraft: false,
    tools: [],
    agents: [],
    models: [],
    runs: [],
    selectedRunId: '',
    runningRunId: '',
    stepLiveStatus: {}, // { [stepId]: 'running' | 'completed' | 'failed' }
    collapsedSteps: new Set(),
    lastFocusedInput: null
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
      $('#wf-editor-wrap')?.classList.add('hidden');
    }
    setTimeout(() => startWorkflowTour(false), 320);
  }

  /**
   * 3.0 卡片式工作流交互式教学引导（首次进入自动提示，可随时跳过或点击「📖 玩法引导」重学）
   */
  function startWorkflowTour(force = false) {
    if (!window.OmniTour) return;
    window.OmniTour.start({
      id: 'workflow_v3',
      title: '⚡ 3.0 卡片工作流教学',
      force,
      steps: [
        {
          selector: '.wf-ai-banner',
          title: '1. 一句话让 AI 帮你搭好工作流',
          content:
            '不需要从零拼积木！直接在上方输入框用自然语言描述需求（例如“每天 8 点查提醒和随手记，总结后发我邮箱”），点击 <strong>✨ AI 生成新工作流</strong> 即可一键生成可运行草案；选中已有流程还能点 <strong>🪄 AI 改写当前流程</strong>。'
        },
        {
          selector: '.wf-sidebar',
          title: '2. 左侧工作流目录与开箱模板',
          content:
            '系统已内置 3 条实用模板（<strong>每日个人早报 / 订阅巡检 / 深度研报</strong>），点击任意条目即可在右侧查看和微调；所有工作流均以标准 JSON 保存在本地并支持 WebDAV 同步。'
        },
        {
          selector: '.wf-meta-grid',
          title: '3. 触发方式、输入参数与 Agent 双向互通',
          content:
            '支持 <strong>手动 / Cron 定时 / Webhook</strong> 三种触发方式。勾选顶部 <strong>「暴露为 Agent 工具」</strong> 后，2.0 小助手在聊天时也能直接把这条工作流当作确定性工具来调用！'
        },
        {
          selector: '#wf-var-pills',
          title: '4. 变量胶囊：零记忆成本串起上下文',
          content:
            '点击任意变量胶囊（如 <code>{{sys.date}}</code>、<code>{{input.xxx}}</code>、<code>{{前置stepId.content}}</code>），会自动插入到你刚才聚焦的输入框光标处，不用手敲变量名。'
        },
        {
          selector: '#wf-steps-container',
          title: '5. 自上而下的积木卡片流',
          content:
            '流程按卡片顺序执行，支持 <strong>↑/↓ 调整顺序、折叠收起、失败中断或继续</strong>，以及 <strong>🔀 条件分支（Then / Else）</strong> 左右双栏嵌套；执行时每张卡片会亮起实时状态边框。'
        },
        {
          selector: '.wf-add-bar',
          title: '6. 8 种确定性 + 智能积木随心组合',
          content:
            '点击这里随时追加积木：<strong>🔧 工具/MCP</strong>、<strong>🤖 大模型</strong>、<strong>🧠 内嵌 2.0 小助手</strong>、<strong>🔀 条件分支</strong>、<strong>🌐 HTTP</strong>、<strong>🧩 零 Token 模板</strong>、<strong>📬 推送收件箱</strong> 以及 <strong>📧 推送提醒邮箱</strong>。'
        },
        {
          selector: '#btn-wf-run',
          title: '7. 无需先保存，随时试跑看瀑布流',
          content:
            '改完积木直接点 <strong>▶ 立即试跑</strong> 即可基于当前草稿测试，下方瀑布流会完整记录每一步的输入、输出与耗时（写入 SQLite 可随时回溯）。满意后再点 <strong>💾 保存工作流</strong> 上线！'
        }
      ]
    });
  }

  async function loadRuns(workflowId) {
    if (!workflowId || state.isNewDraft) {
      state.runs = [];
      renderRunsList();
      return;
    }
    try {
      const res = await fetchJson(`/api/ai/workflows/${encodeURIComponent(workflowId)}/runs?limit=20`);
      state.runs = res.runs || [];
      renderRunsList();
      if (state.runs.length && (!state.selectedRunId || !state.runs.some((r) => r.runId === state.selectedRunId))) {
        await loadRunDetail(state.runs[0].runId);
      } else if (!state.runs.length) {
        $('#wf-run-waterfall').innerHTML =
          '<div class="text-xs text-muted" style="padding:18px; text-align:center;">暂无历史记录，点击上方「▶ 立即试跑」测试此工作流。</div>';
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

  /* ==================== 列表与编辑器渲染 ==================== */

  function renderList() {
    const box = $('#wf-list');
    const badge = $('#wf-count-badge');
    if (badge) badge.textContent = `${state.workflows.length} 条`;
    if (!box) return;

    if (!state.workflows.length) {
      box.innerHTML = '<div class="text-xs text-muted" style="padding:16px; text-align:center;">暂无工作流，点击「+ 新建空白」或用 AI 生成。</div>';
      return;
    }

    box.innerHTML = state.workflows
      .map((wf) => {
        const active = state.current && state.current.id === wf.id && !state.isNewDraft;
        const trigBadge =
          wf.trigger?.type === 'cron'
            ? `<span class="wf-tag cron">⏱ ${escapeHtml(wf.trigger.cron || 'cron')}</span>`
            : wf.trigger?.type === 'webhook'
              ? '<span class="wf-tag">🔗 Webhook</span>'
              : '<span class="wf-tag">▶ 手动</span>';
        const statusBadge =
          wf.lastRunStatus === 'completed'
            ? '<span class="wf-tag ok">✓ 成功</span>'
            : wf.lastRunStatus === 'failed'
              ? '<span class="wf-tag err">✕ 失败</span>'
              : '';
        return `
          <div class="wf-list-item ${active ? 'active' : ''}" data-wf-id="${escapeHtml(wf.id)}">
            <div class="row-between" style="gap:6px; margin-bottom:4px;">
              <strong class="truncate" style="font-size:13px;">${escapeHtml(wf.icon || '⚡')} ${escapeHtml(wf.name)}</strong>
              ${wf.enabled === false ? '<span class="wf-tag">已停用</span>' : ''}
            </div>
            <div class="text-xs text-muted truncate" style="margin-bottom:5px;">${escapeHtml(wf.description || `${(wf.steps || []).length} 个步骤`)}</div>
            <div class="row" style="gap:4px; flex-wrap:wrap;">
              ${trigBadge}
              ${wf.exposeAsTool ? '<span class="wf-tag tool">🤖 Agent工具</span>' : ''}
              ${statusBadge}
            </div>
          </div>
        `;
      })
      .join('');
  }

  function selectWorkflow(wf, isNewDraft = false) {
    state.current = deepClone(wf);
    state.isNewDraft = Boolean(isNewDraft);
    state.stepLiveStatus = {};
    state.selectedRunId = '';

    $('#wf-empty-state')?.classList.add('hidden');
    $('#wf-editor-wrap')?.classList.remove('hidden');

    $('#wf-icon').value = state.current.icon || '⚡';
    $('#wf-name').value = state.current.name || '';
    $('#wf-desc').value = state.current.description || '';
    $('#wf-enabled').checked = state.current.enabled !== false;
    $('#wf-expose-tool').checked = Boolean(state.current.exposeAsTool);

    const trigType = state.current.trigger?.type || 'manual';
    $('#wf-trigger-type').value = trigType;
    $('#wf-trigger-cron').value = state.current.trigger?.cron || '0 8 * * *';
    updateTriggerVisibility();
    updateToolNameHint();

    renderList();
    renderInputsEditor();
    renderVarPills();
    renderSteps();
    renderRunInputsForm();
    loadRuns(state.current.id);
  }

  function updateTriggerVisibility() {
    if (!state.current) return;
    const t = $('#wf-trigger-type').value;
    $('#wf-cron-box')?.classList.toggle('hidden', t !== 'cron');
    $('#wf-webhook-box')?.classList.toggle('hidden', t !== 'webhook');
    if (t === 'webhook') {
      const origin = window.location.origin;
      const token = state.current.trigger?.webhookToken || '保存后生成';
      $('#wf-webhook-url').value = `${origin}/api/ai/workflows/${encodeURIComponent(state.current.id)}/webhook?token=${encodeURIComponent(token)}`;
    }
  }

  function updateToolNameHint() {
    const el = $('#wf-tool-name-hint');
    if (!el || !state.current) return;
    if (state.current.exposeAsTool) {
      el.textContent = `2.0 Agent 工具名: ${state.current.toolName || 'wf_' + state.current.id}`;
    } else {
      el.textContent = '未向 2.0 Agent 暴露工具';
    }
  }

  function renderInputsEditor() {
    const box = $('#wf-inputs-editor');
    if (!box || !state.current) return;
    const inputs = state.current.inputs || [];
    if (!inputs.length) {
      box.innerHTML = '<div class="text-xs text-muted">暂无输入参数（无参工作流可直接运行）。</div>';
      return;
    }
    box.innerHTML = inputs
      .map(
        (inp, idx) => `
        <div class="row" style="gap:5px; flex-wrap:wrap;" data-inp-idx="${idx}">
          <input type="text" class="mono" data-inp-field="key" value="${escapeHtml(inp.key || '')}" placeholder="参数键(如 topic)" style="width:96px; font-size:11px; padding:4px 6px;" />
          <input type="text" data-inp-field="label" value="${escapeHtml(inp.label || '')}" placeholder="中文显示名" style="width:105px; font-size:11px; padding:4px 6px;" />
          <select data-inp-field="type" style="width:74px; font-size:11px; padding:4px;">
            <option value="string" ${inp.type === 'string' ? 'selected' : ''}>文本</option>
            <option value="text" ${inp.type === 'text' ? 'selected' : ''}>多行</option>
            <option value="number" ${inp.type === 'number' ? 'selected' : ''}>数字</option>
            <option value="boolean" ${inp.type === 'boolean' ? 'selected' : ''}>布尔</option>
          </select>
          <input type="text" data-inp-field="default" value="${escapeHtml(inp.default ?? '')}" placeholder="默认值" style="flex:1; min-width:80px; font-size:11px; padding:4px 6px;" />
          <label class="row text-xs" style="gap:2px;"><input type="checkbox" data-inp-field="required" ${inp.required ? 'checked' : ''} />必填</label>
          <button type="button" class="btn btn-outline btn-xs" data-del-inp="${idx}" style="padding:2px 6px; color:var(--error);">✕</button>
        </div>
      `
      )
      .join('');
  }

  function collectAllStepVars(steps, acc = []) {
    for (const s of steps || []) {
      if (s.type === 'llm' || s.type === 'agent') {
        acc.push({ expr: `{{${s.id}.content}}`, label: `${s.name}·正文` });
      } else if (s.type === 'template') {
        acc.push({ expr: `{{${s.id}.text}}`, label: `${s.name}·结果` });
      } else if (s.type === 'http') {
        acc.push({ expr: `{{${s.id}.data}}`, label: `${s.name}·数据` });
      } else {
        acc.push({ expr: `{{${s.id}}}`, label: `${s.name}` });
      }
      if (s.type === 'condition') {
        collectAllStepVars(s.config?.thenSteps || [], acc);
        collectAllStepVars(s.config?.elseSteps || [], acc);
      }
    }
    return acc;
  }

  function renderVarPills() {
    const box = $('#wf-var-pills');
    if (!box || !state.current) return;
    const pills = [
      { expr: '{{sys.date}}', label: '今日日期' },
      { expr: '{{sys.time}}', label: '当前时间' }
    ];
    for (const inp of state.current.inputs || []) {
      if (inp.key) pills.push({ expr: `{{input.${inp.key}}}`, label: `输入·${inp.label || inp.key}` });
    }
    collectAllStepVars(state.current.steps || [], pills);

    box.innerHTML =
      '<span class="text-xs text-muted" style="align-self:center;">可用变量：</span>' +
      pills
        .map(
          (p) =>
            `<button type="button" class="wf-var-pill" data-insert-var="${escapeHtml(p.expr)}" title="点击插入 ${escapeHtml(p.expr)}">${escapeHtml(p.label)} <code>${escapeHtml(p.expr)}</code></button>`
        )
        .join('');
  }

  /**
   * 递归渲染单个积木卡片（支持顶层步骤与条件分支内部步骤）
   */
  function renderStepCardHtml(step, idx, total, pathPrefix = '') {
    const pathKey = pathPrefix ? `${pathPrefix}.${idx}` : `${idx}`;
    const meta = STEP_META[step.type] || STEP_META.template;
    const collapsed = state.collapsedSteps.has(step.id);
    const live = state.stepLiveStatus[step.id] || '';
    const liveClass = live ? `is-${live}` : '';
    const liveBadge =
      live === 'running'
        ? '<span class="wf-tag cron">⏳ 执行中...</span>'
        : live === 'completed'
          ? '<span class="wf-tag ok">✓ 完成</span>'
          : live === 'failed'
            ? '<span class="wf-tag err">✕ 失败</span>'
            : '';

    let bodyHtml = '';
    const cfg = step.config || {};

    if (step.type === 'tool') {
      const toolOpts = state.tools
        .map(
          (t) =>
            `<option value="${escapeHtml(t.name)}" ${cfg.toolName === t.name ? 'selected' : ''}>${escapeHtml(t.category || t.source)} · ${escapeHtml(t.name)}</option>`
        )
        .join('');
      const hasCurrent = state.tools.some((t) => t.name === cfg.toolName);
      const argsStr = typeof cfg.arguments === 'string' ? cfg.arguments : JSON.stringify(cfg.arguments || {}, null, 2);
      bodyHtml = `
        <div class="row" style="gap:8px; flex-wrap:wrap;">
          <div style="flex:1; min-width:220px;">
            <div class="text-xs text-muted" style="margin-bottom:3px;">选择工具 / MCP</div>
            <select data-step-path="${pathKey}" data-cfg="toolName" style="width:100%; font-size:12px;">
              ${!hasCurrent && cfg.toolName ? `<option value="${escapeHtml(cfg.toolName)}" selected>${escapeHtml(cfg.toolName)}</option>` : ''}
              ${toolOpts}
            </select>
          </div>
        </div>
        <div>
          <div class="text-xs text-muted" style="margin-bottom:3px;">调用参数 JSON（值内支持 <code>{{变量}}</code> 占位符）</div>
          <textarea class="mono" rows="3" data-step-path="${pathKey}" data-cfg="arguments" data-is-json="true" style="width:100%; font-size:12px;">${escapeHtml(argsStr)}</textarea>
        </div>
      `;
    } else if (step.type === 'llm') {
      const modelOpts =
        '<option value="">跟随所选槽位自动路由</option>' +
        state.models
          .map(
            (m) =>
              `<option value="${escapeHtml(m.id)}" ${cfg.modelId === m.id ? 'selected' : ''}>${escapeHtml(m.name || m.modelId)}</option>`
          )
          .join('');
      bodyHtml = `
        <div class="row" style="gap:8px; flex-wrap:wrap;">
          <label class="row text-xs" style="gap:4px;">槽位
            <select data-step-path="${pathKey}" data-cfg="slot" style="width:auto; font-size:12px;">
              <option value="chat" ${cfg.slot === 'chat' ? 'selected' : ''}>对话 (chat)</option>
              <option value="utility" ${cfg.slot === 'utility' ? 'selected' : ''}>轻量后台 (utility)</option>
              <option value="vision" ${cfg.slot === 'vision' ? 'selected' : ''}>视觉 (vision)</option>
            </select>
          </label>
          <label class="row text-xs" style="gap:4px;">指定模型
            <select data-step-path="${pathKey}" data-cfg="modelId" style="width:auto; max-width:220px; font-size:12px;">${modelOpts}</select>
          </label>
          <label class="row text-xs" style="gap:4px;">温度
            <input type="number" step="0.1" min="0" max="2" data-step-path="${pathKey}" data-cfg="temperature" value="${escapeHtml(cfg.temperature ?? 0.6)}" style="width:62px; font-size:12px;" />
          </label>
          <label class="row text-xs" style="gap:4px; cursor:pointer;">
            <input type="checkbox" data-step-path="${pathKey}" data-cfg="enableThinking" ${cfg.enableThinking ? 'checked' : ''} /> 开启思考
          </label>
        </div>
        <div>
          <div class="text-xs text-muted" style="margin-bottom:3px;">System Prompt（可选）</div>
          <textarea rows="2" data-step-path="${pathKey}" data-cfg="systemPrompt" placeholder="设定角色与输出格式要求..." style="width:100%; font-size:12px;">${escapeHtml(cfg.systemPrompt || '')}</textarea>
        </div>
        <div>
          <div class="text-xs text-muted" style="margin-bottom:3px;">User Prompt（支持点击上方变量胶囊插入前置步骤结果）</div>
          <textarea rows="4" data-step-path="${pathKey}" data-cfg="prompt" placeholder="例如：请根据以下数据生成摘要：{{step_1}}" style="width:100%; font-size:12px;">${escapeHtml(cfg.prompt || '')}</textarea>
        </div>
      `;
    } else if (step.type === 'agent') {
      const agentOpts = state.agents
        .map(
          (a) =>
            `<option value="${escapeHtml(a.id)}" ${cfg.agentId === a.id ? 'selected' : ''}>${escapeHtml(a.avatar || '🤖')} ${escapeHtml(a.name)}</option>`
        )
        .join('');
      bodyHtml = `
        <div class="row" style="gap:8px; flex-wrap:wrap;">
          <label class="row text-xs" style="gap:4px;">指定 2.0 小助手
            <select data-step-path="${pathKey}" data-cfg="agentId" style="width:auto; font-size:12px;">
              ${agentOpts || '<option value="default">默认小助手</option>'}
            </select>
          </label>
          <label class="row text-xs" style="gap:4px;">最大工具步数
            <input type="number" min="1" max="12" data-step-path="${pathKey}" data-cfg="maxSteps" value="${escapeHtml(cfg.maxSteps ?? 6)}" style="width:58px; font-size:12px;" />
          </label>
          <input type="text" data-step-path="${pathKey}" data-cfg="workspaceDir" value="${escapeHtml(cfg.workspaceDir || '')}" placeholder="可选：授权本地工作区路径" style="flex:1; min-width:160px; font-size:12px;" />
        </div>
        <div>
          <div class="text-xs text-muted" style="margin-bottom:3px;">交给小助手自主执行的任务指令（将自动携带其 SOUL、记忆、Skill 与工具权限）</div>
          <textarea rows="3" data-step-path="${pathKey}" data-cfg="prompt" placeholder="描述需要小助手自主探索完成的子任务..." style="width:100%; font-size:12px;">${escapeHtml(cfg.prompt || '')}</textarea>
        </div>
      `;
    } else if (step.type === 'condition') {
      const opOpts = OPERATORS.map(
        (o) => `<option value="${o.value}" ${cfg.operator === o.value ? 'selected' : ''}>${o.label}</option>`
      ).join('');
      const thenSteps = Array.isArray(cfg.thenSteps) ? cfg.thenSteps : [];
      const elseSteps = Array.isArray(cfg.elseSteps) ? cfg.elseSteps : [];
      bodyHtml = `
        <div class="row" style="gap:6px; flex-wrap:wrap;">
          <input type="text" class="mono" data-step-path="${pathKey}" data-cfg="left" value="${escapeHtml(cfg.left || '')}" placeholder="左侧值，如 {{step_1}}" style="flex:1; min-width:150px; font-size:12px;" />
          <select data-step-path="${pathKey}" data-cfg="operator" style="width:auto; font-size:12px;">${opOpts}</select>
          <input type="text" class="mono" data-step-path="${pathKey}" data-cfg="right" value="${escapeHtml(cfg.right || '')}" placeholder="对比值（判空可留空）" style="flex:1; min-width:120px; font-size:12px;" />
        </div>
        <div class="wf-branch-grid">
          <div class="wf-branch-col then-col">
            <div class="row-between">
              <strong class="text-xs" style="color:var(--success);">✅ 满足条件时执行 (Then)</strong>
              <select class="wf-branch-add" data-branch-add="${pathKey}.then" style="width:auto; font-size:11px; padding:2px 6px;">
                <option value="">+ 添加子步骤</option>
                <option value="tool">🔧 工具</option>
                <option value="llm">🤖 大模型</option>
                <option value="agent">🧠 小助手</option>
                <option value="http">🌐 HTTP</option>
                <option value="template">🧩 模板</option>
                <option value="notify">📬 通知</option>
                <option value="email">📧 提醒邮箱</option>
              </select>
            </div>
            ${
              thenSteps.length
                ? thenSteps.map((st, i) => renderStepCardHtml(st, i, thenSteps.length, `${pathKey}.then`)).join('')
                : '<div class="text-xs text-muted" style="padding:8px; text-align:center;">暂无子步骤</div>'
            }
          </div>
          <div class="wf-branch-col else-col">
            <div class="row-between">
              <strong class="text-xs" style="color:var(--warning);">❌ 不满足时执行 (Else)</strong>
              <select class="wf-branch-add" data-branch-add="${pathKey}.else" style="width:auto; font-size:11px; padding:2px 6px;">
                <option value="">+ 添加子步骤</option>
                <option value="tool">🔧 工具</option>
                <option value="llm">🤖 大模型</option>
                <option value="agent">🧠 小助手</option>
                <option value="http">🌐 HTTP</option>
                <option value="template">🧩 模板</option>
                <option value="notify">📬 通知</option>
                <option value="email">📧 提醒邮箱</option>
              </select>
            </div>
            ${
              elseSteps.length
                ? elseSteps.map((st, i) => renderStepCardHtml(st, i, elseSteps.length, `${pathKey}.else`)).join('')
                : '<div class="text-xs text-muted" style="padding:8px; text-align:center;">暂无子步骤</div>'
            }
          </div>
        </div>
      `;
    } else if (step.type === 'http') {
      const headersStr = typeof cfg.headers === 'string' ? cfg.headers : JSON.stringify(cfg.headers || {}, null, 2);
      const bodyStr = typeof cfg.body === 'object' ? JSON.stringify(cfg.body, null, 2) : String(cfg.body ?? '');
      bodyHtml = `
        <div class="row" style="gap:6px;">
          <select data-step-path="${pathKey}" data-cfg="method" style="width:92px; font-size:12px;">
            ${['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => `<option value="${m}" ${cfg.method === m ? 'selected' : ''}>${m}</option>`).join('')}
          </select>
          <input type="text" class="mono" data-step-path="${pathKey}" data-cfg="url" value="${escapeHtml(cfg.url || '')}" placeholder="https://api.example.com/..." style="flex:1; font-size:12px;" />
        </div>
        <div class="wf-meta-grid">
          <div>
            <div class="text-xs text-muted" style="margin-bottom:3px;">Headers JSON</div>
            <textarea class="mono" rows="2" data-step-path="${pathKey}" data-cfg="headers" data-is-json="true" style="width:100%; font-size:11px;">${escapeHtml(headersStr)}</textarea>
          </div>
          <div>
            <div class="text-xs text-muted" style="margin-bottom:3px;">Body（POST/PUT 时发送，支持 JSON 或模板）</div>
            <textarea class="mono" rows="2" data-step-path="${pathKey}" data-cfg="body" style="width:100%; font-size:11px;">${escapeHtml(bodyStr)}</textarea>
          </div>
        </div>
      `;
    } else if (step.type === 'template') {
      bodyHtml = `
        <div class="row-between">
          <span class="text-xs text-muted">确定性模板拼接（0 Token 消耗，支持任意 <code>{{变量}}</code>）</span>
          <label class="row text-xs" style="gap:4px; cursor:pointer;">
            <input type="checkbox" data-step-path="${pathKey}" data-cfg="parseJson" ${cfg.parseJson ? 'checked' : ''} /> 输出解析为 JSON
          </label>
        </div>
        <textarea rows="3" data-step-path="${pathKey}" data-cfg="template" placeholder="例如：# 报告\n日期：{{sys.date}}\n内容：{{step_1.content}}" style="width:100%; font-size:12px;">${escapeHtml(cfg.template || '')}</textarea>
      `;
    } else if (step.type === 'notify') {
      bodyHtml = `
        <div class="row" style="gap:8px; flex-wrap:wrap;">
          <input type="text" data-step-path="${pathKey}" data-cfg="title" value="${escapeHtml(cfg.title || '')}" placeholder="通知标题（支持 {{sys.date}}）" style="flex:1; font-size:12px;" />
        </div>
        <div>
          <div class="text-xs text-muted" style="margin-bottom:3px;">通知正文（支持 Markdown 与变量引用，将推送到 2.0 主动收件箱与桌面通知）</div>
          <textarea rows="3" data-step-path="${pathKey}" data-cfg="content" placeholder="例如：{{step_summary.content}}" style="width:100%; font-size:12px;">${escapeHtml(cfg.content || '')}</textarea>
        </div>
      `;
    } else if (step.type === 'email') {
      bodyHtml = `
        <div class="row" style="gap:8px; flex-wrap:wrap;">
          <input type="text" data-step-path="${pathKey}" data-cfg="subject" value="${escapeHtml(cfg.subject || '')}" placeholder="邮件主题（支持 {{sys.date}}）" style="flex:1; min-width:200px; font-size:12px;" />
          <input type="text" data-step-path="${pathKey}" data-cfg="to" value="${escapeHtml(cfg.to || '')}" placeholder="收件人邮箱（留空自动发往系统已配置提醒邮箱）" style="flex:1; min-width:220px; font-size:12px;" />
        </div>
        <div class="row-between">
          <span class="text-xs text-muted">将通过「📧 邮箱管理」已配置的 SMTP 自动投递至提醒邮箱（留空收件人即使用兜底提醒邮箱 / 本人邮箱）</span>
          <label class="row text-xs" style="gap:4px; cursor:pointer; white-space:nowrap;">
            <input type="checkbox" data-step-path="${pathKey}" data-cfg="renderMarkdownHtml" ${cfg.renderMarkdownHtml !== false ? 'checked' : ''} /> Markdown 自动转精美 HTML 邮件
          </label>
        </div>
        <textarea rows="4" data-step-path="${pathKey}" data-cfg="content" placeholder="邮件正文（支持 Markdown 与变量胶囊，例如：{{step_summary.content}}）" style="width:100%; font-size:12px;">${escapeHtml(cfg.content || '')}</textarea>
      `;
    }

    return `
      <div class="wf-step-card ${collapsed ? 'collapsed' : ''} ${liveClass}" data-step-id="${escapeHtml(step.id)}" data-step-type="${escapeHtml(step.type)}">
        <div class="wf-step-head">
          <div class="row" style="gap:6px; flex:1; min-width:180px;">
            <span class="wf-step-badge">${meta.icon} ${meta.label}</span>
            <input type="text" data-step-path="${pathKey}" data-step-prop="name" value="${escapeHtml(step.name)}" style="flex:1; min-width:110px; font-size:12px; font-weight:600; padding:3px 7px;" />
            <code class="text-xs text-muted" style="cursor:pointer;" data-copy-var="{{${escapeHtml(step.id)}}}" title="点击复制变量引用 {{${escapeHtml(step.id)}}}">${escapeHtml(step.id)}</code>
            ${liveBadge}
          </div>
          <div class="row" style="gap:4px;">
            <select data-step-path="${pathKey}" data-step-prop="onError" title="单步失败策略" style="width:auto; font-size:11px; padding:2px 5px;">
              <option value="stop" ${step.onError !== 'continue' ? 'selected' : ''}>失败中断</option>
              <option value="continue" ${step.onError === 'continue' ? 'selected' : ''}>失败继续</option>
            </select>
            <button type="button" class="btn btn-outline btn-xs" data-move-step="${pathKey}" data-dir="-1" ${idx === 0 ? 'disabled' : ''} title="上移">↑</button>
            <button type="button" class="btn btn-outline btn-xs" data-move-step="${pathKey}" data-dir="1" ${idx === total - 1 ? 'disabled' : ''} title="下移">↓</button>
            <button type="button" class="btn btn-outline btn-xs" data-toggle-collapse="${escapeHtml(step.id)}">${collapsed ? '展开' : '收起'}</button>
            <button type="button" class="btn btn-outline btn-xs" data-del-step="${pathKey}" style="color:var(--error);" title="删除步骤">✕</button>
          </div>
        </div>
        <div class="wf-step-body">${bodyHtml}</div>
      </div>
    `;
  }

  function renderSteps() {
    const box = $('#wf-steps-container');
    if (!box || !state.current) return;
    const steps = state.current.steps || [];
    if (!steps.length) {
      box.innerHTML = '<div class="text-xs text-muted" style="padding:20px; text-align:center;">还没有任何积木步骤，点击下方按钮添加第一步吧。</div>';
      return;
    }
    box.innerHTML = steps
      .map((st, idx) => {
        const card = renderStepCardHtml(st, idx, steps.length, '');
        return idx < steps.length - 1 ? `${card}<div class="wf-step-connector"></div>` : card;
      })
      .join('');
  }

  function renderRunInputsForm() {
    const box = $('#wf-run-inputs-form');
    if (!box || !state.current) return;
    const inputs = state.current.inputs || [];
    if (!inputs.length) {
      box.innerHTML = '<div class="text-xs text-muted">此工作流无需手动输入参数，可直接点击「▶ 立即试跑」。</div>';
      return;
    }
    box.innerHTML = inputs
      .map((inp) => {
        const val = inp.default ?? '';
        const inputEl =
          inp.type === 'text'
            ? `<textarea rows="2" data-run-input="${escapeHtml(inp.key)}" placeholder="${escapeHtml(inp.description || '')}" style="width:100%; font-size:12px;">${escapeHtml(val)}</textarea>`
            : inp.type === 'boolean'
              ? `<select data-run-input="${escapeHtml(inp.key)}" style="width:100%; font-size:12px;"><option value="true" ${val === true || val === 'true' ? 'selected' : ''}>true</option><option value="false" ${val !== true && val !== 'true' ? 'selected' : ''}>false</option></select>`
              : `<input type="${inp.type === 'number' ? 'number' : 'text'}" data-run-input="${escapeHtml(inp.key)}" value="${escapeHtml(val)}" placeholder="${escapeHtml(inp.description || '')}" style="width:100%; font-size:12px;" />`;
        return `
          <div>
            <div class="text-xs fw-600" style="margin-bottom:3px;">${escapeHtml(inp.label || inp.key)} ${inp.required ? '<span style="color:var(--error);">*</span>' : ''}</div>
            ${inputEl}
          </div>
        `;
      })
      .join('');
  }

  function renderRunsList() {
    const box = $('#wf-runs-list');
    if (!box) return;
    if (!state.runs.length) {
      box.innerHTML = '<div class="text-xs text-muted" style="padding:12px; text-align:center;">暂无执行记录</div>';
      return;
    }
    box.innerHTML = state.runs
      .map((r) => {
        const active = r.runId === state.selectedRunId;
        const icon = r.status === 'completed' ? '✅' : r.status === 'failed' ? '❌' : '⏳';
        const dur = r.durationMs != null ? `${(r.durationMs / 1000).toFixed(1)}s` : '-';
        return `
          <div class="wf-run-item ${active ? 'active' : ''}" data-run-id="${escapeHtml(r.runId)}">
            <div class="row-between">
              <span>${icon} ${escapeHtml(r.triggerType || 'manual')}</span>
              <span class="text-xs text-muted">${dur}</span>
            </div>
            <div class="text-xs text-muted" style="margin-top:2px;">${escapeHtml(formatTime(r.startedAt))}</div>
          </div>
        `;
      })
      .join('');
  }

  function renderWaterfall(detail) {
    const box = $('#wf-run-waterfall');
    const summary = $('#wf-run-summary');
    if (!box || !detail) return;

    const durText = detail.durationMs != null ? `${(detail.durationMs / 1000).toFixed(2)}s` : '-';
    const tokens = detail.usage?.total_tokens ? ` · ${detail.usage.total_tokens} tokens` : '';
    if (summary) {
      summary.textContent = `状态: ${detail.status} · 耗时: ${durText}${tokens}`;
    }

    const steps = detail.steps || [];
    const headerErr = detail.errorText
      ? `<div class="wf-waterfall-step" style="border-color:var(--error); color:var(--error); font-size:12px;">❌ 流程异常：${escapeHtml(detail.errorText)}</div>`
      : '';

    if (!steps.length) {
      box.innerHTML = headerErr || '<div class="text-xs text-muted" style="padding:14px; text-align:center;">暂无步骤轨迹。</div>';
      return;
    }

    box.innerHTML =
      headerErr +
      steps
        .map((st, i) => {
          const icon = st.status === 'completed' ? '✅' : st.status === 'failed' ? '❌' : '⏳';
          const dur = st.durationMs != null ? `${st.durationMs}ms` : '-';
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
                <span>${icon} <strong>${escapeHtml(st.nodeId)}</strong> <span class="text-xs text-muted">(${escapeHtml(st.nodeType)})</span></span>
                <span class="text-xs text-muted">${dur}</span>
              </summary>
              ${st.errorText ? `<div class="text-xs" style="color:var(--error); margin-top:6px;">错误：${escapeHtml(st.errorText)}</div>` : ''}
              <pre>${escapeHtml(String(outText || '').slice(0, 4000))}</pre>
            </details>
          `;
        })
        .join('');
  }

  /* ==================== 路径定位与步骤增删改 ==================== */

  function resolveStepContainer(pathKey) {
    const parts = String(pathKey).split('.');
    let list = state.current.steps;
    for (let i = 0; i < parts.length - 1; i++) {
      const token = parts[i];
      if (token === 'then') {
        // 已在上一步定位到对象
        continue;
      } else if (token === 'else') {
        continue;
      } else {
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
    }
    const index = Number(parts[parts.length - 1]);
    return { list, index, step: list[index] };
  }

  function resolveBranchList(branchKey) {
    // 形如 "1.then" 或 "1.then.0.else"
    const parts = String(branchKey).split('.');
    const branchSide = parts.pop(); // 'then' | 'else'
    const target = resolveStepContainer(parts.join('.'));
    if (!target || !target.step) return null;
    const key = branchSide === 'then' ? 'thenSteps' : 'elseSteps';
    if (!Array.isArray(target.step.config[key])) target.step.config[key] = [];
    return target.step.config[key];
  }

  function syncTopMetaFromDom() {
    if (!state.current) return;
    state.current.icon = ($('#wf-icon')?.value || '⚡').trim() || '⚡';
    state.current.name = ($('#wf-name')?.value || '未命名工作流').trim() || '未命名工作流';
    state.current.description = ($('#wf-desc')?.value || '').trim();
    state.current.enabled = Boolean($('#wf-enabled')?.checked);
    state.current.exposeAsTool = Boolean($('#wf-expose-tool')?.checked);
    state.current.trigger = {
      ...(state.current.trigger || {}),
      type: $('#wf-trigger-type')?.value || 'manual',
      cron: ($('#wf-trigger-cron')?.value || '0 8 * * *').trim()
    };
  }

  /* ==================== 核心操作：保存 / 删除 / 试跑 / AI 生成 ==================== */

  async function saveCurrentWorkflow() {
    if (!state.current) return;
    syncTopMetaFromDom();
    try {
      let res;
      if (state.isNewDraft) {
        res = await fetchJson('/api/ai/workflows', {
          method: 'POST',
          body: JSON.stringify(state.current)
        });
      } else {
        res = await fetchJson(`/api/ai/workflows/${encodeURIComponent(state.current.id)}`, {
          method: 'PUT',
          body: JSON.stringify(state.current)
        });
      }
      showToast(`✅ 工作流「${res.workflow.name}」已保存`);
      state.isNewDraft = false;
      await loadAll(res.workflow.id);
      if (typeof onStatusChanged === 'function') onStatusChanged();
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
    if (!confirm(`确定删除工作流「${state.current.name}」吗？此操作不可撤销。`)) return;
    try {
      await fetchJson(`/api/ai/workflows/${encodeURIComponent(state.current.id)}`, { method: 'DELETE' });
      showToast('已删除工作流');
      state.current = null;
      await loadAll();
      if (typeof onStatusChanged === 'function') onStatusChanged();
    } catch (err) {
      showToast(`删除失败: ${err.message}`);
    }
  }

  async function runCurrentWorkflow() {
    if (!state.current) return;
    syncTopMetaFromDom();

    const inputs = {};
    document.querySelectorAll('[data-run-input]').forEach((el) => {
      inputs[el.dataset.runInput] = el.value;
    });

    const runBtn = $('#btn-wf-run');
    const abortBtn = $('#btn-wf-abort');
    if (runBtn) {
      runBtn.disabled = true;
      runBtn.textContent = '⏳ 运行中...';
    }
    abortBtn?.classList.remove('hidden');
    state.stepLiveStatus = {};
    renderSteps();

    try {
      const targetId = state.current.id || 'draft';
      const res = await fetchJson(`/api/ai/workflows/${encodeURIComponent(targetId)}/run`, {
        method: 'POST',
        body: JSON.stringify({ inputs, workflowOverride: state.current })
      });
      if (res.detail) {
        renderWaterfall(res.detail);
      }
      showToast(`✅ 工作流执行完成（耗时 ${((res.durationMs || 0) / 1000).toFixed(1)}s）`);
      await loadAll(state.isNewDraft ? '' : state.current.id);
    } catch (err) {
      if (err.code === 'VAULT_LOCKED' && typeof ensureVaultUnlocked === 'function') {
        const unlocked = await ensureVaultUnlocked('工作流需要调用大模型，请先解锁 1.0 加密金库。');
        if (unlocked) return runCurrentWorkflow();
      }
      showToast(`工作流执行失败: ${err.message}`, 4000);
      if (!state.isNewDraft) await loadRuns(state.current.id);
    } finally {
      state.runningRunId = '';
      if (runBtn) {
        runBtn.disabled = false;
        runBtn.textContent = '▶ 立即试跑';
      }
      abortBtn?.classList.add('hidden');
    }
  }

  async function generateByAi(modifyCurrent = false) {
    const reqText = ($('#wf-ai-prompt')?.value || '').trim();
    if (!reqText) {
      showToast('请先在输入框描述你想要的工作流需求');
      $('#wf-ai-prompt')?.focus();
      return;
    }
    if (modifyCurrent && !state.current) {
      showToast('请先在左侧选择一条工作流，或点击「✨ AI 生成新工作流」');
      return;
    }

    const btn = modifyCurrent ? $('#btn-wf-ai-modify') : $('#btn-wf-ai-gen');
    const oldText = btn?.textContent || '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '✨ AI 构思编排中...';
    }

    try {
      if (modifyCurrent) syncTopMetaFromDom();
      const res = await fetchJson('/api/ai/workflows/ai-generate', {
        method: 'POST',
        body: JSON.stringify({
          requirement: reqText,
          existingWorkflow: modifyCurrent ? state.current : null
        })
      });
      if (res.workflow) {
        selectWorkflow(res.workflow, !modifyCurrent || state.isNewDraft);
        showToast('✨ AI 已生成工作流积木草案！你可以直接微调、试跑，满意后点击「💾 保存工作流」', 4200);
      }
    } catch (err) {
      if (err.code === 'VAULT_LOCKED' && typeof ensureVaultUnlocked === 'function') {
        const unlocked = await ensureVaultUnlocked('AI 生成工作流需要调用对话模型，请先解锁加密金库。');
        if (unlocked) return generateByAi(modifyCurrent);
      }
      showToast(`AI 生成失败: ${err.message}`, 4000);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = oldText;
      }
    }
  }

  /* ==================== SSE 实时事件响应 ==================== */

  function handleSseEvent(eventName, payload) {
    if (!state.current || !payload) return;
    if (payload.workflowId && payload.workflowId !== state.current.id) return;

    if (eventName === 'workflow.run_start') {
      state.runningRunId = payload.runId || '';
      state.stepLiveStatus = {};
      renderSteps();
    } else if (eventName === 'workflow.step_start' && payload.stepId) {
      state.stepLiveStatus[payload.stepId] = 'running';
      const card = document.querySelector(`.wf-step-card[data-step-id="${CSS.escape(payload.stepId)}"]`);
      if (card) {
        card.classList.remove('is-completed', 'is-failed');
        card.classList.add('is-running');
      }
    } else if (eventName === 'workflow.step_end' && payload.stepId) {
      const st = payload.status === 'failed' ? 'failed' : 'completed';
      state.stepLiveStatus[payload.stepId] = st;
      const card = document.querySelector(`.wf-step-card[data-step-id="${CSS.escape(payload.stepId)}"]`);
      if (card) {
        card.classList.remove('is-running', 'is-completed', 'is-failed');
        card.classList.add(`is-${st}`);
      }
    }
  }

  /* ==================== 事件绑定 ==================== */

  function bindEvents() {
    // 追踪当前聚焦的文本输入框，便于点击变量胶囊直接插入光标处
    $('#wf-editor-wrap')?.addEventListener('focusin', (e) => {
      if (e.target && (e.target.tagName === 'TEXTAREA' || (e.target.tagName === 'INPUT' && e.target.type === 'text'))) {
        state.lastFocusedInput = e.target;
      }
    });

    $('#btn-wf-refresh')?.addEventListener('click', () => loadAll());
    $('#btn-wf-tour')?.addEventListener('click', () => startWorkflowTour(true));
    $('#btn-wf-new')?.addEventListener('click', () => {
      selectWorkflow(
        {
          id: `wf_${Date.now().toString(36)}`,
          name: '新建个人工作流',
          icon: '⚡',
          description: '',
          enabled: true,
          exposeAsTool: false,
          trigger: { type: 'manual', cron: '0 8 * * *' },
          inputs: [],
          steps: [createDefaultStep('llm', 1)]
        },
        true
      );
      $('#wf-name')?.focus();
    });

    $('#btn-wf-ai-gen')?.addEventListener('click', () => generateByAi(false));
    $('#btn-wf-ai-modify')?.addEventListener('click', () => generateByAi(true));
    $('#wf-ai-prompt')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        generateByAi(false);
      }
    });

    $('#btn-wf-save')?.addEventListener('click', saveCurrentWorkflow);
    $('#btn-wf-delete')?.addEventListener('click', deleteCurrentWorkflow);
    $('#btn-wf-run')?.addEventListener('click', runCurrentWorkflow);
    $('#btn-wf-abort')?.addEventListener('click', async () => {
      if (!state.runningRunId) return;
      await fetchJson(`/api/ai/workflows/runs/${encodeURIComponent(state.runningRunId)}/abort`, { method: 'POST' });
      showToast('已发送中止指令');
    });

    // 左侧列表切换
    $('#wf-list')?.addEventListener('click', (e) => {
      const item = e.target.closest('.wf-list-item');
      if (!item) return;
      const wf = state.workflows.find((w) => w.id === item.dataset.wfId);
      if (wf) selectWorkflow(wf, false);
    });

    // 触发器与工具开关联动
    $('#wf-trigger-type')?.addEventListener('change', () => {
      syncTopMetaFromDom();
      updateTriggerVisibility();
    });
    $('#wf-cron-preset')?.addEventListener('change', (e) => {
      if (e.target.value) {
        $('#wf-trigger-cron').value = e.target.value;
        e.target.value = '';
        syncTopMetaFromDom();
      }
    });
    $('#btn-wf-copy-webhook')?.addEventListener('click', () => {
      const url = $('#wf-webhook-url')?.value || '';
      if (url) {
        navigator.clipboard?.writeText(url);
        showToast('已复制 Webhook 触发地址');
      }
    });
    $('#wf-expose-tool')?.addEventListener('change', () => {
      syncTopMetaFromDom();
      updateToolNameHint();
    });

    // 输入参数增删改
    $('#btn-wf-add-input')?.addEventListener('click', () => {
      if (!state.current) return;
      if (!Array.isArray(state.current.inputs)) state.current.inputs = [];
      state.current.inputs.push({ key: `arg_${state.current.inputs.length + 1}`, label: '参数', type: 'string', default: '', required: false });
      renderInputsEditor();
      renderVarPills();
      renderRunInputsForm();
    });

    $('#wf-inputs-editor')?.addEventListener('input', (e) => {
      const row = e.target.closest('[data-inp-idx]');
      if (!row || !state.current) return;
      const idx = Number(row.dataset.inpIdx);
      const field = e.target.dataset.inpField;
      if (!field || !state.current.inputs[idx]) return;
      state.current.inputs[idx][field] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
      renderVarPills();
      renderRunInputsForm();
    });

    $('#wf-inputs-editor')?.addEventListener('change', (e) => {
      const row = e.target.closest('[data-inp-idx]');
      if (!row || !state.current) return;
      const idx = Number(row.dataset.inpIdx);
      const field = e.target.dataset.inpField;
      if (!field || !state.current.inputs[idx]) return;
      state.current.inputs[idx][field] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
      renderVarPills();
      renderRunInputsForm();
    });

    $('#wf-inputs-editor')?.addEventListener('click', (e) => {
      const delBtn = e.target.closest('[data-del-inp]');
      if (!delBtn || !state.current) return;
      state.current.inputs.splice(Number(delBtn.dataset.delInp), 1);
      renderInputsEditor();
      renderVarPills();
      renderRunInputsForm();
    });

    // 变量胶囊一键插入光标处
    $('#wf-var-pills')?.addEventListener('click', (e) => {
      const pill = e.target.closest('[data-insert-var]');
      if (!pill) return;
      const expr = pill.dataset.insertVar;
      const target = state.lastFocusedInput;
      if (target && document.body.contains(target)) {
        const start = target.selectionStart ?? target.value.length;
        const end = target.selectionEnd ?? target.value.length;
        target.value = target.value.slice(0, start) + expr + target.value.slice(end);
        target.focus();
        target.setSelectionRange(start + expr.length, start + expr.length);
        target.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        navigator.clipboard?.writeText(expr);
        showToast(`已复制变量 ${expr}`);
      }
    });

    // 添加顶层积木步骤
    document.querySelectorAll('[data-add-step]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!state.current) return;
        const type = btn.dataset.addStep;
        if (!Array.isArray(state.current.steps)) state.current.steps = [];
        state.current.steps.push(createDefaultStep(type, state.current.steps.length + 1));
        renderSteps();
        renderVarPills();
      });
    });

    // 积木步骤卡片内事件委托
    const stepsContainer = $('#wf-steps-container');
    stepsContainer?.addEventListener('click', (e) => {
      if (!state.current) return;

      const copyEl = e.target.closest('[data-copy-var]');
      if (copyEl) {
        navigator.clipboard?.writeText(copyEl.dataset.copyVar);
        showToast(`已复制 ${copyEl.dataset.copyVar}`);
        return;
      }

      const colBtn = e.target.closest('[data-toggle-collapse]');
      if (colBtn) {
        const sid = colBtn.dataset.toggleCollapse;
        if (state.collapsedSteps.has(sid)) state.collapsedSteps.delete(sid);
        else state.collapsedSteps.add(sid);
        renderSteps();
        return;
      }

      const moveBtn = e.target.closest('[data-move-step]');
      if (moveBtn) {
        const target = resolveStepContainer(moveBtn.dataset.moveStep);
        if (!target) return;
        const dir = Number(moveBtn.dataset.dir);
        const nextIdx = target.index + dir;
        if (nextIdx >= 0 && nextIdx < target.list.length) {
          const [moved] = target.list.splice(target.index, 1);
          target.list.splice(nextIdx, 0, moved);
          renderSteps();
          renderVarPills();
        }
        return;
      }

      const delBtn = e.target.closest('[data-del-step]');
      if (delBtn) {
        const target = resolveStepContainer(delBtn.dataset.delStep);
        if (!target) return;
        target.list.splice(target.index, 1);
        renderSteps();
        renderVarPills();
      }
    });

    const handleStepFieldUpdate = (e) => {
      if (!state.current) return;
      // 条件分支内添加子步骤
      if (e.target.classList.contains('wf-branch-add') && e.target.value) {
        const branchList = resolveBranchList(e.target.dataset.branchAdd);
        if (branchList) {
          branchList.push(createDefaultStep(e.target.value, branchList.length + 1));
          renderSteps();
          renderVarPills();
        }
        return;
      }

      const pathKey = e.target.dataset.stepPath;
      if (!pathKey) return;
      const target = resolveStepContainer(pathKey);
      if (!target || !target.step) return;

      const prop = e.target.dataset.stepProp;
      const cfgKey = e.target.dataset.cfg;
      if (prop) {
        target.step[prop] = e.target.value;
        if (prop === 'name') renderVarPills();
      } else if (cfgKey) {
        if (e.target.type === 'checkbox') {
          target.step.config[cfgKey] = e.target.checked;
        } else if (e.target.dataset.isJson === 'true') {
          try {
            target.step.config[cfgKey] = JSON.parse(e.target.value || '{}');
          } catch (_) {
            // 输入过程中的半成品 JSON 暂不破坏原对象，失焦时再提醒
          }
        } else {
          target.step.config[cfgKey] = e.target.value;
        }
      }
    };

    stepsContainer?.addEventListener('input', handleStepFieldUpdate);
    stepsContainer?.addEventListener('change', handleStepFieldUpdate);

    // 历史记录点击查看瀑布流
    $('#wf-runs-list')?.addEventListener('click', (e) => {
      const item = e.target.closest('[data-run-id]');
      if (item) loadRunDetail(item.dataset.runId);
    });
  }

  bindEvents();

  return {
    loadAll,
    handleSseEvent
  };
}
