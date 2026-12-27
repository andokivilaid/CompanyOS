'use client';

import { type Command, useProjectConfig, useRuntimeAgents } from '@kortix/sdk/react';
import { useMemo } from 'react';

import { withWorkspaceSkills } from '../../session/composer/workspace-skills';

/** An agent chat runs no command itself. One stable list, so the composer does not redraw. */
const NO_COMMANDS: Command[] = [];

/**
 * What `@` and `/` offer in an agent's chat: the workspace's skills and agents, this agent's own work first. A
 * picked skill goes out by name in the words of the message.
 */
export function useAgentMentions(projectId: string, agentName: string) {
  const { data: agents } = useRuntimeAgents({ projectId });
  const skills = useProjectConfig(projectId)?.skills;
  const commands = useMemo(() => withWorkspaceSkills(undefined, skills), [skills]);
  return { agents, selectedAgent: agentName, commands, commandsResolved: true, runnableCommands: NO_COMMANDS } as const;
}
