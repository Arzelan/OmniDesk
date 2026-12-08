/**
 * OmniDesk 2.0 统一多模态 LLM 适配层
 * - 无缝复用 1.0 的 buildUpstreamUrl、系统代理（requestViaHttpProxy）与加密金库解密
 * - 统一封装：流式对话（含思考过程与视觉多模态）、生图、语音合成(TTS)、语音识别(STT)、异步视频生成
 * - 自动将核心能力注册为标准 RunnableNode，为 3.0 画布工作流做好底层抽象
 */

const { saveAssetFromBuffer, saveAssetFromBase64, readAssetBuffer, readAssetDataUrl, createMediaJob, updateMediaJob, getMediaJob } = require('../core/assets');
const { aiEventBus } = require('../core/event-bus');
const { nodeTypeRegistry } = require('../core/runnable');
const { applyThinkingParams, stripThinkingParams, shouldRetryWithoutThinking } = require('../core/thinking-policy');

function makeVaultLockedError(msg = '加密金库已锁定，请先点击顶部「🔒 解锁金库」后再调用真实模型') {
  const err = new Error(msg);
  err.code = 'VAULT_LOCKED';
  return err;
}

function isLockedStr(val, bridge) {
  const s = String(val || '');
  if (!s) return false;
  if (bridge && typeof bridge.isLockedPlaceholderStr === 'function' && bridge.isLockedPlaceholderStr(s)) {
    return true;
  }
  return s.includes('已锁定') || s.includes('••••') || s.includes('[加密金库已锁定]');
}

/**
 * 校验模型凭据是否可用（支持 1.0 金库已解锁或 2.0 服务端纯内存运行态托管快照）
 */
function assertModelReady(model, slotLabel = '目标模型', bridge = null) {
  if (!model) {
    throw new Error(`未配置${slotLabel}，请先在「模型槽位与底座」中绑定对应模型`);
  }
  if (!model.isDemo) {
    if (isLockedStr(model.apiKey, bridge) || isLockedStr(model.baseUrl, bridge) || isLockedStr(model.modelName, bridge)) {
      throw makeVaultLockedError();
    }
    const runtimeReady = bridge?.getRuntimeCacheStatus ? bridge.getRuntimeCacheStatus().ready : true;
    if (bridge && typeof bridge.isVaultEnabled === 'function' && bridge.isVaultEnabled() && !bridge.isVaultUnlocked() && !runtimeReady) {
      throw makeVaultLockedError();
    }
    if (!model.baseUrl) {
      throw new Error(`模型 [${model.displayName || model.modelName}] 缺少 Base URL`);
    }
    if (model.apiKey && /[^\x20-\x7E]/.test(String(model.apiKey))) {
      throw new Error(`模型 [${model.displayName || model.modelName}] 的 API Key 包含非 ASCII 字符，请检查金库是否已解锁或密钥是否粘贴有误`);
    }
  }
}

/**
 * 统一上游 HTTP 请求（自动根据 model.useProxy 切换直连 fetch 或 1.0 HTTP CONNECT 代理）
 */
async function upstreamRequest(model, capability, options, bridge) {
  const {
    method = 'POST',
    endpointPath = '',
    customUrl = '',
    headers = {},
    body = null,
    signal = undefined
  } = options || {};

  const targetUrl = customUrl || bridge.buildUpstreamUrl(model.baseUrl, endpointPath, {
    capability,
    protocol: model.protocol,
    endpoints: model.endpoints
  });
  if (!targetUrl) {
    throw new Error('无法拼接有效的模型请求地址');
  }

  const reqHeaders = { ...headers };
  if (model.apiKey && !reqHeaders.Authorization && !reqHeaders.authorization) {
    reqHeaders.Authorization = `Bearer ${model.apiKey}`;
  }

  const proxyUrl = model.useProxy ? bridge.getSystemProxyUrl() : '';
  if (proxyUrl && typeof bridge.requestViaHttpProxy === 'function') {
    const proxyRes = await bridge.requestViaHttpProxy(targetUrl, {
      method,
      headers: reqHeaders,
      body,
      proxyUrlStr: proxyUrl,
      signal
    });
    return {
      url: targetUrl,
      status: proxyRes.statusCode || 500,
      ok: (proxyRes.statusCode || 500) >= 200 && (proxyRes.statusCode || 500) < 300,
      headers: proxyRes.headers || {},
      stream: proxyRes, // Node IncomingMessage (async iterable)
      async text() {
        const chunks = [];
        for await (const c of proxyRes) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        return Buffer.concat(chunks).toString('utf8');
      },
      async buffer() {
        const chunks = [];
        for await (const c of proxyRes) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        return Buffer.concat(chunks);
      }
    };
  }

  const res = await fetch(targetUrl, {
    method,
    headers: reqHeaders,
    body,
    signal
  });

  return {
    url: targetUrl,
    status: res.status,
    ok: res.ok,
    headers: Object.fromEntries(res.headers.entries()),
    stream: res.body, // Web ReadableStream (async iterable in Node 22)
    text: () => res.text(),
    buffer: async () => Buffer.from(await res.arrayBuffer())
  };
}

/**
 * 将历史会话消息转换为 OpenAI 兼容多模态 messages 数组
 */
function buildApiMessages(historyMessages, systemPrompt = '') {
  const out = [];
  if (systemPrompt && systemPrompt.trim()) {
    out.push({ role: 'system', content: systemPrompt.trim() });
  }
  for (const m of historyMessages) {
    if (!m || !m.role) continue;
    const imageAssets = (m.assets || []).filter((a) => String(a.mimeType || '').startsWith('image/'));
    if (m.role === 'user' && imageAssets.length > 0) {
      const parts = [];
      if (m.content && m.content.trim()) {
        parts.push({ type: 'text', text: m.content });
      }
      for (const a of imageAssets) {
        const data = readAssetDataUrl(a.assetId);
        if (data?.dataUrl) {
          parts.push({ type: 'image_url', image_url: { url: data.dataUrl } });
        }
      }
      out.push({ role: 'user', content: parts });
    } else if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      out.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.tool_calls
      });
    } else if (m.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: m.tool_call_id,
        name: m.name || undefined,
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')
      });
    } else {
      out.push({ role: m.role, content: m.content || '' });
    }
  }
  return out;
}

/**
 * 1. 流式多模态对话（支持思考过程 reasoning_content 与 <think> 标签自动分离）
 */
async function chatStream(model, options, bridge) {
  assertModelReady(model, '对话模型', bridge);
  const {
    messages = [],
    systemPrompt = '',
    temperature = 0.7,
    maxTokens = undefined,
    enableThinking = false,
    tools = [],
    signal = undefined,
    onDelta = () => {}
  } = options || {};

  // 内置演示模型模拟流式输出，方便零配置直接体验
  if (model.isDemo) {
    return runDemoChatStream(model, messages, { enableThinking, signal, onDelta });
  }

  const apiMessages = buildApiMessages(messages, systemPrompt);
  const basePayload = {
    model: model.modelName,
    messages: apiMessages,
    stream: true,
    temperature
  };
  if (maxTokens) basePayload.max_tokens = Number(maxTokens);
  if (Array.isArray(tools) && tools.length > 0) {
    basePayload.tools = tools;
    basePayload.tool_choice = 'auto';
  }
  const { payload, injectedKeys } = applyThinkingParams(basePayload, model, Boolean(enableThinking));

  let resp = await upstreamRequest(
    model,
    'chat',
    {
      method: 'POST',
      endpointPath: '/chat/completions',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(payload),
      signal
    },
    bridge
  );

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    // 若上游不识别思考控制字段（如严格校验网关返回 400/422），自动剥离字段降级重试一次
    if (shouldRetryWithoutThinking(resp.status, errText, injectedKeys)) {
      const fallbackPayload = stripThinkingParams(payload);
      resp = await upstreamRequest(
        model,
        'chat',
        {
          method: 'POST',
          endpointPath: '/chat/completions',
          headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
          body: JSON.stringify(fallbackPayload),
          signal
        },
        bridge
      );
      if (!resp.ok) {
        const retryErrText = await resp.text().catch(() => '');
        throw new Error(`模型请求失败 (${resp.status}): ${retryErrText.slice(0, 400)}`);
      }
    } else {
      throw new Error(`模型请求失败 (${resp.status}): ${errText.slice(0, 400)}`);
    }
  }

  const contentType = String(resp.headers['content-type'] || '').toLowerCase();
  // 若上游返回非流式 JSON，优雅兼容解析
  if (contentType.includes('application/json')) {
    const rawJson = JSON.parse(await resp.text());
    const msg = rawJson?.choices?.[0]?.message || {};
    const reasoning = msg.reasoning_content || '';
    const content = msg.content || '';
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (reasoning) onDelta({ type: 'reasoning', text: reasoning });
    if (content) onDelta({ type: 'content', text: content });
    return {
      content,
      reasoning,
      toolCalls,
      usage: rawJson.usage || null,
      modelName: model.displayName || model.modelName
    };
  }

  let fullContent = '';
  let fullReasoning = '';
  let usage = null;
  let buffer = '';
  let inThinkTag = false;
  // 聚合流式分片下发的 tool_calls（按 index 拼接 function.name 与 arguments）
  const toolCallsByIndex = new Map();
  const decoder = new TextDecoder('utf-8');

  const emitSplitText = (chunkText) => {
    if (!chunkText) return;
    let rest = chunkText;
    while (rest.length > 0) {
      if (!inThinkTag) {
        const startIdx = rest.indexOf('<think>');
        if (startIdx === -1) {
          fullContent += rest;
          onDelta({ type: 'content', text: rest });
          break;
        }
        const before = rest.slice(0, startIdx);
        if (before) {
          fullContent += before;
          onDelta({ type: 'content', text: before });
        }
        inThinkTag = true;
        rest = rest.slice(startIdx + 7);
      } else {
        const endIdx = rest.indexOf('</think>');
        if (endIdx === -1) {
          fullReasoning += rest;
          onDelta({ type: 'reasoning', text: rest });
          break;
        }
        const thought = rest.slice(0, endIdx);
        if (thought) {
          fullReasoning += thought;
          onDelta({ type: 'reasoning', text: thought });
        }
        inThinkTag = false;
        rest = rest.slice(endIdx + 8);
      }
    }
  };

  for await (const rawChunk of resp.stream) {
    const text = typeof rawChunk === 'string' ? rawChunk : decoder.decode(rawChunk, { stream: true });
    buffer += text;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('data:')) continue;
      const dataStr = trimmed.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;
      try {
        const parsed = JSON.parse(dataStr);
        if (parsed.usage) usage = parsed.usage;
        const delta = parsed?.choices?.[0]?.delta;
        if (!delta) continue;
        if (delta.reasoning_content) {
          fullReasoning += delta.reasoning_content;
          onDelta({ type: 'reasoning', text: delta.reasoning_content });
        }
        if (delta.content) {
          emitSplitText(delta.content);
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = Number.isInteger(tc.index) ? tc.index : toolCallsByIndex.size;
            if (!toolCallsByIndex.has(idx)) {
              toolCallsByIndex.set(idx, {
                id: tc.id || `call_${Date.now().toString(36)}_${idx}`,
                type: 'function',
                function: { name: '', arguments: '' }
              });
            }
            const entry = toolCallsByIndex.get(idx);
            if (tc.id) entry.id = tc.id;
            if (tc.function?.name) entry.function.name += tc.function.name;
            if (tc.function?.arguments) entry.function.arguments += tc.function.arguments;
          }
        }
      } catch (_) {}
    }
  }

  const toolCalls = Array.from(toolCallsByIndex.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v)
    .filter((v) => v.function.name);

  return {
    content: fullContent,
    reasoning: fullReasoning,
    toolCalls,
    usage,
    modelName: model.displayName || model.modelName
  };
}

async function runDemoChatStream(model, messages, { enableThinking, signal, onDelta }) {
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const query = lastUser?.content || '你好';
  const hasImg = (lastUser?.assets || []).some((a) => String(a.mimeType || '').startsWith('image/'));

  const demoThought = `正在使用演示模型 [${model.displayName}] 分析你的请求：“${query.slice(0, 40)}”${hasImg ? '（检测到附带图片输入）' : ''}。即将生成结构化回复。`;
  const demoReply = `你好！当前使用的是 OmniDesk 内置演示模型 **${model.displayName}**。\n\n你刚才发送的内容是：\n> ${query}\n${hasImg ? '\n✅ 已成功接收到你上传的图片附件（`AssetRef` 本地持久化正常）。\n' : ''}\n你可以在顶部「模型槽位与底座」中绑定你在 1.0 配置的真实 API 模型，即可进行真实多模态对话、生图、生视频与语音交互。`;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let fullReasoning = '';
  let fullContent = '';

  if (enableThinking || model.demoProfile?.hasThinking) {
    for (let i = 0; i < demoThought.length; i += 4) {
      if (signal?.aborted) throw new Error('已取消生成');
      const slice = demoThought.slice(i, i + 4);
      fullReasoning += slice;
      onDelta({ type: 'reasoning', text: slice });
      await sleep(25);
    }
  }
  for (let i = 0; i < demoReply.length; i += 6) {
    if (signal?.aborted) throw new Error('已取消生成');
    const slice = demoReply.slice(i, i + 6);
    fullContent += slice;
    onDelta({ type: 'content', text: slice });
    await sleep(20);
  }

  return {
    content: fullContent,
    reasoning: fullReasoning,
    usage: { prompt_tokens: 42, completion_tokens: fullContent.length, total_tokens: 42 + fullContent.length },
    modelName: model.displayName
  };
}

/**
 * 2. 图像生成（支持 b64_json 与远程 url 自动下载落盘为 AssetRef）
 */
async function generateImage(model, options, bridge) {
  assertModelReady(model, '图片生成模型', bridge);
  const { prompt = '', size = '1024x1024', n = 1, signal = undefined } = options || {};
  if (!String(prompt).trim()) throw new Error('生图提示词不能为空');

  const resp = await upstreamRequest(
    model,
    'image',
    {
      method: 'POST',
      endpointPath: '/images/generations',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: model.modelName,
        prompt: String(prompt).trim(),
        size,
        n: Math.max(1, Math.min(4, Number(n) || 1))
      }),
      signal
    },
    bridge
  );

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`生图请求失败 (${resp.status}): ${errText.slice(0, 400)}`);
  }

  const json = JSON.parse(await resp.text());
  const items = Array.isArray(json.data) ? json.data : [];
  const assets = [];
  let revisedPrompt = '';

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.revised_prompt && !revisedPrompt) revisedPrompt = it.revised_prompt;
    if (it.b64_json) {
      assets.push(
        saveAssetFromBase64(it.b64_json, {
          mimeType: 'image/png',
          filename: `gen-${Date.now()}-${i + 1}.png`,
          sourceType: 'image_gen',
          metadata: { prompt, modelId: model.id, size }
        })
      );
    } else if (it.url) {
      const imgResp = await fetch(it.url, { signal });
      if (imgResp.ok) {
        const buf = Buffer.from(await imgResp.arrayBuffer());
        const mime = imgResp.headers.get('content-type') || 'image/png';
        assets.push(
          saveAssetFromBuffer(buf, {
            mimeType: mime.split(';')[0],
            filename: `gen-${Date.now()}-${i + 1}.png`,
            sourceType: 'image_gen',
            metadata: { prompt, modelId: model.id, size, sourceUrl: it.url }
          })
        );
      }
    }
  }

  return { assets, revisedPrompt };
}

/**
 * 3. 语音合成（TTS：兼容 OpenAI /audio/speech 与 Fish Audio /tts）
 */
async function generateSpeech(model, options, bridge) {
  assertModelReady(model, '语音合成 (TTS) 模型', bridge);
  const { text = '', voice = 'alloy', speed = 1.0, format = 'mp3', referenceId = '', signal = undefined } = options || {};
  if (!String(text).trim()) throw new Error('语音合成文本不能为空');

  const isFish = model.protocol === 'fish-audio' || /fish\.audio/i.test(model.baseUrl || '');
  const body = isFish
    ? {
        text: String(text).trim(),
        format: format || 'mp3',
        ...(referenceId ? { reference_id: referenceId } : {})
      }
    : {
        model: model.modelName,
        input: String(text).trim(),
        voice: voice || 'alloy',
        speed: Number(speed) || 1.0,
        response_format: format || 'mp3'
      };

  const resp = await upstreamRequest(
    model,
    'tts',
    {
      method: 'POST',
      endpointPath: '/audio/speech',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal
    },
    bridge
  );

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`TTS 请求失败 (${resp.status}): ${errText.slice(0, 400)}`);
  }

  const audioBuf = await resp.buffer();
  const mimeType = format === 'wav' ? 'audio/wav' : 'audio/mpeg';
  const asset = saveAssetFromBuffer(audioBuf, {
    mimeType,
    filename: `tts-${Date.now()}.${format === 'wav' ? 'wav' : 'mp3'}`,
    sourceType: 'tts',
    metadata: { text: text.slice(0, 120), voice, modelId: model.id }
  });
  return { asset };
}

/**
 * 4. 语音识别（STT：兼容 OpenAI /audio/transcriptions 与 Fish Audio /asr）
 */
async function transcribeAudio(model, options, bridge) {
  assertModelReady(model, '语音识别 (STT) 模型', bridge);
  const { assetId, language = '', signal = undefined } = options || {};
  const loaded = readAssetBuffer(assetId);
  if (!loaded) throw new Error('音频资产不存在');

  const isFish = model.protocol === 'fish-audio' || /fish\.audio/i.test(model.baseUrl || '');
  const boundary = '----OmniDeskForm' + Date.now().toString(36);
  const parts = [];
  const pushField = (name, val) => {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${val}\r\n`));
  };
  const fileFieldName = isFish ? 'audio' : 'file';
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fileFieldName}"; filename="${loaded.ref.filename}"\r\nContent-Type: ${loaded.ref.mimeType}\r\n\r\n`
    )
  );
  parts.push(loaded.buffer);
  parts.push(Buffer.from('\r\n'));

  if (!isFish) {
    pushField('model', model.modelName);
    if (language) pushField('language', language);
  } else if (language) {
    pushField('language', language);
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  const formBody = Buffer.concat(parts);

  const resp = await upstreamRequest(
    model,
    'stt',
    {
      method: 'POST',
      endpointPath: '/audio/transcriptions',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      body: formBody,
      signal
    },
    bridge
  );

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`STT 请求失败 (${resp.status}): ${errText.slice(0, 400)}`);
  }

  const rawText = await resp.text();
  try {
    const json = JSON.parse(rawText);
    return { text: json.text || json.transcript || rawText, raw: json };
  } catch (_) {
    return { text: rawText.trim() };
  }
}

/**
 * 从中转站 Chat 回复文本中提取视频链接（支持直链 .mp4/.webm/.mov、<video>/<source> 标签、Markdown 链接）
 */
function extractVideoUrlFromText(text) {
  const s = String(text || '');
  if (!s) return '';
  const patterns = [
    /<(?:video|source)[^>]+src=["'](https?:\/\/[^"'\s>]+)["']/i,
    /\]\((https?:\/\/[^\s)]+\.(?:mp4|webm|mov|m3u8)(?:\?[^\s)]*)?)\)/i,
    /(https?:\/\/[^\s"'<>()]+\.(?:mp4|webm|mov|m3u8)(?:\?[^\s"'<>()]*)?)/i,
    /\]\((https?:\/\/[^\s)]+(?:video|download|file|media)[^\s)]*)\)/i
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (m && m[1]) return m[1];
  }
  return '';
}

/**
 * 5. 异步视频生成任务提交与状态轮询（支持标准 /videos/generations 与用户确认后的 /chat/completions 模式）
 */
async function submitVideoJob(model, options, bridge) {
  assertModelReady(model, '视频生成模型', bridge);
  const {
    prompt = '',
    aspectRatio = '16:9',
    duration = 5,
    imageAssetId = '',
    mode = 'standard', // 'standard' | 'chat'
    sessionId = '',
    runId = ''
  } = options || {};
  if (!String(prompt).trim()) throw new Error('生视频提示词不能为空');

  const job = createMediaJob({
    jobType: 'video',
    modelId: model.id,
    status: 'submitting',
    sessionId,
    runId,
    prompt,
    params: { aspectRatio, duration, imageAssetId, mode }
  });

  // 模式 B：用户明确选择走 /chat/completions（兼容 66api / OneAPI / NewAPI 等聚合中转站包装的视频模型）
  if (mode === 'chat') {
    try {
      const userContent = imageAssetId
        ? (() => {
            const imgData = readAssetDataUrl(imageAssetId);
            return imgData?.dataUrl
              ? [{ type: 'text', text: String(prompt).trim() }, { type: 'image_url', image_url: { url: imgData.dataUrl } }]
              : String(prompt).trim();
          })()
        : String(prompt).trim();

      const resp = await upstreamRequest(
        model,
        'chat',
        {
          method: 'POST',
          endpointPath: '/chat/completions',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: model.modelName,
            messages: [{ role: 'user', content: userContent }],
            stream: false
          })
        },
        bridge
      );
      const rawText = await resp.text();
      if (!resp.ok) {
        const failed = updateMediaJob(job.jobId, { status: 'failed', errorText: `[Chat 模式] (${resp.status}) ${rawText.slice(0, 320)}` });
        aiEventBus.emit('media.job_updated', { job: failed }, { sessionId, runId });
        return failed;
      }

      let replyText = rawText;
      try {
        const json = JSON.parse(rawText);
        replyText = json?.choices?.[0]?.message?.content || json?.video_url || json?.url || rawText;
      } catch (_) {}

      const videoUrl = extractVideoUrlFromText(replyText);
      if (videoUrl) {
        try {
          const vidResp = await fetch(videoUrl);
          if (vidResp.ok) {
            const asset = saveAssetFromBuffer(Buffer.from(await vidResp.arrayBuffer()), {
              mimeType: 'video/mp4',
              filename: `video-${Date.now()}.mp4`,
              sourceType: 'video_gen',
              metadata: { prompt, modelId: model.id, sourceUrl: videoUrl, mode: 'chat' }
            });
            const done = updateMediaJob(job.jobId, { status: 'completed', resultAssetId: asset.assetId, errorText: '' });
            aiEventBus.emit('media.job_updated', { job: done }, { sessionId, runId });
            return done;
          }
        } catch (_) {}
        // 若外链受防盗链限制无法由后端直接下载，将链接透出给用户直接访问
        const doneLink = updateMediaJob(job.jobId, {
          status: 'completed',
          errorText: `视频已生成（外部链接）：${videoUrl}`
        });
        aiEventBus.emit('media.job_updated', { job: doneLink }, { sessionId, runId });
        return { ...doneLink, externalVideoUrl: videoUrl };
      }

      const doneText = updateMediaJob(job.jobId, {
        status: 'completed',
        errorText: `Chat 模式返回内容（未检测到直链视频）：${String(replyText).slice(0, 360)}`
      });
      aiEventBus.emit('media.job_updated', { job: doneText }, { sessionId, runId });
      return doneText;
    } catch (err) {
      const failed = updateMediaJob(job.jobId, { status: 'failed', errorText: `[Chat 模式] ${err.message}` });
      aiEventBus.emit('media.job_updated', { job: failed }, { sessionId, runId });
      return failed;
    }
  }

  // 模式 A（默认）：标准异步端点 /videos/generations
  const payload = {
    model: model.modelName,
    prompt: String(prompt).trim(),
    aspect_ratio: aspectRatio,
    duration: Number(duration) || 5
  };
  if (imageAssetId) {
    const imgData = readAssetDataUrl(imageAssetId);
    if (imgData?.dataUrl) payload.image_url = imgData.dataUrl;
  }

  try {
    const resp = await upstreamRequest(
      model,
      'video',
      {
        method: 'POST',
        endpointPath: '/videos/generations',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      },
      bridge
    );
    const rawText = await resp.text();
    if (!resp.ok) {
      const isEndpointUnsupported =
        resp.status === 404 ||
        /endpoint_not_supported|not supported|not open|not found/i.test(rawText);
      const failed = updateMediaJob(job.jobId, { status: 'failed', errorText: `(${resp.status}) ${rawText.slice(0, 300)}` });
      aiEventBus.emit('media.job_updated', { job: failed }, { sessionId, runId });
      return {
        ...failed,
        canFallbackChat: isEndpointUnsupported,
        fallbackReason: isEndpointUnsupported
          ? '上游暂不支持标准 /videos/generations 异步端点，该中转站可能将视频模型包装在 /chat/completions 对话接口中。'
          : ''
      };
    }

    const json = JSON.parse(rawText);
    // 兼容同步直接返回视频 URL 或异步返回 task_id / id
    const directUrl = json?.data?.[0]?.url || json?.video_url || json?.url || '';
    if (directUrl) {
      const vidResp = await fetch(directUrl);
      if (vidResp.ok) {
        const asset = saveAssetFromBuffer(Buffer.from(await vidResp.arrayBuffer()), {
          mimeType: 'video/mp4',
          filename: `video-${Date.now()}.mp4`,
          sourceType: 'video_gen',
          metadata: { prompt, modelId: model.id, sourceUrl: directUrl }
        });
        const done = updateMediaJob(job.jobId, { status: 'completed', resultAssetId: asset.assetId });
        aiEventBus.emit('media.job_updated', { job: done }, { sessionId, runId });
        return done;
      }
    }

    const externalTaskId = String(json.id || json.task_id || json.data?.task_id || '');
    const updated = updateMediaJob(job.jobId, {
      externalTaskId,
      status: externalTaskId ? 'processing' : 'completed'
    });
    aiEventBus.emit('media.job_updated', { job: updated }, { sessionId, runId });
    return updated;
  } catch (err) {
    const failed = updateMediaJob(job.jobId, { status: 'failed', errorText: err.message });
    aiEventBus.emit('media.job_updated', { job: failed }, { sessionId, runId });
    return failed;
  }
}

async function pollVideoJob(jobId, bridge) {
  const job = getMediaJob(jobId);
  if (!job) throw new Error('媒体任务不存在');
  if (job.status === 'completed' || job.status === 'failed') return job;
  if (!job.externalTaskId) return job;

  const model = bridge.getModelById(job.modelId, { includeSecrets: true });
  assertModelReady(model, '视频生成模型', bridge);

  const baseTarget = bridge.buildUpstreamUrl(model.baseUrl, '/videos/generations', {
    capability: 'video',
    protocol: model.protocol,
    endpoints: model.endpoints
  });
  const pollUrl = `${baseTarget.replace(/\/+$/, '')}/${encodeURIComponent(job.externalTaskId)}`;
  const resp = await upstreamRequest(model, 'video', { method: 'GET', customUrl: pollUrl }, bridge);
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    return updateMediaJob(jobId, { errorText: `轮询异常 (${resp.status}): ${errText.slice(0, 200)}` });
  }

  const json = JSON.parse(await resp.text());
  const st = String(json.status || json.state || '').toLowerCase();
  const videoUrl = json.video_url || json.url || json?.data?.[0]?.url || json?.output?.video_url || '';

  if ((st === 'succeeded' || st === 'completed' || st === 'done' || videoUrl) && videoUrl) {
    const vidResp = await fetch(videoUrl);
    if (vidResp.ok) {
      const asset = saveAssetFromBuffer(Buffer.from(await vidResp.arrayBuffer()), {
        mimeType: 'video/mp4',
        filename: `video-${Date.now()}.mp4`,
        sourceType: 'video_gen',
        metadata: { prompt: job.prompt, modelId: model.id, sourceUrl: videoUrl }
      });
      const done = updateMediaJob(jobId, { status: 'completed', resultAssetId: asset.assetId, errorText: '' });
      aiEventBus.emit('media.job_updated', { job: done }, { sessionId: job.sessionId, runId: job.runId });
      return done;
    }
  }
  if (st === 'failed' || st === 'error') {
    const failed = updateMediaJob(jobId, { status: 'failed', errorText: json.error?.message || json.message || '上游生成失败' });
    aiEventBus.emit('media.job_updated', { job: failed }, { sessionId: job.sessionId, runId: job.runId });
    return failed;
  }
  return job;
}

/**
 * 将核心多模态能力注册为标准 RunnableNode（3.0 画布工作流可直接拖拽编排）
 */
function registerLlmNodes() {
  nodeTypeRegistry.register({
    type: 'llm.chat',
    category: 'llm',
    name: '大模型文本/视觉对话',
    description: '调用对话或视觉模型执行推理并返回文本与思考过程',
    inputSchema: {
      type: 'object',
      properties: {
        messages: { type: 'array' },
        systemPrompt: { type: 'string' },
        temperature: { type: 'number' },
        enableThinking: { type: 'boolean' }
      }
    },
    outputSchema: {
      type: 'object',
      properties: { content: { type: 'string' }, reasoning: { type: 'string' } }
    },
    async execute(input, ctx) {
      const hasImage = (input.messages || []).some((m) =>
        (m.assets || []).some((a) => String(a.mimeType || '').startsWith('image/'))
      );
      let model = input.modelOverride || ctx.resolveModel('chat', { includeSecrets: true }).model;
      // 若附带图片且当前主对话模型不具备 vision 标签，自动路由至 vision 槽位
      if (hasImage && model && !(model.modelTypes || [model.modelType]).includes('vision')) {
        const visionResolved = ctx.resolveModel('vision', { includeSecrets: true }).model;
        if (visionResolved) model = visionResolved;
      }
      const res = await chatStream(
        model,
        {
          messages: input.messages || [],
          systemPrompt: input.systemPrompt || '',
          temperature: input.temperature ?? 0.7,
          enableThinking: !!input.enableThinking,
          tools: Array.isArray(input.tools) ? input.tools : [],
          signal: ctx.abortSignal,
          onDelta: (delta) => {
            ctx.emit('node.delta', delta);
            if (typeof input.onDelta === 'function') input.onDelta(delta);
          }
        },
        ctx.bridge
      );
      return { output: res, usage: res.usage };
    }
  });

  nodeTypeRegistry.register({
    type: 'llm.image',
    category: 'multimodal',
    name: '图像生成',
    description: '调用生图模型并输出落盘后的 AssetRef 图片列表',
    inputSchema: { type: 'object', properties: { prompt: { type: 'string' }, size: { type: 'string' }, n: { type: 'number' } } },
    outputSchema: { type: 'object', properties: { assets: { type: 'array' }, revisedPrompt: { type: 'string' } } },
    async execute(input, ctx) {
      const model = input.modelOverride || ctx.resolveModel('image', { includeSecrets: true }).model;
      const res = await generateImage(model, input, ctx.bridge);
      return { output: res, assets: res.assets };
    }
  });

  nodeTypeRegistry.register({
    type: 'llm.tts',
    category: 'multimodal',
    name: '语音合成 (TTS)',
    description: '将文本合成为本地音频 AssetRef',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, voice: { type: 'string' }, speed: { type: 'number' } } },
    outputSchema: { type: 'object', properties: { asset: { type: 'object' } } },
    async execute(input, ctx) {
      const model = input.modelOverride || ctx.resolveModel('tts', { includeSecrets: true }).model;
      const res = await generateSpeech(model, input, ctx.bridge);
      return { output: res, assets: [res.asset] };
    }
  });

  nodeTypeRegistry.register({
    type: 'llm.stt',
    category: 'multimodal',
    name: '语音识别 (STT)',
    description: '将音频 AssetRef 转写为文本',
    inputSchema: { type: 'object', properties: { assetId: { type: 'string' }, language: { type: 'string' } } },
    outputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    async execute(input, ctx) {
      const model = input.modelOverride || ctx.resolveModel('stt', { includeSecrets: true }).model;
      const res = await transcribeAudio(model, input, ctx.bridge);
      return { output: res };
    }
  });
}

/**
 * 6. 文本向量化（Embedding：兼容 OpenAI / 智谱 / 硅基流动 / Ollama / Jina 等 /embeddings 接口）
 */
async function createEmbeddings(model, inputTexts, bridge) {
  assertModelReady(model, '向量化 (Embedding) 模型', bridge);
  const inputs = (Array.isArray(inputTexts) ? inputTexts : [inputTexts])
    .map((t) => String(t || '').trim().slice(0, 6000));
  if (!inputs.length || inputs.every((t) => !t)) {
    return { vectors: [], dims: 0 };
  }

  const resp = await upstreamRequest(
    model,
    'embedding',
    {
      method: 'POST',
      endpointPath: '/embeddings',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: model.modelName,
        input: inputs.length === 1 ? inputs[0] : inputs
      })
    },
    bridge
  );

  const rawText = await resp.text();
  if (!resp.ok) {
    throw new Error(`Embedding 请求失败 (${resp.status}): ${rawText.slice(0, 320)}`);
  }

  let json;
  try {
    json = JSON.parse(rawText);
  } catch (_) {
    throw new Error('Embedding 响应非合法 JSON');
  }

  const list = Array.isArray(json.data) ? json.data : [];
  list.sort((a, b) => (Number(a.index) || 0) - (Number(b.index) || 0));
  const vectors = list.map((item) => (Array.isArray(item.embedding) ? item.embedding : []));
  const dims = vectors[0]?.length || 0;
  return { vectors, dims, usage: json.usage || null };
}

/**
 * 7. 检索重排（Rerank：兼容硅基流动 / Jina / Cohere / vLLM / 百炼等 /rerank 接口）
 */
async function rerankDocuments(model, options, bridge) {
  assertModelReady(model, '重排 (Rerank) 模型', bridge);
  const { query = '', documents = [], topN = 8 } = options || {};
  const q = String(query || '').trim();
  const docs = (Array.isArray(documents) ? documents : []).map((d) => String(d || '').slice(0, 2000));
  if (!q || !docs.length) return { results: [] };

  const resp = await upstreamRequest(
    model,
    'rerank',
    {
      method: 'POST',
      endpointPath: '/rerank',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: model.modelName,
        query: q,
        documents: docs,
        top_n: Math.min(docs.length, Math.max(1, Number(topN) || 8)),
        return_documents: false
      })
    },
    bridge
  );

  const rawText = await resp.text();
  if (!resp.ok) {
    throw new Error(`Rerank 请求失败 (${resp.status}): ${rawText.slice(0, 320)}`);
  }

  let json;
  try {
    json = JSON.parse(rawText);
  } catch (_) {
    throw new Error('Rerank 响应非合法 JSON');
  }

  const rawList = Array.isArray(json.results)
    ? json.results
    : Array.isArray(json.output?.results)
      ? json.output.results
      : Array.isArray(json.data)
        ? json.data
        : [];

  const results = rawList
    .map((item) => ({
      index: Number(item.index),
      relevanceScore: Number(item.relevance_score ?? item.score ?? 0)
    }))
    .filter((r) => Number.isInteger(r.index) && r.index >= 0 && r.index < docs.length)
    .sort((a, b) => b.relevanceScore - a.relevanceScore);

  return { results };
}

registerLlmNodes();

module.exports = {
  chatStream,
  generateImage,
  generateSpeech,
  transcribeAudio,
  submitVideoJob,
  pollVideoJob,
  createEmbeddings,
  rerankDocuments,
  registerLlmNodes
};
