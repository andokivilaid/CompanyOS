import { afterEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { ApiError } from '@kortix/sdk';
import { useArtifactViewerStore as store } from '@/stores/artifact-viewer-store';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
interface Props {
  children?: React.ReactNode;
  [key: string]: unknown;
}
const host =
  (name: string) =>
  ({ children, ...props }: Props) =>
    React.createElement(name, props, children);
const none = () => null;
let url = 'https://api.example.test/v1/artifacts/s/first/';
let error: ApiError | null = null;
let mounts = 0;
let refetchCalls = 0;
let windowDims = { width: 393, height: 852 };
let finishRefetch: (() => void) | undefined;
const refetch = async () => {
  refetchCalls += 1;
  if (finishRefetch)
    await new Promise<void>((resolve) => {
      finishRefetch = resolve;
    });
  return { isError: !!error, data: { version: { view_url: url } } };
};
const Pass = ({ children }: Props) => React.createElement(React.Fragment, {}, children);
const panChain = () => {
  const chain: Record<string, (...args: unknown[]) => unknown> = {};
  for (const method of ['activeOffsetY', 'failOffsetX', 'onUpdate', 'onEnd', 'onFinalize']) {
    chain[method] = () => chain;
  }
  return chain;
};

mock.module('react-native', () => ({
  View: host('view'),
  Text: host('text'),
  Platform: { OS: 'ios' },
  BackHandler: { addEventListener: () => ({ remove: none }) },
  Share: { share: async () => {} },
  StyleSheet: {
    absoluteFill: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
    create: <T,>(styles: T) => styles,
  },
  useWindowDimensions: () => windowDims,
}));
mock.module('@rn-primitives/portal', () => ({
  Portal: (props: Props) => React.createElement('portal', props, props.children),
}));
mock.module('expo-image', () => ({ Image: host('image') }));
mock.module('expo-linear-gradient', () => ({ LinearGradient: host('gradient') }));
mock.module('react-native-gesture-handler', () => ({
  Gesture: { Pan: panChain },
  GestureDetector: Pass,
  GestureHandlerRootView: host('gesture-root'),
}));
mock.module('react-native-reanimated', () => ({
  default: { View: host('animated-view') },
  Easing: {
    bezier: () => (v: number) => v,
    out: () => (v: number) => v,
    quad: (v: number) => v,
  },
  useSharedValue: <T,>(initial: T) => ({ value: initial }),
  useAnimatedStyle: (fn: () => Record<string, unknown>) => fn(),
  useReducedMotion: () => false,
  withSpring: <T,>(toValue: T, _config?: unknown, cb?: (finished: boolean) => void) => {
    cb?.(true);
    return toValue;
  },
  withTiming: <T,>(toValue: T, _config?: unknown, cb?: (finished: boolean) => void) => {
    cb?.(true);
    return toValue;
  },
}));
mock.module('react-native-worklets', () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
}));
mock.module('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module('@/contexts/AuthContext', () => ({
  useAuthContext: () => ({ user: { id: 'user-a' } }),
}));
mock.module('@kortix/sdk/react', () => ({
  useArtifact: () => ({
    data: { artifact_id: 'artifact-a', title: 'Synthetic plan', version: { view_url: url } },
    isError: !!error,
    error,
    refetch,
  }),
  useArtifactFolders: () => ({ data: [] }),
  useArtifactMutations: () => ({ pin: { mutate: none }, update: { mutate: none }, remove: { mutate: none } }),
}));
mock.module('@/components/artifacts/ArtifactActionsSheet', () => ({
  ArtifactActionsSheet: (props: Props) =>
    React.createElement('actions', { ...props, 'data-artifact-actions': true }),
}));
// Android only (`artifact-viewer-pdf.test.tsx`): these tests run as iOS.
mock.module('@/components/artifacts/ArtifactPdfView', () => ({ ArtifactPdfView: none }));
mock.module('@/components/artifacts/ArtifactWebView', () => ({
  ArtifactWebView: (props: Props) => {
    React.useEffect(() => {
      mounts++;
    }, []);
    return React.createElement('article', { ...props, 'data-artifact-page': true });
  },
}));
mock.module('@/components/kortix/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: none, dialog: null }),
}));
mock.module('@/lib/utils/fonts', () => ({
  FONT_FAMILY: { regular: 'Roobert-Regular', medium: 'Roobert-Medium', semibold: 'Roobert-SemiBold' },
}));
mock.module('@/components/kortix/header-button', () => ({
  HEADER_BUTTON_PT: 44,
  HEADER_BUTTON_SIZE: 'icon-lg',
  HEADER_ICON_SIZE: 20,
}));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: none }));
mock.module('@/components/kortix/liquid-glass', () => ({
  GlassButtons: Pass,
  useLiquidGlassAvailable: () => false,
}));
mock.module('@/components/kortix/native-menu-button', () => ({
  NATIVE_MENU_AVAILABLE: false,
  NativeMenuButton: none,
}));
mock.module('@/components/kortix/toast-provider', () => ({
  useToast: () => ({ error: none, success: none }),
}));
mock.module('@/components/ui/button', () => ({ Button: host('button') }));
mock.module('@/components/ui/icon', () => ({
  Icon: (props: Props) => React.createElement('icon', { name: (props.as as { displayName?: string })?.displayName }),
}));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
const namedIcon = (displayName: string) => Object.assign(() => null, { displayName });
mock.module('@/lib/icons', () => ({
  CaretLeftIcon: namedIcon('CaretLeftIcon'),
  DotsThreeIcon: namedIcon('DotsThreeIcon'),
  ShareNetworkIcon: namedIcon('ShareNetworkIcon'),
  XIcon: namedIcon('XIcon'),
}));
mock.module('@/lib/haptics', () => ({
  haptics: { tap: none, warning: none, success: none },
}));
mock.module('@/lib/logger', () => ({ log: { warn: none } }));
// The Android download path (#13973): `open-link` loads `expo`, which needs
// `__DEV__`, a global only the Metro bundle defines.
mock.module('@/lib/utils/open-link', () => ({ openLink: async () => {} }));
mock.module('@/lib/utils/resolve-local-url', () => ({ resolveLocalUrl: (url: string) => url }));
mock.module('@/lib/utils/tone', () => ({ useTone: () => 'light' }));
mock.module('@/lib/utils/theme', () => ({
  THEME: {
    light: { background: 'hsl(0 0% 100%)', foreground: 'hsl(0 0% 12.2%)' },
    dark: { background: 'hsl(0 0% 4.3%)', foreground: 'hsl(0 0% 100%)', primaryForeground: 'hsl(0 0% 3.5%)' },
  },
  withAlpha: (color: string, alpha: number) => `${color}/${alpha}`,
}));
const { ArtifactViewerSheet } = await import('./ArtifactViewerSheet');
let tree: ReactTestRenderer | undefined;
afterEach(async () => {
  await act(async () => tree?.unmount());
  tree = undefined;
  store.setState({
    projectId: null,
    target: null,
    userId: null,
    byUser: {},
    sourceRect: null,
    sourceRadius: 0,
    snapshotUri: null,
  });
  error = null;
  refetchCalls = 0;
  windowDims = { width: 393, height: 852 };
  finishRefetch = undefined;
  url = 'https://api.example.test/v1/artifacts/s/first/';
});
const screen = () => <ArtifactViewerSheet projectId="project-a" onNewChat={none} />;

test('foreground metadata refresh keeps the loaded page and its local state', async () => {
  mounts = 0;
  store.setState({ userId: 'user-a' });
  store.getState().setProjectId('project-a');
  store.getState().open({ projectId: 'project-a', artifactId: 'artifact-a' });
  await act(async () => {
    tree = create(screen());
  });
  const first = tree?.root.findByProps({ 'data-artifact-page': true }).props.viewUrl;
  url = 'https://api.example.test/v1/artifacts/s/rotated/';
  await act(async () => tree?.update(screen()));
  expect(tree?.root.findByProps({ 'data-artifact-page': true }).props.viewUrl).toBe(first);
  expect(mounts).toBe(1);
  // An actual expired page may request a fresh URL, without a foreground reload.
  await act(async () =>
    tree?.root.findByProps({ 'data-artifact-page': true }).props.onHttpError(403)
  );
  expect(tree?.root.findByProps({ 'data-artifact-page': true }).props.viewUrl).toBe(url);
});

test('a gone artifact never keeps showing cached content', async () => {
  store.setState({ userId: 'user-a' });
  store.getState().setProjectId('project-a');
  store.getState().open({ projectId: 'project-a', artifactId: 'artifact-a' });
  await act(async () => {
    tree = create(screen());
  });
  error = new ApiError('Gone', { status: 404 });
  await act(async () => tree?.update(screen()));
  expect(tree?.root.findAllByProps({ 'data-artifact-page': true })).toHaveLength(0);
  expect(JSON.stringify(tree?.toJSON())).toContain('artifacts.notFoundTitle');
});

test('explicit Reload waits for fresh metadata before replacing the loaded page', async () => {
  mounts = 0;
  store.setState({ userId: 'user-a' });
  store.getState().setProjectId('project-a');
  store.getState().open({ projectId: 'project-a', artifactId: 'artifact-a' });
  await act(async () => {
    tree = create(screen());
  });
  const first = tree?.root.findByProps({ 'data-artifact-page': true }).props.viewUrl;
  finishRefetch = none;
  await act(async () => {
    tree?.root.findByProps({ 'data-artifact-actions': true }).props.onReload();
  });
  expect(mounts).toBe(1);
  expect(tree?.root.findByProps({ 'data-artifact-page': true }).props.viewUrl).toBe(first);
  url = 'https://api.example.test/v1/artifacts/s/reloaded/';
  await act(async () => {
    tree?.update(screen());
    finishRefetch?.();
  });
  expect(tree?.root.findByProps({ 'data-artifact-page': true }).props.viewUrl).toBe(url);
  expect(mounts).toBe(2);
});

test('explicit Reload replaces the page even when its content URL is unchanged', async () => {
  mounts = 0;
  store.setState({ userId: 'user-a' });
  store.getState().setProjectId('project-a');
  store.getState().open({ projectId: 'project-a', artifactId: 'artifact-a' });
  await act(async () => {
    tree = create(screen());
  });
  await act(async () => {
    await tree?.root.findByProps({ 'data-artifact-actions': true }).props.onReload();
  });
  expect(mounts).toBe(2);
  expect(tree?.root.findByProps({ 'data-artifact-page': true }).props.viewUrl).toBe(url);
});

test('a forbidden Reload result hides the previously loaded content', async () => {
  store.setState({ userId: 'user-a' });
  store.getState().setProjectId('project-a');
  store.getState().open({ projectId: 'project-a', artifactId: 'artifact-a' });
  await act(async () => {
    tree = create(screen());
  });
  finishRefetch = none;
  await act(async () => {
    tree?.root.findByProps({ 'data-artifact-actions': true }).props.onReload();
  });
  error = new ApiError('Forbidden', { status: 403 });
  await act(async () => {
    tree?.update(screen());
    finishRefetch?.();
  });
  expect(tree?.root.findAllByProps({ 'data-artifact-page': true })).toHaveLength(0);
  expect(JSON.stringify(tree?.toJSON())).toContain('artifacts.notFoundTitle');
});

test('renders via root Portal on iOS (never FullWindowOverlay) with empty transform when settled', async () => {
  store.setState({ userId: 'user-a' });
  store.getState().setProjectId('project-a');
  store.getState().open({ projectId: 'project-a', artifactId: 'artifact-a' });
  await act(async () => {
    tree = create(screen());
  });
  const portals = tree?.root.findAll(
    (node) => String(node.type) === 'portal' && node.props.name === 'artifact-viewer'
  );
  expect(portals).toHaveLength(1);
  // Once settled (progress === 1, drag === 0), the viewer surface omits transforms so WKWebView stays untransformed.
  const animatedViews = tree?.root.findAll((node) => String(node.type) === 'animated-view') ?? [];
  const surface = animatedViews.find((node) => {
    const styles = Array.isArray(node.props.style) ? node.props.style : [node.props.style];
    return styles.some((s: Record<string, unknown> | null) => s && Array.isArray(s.transform));
  });
  expect(surface).toBeTruthy();
  const styles = Array.isArray(surface?.props.style) ? surface.props.style : [surface?.props.style];
  const animated = styles.find((s: Record<string, unknown> | null) => s && Array.isArray(s.transform));
  expect(animated?.transform).toEqual([]);
});

test('rapid double reload fires only one refetch and one WebView remount (M1)', async () => {
  mounts = 0;
  store.setState({ userId: 'user-a' });
  store.getState().setProjectId('project-a');
  store.getState().open({ projectId: 'project-a', artifactId: 'artifact-a' });
  await act(async () => {
    tree = create(screen());
  });
  finishRefetch = none;
  await act(async () => {
    const onReload = tree?.root.findByProps({ 'data-artifact-actions': true }).props.onReload;
    void onReload();
    void onReload();
  });
  expect(refetchCalls).toBe(1);
  await act(async () => {
    finishRefetch?.();
  });
  expect(mounts).toBe(2);
});

test('rotating orientation invalidates pre-rotation sourceRect for fold-back (F3)', async () => {
  store.setState({ userId: 'user-a' });
  store.getState().setProjectId('project-a');
  store.getState().open(
    { projectId: 'project-a', artifactId: 'artifact-a' },
    { sourceRect: { x: 16, y: 120, width: 361, height: 220 }, sourceRadius: 24 },
  );
  await act(async () => {
    tree = create(screen());
  });
  const closeIcon = () =>
    tree?.root
      .findByProps({ accessibilityLabel: 'artifacts.close' })
      .findByType('icon' as never).props.name;
  expect(closeIcon()).toBe('CaretLeftIcon');

  // Rotate from portrait to landscape: stale portrait sourceRect is dropped.
  windowDims = { width: 852, height: 393 };
  await act(async () => tree?.update(screen()));
  expect(closeIcon()).toBe('XIcon');
});

test('an artifact of another workspace shows only when it was opened for any project', async () => {
  store.setState({ userId: 'user-a' });
  store.getState().setProjectId('project-a');
  await act(async () => {
    tree = create(screen());
  });
  await act(async () => store.getState().open({ projectId: 'project-b', artifactId: 'artifact-a' }));
  expect(tree?.root.findAllByProps({ 'data-artifact-page': true })).toHaveLength(0);
  await act(async () => store.getState().open({ projectId: 'project-b', artifactId: 'artifact-a', anyProject: true }));
  expect(tree?.root.findAllByProps({ 'data-artifact-page': true })).toHaveLength(1);
});
