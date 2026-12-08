/**
 * OmniDesk 统一思考模式控制与场景策略模块（Single Source of Truth）
 * 设计目标：
 * 1. 统一各厂商模型关闭/开启思考模式的协议差异（enable_thinking / thinking.type / reasoning_effort / none）；
 * 2. 集中维护所有非对话类 AI 功能的思考策略注册表（默认轻量场景关闭思考、追求极速响应）；
 * 3. 提供上游返回 400/422 未知参数时的安全降级判定，确保绝不因注入思考控制字段导致兼容网关报错。
 */

const VALID_THINKING_CONTROLS = new Set([
  'auto',
  'enable_thinking',
  'thinking_type',
  'reasoning_effort',
  'none'
]);

const THINKING_CONTROL_OPTIONS = [
  { value: 'auto', label: '自动识别（推荐）', desc: '按模型名与接口地址自动匹配思考控制协议' },
  { value: 'enable_thinking', label: 'enable_thinking（百炼/Qwen/DeepSeek/硅基）', desc: '通过 enable_thinking: true/false 控制' },
  { value: 'thinking_type', label: 'thinking.type（火山豆包/Anthropic兼容）', desc: '通过 thinking: { type: "enabled"|"disabled" } 控制' },
  { value: 'reasoning_effort', label: 'reasoning_effort（OpenAI/Gemini兼容）', desc: '通过 reasoning_effort: "medium"|"none" 控制' },
  { value: 'none', label: '不传思考参数（纯非思考/固定思考模型）', desc: '不注入任何思考控制字段，兼容严格网关' }
];

/**
 * 全站 AI 场景思考策略注册表（按需扩展，前后端共享元信息）
 */
const THINKING_FEATURES = [
  {
    key: 'translate',
    label: '快速翻译',
    desc: '主页与全局 Alt+T 翻译，建议关闭思考以实现 1–2 秒极速直出',
    defaultEnabled: false
  },
  {
    key: 'learning_vocab_oral',
    label: '英语生词包 & 口语陪练',
    desc: '学习中心生成词包与 AI 实时口语对话，建议关闭思考降低等待感',
    defaultEnabled: false
  },
  {
    key: 'commute_advice',
    label: 'AI 通勤穿衣与出行建议',
    desc: '首页天气卡片生成 45 字短建议，建议关闭思考',
    defaultEnabled: false
  },
  {
    key: 'fun_turtle_soup',
    label: 'AI 每日海龟汤（出题 & 裁判）',
    desc: '摸鱼角海龟汤出题与即时裁判回复，建议关闭思考提升互动流畅度',
    defaultEnabled: false
  },
  {
    key: 'smart_extract',
    label: '自然语言智能填表',
    desc: '模型/VPN/软件/物品 4 大模块的结构化信息提取，建议关闭思考',
    defaultEnabled: false
  },
  {
    key: 'memo_assist',
    label: '随手记 AI 润色 / 提醒识别 / 待办分析',
    desc: '随手记润色、转待办、提醒意图识别及首页近 7 天待办提取，建议关闭思考',
    defaultEnabled: false
  },
  {
    key: 'learning_studio_text',
    label: '学习工坊文本精讲（架构 / 摄影参数）',
    desc: '架构师精讲、系统设计评审与摄影场景参数建议，默认关闭（可按需开启深度思考）',
    defaultEnabled: false
  },
  {
    key: 'vision_photo_review',
    label: 'AI 摄影拉片 & 个人评片室',
    desc: '多模态视觉构图与光影点评，默认开启以获得更深入的审美分析',
    defaultEnabled: true
  }
];

const FEATURE_DEFAULT_MAP = Object.fromEntries(
  THINKING_FEATURES.map((item) => [item.key, Boolean(item.defaultEnabled)])
);

function getDefaultThinkingPolicy() {
  return { ...FEATURE_DEFAULT_MAP };
}

function sanitizeThinkingControl(mode) {
  const clean = String(mode || 'auto').trim().toLowerCase();
  return VALID_THINKING_CONTROLS.has(clean) ? clean : 'auto';
}

function sanitizeThinkingPolicy(raw) {
  const defaults = getDefaultThinkingPolicy();
  if (!raw || typeof raw !== 'object') return defaults;
  const out = { ...defaults };
  for (const item of THINKING_FEATURES) {
    if (raw[item.key] !== undefined) {
      out[item.key] = Boolean(raw[item.key]);
    }
  }
  return out;
}

/**
 * 解析某个具体场景当前是否应该开启思考模式
 * 优先级：显式布尔覆写 > 用户配置表 > 场景默认值
 */
function resolveFeatureThinking(settings, featureKey, explicitOverride = undefined) {
  if (typeof explicitOverride === 'boolean') return explicitOverride;
  const policy = sanitizeThinkingPolicy(settings?.thinkingPolicy);
  if (featureKey && Object.prototype.hasOwnProperty.call(policy, featureKey)) {
    return Boolean(policy[featureKey]);
  }
  return false;
}

/**
 * 当模型未手动指定 thinkingControl（或为 auto）时，按模型名与 BaseURL 智能推断协议
 */
function inferThinkingControl(model) {
  const explicit = sanitizeThinkingControl(model?.thinkingControl);
  if (explicit !== 'auto') return explicit;

  const modelName = String(model?.modelName || '').toLowerCase();
  const baseUrl = String(model?.baseUrl || '').toLowerCase();

  // 1. 火山方舟（豆包 Seed / Doubao）与 Anthropic 兼容风格：thinking: { type: 'disabled' | 'enabled' }
  if (
    baseUrl.includes('volces.com') ||
    baseUrl.includes('ark.') ||
    modelName.includes('doubao') ||
    modelName.includes('seed-') ||
    modelName.includes('claude')
  ) {
    return 'thinking_type';
  }

  // 2. OpenAI 推理系列 / Gemini 2.5+ OpenAI 兼容层：reasoning_effort
  if (
    baseUrl.includes('openai.com') ||
    /(^|\/|-)(o1|o3|o4)(-|$)/.test(modelName) ||
    modelName.includes('gpt-5') ||
    modelName.includes('gemini-2.5') ||
    modelName.includes('gemini-3')
  ) {
    return 'reasoning_effort';
  }

  // 3. 阿里百炼 / Qwen3 / DeepSeek / 智谱 GLM-4.5+ / 硅基流动 / Kimi / MiniMax：enable_thinking
  if (
    baseUrl.includes('dashscope') ||
    baseUrl.includes('siliconflow') ||
    baseUrl.includes('deepseek.com') ||
    baseUrl.includes('bigmodel.cn') ||
    baseUrl.includes('moonshot') ||
    modelName.includes('qwen') ||
    modelName.includes('deepseek') ||
    modelName.includes('glm-4.5') ||
    modelName.includes('glm-4.6') ||
    modelName.includes('glm-5') ||
    modelName.includes('kimi') ||
    modelName.includes('minimax') ||
    modelName.includes('thinking') ||
    modelName.includes('reasoner')
  ) {
    return 'enable_thinking';
  }

  // 4. 其他未识别模型默认不强行注入，避免非思考模型严格网关报 400
  return 'none';
}

/**
 * 向请求体注入思考模式控制参数（纯函数，不修改入参对象）
 */
function applyThinkingParams(basePayload, model, enableThinking = false) {
  const payload = { ...(basePayload || {}) };
  const mode = inferThinkingControl(model);
  const wantThink = Boolean(enableThinking);
  const injectedKeys = [];

  if (mode === 'enable_thinking') {
    payload.enable_thinking = wantThink;
    injectedKeys.push('enable_thinking');
  } else if (mode === 'thinking_type') {
    payload.thinking = { type: wantThink ? 'enabled' : 'disabled' };
    injectedKeys.push('thinking');
  } else if (mode === 'reasoning_effort') {
    payload.reasoning_effort = wantThink ? 'medium' : 'none';
    injectedKeys.push('reasoning_effort');
  }

  return { payload, injectedKeys, mode };
}

/**
 * 剥离思考控制字段，用于上游不支持该字段时的自动降级重试
 */
function stripThinkingParams(basePayload) {
  const payload = { ...(basePayload || {}) };
  delete payload.enable_thinking;
  delete payload.thinking;
  delete payload.reasoning_effort;
  return payload;
}

/**
 * 判断上游 HTTP 响应是否因不识别思考控制参数而报错，若是则应触发剥离降级重试
 */
function shouldRetryWithoutThinking(status, errorText, injectedKeys = []) {
  if (!Array.isArray(injectedKeys) || injectedKeys.length === 0) return false;
  if (status !== 400 && status !== 422) return false;
  const msg = String(errorText || '').toLowerCase();
  if (!msg) return true;
  return (
    msg.includes('enable_thinking') ||
    msg.includes('thinking') ||
    msg.includes('reasoning_effort') ||
    msg.includes('unknown') ||
    msg.includes('unrecognized') ||
    msg.includes('extra inputs') ||
    msg.includes('invalid') ||
    msg.includes('not supported') ||
    msg.includes('unsupported')
  );
}

module.exports = {
  THINKING_CONTROL_OPTIONS,
  THINKING_FEATURES,
  getDefaultThinkingPolicy,
  sanitizeThinkingControl,
  sanitizeThinkingPolicy,
  resolveFeatureThinking,
  inferThinkingControl,
  applyThinkingParams,
  stripThinkingParams,
  shouldRetryWithoutThinking
};
