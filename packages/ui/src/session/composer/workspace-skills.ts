import type { Command } from '@kortix/sdk/react';

/**
 * The commands a session composer offers: the runtime's list, which carries
 * the agent's granted skills. A runtime that lists no skill (not answered
 * yet, or its sandbox is stopped) falls back to the workspace's skills, so
 * `@skills:` on a session page lists what it lists on the project home.
 *
 * Offer only: a chip runs as a command only when the runtime's own list has
 * it (the composer's `runnableCommands`); a fallback skill sends as text
 * naming it (`planDraftSubmission`).
 */
export function withWorkspaceSkills(
  runtime: readonly Command[] | undefined,
  workspaceSkills: readonly { name: string; description?: string | null }[] | undefined,
): Command[] {
  const listed = runtime ?? [];
  if (listed.some((command) => command.source === 'skill')) return [...listed];
  const names = new Set(listed.map((command) => command.name));
  return [
    ...listed,
    ...(workspaceSkills ?? [])
      .filter((skill) => !names.has(skill.name))
      .map((skill): Command => ({
        name: skill.name,
        description: skill.description ?? undefined,
        source: 'skill',
        template: '',
        hints: [],
      })),
  ];
}
