/**
 * OmniDesk 2.0 全局 SSE 事件总线
 * 统一承载前台对话流、工具审批卡片推送、主动消息收件箱通知，以及未来 3.0 画布节点实时状态
 */

const crypto = require('crypto');

class AiEventBus {
  constructor() {
    /** @type {Map<string, { id: string, res: import('http').ServerResponse, filterRunId: string|null, filterSessionId: string|null, connectedAt: number }>} */
    this.clients = new Map();
    // 定期发送 SSE 心跳注释，防止本地代理或浏览器空闲断开连接
    this.heartbeatTimer = setInterval(() => {
      for (const [id, client] of this.clients.entries()) {
        try {
          client.res.write(': ping\n\n');
        } catch (_) {
          this.clients.delete(id);
        }
      }
    }, 25000);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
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
      connectedAt: Date.now()
    };
    this.clients.set(clientId, client);

    // 立即下发连接确认事件
    this._writeEvent(res, 'system.connected', {
      clientId,
      ts: Date.now(),
      filterRunId,
      filterSessionId
    });

    req.on('close', () => {
      this.clients.delete(clientId);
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

  getStats() {
    return {
      activeClients: this.clients.size
    };
  }
}

const aiEventBus = new AiEventBus();

module.exports = {
  AiEventBus,
  aiEventBus
};
