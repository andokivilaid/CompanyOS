'use client';

import { listConnectorMoves, moveConnector, type AdminConnector } from '@kortix/sdk';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { Button } from '../../../primitives/button';
import { ConfirmDialog } from '../../../primitives/confirm-dialog';
import Loading from '../../../primitives/loading';
import { errorToast, successToast } from '../../../primitives/toast';
import { startDiscoveredSignIn } from '../../sections/connector-oauth2-start';
import { useTranslations } from '../../../i18n';

import { ConnectorNoticeRow } from './connector-notice-view';

export const connectorMovesQueryKey = (projectId: string) =>
  ['connector-moves', projectId] as const;

/** The move of a Composio connector, or undefined. */
export function useConnectorMove(projectId: string, connector: AdminConnector) {
  const enabled = connector.provider === 'composio';
  const moves = useQuery({
    queryKey: connectorMovesQueryKey(projectId),
    queryFn: () => listConnectorMoves(projectId),
    enabled,
  });
  return enabled ? moves.data?.find((candidate) => candidate.slug === connector.slug) : undefined;
}

/**
 * A Composio connector whose app also has its own MCP server. The row offers
 * the switch as an option: the person signs in once, and the connector
 * switches when the sign-in completes (it keeps its slug). Composio stays a
 * supported way to connect, so without an MCP server there is no row.
 */
export function ConnectorMoveRow({
  projectId,
  connector,
  displayName,
  canWrite,
  onMoved,
}: {
  projectId: string;
  connector: AdminConnector;
  displayName: string;
  canWrite: boolean;
  onMoved: () => void;
}) {
  const t = useTranslations('connectorPages');
  const move = useConnectorMove(projectId, connector);
  const [confirming, setConfirming] = useState(false);
  const run = useMutation({
    mutationFn: async () => {
      const result = await moveConnector(projectId, connector.slug);
      if (result.status === 'moved') return 'moved' as const;
      // The same sign-in Install runs. The browser returns here, and the
      // connector has switched by then.
      const url = result.connection_id
        ? await startDiscoveredSignIn(projectId, result.connection_id, window.location.href)
        : null;
      if (!url) throw new Error(t('moveNoSignIn', { app: result.to?.name ?? displayName }));
      window.location.assign(url);
      return 'sign_in' as const;
    },
    onSuccess: (outcome) => {
      if (outcome !== 'moved') return;
      successToast(t('moveDone', { name: displayName }));
      onMoved();
    },
    onError: (error: Error) => errorToast(error.message),
  });
  // No MCP server of its own: nothing to offer.
  if (!move?.to) return null;
  const to = move.to;

  // The other accounts hold Composio logins, which the MCP server does not accept.
  const others = Math.max(0, move.accounts - 1);
  const start = () => (others > 0 ? setConfirming(true) : run.mutate());
  return (
    <>
      <ConnectorNoticeRow
        title={t('moveComposioTitle', { app: to.name })}
        detail={
          <p className="text-muted-foreground text-xs text-pretty">
            {t('moveComposioBody', { app: to.name, slug: connector.slug })}
          </p>
        }
      >
        {canWrite ? (
          <Button
            variant="secondary"
            className="gap-1.5"
            onClick={start}
            disabled={run.isPending}
          >
            {run.isPending ? <Loading className="size-4 shrink-0" /> : null}
            {move.signed_in ? t('moveFinishAction') : t('moveComposioAction')}
          </Button>
        ) : null}
      </ConnectorNoticeRow>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t('moveConfirmTitle', { app: to.name })}
        description={t('moveConfirmBody', { count: others, provider: 'Composio' })}
        confirmLabel={t('moveAction')}
        isPending={run.isPending}
        onConfirm={() => {
          setConfirming(false);
          run.mutate();
        }}
      />
    </>
  );
}
