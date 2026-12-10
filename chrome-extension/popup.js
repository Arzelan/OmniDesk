const $ = (id) => document.getElementById(id);

async function init() {
  const saved = await chrome.storage.local.get(['omnideskEndpoint', 'omnideskApiKey']);
  $('endpoint').value = saved.omnideskEndpoint || 'http://127.0.0.1:3456';
  $('apiKey').value = saved.omnideskApiKey || '';
  if (!saved.omnideskApiKey) $('cfg-box').open = true;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab) {
    $('title').value = tab.title || '';
    $('url').value = tab.url || '';
    if (tab.id && /^https?:\/\//i.test(tab.url || '')) {
      try {
        const [{ result }] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => (window.getSelection ? window.getSelection().toString().trim() : '')
        });
        if (result) $('selection').value = result;
      } catch (_) {}
    }
  }
}

$('btn-clip').addEventListener('click', async () => {
  const endpoint = $('endpoint').value.trim().replace(/\/+$/, '');
  const apiKey = $('apiKey').value.trim();
  const statusEl = $('status');
  const relatedEl = $('related');

  if (!apiKey) {
    statusEl.className = 'status err';
    statusEl.textContent = '请先展开顶部配置，填入 OmniDesk Gateway API Key（sk-omni-...）';
    $('cfg-box').open = true;
    return;
  }

  await chrome.storage.local.set({ omnideskEndpoint: endpoint, omnideskApiKey: apiKey });
  $('btn-clip').disabled = true;
  statusEl.className = 'status';
  statusEl.textContent = '正在保存到本地 OmniDesk...';
  relatedEl.style.display = 'none';

  try {
    const resp = await fetch(`${endpoint}/api/ai/brain/clip`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        title: $('title').value.trim(),
        url: $('url').value.trim(),
        selection: $('selection').value.trim(),
        note: $('note').value.trim(),
        tags: $('tags').value.trim()
      })
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);

    statusEl.className = 'status ok';
    statusEl.textContent = '✅ 已保存到随手记并同步至第二大脑索引！';

    const related = Array.isArray(data.relatedNotes) ? data.relatedNotes : [];
    if (related.length > 0) {
      relatedEl.style.display = 'block';
      relatedEl.innerHTML = `<div style="font-weight:600; font-size:12px;">🔗 Zettelkasten 关联旧笔记 (${related.length})</div>` +
        related.map((r) => `
          <div class="rel-item">
            <div>${r.title.replace(/</g, '&lt;')}</div>
            <div class="rel-meta">${r.date || ''} · 关联词：${(r.matchedTags.concat(r.matchedKeywords)).slice(0, 4).join(', ')}</div>
          </div>
        `).join('');
    }
  } catch (err) {
    statusEl.className = 'status err';
    statusEl.textContent = `❌ 剪藏失败：${err.message}`;
  } finally {
    $('btn-clip').disabled = false;
  }
});

init();
