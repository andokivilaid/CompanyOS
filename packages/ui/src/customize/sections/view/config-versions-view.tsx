'use client';

/**
 * Settings › Versions (Config Volume Plan P5.1): every change to a config
 * served from its config volume, newest first. A person opens a version to
 * read who made it, why and the files it changed, and restores it, restores
 * one of its files, or reverts it. Each write is one new version: nothing in
 * the list is lost.
 *
 * A change that waits for a person (an agent's held change, or a person's
 * suggestion) is listed above. With `path_access` off each row links to
 * Review, as before. With it on (Drive-style Access Plan A6.3) the row opens
 * in place: who wrote it, what accepting it needs, its files and diff, and
 * Accept or Reject. Accept names the revision of the diff on screen (A6.9);
 * when a write joined it since, nothing is accepted, the diff reloads and one
 * line says so.
 *
 * A file's history (A6.4): a version's file opens the versions that changed
 * that one path, each with its author; restoring the file from one of them
 * saves one new version.
 *
 * The rail shows the row only while the workspace's `config_volume` flag is
 * on. A workspace that keeps its config in git answers 409
 * `config_volume_off`: a deep link here says so instead of a list.
 */

import {
  ApiError,
  configSuggestionRefusal,
  getWorkspaceFileHistory,
  heldConfigChangeOf,
  isSuggestionReviewStale,
  type ChangeRequest,
  type ConfigVersionDiffFile,
  type ConfigVersionEntry,
} from '@kortix/sdk';
import { useChangeRequests, useConfigVersion, useConfigVersions, useFeatureFlag } from '@kortix/sdk/react';
import { ArrowLeftIcon, CaretRightIcon, ClockCounterClockwiseIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import { ProjectFilesProvider } from '../../../files/project/context';
import { useCloseChangeRequest, useMergeChangeRequest } from '../../../files/project/hooks/use-change-requests';
import { ChangeFiles } from '../../../files/project/components/change-files';
import { SuggestionFactsLines } from '../../../files/project/components/suggestion-facts';

import { useLocale, useTranslations as useI18nTranslations } from '../../../i18n';
import { reviewHref } from '../../../internal/lib/capability-tab-routes';
import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { relativeTime } from '../../../internal/lib/relative-time';
import { useProjectCans } from '../../../internal/lib/use-project-can';
import { Badge } from '../../../primitives/badge';
import { Alert as BannerAlert, AlertTitle as BannerAlertTitle } from '../../../primitives/alert';
import { Button } from '../../../primitives/button';
import { ConfirmDialog } from '../../../primitives/confirm-dialog';
import { EmptyArt } from '../../../primitives/empty-art';
import { EmptyState } from '../../../primitives/empty-state';
import { ErrorState } from '../../../primitives/error-state';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../../primitives/modal';
import { SettingsRowGroup } from '../../../primitives/settings-row';
import { SettingsSubsectionHeader } from '../../../primitives/settings-subsection-header';
import { Skeleton } from '../../../primitives/skeleton';
import { errorToast, infoToast, successToast } from '../../../primitives/toast';
import { UiLink as Link } from '../../../providers/ui-provider';

/** The write leaf of the config versions routes; module level, because the list is part of the probe's query key. */
const VERSION_WRITE_ACTIONS = [PROJECT_ACTIONS.PROJECT_FILE_WRITE] as const;


const isVolumeOff = (error: unknown) => error instanceof ApiError && error.status === 409 && error.code === 'config_volume_off';
const firstLine = (text: string) => text.split('\n')[0] ?? '';

type Pending = { kind: 'restore' } | { kind: 'revert' } | { kind: 'file'; path: string };

export function ConfigVersionsView({ projectId }: { projectId: string }) {
  const t = useI18nTranslations('configVersions');
  const locale = useLocale();
  const versions = useConfigVersions(projectId, { limit: 20 });
  const held = useChangeRequests(projectId, 'open');
  const cans = useProjectCans(projectId, VERSION_WRITE_ACTIONS);
  const canWrite = cans[PROJECT_ACTIONS.PROJECT_FILE_WRITE]?.allowed === true;
  const inPlace = useFeatureFlag(projectId, 'path_access').enabled;
  const review = reviewHref(projectId);
  const [openId, setOpenId] = useState<string | null>(null);
  const [suggestionId, setSuggestionId] = useState<string | null>(null);
  // A6.4: the versions that changed this one config path; null lists every version.
  const [historyPath, setHistoryPath] = useState<string | null>(null);

  const pages = versions.data?.pages ?? [];
  const head = pages[0]?.head ?? null;
  const rows = useMemo(() => pages.flatMap((page) => page.versions), [pages]);
  const waiting = (held.data?.change_requests ?? []).filter((cr: ChangeRequest) => heldConfigChangeOf(cr) !== null);
  const suggestion = waiting.find((cr) => cr.cr_id === suggestionId) ?? null;

  if (versions.isLoading) {
    return (
      <section aria-busy className="space-y-3">
        <SettingsRowGroup>
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex min-h-14 items-center gap-3 px-4 py-2">
              <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                <Skeleton className={['h-3 w-64 py-0', 'h-3 w-80 py-0', 'h-3 w-48 py-0'][i]} />
                <Skeleton className="h-3 w-32 py-0" />
              </span>
            </div>
          ))}
        </SettingsRowGroup>
      </section>
    );
  }
  if (versions.isError) {
    if (isVolumeOff(versions.error)) {
      return (
        <EmptyState
          size="sm"
          className="py-16"
          media={<EmptyArt icon={ClockCounterClockwiseIcon} />}
          title={t('gitTitle')}
          description={t('gitDescription')}
        />
      );
    }
    return (
      <ErrorState
        size="sm"
        className="py-16"
        title={t('errorTitle')}
        description={t('errorDescription')}
        action={
          <Button variant="outline" onClick={() => versions.refetch()}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  }

  return (
    <div className="space-y-8" data-testid="config-versions">
      {waiting.length ? (
        <section className="space-y-3">
          <SettingsSubsectionHeader title={t('heldTitle')} description={t(inPlace ? 'suggestionsDescription' : 'heldDescription')} />
          <SettingsRowGroup>
            {waiting.map((cr) => !inPlace ? (
              <HeldRow key={cr.cr_id} changeRequest={cr} review={review} />
            ) : (
              <button
                key={cr.cr_id}
                type="button"
                onClick={() => setSuggestionId(cr.cr_id)}
                data-testid={`suggestion-${cr.number}`}
                className="hover:bg-hover focus-visible:ring-ring flex min-h-14 w-full items-center gap-3 px-4 py-2 text-left transition-colors duration-fast outline-none focus-visible:ring-2"
              >
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-foreground truncate text-sm">
                    {cr.title} <span className="text-muted-foreground tabular-nums">#{cr.number}</span>
                  </span>
                  <SuggestionFactsLines changeRequest={cr} />
                </span>
                <CaretRightIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
              </button>
            ))}
          </SettingsRowGroup>
        </section>
      ) : null}

      {historyPath ? (
        <FileHistory
          projectId={projectId}
          path={historyPath}
          head={head}
          onOpen={setOpenId}
          onBack={() => setHistoryPath(null)}
        />
      ) : (
      <section className="space-y-3">
        <SettingsSubsectionHeader title={t('historyTitle')} />
        <SettingsRowGroup>
          {rows.map((version) => (
            <VersionRow
              key={version.id}
              version={version}
              current={version.id === head}
              time={relativeTime(version.created_at, locale)}
              onOpen={() => setOpenId(version.id)}
            />
          ))}
        </SettingsRowGroup>
        {versions.hasNextPage ? (
          <Button
            variant="outline"
            onClick={() => versions.fetchNextPage()}
            disabled={versions.isFetchingNextPage}
            aria-busy={versions.isFetchingNextPage || undefined}
          >
            {t('showMore')}
          </Button>
        ) : null}
      </section>
      )}

      {openId ? (
        <VersionModal
          projectId={projectId}
          versionId={openId}
          current={openId === head}
          canWrite={canWrite}
          onClose={() => setOpenId(null)}
          // A6.4 file history is part of Drive-style access: with `path_access` off the dialog reads as on dev.
          onHistory={
            inPlace
              ? (path) => {
                  setOpenId(null);
                  setHistoryPath(path);
                }
              : undefined
          }
          versions={versions}
        />
      ) : null}
      {suggestion ? (
        <ProjectFilesProvider value={{ projectId, ref: '', defaultBranch: '' }}>
          <SuggestionModal
            changeRequest={suggestion}
            onClose={() => setSuggestionId(null)}
            onDecided={() => {
              setSuggestionId(null);
              void held.refetch();
              void versions.refetch();
            }}
          />
        </ProjectFilesProvider>
      ) : null}
    </div>
  );
}

/**
 * One suggestion: who wrote it, what accepting it needs, its files and diff,
 * then Reject or Accept. The accept names the revision of the diff on screen
 * (`useMergeChangeRequest`). A refusal stays in the dialog as one line: a
 * suggestion that changed since it opened reloads its diff and says so.
 */
function SuggestionModal({
  changeRequest,
  onClose,
  onDecided,
}: {
  changeRequest: ChangeRequest;
  onClose: () => void;
  onDecided: () => void;
}) {
  const t = useI18nTranslations('configVersions');
  const merge = useMergeChangeRequest();
  const close = useCloseChangeRequest();
  const [notice, setNotice] = useState<string | null>(null);
  const busy = merge.isPending || close.isPending;
  const refusal = (error: Error, fallback: string) => configSuggestionRefusal(error)?.message || error.message || fallback;

  const accept = () => {
    setNotice(null);
    merge.mutate(changeRequest.cr_id, {
      onSuccess: () => {
        successToast(t('acceptedToast'));
        onDecided();
      },
      onError: (error) => setNotice(isSuggestionReviewStale(error) ? t('suggestionChanged') : refusal(error, t('acceptFailed'))),
    });
  };
  const reject = () => {
    setNotice(null);
    close.mutate(changeRequest.cr_id, {
      onSuccess: () => {
        infoToast(t('rejectedToast'));
        onDecided();
      },
      onError: (error) => setNotice(refusal(error, t('rejectFailed'))),
    });
  };

  return (
    <Modal open onOpenChange={(open) => !open && !busy && onClose()}>
      <ModalContent className="flex max-h-[85vh] flex-col overflow-hidden lg:max-w-2xl" data-testid="suggestion-modal">
        <ModalHeader className="shrink-0">
          <ModalTitle>
            {changeRequest.title} <span className="text-muted-foreground tabular-nums">#{changeRequest.number}</span>
          </ModalTitle>
          <ModalDescription asChild>
            <div>
              <SuggestionFactsLines changeRequest={changeRequest} />
            </div>
          </ModalDescription>
        </ModalHeader>
        <ModalBody className="min-h-0 flex-1 space-y-4 overflow-y-auto">
          {notice ? (
            <BannerAlert variant="default" role="status" data-testid="suggestion-notice">
              <BannerAlertTitle>{notice}</BannerAlertTitle>
            </BannerAlert>
          ) : null}
          <ChangeFiles crId={changeRequest.cr_id} />
        </ModalBody>
        <ModalFooter>
          <Button variant="outline" onClick={reject} disabled={busy}>
            {t('rejectSuggestion')}
          </Button>
          <Button onClick={accept} disabled={busy}>
            {t('acceptSuggestion')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}

/** With `path_access` off, a held change reads as on dev: its agent and reason, and a link to Review. */
function HeldRow({ changeRequest: cr, review }: { changeRequest: ChangeRequest; review: string | null }) {
  const t = useI18nTranslations('configVersions');
  const held = heldConfigChangeOf(cr);
  if (!held) return null;
  return (
    <div className="flex min-h-14 items-center gap-3 px-4 py-2">
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-foreground truncate text-sm">
          {cr.title} <span className="text-muted-foreground tabular-nums">#{cr.number}</span>
        </span>
        <span className="text-muted-foreground text-xs text-pretty">
          {held.author.label ? `${held.author.label} · ` : ''}
          {held.detail || (held.reason === 'automerge' ? t('heldAutomerge') : held.reason)}
        </span>
      </span>
      {review ? (
        <Button variant="secondary" asChild>
          <Link href={`${review.split('?')[0]}?id=cr:${encodeURIComponent(cr.cr_id)}`}>{t('heldReview')}</Link>
        </Button>
      ) : null}
    </div>
  );
}

/** A6.4: the versions that changed one config path, newest first, each with its author. */
function FileHistory({
  projectId,
  path,
  head,
  onOpen,
  onBack,
}: {
  projectId: string;
  path: string;
  head: string | null;
  onOpen: (versionId: string) => void;
  onBack: () => void;
}) {
  const t = useI18nTranslations('configVersions');
  const locale = useLocale();
  const history = useQuery({
    queryKey: ['config-file-history', projectId, path],
    queryFn: () => getWorkspaceFileHistory(projectId, path, { limit: 50 }),
  });
  const commits = history.data?.commits ?? [];
  return (
    <section className="space-y-3" data-testid="config-file-history">
      <SettingsSubsectionHeader
        title={t('historyOf', { path })}
        action={
          <Button variant="outline" onClick={onBack}>
            <ArrowLeftIcon />
            {t('showAllVersions')}
          </Button>
        }
      />
      {history.isLoading ? (
        <SettingsRowGroup>
          <div className="flex min-h-14 items-center px-4 py-2">
            <Skeleton className="h-3 w-64 py-0" />
          </div>
        </SettingsRowGroup>
      ) : history.isError ? (
        <ErrorState
          size="sm"
          title={t('historyErrorTitle')}
          action={
            <Button variant="outline" onClick={() => history.refetch()}>
              {t('tryAgain')}
            </Button>
          }
        />
      ) : commits.length === 0 ? (
        <EmptyState size="sm" title={t('historyEmptyTitle')} description={t('historyEmptyDescription', { path })} />
      ) : (
        <SettingsRowGroup>
          {commits.map((commit) => (
            <VersionRow
              key={commit.hash}
              version={{ message: commit.subject, author: { label: commit.author_name } }}
              current={commit.hash === head}
              time={relativeTime(commit.authored_at, locale)}
              onOpen={() => onOpen(commit.hash)}
            />
          ))}
        </SettingsRowGroup>
      )}
    </section>
  );
}

function VersionRow({
  version,
  current,
  time,
  onOpen,
}: {
  version: Pick<ConfigVersionEntry, 'message'> & { author: Pick<ConfigVersionEntry['author'], 'label'> };
  current: boolean;
  time: string;
  onOpen: () => void;
}) {
  const t = useI18nTranslations('configVersions');
  return (
    <button
      type="button"
      onClick={onOpen}
      className="hover:bg-hover focus-visible:ring-ring flex min-h-14 w-full items-center gap-3 px-4 py-2 text-left transition-colors duration-fast outline-none focus-visible:ring-2"
    >
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        {firstLine(version.message) ? (
          <span className="text-foreground truncate text-sm">{firstLine(version.message)}</span>
        ) : (
          <span className="text-muted-foreground truncate text-sm">{t('noMessage')}</span>
        )}
        <span className="text-muted-foreground truncate text-xs">
          {version.author.label} · {time}
        </span>
      </span>
      {current ? <Badge variant="muted">{t('current')}</Badge> : null}
      <CaretRightIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
    </button>
  );
}

const versionDateFormatters = new Map<string, Intl.DateTimeFormat>();
function getVersionDateFormat(locale: string): Intl.DateTimeFormat {
  let formatter = versionDateFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
    versionDateFormatters.set(locale, formatter);
  }
  return formatter;
}

function VersionModal({
  projectId,
  versionId,
  current,
  canWrite,
  onClose,
  onHistory,
  versions,
}: {
  projectId: string;
  versionId: string;
  current: boolean;
  canWrite: boolean;
  onClose: () => void;
  /** Opens the versions that changed one file (A6.4). */
  onHistory?: (path: string) => void;
  versions: ReturnType<typeof useConfigVersions>;
}) {
  const t = useI18nTranslations('configVersions');
  const locale = useLocale();
  const detail = useConfigVersion(projectId, versionId);
  const [pending, setPending] = useState<Pending | null>(null);
  const busy = versions.restore.isPending || versions.revert.isPending;
  const version = detail.data?.version;

  const done = (result: { status: 'applied'; noop: boolean } | { status: 'held'; message?: string }, saved: string) => {
    setPending(null);
    if (result.status === 'held') {
      infoToast(t('heldToast'), result.message ? { description: result.message } : undefined);
    } else if (result.noop) {
      infoToast(t('noopToast'));
    } else {
      successToast(saved);
      onClose();
    }
  };
  const failed = (title: string) => (error: Error) => {
    setPending(null);
    errorToast(title, { description: error.message });
  };
  const confirm = () => {
    if (!pending) return;
    if (pending.kind === 'revert') {
      versions.revert.mutate({ versionId }, { onSuccess: (r) => done(r, t('revertedToast')), onError: failed(t('revertFailed')) });
    } else {
      const paths = pending.kind === 'file' ? [pending.path] : undefined;
      versions.restore.mutate(
        { version: versionId, ...(paths ? { paths } : {}) },
        { onSuccess: (r) => done(r, pending.kind === 'file' ? t('fileRestoredToast') : t('restoredToast')), onError: failed(t('restoreFailed')) },
      );
    }
  };

  const confirmCopy =
    pending?.kind === 'revert'
      ? { title: t('revertTitle'), description: t('revertDescription'), label: t('revertConfirm') }
      : pending?.kind === 'file'
        ? { title: t('restoreFileTitle'), description: t('restoreFileDescription', { path: pending.path }), label: t('restoreConfirm') }
        : { title: t('restoreTitle'), description: t('restoreDescription'), label: t('restoreConfirm') };

  return (
    <>
      <Modal open onOpenChange={(open) => !open && !busy && onClose()}>
        <ModalContent className="flex max-h-[85vh] flex-col overflow-hidden lg:max-w-2xl">
          <ModalHeader className="shrink-0">
            <ModalTitle>{version ? firstLine(version.message) || t('noMessage') : t('loadingTitle')}</ModalTitle>
            <ModalDescription>
              {version
                ? `${version.author.label} · ${getVersionDateFormat(locale).format(new Date(version.created_at))}`
                : null}
            </ModalDescription>
          </ModalHeader>
          <ModalBody className="min-h-0 flex-1 space-y-4 overflow-y-auto">
            {detail.isLoading ? (
              <div className="space-y-2">
                <Skeleton className="h-3 w-48 py-0" />
                <Skeleton className="h-24 w-full py-0" />
              </div>
            ) : detail.isError ? (
              <ErrorState
                size="sm"
                title={t('detailErrorTitle')}
                description={t('detailErrorDescription')}
                action={
                  <Button variant="outline" onClick={() => detail.refetch()}>
                    {t('tryAgain')}
                  </Button>
                }
              />
            ) : (
              <>
                <p className="text-muted-foreground text-xs">
                  {t('filesChanged', { count: detail.data?.diff.length ?? 0 })} · <span className="font-mono">{versionId}</span>
                </p>
                {(detail.data?.diff ?? []).map((file) => (
                  <DiffFile
                    key={file.path}
                    file={file}
                    canRestore={canWrite && !current && file.status !== 'removed'}
                    onRestore={() => setPending({ kind: 'file', path: file.path })}
                    onHistory={onHistory ? () => onHistory(file.path) : undefined}
                  />
                ))}
              </>
            )}
          </ModalBody>
          <ModalFooter>
            <Button variant="outline" onClick={onClose} disabled={busy}>
              {t('close')}
            </Button>
            {canWrite && version?.parent_id ? (
              <Button variant="secondary" onClick={() => setPending({ kind: 'revert' })} disabled={busy}>
                {t('revertVersion')}
              </Button>
            ) : null}
            {canWrite && version && !current ? (
              <Button onClick={() => setPending({ kind: 'restore' })} disabled={busy}>
                {t('restoreVersion')}
              </Button>
            ) : null}
          </ModalFooter>
        </ModalContent>
      </Modal>
      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setPending(null);
        }}
        title={confirmCopy.title}
        description={confirmCopy.description}
        confirmLabel={confirmCopy.label}
        onConfirm={confirm}
        isPending={busy}
      />
    </>
  );
}

function DiffFile({
  file,
  canRestore,
  onRestore,
  onHistory,
}: {
  file: ConfigVersionDiffFile;
  canRestore: boolean;
  onRestore: () => void;
  onHistory?: () => void;
}) {
  const t = useI18nTranslations('configVersions');
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-3">
        <span className="text-muted-foreground w-16 shrink-0 text-xs">{t(`status.${file.status}`)}</span>
        <span className="text-foreground min-w-0 flex-1 font-mono text-xs [overflow-wrap:anywhere]">{file.path}</span>
        {onHistory ? (
          <Button variant="ghost" className="shrink-0" onClick={onHistory} aria-label={t('historyOf', { path: file.path })}>
            {t('fileHistory')}
          </Button>
        ) : null}
        {canRestore ? (
          <Button variant="ghost" className="-mr-3.5 shrink-0" onClick={onRestore} aria-label={t('restoreFileNamed', { path: file.path })}>
            {t('restoreFile')}
          </Button>
        ) : null}
      </div>
      {file.patch !== null ? (
        <pre className="bg-muted text-foreground max-h-64 overflow-auto rounded-lg p-3 font-mono text-xs whitespace-pre">{file.patch}</pre>
      ) : (
        <p className="text-muted-foreground text-xs">{file.patch_omitted === 'binary' ? t('noPreviewBinary') : t('noPreviewLarge')}</p>
      )}
    </div>
  );
}
