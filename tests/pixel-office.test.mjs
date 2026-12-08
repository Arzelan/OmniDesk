/**
 * 像素办公室仿真引擎自动化验真测试（node --test）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBlockedSet, findGridPath, ZONES, PixelOfficeSim } from '../public/ai/pixel-office-sim.js';

test('1. BFS 寻路算法：避开所有障碍物并精准抵达工位与审批前台', () => {
  const blocked = buildBlockedSet();
  const pathToDesk = findGridPath(19, 11, ZONES.desks[0].seatX, ZONES.desks[0].seatY, blocked);
  assert.ok(pathToDesk.length > 0, '应能从沙发区寻路到达 0 号工位');
  assert.deepEqual(pathToDesk[pathToDesk.length - 1], { x: ZONES.desks[0].seatX, y: ZONES.desks[0].seatY });
  for (const step of pathToDesk) {
    assert.equal(blocked.has(`${step.x},${step.y}`), false, `路径不应穿过障碍格 (${step.x},${step.y})`);
  }

  const pathToReception = findGridPath(3, 8, ZONES.reception.x, ZONES.reception.y, blocked);
  assert.ok(pathToReception.length > 0, '应能从工位寻路到达前台审批区');
  assert.deepEqual(pathToReception[pathToReception.length - 1], ZONES.reception);
});

test('2. SSE 状态机迁移：上班 -> 委派协同 -> 审批举牌 -> 恢复摸鱼', () => {
  const sim = new PixelOfficeSim();
  sim.syncAgents([
    { id: 'default', name: '全能助手', avatar: '✨' },
    { id: 'coder', name: '架构师', avatar: '💻' }
  ]);

  assert.equal(sim.getSummaryStats().idle, 2);

  // 主助手接活上班
  sim.handleSseEvent('run.start', { agentId: 'default', payload: { title: '分析需求' } });
  assert.equal(sim.getSummaryStats().working, 1);
  assert.equal(sim.agents.get('default').state, 'working');

  // 委派给架构师
  sim.handleSseEvent('delegation.start', {
    callId: 'dlg-1',
    fromAgentId: 'default',
    toAgentId: 'coder',
    task: '代码审查'
  });
  assert.equal(sim.getSummaryStats().working, 2);
  assert.equal(sim.getSummaryStats().activeDelegations, 1);

  // 架构师触发审批
  sim.handleSseEvent('node.approval_required', { agentId: 'coder', title: '写入文件' });
  assert.equal(sim.agents.get('coder').state, 'waiting_approval');
  assert.equal(sim.getSummaryStats().waiting, 1);

  // 委派结束 & 主助手完成
  sim.handleSseEvent('delegation.end', { callId: 'dlg-1', toAgentId: 'coder' });
  sim.handleSseEvent('run.end', { agentId: 'default' });
  assert.equal(sim.getSummaryStats().activeDelegations, 0);
  assert.equal(sim.getSummaryStats().idle, 2);
});

test('3. 仿真步进与点击命中检测：小人走完路径并准确响应点击', () => {
  const sim = new PixelOfficeSim();
  sim.syncAgents([{ id: 'default', name: '全能助手', avatar: '✨' }]);
  sim.setAgentState('default', 'working', '写代码');

  const ag = sim.agents.get('default');
  // 推进足够帧数让小人走到工位
  for (let i = 0; i < 400; i++) {
    sim.step(50, Date.now() + i * 50);
  }
  assert.equal(ag.path.length, 0);
  assert.equal(Math.round(ag.x), ag.desk.seatX);
  assert.equal(Math.round(ag.y), ag.desk.seatY);

  const hit = sim.hitTest(ag.x, ag.y);
  assert.equal(hit?.type, 'agent');
  assert.equal(hit?.target?.id, 'default');

  const petHit = sim.hitTest(sim.pet.x, sim.pet.y);
  assert.equal(petHit?.type, 'pet');
});
