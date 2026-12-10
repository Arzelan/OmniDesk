/**
 * OmniDesk 里程碑 4：全渠道 IM 网关（飞书机器人 + 指令路由 + 飞书交互式卡片审批）回归测试
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { routeIncomingMessage } = require('../src/channels/router');
const { buildApprovalCard, handleFeishuCardAction } = require('../src/channels/feishu');
const { approvalGateway } = require('../src/core/approval');
const { closeAiDb } = require('../src/core/db');

test('1. IM 指令路由：/help、/memo 速记并关联旧笔记、自然语言转交 AI', async () => {
  const helpRes = await routeIncomingMessage('/help');
  assert.equal(helpRes.action, 'help');
  assert.ok(helpRes.replyText.includes('/memo'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnidesk-feishu-'));
  const memosFile = path.join(tmpDir, 'memos.json');
  try {
    fs.writeFileSync(memosFile, JSON.stringify([
      { id: 'prev-1', date: '2026-12-01', content: '飞书长连接机器人架构设计笔记 #飞书 #架构', tags: ['飞书', '架构'] }
    ], null, 2));

    const memoRes = await routeIncomingMessage('记一下 飞书长连接卡片审批设计完成 #飞书 #架构', {
      channel: 'feishu',
      memosFile
    });
    assert.equal(memoRes.action, 'memo');
    assert.ok(memoRes.replyText.includes('关联旧笔记'));

    const aiRes = await routeIncomingMessage('帮我总结一下今天的计划', {
      aiResponder: async (q) => `AI已收到：${q}`
    });
    assert.equal(aiRes.action, 'agent');
    assert.equal(aiRes.replyText, 'AI已收到：帮我总结一下今天的计划');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    closeAiDb();
  }
});

test('2. 飞书高危审批卡片生成 + 点击卡片按钮远程放行 approvalGateway', async () => {
  let emittedPayload = null;
  const pendingPromise = approvalGateway.requestApproval(
    {
      toolName: 'ws_exec',
      level: 'L2',
      highRisk: true,
      title: '高危命令执行审批',
      command: 'npm run deploy'
    },
    {
      onEmit: (_ev, payload) => { emittedPayload = payload; }
    }
  );

  assert.ok(emittedPayload && emittedPayload.approvalId);
  const card = buildApprovalCard(emittedPayload);
  assert.equal(card.header.template, 'red');
  const approveBtn = card.elements[1].actions[0];
  assert.equal(approveBtn.value.action, 'omnidesk_approval');
  assert.equal(approveBtn.value.approvalId, emittedPayload.approvalId);
  assert.equal(approveBtn.value.approved, true);

  // 模拟用户在飞书手机端点击「✅ 同意放行」按钮
  const cbRes = handleFeishuCardAction(approveBtn.value);
  assert.equal(cbRes.handled, true);
  assert.equal(cbRes.ok, true);

  const decision = await pendingPromise;
  assert.equal(decision.approved, true);
});
