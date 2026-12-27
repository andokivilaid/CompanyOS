'use client';

/**
 * Kortix and Kortix Toolbox on an agent's Connectors view. Neither is in the
 * agent's `connectors:` list: every agent holds both, and their rules decide.
 *
 * - Kortix (the Kortix API): its switch is `kortix_permissions`. On = `"*"`
 *   (the agent's role and the Kortix rules decide), off = `none`, the
 *   manifest's default. A list written before stays in force and reads
 *   "Limited by kortix.yaml"; the agent's Role view offers to replace it.
 * - Kortix Toolbox: no switch, "Built in". The built-in web tools call it.
 */

import type { AgentGrantSetV2 } from '@kortix/sdk';
import { KORTIX_CONNECTOR_SLUG, KORTIX_TOOLBOX_CONNECTOR_SLUG } from '@kortix/shared/built-in-connectors';
import { useCallback } from 'react';

import { useTranslations as useI18nTranslations } from '../../i18n';
import type { BuiltInConnectorRow } from '../connectors/connectors-page';

/** Is the Kortix API on for an agent with this `kortix_permissions`? */
export function kortixApiOn(value: AgentGrantSetV2 | undefined): boolean {
  return value === 'all' || (Array.isArray(value) && value.length > 0);
}

export function useBuiltInConnectorRows(
  kortixPermissions: AgentGrantSetV2 | undefined,
  setKortixPermissions: (next: AgentGrantSetV2) => void,
): (slug: string) => BuiltInConnectorRow | undefined {
  const t = useI18nTranslations('agentRole');
  return useCallback(
    (slug: string) => {
      if (slug === KORTIX_TOOLBOX_CONNECTOR_SLUG) return { checked: true };
      if (slug !== KORTIX_CONNECTOR_SLUG) return undefined;
      const limited = Array.isArray(kortixPermissions) && kortixPermissions.length > 0;
      return {
        checked: kortixApiOn(kortixPermissions),
        onCheckedChange: (on: boolean) => setKortixPermissions(on ? 'all' : 'none'),
        ...(limited
          ? { note: <span className="text-muted-foreground text-xs" data-testid="kortix-limited">{t('limitedNote')}</span> }
          : {}),
      };
    },
    [kortixPermissions, setKortixPermissions, t],
  );
}
