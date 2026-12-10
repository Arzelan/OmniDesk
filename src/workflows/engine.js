/**
 * OmniDesk 3.0 声明式工作流执行引擎（Workflow Engine）
 * - 基于 2.0 统一 RunContext 与 nodeTypeRegistry（llm.chat / tool.call）无缝编排
 * - 支持 7 种确定性 + 智能积木：tool / llm / agent / condition / http / template / notify
 * - 内置零外部依赖 5 位 Cron 表达式调度器（分 时 日 月 周）
 * - 内置 AI 自然语言生成/改写工作流能力（对话即编排）
 */

const { RunContext, nodeTypeRegistry, renderTemplate, getByPath } = require('../core/runnable');
const { assertSafeExternalUrl } = require('../core/security');
const { resolveModelSlot } = require('../core/ai-settings');
const { getRunDetailWithSteps } = require('../core/db');
const agentStore = require('../agent/store');
const { runAgentLoop } = require('../agent/loop');
const notifier = require('../scheduler/notifier');
const emailManager = require('../email/manager');
const workflowStore = require('./store');

// 正在执行中的工作流控制器，用于随时中断
const activeWorkflowRuns = new Map();

// Cron 调度器状态（防同一分钟重复触发）
let schedulerTimer = null;
const lastCronMinuteKey = new Map();

/**
 * 递归渲染字符串、数组、对象中的 {{var}} 模板占位符
 * 如果整个字符串恰好是单一 "{{path}}"，尝试保留其原始类型（例如数字/布尔/对象），除非需要拼接
 */
function renderValue(val, scope) {
  if (typeof val === 'string') {
    const exact = val.match(/^\s*\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}\s*$/);
    if (exact) {
      const resolved = getByPath(scope, exact[1]);
      if (resolved !== undefined) return resolved;
    }
    return renderTemplate(val, scope);
  }
  if (Array.isArray(val)) {
    return val.map((item) => renderValue(item, scope));
  }
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = renderValue(v, scope);
    }
    return out;
  }
  return val;
}

/**
 * 将任意值规范化为适合条件比较的文本或数值
 */
function isEmptyValue(val) {
  if (val === undefined || val === null) return true;
  if (typeof val === 'string') {
    const t = val.trim();
    return t === '' || t === '[]' || t === '{}' || t === 'null' || t === 'undefined';
  }
  if (Array.isArray(val)) return val.length === 0;
  if (typeof val === 'object') {
    if (Array.isArray(val.items) && val.items.length === 0 && Object.keys(val).length <= 2) return true;
    return Object.keys(val).length === 0;
  }
  return false;
}

function toCompareString(val) {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  try {
    return JSON.stringify(val);
  } catch (_) {
    return String(val);
  }
}

/**
 * 计算条件分支表达式
 */
function evaluateCondition(leftVal, operator = 'not_empty', rightVal = '') {
  const op = String(operator || 'not_empty').toLowerCase();
  const leftStr = toCompareString(leftVal).trim();
  const rightStr = toCompareString(rightVal).trim();

  switch (op) {
    case 'not_empty':
      return !isEmptyValue(leftVal);
    case 'is_empty':
      return isEmptyValue(leftVal);
    case 'equals':
      return leftStr === rightStr;
    case 'not_equals':
      return leftStr !== rightStr;
    case 'contains':
      return leftStr.toLowerCase().includes(rightStr.toLowerCase());
    case 'not_contains':
      return !leftStr.toLowerCase().includes(rightStr.toLowerCase());
    case 'gt':
      return Number(leftStr) > Number(rightStr);
    case 'gte':
      return Number(leftStr) >= Number(rightStr);
    case 'lt':
      return Number(leftStr) < Number(rightStr);
    case 'lte':
      return Number(leftStr) <= Number(rightStr);
    case 'regex':
      try {
        return new RegExp(rightStr, 'i').test(leftStr);
      } catch (_) {
        return false;
      }
    default:
      return !isEmptyValue(leftVal);
  }
}

/**
 * 规范化工作流输入参数（填充默认值并校验必填项）
 */
function prepareWorkflowInputs(workflow, rawInputs = {}) {
  const inputObj = rawInputs && typeof rawInputs === 'object' ? { ...rawInputs } : {};
  const defs = Array.isArray(workflow.inputs) ? workflow.inputs : [];

  for (const def of defs) {
    const key = def.key;
    let val = inputObj[key];
    if (val === undefined || val === null || val === '') {
      if (def.default !== undefined && def.default !== '') {
        val = def.default;
      }
    }
    if (def.required && (val === undefined || val === null || String(val).trim() === '')) {
      throw new Error(`缺少必填输入参数：${def.label || key} (${key})`);
    }
    if (def.type === 'number' && val !== undefined && val !== '') {
      const n = Number(val);
      if (Number.isFinite(n)) val = n;
    } else if (def.type === 'boolean' && val !== undefined && val !== '') {
      val = val === true || val === 'true' || val === '1';
    }
    if (val !== undefined) inputObj[key] = val;
  }
  return inputObj;
}

/**
 * 合并 Token 用量统计
 */
function accumulateUsage(total, delta) {
  if (!delta || typeof delta !== 'object') return;
  total.prompt_tokens = (total.prompt_tokens || 0) + (Number(delta.prompt_tokens) || 0);
  total.completion_tokens = (total.completion_tokens || 0) + (Number(delta.completion_tokens) || 0);
  total.total_tokens = (total.total_tokens || 0) + (Number(delta.total_tokens) || 0);
}

/**
 * 构建供模板解析的完整作用域
 */
function buildScope(ctx) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return {
    sys: {
      date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
      time: `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
      iso: now.toISOString(),
      timestamp: Date.now()
    },
    ...ctx.vars
  };
}

/**
 * 执行一组顺序步骤（支持 condition 分支递归执行）
 */
async function executeStepList(steps, ctx, workflow, runtimeMeta) {
  let lastOutput = null;

  for (const step of steps) {
    if (ctx.abortSignal.aborted) {
      throw new Error('工作流已被用户手动中止');
    }
    if (step.enabled === false) continue;

    const scope = buildScope(ctx);
    const stepStartedAt = Date.now();
    ctx.emit('workflow.step_start', {
      workflowId: workflow.id,
      stepId: step.id,
      stepName: step.name,
      stepType: step.type
    });

    try {
      let stepOutput = null;

      if (step.type === 'tool') {
        const toolNode = nodeTypeRegistry.get('tool.call');
        if (!toolNode) throw new Error('未找到 tool.call 执行节点');
        const toolName = String(renderTemplate(step.config?.toolName || '', scope)).trim();
        if (!toolName) throw new Error(`步骤「${step.name}」未配置要调用的工具名`);
        const renderedArgs = renderValue(step.config?.arguments || {}, scope);

        const res = await ctx.executeNode(
          toolNode,
          {
            toolName,
            arguments: renderedArgs && typeof renderedArgs === 'object' ? renderedArgs : {},
            agentId: ctx.agentId || 'default',
            workspaceDir: ctx.workspaceDir || '',
            workflowDepth: (runtimeMeta.depth || 0) + 1
          },
          step.id
        );
        stepOutput = res?.output ?? res;
      } else if (step.type === 'llm') {
        const llmNode = nodeTypeRegistry.get('llm.chat');
        if (!llmNode) throw new Error('未找到 llm.chat 执行节点');
        const slot = step.config?.slot || 'chat';
        const modelId = String(step.config?.modelId || '').trim();
        let targetModel = null;
        if (modelId) {
          const allModels = ctx.bridge.getModels({ includeSecrets: true });
          targetModel = allModels.find((m) => m.id === modelId) || null;
        }
        if (!targetModel) {
          targetModel = resolveModelSlot(slot, {}, ctx.bridge, { includeSecrets: true }).model;
        }
        if (!targetModel) {
          throw new Error(`步骤「${step.name}」无法解析可用模型（槽位: ${slot}），请先在「模型槽位」中配置并确保金库已解锁`);
        }

        const systemPrompt = renderTemplate(step.config?.systemPrompt || '', scope);
        const userPrompt = renderTemplate(step.config?.prompt || '', scope);
        if (!userPrompt.trim()) throw new Error(`步骤「${step.name}」的提示词不能为空`);

        const res = await ctx.executeNode(
          llmNode,
          {
            messages: [{ role: 'user', content: userPrompt }],
            systemPrompt,
            temperature: Number.isFinite(Number(step.config?.temperature)) ? Number(step.config.temperature) : 0.6,
            enableThinking: Boolean(step.config?.enableThinking),
            modelOverride: targetModel
          },
          step.id
        );
        accumulateUsage(runtimeMeta.totalUsage, res?.usage || res?.output?.usage);
        stepOutput = {
          content: res?.output?.content || '',
          reasoning: res?.output?.reasoning || '',
          modelName: targetModel.name || targetModel.modelId,
          usage: res?.usage || res?.output?.usage || {}
        };
        ctx.vars[step.id] = stepOutput;
      } else if (step.type === 'agent') {
        const agentId = String(step.config?.agentId || 'default');
        const agent = agentStore.getAgentById(agentId) || agentStore.getAgentById('default');
        if (!agent) throw new Error(`未找到指定小助手：${agentId}`);
        const prompt = renderTemplate(step.config?.prompt || '', scope);
        if (!prompt.trim()) throw new Error(`步骤「${step.name}」未填写交给小助手的任务指令`);

        const agentNode = {
          type: 'workflow.agent',
          async execute(input, runCtx) {
            const loopRes = await runAgentLoop({
              ctx: runCtx,
              agent,
              historyMessages: [],
              userMessage: { role: 'user', content: input.prompt },
              workspaceDir: input.workspaceDir || '',
              maxSteps: input.maxSteps || 6,
              enableThinking: false
            });
            accumulateUsage(runtimeMeta.totalUsage, loopRes.usage);
            return {
              output: {
                content: loopRes.content || '',
                reasoning: loopRes.reasoning || '',
                toolCallsCount: Array.isArray(loopRes.toolTrace) ? loopRes.toolTrace.length : 0,
                toolTrace: loopRes.toolTrace || [],
                modelName: loopRes.modelName || ''
              },
              usage: loopRes.usage
            };
          }
        };
        const res = await ctx.executeNode(
          agentNode,
          {
            agentId: agent.id,
            agentName: agent.name,
            prompt,
            workspaceDir: renderTemplate(step.config?.workspaceDir || '', scope),
            maxSteps: Number(step.config?.maxSteps) || 6
          },
          step.id
        );
        stepOutput = res?.output ?? res;
      } else if (step.type === 'condition') {
        const leftRaw = step.config?.left ?? '';
        const rightRaw = step.config?.right ?? '';
        const leftVal = renderValue(leftRaw, scope);
        const rightVal = renderValue(rightRaw, scope);
        const operator = step.config?.operator || 'not_empty';

        const condNode = {
          type: 'workflow.condition',
          async execute() {
            const matched = evaluateCondition(leftVal, operator, rightVal);
            return {
              output: {
                matched,
                branch: matched ? 'then' : 'else',
                operator,
                leftPreview: toCompareString(leftVal).slice(0, 300),
                rightPreview: toCompareString(rightVal).slice(0, 200)
              }
            };
          }
        };
        const res = await ctx.executeNode(
          condNode,
          { left: leftRaw, operator, right: rightRaw },
          step.id
        );
        stepOutput = res?.output ?? res;

        const branchSteps = stepOutput.matched
          ? (Array.isArray(step.config?.thenSteps) ? step.config.thenSteps : [])
          : (Array.isArray(step.config?.elseSteps) ? step.config.elseSteps : []);
        if (branchSteps.length > 0) {
          const branchOut = await executeStepList(branchSteps, ctx, workflow, runtimeMeta);
          if (branchOut !== null && branchOut !== undefined) {
            lastOutput = branchOut;
          }
        }
      } else if (step.type === 'http') {
        const url = String(renderTemplate(step.config?.url || '', scope)).trim();
        if (!/^https?:\/\//i.test(url)) {
          throw new Error(`步骤「${step.name}」的 HTTP URL 无效（需以 http:// 或 https:// 开头）`);
        }
        await assertSafeExternalUrl(url, {
          allowPrivateNetwork: false,
          selfPort: Number(process.env.PORT || 3456)
        });
        const method = String(step.config?.method || 'GET').toUpperCase();
        const headers = renderValue(step.config?.headers || {}, scope);
        const rawBody = step.config?.body;
        const renderedBody = rawBody !== undefined && rawBody !== '' ? renderValue(rawBody, scope) : undefined;
        const timeoutMs = Math.max(1000, Math.min(60000, Number(step.config?.timeoutMs) || 15000));

        const httpNode = {
          type: 'workflow.http',
          async execute() {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            const onParentAbort = () => controller.abort();
            ctx.abortSignal.addEventListener('abort', onParentAbort, { once: true });
            try {
              const fetchOpts = {
                method,
                headers: { ...(headers && typeof headers === 'object' ? headers : {}) },
                signal: controller.signal
              };
              if (!['GET', 'HEAD'].includes(method) && renderedBody !== undefined) {
                if (typeof renderedBody === 'object') {
                  if (!Object.keys(fetchOpts.headers).some((k) => k.toLowerCase() === 'content-type')) {
                    fetchOpts.headers['Content-Type'] = 'application/json';
                  }
                  fetchOpts.body = JSON.stringify(renderedBody);
                } else {
                  fetchOpts.body = String(renderedBody);
                }
              }
              const resp = await fetch(url, fetchOpts);
              const text = await resp.text();
              let parsed = null;
              try { parsed = JSON.parse(text); } catch (_) {}
              const out = {
                ok: resp.ok,
                status: resp.status,
                statusText: resp.statusText,
                data: parsed !== null ? parsed : text,
                text: text.slice(0, 8000)
              };
              if (!resp.ok) {
                throw new Error(`HTTP ${resp.status} ${resp.statusText}: ${text.slice(0, 300)}`);
              }
              return { output: out };
            } finally {
              clearTimeout(timer);
              ctx.abortSignal.removeEventListener('abort', onParentAbort);
            }
          }
        };
        const res = await ctx.executeNode(httpNode, { method, url }, step.id);
        stepOutput = res?.output ?? res;
      } else if (step.type === 'template') {
        const tplNode = {
          type: 'workflow.template',
          async execute() {
            const rendered = renderTemplate(step.config?.template || '', scope);
            if (step.config?.parseJson) {
              try {
                return { output: JSON.parse(rendered) };
              } catch (e) {
                throw new Error(`模板 JSON 解析失败: ${e.message}`);
              }
            }
            return { output: { text: rendered, content: rendered } };
          }
        };
        const res = await ctx.executeNode(tplNode, { template: step.config?.template || '' }, step.id);
        stepOutput = res?.output ?? res;
      } else if (step.type === 'notify') {
        const title = renderTemplate(step.config?.title || workflow.name, scope);
        const content = renderTemplate(step.config?.content || '', scope);
        const agentId = String(step.config?.agentId || 'default');
        const agent = agentStore.getAgentById(agentId);

        const notifyNode = {
          type: 'workflow.notify',
          async execute() {
            const item = notifier.pushInboxMessage({
              agentId: agent?.id || 'default',
              agentName: agent?.name || workflow.name,
              agentAvatar: workflow.icon || agent?.avatar || '⚡',
              kind: 'proactive',
              title,
              content: content || '（工作流已完成，无正文内容）'
            });
            return { output: { delivered: true, inboxId: item.id, title: item.title } };
          }
        };
        const res = await ctx.executeNode(notifyNode, { title, contentPreview: content.slice(0, 300) }, step.id);
        stepOutput = res?.output ?? res;
      } else if (step.type === 'email') {
        const to = String(renderTemplate(step.config?.to || '', scope)).trim();
        const subject = String(renderTemplate(step.config?.subject || `${workflow.icon || '⚡'} ${workflow.name}`, scope)).trim();
        const content = renderTemplate(step.config?.content || '', scope);
        const renderHtml = step.config?.renderMarkdownHtml !== false;

        const emailNode = {
          type: 'workflow.email',
          async execute() {
            const html = renderHtml ? buildSimpleEmailHtml(subject, content) : '';
            const sent = await emailManager.sendEmail(
              {
                to,
                subject,
                text: content || '（工作流已完成，无正文内容）',
                html
              },
              ctx.bridge
            );
            return {
              output: {
                delivered: true,
                to: sent.to,
                subject,
                messageId: sent.messageId || ''
              }
            };
          }
        };
        const res = await ctx.executeNode(emailNode, { to: to || '(系统已配置提醒邮箱)', subject }, step.id);
        stepOutput = res?.output ?? res;
      }

      if (step.type !== 'condition') {
        lastOutput = stepOutput;
      }

      ctx.emit('workflow.step_end', {
        workflowId: workflow.id,
        stepId: step.id,
        stepName: step.name,
        stepType: step.type,
        status: 'completed',
        durationMs: Date.now() - stepStartedAt
      });
    } catch (err) {
      const errMsg = err && err.message ? err.message : String(err);
      ctx.vars[step.id] = { error: errMsg, failed: true };
      ctx.emit('workflow.step_end', {
        workflowId: workflow.id,
        stepId: step.id,
        stepName: step.name,
        stepType: step.type,
        status: 'failed',
        error: errMsg,
        durationMs: Date.now() - stepStartedAt
      });
      if (step.onError === 'continue' && !ctx.abortSignal.aborted) {
        continue;
      }
      throw err;
    }
  }

  return lastOutput;
}

/**
 * 运行指定工作流（支持手动、定时、Webhook、以及 2.0 Agent 作为 Tool 调用）
 */
async function executeWorkflow(workflowOrId, rawInputs = {}, bridge, options = {}) {
  const workflow =
    typeof workflowOrId === 'string'
      ? workflowStore.getWorkflowById(workflowOrId)
      : workflowOrId;

  if (!workflow) throw new Error(`工作流不存在：${workflowOrId}`);

  const depth = Number(options.depth || 0);
  if (depth > 2) {
    throw new Error('工作流嵌套调用深度超过上限（最大 2 层），已自动阻断防止递归死循环');
  }

  const normalizedInputs = prepareWorkflowInputs(workflow, rawInputs);
  const triggerType = options.triggerType || 'workflow';

  const ctx = new RunContext({
    triggerType,
    workflowId: workflow.id,
    agentId: options.agentId || '',
    sessionId: options.sessionId || '',
    workspaceDir: options.workspaceDir || '',
    bridge,
    initialVars: { input: normalizedInputs }
  });

  activeWorkflowRuns.set(ctx.runId, ctx.abortController);
  ctx.start(`${workflow.icon || '⚡'} ${workflow.name}`, normalizedInputs);
  ctx.emit('workflow.run_start', {
    workflowId: workflow.id,
    workflowName: workflow.name,
    triggerType,
    inputs: normalizedInputs
  });

  const runtimeMeta = {
    depth,
    totalUsage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  };

  try {
    const finalOutput = await executeStepList(workflow.steps || [], ctx, workflow, runtimeMeta);
    const wrappedOutput =
      finalOutput && typeof finalOutput === 'object' ? finalOutput : { result: finalOutput };

    ctx.finish(wrappedOutput, runtimeMeta.totalUsage);
    workflowStore.recordWorkflowRunMeta(workflow.id, {
      runId: ctx.runId,
      startedAt: ctx.startedAt,
      status: 'completed'
    });
    ctx.emit('workflow.run_end', {
      workflowId: workflow.id,
      status: 'completed',
      usage: runtimeMeta.totalUsage,
      durationMs: Date.now() - ctx.startedAt
    });
    bridge?.writeAppLog?.('INFO', 'WORKFLOW', `工作流执行成功: ${workflow.name}`, {
      workflowId: workflow.id,
      runId: ctx.runId,
      triggerType,
      durationMs: Date.now() - ctx.startedAt
    });

    return {
      ok: true,
      runId: ctx.runId,
      workflowId: workflow.id,
      status: 'completed',
      output: wrappedOutput,
      usage: runtimeMeta.totalUsage,
      durationMs: Date.now() - ctx.startedAt,
      detail: getRunDetailWithSteps(ctx.runId)
    };
  } catch (err) {
    ctx.fail(err);
    workflowStore.recordWorkflowRunMeta(workflow.id, {
      runId: ctx.runId,
      startedAt: ctx.startedAt,
      status: 'failed'
    });
    ctx.emit('workflow.run_end', {
      workflowId: workflow.id,
      status: 'failed',
      error: err?.message || String(err),
      durationMs: Date.now() - ctx.startedAt
    });
    bridge?.writeAppLog?.('ERROR', 'WORKFLOW', `工作流执行失败: ${workflow.name}`, {
      workflowId: workflow.id,
      runId: ctx.runId,
      error: err?.message || String(err)
    });
    return {
      ok: false,
      runId: ctx.runId,
      workflowId: workflow.id,
      status: 'failed',
      error: err?.message || String(err),
      usage: runtimeMeta.totalUsage,
      durationMs: Date.now() - ctx.startedAt,
      detail: getRunDetailWithSteps(ctx.runId)
    };
  } finally {
    activeWorkflowRuns.delete(ctx.runId);
  }
}

function abortWorkflowRun(runId) {
  const ctrl = activeWorkflowRuns.get(String(runId || ''));
  if (!ctrl) return false;
  ctrl.abort();
  return true;
}

/* ==================== 轻量 5 位 Cron 表达式匹配与常驻调度器 ==================== */

function matchCronField(expr, value, min, max) {
  const raw = String(expr || '*').trim();
  if (raw === '*') return true;
  const parts = raw.split(',');
  for (const part of parts) {
    const p = part.trim();
    if (!p) continue;
    if (p.includes('/')) {
      const [rangePart, stepStr] = p.split('/');
      const step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) continue;
      if (rangePart === '*' || rangePart === '') {
        if ((value - min) % step === 0) return true;
      } else if (rangePart.includes('-')) {
        const [s, e] = rangePart.split('-').map(Number);
        if (value >= s && value <= e && (value - s) % step === 0) return true;
      } else {
        const start = Number(rangePart);
        if (value >= start && (value - start) % step === 0) return true;
      }
    } else if (p.includes('-')) {
      const [s, e] = p.split('-').map(Number);
      if (value >= s && value <= e) return true;
    } else {
      const num = Number(p);
      // 周日兼容 0 和 7
      if (min === 0 && max === 7 && num === 7 && value === 0) return true;
      if (num === value) return true;
    }
  }
  return false;
}

/**
 * 判断 5 位 Cron（分 时 日 月 周）是否匹配指定时间
 */
function matchCron(cronExpr, date = new Date()) {
  const fields = String(cronExpr || '').trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const [minF, hourF, domF, monF, dowF] = fields;
  return (
    matchCronField(minF, date.getMinutes(), 0, 59) &&
    matchCronField(hourF, date.getHours(), 0, 23) &&
    matchCronField(domF, date.getDate(), 1, 31) &&
    matchCronField(monF, date.getMonth() + 1, 1, 12) &&
    matchCronField(dowF, date.getDay(), 0, 7)
  );
}

function startWorkflowScheduler(bridge) {
  if (schedulerTimer) clearInterval(schedulerTimer);
  const tick = async () => {
    const now = new Date();
    const minuteKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
    const workflows = workflowStore.listWorkflows();
    for (const wf of workflows) {
      if (!wf.enabled || wf.trigger?.type !== 'cron' || !wf.trigger?.cron) continue;
      if (lastCronMinuteKey.get(wf.id) === minuteKey) continue;
      if (matchCron(wf.trigger.cron, now)) {
        lastCronMinuteKey.set(wf.id, minuteKey);
        executeWorkflow(wf.id, {}, bridge, { triggerType: 'cron' }).catch((err) => {
          console.error(`[OmniDesk Workflow Cron] 执行失败 (${wf.id}):`, err.message);
        });
      }
    }
  };
  schedulerTimer = setInterval(tick, 20000);
  if (typeof schedulerTimer.unref === 'function') schedulerTimer.unref();
}

function stopWorkflowScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
  for (const ctrl of activeWorkflowRuns.values()) {
    try { ctrl.abort(); } catch (_) {}
  }
  activeWorkflowRuns.clear();
}

/* ==================== AI 自然语言生成 / 改写工作流 ==================== */

function extractJsonObject(raw) {
  const str = String(raw || '').trim();
  const fenced = str.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : str;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch (_) {
    return null;
  }
}

/**
 * 根据用户自然语言需求，调用当前对话模型生成标准的 OmniDesk 3.0 工作流 JSON
 */
async function generateWorkflowByAi(requirement, bridge, existingWorkflow = null) {
  const promptText = String(requirement || '').trim();
  if (!promptText) throw new Error('请先输入你想要实现的工作流需求描述');

  const resolved = resolveModelSlot('chat', {}, bridge, { includeSecrets: true });
  if (!resolved.model) {
    throw new Error('尚未配置全局「对话 (chat)」模型槽位或加密金库未解锁，无法使用 AI 生成工作流');
  }

  // 延迟引入避免与 registry 循环依赖
  const toolRegistry = require('../tools/registry');
  const availableTools = toolRegistry
    .listAllTools(bridge, { onlyEnabled: true })
    .filter((t) => t.source !== 'workflow')
    .slice(0, 40)
    .map((t) => `- ${t.name}: ${String(t.description || '').slice(0, 80)}`)
    .join('\n');

  const agents = agentStore
    .listAgents()
    .map((a) => `- ${a.id}: ${a.name} (${String(a.description || '').slice(0, 60)})`)
    .join('\n');

  const systemPrompt = `你是 OmniDesk 3.0 声明式工作流架构师。请根据用户需求，输出一个严格合法的 JSON 对象（不要输出任何额外解释文字，只返回 JSON）。

支持的 trigger.type: "manual" | "cron" | "webhook"（若是 cron，需提供 5 位 cron 表达式，如 "0 8 * * *"）。
支持的 steps 节点类型及 config 规范：
1. "tool": { "toolName": "工具名", "arguments": { ... } }
2. "llm": { "slot": "chat", "systemPrompt": "...", "prompt": "支持 {{input.xxx}} / {{sys.date}} / {{前置stepId}}", "temperature": 0.5 }
3. "agent": { "agentId": "default", "prompt": "交给 2.0 小助手自主完成的任务", "maxSteps": 6 }
4. "condition": { "left": "{{step_1}}", "operator": "not_empty|is_empty|equals|not_equals|contains|gt|lt", "right": "", "thenSteps": [...], "elseSteps": [...] }
5. "http": { "method": "GET|POST", "url": "https://...", "headers": {}, "body": "" }
6. "template": { "template": "确定性文本模板 {{step_1.content}}", "parseJson": false }
7. "notify": { "title": "通知标题", "content": "通知正文 {{step_x.content}}" }
8. "email": { "to": "留空则自动发往系统已配置的提醒邮箱", "subject": "邮件主题 {{sys.date}}", "content": "邮件正文（支持 Markdown）{{step_x.content}}", "renderMarkdownHtml": true }

当前系统可用工具清单（优先使用这些真实存在的工具名）：
${availableTools || '（暂无额外工具）'}

当前系统可用 2.0 小助手清单：
${agents || '- default: 默认小助手'}

JSON 顶层结构：
{
  "name": "简短中文名称",
  "icon": "单个合适 emoji",
  "description": "一句话说明用途",
  "enabled": true,
  "exposeAsTool": true,
  "trigger": { "type": "manual", "cron": "0 8 * * *" },
  "inputs": [{ "key": "topic", "label": "显示名", "type": "string", "default": "", "required": false }],
  "steps": [
    { "id": "step_1", "name": "步骤名", "type": "tool", "config": { ... } }
  ]
}`;

  const userMsg = existingWorkflow
    ? `请基于以下现有工作流 JSON，按用户新要求进行修改优化并输出完整 JSON：\n\n【现有工作流】\n${JSON.stringify(existingWorkflow, null, 2)}\n\n【用户修改要求】\n${promptText}`
    : `请为以下需求设计一条可直接运行的 OmniDesk 3.0 工作流 JSON：\n${promptText}`;

  const llmNode = nodeTypeRegistry.get('llm.chat');
  const ctx = new RunContext({ triggerType: 'workflow_ai_gen', bridge });
  const res = await llmNode.execute(
    {
      messages: [{ role: 'user', content: userMsg }],
      systemPrompt,
      temperature: 0.25,
      enableThinking: false,
      modelOverride: resolved.model
    },
    ctx
  );

  const rawText = res?.output?.content || '';
  const parsed = extractJsonObject(rawText);
  if (!parsed || !Array.isArray(parsed.steps)) {
    throw new Error('AI 未返回有效的工作流 JSON 结构，请尝试把需求描述得更具体后重试');
  }

  return workflowStore.normalizeWorkflow(parsed, existingWorkflow || null);
}

/**
 * 将 Markdown 文本转换为兼容各邮箱客户端的内联样式 HTML（支持标题、表格、列表、加粗、分隔线）
 */
function buildSimpleEmailHtml(subject, rawText) {
  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const inline = (s) =>
    esc(s)
      .replace(/`([^`]+)`/g, '<code style="background:#f1f5f9;padding:1px 5px;border-radius:4px;font-family:monospace;">$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');

  const lines = String(rawText || '').split(/\r?\n/);
  const parts = [];
  let inList = false;
  const closeList = () => {
    if (inList) {
      parts.push('</ul>');
      inList = false;
    }
  };
  const splitRow = (line) => {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    return s.split('|').map((c) => c.trim());
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes('|') && i + 1 < lines.length && /^\|?[\s:|-]+\|?$/.test(lines[i + 1].trim()) && lines[i + 1].includes('-')) {
      closeList();
      const headers = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      i--;
      const ths = headers
        .map((h) => `<th style="border:1px solid #cbd5e1;padding:8px 10px;background:#f8fafc;text-align:left;">${inline(h)}</th>`)
        .join('');
      const trs = rows
        .map(
          (r) =>
            `<tr>${headers
              .map((_, idx) => `<td style="border:1px solid #e2e8f0;padding:8px 10px;">${inline(r[idx] ?? '')}</td>`)
              .join('')}</tr>`
        )
        .join('');
      parts.push(`<table style="border-collapse:collapse;width:100%;margin:12px 0;font-size:13px;"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`);
      continue;
    }
    if (/^\s*(?:---+|===+|\*\*\*+)\s*$/.test(line)) {
      closeList();
      parts.push('<hr style="border:none;border-top:1px solid #e2e8f0;margin:14px 0;" />');
      continue;
    }
    const hm = line.match(/^(#{1,4})\s+(.+)$/);
    if (hm) {
      closeList();
      const sz = hm[1].length === 1 ? '18px' : hm[1].length === 2 ? '16px' : '14px';
      parts.push(`<h3 style="margin:14px 0 6px;font-size:${sz};color:#0f172a;">${inline(hm[2])}</h3>`);
      continue;
    }
    const lm = line.match(/^\s*[-*]\s+(.+)$/);
    if (lm) {
      if (!inList) {
        parts.push('<ul style="margin:6px 0 10px;padding-left:20px;">');
        inList = true;
      }
      parts.push(`<li style="margin:4px 0;">${inline(lm[1])}</li>`);
      continue;
    }
    if (!line.trim()) {
      closeList();
      continue;
    }
    closeList();
    parts.push(`<p style="margin:6px 0;line-height:1.65;">${inline(line)}</p>`);
  }
  closeList();

  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif;max-width:680px;margin:0 auto;padding:20px;color:#1e293b;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;">
    <div style="font-size:16px;font-weight:700;color:#0f172a;padding-bottom:10px;margin-bottom:12px;border-bottom:2px solid #3b82f6;">${esc(subject)}</div>
    <div style="font-size:14px;">${parts.join('\n')}</div>
    <div style="margin-top:18px;padding-top:10px;border-top:1px solid #f1f5f9;font-size:11px;color:#94a3b8;">由 OmniDesk 3.0 声明式工作流引擎自动发送</div>
  </div>`;
}

module.exports = {
  executeWorkflow,
  abortWorkflowRun,
  startWorkflowScheduler,
  stopWorkflowScheduler,
  matchCron,
  generateWorkflowByAi
};
