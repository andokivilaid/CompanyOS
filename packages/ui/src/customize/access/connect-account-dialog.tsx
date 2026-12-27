'use client';

/**
 * Connect {app} for an agent: a new account of the app, given to the agent.
 * The dialog picks the agent's access (the workspace's rules, Read access or
 * Full access) and who else may use the account, then signs in. A sign-in on the
 * provider's page returns to the agent's page (`?grant=<slug>`), which gives
 * the new account to the agent at the level remembered here
 * (`rememberPendingAgentGrant`), never one from the URL.
 */

import { getProjectDetail, type AdminConnector } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { ArrowUpRightIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import { AudienceChoice } from '../../internal/components/audience-choice';
import { useTranslations } from '../../i18n';
import { useUiViewer } from '../../providers/ui-provider';
import { ConnectorLogo } from '../../internal/connector-logo/connector-logo';
import { installedConnectorLogoSource } from '../../internal/connector-logo/connector-logo-source';
import { useAddAccount } from '../../internal/hooks/connectors/use-add-account';
import { Button } from '../../primitives/button';
import { Label } from '../../primitives/label';
import Loading from '../../primitives/loading';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { isManagedConnectorProvider } from '../connectors/provider-label';
import type { AccessLevel } from './access-level';

type Preset = Exclude<AccessLevel, 'custom'> | 'base';
type Reach = 'agent' | 'everyone';

export function ConnectAccountDialog({
  projectId,
  connector,
  agentLabel,
  agentServiceAccountId,
  canShareWithEveryone,
  returnUrl,
  onLevel,
  onAdded,
  onCredential,
  onOpenChange,
}: {
  projectId: string;
  connector: AdminConnector | null;
  agentLabel: string;
  /** The agent's service account: an account "for this agent" is shared with it alone. */
  agentServiceAccountId: string | null;
  canShareWithEveryone: boolean;
  /** Where the provider's sign-in returns, with the level picked here. */
  returnUrl: (level: Preset) => string;
  /** The level picked here, each time it changes: the page remembers it for the return. */
  onLevel?: (level: Preset) => void;
  /** The account exists and needs nothing more: give it to the agent at `level`. */
  onAdded: (level: Preset) => void;
  /** It needs a credential typed in: the page opens credential entry. */
  onCredential: (target: { connectionId: string; owner: 'project' | 'me' }, level: Preset) => void;
  onOpenChange: (open: boolean) => void;
}) {
  if (!connector) return null;
  return (
    <Modal open onOpenChange={onOpenChange}>
      <ModalContent className="lg:max-w-md">
        <ConnectAccountBody
          projectId={projectId}
          connector={connector}
          agentLabel={agentLabel}
          agentServiceAccountId={agentServiceAccountId}
          canShareWithEveryone={canShareWithEveryone}
          returnUrl={returnUrl}
          onLevel={onLevel}
          onAdded={onAdded}
          onCredential={onCredential}
          onClose={() => onOpenChange(false)}
        />
      </ModalContent>
    </Modal>
  );
}

function ConnectAccountBody({
  projectId,
  connector,
  agentLabel,
  agentServiceAccountId,
  canShareWithEveryone,
  returnUrl,
  onLevel,
  onAdded,
  onCredential,
  onClose,
}: {
  projectId: string;
  connector: AdminConnector;
  agentLabel: string;
  agentServiceAccountId: string | null;
  canShareWithEveryone: boolean;
  returnUrl: (level: Preset) => string;
  onLevel?: (level: Preset) => void;
  onAdded: (level: Preset) => void;
  onCredential: (target: { connectionId: string; owner: 'project' | 'me' }, level: Preset) => void;
  onClose: () => void;
}) {
  const t = useTranslations('agentConnections');
  const tSets = useTranslations('connectorPolicySets');
  const tSharing = useTranslations('accessSharing');
  const name = connector.name ?? connector.slug;
  const project = useQuery({ queryKey: qk.project.detail(projectId), queryFn: () => getProjectDetail(projectId), ...contract('config') });
  const workspace = project.data?.project?.name ?? '';
  const viewerId = useUiViewer()?.id ?? null;
  const [level, setLevel] = useState<Preset>('read');
  useEffect(() => onLevel?.(level), [level, onLevel]);
  const [reach, setReach] = useState<Reach>(agentServiceAccountId ? 'agent' : 'everyone');
  const add = useAddAccount({
    projectId,
    connector,
    displayName: name,
    returnUrl: returnUrl(level),
    onAdded: () => {
      onClose();
      onAdded(level);
    },
    onCredential: (target) => {
      onClose();
      onCredential(target, level);
    },
  });
  const managed = isManagedConnectorProvider(connector.provider);
  // A managed app, and an MCP server that needs a credential, sign in on the
  // provider's page; one with no credential is ready at once (useAddAccount).
  const signsIn = managed || (connector.provider === 'mcp' && Boolean(connector.authSecret));

  return (
    <>
      <ModalHeader>
        <ModalTitle className="flex items-center gap-2">
          <ConnectorLogo source={installedConnectorLogoSource(connector)} size="xs" />
          {t('connectTitle', { connector: name })}
        </ModalTitle>
        <ModalDescription>{t('connectDescription', { agent: agentLabel })}</ModalDescription>
      </ModalHeader>
      <ModalBody className="space-y-5">
        <div className="space-y-1.5">
          <Label htmlFor="connect-level">{t('accessLabel', { agent: agentLabel })}</Label>
          <Select value={level} onValueChange={(v) => setLevel(v as Preset)}>
            <SelectTrigger id="connect-level" className="w-full" data-testid="connect-level">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="base">{tSets('baseRules')}</SelectItem>
              <SelectItem value="read">{t('readAccess')}</SelectItem>
              <SelectItem value="full">{t('fullAccess')}</SelectItem>
            </SelectContent>
          </Select>
          <p className="text-muted-foreground text-xs text-pretty">{t('accessHelp')}</p>
        </div>
        {agentServiceAccountId && canShareWithEveryone ? (
          <AudienceChoice<Reach>
            label={tSharing('whoCanUse')}
            value={reach}
            onChange={setReach}
            disabled={add.pending}
            options={[
              { value: 'agent', label: t('reachAgent', { agent: agentLabel }) },
              {
                value: 'everyone',
                label: workspace ? t('reachEveryone', { workspace }) : t('reachEveryoneShort'),
                description: tSharing('everyoneMeta'),
              },
            ]}
          />
        ) : null}
      </ModalBody>
      <ModalFooter>
        <Button variant="outline" onClick={onClose} disabled={add.pending}>
          {t('cancel')}
        </Button>
        <Button
          disabled={add.pending}
          data-testid="connect-continue"
          onClick={() =>
            add.submit({
              label: add.proposedLabel(),
              audience: reach === 'agent' && agentServiceAccountId ? 'members' : canShareWithEveryone ? 'project' : 'private',
              // "Only {agent} and you": the person who connects it may use it too.
              picked: {
                memberIds: reach === 'agent' && viewerId ? [viewerId] : [],
                groupIds: [],
                ...(reach === 'agent' && agentServiceAccountId ? { agentIds: [agentServiceAccountId] } : {}),
              },
            })
          }
        >
          {add.pending ? <Loading className="size-4 shrink-0" /> : null}
          {t('continueTo', { connector: name })}
          {signsIn ? <ArrowUpRightIcon className="size-3.5 shrink-0" /> : null}
        </Button>
      </ModalFooter>
    </>
  );
}
