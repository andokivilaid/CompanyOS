/**
 * A still from a video, for its tile in the chat. One at a time: a player per
 * tile at once would stall the scroll. Only the bytes the frame needs are read.
 * Kept per file, so a chat that scrolls back does not ask again; null when the
 * device cannot make one, and the tile then stands without a picture.
 */
import { createVideoPlayer, type VideoPlayer, type VideoSource, type VideoThumbnail } from 'expo-video';

const LOAD_TIMEOUT_MS = 12_000;
const MAX_POSTERS = 24;

const posters = new Map<string, Promise<VideoThumbnail | null>>();
const made = new Map<string, VideoThumbnail>();
let queue: Promise<unknown> = Promise.resolve();

function ready(player: VideoPlayer): Promise<void> {
  return new Promise((resolve, reject) => {
    if (player.status === 'readyToPlay') return resolve();
    const done = (finish: () => void) => {
      clearTimeout(timer);
      subscription.remove();
      finish();
    };
    const timer = setTimeout(() => done(() => reject(new Error('timeout'))), LOAD_TIMEOUT_MS);
    const subscription = player.addListener('statusChange', ({ status }) => {
      if (status === 'readyToPlay') done(resolve);
      if (status === 'error') done(() => reject(new Error('unplayable')));
    });
  });
}

async function makePoster(request: () => Promise<VideoSource>): Promise<VideoThumbnail | null> {
  let player: VideoPlayer | null = null;
  try {
    player = createVideoPlayer(await request());
    player.muted = true;
    await ready(player);
    // Not the first frame: a clip often opens on black.
    const at = Math.min(1, (player.duration || 0) / 2);
    const [still] = await player.generateThumbnailsAsync(at, { maxWidth: 720 });
    return still ?? null;
  } catch {
    return null;
  } finally {
    player?.release();
  }
}

export function videoPoster(key: string, request: () => Promise<VideoSource>): Promise<VideoThumbnail | null> {
  const known = posters.get(key);
  if (known) return known;
  const poster = queue.then(() => makePoster(request));
  queue = poster;
  posters.set(key, poster);
  // A failure is not kept: a sandbox that was asleep may answer the next time.
  void poster.then((still) => {
    if (!still) posters.delete(key);
    else if (posters.has(key)) made.set(key, still);
  });
  if (posters.size > MAX_POSTERS) {
    const oldest = posters.keys().next().value!;
    posters.delete(oldest);
    made.delete(oldest);
  }
  return poster;
}

/** The still a tile already shows: what the full view holds until the video draws. */
export const madePoster = (key: string): VideoThumbnail | undefined => made.get(key);
