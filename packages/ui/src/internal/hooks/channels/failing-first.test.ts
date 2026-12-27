import { describe, expect, test } from 'bun:test';
import type { ChannelDeliveryHealth } from '@kortix/sdk';
import { failingFirst } from '../../../customize/sections/view/channels-view';

function entry(platform: string, failing: boolean): ChannelDeliveryHealth {
  return {
    platform,
    workspace_id: `${platform}-install`,
    failing_since: failing ? '2026-12-01T10:00:00.000Z' : null,
    failure_count: failing ? 2 : 0,
    last_failure_at: failing ? '2026-12-01T10:05:00.000Z' : null,
    last_failure_code: null,
    last_failure_message: failing ? 'No model is configured' : null,
    last_success_at: null,
  };
}

describe('the Channels tab order', () => {
  test('a failing channel comes first, so the alert that links here shows its reason in view', () => {
    expect(failingFirst(['slack', 'teams', 'email', 'telegram'], [entry('email', true), entry('slack', false)])).toEqual([
      'email',
      'slack',
      'teams',
      'telegram',
    ]);
  });

  test('with no failure, or while loading, the usual order holds', () => {
    expect(failingFirst(['slack', 'teams', 'email'], [entry('email', false)])).toEqual(['slack', 'teams', 'email']);
    expect(failingFirst(['slack', 'teams', 'email'], undefined)).toEqual(['slack', 'teams', 'email']);
  });
});
