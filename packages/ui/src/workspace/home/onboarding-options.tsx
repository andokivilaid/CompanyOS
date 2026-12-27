"use client";

import type { OnboardingUseCase } from "@kortix/sdk";
import {
  CalculatorIcon,
  CodeIcon,
  DotsThreeIcon,
  HandshakeIcon,
  type Icon,
  LifebuoyIcon,
  MegaphoneIcon,
  PenNibIcon,
  RocketLaunchIcon,
  UsersThreeIcon,
} from "@phosphor-icons/react";

import { cn } from "../../internal/lib/utils";
import { SessionDotMatrix } from "../../primitives/dot-matrix/session-dot-matrix";

/** Each use case's mark in the one-click list. */
export const USE_CASE_ICONS: Record<OnboardingUseCase, Icon> = {
  founder: RocketLaunchIcon,
  engineering: CodeIcon,
  product_design: PenNibIcon,
  sales: HandshakeIcon,
  marketing: MegaphoneIcon,
  support: LifebuoyIcon,
  finance_ops: CalculatorIcon,
  hr_recruiting: UsersThreeIcon,
  other: DotsThreeIcon,
};

/**
 * The answers to one setup question, one click each: the workspace setup's
 * use case, and the questions before the trial Checkout (apps/web
 * `signup-questions.tsx`). `saving` names the answer being written; the rest
 * wait for it.
 */
export function OnboardingOptions<Id extends string>({
  label,
  options,
  value,
  saving = null,
  disabled = false,
  onPick,
}: {
  /** The question, for a screen reader. */
  label: string;
  options: readonly { id: Id; label: string; mark: Icon }[];
  value?: Id;
  saving?: Id | null;
  /** No answer can be picked now. */
  disabled?: boolean;
  onPick: (id: Id) => void;
}) {
  return (
    <div role="group" aria-label={label} className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {options.map(({ id, label: text, mark: Mark }) => (
        <button
          key={id}
          type="button"
          aria-pressed={value === id}
          aria-busy={saving === id || undefined}
          disabled={disabled || saving !== null}
          onClick={() => onPick(id)}
          className={cn(
            "bg-popover text-foreground hover:bg-accent flex h-12 items-center gap-3 rounded-lg border px-4 text-left text-sm transition-colors duration-fast disabled:opacity-60",
            "focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none",
            value === id && "border-foreground",
          )}
        >
          {saving === id ? (
            <SessionDotMatrix size={14} className="shrink-0" />
          ) : (
            <Mark className="text-muted-foreground size-4 shrink-0" />
          )}
          <span className="min-w-0 truncate">{text}</span>
        </button>
      ))}
    </div>
  );
}
