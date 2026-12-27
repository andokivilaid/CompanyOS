'use client';

import { CheckIcon as Check } from '@phosphor-icons/react';
import { Copy } from '../../../../icons/copy';
import { useTranslations } from '../../../../i18n';
import { useState } from 'react';

import { cn } from '../../../../internal/lib/utils';

export function displayModel(id: string): string {
  return id.split('/').pop() ?? id;
}

export function CopyButton({ text, className }: { text: string; className?: string }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      }}
      aria-label={tI18nComplete.raw('texte21f935f11d7')}
      className={cn(
        'text-muted-foreground hover:bg-muted hover:text-foreground flex size-7 shrink-0 items-center justify-center rounded-xl transition-colors duration-150',
        className,
      )}
    >
      {copied ? <Check className="text-kortix-green size-3.5" /> : <Copy className="size-3.5" />}
    </button>
  );
}
