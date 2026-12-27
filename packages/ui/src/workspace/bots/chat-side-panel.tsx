'use client';

import { useEffect, useMemo, useRef } from 'react';

import { ArtifactPanelPreview } from '../../artifacts/artifact-session';
import { useTranslations } from '../../i18n';
import { fileOwnerScope } from '../../internal/stores/file-preview-store';
import { closeChatSidePanel, type ChatSidePanelTarget } from '../../internal/stores/chat-side-panel-store';
import { DetailLayer, type Detail } from '../../session/panel/easy/detail-view';
import { FilePreview } from '../../session/panel/easy/file-preview';
import { WorkSessionTranscript } from './work-session-transcript';

const fileName = (path: string) => path.replace(/\/+$/, '').split('/').pop() || path;

/**
 * A file or an artifact the chat opened, in its right panel: the session
 * page's own viewers in the session page's own layer (`DetailLayer`), so its
 * toolbar, Full screen and Escape work the same here.
 */
export function ChatSidePanel({ target }: { target: ChatSidePanelTarget }) {
  const t = useTranslations('browserLive');
  const panel = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  // The card that opened what the panel shows now: a second card replaces the first.
  useEffect(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && !panel.current?.contains(active)) opener.current = active;
  }, [target]);
  // Closing hands focus back to it. A card in the open thread left with the thread, whose composer takes focus on its return.
  useEffect(
    () => () => {
      if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
    },
    [],
  );
  const detail = useMemo<Detail>(() => {
    // `swapIn`: the panel shows what it opened at once. It never slides in from the right.
    const shared = { hideHeader: true, padded: false, swapIn: true } as const;
    // A session the Agent started: the panel's own header names it, and its close button closes the panel.
    if (target.kind === 'session')
      return { padded: false, swapIn: true, key: `session:${target.sessionId}`, title: target.title, body: <WorkSessionTranscript key={target.sessionId} sessionId={target.sessionId} /> };
    if (target.kind === 'artifact')
      return {
        ...shared,
        key: `artifact:${target.url}`,
        title: t('artifact'),
        body: <ArtifactPanelPreview url={target.url} onClose={closeChatSidePanel} besideChat expandable />,
      };
    const name = fileName(target.path);
    const key = `file:${target.owner ? `${fileOwnerScope(target.owner)}:` : ''}${target.path}`;
    return { ...shared, key, title: name, body: <FilePreview key={key} path={target.path} name={name} owner={target.owner} onClose={closeChatSidePanel} /> };
  }, [target, t]);
  return (
    <div ref={panel} className="relative h-full w-full">
      <DetailLayer detail={detail} onBack={closeChatSidePanel} isMobile={false} />
    </div>
  );
}
