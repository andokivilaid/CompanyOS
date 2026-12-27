/**
 * SessionChangeRequests — the change requests one turn opened, at the end of
 * that turn (web: the turn's change request outcome cards, `TurnOutcomes`).
 *
 * The show tool's inline look (`ShowTool`): one `SettingsGroup rounded-lg` of
 * dense rows. A row is the Review page's row for the same item — its kind icon
 * in its status tone, the title, and "Change request #N · <state>" — and a tap
 * calls `onOpen`, which opens the page's one `ReviewDetailSheet` (the sheet the
 * Review page opens), so Merge and Request changes work here too.
 *
 * The state line reads the request itself when the session's list has it
 * (`SessionChangeRequestsContext`): "Merged automatically", "Reverted in
 * commit …", "Checking", or a held request's reason (Config Volume P1.8). A
 * merged, not reverted request shows Revert to a viewer who may merge; it
 * opens the page's one confirm dialog (`RevertChangeRequestDialog`).
 *
 * `SessionPage` reads the project's Review list once and anchors each change
 * request to its turn (`anchorChangeRequests`). Before KRTX-1678 every card sat
 * in the list footer, pinned under the newest turn whatever turn opened it.
 */
import * as React from 'react';
import { useColorScheme } from 'nativewind';

import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { REVIEW_KIND_ICONS } from '@/components/review/review-icons';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { reviewItemTone } from '@/lib/review/review-meta';
import {
  canRevertChangeRequest,
  changeRequestStatusLabel,
  type ChangeItem,
} from '@/lib/session/session-change-requests';
import { THEME } from '@/lib/utils/theme';

import { SessionChangeRequestsContext } from './session-change-requests-context';

interface SessionChangeRequestsProps {
  /** This turn's change requests, oldest first. One stable array per turn. */
  items: readonly ChangeItem[];
  /** Opens the review sheet for one change request. Must be stable. */
  onOpen: (id: string) => void;
}

function SessionChangeRequestsImpl({ items, onOpen }: SessionChangeRequestsProps) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const requests = React.useContext(SessionChangeRequestsContext);

  return (
    <SettingsGroup parentClassName="rounded-lg">
      {items.map((item) => {
        const tone = reviewItemTone(item.kind, item.status);
        const record = item.detail.crId ? requests?.recordOf(item.detail.crId) : undefined;
        const label = changeRequestStatusLabel(item, record);
        const revert =
          record && requests && canRevertChangeRequest(record, requests.canMerge) ? (
            <Button
              variant="secondary"
              size="sm"
              accessibilityLabel={`Revert change request #${record.number}`}
              onPress={() => {
                haptics.tap();
                requests.requestRevert(record);
              }}>
              <Text>Revert</Text>
            </Button>
          ) : undefined;
        return (
          <SettingsRow
            key={item.id}
            leading={
              <Icon
                as={REVIEW_KIND_ICONS[item.kind]}
                size={20}
                color={tone === 'muted' ? THEME[isDark ? 'dark' : 'light'].mutedForeground : THEME.accent[isDark ? 'dark' : 'light'][tone]}
              />
            }
            label={item.title}
            description={label}
            dense
            accessibilityLabel={`${item.title}, ${label}`}
            right={revert}
            onPress={() => {
              haptics.tap();
              onOpen(item.id);
            }}
          />
        );
      })}
    </SettingsGroup>
  );
}

export const SessionChangeRequests = React.memo(SessionChangeRequestsImpl);
