'use client';

import type { BotAvatar } from '@kortix/sdk';
import { isMyKortixAgentName } from '@kortix/shared';
import { createContext, useContext } from 'react';

/** What a person set for an agent's face; the slug decides what is not set. */
export interface AgentFace {
  color?: string | null;
  avatar?: BotAvatar | null;
  builtin?: boolean;
}

/** The faces of the open workspace's agents, by slug. */
export type AgentFaces = Readonly<Record<string, AgentFace>>;

const NO_FACES: AgentFaces = {};

/**
 * The open workspace's faces (`AgentFacesProvider`). It holds plain data and
 * reads nothing, so a mark outside a workspace renders and makes no request.
 */
export const AgentFacesContext = createContext<AgentFaces>(NO_FACES);

export function useAgentFaces(): AgentFaces {
  return useContext(AgentFacesContext);
}

/** The face of `slug`, or undefined when it names no agent of `faces`. */
export function agentFaceOf(faces: AgentFaces, slug: string): AgentFace | undefined {
  if (isMyKortixAgentName(slug)) return { builtin: true };
  return Object.hasOwn(faces, slug) ? faces[slug] : undefined;
}
