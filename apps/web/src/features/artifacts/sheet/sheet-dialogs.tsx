'use client';

import { Button } from '@kortix/ui/button';
import { Field, FieldDescription, FieldLabel } from '@kortix/ui/field';
import { Input } from '@kortix/ui/input';
import Loading from '@kortix/ui/loading';
import { Kbd, KbdGroup } from '@kortix/ui/kbd';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '@kortix/ui/modal';
import { useState, type FormEvent } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { useModKey } from '../doc-chrome';

/** A Google Sheets link: `docs.google.com/spreadsheets/d/<id>`. */
export const GOOGLE_SHEET_URL = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/[\w-]{10,}/;

/**
 * Import from Google Sheets: the person pastes the sheet's link and its workbook loads here.
 * A sheet shared with "Anyone with the link" downloads straight from Google; a private one
 * reads through the project's Google Drive connection, and without one Kortix brings it in
 * (the chat asks to connect it). `onImport` throws when the link gives no workbook.
 */
export function GoogleSheetImportDialog({
  open,
  onOpenChange,
  onImport,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImport: (url: string) => Promise<void>;
}) {
  const t = useTranslations('artifacts.sheet');
  const [url, setUrl] = useState('');
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const valid = GOOGLE_SHEET_URL.test(url.trim());
  const close = (next: boolean) => {
    if (pending) return;
    if (!next) {
      setUrl('');
      setFailed(false);
    }
    onOpenChange(next);
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid || pending) return;
    setPending(true);
    setFailed(false);
    try {
      await onImport(url.trim());
      setUrl('');
      onOpenChange(false);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  };
  return (
    <Modal open={open} onOpenChange={close}>
      <ModalContent className="lg:max-w-md">
        <ModalHeader>
          <ModalTitle>{t('importGoogle')}</ModalTitle>
        </ModalHeader>
        <form onSubmit={submit}>
          <ModalBody>
            <Field>
              <FieldLabel htmlFor="sheet-google-url">{t('googleLink')}</FieldLabel>
              <Input
                id="sheet-google-url"
                autoFocus
                type="url"
                inputMode="url"
                placeholder="https://docs.google.com/spreadsheets/d/…"
                value={url}
                disabled={pending}
                onChange={(e) => {
                  setUrl(e.target.value);
                  setFailed(false);
                }}
                aria-invalid={(url.trim() !== '' && !valid) || failed}
              />
              <FieldDescription className={failed ? 'text-destructive' : undefined}>
                {failed ? t('googleFailed') : t('googleHint')}
              </FieldDescription>
            </Field>
          </ModalBody>
          <ModalFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={() => close(false)}>
              {t('cancel')}
            </Button>
            <Button type="submit" disabled={!valid || pending} aria-busy={pending || undefined}>
              {pending ? <Loading /> : null}
              {t('importAction')}
            </Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
}

/** The sheet's keyboard shortcuts (⌘/ or the view menu). */
export function SheetShortcutsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('artifacts.sheet');
  const mod = useModKey().replace('+', '');
  const rows: { labelKey: Parameters<typeof t>[0]; keys: string[] }[] = [
    { labelKey: 'keyEdit', keys: ['Enter'] },
    { labelKey: 'keyMove', keys: ['↑', '↓', '←', '→'] },
    { labelKey: 'keyNextCell', keys: ['Tab'] },
    { labelKey: 'keyExtend', keys: ['⇧', '↑↓←→'] },
    { labelKey: 'keyClear', keys: ['Delete'] },
    { labelKey: 'keyCopy', keys: [mod, 'C'] },
    { labelKey: 'keyCut', keys: [mod, 'X'] },
    { labelKey: 'keyPaste', keys: [mod, 'V'] },
    { labelKey: 'keyUndo', keys: [mod, 'Z'] },
    { labelKey: 'keyRedo', keys: ['⇧', mod, 'Z'] },
    { labelKey: 'keyFind', keys: [mod, 'F'] },
    { labelKey: 'keySave', keys: [mod, 'S'] },
  ];
  return (
    <Modal open={open} onOpenChange={onOpenChange}>
      <ModalContent className="lg:max-w-sm">
        <ModalHeader>
          <ModalTitle>{t('shortcuts')}</ModalTitle>
        </ModalHeader>
        <ModalBody>
          <dl className="flex flex-col">
            {rows.map(({ labelKey, keys }) => (
              <div key={labelKey} className="flex h-9 items-center justify-between gap-4">
                <dt className="text-sm">{t(labelKey)}</dt>
                <dd>
                  <KbdGroup>
                    {keys.map((key) => (
                      <Kbd key={key}>{key}</Kbd>
                    ))}
                  </KbdGroup>
                </dd>
              </div>
            ))}
          </dl>
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}
