import { useFeatureFlag } from '@kortix/sdk/react';
import { useTranslations } from '../../../i18n';

/** The line under the Git section's title: a workspace on a config volume does not run from its repository. */
export function useGitSectionDescription(projectId: string): string {
  const { enabled: onConfigVolume } = useFeatureFlag(projectId, 'config_volume');
  const tHosting = useTranslations('gitHosting');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  return onConfigVolume ? tHosting('configVolumeDescription') : tI18nComplete.raw('texte0d7209f4c07');
}
