'use client';

/**
 * Connected apps: the apps this person approved with "Sign in with Kortix" —
 * MCP clients such as Claude Code or Cursor, and accounts' own OAuth apps.
 * Per person, across all accounts, so it sits in the personal Tokens tab next
 * to the keys it is the counterpart of. The consent screen promises it: "You
 * can revoke access at any time in your account settings."
 *
 * Revoke deletes the consent (the app must ask again) and revokes every live
 * token the app holds for this person; they stop working on their next
 * request (`DELETE /v1/oauth/grants/:clientId`).
 */

import { useState } from 'react';

import { Badge } from '../../../primitives/badge';
import { Button } from '../../../primitives/button';
import { ConfirmDialog } from '../../../primitives/confirm-dialog';
import { EntityAvatar } from '../../../primitives/entity-avatar';
import { OpenAI } from '../../../internal/icons/open-ai';
import { SETTINGS_ROW_GROUP_CLASS, SettingsEmpty } from '../../../primitives/settings-row';
import { SettingsSubsectionHeader } from '../../../primitives/settings-subsection-header';
import { Skeleton, SkeletonText } from '../../../primitives/skeleton';
import { errorToast, successToast } from '../../../primitives/toast';
import { ErrorState } from '../../../primitives/error-state';
import { AccessRow } from '../../../access/access';
import { useTranslations } from '../../../i18n';
import { listOAuthGrants, revokeOAuthGrant, type OAuthGrant } from '@kortix/sdk';
import { PlugsConnectedIcon, ProhibitIcon } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

const CONNECTED_APPS_KEY = ['oauth-grants'];

/** A third-party logo tile: white in both themes, black mark, no border
 *  (the same rule as the Kortix logo tile). */
const OPENAI_TILE = 'bg-white text-black';

/** ChatGPT signs in through OpenAI: match on the app name or a redirect host. */
export function isOpenAiApp(grant: Pick<OAuthGrant, 'name' | 'redirect_hosts'>): boolean {
  const pattern = /(chatgpt|openai)/i;
  return pattern.test(grant.name) || grant.redirect_hosts.some((host) => pattern.test(host));
}

export interface ConnectedAppMetaCopy {
  lastActive: (time: string) => string;
  approved: (time: string) => string;
  relativeTime: (iso: string) => string;
}

/** The meta line under an app's name: where it signs in, and when it was last active. */
export function connectedAppMetaParts(grant: OAuthGrant, copy: ConnectedAppMetaCopy): string[] {
  const parts = [...grant.redirect_hosts];
  if (grant.last_active_at) parts.push(copy.lastActive(copy.relativeTime(grant.last_active_at)));
  else if (grant.granted_at) parts.push(copy.approved(copy.relativeTime(grant.granted_at)));
  return parts;
}

export function ConnectedApps({
  relativeTime,
  hideEmpty = false,
}: {
  relativeTime: (iso: string) => string;
  /** Draw nothing until an app is approved: a page whose first job is adding one. */
  hideEmpty?: boolean;
}) {
  const t = useTranslations('settings.connectedApps');
  const queryClient = useQueryClient();
  const [revokeTarget, setRevokeTarget] = useState<OAuthGrant | null>(null);

  const grantsQuery = useQuery({
    queryKey: CONNECTED_APPS_KEY,
    queryFn: listOAuthGrants,
    staleTime: 30_000,
  });

  const revokeMutation = useMutation({
    mutationFn: (grant: OAuthGrant) => revokeOAuthGrant(grant.client_id),
    onSuccess: () => {
      successToast(t('revoked'));
      queryClient.invalidateQueries({ queryKey: CONNECTED_APPS_KEY });
      setRevokeTarget(null);
    },
    onError: (err: Error) => errorToast(err.message || t('revokeFailed')),
  });

  const grants = grantsQuery.data ?? [];
  if (hideEmpty && (grantsQuery.isLoading || (grantsQuery.isSuccess && grants.length === 0))) return null;

  return (
    <section className="space-y-3">
      {/* A section of the pane, so a section heading: the pane's title is the page's. */}
      <SettingsSubsectionHeader title={t('title')} />
      {grantsQuery.isLoading ? (
        // One app row in the loaded card's shape: the app tile, a name and a meta line.
        <div className={SETTINGS_ROW_GROUP_CLASS} aria-hidden>
          <div className="flex items-center gap-3 px-4 py-3">
            <Skeleton className="size-8 shrink-0 rounded-lg py-0" />
            <div className="min-w-0 flex-1">
              <SkeletonText className="text-sm" barClassName="w-32" />
              <SkeletonText className="text-xs" barClassName="w-48" />
            </div>
          </div>
        </div>
      ) : grantsQuery.isError ? (
        <ErrorState
          size="sm"
          title={t('loadFailed')}
          description={grantsQuery.error instanceof Error ? grantsQuery.error.message : undefined}
          action={
            <Button variant="outline" onClick={() => grantsQuery.refetch()}>
              {t('retry')}
            </Button>
          }
        />
      ) : grants.length === 0 ? (
        <SettingsEmpty>{t('emptyTitle')}</SettingsEmpty>
      ) : (
        // The settings card, as the key list above it: it hangs 16px into the
        // gutter and each row pads 16px, so the app marks start on the section
        // title's left edge (the keyline).
        <ul className={SETTINGS_ROW_GROUP_CLASS}>
          {grants.map((grant) => (
            <AccessRow
              key={grant.client_id}
              className="rounded-none border-0 bg-transparent"
              leading={
                isOpenAiApp(grant) ? (
                  <span
                    className={`flex size-8 shrink-0 items-center justify-center rounded-lg ${OPENAI_TILE}`}
                  >
                    <OpenAI className="size-5" />
                  </span>
                ) : (
                  <EntityAvatar icon={PlugsConnectedIcon} label={grant.name} size="sm" />
                )
              }
              title={grant.name}
              badges={
                grant.self_registered ? (
                  <Badge variant="update">
                    {t('unverified')}
                  </Badge>
                ) : undefined
              }
              metaParts={connectedAppMetaParts(grant, {
                lastActive: (time) => t('lastActive', { time }),
                approved: (time) => t('approved', { time }),
                relativeTime,
              })}
              kebab={[
                {
                  label: t('revokeApp'),
                  icon: <ProhibitIcon className="size-3.5 shrink-0" />,
                  variant: 'destructive',
                  onSelect: () => setRevokeTarget(grant),
                },
              ]}
              kebabLabel={t('actionsFor', { name: grant.name })}
              pending={revokeMutation.isPending && revokeTarget?.client_id === grant.client_id}
            />
          ))}
        </ul>
      )}

      <ConfirmDialog
        open={!!revokeTarget}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(null);
        }}
        title={t('revokeTitle')}
        description={revokeTarget ? t('revokeDescription', { name: revokeTarget.name }) : ''}
        confirmLabel={t('revoke')}
        confirmVariant="destructive"
        isPending={revokeMutation.isPending}
        onConfirm={() => {
          if (revokeTarget) revokeMutation.mutate(revokeTarget);
        }}
      />
    </section>
  );
}
