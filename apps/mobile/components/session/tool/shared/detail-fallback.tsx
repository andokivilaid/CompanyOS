/**
 * The activity sheet's detail for a call whose renderer draws no body: what the
 * call was given and what it returned. A step that opens always has something to
 * read, whatever tool it is and whatever shape its output has.
 */

import { View } from 'react-native';
import type { ToolCallBlock } from '@kortix/sdk';
import { detailFields } from '@/lib/session/tools/detail-fields';
import { webSpace } from '@/lib/session/user-message';
import { MarkdownText } from '@/components/markdown/markdown-text';
import { Text } from '@/components/ui/text';
import { ToolEmptyState, ToolOutputFallback, partError, partInput, partOutput } from './infrastructure';
import { TURN_TYPE, monoFont, useTurnPalette } from './styles';

export function ToolDetailFallback({ call }: { call: ToolCallBlock }) {
  const palette = useTurnPalette();
  const fields = detailFields(partInput(call));
  const output = (partError(call) || partOutput(call)).trim();
  if (fields.length === 0 && !output) return <ToolEmptyState message="Nothing more to show" />;
  return (
    <View style={{ rowGap: webSpace(4) }}>
      {fields.map((field) => (
        <View key={field.label} style={{ rowGap: webSpace(1) }}>
          <Text variant="muted" style={[TURN_TYPE.xs, { color: palette.mutedForeground }]}>
            {field.label}
          </Text>
          <MarkdownText selectable style={[TURN_TYPE.sm, { fontFamily: monoFont, color: palette.foreground }]}>
            {field.value}
          </MarkdownText>
        </View>
      ))}
      {output ? <ToolOutputFallback output={output} toolName={call.name} /> : null}
    </View>
  );
}
