import { useContext, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { changeRequestsAwaitingViewer, type ChangeItem } from '@/lib/session/session-change-requests';

import { SessionChangeRequestsContext } from './session-change-requests-context';

/**
 * "Approve this change?" above the chat input: the session's change requests
 * that wait on this person, one at a time (web: `SessionChangeRequestPrompt`).
 * A tap opens the page's one review sheet, where Merge, Ask for changes and
 * Dismiss are. It leaves once the request is decided, here or elsewhere.
 */
export function SessionPendingChangeRequests({
  items,
  onOpen,
}: {
  /** The session's change requests (`sessionChangeRequests`). */
  items: readonly ChangeItem[];
  onOpen: (id: string) => void;
}) {
  const { t } = useTranslation();
  const records = useContext(SessionChangeRequestsContext);
  const [currentId, setCurrentId] = useState<string | null>(null);
  // One that auto-merge checks right now waits on nobody yet.
  const pending = changeRequestsAwaitingViewer(items).filter(
    (item) => !item.detail.crId || records?.recordOf(item.detail.crId)?.auto_merge?.status !== 'checking',
  );
  const index = Math.max(0, pending.findIndex((item) => item.id === currentId));
  const current = pending[index];
  // Stay on the one shown when a newer one arrives: the button must not change under a tap.
  if (current && current.id !== currentId) setCurrentId(current.id);
  if (!current) return null;

  return (
    <View testID="session-pending-change-requests" className="gap-1 px-4 pb-2">
      <Text variant="muted">
        {pending.length > 1 ? `${index + 1} / ${pending.length} · ` : ''}
        {t('approvals.changeRequestAsk')}
      </Text>
      <View className="flex-row items-center gap-1">
        {pending.length > 1 ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={index === 0}
            onPress={() => setCurrentId(pending[index - 1].id)}
          >
            <Text>{t('common.previous')}</Text>
          </Button>
        ) : null}
        <Button
          variant="secondary"
          size="sm"
          className="flex-1 rounded-full"
          onPress={() => {
            haptics.tap();
            onOpen(current.id);
          }}
        >
          <Text numberOfLines={1}>{current.title}</Text>
        </Button>
        {pending.length > 1 ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={index === pending.length - 1}
            onPress={() => setCurrentId(pending[index + 1].id)}
          >
            <Text>{t('common.next')}</Text>
          </Button>
        ) : null}
      </View>
    </View>
  );
}
