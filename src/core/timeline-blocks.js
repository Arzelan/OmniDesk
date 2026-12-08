/**
 * OmniDesk 有序交错内容块归约器（Interleaved Content Blocks Reducer）
 * 将一轮 Agent 执行过程中按时间顺序产生的流式事件归约为 blocks[]：
 *   - { type: 'reasoning', text }
 *   - { type: 'text', text }
 *   - { type: 'delegation', callId }
 *   - { type: 'tool', callId }
 * 保证实时流渲染与刷新后历史消息渲染 100% 还原真实因果时间线。
 */

function appendTimelineEvent(blocks, eventType, payload = {}) {
  if (!Array.isArray(blocks)) return blocks;

  if (eventType === 'delta') {
    const text = String(payload?.text || '');
    if (!text) return blocks;
    const blockType = payload?.type === 'reasoning' ? 'reasoning' : payload?.type === 'content' ? 'text' : '';
    if (!blockType) return blocks;

    const last = blocks[blocks.length - 1];
    if (last && last.type === blockType) {
      last.text += text;
    } else {
      blocks.push({ type: blockType, text });
    }
    return blocks;
  }

  if (eventType === 'delegation.start') {
    const callId = String(payload?.callId || payload?.subRunId || '');
    if (!callId) return blocks;
    const exists = blocks.some((b) => b.type === 'delegation' && b.callId === callId);
    if (!exists) {
      blocks.push({ type: 'delegation', callId });
    }
    return blocks;
  }

  if (eventType === 'tool.start') {
    const toolName = String(payload?.toolName || '');
    // delegate_to_agent 已有专属 delegation 卡片，避免在同一位置重复渲染
    if (toolName === 'delegate_to_agent') return blocks;
    const callId = String(payload?.callId || toolName || '');
    if (!callId) return blocks;
    const exists = blocks.some((b) => b.type === 'tool' && b.callId === callId);
    if (!exists) {
      blocks.push({ type: 'tool', callId });
    }
    return blocks;
  }

  return blocks;
}

/**
 * 清理空白块，返回可持久化落盘的精简 blocks 数组
 */
function finalizeTimelineBlocks(blocks) {
  if (!Array.isArray(blocks)) return [];
  return blocks.filter((b) => {
    if (!b || !b.type) return false;
    if (b.type === 'text' || b.type === 'reasoning') {
      return Boolean(String(b.text || '').trim());
    }
    return Boolean(b.callId);
  });
}

module.exports = {
  appendTimelineEvent,
  finalizeTimelineBlocks
};
