'use client';

/**
 * The Preferences tab — language and keyboard shortcuts: how the app behaves
 * for you, on every device.
 *
 * This pane held seven sections until 2026-09-02. Jay split it three ways:
 * what the app LOOKS like went to Appearance (`appearance-tab.tsx` — theme,
 * wallpaper, conversation density), how a session gets your attention went to
 * Sessions (`sessions-tab.tsx` — sounds, notifications), and what is left here
 * is what changes the app's behaviour everywhere. Language leads: it is the
 * setting Jay named first ("in the preferences we need to show the language
 * selection for the whole app"), and the one a new person is most likely to
 * open Preferences for.
 *
 * Reduce motion (2026-11-14) sits between them: it also changes the app
 * everywhere, and it is a per-device setting like the keyboard modifier.
 * Tabs (2026-12-15, desktop app only) follows it: the title-bar tab strip,
 * on by default since the `desktop_tabs` flag graduated, per device.
 *
 * `PreferencesTabView` is the pure, props-only half. Its localized copy is a
 * required prop, so the view cannot render user-facing fallback text from the
 * source file. It renders under `renderToStaticMarkup` with no Zustand store
 * or auth context (see `preferences-tab.test.tsx`).
 * `PreferencesTab` is the container: every hook only runs once this component
 * actually mounts, which `SettingsTabPane` guarantees happens only while this
 * tab is the active one.
 */

import { RadioGroup, RadioGroupItem } from '@kortix/ui/radio-group';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@kortix/ui/select';
import { SettingsRow, SettingsRowGroup } from '@kortix/ui/settings-row';
import { Switch } from '@kortix/ui/switch';
import { SettingsSectionHeader } from '@kortix/ui/settings-section-header';
import { SettingsSubsectionHeader } from '@kortix/ui/settings-subsection-header';
import { useLanguage } from '@/hooks/use-language';
import { localeNames, locales, type Locale } from '@/i18n/config';
import {
  desktopLoginItem,
  getDesktopQuickEntryShortcut,
  isDesktop,
  setDesktopQuickEntryShortcut,
  type DesktopQuickEntryShortcut,
} from '@kortix/ui/internal/lib/desktop';
import { useEffect, useMemo, useState } from 'react';
import { useUserPreferencesStore, type TabSwitchModifier } from '@kortix/ui/internal/stores/user-preferences-store';
import { useReduceMotionSetting } from '@kortix/ui/internal/hooks/use-reduced-motion';
import { useTranslations } from '@/i18n/use-translations';
import { SETTINGS_SHORTCUT_KEY } from '../settings-shortcut';

export interface PreferencesCopy {
  title: string;
  description: string;
  languageTitle: string;
  languageDescription: string;
  motionTitle: string;
  motionDescription: string;
  tabsTitle: string;
  tabsDescription: string;
  /** The context window ring switch (`embedded`). */
  contextRingTitle?: string;
  contextRingDescription?: string;
  keyboardTitle: string;
  keyboardDescription: string;
  /** The heading under Appearance (`embedded`). */
  languageGroupTitle: string;
  modifierKey: string;
  shortcuts: {
    newTab: string;
    closeActiveTab: string;
    reopenClosedTab: string;
    nextTab: string;
    previousTab: string;
    nextTabAlt: string;
    previousTabAlt: string;
    switchToTabRange: string;
    switchToLastTab: string;
    newSession: string;
    commandPalette: string;
    switchWorkspace: string;
    settings: string;
    toggleLeftSidebar: string;
    toggleRightSidebar: string;
    toggleSessionActionPanel: string;
  };
}

/** The desktop app's Quick Entry shortcut: the same choices as File ▸ Quick Entry Shortcut. */
interface QuickEntryShortcutSetting {
  copy: { title: string; description: string; off: string; inUse: string; wayland: string };
  state: DesktopQuickEntryShortcut;
  onChange: (shortcut: string | null) => void;
}

/** A Select item value cannot be empty; this one stands for "off". */
const QUICK_ENTRY_OFF = 'off';

const MODIFIER_OPTIONS: { value: TabSwitchModifier; label: string }[] = [
  { value: 'meta', label: 'Cmd' },
  { value: 'ctrl', label: 'Ctrl' },
];

function shortcutList(
  modLabel: string,
  labels: PreferencesCopy['shortcuts'],
): { label: string; keys: string }[] {
  return [
    { label: labels.newTab, keys: `${modLabel}+T` },
    { label: labels.closeActiveTab, keys: 'Ctrl+W' },
    { label: labels.reopenClosedTab, keys: `${modLabel}+Shift+T` },
    { label: labels.nextTab, keys: `${modLabel}+Shift+]` },
    { label: labels.previousTab, keys: `${modLabel}+Shift+[` },
    { label: labels.nextTabAlt, keys: `${modLabel}+Alt+→` },
    { label: labels.previousTabAlt, keys: `${modLabel}+Alt+←` },
    { label: labels.switchToTabRange, keys: `${modLabel}+1 ... ${modLabel}+8` },
    { label: labels.switchToLastTab, keys: `${modLabel}+9` },
    { label: labels.newSession, keys: 'Ctrl+J' },
    { label: labels.commandPalette, keys: 'Ctrl+K' },
    { label: labels.switchWorkspace, keys: 'Ctrl+O' },
    // The one shortcut that opens THIS panel, so a person reading the list is
    // holding proof it works. `SETTINGS_SHORTCUT_KEY` rather than a literal
    // comma: the handler and the row that prints it read the same constant
    // (`settings/settings-shortcut.ts`), so the advertised key cannot drift
    // from the handled one. Either modifier works — the label shows the one
    // the reader picked above.
    { label: labels.settings, keys: `${modLabel}+${SETTINGS_SHORTCUT_KEY}` },
    { label: labels.toggleLeftSidebar, keys: 'Ctrl+B' },
    { label: labels.toggleRightSidebar, keys: 'Ctrl+Shift+B' },
    { label: labels.toggleSessionActionPanel, keys: `${modLabel}+I` },
  ];
}

interface PreferencesTabViewProps {
  copy: PreferencesCopy;
  // Language
  locale?: Locale;
  availableLocales?: readonly Locale[];
  onLocaleChange?: (locale: Locale) => void;

  // Motion
  reduceMotion?: boolean;
  onReduceMotionChange?: (reduce: boolean) => void;

  // Desktop tabs. Desktop app only; null hides the row.
  desktopTabs?: { enabled: boolean; onChange: (enabled: boolean) => void } | null;

  /** Desktop app on macOS and Windows; null hides the row. */
  openAtLogin?: { title: string; description: string; enabled: boolean; onChange: (enabled: boolean) => void } | null;

  // The context window ring next to the composer (on by default). null hides the row.
  contextRing?: { enabled: boolean; onChange: (enabled: boolean) => void } | null;

  // Keyboard shortcuts
  keyboardModifier?: TabSwitchModifier;
  onKeyboardModifierChange?: (value: TabSwitchModifier) => void;
  modifierLabel?: string;
  /** Desktop app only; null hides the row. */
  quickEntry?: QuickEntryShortcutSetting | null;
  /**
   * Under Appearance on the settings page: two quiet
   * groups (Language and motion; Keyboard: the modifier and Quick Entry),
   * with no page header and no list of shortcuts.
   */
  embedded?: boolean;
}

/** Presentational only — no hooks, no store read. */
export function PreferencesTabView({
  copy,
  locale = 'en',
  availableLocales = locales,
  onLocaleChange = () => {},
  reduceMotion = false,
  onReduceMotionChange = () => {},
  desktopTabs = null,
  openAtLogin = null,
  contextRing = null,
  keyboardModifier = 'ctrl',
  onKeyboardModifierChange = () => {},
  modifierLabel = 'Ctrl',
  quickEntry = null,
  embedded = false,
}: PreferencesTabViewProps) {
  const shortcuts = shortcutList(modifierLabel, copy.shortcuts);
  const quickEntryRow = quickEntry ? (
    <SettingsRow
      label={quickEntry.copy.title}
      description={
        quickEntry.state.unsupported ? (
          quickEntry.copy.wayland
        ) : quickEntry.state.inUse ? (
          <span className="text-destructive">{quickEntry.copy.inUse}</span>
        ) : (
          quickEntry.copy.description
        )
      }
    >
      {quickEntry.state.unsupported ? null : <Select
        value={quickEntry.state.shortcut ?? QUICK_ENTRY_OFF}
        onValueChange={(value) => quickEntry.onChange(value === QUICK_ENTRY_OFF ? null : value)}
      >
        <SelectTrigger
          id="preferences-quick-entry"
          aria-label={quickEntry.copy.title}
          className="w-48 shrink-0"
        >
          <SelectValue>
            {quickEntry.state.choices.find((choice) => choice.value === quickEntry.state.shortcut)
              ?.label ?? quickEntry.copy.off}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {quickEntry.state.choices.map((choice) => (
            <SelectItem key={choice.value} value={choice.value}>
              {choice.label}
            </SelectItem>
          ))}
          <SelectItem value={QUICK_ENTRY_OFF}>{quickEntry.copy.off}</SelectItem>
        </SelectContent>
      </Select>}
    </SettingsRow>
  ) : null;
  const modifierRow = (
    <SettingsRow label={copy.modifierKey}>
      <RadioGroup
        value={keyboardModifier}
        onValueChange={(value) => onKeyboardModifierChange(value as TabSwitchModifier)}
        aria-label={copy.modifierKey}
        className="grid w-fit grid-cols-2 items-center gap-2"
      >
        {MODIFIER_OPTIONS.map((mod) => (
          <RadioGroupItem
            key={mod.value}
            value={mod.value}
            id={`pref-mod-${mod.value}`}
            label={mod.label}
          />
        ))}
      </RadioGroup>
    </SettingsRow>
  );

  return (
    <div className="mx-auto w-full max-w-2xl space-y-8">
      {embedded ? null : <SettingsSectionHeader title={copy.title} description={copy.description} className="pb-1" />}

      {/* One card of rows: the control beside each label. The Language trigger's
          id (`preferences-language`) is the anchor an old Language address lands on. */}
      <section className="space-y-3">
        {embedded ? <SettingsSubsectionHeader title={copy.languageGroupTitle} /> : null}
        <SettingsRowGroup>
          <SettingsRow label={copy.languageTitle} description={copy.languageDescription}>
            <Select value={locale} onValueChange={(value) => onLocaleChange(value as Locale)}>
              <SelectTrigger id="preferences-language" aria-label={copy.languageTitle} className="w-48">
                <SelectValue>{localeNames[locale] ?? locale}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {availableLocales.map((l) => (
                  <SelectItem key={l} value={l}>
                    {localeNames[l]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingsRow>
          <SettingsRow label={copy.motionTitle} description={copy.motionDescription}>
            <Switch
              id="preferences-reduce-motion"
              checked={reduceMotion}
              onCheckedChange={onReduceMotionChange}
              aria-label={copy.motionTitle}
            />
          </SettingsRow>
          {desktopTabs ? (
            <SettingsRow label={copy.tabsTitle} description={copy.tabsDescription}>
              <Switch
                id="preferences-desktop-tabs"
                checked={desktopTabs.enabled}
                onCheckedChange={desktopTabs.onChange}
                aria-label={copy.tabsTitle}
              />
            </SettingsRow>
          ) : null}
          {openAtLogin ? (
            <SettingsRow label={openAtLogin.title} description={openAtLogin.description}>
              <Switch
                id="preferences-open-at-login"
                checked={openAtLogin.enabled}
                onCheckedChange={openAtLogin.onChange}
                aria-label={openAtLogin.title}
              />
            </SettingsRow>
          ) : null}
          {contextRing ? (
            <SettingsRow label={copy.contextRingTitle} description={copy.contextRingDescription}>
              <Switch
                id="preferences-context-ring"
                checked={contextRing.enabled}
                onCheckedChange={contextRing.onChange}
                aria-label={copy.contextRingTitle}
              />
            </SettingsRow>
          ) : null}
        </SettingsRowGroup>
      </section>

      {/* Keyboard shortcuts: a section label over the settings card, then the list.
          Under Appearance (`embedded`) the whole section is gone. */}
      {embedded ? null : (
        <section className="space-y-3">
          <SettingsSubsectionHeader title={copy.keyboardTitle} description={copy.keyboardDescription} />
          <SettingsRowGroup>
            {quickEntryRow}
            {modifierRow}
          </SettingsRowGroup>
          <SettingsRowGroup>
            {shortcuts.map((s) => (
              <div key={s.label} className="flex items-center justify-between gap-4 px-4 py-3">
                <span className="text-foreground text-sm">{s.label}</span>
                <kbd className="bg-muted text-muted-foreground inline-flex h-6 items-center rounded-md border px-2 font-mono text-xs whitespace-nowrap">
                  {s.keys}
                </kbd>
              </div>
            ))}
          </SettingsRowGroup>
        </section>
      )}
    </div>
  );
}

/** Container: owns every hook (the preferences store, `useLanguage`) and
 *  renders `PreferencesTabView` with real data + handlers. Only ever mounted
 *  while this tab is active. */
export function PreferencesTab({ embedded = false }: { embedded?: boolean } = {}) {
  const t = useTranslations('settings.preferences');
  const keyboardModifier = useUserPreferencesStore((s) => s.preferences.keyboard.tabSwitchModifier);
  const setKeyboardPreferences = useUserPreferencesStore((s) => s.setKeyboardPreferences);
  const modifierLabel = useUserPreferencesStore((s) => s.getModifierLabel());
  const reduceMotion = useReduceMotionSetting();
  const setReduceMotion = useUserPreferencesStore((s) => s.setReduceMotion);
  const desktopTabsOn = useUserPreferencesStore((s) => s.preferences.desktopTabs !== false);
  const setDesktopTabs = useUserPreferencesStore((s) => s.setDesktopTabs);
  const showContextRing = useUserPreferencesStore((s) => s.preferences.hideContextRing !== true);
  const setShowContextRing = useUserPreferencesStore((s) => s.setShowContextRing);

  // `useLanguage` reads the signed-in user (via `useAuth`) for its persisted
  // locale, so this container only ever runs this read while mounted, i.e.
  // while this tab is active.
  const { locale, setLanguage, availableLanguages } = useLanguage();

  // Desktop app only: the shell owns the shortcut (the same setting as
  // File ▸ Quick Entry Shortcut). Null on the web or an older desktop app.
  const [quickEntryState, setQuickEntryState] = useState<DesktopQuickEntryShortcut | null>(null);
  useEffect(() => {
    if (!isDesktop()) return;
    let live = true;
    void getDesktopQuickEntryShortcut().then((state) => {
      if (live) setQuickEntryState(state);
    });
    return () => {
      live = false;
    };
  }, []);

  const tDesktop = useTranslations('desktopApp');
  const [loginItem, setLoginItem] = useState<{ openAtLogin: boolean } | null>(null);
  useEffect(() => {
    if (!isDesktop()) return;
    let live = true;
    void desktopLoginItem().then((state) => {
      if (live) setLoginItem(state);
    });
    return () => {
      live = false;
    };
  }, []);

  const copy = useMemo<PreferencesCopy>(
    () => ({
      title: t('title'),
      description: t('description'),
      languageTitle: t('languageTitle'),
      languageDescription: t('languageDescription'),
      motionTitle: t('motionTitle'),
      motionDescription: t('motionDescription'),
      tabsTitle: t('tabsTitle'),
      tabsDescription: t('tabsDescription'),
      contextRingTitle: t('contextRingTitle'),
      contextRingDescription: t('contextRingDescription'),
      keyboardTitle: t('keyboardTitle'),
      keyboardDescription: t('keyboardDescription'),
      languageGroupTitle: t('languageGroupTitle'),
      modifierKey: t('modifierKey'),
      shortcuts: {
        newTab: t('shortcuts.newTab'),
        closeActiveTab: t('shortcuts.closeActiveTab'),
        reopenClosedTab: t('shortcuts.reopenClosedTab'),
        nextTab: t('shortcuts.nextTab'),
        previousTab: t('shortcuts.previousTab'),
        nextTabAlt: t('shortcuts.nextTabAlt'),
        previousTabAlt: t('shortcuts.previousTabAlt'),
        switchToTabRange: t('shortcuts.switchToTabRange'),
        switchToLastTab: t('shortcuts.switchToLastTab'),
        newSession: t('shortcuts.newSession'),
        commandPalette: t('shortcuts.commandPalette'),
        switchWorkspace: t('shortcuts.switchWorkspace'),
        settings: t('shortcuts.settings'),
        toggleLeftSidebar: t('shortcuts.toggleLeftSidebar'),
        toggleRightSidebar: t('shortcuts.toggleRightSidebar'),
        toggleSessionActionPanel: t('shortcuts.toggleSessionActionPanel'),
      },
    }),
    [t],
  );

  const quickEntry = useMemo<QuickEntryShortcutSetting | null>(
    () =>
      quickEntryState
        ? {
            copy: {
              title: t('quickEntryTitle'),
              description: t('quickEntryDescription'),
              off: t('quickEntryOff'),
              inUse: t('quickEntryInUse'),
              wayland: t('quickEntryWayland'),
            },
            state: quickEntryState,
            onChange: (shortcut) =>
              void setDesktopQuickEntryShortcut(shortcut).then((state) => {
                if (state) setQuickEntryState(state);
              }),
          }
        : null,
    [quickEntryState, t],
  );

  return (
    <PreferencesTabView
      copy={copy}
      locale={locale}
      availableLocales={availableLanguages}
      onLocaleChange={(next) => void setLanguage(next)}
      reduceMotion={reduceMotion}
      onReduceMotionChange={setReduceMotion}
      openAtLogin={
        loginItem
          ? {
              title: tDesktop('openAtLogin'),
              description: tDesktop('openAtLoginDescription'),
              enabled: loginItem.openAtLogin,
              onChange: (enabled) => void desktopLoginItem(enabled).then(setLoginItem),
            }
          : null
      }
      desktopTabs={isDesktop() ? { enabled: desktopTabsOn, onChange: setDesktopTabs } : null}
      // Under Appearance only: `embedded` is the settings page.
      contextRing={embedded ? { enabled: showContextRing, onChange: setShowContextRing } : null}
      keyboardModifier={keyboardModifier}
      onKeyboardModifierChange={(modifier) =>
        setKeyboardPreferences({ tabSwitchModifier: modifier, closeTabModifier: modifier })
      }
      modifierLabel={modifierLabel}
      quickEntry={quickEntry}
      embedded={embedded}
    />
  );
}
