'use client';

import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { listReviewItems, listSessionAsks } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { GitPullRequestIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../../i18n';
import { useReviewNeedsYouCount } from '../../../internal/hooks/use-review-session-summary';
import { ProjectNavRow } from '../../../internal/layout/project-nav-row';
import { useCapabilityAccess } from '../../../internal/layout/project-settings-nav';
import { reviewHref } from '../../../internal/lib/capability-tab-routes';
import { cn } from '../../../lib/utils';
import { Button } from '../../../primitives/button';
import { CountBadge } from '../../../primitives/count-badge';
import Hint from '../../../primitives/hint';
import { StatusDot } from '../../../primitives/status';
import { UiLink as Link, useUiPathname } from '../../../providers/ui-provider';

/** Reads the Review page's first list before the click lands. */
function usePrefetchReview(projectId: string) {
  const queryClient = useQueryClient();
  return useCallback(() => {
    if (!projectId) return;
    void queryClient.prefetchInfiniteQuery({
      queryKey: qk.project.reviewItemPages(projectId, { segment: 'needs_you' }),
      queryFn: ({ pageParam }) => listReviewItems(projectId, { segment: 'needs_you', cursor: pageParam }),
      initialPageParam: undefined as string | undefined,
      staleTime: 5_000,
    });
    void queryClient.prefetchQuery({
      queryKey: qk.project.asks(projectId),
      queryFn: () => listSessionAsks(projectId),
      ...contract('volatile'),
    });
  }, [projectId, queryClient]);
}

/**
 * The Review row: this workspace's Review page (`reviewHref`,
 * `/workspaces/<id>/review`: change requests, agent questions, approvals)
 * with the count of what waits on the person (`useReviewNeedsYouCount`).
 * One row for both sidebars: the default nav rows (`ProjectNavItems`, first
 * row) and the Spaces list (`ProjectSpacesNav`, `chat` on). Nothing when the
 * host serves no Review page.
 */
export function ProjectReviewNavItem({
  projectId,
  itemClassName,
  bare = false,
}: {
  projectId: string;
  /** The rail's More menu: no count. */
  bare?: boolean;
  /** Added to the list item's classes (the Spaces list sets Review apart with spacing). */
  itemClassName?: string;
}) {
  const t = useTranslations('sidebar');
  const pathname = useUiPathname();
  const href = reviewHref(projectId);
  const needsYou = useReviewNeedsYouCount(projectId);
  const prefetchReview = usePrefetchReview(projectId);

  if (!href) return null;
  // The page or an item under it; a query (`?id=`) is not part of the match.
  const path = href.split('?')[0]!;
  const active = !!pathname && (pathname === path || pathname.startsWith(`${path}/`));
  return (
    <ProjectNavRow
      active={active}
      label={t('spaces.review')}
      href={href}
      prefetch
      onIntent={prefetchReview}
      itemClassName={itemClassName}
    >
      <GitPullRequestIcon />
      <span className="min-w-0 flex-1 truncate">{t('spaces.review')}</span>
      {!bare && needsYou > 0 ? <CountBadge count={needsYou} tone="waiting" /> : null}
    </ProjectNavRow>
  );
}

/**
 * Review in the sidebar's bottom icon bar, where the sidebar is the Agents and
 * has no Review row. A dot on the glyph while something waits on the viewer;
 * the tooltip says how much. For the people the row is for (`review` access).
 */
export function SidebarReviewButton({ projectId, onNavigate, onShowList }: {
  projectId: string;
  /** Called after the click (mobile closes the sheet). */
  onNavigate?: () => void;
  /** The Review page is open with its list covered: a click uncovers the list and goes nowhere. */
  onShowList?: () => void;
}) {
  const t = useTranslations('sidebar');
  const tNeeds = useTranslations('artifacts');
  const pathname = useUiPathname();
  const access = useCapabilityAccess(projectId);
  const needsYou = useReviewNeedsYouCount(projectId);
  const prefetchReview = usePrefetchReview(projectId);
  const href = reviewHref(projectId);
  if (!href || !access.settled || !access.tabs.includes('review')) return null;
  const path = href.split('?')[0]!;
  const current = !!pathname && (pathname === path || pathname.startsWith(`${path}/`));
  const name = t('spaces.review');
  const needs = needsYou > 0 ? tNeeds('reviewNeedYou', { count: needsYou }) : null;
  return (
    <Hint side="top" label={needs ? `${name} • ${needs}` : name}>
      <Button asChild variant="ghost" size="icon" className={cn('text-muted-foreground hover:text-foreground relative shrink-0', current && !onShowList && 'text-foreground')}>
        <Link
          href={href}
          prefetch
          aria-label={needs ? `${name}, ${needs}` : name}
          aria-current={current ? 'page' : undefined}
          onPointerEnter={prefetchReview}
          onFocus={prefetchReview}
          onClick={(event) => {
            if (!onShowList || event.metaKey || event.ctrlKey || event.shiftKey) return onNavigate?.();
            event.preventDefault();
            onShowList();
          }}
        >
          <GitPullRequestIcon />
          {needs ? <StatusDot tone="warning" className="ring-sidebar absolute end-1 top-1 size-2 ring-2" /> : null}
        </Link>
      </Button>
    </Hint>
  );
}
