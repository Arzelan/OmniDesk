/**
 * 统一思考模式控制与场景策略自动化验真测试（node --test）
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  THINKING_FEATURES,
  getDefaultThinkingPolicy,
  sanitizeThinkingControl,
  sanitizeThinkingPolicy,
  resolveFeatureThinking,
  inferThinkingControl,
  applyThinkingParams,
  stripThinkingParams,
  shouldRetryWithoutThinking
} = require('../src/core/thinking-policy');

test('默认场景策略：高频轻量功能默认关闭思考，摄影评片默认开启', () => {
  const defaults = getDefaultThinkingPolicy();
  assert.equal(defaults.translate, false);
  assert.equal(defaults.commute_advice, false);
  assert.equal(defaults.fun_turtle_soup, false);
  assert.equal(defaults.smart_extract, false);
  assert.equal(defaults.memo_assist, false);
  assert.equal(defaults.learning_vocab_oral, false);
  assert.equal(defaults.learning_studio_text, false);
  assert.equal(defaults.vision_photo_review, true);
  assert.equal(Object.keys(defaults).length, THINKING_FEATURES.length);
});

test('策略解析优先级：显式覆写 > 用户配置 > 场景默认', () => {
  const settings = { thinkingPolicy: { translate: true, commute_advice: false } };
  assert.equal(resolveFeatureThinking(settings, 'translate'), true);
  assert.equal(resolveFeatureThinking(settings, 'translate', false), false);
  assert.equal(resolveFeatureThinking(settings, 'commute_advice', true), true);
  assert.equal(resolveFeatureThinking({}, 'vision_photo_review'), true);
  assert.equal(resolveFeatureThinking({}, 'unknown_key'), false);
});

test('协议自动推断：准确区分百炼/Qwen、火山豆包、OpenAI/Gemini 与普通模型', () => {
  assert.equal(inferThinkingControl({ modelName: 'qwen3-32b', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }), 'enable_thinking');
  assert.equal(inferThinkingControl({ modelName: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1' }), 'enable_thinking');
  assert.equal(inferThinkingControl({ modelName: 'doubao-seed-1-6', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' }), 'thinking_type');
  assert.equal(inferThinkingControl({ modelName: 'gemini-2.5-flash', baseUrl: 'https://example.com/v1' }), 'reasoning_effort');
  assert.equal(inferThinkingControl({ modelName: 'o3-mini', baseUrl: 'https://api.openai.com/v1' }), 'reasoning_effort');
  assert.equal(inferThinkingControl({ modelName: 'gpt-4o-mini', baseUrl: 'https://proxy.example.com/v1' }), 'none');
  // 显式指定应覆盖自动推断
  assert.equal(inferThinkingControl({ modelName: 'qwen3-32b', thinkingControl: 'none' }), 'none');
  assert.equal(sanitizeThinkingControl('invalid_mode'), 'auto');
});

test('参数注入纯函数性与 4 种协议输出正确性', () => {
  const original = { model: 'demo', messages: [], stream: false };

  const r1 = applyThinkingParams(original, { modelName: 'qwen3-32b' }, false);
  assert.equal(r1.payload.enable_thinking, false);
  assert.deepEqual(r1.injectedKeys, ['enable_thinking']);
  assert.equal(Object.prototype.hasOwnProperty.call(original, 'enable_thinking'), false);

  const r2 = applyThinkingParams(original, { modelName: 'doubao-seed-1-6' }, false);
  assert.deepEqual(r2.payload.thinking, { type: 'disabled' });
  assert.deepEqual(r2.injectedKeys, ['thinking']);

  const r3 = applyThinkingParams(original, { modelName: 'gemini-2.5-flash' }, false);
  assert.equal(r3.payload.reasoning_effort, 'none');
  assert.deepEqual(r3.injectedKeys, ['reasoning_effort']);

  const r4 = applyThinkingParams(original, { modelName: 'gemini-2.5-flash' }, true);
  assert.equal(r4.payload.reasoning_effort, 'medium');

  const r5 = applyThinkingParams(original, { modelName: 'gpt-4o', thinkingControl: 'none' }, false);
  assert.deepEqual(r5.injectedKeys, []);
  assert.equal(r5.payload.enable_thinking, undefined);
});

test('上游 400/422 未知参数自动降级判定与字段剥离', () => {
  const injected = ['enable_thinking'];
  assert.equal(shouldRetryWithoutThinking(400, '{"error":"Unknown parameter: enable_thinking"}', injected), true);
  assert.equal(shouldRetryWithoutThinking(422, 'Extra inputs are not permitted', injected), true);
  // 401/500 或未注入任何字段时，绝不触发误重试
  assert.equal(shouldRetryWithoutThinking(401, 'Invalid API key', injected), false);
  assert.equal(shouldRetryWithoutThinking(500, 'Internal error', injected), false);
  assert.equal(shouldRetryWithoutThinking(400, 'Bad request', []), false);

  const stripped = stripThinkingParams({
    model: 'demo',
    enable_thinking: false,
    thinking: { type: 'disabled' },
    reasoning_effort: 'none'
  });
  assert.deepEqual(stripped, { model: 'demo' });
});

test('配置清洗：过滤未知键并确保布尔值规范化', () => {
  const cleaned = sanitizeThinkingPolicy({ translate: 1, commute_advice: 0, evilKey: true });
  assert.equal(cleaned.translate, true);
  assert.equal(cleaned.commute_advice, false);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned, 'evilKey'), false);
});
