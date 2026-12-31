import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create, type ReactTestInstance } from 'react-test-renderer';
import { readFileSync } from 'node:fs';

// The review sheet's verdicts (KRTX-1720): each shows only for a viewer who
// holds the leaves its route asserts, from one `useCans` probe. A built-in
// member (review.read + review.submit) used to see Merge, Request changes and
// Close on every change request, and the API refused each one.
// Real: the sheet, the SDK leaf catalog, the verdict rules and labels. Every
// other import is a stub; the sheet stub renders its body and its footer.

const source = readFileSync(`${import.meta.dir}/ReviewDetailSheet.tsx`, 'utf8');
const host = (name: string) => ({ children, ...props }: any) => React.createElement(name, props, children);
const Empty = () => null;

type Can = { allowed: boolean; reason: string | null; isLoading: boolean; isError: boolean };
const can = (allowed: boolean, isLoading = false): Can => ({ allowed, reason: null, isLoading, isError: false });
let cans: Record<string, Can> = {};
const probes: Array<{ target: unknown; actions: readonly string[] }> = [];
let sendCalls: Array<{ itemId: string; verdict: string; plan?: Record<string, unknown> }> = [];
// The verdict hook's callbacks, so a test can land or fail a verdict.
let verdictOptions: any;
let toasts: Array<{ type: string; text: string; options?: any }> = [];
let reopenCalls: string[] = [];
let invalidated = 0;
// The revision of the diff on screen (A6.9): what `useReviewedAccept` reads
// when the person decides. A test moves it inside the confirm window.
let revisionOnScreen: number | undefined;
// The Merge/dismiss confirm (`AlertDialog`): its `open` and the footer's
// two buttons, captured so a test can drive the dialog like the real one.
let alertOpen: boolean | null = null;
let alertOnOpenChange: ((open: boolean) => void) | null = null;
// iOS confirms through the native alert (`showNativeConfirm`): the requests it
// got, and whether this render is iOS.
let nativeConfirm = false;
let nativeRequests: Array<{
  title: string;
  description?: string;
  cancelLabel?: string;
  confirmLabel: string;
  destructive?: boolean;
  onConfirm: () => void;
  onCancel?: () => void;
}> = [];
let rows: string[] = [];
let rowProps: Record<string, any> = {};
let body: any;
let previewData: { is_up_to_date: boolean; can_merge: boolean; conflicts: string[] } | undefined;
// Review v2: the composer, choices and pick sheets the sheet renders, and the calls they make.
let composerProps: any;
let choicesProps: any;
let riskSheetProps: any;
let dismissSheetProps: any;
let sheetOpens: string[] = [];
let presents = 0;
let replyCalls: any[] = [];
let replyResult: () => Promise<unknown> = () => Promise.resolve({ sent: true });
let riskCalls: any[] = [];
let riskOutcome: (callbacks: any) => void = (callbacks) => callbacks?.onSuccess?.();
let revertCalls: string[] = [];
let confirmRequests: any[] = [];
let openLinkResult: () => Promise<void> = async () => {};
const pickSheet = (name: string, capture: (props: any) => void) =>
  React.forwardRef((props: any, ref: any) => {
    capture(props);
    React.useImperativeHandle(ref, () => ({ open: () => sheetOpens.push(name), close() {} }));
    return null;
  });
const idle = { data: undefined, isLoading: false, isError: false, refetch() {} };

const fakes: Record<string, Record<string, unknown>> = {
  'react-native': { View: host('View'), useWindowDimensions: () => ({ width: 400, height: 800 }) },
  nativewind: { useColorScheme: () => ({ colorScheme: 'light' }) },
  'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) },
  '@/components/kortix/native-sheet': { NATIVE_SHEET_AVAILABLE: false },
  '@/components/kortix/sheet-parts': { SheetFooter: host('Footer'), SheetScrollView: host('Scroll') },
  '@kortix/sdk/react': {
    useCans: (target: unknown, actions: readonly string[]) => {
      probes.push({ target, actions });
      return Object.fromEntries(actions.map((action) => [action, cans[action] ?? can(false, true)]));
    },
  },
  '@/components/kortix/sheet': {
    KortixBottomSheetModal: React.forwardRef((props: any, ref: any) => {
      React.useImperativeHandle(ref, () => ({
        present: () => void (presents += 1),
        // The queued verdict's dialog opens from `onDismiss` after the close.
        dismiss: () => props.onDismiss?.(),
      }));
      return React.createElement('Sheet', null, props.children, props.footerComponent?.({}));
    }),
    useSheetBackground: () => 'sheet',
    useContentSheetBottomInset: () => 0,
    // The real close-then slot: the queued-verdict dialog depends on its
    // defer/take semantics, so the mock carries it through rather than
    // stubbing it.
    useCloseThen: require('@/components/kortix/use-close-then').useCloseThen,
  },
  '@/components/kortix/settings-list': {
    SettingsGroup: host('Group'),
    SettingsRow: (props: any) => {
      rows.push(props.label);
      rowProps[props.label] = props;
      return null;
    },
  },
  '@/components/kortix/toast-provider': {
    useToast: () => ({
      info: (text: string) => toasts.push({ type: 'info', text }),
      error: (text: string) => toasts.push({ type: 'error', text }),
      success: (text: string, options?: any) => toasts.push({ type: 'success', text, options }),
    }),
  },
  '@tanstack/react-query': { useQueryClient: () => ({}) },
  '@/components/ui/badge': { Badge: host('Badge') },
  // The key stands in for the string: the catalogs have their own key test.
  // Values follow it, so a test can read the count a sentence carries.
  'react-i18next': {
    useTranslation: () => ({
      t: (key: string, values?: Record<string, unknown>) => (values ? `${key} ${JSON.stringify(values)}` : key),
    }),
  },
  '@/components/ui/button': { Button: host('Button') },
  '@/components/ui/text': { Text: host('Text') },
  '@/components/review/ReviewItemBody': {
    ReviewBody: (props: any) => {
      body = props;
      return null;
    },
  },
  '@/lib/haptics': { haptics: { tap() {}, success() {}, warning() {} } },
  '@/lib/projects/hooks': {
    useChangeRequestDiff: () => idle,
    useChangeRequestMergePreview: () => ({ ...idle, data: previewData }),
    useRevertChangeRequest: () => ({
      mutate: (crId: string, callbacks?: { onSuccess?: (result: unknown) => void }) => {
        revertCalls.push(crId);
        callbacks?.onSuccess?.({ also_reverted: [{ cr_id: 'cr-0', number: 4 }] });
      },
    }),
    useReopenChangeRequest: () => ({
      mutate: (crId: string, callbacks?: { onSuccess?: () => void }) => {
        reopenCalls.push(crId);
        callbacks?.onSuccess?.();
      },
    }),
  },
  '@/lib/review/review-detail': {
    changeRequestWebUrl: () => 'https://example.test',
    reviewDetailRows: () => [],
    splitFilePath: (path: string) => ({ name: path }),
  },
  '@/lib/review/use-review': {
    useReviewVerdict: (_projectId: string, options: any) => {
      verdictOptions = options;
      return { mutate: (args: any) => sendCalls.push(args) };
    },
    useReviewedAccept: () => (itemId: string, verdict: string) =>
      itemId.startsWith('cr:') && verdict === 'approve' ? { expectedRevision: revisionOnScreen } : undefined,
    invalidateReviewItems: () => {
      invalidated += 1;
    },
  },
  '@/components/ui/alert-dialog': {
    AlertDialog: ({ open, onOpenChange, children }: any) => {
      alertOpen = open;
      alertOnOpenChange = onOpenChange;
      return React.createElement('alert-dialog', null, children);
    },
    AlertDialogContent: host('alert-content'),
    AlertDialogHeader: host('alert-header'),
    AlertDialogTitle: host('alert-title'),
    AlertDialogDescription: host('alert-description'),
    AlertDialogFooter: host('alert-footer'),
    // `asChild` in the real one: render the Button child, wiring its press
    // to the dialog close.
    AlertDialogCancel: ({ children }: any) =>
      React.createElement('alert-cancel', null, React.cloneElement(children, { onPress: () => alertOnOpenChange?.(false) })),
  },
  '@/lib/utils/open-link': { openLink: () => openLinkResult() },
  '@/components/kortix/confirm-dialog': {
    usesNativeConfirm: () => nativeConfirm,
    showNativeConfirm: (request: (typeof nativeRequests)[number]) => nativeRequests.push(request),
    useConfirmDialog: () => ({ confirm: (request: any) => confirmRequests.push(request), dialog: null }),
  },
  '@/lib/review/use-review-v2': {
    useReplyToChangeRequest: () => ({
      mutateAsync: (args: any) => {
        replyCalls.push(args);
        return replyResult();
      },
    }),
    useSetChangeRequestRisk: () => ({
      mutate: (args: any, callbacks: any) => {
        riskCalls.push(args);
        riskOutcome(callbacks);
      },
    }),
  },
  '@/components/review/ReviewTalk': {
    ReviewChoices: (props: any) => {
      choicesProps = props;
      return null;
    },
    ReviewReplyComposer: (props: any) => {
      composerProps = props;
      return null;
    },
  },
  '@/components/review/ReviewPickSheets': {
    RiskLevelSheet: pickSheet('risk', (props) => (riskSheetProps = props)),
    DismissReasonSheet: pickSheet('dismiss', (props) => (dismissSheetProps = props)),
  },
  '@/stores/session-prompt-request-store': {
    useSessionPromptRequestStore: { getState: () => ({ requestSend() {} }) },
  },
};
const real = new Set([
  'react',
  '@kortix/sdk',
  '@/lib/review/merge-error',
  '@/lib/review/review-risk',
  '@/lib/review/review-verdict',
  '@/lib/review/review-meta',
  '@/lib/review/review-v2',
  '@/lib/review/change-request-recovery',
  '@/lib/session/connector-handoff',
]);
const stubs: Record<string, Record<string, unknown>> = {};
for (const [, names, name] of source.matchAll(/import\s+(?:type\s+)?(?:\w+\s*,\s*)?\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/gs)) {
  if (real.has(name)) continue;
  const values = (stubs[name] ??= { ...fakes[name] });
  for (const item of names.split(',')) {
    const key = item.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0];
    if (key && !(key in values)) values[key] = Empty;
  }
}
for (const [name, values] of Object.entries(stubs)) mock.module(name, () => values);

let ReviewDetailSheet: typeof import('./ReviewDetailSheet').ReviewDetailSheet;
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  ReviewDetailSheet = (await import('./ReviewDetailSheet')).ReviewDetailSheet;
});

const base = {
  title: 'Refresh the pricing page',
  summary: '',
  risk: 'low',
  status: 'needs_you',
  source: 'agent',
  agent: 'kortix',
  createdAt: '2026-10-13T08:00:00.000Z',
  sessionId: null,
};
// Rated (riskReasons present): a change with no reasons and no override reads as not rated yet.
const CHANGE = { ...base, id: 'cr:42', kind: 'change', detail: { crId: '42', number: 7, riskReasons: [] } };
const OUTPUT = { ...base, id: 'rv-1', kind: 'output', detail: {} };
const DECISION = { ...base, id: 'rv-2', kind: 'decision', detail: { options: [] } };
const APPROVAL = { ...base, id: 'call:exec-1', kind: 'approval', detail: { actions: [] } };

let tree: any;
let sheetRef: any;
function renderAs(item: unknown, next: Record<string, Can>, requireLiveApproval = false) {
  cans = next;
  rows = [];
  rowProps = {};
  body = undefined;
  sendCalls = [];
  toasts = [];
  reopenCalls = [];
  invalidated = 0;
  alertOpen = null;
  alertOnOpenChange = null;
  composerProps = undefined;
  choicesProps = undefined;
  riskSheetProps = undefined;
  dismissSheetProps = undefined;
  sheetOpens = [];
  presents = 0;
  replyCalls = [];
  replyResult = () => Promise.resolve({ sent: true });
  riskCalls = [];
  riskOutcome = (callbacks) => callbacks?.onSuccess?.();
  revertCalls = [];
  confirmRequests = [];
  openLinkResult = async () => {};
  sheetRef = React.createRef();
  act(() => {
    tree = create(<ReviewDetailSheet ref={sheetRef} projectId="proj-1" item={item as never} requireLiveApproval={requireLiveApproval} />);
  });
}
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  nativeConfirm = false;
  nativeRequests = [];
  probes.length = 0;
  previewData = undefined;
  revisionOnScreen = undefined;
});

/** The pinned footer's verdict labels, left to right in source order. */
const footer = (): string[] =>
  tree.root
    .findAllByType('Footer')
    // Left to right; the round ✕ (Dismiss) has no text, only its accessible name.
    .flatMap((f: any) =>
      f
        .findAll((node: any) => node.type === 'Text' || (node.props?.accessibilityLabel && node.props?.onPress))
        .map((node: any) => String(node.type === 'Text' ? node.props.children : node.props.accessibilityLabel)),
    )
    // The button and its host node both carry the label: count it once.
    .filter((label: string, index: number, all: string[]) => label !== all[index - 1]);

const allow = (...leaves: string[]) => Object.fromEntries(leaves.map((leaf) => [leaf, can(true)]));
const MANAGER = allow('project.write', 'project.gitops.push', 'project.gitops.merge', 'project.review.act');
const MEMBER = {
  'project.write': can(false),
  'project.gitops.push': can(false),
  'project.gitops.merge': can(false),
  'project.review.act': can(false),
};

describe('review sheet verdicts', () => {
  test('one probe of the review leaves on this project', () => {
    renderAs(CHANGE, MANAGER);
    expect(probes.at(-1)).toEqual({
      target: { projectId: 'proj-1' },
      actions: ['project.write', 'project.gitops.push', 'project.gitops.merge', 'project.review.act'],
    });
  });

  test('a manager gets Merge, Request changes and Dismiss on a change request', () => {
    renderAs(CHANGE, MANAGER);
    expect(footer()).toEqual(['Request changes', 'Merge']);
    expect(rows).toContain('Dismiss');
  });

  test('verdict labels can wrap and the overlaid footer reserves its measured height', () => {
    renderAs(CHANGE, MANAGER);
    const actions = tree.root.findByType('Footer');
    const request = actions.findAllByType('Text').find((node: any) => node.props.children === 'Request changes');
    expect(request?.props.numberOfLines).toBeUndefined();
    const footerRow = actions.findAllByType('View').find((node: any) => node.props.onLayout);
    act(() => footerRow.props.onLayout({ nativeEvent: { layout: { height: 108 } } }));
    expect(tree.root.findByType('Scroll').props.contentContainerStyle.paddingBottom).toBe(108);
  });

  test('a built-in member gets no Merge, no Request changes and no Dismiss', () => {
    renderAs(CHANGE, MEMBER);
    expect(footer()).toEqual([]);
    expect(rows).not.toContain('Dismiss');
  });

  test('a custom role with review.act but without gitops.merge sends back and dismisses, and does not merge', () => {
    renderAs(CHANGE, allow('project.write', 'project.review.act'));
    expect(footer()).toEqual(['Request changes']);
    expect(rows).toContain('Dismiss');
  });

  test('while the probe is unresolved, no verdict shows (fail closed)', () => {
    renderAs(CHANGE, {});
    expect(footer()).toEqual([]);
    expect(rows).not.toContain('Dismiss');
  });

  test('a native output: a manager gets its three verdicts, a member none', () => {
    renderAs(OUTPUT, MANAGER);
    expect(footer()).toEqual(['Dismiss', 'Request changes', 'Approve']);
    act(() => tree.unmount());
    renderAs(OUTPUT, MEMBER);
    expect(footer()).toEqual([]);
  });

  test("a decision's options answer only for a viewer who may act", () => {
    renderAs(DECISION, MANAGER);
    expect(body.actionable).toBe(true);
    act(() => tree.unmount());
    renderAs(DECISION, MEMBER);
    expect(body.actionable).toBe(false);
  });

  test('a connector approval shows Approve and Deny to the viewer the API lets decide it, whatever leaves they hold', () => {
    renderAs(APPROVAL, MEMBER);
    expect(footer()).toEqual(['Deny', 'Approve']);
  });

  // The API sends a call's arguments only to a project manager or the person
  // who launched the session, and refuses anyone else's decision.
  test('a connector approval the API withholds from this viewer shows no Approve and no Deny', () => {
    const withheld = { ...APPROVAL, detail: { actions: [{ id: 'exec-1', previewAuthorized: false }] } };
    renderAs(withheld, MANAGER);
    expect(footer()).toEqual([]);
  });

  // KRTX-1724: the API lists a call as `waiting` for a viewer it would refuse
  // (only a project manager or the session's launcher decides). The sheet
  // says who decides instead of offering a decision.
  test('a connector approval waiting on someone else says who decides, with no Approve or Deny', () => {
    const waiting = {
      ...APPROVAL,
      status: 'waiting',
      detail: { actions: [{ id: 'exec-1', previewAuthorized: false, canResolve: false }] },
    };
    renderAs(waiting, MANAGER);
    expect(footer()).toEqual([]);
    const texts = tree.root.findAllByType('Text').map((t: any) => String(t.props.children));
    expect(texts).toContain('approvals.waitingWho');
  });

  test('a call in a session started with an API token names managers only', () => {
    const waiting = {
      ...APPROVAL,
      status: 'waiting',
      detail: { actions: [{ id: 'exec-1', canResolve: false, resolvers: 'managers' }] },
    };
    renderAs(waiting, MEMBER);
    expect(footer()).toEqual([]);
    const texts = tree.root.findAllByType('Text').map((t: any) => String(t.props.children));
    expect(texts).toContain('approvals.waitingManagers');
    expect(texts).not.toContain('approvals.waitingWho');
  });

  test('an older API (needs_you, canResolve false) waits too; a resolver sees no waiting line', () => {
    const older = { ...APPROVAL, detail: { actions: [{ id: 'exec-1', canResolve: false }] } };
    renderAs(older, MANAGER);
    expect(footer()).toEqual([]);
    let texts = tree.root.findAllByType('Text').map((t: any) => String(t.props.children));
    expect(texts).toContain('approvals.waitingWho');
    act(() => tree.unmount());
    renderAs({ ...APPROVAL, detail: { actions: [{ id: 'exec-1', canResolve: true }] } }, MEMBER);
    expect(footer()).toEqual(['Deny', 'Approve']);
    texts = tree.root.findAllByType('Text').map((t: any) => String(t.props.children));
    expect(texts).not.toContain('approvals.waitingWho');
  });

  test('Resolve conflicts takes Merge’s place, so a reviewer who may not merge does not get it', () => {
    // A change whose merge preview reports conflicts.
    previewData = { is_up_to_date: false, can_merge: false, conflicts: ['README.md'] };
    renderAs(CHANGE, allow('project.write', 'project.review.act'));
    expect(footer()).toEqual(['Request changes']);
    act(() => tree.unmount());
    renderAs(CHANGE, MANAGER);
    expect(footer()).toEqual(['Request changes', 'Resolve conflicts']);
  });

  // The destructive verdicts confirm (KRTX-1720): the tap only queues and
  // closes the sheet; the request goes out from the dialog's confirm.
  const pressVerdict = (label: string) => {
    const button = tree.root
      .findAllByType('Button')
      .find((b: any) => b.findAllByType('Text').some((t: any) => String(t.props.children) === label));
    expect(button).toBeDefined();
    act(() => button.props.onPress());
  };

  const HIGH = {
    ...CHANGE,
    risk: 'high',
    detail: { ...CHANGE.detail, riskReasons: [{ code: 'runs_code', count: 3, paths: [] }], blocked: null },
  };

  const reviewableApproval = {
    ...APPROVAL, detail: { actions: [{ id: 'exec-1', canResolve: true, argsPreview: [{ key: 'name', value: 'Harmless fixture' }] }] },
  };
  const pressConfirm = (label: string) => {
    const dialog = tree.root.findByType('alert-dialog');
    const confirm = dialog.findAllByType('Button').find((b: ReactTestInstance) =>
      b.findAll((t) => String(t.type) === 'Text').some((t) => String(t.props.children) === label));
    act(() => confirm.props.onPress());
  };

  for (const [label, verdict] of [['Approve', 'approve'], ['Deny', 'reject']]) {
    test(`a session connector approval sends no ${label} until explicitly confirmed`, () => {
      renderAs(reviewableApproval, MANAGER, true);
      act(() => sheetRef.current.open());
      pressVerdict(label);
      expect(sendCalls).toEqual([]);
      expect(alertOpen).toBe(true);
      pressConfirm(label);
      expect(sendCalls).toHaveLength(1);
      expect(sendCalls[0]).toMatchObject({ itemId: 'call:exec-1', verdict, kind: 'approval' });
    });
  }

  test('a session connector approval with no reviewable preview offers only Deny', () => {
    renderAs({ ...APPROVAL, detail: { actions: [{ id: 'exec-1', canResolve: true, argsPreview: [] }] } }, MANAGER, true);
    expect(footer()).toEqual(['Deny']);
  });

  test('does not send if the live approval disappears while confirmation is open', () => {
    renderAs(reviewableApproval, MANAGER, true);
    act(() => sheetRef.current.open());
    pressVerdict('Approve');
    expect(alertOpen).toBe(true);
    act(() => tree.update(<ReviewDetailSheet ref={sheetRef} projectId="proj-1" item={null} requireLiveApproval />));
    pressConfirm('Approve');
    expect(sendCalls).toEqual([]);
  });

  test('a rapid repeated confirm sends one approval', () => {
    renderAs(reviewableApproval, MANAGER, true);
    act(() => sheetRef.current.open());
    pressVerdict('Approve');
    const confirm = tree.root.findByType('alert-dialog').findAllByType('Button').find((b: ReactTestInstance) =>
      b.findAll((t) => String(t.type) === 'Text').some((t) => t.props.children === 'Approve'));
    act(() => { confirm.props.onPress(); confirm.props.onPress(); });
    expect(sendCalls).toHaveLength(1);
  });

  test('Merge on a low-risk change goes at once, with no confirm', () => {
    renderAs(CHANGE, MANAGER);
    act(() => sheetRef.current.open());
    pressVerdict('Merge');
    expect(alertOpen).toBe(false);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]).toMatchObject({ itemId: 'cr:42', verdict: 'approve', plan: { call: 'merge', changeRequestId: '42' } });
  });

  test('Merge on a medium-risk change goes at once, with no confirm', () => {
    renderAs({ ...HIGH, risk: 'medium' }, MANAGER);
    act(() => sheetRef.current.open());
    pressVerdict('Merge');
    expect(alertOpen).toBe(false);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]).toMatchObject({ itemId: 'cr:42', verdict: 'approve' });
  });

  test('Merge on a high-risk change confirms with its number and first reason before the request goes out', () => {
    renderAs(HIGH, MANAGER);
    act(() => sheetRef.current.open()); // the parent presents the sheet
    pressVerdict('Merge');
    // The sheet closed with the verdict queued: no request yet, the dialog up.
    expect(sendCalls).toEqual([]);
    expect(alertOpen).toBe(true);
    const dialog = tree.root.findByType('alert-dialog');
    expect(String(dialog.findByType('alert-title').props.children)).toBe('review.v2.mergeConfirm.title {"number":7}');
    expect(String(dialog.findByType('alert-description').props.children)).toBe(
      'review.v2.mergeConfirm.high {"reason":"review.risk.reason.runs_code {\\"count\\":3}"}',
    );
    const confirm = dialog.findAllByType('Button').find((b: any) =>
      b.findAllByType('Text').some((t: any) => String(t.props.children) === 'review.v2.mergeConfirm.merge'));
    act(() => confirm.props.onPress());
    expect(sendCalls.length).toBe(1);
    expect(sendCalls[0]).toMatchObject({ itemId: 'cr:42', verdict: 'approve', kind: 'change', number: 7 });
  });

  test('Merge on a change not rated yet says so in the confirm', () => {
    renderAs({ ...CHANGE, risk: 'medium', detail: { crId: '42', number: 7 } }, MANAGER);
    act(() => sheetRef.current.open());
    pressVerdict('Merge');
    expect(alertOpen).toBe(true);
    const dialog = tree.root.findByType('alert-dialog');
    expect(String(dialog.findByType('alert-description').props.children)).toBe('review.v2.mergeConfirm.notRated');
  });

  test("the deck's right swipe opens the same Merge confirm without the sheet; Cancel leaves the sheet closed", () => {
    revisionOnScreen = 4;
    renderAs(HIGH, MANAGER);
    act(() => sheetRef.current.confirmMerge(HIGH));
    expect(sendCalls).toEqual([]);
    expect(alertOpen).toBe(true);
    const dialog = tree.root.findByType('alert-dialog');
    expect(String(dialog.findByType('alert-title').props.children)).toBe('review.v2.mergeConfirm.title {"number":7}');
    const cancel = tree.root.findByType('alert-cancel').findAllByType('Button')[0];
    act(() => cancel.props.onPress());
    expect(sendCalls).toEqual([]);
    expect(alertOpen).toBe(false);
    expect(presents).toBe(0);
    act(() => sheetRef.current.confirmMerge(HIGH));
    const confirm = tree.root.findByType('alert-dialog').findAllByType('Button').find((b: any) =>
      b.findAllByType('Text').some((t: any) => String(t.props.children) === 'review.v2.mergeConfirm.merge'));
    act(() => confirm.props.onPress());
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]).toMatchObject({ itemId: 'cr:42', verdict: 'approve', kind: 'change', number: 7 });
    // The swipe captured the revision the card showed: a held change needs it.
    expect(JSON.stringify(sendCalls[0])).toContain('"expectedRevision":4');
  });

  test('canceling the Merge confirm sends nothing and closes the dialog', () => {
    renderAs(HIGH, MANAGER);
    act(() => sheetRef.current.open());
    pressVerdict('Merge');
    expect(alertOpen).toBe(true);
    const cancel = tree.root.findByType('alert-cancel').findAllByType('Button')[0];
    act(() => cancel.props.onPress());
    expect(sendCalls).toEqual([]);
    expect(alertOpen).toBe(false);
  });

  test('Dismiss is not red: it asks why in its sheet, then closes with the reason and note, no confirm', () => {
    renderAs(CHANGE, MANAGER);
    act(() => sheetRef.current.open());
    expect(rowProps.Dismiss.destructive).toBeFalsy();
    act(() => rowProps.Dismiss.onPress());
    expect(sheetOpens).toEqual(['dismiss']);
    expect(sendCalls).toEqual([]);
    act(() => dismissSheetProps.onDismissChange({ reason: 'duplicate', note: 'Synthetic note' }));
    expect(alertOpen).toBe(false);
    expect(sendCalls.length).toBe(1);
    expect(sendCalls[0]).toMatchObject({
      itemId: 'cr:42',
      verdict: 'dismiss',
      plan: { call: 'close', changeRequestId: '42', input: { reason: 'duplicate', note: 'Synthetic note' } },
    });
  });

  test('Dismiss with no reason closes with no input', () => {
    renderAs(CHANGE, MANAGER);
    act(() => sheetRef.current.open());
    act(() => rowProps.Dismiss.onPress());
    act(() => dismissSheetProps.onDismissChange(undefined));
    expect((sendCalls[0] as { plan?: unknown }).plan).toEqual({ call: 'close', changeRequestId: '42' });
  });

  test("a dismissed change's toast carries Undo, which reopens it and refreshes the review list", () => {
    renderAs(CHANGE, MANAGER);
    act(() =>
      verdictOptions.onSuccess({
        itemId: 'cr:42',
        verdict: 'dismiss',
        plan: { call: 'close', changeRequestId: '42' },
        kind: 'change',
        number: 7,
      }),
    );
    expect(toasts).toHaveLength(1);
    expect(toasts[0].text).toBe('review.dismissed {"number":7}');
    const action = toasts[0].options.action;
    expect(action).toMatchObject({ label: 'review.undo', kind: 'undo' });
    act(() => action.onPress());
    expect(reopenCalls).toEqual(['42']);
    expect(invalidated).toBe(1);
  });

  test("a merge toast offers Undo merge: it asks once, reverts through dev's revert route and names what it also undid", () => {
    renderAs(CHANGE, MANAGER);
    act(() =>
      verdictOptions.onSuccess({
        itemId: 'cr:42',
        verdict: 'approve',
        plan: { call: 'merge', changeRequestId: '42' },
        kind: 'change',
        number: 7,
      }),
    );
    expect(toasts[0].text).toBe('Change request #7 merged');
    const action = toasts[0].options.action;
    expect(action).toMatchObject({ label: 'review.v2.undoMerge.action', kind: 'undo' });
    act(() => action.onPress());
    expect(confirmRequests).toHaveLength(1);
    expect(confirmRequests[0].title).toBe('review.v2.undoMerge.confirmTitle {"number":7}');
    expect(revertCalls).toEqual([]);
    act(() => confirmRequests[0].onConfirm());
    expect(revertCalls).toEqual(['42']);
    expect(toasts[1]).toEqual({
      type: 'success',
      text: 'review.v2.undoMerge.undone {"number":7}',
      options: { description: 'review.v2.undoMerge.alsoReverted {"numbers":"#4"}' },
    });
  });

  test('a refused merge toasts the sentence for its code, not the server message', () => {
    renderAs(CHANGE, MANAGER);
    const merge = { itemId: 'cr:42', verdict: 'approve', plan: { call: 'merge', changeRequestId: '42' }, kind: 'change' };
    act(() =>
      verdictOptions.onError(
        { message: 'raw server text', status: 409, code: 'MERGE_CONFLICT', details: { conflicts: ['a.md', 'b.md'] } },
        merge,
      ),
    );
    act(() => verdictOptions.onError({ message: 'Forbidden', status: 403, code: '403' }, merge));
    expect(toasts.map((toast) => toast.text)).toEqual([
      'review.mergeError.conflict {"count":2}',
      'review.mergeError.forbidden',
    ]);
  });

  test("a change shows its risk badge and the reason it is not low risk", () => {
    const risky = {
      ...CHANGE,
      risk: 'medium',
      detail: { ...CHANGE.detail, riskReasons: [{ code: 'runs_code', count: 3, paths: [] }], blocked: null },
    };
    renderAs(risky, MANAGER);
    const texts = tree.root.findAllByType('Text').map((t: any) => String(t.props.children));
    expect(texts).toContain('review.risk.level.medium');
    expect(texts).toContain('review.risk.reason.runs_code {"count":3}');
  });

  test('a low-risk change shows its badge and no reason', () => {
    renderAs({ ...CHANGE, risk: 'low', detail: { ...CHANGE.detail, riskReasons: [], blocked: null } }, MANAGER);
    const texts = tree.root.findAllByType('Text').map((t: any) => String(t.props.children));
    expect(texts).toContain('review.risk.level.low');
    expect(texts.some((text: string) => text.startsWith('review.risk.reason'))).toBe(false);
  });
  test('iOS: Merge on a high-risk change confirms in the native alert, with its number and reason', () => {
    nativeConfirm = true;
    renderAs(HIGH, MANAGER);
    act(() => sheetRef.current.open());
    pressVerdict('Merge');
    expect(sendCalls).toEqual([]);
    expect(nativeRequests).toHaveLength(1);
    expect(nativeRequests[0]).toMatchObject({
      title: 'review.v2.mergeConfirm.title {"number":7}',
      description: 'review.v2.mergeConfirm.high {"reason":"review.risk.reason.runs_code {\\"count\\":3}"}',
      confirmLabel: 'review.v2.mergeConfirm.merge',
      cancelLabel: 'review.v2.mergeConfirm.cancel',
      // Merge is the approve verdict: the default style, as on Android.
      destructive: false,
    });
    expect(tree.root.findAllByType('alert-dialog')).toHaveLength(0);
    act(() => nativeRequests[0].onConfirm());
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]).toMatchObject({ itemId: 'cr:42', verdict: 'approve', kind: 'change', number: 7 });
  });

  test('iOS: a low-risk Merge goes at once, with no native alert', () => {
    nativeConfirm = true;
    renderAs(CHANGE, MANAGER);
    act(() => sheetRef.current.open());
    pressVerdict('Merge');
    expect(nativeRequests).toHaveLength(0);
    expect(sendCalls).toHaveLength(1);
  });

  // Drive-style Access Plan A6.9: the Merge tap captures the revision of the
  // diff on screen; the confirm sends that one, whatever is read meanwhile.
  test('a re-read inside the Merge confirm window does not change the revision sent', () => {
    revisionOnScreen = 2;
    renderAs(HIGH, MANAGER);
    act(() => sheetRef.current.open());
    pressVerdict('Merge');
    // The sheet closed; the diff is read again while the dialog is up.
    revisionOnScreen = 3;
    const dialog = tree.root.findByType('alert-dialog');
    const confirm = dialog.findAllByType('Button').find((b: any) =>
      b.findAllByType('Text').some((t: any) => String(t.props.children) === 'review.v2.mergeConfirm.merge'));
    act(() => confirm.props.onPress());
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0].plan).toEqual({ call: 'merge', changeRequestId: '42', expectedRevision: 2 });
  });

  test('iOS: a re-read inside the native confirm does not change the revision sent', () => {
    nativeConfirm = true;
    revisionOnScreen = 2;
    renderAs(HIGH, MANAGER);
    act(() => sheetRef.current.open());
    pressVerdict('Merge');
    revisionOnScreen = 3;
    act(() => nativeRequests[0].onConfirm());
    expect(sendCalls[0].plan).toEqual({ call: 'merge', changeRequestId: '42', expectedRevision: 2 });
  });

  test('a low-risk Merge names the revision on screen at the tap', () => {
    revisionOnScreen = 5;
    renderAs(CHANGE, MANAGER);
    act(() => sheetRef.current.open());
    pressVerdict('Merge');
    expect(sendCalls[0].plan).toEqual({ call: 'merge', changeRequestId: '42', expectedRevision: 5 });
  });

  test('a git change request (no revision on screen) merges with no revision key', () => {
    renderAs(CHANGE, MANAGER);
    act(() => sheetRef.current.open());
    pressVerdict('Merge');
    expect(sendCalls[0].plan).toEqual({ call: 'merge', changeRequestId: '42' });
  });

  test('iOS: Cancel in the native alert sends nothing', () => {
    nativeConfirm = true;
    renderAs(HIGH, MANAGER);
    act(() => sheetRef.current.open());
    pressVerdict('Merge');
    act(() => nativeRequests[0].onCancel?.());
    expect(sendCalls).toEqual([]);
    expect(nativeRequests).toHaveLength(1);
  });
});

describe('Review v2 in the sheet', () => {
  const OPTIONS = [
    { label: 'Merge it', recommended: true },
    { label: 'Add a Gantt sheet', recommended: false },
  ];
  const TALK = {
    ...CHANGE,
    risk: 'medium',
    sessionId: 'sess-1',
    detail: { ...CHANGE.detail, options: OPTIONS, riskReasons: [], blocked: null },
  };
  const flush = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

  test('with a session, the composer replaces the footer Request changes pill; without one, no composer', () => {
    renderAs(TALK, MANAGER);
    expect(footer()).toEqual(['Merge']);
    expect(composerProps.canAskChanges).toBe(true);
    act(() => tree.unmount());
    renderAs(CHANGE, MANAGER);
    expect(composerProps).toBeUndefined();
    expect(footer()).toEqual(['Request changes', 'Merge']);
  });

  test('a reply shows Sent at once and goes to the change with its mode and text', async () => {
    renderAs(TALK, MANAGER);
    let sending: Promise<unknown> | undefined;
    act(() => {
      sending = composerProps.onSend('ask', 'Which sheet holds the milestones?');
    });
    expect(composerProps.sent).toBe(true);
    await act(async () => {
      await sending;
    });
    expect(replyCalls).toHaveLength(1);
    expect(replyCalls[0]).toMatchObject({ crId: '42', input: { mode: 'ask', text: 'Which sheet holds the milestones?' } });
    expect(String(replyCalls[0].input.client_message_id)).toStartWith('review-');
  });

  test('a refused reply rolls the Sent line back; CR_NO_SESSION hides the composer', async () => {
    renderAs(TALK, MANAGER);
    replyResult = () => Promise.reject(Object.assign(new Error('no session'), { status: 409, code: 'CR_NO_SESSION' }));
    let failed = false;
    await act(async () => {
      await composerProps.onSend('changes', 'Split the PDF').catch(() => {
        failed = true;
      });
    });
    expect(failed).toBe(true);
    expect(toasts.at(-1)).toEqual({ type: 'info', text: 'review.v2.composer.noSession' });
    // No session: the composer is gone and the footer's Request changes is back.
    expect(footer()).toEqual(['Request changes', 'Merge']);
  });

  test('a failed reply takes the Sent line back and says so', async () => {
    renderAs(TALK, MANAGER);
    replyResult = () => Promise.reject(Object.assign(new Error('down'), { status: 503 }));
    await act(async () => {
      await composerProps.onSend('ask', 'Is this final?').catch(() => undefined);
    });
    expect(composerProps.sent).toBe(false);
    expect(toasts.at(-1)).toEqual({ type: 'error', text: 'review.v2.composer.failed' });
  });

  test('choices: a label asks for changes with its text; "Merge it" on medium risk merges at once', async () => {
    renderAs(TALK, MANAGER);
    act(() => sheetRef.current.open());
    expect(choicesProps.choices).toEqual(OPTIONS);
    act(() => {
      void choicesProps.onChoose(1);
    });
    await flush();
    expect(replyCalls[0]).toMatchObject({ crId: '42', input: { mode: 'changes', text: 'Add a Gantt sheet' } });
    act(() => choicesProps.onChoose(0));
    expect(alertOpen).toBe(false);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]).toMatchObject({ itemId: 'cr:42', verdict: 'approve' });
  });

  test('a lower level the server has not accepted yet does not skip the high-risk confirm', () => {
    renderAs({ ...TALK, risk: 'high' }, MANAGER);
    act(() => sheetRef.current.open());
    riskOutcome = () => undefined;
    act(() => riskSheetProps.onPick('medium'));
    act(() => choicesProps.onChoose(0));
    expect(sendCalls).toEqual([]);
    expect(alertOpen).toBe(true);
  });

  test('the risk chip opens the risk sheet; a pick shows at once and a refusal puts the old level back', () => {
    renderAs(TALK, MANAGER);
    const chip = () => tree.root.findAll((node: any) => node.props?.testID === 'risk-chip')[0];
    const chipText = () => chip().findAllByType('Text').map((t: any) => String(t.props.children));
    expect(chipText()).toContain('review.risk.level.medium');
    act(() => chip().props.onPress());
    expect(sheetOpens).toEqual(['risk']);
    expect(riskSheetProps.level).toBe('medium');
    let refuse: any;
    riskOutcome = (callbacks) => {
      refuse = callbacks;
    };
    act(() => riskSheetProps.onPick('low'));
    expect(riskCalls).toEqual([{ crId: '42', input: { level: 'low' } }]);
    expect(chipText()).toContain('review.risk.level.low');
    act(() =>
      refuse.onError(Object.assign(new Error('refused'), { status: 409, code: 'CR_RISK_OVERRIDE_REFUSED', details: { reason: 'not_content' } })),
    );
    expect(chipText()).toContain('review.risk.level.medium');
    expect(toasts.at(-1)).toEqual({ type: 'info', text: 'review.v2.riskRefused.notContent' });
  });

  test('a viewer who may not merge gets the risk as a badge, not a menu', () => {
    renderAs(TALK, allow('project.write', 'project.review.act'));
    expect(tree.root.findAll((node: any) => node.props?.testID === 'risk-chip')).toHaveLength(0);
  });

  test('Open on web failure shows an error toast', async () => {
    renderAs(TALK, MANAGER);
    openLinkResult = async () => {
      throw new Error('browser unavailable');
    };
    await act(async () => {
      rowProps['Open on web']?.onPress?.();
      await Promise.resolve();
    });
    expect(toasts.at(-1)).toEqual({ type: 'error', text: 'Could not open the link' });
  });
});
