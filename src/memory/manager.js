/**
 * OmniDesk 2.0 File-First 双轨记忆系统（融合 OpenClaw + Hermes Agent）
 * 第一轨（显式 Markdown 文件，人类可读可编辑）：
 *   - 全局用户画像：data/ai/USER.md
 *   - 小助手长期记忆：data/ai/agents/<agentId>/MEMORY.md
 *   - 每日工作日志：data/ai/agents/<agentId>/memory/YYYY-MM-DD.md
 *   - 长期记忆草案队列（半自动审核流）：data/ai/agents/<agentId>/memory-drafts.json
 * 第二轨（跨会话深度召回）：
 *   - Node 22 原生 SQLite FTS5 全文检索（支持中文/英文降级 LIKE 兜底）
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AI_PATHS, ensureAiDirs, readJsonSafe, writeJsonAtomic } = require('../core/paths');
const { getAiDb } = require('../core/db');
const { readAiSettings } = require('../core/ai-settings');
const { nodeTypeRegistry } = require('../core/runnable');

function safeAgentId(agentId) {
  return String(agentId || 'default').replace(/[^a-zA-Z0-9_-]/g, '') || 'default';
}

function getAgentMemoryPaths(agentId) {
  const id = safeAgentId(agentId);
  const dir = path.join(AI_PATHS.agentsDir, id);
  const dailyDir = path.join(dir, 'memory');
  return {
    agentId: id,
    dir,
    dailyDir,
    memoryMd: path.join(dir, 'MEMORY.md'),
    draftsFile: path.join(dir, 'memory-drafts.json')
  };
}

function ensureAgentMemoryDirs(agentId) {
  ensureAiDirs();
  const p = getAgentMemoryPaths(agentId);
  if (!fs.existsSync(p.dir)) fs.mkdirSync(p.dir, { recursive: true });
  if (!fs.existsSync(p.dailyDir)) fs.mkdirSync(p.dailyDir, { recursive: true });
  if (!fs.existsSync(p.memoryMd)) {
    fs.writeFileSync(p.memoryMd, `# 长期记忆 (${p.agentId})\n\n> 记录关于用户偏好、项目背景与长期事实。\n`, 'utf8');
  }
  return p;
}

function getLocalDateStr(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/* ==================== SQLite FTS5 索引与跨会话检索 ==================== */
function indexMemoryDoc({ docId, agentId = 'default', sourceType = 'memory_md', sourceRef = '', title = '', content = '', tags = '' }) {
  const db = getAiDb();
  const id = String(docId || '').trim();
  if (!id) return;
  const now = Date.now();
  const aid = safeAgentId(agentId);
  const cleanContent = String(content || '');

  db.prepare(`
    INSERT INTO memory_docs (doc_id, agent_id, source_type, source_ref, title, content, tags, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(doc_id) DO UPDATE SET
      title = excluded.title,
      content = excluded.content,
      tags = excluded.tags,
      updated_at = excluded.updated_at
  `).run(id, aid, sourceType, sourceRef, title, cleanContent, tags, now);

  try {
    db.prepare('DELETE FROM memory_fts WHERE doc_id = ?').run(id);
    db.prepare('INSERT INTO memory_fts (doc_id, agent_id, title, content, tags) VALUES (?, ?, ?, ?, ?)').run(
      id,
      aid,
      title,
      cleanContent,
      tags
    );
  } catch (_) {}
}

/**
 * 跨会话记忆检索（优先 FTS5，对中文短语自动叠加 LIKE 兜底保证高召回率）
 */
function searchMemory({ query = '', agentId = '', limit = 8 } = {}) {
  const q = String(query || '').trim();
  const db = getAiDb();
  const safeLimit = Math.max(1, Math.min(30, Number(limit) || 8));
  if (!q) {
    const rows = agentId
      ? db.prepare('SELECT * FROM memory_docs WHERE agent_id = ? OR agent_id = ? ORDER BY updated_at DESC LIMIT ?').all(safeAgentId(agentId), 'global', safeLimit)
      : db.prepare('SELECT * FROM memory_docs ORDER BY updated_at DESC LIMIT ?').all(safeLimit);
    return rows.map(formatMemoryRow);
  }

  const hits = new Map();

  // 1. FTS5 检索（转义双引号避免语法报错）
  try {
    const ftsQuery = q
      .split(/\s+/)
      .filter(Boolean)
      .map((tok) => `"${tok.replace(/"/g, '""')}"`)
      .join(' OR ');
    if (ftsQuery) {
      const ftsRows = agentId
        ? db.prepare(`
            SELECT d.* FROM memory_fts f
            JOIN memory_docs d ON d.doc_id = f.doc_id
            WHERE memory_fts MATCH ? AND (d.agent_id = ? OR d.agent_id = 'global')
            ORDER BY d.updated_at DESC LIMIT ?
          `).all(ftsQuery, safeAgentId(agentId), safeLimit)
        : db.prepare(`
            SELECT d.* FROM memory_fts f
            JOIN memory_docs d ON d.doc_id = f.doc_id
            WHERE memory_fts MATCH ?
            ORDER BY d.updated_at DESC LIMIT ?
          `).all(ftsQuery, safeLimit);
      for (const r of ftsRows) hits.set(r.doc_id, r);
    }
  } catch (_) {}

  // 2. LIKE 子串兜底（中文无空格分词场景非常有效）
  if (hits.size < safeLimit) {
    const likePattern = `%${q}%`;
    const likeRows = agentId
      ? db.prepare(`
          SELECT * FROM memory_docs
          WHERE (agent_id = ? OR agent_id = 'global') AND (content LIKE ? OR title LIKE ? OR tags LIKE ?)
          ORDER BY updated_at DESC LIMIT ?
        `).all(safeAgentId(agentId), likePattern, likePattern, likePattern, safeLimit)
      : db.prepare(`
          SELECT * FROM memory_docs
          WHERE content LIKE ? OR title LIKE ? OR tags LIKE ?
          ORDER BY updated_at DESC LIMIT ?
        `).all(likePattern, likePattern, likePattern, safeLimit);
    for (const r of likeRows) {
      if (!hits.has(r.doc_id)) hits.set(r.doc_id, r);
    }
  }

  return Array.from(hits.values()).slice(0, safeLimit).map((r) => formatMemoryRow(r, q));
}

function formatMemoryRow(r, query = '') {
  let snippet = String(r.content || '');
  if (query) {
    const idx = snippet.toLowerCase().indexOf(query.toLowerCase());
    if (idx >= 0) {
      const start = Math.max(0, idx - 80);
      snippet = (start > 0 ? '...' : '') + snippet.slice(start, start + 360) + (start + 360 < snippet.length ? '...' : '');
    } else {
      snippet = snippet.slice(0, 320);
    }
  } else {
    snippet = snippet.slice(0, 320);
  }
  return {
    docId: r.doc_id,
    agentId: r.agent_id,
    sourceType: r.source_type,
    sourceRef: r.source_ref,
    title: r.title,
    snippet,
    tags: r.tags,
    updatedAt: r.updated_at
  };
}

/* ==================== 长期记忆与每日日志读写 ==================== */
function readLongTermMemory(agentId) {
  const p = ensureAgentMemoryDirs(agentId);
  return fs.readFileSync(p.memoryMd, 'utf8');
}

function writeLongTermMemory(agentId, content) {
  const p = ensureAgentMemoryDirs(agentId);
  const text = String(content || '');
  fs.writeFileSync(p.memoryMd, text, 'utf8');
  indexMemoryDoc({
    docId: `mem:${p.agentId}:MEMORY.md`,
    agentId: p.agentId,
    sourceType: 'long_term',
    sourceRef: `data/ai/agents/${p.agentId}/MEMORY.md`,
    title: `${p.agentId} 长期记忆 (MEMORY.md)`,
    content: text,
    tags: 'long_term,memory'
  });
  return { ok: true, length: text.length };
}

function appendDailyLog(agentId, entryText, dateStr = '') {
  const p = ensureAgentMemoryDirs(agentId);
  const date = dateStr || getLocalDateStr(0);
  const file = path.join(p.dailyDir, `${date}.md`);
  const timeStr = new Date().toTimeString().slice(0, 8);
  const header = fs.existsSync(file) ? '' : `# 每日记忆日志 · ${date}\n\n`;
  const block = `${header}- [${timeStr}] ${String(entryText || '').trim()}\n`;
  fs.appendFileSync(file, block, 'utf8');

  const fullText = fs.readFileSync(file, 'utf8');
  indexMemoryDoc({
    docId: `daily:${p.agentId}:${date}`,
    agentId: p.agentId,
    sourceType: 'daily_log',
    sourceRef: `data/ai/agents/${p.agentId}/memory/${date}.md`,
    title: `每日日志 ${date}`,
    content: fullText,
    tags: `daily,${date}`
  });
  return { ok: true, date, file: `memory/${date}.md` };
}

function listDailyLogs(agentId, limit = 14) {
  const p = ensureAgentMemoryDirs(agentId);
  const files = fs.readdirSync(p.dailyDir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
    .sort()
    .reverse()
    .slice(0, limit);
  return files.map((f) => {
    const full = path.join(p.dailyDir, f);
    const content = fs.readFileSync(full, 'utf8');
    return { date: f.replace(/\.md$/, ''), filename: f, content, size: content.length };
  });
}

/**
 * 构建小助手启动时的记忆注入块（MEMORY.md + 今天 & 昨天的每日日志）
 */
function buildAgentMemoryPrompt(agentId) {
  const sections = [];
  const longTerm = readLongTermMemory(agentId).trim();
  if (longTerm && longTerm.length > 40) {
    sections.push(`=== 你的长期记忆 (MEMORY.md) ===\n${longTerm.slice(0, 3000)}`);
  }

  const p = ensureAgentMemoryDirs(agentId);
  const recentDates = [getLocalDateStr(0), getLocalDateStr(-1)];
  const dailyParts = [];
  for (const d of recentDates) {
    const f = path.join(p.dailyDir, `${d}.md`);
    if (fs.existsSync(f)) {
      const txt = fs.readFileSync(f, 'utf8').trim();
      if (txt) dailyParts.push(txt.slice(-1200));
    }
  }
  if (dailyParts.length) {
    sections.push(`=== 近期每日工作日志 ===\n${dailyParts.join('\n\n')}`);
  }
  return sections.join('\n\n');
}

/* ==================== 长期记忆草案审核队列（半自动审核流） ==================== */
function listMemoryDrafts(agentId) {
  const p = ensureAgentMemoryDirs(agentId);
  const list = readJsonSafe(p.draftsFile, []);
  return Array.isArray(list) ? list : [];
}

function proposeLongTermMemory(agentId, content, reason = '', source = 'agent') {
  const p = ensureAgentMemoryDirs(agentId);
  const settings = readAiSettings();
  const mode = settings.memory?.longTermApprovalMode || 'draft';
  const cleanText = String(content || '').trim();
  if (!cleanText) throw new Error('记忆内容不能为空');

  // 若用户设置为全自动生效，直接追加写入 MEMORY.md
  if (mode === 'auto') {
    const cur = readLongTermMemory(p.agentId);
    const merged = `${cur.trimEnd()}\n\n- [${getLocalDateStr(0)}] ${cleanText}\n`;
    writeLongTermMemory(p.agentId, merged);
    return { status: 'applied', mode: 'auto', message: '已自动写入 MEMORY.md' };
  }

  const drafts = listMemoryDrafts(p.agentId);
  const draft = {
    id: 'mdft-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex'),
    agentId: p.agentId,
    content: cleanText,
    reason: String(reason || '').trim(),
    source,
    createdAt: Date.now()
  };
  drafts.unshift(draft);
  writeJsonAtomic(p.draftsFile, drafts);
  return { status: 'draft', mode: 'draft', draft, message: '已生成长期记忆草案，待用户在「记忆 & Skill」中一键批准' };
}

function approveMemoryDraft(agentId, draftId) {
  const p = ensureAgentMemoryDirs(agentId);
  const drafts = listMemoryDrafts(p.agentId);
  const idx = drafts.findIndex((d) => d.id === draftId);
  if (idx < 0) throw new Error('记忆草案不存在');
  const target = drafts[idx];
  const cur = readLongTermMemory(p.agentId);
  const merged = `${cur.trimEnd()}\n\n- [${getLocalDateStr(0)}] ${target.content}\n`;
  writeLongTermMemory(p.agentId, merged);

  drafts.splice(idx, 1);
  writeJsonAtomic(p.draftsFile, drafts);
  return { ok: true, approved: target };
}

function rejectMemoryDraft(agentId, draftId) {
  const p = ensureAgentMemoryDirs(agentId);
  const drafts = listMemoryDrafts(p.agentId);
  const next = drafts.filter((d) => d.id !== draftId);
  if (next.length === drafts.length) return false;
  writeJsonAtomic(p.draftsFile, next);
  return true;
}

/**
 * 全量重建 USER.md 与所有小助手记忆文件的 FTS5 索引
 */
function rebuildMemoryIndex() {
  ensureAiDirs();
  if (fs.existsSync(AI_PATHS.userMdFile)) {
    indexMemoryDoc({
      docId: 'global:USER.md',
      agentId: 'global',
      sourceType: 'user_profile',
      sourceRef: 'data/ai/USER.md',
      title: '全局用户画像 (USER.md)',
      content: fs.readFileSync(AI_PATHS.userMdFile, 'utf8'),
      tags: 'user,profile'
    });
  }
  const agentDirs = fs.readdirSync(AI_PATHS.agentsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  let count = 1;
  for (const d of agentDirs) {
    const aid = d.name;
    const p = getAgentMemoryPaths(aid);
    if (fs.existsSync(p.memoryMd)) {
      indexMemoryDoc({
        docId: `mem:${aid}:MEMORY.md`,
        agentId: aid,
        sourceType: 'long_term',
        sourceRef: `data/ai/agents/${aid}/MEMORY.md`,
        title: `${aid} 长期记忆`,
        content: fs.readFileSync(p.memoryMd, 'utf8'),
        tags: 'long_term'
      });
      count++;
    }
    if (fs.existsSync(p.dailyDir)) {
      for (const f of fs.readdirSync(p.dailyDir).filter((x) => x.endsWith('.md'))) {
        const date = f.replace(/\.md$/, '');
        indexMemoryDoc({
          docId: `daily:${aid}:${date}`,
          agentId: aid,
          sourceType: 'daily_log',
          sourceRef: `data/ai/agents/${aid}/memory/${f}`,
          title: `${aid} 每日日志 ${date}`,
          content: fs.readFileSync(path.join(p.dailyDir, f), 'utf8'),
          tags: `daily,${date}`
        });
        count++;
      }
    }
  }
  return { indexedDocs: count };
}

// 注册为标准 RunnableNode（供 3.0 画布工作流直接拖出「记忆检索节点」）
nodeTypeRegistry.register({
  type: 'memory.search',
  category: 'memory',
  name: '双轨记忆检索 (FTS5)',
  description: '检索小助手长期记忆、每日工作日志与全局用户画像',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      agentId: { type: 'string' },
      limit: { type: 'number' }
    }
  },
  outputSchema: {
    type: 'object',
    properties: { items: { type: 'array' } }
  },
  async execute(input, ctx) {
    const items = searchMemory({
      query: input.query || '',
      agentId: input.agentId || ctx.agentId || '',
      limit: input.limit || 8
    });
    return { output: { count: items.length, items } };
  }
});

module.exports = {
  indexMemoryDoc,
  searchMemory,
  readLongTermMemory,
  writeLongTermMemory,
  appendDailyLog,
  listDailyLogs,
  buildAgentMemoryPrompt,
  listMemoryDrafts,
  proposeLongTermMemory,
  approveMemoryDraft,
  rejectMemoryDraft,
  rebuildMemoryIndex
};
