/**
 * Pure logic behind the project tool renderers
 * (`components/session/tool/tools/project-*-tool.tsx`).
 *
 * Triggers are ported from apps/web `tool/tools/project-*-tool.tsx` with the
 * English copy from `apps/web/translations/en.json`.
 */

import { parseProjectCreateOutput, parseProjectSelectOutput } from './projects-tool-output';

export interface ProjectTrigger {
  title: string;
  subtitle?: string;
  args?: string[];
}

/** `hardcodedUi.i18nComplete.text87bb59ba2f92`. */
const WORKSPACE = 'Workspace';

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function projectCreateTrigger(
  input: Record<string, unknown>,
  output: string,
  errored: boolean,
): ProjectTrigger {
  const displayName = parseProjectCreateOutput(output || '')?.name || str(input.name);
  return { title: WORKSPACE, subtitle: errored ? displayName || 'failed' : displayName };
}

export function projectSelectTrigger(
  input: Record<string, unknown>,
  output: string,
  errored: boolean,
): ProjectTrigger {
  const name = parseProjectSelectOutput(output || '')?.name || str(input.project);
  if (errored) return { title: WORKSPACE, subtitle: name || 'failed' };
  return { title: 'Workspace Active', subtitle: name };
}

export function projectGetTrigger(input: Record<string, unknown>): ProjectTrigger {
  return { title: 'Workspace Details', subtitle: str(input.name) || 'Fetching...' };
}

/** `project_list`: "global workspace" once a project parsed. */
export function projectListSubtitle(count: number): string | undefined {
  return count > 0 ? 'global workspace' : undefined;
}

export function projectDeleteTrigger(input: Record<string, unknown>): ProjectTrigger {
  const project = str(input.project);
  return {
    title: WORKSPACE,
    subtitle: 'Workspace delete disabled',
    args: project ? [project] : undefined,
  };
}
