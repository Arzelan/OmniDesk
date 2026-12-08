/**
 * OmniDesk 通用聚光灯交互式引导引擎（Spotlight Tour）
 * - 零外部依赖，自适应深浅双主题（复用 var(--surface-solid) / var(--primary)）
 * - 支持真实元素高亮聚光灯、自动滚动到视口、防超屏智能定位、缺失元素自动居中降级
 * - 支持首次自动弹出（localStorage 记忆）、随时跳过（Esc 键）、以及手动重新触发学习
 */
(function (global) {
  'use strict';

  const STYLE_ID = 'omni-tour-style';

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .omni-tour-backdrop {
        position: fixed;
        inset: 0;
        z-index: 99980;
        background: rgba(5, 10, 22, 0.52);
        pointer-events: auto;
        transition: opacity 0.2s ease;
      }
      .omni-tour-spotlight {
        position: fixed;
        z-index: 99985;
        border-radius: 12px;
        box-shadow: 0 0 0 9999px rgba(5, 10, 22, 0.58), 0 0 0 3px var(--primary, #3b82f6), 0 10px 30px rgba(37, 99, 235, 0.35);
        pointer-events: none;
        transition: top 0.22s ease, left 0.22s ease, width 0.22s ease, height 0.22s ease;
      }
      .omni-tour-popover {
        position: fixed;
        z-index: 99990;
        width: min(390px, 92vw);
        background: var(--surface-solid, #1e293b);
        color: var(--text, #f8fafc);
        border: 1px solid var(--border-glow, rgba(59, 130, 246, 0.45));
        border-radius: 14px;
        padding: 16px 18px 14px;
        box-shadow: 0 22px 54px rgba(0, 0, 0, 0.42);
        display: flex;
        flex-direction: column;
        gap: 10px;
        transition: top 0.2s ease, left 0.2s ease;
      }
      .omni-tour-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .omni-tour-badge {
        font-size: 11px;
        font-weight: 600;
        padding: 2px 8px;
        border-radius: 999px;
        background: rgba(59, 130, 246, 0.16);
        color: var(--primary, #3b82f6);
        border: 1px solid rgba(59, 130, 246, 0.35);
      }
      .omni-tour-title {
        margin: 0;
        font-size: 15px;
        font-weight: 700;
        line-height: 1.35;
      }
      .omni-tour-desc {
        font-size: 13px;
        line-height: 1.65;
        color: var(--muted, #94a3b8);
      }
      .omni-tour-desc strong {
        color: var(--text, #f8fafc);
      }
      .omni-tour-desc code {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11.5px;
        padding: 1px 5px;
        border-radius: 4px;
        background: var(--surface-2, rgba(148, 163, 184, 0.14));
        color: var(--primary, #3b82f6);
      }
      .omni-tour-progress {
        height: 4px;
        border-radius: 999px;
        background: var(--surface-2, rgba(148, 163, 184, 0.2));
        overflow: hidden;
      }
      .omni-tour-progress-bar {
        height: 100%;
        background: var(--primary, #3b82f6);
        border-radius: 999px;
        transition: width 0.22s ease;
      }
      .omni-tour-footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding-top: 4px;
      }
      .omni-tour-actions {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .omni-tour-skip {
        border: none;
        background: transparent;
        color: var(--muted, #94a3b8);
        font-size: 12px;
        cursor: pointer;
        padding: 4px 6px;
        border-radius: 6px;
      }
      .omni-tour-skip:hover {
        color: var(--text, #f8fafc);
        background: rgba(148, 163, 184, 0.14);
      }
    `;
    document.head.appendChild(style);
  }

  let activeSession = null;

  function cleanup() {
    if (!activeSession) return;
    const { backdrop, spotlight, popover, onResize, onKeydown } = activeSession;
    window.removeEventListener('resize', onResize);
    window.removeEventListener('scroll', onResize, true);
    document.removeEventListener('keydown', onKeydown);
    backdrop?.remove();
    spotlight?.remove();
    popover?.remove();
    activeSession = null;
  }

  function isElementVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 4 && rect.height > 4;
  }

  function markTourDone(storageKey) {
    if (!storageKey) return;
    try {
      localStorage.setItem(storageKey, 'done');
    } catch (_) {}
  }

  function hasSeenTour(storageKey) {
    if (!storageKey) return false;
    try {
      return localStorage.getItem(storageKey) === 'done';
    } catch (_) {
      return false;
    }
  }

  /**
   * 启动一次交互式聚光灯引导
   * @param {Object} options
   * @param {string} options.id - 引导唯一标识（用于 localStorage 记忆）
   * @param {string} options.title - 引导总名称
   * @param {Array} options.steps - 步骤数组 [{ selector, title, content, beforeStep }]
   * @param {boolean} [options.force=false] - true 时忽略已读标记强制启动（手动点击引导按钮）
   */
  function start(options = {}) {
    const steps = Array.isArray(options.steps) ? options.steps : [];
    if (!steps.length) return false;

    const storageKey = options.id ? `omnidesk_tour_${options.id}` : '';
    if (!options.force && storageKey && hasSeenTour(storageKey)) {
      return false;
    }

    cleanup();
    injectStyles();

    const backdrop = document.createElement('div');
    backdrop.className = 'omni-tour-backdrop';

    const spotlight = document.createElement('div');
    spotlight.className = 'omni-tour-spotlight';

    const popover = document.createElement('div');
    popover.className = 'omni-tour-popover';

    document.body.appendChild(backdrop);
    document.body.appendChild(spotlight);
    document.body.appendChild(popover);

    let stepIndex = 0;

    function finish(markDone = true) {
      if (markDone) markTourDone(storageKey);
      const cb = options.onFinish;
      cleanup();
      if (typeof cb === 'function') cb();
    }

    function positionPopover(targetEl) {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const popRect = popover.getBoundingClientRect();
      const pw = popRect.width || 380;
      const ph = popRect.height || 200;

      if (!targetEl || !isElementVisible(targetEl)) {
        // 无可见目标元素时居中展示卡片，使用纯暗遮罩
        spotlight.style.display = 'none';
        backdrop.style.background = 'rgba(5, 10, 22, 0.58)';
        popover.style.left = `${Math.max(12, Math.round((vw - pw) / 2))}px`;
        popover.style.top = `${Math.max(12, Math.round((vh - ph) / 2))}px`;
        return;
      }

      const rect = targetEl.getBoundingClientRect();
      const pad = 6;
      const sLeft = Math.max(4, rect.left - pad);
      const sTop = Math.max(4, rect.top - pad);
      const sWidth = Math.min(vw - sLeft - 4, rect.width + pad * 2);
      const sHeight = Math.min(vh - sTop - 4, rect.height + pad * 2);

      // 聚光灯自带超大外阴影，透明 backdrop 负责拦截点击
      backdrop.style.background = 'transparent';
      spotlight.style.display = 'block';
      spotlight.style.left = `${sLeft}px`;
      spotlight.style.top = `${sTop}px`;
      spotlight.style.width = `${sWidth}px`;
      spotlight.style.height = `${sHeight}px`;

      // 智能选择弹层摆放方向：优先下方 -> 上方 -> 右侧 -> 左侧 -> 兜底居中
      const gap = 14;
      let left = sLeft;
      let top = sTop + sHeight + gap;

      if (top + ph <= vh - 12) {
        left = Math.min(Math.max(12, sLeft), vw - pw - 12);
      } else if (sTop - ph - gap >= 12) {
        top = sTop - ph - gap;
        left = Math.min(Math.max(12, sLeft), vw - pw - 12);
      } else if (sLeft + sWidth + pw + gap <= vw - 12) {
        left = sLeft + sWidth + gap;
        top = Math.min(Math.max(12, sTop), vh - ph - 12);
      } else if (sLeft - pw - gap >= 12) {
        left = sLeft - pw - gap;
        top = Math.min(Math.max(12, sTop), vh - ph - 12);
      } else {
        left = Math.max(12, Math.round((vw - pw) / 2));
        top = Math.max(12, Math.round((vh - ph) / 2));
      }

      popover.style.left = `${Math.round(left)}px`;
      popover.style.top = `${Math.round(top)}px`;
    }

    async function renderStep(idx) {
      stepIndex = Math.max(0, Math.min(steps.length - 1, idx));
      const step = steps[stepIndex];

      if (typeof step.beforeStep === 'function') {
        try {
          await step.beforeStep();
        } catch (_) {}
      }

      const targetEl = step.selector ? document.querySelector(step.selector) : null;
      if (targetEl && isElementVisible(targetEl)) {
        try {
          targetEl.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
        } catch (_) {}
      }

      const pct = Math.round(((stepIndex + 1) / steps.length) * 100);
      const isLast = stepIndex === steps.length - 1;
      const tourName = options.title || '快速上手引导';

      popover.innerHTML = `
        <div class="omni-tour-head">
          <span class="omni-tour-badge">${tourName} · ${stepIndex + 1} / ${steps.length}</span>
          <button type="button" class="omni-tour-skip" data-tour-action="skip" title="跳过引导（以后可随时点顶部引导按钮重学）">跳过 ✕</button>
        </div>
        <h4 class="omni-tour-title">${step.title || ''}</h4>
        <div class="omni-tour-desc">${step.content || ''}</div>
        <div class="omni-tour-progress"><div class="omni-tour-progress-bar" style="width:${pct}%"></div></div>
        <div class="omni-tour-footer">
          <span style="font-size:11px; color:var(--muted, #94a3b8);">支持 ← / → 切换，Esc 退出</span>
          <div class="omni-tour-actions">
            ${stepIndex > 0 ? '<button type="button" class="btn btn-outline btn-xs" data-tour-action="prev">上一步</button>' : ''}
            <button type="button" class="btn btn-primary btn-xs" data-tour-action="next">${isLast ? '完成学习 ✓' : '下一步 →'}</button>
          </div>
        </div>
      `;

      // 等一帧布局和滚动稳定后再精确定位
      requestAnimationFrame(() => {
        positionPopover(targetEl);
        setTimeout(() => positionPopover(targetEl), 220);
      });
    }

    popover.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-tour-action]');
      if (!btn) return;
      const act = btn.dataset.tourAction;
      if (act === 'skip') finish(true);
      else if (act === 'prev') renderStep(stepIndex - 1);
      else if (act === 'next') {
        if (stepIndex >= steps.length - 1) finish(true);
        else renderStep(stepIndex + 1);
      }
    });

    const onResize = () => {
      const step = steps[stepIndex];
      const targetEl = step?.selector ? document.querySelector(step.selector) : null;
      positionPopover(targetEl);
    };

    const onKeydown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        finish(true);
      } else if (e.key === 'ArrowRight' || e.key === 'Enter') {
        if (stepIndex >= steps.length - 1) finish(true);
        else renderStep(stepIndex + 1);
      } else if (e.key === 'ArrowLeft' && stepIndex > 0) {
        renderStep(stepIndex - 1);
      }
    };

    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onResize, true);
    document.addEventListener('keydown', onKeydown);

    activeSession = { backdrop, spotlight, popover, onResize, onKeydown };
    renderStep(0);
    return true;
  }

  global.OmniTour = {
    start,
    stop: cleanup,
    hasSeen: hasSeenTour
  };
})(window);
