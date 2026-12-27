import { create } from 'zustand';

/** The review item open over the workspace's page (`ReviewItemOverPage`), and the workspace that can show one. */
export const useReviewItemStore = create<{ projectId: string | null; itemId: string | null }>(() => ({ projectId: null, itemId: null }));

export const setOpenReviewItem = (itemId: string | null) => useReviewItemStore.setState({ itemId });

export function registerReviewItemHost(projectId: string): () => void {
  useReviewItemStore.setState({ projectId, itemId: null });
  return () => useReviewItemStore.setState((state) => (state.projectId === projectId ? { projectId: null, itemId: null } : state));
}

/** Open an output or an approval over the page on screen. False when that page is not its workspace's: the caller navigates. */
export function openReviewItemHere(projectId: string | null | undefined, itemId: string): boolean {
  if (!projectId || useReviewItemStore.getState().projectId !== projectId) return false;
  setOpenReviewItem(itemId);
  return true;
}
