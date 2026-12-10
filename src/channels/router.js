/**
 * OmniDesk 全渠道 IM 统一指令路由器（Omnichannel Command Router）
 * 支持从飞书等任意 IM 渠道直接驱动 OmniDesk 核心能力：
 * - /memo <内容> 或 记一下 <内容>：写入随手记 + 同步第二大脑 + 返回相关旧笔记
 * - /search <词> 或 查笔记 <词>：检索全站第二大脑
 * - /approve <id> / /reject <id>：远程审批高危工具执行
 * - /help：查看快捷指令说明
 * - 其他自然语言：交由 OmniDesk AI Agent 回复
 */

const secondBrain = require('../knowledge/brain');
const { approvalGateway } = require('../core/approval');

function buildHelpText() {
  return [
    '🤖 **OmniDesk 远程助手指令**',
    '- `/memo 内容 #标签`（或 `记一下 内容`）：保存随手记并推荐关联旧笔记',
    '- `/search 关键词`（或 `查笔记 关键词`）：全站检索第二大脑',
    '- `/approve <审批ID>` / `/reject <审批ID>`：远程放行或拒绝高危操作',
    '- 直接发送任意问题：由 OmniDesk 默认 AI 小助手实时解答'
  ].join('\n');
}

/**
 * 路由一条来自 IM 渠道的文本消息
 * @param {string} rawText
 * @param {object} context { senderId, channel, bridge, memosFile }
 * @returns {Promise<{ replyText: string, action: string, data?: any }>}
 */
async function routeIncomingMessage(rawText, context = {}) {
  const text = String(rawText || '').trim();
  if (!text) return { replyText: '', action: 'ignore' };

  if (/^(\/help|帮助|\?)$/i.test(text)) {
    return { replyText: buildHelpText(), action: 'help' };
  }

  // 1. 随手记快捷录入
  const memoMatch = text.match(/^(?:\/memo|记一下|随手记)[:：\s]+([\s\S]+)$/i);
  if (memoMatch && memoMatch[1].trim()) {
    const body = memoMatch[1].trim();
    const res = await secondBrain.clipWebPage(
      {
        title: body.split(/\r?\n/)[0].slice(0, 60),
        selection: body,
        tags: [context.channel === 'feishu' ? '飞书速记' : 'IM速记']
      },
      context.memosFile ? { memosFile: context.memosFile } : {}
    );
    const relHint = res.relatedNotes.length
      ? `\n\n🔗 **关联旧笔记**：\n` + res.relatedNotes.slice(0, 3).map((r) => `- ${r.title} (${r.date || ''})`).join('\n')
      : '';
    return {
      replyText: `✅ 已保存到 OmniDesk 随手记！${relHint}`,
      action: 'memo',
      data: res
    };
  }

  // 2. 全站第二大脑检索
  const searchMatch = text.match(/^(?:\/search|查笔记|搜索)[:：\s]+([\s\S]+)$/i);
  if (searchMatch && searchMatch[1].trim()) {
    const q = searchMatch[1].trim();
    secondBrain.syncKnowledgeIndex();
    const hits = secondBrain.searchSecondBrain(q, { limit: 5 });
    if (!hits.length) {
      return { replyText: `未在第二大脑中找到与「${q}」相关的记录。`, action: 'search', data: [] };
    }
    const lines = hits.map((h, i) => `${i + 1}. **${h.title}** [${h.sourceType}]\n   ${h.snippet.slice(0, 100)}...`);
    return {
      replyText: `🧠 **第二大脑检索结果（${hits.length} 条）**\n\n${lines.join('\n\n')}`,
      action: 'search',
      data: hits
    };
  }

  // 3. 远程审批指令（/approve <id> / /reject <id>）
  const aprMatch = text.match(/^\/(approve|reject)\s+([a-zA-Z0-9_-]+)(?:\s+([\s\S]+))?$/i);
  if (aprMatch) {
    const approved = aprMatch[1].toLowerCase() === 'approve';
    const approvalId = aprMatch[2];
    const reason = (aprMatch[3] || '').trim() || (approved ? '已通过飞书远程同意' : '已通过飞书远程拒绝');
    const ok = approvalGateway.resolveApproval(approvalId, { approved, reason });
    return {
      replyText: ok
        ? (approved ? `✅ 已远程放行审批 \`${approvalId}\`` : `🛑 已远程拒绝审批 \`${approvalId}\``)
        : `⚠️ 未找到挂起中的审批 \`${approvalId}\`（可能已超时或已被处理）`,
      action: approved ? 'approve' : 'reject',
      data: { approvalId, ok }
    };
  }

  // 4. 默认交由 AI 对话模型回复（如果外部注入了自定义 aiResponder 则优先使用）
  if (typeof context.aiResponder === 'function') {
    const ans = await context.aiResponder(text, context);
    return { replyText: String(ans || '（无回复）'), action: 'agent' };
  }

  if (context.bridge) {
    try {
      const { resolveModelSlot } = require('../core/ai-settings');
      const llmClient = require('../llm/client');
      const resolved = resolveModelSlot('chat', {}, context.bridge, { includeSecrets: true });
      if (!resolved?.model) {
        return { replyText: '⚠️ OmniDesk 尚未绑定默认对话模型，请先在网页端「模型槽位」中配置。', action: 'agent_unconfigured' };
      }
      const res = await llmClient.chatCompletion(
        {
          model: resolved.model,
          messages: [
            { role: 'system', content: '你是用户的 OmniDesk 本地个人 AI 助手，正通过飞书远程回复用户。请回答简洁、直接、实用。' },
            { role: 'user', content: text }
          ],
          stream: false
        },
        context.bridge
      );
      return { replyText: res?.content || '（模型未返回正文）', action: 'agent' };
    } catch (err) {
      return { replyText: `❌ 调用本地 AI 失败：${err.message}`, action: 'agent_error' };
    }
  }

  return { replyText: buildHelpText(), action: 'fallback' };
}

module.exports = {
  buildHelpText,
  routeIncomingMessage
};
