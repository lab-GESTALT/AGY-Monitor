import { normalizeFloatingPanelState } from '../../../shared/settings-normalization.mjs';

export const FLOATING_PANEL_STORAGE_KEY = 'agy-monitor.floating-panel.v1';

const FLOATING_PANEL_WIDTH = 418;
const FLOATING_PANEL_HEIGHT = 618;
const FLOATING_PANEL_MIN_WIDTH = 400;
const FLOATING_PANEL_MIN_HEIGHT = 340;
const FLOATING_PANEL_THRESHOLD = 4;

function clampFloatingValue(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function getFloatingBounds({ width, height }) {
  const left = Math.min(12, Math.floor((width - 1) / 2));
  const top = Math.min(12, Math.floor((height - 1) / 2));
  return { left, top, right: width - left, bottom: height - top };
}

function fitFloatingRect(rect, bounds) {
  const width = Math.min(rect.width, bounds.right - bounds.left);
  const height = Math.min(rect.height, bounds.bottom - bounds.top);
  return {
    x: clampFloatingValue(rect.x, bounds.left, bounds.right - width),
    y: clampFloatingValue(rect.y, bounds.top, bounds.bottom - height),
    width,
    height,
  };
}

function getDefaultFloatingRect(bounds, scale, sidebarRight) {
  const right = bounds.right;
  const sidebarClearance = sidebarRight + 12;
  const left = sidebarClearance < right ? Math.max(bounds.left, sidebarClearance) : bounds.left;
  const availW = Math.max(1, right - left);
  const topMin = clampFloatingValue(
    52, bounds.top, Math.max(bounds.top, bounds.bottom - FLOATING_PANEL_MIN_HEIGHT)
  );
  const bottom = bounds.bottom;
  const availH = Math.max(1, bottom - topMin);
  const widthScale = Math.min(scale, availW / FLOATING_PANEL_WIDTH);
  const heightScale = Math.min(scale, availH / FLOATING_PANEL_HEIGHT);
  const fitScale = Math.min(widthScale, heightScale);
  let width = Math.max(1, Math.floor(FLOATING_PANEL_WIDTH * fitScale));
  let height = Math.max(1, Math.floor(FLOATING_PANEL_HEIGHT * fitScale));
  if (height < Math.min(FLOATING_PANEL_MIN_HEIGHT, availH) && availH > height) {
    height = Math.max(height, Math.floor(FLOATING_PANEL_HEIGHT * heightScale));
  }
  if (width < Math.min(FLOATING_PANEL_MIN_WIDTH, availW) && availW > width) {
    width = Math.max(width, Math.floor(FLOATING_PANEL_WIDTH * widthScale));
  }
  return { x: right - width, y: Math.max(bounds.top, bottom - height), width, height };
}

function loadFloatingPanelState(getStorage) {
  try {
    return normalizeFloatingPanelState(
      JSON.parse(getStorage()?.getItem(FLOATING_PANEL_STORAGE_KEY) ?? 'null')
    );
  } catch {
    return null;
  }
}

/**
 * Tracks the preferred expanded rect independently of its current viewport fit.
 * The badge shares its position, so dragging it moves the next expanded window.
 */
export function createFloatingPanelController({
  bar,
  pill,
  handles,
  getViewport,
  getSidebarRight = () => 0,
  getScale = () => 1,
  getPointerScale = () => 1,
  getStorage = () => window.localStorage,
  initialState = undefined,
  onPersist = null,
  onLayout,
}) {
  const externalInitial = normalizeFloatingPanelState(initialState);
  const saved = externalInitial ?? loadFloatingPanelState(getStorage);
  let preferredRect = saved?.rect ?? null;
  let collapsed = saved?.collapsed ?? false;
  let locked = saved?.locked ?? false;
  let lastLayout = null;
  let gesture = null;
  let hasDeferredExternalState = false;
  let deferredExternalState = undefined;
  let suppressPillClick = false;
  let lastSavedKey = saved ? JSON.stringify(saved) : null;
  let lastExternalKey =
    initialState === undefined ? undefined : externalInitial ? JSON.stringify(externalInitial) : 'null';

  if (externalInitial) {
    try {
      getStorage()?.setItem(FLOATING_PANEL_STORAGE_KEY, lastSavedKey);
    } catch {
      // Keep the window interactive when host storage is unavailable.
    }
  }

  function getDefaultRect(viewport, bounds) {
    return getDefaultFloatingRect(bounds, getScale(), getSidebarRight(viewport.width));
  }

  function persist(patch) {
    const base = loadFloatingPanelState(getStorage) ?? { rect: preferredRect, collapsed, locked };
    const next = normalizeFloatingPanelState({ ...base, ...patch }) ?? {
      rect: null,
      collapsed: false,
      locked: false,
    };
    const serialized = JSON.stringify(next);
    lastSavedKey = serialized;
    try {
      getStorage()?.setItem(FLOATING_PANEL_STORAGE_KEY, serialized);
    } catch {
      // Keep the window interactive when host storage is unavailable.
    }
    try {
      onPersist?.(next);
    } catch {
      // Keep the window interactive if external settings persistence fails.
    }
  }

  function reflow(forceRefresh = false) {
    const viewport = getViewport();
    const bounds = getFloatingBounds(viewport);
    const rect = preferredRect ?? getDefaultRect(viewport, bounds);
    const size = collapsed
      ? { width: Math.round(216 * getScale()), height: Math.round(36 * getScale()) }
      : rect;
    const next = { ...fitFloatingRect({ ...rect, ...size }, bounds), collapsed, locked };
    const previous = lastLayout;
    if (!forceRefresh && previous && Object.keys(next).every((key) => previous[key] === next[key])) {
      return;
    }
    lastLayout = next;
    const refreshContent = !collapsed && (
      forceRefresh || !previous || previous.collapsed ||
      previous.width !== next.width || previous.height !== next.height
    );
    onLayout(next, refreshContent);
  }

  function updateGesture(event) {
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    const { start, rect, edges, initialRect } = gesture;
    const rawPointerScale = Number(getPointerScale?.());
    const pointerScale =
      Number.isFinite(rawPointerScale) && rawPointerScale > 0.1 && rawPointerScale < 10
        ? rawPointerScale
        : 1;
    const dx = (event.clientX - start.x) / pointerScale;
    const dy = (event.clientY - start.y) / pointerScale;
    if (!gesture.moved && Math.hypot(event.clientX - start.x, event.clientY - start.y) < FLOATING_PANEL_THRESHOLD) return;
    gesture.moved = true;
    if (gesture.target === pill) suppressPillClick = true;

    const bounds = getFloatingBounds(getViewport());
    if (edges) {
      const resizeLeft = edges.includes('left');
      const resizeRight = edges.includes('right');
      const resizeTop = edges.includes('top');
      const resizeBottom = edges.includes('bottom');

      let nextX = initialRect.x;
      let nextWidth = initialRect.width;
      if (resizeRight) {
        nextX = rect.x;
        const availableWidth = Math.max(1, bounds.right - nextX);
        nextWidth = clampFloatingValue(
          rect.width + dx,
          Math.min(FLOATING_PANEL_MIN_WIDTH, rect.width, availableWidth),
          availableWidth
        );
      } else if (resizeLeft) {
        const rightEdge = rect.x + rect.width;
        const availableWidth = Math.max(1, rightEdge - bounds.left);
        nextWidth = clampFloatingValue(
          rect.width - dx,
          Math.min(FLOATING_PANEL_MIN_WIDTH, rect.width, availableWidth),
          availableWidth
        );
        nextX = rightEdge - nextWidth;
      }

      let nextY = initialRect.y;
      let nextHeight = initialRect.height;
      if (resizeBottom) {
        nextY = rect.y;
        const availableHeight = Math.max(1, bounds.bottom - nextY);
        nextHeight = clampFloatingValue(
          rect.height + dy,
          Math.min(FLOATING_PANEL_MIN_HEIGHT, rect.height, availableHeight),
          availableHeight
        );
      } else if (resizeTop) {
        const bottomEdge = rect.y + rect.height;
        const availableHeight = Math.max(1, bottomEdge - bounds.top);
        nextHeight = clampFloatingValue(
          rect.height - dy,
          Math.min(FLOATING_PANEL_MIN_HEIGHT, rect.height, availableHeight),
          availableHeight
        );
        nextY = bottomEdge - nextHeight;
      }

      const changedX =
        (resizeLeft || resizeRight) && (nextX !== rect.x || nextWidth !== rect.width);
      const changedY =
        (resizeTop || resizeBottom) && (nextY !== rect.y || nextHeight !== rect.height);
      gesture.changed = changedX || changedY;
      preferredRect = gesture.changed
        ? {
            x: changedX ? nextX : initialRect.x,
            y: changedY ? nextY : initialRect.y,
            width: changedX ? nextWidth : initialRect.width,
            height: changedY ? nextHeight : initialRect.height,
          }
        : gesture.previousRect;
    } else {
      const fitted = fitFloatingRect({ ...rect, x: rect.x + dx, y: rect.y + dy }, bounds);
      gesture.changed = fitted.x !== rect.x || fitted.y !== rect.y;
      preferredRect = gesture.changed
        ? { ...initialRect, x: fitted.x, y: fitted.y }
        : gesture.previousRect;
    }
    reflow();
  }

  function endGesture(commit) {
    if (!gesture) return;
    const { moved, changed, target, pointerId, previousRect } = gesture;
    gesture = null;
    if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId);
    if (moved && commit && changed) {
      hasDeferredExternalState = false;
      deferredExternalState = undefined;
      persist({ rect: preferredRect });
      return;
    }
    if (moved) {
      preferredRect = previousRect;
      reflow();
    }
    if (hasDeferredExternalState) {
      const queued = deferredExternalState;
      hasDeferredExternalState = false;
      deferredExternalState = undefined;
      applyExternalState(queued);
    }
  }

  function setCollapsed(next) {
    if (collapsed === next) return;
    endGesture(false);
    collapsed = next;
    persist({ collapsed });
    reflow();
  }

  const unbind = [[bar], [pill], ...handles].map(([target, edges]) => {
    const onDown = (event) => {
      if (gesture || event.button !== 0 || event.isPrimary === false) return;
      if (target === pill) suppressPillClick = false;
      if (locked || (target === bar && event.target?.closest?.('button'))) return;
      if (!lastLayout) reflow();
      const viewport = getViewport();
      const rect = preferredRect ?? getDefaultRect(viewport, getFloatingBounds(viewport));
      target.setPointerCapture?.(event.pointerId);
      gesture = {
        target,
        edges,
        pointerId: event.pointerId,
        start: { x: event.clientX, y: event.clientY },
        rect: lastLayout,
        initialRect: rect,
        previousRect: preferredRect,
        moved: false,
        changed: false,
      };
    };
    const onUp = (event) => {
      if (!gesture || event.pointerId !== gesture.pointerId) return;
      updateGesture(event);
      endGesture(true);
    };
    const onCancel = (event) => {
      if (event.pointerId === gesture?.pointerId) endGesture(false);
    };
    target.addEventListener('pointerdown', onDown);
    target.addEventListener('pointermove', updateGesture);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onCancel);
    target.addEventListener('lostpointercapture', onCancel);
    return () => {
      target.removeEventListener('pointerdown', onDown);
      target.removeEventListener('pointermove', updateGesture);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onCancel);
      target.removeEventListener('lostpointercapture', onCancel);
    };
  });

  function onPillClick(event) {
    if (event.detail > 0 && suppressPillClick) return;
    setCollapsed(false);
  }
  pill.addEventListener('click', onPillClick);

  function applyExternalState(rawState) {
    if (gesture) {
      hasDeferredExternalState = true;
      deferredExternalState = rawState;
      return;
    }
    const normalized = normalizeFloatingPanelState(rawState);
    const nextKey = normalized ? JSON.stringify(normalized) : 'null';
    const prevExternalKey = lastExternalKey;
    if (nextKey === prevExternalKey) return;
    lastExternalKey = nextKey;
    if (!normalized && prevExternalKey === undefined) return;
    if (nextKey === lastSavedKey) return;
    preferredRect = normalized?.rect ?? null;
    collapsed = normalized?.collapsed ?? false;
    locked = normalized?.locked ?? false;
    lastSavedKey = normalized ? nextKey : null;
    try {
      if (normalized) {
        getStorage()?.setItem(FLOATING_PANEL_STORAGE_KEY, nextKey);
      } else {
        getStorage()?.removeItem?.(FLOATING_PANEL_STORAGE_KEY);
      }
    } catch {
      // Keep the window interactive when host storage is unavailable.
    }
    reflow(true);
  }

  return {
    reflow,
    setCollapsed,
    applyExternalState,
    toggleLocked() {
      endGesture(false);
      locked = !locked;
      persist({ locked });
      reflow();
    },
    reset() {
      endGesture(false);
      preferredRect = null;
      persist({ rect: null });
      reflow(true);
    },
    dispose() {
      for (const remove of unbind) remove();
      pill.removeEventListener('click', onPillClick);
      hasDeferredExternalState = false;
      deferredExternalState = undefined;
      endGesture(false);
    },
  };
}
