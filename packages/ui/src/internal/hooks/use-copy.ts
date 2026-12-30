import { useCallback, useState } from 'react';

import { errorToast, successToast } from '../../primitives/toast';

const DEFAULT_DURATION = 1500;
const DEFAULT_SUCCESS_MESSAGE = 'Copied to clipboard';
const DEFAULT_ERROR_MESSAGE = 'Failed to copy to clipboard';

export type UseCopyOptions = {
  duration?: number;
  successMessage?: string;
  errorMessage?: string;
  toast?: boolean;
};

function resolveOptions(options?: UseCopyOptions | number) {
  const config = typeof options === 'number' ? { duration: options } : (options ?? {});

  return {
    duration: config.duration ?? DEFAULT_DURATION,
    successMessage: config.successMessage ?? DEFAULT_SUCCESS_MESSAGE,
    errorMessage: config.errorMessage ?? DEFAULT_ERROR_MESSAGE,
    toast: config.toast ?? true,
  };
}

async function write(text: string, html?: () => Promise<string>) {
  if (html && typeof ClipboardItem !== 'undefined' && navigator.clipboard.write) {
    try {
      // The write starts in the click; the HTML may come a moment later.
      const rich = html().then((markup) => new Blob([markup], { type: 'text/html' }));
      return await navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }), 'text/html': rich })]);
    } catch {
      // No formatted copy here: the words alone.
    }
  }
  await navigator.clipboard.writeText(text);
}

export function useCopy(options?: UseCopyOptions | number) {
  const { duration, successMessage, errorMessage, toast: showToast } = resolveOptions(options);
  const [copied, setCopied] = useState<boolean>(false);

  const copy = useCallback(
    /** `html`: the same words with their formatting, for a document or an email. A plain text box gets `text`. */
    async (text: string, html?: () => Promise<string>) => {
      try {
        await write(text, html);
        setCopied(true);
        setTimeout(() => setCopied(false), duration);
        if (showToast) successToast(successMessage);
        return true;
      } catch (err) {
        console.error('Failed to copy text: ', err);
        if (showToast) errorToast(errorMessage);
        return false;
      }
    },
    [duration, errorMessage, showToast, successMessage],
  );

  return {
    copied,
    copy,
  };
}
