# RideSync Mobile (React Native Android) — Implementation Plan

This plan covers building the **RideSync Android app** in React Native with **self-hosted on-device downloading** (zero audio files stored or proxied by the server), user login, admin-controlled channels, metadata-only playback sync, WebRTC voice intercom, and user-configurable cleanup on exit.

---

## 1. High-Level System Architecture

```mermaid
flowchart LR
    Admin["Admin Phone (React Native)"]
    Rider["Rider Phone(s) (React Native)"]
    Server["FastAPI Room Server (Auth + WS State)"]
    SFU["LiveKit / WebRTC SFU (Opus Voice)"]
    Spotify["Spotify Embed Page"]
    YT["YouTube Audio Streams"]

    Admin -- "1. Scrape track list" --> Spotify
    Admin -- "2. Resolve exact yt_id (on-device)" --> YT
    Admin -- "3. Publish manifest JSON" --> Server
    Server -- "4. Broadcast manifest + play/seek metadata" --> Rider
    Rider -- "5. Self-hosted download by yt_id (.m4a)" --> YT
    Admin <-- "6. Adaptive Opus intercom" --> SFU
    Rider <-- "6. Adaptive Opus intercom" --> SFU
```

### Core Design Principles
- **Zero media bandwidth on server:** The backend never downloads, stores, or streams `.mp3`/`.m4a` files. It only handles auth, room membership, manifest JSON, clock-sync pings, and playback state events.
- **Deterministic manifest pinning:** Only the **Admin's phone** searches YouTube (`ytsearch1:`) and resolves each track into `{ index, title, yt_id, duration_ms }`. Every joining rider downloads that exact `yt_id` so audio durations match across all devices.
- **Native `.m4a` on mobile:** Android `ExoPlayer` (`react-native-track-player`) plays `.m4a`/`.opus` natively, avoiding FFmpeg MP3 re-encoding CPU/battery overhead.
- **App-private storage:** Tracks live inside Android's `Context.filesDir/channels/<channelId>/`, enabling background playback and automatic deletion on exit based on user settings.

---

## 2. Chosen Stack

| Layer | Technology | Why |
| :--- | :--- | :--- |
| **Mobile App** | React Native (Bare workflow or Expo Dev Client, Android-first) | Needed to bundle native Android modules (`youtubedl-android`, Foreground Service). |
| **On-Device Extractor** | `youtubedl-android` (Kotlin Native Module) | Proven Android wrapper around `yt-dlp` for resolving `yt_id` and downloading `.m4a` streams directly on-device. |
| **Audio Playback** | `react-native-track-player` (Media3 / ExoPlayer) | Background Foreground Service, Bluetooth helmet controls, millisecond seeking, and volume ducking. |
| **Local Storage** | `react-native-fs` | Writes/reads private `DocumentDirectoryPath/channels/<channelId>/` and deletes folders cleanly on exit. |
| **Voice Intercom** | `@livekit/react-native` (or `react-native-webrtc`) | Adaptive Opus SFU voice channel with automatic ICE restart after tunnel dropouts. |
| **Backend Server** | Python FastAPI + WebSockets + SQLite (extending [`api.py`](../SPOTIFY_PLAYLIST_DOWNLOADER_PYTHON/api.py)) | Reuses existing repo Python stack; tiny footprint (runs free-tier cloud or home server). |

---

## 3. Target Repository Layout

```text
Intercom_trail/
├── SPOTIFY_PLAYLIST_DOWNLOADER_PYTHON/   # Existing desktop/web tools + extended room server
│   ├── CODE.py
│   ├── api.py                            # Existing HTTP routes + new Auth & WS channel routes
│   └── room_server.py                    # Auth (JWT + SQLite) & WebSocket channel state manager
└── ridesync/                             # New React Native Android app + docs
    ├── implementation_plan.md
    ├── android/
    │   └── app/src/main/java/.../
    │       └── YtDlpBridgeModule.kt      # Native Kotlin bridge to youtubedl-android
    └── src/
        ├── services/
        │   ├── spotifyEmbed.ts           # Port of extract_spotify_details() in TypeScript
        │   ├── downloader.ts             # Concurrent self-hosted download queue + retry
        │   ├── socketSync.ts             # WebSocket client + NTP clock-offset sync
        │   ├── playerSync.ts             # TrackPlayer controller + drift correction
        │   └── cacheManager.ts           # User-setting channel cleanup & storage checks
        ├── store/
        │   └── useRideStore.ts           # Auth, channel state, manifest, rider readiness, settings
        └── screens/
            ├── LoginScreen.tsx
            ├── ChannelLobbyScreen.tsx    # Create / Join channel
            ├── ChannelRoomScreen.tsx     # Playlist paste, sync progress, DJ controls, intercom
            └── SettingsScreen.tsx        # Auto-delete on exit, audio quality, voice ducking
```

---

## 4. Phase-by-Phase Implementation

### Phase 1 — Auth & Channel Metadata Server (Backend)
Extend [`api.py`](../SPOTIFY_PLAYLIST_DOWNLOADER_PYTHON/api.py) with a lightweight `room_server.py` module:
1. **User Authentication (SQLite + JWT):**
   - `POST /api/auth/register` & `POST /api/auth/login` (username + hashed password → JWT token).
2. **Channel Lifecycle:**
   - `POST /api/channels` → creates a 6-character channel code (e.g., `RD7X2K`), sets `admin_id = current_user.id`, `dj_id = current_user.id`.
   - `POST /api/channels/{code}/join` → validates code and returns initial channel snapshot.
3. **WebSocket Room Protocol (`WS /ws/channels/{code}?token=...`):**
   - `PING` / `PONG`: `{ client_ts_ms }` → `{ client_ts_ms, server_ts_ms }` for clock-offset calculation.
   - `PUBLISH_MANIFEST` (Admin only): broadcasts `{ tracks: [{ index, title, yt_id, duration_ms }] }`.
   - `SYNC_STATUS` (Riders): sends `{ synced_indices: number[], total: number }` so Admin sees live readiness (`17/17`).
   - `PLAYBACK_CONTROL` (DJ Authority only): broadcasts `{ index, state: "playing" | "paused", position_ms, server_ts_ms }`.
   - `DELEGATE_DJ` (Admin only): updates `dj_id` so another rider can control playback.
   - `LEAVE_CHANNEL`: removes rider cleanly (and closes room if Admin ends session).

---

### Phase 2 — React Native App Setup & Native `youtubedl-android` Bridge
> **Note:** Expo Go cannot run custom native C/Python libraries like `youtubedl-android` or `react-native-track-player`. Initialize React Native using **Expo Prebuild (Dev Client)** or **React Native CLI** so Android Gradle builds `android/` natively.

1. Add `com.github.yausername.youtubedl-android:library` to `android/app/build.gradle` (JitPack).
2. Create `YtDlpBridgeModule.kt` exposing two async methods to JS:
   - `resolveTrack(query: String)`: runs `yt-dlp --dump-single-json --no-playlist ytsearch1:<query>` and returns `{ ytId, title, durationMs }`.
   - `downloadAudio(ytId: String, destPath: String)`: downloads `https://www.youtube.com/watch?v=<ytId>` with `-f bestaudio[ext=m4a]/bestaudio` directly into `destPath` (with 1 retry + `--force-ipv4` on transient 403).
3. Initialize `youtubedl-android` in `MainApplication.kt` on app startup (and support `YoutubeDL.getInstance().updateYoutubeDL()` so extractor updates don't require rebuilding the APK).

---

### Phase 3 — Self-Hosted Manifest & Automatic Sync Engine (App)
1. **Spotify Embed Parser (`spotifyEmbed.ts`):**
   - Port the `__NEXT_DATA__` extraction logic from [`CODE.py`](../SPOTIFY_PLAYLIST_DOWNLOADER_PYTHON/CODE.py) to `fetch()` in TypeScript for `playlist`, `album`, and `track` URLs.
2. **Admin Manifest Flow:**
   - Admin pastes Spotify URL → app extracts track list → shows checklist (with single Select/Deselect All toggle) → Admin taps **Publish to Channel**.
   - App resolves each selected track's `yt_id` in parallel (worker pool size 4) and sends `PUBLISH_MANIFEST` over WebSocket.
3. **Rider Auto-Sync Flow:**
   - Receiving `MANIFEST_PUBLISHED` triggers `downloader.ts` automatically.
   - **Priority order:** downloads the active/first track (`index: 1`) + next 2 tracks first, then remaining tracks (`maxConcurrency = 3`) into `DocumentDirectoryPath/channels/<channelId>/<index>.m4a`.
   - Skips any track file that already exists locally with non-zero size.
   - Emits `SYNC_STATUS` updates after each completed track.

---

### Phase 4 — Metadata Playback Sync & Clock-Skew Compensation
1. **Clock-Offset Estimation (`socketSync.ts`):**
   - Send 5 `PING` frames on channel join (and 1 every 30s).
   - Compute `offset = server_ts_ms - (t0 + t1) / 2` using the lowest-RTT sample so `estimatedServerNow() = Date.now() + offset`.
2. **Playback Execution (`playerSync.ts`):**
   - Register `react-native-track-player` background service (`PlaybackService.ts`).
   - When `PLAYBACK_CONTROL` arrives:
     - Look up local file `channels/<channelId>/<index>.m4a`.
     - If missing (rider still syncing), keep audio muted/idle for this track and auto-jump once downloaded.
     - Target position: `targetPos = position_ms + (state === "playing" ? estimatedServerNow() - server_ts_ms : 0)`.
     - Load track, seek to `targetPos`, and play/pause.
   - **Periodic Drift Heartbeat:** Admin broadcasts position every 5s; riders only call `TrackPlayer.seekTo()` if `|localPos - targetPos| > 200 ms` (avoids audible stutter).

---

### Phase 5 — WebRTC Group Intercom & Audio Ducking
1. Connect riders to a LiveKit room matching `<channelId>` with adaptive Opus (`12–48 kbps`) and automatic ICE restart on network change / tunnel exit.
2. Listen to LiveKit active-speaker events: when remote riders are speaking and the user's `duckMusicOnVoice` setting is enabled, smoothly lower `TrackPlayer.setVolume(0.25)`, restoring `1.0` ~500 ms after speech stops.

---

### Phase 6 — User Settings & Exit Cleanup
1. Persist settings in `AsyncStorage`:
   - `autoDeleteOnExit: boolean` (default `true`)
   - `duckMusicOnVoice: boolean` (default `true`)
   - `autoSyncOnJoin: boolean` (default `true`)
2. **Cleanup Guard:** Only delete `channels/<channelId>/` on an **explicit Leave/End Channel** button press (never on an unexpected WebSocket/network drop during a ride).

---

## 5. Verification Plan
1. **Backend Unit Tests (`pytest`):** Test JWT auth, channel creation/join, admin-only permissions for `PUBLISH_MANIFEST` / `DELEGATE_DJ`, and WebSocket broadcast routing.
2. **Android Native Bridge Smoke Test:** Build debug APK on a physical Android phone (`adb` / Android Studio) and verify `YtDlpBridgeModule` resolves and downloads `.m4a` files for a Spotify album into app-private storage.
3. **Two-Device Real-World Sync Test:** Run Admin + Rider on two Android phones over hotspot/Wi-Fi, trigger Play/Pause/Seek/Track-Skip, toggle Airplane Mode for 10s (simulating a tunnel) to confirm local music continues uninterrupted and voice reconnects on signal return, then tap **Leave Channel** to verify private cache deletion matches the `autoDeleteOnExit` setting.
