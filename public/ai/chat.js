/**
 * OmniDesk 2.0 多模态对话工作台模块
 * - JSONL 分支会话管理（新建/切换/重命名/删除/导出 Markdown/分支切换/重新生成）
 * - SSE 流式输出（支持思考过程折叠、实时取消生成）
 * - 多模态全链路：图片上传 & Ctrl+V 粘贴、TTS 朗读、STT 麦克风语音输入、生图弹窗、异步生视频任务面板
 * - 输入框 "/" 快捷提示词弹出与变量渲染
 */

import { $, $$, escapeHtml, fetchJson, showToast, fileToDataUrl } from './api.js';
import { renderMarkdown } from './markdown.js';

export function createChatModule({ getModels, getPrompts, getAgents, onSwitchToChat, onRunsChanged, onRequestVaultUnlock }) {
  const state = {
    sessions: [],
    currentSessionId: '',
    currentDetail: null,
    pendingAssets: [], // 待随本轮消息发送的 AssetRef 列表
    streaming: false,
    activeRunId: '',
    activeFetchAbort: null,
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
        return `
          <div class="session-item" data-id="${escapeHtml(s.id)}" data-active="${active}">
            <div class="session-item-title truncate" title="${escapeHtml(s.title)}">${escapeHtml(s.title || '新对话')}</div>
            <div class="session-item-meta">
              <span>${s.messageCount || 0} 条</span>
              <button type="button" class="session-del-btn" data-del-session="${escapeHtml(s.id)}" title="删除会话">✕</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  async function createNewSession(agentId = '') {
    const chosenAgentId = agentId || $('#chat-agent-select')?.value || 'default';
    const res = await fetchJson('/api/ai/sessions', {
      method: 'POST',
      body: JSON.stringify({ title: '新对话', agentId: chosenAgentId })
    });
    await loadSessions(false);
    await selectSession(res.session.id);
    onSwitchToChat?.();
  }

  async function selectSession(sessionId) {
    state.currentSessionId = sessionId;
    renderSessionList();
    const detail = await fetchJson(`/api/ai/sessions/${encodeURIComponent(sessionId)}`);
    state.currentDetail = detail;
    $('#chat-session-title').textContent = detail.meta?.title || '新对话';
    syncChatAgentSelect();
    syncChatModelSelect();
    syncWorkspaceUi();
    renderMessages();
    refreshWorkspaceInspector();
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

  function renderMessages() {
    const box = $('#chat-messages');
    if (!box) return;
    const path = state.currentDetail?.activePath || [];

    if (!path.length) {
      box.innerHTML = `
        <div class="chat-empty-state">
          <div style="font-size:28px; margin-bottom:8px;">✨</div>
          <div style="font-weight:700; font-size:16px; margin-bottom:6px;">开始一段多模态对话</div>
          <div class="text-xs text-muted" style="max-width:460px; line-height:1.7;">
            支持流式思考过程折叠、<code>Ctrl+V</code> 直接粘贴图片读图、🎙 语音转文字、🔊 语音朗读、🎨 生图、🎬 异步生视频，以及输入 <code>/</code> 快捷呼出提示词模板。
          </div>
        </div>
      `;
      return;
    }

    box.innerHTML = path
      .map((m) => {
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

        const toolCalls = Array.isArray(m.meta?.toolCalls) ? m.meta.toolCalls : [];
        const toolsHtml = toolCalls.length
          ? `<div class="msg-tools-wrap">${toolCalls
              .map(
                (tc) => `
              <details class="msg-tool-card">
                <summary>🔧 工具调用：<code>${escapeHtml(tc.toolName)}</code> · ${tc.status === 'failed' ? '❌ 失败' : `✅ ${tc.durationMs || 0}ms`}</summary>
                <div class="text-xs text-muted" style="margin-top:4px;">参数：</div>
                <pre class="msg-tool-pre mono">${escapeHtml(JSON.stringify(tc.arguments || {}, null, 2))}</pre>
                <div class="text-xs text-muted" style="margin-top:4px;">结果：</div>
                <pre class="msg-tool-pre mono">${escapeHtml(tc.error || tc.resultPreview || '')}</pre>
              </details>`
              )
              .join('')}</div>`
          : '';

        const reasoningHtml = m.reasoning
          ? `<details class="msg-thinking"><summary>💭 思考过程（${m.reasoning.length} 字）</summary><div class="msg-thinking-body">${escapeHtml(m.reasoning)}</div></details>`
          : '';

        const contentHtml = isUser
          ? `<div class="msg-user-text">${escapeHtml(m.content)}</div>`
          : `<div class="msg-md">${renderMarkdown(m.content)}</div>`;

        const usageHtml = m.usage?.total_tokens
          ? `<span class="text-xs text-muted mono">Tokens: ${m.usage.total_tokens}</span>`
          : '';

        const actionsHtml = isUser
          ? `<button type="button" class="msg-act-btn" data-copy-msg="${escapeHtml(m.id)}">复制</button>
             <button type="button" class="msg-act-btn" data-regen-user="${escapeHtml(m.id)}" title="基于此消息重新生成新分支">🔄 重生成</button>`
          : `<button type="button" class="msg-act-btn" data-copy-msg="${escapeHtml(m.id)}">复制</button>
             <button type="button" class="msg-act-btn" data-tts-msg="${escapeHtml(m.id)}" title="调用 TTS 槽位朗读此回复">🔊 朗读</button>
             ${m.parentId ? `<button type="button" class="msg-act-btn" data-regen-user="${escapeHtml(m.parentId)}" title="创建新分支重新生成">🔄 换一个</button>` : ''}`;

        return `
          <article class="chat-msg ${isUser ? 'msg-user' : 'msg-assistant'}" data-msg-id="${escapeHtml(m.id)}">
            <div class="msg-head">
              <span class="msg-role">${escapeHtml(roleLabel)}</span>
              ${branchNav}
              ${usageHtml}
            </div>
            ${reasoningHtml}
            ${toolsHtml}
            ${contentHtml}
            ${renderAssetsHtml(m.assets)}
            <div class="msg-actions">${actionsHtml}</div>
          </article>
        `;
      })
      .join('');

    box.scrollTop = box.scrollHeight;
  }

  /* ==================== 流式发送与中止 ==================== */
  async function sendChat({ regenerateFromNodeId = '' } = {}) {
    if (state.streaming) return;
    if (!state.currentSessionId) {
      await createNewSession();
    }

    const inputEl = $('#chat-input');
    const content = regenerateFromNodeId ? '' : (inputEl?.value || '').trim();
    const assets = regenerateFromNodeId ? [] : [...state.pendingAssets];

    if (!regenerateFromNodeId && !content && !assets.length) {
      showToast('请输入消息或添加图片/附件');
      return;
    }

    if (!regenerateFromNodeId) {
      inputEl.value = '';
      state.pendingAssets = [];
      renderPendingAssets();
    }

    state.streaming = true;
    updateSendButtonState();

    const box = $('#chat-messages');
    // 乐观渲染用户气泡 + 流式助手占位气泡
    const emptyEl = box.querySelector('.chat-empty-state');
    if (emptyEl) emptyEl.remove();

    if (!regenerateFromNodeId) {
      const userBubble = document.createElement('article');
      userBubble.className = 'chat-msg msg-user';
      userBubble.innerHTML = `<div class="msg-head"><span class="msg-role">你</span></div><div class="msg-user-text">${escapeHtml(content)}</div>${renderAssetsHtml(assets)}`;
      box.appendChild(userBubble);
    }

    const streamBubble = document.createElement('article');
    streamBubble.className = 'chat-msg msg-assistant';
    streamBubble.innerHTML = `
      <div class="msg-head"><span class="msg-role" id="stream-model-name">AI 思考中...</span></div>
      <details class="msg-thinking hidden" open id="stream-thinking-wrap"><summary>💭 思考过程</summary><div class="msg-thinking-body" id="stream-thinking-body"></div></details>
      <div class="msg-tools-wrap hidden" id="stream-tools-wrap"></div>
      <div class="msg-md" id="stream-content-body"><span class="text-muted text-xs">正在等待模型首字响应...</span></div>
    `;
    box.appendChild(streamBubble);
    box.scrollTop = box.scrollHeight;

    let accReasoning = '';
    let accContent = '';
    let createdUserNodeId = regenerateFromNodeId || '';
    let shouldAutoRetryAfterUnlock = false;
    const fetchAbort = new AbortController();
    state.activeFetchAbort = fetchAbort;

    try {
      const payload = {
        content,
        assets,
        regenerateFromNodeId: regenerateFromNodeId || undefined,
        agentId: $('#chat-agent-select')?.value || 'default',
        modelId: $('#chat-model-select')?.value || '',
        enableThinking: !!$('#chat-thinking-toggle')?.checked
      };

      const resp = await fetch(`/api/ai/sessions/${encodeURIComponent(state.currentSessionId)}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: fetchAbort.signal
      });

      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        throw new Error(errData.error || `请求失败 (${resp.status})`);
      }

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
              state.activeRunId = parsed.runId || '';
              if (parsed.userNode?.id) createdUserNodeId = parsed.userNode.id;
              const nm = streamBubble.querySelector('#stream-model-name');
              if (nm && (parsed.agentName || parsed.modelName)) nm.textContent = parsed.agentName || parsed.modelName;
            } else if (currentEvent === 'tool.start' || currentEvent === 'tool.end') {
              const tw = streamBubble.querySelector('#stream-tools-wrap');
              tw?.classList.remove('hidden');
              if (tw) {
                const cid = `tc-${escapeHtml(parsed.callId || parsed.toolName)}`;
                let el = tw.querySelector(`[data-cid="${cid}"]`);
                if (!el) {
                  el = document.createElement('details');
                  el.className = 'msg-tool-card';
                  el.dataset.cid = cid;
                  tw.appendChild(el);
                }
                const stText = currentEvent === 'tool.start' ? '⏳ 执行中...' : (parsed.status === 'failed' ? '❌ 失败' : `✅ ${parsed.durationMs || 0}ms`);
                el.innerHTML = `<summary>🔧 工具调用：<code>${escapeHtml(parsed.toolName)}</code> · ${stText}</summary>
                  <pre class="msg-tool-pre mono">${escapeHtml(parsed.error || parsed.resultPreview || JSON.stringify(parsed.arguments || {}, null, 2))}</pre>`;
              }
              if (currentEvent === 'tool.end' && String(parsed.toolName || '').startsWith('ws_')) {
                refreshWorkspaceInspector();
              }
              box.scrollTop = box.scrollHeight;
            } else if (currentEvent === 'approval.required') {
              const tw = streamBubble.querySelector('#stream-tools-wrap');
              tw?.classList.remove('hidden');
              if (tw) {
                const card = document.createElement('div');
                card.className = `approval-card ${parsed.highRisk ? 'is-high-risk' : ''}`;
                card.dataset.approvalId = parsed.approvalId;
                const bodyHtml = parsed.diff
                  ? `<div class="diff-pre mono">${renderColoredDiffHtml(parsed.diff)}</div>`
                  : parsed.command
                    ? `<pre class="msg-tool-pre mono">$ ${escapeHtml(parsed.command)}</pre>`
                    : '';
                const trustBtn = parsed.level === 'L1'
                  ? `<button type="button" class="btn btn-secondary btn-xs" data-apr-dec="trust_session" data-apr-id="${escapeHtml(parsed.approvalId)}">⚡ 本会话信任写入</button>`
                  : '';
                card.innerHTML = `
                  <div class="row-between" style="margin-bottom:4px;">
                    <strong>🔐 ${escapeHtml(parsed.title || '操作审批')}</strong>
                    <span class="slot-key mono">${escapeHtml(parsed.level || 'L1')}</span>
                  </div>
                  <div class="text-xs text-muted">${escapeHtml(parsed.summary || '')}</div>
                  ${bodyHtml}
                  <div class="row" style="gap:6px; margin-top:8px;" data-apr-actions>
                    <button type="button" class="btn btn-primary btn-xs" data-apr-dec="approve" data-apr-id="${escapeHtml(parsed.approvalId)}">✅ 允许本次</button>
                    ${trustBtn}
                    <button type="button" class="btn btn-outline btn-xs" data-apr-dec="reject" data-apr-id="${escapeHtml(parsed.approvalId)}" style="color:var(--error);">❌ 拒绝</button>
                  </div>
                `;
                tw.appendChild(card);
                box.scrollTop = box.scrollHeight;
              }
            } else if (currentEvent === 'delta') {
              if (parsed.type === 'reasoning') {
                accReasoning += parsed.text || '';
                const wrap = streamBubble.querySelector('#stream-thinking-wrap');
                const tb = streamBubble.querySelector('#stream-thinking-body');
                wrap?.classList.remove('hidden');
                if (tb) tb.textContent = accReasoning;
              } else if (parsed.type === 'content') {
                accContent += parsed.text || '';
                const cb = streamBubble.querySelector('#stream-content-body');
                if (cb) cb.innerHTML = renderMarkdown(accContent);
              }
              box.scrollTop = box.scrollHeight;
            } else if (currentEvent === 'error') {
              const e = new Error(parsed.error || '生成异常');
              e.code = parsed.code || '';
              throw e;
            }
          }
        }
      }

      await loadSessions(false);
      await selectSession(state.currentSessionId);
      onRunsChanged?.();
    } catch (err) {
      if (err.name === 'AbortError') {
        showToast('已停止生成');
      } else if (err.code === 'VAULT_LOCKED') {
        const cb = streamBubble.querySelector('#stream-content-body');
        if (cb) cb.innerHTML = `<div style="color:var(--warning);">🔒 ${escapeHtml(err.message)}</div>`;
        const unlocked = await onRequestVaultUnlock?.('当前所选模型受 1.0 加密金库保护，请输入主密码解锁后将自动继续刚才的对话。');
        if (unlocked && createdUserNodeId) {
          streamBubble.remove();
          shouldAutoRetryAfterUnlock = true;
        }
      } else {
        const cb = streamBubble.querySelector('#stream-content-body');
        if (cb) cb.innerHTML = `<div style="color:var(--error);">❌ ${escapeHtml(err.message)}</div>`;
        showToast(err.message);
      }
      if (!shouldAutoRetryAfterUnlock) {
        await loadSessions(false);
      }
    } finally {
      state.streaming = false;
      state.activeRunId = '';
      state.activeFetchAbort = null;
      updateSendButtonState();
      if (shouldAutoRetryAfterUnlock && createdUserNodeId) {
        // 解锁成功后自动基于刚保存的用户消息节点续发，不重复插入用户气泡
        sendChat({ regenerateFromNodeId: createdUserNodeId });
      }
    }
  }

  async function abortChat() {
    if (state.activeRunId) {
      fetchJson(`/api/ai/runs/${encodeURIComponent(state.activeRunId)}/abort`, { method: 'POST' }).catch(() => {});
    }
    state.activeFetchAbort?.abort();
  }

  function updateSendButtonState() {
    const sendBtn = $('#btn-chat-send');
    const stopBtn = $('#btn-chat-stop');
    if (sendBtn) sendBtn.classList.toggle('hidden', state.streaming);
    if (stopBtn) stopBtn.classList.toggle('hidden', !state.streaming);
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

  async function speakMessage(text) {
    if (!text) return;
    showToast('正在调用 TTS 槽位合成语音...');
    try {
      const res = await fetchJson('/api/ai/media/tts', {
        method: 'POST',
        body: JSON.stringify({ text: text.slice(0, 1500) })
      });
      if (res.asset?.url) {
        const audio = new Audio(res.asset.url);
        audio.play();
        showToast('开始播放合成语音');
      }
    } catch (err) {
      showToast(`TTS 失败: ${err.message}`);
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
        return `
          <div class="slot-item">
            <div class="slot-item-head">
              <span class="truncate" style="font-weight:600; font-size:12px;">${escapeHtml(j.prompt)}</span>
              <div class="row" style="gap:6px;">
                <span class="slot-key">${escapeHtml(j.status)}</span>
                ${pollBtn}
              </div>
            </div>
            ${j.errorText ? `<div class="text-xs" style="color:var(--error);">${escapeHtml(j.errorText)}</div>` : ''}
            ${videoHtml}
          </div>
        `;
      })
      .join('');
  }

  async function submitVideoGen() {
    const prompt = $('#vid-gen-prompt')?.value?.trim();
    const aspectRatio = $('#vid-gen-ratio')?.value || '16:9';
    if (!prompt) return showToast('请输入生视频提示词');

    const btn = $('#btn-run-vid-gen');
    if (btn) { btn.disabled = true; btn.textContent = '提交中...'; }
    try {
      await fetchJson('/api/ai/media/video', {
        method: 'POST',
        body: JSON.stringify({ prompt, aspectRatio, sessionId: state.currentSessionId })
      });
      $('#vid-gen-prompt').value = '';
      showToast('视频生成任务已提交');
      await loadMediaJobs();
    } catch (err) {
      showToast(`提交失败: ${err.message}`);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '提交任务'; }
    }
  }

  /* ==================== "/" 提示词快捷弹窗 ==================== */
  function updateSlashPopup() {
    const input = $('#chat-input');
    const popup = $('#chat-slash-popup');
    if (!input || !popup) return;
    const val = input.value;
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

    if (!list.length) {
      popup.classList.add('hidden');
      return;
    }
    popup.classList.remove('hidden');
    popup.innerHTML = list
      .map(
        (p) => `
        <div class="slash-item" data-slash-prompt="${escapeHtml(p.id)}">
          <div class="row" style="gap:6px;">
            <strong>${escapeHtml(p.title)}</strong>
            ${p.slashCommand ? `<span class="prompt-slash-pill mono">/${escapeHtml(p.slashCommand)}</span>` : ''}
          </div>
          <div class="text-xs text-muted truncate">${escapeHtml(p.description || p.content)}</div>
        </div>`
      )
      .join('');
  }

  async function applyPromptToInput(prompt) {
    let finalText = prompt.content;
    if (Array.isArray(prompt.variables) && prompt.variables.length > 0) {
      const values = {};
      for (const v of prompt.variables) {
        const entered = window.prompt(`请填写模板变量 {{${v}}}（留空则保留占位符）：`, '');
        if (entered === null) return; // 用户取消
        if (entered.trim()) values[v] = entered;
      }
      try {
        const res = await fetchJson(`/api/ai/prompts/${encodeURIComponent(prompt.id)}/render`, {
          method: 'POST',
          body: JSON.stringify({ variables: values })
        });
        finalText = res.rendered;
      } catch (_) {}
    }
    const input = $('#chat-input');
    if (input) {
      input.value = finalText;
      input.focus();
    }
    $('#chat-slash-popup')?.classList.add('hidden');
    onSwitchToChat?.();
  }

  /* ==================== 事件绑定 ==================== */
  function bindEvents() {
    $('#btn-new-session')?.addEventListener('click', createNewSession);
    $('#session-search')?.addEventListener('input', () => loadSessions(false));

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
      const row = e.target.closest('[data-slash-prompt]');
      if (!row) return;
      const p = getPrompts().find((x) => x.id === row.dataset.slashPrompt);
      if (p) applyPromptToInput(p);
    });

    $('#btn-chat-stt')?.addEventListener('click', toggleVoiceRecord);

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
    $('#btn-run-img-gen')?.addEventListener('click', submitImageGen);
    $('#btn-run-vid-gen')?.addEventListener('click', submitVideoGen);
    $('#video-jobs-list')?.addEventListener('click', async (e) => {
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
            if (actWrap) {
              const label = dec === 'approve' ? '✅ 已允许执行' : dec === 'trust_session' ? '⚡ 已批准并信任本会话写入' : '❌ 已拒绝执行';
              actWrap.innerHTML = `<span class="text-xs fw-600">${label}</span>`;
            }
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
        if (msg) speakMessage(msg.content);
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
    syncChatAgentSelect,
    syncChatModelSelect,
    applyPromptToInput,
    loadMediaJobs
  };
}
