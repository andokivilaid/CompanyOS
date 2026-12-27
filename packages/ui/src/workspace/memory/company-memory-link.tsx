'use client';

import { PROJECT_FOLDER_DIR, PROJECT_FOLDER_MEMORY_DIR } from '@kortix/shared';

import { driveFolderHref } from '../../files/drives/drive-path-param';
import { useTranslations } from '../../i18n';
import { UiLink } from '../../providers/ui-provider';

/** @deprecated Workspace memory lives in Files. Kept until the next major version. */
export function CompanyMemoryPage({ projectId }: { projectId: string }) {
  const t = useTranslations('sidebar');
  const href = driveFolderHref(projectId, `${PROJECT_FOLDER_DIR}/${PROJECT_FOLDER_MEMORY_DIR}`);
  return href ? <UiLink href={href}>{t('drive')}</UiLink> : null;
}
