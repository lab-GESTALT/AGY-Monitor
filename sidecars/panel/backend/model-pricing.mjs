/**
 * @fileoverview 模型身份识别、展示名称规范化与单步 API 等效成本计算。
 *
 * 核心原则：
 * 1. 优先融合服务端下发的动态模型目录 (`dynamicModelMap`)、静态占位符表 (`PLACEHOLDER_MAP`)
 *    与真实响应模型 (`responseModel`)，并优先匹配含档位后缀的精确价格条目；
 * 2. 价格未知或模型身份无法确认时，严格返回 `pricing: null` 与 `costUsd: null`，
 *    绝不借用其他模型单价伪造费用。
 */

import {
  getCanonicalBaseModelLabel,
  hasExplicitEffortKeySuffix,
  normalizeGeminiElementLabel,
  normalizeGeminiElementShortName,
  normalizeOrchestratorAnnotationSuffix,
  splitModelLabelAndEffort,
  stripShortEffortSuffix,
} from '../shared/model-name-normalization.mjs';
import { parseIsoMs } from '../trajectory-metrics.mjs';
import { MODEL_PRICING, PLACEHOLDER_MAP } from './pricing-catalog.mjs';

/**
 * 根据 API 提供商枚举或模型标识符推断所属模型家族（`'Gemini'` | `'Claude'` | `'GPT'` | `'Other'`）。
 * 注意：先匹配更具体的 `ANTHROPIC`/`CLAUDE` 与 `OPENAI`/`GPT`（含 `o1`/`o3`/`o4` 系列），
 * 防止 `API_PROVIDER_GOOGLE_VERTEX_ANTHROPIC` 被宽泛的 `GOOGLE` 子串抢先误判为 `'Gemini'`。
 *
 * @param {string} [rawModelKey=''] 原始模型键名或占位符
 * @param {string} [modelId=''] 规范化模型 ID
 * @param {string} [apiProvider=''] 上游 API 提供商枚举字符串
 * @param {string} [displayLabel=''] 已解析的模型展示标签
 * @returns {'Gemini'|'Claude'|'GPT'|'Other'}
 */
function inferFamilyFromProviderOrKey(
  rawModelKey = '',
  modelId = '',
  apiProvider = '',
  displayLabel = ''
) {
  const prov = String(apiProvider || '').toUpperCase();
  if (prov.includes('ANTHROPIC') || prov.includes('CLAUDE')) return 'Claude';
  if (prov.includes('OPENAI') || prov.includes('GPT')) return 'GPT';
  if (prov.includes('GEMINI') || prov.includes('GOOGLE')) return 'Gemini';

  const combined = `${rawModelKey} ${modelId} ${displayLabel}`.toUpperCase();
  if (
    combined.includes('ANTHROPIC') ||
    combined.includes('CLAUDE') ||
    combined.includes('FABLE') ||
    combined.includes('MYTHOS') ||
    combined.includes('SONNET') ||
    combined.includes('OPUS') ||
    combined.includes('HAIKU')
  ) {
    return 'Claude';
  }
  if (
    combined.includes('GPT') ||
    combined.includes('OPENAI') ||
    /\bO[134](?:[-_\s]|$)/.test(combined)
  ) {
    return 'GPT';
  }
  if (
    combined.includes('GEMINI') ||
    combined.includes('CARBON') ||
    combined.includes('ARGON') ||
    combined.includes('NEON') ||
    combined.includes('HYDROGEN') ||
    combined.includes('HELIUM') ||
    combined.includes('ORCHESTRATOR') ||
    combined.includes('HELIX') ||
    combined.includes('NANO-BANANA') ||
    combined.includes('NANO BANANA') ||
    combined.includes('FLASH') ||
    combined.includes('GOOGLE')
  ) {
    return 'Gemini';
  }
  return 'Other';
}

const EXPLICIT_WORKER_SLUG_RE =
  /^(?:orchestrator-worker-[a-z0-9.-]+|[a-z0-9][a-z0-9.-]*-worker-agy)$/i;

/**
 * 判断一组模型标识字段是否指向 Gemini 4 Neon 系列模型（含 M535 及 M537 Orchestrator (Neon)）。
 *
 * @param {...string} parts 待检测的标识片段
 * @returns {boolean}
 */
export function isNeonModelIdentifier(...parts) {
  const nonEmpty = parts.map((p) => String(p || '').trim()).filter(Boolean);
  if (
    nonEmpty.some(
      (p) =>
        EXPLICIT_WORKER_SLUG_RE.test(p) &&
        !/^(?:gemini-(?:4-)?neon-worker-agy|orchestrator-worker-neon)$/i.test(p)
    )
  ) {
    return false;
  }
  const text = nonEmpty.join(' ');
  if (
    /\bgemini-(?:flash|(?:4-)?(?:helium|hydrogen))-worker-agy\b|\borchestrator-worker-(?:helium|hydrogen)\b/i.test(
      text
    )
  ) {
    return false;
  }
  if (
    /\b(?:hydrogen|helium)\b|MODEL_PLACEHOLDER_M(?:669|52[5678])\b/i.test(text) &&
    !/\bneon\b|MODEL_PLACEHOLDER_M53[57]\b/i.test(text)
  ) {
    return false;
  }
  const explicitVariant = extractExplicitOrchestratorVariant(...parts);
  if (explicitVariant && explicitVariant !== 'neon') {
    return false;
  }
  return /\bneon\b|gemini-(?:4-)?neon|MODEL_PLACEHOLDER_M53[57]\b/i.test(text);
}

/**
 * 判断一组模型标识字段是否指向 Gemini 4 Argon 系列模型（含 M417/M418/M419 及 M681 Orchestrator (Argon)）。
 *
 * @param {...string} parts 待检测的标识片段
 * @returns {boolean}
 */
export function isArgonModelIdentifier(...parts) {
  const nonEmpty = parts.map((p) => String(p || '').trim()).filter(Boolean);
  if (nonEmpty.some((p) => EXPLICIT_WORKER_SLUG_RE.test(p))) {
    return false;
  }
  const text = nonEmpty.join(' ');
  if (
    /\bgemini-(?:flash|(?:4-)?(?:helium|hydrogen|neon))-worker-agy\b|\borchestrator-worker-(?:helium|hydrogen|neon)\b/i.test(
      text
    )
  ) {
    return false;
  }
  if (
    /\b(?:hydrogen|helium)\b|MODEL_PLACEHOLDER_M(?:669|52[5678])\b/i.test(text) &&
    !/\bargon\b|MODEL_PLACEHOLDER_M(?:41[789]|681)\b/i.test(text)
  ) {
    return false;
  }
  const explicitVariant = extractExplicitOrchestratorVariant(...parts);
  if (explicitVariant && explicitVariant !== 'argon') {
    return false;
  }
  return /argon|MODEL_PLACEHOLDER_M(?:41[789]|681)\b/i.test(text);
}

/**
 * 将 Orchestrator 变体标签或路由后缀归一化为紧凑代号（如 `"Claude Opus 5.5"` -> `"opus-5.5"`、`"Xenon"` -> `"xenon"`）。
 *
 * @param {string} [raw='']
 * @returns {string}
 */
function normalizeOrchestratorVariantSlug(raw = '') {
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

/**
 * 从一组标识字段中提取显式的非通用 Orchestrator 变体代号（如 `Orchestrator (Opus 5.5)` -> `'opus-5.5'`、
 * `Orchestrator (Xenon)` -> `'xenon'`、`claude-opus-5-5-orchestrator` -> `'opus-5.5'`）。未命中时返回空字符串。
 *
 * @param {...string} parts
 * @returns {string}
 */
function extractExplicitOrchestratorVariant(...parts) {
  for (const rawPart of parts) {
    const part = String(rawPart || '').trim();
    if (!part) continue;
    const parenAfter = part.match(/\bOrchestrator\s*\(\s*([^)]+?)\s*\)/i);
    if (parenAfter) {
      const v = normalizeOrchestratorVariantSlug(parenAfter[1]);
      if (v) return v;
    }
    const parenBefore = part.match(
      /^([a-z0-9][a-z0-9.\s-]{0,40}?)\s*\(\s*Orchestrator\s*\)(?:\s*\[[^\]]+\])?$/i
    );
    if (parenBefore) {
      const v = normalizeOrchestratorVariantSlug(parenBefore[1]);
      if (v) return v;
    }
    const { modelName: effortlessPart } = splitModelLabelAndEffort(part);
    const spaceGemini = effortlessPart.match(
      /^Orchestrator\s+Gemini\s+(?:4\s+)?([a-z0-9][a-z0-9.\s-]{0,32})$/i
    );
    if (spaceGemini) {
      const v = normalizeOrchestratorVariantSlug(spaceGemini[1]);
      if (v) return v;
    }
    const spaceClaude = effortlessPart.match(
      /^Orchestrator\s+(?:Claude\s+)?(Opus|Sonnet|Haiku|Fable|Mythos)\s+(\d+(?:\.\d+)?)$/i
    );
    if (spaceClaude) {
      const v = normalizeOrchestratorVariantSlug(`${spaceClaude[1]} ${spaceClaude[2]}`);
      if (v) return v;
    }
    const spaceElement = effortlessPart.match(
      /^Orchestrator\s+(Argon|Carbon|Neon|Hydrogen|Helium|Helix)$/i
    );
    if (spaceElement) {
      const v = normalizeOrchestratorVariantSlug(spaceElement[1]);
      if (v) return v;
    }
    const prefixSlug = part.match(
      /\b(?:gemini-pro-orchestrator|orchestrator|orch)-([a-z0-9]+(?:[.-][a-z0-9]+)*)(?=·|\s|$)/i
    );
    if (prefixSlug) {
      const v = normalizeOrchestratorVariantSlug(prefixSlug[1]);
      if (v) return v;
    }
    const suffixSlug = part.match(/\b([a-z0-9]+(?:[.-][a-z0-9]+)*)-orchestrator(?=·|\s|$)/i);
    if (suffixSlug && !/^gemini-pro$/i.test(suffixSlug[1])) {
      const v = normalizeOrchestratorVariantSlug(suffixSlug[1]);
      if (v) return v;
    }
  }
  return '';
}

/**
 * 判断一组模型标识字段是否指向 Gemini 4 Carbon 系列模型（含 M427/M429/M437/M438 及 M667 Orchestrator (Carbon)）。
 * 仅当显式命中 Carbon 标识，或裸 `gemini-pro-orchestrator` 不携带任何其他变体代号时才判定为 Carbon，
 * 防止未来新增 `Orchestrator (<新代号>)` 被静默误判为 Carbon。
 *
 * @param {...string} parts 待检测的标识片段
 * @returns {boolean}
 */
export function isCarbonModelIdentifier(...parts) {
  const nonEmpty = parts.map((p) => String(p || '').trim()).filter(Boolean);
  if (nonEmpty.some((p) => EXPLICIT_WORKER_SLUG_RE.test(p))) {
    return false;
  }
  const text = nonEmpty.join(' ');
  if (/\bcarbon\b|gemini-(?:4-)?carbon|MODEL_PLACEHOLDER_M(?:42[79]|43[78])\b/i.test(text)) {
    return true;
  }
  if (
    /\bhydrogen\b|\bgemini-flash-worker-agy\b|MODEL_PLACEHOLDER_M(?:669|52[5678])\b/i.test(text) ||
    /\bhelium\b|gemini-(?:4-)?helium/i.test(text) ||
    /\bneon\b|gemini-(?:4-)?neon|MODEL_PLACEHOLDER_M53[57]\b/i.test(text) ||
    /\bargon\b|MODEL_PLACEHOLDER_M(?:41[789]|681)\b/i.test(text) ||
    /\b(?:claude|anthropic|opus|sonnet|haiku|fable|mythos|gpt|openai)\b/i.test(text) ||
    /\bOrchestrator\s+Worker\b|-worker-agy\b/i.test(text)
  ) {
    return false;
  }
  const explicitVariant = extractExplicitOrchestratorVariant(...parts);
  if (explicitVariant && explicitVariant !== 'carbon') {
    return false;
  }
  return /\bMODEL_PLACEHOLDER_M667\b|\bgemini-pro-orchestrator\b(?![-_][a-z0-9])/i.test(text);
}

/**
 * 剥离模型展示名称末尾的思考档位后缀（如 `(XHigh)`、`(High)`、`(Medium)`、`(Thinking)`），提取基础模型族名。
 * 保留 `(Carbon)` / `(Argon)` / `(Neon)` 后缀，以便不同 Orchestrator 系列在汇总表中保持分列。
 *
 * @param {string} [label='']
 * @returns {string}
 */
export function getBaseModelLabel(label = '') {
  return getCanonicalBaseModelLabel(label, String(label || 'Unknown Model'));
}

const SLUG_TIER_LABELS = {
  max: 'Max',
  xhigh: 'XHigh',
  'extra-high': 'XHigh',
  extra: 'XHigh',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  minimal: 'Minimal',
  'extra-low': 'Extra Low',
  tiered: 'Tiered',
};

/**
 * 将严格匹配的 `gemini-3.1-pro`、`gemini-3.5-flash-lite`、`gemini-4-carbon` 或已知内部路由别名转为人类可读标签。
 * 使用行尾锚点 `$` 防止未收录新后缀（如 `gemini-3.1-pro-ultra-v2`）被静默截断伪装成旧模型获取错误定价。
 *
 * @param {string} [slug='']
 * @returns {string}
 */
export function formatGenericModelSlug(slug = '') {
  const s = String(slug || '')
    .trim()
    .replace(/^session-display:/i, '');
  if (!s || /^MODEL_PLACEHOLDER_/i.test(s)) return '';
  if (/^gemini-(?:4-)?argon-(?:b|f|trial|disabled)$/i.test(s)) return 'Gemini Argon';
  if (/^gemini-3\.8-flash-n$/i.test(s)) return 'Gemini 3.8 Flash';
  if (/^gemini-3\.7-flash-safety-le$/i.test(s)) return 'Gemini 3.7 Flash';
  if (/^gemini-3-flash-(?:[abd]|agent)$/i.test(s)) return 'Gemini 3.5 Flash';
  if (/^gemini-3-flash-c$/i.test(s)) return 'Gemini 3 Flash';
  if (/^gemini-pro-(?:default|agent|b)$/i.test(s)) return 'Gemini 3.1 Pro';
  const nanoBananaMatch = s.match(/^(?:gemini-)?nano-banana-(\d+(?:\.\d+)?)(?:-(preview))?$/i);
  if (nanoBananaMatch) {
    const prev = nanoBananaMatch[2] ? ' (Preview)' : '';
    return `Gemini Nano Banana ${nanoBananaMatch[1]}${prev}`;
  }
  const imgMatch = s.match(
    /^gemini-(\d+(?:\.\d+)?)-(pro|flash)(?:-(lite))?-image(?:-(preview))?$/i
  );
  if (imgMatch) {
    const ver = imgMatch[1];
    const tier = imgMatch[2].charAt(0).toUpperCase() + imgMatch[2].slice(1).toLowerCase();
    const lite = imgMatch[3] ? ' Lite' : '';
    const prev = imgMatch[4] ? ' (Preview)' : '';
    return `Gemini ${ver} ${tier}${lite} Image${prev}`;
  }
  const m = s.match(
    /^gemini-(\d+(?:\.\d+)?)-(pro|flash|argon|carbon|neon|hydrogen|helium|helix)(?:-(lite))?(?:-(max|xhigh|extra-high|extra|high|medium|low|minimal|extra-low|tiered|preview))?$/i
  );
  if (m) {
    const ver = m[1];
    const tierLower = m[2].toLowerCase();
    const tier = tierLower.charAt(0).toUpperCase() + tierLower.slice(1);
    const lite = m[3] ? ' Lite' : '';
    const suffixKey = m[4] ? m[4].toLowerCase() : '';
    const tierSuffix = SLUG_TIER_LABELS[suffixKey] ? ` (${SLUG_TIER_LABELS[suffixKey]})` : '';
    const isElementCodename =
      tierLower === 'argon' ||
      tierLower === 'carbon' ||
      tierLower === 'neon' ||
      tierLower === 'hydrogen' ||
      tierLower === 'helium' ||
      tierLower === 'helix';
    if (ver === '4' && isElementCodename) {
      return `Gemini ${tier}${lite}${tierSuffix}`;
    }
    return `Gemini ${ver} ${tier}${lite}${tierSuffix}`;
  }
  const codenameMatch = s.match(
    /^gemini-(argon|carbon|neon|hydrogen|helium|helix)(?:-(max|xhigh|extra-high|extra|high|medium|low|minimal|extra-low|tiered|preview))?$/i
  );
  if (codenameMatch) {
    const codename =
      codenameMatch[1].charAt(0).toUpperCase() + codenameMatch[1].slice(1).toLowerCase();
    const suffixKey = codenameMatch[2] ? codenameMatch[2].toLowerCase() : '';
    const tierSuffix = SLUG_TIER_LABELS[suffixKey] ? ` (${SLUG_TIER_LABELS[suffixKey]})` : '';
    return `Gemini ${codename}${tierSuffix}`;
  }
  const orchVariantMatch = s.match(/^gemini-pro-orchestrator-([a-z0-9]+)$/i);
  if (orchVariantMatch) {
    const variant =
      orchVariantMatch[1].charAt(0).toUpperCase() + orchVariantMatch[1].slice(1).toLowerCase();
    return `Orchestrator (${variant})`;
  }
  if (/^(?:claude-opus-5[.-]5-orchestrator|orchestrator-(?:claude-)?opus-5[.-]5)$/i.test(s)) {
    return 'Orchestrator (Opus 5.5)';
  }
  if (/^(?:gemini-(?:flash|(?:4-)?hydrogen)-worker-agy|orchestrator-worker-hydrogen)$/i.test(s)) {
    return 'Orchestrator Worker (Hydrogen)';
  }
  if (/^(?:gemini-(?:4-)?helium-worker-agy|orchestrator-worker-helium)$/i.test(s)) {
    return 'Orchestrator Worker (Helium)';
  }
  if (/^(?:gemini-(?:4-)?neon-worker-agy|orchestrator-worker-neon)$/i.test(s)) {
    return 'Orchestrator Worker (Neon)';
  }
  const genericOrchWorkerMatch = s.match(/^orchestrator-worker-([a-z0-9][a-z0-9.-]*)$/i);
  if (genericOrchWorkerMatch) {
    const rawVar = genericOrchWorkerMatch[1];
    const prettyVar = rawVar
      .split('-')
      .filter(Boolean)
      .map((part) => (/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()))
      .join(' ');
    return `Orchestrator Worker (${prettyVar || rawVar})`;
  }
  const plainOrchMatch = s.match(/^orchestrator-([a-z0-9][a-z0-9.-]*)$/i);
  if (plainOrchMatch && !/^worker(?:$|-)|^v\d+$/i.test(plainOrchMatch[1])) {
    const rawVar = plainOrchMatch[1];
    const prettyVar = rawVar
      .split('-')
      .filter(Boolean)
      .map((part) => (/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()))
      .join(' ');
    return `Orchestrator (${prettyVar || rawVar})`;
  }
  return '';
}

function extractStepTimestampMs(step) {
  if (!step || typeof step !== 'object') return 0;
  const direct = Number(step.createdAtMs);
  if (Number.isFinite(direct) && direct > 0) return direct;
  if (typeof step.createdAt === 'string' && step.createdAt.trim()) {
    return parseIsoMs(step.createdAt.trim()) || 0;
  }
  return 0;
}

/**
 * 根据目标时间戳匹配模型价格条目的时间阶段（`phases`，左闭右开 `[fromMs, untilMs)`）。
 * 未传入有效时间戳时按当前时刻匹配；未命中任何阶段或未配置阶段时回退至顶层基础单价。
 *
 * @param {object|null} pricingEntry
 * @param {number|string|null} [atMs]
 * @returns {object|null}
 */
export function resolvePricingAt(pricingEntry, atMs) {
  if (!pricingEntry || typeof pricingEntry !== 'object') return null;
  const baseEntry = pricingEntry._basePricing || pricingEntry;
  const phases = baseEntry.phases;
  if (!Array.isArray(phases) || phases.length === 0) return baseEntry;

  let tMs = 0;
  if (typeof atMs === 'number' && Number.isFinite(atMs) && atMs > 0) {
    tMs = atMs;
  } else if (typeof atMs === 'string' && atMs.trim()) {
    tMs = parseIsoMs(atMs.trim()) || 0;
  }
  if (tMs <= 0) {
    tMs = Date.now();
  }

  for (let i = 0; i < phases.length; i++) {
    const ph = phases[i];
    if (!ph || typeof ph !== 'object') continue;
    const fromMs = Number.isFinite(ph.fromMs)
      ? ph.fromMs
      : typeof ph.from === 'string' && ph.from.trim()
        ? parseIsoMs(ph.from.trim()) || -Infinity
        : -Infinity;
    const untilMs = Number.isFinite(ph.untilMs)
      ? ph.untilMs
      : typeof ph.until === 'string' && ph.until.trim()
        ? parseIsoMs(ph.until.trim()) || Infinity
        : Infinity;
    if (tMs >= fromMs && tMs < untilMs) {
      const nextImgOut = ph.imageOutput ?? baseEntry.imageOutput;
      const sameRates =
        ph.input === baseEntry.input &&
        ph.cache === baseEntry.cache &&
        ph.output === baseEntry.output;
      const nextLongContext =
        ph.longContext !== undefined
          ? ph.longContext
          : sameRates
            ? baseEntry.longContext
            : undefined;
      if (
        sameRates &&
        nextImgOut === baseEntry.imageOutput &&
        nextLongContext === baseEntry.longContext
      ) {
        return baseEntry;
      }
      const resolved = {
        ...baseEntry,
        input: ph.input,
        cache: ph.cache,
        output: ph.output,
        ...(nextImgOut !== undefined ? { imageOutput: nextImgOut } : {}),
      };
      if (nextLongContext !== undefined) {
        resolved.longContext = nextLongContext;
      } else {
        delete resolved.longContext;
      }
      Object.defineProperty(resolved, '_basePricing', {
        value: baseEntry,
        enumerable: false,
      });
      return resolved;
    }
  }
  return baseEntry;
}

function resolveModelCatalogEntry(
  rawModelKey,
  dynamicModelMap = new Map(),
  apiProvider = '',
  modelDisplayName = '',
  responseModel = ''
) {
  const dynEntry =
    dynamicModelMap && typeof dynamicModelMap.get === 'function'
      ? dynamicModelMap.get(rawModelKey)
      : null;
  const staticPh = PLACEHOLDER_MAP[rawModelKey] || null;

  const lookupCatalogSlug = (candidate) => {
    const s = String(candidate || '').trim();
    if (!s) return null;
    const sLower = s.toLowerCase();
    const aliasKey = s.replace(/-(?:extra-high|extra)$/i, '-xhigh');
    const aliasLower = sLower.replace(/-(?:extra-high|extra)$/i, '-xhigh');
    const dashed = sLower.replace(/\./g, '-');
    const aliasDashed = aliasLower.replace(/\./g, '-');
    for (const cand of [s, sLower, aliasKey, aliasLower, dashed, aliasDashed]) {
      if (cand && MODEL_PRICING[cand]) {
        return { key: cand, entry: MODEL_PRICING[cand] };
      }
    }
    return null;
  };
  const lookupCatalogFromLabel = (label) => {
    const normalized = normalizeGeminiElementLabel(label) || String(label || '').trim();
    if (!normalized) return null;
    const tSlug = normalized
      .toLowerCase()
      .replace(/[()]/g, ' ')
      .trim()
      .replace(/[^a-z0-9.]+/g, '-')
      .replace(/^-+|-+$/g, '');
    const bLabel = getBaseModelLabel(normalized);
    const bSlug = bLabel
      .toLowerCase()
      .replace(/[()]/g, ' ')
      .trim()
      .replace(/[^a-z0-9.]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return lookupCatalogSlug(tSlug) || lookupCatalogSlug(bSlug);
  };
  const isSameBaseModelEntry = (a, b) =>
    Boolean(a && b) &&
    a.family === b.family &&
    stripShortEffortSuffix(normalizeGeminiElementShortName(a.short)) ===
      stripShortEffortSuffix(normalizeGeminiElementShortName(b.short));
  const isConcreteNonOpaqueApiSlug = (candidate) => {
    const s = String(candidate || '').trim();
    if (!s || /^(?:unknown|MODEL_)/i.test(s)) return false;
    if (/\borchestrator\b/i.test(s) || EXPLICIT_WORKER_SLUG_RE.test(s)) return false;
    return /^[a-z0-9][a-z0-9._-]*$/i.test(s);
  };
  const extractExplicitOrchRouteVariant = (candidate) => {
    const s = String(candidate || '').trim();
    if (!s || !/\borchestrator\b/i.test(s) || EXPLICIT_WORKER_SLUG_RE.test(s)) return '';
    const v = extractExplicitOrchestratorVariant(s);
    if (!v || /^(?:claude|anthropic|gemini|google|openai|gpt|pro|v\d+)$/i.test(v)) return '';
    return v;
  };

  const extractWorkerVariantFromText = (candidate) => {
    const s = String(candidate || '').trim();
    if (!s) return '';
    const named = s.match(/\bOrchestrator\s+Worker\s*\(\s*([^)]+?)\s*\)/i);
    if (named) return normalizeOrchestratorVariantSlug(named[1]);
    const orchWorker = s.match(/^orchestrator-worker-([a-z0-9][a-z0-9.-]*)$/i);
    if (orchWorker) return normalizeOrchestratorVariantSlug(orchWorker[1]);
    if (/^gemini-(?:flash|(?:4-)?hydrogen)-worker-agy$/i.test(s)) return 'hydrogen';
    const elemWorker = s.match(/^gemini-(?:4-)?(helium|neon|carbon|argon|helix)-worker-agy$/i);
    if (elemWorker) return elemWorker[1].toLowerCase();
    const genericWorker = s.match(/^([a-z0-9][a-z0-9.-]*)-worker-agy$/i);
    if (genericWorker) return normalizeOrchestratorVariantSlug(genericWorker[1]);
    return '';
  };

  // 若 GetUserStatus 仅下发了 label 而未下发真实 modelId（或被填成占位符自身），
  // 仅当动态 label 与静态 PLACEHOLDER_MAP 无冲突时才继承静态 modelId，避免旧静态槽位覆写新动态模型。
  const dynValidModelId =
    dynEntry?.modelId && dynEntry.modelId !== rawModelKey ? dynEntry.modelId : '';
  const dynLabelConflictsWithStatic = (() => {
    if (dynValidModelId || !dynEntry?.label || !staticPh) return false;
    const dynLbl = String(dynEntry.label).trim();
    const staticId = String(staticPh.modelId || '').trim();
    const staticLbl = String(staticPh.label || '').trim();
    const staticIsWorker =
      Boolean(staticId && EXPLICIT_WORKER_SLUG_RE.test(staticId)) ||
      /\bOrchestrator\s+Worker\b/i.test(staticLbl);
    const dynIsWorker =
      /\bOrchestrator\s+Worker\b/i.test(dynLbl) || EXPLICIT_WORKER_SLUG_RE.test(dynLbl);
    const staticIsPlanner =
      !staticIsWorker &&
      (/\borchestrator\b/i.test(staticId) ||
        /\borchestrator\b/i.test(staticLbl) ||
        /^MODEL_PLACEHOLDER_M(?:667|681|537)$/i.test(rawModelKey));
    const dynIsPlanner = !dynIsWorker && /\borchestrator\b/i.test(dynLbl);
    if (staticIsWorker) {
      if (dynIsWorker) {
        const staticWorkerVar =
          extractWorkerVariantFromText(staticId) ||
          extractWorkerVariantFromText(staticLbl) ||
          (rawModelKey === 'MODEL_PLACEHOLDER_M669' ? 'hydrogen' : '');
        const dynWorkerVar = extractWorkerVariantFromText(dynLbl);
        return Boolean(dynWorkerVar && staticWorkerVar && dynWorkerVar !== staticWorkerVar);
      }
      const vagueWorkerLbl =
        /^gemini\s+(?:flash|pro)(?:\s+worker)?$/i.test(dynLbl) ||
        (rawModelKey === 'MODEL_PLACEHOLDER_M669' &&
          /^gemini\s+(?:4\s+)?hydrogen$/i.test(dynLbl));
      return !vagueWorkerLbl;
    }
    if (staticIsPlanner) {
      if (!dynIsPlanner) return true;
      const staticVar =
        extractExplicitOrchestratorVariant(staticLbl, staticId) ||
        (rawModelKey === 'MODEL_PLACEHOLDER_M667'
          ? 'carbon'
          : rawModelKey === 'MODEL_PLACEHOLDER_M681'
            ? 'argon'
            : rawModelKey === 'MODEL_PLACEHOLDER_M537'
              ? 'neon'
              : '');
      const dynVar = extractExplicitOrchestratorVariant(dynLbl);
      return Boolean(dynVar && staticVar && dynVar !== staticVar);
    }
    if (dynIsWorker || dynIsPlanner) return true;
    const staticMatch = lookupCatalogSlug(staticId);
    const dynMatch = lookupCatalogFromLabel(dynLbl);
    if (staticMatch && dynMatch) {
      if (!isSameBaseModelEntry(staticMatch.entry, dynMatch.entry)) return true;
      const { effort: dynEff } = splitModelLabelAndEffort(
        normalizeGeminiElementLabel(dynLbl) || dynLbl
      );
      if (
        dynEff &&
        hasExplicitEffortKeySuffix(staticMatch.key) &&
        hasExplicitEffortKeySuffix(dynMatch.key) &&
        normalizeGeminiElementShortName(staticMatch.entry.short) !==
          normalizeGeminiElementShortName(dynMatch.entry.short)
      ) {
        return true;
      }
    }
    return false;
  })();
  const mergedModelId =
    dynValidModelId ||
    (!dynLabelConflictsWithStatic ? staticPh?.modelId || '' : '') ||
    (!dynLabelConflictsWithStatic ? dynEntry?.modelId || '' : '');
  const mergedLabel = dynEntry?.label || staticPh?.label || '';

  const cleanResponseModel =
    responseModel && responseModel !== 'unknown' ? String(responseModel).trim() : '';
  const cleanRawFallback =
    rawModelKey && rawModelKey !== 'unknown' ? rawModelKey : cleanResponseModel;
  const isExplicitWorkerResp = Boolean(
    cleanResponseModel && EXPLICIT_WORKER_SLUG_RE.test(cleanResponseModel)
  );
  const isExplicitWorkerKey = Boolean(rawModelKey && EXPLICIT_WORKER_SLUG_RE.test(rawModelKey));

  const respOrchRouteVariant = !isExplicitWorkerResp
    ? extractExplicitOrchRouteVariant(cleanResponseModel)
    : '';
  const keyOrchRouteVariant = !isExplicitWorkerKey
    ? extractExplicitOrchRouteVariant(rawModelKey)
    : '';
  const isExplicitVariantOrchResp = Boolean(respOrchRouteVariant);
  const isOpaqueOrchestratorResp = Boolean(
    cleanResponseModel &&
      /\borchestrator\b/i.test(cleanResponseModel) &&
      !isExplicitWorkerResp &&
      !isExplicitVariantOrchResp
  );
  const isConcreteNonOrchResp = isConcreteNonOpaqueApiSlug(cleanResponseModel);
  const concreteRespMatch = isConcreteNonOrchResp ? lookupCatalogSlug(cleanResponseModel) : null;
  const concreteRespBaseShort = concreteRespMatch
    ? stripShortEffortSuffix(normalizeGeminiElementShortName(concreteRespMatch.entry.short))
    : '';
  const isConcreteNonOrchKey = isConcreteNonOpaqueApiSlug(rawModelKey);
  const concreteKeyMatch = isConcreteNonOrchKey ? lookupCatalogSlug(rawModelKey) : null;
  const concreteKeyBaseShort = concreteKeyMatch
    ? stripShortEffortSuffix(normalizeGeminiElementShortName(concreteKeyMatch.entry.short))
    : '';
  const explicitOrchRouteVariant =
    respOrchRouteVariant || (!isConcreteNonOrchResp ? keyOrchRouteVariant : '');
  const explicitOrchRouteSlug = respOrchRouteVariant
    ? cleanResponseModel
    : explicitOrchRouteVariant
      ? rawModelKey
      : '';
  const isExplicitVariantOrchRoute = Boolean(explicitOrchRouteVariant);

  const isBareOpaqueOrchestratorSlug = (candidate) =>
    /^gemini-pro-orchestrator$/i.test(String(candidate || '').trim());
  const rawKeyConflictsWithConcreteResp = Boolean(
    isConcreteNonOrchResp &&
      (isExplicitWorkerKey ||
        Boolean(keyOrchRouteVariant) ||
        isBareOpaqueOrchestratorSlug(rawModelKey)) &&
      (!concreteRespMatch ||
        !keyOrchRouteVariant ||
        concreteRespBaseShort !== keyOrchRouteVariant)
  );
  const keyConflictsWithNonWorkerResp = Boolean(
    isExplicitWorkerKey && (isConcreteNonOrchResp || isExplicitVariantOrchResp)
  );

  const isNamedWorkerDisplay = Boolean(
    modelDisplayName && /\bOrchestrator\s+Worker\s*\([^)]+\)/i.test(modelDisplayName)
  );
  const namedWorkerDisplayMatch = isNamedWorkerDisplay
    ? modelDisplayName.match(/\bOrchestrator\s+Worker\s*\(\s*([^)]+?)\s*\)/i)
    : null;
  const namedWorkerDisplayVariant = namedWorkerDisplayMatch
    ? normalizeOrchestratorVariantSlug(namedWorkerDisplayMatch[1])
    : '';

  const mergedIsWorkerSlot = Boolean(
    (mergedModelId && EXPLICIT_WORKER_SLUG_RE.test(mergedModelId)) ||
      /\bOrchestrator\s+Worker\b/i.test(mergedLabel) ||
      (!dynLabelConflictsWithStatic && rawModelKey === 'MODEL_PLACEHOLDER_M669')
  );
  const mergedWorkerVariant = mergedIsWorkerSlot
    ? extractWorkerVariantFromText(mergedModelId) ||
      extractWorkerVariantFromText(mergedLabel) ||
      (!dynLabelConflictsWithStatic && rawModelKey === 'MODEL_PLACEHOLDER_M669' ? 'hydrogen' : '')
    : '';
  const mergedConflictsWithNonWorkerResp = Boolean(
    mergedIsWorkerSlot && (isConcreteNonOrchResp || isExplicitVariantOrchResp)
  );
  const mergedConflictsWithWorkerDisplay = Boolean(
    mergedIsWorkerSlot &&
      !isExplicitWorkerResp &&
      !isExplicitWorkerKey &&
      !isConcreteNonOrchResp &&
      !isExplicitVariantOrchResp &&
      Boolean(namedWorkerDisplayVariant) &&
      Boolean(mergedWorkerVariant) &&
      namedWorkerDisplayVariant !== mergedWorkerVariant
  );
  const isExplicitWorkerMerged = Boolean(
    !mergedConflictsWithNonWorkerResp &&
      !mergedConflictsWithWorkerDisplay &&
      mergedModelId &&
      EXPLICIT_WORKER_SLUG_RE.test(mergedModelId)
  );
  const explicitWorkerSlug = isExplicitWorkerResp
    ? cleanResponseModel
    : isExplicitWorkerKey && !keyConflictsWithNonWorkerResp
      ? rawModelKey
      : isExplicitWorkerMerged
        ? mergedModelId
        : '';
  const mergedMatchesWorkerResp = Boolean(
    isExplicitWorkerResp &&
      mergedModelId &&
      mergedModelId.toLowerCase() === cleanResponseModel.toLowerCase()
  );

  const isHydrogenWorkerSlot = explicitWorkerSlug
    ? /^(?:gemini-(?:flash|(?:4-)?hydrogen)-worker-agy|orchestrator-worker-hydrogen)$/i.test(
        explicitWorkerSlug
      )
    : !mergedConflictsWithNonWorkerResp &&
      !mergedConflictsWithWorkerDisplay &&
      !dynLabelConflictsWithStatic &&
      rawModelKey === 'MODEL_PLACEHOLDER_M669';
  const isHeliumWorkerSlot =
    /^(?:gemini-(?:4-)?helium-worker-agy|orchestrator-worker-helium)$/i.test(explicitWorkerSlug);
  const isNeonWorkerSlot =
    /^(?:gemini-(?:4-)?neon-worker-agy|orchestrator-worker-neon)$/i.test(explicitWorkerSlug);
  const isExplicitWorkerSlot =
    Boolean(explicitWorkerSlug) || isHydrogenWorkerSlot || isHeliumWorkerSlot || isNeonWorkerSlot;
  const isVagueGenericDisplay = Boolean(
    modelDisplayName &&
      (/^gemini\s+(?:flash|pro)(?:\s+worker)?$/i.test(modelDisplayName.trim()) ||
        (isHydrogenWorkerSlot && /^gemini\s+(?:4\s+)?hydrogen$/i.test(modelDisplayName.trim())) ||
        (isHeliumWorkerSlot && /^gemini\s+(?:4\s+)?helium$/i.test(modelDisplayName.trim())) ||
        (isNeonWorkerSlot && /^gemini\s+(?:4\s+)?neon$/i.test(modelDisplayName.trim())))
  );
  const isLeakedPlannerOrchDisplay = Boolean(
    modelDisplayName && /\borchestrator\b/i.test(modelDisplayName) && !isNamedWorkerDisplay
  );
  const explicitDisplayOrchVariant =
    !isExplicitWorkerSlot && isLeakedPlannerOrchDisplay
      ? extractExplicitOrchestratorVariant(modelDisplayName)
      : '';
  const mergedIsPlannerOrchSlot =
    !isExplicitWorkerSlot &&
    (/\borchestrator\b/i.test(mergedModelId) ||
      (/\borchestrator\b/i.test(mergedLabel) && !/\bOrchestrator\s+Worker\b/i.test(mergedLabel)) ||
      (!dynLabelConflictsWithStatic && /^MODEL_PLACEHOLDER_M(?:667|681|537)$/i.test(rawModelKey)));
  const mergedPlannerVariant = mergedIsPlannerOrchSlot
    ? extractExplicitOrchestratorVariant(mergedLabel, mergedModelId) ||
      (!dynLabelConflictsWithStatic && rawModelKey === 'MODEL_PLACEHOLDER_M667'
        ? 'carbon'
        : !dynLabelConflictsWithStatic && rawModelKey === 'MODEL_PLACEHOLDER_M681'
          ? 'argon'
          : !dynLabelConflictsWithStatic && rawModelKey === 'MODEL_PLACEHOLDER_M537'
            ? 'neon'
            : '')
    : '';
  const mergedConflictsWithExplicitOrchResp = Boolean(
    isExplicitVariantOrchRoute &&
      (mergedModelId || mergedLabel) &&
      (!mergedIsPlannerOrchSlot || mergedPlannerVariant !== explicitOrchRouteVariant)
  );
  const mergedConflictsWithConcreteResp = Boolean(
    isConcreteNonOrchResp &&
      mergedIsPlannerOrchSlot &&
      (!concreteRespMatch ||
        !mergedPlannerVariant ||
        concreteRespBaseShort !== mergedPlannerVariant)
  );
  const mergedConflictsWithExplicitOrchDisplay = Boolean(
    !isConcreteNonOrchResp &&
      !isExplicitVariantOrchRoute &&
      mergedIsPlannerOrchSlot &&
      Boolean(explicitDisplayOrchVariant) &&
      (!mergedPlannerVariant || explicitDisplayOrchVariant !== mergedPlannerVariant)
  );
  const effectiveMergedModelId =
    (isExplicitWorkerResp && !mergedMatchesWorkerResp) ||
    mergedConflictsWithNonWorkerResp ||
    mergedConflictsWithWorkerDisplay ||
    mergedConflictsWithExplicitOrchResp ||
    mergedConflictsWithConcreteResp ||
    mergedConflictsWithExplicitOrchDisplay
      ? ''
      : mergedModelId;
  const effectiveMergedLabel =
    (isExplicitWorkerResp && !mergedMatchesWorkerResp) ||
    mergedConflictsWithNonWorkerResp ||
    mergedConflictsWithWorkerDisplay ||
    mergedConflictsWithExplicitOrchResp ||
    mergedConflictsWithConcreteResp ||
    mergedConflictsWithExplicitOrchDisplay
      ? ''
      : mergedLabel;

  const displayConflictsWithConcreteIdentity = Boolean(
    (isExplicitVariantOrchRoute &&
      Boolean(modelDisplayName) &&
      (!isLeakedPlannerOrchDisplay ||
        !explicitDisplayOrchVariant ||
        explicitDisplayOrchVariant !== explicitOrchRouteVariant)) ||
      (isNamedWorkerDisplay &&
        !isExplicitWorkerSlot &&
        isConcreteNonOrchResp &&
        (!concreteRespMatch ||
          !namedWorkerDisplayVariant ||
          concreteRespBaseShort !== namedWorkerDisplayVariant)) ||
      (mergedConflictsWithNonWorkerResp && isVagueGenericDisplay) ||
      (isLeakedPlannerOrchDisplay &&
        ((isConcreteNonOrchResp &&
          (!concreteRespMatch ||
            !explicitDisplayOrchVariant ||
            concreteRespBaseShort !== explicitDisplayOrchVariant)) ||
          (!cleanResponseModel &&
            isConcreteNonOrchKey &&
            (!concreteKeyMatch ||
              !explicitDisplayOrchVariant ||
              concreteKeyBaseShort !== explicitDisplayOrchVariant))))
  );
  const formattedExplicitWorkerDisplay = explicitWorkerSlug
    ? formatGenericModelSlug(explicitWorkerSlug)
    : '';
  const effectiveDisplayName = explicitWorkerSlug
    ? formattedExplicitWorkerDisplay
      ? ''
      : isNamedWorkerDisplay
        ? modelDisplayName
        : ''
    : modelDisplayName &&
        ((effectiveMergedLabel &&
          (isLeakedPlannerOrchDisplay || isVagueGenericDisplay) &&
          !/\borchestrator\b/i.test(effectiveMergedLabel)) ||
          displayConflictsWithConcreteIdentity ||
          (isExplicitWorkerSlot && (isLeakedPlannerOrchDisplay || isVagueGenericDisplay)))
      ? ''
      : modelDisplayName;
  const rawDerivedDisplay = explicitWorkerSlug
    ? formattedExplicitWorkerDisplay || effectiveDisplayName || explicitWorkerSlug
    : isExplicitVariantOrchRoute
      ? effectiveDisplayName ||
        effectiveMergedLabel ||
        formatGenericModelSlug(explicitOrchRouteSlug) ||
        explicitOrchRouteSlug
      : rawKeyConflictsWithConcreteResp
        ? effectiveDisplayName ||
          effectiveMergedLabel ||
          formatGenericModelSlug(cleanResponseModel) ||
          cleanResponseModel
        : effectiveDisplayName ||
          effectiveMergedLabel ||
          formatGenericModelSlug(effectiveMergedModelId) ||
          formatGenericModelSlug(rawModelKey) ||
          formatGenericModelSlug(cleanResponseModel) ||
          cleanRawFallback ||
          '模型未知';
  const formattedDerivedSlug = formatGenericModelSlug(rawDerivedDisplay);
  const displayCandidate = formattedDerivedSlug || rawDerivedDisplay;
  let derivedDisplay = normalizeGeminiElementLabel(displayCandidate) || displayCandidate;

  // 先生成保留档位后缀的精确 Slug（如 "Gemini 3.8 Flash (Low)" -> "gemini-3.8-flash-low"），防止被基础族名定价覆盖
  const tieredSlug = derivedDisplay
    .toLowerCase()
    .replace(/[()]/g, ' ')
    .trim()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const tieredDashedSlug = tieredSlug.replace(/\./g, '-');
  const tieredAliasSlug = tieredSlug.replace(/-(?:extra-high|extra)$/, '-xhigh');
  const tieredAliasDashedSlug = tieredAliasSlug.replace(/\./g, '-');

  let baseLabel = getBaseModelLabel(derivedDisplay);
  const canonicalSlug = baseLabel.toLowerCase().replace(/\s+/g, '-');
  const dashedSlug = canonicalSlug.replace(/\./g, '-');
  const baseTierlessSlug = baseLabel
    .toLowerCase()
    .replace(/[()]/g, ' ')
    .trim()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const baseTierlessDashedSlug = baseTierlessSlug.replace(/\./g, '-');
  let modelId = explicitWorkerSlug
    ? explicitWorkerSlug
    : isExplicitVariantOrchRoute
      ? effectiveMergedModelId || explicitOrchRouteSlug
      : rawKeyConflictsWithConcreteResp
        ? effectiveMergedModelId || cleanResponseModel
        : effectiveMergedModelId ||
          (rawModelKey && rawModelKey !== 'unknown' ? rawModelKey : cleanResponseModel) ||
          'unknown';

  const isExplicitOrchestratorDisplay = /\borchestrator\b/i.test(derivedDisplay);
  const explicitOrchVariant = isExplicitOrchestratorDisplay
    ? extractExplicitOrchestratorVariant(derivedDisplay, rawModelKey, modelId, cleanResponseModel)
    : '';
  const orchEffortStrippedSlug = isExplicitOrchestratorDisplay
    ? tieredDashedSlug.replace(
        /-(?:max|xhigh|extra-high|extra|high|medium|low|minimal|thinking|extra-low|tiered|preview)$/,
        ''
      )
    : '';
  const lookupOrchVariantPricing = (variant) => {
    if (!variant) return null;
    const dashed = variant.replace(/\./g, '-');
    return (
      MODEL_PRICING[`orchestrator-${variant}`] ||
      MODEL_PRICING[`orchestrator-${dashed}`] ||
      MODEL_PRICING[`gemini-pro-orchestrator-${variant}`] ||
      MODEL_PRICING[`gemini-pro-orchestrator-${dashed}`] ||
      null
    );
  };
  const displayOrchestratorPricing = isExplicitOrchestratorDisplay
    ? MODEL_PRICING[tieredSlug] ||
      MODEL_PRICING[tieredDashedSlug] ||
      MODEL_PRICING[tieredAliasSlug] ||
      MODEL_PRICING[tieredAliasDashedSlug] ||
      MODEL_PRICING[baseTierlessSlug] ||
      MODEL_PRICING[baseTierlessDashedSlug] ||
      (orchEffortStrippedSlug ? MODEL_PRICING[orchEffortStrippedSlug] : null) ||
      lookupOrchVariantPricing(explicitOrchVariant) ||
      null
    : null;

  const allowBareCarbonOrchestratorFallback = isCarbonModelIdentifier(
    rawModelKey,
    modelId,
    derivedDisplay,
    cleanResponseModel
  );
  const lookupDirectKeyPricing = (candidate) => {
    const s = String(candidate || '').trim();
    if (!s) return null;
    if (isBareOpaqueOrchestratorSlug(s) && !allowBareCarbonOrchestratorFallback) {
      return null;
    }
    return lookupCatalogSlug(s);
  };
  const { effort: displayEffort } = splitModelLabelAndEffort(derivedDisplay);
  const tieredDisplayMatch = (() => {
    if (!displayEffort || isExplicitOrchestratorDisplay) return null;
    for (const cand of [tieredSlug, tieredDashedSlug, tieredAliasSlug, tieredAliasDashedSlug]) {
      if (cand && MODEL_PRICING[cand]) {
        return { key: cand, entry: MODEL_PRICING[cand] };
      }
    }
    return null;
  })();
  const displayClaimPricing =
    !isExplicitOrchestratorDisplay && !explicitWorkerSlug
      ? MODEL_PRICING[tieredSlug] ||
        MODEL_PRICING[tieredDashedSlug] ||
        MODEL_PRICING[tieredAliasSlug] ||
        MODEL_PRICING[tieredAliasDashedSlug] ||
        MODEL_PRICING[canonicalSlug] ||
        MODEL_PRICING[dashedSlug] ||
        MODEL_PRICING[baseTierlessSlug] ||
        MODEL_PRICING[baseTierlessDashedSlug] ||
        null
      : null;

  const uncataloguedConcreteSlug =
    isConcreteNonOrchResp && !concreteRespMatch
      ? cleanResponseModel
      : isConcreteNonOrchKey && !concreteKeyMatch
        ? rawModelKey
        : isConcreteNonOpaqueApiSlug(modelId) && !lookupCatalogSlug(modelId)
          ? modelId
          : '';
  const hasUncataloguedConcreteSlug = Boolean(uncataloguedConcreteSlug);

  let explicitPricing = null;
  if (explicitWorkerSlug) {
    explicitPricing =
      MODEL_PRICING[explicitWorkerSlug] || MODEL_PRICING[explicitWorkerSlug.toLowerCase()] || null;
  } else if (hasUncataloguedConcreteSlug) {
    explicitPricing = null;
    if (
      isExplicitOrchestratorDisplay ||
      Boolean(displayClaimPricing) ||
      /^MODEL_PLACEHOLDER_/i.test(derivedDisplay) ||
      mergedConflictsWithNonWorkerResp ||
      keyConflictsWithNonWorkerResp ||
      rawKeyConflictsWithConcreteResp
    ) {
      derivedDisplay = uncataloguedConcreteSlug;
      baseLabel = uncataloguedConcreteSlug;
      modelId = uncataloguedConcreteSlug;
    }
  } else if (isExplicitVariantOrchRoute) {
    explicitPricing =
      MODEL_PRICING[explicitOrchRouteSlug] ||
      lookupOrchVariantPricing(explicitOrchRouteVariant) ||
      null;
  } else {
    const respDirectMatch = concreteRespMatch;
    const keyDirectMatch =
      lookupDirectKeyPricing(modelId) ||
      (!rawKeyConflictsWithConcreteResp ? lookupDirectKeyPricing(rawModelKey) : null);
    const directMatch =
      keyDirectMatch ||
      (displayOrchestratorPricing &&
      (!respDirectMatch ||
        (Boolean(explicitOrchVariant) && concreteRespBaseShort === explicitOrchVariant))
        ? { key: 'orchestrator-display', entry: displayOrchestratorPricing }
        : null) ||
      respDirectMatch;
    if (directMatch) {
      let chosenEntry = directMatch.entry;
      let chosenKey = directMatch.key;
      if (!isExplicitOrchestratorDisplay && directMatch.key !== 'orchestrator-display') {
        if (
          respDirectMatch &&
          hasExplicitEffortKeySuffix(respDirectMatch.key) &&
          isSameBaseModelEntry(respDirectMatch.entry, directMatch.entry)
        ) {
          chosenEntry = respDirectMatch.entry;
          chosenKey = respDirectMatch.key;
        } else if (
          !hasExplicitEffortKeySuffix(directMatch.key) &&
          tieredDisplayMatch &&
          isSameBaseModelEntry(tieredDisplayMatch.entry, directMatch.entry)
        ) {
          chosenEntry = tieredDisplayMatch.entry;
          chosenKey = tieredDisplayMatch.key;
        }

        // 若响应或解析结果已确定显式档位，而展示名给出同模型的冲突档位（如 Low vs High），同步规范化展示名
        if (
          hasExplicitEffortKeySuffix(chosenKey) &&
          tieredDisplayMatch &&
          isSameBaseModelEntry(tieredDisplayMatch.entry, chosenEntry) &&
          normalizeGeminiElementShortName(tieredDisplayMatch.entry.short) !==
            normalizeGeminiElementShortName(chosenEntry.short)
        ) {
          const respFormatted = formatGenericModelSlug(chosenKey);
          if (respFormatted) {
            derivedDisplay = normalizeGeminiElementLabel(respFormatted) || respFormatted;
            baseLabel = getBaseModelLabel(derivedDisplay);
          }
        }

        // 若模型展示名明确指向另一家族/另一模型（例如 Neon 响应被误标为 Gemini Carbon (High)），
        // 重置 label / baseLabel 避免跨模型串组或把错误档位带入完整模式
        if (displayClaimPricing && !isSameBaseModelEntry(displayClaimPricing, chosenEntry)) {
          const canonicalFallbackLabel =
            formatGenericModelSlug(chosenKey) ||
            formatGenericModelSlug(cleanResponseModel) ||
            formatGenericModelSlug(modelId) ||
            chosenKey;
          if (canonicalFallbackLabel) {
            derivedDisplay =
              normalizeGeminiElementLabel(canonicalFallbackLabel) || canonicalFallbackLabel;
            baseLabel = getBaseModelLabel(derivedDisplay);
          }
        }
      }
      explicitPricing = chosenEntry;
    } else {
      const isBareOpaqueOrchestratorResp = isBareOpaqueOrchestratorSlug(cleanResponseModel);
      const allowOpaqueOrchestratorFallback =
        isOpaqueOrchestratorResp &&
        (!isBareOpaqueOrchestratorResp || allowBareCarbonOrchestratorFallback);
      explicitPricing =
        MODEL_PRICING[tieredSlug] ||
        MODEL_PRICING[tieredDashedSlug] ||
        MODEL_PRICING[tieredAliasSlug] ||
        MODEL_PRICING[tieredAliasDashedSlug] ||
        MODEL_PRICING[canonicalSlug] ||
        MODEL_PRICING[dashedSlug] ||
        MODEL_PRICING[baseTierlessSlug] ||
        MODEL_PRICING[baseTierlessDashedSlug] ||
        (allowOpaqueOrchestratorFallback ? MODEL_PRICING[cleanResponseModel] : null);
    }
  }

  if (explicitPricing) {
    return {
      catalogPricing: explicitPricing,
      info: {
        rawModel: rawModelKey,
        modelId,
        label: derivedDisplay,
        baseLabel,
        shortName: normalizeGeminiElementShortName(explicitPricing.short),
        family: explicitPricing.family,
        pricing: explicitPricing,
        isEstimatedPrice: false,
      },
    };
  }

  const inferredFamily = inferFamilyFromProviderOrKey(
    explicitWorkerSlug || rawModelKey,
    modelId,
    apiProvider,
    derivedDisplay
  );
  return {
    catalogPricing: null,
    info: {
      rawModel: rawModelKey,
      modelId,
      label: derivedDisplay,
      baseLabel,
      shortName: derivedDisplay,
      family: inferredFamily,
      pricing: null,
      isEstimatedPrice: true,
    },
  };
}

/**
 * 从 `GetUserStatus` 的 `clientModelConfigs` 提取纯动态模型映射表（仅保留 `modelId` 与 `label`，绝不读取任何配额字段）。
 *
 * @param {object[]} [clientConfigs=[]]
 * @returns {Map<string, { modelId: string, label: string }>}
 */
export function buildDynamicModelMap(clientConfigs = []) {
  const dynamicModelMap = new Map();
  if (!Array.isArray(clientConfigs)) return dynamicModelMap;
  for (const cfg of clientConfigs) {
    const rawKey = cfg?.modelOrAlias?.model;
    if (rawKey) {
      const rawId = typeof cfg.modelId === 'string' ? cfg.modelId.trim() : '';
      const rawLabel = typeof cfg.label === 'string' ? cfg.label.trim() : '';
      dynamicModelMap.set(rawKey, {
        modelId: rawId,
        label: rawLabel || formatGenericModelSlug(rawId) || rawId || rawKey,
      });
    }
  }
  return dynamicModelMap;
}

/**
 * 综合动态模型目录、占位符字典与价格表，解析步骤对应的模型元数据与指定时刻的单价配置。
 *
 * @param {string} rawModelKey 步骤记录的原始模型键（如 `MODEL_PLACEHOLDER_M320`）
 * @param {Map<string, {modelId: string, label: string}>} [dynamicModelMap=new Map()] 从 `GetUserStatus` 提取的动态模型表
 * @param {string} [apiProvider=''] API 提供商枚举
 * @param {string} [modelDisplayName=''] 已知的模型展示名称
 * @param {string} [responseModel=''] 实际响应的上游模型 ID（如 `gemini-3.8-flash-n`）
 * @param {number|string|null} [atMs=0] 步骤发生时间戳（缺省按当前时刻匹配阶段价格）
 */
export function resolveModelInfo(
  rawModelKey,
  dynamicModelMap = new Map(),
  apiProvider = '',
  modelDisplayName = '',
  responseModel = '',
  atMs = 0
) {
  const { catalogPricing, info } = resolveModelCatalogEntry(
    rawModelKey,
    dynamicModelMap,
    apiProvider,
    modelDisplayName,
    responseModel
  );
  if (!catalogPricing) return info;
  const effectivePricing = resolvePricingAt(catalogPricing, atMs);
  return effectivePricing === catalogPricing ? info : { ...info, pricing: effectivePricing };
}

/** 在单次遥测请求内按模型身份与价格阶段复用解析结果。 */
export function createStepModelResolver(dynamicModelMap) {
  const models = new Map();
  return (step) => {
    const stepMs = extractStepTimestampMs(step);
    const { modelKey, apiProvider = '', modelDisplayName = '', responseModel = '' } = step || {};
    if (
      typeof modelKey !== 'string' ||
      typeof apiProvider !== 'string' ||
      typeof modelDisplayName !== 'string' ||
      typeof responseModel !== 'string'
    ) {
      return resolveModelInfo(
        modelKey,
        dynamicModelMap,
        apiProvider,
        modelDisplayName,
        responseModel,
        stepMs
      );
    }
    let providers = models.get(modelKey);
    if (!providers) models.set(modelKey, (providers = new Map()));
    let names = providers.get(apiProvider);
    if (!names) providers.set(apiProvider, (names = new Map()));
    let responses = names.get(modelDisplayName);
    if (!responses) names.set(modelDisplayName, (responses = new Map()));
    let cached = responses.get(responseModel);
    if (!cached) {
      const { catalogPricing, info } = resolveModelCatalogEntry(
        modelKey,
        dynamicModelMap,
        apiProvider,
        modelDisplayName,
        responseModel
      );
      cached = {
        catalogPricing,
        baseInfo: info,
        byPhaseIdx: catalogPricing?.phases?.length ? new Map() : null,
      };
      responses.set(responseModel, cached);
    }
    if (!cached.byPhaseIdx) {
      return cached.baseInfo;
    }
    const tMs = stepMs > 0 ? stepMs : Date.now();
    const phases = cached.catalogPricing.phases;
    let phaseIdx = -1;
    for (let i = 0; i < phases.length; i++) {
      const ph = phases[i];
      const fromMs = Number.isFinite(ph.fromMs) ? ph.fromMs : -Infinity;
      const untilMs = Number.isFinite(ph.untilMs) ? ph.untilMs : Infinity;
      if (tMs >= fromMs && tMs < untilMs) {
        phaseIdx = i;
        break;
      }
    }
    let phasedInfo = cached.byPhaseIdx.get(phaseIdx);
    if (!phasedInfo) {
      const effectivePricing =
        phaseIdx >= 0
          ? resolvePricingAt(cached.catalogPricing, tMs)
          : cached.catalogPricing;
      phasedInfo =
        effectivePricing === cached.catalogPricing
          ? cached.baseInfo
          : { ...cached.baseInfo, pricing: effectivePricing };
      cached.byPhaseIdx.set(phaseIdx, phasedInfo);
    }
    return phasedInfo;
  };
}

/**
 * 为不透明的 Orchestrator 路由模型 ID 补充底层实际模型代号标注（如 `gemini-pro-orchestrator (carbon)`），
 * 普通透明上游模型 ID（如 `gemini-3.8-flash-n`、`gemini-4-hydrogen`）原样返回。
 *
 * @param {string} [rawUpstream='']
 * @param {ReturnType<typeof resolveModelInfo>|null} [mInfo=null]
 * @returns {string}
 */
export function formatUpstreamModelId(rawUpstream = '', mInfo = null) {
  const s = String(rawUpstream || '').trim();
  if (!s || !/(?:orchestrator|-worker-agy\b)/i.test(s)) {
    return s;
  }
  if (/\([^)]+\)\s*$/.test(s)) {
    return normalizeOrchestratorAnnotationSuffix(s);
  }
  if (/^orchestrator-(?:worker-[a-z0-9.-]+|(?!v\d+$)[a-z0-9][a-z0-9.-]*)$/i.test(s)) {
    return s;
  }
  if (/^gemini-(?:4-)?helium-worker-agy$/i.test(s)) {
    return `${s} (helium)`;
  }
  if (/^gemini-(?:4-)?neon-worker-agy$/i.test(s)) {
    return `${s} (neon)`;
  }
  if (/^gemini-(?:flash|(?:4-)?hydrogen)-worker-agy$/i.test(s)) {
    return `${s} (hydrogen)`;
  }
  if (EXPLICIT_WORKER_SLUG_RE.test(s)) {
    return s;
  }
  const resolvedExplicitOrchVariant =
    !/-worker-agy\b/i.test(s) && !/\bOrchestrator\s+Worker\b/i.test(mInfo?.label || '')
      ? extractExplicitOrchestratorVariant(mInfo?.label, mInfo?.modelId, s)
      : '';
  if (resolvedExplicitOrchVariant) {
    if (resolvedExplicitOrchVariant === 'neon') return `${s} (neon)`;
    if (resolvedExplicitOrchVariant === 'argon') return `${s} (argon)`;
    if (resolvedExplicitOrchVariant === 'carbon') return `${s} (carbon)`;
    if (resolvedExplicitOrchVariant === 'opus-5.5') return `${s} (opus-5.5)`;
    return s;
  }
  const metaText = `${mInfo?.rawModel || ''} ${mInfo?.modelId || ''} ${mInfo?.shortName || ''} ${mInfo?.label || ''} ${s}`;
  if (
    /\bhydrogen\b|\bgemini-flash-worker-agy\b|MODEL_PLACEHOLDER_M(?:669|52[5678])\b/i.test(
      metaText
    )
  ) {
    return `${s} (hydrogen)`;
  }
  if (/-worker-agy\b/i.test(s) && /\bhelium\b|gemini-(?:4-)?helium/i.test(metaText)) {
    return `${s} (helium)`;
  }
  if (isNeonModelIdentifier(mInfo?.rawModel, mInfo?.modelId, mInfo?.label, s)) {
    return `${s} (neon)`;
  }
  if (isArgonModelIdentifier(mInfo?.rawModel, mInfo?.modelId, mInfo?.label, s)) {
    return `${s} (argon)`;
  }
  if (isCarbonModelIdentifier(mInfo?.rawModel, mInfo?.modelId, mInfo?.label, s)) {
    return `${s} (carbon)`;
  }
  if (/\bopus(?:[\s_-]*5[.-]5)\b/i.test(metaText)) {
    return `${s} (opus-5.5)`;
  }
  return s;
}

/**
 * 计算单个步骤的 API 等效美元成本；若模型未定价（`pricing === null`）则返回 `null`。
 * 对负数、NaN 或非有限数值统一安全钳制为 0。
 *
 * @param {{ inputTokens: number, cacheReadTokens: number, outputTokens: number }} step
 * @param {{ input: number, cache: number, output: number } | null} pricing
 * @returns {number|null}
 */
export function resolveEffectiveOutputRate(pricing, step) {
  if (!pricing || typeof pricing !== 'object') return null;
  if (
    step?.isImageGenStep &&
    typeof pricing.imageOutput === 'number' &&
    Number.isFinite(pricing.imageOutput) &&
    pricing.imageOutput > 0
  ) {
    return pricing.imageOutput;
  }
  return pricing.output;
}

export function resolveStepPricing(step, pricing) {
  if (!pricing || typeof pricing !== 'object') return null;
  const basePricing = pricing._basePricing || pricing;
  const preLcPricing = pricing._phasedPricing || pricing;
  const stepMs = extractStepTimestampMs(step);
  const phasedPricing =
    stepMs > 0 && Array.isArray(basePricing.phases) && basePricing.phases.length > 0
      ? resolvePricingAt(basePricing, stepMs)
      : preLcPricing;
  const lc = phasedPricing?.longContext;
  if (lc && typeof lc === 'object' && Number.isFinite(lc.threshold) && lc.threshold > 0) {
    const safeTok = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    const promptTokens = safeTok(step?.inputTokens) + safeTok(step?.cacheReadTokens);
    if (promptTokens > lc.threshold) {
      const resolved = {
        ...phasedPricing,
        input: lc.input,
        cache: lc.cache,
        output: lc.output,
        ...(lc.imageOutput !== undefined ? { imageOutput: lc.imageOutput } : {}),
      };
      Object.defineProperty(resolved, '_basePricing', {
        value: basePricing,
        enumerable: false,
      });
      Object.defineProperty(resolved, '_phasedPricing', {
        value: phasedPricing,
        enumerable: false,
      });
      return resolved;
    }
  }
  return phasedPricing;
}

export function computeStepCost(step, pricing) {
  const effectivePricing = resolveStepPricing(step, pricing);
  if (!effectivePricing) return null;
  const safeTok = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const outRate = resolveEffectiveOutputRate(effectivePricing, step);
  const inCost = (safeTok(step?.inputTokens) / 1_000_000) * effectivePricing.input;
  const cacheCost = (safeTok(step?.cacheReadTokens) / 1_000_000) * effectivePricing.cache;
  const outCost = (safeTok(step?.outputTokens) / 1_000_000) * outRate;
  return inCost + cacheCost + outCost;
}
