const mockCachedListeners = new Set<(channelCode: string, trackIndex: number) => Promise<void> | void>();
const mockCachedSet = new Set<number>([1]);

jest.mock('@rntp/player', () => ({
  __esModule: true,
  useProgress: jest.fn(() => ({ position: 0, duration: 100, buffered: 0, cached: 0 })),
  default: {
    pause: jest.fn(), play: jest.fn(), seekTo: jest.fn(), skipToIndex: jest.fn(),
    setMediaItems: jest.fn(), addMediaItem: jest.fn(), insertMediaItem: jest.fn(),
    clear: jest.fn(), isPlaying: jest.fn(() => false),
    getActiveMediaItem: jest.fn(() => ({ mediaId: 'ABC123:1' })),
    getProgress: jest.fn(() => ({ position: 1, duration: 100, buffered: 0, cached: 0 })),
  },
}));
jest.mock('../src/services/cacheManager', () => ({
  getSyncedIndices: jest.fn(async () => Array.from(mockCachedSet).sort((a, b) => a - b)),
  getTrackFilePath: jest.fn(async (_code: string, index: number) => (mockCachedSet.has(index) ? `/local/${index}.mp3` : null)),
  onTrackCached: jest.fn((listener: (channelCode: string, trackIndex: number) => Promise<void> | void) => {
    mockCachedListeners.add(listener);
    return () => mockCachedListeners.delete(listener);
  }),
}));

import TrackPlayer from '@rntp/player';
import { createPlayerSync, calculateTargetPosition, isDriftBeyondThreshold } from '../src/services/playerSync';
import { formatAudioTime } from '../src/components/AudioPlayerCard';
import type { PlaybackState } from '../src/types/protocol';

const base: PlaybackState = { seq: 1, track_index: 1, state: 'playing', position_ms: 1_000, updated_at_server_ms: 10_000 };
const channel = { code: 'ABC123', name: 'Ride', admin_id: 'dj', dj_id: 'dj', manifest_version: 1 };
const user = { id: 'rider', username: 'Rider' };

beforeEach(() => {
  jest.clearAllMocks();
  mockCachedSet.clear();
  mockCachedSet.add(1);
  mockCachedListeners.clear();
});

test('applies clock-adjusted position and uses a strict 200 ms drift threshold', () => {
  expect(calculateTargetPosition(base, 10_500)).toBe(1_500);
  expect(isDriftBeyondThreshold(1_300, 1_500)).toBe(false);
  expect(isDriftBeyondThreshold(1_299, 1_500)).toBe(true);
});

test('deduplicates sequence numbers and reports a clean wait for uncached tracks', async () => {
  const send = jest.fn(() => true);
  const onStatus = jest.fn();
  const sync = createPlayerSync(channel, user, { send, estimatedServerNow: () => 10_000, onStatus });
  await sync.setManifest({
    version: 1,
    source_url: '',
    playlist_name: 'Ride',
    tracks: [
      { index: 1, title: 'One', yt_id: '', duration_ms: 60_000 },
      { index: 2, title: 'Two', yt_id: '', duration_ms: 60_000 },
    ],
  });
  expect(await sync.applyServerPlayback(base)).toBe(true);
  expect(await sync.applyServerPlayback(base)).toBe(false);
  expect(TrackPlayer.play).toHaveBeenCalledTimes(1);
  expect(await sync.applyServerPlayback({ ...base, seq: 2, track_index: 2 })).toBe(true);
  expect(onStatus).toHaveBeenLastCalledWith('Waiting for track #2 locally...');
  sync.close();
});

test('appends newly cached tracks without resetting active queue via setMediaItems', async () => {
  const send = jest.fn(() => true);
  const sync = createPlayerSync(channel, user, { send, estimatedServerNow: () => 10_000, onStatus: jest.fn() });
  await sync.setManifest({
    version: 1,
    source_url: '',
    playlist_name: 'Ride',
    tracks: [
      { index: 1, title: 'One', yt_id: '', duration_ms: 60_000 },
      { index: 2, title: 'Two', yt_id: '', duration_ms: 60_000 },
    ],
  });
  expect(TrackPlayer.setMediaItems).toHaveBeenCalledTimes(1);

  mockCachedSet.add(2);
  for (const listener of mockCachedListeners) {
    await listener('ABC123', 2);
  }
  expect(TrackPlayer.setMediaItems).toHaveBeenCalledTimes(1);
  expect(TrackPlayer.addMediaItem).toHaveBeenCalledTimes(1);
  expect(TrackPlayer.addMediaItem).toHaveBeenCalledWith(expect.objectContaining({ mediaId: 'ABC123:2' }));
  sync.close();
});

test('updates DJ authority dynamically via setDjId and supports explicit seekToPosition(0)', async () => {
  const send = jest.fn(() => true);
  const sync = createPlayerSync(channel, user, { send, estimatedServerNow: () => 10_000, onStatus: jest.fn() });
  await sync.setManifest({
    version: 1,
    source_url: '',
    playlist_name: 'Ride',
    tracks: [{ index: 1, title: 'One', yt_id: '', duration_ms: 60_000 }],
  });
  expect(await sync.control(1, { track_index: 1, state: 'playing', position_ms: 0 })).toBe(false);
  sync.setDjId('rider');
  expect(await sync.control(1, { track_index: 1, state: 'playing', position_ms: 15_000 })).toBe(true);
  expect(await sync.seekToPosition(1, 0)).toBe(true);
  expect(send).toHaveBeenLastCalledWith({
    type: 'PLAYBACK_CONTROL', manifest_version: 1, track_index: 1, state: 'playing', position_ms: 0,
  });
  sync.close();
});

test('formats audio status timestamps cleanly', () => {
  expect(formatAudioTime(0)).toBe('0:00');
  expect(formatAudioTime(200)).toBe('3:20');
  expect(formatAudioTime(-5)).toBe('0:00');
});
