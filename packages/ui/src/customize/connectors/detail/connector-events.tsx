'use client';

/**
 * The Events tab of a connector that declares the events it emits: an App
 * connector (its App's manifest) or a channel (phone, Slack…). Each row is one
 * event type as the event catalog lists it (`GET …/events/catalog`): its
 * title, its type, what it means, and "Create trigger", which opens New
 * trigger with that event picked. A trigger is how anything reacts to it.
 */

import type { AdminConnector, WorkspaceEventSource, WorkspaceEventTypeSpec } from '@kortix/sdk';
import { useWorkspaceEventCatalog } from '@kortix/sdk/react';
import { PlusIcon } from '@phosphor-icons/react';
import { useState } from 'react';

import { useTranslations } from '../../../i18n';
import { Button } from '../../../primitives/button';
import { Skeleton } from '../../../primitives/skeleton';
import { TriggerComposer } from '../../triggers/schedule/trigger-composer';
import { useTriggerControls } from '../../triggers/schedule/trigger-controls';

/** The catalog source this connector is: the one that names it, never Kortix's own. */
export function connectorEventSource(
  sources: readonly WorkspaceEventSource[] | undefined,
  connector: Pick<AdminConnector, 'slug'>,
): WorkspaceEventSource | null {
  return sources?.find((source) => source.kind !== 'kortix' && source.connector === connector.slug) ?? null;
}

/**
 * The App an App connector (`provider: app`) runs on: its slug, when the
 * server sends it (`app` on the connector). Null otherwise.
 */
export function connectorAppSlug(connector: AdminConnector): string | null {
  return connector.app?.trim() || null;
}

/** The events this connector declares, from the workspace's event catalog. */
export function useConnectorDeclaredEvents(projectId: string, connector: Pick<AdminConnector, 'slug'>) {
  const catalog = useWorkspaceEventCatalog(projectId);
  const source = connectorEventSource(catalog.data, connector);
  return { events: source?.events ?? [], isLoading: catalog.isLoading };
}

export function ConnectorEvents({
  projectId,
  events,
  isLoading,
}: {
  projectId: string;
  events: readonly WorkspaceEventTypeSpec[];
  isLoading: boolean;
}) {
  const t = useTranslations('connectorEvents');
  const controls = useTriggerControls(projectId);
  const [creating, setCreating] = useState<string | null>(null);

  if (isLoading) {
    return (
      <div className="space-y-1" aria-busy>
        <Skeleton className="h-14 rounded-lg" />
        <Skeleton className="h-14 rounded-lg" />
      </div>
    );
  }

  return (
    <section className="space-y-3">
      <p className="text-muted-foreground text-xs text-pretty">{t('intro')}</p>
      <ul className="bg-card border-border flex flex-col rounded-xl border p-1">
        {events.map((event) => (
          <li key={event.type} className="flex min-h-14 items-center gap-3 rounded-lg px-3 py-2">
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="text-foreground shrink-0 text-sm">{event.title}</span>
                <span className="text-muted-foreground min-w-0 truncate font-mono text-xs">{event.type}</span>
              </span>
              {event.description ? (
                <span className="text-muted-foreground text-xs text-pretty">{event.description}</span>
              ) : null}
            </span>
            {controls.canCreate ? (
              <Button
                variant="outline"
                className="shrink-0 gap-1.5"
                aria-label={t('createTriggerFor', { event: event.title })}
                onClick={() => setCreating(event.type)}
              >
                <PlusIcon className="size-3.5 shrink-0" />
                {t('createTrigger')}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {/* Keyed by the event: each "Create trigger" opens a fresh form on its own event. */}
      <TriggerComposer
        key={creating ?? 'none'}
        projectId={projectId}
        open={creating !== null}
        onOpenChange={(open) => {
          if (!open) setCreating(null);
        }}
        onCreated={() => setCreating(null)}
        initialEvent={creating}
      />
    </section>
  );
}
