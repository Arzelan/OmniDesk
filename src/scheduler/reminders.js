/**
 * OmniDesk 后端定时提醒调度引擎 & SSE 实时推送中心
 *
 * 解决核心痛点：
 * - 以前定时提醒仅在浏览器前端轮询触发，关闭网页后无法弹出提醒，进网页才补弹；
 * - 现在由常驻后端作为唯一调度中心（Single Source of Truth），每 5 秒检查一次到点任务：
 *   1. 网页未打开（或浏览器未授通知权限）时，后端直接调用系统原生桌面通知（Windows WinRT Toast / 气泡），无需打开网页即可准时弹窗；
 *   2. 网页已打开时，通过 SSE 实时推送至前端弹出页内「我知道了」确认框与提示音，并自动去重避免多标签页或系统/浏览器双重打扰；
 *   3. 电脑休眠/关机后积压多条过期提醒时自动合并汇总通知，防止弹窗风暴。
 */

const crypto = require('crypto');
const { sendDesktopNotification } = require('./notifier');

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatDateTimeLocal(dateObj) {
  const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * 计算循环提醒的下一次触发时间戳（严格晚于当前时间）
 */
function computeNextRepeatMs(baseMs, repeat, now = Date.now()) {
  const d = new Date(baseMs);
  let guard = 0;
  while (d.getTime() <= now && guard < 1000) {
    guard++;
    if (repeat === 'daily') d.setDate(d.getDate() + 1);
    else if (repeat === 'weekly') d.setDate(d.getDate() + 7);
    else if (repeat === 'monthly') d.setMonth(d.getMonth() + 1);
    else break;
  }
  return d.getTime();
}

function createReminderScheduler({ readReminders, writeReminders, writeAppLog }) {
  /** @type {Map<string, { id: string, res: import('http').ServerResponse, browserNotify: boolean, connectedAt: number }>} */
  const sseClients = new Map();
  let pollTimer = null;
  let heartbeatTimer = null;
  let isChecking = false;

  function writeSseEvent(res, eventType, data) {
    res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  /**
   * 广播 SSE 事件给所有在线的提醒前端连接
   */
  function broadcast(eventType, data) {
    for (const [id, client] of sseClients.entries()) {
      try {
        writeSseEvent(client.res, eventType, data);
      } catch (_) {
        sseClients.delete(id);
      }
    }
  }

  /**
   * 接入前端 SSE 订阅连接（GET /api/reminders/events?browserNotify=1|0）
   */
  function subscribeSse(req, res, { browserNotify = false } = {}) {
    const clientId = 'rem-sse-' + crypto.randomBytes(6).toString('hex');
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
      browserNotify: Boolean(browserNotify),
      connectedAt: Date.now()
    };
    sseClients.set(clientId, client);

    writeSseEvent(res, 'reminder.connected', {
      clientId,
      ts: Date.now(),
      desktopNotifySupported: ['win32', 'darwin', 'linux'].includes(process.platform)
    });

    req.on('close', () => {
      sseClients.delete(clientId);
    });

    return clientId;
  }

  /**
   * 发送系统原生桌面通知（含多条积压防风暴合并）
   */
  function dispatchDesktopNotifications(firedList, now) {
    if (!firedList.length) return;

    const STALE_MS = 30 * 60 * 1000; // 超过 30 分钟视为电脑休眠/关机期间错过的提醒
    const staleItems = firedList.filter((it) => now - it.dueMs > STALE_MS);
    const freshItems = firedList.filter((it) => now - it.dueMs <= STALE_MS);

    // 准时到点的提醒：不超过 3 条逐条弹窗，超过 3 条合并汇总防炸屏
    if (freshItems.length > 0 && freshItems.length <= 3) {
      for (const item of freshItems) {
        const body = item.content || `预定时间：${String(item.remindAt || '').replace('T', ' ')}`;
        sendDesktopNotification(`⏰ 提醒：${item.title}`, body, { urgent: true });
      }
    } else if (freshItems.length > 3) {
      const preview = freshItems.slice(0, 3).map((x) => x.title).join('、');
      sendDesktopNotification(
        `⏰ 您有 ${freshItems.length} 条到点的定时提醒`,
        `${preview} 等，请打开 OmniDesk 查看详情。`,
        { urgent: true }
      );
    }

    // 电脑关机/休眠期间错过的历史提醒：统一合并为 1 条汇总通知
    if (staleItems.length === 1) {
      const one = staleItems[0];
      const timeStr = String(one.remindAt || '').replace('T', ' ');
      sendDesktopNotification(
        `⏰ 错过提醒：${one.title}`,
        `原定时间 ${timeStr}${one.content ? ` · ${one.content}` : ''}`,
        { urgent: false }
      );
    } else if (staleItems.length > 1) {
      const preview = staleItems.slice(0, 3).map((x) => x.title).join('、');
      sendDesktopNotification(
        `⏰ 您有 ${staleItems.length} 条错过的定时提醒`,
        `${preview}${staleItems.length > 3 ? ' 等' : ''}，请打开 OmniDesk 查看。`,
        { urgent: false }
      );
    }
  }

  /**
   * 单次检查并触发所有到点提醒
   */
  function checkDueReminders() {
    if (isChecking) return { firedCount: 0 };
    isChecking = true;
    try {
      const list = readReminders();
      if (!Array.isArray(list) || !list.length) return { firedCount: 0 };

      const now = Date.now();
      const firedSnapshots = [];
      let mutated = false;

      for (const item of list) {
        if (!item || item.status !== 'pending') continue;
        const dueMs = Number(item.remindAtMs) || Date.parse(item.remindAt);
        if (!dueMs || Number.isNaN(dueMs) || dueMs > now) continue;

        // 记录触发瞬间的快照（保留本次预定时间与详情）
        firedSnapshots.push({
          ...item,
          dueMs,
          triggeredAt: now
        });

        if (item.repeat && item.repeat !== 'none') {
          const nextMs = computeNextRepeatMs(dueMs, item.repeat, now);
          item.remindAt = formatDateTimeLocal(new Date(nextMs));
          item.remindAtMs = nextMs;
          item.triggeredAt = now;
          item.status = 'pending';
          item.acknowledgedAt = 0;
          item.emailSentAt = 0;
        } else {
          item.status = 'triggered';
          item.triggeredAt = now;
        }
        mutated = true;
      }

      if (!mutated) return { firedCount: 0 };

      // 优先原子落盘，确保绝不重复触发
      writeReminders(list);

      const hasOnlineClients = sseClients.size > 0;
      const hasBrowserNotifyClient = Array.from(sseClients.values()).some((c) => c.browserNotify);
      // 网页未打开，或在线网页未开启 Chrome 通知权限时，由后端发送系统原生桌面通知
      const shouldSendDesktop = !hasOnlineClients || !hasBrowserNotifyClient;

      if (shouldSendDesktop) {
        dispatchDesktopNotifications(firedSnapshots, now);
      }

      if (hasOnlineClients) {
        broadcast('reminder.triggered', {
          items: firedSnapshots,
          reminders: list,
          desktopNotified: shouldSendDesktop,
          ts: now
        });
      }

      writeAppLog?.('INFO', 'REMINDER', `后端定时引擎已触发 ${firedSnapshots.length} 条提醒`, {
        count: firedSnapshots.length,
        titles: firedSnapshots.map((x) => x.title),
        onlineClients: sseClients.size,
        desktopNotified: shouldSendDesktop
      });

      return {
        firedCount: firedSnapshots.length,
        desktopNotified: shouldSendDesktop,
        onlineClients: sseClients.size
      };
    } catch (err) {
      writeAppLog?.('ERROR', 'REMINDER', `后端提醒调度检查异常: ${err.message}`);
      return { firedCount: 0, error: err.message };
    } finally {
      isChecking = false;
    }
  }

  /**
   * 手动测试系统原生桌面通知（验证离线弹窗能力）
   */
  function sendTestDesktopNotification() {
    const ok = sendDesktopNotification(
      '⏰ OmniDesk 系统原生桌面通知测试',
      '恭喜！系统级后台桌面通知已正常工作，即使关闭浏览器网页也会准时弹出提醒。',
      { urgent: true }
    );
    return { ok, platform: process.platform };
  }

  /**
   * 启动常驻后台定时调度器与 SSE 心跳
   */
  function start(intervalMs = 5000) {
    if (pollTimer) return;
    // 启动后延迟 1.5 秒执行首次检查，避免阻塞启动日志
    const initTimer = setTimeout(() => {
      checkDueReminders();
    }, 1500);
    if (initTimer.unref) initTimer.unref();

    pollTimer = setInterval(() => {
      checkDueReminders();
    }, Math.max(2000, Number(intervalMs) || 5000));
    if (pollTimer.unref) pollTimer.unref();

    heartbeatTimer = setInterval(() => {
      for (const [id, client] of sseClients.entries()) {
        try {
          client.res.write(': ping\n\n');
        } catch (_) {
          sseClients.delete(id);
        }
      }
    }, 25000);
    if (heartbeatTimer.unref) heartbeatTimer.unref();
  }

  function stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function getStats() {
    return {
      running: Boolean(pollTimer),
      onlineClients: sseClients.size,
      platform: process.platform
    };
  }

  return {
    start,
    stop,
    checkDueReminders,
    subscribeSse,
    sendTestDesktopNotification,
    getStats
  };
}

module.exports = {
  createReminderScheduler
};
