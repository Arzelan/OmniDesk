/**
 * OmniDesk 2.0 JSONL 分支会话历史引擎（借鉴 Pi Agent 树状会话设计）
 * - 元数据索引存放在 data/ai/sessions/index.json
 * - 每个会话的消息节点以追加式 JSONL 存放在 data/ai/sessions/<sessionId>.jsonl
 * - 天然支持任意节点编辑重发/重新生成分叉，不丢失任何历史探索轨迹
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AI_PATHS, ensureAiDirs, readJsonSafe, writeJsonAtomic } = require('../core/paths');
const memoryManager = require('../memory/manager');

const INDEX_FILE = path.join(AI_PATHS.sessionsDir, 'index.json');

function sessionFilePath(sessionId) {
  const safeId = String(sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) throw new Error('无效的 sessionId');
  return path.join(AI_PATHS.sessionsDir, `${safeId}.jsonl`);
}

function readIndex() {
  ensureAiDirs();
  const list = readJsonSafe(INDEX_FILE, []);
  return Array.isArray(list) ? list : [];
}

function writeIndex(list) {
  ensureAiDirs();
  writeJsonAtomic(INDEX_FILE, Array.isArray(list) ? list : []);
}

function listSessions({ agentId = '', search = '' } = {}) {
  let list = readIndex();
  if (agentId) {
    list = list.filter((s) => s.agentId === agentId);
  }
  if (search) {
    const q = search.toLowerCase();
    const contentHitIds = new Set(memoryManager.searchSessionIdsByContent(search, 80));
    list = list.filter((s) => String(s.title || '').toLowerCase().includes(q) || contentHitIds.has(s.id));
  }
  return list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function getSessionMeta(sessionId) {
  return readIndex().find((s) => s.id === sessionId) || null;
}

function normalizeSessionAgentId(val) {
  if (typeof val !== 'string') return 'default';
  const s = val.trim();
  if (!s || s === '[object Object]' || s === 'objectObject') return 'default';
  return s;
}

function createSession(options = {}) {
  ensureAiDirs();
  const now = Date.now();
  const id = 'sess-' + now.toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const meta = {
    id,
    title: String(options.title || '新对话').trim() || '新对话',
    agentId: normalizeSessionAgentId(options.agentId),
    modelId: String(options.modelId || '').trim(),
    workspaceDir: String(options.workspaceDir || '').trim(),
    trustWriteInSession: Boolean(options.trustWriteInSession),
    systemPrompt: String(options.systemPrompt || ''),
    activeLeafId: '',
    messageCount: 0,
    createdAt: now,
    updatedAt: now
  };
  const list = readIndex();
  list.unshift(meta);
  writeIndex(list);
  // 创建空 JSONL 文件
  fs.writeFileSync(sessionFilePath(id), '', 'utf8');
  return meta;
}

function updateSessionMeta(sessionId, patch = {}) {
  const list = readIndex();
  const idx = list.findIndex((s) => s.id === sessionId);
  if (idx < 0) return null;
  const cur = list[idx];
  const next = {
    ...cur,
    title: patch.title !== undefined ? (String(patch.title).trim() || cur.title) : cur.title,
    agentId: patch.agentId !== undefined ? normalizeSessionAgentId(patch.agentId) : normalizeSessionAgentId(cur.agentId),
    modelId: patch.modelId !== undefined ? String(patch.modelId) : cur.modelId,
    workspaceDir: patch.workspaceDir !== undefined ? String(patch.workspaceDir).trim() : (cur.workspaceDir || ''),
    trustWriteInSession: patch.trustWriteInSession !== undefined ? Boolean(patch.trustWriteInSession) : Boolean(cur.trustWriteInSession),
    systemPrompt: patch.systemPrompt !== undefined ? String(patch.systemPrompt) : cur.systemPrompt,
    activeLeafId: patch.activeLeafId !== undefined ? String(patch.activeLeafId) : cur.activeLeafId,
    messageCount: patch.messageCount !== undefined ? Number(patch.messageCount) : cur.messageCount,
    updatedAt: Date.now()
  };
  list[idx] = next;
  writeIndex(list);
  return next;
}

function deleteSession(sessionId) {
  const list = readIndex();
  const next = list.filter((s) => s.id !== sessionId);
  if (next.length === list.length) return false;
  writeIndex(next);
  try {
    const fp = sessionFilePath(sessionId);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
  } catch (_) {}
  try {
    memoryManager.removeSessionMemoryDocs(sessionId);
  } catch (_) {}
  return true;
}

/**
 * 读取指定会话的全部 JSONL 节点
 */
function readAllNodes(sessionId) {
  const fp = sessionFilePath(sessionId);
  if (!fs.existsSync(fp)) return [];
  const raw = fs.readFileSync(fp, 'utf8');
  const nodes = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      nodes.push(JSON.parse(trimmed));
    } catch (_) {}
  }
  return nodes;
}

/**
 * 追加一条消息节点至 JSONL 并推进当前活跃叶子节点
 */
function appendMessage(sessionId, msg, bridge = null) {
  const meta = getSessionMeta(sessionId);
  if (!meta) throw new Error('会话不存在');

  const nodeId = msg.id || ('msg-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'));
  const parentId = msg.parentId !== undefined ? String(msg.parentId || '') : (meta.activeLeafId || '');
  const node = {
    id: nodeId,
    parentId,
    role: msg.role || 'user',
    content: typeof msg.content === 'string' ? msg.content : String(msg.content || ''),
    reasoning: typeof msg.reasoning === 'string' ? msg.reasoning : '',
    assets: Array.isArray(msg.assets) ? msg.assets : [],
    modelId: msg.modelId || '',
    modelName: msg.modelName || '',
    usage: msg.usage || null,
    runId: msg.runId || '',
    meta: msg.meta || null,
    createdAt: Date.now()
  };

  fs.appendFileSync(sessionFilePath(sessionId), JSON.stringify(node) + '\n', 'utf8');

  // 如果这是首条用户消息且标题仍为默认「新对话」，自动截取前 24 字作为标题
  const patch = {
    activeLeafId: nodeId,
    messageCount: (meta.messageCount || 0) + 1
  };
  let nextTitle = meta.title || '新对话';
  if (node.role === 'user' && (meta.title === '新对话' || !meta.title) && node.content.trim()) {
    const cleanTitle = node.content.replace(/\s+/g, ' ').trim();
    nextTitle = cleanTitle.length > 24 ? cleanTitle.slice(0, 24) + '…' : cleanTitle;
    patch.title = nextTitle;
  }
  updateSessionMeta(sessionId, patch);

  // 实时同步历史对话消息至 SQLite FTS5（若启用了语义检索且已配 Embedding 则后台异步向量化）
  try {
    memoryManager.indexSessionMessage(
      {
        sessionId,
        agentId: meta.agentId || 'default',
        sessionTitle: nextTitle,
        nodeId: node.id,
        role: node.role,
        content: node.content,
        createdAt: node.createdAt
      },
      bridge
    );
  } catch (_) {}
  return node;
}

/**
 * 构建会话树、当前激活路径（activePath）及各节点同级分支信息
 */
function getSessionDetail(sessionId) {
  const meta = getSessionMeta(sessionId);
  if (!meta) return null;

  const nodes = readAllNodes(sessionId);
  const byId = new Map();
  const childrenByParent = new Map();

  for (const n of nodes) {
    byId.set(n.id, n);
    const pKey = n.parentId || '__root__';
    if (!childrenByParent.has(pKey)) childrenByParent.set(pKey, []);
    childrenByParent.get(pKey).push(n.id);
  }

  // 确定当前活跃叶子节点
  let leafId = meta.activeLeafId;
  if (!leafId || !byId.has(leafId)) {
    leafId = nodes.length ? nodes[nodes.length - 1].id : '';
  }

  // 从叶子向上回溯得到主链路
  const activePath = [];
  const visited = new Set();
  let curId = leafId;
  while (curId && byId.has(curId) && !visited.has(curId)) {
    visited.add(curId);
    const node = byId.get(curId);
    const siblings = childrenByParent.get(node.parentId || '__root__') || [node.id];
    activePath.unshift({
      ...node,
      branchIndex: siblings.indexOf(node.id),
      branchCount: siblings.length,
      siblingIds: siblings
    });
    curId = node.parentId;
  }

  return {
    meta,
    activeLeafId: leafId,
    activePath,
    totalNodes: nodes.length
  };
}

/**
 * 删除指定消息节点及其后续所有子孙节点（截断式回退），原子重写 JSONL 并精准清理记忆索引
 */
function deleteMessageSubtree(sessionId, targetNodeId) {
  const meta = getSessionMeta(sessionId);
  if (!meta) throw new Error('会话不存在');
  const cleanTargetId = String(targetNodeId || '').trim();
  if (!cleanTargetId) throw new Error('缺少要删除的消息 ID');

  const nodes = readAllNodes(sessionId);
  const byId = new Map();
  const childrenByParent = new Map();
  for (const n of nodes) {
    byId.set(n.id, n);
    const pKey = n.parentId || '__root__';
    if (!childrenByParent.has(pKey)) childrenByParent.set(pKey, []);
    childrenByParent.get(pKey).push(n.id);
  }

  const target = byId.get(cleanTargetId);
  if (!target) throw new Error('目标消息不存在');

  // BFS 收集目标节点及所有后代节点
  const removedIds = new Set([cleanTargetId]);
  const queue = [cleanTargetId];
  while (queue.length) {
    const cur = queue.shift();
    const children = childrenByParent.get(cur) || [];
    for (const cid of children) {
      if (!removedIds.has(cid)) {
        removedIds.add(cid);
        queue.push(cid);
      }
    }
  }

  const remaining = nodes.filter((n) => !removedIds.has(n.id));
  const remainingIds = new Set(remaining.map((n) => n.id));

  // 原子重写 JSONL 文件，避免写入中断导致会话文件损坏
  const fp = sessionFilePath(sessionId);
  const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
  const payload = remaining.length ? remaining.map((n) => JSON.stringify(n)).join('\n') + '\n' : '';
  fs.writeFileSync(tmp, payload, 'utf8');
  fs.renameSync(tmp, fp);

  // 计算删除后的活跃叶子节点：未受影响则保持原样，否则回退到被删节点的父节点
  let nextLeafId = meta.activeLeafId || '';
  if (!nextLeafId || !remainingIds.has(nextLeafId)) {
    if (target.parentId && remainingIds.has(target.parentId)) {
      nextLeafId = target.parentId;
    } else {
      nextLeafId = remaining.length ? remaining[remaining.length - 1].id : '';
    }
  }

  updateSessionMeta(sessionId, {
    activeLeafId: nextLeafId,
    messageCount: remaining.length
  });

  try {
    memoryManager.removeSessionMessageDocs(sessionId, Array.from(removedIds));
  } catch (_) {}

  return {
    deletedCount: removedIds.size,
    deletedIds: Array.from(removedIds),
    detail: getSessionDetail(sessionId)
  };
}

/**
 * 切换分支：给定目标节点 ID，自动向下追踪到该分支最新的叶子节点
 */
function switchBranch(sessionId, targetNodeId) {
  const nodes = readAllNodes(sessionId);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  if (!byId.has(targetNodeId)) {
    throw new Error('目标分支节点不存在');
  }
  const childrenByParent = new Map();
  for (const n of nodes) {
    const pKey = n.parentId || '__root__';
    if (!childrenByParent.has(pKey)) childrenByParent.set(pKey, []);
    childrenByParent.get(pKey).push(n.id);
  }

  let cur = targetNodeId;
  const visited = new Set([cur]);
  while (true) {
    const children = childrenByParent.get(cur);
    if (!children || !children.length) break;
    const next = children[children.length - 1];
    if (visited.has(next)) break;
    visited.add(next);
    cur = next;
  }

  updateSessionMeta(sessionId, { activeLeafId: cur });
  return getSessionDetail(sessionId);
}

/**
 * 从指定消息节点分叉为一条独立的新会话（复制从根节点到 targetNodeId 的完整上下文）
 */
function forkSessionFromNode(sourceSessionId, targetNodeId, options = {}, bridge = null) {
  const srcMeta = getSessionMeta(sourceSessionId);
  if (!srcMeta) throw new Error('源会话不存在');

  const nodes = readAllNodes(sourceSessionId);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const leafId = targetNodeId && byId.has(targetNodeId) ? targetNodeId : srcMeta.activeLeafId;
  if (!leafId || !byId.has(leafId)) {
    throw new Error('目标消息节点不存在');
  }

  // 回溯从根到目标节点的完整消息链路
  const chain = [];
  const visited = new Set();
  let curId = leafId;
  while (curId && byId.has(curId) && !visited.has(curId)) {
    visited.add(curId);
    const node = byId.get(curId);
    chain.unshift(node);
    curId = node.parentId;
  }

  const baseTitle = String(srcMeta.title || '新对话').replace(/^🌿\s*/, '').replace(/\s*\(分支\)$/, '');
  const newTitle = String(options.title || '').trim() || `🌿 ${baseTitle} (分支)`;

  const forkedMeta = createSession({
    title: newTitle,
    agentId: srcMeta.agentId || 'default',
    modelId: srcMeta.modelId || '',
    workspaceDir: srcMeta.workspaceDir || '',
    trustWriteInSession: Boolean(srcMeta.trustWriteInSession),
    systemPrompt: srcMeta.systemPrompt || ''
  });

  let prevId = '';
  for (const n of chain) {
    const copied = appendMessage(
      forkedMeta.id,
      {
        parentId: prevId,
        role: n.role,
        content: n.content,
        reasoning: n.reasoning || '',
        assets: Array.isArray(n.assets) ? n.assets : [],
        modelId: n.modelId || '',
        modelName: n.modelName || '',
        usage: n.usage || null,
        runId: n.runId || '',
        meta: n.meta || null
      },
      bridge
    );
    prevId = copied.id;
  }

  return getSessionMeta(forkedMeta.id);
}

/**
 * 导出当前激活分支为标准 Markdown 文档
 */
function exportSessionMarkdown(sessionId) {
  const detail = getSessionDetail(sessionId);
  if (!detail) return null;
  const lines = [
    `# ${detail.meta.title}`,
    ``,
    `> 导出时间：${new Date().toLocaleString('zh-CN')} · 消息数：${detail.activePath.length}`,
    ``
  ];
  for (const m of detail.activePath) {
    const roleLabel = m.role === 'user' ? '## 👤 用户' : m.role === 'assistant' ? `## 🤖 助手${m.modelName ? ` (${m.modelName})` : ''}` : `## ⚙ ${m.role}`;
    lines.push(roleLabel, '');
    if (m.reasoning) {
      lines.push('<details><summary>思考过程</summary>', '', m.reasoning, '', '</details>', '');
    }
    if (m.content) {
      lines.push(m.content, '');
    }
    if (m.assets && m.assets.length) {
      for (const a of m.assets) {
        lines.push(`- 附件: \`${a.filename || a.assetId}\` (${a.mimeType})`);
      }
      lines.push('');
    }
  }
  return lines.join('\n');
}

module.exports = {
  listSessions,
  getSessionMeta,
  createSession,
  updateSessionMeta,
  deleteSession,
  appendMessage,
  deleteMessageSubtree,
  getSessionDetail,
  switchBranch,
  forkSessionFromNode,
  exportSessionMarkdown
};
