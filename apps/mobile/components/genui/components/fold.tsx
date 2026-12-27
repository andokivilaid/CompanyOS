import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { foldedCount } from '@kortix/shared/genui-layout';

import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';

/** A long list shows its first `limit` items and one "Show all 24" under them. */
export function useFold(total: number, limit: number) {
  const [open, setOpen] = useState(false);
  const folded = foldedCount(total, limit);
  return { shown: open ? total : folded, total, open, folds: folded < total, toggle: () => setOpen((value) => !value) };
}

export function FoldToggle({ fold }: { fold: ReturnType<typeof useFold> }) {
  const { t } = useTranslation();
  if (!fold.folds) return null;
  return (
    // As wide as the list and 44pt tall: a thumb finds it at the end of a scroll.
    <Button variant="secondary" size="lg" className="rounded-2xl" accessibilityState={{ expanded: fold.open }} onPress={fold.toggle}>
      <Text>{fold.open ? t('genui.showLess', 'Show less') : t('genui.showAll', { defaultValue: 'Show all {{count}}', count: fold.total })}</Text>
    </Button>
  );
}
