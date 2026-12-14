# RideSync Android app

RideSync is a React Native client for private ride channels. The current app includes account screens, channel creation/joining, live room status, DJ controls, server settings, and Spotify metadata preview. Voice and local audio playback need their native service/player integrations before they can work end to end.

## One-time Android setup

Install Android Studio and use its SDK Manager to install Android SDK Platform 37, Android SDK Build-Tools 37, and Android SDK Platform-Tools. Install a compatible JDK and configure `ANDROID_HOME` to the SDK directory. In Android Studio, create an emulator, or enable USB debugging on a physical Android phone.

The app requires Node.js 22.11 or newer. From this folder, install its JavaScript dependencies once:

```powershell
npm install
```

## Start the local backend

Open a PowerShell window in `ridesync/SPOTIFY_PLAYLIST_DOWNLOADER_PYTHON` and start the existing FastAPI server:

```powershell
.\.venv\Scripts\Activate.ps1
$env:RIDESYNC_HOST = "0.0.0.0"
uvicorn api:app --host 0.0.0.0 --port 8000 --reload
```

If this checkout does not have a ready virtual environment, install the backend requirements into one before starting Uvicorn.

## Run on an Android emulator

In this folder, start Metro in one terminal:

```powershell
npm start
```

In a second terminal, build and launch the app:

```powershell
npm run android
```

In RideSync's sign-in screen, open **Configure server connection** and set the server URL to `http://10.0.2.2:8000`. Android emulators use that host address to reach a server running on Windows.

## Run on a USB-connected phone

With Metro running and USB debugging enabled, forward both ports:

```powershell
adb reverse tcp:8081 tcp:8081
adb reverse tcp:8000 tcp:8000
```

Then run `npm run android`. Set RideSync's server URL to `http://127.0.0.1:8000`. Keep Metro and Uvicorn running while developing. TypeScript and UI edits use React Native Fast Refresh; native Android changes require another Android build.

## Configure a phone over Wi-Fi

If the phone is not connected by USB, use the Windows computer's LAN IP in RideSync's server settings, for example `http://192.168.1.20:8000`. Keep Uvicorn bound to `0.0.0.0`, and allow the required ports through Windows Firewall on the private network.

## Current integration boundary

The room server accepts playback manifests containing validated YouTube video IDs, but the client currently only previews Spotify catalog metadata. This build does not resolve, download, or play tracks. The intercom screen checks whether the backend's voice service is configured; LiveKit credentials and native voice integration are required for actual voice communication.
