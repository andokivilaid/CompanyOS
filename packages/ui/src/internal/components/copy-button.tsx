"use client";

import { Copy } from "../../icons/copy";
import { useTranslations } from "../../i18n";
import { cn } from "../../lib/utils";
import { SolidCheckIcon } from "../icons/solid-check-icon";
import { AnimatedCopyIcon } from "../../animated-copy-icon";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../primitives/button";
import Hint from "../../primitives/hint";
import { errorToast, successToast } from "../../primitives/toast";

export function CopyButton({
  code,
  className,
  size,
  hintSide = "bottom",
  label,
  variant,
}: {
  /** Read lazily when the source is held in an editor. */
  code: string | (() => string);
  /** The button's accessible name and hint. Defaults to "Copy code" / "Copy". */
  label?: string;
  className?: string;
  size?: "sm" | "md" | "lg";
  variant?: "secondary";
  hintSide?: "top" | "bottom" | "left" | "right";
}) {
  const tI18nComplete = useTranslations("hardcodedUi.i18nComplete");
  const copiedLabel = tI18nComplete.raw("text8d525e5f158b");
  const copyError = tI18nComplete.raw("text4cb23f3c3b90");
  const [copied, setCopied] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const copying = useRef(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  useEffect(() => () => clearTimeout(resetTimer.current), []);
  const sizeClasses = {
    sm: "size-6 rounded-md",
    md: "size-7",
    lg: "size-9",
  };
  const handleCopy = useCallback(async () => {
    if (copying.current) return;
    copying.current = true;
    clearTimeout(resetTimer.current);
    setCopied(false);
    setAnnouncement("");
    try {
      await navigator.clipboard.writeText(typeof code === "function" ? code() : code);
      setCopied(true);
      setAnnouncement(copiedLabel);
      successToast(copiedLabel);
      resetTimer.current = setTimeout(() => {
        setCopied(false);
        setAnnouncement("");
      }, 2000);
    } catch {
      setAnnouncement(copyError);
      errorToast(copyError);
    } finally {
      copying.current = false;
    }
  }, [code, copiedLabel, copyError]);

  const secondary = variant === "secondary";
  const Control = secondary ? Button : "button";

  return (
    <>
      <Hint
        label={copied ? copiedLabel : (label ?? tI18nComplete.raw("texte21f935f11d7"))}
        side={hintSide}
        align="center"
      >
        <Control
          {...(secondary && { variant, size: size === "sm" ? "icon-xs" : size === "lg" ? "icon-lg" : "icon" } as const)}
          type="button"
          onClick={handleCopy}
          aria-label={
            copied
              ? copiedLabel
              : (label ?? tI18nComplete.raw("text49a0053f3b0d"))
          }
          className={secondary ? cn("hit-area-3", className) : cn(
            "inline-flex items-center justify-center rounded-lg",
            "text-foreground hover:text-foreground hover:bg-muted-foreground/10",
            "cursor-pointer transition-colors",
            "hit-area-3 outline-none focus-visible:outline-none",
            className,
            sizeClasses[size ?? "md"],
          )}
        >
          <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
            <AnimatedCopyIcon copied={copied}>
              {copied ? (
                <SolidCheckIcon className="text-foreground size-4" />
              ) : (
                <Copy className="size-4" />
              )}
            </AnimatedCopyIcon>
          </span>
        </Control>
      </Hint>
      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {announcement}
      </span>
    </>
  );
}
