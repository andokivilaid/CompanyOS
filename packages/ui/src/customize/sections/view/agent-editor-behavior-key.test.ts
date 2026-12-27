import { describe, expect, test } from 'bun:test';

import { withBehaviorKey } from './agent-editor';

describe('withBehaviorKey', () => {
  test('clearing the last saved behavior key keeps an empty behavior, so the save clears it', () => {
    expect(withBehaviorKey({ behavior: { temperature: 0.4 } }, 'temperature', undefined, true)).toEqual({ behavior: {} });
  });

  test('adding then clearing a key on a block saved without behavior leaves no behavior, so the draft is clean', () => {
    const added = withBehaviorKey({}, 'steps', 5, false);
    expect(added).toEqual({ behavior: { steps: 5 } });
    expect(withBehaviorKey(added, 'steps', undefined, false)).toEqual({});
    expect(withBehaviorKey({}, 'variant', '' as never, false)).toEqual({});
  });

  test('setting and clearing one key leaves the others', () => {
    const set = withBehaviorKey({ behavior: { prompt: 'Hi' } }, 'temperature', 0.2, true);
    expect(set).toEqual({ behavior: { prompt: 'Hi', temperature: 0.2 } });
    expect(withBehaviorKey(set, 'temperature', undefined, true)).toEqual({ behavior: { prompt: 'Hi' } });
  });
});
