/**
 * OmniDesk 本地个人 AI Gateway 配置、虚拟模型路由与费用估算引擎
 * - 持久化配置存放在 data/ai/gateway.json
 * - 自动生成本地 Bearer API Key（sk-omni-...），支持一键轮换
 * - 内置虚拟路由别名（auto / fast / smart / coding），支持主模型 + 多级容错降级链
 * - 内置常见模型参考单价（USD / 1M Tokens），自动估算费用与 Prompt Caching 节省额
 */

const crypto = require('crypto');
const { AI_PATHS, ensureAiDirs, readJsonSafe, writeJsonAtomic } = require('../core/paths');

const DEFAULT_ALIASES = [
  { id: 'auto', label: '智能均衡 (auto)', description: '日常对话与通用任务的默认主路由', primaryModelId: '', fallbackModelIds: [] },
  { id: 'fast', label: '极速低价 (fast)', description: '轻量摘要、分类、补全等低延迟场景', primaryModelId: '', fallbackModelIds: [] },
  { id: 'smart', label: '深度推理 (smart)', description: '复杂分析、架构设计与长难推理', primaryModelId: '', fallbackModelIds: [] },
  { id: 'coding', label: '代码专用 (coding)', description: 'Cursor / Claude Code / IDE 编程助手路由', primaryModelId: '', fallbackModelIds: [] }
];

// 常见模型参考单价（单位：USD / 1,000,000 Tokens），支持用户在 gateway.json 中覆盖
const BUILTIN_MODEL_PRICING = [
  { match: /deepseek-reasoner|deepseek-r1/i, input: 0.55, cachedInput: 0.14, output: 2.19 },
  { match: /deepseek-chat|deepseek-v3/i, input: 0.27, cachedInput: 0.07, output: 1.10 },
  { match: /claude-3\.7|claude-3-7|claude-sonnet-4|claude-4/i, input: 3.0, cachedInput: 0.30, output: 15.0 },
  { match: /claude-3\.5-haiku|claude-haiku/i, input: 0.8, cachedInput: 0.08, output: 4.0 },
  { match: /gpt-4o-mini|gpt-4\.1-mini/i, input: 0.15, cachedInput: 0.075, output: 0.60 },
  { match: /gpt-4o|gpt-4\.1/i, input: 2.50, cachedInput: 1.25, output: 10.0 },
  { match: /o3-mini|o1-mini/i, input: 1.10, cachedInput: 0.55, output: 4.40 },
  { match: /gemini-2\.5-pro|gemini-pro/i, input: 1.25, cachedInput: 0.31, output: 10.0 },
  { match: /gemini-2\.5-flash|gemini-2\.0-flash|gemini-flash/i, input: 0.15, cachedInput: 0.0375, output: 0.60 },
  { match: /qwen.*max|qwen3-235b/i, input: 0.40, cachedInput: 0.10, output: 1.60 },
  { match: /qwen.*plus|qwen.*72b|qwen3-32b/i, input: 0.12, cachedInput: 0.03, output: 0.40 },
  { match: /qwen.*turbo|qwen.*flash|qwen.*7b|qwen.*14b/i, input: 0.05, cachedInput: 0.015, output: 0.15 },
  { match: /doubao|glm-4|moonshot|kimi/i, input: 0.20, cachedInput: 0.05, output: 0.80 },
  { match: /ollama|local|llama3|gemma/i, input: 0, cachedInput: 0, output: 0 }
];

function generateGatewayApiKey() {
  return 'sk-omni-' + crypto.randomBytes(16).toString('hex');
}

function sanitizeAliases(raw) {
  const map = new Map();
  for (const def of DEFAULT_ALIASES) {
    map.set(def.id, { ...def, fallbackModelIds: [...def.fallbackModelIds] });
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const id = String(item?.id || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
      if (!id) continue;
      const base = map.get(id) || { id, label: id, description: '', primaryModelId: '', fallbackModelIds: [] };
      map.set(id, {
        id,
        label: String(item.label || base.label || id).trim(),
        description: String(item.description ?? base.description ?? '').trim(),
        primaryModelId: String(item.primaryModelId || '').trim(),
        fallbackModelIds: Array.isArray(item.fallbackModelIds)
          ? [...new Set(item.fallbackModelIds.map((x) => String(x || '').trim()).filter(Boolean))]
          : []
      });
    }
  }
  return Array.from(map.values());
}

function readGatewayConfig() {
  ensureAiDirs();
  const raw = readJsonSafe(AI_PATHS.gatewayConfigFile, null);
  let dirty = false;
  const cfg = raw && typeof raw === 'object' ? { ...raw } : {};

  if (typeof cfg.enabled !== 'boolean') {
    cfg.enabled = true;
    dirty = true;
  }
  if (typeof cfg.requireAuth !== 'boolean') {
    cfg.requireAuth = true;
    dirty = true;
  }
  if (!cfg.apiKey || typeof cfg.apiKey !== 'string' || cfg.apiKey.length < 12) {
    cfg.apiKey = generateGatewayApiKey();
    dirty = true;
  }
  cfg.timeoutMs = Math.max(5000, Math.min(300000, Number(cfg.timeoutMs) || 90000));
  cfg.aliases = sanitizeAliases(cfg.aliases);
  cfg.pricing = cfg.pricing && typeof cfg.pricing === 'object' && !Array.isArray(cfg.pricing) ? cfg.pricing : {};

  if (dirty) {
    try {
      writeJsonAtomic(AI_PATHS.gatewayConfigFile, cfg);
    } catch (_) {}
  }
  return cfg;
}

function saveGatewayConfig(patch = {}) {
  const cur = readGatewayConfig();
  const next = {
    ...cur,
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
    requireAuth: patch.requireAuth !== undefined ? Boolean(patch.requireAuth) : cur.requireAuth,
    timeoutMs: patch.timeoutMs !== undefined
      ? Math.max(5000, Math.min(300000, Number(patch.timeoutMs) || cur.timeoutMs))
      : cur.timeoutMs,
    aliases: patch.aliases !== undefined ? sanitizeAliases(patch.aliases) : cur.aliases,
    pricing: patch.pricing !== undefined && patch.pricing && typeof patch.pricing === 'object'
      ? patch.pricing
      : cur.pricing,
    apiKey: cur.apiKey
  };
  writeJsonAtomic(AI_PATHS.gatewayConfigFile, next);
  return next;
}

function rotateGatewayApiKey() {
  const cur = readGatewayConfig();
  cur.apiKey = generateGatewayApiKey();
  writeJsonAtomic(AI_PATHS.gatewayConfigFile, cur);
  return cur;
}

/**
 * 估算单次请求的费用（USD）与 Prompt Caching 节省额（USD）
 */
function estimateUsageCost(modelName = '', usage = {}, customPricing = {}) {
  const promptTokens = Math.max(0, Number(usage.promptTokens || 0));
  const completionTokens = Math.max(0, Number(usage.completionTokens || 0));
  const cachedTokens = Math.max(0, Math.min(promptTokens, Number(usage.cachedTokens || 0)));
  const uncachedPromptTokens = Math.max(0, promptTokens - cachedTokens);

  let rule = null;
  if (customPricing && typeof customPricing === 'object') {
    const exact = customPricing[modelName];
    if (exact && typeof exact === 'object') {
      rule = {
        input: Number(exact.input || 0),
        cachedInput: Number(exact.cachedInput ?? Number(exact.input || 0) * 0.25),
        output: Number(exact.output || 0)
      };
    }
  }
  if (!rule) {
    const matched = BUILTIN_MODEL_PRICING.find((p) => p.match.test(String(modelName || '')));
    rule = matched || { input: 0.30, cachedInput: 0.08, output: 1.20 };
  }

  const inputCost = (uncachedPromptTokens / 1e6) * rule.input + (cachedTokens / 1e6) * rule.cachedInput;
  const outputCost = (completionTokens / 1e6) * rule.output;
  const totalCost = inputCost + outputCost;
  const savedCost = cachedTokens > 0 ? (cachedTokens / 1e6) * Math.max(0, rule.input - rule.cachedInput) : 0;

  return {
    estimatedCostUsd: Number(totalCost.toFixed(6)),
    savedCostUsd: Number(savedCost.toFixed(6))
  };
}

/**
 * 解析客户端请求的 model 参数，返回按优先级排列的候选模型链路（用于主路由 + 容错降级）
 */
function resolveGatewayRouteCandidates(requestedModel, allModels = [], cfg = readGatewayConfig()) {
  const reqName = String(requestedModel || '').trim();
  const enabledModels = (Array.isArray(allModels) ? allModels : []).filter((m) => m && m.id && !m.disabled);
  const byId = new Map(enabledModels.map((m) => [m.id, m]));

  const pushUnique = (arr, model) => {
    if (model && !arr.some((x) => x.id === model.id)) arr.push(model);
  };

  // 1. 优先命中虚拟别名（如 auto / fast / smart / coding）
  const alias = (cfg.aliases || []).find((a) => a.id.toLowerCase() === reqName.toLowerCase());
  if (alias) {
    const candidates = [];
    if (alias.primaryModelId && byId.has(alias.primaryModelId)) {
      pushUnique(candidates, byId.get(alias.primaryModelId));
    }
    for (const fbId of alias.fallbackModelIds || []) {
      if (byId.has(fbId)) pushUnique(candidates, byId.get(fbId));
    }
    // 若用户尚未给 auto 绑定模型，兜底选用第一个非 demo 的对话模型（或第一个模型）
    if (candidates.length === 0 && enabledModels.length > 0) {
      const chatModels = enabledModels.filter((m) => !m.type || m.type === 'chat' || m.type === 'vision');
      const pool = chatModels.length ? chatModels : enabledModels;
      const realFirst = pool.find((m) => !m.isDemo) || pool[0];
      pushUnique(candidates, realFirst);
    }
    return {
      routeRule: `alias:${alias.id}`,
      candidates
    };
  }

  // 2. 精确匹配 model.id / model.modelName / model.displayName
  const exact = enabledModels.find(
    (m) => m.id === reqName || m.modelName === reqName || m.displayName === reqName
  );
  if (exact) {
    const candidates = [exact];
    // 如果恰好是某个别名的主模型，自动继承该别名的降级链
    const ownerAlias = (cfg.aliases || []).find((a) => a.primaryModelId === exact.id);
    if (ownerAlias) {
      for (const fbId of ownerAlias.fallbackModelIds || []) {
        if (byId.has(fbId)) pushUnique(candidates, byId.get(fbId));
      }
    }
    return { routeRule: `direct:${exact.id}`, candidates };
  }

  // 3. 大小写不敏感模糊匹配
  const lower = reqName.toLowerCase();
  const fuzzy = enabledModels.find(
    (m) => String(m.modelName || '').toLowerCase() === lower || String(m.displayName || '').toLowerCase() === lower
  );
  if (fuzzy) {
    return { routeRule: `fuzzy:${fuzzy.id}`, candidates: [fuzzy] };
  }

  return { routeRule: 'unmatched', candidates: [] };
}

module.exports = {
  DEFAULT_ALIASES,
  generateGatewayApiKey,
  readGatewayConfig,
  saveGatewayConfig,
  rotateGatewayApiKey,
  estimateUsageCost,
  resolveGatewayRouteCandidates
};
