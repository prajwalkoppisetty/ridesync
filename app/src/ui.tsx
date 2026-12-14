import React from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type TextInputProps,
  type ViewStyle,
} from 'react-native';
import { colors, radii } from './theme';

const rideSyncLogo = require('./assets/ridesynclogo.png');

export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <View style={styles.brandRow}>
      <Image source={rideSyncLogo} style={[styles.brandMark, compact && styles.brandMarkCompact]} resizeMode="cover" />
      <Text style={[styles.brandName, compact && styles.brandNameCompact]}>Ride<Text style={styles.brandAccent}>Sync</Text></Text>
    </View>
  );
}

export function Eyebrow({ children }: { children: React.ReactNode }) {
  return <Text style={styles.eyebrow}>{children}</Text>;
}

export function Panel({ children, style }: { children: React.ReactNode; style?: ViewStyle }) {
  return <View style={[styles.panel, style]}>{children}</View>;
}

export function AppButton({
  label,
  onPress,
  variant = 'primary',
  disabled = false,
  loading = false,
  compact = false,
}: {
  label: string;
  onPress: () => void;
  variant?: 'primary' | 'secondary' | 'quiet' | 'danger';
  disabled?: boolean;
  loading?: boolean;
  compact?: boolean;
}) {
  const bg = variant === 'primary' ? colors.orange : variant === 'danger' ? colors.redWash : variant === 'quiet' ? 'transparent' : colors.sageWash;
  const fg = variant === 'primary' ? colors.white : variant === 'danger' ? colors.red : variant === 'quiet' ? colors.muted : colors.sage;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled || loading}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        compact && styles.buttonCompact,
        { backgroundColor: bg, opacity: disabled ? 0.48 : pressed ? 0.84 : 1 },
        variant === 'secondary' && styles.buttonBorder,
      ]}>
      {loading ? <ActivityIndicator color={fg} /> : <Text style={[styles.buttonText, { color: fg }, compact && styles.buttonTextCompact]}>{label}</Text>}
    </Pressable>
  );
}

export function Field({ label, containerStyle, ...props }: TextInputProps & { label: string; containerStyle?: ViewStyle }) {
  return (
    <View style={[styles.fieldWrap, containerStyle]}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <TextInput
        placeholderTextColor={colors.soft}
        selectionColor={colors.orange}
        autoCapitalize="none"
        style={styles.input}
        {...props}
      />
    </View>
  );
}

export function Pill({ label, tone = 'sage' }: { label: string; tone?: 'sage' | 'orange' | 'green' | 'neutral' | 'red' }) {
  const tones = {
    sage: [colors.sageWash, colors.sage],
    orange: [colors.orangeWash, colors.orangeDark],
    green: [colors.greenWash, colors.green],
    neutral: [colors.cardSubtle, colors.muted],
    red: [colors.redWash, colors.red],
  } as const;
  const [backgroundColor, color] = tones[tone];
  return <View style={[styles.pill, { backgroundColor }]}><Text style={[styles.pillText, { color }]}>{label}</Text></View>;
}

export function ErrorBanner({ message }: { message?: string | null }) {
  if (!message) return null;
  return <View style={styles.errorBanner}><Text style={styles.errorText}>{message}</Text></View>;
}

export const pageStyles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.canvas },
  scroll: { flexGrow: 1, paddingHorizontal: 22, paddingTop: 12, paddingBottom: 34 },
  topBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 28 },
  title: { color: colors.ink, fontSize: 30, lineHeight: 35, fontWeight: '800', letterSpacing: -0.8 },
  subtitle: { marginTop: 8, color: colors.muted, fontSize: 15, lineHeight: 22 },
});

const styles = StyleSheet.create({
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  brandMark: { width: 34, height: 34, borderRadius: 11, overflow: 'hidden', backgroundColor: '#161412' },
  brandMarkCompact: { width: 28, height: 28, borderRadius: 9 },
  brandName: { fontSize: 19, fontWeight: '900', color: colors.ink, letterSpacing: -0.8 },
  brandNameCompact: { fontSize: 16 },
  brandAccent: { color: colors.orange },
  eyebrow: { marginBottom: 10, fontSize: 11, fontWeight: '800', letterSpacing: 1.7, color: colors.sage },
  panel: { padding: 20, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border, borderRadius: radii.card, shadowColor: '#57412F', shadowOpacity: 0.055, shadowRadius: 18, shadowOffset: { width: 0, height: 8 }, elevation: 2 },
  button: { minHeight: 54, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 20, borderRadius: radii.control, backgroundColor: colors.orange },
  buttonCompact: { minHeight: 42, paddingHorizontal: 15, borderRadius: 12 },
  buttonBorder: { borderWidth: 1, borderColor: '#D8E4DD' },
  buttonText: { fontSize: 15, fontWeight: '800', letterSpacing: 0.1 },
  buttonTextCompact: { fontSize: 13 },
  fieldWrap: { gap: 8 },
  fieldLabel: { color: colors.ink, fontSize: 13, fontWeight: '700' },
  input: { minHeight: 52, paddingHorizontal: 15, borderWidth: 1, borderColor: colors.border, borderRadius: radii.control, backgroundColor: colors.cardSubtle, color: colors.ink, fontSize: 15 },
  pill: { alignSelf: 'flex-start', borderRadius: radii.pill, paddingHorizontal: 11, paddingVertical: 7 },
  pillText: { fontSize: 11, fontWeight: '800', letterSpacing: 0.2 },
  errorBanner: { padding: 13, backgroundColor: colors.redWash, borderRadius: 12, borderWidth: 1, borderColor: '#F3C6C4' },
  errorText: { color: colors.red, fontSize: 13, lineHeight: 18, fontWeight: '600' },
});
