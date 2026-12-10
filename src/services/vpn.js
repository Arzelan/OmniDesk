/**
 * OmniDesk VPN 订阅解析与拉取服务（从 server.js 抽离）
 * - 解析 subscription-userinfo 流量与到期信息
 * - 兼容 Clash YAML / Base64 / 明文节点链接解码
 * - 支持直连或走系统代理拉取，并接入统一 SSRF 守卫
 */

const { assertSafeExternalUrl } = require('../core/security');

function formatDateLocal(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseSubscriptionUserinfo(headerVal) {
  if (!headerVal) return null;
  const result = {};
  for (const part of String(headerVal).split(';')) {
    const [k, v] = part.split('=').map((s) => (s || '').trim());
    if (k && v && !Number.isNaN(Number(v))) {
      result[k.toLowerCase()] = Number(v);
    }
  }
  if (!Object.keys(result).length) return null;
  const fmtBytes = (b) => {
    if (!b || b <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let val = b;
    while (val >= 1024 && i < units.length - 1) { val /= 1024; i++; }
    return `${val.toFixed(val >= 100 ? 1 : 2)} ${units[i]}`;
  };
  const upload = result.upload || 0;
  const download = result.download || 0;
  const total = result.total || 0;
  const used = upload + download;
  const remaining = Math.max(0, total - used);
  const expireDate = result.expire ? formatDateLocal(new Date(result.expire * 1000)) : '';
  return {
    upload,
    download,
    used,
    total,
    remaining,
    usedText: fmtBytes(used),
    totalText: fmtBytes(total),
    remainingText: fmtBytes(remaining),
    expireDate,
    raw: headerVal
  };
}

function extractNodeDisplayName(uri, idx) {
  try {
    if (/^vmess:\/\//i.test(uri)) {
      const b64 = uri.slice(8).trim();
      const obj = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
      if (obj && obj.ps) return `vmess · ${obj.ps}`;
    }
    const hashIdx = uri.indexOf('#');
    if (hashIdx !== -1) {
      const proto = uri.split('://')[0];
      return `${proto} · ${decodeURIComponent(uri.slice(hashIdx + 1))}`;
    }
  } catch (_) {}
  return `节点 #${idx + 1}: ${uri.slice(0, 48)}`;
}

function parseVpnSubscriptionContent(rawText) {
  const trimmed = String(rawText || '').trim();
  const protoRegex = /^(vmess|vless|trojan|ss|ssr|hysteria|hysteria2|hy2|tuic|socks|http|wireguard):\/\//i;

  if (/^\s*proxies\s*:/m.test(trimmed) || (/^\s*port\s*:/m.test(trimmed) && /^\s*proxy-groups\s*:/m.test(trimmed))) {
    const names = [];
    const nameRegex = /^\s*-\s*\{?\s*name\s*:\s*['"]?([^'",}\r\n]+)['"]?/gm;
    let m;
    while ((m = nameRegex.exec(trimmed)) !== null && names.length < 300) {
      names.push(m[1].trim());
    }
    return { format: 'Clash YAML', nodeCount: names.length, nodes: names, decodedText: trimmed };
  }

  const plainLines = trimmed.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const plainProtoLines = plainLines.filter((l) => protoRegex.test(l));
  if (plainProtoLines.length > 0) {
    const nodes = plainProtoLines.slice(0, 300).map((line, i) => extractNodeDisplayName(line, i));
    return { format: '节点链接列表 (明文)', nodeCount: plainProtoLines.length, nodes, decodedText: trimmed };
  }

  const compact = trimmed.replace(/\s+/g, '');
  if (compact.length >= 16 && /^[A-Za-z0-9+/=_-]+$/.test(compact)) {
    try {
      const normalized = compact.replace(/-/g, '+').replace(/_/g, '/');
      const decoded = Buffer.from(normalized, 'base64').toString('utf8').trim();
      const decLines = decoded.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const decProtoLines = decLines.filter((l) => protoRegex.test(l));
      if (decProtoLines.length > 0) {
        const nodes = decProtoLines.slice(0, 300).map((line, i) => extractNodeDisplayName(line, i));
        return { format: 'Base64 订阅 (已自动解码)', nodeCount: decProtoLines.length, nodes, decodedText: decoded };
      }
    } catch (_) {}
  }

  return { format: '纯文本 / 其他格式', nodeCount: 0, nodes: [], decodedText: trimmed };
}

function createVpnService({ normalizeBaseUrl, getSystemProxyUrl, requestViaHttpProxy, port }) {
  async function fetchVpnSubscription(urlStr, { useProxy = false, userAgent = 'ClashForWindows/0.20.39' } = {}) {
    const startMs = Date.now();
    const cleanUrl = normalizeBaseUrl(urlStr);
    if (!cleanUrl) throw new Error('订阅地址不能为空');

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 20000);

    let route = 'direct';
    let proxyUrl = '';
    if (useProxy) {
      proxyUrl = getSystemProxyUrl(true);
      if (!proxyUrl) {
        clearTimeout(timer);
        throw new Error('已勾选「通过代理拉取」，但未检测到开启的 Windows 系统代理或 HTTPS_PROXY 环境变量');
      }
      route = proxyUrl;
    }

    try {
      let currentUrl = cleanUrl;
      let status = 0;
      let resHeaders = {};
      let bodyBuf = Buffer.alloc(0);

      for (let redirectCount = 0; redirectCount <= 5; redirectCount++) {
        await assertSafeExternalUrl(currentUrl, {
          allowPrivateNetwork: false,
          selfPort: port,
          skipDnsLookup: useProxy
        });
        const reqHeaders = {
          'User-Agent': userAgent || 'ClashForWindows/0.20.39',
          Accept: '*/*'
        };

        if (useProxy) {
          const proxyRes = await requestViaHttpProxy(currentUrl, {
            method: 'GET',
            headers: reqHeaders,
            body: null,
            proxyUrlStr: proxyUrl,
            signal: controller.signal
          });
          status = proxyRes.statusCode || 0;
          resHeaders = proxyRes.headers || {};
          if ([301, 302, 303, 307, 308].includes(status) && resHeaders.location && redirectCount < 5) {
            proxyRes.resume();
            currentUrl = new URL(resHeaders.location, currentUrl).href;
            continue;
          }
          const chunks = [];
          let totalLen = 0;
          for await (const chunk of proxyRes) {
            totalLen += chunk.length;
            if (totalLen <= 2 * 1024 * 1024) chunks.push(chunk);
          }
          bodyBuf = Buffer.concat(chunks);
          break;
        } else {
          const r = await fetch(currentUrl, {
            method: 'GET',
            headers: reqHeaders,
            redirect: 'follow',
            signal: controller.signal
          });
          status = r.status;
          resHeaders = {};
          r.headers.forEach((v, k) => { resHeaders[k.toLowerCase()] = v; });
          const arrBuf = await r.arrayBuffer();
          bodyBuf = Buffer.from(arrBuf.slice(0, 2 * 1024 * 1024));
          break;
        }
      }

      clearTimeout(timer);
      const ms = Date.now() - startMs;
      const rawText = bodyBuf.toString('utf8');
      const parsed = parseVpnSubscriptionContent(rawText);
      const userinfo = parseSubscriptionUserinfo(resHeaders['subscription-userinfo']);

      const maxPreview = 120000;
      return {
        ok: status >= 200 && status < 300,
        status,
        ms,
        route,
        sizeBytes: bodyBuf.length,
        contentType: resHeaders['content-type'] || '',
        userinfo,
        format: parsed.format,
        nodeCount: parsed.nodeCount,
        nodes: parsed.nodes,
        decodedText: parsed.decodedText.length > maxPreview
          ? parsed.decodedText.slice(0, maxPreview) + '\n... (内容过长，已截断前 120KB)'
          : parsed.decodedText,
        rawText: rawText.length > maxPreview
          ? rawText.slice(0, maxPreview) + '\n... (原始内容过长，已截断前 120KB)'
          : rawText
      };
    } catch (err) {
      clearTimeout(timer);
      if (timedOut) {
        throw new Error('拉取订阅超时 (20s 无响应)，可尝试切换直连/系统代理');
      }
      const causeMsg = err.cause ? (err.cause.message || err.cause.code || String(err.cause)) : '';
      throw new Error(`拉取订阅失败: ${err.message}${causeMsg ? ` [${causeMsg}]` : ''}`);
    }
  }

  return {
    parseSubscriptionUserinfo,
    parseVpnSubscriptionContent,
    extractNodeDisplayName,
    fetchVpnSubscription
  };
}

module.exports = {
  parseSubscriptionUserinfo,
  parseVpnSubscriptionContent,
  extractNodeDisplayName,
  createVpnService
};
