import React from 'react';
import type { Command } from '@/lib/session/runtime-data';
import { SuggestionCard, SuggestionRow } from './MentionSuggestions';

/** `/` commands: the mention list's card and rows, the command's name only. */
export function SlashCommandSuggestions({
  commands,
  selectedIndex,
  onSelect,
}: {
  commands: Command[];
  selectedIndex: number;
  onSelect: (cmd: Command) => void;
}) {
  return (
    <SuggestionCard>
      {commands.map((cmd, i) => (
        <SuggestionRow key={cmd.name} label={cmd.name} selected={i === selectedIndex} onPress={() => onSelect(cmd)} />
      ))}
    </SuggestionCard>
  );
}
