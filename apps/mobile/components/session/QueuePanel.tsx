/**
 * The messages waiting to send, as the top section of the composer card
 * (design.md, "Thread additions"). Collapsed: one line, the count and the
 * first message. Expanded: one row per message with Send now (Try again on a
 * failed row) and Remove, the composer's 36pt round controls.
 */
import { memo, useCallback, useRef, useState } from 'react';
import { FlatList, View, useWindowDimensions } from 'react-native';
import type { SessionPrompt, SessionPromptActions } from '@kortix/sdk';
import { COMPOSER_CONTROL_HIT_SLOP } from '@/components/kortix/composer';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Separator } from '@/components/ui/separator';
import { Text } from '@/components/ui/text';
import { CaretDownIcon, ClockIcon, WarningCircleIcon, XIcon } from '@/lib/icons';
import type { AvatarPerson } from '@/lib/session/participants';
import {
  queueHeaderLabel,
  queueRowCaption,
  queueRowSendLabel,
  queueRowText,
} from '@/lib/session/queue-undo';
import { ParticipantAvatar } from './ParticipantAvatar';

interface QueuePanelProps {
  messages: SessionPrompt[];
  senderOf: (prompt: SessionPrompt) => AvatarPerson | null;
  actionsOf: (prompt: SessionPrompt) => SessionPromptActions;
  onRemove: (id: string) => Promise<void>;
  onSendNow: (id: string) => Promise<void>;
  /** Optional: stops the active turn and sends this queued prompt immediately. */
  onStopAndSend?: (id: string) => Promise<void>;
}

const rowText = (row: SessionPrompt) =>
  queueRowText(row.text) || (row.attachments?.length ? 'Attachment' : 'Message');

const promptKey = (row: SessionPrompt) => row.prompt_id;

const QueueMessageRow = memo(function QueueMessageRow({
  row,
  index,
  total,
  sender,
  actions,
  busy,
  disabled,
  onSendNow,
  onStopAndSend,
  onRemove,
}: {
  row: SessionPrompt;
  index: number;
  total: number;
  sender: AvatarPerson | null;
  actions: SessionPromptActions;
  busy: boolean;
  disabled: boolean;
  onSendNow: (promptId: string) => void;
  onStopAndSend?: (promptId: string) => void;
  onRemove: (promptId: string) => void;
}) {
  const caption = queueRowCaption(row);
  const useStopAndSend = Boolean(onStopAndSend) && row.state !== 'failed';
  const sendLabel = useStopAndSend ? 'Stop & send now' : queueRowSendLabel(row);
  const text = rowText(row);
  const handlePrimary = useCallback(
    () => (useStopAndSend ? onStopAndSend?.(row.prompt_id) : onSendNow(row.prompt_id)),
    [useStopAndSend, onStopAndSend, onSendNow, row.prompt_id],
  );
  const handleRemove = useCallback(() => onRemove(row.prompt_id), [onRemove, row.prompt_id]);
  return (
    <View
      accessibilityLabel={`Queued message ${index + 1} of ${total}`}
      className="min-h-11 flex-row items-center gap-2 py-1 pl-2">
      {sender && <ParticipantAvatar person={sender} />}
      <View className={busy ? 'min-w-0 flex-1 opacity-50' : 'min-w-0 flex-1'}>
        <Text variant="small" numberOfLines={2} className="leading-5">
          {text}
        </Text>
        {caption && (
          <Text
            variant="muted"
            // Why a message was not sent reads whole.
            numberOfLines={row.state === 'failed' ? undefined : 2}
            className={row.state === 'failed' ? 'text-xs text-destructive' : 'text-xs'}>
            {caption}
          </Text>
        )}
      </View>
      {actions.own && (
        <Button
          variant="secondary"
          size="sm"
          className="rounded-full"
          hitSlop={COMPOSER_CONTROL_HIT_SLOP}
          disabled={disabled}
          accessibilityLabel={`${sendLabel}: ${text}`}
          accessibilityHint={
            row.state === 'failed'
              ? undefined
              : useStopAndSend
                ? 'Stops the running reply and sends this message now'
                : 'Sends this message next'
          }
          onPress={handlePrimary}>
          <Text>{sendLabel}</Text>
        </Button>
      )}
      {actions.removable && (
        <Button
          variant="ghost"
          size="icon-md"
          className="rounded-full"
          hitSlop={COMPOSER_CONTROL_HIT_SLOP}
          disabled={disabled}
          accessibilityLabel={`Remove from queue: ${text}`}
          onPress={handleRemove}>
          <Icon as={XIcon} size={16} className="text-muted-foreground" />
        </Button>
      )}
    </View>
  );
});

export function QueuePanel({
  messages,
  senderOf,
  actionsOf,
  onRemove,
  onSendNow,
  onStopAndSend,
}: QueuePanelProps) {
  const [expanded, setExpanded] = useState(false);
  // One action at a time: a second tap before the first settles does nothing.
  const acting = useRef(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const { height } = useWindowDimensions();

  const act = useCallback(async (promptId: string, action: (id: string) => Promise<void>) => {
    if (acting.current) return;
    acting.current = true;
    setPendingId(promptId);
    try {
      await action(promptId);
    } finally {
      acting.current = false;
      setPendingId(null);
    }
  }, []);

  const handleSendNow = useCallback((promptId: string) => void act(promptId, onSendNow), [act, onSendNow]);
  const handleStopAndSend = useCallback(
    (promptId: string) => {
      if (onStopAndSend) void act(promptId, onStopAndSend);
    },
    [act, onStopAndSend],
  );
  const handleRemove = useCallback((promptId: string) => void act(promptId, onRemove), [act, onRemove]);

  const renderMessage = useCallback(
    ({ item, index }: { item: SessionPrompt; index: number }) => (
      <QueueMessageRow
        row={item}
        index={index}
        total={messages.length}
        sender={senderOf(item)}
        actions={actionsOf(item)}
        busy={pendingId === item.prompt_id}
        disabled={pendingId !== null}
        onSendNow={handleSendNow}
        onStopAndSend={onStopAndSend ? handleStopAndSend : undefined}
        onRemove={handleRemove}
      />
    ),
    [messages.length, senderOf, actionsOf, pendingId, handleSendNow, onStopAndSend, handleStopAndSend, handleRemove],
  );

  const failed = messages.filter((row) => row.state === 'failed');
  const head = failed[0] ?? messages[0];
  if (!head) return null;
  const label = queueHeaderLabel(messages.length, failed.length);
  const preview = rowText(head);

  return (
    <View>
      <Button
        variant="ghost"
        size="lg"
        onPress={() => setExpanded((open) => !open)}
        accessibilityState={{ expanded }}
        accessibilityLabel={expanded ? label : `${label}. ${preview}`}
        accessibilityHint={expanded ? 'Hides the queued messages' : 'Shows the queued messages'}
        className="w-full justify-start rounded-2xl px-2">
        <Icon
          as={failed.length ? WarningCircleIcon : ClockIcon}
          size={16}
          className={failed.length ? 'text-destructive' : 'text-muted-foreground'}
        />
        <Text variant="small" className={failed.length ? 'text-destructive' : undefined}>
          {label}
        </Text>
        {/* The button's text color would win over the variant's. */}
        <Text variant="muted" numberOfLines={1} className="min-w-0 flex-1 text-muted-foreground">
          {expanded ? '' : preview}
        </Text>
        <Icon
          as={CaretDownIcon}
          size={14}
          className="text-muted-foreground"
          style={expanded ? { transform: [{ rotate: '180deg' }] } : undefined}
        />
      </Button>
      {expanded && (
        <FlatList
          data={messages}
          keyExtractor={promptKey}
          renderItem={renderMessage}
          style={{ maxHeight: Math.min(240, height / 3) }}
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
        />
      )}
      <Separator className="mx-2 mt-1 w-auto" />
    </View>
  );
}
