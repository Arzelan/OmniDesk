/**
 * 有序交错内容块（Interleaved Content Blocks）自动化验真测试（node --test）
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { appendTimelineEvent, finalizeTimelineBlocks } = require('../src/core/timeline-blocks');

test('1. 严格还原真实因果时间线：思考 -> 正文1 -> 委派子助手 -> 思考2 -> 总结正文2', () => {
  const blocks = [];
  appendTimelineEvent(blocks, 'delta', { type: 'reasoning', text: '先思考' });
  appendTimelineEvent(blocks, 'delta', { type: 'reasoning', text: '再写脚本' });
  appendTimelineEvent(blocks, 'delta', { type: 'content', text: '好，我先写脚本，' });
  appendTimelineEvent(blocks, 'delta', { type: 'content', text: '再交给架构师审核。' });
  // delegate_to_agent 工具调用本身不应产生重复 tool 块
  appendTimelineEvent(blocks, 'tool.start', { callId: 'call_1', toolName: 'delegate_to_agent' });
  appendTimelineEvent(blocks, 'delegation.start', { callId: 'call_1', subRunId: 'sub_1' });
  appendTimelineEvent(blocks, 'delta', { type: 'reasoning', text: '收到架构师审核报告' });
  appendTimelineEvent(blocks, 'delta', { type: 'content', text: '审核结论如下：通过。' });

  const finalized = finalizeTimelineBlocks(blocks);
  assert.deepEqual(
    finalized.map((b) => b.type),
    ['reasoning', 'text', 'delegation', 'reasoning', 'text']
  );
  assert.equal(finalized[0].text, '先思考再写脚本');
  assert.equal(finalized[1].text, '好，我先写脚本，再交给架构师审核。');
  assert.equal(finalized[2].callId, 'call_1');
  assert.equal(finalized[4].text, '审核结论如下：通过。');
});

test('2. 普通工具与委派去重、空白块清理', () => {
  const blocks = [];
  appendTimelineEvent(blocks, 'delta', { type: 'content', text: '   ' });
  appendTimelineEvent(blocks, 'tool.start', { callId: 'tc_1', toolName: 'ws_read' });
  appendTimelineEvent(blocks, 'tool.start', { callId: 'tc_1', toolName: 'ws_read' });
  appendTimelineEvent(blocks, 'delegation.start', { callId: 'dlg_1' });
  appendTimelineEvent(blocks, 'delegation.start', { callId: 'dlg_1' });
  appendTimelineEvent(blocks, 'delta', { type: 'content', text: '读取完毕' });

  const finalized = finalizeTimelineBlocks(blocks);
  assert.deepEqual(
    finalized.map((b) => b.type),
    ['tool', 'delegation', 'text']
  );
  assert.equal(finalized[0].callId, 'tc_1');
  assert.equal(finalized[1].callId, 'dlg_1');
  assert.equal(finalized[2].text, '读取完毕');
});
