'use client';

import type { Artifact } from '@kortix/sdk';
import { useArtifacts } from '@kortix/sdk/react';
import { PlusIcon, UploadSimpleIcon } from '@phosphor-icons/react';
import { useMemo, useState } from 'react';

import { ArtifactGalleryThumb } from '../../artifacts/artifact-session';
import { useLoadReveal } from '../../customize/shared/capability-skeleton';
import { useLocale, useTranslations } from '../../i18n';
import { agentDisplayName } from '../../internal/components/agent-mark';
import { relativeTime } from '../../internal/lib/relative-time';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import { InlineMeta, InlineMetaTime } from '../../primitives/inline-meta';
import { artifactKindOf, KIND_GLYPH } from '../../primitives/kind-glyphs';
import { useUiRouter } from '../../providers/ui-provider';
import { useArtifactCreate } from '../sidebar/footer/project-apps-nav';
import { useAgentPanel, usePanelView } from './agent-panel-context';
import { GALLERY_PAGE, GalleryCard, PanelGallery } from './agent-panel-gallery';
import { PanelListEmpty, PanelListFailed, PanelToolbar } from './agent-panel-toolbar';
import { itemTab } from './bot-panel-tabs';

/** Newest change first (pure). */
const newest = (artifacts: readonly Artifact[]) => [...artifacts].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));

/** What one Agent published: its own, or made by a session of the chat. Newest change first (pure). */
export function agentArtifacts(artifacts: readonly Artifact[], agentName: string, sessionIds: ReadonlySet<string>): Artifact[] {
  return newest(artifacts.filter((item) => item.agent === agentName || (!!item.created_by_session_id && sessionIds.has(item.created_by_session_id))));
}

const KINDS = ['doc', 'sheet', 'slides', 'page', 'pdf', 'canvas'] as const;

/** The Artifacts section: what this Agent published, or every Agent, each with its live first page. */
export function BotPanelArtifacts() {
  const t = useTranslations('botPage.panel');
  const tArtifacts = useTranslations('artifacts');
  const tApps = useTranslations('appsList');
  const locale = useLocale();
  const { projectId, agentName, sessions, open } = useAgentPanel();
  const view = usePanelView('artifacts');
  const [shown, setShown] = useState(GALLERY_PAGE);
  const read = useArtifacts(projectId, { scope: 'all' });
  const reveal = useLoadReveal(!read.data);
  const scoped = useMemo(
    () => (view.scope === 'all' ? newest(read.data ?? []) : agentArtifacts(read.data ?? [], agentName, new Set(sessions.map((session) => session.session_id)))),
    [read.data, view.scope, agentName, sessions],
  );
  const listed = scoped.filter((item) => (view.filter === 'all' || artifactKindOf(item) === view.filter) && item.title.toLowerCase().includes(view.needle));
  const kinds = new Set(scoped.map(artifactKindOf));
  // Only the kinds there are.
  const options = KINDS.filter((kind) => kinds.has(kind) || kind === view.filter).map((kind) => ({ id: kind, label: tApps(`tabs.${kind}`) }));
  return (
    <>
      <PanelToolbar section="artifacts" search={tArtifacts('search')} filter={{ label: t('filter.kind'), all: t('filter.allKinds'), options }}>
        <NewArtifact />
      </PanelToolbar>
      {!read.data && read.isError ? (
        <PanelListFailed title={t('artifactsFailed')} onRetry={() => void read.refetch()} />
      ) : read.data && listed.length === 0 ? (
        <PanelListEmpty section="artifacts">{t('noArtifacts')}</PanelListEmpty>
      ) : (
        <PanelGallery label={t('tab.artifacts')} reveal={reveal} more={listed.length > shown ? () => setShown((count) => count + GALLERY_PAGE) : undefined}>
          {read.data
            ? listed.slice(0, shown).map((item) => {
                const Glyph = KIND_GLYPH[artifactKindOf(item)];
                const target = { kind: 'artifact', id: item.artifact_id } as const;
                return (
                  <GalleryCard
                    key={item.artifact_id}
                    href={`/workspaces/${projectId}/artifacts/${item.artifact_id}`}
                    title={item.title}
                    glyph={<Glyph />}
                    preview={<ArtifactGalleryThumb url={`/workspaces/${projectId}/artifacts/${item.artifact_id}`} />}
                    meta={
                      <InlineMeta className="flex-nowrap">
                        {view.scope === 'all' && item.agent ? <span className="truncate">{agentDisplayName(item.agent)}</span> : null}
                        <InlineMetaTime date={item.updated_at}>{relativeTime(item.updated_at, locale)}</InlineMetaTime>
                      </InlineMeta>
                    }
                    pin={{ ...target, label: item.title }}
                    onOpen={() => open(itemTab({ ...target, title: item.title }))}
                  />
                );
              })
            : null}
        </PanelGallery>
      )}
    </>
  );
}

/** Makes a doc or a sheet and opens it in a tab. Slides and an import start on the Artifacts page. */
function NewArtifact() {
  const t = useTranslations('botPage.add');
  const tApps = useTranslations('appsList');
  const router = useUiRouter();
  const { projectId, open } = useAgentPanel();
  const href = uiRoutes().artifacts(projectId);
  const make = useArtifactCreate(projectId, (to) => open(itemTab({ kind: 'artifact', id: decodeURIComponent(to.split('/').pop()!), title: tApps('kind.doc') })));
  if (!make.allowed || !href) return null;
  const Doc = KIND_GLYPH.doc;
  const Sheet = KIND_GLYPH.sheet;
  const Deck = KIND_GLYPH.slides;
  return (
    <DropdownMenu>
      <Hint side="bottom" label={tApps('createMenu')}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={tApps('createMenu')} aria-busy={make.pending || undefined} className="text-muted-foreground hover:text-foreground">
            <PlusIcon />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => void make.newDoc()} disabled={make.pending}>
          <Doc /> {t('new', { kind: tApps('kind.doc') })}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void make.newSheet()} disabled={make.pending}>
          <Sheet /> {t('new', { kind: tApps('kind.sheet') })}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => router.push(`${href}?create=deck`)}>
          <Deck /> {t('new', { kind: tApps('kind.slides') })}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => router.push(`${href}?create=import`)}>
          <UploadSimpleIcon /> {t('import')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
