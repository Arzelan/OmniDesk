/**
 * OmniDesk 核心安全守卫模块（Single Source of Truth）
 * - HTTP 入口 Host 白名单校验（防 DNS Rebinding）
 * - 浏览器写请求 Origin / Sec-Fetch-Site / Referer / Content-Type 同源校验（防 CSRF / 跨站 RCE）
 * - 外部请求 SSRF 守卫（协议校验 + DNS 解析后私网/回环/云元数据/自循环端口拦截）
 * - 附件安全响应头与白名单内联判定（防同源存储型 XSS）
 * - 深度日志脱敏（嵌套对象 + URL Query / Bearer / API Key 正则脱敏）
 */

const dns = require('dns').promises;
const net = require('net');

const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// 允许 inline 预览的安全 MIME 白名单（严格排除 text/html、image/svg+xml、application/javascript、text/xml）
const SAFE_INLINE_EXACT_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/avif',
  'application/pdf'
]);

const SENSITIVE_KEY_RE = /(key|token|secret|authorization|password|passwd|pwd|cookie|credential)/i;

/**
 * 规范化主机名（去除端口与 IPv6 方括号，统一小写）
 */
function extractHostname(hostHeader = '') {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end > 0 ? raw.slice(1, end) : raw;
  }
  const idx = raw.lastIndexOf(':');
  return idx > 0 ? raw.slice(0, idx) : raw;
}

/**
 * 构造当前服务允许的本机 Host 白名单
 */
function buildAllowedHostnames(configuredHost = '127.0.0.1') {
  const allowed = new Set(['127.0.0.1', 'localhost', '::1']);
  const h = extractHostname(configuredHost);
  if (h && h !== '0.0.0.0' && h !== '::') {
    allowed.add(h);
  }
  return allowed;
}

/**
 * 判断 Origin / Referer URL 是否属于当前本机同源
 */
function isAllowedOriginUrl(rawOrigin, { port, host = '127.0.0.1' } = {}) {
  try {
    const u = new URL(String(rawOrigin || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const allowedHosts = buildAllowedHostnames(host);
    const originHost = extractHostname(u.hostname);
    if (!allowedHosts.has(originHost)) return false;
    const expectedPort = String(port || 3456);
    const actualPort = u.port || (u.protocol === 'https:' ? '443' : '80');
    return actualPort === expectedPort;
  } catch (_) {
    return false;
  }
}

/**
 * HTTP 入口统一安全校验：
 * 1. 所有请求校验 Host 白名单（防 DNS Rebinding）
 * 2. 写请求（POST/PUT/PATCH/DELETE）校验 Origin / Sec-Fetch-Site / Referer（防跨站 CSRF）
 *    注：本地 CLI（无浏览器上下文头）放行，浏览器任何跨站请求都会携带 Origin 或 Sec-Fetch-Site 并被拦截。
 */
function validateIncomingRequest(req, { port = 3456, host = '127.0.0.1' } = {}) {
  const headers = req?.headers || {};
  const hostHeader = String(headers.host || '').trim();
  const hostname = extractHostname(hostHeader);
  const allowedHosts = buildAllowedHostnames(host);

  if (!hostname || !allowedHosts.has(hostname)) {
    return {
      ok: false,
      status: 403,
      reason: `拒绝非本机 Host 访问 (${hostHeader || 'missing'})`
    };
  }

  const method = String(req?.method || 'GET').toUpperCase();
  if (SAFE_HTTP_METHODS.has(method)) {
    return { ok: true };
  }

  const origin = String(headers.origin || '').trim();
  if (origin) {
    if (!isAllowedOriginUrl(origin, { port, host })) {
      return {
        ok: false,
        status: 403,
        reason: `跨站 Origin 写请求已被拦截 (${origin})`
      };
    }
    return { ok: true };
  }

  const fetchSite = String(headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return {
      ok: false,
      status: 403,
      reason: `跨站 Sec-Fetch-Site 写请求已被拦截 (${fetchSite})`
    };
  }

  const referer = String(headers.referer || '').trim();
  if (referer && !isAllowedOriginUrl(referer, { port, host })) {
    return {
      ok: false,
      status: 403,
      reason: `跨站 Referer 写请求已被拦截`
    };
  }

  return { ok: true };
}

/**
 * 浏览器发出的 JSON 写请求必须声明 application/json，彻底阻断 text/plain 简单 POST 绕过
 */
function assertJsonContentTypeIfBrowser(req) {
  const headers = req?.headers || {};
  const isBrowserContext = Boolean(headers.origin || headers['sec-fetch-site'] || headers.referer);
  if (!isBrowserContext) return;
  const ct = String(headers['content-type'] || '').toLowerCase();
  if (ct && !ct.includes('application/json')) {
    const err = new Error('浏览器写请求必须使用 Content-Type: application/json');
    err.statusCode = 415;
    throw err;
  }
}

/**
 * 统一挂载基础安全响应头
 */
function applySecurityHeaders(res) {
  if (!res || typeof res.setHeader !== 'function') return;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

/**
 * 判定 MIME 类型是否允许 inline 预览（严禁 text/html、image/svg+xml、text/xml、javascript）
 */
function isSafeInlineMime(mimeType) {
  const clean = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (!clean) return false;
  if (SAFE_INLINE_EXACT_MIMES.has(clean)) return true;
  if (clean.startsWith('audio/') || clean.startsWith('video/')) return true;
  return false;
}

/**
 * 将 IPv4 字符串转为 32 位无符号整数
 */
function ipv4ToInt(ip) {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return -1;
  return (((parts[0] << 24) >>> 0) + ((parts[1] << 16) >>> 0) + ((parts[2] << 8) >>> 0) + parts[3]) >>> 0;
}

/**
 * 判定 IP 是否为云元数据 / 链路本地地址（任何场景都必须拦截）
 */
function isCloudMetadataOrLinkLocalIp(ip) {
  const clean = String(ip || '').trim().toLowerCase();
  if (!clean) return true;
  const mappedV4 = clean.startsWith('::ffff:') ? clean.slice(7) : clean;
  if (net.isIPv4(mappedV4)) {
    const n = ipv4ToInt(mappedV4);
    if (n < 0) return true;
    // 169.254.0.0/16 (含 AWS/GCP/Azure 169.254.169.254)
    if ((n & 0xffff0000) >>> 0 === 0xa9fe0000) return true;
    // 100.64.0.0/10 中 100.100.100.200 (阿里云元数据)
    if (mappedV4 === '100.100.100.200') return true;
    return false;
  }
  if (net.isIPv6(clean)) {
    // fe80::/10 链路本地
    if (/^fe[89ab][0-9a-f]:/i.test(clean)) return true;
    return false;
  }
  return false;
}

/**
 * 判定 IP 是否为回环、私网、未指定或保留地址
 */
function isPrivateOrReservedIp(ip) {
  const clean = String(ip || '').trim().toLowerCase();
  if (!clean) return true;
  if (isCloudMetadataOrLinkLocalIp(clean)) return true;
  const mappedV4 = clean.startsWith('::ffff:') ? clean.slice(7) : clean;
  if (net.isIPv4(mappedV4)) {
    const n = ipv4ToInt(mappedV4);
    if (n < 0) return true;
    // 0.0.0.0/8
    if ((n & 0xff000000) >>> 0 === 0x00000000) return true;
    // 10.0.0.0/8
    if ((n & 0xff000000) >>> 0 === 0x0a000000) return true;
    // 127.0.0.0/8
    if ((n & 0xff000000) >>> 0 === 0x7f000000) return true;
    // 172.16.0.0/12
    if ((n & 0xfff00000) >>> 0 === 0xac100000) return true;
    // 192.168.0.0/16
    if ((n & 0xffff0000) >>> 0 === 0xc0a80000) return true;
    // 100.64.0.0/10 (CGNAT)
    if ((n & 0xffc00000) >>> 0 === 0x64400000) return true;
    // 224.0.0.0/4 组播及保留段
    if ((n >>> 28) >= 14) return true;
    return false;
  }
  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true;
    // fc00::/7 (Unique Local Address)
    if (/^f[cd][0-9a-f]{2}:/i.test(clean)) return true;
    return false;
  }
  return true;
}

/**
 * 校验外部目标 URL 的 SSRF 安全性
 * @param {string} rawUrl
 * @param {object} [options]
 * @param {boolean} [options.allowPrivateNetwork=false] 是否允许用户显式配置的本机/局域网服务（如 Ollama / 内网 NAS）
 * @param {number} [options.selfPort=3456] OmniDesk 自身监听端口，防止自循环调用
 * @param {boolean} [options.skipDnsLookup=false] 仅做同步静态检查（如走外部代理时由代理侧解析）
 */
async function assertSafeExternalUrl(rawUrl, options = {}) {
  const {
    allowPrivateNetwork = false,
    selfPort = Number(process.env.PORT || 3456),
    skipDnsLookup = false
  } = options;

  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch (_) {
    throw new Error('无效的目标 URL 格式');
  }

  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`安全策略仅允许 http/https 协议，已拦截: ${u.protocol}`);
  }

  const host = extractHostname(u.hostname);
  if (!host) throw new Error('目标 URL 缺少主机名');

  // 始终拦截常见云元数据域名
  if (host === 'metadata.google.internal' || host === 'metadata.goog' || host === '169.254.169.254' || host === '100.100.100.200') {
    throw new Error(`安全策略禁止访问云元数据地址: ${host}`);
  }

  // 始终拦截指向 OmniDesk 自身端口的自循环请求
  const targetPort = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  const isLoopbackHost = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0';
  if (isLoopbackHost && targetPort === Number(selfPort)) {
    throw new Error(`安全策略禁止请求 OmniDesk 自身服务端口 (${host}:${targetPort})`);
  }

  if (!allowPrivateNetwork && (isLoopbackHost || host.endsWith('.local') || host.endsWith('.internal'))) {
    throw new Error(`安全策略禁止访问本机或内网域名: ${host}`);
  }

  // 直接是 IP 字面量
  if (net.isIP(host)) {
    if (isCloudMetadataOrLinkLocalIp(host)) {
      throw new Error(`安全策略禁止访问链路本地/元数据 IP: ${host}`);
    }
    if (!allowPrivateNetwork && isPrivateOrReservedIp(host)) {
      throw new Error(`安全策略禁止访问私网/回环 IP: ${host}`);
    }
    return u;
  }

  if (skipDnsLookup) return u;

  // DNS 解析后二次校验，防止域名解析到内网/回环/元数据 IP（DNS Rebinding SSRF）
  let records = [];
  try {
    records = await dns.lookup(host, { all: true, verbatim: true });
  } catch (_) {
    // DNS 暂时不可用时放行给下游 fetch/http 报真实网络错（但上面已拦截字面量与本地域名）
    return u;
  }

  for (const rec of records) {
    const addr = rec?.address || '';
    if (isCloudMetadataOrLinkLocalIp(addr)) {
      throw new Error(`安全策略拦截了指向元数据/链路本地地址的域名: ${host} -> ${addr}`);
    }
    if (targetPort === Number(selfPort) && (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1')) {
      throw new Error(`安全策略禁止域名指向 OmniDesk 自身端口: ${host} -> ${addr}:${targetPort}`);
    }
    if (!allowPrivateNetwork && isPrivateOrReservedIp(addr)) {
      throw new Error(`安全策略拦截了指向私网/回环地址的外部域名: ${host} -> ${addr}`);
    }
  }

  return u;
}

/**
 * 脱敏字符串中可能出现的敏感凭据（URL Query Token / Bearer / API Key）
 */
function sanitizeSensitiveText(text) {
  let s = String(text || '');
  if (!s) return s;
  // Bearer / Basic Authorization 值
  s = s.replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  // URL Query 参数中的敏感键
  s = s.replace(/([?&](?:api[_-]?key|token|access[_-]?token|key|secret|password|pwd)=)[^&\s"'`]+/gi, '$1[REDACTED]');
  // 常见 API Key 前缀（sk-xxx / ghp_xxx / AIza...）
  s = s.replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_KEY]');
  return s;
}

/**
 * 递归脱敏日志附加对象（覆盖任意嵌套深度与数组）
 */
function deepSanitizeMeta(value, depth = 0) {
  if (depth > 5) return '[MAX_DEPTH]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeSensitiveText(value);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => deepSanitizeMeta(item, depth + 1));
  }
  const clean = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      clean[k] = '[REDACTED]';
      continue;
    }
    if (v !== undefined && v !== '') {
      clean[k] = deepSanitizeMeta(v, depth + 1);
    }
  }
  return clean;
}

module.exports = {
  extractHostname,
  isAllowedOriginUrl,
  validateIncomingRequest,
  assertJsonContentTypeIfBrowser,
  applySecurityHeaders,
  isSafeInlineMime,
  isCloudMetadataOrLinkLocalIp,
  isPrivateOrReservedIp,
  assertSafeExternalUrl,
  sanitizeSensitiveText,
  deepSanitizeMeta
};
