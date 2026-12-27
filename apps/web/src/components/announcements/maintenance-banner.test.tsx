import type { MaintenanceConfig } from '@/lib/maintenance-store';
import { expect, mock, test } from 'bun:test';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

mock.module('next/navigation', () => ({ usePathname: () => '/projects/example/sessions' }));
mock.module('@kortix/ui/internal/hooks/admin/use-admin-role', () => ({
  useAdminRole: () => ({ data: { isAdmin: false } }),
}));

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const { MaintenanceBanner } = await import('./maintenance-banner');

const rollout: MaintenanceConfig = {
  level: 'critical',
  title: 'Release in progress',
  message: 'Deploying v0.17.1',
  updatedAt: '2026-12-05T00:00:00Z',
};

async function mount(config: MaintenanceConfig) {
  let view: ReactTestRenderer | undefined;
  await act(async () => {
    view = create(<MaintenanceBanner config={config} />);
  });
  if (!view) throw new Error('MaintenanceBanner did not mount');
  return view;
}

test('a non-admin can dismiss a rollout, and the next rollout is shown', async () => {
  const view = await mount(rollout);
  try {
    const close = view.root.findByType('button');
    expect(close.props['aria-label']).toBe('Dismiss');
    expect(close.props.type).toBe('button');
    await act(async () => close.props.onClick());
    expect(view.toJSON()).toBeNull();

    const remounted = await mount(rollout);
    expect(remounted.toJSON()).toBeNull();
    await act(async () => remounted.unmount());

    await act(async () =>
      view.update(<MaintenanceBanner config={{ ...rollout, updatedAt: '2026-12-06T00:00:00Z' }} />),
    );
    expect(view.root.findByType('button').props['aria-label']).toBe('Dismiss');
  } finally {
    await act(async () => view.unmount());
  }
});

test('a critical incident still has no dismiss button for non-admins', async () => {
  const view = await mount({ ...rollout, title: 'Service disruption' });
  try {
    expect(view.root.findByType('h3').children).toEqual(['Service disruption']);
    expect(view.root.findAllByType('button')).toHaveLength(0);
  } finally {
    await act(async () => view.unmount());
  }
});
