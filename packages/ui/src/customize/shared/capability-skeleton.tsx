'use client';

import { useState } from 'react';

import { Skeleton } from '../../primitives/skeleton';
import { SETTINGS_ROW_GROUP_CLASS } from '../../primitives/settings-row';
import {
  SETTINGS_PAGE_COLUMN_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
  useSettingsPageTitle,
} from '../../primitives/settings-section-header';
import { cn } from '../../internal/lib/utils';
import { useUiPathname } from '../../providers/ui-provider';
import { isWideSettingsPage, resolveSettingsTarget, settingsPageTabs } from '../../workspace/admin/simple-settings';
import { ProjectFilesSkeleton } from '../../workspace/layout/project-files-skeleton';

import { CatalogGridSkeleton } from './catalog/catalog-grid';

/**
 * The loading shapes of Workspace settings. Each one draws the frame its
 * loaded section draws, so the content paints in place:
 *
 *  - `form`: grouped rows, label left and control right (`SettingsRowGroup`).
 *  - `grid`: the catalog card grid (Agents, Skills).
 *  - `list`: one bordered list of rows (Secrets, Triggers, Connectors).
 *  - `tabs`: a tab strip over a list (Models).
 *  - `files`: the repository browser, full width (Code).
 *
 * `SkeletonBar` sets `py-0`: the `Skeleton` primitive carries `py-4`, which
 * makes a bar with a smaller height 32px tall.
 */
export type SectionSkeletonShape = 'form' | 'grid' | 'list' | 'tabs' | 'files';

function SkeletonBar({ className }: { className?: string }) {
  return <Skeleton className={cn('rounded-md py-0 motion-reduce:animate-none', className)} />;
}

const LABEL_WIDTHS = ['w-32', 'w-44', 'w-28', 'w-40', 'w-36', 'w-24'];
const HELP_WIDTHS = ['w-64', 'w-52', 'w-72', 'w-48', 'w-60', 'w-56'];
const NAME_WIDTHS = ['w-40', 'w-56', 'w-32', 'w-48', 'w-36', 'w-52'];

/** Rows inside the same group container as `SettingsRowGroup`: a label and its help line left, a control right. */
export function SettingsRowsSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div className={SETTINGS_ROW_GROUP_CLASS} aria-hidden data-slot="settings-rows-skeleton">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-4 px-4 py-3">
          <div className="flex min-w-0 flex-1 flex-col gap-2 py-0.5">
            <SkeletonBar className={cn('h-3.5', LABEL_WIDTHS[i % LABEL_WIDTHS.length])} />
            <SkeletonBar className={cn('h-3', HELP_WIDTHS[i % HELP_WIDTHS.length])} />
          </div>
          <SkeletonBar className="h-[29px] w-48 shrink-0 rounded-lg" />
        </div>
      ))}
    </div>
  );
}

/** Rows of a bordered list or table: an icon, a name, a meta value and a trailing value. */
export function ListRowsSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div
      className="bg-popover divide-border divide-y overflow-hidden rounded-lg border"
      aria-hidden
      data-slot="list-rows-skeleton"
    >
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex min-h-12 items-center gap-3 px-4 py-2">
          <SkeletonBar className="size-6 shrink-0" />
          <SkeletonBar className={cn('h-3.5', NAME_WIDTHS[i % NAME_WIDTHS.length])} />
          <span className="flex-1" />
          <SkeletonBar className="hidden h-3 w-24 sm:block" />
          <SkeletonBar className="h-3 w-12" />
        </div>
      ))}
    </div>
  );
}

/**
 * Rows of a list inside the keyline card (`SETTINGS_ROW_GROUP_CLASS`): a name
 * and its meta line left, a trailing value right. The loading frame of a
 * settings list drawn in that card (API keys, OAuth apps, Secrets): `rowClassName`
 * takes the loaded row's height, so each row paints in place.
 */
export function KeylineListSkeleton({
  rows = 3,
  rowClassName = 'min-h-16',
  trailing = true,
  leading = false,
}: {
  rows?: number;
  rowClassName?: string;
  /** The loaded rows end in a value (a time, an audience); false: only the name block. */
  trailing?: boolean;
  /** The loaded rows start with a logo or avatar tile (`size-8`). */
  leading?: boolean;
}) {
  return (
    <div className={SETTINGS_ROW_GROUP_CLASS} aria-hidden data-slot="keyline-list-skeleton">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className={cn('flex items-center gap-4 px-4 py-3', leading && 'gap-3', rowClassName)}>
          {leading ? <SkeletonBar className="size-8 shrink-0 rounded-lg" /> : null}
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <SkeletonBar className={cn('h-3.5', NAME_WIDTHS[i % NAME_WIDTHS.length])} />
            <SkeletonBar className={cn('h-3', HELP_WIDTHS[i % HELP_WIDTHS.length])} />
          </div>
          {trailing ? <SkeletonBar className="hidden h-3 w-24 shrink-0 sm:block" /> : null}
        </div>
      ))}
    </div>
  );
}

/** A count that is not known yet ("3 keys"), at the height of the heading text it stands in for. */
export function CountSkeleton({ className }: { className?: string }) {
  return (
    <span className="inline-flex h-5 items-center align-middle" aria-hidden data-slot="count-skeleton">
      <SkeletonBar className={cn('h-3.5 w-14', className)} />
    </span>
  );
}

/** The body of one shape, without the page header. */
export function SectionBodySkeleton({ shape }: { shape: SectionSkeletonShape }) {
  if (shape === 'grid') return <CatalogGridSkeleton count={6} />;
  if (shape === 'list') return <ListRowsSkeleton />;
  if (shape === 'tabs') {
    return (
      <div className="space-y-5" aria-hidden>
        <div className="flex items-center gap-2">
          <SkeletonBar className="h-7 w-20 rounded-lg" />
          <SkeletonBar className="h-7 w-24 rounded-lg" />
          <SkeletonBar className="h-7 w-16 rounded-lg" />
        </div>
        <ListRowsSkeleton rows={5} />
      </div>
    );
  }
  return (
    <div className="space-y-8" aria-hidden>
      <SettingsRowsSkeleton rows={3} />
      <div className="space-y-3">
        <SkeletonBar className="h-3.5 w-24" />
        <SettingsRowsSkeleton rows={4} />
      </div>
    </div>
  );
}

interface SectionFrame {
  shape: SectionSkeletonShape;
  /** The column width of the loaded section. */
  width: 'max-w-2xl' | 'max-w-3xl' | 'max-w-5xl';
  /** The loaded header draws a description line. */
  description: boolean;
  /** The loaded header draws search or an action on the right. */
  action: boolean;
}

const FORM: SectionFrame = { shape: 'form', width: 'max-w-2xl', description: true, action: false };
const LIST: SectionFrame = { shape: 'list', width: 'max-w-5xl', description: true, action: true };

/** Each `/admin/<section>` segment and the frame its loaded pane draws. */
const SECTION_FRAMES: Record<string, SectionFrame> = {
  general: FORM,
  'danger-zone': FORM,
  git: FORM,
  sandbox: { ...FORM, action: true },
  versions: FORM,
  'feature-flags': FORM,
  branding: FORM,
  plan: { ...FORM, width: 'max-w-3xl' },
  help: { ...FORM, width: 'max-w-3xl' },
  agents: { shape: 'grid', width: 'max-w-5xl', description: false, action: true },
  skills: { shape: 'grid', width: 'max-w-5xl', description: true, action: true },
  models: { shape: 'tabs', width: 'max-w-5xl', description: true, action: true },
  connectors: LIST,
  secrets: LIST,
  drives: LIST,
  triggers: LIST,
  events: LIST,
  repo: { shape: 'files', width: 'max-w-5xl', description: false, action: false },
  'api-keys': LIST,
  members: LIST,
  groups: LIST,
  roles: LIST,
  identity: LIST,
  audit: LIST,
  usage: LIST,
  evals: LIST,
  'eval-datasets': LIST,
  'eval-tasks': LIST,
  'eval-jobs': LIST,
};

/**
 * The frame every section shares, for a route that names none: the page
 * column, the header and a list body, which sits close to both a form and a
 * table.
 */
const NEUTRAL_FRAME: SectionFrame = { shape: 'list', width: 'max-w-5xl', description: true, action: false };

/** The frame of the section a Workspace settings path opens; the neutral frame for any other path. */
export function sectionSkeletonFrame(pathname: string | null | undefined): SectionFrame {
  // `/settings/<page>`: the page's first section, in the settings page's own column.
  const settings = /\/settings\/([^/?#]+)\/?$/.exec(pathname ?? '');
  const target = settings ? resolveSettingsTarget(settings[1]) : null;
  if (target) {
    const section = target.tab ?? settingsPageTabs(target.page)[0] ?? '';
    const frame = SECTION_FRAMES[section] ?? FORM;
    return { ...frame, width: isWideSettingsPage(target.page) ? 'max-w-5xl' : 'max-w-2xl' };
  }
  const match = /\/admin\/([^/?#]+)(\/[^?#]+)?/.exec(pathname ?? '');
  // A page below a section (one agent, one connector) draws its own detail layout.
  if (!match || match[2]) return NEUTRAL_FRAME;
  return SECTION_FRAMES[match[1]] ?? NEUTRAL_FRAME;
}

/**
 * The loading page of Workspace settings: the section's column, its header
 * and the body shape of the section being opened, read from the URL.
 *
 * Shared by `(capabilities)/loading.tsx` and `admin/loading.tsx` (the
 * navigation boundaries) and by `ProjectAdminDashboard` while the rail
 * settles and while a section's chunk loads. Inside the dashboard the rail
 * row's label is known (`useSettingsPageTitle`), so the title is real text;
 * elsewhere it is a bar.
 */
export function CapabilitiesSkeleton() {
  const frame = sectionSkeletonFrame(useUiPathname());
  const title = useSettingsPageTitle();
  if (frame.shape === 'files') return <ProjectFilesSkeleton settings />;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto" data-slot="capability-skeleton" aria-busy>
      <div className={SETTINGS_PAGE_COLUMN_CLASS}>
        <div className={cn('w-full', frame.width, frame.shape === 'form' ? 'space-y-8' : 'space-y-5')}>
          <header className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
            <div className="min-w-0 space-y-1">
              <div className="flex min-h-9 items-center">
                {title ? <h1 className={SETTINGS_PAGE_TITLE_CLASS}>{title}</h1> : <SkeletonBar className="h-5 w-32" />}
              </div>
              {frame.description ? (
                <div className="flex h-5 items-center" aria-hidden>
                  <SkeletonBar className="h-3.5 w-72 max-w-full" />
                </div>
              ) : null}
            </div>
            {frame.action ? <SkeletonBar className="h-9 w-full shrink-0 rounded-lg sm:w-64" /> : null}
          </header>
          <SectionBodySkeleton shape={frame.shape} />
        </div>
      </div>
    </div>
  );
}

export { useLoadReveal } from '../../primitives/load-reveal';
