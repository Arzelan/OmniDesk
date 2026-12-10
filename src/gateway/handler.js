/**
 * OmniDesk 本地个人 AI Gateway 转发与容错降级引擎
 * - 暴露标准 OpenAI 兼容端点：GET /v1/models、POST /v1/chat/completions、POST /v1/embeddings
 * - 独立本地 Bearer API Key 鉴权（sk-omni-...），供 Cursor / Claude Code / Python SDK / 脚本直接接入
 * - 支持虚拟模型路由（auto / fast / smart / coding）+ 上游 429/5xx/超时自动容错降级
 * - 实时旁路采集 TTFT、Token 用量、Prompt Caching 命中与估算费用，落盘 SQLite gateway_logs
 */

const crypto = require('crypto');
const { insertGatewayLog } = require('../core/db');
const { assertSafeExternalUrl } = require('../core/security');
const {
  readGatewayConfig,
  estimateUsageCost,
  resolveGatewayRouteCandidates
} = require('./config');

function sendOpenAiError(res, statusCode, message, type = 'invalid_request_error', code = null) {
  if (res.headersSent) return;
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({
    error: {
      message: String(message || 'Gateway Error'),
      type,
      param: null,
      code
    }
  }));
}

function timingSafeMatch(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * 校验 Gateway Bearer Token（支持 Authorization: Bearer ... 或 x-api-key）
 */
function verifyGatewayAuth(req, cfg) {
  if (!cfg.requireAuth) return true;
  const authHeader = String(req?.headers?.authorization || '').trim();
  let provided = '';
  if (/^Bearer\s+/i.test(authHeader)) {
    provided = authHeader.replace(/^Bearer\s+/i, '').trim();
  } else if (req?.headers?.['x-api-key']) {
    provided = String(req.headers['x-api-key']).trim();
  }
  if (!provided) return false;
  return timingSafeMatch(provided, cfg.apiKey);
}

/**
 * 提取不同厂商返回结构中的 Token 与 Prompt Caching 命中数
 */
function extractNormalizedUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') {
    return { promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0 };
  }
  const promptTokens = Number(rawUsage.prompt_tokens ?? rawUsage.input_tokens ?? 0) || 0;
  const completionTokens = Number(rawUsage.completion_tokens ?? rawUsage.output_tokens ?? 0) || 0;
  const cachedTokens = Number(
    rawUsage.prompt_tokens_details?.cached_tokens ??
    rawUsage.prompt_cache_hit_tokens ??
    rawUsage.cache_read_input_tokens ??
    rawUsage.cached_tokens ??
    0
  ) || 0;
  const totalTokens = Number(rawUsage.total_tokens ?? (promptTokens + completionTokens)) || 0;
  return { promptTokens, completionTokens, cachedTokens, totalTokens };
}

function buildRequestPreview(payload = {}, endpoint = '/v1/chat/completions') {
  try {
    if (endpoint === '/v1/embeddings') {
      const inp = Array.isArray(payload.input) ? payload.input.join(' | ') : String(payload.input || '');
      return inp.slice(0, 600);
    }
    const msgs = Array.isArray(payload.messages) ? payload.messages : [];
    const lastUser = [...msgs].reverse().find((m) => m && m.role === 'user') || msgs[msgs.length - 1];
    if (!lastUser) return '';
    if (typeof lastUser.content === 'string') return lastUser.content.slice(0, 800);
    if (Array.isArray(lastUser.content)) {
      return lastUser.content
        .map((p) => (p?.type === 'text' ? p.text : `[${p?.type || 'part'}]`))
        .join(' ')
        .slice(0, 800);
    }
    return JSON.stringify(lastUser.content).slice(0, 800);
  } catch (_) {
    return '';
  }
}

function detectClientApp(req) {
  const custom = String(req?.headers?.['x-client-name'] || req?.headers?.['x-title'] || '').trim();
  if (custom === 'OmniDesk-Console-Test') return 'OmniDesk 控制台测试';
  if (custom) return custom.slice(0, 80);
  const ua = String(req?.headers?.['user-agent'] || '').trim();
  if (!ua) return 'unknown';
  if (/cursor/i.test(ua)) return 'Cursor';
  if (/claude/i.test(ua)) return 'Claude Code';
  if (/openai|python/i.test(ua)) return 'Python/OpenAI SDK';
  if (/node|undici/i.test(ua)) return 'Node.js Client';
  if (/curl/i.test(ua)) return 'cURL';
  return ua.slice(0, 60);
}

function isRetryableStatus(statusCode) {
  return statusCode === 408 || statusCode === 429 || (statusCode >= 500 && statusCode <= 599);
}

/**
 * 向上游模型发起一次请求（兼容直连 fetch 与 1.0 HTTP CONNECT 系统代理）
 */
async function callUpstreamOnce(model, endpointPath, bodyObj, bridge, { signal, timeoutMs }) {
  const capability = endpointPath === '/embeddings' ? 'embeddings' : 'chat';
  const targetUrl = bridge.buildUpstreamUrl(model.baseUrl, endpointPath, {
    capability,
    protocol: model.protocol,
    endpoints: model.endpoints
  });
  if (!targetUrl) {
    throw new Error(`模型 [${model.displayName || model.modelName}] 缺少有效 Base URL`);
  }

  await assertSafeExternalUrl(targetUrl, {
    allowPrivateNetwork: true,
    selfPort: Number(process.env.PORT || 3456),
    skipDnsLookup: Boolean(model.useProxy)
  });

  const headers = {
    'Content-Type': 'application/json',
    Accept: bodyObj.stream ? 'text/event-stream, application/json' : 'application/json'
  };
  if (model.apiKey) {
    headers.Authorization = `Bearer ${model.apiKey}`;
  }

  const upstreamPayload = { ...bodyObj, model: model.modelName };
  if (upstreamPayload.stream && endpointPath === '/chat/completions' && !upstreamPayload.stream_options) {
    upstreamPayload.stream_options = { include_usage: true };
  }
  const bodyStr = JSON.stringify(upstreamPayload);

  const ac = new AbortController();
  const onParentAbort = () => ac.abort();
  if (signal) {
    if (signal.aborted) ac.abort();
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => ac.abort(), timeoutMs || 90000);

  try {
    const proxyUrl = model.useProxy && typeof bridge.getSystemProxyUrl === 'function'
      ? bridge.getSystemProxyUrl()
      : '';
    if (proxyUrl && typeof bridge.requestViaHttpProxy === 'function') {
      const proxyRes = await bridge.requestViaHttpProxy(targetUrl, {
        method: 'POST',
        headers,
        body: bodyStr,
        proxyUrlStr: proxyUrl,
        signal: ac.signal
      });
      return {
        status: proxyRes.statusCode || 500,
        headers: proxyRes.headers || {},
        isNodeStream: true,
        stream: proxyRes,
        cleanup: () => {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onParentAbort);
        }
      };
    }

    const resp = await fetch(targetUrl, {
      method: 'POST',
      headers,
      body: bodyStr,
      signal: ac.signal
    });
    const resHeaders = {};
    resp.headers.forEach((v, k) => { resHeaders[k.toLowerCase()] = v; });
    return {
      status: resp.status,
      headers: resHeaders,
      isNodeStream: false,
      response: resp,
      cleanup: () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onParentAbort);
      }
    };
  } catch (err) {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
    throw err;
  }
}

async function readUpstreamText(up) {
  try {
    if (up.isNodeStream) {
      const chunks = [];
      for await (const ch of up.stream) {
        chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
      }
      return Buffer.concat(chunks).toString('utf8');
    }
    return await up.response.text();
  } finally {
    up.cleanup?.();
  }
}

/**
 * 处理本地 AI Gateway 路由（/v1/*）
 * @returns {Promise<boolean>} 是否已处理
 */
async function handleGatewayRoute(req, res, pathname, bridge) {
  if (!pathname.startsWith('/v1/')) return false;

  const cfg = readGatewayConfig();
  if (!cfg.enabled) {
    sendOpenAiError(res, 503, 'OmniDesk 本地 AI Gateway 当前已关闭，请在 AI 工作台开启', 'server_error', 'gateway_disabled');
    return true;
  }

  if (!verifyGatewayAuth(req, cfg)) {
    sendOpenAiError(res, 401, 'Invalid OmniDesk Gateway API Key（请携带 Authorization: Bearer sk-omni-...）', 'authentication_error', 'invalid_api_key');
    return true;
  }

  const fetchModels = (opts) => {
    if (typeof bridge.getModels === 'function') return bridge.getModels(opts) || [];
    if (typeof bridge.listAllModels === 'function') return bridge.listAllModels(opts) || [];
    return [];
  };

  // 1. GET /v1/models
  if (req.method === 'GET' && pathname === '/v1/models') {
    const models = fetchModels({ includeSecrets: false });
    const nowSec = Math.floor(Date.now() / 1000);
    const aliasItems = (cfg.aliases || []).map((a) => ({
      id: a.id,
      object: 'model',
      created: nowSec,
      owned_by: 'omnidesk-gateway-alias'
    }));
    const modelItems = models.map((m) => ({
      id: m.modelName || m.id,
      object: 'model',
      created: Math.floor((m.createdAt || Date.now()) / 1000),
      owned_by: m.source || 'omnidesk'
    }));
    // 按 id 去重
    const seen = new Set();
    const data = [];
    for (const item of [...aliasItems, ...modelItems]) {
      if (!item.id || seen.has(item.id)) continue;
      seen.add(item.id);
      data.push(item);
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ object: 'list', data }));
    return true;
  }

  // 2. POST /v1/chat/completions 或 POST /v1/embeddings
  if (req.method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/v1/embeddings')) {
    const startedAt = Date.now();
    const traceId = 'gw-' + startedAt.toString(36) + '-' + crypto.randomBytes(4).toString('hex');
    const clientApp = detectClientApp(req);
    const endpointPath = pathname === '/v1/embeddings' ? '/embeddings' : '/chat/completions';

    let payload;
    try {
      payload = await bridge.readJsonBody(req);
    } catch (err) {
      sendOpenAiError(res, Number(err?.statusCode) || 400, `请求 JSON 解析失败: ${err.message}`);
      return true;
    }

    const requestedModel = String(payload?.model || 'auto').trim();
    const wantStream = Boolean(payload?.stream) && pathname === '/v1/chat/completions';
    const requestPreview = buildRequestPreview(payload, pathname);

    const allModels = fetchModels({ includeSecrets: true });
    const { routeRule, candidates } = resolveGatewayRouteCandidates(requestedModel, allModels, cfg);
    if (!candidates.length) {
      insertGatewayLog({
        traceId,
        createdAt: startedAt,
        clientApp,
        endpoint: pathname,
        requestedModel,
        routeRule,
        stream: wantStream,
        statusCode: 404,
        durationMs: Date.now() - startedAt,
        errorText: `未找到匹配模型: ${requestedModel}`,
        requestPreview
      });
      sendOpenAiError(res, 404, `未在 OmniDesk 模型库中找到匹配模型或路由别名: ${requestedModel}`, 'invalid_request_error', 'model_not_found');
      return true;
    }

    const clientAbort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) clientAbort.abort();
    });

    let chosenModel = candidates[0];
    let fallbackCount = 0;
    let lastErrorText = '';
    let lastStatusCode = 502;
    let upstream = null;

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      chosenModel = candidate;
      fallbackCount = i;
      try {
        const up = await callUpstreamOnce(candidate, endpointPath, payload, bridge, {
          signal: clientAbort.signal,
          timeoutMs: cfg.timeoutMs
        });
        if (up.status >= 200 && up.status < 300) {
          upstream = up;
          break;
        }
        const errBody = await readUpstreamText(up);
        lastStatusCode = up.status;
        lastErrorText = errBody.slice(0, 500) || `Upstream HTTP ${up.status}`;
        if (i < candidates.length - 1 && isRetryableStatus(up.status)) {
          bridge.writeAppLog?.('WARN', 'GATEWAY', `主模型返回 HTTP ${up.status}，触发自动降级`, {
            traceId,
            from: candidate.modelName,
            next: candidates[i + 1]?.modelName
          });
          continue;
        }
        // 非可重试错误或已是最后一个候选，直接透传给客户端
        insertGatewayLog({
          traceId,
          createdAt: startedAt,
          clientApp,
          endpoint: pathname,
          requestedModel,
          resolvedModelId: chosenModel.id,
          resolvedModelName: chosenModel.modelName || chosenModel.displayName,
          providerName: chosenModel.source || '',
          routeRule,
          fallbackCount,
          stream: wantStream,
          statusCode: lastStatusCode,
          durationMs: Date.now() - startedAt,
          errorText: lastErrorText,
          requestPreview
        });
        res.writeHead(lastStatusCode, {
          'Content-Type': up.headers['content-type'] || 'application/json; charset=utf-8',
          'X-OmniDesk-Trace-Id': traceId,
          'X-OmniDesk-Resolved-Model': chosenModel.modelName || chosenModel.id,
          'X-OmniDesk-Fallback-Count': String(fallbackCount)
        });
        res.end(errBody);
        return true;
      } catch (err) {
        lastStatusCode = err?.name === 'AbortError' ? 504 : 502;
        lastErrorText = err?.message || String(err);
        if (i < candidates.length - 1 && !clientAbort.signal.aborted) {
          bridge.writeAppLog?.('WARN', 'GATEWAY', `上游连接异常，触发自动降级: ${lastErrorText}`, {
            traceId,
            from: candidate.modelName,
            next: candidates[i + 1]?.modelName
          });
          continue;
        }
      }
    }

    if (!upstream) {
      insertGatewayLog({
        traceId,
        createdAt: startedAt,
        clientApp,
        endpoint: pathname,
        requestedModel,
        resolvedModelId: chosenModel.id,
        resolvedModelName: chosenModel.modelName || chosenModel.displayName,
        providerName: chosenModel.source || '',
        routeRule,
        fallbackCount,
        stream: wantStream,
        statusCode: lastStatusCode,
        durationMs: Date.now() - startedAt,
        errorText: lastErrorText,
        requestPreview
      });
      sendOpenAiError(res, lastStatusCode, `所有候选模型均调用失败: ${lastErrorText}`, 'api_error', 'upstream_failed');
      return true;
    }

    // 3. 流式透传（SSE）+ 旁路解析 TTFT & Usage & Prompt Caching
    if (wantStream) {
      res.writeHead(200, {
        'Content-Type': upstream.headers['content-type'] || 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-OmniDesk-Trace-Id': traceId,
        'X-OmniDesk-Resolved-Model': chosenModel.modelName || chosenModel.id,
        'X-OmniDesk-Fallback-Count': String(fallbackCount)
      });

      let ttftMs = 0;
      let sseBuffer = '';
      let usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0 };
      let previewParts = [];
      let previewLen = 0;

      const inspectSseText = (chunkText) => {
        sseBuffer += chunkText;
        const lines = sseBuffer.split(/\r?\n/);
        sseBuffer = lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const dataStr = line.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') continue;
          try {
            const evt = JSON.parse(dataStr);
            if (evt.usage) {
              usage = extractNormalizedUsage(evt.usage);
            }
            const delta = evt.choices?.[0]?.delta?.content;
            if (typeof delta === 'string' && delta && previewLen < 1200) {
              previewParts.push(delta);
              previewLen += delta.length;
            }
          } catch (_) {}
        }
      };

      try {
        if (upstream.isNodeStream) {
          for await (const chunk of upstream.stream) {
            if (!ttftMs) ttftMs = Date.now() - startedAt;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (!res.writableEnded) res.write(buf);
            inspectSseText(buf.toString('utf8'));
          }
        } else if (upstream.response.body) {
          const reader = upstream.response.body.getReader();
          const decoder = new TextDecoder();
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!ttftMs) ttftMs = Date.now() - startedAt;
            if (value) {
              if (!res.writableEnded) res.write(Buffer.from(value));
              inspectSseText(decoder.decode(value, { stream: true }));
            }
          }
        }
      } catch (err) {
        lastErrorText = err?.message || String(err);
      } finally {
        upstream.cleanup?.();
        if (!res.writableEnded) res.end();
      }

      const cost = estimateUsageCost(chosenModel.modelName || chosenModel.displayName, usage, cfg.pricing);
      insertGatewayLog({
        traceId,
        createdAt: startedAt,
        clientApp,
        endpoint: pathname,
        requestedModel,
        resolvedModelId: chosenModel.id,
        resolvedModelName: chosenModel.modelName || chosenModel.displayName,
        providerName: chosenModel.source || '',
        routeRule,
        fallbackCount,
        stream: true,
        statusCode: 200,
        ttftMs,
        durationMs: Date.now() - startedAt,
        ...usage,
        ...cost,
        errorText: lastErrorText,
        requestPreview,
        responsePreview: previewParts.join('').slice(0, 1200)
      });
      return true;
    }

    // 4. 非流式 JSON 透传 + Usage/费用记账
    const rawText = await readUpstreamText(upstream);
    const durationMs = Date.now() - startedAt;
    let usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0 };
    let responsePreview = '';
    try {
      const parsed = JSON.parse(rawText);
      if (parsed?.usage) usage = extractNormalizedUsage(parsed.usage);
      const msgContent = parsed?.choices?.[0]?.message?.content;
      if (typeof msgContent === 'string') responsePreview = msgContent.slice(0, 1200);
    } catch (_) {}

    const cost = estimateUsageCost(chosenModel.modelName || chosenModel.displayName, usage, cfg.pricing);
    insertGatewayLog({
      traceId,
      createdAt: startedAt,
      clientApp,
      endpoint: pathname,
      requestedModel,
      resolvedModelId: chosenModel.id,
      resolvedModelName: chosenModel.modelName || chosenModel.displayName,
      providerName: chosenModel.source || '',
      routeRule,
      fallbackCount,
      stream: false,
      statusCode: upstream.status,
      ttftMs: durationMs,
      durationMs,
      ...usage,
      ...cost,
      requestPreview,
      responsePreview
    });

    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers['content-type'] || 'application/json; charset=utf-8',
      'X-OmniDesk-Trace-Id': traceId,
      'X-OmniDesk-Resolved-Model': chosenModel.modelName || chosenModel.id,
      'X-OmniDesk-Fallback-Count': String(fallbackCount)
    });
    res.end(rawText);
    return true;
  }

  sendOpenAiError(res, 404, `未知的 Gateway 端点: ${pathname}`, 'invalid_request_error', 'not_found');
  return true;
}

module.exports = {
  verifyGatewayAuth,
  extractNormalizedUsage,
  handleGatewayRoute
};
