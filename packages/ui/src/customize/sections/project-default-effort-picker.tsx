'use client';

/**
 * The workspace's default reasoning effort, beside the default model in the
 * Models page header (`ProjectDefaultPicker`). It moved here from Workspace
 * settings › General on 2026-12-04: it is a model setting (Marko: "have it
 * under models not general").
 *
 * `PUT /workspaces/:id/default-reasoning-effort` stores it as
 * `metadata.default_reasoning_effort`; Automatic is `null`. Delivery injects
 * it only when a prompt carries no variant of its own, so it never fights a
 * pick made in a session's composer. The API clamps it to what the session's
 * model publishes (`effortVariantForPrompt`): a level the model lacks reads
 * as Automatic for that turn.
 *
 * The route asks for `project.settings.write`, not the model page's
 * `project.model.write`, so the control gates on that grant and renders
 * nothing without it.
 */

import { CaretDownIcon } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { getProject, setDefaultReasoningEffort } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';

import { useTranslations } from '../../i18n';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { errorToast } from '../../primitives/toast';
import { EffortIcon, effortLabel } from '../../session/composer/reasoning-effort-selector';

/**
 * The ladder the picker offers: models.dev variant ids, the superset the
 * catalog carries. A model that lacks one degrades to Automatic at delivery.
 */
export const DEFAULT_EFFORT_OPTIONS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** The radio value for `null` (Automatic): a radio group addresses items by string. */
const AUTOMATIC = '__automatic__';

export function ProjectDefaultEffortPicker({ projectId }: { projectId: string }) {
  const t = useTranslations('settings.workspace');
  const queryClient = useQueryClient();
  const canWrite = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE).allowed === true;

  const projectQuery = useQuery({
    queryKey: qk.project.summary(projectId),
    queryFn: () => getProject(projectId),
    enabled: canWrite,
    ...contract('config'),
  });

  const mutation = useMutation({
    mutationFn: (effort: string | null) => setDefaultReasoningEffort(projectId, effort),
    onSuccess: (updated) => queryClient.setQueryData(qk.project.summary(projectId), updated),
    onError: (error: Error) => errorToast(error.message || t('updateFailed')),
  });

  if (!canWrite) return null;

  const stored = projectQuery.data?.default_reasoning_effort ?? null;
  // A value outside the ladder (written before it changed) reads as Automatic.
  const current = stored && (DEFAULT_EFFORT_OPTIONS as readonly string[]).includes(stored) ? stored : null;
  const label = t('defaultEffort');

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          // A page-header control: the default 33px, the height of the model picker beside it.
          variant="secondary"
          aria-label={label}
          title={label}
          disabled={projectQuery.isLoading || mutation.isPending}
          data-testid="project-default-effort"
        >
          <EffortIcon value={current} />
          <span>{current ? effortLabel(current) : t('defaultEffortAutomatic')}</span>
          {/* The model picker's caret is 12px: the pair reads as one control. */}
          <CaretDownIcon className="size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup
          value={current ?? AUTOMATIC}
          onValueChange={(next) => mutation.mutate(next === AUTOMATIC ? null : next)}
        >
          <DropdownMenuRadioItem value={AUTOMATIC}>{t('defaultEffortAutomatic')}</DropdownMenuRadioItem>
          {DEFAULT_EFFORT_OPTIONS.map((effort) => (
            <DropdownMenuRadioItem key={effort} value={effort}>
              {effortLabel(effort)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
