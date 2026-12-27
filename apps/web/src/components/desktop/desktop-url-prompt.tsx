'use client';

import { useTranslations } from '@/i18n/use-translations';
/**
 * Custom frontend-URL prompt for the desktop app (self-hosting).
 *
 * This has NO visible entry point of its own. It only opens when the hidden
 * native menu item (Kortix → Frontend URL → "Custom URL…") fires the
 * `kortix-open-frontend-url` DOM event — native menus can't take text input, so
 * this tiny dialog is the text-entry surface. The value is persisted locally by
 * the Tauri shell and the window reloads onto it. Renders nothing on the web.
 */

import { Button } from '@kortix/ui/button';
import { Field, FieldLabel } from '@kortix/ui/field';
import { Input } from '@kortix/ui/input';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '@kortix/ui/modal';
import { errorToast } from '@kortix/ui/toast';
import { getFrontendUrl, isDesktop, setFrontendUrl } from '@kortix/ui/internal/lib/desktop';
import { useEffect, useState } from 'react';

export function DesktopUrlPrompt() {
  const tI18nHardcoded = useTranslations('hardcodedUi');
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isDesktop()) return;
    const onOpen = () => {
      getFrontendUrl().then((u) => {
        setValue(u ?? '');
        setOpen(true);
      });
    };
    window.addEventListener('kortix-open-frontend-url', onOpen);
    return () => window.removeEventListener('kortix-open-frontend-url', onOpen);
  }, []);

  const apply = async () => {
    const trimmed = value.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      await setFrontendUrl(trimmed);
      // The native command reloads the window onto the new URL.
    } catch (e) {
      // Tauri rejects commands with a plain string, not an Error — surface it.
      const msg =
        typeof e === 'string' ? e : e instanceof Error ? e.message : 'Could not set frontend URL';
      errorToast(msg);
      setBusy(false);
    }
  };

  if (!isDesktop()) return null;

  return (
    <Modal open={open} onOpenChange={setOpen}>
      <ModalContent className="lg:max-w-md">
        <ModalHeader>
          <ModalTitle>
            {tI18nHardcoded.raw(
              'autoComponentsDesktopDesktopUrlPromptJsxTextCustomFrontendURL8006a906',
            )}
          </ModalTitle>
          <ModalDescription>
            {tI18nHardcoded.raw(
              'autoComponentsDesktopDesktopUrlPromptJsxTextPointThisDesktop4b4ff15f',
            )}
          </ModalDescription>
        </ModalHeader>

        <ModalBody>
          <Field>
            <FieldLabel htmlFor="desktop-custom-frontend-url">URL</FieldLabel>
            <Input
              id="desktop-custom-frontend-url"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="https://kortix.your-company.com/workspaces"
              disabled={busy}
              autoFocus
              onKeyDown={(e) => {
                if (e.key === 'Enter') apply();
              }}
            />
          </Field>
        </ModalBody>

        <ModalFooter>
          <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={busy}>
            {tI18nHardcoded.raw('i18nComplete.text19766ed6ccb2')}
          </Button>
          <Button type="button" onClick={apply} disabled={busy || !value.trim()}>
            {tI18nHardcoded.raw('autoComponentsDesktopDesktopUrlPromptJsxTextApplyReload0eff0716')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
