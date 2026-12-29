'use client';

import { BracketsCurlyIcon, CodeSimpleIcon, EyeIcon, GlobeIcon, MarkdownLogoIcon } from '@phosphor-icons/react';
import type { KeyboardEvent, ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import Hint from '../../primitives/hint';
import { getFileCategory, getLanguageFromExt } from './preview-policy';

/** The icon of a file's rendered form: Markdown, a web page, a data tree, else an eye. */
function renderedIcon(fileName: string): ReactNode {
  const language = getLanguageFromExt(fileName);
  if (language === 'markdown') return <MarkdownLogoIcon className="size-3.5" />;
  if (language === 'json') return <BracketsCurlyIcon className="size-3.5" />;
  if (getFileCategory(fileName) === 'html') return <GlobeIcon className="size-3.5" />;
  return <EyeIcon className="size-3.5" />;
}

/** Markdown, Mermaid and HTML open rendered, with their code one switch away. */
export const hasViewSwitch = (fileName: string) =>
  ['markdown', 'mermaid'].includes(getLanguageFromExt(fileName)) || getFileCategory(fileName) === 'html';

/**
 * Rendered or code, for a file that has both. One switch for every viewer, in one place: the icon
 * slot at the start of the path pill, where it stands for the file's type icon.
 */
export function ViewSwitch({
  fileName,
  rendered,
  onRenderedChange,
  renderedLabel,
}: {
  fileName: string;
  rendered: boolean;
  onRenderedChange: (rendered: boolean) => void;
  /** What the rendered form is called. Default: "Preview". */
  renderedLabel?: string;
}) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  // A radio group: one tab stop, and the arrow keys move the choice.
  const onKeyDown = (event: KeyboardEvent<HTMLSpanElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    onRenderedChange(!rendered);
    event.currentTarget.querySelector<HTMLElement>('[aria-checked="false"]')?.focus();
  };
  const option = (active: boolean, label: string, icon: ReactNode, next: boolean) => (
    <Hint label={label} side="bottom">
      <button
        type="button"
        role="radio"
        aria-checked={active}
        aria-label={label}
        tabIndex={active ? 0 : -1}
        onClick={() => onRenderedChange(next)}
        className={cn(
          'focus-visible:ring-ring duration-fast flex size-6 cursor-pointer items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2',
          active ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
        )}
      >
        {icon}
      </button>
    </Hint>
  );
  return (
    <span role="radiogroup" className="flex items-center gap-px" onKeyDown={onKeyDown}>
      {option(rendered, renderedLabel ?? t.raw('text324b134f57c7'), renderedIcon(fileName), true)}
      {option(!rendered, t.raw('text0e570ca6fabe'), <CodeSimpleIcon className="size-3.5" />, false)}
    </span>
  );
}
