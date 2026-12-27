/**
 * The master key (`API_KEY_SECRET`) during a rotation.
 *
 * Everything new is written and signed with the current key. A value or token
 * hash written before the rotation was made with the previous key, so the
 * places that READ stored material try the current key first and then
 * `API_KEY_SECRET_PREVIOUS`. Short-lived signed tokens (minutes) never accept
 * the previous key: accepting it would keep a retired key able to mint them.
 *
 * Rotation procedure: .agents/skills/compliance/references/key-management.md.
 */
import { config } from '../config';

/** The current key, then the previous one when a rotation set it. */
export function masterKeysForReading(): string[] {
  const current = config.API_KEY_SECRET;
  const previous = config.API_KEY_SECRET_PREVIOUS;
  if (!current) return [];
  return previous && previous !== current ? [current, previous] : [current];
}

/**
 * Run `open` with each readable key until one succeeds. The first error wins
 * when every key fails, so a value that is broken (not merely old) reports the
 * same error it did before rotations existed.
 */
export function openWithMasterKeys<T>(open: (key: string) => T): T {
  const keys = masterKeysForReading();
  if (keys.length === 0) throw new Error('API_KEY_SECRET not configured');
  let first: unknown;
  for (const key of keys) {
    try {
      return open(key);
    } catch (error) {
      first ??= error;
    }
  }
  throw first;
}
