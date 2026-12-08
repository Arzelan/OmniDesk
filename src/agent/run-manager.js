/**
 * OmniDesk 后台解耦运行态管理器（ActiveRunManager · Detached Run）
 * 核心职责：
 * 1. 将前台 Agent 对话执行生命周期与 HTTP 连接解耦：用户切页/刷新/断网时，后台 Run 继续完整执行并落盘；
 * 2. 维护每个 Run 的有序事件环形缓冲（Event Ring Buffer），支持前端重连按 afterSeq 无遗漏补帧；
 * 3. 仅显式调用 abortRun(runId) 才触发 AbortController.abort() 中止任务；
 * 4. Run 结束后保留有限 TTL（默认 5 分钟）后自动 GC，防止内存泄漏。
 */

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const MAX_BUFFER_EVENTS = 2500;

class ActiveRunManager {
  constructor(options = {}) {
    this.ttlMs = Math.max(1000, Number(options.ttlMs) || DEFAULT_TTL_MS);
    this.maxBufferEvents = Math.max(100, Number(options.maxBufferEvents) || MAX_BUFFER_EVENTS);
    /** @type {Map<string, object>} */
    this.runs = new Map();
    /** @type {Map<string, string>} sessionId -> latest active runId */
    this.sessionActiveRun = new Map();
  }

  /**
   * 注册一个新的后台解耦 Run
   */
  createRun({
    runId,
    sessionId = '',
    agentId = 'default',
    agentName = 'AI 助手',
    abortController = null,
    pendingUserContent = '',
    pendingUserAssets = [],
    regenerateFromNodeId = ''
  }) {
    const entry = {
      runId,
      sessionId: String(sessionId || ''),
      agentId: String(agentId || 'default'),
      agentName: String(agentName || 'AI 助手'),
      status: 'running', // 'running' | 'completed' | 'aborted' | 'failed'
      abortController: abortController || new AbortController(),
      pendingUserContent: String(pendingUserContent || ''),
      pendingUserAssets: Array.isArray(pendingUserAssets) ? pendingUserAssets : [],
      regenerateFromNodeId: String(regenerateFromNodeId || ''),
      seq: 0,
      events: [],
      subscribers: new Set(),
      createdAt: Date.now(),
      endedAt: 0,
      cleanupTimer: null
    };
    this.runs.set(runId, entry);
    if (entry.sessionId) {
      this.sessionActiveRun.set(entry.sessionId, runId);
    }
    return entry;
  }

  getRun(runId) {
    return this.runs.get(String(runId || '')) || null;
  }

  getActiveRunBySession(sessionId) {
    const rid = this.sessionActiveRun.get(String(sessionId || ''));
    if (!rid) return null;
    const entry = this.runs.get(rid);
    if (!entry || entry.status !== 'running') return null;
    return entry;
  }

  getRunSnapshot(runId) {
    const entry = this.getRun(runId);
    if (!entry) return null;
    return {
      runId: entry.runId,
      sessionId: entry.sessionId,
      agentId: entry.agentId,
      agentName: entry.agentName,
      status: entry.status,
      lastSeq: entry.seq,
      pendingUserContent: entry.pendingUserContent,
      pendingUserAssets: entry.pendingUserAssets,
      regenerateFromNodeId: entry.regenerateFromNodeId,
      createdAt: entry.createdAt,
      endedAt: entry.endedAt
    };
  }

  listActiveRuns() {
    const out = [];
    for (const entry of this.runs.values()) {
      if (entry.status === 'running') {
        out.push(this.getRunSnapshot(entry.runId));
      }
    }
    return out;
  }

  /**
   * 写入一条有序事件到环形缓冲，并实时广播给全部已连接的前端订阅者
   */
  pushEvent(runId, eventName, data = {}) {
    const entry = this.runs.get(runId);
    if (!entry) return null;
    entry.seq += 1;
    const record = {
      seq: entry.seq,
      event: String(eventName || 'message'),
      data: data && typeof data === 'object' ? { ...data, _seq: entry.seq } : { value: data, _seq: entry.seq }
    };
    entry.events.push(record);
    // 环形裁剪：超出上限时优先丢弃最早的 delta 事件，保留结构化轨迹与控制事件
    if (entry.events.length > this.maxBufferEvents) {
      const dropIdx = entry.events.findIndex((ev) => ev.event === 'delta');
      entry.events.splice(dropIdx >= 0 ? dropIdx : 0, 1);
    }

    for (const sub of Array.from(entry.subscribers)) {
      try {
        sub.send(record);
      } catch (_) {
        entry.subscribers.delete(sub);
      }
    }
    return record;
  }

  /**
   * 订阅某个 Run 的事件流（支持内存订阅者，便于单测与 HTTP SSE 复用）
   */
  subscribe(runId, { afterSeq = 0, onEvent, onEnd } = {}) {
    const entry = this.runs.get(runId);
    if (!entry) return null;

    const minSeq = Math.max(0, Number(afterSeq) || 0);
    // 1. 先有序回放客户端错过的缓冲事件（Rehydration / Catch-up）
    for (const ev of entry.events) {
      if (ev.seq > minSeq) {
        try { onEvent?.(ev); } catch (_) {}
      }
    }

    // 2. 若 Run 已结束，回放完毕后直接通知结束
    if (entry.status !== 'running') {
      try { onEnd?.(entry.status); } catch (_) {}
      return () => {};
    }

    const sub = {
      send: (ev) => onEvent?.(ev),
      end: (status) => onEnd?.(status)
    };
    entry.subscribers.add(sub);

    // 返回解绑函数：仅断开当前订阅者，绝不影响后台 Run 继续执行
    return () => {
      entry.subscribers.delete(sub);
    };
  }

  /**
   * 将 HTTP SSE 响应流挂载到指定 Run（支持首次连接与切页重连）
   */
  attachHttpStream(runId, req, res, afterSeq = 0) {
    const entry = this.runs.get(runId);
    if (!entry) return false;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });

    const writeRecord = (record) => {
      if (res.writableEnded) return;
      res.write(`id: ${record.seq}\nevent: ${record.event}\ndata: ${JSON.stringify(record.data)}\n\n`);
    };

    const unsubscribe = this.subscribe(runId, {
      afterSeq,
      onEvent: writeRecord,
      onEnd: () => {
        if (!res.writableEnded) {
          try { res.end(); } catch (_) {}
        }
      }
    });

    // 关键根因修复：浏览器断开/切页仅解绑当前订阅者，绝不触发 abortController.abort()！
    req.on('close', () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    });
    return true;
  }

  /**
   * 标记 Run 结束，关闭所有活跃流并启动 TTL 自动回收
   */
  finishRun(runId, finalStatus = 'completed') {
    const entry = this.runs.get(runId);
    if (!entry) return;
    entry.status = finalStatus;
    entry.endedAt = Date.now();

    if (entry.sessionId && this.sessionActiveRun.get(entry.sessionId) === runId) {
      this.sessionActiveRun.delete(entry.sessionId);
    }

    for (const sub of Array.from(entry.subscribers)) {
      try { sub.end(finalStatus); } catch (_) {}
    }
    entry.subscribers.clear();

    if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer);
    entry.cleanupTimer = setTimeout(() => {
      this.runs.delete(runId);
    }, this.ttlMs);
    if (entry.cleanupTimer.unref) entry.cleanupTimer.unref();
  }

  /**
   * 显式中止指定 Run（仅由用户主动点击停止调用）
   */
  abortRun(runId) {
    const entry = this.runs.get(String(runId || ''));
    if (!entry || entry.status !== 'running') return false;
    try {
      entry.abortController.abort();
    } catch (_) {}
    return true;
  }
}

const activeRunManager = new ActiveRunManager();

module.exports = {
  ActiveRunManager,
  activeRunManager
};
