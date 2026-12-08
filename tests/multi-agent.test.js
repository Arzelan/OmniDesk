/**
 * 方案 A 客观验真测试套件（node --test）
 * 覆盖：零循环依赖、环路检测、最大深度拦截、权限隔离、级联取消、Detached Run 断流不断任务与按 afterSeq 补帧续传
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { RunContext } = require('../src/core/runnable');
const { ActiveRunManager } = require('../src/agent/run-manager');
const { createAgentDelegator } = require('../src/agent/orchestrator');
const { executeToolByName } = require('../src/tools/registry');
const { runAgentLoop } = require('../src/agent/loop');

const MOCK_AGENTS = {
  default: { id: 'default', name: '主助手', avatar: '✨', enabledTools: ['*'], modelSlots: {} },
  coder: { id: 'coder', name: '架构师助手', avatar: '💻', enabledTools: ['omnidesk_current_time'], modelSlots: {} },
  reviewer: { id: 'reviewer', name: '审查助手', avatar: '🧐', enabledTools: ['omnidesk_current_time'], modelSlots: {} }
};

test('1. 零循环依赖验证：核心模块可独立干净加载', () => {
  assert.equal(typeof RunContext, 'function');
  assert.equal(typeof ActiveRunManager, 'function');
  assert.equal(typeof createAgentDelegator, 'function');
  assert.equal(typeof executeToolByName, 'function');
  assert.equal(typeof runAgentLoop, 'function');
});

test('2. 环路检测（A->B->A / A->A）与最大深度拦截，绝不死锁', async () => {
  const delegator = createAgentDelegator({
    getAgentById: (id) => MOCK_AGENTS[id] || null,
    runLoopFn: async (opts, subCtx) => {
      // 子助手 coder 故意尝试反向委派回主助手 default（形成 A -> B -> A 环路）
      const backRes = await subCtx.delegateAgent(subCtx, {
        targetAgentId: 'default',
        task: '反向甩锅'
      });
      return {
        content: JSON.stringify(backRes),
        toolCalls: [],
        aborted: false
      };
    }
  });

  const parentCtx = new RunContext({
    agentId: 'default',
    agentName: '主助手',
    depth: 0,
    maxDepth: 2,
    callStack: ['default'],
    delegateAgent: delegator
  });

  // 2.1 自委派拦截
  const selfRes = await delegator(parentCtx, { targetAgentId: 'default', task: '自己调自己' });
  assert.equal(selfRes.ok, false);
  assert.equal(selfRes.code, 'CYCLE_DETECTED');

  // 2.2 A -> B -> A 环路拦截
  const cycleRes = await delegator(parentCtx, { targetAgentId: 'coder', task: '审查代码' });
  assert.equal(cycleRes.ok, true);
  const innerParsed = JSON.parse(cycleRes.summary);
  assert.equal(innerParsed.ok, false);
  assert.equal(innerParsed.code, 'CYCLE_DETECTED');

  // 2.3 最大深度拦截
  const deepCtx = new RunContext({
    agentId: 'coder',
    depth: 2,
    maxDepth: 2,
    callStack: ['default', 'coder'],
    delegateAgent: delegator
  });
  const depthRes = await delegator(deepCtx, { targetAgentId: 'reviewer', task: '继续套娃' });
  assert.equal(depthRes.ok, false);
  assert.equal(depthRes.code, 'MAX_DEPTH_EXCEEDED');
});

test('3. 权限隔离验证：子 Agent 不继承写信任，且白名单外工具被拒绝', async () => {
  let receivedTrustWrite = null;
  const delegator = createAgentDelegator({
    getAgentById: (id) => MOCK_AGENTS[id] || null,
    runLoopFn: async (opts) => {
      receivedTrustWrite = opts.trustWriteInSession;
      return { content: 'done', toolCalls: [], aborted: false };
    }
  });

  const parentCtx = new RunContext({
    agentId: 'default',
    callStack: ['default'],
    delegateAgent: delegator
  });

  const res = await delegator(parentCtx, { targetAgentId: 'coder', task: '检查权限' });
  assert.equal(res.ok, true);
  assert.equal(receivedTrustWrite, false);

  // 白名单防线：禁止调用不在 allowedToolNames 内的工具
  await assert.rejects(
    () => executeToolByName('ws_exec', { command: 'echo hi' }, null, {
      allowedToolNames: new Set(['omnidesk_current_time'])
    }),
    /权限拒绝/
  );
});

test('4. 级联取消验证：父 AbortController.abort() 立刻中止子 Agent 并推送结束事件', async () => {
  const events = [];
  const parentAbort = new AbortController();

  const delegator = createAgentDelegator({
    getAgentById: (id) => MOCK_AGENTS[id] || null,
    onDelegationEvent: (evType, payload) => events.push({ evType, payload }),
    runLoopFn: async (_opts, subCtx) => {
      return new Promise((resolve) => {
        subCtx.abortSignal.addEventListener('abort', () => {
          resolve({ content: '', toolCalls: [], aborted: true });
        }, { once: true });
      });
    }
  });

  const parentCtx = new RunContext({
    agentId: 'default',
    callStack: ['default'],
    abortController: parentAbort,
    delegateAgent: delegator
  });

  const taskPromise = delegator(parentCtx, { targetAgentId: 'coder', task: '长耗时任务' });
  setTimeout(() => parentAbort.abort(), 30);

  const res = await taskPromise;
  assert.equal(res.aborted, true);
  assert.equal(res.ok, false);
  assert.ok(events.some((e) => e.evType === 'delegation.start'));
  assert.ok(events.some((e) => e.evType === 'delegation.end' && e.payload.aborted === true));
});

test('5. Detached Run 后台解耦与断线补帧（afterSeq）验证', () => {
  const mgr = new ActiveRunManager({ ttlMs: 10000 });
  const runId = 'run-detached-test';
  const entry = mgr.createRun({
    runId,
    sessionId: 'sess-1',
    agentId: 'default',
    agentName: '主助手'
  });

  // 订阅者 A 收到前 2 条后主动断开（模拟切回主工作台）
  const subAEvents = [];
  const unsubA = mgr.subscribe(runId, {
    afterSeq: 0,
    onEvent: (ev) => subAEvents.push(ev)
  });

  mgr.pushEvent(runId, 'meta', { runId });
  mgr.pushEvent(runId, 'delta', { type: 'content', text: '第一段' });
  unsubA(); // 模拟浏览器断开 HTTP 连接

  // 断言：断开订阅绝不中止后台 Run
  assert.equal(entry.abortController.signal.aborted, false);
  assert.equal(mgr.getActiveRunBySession('sess-1')?.runId, runId);

  // 后台继续吐出第 3、4、5 条事件并结束
  mgr.pushEvent(runId, 'delta', { type: 'content', text: '第二段' });
  mgr.pushEvent(runId, 'done', { runId, aborted: false });
  mgr.finishRun(runId, 'completed');

  assert.equal(subAEvents.length, 2);

  // 订阅者 B 携带 afterSeq=2 重连，应精准补齐第 3、4 条并收到 onEnd
  const subBEvents = [];
  let subBEnded = '';
  mgr.subscribe(runId, {
    afterSeq: 2,
    onEvent: (ev) => subBEvents.push(ev),
    onEnd: (st) => { subBEnded = st; }
  });

  assert.deepEqual(subBEvents.map((e) => e.seq), [3, 4]);
  assert.equal(subBEnded, 'completed');

  // 仅显式调用 abortRun 才触发 abortController.abort()
  const run2 = mgr.createRun({ runId: 'run-abort-test', sessionId: 'sess-2' });
  assert.equal(mgr.abortRun('run-abort-test'), true);
  assert.equal(run2.abortController.signal.aborted, true);
  mgr.finishRun('run-abort-test', 'aborted');
});
