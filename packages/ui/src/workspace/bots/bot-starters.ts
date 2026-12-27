import type { BotTemplate } from './bot-templates';

/** A first thing to start, on an empty chat. `role`: the agent's own kind of work, from its template. */
export type StarterKind = 'role' | 'goal' | 'document' | 'app' | 'check' | 'ideas';

/** At most this many rows; writing your own is the last one. */
const STARTERS_MAX = 3;

/**
 * The starter rows of an empty chat, in order: the agent's own kind of work
 * first when a template says what that is, then what it can make in this
 * workspace. An engineering agent offers an app before a document. A regular
 * check always has a place, and a request for ideas fills an open one. A kind
 * the workspace does not have (`goals`, `artifacts` off) is left out. Pure.
 */
export function starterKinds({ template, goals, artifacts }: { template?: Pick<BotTemplate, 'group'>; goals: boolean; artifacts: boolean }): StarterKind[] {
  const document: StarterKind[] = artifacts ? ['document'] : [];
  const makes: StarterKind[] = template?.group === 'engineering' ? ['app', ...document] : [...document, 'app'];
  const offered: StarterKind[] = [...(template ? (['role'] as const) : []), ...(goals ? (['goal'] as const) : []), ...makes];
  const picked: StarterKind[] = [...offered.slice(0, STARTERS_MAX - 1), 'check'];
  return picked.length < STARTERS_MAX ? [...picked, 'ideas'] : picked;
}
