import { beforeEach, describe, expect, mock, test } from 'bun:test';

type FakePlayer = {
  id: number;
  volume: number;
  played: number;
  removed: boolean;
  playedAfterRemove: boolean;
  seekTo: (seconds: number) => Promise<void>;
  play: () => void;
  remove: () => void;
};

let players: FakePlayer[] = [];
let nextPlayerId = 1;
let audioModeGate: Promise<void> = Promise.resolve();
let seekGate: (() => Promise<void>) | null = null;

mock.module('expo-audio', () => ({
  setAudioModeAsync: async () => {
    await audioModeGate;
  },
  createAudioPlayer: () => {
    const player: FakePlayer = {
      id: nextPlayerId++,
      volume: 1,
      played: 0,
      removed: false,
      playedAfterRemove: false,
      seekTo: async () => {
        if (seekGate) await seekGate();
      },
      play: () => {
        if (player.removed) player.playedAfterRemove = true;
        player.played += 1;
      },
      remove: () => {
        player.removed = true;
      },
    };
    players.push(player);
    return player;
  },
}));

mock.module('@/stores/sound-store', () => ({
  useSoundStore: {
    getState: () => ({
      preferences: {
        pack: 'kortix',
        volume: 0.8,
        events: { completion: true, notification: true, error: true, send: true },
      },
    }),
  },
}));

mock.module('@/assets/sounds/kortix/kortix_complete.wav', () => ({ default: 'complete.wav' }));
mock.module('@/assets/sounds/kortix/kortix_attention.wav', () => ({ default: 'attention.wav' }));
mock.module('@/assets/sounds/kortix/kortix_error.wav', () => ({ default: 'error.wav' }));
mock.module('@/assets/sounds/kortix/kortix_send.wav', () => ({ default: 'send.wav' }));

const { playSound, resetAudioMode } = await import('./sounds');

beforeEach(() => {
  resetAudioMode();
  players = [];
  nextPlayerId = 1;
  audioModeGate = Promise.resolve();
  seekGate = null;
});

describe('lib/sounds concurrent lifecycle safety', () => {
  test('does not call play() on a player removed by resetAudioMode() while seekTo(0) is in flight', async () => {
    await playSound('send');
    expect(players).toHaveLength(1);
    const first = players[0]!;

    let finishSeek: () => void = () => {};
    seekGate = () =>
      new Promise<void>((resolve) => {
        finishSeek = resolve;
      });

    const secondPlay = playSound('send');
    await Promise.resolve();
    resetAudioMode();
    expect(first.removed).toBe(true);

    finishSeek();
    await secondPlay;
    expect(first.playedAfterRemove).toBe(false);
  });

  test('overlapping playSound calls that both create a player release the overwritten one instead of leaking it', async () => {
    await playSound('completion');
    expect(players).toHaveLength(1);

    let failSeek: (err: Error) => void = () => {};
    const seekPromise = new Promise<void>((_resolve, reject) => {
      failSeek = reject;
    });
    seekGate = () => seekPromise;

    const p1 = playSound('completion');
    const p2 = playSound('completion');
    failSeek(new Error('seek failed'));
    await Promise.all([p1, p2]);

    // First pooled player was removed on seek error, and p2 released p1's newly
    // created player before replacing it in the pool.
    expect(players).toHaveLength(3);
    expect(players[0]!.removed).toBe(true);
    expect(players[1]!.removed).toBe(true);
    expect(players[2]!.removed).toBe(false);
  });
});
