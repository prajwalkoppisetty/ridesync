const mockFsState = { entries: [] as any[], paths: new Map<string, number>() };

jest.mock('@dr.pogodin/react-native-fs', () => ({
  DocumentDirectoryPath: '/docs',
  exists: jest.fn(async (path: string) => mockFsState.paths.has(path) || path === '/docs/channels' || mockFsState.entries.some(entry => entry.parent === path)),
  mkdir: jest.fn(async () => undefined),
  readDir: jest.fn(async (path: string) => mockFsState.entries.filter(entry => entry.parent === path).map(({ parent, ...entry }) => entry)),
  unlink: jest.fn(async (path: string) => { mockFsState.paths.delete(path); }),
}));

import { clearAllCache, getChannelDir, getSyncedIndices, getTotalCacheBytes, getTrackFilePath, notifyTrackCached, onTrackCached } from '../src/services/cacheManager';

beforeEach(() => { mockFsState.entries = []; mockFsState.paths.clear(); });

test('uses a safe channel directory and finds non-empty, zero-padded files', async () => {
  expect(getChannelDir('RD7X2K')).toBe('/docs/channels/RD7X2K');
  mockFsState.entries = [
    { name: '001.mp3', path: '/docs/channels/RD7X2K/001.mp3', size: 20, parent: '/docs/channels/RD7X2K', isFile: () => true, isDirectory: () => false },
    { name: '2.m4a', path: '/docs/channels/RD7X2K/2.m4a', size: 0, parent: '/docs/channels/RD7X2K', isFile: () => true, isDirectory: () => false },
  ];
  expect(await getTrackFilePath('RD7X2K', 1)).toBe('/docs/channels/RD7X2K/001.mp3');
  expect(await getTrackFilePath('RD7X2K', 2)).toBeNull();
  expect(await getSyncedIndices('RD7X2K')).toEqual([1]);
});

test('counts nested cache bytes and notifies subscribers only for a cached file', async () => {
  mockFsState.entries = [
    { name: 'RD7X2K', path: '/docs/channels/RD7X2K', size: 0, parent: '/docs/channels', isFile: () => false, isDirectory: () => true },
    { name: '1.mp3', path: '/docs/channels/RD7X2K/1.mp3', size: 42, parent: '/docs/channels/RD7X2K', isFile: () => true, isDirectory: () => false },
  ];
  mockFsState.paths.set('/docs/channels/RD7X2K', 0);
  mockFsState.paths.set('/docs/channels/RD7X2K/1.mp3', 42);
  const listener = jest.fn();
  const unsubscribe = onTrackCached(listener);
  await notifyTrackCached('RD7X2K', 1);
  expect(listener).toHaveBeenCalledWith('RD7X2K', 1);
  expect(await getTotalCacheBytes()).toBe(42);
  unsubscribe();
  await clearAllCache();
});
