'use client';

import { ArrowsInSimpleIcon, ArrowsOutSimpleIcon, CaretDownIcon, CaretLeftIcon, CaretRightIcon, CaretUpIcon, ChatCircleIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';

import { useTranslations } from '../i18n';
import { SESSION_BAR_CLASS } from '../internal/layout/panel-chrome';
import type { FileOwner } from '../internal/stores/file-preview-store';
import { cn } from '../lib/utils';
import { Button } from '../primitives/button';
import Hint from '../primitives/hint';
import { CloseAction } from '../session/agents/subagent-dialog-content';
import { MadeGlyph, MadePicker, useOpenMade } from '../session/reference/session-made-list';
import type { MadeItem } from '../session/reference/session-made';

/**
 * The bar of the window over the page: what is shown, its place among
 * everything its session made (a list with search, back and forward), the
 * viewer's toolbar on or off, and full screen.
 */
export function FileOverPageBar({ from, item, name, items, images, toolbar, onToolbar, full, onFull, chat, onChat, onClose }: {
  from: FileOwner;
  /** What is shown, as it stands in `items`; undefined while its name loads. */
  item: MadeItem | undefined;
  name: string;
  items: readonly MadeItem[];
  images: readonly string[];
  toolbar: boolean;
  onToolbar: () => void;
  full: boolean;
  onFull: () => void;
  /** The chat stands beside it, and holds the close button. */
  chat: boolean;
  onChat: () => void;
  onClose: () => void;
}) {
  const t = useTranslations('botPage.made');
  const tMedia = useTranslations('mediaViewer');
  const openMade = useOpenMade(from);
  const index = item ? items.indexOf(item) : -1;
  const step = (by: -1 | 1) => {
    const next = items[index + by];
    if (next) openMade(next);
  };
  return (
    <div
      data-testid="file-over-page-bar"
      className={cn(
        SESSION_BAR_CLASS,
        'gap-1 ps-3 pe-2',
        // Full screen reaches the desktop window's own top band: its controls stay clear, and the row drags the window.
        full && 'kx-titlebar-tabs kx-titlebar-lead',
        full && !chat && 'kx-titlebar-trail',
      )}
    >
      {item ? <MadeGlyph item={item} className="size-4 shrink-0" /> : null}
      <h2 title={name} className="ms-1 min-w-0 flex-1 truncate text-sm font-medium">{name}</h2>
      {index >= 0 && items.length + images.length > 1 ? (
        <>
          <MadePicker from={from} items={items} images={images} current={item?.key} side="bottom" align="end">
            <Button variant="ghost" className="tabular-nums" data-testid="made-position">
              {tMedia('position', { index: index + 1, total: items.length })}
              <CaretDownIcon className="text-muted-foreground" />
            </Button>
          </MadePicker>
          {items.length > 1 ? (
            <>
              <BarButton label={t('previous')} off={index === 0} onClick={() => step(-1)}><CaretLeftIcon /></BarButton>
              <BarButton label={t('next')} off={index === items.length - 1} onClick={() => step(1)}><CaretRightIcon /></BarButton>
            </>
          ) : null}
        </>
      ) : null}
      <BarButton label={toolbar ? t('hideToolbar') : t('showToolbar')} onClick={onToolbar}>{toolbar ? <CaretUpIcon /> : <CaretDownIcon />}</BarButton>
      <BarButton label={full ? t('exitFullScreen') : t('fullScreen')} onClick={onFull}>{full ? <ArrowsInSimpleIcon /> : <ArrowsOutSimpleIcon />}</BarButton>
      {full ? (
        <Button variant="ghost" aria-pressed={chat} className="aria-pressed:bg-accent" onClick={onChat}>
          <ChatCircleIcon />
          {t('chat')}
        </Button>
      ) : null}
      {chat ? null : <CloseAction onClose={onClose} />}
    </div>
  );
}

function BarButton({ label, off = false, onClick, children }: { label: string; off?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <Hint label={label} side="bottom">
      {/* `aria-disabled`, never `disabled`: at the last one the keyboard stays on the button. */}
      <Button
        variant="ghost"
        size="icon"
        aria-label={label}
        aria-disabled={off || undefined}
        className="aria-disabled:opacity-50 aria-disabled:cursor-default aria-disabled:hover:bg-transparent"
        onClick={off ? undefined : onClick}
      >
        {children}
      </Button>
    </Hint>
  );
}
