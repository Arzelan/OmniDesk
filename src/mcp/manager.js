/**
 * OmniDesk 2.0 MCP Host 管理引擎（基于官方 @modelcontextprotocol/sdk）
 * - 持久化配置存放在 data/ai/mcp-servers.json
 * - 支持 stdio（本地子进程）、Streamable HTTP 与 SSE 三种传输协议
 * - 支持直接导入标准 Claude Desktop / Cursor 格式的 mcpServers JSON
 */

const crypto = require('crypto');
const { AI_PATHS, ensureAiDirs, readJsonSafe, writeJsonAtomic } = require('../core/paths');

/**
 * 从标准 MCP Apps (ext-apps / mcp-ui) 工具返回值中提取可沙盒渲染的交互式 HTML 微组件
 */
function extractUiWidgetsFromMcpResult(result, serverName = '', toolName = '') {
  const widgets = [];
  const items = Array.isArray(result?.content) ? result.content : [];
  for (let i = 0; i < items.length; i++) {
    const c = items[i];
    if (!c || typeof c !== 'object') continue;
    let html = '';
    let title = '';
    let height = 340;

    if (c.type === 'resource' && c.resource && typeof c.resource === 'object') {
      const mime = String(c.resource.mimeType || '').toLowerCase();
      if (mime.includes('text/html') || mime === 'application/vnd.omnidesk.ui+html') {
        if (typeof c.resource.text === 'string' && c.resource.text.trim()) {
          html = c.resource.text;
        } else if (typeof c.resource.blob === 'string' && c.resource.blob.trim()) {
          try {
            html = Buffer.from(c.resource.blob, 'base64').toString('utf8');
          } catch (_) {}
        }
        title = String(c.resource.title || c.resource.uri || `${serverName}:${toolName}`).trim();
      }
    } else if (c.type === 'ui' && typeof c.html === 'string' && c.html.trim()) {
      html = c.html;
      title = String(c.title || `${serverName}:${toolName}`).trim();
      if (Number(c.height)) height = Number(c.height);
    }

    if (html && Buffer.byteLength(html, 'utf8') <= 200 * 1024) {
      widgets.push({
        id: `mcp-ui-${Date.now().toString(36)}-${i}-${crypto.randomBytes(2).toString('hex')}`,
        title: title || `MCP App (${toolName})`,
        description: `来自 MCP 服务 ${serverName || 'unknown'}`,
        html,
        height: Math.max(120, Math.min(900, Number(height) || 340)),
        source: 'mcp_app'
      });
    }
  }
  return widgets;
}

class McpManager {
  constructor() {
    /** @type {Map<string, { client: any, transport: any, status: string, tools: any[], error: string, connectedAt: number }>} */
    this.runtime = new Map();
  }

  listConfigs() {
    ensureAiDirs();
    const list = readJsonSafe(AI_PATHS.mcpServersFile, []);
    return Array.isArray(list) ? list : [];
  }

  saveConfigs(list) {
    ensureAiDirs();
    writeJsonAtomic(AI_PATHS.mcpServersFile, Array.isArray(list) ? list : []);
  }

  getConfigById(id) {
    return this.listConfigs().find((s) => s.id === id) || null;
  }

  /**
   * 列表视图：合并持久化配置与当前连接运行态
   */
  listServersWithStatus() {
    return this.listConfigs().map((cfg) => {
      const rt = this.runtime.get(cfg.id);
      return {
        ...cfg,
        status: rt?.status || 'disconnected',
        error: rt?.error || '',
        connectedAt: rt?.connectedAt || 0,
        tools: Array.isArray(rt?.tools) ? rt.tools : []
      };
    });
  }

  createServer(payload = {}) {
    const name = String(payload.name || '').trim();
    if (!name) throw new Error('MCP 服务名称不能为空');

    const transport = ['stdio', 'streamable_http', 'sse'].includes(payload.transport)
      ? payload.transport
      : (payload.url ? 'streamable_http' : 'stdio');

    if (transport === 'stdio' && !String(payload.command || '').trim()) {
      throw new Error('stdio 类型 MCP 必须填写启动命令 (command)');
    }
    if (transport !== 'stdio' && !String(payload.url || '').trim()) {
      throw new Error('远程 MCP 必须填写服务地址 (url)');
    }

    const now = Date.now();
    const item = {
      id: payload.id || ('mcp-' + now.toString(36) + '-' + crypto.randomBytes(2).toString('hex')),
      name,
      description: String(payload.description || '').trim(),
      transport,
      command: String(payload.command || '').trim(),
      args: Array.isArray(payload.args)
        ? payload.args.map((a) => String(a))
        : (typeof payload.args === 'string' && payload.args.trim() ? payload.args.trim().split(/\s+/) : []),
      env: payload.env && typeof payload.env === 'object' && !Array.isArray(payload.env) ? payload.env : {},
      url: String(payload.url || '').trim(),
      headers: payload.headers && typeof payload.headers === 'object' && !Array.isArray(payload.headers) ? payload.headers : {},
      enabled: payload.enabled !== false,
      disabledTools: Array.isArray(payload.disabledTools) ? payload.disabledTools : [],
      createdAt: now,
      updatedAt: now
    };

    const list = this.listConfigs();
    list.push(item);
    this.saveConfigs(list);
    return item;
  }

  updateServer(id, patch = {}) {
    const list = this.listConfigs();
    const idx = list.findIndex((s) => s.id === id);
    if (idx < 0) return null;

    const cur = list[idx];
    const next = {
      ...cur,
      name: patch.name !== undefined ? (String(patch.name).trim() || cur.name) : cur.name,
      description: patch.description !== undefined ? String(patch.description).trim() : cur.description,
      transport: ['stdio', 'streamable_http', 'sse'].includes(patch.transport) ? patch.transport : cur.transport,
      command: patch.command !== undefined ? String(patch.command).trim() : cur.command,
      args: patch.args !== undefined
        ? (Array.isArray(patch.args) ? patch.args.map(String) : String(patch.args).trim().split(/\s+/).filter(Boolean))
        : cur.args,
      env: patch.env !== undefined && typeof patch.env === 'object' ? patch.env : cur.env,
      url: patch.url !== undefined ? String(patch.url).trim() : cur.url,
      headers: patch.headers !== undefined && typeof patch.headers === 'object' ? patch.headers : cur.headers,
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
      disabledTools: Array.isArray(patch.disabledTools) ? patch.disabledTools : cur.disabledTools,
      updatedAt: Date.now()
    };
    list[idx] = next;
    this.saveConfigs(list);
    return next;
  }

  async deleteServer(id) {
    await this.disconnectServer(id);
    const list = this.listConfigs();
    const next = list.filter((s) => s.id !== id);
    if (next.length === list.length) return false;
    this.saveConfigs(next);
    return true;
  }

  /**
   * 一键导入标准 mcpServers JSON（兼容 Claude Desktop / Cursor / VSCode 配置格式）
   */
  importStandardJson(rawObj) {
    const map = rawObj?.mcpServers && typeof rawObj.mcpServers === 'object' ? rawObj.mcpServers : rawObj;
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
      throw new Error('JSON 格式无效，请粘贴包含 mcpServers 对象的标准配置');
    }
    const created = [];
    for (const [name, cfg] of Object.entries(map)) {
      if (!cfg || typeof cfg !== 'object') continue;
      const item = this.createServer({
        name,
        description: cfg.description || `导入自标准 MCP 配置 (${name})`,
        transport: cfg.url ? (cfg.transport === 'sse' ? 'sse' : 'streamable_http') : 'stdio',
        command: cfg.command || '',
        args: Array.isArray(cfg.args) ? cfg.args : [],
        env: cfg.env || {},
        url: cfg.url || '',
        headers: cfg.headers || {},
        enabled: true
      });
      created.push(item);
    }
    return created;
  }

  /**
   * 动态加载官方 MCP SDK 并连接指定 MCP Server
   */
  async connectServer(id) {
    const cfg = this.getConfigById(id);
    if (!cfg) throw new Error('MCP 服务配置不存在');

    await this.disconnectServer(id);
    this.runtime.set(id, { client: null, transport: null, status: 'connecting', tools: [], error: '', connectedAt: 0 });

    try {
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
      let transport;

      if (cfg.transport === 'stdio') {
        const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
        transport = new StdioClientTransport({
          command: cfg.command,
          args: Array.isArray(cfg.args) ? cfg.args : [],
          env: { ...process.env, ...(cfg.env || {}) }
        });
      } else if (cfg.transport === 'sse') {
        const { SSEClientTransport } = await import('@modelcontextprotocol/sdk/client/sse.js');
        transport = new SSEClientTransport(new URL(cfg.url), {
          requestInit: cfg.headers && Object.keys(cfg.headers).length ? { headers: cfg.headers } : undefined
        });
      } else {
        const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
        transport = new StreamableHTTPClientTransport(new URL(cfg.url), {
          requestInit: cfg.headers && Object.keys(cfg.headers).length ? { headers: cfg.headers } : undefined
        });
      }

      const client = new Client(
        { name: 'OmniDesk', version: '2.0.0' },
        { capabilities: {} }
      );

      await client.connect(transport);
      const listRes = await client.listTools();
      const tools = Array.isArray(listRes?.tools) ? listRes.tools : [];

      this.runtime.set(id, {
        client,
        transport,
        status: 'connected',
        tools,
        error: '',
        connectedAt: Date.now()
      });

      return this.listServersWithStatus().find((s) => s.id === id);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      this.runtime.set(id, {
        client: null,
        transport: null,
        status: 'error',
        tools: [],
        error: msg,
        connectedAt: 0
      });
      throw new Error(`连接 MCP [${cfg.name}] 失败: ${msg}`);
    }
  }

  async disconnectServer(id) {
    const rt = this.runtime.get(id);
    if (!rt) return;
    try {
      if (rt.client && typeof rt.client.close === 'function') {
        await rt.client.close();
      } else if (rt.transport && typeof rt.transport.close === 'function') {
        await rt.transport.close();
      }
    } catch (_) {}
    this.runtime.delete(id);
  }

  /**
   * 优雅停机：断开所有已连接的 MCP 客户端并关闭 stdio 子进程，防止僵尸进程残留
   */
  async disconnectAll() {
    const ids = Array.from(this.runtime.keys());
    await Promise.allSettled(ids.map((id) => this.disconnectServer(id)));
  }

  /**
   * 获取所有已连接且启用的 MCP 工具列表（供统一工具总线装配）
   */
  getActiveMcpTools(allowedServerIds = null) {
    const configs = this.listConfigs();
    const out = [];
    for (const cfg of configs) {
      if (!cfg.enabled) continue;
      if (Array.isArray(allowedServerIds) && !allowedServerIds.includes('*') && !allowedServerIds.includes(cfg.id)) {
        continue;
      }
      const rt = this.runtime.get(cfg.id);
      if (!rt || rt.status !== 'connected' || !Array.isArray(rt.tools)) continue;
      const disabledSet = new Set(Array.isArray(cfg.disabledTools) ? cfg.disabledTools : []);
      for (const t of rt.tools) {
        if (disabledSet.has(t.name)) continue;
        out.push({
          serverId: cfg.id,
          serverName: cfg.name,
          toolName: t.name,
          fullName: `mcp__${cfg.id.replace(/[^a-zA-Z0-9_]/g, '_')}__${t.name}`,
          description: `[MCP:${cfg.name}] ${t.description || t.name}`,
          inputSchema: t.inputSchema || { type: 'object', properties: {} }
        });
      }
    }
    return out;
  }

  /**
   * 调用指定 MCP Server 的工具
   */
  async callTool(serverId, toolName, args = {}) {
    const rt = this.runtime.get(serverId);
    if (!rt || rt.status !== 'connected' || !rt.client) {
      throw new Error(`MCP 服务 (${serverId}) 尚未连接`);
    }
    const result = await rt.client.callTool({
      name: toolName,
      arguments: args && typeof args === 'object' ? args : {}
    });
    const uiWidgets = extractUiWidgetsFromMcpResult(result, rt.config?.name || serverId, toolName);
    const textParts = Array.isArray(result?.content)
      ? result.content
          .filter((c) => !(c?.type === 'resource' && String(c?.resource?.mimeType || '').toLowerCase().includes('text/html')))
          .map((c) => (c.type === 'text' ? c.text : JSON.stringify(c)))
          .join('\n')
      : JSON.stringify(result);
    return {
      isError: Boolean(result?.isError),
      text: textParts || (uiWidgets.length ? `已返回 ${uiWidgets.length} 个交互式 MCP App 组件` : ''),
      uiWidgets,
      raw: result
    };
  }
}

const mcpManager = new McpManager();

module.exports = {
  McpManager,
  mcpManager,
  extractUiWidgetsFromMcpResult
};
