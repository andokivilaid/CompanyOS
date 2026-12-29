'use client';

import { useFeatureFlag } from '@kortix/sdk/react';
import { ArrowRightIcon } from '@phosphor-icons/react';
import { useState, type ReactElement, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../../primitives/hover-card';
import { UiLink as Link } from '../../providers/ui-provider';
import { useSessionHoverStore } from '../../internal/stores/session-hover-store';
import { SidebarCard } from '../sidebar/session-brief-hover-card';
import { agentSettingsHref } from './agent-sections';

/**
 * Plain-word explanation of My Kortix on hover (`kortix_v2_ux` on).
 * Attached to the My Kortix name in the sidebar/rail Agent row and the
 * My Kortix page header. Flag off: renders `children` unchanged.
 */
export function MyKortixHoverCard({
  projectId,
  botId,
  side = 'right',
  align = 'start',
  onOpenReach,
  children,
}: {
  projectId: string;
  botId: string;
  side?: 'top' | 'right' | 'bottom' | 'left';
  align?: 'start' | 'center' | 'end';
  /** Opens My Kortix General settings directly when already on its page. */
  onOpenReach?: () => void;
  children: ReactElement;
}) {
  const v2 = useFeatureFlag(projectId, 'kortix_v2_ux').enabled === true;
  const [open, setOpen] = useState(false);

  if (!v2) return children;

  return (
    <HoverCard open={open} onOpenChange={setOpen} openDelay={150} closeDelay={150}>
      <HoverCardTrigger asChild>{children}</HoverCardTrigger>
      <HoverCardContent side={side} align={align} className="w-72 space-y-2.5" data-testid="my-kortix-hover-card">
        <MyKortixCardBody projectId={projectId} botId={botId} onOpenReach={onOpenReach} onClose={() => setOpen(false)} />
      </HoverCardContent>
    </HoverCard>
  );
}

/** The same words on its row in the Agents list, in the card that list shares. */
export function MyKortixSidebarCard({ projectId, botId, children }: { projectId: string; botId: string; children: ReactElement }) {
  const dismiss = useSessionHoverStore((state) => state.dismiss);
  return (
    <SidebarCard
      id={`agent:${botId}`}
      className="w-80"
      content={
        <div className="space-y-2.5 p-4" data-testid="my-kortix-hover-card">
          <MyKortixCardBody projectId={projectId} botId={botId} onClose={dismiss} />
        </div>
      }
    >
      {children}
    </SidebarCard>
  );
}

function MyKortixCardBody({
  projectId,
  botId,
  onOpenReach,
  onClose,
}: {
  projectId: string;
  botId: string;
  onOpenReach?: () => void;
  onClose: () => void;
}) {
  const t = useTranslations('botPage.myKortix');
  const reachHref = agentSettingsHref(projectId, botId, 'general');

  const linkClass =
    'text-foreground hover:underline focus-visible:ring-ring duration-fast inline-flex items-center gap-1 rounded-sm text-xs font-medium outline-none transition-colors focus-visible:ring-2';

  let reachLink: ReactNode = null;
  if (onOpenReach) {
    reachLink = (
      <button
        type="button"
        onClick={() => {
          onClose();
          onOpenReach();
        }}
        className={linkClass}
      >
        {t('whatCanItReach')}
        <ArrowRightIcon aria-hidden className="size-3 shrink-0" />
      </button>
    );
  } else if (reachHref) {
    reachLink = (
      <Link href={reachHref} onClick={() => onClose()} className={linkClass}>
        {t('whatCanItReach')}
        <ArrowRightIcon aria-hidden className="size-3 shrink-0" />
      </Link>
    );
  }

  return (
    <>
      <div className="space-y-1.5 text-xs leading-relaxed text-pretty">
        <p className="text-foreground font-medium">{t('title')}</p>
        <p className="text-muted-foreground">{t('worksAsYou')}</p>
        <p className="text-muted-foreground">{t('showsAsYou')}</p>
        <p className="text-muted-foreground">{t('personalOnly')}</p>
      </div>
      {reachLink ? <div>{reachLink}</div> : null}
    </>
  );
}
