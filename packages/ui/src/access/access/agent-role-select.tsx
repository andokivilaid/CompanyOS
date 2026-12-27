'use client';

/**
 * The picker of an agent's role (AD86): the roles of the account's catalog an
 * agent may hold (`agentRoleOptions`), read from the server, never a fixed
 * list. A role another workstream adds to the catalog (a guest role, a custom
 * role) shows up here by itself. "Default for agents" is the reach of an
 * agent with no role; it is first.
 */

import type { IamRole } from '@kortix/sdk';
import { useMemo } from 'react';

import { useTranslations } from '../../i18n';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '../../primitives/select';
import { Skeleton } from '../../primitives/skeleton';
import { AGENT_DEFAULT_ROLE_KEY, agentRoleLabel, agentRoleOf, agentRoleOptions } from './agent-role';
import {
  ACCOUNT_ROLE_DESCRIPTORS,
  builtinRole,
  builtinRoleDescriptor,
  customRole,
  ROLE_NONE,
  useAccountRoles,
  type RoleValue,
} from './role-select';

/** The select value of the default: no role row, or the `agent-default` row. */
const DEFAULT_VALUE = '__agent_default__';

const valueOf = (role: IamRole): RoleValue =>
  role.is_system && role.key === AGENT_DEFAULT_ROLE_KEY ? ROLE_NONE : role.is_system ? builtinRole(role.key as never) : customRole(role.role_id);

export function AgentRoleSelect({
  accountId,
  value,
  onChange,
  disabled,
  rbacEnabled = true,
  id,
  ariaLabel,
  className,
}: {
  accountId: string;
  value: RoleValue;
  onChange: (next: RoleValue) => void;
  disabled?: boolean;
  /** Without the `rbac` entitlement custom roles are not offered: giving one would answer 402. */
  rbacEnabled?: boolean;
  id?: string;
  ariaLabel?: string;
  className?: string;
}) {
  const t = useTranslations('agentRole');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const catalog = useAccountRoles(accountId);
  const options = useMemo(
    () => agentRoleOptions(catalog.data).filter((role) => rbacEnabled || role.is_system),
    [catalog.data, rbacEnabled],
  );
  if (catalog.isLoading) return <Skeleton className={className ?? 'h-8 w-40 rounded-lg py-0'} />;

  const roleIdOf = (v: RoleValue) => (v.kind === 'none' ? DEFAULT_VALUE : (agentRoleOf(v, catalog.data)?.role_id ?? null));
  const selected = roleIdOf(value);
  const defaultRole = options.find((role) => role.is_system && role.key === AGENT_DEFAULT_ROLE_KEY);
  const builtins = options.filter((role) => role.is_system && role !== defaultRole);
  const customs = options.filter((role) => !role.is_system);
  // A role the agent holds that the catalog no longer offers: drawn for this agent only, so Save never rewrites it unseen.
  const held = selected !== null && selected !== DEFAULT_VALUE && !options.some((role) => role.role_id === selected) ? selected : null;

  const descriptionOf = (role: IamRole) => {
    if (!role.is_system) return role.description ?? undefined;
    const scope = Object.hasOwn(ACCOUNT_ROLE_DESCRIPTORS, role.key) && role.resource_type === 'account' ? 'account' : 'project';
    return builtinRoleDescriptor(scope, role.key as never, tI18nComplete)?.blurb ?? role.description ?? undefined;
  };
  const item = (role: IamRole) => (
    <SelectItem key={role.role_id} value={role.role_id} description={descriptionOf(role)}>
      <span className="font-medium">{agentRoleLabel(valueOf(role), catalog.data, tI18nComplete) ?? role.name}</span>
    </SelectItem>
  );

  return (
    <Select
      value={selected ?? undefined}
      disabled={disabled}
      onValueChange={(raw) => {
        if (raw === DEFAULT_VALUE) return onChange(ROLE_NONE);
        const role = (catalog.data ?? []).find((r) => r.role_id === raw);
        if (role) onChange(valueOf(role));
      }}
    >
      <SelectTrigger id={id} aria-label={ariaLabel} className={className}>
        <SelectValue placeholder={t('role')} />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={DEFAULT_VALUE} description={t('defaultRoleBlurb')}>
          <span className="font-medium">{t('defaultRole')}</span>
        </SelectItem>
        {builtins.map(item)}
        {held ? (
          <SelectItem value={held}>
            <span className="font-medium">{agentRoleLabel(value, catalog.data, tI18nComplete) ?? tI18nComplete.raw('text5b58e07ead9f')}</span>
          </SelectItem>
        ) : null}
        {customs.length > 0 ? (
          <>
            <SelectSeparator />
            <SelectGroup>
              <SelectLabel>{tI18nComplete.raw('text494ca78f7374')}</SelectLabel>
              {customs.map(item)}
            </SelectGroup>
          </>
        ) : null}
      </SelectContent>
    </Select>
  );
}
