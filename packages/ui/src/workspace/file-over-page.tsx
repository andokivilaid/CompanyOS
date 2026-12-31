'use client';

import { parseArtifactUrl, type ProjectSession } from '@kortix/sdk';
import { useArtifact, useProjectSession } from '@kortix/sdk/react';
import { useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';

import { ArtifactPanelPreview } from '../artifacts/artifact-session';
import { OverPageProvider } from '../files/viewer/over-page';
import { useTranslations } from '../i18n';
import { ProjectScope } from '../internal/project-scope';
import { openInChatSidePanel } from '../internal/stores/chat-side-panel-store';
import { type FileOverPageItem, postedSession } from '../internal/stores/file-over-page-store';
import { useFilePreviewStore } from '../internal/stores/file-preview-store';
import { useKortixComputerStore } from '../internal/stores/kortix-computer-store';
import { openSessionQuickView } from '../internal/stores/open-session-quick-view';
import { getActivePanelSessionId } from '../internal/stores/session-browser-store';
import { cn } from '../lib/utils';
import { Modal, ModalContent, ModalTitle } from '../primitives/modal';
import { agentRowOf } from '../session/agents/agent-model';
import { FilePreview } from '../session/panel/easy/file-preview';
import { DriveFileTab } from './bots/agent-panel-drive';
import { useSessionMade, madeItems, type MadeItem } from '../session/reference/session-made';
import { FileOverPageBar } from './file-over-page-bar';
import { openFileContext } from './file-over-page-context';
import { CHAT_COLUMN, OVER_PAGE_FRAME, OVER_PAGE_FULL, OVER_PAGE_WIDE, useOverPageWindow } from './review/over-page-window';
import { ReviewChat } from './review/review-chat';

const targetKey = ({ target }: FileOverPageItem) => (target.kind === 'file' ? `${target.path}:${target.owner?.sessionId ?? ''}` : target.url);

/** The page's own right panel, as a click opened it before. */
function openInPanel({ target, toPanel }: FileOverPageItem) {
  if (toPanel) return toPanel();
  if (target.kind === 'file') return useFilePreviewStore.getState().openPreview(target.path, target.line, undefined, target.owner);
  if (!openInChatSidePanel(target)) openSessionQuickView('browser', 'chat', { url: target.url });
}

/**
 * A file or an artifact of a chat over the page on screen: what was made on the
 * left, the conversation it came from on the right, as Review shows a submitted
 * work. Its bar moves through everything that session made. Full screen fills
 * the app window; the chat then opens from the bar. `item` null: closed.
 */
export function FileOverPage({ item, onClose }: { item: FileOverPageItem | null; onClose: () => void }) {
  const t = useTranslations('botPage.panel');
  const { content, guards } = useOverPageWindow();
  const [kept, setKept] = useState(item);
  // The closing window keeps its file while it fades.
  if (item && item !== kept) setKept(item);
  const shown = item ?? kept;
  const artifactRef = shown?.target.kind === 'artifact' ? parseArtifactUrl(shown.target.url) : null;
  const artifact = useArtifact(artifactRef?.projectId, artifactRef?.artifactId);
  const about = useMemo(() => (shown ? openFileContext(shown.target) : undefined), [shown]);
  const [full, setFull] = useState(false);
  const [chatInFull, setChatInFull] = useState(false);
  const [toolbar, setToolbar] = useToolbar();
  // The next one opens in the usual window.
  if (!item && full) setFull(false);
  if (!full && chatInFull) setChatInFull(false);
  if (!shown) return null;
  const { target, from } = shown;
  const chat = !full || chatInFull;
  const name = target.kind === 'file' ? target.path.split('/').pop() || target.path : (artifact.data?.title ?? t('artifact'));
  return (
    <Modal open={!!item} onOpenChange={(open) => !open && onClose()}>
      <ModalContent
        ref={content}
        variant="base"
        {...guards}
        onEscapeKeyDown={(event) => {
          guards.onEscapeKeyDown?.(event);
          if (!full || event.defaultPrevented) return;
          // The first Escape leaves full screen; the next one closes.
          event.preventDefault();
          setFull(false);
        }}
        aria-describedby={undefined}
        data-testid="file-over-page"
        overlayClassName="bg-black/40 backdrop-blur-none" /* audit:allow the dimmer is black in both themes, as in ModalOverlay */
        data-full={full || undefined}
        className={cn(OVER_PAGE_FRAME, OVER_PAGE_WIDE, full && OVER_PAGE_FULL)}
        showCloseButton={false}
      >
        <ModalTitle className="sr-only">{name}</ModalTitle>
        <div className="flex min-h-0 flex-1" {...postedSession(from.sessionId)}>
          <div className="flex min-w-0 flex-1 flex-col">
            <Bar
              shown={shown}
              artifactId={artifactRef?.artifactId}
              name={name}
              toolbar={toolbar}
              onToolbar={() => setToolbar(!toolbar)}
              full={full}
              onFull={() => setFull(!full)}
              chat={chat}
              onChat={() => setChatInFull(!chatInFull)}
              onClose={onClose}
            />
            <div
              tabIndex={-1}
              data-autofocus=""
              className={cn(
                'flex min-h-0 min-w-0 flex-1 flex-col overscroll-contain outline-none [&>*]:min-h-0 [&>*]:flex-1',
                !toolbar && "[&_[data-viewer-bar='']]:hidden",
              )}
            >
              <Beside
                item={shown}
                toPanel={() => {
                  onClose();
                  openInPanel(shown);
                }}
              >
                <Shown key={targetKey(shown)} item={shown} name={name} onClose={onClose} />
              </Beside>
            </div>
          </div>
          {/* Kept while hidden: a reply being typed stays. */}
          <aside className={cn(CHAT_COLUMN, !chat && 'hidden')}>
            {/* The window's own bar is lower than Review's title bar. */}
            <ReviewChat
              key={from.sessionId}
              projectId={from.projectId}
              sessionId={from.sessionId}
              agent={undefined}
              about={about}
              onClose={onClose}
              onLeave={onClose}
              barClassName={cn('h-11', full && 'kx-titlebar-tabs kx-titlebar-trail')}
            />
          </aside>
        </div>
      </ModalContent>
    </Modal>
  );
}

/** The bar, with what is shown found among what its session made: first in the list when the session did not make it. */
function Bar({ shown: { target, from }, artifactId, ...bar }: { shown: FileOverPageItem; artifactId: string | undefined } & Omit<Parameters<typeof FileOverPageBar>[0], 'from' | 'item' | 'items' | 'images'>) {
  // Its chat beside it reads the log again while the session works.
  const { artifacts, output } = useSessionMade(from.projectId, from.sessionId, false);
  const items = useMemo(() => {
    const made = madeItems(artifacts, output.files);
    if (target.kind !== 'file' || made.some((item) => item.key === target.path)) return made;
    return [{ key: target.path, path: target.path, name: target.path.split('/').pop() || target.path } satisfies MadeItem, ...made];
  }, [artifacts, output.files, target]);
  const other = useArtifact(target.kind === 'artifact' ? from.projectId : null, artifactId).data;
  const key = target.kind === 'file' ? target.path : artifactId;
  const found = items.find((item) => item.key === key);
  const all = useMemo(() => (found || !other ? items : [...madeItems([other], []), ...items]), [found, other, items]);
  const item = found ?? all.find((entry) => entry.key === key);
  // The list knows the name before the artifact itself is read.
  return <FileOverPageBar {...bar} name={other?.title ?? item?.name ?? bar.name} from={from} item={item} items={all} images={output.images} />;
}

const TOOLBAR_KEY = 'kortix:over-page-toolbar';
const toolbarListeners = new Set<() => void>();
const readToolbar = () => {
  try {
    return localStorage.getItem(TOOLBAR_KEY) !== 'hidden';
  } catch {
    return true;
  }
};

/** Whether the viewer's toolbar shows, remembered on this device. */
function useToolbar() {
  const on = useSyncExternalStore(
    (listen) => {
      toolbarListeners.add(listen);
      return () => void toolbarListeners.delete(listen);
    },
    readToolbar,
    () => true,
  );
  const set = (next: boolean) => {
    try {
      if (next) localStorage.removeItem(TOOLBAR_KEY);
      else localStorage.setItem(TOOLBAR_KEY, 'hidden');
    } catch {
      // Private mode: the choice cannot be kept.
    }
    toolbarListeners.forEach((listen) => listen());
  };
  return [on, set] as const;
}

function Beside({ item: { from }, toPanel, children }: { item: FileOverPageItem; toPanel: () => void; children: ReactNode }) {
  const row = useProjectSession(from.projectId, from.sessionId);
  const working = !!row.data && agentRowOf(row.data as ProjectSession).state === 'working';
  return <OverPageProvider value={{ from, toPanel, working }}>{children}</OverPageProvider>;
}

function Shown({ item: { target, from }, name, onClose }: { item: FileOverPageItem; name: string; onClose: () => void }) {
  const active = useKortixComputerStore((state) => state._activeProjectSessionId);
  // On the page of this very session its files come from the open computer, as in its panel.
  const [here] = useState(() => getActivePanelSessionId() !== null && active === from.sessionId);
  if (target.kind === 'artifact') {
    return (
      <ProjectScope projectId={from.projectId}>
        <ArtifactPanelPreview url={target.url} onClose={onClose} sessionId={from.sessionId} besideChat />
      </ProjectScope>
    );
  }
  if (here) {
    return (
      <ProjectScope {...from}>
        <FilePreview path={target.path} name={name} onClose={onClose} />
      </ProjectScope>
    );
  }
  if (target.owner) {
    return (
      <ProjectScope {...target.owner} embedded>
        <FilePreview path={target.path} name={name} owner={target.owner} onClose={onClose} />
      </ProjectScope>
    );
  }
  return (
    <ProjectScope projectId={from.projectId}>
      <DriveFileTab projectId={from.projectId} path={target.path} title={name} onClose={onClose} />
    </ProjectScope>
  );
}
