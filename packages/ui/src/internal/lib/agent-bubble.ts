import type { BotAvatar } from '@kortix/sdk';
import type { CSSProperties } from 'react';

import { resolvePixelBotConfig } from '../components/pixel-bot';

const HEX = /^#[0-9a-f]{6}$/i;

/**
 * The Agent's color shows at 40% over the page, so the tint follows any theme. A little of the text
 * color sits under it, more the closer the color is to the page's: a black bubble in dark mode, or a
 * white one in light mode, stays visible without an outline, and any other keeps its text readable
 * (4.4:1 or more). Set on the element that takes `agentBubbleStyle`.
 */
export const AGENT_TINT_CLASS =
  '[--agent-tint:40%] [--agent-base:calc(var(--agent-light)*10%)] dark:[--agent-base:calc((1-var(--agent-light))*20%)]';

/** How light a `#rrggbb` color looks, 0 (black) to 1 (white). */
function lightness(hex: string): number {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  return Math.round(((0.299 * r + 0.587 * g + 0.114 * b) / 255) * 100) / 100;
}

/**
 * The variable that paints a person's own messages: the Agent's exact color at 40% opacity.
 * Undefined: no color, or not `#rrggbb`, so the bubble keeps its plain fill.
 */
export function agentBubbleStyle(color: string | null | undefined): CSSProperties | undefined {
  if (!color || !HEX.test(color)) return undefined;
  return {
    '--agent-light': lightness(color),
    '--agent-bubble': `color-mix(in srgb, ${color} var(--agent-tint), color-mix(in srgb, var(--foreground) var(--agent-base), transparent))`,
  } as CSSProperties;
}

/** An Agent's two colors, as saved. */
export interface AgentLook {
  /** The person's messages. Unset: they take the avatar's color. */
  color: string | undefined;
  avatar: BotAvatar | undefined;
}

const avatarColor = (slug: string, look: AgentLook) => resolvePixelBotConfig(slug, look.color, look.avatar).color.toLowerCase();

/** The color a person's messages show: the one picked for them, else the avatar's. */
export function agentMessageColor(slug: string, look: { color?: string | null; avatar?: BotAvatar | null }): string {
  return (look.color ?? resolvePixelBotConfig(slug, look.color, look.avatar).color).toLowerCase();
}

/** A new message color. The avatar keeps the color it shows now, so it never follows. */
export function withMessageColor(slug: string, look: AgentLook, next: string | undefined): AgentLook {
  return { color: next, avatar: look.avatar?.color ? look.avatar : { ...look.avatar, color: avatarColor(slug, look) } };
}

/**
 * A new avatar, or none (reset). The message color goes with it only while the
 * two still match; one a person picked for the messages stays.
 */
export function withAvatar(slug: string, look: AgentLook, next: BotAvatar | undefined): AgentLook {
  const matched = !look.color || look.color.toLowerCase() === avatarColor(slug, look);
  if (matched) return { color: next?.color, avatar: next };
  // An avatar without a color of its own would show the messages' color.
  return { color: look.color, avatar: next?.color ? next : { ...next, color: resolvePixelBotConfig(slug).color } };
}
