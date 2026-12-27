import { parseTriggerReaders, type TriggerReaders } from '@kortix/manifest-schema';
import { isTriggerCreatedSessionMetadata } from '../connectors/share';

export type TriggerReaderPrincipal = { kind: 'human'; member: boolean } | { kind: 'agent'; name: string } | { kind: 'none' };

/**
 * The reader policy stamped on a trigger-created session, or null: no policy, not
 * a trigger's session, or a stamp that does not parse (it grants nobody).
 */
export function triggerSessionReaders(metadata: unknown): TriggerReaders | null {
  if (!isTriggerCreatedSessionMetadata(metadata)) return null;
  if (!metadata || typeof metadata !== 'object' || !('trigger_session_readers' in metadata)) return null;
  const parsed = parseTriggerReaders(metadata.trigger_session_readers);
  return 'readers' in parsed ? parsed.readers : null;
}

/** Additive standing applies only on an audited read path, never a mutation or runtime proxy. */
export function triggerReaderStanding(
  session: { metadata: unknown; spaceKind: string | null; tombstoned: boolean },
  principal: TriggerReaderPrincipal,
): boolean {
  if (session.tombstoned || session.spaceKind === 'dm') return false;
  const readers = triggerSessionReaders(session.metadata);
  if (!readers) return false;
  return principal.kind === 'human'
    ? principal.member && readers.humans === 'members'
    : principal.kind === 'agent' && readers.agents.includes(principal.name);
}
