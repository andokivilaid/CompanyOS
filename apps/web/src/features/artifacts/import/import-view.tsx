'use client';

import { Alert, AlertDescription, AlertTitle } from '@kortix/ui/alert';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
} from '@kortix/ui/input-group';
import { KIND_GLYPH } from '@kortix/ui/kind-glyphs';
import { cn } from '@kortix/ui/lib/utils';
import Loading from '@kortix/ui/loading';
import { ModalBody, ModalDescription, ModalHeader, ModalTitle } from '@kortix/ui/modal';
import { FileIcon, LinkSimpleIcon, XIcon } from '@phosphor-icons/react';
import { AnimatePresence, motion, useReducedMotion, type Transition } from 'motion/react';

import { GOOGLE_MARK } from './google-marks';
import type { ImportStep } from './import-artifact';
import { IMPORT_ACCEPT, type ImportKind } from './import-source';
import type { ImportFlow } from './use-import-flow';

const GOOGLE_KINDS: ImportKind[] = ['doc', 'sheet', 'slides'];
const EASE_OUT = [0.23, 1, 0.32, 1] as const;
/** Paper moves: a short spring with a little give, for a rare, playful moment. */
const SNAP: Transition = { type: 'spring', duration: 0.45, bounce: 0.15 }; // audit:allow illustration spring, not chrome
const FADE: Transition = { duration: 0.2, ease: EASE_OUT };
/** The running import's paper bobs slowly: time passing, not decoration. */
const BOB = { duration: 1.4, repeat: Infinity, ease: 'easeInOut' } as const; // audit:allow progress loop

/**
 * The import dialog's body: a fan of Google paper cards over one field that takes a link, a
 * browsed file or a dropped one. The fan answers what the person does: it spreads to catch a
 * dragged file, the pasted link's app steps forward, and a chosen file takes the stage. While
 * the import runs, its steps replace the hint below the field.
 */
export function ImportView({ flow }: { flow: ImportFlow }) {
  const { t, file, dragging, pending } = flow;
  return (
    <>
      <ModalHeader className="sr-only">
        <ModalTitle>{t('title')}</ModalTitle>
        <ModalDescription>{t('description')}</ModalDescription>
      </ModalHeader>
      <ModalBody className="flex flex-col gap-5 space-y-0 pt-8 pb-5">
        <div className="flex flex-col items-center gap-5 text-center">
          <PaperFan
            focus={file ? null : flow.linkKind}
            spread={dragging}
            file={file ? (flow.fileKind ?? 'file') : null}
            busy={pending}
          />
          <div className="flex flex-col gap-1.5">
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.p
                key={dragging ? 'drop' : 'title'}
                className="text-xl font-medium text-balance"
                initial={{ opacity: 0, filter: 'blur(2px)' }}
                animate={{ opacity: 1, filter: 'blur(0px)' }}
                exit={{ opacity: 0, filter: 'blur(2px)' }}
                transition={FADE}
              >
                {dragging ? t('dropTitle') : t('pasteTitle')}
              </motion.p>
            </AnimatePresence>
            <p className="text-muted-foreground text-sm text-balance">{t('pasteHint')}</p>
          </div>
        </div>

        <AnimatePresence mode="popLayout" initial={false}>
          <motion.div
            key={file ? 'file' : 'link'}
            initial={{ opacity: 0, filter: 'blur(2px)' }}
            animate={{ opacity: 1, filter: 'blur(0px)' }}
            exit={{ opacity: 0, filter: 'blur(2px)' }}
            transition={FADE}
          >
            {file ? <FileRow flow={flow} /> : <LinkField flow={flow} />}
          </motion.div>
        </AnimatePresence>

        <AnimatePresence initial={false}>
          {pending ? (
            <motion.div key="steps" className="flex justify-center" exit={{ opacity: 0 }}>
              <Steps flow={flow} />
            </motion.div>
          ) : null}
        </AnimatePresence>

        <Failure flow={flow} />
        <HiddenFileInput bind={flow.bindFileInput} onPick={flow.choose} />
      </ModalBody>
    </>
  );
}

/** The picker `Browse` opens; it hands the chosen file to the flow. */
function HiddenFileInput({
  bind,
  onPick,
}: {
  bind: (el: HTMLInputElement | null) => void;
  onPick: (file: File | null) => void;
}) {
  return (
    <input
      ref={bind}
      type="file"
      accept={IMPORT_ACCEPT}
      className="hidden"
      data-testid="import-file"
      onChange={(e) => {
        onPick(e.target.files?.[0] ?? null);
        e.target.value = '';
      }}
    />
  );
}

/** The dashed edge the whole dialog shows while a file is dragged over it. */
export function DropEdge({ active }: { active: boolean }) {
  return (
    <AnimatePresence>
      {active ? (
        <motion.div
          aria-hidden
          className="border-ring pointer-events-none absolute inset-1.5 z-20 rounded-xl border-2 border-dashed"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15 }}
        />
      ) : null}
    </AnimatePresence>
  );
}

function LinkField({ flow }: { flow: ImportFlow }) {
  const Mark = flow.linkKind ? GOOGLE_MARK[flow.linkKind] : null;
  return (
    <InputGroup>
      <InputGroupAddon>
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.span
            key={flow.linkKind ?? 'link'}
            className="flex size-4 items-center justify-center"
            initial={{ opacity: 0, scale: 0.8, filter: 'blur(2px)' }}
            animate={{ opacity: 1, scale: 1, filter: 'blur(0px)' }}
            exit={{ opacity: 0, scale: 0.8, filter: 'blur(2px)' }}
            transition={FADE}
          >
            {Mark ? <Mark /> : <LinkSimpleIcon className="size-4" />}
          </motion.span>
        </AnimatePresence>
      </InputGroupAddon>
      <InputGroupInput
        aria-label={flow.t('linkLabel')}
        autoFocus
        type="url"
        inputMode="url"
        autoComplete="off"
        spellCheck={false}
        placeholder={flow.t('pastePlaceholder')}
        value={flow.link}
        disabled={flow.pending}
        aria-invalid={flow.linkInvalid || undefined}
        data-testid="import-link"
        onChange={(e) => flow.setLink(e.target.value)}
      />
    </InputGroup>
  );
}

/** A chosen file, drawn in the link field's own shell: same height, edge and slots. */
function FileRow({ flow }: { flow: ImportFlow }) {
  const { file, fileKind, t } = flow;
  if (!file) return null;
  const Glyph = fileKind ? KIND_GLYPH[fileKind] : null;
  return (
    // It replaces the focused link field, so it takes the focus instead of the dialog frame.
    <InputGroup tabIndex={-1} autoFocus data-testid="import-file-row">
      <InputGroupAddon>{Glyph ? <Glyph /> : <FileIcon className="size-4" />}</InputGroupAddon>
      <span className="min-w-0 flex-1 truncate ps-1.5 text-sm">{file.name}</span>
      <InputGroupAddon align="inline-end">
        <InputGroupText className="text-xs tabular-nums">{formatSize(file.size)}</InputGroupText>
        <InputGroupButton
          size="icon-xs"
          aria-label={t('removeFile')}
          disabled={flow.pending}
          onClick={() => flow.choose(null)}
        >
          <XIcon />
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  );
}

/** The import's steps: done ones carry a drawn check, the running one a spinner. */
function Steps({ flow }: { flow: ImportFlow }) {
  const { step, t, file } = flow;
  const order: ImportStep[] = ['download', 'convert', 'save'];
  const at = step ? order.indexOf(step) : -1;
  return (
    <motion.ol
      className="flex flex-col gap-2 text-sm"
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={FADE}
      aria-live="polite"
      data-testid="import-steps"
    >
      {order.map((name, i) => {
        const state = i < at ? 'done' : i === at ? 'active' : 'todo';
        const label =
          name === 'download' ? t(file ? 'steps.read' : 'steps.download') : t(`steps.${name}`);
        return (
          <li key={name} className="flex items-center gap-2.5">
            <span className="flex size-4 items-center justify-center">
              {state === 'active' ? (
                <Loading />
              ) : state === 'done' ? (
                <svg viewBox="0 0 16 16" className="text-foreground size-4" aria-hidden>
                  <circle cx="8" cy="8" r="7" fill="currentColor" />
                  <motion.path
                    d="M4.8 8.3 7 10.4l4.2-4.6"
                    fill="none"
                    stroke="var(--background)"
                    strokeWidth={1.6}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    initial={{ pathLength: 0 }}
                    animate={{ pathLength: 1 }}
                    transition={{ duration: 0.25, ease: EASE_OUT }}
                  />
                </svg>
              ) : (
                <span className="border-border size-3 rounded-full border" />
              )}
            </span>
            <span
              className={cn(
                'duration-fast transition-colors',
                state === 'active' ? 'text-foreground' : 'text-muted-foreground',
                state === 'todo' && 'opacity-60',
              )}
            >
              {label}
            </span>
          </li>
        );
      })}
    </motion.ol>
  );
}

function Failure({ flow }: { flow: ImportFlow }) {
  const { failure, t } = flow;
  return (
    <AnimatePresence initial={false}>
      {failure ? (
        <motion.div
          key={failure.code}
          initial={{ opacity: 0, y: -4 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0 }}
          transition={FADE}
        >
          <Alert variant="destructive" data-testid="import-error">
            <AlertTitle>{t(`error.${failure.code}.title`)}</AlertTitle>
            <AlertDescription>
              {t(`error.${failure.code}.hint`, { format: failure.detail ?? '' })}
            </AlertDescription>
          </Alert>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

type FileKind = NonNullable<ImportFlow['fileKind']> | 'file';

/** A sheet of paper with a Google mark, or the glyph of what a chosen file opens as. */
function Paper({ kind, file }: { kind?: ImportKind; file?: FileKind }) {
  const Mark = kind ? GOOGLE_MARK[kind] : null;
  const Glyph = file && file !== 'file' ? KIND_GLYPH[file] : null;
  return (
    <span
      className="bg-background flex h-[92px] w-[70px] items-center justify-center rounded-xl border shadow-[0_1px_2px_rgb(0_0_0/0.06),0_10px_24px_-10px_rgb(0_0_0/0.22)]" /* audit:allow paper illustration depth */
    >
      {Mark ? (
        <Mark width={28} height={37} />
      ) : Glyph ? (
        <Glyph className="size-9" />
      ) : (
        <FileIcon className="text-muted-foreground size-9" />
      )}
    </span>
  );
}

const FAN: Record<ImportKind, { x: number; y: number; rotate: number }> = {
  doc: { x: -54, y: 8, rotate: -11 },
  sheet: { x: 0, y: -4, rotate: 0 },
  slides: { x: 54, y: 8, rotate: 11 },
};

function PaperFan({
  focus,
  spread,
  file,
  busy,
}: {
  focus: ImportKind | null;
  spread: boolean;
  file: FileKind | null;
  busy: boolean;
}) {
  const still = useReducedMotion();
  const k = spread ? 1.4 : 1;
  return (
    <div className="relative flex h-32 w-full items-center justify-center" aria-hidden>
      {GOOGLE_KINDS.map((kind) => {
        const base = FAN[kind];
        const hidden = !!file || (focus !== null && focus !== kind);
        const front = !file && focus === kind;
        const bob = front && busy && !still;
        return (
          <motion.span
            key={kind}
            className="absolute"
            style={{ zIndex: front ? 3 : kind === 'sheet' ? 2 : 1 }}
            initial={false}
            animate={
              still
                ? { opacity: hidden ? 0 : 1 }
                : {
                    x: front ? 0 : base.x * k,
                    y: bob ? [-2, -6, -2] : front ? -2 : base.y - (spread ? 10 : 0),
                    rotate: front ? 0 : base.rotate * k,
                    scale: front ? 1.1 : hidden ? 0.88 : 1,
                    opacity: hidden ? 0 : 1,
                    filter: hidden ? 'blur(4px)' : 'blur(0px)',
                  }
            }
            transition={bob ? { ...SNAP, y: BOB } : SNAP}
          >
            <Paper kind={kind} />
          </motion.span>
        );
      })}
      <AnimatePresence>
        {file ? (
          <motion.span
            key={file}
            className="absolute z-10"
            initial={still ? { opacity: 0 } : { opacity: 0, y: 16, scale: 0.92, rotate: -4 }}
            animate={
              still
                ? { opacity: 1 }
                : { opacity: 1, y: busy ? [-2, -6, -2] : -2, scale: 1.1, rotate: 0 }
            }
            exit={{ opacity: 0, scale: 0.92, filter: 'blur(4px)' }}
            transition={busy && !still ? { ...SNAP, y: BOB } : SNAP}
          >
            <Paper file={file} />
          </motion.span>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

function extOf(file: File | null): string | null {
  return file ? (/\.([a-z0-9]+)$/i.exec(file.name)?.[1] ?? 'file').slice(0, 5) : null;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
