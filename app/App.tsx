import React, { useEffect, useState } from 'react';
import { ActivityIndicator, StatusBar, Text, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { AuthScreen } from './src/screens/AuthScreen';
import { LobbyScreen } from './src/screens/LobbyScreen';
import { RoomScreen } from './src/screens/RoomScreen';
import { SettingsScreen, type RidePreferences } from './src/screens/SettingsScreen';
import { restoreServerUrl } from './src/services/apiClient';
import type { AuthResponse, RoomSnapshot, RideUser } from './src/types/protocol';
import { colors } from './src/theme';

const TOKEN_KEY = 'ridesync.authToken';
const USER_KEY = 'ridesync.currentUser';
const PREFERENCES_KEY = 'ridesync.preferences';
const DEFAULT_PREFERENCES: RidePreferences = {
  autoDeleteOnExit: true,
  duckMusicOnVoice: true,
  autoSyncOnJoin: true,
};

type Screen = 'auth' | 'lobby' | 'room' | 'settings';

export default function App() {
  const [screen, setScreen] = useState<Screen>('auth');
  const [returnScreen, setReturnScreen] = useState<'lobby' | 'room'>('lobby');
  const [token, setToken] = useState('');
  const [user, setUser] = useState<RideUser | null>(null);
  const [roomSnapshot, setRoomSnapshot] = useState<RoomSnapshot | null>(null);
  const [serverUrl, setServerUrl] = useState('https://ridesync-api-xq1v.onrender.com');
  const [preferences, setPreferences] = useState<RidePreferences>(DEFAULT_PREFERENCES);
  const [restoring, setRestoring] = useState(true);

  useEffect(() => {
    let mounted = true;
    async function restore() {
      try {
        const [savedToken, savedUser, savedPreferences, savedServer] = await Promise.all([
          AsyncStorage.getItem(TOKEN_KEY),
          AsyncStorage.getItem(USER_KEY),
          AsyncStorage.getItem(PREFERENCES_KEY),
          restoreServerUrl(),
        ]);
        if (!mounted) return;
        setServerUrl(savedServer);
        if (savedPreferences) setPreferences({ ...DEFAULT_PREFERENCES, ...JSON.parse(savedPreferences) });
        if (savedToken && savedUser) {
          setToken(savedToken);
          setUser(JSON.parse(savedUser) as RideUser);
          setScreen('lobby');
        }
      } catch {
        if (mounted) setPreferences(DEFAULT_PREFERENCES);
      } finally {
        if (mounted) setRestoring(false);
      }
    }
    restore();
    return () => { mounted = false; };
  }, []);

  async function authenticate(session: AuthResponse) {
    await Promise.all([
      AsyncStorage.setItem(TOKEN_KEY, session.token),
      AsyncStorage.setItem(USER_KEY, JSON.stringify(session.user)),
    ]);
    setToken(session.token);
    setUser(session.user);
    setScreen('lobby');
  }

  async function logout() {
    await Promise.all([AsyncStorage.removeItem(TOKEN_KEY), AsyncStorage.removeItem(USER_KEY)]);
    setToken('');
    setUser(null);
    setRoomSnapshot(null);
    setScreen('auth');
  }

  async function savePreferences(next: RidePreferences) {
    setPreferences(next);
    await AsyncStorage.setItem(PREFERENCES_KEY, JSON.stringify(next));
  }

  function openSettings(from: 'lobby' | 'room') {
    setReturnScreen(from);
    setScreen('settings');
  }

  const inRoomSession = Boolean(user && token && roomSnapshot && (screen === 'room' || (screen === 'settings' && returnScreen === 'room')));

  const content = restoring ? (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.canvas, gap: 12 }}>
      <ActivityIndicator color={colors.orange} size="large" />
      <Text style={{ color: colors.muted, fontWeight: '600' }}>Getting your ride ready…</Text>
    </View>
  ) : screen === 'auth' || !user || !token ? (
    <AuthScreen
      serverUrl={serverUrl}
      onServerUrlChange={setServerUrl}
      onAuthenticated={authenticate}
    />
  ) : (
    <>
      {inRoomSession && roomSnapshot ? (
        <View style={{ flex: 1, display: screen === 'room' ? 'flex' : 'none' }}>
          <RoomScreen
            initialSnapshot={roomSnapshot}
            token={token}
            user={user}
            preferences={preferences}
            onLeave={() => { setRoomSnapshot(null); setScreen('lobby'); }}
            onSettings={() => openSettings('room')}
          />
        </View>
      ) : null}
      {screen === 'settings' ? (
        <SettingsScreen
          serverUrl={serverUrl}
          preferences={preferences}
          onPreferencesChange={savePreferences}
          onServerUrlChange={setServerUrl}
          onBack={() => setScreen(returnScreen)}
        />
      ) : !inRoomSession ? (
        <LobbyScreen
          user={user}
          token={token}
          onOpenSettings={() => openSettings('lobby')}
          onJoined={snapshot => { setRoomSnapshot(snapshot); setScreen('room'); }}
          onLogout={logout}
        />
      ) : null}
    </>
  );

  return (
    <SafeAreaProvider>
      <StatusBar barStyle="dark-content" />
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.canvas }} edges={['top', 'right', 'bottom', 'left']}>
        {content}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
