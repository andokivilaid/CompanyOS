import React from 'react';
import { Pressable, View } from 'react-native';
import { CaretUpDownIcon, XIcon, type AppIcon } from '@/lib/icons';
import { Avatar } from '@/components/kortix/avatar';
import { HEADER_BUTTON_SIZE, HEADER_ICON_SIZE } from '@/components/kortix/header-button';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useLanguage } from '@/contexts';
import { cn } from '@/lib/utils/index';

// ─── Nav pill ────────────────────────────────────────────────────────────────

/**
 * One leading column for the drawer: nav pill icons, bot marks, and session
 * status marks each sit in a 24pt slot (`w-6`), and rows pad 16pt (`px-4`),
 * so every icon and status mark centres on one vertical line.
 */
const LEADING_SLOT_CLASS = 'w-6 shrink-0 items-center';

/**
 * One trailing column for the drawer's top rows: the switcher caret and the
 * Review and Notifications count pills centre on the same vertical line. 28pt
 * holds a two-digit count; "99+" widens it by ~5pt.
 */
const TRAILING_SLOT_CLASS = 'min-w-7 shrink-0 items-center';

const NAV_LABEL_STYLE = { fontSize: 16, lineHeight: 22, letterSpacing: -0.15 } as const;
const NAV_ROW_HIT_SLOP = { top: 1, bottom: 1 } as const;
const ROW_RADIUS_STYLE = { borderRadius: 14, borderCurve: 'continuous' as const } as const;
const SWITCHER_TITLE_STYLE = { fontSize: 22, lineHeight: 28, letterSpacing: -0.45 } as const;
const SWITCHER_ROW_RADIUS_STYLE = { borderRadius: 9999 } as const;
const SWITCHER_AVATAR_STYLE = { borderRadius: 9999 } as const;

export function NavPill({
  icon,
  label,
  onPress,
  trailing,
  accessibilityLabel,
  active,
}: {
  icon: AppIcon;
  label: string;
  onPress: () => void;
  /** A trailing count pill (Review, Notifications). */
  trailing?: React.ReactNode;
  /** Overrides `label` for a screen reader (Review and Notifications speak their count). */
  accessibilityLabel?: string;
  /** Highlights the current destination with the sidebar accent pill. */
  active?: boolean;
}) {
  return (
    <Pressable
      onPress={onPress}
      hitSlop={NAV_ROW_HIT_SLOP}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={active ? { selected: true } : undefined}
      style={ROW_RADIUS_STYLE}
      className={cn(
        'flex-row items-center gap-3.5 px-4 py-3 active:bg-sidebar-accent',
        active && 'bg-sidebar-accent'
      )}>
      <View className={LEADING_SLOT_CLASS}>
        <Icon as={icon} size={20} className="text-foreground" />
      </View>
      <Text
        className="flex-1 font-roobert-medium text-foreground"
        style={NAV_LABEL_STYLE}
        maxFontSizeMultiplier={1.3}
        numberOfLines={1}>
        {label}
      </Text>
      {trailing ? <View className={TRAILING_SLOT_CLASS}>{trailing}</View> : null}
    </Pressable>
  );
}

// ─── Switcher row ────────────────────────────────────────────────────────────

export const SwitcherRow = React.memo(function SwitcherRow({
  projectName,
  projectIcon,
  projectGlyph,
  onPress,
  onClose,
}: {
  /** The open workspace's name. */
  projectName: string;
  /** The workspace's emoji and glyph: the tile shows them as on web. */
  projectIcon?: string | null;
  projectGlyph?: { name: string; color: string } | null;
  onPress: () => void;
  /** Android: the drawer covers the page, so its close button ends this row. */
  onClose?: () => void;
}) {
  const { t } = useLanguage();
  const label = projectName
    ? t('workspace.switchNamed', { defaultValue: 'Switch workspace, {{workspace}}', workspace: projectName })
    : t('workspace.switch', 'Switch workspace');
  return (
    // The workspace's chalk tile, its name, and a trailing up/down caret
    // (Workspaces ux.md §3: one concept, so no account avatar and no
    // "in <account>" line). No fill at rest (in light mode `bg-card` equals
    // the drawer surface, so a fill never showed); `bg-secondary` pressed.
    // One button edge to edge (up to the close button); inner views ignore touches so every part
    // presses it.
    <View className={cn('px-1 pb-1', onClose && 'flex-row items-center pr-2')}>
      <Pressable
        onPress={onPress}
        hitSlop={4}
        accessibilityRole="button"
        accessibilityLabel={label}
        style={SWITCHER_ROW_RADIUS_STYLE}
        className={cn('flex-row items-center gap-3 rounded-full px-3 py-2 active:bg-sidebar-accent', onClose && 'min-w-0 flex-1')}>
        <View pointerEvents="none">
          <Avatar
            chalk
            size={34}
            fallbackText={projectName}
            emoji={projectIcon}
            glyph={projectGlyph}
            style={SWITCHER_AVATAR_STYLE}
          />
        </View>
        <View pointerEvents="none" className="min-w-0 flex-1">
          <Text
            className="font-roobert-semibold text-foreground"
            style={SWITCHER_TITLE_STYLE}
            maxFontSizeMultiplier={1.25}
            numberOfLines={1}>
            {projectName}
          </Text>
        </View>
        {/* mr-1: this row's content ends 4pt closer to the edge than a NavPill's (px-1 + px-3 vs px-2 -mx-1 + px-4). */}
        <View pointerEvents="none" className={cn(TRAILING_SLOT_CLASS, 'mr-1')}>
          <Icon as={CaretUpDownIcon} size={15} className="shrink-0 text-muted-foreground" />
        </View>
      </Pressable>
      {onClose ? (
        <Button
          variant="ghost"
          size={HEADER_BUTTON_SIZE}
          className="rounded-full"
          onPress={onClose}
          accessibilityLabel={t('sidebar.closeMenu', 'Close menu')}
          hitSlop={{ top: 8, bottom: 8, right: 8 }}>
          <Icon as={XIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
        </Button>
      ) : null}
    </View>
  );
});
