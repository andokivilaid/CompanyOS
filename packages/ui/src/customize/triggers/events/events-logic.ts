/**
 * The Events view's rules, with no React in them: the URL it reads, the
 * filter it sends, the state filter it applies to the rows on screen, who
 * produced an event, and whether a subject is claimed. Pure, so each rule is
 * testable without rendering.
 */

import type { WorkspaceEvent } from '@kortix/sdk';
import type { WorkspaceEventsFilter } from '@kortix/sdk/react';
import { LOG_TRIGGER_GLOB_RE } from '@kortix/manifest-schema';

/** The state tabs, in order. Every tab but `all` is the server's `handled` filter. */
export const EVENT_STATE_FILTERS = ['all', 'failed', 'pending', 'ignored'] as const;
export type EventStateFilter = (typeof EVENT_STATE_FILTERS)[number];

/**
 * What the Events page (`/admin/events`) reads from the URL:
 * `?state=failed&types=lead.*&subject=…&event=<id>`. The types live in
 * `types`, not `type`: `?type=` was the Triggers page's kind filter, and an
 * old `?view=events` link carries both into the redirect.
 */
export interface EventsSearch {
  state: EventStateFilter;
  /** The type globs as typed, comma-separated. */
  type: string;
  subject: string;
  /** The open event. */
  event: string | null;
}

export function readEventsSearch(params: { get(name: string): string | null } | null | undefined): EventsSearch {
  const state = params?.get('state');
  return {
    state: (EVENT_STATE_FILTERS as readonly string[]).includes(state ?? '') ? (state as EventStateFilter) : 'all',
    type: params?.get('types') ?? '',
    subject: params?.get('subject') ?? '',
    event: params?.get('event') || null,
  };
}

/**
 * The URL after one change, as a query string without `?`. Empty values and
 * the defaults leave the URL; every key the view does not own stays.
 */
export function writeEventsSearch(current: string, next: Partial<EventsSearch>): string {
  const params = new URLSearchParams(current);
  for (const [field, value] of Object.entries(next)) {
    const key = field === 'type' ? 'types' : field;
    if (value === null || value === '' || (key === 'state' && value === 'all')) params.delete(key);
    else params.set(key, String(value));
  }
  return params.toString();
}

/**
 * The list filter the API reads: the type globs, the subject and the state.
 * A glob the API would refuse is left out rather than sent, so a half-typed
 * `lead.` never turns the list into an error.
 */
export function eventsFilter(search: Pick<EventsSearch, 'type' | 'subject'> & { state?: EventStateFilter }): WorkspaceEventsFilter {
  const types = search.type
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part && LOG_TRIGGER_GLOB_RE.test(part));
  const subject = search.subject.trim();
  const handled = search.state && search.state !== 'all' ? search.state : null;
  return { ...(types.length > 0 ? { types } : {}), ...(subject ? { subject } : {}), ...(handled ? { handled } : {}) };
}

/** The kind of thing that produced an event, read from its `source` (`person:<id>`, `app:<slug>`, `kortix`, …). */
export type EventProducerKind = 'you' | 'person' | 'session' | 'app' | 'connector' | 'kortix' | 'webhook' | 'schedule' | 'channel' | 'other';

export interface EventProducer {
  kind: EventProducerKind;
  /** The words the actor column shows; empty for `you` and `person`, whose words the view supplies. */
  label: string;
}

const CHANNELS = new Set(['slack', 'teams', 'telegram', 'discord', 'email', 'whatsapp']);

/** Who or what produced the event, for the actor column. */
export function eventProducer(event: Pick<WorkspaceEvent, 'source' | 'actor'>, viewerId: string | null | undefined): EventProducer {
  const [kind, ...rest] = event.source.split(':');
  const id = rest.join(':');
  if (event.source === 'kortix') return { kind: 'kortix', label: 'Kortix' };
  if (kind === 'person') return { kind: viewerId && id === viewerId ? 'you' : 'person', label: '' };
  if (kind === 'session') return { kind: 'session', label: id.slice(0, 8) };
  if (kind === 'app') return { kind: 'app', label: id };
  // A connector's own events (an App connector, `connector:<slug>`): the view names it by its catalog title.
  if (kind === 'connector') return { kind: 'connector', label: id };
  if (kind === 'webhook') return { kind: 'webhook', label: id || kind };
  if (kind === 'cron' || kind === 'schedule' || kind === 'trigger') return { kind: 'schedule', label: id || kind };
  if (CHANNELS.has(kind ?? '')) return { kind: 'channel', label: kind! };
  return { kind: 'other', label: event.source };
}

/** Who holds a subject: the newest `work.claimed` or `work.released` decides. `events` is newest first. */
export function claimOf(
  events: readonly Pick<WorkspaceEvent, 'type' | 'actor' | 'source' | 'time'>[],
): { claimed: false } | { claimed: true; source: string; actor: WorkspaceEvent['actor']; at: string } {
  const last = events.find((event) => event.type === 'work.claimed' || event.type === 'work.released');
  if (!last || last.type === 'work.released') return { claimed: false };
  return { claimed: true, source: last.source, actor: last.actor, at: last.time };
}

/** `data` as readable JSON for the detail: two-space indent, `{}` when empty. */
export function formatEventData(data: Record<string, unknown>): string {
  return JSON.stringify(data ?? {}, null, 2);
}

/** The events a trigger itself records: no catalog declares them, so the view names them. */
export type EmitterEventType = 'schedule.fired' | 'webhook.received' | 'trigger.fired_manually';
export const EMITTER_EVENT_TYPES: readonly EmitterEventType[] = ['schedule.fired', 'webhook.received', 'trigger.fired_manually'];

/**
 * The name a row leads with: the title its source declares (`GET …/events/catalog`),
 * an emitter's (`emitter`), or null, and the row shows the type alone.
 */
export function eventTitle(
  type: string,
  declared: { title: string } | null | undefined,
  emitter: (type: EmitterEventType) => string,
): string | null {
  if ((EMITTER_EVENT_TYPES as readonly string[]).includes(type)) return emitter(type as EmitterEventType);
  const title = declared?.title?.trim();
  return title && title !== type ? title : null;
}

/**
 * The subject, unless it only repeats the producer: a trigger's own events carry
 * the trigger id as both source (`trigger:<id>`) and subject.
 */
export function shownSubject(event: Pick<WorkspaceEvent, 'source' | 'subject'>): string | null {
  if (!event.subject) return null;
  const id = event.source.split(':').slice(1).join(':');
  return id && id === event.subject ? null : event.subject;
}
