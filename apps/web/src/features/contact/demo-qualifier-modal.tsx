'use client';

import { useLocale, useTranslations } from '@/i18n/use-translations';
import Cal, { getCalApi } from '@calcom/embed-react';
import {
  ArrowRightIcon as ArrowRight,
  CalendarBlankIcon as CalendarBlank,
  CheckIcon as Check,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { cn } from '@kortix/ui';
import { Close } from '@kortix/ui/icons';
import { SolidCheckIcon } from '@kortix/ui/internal/icons/solid-check-icon';
import { KortixLogo } from '@kortix/ui/kortix-logo';

import { track } from '@/lib/track';

import { Button } from '@kortix/ui/button';
import { Field, FieldGroup, FieldLabel } from '@kortix/ui/field';
import { Input } from '@kortix/ui/input';
import Loading from '@kortix/ui/loading';
import {
  Modal,
  ModalBody,
  ModalClose,
  ModalContent,
  ModalDescription,
  ModalHeader,
  ModalTitle,
} from '@kortix/ui/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@kortix/ui/select';
import { Textarea } from '@kortix/ui/textarea';
import Link from 'next/link';

import {
  bookingEmailError,
  formatBookedSlot,
  SALES_BOOKING_LINK,
  SALES_BOOKING_URL,
  subscribeBookingSuccess,
  subscribeCalendarLoad,
  type CalBooking,
} from './demo-booking';
import { useWorkingSessionCopy } from './working-session-copy';

const COMPANY_SIZES = ['1-10', '11-50', '51-200', '201-1000', '1000+'] as const;
const CALENDAR_LOAD_TIMEOUT_MS = 15_000;
const FULL_SCREEN_DIALOG =
  'bg-background! flex h-dvh w-full max-w-none flex-col gap-0 space-y-0 overflow-y-auto rounded-none! border-0 p-0 lg:inset-0 lg:h-dvh lg:max-w-none lg:translate-x-0 lg:translate-y-0';
type CompanySize = (typeof COMPANY_SIZES)[number];


/** The fields the form checks, in the order they appear (the first error takes focus). */
type FieldKey = 'name' | 'company' | 'email' | 'goal';
const FIELD_ID: Record<FieldKey, string> = {
  name: 'dq-name',
  company: 'dq-company',
  email: 'dq-email',
  goal: 'dq-goal',
};
type FieldErrors = Partial<Record<FieldKey, string>>;

// Ticket perforation: each half of the confirmation is cut by an 11px
// half-circle on both edges where the halves meet, so the overlay shows
// through the notches.
const notch = (y: '0' | '100%') =>
  [
    `radial-gradient(circle 11px at 0 ${y}, transparent 98%, #000) left / 51% 100% no-repeat`,
    `radial-gradient(circle 11px at 100% ${y}, transparent 98%, #000) right / 51% 100% no-repeat`,
  ].join(', ');
const TICKET_TOP = { mask: notch('100%') };
const TICKET_BOTTOM = { mask: notch('0') };

interface DemoQualifierModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  calNamespace: string;
  source?: string;
  defaultName?: string;
  defaultEmail?: string;
  onBookingSuccessful?: () => void;
}

/**
 * The demo's identity and progress, shown above every step so the modal reads
 * as one flow: the Kortix tile, the meeting name, the close button, and, while
 * the person is still booking, the two steps (Your details, Pick a time).
 */
function DemoHeader({ step, meetingTitle }: { step: 0 | 1; meetingTitle: string }) {
  const t = useTranslations('demoBooking');
  const steps = [t('stepDetails'), t('stepTime')];
  return (
    <div className="flex flex-col gap-5 px-6 pt-5">
      <div className="flex items-center gap-2.5">
        <span className="bg-background text-foreground ring-border flex size-7 shrink-0 items-center justify-center rounded-lg ring-1 ring-inset">
          <KortixLogo variant="icon" size={14} />
        </span>
        <span className="text-foreground min-w-0 flex-1 truncate text-sm font-medium">
          {meetingTitle}
        </span>
        <ModalClose asChild>
          <Button variant="ghost" size="icon" className="-mr-2 min-h-11 min-w-11 shrink-0">
            <Close className="size-4 stroke-1" />
            <span className="sr-only">{t('close')}</span>
          </Button>
        </ModalClose>
      </div>
      <ol className="grid grid-cols-2 gap-2">
        {steps.map((label, i) => (
          <li
            key={label}
            aria-current={i === step ? 'step' : undefined}
            className="flex min-w-0 flex-col gap-2"
          >
            <span
              aria-hidden
              className={cn('h-0.5 rounded-full', i <= step ? 'bg-foreground' : 'bg-border')}
            />
            <span
              className={cn(
                'flex min-w-0 items-center gap-1.5 text-xs',
                i <= step ? 'text-foreground font-medium' : 'text-muted-foreground',
              )}
            >
              {i < step ? (
                <Check aria-hidden className="size-3.5 shrink-0" />
              ) : (
                <span aria-hidden className="tabular-nums">
                  {i + 1}
                </span>
              )}
              <span className="truncate">{label}</span>
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** One field's error line, read by the input through `aria-describedby`. */
function FieldError({ id, message }: { id: string; message?: string }) {
  if (!message) return null;
  return (
    <p id={id} className="text-destructive text-xs text-pretty wrap-anywhere">
      {message}
    </p>
  );
}

export function DemoQualifierModal({
  open,
  onOpenChange,
  calNamespace,
  source = 'contact',
  defaultName = '',
  defaultEmail = '',
  onBookingSuccessful,
}: DemoQualifierModalProps) {
  const tI18nHardcoded = useTranslations('hardcodedUi');
  const t = useTranslations('demoBooking');
  const locale = useLocale();
  const tWorking = useWorkingSessionCopy();
  const meetingTitle = tWorking('cta');
  const [step, setStep] = useState<'email' | 'form' | 'cal' | 'booked'>(
    defaultEmail ? 'form' : 'email',
  );
  const [calendarState, setCalendarState] = useState<'loading' | 'ready' | 'unavailable'>(
    'loading',
  );
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (!open && step === 'cal') setCalendarState('loading');
  }
  const calendarHeading = useRef<HTMLHeadingElement>(null);
  const [booking, setBooking] = useState<CalBooking | null>(null);
  const [submitting, setSubmitting] = useState(false);
  /** The save in flight. Closing the dialog aborts it, so a late answer never moves the flow on. */
  const pendingRequest = useRef<AbortController | null>(null);
  const [submitError, setSubmitError] = useState(false);
  const [name, setName] = useState(defaultName);
  const [email, setEmail] = useState(defaultEmail);
  const [company, setCompany] = useState('');
  const [size, setSize] = useState<CompanySize | 'unspecified' | null>(null);
  const [goal, setGoal] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});

  const slot = useMemo(() => booking && formatBookedSlot(booking, locale), [booking, locale]);

  const [prevDefaultName, setPrevDefaultName] = useState(defaultName);
  if (defaultName !== prevDefaultName) {
    setPrevDefaultName(defaultName);
    if (defaultName) setName((n) => n || defaultName);
  }
  const [prevDefaultEmail, setPrevDefaultEmail] = useState(defaultEmail);
  if (defaultEmail !== prevDefaultEmail) {
    setPrevDefaultEmail(defaultEmail);
    if (defaultEmail) setEmail((e) => e || defaultEmail);
  }

  useEffect(() => {
    if (!open || step !== 'cal') return;
    calendarHeading.current?.focus();
    let cancelled = false;
    let cleanup: (() => void) | undefined;
    const timer = window.setTimeout(
      () => setCalendarState('unavailable'),
      CALENDAR_LOAD_TIMEOUT_MS,
    );
    void getCalApi({ namespace: calNamespace })
      .then((cal) => {
        if (cancelled) return;
        cal('ui', { hideEventTypeDetails: false, layout: 'month_view' });
        const clearLoad = subscribeCalendarLoad(cal, (state) => {
          window.clearTimeout(timer);
          setCalendarState(state);
        });
        const clearBooking = subscribeBookingSuccess(cal, (b) => {
          setBooking(b);
          cleanup?.();
          cleanup = undefined;
          setStep('booked');
          track('demo_booked', { source, location: window.location.pathname });
          onBookingSuccessful?.();
        });
        cleanup = () => {
          clearLoad();
          clearBooking();
        };
      })
      .catch(() => {
        window.clearTimeout(timer);
        if (!cancelled) setCalendarState('unavailable');
      });
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      cleanup?.();
    };
  }, [open, step, calNamespace, onBookingSuccessful, source]);

  /** Clear one field's error as soon as the person edits that field. */
  const clearError = (key: FieldKey) =>
    setErrors((e) => {
      if (!e[key]) return e;
      const next = { ...e };
      delete next[key];
      return next;
    });

  const submit = useCallback(async () => {
    if (pendingRequest.current) return;
    // Every problem shows at once, under its own field, and the first one
    // takes focus. The form sets `noValidate`, so the browser's own bubbles
    // never cover these.
    const found: FieldErrors = {};
    if (!name.trim()) found.name = t('errorName');
    if (!company.trim()) found.company = t('errorCompany');
    const emailError = bookingEmailError(email);
    if (emailError) {
      found.email = emailError === 'errorEmail' ? t('errorEmail') : tWorking(emailError);
    }
    if (!goal.trim()) found.goal = tWorking('errorGoal');
    setErrors(found);
    const first = (Object.keys(FIELD_ID) as FieldKey[]).find((k) => found[k]);
    if (first) {
      document.getElementById(FIELD_ID[first])?.focus();
      return;
    }

    const request = new AbortController();
    pendingRequest.current = request;
    setSubmitError(false);
    setSubmitting(true);
    try {
      const response = await fetch('/api/demo-request', {
        method: 'POST',
        signal: request.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          email: email.trim(),
          company_name: company.trim(),
          ...(size && size !== 'unspecified' ? { company_size: size } : {}),
          goal: goal.trim(),
          qualified: true,
          source,
        }),
      });
      if (!response.ok || (await response.json()).persisted !== true) {
        throw new Error(`Demo request was not stored: ${response.status}`);
      }
      track('demo_requested', { source, qualified: true, location: window.location.pathname });
      setCalendarState('loading');
      setStep('cal');
    } catch {
      if (pendingRequest.current === request) setSubmitError(true);
    } finally {
      if (pendingRequest.current === request) {
        pendingRequest.current = null;
        setSubmitting(false);
      }
    }
  }, [email, company, size, name, goal, source, t, tWorking]);

  const calConfig: Record<string, string> = { layout: 'month_view' };
  if (name.trim()) calConfig.name = name.trim();
  if (email.trim()) calConfig.email = email.trim();
  /** The props that tie an input to its error line. */
  const invalidProps = (key: FieldKey) =>
    errors[key]
      ? { 'aria-invalid': true as const, 'aria-describedby': `${FIELD_ID[key]}-error` }
      : {};

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && pendingRequest.current) {
          pendingRequest.current.abort();
          pendingRequest.current = null;
          setSubmitting(false);
        }
        onOpenChange(next);
      }}
    >
      {step === 'cal' ? (
        <ModalContent
          showCloseButton={false}
          variant="base"
          side="fullscreen"
          animation="none"
          className={FULL_SCREEN_DIALOG}
        >
          <div className="mx-auto w-full max-w-screen-2xl">
            <DemoHeader step={1} meetingTitle={meetingTitle} />
            <ModalHeader className="flex-row flex-wrap items-end justify-between gap-4 px-6 pb-5">
              <div className="min-w-0 space-y-1">
                <ModalTitle ref={calendarHeading} tabIndex={-1} className="text-xl outline-none">
                  {t('stepTime')}
                </ModalTitle>
                <ModalDescription>{tWorking('calendarDetails')}</ModalDescription>
              </div>
              <Button variant="outline" size="lg" className="min-h-11" asChild>
                <a href={SALES_BOOKING_URL} target="_blank" rel="noreferrer">
                  {tWorking('openCalendar')}
                </a>
              </Button>
              <p className="text-muted-foreground w-full text-sm" role="status">
                {calendarState === 'loading'
                  ? tWorking('calendarLoading')
                  : calendarState === 'unavailable'
                    ? tWorking('calendarUnavailable')
                    : tWorking('saved')}
              </p>
            </ModalHeader>
            <div className="w-full px-3 pb-6 sm:px-6">
              <Cal
                namespace={calNamespace}
                calLink={SALES_BOOKING_LINK}
                className="w-full"
                style={{ minHeight: calendarState === 'unavailable' ? 0 : 'min(650px, 67dvh)' }}
                config={calConfig}
              />
            </div>
          </div>
        </ModalContent>
      ) : step === 'booked' ? (
        <ModalContent
          showCloseButton={false}
          variant="transparent"
          // A confirmation must not vanish on a stray click or a focus shift.
          // Only Done, the close button and Escape dismiss it.
          closeOnOutsideClick={false}
          className="gap-0 space-y-0 border-0 p-0 shadow-none drop-shadow-md lg:max-w-sm"
        >
          <div className="bg-background rounded-t-2xl pb-8" style={TICKET_TOP}>
            <div className="flex items-center justify-between pt-4 pr-3 pl-5">
              <div className="flex items-center gap-1.5">
                <SolidCheckIcon className="text-kortix-green size-4" />
                <ModalTitle className="text-foreground text-xs font-medium">
                  {t('bookedLabel')}
                </ModalTitle>
              </div>
              <ModalClose asChild>
                <Button variant="ghost" size="icon">
                  <Close className="size-4 stroke-1" />
                  <span className="sr-only">{t('close')}</span>
                </Button>
              </ModalClose>
            </div>

            <div className="flex items-center gap-4 px-5 pt-3">
              {slot && (
                <div className="bg-muted flex w-16 shrink-0 flex-col items-center justify-center rounded-lg py-2">
                  <span className="text-muted-foreground text-xs font-medium">{slot.month}</span>
                  <span className="text-foreground text-2xl font-semibold tracking-tight tabular-nums">
                    {slot.day}
                  </span>
                  <span className="text-muted-foreground text-xs">{slot.weekday}</span>
                </div>
              )}
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-foreground truncate text-xl font-semibold">
                  {meetingTitle}
                </span>
                {slot && (
                  <span className="text-foreground pt-0.5 text-sm tabular-nums">
                    {slot.time} {slot.zone}
                  </span>
                )}
                {slot && (
                  <span className="text-muted-foreground text-xs">
                    {t('bookedMeta', { minutes: slot.minutes })}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="bg-background relative -mt-px rounded-b-2xl" style={TICKET_BOTTOM}>
            <div className="border-border absolute inset-x-4 top-0 border-t-2 border-dashed" />
            <div className="flex flex-col gap-4 px-5 pt-6 pb-5">
              <ModalDescription asChild>
                <div className="flex flex-col gap-0.5 text-xs">
                  <span className="text-foreground font-medium">
                    {t('inviteSent', { email: email.trim() })}
                  </span>
                  <span className="text-muted-foreground">{t('reschedule')}</span>
                </div>
              </ModalDescription>
              <div className="flex flex-col items-center gap-2">
                <ModalClose asChild>
                  <Button size="lg" className="w-full">
                    {t('done')}
                  </Button>
                </ModalClose>
                {booking?.uid && (
                  <Button asChild variant="link" className="text-xs">
                    <a
                      href={`https://cal.com/booking/${encodeURIComponent(booking.uid)}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <CalendarBlank />
                      {t('addToCalendar')}
                    </a>
                  </Button>
                )}
              </div>
            </div>
          </div>
        </ModalContent>
      ) : step === 'email' ? (
        <ModalContent
          showCloseButton={false}
          variant="base"
          side="fullscreen"
          animation="none"
          className={FULL_SCREEN_DIALOG}
        >
          <form
            noValidate
            className="mx-auto w-full max-w-5xl"
            onSubmit={(event) => {
              event.preventDefault();
              const emailError = bookingEmailError(email);
              if (emailError) {
                setErrors({ email: tWorking(emailError) });
                document.getElementById(FIELD_ID.email)?.focus();
                return;
              }
              setStep('form');
            }}
          >
            <DemoHeader step={0} meetingTitle={meetingTitle} />
            <ModalHeader className="gap-1.5 px-6 pt-6">
              <ModalTitle>{tWorking('intakeTitle')}</ModalTitle>
              <ModalDescription>{tWorking('intakeIntro')}</ModalDescription>
            </ModalHeader>
            <ModalBody className="max-w-lg px-6 pt-5 pb-0">
              <Field className="gap-1.5" data-invalid={errors.email || undefined}>
                <FieldLabel htmlFor={FIELD_ID.email}>{tWorking('email')}</FieldLabel>
                <Input
                  autoFocus
                  id={FIELD_ID.email}
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(event) => {
                    setEmail(event.currentTarget.value);
                    clearError('email');
                  }}
                  maxLength={254}
                  required
                  {...invalidProps('email')}
                />
                <FieldError id={`${FIELD_ID.email}-error`} message={errors.email} />
              </Field>
            </ModalBody>
            <div className="max-w-lg px-6 py-6">
              <Button type="submit" size="lg" className="w-full">
                {tWorking('continue')}
                <ArrowRight aria-hidden />
              </Button>
            </div>
          </form>
        </ModalContent>
      ) : (
        <ModalContent
          showCloseButton={false}
          variant="base"
          side="fullscreen"
          animation="none"
          className={FULL_SCREEN_DIALOG}
        >
          <form
            noValidate
            className="mx-auto w-full max-w-5xl"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <DemoHeader step={0} meetingTitle={meetingTitle} />

            <ModalHeader className="gap-1.5 px-6 pt-6">
              <ModalTitle className="text-lg font-medium text-balance">
                {tWorking('formTitle')}
              </ModalTitle>
              <ModalDescription className="text-pretty">
                {tWorking('formDescription')}
              </ModalDescription>
            </ModalHeader>

            <ModalBody className="px-6 pt-6 pb-0">
              <FieldGroup className="gap-4">
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field className="gap-1.5" data-invalid={errors.name ? true : undefined}>
                    <FieldLabel htmlFor={FIELD_ID.name}>
                      {tI18nHardcoded.raw('i18nComplete.textdcd1d5223f73')}
                    </FieldLabel>
                    <Input
                      autoFocus
                      id={FIELD_ID.name}
                      value={name}
                      onChange={(e) => {
                        setName(e.target.value);
                        clearError('name');
                      }}
                      placeholder={tI18nHardcoded.raw(
                        'autoFeaturesContactDemoQualifierModalJsxAttrPlaceholderYourName7a7a05ae',
                      )}
                      size="md"
                      autoComplete="name"
                      maxLength={160}
                      required
                      {...invalidProps('name')}
                    />
                    <FieldError id={`${FIELD_ID.name}-error`} message={errors.name} />
                  </Field>
                  <Field className="gap-1.5" data-invalid={errors.company ? true : undefined}>
                    <FieldLabel htmlFor={FIELD_ID.company}>
                      {tI18nHardcoded.raw(
                        'autoFeaturesContactDemoQualifierModalJsxTextCompanyName04d8fd10',
                      )}
                    </FieldLabel>
                    <Input
                      id={FIELD_ID.company}
                      value={company}
                      onChange={(e) => {
                        setCompany(e.target.value);
                        clearError('company');
                      }}
                      placeholder={tI18nHardcoded.raw(
                        'autoFeaturesContactDemoQualifierModalJsxAttrPlaceholderAcmeInc4c41f6f1',
                      )}
                      size="md"
                      autoComplete="organization"
                      maxLength={200}
                      required
                      {...invalidProps('company')}
                    />
                    <FieldError id={`${FIELD_ID.company}-error`} message={errors.company} />
                  </Field>

                  <Field className="gap-1.5" data-invalid={errors.email ? true : undefined}>
                    <FieldLabel htmlFor={FIELD_ID.email}>
                      {tI18nHardcoded.raw(
                        'autoFeaturesContactDemoQualifierModalJsxTextWorkEmailc15a71d1',
                      )}
                    </FieldLabel>
                    <Input
                      id={FIELD_ID.email}
                      type="email"
                      inputMode="email"
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        clearError('email');
                      }}
                      placeholder={tI18nHardcoded.raw(
                        'autoFeaturesContactDemoQualifierModalJsxAttrPlaceholderYouCompanyee6aa000',
                      )}
                      size="md"
                      autoComplete="email"
                      maxLength={254}
                      required
                      {...invalidProps('email')}
                    />
                    <FieldError id={`${FIELD_ID.email}-error`} message={errors.email} />
                  </Field>

                  <Field className="gap-1.5">
                    <FieldLabel htmlFor="dq-size" className="gap-1.5">
                      {tI18nHardcoded.raw(
                        'autoFeaturesContactDemoQualifierModalJsxTextCompanySizee13e1fef',
                      )}
                      <span className="text-muted-foreground font-normal">
                        {tI18nHardcoded.raw('i18nComplete.text0059798b7f70')}
                      </span>
                    </FieldLabel>
                    <Select
                      value={size ?? undefined}
                      onValueChange={(value) =>
                        setSize(COMPANY_SIZES.find((s) => s === value) ?? 'unspecified')
                      }
                    >
                      <SelectTrigger id="dq-size" variant="outline" size="md" className="w-full">
                        <SelectValue
                          placeholder={tI18nHardcoded.raw(
                            'autoFeaturesContactDemoQualifierModalJsxAttrPlaceholderSelectCompanya2ad2a30',
                          )}
                        />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="unspecified">{tWorking('skipSize')}</SelectItem>
                        {COMPANY_SIZES.map((value) => (
                          <SelectItem key={value} value={value}>
                            {value} {tI18nHardcoded.raw('i18nComplete.textc49de3d265fb')}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                </div>

                <Field className="gap-1.5">
                  <FieldLabel htmlFor="dq-goal" className="gap-1.5">
                    {tWorking('goal')}
                  </FieldLabel>
                  <Textarea
                    id="dq-goal"
                    value={goal}
                    onChange={(e) => {
                      setGoal(e.target.value);
                      clearError('goal');
                    }}
                    placeholder={tWorking('goalPlaceholder')}
                    rows={3}
                    maxLength={1000}
                    required
                    className="resize-none"
                    {...invalidProps('goal')}
                  />
                  <FieldError id={`${FIELD_ID.goal}-error`} message={errors.goal} />
                </Field>
              </FieldGroup>
            </ModalBody>

            <div className="flex flex-col gap-3 px-6 pt-6 pb-6">
              {submitError && (
                <p role="alert" className="text-destructive text-xs">
                  {tWorking('saveError')}
                </p>
              )}
              <Button
                type="submit"
                size="lg"
                disabled={submitting}
                aria-busy={submitting || undefined}
                className="group/cta w-full"
              >
                {submitting ? (
                  <>
                    <Loading />
                    {tI18nHardcoded.raw(
                      'autoFeaturesContactDemoQualifierModalJsxTextSendingb5b0a82a',
                    )}
                  </>
                ) : (
                  <>
                    {tWorking('submit')}
                    <ArrowRight className="transition-transform duration-(--duration-fast) ease-out group-hover/cta:translate-x-0.5 motion-reduce:transition-none" />
                  </>
                )}
              </Button>
              <p className="text-muted-foreground text-xs text-pretty">
                {tWorking('privacyNote')}{' '}
                <Link href="/legal?tab=privacy" className="underline underline-offset-4">
                  {tWorking('privacyLink')}
                </Link>
              </p>
            </div>
          </form>
        </ModalContent>
      )}
    </Modal>
  );
}
