/**
 * OmniDesk 2.0 本地 SQLite (Node.js 22 原生 node:sqlite) 存储与 FTS5 全文索引层
 * 零外部原生编译依赖，用于跨会话记忆检索、统一执行记录(runs/run_steps)与多模态资产登记(AssetRef)
 */

const { DatabaseSync } = require('node:sqlite');
const { AI_PATHS, ensureAiDirs } = require('./paths');

let dbInstance = null;
let fts5Available = false;

/**
 * 获取并懒初始化 SQLite 单例连接
 */
function getAiDb() {
  if (dbInstance) return dbInstance;
  ensureAiDirs();

  const db = new DatabaseSync(AI_PATHS.dbFile);
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  // 1. 统一执行记录表（兼容 2.0 对话/后台反思 与 3.0 画布工作流）
  db.exec(`
    CREATE TABLE IF NOT EXISTS runs (
      run_id TEXT PRIMARY KEY,
      trigger_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      agent_id TEXT DEFAULT '',
      session_id TEXT DEFAULT '',
      workflow_id TEXT DEFAULT '',
      title TEXT DEFAULT '',
      input_json TEXT DEFAULT '{}',
      output_json TEXT DEFAULT '{}',
      usage_json TEXT DEFAULT '{}',
      error_text TEXT DEFAULT '',
      started_at INTEGER NOT NULL,
      ended_at INTEGER DEFAULT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_runs_started_at ON runs(started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id);
    CREATE INDEX IF NOT EXISTS idx_runs_agent ON runs(agent_id);
  `);

  // 2. 节点级执行步骤表（2.0 工具/LLM 步进轨迹 + 3.0 DAG 节点轨迹）
  db.exec(`
    CREATE TABLE IF NOT EXISTS run_steps (
      step_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      node_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      input_json TEXT DEFAULT '{}',
      output_json TEXT DEFAULT '{}',
      error_text TEXT DEFAULT '',
      started_at INTEGER NOT NULL,
      ended_at INTEGER DEFAULT NULL,
      FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_run_steps_run ON run_steps(run_id, started_at);
  `);

  // 3. 多模态资产引用表（AssetRef：图片/音频/视频/文档落盘索引，避免大 Base64 在节点间复制）
  db.exec(`
    CREATE TABLE IF NOT EXISTS media_assets (
      asset_id TEXT PRIMARY KEY,
      mime_type TEXT NOT NULL,
      filename TEXT NOT NULL,
      local_path TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      source_type TEXT NOT NULL DEFAULT 'upload',
      metadata_json TEXT DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_media_assets_created ON media_assets(created_at DESC);
  `);

  // 4. 异步媒体生成任务表（用于生视频/异步生图轮询）
  db.exec(`
    CREATE TABLE IF NOT EXISTS media_jobs (
      job_id TEXT PRIMARY KEY,
      job_type TEXT NOT NULL,
      model_id TEXT NOT NULL,
      external_task_id TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      session_id TEXT DEFAULT '',
      run_id TEXT DEFAULT '',
      prompt TEXT DEFAULT '',
      params_json TEXT DEFAULT '{}',
      result_asset_id TEXT DEFAULT '',
      error_text TEXT DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_media_jobs_status ON media_jobs(status, updated_at DESC);
  `);

  // 6. 本地个人 AI Gateway 链路追踪与 Token/费用账单表
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_logs (
      trace_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      client_app TEXT DEFAULT '',
      endpoint TEXT NOT NULL,
      requested_model TEXT DEFAULT '',
      resolved_model_id TEXT DEFAULT '',
      resolved_model_name TEXT DEFAULT '',
      provider_name TEXT DEFAULT '',
      route_rule TEXT DEFAULT '',
      fallback_count INTEGER NOT NULL DEFAULT 0,
      stream INTEGER NOT NULL DEFAULT 0,
      status_code INTEGER NOT NULL DEFAULT 200,
      ttft_ms INTEGER DEFAULT 0,
      duration_ms INTEGER DEFAULT 0,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      saved_cost_usd REAL NOT NULL DEFAULT 0,
      error_text TEXT DEFAULT '',
      request_preview TEXT DEFAULT '',
      response_preview TEXT DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_gw_logs_created ON gateway_logs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_gw_logs_model ON gateway_logs(resolved_model_id);
  `);

  // 5. 跨会话记忆检索元数据与 FTS5 全文索引表
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_docs (
      doc_id TEXT PRIMARY KEY,
      agent_id TEXT DEFAULT '',
      source_type TEXT NOT NULL,
      source_ref TEXT DEFAULT '',
      title TEXT DEFAULT '',
      content TEXT NOT NULL,
      tags TEXT DEFAULT '',
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_docs_agent ON memory_docs(agent_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memory_docs_source ON memory_docs(source_type, source_ref);

    CREATE TABLE IF NOT EXISTS memory_vectors (
      doc_id TEXT PRIMARY KEY,
      model_id TEXT NOT NULL,
      dims INTEGER NOT NULL DEFAULT 0,
      content_hash TEXT NOT NULL DEFAULT '',
      vector_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (doc_id) REFERENCES memory_docs(doc_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_memory_vectors_model ON memory_vectors(model_id);
  `);

  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        doc_id UNINDEXED,
        agent_id UNINDEXED,
        title,
        content,
        tags,
        tokenize = 'unicode61'
      );
    `);
    fts5Available = true;
  } catch (err) {
    fts5Available = false;
    console.warn('[OmniDesk AI] SQLite FTS5 初始化降级为 LIKE 检索:', err.message);
  }

  dbInstance = db;
  return db;
}

/**
 * 写入或更新一条 Run 记录
 */
function upsertRun(record) {
  const db = getAiDb();
  const stmt = db.prepare(`
    INSERT INTO runs (
      run_id, trigger_type, status, agent_id, session_id, workflow_id,
      title, input_json, output_json, usage_json, error_text, started_at, ended_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET
      status = excluded.status,
      title = COALESCE(NULLIF(excluded.title, ''), runs.title),
      output_json = excluded.output_json,
      usage_json = excluded.usage_json,
      error_text = excluded.error_text,
      ended_at = excluded.ended_at
  `);
  stmt.run(
    record.runId,
    record.triggerType || 'chat',
    record.status || 'running',
    record.agentId || '',
    record.sessionId || '',
    record.workflowId || '',
    record.title || '',
    JSON.stringify(record.input || {}),
    JSON.stringify(record.output || {}),
    JSON.stringify(record.usage || {}),
    record.errorText || '',
    record.startedAt || Date.now(),
    record.endedAt || null
  );
}

/**
 * 写入或更新一条节点执行步骤记录
 */
function upsertRunStep(step) {
  const db = getAiDb();
  const stmt = db.prepare(`
    INSERT INTO run_steps (
      step_id, run_id, node_id, node_type, status,
      input_json, output_json, error_text, started_at, ended_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(step_id) DO UPDATE SET
      status = excluded.status,
      output_json = excluded.output_json,
      error_text = excluded.error_text,
      ended_at = excluded.ended_at
  `);
  stmt.run(
    step.stepId,
    step.runId,
    step.nodeId,
    step.nodeType,
    step.status || 'running',
    JSON.stringify(step.input || {}),
    JSON.stringify(step.output || {}),
    step.errorText || '',
    step.startedAt || Date.now(),
    step.endedAt || null
  );
}

/**
 * 查询近期执行记录
 */
function listRecentRuns(limit = 30) {
  const db = getAiDb();
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 30));
  const rows = db.prepare(`
    SELECT run_id, trigger_type, status, agent_id, session_id, workflow_id,
           title, usage_json, error_text, started_at, ended_at
    FROM runs
    ORDER BY started_at DESC
    LIMIT ?
  `).all(safeLimit);
  return rows.map((r) => ({
    runId: r.run_id,
    triggerType: r.trigger_type,
    status: r.status,
    agentId: r.agent_id,
    sessionId: r.session_id,
    workflowId: r.workflow_id,
    title: r.title,
    usage: safeParseJson(r.usage_json, {}),
    errorText: r.error_text,
    startedAt: r.started_at,
    endedAt: r.ended_at
  }));
}

/**
 * 查询指定工作流（或全部工作流）的执行历史
 */
function listWorkflowRuns(workflowId = '', limit = 30) {
  const db = getAiDb();
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 30));
  const wfId = String(workflowId || '').trim();
  const rows = wfId
    ? db.prepare(`
        SELECT run_id, trigger_type, status, agent_id, session_id, workflow_id,
               title, input_json, output_json, usage_json, error_text, started_at, ended_at
        FROM runs
        WHERE workflow_id = ?
        ORDER BY started_at DESC
        LIMIT ?
      `).all(wfId, safeLimit)
    : db.prepare(`
        SELECT run_id, trigger_type, status, agent_id, session_id, workflow_id,
               title, input_json, output_json, usage_json, error_text, started_at, ended_at
        FROM runs
        WHERE workflow_id != ''
        ORDER BY started_at DESC
        LIMIT ?
      `).all(safeLimit);

  return rows.map((r) => ({
    runId: r.run_id,
    triggerType: r.trigger_type,
    status: r.status,
    agentId: r.agent_id,
    sessionId: r.session_id,
    workflowId: r.workflow_id,
    title: r.title,
    input: safeParseJson(r.input_json, {}),
    output: safeParseJson(r.output_json, {}),
    usage: safeParseJson(r.usage_json, {}),
    errorText: r.error_text,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    durationMs: r.ended_at && r.started_at ? Math.max(0, r.ended_at - r.started_at) : null
  }));
}

/**
 * 获取单次 Run 及其全部节点执行步骤详情
 */
function getRunDetailWithSteps(runId) {
  const db = getAiDb();
  const r = db.prepare(`
    SELECT run_id, trigger_type, status, agent_id, session_id, workflow_id,
           title, input_json, output_json, usage_json, error_text, started_at, ended_at
    FROM runs
    WHERE run_id = ?
  `).get(String(runId || ''));
  if (!r) return null;

  const stepRows = db.prepare(`
    SELECT step_id, run_id, node_id, node_type, status,
           input_json, output_json, error_text, started_at, ended_at
    FROM run_steps
    WHERE run_id = ?
    ORDER BY started_at ASC
  `).all(r.run_id);

  return {
    runId: r.run_id,
    triggerType: r.trigger_type,
    status: r.status,
    agentId: r.agent_id,
    sessionId: r.session_id,
    workflowId: r.workflow_id,
    title: r.title,
    input: safeParseJson(r.input_json, {}),
    output: safeParseJson(r.output_json, {}),
    usage: safeParseJson(r.usage_json, {}),
    errorText: r.error_text,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    durationMs: r.ended_at && r.started_at ? Math.max(0, r.ended_at - r.started_at) : null,
    steps: stepRows.map((s) => ({
      stepId: s.step_id,
      runId: s.run_id,
      nodeId: s.node_id,
      nodeType: s.node_type,
      status: s.status,
      input: safeParseJson(s.input_json, {}),
      output: safeParseJson(s.output_json, {}),
      errorText: s.error_text,
      startedAt: s.started_at,
      endedAt: s.ended_at,
      durationMs: s.ended_at && s.started_at ? Math.max(0, s.ended_at - s.started_at) : null
    }))
  };
}

function safeParseJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch (_) {
    return fallback;
  }
}

function getDbStatus() {
  const db = getAiDb();
  const runCount = db.prepare('SELECT COUNT(*) AS c FROM runs').get().c;
  const memoryCount = db.prepare('SELECT COUNT(*) AS c FROM memory_docs').get().c;
  const vectorCount = db.prepare('SELECT COUNT(*) AS c FROM memory_vectors').get().c;
  const assetCount = db.prepare('SELECT COUNT(*) AS c FROM media_assets').get().c;
  return {
    ready: true,
    engine: 'node:sqlite',
    fts5Available,
    dbFile: AI_PATHS.dbFile,
    counts: {
      runs: Number(runCount) || 0,
      memoryDocs: Number(memoryCount) || 0,
      memoryVectors: Number(vectorCount) || 0,
      mediaAssets: Number(assetCount) || 0
    }
  };
}

/**
 * 优雅关闭 SQLite 连接并在关闭前执行 WAL checkpoint，防止进程退出留下脏 WAL
 */
function closeAiDb() {
  if (!dbInstance) return;
  try {
    dbInstance.exec('PRAGMA wal_checkpoint(PASSIVE);');
  } catch (_) {}
  try {
    dbInstance.close();
  } catch (_) {}
  dbInstance = null;
}

/**
 * 写入一条本地 AI Gateway 请求账单与 Trace 轨迹记录
 */
function insertGatewayLog(entry = {}) {
  const db = getAiDb();
  const stmt = db.prepare(`
    INSERT INTO gateway_logs (
      trace_id, created_at, client_app, endpoint, requested_model,
      resolved_model_id, resolved_model_name, provider_name, route_rule, fallback_count,
      stream, status_code, ttft_ms, duration_ms,
      prompt_tokens, completion_tokens, cached_tokens, total_tokens,
      estimated_cost_usd, saved_cost_usd, error_text, request_preview, response_preview
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    String(entry.traceId || ''),
    Number(entry.createdAt || Date.now()),
    String(entry.clientApp || '').slice(0, 120),
    String(entry.endpoint || '/v1/chat/completions'),
    String(entry.requestedModel || ''),
    String(entry.resolvedModelId || ''),
    String(entry.resolvedModelName || ''),
    String(entry.providerName || ''),
    String(entry.routeRule || ''),
    Number(entry.fallbackCount || 0),
    entry.stream ? 1 : 0,
    Number(entry.statusCode || 200),
    Number(entry.ttftMs || 0),
    Number(entry.durationMs || 0),
    Number(entry.promptTokens || 0),
    Number(entry.completionTokens || 0),
    Number(entry.cachedTokens || 0),
    Number(entry.totalTokens || 0),
    Number(entry.estimatedCostUsd || 0),
    Number(entry.savedCostUsd || 0),
    String(entry.errorText || '').slice(0, 1000),
    String(entry.requestPreview || '').slice(0, 2000),
    String(entry.responsePreview || '').slice(0, 2000)
  );
}

/**
 * 查询最近的 Gateway Trace 流水
 */
function listGatewayLogs({ limit = 50, model = '', status = '' } = {}) {
  const db = getAiDb();
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const where = [];
  const params = [];
  if (model) {
    where.push('(requested_model LIKE ? OR resolved_model_name LIKE ? OR resolved_model_id = ?)');
    params.push(`%${model}%`, `%${model}%`, model);
  }
  if (status === 'ok') {
    where.push('status_code >= 200 AND status_code < 400');
  } else if (status === 'error') {
    where.push('status_code >= 400');
  }
  const sql = `SELECT * FROM gateway_logs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT ?`;
  params.push(safeLimit);
  return db.prepare(sql).all(...params);
}

/**
 * 聚合统计最近 N 天的 Gateway 用量、Prompt Cache 命中、费用与模型分布
 */
function getGatewayStats(days = 7) {
  const db = getAiDb();
  const safeDays = Math.max(1, Math.min(90, Number(days) || 7));
  const since = Date.now() - safeDays * 86400 * 1000;

  const summary = db.prepare(`
    SELECT
      COUNT(*) AS totalRequests,
      SUM(CASE WHEN status_code >= 200 AND status_code < 400 THEN 1 ELSE 0 END) AS successRequests,
      SUM(CASE WHEN fallback_count > 0 THEN 1 ELSE 0 END) AS fallbackRequests,
      COALESCE(SUM(prompt_tokens), 0) AS promptTokens,
      COALESCE(SUM(completion_tokens), 0) AS completionTokens,
      COALESCE(SUM(cached_tokens), 0) AS cachedTokens,
      COALESCE(SUM(total_tokens), 0) AS totalTokens,
      COALESCE(SUM(estimated_cost_usd), 0) AS totalCostUsd,
      COALESCE(SUM(saved_cost_usd), 0) AS totalSavedUsd,
      COALESCE(AVG(CASE WHEN ttft_ms > 0 THEN ttft_ms END), 0) AS avgTtftMs,
      COALESCE(AVG(CASE WHEN duration_ms > 0 THEN duration_ms END), 0) AS avgDurationMs
    FROM gateway_logs
    WHERE created_at >= ?
  `).get(since) || {};

  const byModel = db.prepare(`
    SELECT
      COALESCE(NULLIF(resolved_model_name, ''), requested_model, 'unknown') AS modelName,
      COUNT(*) AS requests,
      COALESCE(SUM(total_tokens), 0) AS totalTokens,
      COALESCE(SUM(cached_tokens), 0) AS cachedTokens,
      COALESCE(SUM(estimated_cost_usd), 0) AS costUsd,
      COALESCE(AVG(CASE WHEN ttft_ms > 0 THEN ttft_ms END), 0) AS avgTtftMs
    FROM gateway_logs
    WHERE created_at >= ?
    GROUP BY modelName
    ORDER BY totalTokens DESC
    LIMIT 12
  `).all(since);

  const rawRows = db.prepare(`
    SELECT created_at, total_tokens, cached_tokens, estimated_cost_usd, status_code
    FROM gateway_logs
    WHERE created_at >= ?
    ORDER BY created_at ASC
  `).all(since);

  const dayMap = new Map();
  for (const r of rawRows) {
    const d = new Date(Number(r.created_at || 0));
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const cur = dayMap.get(key) || { date: key, requests: 0, errors: 0, totalTokens: 0, cachedTokens: 0, costUsd: 0 };
    cur.requests += 1;
    if (Number(r.status_code) >= 400) cur.errors += 1;
    cur.totalTokens += Number(r.total_tokens || 0);
    cur.cachedTokens += Number(r.cached_tokens || 0);
    cur.costUsd += Number(r.estimated_cost_usd || 0);
    dayMap.set(key, cur);
  }

  return {
    days: safeDays,
    summary: {
      totalRequests: Number(summary.totalRequests || 0),
      successRequests: Number(summary.successRequests || 0),
      fallbackRequests: Number(summary.fallbackRequests || 0),
      promptTokens: Number(summary.promptTokens || 0),
      completionTokens: Number(summary.completionTokens || 0),
      cachedTokens: Number(summary.cachedTokens || 0),
      totalTokens: Number(summary.totalTokens || 0),
      totalCostUsd: Number(Number(summary.totalCostUsd || 0).toFixed(6)),
      totalSavedUsd: Number(Number(summary.totalSavedUsd || 0).toFixed(6)),
      avgTtftMs: Math.round(Number(summary.avgTtftMs || 0)),
      avgDurationMs: Math.round(Number(summary.avgDurationMs || 0))
    },
    byModel,
    daily: Array.from(dayMap.values())
  };
}

function clearGatewayLogs() {
  const db = getAiDb();
  db.prepare('DELETE FROM gateway_logs').run();
}

module.exports = {
  getAiDb,
  closeAiDb,
  getDbStatus,
  upsertRun,
  upsertRunStep,
  listRecentRuns,
  listWorkflowRuns,
  getRunDetailWithSteps,
  insertGatewayLog,
  listGatewayLogs,
  getGatewayStats,
  clearGatewayLogs
};
