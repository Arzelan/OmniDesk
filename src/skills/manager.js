/**
 * OmniDesk 2.0 Skill 管理系统（借鉴 Hermes Agent `agentskills.io` 规范）
 * - 标准存储结构：data/ai/skills/<slug>/SKILL.md（YAML Frontmatter + Markdown SOP 正文）
 * - 渐进式披露（Progressive Disclosure）：System Prompt 仅列 Skill 名称与一句话简介，模型按需通过 skill_view 加载全文
 * - 审计账本与一键回滚：所有创建/编辑/Patch 均记录到 data/ai/skills/.curator_ledger.jsonl
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AI_PATHS, ensureAiDirs } = require('../core/paths');
const { readAiSettings } = require('../core/ai-settings');

const LEDGER_FILE = path.join(AI_PATHS.skillsDir, '.curator_ledger.jsonl');

const STARTER_SKILLS = [
  {
    slug: 'code-review-sop',
    name: '生产级代码审查 SOP',
    description: '对本地代码库或代码片段进行安全性、边界条件、性能与可维护性系统化审查的标准流程',
    scope: 'global',
    status: 'active',
    body: `# 生产级代码审查标准流程

## 适用场景
当用户要求审查本地目录代码、PR 改动或重构某个模块时使用。

## 执行步骤
1. 若已绑定工作区，先使用 \`ws_list\` 与 \`ws_read\` 了解相关模块上下文，切忌脱离上下文盲评。
2. 按以下 4 个维度逐一核查：
   - **安全与权限边界**：路径穿越、注入风险、敏感密钥泄露、异常处理；
   - **正确性与并发**：空值/边界值、异步竞态、资源释放；
   - **架构可维护性**：职责是否单一、是否存在超大单文件堆砌；
   - **性能与可观测性**：关键路径日志是否完整、是否存在无界循环或内存增长。
3. 输出中文审查报告：按「严重问题 / 改进建议 / 参考代码」三段呈现。
`
  },
  {
    slug: 'daily-briefing-sop',
    name: '个人每日简报与待办梳理',
    description: '联动 OmniDesk 1.0 随手记、定时提醒与订阅账单，生成简洁清晰的今日行动简报',
    scope: 'global',
    status: 'active',
    body: `# 个人每日简报 SOP

## 适用场景
当用户询问“今天有什么安排”、“帮我梳理近期待办”或进行每日复盘时使用。

## 执行步骤
1. 依次调用 \`omnidesk_current_time\`、\`omnidesk_list_reminders\`、\`omnidesk_search_memos\` 与 \`omnidesk_list_subscriptions\` 获取最新真实数据。
2. 过滤出今天及未来 3 天内即将触发的提醒与临期订阅。
3. 从近期随手记中提取未勾选的 \`- [ ]\` 待办事项。
4. 以「今日必做 / 临期提醒 / 随手记待办跟进」三个清晰板块输出中文简报。
`
  }
];

function sanitizeSlug(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

/**
 * 轻量解析 SKILL.md 的 YAML frontmatter 与正文
 */
function parseSkillMd(rawText, fallbackSlug = '') {
  const text = String(rawText || '');
  const meta = {
    slug: fallbackSlug,
    name: fallbackSlug,
    description: '',
    scope: 'global',
    status: 'active'
  };
  let body = text;

  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fmMatch) {
    const yamlBlock = fmMatch[1];
    body = fmMatch[2].trim();
    for (const line of yamlBlock.split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
      if (k in meta) meta[k] = v;
    }
  }
  if (!meta.name) meta.name = fallbackSlug;
  return { ...meta, body, raw: text };
}

function buildSkillMd({ name, description, scope = 'global', status = 'active', body = '' }) {
  return [
    '---',
    `name: ${String(name || '').replace(/\r?\n/g, ' ').trim()}`,
    `description: ${String(description || '').replace(/\r?\n/g, ' ').trim()}`,
    `scope: ${scope || 'global'}`,
    `status: ${status || 'active'}`,
    '---',
    '',
    String(body || '').trim(),
    ''
  ].join('\n');
}

function appendLedger(entry) {
  ensureAiDirs();
  const record = {
    entryId: 'led-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex'),
    ts: Date.now(),
    ...entry
  };
  fs.appendFileSync(LEDGER_FILE, JSON.stringify(record) + '\n', 'utf8');
  return record;
}

function listLedger(slug = '', limit = 30) {
  if (!fs.existsSync(LEDGER_FILE)) return [];
  const lines = fs.readFileSync(LEDGER_FILE, 'utf8').split('\n').filter((l) => l.trim());
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    try {
      const rec = JSON.parse(lines[i]);
      if (slug && rec.slug !== slug) continue;
      out.push(rec);
    } catch (_) {}
  }
  return out;
}

function ensureStarterSkills() {
  ensureAiDirs();
  const dirs = fs.readdirSync(AI_PATHS.skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (dirs.length === 0) {
    for (const s of STARTER_SKILLS) {
      const dir = path.join(AI_PATHS.skillsDir, s.slug);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), buildSkillMd(s), 'utf8');
    }
  }
}

function listSkills({ status = '', scope = '' } = {}) {
  ensureStarterSkills();
  const dirs = fs.readdirSync(AI_PATHS.skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  const list = [];
  for (const d of dirs) {
    const file = path.join(AI_PATHS.skillsDir, d.name, 'SKILL.md');
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, 'utf8');
    const stat = fs.statSync(file);
    const parsed = parseSkillMd(raw, d.name);
    if (status && parsed.status !== status) continue;
    if (scope && parsed.scope !== scope) continue;
    list.push({
      ...parsed,
      updatedAt: stat.mtimeMs
    });
  }
  return list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function getSkillBySlug(slug) {
  ensureStarterSkills();
  const safe = sanitizeSlug(slug);
  if (!safe) return null;
  const file = path.join(AI_PATHS.skillsDir, safe, 'SKILL.md');
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8');
  const stat = fs.statSync(file);
  return { ...parseSkillMd(raw, safe), updatedAt: stat.mtimeMs };
}

function saveSkill(payload = {}, options = {}) {
  ensureStarterSkills();
  const slug = sanitizeSlug(payload.slug || payload.name);
  if (!slug) throw new Error('Skill 标识 (slug) 不能为空，建议使用英文短横线命名如 deploy-guide');
  const dir = path.join(AI_PATHS.skillsDir, slug);
  const file = path.join(dir, 'SKILL.md');
  const existed = fs.existsSync(file);
  const prevContent = existed ? fs.readFileSync(file, 'utf8') : '';

  const nextContent = typeof payload.raw === 'string' && payload.raw.trim().startsWith('---')
    ? payload.raw
    : buildSkillMd({
        name: payload.name || slug,
        description: payload.description || '',
        scope: payload.scope || 'global',
        status: payload.status || 'active',
        body: payload.body !== undefined ? payload.body : (payload.content || '')
      });

  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, nextContent, 'utf8');

  appendLedger({
    slug,
    action: existed ? (options.action || 'update') : 'create',
    reason: options.reason || '用户编辑',
    source: options.source || 'user',
    prevContent,
    newContent: nextContent
  });

  return getSkillBySlug(slug);
}

/* ==================== Skill 语义防重与存量清理 ==================== */
function normalizeSkillText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[`*_#>\[\]()（）【】：:，,。.！!？?；;'"“”‘’\-—_\s]+/g, '')
    .trim();
}

function skillTextSim(a, b) {
  const na = normalizeSkillText(a);
  const nb = normalizeSkillText(b);
  if (!na || !nb) return { jaccard: 0, overlap: 0, score: 0 };
  if (na === nb) return { jaccard: 1, overlap: 1, score: 1 };
  const shorter = na.length <= nb.length ? na : nb;
  const longer = na.length <= nb.length ? nb : na;
  if (shorter.length >= 4 && longer.includes(shorter)) {
    return { jaccard: shorter.length / longer.length, overlap: 1, score: 0.92 };
  }
  const mk = (s) => {
    const set = new Set();
    if (s.length <= 2) { set.add(s); return set; }
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const sa = mk(na);
  const sb = mk(nb);
  let inter = 0;
  for (const g of sa) if (sb.has(g)) inter++;
  const union = sa.size + sb.size - inter;
  const minSize = Math.min(sa.size, sb.size);
  const jaccard = union > 0 ? inter / union : 0;
  const overlap = minSize > 0 ? inter / minSize : 0;
  return { jaccard, overlap, score: Math.max(jaccard, overlap * 0.85) };
}

function slugTokenSim(slugA, slugB) {
  const normTok = (t) => t.replace(/(?:ing|tion|s|er)$/i, '');
  const ta = new Set(String(slugA || '').toLowerCase().split(/[-_]+/).filter((x) => x.length >= 2).map(normTok));
  const tb = new Set(String(slugB || '').toLowerCase().split(/[-_]+/).filter((x) => x.length >= 2).map(normTok));
  if (!ta.size || !tb.size) return { jaccard: 0, overlap: 0 };
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const union = ta.size + tb.size - inter;
  const minSize = Math.min(ta.size, tb.size);
  return {
    jaccard: union > 0 ? inter / union : 0,
    overlap: minSize > 0 ? inter / minSize : 0
  };
}

function isSkillSimilar(cand, other) {
  if (!cand || !other) return false;
  if (cand.slug && other.slug && cand.slug === other.slug) return true;

  // 1. Slug 词根重叠（如 quick-translate vs quick-translation-sop vs quick-translate-study-card）
  const sTok = slugTokenSim(cand.slug, other.slug);
  if (sTok.jaccard >= 0.45 || sTok.overlap >= 0.66) return true;

  // 2. 名称包含或高重叠（如「快速翻译」vs「快速翻译学习卡片」vs「工作台快速翻译功能」，「AI课程准备提醒」vs「课程课前准备提醒」）
  const nameSim = skillTextSim(cand.name, other.name);
  if (nameSim.score >= 0.48 || nameSim.overlap >= 0.55) return true;

  // 3. 描述语义高重叠（如「用户请求生成图片/视频...提示词」）
  const descSim = skillTextSim(cand.description, other.description);
  if (descSim.score >= 0.42 || descSim.overlap >= 0.52) return true;

  // 4. 名称 + 描述联合比对（防同义词换皮，如「视觉生成提示词」vs「图像视频提示词」vs「多模态提示词」）
  const comboA = `${cand.name || ''} ${cand.description || ''}`;
  const comboB = `${other.name || ''} ${other.description || ''}`;
  const comboSim = skillTextSim(comboA, comboB);
  if (comboSim.score >= 0.34 || comboSim.overlap >= 0.38) return true;

  // 5. 正文前 600 字 SOP 重叠
  const bodyA = String(cand.body || cand.content || '').slice(0, 600);
  const bodyB = String(other.body || other.content || '').slice(0, 600);
  if (bodyA.length >= 30 && bodyB.length >= 30) {
    const bodySim = skillTextSim(bodyA, bodyB);
    if (bodySim.score >= 0.35 || bodySim.overlap >= 0.42) return true;
  }
  return false;
}

/**
 * 供 AI 助手或后台反思提炼经验沉淀为 Skill（遵循半自动草案审核流 + 自动防重）
 */
function proposeSkill(payload = {}, reason = '', source = 'agent') {
  const settings = readAiSettings();
  const mode = settings.skills?.approvalMode || 'draft';
  const status = mode === 'auto' ? 'active' : 'draft';
  const slug = sanitizeSlug(payload.slug || payload.name);
  const cand = {
    slug,
    name: payload.name || slug,
    description: payload.description || '由 AI 经验总结生成的 Skill',
    body: payload.body || payload.content || ''
  };

  const existing = listSkills({ includeDrafts: true });
  const dup = existing.find((s) => isSkillSimilar(cand, s));
  if (dup) {
    return {
      status: 'duplicate',
      skipped: true,
      duplicateOf: dup.slug,
      skill: dup,
      message: `技能库中已存在相似 Skill [${dup.slug}]（${dup.name}），已自动去重跳过`
    };
  }

  const saved = saveSkill(
    {
      slug: cand.slug,
      name: cand.name,
      description: cand.description,
      scope: payload.scope || 'global',
      status,
      body: cand.body
    },
    { action: 'propose', reason: reason || 'AI 自主经验总结', source }
  );
  return {
    skill: saved,
    status,
    message: status === 'active'
      ? `Skill [${saved.slug}] 已自动生效并记录审计账本`
      : `Skill 草案 [${saved.slug}] 已生成，待用户在「记忆 & Skill」中一键批准生效`
  };
}

/**
 * 一键清理存量重复 Skill（优先保留已生效 active，同状态保留正文更详尽/更新的一条）
 */
function dedupeSkills() {
  const all = listSkills({ includeDrafts: true });
  // 排序优先级：active 在前，其次按正文长度与更新时间降序
  const sorted = [...all].sort((a, b) => {
    const sa = a.status === 'active' ? 1 : 0;
    const sb = b.status === 'active' ? 1 : 0;
    if (sa !== sb) return sb - sa;
    const la = String(a.body || '').length;
    const lb = String(b.body || '').length;
    if (Math.abs(la - lb) > 60) return lb - la;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });

  const kept = [];
  const removedSlugs = [];
  for (const sk of sorted) {
    const dup = kept.find((k) => isSkillSimilar(sk, k));
    if (dup) {
      try {
        deleteSkill(sk.slug);
        removedSlugs.push(sk.slug);
      } catch (_) {}
    } else {
      kept.push(sk);
    }
  }
  return {
    ok: true,
    before: all.length,
    after: kept.length,
    removed: removedSlugs.length,
    removedSlugs
  };
}

function approveSkillDraft(slug) {
  const cur = getSkillBySlug(slug);
  if (!cur) throw new Error('Skill 不存在');
  return saveSkill(
    {
      slug: cur.slug,
      name: cur.name,
      description: cur.description,
      scope: cur.scope,
      status: 'active',
      body: cur.body
    },
    { action: 'approve', reason: '用户批准草案生效', source: 'user' }
  );
}

function rollbackSkillByLedgerEntry(entryId) {
  const entries = listLedger('', 200);
  const target = entries.find((e) => e.entryId === entryId);
  if (!target) throw new Error('未找到对应的审计日志记录');
  if (!target.prevContent) throw new Error('该记录为首次创建，无更早版本可回滚');

  const dir = path.join(AI_PATHS.skillsDir, target.slug);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  fs.writeFileSync(file, target.prevContent, 'utf8');

  appendLedger({
    slug: target.slug,
    action: 'rollback',
    reason: `回滚至审计记录 ${entryId} 之前的版本`,
    source: 'user',
    prevContent: current,
    newContent: target.prevContent
  });
  return getSkillBySlug(target.slug);
}

function deleteSkill(slug) {
  const safe = sanitizeSlug(slug);
  const dir = path.join(AI_PATHS.skillsDir, safe);
  if (!fs.existsSync(dir)) return false;
  const file = path.join(dir, 'SKILL.md');
  const prevContent = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  fs.rmSync(dir, { recursive: true, force: true });
  appendLedger({ slug: safe, action: 'delete', reason: '删除 Skill', source: 'user', prevContent, newContent: '' });
  return true;
}

/**
 * 渐进式披露索引：仅将 active Skill 的 slug 与一句话简介注入 System Prompt
 */
function buildSkillIndexPrompt(agentId = '', enabledSkills = ['*']) {
  const active = listSkills({ status: 'active' }).filter((s) => {
    const scopeOk = s.scope === 'global' || s.scope === `agent:${agentId}`;
    if (!scopeOk) return false;
    if (Array.isArray(enabledSkills) && !enabledSkills.includes('*')) {
      return enabledSkills.includes(s.slug);
    }
    return true;
  });
  if (!active.length) return '';

  const lines = active.map((s) => `- \`${s.slug}\`（${s.name}）：${s.description}`);
  return [
    '=== 可用技能库索引（Skills · 渐进式按需加载）===',
    '遇到以下匹配场景时，请先调用 `skill_view(slug)` 加载完整 SOP 正文后再执行；若在复杂任务中总结出可复用经验，也可调用 `skill_propose` 沉淀为新 Skill：',
    ...lines
  ].join('\n');
}

module.exports = {
  ensureStarterSkills,
  listSkills,
  getSkillBySlug,
  saveSkill,
  proposeSkill,
  dedupeSkills,
  approveSkillDraft,
  rollbackSkillByLedgerEntry,
  deleteSkill,
  listLedger,
  buildSkillIndexPrompt
};
