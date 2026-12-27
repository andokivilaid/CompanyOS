/**
 * When the Schedules page polls its trigger list: only while a trigger is
 * active right now. A queued fire, a fire or attempt in the last
 * `TRIGGER_ACTIVE_WINDOW_MS`, or a fire due within that window polls every
 * `TRIGGER_POLL_MS`; a quiet list reads once more when its next fire
 * comes due. Pure: `trigger-poll.test.ts`.
 */
export const TRIGGER_POLL_MS = 10_000;
export const TRIGGER_ACTIVE_WINDOW_MS = 2 * 60_000;

export interface TriggerPollFields {
  enabled?: boolean;
  last_status?: string | null;
  last_fired_at?: string | null;
  last_attempt_at?: string | null;
  next_fire_at?: string | null;
}

function msFrom(iso: string | null | undefined, nowMs: number): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  return Number.isFinite(at) ? at - nowMs : null;
}

function isActive(trigger: TriggerPollFields, nowMs: number): boolean {
  if (trigger.last_status === 'queued') return true;
  for (const past of [trigger.last_fired_at, trigger.last_attempt_at]) {
    const delta = msFrom(past, nowMs);
    if (delta !== null && delta > -TRIGGER_ACTIVE_WINDOW_MS) return true;
  }
  const next = trigger.enabled === false ? null : msFrom(trigger.next_fire_at, nowMs);
  return next !== null && next > -TRIGGER_ACTIVE_WINDOW_MS && next < TRIGGER_ACTIVE_WINDOW_MS;
}

/** The longest single wait for a far-off fire; the read then sets the next one. */
export const TRIGGER_WAKE_MAX_MS = 30 * 60_000;

/**
 * The refetch interval for the trigger list: `TRIGGER_POLL_MS` while one is
 * active. A quiet list waits until the next enabled fire enters the active
 * window (at most `TRIGGER_WAKE_MAX_MS`), so an open page starts polling
 * when a run comes due. No upcoming fire: `false`.
 */
export function triggersPollInterval(triggers: readonly TriggerPollFields[] | undefined, nowMs: number): number | false {
  if (!triggers?.length) return false;
  if (triggers.some((trigger) => isActive(trigger, nowMs))) return TRIGGER_POLL_MS;
  let wake: number | null = null;
  for (const trigger of triggers) {
    const next = trigger.enabled === false ? null : msFrom(trigger.next_fire_at, nowMs);
    if (next === null || next < TRIGGER_ACTIVE_WINDOW_MS) continue;
    const until = next - TRIGGER_ACTIVE_WINDOW_MS;
    wake = wake === null ? until : Math.min(wake, until);
  }
  return wake === null ? false : Math.min(Math.max(wake, TRIGGER_POLL_MS), TRIGGER_WAKE_MAX_MS);
}
