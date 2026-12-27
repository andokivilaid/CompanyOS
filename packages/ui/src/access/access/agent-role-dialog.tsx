'use client';

/**
 * Change an agent's role from Members, beside the people (AD86). The
 * workspace roles a person may hold, read from the account's catalog
 * (`AgentRoleSelect`): custom roles included, plus "Default for agents".
 * Owner and Admin are account roles, held only by people.
 */

import { useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Field, FieldLabel } from '../../primitives/field';
import Loading from '../../primitives/loading';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../../primitives/modal';
import { errorToast, successToast } from '../../primitives/toast';
import type { AgentRole } from './agent-role';
import { AgentRoleSelect } from './agent-role-select';
import { roleValuesEqual, type RoleValue } from './role-select';

export function AgentRoleDialog({
  accountId,
  target,
  onOpenChange,
  onSave,
  saving,
  rbacEnabled,
}: {
  accountId: string;
  target: AgentRole | null;
  onOpenChange: (open: boolean) => void;
  onSave: (agentName: string, next: RoleValue) => Promise<unknown>;
  saving: boolean;
  rbacEnabled: boolean;
}) {
  const t = useTranslations('agentRole');
  // The pick belongs to one agent; the last agent and its pick stay on the
  // dialog while it animates closed.
  const [picked, setPicked] = useState<{ agent: string; value: RoleValue } | null>(null);
  const last = useRef<AgentRole | null>(null);
  if (target) last.current = target;
  const shown = target ?? last.current;
  const value = (picked && picked.agent === shown?.agentName ? picked.value : shown?.value) ?? { kind: 'none' };

  return (
    <Modal
      open={target !== null}
      onOpenChange={(open) => {
        if (saving) return;
        if (!open) setPicked(null);
        onOpenChange(open);
      }}
    >
      <ModalContent className="lg:max-w-md">
        <ModalHeader>
          <ModalTitle>{t('dialogTitle', { agent: shown?.agentName ?? '' })}</ModalTitle>
          <ModalDescription>{t('dialogDescription')}</ModalDescription>
        </ModalHeader>
        <ModalBody>
          <Field className="gap-1.5">
            <FieldLabel htmlFor="agent-role">{t('role')}</FieldLabel>
            <AgentRoleSelect
              id="agent-role"
              accountId={accountId}
              value={value}
              onChange={(next) => shown && setPicked({ agent: shown.agentName, value: next })}
              rbacEnabled={rbacEnabled}
              disabled={saving}
            />
          </Field>
        </ModalBody>
        <ModalFooter>
          <Button variant="outline" disabled={saving} onClick={() => onOpenChange(false)}>
            {t('cancel')}
          </Button>
          <Button
            className="gap-1.5"
            disabled={saving || !target || roleValuesEqual(value, target.value)}
            onClick={() => {
              if (!target) return;
              onSave(target.agentName, value).then(
                () => {
                  successToast(t('roleSaved', { agent: target.agentName }));
                  onOpenChange(false);
                },
                (e: unknown) => errorToast((e as Error)?.message || t('roleFailed')),
              );
            }}
          >
            {saving ? <Loading className="size-4 shrink-0" /> : null}
            {t('save')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
