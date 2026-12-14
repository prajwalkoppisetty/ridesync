import os
import sys
import re
import uuid
import json
import time
import shutil
import subprocess
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Dict, Any, List, Optional
from concurrent.futures import ThreadPoolExecutor, as_completed

from fastapi import FastAPI, BackgroundTasks, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

try:
    from .CODE import (
        download_single_track,
        extract_spotify_details,
        get_ffmpeg_dir,
        parse_spotify_resource,
        run_ytdlp,
    )
    from .room_server import auth_router, channel_router, init_db, ws_router
except ImportError:
    from CODE import (
        download_single_track,
        extract_spotify_details,
        get_ffmpeg_dir,
        parse_spotify_resource,
        run_ytdlp,
    )
    from room_server import auth_router, channel_router, init_db, ws_router

# Reconfigure stdout/stderr to UTF-8 to prevent Windows encoding errors
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding='utf-8')
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding='utf-8')

@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    yield

app = FastAPI(
    title="RideSync Downloader API",
    description="High-Speed Spotify Playlist & Audio Downloader API + Room Sync Server for RideSync",
    version="1.2.0",
    lifespan=lifespan,
)

app.include_router(auth_router)
app.include_router(channel_router)
app.include_router(ws_router)

# Enable CORS for local development (including file:// or Live Server -> 127.0.0.1:8000)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

# In-memory job state store
jobs_db: Dict[str, Dict[str, Any]] = {}
DOWNLOAD_ROOT = os.path.join(tempfile.gettempdir(), "ridesync-downloader")
PROJECT_ROOT = Path(__file__).resolve().parent.parent.parent
LOCAL_MEDIA_ROOT = os.path.join(tempfile.gettempdir(), "ridesync-local-library")
LOCAL_AUDIO_EXTENSIONS = {".mp3", ".m4a", ".aac", ".wav", ".flac", ".ogg", ".opus", ".wma"}
MAX_LOCAL_FILE_BYTES = 250 * 1024 * 1024
LOCAL_LIBRARY_INDEX = os.path.join(LOCAL_MEDIA_ROOT, "library.json")

def load_local_tracks() -> Dict[str, Dict[str, Any]]:
    try:
        with open(LOCAL_LIBRARY_INDEX, "r", encoding="utf-8") as index_file:
            records = json.load(index_file)
        return {
            track_id: track
            for track_id, track in records.items()
            if os.path.isfile(track.get("path", ""))
        }
    except (OSError, ValueError, AttributeError):
        return {}

local_tracks: Dict[str, Dict[str, Any]] = load_local_tracks()

def save_local_tracks() -> None:
    os.makedirs(LOCAL_MEDIA_ROOT, exist_ok=True)
    temporary_index = f"{LOCAL_LIBRARY_INDEX}.tmp"
    with open(temporary_index, "w", encoding="utf-8") as index_file:
        json.dump(local_tracks, index_file, ensure_ascii=False, indent=2)
    os.replace(temporary_index, LOCAL_LIBRARY_INDEX)

class DownloadTrackItem(BaseModel):
    index: int
    query: str
    url: Optional[str] = None

class DownloadRequest(BaseModel):
    url: str
    playlist_name: Optional[str] = None
    tracks: Optional[List[DownloadTrackItem]] = None

def clean_url(raw_input: str) -> str:
    cleaned = raw_input.strip().replace("^V", "").replace("\x16", "")
    if "spotify.com" in cleaned.lower() and "?" in cleaned:
        cleaned = cleaned.split("?")[0]
    return cleaned

def sanitize_filename(name: str) -> str:
    """Sanitize string for safe filenames."""
    name = re.sub(r'[\/:*?"<>|\\]', '_', name)
    name = name.strip()
    return name if name else "Playlist"

def extract_spotify_playlist_details(playlist_url: str):
    """Scrape name and track titles/artists from Spotify Embed JSON in playlist order."""
    _, collection_name, tracks = extract_spotify_details(playlist_url)
    return collection_name, tracks

def extract_tracks_from_url(raw_url: str) -> Dict[str, Any]:
    """Extract ordered track metadata for Spotify or yt-dlp-supported links."""
    clean_link = clean_url(raw_url)
    if not clean_link:
        raise HTTPException(status_code=400, detail="Please paste a valid playlist or track link.")

    if resource := parse_spotify_resource(clean_link):
        kind = resource[0]
        _, collection_name, tracks = extract_spotify_details(clean_link)
        if not tracks:
            raise HTTPException(
                status_code=422,
                detail="Could not extract tracks from that Spotify link. Make sure the link is public.",
            )
        return {
            "kind": kind,
            "playlist_name": collection_name,
            "tracks": [
                {"index": idx, "query": track, "url": None}
                for idx, track in enumerate(tracks, 1)
            ],
        }

    if "spotify.com" in clean_link.lower() or clean_link.lower().startswith("spotify:"):
        raise HTTPException(
            status_code=400,
            detail="Unsupported Spotify link type. Paste a Spotify playlist, album, or track URL.",
        )

    # Non-Spotify links (e.g. YouTube video or playlist)
    try:
        proc = subprocess.run(
            [sys.executable, "-m", "yt_dlp", "--flat-playlist", "--dump-single-json", "--no-warnings", clean_link],
            capture_output=True,
            text=True,
            timeout=25,
        )
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"Could not inspect link: {exc}")

    if proc.returncode != 0 or not proc.stdout.strip():
        raise HTTPException(
            status_code=422,
            detail="Could not fetch tracks from that URL. Check the link and try again.",
        )

    try:
        info = json.loads(proc.stdout)
    except ValueError:
        raise HTTPException(status_code=422, detail="Unexpected response while inspecting the link.")

    entries = info.get("entries")
    if isinstance(entries, list) and entries:
        items = []
        for idx, entry in enumerate(entries, 1):
            if not isinstance(entry, dict):
                continue
            title = (entry.get("title") or f"Track {idx}").strip()
            entry_url = entry.get("webpage_url") or entry.get("url") or clean_link
            items.append({"index": idx, "query": title, "url": entry_url})
        if items:
            return {
                "kind": "playlist",
                "playlist_name": (info.get("title") or "Playlist").strip(),
                "tracks": items,
            }

    title = (info.get("title") or clean_link).strip()
    return {
        "kind": "track",
        "playlist_name": title,
        "tracks": [{"index": 1, "query": title, "url": clean_link}],
    }

def _download_item_to_stage(
    item: DownloadTrackItem,
    track_stage: str,
    ffmpeg_dir: str,
    prefix: str,
) -> bool:
    if item.url:
        return run_ytdlp(
            item.url,
            track_stage,
            ffmpeg_dir,
            filename_prefix=prefix,
            quiet=True,
            extra_args=["--no-warnings", "--no-playlist"],
        )
    return download_single_track(item.query, track_stage, ffmpeg_dir, prefix, True)

def background_download_task(job_id: str, req: DownloadRequest):
    clean_link = clean_url(req.url)
    ffmpeg_dir = get_ffmpeg_dir()

    if req.tracks:
        playlist_name = req.playlist_name or "Playlist"
        items = req.tracks
    else:
        playlist_name, tracks = extract_spotify_playlist_details(clean_link)
        items = [DownloadTrackItem(index=idx, query=t) for idx, t in enumerate(tracks, 1)]

    clean_playlist_name = sanitize_filename(playlist_name)
    zip_filename = f"rider-sync-{clean_playlist_name}.zip"

    # API downloads are server-side staging files. Keep them outside the source tree;
    # the ZIP and individual MP3s are later returned to the requesting browser via FileResponse.
    os.makedirs(DOWNLOAD_ROOT, exist_ok=True)
    job_folder = os.path.join(DOWNLOAD_ROOT, job_id)
    staging_dir = os.path.join(job_folder, ".staging")
    os.makedirs(staging_dir, exist_ok=True)

    jobs_db[job_id]["status"] = "processing"
    jobs_db[job_id]["playlist_name"] = playlist_name
    jobs_db[job_id]["download_filename"] = zip_filename

    if items:
        total = len(items)
        max_index = max(item.index for item in items)
        pad_width = max(2, len(str(max_index)))
        jobs_db[job_id]["total_tracks"] = total
        jobs_db[job_id]["files"] = {}

        base_ts = time.time() - total
        completed_count = 0

        with ThreadPoolExecutor(max_workers=min(4, total)) as executor:
            future_to_item = {}
            for item in items:
                track_stage = os.path.join(staging_dir, str(item.index))
                os.makedirs(track_stage, exist_ok=True)
                prefix = f"{item.index:0{pad_width}d} - "
                fut = executor.submit(_download_item_to_stage, item, track_stage, ffmpeg_dir, prefix)
                future_to_item[fut] = (item, track_stage)

            for fut in as_completed(future_to_item):
                item, track_stage = future_to_item[fut]
                ok = fut.result()
                completed_count += 1
                jobs_db[job_id]["downloaded_tracks"] = completed_count

                saved_name = None
                saved_size = 0
                if ok:
                    ts = base_ts + (total - item.index + 1)
                    for fname in sorted(os.listdir(track_stage)):
                        src_path = os.path.join(track_stage, fname)
                        if os.path.isfile(src_path):
                            dest_path = os.path.join(job_folder, fname)
                            shutil.move(src_path, dest_path)
                            os.utime(dest_path, (ts, ts))
                            saved_name = fname
                            saved_size = os.path.getsize(dest_path)
                            break

                jobs_db[job_id]["files"][str(item.index)] = {
                    "index": item.index,
                    "query": item.query,
                    "filename": saved_name,
                    "size": saved_size,
                    "status": "completed" if saved_name else "failed",
                }

        shutil.rmtree(staging_dir, ignore_errors=True)
        downloaded_files = [f for f in os.listdir(job_folder) if os.path.isfile(os.path.join(job_folder, f))]
        if not downloaded_files:
            shutil.rmtree(job_folder, ignore_errors=True)
            jobs_db[job_id]["status"] = "failed"
            jobs_db[job_id]["error"] = "All selected track downloads failed."
            return

        if not req.tracks:
            zip_path = os.path.join(DOWNLOAD_ROOT, f"{job_id}.zip")
            shutil.make_archive(zip_path.replace('.zip', ''), 'zip', job_folder)
            jobs_db[job_id]["zip_path"] = zip_path

        jobs_db[job_id]["status"] = "completed"
        jobs_db[job_id]["job_folder"] = job_folder
        return

    if "spotify.com" in clean_link.lower() or clean_link.lower().startswith("spotify:"):
        shutil.rmtree(job_folder, ignore_errors=True)
        jobs_db[job_id]["status"] = "failed"
        jobs_db[job_id]["error"] = "Could not extract tracks from Spotify URL (yt-dlp cannot download Spotify links directly due to DRM)."
        return

    # Fallback for single non-Spotify links (e.g., YouTube)
    if not run_ytdlp(clean_link, job_folder, ffmpeg_dir, quiet=True):
        shutil.rmtree(job_folder, ignore_errors=True)
        jobs_db[job_id]["status"] = "failed"
        jobs_db[job_id]["error"] = "Download failed via yt-dlp."
        return

    shutil.rmtree(staging_dir, ignore_errors=True)
    zip_path = os.path.join(DOWNLOAD_ROOT, f"{job_id}.zip")
    shutil.make_archive(zip_path.replace('.zip', ''), 'zip', job_folder)

    jobs_db[job_id]["status"] = "completed"
    jobs_db[job_id]["total_tracks"] = 1
    jobs_db[job_id]["downloaded_tracks"] = 1
    jobs_db[job_id]["zip_path"] = zip_path
    jobs_db[job_id]["job_folder"] = job_folder

NO_CACHE_HEADERS = {"Cache-Control": "no-store"}

@app.get("/")
def read_root():
    index_path = PROJECT_ROOT / "index.html"
    if index_path.is_file():
        return FileResponse(index_path, headers=NO_CACHE_HEADERS)
    return {"service": "RideSync API", "status": "ok"}

@app.get("/styles.css")
def serve_stylesheet():
    css_path = PROJECT_ROOT / "styles.css"
    if not css_path.is_file():
        raise HTTPException(status_code=404, detail="Stylesheet not found.")
    return FileResponse(css_path, media_type="text/css", headers=NO_CACHE_HEADERS)

@app.get("/app.js")
def serve_app_script():
    js_path = PROJECT_ROOT / "app.js"
    if not js_path.is_file():
        raise HTTPException(status_code=404, detail="App script not found.")
    return FileResponse(js_path, media_type="application/javascript", headers=NO_CACHE_HEADERS)

@app.post("/api/library/tracks")
async def upload_local_tracks(files: List[UploadFile] = File(...)):
    if not files:
        raise HTTPException(status_code=400, detail="Choose at least one audio file.")
    if len(files) > 50:
        raise HTTPException(status_code=400, detail="Upload up to 50 tracks at a time.")

    prepared = []
    for upload in files:
        original_name = Path(upload.filename or "").name
        extension = Path(original_name).suffix.lower()
        if extension not in LOCAL_AUDIO_EXTENSIONS:
            raise HTTPException(status_code=415, detail=f"Unsupported audio file: {original_name or 'unnamed file'}")
        safe_name = re.sub(r'[\x00-\x1f<>:"/\\|?*]', "_", original_name).strip() or f"audio{extension}"
        prepared.append((upload, safe_name, extension))

    os.makedirs(LOCAL_MEDIA_ROOT, exist_ok=True)
    pending = []
    try:
        for upload, original_name, extension in prepared:
            track_id = str(uuid.uuid4())
            stored_path = os.path.join(LOCAL_MEDIA_ROOT, f"{track_id}{extension}")
            size = 0
            track = {
                "id": track_id,
                "filename": original_name,
                "size": 0,
                "path": stored_path,
            }
            pending.append(track)
            try:
                with open(stored_path, "wb") as output:
                    while chunk := await upload.read(1024 * 1024):
                        size += len(chunk)
                        if size > MAX_LOCAL_FILE_BYTES:
                            raise HTTPException(status_code=413, detail=f"{original_name} exceeds the 250 MB per-file limit.")
                        output.write(chunk)
                if size == 0:
                    raise HTTPException(status_code=400, detail=f"{original_name} is empty.")
            finally:
                await upload.close()
            track["size"] = size
    except Exception:
        for track in pending:
            if os.path.exists(track["path"]):
                os.remove(track["path"])
        raise

    local_tracks.update({track["id"]: track for track in pending})
    save_local_tracks()
    return {
        "tracks": [
            {key: track[key] for key in ("id", "filename", "size")}
            for track in pending
        ]
    }

@app.get("/api/library/tracks")
def list_local_tracks():
    return [
        {key: track[key] for key in ("id", "filename", "size")}
        for track in local_tracks.values()
    ]

@app.get("/api/library/tracks/{track_id}")
def download_local_track(track_id: str):
    track = local_tracks.get(track_id)
    if not track or not os.path.isfile(track["path"]):
        raise HTTPException(status_code=404, detail="Track not found. Upload it again after restarting the local server.")
    return FileResponse(
        path=track["path"],
        filename=track["filename"],
        media_type="application/octet-stream",
    )

@app.post("/api/extract")
def extract_link_tracks(req: DownloadRequest):
    if not req.url or not req.url.strip():
        raise HTTPException(status_code=400, detail="Please paste a playlist or track URL.")
    return extract_tracks_from_url(req.url)

@app.post("/api/download")
def create_download_job(req: DownloadRequest, background_tasks: BackgroundTasks):
    if not req.url or not req.url.strip():
        raise HTTPException(status_code=400, detail="URL is required.")
    if req.tracks is not None and len(req.tracks) == 0:
        raise HTTPException(status_code=400, detail="Select at least one track to sync.")
    
    job_id = str(uuid.uuid4())[:8]
    jobs_db[job_id] = {
        "job_id": job_id,
        "url": req.url,
        "playlist_name": req.playlist_name or "Extracting...",
        "download_filename": "rider-sync-Playlist.zip",
        "status": "queued",
        "total_tracks": len(req.tracks) if req.tracks else 0,
        "downloaded_tracks": 0,
        "files": {},
        "zip_path": None,
    }
    
    background_tasks.add_task(background_download_task, job_id, req)
    
    return {
        "job_id": job_id,
        "status": "queued",
        "message": "Download job started in background.",
        "status_endpoint": f"/api/status/{job_id}",
        "zip_endpoint": f"/api/zip/{job_id}"
    }

@app.get("/api/status/{job_id}")
def get_job_status(job_id: str):
    if job_id not in jobs_db:
        raise HTTPException(status_code=404, detail="Job ID not found.")
    return {k: v for k, v in jobs_db[job_id].items() if k != "job_folder"}

@app.get("/api/jobs/{job_id}/tracks/{track_index}")
def download_job_track(job_id: str, track_index: int):
    job = jobs_db.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job ID not found.")
    file_info = job.get("files", {}).get(str(track_index))
    job_folder = job.get("job_folder")
    if not file_info or not file_info.get("filename") or not job_folder:
        raise HTTPException(status_code=404, detail="Track file is not ready.")
    file_path = os.path.join(job_folder, file_info["filename"])
    if not os.path.isfile(file_path):
        raise HTTPException(status_code=404, detail="Track file not found.")
    return FileResponse(
        path=file_path,
        filename=file_info["filename"],
        media_type="audio/mpeg",
    )

@app.get("/api/zip/{job_id}")
def download_zip(job_id: str):
    if job_id not in jobs_db or jobs_db[job_id]["status"] != "completed":
        raise HTTPException(status_code=400, detail="Job is not completed yet or invalid ID.")
    
    zip_path = jobs_db[job_id].get("zip_path")
    job_folder = jobs_db[job_id].get("job_folder")
    if (not zip_path or not os.path.exists(zip_path)) and job_folder and os.path.isdir(job_folder):
        zip_path = os.path.join(DOWNLOAD_ROOT, f"{job_id}.zip")
        shutil.make_archive(zip_path.replace('.zip', ''), 'zip', job_folder)
        jobs_db[job_id]["zip_path"] = zip_path

    download_filename = jobs_db[job_id].get("download_filename", f"rider-sync-{job_id}.zip")
    
    if not zip_path or not os.path.exists(zip_path):
        raise HTTPException(status_code=404, detail="Zip file not found.")
    
    return FileResponse(
        path=zip_path,
        filename=download_filename,
        media_type="application/zip"
    )

assets_dir = PROJECT_ROOT / "assets"
if assets_dir.is_dir():
    app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

if __name__ == "__main__":
    import uvicorn
    host = os.environ.get("RIDESYNC_HOST", "127.0.0.1")
    port = int(os.environ.get("RIDESYNC_PORT", "8000"))
    uvicorn.run(app, host=host, port=port, reload=False)
