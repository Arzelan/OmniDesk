/**
 * OmniDesk 2.0 统一 API 路由分发器（挂载在 /api/ai/*）
 * Phase 0 + Phase 1 + Phase 2：
 * - 运行状态、SSE 事件流、全局模型槽位、1.0 模型库、USER.md、Runs
 * - 提示词管理 CRUD + 版本历史 + 模板渲染
 * - 多模态资产上传/分发 + 生图/TTS/STT/异步生视频任务
 * - 小助手配置 & SOUL.md CRUD（独立 9 大模型槽位覆盖、工具/MCP 白名单）
 * - MCP Host 管理（官方 SDK：stdio / Streamable HTTP / SSE + 标准 JSON 导入 + 连接/断开）
 * - 统一工具总线（内置 1.0 联动工具 + 自定义 HTTP/脚本工具 + MCP 工具 + 在线试跑）
 * - JSONL 分支会话 + 多步 Agent Loop 流式对话（含工具调用实时轨迹）
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { AI_PATHS, ensureAiDirs } = require('../core/paths');
const { aiEventBus } = require('../core/event-bus');
const { getDbStatus, listRecentRuns, listWorkflowRuns, getRunDetailWithSteps } = require('../core/db');
const { createExtendedAiSubRouter } = require('./gateway-brain-channels');
const { MODEL_SLOT_DEFS, readAiSettings, writeAiSettings, resolveModelSlot } = require('../core/ai-settings');
const { RunContext, nodeTypeRegistry } = require('../core/runnable');
const { saveAssetFromBase64, serveAssetStream, listMediaJobs } = require('../core/assets');
const sessionStore = require('../sessions/store');
const promptStore = require('../prompts/store');
const llmClient = require('../llm/client');
const agentStore = require('../agent/store');
const { runAgentLoop } = require('../agent/loop');
const { activeRunManager } = require('../agent/run-manager');
const { createAgentDelegator } = require('../agent/orchestrator');
const { appendTimelineEvent, finalizeTimelineBlocks } = require('../core/timeline-blocks');
const { mcpManager } = require('../mcp/manager');
const toolRegistry = require('../tools/registry');
const { approvalGateway } = require('../core/approval');
const workspace = require('../tools/workspace');
const memoryManager = require('../memory/manager');
const skillManager = require('../skills/manager');
const notifier = require('../scheduler/notifier');
const curator = require('../scheduler/curator');
const emailManager = require('../email/manager');
const workflowStore = require('../workflows/store');
const workflowEngine = require('../workflows/engine');

const activeRunControllers = new Map();

function createAiRouter(bridge) {
  ensureAiDirs();
  promptStore.ensureStarterPromptsIfBrandNew();
  agentStore.ensureDefaultAgents();
  skillManager.ensureStarterSkills();
  try { memoryManager.rebuildMemoryIndex(); } catch (_) {}
  curator.startHeartbeatScheduler(bridge);
  emailManager.startEmailBackgroundJobs(bridge);
  workflowStore.ensureStarterWorkflows();
  workflowEngine.startWorkflowScheduler(bridge);

  const handleExtendedAiRoute = createExtendedAiSubRouter({
    sendJson: bridge.sendJson,
    readJsonBody: bridge.readJsonBody,
    bridge
  });

  return async function handleAiRoute(req, res, pathname, urlObj) {
    if (!pathname.startsWith('/api/ai')) return false;

    const { sendJson, readJsonBody } = bridge;

    /* ==================== 1. 系统底座与全局设置 ==================== */
    if (req.method === 'GET' && pathname === '/api/ai/status') {
      const models = bridge.getModels({ includeSecrets: false });
      const countsByType = {};
      for (const m of models) {
        const types = Array.isArray(m.modelTypes) && m.modelTypes.length ? m.modelTypes : [m.modelType || 'chat'];
        for (const t of types) countsByType[t] = (countsByType[t] || 0) + 1;
      }
      const mcpServers = mcpManager.listServersWithStatus();
      return sendJson(res, 200, {
        ok: true,
        version: '3.0.0-preview.1',
        phase: '3.0 Preview · 声明式工作流引擎、卡片编排与 Agent 双向互通',
        nodeVersion: process.version,
        vault: bridge.getVaultStatus(),
        runtimeCache: bridge.getRuntimeCacheStatus ? bridge.getRuntimeCacheStatus() : { cachedCount: 0, ready: true },
        systemProxy: bridge.getSystemProxyUrl(),
        sse: aiEventBus.getStats(),
        db: getDbStatus(),
        scheduler: curator.getSchedulerStatus(),
        inboxUnreadCount: notifier.listInbox({ unreadOnly: true }).length,
        modelsTotal: models.length,
        modelsByType: countsByType,
        agentsCount: agentStore.listAgents().length,
        workflowsCount: workflowStore.listWorkflows().length,
        mcpConnectedCount: mcpServers.filter((s) => s.status === 'connected').length,
        toolsTotal: toolRegistry.listAllTools(bridge, { onlyEnabled: true }).length,
        slotDefs: MODEL_SLOT_DEFS,
        settings: readAiSettings(),
        registeredNodeTypes: nodeTypeRegistry.listSpecs()
      }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/runtime-cache/clear') {
      if (typeof bridge.clearRuntimeCache === 'function') bridge.clearRuntimeCache();
      bridge.writeAppLog('INFO', 'VAULT', '已清空 2.0 内存运行态模型缓存并锁定金库');
      return sendJson(res, 200, {
        ok: true,
        vault: bridge.getVaultStatus(),
        runtimeCache: bridge.getRuntimeCacheStatus ? bridge.getRuntimeCacheStatus() : { cachedCount: 0, ready: false }
      }), true;
    }

    if (req.method === 'GET' && pathname === '/api/ai/events') {
      const runId = urlObj.searchParams.get('runId') || null;
      const sessionId = urlObj.searchParams.get('sessionId') || null;
      const active = urlObj.searchParams.get('active') === '1';
      const visible = urlObj.searchParams.get('visible') === '1';
      aiEventBus.subscribe(req, res, { runId, sessionId, active, visible });
      return true;
    }
    if (req.method === 'POST' && pathname === '/api/ai/presence') {
      const body = await readJsonBody(req).catch(() => ({}));
      const ok = aiEventBus.updateClientPresence(body?.clientId, {
        active: typeof body?.active === 'boolean' ? body.active : undefined,
        visible: typeof body?.visible === 'boolean' ? body.visible : undefined
      });
      return sendJson(res, 200, { ok, sse: aiEventBus.getStats() }), true;
    }

    // 启动脚本检测是否已有打开的工作台页面：
    // 1. 当前已有活跃 SSE 连接 -> 立即广播 system.reload 原地刷新，不重开标签页；
    // 2. 刚停服重启（3 分钟内曾有活跃连接）-> 交给 SharedWorker 1s 内自动重连并凭新 bootId 原地刷新，同样不重开标签页；
    // 3. 否则返回 reloaded:false，由启动脚本正常打开 1 个新浏览器标签页。
    if (req.method === 'POST' && pathname === '/api/ai/system/open-or-reload') {
      const body = await readJsonBody(req).catch(() => ({}));
      const waitMs = Math.max(0, Math.min(3000, Number(body?.waitMs) || 1400));
      const deadline = Date.now() + waitMs;
      let active = Number(aiEventBus.getStats()?.activeClients || 0);
      while (active === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 150));
        active = Number(aiEventBus.getStats()?.activeClients || 0);
      }
      if (active > 0) {
        aiEventBus.emit('system.reload', { reason: 'start_script', at: Date.now() });
        bridge.writeAppLog('INFO', 'SERVER', `检测到已有 ${active} 个活跃工作台连接，已下发自动刷新指令`);
        return sendJson(res, 200, { ok: true, reloaded: true, clients: active, mode: 'live' }), true;
      }

      const snap = aiEventBus.readLastClientSnapshot();
      const recentRestartWithOpenTab =
        snap &&
        Number(snap.activeClients || 0) > 0 &&
        snap.bootId !== aiEventBus.bootId &&
        Date.now() - Number(snap.updatedAt || 0) <= 180000;
      if (recentRestartWithOpenTab) {
        bridge.writeAppLog('INFO', 'SERVER', '检测到停服前存在活跃工作台页面，将由 SharedWorker 自动重连刷新，跳过新开标签页');
        return sendJson(res, 200, { ok: true, reloaded: true, clients: snap.activeClients, mode: 'snapshot' }), true;
      }

      return sendJson(res, 200, { ok: true, reloaded: false, clients: 0 }), true;
    }

    if (req.method === 'GET' && pathname === '/api/ai/settings') {
      return sendJson(res, 200, { slotDefs: MODEL_SLOT_DEFS, settings: readAiSettings() }), true;
    }

    if (req.method === 'PUT' && pathname === '/api/ai/settings') {
      const body = await readJsonBody(req);
      const updated = writeAiSettings(body || {});
      bridge.writeAppLog('INFO', 'AI_SETTINGS', '更新 2.0 全局 AI 模型槽位与系统配置', { slots: updated.modelSlots });
      aiEventBus.emit('system.settings_updated', { settings: updated });
      return sendJson(res, 200, { ok: true, settings: updated }), true;
    }

    if (req.method === 'GET' && pathname === '/api/ai/models') {
      const filterType = (urlObj.searchParams.get('type') || '').trim().toLowerCase();
      let models = bridge.getModels({ includeSecrets: false });
      if (filterType && filterType !== 'all') {
        models = models.filter((m) => {
          const types = Array.isArray(m.modelTypes) && m.modelTypes.length ? m.modelTypes : [m.modelType || 'chat'];
          return types.includes(filterType);
        });
      }
      const simplified = models.map((m) => ({
        id: m.id,
        displayName: m.displayName || m.modelName,
        modelName: m.modelName,
        modelType: m.modelType || 'chat',
        modelTypes: Array.isArray(m.modelTypes) && m.modelTypes.length ? m.modelTypes : [m.modelType || 'chat'],
        protocol: m.protocol || 'openai',
        source: m.source || '',
        status: m.status || 'untested',
        isDemo: !!m.isDemo
      }));
      return sendJson(res, 200, { models: simplified, slotDefs: MODEL_SLOT_DEFS }), true;
    }

    if (req.method === 'GET' && pathname === '/api/ai/user-profile') {
      ensureAiDirs();
      const content = fs.existsSync(AI_PATHS.userMdFile) ? fs.readFileSync(AI_PATHS.userMdFile, 'utf8') : '';
      return sendJson(res, 200, { path: 'data/ai/USER.md', content }), true;
    }

    if (req.method === 'PUT' && pathname === '/api/ai/user-profile') {
      const body = await readJsonBody(req);
      const content = typeof body?.content === 'string' ? body.content : '';
      ensureAiDirs();
      fs.writeFileSync(AI_PATHS.userMdFile, content, 'utf8');
      memoryManager.indexMemoryDoc({
        docId: 'global:USER.md',
        agentId: 'global',
        sourceType: 'user_profile',
        sourceRef: 'data/ai/USER.md',
        title: '全局用户画像 (USER.md)',
        content,
        tags: 'user,profile'
      });
      bridge.writeAppLog('INFO', 'AI_MEMORY', '更新全局用户画像 USER.md 并同步 FTS5 索引', { length: content.length });
      return sendJson(res, 200, { ok: true, length: content.length }), true;
    }

    /* ==================== 1.5 双轨记忆管理（MEMORY.md / 每日日志 / 历史对话 / 向量与 Rerank） ==================== */
    if (req.method === 'GET' && pathname === '/api/ai/memory/search') {
      try {
        const q = urlObj.searchParams.get('q') || '';
        const agentId = urlObj.searchParams.get('agentId') || '';
        const limit = Number(urlObj.searchParams.get('limit') || 12);
        const result = await memoryManager.searchMemoryAsync({ query: q, agentId, limit }, bridge);
        return sendJson(res, 200, result), true;
      } catch (err) {
        return sendJson(res, err.code === 'VAULT_LOCKED' ? 423 : 400, { code: err.code || '', error: err.message }), true;
      }
    }

    if (req.method === 'GET' && pathname === '/api/ai/memory/vector-status') {
      return sendJson(res, 200, { status: memoryManager.getVectorStatus(bridge) }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/memory/vectorize') {
      try {
        const body = await readJsonBody(req);
        const mode = body?.mode === 'full' ? 'full' : 'incremental';
        const out = await memoryManager.vectorizeMemoryDocs(bridge, { mode });
        bridge.writeAppLog('INFO', 'AI_MEMORY', `执行历史记忆向量化 (${mode})`, out);
        return sendJson(res, 200, out), true;
      } catch (err) {
        return sendJson(res, err.code === 'VAULT_LOCKED' ? 423 : 400, { code: err.code || '', error: err.message }), true;
      }
    }

    if (req.method === 'POST' && pathname === '/api/ai/memory/reindex') {
      const resIdx = memoryManager.rebuildMemoryIndex();
      return sendJson(res, 200, { ok: true, ...resIdx }), true;
    }

    const memLongTermMatch = pathname.match(/^\/api\/ai\/memory\/([^/]+)\/long-term$/);
    if (req.method === 'PUT' && memLongTermMatch) {
      const aid = decodeURIComponent(memLongTermMatch[1]);
      const body = await readJsonBody(req);
      const out = memoryManager.writeLongTermMemory(aid, body?.content || '', bridge);
      bridge.writeAppLog('INFO', 'AI_MEMORY', `更新小助手长期记忆 MEMORY.md`, { agentId: aid, length: out.length });
      return sendJson(res, 200, out), true;
    }

    const memDailyMatch = pathname.match(/^\/api\/ai\/memory\/([^/]+)\/daily$/);
    if (req.method === 'POST' && memDailyMatch) {
      const aid = decodeURIComponent(memDailyMatch[1]);
      const body = await readJsonBody(req);
      const out = memoryManager.appendDailyLog(aid, body?.content || '', '', bridge);
      return sendJson(res, 201, out), true;
    }

    const memDraftApproveMatch = pathname.match(/^\/api\/ai\/memory\/([^/]+)\/drafts\/([^/]+)\/approve$/);
    if (req.method === 'POST' && memDraftApproveMatch) {
      const aid = decodeURIComponent(memDraftApproveMatch[1]);
      const did = decodeURIComponent(memDraftApproveMatch[2]);
      const out = memoryManager.approveMemoryDraft(aid, did, bridge);
      return sendJson(res, 200, out), true;
    }

    const memDraftDelMatch = pathname.match(/^\/api\/ai\/memory\/([^/]+)\/drafts\/([^/]+)$/);
    if (req.method === 'DELETE' && memDraftDelMatch) {
      const aid = decodeURIComponent(memDraftDelMatch[1]);
      const did = decodeURIComponent(memDraftDelMatch[2]);
      const ok = memoryManager.rejectMemoryDraft(aid, did);
      return sendJson(res, 200, { ok }), true;
    }

    const memAgentGetMatch = pathname.match(/^\/api\/ai\/memory\/([^/]+)$/);
    if (req.method === 'GET' && memAgentGetMatch) {
      const aid = decodeURIComponent(memAgentGetMatch[1]);
      return sendJson(res, 200, {
        agentId: aid,
        longTermMd: memoryManager.readLongTermMemory(aid),
        dailyLogs: memoryManager.listDailyLogs(aid, 14),
        drafts: memoryManager.listMemoryDrafts(aid)
      }), true;
    }

    const memDedupeMatch = pathname.match(/^\/api\/ai\/memory\/agent\/([^/]+)\/drafts\/dedupe$/);
    if (req.method === 'POST' && memDedupeMatch) {
      const aid = decodeURIComponent(memDedupeMatch[1]);
      const result = memoryManager.dedupeMemoryDrafts(aid);
      bridge.writeAppLog('INFO', 'AI_MEMORY', `清理重复长期记忆草案 (${aid})`, result);
      return sendJson(res, 200, result), true;
    }

    /* ==================== 1.6 Skill 管理（SKILL.md / 草案批准 / 审计回滚） ==================== */
    if (req.method === 'GET' && pathname === '/api/ai/skills') {
      const status = urlObj.searchParams.get('status') || '';
      return sendJson(res, 200, { skills: skillManager.listSkills({ status }) }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/skills') {
      const body = await readJsonBody(req);
      const saved = skillManager.saveSkill(body || {}, { reason: body?.reason || '网页端保存' });
      bridge.writeAppLog('INFO', 'AI_SKILL', `保存 Skill: ${saved.slug}`, { status: saved.status });
      return sendJson(res, 200, { ok: true, skill: saved }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/skills/dedupe') {
      const result = skillManager.dedupeSkills();
      bridge.writeAppLog('INFO', 'AI_SKILL', '一键清理重复 Skill', result);
      return sendJson(res, 200, result), true;
    }

    if (req.method === 'GET' && pathname === '/api/ai/skills/ledger') {
      const slug = urlObj.searchParams.get('slug') || '';
      return sendJson(res, 200, { ledger: skillManager.listLedger(slug, 30) }), true;
    }

    const skillRollbackMatch = pathname.match(/^\/api\/ai\/skills\/rollback\/([^/]+)$/);
    if (req.method === 'POST' && skillRollbackMatch) {
      const entryId = decodeURIComponent(skillRollbackMatch[1]);
      const restored = skillManager.rollbackSkillByLedgerEntry(entryId);
      bridge.writeAppLog('INFO', 'AI_SKILL', `回滚 Skill: ${restored.slug}`, { entryId });
      return sendJson(res, 200, { ok: true, skill: restored }), true;
    }

    const skillApproveMatch = pathname.match(/^\/api\/ai\/skills\/([^/]+)\/approve$/);
    if (req.method === 'POST' && skillApproveMatch) {
      const slug = decodeURIComponent(skillApproveMatch[1]);
      const approved = skillManager.approveSkillDraft(slug);
      return sendJson(res, 200, { ok: true, skill: approved }), true;
    }

    const skillSlugMatch = pathname.match(/^\/api\/ai\/skills\/([^/]+)$/);
    if (skillSlugMatch) {
      const slug = decodeURIComponent(skillSlugMatch[1]);
      if (req.method === 'GET') {
        const skill = skillManager.getSkillBySlug(slug);
        if (!skill) return sendJson(res, 404, { error: 'Skill 不存在' }), true;
        return sendJson(res, 200, { skill }), true;
      }
      if (req.method === 'DELETE') {
        const ok = skillManager.deleteSkill(slug);
        if (!ok) return sendJson(res, 404, { error: 'Skill 不存在' }), true;
        return sendJson(res, 200, { ok: true }), true;
      }
    }

    if (req.method === 'GET' && pathname === '/api/ai/runs') {
      const limit = Number(urlObj.searchParams.get('limit') || 30);
      return sendJson(res, 200, { runs: listRecentRuns(limit), activeRuns: activeRunManager.listActiveRuns() }), true;
    }

    if (req.method === 'GET' && pathname === '/api/ai/runs/active') {
      return sendJson(res, 200, { activeRuns: activeRunManager.listActiveRuns() }), true;
    }

    const runStreamMatch = pathname.match(/^\/api\/ai\/runs\/([^/]+)\/stream$/);
    if (req.method === 'GET' && runStreamMatch) {
      const runId = decodeURIComponent(runStreamMatch[1]);
      const afterSeq = Number(urlObj.searchParams.get('afterSeq') || req.headers['last-event-id'] || 0);
      const attached = activeRunManager.attachHttpStream(runId, req, res, afterSeq);
      if (!attached) {
        return sendJson(res, 404, { error: '该运行任务不存在或缓冲已过期' }), true;
      }
      return true;
    }

    const abortMatch = pathname.match(/^\/api\/ai\/runs\/([^/]+)\/abort$/);
    if (req.method === 'POST' && abortMatch) {
      const runId = decodeURIComponent(abortMatch[1]);
      let aborted = activeRunManager.abortRun(runId);
      const ctrl = activeRunControllers.get(runId);
      if (ctrl) {
        ctrl.abort();
        activeRunControllers.delete(runId);
        aborted = true;
      }
      return sendJson(res, 200, { ok: true, aborted }), true;
    }

    const sessActiveRunMatch = pathname.match(/^\/api\/ai\/sessions\/([^/]+)\/active-run$/);
    if (req.method === 'GET' && sessActiveRunMatch) {
      const sessionId = decodeURIComponent(sessActiveRunMatch[1]);
      const active = activeRunManager.getActiveRunBySession(sessionId);
      return sendJson(res, 200, { activeRun: active ? activeRunManager.getRunSnapshot(active.runId) : null }), true;
    }

    /* ==================== 1.7 主动消息收件箱 & 后台反思 Curator ==================== */
    if (req.method === 'GET' && pathname === '/api/ai/inbox') {
      const unreadOnly = urlObj.searchParams.get('unreadOnly') === '1';
      const items = notifier.listInbox({ unreadOnly });
      const unreadCount = notifier.listInbox({ unreadOnly: true }).length;
      return sendJson(res, 200, { items, unreadCount }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/inbox/read-all') {
      notifier.markAllInboxRead();
      return sendJson(res, 200, { ok: true }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/inbox/batch-read') {
      const body = await readJsonBody(req);
      const count = notifier.markInboxBatchRead(body?.ids || []);
      return sendJson(res, 200, { ok: true, count }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/inbox/batch-delete') {
      const body = await readJsonBody(req);
      const deleted = notifier.deleteInboxBatch(body?.ids || []);
      return sendJson(res, 200, { ok: true, deleted }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/inbox/clear-read') {
      const deleted = notifier.clearReadInbox();
      return sendJson(res, 200, { ok: true, deleted }), true;
    }

    const inboxOpenMatch = pathname.match(/^\/api\/ai\/inbox\/([^/]+)\/open-chat$/);
    if (req.method === 'POST' && inboxOpenMatch) {
      const id = decodeURIComponent(inboxOpenMatch[1]);
      const item = notifier.listInbox().find((x) => x.id === id);
      if (!item) return sendJson(res, 404, { error: '收件箱消息不存在' }), true;
      notifier.markInboxRead(id);

      const actions = Array.isArray(item.suggestedActions) && item.suggestedActions.length
        ? item.suggestedActions
        : notifier.buildFallbackSuggestedActions(item);
      const autoPrompt = actions[0]?.prompt || `好的，请直接按照你刚才关于「${item.title || '这件事'}」的建议继续帮我处理。`;

      // 幂等复用：如果该收件箱条目已绑定有效会话，直接复用，避免重复创建空白会话
      let sess = item.sessionId ? sessionStore.getSessionMeta(item.sessionId) : null;
      let reused = Boolean(sess);
      if (!sess) {
        sess = sessionStore.createSession({
          title: item.title || '小助手主动沟通',
          agentId: item.agentId || 'default'
        });
        sessionStore.appendMessage(sess.id, {
          role: 'assistant',
          content: `**${item.title}**\n\n${item.content}`,
          modelName: `${item.agentAvatar || '✨'} ${item.agentName} · 主动发起`,
          meta: {
            proactive: true,
            inboxId: item.id,
            suggestedActions: actions
          }
        });
        notifier.bindInboxSession(item.id, sess.id);
        reused = false;
      }
      return sendJson(res, 200, { ok: true, session: sess, reused, autoPrompt, suggestedActions: actions }), true;
    }

    const inboxReadMatch = pathname.match(/^\/api\/ai\/inbox\/([^/]+)\/read$/);
    if (req.method === 'POST' && inboxReadMatch) {
      const id = decodeURIComponent(inboxReadMatch[1]);
      return sendJson(res, 200, { ok: notifier.markInboxRead(id) }), true;
    }

    const inboxDelMatch = pathname.match(/^\/api\/ai\/inbox\/([^/]+)$/);
    if (req.method === 'DELETE' && inboxDelMatch) {
      const id = decodeURIComponent(inboxDelMatch[1]);
      return sendJson(res, 200, { ok: notifier.deleteInboxItem(id) }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/curator/reflect') {
      const body = await readJsonBody(req);
      const agentId = String(body?.agentId || 'default').trim();
      try {
        const result = await curator.runReflectionForAgent(agentId, bridge, { manual: true });
        return sendJson(res, 200, result), true;
      } catch (err) {
        return sendJson(res, err.code === 'VAULT_LOCKED' ? 423 : 400, { code: err.code || '', error: err.message }), true;
      }
    }

    const hbMatch = pathname.match(/^\/api\/ai\/agents\/([^/]+)\/heartbeat$/);
    if (hbMatch) {
      const aid = decodeURIComponent(hbMatch[1]);
      if (req.method === 'GET') {
        return sendJson(res, 200, { agentId: aid, content: curator.readAgentHeartbeatMd(aid) }), true;
      }
      if (req.method === 'PUT') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, curator.writeAgentHeartbeatMd(aid, body?.content || '')), true;
      }
    }

    /* ==================== 1.8 Email 邮箱管理（IMAP/SMTP/白名单转随手记） ==================== */
    if (req.method === 'GET' && pathname === '/api/ai/email/config') {
      return sendJson(res, 200, { config: emailManager.getEmailConfigForClient(bridge) }), true;
    }

    if (req.method === 'PUT' && pathname === '/api/ai/email/config') {
      try {
        const body = await readJsonBody(req);
        const config = emailManager.saveEmailConfig(body || {}, bridge);
        bridge.writeAppLog('INFO', 'EMAIL', '更新邮箱配置与收发规则', { address: config.address, enabled: config.enabled });
        return sendJson(res, 200, { ok: true, config }), true;
      } catch (err) {
        return sendJson(res, err.code === 'VAULT_LOCKED' ? 423 : 400, { code: err.code || '', error: err.message }), true;
      }
    }

    if (req.method === 'POST' && pathname === '/api/ai/email/test') {
      try {
        const body = await readJsonBody(req).catch(() => ({}));
        const result = await emailManager.testConnection(bridge, body && Object.keys(body).length ? body : null);
        return sendJson(res, 200, result), true;
      } catch (err) {
        return sendJson(res, err.code === 'VAULT_LOCKED' ? 423 : 400, { code: err.code || '', error: err.message }), true;
      }
    }

    if (req.method === 'GET' && pathname === '/api/ai/email/messages') {
      try {
        const limit = Number(urlObj.searchParams.get('limit') || 15);
        const unreadOnly = urlObj.searchParams.get('unreadOnly') === '1';
        const search = urlObj.searchParams.get('search') || '';
        const folder = urlObj.searchParams.get('folder') || 'INBOX';
        const data = await emailManager.listRecentEmails({ folder, limit, unreadOnly, search }, bridge);
        return sendJson(res, 200, { ok: true, ...data }), true;
      } catch (err) {
        return sendJson(res, err.code === 'VAULT_LOCKED' ? 423 : 400, { code: err.code || '', error: err.message }), true;
      }
    }

    const emailActionMatch = pathname.match(/^\/api\/ai\/email\/messages\/(\d+)\/action$/);
    if (req.method === 'POST' && emailActionMatch) {
      try {
        const uid = Number(emailActionMatch[1]);
        const body = await readJsonBody(req);
        const resAct = await emailManager.manageEmail(uid, body?.action, { folder: body?.folder || 'INBOX' }, bridge);
        return sendJson(res, 200, resAct), true;
      } catch (err) {
        return sendJson(res, err.code === 'VAULT_LOCKED' ? 423 : 400, { code: err.code || '', error: err.message }), true;
      }
    }

    const emailUidMatch = pathname.match(/^\/api\/ai\/email\/messages\/(\d+)$/);
    if (req.method === 'GET' && emailUidMatch) {
      try {
        const uid = Number(emailUidMatch[1]);
        const folder = urlObj.searchParams.get('folder') || 'INBOX';
        const mail = await emailManager.readEmailByUid(uid, { folder }, bridge);
        return sendJson(res, 200, { ok: true, mail }), true;
      } catch (err) {
        return sendJson(res, err.code === 'VAULT_LOCKED' ? 423 : 400, { code: err.code || '', error: err.message }), true;
      }
    }

    if (req.method === 'POST' && pathname === '/api/ai/email/send') {
      try {
        const body = await readJsonBody(req);
        const out = await emailManager.sendEmail(body || {}, bridge);
        return sendJson(res, 200, out), true;
      } catch (err) {
        return sendJson(res, err.code === 'VAULT_LOCKED' ? 423 : 400, { code: err.code || '', error: err.message }), true;
      }
    }

    if (req.method === 'POST' && pathname === '/api/ai/email/sync-memos') {
      try {
        const out = await emailManager.syncInboundEmailsToMemos(bridge, { manual: true });
        return sendJson(res, 200, out), true;
      } catch (err) {
        return sendJson(res, err.code === 'VAULT_LOCKED' ? 423 : 400, { code: err.code || '', error: err.message }), true;
      }
    }

    /* ==================== 2. 小助手与灵魂（SOUL.md）管理 ==================== */
    if (req.method === 'GET' && pathname === '/api/ai/agents') {
      return sendJson(res, 200, { agents: agentStore.listAgents(), slotDefs: MODEL_SLOT_DEFS }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/agents') {
      const body = await readJsonBody(req);
      const created = agentStore.createAgent(body || {});
      bridge.writeAppLog('INFO', 'AI_AGENT', `新建小助手: ${created.name}`, { id: created.id });
      return sendJson(res, 201, { ok: true, agent: created }), true;
    }

    const agentIdMatch = pathname.match(/^\/api\/ai\/agents\/([^/]+)$/);
    if (agentIdMatch) {
      const id = decodeURIComponent(agentIdMatch[1]);
      if (req.method === 'GET') {
        const agent = agentStore.getAgentById(id);
        if (!agent) return sendJson(res, 404, { error: '小助手不存在' }), true;
        return sendJson(res, 200, { agent }), true;
      }
      if (req.method === 'PUT' || req.method === 'PATCH') {
        const body = await readJsonBody(req);
        const updated = agentStore.updateAgent(id, body || {});
        if (!updated) return sendJson(res, 404, { error: '小助手不存在' }), true;
        bridge.writeAppLog('INFO', 'AI_AGENT', `更新小助手配置与灵魂: ${updated.name}`, { id: updated.id });
        return sendJson(res, 200, { ok: true, agent: updated }), true;
      }
      if (req.method === 'DELETE') {
        try {
          const ok = agentStore.deleteAgent(id);
          if (!ok) return sendJson(res, 404, { error: '小助手不存在' }), true;
          bridge.writeAppLog('INFO', 'AI_AGENT', `删除小助手`, { id });
          return sendJson(res, 200, { ok: true }), true;
        } catch (err) {
          return sendJson(res, 400, { error: err.message }), true;
        }
      }
    }

    /* ==================== 3. MCP Host 管理（官方 SDK） ==================== */
    if (req.method === 'GET' && pathname === '/api/ai/mcp/servers') {
      return sendJson(res, 200, { servers: mcpManager.listServersWithStatus() }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/mcp/servers') {
      const body = await readJsonBody(req);
      const created = mcpManager.createServer(body || {});
      bridge.writeAppLog('INFO', 'AI_MCP', `新增 MCP 服务配置: ${created.name}`, { id: created.id, transport: created.transport });
      return sendJson(res, 201, { ok: true, server: created }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/mcp/import') {
      const body = await readJsonBody(req);
      const rawJson = typeof body?.jsonText === 'string' ? JSON.parse(body.jsonText) : body;
      const imported = mcpManager.importStandardJson(rawJson);
      bridge.writeAppLog('INFO', 'AI_MCP', `批量导入标准 MCP 配置 (${imported.length} 个)`);
      return sendJson(res, 201, { ok: true, imported }), true;
    }

    const mcpConnectMatch = pathname.match(/^\/api\/ai\/mcp\/servers\/([^/]+)\/(connect|disconnect)$/);
    if (req.method === 'POST' && mcpConnectMatch) {
      const id = decodeURIComponent(mcpConnectMatch[1]);
      const action = mcpConnectMatch[2];
      try {
        if (action === 'connect') {
          const server = await mcpManager.connectServer(id);
          bridge.writeAppLog('INFO', 'AI_MCP', `MCP 连接成功: ${server.name}`, { id, toolsCount: server.tools?.length || 0 });
          return sendJson(res, 200, { ok: true, server }), true;
        } else {
          await mcpManager.disconnectServer(id);
          return sendJson(res, 200, { ok: true }), true;
        }
      } catch (err) {
        bridge.writeAppLog('ERROR', 'AI_MCP', err.message, { id, action });
        return sendJson(res, 502, { error: err.message }), true;
      }
    }

    const mcpIdMatch = pathname.match(/^\/api\/ai\/mcp\/servers\/([^/]+)$/);
    if (mcpIdMatch) {
      const id = decodeURIComponent(mcpIdMatch[1]);
      if (req.method === 'PUT' || req.method === 'PATCH') {
        const body = await readJsonBody(req);
        const updated = mcpManager.updateServer(id, body || {});
        if (!updated) return sendJson(res, 404, { error: 'MCP 配置不存在' }), true;
        return sendJson(res, 200, { ok: true, server: updated }), true;
      }
      if (req.method === 'DELETE') {
        const ok = await mcpManager.deleteServer(id);
        if (!ok) return sendJson(res, 404, { error: 'MCP 配置不存在' }), true;
        return sendJson(res, 200, { ok: true }), true;
      }
    }

    /* ==================== 4. 统一工具总线（内置 / 自定义 / MCP） ==================== */
    if (req.method === 'GET' && pathname === '/api/ai/tools') {
      const tools = toolRegistry.listAllTools(bridge, {});
      return sendJson(res, 200, { tools }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/tools/custom') {
      const body = await readJsonBody(req);
      const created = toolRegistry.createCustomTool(body || {});
      bridge.writeAppLog('INFO', 'AI_TOOL', `新增自定义工具: ${created.name}`, { kind: created.kind });
      return sendJson(res, 201, { ok: true, tool: created }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/tools/execute') {
      const body = await readJsonBody(req);
      const toolName = String(body?.toolName || '').trim();
      if (!toolName) return sendJson(res, 400, { error: '缺少 toolName' }), true;
      try {
        const startedAt = Date.now();
        const result = await toolRegistry.executeToolByName(toolName, body?.arguments || {}, bridge);
        return sendJson(res, 200, { ok: true, toolName, durationMs: Date.now() - startedAt, result }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.message }), true;
      }
    }

    const customToolIdMatch = pathname.match(/^\/api\/ai\/tools\/custom\/([^/]+)$/);
    if (customToolIdMatch) {
      const id = decodeURIComponent(customToolIdMatch[1]);
      if (req.method === 'PUT' || req.method === 'PATCH') {
        const body = await readJsonBody(req);
        const updated = toolRegistry.updateCustomTool(id, body || {});
        if (!updated) return sendJson(res, 404, { error: '自定义工具不存在' }), true;
        return sendJson(res, 200, { ok: true, tool: updated }), true;
      }
      if (req.method === 'DELETE') {
        const ok = toolRegistry.deleteCustomTool(id);
        if (!ok) return sendJson(res, 404, { error: '自定义工具不存在' }), true;
        return sendJson(res, 200, { ok: true }), true;
      }
    }

    /* ==================== 4.5 人工审批网关 & 本地工作区浏览/快照回滚 ==================== */
    if (req.method === 'GET' && pathname === '/api/ai/approvals') {
      return sendJson(res, 200, { pending: approvalGateway.listPending() }), true;
    }

    const aprDecisionMatch = pathname.match(/^\/api\/ai\/approvals\/([^/]+)\/decision$/);
    if (req.method === 'POST' && aprDecisionMatch) {
      const approvalId = decodeURIComponent(aprDecisionMatch[1]);
      const body = await readJsonBody(req);
      const resDec = approvalGateway.decide(approvalId, String(body?.decision || 'reject'), String(body?.note || ''));
      if (!resDec) return sendJson(res, 404, { error: '该审批请求已过期或不存在' }), true;
      return sendJson(res, 200, { ok: true, ...resDec }), true;
    }

    // 唤起 Windows 原生文件夹选择对话框（系统级选目录）
    if (req.method === 'POST' && pathname === '/api/ai/workspace/pick') {
      if (process.platform !== 'win32') {
        return sendJson(res, 400, { error: '系统原生选择框目前仅支持 Windows，请使用下方可视化目录浏览器选择' }), true;
      }
      try {
        const psScript = [
          'Add-Type -AssemblyName System.Windows.Forms',
          '[System.Windows.Forms.Application]::EnableVisualStyles()',
          '$f = New-Object System.Windows.Forms.Form',
          '$f.TopMost = $true',
          '$f.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
          '$f.WindowState = [System.Windows.Forms.FormWindowState]::Minimized',
          '$f.ShowInTaskbar = $false',
          '$f.Show()',
          '$f.WindowState = [System.Windows.Forms.FormWindowState]::Normal',
          '$f.Opacity = 0',
          '$f.Activate()',
          '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
          '$d.Description = "选择要授权给 OmniDesk AI 小助手操作的本地工作区目录"',
          '$d.ShowNewFolderButton = $true',
          '$r = $d.ShowDialog($f)',
          '$f.Dispose()',
          'if ($r -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $d.SelectedPath }'
        ].join('; ');
        const selected = await new Promise((resolve, reject) => {
          execFile(
            'powershell.exe',
            ['-NoProfile', '-WindowStyle', 'Hidden', '-STA', '-Command', psScript],
            { timeout: 120000, windowsHide: false },
            (err, stdout) => {
              if (err) return reject(new Error('无法打开系统文件夹选择框'));
              resolve(String(stdout || '').trim());
            }
          );
        });
        if (!selected) {
          return sendJson(res, 200, { ok: true, cancelled: true, path: '' }), true;
        }
        const safeRoot = workspace.validateWorkspaceRoot(selected);
        return sendJson(res, 200, { ok: true, cancelled: false, path: safeRoot }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.message }), true;
      }
    }

    // 网页内可视化目录浏览器（列出本机盘符或指定目录下的子文件夹）
    if (req.method === 'GET' && pathname === '/api/ai/workspace/browse') {
      const dir = String(urlObj.searchParams.get('dir') || '').trim();
      try {
        if (!dir) {
          // 列出 Windows 可用盘符或 Unix 根目录
          const drives = [];
          if (process.platform === 'win32') {
            for (const ch of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
              const root = `${ch}:\\`;
              try {
                if (fs.existsSync(root)) drives.push({ name: `${ch}: 盘`, path: root });
              } catch (_) {}
            }
          } else {
            drives.push({ name: '/', path: '/' });
          }
          return sendJson(res, 200, { ok: true, current: '', parent: '', dirs: drives }), true;
        }
        const resolved = path.resolve(dir);
        if (workspace.isForbiddenPath(resolved)) {
          return sendJson(res, 403, { error: `安全策略禁止浏览受保护目录: ${resolved}` }), true;
        }
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          return sendJson(res, 400, { error: `目录不存在: ${resolved}` }), true;
        }
        const parent = path.dirname(resolved) === resolved ? '' : path.dirname(resolved);
        const entries = fs.readdirSync(resolved, { withFileTypes: true });
        const dirs = [];
        for (const ent of entries) {
          if (!ent.isDirectory()) continue;
          if (ent.name.startsWith('$') || ent.name === 'System Volume Information') continue;
          const childPath = path.join(resolved, ent.name);
          if (workspace.isForbiddenPath(childPath)) continue;
          dirs.push({ name: ent.name, path: childPath });
        }
        dirs.sort((a, b) => a.name.localeCompare(b.name));
        return sendJson(res, 200, { ok: true, current: resolved, parent, dirs: dirs.slice(0, 200) }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.message }), true;
      }
    }

    // 网页目录浏览器：新建文件夹
    if (req.method === 'POST' && pathname === '/api/ai/workspace/mkdir') {
      try {
        const body = await readJsonBody(req);
        const parentDir = String(body?.parentDir || '').trim();
        const name = String(body?.name || '').trim();
        if (!parentDir) return sendJson(res, 400, { error: '请先进入某个磁盘或目录后再新建文件夹' }), true;
        if (!name || /[\\/:*?"<>|]/.test(name) || name === '.' || name === '..') {
          return sendJson(res, 400, { error: '文件夹名称不合法（不能包含 \\ / : * ? " < > |）' }), true;
        }
        const safeParent = workspace.validateWorkspaceRoot(parentDir);
        const newPath = path.join(safeParent, name);
        if (fs.existsSync(newPath)) {
          return sendJson(res, 400, { error: `文件夹「${name}」已存在` }), true;
        }
        fs.mkdirSync(newPath, { recursive: false });
        return sendJson(res, 201, { ok: true, path: newPath, name }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.message }), true;
      }
    }

    // 网页目录浏览器：重命名文件夹
    if (req.method === 'POST' && pathname === '/api/ai/workspace/rename') {
      try {
        const body = await readJsonBody(req);
        const targetDir = String(body?.targetDir || '').trim();
        const newName = String(body?.newName || '').trim();
        if (!targetDir) return sendJson(res, 400, { error: '缺少目标文件夹路径' }), true;
        if (!newName || /[\\/:*?"<>|]/.test(newName) || newName === '.' || newName === '..') {
          return sendJson(res, 400, { error: '新名称不合法（不能包含 \\ / : * ? " < > |）' }), true;
        }
        const safeTarget = workspace.validateWorkspaceRoot(targetDir);
        const parent = path.dirname(safeTarget);
        if (parent === safeTarget) {
          return sendJson(res, 400, { error: '不能重命名磁盘根目录' }), true;
        }
        const nextPath = path.join(parent, newName);
        if (fs.existsSync(nextPath)) {
          return sendJson(res, 400, { error: `目标名称「${newName}」已存在` }), true;
        }
        fs.renameSync(safeTarget, nextPath);
        return sendJson(res, 200, { ok: true, oldPath: safeTarget, newPath: nextPath, name: newName }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.message }), true;
      }
    }

    if (req.method === 'GET' && pathname === '/api/ai/workspace/tree') {
      const dir = String(urlObj.searchParams.get('dir') || '').trim();
      const depth = Number(urlObj.searchParams.get('depth') || 3);
      try {
        const tree = workspace.listDirectoryTree(dir, '.', depth);
        return sendJson(res, 200, { ok: true, ...tree }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.message }), true;
      }
    }

    if (req.method === 'GET' && pathname === '/api/ai/snapshots') {
      const sessionId = String(urlObj.searchParams.get('sessionId') || '').trim();
      return sendJson(res, 200, { snapshots: workspace.listSnapshots(sessionId, 30) }), true;
    }

    const snapRestoreMatch = pathname.match(/^\/api\/ai\/snapshots\/([^/]+)\/restore$/);
    if (req.method === 'POST' && snapRestoreMatch) {
      const snapId = decodeURIComponent(snapRestoreMatch[1]);
      try {
        const out = workspace.restoreSnapshot(snapId);
        bridge.writeAppLog('INFO', 'AI_WORKSPACE', `已回滚文件快照: ${out.relPath}`, { snapshotId: snapId, action: out.action });
        return sendJson(res, 200, out), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.message }), true;
      }
    }

    /* ==================== 5. 提示词管理 CRUD ==================== */
    if (req.method === 'GET' && pathname === '/api/ai/prompts') {
      const category = urlObj.searchParams.get('category') || '';
      const search = urlObj.searchParams.get('search') || '';
      const prompts = promptStore.listPrompts({ category, search });
      return sendJson(res, 200, { prompts }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/prompts') {
      const body = await readJsonBody(req);
      const created = promptStore.createPrompt(body || {});
      bridge.writeAppLog('INFO', 'AI_PROMPT', `新增提示词: ${created.title}`, { id: created.id });
      return sendJson(res, 201, { ok: true, prompt: created }), true;
    }

    const promptRenderMatch = pathname.match(/^\/api\/ai\/prompts\/([^/]+)\/render$/);
    if (req.method === 'POST' && promptRenderMatch) {
      const id = decodeURIComponent(promptRenderMatch[1]);
      const body = await readJsonBody(req);
      const result = promptStore.renderPromptById(id, body?.variables || {});
      return sendJson(res, 200, { ok: true, ...result }), true;
    }

    const promptIdMatch = pathname.match(/^\/api\/ai\/prompts\/([^/]+)$/);
    if (promptIdMatch) {
      const id = decodeURIComponent(promptIdMatch[1]);
      if (req.method === 'PUT' || req.method === 'PATCH') {
        const body = await readJsonBody(req);
        const updated = promptStore.updatePrompt(id, body || {});
        if (!updated) return sendJson(res, 404, { error: '提示词不存在' }), true;
        return sendJson(res, 200, { ok: true, prompt: updated }), true;
      }
      if (req.method === 'DELETE') {
        const removed = promptStore.deletePrompt(id);
        if (!removed) return sendJson(res, 404, { error: '提示词不存在' }), true;
        return sendJson(res, 200, { ok: true }), true;
      }
    }

    /* ==================== 6. 多模态媒体资产与生成接口 ==================== */
    if (req.method === 'POST' && pathname === '/api/ai/media/upload') {
      const body = await readJsonBody(req);
      if (!body || !body.dataUrl) {
        return sendJson(res, 400, { error: '缺少 dataUrl 载荷' }), true;
      }
      const asset = saveAssetFromBase64(body.dataUrl, {
        filename: body.filename || '',
        mimeType: body.mimeType || '',
        sourceType: body.sourceType || 'upload'
      });
      return sendJson(res, 201, { ok: true, asset }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/media/image') {
      const body = await readJsonBody(req);
      const agent = body?.agentId ? agentStore.getAgentById(body.agentId) : null;
      const model = body?.modelId
        ? bridge.getModelById(body.modelId, { includeSecrets: true })
        : resolveModelSlot('image', agent?.modelSlots || {}, bridge, { includeSecrets: true }).model;
      const ctx = new RunContext({ triggerType: 'chat', sessionId: body?.sessionId || '', agentId: agent?.id || '', bridge });
      ctx.start(`生图: ${String(body?.prompt || '').slice(0, 24)}`, { prompt: body?.prompt });
      try {
        const node = nodeTypeRegistry.get('llm.image');
        const resNode = await ctx.executeNode(node, { ...body, modelOverride: model }, 'image_gen');
        if (body?.sessionId && sessionStore.getSessionMeta(body.sessionId)) {
          sessionStore.appendMessage(body.sessionId, { role: 'user', content: `[生图请求] ${body.prompt}` });
          sessionStore.appendMessage(body.sessionId, {
            role: 'assistant',
            content: resNode.output.revisedPrompt ? `已生成图片（优化提示词：${resNode.output.revisedPrompt}）` : '已生成图片：',
            assets: resNode.output.assets,
            modelId: model?.id || '',
            modelName: model?.displayName || model?.modelName || '',
            runId: ctx.runId
          });
        }
        ctx.finish(resNode.output);
        return sendJson(res, 200, { ok: true, runId: ctx.runId, ...resNode.output }), true;
      } catch (err) {
        ctx.fail(err);
        return sendJson(res, err.code === 'VAULT_LOCKED' ? 423 : 400, { code: err.code || '', error: err.message }), true;
      }
    }

    if (req.method === 'POST' && pathname === '/api/ai/media/tts') {
      try {
        const body = await readJsonBody(req);
        const agent = body?.agentId ? agentStore.getAgentById(body.agentId) : null;
        const model = body?.modelId
          ? bridge.getModelById(body.modelId, { includeSecrets: true })
          : resolveModelSlot('tts', agent?.modelSlots || {}, bridge, { includeSecrets: true }).model;
        const result = await llmClient.generateSpeech(model, body || {}, bridge);
        return sendJson(res, 200, { ok: true, ...result }), true;
      } catch (err) {
        return sendJson(res, err.code === 'VAULT_LOCKED' ? 423 : 400, { code: err.code || '', error: err.message }), true;
      }
    }

    if (req.method === 'POST' && pathname === '/api/ai/media/stt') {
      try {
        const body = await readJsonBody(req);
        const agent = body?.agentId ? agentStore.getAgentById(body.agentId) : null;
        const model = body?.modelId
          ? bridge.getModelById(body.modelId, { includeSecrets: true })
          : resolveModelSlot('stt', agent?.modelSlots || {}, bridge, { includeSecrets: true }).model;
        let assetId = body?.assetId || '';
        if (!assetId && body?.dataUrl) {
          const saved = saveAssetFromBase64(body.dataUrl, {
            filename: body.filename || 'recording.webm',
            mimeType: body.mimeType || 'audio/webm',
            sourceType: 'stt_input'
          });
          assetId = saved.assetId;
        }
        const result = await llmClient.transcribeAudio(model, { assetId, language: body?.language || '' }, bridge);
        return sendJson(res, 200, { ok: true, assetId, ...result }), true;
      } catch (err) {
        return sendJson(res, err.code === 'VAULT_LOCKED' ? 423 : 400, { code: err.code || '', error: err.message }), true;
      }
    }

    if (req.method === 'POST' && pathname === '/api/ai/media/video') {
      try {
        const body = await readJsonBody(req);
        const agent = body?.agentId ? agentStore.getAgentById(body.agentId) : null;
        const model = body?.modelId
          ? bridge.getModelById(body.modelId, { includeSecrets: true })
          : resolveModelSlot('video', agent?.modelSlots || {}, bridge, { includeSecrets: true }).model;
        const job = await llmClient.submitVideoJob(model, body || {}, bridge);
        return sendJson(res, 200, { ok: true, job }), true;
      } catch (err) {
        return sendJson(res, err.code === 'VAULT_LOCKED' ? 423 : 400, { code: err.code || '', error: err.message }), true;
      }
    }

    if (req.method === 'GET' && pathname === '/api/ai/media/jobs') {
      const limit = Number(urlObj.searchParams.get('limit') || 30);
      return sendJson(res, 200, { jobs: listMediaJobs(limit) }), true;
    }

    const pollJobMatch = pathname.match(/^\/api\/ai\/media\/jobs\/([^/]+)\/poll$/);
    if (req.method === 'POST' && pollJobMatch) {
      const jobId = decodeURIComponent(pollJobMatch[1]);
      const job = await llmClient.pollVideoJob(jobId, bridge);
      return sendJson(res, 200, { ok: true, job }), true;
    }

    const mediaGetMatch = pathname.match(/^\/api\/ai\/media\/([^/]+)$/);
    if (req.method === 'GET' && mediaGetMatch) {
      const assetId = decodeURIComponent(mediaGetMatch[1]);
      serveAssetStream(req, res, assetId);
      return true;
    }

    /* ==================== 7. JSONL 分支会话与多步 Agent 流式对话 ==================== */
    if (req.method === 'GET' && pathname === '/api/ai/sessions') {
      const search = urlObj.searchParams.get('search') || '';
      const agentId = urlObj.searchParams.get('agentId') || '';
      return sendJson(res, 200, { sessions: sessionStore.listSessions({ agentId, search }) }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/sessions') {
      const body = await readJsonBody(req);
      const session = sessionStore.createSession(body || {});
      return sendJson(res, 201, { ok: true, session }), true;
    }

    const sessChatMatch = pathname.match(/^\/api\/ai\/sessions\/([^/]+)\/chat$/);
    if (req.method === 'POST' && sessChatMatch) {
      const sessionId = decodeURIComponent(sessChatMatch[1]);
      const meta = sessionStore.getSessionMeta(sessionId);
      if (!meta) return sendJson(res, 404, { error: '会话不存在' }), true;

      const body = await readJsonBody(req);
      const content = String(body?.content || '').trim();
      const assets = Array.isArray(body?.assets) ? body.assets : [];
      const regenerateFromNodeId = String(body?.regenerateFromNodeId || '').trim();

      if (!regenerateFromNodeId && !content && assets.length === 0) {
        return sendJson(res, 400, { error: '消息内容和附件不能同时为空' }), true;
      }

      const effAgentId = String(body?.agentId || meta.agentId || 'default').trim();
      const agent = agentStore.getAgentById(effAgentId);
      const effWorkspaceDir = String(body?.workspaceDir !== undefined ? body.workspaceDir : (meta.workspaceDir || '')).trim();
      const abortController = new AbortController();

      // 解析手动 @助手 委派意图（支持前端传 mentionedAgentIds 或正文直接输入 @助手名 / @id）
      const allAgents = agentStore.listAgents();
      const rawMentionIds = Array.isArray(body?.mentionedAgentIds) ? body.mentionedAgentIds.map((x) => String(x || '').trim()) : [];
      const mentionSet = new Set(rawMentionIds.filter(Boolean));
      if (content) {
        for (const a of allAgents) {
          if (a.id === (agent?.id || 'default')) continue;
          if (content.includes(`@${a.name}`) || new RegExp(`@${a.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(content)) {
            mentionSet.add(a.id);
          }
        }
      }
      const mentionedAgents = Array.from(mentionSet)
        .filter((id) => id !== (agent?.id || 'default'))
        .map((id) => allAgents.find((a) => a.id === id))
        .filter(Boolean);

      const mentionSystemAddon = mentionedAgents.length > 0
        ? `\n\n【用户手动 @ 指定协同要求】用户在本次消息中明确点名了以下专长助手：${mentionedAgents.map((a) => `「${a.name}」(targetAgentId="${a.id}")`).join('、')}。请务必优先调用 delegate_to_agent 工具将对应子任务委派给被点名的助手处理，然后整合其真实输出答复用户。`
        : '';

      const delegationMap = new Map();
      const timelineBlocks = [];
      let ctx = null;
      const emitRunEvent = (evName, payload) => {
        appendTimelineEvent(timelineBlocks, evName, payload);
        if (ctx) activeRunManager.pushEvent(ctx.runId, evName, payload);
      };

      const delegator = createAgentDelegator({
        onDelegationEvent: (evType, payload) => {
          const cid = payload?.callId || payload?.subRunId || '';
          if (evType === 'delegation.start' && cid) {
            delegationMap.set(cid, {
              ...payload,
              status: 'running',
              toolCalls: []
            });
          } else if (evType === 'delegation.tool' && cid) {
            const rec = delegationMap.get(cid);
            if (rec && payload?.traceItem) {
              const tItem = payload.traceItem;
              const idx = rec.toolCalls.findIndex((t) => (t.callId || t.toolName) === (tItem.callId || tItem.toolName));
              if (idx >= 0) rec.toolCalls[idx] = { ...tItem };
              else rec.toolCalls.push({ ...tItem });
            }
          } else if (evType === 'delegation.end' && cid) {
            const prev = delegationMap.get(cid) || {};
            delegationMap.set(cid, {
              ...prev,
              ...payload,
              toolCalls: Array.isArray(payload.toolCalls) && payload.toolCalls.length ? payload.toolCalls : (prev.toolCalls || [])
            });
          }
          emitRunEvent(evType, payload);
        }
      });

      ctx = new RunContext({
        triggerType: 'chat',
        agentId: agent?.id || 'default',
        agentName: agent?.name || 'AI 助手',
        sessionId,
        workspaceDir: effWorkspaceDir,
        agentModelSlots: agent?.modelSlots || {},
        bridge,
        abortController,
        delegateAgent: delegator
      });
      activeRunControllers.set(ctx.runId, abortController);

      // 注册为后台解耦 Run（Detached Run）：切页/刷新断开 HTTP 连接绝不杀掉后台任务
      activeRunManager.createRun({
        runId: ctx.runId,
        sessionId,
        agentId: agent?.id || 'default',
        agentName: agent?.name || 'AI 助手',
        abortController,
        pendingUserContent: regenerateFromNodeId ? '' : content,
        pendingUserAssets: regenerateFromNodeId ? [] : assets,
        regenerateFromNodeId
      });
      activeRunManager.attachHttpStream(ctx.runId, req, res, 0);

      // 独立异步执行主 Agent 循环（不受 HTTP 连接断开影响）
      (async () => {
        let finalRunStatus = 'completed';
        try {
          let userNode = null;
          let parentForAssistant = '';

          if (regenerateFromNodeId) {
            parentForAssistant = regenerateFromNodeId;
          } else {
            const parentId = body?.parentId !== undefined ? String(body.parentId || '') : meta.activeLeafId;
            userNode = sessionStore.appendMessage(sessionId, {
              parentId,
              role: 'user',
              content,
              assets,
              runId: ctx.runId
            }, bridge);
            parentForAssistant = userNode.id;
          }

          sessionStore.switchBranch(sessionId, parentForAssistant);
          const detail = sessionStore.getSessionDetail(sessionId);
          const historyMessages = detail.activePath;

          ctx.start(content ? content.slice(0, 40) : '重新生成回复', { sessionId, agentId: agent?.id || 'default' });
          ctx.emitAgentState('working', content ? `思考与处理：${content.slice(0, 30)}` : '重新生成回复');
          emitRunEvent('meta', {
            runId: ctx.runId,
            sessionId,
            userNode,
            agentId: agent?.id || 'default',
            agentName: agent?.name || 'AI 助手',
            mentionedAgents: mentionedAgents.map((a) => ({ id: a.id, name: a.name, avatar: a.avatar || '🤖' }))
          });

          const loopRes = await runAgentLoop(
            {
              agent,
              historyMessages,
              sessionSystemPrompt: `${meta.systemPrompt || ''}${mentionSystemAddon}`.trim(),
              workspaceDir: effWorkspaceDir,
              trustWriteInSession: Boolean(meta.trustWriteInSession),
              onEnableTrustWrite: () => sessionStore.updateSessionMeta(sessionId, { trustWriteInSession: true }),
              modelIdOverride: String(body?.modelId || meta.modelId || '').trim(),
              enableThinking: body?.enableThinking !== undefined ? !!body.enableThinking : !!agent?.enableThinking,
              temperature: body?.temperature,
              onDelta: (delta) => emitRunEvent('delta', delta),
              onToolEvent: (evType, traceItem) => {
                if (evType === 'approval.required') {
                  ctx.emitAgentState('waiting_approval', `等待审批：${traceItem?.title || traceItem?.toolName || ''}`);
                }
                emitRunEvent(evType, traceItem);
              }
            },
            ctx
          );

          const delegations = Array.from(delegationMap.values());
          const hasPartialOutput = Boolean(
            (loopRes.content && loopRes.content.trim()) ||
            (loopRes.reasoning && loopRes.reasoning.trim()) ||
            (loopRes.toolCalls && loopRes.toolCalls.length) ||
            delegations.length
          );

          let assistantNode = null;
          if (!loopRes.aborted || hasPartialOutput) {
            const savedContent = loopRes.content || (loopRes.aborted ? '（已手动停止生成）' : '');
            const finalBlocks = finalizeTimelineBlocks(timelineBlocks);
            // 兜底：若上游为非流式响应未产生 delta(content)，补齐最终文本块
            if (savedContent && !finalBlocks.some((b) => b.type === 'text')) {
              finalBlocks.push({ type: 'text', text: savedContent });
            }
            const nodeMeta = {};
            if (loopRes.toolCalls?.length) nodeMeta.toolCalls = loopRes.toolCalls;
            if (delegations.length) nodeMeta.delegations = delegations;
            if (finalBlocks.length) nodeMeta.blocks = finalBlocks;
            if (loopRes.aborted) nodeMeta.aborted = true;

            assistantNode = sessionStore.appendMessage(sessionId, {
              parentId: parentForAssistant,
              role: 'assistant',
              content: savedContent,
              reasoning: loopRes.reasoning || '',
              modelId: loopRes.modelId || '',
              modelName: `${agent?.avatar || '🤖'} ${agent?.name || 'AI'} · ${loopRes.modelName || ''}`,
              usage: loopRes.usage || null,
              runId: ctx.runId,
              meta: Object.keys(nodeMeta).length ? nodeMeta : null
            }, bridge);
          }

          finalRunStatus = loopRes.aborted ? 'aborted' : 'completed';
          ctx.finish(
            {
              assistantNodeId: assistantNode?.id || '',
              toolCallsCount: loopRes.toolCalls?.length || 0,
              delegationsCount: delegations.length,
              aborted: !!loopRes.aborted
            },
            loopRes.usage || {}
          );
          ctx.emitAgentState('idle', '');
          const updatedDetail = sessionStore.getSessionDetail(sessionId);
          emitRunEvent('done', {
            runId: ctx.runId,
            aborted: !!loopRes.aborted,
            assistantNode,
            session: updatedDetail.meta
          });
        } catch (err) {
          finalRunStatus = 'failed';
          ctx.fail(err);
          ctx.emitAgentState('idle', '');
          emitRunEvent('error', { code: err.code || '', error: err.message || '对话生成失败' });
        } finally {
          activeRunControllers.delete(ctx.runId);
          activeRunManager.finishRun(ctx.runId, finalRunStatus);
        }
      })();
      return true;
    }

    const sessMsgDelMatch = pathname.match(/^\/api\/ai\/sessions\/([^/]+)\/messages\/([^/]+)$/);
    if (req.method === 'DELETE' && sessMsgDelMatch) {
      try {
        const sessionId = decodeURIComponent(sessMsgDelMatch[1]);
        const nodeId = decodeURIComponent(sessMsgDelMatch[2]);
        const activeSnap = activeRunManager.getActiveRunBySession(sessionId);
        if (activeSnap && activeSnap.status === 'running') {
          return sendJson(res, 409, { error: '当前会话正在生成中，请先停止生成再删除消息' }), true;
        }
        const result = sessionStore.deleteMessageSubtree(sessionId, nodeId);
        bridge.writeAppLog('INFO', 'AI_SESSION', `删除会话消息子树 (${result.deletedCount} 条)`, { sessionId, nodeId });
        return sendJson(res, 200, { ok: true, deletedCount: result.deletedCount, ...result.detail }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.message }), true;
      }
    }

    const sessBranchMatch = pathname.match(/^\/api\/ai\/sessions\/([^/]+)\/branch$/);
    if (req.method === 'POST' && sessBranchMatch) {
      const sessionId = decodeURIComponent(sessBranchMatch[1]);
      const body = await readJsonBody(req);
      const detail = sessionStore.switchBranch(sessionId, String(body?.targetNodeId || ''));
      return sendJson(res, 200, { ok: true, ...detail }), true;
    }

    const sessForkMatch = pathname.match(/^\/api\/ai\/sessions\/([^/]+)\/fork$/);
    if (req.method === 'POST' && sessForkMatch) {
      try {
        const sessionId = decodeURIComponent(sessForkMatch[1]);
        const body = await readJsonBody(req);
        const forked = sessionStore.forkSessionFromNode(
          sessionId,
          String(body?.nodeId || ''),
          { title: body?.title || '' },
          bridge
        );
        bridge.writeAppLog('INFO', 'AI_SESSION', `从消息节点分叉新会话: ${forked.title}`, { sourceSessionId: sessionId, newSessionId: forked.id });
        return sendJson(res, 201, { ok: true, session: forked }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.message }), true;
      }
    }

    const sessExportMatch = pathname.match(/^\/api\/ai\/sessions\/([^/]+)\/export$/);
    if (req.method === 'GET' && sessExportMatch) {
      const sessionId = decodeURIComponent(sessExportMatch[1]);
      const md = sessionStore.exportSessionMarkdown(sessionId);
      if (md === null) return sendJson(res, 404, { error: '会话不存在' }), true;
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': `attachment; filename="omnidesk-${sessionId}.md"`
      });
      res.end(md);
      return true;
    }

    const sessIdMatch = pathname.match(/^\/api\/ai\/sessions\/([^/]+)$/);
    if (sessIdMatch) {
      const sessionId = decodeURIComponent(sessIdMatch[1]);
      if (req.method === 'GET') {
        const detail = sessionStore.getSessionDetail(sessionId);
        if (!detail) return sendJson(res, 404, { error: '会话不存在' }), true;
        return sendJson(res, 200, detail), true;
      }
      if (req.method === 'PATCH' || req.method === 'PUT') {
        const body = await readJsonBody(req);
        const updated = sessionStore.updateSessionMeta(sessionId, body || {});
        if (!updated) return sendJson(res, 404, { error: '会话不存在' }), true;
        return sendJson(res, 200, { ok: true, session: updated }), true;
      }
      if (req.method === 'DELETE') {
        const ok = sessionStore.deleteSession(sessionId);
        if (!ok) return sendJson(res, 404, { error: '会话不存在' }), true;
        return sendJson(res, 200, { ok: true }), true;
      }
    }

    /* ==================== 10. 3.0 声明式工作流引擎与编排 API ==================== */
    if (req.method === 'GET' && pathname === '/api/ai/workflows') {
      return sendJson(res, 200, { workflows: workflowStore.listWorkflows() }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/workflows') {
      try {
        const body = await readJsonBody(req);
        const created = workflowStore.createWorkflow(body || {});
        bridge.writeAppLog('INFO', 'WORKFLOW', `新建工作流: ${created.name}`, { workflowId: created.id });
        return sendJson(res, 201, { ok: true, workflow: created }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.message }), true;
      }
    }

    if (req.method === 'POST' && pathname === '/api/ai/workflows/ai-generate') {
      try {
        const body = await readJsonBody(req);
        const existing = body?.workflowId ? workflowStore.getWorkflowById(body.workflowId) : (body?.existingWorkflow || null);
        const generated = await workflowEngine.generateWorkflowByAi(body?.requirement || '', bridge, existing);
        bridge.writeAppLog('INFO', 'WORKFLOW', `AI 生成工作流草案: ${generated.name}`);
        return sendJson(res, 200, { ok: true, workflow: generated }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.message }), true;
      }
    }

    const wfRunAbortMatch = pathname.match(/^\/api\/ai\/workflows\/runs\/([^/]+)\/abort$/);
    if (req.method === 'POST' && wfRunAbortMatch) {
      const runId = decodeURIComponent(wfRunAbortMatch[1]);
      const aborted = workflowEngine.abortWorkflowRun(runId);
      return sendJson(res, 200, { ok: true, aborted }), true;
    }

    const wfRunDetailMatch = pathname.match(/^\/api\/ai\/workflows\/runs\/([^/]+)$/);
    if (req.method === 'GET' && wfRunDetailMatch) {
      const runId = decodeURIComponent(wfRunDetailMatch[1]);
      const detail = getRunDetailWithSteps(runId);
      if (!detail) return sendJson(res, 404, { error: '执行记录不存在' }), true;
      return sendJson(res, 200, { ok: true, detail }), true;
    }

    const wfRunMatch = pathname.match(/^\/api\/ai\/workflows\/([^/]+)\/run$/);
    if (req.method === 'POST' && wfRunMatch) {
      try {
        const id = decodeURIComponent(wfRunMatch[1]);
        const body = await readJsonBody(req);
        const wf = body?.workflowOverride && typeof body.workflowOverride === 'object'
          ? workflowStore.normalizeWorkflow(body.workflowOverride, workflowStore.getWorkflowById(id))
          : workflowStore.getWorkflowById(id);
        if (!wf) return sendJson(res, 404, { error: '工作流不存在' }), true;
        const result = await workflowEngine.executeWorkflow(wf, body?.inputs || {}, bridge, {
          triggerType: 'manual'
        });
        return sendJson(res, result.ok ? 200 : 500, result), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.message }), true;
      }
    }

    const wfWebhookMatch = pathname.match(/^\/api\/ai\/workflows\/([^/]+)\/webhook$/);
    if (req.method === 'POST' && wfWebhookMatch) {
      try {
        const id = decodeURIComponent(wfWebhookMatch[1]);
        const wf = workflowStore.getWorkflowById(id);
        if (!wf) return sendJson(res, 404, { error: '工作流不存在' }), true;
        if (!wf.enabled) return sendJson(res, 403, { error: '工作流当前处于停用状态' }), true;
        const token = urlObj.searchParams.get('token') || req.headers['x-webhook-token'] || '';
        if (!wf.trigger?.webhookToken || token !== wf.trigger.webhookToken) {
          return sendJson(res, 401, { error: 'Webhook Token 校验失败' }), true;
        }
        const body = await readJsonBody(req);
        const result = await workflowEngine.executeWorkflow(wf, body || {}, bridge, {
          triggerType: 'webhook'
        });
        return sendJson(res, result.ok ? 200 : 500, result), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.message }), true;
      }
    }

    const wfRunsListMatch = pathname.match(/^\/api\/ai\/workflows\/([^/]+)\/runs$/);
    if (req.method === 'GET' && wfRunsListMatch) {
      const id = decodeURIComponent(wfRunsListMatch[1]);
      const limit = Number(urlObj.searchParams.get('limit')) || 20;
      return sendJson(res, 200, { runs: listWorkflowRuns(id, limit) }), true;
    }

    const wfIdMatch = pathname.match(/^\/api\/ai\/workflows\/([^/]+)$/);
    if (wfIdMatch) {
      const id = decodeURIComponent(wfIdMatch[1]);
      if (req.method === 'GET') {
        const wf = workflowStore.getWorkflowById(id);
        if (!wf) return sendJson(res, 404, { error: '工作流不存在' }), true;
        return sendJson(res, 200, { workflow: wf }), true;
      }
      if (req.method === 'PUT' || req.method === 'PATCH') {
        try {
          const body = await readJsonBody(req);
          const updated = workflowStore.updateWorkflow(id, body || {});
          if (!updated) return sendJson(res, 404, { error: '工作流不存在' }), true;
          bridge.writeAppLog('INFO', 'WORKFLOW', `更新工作流: ${updated.name}`, { workflowId: updated.id });
          return sendJson(res, 200, { ok: true, workflow: updated }), true;
        } catch (err) {
          return sendJson(res, 400, { error: err.message }), true;
        }
      }
      if (req.method === 'DELETE') {
        const ok = workflowStore.deleteWorkflow(id);
        if (!ok) return sendJson(res, 404, { error: '工作流不存在' }), true;
        bridge.writeAppLog('INFO', 'WORKFLOW', `删除工作流: ${id}`);
        return sendJson(res, 200, { ok: true }), true;
      }
    }

    // 3.0 领域子路由委托（本地 AI Gateway / 个人第二大脑 / 飞书 IM 网关）
    const extHandled = await handleExtendedAiRoute(req, res, pathname, urlObj);
    if (extHandled) return true;

    // 未匹配的 /api/ai/* 路径返回 false，交回 1.0 server.js 继续处理既有路由
    return false;
  };
}

module.exports = {
  createAiRouter
};
