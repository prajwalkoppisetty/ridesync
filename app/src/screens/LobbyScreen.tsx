import React, { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { apiRequest } from '../services/apiClient';
import type { Channel, RoomSnapshot, RideUser } from '../types/protocol';
import { AppButton, Brand, ErrorBanner, Eyebrow, Field, Panel, Pill, pageStyles } from '../ui';
import { colors } from '../theme';

export function LobbyScreen({
  user,
  token,
  onOpenSettings,
  onJoined,
  onLogout,
}: {
  user: RideUser;
  token: string;
  onOpenSettings: () => void;
  onJoined: (snapshot: RoomSnapshot) => void;
  onLogout: () => void;
}) {
  const [channelName, setChannelName] = useState('Friday Night Ride');
  const [joinCode, setJoinCode] = useState('');
  const [busy, setBusy] = useState<'create' | 'join' | null>(null);
  const [error, setError] = useState('');

  async function createChannel() {
    setError('');
    setBusy('create');
    try {
      const channel = await apiRequest<Channel>('/api/channels', {
        method: 'POST', body: JSON.stringify({ name: channelName.trim() || 'Ride Channel' }),
      }, token);
      const snapshot = await apiRequest<RoomSnapshot>(`/api/channels/${channel.code}/join`, { method: 'POST' }, token);
      onJoined(snapshot);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start the channel.');
    } finally {
      setBusy(null);
    }
  }

  async function joinChannel() {
    setError('');
    setBusy('join');
    try {
      const snapshot = await apiRequest<RoomSnapshot>(`/api/channels/${joinCode.trim().toUpperCase()}/join`, { method: 'POST' }, token);
      onJoined(snapshot);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not join that channel.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <View style={pageStyles.screen}>
      <ScrollView contentContainerStyle={pageStyles.scroll} keyboardShouldPersistTaps="handled">
        <View style={pageStyles.topBar}>
          <Brand />
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Text onPress={onOpenSettings} style={{ color: colors.sage, padding: 9, fontWeight: '800' }}>Settings</Text>
            <Text onPress={onLogout} style={{ color: colors.muted, padding: 9, fontWeight: '700' }}>Log out</Text>
          </View>
        </View>
        <Eyebrow>GOOD TO SEE YOU, {user.username.toUpperCase()}</Eyebrow>
        <Text style={pageStyles.title}>Where are we{ '\n' }riding today?</Text>
        <Text style={[pageStyles.subtitle, { marginBottom: 24 }]}>Create a private channel or join your crew with a six-character code.</Text>

        <Panel style={{ marginBottom: 14 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 18 }}>
            <View style={{ flex: 1, paddingRight: 12 }}>
              <Eyebrow>HOST A RIDE</Eyebrow>
              <Text style={{ color: colors.ink, fontSize: 21, fontWeight: '800', letterSpacing: -0.4 }}>Start a channel</Text>
              <Text style={{ color: colors.muted, fontSize: 13, lineHeight: 19, marginTop: 6 }}>You’ll be the channel admin and first DJ.</Text>
            </View>
            <View style={{ width: 46, height: 46, borderRadius: 15, backgroundColor: colors.orangeWash, alignItems: 'center', justifyContent: 'center' }}><Text style={{ color: colors.orange, fontSize: 23 }}>◉</Text></View>
          </View>
          <Field label="Channel name" value={channelName} onChangeText={setChannelName} maxLength={50} placeholder="e.g. Coastal loop" />
          <View style={{ marginTop: 15 }}><AppButton label="Start ride  →" onPress={createChannel} loading={busy === 'create'} /></View>
        </Panel>

        <Panel style={{ marginBottom: 16 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 18 }}>
            <View style={{ flex: 1, paddingRight: 12 }}>
              <Eyebrow>JOIN YOUR CREW</Eyebrow>
              <Text style={{ color: colors.ink, fontSize: 21, fontWeight: '800', letterSpacing: -0.4 }}>Enter a ride code</Text>
              <Text style={{ color: colors.muted, fontSize: 13, lineHeight: 19, marginTop: 6 }}>Ask the ride admin for the six-character code.</Text>
            </View>
            <View style={{ width: 46, height: 46, borderRadius: 15, backgroundColor: colors.sageWash, alignItems: 'center', justifyContent: 'center' }}><Text style={{ color: colors.sage, fontSize: 20, fontWeight: '800' }}>#</Text></View>
          </View>
          <Field label="Ride code" value={joinCode} onChangeText={value => setJoinCode(value.replace(/[^a-zA-Z0-9]/g, '').slice(0, 6))} placeholder="RD7X2K" maxLength={6} autoCapitalize="characters" keyboardType="visible-password" />
          <View style={{ marginTop: 15 }}><AppButton label="Join channel  →" onPress={joinChannel} variant="secondary" loading={busy === 'join'} disabled={joinCode.length !== 6} /></View>
        </Panel>
        <ErrorBanner message={error} />
        <View style={{ marginTop: 22, alignItems: 'center' }}><Pill label="VOICE · MUSIC · ONE CREW" /></View>
      </ScrollView>
    </View>
  );
}
