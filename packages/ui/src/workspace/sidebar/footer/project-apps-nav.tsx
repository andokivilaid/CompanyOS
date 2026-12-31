'use client';

import { uiRoutes } from '../../../lib/routes';
import { NAV_ROW_ACTION_CLASS, ProjectNavRow } from '../../../internal/layout/project-nav-row';

import { useTranslations } from '../../../i18n';
import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { useProjectCan } from '../../../internal/lib/use-project-can';
import { useCallback, type ReactNode } from 'react';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { listApps, listArtifactFolders, listArtifacts } from '@kortix/sdk';
import { contract, qk, useArtifactMutations, useFeatureFlag, useProjectApps } from '@kortix/sdk/react';
import { CardsThreeIcon, GlobeSimpleIcon, PlusIcon } from '@phosphor-icons/react';
import { cn } from '../../../lib/utils';
import { HoverPrefetchLink } from '../../../internal/components/hover-prefetch-link';
import { useUiPathname, useUiRouter } from '../../../providers/ui-provider';
import { Button } from '../../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../../primitives/dropdown-menu';
import Hint from '../../../primitives/hint';
import { BLANK_WORKBOOK_FILE, blankWorkbookBase64 } from '../../../files/blank-workbook';
import { KIND_GLYPH } from '../../../primitives/kind-glyphs';
import { errorToast } from '../../../primitives/toast';
import { useIsMobile } from '../../../internal/hooks';
import { useSidebar } from '../../../primitives/sidebar';

/**
 * The Apps row shows to a caller who can deploy an App, or while the project
 * has an App they can open. Nothing shows until the answers land, so the row
 * never appears and then vanishes.
 */
export function useAppsRowVisible(projectId: string | undefined): boolean {
  const canDeploy = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_DEPLOY);
  const apps = useProjectApps(projectId);
  if (canDeploy.allowed === true) return true;
  if (canDeploy.isLoading) return false;
  return (apps.data?.length ?? 0) > 0;
}

/** `pathname` is `href` or a page under it. */
function under(pathname: string | null, href: string): boolean {
  return !!pathname && (pathname === href || pathname.startsWith(`${href}/`));
}

/** Matches `LibraryView`'s default `useArtifacts(projectId, { scope: 'all', limit: 200 })` cache key. */
const LIBRARY_ARTIFACT_FILTER = { scope: 'all', limit: 200 } as const;
const LIBRARY_ARTIFACT_FILTER_KEY = JSON.stringify(LIBRARY_ARTIFACT_FILTER);

function prefetchProjectApps(queryClient: QueryClient, projectId: string): void {
  void queryClient.prefetchQuery({
    queryKey: qk.project.apps(projectId),
    queryFn: () => listApps(projectId),
    ...contract('inventory'),
  });
}

function prefetchProjectArtifacts(queryClient: QueryClient, projectId: string): void {
  void queryClient.prefetchQuery({
    queryKey: qk.project.artifactList(projectId, LIBRARY_ARTIFACT_FILTER_KEY),
    queryFn: () => listArtifacts(projectId, LIBRARY_ARTIFACT_FILTER),
    ...contract('inventory'),
  });
  void queryClient.prefetchQuery({
    queryKey: [...qk.project.artifacts(projectId), 'folders'],
    queryFn: () => listArtifactFolders(projectId),
    ...contract('inventory'),
  });
}

/** The Apps row, to `/apps`, which lists the project's Apps. */
export function ProjectAppsNavItem({ projectId }: { projectId: string }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const pathname = useUiPathname();
  const queryClient = useQueryClient();
  const visible = useAppsRowVisible(projectId);
  const prefetchApps = useCallback(() => {
    if (!projectId) return;
    prefetchProjectApps(queryClient, projectId);
  }, [projectId, queryClient]);
  const href = projectId ? uiRoutes().apps(projectId) : null;
  if (!href || !visible) return null;
  const label = tI18nComplete.raw('text89dd748442c1');
  return (
    <ProjectNavRow active={under(pathname, href)} label={label} href={href} prefetch onIntent={prefetchApps}>
      <span className="shrink-0">
        <GlobeSimpleIcon />
      </span>
      {label}
    </ProjectNavRow>
  );
}

/** The Artifacts row shows when the `artifacts` flag is on. */
export function useArtifactsRowVisible(projectId: string | undefined): boolean {
  const artifactsOn = useFeatureFlag(projectId ?? '', 'artifacts').enabled === true;
  return !!projectId && artifactsOn;
}

/** The Artifacts row, to `/artifacts`, where the project has Artifacts. */
export function ProjectArtifactsNavItem({ projectId }: { projectId: string }) {
  const t = useTranslations('artifacts');
  const pathname = useUiPathname();
  const queryClient = useQueryClient();
  const visible = useArtifactsRowVisible(projectId);
  const prefetchArtifacts = useCallback(() => {
    if (!projectId) return;
    prefetchProjectArtifacts(queryClient, projectId);
  }, [projectId, queryClient]);
  const href = projectId ? uiRoutes().artifacts(projectId) : null;
  if (!href || !visible) return null;
  const label = t('title');
  return (
    <ProjectNavRow
      active={under(pathname, href)}
      label={label}
      href={href}
      prefetch
      onIntent={prefetchArtifacts}
      action={<ArtifactCreateMenu projectId={projectId} href={href} />}
    >
      <span className="shrink-0">
        <CardsThreeIcon />
      </span>
      {label}
    </ProjectNavRow>
  );
}

interface SidebarPageButtonProps {
  projectId: string;
  href: string;
  /** Called after the click (mobile closes the sheet). */
  onNavigate?: () => void;
}

/** One page's icon in the sidebar's bottom bar: its name is the tooltip and the accessible name. */
function SidebarPageButton({ href, label, icon, onIntent, onNavigate }: Omit<SidebarPageButtonProps, 'projectId'> & {
  label: string;
  icon: ReactNode;
  onIntent: () => void;
}) {
  const current = under(useUiPathname(), href);
  return (
    <Hint side="top" label={label}>
      <Button asChild variant="ghost" size="icon" className={cn('text-muted-foreground hover:text-foreground shrink-0', current && 'text-foreground')}>
        <HoverPrefetchLink
          href={href}
          prefetch
          aria-label={label}
          aria-current={current ? 'page' : undefined}
          onPointerEnter={onIntent}
          onFocus={onIntent}
          onClick={onNavigate}
        >
          {icon}
        </HoverPrefetchLink>
      </Button>
    </Hint>
  );
}

/**
 * Apps in the sidebar's bottom icon bar, where the sidebar is the Agents and has
 * no Apps row. Its host shows it where `useAppsRowVisible` does.
 */
export function SidebarAppsButton({ projectId, ...props }: SidebarPageButtonProps) {
  const label = useTranslations('hardcodedUi.i18nComplete').raw('text89dd748442c1');
  const queryClient = useQueryClient();
  return <SidebarPageButton {...props} label={label} icon={<GlobeSimpleIcon />} onIntent={() => prefetchProjectApps(queryClient, projectId)} />;
}

/**
 * Artifacts in the sidebar's bottom icon bar, where the sidebar is the Agents and
 * has no Artifacts row. Its host shows it where `useArtifactsRowVisible` does.
 */
export function SidebarArtifactsButton({ projectId, ...props }: SidebarPageButtonProps) {
  const label = useTranslations('artifacts')('title');
  const queryClient = useQueryClient();
  return <SidebarPageButton {...props} label={label} icon={<CardsThreeIcon />} onIntent={() => prefetchProjectArtifacts(queryClient, projectId)} />;
}

/**
 * Making a blank doc or sheet, as the Artifacts page's Create does: it is made, then `go`
 * opens it. `allowed` is false where that Create shows nothing (the editors off, or no
 * artifact write). Slides are the Artifacts page's own (`?create=deck`).
 */
export function useArtifactCreate(projectId: string, go: (to: string) => void) {
  const tArtifacts = useTranslations('artifacts');
  const { create } = useArtifactMutations(projectId);
  const canWrite = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_ARTIFACT_WRITE).allowed === true;
  const newDoc = async () => {
    try {
      // An empty doc, as the page's Create makes it: its page shows "Title" and "Start typing".
      const a = await create.mutateAsync({ files: { 'index.md': { content: '\n' } } });
      go(`${uiRoutes().artifacts(projectId)}/${a.artifact_id}`);
    } catch {
      errorToast(tArtifacts('docCreateFailed'));
    }
  };
  const newSheet = async () => {
    try {
      // An empty workbook, opened at once: its page offers Ask Kortix and the imports.
      const a = await create.mutateAsync({
        title: tArtifacts('untitledSheet'),
        files: { [BLANK_WORKBOOK_FILE]: { content_base64: await blankWorkbookBase64() } },
      });
      go(`${uiRoutes().artifacts(projectId)}/${a.artifact_id}`);
    } catch {
      errorToast(tArtifacts('sheetCreateFailed'));
    }
  };
  return { allowed: canWrite, pending: create.isPending, newDoc, newSheet };
}

/**
 * The Artifacts row's "+": the Create menu of the Artifacts page, from the sidebar. A doc, a
 * sheet and slides (a blank deck) open at once, empty. It shows where the Artifacts page's
 * Create makes them: the editors on and artifact write allowed. With neither, there is no "+".
 * The last row opens the Artifacts page.
 */
export function ArtifactCreateMenu({
  projectId,
  href,
  header = false,
}: {
  projectId: string;
  href: string;
  /** In the rail panel's title row: an always-visible ghost `icon` button, like the row's other actions. */
  header?: boolean;
}) {
  const tApps = useTranslations('appsList');
  const tArtifacts = useTranslations('artifacts');
  const router = useUiRouter();
  const isMobile = useIsMobile();
  const { setOpenMobile } = useSidebar();
  const go = (to: string) => {
    if (isMobile) setOpenMobile(false);
    router.push(to);
  };
  const { allowed, pending, newDoc, newSheet } = useArtifactCreate(projectId, go);
  if (!allowed) return null;
  const DocGlyph = KIND_GLYPH.doc;
  const SheetGlyph = KIND_GLYPH.sheet;
  const DeckGlyph = KIND_GLYPH.slides;
  const label = tApps('createMenu');
  return (
    <DropdownMenu>
      <Hint side="top" label={label}>
        <DropdownMenuTrigger asChild>
          <Button
            variant={header ? 'ghost' : 'secondary'}
            size={header ? 'icon' : 'icon-xs'}
            aria-label={label}
            aria-busy={pending || undefined}
            data-testid="sidebar-artifact-create"
            className={header ? 'text-muted-foreground hover:text-foreground' : NAV_ROW_ACTION_CLASS}
          >
            <PlusIcon className={header ? 'size-4' : undefined} />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="start" side="right">
        <DropdownMenuItem onSelect={() => void newDoc()} disabled={pending}>
          <DocGlyph /> {tApps('kind.doc')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void newSheet()} disabled={pending}>
          <SheetGlyph /> {tApps('kind.sheet')}
        </DropdownMenuItem>
        {/* The deck's blank file is the web app's: its Artifacts page makes it (`?create=deck`) and opens it. */}
        <DropdownMenuItem onSelect={() => go(`${href}?create=deck`)} disabled={pending}>
          <DeckGlyph /> {tApps('kind.slides')}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => go(href)}>
          <CardsThreeIcon /> {tArtifacts('title')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
