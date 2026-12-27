'use client';

import type { ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { reviewHref } from '../../internal/lib/capability-tab-routes';
import { cn } from '../../lib/utils';
import { SidebarGroup } from '../../primitives/sidebar';
import { useSidebar } from '../../primitives/sidebar-context';
import { UiLink as Link, useUiPathname } from '../../providers/ui-provider';

/** The Review page itself is open. */
export function useOnReviewPage(projectId: string): boolean {
  const pathname = useUiPathname();
  const review = reviewHref(projectId)?.split('?')[0];
  return !!review && pathname === review;
}

/**
 * On the Review page the review list stands where the Agents do: a Review label
 * that leads back, the list's search and filter beside it, and the list below.
 * The page draws the tools and the rows into these two places. Every other page
 * shows `children`. Only this part of the sidebar follows the route.
 */
export function ReviewPageSidebar({ projectId, backHref, enabled, agents, children }: {
  projectId: string;
  backHref: string | null;
  enabled: boolean;
  /** The Agents stand over the list for now (`SidebarAgentsButton`). The list stays mounted: the page keeps its open review. */
  agents: boolean;
  children: ReactNode;
}) {
  const t = useTranslations('hardcodedUi.reviewPage');
  const { setPagePanel, setPageTools } = useSidebar();
  const onReview = useOnReviewPage(projectId);
  if (!enabled || !onReview) return children;
  return (
    <>
    <SidebarGroup className={cn('min-h-0 flex-1 flex-col py-0 pt-0.5', agents && 'hidden')}>
      <div className="relative flex min-h-8 shrink-0 items-center gap-1 pr-1 pb-1">
        {backHref ? (
          <Link
            href={backHref}
            prefetch
            title={t('back')}
            className="hover:bg-hover focus-visible:ring-ring flex h-8 items-center rounded-md px-2 text-sm font-medium outline-none focus-visible:ring-2"
          >
            {t('review')}
          </Link>
        ) : (
          <span className="ps-2 pe-1 text-sm font-medium">{t('review')}</span>
        )}
        <div ref={setPageTools} className="flex min-w-0 flex-1 items-center gap-1" />
      </div>
      <div ref={setPagePanel} className="-mx-2 flex min-h-0 flex-1 flex-col" />
    </SidebarGroup>
    {agents ? children : null}
    </>
  );
}
