/**
 * The Model row's read-only tuning (flag `kortix_v2_ux` on). Temperature, Top-p
 * and provider options have no control there: the pi runtime does not apply
 * provider options, and sampling is left to the model. A value already set in
 * kortix.yaml still shows, once, with a Reset that clears it through the
 * editor's draft and the Save bar. Pure.
 */

import type { RuntimeAgentConfig } from '@kortix/sdk';

/** The sampling keys the Tuning row lists and its Reset clears, in kortix.yaml order. */
export const CLEARED_SAMPLING = ['temperature', 'top_p'] as const;
export type SamplingKey = (typeof CLEARED_SAMPLING)[number];

export interface ModelTuning {
  /** Each sampling value set, formatted to two places. Empty: no Tuning row. */
  sampling: Array<{ key: SamplingKey; value: string }>;
  /** Provider options are set (at least one key): the "not applied" line shows. */
  options: boolean;
}

export function modelTuning(oc: Pick<RuntimeAgentConfig, 'temperature' | 'top_p' | 'options'>): ModelTuning {
  const sampling = CLEARED_SAMPLING.flatMap((key) => {
    const value = oc[key];
    return typeof value === 'number' ? [{ key, value: value.toFixed(2) }] : [];
  });
  return { sampling, options: !!oc.options && Object.keys(oc.options).length > 0 };
}

/**
 * Thinking effort shows when the pinned model lists variants, when a variant
 * is already set, or when no model is pinned: the inherited default may take
 * one, and its variants are not known here.
 */
export function showThinkingEffort(variants: readonly string[], variant: string | undefined, pinned = true): boolean {
  return variants.length > 0 || !!variant || !pinned;
}

/** The draft setter the Model pane writes through (`editor.setOc`). */
type ClearKey = (key: SamplingKey | 'options', value: undefined) => void;

/** Tuning's Reset: clears Temperature and Top-p in the draft; the Save bar writes it. */
export function resetTuning(setOc: ClearKey): void {
  for (const key of CLEARED_SAMPLING) setOc(key, undefined);
}

/** The "not applied" line's Reset: clears provider options in the draft. */
export function resetOptions(setOc: ClearKey): void {
  setOc('options', undefined);
}

export type ModelPaneRow = 'model' | 'thinkingEffort' | 'stepLimit' | 'tuning' | 'optionsNotApplied';

/**
 * The rows the simple Model pane lists, in order. `pinOnly` (My Kortix) shows
 * the Model row alone, as it did before the flag.
 */
export function modelPaneRows({
  oc,
  variants,
  pinOnly,
  pinned = true,
}: {
  oc: Pick<RuntimeAgentConfig, 'temperature' | 'top_p' | 'options' | 'variant'>;
  variants: readonly string[];
  pinOnly: boolean;
  /** A model is pinned on the agent. Unpinned, Thinking effort stays (`showThinkingEffort`). */
  pinned?: boolean;
}): ModelPaneRow[] {
  if (pinOnly) return ['model'];
  const tuning = modelTuning(oc);
  const rows: ModelPaneRow[] = ['model'];
  if (showThinkingEffort(variants, oc.variant, pinned)) rows.push('thinkingEffort');
  rows.push('stepLimit');
  if (tuning.sampling.length > 0) rows.push('tuning');
  if (tuning.options) rows.push('optionsNotApplied');
  return rows;
}
