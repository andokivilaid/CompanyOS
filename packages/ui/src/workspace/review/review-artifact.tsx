'use client';

import { GitDiffIcon, InfoIcon } from '@phosphor-icons/react';
import { useState, type ReactNode } from 'react';
import { ArtifactPreviewBody, useShownArtifact } from '../../artifacts/artifact-session';
import { parseArtifactUrl } from '../../artifacts/frame-policy';
import { useLocalizedUiCatalog } from '../../i18n/ui-catalog/use-localized-ui-catalog';
import { artifactKindOf, KIND_GLYPH } from '../../primitives/kind-glyphs';
import { Skeleton } from '../../primitives/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../primitives/tabs';

const COPY = {
  changes: 'Changes',
  artifact: 'Artifact',
  unavailable: 'This artifact is not available to you.',
} as const;

export function reviewArtifactUrl(url: string | undefined, projectId: string) {
  if (!url || !projectId || typeof window === 'undefined') return null;
  const parsed = URL.canParse(url, window.location.origin) ? new URL(url, window.location.origin) : null;
  if (!parsed || parsed.origin !== window.location.origin || parsed.search || parsed.hash) return null;
  return parseArtifactUrl(parsed.href)?.projectId === projectId.toLowerCase() ? parsed.href : null;
}

type Props = {
  url: string | null;
  children: ReactNode;
  risk: ReactNode;
  /** The first tab's name when the item is not a change. */
  firstTab?: string;
};

export function ReviewArtifact({ url, children, risk, firstTab }: Props) {
  if (!url) return <>{children}</>;
  return <ArtifactTabs url={url} risk={risk} firstTab={firstTab}>{children}</ArtifactTabs>;
}

function ArtifactTabs({ url, children, risk, firstTab }: Props & { url: string }) {
  const [view, setView] = useState('artifact');
  const { artifact, failed } = useShownArtifact(url);
  const copy = useLocalizedUiCatalog(COPY);
  const Glyph = KIND_GLYPH[artifact ? artifactKindOf(artifact) : 'page'];
  const name = artifact?.title || artifact?.entry || copy.artifact;

  return (
    <Tabs value={view} onValueChange={setView} className="flex min-h-0 min-w-0 flex-1 flex-col gap-0">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
        <TabsList variant="secondary" size="sm" className="min-w-0 max-w-full">
          <TabsTrigger value="changes" className="flex-none gap-1.5">
            {firstTab ? <InfoIcon className="size-4" /> : <GitDiffIcon className="size-4" />}
            {firstTab ?? copy.changes}
          </TabsTrigger>
          <TabsTrigger value="artifact" title={name} className="min-w-0 flex-initial gap-1.5">
            <Glyph className="size-4 shrink-0" />
            <span className="truncate">{name}</span>
          </TabsTrigger>
        </TabsList>
        {view === 'artifact' && risk}
      </div>
      <TabsContent forceMount value="artifact" className="relative min-h-0 flex-1 overflow-hidden">
        {artifact ? (
          <ArtifactPreviewBody artifact={artifact} keepFocus />
        ) : failed ? (
          <p role="status" className="text-muted-foreground p-6 text-sm">{copy.unavailable}</p>
        ) : (
          <Skeleton aria-busy className="absolute inset-0 rounded-none" />
        )}
      </TabsContent>
      <TabsContent forceMount value="changes" className="min-h-0 flex-1 overflow-y-auto">
        {children}
      </TabsContent>
    </Tabs>
  );
}
