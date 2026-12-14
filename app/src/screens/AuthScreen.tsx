import React, { useState } from 'react';
import { ScrollView, StatusBar, Text, View } from 'react-native';
import { apiRequest, updateServerUrl } from '../services/apiClient';
import type { AuthResponse } from '../types/protocol';
import { AppButton, Brand, ErrorBanner, Eyebrow, Field, Panel, Pill, pageStyles } from '../ui';
import { colors } from '../theme';

export function AuthScreen({
  serverUrl,
  onServerUrlChange,
  onAuthenticated,
}: {
  serverUrl: string;
  onServerUrlChange: (value: string) => void;
  onAuthenticated: (session: AuthResponse) => Promise<void>;
}) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [serverInput, setServerInput] = useState(serverUrl);
  const [showServer, setShowServer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit() {
    setError('');
    const cleanUsername = username.trim();
    if (mode === 'register' && !/^[a-zA-Z0-9_]{3,24}$/.test(cleanUsername)) {
      setError('Choose a username with 3–24 letters, numbers, or underscores.');
      return;
    }
    if (mode === 'register' && password.length < 6) {
      setError('Your password must be at least 6 characters.');
      return;
    }
    if (password.length > 128) {
      setError('Your password must be 128 characters or fewer.');
      return;
    }
    setBusy(true);
    try {
      const url = await updateServerUrl(serverInput);
      onServerUrlChange(url);
      const session = await apiRequest<AuthResponse>(
        mode === 'login' ? '/api/auth/login' : '/api/auth/register',
        { method: 'POST', body: JSON.stringify({ username: cleanUsername, password }) },
      );
      await onAuthenticated(session);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not sign in. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={pageStyles.screen}>
      <StatusBar barStyle="dark-content" />
      <ScrollView contentContainerStyle={pageStyles.scroll} keyboardShouldPersistTaps="handled">
        <View style={pageStyles.topBar}><Brand /><Pill label="ANDROID · EARLY ACCESS" tone="orange" /></View>

        <View style={{ paddingTop: 10, paddingBottom: 26 }}>
          <Eyebrow>RIDE TOGETHER</Eyebrow>
          <Text style={[pageStyles.title, { fontSize: 38, lineHeight: 43 }]}>Your crew,{ '\n' }connected.</Text>
          <Text style={[pageStyles.subtitle, { maxWidth: 340 }]}>Create a private ride channel for your crew. Intercom and synchronized audio are being connected to the native app.</Text>
        </View>

        <Panel>
          <View style={{ flexDirection: 'row', padding: 4, borderRadius: 14, backgroundColor: colors.cardSubtle, marginBottom: 22 }}>
            {(['login', 'register'] as const).map(value => {
              const active = mode === value;
              return (
                <Text
                  key={value}
                  onPress={() => { setMode(value); setError(''); }}
                  style={{ flex: 1, textAlign: 'center', paddingVertical: 11, borderRadius: 11, color: active ? colors.ink : colors.muted, backgroundColor: active ? colors.white : 'transparent', fontWeight: '800', overflow: 'hidden' }}>
                  {value === 'login' ? 'Log in' : 'Create account'}
                </Text>
              );
            })}
          </View>

          <View style={{ gap: 16 }}>
            <Field label="Username" value={username} onChangeText={setUsername} placeholder="Your ride name" autoCapitalize="none" returnKeyType="next" />
            <Field label="Password" value={password} onChangeText={setPassword} placeholder="At least 6 characters" secureTextEntry returnKeyType="done" onSubmitEditing={submit} />
            {mode === 'register' && <Text style={{ color: colors.muted, fontSize: 12 }}>3–24 letters, numbers, or underscores. Password must be at least 6 characters.</Text>}
            <ErrorBanner message={error} />
            <AppButton label={mode === 'login' ? 'Log in to RideSync  →' : 'Create my account  →'} onPress={submit} loading={busy} />
          </View>
        </Panel>

        <View style={{ alignItems: 'center', marginTop: 18 }}>
          <Text onPress={() => setShowServer(value => !value)} style={{ color: colors.sage, fontSize: 13, fontWeight: '700', padding: 10 }}>
            {showServer ? '− Hide server connection' : '+ Configure server connection'}
          </Text>
          {showServer && (
            <Panel style={{ width: '100%', marginTop: 8 }}>
              <Field label="RideSync server URL" value={serverInput} onChangeText={setServerInput} placeholder="https://ridesync-api-xq1v.onrender.com" keyboardType="url" autoCapitalize="none" />
              <Text style={{ color: colors.muted, fontSize: 12, lineHeight: 18, marginTop: 10 }}>For an Android emulator, use 10.0.2.2:8000 or connect your phone with adb reverse.</Text>
            </Panel>
          )}
          <Text style={{ color: colors.soft, fontSize: 12, marginTop: 14 }}>Private channels · Built for the road</Text>
        </View>
      </ScrollView>
    </View>
  );
}
