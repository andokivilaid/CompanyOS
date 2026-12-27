'use client';

/**
 * The project's GitHub repository cannot be reached (KRTX-2955): the Kortix
 * GitHub App was uninstalled or suspended on the GitHub owner, or the
 * repository was removed from it. The API stores that on the project's git
 * connection (`status: 'error'`, `last_error_code: <reason>`), so every
 * surface reads it off the project detail it already loads, and offers the
 * one fix: reconnect GitHub.
 *
 * Three placements share these parts: the Git settings banner, the sidebar
 * footer alert (project-wide, `workspace/repository-disconnected.tsx`), and
 * the session page's start failure. They live here, below `customize/` and
 * `workspace/` in the README's layer table, so both import them downward.
 */

import {
  getProjectDetail,
  getProjectGitConnectionState,
  repositoryDisconnectedReason,
  type ProjectGitConnection,
  type RepositoryDisconnectedReason,
} from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { PlugsIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { adminPath } from '../../lib/routes';
import { Button } from '../../primitives/button';
import { Alert as BannerAlert, AlertTitle as BannerAlertTitle, AlertDescription as BannerAlertDescription, AlertActions as BannerAlertActions, AlertMedia as BannerAlertMedia } from '../../primitives/alert';
import Loading from '../../primitives/loading';
import { errorToast } from '../../primitives/toast';

export interface RepositoryDisconnect {
  reason: RepositoryDisconnectedReason;
  /** GitHub owner (org or user), e.g. `acme`. */
  owner: string;
  /** `owner/name`. */
  repository: string;
}

/** The disconnect a git connection records, or null when it is healthy. */
export function repositoryDisconnectOf(
  connection: Pick<ProjectGitConnection, 'status' | 'last_error_code' | 'repo_owner' | 'repo_name'> | null | undefined,
): RepositoryDisconnect | null {
  const reason = repositoryDisconnectedReason(connection);
  if (!reason || !connection) return null;
  const owner = connection.repo_owner ?? '';
  return { reason, owner, repository: connection.repo_name ? `${owner}/${connection.repo_name}` : owner };
}

/** Reads the project detail the shell already caches; no extra request. */
export function useProjectGitConnection(projectId: string | null | undefined): ProjectGitConnection | null {
  const { data } = useQuery({
    queryKey: qk.project.detail(projectId ?? ''),
    queryFn: () => getProjectDetail(projectId!),
    enabled: !!projectId,
    ...contract('config'),
  });
  return data?.git_connection ?? null;
}

export function useRepositoryDisconnect(projectId: string | null | undefined): RepositoryDisconnect | null {
  return repositoryDisconnectOf(useProjectGitConnection(projectId));
}

/**
 * Why a session start ended on a refused Git credential, naming the repository.
 * A repository Kortix hosts has no credential the person can fix. Null without
 * a repository to name: the caller keeps the API's own sentence.
 */
export function gitAccessFailureText(
  connection: Pick<ProjectGitConnection, 'managed' | 'repo_owner' | 'repo_name'> | null,
  t: ReturnType<typeof useTranslations<'repositoryDisconnected'>>,
): string | null {
  if (connection?.managed) return t('accessRefusedManaged');
  if (!connection?.repo_owner || !connection.repo_name) return null;
  return t('accessRefused', { repository: `${connection.repo_owner}/${connection.repo_name}` });
}

/** The cause and who fixes it, in the viewer's language. */
export function RepositoryDisconnectText({ disconnect }: { disconnect: RepositoryDisconnect }) {
  const t = useTranslations('repositoryDisconnected');
  return <>{t(`reasons.${disconnect.reason}`, { owner: disconnect.owner, repository: disconnect.repository })}</>;
}

/**
 * Opens the GitHub App install page for the project's account. The link is
 * minted on click (it carries a 30-minute install state), and a missing link
 * falls back to the project's Git settings.
 */
export function ReconnectGitHubButton({
  projectId,
  className,
  size = 'sm',
}: {
  projectId: string;
  className?: string;
  /** `md` (33px) in a page's banner; `sm` (29px) in the sidebar alert, beside its `sm` link. */
  size?: 'sm' | 'md';
}) {
  const t = useTranslations('repositoryDisconnected');
  const [pending, setPending] = useState(false);
  const reconnect = async () => {
    setPending(true);
    try {
      const state = await getProjectGitConnectionState(projectId);
      if (state.install_url) window.open(state.install_url, '_blank', 'noopener,noreferrer');
      else window.location.assign(adminPath(projectId, 'git'));
    } catch {
      errorToast(t('reconnectError'));
    } finally {
      setPending(false);
    }
  };
  return (
    <Button size={size === 'md' ? 'lg' : 'default'} className={className} disabled={pending} onClick={() => void reconnect()}>
      {pending ? <Loading className="size-3.5 shrink-0" /> : null}
      {t('reconnect')}
    </Button>
  );
}

/** The inline alert: Git settings and the session page. */
export function RepositoryDisconnectedBanner({
  projectId,
  disconnect,
  fallbackMessage,
}: {
  projectId: string;
  disconnect: RepositoryDisconnect | null;
  /** The API's own sentence, for a caller that has no git connection to read. */
  fallbackMessage?: string;
}) {
  const t = useTranslations('repositoryDisconnected');
  return (
    <BannerAlert variant="warning" ><BannerAlertMedia><PlugsIcon /></BannerAlertMedia><BannerAlertTitle>{t('title')}</BannerAlertTitle><BannerAlertDescription>
      {disconnect ? <RepositoryDisconnectText disconnect={disconnect} /> : fallbackMessage}
    </BannerAlertDescription><BannerAlertActions>{<ReconnectGitHubButton projectId={projectId} size="md" />}</BannerAlertActions></BannerAlert>
  );
}
