import { NativeModules, Platform } from 'react-native';

export type PickedAudioFile = {
  uri: string;
  path: string;
  name: string;
  size: number;
  mimeType: string;
};

type NativeAudioPicker = {
  pickAudioFiles: () => Promise<PickedAudioFile[]>;
  cleanupPickedFiles: () => void;
};

function getNativePicker(): NativeAudioPicker | null {
  const mod = NativeModules.RideSyncAudioPicker as NativeAudioPicker | undefined;
  return mod && typeof mod.pickAudioFiles === 'function' ? mod : null;
}

export function cleanTrackTitle(filename: string): string {
  const stripped = filename
    .trim()
    .replace(/\.[a-zA-Z0-9]{1,5}$/, '')
    .replace(/^\d{1,3}\s*[-._)]\s*/, '')
    .trim();
  return stripped || filename.trim() || 'Audio Track';
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb >= 0.1) return `${mb.toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export async function pickAudioFilesFromDevice(): Promise<PickedAudioFile[]> {
  if (Platform.OS !== 'android') {
    throw new Error('Phone audio picker is currently supported on Android.');
  }
  const picker = getNativePicker();
  if (!picker) {
    throw new Error('Phone audio picker module is missing. Rebuild or reinstall the latest APK.');
  }
  const picked = await picker.pickAudioFiles();
  return Array.isArray(picked) ? picked.filter(item => item && item.path && item.size > 0) : [];
}

export function cleanupPickedDeviceAudio(): void {
  getNativePicker()?.cleanupPickedFiles?.();
}
