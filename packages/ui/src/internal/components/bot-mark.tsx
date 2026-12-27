'use client';

import type { Bot, BotAvatar } from '@kortix/sdk';
import type { ComponentProps, CSSProperties } from 'react';

import { isMyKortixBot } from '../../lib/bot-identity';
import { cn } from '../../lib/utils';
import { KortixLogo } from '../../primitives/kortix-logo';
import { AgentMarkGlyph, agentMarkTileClass, agentMarkVars, type AgentMarkSize } from './agent-glyph';
import { PixelBotAvatar } from './pixel-bot/react/PixelBotAvatar';

/** Mark size to tile edge in px, as `AgentMark` pairs them (whole-pixel cells). */
const BOT_TILE = { 14: 20, 21: 28, 28: 40, 42: 56 } as const;

/** A `#rgb` or `#rrggbb` color from kortix.yaml; anything else is ignored. */
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/**
 * The tile colours for an agent's own `color`: the color paints the mark, and
 * a faint mix of it paints the tile. Undefined when the agent has no valid
 * color, so the slug's own tone stays.
 */
export function agentColorVars(color: string | null | undefined): CSSProperties | undefined {
  if (!color || !HEX_COLOR.test(color)) return undefined;
  return {
    '--mark-ink': color,
    '--mark-tile': `color-mix(in oklab, ${color} 16%, transparent)`,
  } as CSSProperties;
}

/**
 * A pixel mark on its tinted tile, for any slug: a Bot or a
 * template (`botTemplateMarkSlug`). `tile` sets the tile edge in px when it
 * must differ from the mark's default pair (the 32px sidebar row, the large
 * template cards). Tiles of 40px and up take the panel radius. `color`: the
 * agent's color from kortix.yaml, which replaces the slug's tone.
 */
export function PixelMarkTile({
  slug,
  size,
  tile,
  color,
  className,
  ...props
}: {
  slug: string;
  size: AgentMarkSize;
  tile: number;
  color?: string | null;
} & Omit<ComponentProps<'span'>, 'color' | 'style' | 'children'>) {
  return (
    <span
      {...props}
      aria-hidden
      data-slot="agent-mark"
      style={{ ...agentMarkVars(slug), ...agentColorVars(color), width: tile, height: tile }}
      className={cn(
        'inline-flex shrink-0 items-center justify-center bg-(--mark-tile)',
        tile >= 40 ? 'rounded-xl' : tile >= 28 ? 'rounded-lg' : 'rounded-md',
        agentMarkTileClass(slug),
        className,
      )}
    >
      <AgentMarkGlyph slug={slug} size={size} />
    </span>
  );
}

/**
 * The Bot's mark on its tile, without the hover hint: for a control that
 * already names the Bot (a rail button, a sidebar row, a card, the settings
 * hero): the one Bot face on every surface. 14px on a 20px tile by default;
 * 21px on 28px, 28px on 40px, 42px on 56px, or on `tile` px when it is set. My Kortix
 * shows the Kortix logo on the sidebar-accent tile, as the agent rail draws it;
 * every other Bot shows its Sculptured Pixel Bot avatar. Span props pass
 * through, so a hint can wrap the tile.
 */
export function BotMarkTile({
  bot,
  size = 14,
  tile,
  animated = true,
  interactive = false,
  className,
  ...props
}: {
  bot: Pick<Bot, 'bot_id'> & {
    color?: string | null;
    avatar?: BotAvatar | null;
    status?: Bot['status'];
    builtin?: boolean;
  };
  size?: keyof typeof BOT_TILE;
  tile?: number;
  animated?: boolean;
  interactive?: boolean;
} & Omit<ComponentProps<'span'>, 'style' | 'children'>) {
  const edge = tile ?? BOT_TILE[size];
  if (isMyKortixBot(bot)) {
    const glyph = edge >= 56 ? 24 : edge >= 28 ? 14 : 10;
    return (
      <span
        {...props}
        aria-hidden
        data-slot="agent-mark"
        style={{ width: edge, height: edge }}
        className={cn(
          'bg-sidebar-accent text-foreground inline-flex shrink-0 items-center justify-center',
          edge >= 40 ? 'rounded-xl' : edge >= 28 ? 'rounded-lg' : 'rounded-md',
          className,
        )}
      >
        {/* Rows force every svg to their icon size (`[&_svg]:size-4!`); the doubled class outranks it, so the glyph keeps its size. */}
        <span className="inline-flex [&&_svg]:size-(--glyph)!" style={{ '--glyph': `${glyph}px` } as CSSProperties}>
          <KortixLogo variant="icon" size={glyph} />
        </span>
      </span>
    );
  }
  return (
    <span
      {...props}
      aria-hidden
      data-slot="agent-mark"
      style={{ width: edge, height: edge }}
      className={cn('inline-flex shrink-0 items-center justify-center', className)}
    >
      <PixelBotAvatar
        slug={bot.bot_id}
        color={bot.color}
        avatar={bot.avatar}
        status={bot.status ?? 'idle'}
        size={edge}
        animated={animated}
        interactive={interactive}
      />
    </span>
  );
}
