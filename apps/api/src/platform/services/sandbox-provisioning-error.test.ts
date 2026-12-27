import { describe, expect, test } from 'bun:test';

import { networkBoundaryPolicyError } from '../../secrets/network-boundary';
import {
  INVALID_SECRET_BOUNDARY_POLICY_MESSAGE,
  SANDBOX_PROVIDER_CAPACITY_MESSAGE,
  SANDBOX_PROVIDER_FAILURE_MESSAGE,
  SESSION_SETUP_FAILURE_MESSAGE,
  classifySessionSetupFailure,
  SANDBOX_PROVIDER_STORAGE_FULL_MESSAGE,
  classifySandboxProvisioningFailure,
  SNAPSHOT_TOO_LARGE_MESSAGE,
} from './sandbox-provisioning-error';

describe('classifySessionSetupFailure', () => {
  // A self-host session whose box env build failed before any provider call
  // showed "The sandbox provider could not start this session." on every reopen.
  test('a failure before the provider call never blames the provider, and the next start retries it', () => {
    const failure = classifySessionSetupFailure(new Error('git read failed: connection reset'));
    expect(failure.userMessage).toBe(SESSION_SETUP_FAILURE_MESSAGE);
    expect(failure.transient).toBe(true);
  });

  test('a specific cause keeps its own copy', () => {
    const failure = classifySessionSetupFailure(new Error('Authentication failed for repository'));
    expect(failure.category).toBe('git-auth');
    expect(failure.userMessage).not.toBe(SESSION_SETUP_FAILURE_MESSAGE);
  });
});

describe('classifySandboxProvisioningFailure', () => {
  // Prod 2026-10-06: a project pinned to a second provider (Daytona, since
  // removed) failed 81% of its sessions because the provider organization's
  // disk quota was full, and every one told the user "could not start this
  // session. Try again."
  test.each([
    'Total disk limit exceeded. Maximum allowed: 40000GiB.\nConsider archiving your unused Sandboxes to free up available storage.',
    'Disk quota exceeded',
    'storage quota exceeded for organization',
  ])('names a full provider storage quota as the cause: %s', (message) => {
    const failure = classifySandboxProvisioningFailure(new Error(message));
    expect(failure).toEqual({
      category: 'provider-capacity',
      userMessage: SANDBOX_PROVIDER_STORAGE_FULL_MESSAGE,
      isCapacity: true,
      isGitAuth: false,
      transient: true,
    });
    expect(failure.userMessage).toBe(
      'The sandbox provider is out of storage, so no new session can start on it. Try again later, or ask a workspace admin to switch the sandbox provider in Customize → Settings → Sandbox.',
    );
  });

  test.each([
    'max number of running sandboxes on node reached',
    'too many sandboxes starting on this node',
    'No available runners can satisfy the request',
    '429 Too Many Requests',
    '500: Failed to place sandbox',
  ])('maps provider capacity text to one provider-neutral contract: %s', (message) => {
    expect(classifySandboxProvisioningFailure(new Error(message))).toEqual({
      category: 'provider-capacity',
      userMessage: SANDBOX_PROVIDER_CAPACITY_MESSAGE,
      isCapacity: true,
      isGitAuth: false,
      transient: true,
    });
  });

  test('keeps Git authentication failures separate from provider failures', () => {
    const result = classifySandboxProvisioningFailure(
      new Error('fatal: could not read Username for https://github.com: terminal prompts disabled'),
    );

    expect(result.category).toBe('git-auth');
    expect(result.userMessage).toContain('check its connection in Git settings');
    // A failed mint is not cached: the next attempt mints again.
    expect(result.transient).toBe(true);
  });

  // What git prints when the credential lost access to the repository, or the
  // repository is gone. Each start resolves the credential again, so it retries.
  test.each([
    "could not resolve the secrets grant for agent 'worker': fatal: repository 'https://github.com/acme/app.git/' not found",
    "fatal: unable to access 'https://github.com/acme/app.git/': The requested URL returned error: 403",
    'error: RPC failed; HTTP 401 curl 22 The requested URL returned error: 401',
  ])('names a repository the credential cannot read as the cause: %s', (message) => {
    expect(classifySessionSetupFailure(new Error(message))).toMatchObject({ category: 'git-auth', transient: true });
  });

  // Not git: a retry would not help, and Git settings would not fix it.
  test.each([
    'curl: (22) The requested URL returned error: 403',
    "pull access denied for acme/private, repository does not exist or may require 'docker login'",
    'platinum POST /v1/templates failed: HTTP 403',
  ])('a refusal by another host is not a Git failure: %s', (message) => {
    expect(classifySandboxProvisioningFailure(new Error(message))).toMatchObject({
      category: 'sandbox-provider',
      transient: false,
    });
  });

  test('does not expose an unknown provider error to the user', () => {
    const secretProviderMessage = 'SDK failure: credential=do-not-show';
    const result = classifySandboxProvisioningFailure(new Error(secretProviderMessage));

    expect(result).toEqual({
      category: 'sandbox-provider',
      userMessage: SANDBOX_PROVIDER_FAILURE_MESSAGE,
      isCapacity: false,
      isGitAuth: false,
      transient: false,
    });
    expect(result.userMessage).not.toContain(secretProviderMessage);
  });


  // Two secrets claiming the same (host, header) used to land in 'sandbox-provider', whose copy
  // blames the provider and says "Try again" — verified live on dev, where every new session in the
  // project failed with exactly that. Retrying can never clear a config conflict.
  test('classifies a host+header collision as an unretryable project config error', () => {
    const result = classifySandboxProvisioningFailure(
      new Error(
        'Network-boundary secrets BOUNDARY_TEST and BOUNDARY_TEST2 both target postman-echo.com header authorization',
      ),
    );

    expect(result.category).toBe('invalid-secret-boundary-policy');
    expect(result.userMessage).toBe(INVALID_SECRET_BOUNDARY_POLICY_MESSAGE);
    expect(result.isCapacity).toBe(false);
    expect(result.isGitAuth).toBe(false);
  });

  test.each([
    ['Network-boundary secret STRIPE has an invalid consumer'],
    ['Network-boundary secret STRIPE has no outbound policy'],
    ['STRIPE: Network-boundary delivery requires exact hosts'],
    ['STRIPE: Network-boundary delivery cannot enforce path restrictions'],
    ['STRIPE: invalid header injection'],
  ])('classifies %s as an unretryable project config error', (message) => {
    expect(classifySandboxProvisioningFailure(new Error(message)).category).toBe(
      'invalid-secret-boundary-policy',
    );
  });


  test('leaves an ordinary provider failure unclassified', () => {
    expect(
      classifySandboxProvisioningFailure(new Error('upstream returned 500')).category,
    ).toBe('sandbox-provider');
  });

  /**
   * Drives the REAL validator rather than a copy of its strings, so a rule added to
   * `networkBoundaryPolicyError` cannot quietly fall through to "Try again." A hardcoded list would
   * still pass while the new message went unclassified — which is exactly how the collision shipped.
   */
  test('classifies every message the boundary validator can produce', () => {
    const base = {
      rules: [{ host: 'api.example.com' }],
      inject: { kind: 'header' as const, name: 'authorization', template: 'Bearer {{secret}}' },
    };
    const invalidPolicies = [
      { ...base, backend: 'kortix_fetch' },
      { ...base, on_no_match: 'allow' },
      { ...base, tls: 'passthrough' },
      { ...base, inject: { kind: 'query' as const, name: 'token' } },
      { ...base, rules: [{ host: '*.example.com' }] },
      { ...base, rules: [{ host: 'api.example.com', methods: ['GET'] }] },
      { ...base, rules: [{ host: 'api.example.com', path: '/v1' }] },
      // Substitution-only policy carrying a rule-level slot: the rule injects,
      // so the row is a legacy injection row with no policy-level default.
      { rules: [{ host: 'api.example.com', inject: base.inject }] },
    ];

    const produced = invalidPolicies
      .map((policy) => networkBoundaryPolicyError(policy as never))
      .filter((message): message is string => message !== null);

    // Every entry above must actually be rejected; otherwise this test proves nothing.
    expect(produced).toHaveLength(invalidPolicies.length);

    for (const message of produced) {
      expect(classifySandboxProvisioningFailure(new Error(`STRIPE: ${message}`)).category).toBe(
        'invalid-secret-boundary-policy',
      );
    }
  });

  // Prod 2026-09-16: a project's custom template measured 10.04 GB against
  // a provider's 10 GB ceiling (Daytona, since removed). It classified as
  // `sandbox-provider`, so the user was told the provider failed and to "Try
  // again" — for a build that can never succeed, with the 40 MB overage
  // nowhere in the message.
  test.each([
    'Snapshot build failed: Failed to create snapshot. Name: kortix-tpl-53930bb6b8b7 Reason: Snapshot size (10.04GB) exceeds maximum allowed size of 10GB',
    'Snapshot size (12.1GB) exceeds maximum allowed size of 10GB',
    'image too large',
  ])('an over-ceiling sandbox image is permanent and user-fixable, not a provider fault: %s', (message) => {
    expect(classifySandboxProvisioningFailure(new Error(message))).toEqual({
      category: 'snapshot-too-large',
      userMessage: SNAPSHOT_TOO_LARGE_MESSAGE,
      isCapacity: false,
      isGitAuth: false,
      transient: false,
    });
  });

  test('the copy does not tell the user to retry something that can never succeed', () => {
    expect(SNAPSHOT_TOO_LARGE_MESSAGE).toMatch(/retrying will not help/i);
    expect(SNAPSHOT_TOO_LARGE_MESSAGE).not.toMatch(/try again/i);
  });
});
