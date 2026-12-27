'use client';

import { KortixLogo } from '@/components/sidebar/kortix-logo';
import Link from '@/components/site-link';
import { useTranslations } from '@/i18n/use-translations';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@kortix/ui/context-menu';
import { Download } from '@kortix/ui/internal/icons/download';
import { errorToast, successToast } from '@kortix/ui/toast';
import { StackIcon as Layers, TextTIcon as Type } from '@phosphor-icons/react';
import { useEffect, useRef } from 'react';

/**
 * The navbar logo's right-click menu: copy the theme-matching SVG, download the
 * brandkit, open the design system. The navbar loads it on the first
 * right-click and passes the pointer; each new `at` opens the menu there.
 */
export function BrandMenu({ at }: { at: { x: number; y: number } }) {
  const tHardcodedUi = useTranslations('hardcodedUi');
  const trigger = useRef<HTMLSpanElement>(null);

  // The logo stays a plain link, so loading this never remounts it. Its
  // right-click is replayed on the menu's own trigger.
  useEffect(() => {
    trigger.current?.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y }),
    );
  }, [at]);

  // "Brandmark" is the symbol, "Logomark" is the wordmark (the brandkit's own
  // naming). The copied color follows the active theme.
  const copyBrandSvg = async (kind: 'symbol' | 'wordmark') => {
    const color = document.documentElement.classList.contains('dark') ? 'White' : 'Black';
    const path =
      kind === 'symbol'
        ? `/brandkit/Logo/Brandmark/SVG/Brandmark ${color}.svg`
        : `/brandkit/Logo/Logomark/SVG/Logomark ${color}.svg`;
    try {
      const response = await fetch(path);
      if (!response.ok) throw new Error(`Brand SVG fetch failed: ${response.status}`);
      const svg = await response.text();
      await navigator.clipboard.writeText(svg);
      successToast(tHardcodedUi.raw('i18nComplete.textc46a054cc5d2'));
    } catch {
      errorToast(tHardcodedUi.raw('i18nComplete.text5d9940f7d30f'));
    }
  };

  return (
    <ContextMenu>
      <ContextMenuTrigger ref={trigger} className="hidden" />
      <ContextMenuContent className="w-56">
        <ContextMenuItem onClick={() => copyBrandSvg('symbol')} className="gap-2 text-sm">
          <KortixLogo size={14} variant="symbol" className="text-foreground" />
          {tHardcodedUi.raw('componentsHomeNavbar.copySymbolSvg')}
        </ContextMenuItem>
        <ContextMenuItem onClick={() => copyBrandSvg('wordmark')} className="gap-2 text-sm">
          <Type className="size-3.5 shrink-0" />
          {tHardcodedUi.raw('componentsHomeNavbar.copyWordmarkSvg')}
        </ContextMenuItem>
        <ContextMenuItem
          onClick={() => {
            const a = document.createElement('a');
            a.href = '/brandkit/kortix-brand-assets.zip';
            a.download = 'kortix-brand-assets.zip';
            a.click();
          }}
          className="gap-2 text-sm"
        >
          <Download className="size-3.5 shrink-0" />
          {tHardcodedUi.raw('componentsHomeNavbar.downloadBrandAssets')}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem asChild className="gap-2 text-sm">
          <Link href="/design-system" prefetch>
            <Layers className="size-3.5 shrink-0" />
            {tHardcodedUi.raw('componentsHomeNavbar.line259JsxTextDesignSystem')}
          </Link>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
