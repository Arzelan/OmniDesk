/**
 * OmniDesk 2.0 本地目录工作区引擎（类 Claude Code / Codex / Pi Agent）
 * 核心安全防线：
 * 1. 严格工作区边界校验（Workspace Jail）：realpath 防路径穿越与符号链接逃逸；
 * 2. 硬编码禁止访问 OmniDesk 自身的 data/ 加密金库目录及 Windows 系统敏感目录；
 * 3. 修改前自动快照（Snapshots）：每次 ws_write / ws_edit 前自动备份原文，支持一键回滚；
 * 4. 6 大极简核心原语：ws_list / ws_read / ws_grep / ws_write / ws_edit / ws_exec。
 */

const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { exec } = require('child_process');
const { AI_PATHS, ensureAiDirs, readJsonSafe, writeJsonAtomic } = require('../core/paths');

const IGNORED_DIRS = new Set([
  '.git', 'node_modules', '.next', 'dist', 'build', '.venv', 'venv', '__pycache__', '.idea', '.vscode'
]);

const HOME_DIR = os.homedir ? os.homedir() : '';
const FORBIDDEN_ROOTS = [
  path.resolve(AI_PATHS.dataDir).toLowerCase(),
  path.resolve(AI_PATHS.rootDir, '.git').toLowerCase(),
  'c:\\windows\\system32',
  'c:\\windows\\syswow64',
  ...(HOME_DIR ? [
    path.resolve(HOME_DIR, '.ssh').toLowerCase(),
    path.resolve(HOME_DIR, '.aws').toLowerCase(),
    path.resolve(HOME_DIR, '.gnupg').toLowerCase()
  ] : [])
];

/**
 * 判断某路径是否命中系统/金库受保护目录（兼容不存在的路径做前缀检查）
 */
function isForbiddenPath(targetPath) {
  const raw = String(targetPath || '').trim();
  if (!raw) return false;
  let candidate = path.resolve(raw);
  try {
    if (fs.existsSync(candidate)) {
      candidate = fs.realpathSync(candidate);
    }
  } catch (_) {}
  const lower = candidate.toLowerCase();
  for (const forb of FORBIDDEN_ROOTS) {
    if (lower === forb || lower.startsWith(forb + path.sep)) {
      return true;
    }
  }
  return false;
}

/**
 * 校验工作区根目录是否合法
 */
function validateWorkspaceRoot(workspaceDir) {
  const raw = String(workspaceDir || '').trim();
  if (!raw) throw new Error('当前会话尚未绑定本地工作区目录');
  const resolved = path.resolve(raw);
  if (!fs.existsSync(resolved)) {
    throw new Error(`工作区目录不存在: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`工作区路径不是目录: ${resolved}`);
  }
  const realRoot = fs.realpathSync(resolved);
  const lowerRoot = realRoot.toLowerCase();
  for (const forb of FORBIDDEN_ROOTS) {
    if (lowerRoot === forb || lowerRoot.startsWith(forb + path.sep)) {
      throw new Error(`安全策略禁止将该敏感目录设为工作区: ${realRoot}`);
    }
  }
  return realRoot;
}

/**
 * 将相对或绝对目标路径严格限定在 workspaceRoot 内部（防 ../ 与符号链接逃逸）
 */
function resolveSafePath(workspaceDir, targetPath = '.') {
  const realRoot = validateWorkspaceRoot(workspaceDir);
  const rawTarget = String(targetPath || '.').trim() || '.';
  const candidate = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(realRoot, rawTarget);

  // 找到最近存在的祖先目录做 realpath 校验，防符号链接跳出沙箱
  let probe = candidate;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const realProbe = fs.existsSync(probe) ? fs.realpathSync(probe) : probe;
  const relProbe = path.relative(realRoot, realProbe);
  if (relProbe.startsWith('..') || path.isAbsolute(relProbe)) {
    throw new Error(`越界访问已被沙箱拦截: ${rawTarget} 不在工作区 ${realRoot} 内`);
  }

  const finalPath = path.resolve(realProbe, path.relative(probe, candidate));
  const lowerFinal = finalPath.toLowerCase();
  for (const forb of FORBIDDEN_ROOTS) {
    if (lowerFinal === forb || lowerFinal.startsWith(forb + path.sep)) {
      throw new Error(`安全策略禁止访问受保护目录: ${finalPath}`);
    }
  }
  return { realRoot, fullPath: finalPath, relPath: path.relative(realRoot, finalPath) || '.' };
}

/**
 * 零依赖轻量行级 Unified Diff 预览生成（用于前端审批卡片展示）
 */
function computeSimpleDiff(oldText, newText, maxLines = 120) {
  const oldLines = String(oldText || '').split(/\r?\n/);
  const newLines = String(newText || '').split(/\r?\n/);

  // 找公共前后缀，缩小展示范围
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start++;
  }
  let endOld = oldLines.length - 1;
  let endNew = newLines.length - 1;
  while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) {
    endOld--;
    endNew--;
  }

  const out = [];
  const ctxBefore = Math.max(0, start - 2);
  if (ctxBefore > 0) out.push(`@@ 第 ${start + 1} 行附近 @@`);
  for (let i = ctxBefore; i < start; i++) out.push(`  ${oldLines[i]}`);
  for (let i = start; i <= endOld; i++) out.push(`- ${oldLines[i]}`);
  for (let i = start; i <= endNew; i++) out.push(`+ ${newLines[i]}`);
  const ctxAfter = Math.min(oldLines.length - 1, endOld + 2);
  for (let i = endOld + 1; i <= ctxAfter; i++) out.push(`  ${oldLines[i]}`);

  if (out.length > maxLines) {
    return out.slice(0, maxLines).join('\n') + `\n... (Diff 共 ${out.length} 行，已截断展示)`;
  }
  return out.join('\n') || '（无内容变化）';
}

/* ==================== 修改前自动快照与一键回滚 ==================== */
function createFileSnapshot({ sessionId = '', runId = '', workspaceDir = '', filePath, relPath = '' }) {
  ensureAiDirs();
  const existedBefore = fs.existsSync(filePath);
  const originalContent = existedBefore ? fs.readFileSync(filePath, 'utf8') : '';
  const snapshotId = 'snap-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const record = {
    snapshotId,
    sessionId,
    runId,
    workspaceDir,
    filePath,
    relPath: relPath || path.basename(filePath),
    existedBefore,
    originalContent,
    restoredAt: 0,
    createdAt: Date.now()
  };
  writeJsonAtomic(path.join(AI_PATHS.snapshotsDir, `${snapshotId}.json`), record);
  return { snapshotId, relPath: record.relPath, existedBefore, createdAt: record.createdAt };
}

function listSnapshots(sessionId = '', limit = 30) {
  ensureAiDirs();
  const files = fs.readdirSync(AI_PATHS.snapshotsDir).filter((f) => f.endsWith('.json'));
  const list = [];
  for (const f of files) {
    const rec = readJsonSafe(path.join(AI_PATHS.snapshotsDir, f), null);
    if (!rec) continue;
    if (sessionId && rec.sessionId !== sessionId) continue;
    list.push({
      snapshotId: rec.snapshotId,
      sessionId: rec.sessionId,
      runId: rec.runId,
      workspaceDir: rec.workspaceDir,
      filePath: rec.filePath,
      relPath: rec.relPath,
      existedBefore: rec.existedBefore,
      restoredAt: rec.restoredAt || 0,
      createdAt: rec.createdAt
    });
  }
  return list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, limit);
}

function restoreSnapshot(snapshotId) {
  const safeId = String(snapshotId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const snapFile = path.join(AI_PATHS.snapshotsDir, `${safeId}.json`);
  const rec = readJsonSafe(snapFile, null);
  if (!rec) throw new Error('快照不存在');

  // 二次校验路径仍在原工作区边界内
  resolveSafePath(rec.workspaceDir, rec.filePath);

  if (rec.existedBefore) {
    const dir = path.dirname(rec.filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(rec.filePath, rec.originalContent || '', 'utf8');
  } else if (fs.existsSync(rec.filePath)) {
    fs.unlinkSync(rec.filePath);
  }
  rec.restoredAt = Date.now();
  writeJsonAtomic(snapFile, rec);
  return { ok: true, snapshotId: rec.snapshotId, relPath: rec.relPath, action: rec.existedBefore ? 'restored' : 'deleted_new_file' };
}

/* ==================== 6 大工作区核心原语实现 ==================== */
function listDirectoryTree(workspaceDir, subPath = '.', maxDepth = 3) {
  const { realRoot, fullPath } = resolveSafePath(workspaceDir, subPath);
  if (!fs.existsSync(fullPath)) throw new Error(`路径不存在: ${subPath}`);
  const depthLimit = Math.max(1, Math.min(5, Number(maxDepth) || 3));
  const items = [];

  function walk(dir, depth) {
    if (items.length >= 200) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (items.length >= 200) break;
      if (ent.isDirectory() && IGNORED_DIRS.has(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      const rel = path.relative(realRoot, abs).replace(/\\/g, '/');
      items.push({ path: rel, type: ent.isDirectory() ? 'dir' : 'file' });
      if (ent.isDirectory() && depth < depthLimit) {
        walk(abs, depth + 1);
      }
    }
  }

  walk(fullPath, 1);
  return { workspaceDir: realRoot, count: items.length, truncated: items.length >= 200, items };
}

function readWorkspaceFile(workspaceDir, filePath, startLine = 1, endLine = 200) {
  const { fullPath, relPath } = resolveSafePath(workspaceDir, filePath);
  if (!fs.existsSync(fullPath)) throw new Error(`文件不存在: ${relPath}`);
  const stat = fs.statSync(fullPath);
  if (stat.isDirectory()) throw new Error(`目标是目录而非文件: ${relPath}`);
  if (stat.size > 2 * 1024 * 1024) throw new Error(`文件超过 2MB 上限 (${Math.round(stat.size / 1024)}KB)，请缩小读取范围`);

  const lines = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/);
  const s = Math.max(1, Number(startLine) || 1);
  const e = Math.min(lines.length, Math.max(s, Number(endLine) || (s + 199)));
  const numbered = lines.slice(s - 1, e).map((l, idx) => `${s + idx}: ${l}`).join('\n');
  return {
    path: relPath.replace(/\\/g, '/'),
    totalLines: lines.length,
    startLine: s,
    endLine: e,
    content: numbered
  };
}

function grepWorkspace(workspaceDir, query, subPath = '.') {
  const q = String(query || '').trim();
  if (!q) throw new Error('搜索关键词不能为空');
  const { realRoot, fullPath } = resolveSafePath(workspaceDir, subPath);
  const qLower = q.toLowerCase();
  const matches = [];

  function walk(dir) {
    if (matches.length >= 60) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (matches.length >= 60) break;
      if (ent.isDirectory()) {
        if (!IGNORED_DIRS.has(ent.name)) walk(path.join(dir, ent.name));
        continue;
      }
      const abs = path.join(dir, ent.name);
      try {
        const stat = fs.statSync(abs);
        if (stat.size > 512 * 1024) continue;
        const buf = fs.readFileSync(abs);
        if (buf.includes(0)) continue; // 跳过二进制文件
        const lines = buf.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(qLower)) {
            matches.push({
              path: path.relative(realRoot, abs).replace(/\\/g, '/'),
              line: i + 1,
              text: lines[i].trim().slice(0, 240)
            });
            if (matches.length >= 60) break;
          }
        }
      } catch (_) {}
    }
  }

  walk(fullPath);
  return { query: q, count: matches.length, truncated: matches.length >= 60, matches };
}

function prepareWritePreview(workspaceDir, filePath, content) {
  const { realRoot, fullPath, relPath } = resolveSafePath(workspaceDir, filePath);
  const existed = fs.existsSync(fullPath);
  const oldContent = existed ? fs.readFileSync(fullPath, 'utf8') : '';
  const newContent = String(content ?? '');
  return {
    realRoot,
    fullPath,
    relPath: relPath.replace(/\\/g, '/'),
    existed,
    diff: computeSimpleDiff(oldContent, newContent)
  };
}

function writeWorkspaceFile(workspaceDir, filePath, content, meta = {}) {
  const preview = prepareWritePreview(workspaceDir, filePath, content);
  const snap = createFileSnapshot({
    sessionId: meta.sessionId || '',
    runId: meta.runId || '',
    workspaceDir: preview.realRoot,
    filePath: preview.fullPath,
    relPath: preview.relPath
  });
  const dir = path.dirname(preview.fullPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(preview.fullPath, String(content ?? ''), 'utf8');
  return {
    ok: true,
    path: preview.relPath,
    existedBefore: preview.existed,
    snapshotId: snap.snapshotId,
    diff: preview.diff
  };
}

function prepareEditPreview(workspaceDir, filePath, target, replacement) {
  const { realRoot, fullPath, relPath } = resolveSafePath(workspaceDir, filePath);
  if (!fs.existsSync(fullPath)) throw new Error(`待编辑文件不存在: ${relPath}`);
  const oldContent = fs.readFileSync(fullPath, 'utf8');
  const targetStr = String(target || '');
  if (!targetStr) throw new Error('target 不能为空');
  if (!oldContent.includes(targetStr)) {
    throw new Error(`在文件 ${relPath} 中未找到精确匹配的 target 片段，请先用 ws_read 核对文件内容`);
  }
  const newContent = oldContent.split(targetStr).join(String(replacement ?? ''));
  return {
    realRoot,
    fullPath,
    relPath: relPath.replace(/\\/g, '/'),
    newContent,
    diff: computeSimpleDiff(oldContent, newContent)
  };
}

function editWorkspaceFile(workspaceDir, filePath, target, replacement, meta = {}) {
  const preview = prepareEditPreview(workspaceDir, filePath, target, replacement);
  const snap = createFileSnapshot({
    sessionId: meta.sessionId || '',
    runId: meta.runId || '',
    workspaceDir: preview.realRoot,
    filePath: preview.fullPath,
    relPath: preview.relPath
  });
  fs.writeFileSync(preview.fullPath, preview.newContent, 'utf8');
  return {
    ok: true,
    path: preview.relPath,
    snapshotId: snap.snapshotId,
    diff: preview.diff
  };
}

function execWorkspaceCommand(workspaceDir, command, timeoutMs = 30000) {
  const realRoot = validateWorkspaceRoot(workspaceDir);
  const cmd = String(command || '').trim();
  if (!cmd) throw new Error('执行命令不能为空');
  const safeTimeout = Math.max(1000, Math.min(120000, Number(timeoutMs) || 30000));

  return new Promise((resolve) => {
    const startMs = Date.now();
    exec(cmd, { cwd: realRoot, timeout: safeTimeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        cwd: realRoot,
        command: cmd,
        exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        timedOut: Boolean(err && err.killed),
        durationMs: Date.now() - startMs,
        stdout: String(stdout || '').slice(0, 8000),
        stderr: String(stderr || '').slice(0, 4000)
      });
    });
  });
}

/**
 * 返回 6 大工作区工具标准描述（当会话绑定了 workspaceDir 时自动注入）
 */
const WORKSPACE_TOOL_SPECS = [
  {
    name: 'ws_list',
    source: 'workspace',
    category: '本地工作区',
    permissionLevel: 'L0',
    description: '列出当前授权工作区内的目录与文件树（自动忽略 .git / node_modules）',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对路径，默认 "."' },
        depth: { type: 'number', description: '递归深度 1~5，默认 3' }
      }
    }
  },
  {
    name: 'ws_read',
    source: 'workspace',
    category: '本地工作区',
    permissionLevel: 'L0',
    description: '按行范围读取当前工作区内的文件内容（带行号）',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件相对路径' },
        startLine: { type: 'number', description: '起始行号，默认 1' },
        endLine: { type: 'number', description: '结束行号，默认 200' }
      },
      required: ['path']
    }
  },
  {
    name: 'ws_grep',
    source: 'workspace',
    category: '本地工作区',
    permissionLevel: 'L0',
    description: '在当前工作区文本文件中递归搜索关键词，返回匹配文件路径与行号',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        path: { type: 'string', description: '搜索子目录，默认 "."' }
      },
      required: ['query']
    }
  },
  {
    name: 'ws_write',
    source: 'workspace',
    category: '本地工作区',
    permissionLevel: 'L1',
    description: '在当前工作区内新建或覆写文件（写入前自动生成 Diff 审批与快照备份）',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标文件相对路径' },
        content: { type: 'string', description: '完整文件内容' }
      },
      required: ['path', 'content']
    }
  },
  {
    name: 'ws_edit',
    source: 'workspace',
    category: '本地工作区',
    permissionLevel: 'L1',
    description: '精准编辑当前工作区内的已有文件（将精确匹配的 target 替换为 replacement，写入前自动快照）',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标文件相对路径' },
        target: { type: 'string', description: '原文中需替换的精确文本片段' },
        replacement: { type: 'string', description: '替换后的新文本' }
      },
      required: ['path', 'target', 'replacement']
    }
  },
  {
    name: 'ws_exec',
    source: 'workspace',
    category: '本地工作区',
    permissionLevel: 'L2',
    description: '在当前工作区目录下执行本地命令行（支持构建、测试、git 等；高危命令需人工审批）',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令字符串' },
        timeoutMs: { type: 'number', description: '超时时间毫秒，默认 30000' }
      },
      required: ['command']
    }
  }
];

module.exports = {
  WORKSPACE_TOOL_SPECS,
  isForbiddenPath,
  validateWorkspaceRoot,
  resolveSafePath,
  computeSimpleDiff,
  createFileSnapshot,
  listSnapshots,
  restoreSnapshot,
  listDirectoryTree,
  readWorkspaceFile,
  grepWorkspace,
  prepareWritePreview,
  writeWorkspaceFile,
  prepareEditPreview,
  editWorkspaceFile,
  execWorkspaceCommand
};
