/**
 * OmniDesk 飞书机器人适配器（支持官方长连接免公网 IP + 交互式卡片审批）
 * - 发消息 / 发交互式审批卡片 / 换取 tenant_access_token：纯原生 fetch，零外部依赖
 * - 接收事件长连接（WSClient）：按需加载官方 @larksuiteoapi/node-sdk，免公网 IP / 免内网穿透
 * - 审批联动：当 OmniDesk 触发 L1/L2 高危审批时自动推送飞书交互式卡片，点按钮直接回调 approvalGateway
 */

const { AI_PATHS, ensureAiDirs, readJsonSafe, writeJsonAtomic } = require('../core/paths');
const { approvalGateway } = require('../core/approval');
const { routeIncomingMessage } = require('./router');

const FEISHU_API_BASE = 'https://open.feishu.cn/open-apis';

function readChannelsConfig() {
  ensureAiDirs();
  const raw = readJsonSafe(AI_PATHS.channelsConfigFile, {});
  const feishu = raw?.feishu && typeof raw.feishu === 'object' ? raw.feishu : {};
  return {
    feishu: {
      enabled: Boolean(feishu.enabled),
      appId: String(feishu.appId || '').trim(),
      appSecret: String(feishu.appSecret || '').trim(),
      defaultReceiveId: String(feishu.defaultReceiveId || '').trim(),
      defaultReceiveIdType: ['chat_id', 'open_id', 'user_id'].includes(feishu.defaultReceiveIdType)
        ? feishu.defaultReceiveIdType
        : 'chat_id',
      allowedOpenIds: Array.isArray(feishu.allowedOpenIds)
        ? feishu.allowedOpenIds.map((x) => String(x || '').trim()).filter(Boolean)
        : [],
      pushApprovals: feishu.pushApprovals !== false,
      pushReminders: feishu.pushReminders !== false
    }
  };
}

function saveChannelsConfig(patch = {}) {
  const cur = readChannelsConfig();
  const fPatch = patch.feishu && typeof patch.feishu === 'object' ? patch.feishu : patch;
  const next = {
    feishu: {
      ...cur.feishu,
      enabled: fPatch.enabled !== undefined ? Boolean(fPatch.enabled) : cur.feishu.enabled,
      appId: fPatch.appId !== undefined ? String(fPatch.appId || '').trim() : cur.feishu.appId,
      appSecret: fPatch.appSecret !== undefined && fPatch.appSecret !== ''
        ? String(fPatch.appSecret).trim()
        : cur.feishu.appSecret,
      defaultReceiveId: fPatch.defaultReceiveId !== undefined
        ? String(fPatch.defaultReceiveId || '').trim()
        : cur.feishu.defaultReceiveId,
      defaultReceiveIdType: ['chat_id', 'open_id', 'user_id'].includes(fPatch.defaultReceiveIdType)
        ? fPatch.defaultReceiveIdType
        : cur.feishu.defaultReceiveIdType,
      allowedOpenIds: fPatch.allowedOpenIds !== undefined
        ? (Array.isArray(fPatch.allowedOpenIds)
            ? fPatch.allowedOpenIds
            : String(fPatch.allowedOpenIds || '').split(/[\s,，]+/)).map((x) => String(x || '').trim()).filter(Boolean)
        : cur.feishu.allowedOpenIds,
      pushApprovals: fPatch.pushApprovals !== undefined ? Boolean(fPatch.pushApprovals) : cur.feishu.pushApprovals,
      pushReminders: fPatch.pushReminders !== undefined ? Boolean(fPatch.pushReminders) : cur.feishu.pushReminders
    }
  };
  writeJsonAtomic(AI_PATHS.channelsConfigFile, next);
  return next;
}

/**
 * 构造飞书交互式高危审批卡片 JSON（支持点击「同意放行 / 拒绝执行」按钮直接回调）
 */
function buildApprovalCard(approvalInfo = {}) {
  const approvalId = String(approvalInfo.approvalId || '');
  const title = String(approvalInfo.title || 'OmniDesk 高危操作审批');
  const summary = String(approvalInfo.summary || '');
  const detail = String(approvalInfo.command || approvalInfo.diff || '').slice(0, 1200);
  const headerTemplate = approvalInfo.highRisk ? 'red' : 'orange';

  return {
    config: { wide_screen_mode: true },
    header: {
      template: headerTemplate,
      title: { tag: 'plain_text', content: `🛡️ ${title}` }
    },
    elements: [
      {
        tag: 'markdown',
        content: [
          `**工具**：\`${approvalInfo.toolName || '-'}\` · **风险级别**：\`${approvalInfo.level || 'L2'}\``,
          summary ? `**说明**：${summary}` : '',
          detail ? `\`\`\`\n${detail}\n\`\`\`` : '',
          `审批编号：\`${approvalId}\``
        ].filter(Boolean).join('\n')
      },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '✅ 同意放行' },
            type: 'primary',
            value: { action: 'omnidesk_approval', approvalId, approved: true }
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '❌ 拒绝执行' },
            type: 'danger',
            value: { action: 'omnidesk_approval', approvalId, approved: false }
          }
        ]
      }
    ]
  };
}

/**
 * 处理飞书卡片按钮回调（支持长连接 card.action.trigger 或 HTTP 回调）
 */
function handleFeishuCardAction(actionValue = {}) {
  if (!actionValue || actionValue.action !== 'omnidesk_approval' || !actionValue.approvalId) {
    return { handled: false };
  }
  const approved = Boolean(actionValue.approved);
  const approvalId = String(actionValue.approvalId);
  const ok = approvalGateway.resolveApproval(approvalId, {
    approved,
    reason: approved ? '用户已在飞书卡片中点击同意' : '用户已在飞书卡片中点击拒绝'
  });
  return {
    handled: true,
    ok,
    toast: {
      type: ok ? (approved ? 'success' : 'warning') : 'info',
      content: ok
        ? (approved ? '已同意放行该操作' : '已拒绝该操作')
        : '该审批已过期或已被处理'
    }
  };
}

class FeishuChannelManager {
  constructor() {
    this.wsClient = null;
    this.status = 'disconnected';
    this.lastError = '';
    this.connectedAt = 0;
    this.sdkInstalled = this.checkSdkInstalled();
    this.tokenCache = { token: '', expireAt: 0 };
    this.bridge = null;
  }

  checkSdkInstalled() {
    try {
      require.resolve('@larksuiteoapi/node-sdk');
      return true;
    } catch (_) {
      return false;
    }
  }

  getStatus() {
    const cfg = readChannelsConfig().feishu;
    return {
      enabled: cfg.enabled,
      configured: Boolean(cfg.appId && cfg.appSecret),
      status: this.status,
      sdkInstalled: this.checkSdkInstalled(),
      lastError: this.lastError,
      connectedAt: this.connectedAt,
      configForClient: {
        ...cfg,
        hasAppSecret: Boolean(cfg.appSecret),
        appSecret: ''
      }
    };
  }

  async getTenantAccessToken(cfg = readChannelsConfig().feishu) {
    if (!cfg.appId || !cfg.appSecret) throw new Error('尚未配置飞书 App ID / App Secret');
    if (this.tokenCache.token && Date.now() < this.tokenCache.expireAt - 60000) {
      return this.tokenCache.token;
    }
    const resp = await fetch(`${FEISHU_API_BASE}/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret })
    });
    const data = await resp.json();
    if (!resp.ok || data.code !== 0 || !data.tenant_access_token) {
      throw new Error(`获取飞书 tenant_access_token 失败: ${data.msg || resp.status}`);
    }
    this.tokenCache = {
      token: data.tenant_access_token,
      expireAt: Date.now() + (Number(data.expire) || 7200) * 1000
    };
    return this.tokenCache.token;
  }

  async sendMessage({ receiveId, receiveIdType, msgType = 'text', content }) {
    const cfg = readChannelsConfig().feishu;
    const targetId = receiveId || cfg.defaultReceiveId;
    const idType = receiveIdType || cfg.defaultReceiveIdType || 'chat_id';
    if (!targetId) throw new Error('缺少飞书目标接收者 ID（chat_id / open_id）');

    const token = await this.getTenantAccessToken(cfg);
    const resp = await fetch(
      `${FEISHU_API_BASE}/im/v1/messages?receive_id_type=${encodeURIComponent(idType)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=utf-8'
        },
        body: JSON.stringify({
          receive_id: targetId,
          msg_type: msgType,
          content: typeof content === 'string' ? content : JSON.stringify(content)
        })
      }
    );
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.code !== 0) {
      throw new Error(`飞书发送消息失败: ${data.msg || resp.status}`);
    }
    return data;
  }

  async sendText(text, opts = {}) {
    return this.sendMessage({
      ...opts,
      msgType: 'text',
      content: JSON.stringify({ text: String(text || '') })
    });
  }

  async pushApprovalCard(approvalInfo) {
    const cfg = readChannelsConfig().feishu;
    if (!cfg.enabled || !cfg.pushApprovals || !cfg.appId || !cfg.appSecret || !cfg.defaultReceiveId) {
      return { skipped: true };
    }
    const card = buildApprovalCard(approvalInfo);
    return this.sendMessage({
      receiveId: cfg.defaultReceiveId,
      receiveIdType: cfg.defaultReceiveIdType,
      msgType: 'interactive',
      content: JSON.stringify(card)
    });
  }

  /**
   * 推送重要定时提醒到飞书（到点立即推送，支持卡片高亮展示）
   */
  async pushImportantReminder(rem = {}) {
    const cfg = readChannelsConfig().feishu;
    if (!cfg.enabled || !cfg.pushReminders || !cfg.appId || !cfg.appSecret || !cfg.defaultReceiveId) {
      return { skipped: true };
    }
    const timeStr = String(rem.remindAt || '').replace('T', ' ');
    const card = {
      config: { wide_screen_mode: true },
      header: {
        template: 'blue',
        title: { tag: 'plain_text', content: `⏰ 重要定时提醒：${String(rem.title || '日程提醒').slice(0, 50)}` }
      },
      elements: [
        {
          tag: 'markdown',
          content: [
            `**预定时间**：${timeStr || '刚刚'}`,
            rem.content ? `**详细备注**：${String(rem.content).slice(0, 800)}` : '',
            '—— 来自本地 OmniDesk 定时提醒引擎'
          ].filter(Boolean).join('\n')
        }
      ]
    };
    return this.sendMessage({
      receiveId: cfg.defaultReceiveId,
      receiveIdType: cfg.defaultReceiveIdType,
      msgType: 'interactive',
      content: JSON.stringify(card)
    });
  }

  async start(bridge) {
    if (bridge) this.bridge = bridge;
    await this.stop();

    const cfg = readChannelsConfig().feishu;
    if (!cfg.enabled || !cfg.appId || !cfg.appSecret) {
      this.status = 'disconnected';
      this.lastError = '';
      return this.getStatus();
    }

    let lark;
    try {
      lark = require('@larksuiteoapi/node-sdk');
    } catch (_) {
      this.status = 'sdk_missing';
      this.lastError = '未安装官方长连接依赖，请在项目根目录运行：npm install @larksuiteoapi/node-sdk';
      return this.getStatus();
    }

    try {
      const eventDispatcher = new lark.EventDispatcher({}).register({
        'im.message.receive_v1': async (data) => {
          try {
            const senderOpenId = data?.sender?.sender_id?.open_id || '';
            if (cfg.allowedOpenIds.length && senderOpenId && !cfg.allowedOpenIds.includes(senderOpenId)) {
              return;
            }
            const chatId = data?.message?.chat_id || '';
            const rawContent = data?.message?.content || '{}';
            let text = '';
            try {
              const parsed = JSON.parse(rawContent);
              text = String(parsed.text || '').replace(/@_user_\d+\s*/g, '').trim();
            } catch (_) {
              text = String(rawContent).trim();
            }
            if (!text) return;

            const routed = await routeIncomingMessage(text, {
              senderId: senderOpenId,
              channel: 'feishu',
              bridge: this.bridge
            });
            if (routed.replyText && chatId) {
              await this.sendText(routed.replyText, { receiveId: chatId, receiveIdType: 'chat_id' });
            }
          } catch (err) {
            this.bridge?.writeAppLog?.('ERROR', 'FEISHU', `处理飞书消息异常: ${err.message}`);
          }
        },
        'card.action.trigger': async (data) => {
          const val = data?.action?.value || {};
          const res = handleFeishuCardAction(val);
          return res.handled ? { toast: res.toast } : {};
        }
      });

      this.wsClient = new lark.WSClient({
        appId: cfg.appId,
        appSecret: cfg.appSecret,
        loggerLevel: lark.LoggerLevel?.warn ?? 2
      });
      await this.wsClient.start({ eventDispatcher });
      this.status = 'connected';
      this.connectedAt = Date.now();
      this.lastError = '';
      this.bridge?.writeAppLog?.('INFO', 'FEISHU', '飞书长连接机器人已启动');
    } catch (err) {
      this.status = 'error';
      this.lastError = err?.message || String(err);
      this.bridge?.writeAppLog?.('ERROR', 'FEISHU', `飞书长连接启动失败: ${this.lastError}`);
    }
    return this.getStatus();
  }

  async stop() {
    if (this.wsClient) {
      try {
        if (typeof this.wsClient.close === 'function') await this.wsClient.close();
      } catch (_) {}
      this.wsClient = null;
    }
    this.status = 'disconnected';
  }
}

const feishuChannel = new FeishuChannelManager();

module.exports = {
  readChannelsConfig,
  saveChannelsConfig,
  buildApprovalCard,
  handleFeishuCardAction,
  FeishuChannelManager,
  feishuChannel
};
