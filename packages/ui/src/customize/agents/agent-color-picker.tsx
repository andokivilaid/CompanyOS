'use client';

import { ArrowCounterClockwiseIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ColorPickerPanel } from '../../primitives/color-picker';
import Hint from '../../primitives/hint';
import { Popover, PopoverContent, PopoverTrigger } from '../../primitives/popover';
import { AGENT_TINT_CLASS, agentBubbleStyle } from '../../internal/lib/agent-bubble';
import { AGENT_COLORS } from './agent-overview';

const PRESETS = AGENT_COLORS.map((color) => color.hex);

/**
 * The agent's color as a sample of the message it paints: the button wears the
 * bubble's own tint, and opens the swatches and the custom field. While it
 * differs from the avatar's color, Reset takes that one again.
 */
export function AgentColorPicker({ value, avatarColor, onChange }: { value: string; avatarColor: string; onChange: (next: string | undefined) => void }) {
  const t = useTranslations('agentEditor.tabs');
  const style = agentBubbleStyle(value);
  const nameOf = (hex: string) => {
    const named = AGENT_COLORS.find((color) => color.hex === hex.toLowerCase());
    return named ? t(named.name) : t('colorCustom');
  };
  const name = nameOf(value);
  return (
    <div className="flex items-center gap-1">
      {value !== avatarColor ? (
        <Hint label={t('colorReset')} side="top">
          <Button variant="ghost" size="icon" aria-label={t('colorReset')} className="text-muted-foreground" onClick={() => onChange(undefined)}>
            <ArrowCounterClockwiseIcon />
          </Button>
        </Hint>
      ) : null}
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            style={style}
            aria-label={`${t('messageColor')}: ${name}`}
            data-testid="agent-color"
            className={cn(
              AGENT_TINT_CLASS,
              'text-foreground focus-visible:ring-ring ring-offset-background flex h-8 cursor-pointer items-center rounded-xl rounded-br-md bg-[var(--agent-bubble,var(--muted))] px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-offset-2',
            )}
          >
            {t('colorSample')}
          </button>
        </PopoverTrigger>
        {/* 7 dots of 6 + 8 gaps of 2 + 2·4 padding + the 1px divider = 66 spacing units; +2px is the border. */}
        <PopoverContent align="end" aria-label={t('messageColor')} className="w-[calc(66*var(--spacing)+3px)] overflow-hidden p-0">
          <ColorPickerPanel value={value} presets={PRESETS} onChange={onChange} customLabel={t('colorCustom')} presetLabel={nameOf} />
        </PopoverContent>
      </Popover>
    </div>
  );
}
