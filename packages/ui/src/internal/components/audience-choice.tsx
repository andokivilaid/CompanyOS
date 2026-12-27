'use client';

import { useId, type ReactNode } from 'react';

import { FieldLabel } from '../../primitives/field';
import { RadioGroup, RadioGroupItem } from '../../primitives/radio-group';

export interface AudienceOption<T extends string> {
  value: T;
  label: ReactNode;
  /** At most one line. */
  description?: ReactNode;
  disabled?: boolean;
}

/**
 * The one "who may use or open this" choice: a labelled radio group of cards,
 * least shared first, and under it whatever the choice needs. Every access
 * dialog and form renders this. A surface offers only what its API can store.
 */
export function AudienceChoice<T extends string>({
  label,
  labelHidden = false,
  options,
  value,
  onChange,
  disabled = false,
  note,
  idPrefix,
  children,
}: {
  label: ReactNode;
  /** The dialog's title already asks the question: keep the label for screen readers only. */
  labelHidden?: boolean;
  options: readonly AudienceOption<T>[];
  value: T;
  onChange: (next: T) => void;
  disabled?: boolean;
  /** One line under the options, such as why some of them are off. */
  note?: ReactNode;
  /** Option ids are `{idPrefix}-{value}`. */
  idPrefix?: string;
  children?: ReactNode;
}) {
  const generated = useId();
  const id = idPrefix ?? generated;
  const labelId = `${generated}-label`;
  const noteId = `${generated}-note`;
  return (
    <div className="space-y-2">
      <FieldLabel id={labelId} className={labelHidden ? 'sr-only' : undefined}>
        {label}
      </FieldLabel>
      <RadioGroup
        aria-labelledby={labelId}
        aria-describedby={note ? noteId : undefined}
        value={value}
        onValueChange={(next) => onChange(next as T)}
        className="space-y-2"
      >
        {options.map((option) => (
          <RadioGroupItem
            key={option.value}
            value={option.value}
            id={`${id}-${option.value}`}
            label={option.label}
            description={option.description}
            size="lg"
            variant="outline"
            disabled={disabled || option.disabled}
          />
        ))}
      </RadioGroup>
      {note ? (
        <p id={noteId} className="text-muted-foreground text-xs">
          {note}
        </p>
      ) : null}
      {children}
    </div>
  );
}
