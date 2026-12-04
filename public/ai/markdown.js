/**
 * 零依赖安全 GFM Markdown 渲染器（专为流式 AI 对话优化，防 XSS）
 * 支持：标题、粗体/斜体/删除线、行内代码、围栏代码块（带复制按钮）、GFM 表格（含对齐）、
 * 任务列表、有序/无序列表、引用块、分隔线与链接。
 */

import { escapeHtml } from './api.js';

function formatInline(escapedLine) {
  return escapedLine
    .replace(/`([^`]+)`/g, '<code class="md-inline-code">$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}

function isTableSeparatorLine(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

function parseTableAlignments(sepLine) {
  return splitTableRow(sepLine).map((c) => {
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });
}

export function renderMarkdown(rawText) {
  const text = String(rawText || '');
  if (!text) return '';

  // 先提取围栏代码块，避免内部被表格/行内语法误替换
  const codeBlocks = [];
  const placeholderText = text.replace(/```([a-zA-Z0-9_+-]*)\r?\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    const safeLang = escapeHtml(lang || 'text');
    const cleanCode = code.replace(/\r?\n$/, '');
    codeBlocks.push(
      `<div class="md-code-wrap"><div class="md-code-head"><span class="mono">${safeLang}</span><button type="button" class="btn-copy-code" data-code="${encodeURIComponent(cleanCode)}">复制</button></div><pre class="md-pre"><code>${escapeHtml(cleanCode)}</code></pre></div>`
    );
    return `\n\u0000CODEBLOCK_${idx}\u0000\n`;
  });

  const lines = escapeHtml(placeholderText).split(/\r?\n/);
  const htmlParts = [];
  let inUl = false;
  let inOl = false;

  const closeLists = () => {
    if (inUl) { htmlParts.push('</ul>'); inUl = false; }
    if (inOl) { htmlParts.push('</ol>'); inOl = false; }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.includes('\u0000CODEBLOCK_')) {
      closeLists();
      htmlParts.push(line);
      continue;
    }

    // 1. GFM 表格识别（当前行含 | 且下一行为 --- 分隔行）
    if (line.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      closeLists();
      const headers = splitTableRow(line);
      const aligns = parseTableAlignments(lines[i + 1]);
      i += 2; // 跳过表头和分隔行

      const bodyRows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !lines[i].includes('\u0000CODEBLOCK_')) {
        bodyRows.push(splitTableRow(lines[i]));
        i++;
      }
      i--; // 回退一行供外层循环递增

      const theadHtml = headers
        .map((h, col) => `<th style="text-align:${aligns[col] || 'left'}">${formatInline(h)}</th>`)
        .join('');
      const tbodyHtml = bodyRows
        .map((row) => {
          const tds = headers
            .map((_, col) => `<td style="text-align:${aligns[col] || 'left'}">${formatInline(row[col] ?? '')}</td>`)
            .join('');
          return `<tr>${tds}</tr>`;
        })
        .join('');

      htmlParts.push(
        `<div class="md-table-wrap"><table class="md-table"><thead><tr>${theadHtml}</tr></thead><tbody>${tbodyHtml}</tbody></table></div>`
      );
      continue;
    }

    // 2. 水平分隔线
    if (/^\s*(?:---+|===+|\*\*\*+|___+)\s*$/.test(line)) {
      closeLists();
      htmlParts.push('<hr class="md-hr" />');
      continue;
    }

    // 3. 标题 H1~H6
    const hMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (hMatch) {
      closeLists();
      const level = Math.min(4, hMatch[1].length);
      htmlParts.push(`<h${level} class="md-h${level}">${formatInline(hMatch[2])}</h${level}>`);
      continue;
    }

    // 4. 引用块
    const bqMatch = line.match(/^&gt;\s?(.*)$/);
    if (bqMatch) {
      closeLists();
      htmlParts.push(`<blockquote class="md-quote">${formatInline(bqMatch[1])}</blockquote>`);
      continue;
    }

    // 5. 任务列表 & 无序列表
    const taskMatch = line.match(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/);
    if (taskMatch) {
      if (inOl) { htmlParts.push('</ol>'); inOl = false; }
      if (!inUl) { htmlParts.push('<ul class="md-list md-task-list">'); inUl = true; }
      const checked = taskMatch[1].toLowerCase() === 'x';
      htmlParts.push(`<li class="md-task-item">${checked ? '☑' : '☐'} ${formatInline(taskMatch[2])}</li>`);
      continue;
    }

    const ulMatch = line.match(/^\s*[-*]\s+(.+)$/);
    if (ulMatch) {
      if (inOl) { htmlParts.push('</ol>'); inOl = false; }
      if (!inUl) { htmlParts.push('<ul class="md-list">'); inUl = true; }
      htmlParts.push(`<li>${formatInline(ulMatch[1])}</li>`);
      continue;
    }

    // 6. 有序列表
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
