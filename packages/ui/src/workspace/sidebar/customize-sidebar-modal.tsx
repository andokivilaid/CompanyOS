'use client';

import { Button } from '../../primitives/button';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../../primitives/modal';
import {
  useUiUpdateViewerMetadata,
  useUiViewer,
  type UpdateUiViewerMetadata,
} from '../../providers/ui-provider';
import { useTranslations } from '../../i18n';
import {
  SIDEBAR_NAV_METADATA_KEY,
  resolveSidebarNav,
  sidebarNavKey,
  useSidebarNavStore,
  type SidebarNavEntry,
} from '../../internal/stores/sidebar-nav-store';
import { lazy, Suspense, useCallback, useEffect, useRef } from 'react';

// `Reorder` from `motion/react` pulls the eager `domMax` engine; defer it
// until the user actually opens the Customize Sidebar modal.
const NavRowGroups = lazy(() =>
  import('./customize-sidebar-modal-body').then((mod) => ({ default: mod.NavRowGroups })),
);

/**
 * "Customize sidebar": the nav rows in two groups, "Sidebar" and "More". Where a row sits is the setting: drag it across the line to
 * move it under More, drag it back to show it. Changes apply as they are
 * made; there is no save step. Opened from the sidebar's More menu and
 * the command palette through `openCustomizeSidebar()`.
 */
export function CustomizeSidebarModal({ projectId }: { projectId: string }) {
  const t = useTranslations('sidebar');
  const open = useSidebarNavStore((s) => s.customizeOpen);
  const setOpen = useSidebarNavStore((s) => s.setCustomizeOpen);
  const reset = useSidebarNavStore((s) => s.reset);
  const onOpenChange = useSidebarNavAccountSync(open, setOpen);

  if (!open) return null;

  return (
    <Modal open={open} onOpenChange={onOpenChange}>
      <ModalContent className="lg:max-w-md">
        <ModalHeader>
          <ModalTitle>{t('customizeSidebar')}</ModalTitle>
          <ModalDescription>{t('customizeSidebarDescription')}</ModalDescription>
        </ModalHeader>
        <ModalBody>
          <Suspense fallback={null}>
            <NavRowGroups projectId={projectId} />
          </Suspense>
        </ModalBody>
        <ModalFooter>
          <Button variant="ghost" onClick={reset}>
            {t('resetSidebar')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}

function saveSidebarNav(save: UpdateUiViewerMetadata | undefined, items: SidebarNavEntry[]) {
  save?.({ [SIDEBAR_NAV_METADATA_KEY]: items }).catch((error) => {
    console.warn('[sidebar] Could not save the sidebar layout to the account:', error);
  });
}

/**
 * Keeps the layout on the account, so it survives sign-out (which sweeps
 * localStorage) and follows the person to the desktop app. The account copy
 * is applied when the user loads; an edit is saved once, when the modal
 * closes. Only an explicit close writes: the sign-out sweep also resets the
 * store, and a store subscription would save that reset over the layout.
 */
function useSidebarNavAccountSync(open: boolean, setOpen: (open: boolean) => void) {
  const user = useUiViewer();
  const save = useUiUpdateViewerMetadata();
  const userId = user?.id;
  const remote: unknown = user?.metadata?.[SIDEBAR_NAV_METADATA_KEY];
  const remoteKey = JSON.stringify(remote ?? null);
  const openedWith = useRef<string | null>(null);

  useEffect(() => {
    // An open modal holds edits the account does not have yet.
    if (!userId || useSidebarNavStore.getState().customizeOpen) return;
    const { items, push } = resolveSidebarNav(
      JSON.parse(remoteKey),
      useSidebarNavStore.getState().items,
    );
    useSidebarNavStore.getState().setItems(items);
    if (push) saveSidebarNav(save, items);
  }, [userId, remoteKey, save]);

  // The modal opens through the store (`openCustomizeSidebar`), so the
  // snapshot follows `open`, not `onOpenChange`.
  useEffect(() => {
    if (open) openedWith.current = sidebarNavKey(useSidebarNavStore.getState().items);
  }, [open]);

  return useCallback(
    (next: boolean) => {
      const { items } = useSidebarNavStore.getState();
      if (!next && openedWith.current !== null && openedWith.current !== sidebarNavKey(items)) {
        saveSidebarNav(save, items);
      }
      if (!next) openedWith.current = null;
      setOpen(next);
    },
    [setOpen, save],
  );
}
