/**
 * @fileoverview Top Long-Pill Navigation Bar (顶部唯一长药丸功能分割栏).
 * Splits the application into focused single-viewport views and animates
 * the active glider using GPU-accelerated translate3d.
 */

import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchStyleVar, patchText } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';

export const TopLongPillNav = defineComponent({
  name: 'TopLongPillNav',
  setup({ getProps, emit }) {
    const glider = h('div', { className: 'pill-glider', 'aria-hidden': 'true' });
    const navEl = h(
      'nav',
      {
        className: 'long-pill-nav',
        role: 'tablist',
        'aria-label': t('nav.mainAria'),
      },
      [glider]
    );

    const tabButtons = new Map();

    function selectValue(nextVal) {
      const current = getProps().modelValue;
      if (nextVal !== current) {
        emit('update:modelValue', nextVal);
      }
    }

    function syncTabs() {
      const { items = [], modelValue } = getProps();
      patchAttr(navEl, 'aria-label', t('nav.mainAria'));
      patchStyleVar(navEl, '--pill-count', Math.max(1, items.length));

      const validValues = new Set(items.map((it) => it.value));
      for (const [val, entry] of tabButtons.entries()) {
        if (!validValues.has(val)) {
          if (entry.btn?.parentNode === navEl) {
            navEl.removeChild(entry.btn);
          }
          tabButtons.delete(val);
        }
      }

      let activeIdx = 0;
      items.forEach((item, index) => {
        if (item.value === modelValue) {
          activeIdx = index;
        }
        let entry = tabButtons.get(item.value);
        if (!entry) {
          const iconEl = item.icon ? createSvgIcon(item.icon, { size: 14 }) : null;
          const labelEl = h('span', { className: 'pill-tab-label', text: item.label });
          const dotEl = h('span', { className: 'pill-tab-dot', hidden: true, 'aria-hidden': 'true' });
          const badgeEl = h('span', { className: 'pill-tab-badge', hidden: true });
          const btn = h(
            'button',
            {
              type: 'button',
              role: 'tab',
              className: 'pill-tab',
              dataset: { pillValue: item.value },
              onClick: () => selectValue(item.value),
              onKeydown: (e) => {
                if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                  e.preventDefault();
                  const curItems = getProps().items || [];
                  if (!curItems.length) return;
                  const curIndex = Math.max(
                    0,
                    curItems.findIndex((it) => it.value === item.value)
                  );
                  const delta = e.key === 'ArrowRight' ? 1 : -1;
                  const nextIndex = (curIndex + delta + curItems.length) % curItems.length;
                  const target = curItems[nextIndex];
                  if (target) {
                    selectValue(target.value);
                    tabButtons.get(target.value)?.btn?.focus();
                  }
                }
              },
            },
            [iconEl, labelEl, dotEl, badgeEl]
          );
          entry = { btn, labelEl, dotEl, badgeEl };
          tabButtons.set(item.value, entry);
          navEl.appendChild(btn);
        }

        patchText(entry.labelEl, item.label);
        const alertTone = item.alertTone === 'critical' || item.alertTone === 'warning' ? item.alertTone : 'none';
        patchAttr(entry.dotEl, 'hidden', alertTone === 'none');
        patchClasses(entry.dotEl, {
          'is-critical': alertTone === 'critical',
          'is-warning': alertTone === 'warning',
        });
        const hasBadge = item.badge !== undefined && item.badge !== null && item.badge !== '';
        if (hasBadge) {
          patchAttr(entry.badgeEl, 'hidden', false);
          patchText(entry.badgeEl, `(${item.badge})`);
        } else {
          patchAttr(entry.badgeEl, 'hidden', true);
        }
        const baseTitle = hasBadge ? `${item.label} (${item.badge})` : item.label;
        patchAttr(entry.btn, 'title', item.alertTitle ? `${baseTitle} · ${item.alertTitle}` : baseTitle);

        const isActive = item.value === modelValue;
        patchClasses(entry.btn, { 'is-active': isActive });
        patchAttr(entry.btn, 'aria-selected', isActive ? 'true' : 'false');
        patchAttr(entry.btn, 'tabindex', isActive ? '0' : '-1');
      });

      patchStyleVar(navEl, '--active-index', activeIdx);
    }

    syncTabs();

    return {
      el: navEl,
      refs: { glider, tabButtons },
      onPropsChange: syncTabs,
      getValue: () => getProps().modelValue,
    };
  },
});
