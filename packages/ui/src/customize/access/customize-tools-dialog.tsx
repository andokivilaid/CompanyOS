'use client';

/**
 * Customize…: one agent's own rules on one account, in the same editor as the
 * connector's Rules tab and the agent's Kortix page: Allow, Ask or Block, per
 * group and per tool. A tool on its default follows the workspace's rules.
 *
 * The rules live in the agent's own set for that account
 * (`<agent>-<account>`), made on the first save and then given to that
 * account. A preset another agent shares (Read access, Full access) is never
 * edited here.
 */

import { connectorRulesHeld, listConnectors } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Skeleton } from '../../primitives/skeleton';
import { ConnectorTools, type RulesDraftHost } from '../connectors/detail/connector-tools';
import { isAgentOwnStoredSet } from '../connectors/tools/policy-sets';
import { customSetName } from './access-level';
import type { ConnectionRow } from './use-agent-connections';

export interface CustomizeTarget {
  row: ConnectionRow;
  /** Its display name. */
  agentLabel: string;
  /** Give the set to the row's account once the rules are saved. */
  assign: (set: string) => Promise<unknown>;
}

export function CustomizeToolsDialog({
  projectId,
  target,
  canWrite,
  onOpenChange,
}: {
  projectId: string;
  target: CustomizeTarget | null;
  canWrite: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('agentConnections');
  const open = target !== null;
  const connectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
    enabled: open,
  });
  const connector = connectors.data?.connectors.find((c) => c.slug === target?.row.slug) ?? null;
  const [draft, setDraft] = useState<RulesDraftHost | null>(null);
  const [saving, setSaving] = useState(false);
  if (!target) return null;
  const { row } = target;
  // Its own set inline in its YAML block (`@<agent>`) opens read-only; else its picks on this account.
  const ownSet = row.policySet && isAgentOwnStoredSet(row.policySet, row.agent) ? row.policySet : customSetName(row.agent, row.label);
  // An account named after its connector is named once.
  const title =
    row.label === row.connectorName
      ? t('customizeTitleOne', { agent: target.agentLabel, connector: row.connectorName })
      : t('customizeTitle', { agent: target.agentLabel, account: row.label, connector: row.connectorName });

  return (
    <Modal open onOpenChange={(next) => (!saving ? onOpenChange(next) : undefined)}>
      <ModalContent className="lg:max-w-4xl">
        <ModalHeader>
          <ModalTitle className="text-pretty">{title}</ModalTitle>
          <ModalDescription>{t('customizeDescription')}</ModalDescription>
        </ModalHeader>
        <ModalBody className="max-h-[65vh] overflow-y-auto" data-testid="customize-rules">
          {connector ? (
            <ConnectorTools
              projectId={projectId}
              connector={connector}
              displayName={row.connectorName}
              canWrite={canWrite}
              onChanged={() => void connectors.refetch()}
              agent={{
                name: row.agent,
                label: target.agentLabel,
                // Its own set when it has one; a preset others share is never edited here.
                ruleSet: row.policySet === ownSet ? ownSet : null,
                ruleSets: row.ruleSets,
                outsideRole: null,
                roleLabel: null,
                ownSet,
                assign: target.assign,
              }}
              onDraft={setDraft}
            />
          ) : (
            <div className="space-y-2">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-12 rounded-lg" />
              ))}
            </div>
          )}
        </ModalBody>
        <ModalFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            {t('cancel')}
          </Button>
          <Button
            disabled={!draft || saving || !canWrite}
            onClick={async () => {
              if (!draft) return;
              setSaving(true);
              try {
                if (await draft.save()) onOpenChange(false);
              } catch (error) {
                // Sent as a suggestion (202): the rules editor said so. Any other failure: it showed the error.
                if (connectorRulesHeld(error)) onOpenChange(false);
              } finally {
                setSaving(false);
              }
            }}
          >
            {saving ? <Loading className="size-4 shrink-0" /> : null}
            {t('saveRules')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
