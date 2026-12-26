/**
 * @fileoverview Pure formatting utilities for speed metrics, token counts,
 * USD estimates, countdown timers, and custom datetime displays.
 */

import { isEnglishLocale, t } from '../i18n/index.js';
import {
  normalizeGeminiElementLabel,
  normalizeGeminiElementShortName,
  normalizeOrchestratorAnnotationSuffix,
  splitModelLabelAndEffort,
} from '../../shared/model-name-normalization.mjs';
import {
  normalizeModelDisplayMode,
  normalizeOrchestratorIdMode,
} from '../../shared/settings-normalization.mjs';
import {
  classifyCacheTier,
  classifySpeedTier,
  classifyStepCostTier,
  classifyTtftTier,
  formatCompactTokens,
  mergeSpeedRateBins,
} from '../../shared/telemetry-display-rules.mjs';

const EN_MONTH_SHORT = Object.freeze([
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
]);

const ZH_WEEKDAY_SHORT = Object.freeze([
  '周日', '周一', '周二', '周三', '周四', '周五', '周六',
]);

const EN_WEEKDAY_SHORT = Object.freeze([
  'Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat',
]);

export function formatMetric(value, unit = '') {
  if (!Number.isFinite(value)) return '—';
  const numStr = Math.abs(value) >= 100 ? String(Math.round(value)) : value.toFixed(1);
  return `${numStr}${unit}`;
}

export function formatSpeedMetric(value, unit = ' tok/s') {
  return formatMetric(value, unit);
}

export function formatCachePct(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  const num = Math.max(0, Math.min(100, +Number(value).toFixed(1)));
  return `${num}%`;
}

/**
 * 格式化百分比数值文本：常规值保留 1 位小数，将边界值 `0.0` / `100.0` 收口为整数 `0` / `100`。
 *
 * @param {number|string|null|undefined} value
 * @param {{ withSymbol?: boolean }} [options]
 * @returns {string}
 */
export function formatPctNumber(value, { withSymbol = false } = {}) {
  const num = Number(value);
  if (!Number.isFinite(num)) return withSymbol ? '0%' : '0';
  const rounded = Math.round(num * 10) / 10;
  const str =
    Math.abs(rounded) < 1e-9
      ? '0'
      : Math.abs(rounded - 100) < 1e-9
        ? '100'
        : rounded.toFixed(1);
  return withSymbol ? `${str}%` : str;
}

export function getSpeedToneClass(tokPerSec) {
  return `tone-${classifySpeedTier(tokPerSec)}`;
}

export function getCacheToneClass(cacheHitPct, promptTokens = null) {
  return `tone-${classifyCacheTier(cacheHitPct, promptTokens)}`;
}

export function getStepCostToneClass(costUsd) {
  const tier = classifyStepCostTier(costUsd);
  return tier ? `tone-${tier}` : '';
}

export function getTtftToneClass(ttftSec) {
  const tier = classifyTtftTier(ttftSec);
  return tier === 'warn' || tier === 'danger' ? `tone-${tier}` : '';
}

export const formatTokens = formatCompactTokens;

export function formatTokensPrecise(num) {
  const n = Number(num || 0);
  if (n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatDateSpanBadge(startMs, endMs) {
  const s = startMs && Number.isFinite(startMs) ? new Date(startMs) : new Date();
  const e = endMs && Number.isFinite(endMs) ? new Date(endMs) : new Date();
  const sameYear = s.getFullYear() === e.getFullYear();
  const sameMonth = sameYear && s.getMonth() === e.getMonth();
  const sameDay = sameMonth && s.getDate() === e.getDate();

  if (isEnglishLocale()) {
    const sMon = EN_MONTH_SHORT[s.getMonth()] || '';
    const eMon = EN_MONTH_SHORT[e.getMonth()] || '';
    if (!sameYear) {
      return `${sMon} ${s.getDate()}, ${s.getFullYear()} ~ ${eMon} ${e.getDate()}, ${e.getFullYear()}`;
    }
    if (sameDay) {
      return `${sMon} ${s.getDate()}`;
    }
    if (sameMonth) {
      return `${sMon} ${s.getDate()} ~ ${e.getDate()}`;
    }
    return `${sMon} ${s.getDate()} ~ ${eMon} ${e.getDate()}`;
  }

  if (!sameYear) {
    return `${s.getFullYear()}年${s.getMonth() + 1}月${s.getDate()}日 ~ ${e.getFullYear()}年${e.getMonth() + 1}月${e.getDate()}日`;
  }
  if (sameDay) {
    return `${s.getMonth() + 1}月${s.getDate()}日`;
  }
  if (sameMonth) {
    return `${s.getMonth() + 1}月${s.getDate()}日 ~ ${e.getDate()}日`;
  }
  return `${s.getMonth() + 1}月${s.getDate()}日 ~ ${e.getMonth() + 1}月${e.getDate()}日`;
}

export function formatTrendSlotFullLabel(slot, { locale, showFullYear = false } = {}) {
  const en =
    typeof locale === 'string' && locale.trim()
      ? locale.trim().toLowerCase().startsWith('en')
      : isEnglishLocale();
  const sMs = Number(slot?.startMs);
  if (Number.isFinite(sMs) && sMs > 0) {
    const sd = new Date(sMs);
    const pad2 = (n) => String(n).padStart(2, '0');
    const rawFull = String(slot?.fullLabel || '');
    const includeYear = Boolean(
      showFullYear || /^\d{4}年/.test(rawFull) || sd.getFullYear() !== new Date().getFullYear()
    );
    const gran = String(slot?.granularity || '').toLowerCase();
    const isSubDay =
      gran === 'minute' ||
      gran === 'hour' ||
      (!gran && Number(slot?.endMs) > sMs && Number(slot.endMs) - sMs <= 3600_000 * 2);

    if (isSubDay) {
      const eMs = Number(slot?.endMs);
      const ed = Number.isFinite(eMs) && eMs > 0 ? new Date(eMs) : new Date(sMs + 3600_000);
      const hh = `${pad2(sd.getHours())}:${pad2(sd.getMinutes())}`;
      const endHh = `${pad2(ed.getHours())}:${pad2(ed.getMinutes())}`;
      if (en) {
        const mon = EN_MONTH_SHORT[sd.getMonth()] || '';
        return includeYear
          ? `${mon} ${sd.getDate()}, ${sd.getFullYear()}, ${hh} - ${endHh}`
          : `${mon} ${sd.getDate()}, ${hh} - ${endHh}`;
      }
      const yearPrefix = includeYear ? `${sd.getFullYear()}年` : '';
      return `${yearPrefix}${sd.getMonth() + 1}月${sd.getDate()}日 ${hh} - ${endHh}`;
    }

    if (en) {
      const mon = EN_MONTH_SHORT[sd.getMonth()] || '';
      const wday = EN_WEEKDAY_SHORT[sd.getDay()] || '';
      return includeYear
        ? `${mon} ${sd.getDate()}, ${sd.getFullYear()} (${wday})`
        : `${mon} ${sd.getDate()} (${wday})`;
    }
    const yearPrefix = includeYear ? `${sd.getFullYear()}年` : '';
    return `${yearPrefix}${sd.getMonth() + 1}月${sd.getDate()}日 (${ZH_WEEKDAY_SHORT[sd.getDay()] || ''})`;
  }

  const rawFull = String(slot?.fullLabel || '').trim();
  const rawShort = String(slot?.label || '').trim();
  if (en && rawFull && /[\u4e00-\u9fff]/.test(rawFull)) {
    return rawShort || rawFull;
  }
  return rawFull || rawShort;
}

export function formatUsd(amount, { precise = false } = {}) {
  if (amount == null || !Number.isFinite(Number(amount))) return t('fmt.pending');
  const val = Number(amount || 0);
  if (precise) {
    if (val > 0 && val < 0.001) return '<$0.001';
    return val >= 1 ? `$${val.toFixed(2)}` : `$${val.toFixed(3)}`;
  }
  return `$${val.toFixed(2)}`;
}

const SPEED_REASON_LABELS = {
  __proto__: null,
  incomplete_or_invalid_timing: 'fmt.speedIncomplete',
  canceled: 'fmt.speedCanceled',
  error: 'fmt.speedError',
  interrupted: 'fmt.speedInterrupted',
  compaction_timing_unavailable: 'fmt.speedCompactionTimingUnavailable',
  invalid_output_tokens: 'fmt.speedInvalidOutput',
  inconsistent_timing: 'fmt.speedInconsistent',
  missing_ttft: 'fmt.speedMissingTtft',
  short_decode: 'fmt.speedShortDecode',
  held_burst: 'fmt.speedHeldBurst',
  speed_outlier: 'fmt.speedOutlier',
  short_timing: 'fmt.speedShort',
  legacy_cache: 'fmt.speedLegacy',
};

export function speedReasonText(reason) {
  const label = SPEED_REASON_LABELS[reason];
  return label ? t(label) : '';
}

export function formatAnomalyKindLabel(kind) {
  const k = String(kind || 'error');
  const key = `steps.anomalyKind.${k}`;
  const text = t(key);
  return text === key ? t('steps.anomalyKind.error') : text;
}

export function buildStepAnomalyDiagnostic(st) {
  const a = st?.anomaly;
  if (!a || !(Number(a.count) > 0)) return null;
  const title = t('steps.anomalyStepTitle', {
    step: Number(st.stepIndex ?? 0),
    count: Number(a.count),
  });
  const delaySec = Number(a.totalDelaySec || 0);
  const sub = delaySec > 0 ? t('steps.anomalyDelayPart', { sec: delaySec }) : '';
  const events = Array.isArray(a.events) ? a.events : [];
  const rows = events.map((ev, idx) => {
    const label = formatAnomalyKindLabel(ev.kind);
    const parts = [`#${ev.attempt || idx + 1} ${label}`];
    if (Number(ev.delaySec) > 0) {
      parts.push(t('steps.anomalyDelayPart', { sec: ev.delaySec }));
    }
    if (ev.terminal) {
      parts.push(t('steps.anomalyTerminalTag'));
    }
    return {
      text: parts.join(' · '),
      detail: ev.message || '',
      danger: Boolean(ev.terminal || ev.kind === 'rate_limit' || ev.kind === 'auth_or_model'),
    };
  });
  return {
    title,
    sub,
    rows,
    hint: '',
    severity: a.severity === 'danger' ? 'danger' : 'warn',
  };
}

function finiteNonNegativeCount(val) {
  if (typeof val !== 'number' && (typeof val !== 'string' || val.trim() === '')) return 0;
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

export function buildStepCompactionDiagnostic(st, displaySettings = {}) {
  if (!st || typeof st !== 'object') return null;
  const disp = resolveModelDisplayInfo(st, displaySettings, { fallback: '' });
  const promptTok =
    finiteNonNegativeCount(st.inputTokens) + finiteNonNegativeCount(st.cacheReadTokens);
  const outTok = finiteNonNegativeCount(st.outputTokens);
  const title = t('steps.compactionStepTitle', { step: Number(st.stepIndex ?? 0) });
  const rows =
    promptTok > 0 || outTok > 0
      ? [
          {
            text: t('steps.compactionSummaryRow', {
              input: formatTokens(promptTok),
              output: formatTokens(outTok),
            }),
          },
        ]
      : [];
  return {
    title,
    sub: disp.baseText || '',
    rows,
    hint: '',
    severity: 'compaction',
  };
}

function finiteNonNegativeSec(val) {
  if (typeof val !== 'number' && (typeof val !== 'string' || val.trim() === '')) return null;
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

export function formatTimingDetailSec(sec) {
  const num = finiteNonNegativeSec(sec);
  if (num === null) return '—';
  if (num > 0 && num < 0.01) return '<0.01s';
  if (num >= 10) return `${num.toFixed(1)}s`;
  return `${num.toFixed(2)}s`;
}

export function hasStepTimingData(st) {
  if (!st || typeof st !== 'object') return false;
  return (
    finiteNonNegativeSec(st.nativeTtftSec ?? st.ttftSec) !== null ||
    finiteNonNegativeSec(st.totalDurationSec ?? st.streamDurationSec) !== null ||
    finiteNonNegativeSec(st.nativeStreamSec) !== null
  );
}

export function buildStepTimingDiagnostic(st) {
  if (!st || typeof st !== 'object') return null;
  const ttft = finiteNonNegativeSec(st.nativeTtftSec ?? st.ttftSec);
  const total = finiteNonNegativeSec(st.totalDurationSec ?? st.streamDurationSec);
  const nativeStream = finiteNonNegativeSec(st.nativeStreamSec);
  if (ttft === null && total === null && nativeStream === null) {
    return null;
  }

  const afterTtft =
    nativeStream === null && total !== null && ttft !== null && total >= ttft
      ? +(total - ttft).toFixed(6)
      : null;

  const rows = [];
  if (ttft !== null) {
    rows.push({
      text: t('steps.timingTtftLabel'),
      value: formatTimingDetailSec(ttft),
      toneClass: getTtftToneClass(ttft),
    });
  }
  if (nativeStream !== null) {
    rows.push({
      text: t('steps.timingStreamLabel'),
      value: formatTimingDetailSec(nativeStream),
    });
  } else if (afterTtft !== null) {
    rows.push({
      text: t('steps.timingAfterTtftLabel'),
      value: formatTimingDetailSec(afterTtft),
    });
  }

  const hints = [];
  const streamForToolCheck = nativeStream ?? afterTtft;
  if (
    st.hasToolCalls &&
    streamForToolCheck !== null &&
    streamForToolCheck < 0.5 &&
    ttft !== null &&
    ttft >= 2
  ) {
    hints.push(t('steps.timingToolBufferedHint'));
  }
  const anomalyCount = Math.max(0, Number(st.anomaly?.count || 0));
  if (anomalyCount > 0) {
    const delaySec = Number(st.anomaly?.totalDelaySec || 0);
    hints.push(
      delaySec > 0
        ? t('steps.timingAnomalyDelayHint', { count: anomalyCount, sec: delaySec })
        : t('steps.timingAnomalyHint', { count: anomalyCount })
    );
  }

  return {
    stepBadge: `#${Number(st.stepIndex ?? 0)}`,
    title: t('steps.timingStepTitle'),
    sub: total !== null ? formatTimingDetailSec(total) : '',
    rows,
    hint: hints.join(' · '),
    severity: 'timing',
  };
}

export function sampleSummary(summary) {
  const valid = summary?.sampleCount || 0;
  const excluded = summary?.excludedCount || 0;
  return t('fmt.sampleSteps', { valid, total: valid + excluded });
}

export function formatCompactDateTime(ms) {
  if (!ms || !Number.isFinite(ms)) return t('fmt.selectTime');
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatElapsedSec(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) {
    return `${m}m ${String(remS).padStart(2, '0')}s`;
  }
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h ${remM}m`;
}

export { normalizeModelDisplayMode };

function stripCompactionMarker(rawText) {
  return String(rawText || '')
    .replace(/(?:·(?:压缩|compact)|\[自动压缩\]|\[auto[- ]?compact\])\s*$/iu, '')
    .trim();
}

export const normalizeOrchestratorIdDisplayMode = normalizeOrchestratorIdMode;

function normalizeOrchVariantToken(raw = '') {
  let s = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!s || /^worker(?:$|-)/.test(s)) return '';
  s = s.replace(/([a-z]-)(\d+)-(\d+)(?=$|-)/g, '$1$2.$3');
  s = s
    .replace(/^(?:claude|anthropic|openai)-(?=.+)/, '')
    .replace(/^gemini-(?:4-)?(?=(?:carbon|argon|neon|hydrogen|helium|helix)(?:$|-))/, '');
  return s;
}

function extractOrchWorkerVariant(fields = [], combinedText = '') {
  for (const rawField of fields) {
    const field = String(rawField || '').trim();
    if (!field) continue;
    const parenMatch = field.match(/\bOrchestrator\s+Worker\s*\(\s*([^)]+?)\s*\)/i);
    if (parenMatch) {
      const v = normalizeOrchVariantToken(parenMatch[1]);
      if (v) return v;
    }
    const compactMatch = field.match(/\bworker-agy-([a-z0-9]+(?:[.-][a-z0-9]+)*)(?=·|\s|$)/i);
    if (compactMatch) {
      const v = normalizeOrchVariantToken(compactMatch[1]);
      if (v) return v;
    }
    const orchWorkerMatch = field.match(
      /\borchestrator-worker-([a-z0-9]+(?:[.-][a-z0-9]+)*)(?=·|\s|$)/i
    );
    if (orchWorkerMatch) {
      const v = normalizeOrchVariantToken(orchWorkerMatch[1]);
      if (v) return v;
    }
  }
  const upstreamMatch = combinedText.match(/\b([a-z0-9][a-z0-9.-]*?)-worker-agy\b/i);
  if (upstreamMatch) {
    const rawPrefix = upstreamMatch[1].toLowerCase();
    if (rawPrefix === 'gemini-flash' || /^gemini-(?:4-)?hydrogen$/i.test(rawPrefix)) {
      return 'hydrogen';
    }
    if (/^gemini-(?:4-)?helium$/i.test(rawPrefix)) return 'helium';
    if (/^gemini-(?:4-)?neon$/i.test(rawPrefix)) return 'neon';
    if (/^gemini-(?:4-)?argon$/i.test(rawPrefix)) return 'argon';
    if (/^gemini-(?:4-)?carbon$/i.test(rawPrefix)) return 'carbon';
    const v = normalizeOrchVariantToken(rawPrefix);
    if (v && v !== 'gemini-pro') return v;
  }
  if (/\bMODEL_PLACEHOLDER_M669\b|\bgemini-flash-worker-agy\b/i.test(combinedText)) {
    return 'hydrogen';
  }
  if (/\bhelium\b/i.test(combinedText)) return 'helium';
  if (/\bneon\b/i.test(combinedText)) return 'neon';
  if (/\bhydrogen\b/i.test(combinedText)) return 'hydrogen';
  if (/\bargon\b/i.test(combinedText)) return 'argon';
  if (/\bcarbon\b/i.test(combinedText)) return 'carbon';
  return '';
}

function extractDynamicOrchVariant(fields = []) {
  for (const rawField of fields) {
    const field = String(rawField || '').trim();
    if (!field) continue;
    const parenAfter = field.match(/\bOrchestrator\s*\(\s*([^)]+?)\s*\)/i);
    if (parenAfter) {
      const v = normalizeOrchVariantToken(parenAfter[1]);
      if (v) return v;
    }
    const parenBefore = field.match(
      /^([a-z0-9][a-z0-9.\s-]{0,40}?)\s*\(\s*Orchestrator\s*\)(?:\s*\[[^\]]+\])?$/i
    );
    if (parenBefore) {
      const v = normalizeOrchVariantToken(parenBefore[1]);
      if (v) return v;
    }
    const { modelName: effortlessField } = splitModelLabelAndEffort(field);
    const spaceGemini = effortlessField.match(
      /^Orchestrator\s+Gemini\s+(?:4\s+)?([a-z0-9][a-z0-9.\s-]{0,32})$/i
    );
    if (spaceGemini) {
      const v = normalizeOrchVariantToken(spaceGemini[1]);
      if (v) return v;
    }
    const spaceClaude = effortlessField.match(
      /^Orchestrator\s+(?:Claude\s+)?(Opus|Sonnet|Haiku|Fable|Mythos)\s+(\d+(?:\.\d+)?)$/i
    );
    if (spaceClaude) {
      const v = normalizeOrchVariantToken(`${spaceClaude[1]} ${spaceClaude[2]}`);
      if (v) return v;
    }
    const spaceElement = effortlessField.match(
      /^Orchestrator\s+(Argon|Carbon|Neon|Hydrogen|Helium|Helix)$/i
    );
    if (spaceElement) {
      const v = normalizeOrchVariantToken(spaceElement[1]);
      if (v) return v;
    }
    const geminiProSlug = field.match(
      /\bgemini-pro-orchestrator-([a-z0-9]+(?:[.-][a-z0-9]+)*)(?=·|\s|$)/i
    );
    if (geminiProSlug) {
      const v = normalizeOrchVariantToken(geminiProSlug[1]);
      if (v) return v;
    }
    const prefixSlug = field.match(
      /\b(?:orchestrator|orch)-([a-z0-9]+(?:[.-][a-z0-9]+)*)(?=·|\s|$)/i
    );
    if (prefixSlug) {
      const v = normalizeOrchVariantToken(prefixSlug[1]);
      if (v) return v;
    }
    const suffixSlug = field.match(/\b([a-z0-9]+(?:[.-][a-z0-9]+)*)-orchestrator(?=·|\s|$)/i);
    if (suffixSlug && !/^gemini-pro$/i.test(suffixSlug[1])) {
      const v = normalizeOrchVariantToken(suffixSlug[1]);
      if (v) return v;
    }
  }
  return '';
}

const GEMINI_SHORT_ALIAS_RE =
  /^(argon|carbon|neon|hydrogen|helium|helix|flash|pro)-(\d+(?:\.\d+)?)(-[a-z0-9.-]+)?$/i;

const THINKING_EFFORT_HAS_RE =
  /(?:^|[-_\s(])(xhigh|extra[-_\s]?high|extra[-_\s]?low|extra|high|medium|low|minimal|xlow|max|thinking)(?:$|[-_\s)])/i;

const THINKING_EFFORT_SUFFIX_RE =
  /(?:^|[-_\s(])(xhigh|extra[-_\s]?high|extra[-_\s]?low|extra|high|medium|low|minimal|xlow|max|thinking)(?:\s*\))?$/i;

const SHORT_EFFORT_SUFFIX_FORMAT_RE =
  /^(.+?)-(xhigh|extra[-_]?high|extra[-_]?low|extra|high|medium|low|minimal|xlow|max|thinking)$/;

const PROPER_NAME_EFFORT_LIKE_RE = /^qwen\d*(?:\.\d+)?-max$/i;

function extractThinkingEffortSuffix(candidates) {
  for (const raw of candidates) {
    const clean = stripCompactionMarker(String(raw ?? '')).trim();
    if (!clean) continue;
    const match = clean.match(THINKING_EFFORT_SUFFIX_RE);
    if (!match) continue;
    const token = match[1].toLowerCase().replace(/[\s_]+/g, '-');
    if (token === 'extra-high' || token === 'extrahigh' || token === 'extra') return 'xhigh';
    if (token === 'extra-low' || token === 'extralow') return 'xlow';
    return token;
  }
  return '';
}

function formatShortEffortSpacing(name) {
  const raw = String(name ?? '').trim();
  if (!raw || PROPER_NAME_EFFORT_LIKE_RE.test(raw)) return raw;
  const match = raw.match(SHORT_EFFORT_SUFFIX_FORMAT_RE);
  if (!match) return raw;
  const rawToken = match[2].replace(/_/g, '-');
  const effort =
    rawToken === 'extra-high' || rawToken === 'extrahigh' || rawToken === 'extra'
      ? 'xhigh'
      : rawToken === 'extra-low' || rawToken === 'extralow'
        ? 'xlow'
        : rawToken;
  return `${match[1]} ${effort}`;
}

function appendThinkingEffortIfMissing(baseName, hintCandidates) {
  const base = String(baseName ?? '').trim();
  if (!base || THINKING_EFFORT_HAS_RE.test(base)) return base;
  const effort = extractThinkingEffortSuffix(hintCandidates);
  return effort ? `${base} ${effort}` : base;
}

/**
 * 规范化 Gemini 精简代号与思考强度分隔：
 * - 六个元素代号统一去除旧版 `4`（如 `neon-4-high` / `4-neon-high` -> `neon high`）；
 * - 其余带版本号的 Gemini 系列（如 `flash-3.8-high` -> `3.8-flash high`）保持版本号前置；
 * - 模型本体内的连字符保留，末尾思考强度以空格分隔（如 `opus-5.5-xhigh` -> `opus-5.5 xhigh`）。
 *
 * @param {string} name
 * @returns {string}
 */
function formatGeminiShortAlias(name) {
  const raw = String(name ?? '').trim();
  if (!raw) return raw;
  const normalizedElement = normalizeGeminiElementShortName(raw);
  if (normalizedElement !== raw) {
    return formatShortEffortSpacing(normalizedElement);
  }
  const match = raw.match(GEMINI_SHORT_ALIAS_RE);
  if (!match) return formatShortEffortSpacing(raw);
  return formatShortEffortSpacing(`${match[2]}-${match[1]}${match[3] || ''}`);
}

/**
 * 统一解析步骤、会话摘要或模型汇总行面向用户的模型显示文本及悬停提示。
 *
 * 规则：
 * - Orchestrator 系列（如 `Orchestrator (Carbon / Argon / Neon / Opus 5.5)`、`Orchestrator Worker (Hydrogen / Neon / ...)`）
 *   独立遵循 `orchestratorIdMode`（`'compact'` 显示 `orchestrator-<variant>` / `worker-agy-<variant>`；
 *   `'full'` 显示带括号标注的完整上游 ID），不受普通模型显示模式影响；
 * - 其余普通模型遵循 `modelDisplayMode`（`'short'` | `'upstream_compact'` | `'upstream'`，兼容旧版布尔 `showUpstreamModel`）；
 * - 独立拆分 `baseText` 及 `compactionSuffix`（`·压缩`），供步骤表单独保护压缩尾标永不截断。
 *
 * @param {object|null|undefined} target
 * @param {{ modelDisplayMode?: string, showUpstreamModel?: boolean, orchestratorIdMode?: string }|boolean} [settings]
 * @param {{ preferLabelInShort?: boolean, fallback?: string }} [options]
 * @returns {{ text: string, baseText: string, compactionSuffix: string, isCompaction: boolean, title: string, isOrchestratorSeries: boolean }}
 */
export function resolveModelDisplayInfo(target, settings = {}, options = {}) {
  const modelDisplayMode =
    typeof settings === 'boolean'
      ? settings
        ? 'upstream'
        : 'short'
      : normalizeModelDisplayMode(settings?.modelDisplayMode, settings?.showUpstreamModel);
  const showUpstream = modelDisplayMode !== 'short';
  const orchestratorMode = normalizeOrchestratorIdDisplayMode(
    typeof settings === 'object' && settings ? settings.orchestratorIdMode : 'compact'
  );
  const preferLabelInShort = Boolean(options?.preferLabelInShort);
  const fallback = options?.fallback ?? t('fmt.unknownModel');

  if (!target || typeof target !== 'object') {
    return {
      text: fallback,
      baseText: fallback,
      compactionSuffix: '',
      isCompaction: false,
      title: fallback,
      isOrchestratorSeries: false,
    };
  }

  const shortText = String(
    target.activeBaseModelShort ??
      target.baseModelShort ??
      target.activeModelShort ??
      target.modelShort ??
      target.shortName ??
      ''
  ).trim();
  const labelText = String(
    target.activeBaseModelLabel ??
      target.baseModelLabel ??
      target.activeModelLabel ??
      target.modelLabel ??
      target.label ??
      ''
  ).trim();
  const upstreamText = String(
    target.baseModelUpstream ??
      target.activeModelUpstream ??
      target.modelUpstream ??
      target.upstreamModel ??
      target.upstreamName ??
      ''
  ).trim();
  const rawCompactionText = `${target.activeModelShort ?? target.modelShort ?? ''} ${target.activeModelLabel ?? target.modelLabel ?? ''} ${target.activeModelUpstream ?? target.modelUpstream ?? ''}`;
  const responseText = String(target.responseModel ?? '').trim();
  const modelKeyText = String(target.modelKey ?? '').trim();

  const isCompaction =
    Boolean(target.isCompactionStep) ||
    /·(?:压缩|compact)(?=\s|$)|\[自动压缩\]/iu.test(rawCompactionText);

  const compactionSuffix = isCompaction ? t('fmt.compactionSuffix') : '';

  const resolvedFields = [labelText, shortText, upstreamText, responseText];
  const resolvedCombined = `${shortText} ${labelText} ${upstreamText} ${responseText}`;
  const hasResolvedOrchWorker =
    /\b[a-z0-9.-]*worker-agy\b|\bworker-agy-[a-z0-9.-]+\b|\borchestrator-worker-[a-z0-9.-]+\b|\bOrchestrator\s+Worker\b/i.test(
      resolvedCombined
    );
  const resolvedDynamicOrchVariant = hasResolvedOrchWorker
    ? ''
    : extractDynamicOrchVariant(resolvedFields);
  const hasResolvedBareProOrch = /\bgemini-pro-orchestrator\b(?![-_][a-z0-9])/i.test(
    resolvedCombined
  );
  const hasConcreteNonOrchResolvedIdentity =
    !hasResolvedOrchWorker &&
    !resolvedDynamicOrchVariant &&
    !hasResolvedBareProOrch &&
    resolvedFields.some((f) => {
      const clean = stripCompactionMarker(String(f || '')).trim();
      if (!clean) return false;
      if (/^(?:MODEL_PLACEHOLDER_|unknown$|模型未知$|Unknown Model$)/i.test(clean)) return false;
      return true;
    });

  const fields = hasConcreteNonOrchResolvedIdentity
    ? resolvedFields
    : [...resolvedFields, modelKeyText];
  const combined = hasConcreteNonOrchResolvedIdentity
    ? resolvedCombined
    : `${modelKeyText} ${resolvedCombined}`;
  const hasResolvedPlannerIdentity = Boolean(resolvedDynamicOrchVariant) || hasResolvedBareProOrch;
  const isOrchWorker =
    hasResolvedOrchWorker ||
    (!hasConcreteNonOrchResolvedIdentity &&
      !hasResolvedPlannerIdentity &&
      /\bMODEL_PLACEHOLDER_M669\b|\b[a-z0-9.-]*worker-agy\b|\bworker-agy-[a-z0-9.-]+\b|\borchestrator-worker-[a-z0-9.-]+\b|\bOrchestrator\s+Worker\b/i.test(
        modelKeyText
      ));
  const isKnownOrchCarbonPh =
    !hasConcreteNonOrchResolvedIdentity && /\bMODEL_PLACEHOLDER_M667\b/i.test(combined);
  const isKnownOrchArgonPh =
    !hasConcreteNonOrchResolvedIdentity && /\bMODEL_PLACEHOLDER_M681\b/i.test(combined);
  const isKnownOrchNeonPh =
    !hasConcreteNonOrchResolvedIdentity && /\bMODEL_PLACEHOLDER_M537\b/i.test(combined);
  const dynamicOrchVariant = isOrchWorker
    ? ''
    : resolvedDynamicOrchVariant ||
      (!hasConcreteNonOrchResolvedIdentity ? extractDynamicOrchVariant([modelKeyText]) : '');
  const hasBareProOrch =
    hasResolvedBareProOrch ||
    (!hasConcreteNonOrchResolvedIdentity &&
      /\bgemini-pro-orchestrator\b(?![-_][a-z0-9])/i.test(modelKeyText));
  const isOrchSeries =
    isOrchWorker ||
    Boolean(dynamicOrchVariant) ||
    isKnownOrchNeonPh ||
    isKnownOrchArgonPh ||
    isKnownOrchCarbonPh ||
    hasBareProOrch;

  if (isOrchSeries) {
    let compactId = '';
    let fullId = '';
    const buildKnownGeminiOrchFullId = (variant, defaultRoute) => {
      const cleanUpstream = stripCompactionMarker(upstreamText || responseText || '').trim();
      if (cleanUpstream && !/^(?:MODEL_PLACEHOLDER_|orch-)/i.test(cleanUpstream)) {
        if (/\([^)]+\)\s*$/.test(cleanUpstream)) {
          return normalizeOrchestratorAnnotationSuffix(cleanUpstream);
        }
        if (/^orchestrator-[a-z0-9.-]+$/i.test(cleanUpstream)) {
          return cleanUpstream;
        }
        return `${cleanUpstream} (${variant})`;
      }
      return `${defaultRoute} (${variant})`;
    };
    const resolvedOrchVariant =
      dynamicOrchVariant ||
      (isKnownOrchNeonPh
        ? 'neon'
        : isKnownOrchArgonPh
          ? 'argon'
          : isKnownOrchCarbonPh || hasBareProOrch
            ? 'carbon'
            : '');
    if (isOrchWorker) {
      const workerVariant = extractOrchWorkerVariant(fields, combined);
      const cleanUpstream = stripCompactionMarker(upstreamText || responseText || '').trim();
      if (workerVariant === 'hydrogen') {
        compactId = 'worker-agy-hydrogen';
        if (cleanUpstream && !/^MODEL_PLACEHOLDER_/i.test(cleanUpstream)) {
          if (/\([^)]+\)\s*$/.test(cleanUpstream)) {
            fullId = normalizeOrchestratorAnnotationSuffix(cleanUpstream);
          } else if (/(?:worker-agy)/i.test(cleanUpstream)) {
            fullId = `${cleanUpstream} (hydrogen)`;
          } else if (/\bhydrogen\b/i.test(cleanUpstream)) {
            fullId = cleanUpstream;
          } else {
            fullId = `${cleanUpstream} (hydrogen)`;
          }
        } else {
          fullId = 'gemini-flash-worker-agy (hydrogen)';
        }
      } else if (workerVariant === 'helium') {
        compactId = 'worker-agy-helium';
        if (cleanUpstream && !/^MODEL_PLACEHOLDER_/i.test(cleanUpstream)) {
          if (/\([^)]+\)\s*$/.test(cleanUpstream)) {
            fullId = normalizeOrchestratorAnnotationSuffix(cleanUpstream);
          } else if (/(?:worker-agy)/i.test(cleanUpstream)) {
            fullId = `${cleanUpstream} (helium)`;
          } else if (/\bhelium\b/i.test(cleanUpstream)) {
            fullId = cleanUpstream;
          } else {
            fullId = `${cleanUpstream} (helium)`;
          }
        } else {
          fullId = 'gemini-helium-worker-agy (helium)';
        }
      } else if (workerVariant === 'neon') {
        compactId = 'worker-agy-neon';
        if (cleanUpstream && !/^MODEL_PLACEHOLDER_/i.test(cleanUpstream)) {
          if (/\([^)]+\)\s*$/.test(cleanUpstream)) {
            fullId = normalizeOrchestratorAnnotationSuffix(cleanUpstream);
          } else if (/(?:worker-agy)/i.test(cleanUpstream)) {
            fullId = `${cleanUpstream} (neon)`;
          } else if (/\bneon\b/i.test(cleanUpstream)) {
            fullId = cleanUpstream;
          } else {
            fullId = `${cleanUpstream} (neon)`;
          }
        } else {
          fullId = 'gemini-neon-worker-agy (neon)';
        }
      } else if (workerVariant) {
        compactId = `worker-agy-${workerVariant}`;
        const variantDashed = workerVariant.replace(/\./g, '-');
        const upstreamLower = cleanUpstream.toLowerCase();
        const mentionsVariant =
          upstreamLower.includes(workerVariant) || upstreamLower.includes(variantDashed);
        fullId =
          cleanUpstream && !/^MODEL_PLACEHOLDER_/i.test(cleanUpstream)
            ? mentionsVariant || /\([^)]+\)\s*$/.test(cleanUpstream)
              ? normalizeOrchestratorAnnotationSuffix(cleanUpstream)
              : `${cleanUpstream} (${workerVariant})`
            : `worker-agy-${workerVariant}`;
      } else {
        compactId = 'worker-agy';
        fullId = cleanUpstream || 'worker-agy';
      }
    } else if (resolvedOrchVariant === 'neon') {
      compactId = 'orchestrator-neon';
      fullId = buildKnownGeminiOrchFullId('neon', 'gemini-pro-orchestrator-neon');
    } else if (resolvedOrchVariant === 'argon') {
      compactId = 'orchestrator-argon';
      fullId = buildKnownGeminiOrchFullId('argon', 'gemini-pro-orchestrator-argon');
    } else if (resolvedOrchVariant === 'carbon') {
      compactId = 'orchestrator-carbon';
      fullId = buildKnownGeminiOrchFullId('carbon', 'gemini-pro-orchestrator');
    } else if (resolvedOrchVariant) {
      compactId = `orchestrator-${resolvedOrchVariant}`;
      const cleanUpstream = stripCompactionMarker(upstreamText || responseText || '').trim();
      const variantDashed = resolvedOrchVariant.replace(/\./g, '-');
      const upstreamLower = cleanUpstream.toLowerCase();
      const mentionsVariant =
        upstreamLower.includes(resolvedOrchVariant) || upstreamLower.includes(variantDashed);
      if (cleanUpstream && !/^(?:MODEL_PLACEHOLDER_|orch-)/i.test(cleanUpstream)) {
        fullId =
          mentionsVariant || /\([^)]+\)\s*$/.test(cleanUpstream)
            ? normalizeOrchestratorAnnotationSuffix(cleanUpstream)
            : `${cleanUpstream} (${resolvedOrchVariant})`;
      } else {
        const isNonGeminiOrch =
          /\b(?:claude|anthropic|opus|sonnet|haiku|fable|mythos|gpt|openai)\b/i.test(
            `${combined} ${resolvedOrchVariant}`
          );
        fullId = isNonGeminiOrch
          ? `orchestrator-${resolvedOrchVariant}`
          : `gemini-pro-orchestrator-${resolvedOrchVariant}`;
      }
    }
    if (compactId) {
      const baseText = orchestratorMode === 'full' ? fullId : compactId;
      const text = `${baseText}${compactionSuffix}`;
      const multiUpstream =
        Array.isArray(target.upstreamModels) && target.upstreamModels.length > 1
          ? target.upstreamModels.map((u) => normalizeOrchestratorAnnotationSuffix(u)).join(' / ')
          : '';
      const title = multiUpstream || `${fullId}${compactionSuffix}`;
      return {
        text,
        baseText,
        compactionSuffix,
        isCompaction,
        title,
        isOrchestratorSeries: true,
      };
    }
  }

  const rawSelected =
    (showUpstream
      ? upstreamText || responseText || shortText || labelText
      : preferLabelInShort
        ? labelText || shortText
        : shortText || labelText) || fallback;
  const cleanRawBase = stripCompactionMarker(rawSelected) || fallback;
  const rawDisplayBase =
    modelDisplayMode === 'short'
      ? preferLabelInShort
        ? labelText
          ? formatShortEffortSpacing(
              normalizeGeminiElementShortName(normalizeGeminiElementLabel(cleanRawBase))
            )
          : formatGeminiShortAlias(cleanRawBase)
        : formatGeminiShortAlias(cleanRawBase)
      : cleanRawBase;
  const baseText = showUpstream
    ? appendThinkingEffortIfMissing(rawDisplayBase, [shortText, labelText, modelKeyText])
    : rawDisplayBase;
  const text = `${baseText}${compactionSuffix}`;
  const fullUpstreamWithSuffix = `${cleanRawBase}${compactionSuffix}`;
  const standardTitle =
    showUpstream && Array.isArray(target.upstreamModels) && target.upstreamModels.length > 1
      ? target.upstreamModels.join(' / ')
      : showUpstream
        ? fullUpstreamWithSuffix
        : text;
  return {
    text,
    baseText,
    compactionSuffix,
    isCompaction,
    title: standardTitle,
    isOrchestratorSeries: false,
  };
}

export function isFullyUnpricedModel(model) {
  const calls = Number(model.calls || 0);
  return calls > 0 && Number(model.unpricedCalls || 0) >= calls && !(model.costUsd > 0);
}

/**
 * 按当前显示策略 (`resolveModelDisplayInfo`) 解析出的最终展示名称对模型统计列表执行二次去重归并，
 * 确保当多个外层模型槽位映射到同一展示名（例如切换至“原始模型 ID”后共享同一 `upstreamName`）时，
 * 不会在排行榜或总览中出现重复同名行，同时完整累加 Token、调用次数、未定价计数与速度/首字加权均值。
 *
 * @param {object[]} [models=[]]
 * @param {object|boolean} [settings={}]
 * @param {{ preferLabelInShort?: boolean, fallback?: string }} [options={}]
 * @returns {object[]}
 */
export function mergeModelsByDisplayName(models = [], settings = {}, options = {}) {
  if (!Array.isArray(models) || models.length === 0) return [];
  const showUpstream =
    typeof settings === 'boolean'
      ? settings
      : normalizeModelDisplayMode(settings?.modelDisplayMode, settings?.showUpstreamModel) !== 'short';
  const byDisplay = new Map();

  for (const m of models) {
    if (!m || typeof m !== 'object') continue;
    const disp = resolveModelDisplayInfo(m, settings, options);
    const key = String(disp.text || options?.fallback || '—').trim() || '—';

    const calls = Math.max(0, Number(m.calls || 0));
    const inTok = Math.max(0, Number(m.inputTokens || 0));
    const cacheTok = Math.max(0, Number(m.cacheReadTokens || 0));
    const outTok = Math.max(0, Number(m.outputTokens || 0));
    const thinkTok = Math.max(0, Number(m.thinkingTokens || 0));
    const respTok =
      m.responseTokens != null
        ? Math.max(0, Number(m.responseTokens))
        : Math.max(0, outTok - thinkTok);
    const totTok = Math.max(0, Number(m.totalTokens ?? inTok + cacheTok + outTok));
    const costUsd = Number.isFinite(Number(m.costUsd)) ? Math.max(0, Number(m.costUsd)) : 0;
    const unpricedCalls = Math.max(0, Number(m.unpricedCalls || 0));

    const speedSampleCount = Math.max(0, Number(m.speedSummary?.sampleCount || 0));
    const speedExcludedCount = Math.max(0, Number(m.speedSummary?.excludedCount || 0));
    const speedWeight = speedSampleCount > 0 ? speedSampleCount : Math.max(1, outTok || calls || 1);
    const hasSpeed =
      m.avgTokPerSec != null && Number.isFinite(Number(m.avgTokPerSec)) && Number(m.avgTokPerSec) > 0;
    const rawSpeedTokens = Number(m.speedSummary?.tokens);
    const rawSpeedSeconds = Number(m.speedSummary?.seconds);
    const hasExactSpeedSummary =
      Number.isFinite(rawSpeedTokens) &&
      Number.isFinite(rawSpeedSeconds) &&
      rawSpeedSeconds > 0 &&
      rawSpeedTokens >= 0;

    const ttftSampleCount = Math.max(0, Number(m.ttftSampleCount || 0));
    const ttftWeight = ttftSampleCount > 0 ? ttftSampleCount : Math.max(1, calls || 1);
    const hasTtft =
      m.avgTtftSec != null && Number.isFinite(Number(m.avgTtftSec)) && Number(m.avgTtftSec) >= 0;

    let acc = byDisplay.get(key);
    if (!acc) {
      const initExcludedReasons = {};
      if (m.speedSummary?.excludedReasons && typeof m.speedSummary.excludedReasons === 'object') {
        for (const [rk, rv] of Object.entries(m.speedSummary.excludedReasons)) {
          const cnt = Math.max(0, Number(rv || 0));
          if (cnt > 0) initExcludedReasons[rk] = cnt;
        }
      }
      acc = {
        baseItem: m,
        mergedCount: 1,
        displayText: key,
        firstTitle: disp.title || key,
        titleSet: new Set(disp.title ? [disp.title] : []),
        upstreamSet: new Set(
          Array.isArray(m.upstreamModels) ? m.upstreamModels.filter(Boolean) : []
        ),
        sourceLabels: m.label ? [m.label] : [],
        calls,
        inputTokens: inTok,
        cacheReadTokens: cacheTok,
        outputTokens: outTok,
        thinkingTokens: thinkTok,
        responseTokens: respTok,
        totalTokens: totTok,
        costUsd,
        unpricedCalls,
        speedSummaries: m.speedSummary ? [m.speedSummary] : [],
        allSpeedHaveBins: !hasSpeed || Boolean(m.speedSummary?.rateBins),
        allSpeedExact: !hasSpeed || hasExactSpeedSummary,
        speedTokens: hasExactSpeedSummary ? rawSpeedTokens : 0,
        speedSeconds: hasExactSpeedSummary ? rawSpeedSeconds : 0,
        speedWeightedSum: hasSpeed ? Number(m.avgTokPerSec) * speedWeight : 0,
        speedWeight: hasSpeed ? speedWeight : 0,
        speedSampleCount,
        speedExcludedCount,
        speedExcludedReasons: initExcludedReasons,
        ttftWeightedSum: hasTtft ? Number(m.avgTtftSec) * ttftWeight : 0,
        ttftWeight: hasTtft ? ttftWeight : 0,
        ttftSampleCount,
        anomalySteps: Math.max(0, Number(m.anomalySteps || 0)),
        anomalyCount: Math.max(0, Number(m.anomalyCount || 0)),
        anomalyDangerCount: Math.max(0, Number(m.anomalyDangerCount || 0)),
        anomalyTotalDelaySec: Math.max(0, Number(m.anomalyTotalDelaySec || 0)),
        anomalyByKind:
          m.anomalyByKind && typeof m.anomalyByKind === 'object' ? { ...m.anomalyByKind } : {},
      };
      if (m.upstreamName) acc.upstreamSet.add(m.upstreamName);
      byDisplay.set(key, acc);
      continue;
    }

    acc.mergedCount += 1;
    if (disp.title) acc.titleSet.add(disp.title);
    if (Array.isArray(m.upstreamModels)) {
      for (const u of m.upstreamModels) {
        if (u) acc.upstreamSet.add(u);
      }
    }
    if (m.upstreamName) acc.upstreamSet.add(m.upstreamName);
    if (m.label && !acc.sourceLabels.includes(m.label)) {
      acc.sourceLabels.push(m.label);
    }

    acc.calls += calls;
    acc.inputTokens += inTok;
    acc.cacheReadTokens += cacheTok;
    acc.outputTokens += outTok;
    acc.thinkingTokens += thinkTok;
    acc.responseTokens += respTok;
    acc.totalTokens += totTok;
    acc.costUsd += costUsd;
    acc.unpricedCalls += unpricedCalls;

    acc.anomalySteps += Math.max(0, Number(m.anomalySteps || 0));
    acc.anomalyCount += Math.max(0, Number(m.anomalyCount || 0));
    acc.anomalyDangerCount += Math.max(0, Number(m.anomalyDangerCount || 0));
    acc.anomalyTotalDelaySec += Math.max(0, Number(m.anomalyTotalDelaySec || 0));
    if (m.anomalyByKind && typeof m.anomalyByKind === 'object') {
      for (const [ak, av] of Object.entries(m.anomalyByKind)) {
        const cnt = Math.max(0, Number(av || 0));
        if (cnt > 0) acc.anomalyByKind[ak] = (acc.anomalyByKind[ak] || 0) + cnt;
      }
    }

    if (m.speedSummary) acc.speedSummaries.push(m.speedSummary);
    if (hasSpeed && !m.speedSummary?.rateBins) acc.allSpeedHaveBins = false;
    if (hasSpeed && !hasExactSpeedSummary) acc.allSpeedExact = false;
    if (hasExactSpeedSummary) {
      acc.speedTokens += rawSpeedTokens;
      acc.speedSeconds += rawSpeedSeconds;
    }
    if (hasSpeed) {
      acc.speedWeightedSum += Number(m.avgTokPerSec) * speedWeight;
      acc.speedWeight += speedWeight;
    }
    acc.speedSampleCount += speedSampleCount;
    acc.speedExcludedCount += speedExcludedCount;
    if (m.speedSummary?.excludedReasons && typeof m.speedSummary.excludedReasons === 'object') {
      for (const [rk, rv] of Object.entries(m.speedSummary.excludedReasons)) {
        const cnt = Math.max(0, Number(rv || 0));
        if (cnt > 0) acc.speedExcludedReasons[rk] = (acc.speedExcludedReasons[rk] || 0) + cnt;
      }
    }

    if (hasTtft) {
      acc.ttftWeightedSum += Number(m.avgTtftSec) * ttftWeight;
      acc.ttftWeight += ttftWeight;
    }
    acc.ttftSampleCount += ttftSampleCount;
  }

  return Array.from(byDisplay.values()).map((acc) => {
    if (acc.mergedCount === 1) {
      return {
        ...acc.baseItem,
        displayText: acc.displayText,
        displayTitle: acc.firstTitle,
        sourceLabels: acc.sourceLabels,
      };
    }
    const promptTok = acc.inputTokens + acc.cacheReadTokens;
    const cacheHitPct = promptTok > 0 ? +((acc.cacheReadTokens / promptTok) * 100).toFixed(1) : 0;
    const mergedRates = acc.allSpeedHaveBins ? mergeSpeedRateBins(acc.speedSummaries) : null;
    const rawAvgTps = mergedRates
      ? mergedRates.avgTokPerSec
      : acc.allSpeedExact && acc.speedSeconds > 0
        ? acc.speedTokens / acc.speedSeconds
        : acc.speedWeight > 0
          ? acc.speedWeightedSum / acc.speedWeight
          : null;
    const avgTokPerSec = rawAvgTps !== null ? +rawAvgTps.toFixed(1) : null;
    const avgTtftSec =
      acc.ttftWeight > 0 ? +(acc.ttftWeightedSum / acc.ttftWeight).toFixed(1) : null;
    const upstreamModels = Array.from(acc.upstreamSet);
    const displayTitle =
      showUpstream && upstreamModels.length > 1
        ? upstreamModels.join(' / ')
        : Array.from(acc.titleSet).join(' / ') || acc.displayText;

    return {
      ...acc.baseItem,
      calls: acc.calls,
      inputTokens: acc.inputTokens,
      cacheReadTokens: acc.cacheReadTokens,
      outputTokens: acc.outputTokens,
      thinkingTokens: acc.thinkingTokens,
      responseTokens: acc.responseTokens,
      totalTokens: acc.totalTokens,
      costUsd: +acc.costUsd.toFixed(6),
      unpricedCalls: acc.unpricedCalls,
      cacheHitPct,
      avgTokPerSec,
      avgTtftSec,
      ttftSampleCount: acc.ttftSampleCount,
      ...(acc.anomalyCount > 0
        ? {
            anomalySteps: acc.anomalySteps,
            anomalyCount: acc.anomalyCount,
            anomalyDangerCount: acc.anomalyDangerCount,
            anomalyTotalDelaySec: +acc.anomalyTotalDelaySec.toFixed(1),
            anomalyByKind: acc.anomalyByKind,
          }
        : {}),
      speedSummary: acc.speedSummaries.length > 0
        ? (() => {
            const {
              rateBins: _droppedBins,
              tokens: _droppedTokens,
              seconds: _droppedSeconds,
              ...baseSummary
            } = acc.baseItem.speedSummary || {};
            return {
              ...baseSummary,
              ...(acc.allSpeedExact
                ? { tokens: acc.speedTokens, seconds: +acc.speedSeconds.toFixed(6) }
                : {}),
              sampleCount: acc.speedSampleCount,
              excludedCount: acc.speedExcludedCount,
              excludedReasons: acc.speedExcludedReasons,
              avgTokPerSec: rawAvgTps,
              ...mergedRates,
            };
          })()
        : undefined,
      upstreamModels,
      displayText: acc.displayText,
      displayTitle,
      sourceLabels: acc.sourceLabels,
    };
  });
}

/**
 * 根据代理索引返回对应的微边框语义徽章样式类名。
 *
 * @param {number} [index=0]
 * @param {boolean} [isMain=false]
 * @returns {string}
 */
export function getAgentBadgeClass(index = 0, isMain = false) {
  if (isMain || index <= 0) return 'badge-main';
  const slot = ((index - 1) % 3) + 1;
  return `badge-sub-${slot}`;
}

function resolveStructuredAgentKind(agent) {
  if (!agent) return 'main';
  if (agent.agentKind) return agent.agentKind;
  if (agent.isMain) return 'main';
  if (agent.isSideQuestion || agent.typeName === 'side_question') return 'side_question';
  if (
    agent.typeName === 'worker' ||
    agent.typeName === 'swarm_worker' ||
    /^Swarm\s+Worker\s*\(/i.test(String(agent.role || ''))
  ) {
    return 'swarm_worker';
  }
  return 'subagent';
}

function normalizeSwarmMemberHandle(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return '';
  const wrapper = trimmed.match(/^Swarm\s+Worker\s*\(([^)]+)\)\s*$/i);
  const inner = (wrapper ? wrapper[1] : trimmed).replace(/^@+/, '').trim();
  if (
    !inner ||
    inner === '蜂群' ||
    inner === '工蜂' ||
    inner.toLowerCase() === 'swarm' ||
    inner.toLowerCase() === 'worker' ||
    inner.toLowerCase() === 'swarm worker'
  ) {
    return '';
  }
  return `@${inner}`;
}

/**
 * 基于结构化 `agentKind` / `agentOrdinal` 格式化主/子代理、蜂群节点或旁路提问的紧凑徽章文本（零正则反拆中文）。
 *
 * @param {object|null|undefined} agent
 * @returns {string}
 */
export function formatAgentBadgeText(agent) {
  if (!agent) return t('fmt.mainBadge');
  const kind = resolveStructuredAgentKind(agent);
  if (kind === 'all') return t('header.scopeAllShort');
  if (kind === 'main') return t('fmt.mainBadge');
  if (kind === 'side_question') {
    const ord = Number(agent.agentOrdinal || agent.sideIndex || 0);
    if (ord > 0) return t('fmt.sideBadge', { index: ord });
    if (!isEnglishLocale() && agent.badgeText) return String(agent.badgeText);
    return t('fmt.sideBadgeShort');
  }
  if (kind === 'swarm_worker') {
    const ord = Number(agent.agentOrdinal || agent.index || 0);
    if (ord > 0) return t('fmt.swarmBadge', { index: ord });
    if (!isEnglishLocale() && agent.badgeText) return String(agent.badgeText);
    return t('fmt.swarmBadgeShort');
  }
  const ord = Number(agent.agentOrdinal || agent.index || 0);
  if (ord > 0) return t('fmt.subBadge', { index: ord });
  if (!isEnglishLocale() && agent.badgeText) return String(agent.badgeText);
  return t('fmt.subBadgeShort');
}

/**
 * 基于结构化 `agentKind` / `agentOrdinal` / `customRole` 格式化代理完整显示名称（零正则反拆中文）。
 *
 * @param {object|null|undefined} agent
 * @returns {string}
 */
export function formatAgentLabel(agent) {
  if (!agent) return t('fmt.mainAgent');
  const kind = resolveStructuredAgentKind(agent);
  if (kind === 'all') return t('header.scopeAll');
  if (kind === 'main') return t('fmt.mainAgent');

  const rawCustom =
    agent.customRole !== undefined
      ? String(agent.customRole || '').trim()
      : String(agent.role || '').trim();
  if (kind === 'side_question') {
    const ord = Number(agent.agentOrdinal || agent.sideIndex || 0);
    const baseLabel = ord > 0 ? `${t('fmt.sideQuestion')} #${ord}` : t('fmt.sideQuestion');
    const isGeneric =
      !rawCustom ||
      rawCustom === baseLabel ||
      rawCustom === agent.shortLabel ||
      rawCustom === t('fmt.sideQuestion') ||
      rawCustom === 'Side Question' ||
      rawCustom === 'side_question';
    return isGeneric ? baseLabel : `${baseLabel} · ${rawCustom}`;
  }

  if (kind === 'swarm_worker') {
    const ord = Number(agent.agentOrdinal || agent.index || 0);
    const baseLabel = ord > 0 ? `${t('fmt.swarmAgent')} #${ord}` : t('fmt.swarmAgent');
    const handle = normalizeSwarmMemberHandle(rawCustom || agent.role || '');
    if (!handle) return baseLabel;
    let auxSuffix = '';
    if (/^@monitor(?:-\d+)?$/i.test(handle)) {
      auxSuffix = ` (${t('fmt.swarmMonitorHint')})`;
    } else if (/^@narrator(?:-\d+)?$/i.test(handle)) {
      auxSuffix = ` (${t('fmt.swarmNarratorHint')})`;
    }
    return `${baseLabel} · ${handle}${auxSuffix}`;
  }

  const ord = Number(agent.agentOrdinal || agent.index || 0);
  const baseLabel = ord > 0 ? `${t('fmt.subAgent')} #${ord}` : t('fmt.subAgent');
  const isGeneric =
    !rawCustom ||
    rawCustom === baseLabel ||
    rawCustom === agent.shortLabel ||
    rawCustom === t('fmt.subAgent') ||
    rawCustom === 'Subagent';
  return isGeneric ? baseLabel : `${baseLabel} · ${rawCustom}`;
}

/**
 * 格式化会话选项右侧元信息（自适应区分纯蜂群、蜂群+子代理混合、常规子代理与单会话步数）。
 *
 * @param {object|null|undefined} conv
 * @returns {string}
 */
export function formatConversationMeta(conv) {
  if (!conv) return '';
  const main = Number(conv.stepCount || 0);
  const totalSubs = Number(conv.subagentCount || 0);
  const swarm = Number(conv.swarmCount || 0);
  const otherSubs = Math.max(0, totalSubs - swarm);
  const total = Number(conv.totalStepCount ?? conv.totalStepsAllAgents ?? main);
  if (swarm > 0 && otherSubs > 0) {
    return t('header.convMetaWithSwarmAndSubs', { main, swarm, subs: otherSubs, total });
  }
  if (swarm > 0) {
    return t('header.convMetaWithSwarm', { main, swarm, total });
  }
  if (totalSubs > 0) {
    return t('header.convMetaWithSubs', { main, subs: totalSubs, total });
  }
  return t('header.convMetaSteps', { count: main });
}

/**
 * 基于后端结构化 `actionKey` + `waitingApproval` 渲染实时动作短标题（兼容自定义 `label` 回退）。
 *
 * @param {object|null|undefined} act
 * @param {string} [fallbackKey='live.thinking']
 * @returns {string}
 */
export function formatLiveActivityLabel(act, fallbackKey = 'live.thinking') {
  if (!act || typeof act !== 'object') return t(fallbackKey);
  let baseLabel = '';
  if (act.actionKey) {
    const i18nKey = `live.act.${act.actionKey}`;
    const translated = t(i18nKey);
    if (translated && translated !== i18nKey) {
      baseLabel = translated;
    }
  }
  if (!baseLabel) {
    baseLabel = String(act.label || '').trim() || t(fallbackKey);
  }
  if (act.waitingApproval) {
    return t('live.act.awaitingApproval', { label: baseLabel });
  }
  return baseLabel;
}

/**
 * 基于后端结构化 `detailKey` 渲染实时动作补充说明（兼容自由文本 `detail`）。
 *
 * @param {object|null|undefined} act
 * @returns {string}
 */
export function formatLiveActivityDetail(act) {
  if (!act || typeof act !== 'object') return '';
  if (act.detailKey === 'compaction_resuming') {
    return t('live.act.compactionResuming');
  }
  return String(act.detail || '');
}

/**
 * 20 色感知均匀色环（无特定模型绑定，兼顾亮/暗背景可读性，彻底消除标准 HSL 绿色/暗红区过度聚集撞色）。
 * 每项为 `[hue, saturationPct, lightnessPct]`。
 */
const PERCEPTUAL_MODEL_COLOR_RING = [
  [217, 82, 53], // Royal Blue
  [14, 80, 52], // Coral / Vermilion
  [162, 74, 41], // Teal / Jade
  [272, 74, 58], // Vivid Violet
  [36, 88, 47], // Rich Amber
  [336, 78, 53], // Rose / Raspberry
  [193, 84, 43], // Cerulean / Cyan
  [138, 66, 41], // Emerald Green
  [246, 74, 60], // Indigo
  [25, 86, 50], // Tangerine Orange
  [306, 70, 52], // Magenta / Orchid
  [177, 76, 39], // Deep Seafoam
  [355, 76, 54], // Crimson Red
  [205, 80, 48], // Ocean Blue
  [45, 88, 44], // Warm Gold
  [288, 68, 55], // Amethyst Purple
  [102, 60, 42], // Leaf Green
  [230, 76, 57], // Cobalt Blue
  [322, 74, 51], // Berry Pink
  [185, 72, 46], // Turquoise
];

/**
 * 提取跨平台、跨语言、同屏三栏（模型排行 / 客户端来源 / 月度统计）严格一致的模型颜色种子字符串。
 *
 * 优先取单模型稳定 `sourceLabels[0]`；若多个外层槽位已在当前显示策略下合并（如 `argon`），
 * 则以规范化 `displayText` 为种子，确保跨客户端与跨月份聚合子集不同时依然映射至完全相同的颜色。
 *
 * @param {object|string|null|undefined} model
 * @returns {string}
 */
export function getCanonicalModelColorSeed(model) {
  const normalizeSeed = (raw) =>
    formatShortEffortSpacing(
      normalizeGeminiElementShortName(normalizeGeminiElementLabel(String(raw || '')))
        .trim()
        .toLowerCase()
        .replace(/\s+/g, ' ')
    );
  if (typeof model === 'string') {
    return normalizeSeed(model);
  }
  if (!model || typeof model !== 'object') return '';
  if (
    Number(model.mergedCount || 0) <= 1 &&
    Array.isArray(model.sourceLabels) &&
    model.sourceLabels.length === 1 &&
    model.sourceLabels[0]
  ) {
    return normalizeSeed(model.sourceLabels[0]);
  }
  const raw =
    model.displayText ||
    model.label ||
    model.modelId ||
    model.baseItem?.modelId ||
    model.shortName ||
    model.name ||
    '';
  return normalizeSeed(raw);
}

function hashModelSeed32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * 基于模型标识通过 32 位雪崩哈希映射至 20 色感知均匀色环，确保跨电脑同模型同色且无需硬编码颜色表。
 *
 * @param {object|string|null|undefined} seedOrModel
 * @returns {string}
 */
export function resolveDeterministicModelColor(seedOrModel) {
  const seed = getCanonicalModelColorSeed(seedOrModel);
  if (!seed) return 'var(--accent-primary)';
  const h = hashModelSeed32(seed);
  const [hue, sat, light] = PERCEPTUAL_MODEL_COLOR_RING[h % PERCEPTUAL_MODEL_COLOR_RING.length];
  return `hsl(${hue} ${sat}% ${light}%)`;
}
