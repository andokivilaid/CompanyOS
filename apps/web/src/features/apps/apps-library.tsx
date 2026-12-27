'use client';

import type { App, Artifact, ArtifactKind } from '@kortix/sdk';
import { artifactKindOf } from '@kortix/ui/kind-glyphs';
import {
  AppWindowIcon,
  BrowserIcon,
  ShapesIcon,
  FilePdfIcon,
  FileTextIcon,
  PresentationChartIcon,
  SquaresFourIcon,
  TableIcon,
  type Icon,
} from '@phosphor-icons/react';

/**
 * The library (`/apps`, named Library) shows everything agents make: the
 * Apps they deploy and the artifacts they publish, one gallery with a tab per
 * kind. A PDF is a document: it sits under Docs and keeps its own label.
 */
export type { ArtifactKind };
export const LIBRARY_TABS = ['all', 'doc', 'slides', 'sheet', 'page', 'canvas', 'app'] as const;
export type LibraryTab = (typeof LIBRARY_TABS)[number];

/** What one card or row shows: an App, or an artifact of one kind. */
export type LibraryKind = ArtifactKind | 'app';
export type LibraryItem = { type: 'app'; app: App } | { type: 'artifact'; artifact: Artifact; kind: ArtifactKind };

/** One glyph per kind, the same in the empty states, the list rows and the Create menu. */
export const KIND_ICON: Record<LibraryKind, Icon> = {
  app: AppWindowIcon,
  doc: FileTextIcon,
  pdf: FilePdfIcon,
  slides: PresentationChartIcon,
  sheet: TableIcon,
  page: BrowserIcon,
  canvas: ShapesIcon,
};

/** The glyph a tab's empty state draws: its kind's, and the grid for All. */
export const TAB_ICON: Record<LibraryTab, Icon> = { ...KIND_ICON, all: SquaresFourIcon };

/** The picked tab takes the default button's fill; the rest stay transparent. Shared by `/apps` and `/apps/new`. */
export const LIBRARY_TAB_ACTIVE = 'data-[state=active]:bg-action data-[state=active]:text-action-foreground';

/** The artifact's kind: one derivation for the library and the chat's artifact links (`artifactKindOf`). */
export function artifactKind(artifact: Artifact): ArtifactKind {
  return artifactKindOf(artifact);
}

export function itemKind(item: LibraryItem): LibraryKind {
  return item.type === 'app' ? 'app' : item.kind;
}

/** The tab an item is listed under: its kind's, and Docs for a PDF. */
export function itemTab(item: LibraryItem): Exclude<LibraryTab, 'all'> {
  const kind = itemKind(item);
  return kind === 'pdf' ? 'doc' : kind;
}

export function itemName(item: LibraryItem): string {
  return item.type === 'app' ? item.app.name : item.artifact.title;
}

export function itemKey(item: LibraryItem): string {
  return item.type === 'app' ? `app:${item.app.app_id}` : `artifact:${item.artifact.artifact_id}`;
}

export function itemTimes(item: LibraryItem): { created: string; updated: string } {
  const source = item.type === 'app' ? item.app : item.artifact;
  return { created: source.created_at, updated: source.updated_at };
}
