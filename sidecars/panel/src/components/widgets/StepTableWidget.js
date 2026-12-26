/**
 * @fileoverview Reusable Decoupled Step Table Widget (`StepTableWidget.js`).
 * Powers both `StepsDetailView` ("按步查看") and `SettingsStructureTab` live preview,
 * dynamically rendering 2..12 columns via `stepColumnRegistry.js`, turn rail + prompt
 * preview tooltips, and independent Main/Sub agent badges.
 */

import { defineComponent } from '../../core/component.js';
import {
  h,
  patchAttr,
  patchClasses,
  patchKeyedList,
  patchStyleVar,
  patchText,
  readElementAxisScale,
} from '../../core/domPatch.js';
import {
  buildStepAnomalyDiagnostic,
  buildStepCompactionDiagnostic,
  buildStepTimingDiagnostic,
  formatMetric,
  formatUsd,
  hasStepTimingData,
  resolveModelDisplayInfo,
  speedReasonText,
} from '../../core/formatters.js';
import { getStepSelectionKey } from '../../core/stepInspector.js';
import { getEffectiveLocale, t } from '../../i18n/index.js';
import { createSvgIcon, patchSvgIcon } from '../../icons/SvgIcon.js';
import {
  DEFAULT_STEP_COLUMN_KEYS,
  STEP_COLUMN_REGISTRY,
  isCompactionStepItem,
} from '../../registries/stepColumnRegistry.js';
import {
  formatAgentBadgeText,
  formatAgentLabel,
  getAgentBadgeClass,
  normalizeClientStepTokenComboFormat,
} from '../../store/telemetryStore.js';
import { parseStepTokenComboSegments } from '../../../shared/settings-normalization.mjs';

export function formatTurnPromptText(rawPrompt, { hasMedia = false, mediaOnly = false } = {}) {
  const text = String(rawPrompt || '').trim();
  if (mediaOnly || (!text && hasMedia)) return t('steps.turnMediaOnly');
  if (!text) return '';
  return hasMedia ? `${text} ${t('steps.turnMediaSuffix')}` : text;
}

const VIRTUAL_ROW_THRESHOLD = 80;
const VIRTUAL_OVERSCAN_ROWS = 16;
const VIRTUAL_REFILL_MARGIN = 6;
const MAX_ROW_POOL_SIZE = 96;
const FALLBACK_VIEWPORT_H = 560;
const BASE_SINGLE_ROW_H = 28;
const BASE_REASON_ROW_H = 42;
const SIZER_ROW_KEY = '__vsizer__';
const SPACER_TOP_KEY = '__vspacer_top__';
const SPACER_BOTTOM_KEY = '__vspacer_bottom__';

const RIGHT_ALIGNED_STEP_COLS = new Set([
  'tps',
  'ttft',
  'cache',
  'cost',
  'context',
  'tokens_in',
  'tokens_out',
  'cache_tokens',
  'tokens_combo',
  'tokens_io_cache',
  'tokens_custom',
]);

function estProportionalTextWidth(text) {
  const s = String(text || '');
  let w = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code > 0x2e7f) {
      w += 1.8;
    } else if (
      code === 105 || code === 108 || code === 73 || code === 116 || code === 102 ||
      code === 114 || code === 46 || code === 44 || code === 58 || code === 59 ||
      code === 45 || code === 47 || code === 32
    ) {
      w += 0.55;
    } else if (
      code === 109 || code === 119 || code === 77 || code === 87 || code === 71 ||
      code === 79 || code === 81 || code === 67
    ) {
      w += 1.32;
    } else {
      w += 1.0;
    }
  }
  return w;
}

function estTokenChars(val) {
  const n = Math.max(0, Number(val || 0));
  if (n >= 1_000_000) return n >= 10_000_000 ? 6.4 : 5.6;
  if (n >= 100_000) return 6.0;
  if (n >= 10_000) return 5.0;
  if (n >= 1_000) return 4.1;
  if (n >= 100) return 3.0;
  if (n >= 10) return 2.0;
  return 1.0;
}

function estCostWidth(st) {
  return estProportionalTextWidth(formatUsd(st?.costUsd, { precise: true }));
}

function estSegmentChars(seg, st) {
  const inTok = Math.max(0, Number(st?.inputTokens || 0));
  const cacheTok = Math.max(0, Number(st?.cacheReadTokens || 0));
  const outTok = Math.max(0, Number(st?.outputTokens || 0));
  const thinkTok = Math.max(0, Number(st?.thinkingTokens || 0));
  const respTok =
    st?.responseTokens != null
      ? Math.max(0, Number(st.responseTokens))
      : Math.max(0, outTok - thinkTok);
  switch (seg) {
    case 'context':
      return estTokenChars(st?.contextTokens ?? inTok + cacheTok + outTok);
    case 'in':
      return estTokenChars(inTok);
    case 'out':
      return estTokenChars(outTok);
    case 'cache':
      return estTokenChars(cacheTok);
    case 'think':
      return estTokenChars(thinkTok);
    case 'reply':
      return estTokenChars(respTok);
    case 'total':
    default:
      return estTokenChars(inTok + cacheTok + outTok);
  }
}

function resolveBadgeTextForStep(st) {
  return formatAgentBadgeText({
    agentKind:
      st?.agentKind ||
      (!st?.isSubagent ? 'main' : st?.isSideQuestion ? 'side_question' : 'subagent'),
    agentOrdinal:
      st?.agentOrdinal || (st?.isSideQuestion ? st?.sideIndex || 0 : st?.agentIndex || 0),
    isMain: !st?.isSubagent,
    isSideQuestion: Boolean(st?.isSideQuestion),
    sideIndex: st?.sideIndex || 0,
    index: st?.agentIndex || 0,
    badgeText: st?.agentBadge,
  });
}

function buildColumnSizerSpec(tableSteps, colKeys, wantedSet, cellCtx) {
  const firstStep = tableSteps[0] || {};
  const colSteps = {};
  const needStep = wantedSet.has('step');
  const needTime = wantedSet.has('time');
  const needModel = wantedSet.has('model');
  const needTps = wantedSet.has('tps');
  const needTtft = wantedSet.has('ttft');
  const needDuration = wantedSet.has('duration');
  const needTokensCombo = wantedSet.has('tokens_combo');
  const needTokensIoCache = wantedSet.has('tokens_io_cache');
  const needTokensCustom = wantedSet.has('tokens_custom');
  const needInput = wantedSet.has('input_tokens');
  const needCacheTok = wantedSet.has('cache_tokens');
  const needOutput = wantedSet.has('output_tokens');
  const needCachePct = wantedSet.has('cache');
  const needCost = wantedSet.has('cost');
  const customSegs = needTokensCustom
    ? parseStepTokenComboSegments(cellCtx?.stepTokenComboFormat)
    : null;

  let bestStepNum = -1;
  let bestStepObj = firstStep;
  let bestTimeObj = null;
  const modelCandidates = needModel ? new Map() : null;
  let maxTpsVal = -1;
  let maxTpsObj = null;
  const reasonCandidates = needTps ? new Set() : null;
  let maxTtftVal = -1;
  let bestTtftObj = firstStep;
  let maxDurVal = -1;
  let bestDurObj = firstStep;
  let bestComboScore = -1;
  let bestComboObj = firstStep;
  let bestIoCacheScore = -1;
  let bestIoCacheObj = firstStep;
  let bestCustomScore = -1;
  let bestCustomObj = firstStep;
  let maxInputVal = -1;
  let bestInputObj = firstStep;
  let maxCacheTokVal = -1;
  let bestCacheTokObj = firstStep;
  let maxOutputVal = -1;
  let bestOutputObj = firstStep;
  let bestCachePctScore = -1;
  let bestCachePctObj = firstStep;
  let bestCostScore = -1;
  let bestCostObj = firstStep;

  let bestBadgeText = '';
  let bestBadgeWidth = -1;
  let bestBadgeClass = '';
  let hasBoldFirstCol = false;
  const badgeCandidates = cellCtx?.showAgentBadge ? new Set() : null;

  for (let i = 0; i < tableSteps.length; i++) {
    const st = tableSteps[i];
    if (!st || typeof st !== 'object') continue;

    if (!hasBoldFirstCol && (isCompactionStepItem(st) || Number(st?.anomaly?.count) > 0)) {
      hasBoldFirstCol = true;
    }

    if (badgeCandidates) {
      const bKey = `${st.agentKind || ''}|${st.isSubagent ? 1 : 0}|${st.isSideQuestion ? 1 : 0}|${st.agentOrdinal || 0}|${st.sideIndex || 0}|${st.agentIndex || 0}|${st.agentBadge || ''}`;
      if (!badgeCandidates.has(bKey)) {
        badgeCandidates.add(bKey);
        const text = resolveBadgeTextForStep(st);
        const bw = estProportionalTextWidth(text);
        if (bw > bestBadgeWidth) {
          bestBadgeWidth = bw;
          bestBadgeText = text;
          bestBadgeClass = getAgentBadgeClass(st.agentIndex || 0, !st.isSubagent);
        }
      }
    }

    if (needStep) {
      const idxNum = Number(st.stepIndex) || 0;
      if (idxNum > bestStepNum) {
        bestStepNum = idxNum;
        bestStepObj = st;
      }
    }

    if (needTime && !bestTimeObj && Number(st.createdAtMs || 0) > 0) {
      bestTimeObj = st;
    }

    if (modelCandidates) {
      const mKey = `${st.baseModelShort || st.modelShort || ''}|${st.baseModelLabel || st.modelLabel || ''}|${st.baseModelUpstream || st.modelUpstream || ''}|${st.rawModel || ''}|${st.isCompactionStep ? 1 : 0}`;
      if (!modelCandidates.has(mKey)) {
        modelCandidates.set(mKey, st);
      }
    }

    if (needTps) {
      const tpsVal = Number(st.tokPerSec);
      if (Number.isFinite(tpsVal) && tpsVal >= 0) {
        const tpsScore =
          (tpsVal >= 100 ? String(Math.round(tpsVal)).length : tpsVal.toFixed(1).length) * 1e6 +
          tpsVal;
        if (tpsScore > maxTpsVal) {
          maxTpsVal = tpsScore;
          maxTpsObj = st;
        }
      }
      if (st.selectedSpeedReason) {
        reasonCandidates.add(st.selectedSpeedReason);
      }
    }

    if (needTtft) {
      const v = Number(st.ttftSec);
      if (Number.isFinite(v) && v >= 0) {
        const score = estProportionalTextWidth(formatMetric(v, 's')) * 1e6 + v;
        if (score > maxTtftVal) {
          maxTtftVal = score;
          bestTtftObj = st;
        }
      }
    }

    if (needDuration) {
      const v = Number(st.totalDurationSec ?? st.streamDurationSec);
      if (Number.isFinite(v) && v >= 0) {
        const score = estProportionalTextWidth(formatMetric(v, 's')) * 1e6 + v;
        if (score > maxDurVal) {
          maxDurVal = score;
          bestDurObj = st;
        }
      }
    }

    if (needTokensCombo) {
      const inTok = Math.max(0, Number(st.inputTokens || 0));
      const cacheTok = Math.max(0, Number(st.cacheReadTokens || 0));
      const outTok = Math.max(0, Number(st.outputTokens || 0));
      const thinkTok = Math.max(0, Number(st.thinkingTokens || 0));
      const respTok =
        st.responseTokens != null
          ? Math.max(0, Number(st.responseTokens))
          : Math.max(0, outTok - thinkTok);
      const ctxTok = Math.max(0, Number(st.contextTokens ?? inTok + cacheTok + outTok));
      const score =
        (estTokenChars(ctxTok) + estTokenChars(thinkTok) + estTokenChars(respTok)) * 1e9 +
        ctxTok;
      if (score > bestComboScore) {
        bestComboScore = score;
        bestComboObj = st;
      }
    }

    if (needTokensIoCache) {
      const inTok = Math.max(0, Number(st.inputTokens || 0));
      const outTok = Math.max(0, Number(st.outputTokens || 0));
      const cacheTok = Math.max(0, Number(st.cacheReadTokens || 0));
      const score =
        (estTokenChars(inTok) + estTokenChars(outTok) + estTokenChars(cacheTok)) * 1e9 +
        cacheTok;
      if (score > bestIoCacheScore) {
        bestIoCacheScore = score;
        bestIoCacheObj = st;
      }
    }

    if (needTokensCustom && customSegs) {
      let chars = 0;
      for (let s = 0; s < customSegs.length; s++) {
        chars += estSegmentChars(customSegs[s], st);
      }
      if (chars > bestCustomScore) {
        bestCustomScore = chars;
        bestCustomObj = st;
      }
    }

    if (needInput) {
      const v = Math.max(0, Number(st.inputTokens || 0));
      const score = estTokenChars(v) * 1e9 + v;
      if (score > maxInputVal) {
        maxInputVal = score;
        bestInputObj = st;
      }
    }

    if (needCacheTok) {
      const v = Math.max(0, Number(st.cacheReadTokens || 0));
      const score = estTokenChars(v) * 1e9 + v;
      if (score > maxCacheTokVal) {
        maxCacheTokVal = score;
        bestCacheTokObj = st;
      }
    }

    if (needOutput) {
      const v = Math.max(0, Number(st.outputTokens || 0));
      const score = estTokenChars(v) * 1e9 + v;
      if (score > maxOutputVal) {
        maxOutputVal = score;
        bestOutputObj = st;
      }
    }

    if (needCachePct) {
      const pct = Number(st.cacheHitPct ?? 0);
      const hasDec = pct > 0 && pct < 100 && Math.abs(pct - Math.round(pct)) > 1e-6;
      const score = pct >= 100 ? 4 : hasDec ? (pct >= 10 ? 5 : 4) : pct >= 10 ? 3 : 2;
      if (score > bestCachePctScore) {
        bestCachePctScore = score;
        bestCachePctObj = st;
      }
    }

    if (needCost) {
      const c = Number(st.costUsd);
      const score = estCostWidth(st) * 1e6 + (Number.isFinite(c) && c > 0 ? c : 0);
      if (score > bestCostScore) {
        bestCostScore = score;
        bestCostObj = st;
      }
    }
  }

  if (needStep) colSteps.step = bestStepObj;
  if (needTime) colSteps.time = bestTimeObj || firstStep;
  if (needModel && modelCandidates) {
    let bestModelWidth = -1;
    let bestModelObj = firstStep;
    for (const cand of modelCandidates.values()) {
      const disp = resolveModelDisplayInfo(cand, cellCtx?.displaySettings, { fallback: '—' });
      const w = estProportionalTextWidth(disp.baseText || '');
      if (w > bestModelWidth) {
        bestModelWidth = w;
        bestModelObj = cand;
      }
    }
    colSteps.model = bestModelObj;
  }
  if (needTps) {
    let longestReasonKey = null;
    let longestReasonWidth = 0;
    if (reasonCandidates) {
      for (const rk of reasonCandidates) {
        const txt = speedReasonText(rk);
        const w = txt ? estProportionalTextWidth(txt) : 0;
        if (w > longestReasonWidth) {
          longestReasonWidth = w;
          longestReasonKey = rk;
        }
      }
    }
    colSteps.tps = {
      ...(maxTpsObj || firstStep),
      tokPerSec: maxTpsObj ? maxTpsObj.tokPerSec : firstStep.tokPerSec,
      selectedSpeedReason: longestReasonKey,
    };
  }
  if (needTtft) colSteps.ttft = bestTtftObj;
  if (needDuration) colSteps.duration = bestDurObj;
  if (needTokensCombo) colSteps.tokens_combo = bestComboObj;
  if (needTokensIoCache) colSteps.tokens_io_cache = bestIoCacheObj;
  if (needTokensCustom) colSteps.tokens_custom = bestCustomObj;
  if (needInput) colSteps.input_tokens = bestInputObj;
  if (needCacheTok) colSteps.cache_tokens = bestCacheTokObj;
  if (needOutput) colSteps.output_tokens = bestOutputObj;
  if (needCachePct) colSteps.cache = bestCachePctObj;
  if (needCost) colSteps.cost = bestCostObj;

  const sigParts = colKeys.map((colKey) => {
    const st = colSteps[colKey] || firstStep;
    return `${colKey}=${STEP_COLUMN_REGISTRY[colKey].sigPart(st, cellCtx)}`;
  });
  return {
    colSteps,
    badgeText: bestBadgeText,
    badgeClass: bestBadgeClass,
    hasBoldFirstCol,
    sig: `sizer:${bestBadgeText}:${hasBoldFirstCol ? 1 : 0}:${sigParts.join('|')}`,
  };
}

export const StepTableWidget = defineComponent({
  name: 'StepTableWidget',
  setup({ props, onCleanup }) {
    const standalone = Boolean(props.standalone);
    const scrollViewport = props.scrollViewport;
    const interactiveBadges = props.interactiveBadges !== false;
    const onSelectAgentScopes =
      typeof props.onSelectAgentScopes === 'function' ? props.onSelectAgentScopes : null;
    const onVirtualHeightChange =
      typeof props.onVirtualHeightChange === 'function' ? props.onVirtualHeightChange : null;
    const onSortChange =
      typeof props.onSortChange === 'function' ? props.onSortChange : null;

    const stepsTheadRow = h('tr');
    const stepsThead = h('thead', {}, [stepsTheadRow]);
    const stepsTbody = h('tbody');

    function syncTableHeaderColumns(colKeys, headerCtx = {}) {
      const locale = getEffectiveLocale();
      const fmtKey = normalizeClientStepTokenComboFormat(headerCtx?.stepTokenComboFormat);
      const activeSortKey = String(headerCtx?.sortKey || '');
      const activeSortDir = headerCtx?.sortDir === 'asc' || headerCtx?.sortDir === 'desc'
        ? headerCtx.sortDir
        : '';
      const ctx = { stepTokenComboFormat: fmtKey };
      patchKeyedList(stepsTheadRow, colKeys, {
        keyFn: (colKey) => colKey,
        sigFn: (colKey) => {
          const isSorted = activeSortKey === colKey && Boolean(activeSortDir);
          return `${locale}:${colKey}:${fmtKey}:${STEP_COLUMN_REGISTRY[colKey].thLabel(ctx)}:${onSortChange ? 1 : 0}:${isSorted ? activeSortDir : ''}`;
        },
        createRow: (colKey) => {
          const labelSpan = h('span', {
            className: 'step-th-label',
            text: STEP_COLUMN_REGISTRY[colKey].thLabel(ctx),
          });
          const sortIcon = createSvgIcon('chevron-down', {
            size: 10,
            className: 'step-sort-icon',
          });
          patchAttr(sortIcon, 'hidden', true);
          const innerWrap = h('span', { className: 'step-th-inner' }, [labelSpan, sortIcon]);
          const th = h('th', {}, [innerWrap]);
          return { el: th, refs: { th, labelSpan, sortIcon } };
        },
        updateRow: (refs, colKey) => {
          const labelText = STEP_COLUMN_REGISTRY[colKey].thLabel(ctx);
          patchText(refs.labelSpan, labelText);
          const sortable = Boolean(
            onSortChange && typeof STEP_COLUMN_REGISTRY[colKey]?.sortValue === 'function'
          );
          const isSorted = sortable && activeSortKey === colKey && Boolean(activeSortDir);
          patchClasses(refs.th, {
            'is-sortable': sortable,
            'is-sorted': isSorted,
            'is-right': RIGHT_ALIGNED_STEP_COLS.has(colKey),
          });
          patchAttr(refs.th, 'data-col', colKey);
          patchAttr(refs.th, 'tabindex', sortable ? '0' : null);
          refs.th.onkeydown = sortable ? (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              refs.th.onclick();
            }
          } : null;
          patchAttr(
            refs.th,
            'aria-sort',
            isSorted ? (activeSortDir === 'asc' ? 'ascending' : 'descending') : sortable ? 'none' : null
          );
          patchAttr(
            refs.th,
            'title',
            sortable ? t('steps.sortClickTip', { col: labelText }) : null
          );
          patchAttr(refs.sortIcon, 'hidden', !isSorted);
          if (isSorted) {
            patchSvgIcon(refs.sortIcon, activeSortDir === 'asc' ? 'chevron-up' : 'chevron-down');
          }
          refs.th.onclick = sortable
            ? () => {
                const defaultDir = STEP_COLUMN_REGISTRY[colKey]?.defaultSortDir || 'desc';
                let nextKey = colKey;
                let nextDir = defaultDir;
                if (activeSortKey === colKey) {
                  if (activeSortDir === defaultDir) {
                    nextDir = defaultDir === 'desc' ? 'asc' : 'desc';
                  } else {
                    nextKey = '';
                    nextDir = '';
                  }
                }
                onSortChange(nextKey, nextDir);
              }
            : null;
        },
      });
    }

    syncTableHeaderColumns(DEFAULT_STEP_COLUMN_KEYS);

    const stepsTableEl = h('table', { className: 'data-table steps-data-table' }, [
      stepsThead,
      stepsTbody,
    ]);
    const stepsTablePane = h('div', { className: 'table-viewport is-step-table' }, [stepsTableEl]);
    const scrollEl = scrollViewport || stepsTablePane;

    const turnTipEl = h('div', {
      className: 'turn-prompt-tip',
      role: 'tooltip',
      hidden: true,
    });
    const hideTurnTip = () => {
      patchAttr(turnTipEl, 'hidden', true);
      if (turnTipEl.style) {
        turnTipEl.style.maxHeight = '';
        turnTipEl.style.maxWidth = '';
      }
    };

    const anomalyTipStepEl = h('span', { className: 'step-anomaly-tip-step text-mono', hidden: true });
    const anomalyTipTitleTextEl = h('span', { className: 'step-anomaly-tip-title-text' });
    const anomalyTipTitleEl = h('div', { className: 'step-anomaly-tip-title' }, [
      anomalyTipStepEl,
      anomalyTipTitleTextEl,
    ]);
    const anomalyTipSubEl = h('div', { className: 'step-anomaly-tip-sub text-mono', hidden: true });
    const anomalyTipHeadEl = h('div', { className: 'step-anomaly-tip-head' }, [
      anomalyTipTitleEl,
      anomalyTipSubEl,
    ]);
    const anomalyTipListEl = h('div', { className: 'step-anomaly-tip-list' });
    const anomalyTipHintEl = h('div', { className: 'step-anomaly-tip-hint', hidden: true });
    const anomalyTipEl = h(
      'div',
      {
        className: 'step-anomaly-tip',
        role: 'tooltip',
        hidden: true,
      },
      [anomalyTipHeadEl, anomalyTipListEl, anomalyTipHintEl]
    );
    let activeAnomalyRow = null;
    const hideAnomalyTip = () => {
      activeAnomalyRow = null;
      patchAttr(anomalyTipEl, 'hidden', true);
      patchClasses(anomalyTipEl, { 'is-scrollable': false, 'is-constrained': false });
      if (anomalyTipEl.scrollTop) anomalyTipEl.scrollTop = 0;
      if (anomalyTipEl.style) {
        anomalyTipEl.style.maxHeight = '';
        anomalyTipEl.style.maxWidth = '';
      }
    };
    const isPointerMovingIntoAnomalyTip = (event) => {
      const target = event?.relatedTarget;
      return Boolean(target && (target === anomalyTipEl || anomalyTipEl.contains?.(target)));
    };

    const standaloneHostEl = standalone
      ? h('div', { className: 'step-table-preview-host' }, [
          stepsTablePane,
          turnTipEl,
          anomalyTipEl,
        ])
      : null;

    let boundsContainerGetter =
      typeof props.getBoundsEl === 'function'
        ? props.getBoundsEl
        : () => standaloneHostEl || stepsTablePane;

    function setBoundsElGetter(fn) {
      if (typeof fn === 'function') {
        boundsContainerGetter = fn;
      }
    }

    function isTableHidden() {
      for (let cur = stepsTablePane; cur; cur = cur.parentNode) {
        if (cur.hasAttribute?.('hidden')) return true;
      }
      return false;
    }

    function positionFloatingTip(tipEl, anchorEl) {
      const boundsEl = boundsContainerGetter?.();
      if (
        !boundsEl ||
        typeof boundsEl.getBoundingClientRect !== 'function' ||
        typeof anchorEl?.getBoundingClientRect !== 'function'
      ) {
        return;
      }
      const panelRect = boundsEl.getBoundingClientRect();
      const anchorRect = anchorEl.getBoundingClientRect();
      if (!(panelRect.width > 0 && panelRect.height > 0)) return;
      const viewportRect = scrollViewport?.getBoundingClientRect?.() || panelRect;
      const visibleTop = Math.max(panelRect.top, viewportRect.top);
      const visibleBottom = Math.min(panelRect.bottom, viewportRect.bottom);
      const visibleLeft = Math.max(panelRect.left, viewportRect.left);
      const visibleRight = Math.min(panelRect.right, viewportRect.right);
      if (visibleBottom <= visibleTop || visibleRight <= visibleLeft) {
        patchAttr(tipEl, 'hidden', true);
        return;
      }
      if (tipEl.style) {
        tipEl.style.maxHeight = '';
        tipEl.style.maxWidth = '';
      }
      if (tipEl === anomalyTipEl) {
        patchClasses(anomalyTipEl, { 'is-scrollable': false, 'is-constrained': false });
      }
      const scaleX = readElementAxisScale(boundsEl, 'x', null, panelRect);
      const scaleY = readElementAxisScale(boundsEl, 'y', null, panelRect);
      const visTop = (visibleTop - panelRect.top) / scaleY;
      const visBottom = (visibleBottom - panelRect.top) / scaleY;
      const visLeft = (visibleLeft - panelRect.left) / scaleX;
      const visRight = (visibleRight - panelRect.left) / scaleX;
      const availVisW = Math.max(80, Math.floor(visRight - visLeft - 14));
      const availVisH = Math.max(36, Math.floor(visBottom - visTop - 8));
      const naturalW = tipEl.offsetWidth || 220;
      if (tipEl.style && naturalW > availVisW) {
        tipEl.style.maxWidth = `${availVisW}px`;
      }
      let naturalH =
        Math.max(Number(tipEl.scrollHeight || 0), Number(tipEl.offsetHeight || 0)) || 56;
      if (tipEl === anomalyTipEl && naturalH > availVisH) {
        patchClasses(anomalyTipEl, { 'is-constrained': true });
        if (tipEl.style && availVisW > 300) {
          tipEl.style.maxWidth = `${Math.min(availVisW, 440)}px`;
        }
        naturalH =
          Math.max(Number(tipEl.scrollHeight || 0), Number(tipEl.offsetHeight || 0)) || naturalH;
      }
      if (tipEl.style && naturalH > availVisH) {
        tipEl.style.maxHeight = `${availVisH}px`;
        if (tipEl === anomalyTipEl && naturalH > availVisH + 1) {
          patchClasses(anomalyTipEl, { 'is-scrollable': true });
        }
      }
      const tipW = Math.min(tipEl.offsetWidth || naturalW, availVisW);
      const tipH = Math.min(tipEl.offsetHeight || naturalH, availVisH);
      const anchorTop = (anchorRect.top - panelRect.top) / scaleY;
      const anchorBottom = (anchorRect.bottom - panelRect.top) / scaleY;
      const anchorLeft = (anchorRect.left - panelRect.left) / scaleX;
      const spaceBelow = visBottom - anchorBottom;
      const spaceAbove = anchorTop - visTop;
      const placeAbove = spaceBelow < Math.min(tipH, availVisH) + 10 && spaceAbove > spaceBelow;
      const tipTop = placeAbove ? anchorTop - tipH - 5 : anchorBottom + 5;
      const topPx = Math.round(Math.max(visTop + 4, Math.min(tipTop, visBottom - tipH - 4)));
      const minLeft = Math.round(visLeft + 6);
      const maxLeft = Math.max(minLeft, Math.round(visRight - tipW - 8));
      const leftPx = Math.min(maxLeft, Math.max(minLeft, Math.round(anchorLeft)));
      tipEl.style.top = `${topPx}px`;
      tipEl.style.left = `${leftPx}px`;
    }

    function showTurnTip(anchorCell, promptText) {
      const text = String(promptText || '').trim();
      if (!anchorCell || !text) {
        hideTurnTip();
        return;
      }
      hideAnomalyTip();
      patchText(turnTipEl, text);
      patchAttr(turnTipEl, 'hidden', false);
      positionFloatingTip(turnTipEl, anchorCell);
    }

    function showAnomalyTip(anchorEl, diag) {
      if (!anchorEl || !diag || !diag.title) {
        hideAnomalyTip();
        return;
      }
      hideTurnTip();
      activeAnomalyRow =
        String(anchorEl.tagName || '').toUpperCase() === 'TR'
          ? anchorEl
          : anchorEl.parentNode || anchorEl;
      patchClasses(anomalyTipEl, {
        'is-danger': diag.severity === 'danger',
        'is-compaction': diag.severity === 'compaction',
        'is-timing': diag.severity === 'timing',
      });
      const stepBadge = String(diag.stepBadge || '');
      patchAttr(anomalyTipStepEl, 'hidden', !stepBadge);
      patchText(anomalyTipStepEl, stepBadge);
      patchText(anomalyTipTitleTextEl, diag.title);
      patchAttr(anomalyTipSubEl, 'hidden', !diag.sub);
      if (diag.sub) patchText(anomalyTipSubEl, diag.sub);

      while (anomalyTipListEl.firstChild) {
        anomalyTipListEl.removeChild(anomalyTipListEl.firstChild);
      }
      const rows = Array.isArray(diag.rows) ? diag.rows : [];
      for (const row of rows) {
        const hasKvValue = row.value !== undefined && row.value !== null && row.value !== '';
        const lineEl = hasKvValue
          ? h(
              'div',
              { className: `step-anomaly-tip-row is-kv${row.danger ? ' is-danger' : ''}` },
              [
                h('span', { className: 'step-anomaly-tip-k', text: row.text }),
                h('span', {
                  className: `step-anomaly-tip-v text-mono${row.toneClass ? ` ${row.toneClass}` : ''}`,
                  text: row.value,
                }),
              ]
            )
          : h('div', {
              className: `step-anomaly-tip-row${row.danger ? ' is-danger' : ''}`,
              text: row.text,
            });
        const itemChildren = [lineEl];
        if (row.detail) {
          itemChildren.push(
            h('div', {
              className:
                row.mono === false
                  ? 'step-anomaly-tip-detail'
                  : 'step-anomaly-tip-detail text-mono',
              text: row.detail,
            })
          );
        }
        anomalyTipListEl.appendChild(h('div', { className: 'step-anomaly-tip-item' }, itemChildren));
      }
      patchAttr(anomalyTipListEl, 'hidden', rows.length === 0);

      patchAttr(anomalyTipHintEl, 'hidden', !diag.hint);
      if (diag.hint) patchText(anomalyTipHintEl, diag.hint);

      patchAttr(anomalyTipEl, 'hidden', false);
      positionFloatingTip(anomalyTipEl, anchorEl);
    }

    const hoverRows = new WeakMap();
    const timingHoverRows = new WeakMap();
    let lastRenderedRows = null;
    let lastRenderOptions = '';
    let trackedCascadeId = null;
    let lastAbsorbedAllSteps = null;
    const seenStepKeys = new Set();
    const maxSeenStepByAgent = new Map();
    const activeEnterTimers = new Map();

    // Virtualization state (activates transparently only when !standalone && rowCount > 80)
    let activeDataset = null;
    let renderedSliceStart = -1;
    let renderedSliceEnd = -1;
    let renderedTopSpacerH = -1;
    let renderedBottomSpacerH = -1;
    let scrollRafId = 0;
    let calibrateRafId = 0;
    let lastFontScale = 1;
    let pendingFontScaleAnchor = null;
    let calibratedSingleRowH = 0;
    let calibratedReasonRowH = 0;
    let lockedColKey = '';
    let lockedPaneWidth = 0;
    const rowPool = [];

    function computeColLockKey(ds) {
      if (!ds?.isVirtualized) return '';
      return `${ds.locale}:${ds.colOrderSig}:${lastFontScale}:${ds.showAgentBadge ? 1 : 0}:${ds.railActive ? 1 : 0}:${ds.sortKey || ''}:${ds.sortDir || ''}:${ds.sizerSpec?.sig || ''}`;
    }

    function unlockColumnWidths() {
      lockedColKey = '';
      lockedPaneWidth = 0;
      patchClasses(stepsTableEl, { 'is-cols-locked': false });
      if (stepsTableEl.style) {
        stepsTableEl.style.minWidth = '';
      }
      const ths = stepsTheadRow.children || [];
      for (let i = 0; i < ths.length; i++) {
        if (ths[i]?.style) ths[i].style.width = '';
      }
    }

    function lockColumnWidthsIfNeeded() {
      if (!activeDataset?.isVirtualized) return;
      const paneW = Number(stepsTablePane.clientWidth || 0);
      if (paneW <= 0) return;
      const nextKey = computeColLockKey(activeDataset);
      if (lockedColKey === nextKey && Math.abs(paneW - lockedPaneWidth) < 1) return;

      const ths = stepsTheadRow.children || [];
      const colCount = activeDataset.colKeys.length;
      if (ths.length !== colCount) return;

      // Release fixed layout momentarily if stale so browser resolves natural widths from sizer + header
      if (stepsTableEl.classList?.contains('is-cols-locked')) {
        unlockColumnWidths();
      }

      const scaleX = readElementAxisScale(stepsTablePane, 'x');
      const widths = [];
      for (let i = 0; i < colCount; i++) {
        const w = Number(ths[i]?.getBoundingClientRect?.()?.width || 0) / scaleX;
        if (!Number.isFinite(w) || w <= 0) return;
        widths.push(w);
      }
      const tableW = Number(stepsTableEl.getBoundingClientRect?.()?.width || 0) / scaleX;
      if (!Number.isFinite(tableW) || tableW <= 0) return;

      for (let i = 0; i < colCount; i++) {
        if (ths[i]?.style) {
          ths[i].style.width = `${widths[i].toFixed(2)}px`;
        }
      }
      if (stepsTableEl.style) {
        stepsTableEl.style.minWidth = tableW > paneW + 0.5 ? `${tableW.toFixed(2)}px` : '';
      }
      patchClasses(stepsTableEl, { 'is-cols-locked': true });
      lockedColKey = nextKey;
      lockedPaneWidth = paneW;
    }

    function readUiFontScale() {
      try {
        if (typeof getComputedStyle === 'function') {
          const target =
            stepsTableEl || (typeof document !== 'undefined' ? document.documentElement : null);
          if (target) {
            const raw = getComputedStyle(target)?.getPropertyValue?.('--ui-font-scale');
            const parsed = Number.parseFloat(raw);
            if (Number.isFinite(parsed) && parsed >= 0.5 && parsed <= 2.5) {
              return parsed;
            }
          }
        }
      } catch {
        // Fallback to default scale in headless/mock environments.
      }
      return 1;
    }

    function getEstRowHeights() {
      const single =
        calibratedSingleRowH > 0
          ? calibratedSingleRowH
          : Math.round(BASE_SINGLE_ROW_H * lastFontScale);
      const reason =
        calibratedReasonRowH > 0
          ? calibratedReasonRowH
          : Math.round(BASE_REASON_ROW_H * lastFontScale);
      return { single, reason };
    }

    function buildRowTops(n, hasReasonFlags) {
      const { single, reason } = getEstRowHeights();
      const tops = new Float64Array(n + 1);
      let acc = 0;
      for (let i = 0; i < n; i++) {
        tops[i] = acc;
        acc += hasReasonFlags && hasReasonFlags[i] ? reason : single;
      }
      tops[n] = acc;
      return { rowTops: tops, totalBodyH: acc };
    }

    function findRowIndexAtOffset(rowTops, n, offset) {
      if (n <= 0 || offset <= 0) return 0;
      if (offset >= rowTops[n - 1]) return n - 1;
      let lo = 0;
      let hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (rowTops[mid] <= offset) lo = mid;
        else hi = mid - 1;
      }
      return lo;
    }

    function readBodyViewport() {
      const height = scrollEl.clientHeight || FALLBACK_VIEWPORT_H;
      if (scrollViewport) {
        // The rect difference accounts for scrollTop and for content above the table.
        const viewportRect = scrollEl.getBoundingClientRect?.();
        const bodyRect = stepsTbody.getBoundingClientRect?.();
        const scaleY = readElementAxisScale(scrollEl, 'y', stepsTablePane, viewportRect);
        const top =
          ((viewportRect?.top || 0) - (bodyRect?.top || 0)) / scaleY +
          (scrollEl.clientTop || 0);
        return { top, height };
      }
      const rawTheadH = stepsThead.getBoundingClientRect?.()?.height;
      const theadH =
        stepsThead.offsetHeight ||
        (rawTheadH > 0 ? rawTheadH / readElementAxisScale(stepsThead, 'y', stepsTablePane) : 0) ||
        getEstRowHeights().single;
      return { top: Math.max(0, (scrollEl.scrollTop || 0) - theadH), height };
    }

    function captureVisibleStepAnchor() {
      if (!activeDataset?.isVirtualized || !activeDataset.tableSteps?.length) return null;
      const curScrollTop = Number(scrollEl.scrollTop || 0);
      if (!(curScrollTop > 0)) return null;
      const { top } = readBodyViewport();
      if (!(top > 0)) return null;
      const { tableSteps, rowTops, cascadeId } = activeDataset;
      const idx = findRowIndexAtOffset(rowTops, tableSteps.length, top);
      const rowStart = rowTops[idx] || 0;
      const rowH = Math.max(1, (rowTops[idx + 1] || rowStart) - rowStart);
      return {
        idx,
        rowKey: getStepSelectionKey(tableSteps[idx], cascadeId),
        frac: Math.max(0, Math.min(1, (top - rowStart) / rowH)),
        lastSetScrollTop: null,
      };
    }

    function resolveAnchoredScrollTop(anchor, ds) {
      if (!anchor || !ds?.isVirtualized || !ds.rowTops || !ds.tableSteps?.length) return null;
      const { tableSteps, rowTops, cascadeId } = ds;
      let targetIdx = -1;
      if (
        anchor.idx >= 0 &&
        anchor.idx < tableSteps.length &&
        getStepSelectionKey(tableSteps[anchor.idx], cascadeId) === anchor.rowKey
      ) {
        targetIdx = anchor.idx;
      } else {
        for (let i = 0; i < tableSteps.length; i++) {
          if (getStepSelectionKey(tableSteps[i], cascadeId) === anchor.rowKey) {
            targetIdx = i;
            break;
          }
        }
      }
      if (targetIdx < 0) return null;
      const rowStart = rowTops[targetIdx] || 0;
      const rowH = Math.max(1, (rowTops[targetIdx + 1] || rowStart) - rowStart);
      const nextViewTop = rowStart + anchor.frac * rowH;
      // Compute offset dynamically from live DOM geometry so sibling cards resizing above the table stay aligned
      const curBodyOffset = scrollViewport
        ? Number(scrollEl.scrollTop || 0) - readBodyViewport().top
        : Number(
            stepsThead.offsetHeight ||
              stepsThead.getBoundingClientRect?.()?.height ||
              getEstRowHeights().single
          );
      return Math.max(0, Math.round((curBodyOffset + nextViewTop) * 100) / 100);
    }

    function syncFontScaleIfChanged() {
      const nextScale = readUiFontScale();
      if (Math.abs(nextScale - lastFontScale) < 0.005) return false;
      lastFontScale = nextScale;
      calibratedSingleRowH = 0;
      calibratedReasonRowH = 0;
      unlockColumnWidths();
      if (activeDataset?.isVirtualized) {
        const rebuilt = buildRowTops(activeDataset.tableSteps.length, activeDataset.hasReasonFlags);
        activeDataset.rowTops = rebuilt.rowTops;
        activeDataset.totalBodyH = rebuilt.totalBodyH;
      }
      return true;
    }

    function getStepRowIdentity(st, fallbackCascadeId) {
      const agentKey = String(
        st?.agentCascadeId || st?.agentId || st?.cascadeId || fallbackCascadeId || 'conv'
      );
      const stepNum = Number(st?.stepIndex);
      const rowKey = getStepSelectionKey(st, fallbackCascadeId);
      return { agentKey, stepNum, rowKey };
    }

    function absorbStepsIntoBaseline(stepList, fallbackCascadeId) {
      if (!Array.isArray(stepList)) return;
      for (const st of stepList) {
        if (!st || typeof st !== 'object') continue;
        const { agentKey, stepNum, rowKey } = getStepRowIdentity(st, fallbackCascadeId);
        seenStepKeys.add(rowKey);
        if (Number.isFinite(stepNum)) {
          const prevMax = maxSeenStepByAgent.get(agentKey);
          if (prevMax === undefined || stepNum > prevMax) {
            maxSeenStepByAgent.set(agentKey, stepNum);
          }
        }
      }
    }

    function clearRowEnterState(tr) {
      if (!tr) return;
      const timer = activeEnterTimers.get(tr);
      if (timer) {
        clearTimeout(timer);
        activeEnterTimers.delete(tr);
      }
      tr.onanimationend = null;
      patchClasses(tr, { 'is-step-entering': false });
    }

    function enterStepCell(event) {
      const { badge, prompt } = hoverRows.get(this);
      if (event?.target === badge) hideTurnTip();
      else showTurnTip(this, prompt);
    }

    function moveInStepCell(event) {
      const { badge } = hoverRows.get(this);
      if (event?.target === badge) hideTurnTip();
    }

    function buildStepRowDiagnostic(st, displaySettings, hasStepAnomaly, isCompactionRow) {
      if (hasStepAnomaly) {
        const diag = buildStepAnomalyDiagnostic(st);
        if (diag && isCompactionRow) {
          return {
            ...diag,
            hint: diag.hint
              ? `${diag.hint} · ${t('steps.compactionAnomalyHint')}`
              : t('steps.compactionAnomalyHint'),
          };
        }
        return diag;
      }
      if (isCompactionRow) {
        return buildStepCompactionDiagnostic(st, displaySettings);
      }
      return null;
    }

    function moveAlongTurnRail(event) {
      const { badge, prompt, rowDiagGetter, timingDiagGetter } = hoverRows.get(this);
      const rect = this.getBoundingClientRect?.();
      const scaleX = rect ? readElementAxisScale(this, 'x', null, rect) : 1;
      const relX = rect ? ((event?.clientX ?? 0) - rect.left) / scaleX : 0;
      if (event?.target !== badge && relX <= 18) {
        showTurnTip(this, prompt);
      } else {
        hideTurnTip();
        const diag = timingDiagGetter?.() || rowDiagGetter?.();
        if (diag) {
          showAnomalyTip(this, diag);
        } else {
          hideAnomalyTip();
        }
      }
    }

    function leaveStepCell(event) {
      const entry = hoverRows.get(this);
      hideTurnTip();
      if (entry?.rowDiagGetter && entry.tr && event?.relatedTarget && entry.tr.contains?.(event.relatedTarget)) {
        showAnomalyTip(entry.rowAnchorEl || this, entry.rowDiagGetter());
      } else if (entry?.timingDiagGetter && !isPointerMovingIntoAnomalyTip(event)) {
        hideAnomalyTip();
      }
    }

    function clearCellHover(cell) {
      if (!cell || !hoverRows.delete(cell)) return;
      cell.onmouseenter = null;
      cell.onmousemove = null;
      cell.onmouseleave = null;
    }

    function enterTimingCell() {
      const entry = timingHoverRows.get(this);
      if (!entry) return;
      const diag = entry.timingDiagGetter?.();
      if (diag) {
        showAnomalyTip(this, diag);
      }
    }

    function leaveTimingCell(event) {
      const entry = timingHoverRows.get(this);
      if (isPointerMovingIntoAnomalyTip(event)) {
        return;
      }
      if (
        entry?.rowDiagGetter &&
        entry.tr &&
        event?.relatedTarget &&
        entry.tr.contains?.(event.relatedTarget)
      ) {
        showAnomalyTip(entry.rowAnchorEl || entry.tr, entry.rowDiagGetter());
        return;
      }
      hideAnomalyTip();
    }

    function clearTimingCellHover(cell) {
      if (!cell || !timingHoverRows.delete(cell)) return;
      cell.onmouseenter = null;
      cell.onmouseleave = null;
    }

    function clearRowTimingHovers(refs) {
      if (!refs?.timingHoverTds) return;
      for (const td of refs.timingHoverTds) {
        clearTimingCellHover(td);
      }
      refs.timingHoverTds.clear();
    }

    function calibrateRowHeights() {
      calibrateRafId = 0;
      if (!activeDataset?.isVirtualized || isTableHidden()) return;
      if (!(stepsTablePane.clientHeight > 0) || !(scrollEl.clientHeight > 0)) return;
      lockColumnWidthsIfNeeded();
      const needSingle = calibratedSingleRowH <= 0;
      const needReason = calibratedReasonRowH <= 0 && activeDataset.hasAnyReason;
      if (!needSingle && !needReason) {
        pendingFontScaleAnchor = null;
        return;
      }

      const scaleY = readElementAxisScale(scrollEl, 'y', stepsTablePane);
      let measuredSingle = 0;
      let measuredReason = 0;
      // Measure contiguous run of normal rows to eliminate single-row subpixel/border-collapse drift.
      let runStartTop = 0;
      let runEndBottom = 0;
      let runCount = 0;
      let bestRunStride = 0;
      let bestRunCount = 0;

      const children = stepsTbody.children || [];
      for (let i = 0; i < children.length; i++) {
        const tr = children[i];
        if (!tr || tr.classList?.contains('step-vspacer') || tr.classList?.contains('step-vsizer')) {
          runCount = 0;
          continue;
        }
        const isReason = tr.dataset?.hasReason === '1';
        if (!isReason && needSingle) {
          const rect = tr.getBoundingClientRect?.();
          const rectH = Number(rect?.height || 0);
          const hVal = rectH > 0 ? rectH / scaleY : Number(tr.offsetHeight || 0);
          if (hVal >= 14 && hVal <= 120) {
            if (!measuredSingle) measuredSingle = hVal;
            if (rect && Number.isFinite(rect.top) && Number.isFinite(rect.bottom) && rect.bottom > rect.top) {
              if (runCount === 0) {
                runStartTop = rect.top;
              }
              runEndBottom = rect.bottom;
              runCount += 1;
              if (runCount > bestRunCount && runCount >= 2) {
                const stride = (runEndBottom - runStartTop) / runCount / scaleY;
                if (stride >= 14 && stride <= 120) {
                  bestRunCount = runCount;
                  bestRunStride = stride;
                }
              }
            }
          }
        } else {
          runCount = 0;
          if (isReason && needReason && !measuredReason) {
            const rectH = Number(tr.getBoundingClientRect?.()?.height || 0);
            const hVal = rectH > 0 ? rectH / scaleY : Number(tr.offsetHeight || 0);
            if (hVal >= 18 && hVal <= 160) measuredReason = hVal;
          }
        }
        if ((!needSingle || bestRunCount >= 12) && (!needReason || measuredReason > 0)) {
          break;
        }
      }

      if (bestRunStride > 0) {
        measuredSingle = bestRunStride;
      }

      let changed = false;
      if (measuredSingle > 0) {
        const prev = getEstRowHeights().single;
        calibratedSingleRowH = measuredSingle;
        if (Math.abs(measuredSingle - prev) >= 0.25) changed = true;
      }
      if (measuredReason > 0) {
        const prev = getEstRowHeights().reason;
        calibratedReasonRowH = measuredReason;
        if (Math.abs(measuredReason - prev) >= 0.25) changed = true;
      }

      if (changed && activeDataset) {
        const fsAnchor = pendingFontScaleAnchor;
        pendingFontScaleAnchor = null;
        const prevTops = activeDataset.rowTops;
        const anchorIdx = renderedSliceStart;
        const { top } = readBodyViewport();
        const rebuilt = buildRowTops(activeDataset.tableSteps.length, activeDataset.hasReasonFlags);
        activeDataset.rowTops = rebuilt.rowTops;
        activeDataset.totalBodyH = rebuilt.totalBodyH;
        const fsScrollTop = fsAnchor ? resolveAnchoredScrollTop(fsAnchor, activeDataset) : null;
        if (fsScrollTop !== null) {
          renderCurrentWindow({ force: true, anchorScrollTop: fsScrollTop });
        } else {
          const actualMountedEnd =
            anchorIdx >= 0 && renderedSliceEnd > anchorIdx
              ? prevTops[anchorIdx] + (rebuilt.rowTops[renderedSliceEnd] - rebuilt.rowTops[anchorIdx])
              : 0;
          // Adjust the spacer ahead of the mounted rows only while they cover the viewport top.
          const canAnchor = anchorIdx > 0 && (scrollViewport
            ? top >= prevTops[anchorIdx] && top < actualMountedEnd
            : scrollEl.scrollTop > 0);
          const delta = canAnchor ? rebuilt.rowTops[anchorIdx] - prevTops[anchorIdx] : 0;
          const anchorScrollTop = Math.abs(delta) >= 0.5
            ? Math.max(0, scrollEl.scrollTop + delta)
            : null;
          renderCurrentWindow({ force: true, anchorScrollTop });
        }
        onVirtualHeightChange?.();
      } else {
        pendingFontScaleAnchor = null;
      }
    }

    function scheduleCalibrateRowHeights() {
      if (!activeDataset?.isVirtualized) return;
      const needSingle = calibratedSingleRowH <= 0;
      const needReason = calibratedReasonRowH <= 0 && activeDataset.hasAnyReason;
      const paneW = Number(stepsTablePane.clientWidth || 0);
      const needColLock =
        !lockedColKey ||
        lockedColKey !== computeColLockKey(activeDataset) ||
        (paneW > 0 && Math.abs(paneW - lockedPaneWidth) >= 1);
      if (!needSingle && !needReason && !needColLock) return;
      if (calibrateRafId) return;
      if (typeof requestAnimationFrame === 'function') {
        calibrateRafId = requestAnimationFrame(calibrateRowHeights);
      } else {
        calibrateRowHeights();
      }
    }

    function renderCurrentWindow({ force = false, enteringRowKeys = null, anchorScrollTop = null } = {}) {
      const ds = activeDataset;
      if (!ds) return;
      const {
        tableSteps,
        cascadeId,
        colKeys,
        wantedSet,
        colOrderSig,
        locale,
        cellCtx,
        railActive,
        showAgentBadge,
        showStepTurnRail,
        useRootTurn,
        isVirtualized,
        hasReasonFlags,
        rowTops,
        totalBodyH,
        sizerSpec,
        effectiveScopes,
        formattedPrompts,
      } = ds;

      const n = tableSteps.length;
      let startIdx = 0;
      let endIdx = n;
      let topSpacerH = 0;
      let bottomSpacerH = 0;

      if (isVirtualized) {
        const { top, height } = readBodyViewport();
        const rawViewTop = anchorScrollTop === null ? top : top + anchorScrollTop - scrollEl.scrollTop;
        const viewTop = Math.min(rawViewTop, Math.max(0, totalBodyH - height));
        const viewBottom = viewTop + height;
        const firstVis = findRowIndexAtOffset(rowTops, n, viewTop);
        const lastVis = findRowIndexAtOffset(rowTops, n, viewBottom);

        if (
          !force &&
          renderedSliceStart >= 0 &&
          renderedSliceEnd > renderedSliceStart &&
          renderedSliceEnd <= n
        ) {
          const topSafe =
            renderedSliceStart === 0 || firstVis - renderedSliceStart >= VIRTUAL_REFILL_MARGIN;
          const bottomSafe =
            renderedSliceEnd === n || renderedSliceEnd - 1 - lastVis >= VIRTUAL_REFILL_MARGIN;
          if (topSafe && bottomSafe) {
            return;
          }
        }

        startIdx = Math.max(0, firstVis - VIRTUAL_OVERSCAN_ROWS);
        endIdx = Math.min(n, lastVis + 1 + VIRTUAL_OVERSCAN_ROWS);
        topSpacerH = +rowTops[startIdx].toFixed(2);
        bottomSpacerH = +Math.max(0, totalBodyH - rowTops[endIdx]).toFixed(2);

        if (
          !force &&
          startIdx === renderedSliceStart &&
          endIdx === renderedSliceEnd &&
          topSpacerH === renderedTopSpacerH &&
          bottomSpacerH === renderedBottomSpacerH
        ) {
          return;
        }
      }

      const getStepTurnIdx = (st) =>
        useRootTurn ? (st?.rootTurnIndex ?? st?.turnIndex) : st?.turnIndex;
      const getStepIsStart = (st) =>
        Boolean(useRootTurn ? (st?.isRootTurnStart ?? st?.isTurnStart) : st?.isTurnStart);
      const getStepIsLatest = (st) =>
        Boolean(useRootTurn ? (st?.isRootLatestTurn ?? st?.isLatestTurn) : st?.isLatestTurn);
      const getStepPrompt = (st) =>
        (useRootTurn
          ? (st?.rootTurnPromptClean ?? st?.rootTurnPrompt ?? st?.turnPromptClean ?? st?.turnPrompt)
          : (st?.turnPromptClean ?? st?.turnPrompt)) || '';
      const getStepHasMedia = (st) =>
        Boolean(useRootTurn ? (st?.rootTurnHasMedia ?? st?.turnHasMedia) : st?.turnHasMedia);
      const getStepMediaOnly = (st) =>
        Boolean(useRootTurn ? (st?.rootTurnMediaOnly ?? st?.turnMediaOnly) : st?.turnMediaOnly);

      function getTurnKeyAt(idx) {
        if (!showStepTurnRail || idx < 0 || idx >= n) return '';
        const st = tableSteps[idx];
        const tIdx = getStepTurnIdx(st);
        if (!Number.isInteger(tIdx) || tIdx <= 0) return '';
        return useRootTurn ? `root:${tIdx}` : `${st?.agentId || 'main'}:${tIdx}`;
      }

      function formattedTurnPrompt(st) {
        const raw = getStepPrompt(st);
        const hasMedia = getStepHasMedia(st);
        const mediaOnly = getStepMediaOnly(st);
        const cacheKey = `${mediaOnly ? 2 : hasMedia ? 1 : 0}:${raw}`;
        if (!formattedPrompts.has(cacheKey)) {
          formattedPrompts.set(cacheKey, formatTurnPromptText(raw, { hasMedia, mediaOnly }));
        }
        return formattedPrompts.get(cacheKey);
      }

      const windowItems = [];
      if (isVirtualized && sizerSpec) {
        windowItems.push({
          isSizer: true,
          isSpacer: false,
          rowKey: SIZER_ROW_KEY,
          sizerSpec,
        });
      }
      if (isVirtualized && topSpacerH > 0) {
        windowItems.push({
          isSizer: false,
          isSpacer: true,
          rowKey: SPACER_TOP_KEY,
          height: topSpacerH,
          colSpan: colKeys.length,
        });
      }

      for (let idx = startIdx; idx < endIdx; idx++) {
        const st = tableSteps[idx];
        const tKey = getTurnKeyAt(idx);
        const hasTurn = Boolean(tKey);
        const hasUp = hasTurn && getTurnKeyAt(idx - 1) === tKey;
        const hasDown = hasTurn && getTurnKeyAt(idx + 1) === tKey;
        windowItems.push({
          isSizer: false,
          isSpacer: false,
          st,
          logicalIdx: idx,
          isStripeEven: (idx & 1) === 1,
          hasReason: Boolean(hasReasonFlags && hasReasonFlags[idx]),
          rowKey: getStepSelectionKey(st, cascadeId),
          hasTurn,
          hasUp,
          hasDown,
          isStart: Boolean(hasTurn && (getStepIsStart(st) || !hasDown)),
          isLatest: hasTurn && getStepIsLatest(st),
          prompt: hasTurn ? formattedTurnPrompt(st) : '',
        });
      }

      if (isVirtualized && bottomSpacerH > 0) {
        windowItems.push({
          isSizer: false,
          isSpacer: true,
          rowKey: SPACER_BOTTOM_KEY,
          height: bottomSpacerH,
          colSpan: colKeys.length,
        });
      }

      patchKeyedList(stepsTbody, windowItems, {
        keyFn: (item) => item.rowKey,
        sigFn: (item) => {
          if (item.isSizer) {
            return `${locale}:${colOrderSig}:${showAgentBadge ? 1 : 0}:${railActive ? 1 : 0}:${item.sizerSpec.sig}`;
          }
          if (item.isSpacer) {
            return `spacer:${item.colSpan}:${item.height}`;
          }
          const { st } = item;
          const parts = colKeys
            .map((colKey) => STEP_COLUMN_REGISTRY[colKey].sigPart(st, cellCtx))
            .join('|');
          const badgeSig = showAgentBadge
            ? `${cellCtx.scopeSigKey}:${st.agentId || 'main'}:${st.agentBadge || ''}:${st.agentLabel || ''}`
            : '';
          const stripeSig = isVirtualized ? (item.isStripeEven ? 'E' : 'O') : 'N';
          const anomalySig = st.anomalySig || '';
          const compactSig = isCompactionStepItem(st) ? 'C' : '';
          return `${locale}:${colOrderSig}:${stripeSig}:${badgeSig}:${anomalySig}:${compactSig}:${railActive}:${item.hasTurn}:${item.hasUp}:${item.hasDown}:${item.isStart}:${item.isLatest}:${item.prompt}:${parts}`;
        },
        createRow: (item) => {
          if (item.isSizer) {
            const tr = h('tr', { className: 'step-vsizer', 'aria-hidden': 'true' });
            return {
              el: tr,
              refs: {
                isSizer: true,
                isSpacer: false,
                cellMap: new Map(),
                colOrderSig: '',
                agentBadgeEl: null,
              },
            };
          }
          if (item.isSpacer) {
            const td = h('td', {
              className: 'step-vspacer-cell',
              colspan: String(item.colSpan),
            });
            const tr = h('tr', { className: 'step-vspacer', 'aria-hidden': 'true' }, [td]);
            return { el: tr, refs: { isSizer: false, isSpacer: true, td } };
          }
          if (rowPool.length > 0) {
            return rowPool.pop();
          }
          const tr = h('tr');
          return {
            el: tr,
            refs: {
              isSizer: false,
              isSpacer: false,
              cellMap: new Map(),
              colOrderSig: '',
              railEl: null,
              agentBadgeEl: null,
              hoverTd: null,
              timingHoverTds: new Set(),
            },
          };
        },
        updateRow: (refs, item, _idx, tr) => {
          if (item.isSizer) {
            const spec = item.sizerSpec;
            patchClasses(tr, { 'has-bold-first': Boolean(spec.hasBoldFirstCol) });
            if (refs.colOrderSig !== colOrderSig) {
              for (const [oldColKey, entry] of refs.cellMap) {
                if (!wantedSet.has(oldColKey)) {
                  if (refs.agentBadgeEl?.parentNode === entry.innerEl) {
                    entry.innerEl.removeChild(refs.agentBadgeEl);
                  }
                  tr.removeChild(entry.td);
                  refs.cellMap.delete(oldColKey);
                }
              }
              const isNewSizer = refs.colOrderSig === '';
              for (let i = 0; i < colKeys.length; i++) {
                const colKey = colKeys[i];
                let entry = refs.cellMap.get(colKey);
                if (!entry) {
                  const created = STEP_COLUMN_REGISTRY[colKey].createCell();
                  patchAttr(created.td, 'data-col', colKey);
                  patchClasses(created.td, { 'is-right': RIGHT_ALIGNED_STEP_COLS.has(colKey) });
                  const innerEl = h('div', { className: 'step-vsizer-inner' });
                  while (created.td.firstChild) {
                    innerEl.appendChild(created.td.firstChild);
                  }
                  created.td.appendChild(innerEl);
                  entry = { td: created.td, refs: created.refs, innerEl };
                  refs.cellMap.set(colKey, entry);
                }
                if (isNewSizer) {
                  tr.appendChild(entry.td);
                } else {
                  const currentTd = tr.children[i] || null;
                  if (currentTd !== entry.td) tr.insertBefore(entry.td, currentTd);
                }
              }
              refs.colOrderSig = colOrderSig;
            }
            for (const colKey of colKeys) {
              const entry = refs.cellMap.get(colKey);
              const probeStep = spec.colSteps[colKey] || tableSteps[0];
              if (entry && probeStep) {
                STEP_COLUMN_REGISTRY[colKey].updateCell(entry.refs, probeStep, cellCtx);
              }
            }
            const firstColKey = colKeys[0];
            const firstInner = firstColKey ? refs.cellMap.get(firstColKey)?.innerEl || null : null;
            const showSizerBadge = Boolean(showAgentBadge && firstInner && spec.badgeText);
            if (showSizerBadge && !refs.agentBadgeEl) {
              refs.agentBadgeEl = h('span', { className: 'agent-badge', style: 'margin-right: 4px;' });
            }
            if (firstInner && refs.agentBadgeEl) {
              if (refs.agentBadgeEl.parentNode !== firstInner || firstInner.firstChild !== refs.agentBadgeEl) {
                firstInner.insertBefore(refs.agentBadgeEl, firstInner.firstChild);
              }
              patchAttr(refs.agentBadgeEl, 'hidden', !showSizerBadge);
              if (showSizerBadge) {
                patchAttr(refs.agentBadgeEl, 'class', `agent-badge ${spec.badgeClass || ''}`.trim());
                patchText(refs.agentBadgeEl, spec.badgeText);
              }
            }
            return;
          }
          if (item.isSpacer) {
            patchAttr(refs.td, 'colspan', String(item.colSpan));
            if (refs.td?.style) {
              refs.td.style.height = `${item.height}px`;
            }
            return;
          }
          const { st, hasTurn, hasUp, hasDown, isStart, isLatest, prompt } = item;
          patchClasses(tr, { 'is-stripe-even': Boolean(isVirtualized && item.isStripeEven) });
          if (tr.dataset) {
            tr.dataset.hasReason = item.hasReason ? '1' : '0';
          }

          if (refs.colOrderSig !== colOrderSig) {
            if (refs.hoverTd) {
              clearCellHover(refs.hoverTd);
              refs.hoverTd = null;
            }
            clearRowTimingHovers(refs);
            for (const [oldColKey, entry] of refs.cellMap) {
              if (!wantedSet.has(oldColKey)) {
                if (refs.railEl?.parentNode === entry.td) {
                  entry.td.removeChild(refs.railEl);
                }
                if (refs.agentBadgeEl?.parentNode === entry.td) {
                  entry.td.removeChild(refs.agentBadgeEl);
                }
                tr.removeChild(entry.td);
                refs.cellMap.delete(oldColKey);
              }
            }

            const isNewRow = refs.colOrderSig === '';
            for (let i = 0; i < colKeys.length; i++) {
              const colKey = colKeys[i];
              let cell = refs.cellMap.get(colKey);
              if (!cell) {
                cell = STEP_COLUMN_REGISTRY[colKey].createCell();
                patchAttr(cell.td, 'data-col', colKey);
                patchClasses(cell.td, { 'is-right': RIGHT_ALIGNED_STEP_COLS.has(colKey) });
                refs.cellMap.set(colKey, cell);
              }
              if (isNewRow) {
                tr.appendChild(cell.td);
              } else {
                const currentTd = tr.children[i] || null;
                if (currentTd !== cell.td) tr.insertBefore(cell.td, currentTd);
              }
            }
            refs.colOrderSig = colOrderSig;
          }

          for (const colKey of colKeys) {
            const cellEntry = refs.cellMap.get(colKey);
            STEP_COLUMN_REGISTRY[colKey].updateCell(cellEntry.refs, st, cellCtx);
          }

          const firstColKey = colKeys[0];
          const firstTd = firstColKey ? refs.cellMap.get(firstColKey)?.td || null : null;
          const showRowRail = Boolean(hasTurn && firstTd);
          if (showRowRail && !refs.railEl) {
            refs.railEl = h('span', { className: 'turn-rail', 'aria-hidden': 'true' });
          }
          if (showAgentBadge && firstTd && !refs.agentBadgeEl) {
            refs.agentBadgeEl = h('span', { className: 'agent-badge', style: 'margin-right: 4px;' });
          }
          if (firstTd) {
            if (refs.railEl && (refs.railEl.parentNode !== firstTd || firstTd.firstChild !== refs.railEl)) {
              firstTd.insertBefore(refs.railEl, firstTd.firstChild);
            }
            const afterRail = refs.railEl
              ? refs.railEl.nextSibling ?? firstTd.children[1] ?? null
              : firstTd.firstChild;
            if (
              refs.agentBadgeEl &&
              (refs.agentBadgeEl.parentNode !== firstTd || afterRail !== refs.agentBadgeEl)
            ) {
              firstTd.insertBefore(refs.agentBadgeEl, afterRail);
            }
          }

          patchAttr(refs.agentBadgeEl, 'hidden', !showAgentBadge || !firstTd);
          if (showAgentBadge && firstTd) {
            const badgeCls = getAgentBadgeClass(st.agentIndex || 0, !st.isSubagent);
            const clickableCls = interactiveBadges && onSelectAgentScopes ? ' is-clickable' : '';
            patchAttr(refs.agentBadgeEl, 'class', `agent-badge${clickableCls} ${badgeCls}`);
            const badgeText = formatAgentBadgeText({
              agentKind:
                st.agentKind ||
                (!st.isSubagent ? 'main' : st.isSideQuestion ? 'side_question' : 'subagent'),
              agentOrdinal:
                st.agentOrdinal || (st.isSideQuestion ? st.sideIndex || 0 : st.agentIndex || 0),
              isMain: !st.isSubagent,
              isSideQuestion: Boolean(st.isSideQuestion),
              sideIndex: st.sideIndex || 0,
              index: st.agentIndex || 0,
              badgeText: st.agentBadge,
            });
            patchText(refs.agentBadgeEl, badgeText);

            if (interactiveBadges && onSelectAgentScopes) {
              const targetScope = st.agentId || 'main';
              const isSoleTarget =
                effectiveScopes.length === 1 && effectiveScopes[0] === targetScope;
              const agentName = formatAgentLabel({
                agentKind:
                  st.agentKind ||
                  (!st.isSubagent ? 'main' : st.isSideQuestion ? 'side_question' : 'subagent'),
                agentOrdinal:
                  st.agentOrdinal || (st.isSideQuestion ? st.sideIndex || 0 : st.agentIndex || 0),
                customRole: st.agentCustomRole,
                isMain: !st.isSubagent,
                isSideQuestion: Boolean(st.isSideQuestion),
                sideIndex: st.sideIndex || 0,
                index: st.agentIndex || 0,
                role: st.agentRole || '',
                shortLabel: st.agentLabel || '',
              });
              patchAttr(
                refs.agentBadgeEl,
                'title',
                isSoleTarget
                  ? t('steps.badgeBackAll')
                  : t('steps.badgeFilterAgent', { agent: agentName })
              );
              refs.agentBadgeEl.onclick = (e) => {
                e?.stopPropagation?.();
                if (e && (e.ctrlKey || e.metaKey || e.shiftKey) && effectiveScopes[0] !== 'all') {
                  const next = effectiveScopes.includes(targetScope)
                    ? effectiveScopes.filter((id) => id !== targetScope)
                    : [...effectiveScopes, targetScope];
                  onSelectAgentScopes(next.length > 0 ? next : ['all']);
                } else {
                  onSelectAgentScopes(isSoleTarget ? ['all'] : [targetScope]);
                }
              };
            } else {
              patchAttr(refs.agentBadgeEl, 'title', null);
              refs.agentBadgeEl.onclick = null;
            }
          } else if (refs.agentBadgeEl) {
            refs.agentBadgeEl.onclick = null;
          }

          const hasStepAnomaly = Boolean(st?.anomaly && Number(st.anomaly.count) > 0);
          const isAnomalyDanger = Boolean(hasStepAnomaly && st.anomaly.severity === 'danger');
          const isAnomalyWarn = Boolean(hasStepAnomaly && !isAnomalyDanger);
          const isCompactionRow = isCompactionStepItem(st);
          const hasRowTip = hasStepAnomaly || isCompactionRow;
          const rowDiagGetter = hasRowTip
            ? () => buildStepRowDiagnostic(st, cellCtx.displaySettings, hasStepAnomaly, isCompactionRow)
            : null;
          patchClasses(tr, {
            'is-compaction': isCompactionRow,
            'is-anomaly-warn': isAnomalyWarn,
            'is-anomaly-danger': isAnomalyDanger,
          });
          if (hasRowTip) {
            const anchorEl = firstTd || tr;
            tr.onmouseenter = () => {
              showAnomalyTip(anchorEl, rowDiagGetter());
            };
            tr.onmouseleave = (event) => {
              if (!isPointerMovingIntoAnomalyTip(event)) hideAnomalyTip();
            };
          } else {
            tr.onmouseenter = null;
            tr.onmouseleave = null;
          }

          patchAttr(refs.railEl, 'hidden', !showRowRail);
          if (showRowRail) {
            const marker = isStart ? ' is-origin' : !hasUp && hasDown ? ' is-cap' : '';
            patchAttr(
              refs.railEl,
              'class',
              `turn-rail${isLatest ? ' is-latest' : ''}${hasUp ? ' has-up' : ''}${hasDown ? ' has-down' : ''}${marker}`
            );
          }

          const hasTimingTip = hasStepTimingData(st);
          const timingDiagGetter = hasTimingTip ? () => buildStepTimingDiagnostic(st) : null;
          const isFirstTimingCol = firstColKey === 'ttft' || firstColKey === 'duration';

          const hoverTd = showRowRail && prompt ? firstTd : null;
          if (refs.hoverTd !== hoverTd) clearCellHover(refs.hoverTd);
          refs.hoverTd = hoverTd;
          if (hoverTd) {
            hoverRows.set(hoverTd, {
              badge: refs.agentBadgeEl,
              prompt,
              rowAnchorEl: firstTd || tr,
              rowDiagGetter,
              timingDiagGetter: isFirstTimingCol ? timingDiagGetter : null,
              tr,
            });
            const useWholeCellTurnTip =
              (firstColKey === 'step' || firstColKey === 'time') && !hasRowTip;
            hoverTd.onmouseenter = useWholeCellTurnTip ? enterStepCell : null;
            hoverTd.onmousemove = useWholeCellTurnTip ? moveInStepCell : moveAlongTurnRail;
            hoverTd.onmouseleave = leaveStepCell;
          }

          if (!refs.timingHoverTds) refs.timingHoverTds = new Set();
          const nextTimingTds = new Set();
          if (timingDiagGetter) {
            for (const timingColKey of ['ttft', 'duration']) {
              const timingTd = refs.cellMap.get(timingColKey)?.td || null;
              if (!timingTd || timingTd === hoverTd) continue;
              nextTimingTds.add(timingTd);
              timingHoverRows.set(timingTd, {
                tr,
                rowAnchorEl: firstTd || tr,
                rowDiagGetter,
                timingDiagGetter,
              });
              timingTd.onmouseenter = enterTimingCell;
              timingTd.onmouseleave = leaveTimingCell;
            }
          }
          for (const prevTd of refs.timingHoverTds) {
            if (!nextTimingTds.has(prevTd)) {
              clearTimingCellHover(prevTd);
            }
          }
          refs.timingHoverTds = nextTimingTds;

          if (enteringRowKeys?.has(item.rowKey)) {
            clearRowEnterState(tr);
            patchClasses(tr, { 'is-step-entering': true });
            tr.onanimationend = (ev) => {
              if (!ev || !ev.target || ev.target === tr) {
                clearRowEnterState(tr);
              }
            };
            const timer = setTimeout(() => clearRowEnterState(tr), 960);
            activeEnterTimers.set(tr, timer);
          }
        },
        destroyRow: (refs, tr) => {
          if (refs?.hoverTd) {
            clearCellHover(refs.hoverTd);
            refs.hoverTd = null;
          }
          clearRowTimingHovers(refs);
          clearRowEnterState(tr);
          if (!refs?.isSpacer && !refs?.isSizer && tr) {
            patchClasses(tr, {
              'is-stripe-even': false,
              'is-step-entering': false,
              'is-compaction': false,
              'is-anomaly-warn': false,
              'is-anomaly-danger': false,
            });
            tr.onmouseenter = null;
            tr.onmouseleave = null;
            if (refs.agentBadgeEl) {
              refs.agentBadgeEl.onclick = null;
            }
            if (rowPool.length < MAX_ROW_POOL_SIZE) {
              rowPool.push({ el: tr, refs });
            }
          }
        },
      });

      renderedSliceStart = startIdx;
      renderedSliceEnd = endIdx;
      renderedTopSpacerH = topSpacerH;
      renderedBottomSpacerH = bottomSpacerH;

      // Apply the anchor after the spacers establish the new scroll range.
      if (anchorScrollTop !== null) scrollEl.scrollTop = anchorScrollTop;
      // Replacing rows or spacers can clamp scrollTop before a scroll event arrives.
      syncScrollHeaderState();
      if (isVirtualized) {
        scheduleCalibrateRowHeights();
      }
    }

    function refreshViewport() {
      if (isTableHidden()) return;
      if (!activeDataset?.isVirtualized) {
        syncScrollHeaderState();
        return;
      }
      const preScaleAnchor =
        Math.abs(readUiFontScale() - lastFontScale) >= 0.005 ? captureVisibleStepAnchor() : null;
      const scaleChanged = syncFontScaleIfChanged();
      const anchorScrollTop = scaleChanged
        ? resolveAnchoredScrollTop(preScaleAnchor, activeDataset)
        : null;
      const paneW = Number(stepsTablePane.clientWidth || 0);
      if (lockedColKey && paneW > 0 && Math.abs(paneW - lockedPaneWidth) >= 1) {
        unlockColumnWidths();
      }
      renderCurrentWindow({
        force: scaleChanged,
        enteringRowKeys: null,
        anchorScrollTop,
      });
      if (scaleChanged) {
        pendingFontScaleAnchor =
          preScaleAnchor && anchorScrollTop !== null
            ? { ...preScaleAnchor, lastSetScrollTop: Number(scrollEl.scrollTop || 0) }
            : null;
      }
      scheduleCalibrateRowHeights();
    }

    function syncScrollHeaderState() {
      if (scrollViewport) return;
      const scrollTop = Math.max(0, stepsTablePane.scrollTop || 0);
      patchClasses(stepsTablePane, { 'is-scrolled': scrollTop > 0 });
      patchStyleVar(stepsTbody, '--step-scroll-top', scrollTop > 0 ? `${scrollTop}px` : null);
    }

    function onViewportScroll() {
      syncScrollHeaderState();
      hideFloatingTips();
      if (
        pendingFontScaleAnchor &&
        Math.abs(Number(scrollEl.scrollTop || 0) - Number(pendingFontScaleAnchor.lastSetScrollTop || 0)) > 2
      ) {
        pendingFontScaleAnchor = null;
      }
      if (!activeDataset?.isVirtualized || isTableHidden()) return;
      if (typeof requestAnimationFrame === 'function') {
        if (scrollRafId) return;
        scrollRafId = requestAnimationFrame(() => {
          scrollRafId = 0;
          if (!isTableHidden()) renderCurrentWindow();
        });
      } else {
        renderCurrentWindow();
      }
    }

    function hideFloatingTips() {
      hideTurnTip();
      hideAnomalyTip();
    }

    function onTbodyMouseLeave(event) {
      hideTurnTip();
      if (!isPointerMovingIntoAnomalyTip(event)) {
        hideAnomalyTip();
      }
    }

    function onAnomalyTipMouseLeave(event) {
      const target = event?.relatedTarget;
      if (
        activeAnomalyRow &&
        target &&
        (target === activeAnomalyRow || activeAnomalyRow.contains?.(target))
      ) {
        return;
      }
      hideAnomalyTip();
    }

    function stopTipWheelPropagation(event) {
      event?.stopPropagation?.();
    }

    scrollEl.addEventListener('scroll', onViewportScroll, { passive: true });
    if (scrollViewport) stepsTablePane.addEventListener('scroll', hideFloatingTips, { passive: true });
    stepsTbody.addEventListener('mouseleave', onTbodyMouseLeave);
    anomalyTipEl.addEventListener?.('mouseleave', onAnomalyTipMouseLeave);
    anomalyTipEl.addEventListener?.('wheel', stopTipWheelPropagation, { passive: true });

    const paneResizeObs = typeof ResizeObserver === 'function'
      ? new ResizeObserver((entries) => {
          if (
            Array.isArray(entries) &&
            entries.length > 0 &&
            entries.every(
              (entry) =>
                entry?.contentRect &&
                entry.contentRect.width === 0 &&
                entry.contentRect.height === 0
            )
          ) {
            return;
          }
          refreshViewport();
          if (scrollViewport) onVirtualHeightChange?.();
        })
      : null;
    paneResizeObs?.observe(stepsTablePane);
    if (scrollViewport) paneResizeObs?.observe(scrollViewport);

    let lastWindowDpr = Number(globalThis.window?.devicePixelRatio) || 1;
    let onWinZoomResize = null;
    const winRef =
      typeof globalThis.window?.addEventListener === 'function' ? globalThis.window : null;
    if (winRef) {
      onWinZoomResize = () => {
        const nextDpr = Number(winRef.devicePixelRatio) || 1;
        if (Math.abs(nextDpr - lastWindowDpr) < 0.001) return;
        lastWindowDpr = nextDpr;
        if (!activeDataset?.isVirtualized || isTableHidden()) return;
        const zoomAnchor = captureVisibleStepAnchor();
        calibratedSingleRowH = 0;
        calibratedReasonRowH = 0;
        unlockColumnWidths();
        const rebuilt = buildRowTops(activeDataset.tableSteps.length, activeDataset.hasReasonFlags);
        activeDataset.rowTops = rebuilt.rowTops;
        activeDataset.totalBodyH = rebuilt.totalBodyH;
        const anchorScrollTop = resolveAnchoredScrollTop(zoomAnchor, activeDataset);
        renderCurrentWindow({ force: true, enteringRowKeys: null, anchorScrollTop });
        pendingFontScaleAnchor =
          zoomAnchor && anchorScrollTop !== null
            ? { ...zoomAnchor, lastSetScrollTop: Number(scrollEl.scrollTop || 0) }
            : null;
        scheduleCalibrateRowHeights();
      };
      winRef.addEventListener('resize', onWinZoomResize, { passive: true });
    }

    function renderStepTable(
      tableSteps,
      cascadeId,
      colKeys,
      locale,
      {
        effectiveScopes = ['all'],
        hasSubagents = false,
        isMergedMultiAgents = false,
        showStepTurnRail = false,
        showStepAgentBadge = true,
        showStepSpeedColor = false,
        stepTokenComboFormat = undefined,
        displaySettings = {},
        allConversationSteps = null,
        allowNewRowFade = false,
        sortKey = '',
        sortDir = '',
      } = {}
    ) {
      const normCascadeId = String(cascadeId || '');
      const switchedConversation =
        !normCascadeId || trackedCascadeId === null || normCascadeId !== trackedCascadeId;
      let enteringRowKeys = null;
      if (switchedConversation) {
        pendingFontScaleAnchor = null;
        trackedCascadeId = normCascadeId || null;
        lastAbsorbedAllSteps = null;
        seenStepKeys.clear();
        maxSeenStepByAgent.clear();
        if (allConversationSteps && allConversationSteps !== tableSteps) {
          absorbStepsIntoBaseline(allConversationSteps, normCascadeId);
          lastAbsorbedAllSteps = allConversationSteps;
        }
        absorbStepsIntoBaseline(tableSteps, normCascadeId);
      } else if (!allowNewRowFade || standalone) {
        if (allConversationSteps && allConversationSteps !== lastAbsorbedAllSteps && allConversationSteps !== tableSteps) {
          absorbStepsIntoBaseline(allConversationSteps, normCascadeId);
          lastAbsorbedAllSteps = allConversationSteps;
        }
        if (tableSteps !== lastRenderedRows) {
          absorbStepsIntoBaseline(tableSteps, normCascadeId);
        }
      } else if (tableSteps !== lastRenderedRows) {
        let pendingMaxByAgent = null;
        for (const st of tableSteps) {
          if (!st || typeof st !== 'object') continue;
          const { agentKey, stepNum, rowKey } = getStepRowIdentity(st, normCascadeId);
          if (!seenStepKeys.has(rowKey)) {
            seenStepKeys.add(rowKey);
            const prevMax = maxSeenStepByAgent.get(agentKey);
            if (prevMax === undefined || !Number.isFinite(stepNum) || stepNum > prevMax) {
              enteringRowKeys ??= new Set();
              enteringRowKeys.add(rowKey);
            }
            if (Number.isFinite(stepNum)) {
              const curPending = pendingMaxByAgent?.get(agentKey);
              if (curPending === undefined || stepNum > curPending) {
                pendingMaxByAgent ??= new Map();
                pendingMaxByAgent.set(agentKey, stepNum);
              }
            }
          }
        }
        if (pendingMaxByAgent) {
          for (const [agentKey, maxStep] of pendingMaxByAgent) {
            const prevMax = maxSeenStepByAgent.get(agentKey);
            if (prevMax === undefined || maxStep > prevMax) {
              maxSeenStepByAgent.set(agentKey, maxStep);
            }
          }
        }
        if (allConversationSteps && allConversationSteps !== lastAbsorbedAllSteps && allConversationSteps !== tableSteps) {
          absorbStepsIntoBaseline(allConversationSteps, normCascadeId);
          lastAbsorbedAllSteps = allConversationSteps;
        }
      } else if (allConversationSteps && allConversationSteps !== lastAbsorbedAllSteps && allConversationSteps !== tableSteps) {
        absorbStepsIntoBaseline(allConversationSteps, normCascadeId);
        lastAbsorbedAllSteps = allConversationSteps;
      }

      const colOrderSig = colKeys.join(',');
      const normTokenFmt = normalizeClientStepTokenComboFormat(stepTokenComboFormat);
      const normSortKey = String(sortKey || '');
      const normSortDir = sortDir === 'asc' || sortDir === 'desc' ? sortDir : '';
      const isCustomSorted = Boolean(normSortKey && normSortDir);
      const effectiveTurnRail = Boolean(showStepTurnRail && !isCustomSorted);
      const renderOptions = JSON.stringify([
        cascadeId, locale, colOrderSig, effectiveScopes, hasSubagents, isMergedMultiAgents,
        effectiveTurnRail, showStepAgentBadge, showStepSpeedColor, normTokenFmt,
        displaySettings.modelDisplayMode, displaySettings.showUpstreamModel,
        displaySettings.orchestratorIdMode, normSortKey, normSortDir,
      ]);
      if (
        lastRenderOptions === renderOptions &&
        lastRenderedRows &&
        (lastRenderedRows === tableSteps ||
          (lastRenderedRows.length === tableSteps.length &&
            tableSteps.every((step, i) => step === lastRenderedRows[i])))
      ) {
        refreshViewport();
        return;
      }

      const preScaleAnchor =
        !switchedConversation && Math.abs(readUiFontScale() - lastFontScale) >= 0.005
          ? captureVisibleStepAnchor()
          : null;
      syncFontScaleIfChanged();
      const wantedSet = new Set(colKeys);
      syncTableHeaderColumns(colKeys, {
        stepTokenComboFormat: normTokenFmt,
        sortKey: normSortKey,
        sortDir: normSortDir,
      });

      const showAgentBadge = Boolean(hasSubagents && showStepAgentBadge);
      const cellCtx = {
        hasSubagents,
        showAgentBadge,
        showStepSpeedColor,
        stepTokenComboFormat: normTokenFmt,
        effectiveScopes,
        scopeSigKey: effectiveScopes.join(','),
        displaySettings,
        onSelectAgentScopes,
      };

      const useRootTurn = Boolean(hasSubagents && isMergedMultiAgents);
      let railActive = false;
      if (effectiveTurnRail) {
        for (let i = 0; i < tableSteps.length; i++) {
          const st = tableSteps[i];
          const tIdx = useRootTurn ? (st?.rootTurnIndex ?? st?.turnIndex) : st?.turnIndex;
          if (Number.isInteger(tIdx) && tIdx > 0) {
            railActive = true;
            break;
          }
        }
      }
      if (!railActive) {
        hideTurnTip();
      }

      const isVirtualized = !standalone && tableSteps.length > VIRTUAL_ROW_THRESHOLD;
      patchClasses(stepsTableEl, {
        'has-turn-rail': railActive,
        'has-agent-badge': showAgentBadge,
        'is-virtualized': isVirtualized,
      });

      let hasReasonFlags = null;
      let hasAnyReason = false;
      let rowTops = null;
      let totalBodyH = 0;
      let sizerSpec = null;
      if (isVirtualized) {
        const hasTpsCol = wantedSet.has('tps');
        if (hasTpsCol) {
          hasReasonFlags = new Uint8Array(tableSteps.length);
          for (let i = 0; i < tableSteps.length; i++) {
            const rawReason = tableSteps[i]?.selectedSpeedReason;
            if (rawReason && speedReasonText(rawReason)) {
              hasReasonFlags[i] = 1;
              hasAnyReason = true;
            }
          }
        }
        const built = buildRowTops(tableSteps.length, hasReasonFlags);
        rowTops = built.rowTops;
        totalBodyH = built.totalBodyH;
        sizerSpec = buildColumnSizerSpec(tableSteps, colKeys, wantedSet, cellCtx);
      }

      activeDataset = {
        tableSteps,
        cascadeId,
        colKeys,
        wantedSet,
        colOrderSig,
        locale,
        cellCtx,
        railActive,
        showAgentBadge,
        showStepTurnRail: effectiveTurnRail,
        useRootTurn,
        isVirtualized,
        hasReasonFlags,
        hasAnyReason,
        rowTops,
        totalBodyH,
        sizerSpec,
        effectiveScopes,
        sortKey: normSortKey,
        sortDir: normSortDir,
        formattedPrompts: new Map(),
      };
      if (!isVirtualized || computeColLockKey(activeDataset) !== lockedColKey) {
        unlockColumnWidths();
      }
      renderedSliceStart = -1;
      renderedSliceEnd = -1;
      renderedTopSpacerH = -1;
      renderedBottomSpacerH = -1;

      const anchorScrollTop = preScaleAnchor
        ? resolveAnchoredScrollTop(preScaleAnchor, activeDataset)
        : null;
      renderCurrentWindow({ force: true, enteringRowKeys, anchorScrollTop });
      if (preScaleAnchor) {
        pendingFontScaleAnchor =
          anchorScrollTop !== null
            ? { ...preScaleAnchor, lastSetScrollTop: Number(scrollEl.scrollTop || 0) }
            : null;
      }
      lastRenderOptions = renderOptions;
      lastRenderedRows = tableSteps;
    }

    onCleanup(() => {
      pendingFontScaleAnchor = null;
      scrollEl.removeEventListener('scroll', onViewportScroll);
      if (scrollViewport) stepsTablePane.removeEventListener('scroll', hideFloatingTips);
      stepsTbody.removeEventListener('mouseleave', onTbodyMouseLeave);
      anomalyTipEl.removeEventListener?.('mouseleave', onAnomalyTipMouseLeave);
      anomalyTipEl.removeEventListener?.('wheel', stopTipWheelPropagation);
      if (scrollRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollRafId);
        scrollRafId = 0;
      }
      if (calibrateRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(calibrateRafId);
        calibrateRafId = 0;
      }
      paneResizeObs?.disconnect();
      if (winRef && onWinZoomResize) {
        winRef.removeEventListener?.('resize', onWinZoomResize);
      }
      rowPool.length = 0;
      for (const tr of [...activeEnterTimers.keys()]) {
        clearRowEnterState(tr);
      }
    });

    return {
      el: standaloneHostEl || stepsTablePane,
      refs: {
        stepsTablePane,
        stepsTableEl,
        stepsTheadRow,
        stepsTbody,
        turnTipEl,
        anomalyTipEl,
        syncTableHeaderColumns,
        renderStepTable,
        refreshViewport,
        hideTurnTip,
        showAnomalyTip,
        hideAnomalyTip,
        setBoundsElGetter,
      },
    };
  },
});
