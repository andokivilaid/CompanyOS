/**
 * `project_select` — port of apps/web `tool/tools/project-select-tool.tsx`.
 *
 * A plain row. Its project is a sandbox project of the retired kortix-master
 * daemon (`proj-…`), not a workspace, and no current sandbox serves it: the
 * row names the project and opens nothing.
 */

import { useMemo } from 'react';
import { FolderIcon } from '@/lib/icons';
import { disclosureKey } from '@/lib/session/disclosure-store';
import { projectSelectTrigger } from '@/lib/session/tools/projects-projects';
import { BasicTool, isErrorOutput, partInput, partOutput, ToolOutputFallback } from '../shared/infrastructure';
import { ToolRegistry } from '../shared/registry';
import type { ToolProps } from '../shared/types';

export function ProjectSelectTool({ call, defaultOpen, forceOpen }: ToolProps) {
  const input = partInput(call);
  const output = partOutput(call);
  // `isErrorOutput` trims the whole output and runs `JSON.parse` over it.
  const errored = useMemo(() => isErrorOutput(output), [output]);
  const trigger = useMemo(() => projectSelectTrigger(input, output, errored), [input, output, errored]);

  if (errored) {
    return (
      <BasicTool
        disclosureId={disclosureKey('tool', call.id)}
        icon={FolderIcon}
        trigger={trigger}
        defaultOpen={defaultOpen}
        forceOpen={forceOpen}
      >
        <ToolOutputFallback output={output} toolName="project_select" />
      </BasicTool>
    );
  }

  return (
    <BasicTool
      disclosureId={disclosureKey('tool', call.id)}
      icon={FolderIcon}
      trigger={trigger}
    />
  );
}
ToolRegistry.register('project-select', ProjectSelectTool);
