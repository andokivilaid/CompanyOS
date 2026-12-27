'use client';

/**
 * `/admin/admins` — the instance's admins. An admin opens this console and,
 * where `KORTIX_RESTRICT_ACCOUNT_CREATION` is on, is the only one who creates
 * workspaces.
 *
 * Two sources make an admin (`apps/api/src/admin/instance-admins.ts`): the
 * server config `KORTIX_PLATFORM_ADMIN_EMAILS` (read-only here, and never an
 * SSO user) and a grant by user id, which this page adds and removes. A grant
 * is the way to make an SSO user an admin. Each SSO row names the account whose
 * IdP signs the user in, because any account admin can register an IdP that
 * asserts any address: the same email can be two different people.
 */

import { useState } from 'react';

import { Badge } from '@kortix/ui/badge';
import { Button } from '@kortix/ui/button';
import { ConfirmDialog } from '@kortix/ui/confirm-dialog';
import { EmptyState } from '@kortix/ui/empty-state';
import { Alert as BannerAlert, AlertDescription as BannerAlertDescription } from '@kortix/ui/alert';
import { IconInbox } from '@kortix/ui/kortix-icons';
import { Skeleton } from '@kortix/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@kortix/ui/table';
import { errorToast, successToast } from '@kortix/ui/toast';
import { useDebounce } from '@kortix/ui/internal/hooks/use-debounced-value';
import { useAdminRole } from '@kortix/ui/internal/hooks/admin/use-admin-role';
import {
  useAdminGrantInstanceAdmin,
  useAdminInstanceAdminCandidates,
  useAdminInstanceAdmins,
  useAdminRevokeInstanceAdmin,
  type AdminInstanceAdmin,
  type AdminInstanceUser,
} from '@kortix/sdk/react';

import { useAuth } from '@/features/providers/auth-provider';
import { useTranslations as useI18nTranslations } from '@/i18n/use-translations';

import { AdminPageShell } from '../_components/admin-page-shell';
import { AdminEmptyFrame, AdminPanel, AdminSection, AdminTableFrame } from '../_components/admin-panel';
import { AdminSearch } from '../_components/admin-table';

type Translate = ReturnType<typeof useI18nTranslations<'hardcodedUi.i18nComplete'>>;

const DATE = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

function signIn(person: { user_id: string | null; sso: boolean; sso_account_name: string | null }, t: Translate) {
  if (!person.user_id) return t.raw('textcf901426d721');
  if (!person.sso) return t.raw('textfc9ae546a5a0');
  return person.sso_account_name ? t('text2cb4a5918a1b', { value0: person.sso_account_name }) : t.raw('text5ba3ac9fc8e8');
}

function source(admin: AdminInstanceAdmin, t: Translate) {
  if (admin.from_config) return t.raw('textfce1370ce618');
  return admin.granted_by_email ? t('text0b3ed3c66487', { value0: admin.granted_by_email }) : t.raw('texta4f100d2c0f7');
}

/** The grant dialog's body: an unproven email says plainly who vouched for it. */
function grantWarning(user: AdminInstanceUser, t: Translate) {
  if (user.email_trusted) return t.raw('textb448661eefae');
  if (user.sso) {
    return t('text87e058c3675b', {
      value0: user.sso_account_name ?? '—',
      value1: user.sso_account_id?.slice(0, 8) ?? '—',
    });
  }
  return t.raw('text7085530253b0');
}

function UnverifiedBadge({ person, t }: { person: { email_trusted: boolean }; t: Translate }) {
  return person.email_trusted ? null : <Badge variant="outline">{t.raw('textcadc8ba2da41')}</Badge>;
}

function errorMessage(err: unknown, t: Translate) {
  return err instanceof Error && err.message ? err.message : t.raw('text4e34261c4390');
}

function AddAdmin() {
  const t = useI18nTranslations('hardcodedUi.i18nComplete');
  const [query, setQuery] = useState('');
  const { data: users, isFetching } = useAdminInstanceAdminCandidates(useDebounce(query));
  const grant = useAdminGrantInstanceAdmin();
  const [granting, setGranting] = useState<AdminInstanceUser | null>(null);
  const searching = query.trim().length >= 2;

  // Every grant is confirmed in a dialog. An unproven email is granted only
  // through it: the API refuses one without `allow_unverified_email`.
  async function confirmGrant() {
    if (!granting) return;
    try {
      await grant.mutateAsync({ userId: granting.user_id, allowUnverifiedEmail: !granting.email_trusted });
      successToast(t('text93c97e7a1a67', { value0: granting.email ?? granting.user_id }));
      setGranting(null);
    } catch (err) {
      errorToast(errorMessage(err, t));
    }
  }

  return (
    <div className="space-y-2">
      <AdminSearch value={query} onChange={setQuery} placeholder={t.raw('text872c68953b10')} />
      {searching && users ? (
        users.length === 0 ? (
          <p className="text-muted-foreground px-1 text-xs">{t.raw('textd0647b423f55')}</p>
        ) : (
          <AdminTableFrame busy={isFetching}>
            <Table>
              <TableBody>
                {users.map((user) => (
                  <TableRow key={user.user_id}>
                    <TableCell className="w-full max-w-0">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-sm" title={user.email ?? undefined}>
                          {user.email}
                        </span>
                        <UnverifiedBadge person={user} t={t} />
                      </div>
                    </TableCell>
                    <TableCell className="text-muted-foreground text-xs whitespace-nowrap">{signIn(user, t)}</TableCell>
                    <TableCell className="text-right whitespace-nowrap">
                      {user.is_admin ? (
                        <Badge variant="secondary">{t.raw('textc1c224b03cd9')}</Badge>
                      ) : (
                        <Button
                          variant="outline"
                          disabled={grant.isPending}
                          onClick={() => setGranting(user)}
                        >
                          {t.raw('text34d9bc4dab71')}
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </AdminTableFrame>
        )
      ) : null}
      <ConfirmDialog
        open={!!granting}
        onOpenChange={(open) => (open ? undefined : setGranting(null))}
        title={t('text1bf7b3dade91', { value0: granting?.email ?? '' })}
        description={granting ? grantWarning(granting, t) : ''}
        confirmLabel={t.raw('text34d9bc4dab71')}
        confirmVariant={granting && !granting.email_trusted ? 'destructive' : 'default'}
        isPending={grant.isPending}
        onConfirm={() => void confirmGrant()}
      />
    </div>
  );
}

function AdminsTable({ admins, canManage, busy }: { admins: AdminInstanceAdmin[]; canManage: boolean; busy: boolean }) {
  const t = useI18nTranslations('hardcodedUi.i18nComplete');
  const { user } = useAuth();
  const { data: callerRole } = useAdminRole();
  const callerIsSuperAdmin = callerRole?.role === 'super_admin';
  const revoke = useAdminRevokeInstanceAdmin();
  const [removing, setRemoving] = useState<AdminInstanceAdmin | null>(null);

  if (admins.length === 0) {
    return (
      <AdminEmptyFrame>
        <EmptyState icon={IconInbox} size="sm" title={t.raw('text8273a67b55a7')} />
      </AdminEmptyFrame>
    );
  }

  async function confirmRemove() {
    if (!removing?.user_id) return;
    try {
      await revoke.mutateAsync({ userId: removing.user_id });
      successToast(t('textf6ff0805b7bf', { value0: removing.email ?? removing.user_id }));
      setRemoving(null);
    } catch (err) {
      errorToast(errorMessage(err, t));
    }
  }

  return (
    <>
      <AdminTableFrame busy={busy}>
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>{t.raw('text969ccbd3cf63')}</TableHead>
              <TableHead>{t.raw('text5bbbe53187ad')}</TableHead>
              <TableHead>{t.raw('text0e570ca6fabe')}</TableHead>
              <TableHead className="text-right" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {admins.map((admin) => {
              const isSelf = !!user && admin.user_id === user.id;
              const removable =
                canManage &&
                admin.granted &&
                !admin.from_config &&
                !isSelf &&
                !!admin.user_id &&
                (admin.role !== 'super_admin' || callerIsSuperAdmin);
              return (
                <TableRow key={admin.user_id ?? admin.email}>
                  <TableCell className="w-full max-w-0">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-sm" title={admin.email ?? undefined}>
                        {admin.email}
                      </span>
                      {isSelf ? <Badge variant="outline">{t.raw('text08b041935798')}</Badge> : null}
                      <UnverifiedBadge person={admin} t={t} />
                      {admin.role === 'super_admin' ? <Badge variant="secondary">{t.raw('text2ed0efb6d1a5')}</Badge> : null}
                    </div>
                  </TableCell>
                  <TableCell className="text-muted-foreground text-xs whitespace-nowrap">{signIn(admin, t)}</TableCell>
                  <TableCell className="text-muted-foreground text-xs whitespace-nowrap">
                    {source(admin, t)}
                    {admin.granted_at && !admin.from_config ? ` · ${DATE.format(new Date(admin.granted_at))}` : ''}
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    {removable ? (
                      <Button variant="outline" onClick={() => setRemoving(admin)}>
                        {t.raw('textc3812fc4acb8')}
                      </Button>
                    ) : null}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </AdminTableFrame>
      <ConfirmDialog
        open={!!removing}
        onOpenChange={(open) => (open ? undefined : setRemoving(null))}
        title={t('textc455ab5917b8', { value0: removing?.email ?? '' })}
        description={t.raw('textab920e62b04e')}
        confirmLabel={t.raw('textc3812fc4acb8')}
        confirmVariant="destructive"
        isPending={revoke.isPending}
        onConfirm={() => void confirmRemove()}
      />
    </>
  );
}

export default function AdminAdminsPage() {
  const t = useI18nTranslations('hardcodedUi.i18nComplete');
  const { data, isLoading, isFetching, error } = useAdminInstanceAdmins();

  return (
    <AdminPageShell title={t.raw('text8273a67b55a7')} description={t.raw('text7224bf4cf7a2')}>
      {isLoading ? (
        <Skeleton className="h-40 w-full rounded-lg" />
      ) : error || !data ? (
        <BannerAlert variant="destructive">
          <BannerAlertDescription>{t('text1a71221d0f95', { value0: error?.message ?? '' })}</BannerAlertDescription>
        </BannerAlert>
      ) : (
        <>
          <AdminSection title={t.raw('text2c8a8b0247df')}>
            <AdminPanel className="space-y-1">
              <p className="text-foreground text-sm">
                {t.raw(data.workspace_creation === 'instance_admins' ? 'text9bd752daf658' : 'text7f929cfe7001')}
              </p>
              <p className="text-muted-foreground text-xs">{t.raw('texta3194cd8c5de')}</p>
            </AdminPanel>
          </AdminSection>

          <AdminSection
            title={t.raw('textba29f0645213')}
            description={data.can_manage ? undefined : t.raw('textec8d6c06d1ca')}
          >
            {data.can_manage ? <AddAdmin /> : null}
          </AdminSection>

          <AdminSection title={t.raw('text8273a67b55a7')}>
            <AdminsTable admins={data.admins} canManage={data.can_manage} busy={isFetching} />
          </AdminSection>
        </>
      )}
    </AdminPageShell>
  );
}
