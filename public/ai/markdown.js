/**
 * 零依赖安全 Markdown 渲染器（专为流式 AI 对话优化，防 XSS，支持代码块一键复制）
 */

import { escapeHtml } from './api.js';

export function renderMarkdown(rawText) {
  const text = String(rawText || '');
  if (!text) return '';

  // 先提取围栏代码块，避免内部被行内语法误替换
  const codeBlocks = [];
  const placeholderText = text.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    const safeLang = escapeHtml(lang || 'text');
    const safeCode = escapeHtml(code.replace(/\n$/, ''));
    codeBlocks.push(
      `<div class="md-code-wrap"><div class="md-code-head"><span class="mono">${safeLang}</span><button type="button" class="btn-copy-code" data-code="${encodeURIComponent(code.replace(/\n$/, ''))}">复制</button></div><pre class="md-pre"><code>${safeCode}</code></pre></div>`
    );
    return `\u0000CODEBLOCK_${idx}\u0000`;
  });

  const lines = escapeHtml(placeholderText).split(/\r?\n/);
  const htmlParts = [];
  let inUl = false;
  let inOl = false;

  const closeLists = () => {
    if (inUl) { htmlParts.push('</ul>'); inUl = false; }
    if (inOl) { htmlParts.push('</ol>'); inOl = false; }
  };

  const formatInline = (line) => {
    return line
      .replace(/`([^`]+)`/g, '<code class="md-inline-code">$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  };

  for (const line of lines) {
    if (line.includes('\u0000CODEBLOCK_')) {
      closeLists();
      htmlParts.push(line);
      continue;
    }
    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      closeLists();
      const level = Math.min(4, hMatch[1].length);
      htmlParts.push(`<h${level} class="md-h${level}">${formatInline(hMatch[2])}</h${level}>`);
      continue;
    }
    const bqMatch = line.match(/^&gt;\s?(.*)$/);
    if (bqMatch) {
      closeLists();
      htmlParts.push(`<blockquote class="md-quote">${formatInline(bqMatch[1])}</blockquote>`);
      continue;
    }
    const ulMatch = line.match(/^\s*[-*]\s+(.+)$/);
    if (ulMatch) {
      if (inOl) { htmlParts.push('</ol>'); inOl = false; }
      if (!inUl) { htmlParts.push('<ul class="md-list">'); inUl = true; }
      htmlParts.push(`<li>${formatInline(ulMatch[1])}</li>`);
      continue;
    }
    const olMatch = line.match(/^\s*\d+\.\s+(.+)$/);
    if (olMatch) {
      if (inUl) { htmlParts.push('</ul>'); inUl = false; }
      if (!inOl) { htmlParts.push('<ol class="md-list">'); inOl = true; }
      htmlParts.push(`<li>${formatInline(olMatch[1])}</li>`);
      continue;
    }
    if (!line.trim()) {
      closeLists();
      htmlParts.push('<div class="md-gap"></div>');
      continue;
    }
    closeLists();
    htmlParts.push(`<p class="md-p">${formatInline(line)}</p>`);
  }
  closeLists();

  let out = htmlParts.join('');
  out = out.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_, idx) => codeBlocks[Number(idx)] || '');
  return out;
}
