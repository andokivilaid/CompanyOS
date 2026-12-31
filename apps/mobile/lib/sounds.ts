import {
  createAudioPlayer,
  setAudioModeAsync,
  type AudioPlayer,
  type AudioSource,
} from 'expo-audio';
import { useSoundStore, type SoundEvent, type SoundPack } from '@/stores/sound-store';
import { resolveSoundAsset } from '@/lib/sounds-resolve';

// ---------------------------------------------------------------------------
// Bundled assets — the Kortix sound palette. Every event has its own file,
// no fallback needed.
// ---------------------------------------------------------------------------

const KORTIX_ASSETS: Record<SoundEvent, AudioSource> = {
  completion: require('@/assets/sounds/kortix/kortix_complete.wav'),
  notification: require('@/assets/sounds/kortix/kortix_attention.wav'),
  error: require('@/assets/sounds/kortix/kortix_error.wav'),
  send: require('@/assets/sounds/kortix/kortix_send.wav'),
};

function resolveAsset(pack: SoundPack, event: SoundEvent): AudioSource | null {
  return resolveSoundAsset(KORTIX_ASSETS, pack, event);
}

// ---------------------------------------------------------------------------
// Audio mode — call once before first playback so sounds work in silent mode
// on iOS and duck background audio instead of pausing it.
// ---------------------------------------------------------------------------

let audioModeConfigured = false;
let audioGeneration = 0;

async function ensureAudioMode() {
  if (audioModeConfigured) return;
  try {
    await setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: false,
      interruptionMode: 'duckOthers',
    });
    audioModeConfigured = true;
  } catch {
    // non-fatal — sounds may still work
  }
}

// ---------------------------------------------------------------------------
// Pooled playback — reuse at most one native AudioPlayer per `SoundEvent` and
// release idle or errored players automatically so interrupted playback never
// leaks AVPlayer / ExoPlayer instances.
// ---------------------------------------------------------------------------

const PLAYER_IDLE_RELEASE_MS = 10_000;

interface PooledPlayer {
  player: AudioPlayer;
  asset: AudioSource;
  releaseTimer: ReturnType<typeof setTimeout> | null;
}

const playerPool = new Map<SoundEvent, PooledPlayer>();

function releasePooledPlayer(event: SoundEvent) {
  const entry = playerPool.get(event);
  if (!entry) return;
  playerPool.delete(event);
  if (entry.releaseTimer) clearTimeout(entry.releaseTimer);
  try {
    entry.player.remove();
  } catch {
    // Ignore double-remove or invalidated native handle errors.
  }
}

function scheduleIdleRelease(event: SoundEvent, entry: PooledPlayer) {
  if (entry.releaseTimer) clearTimeout(entry.releaseTimer);
  entry.releaseTimer = setTimeout(() => {
    if (playerPool.get(event) === entry) {
      releasePooledPlayer(event);
    }
  }, PLAYER_IDLE_RELEASE_MS);
}

/**
 * Dictation takes over the iOS audio session (record category). Call when it
 * ends so the next sound sets the playback mode again and drops stale players.
 */
export function resetAudioMode() {
  audioGeneration += 1;
  audioModeConfigured = false;
  for (const event of Array.from(playerPool.keys())) {
    releasePooledPlayer(event);
  }
}

async function play(event: SoundEvent, asset: AudioSource, volume: number) {
  const generation = audioGeneration;
  await ensureAudioMode();
  if (generation !== audioGeneration) return;

  let entry = playerPool.get(event);
  if (entry && entry.asset !== asset) {
    releasePooledPlayer(event);
    entry = undefined;
  }

  if (entry) {
    try {
      entry.player.volume = volume;
      await entry.player.seekTo(0);
      // Re-check after awaiting: `resetAudioMode()` or a concurrent `play()`
      // may have removed or replaced this player while `seekTo(0)` ran.
      if (generation !== audioGeneration) return;
      if (playerPool.get(event) !== entry) {
        entry = undefined;
      } else {
        entry.player.play();
        scheduleIdleRelease(event, entry);
        return;
      }
    } catch {
      if (playerPool.get(event) === entry) {
        releasePooledPlayer(event);
      }
    }
  }

  if (generation !== audioGeneration) return;

  // Release any player inserted concurrently before replacing it in the pool.
  releasePooledPlayer(event);
  const player = createAudioPlayer(asset);
  const fresh: PooledPlayer = { player, asset, releaseTimer: null };
  playerPool.set(event, fresh);
  try {
    player.volume = volume;
    player.play();
    scheduleIdleRelease(event, fresh);
  } catch (err) {
    if (playerPool.get(event) === fresh) {
      releasePooledPlayer(event);
    } else {
      try {
        player.remove();
      } catch {
        // ignore
      }
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function playSound(event: SoundEvent) {
  const { preferences } = useSoundStore.getState();
  if (preferences.pack === 'off') return;
  if (preferences.events[event] === false) return;
  if (preferences.volume <= 0) return;

  const asset = resolveAsset(preferences.pack, event);
  if (!asset) return;

  try {
    await play(event, asset, preferences.volume);
  } catch {
    // Silently ignore playback errors
  }
}

export async function previewSound(event: SoundEvent) {
  const { preferences } = useSoundStore.getState();
  const pack = preferences.pack === 'off' ? 'kortix' : preferences.pack;
  const volume = Math.max(preferences.pack === 'off' ? 0.5 : preferences.volume, 0.2);

  const asset = resolveAsset(pack, event);
  if (!asset) return;

  try {
    await play(event, asset, volume);
  } catch {
    // Silently ignore playback errors
  }
}
