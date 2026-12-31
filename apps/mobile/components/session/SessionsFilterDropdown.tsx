/**
 * SessionsFilterDropdown — grouped filter dropdown anchored to the Sessions
 * page header funnel button. Replaces the old bottom sheet and the top
 * horizontal `All / Mine / Shared / Automated` tab bar with one compact menu:
 *
 *   1. Show (Scope, single-select): All · Mine · Shared · Automated
 *   2. Status (multi-select): Needs you · Running · Done · Stopped · Failed ·
 *      Legacy — proper status icons on both platforms.
 *   3. View / Reset: Archived + Reset (when any filter is active).
 *
 * - iOS (`NATIVE_MENU_AVAILABLE`): real native SwiftUI `Menu` (`NativeMenuButton`)
 *   with native Apple iOS 26 Liquid Glass pull-down morphing, native `Section`
 *   headers/dividers, and `Toggle` items that display both the checkmark and
 *   each option's SF Symbol simultaneously.
 * - Android / fallback: the shared `AnchoredMenu` under the funnel. It stays open
 *   while several filters are picked.
 */
import * as React from 'react';
import { useTranslation } from 'react-i18next';

import { AnchoredMenu, MenuLabel, MenuRow, MenuSeparator } from '@/components/kortix/anchored-menu';
import { HEADER_BUTTON_PT, HEADER_BUTTON_SIZE, HEADER_ICON_SIZE } from '@/components/kortix/header-button';
import {
  NATIVE_MENU_AVAILABLE,
  NativeMenuButton,
  type NativeMenuItem,
  type SFSymbol,
} from '@/components/kortix/native-menu-button';
import { SessionStatusMark } from '@/components/session/SessionStatusMark';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { haptics } from '@/lib/haptics';
import {
  ArchiveIcon,
  ArrowCounterClockwiseIcon,
  FunnelIcon,
  LightningIcon,
  SquaresFourIcon,
  UserIcon,
  UsersIcon,
  type AppIcon,
} from '@/lib/icons';
import {
  SESSION_STATUS_FILTERS,
  sessionStatusLabel,
  type SessionStatusFilter,
} from '@/lib/session/session-list';
import { SESSION_SCOPES, type SessionScope } from '@/lib/session/session-tree';

const SCOPE_ICON: Record<SessionScope, AppIcon> = {
  all: SquaresFourIcon,
  mine: UserIcon,
  shared: UsersIcon,
  automated: LightningIcon,
};

const SCOPE_SF_SYMBOL: Record<SessionScope, SFSymbol> = {
  all: 'square.grid.2x2',
  mine: 'person',
  shared: 'person.2',
  automated: 'bolt',
};

const STATUS_SF_SYMBOL: Record<SessionStatusFilter, SFSymbol> = {
  'needs-you': 'questionmark.circle',
  running: 'rays',
  done: 'checkmark.circle',
  stopped: 'stop.circle',
  failed: 'exclamationmark.circle',
  legacy: 'clock.arrow.circlepath',
};

export interface SessionsFilterDropdownProps {
  scope: SessionScope;
  statuses: ReadonlySet<SessionStatusFilter>;
  archived: boolean;
  /** True when any filter (scope !== 'all', statuses, or archived) is active. */
  active: boolean;
  onSelectScope: (scope: SessionScope) => void;
  onToggleStatus: (status: SessionStatusFilter) => void;
  onToggleArchived: () => void;
  onReset: () => void;
}

export function SessionsFilterDropdown(props: SessionsFilterDropdownProps) {
  if (NATIVE_MENU_AVAILABLE) {
    return <NativeIosFilterMenu {...props} />;
  }
  return (
    <FallbackFilterMenu {...props} />
  );
}

/**
 * Native iOS pull-down menu (`SwiftUI.Menu` via `NativeMenuButton`).
 * Mounted directly inside `CollapsibleLargeHeader`'s `GlassButtons` circle so
 * tapping it morphs cleanly into the iOS 26 Liquid Glass system menu.
 */
function NativeIosFilterMenu({
  scope,
  statuses,
  archived,
  active,
  onSelectScope,
  onToggleStatus,
  onToggleArchived,
  onReset,
}: SessionsFilterDropdownProps) {
  const { t } = useTranslation();

  const items = React.useMemo<NativeMenuItem[]>(() => {
    const scopeSection: NativeMenuItem = {
      type: 'section',
      title: 'Show',
      items: SESSION_SCOPES.map(({ value, label }) => ({
        type: 'action',
        title: label,
        systemImage: SCOPE_SF_SYMBOL[value],
        toggle: true,
        checked: scope === value,
        onPress: () => {
          haptics.selection();
          onSelectScope(value);
        },
      })),
    };

    const statusSection: NativeMenuItem = {
      type: 'section',
      title: 'Status',
      items: SESSION_STATUS_FILTERS.map((status) => ({
        type: 'action',
        title: sessionStatusLabel(status),
        systemImage: STATUS_SF_SYMBOL[status],
        toggle: true,
        keepOpen: true,
        checked: statuses.has(status),
        onPress: () => onToggleStatus(status),
      })),
    };

    const viewItems: NativeMenuItem[] = [
      {
        type: 'section',
        items: [
          {
            type: 'action',
            title: t('sessions.archivedView'),
            systemImage: 'archivebox',
            toggle: true,
            checked: archived,
            onPress: onToggleArchived,
          },
          ...(active
            ? [
                {
                  type: 'action' as const,
                  title: 'Reset',
                  systemImage: 'arrow.counterclockwise' as const,
                  destructive: true,
                  onPress: onReset,
                },
              ]
            : []),
        ],
      },
    ];

    return [scopeSection, statusSection, ...viewItems];
  }, [scope, statuses, archived, active, onSelectScope, onToggleStatus, onToggleArchived, onReset, t]);

  return (
    <NativeMenuButton
      systemImage={active ? 'line.3.horizontal.decrease.circle.fill' : 'line.3.horizontal.decrease'}
      accessibilityLabel="Filter sessions"
      menuOrder="fixed"
      size={HEADER_BUTTON_PT}
      iconSize={19}
      items={items}
    />
  );
}

function FallbackFilterMenu({
  scope,
  statuses,
  archived,
  active,
  onSelectScope,
  onToggleStatus,
  onToggleArchived,
  onReset,
}: SessionsFilterDropdownProps) {
  const { t } = useTranslation();
  const select = (action: () => void) => () => {
    haptics.selection();
    action();
  };
  return (
    <AnchoredMenu
      align="end"
      accessibilityLabel="Filter sessions"
      trigger={(open, expanded) => (
        <Button
          variant="ghost"
          size={HEADER_BUTTON_SIZE}
          className="rounded-full"
          onPress={() => {
            haptics.tap();
            open();
          }}
          accessibilityLabel="Filter sessions"
          accessibilityHint="Opens the session filter menu"
          accessibilityState={{ expanded }}>
          <Icon
            as={FunnelIcon}
            size={HEADER_ICON_SIZE}
            className={active ? 'text-primary' : 'text-foreground'}
            weight={active ? 'fill' : undefined}
          />
        </Button>
      )}>
      <MenuLabel>Show</MenuLabel>
      {SESSION_SCOPES.map(({ value, label }) => (
        <MenuRow
          key={value}
          radio
          keepOpen
          icon={SCOPE_ICON[value]}
          label={label}
          checked={scope === value}
          onPress={select(() => onSelectScope(value))}
        />
      ))}
      <MenuSeparator />
      <MenuLabel>Status</MenuLabel>
      {SESSION_STATUS_FILTERS.map((status) => (
        <MenuRow
          key={status}
          keepOpen
          leading={
            <SessionStatusMark status={status} waitingOn={status === 'needs-you' ? 'answer' : undefined} />
          }
          label={sessionStatusLabel(status)}
          checked={statuses.has(status)}
          onPress={select(() => onToggleStatus(status))}
        />
      ))}
      <MenuSeparator />
      <MenuRow
        keepOpen
        icon={ArchiveIcon}
        label={t('sessions.archivedView')}
        checked={archived}
        onPress={select(onToggleArchived)}
      />
      {active ? <MenuRow icon={ArrowCounterClockwiseIcon} label="Reset" onPress={onReset} /> : null}
    </AnchoredMenu>
  );
}
