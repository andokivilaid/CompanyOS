import AsyncStorage from '@react-native-async-storage/async-storage';
import { describe, expect, test } from 'bun:test';

import { useMotionStore } from './motion-store';

describe('motion store', () => {
  test('animations are on until the person turns them down', () => {
    expect(useMotionStore.getState().reduceAnimation).toBe(false);
  });

  test('the choice is saved', async () => {
    useMotionStore.getState().setReduceAnimation(true);
    const raw = await AsyncStorage.getItem('kortix-motion');
    expect(JSON.parse(raw!).state.reduceAnimation).toBe(true);
    useMotionStore.getState().setReduceAnimation(false);
  });
});
