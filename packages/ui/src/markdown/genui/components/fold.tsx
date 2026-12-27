'use client';

import { useState } from 'react';

import { foldedCount } from '@kortix/shared/genui-layout';

import { Button } from '../../../primitives/button';
import { useTranslations } from '../../../i18n';

/**
 * A long list shows its first items and one control for the rest, so the reply after it stays in reach.
 * It never hides only one or two items (`foldedCount`).
 */
export function useFold(total: number, limit: number) {
  const [open, setOpen] = useState(false);
  const folded = foldedCount(total, limit);
  return { shown: open ? total : folded, folds: folded < total, open, toggle: () => setOpen((now) => !now), total };
}

export function FoldToggle({ fold }: { fold: ReturnType<typeof useFold> }) {
  const t = useTranslations('genui');
  if (!fold.folds) return null;
  return (
    <Button type="button" variant="secondary" className="self-start" aria-expanded={fold.open} onClick={fold.toggle}>
      {fold.open ? t('showLess') : t('showAll', { count: fold.total })}
    </Button>
  );
}
