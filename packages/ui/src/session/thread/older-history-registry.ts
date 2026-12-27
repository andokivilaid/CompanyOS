/**
 * The session chat's own "load older history" action, by project session id.
 *
 * The side panel describes the whole session, so it reads older pages too. The pages land in
 * the store the chat renders, and only the chat can hold the reader's scroll position while
 * history grows above it. The panel therefore asks the chat to load: one loader, one request
 * in flight, one scroll anchor. A session without a mounted chat registers nothing.
 */
type LoadOlder = () => Promise<void>;

// replica-local: one entry per mounted chat in this tab.
const loaders = new Map<string, LoadOlder>();

export function registerChatOlderLoader(sessionId: string, load: LoadOlder): () => void {
  loaders.set(sessionId, load);
  return () => {
    if (loaders.get(sessionId) === load) loaders.delete(sessionId);
  };
}

export function chatOlderLoader(sessionId: string): LoadOlder | null {
  return loaders.get(sessionId) ?? null;
}
