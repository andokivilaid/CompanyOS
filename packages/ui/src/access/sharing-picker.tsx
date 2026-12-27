'use client';

import { useTranslations } from '../i18n';
import { localizeUiCatalog } from '../i18n/ui-catalog/localize-ui-catalog';
import { REMAINING_UI_TRANSLATION_KEYS } from '../i18n/ui-catalog/remaining-ui-translation-keys.generated';
import { useUiHostConfig } from '../providers/ui-provider';
import { AudienceFields } from './access/audience-fields';
import {
  DEFAULT_COPY,
  type SharingCopy,
  type SharingMode,
  type SharingSelection,
} from './sharing-intent';

// Re-exported so existing callers can keep importing selection helpers +
// types from the component module.
export {
  intentToSelection,
  isSharingComplete,
  selectionToIntent,
  type SharingCopy,
  type SharingMode,
  type SharingSelection,
} from './sharing-intent';

/** Who can open a session: {@link AudienceFields} over a session's sharing value. */
export function SharingPicker({
  projectId,
  value,
  onChange,
  copy,
  showHeading = true,
  disabledModes,
  excludeUserIds,
  disabled,
}: {
  projectId: string;
  value: SharingSelection;
  onChange: (next: SharingSelection) => void;
  copy?: Partial<SharingCopy>;
  /** False when a title above already asks it: screen readers still hear it. */
  showHeading?: boolean;
  /**
   * Modes shown but not selectable. Used where one option would revoke the
   * editor's own access — "Only you" on a session somebody else owns, where
   * "you" names the owner and not the person editing.
   */
  disabledModes?: SharingMode[];
  excludeUserIds?: string[];
  disabled?: boolean;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const c = localizeUiCatalog<SharingCopy>(
    {
      heading: copy?.heading ?? DEFAULT_COPY.heading,
      project: copy?.project ?? DEFAULT_COPY.project,
      private: copy?.private ?? DEFAULT_COPY.private,
      members: copy?.members ?? DEFAULT_COPY.members,
    },
    tI18nComplete,
    REMAINING_UI_TRANSLATION_KEYS,
  );
  // A host that fronts one operator key (`accountApiEnabled: false`) has no
  // roster of its own users: the project's members are the operator's
  // account. Offer no "specific people" there, unless the value already is one.
  const { accountApiEnabled } = useUiHostConfig();
  const offerMembers = accountApiEnabled || value.mode === 'members';

  return (
    <AudienceFields
      projectId={projectId}
      idPrefix="share-option"
      label={c.heading}
      labelHidden={!showHeading}
      audiences={offerMembers ? ['private', 'project', 'members'] : ['private', 'project']}
      kinds={['member', 'group']}
      everyoneLabel={c.project.label}
      copy={{
        private: { label: c.private.label, description: c.private.desc },
        project: { description: c.project.desc },
        members: { label: c.members.label, description: c.members.desc },
      }}
      disabledAudiences={disabledModes}
      excludeUserIds={excludeUserIds}
      disabled={disabled}
      value={{ audience: value.mode, picked: { memberIds: value.memberIds, groupIds: value.groupIds } }}
      onChange={({ audience, picked }) =>
        onChange({ mode: audience, memberIds: picked.memberIds, groupIds: picked.groupIds })
      }
    />
  );
}
