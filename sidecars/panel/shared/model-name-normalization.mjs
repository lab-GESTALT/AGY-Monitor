/**
 * @fileoverview Shared canonical normalization helpers for Gemini element-codename
 * models (Neon, Carbon, Argon, Hydrogen, Helium, Helix) and thinking-effort suffixes.
 *
 * Used by both backend (`pricing-catalog.mjs`, `model-pricing.mjs`, `usage-aggregator.mjs`,
 * `cli-statusline-config.mjs`) and frontend (`formatters.js`, `StepsDetailView.js`).
 */

export const GEMINI_ELEMENT_CODENAMES = Object.freeze([
  'argon',
  'carbon',
  'neon',
  'hydrogen',
  'helium',
  'helix',
]);

const GEMINI_ELEMENT_LABEL_RE =
  /\bGemini\s+4\s+(Argon|Carbon|Neon|Hydrogen|Helium|Helix)\b/gi;

const GEMINI_ELEMENT_SHORT_SUFFIX_4_RE =
  /^(argon|carbon|neon|hydrogen|helium|helix)-4(-[a-z0-9.-]+)?$/i;

const GEMINI_ELEMENT_SHORT_PREFIX_4_RE =
  /^4-(argon|carbon|neon|hydrogen|helium|helix)(-[a-z0-9.-]+)?$/i;

const GEMINI_ELEMENT_CATALOG_4_KEY_RE =
  /^gemini-4-(argon|carbon|neon|hydrogen|helium|helix)((?:-[a-z0-9.]+)*)$/i;

const GEMINI_ELEMENT_CATALOG_PLAIN_KEY_RE =
  /^gemini-(argon|carbon|neon|hydrogen|helium|helix)((?:-[a-z0-9.]+)*)$/i;

const COMPACTION_TAIL_RE =
  /(?:\s*\[(?:自动压缩|auto[- ]?compact)\]|·(?:压缩|compact))\s*$/iu;

const PAREN_EFFORT_TAIL_RE =
  /^(.*?)\s*\(\s*(max|xhigh|extra\s+high|extra\s+low|extra|high|medium|low|minimal|thinking|tiered|preview)\s*\)\s*$/i;

const SPACE_EFFORT_TAIL_RE =
  /^(.*?)\s+(extra\s+high|extra\s+low|xhigh|extra|max|high|medium|low|minimal|thinking|tiered|preview)\s*$/i;

const KNOWN_SPACE_EFFORT_MODEL_BASE_RE =
  /^(?:Gemini\s+(?:(?:\d+(?:\.\d+)?\s+)?(?:Pro|Flash(?:\s+Lite)?|Argon|Carbon|Neon|Hydrogen|Helium|Helix))|Claude\s+(?:Opus|Sonnet|Haiku|Fable|Mythos)(?:\s+\d+(?:\.\d+)?)?|Orchestrator(?:\s+Gemini)?\s+(?:(?:\d+(?:\.\d+)?\s+)?(?:Argon|Carbon|Neon|Hydrogen|Helium|Helix)|(?:Claude\s+)?(?:Opus|Sonnet|Haiku|Fable|Mythos)(?:\s+\d+(?:\.\d+)?)?|[A-Za-z][A-Za-z0-9.-]*))$/i;

const SHORT_EFFORT_SUFFIX_RE =
  /-(?:max|xhigh|extra-high|extra-low|extra|high|medium|low|minimal|xlow|tiered|thinking|preview)$/i;

const ORCHESTRATOR_ELEMENT_ANNOTATION_RE =
  /\((argon|carbon|neon|hydrogen|helium|helix)-4\)\s*$/i;

function capitalizeElementWord(word = '') {
  const s = String(word || '').trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : '';
}

/**
 * Normalizes effort tokens such as `"Extra High"`, `"Extra"`, `"EFFORT_EXTRA_HIGH"`,
 * `"Medium"`, `"Minimal"`, etc. into canonical lowercase slugs (`"xhigh"`, `"medium"`, ...).
 *
 * @param {unknown} rawEffort
 * @returns {string}
 */
export function normalizeEffortToken(rawEffort = '') {
  const norm = String(rawEffort || '')
    .trim()
    .replace(/^EFFORT_/i, '')
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
  if (!norm) return '';
  if (norm === 'extra' || norm === 'extra-high') return 'xhigh';
  return norm;
}

/**
 * Drops the legacy `"4"` from the six Gemini element-codename display labels
 * (`"Gemini 4 Neon (XHigh)"` -> `"Gemini Neon (XHigh)"`), while preserving
 * non-element versioned names (`"Gemini 3.8 Flash"`, `"Gemini 4.5 Ultra"`, `"Claude Opus 4.6"`).
 *
 * @param {unknown} rawLabel
 * @returns {string}
 */
export function normalizeGeminiElementLabel(rawLabel = '') {
  const s = String(rawLabel || '').trim();
  if (!s) return '';
  return s.replace(
    GEMINI_ELEMENT_LABEL_RE,
    (_m, el) => `Gemini ${capitalizeElementWord(el)}`
  );
}

/**
 * Splits a model display label into `{ modelName, effort }`, supporting both
 * parenthesized suffixes (`"Gemini Neon (Extra High)"`) and space-separated
 * suffixes on known Gemini / Claude / Orchestrator labels (`"Gemini Neon Extra High"`,
 * `"Orchestrator Gemini Neon High"`, `"Claude Opus 5.5 Medium"`).
 *
 * @param {unknown} rawLabel
 * @returns {{ modelName: string, effort: string }}
 */
export function splitModelLabelAndEffort(rawLabel = '') {
  const cleaned = String(rawLabel || '')
    .trim()
    .replace(/\bFlash-Lite\b/gi, 'Flash Lite');
  if (!cleaned) return { modelName: '', effort: '' };

  const parenMatch = cleaned.match(PAREN_EFFORT_TAIL_RE);
  if (parenMatch) {
    return {
      modelName: parenMatch[1].trim(),
      effort: normalizeEffortToken(parenMatch[2]),
    };
  }

  const spaceMatch = cleaned.match(SPACE_EFFORT_TAIL_RE);
  if (spaceMatch) {
    const candidateBase = spaceMatch[1].trim();
    if (
      candidateBase &&
      !/\bOrchestrator\s+Worker\b/i.test(candidateBase) &&
      KNOWN_SPACE_EFFORT_MODEL_BASE_RE.test(candidateBase)
    ) {
      return {
        modelName: candidateBase,
        effort: normalizeEffortToken(spaceMatch[2]),
      };
    }
  }

  return { modelName: cleaned, effort: '' };
}

/**
 * Canonicalizes space-separated or Gemini-prefixed Orchestrator planner labels
 * into `"Orchestrator (<Variant>)"` while leaving Workers and unknown custom labels intact.
 *
 * @param {unknown} rawLabel
 * @returns {string}
 */
export function canonicalizeOrchestratorBaseLabel(rawLabel = '') {
  const s = String(rawLabel || '').trim();
  if (!s || /\bOrchestrator\s+Worker\b/i.test(s)) return s;

  const parenGeminiEl = s.match(
    /^Orchestrator\s*\(\s*Gemini\s+(?:4\s+)?(Argon|Carbon|Neon|Hydrogen|Helium|Helix)\s*\)$/i
  );
  if (parenGeminiEl) {
    return `Orchestrator (${capitalizeElementWord(parenGeminiEl[1])})`;
  }

  const spaceGeminiEl = s.match(
    /^Orchestrator\s+Gemini\s+(?:4\s+)?(Argon|Carbon|Neon|Hydrogen|Helium|Helix)$/i
  );
  if (spaceGeminiEl) {
    return `Orchestrator (${capitalizeElementWord(spaceGeminiEl[1])})`;
  }

  const spaceGeminiAny = s.match(/^Orchestrator\s+Gemini\s+(?:4\s+)?([A-Za-z][A-Za-z0-9.-]*)$/i);
  if (spaceGeminiAny && !/^worker$/i.test(spaceGeminiAny[1])) {
    return `Orchestrator (${capitalizeElementWord(spaceGeminiAny[1])})`;
  }

  const spaceDirectEl = s.match(/^Orchestrator\s+(Argon|Carbon|Neon|Hydrogen|Helium|Helix)$/i);
  if (spaceDirectEl) {
    return `Orchestrator (${capitalizeElementWord(spaceDirectEl[1])})`;
  }

  const spaceClaude = s.match(
    /^Orchestrator\s+(?:Claude\s+)?(Opus|Sonnet|Haiku|Fable|Mythos)\s+(\d+(?:\.\d+)?)$/i
  );
  if (spaceClaude) {
    return `Orchestrator (${capitalizeElementWord(spaceClaude[1])} ${spaceClaude[2]})`;
  }

  return s;
}

/**
 * Extracts the canonical base model label for grouping across backend aggregation,
 * deep-stats reconciliation, and frontend step filters.
 *
 * Examples:
 * - `"Gemini 4 Neon (XHigh)"` -> `"Gemini Neon"`
 * - `"Gemini Neon Extra High"` -> `"Gemini Neon"`
 * - `"Gemini 4 Carbon [自动压缩]"` -> `"Gemini Carbon"`
 * - `"Orchestrator Gemini Neon High"` -> `"Orchestrator (Neon)"`
 * - `"Gemini 3.8 Flash (High)"` -> `"Gemini 3.8 Flash"`
 *
 * @param {unknown} rawLabel
 * @param {string} [fallback='Unknown Model']
 * @returns {string}
 */
export function getCanonicalBaseModelLabel(rawLabel = '', fallback = 'Unknown Model') {
  const withoutCompaction = String(rawLabel || '')
    .trim()
    .replace(COMPACTION_TAIL_RE, '')
    .trim();
  if (!withoutCompaction) return fallback;

  const { modelName } = splitModelLabelAndEffort(withoutCompaction);
  const normalized = canonicalizeOrchestratorBaseLabel(
    normalizeGeminiElementLabel(modelName || withoutCompaction)
  ).trim();
  return normalized || withoutCompaction || fallback;
}

/**
 * Normalizes legacy element short names (`"neon-4-high"`, `"4-neon-high"`, `"carbon-4"`,
 * `"4-carbon"`) to their canonical non-4 form (`"neon-high"`, `"carbon"`), while leaving
 * numeric Gemini versions (`"flash-3.8-high"`, `"3.8-flash-high"`) and upstream IDs
 * (`"gemini-4-neon-high"`) untouched.
 *
 * @param {unknown} rawShort
 * @returns {string}
 */
export function normalizeGeminiElementShortName(rawShort = '') {
  const s = String(rawShort || '').trim();
  if (!s) return '';
  const suffixMatch = s.match(GEMINI_ELEMENT_SHORT_SUFFIX_4_RE);
  if (suffixMatch) {
    return `${suffixMatch[1].toLowerCase()}${suffixMatch[2] || ''}`;
  }
  const prefixMatch = s.match(GEMINI_ELEMENT_SHORT_PREFIX_4_RE);
  if (prefixMatch) {
    return `${prefixMatch[1].toLowerCase()}${prefixMatch[2] || ''}`;
  }
  return s;
}

/**
 * Strips trailing thinking-effort suffixes from a model short name (`"neon-xhigh"` -> `"neon"`,
 * `"flash-3.8-high"` -> `"flash-3.8"`, `"opus-5.5-max"` -> `"opus-5.5"`).
 *
 * @param {unknown} rawShort
 * @returns {string}
 */
export function stripShortEffortSuffix(rawShort = '') {
  const s = String(rawShort || '').trim();
  if (!s) return '';
  return s.replace(SHORT_EFFORT_SUFFIX_RE, '') || s;
}

/**
 * Returns whether a pricing catalog key or short name ends with an explicit effort-tier suffix.
 *
 * @param {unknown} rawKey
 * @returns {boolean}
 */
export function hasExplicitEffortKeySuffix(rawKey = '') {
  const s = String(rawKey || '').trim();
  return Boolean(s && SHORT_EFFORT_SUFFIX_RE.test(s));
}

/**
 * Normalizes legacy trailing `(<element>-4)` annotations on Orchestrator / Worker upstream IDs
 * (e.g. `"gemini-pro-orchestrator (carbon-4)"` -> `"gemini-pro-orchestrator (carbon)"`) without
 * altering the actual upstream response ID before the parentheses.
 *
 * @param {unknown} rawUpstream
 * @returns {string}
 */
export function normalizeOrchestratorAnnotationSuffix(rawUpstream = '') {
  const s = String(rawUpstream || '').trim();
  if (!s) return '';
  return s.replace(
    ORCHESTRATOR_ELEMENT_ANNOTATION_RE,
    (_m, el) => `(${el.toLowerCase()})`
  );
}

/**
 * Maps a Gemini element catalog key between its `gemini-4-<el>*` and `gemini-<el>*` sibling.
 * Returns `''` for non-element models (e.g. `gemini-3.8-flash`, `gemini-4.5-ultra`).
 *
 * @param {unknown} rawKey
 * @returns {string}
 */
export function getGeminiElementSiblingCatalogKey(rawKey = '') {
  const key = String(rawKey || '').trim();
  if (!key) return '';
  const m4 = key.match(GEMINI_ELEMENT_CATALOG_4_KEY_RE);
  if (m4) {
    return `gemini-${m4[1].toLowerCase()}${m4[2] || ''}`;
  }
  const mPlain = key.match(GEMINI_ELEMENT_CATALOG_PLAIN_KEY_RE);
  if (mPlain) {
    return `gemini-4-${mPlain[1].toLowerCase()}${mPlain[2] || ''}`;
  }
  return '';
}

/**
 * Canonicalizes a `gemini-4-<el>*` placeholder modelId to `gemini-<el>*` while preserving
 * all other modelIds (e.g. `gemini-3.8-flash-high`, `gemini-4.5-ultra`, `claude-opus-5-5`).
 *
 * @param {unknown} rawModelId
 * @returns {string}
 */
export function normalizeGeminiElementCatalogModelId(rawModelId = '') {
  const s = String(rawModelId || '').trim();
  if (!s) return '';
  const m4 = s.match(GEMINI_ELEMENT_CATALOG_4_KEY_RE);
  if (m4) {
    return `gemini-${m4[1].toLowerCase()}${m4[2] || ''}`;
  }
  return s;
}
