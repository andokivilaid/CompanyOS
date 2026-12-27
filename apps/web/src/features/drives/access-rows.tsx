'use client';

import { AgentMark } from '@kortix/ui/internal/components/agent-mark';
import { EntityAvatar } from '@kortix/ui/entity-avatar';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@kortix/ui/select';
import { UserAvatar } from '@kortix/ui/user-avatar';
import { useAuth } from '@/features/providers/auth-provider';
import { useTranslations } from '@/i18n/use-translations';
import { cn } from '@kortix/ui';
import type { FolderGeneralLevel, FolderGrant, FolderLevel, FolderPrincipalType } from '@kortix/sdk';
import { UsersIcon, UsersThreeIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';

import { driveDisplayLabel } from '@kortix/ui/files';
import { derivedFrom, grantKey, inProjectFolder, isConfigTreePath, isDerivedGrant, levelBelow } from './folder-audience';

const FOLDER_LEVELS: FolderLevel[] = ['read', 'write', 'manage'];

/**
 * The catalog key of a level's label (decision AD96). A config path names a
 * level by what a save does there: read is "Can view and propose changes",
 * write "Can edit and merge without approval". A Files folder has no
 * suggestions, so it keeps "Can view" and "Can edit". Both name manage
 * "Can manage" and list "Can list".
 */
export function levelKey(level: FolderGeneralLevel, config: boolean): `level.${FolderGeneralLevel}` | `configLevel.${FolderGeneralLevel}` {
  return config ? `configLevel.${level}` : `level.${level}`;
}

export function folderName(path: string, t: ReturnType<typeof useTranslations>): string {
  const root = t('files');
  return driveDisplayLabel(path, t) ?? (path === '/' ? root : (path.split('/').filter(Boolean).pop() ?? root));
}

/** A grant's avatar: a person's initials, or the team / agent / project glyph. */
export function GrantAvatar({ type, label }: { type: FolderPrincipalType; label: string }) {
  if (type === 'user') return <UserAvatar email={label} size="sm" />;
  // An agent grant's label is the agent's name: its pixel mark, on the `sm` tile's 22px.
  if (type === 'agent') return <AgentMark slug={label} size={14} tile={22} />;
  return <EntityAvatar icon={type === 'group' ? UsersIcon : UsersThreeIcon} label={label} size="sm" />;
}

/** One row of an access list, the same row the agent and account share dialogs draw. */
export function AccessRow({
  avatar,
  label,
  meta,
  action,
  muted = false,
}: {
  avatar: ReactNode;
  label: string;
  meta?: string;
  action?: ReactNode;
  muted?: boolean;
}) {
  return (
    <li className="bg-popover flex items-center gap-2.5 rounded-lg border px-3 py-2">
      {avatar}
      <span className="min-w-0 flex-1">
        <span className={cn('block truncate text-sm font-medium', muted ? 'text-muted-foreground' : 'text-foreground')}>
          {label}
        </span>
        {meta ? <span className="text-muted-foreground block truncate text-xs">{meta}</span> : null}
      </span>
      {action}
    </li>
  );
}

/**
 * The caller's own access that Kortix derives on each request (`grantId:
 * null`): why it exists and its level, with no control. No row stores it, so
 * nothing here changes or removes it.
 */
export function DerivedAccessRow({ grant }: { grant: FolderGrant }) {
  const t = useTranslations('drives');
  const { user } = useAuth();
  return (
    <AccessRow
      avatar={<GrantAvatar type={grant.principalType} label={grant.label} />}
      label={grant.principalId === user?.id ? t('you') : grant.label}
      meta={t(derivedFrom(grant) === 'repository' ? 'followsRepository' : 'givenByKortix')}
      action={<span className="text-muted-foreground shrink-0 text-xs">{t(levelKey(grant.level, isConfigTreePath(grant.path)))}</span>}
    />
  );
}

/**
 * Why a folder cannot be shared here: `/Project` follows repository access;
 * any other such folder holds the tree together. Under it, the caller's own
 * access Kortix derives there or above it (`grantId: null`).
 */
export function NotGrantableNote({ path, grants, textClassName }: { path: string; grants: readonly FolderGrant[]; textClassName: string }) {
  const t = useTranslations('drives');
  const derived = grants.filter(isDerivedGrant);
  return (
    <div className="space-y-2">
      <p className={textClassName}>{t(inProjectFolder(path) ? 'projectFolderNotGrantable' : 'notGrantable')}</p>
      {derived.length > 0 ? (
        <ul className="space-y-2">
          {derived.map((g) => (
            <DerivedAccessRow key={grantKey(g)} grant={g} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * A grant's level: Can view, Can edit, Can manage. `allowNone` adds No access
 * first (a general access row), `allowList` adds Can list after it (AD82:
 * general access only); `only` limits the choice to the levels it names.
 * `floor` disables the levels below what a folder above already gives.
 * `config` names the levels as a config path does (AD96) and fits its
 * longer labels; `wide` fits every Files label.
 */
export function LevelSelect<L extends FolderGeneralLevel | 'none' = FolderLevel>({
  value,
  onChange,
  disabled,
  label,
  allowNone = false,
  allowList = false,
  only,
  floor = 'none',
  wide = false,
  config = false,
}: {
  value: L;
  onChange: (level: L) => void;
  disabled?: boolean;
  label: string;
  allowNone?: boolean;
  allowList?: boolean;
  only?: ReadonlyArray<FolderGeneralLevel | 'none'>;
  floor?: FolderGeneralLevel | 'none';
  wide?: boolean;
  config?: boolean;
}) {
  const t = useTranslations('drives');
  const all: Array<FolderGeneralLevel | 'none'> = [...(allowNone ? ['none' as const] : []), ...(allowList ? ['list' as const] : []), ...FOLDER_LEVELS];
  const options = only ? all.filter((l) => only.includes(l)) : all;
  return (
    <Select value={value} onValueChange={(v) => onChange(v as L)} disabled={disabled}>
      <SelectTrigger
        size="md"
        // The general row's "No access" is longer than a grant's labels in most locales: it fits its text.
        className={cn(config ? 'w-auto max-w-64' : allowList ? 'w-auto max-w-64 min-w-28' : wide ? 'w-32' : 'w-28', 'shrink-0')}
        aria-label={label}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((l) => (
          <SelectItem key={l} value={l} disabled={levelBelow(l, floor)}>
            {l === 'none' ? t('folderShare.noAccess') : t(levelKey(l, config))}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
