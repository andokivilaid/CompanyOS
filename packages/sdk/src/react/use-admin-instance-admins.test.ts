import { describe, expect, test } from 'bun:test';
import {
  ADMIN_INSTANCE_ADMINS_PATH,
  adminInstanceAdminPath,
  adminInstanceAdminCandidatesPath,
  useAdminGrantInstanceAdmin,
  useAdminInstanceAdminCandidates,
  useAdminInstanceAdmins,
  useAdminRevokeInstanceAdmin,
} from './use-admin-instance-admins';

describe('admin instance admins contract', () => {
  test('the list route is /admin/api/instance-admins', () => {
    expect(ADMIN_INSTANCE_ADMINS_PATH).toBe('/admin/api/instance-admins');
  });

  test('grant and revoke target one user by id', () => {
    expect(adminInstanceAdminPath('user_1')).toBe('/admin/api/instance-admins/user_1');
  });

  test('the picker encodes its query', () => {
    expect(adminInstanceAdminCandidatesPath('a b&c')).toBe('/admin/api/instance-admins/candidates?q=a%20b%26c');
  });

  test('the four hooks are exported', () => {
    expect(typeof useAdminInstanceAdmins).toBe('function');
    expect(typeof useAdminInstanceAdminCandidates).toBe('function');
    expect(typeof useAdminGrantInstanceAdmin).toBe('function');
    expect(typeof useAdminRevokeInstanceAdmin).toBe('function');
  });
});
