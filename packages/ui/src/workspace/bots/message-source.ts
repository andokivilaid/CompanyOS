import type { BotMessageOrigin } from '@kortix/sdk';

/**
 * Every source that can start an agent's message, and its color. The chat, the
 * icon and the words read this one list: a new source is one row here, one icon
 * (`message-origin.tsx`) and one word (`botPage.chat.origin`).
 * A brand's mark keeps its own colors; its row is the nearest hue.
 * No red: it reads as a failure, and a source says nothing of the outcome.
 */
export const SOURCE_TONE = {
  task: 'green',
  reminder: 'orange',
  schedule: 'purple',
  webhook: 'yellow',
  monitor: 'green',
  event: 'yellow',
  trigger: 'yellow',
  email: 'blue',
  phone: 'green',
  slack: 'purple',
  teams: 'purple',
  telegram: 'blue',
  discord: 'purple',
  imessage: 'green',
  channel: 'blue',
  changeRequest: 'purple',
} as const satisfies Record<string, 'blue' | 'green' | 'orange' | 'purple' | 'yellow'>;
export type MessageSource = keyof typeof SOURCE_TONE;
export type SourceTone = (typeof SOURCE_TONE)[MessageSource];

const TRIGGER_SOURCES: Readonly<Record<string, MessageSource>> = { cron: 'schedule', webhook: 'webhook', monitor: 'monitor', event: 'event', app: 'event', log: 'event', change_request: 'changeRequest' };
const CHANNEL_SOURCES: ReadonlySet<string> = new Set<MessageSource>(['email', 'phone', 'slack', 'teams', 'telegram', 'discord', 'imessage']);

/** The source of an origin. A type or a channel this build does not know reads as a plain trigger or channel. Null: the chat names no source. Pure. */
export function messageSource(origin: Pick<BotMessageOrigin, 'kind' | 'id' | 'trigger_type'>): MessageSource | null {
  switch (origin.kind) {
    case 'task':
    case 'reminder':
      return origin.kind;
    case 'trigger':
      return (Object.hasOwn(TRIGGER_SOURCES, origin.trigger_type ?? '') && TRIGGER_SOURCES[origin.trigger_type!]) || 'trigger';
    case 'channel':
      return origin.id && CHANNEL_SOURCES.has(origin.id) ? (origin.id as MessageSource) : 'channel';
    case 'change_request':
      return 'changeRequest';
    // Suggestions show in the Tasks panel (`chatTimeline`), and a newer server may send a kind this build does not know.
    default:
      return null;
  }
}

/** A trigger's slug as a person reads it: `morning-report` is "Morning report". Pure. */
export function triggerWords(slug: string): string {
  const words = slug.replace(/[-_]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : slug;
}
