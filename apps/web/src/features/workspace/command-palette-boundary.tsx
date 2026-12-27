'use client';

import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { CommandDialog } from '@kortix/ui/command';
import { useTranslations } from '@/i18n/use-translations';
import {
  consumePendingCommandPalette,
  hasPendingCommandPalette,
  OPEN_COMMAND_PALETTE_EVENT,
  openCommandPalette,
} from '@kortix/ui/internal/layout/open-command-palette';

export type CommandPaletteInitialPage = 'root' | 'workspaces' | 'files';

const LazyCommandPalette = lazy(() =>
  import('@/features/workspace/command-palette').then((mod) => ({
    default: mod.CommandPalette,
  })),
);

function CommandPaletteLoading() {
  const t = useTranslations('common');
  const [open, setOpen] = useState(hasPendingCommandPalette);

  useEffect(() => {
    const onOpen = () => setOpen(true);
    const down = (event: KeyboardEvent) => {
      if (event.key === 'k' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        if (hasPendingCommandPalette()) {
          consumePendingCommandPalette();
          setOpen(false);
        } else {
          openCommandPalette();
        }
      }
    };
    window.addEventListener(OPEN_COMMAND_PALETTE_EVENT, onOpen);
    document.addEventListener('keydown', down);
    setOpen(hasPendingCommandPalette());
    return () => {
      window.removeEventListener(OPEN_COMMAND_PALETTE_EVENT, onOpen);
      document.removeEventListener('keydown', down);
    };
  }, []);

  return (
    <CommandDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) consumePendingCommandPalette();
        setOpen(nextOpen);
      }}
      className="top-[17vh] translate-y-0 sm:max-w-[600px]"
      showCloseButton={false}
    >
      <div role="status" className="text-muted-foreground p-6 text-sm">
        {t('loading')}
      </div>
    </CommandDialog>
  );
}

function CommandPaletteHostLoading({
  open,
  onOpenChange,
  query,
  onQueryChange,
}: {
  open: boolean;
  onOpenChange: (nextOpen: boolean) => void;
  query: string;
  onQueryChange: (value: string) => void;
}) {
  const t = useTranslations('common');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
  }, [open]);

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      className="top-[17vh] translate-y-0 sm:max-w-[600px]"
      showCloseButton={false}
    >
      <div className="border-border flex h-12 items-center border-b px-4">
        <input
          ref={inputRef}
          autoFocus
          type="text"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          aria-label={t('search')}
          placeholder={t('search')}
          className="placeholder:text-muted-foreground flex h-10 w-full bg-transparent text-sm outline-none"
        />
      </div>
      <div role="status" className="text-muted-foreground p-6 text-sm">
        {t('loading')}
      </div>
    </CommandDialog>
  );
}

export function CommandPaletteBoundary({ children }: { children: ReactNode }) {
  return <Suspense fallback={<CommandPaletteLoading />}>{children}</Suspense>;
}

interface PendingOpenState {
  open: boolean;
  page: CommandPaletteInitialPage;
  openTerminal: boolean;
}

/**
 * Lightweight always-mounted host for the 3,800-line `CommandPalette`.
 * Holds only `open` state + global keyboard/event listeners until the user
 * actually invokes the palette (`Cmd+K`, `Cmd+O`, `Cmd+\``, Search button, or
 * `kortix:open-file-search`), avoiding eager chunk download and 15+ hooks on
 * every workspace boot and route switch.
 */
export function CommandPaletteHost() {
  const [everOpened, setEverOpened] = useState(hasPendingCommandPalette);
  const [mounted, setMounted] = useState(false);
  const [pendingQuery, setPendingQuery] = useState('');
  const [pending, setPending] = useState<PendingOpenState>(() => ({
    open: hasPendingCommandPalette(),
    page: 'root',
    openTerminal: false,
  }));

  const handleMounted = useCallback(() => {
    setMounted(true);
  }, []);

  const handleLoadingOpenChange = useCallback((nextOpen: boolean) => {
    if (!nextOpen) {
      consumePendingCommandPalette();
      setPendingQuery('');
    }
    setPending((prev) => ({ ...prev, open: nextOpen }));
  }, []);

  useEffect(() => {
    // Once `CommandPalette` itself is mounted it owns all listeners directly.
    if (mounted) return;

    const trigger = (next: PendingOpenState) => {
      consumePendingCommandPalette();
      setEverOpened(true);
      setPending(next);
    };

    const onOpenPalette = () => {
      trigger({ open: true, page: 'root', openTerminal: false });
    };

    const onOpenFileSearch = () => {
      trigger({ open: true, page: 'files', openTerminal: false });
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'k' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        consumePendingCommandPalette();
        setEverOpened(true);
        setPending((prev) => {
          const nextOpen = !prev.open;
          if (!nextOpen) setPendingQuery('');
          return { open: nextOpen, page: 'root', openTerminal: false };
        });
        return;
      }
      if ((event.key === 'o' || event.key === 'O') && (event.metaKey || event.ctrlKey) && !event.shiftKey) {
        event.preventDefault();
        trigger({ open: true, page: 'workspaces', openTerminal: false });
        return;
      }
      if (event.key === '`' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        setPendingQuery('');
        trigger({ open: false, page: 'root', openTerminal: true });
      }
    };

    window.addEventListener(OPEN_COMMAND_PALETTE_EVENT, onOpenPalette);
    window.addEventListener('kortix:open-file-search', onOpenFileSearch);
    document.addEventListener('keydown', onKeyDown);
    if (hasPendingCommandPalette()) {
      trigger({ open: true, page: 'root', openTerminal: false });
    }
    return () => {
      window.removeEventListener(OPEN_COMMAND_PALETTE_EVENT, onOpenPalette);
      window.removeEventListener('kortix:open-file-search', onOpenFileSearch);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [mounted]);

  if (!everOpened) return null;

  return (
    <Suspense
      fallback={
        pending.openTerminal ? null : (
          <CommandPaletteHostLoading
            open={pending.open}
            onOpenChange={handleLoadingOpenChange}
            query={pendingQuery}
            onQueryChange={setPendingQuery}
          />
        )
      }
    >
      <LazyCommandPalette
        initialOpen={pending.open}
        initialPage={pending.page}
        initialQuery={pendingQuery}
        initialOpenTerminal={pending.openTerminal}
        onMounted={handleMounted}
      />
    </Suspense>
  );
}
