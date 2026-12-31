/**
 * SessionChangeRequestsButton — the pull request icon before the thread's
 * `···`, in one button group with it (Jay, 2026-12-24). Shown once the session
 * opened a change request. A tap opens the change request sheet
 * (`SessionChangeRequestSheets`).
 *
 * It says how the requests stand without a tap (`summarizeSessionChanges`):
 * - waiting on this viewer: the blue icon and their number (`CountBadge`);
 * - auto-merge checks one now: the spinner;
 * - else the icon alone, in the colour of its state: blue open, orange changes
 *   requested, green applied, muted closed.
 * The words live in `accessibilityLabel`.
 */
import * as React from 'react';
import { Keyboard } from 'react-native';
import { useColorScheme } from 'nativewind';
import { useTranslation } from 'react-i18next';

import { CountBadge } from '@/components/kortix/count-badge';
import { HEADER_BUTTON_SIZE, HEADER_ICON_SIZE } from '@/components/kortix/header-button';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { haptics } from '@/lib/haptics';
import { GitPullRequestIcon } from '@/lib/icons';
import {
  summarizeSessionChanges,
  type ChangeItem,
  type SessionChangesState,
} from '@/lib/session/session-change-requests';
import { THEME } from '@/lib/utils/theme';

import { SessionChangeRequestsContext } from './session-change-requests-context';

const STATE_TONE: Record<SessionChangesState, 'blue' | 'orange' | 'green' | null> = {
  needs_you: 'blue',
  checking: null,
  open: 'blue',
  changes_requested: 'orange',
  applied: 'green',
  closed: null,
};

interface SessionChangeRequestsButtonProps {
  /** The session's change requests (`sessionChangeRequests`), at least one. */
  items: readonly ChangeItem[];
  onPress: () => void;
}

export function SessionChangeRequestsButton({ items, onPress }: SessionChangeRequestsButtonProps) {
  const { t } = useTranslation();
  const { colorScheme } = useColorScheme();
  const theme = colorScheme === 'dark' ? 'dark' : 'light';
  const recordOf = React.useContext(SessionChangeRequestsContext)?.recordOf;
  const summary = React.useMemo(() => summarizeSessionChanges(items, recordOf), [items, recordOf]);
  if (!summary) return null;

  const { state } = summary;
  const count = summary.needsYou.length;
  const tone = STATE_TONE[state];
  return (
    <Button
      testID="session-change-requests-button"
      variant="ghost"
      size={count > 0 ? 'default' : HEADER_BUTTON_SIZE}
      className={count > 0 ? 'gap-1.5 rounded-full pl-3 pr-1' : 'rounded-full'}
      onPress={() => {
        haptics.tap();
        Keyboard.dismiss();
        onPress();
      }}
      accessibilityLabel={t(`review.session.button.${state}`, { count })}
      hitSlop={{ top: 10, bottom: 10, left: 0, right: 0 }}>
      {state === 'checking' ? (
        <KortixLoader customSize={HEADER_ICON_SIZE - 4} />
      ) : (
        <Icon
          as={GitPullRequestIcon}
          size={HEADER_ICON_SIZE}
          color={tone ? THEME.accent[theme][tone] : THEME[theme].mutedForeground}
        />
      )}
      <CountBadge count={count} tone="waiting" className="rounded-full" />
    </Button>
  );
}
