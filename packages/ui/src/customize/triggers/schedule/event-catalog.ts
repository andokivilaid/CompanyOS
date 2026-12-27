/**
 * The event catalog, indexed by type: every event type the workspace can
 * listen to, as its source declares it (`GET …/events/catalog`): Kortix's own,
 * each connected channel's (phone, Slack…) and each App connector's. The When
 * field offers them, labels them with their source's title, and the prompt's
 * variable chips read their declared data fields. Pure, so each rule is
 * testable without rendering.
 *
 * While the catalog loads (or on a server without it), Kortix's own static
 * list (`KORTIX_EVENT_CATALOG`) stands in.
 */

import {
  KORTIX_EVENT_CATALOG,
  type WorkspaceEventSource,
  type WorkspaceEventTypeSpec,
} from '@kortix/sdk';

import { globMatches } from './trigger-composer-logic';

export interface CatalogEntry {
  spec: WorkspaceEventTypeSpec;
  source: Pick<WorkspaceEventSource, 'kind' | 'connector' | 'title'>;
}

/** Event type → its declaration and its source. */
export type EventCatalogIndex = ReadonlyMap<string, CatalogEntry>;

/** Kortix's own static list, in the catalog's shape: what stands in while the catalog loads. */
export const FALLBACK_EVENT_SOURCES: readonly WorkspaceEventSource[] = [
  {
    kind: 'kortix',
    connector: null,
    title: 'Kortix',
    events: KORTIX_EVENT_CATALOG.map((entry) => ({
      type: entry.type,
      title: entry.type,
      description: entry.description,
      subject: '',
      data: {},
      recorded: entry.recorded,
    })),
  },
];

/** The catalog by type. The first source that declares a type wins; null or undefined: the static fallback. */
export function indexEventCatalog(sources: readonly WorkspaceEventSource[] | null | undefined): EventCatalogIndex {
  const index = new Map<string, CatalogEntry>();
  for (const source of sources ?? FALLBACK_EVENT_SOURCES) {
    for (const spec of source.events) {
      if (!index.has(spec.type)) {
        index.set(spec.type, { spec, source: { kind: source.kind, connector: source.connector, title: source.title } });
      }
    }
  }
  return index;
}

/** The fallback index, for callers that have no catalog at hand. */
export const FALLBACK_EVENT_CATALOG: EventCatalogIndex = indexEventCatalog(null);

/**
 * The data fields the picked types declare, by field: the chips a prompt
 * offers before any such event happened. A glob reads every declared type it
 * matches; the first declaration of a field wins.
 */
export function declaredDataFields(
  catalog: EventCatalogIndex,
  types: readonly string[],
): Record<string, { type: string; description: string }> {
  const fields: Record<string, { type: string; description: string }> = {};
  for (const [type, entry] of catalog) {
    if (!types.some((glob) => globMatches(glob, type))) continue;
    for (const [field, spec] of Object.entries(entry.spec.data ?? {})) fields[field] ??= spec;
  }
  return fields;
}
