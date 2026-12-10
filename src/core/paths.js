/**
 * OmniDesk 2.0 数据目录与路径定义
 * 所有 2.0 个人认知数据统一收敛在 data/ai/ 下（已由 .gitignore 忽略，保证本地隐私安全）
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const AI_DATA_DIR = path.join(DATA_DIR, 'ai');

const AI_PATHS = {
  rootDir: ROOT_DIR,
  dataDir: DATA_DIR,
  aiDataDir: AI_DATA_DIR,
  dbFile: path.join(AI_DATA_DIR, 'omnidesk_ai.db'),
  settingsFile: path.join(AI_DATA_DIR, 'ai-settings.json'),
  userMdFile: path.join(AI_DATA_DIR, 'USER.md'),
  inboxFile: path.join(AI_DATA_DIR, 'inbox.json'),
  promptsFile: path.join(AI_DATA_DIR, 'prompts.json'),
  mcpServersFile: path.join(AI_DATA_DIR, 'mcp-servers.json'),
  customToolsFile: path.join(AI_DATA_DIR, 'custom-tools.json'),
  emailConfigFile: path.join(AI_DATA_DIR, 'email-config.json'),
  emailStateFile: path.join(AI_DATA_DIR, 'email-state.json'),
  gatewayConfigFile: path.join(AI_DATA_DIR, 'gateway.json'),
  channelsConfigFile: path.join(AI_DATA_DIR, 'channels.json'),
  agentsDir: path.join(AI_DATA_DIR, 'agents'),
  skillsDir: path.join(AI_DATA_DIR, 'skills'),
  sessionsDir: path.join(AI_DATA_DIR, 'sessions'),
  mediaDir: path.join(AI_DATA_DIR, 'media'),
  workflowsDir: path.join(AI_DATA_DIR, 'workflows'), // 为 3.0 类 Dify 画布工作流预留
  snapshotsDir: path.join(AI_DATA_DIR, 'snapshots')  // 本地文件修改前快照区，支持一键回滚
};

const DEFAULT_USER_MD = `# 用户画像 (USER.md)

> 此文件记录关于你的长期通用偏好与背景信息，所有小助手在启动时都会按需参考。你可以随时在网页端直接编辑。

## 基本偏好
- 沟通语言：中文
- 回答风格：简洁、直接、注重工程落地

## 技术与工作环境
- 操作系统：Windows
- 常用技术栈：（可在此补充你常用的语言、框架与工具）

## 长期目标与关注点
- （可在此记录你近期关注的项目与偏好，小助手在后台反思时也会提议补充到这里）
`;

/**
 * 原子写入 JSON 文件，防止意外中断与同毫秒并发撞名导致文件损坏
 * 兼容 Windows 下偶发的 EPERM / EBUSY 短暂重命名重试
 */
function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  const tmpFile = `${filePath}.tmp.${suffix}`;
  const payload = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpFile, payload, 'utf8');

  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpFile, filePath);
      return;
    } catch (err) {
      lastErr = err;
      const code = err && err.code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break;
      // 同步短暂退避（避免 Windows 杀毒/句柄短暂占用导致重命名失败）
      const waitUntil = Date.now() + 15 * (attempt + 1);
      while (Date.now() < waitUntil) {}
    }
  }
  try {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  } catch (_) {}
  throw lastErr;
}

/**
 * 安全读取 JSON 文件；若文件存在但内容损坏，自动备份为 .corrupt.<ts> 保留现场，绝不静默丢失数据
 */
function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    try {
      const corruptCopy = `${filePath}.corrupt.${Date.now()}`;
      fs.copyFileSync(filePath, corruptCopy);
      console.error(`[OmniDesk] 检测到损坏 JSON 文件，已自动隔离备份至 ${corruptCopy}: ${err.message}`);
    } catch (_) {}
    return fallback;
  }
}

/**
 * 初始化 2.0 所需的全部本地目录与基础认知文件
 */
function ensureAiDirs() {
  const dirs = [
    AI_PATHS.aiDataDir,
    AI_PATHS.agentsDir,
    AI_PATHS.skillsDir,
    AI_PATHS.sessionsDir,
    AI_PATHS.mediaDir,
    AI_PATHS.workflowsDir,
    AI_PATHS.snapshotsDir
  ];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
  if (!fs.existsSync(AI_PATHS.userMdFile)) {
    fs.writeFileSync(AI_PATHS.userMdFile, DEFAULT_USER_MD, 'utf8');
  }
  if (!fs.existsSync(AI_PATHS.inboxFile)) {
    writeJsonAtomic(AI_PATHS.inboxFile, []);
  }
  if (!fs.existsSync(AI_PATHS.promptsFile)) {
    writeJsonAtomic(AI_PATHS.promptsFile, []);
  }
  if (!fs.existsSync(AI_PATHS.mcpServersFile)) {
    writeJsonAtomic(AI_PATHS.mcpServersFile, []);
  }
  if (!fs.existsSync(AI_PATHS.customToolsFile)) {
    writeJsonAtomic(AI_PATHS.customToolsFile, []);
  }
}

module.exports = {
  AI_PATHS,
  DEFAULT_USER_MD,
  ensureAiDirs,
  writeJsonAtomic,
  readJsonSafe
};
