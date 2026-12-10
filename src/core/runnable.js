/**
 * OmniDesk 2.0 / 3.0 统一可执行节点契约（RunnableNode）与运行上下文（RunContext）
 * 设计目标：
 * 1. 2.0 中的 LLM 调用、Agent 循环、MCP/工具调用、多模态生成均遵循同一套执行与事件规范；
 * 2. 3.0 引入类 Dify 拖拉拽工作流画布时，可直接按 DAG 编排这些节点，无需重构后端执行引擎。
 */

const crypto = require('crypto');
const { aiEventBus } = require('./event-bus');
const { upsertRun, upsertRunStep } = require('./db');
const { resolveModelSlot } = require('./ai-settings');

/**
 * 点路径取值工具：支持从嵌套对象中读取 "llm_1.output.text" 等路径
 */
function getByPath(obj, dotPath) {
  if (!obj || !dotPath) return undefined;
  const parts = String(dotPath).trim().split('.');
  let cur = obj;
  for (const key of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[key];
  }
  return cur;
}

/**
 * 统一变量模板解析器：支持 {{input.query}}、{{sys.date}}、{{nodeId.field}}
 * 2.0 用于提示词模板与 SOUL 注入，3.0 无缝复用于画布节点间变量引用
 */
function renderTemplate(template, scope = {}) {
  if (typeof template !== 'string' || !template.includes('{{')) {
    return template;
  }
  const now = new Date();
  const sys = {
    date: now.toISOString().slice(0, 10),
    time: now.toTimeString().slice(0, 8),
    iso: now.toISOString(),
    timestamp: Date.now()
  };
  const fullScope = { sys, ...scope };

  return template.replace(/\{\{\s*([\u4e00-\u9fa5a-zA-Z0-9_.-]+)\s*\}\}/g, (match, expr) => {
    const val = getByPath(fullScope, expr);
    if (val === undefined || val === null) return match;
    if (typeof val === 'object') {
      try {
        return JSON.stringify(val);
      } catch (_) {
        return String(val);
      }
    }
    return String(val);
  });
}

/**
 * 统一运行上下文（每次对话轮次、后台心跳反思、或 3.0 画布执行均对应一个 RunContext）
 */
class RunContext {
  constructor(options = {}) {
    this.runId = options.runId || ('run-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'));
    this.traceId = options.traceId || ('trace-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'));
    this.rootRunId = options.rootRunId || this.runId;
    this.parentRunId = options.parentRunId || '';
    this.depth = Math.max(0, Number(options.depth) || 0);
    this.maxDepth = Math.max(1, Math.min(5, Number(options.maxDepth) || 2));
    this.triggerType = options.triggerType || 'chat'; // 'chat' | 'heartbeat' | 'workflow' | 'delegation'
    this.agentId = options.agentId || '';
    this.agentName = options.agentName || '';
    this.callStack = Array.isArray(options.callStack) && options.callStack.length > 0
      ? [...options.callStack]
      : (this.agentId ? [this.agentId] : []);
    this.sessionId = options.sessionId || '';
    this.workflowId = options.workflowId || '';
    this.workspaceDir = options.workspaceDir || '';
    this.agentModelSlots = options.agentModelSlots || {};
    this.bridge = options.bridge || null;
    this.delegateAgent = typeof options.delegateAgent === 'function' ? options.delegateAgent : null;
    this.abortController = options.abortController || new AbortController();
    this.startedAt = Date.now();
    this.vars = { ...(options.initialVars || {}) };
  }

  get abortSignal() {
    return this.abortController.signal;
  }

  /**
   * 发射标准化 RunEvent 至全局 SSE 总线（附带分布式追踪元数据）
   */
  emit(eventType, payload = {}) {
    return aiEventBus.emit(eventType, {
      ...payload,
      traceId: this.traceId,
      rootRunId: this.rootRunId,
      parentRunId: this.parentRunId,
      depth: this.depth
    }, {
      runId: this.runId,
      sessionId: this.sessionId,
      agentId: this.agentId
    });
  }

  /**
   * 广播 Agent 运行态变化（统一喂给聊天 UI、未来像素办公室与跨页小墨）
   */
  emitAgentState(state, action = '', extra = {}) {
    return this.emit('agent.state', {
      agentId: this.agentId || 'default',
      agentName: this.agentName || this.agentId || 'AI 助手',
      state, // 'idle' | 'working' | 'waiting_approval'
      action: String(action || ''),
      ...extra
    });
  }

  /**
   * 解析当前运行应使用的指定能力模型槽位（小助手独立覆盖 > 全局默认）
   */
  resolveModel(slotName, options = {}) {
    return resolveModelSlot(slotName, this.agentModelSlots, this.bridge, options);
  }

  /**
   * 记录 Run 开始状态
   */
  start(title = '', input = {}) {
    upsertRun({
      runId: this.runId,
      triggerType: this.triggerType,
      status: 'running',
      agentId: this.agentId,
      sessionId: this.sessionId,
      workflowId: this.workflowId,
      title,
      input,
      startedAt: this.startedAt
    });
    this.emit('run.start', {
      triggerType: this.triggerType,
      title,
      workflowId: this.workflowId
    });
  }

  /**
   * 记录 Run 正常结束
   */
  finish(output = {}, usage = {}) {
    const endedAt = Date.now();
    upsertRun({
      runId: this.runId,
      triggerType: this.triggerType,
      status: 'completed',
      agentId: this.agentId,
      sessionId: this.sessionId,
      workflowId: this.workflowId,
      output,
      usage,
      startedAt: this.startedAt,
      endedAt
    });
    this.emit('run.end', { status: 'completed', usage, durationMs: endedAt - this.startedAt });
  }

  /**
   * 记录 Run 失败
   */
  fail(err) {
    const endedAt = Date.now();
    const errorText = err && err.message ? err.message : String(err || '未知错误');
    upsertRun({
      runId: this.runId,
      triggerType: this.triggerType,
      status: 'failed',
      agentId: this.agentId,
      sessionId: this.sessionId,
      workflowId: this.workflowId,
      errorText,
      startedAt: this.startedAt,
      endedAt
    });
    this.emit('run.error', { error: errorText, durationMs: endedAt - this.startedAt });
  }

  /**
   * 执行单个标准 RunnableNode 并自动记录步骤轨迹与 SSE 事件
   */
  async executeNode(node, input = {}, nodeId = '') {
    const stepId = 'step-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
    const resolvedNodeId = nodeId || node.type || stepId;
    const startedAt = Date.now();

    upsertRunStep({
      stepId,
      runId: this.runId,
      nodeId: resolvedNodeId,
      nodeType: node.type || 'custom',
      status: 'running',
      input,
      startedAt
    });
    this.emit('node.start', { stepId, nodeId: resolvedNodeId, nodeType: node.type || 'custom' });

    try {
      const result = await node.execute(input, this);
      const endedAt = Date.now();
      this.vars[resolvedNodeId] = result?.output ?? result;
      upsertRunStep({
        stepId,
        runId: this.runId,
        nodeId: resolvedNodeId,
        nodeType: node.type || 'custom',
        status: 'completed',
        input,
        output: result || {},
        startedAt,
        endedAt
      });
      this.emit('node.end', {
        stepId,
        nodeId: resolvedNodeId,
        nodeType: node.type || 'custom',
        durationMs: endedAt - startedAt
      });
      return result;
    } catch (err) {
      const endedAt = Date.now();
      const errorText = err && err.message ? err.message : String(err);
      upsertRunStep({
        stepId,
        runId: this.runId,
        nodeId: resolvedNodeId,
        nodeType: node.type || 'custom',
        status: 'failed',
        input,
        errorText,
        startedAt,
        endedAt
      });
      this.emit('node.end', {
        stepId,
        nodeId: resolvedNodeId,
        nodeType: node.type || 'custom',
        status: 'failed',
        error: errorText,
        durationMs: endedAt - startedAt
      });
      throw err;
    }
  }
}

/**
 * 可执行节点注册表（供 2.0 能力模块注册，3.0 画布直接读取节点目录与 Schema）
 */
class NodeTypeRegistry {
  constructor() {
    this.nodes = new Map();
  }

  register(spec) {
    if (!spec || !spec.type || typeof spec.execute !== 'function') {
      throw new Error('RunnableNode 必须包含 type 与 execute(input, ctx) 方法');
    }
    this.nodes.set(spec.type, {
      type: spec.type,
      category: spec.category || 'general',
      name: spec.name || spec.type,
      description: spec.description || '',
      inputSchema: spec.inputSchema || { type: 'object', properties: {} },
      outputSchema: spec.outputSchema || { type: 'object', properties: {} },
      execute: spec.execute
    });
  }

  get(type) {
    return this.nodes.get(type) || null;
  }

  listSpecs() {
    return Array.from(this.nodes.values()).map(({ execute, ...meta }) => meta);
  }
}

const nodeTypeRegistry = new NodeTypeRegistry();

module.exports = {
  RunContext,
  NodeTypeRegistry,
  nodeTypeRegistry,
  renderTemplate,
  getByPath
};
