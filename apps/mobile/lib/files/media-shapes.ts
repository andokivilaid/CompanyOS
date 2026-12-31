/**
 * The shapes (width over height) of pictures already seen, by file, kept across
 * launches: a chat opened again lays its gallery out right from the first
 * frame. Bounded; the oldest goes first.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

const STORAGE_KEY = 'files.media-shapes';
const MAX_SHAPES = 400;
const SAVE_AFTER_MS = 2000;

const shapes = new Map<string, number>();
let timer: ReturnType<typeof setTimeout> | undefined;

void Promise.resolve(AsyncStorage.getItem(STORAGE_KEY))
  .then((saved) => {
    for (const [key, ratio] of saved ? (JSON.parse(saved) as [string, number][]) : []) if (!shapes.has(key)) shapes.set(key, ratio);
  })
  .catch(() => {});

export const mediaShape = (key: string): number | undefined => shapes.get(key);

export function rememberMediaShape(key: string, ratio: number): void {
  if (shapes.get(key) === ratio) return;
  shapes.delete(key);
  shapes.set(key, ratio);
  if (shapes.size > MAX_SHAPES) shapes.delete(shapes.keys().next().value!);
  timer ??= setTimeout(() => {
    timer = undefined;
    void Promise.resolve(AsyncStorage.setItem(STORAGE_KEY, JSON.stringify([...shapes]))).catch(() => {});
  }, SAVE_AFTER_MS);
}
