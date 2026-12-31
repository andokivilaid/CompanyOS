import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

interface MotionState {
  /** "Reduce animation" in Settings. On: the app moves as if the phone asked for less motion. */
  reduceAnimation: boolean;
  setReduceAnimation: (reduceAnimation: boolean) => void;
}

/** A device preference, like the theme: it survives sign-out (lib/auth/sign-out-keys.ts). */
export const useMotionStore = create<MotionState>()(
  persist(
    (set) => ({
      reduceAnimation: false,
      setReduceAnimation: (reduceAnimation) => set({ reduceAnimation }),
    }),
    { name: 'kortix-motion', storage: createJSONStorage(() => AsyncStorage) },
  ),
);
