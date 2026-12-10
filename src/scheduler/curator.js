/**
 * OmniDesk 2.0 后台反思 Curator & Heartbeat 主动沟通引擎
 * 融合 OpenClaw Heartbeat 与 Hermes Agent Closed Learning Loop：
 * - 定期或手动唤醒小助手，复盘近期对话与 1.0 个人动态；
 * - 自动提炼长期记忆草案、沉淀可复用 Skill 草案、并在合适时机主动发起沟通（严守免打扰时段与每日上限）。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AI_PATHS, readJsonSafe, writeJsonAtomic } = require('../core/paths');
const { readAiSettings, resolveModelSlot } = require('../core/ai-settings');
const { RunContext } = require('../core/runnable');
const { laneQueue } = require('../core/lane-queue');
const agentStore = require('../agent/store');
const sessionStore = require('../sessions/store');
const memoryManager = require('../memory/manager');
const skillManager = require('../skills/manager');
const llmClient = require('../llm/client');
const notifier = require('./notifier');

let schedulerTimer = null;
let lastHeartbeatRunAt = 0;

function getCuratorStateFile(agentId) {
  const safe = String(agentId || 'default').replace(/[^a-zA-Z0-9_-]/g, '') || 'default';
  return path.join(AI_PATHS.agentsDir, safe, 'curator-state.json');
}

function readCuratorState(agentId) {
  const raw = readJsonSafe(getCuratorStateFile(agentId), null);
  return raw && typeof raw === 'object'
    ? { lastReflectedAt: Number(raw.lastReflectedAt) || 0, lastContextHash: String(raw.lastContextHash || '') }
    : { lastReflectedAt: 0, lastContextHash: '' };
}

function writeCuratorState(agentId, patch = {}) {
  const cur = readCuratorState(agentId);
  writeJsonAtomic(getCuratorStateFile(agentId), {
    ...cur,
    ...patch,
    updatedAt: Date.now()
  });
}

function parseHhmmToMinutes(str, fallbackMin) {
  const m = String(str || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallbackMin;
  return Number(m[1]) * 60 + Number(m[2]);
}

/**
 * 判断当前是否处于免打扰时段（支持跨午夜如 23:00 ~ 08:30）
 */
function isInQuietHours(startStr = '23:00', endStr = '08:30') {
  const now = new Date();
  const curMin = now.getHours() * 60 + now.getMinutes();
  const s = parseHhmmToMinutes(startStr, 23 * 60);
  const e = parseHhmmToMinutes(endStr, 8 * 60 + 30);
  if (s === e) return false;
  if (s < e) return curMin >= s && curMin < e;
  return curMin >= s || curMin < e;
}

function readAgentHeartbeatMd(agentId) {
  const safe = String(agentId || 'default').replace(/[^a-zA-Z0-9_-]/g, '') || 'default';
  const file = path.join(AI_PATHS.agentsDir, safe, 'HEARTBEAT.md');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

function writeAgentHeartbeatMd(agentId, content) {
  const safe = String(agentId || 'default').replace(/[^a-zA-Z0-9_-]/g, '') || 'default';
  const dir = path.join(AI_PATHS.agentsDir, safe);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'HEARTBEAT.md'), String(content || ''), 'utf8');
  return { ok: true };
}

function extractJsonFromText(raw) {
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
 * 执行单次小助手后台反思与主动沟通评估（经由 Lane Queue 串行防竞态）
 */
async function runReflectionForAgent(agentId, bridge, options = {}) {
  const aid = String(agentId || 'default');
  const manual = Boolean(options.manual);

  return laneQueue.enqueue(`agent:${aid}`, async () => {
    const agent = agentStore.getAgentById(aid);
    if (!agent) throw new Error(`小助手不存在: ${aid}`);

    const settings = readAiSettings();
    const hb = settings.heartbeat || {};

    // 非手动触发时检查免打扰时段与每日上限
    const quietNow = !manual && isInQuietHours(hb.quietHoursStart, hb.quietHoursEnd);
    const quotaReached = !manual && notifier.countTodayProactive() >= (Number(hb.maxProactivePerDay) || 5);

    // 优先使用 utility 后台轻量模型槽位（未配置则自动回退到 chat 槽位）
    const resolved = resolveModelSlot('utility', agent.modelSlots || {}, bridge, { includeSecrets: true });
    let model = resolved.model;
    if (!model) {
      const all = bridge.getModels({ includeSecrets: true });
      model = all.find((m) => (m.modelTypes || [m.modelType]).includes('chat')) || all[0] || null;
    }

    if (!model) {
      return { skipped: true, reason: '未配置可用的对话或后台轻量模型' };
    }
    if (!model.isDemo && bridge.isVaultEnabled?.() && !bridge.isVaultUnlocked?.() && !(bridge.getRuntimeCacheStatus?.().ready)) {
      return { skipped: true, reason: '加密金库未解锁且无内存托管凭证，后台反思已安全跳过' };
    }

    const curatorState = readCuratorState(agent.id);
    const watermarkTs = manual ? 0 : curatorState.lastReflectedAt;
    const intervalMs = Math.max(5, Number(hb.intervalMinutes) || 30) * 60 * 1000;
    // 持久化冷却保护：防止服务重启后内存 lastHeartbeatRunAt 归零导致短时间内重复反思
    if (!manual && watermarkTs > 0 && Date.now() - watermarkTs < intervalMs) {
      return { skipped: true, reason: '距离上次后台反思尚未到达设定间隔（重启冷却保护）' };
    }

    // 增量采集对话片段：非手动触发时严格只读取上次反思水位线（lastReflectedAt）之后的新消息，已检查过的历史对话永不重复扫描
    const recentSessions = sessionStore.listSessions({ agentId: agent.id }).slice(0, 5);
    const convSnippets = [];
    for (const s of recentSessions) {
      if (watermarkTs > 0 && Number(s.updatedAt || 0) <= watermarkTs) continue;
      const detail = sessionStore.getSessionDetail(s.id);
      if (!detail || !detail.activePath.length) continue;
      const freshMsgs = watermarkTs > 0
        ? detail.activePath.filter((m) => Number(m.createdAt || m.timestamp || 0) > watermarkTs)
        : detail.activePath.slice(-8);
      if (!freshMsgs.length) continue;
      const lines = freshMsgs.slice(-10).map((m) => `${m.role === 'user' ? '用户' : '助手'}: ${String(m.content || '').slice(0, 260)}`);
      convSnippets.push(`【会话：${s.title}】\n${lines.join('\n')}`);
    }

    // 采集 1.0 个人数据摘要（近期随手记与待提醒）
    const legacy = bridge.getLegacyDataSnapshot ? bridge.getLegacyDataSnapshot() : {};
    const pendingRems = (legacy.reminders || [])
      .filter((r) => r.status === 'pending')
      .slice(0, 8)
      .map((r) => `- ${r.remindAt} ${r.title}`);
    const recentMemos = (legacy.memos || [])
      .filter((m) => watermarkTs === 0 || Number(m.updatedAt || m.createdAt || 0) > watermarkTs)
      .slice(0, 5)
      .map((m) => `- [${m.date}] ${String(m.content || '').slice(0, 120)}`);

    const heartbeatMd = readAgentHeartbeatMd(agent.id);
    const longTermMd = memoryManager.readLongTermMemory(agent.id).slice(0, 1800);

    // 持久化增量指纹 + 水位线双防空转：若无新增对话/随手记且待办指纹未变，直接静默跳过（重启服务后依然生效）
    const contextDigest = crypto
      .createHash('sha256')
      .update(JSON.stringify({ convSnippets, pendingRems, recentMemos }))
      .digest('hex');
    if (!manual && ((watermarkTs > 0 && convSnippets.length === 0 && recentMemos.length === 0 && curatorState.lastContextHash === contextDigest) || curatorState.lastContextHash === contextDigest)) {
      return { skipped: true, reason: '上次反思后无新增对话或随手记，已跳过防重复（零 Token 消耗）' };
    }

    // 读取已有待审核记忆草案、用户已明确丢弃的黑名单记忆与全部 Skill 清单，注入上下文从源头防止重复生成
    const existingDrafts = memoryManager
      .listMemoryDrafts(agent.id)
      .slice(0, 20)
      .map((d) => `- ${String(d.content || '').slice(0, 140)}`);
    const rejectedMemories = memoryManager
      .listRejectedMemoryDrafts(agent.id)
      .slice(0, 15)
      .map((r) => `- ${String(r.content || '').slice(0, 120)}`);
    const existingSkills = skillManager
      .listSkills({ includeDrafts: true })
      .slice(0, 40)
      .map((s) => `- [${s.status === 'active' ? '已生效' : '待审核'}] ${s.slug} (${s.name}): ${String(s.description || '').slice(0, 80)}`);
    const recentProactives = notifier
      .listInbox()
      .filter((x) => x.kind === 'proactive' && Date.now() - Number(x.createdAt || 0) <= 48 * 60 * 60 * 1000)
      .slice(0, 12)
      .map((x) => `- [${new Date(x.createdAt).toLocaleString('zh-CN')}] ${x.title}：${String(x.content || '').slice(0, 100)}`);

    const ctx = new RunContext({
      triggerType: 'heartbeat',
      agentId: agent.id,
      agentModelSlots: agent.modelSlots || {},
      bridge
    });
    ctx.start(`后台反思 (${agent.name})`, { manual, sessionsCount: recentSessions.length });

    try {
      let parsed = null;

      if (model.isDemo) {
        // 演示模型返回结构化示例反思，方便零 API 费用直接体验 Phase 5 完整闭环
        parsed = {
          dailyLogNote: `完成一次后台复盘，扫描了 ${recentSessions.length} 个近期会话与 ${pendingRems.length} 条待触发提醒。`,
          memoryDraft: convSnippets.length ? '用户正在持续打磨 OmniDesk 2.0 个人 AI 工作站，注重工程落地与隐私安全。' : '',
          skillDraft: null,
          proactiveMessage: {
            shouldNotify: manual || pendingRems.length > 0,
            title: pendingRems.length > 0 ? `有 ${pendingRems.length} 条待触发日程提醒` : '定期复盘问候',
            content: pendingRems.length > 0
              ? `我刚复盘了你近期的记录，目前有 ${pendingRems.length} 条待触发提醒（最近一条：${pendingRems[0]}）。需要我帮你按优先级梳理一下本周安排吗？`
              : '我刚回顾了你近期的对话记录，一切运转井然有序！如果接下来有新的项目计划或目标，随时告诉我。',
            suggestedActions: pendingRems.length > 0
              ? [
                  { label: '▶ 按优先级排本周计划', prompt: '好的，请帮我按优先级梳理这几条待触发提醒，给出本周执行顺序。' },
                  { label: '✏️ 先补充我的空闲时间', prompt: '我想先告诉你我这周的空闲时段，再一起安排这些提醒。' }
                ]
              : [
                  { label: '📋 梳理本周重点目标', prompt: '帮我一起梳理一下我本周最值得推进的 3 件重点事项。' }
                ]
          }
        };
      } else {
        const sysPrompt = `你是小助手「${agent.name}」的后台反思与主动关怀引擎（Curator）。
请基于以下上下文进行冷静、克制的反思，并**严格只输出一个 JSON 对象**（不要输出多余文字）：
{
  "dailyLogNote": "一句话总结本次复盘发现（无新发现则留空字符串）",
  "memoryDraft": "从近期对话中提炼出的、值得长期记住的【全新】事实或用户偏好；若已有 MEMORY.md 或待审核记忆草案中已包含相同或相近主题，必须严格返回空字符串 \"\"，严禁换个说法重复提炼！",
  "skillDraft": null 或 { "slug": "英文短横线标识", "name": "中文名称", "description": "一句话场景", "body": "Markdown SOP步骤" }（【极度克制】仅当沉淀出全新、通用、可复用的跨任务 SOP 时才输出；若已有 Skill 清单（含待审核草案）中已覆盖类似主题，必须严格返回 null，严禁换个 slug 重复生成！）,
  "proactiveMessage": {
    "shouldNotify": true或false（只有在有明确价值、重要待跟进事项、临期提醒或值得主动提醒用户的关怀时才设为 true；若「最近 48 小时已发送过的主动提醒」中已经提醒过同一事项且无全新变化，必须严格设为 false，严禁换个标题重复提醒！）,
    "title": "简短标题（不超过20字）",
    "content": "自然真诚、简洁具体的主动开场白（不超过180字）",
    "suggestedActions": [
      { "label": "简短按钮文案（不超过12字，如：拆解每月复习重点）", "prompt": "用户点击该按钮后发给你的具体执行指令" }
    ]（2~3 条贴合本条提醒的可直接执行下一步建议；第一条应为直接落实你提议的主动作）
  }
}`;

        const userText = [
          `当前时间：${new Date().toLocaleString('zh-CN')}`,
          `=== HEARTBEAT.md 规则 ===\n${heartbeatMd.slice(0, 1000)}`,
          `=== 已有长期记忆 (MEMORY.md) ===\n${longTermMd}`,
          `=== 已有待审核记忆草案（严禁重复提炼以下内容） ===\n${existingDrafts.join('\n') || '（无）'}`,
          `=== 用户已明确丢弃/拒绝的记忆（绝对不要再次生成类似内容） ===\n${rejectedMemories.join('\n') || '（无）'}`,
          `=== 已有 Skill 技能库与草案（严禁重复生成以下同类技能） ===\n${existingSkills.join('\n') || '（无）'}`,
          `=== 最近 48 小时已发送过的主动提醒（严禁对同一事项换个标题重复提醒） ===\n${recentProactives.join('\n') || '（无）'}`,
          `=== 近期对话 ===\n${convSnippets.join('\n\n') || '（暂无近期对话）'}`,
          `=== 1.0 待触发提醒 ===\n${pendingRems.join('\n') || '（无）'}`,
          `=== 1.0 近期随手记 ===\n${recentMemos.join('\n') || '（无）'}`
        ].join('\n\n');

        const res = await llmClient.chatStream(
          model,
          {
            messages: [{ role: 'user', content: userText }],
            systemPrompt: sysPrompt,
            temperature: 0.3,
            maxTokens: 1600,
            enableThinking: false
          },
          bridge
        );
        parsed = extractJsonFromText(res.content);
      }

      const actionsTaken = {
        dailyLogged: false,
        memoryDraftCreated: false,
        skillDraftCreated: false,
        proactiveSent: false,
        inboxItem: null
      };

      if (parsed && typeof parsed === 'object') {
        if (parsed.dailyLogNote && String(parsed.dailyLogNote).trim()) {
          memoryManager.appendDailyLog(agent.id, `[反思] ${String(parsed.dailyLogNote).trim()}`);
          actionsTaken.dailyLogged = true;
        }
        if (parsed.memoryDraft && String(parsed.memoryDraft).trim()) {
          const mRes = memoryManager.proposeLongTermMemory(agent.id, String(parsed.memoryDraft).trim(), '后台 Curator 反思提炼', 'curator');
          actionsTaken.memoryDraftCreated = !mRes?.skipped;
        }
        if (parsed.skillDraft && parsed.skillDraft.slug && parsed.skillDraft.body) {
          const sRes = skillManager.proposeSkill(parsed.skillDraft, '后台 Curator 经验自动沉淀', 'curator');
          actionsTaken.skillDraftCreated = !sRes?.skipped;
        }
        if (parsed.proactiveMessage?.shouldNotify && parsed.proactiveMessage.content && !quietNow && !quotaReached) {
          const item = notifier.pushInboxMessage({
            agentId: agent.id,
            agentName: agent.name,
            agentAvatar: agent.avatar || '✨',
            kind: 'proactive',
            title: parsed.proactiveMessage.title || '小助手主动找你沟通',
            content: parsed.proactiveMessage.content,
            suggestedActions: parsed.proactiveMessage.suggestedActions
          });
          if (item && !item.skipped) {
            actionsTaken.proactiveSent = true;
            actionsTaken.inboxItem = item;
          }
        }
      }

      writeCuratorState(agent.id, { lastReflectedAt: Date.now(), lastContextHash: contextDigest });
      ctx.finish(actionsTaken);
      bridge.writeAppLog?.('INFO', 'AI_CURATOR', `小助手后台反思完成: ${agent.name}`, actionsTaken);
      return { ok: true, runId: ctx.runId, agentId: agent.id, actionsTaken };
    } catch (err) {
      ctx.fail(err);
      bridge.writeAppLog?.('ERROR', 'AI_CURATOR', `后台反思失败 (${agent.name}): ${err.message}`);
      throw err;
    }
  });
}

/**
 * 启动后台心跳定时器（每 60 秒检查一次配置间隔，不阻塞进程退出）
 */
function startHeartbeatScheduler(bridge) {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(async () => {
    try {
      const settings = readAiSettings();
      const hb = settings.heartbeat || {};
      if (!hb.enabled) return;
      const intervalMs = Math.max(5, Number(hb.intervalMinutes) || 30) * 60 * 1000;
      if (Date.now() - lastHeartbeatRunAt < intervalMs) return;
      lastHeartbeatRunAt = Date.now();

      const agents = agentStore.listAgents();
      for (const ag of agents) {
        await runReflectionForAgent(ag.id, bridge, { manual: false }).catch(() => {});
      }
    } catch (_) {}
  }, 60 * 1000);
  if (schedulerTimer.unref) schedulerTimer.unref();
}

function stopHeartbeatScheduler() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

function getSchedulerStatus() {
  const settings = readAiSettings();
  const hb = settings.heartbeat || {};
  return {
    enabled: Boolean(hb.enabled),
    intervalMinutes: Number(hb.intervalMinutes) || 30,
    quietHoursStart: hb.quietHoursStart || '23:00',
    quietHoursEnd: hb.quietHoursEnd || '08:30',
    inQuietHours: isInQuietHours(hb.quietHoursStart, hb.quietHoursEnd),
    todayProactiveCount: notifier.countTodayProactive(),
    maxProactivePerDay: Number(hb.maxProactivePerDay) || 5,
    lastHeartbeatRunAt,
    laneQueue: laneQueue.getStats()
  };
}

module.exports = {
  isInQuietHours,
  readAgentHeartbeatMd,
  writeAgentHeartbeatMd,
  runReflectionForAgent,
  startHeartbeatScheduler,
  stopHeartbeatScheduler,
  getSchedulerStatus
};
