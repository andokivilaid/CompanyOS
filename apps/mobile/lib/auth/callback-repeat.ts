/**
 * iOS and Android can deliver the link that launched the app twice: once from
 * `getInitialURL` and once as a `url` event. An auth callback carries one-time
 * state, so handling the copy would tell a person who just signed in that the
 * link expired. A tap on the same link later is not a copy: it still answers.
 */
const REPEAT_MS = 5_000;

let last: { url: string; at: number } | null = null;

/** True when `url` is a second delivery of the callback handled moments ago. */
export function isRepeatedAuthCallback(url: string, now = Date.now()): boolean {
  if (last?.url === url && now - last.at < REPEAT_MS) return true;
  last = { url, at: now };
  return false;
}

/** The exchange of `url` ended: its copy may have waited behind a slow network. */
export function authCallbackSettled(url: string, now = Date.now()): void {
  if (last?.url === url) last.at = now;
}
