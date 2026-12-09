/**
 * 定时提醒前后台活跃状态（Presence）与系统原生通知路由自动化测试（node --test）
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createReminderScheduler } = require('../src/scheduler/reminders');
const { AiEventBus } = require('../src/core/event-bus');

function createMockSsePair() {
  const req = new EventEmitter();
  const chunks = [];
  const res = {
    headersSent: false,
    writeHead() {
      this.headersSent = true;
    },
    flushHeaders() {},
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    }
  };
  return {
    req,
    res,
    chunks,
    parseEvents() {
      const events = [];
      for (const raw of chunks) {
        const match = raw.match(/^event:\s*([^\n]+)\ndata:\s*([\s\S]+?)\n\n$/);
        if (match) {
          events.push({ event: match[1].trim(), data: JSON.parse(match[2]) });
        }
      }
      return events;
    }
  };
}

function makeDueReminder(id = 'rem-1', title = '喝水休息') {
  const dueMs = Date.now() - 1000;
  return {
    id,
    title,
    content: '起身活动 2 分钟',
    remindAt: '2026-12-09T10:00',
    remindAtMs: dueMs,
    repeat: 'none',
    status: 'pending'
  };
}

test('场景 1：网页全部关闭时，到点自动发送系统原生桌面通知', () => {
  let store = [makeDueReminder()];
  const desktopCalls = [];
  const scheduler = createReminderScheduler({
    readReminders: () => store,
    writeReminders: (next) => { store = next; },
    sendDesktopNotification: (title, body, opts) => {
      desktopCalls.push({ title, body, opts });
      return true;
    }
  });

  const res = scheduler.checkDueReminders();
  assert.equal(res.firedCount, 1);
  assert.equal(res.desktopNotified, true);
  assert.equal(res.onlineClients, 0);
  assert.equal(desktopCalls.length, 1);
  assert.match(desktopCalls[0].title, /喝水休息/);
});

test('场景 2：网页打开但切到后台/其他标签页/其他软件（active=false），必须发送系统原生通知且标记 desktopNotified=true', () => {
  let store = [makeDueReminder('rem-bg', '开周会')];
  const desktopCalls = [];
  const scheduler = createReminderScheduler({
    readReminders: () => store,
    writeReminders: (next) => { store = next; },
    sendDesktopNotification: (title, body, opts) => {
      desktopCalls.push({ title, body, opts });
      return true;
    }
  });

  const sse = createMockSsePair();
  // 即使 browserNotify=true，但页面不在前台（active=false），仍由后端发送系统原生通知
  scheduler.subscribeSse(sse.req, sse.res, { browserNotify: true, active: false, visible: false });

  const res = scheduler.checkDueReminders();
  assert.equal(res.firedCount, 1);
  assert.equal(res.onlineClients, 1);
  assert.equal(res.activeClients, 0);
  assert.equal(res.desktopNotified, true);
  assert.equal(desktopCalls.length, 1);

  const triggered = sse.parseEvents().find((e) => e.event === 'reminder.triggered');
  assert.ok(triggered, '应同步广播 SSE 给后台网页以更新列表与确认框');
  assert.equal(triggered.data.desktopNotified, true);
});

test('场景 3：用户正在前台浏览工作台页面（active=true），不弹系统通知，仅页内 SSE 提醒', () => {
  let store = [makeDueReminder('rem-fg', '提交日报')];
  const desktopCalls = [];
  const scheduler = createReminderScheduler({
    readReminders: () => store,
    writeReminders: (next) => { store = next; },
    sendDesktopNotification: (title, body, opts) => {
      desktopCalls.push({ title, body, opts });
      return true;
    }
  });

  const sse = createMockSsePair();
  scheduler.subscribeSse(sse.req, sse.res, { browserNotify: true, active: true, visible: true });

  const res = scheduler.checkDueReminders();
  assert.equal(res.firedCount, 1);
  assert.equal(res.activeClients, 1);
  assert.equal(res.desktopNotified, false);
  assert.equal(desktopCalls.length, 0);

  const triggered = sse.parseEvents().find((e) => e.event === 'reminder.triggered');
  assert.ok(triggered);
  assert.equal(triggered.data.desktopNotified, false);
});

test('场景 4：动态切换前后台（updateClientPresence），切走即弹系统通知、切回即恢复静默', () => {
  let store = [makeDueReminder('rem-sw-1', '切走后的提醒')];
  const desktopCalls = [];
  const scheduler = createReminderScheduler({
    readReminders: () => store,
    writeReminders: (next) => { store = next; },
    sendDesktopNotification: (title, body, opts) => {
      desktopCalls.push({ title, body, opts });
      return true;
    }
  });

  const sse = createMockSsePair();
  const clientId = scheduler.subscribeSse(sse.req, sse.res, { browserNotify: false, active: true, visible: true });
  assert.equal(scheduler.getStats().activeClients, 1);

  // 模拟用户切换到其他标签页或桌面软件
  assert.equal(scheduler.updateClientPresence(clientId, { active: false, visible: false }), true);
  assert.equal(scheduler.getStats().activeClients, 0);

  const r1 = scheduler.checkDueReminders();
  assert.equal(r1.desktopNotified, true);
  assert.equal(desktopCalls.length, 1);

  // 模拟用户切回工作台前台
  assert.equal(scheduler.updateClientPresence(clientId, { active: true, visible: true }), true);
  assert.equal(scheduler.getStats().activeClients, 1);

  store.push(makeDueReminder('rem-sw-2', '切回后的提醒'));
  const r2 = scheduler.checkDueReminders();
  assert.equal(r2.desktopNotified, false);
  assert.equal(desktopCalls.length, 1);

  // 模拟网页关闭
  sse.req.emit('close');
  assert.equal(scheduler.getStats().onlineClients, 0);
  assert.equal(scheduler.getStats().activeClients, 0);
});

test('场景 5：系统原生通知发送失败时，desktopNotified 为 false 以便前端浏览器通知兜底', () => {
  let store = [makeDueReminder('rem-fail', '兜底测试')];
  const scheduler = createReminderScheduler({
    readReminders: () => store,
    writeReminders: (next) => { store = next; },
    sendDesktopNotification: () => false
  });

  const sse = createMockSsePair();
  scheduler.subscribeSse(sse.req, sse.res, { browserNotify: true, active: false, visible: false });

  const res = scheduler.checkDueReminders();
  assert.equal(res.firedCount, 1);
  assert.equal(res.desktopNotified, false);
  const triggered = sse.parseEvents().find((e) => e.event === 'reminder.triggered');
  assert.equal(triggered.data.desktopNotified, false);
});

test('场景 6：AiEventBus 准确区分总连接数（clients）与前台活跃数（foregroundClients）', () => {
  const bus = new AiEventBus();
  clearInterval(bus.heartbeatTimer);

  const sse = createMockSsePair();
  const cid = bus.subscribe(sse.req, sse.res, { active: true, visible: true });
  assert.equal(bus.getStats().clients, 1);
  assert.equal(bus.getStats().foregroundClients, 1);

  assert.equal(bus.updateClientPresence(cid, { active: false, visible: false }), true);
  assert.equal(bus.getStats().clients, 1);
  assert.equal(bus.getStats().foregroundClients, 0);

  sse.req.emit('close');
  assert.equal(bus.getStats().clients, 0);
  assert.equal(bus.getStats().foregroundClients, 0);
});
