import type { SandboxTemplate } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';
import { describeSandboxTemplate } from './sandbox-template-menu';

const template = (overrides: Partial<SandboxTemplate> = {}): SandboxTemplate => ({
  template_id: 'tpl_1',
  slug: 'default',
  name: 'Default sandbox',
  is_default: false,
  source: 'toml',
  provider: 'platinum',
  has_dockerfile: false,
  has_image: true,
  image: 'kortixai/sandbox-base:2026.08',
  dockerfile_path: null,
  entrypoint: null,
  cpu: 2,
  memory_gb: 4,
  disk_gb: 20,
  snapshot_name: 'snap-1',
  content_hash: 'abc123',
  built_from_commit: null,
  daytona_state: 'active',
  provider_state: 'active',
  ready: true,
  ...overrides,
});

describe('describeSandboxTemplate', () => {
  test('reads the state from provider_state, not the deprecated daytona_state', () => {
    const building = describeSandboxTemplate(
      template({ provider_state: 'building', daytona_state: 'active' }),
    );
    expect(building.stateLabel).toBe('Building — session will wait');

    const missing = describeSandboxTemplate(
      template({ provider_state: 'missing', daytona_state: 'active' }),
    );
    expect(missing.stateLabel).toBe('Not built — first session will build it');
  });
});
