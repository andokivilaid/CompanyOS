'use client';

import { PaperclipIcon, PlusIcon } from '@phosphor-icons/react';

import { getFileIcon } from '../../files/project/components/file-icon';
import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import { Kbd } from '../../primitives/kbd';
import { IS_MAC } from './use-upload-shortcut';
import { useRecentFiles } from './recent-files';
import type { ComposerMenuRow } from './types';
import type { MentionCategoryId } from './menus/mention-categories';
import { MentionCategoryIcon, useMentionCategoryLabel } from './menus/mention-menu';

/**
 * The composer's `+`: upload files, or mention something by category.
 *
 * A category opens the same scoped `@` list as typing `@files:`, so the two
 * entry points cannot drift. The pick waits one tick before it types the
 * trigger: the closing menu hands focus back to this button first, and the
 * editor has to take it after that.
 */
/** A visible key cap: `Kbd` alone is bare muted text, which reads as a label in a menu row. */
const UPLOAD_KEYS = IS_MAC ? '⌘U' : 'Ctrl+U';

export function ComposerAttachMenu({
  categories,
  onAttachClick,
  onAttachFiles,
  onPickCategory,
  rows = [],
  onPickRow,
}: {
  categories: readonly MentionCategoryId[];
  /** Unset: the host takes no device files, so the menu offers no Upload row. */
  onAttachClick?: () => void;
  /** Attaches files again without the file dialog: the last ones attached in this tab. */
  onAttachFiles?: (files: File[]) => void;
  onPickCategory: (id: MentionCategoryId) => void;
  /** The host's own rows, under a line (an Agent chat: Remind me). */
  rows?: readonly ComposerMenuRow[];
  onPickRow?: (row: ComposerMenuRow) => void;
}) {
  const t = useTranslations('sessionUi.composerMenus');
  const label = useMentionCategoryLabel();
  const recent = useRecentFiles();

  return (
    <DropdownMenu>
      <Hint side="top" label={t('attachOrMention')}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t('attachOrMention')}
          >
            <PlusIcon className="size-4 shrink-0" />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent side="bottom" align="start" className="min-w-[12rem]">
        {onAttachClick ? (
          <>
            <DropdownMenuItem onSelect={onAttachClick}>
              <PaperclipIcon />
              {t('uploadFiles')}
              {/* The shortcut works anywhere in the composer: `use-upload-shortcut.ts`. */}
              <Kbd className="ml-auto">{UPLOAD_KEYS}</Kbd>
            </DropdownMenuItem>
            {onAttachFiles
              ? recent.map((file) => (
                  <DropdownMenuItem key={`${file.name}:${file.lastModified}:${file.size}`} onSelect={() => onAttachFiles([file])}>
                    {getFileIcon(file.name, { className: 'size-4 shrink-0' })}
                    <span className="max-w-56 truncate">{file.name}</span>
                  </DropdownMenuItem>
                ))
              : null}
            <DropdownMenuSeparator />
          </>
        ) : null}
        {categories.map((id) => (
          <DropdownMenuItem key={id} onSelect={() => window.setTimeout(() => onPickCategory(id), 0)}>
            <MentionCategoryIcon id={id} className="size-4" />
            {label(id)}
          </DropdownMenuItem>
        ))}
        {rows.length > 0 && onPickRow ? <DropdownMenuSeparator /> : null}
        {onPickRow
          ? rows.map((row) => (
              <DropdownMenuItem key={row.id} onSelect={() => window.setTimeout(() => onPickRow(row), 0)}>
                {row.icon}
                {row.label}
              </DropdownMenuItem>
            ))
          : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
