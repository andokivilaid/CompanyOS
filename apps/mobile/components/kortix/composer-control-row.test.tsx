/**
 * Characterization of the composer's control row (the row the dedupe gave one
 * `ControlButton`): every icon control is `icon-md` + `rounded-full` with the
 * shared 4pt `hitSlop`, whatever its variant; the agent chip is the one `sm`
 * button and keeps only the `hitSlop`; the send button flips between the
 * ready and busy variants and shows the loader while sending.
 */
import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

type HostProps = React.PropsWithChildren<Record<string, unknown>>;
const host = (name: string) => ({ children, ...props }: HostProps) => React.createElement(name, props, children);
const none = () => null;

(globalThis as Record<string, unknown>).__DEV__ = true;

const buttons: Array<Record<string, unknown>> = [];
let tree: ReactTestRenderer | undefined;

mock.module('react-native', () => ({
  AccessibilityInfo: {
    isReduceTransparencyEnabled: () => Promise.resolve(false),
    addEventListener: () => ({ remove: () => {} }),
  },
  Platform: { OS: 'android', select: (o: Record<string, unknown>) => o.android ?? o.default },
  View: host('view'),
  TextInput: host('text-input'),
  StyleSheet: { create: (s: unknown) => s, flatten: (s: unknown) => s },
  useWindowDimensions: () => ({ width: 400, height: 800, fontScale: 1 }),
  Pressable: (props: Record<string, unknown>) => React.createElement('Pressable', props),
  Keyboard: { metrics: () => undefined, addListener: () => ({ remove: () => {} }), dismiss: () => {} },
}));
mock.module('expo', () => ({ requireOptionalNativeModule: () => null }));
mock.module('expo-router', () => ({
  DarkTheme: { colors: {} },
  DefaultTheme: { colors: {} },
  usePathname: () => '/',
  useRouter: () => ({ push: () => {}, back: () => {}, replace: () => {} }),
}));
mock.module('expo-router/react-navigation', () => ({
  DarkTheme: { colors: {} },
  DefaultTheme: { colors: {} },
}));
mock.module('expo-blur', () => ({ BlurView: host('blur') }));
mock.module('expo-haptics', () => ({ impactAsync: async () => {}, ImpactFeedbackStyle: { Light: 0, Medium: 1 } }));
mock.module('nativewind', () => ({ useColorScheme: () => ({ colorScheme: 'light' }) }));
const entering = { duration: () => entering, easing: () => entering, build: () => ({}) } as never;
mock.module('react-native-reanimated', () => ({
  default: { View: host('animated-view') },
  Easing: { out: (f: unknown) => f, quad: (f: unknown) => f, bezier: () => (t: number) => t },
  FadeIn: entering,
  FadeOut: entering,
  LayoutAnimationConfig: ({ children }: HostProps) => children,
  interpolate: (v: number, [a, b]: number[], [from, to]: number[]) => from + ((v - a) / (b - a)) * (to - from),
  useAnimatedStyle: (f: () => unknown) => f(),
  useSharedValue: (value: unknown) => React.useRef({ value }).current,
  useDerivedValue: (f: () => unknown) => ({ value: f() }),
  withSpring: (to: number) => to,
  withTiming: (to: number) => to,
}));
mock.module('@/lib/icons', () => ({
  ArrowUpIcon: host('icon-arrow-up'),
  ArrowsInSimpleIcon: host('icon-arrows-in'),
  ArrowsOutSimpleIcon: host('icon-arrows-out'),
  CaretDownIcon: host('icon-caret-down'),
  CheckIcon: host('icon-check'),
  MicrophoneIcon: host('icon-microphone'),
  PlusIcon: host('icon-plus'),
  TrashIcon: host('icon-trash'),
  XIcon: host('icon-x'),
}));
// The seam under test: what the row hands each `Button`.
mock.module('@/components/ui/button', () => ({
  Button: ({ children, ...props }: HostProps) => {
    buttons.push(props);
    return React.createElement('button', props, children);
  },
}));
mock.module('@/components/ui/icon', () => ({ Icon: ({ as, ...props }: HostProps & { as?: { name?: string } }) => React.createElement('icon', { icon: as?.name, ...props }) }));
mock.module('@/components/ui/text', () => ({ Text: host('text'), TextClassContext: React.Fragment }));
mock.module('@/components/kortix/pill-input', () => ({ INPUT_FONT_FAMILY: 'roobert', INPUT_FONT_SIZE: 16, PillInput: host('pill-input') }));
mock.module('@/components/kortix/kortix-loader', () => ({ KortixLoader: host('loader') }));
mock.module('@/components/kortix/dictation-waveform', () => ({ DictationWaveform: host('waveform') }));
// Skia does not load under bun; the glow is decoration over the waveform.
mock.module('@/components/kortix/dictation-glow', () => ({ DictationGlow: none }));
mock.module('@/components/kortix/StopIcon', () => ({ StopIcon: host('icon-stop') }));
mock.module('@/components/session/composer-attachment-tiles', () => ({ ComposerAttachmentTiles: none }));
let dictationPending: string[] = [];
const retried: string[] = [];
const idleDictation = () => ({
  active: false,
  state: 'idle',
  levels: [] as number[],
  pending: dictationPending,
  start: () => {},
  cancel: () => {},
  finish: () => {},
  retry: (uri: string) => retried.push(uri),
  discard: () => {},
});
mock.module('@/hooks/useDictation', () => ({ useDictation: idleDictation }));
mock.module('@/components/kortix/confirm-dialog', () => ({ useConfirmDialog: () => ({ confirm: () => {}, dialog: null }) }));

let Composer: typeof import('./composer').Composer;
beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ Composer } = await import('./composer'));
});

afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  buttons.length = 0;
  dictationPending = [];
  retried.length = 0;
});

const render = (props: Record<string, unknown>) => {
  act(() => {
    tree = create(React.createElement(Composer as never, props as never));
  });
};

describe('composer control row', () => {
  const chip = { label: 'GPT-6.1 Sol', variant: 'secondary' as const };

  test('the draft and placeholder share the conversation type in a growing multiline field', () => {
    render({ value: '', placeholder: 'Ask anything', onChangeText: () => {}, onSubmit: () => {} });
    const { props } = tree!.root.findByType('text-input' as never);
    const { fontSize, lineHeight, paddingTop, paddingBottom, height, maxHeight } = props.style;
    expect(props.placeholder).toBe('Ask anything');
    expect(props.multiline).toBe(true);
    expect(props.allowFontScaling).not.toBe(false);
    expect({ fontSize, lineHeight }).toEqual({ fontSize: 17, lineHeight: 23 });
    // An empty field rests at one line; the measured height grows up to the cap.
    expect(height).toBe(lineHeight + paddingTop + paddingBottom);
    expect(maxHeight).toBeGreaterThan(height);
  });

  test('idle row: attach, chip and send, each icon control icon-md + rounded-full + hitSlop 4', () => {
    render({ value: '', onChangeText: () => {}, onSubmit: () => {}, onAttach: () => {}, chip, onChipPress: () => {} });
    const [attach, chipBtn, send] = buttons;
    for (const [name, btn] of [['attach', attach], ['send', send]] as const) {
      expect(btn.size).toBe('icon-md');
      expect(btn.className).toBe('rounded-full');
      expect(btn.hitSlop).toBe(4);
      expect(name).toBeTruthy();
    }
    // The chip is the row's only `sm` button; it shares just the hit slop.
    expect(chipBtn.size).toBe('sm');
    expect(chipBtn.hitSlop).toBe(4);
    expect(chipBtn.className).toContain('rounded-full');
    expect((chipBtn.className as string).includes('icon-md')).toBe(false);
  });

  test('send button: ready `default`, disabled `secondary`, in-flight renders the loader and stays disabled', () => {
    render({ value: 'hi', onChangeText: () => {}, onSubmit: () => {} });
    const send = buttons.at(-1)!;
    expect(send.variant).toBe('default');
    act(() => tree?.unmount());
    buttons.length = 0;
    render({ value: '', onChangeText: () => {}, onSubmit: () => {} });
    const idleSend = buttons.at(-1)!;
    expect(idleSend.variant).toBe('secondary');
    act(() => tree?.unmount());
    buttons.length = 0;
    render({ value: 'hi', onChangeText: () => {}, onSubmit: () => {}, sending: true });
    const sending = buttons.at(-1)!;
    expect(sending.disabled).toBe(true);
    const loader = tree!.root.findAll(n => (n.type as string) === 'loader');
    expect(loader.length).toBeGreaterThan(0);
  });

  test('busy row: Stop replaces Send until there is something to send', () => {
    render({ value: '', onChangeText: () => {}, onSubmit: () => {}, busy: true, onStop: () => {} });
    const stop = buttons.find(b => b.accessibilityLabel === 'Stop');
    expect(stop).toBeTruthy();
    expect(stop!.size).toBe('icon-md');
    expect(buttons.find(b => b.accessibilityLabel === 'Send')).toBeUndefined();
    act(() => tree?.unmount());
    buttons.length = 0;
    render({ value: 'reply', onChangeText: () => {}, onSubmit: () => {}, busy: true, onStop: () => {} });
    expect(buttons.find(b => b.accessibilityLabel === 'Stop')).toBeTruthy();
    const queuedSend = buttons.find(b => b.accessibilityLabel === 'Send');
    expect(queuedSend).toBeTruthy();
    expect(queuedSend!.size).toBe('icon-md');
  });

  test('busy row without onStop (the viewer may not stop the turn): no Stop, Send stays and queues', () => {
    render({ value: '', onChangeText: () => {}, onSubmit: () => {}, busy: true });
    expect(buttons.find(b => b.accessibilityLabel === 'Stop')).toBeUndefined();
    const idleSend = buttons.find(b => b.accessibilityLabel === 'Send');
    expect(idleSend).toBeTruthy();
    expect(idleSend!.disabled).toBe(true);
    act(() => tree?.unmount());
    buttons.length = 0;
    const submitted: string[] = [];
    render({ value: 'reply', onChangeText: () => {}, onSubmit: () => submitted.push('send'), busy: true });
    expect(buttons.find(b => b.accessibilityLabel === 'Stop')).toBeUndefined();
    const send = buttons.find(b => b.accessibilityLabel === 'Send')!;
    expect(send.disabled).toBe(false);
    (send.onPress as () => void)();
    expect(submitted).toEqual(['send']);
  });

  test('dictation row: cancel and done are icon-md controls with the shared hit slop', () => {
    // Drive the dictation hook active for this test only.
    const dictation = {
      active: true,
      state: 'listening' as const,
      levels: [0.5],
      start: () => {},
      cancel: () => {},
      finish: () => {},
    };
    mock.module('@/hooks/useDictation', () => ({ useDictation: () => dictation }));
    render({ value: '', onChangeText: () => {}, onSubmit: () => {} });
    const cancel = buttons.find(b => b.accessibilityLabel === 'Cancel dictation');
    const done = buttons.find(b => b.accessibilityLabel === 'Done dictating');
    expect(cancel!.size).toBe('icon-md');
    expect(cancel!.hitSlop).toBe(4);
    expect(done!.size).toBe('icon-md');
    mock.module('@/hooks/useDictation', () => ({ useDictation: idleDictation }));
  });

  test('a kept recording shows Discard and Retry; Retry sends the oldest clip', () => {
    dictationPending = ['file:///docs/ExpoAudio/dictation-a.m4a', 'file:///docs/ExpoAudio/dictation-b.m4a'];
    render({ value: '', onChangeText: () => {}, onSubmit: () => {} });
    const discard = buttons.find((b) => b.accessibilityLabel === 'Discard recording');
    const retry = buttons.find((b) => b.accessibilityLabel === 'Transcribe recording again');
    expect(discard).toBeTruthy();
    expect(retry).toBeTruthy();
    act(() => (retry!.onPress as () => void)());
    expect(retried).toEqual(['file:///docs/ExpoAudio/dictation-a.m4a']);
  });

  test('no kept recording, no recovery row', () => {
    render({ value: '', onChangeText: () => {}, onSubmit: () => {} });
    expect(buttons.some((b) => b.accessibilityLabel === 'Transcribe recording again')).toBe(false);
  });

  test('attachControl replaces the plain + button while keeping the send button intact', () => {
    render({
      value: '',
      onChangeText: () => {},
      onSubmit: () => {},
      onAttach: () => {},
      attachControl: React.createElement('custom-attach-menu'),
    });
    expect(tree!.root.findAll((n) => (n.type as string) === 'custom-attach-menu')).toHaveLength(1);
    expect(buttons.some((b) => b.accessibilityLabel === 'Add photos or files')).toBe(false);
    expect(buttons.some((b) => b.accessibilityLabel === 'Send')).toBe(true);
  });
});

describe('pill and card', () => {
  const AttachMenu = host('attach-menu') as React.FC<Record<string, unknown>>;
  const props = {
    collapsible: true,
    value: '',
    onChangeText: () => {},
    onSubmit: () => {},
    attachControl: React.createElement(AttachMenu),
    chip: { label: 'Agent', variant: 'ghost' as const },
  };
  const field = () => tree!.root.findByType('text-input' as never);
  const menu = () => tree!.root.findByType('attach-menu' as never);
  const chipHidden = () =>
    tree!.root.findAll((n) => (n.type as string) === 'animated-view' && n.props.accessibilityElementsHidden === true).length > 0;

  test('one text field stays mounted while the pill opens and folds', () => {
    render(props);
    const before = field();
    expect(before.props.placeholder).toBe('Ask anything');
    expect(chipHidden()).toBe(true);
    act(() => before.props.onFocus());
    expect(field()).toBe(before);
    expect(chipHidden()).toBe(false);
    act(() => before.props.onBlur());
    expect(field()).toBe(before);
    expect(chipHidden()).toBe(true);
  });

  test('the attach menu knows how far the add button is from the corner of the input', () => {
    render(props);
    expect(menu().props.menuInset).toBe(4);
    act(() => field().props.onFocus());
    expect(menu().props.menuInset).toBe(8);
  });

  test('an open menu holds the card open through a blur, and lets it fold when it closes', () => {
    render(props);
    act(() => field().props.onFocus());
    act(() => menu().props.onMenuOpenChange(true));
    act(() => field().props.onBlur());
    expect(chipHidden()).toBe(false);
    act(() => menu().props.onMenuOpenChange(false));
    expect(chipHidden()).toBe(true);
  });

  test('a menu opened from the pill leaves the pill folded', () => {
    render(props);
    act(() => menu().props.onMenuOpenChange(true));
    expect(chipHidden()).toBe(true);
  });
});
