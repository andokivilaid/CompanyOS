'use client';

import { Field, FieldLabel } from '@kortix/ui/field';
import { Input } from '@kortix/ui/input';
import { ArrowRightIcon } from '@phosphor-icons/react';
import { useId, useRef, useState, useSyncExternalStore } from 'react';

import { MarketingButton } from '@/features/marketing/kit/marketing-button';

import { bookingEmailError } from './demo-booking';
import { useWorkingSessionCopy } from './working-session-copy';

// A server-rendered form has no submit handler until hydration. Do not let
// an early Enter or click turn the email field into a native navigation.
const subscribeToHydration = () => () => {};

/** The first booking step. `onSubmit` gets a trimmed company address, never a personal one. */
export function WorkEmailForm({
  submitLabel,
  onSubmit,
}: {
  submitLabel: string;
  onSubmit: (email: string) => void;
}) {
  const t = useWorkingSessionCopy();
  const id = useId();
  const emailInput = useRef<HTMLInputElement>(null);
  const hydrated = useSyncExternalStore(
    subscribeToHydration,
    () => true,
    () => false,
  );
  const [error, setError] = useState<ReturnType<typeof bookingEmailError>>(null);

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        const input = emailInput.current;
        if (!input) return;
        // Read the field, not React state: text typed before hydration is only in the DOM.
        const found = input.validity.valid ? bookingEmailError(input.value) : 'errorEmail';
        if (found) {
          setError(found);
          input.focus();
          return;
        }
        onSubmit(input.value.trim());
      }}
    >
      <Field className="min-w-0 gap-2" data-invalid={error ? true : undefined}>
        <FieldLabel htmlFor={id}>{t('email')}</FieldLabel>
        <div className="flex flex-wrap gap-2.5">
          <Input
            id={id}
            ref={emailInput}
            type="email"
            autoComplete="email"
            maxLength={254}
            required
            onChange={() => setError(null)}
            className="h-10 w-full sm:w-56"
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${id}-error` : undefined}
          />
          <MarketingButton type="submit" disabled={!hydrated} size="md" className="w-full sm:w-auto">
            {submitLabel}
            <ArrowRightIcon aria-hidden />
          </MarketingButton>
        </div>
        {error && (
          <p id={`${id}-error`} role="alert" className="text-destructive text-xs">
            {t(error)}
          </p>
        )}
      </Field>
    </form>
  );
}
