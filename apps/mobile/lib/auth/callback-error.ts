export type CallbackError = {
  error: string;
  errorCode: string | null;
  errorDescription: string | null;
};

function decodeDescription(raw: string | null): string | null {
  if (!raw) return null;
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '));
  } catch {
    return raw.replace(/\+/g, ' ');
  }
}

function errorFrom(params: URLSearchParams): CallbackError | null {
  const error = params.get('error');
  if (!error) return null;
  return {
    error,
    errorCode: params.get('error_code'),
    errorDescription: decodeDescription(params.get('error_description')),
  };
}

/**
 * Provider or GoTrue error parameters from an auth callback URL (hash fragment
 * or query string).
 */
export function readCallbackError(url: string): CallbackError | null {
  try {
    const parsed = new URL(url);
    return (
      errorFrom(new URLSearchParams(parsed.hash.slice(1))) ?? errorFrom(parsed.searchParams)
    );
  } catch {
    return null;
  }
}
