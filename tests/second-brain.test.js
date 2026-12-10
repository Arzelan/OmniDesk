/**
 * OmniDesk 里程碑 3：个人第二大脑（全站 Local RAG + Zettelkasten 自动双链 + 网页剪藏）回归测试
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  extractKeywords,
  findRelatedNotes,
  clipWebPage,
  searchSecondBrain
} = require('../src/knowledge/brain');
const { closeAiDb } = require('../src/core/db');

test('1. 中英文关键词抽取与 Zettelkasten 自动双链相关性排序', () => {
  const kws = extractKeywords('深入理解 Context Engineering 与 Prompt Caching 优化架构 #AI工程');
  assert.ok(kws.includes('context'));
  assert.ok(kws.includes('caching'));

  const mockMemos = [
    { id: 'm1', date: '2026-11-01', content: '记录一份 Prompt Caching 降本实战笔记，命中率 85% #AI工程 #成本优化' },
    { id: 'm2', date: '2026-11-05', content: '周末去超市买西红柿和鸡蛋做晚饭 #生活' },
    { id: 'm3', date: '2026-12-01', content: 'Context Engineering 上下文压缩与检索最佳实践 #AI工程' }
  ];

  const related = findRelatedNotes('学习 Context Engineering 和 Prompt Caching #AI工程', {
    memosOverride: mockMemos,
    limit: 3
  });
  assert.equal(related.length, 2);
  assert.ok(['m1', 'm3'].includes(related[0].id));
  assert.ok(!related.some((r) => r.id === 'm2'), '无关生活笔记不应出现在双链推荐中');
});

test('2. 网页剪藏闭环：写入随手记 + 图片本地化附件 + 同步全站索引 + 自动返回相关旧笔记', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnidesk-brain-'));
  const memosFile = path.join(tmpDir, 'memos.json');
  const memoFilesDir = path.join(tmpDir, 'memo-files');
  try {
    fs.writeFileSync(memosFile, JSON.stringify([
      {
        id: 'old-mcp-1',
        date: '2026-11-20',
        content: '之前调研过 MCP Apps 的 iframe sandbox 安全隔离方案 #MCP #架构',
        tags: ['MCP', '架构']
      }
    ], null, 2));

    // 构造一张合法的 >64B PNG Data URL 验证图片自动本地化落盘
    const fakePngB64 = Buffer.alloc(128, 0x89).toString('base64');
    const res = await clipWebPage({
      title: 'MCP Apps 官方规范解读',
      url: 'https://modelcontextprotocol.io/apps',
      selection: 'MCP Apps 允许服务端返回安全沙盒化的交互式 HTML 组件。',
      tags: ['MCP', '前端'],
      images: [{ url: `data:image/png;base64,${fakePngB64}`, alt: '架构图' }]
    }, { memosFile, memoFilesDir });

    assert.ok(res.memo.id.startsWith('memo_'));
    assert.ok(res.memo.tags.includes('网页剪藏'));
    assert.ok(res.memo.tags.includes('MCP'));
    assert.equal(res.memo.attachments.length, 1);
    assert.equal(res.memo.attachments[0].isImage, true);
    assert.ok(res.memo.attachments[0].url.startsWith('/api/memo-files/clip-'));
    assert.equal(res.relatedNotes.length, 1);
    assert.equal(res.relatedNotes[0].id, 'old-mcp-1');

    // 验证同步进了 SQLite 全站第二大脑检索
    const hits = searchSecondBrain('MCP Apps 官方规范', { limit: 5 });
    assert.ok(hits.some((h) => h.sourceRef === res.memo.id));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    closeAiDb();
  }
});
