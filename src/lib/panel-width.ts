/**
 * Side panel widths (Sessions left, Activity right): limits shared by the
 * panels' drag handle (client) and the prefs file validation (server).
 */

export interface PanelWidthLimits {
  min: number;
  max: number;
  default: number;
}

export const SESSIONS_PANEL_WIDTH: PanelWidthLimits = { min: 180, max: 520, default: 260 };
export const ACTIVITY_PANEL_WIDTH: PanelWidthLimits = { min: 300, max: 720, default: 380 };

/** A panel never squeezes the canvas below this while being dragged. */
export const CANVAS_MIN_WIDTH = 320;

/** Rounded and within the limits; not a finite number → the default. */
export function clampPanelWidth(width: number, limits: PanelWidthLimits): number {
  if (!Number.isFinite(width)) return limits.default;
  return Math.round(Math.min(limits.max, Math.max(limits.min, width)));
}
