/**
 * OmniDesk 里程碑 1：本地个人 AI Gateway 端到端集成测试
 * 覆盖：Bearer Token 鉴权、/v1/models 列表、虚拟路由别名、429/5xx 自动降级、非流式与流式 SSE 透传、Prompt Cache 费用统计与 SQLite 账单落盘
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const { readGatewayConfig, saveGatewayConfig, estimateUsageCost, resolveGatewayRouteCandidates } = require('../src/gateway/config');
const { handleGatewayRoute, extractNormalizedUsage } = require('../src/gateway/handler');
const { getAiDb, listGatewayLogs, getGatewayStats, closeAiDb } = require('../src/core/db');

function startMockUpstream() {
  const calls = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      calls.push({ url: req.url, model: body.model, stream: Boolean(body.stream) });

      // 模拟主模型返回 429 限流，触发自动降级
      if (body.model === 'mock-primary-429') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'rate limit exceeded' } }));
        return;
      }

      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-s1', choices: [{ delta: { content: '你好，' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'chatcmpl-s1', choices: [{ delta: { content: 'OmniDesk!' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl-s1',
          choices: [],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 200,
            total_tokens: 1200,
            prompt_tokens_details: { cached_tokens: 800 }
          }
        })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: '降级成功返回' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 500,
          completion_tokens: 100,
          total_tokens: 600,
          prompt_cache_hit_tokens: 400
        }
      }));
    });
  });

  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({ server: srv, baseUrl: `http://127.0.0.1:${port}/v1`, calls });
    });
  });
}

test('1. Usage 归一化与 Prompt Caching 费用估算', () => {
  const u1 = extractNormalizedUsage({
    prompt_tokens: 1000000,
    completion_tokens: 100000,
    total_tokens: 1100000,
    prompt_tokens_details: { cached_tokens: 800000 }
  });
  assert.equal(u1.cachedTokens, 800000);
  const cost = estimateUsageCost('deepseek-chat', u1);
  assert.ok(cost.estimatedCostUsd > 0, '费用应大于 0');
  assert.ok(cost.savedCostUsd > 0, '命中缓存应有明显节省额');
});

test('2. 虚拟路由别名解析与降级候选链构造', () => {
  const models = [
    { id: 'm1', modelName: 'mock-primary', displayName: '主模型' },
    { id: 'm2', modelName: 'mock-fallback', displayName: '备模型' }
  ];
  const cfg = {
    aliases: [{ id: 'coding', primaryModelId: 'm1', fallbackModelIds: ['m2'] }]
  };
  const resolved = resolveGatewayRouteCandidates('coding', models, cfg);
  assert.equal(resolved.routeRule, 'alias:coding');
  assert.deepEqual(resolved.candidates.map((m) => m.id), ['m1', 'm2']);
});

test('3. 端到端 HTTP Gateway：鉴权拦截 + 429 自动降级 + 流式 SSE + SQLite 记账', async () => {
  const upstream = await startMockUpstream();
  const origCfg = readGatewayConfig();

  const models = [
    { id: 'gw-test-primary', modelName: 'mock-primary-429', displayName: '限流主模型', baseUrl: upstream.baseUrl, apiKey: 'sk-up-1', source: 'MockA', type: 'chat' },
    { id: 'gw-test-backup', modelName: 'deepseek-chat', displayName: '可用备模型', baseUrl: upstream.baseUrl, apiKey: 'sk-up-2', source: 'MockB', type: 'chat' }
  ];

  // 临时绑定测试别名
  const testAliases = (origCfg.aliases || []).map((a) =>
    a.id === 'auto' ? { ...a, primaryModelId: 'gw-test-primary', fallbackModelIds: ['gw-test-backup'] } : a
  );
  const activeCfg = saveGatewayConfig({ enabled: true, requireAuth: true, aliases: testAliases });

  const bridge = {
    listAllModels: () => models,
    buildUpstreamUrl: (base, ep) => `${String(base).replace(/\/+$/, '')}${ep}`,
    readJsonBody: (req) => new Promise((resolve, reject) => {
      const ch = [];
      req.on('data', (c) => ch.push(c));
      req.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(ch).toString('utf8') || '{}')); } catch (e) { reject(e); }
      });
    }),
    writeAppLog: () => {}
  };

  const gwServer = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const handled = await handleGatewayRoute(req, res, pathname, bridge);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });

  await new Promise((resolve) => gwServer.listen(0, '127.0.0.1', resolve));
  const gwPort = gwServer.address().port;
  const gwBase = `http://127.0.0.1:${gwPort}`;

  const testStartedAt = Date.now();
  try {
    // (a) 未带 API Key 返回 401
    const unauth = await fetch(`${gwBase}/v1/models`);
    assert.equal(unauth.status, 401);

    // (b) 携带正确 Bearer Key 获取模型列表
    const modelsResp = await fetch(`${gwBase}/v1/models`, {
      headers: { Authorization: `Bearer ${activeCfg.apiKey}` }
    });
    assert.equal(modelsResp.status, 200);
    const modelsJson = await modelsResp.json();
    assert.ok(modelsJson.data.some((m) => m.id === 'auto'));

    // (c) 非流式请求 model: "auto" -> 主模型 429 自动降级至备模型成功
    const chatResp = await fetch(`${gwBase}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${activeCfg.apiKey}`,
        'Content-Type': 'application/json',
        'X-Client-Name': 'Cursor-Test'
      },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: '测试自动降级' }] })
    });
    assert.equal(chatResp.status, 200);
    assert.equal(chatResp.headers.get('x-omnidesk-fallback-count'), '1');
    assert.equal(chatResp.headers.get('x-omnidesk-resolved-model'), 'deepseek-chat');
    const chatJson = await chatResp.json();
    assert.equal(chatJson.choices[0].message.content, '降级成功返回');

    // (d) 流式 SSE 请求 + Prompt Cache 旁路采集
    const streamResp = await fetch(`${gwBase}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${activeCfg.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ model: 'deepseek-chat', stream: true, messages: [{ role: 'user', content: '流式测试' }] })
    });
    assert.equal(streamResp.status, 200);
    const sseText = await streamResp.text();
    assert.ok(sseText.includes('OmniDesk!'));
    assert.ok(sseText.includes('[DONE]'));

    // (e) 验证 SQLite 账单与 Trace 落盘
    const logs = listGatewayLogs({ limit: 5 });
    assert.ok(logs.length >= 2);
    const fallbackLog = logs.find((l) => l.client_app === 'Cursor-Test');
    assert.ok(fallbackLog);
    assert.equal(fallbackLog.fallback_count, 1);
    assert.equal(fallbackLog.cached_tokens, 400);

    const stats = getGatewayStats(7);
    assert.ok(stats.summary.totalRequests >= 2);
    assert.ok(stats.summary.cachedTokens >= 1200);
  } finally {
    // 清理本次测试写入的模拟日志，避免污染用户真实数据库
    try {
      getAiDb().prepare('DELETE FROM gateway_logs WHERE created_at >= ? AND (client_app = ? OR resolved_model_id IN (?, ?))')
        .run(testStartedAt - 1000, 'Cursor-Test', 'gw-test-primary', 'gw-test-backup');
    } catch (_) {}
    // 还原用户的原始 Gateway 配置，避免测试污染
    saveGatewayConfig({
      enabled: origCfg.enabled,
      requireAuth: origCfg.requireAuth,
      aliases: origCfg.aliases
    });
    gwServer.close();
    upstream.server.close();
    closeAiDb();
  }
});
