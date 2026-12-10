/**
 * OmniDesk 2.0 File-First 双轨记忆 + 跨会话混合检索系统
 * 第一轨（显式 Markdown 文件，人类可读可编辑）：
 *   - 全局用户画像：data/ai/USER.md
 *   - 小助手长期记忆：data/ai/agents/<agentId>/MEMORY.md
 *   - 每日工作日志：data/ai/agents/<agentId>/memory/YYYY-MM-DD.md
 *   - 长期记忆草案队列（半自动审核流）：data/ai/agents/<agentId>/memory-drafts.json
 * 第二轨（全量跨会话混合检索）：
 *   - 历史对话（data/ai/sessions/*.jsonl）实时同步写入 SQLite FTS5（+ 中文 LIKE 兜底）
 *   - 分层权重：USER.md / MEMORY.md > 每日日志 > 历史对话片段，支持溯源跳转原会话
 *   - 可选第三层：Embedding 语义向量混合检索（需配置 embedding 槽位）+ Rerank 精排打分（需配置 rerank 槽位）
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AI_PATHS, ensureAiDirs, readJsonSafe, writeJsonAtomic } = require('../core/paths');
const { getAiDb } = require('../core/db');
const { readAiSettings, resolveModelSlot } = require('../core/ai-settings');
const { nodeTypeRegistry } = require('../core/runnable');
const llmClient = require('../llm/client');

// 分层权威权重（同分条件下优先返回显式长期记忆，再返回日志，再返回原始历史对话）
const SOURCE_TYPE_WEIGHT = {
  user_profile: 1.35,
  long_term: 1.3,
  daily_log: 1.1,
  session_msg: 1.0
};

let vectorizeJobState = {
  running: false,
  startedAt: 0,
  processed: 0,
  total: 0,
  lastResult: null,
  lastError: ''
};

function safeAgentId(agentId) {
  if (typeof agentId !== 'string') return 'default';
  const cleaned = agentId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleaned || cleaned === 'objectObject') return 'default';
  return cleaned;
}

function hashText(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 16);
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
    draftsFile: path.join(dir, 'memory-drafts.json'),
    rejectedFile: path.join(dir, 'memory-rejected.json')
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

/* ==================== 向量计算辅助 ==================== */
function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

function resolveEmbeddingModel(bridge) {
  if (!bridge) return null;
  const resolved = resolveModelSlot('embedding', {}, bridge, { includeSecrets: true });
  return resolved?.model || null;
}

function resolveRerankModel(bridge) {
  if (!bridge) return null;
  const resolved = resolveModelSlot('rerank', {}, bridge, { includeSecrets: true });
  return resolved?.model || null;
}

/* ==================== SQLite FTS5 索引与跨会话同步 ==================== */
function indexMemoryDoc({ docId, agentId = 'default', sourceType = 'memory_md', sourceRef = '', title = '', content = '', tags = '', updatedAt = Date.now() }) {
  const db = getAiDb();
  const id = String(docId || '').trim();
  if (!id) return;
  const aid = safeAgentId(agentId);
  const cleanContent = String(content || '');
  const ts = Number(updatedAt) || Date.now();

  db.prepare(`
    INSERT INTO memory_docs (doc_id, agent_id, source_type, source_ref, title, content, tags, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(doc_id) DO UPDATE SET
      agent_id = excluded.agent_id,
      source_type = excluded.source_type,
      source_ref = excluded.source_ref,
      title = excluded.title,
      content = excluded.content,
      tags = excluded.tags,
      updated_at = excluded.updated_at
  `).run(id, aid, sourceType, sourceRef, title, cleanContent, tags, ts);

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
 * 异步对单条文档生成向量（不阻塞主对话流程）
 */
async function embedDocById(docId, bridge) {
  if (!bridge) return false;
  const settings = readAiSettings();
  if (!settings.memory?.enableHybridVector) return false;
  const embModel = resolveEmbeddingModel(bridge);
  if (!embModel) return false;

  const db = getAiDb();
  const doc = db.prepare('SELECT doc_id, title, content FROM memory_docs WHERE doc_id = ?').get(docId);
  if (!doc || !String(doc.content || '').trim()) return false;

  const text = `${doc.title ? doc.title + '\n' : ''}${doc.content}`.trim().slice(0, 4000);
  const contentHash = hashText(text);
  const existing = db.prepare('SELECT model_id, content_hash FROM memory_vectors WHERE doc_id = ?').get(docId);
  if (existing && existing.model_id === embModel.id && existing.content_hash === contentHash) {
    return true;
  }

  try {
    const res = await llmClient.createEmbeddings(embModel, [text], bridge);
    const vec = res.vectors?.[0];
    if (!Array.isArray(vec) || !vec.length) return false;
    db.prepare(`
      INSERT INTO memory_vectors (doc_id, model_id, dims, content_hash, vector_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(doc_id) DO UPDATE SET
        model_id = excluded.model_id,
        dims = excluded.dims,
        content_hash = excluded.content_hash,
        vector_json = excluded.vector_json,
        updated_at = excluded.updated_at
    `).run(docId, embModel.id, vec.length, contentHash, JSON.stringify(vec), Date.now());
    return true;
  } catch (_) {
    return false;
  }
}

function scheduleAutoEmbed(docId, bridge) {
  if (!bridge || !docId) return;
  const settings = readAiSettings();
  if (!settings.memory?.enableHybridVector || settings.memory?.autoEmbedNewMessages === false) return;
  setImmediate(() => {
    embedDocById(docId, bridge).catch(() => {});
  });
}

/**
 * 历史对话消息实时入库（第一步核心：新对话消息实时同步到 FTS5 + 按配置异步向量化）
 */
function indexSessionMessage({ sessionId, agentId = 'default', sessionTitle = '', nodeId, role = 'user', content = '', createdAt = Date.now() }, bridge = null) {
  const clean = String(content || '').trim();
  if (!sessionId || !nodeId || !clean) return;
  if (role !== 'user' && role !== 'assistant') return;
  // 跳过过短的无意义单字/纯符号
  if (clean.length < 2) return;

  const docId = `sessmsg:${sessionId}:${nodeId}`;
  const roleLabel = role === 'user' ? '用户' : '助手';
  const title = `${sessionTitle || '历史对话'} · ${roleLabel}`;
  indexMemoryDoc({
    docId,
    agentId: agentId || 'default',
    sourceType: 'session_msg',
    sourceRef: sessionId,
    title,
    content: clean.slice(0, 8000),
    tags: `session,${role},${sessionId}`,
    updatedAt: createdAt || Date.now()
  });
  scheduleAutoEmbed(docId, bridge);
}

/**
 * 精准清理指定会话中被删除的消息节点对应的 FTS5 与 memory_docs 索引（避免重算其余消息向量）
 */
function removeSessionMessageDocs(sessionId, nodeIds = []) {
  if (!sessionId || !Array.isArray(nodeIds) || !nodeIds.length) return 0;
  const db = getAiDb();
  const delFts = db.prepare('DELETE FROM memory_fts WHERE doc_id = ?');
  const delDoc = db.prepare('DELETE FROM memory_docs WHERE doc_id = ?');
  let removed = 0;
  for (const nid of nodeIds) {
    const cleanId = String(nid || '').trim();
    if (!cleanId) continue;
    const docId = `sessmsg:${sessionId}:${cleanId}`;
    try { delFts.run(docId); } catch (_) {}
    const info = delDoc.run(docId);
    if (info && info.changes > 0) removed += info.changes;
  }
  return removed;
}

/**
 * 删除会话时级联清理其所有检索索引与向量
 */
function removeSessionMemoryDocs(sessionId) {
  if (!sessionId) return;
  const db = getAiDb();
  const rows = db.prepare("SELECT doc_id FROM memory_docs WHERE source_type = 'session_msg' AND source_ref = ?").all(sessionId);
  if (!rows.length) return;
  const delFts = db.prepare('DELETE FROM memory_fts WHERE doc_id = ?');
  const delDoc = db.prepare('DELETE FROM memory_docs WHERE doc_id = ?');
  for (const r of rows) {
    try { delFts.run(r.doc_id); } catch (_) {}
    delDoc.run(r.doc_id);
  }
}

/**
 * 按关键词搜索命中历史会话 ID 列表（供左侧会话栏搜历史正文使用）
 */
function searchSessionIdsByContent(query = '', limit = 50) {
  const q = String(query || '').trim();
  if (!q) return [];
  const db = getAiDb();
  const matched = new Set();

  try {
    const ftsQuery = q
      .split(/\s+/)
      .filter(Boolean)
      .map((tok) => `"${tok.replace(/"/g, '""')}"`)
      .join(' OR ');
    if (ftsQuery) {
      const rows = db.prepare(`
        SELECT DISTINCT d.source_ref FROM memory_fts f
        JOIN memory_docs d ON d.doc_id = f.doc_id
        WHERE memory_fts MATCH ? AND d.source_type = 'session_msg'
        LIMIT ?
      `).all(ftsQuery, limit);
      for (const r of rows) if (r.source_ref) matched.add(r.source_ref);
    }
  } catch (_) {}

  if (matched.size < limit) {
    const likePattern = `%${q}%`;
    const rows = db.prepare(`
      SELECT DISTINCT source_ref FROM memory_docs
      WHERE source_type = 'session_msg' AND (content LIKE ? OR title LIKE ?)
      LIMIT ?
    `).all(likePattern, likePattern, limit);
    for (const r of rows) if (r.source_ref) matched.add(r.source_ref);
  }
  return Array.from(matched);
}

/* ==================== 同步词法检索（FTS5 + LIKE + 分层权重） ==================== */
function lexicalSearchCandidates({ query = '', agentId = '', limit = 16 } = {}) {
  const q = String(query || '').trim();
  const db = getAiDb();
  const safeLimit = Math.max(1, Math.min(60, Number(limit) || 16));
  const candidates = new Map();

  if (!q) {
    const rows = agentId
      ? db.prepare("SELECT * FROM memory_docs WHERE agent_id = ? OR agent_id = 'global' OR source_type = 'session_msg' ORDER BY updated_at DESC LIMIT ?").all(safeAgentId(agentId), safeLimit)
      : db.prepare('SELECT * FROM memory_docs ORDER BY updated_at DESC LIMIT ?').all(safeLimit);
    for (const r of rows) {
      candidates.set(r.doc_id, { row: r, lexScore: 0.5, matchedBy: ['recent'] });
    }
    return candidates;
  }

  // 1. FTS5 检索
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
            WHERE memory_fts MATCH ? AND (d.agent_id = ? OR d.agent_id = 'global' OR d.source_type = 'session_msg')
            ORDER BY d.updated_at DESC LIMIT ?
          `).all(ftsQuery, safeAgentId(agentId), safeLimit)
        : db.prepare(`
            SELECT d.* FROM memory_fts f
            JOIN memory_docs d ON d.doc_id = f.doc_id
            WHERE memory_fts MATCH ?
            ORDER BY d.updated_at DESC LIMIT ?
          `).all(ftsQuery, safeLimit);
      ftsRows.forEach((r, idx) => {
        const base = Math.max(0.35, 1.0 - idx * 0.04);
        candidates.set(r.doc_id, { row: r, lexScore: base, matchedBy: ['fts5'] });
      });
    }
  } catch (_) {}

  // 2. LIKE 子串兜底（优先正文直接命中，再按时间倒序）
  const likePattern = `%${q}%`;
  const likeRows = agentId
    ? db.prepare(`
        SELECT * FROM memory_docs
        WHERE (agent_id = ? OR agent_id = 'global' OR source_type = 'session_msg') AND (content LIKE ? OR title LIKE ? OR tags LIKE ?)
        ORDER BY (CASE WHEN content LIKE ? THEN 1 ELSE 0 END) DESC, updated_at DESC LIMIT ?
      `).all(safeAgentId(agentId), likePattern, likePattern, likePattern, likePattern, safeLimit)
    : db.prepare(`
        SELECT * FROM memory_docs
        WHERE content LIKE ? OR title LIKE ? OR tags LIKE ?
        ORDER BY (CASE WHEN content LIKE ? THEN 1 ELSE 0 END) DESC, updated_at DESC LIMIT ?
      `).all(likePattern, likePattern, likePattern, likePattern, safeLimit);

  likeRows.forEach((r, idx) => {
    const base = Math.max(0.3, 0.9 - idx * 0.035);
    const existing = candidates.get(r.doc_id);
    if (existing) {
      existing.lexScore = Math.max(existing.lexScore, base) + 0.1;
      if (!existing.matchedBy.includes('like')) existing.matchedBy.push('like');
    } else {
      candidates.set(r.doc_id, { row: r, lexScore: base, matchedBy: ['like'] });
    }
  });

  return candidates;
}

function computeTieredScore(row, lexScore = 0, vecScore = 0, query = '') {
  const tierWeight = SOURCE_TYPE_WEIGHT[row.source_type] || 1.0;
  // 新鲜度轻微加分（30 天内平滑衰减 0 ~ 0.08）
  const ageDays = Math.max(0, (Date.now() - (Number(row.updated_at) || 0)) / 86400000);
  const recencyBonus = Math.max(0, 0.08 * Math.exp(-ageDays / 30));
  // 正文直接包含查询词时给予优先加分（避免同会话中仅标题命中的其他消息排在前面）
  const qLower = String(query || '').trim().toLowerCase();
  const contentDirectBonus = qLower && String(row.content || '').toLowerCase().includes(qLower) ? 0.25 : 0;
  // 词法与语义融合得分
  const raw = vecScore > 0
    ? (lexScore > 0 ? lexScore * 0.45 + vecScore * 0.55 : vecScore * 0.85)
    : lexScore;
  return Number(((raw + contentDirectBonus + recencyBonus) * tierWeight).toFixed(4));
}

function formatMemoryRow(r, query = '', extra = {}) {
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
    updatedAt: r.updated_at,
    score: extra.score ?? null,
    vecScore: extra.vecScore ?? null,
    rerankScore: extra.rerankScore ?? null,
    matchedBy: extra.matchedBy || []
  };
}

/**
 * 同步检索（兼容原有调用：FTS5 + LIKE + 分层权重）
 */
function searchMemory({ query = '', agentId = '', limit = 8 } = {}) {
  const safeLimit = Math.max(1, Math.min(30, Number(limit) || 8));
  const candidates = lexicalSearchCandidates({ query, agentId, limit: safeLimit * 2 });
  const ranked = Array.from(candidates.values())
    .map((c) => ({
      ...c,
      score: computeTieredScore(c.row, c.lexScore, 0, query)
    }))
    .sort((a, b) => b.score - a.score || (b.row.updated_at || 0) - (a.row.updated_at || 0))
    .slice(0, safeLimit);

  return ranked.map((c) => formatMemoryRow(c.row, query, { score: c.score, matchedBy: c.matchedBy }));
}

/**
 * 完整异步混合检索（第一步 FTS5+LIKE + 第二步分层权重 + 可选第三步 Embedding 向量检索 + 可选 Rerank 精排）
 */
async function searchMemoryAsync({ query = '', agentId = '', limit = 8 } = {}, bridge = null) {
  const q = String(query || '').trim();
  const safeLimit = Math.max(1, Math.min(30, Number(limit) || 8));
  const settings = readAiSettings();
  const memCfg = settings.memory || {};
  const warnings = [];
  let usedVector = false;
  let usedRerank = false;

  // 1. 词法召回候选池
  const candidates = lexicalSearchCandidates({ query: q, agentId, limit: Math.max(20, safeLimit * 3) });

  // 2. 可选：Embedding 语义向量混合召回
  if (q && memCfg.enableHybridVector) {
    const embModel = resolveEmbeddingModel(bridge);
    if (!embModel) {
      warnings.push('已开启语义向量检索，但尚未在「模型槽位与底座」配置 Embedding 模型，当前自动降级为 FTS5 关键词检索。');
    } else {
      try {
        const db = getAiDb();
        const vecRows = agentId
          ? db.prepare(`
              SELECT v.doc_id, v.vector_json, d.*
              FROM memory_vectors v
              JOIN memory_docs d ON d.doc_id = v.doc_id
              WHERE v.model_id = ? AND (d.agent_id = ? OR d.agent_id = 'global' OR d.source_type = 'session_msg')
            `).all(embModel.id, safeAgentId(agentId))
          : db.prepare(`
              SELECT v.doc_id, v.vector_json, d.*
              FROM memory_vectors v
              JOIN memory_docs d ON d.doc_id = v.doc_id
              WHERE v.model_id = ?
            `).all(embModel.id);

        if (!vecRows.length) {
          warnings.push('当前 Embedding 模型尚无已向量化的历史内容，可在「记忆 & Skill」页面点击「向量化历史内容」以激活语义召回。');
        } else {
          const qEmbRes = await llmClient.createEmbeddings(embModel, [q], bridge);
          const qVec = qEmbRes.vectors?.[0];
          if (Array.isArray(qVec) && qVec.length) {
            usedVector = true;
            const scoredVecs = [];
            for (const vr of vecRows) {
              try {
                const docVec = JSON.parse(vr.vector_json);
                const sim = cosineSimilarity(qVec, docVec);
                if (sim >= 0.25) {
                  scoredVecs.push({ row: vr, sim });
                }
              } catch (_) {}
            }
            scoredVecs.sort((a, b) => b.sim - a.sim);
            for (const item of scoredVecs.slice(0, Math.max(16, safeLimit * 2))) {
              const existing = candidates.get(item.row.doc_id);
              if (existing) {
                existing.vecScore = Number(item.sim.toFixed(4));
                if (!existing.matchedBy.includes('vector')) existing.matchedBy.push('vector');
              } else {
                candidates.set(item.row.doc_id, {
                  row: item.row,
                  lexScore: 0,
                  vecScore: Number(item.sim.toFixed(4)),
                  matchedBy: ['vector']
                });
              }
            }
          }
        }
      } catch (err) {
        warnings.push(`语义向量检索调用失败（已降级为 FTS5）：${err.message}`);
      }
    }
  }

  // 3. 分层融合粗排
  let ranked = Array.from(candidates.values())
    .map((c) => ({
      ...c,
      score: computeTieredScore(c.row, c.lexScore || 0, c.vecScore || 0, q),
      rerankScore: null
    }))
    .sort((a, b) => b.score - a.score || (b.row.updated_at || 0) - (a.row.updated_at || 0));

  // 4. 可选：Rerank 模型精排打分与择优筛选
  if (q && memCfg.enableRerank && ranked.length > 1) {
    const rerankModel = resolveRerankModel(bridge);
    if (!rerankModel) {
      warnings.push('已开启 Rerank 精排，但尚未在「模型槽位与底座」配置 Rerank 模型，当前保留默认融合排序。');
    } else {
      try {
        const pool = ranked.slice(0, Math.min(24, Math.max(12, safeLimit * 2)));
        const docsForRerank = pool.map((c) => `${c.row.title || ''}\n${String(c.row.content || '').slice(0, 1200)}`.trim());
        const rrRes = await llmClient.rerankDocuments(
          rerankModel,
          { query: q, documents: docsForRerank, topN: safeLimit },
          bridge
        );
        if (rrRes.results && rrRes.results.length) {
          usedRerank = true;
          const minScore = Number(memCfg.rerankMinScore ?? 0.15);
          const rerankedList = rrRes.results.map((r) => {
            const c = pool[r.index];
            const tierWeight = SOURCE_TYPE_WEIGHT[c.row.source_type] || 1.0;
            const finalScore = Number((r.relevanceScore * (0.85 + 0.15 * tierWeight)).toFixed(4));
            return {
              ...c,
              rerankScore: Number(r.relevanceScore.toFixed(4)),
              score: finalScore,
              matchedBy: c.matchedBy.includes('rerank') ? c.matchedBy : [...c.matchedBy, 'rerank']
            };
          });
          // 择优过滤：如果存在超过阈值的优质结果，过滤掉明显低分噪声
          const highQuality = rerankedList.filter((x) => x.rerankScore >= minScore);
          ranked = highQuality.length ? highQuality : rerankedList;
        }
      } catch (err) {
        warnings.push(`Rerank 精排调用失败（已保留原排序）：${err.message}`);
      }
    }
  }

  const finalItems = ranked.slice(0, safeLimit).map((c) =>
    formatMemoryRow(c.row, q, {
      score: c.score,
      vecScore: c.vecScore ?? null,
      rerankScore: c.rerankScore ?? null,
      matchedBy: c.matchedBy
    })
  );

  return {
    items: finalItems,
    meta: {
      mode: usedRerank ? (usedVector ? 'hybrid+rerank' : 'fts+rerank') : (usedVector ? 'hybrid' : 'fts5'),
      usedVector,
      usedRerank,
      totalCandidates: candidates.size,
      warnings
    }
  };
}

/* ==================== 向量化状态查询与历史内容批量向量化 ==================== */
function getVectorStatus(bridge = null) {
  const db = getAiDb();
  const settings = readAiSettings();
  const memCfg = settings.memory || {};
  const embModel = resolveEmbeddingModel(bridge);
  const rerankModel = resolveRerankModel(bridge);

  const totalDocs = Number(db.prepare('SELECT COUNT(*) AS c FROM memory_docs').get().c) || 0;
  const sessionMsgDocs = Number(db.prepare("SELECT COUNT(*) AS c FROM memory_docs WHERE source_type = 'session_msg'").get().c) || 0;
  const memoryFileDocs = totalDocs - sessionMsgDocs;
  const totalVectorized = Number(db.prepare('SELECT COUNT(*) AS c FROM memory_vectors').get().c) || 0;
  const currentModelVectorized = embModel
    ? Number(db.prepare('SELECT COUNT(*) AS c FROM memory_vectors WHERE model_id = ?').get(embModel.id).c) || 0
    : 0;

  return {
    totalDocs,
    memoryFileDocs,
    sessionMsgDocs,
    totalVectorized,
    currentModelVectorized,
    pendingDocs: Math.max(0, totalDocs - currentModelVectorized),
    embeddingConfigured: Boolean(embModel),
    embeddingModelId: embModel?.id || '',
    embeddingModelName: embModel ? (embModel.displayName || embModel.modelName) : '',
    rerankConfigured: Boolean(rerankModel),
    rerankModelId: rerankModel?.id || '',
    rerankModelName: rerankModel ? (rerankModel.displayName || rerankModel.modelName) : '',
    enableHybridVector: Boolean(memCfg.enableHybridVector),
    enableRerank: Boolean(memCfg.enableRerank),
    autoEmbedNewMessages: memCfg.autoEmbedNewMessages !== false,
    rerankMinScore: Number(memCfg.rerankMinScore ?? 0.15),
    job: { ...vectorizeJobState }
  };
}

/**
 * 批量向量化历史文档（支持 incremental 增量补全 或 full 全量重建）
 */
async function vectorizeMemoryDocs(bridge, { mode = 'incremental', batchSize = 8 } = {}) {
  if (vectorizeJobState.running) {
    throw new Error('已有向量化任务正在运行中，请稍候完成后再试');
  }
  const embModel = resolveEmbeddingModel(bridge);
  if (!embModel) {
    throw new Error('请先在「模型槽位与底座」配置 Embedding 模型后，再执行历史内容向量化');
  }

  // 先确保所有记忆文件与历史会话都在 memory_docs 中
  rebuildMemoryIndex();

  const db = getAiDb();
  const allDocs = db.prepare('SELECT doc_id, title, content FROM memory_docs ORDER BY updated_at DESC').all();
  const existingMap = new Map(
    db.prepare('SELECT doc_id, model_id, content_hash FROM memory_vectors').all().map((r) => [r.doc_id, r])
  );

  const todo = [];
  let skipped = 0;
  for (const d of allDocs) {
    const text = `${d.title ? d.title + '\n' : ''}${d.content || ''}`.trim().slice(0, 4000);
    if (!text) {
      skipped++;
      continue;
    }
    const contentHash = hashText(text);
    const ex = existingMap.get(d.doc_id);
    if (mode !== 'full' && ex && ex.model_id === embModel.id && ex.content_hash === contentHash) {
      skipped++;
      continue;
    }
    todo.push({ docId: d.doc_id, text, contentHash });
  }

  vectorizeJobState = {
    running: true,
    startedAt: Date.now(),
    processed: 0,
    total: todo.length,
    lastResult: null,
    lastError: ''
  };

  let processed = 0;
  let failed = 0;
  const upsertStmt = db.prepare(`
    INSERT INTO memory_vectors (doc_id, model_id, dims, content_hash, vector_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(doc_id) DO UPDATE SET
      model_id = excluded.model_id,
      dims = excluded.dims,
      content_hash = excluded.content_hash,
      vector_json = excluded.vector_json,
      updated_at = excluded.updated_at
  `);

  try {
    const safeBatch = Math.max(1, Math.min(20, Number(batchSize) || 8));
    for (let i = 0; i < todo.length; i += safeBatch) {
      const chunk = todo.slice(i, i + safeBatch);
      try {
        const res = await llmClient.createEmbeddings(embModel, chunk.map((x) => x.text), bridge);
        const now = Date.now();
        chunk.forEach((item, idx) => {
          const vec = res.vectors?.[idx];
          if (Array.isArray(vec) && vec.length) {
            upsertStmt.run(item.docId, embModel.id, vec.length, item.contentHash, JSON.stringify(vec), now);
            processed++;
          } else {
            failed++;
          }
        });
      } catch (err) {
        // 若批量失败（例如金库锁定），直接抛错中止
        if (err.code === 'VAULT_LOCKED') throw err;
        failed += chunk.length;
      }
      vectorizeJobState.processed = processed + failed;
    }

    const summary = {
      ok: true,
      mode,
      modelName: embModel.displayName || embModel.modelName,
      processed,
      skipped,
      failed,
      totalDocs: allDocs.length
    };
    vectorizeJobState.lastResult = summary;
    return summary;
  } catch (err) {
    vectorizeJobState.lastError = err.message || String(err);
    throw err;
  } finally {
    vectorizeJobState.running = false;
  }
}

/* ==================== 长期记忆与每日日志读写 ==================== */
function readLongTermMemory(agentId) {
  const p = ensureAgentMemoryDirs(agentId);
  return fs.readFileSync(p.memoryMd, 'utf8');
}

function writeLongTermMemory(agentId, content, bridge = null) {
  const p = ensureAgentMemoryDirs(agentId);
  const text = String(content || '');
  fs.writeFileSync(p.memoryMd, text, 'utf8');
  const docId = `mem:${p.agentId}:MEMORY.md`;
  indexMemoryDoc({
    docId,
    agentId: p.agentId,
    sourceType: 'long_term',
    sourceRef: `data/ai/agents/${p.agentId}/MEMORY.md`,
    title: `${p.agentId} 长期记忆 (MEMORY.md)`,
    content: text,
    tags: 'long_term,memory'
  });
  scheduleAutoEmbed(docId, bridge);
  return { ok: true, length: text.length };
}

function appendDailyLog(agentId, entryText, dateStr = '', bridge = null) {
  const p = ensureAgentMemoryDirs(agentId);
  const date = dateStr || getLocalDateStr(0);
  const file = path.join(p.dailyDir, `${date}.md`);
  const timeStr = new Date().toTimeString().slice(0, 8);
  const header = fs.existsSync(file) ? '' : `# 每日记忆日志 · ${date}\n\n`;
  const block = `${header}- [${timeStr}] ${String(entryText || '').trim()}\n`;
  fs.appendFileSync(file, block, 'utf8');

  const fullText = fs.readFileSync(file, 'utf8');
  const docId = `daily:${p.agentId}:${date}`;
  indexMemoryDoc({
    docId,
    agentId: p.agentId,
    sourceType: 'daily_log',
    sourceRef: `data/ai/agents/${p.agentId}/memory/${date}.md`,
    title: `每日日志 ${date}`,
    content: fullText,
    tags: `daily,${date}`
  });
  scheduleAutoEmbed(docId, bridge);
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

/* ==================== 长期记忆草案审核队列（含语义防重与一键清理） ==================== */
function normalizeTextForDedupe(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/^\s*[-*]\s*\[\d{4}-\d{2}-\d{2}\]\s*/g, '')
    .replace(/[`*_#>\[\]()（）【】：:，,。.！!？?；;'"“”‘’\-—\s]+/g, '')
    .trim();
}

function buildCharBigrams(normStr) {
  const set = new Set();
  if (!normStr) return set;
  if (normStr.length <= 2) {
    set.add(normStr);
    return set;
  }
  for (let i = 0; i < normStr.length - 1; i++) {
    set.add(normStr.slice(i, i + 2));
  }
  return set;
}

/**
 * 计算两段中英文文本的相似度：
 * 融合「包含判定 + Bigram Jaccard + Overlap 重叠系数（防扩写/换语序漏判）」
 */
function computeTextSimilarity(a, b) {
  const na = normalizeTextForDedupe(a);
  const nb = normalizeTextForDedupe(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const shorter = na.length <= nb.length ? na : nb;
  const longer = na.length <= nb.length ? nb : na;
  if (shorter.length >= 6 && longer.includes(shorter)) {
    return 0.92;
  }
  const sa = buildCharBigrams(na);
  const sb = buildCharBigrams(nb);
  let inter = 0;
  for (const g of sa) {
    if (sb.has(g)) inter++;
  }
  const union = sa.size + sb.size - inter;
  const minSize = Math.min(sa.size, sb.size);
  const jaccard = union > 0 ? inter / union : 0;
  const overlap = minSize > 0 ? inter / minSize : 0;
  // 融合打分：兼顾同长度改写（Jaccard）与一长一短扩写（Overlap）
  return Math.max(jaccard, overlap * 0.85);
}

function extractMemoryLines(mdText) {
  return String(mdText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 6 && !l.startsWith('#') && !l.startsWith('>'));
}

function listRejectedMemoryDrafts(agentId) {
  const p = ensureAgentMemoryDirs(agentId);
  const list = readJsonSafe(p.rejectedFile, []);
  return Array.isArray(list) ? list : [];
}

function isDuplicateMemoryContent(cleanText, existingMemoryMd, existingDrafts = [], rejectedList = []) {
  const memLines = extractMemoryLines(existingMemoryMd);
  for (const line of memLines) {
    if (computeTextSimilarity(cleanText, line) >= 0.36) {
      return { duplicate: true, where: 'memory', matched: line };
    }
  }
  for (const d of existingDrafts) {
    if (computeTextSimilarity(cleanText, d.content || '') >= 0.36) {
      return { duplicate: true, where: 'draft', matched: d.content };
    }
  }
  for (const r of rejectedList) {
    if (computeTextSimilarity(cleanText, r.content || '') >= 0.36) {
      return { duplicate: true, where: 'rejected', matched: r.content };
    }
  }
  return { duplicate: false };
}

function listMemoryDrafts(agentId) {
  const p = ensureAgentMemoryDirs(agentId);
  const list = readJsonSafe(p.draftsFile, []);
  return Array.isArray(list) ? list : [];
}

function proposeLongTermMemory(agentId, content, reason = '', source = 'agent', bridge = null) {
  const p = ensureAgentMemoryDirs(agentId);
  const settings = readAiSettings();
  const mode = settings.memory?.longTermApprovalMode || 'draft';
  const cleanText = String(content || '').trim();
  if (!cleanText) throw new Error('记忆内容不能为空');

  const curMemoryMd = readLongTermMemory(p.agentId);
  const drafts = listMemoryDrafts(p.agentId);
  const rejected = listRejectedMemoryDrafts(p.agentId);
  const dup = isDuplicateMemoryContent(cleanText, curMemoryMd, drafts, rejected);
  if (dup.duplicate) {
    const msgMap = {
      memory: '长期记忆中已存在相似条目，已自动去重跳过',
      draft: '待审核队列中已存在相似草案，已自动去重跳过',
      rejected: '该类记忆曾被用户明确丢弃，已按黑名单自动拦截不再生成'
    };
    return {
      status: 'duplicate',
      skipped: true,
      where: dup.where,
      message: msgMap[dup.where] || '已自动去重跳过'
    };
  }

  if (mode === 'auto') {
    const merged = `${curMemoryMd.trimEnd()}\n\n- [${getLocalDateStr(0)}] ${cleanText}\n`;
    writeLongTermMemory(p.agentId, merged, bridge);
    return { status: 'applied', mode: 'auto', message: '已自动写入 MEMORY.md' };
  }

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

/**
 * 清理指定小助手的存量重复长期记忆草案（剔除与 MEMORY.md、已丢弃黑名单重复或队列内部雷同的旧条目）
 */
function dedupeMemoryDrafts(agentId) {
  const p = ensureAgentMemoryDirs(agentId);
  const curMemoryMd = readLongTermMemory(p.agentId);
  const drafts = listMemoryDrafts(p.agentId);
  const rejected = listRejectedMemoryDrafts(p.agentId);
  const kept = [];
  let removed = 0;

  for (const d of drafts) {
    const text = String(d?.content || '').trim();
    if (!text) {
      removed++;
      continue;
    }
    const dup = isDuplicateMemoryContent(text, curMemoryMd, kept, rejected);
    if (dup.duplicate) {
      removed++;
      continue;
    }
    kept.push(d);
  }

  if (removed > 0) {
    writeJsonAtomic(p.draftsFile, kept);
  }
  return { ok: true, before: drafts.length, after: kept.length, removed };
}

function approveMemoryDraft(agentId, draftId, bridge = null) {
  const p = ensureAgentMemoryDirs(agentId);
  const drafts = listMemoryDrafts(p.agentId);
  const idx = drafts.findIndex((d) => d.id === draftId);
  if (idx < 0) throw new Error('记忆草案不存在');
  const target = drafts[idx];
  const cur = readLongTermMemory(p.agentId);
  const merged = `${cur.trimEnd()}\n\n- [${getLocalDateStr(0)}] ${target.content}\n`;
  writeLongTermMemory(p.agentId, merged, bridge);

  drafts.splice(idx, 1);
  writeJsonAtomic(p.draftsFile, drafts);
  return { ok: true, approved: target };
}

function rejectMemoryDraft(agentId, draftId) {
  const p = ensureAgentMemoryDirs(agentId);
  const drafts = listMemoryDrafts(p.agentId);
  const target = drafts.find((d) => d.id === draftId);
  if (!target) return false;
  const next = drafts.filter((d) => d.id !== draftId);
  writeJsonAtomic(p.draftsFile, next);

  // 将被用户丢弃的记忆记入持久化黑名单（保留近 200 条），防止后续反思再次生成相同内容
  if (target.content && String(target.content).trim()) {
    const rejected = listRejectedMemoryDrafts(p.agentId);
    const already = rejected.some((r) => computeTextSimilarity(target.content, r.content || '') >= 0.7);
    if (!already) {
      rejected.unshift({
        content: String(target.content).trim(),
        rejectedAt: Date.now()
      });
      writeJsonAtomic(p.rejectedFile, rejected.slice(0, 200));
    }
  }
  return true;
}

/**
 * 全量重建索引：USER.md + 所有小助手 MEMORY.md / 每日日志 + 所有历史会话 JSONL 消息
 */
function rebuildMemoryIndex() {
  ensureAiDirs();
  let memoryFiles = 0;
  let sessionMessages = 0;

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
    memoryFiles++;
  }

  if (fs.existsSync(AI_PATHS.agentsDir)) {
    const agentDirs = fs.readdirSync(AI_PATHS.agentsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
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
        memoryFiles++;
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
          memoryFiles++;
        }
      }
    }
  }

  // 扫描所有历史会话 JSONL，纳入跨会话全文检索
  const sessionsIndexFile = path.join(AI_PATHS.sessionsDir, 'index.json');
  const sessions = readJsonSafe(sessionsIndexFile, []);
  if (Array.isArray(sessions)) {
    for (const s of sessions) {
      if (!s || !s.id) continue;
      const safeId = String(s.id).replace(/[^a-zA-Z0-9_-]/g, '');
      const fp = path.join(AI_PATHS.sessionsDir, `${safeId}.jsonl`);
      if (!fs.existsSync(fp)) continue;
      const raw = fs.readFileSync(fp, 'utf8');
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const node = JSON.parse(trimmed);
          if ((node.role === 'user' || node.role === 'assistant') && String(node.content || '').trim().length >= 2) {
            indexSessionMessage({
              sessionId: s.id,
              agentId: s.agentId || 'default',
              sessionTitle: s.title || '历史对话',
              nodeId: node.id,
              role: node.role,
              content: node.content,
              createdAt: node.createdAt || s.updatedAt || Date.now()
            });
            sessionMessages++;
          }
        } catch (_) {}
      }
    }
  }

  return {
    indexedDocs: memoryFiles + sessionMessages,
    memoryFiles,
    sessionMessages
  };
}

// 注册为标准 RunnableNode（供 3.0 画布工作流直接拖出「记忆检索节点」）
nodeTypeRegistry.register({
  type: 'memory.search',
  category: 'memory',
  name: '双轨混合记忆检索 (FTS5 + 向量 + Rerank)',
  description: '跨会话检索长期记忆、每日日志、用户画像与历史对话，支持可选语义向量与 Rerank 精排',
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
    properties: { items: { type: 'array' }, meta: { type: 'object' } }
  },
  async execute(input, ctx) {
    const res = await searchMemoryAsync(
      {
        query: input.query || '',
        agentId: input.agentId || ctx.agentId || '',
        limit: input.limit || 8
      },
      ctx.bridge
    );
    return { output: { count: res.items.length, items: res.items, meta: res.meta } };
  }
});

module.exports = {
  indexMemoryDoc,
  indexSessionMessage,
  removeSessionMessageDocs,
  removeSessionMemoryDocs,
  searchSessionIdsByContent,
  searchMemory,
  searchMemoryAsync,
  getVectorStatus,
  vectorizeMemoryDocs,
  readLongTermMemory,
  writeLongTermMemory,
  appendDailyLog,
  listDailyLogs,
  buildAgentMemoryPrompt,
  listMemoryDrafts,
  listRejectedMemoryDrafts,
  proposeLongTermMemory,
  dedupeMemoryDrafts,
  approveMemoryDraft,
  rejectMemoryDraft,
  rebuildMemoryIndex
};
