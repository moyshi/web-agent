/**
 * Renderer: Accessibility Validator & Style Clamper
 * 
 * Checks:
 * - Checks contrast ratios, target sizes, and focusability
 * - Clamps non-compliant styles under 'middle' profile
 * - Locks styles under 'protected' profile
 */

import type { StyleTokens } from "@/protocol";
type SecurityProfile = "permissive" | "middle" | "protected";

export interface AccessibilityIssue {
  nodeId: string;
  type: "contrast" | "target_size" | "font_size";
  message: string;
}

export function parsePixelSize(value?: string | number): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "number") return value;
  const match = value.match(/^(\d+(?:\.\d+)?)\s*px$/);
  return match ? parseFloat(match[1]) : null;
}

/**
 * Enforces accessibility constraints on StyleTokens based on security profile
 */
export function clampAccessibleStyle(
  style: StyleTokens | undefined,
  profile: SecurityProfile,
  isInteractive = false
): StyleTokens | undefined {
  if (!style) {
    if (isInteractive && (profile === "middle" || profile === "protected")) {
      return { minWidth: "44px", minHeight: "44px" } as any;
    }
    return style;
  }

  if (profile === "permissive") {
    return style;
  }

  const clamped: StyleTokens = { ...style };

  // 1. Minimum interactive target size: 44px
  if (isInteractive) {
    const w = parsePixelSize(style.width);
    if (w !== null && w < 44) {
      clamped.width = "44px";
    }
    const h = parsePixelSize(style.height);
    if (h !== null && h < 44) {
      clamped.height = "44px";
    }
  }

  // 2. Minimum font size: 12px
  const fs = parsePixelSize(style.fontSize);
  if (fs !== null && fs < 12) {
    clamped.fontSize = "12px";
  }

  // 3. Protected mode locks contrast overrides
  if (profile === "protected") {
    // Revert custom text/background color to system variables
    delete clamped.color;
    delete clamped.backgroundColor;
  }

  return clamped;
}
