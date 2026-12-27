'use client';

import type { NewConnectorAccountAudience } from '@kortix/sdk';

import { useTranslations } from '../../i18n';
import { AudienceChoice } from '../../internal/components/audience-choice';
import { PrincipalPicker, type PrincipalKind } from './principal-picker';

/** Only you (`private`), everyone in the workspace (`project`), or the ones picked (`members`). */
export type Audience = NewConnectorAccountAudience;

export interface AudiencePicked {
  memberIds: string[];
  groupIds: string[];
  agentIds?: string[];
  /** Fills only with `allowInvite`. */
  inviteEmails?: string[];
}

export interface AudienceValue {
  audience: Audience;
  picked: AudiencePicked;
}

const ALL_AUDIENCES: readonly Audience[] = ['private', 'project', 'members'];
const ALL_KINDS: PrincipalKind[] = ['member', 'group', 'agent'];

/**
 * {@link AudienceChoice} with the three standard answers and the one picker.
 * The caller owns the value and the write.
 */
export function AudienceFields({
  projectId,
  value,
  onChange,
  everyoneLabel,
  label,
  labelHidden,
  audiences = ALL_AUDIENCES,
  kinds = ALL_KINDS,
  copy,
  canShare = true,
  shareRequiresLabel,
  disabledAudiences,
  disabled = false,
  allowInvite = false,
  excludeUserIds,
  principalLabels,
  idPrefix,
}: {
  projectId: string;
  value: AudienceValue;
  onChange: (next: AudienceValue) => void;
  /** "Everyone in {project}". */
  everyoneLabel: string;
  /** Default: "Who can use it". */
  label?: string;
  labelHidden?: boolean;
  /** What the surface's API can store. */
  audiences?: readonly Audience[];
  /** Whom the picker offers. It also names them in "Specific people, groups, or agents". */
  kinds?: PrincipalKind[];
  copy?: Partial<Record<Audience, { label?: string; description?: string }>>;
  /** May the caller share with others (everyone, or picked people)? */
  canShare?: boolean;
  /** Why sharing is off, shown when `canShare` is false. */
  shareRequiresLabel?: string;
  /** Shown, not selectable. */
  disabledAudiences?: readonly Audience[];
  disabled?: boolean;
  /** A typed email that is no member yet can be picked as an invite. */
  allowInvite?: boolean;
  excludeUserIds?: string[];
  /** Names the caller already knows, for picked principals the roster does not list. */
  principalLabels?: Readonly<Record<string, string>>;
  idPrefix?: string;
}) {
  const t = useTranslations('accessSharing');
  const withAgents = kinds.includes('agent');
  const withGroups = kinds.includes('group');
  const standard: Record<Audience, { label: string; description: string }> = {
    private: { label: t('onlyYou'), description: t('onlyYouDescription') },
    project: { label: everyoneLabel, description: t('everyoneMeta') },
    members: {
      label: t(withAgents ? 'specificPeople' : withGroups ? 'specificPeopleGroups' : 'specificPeopleOnly'),
      description: t(
        withAgents ? 'specificPeopleDescription' : withGroups ? 'specificPeopleGroupsDescription' : 'specificPeopleOnlyDescription',
      ),
    },
  };
  const { picked } = value;
  return (
    <AudienceChoice<Audience>
      label={label ?? t('whoCanUse')}
      labelHidden={labelHidden}
      idPrefix={idPrefix}
      disabled={disabled}
      value={value.audience}
      onChange={(audience) => onChange({ ...value, audience })}
      note={canShare ? undefined : shareRequiresLabel}
      options={audiences.map((audience) => ({
        value: audience,
        label: copy?.[audience]?.label ?? standard[audience].label,
        description: copy?.[audience]?.description ?? standard[audience].description,
        disabled: (audience !== 'private' && !canShare) || disabledAudiences?.includes(audience),
      }))}
    >
      {value.audience === 'members' ? (
        <PrincipalPicker
          scope={{ kind: 'project', projectId }}
          selection="multi"
          kinds={kinds}
          allowInvite={allowInvite}
          excludeUserIds={excludeUserIds}
          labels={principalLabels}
          value={{
            memberIds: picked.memberIds,
            groupIds: picked.groupIds,
            agentIds: picked.agentIds ?? [],
            inviteEmails: picked.inviteEmails ?? [],
          }}
          onChange={(next) =>
            onChange({
              ...value,
              picked: {
                memberIds: next.memberIds,
                groupIds: next.groupIds,
                ...(withAgents ? { agentIds: next.agentIds ?? [] } : {}),
                ...(allowInvite ? { inviteEmails: next.inviteEmails } : {}),
              },
            })
          }
          disabled={disabled}
          autoFocus={false}
        />
      ) : null}
      {value.audience === 'members' && (picked.agentIds?.length ?? 0) > 0 ? (
        <p className="text-muted-foreground text-xs">{t('agentShareHint')}</p>
      ) : null}
    </AudienceChoice>
  );
}
