import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

/**
 * Another session's .md file beside an Agent chat, mounted as the chat mounts it (`ChatSidePanel` on the store's
 * target) over the real session file source: the shared doc viewer, read-only, and its relative links open files
 * from that session's computer. Only the network is synthetic.
 */
const win = new Window({ url: 'http://localhost/' });
const saved = new Map<string, PropertyDescriptor | undefined>();
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Text', 'Document', 'DocumentFragment', 'ShadowRoot', 'Range', 'DOMRect', 'DOMParser', 'NodeFilter', 'MutationObserver', 'ResizeObserver', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'CustomEvent', 'ClipboardEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'customElements', 'IS_REACT_ACT_ENVIRONMENT']) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  const value = key === 'IS_REACT_ACT_ENVIRONMENT' ? true : Reflect.get(win, key);
  Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
}
const { MotionGlobalConfig } = await import('motion/react');
MotionGlobalConfig.skipAnimations = true;
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { configureKortix, platformConfig } = await import('@kortix/sdk');
const { TooltipProvider } = await import('../../../primitives/tooltip');
const { IntlTestProvider } = await import('../../../test-utils/intl');
const { TestUiHost } = await import('../../../test-utils/ui-host');
const { registerChatSidePanel, useChatSidePanelStore } = await import('../../../internal/stores/chat-side-panel-store');
const { ChatSidePanel } = await import('../../../workspace/bots/chat-side-panel');

const OWNER = { projectId: 'proj_test', sessionId: 'ses_work' };
const PATH = '/workspace/plans/launch.md';
const FILES: Record<string, string> = {
  'plans/launch.md': '# Launch plan\n\nSee [the notes](notes/other.md) and [the brief](/drives/team/brief.md).\n',
  'plans/notes/other.md': '# Open questions\n',
};
const previousConfig = platformConfig();
const reads: string[] = [];
configureKortix({
  backendUrl: 'https://api.example.test/v1',
  getToken: async () => 'synthetic',
  fetch: async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/sessions/ses_work/workspace-volume')) return Response.json({ error: 'no volume', code: 'no_workspace_volume' }, { status: 404 });
    if (url.pathname.endsWith('/sessions/ses_work')) return Response.json({ session_id: 'ses_work', sandbox_url: 'https://api.example.test/v1/p/work-box/8000' });
    if (url.pathname.endsWith('/p/work-box/8000/file/content')) {
      const path = (url.searchParams.get('path') ?? '').replace(/^\/?workspace\//, '');
      reads.push(path);
      return Response.json({ type: 'text', content: FILES[path] });
    }
    return Response.json({}, { status: 404 });
  },
});

function OpenedFile() {
  const target = useChatSidePanelStore((s) => s.target);
  return target ? <ChatSidePanel target={target} /> : null;
}

let root: ReturnType<typeof createRoot>;
let unregister: () => void;
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
const doc = () => document.querySelector('.ProseMirror');
const follow = async (href: string) => {
  const link = doc()?.querySelector(`a[href="${href}"]`);
  if (!link) throw new Error(`the doc has no link to ${href}`);
  await act(async () => void link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })));
  await settle();
};

beforeEach(async () => {
  reads.length = 0;
  unregister = registerChatSidePanel();
  useChatSidePanelStore.setState({ target: { kind: 'file', path: PATH, owner: OWNER } });
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <IntlTestProvider locale="en" onError={() => {}}>
          <TestUiHost params={{ id: 'proj_test' }}>
            <TooltipProvider>
              <OpenedFile />
            </TooltipProvider>
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
});
afterEach(async () => {
  await act(async () => root.unmount());
  unregister();
  document.body.innerHTML = '';
});
afterAll(async () => {
  configureKortix(previousConfig);
  await win.happyDOM.abort();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

test("another session's .md file reads in the shared doc viewer: no Viewing/Editing toggle, no Save", () => {
  expect(doc()?.querySelector('h1')?.textContent).toBe('Launch plan');
  expect(doc()?.getAttribute('contenteditable')).toBe('false');
  expect(document.querySelectorAll('[role="tab"]').length).toBe(0);
  expect([...document.querySelectorAll('button')].filter((button) => /save/i.test(`${button.title}${button.textContent}`))).toEqual([]);
});

test("a relative link opens the sibling file from the same session's computer, still read-only", async () => {
  await follow('notes/other.md');
  expect(useChatSidePanelStore.getState().target).toEqual({ kind: 'file', path: '/workspace/plans/notes/other.md', owner: OWNER });
  expect(doc()?.querySelector('h1')?.textContent).toBe('Open questions');
  expect(doc()?.getAttribute('contenteditable')).toBe('false');
  expect(reads).toEqual(['plans/launch.md', 'plans/notes/other.md']);
});

test("a link to a Drive file has no owner: the page's own folders serve it", async () => {
  await follow('/drives/team/brief.md');
  expect(useChatSidePanelStore.getState().target).toEqual({ kind: 'file', path: '/drives/team/brief.md' });
});
