/**
 * @fileoverview Slot, ring, and odometer primitives for the host window capsule.
 */

import { isModernUiActiveForElement } from '../../core/appearance.js';
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { SVG_NS } from '../../icons/SvgIcon.js';
import { resolveCapsuleMetricPresentation } from '../../registries/metricRegistry.js';
import { buildFallbackRunningConversations } from './LiveActivityWidget.js';

export const RING_RADIUS = 5.2;
export const RING_CIRCUMFERENCE = +(2 * Math.PI * RING_RADIUS).toFixed(2);

const ODOMETER_ROLL_DURATION_MS = 150;
const ODOMETER_ROLL_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
const ODOMETER_RETARGET_PROGRESS_LIMIT = 0.18;
const capsuleOdometerState = new WeakMap();
let reducedMotionQueryCache = { win: null, mql: null };

function isReducedMotionPreferred() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    if (reducedMotionQueryCache.win !== window) {
      reducedMotionQueryCache = {
        win: window,
        mql: window.matchMedia('(prefers-reduced-motion: reduce)'),
      };
    }
    return Boolean(reducedMotionQueryCache.mql?.matches);
  } catch {
    return false;
  }
}

function canAnimateOdometerElement(el) {
  if (!el || el.isConnected === false) return false;
  if (typeof document !== 'undefined' && document.hidden === true) return false;
  if (isReducedMotionPreferred()) return false;
  return true;
}

function readAnimProgress(anim) {
  if (!anim) return 1;
  try {
    const p = anim.effect?.getComputedTiming?.()?.progress;
    if (typeof p === 'number' && Number.isFinite(p)) {
      return Math.max(0, Math.min(1, p));
    }
  } catch {
    // ignore mock or unsupported timing APIs
  }
  if (typeof anim.currentTime === 'number' && Number.isFinite(anim.currentTime)) {
    return Math.max(0, Math.min(1, anim.currentTime / ODOMETER_ROLL_DURATION_MS));
  }
  return 1;
}

/**
 * 解析胶囊指标文本为「按数位对齐的数字滚轮 + 静态字符片段」及数值分组元数据：
 * - 整数部分从右向左按位次键控（个位 `i:0`、十位 `i:1`...），小数部分从左向右键控（`f:0`...）；
 * - 位数不变时仅变化的数字位执行 0.15s 双字符瞬时滚动；位数或小数结构变化时整组平滑滚动，
 *   避免首帧拼出错误的中间数字（如 `9% → 10%` 闪现 `19%`、`13.3s → 8.4s` 闪现 `3.3s`）；
 * - 静止时无 transform 且固定位于 y = 0，彻底消除非整数缩放下的数位高低错位。
 *
 * @param {string} rawText
 * @param {string[] | null} [groupKeys]
 * @returns {{
 *   tokens: Array<{ key: string, kind: 'digit' | 'static', digit?: number, text?: string, numIdx?: number }>,
 *   numberGroups: Array<{
 *     numIdx: number,
 *     raw: string,
 *     value: number,
 *     shape: string,
 *     prefix: string,
 *     suffix: string,
 *     semanticKey: string,
 *     align: 'left' | 'right',
 *     tokens: Array<{ key: string, kind: 'digit' | 'static', digit?: number, text?: string, numIdx?: number }>,
 *   }>,
 *   topOrder: Array<{ kind: 'group', numIdx: number } | { kind: 'static', token: { key: string, kind: 'static', text: string } }>
 * }}
 */
function parseCapsuleOdometerText(rawText, groupKeys = null) {
  const str = String(rawText ?? '');
  if (!str) return { tokens: [], numberGroups: [], topOrder: [] };
  const parts = str.split(/(\d+(?:\.\d+)?)/g);
  const tokens = [];
  const numberGroups = [];
  const topOrder = [];
  let numIdx = 0;
  let staticIdx = 0;

  for (let p = 0; p < parts.length; p += 1) {
    const seg = parts[p];
    if (!seg) continue;
    if (/^\d+(?:\.\d+)?$/.test(seg)) {
      const prefix = p > 0 ? String(parts[p - 1] || '') : '';
      const suffix = p + 1 < parts.length ? String(parts[p + 1] || '') : '';
      const dotPos = seg.indexOf('.');
      const intPart = dotPos >= 0 ? seg.slice(0, dotPos) : seg;
      const fracPart = dotPos >= 0 ? seg.slice(dotPos + 1) : '';
      const intLen = intPart.length;
      const groupTokens = [];
      for (let i = 0; i < intLen; i += 1) {
        const place = intLen - 1 - i;
        const tok = {
          key: `n:${numIdx}:i:${place}`,
          kind: 'digit',
          digit: Number(intPart[i]),
          numIdx,
        };
        tokens.push(tok);
        groupTokens.push(tok);
      }
      if (dotPos >= 0) {
        const dotTok = { key: `n:${numIdx}:dot`, kind: 'static', text: '.', numIdx };
        tokens.push(dotTok);
        groupTokens.push(dotTok);
        for (let j = 0; j < fracPart.length; j += 1) {
          const tok = {
            key: `n:${numIdx}:f:${j}`,
            kind: 'digit',
            digit: Number(fracPart[j]),
            numIdx,
          };
          tokens.push(tok);
          groupTokens.push(tok);
        }
      }
      const explicitKey =
        Array.isArray(groupKeys) && typeof groupKeys[numIdx] === 'string' && groupKeys[numIdx]
          ? `k:${groupKeys[numIdx]}`
          : '';
      numberGroups.push({
        numIdx,
        raw: seg,
        value: Number(seg),
        shape: `${intLen}.${dotPos >= 0 ? fracPart.length : -1}`,
        prefix,
        suffix,
        semanticKey: explicitKey || `u:${prefix}\0${suffix}`,
        align: prefix && !suffix ? 'left' : 'right',
        tokens: groupTokens,
      });
      topOrder.push({ kind: 'group', numIdx });
      numIdx += 1;
    } else {
      const staticTok = { key: `s:${staticIdx}`, kind: 'static', text: seg };
      tokens.push(staticTok);
      topOrder.push({ kind: 'static', token: staticTok });
      staticIdx += 1;
    }
  }
  return { tokens, numberGroups, topOrder };
}

/**
 * 将胶囊指标文本拆分为按数位键控的数字与静态片段数组。
 *
 * @param {string} rawText
 * @returns {Array<{ key: string, kind: 'digit' | 'static', digit?: number, text?: string, numIdx?: number }>}
 */
export function tokenizeCapsuleOdometerText(rawText) {
  return parseCapsuleOdometerText(rawText).tokens;
}

function createOdometerDigitReel(initialDigit) {
  const currentEl = h('span', { className: 'wm-od-current', text: String(initialDigit) });
  const trackEl = h('span', { className: 'wm-od-track' }, [currentEl]);
  const digitEl = h('span', { className: 'wm-od-digit', 'aria-hidden': 'true' }, [trackEl]);
  return {
    el: digitEl,
    trackEl,
    currentEl,
    oldEl: null,
    anim: null,
    animSeq: 0,
    rollFromDigit: null,
    rollDir: null,
    kind: 'digit',
    digit: initialDigit,
  };
}

function createOdometerGroupNode() {
  return {
    el: h('span', { className: 'wm-od-group' }),
    oldEl: null,
    anim: null,
    animSeq: 0,
    rollFromRaw: null,
    rollDir: null,
    nodes: new Map(),
  };
}

function cancelOdometerDigitRoll(rec) {
  if (!rec || rec.kind !== 'digit') return;
  rec.animSeq += 1;
  const anim = rec.anim;
  rec.anim = null;
  rec.rollFromDigit = null;
  rec.rollDir = null;
  if (anim) {
    anim.onfinish = null;
    anim.oncancel = null;
    try {
      anim.cancel?.();
    } catch {
      // ignore mock/detached animation cancel errors
    }
  }
  if (rec.oldEl && rec.oldEl.parentNode === rec.trackEl) {
    rec.trackEl.removeChild(rec.oldEl);
  }
}

function cancelOdometerGroupRoll(groupRec) {
  if (!groupRec) return;
  groupRec.animSeq += 1;
  const anim = groupRec.anim;
  groupRec.anim = null;
  groupRec.rollFromRaw = null;
  groupRec.rollDir = null;
  if (anim) {
    anim.onfinish = null;
    anim.oncancel = null;
    try {
      anim.cancel?.();
    } catch {
      // ignore mock/detached animation cancel errors
    }
  }
  if (groupRec.oldEl && groupRec.oldEl.parentNode === groupRec.el) {
    groupRec.el.removeChild(groupRec.oldEl);
  }
}

function cancelGroupDigitRolls(groupRec) {
  if (!(groupRec?.nodes instanceof Map)) return;
  for (const rec of groupRec.nodes.values()) {
    cancelOdometerDigitRoll(rec);
  }
}

function cancelAllOdometerRolls(state) {
  if (!state) return;
  if (state.groups instanceof Map) {
    for (const groupRec of state.groups.values()) {
      cancelOdometerGroupRoll(groupRec);
      cancelGroupDigitRolls(groupRec);
    }
  }
}

function clearCapsuleOdometerState(el) {
  if (!el) return;
  const prev = capsuleOdometerState.get(el);
  if (!prev) return;
  cancelAllOdometerRolls(prev);
  if (prev.active) {
    el.textContent = '';
    while (el.firstChild) el.removeChild(el.firstChild);
    patchAttr(el, 'data-od-active', null);
    patchAttr(el, 'data-od-value', null);
    patchAttr(el, 'aria-label', null);
  }
  capsuleOdometerState.delete(el);
}

function resolveNumberGroupTransition(prevGroup, nextGroup) {
  if (!prevGroup || !nextGroup) {
    return { compatible: false, dir: null, shapeChanged: false };
  }
  if (prevGroup.semanticKey !== nextGroup.semanticKey) {
    return { compatible: false, dir: null, shapeChanged: false };
  }
  if (!Number.isFinite(prevGroup.value) || !Number.isFinite(nextGroup.value)) {
    return { compatible: false, dir: null, shapeChanged: false };
  }
  const dir =
    nextGroup.value > prevGroup.value
      ? 'up'
      : nextGroup.value < prevGroup.value
        ? 'down'
        : null;
  return {
    compatible: true,
    dir,
    shapeChanged: prevGroup.shape !== nextGroup.shape,
  };
}

function startTrackRollAnimation(targetEl, oldEl, oldText, dir, align, onDone) {
  patchText(oldEl, oldText);
  patchAttr(oldEl, 'data-od-dir', dir);
  patchAttr(oldEl, 'data-od-align', align || null);
  if (oldEl.parentNode !== targetEl) {
    targetEl.appendChild(oldEl);
  }

  const fromY = dir === 'up' ? '100%' : '-100%';
  let anim = null;
  try {
    anim = targetEl.animate(
      [
        { transform: `translate3d(0, ${fromY}, 0)` },
        { transform: 'translate3d(0, 0, 0)' },
      ],
      {
        duration: ODOMETER_ROLL_DURATION_MS,
        easing: ODOMETER_ROLL_EASING,
      }
    );
  } catch {
    if (oldEl.parentNode === targetEl) {
      targetEl.removeChild(oldEl);
    }
    return null;
  }

  if (!anim) {
    if (oldEl.parentNode === targetEl) {
      targetEl.removeChild(oldEl);
    }
    return null;
  }

  anim.onfinish = onDone;
  anim.oncancel = onDone;
  return anim;
}

function rollOdometerDigit(rec, prevDigit, nextDigit, dir, allowAnimate) {
  const nextStr = String(nextDigit);

  // Coalesce same-frame / early in-flight retargets while old glyph is still dominant (>50% visible)
  if (allowAnimate && dir && rec.anim) {
    const progress = readAnimProgress(rec.anim);
    if (progress === 0 && rec.rollFromDigit === nextDigit) {
      cancelOdometerDigitRoll(rec);
      patchText(rec.currentEl, nextStr);
      rec.digit = nextDigit;
      return;
    }
    if (
      progress < ODOMETER_RETARGET_PROGRESS_LIMIT &&
      rec.rollDir === dir &&
      rec.rollFromDigit !== null &&
      rec.rollFromDigit !== nextDigit
    ) {
      patchText(rec.currentEl, nextStr);
      rec.digit = nextDigit;
      return;
    }
  }

  cancelOdometerDigitRoll(rec);
  patchText(rec.currentEl, nextStr);
  rec.digit = nextDigit;

  if (!allowAnimate || !dir || typeof rec.trackEl.animate !== 'function') {
    return;
  }

  if (!rec.oldEl) {
    rec.oldEl = h('span', { className: 'wm-od-old', 'aria-hidden': 'true' });
  }
  const seq = ++rec.animSeq;
  const cleanup = () => {
    if (rec.animSeq !== seq) return;
    rec.anim = null;
    rec.rollFromDigit = null;
    rec.rollDir = null;
    if (rec.oldEl && rec.oldEl.parentNode === rec.trackEl) {
      rec.trackEl.removeChild(rec.oldEl);
    }
  };
  const anim = startTrackRollAnimation(
    rec.trackEl,
    rec.oldEl,
    String(prevDigit),
    dir,
    null,
    cleanup
  );
  if (anim) {
    rec.anim = anim;
    rec.rollFromDigit = prevDigit;
    rec.rollDir = dir;
  }
}

function rollOdometerGroup(groupRec, prevRaw, nextRaw, dir, align, allowAnimate) {
  if (allowAnimate && dir && groupRec.anim) {
    const progress = readAnimProgress(groupRec.anim);
    if (progress === 0 && groupRec.rollFromRaw === nextRaw) {
      cancelOdometerGroupRoll(groupRec);
      return;
    }
    if (
      progress < ODOMETER_RETARGET_PROGRESS_LIMIT &&
      groupRec.rollDir === dir &&
      groupRec.rollFromRaw !== null &&
      groupRec.rollFromRaw !== nextRaw
    ) {
      patchAttr(groupRec.oldEl, 'data-od-align', align || null);
      return;
    }
  }

  cancelOdometerGroupRoll(groupRec);

  if (!allowAnimate || !dir || typeof groupRec.el.animate !== 'function') {
    return;
  }

  if (!groupRec.oldEl) {
    groupRec.oldEl = h('span', { className: 'wm-od-old', 'aria-hidden': 'true' });
  }
  const seq = ++groupRec.animSeq;
  const cleanup = () => {
    if (groupRec.animSeq !== seq) return;
    groupRec.anim = null;
    groupRec.rollFromRaw = null;
    groupRec.rollDir = null;
    if (groupRec.oldEl && groupRec.oldEl.parentNode === groupRec.el) {
      groupRec.el.removeChild(groupRec.oldEl);
    }
  };
  const anim = startTrackRollAnimation(
    groupRec.el,
    groupRec.oldEl,
    prevRaw,
    dir,
    align,
    cleanup
  );
  if (anim) {
    groupRec.anim = anim;
    groupRec.rollFromRaw = prevRaw;
    groupRec.rollDir = dir;
  }
}

function reconcileChildOrder(parentEl, orderedEls) {
  for (let i = 0; i < orderedEls.length; i += 1) {
    const targetNode = orderedEls[i];
    const currentNode = parentEl.children[i] || null;
    if (currentNode !== targetNode) {
      parentEl.insertBefore(targetNode, currentNode);
    }
  }
}

/**
 * 在实验性新 UI (`[data-modern-ui="true"]`) 下将胶囊数字渲染为 0.15s 双字符瞬时垂直滚动；
 * 静止时单字符常驻 y = 0 且无持久 transform，彻底避免分数缩放导致的数位高低不齐；
 * 经典 UI 或无数字占位文本（如 `-- t/s`）严格退回原生纯文本 `patchText`，零多余 DOM 与动画。
 */
export function patchCapsuleOdometerText(
  el,
  nextValue,
  { resetKey = '', modernUi = undefined, animate = true, groupKeys = null } = {}
) {
  if (!el) return false;
  const nextStr = String(nextValue ?? '');
  const isModern = typeof modernUi === 'boolean' ? modernUi : isModernUiActiveForElement(el);
  const prev = capsuleOdometerState.get(el);

  if (!isModern || !/\d/.test(nextStr)) {
    if (prev?.active) {
      cancelAllOdometerRolls(prev);
      el.textContent = '';
      while (el.firstChild) el.removeChild(el.firstChild);
      patchAttr(el, 'data-od-active', null);
      patchAttr(el, 'data-od-value', null);
      patchAttr(el, 'aria-label', null);
    }
    const changed = patchText(el, nextStr);
    capsuleOdometerState.set(el, {
      active: false,
      text: nextStr,
      resetKey,
      groups: null,
      statics: null,
      numberGroups: null,
    });
    return changed;
  }

  if (prev?.active && prev.text === nextStr && prev.resetKey === resetKey) {
    if (animate === false) {
      cancelAllOdometerRolls(prev);
    }
    return false;
  }

  let groups;
  let statics;
  let prevNumberGroups = null;
  if (
    !prev?.active ||
    prev.resetKey !== resetKey ||
    !(prev.groups instanceof Map) ||
    !(prev.statics instanceof Map)
  ) {
    cancelAllOdometerRolls(prev);
    el.textContent = '';
    while (el.firstChild) el.removeChild(el.firstChild);
    groups = new Map();
    statics = new Map();
  } else {
    groups = prev.groups;
    statics = prev.statics;
    prevNumberGroups = Array.isArray(prev.numberGroups) ? prev.numberGroups : null;
  }

  const { numberGroups, topOrder } = parseCapsuleOdometerText(nextStr, groupKeys);
  const allowAnimate =
    animate !== false && prevNumberGroups !== null && canAnimateOdometerElement(el);

  const nextGroupIndices = new Set();
  const nextStaticKeys = new Set();
  const topOrderedEls = [];
  const pendingDigitRolls = [];
  const pendingGroupRolls = [];

  for (let i = 0; i < topOrder.length; i += 1) {
    const entry = topOrder[i];
    if (entry.kind === 'static') {
      const tok = entry.token;
      nextStaticKeys.add(tok.key);
      let rec = statics.get(tok.key);
      if (!rec) {
        rec = {
          el: h('span', { className: 'wm-od-static', 'aria-hidden': 'true', text: tok.text }),
          kind: 'static',
          text: tok.text,
        };
        statics.set(tok.key, rec);
      } else if (rec.text !== tok.text) {
        patchText(rec.el, tok.text);
        rec.text = tok.text;
      }
      topOrderedEls.push(rec.el);
      continue;
    }

    const numIdx = entry.numIdx;
    const nextGroup = numberGroups[numIdx];
    const prevGroup = prevNumberGroups?.[numIdx] || null;
    nextGroupIndices.add(numIdx);

    let groupRec = groups.get(numIdx);
    const isNewGroup = !groupRec;
    if (!groupRec) {
      groupRec = createOdometerGroupNode();
      groups.set(numIdx, groupRec);
    }

    const trans = isNewGroup
      ? { compatible: false, dir: null, shapeChanged: false }
      : resolveNumberGroupTransition(prevGroup, nextGroup);

    // If a group-level shape roll is still early in-flight in the same direction, continue it cleanly
    const canContinueGroupRoll =
      allowAnimate &&
      trans.compatible &&
      Boolean(trans.dir) &&
      Boolean(groupRec.anim) &&
      groupRec.rollDir === trans.dir &&
      readAnimProgress(groupRec.anim) < ODOMETER_RETARGET_PROGRESS_LIMIT &&
      groupRec.rollFromRaw !== nextGroup.raw;
    const useGroupRoll =
      allowAnimate && trans.compatible && Boolean(trans.dir) && (trans.shapeChanged || canContinueGroupRoll);

    if (!trans.compatible || !allowAnimate || useGroupRoll) {
      // Cancel all digit animations in this group (including unchanged digits) on unit/prefix/shape change or hidden layout
      cancelGroupDigitRolls(groupRec);
    }
    if (!useGroupRoll) {
      cancelOdometerGroupRoll(groupRec);
    }

    const nextChildKeys = new Set();
    const childOrderedEls = [];
    for (let j = 0; j < nextGroup.tokens.length; j += 1) {
      const tok = nextGroup.tokens[j];
      nextChildKeys.add(tok.key);
      let rec = groupRec.nodes.get(tok.key);
      if (!rec || rec.kind !== tok.kind) {
        if (rec) cancelOdometerDigitRoll(rec);
        if (rec?.el?.parentNode === groupRec.el) {
          groupRec.el.removeChild(rec.el);
        }
        if (tok.kind === 'digit') {
          rec = createOdometerDigitReel(tok.digit);
        } else {
          rec = {
            el: h('span', { className: 'wm-od-static', 'aria-hidden': 'true', text: tok.text }),
            trackEl: null,
            kind: 'static',
            text: tok.text,
          };
        }
        groupRec.nodes.set(tok.key, rec);
      } else if (tok.kind === 'digit') {
        if (rec.digit !== tok.digit) {
          if (useGroupRoll || !trans.compatible || !trans.dir || !allowAnimate) {
            cancelOdometerDigitRoll(rec);
            patchText(rec.currentEl, String(tok.digit));
            rec.digit = tok.digit;
          } else {
            pendingDigitRolls.push({ rec, prevDigit: rec.digit, nextDigit: tok.digit, dir: trans.dir });
          }
        }
      } else if (rec.text !== tok.text) {
        patchText(rec.el, tok.text);
        rec.text = tok.text;
      }
      childOrderedEls.push(rec.el);
    }

    for (const [oldKey, rec] of groupRec.nodes.entries()) {
      if (!nextChildKeys.has(oldKey)) {
        cancelOdometerDigitRoll(rec);
        if (rec.el?.parentNode === groupRec.el) {
          groupRec.el.removeChild(rec.el);
        }
        groupRec.nodes.delete(oldKey);
      }
    }

    reconcileChildOrder(groupRec.el, childOrderedEls);

    if (useGroupRoll && prevGroup) {
      pendingGroupRolls.push({
        groupRec,
        prevRaw: prevGroup.raw,
        nextRaw: nextGroup.raw,
        dir: trans.dir,
        align: nextGroup.align,
      });
    }

    topOrderedEls.push(groupRec.el);
  }

  for (const [oldNumIdx, groupRec] of groups.entries()) {
    if (!nextGroupIndices.has(oldNumIdx)) {
      cancelOdometerGroupRoll(groupRec);
      cancelGroupDigitRolls(groupRec);
      if (groupRec.el?.parentNode === el) {
        el.removeChild(groupRec.el);
      }
      groups.delete(oldNumIdx);
    }
  }

  for (const [oldKey, rec] of statics.entries()) {
    if (!nextStaticKeys.has(oldKey)) {
      if (rec.el?.parentNode === el) {
        el.removeChild(rec.el);
      }
      statics.delete(oldKey);
    }
  }

  reconcileChildOrder(el, topOrderedEls);

  for (let i = 0; i < pendingGroupRolls.length; i += 1) {
    const item = pendingGroupRolls[i];
    rollOdometerGroup(
      item.groupRec,
      item.prevRaw,
      item.nextRaw,
      item.dir,
      item.align,
      allowAnimate
    );
  }

  for (let i = 0; i < pendingDigitRolls.length; i += 1) {
    const item = pendingDigitRolls[i];
    rollOdometerDigit(item.rec, item.prevDigit, item.nextDigit, item.dir, allowAnimate);
  }

  patchAttr(el, 'data-od-active', '1');
  patchAttr(el, 'data-od-value', nextStr);
  patchAttr(el, 'aria-label', nextStr);
  capsuleOdometerState.set(el, {
    active: true,
    text: nextStr,
    resetKey,
    groups,
    statics,
    numberGroups,
  });
  return true;
}

function isValidTtftSec(val) {
  return val != null && Number.isFinite(Number(val)) && Number(val) >= 0;
}

function findFallbackRecentStepTtft(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  const firstIdx = Number(steps[0]?.stepIndex ?? 0);
  const lastIdx = Number(steps[steps.length - 1]?.stepIndex ?? 0);
  if (firstIdx >= lastIdx) {
    for (let i = 0; i < steps.length; i += 1) {
      const candidate = steps[i]?.ttftSec;
      if (isValidTtftSec(candidate)) return Number(candidate);
    }
    return null;
  }
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const candidate = steps[i]?.ttftSec;
    if (isValidTtftSec(candidate)) return Number(candidate);
  }
  return null;
}

/**
 * Compute shared context ring + 1..5 capsule slot metric payload from telemetry & scoped conversation.
 */
export function buildCapsuleSlotContext(
  data,
  { scopedConv = null, overviewConv = null, ctxAgent = null, aggregated = null } = {}
) {
  if (!data) return { hasTelemetry: false };
  const activeConv = data.activeConversation || {};
  const overviewActive = overviewConv || scopedConv || aggregated || activeConv;
  const capActive = scopedConv || aggregated || activeConv || {};
  const ctx = ctxAgent?.context || overviewActive.context || activeConv.context || {};
  const limitTokens = Number(ctx.compactionLimitTokens || ctx.limitTokens || 256000);
  const totalTokens = Number(ctx.totalTokens || 0);
  const usedPct =
    limitTokens > 0 ? Math.min(100, +((totalTokens / limitTokens) * 100).toFixed(1)) : 0;
  const dashOffset = +(
    RING_CIRCUMFERENCE *
    (1 - Math.max(0, Math.min(100, usedPct)) / 100)
  ).toFixed(2);

  const isRunning = Boolean(aggregated?.isRunning || activeConv.isRunning);
  const convId = String(capActive.cascadeId || activeConv.cascadeId || '')
    .trim()
    .toLowerCase();
  const scopeId = String(scopedConv?.agentId || aggregated?.agentId || 'main');
  const conversationKey = convId ? `${convId}::${scopeId}` : '';
  const ctxAgentId = String(
    ctxAgent?.agentId || overviewActive.agentId || activeConv.agentId || 'main'
  );
  const contextKey = convId ? `${convId}::${ctxAgentId}` : '';
  const stepCount = Math.max(0, Number(capActive.stepCount ?? activeConv.stepCount ?? 0));

  // The all-agents scope resolves to the aggregate object. Individual agents own their readings.
  let fallbackConv = null;
  if (!scopedConv || scopedConv === aggregated) fallbackConv = activeConv;
  else if (scopedConv === activeConv) fallbackConv = aggregated;
  const rawTtft = capActive.latestTtftSec ?? fallbackConv?.latestTtftSec;
  const fallbackTtft = isValidTtftSec(rawTtft)
    ? Number(rawTtft)
    : capActive.lastKnownTtftSec ??
      findFallbackRecentStepTtft(capActive.recentSteps) ??
      fallbackConv?.lastKnownTtftSec ??
      findFallbackRecentStepTtft(fallbackConv?.recentSteps);
  const resolvedTtft = isValidTtftSec(fallbackTtft) ? Number(fallbackTtft) : null;

  const { latestTokPerSec, lastKnownTokPerSec } = capActive;
  const hasLatestTps = Number.isFinite(latestTokPerSec) && latestTokPerSec > 0;
  const tpsIsCarried = !hasLatestTps && Number.isFinite(lastKnownTokPerSec) && lastKnownTokPerSec > 0;

  const capInTok = Math.max(0, Number(capActive.inputTokens || 0));
  const capCacheTok = Math.max(0, Number(capActive.cacheReadTokens || 0));
  const capOutTok = Math.max(0, Number(capActive.outputTokens || 0));
  const sessionTokens =
    stepCount > 0 ||
    capActive.totalTokens != null ||
    capInTok + capCacheTok + capOutTok > 0
      ? Math.max(0, Number(capActive.totalTokens ?? capInTok + capCacheTok + capOutTok))
      : null;

  return {
    hasTelemetry: true,
    conversationKey,
    contextKey,
    stepCount,
    usedPct,
    dashOffset,
    isRunning,
    tps: hasLatestTps ? latestTokPerSec : tpsIsCarried ? lastKnownTokPerSec : null,
    tpsIsCarried,
    avgTps: capActive.avgTokPerSec ?? fallbackConv?.avgTokPerSec ?? null,
    ttft: resolvedTtft,
    stepCost: capActive.latestStepCostUsd ?? fallbackConv?.latestStepCostUsd ?? null,
    sessionCost: capActive.sessionCostUsd ?? fallbackConv?.sessionCostUsd ?? null,
    cacheHitPct:
      Number(capActive.stepCount || 0) > 0
        ? capActive.latestCacheHitPct ?? capActive.sessionCacheHitPct ?? null
        : null,
    latestPromptTokens: capActive.latestPromptTokens ?? null,
    sessionTokens,
  };
}

/**
 * Compute multi-session button state & normalized running conversation list.
 */
export function resolveMultiSessionCapsuleState(
  data,
  { agents = [], aggregated = null, latestTokPerSec = undefined, contextUsedPct = undefined } = {}
) {
  const rawRunningList = buildFallbackRunningConversations(data, {
    agents,
    aggregated,
    latestTokPerSec,
    contextUsedPct,
  });
  const runningCount = rawRunningList.length;
  const runningSubCount = rawRunningList.reduce(
    (acc, item) => acc + Number(item.runningSubagentCount || 0),
    0
  );
  const runningSwarmCount = rawRunningList.reduce(
    (acc, item) => acc + Number(item.runningSwarmCount || 0),
    0
  );
  const isPureSwarmSubs = runningSubCount > 0 && runningSwarmCount === runningSubCount;
  const hasWaiting = rawRunningList.some((item) => item.mainActivity?.phase === 'waiting');
  const multiBtnText =
    runningCount > 0
      ? runningSubCount > 0
        ? t(isPureSwarmSubs ? 'capsule.multiRunningWithSwarm' : 'capsule.multiRunningWithSubs', {
            count: runningCount,
            subs: runningSubCount,
          })
        : t('capsule.multiRunning', { count: runningCount })
      : t('capsule.multiZero');
  return {
    rawRunningList,
    runningCount,
    runningSubCount,
    runningSwarmCount,
    hasWaiting,
    multiBtnText,
  };
}

/**
 * Create a single reusable capsule metric slot node (`0..4`) with an optional SVG context ring.
 */
export function createCapsuleSlotNode(slotIndex, initialMetric) {
  const ringSvg = document.createElementNS(SVG_NS, 'svg');
  ringSvg.setAttribute('viewBox', '0 0 14 14');
  ringSvg.setAttribute('class', 'wm-ring-svg');
  ringSvg.setAttribute('aria-hidden', 'true');

  const ringTrack = document.createElementNS(SVG_NS, 'circle');
  ringTrack.setAttribute('cx', '7');
  ringTrack.setAttribute('cy', '7');
  ringTrack.setAttribute('r', String(RING_RADIUS));
  ringTrack.setAttribute('class', 'wm-ring-track');

  const ringFill = document.createElementNS(SVG_NS, 'circle');
  ringFill.setAttribute('cx', '7');
  ringFill.setAttribute('cy', '7');
  ringFill.setAttribute('r', String(RING_RADIUS));
  ringFill.setAttribute('class', 'wm-ring-fill');
  ringFill.setAttribute('stroke-dasharray', String(RING_CIRCUMFERENCE));
  ringFill.setAttribute('stroke-dashoffset', String(RING_CIRCUMFERENCE));

  ringSvg.appendChild(ringTrack);
  ringSvg.appendChild(ringFill);

  const isNone = initialMetric === 'none';
  const isCtx = initialMetric === 'context';
  const textSpan = h('span', {
    className: isCtx ? 'wm-slot-text wm-ctx-pct' : 'wm-slot-text',
    text: isNone
      ? ''
      : isCtx
        ? '--%'
        : initialMetric === 'tps'
          ? '-- t/s'
          : initialMetric === 'ttft'
            ? '--s'
            : '--%',
  });
  const el = h(
    'span',
    {
      className: isNone
        ? 'wm-cap-slot'
        : isCtx
          ? 'wm-cap-slot wm-ctx-seg'
          : initialMetric === 'tps'
            ? 'wm-cap-slot wm-seg-speed'
            : initialMetric === 'ttft'
              ? 'wm-cap-slot wm-seg-metric'
              : 'wm-cap-slot',
      hidden: isNone,
      'data-slot-idx': String(slotIndex),
      'data-metric': initialMetric,
      'data-vis-rank': isNone ? '' : String(slotIndex + 1),
    },
    isCtx ? [ringSvg, textSpan] : [textSpan]
  );

  return {
    el,
    ringSvg,
    ringFill,
    textSpan,
    ringMounted: isCtx,
    heldTtft: null,
  };
}

function isCapsuleSlotTextVisibleInLayout(layoutMode, visRank, metric) {
  if (layoutMode === 'compact') return visRank <= 2;
  if (layoutMode === 'minimal') return visRank <= 1;
  if (layoutMode === 'ring-only') return visRank <= 1 && metric !== 'context';
  return true;
}

/**
 * Patch 5 pre-allocated capsule slots and 4 separators in-place via `metricRegistry`.
 */
export function syncCapsuleSlotNodes(
  capsuleSlots,
  capsuleSeps,
  slotKeys,
  slotCtx,
  { odometer = undefined, layoutMode = 'wide' } = {}
) {
  let visRank = 0;
  const visRanks = [0, 0, 0, 0, 0];
  for (let i = 0; i < capsuleSlots.length; i += 1) {
    const slot = capsuleSlots[i];
    const metricKey = i < slotKeys.length ? slotKeys[i] : 'none';
    if (!slotCtx?.hasTelemetry || metricKey !== 'ttft') {
      slot.heldTtft = null;
    }
    let pres = resolveCapsuleMetricPresentation(metricKey, slotCtx, RING_CIRCUMFERENCE);
    if (metricKey === 'ttft' && slotCtx?.hasTelemetry) {
      const convKey = String(slotCtx.conversationKey || '');
      if (isValidTtftSec(slotCtx.ttft)) {
        slot.heldTtft = convKey ? { conversationKey: convKey, pres } : null;
      } else if (
        convKey &&
        slot.heldTtft &&
        slot.heldTtft.conversationKey === convKey &&
        (slotCtx.isRunning || Number(slotCtx.stepCount) > 0)
      ) {
        pres = { ...slot.heldTtft.pres, running: Boolean(slotCtx.isRunning) };
      } else {
        slot.heldTtft = null;
      }
    }
    if (pres.hidden) {
      clearCapsuleOdometerState(slot.textSpan);
      patchAttr(slot.el, 'hidden', true);
      patchAttr(slot.el, 'data-metric', 'none');
      patchAttr(slot.el, 'data-vis-rank', '');
      continue;
    }
    visRank += 1;
    visRanks[i] = visRank;
    patchAttr(slot.el, 'hidden', false);
    patchAttr(slot.el, 'data-metric', pres.metric);
    patchAttr(slot.el, 'data-vis-rank', String(visRank));
    patchAttr(slot.el, 'title', pres.title || null);

    if (pres.showRing && !slot.ringMounted) {
      slot.el.insertBefore(slot.ringSvg, slot.el.firstChild || slot.textSpan);
      slot.ringMounted = true;
    } else if (!pres.showRing && slot.ringMounted) {
      slot.ringSvg.remove();
      slot.ringMounted = false;
    }

    const toneCls =
      pres.toneClass || (pres.danger ? 'tone-danger' : pres.warn ? 'tone-warn' : '');
    const fullSegClass = `${pres.segClass}${pres.running ? ' state-running' : ''}${toneCls ? ` ${toneCls}` : ''}`;
    patchAttr(slot.el, 'class', fullSegClass);
    const fullTextClass = `${pres.textClass}${toneCls ? ` ${toneCls}` : ''}`;
    patchAttr(slot.textSpan, 'class', fullTextClass);
    const scopeResetKey =
      pres.metric === 'context'
        ? slotCtx?.contextKey || slotCtx?.conversationKey
        : slotCtx?.conversationKey;
    const convResetSuffix = scopeResetKey ? `::${scopeResetKey}` : '';
    patchCapsuleOdometerText(slot.textSpan, pres.text, {
      resetKey: `${pres.metric}${convResetSuffix}`,
      modernUi: odometer === false ? false : undefined,
      animate: isCapsuleSlotTextVisibleInLayout(layoutMode, visRank, pres.metric),
    });

    if (pres.showRing) {
      patchAttr(slot.ringFill, 'stroke-dashoffset', String(pres.dashOffset));
      patchClasses(slot.ringFill, {
        'is-empty': pres.ringEmpty === true,
        'tone-warn': pres.warn,
        'tone-danger': pres.danger,
      });
    }
  }

  for (let s = 0; s < capsuleSeps.length; s += 1) {
    const sepEl = capsuleSeps[s];
    const nextRank = visRanks[s + 1] || 0;
    const showSep = nextRank >= 2;
    patchAttr(sepEl, 'hidden', !showSep);
    patchAttr(sepEl, 'data-sep-for-rank', showSep ? String(nextRank) : '');
  }
}
