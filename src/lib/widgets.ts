/**
 * widgets.ts — the desk-widget registry.
 *
 * Coordinates are pixel offsets from the centre of the hero stage. The personal
 * name sits dead centre; these six pieces ring around it at deliberately
 * uneven distances, sizes and angles (HANDOFF §4: scattered, never grid-aligned).
 * Adding a widget = one entry here plus one branch in WidgetHost.astro.
 */

export type DeskWidget = {
  id: 'clock' | 'tape' | 'note' | 'polaroid' | 'tag' | 'search';
  /** offset from the stage centre, px */
  x: number;
  y: number;
  /** degrees — never 0, the irregularity is the point */
  rotate: number;
  /** multiplier on the widget's natural size */
  size: number;
  z: number;
  label: string;
};

export const deskWidgets: DeskWidget[] = [
  { id: 'clock',    x: -478, y: -234, rotate: -8, size: 1.00, z: 3, label: '当前时间' },
  { id: 'search',   x:   22, y: -258, rotate:  4, size: 0.86, z: 4, label: '搜索' },
  { id: 'tape',     x:  458, y: -252, rotate:  7, size: 0.94, z: 3, label: '音乐播放' },
  { id: 'note',     x: -472, y:   92, rotate:  6, size: 0.92, z: 2, label: '待办清单' },
  { id: 'tag',      x: -248, y:  258, rotate: -5, size: 0.82, z: 2, label: '计划只读' },
  { id: 'polaroid', x:  278, y:  262, rotate: -6, size: 0.92, z: 2, label: '图库' },
];