import * as RNFS from '@dr.pogodin/react-native-fs';

export type TrackCachedListener = (channelCode: string, trackIndex: number) => void;

const listeners = new Set<TrackCachedListener>();
const CHANNELS_DIR = `${RNFS.DocumentDirectoryPath}/channels`;

function safeChannelCode(channelCode: string): string {
  const safe = channelCode.trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safe || safe !== channelCode.trim()) throw new Error('Invalid channel code.');
  return safe;
}

export function getChannelDir(channelCode: string): string {
  return `${CHANNELS_DIR}/${safeChannelCode(channelCode)}`;
}

export async function ensureChannelDir(channelCode: string): Promise<string> {
  const dir = getChannelDir(channelCode);
  await RNFS.mkdir(dir);
  return dir;
}

function trackIndexFromName(name: string): number | null {
  const match = /^(\d+)\.[a-zA-Z0-9]+$/.exec(name);
  if (!match) return null;
  const index = Number(match[1]);
  return Number.isSafeInteger(index) && index > 0 ? index : null;
}

async function getTrackEntries(channelCode: string) {
  const dir = getChannelDir(channelCode);
  if (!(await RNFS.exists(dir))) return [];
  return RNFS.readDir(dir);
}

export async function getTrackFilePath(channelCode: string, trackIndex: number): Promise<string | null> {
  if (!Number.isSafeInteger(trackIndex) || trackIndex < 1) return null;
  const dir = getChannelDir(channelCode);
  const entries = await getTrackEntries(channelCode);
  const match = entries.find(entry => {
    const matchName = /^(\d+)\.[a-zA-Z0-9]+$/.exec(entry.name);
    return !!matchName && Number(matchName[1]) === trackIndex && entry.isFile() && Number(entry.size) > 0;
  });
  return match ? `${dir}/${match.name}` : null;
}

export async function getSyncedIndices(channelCode: string): Promise<number[]> {
  const entries = await getTrackEntries(channelCode);
  const indices = await Promise.all(entries.filter(entry => entry.isFile() && Number(entry.size) > 0)
    .map(async entry => trackIndexFromName(entry.name)));
  return [...new Set(indices.filter((index): index is number => index !== null))].sort((a, b) => a - b);
}

async function sumFileBytes(path: string): Promise<number> {
  if (!(await RNFS.exists(path))) return 0;
  const entries = await RNFS.readDir(path);
  const bytes = await Promise.all(entries.map(entry => entry.isDirectory()
    ? sumFileBytes(entry.path)
    : Promise.resolve(Number(entry.size) || 0)));
  return bytes.reduce((total, size) => total + size, 0);
}

export async function getTotalCacheBytes(): Promise<number> {
  return sumFileBytes(CHANNELS_DIR);
}

export async function clearChannelCache(channelCode: string): Promise<void> {
  const dir = getChannelDir(channelCode);
  if (await RNFS.exists(dir)) await RNFS.unlink(dir);
}

export async function clearAllCache(): Promise<void> {
  if (await RNFS.exists(CHANNELS_DIR)) await RNFS.unlink(CHANNELS_DIR);
}

/** Subscribe to track files becoming available in a channel's local cache. */
export function onTrackCached(listener: TrackCachedListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Call after a complete, non-empty track file has been placed in the channel cache. */
export async function notifyTrackCached(channelCode: string, trackIndex: number): Promise<void> {
  if (!(await getTrackFilePath(channelCode, trackIndex))) return;
  listeners.forEach(listener => listener(channelCode, trackIndex));
}
