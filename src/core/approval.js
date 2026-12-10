/**
 * OmniDesk 2.0 三级权限人工审批网关（Human-in-the-Loop）
 * - L0 只读操作：默认自动放行
 * - L1 工作区文件写入/编辑：默认挂起等待前端 Diff 审批（支持勾选「本会话自动信任写入」）
 * - L2 本地命令执行：只读白名单命令自动放行；普通/高危命令强制弹窗确认
 */

const crypto = require('crypto');
const { aiEventBus } = require('./event-bus');

// 只读安全命令白名单正则（自动放行，不打扰用户）
const SAFE_READONLY_CMD_RE = /^(git\s+(status|diff|log|branch|show|rev-parse)|node\s+-v|npm\s+-v|python\s+--version|dir\b|ls\b|pwd\b|echo\b|Get-ChildItem\b|Get-Location\b)/i;

// 禁止在只读免审批命令中出现的危险参数（防 git 写文件/执行外部程序/跨目录探查）
const UNSAFE_READONLY_ARG_RE = /(?:^|\s)(-c\b|--output(?:=|\s|$)|--exec-path\b|--git-dir\b|--work-tree\b|--no-index\b|-o\b|--ext-diff\b|--textconv\b)|(?:^|[\s"'])(?:\.\.[\\/]|[a-zA-Z]:[\\/]|\\\\|\/etc\/|\/root\/|~\/)/i;

// 高危命令特征（强制标记高风险，绝不自动放行）
const HIGH_RISK_CMD_RE = /(\brm\s+-rf\b|\bdel\s+\/[sqf]|\brmdir\s+\/s|\bformat\b|\bRemove-Item\b.*-Recurse|\bshutdown\b|\breg\s+delete\b|\bcurl\b.*\|\s*(sh|bash|pwsh|iex)|\biwr\b.*\|\s*iex)/i;

class ApprovalGateway {
  constructor() {
    /** @type {Map<string, { resolve: Function, reject: Function, info: object, timer: any }>} */
    this.pending = new Map();
  }

  isSafeReadonlyCommand(command) {
    const cmd = String(command || '').trim();
    if (!cmd) return false;
    // 拦截换行符、NUL/控制字符、管道/链式命令/重定向/子壳/Windows 环境变量与转义符
    if (/[\r\n\0]/.test(cmd)) return false;
    if (/[;&|`$<>%^()]/.test(cmd)) return false;
    if (UNSAFE_READONLY_ARG_RE.test(cmd)) return false;
    return SAFE_READONLY_CMD_RE.test(cmd);
  }

  isHighRiskCommand(command) {
    return HIGH_RISK_CMD_RE.test(String(command || ''));
  }

  /**
   * 发起审批请求并挂起等待前端决策（最长等待 5 分钟）
   */
  requestApproval(info, { signal, onEmit } = {}) {
    const approvalId = 'apr-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
    const payload = {
      approvalId,
      toolName: info.toolName,
      level: info.level || 'L1',
      highRisk: Boolean(info.highRisk),
      title: info.title || `请求执行 ${info.toolName}`,
      summary: info.summary || '',
      filePath: info.filePath || '',
      diff: info.diff || '',
      command: info.command || '',
      sessionId: info.sessionId || '',
      runId: info.runId || '',
      createdAt: Date.now()
    };

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        const entry = this.pending.get(approvalId);
        if (entry?.timer) clearTimeout(entry.timer);
        this.pending.delete(approvalId);
      };

      const timer = setTimeout(() => {
        cleanup();
        resolve({ approved: false, reason: '审批超时（5 分钟未响应），已自动拒绝' });
      }, 5 * 60 * 1000);
      if (timer.unref) timer.unref();

      const onAbort = () => {
        cleanup();
        reject(new Error('操作已被用户中止'));
      };
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          return reject(new Error('操作已被用户中止'));
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(approvalId, {
        info: payload,
        timer,
        resolve: (decision) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          cleanup();
          resolve(decision);
        },
        reject: (err) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          cleanup();
          reject(err);
        }
      });

      // 通过对话 SSE 流与全局 SSE 总线同时推送审批卡片
      if (typeof onEmit === 'function') {
        onEmit('approval.required', payload);
      }
      aiEventBus.emit('node.approval_required', payload, {
        runId: payload.runId,
        sessionId: payload.sessionId
      });
      // 若用户已配置飞书机器人，同步推送交互式审批卡片到手机端
      try {
        const { feishuChannel } = require('../channels/feishu');
        feishuChannel.pushApprovalCard(payload).catch(() => {});
      } catch (_) {}
    });
  }

  /**
   * 远程渠道（如飞书卡片按钮 / 指令）提交审批决策的统一便捷入口
   */
  resolveApproval(approvalId, { approved = false, reason = '' } = {}) {
    try {
      const res = this.decide(approvalId, approved ? 'approve' : 'reject', reason);
      return Boolean(res);
    } catch (_) {
      return false;
    }
  }

  /**
   * 提交前端用户的审批决策：approve | trust_session | reject
   */
  decide(approvalId, decision = 'reject', note = '') {
    const entry = this.pending.get(approvalId);
    if (!entry) return null;
    const approved = decision === 'approve' || decision === 'trust_session';
    const trustSession = decision === 'trust_session';
    entry.resolve({
      approved,
      trustSession,
      decision,
      reason: note || (approved ? '用户已批准' : '用户拒绝执行该操作')
    });
    return { approvalId, approved, trustSession };
  }

  listPending() {
    return Array.from(this.pending.values()).map((e) => e.info);
  }
}

const approvalGateway = new ApprovalGateway();

module.exports = {
  ApprovalGateway,
  approvalGateway
};
