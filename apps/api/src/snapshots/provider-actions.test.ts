import { describe, expect, test } from 'bun:test';
import { runProviderActions } from './provider-actions';

describe('provider action fan-out', () => {
  test('a provider that starts lands in started', async () => {
    const result = await runProviderActions(['platinum'] as const, async (provider) => `${provider}-started`);

    expect(result.started).toEqual([{ provider: 'platinum', result: 'platinum-started' }]);
    expect(result.failed).toEqual([]);
  });

  test('a provider that throws lands in failed with its error; the fan-out itself never throws', async () => {
    const result = await runProviderActions(['platinum'] as const, async () => {
      throw new Error('provider unavailable');
    });

    expect(result.started).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.provider).toBe('platinum');
    expect(result.failed[0]?.error).toBeInstanceOf(Error);
    expect((result.failed[0]?.error as Error).message).toBe('provider unavailable');
  });
});

describe('rebuild failure response', () => {
  test('every provider refusing an in-use image answers 409 SNAPSHOT_IN_USE, not 503', async () => {
    const { rebuildFailureResponse } = await import('./provider-actions');
    const { SnapshotInUseError } = await import('./providers/errors');
    const response = rebuildFailureResponse([
      { provider: 'platinum', error: new SnapshotInUseError('kortix-default-abc', 4) },
    ]);
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      code: 'SNAPSHOT_IN_USE',
      in_use: 4,
      failed_providers: ['platinum'],
    });
    expect(response.body.error).toMatch(/4 running sandboxes/);
  });

  test('any other provider failure stays 503 and names the failed providers', async () => {
    const { rebuildFailureResponse } = await import('./provider-actions');
    const response = rebuildFailureResponse([
      { provider: 'platinum', error: new Error('platinum POST /v1/templates -> 500') },
    ]);
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      error: 'Could not start a rebuild on any sandbox provider',
      failed_providers: ['platinum'],
    });
    expect(response.body).not.toHaveProperty('code');
  });
});
