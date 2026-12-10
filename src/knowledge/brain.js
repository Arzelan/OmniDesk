/**
 * OmniDesk 个人第二大脑引擎（全站 Local RAG + Zettelkasten 自动双链推荐 + 网页剪藏闭环）
 * - 将随手记（data/memos.json）、网页剪藏统一纳入 SQLite memory_docs / FTS5 混合索引
 * - 提供无外部依赖的中英文关键词与标签抽取，实时计算与历史笔记的相关性（自动双链推荐）
 * - 供网页端、Agent 内置工具（brain_search）与 Chrome 浏览器剪藏插件统一调用
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AI_PATHS, readJsonSafe, writeJsonAtomic } = require('../core/paths');
const { getAiDb } = require('../core/db');
const { assertSafeExternalUrl } = require('../core/security');

const MEMOS_FILE = path.join(AI_PATHS.dataDir, 'memos.json');
const MEMO_FILES_DIR = path.join(AI_PATHS.dataDir, 'memo-files');

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'have', 'your', 'about', 'http', 'https', 'www', 'com',
  '一个', '我们', '你们', '他们', '可以', '已经', '因为', '所以', '但是', '如果', '这个', '那个', '进行', '使用', '需要', '通过', '以及', '相关'
]);

function extractTagsFromText(text = '') {
  const tags = new Set();
  const re = /(?:^|\s)#([^\s#，。！？、；："'()（）【】<>]{1,40})/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    if (m[1]) tags.add(m[1].trim());
  }
  return Array.from(tags);
}

/**
 * 提取中英文核心词元（用于轻量 Zettelkasten 相似度与 FTS5 兜底检索）
 */
function extractKeywords(text = '', maxCount = 16) {
  const clean = String(text || '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[#*_`~>\[\](){}<>|\\/-]/g, ' ');
  const freq = new Map();

  // 英文/数字词元
  const enMatches = clean.toLowerCase().match(/[a-z0-9]{2,24}/g) || [];
  for (const w of enMatches) {
    if (STOP_WORDS.has(w)) continue;
    freq.set(w, (freq.get(w) || 0) + 2);
  }

  // 中文连续片段切分 2-gram 与完整短词
  const zhChunks = clean.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const chunk of zhChunks) {
    if (chunk.length <= 4 && !STOP_WORDS.has(chunk)) {
      freq.set(chunk, (freq.get(chunk) || 0) + 3);
    }
    for (let i = 0; i < chunk.length - 1; i++) {
      const bi = chunk.slice(i, i + 2);
      if (!STOP_WORDS.has(bi)) {
        freq.set(bi, (freq.get(bi) || 0) + 1);
      }
    }
  }

  return Array.from(freq.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxCount)
    .map(([k]) => k);
}

/**
 * 将单条随手记写入 SQLite memory_docs + FTS5（如果 FTS5 可用）
 */
function upsertMemoToIndex(memo) {
  if (!memo || !memo.id || !memo.content) return false;
  const db = getAiDb();
  const docId = `memo:${memo.id}`;
  const content = String(memo.content || '').trim();
  if (!content) return false;

  const firstLine = content.split(/\r?\n/)[0].replace(/^#+\s*/, '').trim();
  const title = firstLine.slice(0, 80) || `随手记 ${memo.date || ''}`;
  const tags = Array.isArray(memo.tags) && memo.tags.length ? memo.tags : extractTagsFromText(content);
  const sourceType = tags.includes('网页剪藏') ? 'web_clip' : 'memo';
  const updatedAt = Number(memo.updatedAt || memo.createdAt || Date.now());

  db.prepare(`
    INSERT INTO memory_docs (doc_id, agent_id, source_type, source_ref, title, content, tags, updated_at)
    VALUES (?, 'global', ?, ?, ?, ?, ?, ?)
    ON CONFLICT(doc_id) DO UPDATE SET
      source_type = excluded.source_type,
      title = excluded.title,
      content = excluded.content,
      tags = excluded.tags,
      updated_at = excluded.updated_at
  `).run(docId, sourceType, String(memo.id), title, content, tags.join(','), updatedAt);

  try {
    db.prepare('DELETE FROM memory_fts WHERE doc_id = ?').run(docId);
    db.prepare('INSERT INTO memory_fts (doc_id, title, content, tags) VALUES (?, ?, ?, ?)').run(
      docId,
      title,
      content,
      tags.join(' ')
    );
  } catch (_) {}
  return true;
}

/**
 * 全量同步 data/memos.json 到第二大脑统一索引
 */
function syncKnowledgeIndex(memosOverride = null) {
  const memos = Array.isArray(memosOverride) ? memosOverride : readJsonSafe(MEMOS_FILE, []);
  let indexed = 0;
  for (const m of Array.isArray(memos) ? memos : []) {
    if (upsertMemoToIndex(m)) indexed++;
  }
  return { indexed, totalMemos: Array.isArray(memos) ? memos.length : 0 };
}

/**
 * 全站第二大脑混合搜索（覆盖随手记、网页剪藏、长期记忆、每日日志与历史会话）
 */
function searchSecondBrain(query, { limit = 10, sourceTypes = null } = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const db = getAiDb();
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 10));
  const keywords = extractKeywords(q, 8);
  const terms = keywords.length ? keywords : [q];

  const rows = db.prepare(`
    SELECT doc_id, source_type, source_ref, title, content, tags, updated_at
    FROM memory_docs
    ORDER BY updated_at DESC
    LIMIT 600
  `).all();

  const typeSet = Array.isArray(sourceTypes) && sourceTypes.length ? new Set(sourceTypes) : null;
  const scored = [];
  const qLower = q.toLowerCase();

  for (const row of rows) {
    if (typeSet && !typeSet.has(row.source_type)) continue;
    const hay = `${row.title || ''}\n${row.tags || ''}\n${row.content || ''}`.toLowerCase();
    let score = 0;
    if (hay.includes(qLower)) score += 10;
    for (const term of terms) {
      if (hay.includes(term.toLowerCase())) {
        score += term.length >= 3 ? 3 : 1.5;
      }
    }
    if (score <= 0) continue;
    // 随手记、网页剪藏与长期记忆加权
    const weight = row.source_type === 'memo' || row.source_type === 'web_clip' ? 1.25
      : row.source_type === 'long_term' || row.source_type === 'user_profile' ? 1.2
      : 1.0;
    scored.push({
      docId: row.doc_id,
      sourceType: row.source_type,
      sourceRef: row.source_ref,
      title: row.title,
      snippet: String(row.content || '').slice(0, 260),
      tags: String(row.tags || '').split(',').filter(Boolean),
      updatedAt: row.updated_at,
      score: Number((score * weight).toFixed(2))
    });
  }

  scored.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
  return scored.slice(0, safeLimit);
}

/**
 * Zettelkasten 自动双链推荐：根据输入文本与标签，找出最相关的 3~5 条历史笔记
 */
function findRelatedNotes(text, { excludeMemoId = '', limit = 5, memosOverride = null } = {}) {
  const inputTags = new Set(extractTagsFromText(text).map((t) => t.toLowerCase()));
  const inputKeywords = new Set(extractKeywords(text, 18));
  if (inputTags.size === 0 && inputKeywords.size === 0) return [];

  const memos = Array.isArray(memosOverride) ? memosOverride : readJsonSafe(MEMOS_FILE, []);
  const results = [];

  for (const m of Array.isArray(memos) ? memos : []) {
    if (!m || !m.id || m.id === excludeMemoId) continue;
    const content = String(m.content || '');
    if (!content.trim()) continue;

    const mTags = (Array.isArray(m.tags) && m.tags.length ? m.tags : extractTagsFromText(content))
      .map((t) => t.toLowerCase());
    const mKeywords = new Set(extractKeywords(content, 24));

    const matchedTags = mTags.filter((t) => inputTags.has(t));
    const matchedWords = [];
    for (const kw of inputKeywords) {
      if (mKeywords.has(kw)) matchedWords.push(kw);
    }

    const score = matchedTags.length * 4 + matchedWords.length * 1.5;
    if (score < 2) continue;

    const firstLine = content.split(/\r?\n/)[0].replace(/^#+\s*/, '').trim();
    results.push({
      id: m.id,
      date: m.date || '',
      title: firstLine.slice(0, 60) || '历史随手记',
      snippet: content.slice(0, 180),
      matchedTags,
      matchedKeywords: matchedWords.slice(0, 6),
      score: Number(score.toFixed(2))
    });
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, Math.max(1, Math.min(10, Number(limit) || 5)));
}

/**
 * 将剪藏附带的图片（http(s) URL 或 data:image/*）安全下载落盘到 data/memo-files/
 * 并生成与随手记完全一致的 attachment 对象，支持灯箱预览与防防盗链
 */
async function localizeClippedImages(images = [], refererUrl = '', { memoFilesDir = MEMO_FILES_DIR } = {}) {
  if (!Array.isArray(images) || images.length === 0) return { attachments: [], urlMap: new Map(), fallbackMdLines: [] };
  if (!fs.existsSync(memoFilesDir)) fs.mkdirSync(memoFilesDir, { recursive: true });

  const attachments = [];
  const urlMap = new Map(); // 原图 URL -> 本地 /api/memo-files/... URL
  const fallbackMdLines = [];
  const extByMime = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/avif': '.avif'
  };

  for (const rawItem of images.slice(0, 12)) {
    const imgUrl = typeof rawItem === 'string' ? rawItem.trim() : String(rawItem?.url || '').trim();
    const alt = typeof rawItem === 'object' ? String(rawItem?.alt || '').trim().slice(0, 60) : '';
    if (!imgUrl) continue;

    try {
      let buf = null;
      let mime = 'image/png';

      if (imgUrl.startsWith('data:image/')) {
        const m = imgUrl.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
        if (!m || m[1].toLowerCase().includes('svg')) continue;
        mime = m[1].toLowerCase();
        buf = Buffer.from(m[2], 'base64');
      } else if (/^https?:\/\//i.test(imgUrl)) {
        await assertSafeExternalUrl(imgUrl, { allowPrivateNetwork: false, selfPort: Number(process.env.PORT || 3456) });
        const headers = {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*,*/*;q=0.5'
        };
        if (refererUrl && /^https?:\/\//i.test(refererUrl)) {
          try {
            const refU = new URL(refererUrl);
            headers.Referer = `${refU.protocol}//${refU.host}/`;
          } catch (_) {}
        }
        const resp = await fetch(imgUrl, { headers, signal: AbortSignal.timeout(8000) });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const ct = String(resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (!ct.startsWith('image/') || ct.includes('svg')) throw new Error('非安全图片类型');
        const arrBuf = await resp.arrayBuffer();
        buf = Buffer.from(arrBuf);
        mime = ct;
      } else {
        continue;
      }

      if (!buf || buf.length < 64 || buf.length > 8 * 1024 * 1024) continue;
      const ext = extByMime[mime] || '.jpg';
      const savedName = `clip-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}${ext}`;
      fs.writeFileSync(path.join(memoFilesDir, savedName), buf);
      const localUrl = `/api/memo-files/${savedName}`;
      urlMap.set(imgUrl, localUrl);
      attachments.push({
        id: 'att_' + Date.now().toString(36) + '_' + crypto.randomBytes(2).toString('hex'),
        name: alt ? `${alt}${ext}` : savedName,
        url: localUrl,
        mime,
        size: buf.length,
        isImage: true
      });
    } catch (_) {
      // 下载失败优雅降级为外链 Markdown，绝不阻塞剪藏
      if (/^https?:\/\//i.test(imgUrl)) {
        fallbackMdLines.push(`![${alt || '图片'}](${imgUrl})`);
      }
    }
  }

  return { attachments, urlMap, fallbackMdLines };
}

/**
 * 接收来自 Chrome 剪藏插件或外部的网页剪藏，落盘为随手记（保留 Markdown + 原位图片本地化）+ 同步索引 + 返回 Zettelkasten 双链推荐
 */
async function clipWebPage(payload = {}, { memosFile = MEMOS_FILE, memoFilesDir = MEMO_FILES_DIR } = {}) {
  const title = String(payload.title || '网页剪藏').trim().slice(0, 160);
  const url = String(payload.url || '').trim();
  let selection = String(payload.selection || payload.content || '').trim().slice(0, 18000);
  const note = String(payload.note || '').trim().slice(0, 2000);
  const extraTags = Array.isArray(payload.tags)
    ? payload.tags
    : String(payload.tags || '').split(/[\s,，]+/).filter(Boolean);

  const { attachments, urlMap, fallbackMdLines } = await localizeClippedImages(payload.images, url, { memoFilesDir });

  // 将 Markdown 正文中原位嵌入的外链图片 URL 自动替换为本地缓存路径，保留图文混排且永不失效
  if (selection && urlMap.size > 0) {
    for (const [origUrl, localUrl] of urlMap.entries()) {
      selection = selection.split(origUrl).join(localUrl);
    }
  }

  const tagSet = new Set(['网页剪藏', ...extraTags.map((t) => String(t).replace(/^#/, '').trim()).filter(Boolean)]);
  const tagLine = Array.from(tagSet).map((t) => `#${t}`).join(' ');

  const lines = [`### ${title}`];
  if (url) lines.push(`> 来源：${url}`);
  if (note) lines.push('', note);
  if (selection) lines.push('', selection);
  // 仅追加未在 Markdown 正文中出现过的降级外链图
  const extraFallback = fallbackMdLines.filter((line) => !selection.includes(line));
  if (extraFallback.length) lines.push('', ...extraFallback);
  lines.push('', tagLine);

  const fullContent = lines.join('\n').trim();
  const now = new Date();
  const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  const memo = {
    id: 'memo_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex'),
    date: dateStr,
    content: fullContent,
    tags: Array.from(tagSet),
    pinned: false,
    attachments,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };

  const list = readJsonSafe(memosFile, []);
  const nextList = Array.isArray(list) ? [memo, ...list] : [memo];
  writeJsonAtomic(memosFile, nextList);

  try {
    upsertMemoToIndex(memo);
  } catch (_) {}

  const relatedNotes = findRelatedNotes(fullContent, {
    excludeMemoId: memo.id,
    limit: 5,
    memosOverride: nextList
  });

  return { memo, relatedNotes };
}

module.exports = {
  extractTagsFromText,
  extractKeywords,
  upsertMemoToIndex,
  syncKnowledgeIndex,
  searchSecondBrain,
  findRelatedNotes,
  clipWebPage
};
