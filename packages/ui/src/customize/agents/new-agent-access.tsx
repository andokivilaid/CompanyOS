'use client';

import { listProjectAccess, type ProjectAccessMember } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { CaretDownIcon, CheckIcon, GlobeSimpleIcon, LockSimpleIcon, UsersIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

import { principalLabel } from '../../access/access/access-shared';
import type { GranteeType } from '../../access/access/access-writers';
import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { TRIGGER_CARET_CLASS } from '../../primitives/trigger-variants';
import { UserAvatar } from '../../primitives/user-avatar';

export interface NewAgentPerson {
  type: GranteeType;
  id: string;
  label: string;
  email?: string;
  avatarUrl?: string | null;
}

/** Who may use the new agent: its creator, the creator and `people`, or the workspace. */
export interface NewAgentAccessValue {
  everyone: boolean;
  /** Empty while `everyone` is set. */
  people: NewAgentPerson[];
}

export const ONLY_YOU: NewAgentAccessValue = { everyone: false, people: [] };

/** Faces the closed control shows before the rest become a number. */
const FACES_MAX = 3;

const fromMember = (member: ProjectAccessMember): NewAgentPerson => ({
  type: 'member',
  id: member.user_id,
  label: member.name || principalLabel(member),
  email: member.email ?? undefined,
  avatarUrl: member.avatar_url,
});

const isSame = (a: NewAgentPerson, b: NewAgentPerson) => a.type === b.type && a.id === b.id;

function Face({ person }: { person: NewAgentPerson }) {
  return person.type === 'group' ? (
    <EntityAvatar icon={UsersIcon} size="xs" />
  ) : (
    <UserAvatar email={person.email ?? person.label} name={person.label} avatarUrl={person.avatarUrl} size="xs" />
  );
}

/** One choice: its mark, its name, and a check at the right while it is chosen. */
function Choice({ value, mark, label, chosen, onSelect }: { value: string; mark: ReactNode; label: string; chosen: boolean; onSelect: () => void }) {
  return (
    <CommandItem value={value} aria-checked={chosen} onSelect={onSelect}>
      <span className="flex w-5 shrink-0 justify-center">{mark}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {chosen ? <CheckIcon aria-hidden className="text-foreground size-4" /> : null}
    </CommandItem>
  );
}

/**
 * Who may use the new agent, as one control: only the creator, everyone in the
 * workspace, or the people and groups picked. Picking people keeps the menu
 * open; the first two choices close it. Nothing is written here: the dialog
 * grants the people once the agent exists.
 */
export function NewAgentAccess({
  projectId,
  projectName,
  value,
  onChange,
  mayShareWithAll,
  mayAddPeople,
  disabled,
}: {
  projectId: string;
  projectName: string;
  value: NewAgentAccessValue;
  onChange: (next: NewAgentAccessValue) => void;
  mayShareWithAll: boolean;
  mayAddPeople: boolean;
  disabled: boolean;
}) {
  const t = useTranslations('botPage.create');
  const tSharing = useTranslations('accessSharing');
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const access = useQuery({
    queryKey: qk.project.access(projectId),
    queryFn: () => listProjectAccess(projectId),
    enabled: mayAddPeople,
    ...contract('inventory'),
  });

  const onlyYou = tSharing('onlyYou');
  const everyone = tSharing('everyone', { project: projectName });
  const { people } = value;

  // Without the right to add people there is nothing to search: a plain choice, or its word.
  if (!mayAddPeople) {
    if (!mayShareWithAll) return <span className="text-muted-foreground px-2.5 text-sm">{onlyYou}</span>;
    return (
      <Select value={value.everyone ? 'workspace' : 'private'} onValueChange={(next) => onChange({ everyone: next === 'workspace', people: [] })} disabled={disabled}>
        <SelectTrigger variant="transparent" aria-label={t('accessLabel')} className="text-muted-foreground min-w-0 shrink">
          <SelectValue>{value.everyone ? everyone : onlyYou}</SelectValue>
        </SelectTrigger>
        <SelectContent align="end">
          <SelectItem value="private">{onlyYou}</SelectItem>
          <SelectItem value="workspace">{everyone}</SelectItem>
        </SelectContent>
      </Select>
    );
  }

  const viewerId = access.data?.viewer_user_id;
  const candidates: NewAgentPerson[] = [
    ...(access.data?.members ?? []).filter((member) => member.user_id !== viewerId).map(fromMember),
    ...(access.data?.group_access ?? []).map((group) => ({ type: 'group' as const, id: group.group_id, label: group.group_name ?? group.group_id })),
  ];
  const query = search.trim().toLowerCase();
  const matches = (...texts: (string | undefined)[]) => !query || texts.some((text) => text?.toLowerCase().includes(query));
  const shown = candidates.filter((person) => matches(person.label, person.email));
  const showOnlyYou = matches(onlyYou);
  const showEveryone = mayShareWithAll && matches(everyone);

  const pick = (next: NewAgentAccessValue) => {
    onChange(next);
    setOpen(false);
  };
  const toggle = (person: NewAgentPerson) => {
    const without = people.filter((picked) => !isSame(picked, person));
    onChange({ everyone: false, people: without.length < people.length ? without : [...people, person] });
  };

  const first = people[0];
  const label = value.everyone ? everyone : first ? first.label : onlyYou;
  const names = first ? people.map((person) => person.label).join(', ') : label;

  return (
    <CommandPopover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setSearch('');
      }}
    >
      <CommandPopoverTrigger>
        <Button type="button" variant="ghost" disabled={disabled} aria-label={`${t('accessLabel')}: ${names}`} className="text-muted-foreground min-w-0 shrink font-normal">
          {first ? (
            <span aria-hidden className="flex shrink-0 gap-0.5">
              {people.slice(0, FACES_MAX).map((person) => (
                <Face key={`${person.type}:${person.id}`} person={person} />
              ))}
            </span>
          ) : null}
          <span className="max-w-56 truncate">{label}</span>
          {people.length > 1 ? <span className="shrink-0 tabular-nums">+{people.length - 1}</span> : null}
          {/* The size of the Model row's caret above it. */}
          <CaretDownIcon aria-hidden className={cn(TRIGGER_CARET_CLASS, 'size-3')} />
        </Button>
      </CommandPopoverTrigger>
      <CommandPopoverContent side="bottom" align="end" sideOffset={4} className="w-72">
        <CommandInput compact placeholder={t('searchPeople')} value={search} onValueChange={setSearch} />
        <CommandList>
          {showOnlyYou || showEveryone ? (
            <CommandGroup>
              {showOnlyYou ? (
                <Choice value="only-you" mark={<LockSimpleIcon />} label={onlyYou} chosen={!value.everyone && people.length === 0} onSelect={() => pick(ONLY_YOU)} />
              ) : null}
              {showEveryone ? (
                <Choice value="everyone" mark={<GlobeSimpleIcon />} label={everyone} chosen={value.everyone} onSelect={() => pick({ everyone: true, people: [] })} />
              ) : null}
            </CommandGroup>
          ) : null}
          {shown.length > 0 ? (
            <CommandGroup heading={tSharing('specificPeopleGroups')}>
              {shown.map((person) => (
                <Choice
                  key={`${person.type}:${person.id}`}
                  value={`${person.type}:${person.id}`}
                  mark={<Face person={person} />}
                  label={person.label}
                  chosen={people.some((picked) => isSame(picked, person))}
                  onSelect={() => toggle(person)}
                />
              ))}
            </CommandGroup>
          ) : access.isError || access.isLoading ? (
            <p role="status" className="text-muted-foreground px-2.5 py-2 text-sm">
              {access.isError ? tSharing('loadFailed') : t('loadingPeople')}
            </p>
          ) : (
            <CommandEmpty>{t('noPeople')}</CommandEmpty>
          )}
        </CommandList>
      </CommandPopoverContent>
    </CommandPopover>
  );
}
