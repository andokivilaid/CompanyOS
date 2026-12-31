import { memo } from 'react';
import { View } from 'react-native';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { olderHistoryControl, type OlderHistoryInput } from '@/lib/session/older-history';

/** "Show 100 earlier messages" above the first turn, in the live thread and in the saved copy. */
export const OlderMessagesButton = memo(function OlderMessagesButton({
  onPress,
  ...input
}: OlderHistoryInput & { onPress: () => void }) {
  const control = olderHistoryControl(input);
  if (!control) return null;
  return (
    <View className="items-center px-4 pb-6 pt-2">
      <Button variant="secondary" size="sm" className="rounded-full" disabled={control.disabled} onPress={onPress}>
        <Text>{control.label}</Text>
      </Button>
    </View>
  );
});
