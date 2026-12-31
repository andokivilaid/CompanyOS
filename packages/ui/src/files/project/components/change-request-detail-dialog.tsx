'use client';

import { useLocale, useTranslations } from '../../../i18n';
/**
 * A proposed change, and the two things you can do about it.
 *
 * This screen used to be a pull request: a `#number` in mono next to the title,
 * a branch badge reading `into main`, a "Files changed" sidebar with a
 * jump-to-file picker and scroll-spy, a "Total changes" row restating the
 * counts already in the sidebar header, an "Up to date" / "Ready to apply"
 * readiness chip next to an enabled Apply button, and every file's diff
 * expanded on mount. Nine pieces of chrome around one decision.
 *
 * The decision is: someone proposed a change; do you want it? So the screen is
 * the title, one quiet line of context, what they wrote, the files, and two
 * buttons. Branch names, SHAs and merge mechanics only appear when something
 * has actually gone wrong and the reader has to act on them.
 */

import { lazy, Suspense } from 'react';
import { Badge } from '../../../primitives/badge';

const UnifiedMarkdown = lazy(() =>
  import('../../../markdown').then((mod) => ({ default: mod.UnifiedMarkdown })),
);
// Lazy: Review is a layer above files, and most changes opened here are code.
const ChangeOutcome = lazy(() =>
  import('../../../workspace/review/change-outcome').then((mod) => ({ default: mod.ChangeOutcome })),
);
import { Button } from '../../../primitives/button';
import { ButtonGroup } from '../../../primitives/button-group';
import { Alert as BannerAlert, AlertTitle as BannerAlertTitle, AlertDescription as BannerAlertDescription, AlertMedia as BannerAlertMedia } from '../../../primitives/alert';
import Loading from '../../../primitives/loading';
import { Modal, ModalClose, ModalContent, ModalHeader, ModalTitle } from '../../../primitives/modal';
import { Skeleton } from '../../../primitives/skeleton';
import { errorToast, successToast } from '../../../primitives/toast';
import {
  ChangeList,
  ChangeSummary,
  DiffLayoutToggle,
  ExpandAllButton,
  diffViewportClass,
  entryFromCommitFile,
  fileCount,
  proposedChangeTimeline,
  splitUnifiedPatch,
  useChangeExpansion,
  type ChangeEntry,
  type DiffLayout,
} from '../../../changes';
import { EmptyState } from '../../../primitives/empty-state';
import { useProjectManifestHealth } from '../../../internal/lib/manifest-health';
import { agoLocale } from '../../../internal/lib/relative-time';
import { useProjectCans } from '../../../internal/lib/use-project-can';
import { REVIEW_CONTROL_ACTIONS, changeRequestControlsFrom, isSuggestionReviewStale } from '@kortix/sdk';
import { useFeatureFlag } from '@kortix/sdk/react';
import {
  ArrowCounterClockwiseIcon,
  CheckIcon,
  FileDashedIcon,
  SparkleIcon,
  WarningIcon,
  XIcon,
} from '@phosphor-icons/react';
import { formatDistanceToNowStrict } from 'date-fns';
import { useMemo, useState } from 'react';
import { useMergeFeedback, useUndoMerge } from '../merge-feedback';
import { RiskBadge } from './risk-badge';
import { changeRequestRisk, riskReasonLines } from '../risk-copy';
import {
  autoDismissedAfterDays,
} from '../undo-copy';
import type { ChangeRequestRecoveryBlocker, ManifestIssue } from '../change-request-recovery';
import { useProjectContext } from '../context';
import { uiRoutes } from '../../../lib/routes';
import { useUiRouter } from '../../../providers/ui-provider';
import { ChangeRequestStatusBadge } from './change-request-status-badge';
import { ChangeRequestOutcomeNote } from './change-request-outcome-note';
import { ChangeRequestRevertButton } from './change-request-revert-button';
import { canRevertChangeRequest } from '../../../internal/lib/change-request-outcome';
import { useChangeRequestRecovery } from '../hooks/use-change-request-recovery';
import {
  useChangeRequest,
  useChangeRequestDiff,
  useChangeRequestMergePreview,
  useCloseChangeRequest,
  useMergeChangeRequest,
  useReopenChangeRequest,
} from '../hooks/use-change-requests';

/**
 * Kept exported under its old name because `change-request-detail-dialog.test.tsx`
 * pins it. The rule itself now lives with the rest of the change vocabulary, so
 * the list component and this test cannot end up asserting different widths.
 */
export const diffRendererViewportClass = diffViewportClass;

interface ChangeRequestDetailDialogProps {
  crId: string | null;
  onClose: () => void;
  /** Opens another change request in this dialog: a superseded one's replacement. */
  onOpenChangeRequest?: (crId: string) => void;
}

export function ChangeRequestDetailDialog({ crId, onClose, onOpenChangeRequest }: ChangeRequestDetailDialogProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tChange = useTranslations('sessionUi.changeRequest');
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  const tUndo = useTranslations('hardcodedUi.reviewUndo');
  const locale = useLocale();
  const relative = (iso: string) => formatDistanceToNowStrict(new Date(iso), { addSuffix: true, locale: agoLocale(locale) });
  const router = useUiRouter();
  const open = crId !== null;
  const detailQuery = useChangeRequest(crId);
  const diffQuery = useChangeRequestDiff(crId);
  const previewQuery = useChangeRequestMergePreview(
    crId,
    detailQuery.data?.change_request.status === 'open',
  );

  const projectContext = useProjectContext();
  const projectId = projectContext?.projectId ?? '';
  const defaultBranch = projectContext?.defaultBranch ?? 'main';
  const manifestFile = useProjectManifestHealth(projectId)?.path ?? 'kortix.yaml';

  // Each decision shows only for a viewer who holds the leaves its route
  // asserts (KRTX-1720), the same mapping as the Review Center: Merge
  // merges (project.write + project.gitops.merge), Dismiss and Reopen close
  // and reopen (project.write). An unresolved probe offers none of them.
  const controls = changeRequestControlsFrom(useProjectCans(projectId, REVIEW_CONTROL_ACTIONS));
  const mergeMutation = useMergeChangeRequest();
  const closeMutation = useCloseChangeRequest();
  const reopenMutation = useReopenChangeRequest();
  // Review outcomes (flag `review_outcome`): what the change made comes first, its files wait behind Details.
  const outcomeOn = useFeatureFlag(projectId, 'review_outcome').enabled === true;
  const { startRecovery, startingCrId } = useChangeRequestRecovery();
  const [layout, setLayout] = useState<DiffLayout>('unified');
  const mergeFeedback = useMergeFeedback();
  const undo = useUndoMerge();

  const cr = detailQuery.data?.change_request;
  // This viewer's merge, or one the server still runs.
  const merging = mergeMutation.isPending || cr?.merging === true;
  const risk = cr && cr.status === 'open' ? changeRequestRisk(cr) : null;
  const undoTarget = cr ? { crId: cr.cr_id, number: cr.number, title: cr.title } : null;
  const autoDismissedDays = cr?.status === 'closed' ? autoDismissedAfterDays(cr) : null;
  const diff = diffQuery.data;
  const preview = previewQuery.data;

  // The API hands back one patch for the whole change plus a separate file
  // list; the rows need them zipped. Keyed by the `b/` path, which is what the
  // file list reports — see `splitUnifiedPatch`.
  const entries = useMemo<ChangeEntry[]>(() => {
    if (!diff) return [];
    const patches = splitUnifiedPatch(diff.patch ?? '');
    return diff.files.map((file) => entryFromCommitFile(file, patches.get(file.path)));
  }, [diff]);

  // The dialog is reused between change requests, so expansion must re-seed
  // when the subject changes — see `shouldReseedExpansion`.
  const { expanded, setRow, allExpanded, toggleAll } = useChangeExpansion(entries, crId ?? '');

  // A manifest-blocked apply comes back as 422 / MANIFEST_INVALID with the
  // failing issues in the body. Gate on `variables === crId` so a stale failure
  // from a previously-viewed change (the dialog is reused, not remounted) never
  // bleeds onto the current one.
  const mergeError = mergeMutation.error as
    (Error & { code?: string; data?: { issues?: ManifestIssue[]; conflicts?: string[] } }) | null;
  const isCurrentError = mergeMutation.variables === crId;
  const manifestIssues =
    mergeError?.code === 'MANIFEST_INVALID' && isCurrentError
      ? (mergeError.data?.issues ?? [])
      : null;
  const mergeErrorConflicts =
    mergeError?.code === 'MERGE_CONFLICT' && isCurrentError
      ? (mergeError.data?.conflicts ?? [])
      : null;
  // The suggestion is not the one the person reviewed (a write joined it, or the accept
  // named no revision): nothing merged, and the merge hook reads it and its diff again.
  // The sentence stays above the new diff until the next accept.
  const reviewStale = isCurrentError && isSuggestionReviewStale(mergeError);

  const previewHasConflicts = Boolean(
    cr?.status === 'open' && preview && !preview.is_up_to_date && !preview.can_merge,
  );
  // A preview read after the refusal is the newer answer: a resolved conflict stops blocking the merge.
  const conflictResolved = previewQuery.dataUpdatedAt > mergeMutation.submittedAt;
  const conflictPaths = previewHasConflicts ? (preview?.conflicts ?? []) : conflictResolved ? null : mergeErrorConflicts;
  const alreadyApplied = Boolean(cr?.status === 'open' && preview?.is_up_to_date);

  const recoveryBlocker: ChangeRequestRecoveryBlocker | null =
    manifestIssues !== null
      ? { kind: 'manifest_invalid', issues: manifestIssues, manifestFilename: manifestFile }
      : conflictPaths !== null
        ? {
            kind: 'merge_conflict',
            conflicts: conflictPaths,
            baseSha: preview?.base_sha,
            headSha: preview?.head_sha,
          }
        : null;
  const isStartingRecovery = startingCrId === crId;

  const handleApply = () => {
    if (!crId) return;
    mergeMutation.mutate(crId, {
      onSuccess: () =>
        successToast(cr ? tChange('mergedToast', { number: cr.number }) : tUndo('mergedToastUnnumbered'), {
          entity: cr ? { label: `#${cr.number} ${cr.title}` } : undefined,
          actions: undoTarget ? [undo.undoAction(undoTarget)] : undefined,
        }),
      // Recoverable blocks render in the dialog. Everything else is a toast in
      // plain words (`merge-failure.ts`).
      onError: (err) => {
        const code = (err as { code?: string })?.code;
        if (isSuggestionReviewStale(err)) return;
        if (code === 'MANIFEST_INVALID' || code === 'MERGE_CONFLICT' || !undoTarget) return;
        mergeFeedback.report(err, {
          target: undoTarget,
          handlers: { try_again: handleApply, dismiss: handleDismiss },
        });
      },
    });
  };

  const handleFixWithAgent = () => {
    if (!cr || !projectId || !recoveryBlocker || isStartingRecovery) return;
    void startRecovery(
      {
        crId: cr.cr_id,
        number: cr.number,
        title: cr.title,
        headRef: cr.head_ref,
        originSessionId: cr.origin_session_id,
        baseRef: cr.base_ref,
      },
      recoveryBlocker,
      onClose,
    );
  };

  const handleDismiss = () => {
    if (!crId) return;
    closeMutation.mutate(crId, {
      onSuccess: () => successToast(tI18nComplete.raw('text5280b011dd29')),
      onError: (err) => errorToast(err.message),
    });
  };

  const handleReopen = () => {
    if (!crId) return;
    reopenMutation.mutate(crId, {
      onSuccess: () => successToast(tI18nComplete.raw('text3df124e48264')),
      onError: (err) => errorToast(err.message),
    });
  };

  const blocked = recoveryBlocker !== null;
  // An open change offers Dismiss and the apply; a closed one offers Reopen;
  // a merged one, not yet reverted, offers Revert to a viewer who may merge.
  const hasDecision =
    cr?.status === 'open' ? controls.canClose || controls.canMerge : controls.canClose;
  const canRevert = cr ? canRevertChangeRequest(cr, controls.canMerge) : false;

  // What the person who proposed it wrote, unwrapped, at reading size — it
  // used to sit inside a card headed "Review changes", a label for the screen
  // the reader was already on.
  const message = cr?.description ? (
    <div className="text-foreground text-sm wrap-break-word [&_pre]:overflow-x-auto">
      <Suspense fallback={<p className="whitespace-pre-wrap">{cr.description}</p>}>
        <UnifiedMarkdown content={cr.description} trust="agent" />
      </Suspense>
    </div>
  ) : null;
  const filesLoading = (
    <div className="space-y-2">
      <Skeleton className="h-4 w-32" />
      <Skeleton className="h-64 w-full rounded-lg" />
    </div>
  );
  const fileList = (
    <section className="space-y-2">
      <div className="flex items-center gap-2">
        <ChangeSummary entries={entries} />
        <div className="ml-auto flex items-center gap-1.5">
          <ExpandAllButton allExpanded={allExpanded} onToggle={toggleAll} />
          <DiffLayoutToggle layout={layout} onChange={setLayout} />
        </div>
      </div>
      <ChangeList
        entries={entries}
        layout={layout}
        expanded={expanded}
        onRowOpenChange={setRow}
      />
    </section>
  );

  return (
    <Modal open={open} onOpenChange={(v) => !v && onClose()}>
      <ModalContent
        className="flex h-[94dvh] max-h-[94dvh] min-h-0 w-full flex-col gap-0 space-y-0 overflow-hidden p-0 lg:h-[90vh] lg:max-h-[90vh] lg:min-h-[90vh] lg:max-w-5xl"
        showCloseButton={false}
        // The session that proposed this change is where its reasoning lives.
        closeButtonChildren={
          <ButtonGroup>
            {cr?.origin_session_id && projectId ? (
              <Button
                variant="secondary"
                onClick={() => {
                  router.push(uiRoutes().session(projectId, cr.origin_session_id as string));
                  onClose();
                }}
              >
                {tI18nComplete.raw('textb205bb47f81a')}
              </Button>
            ) : null}
            <ModalClose asChild>
              <Button
                variant="secondary"
                size="icon"
                aria-label={tI18nComplete.raw('text7d9eb7acb13e')}
              >
                <XIcon className="size-4" />
              </Button>
            </ModalClose>
          </ButtonGroup>
        }
      >
        {/* ---------------------------------------------------------------
            Header: the title, then one line of context. The proposal number
            and the version it lands in live in that line as plain text —
            they were a mono chip and a branch badge, which gave two facts
            nobody acts on the visual weight of the title itself.
        --------------------------------------------------------------- */}
        <ModalHeader className="flex shrink-0 flex-col space-y-0 border-b px-5 py-4 pr-48">
          {!cr ? (
            <div className="space-y-2">
              <ModalTitle className="sr-only">{tI18nComplete.raw('text28b00af7cb71')}</ModalTitle>
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="h-3 w-1/3" />
            </div>
          ) : (
            <>
              <div className="flex min-w-0 items-start gap-2.5">
                <ModalTitle className="text-foreground min-w-0 flex-1 text-base leading-snug font-medium text-balance">
                  {cr.title || tI18nComplete.raw('text63cb7c2ea609')}
                </ModalTitle>
                <ChangeRequestStatusBadge cr={cr} onOpenChangeRequest={onOpenChangeRequest} />
              </div>
              {risk ? (
                <RiskBadge
                  className="mt-1.5"
                  risk={risk.level}
                  reason={riskReasonLines(risk, (key, values) => tRisk(key as never, values as never))[0]}
                />
              ) : null}
              <p className="text-muted-foreground mt-1 flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs">
                <span className="tabular-nums">#{cr.number}</span>
                <span className="text-muted-foreground" aria-hidden>
                  {tI18nComplete.raw('text3b9453dad42b')}
                </span>
                <span>{proposedChangeTimeline(cr, relative, tI18nComplete)}</span>
                {/* The destination is worth a line only when it is not the
                    one everything lands in — otherwise it is the same three
                    words on every change, telling the reader nothing. */}
                {cr.base_ref !== defaultBranch && (
                  <>
                    <span className="text-muted-foreground" aria-hidden>
                      {tI18nComplete.raw('text3b9453dad42b')}
                    </span>
                    <span className="truncate">
                      {tI18nComplete.raw('text6b847a0ed0b2')} {cr.base_ref}
                    </span>
                  </>
                )}
              </p>
            </>
          )}
        </ModalHeader>

        {/* ---------------------------------------------------------------
            Body
        --------------------------------------------------------------- */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div className="space-y-4 px-5 py-4">
            {/* Problems only. A proposal that can be applied says so by having
                an enabled Apply button — it does not also need a chip. */}
            {cr ? <ChangeRequestOutcomeNote cr={cr} /> : null}

            {manifestIssues !== null && (
              <BannerAlert variant="destructive" ><BannerAlertMedia><WarningIcon /></BannerAlertMedia><BannerAlertTitle>{tI18nComplete('text8e5d6f03865c', { value0: manifestFile })}</BannerAlertTitle><BannerAlertDescription>
                {manifestIssues.length > 0 ? (
                  <ul className="mt-1 space-y-1">
                    {dedupeIssues(manifestIssues).map(({ key, issue }) => (
                      <li key={key}>
                        {/* The coordinate is mono because it is a literal to
                            find in the file; the message is prose and was set
                            in mono alongside it, which read as machine output
                            rather than a sentence. */}
                        <code className="text-foreground font-mono text-xs break-all">
                          {issue.path}
                        </code>{' '}
                        {issue.message}
                        {issue.line
                          ? tI18nComplete('texta6b97728ff89', { value0: issue.line })
                          : ''}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span>{tI18nComplete.raw('textcc85fb556a48')}</span>
                )}
              </BannerAlertDescription></BannerAlert>
            )}

            {manifestIssues === null && conflictPaths !== null && conflictPaths.length > 0 && (
              <BannerAlert variant="warning" ><BannerAlertMedia><WarningIcon /></BannerAlertMedia><BannerAlertTitle>{tI18nComplete('text57bbed2817ff', {
                  value0: fileCount(conflictPaths.length),
                })}</BannerAlertTitle><BannerAlertDescription>
                <ul className="mt-1 space-y-0.5">
                  {conflictPaths.map((path) => (
                    <li key={path} className="font-mono text-xs break-all">
                      {path}
                    </li>
                  ))}
                </ul>
              </BannerAlertDescription></BannerAlert>
            )}

            {reviewStale && (
              <BannerAlert variant="warning">
                <BannerAlertDescription>{tChange('suggestionChanged')}</BannerAlertDescription>
              </BannerAlert>
            )}

            {alreadyApplied && (
              <BannerAlert variant="default" className="items-center"><BannerAlertMedia><CheckIcon /></BannerAlertMedia><BannerAlertDescription>
                {tI18nComplete.raw('text30b077fb0e07')} {cr?.base_ref}.
              </BannerAlertDescription></BannerAlert>
            )}

            {outcomeOn && diffQuery.isLoading ? (
              // The message waits with the files: what the change made goes above it.
              filesLoading
            ) : outcomeOn && diff && entries.length > 0 ? (
              <Suspense fallback={filesLoading}>
                <ChangeOutcome
                  key={crId}
                  projectId={projectId}
                  diff={diff}
                  message={message}
                  onShowDiff={(path) => setRow(path, true)}
                >
                  {fileList}
                </ChangeOutcome>
              </Suspense>
            ) : (
              <>
                {message}
                {diffQuery.isLoading ? (
                  filesLoading
                ) : entries.length > 0 ? (
                  fileList
                ) : (
                  // Upstream's wording for this state, kept: it names the two
                  // versions being compared, which a dashed box saying "nothing
                  // changed" did not.
                  <EmptyState
                    size="sm"
                    className="py-16"
                    icon={FileDashedIcon}
                    title={tI18nComplete.raw('text37d715d202ea')}
                    description={
                      cr
                        ? tI18nComplete('texta09346870b37', {
                            value0: cr.head_ref,
                            value1: cr.base_ref,
                          })
                        : undefined
                    }
                  />
                )}
              </>
            )}
          </div>
        </div>

        {/* ---------------------------------------------------------------
            Footer: the decision. One placement at every width — the old
            dialog put these in the header on desktop and in a sticky bar on
            mobile, so the same two buttons lived in two different places.
        --------------------------------------------------------------- */}
        {cr && cr.status === 'merged' && (
          // Mounted for every merged request: a refused revert's dialog stays
          // when the read after it hides the trigger (the footer goes with it).
          <ChangeRequestRevertButton
            cr={cr}
            canRevert={canRevert}
            renderTrigger={(trigger) => (
              <div
                className="border-border bg-sidebar/95 flex shrink-0 items-center gap-2 border-t px-5 py-3 backdrop-blur-sm"
                style={{ paddingBottom: 'calc(var(--spacing) * 3 + env(safe-area-inset-bottom))' }}
              >
                <div className="ml-auto">{trigger}</div>
              </div>
            )}
          />
        )}
        {cr && cr.status !== 'merged' && hasDecision && (
          <div
            className="border-border bg-sidebar/95 flex shrink-0 items-center gap-2 border-t px-5 py-3 backdrop-blur-sm"
            // The bottom pad is the py-3 step plus the device's home-indicator
            // inset, which is 0 everywhere but a phone or tablet sheet.
            style={{ paddingBottom: 'calc(var(--spacing) * 3 + env(safe-area-inset-bottom))' }}
          >
            {cr.status === 'open' ? (
              <>
                {controls.canClose ? (
                  <Button
                    variant="secondary"
                    onClick={handleDismiss}
                    disabled={closeMutation.isPending || merging}
                    className="active:scale-[0.96]"
                  >
                    {closeMutation.isPending ? <Loading className="size-4 shrink-0" /> : null}
                    {tI18nComplete.raw('text48845bff334a')}
                  </Button>
                ) : null}
                {/* When something blocks the apply, the primary button IS the
                    way out of it. A disabled "Merge" beside a banner
                    carrying its own button gave the reader a dead control and a
                    live one for the same problem. The way out stands in for
                    the apply, so it follows the merge leaves too. */}
                {!controls.canMerge ? null : blocked ? (
                  <Button
                    onClick={handleFixWithAgent}
                    disabled={isStartingRecovery}
                    className="ml-auto min-w-36 active:scale-[0.96]"
                  >
                    {isStartingRecovery ? (
                      <Loading className="size-4 shrink-0" />
                    ) : (
                      <SparkleIcon weight="fill" className="size-4" />
                    )}
                    {isStartingRecovery
                      ? tI18nComplete.raw('textbbe5fc3b9ef3')
                      : tI18nComplete.raw('textc8f9300b57bf')}
                  </Button>
                ) : (
                  <Button
                    onClick={handleApply}
                    disabled={merging || alreadyApplied}
                    className="ml-auto min-w-36 active:scale-[0.96]"
                  >
                    {merging ? (
                      <Loading className="size-4 shrink-0" />
                    ) : (
                      <CheckIcon className="size-4" />
                    )}
                    {merging
                      ? tChange('merging')
                      : tChange('merge')}
                  </Button>
                )}
              </>
            ) : (
              <>
              {autoDismissedDays != null ? (
                <span data-testid="auto-dismissed" className="text-muted-foreground truncate text-xs">
                  {tChange('autoDismissed', { days: autoDismissedDays })}
                </span>
              ) : null}
              <Button
                variant="outline"
                onClick={handleReopen}
                disabled={reopenMutation.isPending}
                className="ml-auto active:scale-[0.96]"
              >
                {reopenMutation.isPending ? (
                  <Loading className="size-4 shrink-0" />
                ) : (
                  <ArrowCounterClockwiseIcon className="size-4" />
                )}
                {tI18nComplete.raw('texta886d1dc4f12')}
              </Button>
              </>
            )}
          </div>
        )}
      </ModalContent>
      {undo.confirm}
    </Modal>
  );
}

/**
 * The validator repeats an issue per offending occurrence, so the same
 * `path:line:message` can arrive several times. React needs distinct keys and
 * the reader needs to see the repeat, so suffix duplicates rather than drop them.
 */
function dedupeIssues(issues: ManifestIssue[]): Array<{ key: string; issue: ManifestIssue }> {
  const seen = new Map<string, number>();
  return issues.map((issue) => {
    const base = `${issue.path}:${issue.line ?? ''}:${issue.message}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return { key: n ? `${base}#${n}` : base, issue };
  });
}
