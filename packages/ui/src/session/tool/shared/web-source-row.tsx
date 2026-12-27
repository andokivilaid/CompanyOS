'use client';

import { useTranslations } from '../../../i18n';
import { FaviconAvatar } from '../../../primitives/favicon-avatar';
import { TextShimmer } from '../../../primitives/text-shimmer';
import { wsDomain } from '@kortix/sdk';
import { safeHttpUrl } from '@kortix/shared';
import { cn } from '../../../lib/utils';
import { useContext } from 'react';

import { ToolRunningContext } from './infrastructure-contexts';
import { ToolResultCard } from './result-card';
import { useToolCardFrame } from './surface';

/**
 * One web source, flat: favicon → title → domain. The single row shape every
 * source list shares, so a source looks the same wherever it appears.
 * Unsafe/relative URLs render as a plain row instead of a link — never an href
 * we can't vouch for.
 *
 * 32px tall (`h-8`), 16px favicon, no dividers. Radius is `rounded-md` (6px):
 * the row sits inside a `rounded-xl` (12px) card with `p-1.5` (6px), and
 * concentric radius wants inner = outer − padding.
 *
 * The title is underlined at rest, brighter on hover: a row that opens a new tab
 * has to read as a link, not only tint like a menu item.
 */
const ROW_CLASS = 'flex h-8 items-center gap-2.5 rounded-md px-2';

export function WebSourceRow({ url, title }: { url: string; title: string }) {
  const safe = safeHttpUrl(url);
  const domain = safe ? wsDomain(safe) : '';
  const inner = (
    <>
      <FaviconAvatar value={safe ?? title} size="2xs" className="shrink-0" />
      <span
        className={cn(
          'text-foreground min-w-0 flex-1 truncate text-sm',
          safe && 'decoration-foreground/25 group-hover:decoration-foreground/60 underline underline-offset-2',
        )}
      >
        {title}
      </span>
      {domain && (
        <span className="text-muted-foreground max-w-[40%] shrink-0 truncate text-sm">
          {domain}
        </span>
      )}
    </>
  );

  if (!safe) {
    return (
      <div data-component="web-source-row" className={ROW_CLASS}>
        {inner}
      </div>
    );
  }
  return (
    <a
      href={safe}
      target="_blank"
      rel="noopener noreferrer"
      data-component="web-source-row"
      className={cn(ROW_CLASS, 'group hover:bg-muted/60 transition-colors duration-150')}
    >
      {inner}
    </a>
  );
}

/**
 * The card a list of web sources sits in: a soft `bg-muted/40` slab with a
 * small muted "Results" caption on top, no hairline.
 *
 * Inline, it replaces the shared result card's `bg-popover` + border frame:
 * sources are a quiet list hanging off the row above, and a tint separates
 * them from the transcript without drawing a second edge. On the panel the row
 * card is already the frame (see `useToolCardFrame`), so the tint is dropped
 * there too — a tinted slab inside a bordered card would be a box in a box.
 *
 * The scroll cap stays the shared card's `max-h-96`: 384px holds the caption
 * and ~11 rows of 32px before the list scrolls.
 */
export function WebResultsCard({
  children,
  label,
}: {
  children: React.ReactNode;
  label?: string;
}) {
  const tWeb = useTranslations('tools.web');
  const framed = useToolCardFrame() !== '';
  return (
    <ToolResultCard className={cn(framed && 'bg-muted/40 rounded-xl border-0 p-1.5')}>
      <div className="text-muted-foreground px-2 pt-0.5 pb-1 text-xs">{label ?? tWeb('results')}</div>
      {children}
    </ToolResultCard>
  );
}

/**
 * The trigger of a web row: a muted verb, then the subject in foreground ink.
 * Same 14px size for both; the hierarchy is colour, not size.
 *
 * The subject shimmers while the call runs, the same way the shared inline
 * row shimmers its subtitle. `linked` paints the subject as a link (a subtle
 * persistent underline) and makes it open `onOpen` — a `<span role="link">`
 * rather than an `<a>`, because the trigger is cloned into the disclosure's
 * own button and an anchor inside a button is invalid HTML.
 */
export function WebTriggerLabel({
  verb,
  subject,
  onOpen,
}: {
  verb: string;
  subject: string;
  onOpen?: () => void;
}) {
  const running = useContext(ToolRunningContext);
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      <span className="text-muted-foreground shrink-0 text-sm whitespace-nowrap">{verb}</span>
      {subject &&
        (running ? (
          <TextShimmer className="min-w-0 truncate text-sm">{subject}</TextShimmer>
        ) : (
          <span
            className={cn(
              'text-foreground min-w-0 truncate text-sm',
              onOpen &&
                'decoration-foreground/25 hover:decoration-foreground/60 cursor-pointer underline underline-offset-2 transition-colors duration-150',
            )}
            role={onOpen ? 'link' : undefined}
            tabIndex={onOpen ? 0 : undefined}
            title={subject}
            onKeyDown={
              onOpen
                ? (e) => {
                    if (e.key !== 'Enter') return;
                    e.preventDefault();
                    e.stopPropagation();
                    onOpen();
                  }
                : undefined
            }
            onClick={
              onOpen
                ? (e) => {
                    e.stopPropagation();
                    onOpen();
                  }
                : undefined
            }
          >
            {subject}
          </span>
        ))}
    </div>
  );
}
