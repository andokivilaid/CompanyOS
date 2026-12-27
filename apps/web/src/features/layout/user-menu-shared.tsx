'use client';

import { useTranslations } from '@/i18n/use-translations';
/**
 * The rows two different menus both need: Theme, Help, and the log-out flow.
 *
 * There are two account-ish menus in the product now — `UserMenu` in the app
 * header, and `WorkspaceSwitcher` in the project sidebar — and they are NOT the
 * same menu. The header one is about the person (account settings, billing, user
 * settings); the sidebar one is about the workspace, and only carries the handful
 * of account rows that have nowhere else to live. What they share is exactly
 * what is in this file. Extracted rather than copied so a change to the theme
 * options or the help links cannot land in one menu and miss the other.
 */

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@kortix/ui/alert-dialog';
import {
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@kortix/ui/dropdown-menu';

import Loading from '@kortix/ui/loading';
import { performSignOut } from '@/lib/auth/perform-sign-out';
import { isInterfaceThemeId } from '@/lib/interface-themes';
import { useSettingsPanelStore } from '@kortix/ui/internal/stores/settings-panel-store';
import {
  BookOpenIcon,
  LifebuoyIcon,
  Moon,
  PaintBrushIcon,
  ScrollIcon,
  ShieldCheckIcon,
  Sun,
} from '@phosphor-icons/react';
import * as React from 'react';
import { useState } from 'react';
import { INTERFACE_THEME_OPTIONS, ThemeSwatch, useInterfaceTheme } from './interface-theme';

type MenuLink = {
  label: string;
  href: string;
  Icon: React.ComponentType<{ className?: string }>;
};

/**
 * Reference destinations: the help button's menu (`help-menu/help-menu.tsx`).
 *
 * Hoisted to module scope so the arrays and their objects are allocated once for
 * the app instead of being rebuilt on every render — these menus mount in both
 * the sidebar and the header, so this render path is not rare.
 */
export const HELP_LINKS: MenuLink[] = [
  // Things a person opens to get unstuck. Contact was a second row to the
  // same /contact page as Support, and Blog is marketing, not help.
  { label: 'Docs', href: '/docs', Icon: BookOpenIcon },
  { label: 'Support', href: '/contact', Icon: LifebuoyIcon },
];

/** Kept separate so a divider can hold the legal pages apart from the rest. */
export const LEGAL_LINKS: MenuLink[] = [
  { label: 'Privacy', href: '/legal?tab=privacy', Icon: ShieldCheckIcon },
  { label: 'Terms and conditions', href: '/legal/terms', Icon: ScrollIcon },
];

/**
 * Theme as a submenu.
 *
 * `INTERFACE_THEME_OPTIONS` now carries 44 rows — System, four Kortix
 * palettes, and 39 curated terminal themes — too many to list in a
 * dropdown. This submenu shows the System row, the four Kortix rows, and (if
 * the current selection is a terminal theme) that one extra row so the
 * checked state is never silently hidden; "More themes…" opens the
 * Appearance tab's Select, which lists every row grouped and scrollable. That
 * Select is shared with this submenu — `INTERFACE_THEME_OPTIONS` — so a
 * person who learns the control here meets the same rows there.
 *
 * It used to be a segmented control pinned below Log out — the one row in the
 * menu that was not a menu item, sitting under the one row that ends your
 * session. The leading icon shows the theme currently IN EFFECT, not the value
 * stored: on `system` it tracks what the OS resolved to, which is the only
 * answer to "what am I looking at right now".
 */
export function ThemeSubmenu() {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const t = useTranslations('settings.appearance');
  const { selected, select, choice, resolvedTheme } = useInterfaceTheme();

  const primaryOptions = INTERFACE_THEME_OPTIONS.filter((option) => option.kind === 'labelled');
  const selectedOption = INTERFACE_THEME_OPTIONS.find((option) => option.value === selected);
  const extraSelectedOption =
    selectedOption && selectedOption.kind === 'named' ? selectedOption : undefined;

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        {resolvedTheme === 'dark' ? <Moon /> : <Sun />}
        {tI18nComplete.raw('text3907fa7f8072')}
      </DropdownMenuSubTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSubContent className="space-y-0.5" sideOffset={6}>
          <DropdownMenuRadioGroup
            value={selected}
            onValueChange={(value) => {
              if (isInterfaceThemeId(value)) select(value);
            }}
          >
            {primaryOptions.map((option) => (
              <DropdownMenuRadioItem key={option.value} value={option.value}>
                <ThemeSwatch value={option.value} choice={choice} />
                {t(`themes.${option.labelKey}`)}
              </DropdownMenuRadioItem>
            ))}
            {extraSelectedOption && (
              <DropdownMenuRadioItem value={extraSelectedOption.value}>
                <ThemeSwatch value={extraSelectedOption.value} choice={choice} />
                {extraSelectedOption.name}
              </DropdownMenuRadioItem>
            )}
          </DropdownMenuRadioGroup>

          <DropdownMenuSeparator />

          {/* Opens the Appearance tab's own Select, which lists every terminal
              theme grouped and scrollable — the submenu itself only ever
              shows the six rows above. */}
          <DropdownMenuItem
            onSelect={() => useSettingsPanelStore.getState().openSettings('appearance')}
          >
            <PaintBrushIcon />
            {t('moreThemes')}
          </DropdownMenuItem>
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  );
}

/**
 * Log out, behind a confirmation.
 *
 * Returns the dialog as an element rather than rendering it inline, because it
 * MUST mount as a sibling of the dropdown, never inside its content: the menu
 * unmounts `DropdownMenuContent` on close, so a dialog living in there would be
 * torn down the instant the menu closed — which is the exact moment you click
 * "Log out".
 */
export function useLogoutFlow(deferAfterClose: (fn: () => void) => void) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pending, setPending] = useState(false);

  const openConfirm = () => deferAfterClose(() => setConfirmOpen(true));

  // `/auth` cannot be an anchor here: the navigation must run AFTER the session
  // is actually gone, and an anchor would leave on the click instead. It is not
  // a `router.push` either — `performSignOut` ends on a DOCUMENT load, which is
  // the only thing that discards the App Router caches across an identity
  // change. There is nothing to prefetch: a document load does not read the
  // segment cache.
  //
  // `preventDefault` keeps the dialog UP. The alert dialog closes it on click, which used
  // to leave the user staring at the unchanged app for as long as the sign-out
  // took — up to the full step budget on a broken network — with nothing on
  // screen saying anything was happening. The predictable response is a second
  // click. `performSignOut` refuses re-entry, but the dialog is the honest
  // place to say so. The document load is what actually closes this.
  const performLogout = (event: React.MouseEvent) => {
    event.preventDefault();
    setPending(true);
    void performSignOut();
  };

  const dialog = (
    <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{tI18nComplete.raw('texted31daf7d840')}</AlertDialogTitle>
          <AlertDialogDescription>{tI18nComplete.raw('textcf8f4cd95840')}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>
            {tI18nComplete.raw('text19766ed6ccb2')}
          </AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={pending} onClick={performLogout}>
            {pending ? <Loading className="size-4 shrink-0" /> : null}
            {pending
              ? tI18nComplete.raw('textca9c32c53e90')
              : tI18nComplete.raw('text49616145514e')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  return { openConfirm, dialog };
}
