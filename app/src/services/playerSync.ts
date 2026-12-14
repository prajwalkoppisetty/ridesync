import TrackPlayer, { type MediaItem } from '@rntp/player';
import { getSyncedIndices, getTrackFilePath, onTrackCached } from './cacheManager';
import type { Channel, Manifest, PlaybackState, RideUser } from '../types/protocol';

export type PlaybackControl = {
  track_index: number;
  state: 'playing' | 'paused';
  position_ms: number;
  preservePosition?: boolean;
};
export type PlayerSyncCallbacks = {
  send: (event: Record<string, unknown>) => boolean;
  estimatedServerNow: () => number;
  onStatus: (status: string) => void;
};

export function calculateTargetPosition(playback: PlaybackState, estimatedServerNow: number): number {
  return Math.max(0, playback.position_ms + (playback.state === 'playing'
    ? Math.max(0, estimatedServerNow - playback.updated_at_server_ms)
    : 0));
}

export function isDriftBeyondThreshold(localPosMs: number, targetPosMs: number, thresholdMs = 200): boolean {
  return Math.abs(localPosMs - targetPosMs) > thresholdMs;
}

function isSameManifest(a: Manifest | null, b: Manifest | null): boolean {
  if (!a || !b) return a === b;
  return a.version === b.version && a.playlist_name === b.playlist_name && a.tracks.length === b.tracks.length;
}

export function createPlayerSync(channel: Channel, user: RideUser, callbacks: PlayerSyncCallbacks) {
  let djId = channel.dj_id;
  let manifest: Manifest | null = null;
  let loadedManifestVersion: number | null = null;
  let currentPlayback: PlaybackState | null = null;
  let lastAppliedSeq = -1;
  let queuedTrackIndices: number[] = [];
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let queueSyncChain: Promise<void> = Promise.resolve();
  const queueIndexByTrack = new Map<number, number>();

  const rebuildQueueIndexMap = () => {
    queueIndexByTrack.clear();
    queuedTrackIndices.forEach((trackIndex, idx) => queueIndexByTrack.set(trackIndex, idx));
  };

  const syncHeartbeat = () => {
    if (user.id === djId && !closed) {
      if (!heartbeat) {
        heartbeat = setInterval(() => {
          if (!currentPlayback || currentPlayback.state !== 'playing' || !manifest || user.id !== djId) return;
          const active = TrackPlayer.getActiveMediaItem();
          const index = Number(active?.extras?.trackIndex ?? currentPlayback.track_index);
          callbacks.send({
            type: 'PLAYBACK_CONTROL',
            manifest_version: manifest.version,
            track_index: index,
            state: 'playing',
            position_ms: Math.round(TrackPlayer.getProgress().position * 1000),
          });
        }, 5_000);
      }
    } else if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
  };

  const setDjId = (nextDjId: string) => {
    djId = nextDjId;
    syncHeartbeat();
  };

  const sendStatus = async () => {
    if (!manifest) return;
    callbacks.send({
      type: 'SYNC_STATUS',
      manifest_version: manifest.version,
      synced_indices: await getSyncedIndices(channel.code),
      total: manifest.tracks.length,
    });
  };

  const performLoadQueue = async () => {
    if (!manifest || closed) return;
    const activeManifest = manifest;
    const available: { trackIndex: number; item: MediaItem }[] = [];
    for (const track of activeManifest.tracks) {
      const path = await getTrackFilePath(channel.code, track.index);
      if (!path) continue;
      available.push({
        trackIndex: track.index,
        item: {
          mediaId: `${channel.code}:${track.index}`,
          url: path.startsWith('/') ? `file://${path}` : path,
          title: track.title,
          artist: 'RideSync',
          duration: track.duration_ms > 0 ? track.duration_ms / 1000 : undefined,
          extras: { trackIndex: track.index },
        },
      });
    }

    const availableSet = new Set(available.map(entry => entry.trackIndex));
    const canIncrementallyUpdate =
      loadedManifestVersion === activeManifest.version
      && queuedTrackIndices.length > 0
      && queuedTrackIndices.every(idx => availableSet.has(idx));

    if (!canIncrementallyUpdate) {
      queuedTrackIndices = available.map(entry => entry.trackIndex);
      loadedManifestVersion = activeManifest.version;
      rebuildQueueIndexMap();
      TrackPlayer.setMediaItems(available.map(entry => entry.item));
    } else {
      const existingSet = new Set(queuedTrackIndices);
      for (const entry of available) {
        if (existingSet.has(entry.trackIndex)) continue;
        const insertAt = queuedTrackIndices.findIndex(idx => idx > entry.trackIndex);
        if (insertAt === -1) {
          if (typeof TrackPlayer.addMediaItem === 'function') TrackPlayer.addMediaItem(entry.item);
          else TrackPlayer.insertMediaItem?.(queuedTrackIndices.length, entry.item);
          queuedTrackIndices.push(entry.trackIndex);
        } else {
          if (typeof TrackPlayer.insertMediaItem === 'function') TrackPlayer.insertMediaItem(insertAt, entry.item);
          queuedTrackIndices.splice(insertAt, 0, entry.trackIndex);
        }
        existingSet.add(entry.trackIndex);
      }
      rebuildQueueIndexMap();
    }

    await sendStatus();
  };

  const loadQueue = () => {
    queueSyncChain = queueSyncChain.then(performLoadQueue).catch(() => undefined);
    return queueSyncChain;
  };

  const applyPlayback = async (playback: PlaybackState) => {
    if (closed || playback.track_index < 1) return;
    currentPlayback = playback;
    const queueIndex = queueIndexByTrack.get(playback.track_index);
    if (queueIndex === undefined) {
      await TrackPlayer.pause();
      callbacks.onStatus(`Waiting for track #${playback.track_index} locally...`);
      return;
    }

    const targetMediaId = `${channel.code}:${playback.track_index}`;
    const active = TrackPlayer.getActiveMediaItem();
    const switchedTrack = active?.mediaId !== targetMediaId;
    if (switchedTrack) {
      TrackPlayer.skipToIndex(queueIndex);
    }

    const targetPosMs = calculateTargetPosition(playback, callbacks.estimatedServerNow());
    if (switchedTrack) {
      if (targetPosMs > 250) TrackPlayer.seekTo(targetPosMs / 1000);
    } else {
      const localPosMs = TrackPlayer.getProgress().position * 1000;
      if (isDriftBeyondThreshold(localPosMs, targetPosMs)) {
        TrackPlayer.seekTo(targetPosMs / 1000);
      }
    }

    const isCurrentlyPlaying = typeof TrackPlayer.isPlaying === 'function' ? TrackPlayer.isPlaying() : null;
    if (playback.state === 'playing') {
      if (switchedTrack || isCurrentlyPlaying !== true) await TrackPlayer.play();
    } else if (isCurrentlyPlaying !== false) {
      await TrackPlayer.pause();
    }

    callbacks.onStatus(playback.state === 'playing' ? 'Playing synced local audio' : 'Playback paused');
  };

  const setManifest = async (next: Manifest | null) => {
    const unchanged = isSameManifest(manifest, next);
    manifest = next;
    if (!next) {
      queuedTrackIndices = [];
      loadedManifestVersion = null;
      queueIndexByTrack.clear();
      return;
    }
    if (!unchanged) {
      queuedTrackIndices = [];
      loadedManifestVersion = null;
    }
    await loadQueue();
    if (!unchanged && currentPlayback) await applyPlayback(currentPlayback);
  };

  const applyServerPlayback = async (playback: PlaybackState, senderId?: string) => {
    if (playback.seq <= lastAppliedSeq) return false;
    if (senderId === user.id && user.id === djId) {
      lastAppliedSeq = Math.max(lastAppliedSeq, playback.seq);
      currentPlayback = playback;
      return false;
    }
    lastAppliedSeq = Math.max(lastAppliedSeq, playback.seq);
    await applyPlayback(playback);
    return true;
  };

  const control = async (manifestVersion: number, action: PlaybackControl) => {
    if (user.id !== djId) return false;
    const sameTrackContinuation = action.preservePosition !== false
      && currentPlayback?.track_index === action.track_index
      && action.position_ms === 0
      && currentPlayback.state !== 'stopped';
    const next = {
      track_index: Math.max(1, action.track_index),
      state: action.state,
      position_ms: sameTrackContinuation ? Math.round(TrackPlayer.getProgress().position * 1000) : Math.max(0, action.position_ms),
    };
    const playback: PlaybackState = {
      ...next,
      seq: Math.max(0, lastAppliedSeq + 1),
      updated_at_server_ms: callbacks.estimatedServerNow(),
    };
    const sent = callbacks.send({ type: 'PLAYBACK_CONTROL', manifest_version: manifestVersion, ...next });
    if (sent) {
      currentPlayback = playback;
      await applyPlayback(playback);
    }
    return sent;
  };

  const seekBy = async (manifestVersion: number, deltaMs: number) => {
    const progressMs = Math.round(TrackPlayer.getProgress().position * 1000);
    const baseMs = currentPlayback ? calculateTargetPosition(currentPlayback, callbacks.estimatedServerNow()) : progressMs;
    return control(manifestVersion, {
      track_index: currentPlayback?.track_index ?? 1,
      state: currentPlayback?.state === 'playing' ? 'playing' : 'paused',
      position_ms: Math.max(0, baseMs + deltaMs),
      preservePosition: false,
    });
  };

  const seekToPosition = async (manifestVersion: number, positionMs: number) => {
    return control(manifestVersion, {
      track_index: currentPlayback?.track_index ?? 1,
      state: currentPlayback?.state === 'playing' ? 'playing' : 'paused',
      position_ms: Math.max(0, Math.round(positionMs)),
      preservePosition: false,
    });
  };

  const unsubscribe = onTrackCached(async (cachedChannel, trackIndex) => {
    if (cachedChannel !== channel.code) return;
    await loadQueue();
    if (currentPlayback?.track_index === trackIndex) await applyPlayback(currentPlayback);
  });

  syncHeartbeat();

  return {
    setDjId,
    setManifest,
    applySnapshot: async (snapshotManifest: Manifest | null, playback: PlaybackState) => {
      await setManifest(snapshotManifest);
      await applyServerPlayback(playback);
    },
    applyServerPlayback,
    control,
    seekBy,
    seekToPosition,
    stopPlayback: async () => {
      await TrackPlayer.pause();
      TrackPlayer.clear();
      queuedTrackIndices = [];
      loadedManifestVersion = null;
      queueIndexByTrack.clear();
      currentPlayback = null;
    },
    close: () => {
      closed = true;
      unsubscribe();
      if (heartbeat) clearInterval(heartbeat);
    },
    getLastAppliedSeq: () => lastAppliedSeq,
  };
}
