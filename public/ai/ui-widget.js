/**
 * OmniDesk MCP Apps & Generative UI 安全沙盒渲染引擎
 * 安全隔离原则：
 * - 所有微组件均运行在 <iframe sandbox="allow-scripts" referrerpolicy="no-referrer"> 中
 * - 严禁赋予 allow-same-origin，微组件内 JS 绝对无法访问宿主 DOM / Cookie / localStorage / 本地 API
 * - 仅通过白名单 postMessage 协议支持：自动高度调整（omnidesk-widget-height）与安全动作（copy / prompt）
 */

import { escapeHtml, showToast } from './api.js';

let bridgeInstalled = false;
let onPromptFillCallback = null;

function buildSandboxedSrcdoc(widget) {
  const widgetId = String(widget.id || 'ui-widget');
  const isDark = document.documentElement.dataset.theme === 'dark';
  const rawHtml = String(widget.html || '');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  :root {
    color-scheme: ${isDark ? 'dark' : 'light'};
    --bg: ${isDark ? '#141821' : '#ffffff'};
    --bg-card: ${isDark ? '#1c2230' : '#f8fafc'};
    --text: ${isDark ? '#e6edf7' : '#1e293b'};
    --muted: ${isDark ? '#94a3b8' : '#64748b'};
    --border: ${isDark ? 'rgba(148,163,184,0.22)' : 'rgba(15,23,42,0.12)'};
    --accent: #6366f1;
    --success: #10b981;
    --warning: #f59e0b;
    --danger: #ef4444;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 12px 14px;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    font-size: 13px;
    line-height: 1.55;
    overflow-x: auto;
  }
  table { width: 100%; border-collapse: collapse; }
  th, td { padding: 6px 8px; border-bottom: 1px solid var(--border); text-align: left; }
  button {
    cursor: pointer;
    border: 1px solid var(--border);
    background: var(--bg-card);
    color: var(--text);
    border-radius: 6px;
    padding: 5px 10px;
    font-size: 12px;
  }
  button:hover { border-color: var(--accent); }
</style>
</head>
<body>
${rawHtml}
<script>
(function(){
  const WIDGET_ID = ${JSON.stringify(widgetId)};
  window.omniWidget = {
    copy(text) {
      window.parent.postMessage({ type: 'omnidesk-widget-action', id: WIDGET_ID, action: 'copy', text: String(text || '') }, '*');
    },
    fillPrompt(text) {
      window.parent.postMessage({ type: 'omnidesk-widget-action', id: WIDGET_ID, action: 'prompt', text: String(text || '') }, '*');
    }
  };
  function reportHeight() {
    const h = Math.max(document.body.scrollHeight || 0, document.documentElement.scrollHeight || 0);
    if (h > 0) {
      window.parent.postMessage({ type: 'omnidesk-widget-height', id: WIDGET_ID, height: Math.min(900, Math.max(120, h + 16)) }, '*');
    }
  }
  window.addEventListener('load', reportHeight);
  setTimeout(reportHeight, 120);
  setTimeout(reportHeight, 450);
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(reportHeight).observe(document.body);
  }
})();
</script>
</body>
</html>`;
}

/**
 * 安装全局 postMessage 白名单监听器（自动适配微组件高度 & 安全动作回调）
 */
export function ensureWidgetMessageBridge({ onFillPrompt } = {}) {
  if (typeof onFillPrompt === 'function') onPromptFillCallback = onFillPrompt;
  if (bridgeInstalled) return;
  bridgeInstalled = true;

  window.addEventListener('message', (ev) => {
    const data = ev?.data;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'omnidesk-widget-height' && data.id) {
      const frame = document.querySelector(`iframe.omni-ui-frame[data-widget-id="${CSS.escape(String(data.id))}"]`);
      if (frame) {
        const h = Math.max(120, Math.min(900, Number(data.height) || 320));
        frame.style.height = `${h}px`;
      }
      return;
    }

    if (data.type === 'omnidesk-widget-action') {
      if (data.action === 'copy' && data.text) {
        navigator.clipboard?.writeText(String(data.text)).then(() => showToast('已复制微组件内容'));
      } else if (data.action === 'prompt' && data.text && typeof onPromptFillCallback === 'function') {
        onPromptFillCallback(String(data.text));
      }
    }
  });
}

/**
 * 渲染单个安全沙盒交互式微组件卡片 HTML
 */
export function renderUiWidgetCard(widget) {
  if (!widget || !widget.html) return '';
  const id = String(widget.id || ('ui-' + Math.random().toString(36).slice(2, 8)));
  const title = String(widget.title || '交互式微组件');
  const desc = String(widget.description || '');
  const height = Math.max(120, Math.min(900, Number(widget.height) || 320));
  const badge = widget.source === 'mcp_app' ? 'MCP App' : 'Generative UI';
  const srcdoc = buildSandboxedSrcdoc({ ...widget, id });

  return `
    <div class="omni-ui-card" style="margin:8px 0; border:1px solid var(--border); border-radius:10px; overflow:hidden; background:var(--bg-card, transparent);">
      <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:7px 11px; border-bottom:1px solid var(--border); font-size:12px;">
        <div style="display:flex; align-items:center; gap:6px; min-width:0;">
          <span style="padding:1px 6px; border-radius:999px; font-size:10px; font-weight:600; background:rgba(99,102,241,0.16); color:#818cf8;">${escapeHtml(badge)}</span>
          <strong class="truncate">${escapeHtml(title)}</strong>
          ${desc ? `<span class="text-muted truncate" style="font-size:11px;">· ${escapeHtml(desc)}</span>` : ''}
        </div>
        <span class="text-xs text-muted" title="运行在无同源权限沙盒 iframe 中">🛡️ 沙盒隔离</span>
      </div>
      <iframe
        class="omni-ui-frame"
        data-widget-id="${escapeHtml(id)}"
        sandbox="allow-scripts"
        referrerpolicy="no-referrer"
        style="width:100%; height:${height}px; border:0; display:block; background:transparent;"
        srcdoc="${escapeHtml(srcdoc)}"
      ></iframe>
      <details style="border-top:1px solid var(--border); padding:4px 10px; font-size:11px;">
        <summary class="text-muted" style="cursor:pointer;">查看微组件源码</summary>
        <pre style="margin:6px 0; max-height:220px; overflow:auto; white-space:pre-wrap; font-size:11px;">${escapeHtml(widget.html)}</pre>
      </details>
    </div>
  `;
}

/**
 * 增强 Markdown 渲染：自动将 ```omnidesk-ui / ```html-widget 代码块升级为安全沙盒交互微组件
 */
export function renderMarkdownWithWidgets(rawText, baseRenderMarkdown) {
  const text = String(rawText || '');
  const fenceRe = /```(?:omnidesk-ui|html-widget)(?:\s+([^\r\n]+))?\r?\n([\s\S]*?)```/gi;
  if (!fenceRe.test(text)) {
    return baseRenderMarkdown(text);
  }
  fenceRe.lastIndex = 0;

  let out = '';
  let lastIdx = 0;
  let seq = 0;
  let m;
  while ((m = fenceRe.exec(text)) !== null) {
    if (m.index > lastIdx) {
      out += baseRenderMarkdown(text.slice(lastIdx, m.index));
    }
    const title = String(m[1] || '交互式微组件').trim();
    const html = String(m[2] || '').trim();
    if (html) {
      out += renderUiWidgetCard({
        id: `md-ui-${seq++}-${html.length}`,
        title,
        html,
        height: 320,
        source: 'generative_ui'
      });
    }
    lastIdx = m.index + m[0].length;
  }
  if (lastIdx < text.length) {
    out += baseRenderMarkdown(text.slice(lastIdx));
  }
  return out;
}
