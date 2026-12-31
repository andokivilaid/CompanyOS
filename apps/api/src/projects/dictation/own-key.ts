/**
 * Dictation on the workspace's own Google API key, where Kortix's managed
 * speech does not serve. Google bills the key: nothing is charged and no
 * credit check applies. Audio and text are never stored or logged.
 */
import { GEMINI_DICTATION_MODEL, googleSpeechKey, GoogleSpeechError, transcribeWithGemini } from '../../llm-gateway/google-speech';
import { logger } from '../../lib/logger';
import type { DictationResult, DictationScope } from './transcribe';

/** Google takes 20 MB per request, and base64 adds a third. */
const MAX_BYTES = 14 * 1024 * 1024;
const TIMEOUT_MS = 90_000;
/** The clip's container, as Gemini names it. */
const GEMINI_MIME: Record<string, string> = {
  webm: 'audio/webm', ogg: 'audio/ogg', m4a: 'audio/m4a', mp3: 'audio/mp3', wav: 'audio/wav', flac: 'audio/flac',
};

export async function ownKeyDictationAvailable(scope: DictationScope): Promise<boolean> {
  return (await googleSpeechKey(scope, GEMINI_DICTATION_MODEL)) !== null;
}

/** The clip's words, or null when the person may use no Google API key here. */
export async function transcribeOnOwnKey(scope: DictationScope, audio: Blob, extension: string, signal?: AbortSignal): Promise<DictationResult | null> {
  const key = await googleSpeechKey(scope, GEMINI_DICTATION_MODEL);
  if (!key) return null;
  if (audio.size > MAX_BYTES) {
    return { ok: false, status: 413, code: 'audio_too_large', message: 'The recording is larger than 14 MB, the limit on your own Google key.' };
  }
  const started = performance.now();
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const text = await transcribeWithGemini(
      key,
      { data: new Uint8Array(await audio.arrayBuffer()), mime: GEMINI_MIME[extension] ?? 'audio/webm' },
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
    return { ok: true, text, seconds: 0, costUsd: 0, latencyMs: Math.round(performance.now() - started) };
  } catch (error) {
    if (!(error instanceof GoogleSpeechError)) throw error;
    logger.warn('[dictation] Google refused', { projectId: scope.projectId, status: error.status, bytes: audio.size });
    if (error.status === 429) {
      return { ok: false, status: 503, code: 'dictation_busy', message: 'Google is limiting your key right now. Try again in a few seconds.', retryAfterSeconds: 5 };
    }
    if (error.status === 401 || error.status === 403) {
      return { ok: false, status: 503, code: 'dictation_failed', message: 'Google refused your API key. Check the Google key in Models.' };
    }
    return { ok: false, status: 503, code: 'dictation_failed', message: 'Transcription failed. Try again.' };
  }
}
