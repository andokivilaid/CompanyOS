'use client';

import { getPublicArtifact, type ArtifactDetail, type ArtifactKind } from '@kortix/sdk';
import { useArtifact } from '@kortix/sdk/react';
import { ArrowSquareOutIcon, XIcon } from '@phosphor-icons/react';
import { useEffect, useId, useState } from 'react';

import { useTranslations } from '../i18n';
import { useLocalizedUiCatalog } from '../i18n/ui-catalog/use-localized-ui-catalog';
import { Button } from '../primitives/button';
import Hint from '../primitives/hint';
import { KIND_GLYPH, artifactKindOf } from '../primitives/kind-glyphs';
import { Skeleton } from '../primitives/skeleton';
import { useUiComponents, useUiRouter } from '../providers/ui-provider';
import { ChatOutcomeAction, ChatOutcomeCard, ChatOutcomeCopyAction } from '../internal/components/chat-outcome-card';
import { DownloadIcon } from '../icons/download';
import { pruneFrames, useFrameStatus } from '../apps/app-preview-pool';
import { ArtifactFileThumbnail, ArtifactFileView, downloadArtifactFile } from './artifact-file-view';
import { ArtifactFrame, SLIDE_STAGE } from './artifact-frame';
import { artifactFrameKey, parseArtifactUrl } from './frame-policy';

const COPY = {
  openArtifact: 'Open in Artifacts',
  close: 'Close',
  unavailable: 'This artifact is not available to you.',
} as const;

/** What a session needs to show an artifact: its title, type and a page to frame (or a file to open). */
export interface ShownArtifact {
  title: string;
  type: 'doc' | 'html' | 'file' | 'canvas';
  /** `slides` lays an HTML deck out at 1920 × 1080. */
  kind?: ArtifactKind;
  /** The file a `file` artifact opens, under `src`. */
  entry?: string;
  /** The artifact's `updated_at`: a save shows the new bytes. */
  revision: string;
  src: string;
  frameKey: string;
  /** The app viewer (editor for a doc), when the artifact belongs to a project. */
  href: string | null;
}

/** A project artifact as a session shows it: now, or at the `version` it was read at. */
export function shownArtifact(detail: ArtifactDetail, version?: string): ShownArtifact {
  return {
    title: detail.title,
    type: detail.type,
    kind: detail.kind,
    entry: detail.entry,
    src: detail.version.view_url,
    revision: version ?? detail.updated_at,
    frameKey: artifactFrameKey(detail, version),
    href: `/workspaces/${detail.project_id}/artifacts/${detail.artifact_id}`,
  };
}

/** The artifact a URL names, as the caller may see it: a project artifact (now, or at `version`), or a public one. */
export function useShownArtifact(url: string, version?: string): { artifact: ShownArtifact | null; failed: boolean } {
  const ref = parseArtifactUrl(url);
  const inProject = useArtifact(ref?.projectId ?? null, ref?.projectId ? ref.artifactId : null, version);
  const [shared, setShared] = useState<{ artifact: ShownArtifact | null; failed: boolean }>({ artifact: null, failed: false });
  const publicId = ref && !ref.projectId ? ref.artifactId : null;

  useEffect(() => {
    if (!publicId) return;
    let live = true;
    getPublicArtifact(publicId)
      .then((a) => {
        if (!live) return;
        if (!a) return setShared({ artifact: null, failed: true });
        setShared({
          artifact: { title: a.title, type: a.type, kind: a.kind, entry: a.entry, src: a.content_url, revision: a.updated_at, frameKey: `artifact:${a.artifact_id}:${a.updated_at}`, href: null },
          failed: false,
        });
      })
      .catch(() => live && setShared({ artifact: null, failed: true }));
    return () => {
      live = false;
    };
  }, [publicId]);

  if (!ref) return { artifact: null, failed: true };
  if (publicId) return shared;
  const detail: ArtifactDetail | undefined = inProject.data;
  if (!detail) return { artifact: null, failed: inProject.isError };
  return { artifact: shownArtifact(detail, version), failed: false };
}

/**
 * An artifact in a chat: what the agent `show`ed when it handed one over. A
 * live preview, its title and type. It is a link: on a session page the web
 * app's link interceptor opens it in the session panel, like a Kortix App. A link
 * the viewer cannot open (no access, flag off) renders `fallback` instead.
 */
export function ShowArtifactCard({ url, fallback }: { url: string; fallback: React.ReactNode }) {
  const { artifact, failed } = useShownArtifact(url);
  if (failed) return <>{fallback}</>;
  // The show card around this already names the artifact in its header, so
  // this is only the page itself: one card, never a card inside a card.
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={artifact?.title}
      data-testid="show-artifact-card"
      className="bg-muted relative block aspect-[16/9] w-full overflow-hidden"
    >
      <ArtifactThumb artifact={artifact} />
    </a>
  );
}

/** The artifact's live first page at card size, inert; a skeleton while it loads. */
function ArtifactThumb({ artifact, frameKey, stage }: { artifact: ShownArtifact | null; frameKey?: string; stage?: { width: number; height: number } }) {
  if (artifact?.type === 'file' && artifact.entry)
    return <ArtifactFileThumbnail viewUrl={artifact.src} entry={artifact.entry} revision={artifact.revision} className="absolute inset-0" />;
  if (!artifact) return <Skeleton className="absolute inset-0 rounded-none" />;
  return (
    <ArtifactFrame
      preview
      // Its own frame: the chat card keeps its preview while the panel shows the artifact.
      frameKey={frameKey ?? `${artifact.frameKey}:chat`}
      src={artifact.src}
      title={artifact.title}
      stage={artifact.kind === 'slides' ? SLIDE_STAGE : stage}
      className="pointer-events-none absolute top-0 left-0 h-[400%] w-[400%] origin-top-left scale-25 border-0"
    />
  );
}

/** An artifact's live first page for a gallery card: its own frame, dropped when the card leaves. Its kind's glyph when it cannot be drawn. */
export function ArtifactGalleryThumb({ url, version, kind, stage }: {
  url: string;
  /** The version to draw; absent: now. */
  version?: string;
  /** Lay a page out at this size and fit it whole: a box too small for the usual quarter-size crop. */
  stage?: { width: number; height: number };
  /** The kind the caller already knows: its glyph shows when the artifact cannot be read. */
  kind?: ArtifactKind;
}) {
  const { artifact, failed } = useShownArtifact(url, version);
  const id = useId();
  const frameKey = artifact ? `${artifact.frameKey}:gallery:${id}` : '';
  useEffect(() => () => pruneFrames(new Set(), (key) => key === frameKey), [frameKey]);
  const page = useFrameStatus(frameKey);
  const framed = !!artifact && !(artifact.type === 'file' && artifact.entry);
  if (failed || (framed && page === 'failed')) {
    const Glyph = KIND_GLYPH[artifact ? artifactKindOf(artifact) : (kind ?? 'doc')];
    return <Glyph aria-hidden className="text-muted-foreground absolute inset-0 m-auto size-8" />;
  }
  return <ArtifactThumb artifact={artifact} frameKey={frameKey} stage={stage} />;
}

/**
 * An artifact a chat message hands over or links to, under its text: a small
 * card on the bubble's surface (`ChatOutcomeCard`), with the kind glyph and
 * the title over the live first page, and Copy link. The card is a link to the
 * artifact, as the session's show card is: the web app's link interceptor
 * opens it in the side panel of the session, the Agent chat or the channel on
 * screen, and where there is no panel it opens the Artifacts viewer in a new
 * tab. An artifact the viewer cannot open draws nothing: the
 * message's text keeps its link.
 */
export function ArtifactChatCard({ url, shape, className }: { url: string; shape?: string; className?: string }) {
  const t = useTranslations('botPage.files');
  const { artifact, failed } = useShownArtifact(url);
  // A frame is in one place at a time, and one artifact can have many cards on screen (two replies, the chat
  // and its open thread): each card draws its own, and drops it when it leaves.
  const id = useId();
  const frameKey = artifact ? `${artifact.frameKey}:chat:${id}` : '';
  useEffect(() => () => pruneFrames(new Set(), (key) => key === frameKey), [frameKey]);
  // The page loads after its record: a deck with many pictures takes seconds, and an empty page reads as broken.
  // Once drawn it stays: a saved edit loads behind the page on show.
  const page = useFrameStatus(frameKey);
  const [drawn, setDrawn] = useState(false);
  if (page === 'loaded' && !drawn) setDrawn(true);
  if (failed) return null;
  const framed = !!artifact && !(artifact.type === 'file' && artifact.entry);
  const entry = artifact?.entry;
  const Glyph = KIND_GLYPH[artifact ? artifactKindOf(artifact) : 'doc'];
  return (
    <ChatOutcomeCard
      shape={shape}
      className={className}
      open={{ href: url, label: artifact?.title ?? t('open'), title: artifact?.title, testId: 'chat-artifact-card' }}
      glyph={artifact ? <Glyph /> : <Skeleton className="size-4 shrink-0" />}
      title={artifact ? artifact.title : <Skeleton className="h-3.5 w-32" />}
      titleText={artifact?.title}
      // Download the artifact's own file. Until its record loads (or with no file to save): the link.
      action={
        entry ? (
          <ChatOutcomeAction label={t('download')} onClick={() => downloadArtifactFile(artifact!.src, entry)}>
            <DownloadIcon />
          </ChatOutcomeAction>
        ) : (
          <ChatOutcomeCopyAction label={t('copyLink')} copiedLabel={t('copied')} text={() => new URL(url, window.location.href).href} />
        )
      }
      state={!artifact ? 'loading' : !framed || drawn ? 'ready' : page === 'failed' ? 'failed' : 'loading'}
      fallback={<Glyph className="text-muted-foreground size-8" />}
    >
      {artifact ? <ArtifactThumb artifact={artifact} frameKey={frameKey} /> : null}
    </ChatOutcomeCard>
  );
}

/**
 * An artifact in the session panel: the page itself (a doc read as its page),
 * with its title, a way to the full viewer (where a doc is edited) and close.
 */
export function ArtifactPanelPreview({
  url,
  onClose,
  sessionId,
  besideChat = false,
  expandable = false,
}: {
  url: string;
  onClose: () => void;
  /** The session whose panel this is. */
  sessionId?: string;
  /** The chat that made it sits beside the panel (an Agent chat, a channel): the viewer offers no second chat. */
  besideChat?: boolean;
  /** The panel can fill the window (desktop only). */
  expandable?: boolean;
}) {
  // The host's full viewer (apps/web: the Artifacts viewer) for a project artifact.
  const { ArtifactViewer } = useUiComponents();
  const ref = parseArtifactUrl(url);
  if (ArtifactViewer && ref?.projectId)
    return (
      <ArtifactViewer
        projectId={ref.projectId}
        artifactId={ref.artifactId}
        onClose={onClose}
        sessionId={sessionId}
        besideChat={besideChat}
        expandable={expandable}
      />
    );
  return <ArtifactPagePreview url={url} onClose={onClose} />;
}

/** A public artifact, or a host without the viewer: the page itself, read-only. */
function ArtifactPagePreview({ url, onClose }: { url: string; onClose: () => void }) {
  const copy = useLocalizedUiCatalog(COPY);
  const router = useUiRouter();
  const { artifact, failed } = useShownArtifact(url);
  const Glyph = KIND_GLYPH[artifact ? artifactKindOf(artifact) : 'doc'];
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b pr-1 pl-3">
        <Glyph />
        <span className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">{artifact?.title ?? ''}</span>
        {artifact?.href ? (
          <Hint label={copy.openArtifact} side="bottom">
            <Button size="icon" variant="ghost" aria-label={copy.openArtifact} onClick={() => router.push(artifact.href!)}>
              <ArrowSquareOutIcon className="size-3.5" />
            </Button>
          </Hint>
        ) : null}
        <Hint label={copy.close} side="bottom">
          <Button size="icon" variant="ghost" aria-label={copy.close} onClick={onClose}>
            <XIcon className="size-3.5" />
          </Button>
        </Hint>
      </div>
      <div className="bg-muted relative min-h-0 flex-1">
        {artifact ? (
          <ArtifactPreviewBody artifact={artifact} />
        ) : failed ? (
          <p className="text-muted-foreground p-6 text-sm">{copy.unavailable}</p>
        ) : null}
      </div>
    </div>
  );
}

/** A read-only preview inside a positioned container. */
export function ArtifactPreviewBody({
  artifact,
  keepFocus,
  onStatusChange,
}: {
  artifact: ShownArtifact;
  /** Leave the keyboard where it is when the page appears. */
  keepFocus?: boolean;
  /** Reports a file artifact's viewer. A framed page reports through `useFrameStatus(artifact.frameKey)`. */
  onStatusChange?: (status: 'loading' | 'ready' | 'error') => void;
}) {
  return artifact.type === 'file' && artifact.entry ? (
    <div className="absolute inset-0">
      <ArtifactFileView viewUrl={artifact.src} entry={artifact.entry} revision={artifact.revision} onStatusChange={onStatusChange} />
    </div>
  ) : (
    <ArtifactFrame
      frameKey={artifact.frameKey}
      src={artifact.src}
      title={artifact.title}
      stage={artifact.kind === 'slides' ? SLIDE_STAGE : undefined}
      className="absolute inset-0 size-full border-0"
      keepFocus={keepFocus}
    />
  );
}
