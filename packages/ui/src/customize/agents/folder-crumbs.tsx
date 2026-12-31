'use client';

import { CaretRightIcon, FolderSimpleIcon } from '@phosphor-icons/react';

import { driveDisplayLabel } from '../../files/drives/drive-display-label';
import { useTranslations } from '../../i18n';
import { cn } from '../../internal/lib/utils';

/** A Drive path as folders: All files › Agents › product-designer. */
export function FolderCrumbs({ path, className }: { path: string; className?: string }) {
  const t = useTranslations('drives');
  const [top, ...rest] = path.split('/').filter(Boolean);
  const parts = [t('allFiles'), ...(top ? [driveDisplayLabel(top, t) ?? top] : []), ...rest];
  return (
    <span className={cn('text-muted-foreground flex min-w-0 items-center gap-1 text-xs', className)}>
      {parts.map((part, i) => (
        <span key={i} className={cn('flex items-center gap-1', i === parts.length - 1 ? 'min-w-0' : 'shrink-0')}>
          {i > 0 ? <CaretRightIcon aria-hidden className="size-2.5 shrink-0 opacity-70" /> : null}
          <span className="truncate">{part}</span>
        </span>
      ))}
    </span>
  );
}

/** The folder mark every folder row leads with: the glyph alone, as tall as the row's two lines. */
export function FolderTile() {
  return (
    <FolderSimpleIcon aria-hidden weight="fill" className="text-muted-foreground size-9 shrink-0" />
  );
}

