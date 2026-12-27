import { notifyManager, onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { createElement, type ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import type { ProjectSession } from '@kortix/sdk';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const translate = Object.assign((key: string) => key, { raw: (key: string) => key });
mock.module('../../../i18n', () => ({ useTranslations: () => translate }));
const uiProvider = await import('../../../providers/ui-provider');
mock.module('../../../providers/ui-provider', () => ({
  ...uiProvider,
  useUiHostConfig: () => ({ accountApiEnabled: true, publicSharesEnabled: true }),
}));
const toast = await import('../../../primitives/toast');
mock.module('../../../primitives/toast', () => ({
  ...toast,
  successToast: () => undefined,
  errorToast: () => undefined,
}));
mock.module('../../../primitives/label', () => ({
  Label: ({ children }: { children?: ReactNode }) => children,
}));
// The Modal shells render their children unconditionally: this test judges the
// dialog's own composition (picker in, embed out), not the portals.
const shell =
  (testid: string) =>
  function ModalShell({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) {
    return createElement('div', { ...props, 'data-testid': testid }, children);
  };
mock.module('../../../primitives/modal', () => ({
  Modal: ({ children }: { children?: ReactNode }) => children,
  ModalContent: shell('modal-content'),
  ModalHeader: shell('modal-header'),
  ModalTitle: shell('modal-title'),
  ModalDescription: shell('modal-description'),
  ModalBody: shell('modal-body'),
  ModalFooter: shell('modal-footer'),
}));
const picker = await import('../../../access/sharing-picker');
mock.module('../../../access/sharing-picker', () => ({
  ...picker,
  SharingPicker: () => createElement('div', { 'data-testid': 'sharing-picker' }),
}));
const sdk = await import('@kortix/sdk');
const setSharing = mock<typeof sdk.setProjectSessionSharing>();
mock.module('@kortix/sdk', () => ({
  ...sdk,
  getSessionOversight: async () => ({ enabled: false }),
  setProjectSessionSharing: setSharing,
}));

const { ShareSessionModal } = await import('./share-session-modal');

const SESSION = {
  session_id: 'synthetic-session',
  account_id: 'synthetic-account',
  is_owner: true,
  can_manage_sharing: true,
  visibility: 'private',
  sharing: { mode: 'private', ownerId: 'synthetic-user' },
} as unknown as ProjectSession;

let renderer: ReactTestRenderer | undefined;
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  notifyManager.setScheduler((callback) => setTimeout(callback, 0));
  onlineManager.setOnline(true);
  setSharing.mockReset();
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else Reflect.deleteProperty(globalThis, 'window');
});

async function openDialog(session: ProjectSession = SESSION) {
  notifyManager.setScheduler(queueMicrotask);
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: { origin: 'https://kortix.com' } },
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { enabled: false }, mutations: { retry: 1, retryDelay: 0 } },
  });
  const onOpenChange = mock<(open: boolean) => void>();
  await act(async () => {
    renderer = create(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(ShareSessionModal, {
          projectId: 'synthetic-project',
          session,
          open: true,
          onOpenChange,
        }),
      ),
    );
  });
  if (!renderer) throw new Error('Modal did not mount');
  return { dialog: renderer, onOpenChange };
}

describe('ShareSessionModal', () => {
  test('the owner dialog renders the access picker and no embed section', async () => {
    const { dialog } = await openDialog();
    const html = JSON.stringify(dialog.toJSON());
    expect(html).toContain('"data-testid":"sharing-picker"');
    expect(html).not.toContain('"data-testid":"session-embed"');
  });

  test('the picker discloses who else reads a trigger run', async () => {
    const run = (trigger_readers: ProjectSession['trigger_readers']): ProjectSession => ({ ...SESSION, is_owner: false, trigger_readers });
    const shown = async (session: ProjectSession) => {
      const { dialog } = await openDialog(session);
      return JSON.stringify(dialog.toJSON());
    };
    const everyone = await shown(run({ humans: 'members', agents: ['observer'] }));
    expect(everyone).toContain('"data-testid":"sharing-picker"');
    expect(everyone).toContain('triggerReadersMembers');
    expect(everyone).toContain('triggerReadersAgents');
    const agents = await shown(run({ humans: 'none', agents: ['observer'] }));
    expect(agents).not.toContain('triggerReadersMembers');
    expect(agents).toContain('triggerReadersAgents');
    for (const nobody of [null, undefined, { humans: 'none' as const, agents: [] }]) {
      expect(await shown(run(nobody))).not.toContain('triggerReaders');
    }
  });

  test('an unconfirmed save is explained in the dialog and does not lock Cancel', async () => {
    const { promise, reject } = Promise.withResolvers<ProjectSession>();
    setSharing.mockReturnValue(promise);
    const { dialog, onOpenChange } = await openDialog();
    const [cancel, save] = dialog.root.findAllByType('button');
    await act(async () => save.props.onClick());
    expect(setSharing).toHaveBeenCalledTimes(1);
    expect(onOpenChange).not.toHaveBeenCalled();
    await act(async () => { reject(new sdk.ApiError('request timed out', { code: 'TIMEOUT' })); });
    expect(dialog.root.findByProps({ role: 'alert' }).props.children).toBeDefined();
    expect(JSON.stringify(dialog.toJSON())).toContain('shareSaveUnconfirmed');
    expect(setSharing).toHaveBeenCalledTimes(1);
    expect(cancel.props.disabled).toBe(false);
    expect(save.props.disabled).toBe(true);
    await act(async () => cancel.props.onClick());
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test('a definite refusal stays visible and a later successful Save closes the dialog', async () => {
    setSharing
      .mockRejectedValueOnce(new sdk.ApiError('Choose a workspace member', { status: 400 }))
      .mockResolvedValueOnce(SESSION);
    const { dialog, onOpenChange } = await openDialog();
    const [, save] = dialog.root.findAllByType('button');
    await act(async () => save.props.onClick());
    expect(JSON.stringify(dialog.toJSON())).toContain('Choose a workspace member');
    expect(save.props.disabled).toBe(false);
    expect(onOpenChange).not.toHaveBeenCalled();
    await act(async () => save.props.onClick());
    expect(setSharing).toHaveBeenCalledTimes(2);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test('an offline save is not silently queued for reconnect', async () => {
    onlineManager.setOnline(false);
    setSharing.mockRejectedValue(new sdk.ApiError('network unavailable'));
    const { dialog } = await openDialog();
    const [, save] = dialog.root.findAllByType('button');
    await act(async () => save.props.onClick());
    expect(setSharing).toHaveBeenCalledTimes(1);
  });
});
