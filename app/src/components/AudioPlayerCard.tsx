import React, { useMemo, useRef, useState } from 'react';
import { PanResponder, Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import { useProgress } from '@rntp/player';
import type { OfflineSyncProgress } from '../services/offlineSync';
import type { Manifest, ManifestTrack, PlaybackState } from '../types/protocol';
import { colors, radii } from '../theme';
import { Eyebrow } from '../ui';

export function formatAudioTime(totalSeconds: number): string {
  const clamped = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function PlayIcon() {
  return <View style={styles.playTriangle} />;
}

function PauseIcon() {
  return (
    <View style={styles.pauseBars}>
      <View style={styles.pauseBar} />
      <View style={styles.pauseBar} />
    </View>
  );
}

function PrevIcon({ color }: { color: string }) {
  return (
    <View style={styles.skipIcon}>
      <View style={[styles.skipBar, { backgroundColor: color }]} />
      <View style={[styles.skipLeftTri, { borderRightColor: color }]} />
    </View>
  );
}

function NextIcon({ color }: { color: string }) {
  return (
    <View style={styles.skipIcon}>
      <View style={[styles.skipRightTri, { borderLeftColor: color }]} />
      <View style={[styles.skipBar, { backgroundColor: color }]} />
    </View>
  );
}

export function AudioPlayerCard({
  manifest,
  playback,
  currentTrack,
  trackCount,
  isDj,
  djName,
  offlineProgress,
  statusMessage,
  onSyncOffline,
  onPlayPause,
  onPrev,
  onNext,
  onSeekBy,
  onSeekTo,
}: {
  manifest: Manifest | null;
  playback: PlaybackState;
  currentTrack?: ManifestTrack;
  trackCount: number;
  isDj: boolean;
  djName: string;
  offlineProgress: OfflineSyncProgress | null;
  statusMessage: string;
  onSyncOffline: () => void;
  onPlayPause: () => void;
  onPrev: () => void;
  onNext: () => void;
  onSeekBy: (deltaMs: number) => void;
  onSeekTo: (positionMs: number) => void;
}) {
  const progress = useProgress(0.5);
  const [barWidth, setBarWidth] = useState(0);
  const [scrubFraction, setScrubFraction] = useState<number | null>(null);
  const barWidthRef = useRef(0);
  const scrubFractionRef = useRef<number | null>(null);
  const totalSecRef = useRef(0);
  const onSeekToRef = useRef(onSeekTo);

  const fallbackDurationSec = currentTrack && currentTrack.duration_ms > 0 ? currentTrack.duration_ms / 1000 : 0;
  const totalSec = progress.duration > 0 ? progress.duration : fallbackDurationSec;
  totalSecRef.current = totalSec;
  onSeekToRef.current = onSeekTo;
  const livePosSec = progress.position > 0 || playback.state === 'playing'
    ? progress.position
    : playback.position_ms / 1000;
  const clampedPosSec = totalSec > 0 ? Math.min(totalSec, Math.max(0, livePosSec)) : Math.max(0, livePosSec);
  const displaySec = scrubFraction !== null && totalSec > 0 ? scrubFraction * totalSec : clampedPosSec;
  const fillFraction = scrubFraction !== null
    ? scrubFraction
    : totalSec > 0
      ? Math.min(1, Math.max(0, clampedPosSec / totalSec))
      : 0;

  const canControl = isDj && Boolean(manifest);
  const canScrub = canControl && totalSec > 0;
  const waitingLocally = statusMessage.startsWith('Waiting for track #');
  const isPlaying = playback.state === 'playing';

  const statusMeta = useMemo(() => {
    if (!manifest) return { label: 'IDLE', dot: '#78716C', text: '#BDB7B1', bg: 'rgba(255,255,255,0.08)' };
    if (waitingLocally) return { label: 'SYNCING TRACK', dot: '#F3B68D', text: '#F3B68D', bg: 'rgba(243,182,141,0.14)' };
    if (isPlaying) return { label: 'LIVE · PLAYING', dot: '#6EE7B7', text: '#A9D6B9', bg: 'rgba(110,231,183,0.14)' };
    return { label: 'PAUSED', dot: '#D96B43', text: '#F6C3AF', bg: 'rgba(217,107,67,0.16)' };
  }, [manifest, waitingLocally, isPlaying]);

  const offlineLabel = offlineProgress
    ? offlineProgress.running
      ? `Syncing ${offlineProgress.done}/${offlineProgress.total}`
      : offlineProgress.failedIndices.length
        ? `Retry sync (${offlineProgress.done}/${offlineProgress.total})`
        : `Cached ${offlineProgress.done}/${offlineProgress.total}`
    : 'Sync offline';

  const syncPercent = offlineProgress && offlineProgress.total > 0
    ? Math.min(100, Math.round((offlineProgress.done / offlineProgress.total) * 100))
    : 0;

  const toFraction = (locationX: number) => {
    const width = barWidthRef.current;
    if (width <= 0) return 0;
    return Math.min(1, Math.max(0, locationX / width));
  };

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: evt => {
        const next = toFraction(evt.nativeEvent.locationX);
        scrubFractionRef.current = next;
        setScrubFraction(next);
      },
      onPanResponderMove: evt => {
        const next = toFraction(evt.nativeEvent.locationX);
        scrubFractionRef.current = next;
        setScrubFraction(next);
      },
      onPanResponderRelease: () => {
        const finalFraction = scrubFractionRef.current;
        scrubFractionRef.current = null;
        setScrubFraction(null);
        if (finalFraction !== null && totalSecRef.current > 0) {
          onSeekToRef.current(Math.round(finalFraction * totalSecRef.current * 1000));
        }
      },
      onPanResponderTerminate: () => {
        scrubFractionRef.current = null;
        setScrubFraction(null);
      },
    }),
  ).current;

  const onBarLayout = (evt: LayoutChangeEvent) => {
    const width = evt.nativeEvent.layout.width;
    barWidthRef.current = width;
    setBarWidth(width);
  };

  return (
    <View style={styles.card}>
      <View style={styles.headerRow}>
        <View style={styles.headerLeft}>
          <Eyebrow>SHARED PLAYBACK</Eyebrow>
          <View style={[styles.statusChip, { backgroundColor: statusMeta.bg }]}>
            <View style={[styles.statusDot, { backgroundColor: statusMeta.dot }]} />
            <Text style={[styles.statusChipText, { color: statusMeta.text }]}>{statusMeta.label}</Text>
          </View>
        </View>
        {manifest && (
          <Pressable
            onPress={onSyncOffline}
            disabled={Boolean(offlineProgress?.running)}
            style={({ pressed }) => [
              styles.cachePill,
              { opacity: offlineProgress?.running ? 0.72 : pressed ? 0.78 : 1 },
            ]}>
            <Text style={styles.cachePillText}>{offlineLabel}</Text>
          </Pressable>
        )}
      </View>

      <Text numberOfLines={2} style={styles.trackTitle}>
        {currentTrack?.title || 'No shared track yet'}
      </Text>
      <Text numberOfLines={1} style={styles.trackSubtitle}>
        {manifest
          ? `${manifest.playlist_name} · Track ${playback.track_index} of ${trackCount}`
          : 'A playlist manifest will appear here when synced.'}
      </Text>

      {offlineProgress?.running && (
        <View style={styles.offlineBanner}>
          <View style={styles.offlineMetaRow}>
            <Text numberOfLines={1} style={styles.offlineText}>
              Downloading offline ({offlineProgress.done}/{offlineProgress.total}): {offlineProgress.activeTitle}
            </Text>
            <Text style={styles.offlinePct}>{syncPercent}%</Text>
          </View>
          <View style={styles.offlineRail}>
            <View style={[styles.offlineFill, { width: `${syncPercent}%` }]} />
          </View>
        </View>
      )}

      {waitingLocally && <Text style={styles.waitingText}>{statusMessage}</Text>}

      {/* Audio status timeline + scrubber */}
      <View style={styles.timelineRow}>
        <Text style={styles.timeText}>{formatAudioTime(displaySec)}</Text>
        <View
          onLayout={onBarLayout}
          style={styles.scrubberTouchArea}
          {...(canScrub ? panResponder.panHandlers : {})}>
          <View style={[styles.scrubberRail, scrubFraction !== null && styles.scrubberRailActive]}>
            <View
              style={[
                styles.scrubberFill,
                { width: barWidth > 0 ? Math.max(0, fillFraction * barWidth) : `${fillFraction * 100}%` },
              ]}
            />
          </View>
          {manifest && totalSec > 0 && (
            <View
              pointerEvents="none"
              style={[
                styles.scrubberThumb,
                scrubFraction !== null && styles.scrubberThumbActive,
                {
                  left: barWidth > 0
                    ? Math.max(0, Math.min(barWidth - 12, fillFraction * barWidth - 6))
                    : 0,
                  opacity: canScrub ? 1 : 0.75,
                },
              ]}
            />
          )}
        </View>
        <Text style={styles.timeText}>{formatAudioTime(totalSec)}</Text>
      </View>

      {/* Modern centered transport controls */}
      <View style={styles.controlsRow}>
        <Pressable
          accessibilityLabel="Seek back 10 seconds"
          disabled={!canControl}
          onPress={() => onSeekBy(-10_000)}
          style={({ pressed }) => [
            styles.jumpBtn,
            { opacity: !canControl ? 0.35 : pressed ? 0.7 : 1 },
          ]}>
          <Text style={styles.jumpBtnText}>-10</Text>
        </Pressable>

        <Pressable
          accessibilityLabel="Previous track"
          disabled={!canControl}
          onPress={onPrev}
          style={({ pressed }) => [
            styles.stepBtn,
            { opacity: !canControl ? 0.35 : pressed ? 0.7 : 1 },
          ]}>
          <PrevIcon color={colors.white} />
        </Pressable>

        <Pressable
          accessibilityLabel={isPlaying ? 'Pause' : 'Play'}
          disabled={!canControl}
          onPress={onPlayPause}
          style={({ pressed }) => [
            styles.playBtn,
            {
              opacity: !canControl ? 0.42 : pressed ? 0.86 : 1,
              transform: [{ scale: pressed ? 0.96 : 1 }],
            },
          ]}>
          {isPlaying ? <PauseIcon /> : <PlayIcon />}
        </Pressable>

        <Pressable
          accessibilityLabel="Next track"
          disabled={!canControl}
          onPress={onNext}
          style={({ pressed }) => [
            styles.stepBtn,
            { opacity: !canControl ? 0.35 : pressed ? 0.7 : 1 },
          ]}>
          <NextIcon color={colors.white} />
        </Pressable>

        <Pressable
          accessibilityLabel="Seek forward 10 seconds"
          disabled={!canControl}
          onPress={() => onSeekBy(10_000)}
          style={({ pressed }) => [
            styles.jumpBtn,
            { opacity: !canControl ? 0.35 : pressed ? 0.7 : 1 },
          ]}>
          <Text style={styles.jumpBtnText}>+10</Text>
        </Pressable>
      </View>

      {!isDj && manifest && (
        <Text style={styles.djNote}>Synced to {djName || 'the DJ'} · Read-only controls</Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    marginBottom: 14,
    padding: 20,
    borderRadius: radii.card,
    backgroundColor: '#161412',
    borderWidth: 1,
    borderColor: '#2A2521',
    shadowColor: '#000000',
    shadowOpacity: 0.16,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 8 },
    elevation: 4,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 6,
  },
  statusChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radii.pill,
    marginBottom: 10,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 99,
  },
  statusChipText: {
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.8,
  },
  cachePill: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: radii.pill,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.12)',
  },
  cachePillText: {
    color: '#E7E0D5',
    fontSize: 11,
    fontWeight: '700',
  },
  trackTitle: {
    color: colors.white,
    fontSize: 21,
    lineHeight: 26,
    fontWeight: '800',
    letterSpacing: -0.3,
  },
  trackSubtitle: {
    color: '#A8A29E',
    fontSize: 13,
    marginTop: 5,
  },
  offlineBanner: {
    marginTop: 14,
    padding: 10,
    borderRadius: 12,
    backgroundColor: 'rgba(255,255,255,0.05)',
  },
  offlineMetaRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
    marginBottom: 6,
  },
  offlineText: {
    flex: 1,
    color: '#A9D6B9',
    fontSize: 11,
    fontWeight: '700',
  },
  offlinePct: {
    color: '#A9D6B9',
    fontSize: 11,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
  },
  offlineRail: {
    height: 4,
    borderRadius: 99,
    backgroundColor: 'rgba(255,255,255,0.12)',
    overflow: 'hidden',
  },
  offlineFill: {
    height: '100%',
    borderRadius: 99,
    backgroundColor: '#6EE7B7',
  },
  waitingText: {
    color: '#F3B68D',
    fontSize: 12,
    fontWeight: '700',
    marginTop: 10,
  },
  timelineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 20,
  },
  timeText: {
    color: '#A8A29E',
    fontSize: 12,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
    minWidth: 36,
    textAlign: 'center',
  },
  scrubberTouchArea: {
    flex: 1,
    height: 28,
    justifyContent: 'center',
  },
  scrubberRail: {
    height: 4,
    borderRadius: 99,
    backgroundColor: 'rgba(255,255,255,0.18)',
    overflow: 'hidden',
  },
  scrubberRailActive: {
    height: 6,
  },
  scrubberFill: {
    height: '100%',
    borderRadius: 99,
    backgroundColor: colors.white,
  },
  scrubberThumb: {
    position: 'absolute',
    width: 12,
    height: 12,
    borderRadius: 99,
    backgroundColor: colors.white,
    shadowColor: '#000',
    shadowOpacity: 0.35,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 3,
  },
  scrubberThumbActive: {
    width: 15,
    height: 15,
    backgroundColor: colors.orange,
    transform: [{ translateX: -1.5 }],
  },
  controlsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 14,
    marginTop: 16,
  },
  jumpBtn: {
    width: 38,
    height: 38,
    borderRadius: 99,
    backgroundColor: 'rgba(255,255,255,0.07)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  jumpBtnText: {
    color: '#D6D3D1',
    fontSize: 11,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
  },
  stepBtn: {
    width: 44,
    height: 44,
    borderRadius: 99,
    backgroundColor: 'rgba(255,255,255,0.09)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  playBtn: {
    width: 58,
    height: 58,
    borderRadius: 99,
    backgroundColor: colors.white,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.25,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 4,
  },
  playTriangle: {
    width: 0,
    height: 0,
    marginLeft: 4,
    borderTopWidth: 9,
    borderBottomWidth: 9,
    borderLeftWidth: 15,
    borderTopColor: 'transparent',
    borderBottomColor: 'transparent',
    borderLeftColor: colors.ink,
  },
  pauseBars: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  pauseBar: {
    width: 4.5,
    height: 16,
    borderRadius: 2,
    backgroundColor: colors.ink,
  },
  skipIcon: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 1.5,
  },
  skipBar: {
    width: 2.5,
    height: 12,
    borderRadius: 1,
  },
  skipLeftTri: {
    width: 0,
    height: 0,
    borderTopWidth: 6,
    borderBottomWidth: 6,
    borderRightWidth: 10,
    borderTopColor: 'transparent',
    borderBottomColor: 'transparent',
  },
  skipRightTri: {
    width: 0,
    height: 0,
    borderTopWidth: 6,
    borderBottomWidth: 6,
    borderLeftWidth: 10,
    borderTopColor: 'transparent',
    borderBottomColor: 'transparent',
  },
  djNote: {
    color: '#A8A29E',
    fontSize: 11,
    textAlign: 'center',
    marginTop: 14,
  },
});
