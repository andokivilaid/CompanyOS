import { expect, test } from 'bun:test';
import { serviceAccountSecretInput } from './service-account-input';
test('App-only credential names are valid secret identifiers and App bindings', () => {
  for (const secret_name of ['APP_TOKEN', 'A', 'A'.repeat(64)]) {
    expect(serviceAccountSecretInput.safeParse({ secret_name, name: 'backend', role: 'member' }).success).toBe(true);
  }
  for (const secret_name of ['_APP_TOKEN', 'A'.repeat(65), 'KORTIX_TOKEN', 'has-dash', 'lower']) {
    expect(serviceAccountSecretInput.safeParse({ secret_name, name: 'backend', role: 'member' }).success).toBe(false);
  }
});
