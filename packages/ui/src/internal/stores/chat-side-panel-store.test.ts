import { afterEach, describe, expect, test } from 'bun:test';

import { closeChatSidePanel, openInChatSidePanel, registerChatSidePanel, useChatSidePanelStore } from './chat-side-panel-store';
import { postedFileOwner, useFilePreviewStore } from './file-preview-store';
import { useSessionBrowserStore } from './session-browser-store';

const FILE = '/drives/agent/Files/notes.md';
const target = () => useChatSidePanelStore.getState().target;

afterEach(() => {
  useChatSidePanelStore.setState({ hosts: 0, target: null });
  useSessionBrowserStore.setState({ activeSessionId: null });
  useFilePreviewStore.getState().closePreview();
});

describe('the right panel of a chat with no session on screen', () => {
  test('a file opens in it, and the dialog stays closed', () => {
    registerChatSidePanel();
    useFilePreviewStore.getState().openPreview(FILE);
    expect(target()).toEqual({ kind: 'file', path: FILE });
    expect(useFilePreviewStore.getState().isOpen).toBe(false);
  });

  test('with no such chat mounted, a file opens in the dialog as before', () => {
    useFilePreviewStore.getState().openPreview(FILE);
    expect(target()).toBeNull();
    expect(useFilePreviewStore.getState().isOpen).toBe(true);
  });

  test('a session panel on screen wins', () => {
    registerChatSidePanel();
    useSessionBrowserStore.setState({ activeSessionId: 'session-1' });
    expect(openInChatSidePanel({ kind: 'file', path: FILE })).toBe(false);
    expect(target()).toBeNull();
  });

  test('a file on the computer of the session that posted it opens in it with that session; a Drive file has none', () => {
    const owner = { projectId: 'p1', sessionId: 's1' };
    registerChatSidePanel();
    useFilePreviewStore.getState().openPreview('/workspace/page.html', undefined, undefined, owner);
    expect(target()).toEqual({ kind: 'file', path: '/workspace/page.html', owner });
    expect(useFilePreviewStore.getState().isOpen).toBe(false);
    expect(postedFileOwner('/workspace/page.html', owner)).toEqual(owner);
    expect(postedFileOwner(FILE, owner)).toBeUndefined();
  });

  test('closing it, or leaving the chat, clears it', () => {
    const leave = registerChatSidePanel();
    openInChatSidePanel({ kind: 'artifact', url: '/workspaces/p1/artifacts/a1' });
    closeChatSidePanel();
    expect(target()).toBeNull();
    openInChatSidePanel({ kind: 'artifact', url: '/workspaces/p1/artifacts/a1' });
    leave();
    expect(target()).toBeNull();
  });
});
