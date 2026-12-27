'use client';

/**
 * Add account, as one dialog: the account's name and who may use it, then the
 * sign-in or credential it needs. The connector page's Accounts list and an
 * agent's Connectors table open the same dialog, so adding an account never
 * leaves the page it started on.
 */

import { getProjectDetail, listConnections, type AdminConnector } from '@kortix/sdk';
import { contract, qk, useProjectAccountId } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { useUiViewer } from '../../providers/ui-provider';
import { emptyProjectSlot, useAddAccount } from '../../internal/hooks/connectors/use-add-account';
import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { isManagedConnectorProvider } from '../connectors/provider-label';
import { AddAccountFields } from './add-account-fields';
import { SetCredentialModal } from './connectors-view';
import { isKortixPayments } from './payment-cards';
import { connectorConnectionRows, newAccountLabelTaken, newAccountReady, type NewAccountDraft } from './view/connector-connections';

const EMPTY: NewAccountDraft = { label: '', audience: 'private', picked: { memberIds: [], groupIds: [] } };

export function AddAccountDialog({
  projectId,
  connector,
  displayName,
  open,
  onOpenChange,
  canManageConnections,
  onAdded,
  initial,
  returnUrl,
  onCredential,
}: {
  projectId: string;
  connector: AdminConnector;
  displayName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canManageConnections: boolean;
  /** The account exists (signed in, or waiting for its credential). */
  onAdded: () => void;
  /** Who may use it, preset: an agent's page picks that agent. Default: Everyone for a person who may share, else Only you. */
  initial?: Pick<NewAccountDraft, 'audience' | 'picked'>;
  /** Where a sign-in on the provider's page returns. Default: this page. */
  returnUrl?: string;
  /** Where credential entry opens. Omitted: this dialog's own. */
  onCredential?: (target: { connectionId: string; owner: 'project' | 'me' }) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tSharing = useTranslations('accessSharing');
  const accountId = useProjectAccountId(projectId);
  const viewerId = useUiViewer()?.id ?? null;
  const project = useQuery({ queryKey: qk.project.detail(projectId), queryFn: () => getProjectDetail(projectId), ...contract('config') });
  const projectName = project.data?.project?.name ?? '';
  const connections = useQuery({ queryKey: ['connections', projectId], queryFn: () => listConnections(projectId), staleTime: 30_000 });
  // The unlisted empty shared slot takes no name (as in the Accounts list).
  const allRows = connectorConnectionRows(connections.data?.connections, connector.slug);
  const slot = emptyProjectSlot(connector, allRows);
  const rows = slot ? allRows.filter((row) => row !== slot) : allRows;

  const [credential, setCredential] = useState<{ connectionId: string; owner: 'project' | 'me' } | null>(null);
  const addAccount = useAddAccount({
    projectId,
    connector,
    displayName,
    returnUrl,
    onAdded: () => {
      onOpenChange(false);
      onAdded();
    },
    onCredential: onCredential ?? setCredential,
  });
  // "Everyone in this workspace" for a person who may share, as model keys
  // default: a trigger runs only on a shared account. "Only you" otherwise. A
  // payment wallet starts on "Specific people, groups, or agents": the person
  // picks the agents that may pay with its card, so a card never reaches
  // everyone by default.
  const payments = isKortixPayments(connector.slug);
  const fresh = (): NewAccountDraft => ({
    ...EMPTY,
    ...(initial ?? { audience: !canManageConnections ? 'private' : payments ? 'members' : 'project' }),
    label: addAccount.proposedLabel(),
  });
  const [draft, setDraft] = useState<NewAccountDraft>(fresh);
  const [labelEdited, setLabelEdited] = useState(false);
  // Opened again: start over. The proposed name follows the list until the user types one.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setDraft(fresh());
      setLabelEdited(false);
    }
  }
  const proposed = addAccount.proposedLabel();
  if (open && !labelEdited && draft.label !== proposed) setDraft({ ...draft, label: proposed });

  const adding = addAccount.pending;
  const canSubmit = !adding && newAccountReady(draft, rows, { canManageConnections, accountId });
  const direct = !isManagedConnectorProvider(connector.provider);

  return (
    <>
      <Modal open={open} onOpenChange={(next) => (!next && !adding ? onOpenChange(false) : undefined)}>
        <ModalContent className="lg:max-w-md">
          <ModalHeader>
            <ModalTitle>{tSharing('addAccountTitle', { connector: displayName })}</ModalTitle>
            <ModalDescription>{tSharing('addAccountDescription')}</ModalDescription>
          </ModalHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!canSubmit) return;
              // The person who makes a wallet for some agents keeps it too: they add and change its card.
              const keepCreator = payments && draft.audience === 'members' && viewerId && !draft.picked.memberIds.includes(viewerId);
              addAccount.submit(keepCreator ? { ...draft, picked: { ...draft.picked, memberIds: [...draft.picked.memberIds, viewerId] } } : draft);
            }}
          >
            <ModalBody className="max-h-[60vh] space-y-4 overflow-y-auto">
              <AddAccountFields
                projectId={projectId}
                value={draft}
                onChange={(next) => {
                  if (next.label !== draft.label) setLabelEdited(true);
                  setDraft(next);
                }}
                labelTaken={newAccountLabelTaken(draft, rows)}
                canManageConnections={canManageConnections}
                accountId={accountId}
                everyoneLabel={projectName ? tSharing('everyone', { project: projectName }) : tSharing('visibilityEveryone')}
                // Kortix mints a platform account's credential: there is no next step.
                hint={connector.credentialSource === 'platform' ? undefined : tI18nComplete.raw('text99953938d987')}
                disabled={adding}
                autoFocus
              />
            </ModalBody>
            <ModalFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={adding}>
                {tI18nComplete.raw('text19766ed6ccb2')}
              </Button>
              <Button type="submit" disabled={!canSubmit}>
                {adding ? <Loading className="size-4 shrink-0" /> : null}
                {tI18nComplete.raw('text31fbef162594')}
              </Button>
            </ModalFooter>
          </form>
        </ModalContent>
      </Modal>
      {direct && !onCredential ? (
        <SetCredentialModal
          projectId={projectId}
          connector={credential ? connector : null}
          connectionId={credential?.connectionId ?? null}
          owner={credential?.owner ?? 'me'}
          open={credential !== null}
          onOpenChange={(next) => {
            if (!next) setCredential(null);
          }}
          onSaved={() => {
            setCredential(null);
            onAdded();
          }}
        />
      ) : null}
    </>
  );
}
