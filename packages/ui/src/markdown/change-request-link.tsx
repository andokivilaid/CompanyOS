'use client';

import {
  getArtifact,
  getChangeRequest,
  getChangeRequestDiffWithRevision,
  parseArtifactUrl,
  type ChangeRequest,
} from '@kortix/sdk';
import { normalizeChangeRequestRef } from '@kortix/shared/change-request-links';
import { GitPullRequestIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { type ReactElement, type ReactNode } from 'react';

import { changeRequestKeys } from '../internal/lib/change-request-keys';
import { ChangeRequestGlyph, useChangeRequestState } from '../internal/components/change-request-glyph';
import { useNearViewport } from '../hooks/use-near-viewport';
import { useLocale, useTranslations } from '../i18n';
import { relativeTime } from '../internal/lib/relative-time';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../primitives/hover-card';
import { KIND_GLYPH, artifactKindOf } from '../primitives/kind-glyphs';
import { InlineMeta } from '../primitives/inline-meta';
import { SkeletonText } from '../primitives/skeleton';
import { DiffStat } from '../primitives/status';
import { UiLink } from '../providers/ui-provider';
import { isArtifactLink } from './artifact-link';
import { WorkLinks, onKortix, parseSessionLink } from './session-link';

/**
 * Enrich a chat link to a change request without changing its destination or
 * click behavior, through `ArtifactLink`'s contract. Its glyph's
 * colour says its state. The card is the request itself: its title, number and
 * state, what the agent says it did, the artifact it shows and how much it changes.
 */
type ChangeRequestLinkProps = {
  href: string;
  raw: boolean;
  children: (label: ReactNode, lead: ReactNode | undefined) => ReactElement;
};

export const REVIEW_PATH =
  /^(?:\/(?:en|de|es|fr|it|ja|pt|sr|zh))?\/(?:workspaces|projects)\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/review\/?$/i;

/**
 * The change request a link opens: the session that opened it (`?cr=<id>`) or
 * its Review item (`/review?id=cr:<id>`), as `change-request-links` writes them.
 */
export function parseChangeRequestLink(href: string): { projectId: string; crId: string } | null {
  let url: URL;
  try {
    url = new URL(href, 'https://kortix.com');
  } catch {
    return null;
  }
  const session = parseSessionLink(href);
  const review = session ? null : REVIEW_PATH.exec(url.pathname);
  const projectId = session?.projectId ?? (review && onKortix(href, url) ? review[1]!.toLowerCase() : null);
  const ref = session ? url.searchParams.get('cr') : url.searchParams.get('id')?.match(/^cr:(.+)$/)?.[1];
  const crId = ref ? normalizeChangeRequestRef(ref) : null;
  return projectId && crId ? { projectId, crId } : null;
}

export function isChangeRequestLink(href: string): boolean {
  return parseChangeRequestLink(href) !== null;
}

export function ChangeRequestLink(props: ChangeRequestLinkProps) {
  return <WorkLinks>{(on) => (on ? <ResolvedChangeRequestLink {...props} /> : props.children(undefined, undefined))}</WorkLinks>;
}

function ResolvedChangeRequestLink({ href, raw, children }: ChangeRequestLinkProps) {
  const { projectId, crId } = parseChangeRequestLink(href)!;
  // The read waits until the link is near the screen. The glyph carries the ref.
  const [nearRef, near] = useNearViewport<Element>();
  const read = useQuery({
    queryKey: changeRequestKeys.detail(projectId, crId),
    queryFn: () => getChangeRequest(projectId, crId, { showErrors: false }),
    enabled: near,
    staleTime: 30_000,
    retry: false,
  });
  const cr = read.data?.change_request;
  // The address already says what it opens: the glyph does not wait for the read.
  const lead = (
    <span ref={nearRef} className="block size-full">
      {cr ? <ChangeRequestGlyph cr={cr} className="block size-full" /> : <GitPullRequestIcon className="text-muted-foreground block size-full" />}
    </span>
  );
  if (!cr) return children(undefined, read.isError ? undefined : lead);
  return (
    <HoverCard openDelay={300} closeDelay={100}>
      <HoverCardTrigger asChild>{children(raw ? `${cr.title} #${cr.number}` : undefined, lead)}</HoverCardTrigger>
      <HoverCardContent side="top" align="start" animated={false} className="w-80 max-w-[calc(100vw-2rem)] text-xs">
        <ChangeRequestCard projectId={projectId} cr={cr} />
      </HoverCardContent>
    </HoverCard>
  );
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function ChangeRequestCard({ projectId, cr }: { projectId: string; cr: ChangeRequest }) {
  const t = useTranslations('markdownChangeRequestLinks');
  const locale = useLocale();
  const state = useChangeRequestState(cr);
  const outcome = (cr.metadata?.outcome ?? {}) as Record<string, unknown>;
  const summary = text(outcome.summary) ?? text(cr.description);
  const at = cr.merged_at ?? cr.closed_at ?? cr.created_at;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex min-w-0 items-start gap-2">
        <ChangeRequestGlyph cr={cr} className="mt-0.5" />
        <div className="min-w-0">
          <p className="text-foreground text-sm font-medium text-pretty break-words">{cr.title}</p>
          <InlineMeta className="mt-0.5 tabular-nums">
            <span>#{cr.number}</span>
            <span>{state}</span>
            <time dateTime={at}>{relativeTime(at, locale, undefined, { style: 'long' })}</time>
          </InlineMeta>
          {summary ? <p className="text-muted-foreground mt-2 line-clamp-3 text-pretty break-words">{summary}</p> : null}
        </div>
      </div>
      <CardArtifact url={text(outcome.preview_url)} />
      <CardSize projectId={projectId} cr={cr} />
    </div>
  );
}

/** The artifact the agent shows for this change. A preview that is no artifact, or one the reader may not open, shows nothing. */
function CardArtifact({ url }: { url: string | null }) {
  const ref = url && isArtifactLink(url) ? parseArtifactUrl(url) : null;
  const read = useQuery({
    queryKey: ['artifact-link-project', ref?.projectId, ref?.artifactId],
    queryFn: () => getArtifact(ref!.projectId!, ref!.artifactId, { showErrors: false }),
    enabled: !!ref?.projectId,
    staleTime: 60_000,
    retry: false,
  });
  if (!url || !read.data) return null;
  const Glyph = KIND_GLYPH[artifactKindOf(read.data)];
  return (
    <UiLink href={url} className="text-foreground flex min-w-0 items-center gap-2 hover:underline">
      <Glyph className="size-4 shrink-0" />
      <span className="truncate">{read.data.title}</span>
    </UiLink>
  );
}

/** How much changed: the number of files and the lines. The files themselves are in the request. */
function CardSize({ projectId, cr }: { projectId: string; cr: ChangeRequest }) {
  const t = useTranslations('markdownChangeRequestLinks');
  // Read when the card opens, into the entry Review reads.
  const read = useQuery({
    queryKey: changeRequestKeys.diff(projectId, cr.cr_id),
    queryFn: () => getChangeRequestDiffWithRevision(projectId, cr.cr_id, { change_request: cr, showErrors: false }),
    staleTime: 30_000,
    retry: false,
  });
  const diff = read.data?.diff;
  if (read.isError || diff?.files_changed === 0) return null;
  return (
    <div className="border-border text-muted-foreground -mx-4 flex h-7 items-end justify-between border-t px-4 tabular-nums" aria-busy={!diff}>
      {diff ? (
        <>
          <span>{t('files', { count: diff.files_changed })}</span>
          <DiffStat additions={diff.additions} deletions={diff.deletions} />
        </>
      ) : (
        <>
          <SkeletonText className="text-xs" barClassName="w-10" />
          <SkeletonText className="text-xs" barClassName="w-14" />
        </>
      )}
    </div>
  );
}
