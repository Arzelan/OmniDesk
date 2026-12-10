/**
 * OmniDesk 2.0 多模态资产引用管理（AssetRef）与异步媒体生成任务队列
 * 所有图片、音频、视频、附件均落盘至 data/ai/media/ 并登记在 SQLite media_assets 表中，
 * 在 2.0 对话与 3.0 画布节点间仅传递轻量 AssetRef 对象，避免巨型 Base64 塞爆内存与日志。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AI_PATHS, ensureAiDirs } = require('./paths');
const { getAiDb } = require('./db');
const { isSafeInlineMime } = require('./security');

const MAX_ASSET_BYTES = 50 * 1024 * 1024;

const MIME_TO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/json': '.json'
};

function guessExt(mimeType, filename = '') {
  const fromName = filename ? path.extname(String(filename)).toLowerCase() : '';
  if (fromName && /^\.[a-z0-9]{1,8}$/.test(fromName)) return fromName;
  return MIME_TO_EXT[String(mimeType || '').toLowerCase()] || '.bin';
}

function toAssetRef(row) {
  if (!row) return null;
  let metadata = {};
  try {
    metadata = JSON.parse(row.metadata_json || '{}');
  } catch (_) {}
  return {
    assetId: row.asset_id,
    mimeType: row.mime_type,
    filename: row.filename,
    sizeBytes: Number(row.size_bytes) || 0,
    sourceType: row.source_type,
    url: `/api/ai/media/${row.asset_id}`,
    metadata,
    createdAt: row.created_at
  };
}

/**
 * 将 Buffer 落盘并登记为标准 AssetRef
 */
function saveAssetFromBuffer(buffer, options = {}) {
  ensureAiDirs();
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length > MAX_ASSET_BYTES) {
    throw new Error(`媒体资产大小超过上限 (${Math.round(MAX_ASSET_BYTES / 1024 / 1024)}MB)`);
  }
  const mimeType = String(options.mimeType || 'application/octet-stream').trim().toLowerCase();
  const assetId = 'ast-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
  const ext = guessExt(mimeType, options.filename);
  const safeName = (options.filename || `${assetId}${ext}`).replace(/[\\/:*?"<>|]/g, '_');
  const diskFilename = `${assetId}${ext}`;
  const localPath = path.join(AI_PATHS.mediaDir, diskFilename);

  fs.writeFileSync(localPath, buf);

  const db = getAiDb();
  const createdAt = Date.now();
  db.prepare(`
    INSERT INTO media_assets (asset_id, mime_type, filename, local_path, size_bytes, source_type, metadata_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    assetId,
    mimeType,
    safeName,
    localPath,
    buf.length,
    options.sourceType || 'upload',
    JSON.stringify(options.metadata || {}),
    createdAt
  );

  return {
    assetId,
    mimeType,
    filename: safeName,
    sizeBytes: buf.length,
    sourceType: options.sourceType || 'upload',
    url: `/api/ai/media/${assetId}`,
    localPath,
    metadata: options.metadata || {},
    createdAt
  };
}

/**
 * 从 Data URL 或纯 Base64 字符串保存资产
 */
function saveAssetFromBase64(base64OrDataUrl, options = {}) {
  let raw = String(base64OrDataUrl || '').trim();
  let mimeType = options.mimeType || 'application/octet-stream';

  const match = raw.match(/^data:([^;]+);base64,(.*)$/s);
  if (match) {
    mimeType = match[1].trim().toLowerCase();
    raw = match[2].trim();
  }
  const buf = Buffer.from(raw, 'base64');
  return saveAssetFromBuffer(buf, { ...options, mimeType });
}

function getAssetRow(assetId) {
  if (!assetId) return null;
  const db = getAiDb();
  return db.prepare('SELECT * FROM media_assets WHERE asset_id = ?').get(String(assetId)) || null;
}

function getAssetRef(assetId) {
  return toAssetRef(getAssetRow(assetId));
}

function readAssetBuffer(assetId) {
  const row = getAssetRow(assetId);
  if (!row || !row.local_path || !fs.existsSync(row.local_path)) return null;
  return {
    ref: toAssetRef(row),
    localPath: row.local_path,
    buffer: fs.readFileSync(row.local_path)
  };
}

function readAssetDataUrl(assetId) {
  const item = readAssetBuffer(assetId);
  if (!item) return null;
  const b64 = item.buffer.toString('base64');
  return {
    ...item.ref,
    base64: b64,
    dataUrl: `data:${item.ref.mimeType};base64,${b64}`
  };
}

function serveAssetStream(req, res, assetId) {
  const row = getAssetRow(assetId);
  if (!row || !row.local_path || !fs.existsSync(row.local_path)) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '媒体资产不存在' }));
    return;
  }
  const rawMime = String(row.mime_type || 'application/octet-stream').trim().toLowerCase();
  const safeInline = isSafeInlineMime(rawMime);
  const safeDlName = String(row.filename || `${assetId}.bin`).replace(/[\r\n"\\]/g, '_');
  res.writeHead(200, {
    'Content-Type': safeInline ? rawMime : 'application/octet-stream',
    'Content-Disposition': `${safeInline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(safeDlName)}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': fs.statSync(row.local_path).size,
    'Cache-Control': 'public, max-age=86400'
  });
  fs.createReadStream(row.local_path).pipe(res);
}

/* ==================== 异步媒体生成任务（生视频 / 异步生图） ==================== */

function createMediaJob(job) {
  const db = getAiDb();
  const now = Date.now();
  const jobId = job.jobId || ('mjob-' + now.toString(36) + '-' + crypto.randomBytes(3).toString('hex'));
  db.prepare(`
    INSERT INTO media_jobs (
      job_id, job_type, model_id, external_task_id, status,
      session_id, run_id, prompt, params_json, result_asset_id, error_text, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    jobId,
    job.jobType || 'video',
    job.modelId || '',
    job.externalTaskId || '',
    job.status || 'pending',
    job.sessionId || '',
    job.runId || '',
    job.prompt || '',
    JSON.stringify(job.params || {}),
    job.resultAssetId || '',
    job.errorText || '',
    now,
    now
  );
  return getMediaJob(jobId);
}

function updateMediaJob(jobId, patch = {}) {
  const cur = getMediaJob(jobId);
  if (!cur) return null;
  const db = getAiDb();
  const updatedAt = Date.now();
  db.prepare(`
    UPDATE media_jobs
    SET external_task_id = ?, status = ?, result_asset_id = ?, error_text = ?, updated_at = ?
    WHERE job_id = ?
  `).run(
    patch.externalTaskId !== undefined ? patch.externalTaskId : cur.externalTaskId,
    patch.status !== undefined ? patch.status : cur.status,
    patch.resultAssetId !== undefined ? patch.resultAssetId : cur.resultAssetId,
    patch.errorText !== undefined ? patch.errorText : cur.errorText,
    updatedAt,
    jobId
  );
  return getMediaJob(jobId);
}

function formatJobRow(row) {
  if (!row) return null;
  let params = {};
  try { params = JSON.parse(row.params_json || '{}'); } catch (_) {}
  return {
    jobId: row.job_id,
    jobType: row.job_type,
    modelId: row.model_id,
    externalTaskId: row.external_task_id,
    status: row.status,
    sessionId: row.session_id,
    runId: row.run_id,
    prompt: row.prompt,
    params,
    resultAssetId: row.result_asset_id,
    resultAsset: row.result_asset_id ? getAssetRef(row.result_asset_id) : null,
    errorText: row.error_text,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function getMediaJob(jobId) {
  const db = getAiDb();
  const row = db.prepare('SELECT * FROM media_jobs WHERE job_id = ?').get(String(jobId));
  return formatJobRow(row);
}

function listMediaJobs(limit = 30) {
  const db = getAiDb();
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 30));
  const rows = db.prepare('SELECT * FROM media_jobs ORDER BY created_at DESC LIMIT ?').all(safeLimit);
  return rows.map(formatJobRow);
}

module.exports = {
  saveAssetFromBuffer,
  saveAssetFromBase64,
  getAssetRef,
  readAssetBuffer,
  readAssetDataUrl,
  serveAssetStream,
  createMediaJob,
  updateMediaJob,
  getMediaJob,
  listMediaJobs
};
