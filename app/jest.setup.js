jest.mock('@rntp/player', () => ({
  __esModule: true,
  useProgress: jest.fn(() => ({ position: 0, duration: 0, buffered: 0, cached: 0 })),
  default: {
    setupPlayer: jest.fn(), registerPlaybackSession: jest.fn(),
    play: jest.fn(), pause: jest.fn(), seekTo: jest.fn(), skipToIndex: jest.fn(),
    setMediaItems: jest.fn(), addMediaItem: jest.fn(), insertMediaItem: jest.fn(),
    clear: jest.fn(), isPlaying: jest.fn(() => false),
    getActiveMediaItem: jest.fn(() => null), getProgress: jest.fn(() => ({ position: 0, duration: 0, buffered: 0, cached: 0 })),
  },
}));

jest.mock('@dr.pogodin/react-native-fs', () => ({
  DocumentDirectoryPath: '/mock-documents',
  exists: jest.fn(async () => false),
  mkdir: jest.fn(async () => undefined),
  readDir: jest.fn(async () => []),
  unlink: jest.fn(async () => undefined),
  copyFile: jest.fn(async () => undefined),
}));
