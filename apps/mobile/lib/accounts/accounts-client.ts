/**
 * Accounts data layer for the mobile Account Settings surface: account lookup,
 * IAM permission probing, and the caller's own invites (list, describe, accept,
 * decline; KRTX-1731).
 *
 * Every call is an `@kortix/sdk` export, so it gets the SDK's deadline, 401
 * replay and typed `ApiError`. Mobile adds no REST code here.
 */

export {
  acceptAccountInviteAndLand,
  accountInviteLanding,
  declineAccountInvite,
  describeAccountInvite,
  getAccount,
  listMyAccountInvites,
  probeEffectivePermissions,
} from '@kortix/sdk';

export type {
  AccountInviteLanding,
  MyAccountInvite,
  PermissionProbeInput,
} from '@kortix/sdk';
