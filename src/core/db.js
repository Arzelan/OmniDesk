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

module.exports = {
  getAiDb,
  getDbStatus,
  upsertRun,
  upsertRunStep,
  listRecentRuns,
  listWorkflowRuns,
  getRunDetailWithSteps
};
