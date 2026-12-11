/**
 * @fileoverview 用户偏好设置完整 Schema、默认对象工厂与带上下文窗口校验的整表归一化器。
 *
 * 所有跨端通用枚举与单项纯函数归一化规则统一源自 `../shared/settings-normalization.mjs`。
 */

import {
  CLI_STATUSLINE_PRESETS,
  CONTEXT_AGENT_MODES,
  DEFAULT_CLI_STATUSLINE_SLOTS,
  DEFAULT_CONTEXT_AGENT_MODE,
  DEFAULT_HOVER_MODULES,
  DEFAULT_OVERVIEW_METRICS,
  DEFAULT_OVERVIEW_MODULES,
  DEFAULT_POPOVER_WIDTH,
  DEFAULT_STEP_TABLE_COLUMNS,
  DEFAULT_STEP_TOKEN_COMBO_FORMAT,
  DEFAULT_TOPBAR_SLOTS,
  DEFAULT_UI_THEME,
  DEFAULT_WINDOW_MOUNT_MODE,
  FONT_SCALE_KEYS,
  MAX_CLI_STATUSLINE_SLOTS,
  MAX_POPOVER_WIDTH,
  MAX_TOPBAR_SLOTS,
  MIN_CLI_STATUSLINE_SLOTS,
  MIN_POPOVER_WIDTH,
  MIN_TOPBAR_SLOTS,
  OVERVIEW_METRIC_KEYS,
  OVERVIEW_MODULE_KEYS,
  POPOVER_WIDTH_MODES,
  STEP_TABLE_COLUMN_KEYS,
  STEP_TOKEN_SEGMENT_ALIASES,
  SUPPORTED_LANGUAGES,
  THEME_ACCENT_KEYS,
  TOPBAR_SLOT_KEYS,
  UI_THEME_KEYS,
  normalizeCliStatusLineSlots,
  normalizeContextAgentMode,
  normalizeExperimentalModernUi,
  normalizeFloatingPanelState,
  normalizeFontScale,
  normalizeHoverModules,
  normalizeLanguageSetting,
  normalizeModelDisplayMode,
  normalizeModernUi,
  normalizeOrchestratorIdMode,
  normalizeOverviewMetrics,
  normalizeOverviewModules,
  normalizePluginUpdateMode,
  normalizePopoverWidth,
  normalizePopoverWidthMode,
  normalizeStandalonePort,
  normalizeStepTableColumns,
  normalizeStepTokenComboFormat,
  normalizeThemeAccent,
  normalizeTopbarCapsuleSlots,
  normalizeUiTheme,
  normalizeWindowMountMode,
  parseStepTokenComboSegments,
  resolveEffectiveCliStatusLineSlots,
} from '../shared/settings-normalization.mjs';

export {
  CLI_STATUSLINE_PRESETS,
  CONTEXT_AGENT_MODES,
  DEFAULT_CLI_STATUSLINE_SLOTS,
  DEFAULT_CONTEXT_AGENT_MODE,
  DEFAULT_HOVER_MODULES,
  DEFAULT_OVERVIEW_METRICS,
  DEFAULT_OVERVIEW_MODULES,
  DEFAULT_POPOVER_WIDTH,
  DEFAULT_STEP_TABLE_COLUMNS,
  DEFAULT_STEP_TOKEN_COMBO_FORMAT,
  DEFAULT_TOPBAR_SLOTS,
  DEFAULT_UI_THEME,
  DEFAULT_WINDOW_MOUNT_MODE,
  FONT_SCALE_KEYS,
  MAX_CLI_STATUSLINE_SLOTS,
  MAX_POPOVER_WIDTH,
  MAX_TOPBAR_SLOTS,
  MIN_CLI_STATUSLINE_SLOTS,
  MIN_POPOVER_WIDTH,
  MIN_TOPBAR_SLOTS,
  OVERVIEW_METRIC_KEYS,
  OVERVIEW_MODULE_KEYS,
  POPOVER_WIDTH_MODES,
  STEP_TABLE_COLUMN_KEYS,
  STEP_TOKEN_SEGMENT_ALIASES,
  SUPPORTED_LANGUAGES,
  THEME_ACCENT_KEYS,
  TOPBAR_SLOT_KEYS,
  UI_THEME_KEYS,
  normalizeCliStatusLineSlots,
  normalizeContextAgentMode,
  normalizeExperimentalModernUi,
  normalizeFloatingPanelState,
  normalizeFontScale,
  normalizeHoverModules,
  normalizeLanguageSetting,
  normalizeModelDisplayMode,
  normalizeModernUi,
  normalizeOrchestratorIdMode,
  normalizeOverviewMetrics,
  normalizeOverviewModules,
  normalizePluginUpdateMode,
  normalizePopoverWidth,
  normalizePopoverWidthMode,
  normalizeStandalonePort,
  normalizeStepTableColumns,
  normalizeStepTokenComboFormat,
  normalizeThemeAccent,
  normalizeTopbarCapsuleSlots,
  normalizeUiTheme,
  normalizeWindowMountMode,
  parseStepTokenComboSegments,
  resolveEffectiveCliStatusLineSlots,
};

export const CURRENT_SETTINGS_SCHEMA_VERSION = 2;

function isSchemaPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function normalizeSettingsSchemaVersion(rawValue) {
  if (typeof rawValue === 'number' && Number.isInteger(rawValue) && rawValue >= 1) {
    return rawValue;
  }
  return CURRENT_SETTINGS_SCHEMA_VERSION;
}

export const DEFAULT_SETTINGS_SCHEMA = Object.freeze({
  settingsSchemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION,
  language: 'zh-CN',
  uiTheme: DEFAULT_UI_THEME,
  themeAccent: 'host',
  fontScale: 'md',
  modernUi: true,
  experimentalModernUi: true,
  modelDisplayMode: 'short',
  showUpstreamModel: false,
  orchestratorIdMode: 'compact',
  pluginUpdateMode: 'manual',
  autoUpdatePlugin: false,
  windowMountMode: DEFAULT_WINDOW_MOUNT_MODE,
  enableWindowOverlay: true,
  floatingPanelState: null,
  popoverWidthMode: 'auto',
  popoverWidth: DEFAULT_POPOVER_WIDTH,
  enableCliStatusLine: true,
  cliStatusLineSlots: null,
  standalonePort: 0,
  showTopbarMultiSession: true,
  contextAgentMode: DEFAULT_CONTEXT_AGENT_MODE,
  topbarCapsuleSlots: DEFAULT_TOPBAR_SLOTS,
  hoverModules: DEFAULT_HOVER_MODULES,
  overviewModules: DEFAULT_OVERVIEW_MODULES,
  overviewMetrics: DEFAULT_OVERVIEW_METRICS,
  showStepTurnRail: false,
  showStepAgentBadge: true,
  showStepSpeedColor: false,
  stepTokenComboFormat: DEFAULT_STEP_TOKEN_COMBO_FORMAT,
  stepTableColumns: DEFAULT_STEP_TABLE_COLUMNS,
});

/**
 * 创建一份深拷贝的全新默认偏好设置对象。
 */
export function createDefaultSettingsObject() {
  return {
    ...DEFAULT_SETTINGS_SCHEMA,
    topbarCapsuleSlots: [...DEFAULT_TOPBAR_SLOTS],
    hoverModules: [...DEFAULT_HOVER_MODULES],
    overviewModules: [...DEFAULT_OVERVIEW_MODULES],
    overviewMetrics: [...DEFAULT_OVERVIEW_METRICS],
    stepTableColumns: [...DEFAULT_STEP_TABLE_COLUMNS],
  };
}

/**
 * 将原始持久化对象或增量合并结果完整归一化为合法偏好对象。
 *
 * @param {unknown} rawInput
 */
export function normalizeFullSettings(rawInput) {
  const safeRaw = isSchemaPlainObject(rawInput) ? rawInput : {};
  const pluginUpdateMode = normalizePluginUpdateMode(safeRaw.pluginUpdateMode);
  const windowMountMode = normalizeWindowMountMode(
    safeRaw.windowMountMode,
    safeRaw.enableWindowOverlay
  );
  const modelDisplayMode = normalizeModelDisplayMode(
    safeRaw.modelDisplayMode,
    safeRaw.showUpstreamModel
  );
  const modernUi =
    safeRaw.modernUi !== undefined ? normalizeModernUi(safeRaw.modernUi) : true;
  const uiTheme =
    safeRaw.uiTheme !== undefined
      ? normalizeUiTheme(safeRaw.uiTheme)
      : modernUi
        ? DEFAULT_UI_THEME
        : 'default';
  return {
    settingsSchemaVersion: normalizeSettingsSchemaVersion(safeRaw.settingsSchemaVersion),
    language: normalizeLanguageSetting(safeRaw.language),
    uiTheme,
    themeAccent: normalizeThemeAccent(safeRaw.themeAccent),
    fontScale: normalizeFontScale(safeRaw.fontScale),
    modernUi,
    experimentalModernUi: modernUi,
    modelDisplayMode,
    showUpstreamModel: modelDisplayMode !== 'short',
    orchestratorIdMode: normalizeOrchestratorIdMode(safeRaw.orchestratorIdMode),
    pluginUpdateMode,
    autoUpdatePlugin: false,
    windowMountMode,
    enableWindowOverlay: windowMountMode !== 'sidebar',
    floatingPanelState: normalizeFloatingPanelState(safeRaw.floatingPanelState),
    popoverWidthMode: normalizePopoverWidthMode(safeRaw.popoverWidthMode),
    popoverWidth: normalizePopoverWidth(safeRaw.popoverWidth),
    enableCliStatusLine: safeRaw.enableCliStatusLine !== false,
    cliStatusLineSlots: normalizeCliStatusLineSlots(safeRaw.cliStatusLineSlots),
    standalonePort: normalizeStandalonePort(safeRaw.standalonePort),
    showTopbarMultiSession: safeRaw.showTopbarMultiSession !== false,
    contextAgentMode: normalizeContextAgentMode(safeRaw.contextAgentMode),
    topbarCapsuleSlots: normalizeTopbarCapsuleSlots(safeRaw.topbarCapsuleSlots),
    hoverModules: normalizeHoverModules(safeRaw.hoverModules),
    overviewModules: normalizeOverviewModules(safeRaw.overviewModules),
    overviewMetrics: normalizeOverviewMetrics(safeRaw.overviewMetrics),
    showStepTurnRail: safeRaw.showStepTurnRail === true,
    showStepAgentBadge: safeRaw.showStepAgentBadge !== false,
    showStepSpeedColor: safeRaw.showStepSpeedColor === true,
    stepTokenComboFormat: normalizeStepTokenComboFormat(safeRaw.stepTokenComboFormat),
    stepTableColumns: normalizeStepTableColumns(safeRaw.stepTableColumns),
  };
}

/**
 * 对磁盘上持久化的原始用户设置执行一次性 Schema 迁移，并返回归一化结果及是否需要写回磁盘。
 *
 * - `v1 -> v2`（v1.3.1）：仅针对缺失 `settingsSchemaVersion >= 2` 且仍停留在非液态玻璃主题
 *   （`uiTheme: 'default'` 或 `modernUi: false`）的旧版持久化配置，一次性切换至新版
 *   `liquid_glass` 并写入 `settingsSchemaVersion: 2`；后续无论用户切回经典主题还是升级
 *   新版本，都会严格继承用户本地选择。
 *
 * @param {unknown} rawInput
 * @returns {{ settings: ReturnType<typeof normalizeFullSettings>, migrated: boolean }}
 */
export function migratePersistedSettings(rawInput) {
  if (!isSchemaPlainObject(rawInput) || Object.keys(rawInput).length === 0) {
    return { settings: normalizeFullSettings(rawInput), migrated: false };
  }
  const rawVer =
    typeof rawInput.settingsSchemaVersion === 'number' &&
    Number.isInteger(rawInput.settingsSchemaVersion) &&
    rawInput.settingsSchemaVersion >= 1
      ? rawInput.settingsSchemaVersion
      : 1;
  if (rawVer < 2) {
    const hasLegacyNonGlassTheme =
      (rawInput.uiTheme !== undefined && normalizeUiTheme(rawInput.uiTheme) !== DEFAULT_UI_THEME) ||
      (rawInput.modernUi !== undefined && !normalizeModernUi(rawInput.modernUi));
    if (hasLegacyNonGlassTheme) {
      return {
        settings: normalizeFullSettings({
          ...rawInput,
          uiTheme: DEFAULT_UI_THEME,
          modernUi: true,
          experimentalModernUi: true,
          settingsSchemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION,
        }),
        migrated: true,
      };
    }
  }
  return {
    settings: normalizeFullSettings({
      ...rawInput,
      settingsSchemaVersion: Math.max(rawVer, CURRENT_SETTINGS_SCHEMA_VERSION),
    }),
    migrated: false,
  };
}
