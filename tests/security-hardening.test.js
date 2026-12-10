/**
 * OmniDesk P0 安全加固与数据防丢回归测试
 * 覆盖：DNS Rebinding / CSRF / Content-Type / SSRF / 命令注入 / 只读审批绕过 / 附件 XSS / 深度日志脱敏 / 原子写与损坏隔离
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  validateIncomingRequest,
  assertJsonContentTypeIfBrowser,
  isSafeInlineMime,
  assertSafeExternalUrl,
  sanitizeSensitiveText,
  deepSanitizeMeta
} = require('../src/core/security');
const { approvalGateway } = require('../src/core/approval');
const { assertSafeScriptArgs } = require('../src/tools/registry');
const { isForbiddenPath } = require('../src/tools/workspace');
const { AI_PATHS, writeJsonAtomic, readJsonSafe } = require('../src/core/paths');
const { AiEventBus } = require('../src/core/event-bus');
const { mcpManager } = require('../src/mcp/manager');

test('1. HTTP 入口 Host 白名单校验（防 DNS Rebinding）', () => {
  const evil = validateIncomingRequest({ method: 'GET', headers: { host: 'evil.com:3456' } }, { port: 3456 });
  assert.equal(evil.ok, false);
  assert.equal(evil.status, 403);

  const okLocal = validateIncomingRequest({ method: 'GET', headers: { host: '127.0.0.1:3456' } }, { port: 3456 });
  assert.equal(okLocal.ok, true);

  const okLocalhost = validateIncomingRequest({ method: 'GET', headers: { host: 'localhost:3456' } }, { port: 3456 });
  assert.equal(okLocalhost.ok, true);
});

test('2. 跨站 CSRF 与 text/plain 简单 POST 拦截', () => {
  const crossOrigin = validateIncomingRequest(
    { method: 'POST', headers: { host: '127.0.0.1:3456', origin: 'https://evil.com' } },
    { port: 3456 }
  );
  assert.equal(crossOrigin.ok, false);

  const crossFetchSite = validateIncomingRequest(
    { method: 'POST', headers: { host: '127.0.0.1:3456', 'sec-fetch-site': 'cross-site' } },
    { port: 3456 }
  );
  assert.equal(crossFetchSite.ok, false);

  const crossReferer = validateIncomingRequest(
    { method: 'DELETE', headers: { host: '127.0.0.1:3456', referer: 'https://evil.com/attack' } },
    { port: 3456 }
  );
  assert.equal(crossReferer.ok, false);

  const sameOrigin = validateIncomingRequest(
    { method: 'POST', headers: { host: '127.0.0.1:3456', origin: 'http://127.0.0.1:3456' } },
    { port: 3456 }
  );
  assert.equal(sameOrigin.ok, true);

  // 本地 CLI 无浏览器上下文头放行
  const localCli = validateIncomingRequest(
    { method: 'POST', headers: { host: '127.0.0.1:3456' } },
    { port: 3456 }
  );
  assert.equal(localCli.ok, true);

  // 浏览器上下文用 text/plain 发 JSON 写请求必须被 415 拒绝
  assert.throws(
    () => assertJsonContentTypeIfBrowser({
      headers: { origin: 'http://127.0.0.1:3456', 'content-type': 'text/plain' }
    }),
    (err) => err && err.statusCode === 415
  );

  assert.doesNotThrow(() => assertJsonContentTypeIfBrowser({
    headers: { origin: 'http://127.0.0.1:3456', 'content-type': 'application/json; charset=utf-8' }
  }));
});

test('3. SSRF 守卫：严格拦截私网/元数据/自循环，同时兼容显式配置的 Ollama/NAS', async () => {
  await assert.rejects(() => assertSafeExternalUrl('http://127.0.0.1:8080/admin', { allowPrivateNetwork: false }));
  await assert.rejects(() => assertSafeExternalUrl('http://192.168.1.1/login', { allowPrivateNetwork: false }));
  await assert.rejects(() => assertSafeExternalUrl('http://169.254.169.254/latest/meta-data/', { allowPrivateNetwork: false }));
  await assert.rejects(() => assertSafeExternalUrl('file:///etc/passwd', { allowPrivateNetwork: false }));

  // 允许本机 Ollama / 内网 NAS（allowPrivateNetwork: true）
  await assert.doesNotReject(() => assertSafeExternalUrl('http://127.0.0.1:11434/v1/chat/completions', { allowPrivateNetwork: true, selfPort: 3456 }));
  await assert.doesNotReject(() => assertSafeExternalUrl('http://192.168.1.50:5005/dav/', { allowPrivateNetwork: true, selfPort: 3456 }));

  // 即便 allowPrivateNetwork: true，也绝不允许访问云元数据与 OmniDesk 自身端口
  await assert.rejects(() => assertSafeExternalUrl('http://169.254.169.254/latest/meta-data/', { allowPrivateNetwork: true, selfPort: 3456 }));
  await assert.rejects(() => assertSafeExternalUrl('http://127.0.0.1:3456/api/ai/tools/execute', { allowPrivateNetwork: true, selfPort: 3456 }));
});

test('4. 只读审批白名单防绕过 & 脚本参数防命令注入', () => {
  assert.equal(approvalGateway.isSafeReadonlyCommand('git status'), true);
  assert.equal(approvalGateway.isSafeReadonlyCommand('git log -n 5'), true);
  assert.equal(approvalGateway.isSafeReadonlyCommand('node -v'), true);

  // 换行注入、危险 git 参数、Windows 环境变量与越界路径一律拦截
  assert.equal(approvalGateway.isSafeReadonlyCommand('git status\nwhoami'), false);
  assert.equal(approvalGateway.isSafeReadonlyCommand('git status\r\ncalc'), false);
  assert.equal(approvalGateway.isSafeReadonlyCommand('git diff --output=pwn.txt'), false);
  assert.equal(approvalGateway.isSafeReadonlyCommand('git -c core.pager=calc log'), false);
  assert.equal(approvalGateway.isSafeReadonlyCommand('dir C:\\Windows\\System32'), false);
  assert.equal(approvalGateway.isSafeReadonlyCommand('echo %APPDATA%'), false);
  assert.equal(approvalGateway.isSafeReadonlyCommand('ls ../../data'), false);

  // 自定义脚本参数防注入
  assert.throws(() => assertSafeScriptArgs({ query: 'abc; whoami' }));
  assert.throws(() => assertSafeScriptArgs({ query: 'abc\ncalc' }));
  assert.throws(() => assertSafeScriptArgs({ query: '$(id)' }));
  assert.deepEqual(assertSafeScriptArgs({ query: 'hello-world_123' }), { query: 'hello-world_123' });
});

test('5. 工作区受保护目录校验与附件安全内联白名单（防存储型 XSS）', () => {
  assert.equal(isForbiddenPath(AI_PATHS.dataDir), true);
  assert.equal(isForbiddenPath(path.join(AI_PATHS.dataDir, 'models.json')), true);
  assert.equal(isForbiddenPath('C:\\Windows\\System32'), true);

  assert.equal(isSafeInlineMime('text/html'), false);
  assert.equal(isSafeInlineMime('image/svg+xml'), false);
  assert.equal(isSafeInlineMime('application/javascript'), false);
  assert.equal(isSafeInlineMime('text/xml'), false);

  assert.equal(isSafeInlineMime('image/png'), true);
  assert.equal(isSafeInlineMime('image/webp'), true);
  assert.equal(isSafeInlineMime('application/pdf'), true);
  assert.equal(isSafeInlineMime('audio/mpeg'), true);
});

test('6. 日志深度脱敏：嵌套对象 + URL Query + Bearer + API Key', () => {
  const text = sanitizeSensitiveText('POST https://api.test.com/v1?api_key=abc123456 Authorization: Bearer tok_1234567890 key=sk-abcdefgh12345678');
  assert.equal(text.includes('abc123456'), false);
  assert.equal(text.includes('tok_1234567890'), false);
  assert.equal(text.includes('sk-abcdefgh12345678'), false);

  const meta = deepSanitizeMeta({
    user: 'alice',
    nested: { apiKey: 'secret-1', url: 'https://x.com?token=my_secret_tok', ok: true }
  });
  assert.equal(meta.nested.apiKey, '[REDACTED]');
  assert.equal(meta.nested.url.includes('my_secret_tok'), false);
  assert.equal(meta.nested.ok, true);
});

test('7. 原子写并发安全与损坏 JSON 自动隔离备份（绝不静默丢数据）', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnidesk-sec-test-'));
  try {
    const file = path.join(tmpDir, 'state.json');
    for (let i = 0; i < 20; i++) {
      writeJsonAtomic(file, { seq: i, ok: true });
    }
    const finalVal = readJsonSafe(file, null);
    assert.deepEqual(finalVal, { seq: 19, ok: true });

    // 模拟磁盘 JSON 损坏，验证 readJsonSafe 自动保留 .corrupt 备份
    fs.writeFileSync(file, '{broken json', 'utf8');
    const fallback = readJsonSafe(file, { recovered: true });
    assert.deepEqual(fallback, { recovered: true });
    const files = fs.readdirSync(tmpDir);
    assert.ok(files.some((f) => f.startsWith('state.json.corrupt.')), '应生成 .corrupt 备份文件保留现场');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('8. 优雅停机辅助接口幂等安全', async () => {
  const bus = new AiEventBus();
  bus.closeAll();
  assert.equal(bus.getStats().clients, 0);
  await assert.doesNotReject(() => mcpManager.disconnectAll());
});
