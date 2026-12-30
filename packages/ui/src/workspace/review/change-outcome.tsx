'use client';

/**
 * A change request read by what it made (flag `review_outcome`), for the
 * dialog that opens over a page: the video, document, web page or image first,
 * then the agent's message, then the files behind Details, as on the Review
 * page. A change that is only code keeps its message and its open file list.
 */

import type { ChangeRequestDiffResponse } from '@kortix/sdk';
import { CaretDownIcon as CaretDown } from '@phosphor-icons/react';
import { useMemo, useState, type ReactNode } from 'react';
import { useTranslations } from '../../i18n';
import { cn } from '../../internal/lib/utils';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../primitives/disclosure';
import { ChangeOutputPreview } from './change-output-preview';
import { ChangeOutputs } from './change-outputs';
import { changeFilesRef } from './map';
import { leadsWithOutputs, opensAsItself, outputKind } from './output-shape';

const NO_RISK = new Map<string, string>();

export function ChangeOutcome({
  projectId,
  diff,
  message,
  onShowDiff,
  children,
}: {
  projectId: string;
  diff: ChangeRequestDiffResponse;
  /** What the agent wrote about the change. */
  message: ReactNode;
  /** Opens one file's diff in `children`. */
  onShowDiff: (path: string) => void;
  /** The file list with its diffs. */
  children: ReactNode;
}) {
  const t = useTranslations('hardcodedUi.reviewPage');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [previewAt, setPreviewAt] = useState<number | null>(null);
  // What the change leaves at its head: a deleted file has nothing to show.
  const live = useMemo(() => diff.files.filter((f) => f.status !== 'deleted'), [diff.files]);
  const outputs = useMemo(() => live.filter((f) => outputKind(f.path) !== 'code'), [live]);
  const previewable = useMemo(() => outputs.map((f) => f.path).filter(opensAsItself), [outputs]);
  const ref = changeFilesRef(diff, { headSha: '', headRef: diff.head_ref });

  if (!ref || !leadsWithOutputs(live.map((f) => f.path))) {
    return (
      <>
        {message}
        {children}
      </>
    );
  }

  const showDiff = (path: string) => {
    onShowDiff(path);
    setDetailsOpen(true);
  };
  return (
    <>
      <ChangeOutputPreview
        projectId={projectId}
        headRef={ref}
        paths={previewable}
        index={previewAt}
        onIndexChange={setPreviewAt}
        onClose={() => setPreviewAt(null)}
      />
      <ChangeOutputs
        files={outputs}
        readFirst={NO_RISK}
        projectId={projectId}
        headRef={ref}
        onPreview={(path) => setPreviewAt(previewable.indexOf(path))}
        onShowDiff={showDiff}
        diff={null}
        diffOpen={false}
        onDiffOpenChange={() => setDetailsOpen(true)}
      />
      {message}
      <Disclosure open={detailsOpen} onOpenChange={setDetailsOpen}>
        <DisclosureTrigger>
          <button
            type="button"
            data-testid="change-details"
            className="text-muted-foreground hover:text-foreground focus-visible:ring-ring duration-fast -mx-1 inline-flex min-h-8 items-center gap-1 rounded-sm px-1 text-sm transition-colors focus-visible:ring-2 focus-visible:outline-none"
          >
            {t('details')}
            <CaretDown aria-hidden className={cn('size-3.5', !detailsOpen && '-rotate-90')} />
          </button>
        </DisclosureTrigger>
        <DisclosureContent>
          <div className="pt-2">{children}</div>
        </DisclosureContent>
      </Disclosure>
    </>
  );
}
