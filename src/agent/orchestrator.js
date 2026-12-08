/**
 * OmniDesk 多 Agent 委派编排器（Orchestrator）
 * 架构原则：
 * 1. 通过依赖注入（ctx.delegateAgent）接入工具总线，彻底避免 loop.js <-> registry.js 循环依赖；
 * 2. 严格执行环路检测（callStack）、最大深度限制（maxDepth）、权限隔离（不继承写信任）与级联取消（AbortSignal）；
 * 3. 实时推送 delegation.start / delegation.tool / delegation.end 与 agent.state 事件，统一喂给聊天折叠卡片与像素办公室。
 */

const { RunContext } = require('../core/runnable');
const agentStore = require('./store');
const { runAgentLoop } = require('./loop');

/**
 * 构建供 RunContext.delegateAgent 注入的委派函数
 * @param {object} options
 * @param {Function} [options.getAgentById] 可注入（便于单元测试 Mock）
 * @param {Function} [options.runLoopFn] 可注入（便于单元测试 Mock）
 * @param {Function} [options.onDelegationEvent] 推送至父 Run 流式通道的回调 (eventName, payload) => void
 */
function createAgentDelegator(options = {}) {
  const getAgentById = options.getAgentById || ((id) => agentStore.getAgentById(id));
  const runLoopFn = options.runLoopFn || runAgentLoop;
  const onDelegationEvent = typeof options.onDelegationEvent === 'function' ? options.onDelegationEvent : () => {};

  async function delegateAgent(parentCtx, args = {}, toolExecMeta = {}) {
    const targetAgentId = String(args.targetAgentId || args.agentId || '').trim();
    const task = String(args.task || '').trim();
    const contextSummary = String(args.contextSummary || '').trim();
    const inheritWorkspace = args.inheritWorkspace !== false;
    const callId = String(toolExecMeta.callId || ('dlg-' + Date.now().toString(36)));

    if (!targetAgentId) {
      return { ok: false, error: '缺少必填参数 targetAgentId（目标助手 ID）' };
    }
    if (!task) {
      return { ok: false, error: '缺少必填参数 task（委派任务描述）' };
    }

    // 1. 环路检测（防 A -> B -> A 或 A -> A 死锁）
    const currentStack = Array.isArray(parentCtx.callStack) ? parentCtx.callStack : [parentCtx.agentId || 'default'];
    if (currentStack.includes(targetAgentId)) {
      return {
        ok: false,
        code: 'CYCLE_DETECTED',
        error: `检测到循环委派（调用链：${[...currentStack, targetAgentId].join(' -> ')}），已自动拦截以防死锁`
      };
    }

    // 2. 最大深度限制（防无限套娃烧 Token）
    const nextDepth = (Number(parentCtx.depth) || 0) + 1;
    const maxDepth = Math.max(1, Math.min(5, Number(parentCtx.maxDepth) || 2));
    if (nextDepth > maxDepth) {
      return {
        ok: false,
        code: 'MAX_DEPTH_EXCEEDED',
        error: `已达到最大多 Agent 委派深度限制（maxDepth=${maxDepth}），请由当前助手直接完成任务`
      };
    }

    // 3. 解析目标小助手配置
    const targetAgent = getAgentById(targetAgentId);
    if (!targetAgent) {
      return {
        ok: false,
        code: 'AGENT_NOT_FOUND',
        error: `未找到目标小助手：${targetAgentId}`
      };
    }

    // 4. 若父 Run 已中止，立即短路
    if (parentCtx.abortSignal?.aborted) {
      return { ok: false, code: 'ABORTED', aborted: true, error: '父任务已被中止，取消子任务委派' };
    }

    // 5. 派生子 AbortController 并绑定父取消信号（级联取消）
    const subAbortController = new AbortController();
    const onParentAbort = () => {
      try { subAbortController.abort(); } catch (_) {}
    };
    if (parentCtx.abortSignal) {
      parentCtx.abortSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    const subWorkspaceDir = inheritWorkspace ? (parentCtx.workspaceDir || '') : '';
    const subCtx = new RunContext({
      triggerType: 'delegation',
      traceId: parentCtx.traceId,
      rootRunId: parentCtx.rootRunId || parentCtx.runId,
      parentRunId: parentCtx.runId,
      depth: nextDepth,
      maxDepth,
      callStack: [...currentStack, targetAgent.id],
      agentId: targetAgent.id,
      agentName: targetAgent.name || targetAgent.id,
      sessionId: parentCtx.sessionId,
      workspaceDir: subWorkspaceDir,
      agentModelSlots: targetAgent.modelSlots || {},
      bridge: parentCtx.bridge,
      abortController: subAbortController,
      delegateAgent: parentCtx.delegateAgent
    });

    const startedAt = Date.now();
    const startPayload = {
      callId,
      traceId: subCtx.traceId,
      rootRunId: subCtx.rootRunId,
      parentRunId: parentCtx.runId,
      subRunId: subCtx.runId,
      depth: nextDepth,
      fromAgentId: parentCtx.agentId || 'default',
      fromAgentName: parentCtx.agentName || parentCtx.agentId || '主助手',
      toAgentId: targetAgent.id,
      toAgentName: targetAgent.name || targetAgent.id,
      toAgentAvatar: targetAgent.avatar || '🤖',
      task: task.slice(0, 400),
      startedAt
    };

    subCtx.start(`委派任务：${task.slice(0, 60)}`, { parentRunId: parentCtx.runId, task });
    subCtx.emit('delegation.start', startPayload);
    subCtx.emitAgentState('working', `处理委派：${task.slice(0, 40)}`);
    onDelegationEvent('delegation.start', startPayload);

    const userPrompt = contextSummary
      ? `【来自 ${startPayload.fromAgentName} 的委派任务】\n${task}\n\n【背景上下文摘要】\n${contextSummary}`
      : `【来自 ${startPayload.fromAgentName} 的委派任务】\n${task}`;

    const subToolCalls = [];
    try {
      const loopRes = await runLoopFn(
        {
          agent: targetAgent,
          historyMessages: [{ role: 'user', content: userPrompt }],
          sessionSystemPrompt: '你正在执行主助手委派的子任务。请直击重点，优先使用你自己的已授权工具获取真实结果，完成后给出结构化、清晰且可直接汇总的答复。',
          workspaceDir: subWorkspaceDir,
          // 权限隔离铁律：子 Agent 绝不自动继承父会话的写信任
          trustWriteInSession: false,
          enableThinking: Boolean(targetAgent.enableThinking),
          temperature: targetAgent.temperature,
          onToolEvent: (evType, payload) => {
            if (evType === 'approval.required') {
              // 审批穿透：标记子 Agent 身份并推送到父 Run 前台流
              const enrichedApproval = {
                ...payload,
                rootRunId: subCtx.rootRunId,
                subRunId: subCtx.runId,
                agentId: targetAgent.id,
                agentName: targetAgent.name || targetAgent.id
              };
              subCtx.emitAgentState('waiting_approval', `等待审批：${payload.title || payload.toolName}`);
              if (typeof toolExecMeta.onApprovalEmit === 'function') {
                toolExecMeta.onApprovalEmit('approval.required', enrichedApproval);
              }
              return;
            }
            if (evType === 'tool.start' || evType === 'tool.end') {
              const item = { ...payload };
              const idx = subToolCalls.findIndex((t) => (t.callId || t.toolName) === (item.callId || item.toolName));
              if (idx >= 0) subToolCalls[idx] = item;
              else subToolCalls.push(item);

              const toolPayload = {
                callId,
                subRunId: subCtx.runId,
                toAgentId: targetAgent.id,
                toAgentName: targetAgent.name || targetAgent.id,
                toolEvent: evType,
                traceItem: item
              };
              subCtx.emit('delegation.tool', toolPayload);
              onDelegationEvent('delegation.tool', toolPayload);
            }
          }
        },
        subCtx
      );

      const durationMs = Date.now() - startedAt;
      const summary = String(loopRes.content || '').trim();
      const status = loopRes.aborted ? 'aborted' : 'completed';

      subCtx.finish(
        { summaryLength: summary.length, toolCallsCount: (loopRes.toolCalls || subToolCalls).length, aborted: !!loopRes.aborted },
        loopRes.usage || {}
      );
      const endPayload = {
        callId,
        traceId: subCtx.traceId,
        rootRunId: subCtx.rootRunId,
        parentRunId: parentCtx.runId,
        subRunId: subCtx.runId,
        toAgentId: targetAgent.id,
        toAgentName: targetAgent.name || targetAgent.id,
        toAgentAvatar: targetAgent.avatar || '🤖',
        status,
        aborted: Boolean(loopRes.aborted),
        durationMs,
        summaryPreview: summary.slice(0, 800),
        toolCalls: loopRes.toolCalls || subToolCalls,
        usage: loopRes.usage || null,
        modelName: loopRes.modelName || ''
      };
      subCtx.emit('delegation.end', endPayload);
      subCtx.emitAgentState('idle', '');
      onDelegationEvent('delegation.end', endPayload);

      return {
        ok: !loopRes.aborted,
        aborted: Boolean(loopRes.aborted),
        agentId: targetAgent.id,
        agentName: targetAgent.name || targetAgent.id,
        subRunId: subCtx.runId,
        durationMs,
        summary: summary || (loopRes.aborted ? '（子任务已随父任务中止）' : '（子助手未返回正文内容）'),
        toolCallsCount: (loopRes.toolCalls || subToolCalls).length,
        toolCalls: (loopRes.toolCalls || subToolCalls).map((t) => ({
          toolName: t.toolName,
          status: t.status,
          durationMs: t.durationMs
        }))
      };
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const errMsg = err?.message || String(err);
      subCtx.fail(err);
      const failPayload = {
        callId,
        traceId: subCtx.traceId,
        rootRunId: subCtx.rootRunId,
        parentRunId: parentCtx.runId,
        subRunId: subCtx.runId,
        toAgentId: targetAgent.id,
        toAgentName: targetAgent.name || targetAgent.id,
        toAgentAvatar: targetAgent.avatar || '🤖',
        status: 'failed',
        aborted: false,
        durationMs,
        error: errMsg,
        toolCalls: subToolCalls
      };
      subCtx.emit('delegation.end', failPayload);
      subCtx.emitAgentState('idle', '');
      onDelegationEvent('delegation.end', failPayload);

      return {
        ok: false,
        agentId: targetAgent.id,
        agentName: targetAgent.name || targetAgent.id,
        subRunId: subCtx.runId,
        durationMs,
        error: errMsg
      };
    } finally {
      if (parentCtx.abortSignal) {
        parentCtx.abortSignal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  return delegateAgent;
}

module.exports = {
  createAgentDelegator
};
