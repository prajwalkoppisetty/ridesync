# RideSync Mobile (React Native Android) — Implementation Plan (v2 — Reviewed & Hardened)

This plan specifies building the **RideSync Android app** in React Native with **self-hosted on-device downloading** (zero audio bytes stored or proxied by the server), JWT user auth, admin-controlled channels, metadata-only playback sync with clock-skew compensation, LiveKit WebRTC voice intercom, and user-configurable cache cleanup on exit.

> **Review Revision Summary:** Updated from v1 to resolve concrete gaps across existing codebase compatibility (`api.py`, `requirements.txt`, `host` binding), SQLite schema & migrations, JWT/WebSocket RBAC & disconnect edge cases, LiveKit token provisioning, Android `youtubedl-android` native packaging (`extractNativeLibs`), Android `AudioFocus`/Bluetooth routing between `ExoPlayer` and WebRTC, manifest versioning/cancellation races, reconnect `ROOM_SNAPSHOT` catch-up, and unambiguous DTOs/contracts. Each change is tagged with **[Added/Updated]**.

---

## 1. High-Level System Architecture

```mermaid
flowchart LR
    Admin["Admin Phone (React Native)"]
    Rider["Rider Phone(s) (React Native)"]
    Server["FastAPI Room Server (Auth + SQLite + WS State)"]
    SFU["LiveKit SFU (Opus Voice)"]
    Spotify["Spotify Embed Page"]
    YT["YouTube Audio Streams"]

    Admin -- "1. Scrape track list" --> Spotify
    Admin -- "2. Resolve exact yt_id (on-device)" --> YT
    Admin -- "3. Publish versioned manifest JSON" --> Server
    Server -- "4. Broadcast manifest + play/seek metadata" --> Rider
    Rider -- "5. Self-hosted download by yt_id (.m4a)" --> YT
    Admin <-- "6. Adaptive Opus intercom (token from Server)" --> SFU
    Rider <-- "6. Adaptive Opus intercom (token from Server)" --> SFU
```

### Core Design Principles
- **Zero media bandwidth on server:** The backend never downloads, stores, or proxies `.mp3`/`.m4a` files for mobile channels. It handles auth, room state, versioned manifests, clock-sync pings, LiveKit token minting, and playback metadata.
- **Deterministic manifest pinning:** Only the **Admin's phone** searches YouTube (`ytsearch1:`) and resolves each track into `{ index, title, yt_id, duration_ms }`. Joining riders download that exact `yt_id` so track durations match across all devices.
- **Native `.m4a` on mobile (no FFmpeg binary required):** Android `Media3 / ExoPlayer` (`react-native-track-player`) plays `.m4a`/`.opus` natively, eliminating FFmpeg transcoding CPU/battery drain and ~40 MB of APK bloat.
- **App-private storage:** Tracks live inside Android's `Context.filesDir/channels/<channelId>/`, enabling background playback, resume/skip checks, and automatic deletion on exit based on user settings.

---

## 2. Existing Codebase Alignment & Environment Config

> **[Added — Rationale: Cross-referencing [`api.py`](./SPOTIFY_PLAYLIST_DOWNLOADER_PYTHON/api.py) and [`requirements.txt`](./SPOTIFY_PLAYLIST_DOWNLOADER_PYTHON/requirements.txt) revealed missing dependencies, a loopback-only bind (`127.0.0.1`) unreachable from phones, and a folder collision if React Native CLI initializes directly into `ridesync/`.]**

1. **Dependencies (`ridesync/SPOTIFY_PLAYLIST_DOWNLOADER_PYTHON/requirements.txt`):**
   - Currently lists only `streamlit`, `spotdl`, `yt-dlp` even though `api.py` imports `fastapi`, `uvicorn`, `pydantic`, `python-multipart`.
   - Update `requirements.txt` to explicitly pin runtime dependencies for `api.py` + `room_server.py`:
     - `fastapi`, `uvicorn[standard]`, `pydantic`, `python-multipart`, `PyJWT`, `bcrypt`, `livekit-api` (optional at runtime if voice disabled), `pytest`, `httpx`.
2. **Server Host/Port & Environment Variables (`ridesync/SPOTIFY_PLAYLIST_DOWNLOADER_PYTHON/`):**
   - Currently `api.py` hardcodes `uvicorn.run(app, host="127.0.0.1", port=8000, reload=False)`.
   - Parameterize via env vars with safe defaults:
     - `RIDESYNC_HOST` (default `127.0.0.1` for desktop web UI; set to `0.0.0.0` when serving mobile devices on LAN/VPS).
     - `RIDESYNC_PORT` (default `8000`).
     - `RIDESYNC_DB_PATH` (default `<tempdir>/ridesync-room/ridesync.db` or `./data/ridesync.db`).
     - `RIDESYNC_JWT_SECRET` (required in prod; dev generates/persists a local secret file outside git if unset).
     - `RIDESYNC_JWT_TTL_HOURS` (default `168` / 7 days).
     - `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` (optional; if omitted, voice token endpoint returns `voice_enabled: false` so Phases 1–4 run without a LiveKit server).
3. **Preserve Existing Web Routes:**
   - Keep all existing routes in `api.py` (`/`, `/styles.css`, `/app.js`, `/api/extract`, `/api/download`, `/api/status/{job_id}`, `/api/jobs/{job_id}/tracks/{track_index}`, `/api/zip/{job_id}`, `/api/library/tracks`) untouched; mount `room_server.py` routers (`auth_router`, `channel_router`, `ws_router`) onto `app` inside FastAPI `lifespan`.
4. **React Native Project Directory (`ridesync/app/`):**
   - Place the React Native project in `ridesync/app/` (not directly in `ridesync/`) so `npx @react-native-community/cli init` succeeds without colliding with `ridesync/implementation_plan.md`.
   - Store mobile endpoint config in `ridesync/app/src/config/env.ts` (`API_BASE_URL`, `WS_BASE_URL`, configurable on Login/Settings screen for easy LAN IP switching during testing without rebuilding APK).

---

## 3. Target Repository Layout

```text
Intercom_trail/
└── ridesync/
    ├── implementation_plan.md
    ├── SPOTIFY_PLAYLIST_DOWNLOADER_PYTHON/   # Existing desktop/web tools + extended room server
    │   ├── CODE.py
    │   ├── api.py                            # Mounts room_router + ws_router; env-driven host/port
    │   ├── room_server.py                    # [New] SQLite schema, JWT auth, channel REST + WS engine
    │   ├── requirements.txt                  # [Updated] Complete backend dependencies
    │   └── tests/
    │       ├── test_room_auth_and_channels.py  # [New] pytest suite for auth, RBAC, WS sync
    │       └── test_spotify_extract.py
    └── app/                                  # [New] React Native Android app (RN CLI, TypeScript)
        ├── package.json
        ├── tsconfig.json
        ├── index.js
        ├── android/
        │   ├── build.gradle                # JitPack repo + Kotlin/AGP config
        │   └── app/
        │       ├── build.gradle            # youtubedl-android + packagingOptions jniLibs
        │       └── src/main/
        │           ├── AndroidManifest.xml # Foreground services, audio, BT, network cleartext (debug)
        │           └── java/com/ridesync/
        │               ├── MainApplication.kt
        │               ├── YtDlpBridgeModule.kt
        │               └── YtDlpBridgePackage.kt
        └── src/
            ├── config/env.ts               # Runtime-editable server URL (stored in AsyncStorage)
            ├── types/protocol.ts           # Exact REST & WS DTOs shared across services
            ├── services/
            │   ├── apiClient.ts            # Fetch wrapper with JWT header & error normalization
            │   ├── spotifyEmbed.ts         # Spotify embed parser (playlist/album/track + intl)
            │   ├── ytDlpBridge.ts          # Typed TS wrapper around NativeModules.YtDlpBridge
            │   ├── downloader.ts           # Priority queue, abortable on manifest_version change
            │   ├── socketSync.ts           # WS reconnect + RTT-filtered NTP clock offset
            │   ├── playerSync.ts           # TrackPlayer Foreground Service + drift correction
            │   ├── voiceIntercom.ts        # LiveKit room + active-speaker volume ducking
            │   └── cacheManager.ts         # App-private channel storage + exit cleanup
            ├── store/useRideStore.ts       # Zustand store (auth, room, manifest, playback, settings)
            └── screens/
                ├── LoginScreen.tsx
                ├── ChannelLobbyScreen.tsx
                ├── ChannelRoomScreen.tsx
                └── SettingsScreen.tsx
```

---

## 4. Database Schema & Migrations (SQLite — `room_server.py`)

> **[Added — Rationale: v1 mentioned SQLite without defining tables, keys, concurrency mode, or persistence across server restarts.]**

Initialize idempotently inside FastAPI `lifespan` (`init_db()`), enabling `PRAGMA journal_mode=WAL;` and `PRAGMA foreign_keys=ON;`:

```sql
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS channels (
    code TEXT PRIMARY KEY,                  -- 6-char uppercase alphanumeric (e.g. RD7X2K)
    name TEXT NOT NULL,
    admin_id TEXT NOT NULL REFERENCES users(id),
    dj_id TEXT NOT NULL REFERENCES users(id),
    is_active INTEGER NOT NULL DEFAULT 1,
    manifest_version INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_members (
    channel_code TEXT NOT NULL REFERENCES channels(code) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    synced_count INTEGER NOT NULL DEFAULT 0,
    total_count INTEGER NOT NULL DEFAULT 0,
    joined_at_ms INTEGER NOT NULL,
    PRIMARY KEY (channel_code, user_id)
);

CREATE TABLE IF NOT EXISTS channel_manifests (
    channel_code TEXT PRIMARY KEY REFERENCES channels(code) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    source_url TEXT NOT NULL,
    playlist_name TEXT NOT NULL,
    tracks_json TEXT NOT NULL,              -- JSON array of ManifestTrackDTO
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS playback_states (
    channel_code TEXT PRIMARY KEY REFERENCES channels(code) ON DELETE CASCADE,
    seq INTEGER NOT NULL DEFAULT 0,         -- Monotonic sequence to drop stale/reordered packets
    track_index INTEGER NOT NULL DEFAULT 1,
    state TEXT NOT NULL CHECK(state IN ('stopped', 'playing', 'paused')) DEFAULT 'stopped',
    position_ms INTEGER NOT NULL DEFAULT 0,
    updated_at_server_ms INTEGER NOT NULL
);
```

---

## 5. Exact API Contracts, DTOs, Validation & RBAC

> **[Added — Rationale: v1 lacked validation rules, HTTP status codes, live snapshot catch-up on reconnect, and DJ-disconnect fail-safes.]**

### 5.1 REST Endpoints (`room_server.py`)

| Endpoint | Request DTO / Validation | Response (`200`/`201`) | Errors |
| :--- | :--- | :--- | :--- |
| `POST /api/auth/register` | `{ username: str (3..24, ^[a-zA-Z0-9_]+$), password: str (6..128) }` | `{ token, user: { id, username } }` | `409` duplicate username, `422` invalid format |
| `POST /api/auth/login` | `{ username: str, password: str }` | `{ token, user: { id, username } }` | `401` invalid credentials |
| `POST /api/channels` *(Auth)* | `{ name: str (1..50, default "Ride Channel") }` | `{ code, name, admin_id, dj_id }` | `401` unauthenticated |
| `POST /api/channels/{code}/join` *(Auth)* | Path `code` uppercased (6 chars) | `{ channel, members, manifest, playback, server_ts_ms }` | `404` unknown/ended channel |
| `POST /api/channels/{code}/end` *(Admin)* | Auth JWT must match `channel.admin_id` | `{ ended: true }` + broadcasts `CHANNEL_ENDED` | `403` not admin, `404` not found |
| `POST /api/channels/{code}/voice-token` *(Member)* | User must be in `channel_members` | `{ voice_enabled, livekit_url?, token? }` | `403` not member, `404` not found |

### 5.2 WebSocket Protocol (`WS /ws/channels/{code}?token=<jwt>`)

- **Connection & RBAC Guard:**
  - Verify JWT (`HS256`, check `exp`). Close `4401` if invalid/expired.
  - Verify channel exists and `is_active = 1`. Close `4404` if not found/ended.
  - Verify `user_id` exists in `channel_members` (must have called `/join`). Close `4403` if not a member.
  - If the same `user_id` opens a new socket, close the prior socket with `4409` (`Superseded by new session`) cleanly.
- **Immediate Catch-Up (`ROOM_SNAPSHOT`):**
  - On every connect/reconnect (e.g., exiting a tunnel), server immediately sends:
    `{ type: "ROOM_SNAPSHOT", channel, members, manifest, playback, server_ts_ms }`.
- **Client → Server Events:**
  1. `PING`: `{ type: "PING", client_ts_ms: number }` → Server replies `PONG` `{ type: "PONG", client_ts_ms, server_ts_ms }`.
  2. `PUBLISH_MANIFEST` *(Admin only — else send `ERROR` `403`)*:
     `{ type: "PUBLISH_MANIFEST", source_url: string, playlist_name: string, tracks: [{ index: number, title: string, yt_id: string, duration_ms: number }] }` (validate `1 <= tracks.length <= 100`, valid `yt_id` `^[a-zA-Z0-9_-]{11}$`). Server increments `manifest_version`, saves to SQLite, resets `playback_states` to `track_index=1, state='stopped', position_ms=0`, and broadcasts `MANIFEST_PUBLISHED`.
  3. `SYNC_STATUS`:
     `{ type: "SYNC_STATUS", manifest_version: number, synced_indices: number[], total: number }`. Server drops if `manifest_version !== channel.manifest_version`, updates `channel_members`, and broadcasts `MEMBER_SYNC_UPDATED`.
  4. `PLAYBACK_CONTROL` *(DJ Authority only: `user_id === channel.dj_id` — else `ERROR` `403`)*:
     `{ type: "PLAYBACK_CONTROL", manifest_version: number, track_index: number, state: "playing" | "paused", position_ms: number }`. Server increments `seq`, writes `playback_states` with `updated_at_server_ms = now()`, and broadcasts `PLAYBACK_STATE` (including `seq` and `sender_id`) to all members.
  5. `DELEGATE_DJ` *(Admin only)*:
     `{ type: "DELEGATE_DJ", target_user_id: string }`. Validates target is an active channel member, updates `channels.dj_id`, and broadcasts `DJ_CHANGED`.
  6. `LEAVE_CHANNEL`:
     Removes `user_id` from `channel_members`. If `user_id === dj_id` and `user_id !== admin_id`, server automatically resets `dj_id = admin_id` and broadcasts `DJ_CHANGED`.
- **Disconnect Fail-Safe:**
  - If the non-admin `dj_id` loses WebSocket connection unexpectedly for > 15s, an `asyncio` timer automatically reverts `dj_id` back to `admin_id` and broadcasts `DJ_CHANGED` so the convoy is never locked out of playback controls.

---

## 6. Phase-by-Phase Implementation Plan

### Phase 1 — Backend Auth, SQLite Schema & WebSocket Sync Server
1. Update `ridesync/SPOTIFY_PLAYLIST_DOWNLOADER_PYTHON/requirements.txt` with `fastapi`, `uvicorn[standard]`, `pydantic`, `python-multipart`, `PyJWT`, `bcrypt`, `livekit-api`, `pytest`, `httpx`.
2. Create `ridesync/SPOTIFY_PLAYLIST_DOWNLOADER_PYTHON/room_server.py` implementing SQLite schema, `bcrypt` password hashing, `HS256` JWT helpers, REST endpoints, WebSocket `ConnectionManager` with `ROOM_SNAPSHOT`, `PING`/`PONG`, RBAC guards, monotonic `seq`, and 15s DJ disconnect reclaim.
3. Update `ridesync/SPOTIFY_PLAYLIST_DOWNLOADER_PYTHON/api.py` to mount `room_server.py` routers in `lifespan` and read `RIDESYNC_HOST` / `RIDESYNC_PORT` from environment variables.
4. Write `ridesync/SPOTIFY_PLAYLIST_DOWNLOADER_PYTHON/tests/test_room_auth_and_channels.py` covering registration/login, channel create/join/end, admin/DJ RBAC rejections, `ROOM_SNAPSHOT` on reconnect, `seq` ordering, and DJ auto-reclaim.

### Phase 2 — React Native App Scaffold & `youtubedl-android` Native Module
> **[Updated — Rationale: Added mandatory Android Gradle packaging flags (`extractNativeLibs`, `useLegacyPackaging`), ReactPackage registration, Manifest permissions, and debug cleartext config missing from v1.]**

1. Initialize React Native TypeScript project in `ridesync/app/` (`npx @react-native-community/cli init RideSyncApp --directory ridesync/app`).
2. Install JS dependencies: `zustand`, `@react-native-async-storage/async-storage`, `react-native-fs`, `react-native-track-player`, `@livekit/react-native`, `@livekit/react-native-webrtc` (if Phase 5 enabled).
3. Configure `ridesync/app/android/`:
   - Root `build.gradle`: add `maven { url 'https://jitpack.io' }`.
   - `app/build.gradle`: add `implementation 'com.github.yausername.youtubedl-android:library:0.17.2'` (and `packagingOptions { jniLibs { useLegacyPackaging = true } }`).
   - `AndroidManifest.xml`:
     - Add `android:extractNativeLibs="true"` on `<application>` (required for `youtubedl-android` Python/native libs on Android 10+).
     - Add permissions: `INTERNET`, `RECORD_AUDIO`, `MODIFY_AUDIO_SETTINGS`, `BLUETOOTH_CONNECT`, `WAKE_LOCK`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MEDIA_PLAYBACK`, `FOREGROUND_SERVICE_MICROPHONE`, `POST_NOTIFICATIONS`.
     - Add `network_security_config.xml` permitting HTTP/WS cleartext for LAN dev IPs while keeping HTTPS/WSS default.
4. Implement `YtDlpBridgeModule.kt` + `YtDlpBridgePackage.kt` (registered in `MainApplication.kt`):
   - Initialize `YoutubeDL.getInstance().init(applicationContext)` on startup (background thread so UI doesn't block).
   - `resolveTrack(query: String)`: executes `YoutubeDLRequest("ytsearch1:$query")` with `--dump-single-json`, `--no-playlist`, `--skip-download`, returning `{ ytId, title, durationMs }`.
   - `downloadAudio(ytId: String, destPath: String)`: downloads `https://www.youtube.com/watch?v=$ytId` with `-f bestaudio[ext=m4a]/bestaudio`, `--no-playlist`, `--socket-timeout 15`, `--retries 3` into a `.part` path, renaming atomically to `destPath` on success; retries once with `--force-ipv4` on failure and removes orphaned `.part` files on error/abort.
   - `updateExtractor()`: invokes `YoutubeDL.getInstance().updateYoutubeDL(applicationContext)` so users can refresh extractors from Settings without reinstalling the APK.

### Phase 3 — On-Device Spotify Parser & Priority Sync Queue
1. Implement `src/services/spotifyEmbed.ts`:
   - Supports `playlist/`, `album/`, `track/`, `intl-*/`, and `spotify:` URIs (resolving `spotify.link/` redirects via `fetch` `HEAD`/`GET`).
   - Parses `__NEXT_DATA__` (`trackList` for playlists/albums; `entity` for single tracks). Surfaces warning if `trackList.length === 100` (Spotify embed limit).
2. Implement `src/services/downloader.ts`:
   - **Manifest-version cancellation:** binds each sync run to `manifest.version` with an `AbortSignal`; if Admin publishes a new manifest mid-sync, cancels queued tasks immediately and cleans partial `.part` files.
   - **Priority order:** downloads active `playback.track_index` + next 2 tracks first, then remaining indices (`maxConcurrency = 3` on YouTube to avoid 403 throttling).
   - **Idempotent skip:** skips tracks whose `DocumentDirectoryPath/channels/<code >/<index>.m4a` already exists with `size > 0`.
   - Emits `SYNC_STATUS` over WebSocket after each track finishes or fails.

### Phase 4 — Synchronized Audio Engine & Clock-Skew Compensation
> **[Updated — Rationale: Added DJ self-echo suppression, `seq` filtering, uncached-track state handling, and explicit Android `AudioFocus` flags to prevent WebRTC intercom from pausing ExoPlayer.]**

1. Implement `src/services/socketSync.ts`:
   - Auto-reconnects on drop with exponential backoff (`1s → 2s → 4s → 8s`, cap `15s`).
   - Runs 5 `PING`/`PONG` samples on connect (and 1 every 30s); selects the **minimum-RTT** sample to compute `clockOffsetMs = server_ts_ms - (t0 + t1) / 2`.
2. Implement `src/services/playerSync.ts` + `PlaybackService.ts`:
   - Configure `TrackPlayer.setupPlayer` with `AndroidAudioContentType.Music`, `autoHandleInterruptions: false` (so WebRTC communication mode does not pause local music!), and `AppKilledPlaybackBehavior.ContinuePlayback` while in active channel.
   - **Ignore stale/echo events:** drop incoming `PLAYBACK_STATE` if `seq <= lastAppliedSeq` or if `sender_id === currentUserId` while this device is actively driving as DJ (still accept initial `ROOM_SNAPSHOT` on reconnect).
   - **Target position calculation:** `targetPosMs = position_ms + (state === "playing" ? Math.max(0, estimatedServerNow() - updated_at_server_ms) : 0)`.
   - **Uncached track safety:** if `channels/<code>/<track_index>.m4a` is not downloaded yet, pause/mute local player, show `"Buffering track #X locally..."`, and automatically seek to `targetPosMs` + play the instant `downloader.ts` completes that track.
   - **Drift correction:** Admin sends a 5s heartbeat `PLAYBACK_CONTROL`; riders call `TrackPlayer.seekTo()` **only** if `|localPosMs - targetPosMs| > 200` ms.

### Phase 5 — LiveKit WebRTC Intercom & Volume Ducking
1. Call `POST /api/channels/{code}/voice-token` on channel join; if `voice_enabled === true`, connect via `@livekit/react-native` (`AudioConfiguration` using adaptive Opus, echo cancellation, and noise suppression).
2. Request runtime `RECORD_AUDIO` and `BLUETOOTH_CONNECT` (Android 12+) permissions cleanly before enabling mic.
3. Subscribe to LiveKit `ActiveSpeakersChanged`: when any **other** rider is speaking and `duckMusicOnVoice === true`, set `TrackPlayer.setVolume(0.25)`; restore `1.0` after 500 ms of silence using a debounced timer.

### Phase 6 — UI Screens, Settings & Explicit-Exit Cache Cleanup
1. Build 4 focused screens matching RideSync's warm terracotta/sage aesthetic:
   - `LoginScreen.tsx`: username/password login & register + configurable backend server URL (`http://<LAN-IP>:8000` or `https://...`).
   - `ChannelLobbyScreen.tsx`: **Create Channel** & **Join by 6-char Code** + saved recent server URL.
   - `ChannelRoomScreen.tsx`:
     - Admin section: paste Spotify URL → preview/select tracks (single **Select All / Deselect All** toggle) → **Publish to Channel** (shows resolving progress `5/17`).
     - Sync readiness bar: shows local cache progress + connected riders (`Alex 17/17`, `Sarah 12/17`).
     - Player & Authority bar: Track title, Play/Pause/Prev/Next/Seek (enabled only when `currentUserId === dj_id`), Admin DJ handoff picker, Intercom Mute/Unmute, and **Leave Channel** / **End Channel** button.
   - `SettingsScreen.tsx`: `autoDeleteOnExit` (default `true`), `duckMusicOnVoice` (default `true`), `autoSyncOnJoin` (default `true`), current local cache disk usage, manual **Clear All Cached Songs**, and **Update Audio Extractor (`yt-dlp`)** button.
2. **Cache Cleanup Guard (`cacheManager.ts`):**
   - Only deletes `DocumentDirectoryPath/channels/<code>/` when user taps **Leave Channel** (or receives `CHANNEL_ENDED`) AND `autoDeleteOnExit === true` — **never** on unexpected socket disconnects or app backgrounding.

---

## 7. Verification Plan

1. **Backend Automated Tests (`pytest`):**
   - Run `.venv\Scripts\python.exe -m pytest ridesync/SPOTIFY_PLAYLIST_DOWNLOADER_PYTHON/tests/test_room_auth_and_channels.py` verifying:
     - Register/login validation & JWT expiry/rejection (`401`).
     - Non-admin rejected from `PUBLISH_MANIFEST`, `DELEGATE_DJ`, and `/end` (`403`).
     - Non-DJ rejected from `PLAYBACK_CONTROL` (`403`).
     - `ROOM_SNAPSHOT` delivered on reconnect; stale `manifest_version` `SYNC_STATUS` dropped.
     - DJ disconnect > 15s auto-reverts `dj_id` to `admin_id`.
2. **React Native TypeScript & Unit Tests (`jest` + `tsc`):**
   - `npx tsc --noEmit` & `npx jest` covering `spotifyEmbed.ts` (playlist/album/track/100-cap), `socketSync.ts` (min-RTT `clockOffsetMs`), `playerSync.ts` (200 ms drift threshold & `seq` deduplication), and `downloader.ts` (manifest-version abort & priority ordering).
3. **Android APK Build & Native Bridge Smoke Test:**
   - Build debug APK (`cd ridesync/app/android && .\gradlew assembleDebug`), install onto physical Android device via `adb install`, paste `https://open.spotify.com/album/5yoZ4Wjz3ZDxUBT9cQ5aBz`, and verify `.m4a` tracks resolve and download into `filesDir/channels/<code>/`.
4. **Two-Phone Real-World Ride Simulation:**
   - Connect Admin + Rider Android phones over Wi-Fi/hotspot to `api.py` (`RIDESYNC_HOST=0.0.0.0`).
   - Verify auto-sync, synchronized Play/Pause/Seek (< 200 ms drift), DJ authority handoff, 10-second Airplane Mode tunnel test (music continues offline, WS `ROOM_SNAPSHOT` + LiveKit voice recover on reconnect), voice ducking when speaking, and `autoDeleteOnExit` cleanup on explicit Leave.
