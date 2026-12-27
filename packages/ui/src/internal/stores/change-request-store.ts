import { create } from 'zustand';

/** The change request open over the workspace's page (`WorkspaceChangeRequest`), and the workspace that can show one. */
export const useChangeRequestStore = create<{ projectId: string | null; crId: string | null }>(() => ({ projectId: null, crId: null }));

export const setOpenChangeRequest = (crId: string | null) => useChangeRequestStore.setState({ crId });

export function registerChangeRequestHost(projectId: string): () => void {
  useChangeRequestStore.setState({ projectId, crId: null });
  return () => useChangeRequestStore.setState((state) => (state.projectId === projectId ? { projectId: null, crId: null } : state));
}

/** Open a request over the page on screen. False when that page is not its workspace's: the caller navigates. */
export function openChangeRequestHere(projectId: string | null | undefined, crId: string): boolean {
  if (!projectId || useChangeRequestStore.getState().projectId !== projectId) return false;
  setOpenChangeRequest(crId);
  return true;
}
