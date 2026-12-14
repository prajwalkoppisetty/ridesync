import * as RNFS from '@dr.pogodin/react-native-fs';
import { getServerUrl } from './apiClient';
import { ensureChannelDir, getTrackFilePath, notifyTrackCached } from './cacheManager';
import type { Manifest, ManifestTrack } from '../types/protocol';

export type OfflineSyncProgress = {
  manifestVersion: number;
  done: number;
  total: number;
  failedIndices: number[];
  activeTitle: string;
  running: boolean;
};

export type OfflineSyncHandle = {
  manifestVersion: number;
  cancel: () => void;
};

const MAX_CONCURRENCY = 3;

export function orderTracksByPriority(tracks: ManifestTrack[], activeTrackIndex: number): ManifestTrack[] {
  const priorityIndices = new Set([activeTrackIndex, activeTrackIndex + 1, activeTrackIndex + 2]);
  const prioritized = tracks.filter(track => priorityIndices.has(track.index));
  const remaining = tracks.filter(track => !priorityIndices.has(track.index));
  return [...prioritized, ...remaining];
}

function resolveTrackUrl(channelCode: string, manifestVersion: number, track: ManifestTrack): string {
  const base = getServerUrl();
  const path = track.download_url || `/api/channels/${encodeURIComponent(channelCode)}/tracks/${track.index}?v=${manifestVersion}`;
  return path.startsWith('http') ? path : `${base}${path}`;
}

async function safeUnlink(path: string): Promise<void> {
  try {
    if (await RNFS.exists(path)) await RNFS.unlink(path);
  } catch {
    // Ignore cleanup errors on transient partial files.
  }
}

/**
 * Download all manifest tracks into private channel storage (active + next 2 first),
 * notifying playerSync via notifyTrackCached as each file completes.
 */
export function startOfflineManifestSync(
  channelCode: string,
  manifest: Manifest,
  token: string,
  activeTrackIndex: number,
  onProgress: (progress: OfflineSyncProgress) => void,
): OfflineSyncHandle {
  let cancelled = false;
  const activeJobIds = new Set<number>();
  const activePartPaths = new Set<string>();
  const ordered = orderTracksByPriority(manifest.tracks, activeTrackIndex);
  const total = ordered.length;
  let done = 0;
  const failedIndices: number[] = [];

  const emit = (activeTitle: string, running: boolean) => {
    if (cancelled) return;
    onProgress({
      manifestVersion: manifest.version,
      done,
      total,
      failedIndices: [...failedIndices],
      activeTitle,
      running,
    });
  };

  const downloadOneWithRetry = async (dir: string, track: ManifestTrack): Promise<boolean> => {
    if (cancelled) return false;
    if (await getTrackFilePath(channelCode, track.index)) return true;

    const extMatch = /\.[a-zA-Z0-9]+$/.exec(track.filename || '');
    const ext = extMatch ? extMatch[0] : '.mp3';
    const partPath = `${dir}/.${track.index}.part`;
    const destPath = `${dir}/${track.index}${ext}`;
    const url = resolveTrackUrl(channelCode, manifest.version, track);

    for (let attempt = 0; attempt < 2; attempt++) {
      if (cancelled) return false;
      await safeUnlink(partPath);
      activePartPaths.add(partPath);
      const job = RNFS.downloadFile({
        fromUrl: url,
        toFile: partPath,
        headers: { Authorization: `Bearer ${token}` },
      });
      activeJobIds.add(job.jobId);
      try {
        const res = await job.promise;
        activeJobIds.delete(job.jobId);
        if (cancelled) {
          await safeUnlink(partPath);
          return false;
        }
        if (res.statusCode >= 200 && res.statusCode < 300 && res.bytesWritten > 0) {
          await safeUnlink(destPath);
          await RNFS.moveFile(partPath, destPath);
          activePartPaths.delete(partPath);
          await notifyTrackCached(channelCode, track.index);
          return true;
        }
      } catch {
        activeJobIds.delete(job.jobId);
      }
      await safeUnlink(partPath);
      activePartPaths.delete(partPath);
      if (attempt === 0 && !cancelled) {
        await new Promise<void>(resolve => setTimeout(resolve, 600));
      }
    }
    return false;
  };

  const run = async () => {
    if (total === 0) {
      emit('', false);
      return;
    }
    const dir = await ensureChannelDir(channelCode);
    emit(ordered[0]?.title || '', true);

    let cursor = 0;
    const worker = async () => {
      while (!cancelled) {
        const idx = cursor++;
        if (idx >= ordered.length) return;
        const track = ordered[idx];
        emit(track.title, true);
        const ok = await downloadOneWithRetry(dir, track);
        if (cancelled) return;
        if (ok) done += 1;
        else failedIndices.push(track.index);
        emit(track.title, true);
      }
    };

    const workers = Array.from({ length: Math.min(MAX_CONCURRENCY, total) }, () => worker());
    await Promise.all(workers);
    emit('', false);
  };

  void run().catch(() => emit('', false));

  return {
    manifestVersion: manifest.version,
    cancel() {
      cancelled = true;
      activeJobIds.forEach(jobId => {
        try {
          RNFS.stopDownload(jobId);
        } catch {
          // Ignore already-finished download jobs.
        }
      });
      activeJobIds.clear();
      activePartPaths.forEach(partPath => {
        void safeUnlink(partPath);
      });
      activePartPaths.clear();
    },
  };
}
