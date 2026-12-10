/**
 * OmniDesk 里程碑 2：MCP Apps & Generative UI 回归测试
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { extractUiWidgetsFromMcpResult } = require('../src/mcp/manager');
const { executeToolByName } = require('../src/tools/registry');

test('1. MCP Apps 标准 resource (text/html & base64 blob) 正确解析为 uiWidgets', () => {
  const b64Html = Buffer.from('<div>Base64 Widget</div>', 'utf8').toString('base64');
  const mockResult = {
    content: [
      { type: 'text', text: '普通文本结果' },
      {
        type: 'resource',
        resource: {
          uri: 'ui://dashboard/chart',
          title: '消费柱状图',
          mimeType: 'text/html+mcp',
          text: '<svg><rect width="100" height="40"/></svg>'
        }
      },
      {
        type: 'resource',
        resource: {
          uri: 'ui://dashboard/b64',
          mimeType: 'text/html',
          blob: b64Html
        }
      }
    ]
  };

  const widgets = extractUiWidgetsFromMcpResult(mockResult, 'finance-mcp', 'get_chart');
  assert.equal(widgets.length, 2);
  assert.equal(widgets[0].title, '消费柱状图');
  assert.equal(widgets[0].source, 'mcp_app');
  assert.ok(widgets[0].html.includes('<svg>'));
  assert.equal(widgets[1].html, '<div>Base64 Widget</div>');
});

test('2. 内置 render_interactive_widget Generative UI 工具校验与输出', async () => {
  const res = await executeToolByName('render_interactive_widget', {
    title: '月度账单对比',
    description: '交互式折线看板',
    html: '<div id="app"><button onclick="omniWidget.copy(\'ok\')">复制</button></div>',
    height: 280
  }, {});

  assert.equal(res.ok, true);
  assert.equal(res.uiWidgets.length, 1);
  assert.equal(res.uiWidgets[0].title, '月度账单对比');
  assert.equal(res.uiWidgets[0].source, 'generative_ui');
  assert.equal(res.uiWidgets[0].height, 280);

  // 空 HTML 报错
  await assert.rejects(() => executeToolByName('render_interactive_widget', { title: '空', html: '   ' }, {}));
  // 超大 HTML (>200KB) 报错
  await assert.rejects(() => executeToolByName('render_interactive_widget', { title: '超大', html: 'x'.repeat(210 * 1024) }, {}));
});
