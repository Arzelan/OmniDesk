/**
 * OmniDesk 3.0 领域子路由：本地 AI Gateway + 个人第二大脑 + 飞书 IM 网关
 * 从 src/routes/ai-router.js 抽离，保持主路由器精简、高内聚
 */

const { listGatewayLogs, getGatewayStats, clearGatewayLogs } = require('../core/db');
const gatewayConfig = require('../gateway/config');
const secondBrain = require('../knowledge/brain');
const feishuMod = require('../channels/feishu');
const channelRouter = require('../channels/router');

function createExtendedAiSubRouter({ sendJson, readJsonBody, bridge }) {
  return async function handleExtendedAiRoute(req, res, pathname, urlObj) {
    /* ==================== 12. 本地个人 AI Gateway 配置、统计与 Trace 流水 ==================== */
    if (pathname === '/api/ai/gateway/config') {
      if (req.method === 'GET') {
        const cfg = gatewayConfig.readGatewayConfig();
        const port = Number(process.env.PORT || 3456);
        return sendJson(res, 200, {
          config: cfg,
          baseUrl: `http://127.0.0.1:${port}/v1`
        }), true;
      }
      if (req.method === 'PUT' || req.method === 'PATCH') {
        try {
          const body = await readJsonBody(req);
          const saved = gatewayConfig.saveGatewayConfig(body || {});
          bridge.writeAppLog('INFO', 'GATEWAY', '更新本地 AI Gateway 路由配置', { enabled: saved.enabled, requireAuth: saved.requireAuth });
          return sendJson(res, 200, { ok: true, config: saved }), true;
        } catch (err) {
          return sendJson(res, 400, { error: err.message }), true;
        }
      }
    }

    if (req.method === 'POST' && pathname === '/api/ai/gateway/rotate-key') {
      const updated = gatewayConfig.rotateGatewayApiKey();
      bridge.writeAppLog('INFO', 'GATEWAY', '已轮换本地 AI Gateway API Key');
      return sendJson(res, 200, { ok: true, config: updated }), true;
    }

    if (req.method === 'GET' && pathname === '/api/ai/gateway/stats') {
      const days = Number(urlObj.searchParams.get('days')) || 7;
      return sendJson(res, 200, getGatewayStats(days)), true;
    }

    if (pathname === '/api/ai/gateway/logs') {
      if (req.method === 'GET') {
        const limit = Number(urlObj.searchParams.get('limit')) || 50;
        const model = String(urlObj.searchParams.get('model') || '').trim();
        const status = String(urlObj.searchParams.get('status') || '').trim();
        return sendJson(res, 200, { logs: listGatewayLogs({ limit, model, status }) }), true;
      }
      if (req.method === 'DELETE') {
        clearGatewayLogs();
        bridge.writeAppLog('INFO', 'GATEWAY', '清空本地 AI Gateway Trace 日志');
        return sendJson(res, 200, { ok: true }), true;
      }
    }

    /* ==================== 13. 个人第二大脑（全站 RAG / Zettelkasten 双链 / 网页剪藏） ==================== */
    if (req.method === 'POST' && pathname === '/api/ai/brain/reindex') {
      const stats = secondBrain.syncKnowledgeIndex();
      bridge.writeAppLog('INFO', 'BRAIN', '重建个人第二大脑全站知识索引', stats);
      return sendJson(res, 200, { ok: true, ...stats }), true;
    }

    if (req.method === 'GET' && pathname === '/api/ai/brain/search') {
      const q = String(urlObj.searchParams.get('q') || '').trim();
      const limit = Number(urlObj.searchParams.get('limit')) || 10;
      const items = secondBrain.searchSecondBrain(q, { limit });
      return sendJson(res, 200, { ok: true, query: q, items }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/brain/related') {
      const body = await readJsonBody(req);
      const relatedNotes = secondBrain.findRelatedNotes(body?.text || '', {
        excludeMemoId: body?.excludeMemoId || '',
        limit: Number(body?.limit) || 5
      });
      return sendJson(res, 200, { ok: true, relatedNotes }), true;
    }

    if (req.method === 'POST' && pathname === '/api/ai/brain/clip') {
      try {
        const body = await readJsonBody(req);
        const result = await secondBrain.clipWebPage(body || {});
        bridge.writeAppLog('INFO', 'BRAIN', `收到网页剪藏: ${body?.title || '未命名'}`, {
          memoId: result.memo.id,
          imagesSaved: Array.isArray(result.memo.attachments) ? result.memo.attachments.length : 0,
          relatedCount: result.relatedNotes.length
        });
        return sendJson(res, 201, { ok: true, ...result }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.message }), true;
      }
    }

    /* ==================== 14. 全渠道 IM 网关（飞书长连接机器人 + 卡片审批） ==================== */
    if (pathname === '/api/ai/channels/feishu') {
      if (req.method === 'GET') {
        return sendJson(res, 200, feishuMod.feishuChannel.getStatus()), true;
      }
      if (req.method === 'PUT' || req.method === 'PATCH') {
        try {
          const body = await readJsonBody(req);
          feishuMod.saveChannelsConfig(body || {});
          const status = await feishuMod.feishuChannel.start(bridge);
          bridge.writeAppLog('INFO', 'FEISHU', '更新飞书机器人配置', { enabled: status.enabled, status: status.status });
          return sendJson(res, 200, { ok: true, ...status }), true;
        } catch (err) {
          return sendJson(res, 400, { error: err.message }), true;
        }
      }
    }

    if (req.method === 'POST' && pathname === '/api/ai/channels/feishu/test') {
      try {
        await feishuMod.feishuChannel.sendText('👋 来自本地 OmniDesk 3.0 的测试消息：飞书通道已打通！发送 /help 查看快捷指令。');
        return sendJson(res, 200, { ok: true, message: '已发送测试消息到飞书' }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.message }), true;
      }
    }

    if (req.method === 'POST' && pathname === '/api/ai/channels/feishu/simulate') {
      try {
        const body = await readJsonBody(req);
        const result = await channelRouter.routeIncomingMessage(body?.text || '', {
          senderId: body?.senderId || 'local_sim',
          channel: 'feishu',
          bridge
        });
        return sendJson(res, 200, { ok: true, ...result }), true;
      } catch (err) {
        return sendJson(res, 400, { error: err.message }), true;
      }
    }

    return false;
  };
}

module.exports = { createExtendedAiSubRouter };
