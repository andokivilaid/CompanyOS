'use client';

import type { CSSProperties } from 'react';
import { agentDisplayName, isMyKortixAgentName } from '@kortix/shared';

import { Hint } from '../../primitives/hint';
import { cn } from '../lib/utils';
import { agentFaceOf, useAgentFaces } from './agent-faces';
import { AGENT_MARK_TILE, AgentMarkGlyph, agentMarkVars, type AgentMarkSize } from './agent-glyph';
import { agentColorVars, BotMarkTile } from './bot-mark';
import { resolvePixelBotConfig } from './pixel-bot/core';
import { PixelBotAvatar } from './pixel-bot/react/PixelBotAvatar';

export { AgentMarkGlyph, agentMarkTileClass, agentMarkVars, type AgentMarkSize } from './agent-glyph';

/**
 * An agent's face wherever it appears: pickers, rows, chips. It is the avatar
 * the agent page shows: the saved one from the open workspace
 * (`AgentFacesProvider`), else the default its slug gives. My Kortix keeps the
 * Kortix logo. `slug` is the agent's name in kortix.yaml, never a display name.
 */
export function AgentMark({
  slug,
  size = 14,
  tile = AGENT_MARK_TILE[size],
  label,
  className,
  hint = true,
}: {
  slug: string;
  size?: AgentMarkSize;
  /** Tile edge in px, when the tile must match a neighbour's height. */
  tile?: number;
  /** The hover hint. Defaults to the agent's display name. */
  label?: string;
  className?: string;
  /** False: the control around the mark names the agent itself (the agent rail), so the mark has no hint of its own. */
  hint?: boolean;
}) {
  const face = agentFaceOf(useAgentFaces(), slug);
  const mark = (
    <BotMarkTile
      bot={{ ...face, bot_id: slug }}
      tile={tile}
      animated={false}
      // The radius shows only where a host rings the tile (a pile of agents).
      className={cn(size >= 28 ? 'rounded-lg' : 'rounded-md', className)}
    />
  );
  if (!hint) return mark;
  // A mark is a face, not a name: the hover hint says whose face it is.
  return (
    <Hint side="top" sideOffset={6} alignOffset={0} label={label ?? agentDisplayName(slug)}>
      {mark}
    </Hint>
  );
}

/**
 * An agent's face inside a line of text or a chip: no tile, no hint. My Kortix
 * keeps its pixel logo. `known`: the caller knows `slug` is a workspace agent.
 * Without it, a slug that names none (a subagent's handle) keeps its pixel mark.
 */
export function AgentInlineMark({ slug, size = 14, known = false }: { slug: string; size?: AgentMarkSize; known?: boolean }) {
  const face = agentFaceOf(useAgentFaces(), slug);
  if (isMyKortixAgentName(slug) || face?.builtin || (!face && !known)) {
    return (
      <span aria-hidden className="inline-flex shrink-0" style={agentMarkVars(slug)}>
        <AgentMarkGlyph slug={slug} size={size} trim />
      </span>
    );
  }
  return <PixelBotAvatar slug={slug} color={face?.color} avatar={face?.avatar} size={size} animated={false} />;
}

/** `agentMarkVars` in the color of the face `AgentInlineMark` draws, for a surface tinted with it. */
export function useAgentMarkVars(slug: string, known = false): CSSProperties {
  const face = agentFaceOf(useAgentFaces(), slug);
  if (isMyKortixAgentName(slug) || face?.builtin || (!face && !known)) return agentMarkVars(slug);
  return { ...agentColorVars(resolvePixelBotConfig(slug, face?.color, face?.avatar).color) };
}

export { agentDisplayName } from '@kortix/shared';
