'use client';

import type { Artifact } from '@kortix/sdk';
import { useArtifactVersions } from '@kortix/sdk/react';
import { FileIcon, ImageIcon } from '@phosphor-icons/react';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { Close } from '../../icons/close';
import { openInChatSidePanel } from '../../internal/stores/chat-side-panel-store';
import { postedFileOwner, useFilePreviewStore } from '../../internal/stores/file-preview-store';
import { cn } from '../../lib/utils';
import { RAISED_SURFACE_CLASS } from '../../lib/raised-surface';
import { KIND_GLYPH, artifactKindOf } from '../../primitives/kind-glyphs';
import { useUiRouter } from '../../providers/ui-provider';
import { useSessionMade, type LogOutput } from './session-made';

/** A click opens every file of a pill as a tab, up to this many. */
const OPEN_MAX = 8;

const openFiles = (projectId: string, sessionId: string, paths: readonly string[]) => {
  // The newest tab lands in front, so the first file opens last.
  for (const path of paths.slice(0, OPEN_MAX).toReversed()) {
    useFilePreviewStore.getState().openPreview(path, undefined, undefined, postedFileOwner(path, { projectId, sessionId }));
  }
};

const PILL = 'text-muted-foreground hover:text-foreground focus-visible:ring-ring duration-fast hit-area-2 flex h-6 min-w-0 items-center gap-1.5 text-xs outline-none transition-colors focus-visible:ring-2';

/** An artifact by its name, and how often it was saved once that is more than once. */
function ArtifactPill({ artifact, className }: { artifact: Artifact; className?: string }) {
  const t = useTranslations('botPage.chat.session');
  const router = useUiRouter();
  const versions = useArtifactVersions(artifact.project_id, artifact.artifact_id).data?.length ?? 0;
  const Glyph = KIND_GLYPH[artifactKindOf(artifact)];
  const url = `/workspaces/${artifact.project_id}/artifacts/${artifact.artifact_id}`;
  return (
    <button
      type="button"
      onClick={() => {
        if (!openInChatSidePanel({ kind: 'artifact', url })) router.push(url);
      }}
      className={cn(PILL, className)}
    >
      <Glyph aria-hidden className="size-3.5 shrink-0" />
      <span title={artifact.title} className="max-w-48 min-w-0 truncate">{artifact.title}</span>
      {versions > 1 ? <span className="shrink-0 tabular-nums">{`· ${t('versions', { count: versions })}`}</span> : null}
    </button>
  );
}

function FilesPill({ kind, paths, projectId, sessionId, className }: { kind: 'images' | 'files'; paths: readonly string[]; projectId: string; sessionId: string; className?: string }) {
  const t = useTranslations('botPage.chat.session');
  const Glyph = kind === 'images' ? ImageIcon : FileIcon;
  return (
    <button type="button" onClick={() => openFiles(projectId, sessionId, paths)} className={cn(PILL, 'tabular-nums', className)}>
      <Glyph aria-hidden className="size-3.5 shrink-0" />
      <span className="whitespace-nowrap">{t(kind, { count: paths.length })}</span>
    </button>
  );
}

/** What the reader put away, by session and pill: it stays away while the page is open. */
const hidden = new Set<string>();

/**
 * What the session made, floating over the end of its transcript, right above
 * the message box. Only the pills have a surface: the conversation scrolls
 * under them. Null while there is nothing, so the transcript keeps its room.
 */
export function useSessionMadeRow(projectId: string, sessionId: string, live: boolean) {
  const t = useTranslations('botPage.chat.session');
  const { artifacts, output } = useSessionMade(projectId, sessionId, live);
  const [, redraw] = useState(0);
  const pills = [
    ...artifacts.slice(0, 1).map((artifact) => ({ key: artifact.artifact_id, name: artifact.title, node: <ArtifactPill artifact={artifact} /> })),
    ...(['images', 'files'] as const)
      .filter((kind) => output[kind].length > 0)
      .map((kind) => ({ key: kind, name: t(kind, { count: output[kind].length }), node: <FilesPill kind={kind} paths={output[kind]} projectId={projectId} sessionId={sessionId} /> })),
  ].filter((pill) => !hidden.has(`${sessionId}:${pill.key}`));
  if (pills.length === 0) return null;
  return (
    <div data-testid="session-made-row" className="flex max-w-full min-w-0 items-center justify-center gap-1.5 px-3">
      {pills.map((pill) => (
        <div key={pill.key} className={cn(RAISED_SURFACE_CLASS, 'pointer-events-auto flex h-7 min-w-0 items-center gap-1 rounded-full pr-1 pl-2.5')}>
          {pill.node}
          <button
            type="button"
            aria-label={t('hide', { name: pill.name })}
            onClick={() => {
              hidden.add(`${sessionId}:${pill.key}`);
              redraw((n) => n + 1);
            }}
            className="text-muted-foreground/70 hover:text-foreground focus-visible:ring-ring duration-fast hit-area-2 flex size-5 shrink-0 items-center justify-center rounded-full outline-none transition-colors focus-visible:ring-2 [&_svg]:size-3"
          >
            <Close />
          </button>
        </div>
      ))}
    </div>
  );
}
