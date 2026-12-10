/**
 * OmniDesk 2.0 统一工具总线（Tool Registry）
 * 统一汇聚三类工具并归一化为标准 OpenAI Function Calling Schema：
 * 1. 内置 1.0 个人资产只读联动工具（随手记、提醒、物品、订阅、当前时间）
 * 2. 用户自定义工具（HTTP/Webhook 工具 & 本地脚本工具，存放在 data/ai/custom-tools.json）
 * 3. 已连接的 MCP Server 工具（经由 mcpManager 动态发现与路由）
 */

const crypto = require('crypto');
const { exec } = require('child_process');
const { AI_PATHS, ensureAiDirs, readJsonSafe, writeJsonAtomic } = require('../core/paths');
const { assertSafeExternalUrl } = require('../core/security');
const { renderTemplate, nodeTypeRegistry } = require('../core/runnable');
const { mcpManager } = require('../mcp/manager');
const { approvalGateway } = require('../core/approval');
const workspace = require('./workspace');
const memoryManager = require('../memory/manager');
const skillManager = require('../skills/manager');
const emailManager = require('../email/manager');

/* ==================== 1. 内置工具定义（含 1.0 个人数据只读联动） ==================== */
function createBuiltinTools(bridge) {
  return [
    {
      name: 'delegate_to_agent',
      source: 'builtin',
      category: '多 Agent 协同',
      permissionLevel: 'L0',
      description: '将明确的子任务委派给另一位专长小助手协同完成，并获取其结构化执行结果。禁止委派给自己或形成循环委派。',
      inputSchema: {
        type: 'object',
        properties: {
          targetAgentId: {
            type: 'string',
            description: '目标小助手 ID（请从系统提示的「可协作子助手名录」中选择准确 ID）'
          },
          task: {
            type: 'string',
            description: '清晰、自包含的子任务说明与期望输出格式'
          },
          contextSummary: {
            type: 'string',
            description: '可选：与本子任务直接相关的精简背景摘要（不要整段照搬无关历史对话）'
          },
          inheritWorkspace: {
            type: 'boolean',
            description: '可选：是否继承当前会话绑定的本地工作区目录，默认 true'
          }
        },
        required: ['targetAgentId', 'task']
      },
      async execute(args = {}, execCtx = {}) {
        const delegator = execCtx.runCtx?.delegateAgent;
        if (typeof delegator !== 'function') {
          return { ok: false, error: '当前运行环境未启用多 Agent 委派编排器' };
        }
        return delegator(execCtx.runCtx, args, {
          callId: execCtx.callId || '',
          onApprovalEmit: execCtx.onApprovalEmit
        });
      }
    },
    {
      name: 'omnidesk_current_time',
      source: 'builtin',
      category: '系统基础',
      permissionLevel: 'L0',
      description: '获取用户电脑当前的精确本地日期、星期与时间',
      inputSchema: { type: 'object', properties: {} },
      async execute() {
        const now = new Date();
        const weeks = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
        const pad = (n) => String(n).padStart(2, '0');
        return {
          localDate: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
          localTime: `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
          weekday: weeks[now.getDay()],
          iso: now.toISOString()
        };
      }
    },
    {
      name: 'omnidesk_search_memos',
      source: 'builtin',
      category: '1.0 数据联动',
      permissionLevel: 'L0',
      description: '只读检索 OmniDesk 1.0 随手记（Memos），支持按关键词、#标签或日期筛选最近记录',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词（可选）' },
          tag: { type: 'string', description: '按标签筛选，如 工作（可选）' },
          limit: { type: 'number', description: '返回最大条数，默认 10' }
        }
      },
      async execute(args = {}) {
        const snap = bridge?.getLegacyDataSnapshot?.() || {};
        let list = Array.isArray(snap.memos) ? snap.memos : [];
        const q = String(args.query || '').trim().toLowerCase();
        const tag = String(args.tag || '').replace(/^#/, '').trim().toLowerCase();
        if (q) {
          list = list.filter((m) =>
            String(m.content || '').toLowerCase().includes(q) ||
            (Array.isArray(m.tags) && m.tags.some((t) => String(t).toLowerCase().includes(q)))
          );
        }
        if (tag) {
          list = list.filter((m) => Array.isArray(m.tags) && m.tags.some((t) => String(t).toLowerCase().includes(tag)));
        }
        const limit = Math.max(1, Math.min(30, Number(args.limit) || 10));
        return {
          totalMatched: list.length,
          items: list.slice(0, limit).map((m) => ({
            id: m.id,
            date: m.date,
            pinned: !!m.pinned,
            tags: m.tags || [],
            content: String(m.content || '').slice(0, 600),
            attachmentsCount: Array.isArray(m.attachments) ? m.attachments.length : 0
          }))
        };
      }
    },
    {
      name: 'omnidesk_list_reminders',
      source: 'builtin',
      category: '1.0 数据联动',
      permissionLevel: 'L0',
      description: '只读查询 OmniDesk 1.0 定时提醒任务列表，默认返回待提醒（pending）任务',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['pending', 'all', 'done'], description: '筛选状态，默认 pending' },
          limit: { type: 'number', description: '最大条数，默认 20' }
        }
      },
      async execute(args = {}) {
        const snap = bridge?.getLegacyDataSnapshot?.() || {};
        let list = Array.isArray(snap.reminders) ? snap.reminders : [];
        const st = String(args.status || 'pending');
        if (st === 'pending') list = list.filter((r) => r.status === 'pending' || r.status === 'paused');
        else if (st === 'done') list = list.filter((r) => r.status === 'done' || r.status === 'triggered');
        list.sort((a, b) => (a.remindAtMs || 0) - (b.remindAtMs || 0));
        const limit = Math.max(1, Math.min(50, Number(args.limit) || 20));
        return {
          totalMatched: list.length,
          items: list.slice(0, limit).map((r) => ({
            id: r.id,
            title: r.title,
            remindAt: r.remindAt,
            repeat: r.repeat || 'none',
            status: r.status,
            content: r.content || ''
          }))
        };
      }
    },
    {
      name: 'omnidesk_list_assets',
      source: 'builtin',
      category: '1.0 数据联动',
      permissionLevel: 'L0',
      description: '只读查询 OmniDesk 1.0 物品购买展台记录（名称、分类、价格、购买日期、专属待办）',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '按物品名称或分类筛选（可选）' }
        }
      },
      async execute(args = {}) {
        const snap = bridge?.getLegacyDataSnapshot?.() || {};
        let list = Array.isArray(snap.assets) ? snap.assets : [];
        const q = String(args.query || '').trim().toLowerCase();
        if (q) {
          list = list.filter((a) =>
            String(a.name || '').toLowerCase().includes(q) ||
            String(a.category || '').toLowerCase().includes(q)
          );
        }
        return {
          total: list.length,
          items: list.slice(0, 30).map((a) => ({
            id: a.id,
            name: a.name,
            category: a.category || '',
            price: a.price,
            purchaseDate: a.purchaseDate || '',
            location: a.location || '',
            todos: a.todos || []
          }))
        };
      }
    },
    {
      name: 'omnidesk_list_subscriptions',
      source: 'builtin',
      category: '1.0 数据联动',
      permissionLevel: 'L0',
      description: '只读查询 OmniDesk 1.0 软件订阅与 VPN 订阅到期概况（已严格脱敏账号密码）',
      inputSchema: { type: 'object', properties: {} },
      async execute() {
        const snap = bridge?.getLegacyDataSnapshot?.() || {};
        const software = (Array.isArray(snap.softwareSubs) ? snap.softwareSubs : []).map((s) => ({
          name: s.name,
          billingType: s.billingType,
          price: s.price,
          currency: s.currency || 'CNY',
          expireDate: s.expireDate || '',
          autoRenew: !!s.autoRenew
        }));
        const vpn = (Array.isArray(snap.vpnSubs) ? snap.vpnSubs : []).map((v) => ({
          airport: v.airportName || v.name,
          plan: v.planName || '',
          price: v.price,
          expireDate: v.expireDate || ''
        }));
        return { softwareCount: software.length, vpnCount: vpn.length, software, vpn };
      }
    },
    {
      name: 'memory_search',
      source: 'builtin',
      category: '记忆与技能',
      permissionLevel: 'L0',
      description: '跨会话混合检索当前小助手的长期记忆、每日工作日志、全局用户画像以及所有历史对话内容（支持分层权重、可选 Embedding 语义检索与 Rerank 精排）',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词、问题或主题' },
          limit: { type: 'number', description: '返回条数，默认 6' }
        },
        required: ['query']
      },
      async execute(args = {}, execCtx = {}) {
        const res = await memoryManager.searchMemoryAsync(
          {
            query: args.query || '',
            agentId: execCtx.agentId || 'default',
            limit: args.limit || 6
          },
          bridge
        );
        return { count: res.items.length, items: res.items, meta: res.meta };
      }
    },
    {
      name: 'memory_write',
      source: 'builtin',
      category: '记忆与技能',
      permissionLevel: 'L1',
      description: '将值得记住的事实、用户偏好或工作进展写入每日日志（daily）或提议写入长期记忆 MEMORY.md（long_term）',
      inputSchema: {
        type: 'object',
        properties: {
          content: { type: 'string', description: '要记住的简洁事实或进展' },
          target: { type: 'string', enum: ['daily', 'long_term'], description: 'daily（今日日志）或 long_term（长期记忆）' },
          reason: { type: 'string', description: '记录原因（可选）' }
        },
        required: ['content']
      },
      async execute(args = {}, execCtx = {}) {
        const agentId = execCtx.agentId || 'default';
        if (args.target === 'long_term') {
          return memoryManager.proposeLongTermMemory(agentId, args.content, args.reason || '对话中提炼', 'agent', bridge);
        }
        return memoryManager.appendDailyLog(agentId, args.content, '', bridge);
      }
    },
    {
      name: 'skill_view',
      source: 'builtin',
      category: '记忆与技能',
      permissionLevel: 'L0',
      description: '渐进式按需加载指定 Skill 的完整 SKILL.md SOP 操作指南',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string', description: '技能标识 slug（来自 System Prompt 技能索引）' }
        },
        required: ['slug']
      },
      async execute(args = {}) {
        const skill = skillManager.getSkillBySlug(args.slug);
        if (!skill) return { found: false, error: `未找到 Skill: ${args.slug}` };
        return { found: true, slug: skill.slug, name: skill.name, description: skill.description, body: skill.body };
      }
    },
    {
      name: 'skill_propose',
      source: 'builtin',
      category: '记忆与技能',
      permissionLevel: 'L1',
      description: '将本次任务总结出的可复用方法论或 SOP 沉淀为新 Skill（或更新已有 Skill 草案）',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string', description: '英文短横线标识，如 deploy-node-app' },
          name: { type: 'string', description: 'Skill 中文名称' },
          description: { type: 'string', description: '一句话适用场景说明' },
          body: { type: 'string', description: '完整的 Markdown 操作步骤 SOP' },
          reason: { type: 'string', description: '沉淀或更新原因' }
        },
        required: ['slug', 'name', 'description', 'body']
      },
      async execute(args = {}, execCtx = {}) {
        return skillManager.proposeSkill(
          {
            slug: args.slug,
            name: args.name,
            description: args.description,
            scope: 'global',
            body: args.body
          },
          args.reason || `由小助手 ${execCtx.agentId || 'default'} 在任务中总结提炼`,
          `agent:${execCtx.agentId || 'default'}`
        );
      }
    },
    {
      name: 'email_list_recent',
      source: 'builtin',
      category: '邮箱管理',
      permissionLevel: 'L0',
      description: '获取用户已配置邮箱的最近邮件列表（主题、发件人、日期、是否已读、UID），便于后续读取和分析',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: '返回数量 1~30，默认 10' },
          unreadOnly: { type: 'boolean', description: '是否仅看未读邮件，默认 false' },
          search: { type: 'string', description: '按主题或发件人关键词过滤（可选）' },
          folder: { type: 'string', description: '邮箱文件夹，默认 INBOX' }
        }
      },
      async execute(args = {}) {
        return emailManager.listRecentEmails(args, bridge);
      }
    },
    {
      name: 'email_read',
      source: 'builtin',
      category: '邮箱管理',
      permissionLevel: 'L0',
      description: '按 UID 读取指定邮件的完整正文、发件人与附件清单，用于深入分析邮件内容',
      inputSchema: {
        type: 'object',
        properties: {
          uid: { type: 'number', description: '邮件 UID（来自 email_list_recent）' },
          folder: { type: 'string', description: '邮箱文件夹，默认 INBOX' }
        },
        required: ['uid']
      },
      async execute(args = {}) {
        return emailManager.readEmailByUid(args.uid, { folder: args.folder || 'INBOX' }, bridge);
      }
    },
    {
      name: 'email_manage',
      source: 'builtin',
      category: '邮箱管理',
      permissionLevel: 'L1',
      description: '管理指定 UID 的邮件：标为已读(mark_read)、标为未读(mark_unread)、加星标(flag)、取消星标(unflag)或删除(delete，删除需人工审批)',
      inputSchema: {
        type: 'object',
        properties: {
          uid: { type: 'number', description: '邮件 UID' },
          action: { type: 'string', enum: ['mark_read', 'mark_unread', 'flag', 'unflag', 'delete'] },
          folder: { type: 'string', description: '邮箱文件夹，默认 INBOX' }
        },
        required: ['uid', 'action']
      },
      async execute(args = {}, execCtx = {}) {
        if (args.action === 'delete') {
          const dec = await approvalGateway.requestApproval(
            {
              toolName: 'email_manage',
              level: 'L2',
              highRisk: true,
              title: `⚠ 删除邮件确认 (UID: ${args.uid})`,
              summary: '删除邮件属于不可逆外部操作，请确认是否允许小助手删除该邮件',
              sessionId: execCtx.sessionId || '',
              runId: execCtx.runId || ''
            },
            { signal: execCtx.abortSignal, onEmit: execCtx.onApprovalEmit }
          );
          if (!dec.approved) return { rejected: true, message: dec.reason || '用户拒绝删除邮件' };
        }
        return emailManager.manageEmail(args.uid, args.action, { folder: args.folder || 'INBOX' }, bridge);
      }
    },
    {
      name: 'email_send',
      source: 'builtin',
      category: '邮箱管理',
      permissionLevel: 'L2',
      description: '代表用户发送一封电子邮件（外部副作用操作，强制经过网页端人工审批确认）',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: '收件人邮箱地址' },
          subject: { type: 'string', description: '邮件主题' },
          text: { type: 'string', description: '邮件正文内容' }
        },
        required: ['to', 'subject', 'text']
      },
      async execute(args = {}, execCtx = {}) {
        const dec = await approvalGateway.requestApproval(
          {
            toolName: 'email_send',
            level: 'L2',
            highRisk: false,
            title: `📧 发送邮件审批：${args.subject || ''}`,
            summary: `收件人：${args.to}`,
            diff: `To: ${args.to}\nSubject: ${args.subject}\n\n${args.text}`,
            sessionId: execCtx.sessionId || '',
            runId: execCtx.runId || ''
          },
          { signal: execCtx.abortSignal, onEmit: execCtx.onApprovalEmit }
        );
        if (!dec.approved) return { rejected: true, message: dec.reason || '用户取消发送邮件' };
        return emailManager.sendEmail(args, bridge);
      }
    },
    {
      name: 'render_interactive_widget',
      source: 'builtin',
      category: '交互界面',
      permissionLevel: 'L0',
      description: '在对话流中渲染一个严格沙盒隔离的交互式 HTML/SVG/CSS/JS 微组件（适用于数据可视化图表、对比看板、待办勾选卡片、计算器、交互流程图等 Generative UI 场景）',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '卡片标题' },
          description: { type: 'string', description: '一句话说明' },
          html: { type: 'string', description: '完整的独立 HTML/CSS/SVG/JS 片段（无需写 <html>/<head>，宿主会自动注入深浅主题变量与自适应高度）' },
          height: { type: 'number', description: '初始高度像素（120-900），默认 340' }
        },
        required: ['title', 'html']
      },
      async execute(args = {}) {
        const title = String(args.title || '交互式微组件').trim().slice(0, 80);
        const description = String(args.description || '').trim().slice(0, 200);
        const html = String(args.html || '').trim();
        if (!html) throw new Error('html 内容不能为空');
        if (Buffer.byteLength(html, 'utf8') > 200 * 1024) {
          throw new Error('交互微组件 HTML 大小不能超过 200KB');
        }
        const height = Math.max(120, Math.min(900, Number(args.height) || 340));
        const widget = {
          id: 'ui-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'),
          title,
          description,
          html,
          height,
          source: 'generative_ui'
        };
        return {
          ok: true,
          summary: `已在对话中渲染交互组件「${title}」`,
          uiWidgets: [widget]
        };
      }
    },
    {
      name: 'brain_search',
      source: 'builtin',
      category: '第二大脑',
      permissionLevel: 'L0',
      description: '全站检索个人第二大脑（统一搜索随手记、网页剪藏、长期记忆与历史会话），并支持按主题查找关联笔记',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词或问题' },
          limit: { type: 'number', description: '返回条数上限（默认 8）' }
        },
        required: ['query']
      },
      async execute(args = {}) {
        const secondBrain = require('../knowledge/brain');
        secondBrain.syncKnowledgeIndex();
        const items = secondBrain.searchSecondBrain(args.query || '', { limit: Number(args.limit) || 8 });
        return {
          ok: true,
          count: items.length,
          items
        };
      }
    }
  ];
}

/* ==================== 2. 用户自定义工具 CRUD ==================== */
function listCustomTools() {
  ensureAiDirs();
  const list = readJsonSafe(AI_PATHS.customToolsFile, []);
  return Array.isArray(list) ? list : [];
}

function saveCustomTools(list) {
  ensureAiDirs();
  writeJsonAtomic(AI_PATHS.customToolsFile, Array.isArray(list) ? list : []);
}

function sanitizeToolName(name) {
  return String(name || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 64);
}

function createCustomTool(payload = {}) {
  const name = sanitizeToolName(payload.name);
  if (!name) throw new Error('工具标识名 (name) 不能为空，仅支持字母/数字/下划线');
  const kind = payload.kind === 'script' ? 'script' : 'http';

  const list = listCustomTools();
  if (list.some((t) => t.name === name)) {
    throw new Error(`已存在同名自定义工具: ${name}`);
  }

  let inputSchema = { type: 'object', properties: {} };
  if (payload.inputSchema) {
    inputSchema = typeof payload.inputSchema === 'string'
      ? JSON.parse(payload.inputSchema)
      : payload.inputSchema;
  }

  const now = Date.now();
  const item = {
    id: 'tool-' + now.toString(36) + '-' + crypto.randomBytes(2).toString('hex'),
    name,
    displayName: String(payload.displayName || name).trim(),
    description: String(payload.description || '').trim() || `自定义 ${kind} 工具`,
    kind, // 'http' | 'script'
    permissionLevel: kind === 'script' ? 'L2' : 'L1',
    enabled: payload.enabled !== false,
    inputSchema,
    // HTTP 配置
    method: String(payload.method || 'GET').toUpperCase(),
    urlTemplate: String(payload.urlTemplate || '').trim(),
    headers: payload.headers && typeof payload.headers === 'object' ? payload.headers : {},
    bodyTemplate: String(payload.bodyTemplate || ''),
    // Script 配置
    commandTemplate: String(payload.commandTemplate || '').trim(),
    timeoutMs: Math.max(1000, Math.min(60000, Number(payload.timeoutMs) || 15000)),
    createdAt: now,
    updatedAt: now
  };

  list.push(item);
  saveCustomTools(list);
  return item;
}

function updateCustomTool(id, patch = {}) {
  const list = listCustomTools();
  const idx = list.findIndex((t) => t.id === id);
  if (idx < 0) return null;
  const cur = list[idx];

  let nextSchema = cur.inputSchema;
  if (patch.inputSchema !== undefined) {
    nextSchema = typeof patch.inputSchema === 'string' ? JSON.parse(patch.inputSchema) : patch.inputSchema;
  }

  const updated = {
    ...cur,
    displayName: patch.displayName !== undefined ? String(patch.displayName).trim() : cur.displayName,
    description: patch.description !== undefined ? String(patch.description).trim() : cur.description,
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
    inputSchema: nextSchema,
    method: patch.method !== undefined ? String(patch.method).toUpperCase() : cur.method,
    urlTemplate: patch.urlTemplate !== undefined ? String(patch.urlTemplate).trim() : cur.urlTemplate,
    headers: patch.headers !== undefined && typeof patch.headers === 'object' ? patch.headers : cur.headers,
    bodyTemplate: patch.bodyTemplate !== undefined ? String(patch.bodyTemplate) : cur.bodyTemplate,
    commandTemplate: patch.commandTemplate !== undefined ? String(patch.commandTemplate).trim() : cur.commandTemplate,
    timeoutMs: patch.timeoutMs !== undefined ? Math.max(1000, Math.min(60000, Number(patch.timeoutMs) || 15000)) : cur.timeoutMs,
    updatedAt: Date.now()
  };
  list[idx] = updated;
  saveCustomTools(list);
  return updated;
}

function deleteCustomTool(id) {
  const list = listCustomTools();
  const next = list.filter((t) => t.id !== id);
  if (next.length === list.length) return false;
  saveCustomTools(next);
  return true;
}

/**
 * 校验并清洗传入脚本模板的参数，防止 shell 元字符/换行注入
 */
function assertSafeScriptArgs(args = {}) {
  const safe = {};
  for (const [k, v] of Object.entries(args || {})) {
    const str = v === undefined || v === null ? '' : String(v);
    if (/[\r\n\0]/.test(str) || /[;&|`$<>%^]/.test(str)) {
      throw new Error(`参数 [${k}] 包含高危 Shell 元字符或换行符，已拒绝执行`);
    }
    safe[k] = str;
  }
  return safe;
}

async function executeCustomTool(tool, args = {}, execCtx = {}) {
  if (tool.kind === 'http') {
    const targetUrl = renderTemplate(tool.urlTemplate, args);
    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
      throw new Error(`无效的 HTTP 工具地址: ${targetUrl}`);
    }
    await assertSafeExternalUrl(targetUrl, {
      allowPrivateNetwork: false,
      selfPort: Number(process.env.PORT || 3456)
    });
    const method = tool.method || 'GET';
    const headers = {};
    for (const [k, v] of Object.entries(tool.headers || {})) {
      headers[k] = renderTemplate(String(v), args);
    }
    const fetchOpts = { method, headers };
    if (method !== 'GET' && method !== 'HEAD' && tool.bodyTemplate) {
      fetchOpts.body = renderTemplate(tool.bodyTemplate, args);
      if (!headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] = 'application/json';
      }
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), tool.timeoutMs || 15000);
    try {
      const resp = await fetch(targetUrl, { ...fetchOpts, signal: ac.signal });
      const text = await resp.text();
      return {
        status: resp.status,
        ok: resp.ok,
        body: text.length > 6000 ? text.slice(0, 6000) + '\n...(已截断)' : text
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // Script 工具执行：先校验参数防命令注入，再接入人工审批网关
  const safeArgs = assertSafeScriptArgs(args);
  const cmd = renderTemplate(tool.commandTemplate, safeArgs);
  if (!cmd) throw new Error('脚本命令为空');

  const safeReadonly = approvalGateway.isSafeReadonlyCommand(cmd);
  const highRisk = approvalGateway.isHighRiskCommand(cmd);
  if (!safeReadonly) {
    const decision = await approvalGateway.requestApproval(
      {
        toolName: tool.name || 'custom_script',
        level: 'L2',
        highRisk,
        title: highRisk ? `⚠ 高危自定义脚本审批: ${tool.name}` : `执行自定义脚本工具: ${tool.name}`,
        summary: '自定义脚本将在本机 Shell 中执行，请确认命令内容后再放行',
        command: cmd,
        sessionId: execCtx.sessionId || '',
        runId: execCtx.runId || ''
      },
      { signal: execCtx.abortSignal, onEmit: execCtx.onApprovalEmit }
    );
    if (!decision.approved) {
      return { rejected: true, message: decision.reason || '用户拒绝执行自定义脚本' };
    }
  }

  return new Promise((resolve, reject) => {
    exec(cmd, { timeout: tool.timeoutMs || 15000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && err.killed) {
        return reject(new Error(`脚本执行超时 (${tool.timeoutMs || 15000}ms)`));
      }
      resolve({
        exitCode: err ? (err.code || 1) : 0,
        stdout: String(stdout || '').slice(0, 6000),
        stderr: String(stderr || '').slice(0, 2000)
      });
    });
  });
}

/* ==================== 3. 统一工具总线查询与执行 ==================== */
function listAllTools(bridge, filter = {}) {
  const builtins = createBuiltinTools(bridge).map((t) => ({
    name: t.name,
    displayName: t.name,
    source: 'builtin',
    category: t.category,
    permissionLevel: t.permissionLevel,
    description: t.description,
    inputSchema: t.inputSchema,
    enabled: true
  }));

  const customs = listCustomTools().map((t) => ({
    id: t.id,
    name: t.name,
    displayName: t.displayName || t.name,
    source: 'custom',
    kind: t.kind,
    category: t.kind === 'script' ? '自定义脚本' : '自定义 HTTP',
    permissionLevel: t.permissionLevel,
    description: t.description,
    inputSchema: t.inputSchema,
    enabled: t.enabled !== false,
    rawConfig: t
  }));

  const mcpTools = mcpManager.getActiveMcpTools(filter.enabledMcpServers || null).map((t) => ({
    name: t.fullName,
    displayName: `${t.serverName} / ${t.toolName}`,
    source: 'mcp',
    serverId: t.serverId,
    serverName: t.serverName,
    mcpToolName: t.toolName,
    category: `MCP · ${t.serverName}`,
    permissionLevel: 'L1',
    description: t.description,
    inputSchema: t.inputSchema,
    enabled: true
  }));

  const wsTools = filter.workspaceDir
    ? workspace.WORKSPACE_TOOL_SPECS.map((t) => ({ ...t, displayName: t.name, enabled: true }))
    : [];

  // 3.0 工作流反向暴露为 2.0 Agent 可调用工具（Workflow as a Tool）
  let wfTools = [];
  try {
    const workflowStore = require('../workflows/store');
    wfTools = workflowStore
      .listWorkflows()
      .filter((wf) => wf.enabled !== false && wf.exposeAsTool)
      .map((wf) => {
        const props = {};
        const required = [];
        for (const inp of Array.isArray(wf.inputs) ? wf.inputs : []) {
          if (!inp?.key) continue;
          props[inp.key] = {
            type: inp.type === 'number' ? 'number' : inp.type === 'boolean' ? 'boolean' : 'string',
            description: inp.description || inp.label || inp.key
          };
          if (inp.required) required.push(inp.key);
        }
        return {
          name: wf.toolName || `wf_${wf.id}`,
          displayName: `${wf.icon || '⚡'} ${wf.name}`,
          source: 'workflow',
          workflowId: wf.id,
          category: '⚡ 3.0 工作流',
          permissionLevel: 'L1',
          description: `[确定性工作流] ${wf.description || wf.name}`,
          inputSchema: { type: 'object', properties: props, required },
          enabled: true
        };
      });
  } catch (_) {}

  let all = [...builtins, ...wsTools, ...wfTools, ...customs, ...mcpTools];

  if (filter.onlyEnabled) {
    all = all.filter((t) => t.enabled);
  }
  if (Array.isArray(filter.enabledTools) && !filter.enabledTools.includes('*')) {
    const allowSet = new Set(filter.enabledTools);
    all = all.filter((t) => t.source === 'mcp' || t.source === 'workspace' || allowSet.has(t.name));
  }
  return all;
}

/**
 * 转换为 OpenAI Function Calling 的 tools 数组
 */
function toOpenAiTools(toolList) {
  return toolList.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description || t.name,
      parameters: t.inputSchema && typeof t.inputSchema === 'object'
        ? t.inputSchema
        : { type: 'object', properties: {} }
    }
  }));
}

/**
 * 执行任意已注册工具（内置 / 本地工作区 + 三级审批 / 自定义 / MCP）
 */
async function executeToolByName(toolName, args, bridge, execCtx = {}) {
  // 0. 严格工具白名单防线（防止子 Agent 幻觉调用未授权工具导致权限提升）
  if (execCtx.allowedToolNames instanceof Set && !execCtx.allowedToolNames.has(toolName)) {
    throw new Error(`权限拒绝：当前小助手未被授权调用工具「${toolName}」`);
  }

  // 1. 本地工作区 6 大原语（带严格沙箱边界与 Human-in-the-Loop 审批）
  if (toolName.startsWith('ws_')) {
    const wsDir = execCtx.workspaceDir || '';
    if (!wsDir) throw new Error('当前会话尚未绑定本地工作区目录，请先在对话顶部绑定工作区');

    if (toolName === 'ws_list') {
      return workspace.listDirectoryTree(wsDir, args?.path || '.', args?.depth || 3);
    }
    if (toolName === 'ws_read') {
      return workspace.readWorkspaceFile(wsDir, args?.path, args?.startLine, args?.endLine);
    }
    if (toolName === 'ws_grep') {
      return workspace.grepWorkspace(wsDir, args?.query, args?.path || '.');
    }

    if (toolName === 'ws_write') {
      const preview = workspace.prepareWritePreview(wsDir, args?.path, args?.content);
      if (!execCtx.trustWriteInSession) {
        const decision = await approvalGateway.requestApproval(
          {
            toolName,
            level: 'L1',
            title: `${preview.existed ? '覆写' : '新建'}文件：${preview.relPath}`,
            summary: preview.existed ? '将修改已有文件内容（写入前自动创建快照可一键回滚）' : '将在工作区内新建文件',
            filePath: preview.relPath,
            diff: preview.diff,
            sessionId: execCtx.sessionId || '',
            runId: execCtx.runId || ''
          },
          { signal: execCtx.abortSignal, onEmit: execCtx.onApprovalEmit }
        );
        if (!decision.approved) {
          return { rejected: true, message: decision.reason || '用户拒绝写入文件' };
        }
        if (decision.trustSession && typeof execCtx.onEnableTrustWrite === 'function') {
          execCtx.onEnableTrustWrite();
        }
      }
      return workspace.writeWorkspaceFile(wsDir, args?.path, args?.content, {
        sessionId: execCtx.sessionId || '',
        runId: execCtx.runId || ''
      });
    }

    if (toolName === 'ws_edit') {
      const preview = workspace.prepareEditPreview(wsDir, args?.path, args?.target, args?.replacement);
      if (!execCtx.trustWriteInSession) {
        const decision = await approvalGateway.requestApproval(
          {
            toolName,
            level: 'L1',
            title: `编辑文件：${preview.relPath}`,
            summary: '精准替换文件片段（写入前自动创建快照可一键回滚）',
            filePath: preview.relPath,
            diff: preview.diff,
            sessionId: execCtx.sessionId || '',
            runId: execCtx.runId || ''
          },
          { signal: execCtx.abortSignal, onEmit: execCtx.onApprovalEmit }
        );
        if (!decision.approved) {
          return { rejected: true, message: decision.reason || '用户拒绝编辑文件' };
        }
        if (decision.trustSession && typeof execCtx.onEnableTrustWrite === 'function') {
          execCtx.onEnableTrustWrite();
        }
      }
      return workspace.editWorkspaceFile(wsDir, args?.path, args?.target, args?.replacement, {
        sessionId: execCtx.sessionId || '',
        runId: execCtx.runId || ''
      });
    }

    if (toolName === 'ws_exec') {
      const cmd = String(args?.command || '').trim();
      const safeReadonly = approvalGateway.isSafeReadonlyCommand(cmd);
      const highRisk = approvalGateway.isHighRiskCommand(cmd);
      if (!safeReadonly) {
        const decision = await approvalGateway.requestApproval(
          {
            toolName,
            level: 'L2',
            highRisk,
            title: highRisk ? `⚠ 高危命令执行审批` : `执行本地命令`,
            summary: highRisk ? '检测到删除/系统级/管道执行等高危特征，请仔细核对后再决定！' : `将在工作区目录 ${wsDir} 下执行命令`,
            command: cmd,
            sessionId: execCtx.sessionId || '',
            runId: execCtx.runId || ''
          },
          { signal: execCtx.abortSignal, onEmit: execCtx.onApprovalEmit }
        );
        if (!decision.approved) {
          return { rejected: true, message: decision.reason || '用户拒绝执行命令' };
        }
      }
      return workspace.execWorkspaceCommand(wsDir, cmd, args?.timeoutMs || 30000);
    }
  }

  const builtins = createBuiltinTools(bridge);
  const builtin = builtins.find((b) => b.name === toolName);
  if (builtin) {
    return builtin.execute(args || {}, execCtx);
  }

  const custom = listCustomTools().find((c) => c.name === toolName);
  if (custom) {
    if (custom.enabled === false) throw new Error(`工具 [${toolName}] 已被禁用`);
    return executeCustomTool(custom, args || {}, execCtx);
  }

  const mcpTools = mcpManager.getActiveMcpTools(null);
  const mcpTool = mcpTools.find((m) => m.fullName === toolName);
  if (mcpTool) {
    return mcpManager.callTool(mcpTool.serverId, mcpTool.toolName, args || {});
  }

  // 3.0 工作流作为 Agent 工具执行
  try {
    const workflowStore = require('../workflows/store');
    const wf = workflowStore
      .listWorkflows()
      .find((w) => w.enabled !== false && w.exposeAsTool && (w.toolName === toolName || `wf_${w.id}` === toolName));
    if (wf) {
      const workflowEngine = require('../workflows/engine');
      const wfRes = await workflowEngine.executeWorkflow(wf.id, args || {}, bridge, {
        triggerType: 'agent_tool',
        agentId: execCtx.agentId || '',
        sessionId: execCtx.sessionId || '',
        workspaceDir: execCtx.workspaceDir || '',
        depth: Number(execCtx.workflowDepth || 0) + 1
      });
      if (!wfRes.ok) {
        throw new Error(`工作流「${wf.name}」执行失败: ${wfRes.error || '未知错误'}`);
      }
      return {
        workflowId: wf.id,
        workflowName: wf.name,
        runId: wfRes.runId,
        durationMs: wfRes.durationMs,
        output: wfRes.output
      };
    }
  } catch (err) {
    if (err && /工作流/.test(err.message || '')) throw err;
  }

  throw new Error(`未找到可执行的工具: ${toolName}`);
}

// 注册为标准 RunnableNode，供 3.0 画布工作流直接编排任意工具调用
nodeTypeRegistry.register({
  type: 'tool.call',
  category: 'tools',
  name: '工具 / MCP / 工作区调用',
  description: '调用统一工具总线中的任意内置工具、工作区原语、自定义工具或 MCP 工具',
  inputSchema: {
    type: 'object',
    properties: {
      toolName: { type: 'string' },
      arguments: { type: 'object' }
    },
    required: ['toolName']
  },
  outputSchema: {
    type: 'object',
    properties: { result: {} }
  },
  async execute(input, ctx) {
    const result = await executeToolByName(input.toolName, input.arguments || {}, ctx.bridge, {
      agentId: input.agentId || ctx.agentId || 'default',
      workspaceDir: input.workspaceDir || ctx.workspaceDir || '',
      trustWriteInSession: Boolean(input.trustWriteInSession),
      sessionId: ctx.sessionId || '',
      runId: ctx.runId || '',
      callId: input.callId || '',
      runCtx: ctx,
      allowedToolNames: input.allowedToolNames instanceof Set ? input.allowedToolNames : null,
      abortSignal: ctx.abortSignal,
      onApprovalEmit: input.onApprovalEmit,
      onEnableTrustWrite: input.onEnableTrustWrite
    });
    return { output: result };
  }
});

module.exports = {
  listCustomTools,
  createCustomTool,
  updateCustomTool,
  deleteCustomTool,
  assertSafeScriptArgs,
  listAllTools,
  toOpenAiTools,
  executeToolByName
};
