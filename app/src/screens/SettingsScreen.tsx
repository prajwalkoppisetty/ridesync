import React, { useCallback, useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { AppButton, Brand, ErrorBanner, Eyebrow, Field, Panel, pageStyles } from '../ui';
import { colors } from '../theme';
import { updateServerUrl } from '../services/apiClient';
import { clearAllCache, getTotalCacheBytes } from '../services/cacheManager';

export type RidePreferences = {
  autoDeleteOnExit: boolean;
  duckMusicOnVoice: boolean;
  autoSyncOnJoin: boolean;
};

function PreferenceRow({ title, detail, value, onToggle }: {
  title: string; detail: string; value: boolean; onToggle: () => void;
}) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 14, paddingVertical: 15, borderBottomWidth: 1, borderBottomColor: colors.border }}>
      <View style={{ flex: 1 }}>
        <Text style={{ color: colors.ink, fontSize: 14, fontWeight: '800' }}>{title}</Text>
        <Text style={{ color: colors.muted, fontSize: 12, lineHeight: 17, marginTop: 4 }}>{detail}</Text>
      </View>
      <Text onPress={onToggle} accessibilityRole="switch" accessibilityState={{ checked: value }} style={{ minWidth: 56, textAlign: 'center', paddingVertical: 9, paddingHorizontal: 11, borderRadius: 99, overflow: 'hidden', color: value ? colors.white : colors.muted, backgroundColor: value ? colors.sage : colors.cardSubtle, fontSize: 12, fontWeight: '900' }}>{value ? 'ON' : 'OFF'}</Text>
    </View>
  );
}

export function SettingsScreen({
  serverUrl,
  preferences,
  onPreferencesChange,
  onServerUrlChange,
  onBack,
}: {
  serverUrl: string;
  preferences: RidePreferences;
  onPreferencesChange: (next: RidePreferences) => void;
  onServerUrlChange: (next: string) => void;
  onBack: () => void;
}) {
  const [serverInput, setServerInput] = useState(serverUrl);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [cacheBytes, setCacheBytes] = useState(0);
  const [cacheBusy, setCacheBusy] = useState(false);

  const refreshCacheSize = useCallback(async () => {
    try { setCacheBytes(await getTotalCacheBytes()); } catch { setCacheBytes(0); }
  }, []);

  useEffect(() => { void refreshCacheSize(); }, [refreshCacheSize]);

  async function clearCachedSongs() {
    setCacheBusy(true);
    setError('');
    setNotice('');
    try {
      await clearAllCache();
      setCacheBytes(0);
      setNotice('All cached songs were removed from this device.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not clear cached songs.');
    } finally {
      setCacheBusy(false);
    }
  }

  async function saveServerUrl() {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const saved = await updateServerUrl(serverInput);
      onServerUrlChange(saved);
      setServerInput(saved);
      setNotice('Server address saved. Reconnect to your channel to use it.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the server address.');
    } finally {
      setSaving(false);
    }
  }

  function toggle(key: keyof RidePreferences) {
    onPreferencesChange({ ...preferences, [key]: !preferences[key] });
  }

  return (
    <View style={pageStyles.screen}>
      <ScrollView contentContainerStyle={pageStyles.scroll} keyboardShouldPersistTaps="handled">
        <View style={pageStyles.topBar}>
          <Text onPress={onBack} style={{ color: colors.sage, fontSize: 14, fontWeight: '800', paddingVertical: 8 }}>‹  Back</Text>
          <Brand compact />
        </View>
        <Eyebrow>MAKE IT YOURS</Eyebrow>
        <Text style={pageStyles.title}>Ride settings</Text>
        <Text style={[pageStyles.subtitle, { marginBottom: 22 }]}>Your preferences are saved on this device for the native player integration.</Text>

        <Panel style={{ marginBottom: 14 }}>
          <Eyebrow>PLAYER PREFERENCES</Eyebrow>
          <PreferenceRow title="Clean up local tracks on leave" detail="Remove this channel's cached audio when you explicitly leave or it ends." value={preferences.autoDeleteOnExit} onToggle={() => toggle('autoDeleteOnExit')} />
          <PreferenceRow title="Lower music during intercom" detail="Preference is retained for the voice feature planned for a later phase." value={preferences.duckMusicOnVoice} onToggle={() => toggle('duckMusicOnVoice')} />
          <View style={{ borderBottomWidth: 0 }}><PreferenceRow title="Sync when joining" detail="Report locally available channel tracks when you join." value={preferences.autoSyncOnJoin} onToggle={() => toggle('autoSyncOnJoin')} /></View>
        </Panel>

        <Panel style={{ marginBottom: 14 }}>
          <Eyebrow>SERVER CONNECTION</Eyebrow>
          <Text style={{ color: colors.ink, fontSize: 18, fontWeight: '800', marginBottom: 14 }}>RideSync server</Text>
          <Field label="Base URL" value={serverInput} onChangeText={setServerInput} placeholder="https://ridesync-api-xq1v.onrender.com" keyboardType="url" autoCapitalize="none" />
          <View style={{ marginTop: 13 }}><AppButton label="Save server address" variant="secondary" compact onPress={saveServerUrl} loading={saving} /></View>
          <Text style={{ color: colors.muted, fontSize: 12, lineHeight: 18, marginTop: 12 }}>For Android Emulator use http://10.0.2.2:8000, or use adb reverse with http://127.0.0.1:8000.</Text>
          {notice ? <Text style={{ color: colors.sage, fontSize: 12, marginTop: 12 }}>{notice}</Text> : null}
          <ErrorBanner message={error} />
        </Panel>

        <Panel style={{ backgroundColor: colors.cardSubtle, shadowOpacity: 0 }}>
          <Eyebrow>LOCAL STORAGE</Eyebrow>
          <Text style={{ color: colors.ink, fontSize: 16, fontWeight: '800' }}>Private to this device</Text>
          <Text style={{ color: colors.muted, fontSize: 13, lineHeight: 19, marginTop: 6 }}>Cached audio: {(cacheBytes / (1024 * 1024)).toFixed(2)} MB</Text>
          <View style={{ marginTop: 13 }}><AppButton label="Clear all cached songs" variant="secondary" compact onPress={clearCachedSongs} loading={cacheBusy} /></View>
          {notice ? <Text style={{ color: colors.sage, fontSize: 12, marginTop: 12 }}>{notice}</Text> : null}
          <ErrorBanner message={error} />
        </Panel>
        <View style={{ height: 24 }} />
      </ScrollView>
    </View>
  );
}
