/**
 * The composer's glow loads Skia on the first take only, then stays mounted
 * so a take's end still fades out. The first take turns the mounted glow on
 * one render after its mount, so it fades in.
 */
import { describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const seen: boolean[] = [];
mock.module('@/components/kortix/dictation-glow', () => {
  return {
    DictationGlow: ({ active }: { active: boolean }) => {
      seen.push(active);
      return React.createElement('glow', { active });
    },
  };
});

const { DictationGlow } = await import('./lazy-dictation-glow');
const props = { levels: { value: [] } as never, radius: 20, dark: false };

describe('lazy DictationGlow', () => {
  test('renders nothing before the first take, then stays mounted', async () => {
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = create(<DictationGlow {...props} active={false} />);
    });
    expect(tree.toJSON()).toBeNull();
    expect(seen).toEqual([]);

    await act(async () => tree.update(<DictationGlow {...props} active />));
    // Mounted inactive first, then turned on: the fade-in runs.
    expect(seen[0]).toBe(false);
    expect(seen.at(-1)).toBe(true);

    await act(async () => tree.update(<DictationGlow {...props} active={false} />));
    // Stays mounted after the take, inactive, so it fades out.
    expect(tree.toJSON()).not.toBeNull();
    expect(seen.at(-1)).toBe(false);
  });
});
