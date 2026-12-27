/**
 * `project_create` — port of apps/web `tool/tools/project-create-tool.tsx`.
 *
 * A plain row, as `project_select` (see there).
 */

import { useMemo } from 'react';
import { PlusIcon } from '@/lib/icons';
import { disclosureKey } from '@/lib/session/disclosure-store';
import { projectCreateTrigger } from '@/lib/session/tools/projects-projects';
import { BasicTool, isErrorOutput, partInput, partOutput, ToolOutputFallback } from '../shared/infrastructure';
import { ToolRegistry } from '../shared/registry';
import type { ToolProps } from '../shared/types';

export function ProjectCreateTool({ call, defaultOpen, forceOpen }: ToolProps) {
  const input = partInput(call);
  const output = partOutput(call);
  // `isErrorOutput` trims the whole output and runs `JSON.parse` over it.
  const errored = useMemo(() => isErrorOutput(output), [output]);
  const trigger = useMemo(() => projectCreateTrigger(input, output, errored), [input, output, errored]);

  if (errored) {
    return (
      <BasicTool
        disclosureId={disclosureKey('tool', call.id)}
        icon={PlusIcon}
        trigger={trigger}
        defaultOpen={defaultOpen}
        forceOpen={forceOpen}
      >
        <ToolOutputFallback output={output} toolName="project_create" />
      </BasicTool>
    );
  }

  return (
    <BasicTool
      disclosureId={disclosureKey('tool', call.id)}
      icon={PlusIcon}
      trigger={trigger}
    />
  );
}
ToolRegistry.register('project-create', ProjectCreateTool);
