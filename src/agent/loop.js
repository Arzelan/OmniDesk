/**
 * OmniDesk 2.0 基础 Agent 执行循环（借鉴 Pi Agent 极简 Plan-Act-Observe 循环 + OpenClaw 确定性启动装配）
 * - 分层拼装 System Prompt：SOUL.md -> 小助手系统指令 -> USER.md -> 当前时间
 * - 解析小助手专属模型槽位（agent.modelSlots > 全局默认槽位）与工具/MCP 白名单
 * - 支持多步 Function Calling 工具调用循环，实时通过 SSE 推送思考过程、工具调用轨迹与最终正文
 */

const fs = require('fs');
const { AI_PATHS } = require('../core/paths');
const { nodeTypeRegistry } = require('../core/runnable');
const { listAllTools, toOpenAiTools } = require('../tools/registry');
const { resolveModelSlot } = require('../core/ai-settings');
const memoryManager = require('../memory/manager');
const skillManager = require('../skills/manager');
const agentStore = require('./store');

/**
 * 按确定性层次拼装小助手的 System Prompt（静态层在前利于 Prompt Caching，动态层在后）
 */
function buildAgentSystemPrompt(agent, sessionSystemPrompt = '', workspaceDir = '', peerAgents = []) {
  const sections = [];

  if (agent?.soulMd && agent.soulMd.trim()) {
    sections.push(`=== 你的灵魂与行为准则 (SOUL.md) ===\n${agent.soulMd.trim()}`);
  }
  if (agent?.systemPrompt && agent.systemPrompt.trim()) {
    sections.push(`=== 小助手专属指令 ===\n${agent.systemPrompt.trim()}`);
  }
  if (sessionSystemPrompt && sessionSystemPrompt.trim()) {
    sections.push(`=== 本会话附加指令 ===\n${sessionSystemPrompt.trim()}`);
  }

  const userMd = fs.existsSync(AI_PATHS.userMdFile)
    ? fs.readFileSync(AI_PATHS.userMdFile, 'utf8').trim()
    : '';
  if (userMd) {
    sections.push(`=== 用户个人画像 (USER.md) ===\n${userMd.slice(0, 2500)}`);
  }

  // 注入小助手长期记忆（MEMORY.md）与最近 2 天每日日志
  const memBlock = memoryManager.buildAgentMemoryPrompt(agent?.id || 'default');
  if (memBlock) {
    sections.push(memBlock);
  }

  // 注入 Skill 渐进式披露目录（仅名称与一句话简介，模型按需通过 skill_view 加载全文）
  const skillIndexBlock = skillManager.buildSkillIndexPrompt(agent?.id || 'default', agent?.enabledSkills || ['*']);
  if (skillIndexBlock) {
    sections.push(skillIndexBlock);
  }

  const now = new Date();
  const wsHint = workspaceDir
    ? `\n当前已授权本地工作区目录：${workspaceDir}。你可以使用 ws_list / ws_read / ws_grep / ws_write / ws_edit / ws_exec 工具在该目录内开展文件分析、代码修改与命令执行工作（修改文件前请先用 ws_read 查看上下文，保持改动精准可控）。`
    : '';
  const peerBlock = Array.isArray(peerAgents) && peerAgents.length > 0
    ? `\n\n=== 可协作子助手名录（可通过 delegate_to_agent 工具委派专长子任务）===\n${peerAgents.map((p) => `- ID: \`${p.id}\` | 名称: ${p.avatar || '🤖'} ${p.name} | 专长: ${p.description || '通用协作'}`).join('\n')}\n使用原则：仅当任务明显属于某位子助手专长、或用户通过 @名称 明确指定时，再调用 \`delegate_to_agent\` 派发精炼子任务并汇总结果；普通简单问题请直接回答。`
    : '';
  const osName = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
  sections.push(`=== 运行环境上下文 ===\n当前本地时间：${now.toLocaleString('zh-CN')}；操作系统：${osName}；你可以按需调用已授权工具来查询真实信息。${wsHint}${peerBlock}`);
  return sections.join('\n\n');
}

/**
 * 上下文自动压缩（Context Compaction，借鉴 Pi Agent）：
 * 当历史消息超过 24 条或总字符超过 28,000 时，保留最近 10 条完整消息，将早期消息压缩为精简摘要
 */
function compactHistoryIfNeeded(messages) {
  if (!Array.isArray(messages) || messages.length <= 12) return messages;
  const totalChars = messages.reduce((acc, m) => acc + String(m.content || '').length, 0);
  if (messages.length <= 24 && totalChars <= 28000) return messages;

  const keepCount = 10;
  const older = messages.slice(0, messages.length - keepCount);
  const recent = messages.slice(-keepCount);

  const summaryLines = older.map((m) => {
    const role = m.role === 'user' ? '用户' : m.role === 'assistant' ? '助手' : m.role;
    const snippet = String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    return `- ${role}: ${snippet}${String(m.content || '').length > 160 ? '…' : ''}`;
  });

  const compactedNotice = {
    role: 'system',
    content: `【早期对话上下文自动压缩摘要（共折叠 ${older.length} 条历史消息以节省 Token）】\n${summaryLines.join('\n').slice(0, 3500)}`
  };
  return [compactedNotice, ...recent];
}

/**
 * 执行完整的多步 Agent Loop
 */
async function runAgentLoop(options, ctx) {
  const {
    agent,
    historyMessages = [],
    sessionSystemPrompt = '',
    workspaceDir = '',
    trustWriteInSession = false,
    onEnableTrustWrite = () => {},
    modelIdOverride = '',
    enableThinking = true,
    temperature = undefined,
    onDelta = () => {},
    onToolEvent = () => {}
  } = options || {};

  let currentTrustWrite = Boolean(trustWriteInSession);

  // 1. 解析生效模型：单次覆盖 > 小助手专属 chat 槽位 > 全局默认 chat 槽位 > 首个可用模型
  const agentSlots = agent?.modelSlots || {};
  let targetModel = modelIdOverride
    ? ctx.bridge.getModelById(modelIdOverride, { includeSecrets: true })
    : resolveModelSlot('chat', agentSlots, ctx.bridge, { includeSecrets: true }).model;

  if (!targetModel) {
    const allModels = ctx.bridge.getModels({ includeSecrets: true });
    targetModel = allModels.find((m) => (m.modelTypes || [m.modelType]).includes('chat')) || allModels[0] || null;
  }

  // 若最新用户消息附带图片且当前模型不具备 vision 标签，优先切至小助手或全局 vision 槽位
  const hasImage = historyMessages.some((m) =>
    (m.assets || []).some((a) => String(a.mimeType || '').startsWith('image/'))
  );
  if (hasImage && targetModel && !(targetModel.modelTypes || [targetModel.modelType]).includes('vision')) {
    const visionResolved = resolveModelSlot('vision', agentSlots, ctx.bridge, { includeSecrets: true }).model;
    if (visionResolved) targetModel = visionResolved;
  }

  // 2. 收集该小助手被授权使用的全部工具（内置 1.0 联动 + 绑定工作区原语 + 自定义 + 已连接 MCP）
  const canDelegate = typeof ctx.delegateAgent === 'function' && (Number(ctx.depth) || 0) < (Number(ctx.maxDepth) || 2);
  let allowedTools = listAllTools(ctx.bridge, {
    onlyEnabled: true,
    workspaceDir,
    enabledTools: agent?.enabledTools || ['*'],
    enabledMcpServers: agent?.enabledMcpServers || ['*']
  });
  if (!canDelegate) {
    allowedTools = allowedTools.filter((t) => t.name !== 'delegate_to_agent');
  }
  const allowedToolNames = new Set(allowedTools.map((t) => t.name));
  const openAiTools = targetModel?.isDemo ? [] : toOpenAiTools(allowedTools);

  // 收集可委派的同僚小助手（排除当前调用栈中已有助手，防环路提示）
  const currentStack = Array.isArray(ctx.callStack) ? ctx.callStack : [agent?.id || 'default'];
  const peerAgents = canDelegate && allowedToolNames.has('delegate_to_agent')
    ? agentStore.listAgents().filter((a) => !currentStack.includes(a.id))
    : [];

  const systemPrompt = buildAgentSystemPrompt(agent, sessionSystemPrompt, workspaceDir, peerAgents);
  const maxSteps = Math.max(1, Math.min(20, Number(agent?.maxToolSteps) || 8));
  const effTemp = temperature !== undefined ? temperature : (agent?.temperature ?? 0.7);

  const loopMessages = compactHistoryIfNeeded(historyMessages.map((m) => ({ ...m })));
  const chatNode = nodeTypeRegistry.get('llm.chat');
  const toolNode = nodeTypeRegistry.get('tool.call');

  let finalContent = '';
  let combinedReasoning = '';
  let lastUsage = null;
  let aborted = false;
  const toolTrace = [];

  for (let step = 1; step <= maxSteps; step++) {
    if (ctx.abortSignal?.aborted) {
      aborted = true;
      break;
    }

    let stepStreamedContent = '';
    let stepStreamedReasoning = '';
    const trackedOnDelta = (delta) => {
      if (delta?.type === 'content') stepStreamedContent += delta.text || '';
      else if (delta?.type === 'reasoning') stepStreamedReasoning += delta.text || '';
      onDelta(delta);
    };

    let llmRes;
    try {
      llmRes = await ctx.executeNode(
        chatNode,
        {
          messages: loopMessages,
          systemPrompt,
          temperature: effTemp,
          enableThinking: !!enableThinking,
          tools: openAiTools,
          modelOverride: targetModel,
          onDelta: trackedOnDelta
        },
        `llm_step_${step}`
      );
    } catch (err) {
      if (ctx.abortSignal?.aborted || err?.name === 'AbortError' || /abort|取消/i.test(err?.message || '')) {
        aborted = true;
        if (stepStreamedReasoning) {
          combinedReasoning += (combinedReasoning ? '\n\n' : '') + stepStreamedReasoning;
        }
        if (stepStreamedContent) {
          finalContent = finalContent ? `${finalContent}\n\n${stepStreamedContent}` : stepStreamedContent;
        }
        break;
      }
      throw err;
    }

    const out = llmRes.output || {};
    if (out.reasoning) {
      combinedReasoning += (combinedReasoning ? '\n\n' : '') + out.reasoning;
    }
    if (out.usage) lastUsage = out.usage;

    const toolCalls = Array.isArray(out.toolCalls) ? out.toolCalls : [];

    // 没有工具调用 -> 本轮直接输出最终答复，结束循环
    if (toolCalls.length === 0) {
      finalContent = out.content || stepStreamedContent || '';
      break;
    }

    // 有工具调用：记录 assistant(tool_calls) 消息，逐一执行工具并回填 tool 消息
    if (out.content) {
      finalContent = finalContent ? `${finalContent}\n\n${out.content}` : out.content;
    }
    loopMessages.push({
      role: 'assistant',
      content: out.content || '',
      tool_calls: toolCalls
    });

    for (const tc of toolCalls) {
      if (ctx.abortSignal?.aborted) {
        aborted = true;
        break;
      }
      const fnName = tc.function?.name || '';
      let parsedArgs = {};
      try {
        parsedArgs = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch (_) {
        parsedArgs = { _raw: tc.function?.arguments || '' };
      }

      const traceItem = {
        callId: tc.id,
        toolName: fnName,
        arguments: parsedArgs,
        status: 'running',
        resultPreview: '',
        error: '',
        startedAt: Date.now(),
        durationMs: 0
      };
      toolTrace.push(traceItem);
      onToolEvent('tool.start', traceItem);
      ctx.emitAgentState?.('working', `调用工具：${fnName}`);

      let toolOutputStr = '';
      try {
        const execRes = await ctx.executeNode(
          toolNode,
          {
            toolName: fnName,
            arguments: parsedArgs,
            callId: tc.id,
            allowedToolNames,
            agentId: agent?.id || 'default',
            workspaceDir,
            trustWriteInSession: currentTrustWrite,
            onApprovalEmit: (evType, payload) => onToolEvent(evType, payload),
            onEnableTrustWrite: () => {
              currentTrustWrite = true;
              onEnableTrustWrite();
            }
          },
          `tool_${fnName}_${step}`
        );
        const rawOut = execRes.output;
        let outForLlm = rawOut;
        if (rawOut && typeof rawOut === 'object' && Array.isArray(rawOut.uiWidgets) && rawOut.uiWidgets.length > 0) {
          traceItem.uiWidgets = rawOut.uiWidgets;
          // 回传给 LLM 时剥离巨型 HTML，仅保留组件标题摘要以节省上下文 Token
          const { uiWidgets, raw, ...rest } = rawOut;
          outForLlm = {
            ...rest,
            renderedWidgets: uiWidgets.map((w) => ({ id: w.id, title: w.title, source: w.source }))
          };
        }
        toolOutputStr = typeof outForLlm === 'string' ? outForLlm : JSON.stringify(outForLlm);
        if (toolOutputStr.length > 8000) {
          toolOutputStr = toolOutputStr.slice(0, 8000) + '\n...(工具返回过长已截断)';
        }
        traceItem.status = 'completed';
        traceItem.resultPreview = toolOutputStr.slice(0, 600);
        traceItem.durationMs = Date.now() - traceItem.startedAt;
      } catch (err) {
        traceItem.status = 'failed';
        traceItem.error = err.message || String(err);
        traceItem.durationMs = Date.now() - traceItem.startedAt;
        toolOutputStr = JSON.stringify({ error: traceItem.error });
      }

      onToolEvent('tool.end', traceItem);
      loopMessages.push({
        role: 'tool',
        tool_call_id: tc.id,
        name: fnName,
        content: toolOutputStr
      });
    }

    if (aborted) break;

    // 如果已到最大步数仍未给出文本总结，兜底提示
    if (step === maxSteps) {
      finalContent = out.content || '（已达到最大工具调用轮数限制，以上为已收集的工具执行结果。）';
    }
  }

  return {
    content: finalContent,
    reasoning: combinedReasoning,
    toolCalls: toolTrace,
    usage: lastUsage,
    aborted,
    modelId: targetModel?.id || '',
    modelName: targetModel?.displayName || targetModel?.modelName || ''
  };
}

module.exports = {
  buildAgentSystemPrompt,
  runAgentLoop
};
