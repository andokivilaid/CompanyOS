/**
 * Which speech serves a session's voice call. The relay in the session's
 * sandbox (`packages/voice`) asks before each call and at each Gemini reconnect.
 *
 * - `managed`: Kortix's managed speech serves. The relay runs its own pipeline
 *   through the model proxy, as before.
 * - `gemini`: the workspace's own Google API key serves. The relay gets an
 *   ephemeral token for one Gemini Live session, never the key.
 * - `unavailable`: neither. `message` tells the caller what to do.
 */
import { authenticatePrincipal } from '../llm-gateway/hooks';
import {
  GEMINI_LIVE_MODEL,
  googleSpeechKey,
  GoogleSpeechError,
  managedSpeechServes,
  mintGeminiLiveToken,
} from '../llm-gateway/google-speech';
import { logger } from '../lib/logger';
import { TokenBucketRateLimiter } from '../shared/rate-limit';

export type VoiceLiveAnswer =
  | { engine: 'managed' }
  | { engine: 'gemini'; token: string; model: string; expires_at: string }
  | { engine: 'unavailable'; message: string };

export type VoiceLiveResult = { status: 200; answer: VoiceLiveAnswer } | { status: 401 } | { status: 429; retryAfterMs: number };

/** At most 20 answers per session per minute, per API replica: a call needs one, and one per reconnect. */
export const VOICE_LIVE_RATE = { limit: 20, windowMs: 60_000 } as const;
// replica-local: limit × API replicas. It stops a relay that loops, it is not a quota.
const limiter = new TokenBucketRateLimiter('voice_live');

const NO_KEY = 'Voice calls need a Google Gemini API key. Add one in Models, then call again.';

export async function voiceLive(input: { token: string; sessionId: string }): Promise<VoiceLiveResult> {
  const limited = limiter.check(input.sessionId, VOICE_LIVE_RATE);
  if (!limited.allowed) return { status: 429, retryAfterMs: limited.retryAfterMs ?? VOICE_LIVE_RATE.windowMs };
  const principal = await authenticatePrincipal(input.token);
  if (!principal) return { status: 401 };
  if (await managedSpeechServes(principal)) return { status: 200, answer: { engine: 'managed' } };
  const key = await googleSpeechKey(principal, GEMINI_LIVE_MODEL);
  if (!key) return { status: 200, answer: { engine: 'unavailable', message: NO_KEY } };
  try {
    const live = await mintGeminiLiveToken(key);
    return { status: 200, answer: { engine: 'gemini', token: live.token, model: live.model, expires_at: live.expiresAt } };
  } catch (error) {
    if (!(error instanceof GoogleSpeechError)) throw error;
    logger.warn('[voice-live] Google gave no token', { sessionId: input.sessionId, status: error.status });
    const refusedKey = error.status === 400 || error.status === 401 || error.status === 403;
    return {
      status: 200,
      answer: {
        engine: 'unavailable',
        message: refusedKey
          ? 'Google refused the Gemini API key. Check the Google key in Models, then call again.'
          : 'Google Gemini did not start the call. Try again in a minute.',
      },
    };
  }
}
