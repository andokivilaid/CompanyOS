'use client';

import { useRef, type ReactNode } from 'react';

import { useCopy } from '../internal/hooks/use-copy';
import { useTranslations } from '../i18n';
import { Copy } from '../icons/copy';
import { SolidCheckIcon } from '../internal/icons/solid-check-icon';
import { Button } from '../primitives/button';
import Hint from '../primitives/hint';
import { rowsToTsv } from './table-tsv';

/** A table with a Copy button on its corner, on hover and focus: it pastes into a spreadsheet as cells. */
export function CopyableTable({ children }: { children: ReactNode }) {
  const t = useTranslations('sessionUi.codeBlock');
  const root = useRef<HTMLDivElement>(null);
  const { copied, copy } = useCopy({ toast: false });
  // Read from the page when pressed: the cells hold what the reader sees, links and code as their words.
  const run = () => void copy(rowsToTsv([...(root.current?.querySelectorAll('tr') ?? [])].map((row) => [...row.children].map((cell) => (cell as HTMLElement).innerText))));
  const label = t(copied ? 'tableCopied' : 'copyTable');
  return (
    <div ref={root} className="group/table relative my-5">
      {children}
      <div className="duration-fast absolute end-1.5 top-1.5 opacity-0 transition-opacity group-focus-within/table:opacity-100 group-hover/table:opacity-100 pointer-coarse:opacity-100">
        <Hint label={label} side="top">
          <Button variant="outline" size="icon-xs" aria-label={label} onClick={run} className="bg-background">
            {copied ? <SolidCheckIcon /> : <Copy />}
          </Button>
        </Hint>
      </div>
    </div>
  );
}
