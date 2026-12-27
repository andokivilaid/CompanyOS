'use client';

import type { ProjectAccessRequest } from '@kortix/sdk';
import { UserPlusIcon } from '@phosphor-icons/react';
import { AnimatePresence, m } from 'motion/react';
import { useReducedMotion } from '../../internal/hooks/use-reduced-motion';
import { useState } from 'react';

import { BellMark } from '../../internal/notifications/notification-bell';
import { UiLink } from '../../providers/ui-provider';
import { Button } from '../../primitives/button';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../../primitives/hover-card';
import { UserAvatar } from '../../primitives/user-avatar';
import { useLocale, useTranslations } from '../../i18n';
import { relativeTime } from '../../internal/lib/relative-time';
import { cn } from '../../internal/lib/utils';

/**
 * The pending-access-requests control, floated over the hero's top-right
 * corner. Its glyph is a person with a plus, not a bell: the bell names the
 * notification Inbox (KRTX-1742), and two bells on one screen would read as
 * one control.
 *
 * It draws its count with `BellMark`, in the yellow "needs you" tone: a
 * request waits on the person.
 * Hover opens the people card of the session header's participant stack:
 * who asked and when, with one way to review.
 *
 * ## Motion
 *
 * A request arriving is rare and it is the whole point of the control, so the
 * badge earns an enter: it fades and scales up from 0.95, never from 0. Exit
 * runs at 80% of the enter. Under reduced motion the scale is dropped and the
 * fade stays, because the fade is what says "this is new".
 */
export function AccessRequestsBell({
  requests,
  href: reviewPage,
  className,
}: {
  /** The project's pending access requests, newest last as the API returns them. */
  requests: ProjectAccessRequest[];
  /** The Review page, where the requests are decided. Null where the host serves none: the bell renders inert. */
  href: string | null;
  className?: string;
}) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const locale = useLocale();
  const reduceMotion = useReducedMotion();
  const [open, setOpen] = useState(false);
  const href = reviewPage && requests[0] ? `${reviewPage}?${new URLSearchParams({ id: `join:${requests[0].request_id}` })}` : null;
  const count = requests.length;
  const label = `${count} pending access request${count === 1 ? '' : 's'}`;
  const body = <BellMark count={count} needsYou icon={UserPlusIcon} />;

  return (
    <AnimatePresence>
      {count > 0 && (
        <m.div
          key="access-requests-bell"
          initial={reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.95 }}
          animate={{
            opacity: 1,
            scale: 1,
            transition: { duration: 0.15, ease: [0.23, 1, 0.32, 1] },
          }}
          exit={{
            opacity: 0,
            scale: reduceMotion ? 1 : 0.95,
            transition: { duration: 0.12, ease: [0.23, 1, 0.32, 1] },
          }}
          className={cn('absolute top-2 right-2 z-20', className)}
        >
          <HoverCard open={open} onOpenChange={setOpen}>
            <HoverCardTrigger asChild>
              <Button
                asChild={Boolean(href)}
                type="button"
                variant="ghost"
                size="icon"
                className="relative shrink-0"
                aria-label={label}
              >
                {href ? <UiLink href={href}>{body}</UiLink> : body}
              </Button>
            </HoverCardTrigger>
            {/* The participant stack's card: a label and count, then rows in a
                capped scroll area. Not animated, for the same reason. */}
            <HoverCardContent
              side="bottom"
              align="end"
              sideOffset={6}
              animated={false}
              className="w-80 overflow-hidden p-0"
              onEscapeKeyDown={() => setOpen(false)}
            >
              <div className="text-muted-foreground flex items-center justify-between px-3.5 pt-2.5 pb-1 text-xs">
                <span>{t.raw('textf810ceed99d6')}</span>
                <span className="tabular-nums">{count}</span>
              </div>
              <FadedScrollArea fadeColor="from-popover" fadeSize="6" className="max-h-64 overscroll-contain">
                <ul className="p-1 pt-0">
                  {/* Plain rows: they are decided in Review. */}
                  {requests.map((request) => (
                    <li key={request.request_id}>
                      <div className="text-foreground flex min-h-9 items-center gap-2.5 px-2 py-1 text-sm">
                        <UserAvatar email={request.requester_email} size="md" />
                        {/* Email and age read as one block: tight leading, no gap. */}
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate leading-tight">{request.requester_email}</span>
                          <span className="text-muted-foreground truncate text-xs leading-tight tabular-nums">
                            {t.raw('text2d9e28289fac')} {relativeTime(request.created_at, locale)}
                          </span>
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              </FadedScrollArea>
              {href ? (
                <div className="border-border border-t p-1">
                  <Button asChild variant="ghost" className="w-full justify-center">
                    <UiLink href={href} onClick={() => setOpen(false)}>
                      {t.raw('textaff0766a5290')}
                    </UiLink>
                  </Button>
                </div>
              ) : null}
            </HoverCardContent>
          </HoverCard>
        </m.div>
      )}
    </AnimatePresence>
  );
}
