/**
 * @fileoverview View 1: Decoupled `LiveOverviewView.js` (实时监控视图).
 * Acts as a lightweight host container delegating all telemetry cards
 * (`metrics`, `context`, `live_tasks`) to `widgetRegistry.js` (`a` calls `b`),
 * allowing users to freely reorder or remove any module down to 1 item.
 */

import { defineComponent } from '../core/component.js';
import { h } from '../core/domPatch.js';
import { i18nStore } from '../i18n/index.js';
import { createDynamicWidgetHost } from '../registries/widgetRegistry.js';
import {
  DEFAULT_CLIENT_OVERVIEW_MODULES,
  normalizeClientOverviewModules,
  telemetryStore,
} from '../store/telemetryStore.js';
import { getVisibleMonitorView, uiStore } from '../store/uiStore.js';
import { CustomScrollbar } from '../components/ui/CustomScrollbar.js';
import { StepsDetailView } from './StepsDetailView.js';

export { CTX_CHANNEL_DEFS } from '../components/widgets/ContextWindowWidget.js';

function resolveOverviewModules(raw) {
  const normalized = normalizeClientOverviewModules(raw);
  return normalized.length > 0 ? normalized : ['metrics', 'context', 'live_tasks'];
}

export const LiveOverviewView = defineComponent({
  name: 'LiveOverviewView',
  setup({ onCleanup }) {
    const overviewModulesEl = h('div', {
      className: 'overview-modules-host',
    });

    const widgetHost = createDynamicWidgetHost({
      containerEl: overviewModulesEl,
      mode: 'overview',
      isVisibleFn: () => getVisibleMonitorView() === 'overview',
      initialModuleKeys: resolveOverviewModules(DEFAULT_CLIENT_OVERVIEW_MODULES),
    });

    const overviewContentEl = h('div', { className: 'overview-merged-stack' }, [
      overviewModulesEl,
    ]);
    const viewScrollbar = CustomScrollbar({
      contentEl: overviewContentEl,
      className: 'view-pane',
    });
    const stepsView = StepsDetailView({
      embedded: true,
      scrollViewport: viewScrollbar.refs.contentEl,
      onLayoutChange: () => viewScrollbar.refresh(),
    });
    overviewContentEl.appendChild(stepsView.el);

    const modulesResizeObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver((entries) => {
          if (getVisibleMonitorView() !== 'overview') return;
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
          stepsView.refs.refreshStepTableViewport();
          viewScrollbar.refresh();
        })
      : null;
    modulesResizeObserver?.observe(overviewModulesEl);

    let latestData = null;
    let isDirty = false;

    function renderData(data) {
      const moduleKeys = data ? resolveOverviewModules(data.settings?.overviewModules) : widgetHost.getActiveKeys();
      widgetHost.update({ moduleKeys, data });
      viewScrollbar.refresh();
    }

    const unsubTelemetry = telemetryStore.subscribe(
      (st) => ({ telemetry: st.telemetry }),
      ({ telemetry: data }) => {
        latestData = data;
        if (data && getVisibleMonitorView() !== 'overview') {
          const stillRunning =
            (Array.isArray(data?.runningConversations) && data.runningConversations.length > 0) ||
            Boolean(
              data?.activeConversation?.isRunning ||
                data?.activeConversation?.aggregated?.isRunning
            );
          if (!stillRunning) {
            widgetHost.pauseTickers();
          }
          isDirty = true;
          return;
        }
        isDirty = false;
        renderData(data);
      }
    );

    let prevCtxTarget = uiStore.getState().ctxInspectorAgentId;

    const unsubView = uiStore.subscribe(
      (st) => ({
        activeView: getVisibleMonitorView(st),
        ctxInspectorAgentId: st.ctxInspectorAgentId,
      }),
      (slice) => {
        const scopeChanged = slice.ctxInspectorAgentId !== prevCtxTarget;
        prevCtxTarget = slice.ctxInspectorAgentId;

        if (slice.activeView !== 'overview') {
          widgetHost.pauseTickers();
          if (scopeChanged) isDirty = true;
          return;
        }
        if (isDirty || scopeChanged) {
          isDirty = false;
          renderData(latestData);
        } else if (latestData) {
          widgetHost.resumeTickers();
        }
      }
    );

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => {
        if (latestData && getVisibleMonitorView() !== 'overview') {
          isDirty = true;
        } else {
          renderData(latestData);
        }
      }
    );

    onCleanup(() => {
      unsubTelemetry();
      unsubView();
      unsubI18n();
      modulesResizeObserver?.disconnect();
      widgetHost.destroy();
      stepsView.destroy();
      viewScrollbar.destroy();
    });

    return {
      el: viewScrollbar.el,
      refs: { viewScrollbar, widgetHost, stepsView },
    };
  },
});
