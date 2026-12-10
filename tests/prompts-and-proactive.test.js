/**
 * 提示词中文/英文填空变量引擎 & 主动提醒快捷回复胶囊自动化测试
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { extractVariables } = require('../src/prompts/store');
const { renderTemplate } = require('../src/core/runnable');
const {
  normalizeSuggestedActions,
  buildFallbackSuggestedActions,
  findDuplicateProactiveMessage
} = require('../src/scheduler/notifier');
const sessionStore = require('../src/sessions/store');

test('提示词变量提取：支持中文变量名、英文变量名、点路径，并排除 sys.* 且去重', () => {
  const tpl = '今天 {{sys.date}} 请帮我整理 {{主题}}，参考 {{text}} 与 {{user.name}}，再次确认 {{主题}}。';
  const vars = extractVariables(tpl);
  assert.deepEqual(vars, ['主题', 'text', 'user.name']);
});

test('模板渲染：同时支持中文变量、英文变量、点路径与未填变量原样保留', () => {
  const tpl = '目标：{{目标}}\n语言：{{lang}}\n作者：{{meta.author}}\n保留：{{未填项}}';
  const rendered = renderTemplate(tpl, {
    目标: '5个月通过软考架构师',
    lang: 'TypeScript',
    meta: { author: 'OmniDesk' }
  });
  assert.equal(
    rendered,
    '目标：5个月通过软考架构师\n语言：TypeScript\n作者：OmniDesk\n保留：{{未填项}}'
  );
});

test('主动提醒 suggestedActions 规范化：兼容字符串与对象、去重且最多保留 3 条', () => {
  const res = normalizeSuggestedActions([
    { label: '拆解每月复习重点', prompt: '请把软考架构师拆成每月复习重点' },
    '结合AI中级班排时间表',
    { label: '拆解每月复习重点', prompt: '重复项应被过滤' },
    { label: '先聊聊我的基础', prompt: '先问我几个问题' },
    { label: '第4条应被截断', prompt: '超长截断' },
    null,
    ''
  ]);
  assert.equal(res.length, 3);
  assert.deepEqual(res[0], { label: '拆解每月复习重点', prompt: '请把软考架构师拆成每月复习重点' });
  assert.deepEqual(res[1], { label: '结合AI中级班排时间表', prompt: '结合AI中级班排时间表' });
  assert.deepEqual(res[2], { label: '先聊聊我的基础', prompt: '先问我几个问题' });
});

test('主动提醒兜底快捷回复：历史消息无 suggestedActions 时自动生成可执行选项', () => {
  const actions = buildFallbackSuggestedActions({ title: '架构师备考规划提醒' });
  assert.equal(actions.length, 3);
  assert.match(actions[0].prompt, /架构师备考规划提醒/);
  assert.ok(actions.every((a) => a.label && a.prompt));
});

test('会话消息子树删除：删除中间消息会级联移除其后续回复并回退 activeLeafId', () => {
  const sess = sessionStore.createSession({ title: '__test_delete_subtree__', agentId: 'default' });
  try {
    const m1 = sessionStore.appendMessage(sess.id, { role: 'user', content: '第一轮提问：保留内容' });
    const m2 = sessionStore.appendMessage(sess.id, { role: 'assistant', content: '第一轮回复：保留内容' });
    const m3 = sessionStore.appendMessage(sess.id, { role: 'user', content: '误发的第二轮提问' });
    sessionStore.appendMessage(sess.id, { role: 'assistant', content: '误发的第二轮回复' });

    const res = sessionStore.deleteMessageSubtree(sess.id, m3.id);
    assert.equal(res.deletedCount, 2);
    assert.equal(res.detail.activeLeafId, m2.id);
    assert.equal(res.detail.activePath.length, 2);
    assert.deepEqual(
      res.detail.activePath.map((m) => m.id),
      [m1.id, m2.id]
    );
    assert.equal(res.detail.meta.messageCount, 2);
  } finally {
    sessionStore.deleteSession(sess.id);
  }
});

test('主动提醒 24 小时语义去重：换个标题提醒同一件事应被拦截，不同事项正常放行', () => {
  const now = Date.now();
  const existing = [
    {
      id: 'inb-1',
      kind: 'proactive',
      title: 'AI中级班开课提醒',
      content: '距离12月13日上午现场课还有3天。建议提前确认签到方式、携带设备/证件，并整理课程材料。需要我帮你生成一份课前准备清单吗？',
      createdAt: now - 16 * 60 * 1000
    }
  ];

  // 同主题换标题应被精准拦下
  const dup = findDuplicateProactiveMessage(
    {
      kind: 'proactive',
      title: 'AI中级班现场课临近',
      content: '距离12月13日AI中级班上午现场课还有3天。建议今天确认教室、签到方式、携带设备与课程材料，并提前规划路线。需要我帮你把准备清单转成待办吗？',
      createdAt: now
    },
    existing
  );
  assert.ok(dup, '24小时内高度相似的主动提醒应被识别为重复');
  assert.equal(dup.id, 'inb-1');

  // 完全不同的主题应正常放行
  const diff = findDuplicateProactiveMessage(
    {
      kind: 'proactive',
      title: '云闪付抢券提醒',
      content: '今天上午 10 点有云闪付满减消费券可以领取，记得提前打开 App 准备。',
      createdAt: now
    },
    existing
  );
  assert.equal(diff, null, '不同主题的主动提醒应正常放行');
});
