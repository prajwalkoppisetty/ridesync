const downloadedUrls: string[] = [];

jest.mock('@dr.pogodin/react-native-fs', () => ({
  DocumentDirectoryPath: '/docs',
  exists: jest.fn(async () => false),
  mkdir: jest.fn(async () => undefined),
  unlink: jest.fn(async () => undefined),
  moveFile: jest.fn(async () => undefined),
  downloadFile: jest.fn((options: { fromUrl: string }) => {
    downloadedUrls.push(options.fromUrl);
    return {
      jobId: downloadedUrls.length,
      promise: Promise.resolve({ jobId: downloadedUrls.length, statusCode: 200, bytesWritten: 1024 }),
    };
  }),
  stopDownload: jest.fn(),
}));

jest.mock('../src/services/apiClient', () => ({
  getServerUrl: () => 'http://127.0.0.1:8000',
}));

jest.mock('../src/services/cacheManager', () => ({
  ensureChannelDir: jest.fn(async (code: string) => `/docs/channels/${code}`),
  getTrackFilePath: jest.fn(async (_code: string, idx: number) => (idx === 1 ? '/docs/channels/RD7X2K/1.mp3' : null)),
  notifyTrackCached: jest.fn(async () => undefined),
}));

import * as RNFS from '@dr.pogodin/react-native-fs';
import { notifyTrackCached } from '../src/services/cacheManager';
import { orderTracksByPriority, startOfflineManifestSync } from '../src/services/offlineSync';
import type { Manifest } from '../src/types/protocol';

beforeEach(() => {
  downloadedUrls.length = 0;
  jest.clearAllMocks();
});

test('prioritizes active track and next 2 tracks first', () => {
  const tracks = [1, 2, 3, 4, 5].map(i => ({ index: i, title: `Song ${i}`, duration_ms: 1000 }));
  expect(orderTracksByPriority(tracks, 3).map(t => t.index)).toEqual([3, 4, 5, 1, 2]);
});

test('skips cached tracks, downloads remaining atomically, and notifies cache', async () => {
  const manifest: Manifest = {
    version: 2,
    source_url: 'https://open.spotify.com/album/abc',
    playlist_name: 'Scene',
    tracks: [
      { index: 1, title: 'One', duration_ms: 1000, filename: '1.mp3' },
      { index: 2, title: 'Two', duration_ms: 1000, filename: '2.mp3' },
      { index: 3, title: 'Three', duration_ms: 1000, filename: '3.mp3' },
    ],
  };

  let lastProgress: any = null;
  await new Promise<void>(resolve => {
    startOfflineManifestSync('RD7X2K', manifest, 'jwt-token', 2, progress => {
      lastProgress = progress;
      if (!progress.running) resolve();
    });
  });

  expect(lastProgress?.done).toBe(3);
  expect(lastProgress?.failedIndices).toEqual([]);
  // Track 1 is already cached, so only tracks 2 and 3 are downloaded
  expect(downloadedUrls).toEqual([
    'http://127.0.0.1:8000/api/channels/RD7X2K/tracks/2?v=2',
    'http://127.0.0.1:8000/api/channels/RD7X2K/tracks/3?v=2',
  ]);
  expect(RNFS.moveFile).toHaveBeenCalledTimes(2);
  expect(notifyTrackCached).toHaveBeenCalledWith('RD7X2K', 2);
  expect(notifyTrackCached).toHaveBeenCalledWith('RD7X2K', 3);
});
