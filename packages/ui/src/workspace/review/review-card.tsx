'use client';

import { agentDisplayName } from '@kortix/shared';
import { ArrowUpIcon } from '@phosphor-icons/react';
import type { ReactNode, RefObject } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { timeAgo } from '../../internal/lib/relative-time';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import { InlineMeta } from '../../primitives/inline-meta';
import { ModalTitle } from '../../primitives/modal';
import type { ReviewItem } from './types';

/** The card over a page: what it is and who made it, its content, then the controls, which stay in view. */
export function ReviewCard({ item, meta, busy, children, footer }: { item: ReviewItem; meta?: ReactNode; busy?: boolean; children: ReactNode; footer?: ReactNode }) {
  const locale = useLocale();
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="review-card" aria-busy={busy}>
      <FadedScrollArea rootClassName="min-h-0 flex-1" className="space-y-4 overscroll-contain px-4 pt-1 pb-4" fadeSize="8" fadeMode="mask">
        <div className="space-y-1">
          <ModalTitle tabIndex={-1} data-autofocus="" className="text-lg font-medium text-balance outline-none wrap-anywhere">
            {item.title}
          </ModalTitle>
          <div className="text-muted-foreground flex items-center gap-2 text-sm">
            <AgentMark slug={item.agent} hint />
            <InlineMeta>
              <span>{agentDisplayName(item.agent)}</span>
              <span>{timeAgo(item.createdAt, locale)}</span>
              {meta}
            </InlineMeta>
          </div>
        </div>
        {children}
      </FadedScrollArea>
      {footer ? <div className="shrink-0 space-y-3 px-4 pt-1 pb-4 empty:hidden">{footer}</div> : null}
    </div>
  );
}

/** The card's one box to write in. The words go along with any answer; `onAsk` adds a send button of its own. */
export function ReviewNote({
  field,
  value,
  onChange,
  onAsk,
  busy,
}: {
  field: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (value: string) => void;
  onAsk?: () => void;
  busy: boolean;
}) {
  const t = useTranslations('hardcodedUi.reviewWork');
  const label = onAsk ? t('notePlaceholder') : t('changesPlaceholder');
  return (
    <form
      className={cn('border-border focus-within:border-ring duration-fast flex items-end gap-2 rounded-xl border py-1.5 ps-3 transition-colors', onAsk ? 'pe-1.5' : 'pe-3')}
      onSubmit={(event) => {
        event.preventDefault();
        onAsk?.();
      }}
    >
      <textarea
        ref={field}
        rows={1}
        value={value}
        maxLength={2000}
        readOnly={busy}
        aria-label={label}
        placeholder={label}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (!onAsk || event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          onAsk();
        }}
        className="placeholder:text-muted-foreground field-sizing-content max-h-32 min-w-0 flex-1 resize-none bg-transparent py-1 text-base outline-none md:text-sm"
      />
      {onAsk ? (
        <Button type="submit" variant="secondary" size="icon-sm" aria-label={t('mode.ask')} title={t('mode.ask')} disabled={busy || !value.trim()}>
          <ArrowUpIcon />
        </Button>
      ) : null}
    </form>
  );
}
