'use client';

import { listProjectAccess, type ProjectAccessMember } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { UserPlusIcon, UsersIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { principalLabel } from '../../access/access/access-shared';
import type { GranteeType } from '../../access/access/access-writers';
import { useTranslations } from '../../i18n';
import { Close } from '../../icons/close';
import { Button } from '../../primitives/button';
import {
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandPopover,
  CommandPopoverContent,
  CommandPopoverTrigger,
} from '../../primitives/command';
import { EntityAvatar } from '../../primitives/entity-avatar';
import { triggerVariants } from '../../primitives/trigger-variants';
import { UserAvatar } from '../../primitives/user-avatar';
import { cn } from '../../lib/utils';

export interface NewAgentPerson {
  type: GranteeType;
  id: string;
  label: string;
  email?: string;
  avatarUrl?: string | null;
}

const fromMember = (member: ProjectAccessMember): NewAgentPerson => ({
  type: 'member',
  id: member.user_id,
  label: member.name || principalLabel(member),
  email: member.email ?? undefined,
  avatarUrl: member.avatar_url,
});

function Face({ person }: { person: NewAgentPerson }) {
  return person.type === 'group' ? <EntityAvatar icon={UsersIcon} size="sm" /> : <UserAvatar email={person.email ?? person.label} name={person.label} avatarUrl={person.avatarUrl} size="sm" />;
}

/**
 * Who may use the new agent besides the person who creates it: a field that
 * opens the workspace's people and groups, and the list of those picked under
 * its owner. Nothing is written here: the dialog grants them once the agent exists.
 */
export function NewAgentPeople({
  projectId,
  value,
  onChange,
  disabled,
}: {
  projectId: string;
  value: readonly NewAgentPerson[];
  onChange: (next: NewAgentPerson[]) => void;
  disabled: boolean;
}) {
  const t = useTranslations('botPage.create');
  const tSharing = useTranslations('accessSharing');
  const [open, setOpen] = useState(false);
  const access = useQuery({
    queryKey: qk.project.access(projectId),
    queryFn: () => listProjectAccess(projectId),
    ...contract('inventory'),
  });
  const viewerId = access.data?.viewer_user_id;
  const viewer = access.data?.members.find((member) => member.user_id === viewerId);
  const owner = viewer && fromMember(viewer);
  const people: NewAgentPerson[] = [
    ...(access.data?.members ?? [])
      .filter((member) => member.user_id !== viewerId)
      .map(fromMember),
    ...(access.data?.group_access ?? []).map((group) => ({ type: 'group' as const, id: group.group_id, label: group.group_name ?? group.group_id })),
  ];
  const left = people.filter((person) => !value.some((picked) => picked.type === person.type && picked.id === person.id));

  return (
    <div className="space-y-3">
      <CommandPopover open={open} onOpenChange={setOpen}>
        <CommandPopoverTrigger>
          <button type="button" disabled={disabled} className={cn(triggerVariants(), 'w-full justify-start')}>
            <UserPlusIcon aria-hidden className="text-muted-foreground size-4 shrink-0" />
            <span className="text-muted-foreground">{t('addPeople')}</span>
          </button>
        </CommandPopoverTrigger>
        <CommandPopoverContent align="start" sideOffset={4} className="w-(--anchor-width)">
          <CommandInput placeholder={t('searchPeople')} />
          <CommandList>
            <CommandEmpty>
              {access.isError ? tSharing('loadFailed') : access.isLoading ? t('loadingPeople') : people.length > 0 && left.length === 0 ? tSharing('pickerAllAdded') : t('noPeople')}
            </CommandEmpty>
            <CommandGroup>
              {left.map((person) => (
                <CommandItem
                  key={`${person.type}:${person.id}`}
                  value={`${person.label} ${person.email ?? ''} ${person.id}`}
                  onSelect={() => {
                    onChange([...value, person]);
                    setOpen(false);
                  }}
                >
                  <Face person={person} />
                  <span className="min-w-0 truncate">{person.label}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </CommandPopoverContent>
      </CommandPopover>
      {owner || value.length > 0 ? (
        <ul className="max-h-40 space-y-1 overflow-y-auto overscroll-contain" aria-label={tSharing('whoCanUse')}>
          {owner ? (
            <li className="flex h-8 items-center gap-2.5 text-sm">
              <Face person={owner} />
              <span className="text-foreground min-w-0 flex-1 truncate">{owner.label}</span>
              <span className="text-muted-foreground shrink-0">{t('owner')}</span>
            </li>
          ) : null}
          {value.map((person) => (
            <li key={`${person.type}:${person.id}`} className="flex h-8 items-center gap-2.5 text-sm">
              <Face person={person} />
              <span className="text-foreground min-w-0 flex-1 truncate">{person.label}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={disabled}
                aria-label={tSharing('remove', { name: person.label })}
                onClick={() => onChange(value.filter((picked) => picked !== person))}
              >
                <Close />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
