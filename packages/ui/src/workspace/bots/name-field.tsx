'use client';

import { useEffect, useRef } from 'react';

import { cn } from '../../lib/utils';

/** A name typed in place of itself. Enter or leaving it keeps the name, Escape does not (`null`). */
export function NameField({ name, label, maxLength, onDone, className }: { name: string; label: string; maxLength: number; onDone: (name: string | null) => void; className?: string }) {
  const field = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  // The menu that opened it hands its focus back first; the frame after belongs to the field, its name selected so typing replaces it.
  useEffect(() => {
    const frame = requestAnimationFrame(() => field.current?.select());
    return () => cancelAnimationFrame(frame);
  }, []);
  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(value);
  };
  return (
    <input
      ref={field}
      type="text"
      defaultValue={name}
      maxLength={maxLength}
      placeholder={label}
      aria-label={label}
      onBlur={(event) => finish(event.target.value.trim())}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key !== 'Enter' && event.key !== 'Escape') return;
        // The key ends here: Chrome hangs when its default action outlives the field this removes.
        event.preventDefault();
        finish(event.key === 'Enter' ? event.currentTarget.value.trim() : null);
      }}
      className={cn('text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-base outline-hidden', className)}
    />
  );
}
