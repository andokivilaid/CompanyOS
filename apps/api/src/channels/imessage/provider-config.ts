import { config, imessageConfigured } from '../../config';
import { createLinqImessageProvider } from './provider-linq';
import { createLocalImessageProvider } from './provider-local';
import type { ImessageProvider } from './provider';

// replica-local: the configured adapter, built once from config.
let memo: { provider: ImessageProvider | null } | null = null;

/** The configured provider, or null when `imessageConfigured()` is false. Memoized per process. */
export function imessageProvider(): ImessageProvider | null {
  if (memo) return memo.provider;
  let provider: ImessageProvider | null = null;
  if (imessageConfigured()) {
    provider =
      config.IMESSAGE_PROVIDER === 'local'
        ? createLocalImessageProvider({
            secret: config.IMESSAGE_WEBHOOK_SECRET,
            outboxFile: config.IMESSAGE_LOCAL_OUTBOX_FILE || null,
          })
        : createLinqImessageProvider({
            apiUrl: config.IMESSAGE_API_URL,
            apiKey: config.IMESSAGE_PROVIDER_API_KEY,
            secret: config.IMESSAGE_WEBHOOK_SECRET,
            lineHandle: config.IMESSAGE_LINE_HANDLE,
          });
  }
  memo = { provider };
  return provider;
}
