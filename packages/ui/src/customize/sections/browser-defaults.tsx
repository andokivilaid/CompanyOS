'use client';

/**
 * The Browser connector's page › Cloud browser (flag `platinum_browser`): the
 * settings a fresh browser (`open` with no account, and agent-browser in a
 * session) is created with. A Browser account's browser takes that account's
 * settings instead. The fields are the Browser connector's
 * (`BrowserSettingsFields`, one settings model for every Kortix browser); the
 * API checks every value. A change applies to browsers started after it.
 * Saving needs project.settings.write.
 */

import { useBrowserDefaults, useFeatureFlag, useUpdateBrowserDefaults } from '@kortix/sdk/react';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { Alert, AlertDescription } from '../../primitives/alert';
import { Button } from '../../primitives/button';
import { cn } from '../../internal/lib/utils';
import { SettingsSubsectionHeader } from '../../primitives/settings-subsection-header';
import { Skeleton } from '../../primitives/skeleton';
import { successToast } from '../../primitives/toast';
import { BrowserSettingsFields, draftFrom, draftToInput, type SettingsDraft } from './browser-accounts';

export function WorkspaceBrowserDefaults({
  projectId,
  bare = false,
}: {
  projectId: string;
  /** Inside an agent's settings, under its own heading: no title and no box. */
  bare?: boolean;
}) {
  const t = useTranslations('browserDefaults');
  const enabled = useFeatureFlag(projectId, 'platinum_browser').enabled;
  const canEdit = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE).allowed === true;
  const defaults = useBrowserDefaults(projectId, { enabled });
  const update = useUpdateBrowserDefaults(projectId);
  const [draft, setDraft] = useState<SettingsDraft | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (defaults.data && !draft) setDraft(draftFrom(defaults.data.settings));
  }, [defaults.data, draft]);

  if (!enabled) return null;

  const save = () => {
    if (!draft) return;
    setError(null);
    update.mutate(draftToInput(draft), {
      onSuccess: (data) => {
        setDraft(draftFrom(data.settings));
        successToast(t('saved'));
      },
      onError: (e: Error) => setError(e.message),
    });
  };

  return (
    <section className="space-y-3" data-testid="workspace-browser-defaults">
      {bare ? null : <SettingsSubsectionHeader title={t('title')} description={t('description')} />}
      {!draft || !defaults.data ? (
        <Skeleton className="h-48 rounded-lg" />
      ) : (
        <form
          className={cn('space-y-3', !bare && 'bg-popover rounded-lg border p-4')}
          onSubmit={(e) => {
            e.preventDefault();
            if (canEdit && !update.isPending) save();
          }}
        >
          <fieldset disabled={!canEdit || update.isPending} className="space-y-3">
            <BrowserSettingsFields
              draft={draft}
              onChange={setDraft}
              regions={defaults.data.regions}
              stored={defaults.data.settings}
              countries={defaults.data.countries}
              withCountry
              customProxy={false}
              autoNetwork
            />
          </fieldset>
          <p className="text-muted-foreground text-xs">{t('headlessHint')}</p>
          {error ? (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
          {canEdit ? (
            <div className="flex justify-end">
              <Button type="submit" disabled={update.isPending} data-testid="workspace-browser-defaults-save">
                {update.isPending ? t('saving') : t('save')}
              </Button>
            </div>
          ) : null}
        </form>
      )}
    </section>
  );
}
