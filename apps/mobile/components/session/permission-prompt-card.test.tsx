import { beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import type { PermissionRequest } from '@kortix/sdk';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host =
  (name: string) =>
  ({ children, ...props }: HostProps) =>
    React.createElement(name, props, children);

let autoApproveMap: Record<string, true> = {};
const setAutoApproveCalls: Array<[string, boolean]> = [];
const allowAllCalls: string[] = [];
const resetCalls: string[] = [];
const toastErrors: string[] = [];
const toastSuccesses: string[] = [];

const setAutoApproveAllMock = (sessionId: string, enabled: boolean) => {
  setAutoApproveCalls.push([sessionId, enabled]);
  if (enabled) autoApproveMap = { ...autoApproveMap, [sessionId]: true };
  else {
    const next = { ...autoApproveMap };
    delete next[sessionId];
    autoApproveMap = next;
  }
};

mock.module('react-native', () => ({
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  ActivityIndicator: host('activity-indicator'),
  Pressable: host('pressable'),
  ScrollView: host('scroll-view'),
  View: host('view'),
  Platform: { OS: 'ios', select: (o: Record<string, string>) => o.ios },
  StyleSheet: { create: (s: unknown) => s },
}));

mock.module('@kortix/sdk/react', () => ({
  allowAllPermissionsForSession: async (sessionId: string) => {
    allowAllCalls.push(sessionId);
  },
  resetSessionPermissions: async (sessionId: string) => {
    resetCalls.push(sessionId);
  },
  useRuntimePendingStore: <T,>(
    selector: (s: {
      autoApproveAllSessions: Record<string, true>;
      setAutoApproveAll: (sessionId: string, enabled: boolean) => void;
    }) => T,
  ) =>
    selector({
      autoApproveAllSessions: autoApproveMap,
      setAutoApproveAll: setAutoApproveAllMock,
    }),
}));

mock.module('@/components/kortix/toast-provider', () => ({
  useToast: () => ({
    error: (msg: string) => {
      toastErrors.push(msg);
      return 'err';
    },
    success: (msg: string) => {
      toastSuccesses.push(msg);
      return 'ok';
    },
    info: () => 'info',
    warning: () => 'warn',
    loading: () => 'load',
    promise: async <T,>(p: Promise<T>) => p,
    dismiss: () => {},
  }),
}));

const THEME_STUB = {
  light: {
    foreground: '#111',
    secondaryForeground: '#222',
    mutedForeground: '#666',
    secondary: '#eee',
    background: '#fff',
  },
  dark: {
    foreground: '#eee',
    secondaryForeground: '#ddd',
    mutedForeground: '#999',
    secondary: '#111',
    background: '#000',
  },
};

mock.module('@/lib/utils/theme', () => ({
  THEME: THEME_STUB,
  withAlpha: (c: string, a: number) => `${c}@${a}`,
}));
mock.module('@/lib/utils/tone', () => ({ useTone: () => 'light' as const }));
mock.module('@/lib/utils/mono-font', () => ({ MONO_FONT_FAMILY: 'monospace' }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/components/ui/button', () => ({ Button: host('button') }));
mock.module('@/components/ui/icon', () => ({ Icon: host('icon') }));
mock.module('@/lib/icons', () => ({
  CaretDownIcon: () => null,
  CaretUpIcon: () => null,
  ShieldCheckIcon: () => null,
  ShieldWarningIcon: () => null,
}));
mock.module('@/lib/haptics', () => ({
  haptics: { tap: () => {}, success: () => {}, warning: () => {}, selection: () => {} },
}));

const { PermissionPromptCard } = await import('./PermissionPromptCard');

function perm(id: string, overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id,
    sessionID: 'ses_1',
    permission: 'bash',
    patterns: [`echo ${id}`],
    metadata: {},
    always: ['*'],
    ...overrides,
  };
}

function findAllByHostType(root: ReactTestInstance, typeName: string): ReactTestInstance[] {
  return root.findAll((n) => (n.type as unknown) === typeName);
}

function collectText(node: ReactTestInstance): string {
  return findAllByHostType(node, 'text')
    .map((n) => {
      const children = n.props.children;
      return Array.isArray(children) ? children.join('') : String(children ?? '');
    })
    .join(' | ');
}

function findButtonByLabel(root: ReactTestInstance, label: string): ReactTestInstance {
  const buttons = findAllByHostType(root, 'button');
  const match = buttons.find((b) => collectText(b) === label);
  if (!match) throw new Error(`Button "${label}" not found`);
  return match;
}

beforeEach(() => {
  autoApproveMap = {};
  setAutoApproveCalls.length = 0;
  allowAllCalls.length = 0;
  resetCalls.length = 0;
  toastErrors.length = 0;
  toastSuccesses.length = 0;
});

describe('PermissionPromptCard', () => {
  test('renders nothing when list is empty and auto-approve is off', async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        React.createElement(PermissionPromptCard, {
          permissions: [],
          sessionId: 'ses_1',
          onReply: () => {},
        }),
      );
    });
    expect(renderer.toJSON()).toBeNull();
  });

  test('supports legacy single permission prop and new batch API', async () => {
    let legacyRenderer!: ReactTestRenderer;
    await act(async () => {
      legacyRenderer = create(
        React.createElement(PermissionPromptCard, {
          permission: perm('p1', { permission: 'edit', patterns: ['src/index.ts'] }),
          onReply: () => {},
        }),
      );
    });
    const legacyText = collectText(legacyRenderer.root);
    expect(legacyText).toContain('Action needs your permission');
    expect(legacyText).toContain('Paused until you decide');
    expect(legacyText).toContain('Edit file');
    expect(legacyText).toContain('src/index.ts');
    expect(legacyText).not.toContain('Allow everything');
  });

  test('renders 5 batched permissions inside a nested ScrollView', async () => {
    const batch = [perm('p1'), perm('p2'), perm('p3'), perm('p4'), perm('p5')];
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        React.createElement(PermissionPromptCard, {
          permissions: batch,
          sessionId: 'ses_1',
          onReply: () => {},
        }),
      );
    });
    const text = collectText(renderer.root);
    expect(text).toContain('5 actions need your permission');
    expect(text).toContain('Allow everything');
    const scrollViews = findAllByHostType(renderer.root, 'scroll-view');
    expect(scrollViews).toHaveLength(1);
    expect(scrollViews[0]!.props.nestedScrollEnabled).toBe(true);
    expect(scrollViews[0]!.props.style).toEqual({ maxHeight: 320 });
  });

  test('locks buttons while reply is in flight and toasts on failure without removing row', async () => {
    let rejectReply!: (err: Error) => void;
    const calls: Array<[string, string]> = [];
    const onReply = (id: string, reply: string) => {
      calls.push([id, reply]);
      return new Promise<void>((_, reject) => {
        rejectReply = reject;
      });
    };

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        React.createElement(PermissionPromptCard, {
          permissions: [perm('p1')],
          sessionId: 'ses_1',
          onReply,
        }),
      );
    });

    const allowOnce = findButtonByLabel(renderer.root, 'Allow once');
    await act(async () => {
      allowOnce.props.onPress();
      // Rapid second tap must be ignored while in flight.
      allowOnce.props.onPress();
    });

    expect(calls).toEqual([['p1', 'once']]);
    expect(findAllByHostType(renderer.root, 'activity-indicator')).toHaveLength(1);
    expect(findButtonByLabel(renderer.root, 'Deny').props.disabled).toBe(true);
    expect(findButtonByLabel(renderer.root, 'Allow for session').props.disabled).toBe(true);

    await act(async () => {
      rejectReply(new Error('Runtime unavailable'));
      await Promise.resolve();
    });

    expect(toastErrors).toEqual(['Runtime unavailable']);
    expect(findButtonByLabel(renderer.root, 'Deny').props.disabled).toBe(false);
    expect(collectText(renderer.root)).toContain('echo p1');
  });

  test('Deny sends reject and Allow for session sends always', async () => {
    const calls: Array<[string, string]> = [];
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        React.createElement(PermissionPromptCard, {
          permissions: [perm('p1')],
          sessionId: 'ses_1',
          sessionControls: false,
          onReply: async (id, reply) => {
            calls.push([id, reply]);
          },
        }),
      );
    });

    expect(collectText(renderer.root)).not.toContain('Allow everything');

    await act(async () => {
      await findButtonByLabel(renderer.root, 'Deny').props.onPress();
    });
    await act(async () => {
      await findButtonByLabel(renderer.root, 'Allow for session').props.onPress();
    });

    expect(calls).toEqual([
      ['p1', 'reject'],
      ['p1', 'always'],
    ]);
  });

  test('Allow everything sets session grant, enables auto-approve, and replies once to all pending', async () => {
    const replies: Array<[string, string]> = [];
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        React.createElement(PermissionPromptCard, {
          permissions: [perm('p1'), perm('p2')],
          sessionId: 'ses_1',
          onReply: async (id, reply) => {
            replies.push([id, reply]);
          },
        }),
      );
    });

    const allowAllBtn = findButtonByLabel(renderer.root, 'Allow everything');
    await act(async () => {
      await allowAllBtn.props.onPress();
    });

    expect(allowAllCalls).toEqual(['ses_1']);
    expect(setAutoApproveCalls).toEqual([['ses_1', true]]);
    expect(replies).toEqual([
      ['p1', 'once'],
      ['p2', 'once'],
    ]);
    expect(toastSuccesses).toEqual(['Allowing permissions for this session']);
  });

  test('Allow everything reports partial error toast when one reply rejects', async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        React.createElement(PermissionPromptCard, {
          permissions: [perm('p1'), perm('p2')],
          sessionId: 'ses_1',
          onReply: async (id) => {
            if (id === 'p2') throw new Error('Ask expired');
          },
        }),
      );
    });

    await act(async () => {
      await findButtonByLabel(renderer.root, 'Allow everything').props.onPress();
    });

    expect(toastErrors).toEqual(['Ask expired']);
    expect(toastSuccesses).toEqual([]);
  });

  test('auto-approve banner auto-replies to incoming permissions and turns off cleanly', async () => {
    autoApproveMap = { ses_1: true };
    const replies: Array<[string, string]> = [];
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        React.createElement(PermissionPromptCard, {
          permissions: [perm('p_late')],
          sessionId: 'ses_1',
          onReply: async (id, reply) => {
            replies.push([id, reply]);
          },
        }),
      );
    });

    expect(collectText(renderer.root)).toContain('Auto-approving permissions for this session');
    expect(replies).toEqual([['p_late', 'once']]);

    const turnOffBtn = findButtonByLabel(renderer.root, 'Turn off');
    await act(async () => {
      await turnOffBtn.props.onPress();
    });

    expect(setAutoApproveCalls).toEqual([['ses_1', false]]);
    expect(resetCalls).toEqual(['ses_1']);
  });

  test('a failed auto reply goes out again, then auto-approve turns off and says so', async () => {
    autoApproveMap = { ses_1: true };
    const waits: Array<{ run: () => void; ms: number }> = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((run: () => void, ms: number) => waits.push({ run, ms })) as unknown as typeof setTimeout;
    let sent = 0;
    const permissions = [perm('p1')];
    const onReply = async () => {
      sent += 1;
      throw new Error('offline');
    };
    let tree: ReactTestRenderer;
    try {
      await act(async () => {
        tree = create(<PermissionPromptCard permissions={permissions} sessionId="ses_1" onReply={onReply} />);
      });
      for (const ms of [1_500, 6_000]) {
        const wait = waits.find((item) => item.ms === ms);
        expect(wait).toBeDefined();
        await act(async () => wait!.run());
      }
      expect(sent).toBe(3);
      expect(setAutoApproveCalls).toEqual([['ses_1', false]]);
      expect(toastErrors).toEqual(['Could not approve automatically. Choose below.']);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      await act(async () => tree!.unmount());
    }
  });

  test('long details (> 64 chars) expand and collapse on press', async () => {
    const longCmd = 'pnpm --filter kortix typecheck && echo ' + 'a'.repeat(60);
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        React.createElement(PermissionPromptCard, {
          permissions: [perm('p_long', { patterns: [longCmd] })],
          onReply: () => {},
        }),
      );
    });

    const toggle = findAllByHostType(renderer.root, 'pressable')[0]!;
    expect(toggle.props.accessibilityState).toEqual({ expanded: false });

    await act(async () => {
      toggle.props.onPress();
    });

    const toggleAfter = findAllByHostType(renderer.root, 'pressable')[0]!;
    expect(toggleAfter.props.accessibilityState).toEqual({ expanded: true });
  });
});
