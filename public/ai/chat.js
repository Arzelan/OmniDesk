/**
 * OmniDesk 2.0 多模态对话工作台模块
 * - JSONL 分支会话管理（新建/切换/重命名/删除/导出 Markdown/分支切换/重新生成）
 * - SSE 流式输出（支持思考过程折叠、实时取消生成）
 * - 多模态全链路：图片上传 & Ctrl+V 粘贴、TTS 朗读、STT 麦克风语音输入、生图弹窗、异步生视频任务面板
 * - 输入框 "/" 快捷提示词弹出与变量渲染
 */

import { $, $$, escapeHtml, fetchJson, showToast, fileToDataUrl } from './api.js';
import { renderMarkdown } from './markdown.js';
import { ensureWidgetMessageBridge, renderUiWidgetCard, renderMarkdownWithWidgets } from './ui-widget.js';

export function createChatModule({ getModels, getPrompts, getAgents, onSwitchToChat, onRunsChanged, onRequestVaultUnlock }) {
  ensureWidgetMessageBridge({
    onFillPrompt: (text) => {
      const input = $('#chat-input');
      if (input) {
        input.value = text;
        input.focus();
      }
    }
  });
  const state = {
    sessions: [],
    currentSessionId: '',
    currentDetail: null,
    pendingAssets: [], // 待随本轮消息发送的 AssetRef 列表
    /** @type {Map<string, { sessionId: string, runId: string, agentName: string, pendingUserContent: string, pendingUserAssets: any[], regenerateFromNodeId: string, reasoning: string, content: string, toolCalls: any[], approvals: any[], errorText: string, abortController: AbortController }>} */
    activeStreams: new Map(),
    userScrolledUp: false,
    ttsAudio: null,
    ttsMsgId: '',
    mediaRecorder: null,
    recordingChunks: [],
    mediaJobs: []
  };

  /* ==================== 会话列表管理 ==================== */
  async function loadSessions(autoSelect = false) {
    const search = $('#session-search')?.value?.trim() || '';
    const qs = search ? `?search=${encodeURIComponent(search)}` : '';
    const data = await fetchJson(`/api/ai/sessions${qs}`);
    state.sessions = data.sessions || [];
    renderSessionList();

    if (autoSelect) {
      if (state.sessions.length > 0 && !state.currentSessionId) {
        await selectSession(state.sessions[0].id);
      } else if (state.sessions.length === 0) {
        await createNewSession();
      }
    }
  }

  function renderSessionList() {
    const listEl = $('#session-list');
    if (!listEl) return;
    if (!state.sessions.length) {
      listEl.innerHTML = '<div class="text-xs text-muted" style="padding:8px;">暂无会话，点击上方「+ 新对话」开始。</div>';
      return;
    }
    listEl.innerHTML = state.sessions
      .map((s) => {
        const active = s.id === state.currentSessionId ? 'true' : 'false';
        const isStreaming = state.activeStreams.has(s.id);
        return `
          <div class="session-item" data-id="${escapeHtml(s.id)}" data-active="${active}">
            <div class="session-item-title truncate" title="${escapeHtml(s.title)}">${escapeHtml(s.title || '新对话')}</div>
            <div class="session-item-meta">
              <span>${isStreaming ? '<span class="session-streaming-tag">⏳ 生成中</span>' : `${s.messageCount || 0} 条`}</span>
              <button type="button" class="session-del-btn" data-del-session="${escapeHtml(s.id)}" title="删除会话">✕</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  async function createNewSession(agentId = '', title = '新对话') {
    const safeArg = typeof agentId === 'string' ? agentId.trim() : '';
    const chosenAgentId = safeArg || $('#chat-agent-select')?.value || 'default';
    const safeTitle = typeof title === 'string' && title.trim() ? title.trim() : '新对话';
    const res = await fetchJson('/api/ai/sessions', {
      method: 'POST',
      body: JSON.stringify({ title: safeTitle, agentId: chosenAgentId })
    });
    await loadSessions(false);
    await selectSession(res.session.id);
    onSwitchToChat?.();
    return res.session;
  }

  async function selectSession(sessionId) {
    state.currentSessionId = sessionId;
    state.userScrolledUp = false;
    renderSessionList();
    const detail = await fetchJson(`/api/ai/sessions/${encodeURIComponent(sessionId)}`);
    state.currentDetail = detail;
    $('#chat-session-title').textContent = detail.meta?.title || '新对话';
    syncChatAgentSelect();
    syncChatModelSelect();
    syncWorkspaceUi();
    updateSendButtonState();
    renderMessages();
    refreshWorkspaceInspector();
    // 探测该会话是否有后台解耦执行中的 Run（如从主工作台切回），有则自动补帧续传
    if (!state.activeStreams.has(sessionId)) {
      attachActiveRunIfNeeded(sessionId);
    }
  }

  async function attachActiveRunIfNeeded(sessionId) {
    try {
      const res = await fetchJson(`/api/ai/sessions/${encodeURIComponent(sessionId)}/active-run`);
      const snap = res?.activeRun;
      if (!snap || snap.status !== 'running' || !snap.runId) return;
      if (state.activeStreams.has(sessionId)) return;

      const fetchAbort = new AbortController();
      const streamState = {
        sessionId,
        runId: snap.runId,
        agentName: snap.agentName || 'AI 后台执行中...',
        pendingUserContent: '',
        pendingUserAssets: [],
        regenerateFromNodeId: snap.regenerateFromNodeId || '',
        reasoning: '',
        content: '',
        blocks: [],
        toolCalls: [],
        delegations: [],
        approvals: [],
        openToolKeys: new Set(),
        openDelegationKeys: new Set(),
        closedThinkingKeys: new Set(),
        thinkingOpen: true,
        stopping: false,
        errorText: '',
        abortController: fetchAbort
      };
      state.activeStreams.set(sessionId, streamState);
      updateSendButtonState();
      renderSessionList();
      if (state.currentSessionId === sessionId) renderMessages();

      const resp = await fetch(`/api/ai/runs/${encodeURIComponent(snap.runId)}/stream?afterSeq=0`, {
        method: 'GET',
        signal: fetchAbort.signal
      });
      if (!resp.ok) {
        state.activeStreams.delete(sessionId);
        updateSendButtonState();
        return;
      }

      await consumeRunSseStream(resp, sessionId, streamState);
      state.activeStreams.delete(sessionId);
      await loadSessions(false);
      if (state.currentSessionId === sessionId) {
        await selectSession(sessionId);
      }
      onRunsChanged?.();
    } catch (err) {
      state.activeStreams.delete(sessionId);
      updateSendButtonState();
      renderSessionList();
    }
  }

  function syncWorkspaceUi() {
    const btn = $('#btn-chat-workspace');
    const wsDir = state.currentDetail?.meta?.workspaceDir || '';
    const trust = Boolean(state.currentDetail?.meta?.trustWriteInSession);
    if (!btn) return;
    if (wsDir) {
      const parts = wsDir.replace(/[\\/]+$/, '').split(/[\\/]/);
      const shortName = parts[parts.length - 1] || wsDir;
      btn.textContent = `📁 ${shortName}${trust ? ' ⚡' : ''}`;
      btn.title = `当前授权工作区：${wsDir}${trust ? '（已信任写入）' : '（写入需 Diff 审批）'}，点击修改或解绑`;
      btn.classList.add('btn-secondary');
      btn.classList.remove('btn-outline');
    } else {
      btn.textContent = '📁 绑定目录';
      btn.title = '为当前会话绑定本地目录，让小助手像 Claude Code 一样读写代码和执行命令';
      btn.classList.remove('btn-secondary');
      btn.classList.add('btn-outline');
    }
  }

  async function refreshWorkspaceInspector() {
    const pathEl = $('#inspector-ws-path');
    const treeEl = $('#inspector-ws-tree');
    const snapEl = $('#inspector-snapshots-list');
    const wsDir = state.currentDetail?.meta?.workspaceDir || '';

    if (pathEl) pathEl.textContent = wsDir || '未绑定本地目录';
    if (treeEl) {
      if (!wsDir) {
        treeEl.innerHTML = '';
      } else {
        try {
          const data = await fetchJson(`/api/ai/workspace/tree?dir=${encodeURIComponent(wsDir)}&depth=2`);
          treeEl.innerHTML = (data.items || [])
            .slice(0, 60)
            .map((it) => `<div class="truncate">${it.type === 'dir' ? '📂' : '📄'} ${escapeHtml(it.path)}</div>`)
            .join('') || '<div class="text-muted">目录为空</div>';
        } catch (err) {
          treeEl.innerHTML = `<div style="color:var(--error);">${escapeHtml(err.message)}</div>`;
        }
      }
    }

    if (snapEl && state.currentSessionId) {
      try {
        const data = await fetchJson(`/api/ai/snapshots?sessionId=${encodeURIComponent(state.currentSessionId)}`);
        const snaps = data.snapshots || [];
        snapEl.innerHTML = snaps.length
          ? snaps
              .slice(0, 12)
              .map(
                (s) => `
                <div class="snap-row">
                  <span class="truncate mono" title="${escapeHtml(s.filePath)}">${escapeHtml(s.relPath)}</span>
                  <button type="button" class="btn btn-outline btn-xs" data-restore-snap="${escapeHtml(s.snapshotId)}" style="padding:1px 6px; font-size:11px; flex-shrink:0;">${s.restoredAt ? '已回滚' : '↩ 回滚'}</button>
                </div>`
              )
              .join('')
          : '<div class="text-xs text-muted">暂无修改快照</div>';
      } catch (_) {}
    }
  }

  /* ==================== 本地工作区目录选择弹窗 ==================== */
  let wsBrowseCurrent = '';
  let wsBrowseParent = '';

  async function loadWsBrowseDir(dir = '') {
    const listEl = $('#ws-browse-list');
    if (!listEl) return;
    listEl.innerHTML = '<div class="text-xs text-muted" style="padding:8px;">加载目录中...</div>';
    try {
      const qs = dir ? `?dir=${encodeURIComponent(dir)}` : '';
      const data = await fetchJson(`/api/ai/workspace/browse${qs}`);
      wsBrowseCurrent = data.current || '';
      wsBrowseParent = data.parent || '';
      if (wsBrowseCurrent) {
        $('#ws-selected-input').value = wsBrowseCurrent;
      }
      const dirs = data.dirs || [];
      if (!dirs.length) {
        listEl.innerHTML = '<div class="text-xs text-muted" style="padding:8px;">该目录下无子文件夹（可直接点击下方「确认绑定此目录」）</div>';
        return;
      }
      const isDriveLevel = !wsBrowseCurrent;
      listEl.innerHTML = dirs
        .map(
          (d) => `
          <div class="slash-item row-between" data-ws-open-dir="${escapeHtml(d.path)}" style="padding:6px 8px; gap:8px;">
            <span class="truncate" style="flex:1;">📂 ${escapeHtml(d.name)}</span>
            <div class="row" style="gap:6px; flex-shrink:0;">
              ${!isDriveLevel ? `<button type="button" class="btn btn-outline btn-xs" data-ws-rename-dir="${escapeHtml(d.path)}" data-ws-rename-old="${escapeHtml(d.name)}" style="padding:1px 6px; font-size:11px;">✏ 重命名</button>` : ''}
              <span class="text-xs text-muted">进入 ›</span>
            </div>
          </div>`
        )
        .join('');
    } catch (err) {
      listEl.innerHTML = `<div class="text-xs" style="color:var(--error); padding:8px;">${escapeHtml(err.message)}</div>`;
    }
  }

  function openWorkspacePickerModal() {
    if (!state.currentSessionId) return;
    const cur = state.currentDetail?.meta?.workspaceDir || '';
    $('#ws-selected-input').value = cur;
    $('#ai-ws-modal')?.classList.remove('hidden');
    loadWsBrowseDir(cur);
  }

  function closeWorkspacePickerModal() {
    $('#ai-ws-modal')?.classList.add('hidden');
  }

  async function applyWorkspaceBinding(nextDir) {
    try {
      if (nextDir) {
        await fetchJson(`/api/ai/workspace/tree?dir=${encodeURIComponent(nextDir)}&depth=1`);
      }
      await fetchJson(`/api/ai/sessions/${encodeURIComponent(state.currentSessionId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ workspaceDir: nextDir, trustWriteInSession: false })
      });
      closeWorkspacePickerModal();
      await selectSession(state.currentSessionId);
      showToast(nextDir ? `已绑定本地工作区：${nextDir}` : '已解绑工作区目录');
    } catch (err) {
      showToast(`绑定失败: ${err.message}`);
    }
  }

  function renderColoredDiffHtml(diffText) {
    return String(diffText || '')
      .split(/\r?\n/)
      .map((line) => {
        const safe = escapeHtml(line);
        if (line.startsWith('+')) return `<span class="diff-line-add">${safe}</span>`;
        if (line.startsWith('-')) return `<span class="diff-line-del">${safe}</span>`;
        return `<span class="diff-line-ctx">${safe}</span>`;
      })
      .join('');
  }

  function syncChatAgentSelect() {
    const sel = $('#chat-agent-select');
    if (!sel) return;
    const agents = typeof getAgents === 'function' ? getAgents() : [];
    const curAgentId = state.currentDetail?.meta?.agentId || 'default';
    sel.innerHTML = agents.length
      ? agents
          .map((a) => `<option value="${escapeHtml(a.id)}"${a.id === curAgentId ? ' selected' : ''}>${escapeHtml(a.avatar || '🤖')} ${escapeHtml(a.name)}</option>`)
          .join('')
      : '<option value="default">✨ 默认全能助手</option>';
  }

  function syncChatModelSelect() {
    const sel = $('#chat-model-select');
    if (!sel) return;
    const models = getModels().filter((m) =>
      (m.modelTypes || [m.modelType]).some((t) => t === 'chat' || t === 'vision')
    );
    const currentOverride = state.currentDetail?.meta?.modelId || '';
    sel.innerHTML = [
      `<option value="">跟随全局默认对话槽位</option>`,
      ...models.map((m) => {
        const selected = m.id === currentOverride ? ' selected' : '';
        const badge = m.isDemo ? ' [演示]' : '';
        return `<option value="${escapeHtml(m.id)}"${selected}>${escapeHtml(m.displayName)}${badge}</option>`;
      })
    ].join('');
  }

  /* ==================== 消息树渲染 ==================== */
  function renderAssetsHtml(assets = []) {
    if (!assets || !assets.length) return '';
    return `<div class="msg-assets">${assets
      .map((a) => {
        const mime = String(a.mimeType || '');
        if (mime.startsWith('image/')) {
          return `<a href="${escapeHtml(a.url)}" target="_blank" class="msg-asset-img-wrap" title="点击查看原图"><img src="${escapeHtml(a.url)}" alt="${escapeHtml(a.filename || '图片')}" /></a>`;
        }
        if (mime.startsWith('audio/')) {
          return `<div class="msg-asset-media"><div class="text-xs text-muted">${escapeHtml(a.filename || '音频')}</div><audio controls src="${escapeHtml(a.url)}"></audio></div>`;
        }
        if (mime.startsWith('video/')) {
          return `<div class="msg-asset-media"><video controls src="${escapeHtml(a.url)}" style="max-width:100%; border-radius:8px;"></video></div>`;
        }
        return `<a href="${escapeHtml(a.url)}" target="_blank" class="prompt-var-pill">📎 ${escapeHtml(a.filename || a.assetId)}</a>`;
      })
      .join('')}</div>`;
  }

  function renderDelegationCardsHtml(delegations = [], openKeySet = null, isLive = false) {
    if (!Array.isArray(delegations) || !delegations.length) return '';
    return delegations
      .map((d, idx) => {
        const dKey = String(d.callId || d.subRunId || `dlg-${idx}`);
        const isRunning = d.status === 'running';
        const isOpen = isLive
          ? (openKeySet instanceof Set ? (openKeySet.has(dKey) || (isRunning && !openKeySet.has(`closed:${dKey}`))) : isRunning)
          : false;
        const stBadge = isRunning
          ? '⏳ 协同执行中...'
          : d.status === 'failed'
            ? '❌ 执行失败'
            : d.status === 'aborted'
              ? '⏹ 已中止'
              : `✅ 完成 (${d.durationMs || 0}ms)`;
        const subTools = Array.isArray(d.toolCalls) ? d.toolCalls : [];
        const subToolsHtml = subTools.length
          ? `<div class="msg-delegation-subtools">${subTools
              .map((tc, tIdx) => {
                const tcSt = tc.status === 'running' ? '⏳ 执行中...' : (tc.status === 'failed' ? '❌ 失败' : `✅ ${tc.durationMs || 0}ms`);
                const argsJson = JSON.stringify(tc.arguments || {}, null, 2);
                const resText = tc.error || tc.resultPreview || '';
                const subKey = `${dKey}::${tc.callId || tc.toolName || tIdx}`;
                const subOpen = isLive && openKeySet instanceof Set && openKeySet.has(subKey);
                return `<details class="msg-tool-card" data-live-tool-key="${escapeHtml(subKey)}"${subOpen ? ' open' : ''}>
                  <summary>🔧 子工具：<code>${escapeHtml(tc.toolName)}</code> · ${tcSt}</summary>
                  <div class="text-xs text-muted" style="margin-top:4px;">参数：</div>
                  <pre class="msg-tool-pre mono">${escapeHtml(argsJson)}</pre>
                  ${resText ? `<div class="text-xs text-muted" style="margin-top:4px;">结果：</div><pre class="msg-tool-pre mono">${escapeHtml(resText)}</pre>` : ''}
                </details>`;
              })
              .join('')}</div>`
          : `<div class="text-xs text-muted">${isRunning ? '正在思考或准备调用工具...' : '（未调用外部工具，直接完成推理）'}</div>`;
        const summaryHtml = d.error
          ? `<div class="text-xs" style="color:var(--error);">错误：${escapeHtml(d.error)}</div>`
          : d.summaryPreview
            ? `<div class="text-xs text-muted">回报摘要：</div><pre class="msg-tool-pre mono">${escapeHtml(d.summaryPreview)}</pre>`
            : '';

        return `<details class="msg-delegation-card" data-live-delegation-key="${escapeHtml(dKey)}"${isOpen ? ' open' : ''}>
          <summary>
            <span>🤝 委派子助手：${escapeHtml(d.toAgentAvatar || '🤖')} ${escapeHtml(d.toAgentName || d.toAgentId || '子助手')} · 工具 ${subTools.length} 步</span>
            <span class="text-xs text-muted">${stBadge}</span>
          </summary>
          <div class="msg-delegation-body">
            ${d.task ? `<div class="msg-delegation-task">📋 任务：${escapeHtml(d.task)}</div>` : ''}
            ${subToolsHtml}
            ${summaryHtml}
          </div>
        </details>`;
      })
      .join('');
  }

  function appendLiveBlock(streamState, evType, payload = {}) {
    if (!Array.isArray(streamState.blocks)) streamState.blocks = [];
    const blocks = streamState.blocks;
    if (evType === 'delta') {
      const text = String(payload?.text || '');
      if (!text) return;
      const bType = payload?.type === 'reasoning' ? 'reasoning' : payload?.type === 'content' ? 'text' : '';
      if (!bType) return;
      const last = blocks[blocks.length - 1];
      if (last && last.type === bType) last.text += text;
      else blocks.push({ type: bType, text });
      return;
    }
    if (evType === 'delegation.start') {
      const callId = String(payload?.callId || payload?.subRunId || '');
      if (callId && !blocks.some((b) => b.type === 'delegation' && b.callId === callId)) {
        blocks.push({ type: 'delegation', callId });
      }
      return;
    }
    if (evType === 'tool.start') {
      if (String(payload?.toolName || '') === 'delegate_to_agent') return;
      const callId = String(payload?.callId || payload?.toolName || '');
      if (callId && !blocks.some((b) => b.type === 'tool' && b.callId === callId)) {
        blocks.push({ type: 'tool', callId });
      }
      return;
    }
    if (evType === 'approval.required') {
      const approvalId = String(payload?.approvalId || '');
      if (approvalId && !blocks.some((b) => b.type === 'approval' && b.approvalId === approvalId)) {
        blocks.push({ type: 'approval', approvalId });
      }
    }
  }

  function renderSingleToolCardHtml(tc, idx, openSet = null, isLive = false) {
    const cid = String(tc.callId || `${tc.toolName || 'tool'}-${idx}`);
    const isOpen = isLive && openSet instanceof Set && openSet.has(cid);
    const stText = tc.status === 'running' ? '⏳ 执行中...' : (tc.status === 'failed' ? '❌ 失败' : `✅ ${tc.durationMs || 0}ms`);
    const argsJson = JSON.stringify(tc.arguments || {}, null, 2);
    const resText = tc.error || tc.resultPreview || '';
    const liveAttr = isLive ? ` data-live-tool-key="${escapeHtml(cid)}"${isOpen ? ' open' : ''}` : '';
    const widgetsHtml = Array.isArray(tc.uiWidgets) && tc.uiWidgets.length
      ? tc.uiWidgets.map((w) => renderUiWidgetCard(w)).join('')
      : '';
    return `<details class="msg-tool-card"${liveAttr}>
      <summary>🔧 工具调用：<code>${escapeHtml(tc.toolName)}</code> · ${stText}</summary>
      <div class="text-xs text-muted" style="margin-top:4px;">参数：</div>
      <pre class="msg-tool-pre mono">${escapeHtml(argsJson)}</pre>
      ${resText ? `<div class="text-xs text-muted" style="margin-top:4px;">结果：</div><pre class="msg-tool-pre mono">${escapeHtml(resText)}</pre>` : ''}
    </details>${widgetsHtml}`;
  }

  function renderSingleApprovalCardHtml(ap) {
    const bodyHtml = ap.diff
      ? `<div class="diff-pre mono">${renderColoredDiffHtml(ap.diff)}</div>`
      : ap.command
        ? `<pre class="msg-tool-pre mono">$ ${escapeHtml(ap.command)}</pre>`
        : '';
    const trustBtn = ap.level === 'L1'
      ? `<button type="button" class="btn btn-secondary btn-xs" data-apr-dec="trust_session" data-apr-id="${escapeHtml(ap.approvalId)}">⚡ 本会话信任写入</button>`
      : '';
    const actionsHtml = ap.decidedLabel
      ? `<span class="text-xs fw-600">${escapeHtml(ap.decidedLabel)}</span>`
      : `<button type="button" class="btn btn-primary btn-xs" data-apr-dec="approve" data-apr-id="${escapeHtml(ap.approvalId)}">✅ 允许本次</button>
         ${trustBtn}
         <button type="button" class="btn btn-outline btn-xs" data-apr-dec="reject" data-apr-id="${escapeHtml(ap.approvalId)}" style="color:var(--error);">❌ 拒绝</button>`;
    return `<div class="approval-card ${ap.highRisk ? 'is-high-risk' : ''} ${ap.decidedLabel ? 'is-decided' : ''}" data-approval-id="${escapeHtml(ap.approvalId)}">
      <div class="row-between" style="margin-bottom:4px;">
        <strong>🔐 ${escapeHtml(ap.title || '操作审批')}</strong>
        <span class="slot-key mono">${escapeHtml(ap.level || 'L1')}</span>
      </div>
      <div class="text-xs text-muted">${escapeHtml(ap.summary || '')}</div>
      ${bodyHtml}
      <div class="row" style="gap:6px; margin-top:8px;" data-apr-actions>${actionsHtml}</div>
    </div>`;
  }

  function buildLiveStreamHtml(stream) {
    const openSet = stream.openToolKeys instanceof Set ? stream.openToolKeys : new Set();
    const openDlgSet = stream.openDelegationKeys instanceof Set ? stream.openDelegationKeys : new Set();
    const closedThinkSet = stream.closedThinkingKeys instanceof Set ? stream.closedThinkingKeys : new Set();
    const blocks = Array.isArray(stream.blocks) ? stream.blocks : [];

    // 按真实发生顺序交错渲染思考、正文段、委派子助手卡片、工具调用与审批卡片
    const timelineHtml = blocks
      .map((b, idx) => {
        if (b.type === 'reasoning') {
          const tKey = `think-${idx}`;
          const openAttr = closedThinkSet.has(tKey) ? '' : ' open';
          return `<details class="msg-thinking" data-live-thinking-key="${tKey}"${openAttr}><summary>💭 思考过程（${b.text.length} 字）</summary><div class="msg-thinking-body">${escapeHtml(b.text)}</div></details>`;
        }
        if (b.type === 'text') {
          return `<div class="msg-md">${renderMarkdownWithWidgets(b.text, renderMarkdown)}</div>`;
        }
        if (b.type === 'delegation') {
          const dlg = (stream.delegations || []).find((d) => (d.callId || d.subRunId) === b.callId);
          return dlg ? `<div class="msg-tools-wrap">${renderDelegationCardsHtml([dlg], openDlgSet, true)}</div>` : '';
        }
        if (b.type === 'tool') {
          const tc = (stream.toolCalls || []).find((t) => (t.callId || t.toolName) === b.callId);
          return tc ? `<div class="msg-tools-wrap">${renderSingleToolCardHtml(tc, idx, openSet, true)}</div>` : '';
        }
        if (b.type === 'approval') {
          const ap = (stream.approvals || []).find((a) => a.approvalId === b.approvalId);
          return ap ? `<div class="msg-tools-wrap">${renderSingleApprovalCardHtml(ap)}</div>` : '';
        }
        return '';
      })
      .join('');

    const errorHtml = stream.errorText
      ? `<div class="msg-md" style="color:var(--error);">❌ ${escapeHtml(stream.errorText)}</div>`
      : '';
    const bodyHtml = timelineHtml || errorHtml
      ? `${timelineHtml}${errorHtml}`
      : '<div class="msg-md"><span class="text-muted text-xs">⏳ 正在生成回复...</span></div>';

    return `
      <div class="msg-head"><span class="msg-role">${escapeHtml(stream.agentName || 'AI 思考中...')}</span><span class="session-streaming-tag">⏳ 生成中</span></div>
      ${bodyHtml}
    `;
  }

  function syncLiveStreamDom(targetSessionId) {
    if (state.currentSessionId !== targetSessionId) return;
    const box = $('#chat-messages');
    const stream = state.activeStreams.get(targetSessionId);
    if (!box || !stream) return;

    let bubble = box.querySelector('#live-stream-bubble');
    if (!bubble) {
      const emptyEl = box.querySelector('.chat-empty-state');
      if (emptyEl) emptyEl.remove();
      bubble = document.createElement('article');
      bubble.id = 'live-stream-bubble';
      bubble.className = 'chat-msg msg-assistant';
      box.appendChild(bubble);
    } else {
      // 重绘前先从现有 DOM 同步用户展开/折叠状态，防止点开的工具详情或思考框被折叠回去
      if (!(stream.closedThinkingKeys instanceof Set)) stream.closedThinkingKeys = new Set();
      bubble.querySelectorAll('details[data-live-thinking-key]').forEach((el) => {
        const k = el.dataset.liveThinkingKey;
        if (!k) return;
        if (el.open) stream.closedThinkingKeys.delete(k);
        else stream.closedThinkingKeys.add(k);
      });
      if (!(stream.openToolKeys instanceof Set)) stream.openToolKeys = new Set();
      if (!(stream.openDelegationKeys instanceof Set)) stream.openDelegationKeys = new Set();
      bubble.querySelectorAll('details[data-live-tool-key]').forEach((el) => {
        const k = el.dataset.liveToolKey;
        if (!k) return;
        if (el.open) {
          stream.openToolKeys.add(k);
          stream.openDelegationKeys.add(k);
        } else {
          stream.openToolKeys.delete(k);
          stream.openDelegationKeys.delete(k);
        }
      });
      bubble.querySelectorAll('details[data-live-delegation-key]').forEach((el) => {
        const k = el.dataset.liveDelegationKey;
        if (!k) return;
        if (el.open) {
          stream.openDelegationKeys.add(k);
          stream.openDelegationKeys.delete(`closed:${k}`);
        } else {
          stream.openDelegationKeys.delete(k);
          stream.openDelegationKeys.add(`closed:${k}`);
        }
      });
    }

    const prevScrollTop = box.scrollTop;
    const isNearBottom = box.scrollHeight - box.scrollTop - box.clientHeight <= 64;
    bubble.innerHTML = buildLiveStreamHtml(stream);

    // 仅在用户未主动向上翻阅时自动吸底；若用户已上滑则保持当前阅读位置纹丝不动
    if (!state.userScrolledUp || isNearBottom) {
      box.scrollTop = box.scrollHeight;
    } else {
      box.scrollTop = prevScrollTop;
    }
  }

  function renderMessages() {
    const box = $('#chat-messages');
    if (!box) return;
    const path = state.currentDetail?.activePath || [];
    const activeStream = state.activeStreams.get(state.currentSessionId);

    if (!path.length && !activeStream) {
      box.innerHTML = `
        <div class="chat-empty-state">
          <div style="font-size:28px; margin-bottom:8px;">✨</div>
          <div style="font-weight:700; font-size:16px; margin-bottom:6px;">开始一段多模态对话</div>
          <div class="text-xs text-muted" style="max-width:460px; line-height:1.7;">
            支持流式思考过程折叠、Markdown 表格渲染、<code>Ctrl+V</code> 直接粘贴图片读图、🎙 语音转文字、🔊 语音朗读、🎨 生图、🎬 异步生视频，以及输入 <code>/</code> 快捷呼出提示词模板。
          </div>
        </div>
      `;
      return;
    }

    box.innerHTML = path
      .map((m, mIdx) => {
        const isLastMsg = mIdx === path.length - 1;
        const isUser = m.role === 'user';
        const roleLabel = isUser ? '你' : (m.modelName || 'AI 助手');
        const branchNav =
          m.branchCount > 1
            ? `<span class="branch-switcher">
                <button type="button" data-branch-node="${escapeHtml(m.siblingIds[Math.max(0, m.branchIndex - 1)])}" ${m.branchIndex === 0 ? 'disabled' : ''}>‹</button>
                <span>${m.branchIndex + 1}/${m.branchCount}</span>
                <button type="button" data-branch-node="${escapeHtml(m.siblingIds[Math.min(m.branchCount - 1, m.branchIndex + 1)])}" ${m.branchIndex === m.branchCount - 1 ? 'disabled' : ''}>›</button>
              </span>`
            : '';

        const delegations = Array.isArray(m.meta?.delegations) ? m.meta.delegations : [];
        const toolCalls = Array.isArray(m.meta?.toolCalls)
          ? m.meta.toolCalls.filter((tc) => !(tc.toolName === 'delegate_to_agent' && delegations.length > 0))
          : [];
        const savedBlocks = !isUser && Array.isArray(m.meta?.blocks) && m.meta.blocks.length > 0 ? m.meta.blocks : null;

        let bodyBlocksHtml = '';
        if (savedBlocks) {
          // 按真实落盘的时间线顺序交错渲染（先说的话 -> 子助手委派卡片 -> 后续总结）
          bodyBlocksHtml = savedBlocks
            .map((b, idx) => {
              if (b.type === 'reasoning') {
                return `<details class="msg-thinking"><summary>💭 思考过程（${String(b.text || '').length} 字）</summary><div class="msg-thinking-body">${escapeHtml(b.text || '')}</div></details>`;
              }
              if (b.type === 'text') {
                return `<div class="msg-md">${renderMarkdownWithWidgets(b.text || '', renderMarkdown)}</div>`;
              }
              if (b.type === 'delegation') {
                const dlg = delegations.find((d) => (d.callId || d.subRunId) === b.callId);
                return dlg ? `<div class="msg-tools-wrap">${renderDelegationCardsHtml([dlg], null, false)}</div>` : '';
              }
              if (b.type === 'tool') {
                const tc = toolCalls.find((t) => (t.callId || t.toolName) === b.callId);
                return tc ? `<div class="msg-tools-wrap">${renderSingleToolCardHtml(tc, idx, null, false)}</div>` : '';
              }
              return '';
            })
            .join('');
        } else {
          // 向后兼容历史旧消息（无 meta.blocks 时回退经典平铺布局）
          const delegationsHtml = renderDelegationCardsHtml(delegations, null, false);
          const toolsHtml = (delegationsHtml || toolCalls.length)
            ? `<div class="msg-tools-wrap">${delegationsHtml}${toolCalls
                .map((tc, idx) => renderSingleToolCardHtml(tc, idx, null, false))
                .join('')}</div>`
            : '';
          const reasoningHtml = m.reasoning
            ? `<details class="msg-thinking"><summary>💭 思考过程（${m.reasoning.length} 字）</summary><div class="msg-thinking-body">${escapeHtml(m.reasoning)}</div></details>`
            : '';
          const contentHtml = isUser
            ? `<div class="msg-user-text">${escapeHtml(m.content)}</div>`
            : `<div class="msg-md">${renderMarkdownWithWidgets(m.content, renderMarkdown)}</div>`;
          bodyBlocksHtml = `${reasoningHtml}${toolsHtml}${contentHtml}`;
        }

        const usageHtml = m.usage?.total_tokens
          ? `<span class="text-xs text-muted mono">Tokens: ${m.usage.total_tokens}</span>`
          : '';
        const abortedTag = m.meta?.aborted
          ? `<span class="slot-key" style="color:var(--warning, #f59e0b);">⏹ 已手动停止</span>`
          : '';

        const actionsHtml = isUser
          ? `<button type="button" class="msg-act-btn" data-copy-msg="${escapeHtml(m.id)}">复制</button>
             <button type="button" class="msg-act-btn" data-edit-fork="${escapeHtml(m.id)}" title="修改此提问并从原位置创建会话内新分支">✏️ 编辑并分叉</button>
             <button type="button" class="msg-act-btn" data-regen-user="${escapeHtml(m.id)}" title="基于此消息重新生成新分支">🔄 重生成</button>
             <button type="button" class="msg-act-btn" data-fork-session="${escapeHtml(m.id)}" title="复制截至此消息的上下文为一条独立新会话">🌿 新建分支会话</button>
             <button type="button" class="msg-act-btn" data-del-msg="${escapeHtml(m.id)}" style="color:var(--error);" title="删除此消息及其后续回复">🗑 删除</button>`
          : `<button type="button" class="msg-act-btn" data-copy-msg="${escapeHtml(m.id)}">复制</button>
             <button type="button" class="msg-act-btn" data-tts-msg="${escapeHtml(m.id)}" title="调用 TTS 槽位朗读此回复">🔊 朗读</button>
             ${m.parentId ? `<button type="button" class="msg-act-btn" data-regen-user="${escapeHtml(m.parentId)}" title="创建新分支重新生成">🔄 换一个</button>` : ''}
             <button type="button" class="msg-act-btn" data-fork-session="${escapeHtml(m.id)}" title="复制截至此消息的上下文为一条独立新会话">🌿 新建分支会话</button>
             <button type="button" class="msg-act-btn" data-del-msg="${escapeHtml(m.id)}" style="color:var(--error);" title="删除此消息及其后续内容">🗑 删除</button>`;

        // 主动提醒或带有 suggestedActions 的最后一条助手消息，展示一键可点的快捷回复胶囊（Quick Reply Chips）
        let quickRepliesHtml = '';
        if (!isUser && isLastMsg && !activeStream) {
          let suggested = Array.isArray(m.meta?.suggestedActions) ? m.meta.suggestedActions : [];
          if (!suggested.length && String(m.modelName || '').includes('主动发起')) {
            suggested = [
              { label: '▶ 立即按建议帮我做', prompt: '好的，请直接按照你刚才的建议帮我落地执行并给出具体方案。' },
              { label: '✏️ 先聊聊我的具体情况', prompt: '我想先补充一下我目前的时间安排和限制条件，你可以先问我 2~3 个关键问题再开始规划。' },
              { label: '📋 先帮我列成待办清单', prompt: '请先帮我把这件事拆解成 3~5 条按优先级排序的可执行待办步骤。' }
            ];
          }
          if (suggested.length) {
            quickRepliesHtml = `
              <div class="quick-reply-bar">
                <span class="quick-reply-hint">快捷继续：</span>
                ${suggested
                  .map(
                    (act, idx) =>
                      `<button type="button" class="quick-reply-chip${idx === 0 ? ' is-primary' : ''}" data-quick-reply="${escapeHtml(act.prompt || act.label || '')}">${escapeHtml(act.label || act.prompt || '')}</button>`
                  )
                  .join('')}
              </div>`;
          }
        }

        return `
          <article class="chat-msg ${isUser ? 'msg-user' : 'msg-assistant'}" data-msg-id="${escapeHtml(m.id)}">
            <div class="msg-head">
              <span class="msg-role">${escapeHtml(roleLabel)}</span>
              ${branchNav}
              ${abortedTag}
              ${usageHtml}
            </div>
            ${bodyBlocksHtml}
            ${renderAssetsHtml(m.assets)}
            ${quickRepliesHtml}
            <div class="msg-actions">${actionsHtml}</div>
          </article>
        `;
      })
      .join('');

    // 若当前会话存在进行中的后台流，立即重新挂载实时气泡（切走再切回无缝续看！）
    if (activeStream) {
      const lastSaved = path[path.length - 1];
      if (!activeStream.regenerateFromNodeId && activeStream.pendingUserContent && (!lastSaved || lastSaved.role !== 'user' || lastSaved.content !== activeStream.pendingUserContent)) {
        const uBubble = document.createElement('article');
        uBubble.className = 'chat-msg msg-user';
        uBubble.innerHTML = `<div class="msg-head"><span class="msg-role">你</span></div><div class="msg-user-text">${escapeHtml(activeStream.pendingUserContent)}</div>${renderAssetsHtml(activeStream.pendingUserAssets)}`;
        box.appendChild(uBubble);
      }
      const liveBubble = document.createElement('article');
      liveBubble.id = 'live-stream-bubble';
      liveBubble.className = 'chat-msg msg-assistant';
      liveBubble.innerHTML = buildLiveStreamHtml(activeStream);
      box.appendChild(liveBubble);
    }

    box.scrollTop = box.scrollHeight;
  }

  /* ==================== 流式发送与中止（支持多会话并发与切换无损恢复） ==================== */
  async function consumeRunSseStream(resp, targetSessionId, streamState, onMeta = null) {
    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    let currentEvent = 'message';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';

      for (const line of lines) {
        if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          const raw = line.slice(5).trim();
          if (!raw) continue;
          let parsed;
          try { parsed = JSON.parse(raw); } catch (_) { continue; }

          if (currentEvent === 'meta') {
            streamState.runId = parsed.runId || streamState.runId;
            if (parsed.agentName || parsed.modelName) streamState.agentName = parsed.agentName || parsed.modelName;
            onMeta?.(parsed);
            syncLiveStreamDom(targetSessionId);
          } else if (currentEvent === 'delegation.start') {
            if (!Array.isArray(streamState.delegations)) streamState.delegations = [];
            const cid = parsed.callId || parsed.subRunId;
            const idx = streamState.delegations.findIndex((d) => (d.callId || d.subRunId) === cid);
            const nextDlg = { ...parsed, status: 'running', toolCalls: [] };
            if (idx >= 0) streamState.delegations[idx] = nextDlg;
            else streamState.delegations.push(nextDlg);
            appendLiveBlock(streamState, 'delegation.start', parsed);
            syncLiveStreamDom(targetSessionId);
          } else if (currentEvent === 'delegation.tool') {
            if (!Array.isArray(streamState.delegations)) streamState.delegations = [];
            const cid = parsed.callId || parsed.subRunId;
            const rec = streamState.delegations.find((d) => (d.callId || d.subRunId) === cid);
            if (rec && parsed.traceItem) {
              const tItem = parsed.traceItem;
              const tKey = tItem.callId || tItem.toolName;
              const tIdx = rec.toolCalls.findIndex((t) => (t.callId || t.toolName) === tKey);
              if (tIdx >= 0) rec.toolCalls[tIdx] = { ...tItem };
              else rec.toolCalls.push({ ...tItem });
              syncLiveStreamDom(targetSessionId);
            }
          } else if (currentEvent === 'delegation.end') {
            if (!Array.isArray(streamState.delegations)) streamState.delegations = [];
            const cid = parsed.callId || parsed.subRunId;
            const idx = streamState.delegations.findIndex((d) => (d.callId || d.subRunId) === cid);
            if (idx >= 0) {
              const prev = streamState.delegations[idx];
              streamState.delegations[idx] = {
                ...prev,
                ...parsed,
                toolCalls: Array.isArray(parsed.toolCalls) && parsed.toolCalls.length ? parsed.toolCalls : (prev.toolCalls || [])
              };
            } else {
              streamState.delegations.push({ ...parsed });
            }
            syncLiveStreamDom(targetSessionId);
          } else if (currentEvent === 'tool.start' || currentEvent === 'tool.end') {
            const cid = parsed.callId || parsed.toolName;
            const idx = streamState.toolCalls.findIndex((t) => (t.callId || t.toolName) === cid);
            const nextTc = { ...parsed, status: currentEvent === 'tool.start' ? 'running' : (parsed.status || 'completed') };
            if (idx >= 0) streamState.toolCalls[idx] = nextTc;
            else streamState.toolCalls.push(nextTc);
            if (currentEvent === 'tool.start') appendLiveBlock(streamState, 'tool.start', parsed);
            syncLiveStreamDom(targetSessionId);
            if (currentEvent === 'tool.end' && String(parsed.toolName || '').startsWith('ws_') && state.currentSessionId === targetSessionId) {
              refreshWorkspaceInspector();
            }
          } else if (currentEvent === 'approval.required') {
            const exists = streamState.approvals.some((a) => a.approvalId === parsed.approvalId);
            if (!exists) {
              streamState.approvals.push({ ...parsed, decidedLabel: '' });
              appendLiveBlock(streamState, 'approval.required', parsed);
              syncLiveStreamDom(targetSessionId);
            }
          } else if (currentEvent === 'delta') {
            if (parsed.type === 'reasoning') {
              streamState.reasoning += parsed.text || '';
            } else if (parsed.type === 'content') {
              streamState.content += parsed.text || '';
            }
            appendLiveBlock(streamState, 'delta', parsed);
            syncLiveStreamDom(targetSessionId);
          } else if (currentEvent === 'done') {
            if (parsed.aborted) {
              showToast('⏹ 已停止生成，已保存当前输出内容');
            }
          } else if (currentEvent === 'error') {
            const e = new Error(parsed.error || '生成异常');
            e.code = parsed.code || '';
            throw e;
          }
        }
      }
    }
  }

  async function sendChat({ regenerateFromNodeId = '', sessionIdOverride = '', contentOverride = undefined, parentIdOverride = undefined } = {}) {
    let targetSessionId = sessionIdOverride || state.currentSessionId;
    if (!targetSessionId) {
      await createNewSession();
      targetSessionId = state.currentSessionId;
    }
    if (state.activeStreams.has(targetSessionId)) {
      showToast('当前会话正在生成中，请稍候或先停止生成');
      return;
    }

    const inputEl = $('#chat-input');
    const isEditFork = contentOverride !== undefined;
    const content = regenerateFromNodeId ? '' : isEditFork ? String(contentOverride).trim() : (inputEl?.value || '').trim();
    const assets = regenerateFromNodeId || isEditFork ? [] : [...state.pendingAssets];

    if (!regenerateFromNodeId && !content && !assets.length) {
      showToast('请输入消息或添加图片/附件');
      return;
    }

    if (!regenerateFromNodeId && !isEditFork) {
      inputEl.value = '';
      state.pendingAssets = [];
      renderPendingAssets();
    }

    const fetchAbort = new AbortController();
    const streamState = {
      sessionId: targetSessionId,
      runId: '',
      agentName: 'AI 思考中...',
      pendingUserContent: content,
      pendingUserAssets: assets,
      regenerateFromNodeId,
      reasoning: '',
      content: '',
      blocks: [],
      toolCalls: [],
      delegations: [],
      approvals: [],
      openToolKeys: new Set(),
      openDelegationKeys: new Set(),
      closedThinkingKeys: new Set(),
      thinkingOpen: true,
      stopping: false,
      errorText: '',
      abortController: fetchAbort
    };
    state.activeStreams.set(targetSessionId, streamState);
    if (state.currentSessionId === targetSessionId) {
      state.userScrolledUp = false;
    }
    updateSendButtonState();
    renderSessionList();
    if (state.currentSessionId === targetSessionId) {
      renderMessages();
    }

    let createdUserNodeId = regenerateFromNodeId || '';
    let shouldAutoRetryAfterUnlock = false;

    try {
      const payload = {
        content,
        assets,
        parentId: parentIdOverride !== undefined ? parentIdOverride : undefined,
        regenerateFromNodeId: regenerateFromNodeId || undefined,
        agentId: $('#chat-agent-select')?.value || 'default',
        modelId: $('#chat-model-select')?.value || '',
        enableThinking: !!$('#chat-thinking-toggle')?.checked
      };

      const resp = await fetch(`/api/ai/sessions/${encodeURIComponent(targetSessionId)}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: fetchAbort.signal
      });

      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        throw new Error(errData.error || `请求失败 (${resp.status})`);
      }

      await consumeRunSseStream(resp, targetSessionId, streamState, (metaParsed) => {
        if (metaParsed.userNode?.id) createdUserNodeId = metaParsed.userNode.id;
      });

      state.activeStreams.delete(targetSessionId);
      await loadSessions(false);
      if (state.currentSessionId === targetSessionId) {
        await selectSession(targetSessionId);
      }
      onRunsChanged?.();
    } catch (err) {
      if (err.name === 'AbortError') {
        showToast('⏹ 已停止生成');
        state.activeStreams.delete(targetSessionId);
        await loadSessions(false);
        if (state.currentSessionId === targetSessionId) {
          await selectSession(targetSessionId);
        }
        return;
      } else if (err.code === 'VAULT_LOCKED') {
        streamState.errorText = err.message;
        syncLiveStreamDom(targetSessionId);
        const unlocked = await onRequestVaultUnlock?.('当前所选模型受加密金库保护，请输入主密码解锁后将自动继续刚才的对话。');
        if (unlocked && createdUserNodeId) {
          shouldAutoRetryAfterUnlock = true;
        }
      } else {
        streamState.errorText = err.message;
        syncLiveStreamDom(targetSessionId);
        showToast(err.message);
      }
      state.activeStreams.delete(targetSessionId);
      if (!shouldAutoRetryAfterUnlock) {
        await loadSessions(false);
      }
    } finally {
      state.activeStreams.delete(targetSessionId);
      updateSendButtonState();
      renderSessionList();
      if (shouldAutoRetryAfterUnlock && createdUserNodeId) {
        sendChat({ regenerateFromNodeId: createdUserNodeId, sessionIdOverride: targetSessionId });
      }
    }
  }

  async function abortChat() {
    const stream = state.activeStreams.get(state.currentSessionId);
    if (!stream || stream.stopping) return;
    stream.stopping = true;
    if (stream.runId) {
      // 优先通知后端优雅中止，让后端将已生成的正文/思考/工具结果持久化落盘并返回 done 事件
      fetchJson(`/api/ai/runs/${encodeURIComponent(stream.runId)}/abort`, { method: 'POST' }).catch(() => {});
      setTimeout(() => {
        if (state.activeStreams.get(stream.sessionId) === stream) {
          stream.abortController?.abort();
        }
      }, 2000);
    } else {
      stream.abortController?.abort();
    }
  }

  function updateSendButtonState() {
    const isStreaming = state.activeStreams.has(state.currentSessionId);
    const sendBtn = $('#btn-chat-send');
    const stopBtn = $('#btn-chat-stop');
    if (sendBtn) sendBtn.classList.toggle('hidden', isStreaming);
    if (stopBtn) stopBtn.classList.toggle('hidden', !isStreaming);
  }

  /* ==================== 附件上传与剪贴板粘贴 ==================== */
  async function uploadFiles(fileList) {
    for (const file of Array.from(fileList || [])) {
      try {
        const dataUrl = await fileToDataUrl(file);
        const res = await fetchJson('/api/ai/media/upload', {
          method: 'POST',
          body: JSON.stringify({
            dataUrl,
            filename: file.name || `paste-${Date.now()}.png`,
            mimeType: file.type || 'application/octet-stream'
          })
        });
        state.pendingAssets.push(res.asset);
        renderPendingAssets();
      } catch (err) {
        showToast(`上传失败: ${err.message}`);
      }
    }
  }

  function renderPendingAssets() {
    const bar = $('#chat-pending-assets');
    if (!bar) return;
    if (!state.pendingAssets.length) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }
    bar.classList.remove('hidden');
    bar.innerHTML = state.pendingAssets
      .map(
        (a, i) => `
        <div class="pending-asset-chip">
          ${String(a.mimeType || '').startsWith('image/') ? `<img src="${escapeHtml(a.url)}" />` : '<span>📎</span>'}
          <span class="truncate" style="max-width:120px;">${escapeHtml(a.filename)}</span>
          <button type="button" data-rm-pending="${i}">✕</button>
        </div>`
      )
      .join('');
  }

  /* ==================== 语音输入 (STT) 与朗读 (TTS) ==================== */
  async function toggleVoiceRecord() {
    const btn = $('#btn-chat-stt');
    if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
      state.mediaRecorder.stop();
      if (btn) btn.textContent = '🎙 语音';
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const rec = new MediaRecorder(stream);
      state.recordingChunks = [];
      rec.ondataavailable = (e) => { if (e.data.size > 0) state.recordingChunks.push(e.data); };
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(state.recordingChunks, { type: 'audio/webm' });
        showToast('正在调用 STT 槽位转写语音...');
        try {
          const dataUrl = await fileToDataUrl(blob);
          const res = await fetchJson('/api/ai/media/stt', {
            method: 'POST',
            body: JSON.stringify({ dataUrl, filename: 'voice.webm', mimeType: 'audio/webm' })
          });
          const input = $('#chat-input');
          if (input && res.text) {
            input.value = (input.value ? input.value + ' ' : '') + res.text;
            input.focus();
            showToast('语音转写完成');
          }
        } catch (err) {
          showToast(`语音转写失败: ${err.message}`);
        }
      };
      state.mediaRecorder = rec;
      rec.start();
      if (btn) btn.textContent = '⏹ 停止录音';
      showToast('正在录音，再次点击结束并转写');
    } catch (err) {
      showToast(`无法开启麦克风: ${err.message}`);
    }
  }

  function updateTtsBarUi() {
    const bar = $('#chat-tts-bar');
    const stEl = $('#chat-tts-status');
    const pauseBtn = $('#btn-tts-pause');
    if (!bar) return;
    const audio = state.ttsAudio;
    if (!audio) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    if (audio.paused) {
      if (stEl) stEl.textContent = '朗读已暂停';
      if (pauseBtn) pauseBtn.textContent = '▶ 继续';
    } else {
      if (stEl) stEl.textContent = '正在朗读回复...';
      if (pauseBtn) pauseBtn.textContent = '⏸ 暂停';
    }
  }

  function stopTtsPlayback() {
    if (state.ttsAudio) {
      try {
        state.ttsAudio.pause();
        state.ttsAudio.currentTime = 0;
      } catch (_) {}
      state.ttsAudio = null;
      state.ttsMsgId = '';
    }
    updateTtsBarUi();
  }

  function toggleTtsPause() {
    if (!state.ttsAudio) return;
    if (state.ttsAudio.paused) {
      state.ttsAudio.play().catch(() => {});
    } else {
      state.ttsAudio.pause();
    }
    updateTtsBarUi();
  }

  async function speakMessage(text, msgId = '') {
    if (!text) return;
    // 若点击的是当前正在朗读的消息，直接切换暂停/继续
    if (state.ttsAudio && msgId && state.ttsMsgId === msgId) {
      toggleTtsPause();
      return;
    }
    stopTtsPlayback();
    showToast('正在调用 TTS 槽位合成语音...');
    try {
      const res = await fetchJson('/api/ai/media/tts', {
        method: 'POST',
        body: JSON.stringify({ text: text.slice(0, 1500) })
      });
      if (res.asset?.url) {
        const audio = new Audio(res.asset.url);
        state.ttsAudio = audio;
        state.ttsMsgId = msgId;
        audio.addEventListener('ended', () => stopTtsPlayback());
        audio.addEventListener('pause', () => updateTtsBarUi());
        audio.addEventListener('play', () => updateTtsBarUi());
        audio.addEventListener('error', () => {
          showToast('音频播放失败');
          stopTtsPlayback();
        });
        await audio.play();
        updateTtsBarUi();
        showToast('开始播放合成语音（可在上方暂停或停止）');
      }
    } catch (err) {
      if (err.code === 'VAULT_LOCKED') {
        onRequestVaultUnlock?.('TTS 语音合成模型受加密金库保护，请先解锁一次金库。');
      } else {
        showToast(`TTS 失败: ${err.message}`);
      }
    }
  }

  /* ==================== 生图与异步生视频快捷面板 ==================== */
  async function submitImageGen() {
    const prompt = $('#img-gen-prompt')?.value?.trim();
    const size = $('#img-gen-size')?.value || '1024x1024';
    if (!prompt) return showToast('请输入生图提示词');

    const btn = $('#btn-run-img-gen');
    if (btn) { btn.disabled = true; btn.textContent = '生成中...'; }
    try {
      await fetchJson('/api/ai/media/image', {
        method: 'POST',
        body: JSON.stringify({ prompt, size, sessionId: state.currentSessionId })
      });
      $('#img-gen-prompt').value = '';
      $('#chat-img-drawer').classList.add('hidden');
      showToast('图片生成完成并已加入当前对话');
      await selectSession(state.currentSessionId);
      onRunsChanged?.();
    } catch (err) {
      showToast(`生图失败: ${err.message}`);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '开始生成'; }
    }
  }

  async function loadMediaJobs() {
    try {
      const data = await fetchJson('/api/ai/media/jobs?limit=15');
      state.mediaJobs = data.jobs || [];
      renderMediaJobs();
    } catch (_) {}
  }

  function renderMediaJobs() {
    const listEl = $('#video-jobs-list');
    if (!listEl) return;
    if (!state.mediaJobs.length) {
      listEl.innerHTML = '<div class="text-xs text-muted">暂无视频生成任务</div>';
      return;
    }
    listEl.innerHTML = state.mediaJobs
      .map((j) => {
        const videoHtml = j.resultAsset?.url
          ? `<video controls src="${escapeHtml(j.resultAsset.url)}" style="width:100%; max-height:220px; border-radius:8px; margin-top:6px;"></video>`
          : '';
        const pollBtn =
          j.status === 'processing' || j.status === 'pending'
            ? `<button type="button" class="btn btn-outline btn-xs" data-poll-job="${escapeHtml(j.jobId)}">刷新进度</button>`
            : '';
        const canRetryChat =
          j.status === 'failed' &&
          /404|endpoint_not_supported|not supported|not open/i.test(String(j.errorText || ''));
        const retryChatBtn = canRetryChat
          ? `<button type="button" class="btn btn-secondary btn-xs" data-retry-vid-chat="${escapeHtml(j.jobId)}">🔄 改用 Chat 模式重试</button>`
          : '';
        const modeTag = j.params?.mode === 'chat' ? '<span class="slot-key">Chat模式</span>' : '';
        return `
          <div class="slot-item">
            <div class="slot-item-head">
              <span class="truncate" style="font-weight:600; font-size:12px;">${escapeHtml(j.prompt)}</span>
              <div class="row" style="gap:6px; flex-shrink:0;">
                ${modeTag}
                <span class="slot-key">${escapeHtml(j.status)}</span>
                ${pollBtn}
                ${retryChatBtn}
              </div>
            </div>
            ${j.errorText ? `<div class="text-xs" style="color:${j.status === 'failed' ? 'var(--error)' : 'var(--muted)'}; word-break:break-all;">${escapeHtml(j.errorText)}</div>` : ''}
            ${videoHtml}
          </div>
        `;
      })
      .join('');
  }

  async function submitVideoGen(override = null) {
    const prompt = (override?.prompt ?? $('#vid-gen-prompt')?.value ?? '').trim();
    const aspectRatio = override?.aspectRatio || $('#vid-gen-ratio')?.value || '16:9';
    const mode = override?.mode || $('#vid-gen-mode')?.value || 'standard';
    if (!prompt) return showToast('请输入生视频提示词');

    const btn = $('#btn-run-vid-gen');
    if (btn) { btn.disabled = true; btn.textContent = mode === 'chat' ? 'Chat 生成中...' : '提交中...'; }
    try {
      const res = await fetchJson('/api/ai/media/video', {
        method: 'POST',
        body: JSON.stringify({ prompt, aspectRatio, mode, sessionId: state.currentSessionId })
      });
      await loadMediaJobs();

      const job = res.job || {};
      if (job.canFallbackChat && mode !== 'chat') {
        const useChat = confirm(
          `⚠️ 上游暂不支持标准 /videos/generations 异步端点（404）。\n\n该中转站可能将视频模型包装在 /chat/completions 对话接口中。\n是否立即改用「Chat 模式」重新请求生成？`
        );
        if (useChat) {
          if ($('#vid-gen-mode')) $('#vid-gen-mode').value = 'chat';
          return await submitVideoGen({ prompt, aspectRatio, mode: 'chat' });
        }
        showToast('已取消回退，你也可随时在下方任务卡片点击「改用 Chat 模式重试」', 4000);
        return;
      }

      if (!override) $('#vid-gen-prompt').value = '';
      showToast(job.status === 'completed' ? '🎬 视频生成完成！' : (job.status === 'failed' ? '视频生成失败，请查看下方错误详情' : '视频生成任务已提交'));
    } catch (err) {
      if (err.code === 'VAULT_LOCKED') {
        onRequestVaultUnlock?.('视频生成模型受加密金库保护，请先解锁一次金库。');
      } else {
        showToast(`提交失败: ${err.message}`);
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '提交任务'; }
    }
  }

  /* ==================== "/" 提示词 & "@" 协同助手快捷弹窗 + 可视化填空弹窗 ==================== */
  const PROMPT_VAR_LABELS = {
    text: '原文内容',
    code: '代码片段',
    lang: '语言 / 背景',
    tone: '语气风格（如：专业简洁、通俗友好）',
    goal: '你想达成的目标',
    constraints: '限制条件 / 时间要求',
    topic: '主题'
  };

  let activeFillPrompt = null;

  function renderPromptPopupItems(list) {
    const popup = $('#chat-slash-popup');
    if (!popup) return;
    if (!list.length) {
      popup.classList.add('hidden');
      return;
    }
    popup.classList.remove('hidden');
    popup.innerHTML = list
      .map((p) => {
        const varCount = Array.isArray(p.variables) ? p.variables.length : 0;
        return `
        <div class="slash-item" data-slash-prompt="${escapeHtml(p.id)}">
          <div class="row" style="gap:6px; align-items:center;">
            <strong>${escapeHtml(p.title)}</strong>
            ${p.slashCommand ? `<span class="prompt-slash-pill mono">/${escapeHtml(p.slashCommand)}</span>` : ''}
            ${varCount ? `<span class="prompt-fill-badge">需填 ${varCount} 项</span>` : ''}
          </div>
          <div class="text-xs text-muted truncate">${escapeHtml(p.description || p.content)}</div>
        </div>`;
      })
      .join('');
  }

  function toggleChatPromptsPopup() {
    const popup = $('#chat-slash-popup');
    if (!popup) return;
    const isShowingPrompts = !popup.classList.contains('hidden') && popup.dataset.mode === 'prompts-btn';
    if (isShowingPrompts) {
      popup.classList.add('hidden');
      popup.dataset.mode = '';
      return;
    }
    const list = getPrompts().slice(0, 12);
    if (!list.length) {
      showToast('暂无提示词，可前往顶部「提示词」页面新建');
      return;
    }
    popup.dataset.mode = 'prompts-btn';
    renderPromptPopupItems(list);
  }

  function renderLocalPromptPreview(content, values) {
    return String(content || '').replace(/\{\{\s*([\u4e00-\u9fa5a-zA-Z0-9_.-]+)\s*\}\}/g, (match, key) => {
      const val = values[key];
      return val !== undefined && String(val).trim() !== '' ? String(val) : match;
    });
  }

  function collectFillModalValues() {
    const values = {};
    $$('#prompt-fill-fields [data-fill-var]').forEach((el) => {
      const k = el.dataset.fillVar;
      if (k && el.value.trim()) values[k] = el.value;
    });
    return values;
  }

  function updateFillModalPreview() {
    if (!activeFillPrompt) return;
    const pre = $('#prompt-fill-preview');
    if (!pre) return;
    pre.textContent = renderLocalPromptPreview(activeFillPrompt.content, collectFillModalValues());
  }

  function closePromptFillModal() {
    activeFillPrompt = null;
    $('#ai-prompt-fill-modal')?.classList.add('hidden');
  }

  async function finalizePromptFill(sendImmediately = false) {
    if (!activeFillPrompt) return;
    const prompt = activeFillPrompt;
    const targetVal = $('#prompt-fill-target-session')?.value || '__new__';
    const values = collectFillModalValues();
    let finalText = renderLocalPromptPreview(prompt.content, values);
    if (Object.keys(values).length > 0) {
      try {
        const res = await fetchJson(`/api/ai/prompts/${encodeURIComponent(prompt.id)}/render`, {
          method: 'POST',
          body: JSON.stringify({ variables: values })
        });
        if (res?.rendered) finalText = res.rendered;
      } catch (_) {}
    }
    closePromptFillModal();
    onSwitchToChat?.();

    let targetSessionId = state.currentSessionId;
    if (targetVal === '__new__') {
      const created = await createNewSession('', prompt.title || '新对话');
      targetSessionId = created?.id || state.currentSessionId;
    } else if (targetVal && targetVal !== state.currentSessionId) {
      await selectSession(targetVal);
      targetSessionId = targetVal;
    }

    if (sendImmediately) {
      await sendChat({ contentOverride: finalText, sessionIdOverride: targetSessionId });
    } else {
      const input = $('#chat-input');
      if (input) {
        input.value = finalText;
        input.focus();
      }
      showToast(targetVal === '__new__' ? '已新建对话并填入提示词，按回车发送' : '已填入对话输入框，可直接修改或按回车发送');
    }
  }

  function populateFillTargetSessionSelect(defaultToNew = false) {
    const sel = $('#prompt-fill-target-session');
    if (!sel) return;
    const sessions = Array.isArray(state.sessions) ? state.sessions : [];
    const curId = state.currentSessionId || '';
    const curSess = sessions.find((s) => s.id === curId);
    const otherSessions = sessions.filter((s) => s.id !== curId).slice(0, 20);

    const opts = [
      `<option value="__new__">✨ 新建独立对话（推荐，不干扰旧话题）</option>`
    ];
    if (curSess) {
      opts.push(
        `<option value="${escapeHtml(curSess.id)}">💬 当前对话：${escapeHtml(curSess.title || '新对话')}（${curSess.messageCount || 0} 条）</option>`
      );
    }
    for (const s of otherSessions) {
      opts.push(
        `<option value="${escapeHtml(s.id)}">现有会话：${escapeHtml(s.title || '新对话')}（${s.messageCount || 0} 条）</option>`
      );
    }
    sel.innerHTML = opts.join('');
    sel.value = defaultToNew || !curSess ? '__new__' : curSess.id;
  }

  function openPromptFillModal(prompt, { source = 'chat-input' } = {}) {
    activeFillPrompt = prompt;
    const modal = $('#ai-prompt-fill-modal');
    const fieldsEl = $('#prompt-fill-fields');
    const previewDetails = $('#prompt-fill-preview-details');
    if (!modal || !fieldsEl) return;

    const vars = Array.isArray(prompt.variables) ? prompt.variables : [];
    const hasVars = vars.length > 0;

    $('#prompt-fill-title').textContent = `✨ ${prompt.title || '使用提示词'}`;
    $('#prompt-fill-desc').textContent = hasVars
      ? (prompt.description ? `${prompt.description}（按 Ctrl+Enter 可直接发送）` : '选择目标对话并填写下方内容（Ctrl+Enter 直接发送）。')
      : '请选择要新建对话或发送到现有会话，确认后可直接发送或先填入输入框微调。';

    populateFillTargetSessionSelect(source === 'prompts-page');

    if (hasVars) {
      fieldsEl.classList.remove('hidden');
      fieldsEl.innerHTML = vars
        .map((v, idx) => {
          const friendly = PROMPT_VAR_LABELS[v] || v;
          const isLong = /^(text|code|content|原文|内容|代码)/i.test(v);
          const rows = isLong ? 4 : 2;
          const labelHtml = friendly !== v ? `${escapeHtml(friendly)} <span class="text-muted mono" style="font-weight:400;">(${escapeHtml(v)})</span>` : escapeHtml(v);
          return `
            <div class="prompt-fill-field">
              <label class="text-xs fw-600" for="pfill-input-${idx}">${labelHtml}</label>
              <textarea id="pfill-input-${idx}" data-fill-var="${escapeHtml(v)}" rows="${rows}" placeholder="请输入${escapeHtml(friendly)}..."></textarea>
            </div>`;
        })
        .join('');
      if (previewDetails) previewDetails.open = false;
    } else {
      fieldsEl.innerHTML = '';
      fieldsEl.classList.add('hidden');
      if (previewDetails) previewDetails.open = true;
    }

    updateFillModalPreview();
    modal.classList.remove('hidden');
    if (hasVars) {
      setTimeout(() => fieldsEl.querySelector('textarea')?.focus(), 30);
    }
  }

  function updateSlashPopup() {
    const input = $('#chat-input');
    const popup = $('#chat-slash-popup');
    if (!input || !popup) return;
    popup.dataset.mode = '';
    const val = input.value;

    // 1. 支持在光标处输入 @ 呼出可协作子助手列表
    const caret = typeof input.selectionStart === 'number' ? input.selectionStart : val.length;
    const beforeCaret = val.slice(0, caret);
    const atMatch = beforeCaret.match(/(?:^|\s)@([^\s@]{0,24})$/);
    if (atMatch) {
      const q = (atMatch[1] || '').trim().toLowerCase();
      const curAgentId = $('#chat-agent-select')?.value || 'default';
      const agents = (typeof getAgents === 'function' ? getAgents() : [])
        .filter((a) => a.id !== curAgentId)
        .filter((a) => !q || (a.name || '').toLowerCase().includes(q) || (a.id || '').toLowerCase().includes(q) || (a.description || '').toLowerCase().includes(q))
        .slice(0, 8);
      if (!agents.length) {
        popup.classList.add('hidden');
        return;
      }
      popup.classList.remove('hidden');
      popup.innerHTML = agents
        .map(
          (a) => `
          <div class="slash-item" data-mention-agent-id="${escapeHtml(a.id)}" data-mention-agent-name="${escapeHtml(a.name)}">
            <div class="row" style="gap:6px;">
              <strong>${escapeHtml(a.avatar || '🤖')} ${escapeHtml(a.name)}</strong>
              <span class="prompt-slash-pill mono">@${escapeHtml(a.id)}</span>
            </div>
            <div class="text-xs text-muted truncate">${escapeHtml(a.description || '专业子助手协同')}</div>
          </div>`
        )
        .join('');
      return;
    }

    // 2. 输入开头 "/" 呼出提示词模板
    if (!val.startsWith('/') || val.includes('\n')) {
      popup.classList.add('hidden');
      return;
    }
    const q = val.slice(1).trim().toLowerCase();
    const list = getPrompts().filter((p) =>
      !q ||
      (p.slashCommand || '').toLowerCase().includes(q) ||
      (p.title || '').toLowerCase().includes(q)
    ).slice(0, 8);

    renderPromptPopupItems(list);
  }

  async function applyPromptToInput(prompt, { source = 'chat-input' } = {}) {
    $('#chat-slash-popup')?.classList.add('hidden');
    const hasVars = Array.isArray(prompt.variables) && prompt.variables.length > 0;
    // 从提示词页面点「使用」时始终弹出目标选择（默认新建独立对话，避免误发到无关旧会话）；
    // 在对话页内部通过 / 或按钮呼出且无变量时，直接填入当前输入框
    if (hasVars || source === 'prompts-page') {
      openPromptFillModal(prompt, { source });
      return;
    }
    const input = $('#chat-input');
    if (input) {
      input.value = prompt.content || '';
      input.focus();
    }
    onSwitchToChat?.();
    showToast('已填入提示词，按回车发送或继续补充');
  }

  /* ==================== 事件绑定 ==================== */
  function bindEvents() {
    $('#btn-new-session')?.addEventListener('click', () => createNewSession());
    $('#session-search')?.addEventListener('input', () => loadSessions(false));

    // 智能吸底：用户向上滚动查看历史内容时暂停自动吸底，滚回底部时自动恢复
    $('#chat-messages')?.addEventListener('scroll', (e) => {
      const box = e.currentTarget;
      state.userScrolledUp = box.scrollHeight - box.scrollTop - box.clientHeight > 64;
    });

    // 实时记忆流式回复中用户展开/折叠的工具卡片与思考过程状态
    $('#chat-messages')?.addEventListener(
      'toggle',
      (e) => {
        const el = e.target;
        if (!el || el.tagName !== 'DETAILS') return;
        const stream = state.activeStreams.get(state.currentSessionId);
        if (!stream) return;
        if (el.dataset.liveThinking) {
          stream.thinkingOpen = el.open;
        } else if (el.dataset.liveToolKey) {
          if (!(stream.openToolKeys instanceof Set)) stream.openToolKeys = new Set();
          if (el.open) stream.openToolKeys.add(el.dataset.liveToolKey);
          else stream.openToolKeys.delete(el.dataset.liveToolKey);
        }
      },
      true
    );

    $('#session-list')?.addEventListener('click', async (e) => {
      const delBtn = e.target.closest('[data-del-session]');
      if (delBtn) {
        e.stopPropagation();
        const id = delBtn.dataset.delSession;
        if (!confirm('确定删除该会话及所有分支历史吗？')) return;
        await fetchJson(`/api/ai/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (state.currentSessionId === id) {
          state.currentSessionId = '';
          state.currentDetail = null;
        }
        await loadSessions(true);
        return;
      }
      const item = e.target.closest('.session-item');
      if (item) {
        await selectSession(item.dataset.id);
        onSwitchToChat?.();
      }
    });

    $('#chat-agent-select')?.addEventListener('change', async (e) => {
      if (!state.currentSessionId) return;
      await fetchJson(`/api/ai/sessions/${encodeURIComponent(state.currentSessionId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ agentId: e.target.value })
      });
      showToast('已切换当前会话小助手与灵魂');
    });

    $('#chat-model-select')?.addEventListener('change', async (e) => {
      if (!state.currentSessionId) return;
      await fetchJson(`/api/ai/sessions/${encodeURIComponent(state.currentSessionId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ modelId: e.target.value })
      });
      showToast('已更新当前会话对话模型');
    });

    $('#btn-chat-workspace')?.addEventListener('click', openWorkspacePickerModal);
    $('#btn-ws-cancel')?.addEventListener('click', closeWorkspacePickerModal);
    $('#btn-ws-unbind')?.addEventListener('click', () => applyWorkspaceBinding(''));
    $('#btn-ws-confirm')?.addEventListener('click', () => {
      const val = $('#ws-selected-input')?.value?.trim() || '';
      applyWorkspaceBinding(val);
    });
    $('#btn-ws-browse-root')?.addEventListener('click', () => loadWsBrowseDir(''));
    $('#btn-ws-browse-up')?.addEventListener('click', () => loadWsBrowseDir(wsBrowseParent));
    $('#btn-ws-mkdir')?.addEventListener('click', async () => {
      if (!wsBrowseCurrent) {
        return showToast('请先双击进入某个盘符或目录，再新建文件夹');
      }
      const name = window.prompt(`在 ${wsBrowseCurrent} 下新建文件夹，请输入名称：`, '');
      if (!name || !name.trim()) return;
      try {
        const res = await fetchJson('/api/ai/workspace/mkdir', {
          method: 'POST',
          body: JSON.stringify({ parentDir: wsBrowseCurrent, name: name.trim() })
        });
        showToast(`已新建文件夹：${res.name}`);
        await loadWsBrowseDir(wsBrowseCurrent);
      } catch (err) {
        showToast(`新建失败: ${err.message}`);
      }
    });
    $('#ws-browse-list')?.addEventListener('click', async (e) => {
      const renBtn = e.target.closest('button[data-ws-rename-dir]');
      if (renBtn) {
        e.stopPropagation();
        const targetDir = renBtn.dataset.wsRenameDir;
        const oldName = renBtn.dataset.wsRenameOld || '';
        const newName = window.prompt(`重命名文件夹「${oldName}」为：`, oldName);
        if (!newName || !newName.trim() || newName.trim() === oldName) return;
        try {
          await fetchJson('/api/ai/workspace/rename', {
            method: 'POST',
            body: JSON.stringify({ targetDir, newName: newName.trim() })
          });
          showToast(`已重命名为：${newName.trim()}`);
          await loadWsBrowseDir(wsBrowseCurrent);
        } catch (err) {
          showToast(`重命名失败: ${err.message}`);
        }
        return;
      }
      const row = e.target.closest('[data-ws-open-dir]');
      if (row) loadWsBrowseDir(row.dataset.wsOpenDir);
    });
    $('#btn-ws-native-pick')?.addEventListener('click', async () => {
      const btn = $('#btn-ws-native-pick');
      if (btn) { btn.disabled = true; btn.textContent = '等待选择中...'; }
      try {
        const res = await fetchJson('/api/ai/workspace/pick', { method: 'POST' });
        if (!res.cancelled && res.path) {
          $('#ws-selected-input').value = res.path;
          await loadWsBrowseDir(res.path);
          showToast('已选中目录，点击「确认绑定此目录」生效');
        }
      } catch (err) {
        showToast(err.message);
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = '🖥 系统选择框'; }
      }
    });

    $('#btn-refresh-ws')?.addEventListener('click', () => {
      refreshWorkspaceInspector();
      showToast('工作区与快照已刷新');
    });

    $('#inspector-snapshots-list')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-restore-snap]');
      if (!btn) return;
      if (!confirm('确定将此文件回滚到修改前的快照状态吗？')) return;
      try {
        const res = await fetchJson(`/api/ai/snapshots/${encodeURIComponent(btn.dataset.restoreSnap)}/restore`, {
          method: 'POST'
        });
        showToast(`↩ 已回滚：${res.relPath}`);
        await refreshWorkspaceInspector();
      } catch (err) {
        showToast(`回滚失败: ${err.message}`);
      }
    });

    $('#btn-chat-export')?.addEventListener('click', () => {
      if (!state.currentSessionId) return;
      window.open(`/api/ai/sessions/${encodeURIComponent(state.currentSessionId)}/export`, '_blank');
    });

    $('#btn-chat-send')?.addEventListener('click', () => sendChat());
    $('#btn-chat-stop')?.addEventListener('click', abortChat);

    $('#chat-input')?.addEventListener('input', updateSlashPopup);
    $('#chat-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendChat();
      }
    });
    $('#chat-input')?.addEventListener('paste', (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const files = [];
      for (const it of items) {
        if (it.kind === 'file') {
          const f = it.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length) {
        e.preventDefault();
        uploadFiles(files);
      }
    });

    $('#chat-file-input')?.addEventListener('change', (e) => {
      if (e.target.files?.length) uploadFiles(e.target.files);
      e.target.value = '';
    });

    $('#chat-pending-assets')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-rm-pending]');
      if (!btn) return;
      state.pendingAssets.splice(Number(btn.dataset.rmPending), 1);
      renderPendingAssets();
    });

    $('#chat-slash-popup')?.addEventListener('click', (e) => {
      const mentionRow = e.target.closest('[data-mention-agent-id]');
      if (mentionRow) {
        const agentName = mentionRow.dataset.mentionAgentName || mentionRow.dataset.mentionAgentId || '';
        const input = $('#chat-input');
        if (input && agentName) {
          const val = input.value;
          const caret = typeof input.selectionStart === 'number' ? input.selectionStart : val.length;
          const before = val.slice(0, caret).replace(/@([^\s@]{0,24})$/, `@${agentName} `);
          const after = val.slice(caret);
          input.value = before + after;
          input.focus();
          input.setSelectionRange(before.length, before.length);
        }
        $('#chat-slash-popup')?.classList.add('hidden');
        return;
      }
      const row = e.target.closest('[data-slash-prompt]');
      if (!row) return;
      const p = getPrompts().find((x) => x.id === row.dataset.slashPrompt);
      if (p) applyPromptToInput(p);
    });

    $('#btn-chat-stt')?.addEventListener('click', toggleVoiceRecord);
    $('#btn-chat-prompts')?.addEventListener('click', toggleChatPromptsPopup);
    $('#btn-prompt-fill-close')?.addEventListener('click', closePromptFillModal);
    $('#btn-prompt-fill-insert')?.addEventListener('click', () => finalizePromptFill(false));
    $('#btn-prompt-fill-send')?.addEventListener('click', () => finalizePromptFill(true));
    $('#prompt-fill-fields')?.addEventListener('input', updateFillModalPreview);
    $('#prompt-fill-fields')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        finalizePromptFill(true);
      }
    });
    $('#ai-prompt-fill-modal')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closePromptFillModal();
    });
    $('#btn-tts-pause')?.addEventListener('click', toggleTtsPause);
    $('#btn-tts-stop')?.addEventListener('click', () => {
      stopTtsPlayback();
      showToast('已停止朗读');
    });

    // 生图 / 生视频抽屉切换
    $('#btn-toggle-img-drawer')?.addEventListener('click', () => {
      $('#chat-vid-drawer')?.classList.add('hidden');
      $('#chat-img-drawer')?.classList.toggle('hidden');
    });
    $('#btn-toggle-vid-drawer')?.addEventListener('click', () => {
      $('#chat-img-drawer')?.classList.add('hidden');
      const el = $('#chat-vid-drawer');
      el?.classList.toggle('hidden');
      if (!el?.classList.contains('hidden')) loadMediaJobs();
    });
    $('#btn-run-img-gen')?.addEventListener('click', () => submitImageGen());
    $('#btn-run-vid-gen')?.addEventListener('click', () => submitVideoGen());
    $('#video-jobs-list')?.addEventListener('click', async (e) => {
      const retryBtn = e.target.closest('[data-retry-vid-chat]');
      if (retryBtn) {
        const job = state.mediaJobs.find((j) => j.jobId === retryBtn.dataset.retryVidChat);
        if (job) {
          if ($('#vid-gen-mode')) $('#vid-gen-mode').value = 'chat';
          await submitVideoGen({
            prompt: job.prompt,
            aspectRatio: job.params?.aspectRatio || '16:9',
            mode: 'chat'
          });
        }
        return;
      }
      const btn = e.target.closest('[data-poll-job]');
      if (!btn) return;
      try {
        await fetchJson(`/api/ai/media/jobs/${encodeURIComponent(btn.dataset.pollJob)}/poll`, { method: 'POST' });
        await loadMediaJobs();
      } catch (err) {
        showToast(err.message);
      }
    });

    // 消息区事件代理（人工审批决策、复制代码、复制消息、朗读、分支切换、重新生成）
    $('#chat-messages')?.addEventListener('click', async (e) => {
      const aprBtn = e.target.closest('button[data-apr-dec]');
      if (aprBtn) {
        const aprId = aprBtn.dataset.aprId;
        const dec = aprBtn.dataset.aprDec;
        const card = aprBtn.closest('.approval-card');
        try {
          await fetchJson(`/api/ai/approvals/${encodeURIComponent(aprId)}/decision`, {
            method: 'POST',
            body: JSON.stringify({ decision: dec })
          });
          if (card) {
            card.classList.add('is-decided');
            const actWrap = card.querySelector('[data-apr-actions]');
            const label = dec === 'approve' ? '✅ 已允许执行' : dec === 'trust_session' ? '⚡ 已批准并信任本会话写入' : '❌ 已拒绝执行';
            if (actWrap) actWrap.innerHTML = `<span class="text-xs fw-600">${label}</span>`;
            const st = state.activeStreams.get(state.currentSessionId);
            const ap = st?.approvals?.find((x) => x.approvalId === aprId);
            if (ap) ap.decidedLabel = label;
          }
          if (dec === 'trust_session' && state.currentDetail?.meta) {
            state.currentDetail.meta.trustWriteInSession = true;
            syncWorkspaceUi();
          }
        } catch (err) {
          showToast(err.message);
        }
        return;
      }
      const copyCodeBtn = e.target.closest('.btn-copy-code');
      if (copyCodeBtn) {
        await navigator.clipboard.writeText(decodeURIComponent(copyCodeBtn.dataset.code || ''));
        showToast('代码已复制');
        return;
      }
      const copyMsgBtn = e.target.closest('[data-copy-msg]');
      if (copyMsgBtn) {
        const msg = state.currentDetail?.activePath?.find((m) => m.id === copyMsgBtn.dataset.copyMsg);
        if (msg) {
          await navigator.clipboard.writeText(msg.content || '');
          showToast('消息已复制');
        }
        return;
      }
      const ttsBtn = e.target.closest('[data-tts-msg]');
      if (ttsBtn) {
        const msg = state.currentDetail?.activePath?.find((m) => m.id === ttsBtn.dataset.ttsMsg);
        if (msg) speakMessage(msg.content, msg.id);
        return;
      }
      const branchBtn = e.target.closest('[data-branch-node]');
      if (branchBtn && state.currentSessionId) {
        const detail = await fetchJson(`/api/ai/sessions/${encodeURIComponent(state.currentSessionId)}/branch`, {
          method: 'POST',
          body: JSON.stringify({ targetNodeId: branchBtn.dataset.branchNode })
        });
        state.currentDetail = detail;
        renderMessages();
        return;
      }
      const editForkBtn = e.target.closest('[data-edit-fork]');
      if (editForkBtn) {
        const msgId = editForkBtn.dataset.editFork;
        const msg = state.currentDetail?.activePath?.find((m) => m.id === msgId);
        const article = editForkBtn.closest('article.chat-msg');
        const textBox = article?.querySelector('.msg-user-text');
        if (msg && textBox && !article.querySelector('.edit-fork-wrap')) {
          const wrap = document.createElement('div');
          wrap.className = 'edit-fork-wrap col';
          wrap.style.gap = '6px';
          wrap.style.marginTop = '6px';
          wrap.innerHTML = `
            <textarea class="edit-fork-textarea" rows="3" style="width:100%; font-size:13px;">${escapeHtml(msg.content || '')}</textarea>
            <div class="row" style="justify-content:flex-end; gap:6px;">
              <button type="button" class="btn btn-outline btn-xs" data-edit-fork-cancel="1">取消</button>
              <button type="button" class="btn btn-primary btn-xs" data-edit-fork-submit="${escapeHtml(msg.id)}" data-parent-id="${escapeHtml(msg.parentId || '')}">🚀 发送并创建新分支</button>
            </div>
          `;
          textBox.classList.add('hidden');
          textBox.after(wrap);
          wrap.querySelector('textarea')?.focus();
        }
        return;
      }
      if (e.target.closest('[data-edit-fork-cancel]')) {
        renderMessages();
        return;
      }
      const editForkSubmit = e.target.closest('[data-edit-fork-submit]');
      if (editForkSubmit) {
        const wrap = editForkSubmit.closest('.edit-fork-wrap');
        const newText = (wrap?.querySelector('.edit-fork-textarea')?.value || '').trim();
        if (!newText) return showToast('修改后的消息不能为空');
        const parentId = editForkSubmit.dataset.parentId ?? '';
        await sendChat({ contentOverride: newText, parentIdOverride: parentId });
        return;
      }
      const forkSessionBtn = e.target.closest('[data-fork-session]');
      if (forkSessionBtn && state.currentSessionId) {
        try {
          const res = await fetchJson(`/api/ai/sessions/${encodeURIComponent(state.currentSessionId)}/fork`, {
            method: 'POST',
            body: JSON.stringify({ nodeId: forkSessionBtn.dataset.forkSession })
          });
          if (res.session?.id) {
            await loadSessions(false);
            await selectSession(res.session.id);
            showToast(`🌿 已从此处创建新分支会话：${res.session.title}`);
            $('#chat-input')?.focus();
          }
        } catch (err) {
          showToast(`创建分支会话失败：${err.message}`);
        }
        return;
      }
      const quickReplyBtn = e.target.closest('[data-quick-reply]');
      if (quickReplyBtn) {
        const promptText = (quickReplyBtn.dataset.quickReply || '').trim();
        if (promptText) {
          sendChat({ contentOverride: promptText });
        }
        return;
      }
      const delMsgBtn = e.target.closest('[data-del-msg]');
      if (delMsgBtn && state.currentSessionId) {
        if (state.activeStreams.has(state.currentSessionId)) {
          showToast('当前会话正在生成中，请先停止生成再删除消息');
          return;
        }
        const msgId = delMsgBtn.dataset.delMsg;
        const path = state.currentDetail?.activePath || [];
        const idx = path.findIndex((m) => m.id === msgId);
        const followCount = idx >= 0 ? path.length - 1 - idx : 0;
        const confirmText = followCount > 0
          ? `确定删除此消息及其后的 ${followCount} 条后续内容吗？（删除后不可恢复）`
          : '确定删除这条消息吗？（删除后不可恢复）';
        if (!confirm(confirmText)) return;
        try {
          const res = await fetchJson(`/api/ai/sessions/${encodeURIComponent(state.currentSessionId)}/messages/${encodeURIComponent(msgId)}`, {
            method: 'DELETE'
          });
          state.currentDetail = {
            meta: res.meta,
            activeLeafId: res.activeLeafId,
            activePath: res.activePath || [],
            totalNodes: res.totalNodes || 0
          };
          renderMessages();
          await loadSessions(false);
          showToast(`🗑 已删除 ${res.deletedCount || 1} 条消息`);
        } catch (err) {
          showToast(`删除失败：${err.message}`);
        }
        return;
      }
      const regenBtn = e.target.closest('[data-regen-user]');
      if (regenBtn) {
        sendChat({ regenerateFromNodeId: regenBtn.dataset.regenUser });
      }
    });
  }

  bindEvents();

  return {
    loadSessions,
    createNewSession,
    selectSession,
    sendChat,
    getCurrentMessages: () => state.currentDetail?.activePath || [],
    syncChatAgentSelect,
    syncChatModelSelect,
    applyPromptToInput,
    loadMediaJobs
  };
}
