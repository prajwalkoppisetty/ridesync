import os
import sys
import json
import re
import subprocess
import tempfile
import time
import urllib.request
import shutil
from pathlib import Path
from typing import List, Optional, Tuple
from concurrent.futures import ThreadPoolExecutor

# Reconfigure stdout/stderr to UTF-8 to prevent Windows charmap encoding crashes
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding='utf-8')
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding='utf-8')

def get_clipboard_url() -> str:
    """Try to read URL from system clipboard using tkinter."""
    try:
        import tkinter as tk
        root = tk.Tk()
        root.withdraw()
        clip = root.clipboard_get()
        root.destroy()
        if clip and ("spotify.com" in clip or "youtube.com" in clip or "http" in clip):
            return clip.strip()
    except Exception:
        pass
    return ""

def clean_url(raw_input: str) -> str:
    """Clean control characters (like ^V) and strip Spotify tracking query parameters."""
    cleaned = raw_input.strip().replace("^V", "").replace("\x16", "")
    if not cleaned:
        cleaned = get_clipboard_url()
    if "spotify.com" in cleaned.lower() and "?" in cleaned:
        cleaned = cleaned.split("?")[0]
    return cleaned

def get_ffmpeg_dir() -> str:
    """Find FFmpeg binary directory."""
    if system_ffmpeg := shutil.which("ffmpeg"):
        return os.path.dirname(system_ffmpeg)
    spotdl_ffmpeg = os.path.expanduser("~/.spotdl")
    if os.path.exists(os.path.join(spotdl_ffmpeg, "ffmpeg.exe")) or os.path.exists(os.path.join(spotdl_ffmpeg, "ffmpeg")):
        return spotdl_ffmpeg

    if shutil.which("spotdl"):
        print("📥 Downloading FFmpeg for high-quality audio extraction...")
        subprocess.run(["spotdl", "--download-ffmpeg"], check=False)
    return spotdl_ffmpeg

def parse_spotify_resource(spotify_url: str) -> Optional[Tuple[str, str]]:
    """Return (kind, id) for Spotify playlist, album, or track URLs/URIs."""
    match = re.search(r'(playlist|album|track)[/:]([a-zA-Z0-9]+)', spotify_url)
    if not match:
        return None
    return match.group(1), match.group(2)

def _format_track_query(item: dict) -> str:
    """Format a Spotify embed entity or trackList entry into a search query."""
    title = (item.get("title") or item.get("name") or "").strip()
    subtitle = (item.get("subtitle") or "").strip()
    if not subtitle and isinstance(item.get("artists"), list):
        artists = [
            a.get("name", "").strip()
            for a in item["artists"]
            if isinstance(a, dict) and a.get("name")
        ]
        subtitle = ", ".join(artists)
    if title and subtitle:
        return f"{title} - {subtitle}"
    return title

def extract_spotify_details(spotify_url: str) -> Tuple[Optional[str], str, List[str]]:
    """
    Extract collection title and track queries from Spotify Embed JSON for
    playlists, albums, and individual tracks in exact playlist/album order.
    """
    resource = parse_spotify_resource(spotify_url)
    if not resource:
        return None, "Playlist", []

    kind, resource_id = resource
    collection_name = kind.capitalize()
    embed_url = f"https://open.spotify.com/embed/{kind}/{resource_id}"
    headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9'
    }

    try:
        req = urllib.request.Request(embed_url, headers=headers)
        html = urllib.request.urlopen(req, timeout=15).read().decode('utf-8')

        json_match = re.search(r'<script id="__NEXT_DATA__"[^>]*>([^<]+)</script>', html)
        if json_match:
            data = json.loads(json_match.group(1))
            props = data.get("props", {}).get("pageProps", {})
            entity = props.get("state", {}).get("data", {}).get("entity", {})
            collection_name = (entity.get("title") or entity.get("name") or collection_name).strip()
            track_list = entity.get("trackList", [])

            if track_list:
                tracks = [q for t in track_list if (q := _format_track_query(t))]
                return kind, collection_name, tracks

            # Track embeds store metadata directly on entity rather than trackList.
            single_track = _format_track_query(entity)
            if single_track:
                return kind, collection_name, [single_track]
    except Exception as e:
        print(f"⚠️ Web scraper notice: {e}")

    return kind, collection_name, []

def extract_spotify_tracks(spotify_url: str) -> Tuple[Optional[str], List[str]]:
    """Extract (kind, tracks) from Spotify Embed JSON."""
    kind, _, tracks = extract_spotify_details(spotify_url)
    return kind, tracks

def extract_spotify_playlist_tracks(playlist_url: str) -> List[str]:
    """Backwards-compatible wrapper for extracting tracks from Spotify URLs."""
    return extract_spotify_tracks(playlist_url)[1]

def run_ytdlp(
    target: str,
    output_folder: str,
    ffmpeg_dir: str,
    filename_prefix: str = "",
    quiet: bool = False,
    format_selector: Optional[str] = "bestaudio/best",
    extra_args: Optional[List[str]] = None,
) -> bool:
    """Invoke yt-dlp with safe argument quoting and fast audio extraction."""
    cmd = [
        sys.executable, "-m", "yt_dlp",
        target,
        "-x", "--audio-format", "mp3", "--audio-quality", "2",
        "--retries", "3", "--fragment-retries", "3",
        "-o", os.path.join(output_folder, f"{filename_prefix}%(title)s.%(ext)s"),
    ]
    if format_selector:
        cmd.extend(["-f", format_selector])
    if quiet:
        cmd.extend(["--quiet", "--no-progress"])
    if ffmpeg_dir and os.path.isdir(ffmpeg_dir):
        cmd.extend(["--ffmpeg-location", ffmpeg_dir])
    if extra_args:
        cmd.extend(extra_args)
    return subprocess.run(cmd).returncode == 0

def download_single_track(
    track_name: str,
    output_folder: str,
    ffmpeg_dir: str,
    filename_prefix: str = "",
    quiet: bool = True,
) -> bool:
    """Download a single track using yt-dlp + FFmpeg, retrying once on transient 403 errors."""
    base_args = ["--no-warnings", "--no-playlist"]
    if run_ytdlp(
        f"ytsearch1:{track_name}",
        output_folder,
        ffmpeg_dir,
        filename_prefix=filename_prefix,
        quiet=quiet,
        format_selector="bestaudio/best",
        extra_args=base_args,
    ):
        return True

    # Transient YouTube CDN 403 fallback: brief backoff, default format selector, and IPv4
    time.sleep(1.5)
    return run_ytdlp(
        f"ytsearch1:{track_name} audio",
        output_folder,
        ffmpeg_dir,
        filename_prefix=filename_prefix,
        quiet=quiet,
        format_selector=None,
        extra_args=[*base_args, "--force-ipv4"],
    )

def download_spotify_playlist(raw_url: str, output_folder: Optional[str] = None):
    # Keep local downloads out of the project checkout by default.
    if output_folder is None:
        output_folder = str(Path.home() / "Downloads" / "Spotify")
    clean_link = clean_url(raw_url)
    if not clean_link:
        print("❌ No valid URL provided.")
        return

    ffmpeg_dir = get_ffmpeg_dir()
    os.makedirs(output_folder, exist_ok=True)

    print(f"\n🎵 Target URL: {clean_link}")
    print(f"📁 Output Folder: {os.path.abspath(output_folder)}\n")

    resource = parse_spotify_resource(clean_link)
    if resource:
        kind = resource[0]
        print(f"🔍 Extracting tracks from Spotify {kind.capitalize()} Embed...")
        _, _, tracks = extract_spotify_details(clean_link)

        if tracks:
            total = len(tracks)
            pad_width = max(2, len(str(total)))
            print(f"🎉 FOUND {total} SONG(S) IN {kind.upper()}!\n")
            print("🚀 Starting High-Speed Ordered MP3 Download...\n")

            failed_tracks: List[str] = []
            staging_dir = tempfile.mkdtemp(dir=output_folder, prefix=".staging_")
            base_ts = time.time() - total
            try:
                with ThreadPoolExecutor(max_workers=min(4, total)) as executor:
                    futures = []
                    # Download and commit in reverse (N..1) so track #01 has the newest
                    # timestamp and appears at the top of Windows Explorer's Downloads view,
                    # while 01..N filename prefixes keep Name/player sorting in playlist order.
                    for idx, track in reversed(list(enumerate(tracks, 1))):
                        track_stage = os.path.join(staging_dir, str(idx))
                        os.makedirs(track_stage, exist_ok=True)
                        prefix = f"{idx:0{pad_width}d} - "
                        fut = executor.submit(
                            download_single_track,
                            track,
                            track_stage,
                            ffmpeg_dir,
                            prefix,
                            True,
                        )
                        futures.append((idx, track, track_stage, fut))

                    for step, (idx, track, track_stage, fut) in enumerate(futures, 1):
                        ok = fut.result()
                        if ok:
                            ts = base_ts + step
                            for fname in sorted(os.listdir(track_stage)):
                                src_path = os.path.join(track_stage, fname)
                                if os.path.isfile(src_path):
                                    dest_path = os.path.join(output_folder, fname)
                                    shutil.move(src_path, dest_path)
                                    os.utime(dest_path, (ts, ts))
                            print(f"[{step}/{total}] ✅ #{idx:0{pad_width}d} {track}")
                        else:
                            failed_tracks.append(f"#{idx:0{pad_width}d} {track}")
                            print(f"[{step}/{total}] ❌ #{idx:0{pad_width}d} {track}")
            finally:
                shutil.rmtree(staging_dir, ignore_errors=True)

            if failed_tracks:
                print(f"\n⚠️ {len(failed_tracks)} of {total} downloads failed.")
                print(f"📁 Any successful files are in: {output_folder}")
            else:
                print(f"\n✅ All {total} songs downloaded in playlist order into '{output_folder}'!")
            return

        print("❌ Could not extract tracks from this Spotify URL (and yt-dlp cannot download Spotify links directly due to DRM).")
        return

    if "spotify.com" in clean_link.lower() or clean_link.lower().startswith("spotify:"):
        print("❌ Unsupported Spotify link type. Please provide a Spotify playlist, album, or track URL.")
        return

    # Fallback for non-Spotify links (e.g., YouTube)
    if run_ytdlp(clean_link, output_folder, ffmpeg_dir):
        print(f"\n✅ Download complete! Saved in '{output_folder}'.")
    else:
        print("\n❌ Download failed. Check the yt-dlp error above; no success is being reported.")

if __name__ == "__main__":
    try:
        print("=" * 60)
        print(" 🎵 SPOTIFY HIGH-SPEED MP3 DOWNLOADER (ULTRA STABLE)")
        print("=" * 60)

        clip_url = get_clipboard_url()
        if clip_url:
            print(f"\n📋 Auto-detected link in clipboard:\n👉 {clip_url}")
            user_input = input("\nPress ENTER to download this link, or paste a new URL: ").strip()
            target_url = user_input if user_input else clip_url
        else:
            target_url = input("\nEnter Spotify playlist / album / track URL: ").strip()

        download_spotify_playlist(target_url)

    except KeyboardInterrupt:
        print("\n\n👋 Download canceled by user.")
