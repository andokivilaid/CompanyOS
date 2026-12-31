'use client';

import { CaretDownIcon, ImageIcon } from '@phosphor-icons/react';
import { useMemo, useState } from 'react';

import { useTranslations } from '../../i18n';
import { Close } from '../../icons/close';
import { cn } from '../../lib/utils';
import { RAISED_SURFACE_CLASS } from '../../lib/raised-surface';
import { linkedStatusOf, useLinkedSession } from './linked-session';
import { MadeGlyph, MadeImages, MadePicker, useOpenMade } from './session-made-list';
import { madeItems, useSessionMade } from './session-made';

const PILL = 'text-muted-foreground hover:text-foreground aria-expanded:text-foreground focus-visible:ring-ring duration-fast hit-area-2 flex h-6 min-w-0 items-center gap-1.5 rounded-full text-xs outline-none transition-colors focus-visible:ring-2';

/** What the reader put away, by session and what it held then: something new brings it back. */
const hidden = new Set<string>();

/**
 * Everything the session made, floating over the end of its transcript beside
 * the scroll button, right above the message box: one pill that opens the only
 * thing there is, or a list of all of it. Null while there is nothing, so the
 * transcript keeps its room.
 */
function useSessionMadeRow(projectId: string, sessionId: string, live: boolean) {
  const { artifacts, output } = useSessionMade(projectId, sessionId, live);
  const [, redraw] = useState(0);
  const items = madeItems(artifacts, output.files);
  const key = `${sessionId}:${items.length}:${output.images.length}`;
  if (items.length + output.images.length === 0 || hidden.has(key)) return null;
  return (
    <SessionMadePill
      projectId={projectId}
      sessionId={sessionId}
      items={items}
      images={output.images}
      onHide={() => {
        hidden.add(key);
        redraw((n) => n + 1);
      }}
    />
  );
}

/** The same for a session of this workspace, read again while it works. */
export function useMadeRow(projectId: string, sessionId: string) {
  const row = useLinkedSession(projectId, sessionId).data;
  return useSessionMadeRow(projectId, sessionId, !!row && linkedStatusOf(row) === 'running');
}

function SessionMadePill({ projectId, sessionId, items, images, onHide }: { projectId: string; sessionId: string; items: ReturnType<typeof madeItems>; images: readonly string[]; onHide: () => void }) {
  const t = useTranslations('botPage.made');
  const tSession = useTranslations('botPage.chat.session');
  const from = useMemo(() => ({ projectId, sessionId }), [projectId, sessionId]);
  const openMade = useOpenMade(from);
  const [picture, setPicture] = useState<string | null>(null);
  const first = items[0];
  const artifacts = items.filter((item) => item.artifact).length;
  const files = items.length - artifacts;
  const made = items.length === 1 ? first!.name : [artifacts ? t('artifacts', { count: artifacts }) : null, files ? t('files', { count: files }) : null].filter(Boolean).join(' · ');
  const pictures = images.length > 0 ? tSession('images', { count: images.length }) : null;
  const name = [made, pictures].filter(Boolean).join(' · ');
  const face = (
    <>
      {first ? <MadeGlyph item={first} className="size-3.5 shrink-0" /> : <ImageIcon aria-hidden className="size-3.5 shrink-0" />}
      <span title={name} className={cn('min-w-0 truncate tabular-nums', items.length === 1 && !pictures && 'max-w-52')}>{name}</span>
    </>
  );
  return (
    <div data-testid="session-made-row" className={cn(RAISED_SURFACE_CLASS, 'pointer-events-auto flex h-8 min-w-0 items-center gap-1 rounded-full pr-1.5 pl-3')}>
      {items.length === 1 && !pictures ? (
        <button type="button" className={PILL} onClick={() => openMade(first!)}>{face}</button>
      ) : !first ? (
        <button type="button" className={PILL} onClick={() => setPicture(images[0]!)}>{face}</button>
      ) : (
        <MadePicker from={from} items={items} images={images} side="top" align="center">
          <button type="button" className={PILL}>
            {face}
            <CaretDownIcon aria-hidden className="size-3 shrink-0" />
          </button>
        </MadePicker>
      )}
      <button
        type="button"
        aria-label={tSession('hide', { name })}
        onClick={onHide}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring duration-fast hit-area-2 flex size-5 shrink-0 items-center justify-center rounded-full outline-none transition-colors focus-visible:ring-2 [&_svg]:size-3"
      >
        <Close />
      </button>
      {first ? null : <MadeImages from={from} images={images} open={picture} onOpenChange={setPicture} />}
    </div>
  );
}
