'use client';

import { useId } from 'react';

import { Field, FieldDescription, FieldLabel } from '../../primitives/field';
import { Input } from '../../primitives/input';
import { AudienceFields } from '../../access/access/audience-fields';
import { useTranslations } from '../../i18n';

import type { NewAccountDraft } from './view/connector-connections';

/**
 * The Add account form: a name, and who can use the account. One form for
 * Customize → Connectors and for the chat connect dialog, so both create the
 * same account the same way. The parent owns the draft and the submit.
 */
export function AddAccountFields({
  projectId,
  value,
  onChange,
  labelTaken,
  canManageConnections,
  accountId,
  everyoneLabel,
  hint,
  disabled = false,
  autoFocus = false,
}: {
  projectId: string;
  value: NewAccountDraft;
  onChange: (next: NewAccountDraft) => void;
  /** The name is one an account of the same owner already uses. */
  labelTaken: boolean;
  canManageConnections: boolean;
  accountId: string | null | undefined;
  /** "Everyone in {project}". */
  everyoneLabel: string;
  /** The line under the name when it is free; none when the account needs no next step. */
  hint?: string;
  disabled?: boolean;
  autoFocus?: boolean;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tSharing = useTranslations('accessSharing');
  const id = useId();
  const label = value.label.trim();

  return (
    <>
      <Field>
        <FieldLabel htmlFor={`${id}-label`}>{tI18nComplete.raw('textdcd1d5223f73')}</FieldLabel>
        <Input
          id={`${id}-label`}
          value={value.label}
          onChange={(e) => onChange({ ...value, label: e.target.value })}
          placeholder={tI18nComplete.raw('text945ce03ec79f')}
          maxLength={255}
          autoFocus={autoFocus}
          aria-invalid={labelTaken || undefined}
          disabled={disabled}
        />
        {labelTaken ? (
          <FieldDescription className="text-destructive" role="alert">
            {tSharing('nameTaken', { label })}
          </FieldDescription>
        ) : hint ? (
          <FieldDescription>{hint}</FieldDescription>
        ) : null}
      </Field>
      <AudienceFields
        projectId={projectId}
        value={value}
        onChange={(next) => onChange({ ...value, ...next })}
        canShare={canManageConnections}
        disabledAudiences={accountId ? undefined : ['members']}
        everyoneLabel={everyoneLabel}
        shareRequiresLabel={tSharing('shareRequiresManage')}
        disabled={disabled}
      />
    </>
  );
}
