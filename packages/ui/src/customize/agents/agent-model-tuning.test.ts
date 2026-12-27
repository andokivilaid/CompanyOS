import { describe, expect, test } from 'bun:test';

import { modelPaneRows, modelTuning, resetOptions, resetTuning, showThinkingEffort } from './agent-model-tuning';

describe('showThinkingEffort', () => {
  test('only when the pinned model lists variants, or a variant is already set', () => {
    expect(showThinkingEffort([], undefined)).toBe(false);
    expect(showThinkingEffort(['low', 'high'], undefined)).toBe(true);
    expect(showThinkingEffort([], 'high')).toBe(true);
    expect(showThinkingEffort([], '')).toBe(false);
  });
  test('no model pinned: the inherited default may take an effort, so the row stays', () => {
    expect(showThinkingEffort([], undefined, false)).toBe(true);
    expect(modelPaneRows({ oc: {}, variants: [], pinOnly: false, pinned: false })).toEqual(['model', 'thinkingEffort', 'stepLimit']);
  });
});

describe('modelTuning: the read-only Tuning row', () => {
  test('nothing set: no row, no options line', () => {
    expect(modelTuning({})).toEqual({ sampling: [], options: false });
  });
  test('temperature and top-p are listed in kortix.yaml order, formatted to two places', () => {
    expect(modelTuning({ temperature: 0.7, top_p: 0.9 })).toEqual({
      sampling: [
        { key: 'temperature', value: '0.70' },
        { key: 'top_p', value: '0.90' },
      ],
      options: false,
    });
    expect(modelTuning({ top_p: 1 }).sampling).toEqual([{ key: 'top_p', value: '1.00' }]);
    // 0 is a value, not "unset".
    expect(modelTuning({ temperature: 0 }).sampling).toEqual([{ key: 'temperature', value: '0.00' }]);
  });
  test('provider options count as set only when they hold a key', () => {
    expect(modelTuning({ options: { reasoning: 'high' } }).options).toBe(true);
    expect(modelTuning({ options: {} }).options).toBe(false);
  });
});

describe('the Model pane resets: each clears its keys through the draft setter', () => {
  const recorder = () => {
    const calls: Array<[string, unknown]> = [];
    return { calls, setOc: (key: string, value: unknown) => void calls.push([key, value]) };
  };
  test('Tuning Reset clears temperature and top_p, nothing else', () => {
    const { calls, setOc } = recorder();
    resetTuning(setOc);
    expect(calls).toEqual([
      ['temperature', undefined],
      ['top_p', undefined],
    ]);
  });
  test('the options Reset clears options, nothing else', () => {
    const { calls, setOc } = recorder();
    resetOptions(setOc);
    expect(calls).toEqual([['options', undefined]]);
  });
});

describe('modelPaneRows: what the simple Model pane lists', () => {
  test('nothing set, no variants: Model and Step limit', () => {
    expect(modelPaneRows({ oc: {}, variants: [], pinOnly: false })).toEqual(['model', 'stepLimit']);
  });
  test('variants, sampling and options set: every row, in order', () => {
    expect(
      modelPaneRows({ oc: { temperature: 0.5, options: { a: 1 } }, variants: ['low'], pinOnly: false }),
    ).toEqual(['model', 'thinkingEffort', 'stepLimit', 'tuning', 'optionsNotApplied']);
  });
  test('a variant already set shows Thinking effort without listed variants', () => {
    expect(modelPaneRows({ oc: { variant: 'high' }, variants: [], pinOnly: false })).toContain('thinkingEffort');
  });
  test('pinOnly: the Model row alone, even with tuning and options set', () => {
    expect(
      modelPaneRows({ oc: { temperature: 0.5, top_p: 0.9, variant: 'high', options: { a: 1 } }, variants: ['low'], pinOnly: true }),
    ).toEqual(['model']);
  });
});
