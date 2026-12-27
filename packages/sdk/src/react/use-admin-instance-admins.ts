import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { backendApi } from '../core/http/api-client';

/**
 * One instance admin. An admin reaches the admin console and, where the server
 * restricts it, is the only one who creates workspaces. Two sources: the
 * server config (`KORTIX_PLATFORM_ADMIN_EMAILS`, never an SSO user) and a
 * grant by user id (any user, SSO included).
 */
export interface AdminInstanceAdmin {
  /** Null: a config email nobody has signed up with yet. */
  user_id: string | null;
  email: string | null;
  /** Signs in through a SAML IdP. */
  sso: boolean;
  /** The account whose IdP signs this user in. Set by that account's admin. */
  sso_account_name: string | null;
  /** That account's id: unlike the name, its admin cannot choose it. */
  sso_account_id: string | null;
  /** The email is proof the user owns the address, not only what an IdP asserted. */
  email_trusted: boolean;
  role: 'admin' | 'super_admin';
  /** Set in the server config: only the config removes it. */
  from_config: boolean;
  /** Granted in the console: an admin can remove it. */
  granted: boolean;
  granted_at: string | null;
  granted_by_email: string | null;
}

export interface AdminInstanceAdmins {
  /** The caller may add and remove admins. */
  can_manage: boolean;
  /** Who creates workspaces on this server. */
  workspace_creation: 'everyone' | 'instance_admins';
  admins: AdminInstanceAdmin[];
}

/** A user the "Add admin" picker offers. */
export interface AdminInstanceUser {
  user_id: string;
  email: string | null;
  sso: boolean;
  /** Set by the signing account's admin: never proof of identity on its own. */
  sso_account_name: string | null;
  sso_account_id: string | null;
  /** False: an IdP only asserted this email, so the account may belong to someone else. */
  email_trusted: boolean;
  is_admin: boolean;
}

export const ADMIN_INSTANCE_ADMINS_PATH = '/admin/api/instance-admins';

export function adminInstanceAdminPath(userId: string): string {
  return `${ADMIN_INSTANCE_ADMINS_PATH}/${userId}`;
}

export function adminInstanceAdminCandidatesPath(query: string): string {
  return `${ADMIN_INSTANCE_ADMINS_PATH}/candidates?q=${encodeURIComponent(query)}`;
}

const INSTANCE_ADMINS_KEY = ['admin', 'instance-admins'] as const;

/** Every instance admin, by email (platform admins only). */
export function useAdminInstanceAdmins() {
  return useQuery<AdminInstanceAdmins>({
    queryKey: INSTANCE_ADMINS_KEY,
    queryFn: async () => {
      const response = await backendApi.get<AdminInstanceAdmins>(ADMIN_INSTANCE_ADMINS_PATH);
      if (response.error) throw response.error;
      return response.data!;
    },
  });
}

/** Up to 20 users whose email contains `query`. Runs from 2 characters. */
export function useAdminInstanceAdminCandidates(query: string) {
  const q = query.trim();
  return useQuery<AdminInstanceUser[]>({
    queryKey: [...INSTANCE_ADMINS_KEY, 'candidates', q],
    queryFn: async () => {
      const response = await backendApi.get<{ users: AdminInstanceUser[] }>(adminInstanceAdminCandidatesPath(q));
      if (response.error) throw response.error;
      return response.data!.users;
    },
    enabled: q.length >= 2,
    placeholderData: keepPreviousData,
  });
}

/**
 * Make a user an instance admin, by user id. A user whose email is not proven
 * (`email_trusted: false`) rejects with an `ApiError` whose code is
 * `instance_admin_email_unverified` unless `allowUnverifiedEmail` is set,
 * after the person granting confirmed whose account it is.
 */
export function useAdminGrantInstanceAdmin() {
  const queryClient = useQueryClient();
  return useMutation<void, Error, { userId: string; allowUnverifiedEmail?: boolean }>({
    mutationFn: async ({ userId, allowUnverifiedEmail }) => {
      const response = await backendApi.put(
        adminInstanceAdminPath(userId),
        allowUnverifiedEmail ? { allow_unverified_email: true } : undefined,
        { showErrors: false },
      );
      if (response.error) throw response.error;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: INSTANCE_ADMINS_KEY }),
  });
}

/**
 * Remove a user's granted admin role. Refusals reject with an `ApiError` whose
 * code is `instance_admin_self`, `instance_admin_from_config`,
 * `instance_admin_super_admin` or `instance_admin_manage_denied`.
 */
export function useAdminRevokeInstanceAdmin() {
  const queryClient = useQueryClient();
  return useMutation<void, Error, { userId: string }>({
    mutationFn: async ({ userId }) => {
      const response = await backendApi.delete(adminInstanceAdminPath(userId), { showErrors: false });
      if (response.error) throw response.error;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: INSTANCE_ADMINS_KEY }),
  });
}
