import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Linking, Pressable, ScrollView, Text, View } from 'react-native';
import { apiRequest } from '../services/apiClient';
import { connectToChannel, type SocketHandle } from '../services/socketSync';
import { createPlayerSync } from '../services/playerSync';
import { clearChannelCache, getSyncedIndices, seedTrackFromLocalFile } from '../services/cacheManager';
import { startOfflineManifestSync, type OfflineSyncHandle, type OfflineSyncProgress } from '../services/offlineSync';
import { cleanTrackTitle, cleanupPickedDeviceAudio, formatFileSize, pickAudioFilesFromDevice, type PickedAudioFile } from '../services/audioPicker';
import { AudioPlayerCard } from '../components/AudioPlayerCard';
import type { ChannelMember, Manifest, PlaybackState, RideUser, RoomEvent, RoomSnapshot, SpotifyExtractResponse, SpotifyTrackPreview } from '../types/protocol';
import type { RidePreferences } from './SettingsScreen';
import { AppButton, ErrorBanner, Eyebrow, Field, Panel, Pill, pageStyles } from '../ui';
import { colors } from '../theme';

export function RoomScreen({
  initialSnapshot,
  token,
  user,
  preferences,
  onLeave,
  onSettings,
}: {
  initialSnapshot: RoomSnapshot;
  token: string;
  user: RideUser;
  preferences: RidePreferences;
  onLeave: () => void;
  onSettings: () => void;
}) {
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [socketStatus, setSocketStatus] = useState<'connecting' | 'connected' | 'reconnecting' | 'closed'>('connecting');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [voiceStatus, setVoiceStatus] = useState('Not connected');
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [sourceUrl, setSourceUrl] = useState('');
  const [preview, setPreview] = useState<SpotifyExtractResponse | null>(null);
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(new Set());
  const [fetchBusy, setFetchBusy] = useState(false);
  const [publishBusy, setPublishBusy] = useState(false);
  const [syncSourceMode, setSyncSourceMode] = useState<'phone' | 'spotify'>('phone');
  const [phonePlaylistName, setPhonePlaylistName] = useState('Phone Playlist');
  const [pickedFiles, setPickedFiles] = useState<PickedAudioFile[]>([]);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [serverPrep, setServerPrep] = useState<{ prepared: number; total: number; playlist_name: string } | null>(null);
  const [offlineProgress, setOfflineProgress] = useState<OfflineSyncProgress | null>(null);
  const socketRef = useRef<SocketHandle | null>(null);
  const playerSyncRef = useRef<ReturnType<typeof createPlayerSync> | null>(null);
  const offlineSyncRef = useRef<OfflineSyncHandle | null>(null);
  const preferencesRef = useRef(preferences);
  const lastPlaybackSeqRef = useRef(initialSnapshot.playback.seq);
  const manifestVersionRef = useRef(initialSnapshot.manifest?.version ?? 0);
  const uploadingLocalRef = useRef(false);
  const seededManifestVersionRef = useRef(0);
  preferencesRef.current = preferences;

  const { channel, members, manifest, playback } = snapshot;
  const isAdmin = user.id === channel.admin_id;
  const isDj = user.id === channel.dj_id;
  const tracks = manifest?.tracks ?? [];
  const currentTrack = tracks.find(track => track.index === playback.track_index);

  function triggerOfflineSync(nextManifest: Manifest | null, activeIndex: number, force = false) {
    if (!nextManifest || !nextManifest.tracks.length) return;
    if (!force && !preferencesRef.current.autoSyncOnJoin) return;
    if (!force && offlineSyncRef.current?.manifestVersion === nextManifest.version) return;
    offlineSyncRef.current?.cancel();
    offlineSyncRef.current = startOfflineManifestSync(
      channel.code,
      nextManifest,
      token,
      activeIndex,
      progress => setOfflineProgress(progress),
    );
  }

  useEffect(() => {
    socketRef.current?.close();
    socketRef.current = connectToChannel(channel.code, token, handleRoomEvent, setSocketStatus);
    playerSyncRef.current?.close();
    playerSyncRef.current = createPlayerSync(initialSnapshot.channel, user, {
      send: event => socketRef.current?.send(event) ?? false,
      estimatedServerNow: () => socketRef.current?.estimatedServerNow() ?? Date.now(),
      onStatus: setMessage,
    });
    void playerSyncRef.current.applySnapshot(initialSnapshot.manifest, initialSnapshot.playback);
    if (initialSnapshot.manifest) {
      triggerOfflineSync(initialSnapshot.manifest, initialSnapshot.playback.track_index);
    }
    return () => {
      offlineSyncRef.current?.cancel();
      socketRef.current?.close();
      playerSyncRef.current?.close();
      cleanupPickedDeviceAudio();
    };
    // The connection is tied to the channel, auth token, and user ID so DJ handoffs never reconnect the socket.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel.code, token, user.id]);

  function handleRoomEvent(event: RoomEvent) {
    setError('');
    if (event.type === 'ROOM_SNAPSHOT') {
      const incoming = event as unknown as RoomSnapshot;
      lastPlaybackSeqRef.current = Math.max(lastPlaybackSeqRef.current, incoming.playback.seq);
      playerSyncRef.current?.setDjId(incoming.channel.dj_id);
      const incomingVersion = incoming.manifest?.version ?? 0;
      const versionChanged = incomingVersion > 0 && manifestVersionRef.current > 0 && incomingVersion !== manifestVersionRef.current;
      manifestVersionRef.current = incomingVersion;
      const syncIncomingManifest = async () => {
        if (versionChanged && seededManifestVersionRef.current !== incomingVersion) {
          await clearChannelCache(channel.code).catch(() => undefined);
        }
        await playerSyncRef.current?.applySnapshot(incoming.manifest, incoming.playback);
        if (incoming.manifest) {
          await sendSyncStatus(incoming.manifest);
          if (seededManifestVersionRef.current !== incomingVersion) {
            triggerOfflineSync(incoming.manifest, incoming.playback.track_index);
          }
        }
      };
      void syncIncomingManifest();
      setSnapshot(current => ({
        ...incoming,
        playback: incoming.playback.seq >= current.playback.seq ? incoming.playback : current.playback,
      }));
    } else if (event.type === 'PONG') {
      // socketSync records the lowest-RTT server clock sample.
    } else if (event.type === 'CHANNEL_SYNC_PROGRESS') {
      setServerPrep({
        prepared: Number(event.prepared || 0),
        total: Number(event.total || 0),
        playlist_name: String(event.playlist_name || 'Playlist'),
      });
    } else if (event.type === 'MANIFEST_PUBLISHED') {
      const nextManifest = event.manifest as Manifest;
      setPublishBusy(false);
      setServerPrep(null);
      setSnapshot(current => ({ ...current, manifest: nextManifest }));
      const prevVersion = manifestVersionRef.current;
      manifestVersionRef.current = nextManifest.version;
      if (uploadingLocalRef.current) {
        // Upload handler seeds Admin's local files directly before notifying readiness.
        return;
      }
      const applyPublished = async () => {
        if (prevVersion > 0 && prevVersion !== nextManifest.version && seededManifestVersionRef.current !== nextManifest.version) {
          await clearChannelCache(channel.code).catch(() => undefined);
        }
        await playerSyncRef.current?.setManifest(nextManifest);
        await sendSyncStatus(nextManifest);
        if (seededManifestVersionRef.current !== nextManifest.version) {
          triggerOfflineSync(nextManifest, 1, true);
        }
      };
      void applyPublished();
      setMessage(`Syncing "${nextManifest.playlist_name}" (${nextManifest.tracks.length} tracks) locally…`);
    } else if (event.type === 'MEMBER_JOINED') {
      const userId = String(event.user_id || '');
      setSnapshot(current => current.members.some(member => member.user_id === userId) ? current : {
        ...current,
        members: [...current.members, { user_id: userId, username: String(event.username || 'Rider'), synced_count: 0, total_count: 0 }],
      });
    } else if (event.type === 'MEMBER_LEFT') {
      setSnapshot(current => ({ ...current, members: current.members.filter(member => member.user_id !== event.user_id) }));
    } else if (event.type === 'MEMBER_SYNC_UPDATED') {
      setSnapshot(current => ({
        ...current,
        members: current.members.map(member => member.user_id === event.user_id
          ? { ...member, synced_count: Number(event.synced_count || 0), total_count: Number(event.total || 0) }
          : member),
      }));
    } else if (event.type === 'DJ_CHANGED') {
      const nextDjId = String(event.dj_id || '');
      playerSyncRef.current?.setDjId(nextDjId);
      setSnapshot(current => ({ ...current, channel: { ...current.channel, dj_id: nextDjId } }));
      setMessage('DJ authority was updated.');
    } else if (event.type === 'PLAYBACK_STATE') {
      const seq = Number(event.seq || 0);
      if (seq <= lastPlaybackSeqRef.current) return;
      lastPlaybackSeqRef.current = seq;
      const nextPlayback: PlaybackState = {
        seq,
        track_index: Number(event.track_index || 1),
        state: (event.state as PlaybackState['state']) || 'stopped',
        position_ms: Number(event.position_ms || 0),
        updated_at_server_ms: Number(event.updated_at_server_ms || (socketRef.current?.estimatedServerNow() ?? Date.now())),
      };
      setSnapshot(current => ({ ...current, playback: nextPlayback }));
      void playerSyncRef.current?.applyServerPlayback(nextPlayback, String(event.sender_id || ''));
    } else if (event.type === 'CHANNEL_ENDED') {
      offlineSyncRef.current?.cancel();
      void playerSyncRef.current?.stopPlayback();
      if (preferencesRef.current.autoDeleteOnExit) {
        void clearChannelCache(channel.code).catch(() => Alert.alert('Cache cleanup failed', 'RideSync could not remove this channel’s cached audio. You can clear it later in Settings.'));
      }
      socketRef.current?.close();
      setMessage('The admin ended this channel.');
      setTimeout(onLeave, 900);
    } else if (event.type === 'ERROR') {
      setPublishBusy(false);
      setServerPrep(null);
      setError(String(event.detail || 'The server rejected that room action.'));
    }
  }

  async function sendSyncStatus(currentManifest: Manifest) {
    const synced = await getSyncedIndices(channel.code);
    socketRef.current?.send({ type: 'SYNC_STATUS', manifest_version: currentManifest.version,
      synced_indices: synced, total: currentManifest.tracks.length });
  }

  async function fetchPlaylistMetadata() {
    setError('');
    setMessage('');
    setFetchBusy(true);
    try {
      const result = await apiRequest<SpotifyExtractResponse>('/api/extract', {
        method: 'POST', body: JSON.stringify({ url: sourceUrl.trim() }),
      });
      setPreview(result);
      setSelectedIndices(new Set(result.tracks.map(track => track.index)));
      setMessage(`Loaded ${result.tracks.length} track${result.tracks.length === 1 ? '' : 's'}. Pick what you want and click Sync to Channel.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read that link.');
      setPreview(null);
      setSelectedIndices(new Set());
    } finally {
      setFetchBusy(false);
    }
  }

  function toggleTrackSelection(index: number) {
    setSelectedIndices(current => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }

  function toggleAllTracks() {
    if (!preview) return;
    const allSelected = preview.tracks.length > 0 && selectedIndices.size === preview.tracks.length;
    setSelectedIndices(allSelected ? new Set() : new Set(preview.tracks.map(t => t.index)));
  }

  async function pickPhoneSongs() {
    setError('');
    try {
      const picked = await pickAudioFilesFromDevice();
      if (!picked.length) return;
      setPickedFiles(current => {
        const merged = [...current];
        for (const item of picked) {
          if (merged.length >= 50) break;
          if (!merged.some(existing => existing.name === item.name && existing.size === item.size)) {
            merged.push(item);
          }
        }
        return merged;
      });
      setMessage(`Selected ${picked.length} song${picked.length === 1 ? '' : 's'} from your phone.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not pick audio files from this phone.');
    }
  }

  function removePickedSong(indexToRemove: number) {
    setPickedFiles(current => current.filter((_, idx) => idx !== indexToRemove));
  }

  async function uploadPickedToChannel() {
    if (!pickedFiles.length) return;
    setError('');
    setMessage('');
    setUploadBusy(true);
    uploadingLocalRef.current = true;
    offlineSyncRef.current?.cancel();
    const filesSnapshot = [...pickedFiles];
    const titles = filesSnapshot.map(file => cleanTrackTitle(file.name));
    const formData = new FormData();
    formData.append('playlist_name', phonePlaylistName.trim() || 'Phone Playlist');
    formData.append('titles_json', JSON.stringify(titles));
    for (const file of filesSnapshot) {
      formData.append('files', {
        uri: file.uri,
        type: file.mimeType || 'audio/mpeg',
        name: file.name,
      } as unknown as Blob);
    }

    try {
      const res = await apiRequest<{ manifest: Manifest }>(`/api/channels/${channel.code}/upload-tracks`, {
        method: 'POST',
        body: formData,
      }, token);
      const uploaded = res.manifest;
      seededManifestVersionRef.current = uploaded.version;
      manifestVersionRef.current = uploaded.version;
      await clearChannelCache(channel.code).catch(() => undefined);
      for (let i = 0; i < uploaded.tracks.length; i += 1) {
        const track = uploaded.tracks[i];
        const source = filesSnapshot[i];
        if (track && source) {
          await seedTrackFromLocalFile(channel.code, track.index, source.path, track.filename);
        }
      }
      uploadingLocalRef.current = false;
      setSnapshot(current => ({ ...current, manifest: uploaded }));
      await playerSyncRef.current?.setManifest(uploaded);
      await sendSyncStatus(uploaded);
      setOfflineProgress({
        manifestVersion: uploaded.version,
        done: uploaded.tracks.length,
        total: uploaded.tracks.length,
        failedIndices: [],
        activeTitle: '',
        running: false,
      });
      setPickedFiles([]);
      cleanupPickedDeviceAudio();
      setMessage(`Uploaded "${uploaded.playlist_name}" (${uploaded.tracks.length} tracks). Riders are syncing automatically.`);
    } catch (err) {
      uploadingLocalRef.current = false;
      setError(err instanceof Error ? err.message : 'Could not upload audio files to the channel.');
    } finally {
      setUploadBusy(false);
    }
  }

  async function syncSelectedToChannel() {
    if (!preview || !selectedIndices.size) return;
    setError('');
    setPublishBusy(true);
    const chosen = preview.tracks.filter(t => selectedIndices.has(t.index));
    try {
      await apiRequest(`/api/channels/${channel.code}/sync-playlist`, {
        method: 'POST',
        body: JSON.stringify({
          source_url: sourceUrl.trim(),
          playlist_name: preview.playlist_name,
          tracks: chosen,
        }),
      }, token);
      setMessage(`Preparing ${chosen.length} track${chosen.length === 1 ? '' : 's'} for the channel…`);
    } catch (err) {
      setPublishBusy(false);
      setError(err instanceof Error ? err.message : 'Could not start channel playlist sync.');
    }
  }

  function sendPlayback(nextIndex: number, state: 'playing' | 'paused') {
    if (!isDj || !manifest) return;
    const sent = playerSyncRef.current?.control(manifest.version, {
      track_index: Math.max(1, Math.min(tracks.length || 1, nextIndex)),
      state,
      position_ms: 0,
    });
    void sent?.then(ok => {
      if (ok) setMessage('Playback control synced with the channel.');
      else setError('Reconnecting to the ride server. Try that control again in a moment.');
    });
  }

  function seekBy(deltaMs: number) {
    if (!isDj || !manifest) return;
    void playerSyncRef.current?.seekBy(manifest.version, deltaMs).then(ok => {
      if (!ok) setError('Reconnecting to the ride server. Try that seek again in a moment.');
    });
  }

  function seekToPosition(positionMs: number) {
    if (!isDj || !manifest) return;
    void playerSyncRef.current?.seekToPosition(manifest.version, positionMs).then(ok => {
      if (!ok) setError('Reconnecting to the ride server. Try that seek again in a moment.');
    });
  }

  async function requestVoice() {
    setVoiceBusy(true);
    setError('');
    try {
      const result = await apiRequest<{ voice_enabled: boolean }> (`/api/channels/${channel.code}/voice-token`, { method: 'POST' }, token);
      setVoiceStatus(result.voice_enabled ? 'Voice service is configured' : 'Voice service is not configured');
      if (!result.voice_enabled) setMessage('Add LiveKit server credentials to enable intercom.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not check voice service.');
    } finally {
      setVoiceBusy(false);
    }
  }

  async function leaveChannel(end = false) {
    if (end && isAdmin) {
      Alert.alert('End this ride?', 'Everyone will be disconnected from this channel.', [
        { text: 'Keep ride open', style: 'cancel' },
        { text: 'End ride', style: 'destructive', onPress: () => { void performLeave(true); } },
      ]);
      return;
    }
    await performLeave(false);
  }

  async function performLeave(end: boolean) {
    setError('');
    try {
      offlineSyncRef.current?.cancel();
      if (end) {
        await apiRequest(`/api/channels/${channel.code}/end`, { method: 'POST' }, token);
      } else {
        const leavingSocket = socketRef.current;
        const sent = leavingSocket?.send({ type: 'LEAVE_CHANNEL' });
        if (sent) await new Promise<void>(resolve => setTimeout(resolve, 120));
      }
      socketRef.current?.close();
      await playerSyncRef.current?.stopPlayback();
      if (preferencesRef.current.autoDeleteOnExit) {
        try { await clearChannelCache(channel.code); }
        catch { Alert.alert('Cache cleanup failed', 'RideSync could not remove this channel’s cached audio. You can clear it later in Settings.'); }
      }
      onLeave();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not leave the channel.');
    }
  }

  const syncTotal = members.reduce((sum, member) => sum + member.total_count, 0);
  const syncDone = members.reduce((sum, member) => sum + member.synced_count, 0);
  const syncPercent = syncTotal ? Math.min(100, Math.round((syncDone / syncTotal) * 100)) : 0;
  const connectionLabel = useMemo(() => ({
    connected: 'LIVE', connecting: 'CONNECTING', reconnecting: 'RECONNECTING', closed: 'OFFLINE',
  }[socketStatus]), [socketStatus]);

  return (
    <View style={pageStyles.screen}>
      <ScrollView contentContainerStyle={pageStyles.scroll}>
        <View style={pageStyles.topBar}>
          <Text onPress={() => leaveChannel(false)} style={{ color: colors.sage, fontSize: 14, fontWeight: '800', paddingVertical: 8 }}>‹  Leave</Text>
          <Text onPress={onSettings} style={{ color: colors.muted, fontSize: 13, fontWeight: '700', paddingVertical: 8 }}>Settings</Text>
        </View>

        <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
          <View style={{ flex: 1 }}>
            <Eyebrow>YOUR RIDE CHANNEL</Eyebrow>
            <Text style={pageStyles.title}>{channel.name}</Text>
          </View>
          <Pill label={connectionLabel} tone={socketStatus === 'connected' ? 'green' : socketStatus === 'reconnecting' ? 'orange' : 'neutral'} />
        </View>

        <Panel style={{ marginTop: 18, marginBottom: 14, padding: 18 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <View>
              <Text style={{ color: colors.muted, fontSize: 11, fontWeight: '800', letterSpacing: 1.2 }}>RIDE CODE</Text>
              <Text selectable style={{ color: colors.ink, fontSize: 25, fontWeight: '900', letterSpacing: 3, marginTop: 5 }}>{channel.code}</Text>
            </View>
            <View style={{ alignItems: 'flex-end', gap: 8 }}>
              <Pill label={isAdmin ? 'ADMIN' : 'RIDER'} tone={isAdmin ? 'orange' : 'sage'} />
              <Text style={{ color: colors.muted, fontSize: 12 }}>{members.length} rider{members.length === 1 ? '' : 's'} here</Text>
            </View>
          </View>
        </Panel>

        <Panel style={{ marginBottom: 14 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' }}>
            <View style={{ flex: 1 }}>
              <Eyebrow>GROUP INTERCOM</Eyebrow>
              <Text style={{ color: colors.ink, fontSize: 20, fontWeight: '800' }}>Stay in the conversation</Text>
              <Text style={{ color: colors.muted, fontSize: 13, lineHeight: 19, marginTop: 6 }}>{voiceStatus}</Text>
            </View>
            <View style={{ width: 45, height: 45, borderRadius: 14, backgroundColor: colors.sageWash, alignItems: 'center', justifyContent: 'center' }}><Text style={{ color: colors.sage, fontSize: 22 }}>⌁</Text></View>
          </View>
          <View style={{ marginTop: 16 }}><AppButton label="Check intercom" variant="secondary" compact onPress={requestVoice} loading={voiceBusy} /></View>
        </Panel>

        <Panel style={{ marginBottom: 14 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
            <View><Eyebrow>RIDER READINESS</Eyebrow><Text style={{ color: colors.ink, fontSize: 19, fontWeight: '800' }}>Your crew</Text></View>
            <Text style={{ color: colors.sage, fontSize: 13, fontWeight: '800' }}>{syncPercent}%</Text>
          </View>
          <View style={{ height: 8, borderRadius: 99, backgroundColor: colors.cardSubtle, overflow: 'hidden', marginBottom: 15 }}>
            <View style={{ width: `${syncPercent}%`, height: '100%', backgroundColor: colors.sage, borderRadius: 99 }} />
          </View>
          {members.map((member: ChannelMember) => (
            <View key={member.user_id} style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 9, borderTopWidth: 1, borderTopColor: colors.border }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <View style={{ width: 32, height: 32, borderRadius: 11, backgroundColor: colors.cardSubtle, alignItems: 'center', justifyContent: 'center' }}><Text style={{ color: colors.ink, fontWeight: '800' }}>{member.username.slice(0, 1).toUpperCase()}</Text></View>
                <Text style={{ color: colors.ink, fontWeight: '700', fontSize: 14 }}>{member.username}{member.user_id === channel.dj_id ? ' · DJ' : ''}</Text>
              </View>
              <Text style={{ color: colors.muted, fontSize: 12 }}>{member.total_count ? `${member.synced_count}/${member.total_count}` : 'Connected'}</Text>
            </View>
          ))}
        </Panel>

        {isAdmin && (
          <Panel style={{ marginBottom: 14 }}>
            <Eyebrow>PLAYLIST SYNC</Eyebrow>
            <Text style={{ color: colors.ink, fontSize: 20, fontWeight: '800' }}>Share music with your crew</Text>
            <Text style={{ color: colors.muted, fontSize: 13, lineHeight: 19, marginTop: 6, marginBottom: 14 }}>
              Upload songs directly from your phone on Render, or paste a Spotify link when connected to a home PC server.
            </Text>
            <View style={{ flexDirection: 'row', padding: 4, borderRadius: 14, backgroundColor: colors.cardSubtle, marginBottom: 16 }}>
              {([
                { key: 'phone', label: 'From phone' },
                { key: 'spotify', label: 'Spotify link' },
              ] as const).map(tab => {
                const active = syncSourceMode === tab.key;
                return (
                  <Text
                    key={tab.key}
                    onPress={() => { setSyncSourceMode(tab.key); setError(''); }}
                    style={{
                      flex: 1,
                      textAlign: 'center',
                      paddingVertical: 10,
                      borderRadius: 11,
                      fontSize: 13,
                      fontWeight: '800',
                      color: active ? colors.ink : colors.muted,
                      backgroundColor: active ? colors.white : 'transparent',
                      overflow: 'hidden',
                    }}>
                    {tab.label}
                  </Text>
                );
              })}
            </View>

            {syncSourceMode === 'phone' ? (
              <View>
                <Field
                  label="Playlist name"
                  value={phonePlaylistName}
                  onChangeText={setPhonePlaylistName}
                  placeholder="Highway Mix"
                  autoCapitalize="words"
                />
                <View style={{ flexDirection: 'row', gap: 8, marginTop: 13 }}>
                  <View style={{ flex: 1 }}>
                    <AppButton
                      label={pickedFiles.length ? '+ Add more songs' : 'Pick songs from phone'}
                      variant="secondary"
                      compact
                      disabled={uploadBusy}
                      onPress={pickPhoneSongs}
                    />
                  </View>
                  {pickedFiles.length > 0 && (
                    <AppButton
                      label="Clear"
                      variant="quiet"
                      compact
                      disabled={uploadBusy}
                      onPress={() => { setPickedFiles([]); cleanupPickedDeviceAudio(); }}
                    />
                  )}
                </View>

                {pickedFiles.length > 0 && (
                  <View style={{ marginTop: 14 }}>
                    <Text style={{ color: colors.muted, fontSize: 12, fontWeight: '700', marginBottom: 8 }}>
                      {pickedFiles.length} song{pickedFiles.length === 1 ? '' : 's'} ready · {formatFileSize(pickedFiles.reduce((sum, item) => sum + item.size, 0))}
                    </Text>
                    <ScrollView nestedScrollEnabled style={{ maxHeight: 240, borderTopWidth: 1, borderTopColor: colors.border }}>
                      {pickedFiles.map((file, idx) => (
                        <View
                          key={`${file.name}-${file.size}-${idx}`}
                          style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: colors.border }}>
                          <Text numberOfLines={1} style={{ flex: 1, color: colors.ink, fontSize: 13, fontWeight: '600' }}>
                            <Text style={{ color: colors.orange, fontWeight: '800' }}>{String(idx + 1).padStart(2, '0')}  </Text>
                            {cleanTrackTitle(file.name)}
                            <Text style={{ color: colors.muted, fontSize: 11 }}>{` · ${formatFileSize(file.size)}`}</Text>
                          </Text>
                          <Text
                            onPress={() => { if (!uploadBusy) removePickedSong(idx); }}
                            style={{ color: colors.muted, fontSize: 14, fontWeight: '800', paddingHorizontal: 8, paddingVertical: 2 }}>
                            ✕
                          </Text>
                        </View>
                      ))}
                    </ScrollView>
                    <View style={{ marginTop: 12 }}>
                      <AppButton
                        label={uploadBusy ? 'Uploading to channel…' : `Upload & Sync (${pickedFiles.length})`}
                        compact
                        loading={uploadBusy}
                        disabled={uploadBusy}
                        onPress={uploadPickedToChannel}
                      />
                    </View>
                  </View>
                )}
              </View>
            ) : (
              <View>
                <Field label="Spotify link" value={sourceUrl} onChangeText={setSourceUrl} placeholder="Paste a playlist, album, or track link" keyboardType="url" />
                <View style={{ marginTop: 13 }}><AppButton label="Fetch track list" onPress={fetchPlaylistMetadata} loading={fetchBusy} compact /></View>
                {serverPrep && (
                  <Text style={{ color: colors.orange, fontSize: 12, fontWeight: '700', marginTop: 12 }}>
                    Preparing "{serverPrep.playlist_name}" on server ({serverPrep.prepared}/{serverPrep.total})…
                  </Text>
                )}
                {preview && (
                  <View style={{ marginTop: 16 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
                      <View style={{ flex: 1, paddingRight: 8 }}>
                        <Text style={{ color: colors.ink, fontSize: 15, fontWeight: '800' }}>{preview.playlist_name}</Text>
                        <Text style={{ color: colors.muted, fontSize: 12, marginTop: 3 }}>{selectedIndices.size} of {preview.tracks.length} selected</Text>
                      </View>
                      <Text onPress={() => Linking.openURL(sourceUrl)} style={{ color: colors.sage, fontSize: 12, fontWeight: '800' }}>Open Spotify ↗</Text>
                    </View>
                    <View style={{ flexDirection: 'row', gap: 8, marginBottom: 10 }}>
                      <AppButton
                        label={selectedIndices.size === preview.tracks.length ? 'Deselect All' : 'Select All'}
                        variant="secondary"
                        compact
                        onPress={toggleAllTracks}
                        disabled={publishBusy}
                      />
                      <View style={{ flex: 1 }}>
                        <AppButton
                          label={`Sync to Channel (${selectedIndices.size})`}
                          compact
                          onPress={syncSelectedToChannel}
                          loading={publishBusy}
                          disabled={selectedIndices.size === 0 || publishBusy}
                        />
                      </View>
                    </View>
                    <ScrollView nestedScrollEnabled style={{ maxHeight: 280, borderTopWidth: 1, borderTopColor: colors.border }}>
                      {preview.tracks.map((track: SpotifyTrackPreview) => {
                        const checked = selectedIndices.has(track.index);
                        return (
                          <Pressable
                            key={track.index}
                            onPress={() => { if (!publishBusy) toggleTrackSelection(track.index); }}
                            style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 11, borderBottomWidth: 1, borderBottomColor: colors.border }}
                          >
                            <View style={{ width: 20, height: 20, borderRadius: 6, borderWidth: 1.5, borderColor: checked ? colors.orange : colors.muted, backgroundColor: checked ? colors.orange : 'transparent', alignItems: 'center', justifyContent: 'center' }}>
                              {checked ? <Text style={{ color: colors.white, fontSize: 12, fontWeight: '900' }}>✓</Text> : null}
                            </View>
                            <Text style={{ flex: 1, color: checked ? colors.ink : colors.muted, fontSize: 13, fontWeight: '600' }}>
                              <Text style={{ color: colors.orange, fontWeight: '800' }}>{String(track.index).padStart(2, '0')}  </Text>
                              {track.query}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </ScrollView>
                  </View>
                )}
              </View>
            )}
          </Panel>
        )}

        <AudioPlayerCard
          manifest={manifest}
          playback={playback}
          currentTrack={currentTrack}
          trackCount={tracks.length}
          isDj={isDj}
          djName={members.find(member => member.user_id === channel.dj_id)?.username || 'the DJ'}
          offlineProgress={offlineProgress}
          statusMessage={message}
          onSyncOffline={() => { if (manifest) triggerOfflineSync(manifest, playback.track_index, true); }}
          onPlayPause={() => sendPlayback(playback.track_index, playback.state === 'playing' ? 'paused' : 'playing')}
          onPrev={() => sendPlayback(playback.track_index - 1, playback.state === 'playing' ? 'playing' : 'paused')}
          onNext={() => sendPlayback(playback.track_index + 1, playback.state === 'playing' ? 'playing' : 'paused')}
          onSeekBy={seekBy}
          onSeekTo={seekToPosition}
        />

        {isAdmin && members.length > 1 && (
          <Panel style={{ marginBottom: 14 }}>
            <Eyebrow>DJ AUTHORITY</Eyebrow>
            <Text style={{ color: colors.ink, fontSize: 18, fontWeight: '800', marginBottom: 12 }}>Hand the aux to a rider</Text>
            {members.filter(member => member.user_id !== channel.dj_id).map(member => (
              <Text key={member.user_id} onPress={() => {
                const sent = socketRef.current?.send({ type: 'DELEGATE_DJ', target_user_id: member.user_id });
                if (!sent) setError('Reconnecting to the ride server. Try again in a moment.');
                else setMessage(`Handing DJ authority to ${member.username}…`);
              }} style={{ color: colors.sage, paddingVertical: 12, fontSize: 14, fontWeight: '800', borderTopWidth: 1, borderTopColor: colors.border }}>{member.username}  →</Text>
            ))}
          </Panel>
        )}

        {message ? <Text style={{ color: colors.sage, fontSize: 13, lineHeight: 19, marginBottom: 12 }}>{message}</Text> : null}
        <ErrorBanner message={error} />
        <View style={{ flexDirection: 'row', gap: 10, marginTop: 16 }}>
          {isAdmin && <View style={{ flex: 1 }}><AppButton label="End ride" variant="danger" compact onPress={() => leaveChannel(true)} /></View>}
          <View style={{ flex: 1 }}><AppButton label="Leave channel" variant="secondary" compact onPress={() => leaveChannel(false)} /></View>
        </View>
      </ScrollView>
    </View>
  );
}
