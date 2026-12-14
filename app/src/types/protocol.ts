export type RideUser = { id: string; username: string };

export type Channel = {
  code: string;
  name: string;
  admin_id: string;
  dj_id: string;
  manifest_version: number;
  is_active?: boolean;
};

export type ChannelMember = {
  user_id: string;
  username: string;
  synced_count: number;
  total_count: number;
  joined_at_ms?: number;
};

export type ManifestTrack = {
  index: number;
  title: string;
  yt_id?: string;
  duration_ms: number;
  filename?: string;
  size?: number;
  download_url?: string;
};

export type Manifest = {
  version: number;
  source_url: string;
  playlist_name: string;
  tracks: ManifestTrack[];
  updated_at_ms?: number;
};

export type PlaybackState = {
  seq: number;
  track_index: number;
  state: 'stopped' | 'playing' | 'paused';
  position_ms: number;
  updated_at_server_ms: number;
};

export type RoomSnapshot = {
  type?: 'ROOM_SNAPSHOT';
  channel: Channel;
  members: ChannelMember[];
  manifest: Manifest | null;
  playback: PlaybackState;
  server_ts_ms: number;
};

export type AuthResponse = { token: string; user: RideUser };
export type SpotifyTrackPreview = { index: number; query: string; url: string | null };
export type SpotifyExtractResponse = {
  kind: 'playlist' | 'album' | 'track';
  playlist_name: string;
  tracks: SpotifyTrackPreview[];
};

export type RoomEvent = Record<string, unknown> & { type: string };
