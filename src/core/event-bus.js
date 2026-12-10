/**
 * OmniDesk 2.0 全局 SSE 事件总线
 * 统一承载前台对话流、工具审批卡片推送、主动消息收件箱通知，以及未来 3.0 画布节点实时状态
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AI_PATHS } = require('./paths');

const RUNTIME_CLIENTS_FILE = path.join(AI_PATHS.dataDir, '.runtime-clients.json');

class AiEventBus {
  constructor() {
    /** @type {Map<string, { id: string, res: import('http').ServerResponse, filterRunId: string|null, filterSessionId: string|null, connectedAt: number }>} */
    this.clients = new Map();
    this.bootId = 'boot-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
    // 定期发送 SSE 心跳注释，防止本地代理或浏览器空闲断开连接
    this.heartbeatTimer = setInterval(() => {
      for (const [id, client] of this.clients.entries()) {
        try {
          client.res.write(': ping\n\n');
        } catch (_) {
          this.clients.delete(id);
        }
      }
      if (this.clients.size > 0) this._persistClientSnapshot();
    }, 25000);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
  }

  _persistClientSnapshot() {
    try {
      if (!fs.existsSync(AI_PATHS.dataDir)) fs.mkdirSync(AI_PATHS.dataDir, { recursive: true });
      fs.writeFileSync(
        RUNTIME_CLIENTS_FILE,
        JSON.stringify({
          activeClients: this.clients.size,
          bootId: this.bootId,
          updatedAt: Date.now()
        }),
        'utf8'
      );
    } catch (_) {}
  }

  readLastClientSnapshot() {
    try {
      if (!fs.existsSync(RUNTIME_CLIENTS_FILE)) return null;
      return JSON.parse(fs.readFileSync(RUNTIME_CLIENTS_FILE, 'utf8'));
    } catch (_) {
      return null;
    }
  }

  /**
   * 接入一个新的 SSE 客户端连接
   */
  subscribe(req, res, options = {}) {
    const clientId = 'sse-' + crypto.randomBytes(6).toString('hex');
    const filterRunId = options.runId ? String(options.runId) : null;
    const filterSessionId = options.sessionId ? String(options.sessionId) : null;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders?.();

    const client = {
      id: clientId,
      res,
      filterRunId,
      filterSessionId,
      active: Boolean(options.active),
      visible: Boolean(options.visible),
      connectedAt: Date.now(),
      lastPresenceAt: Date.now()
    };
    this.clients.set(clientId, client);
    this._persistClientSnapshot();

    // 立即下发连接确认事件（含本次进程唯一 bootId，供 SharedWorker 识别服务重启并自动刷新）
    this._writeEvent(res, 'system.connected', {
      clientId,
      bootId: this.bootId,
      ts: Date.now(),
      filterRunId,
      filterSessionId
    });

    req.on('close', () => {
      this.clients.delete(clientId);
      this._persistClientSnapshot();
    });

    return clientId;
  }

  /**
   * 广播标准化 RunEvent / 系统事件
   * 标准事件名示例：run.start / node.start / node.delta / node.approval_required / node.end / run.end / run.error / inbox.new
   */
  emit(eventType, payload = {}, meta = {}) {
    const envelope = {
      event: eventType,
      ts: Date.now(),
      runId: meta.runId || null,
      sessionId: meta.sessionId || null,
      agentId: meta.agentId || null,
      payload
    };

    for (const [id, client] of this.clients.entries()) {
      if (client.filterRunId && envelope.runId && client.filterRunId !== envelope.runId) {
        continue;
      }
      if (client.filterSessionId && envelope.sessionId && client.filterSessionId !== envelope.sessionId) {
        continue;
      }
      try {
        this._writeEvent(client.res, eventType, envelope);
      } catch (_) {
        this.clients.delete(id);
      }
    }
    return envelope;
  }

  _writeEvent(res, eventType, data) {
    res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  /**
   * 更新指定 SSE 客户端的前台活跃状态（可见性与窗口焦点）
   */
  updateClientPresence(clientId, { active, visible } = {}) {
    const client = this.clients.get(String(clientId || ''));
    if (!client) return false;
    if (typeof active === 'boolean') client.active = active;
    if (typeof visible === 'boolean') client.visible = visible;
    client.lastPresenceAt = Date.now();
    return true;
  }

  getStats() {
    let foregroundClients = 0;
    for (const client of this.clients.values()) {
      if (client.active) foregroundClients += 1;
    }
    return {
      activeClients: this.clients.size,
      clients: this.clients.size,
      foregroundClients,
      bootId: this.bootId
    };
  }

  /**
   * 优雅停机：停止心跳定时器并关闭所有 SSE 连接
   */
  closeAll() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const client of this.clients.values()) {
      try {
        if (client.res && !client.res.writableEnded) client.res.end();
      } catch (_) {}
    }
    this.clients.clear();
  }
}

const aiEventBus = new AiEventBus();

module.exports = {
  AiEventBus,
  aiEventBus
};
