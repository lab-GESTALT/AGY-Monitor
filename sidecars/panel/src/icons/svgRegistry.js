/**
 * @fileoverview Pure vector SVG icon registry (16x16 grid).
 * Strictly zero emoji characters anywhere in the codebase.
 */

export const SVG_ICON_DEFS = Object.freeze({
  pulse: [
    { tag: 'path', attrs: { d: 'M1.5 8h2.5l2.2-5.5 3.6 11 2.2-5.5h2.5' } },
  ],
  bolt: [
    { tag: 'path', attrs: { d: 'M9.2 1.5L3.5 9h4.2l-.9 5.5L12.5 7H8.3l.9-5.5z' } },
  ],
  refresh: [
    { tag: 'path', attrs: { d: 'M13.5 8a5.5 5.5 0 1 1-1.4-3.7' } },
    { tag: 'path', attrs: { d: 'M13.5 2.2v2.6h-2.6' } },
  ],
  check: [
    { tag: 'path', attrs: { d: 'M3 8.5l3.2 3.2L13 4.8' } },
  ],
  warning: [
    { tag: 'path', attrs: { d: 'M8 2.2L1.8 13.2h12.4L8 2.2z' } },
    { tag: 'path', attrs: { d: 'M8 6.2v3.4' } },
    { tag: 'circle', attrs: { cx: '8', cy: '11.5', r: '0.6', fill: 'currentColor', stroke: 'none' } },
  ],
  'chevron-down': [
    { tag: 'path', attrs: { d: 'M4 6.2l4 4 4-4' } },
  ],
  'chevron-up': [
    { tag: 'path', attrs: { d: 'M4 9.8l4-4 4 4' } },
  ],
  'chevron-right': [
    { tag: 'path', attrs: { d: 'M6.2 4l4 4-4 4' } },
  ],
  'chevron-left': [
    { tag: 'path', attrs: { d: 'M9.8 4l-4 4 4 4' } },
  ],
  layers: [
    { tag: 'path', attrs: { d: 'M8 2L2 5.2 8 8.4l6-3.2L8 2z' } },
    { tag: 'path', attrs: { d: 'M2 8.2L8 11.4l6-3.2' } },
    { tag: 'path', attrs: { d: 'M2 11.2L8 14.4l6-3.2' } },
  ],
  'chart-bar': [
    { tag: 'path', attrs: { d: 'M2 13.5h12' } },
    { tag: 'path', attrs: { d: 'M4.5 13.5V7.5' } },
    { tag: 'path', attrs: { d: 'M8 13.5V2.5' } },
    { tag: 'path', attrs: { d: 'M11.5 13.5V5.2' } },
  ],
  table: [
    { tag: 'rect', attrs: { x: '2', y: '2.5', width: '12', height: '11', rx: '1.5' } },
    { tag: 'path', attrs: { d: 'M2 6.2h12' } },
    { tag: 'path', attrs: { d: 'M6.2 6.2v7.3' } },
  ],
  sliders: [
    { tag: 'path', attrs: { d: 'M2 3.5h2M7 3.5h7' } },
    { tag: 'path', attrs: { d: 'M2 8h7M12 8h2' } },
    { tag: 'path', attrs: { d: 'M2 12.5h3.3M8.3 12.5H14' } },
    { tag: 'circle', attrs: { cx: '5.5', cy: '3.5', r: '1.5' } },
    { tag: 'circle', attrs: { cx: '10.5', cy: '8', r: '1.5' } },
    { tag: 'circle', attrs: { cx: '6.8', cy: '12.5', r: '1.5' } },
  ],
  calendar: [
    { tag: 'rect', attrs: { x: '2.2', y: '3.2', width: '11.6', height: '10.6', rx: '1' } },
    { tag: 'path', attrs: { d: 'M5.2 1.8v2.4M10.8 1.8v2.4M2.2 6.5h11.6' } },
  ],
  clock: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '5.8' } },
    { tag: 'path', attrs: { d: 'M8 4.8v3.5l2.4 1.5' } },
  ],
  minus: [
    { tag: 'path', attrs: { d: 'M3.5 8h9' } },
  ],
  dot: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '5', fill: 'currentColor', stroke: 'none' } },
  ],
  'arrow-down': [
    { tag: 'path', attrs: { d: 'M8 2.8v10.4M4.2 9.4L8 13.2l3.8-3.8' } },
  ],
  dock: [
    { tag: 'rect', attrs: { x: '1.8', y: '2.5', width: '12.4', height: '11', rx: '1.5' } },
    { tag: 'path', attrs: { d: 'M1.8 6h12.4' } },
    { tag: 'path', attrs: { d: 'M9.2 4.25h3.2' } },
  ],
  close: [
    { tag: 'path', attrs: { d: 'M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6' } },
  ],
  copy: [
    { tag: 'rect', attrs: { x: '5.2', y: '5.2', width: '8.3', height: '8.3', rx: '1.3' } },
    { tag: 'path', attrs: { d: 'M3.5 10.8H2.8a1.3 1.3 0 0 1-1.3-1.3V3.3A1.3 1.3 0 0 1 2.8 2h6.2a1.3 1.3 0 0 1 1.3 1.3v.7' } },
  ],
  search: [
    { tag: 'circle', attrs: { cx: '7.2', cy: '7.2', r: '4.5' } },
    { tag: 'path', attrs: { d: 'M10.6 10.6L14 14' } },
  ],
  download: [
    { tag: 'path', attrs: { d: 'M8 2.4v7.6M5 7.2L8 10.2l3-3' } },
    { tag: 'path', attrs: { d: 'M2.6 11.4v1.4a1 1 0 0 0 1 1h8.8a1 1 0 0 0 1-1v-1.4' } },
  ],
  'more-vertical': [
    { tag: 'circle', attrs: { cx: '8', cy: '3.6', r: '1.15', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '1.15', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '8', cy: '12.4', r: '1.15', fill: 'currentColor', stroke: 'none' } },
  ],
  folder: [
    {
      tag: 'path',
      attrs: {
        d: 'M2.2 4.3a1.3 1.3 0 0 1 1.3-1.3h3l1.3 1.5h4.7a1.3 1.3 0 0 1 1.3 1.3v5.9a1.3 1.3 0 0 1-1.3 1.3H3.5a1.3 1.3 0 0 1-1.3-1.3V4.3z',
      },
    },
  ],
  lock: [
    { tag: 'rect', attrs: { x: '3', y: '7', width: '10', height: '7', rx: '1.5' } },
    { tag: 'path', attrs: { d: 'M5.2 7V5.1a2.8 2.8 0 0 1 5.6 0V7' } },
    { tag: 'circle', attrs: { cx: '8', cy: '10.5', r: '0.9', fill: 'currentColor', stroke: 'none' } },
  ],
  unlock: [
    { tag: 'rect', attrs: { x: '3', y: '7', width: '10', height: '7', rx: '1.5' } },
    { tag: 'path', attrs: { d: 'M5.2 7V5.1a2.8 2.8 0 0 1 5.3-1.2' } },
  ],
  dollar: [
    { tag: 'path', attrs: { d: 'M8 2v12' } },
    { tag: 'path', attrs: { d: 'M11 4.8c0-1.1-1.3-1.9-3-1.9s-3 .8-3 1.9c0 1.2 1.2 1.7 3 2.1s3 .9 3 2.2c0 1.2-1.3 2-3 2s-3-.8-3-2' } },
  ],
  'dot-matrix': [
    { tag: 'circle', attrs: { cx: '3.6', cy: '4', r: '1.35', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '8', cy: '4', r: '1.35', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '12.4', cy: '4', r: '1.35', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '3.6', cy: '8', r: '1.35', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '1.35', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '12.4', cy: '8', r: '1.35', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '3.6', cy: '12', r: '1.35', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '8', cy: '12', r: '1.35', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '12.4', cy: '12', r: '1.35', fill: 'currentColor', stroke: 'none' } },
  ],
  'trend-curve': [
    { tag: 'path', attrs: { d: 'M2 11.5C4.5 11.5 5 4.8 7.8 4.8s3 4.8 6.2 2.2' } },
  ],
  list: [
    { tag: 'path', attrs: { d: 'M2.5 4.2h11M2.5 8h11M2.5 11.8h11' } },
  ],
  shield: [
    { tag: 'path', attrs: { d: 'M8 2.2l5 2v3.7c0 3.3-2.1 5.4-5 6.3-2.9-.9-5-3-5-6.3V4.2l5-2z' } },
    { tag: 'path', attrs: { d: 'M5.8 8.2l1.5 1.5 3-3' } },
  ],
  info: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '6' } },
    { tag: 'path', attrs: { d: 'M8 7.4v3.4' } },
    { tag: 'circle', attrs: { cx: '8', cy: '5.1', r: '0.65', fill: 'currentColor', stroke: 'none' } },
  ],
});
