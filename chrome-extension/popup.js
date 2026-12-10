const $ = (id) => document.getElementById(id);

let extractedImages = [];

/**
 * 注入到当前网页执行的智能提取函数（完整保留 Markdown 格式 + 图文原位）：
 * - 若用户选中了内容：克隆选区 DOM 转为标准 Markdown + 收集图片
 * - 若未选中任何文字：自动识别文章主容器、去噪后转为标准 Markdown + 收集正文配图
 */
function extractPageContentInTab() {
  const MAX_TEXT = 18000;
  const MAX_IMAGES = 12;

  const toAbsUrl = (raw) => {
    const s = String(raw || '').trim();
    if (!s || s.startsWith('data:image/svg') || s.startsWith('javascript:')) return '';
    if (s.startsWith('data:image/')) return s.length <= 2 * 1024 * 1024 ? s : '';
    try {
      const u = new URL(s, location.href);
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : '';
    } catch (_) {
      return '';
    }
  };

  const getImgSrc = (img) => {
    const candidates = [
      img.currentSrc,
      img.getAttribute('src'),
      img.getAttribute('data-src'),
      img.getAttribute('data-original'),
      img.getAttribute('data-actualsrc'),
      img.getAttribute('data-lazy-src')
    ];
    for (const c of candidates) {
      const abs = toAbsUrl(c);
      if (abs) return abs;
    }
    return '';
  };

  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'IFRAME', 'TEMPLATE', 'CANVAS', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA']);

  /**
   * 零依赖 DOM -> 标准 Markdown 转换器（支持标题/加粗/斜体/代码/代码块/列表/引用/链接/表格/原位图片）
   */
  function domToMarkdown(rootEl, { strictImgSize = false } = {}) {
    const imageMap = new Map(); // url -> { url, alt }

    const tryRecordImage = (imgEl) => {
      const url = getImgSrc(imgEl);
      if (!url) return null;
      const w = imgEl.naturalWidth || imgEl.width || Number(imgEl.getAttribute('width')) || 0;
      const h = imgEl.naturalHeight || imgEl.height || Number(imgEl.getAttribute('height')) || 0;
      if ((w > 0 && w < (strictImgSize ? 100 : 28)) || (h > 0 && h < (strictImgSize ? 60 : 28))) {
        return null;
      }
      const alt = String(imgEl.getAttribute('alt') || '').replace(/[\r\n\[\]]/g, ' ').trim().slice(0, 60);
      if (!imageMap.has(url) && imageMap.size < MAX_IMAGES) {
        imageMap.set(url, { url, alt });
      }
      return { url, alt };
    };

    const renderChildren = (el, ctx) => {
      let out = '';
      for (const child of el.childNodes) {
        out += walk(child, ctx);
      }
      return out;
    };

    const renderTable = (tableEl) => {
      const rows = Array.from(tableEl.querySelectorAll('tr'));
      if (!rows.length) return '';
      const matrix = rows.map((tr) =>
        Array.from(tr.children)
          .filter((c) => c.tagName === 'TH' || c.tagName === 'TD')
          .map((cell) => renderChildren(cell, { inPre: false, listDepth: 0 }).replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim())
      ).filter((r) => r.length > 0);
      if (!matrix.length) return '';
      const colCount = Math.max(...matrix.map((r) => r.length));
      const padRow = (r) => {
        const copy = [...r];
        while (copy.length < colCount) copy.push('');
        return `| ${copy.join(' | ')} |`;
      };
      const header = padRow(matrix[0]);
      const sep = `| ${Array(colCount).fill('---').join(' | ')} |`;
      const body = matrix.slice(1).map(padRow).join('\n');
      return `\n\n${header}\n${sep}${body ? '\n' + body : ''}\n\n`;
    };

    const walk = (node, ctx = { inPre: false, listDepth: 0 }) => {
      if (!node) return '';
      if (node.nodeType === 3) {
        const raw = node.nodeValue || '';
        return ctx.inPre ? raw : raw.replace(/\s+/g, ' ');
      }
      if (node.nodeType !== 1) return '';
      const tag = node.tagName;
      if (SKIP_TAGS.has(tag)) return '';

      if (tag === 'BR') return ctx.inPre ? '\n' : '  \n';
      if (tag === 'HR') return '\n\n---\n\n';

      if (tag === 'IMG') {
        const info = tryRecordImage(node);
        if (!info) return '';
        return `\n\n![${info.alt || '图片'}](${info.url})\n\n`;
      }

      if (/^H[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const inner = renderChildren(node, ctx).trim();
        return inner ? `\n\n${'#'.repeat(level)} ${inner}\n\n` : '';
      }

      if (tag === 'PRE') {
        const codeEl = node.querySelector('code') || node;
        const cls = `${node.className || ''} ${codeEl.className || ''}`;
        const langMatch = cls.match(/(?:language-|lang-)([a-zA-Z0-9_+-]+)/i);
        const lang = langMatch ? langMatch[1] : '';
        const codeText = (codeEl.textContent || '').replace(/^\n+|\n+$/g, '');
        if (!codeText.trim()) return '';
        return `\n\n\`\`\`${lang}\n${codeText}\n\`\`\`\n\n`;
      }

      if (tag === 'CODE') {
        if (ctx.inPre) return node.textContent || '';
        const txt = (node.textContent || '').replace(/\r?\n/g, ' ').trim();
        if (!txt) return '';
        const tick = txt.includes('`') ? '``' : '`';
        return `${tick}${txt}${tick}`;
      }

      if (tag === 'STRONG' || tag === 'B') {
        const inner = renderChildren(node, ctx).trim();
        return inner ? ` **${inner}** ` : '';
      }
      if (tag === 'EM' || tag === 'I') {
        const inner = renderChildren(node, ctx).trim();
        return inner ? ` *${inner}* ` : '';
      }
      if (tag === 'DEL' || tag === 'S' || tag === 'STRIKE') {
        const inner = renderChildren(node, ctx).trim();
        return inner ? ` ~~${inner}~~ ` : '';
      }

      if (tag === 'A') {
        const href = toAbsUrl(node.getAttribute('href'));
        const inner = renderChildren(node, ctx).trim();
        if (!inner) return '';
        if (!href || inner === href) return href ? `<${href}>` : inner;
        return `[${inner}](${href})`;
      }

      if (tag === 'BLOCKQUOTE') {
        const inner = renderChildren(node, ctx).trim();
        if (!inner) return '';
        const quoted = inner.split(/\n/).map((line) => `> ${line}`).join('\n');
        return `\n\n${quoted}\n\n`;
      }

      if (tag === 'UL' || tag === 'OL') {
        const isOrdered = tag === 'OL';
        const indent = '  '.repeat(ctx.listDepth || 0);
        let idx = Number(node.getAttribute('start')) || 1;
        const items = [];
        for (const child of node.children) {
          if (child.tagName !== 'LI') continue;
          const cb = child.querySelector(':scope > input[type="checkbox"]');
          const prefix = cb ? (cb.checked ? '- [x] ' : '- [ ] ') : (isOrdered ? `${idx++}. ` : '- ');
          const liText = renderChildren(child, { ...ctx, listDepth: (ctx.listDepth || 0) + 1 })
            .replace(/^\n+|\n+$/g, '')
            .replace(/\n{2,}/g, '\n' + indent + '  ');
          if (liText.trim()) items.push(`${indent}${prefix}${liText.trim()}`);
        }
        return items.length ? `\n\n${items.join('\n')}\n\n` : '';
      }

      if (tag === 'TABLE') {
        return renderTable(node);
      }

      if (tag === 'P' || tag === 'SECTION' || tag === 'ARTICLE' || tag === 'FIGURE' || tag === 'FIGCAPTION') {
        const inner = renderChildren(node, ctx).trim();
        return inner ? `\n\n${inner}\n\n` : '';
      }

      if (tag === 'DIV') {
        const inner = renderChildren(node, ctx);
        const trimmed = inner.trim();
        if (!trimmed) return '';
        return `\n${trimmed}\n`;
      }

      return renderChildren(node, ctx);
    };

    const rawMd = walk(rootEl, { inPre: false, listDepth: 0 });
    const cleaned = rawMd
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, (m) => (m.includes('  -') || m.includes('  1.') ? m : '\n'))
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, MAX_TEXT);

    return { markdown: cleaned, images: Array.from(imageMap.values()) };
  }

  // 1. 优先检查用户选区（保留完整 Markdown 格式 + 选区内图片）
  const sel = window.getSelection ? window.getSelection() : null;
  if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
    const wrapper = document.createElement('div');
    for (let i = 0; i < sel.rangeCount; i++) {
      wrapper.appendChild(sel.getRangeAt(i).cloneContents());
    }
    const { markdown, images } = domToMarkdown(wrapper, { strictImgSize: false });
    if (markdown || images.length > 0) {
      return { mode: 'selection', text: markdown, images };
    }
  }

  // 2. 未选中内容 -> 智能定位文章正文主容器、去噪后转标准 Markdown
  const selectors = [
    'article',
    'main',
    '[role="main"]',
    '.article-content',
    '.post-content',
    '.entry-content',
    '.markdown-body',
    '#js_content',
    '#article_content',
    '#content'
  ];
  let bestRoot = null;
  for (const s of selectors) {
    const el = document.querySelector(s);
    if (el && (el.innerText || '').trim().length >= 120) {
      bestRoot = el;
      break;
    }
  }
  if (!bestRoot) bestRoot = document.body;

  // 同步回填原图尺寸属性到克隆节点，便于准确过滤小图标
  const origImgs = Array.from(bestRoot.querySelectorAll('img'));
  const clone = bestRoot.cloneNode(true);
  const cloneImgs = Array.from(clone.querySelectorAll('img'));
  for (let i = 0; i < Math.min(origImgs.length, cloneImgs.length); i++) {
    const nw = origImgs[i].naturalWidth || origImgs[i].width || 0;
    const nh = origImgs[i].naturalHeight || origImgs[i].height || 0;
    if (nw > 0) cloneImgs[i].setAttribute('width', String(nw));
    if (nh > 0) cloneImgs[i].setAttribute('height', String(nh));
    if (origImgs[i].currentSrc) cloneImgs[i].setAttribute('src', origImgs[i].currentSrc);
  }

  const noiseSelectors = [
    'script', 'style', 'noscript', 'svg', 'iframe', 'nav', 'header', 'footer', 'aside',
    '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]',
    '.sidebar', '.nav', '.navbar', '.footer', '.comment', '.comments', '.advertisement', '.ad'
  ];
  clone.querySelectorAll(noiseSelectors.join(',')).forEach((el) => el.remove());

  const { markdown, images } = domToMarkdown(clone, { strictImgSize: true });
  return { mode: 'fullpage', text: markdown, images };
}

function renderImages() {
  const sec = $('img-section');
  const strip = $('img-strip');
  const label = $('img-count-label');
  if (!extractedImages.length) {
    sec.style.display = 'none';
    return;
  }
  sec.style.display = 'block';
  label.textContent = `🖼️ 已提取图片 (${extractedImages.length} 张)`;
  strip.innerHTML = extractedImages
    .map((img, idx) => `
      <div class="img-thumb" title="${(img.alt || img.url).replace(/"/g, '&quot;')}">
        <img src="${img.url.replace(/"/g, '&quot;')}" alt="" />
        <button type="button" class="rm" data-idx="${idx}" title="移除此图">×</button>
      </div>
    `)
    .join('');

  strip.querySelectorAll('.rm').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.idx);
      if (Number.isInteger(idx) && idx >= 0) {
        extractedImages.splice(idx, 1);
        renderImages();
      }
    });
  });
}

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
          func: extractPageContentInTab
        });
        if (result) {
          $('selection').value = result.text || '';
          extractedImages = Array.isArray(result.images) ? result.images : [];
          renderImages();
          const imgHint = extractedImages.length ? ` · ${extractedImages.length} 图` : '';
          $('extract-mode').textContent = result.mode === 'selection'
            ? `Markdown 选区${imgHint}`
            : `Markdown 整页${imgHint}`;
        }
      } catch (_) {
        $('extract-mode').textContent = '仅网址';
      }
    } else {
      $('extract-mode').textContent = '非网页';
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
  const sendImages = $('save-images').checked ? extractedImages : [];
  statusEl.textContent = sendImages.length
    ? `正在保存 Markdown 并本地化 ${sendImages.length} 张图片...`
    : '正在保存到本地 OmniDesk...';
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
        tags: $('tags').value.trim(),
        images: sendImages
      })
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);

    const savedImgCount = Array.isArray(data.memo?.attachments) ? data.memo.attachments.length : 0;
    statusEl.className = 'status ok';
    statusEl.textContent = savedImgCount > 0
      ? `✅ 已保存 Markdown 随手记（成功本地化 ${savedImgCount} 张图片）！`
      : '✅ 已保存 Markdown 随手记并同步至第二大脑！';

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
