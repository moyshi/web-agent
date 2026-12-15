/**
 * Client-side helpers over the SDK's model list (`supportedModels()`,
 * served by GET /api/models). There is no hardcoded catalog: the list,
 * labels and effort levels are exactly what Claude Code's `/model` shows.
 */

import type { ModelInfo, EffortLevel } from "@anthropic-ai/claude-agent-sdk";

export type { ModelInfo, EffortLevel };

/** The SDK row that means "Claude Code's default model". */
export const DEFAULT_MODEL_VALUE = "default";

/**
 * The row for a stored model id: an exact `value` match, else the row whose
 * `resolvedModel` it is (e.g. a stored `claude-opus-5-5` → the `opus` row).
 */
export function findModel(models: ModelInfo[], value: string | undefined): ModelInfo | undefined {
  const id = value || DEFAULT_MODEL_VALUE;
  return (
    models.find((m) => m.value === id) ??
    models.find((m) => m.value !== DEFAULT_MODEL_VALUE && m.resolvedModel === id)
  );
}

/** The description custom rows carry (the Settings page / picker know them by it). */
export const CUSTOM_MODEL_DESCRIPTION = "Custom model (added in Settings)";

/**
 * The SDK's list + the user's custom model ids (Settings / "+ Add model")
 * that it does not already have (by `value` or `resolvedModel`), appended
 * in the order added. Custom rows have no effort control.
 */
export function withCustomModels(models: ModelInfo[], custom: string[]): ModelInfo[] {
  const known = new Set(models.flatMap((m) => [m.value, ...(m.resolvedModel ? [m.resolvedModel] : [])]));
  const extra: ModelInfo[] = [];
  for (const id of custom) {
    if (known.has(id)) continue;
    known.add(id);
    extra.push({ value: id, displayName: id, description: CUSTOM_MODEL_DESCRIPTION });
  }
  return [...models, ...extra];
}

/** Effort levels the model supports (empty = no effort control). */
export function effortLevelsFor(model: ModelInfo | undefined): EffortLevel[] {
  if (!model?.supportsEffort) return [];
  return model.supportedEffortLevels ?? [];
}

/** Keeps the effort only if the model supports it. */
export function effortForModel(model: ModelInfo | undefined, effort: EffortLevel | undefined): EffortLevel | undefined {
  return effort && effortLevelsFor(model).includes(effort) ? effort : undefined;
}

/** A picked model + effort. */
export interface ModelPick {
  /** A `supportedModels()` value; undefined = Claude Code's default. */
  model?: string;
  /** undefined = the model's default ("auto") effort. */
  effort?: EffortLevel;
}

/** Builds the pick for a menu row (+ optional chip). No chip = auto effort. */
export function pickFor(modelValue: string, effort?: EffortLevel): ModelPick {
  return {
    ...(modelValue !== DEFAULT_MODEL_VALUE ? { model: modelValue } : {}),
    ...(effort ? { effort } : {}),
  };
}

/** Button label: "Opus 5.5 · high", or just "Opus 5.5" on auto / no effort levels. */
export function pickLabel(models: ModelInfo[], pick: ModelPick): string {
  const row = findModel(models, pick.model);
  const name = row?.displayName ?? pick.model ?? DEFAULT_MODEL_VALUE;
  const effort = effortForModel(row, pick.effort);
  return effort ? `${name} · ${effort}` : name;
}

/** Keyboard cursor in the menu: a model row and a chip (-1 = the model name). */
export interface MenuCursor {
  row: number;
  chip: number;
}

/** Where the cursor starts when the menu opens: the selected model + its lit chip. */
export function initialCursor(models: ModelInfo[], pick: ModelPick): MenuCursor {
  const row = findModel(models, pick.model);
  const index = row ? models.indexOf(row) : 0;
  const effort = effortForModel(row, pick.effort);
  return { row: Math.max(0, index), chip: effort ? effortLevelsFor(row).indexOf(effort) : -1 };
}

/** ↑↓ move between models (landing on the name), ←→ between that model's chips. */
export function moveCursor(models: ModelInfo[], cursor: MenuCursor, key: string): MenuCursor {
  if (models.length === 0) return cursor;
  const levels = effortLevelsFor(models[cursor.row]).length;
  switch (key) {
    case "ArrowDown":
      return { row: Math.min(models.length - 1, cursor.row + 1), chip: -1 };
    case "ArrowUp":
      return { row: Math.max(0, cursor.row - 1), chip: -1 };
    case "ArrowRight":
      return { row: cursor.row, chip: Math.min(levels - 1, cursor.chip + 1) };
    case "ArrowLeft":
      return { row: cursor.row, chip: Math.max(-1, cursor.chip - 1) };
    default:
      return cursor;
  }
}

/** The pick Enter makes at the cursor: the model name = auto effort, a chip = that effort. */
export function pickAtCursor(models: ModelInfo[], cursor: MenuCursor): ModelPick | undefined {
  const row = models[cursor.row];
  if (!row) return undefined;
  const effort = cursor.chip >= 0 ? effortLevelsFor(row)[cursor.chip] : undefined;
  return pickFor(row.value, effort);
}
