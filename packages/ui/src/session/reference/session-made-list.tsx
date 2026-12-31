'use client';

import type { MadeItem } from './session-made';
import { CheckIcon, ImageIcon } from '@phosphor-icons/react';
import { useMemo, useState, type ReactNode } from 'react';

import { downloadTarget } from '../../files/actions/file-operations';
import { sessionFileLink } from '../../files/actions/file-paths';
import { workspaceFileSource } from '../../files/runtime/file-source';
import { useSessionFileSource } from '../../files/runtime/session-file-source';
import type { FileSource } from '../../files/viewer/file-source';
import { useLocale, useTranslations } from '../../i18n';
import { openInChatSidePanel } from '../../internal/stores/chat-side-panel-store';
import { openFileOverPage } from '../../internal/stores/file-over-page-store';
import { postedFileOwner, useFilePreviewStore, type FileOwner } from '../../internal/stores/file-preview-store';
import { FileTypeIcon } from '../../icons/file-type-icon';
import { cn } from '../../lib/utils';
import { timeAgo } from '../../internal/lib/relative-time';
import {
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandPopover,
  CommandPopoverContent,
  CommandPopoverTrigger,
} from '../../primitives/command';
import { KIND_GLYPH, artifactKindOf } from '../../primitives/kind-glyphs';
import { useUiRouter } from '../../providers/ui-provider';
import { MediaViewer, type MediaSource, type MediaViewerItem } from '../media/media-viewer';
import { useFileImage } from '../media/use-file-image';

export const artifactPageUrl = (artifact: { project_id: string; artifact_id: string }) => `/workspaces/${artifact.project_id}/artifacts/${artifact.artifact_id}`;

/** The icon of what was made: its kind, as in the library. */
export function MadeGlyph({ item, className }: { item: MadeItem; className?: string }) {
  if (!item.artifact) return <FileTypeIcon name={item.path} className={cn('size-4', className)} />;
  const Glyph = KIND_GLYPH[artifactKindOf(item.artifact)];
  return <Glyph aria-hidden className={className} />;
}

/** Opens one in the window over the page beside its session's chat; where the page has none, as a link to it opens. */
export function useOpenMade(from: FileOwner) {
  const router = useUiRouter();
  return (item: MadeItem) => {
    if (item.artifact) {
      const url = artifactPageUrl(item.artifact);
      if (openFileOverPage({ target: { kind: 'artifact', url }, from })) return;
      if (!openInChatSidePanel({ kind: 'artifact', url })) router.push(url);
      return;
    }
    const owner = postedFileOwner(item.path, from);
    if (openFileOverPage({ target: { kind: 'file', path: item.path, ...(owner ? { owner } : {}) }, from })) return;
    useFilePreviewStore.getState().openPreview(item.path, undefined, undefined, owner);
  };
}

/** The pictures of a session in the full view; `open` null: closed. */
export function MadeImages({ from, images, open, onOpenChange }: { from: FileOwner; images: readonly string[]; open: string | null; onOpenChange: (path: string | null) => void }) {
  const sourceOf = useSourceOf(from);
  const items = images.map((path): MediaViewerItem => {
    const source = sourceOf(path);
    const name = path.split('/').pop() || path;
    const owner = postedFileOwner(path, from);
    return {
      key: path,
      name,
      kind: 'image',
      path,
      source: (draw) => <Picture key={source.id} source={source} path={path}>{draw}</Picture>,
      onDownload: () => downloadTarget({ path, name, source, link: owner ? sessionFileLink(owner, path) : null }),
    };
  });
  return <MediaViewer items={items} openKey={open} onOpenKeyChange={onOpenChange} />;
}

/** A `/workspace` file is on the computer of its session; a Drive file is the page's own read. */
function useSourceOf(from: FileOwner) {
  const { projectId, sessionId } = from;
  const own = useSessionFileSource(useMemo(() => ({ projectId, sessionId }), [projectId, sessionId]), 'skip');
  return (path: string): FileSource => (postedFileOwner(path, from) ? own : workspaceFileSource);
}

function Picture({ source, path, children }: { source: FileSource; path: string; children: (source: MediaSource) => ReactNode }) {
  return children(useFileImage(source, path, true));
}

/**
 * Everything a session made behind one button: its artifacts and files by name,
 * then its pictures. The same list above the message box and in the window.
 */
export function MadePicker({ from, items, images, current, children, side, align }: {
  from: FileOwner;
  items: readonly MadeItem[];
  images: readonly string[];
  /** The item on screen. */
  current?: string;
  /** The button. */
  children: React.ReactElement;
  side: 'top' | 'bottom';
  align: 'center' | 'end';
}) {
  const t = useTranslations('botPage.made');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [picture, setPicture] = useState<string | null>(null);
  const openMade = useOpenMade(from);
  const sourceOf = useSourceOf(from);
  const locale = useLocale();
  const words = query.trim().toLowerCase();
  const found = words ? items.filter((item) => item.name.toLowerCase().includes(words)) : items;
  const pictures = words ? images.filter((path) => (path.split('/').pop() ?? '').toLowerCase().includes(words)) : images;
  const change = (next: boolean) => {
    setOpen(next);
    if (!next) setQuery('');
  };
  return (
    <>
      <CommandPopover open={open} onOpenChange={change}>
        <CommandPopoverTrigger>{children}</CommandPopoverTrigger>
        <CommandPopoverContent side={side} align={align} defaultValue={current} className="w-[min(20rem,calc(100vw-1.5rem))]">
          <CommandInput compact placeholder={t('search')} value={query} onValueChange={setQuery} />
          <CommandList data-testid="session-made-list" className="max-h-[min(22rem,50dvh)]">
            {found.length > 0 ? (
              <CommandGroup forceMount>
                {found.map((item) => (
                  <CommandItem
                    key={item.key}
                    value={item.key}
                    aria-current={item.key === current || undefined}
                    onSelect={() => {
                      change(false);
                      openMade(item);
                    }}
                  >
                    <MadeGlyph item={item} />
                    <span title={item.name} className="min-w-0 flex-1 truncate">{item.name}</span>
                    {item.key === current ? (
                      <CheckIcon className="text-foreground" />
                    ) : item.at ? (
                      <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{timeAgo(item.at, locale)}</span>
                    ) : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}
            {pictures.length > 0 ? (
              <CommandGroup forceMount heading={t('images')} className="[&_[cmdk-group-heading]]:!tracking-normal [&_[cmdk-group-items]]:grid [&_[cmdk-group-items]]:grid-cols-4 [&_[cmdk-group-items]]:gap-1.5 [&_[cmdk-group-items]]:p-1.5">
                {pictures.map((path) => {
                  const source = sourceOf(path);
                  const name = path.split('/').pop() || path;
                  return (
                    <CommandItem
                      key={path}
                      value={path}
                      aria-label={name}
                      title={name}
                      className="bg-muted aspect-square justify-center overflow-hidden p-0 [&:not([data-nav=pointer]_*)]:data-[selected=true]:ring-ring [&:not([data-nav=pointer]_*)]:data-[selected=true]:ring-2"
                      onSelect={() => {
                        change(false);
                        setPicture(path);
                      }}
                    >
                      <Picture key={source.id} source={source} path={path}>
                        {({ src }) =>
                          src ? (
                            // eslint-disable-next-line @next/next/no-img-element -- a blob URL of the session's own file
                            <img src={src} alt="" draggable={false} className="size-full object-cover" />
                          ) : (
                            <ImageIcon aria-hidden />
                          )
                        }
                      </Picture>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            ) : null}
            {found.length + pictures.length === 0 ? <p className="text-muted-foreground py-6 text-center text-xs">{t('noMatch')}</p> : null}
          </CommandList>
        </CommandPopoverContent>
      </CommandPopover>
      <MadeImages from={from} images={images} open={picture} onOpenChange={setPicture} />
    </>
  );
}
