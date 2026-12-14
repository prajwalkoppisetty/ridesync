import asyncio
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import sqlite3
import tempfile
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional, Tuple

from fastapi import APIRouter, Depends, File, Form, Header, HTTPException, Query, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, field_validator

try:
    from .CODE import (
        download_single_track,
        extract_spotify_details,
        get_ffmpeg_dir,
        parse_spotify_resource,
        run_ytdlp,
    )
except ImportError:
    from CODE import (
        download_single_track,
        extract_spotify_details,
        get_ffmpeg_dir,
        parse_spotify_resource,
        run_ytdlp,
    )

USERNAME_RE = re.compile(r"^[a-zA-Z0-9_]{3,24}$")
YT_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{11}$")
ROOM_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
DJ_RECLAIM_DELAY_SECONDS = 15
UPLOAD_AUDIO_EXTENSIONS = {".mp3", ".m4a", ".aac", ".wav", ".ogg", ".opus", ".flac"}
UPLOAD_MEDIA_TYPES = {
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".opus": "audio/opus",
    ".flac": "audio/flac",
}
MAX_UPLOAD_TRACK_BYTES = 100 * 1024 * 1024

DEFAULT_DB_PATH = os.path.join(tempfile.gettempdir(), "ridesync-room", "ridesync.db")
CHANNEL_MEDIA_ROOT = os.path.join(tempfile.gettempdir(), "ridesync-channel-media")

auth_router = APIRouter(prefix="/api/auth", tags=["auth"])
channel_router = APIRouter(prefix="/api/channels", tags=["channels"])
ws_router = APIRouter(tags=["websocket"])


def _now_ms() -> int:
    return int(time.time() * 1000)


def _get_db_path() -> str:
    return os.environ.get("RIDESYNC_DB_PATH", DEFAULT_DB_PATH)


def _get_jwt_secret() -> str:
    if env_secret := os.environ.get("RIDESYNC_JWT_SECRET"):
        return env_secret
    secret_file = Path(_get_db_path()).parent / ".jwt_secret"
    secret_file.parent.mkdir(parents=True, exist_ok=True)
    if secret_file.is_file():
        return secret_file.read_text(encoding="utf-8").strip()
    generated = secrets.token_urlsafe(48)
    secret_file.write_text(generated, encoding="utf-8")
    return generated


def _get_jwt_ttl_seconds() -> int:
    try:
        hours = int(os.environ.get("RIDESYNC_JWT_TTL_HOURS", "168"))
    except ValueError:
        hours = 168
    return max(1, hours) * 3600


@contextmanager
def get_db():
    db_path = _get_db_path()
    os.makedirs(os.path.dirname(db_path), exist_ok=True)
    conn = sqlite3.connect(db_path, timeout=10.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db() -> None:
    """Create RideSync auth, channel, manifest, and playback tables idempotently."""
    with get_db() as conn:
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                password_hash TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS channels (
                code TEXT PRIMARY KEY,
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
                tracks_json TEXT NOT NULL,
                updated_at_ms INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS playback_states (
                channel_code TEXT PRIMARY KEY REFERENCES channels(code) ON DELETE CASCADE,
                seq INTEGER NOT NULL DEFAULT 0,
                track_index INTEGER NOT NULL DEFAULT 1,
                state TEXT NOT NULL CHECK(state IN ('stopped', 'playing', 'paused')) DEFAULT 'stopped',
                position_ms INTEGER NOT NULL DEFAULT 0,
                updated_at_server_ms INTEGER NOT NULL
            );
            """
        )


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(segment: str) -> bytes:
    padding = "=" * (-len(segment) % 4)
    return base64.urlsafe_b64decode(segment + padding)


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=32)
    return f"{salt.hex()}${digest.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        salt_hex, digest_hex = stored_hash.split("$", 1)
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(digest_hex)
    except ValueError:
        return False
    computed = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=32)
    return hmac.compare_digest(computed, expected)


def create_hs256_jwt(claims: Dict[str, Any], secret: str) -> str:
    header = _b64url_encode(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode("utf-8"))
    payload = _b64url_encode(json.dumps(claims, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{header}.{payload}".encode("ascii")
    sig = _b64url_encode(hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest())
    return f"{header}.{payload}.{sig}"


def decode_hs256_jwt(token: str, secret: str) -> Optional[Dict[str, Any]]:
    try:
        header_b64, payload_b64, sig_b64 = token.split(".", 2)
        header = json.loads(_b64url_decode(header_b64))
        if header.get("alg") != "HS256":
            return None
        signing_input = f"{header_b64}.{payload_b64}".encode("ascii")
        expected_sig = _b64url_encode(hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest())
        if not hmac.compare_digest(sig_b64, expected_sig):
            return None
        claims = json.loads(_b64url_decode(payload_b64))
        if int(claims.get("exp", 0)) < int(time.time()):
            return None
        return claims
    except Exception:
        return None


def issue_user_token(user_id: str, username: str) -> str:
    now = int(time.time())
    return create_hs256_jwt(
        {
            "sub": user_id,
            "username": username,
            "iat": now,
            "exp": now + _get_jwt_ttl_seconds(),
        },
        _get_jwt_secret(),
    )


def get_current_user(authorization: Optional[str] = Header(default=None)) -> Dict[str, str]:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Missing or invalid Authorization header.")
    token = authorization.split(" ", 1)[1].strip()
    claims = decode_hs256_jwt(token, _get_jwt_secret())
    if not claims or not claims.get("sub"):
        raise HTTPException(status_code=401, detail="Invalid or expired token.")
    with get_db() as conn:
        row = conn.execute("SELECT id, username FROM users WHERE id = ?", (claims["sub"],)).fetchone()
    if not row:
        raise HTTPException(status_code=401, detail="User account no longer exists.")
    return {"id": row["id"], "username": row["username"]}


# === DTOs ===
class RegisterRequest(BaseModel):
    username: str
    password: str = Field(min_length=6, max_length=128)

    @field_validator("username")
    @classmethod
    def validate_username(cls, v: str) -> str:
        cleaned = v.strip()
        if not USERNAME_RE.match(cleaned):
            raise ValueError("Username must be 3-24 characters using only letters, numbers, and underscores.")
        return cleaned


class LoginRequest(BaseModel):
    username: str
    password: str = Field(min_length=1, max_length=128)


class CreateChannelRequest(BaseModel):
    name: str = Field(default="Ride Channel", min_length=1, max_length=50)

    @field_validator("name")
    @classmethod
    def strip_name(cls, v: str) -> str:
        cleaned = v.strip()
        return cleaned or "Ride Channel"


class ManifestTrackDTO(BaseModel):
    index: int = Field(ge=1)
    title: str = Field(min_length=1, max_length=300)
    yt_id: str
    duration_ms: int = Field(ge=0)

    @field_validator("yt_id")
    @classmethod
    def validate_yt_id(cls, v: str) -> str:
        if not YT_ID_RE.match(v):
            raise ValueError(f"Invalid YouTube video id: {v}")
        return v


class PublishManifestPayload(BaseModel):
    source_url: str = Field(min_length=1, max_length=500)
    playlist_name: str = Field(min_length=1, max_length=120)
    tracks: List[ManifestTrackDTO] = Field(min_length=1, max_length=100)


class SyncStatusPayload(BaseModel):
    manifest_version: int = Field(ge=0)
    synced_indices: List[int] = Field(default_factory=list)
    total: int = Field(ge=0)


class PlaybackControlPayload(BaseModel):
    manifest_version: int = Field(ge=0)
    track_index: int = Field(ge=1)
    state: Literal["playing", "paused"]
    position_ms: int = Field(ge=0)


class DelegateDjPayload(BaseModel):
    target_user_id: str = Field(min_length=1)


class SyncTrackInput(BaseModel):
    index: int = Field(ge=1)
    query: str = Field(min_length=1, max_length=300)
    url: Optional[str] = None


class SyncPlaylistRequest(BaseModel):
    source_url: str = Field(min_length=1, max_length=500)
    playlist_name: Optional[str] = Field(default=None, max_length=120)
    tracks: Optional[List[SyncTrackInput]] = Field(default=None, max_length=100)


# === Snapshot Helpers ===
def _build_room_snapshot(conn: sqlite3.Connection, code: str) -> Optional[Dict[str, Any]]:
    ch = conn.execute(
        "SELECT code, name, admin_id, dj_id, is_active, manifest_version, created_at_ms FROM channels WHERE code = ?",
        (code,),
    ).fetchone()
    if not ch:
        return None

    member_rows = conn.execute(
        """
        SELECT m.user_id, u.username, m.synced_count, m.total_count, m.joined_at_ms
        FROM channel_members m
        JOIN users u ON u.id = m.user_id
        WHERE m.channel_code = ?
        ORDER BY m.joined_at_ms ASC
        """,
        (code,),
    ).fetchall()

    manifest_row = conn.execute(
        "SELECT version, source_url, playlist_name, tracks_json, updated_at_ms FROM channel_manifests WHERE channel_code = ?",
        (code,),
    ).fetchone()

    playback_row = conn.execute(
        "SELECT seq, track_index, state, position_ms, updated_at_server_ms FROM playback_states WHERE channel_code = ?",
        (code,),
    ).fetchone()

    manifest = None
    if manifest_row:
        manifest = {
            "version": manifest_row["version"],
            "source_url": manifest_row["source_url"],
            "playlist_name": manifest_row["playlist_name"],
            "tracks": json.loads(manifest_row["tracks_json"]),
            "updated_at_ms": manifest_row["updated_at_ms"],
        }

    playback = (
        {
            "seq": playback_row["seq"],
            "track_index": playback_row["track_index"],
            "state": playback_row["state"],
            "position_ms": playback_row["position_ms"],
            "updated_at_server_ms": playback_row["updated_at_server_ms"],
        }
        if playback_row
        else {
            "seq": 0,
            "track_index": 1,
            "state": "stopped",
            "position_ms": 0,
            "updated_at_server_ms": _now_ms(),
        }
    )

    return {
        "channel": {
            "code": ch["code"],
            "name": ch["name"],
            "admin_id": ch["admin_id"],
            "dj_id": ch["dj_id"],
            "is_active": bool(ch["is_active"]),
            "manifest_version": ch["manifest_version"],
            "created_at_ms": ch["created_at_ms"],
        },
        "members": [dict(r) for r in member_rows],
        "manifest": manifest,
        "playback": playback,
        "server_ts_ms": _now_ms(),
    }


def _generate_unique_code(conn: sqlite3.Connection) -> str:
    for _ in range(20):
        code = "".join(secrets.choice(ROOM_CODE_CHARS) for _ in range(6))
        if not conn.execute("SELECT 1 FROM channels WHERE code = ?", (code,)).fetchone():
            return code
    raise HTTPException(status_code=500, detail="Could not allocate a unique channel code.")


# === WebSocket Connection Manager ===
class ChannelConnectionManager:
    def __init__(self) -> None:
        self.rooms: Dict[str, Dict[str, WebSocket]] = {}
        self.dj_reclaim_tasks: Dict[str, asyncio.Task] = {}

    def cancel_dj_reclaim(self, code: str) -> None:
        task = self.dj_reclaim_tasks.pop(code, None)
        if task and not task.done():
            task.cancel()

    def schedule_dj_reclaim(self, code: str, expected_dj_id: str) -> None:
        self.cancel_dj_reclaim(code)

        async def _reclaim_after_grace():
            try:
                await asyncio.sleep(DJ_RECLAIM_DELAY_SECONDS)
                if expected_dj_id in self.rooms.get(code, {}):
                    return
                with get_db() as conn:
                    ch = conn.execute(
                        "SELECT admin_id, dj_id, is_active FROM channels WHERE code = ?",
                        (code,),
                    ).fetchone()
                    if not ch or not ch["is_active"] or ch["dj_id"] != expected_dj_id:
                        return
                    admin_id = ch["admin_id"]
                    conn.execute("UPDATE channels SET dj_id = ? WHERE code = ?", (admin_id, code))
                await self.broadcast(
                    code,
                    {"type": "DJ_CHANGED", "dj_id": admin_id, "reason": "dj_disconnect_timeout"},
                )
            except asyncio.CancelledError:
                pass

        self.dj_reclaim_tasks[code] = asyncio.create_task(_reclaim_after_grace())

    async def connect(self, code: str, user_id: str, ws: WebSocket) -> None:
        await ws.accept()
        room = self.rooms.setdefault(code, {})
        if prior := room.get(user_id):
            try:
                await prior.close(code=4409, reason="Superseded by new session")
            except Exception:
                pass
        room[user_id] = ws
        self.cancel_dj_reclaim(code)

    def disconnect(self, code: str, user_id: str, ws: WebSocket) -> None:
        room = self.rooms.get(code)
        if not room or room.get(user_id) is not ws:
            return
        room.pop(user_id, None)
        if not room:
            self.rooms.pop(code, None)

    async def broadcast(self, code: str, message: Dict[str, Any]) -> None:
        room = self.rooms.get(code, {})
        stale: List[Tuple[str, WebSocket]] = []
        for uid, socket in list(room.items()):
            try:
                await socket.send_json(message)
            except Exception:
                stale.append((uid, socket))
        for uid, socket in stale:
            self.disconnect(code, uid, socket)

    async def close_room(self, code: str, close_code: int = 1000, reason: str = "Channel ended") -> None:
        self.cancel_dj_reclaim(code)
        room = self.rooms.pop(code, {})
        for socket in room.values():
            try:
                await socket.close(code=close_code, reason=reason)
            except Exception:
                pass


ws_manager = ChannelConnectionManager()


# === Auth Routes ===
@auth_router.post("/register", status_code=201)
def register_user(req: RegisterRequest):
    user_id = str(uuid.uuid4())
    pw_hash = hash_password(req.password)
    now_ms = _now_ms()
    with get_db() as conn:
        existing = conn.execute("SELECT 1 FROM users WHERE username = ?", (req.username,)).fetchone()
        if existing:
            raise HTTPException(status_code=409, detail="Username is already taken.")
        conn.execute(
            "INSERT INTO users (id, username, password_hash, created_at_ms) VALUES (?, ?, ?, ?)",
            (user_id, req.username, pw_hash, now_ms),
        )
    return {
        "token": issue_user_token(user_id, req.username),
        "user": {"id": user_id, "username": req.username},
    }


@auth_router.post("/login")
def login_user(req: LoginRequest):
    username = req.username.strip()
    with get_db() as conn:
        row = conn.execute(
            "SELECT id, username, password_hash FROM users WHERE username = ?",
            (username,),
        ).fetchone()
    if not row or not verify_password(req.password, row["password_hash"]):
        raise HTTPException(status_code=401, detail="Invalid username or password.")
    return {
        "token": issue_user_token(row["id"], row["username"]),
        "user": {"id": row["id"], "username": row["username"]},
    }


# === Channel Routes ===
@channel_router.post("", status_code=201)
def create_channel(req: CreateChannelRequest, user: Dict[str, str] = Depends(get_current_user)):
    now_ms = _now_ms()
    with get_db() as conn:
        code = _generate_unique_code(conn)
        conn.execute(
            """
            INSERT INTO channels (code, name, admin_id, dj_id, is_active, manifest_version, created_at_ms)
            VALUES (?, ?, ?, ?, 1, 0, ?)
            """,
            (code, req.name, user["id"], user["id"], now_ms),
        )
        conn.execute(
            """
            INSERT INTO channel_members (channel_code, user_id, synced_count, total_count, joined_at_ms)
            VALUES (?, ?, 0, 0, ?)
            """,
            (code, user["id"], now_ms),
        )
        conn.execute(
            """
            INSERT INTO playback_states (channel_code, seq, track_index, state, position_ms, updated_at_server_ms)
            VALUES (?, 0, 1, 'stopped', 0, ?)
            """,
            (code, now_ms),
        )
    return {
        "code": code,
        "name": req.name,
        "admin_id": user["id"],
        "dj_id": user["id"],
    }


@channel_router.post("/{code}/join")
async def join_channel(code: str, user: Dict[str, str] = Depends(get_current_user)):
    normalized = code.strip().upper()
    now_ms = _now_ms()
    with get_db() as conn:
        ch = conn.execute("SELECT is_active FROM channels WHERE code = ?", (normalized,)).fetchone()
        if not ch or not ch["is_active"]:
            raise HTTPException(status_code=404, detail="Channel not found or has ended.")
        cursor = conn.execute(
            """
            INSERT OR IGNORE INTO channel_members (channel_code, user_id, synced_count, total_count, joined_at_ms)
            VALUES (?, ?, 0, 0, ?)
            """,
            (normalized, user["id"], now_ms),
        )
        is_new_member = cursor.rowcount > 0
        snapshot = _build_room_snapshot(conn, normalized)
    if is_new_member:
        await ws_manager.broadcast(
            normalized,
            {"type": "MEMBER_JOINED", "user_id": user["id"], "username": user["username"]},
        )
    return snapshot


@channel_router.post("/{code}/end")
async def end_channel(code: str, user: Dict[str, str] = Depends(get_current_user)):
    normalized = code.strip().upper()
    with get_db() as conn:
        ch = conn.execute("SELECT admin_id, is_active FROM channels WHERE code = ?", (normalized,)).fetchone()
        if not ch or not ch["is_active"]:
            raise HTTPException(status_code=404, detail="Channel not found or already ended.")
        if ch["admin_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="Only the channel admin can end this channel.")
        conn.execute("UPDATE channels SET is_active = 0 WHERE code = ?", (normalized,))
    _cancel_channel_sync_task(normalized)
    shutil.rmtree(os.path.join(CHANNEL_MEDIA_ROOT, normalized), ignore_errors=True)
    await ws_manager.broadcast(normalized, {"type": "CHANNEL_ENDED", "channel_code": normalized})
    await ws_manager.close_room(normalized, close_code=1000, reason="Channel ended by admin")
    return {"ended": True}


# === Backend-Prepared Offline Channel Sync ===
_channel_sync_tasks: Dict[str, asyncio.Task] = {}


def _cancel_channel_sync_task(code: str) -> None:
    task = _channel_sync_tasks.pop(code, None)
    if task and not task.done():
        task.cancel()


def _clean_source_url(raw_url: str) -> str:
    cleaned = raw_url.strip().replace("^V", "").replace("\x16", "")
    if "spotify.com" in cleaned.lower() and "?" in cleaned:
        cleaned = cleaned.split("?")[0]
    return cleaned


def _read_audio_duration_ms(file_path: str) -> int:
    try:
        from mutagen import File as MutagenFile
        audio = MutagenFile(file_path)
        if audio is not None and getattr(audio, "info", None) is not None and getattr(audio.info, "length", None):
            return max(0, int(audio.info.length * 1000))
    except Exception:
        pass
    try:
        from mutagen.mp3 import MP3
        return max(0, int(MP3(file_path).info.length * 1000))
    except Exception:
        return 0


def _read_mp3_duration_ms(file_path: str) -> int:
    return _read_audio_duration_ms(file_path)


def _store_manifest_and_reset_playback(
    conn: sqlite3.Connection,
    code: str,
    new_version: int,
    source_url: str,
    playlist_name: str,
    tracks_data: List[Dict[str, Any]],
    now_ms: int,
) -> None:
    conn.execute("UPDATE channels SET manifest_version = ? WHERE code = ?", (new_version, code))
    conn.execute(
        """
        INSERT INTO channel_manifests (channel_code, version, source_url, playlist_name, tracks_json, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(channel_code) DO UPDATE SET
            version = excluded.version,
            source_url = excluded.source_url,
            playlist_name = excluded.playlist_name,
            tracks_json = excluded.tracks_json,
            updated_at_ms = excluded.updated_at_ms
        """,
        (code, new_version, source_url, playlist_name, json.dumps(tracks_data), now_ms),
    )
    conn.execute(
        "UPDATE channel_members SET synced_count = 0, total_count = ? WHERE channel_code = ?",
        (len(tracks_data), code),
    )
    conn.execute(
        """
        UPDATE playback_states
        SET seq = seq + 1, track_index = 1, state = 'stopped', position_ms = 0, updated_at_server_ms = ?
        WHERE channel_code = ?
        """,
        (now_ms, code),
    )


def _download_sync_item(item: SyncTrackInput, stage_dir: str, ffmpeg_dir: str) -> Optional[str]:
    os.makedirs(stage_dir, exist_ok=True)
    ok = (
        run_ytdlp(
            item.url,
            stage_dir,
            ffmpeg_dir,
            quiet=True,
            extra_args=["--no-warnings", "--no-playlist"],
        )
        if item.url
        else download_single_track(item.query, stage_dir, ffmpeg_dir, "", True)
    )
    if not ok:
        return None
    for fname in sorted(os.listdir(stage_dir)):
        src = os.path.join(stage_dir, fname)
        if os.path.isfile(src) and os.path.getsize(src) > 0:
            return src
    return None


async def _prepare_channel_playlist(
    code: str,
    source_url: str,
    playlist_name: str,
    items: List[SyncTrackInput],
) -> None:
    sync_id = uuid.uuid4().hex[:8]
    channel_dir = os.path.join(CHANNEL_MEDIA_ROOT, code)
    staging_dir = os.path.join(channel_dir, f".staging_{sync_id}")
    os.makedirs(staging_dir, exist_ok=True)
    ffmpeg_dir = get_ffmpeg_dir()
    total = len(items)
    loop = asyncio.get_running_loop()

    try:
        await ws_manager.broadcast(
            code,
            {"type": "CHANNEL_SYNC_PROGRESS", "prepared": 0, "total": total, "playlist_name": playlist_name},
        )

        results_by_pos: Dict[int, Tuple[SyncTrackInput, Optional[str]]] = {}
        prepared_count = 0

        def _run_pool() -> None:
            nonlocal prepared_count
            with ThreadPoolExecutor(max_workers=min(4, total)) as executor:
                future_map = {
                    executor.submit(
                        _download_sync_item,
                        item,
                        os.path.join(staging_dir, str(pos)),
                        ffmpeg_dir,
                    ): (pos, item)
                    for pos, item in enumerate(items, 1)
                }
                for fut in as_completed(future_map):
                    pos, item = future_map[fut]
                    src_path = fut.result()
                    results_by_pos[pos] = (item, src_path)
                    prepared_count += 1
                    asyncio.run_coroutine_threadsafe(
                        ws_manager.broadcast(
                            code,
                            {
                                "type": "CHANNEL_SYNC_PROGRESS",
                                "prepared": prepared_count,
                                "total": total,
                                "playlist_name": playlist_name,
                            },
                        ),
                        loop,
                    )

        await asyncio.to_thread(_run_pool)

        with get_db() as conn:
            ch = conn.execute("SELECT manifest_version, is_active FROM channels WHERE code = ?", (code,)).fetchone()
            if not ch or not ch["is_active"]:
                return
            old_version = ch["manifest_version"]
            new_version = old_version + 1

        version_dir = os.path.join(channel_dir, f"v{new_version}")
        os.makedirs(version_dir, exist_ok=True)

        tracks_data: List[Dict[str, Any]] = []
        next_index = 1
        for pos in range(1, total + 1):
            item, src_path = results_by_pos.get(pos, (items[pos - 1], None))
            if not src_path or not os.path.isfile(src_path):
                continue
            ext = Path(src_path).suffix.lower() or ".mp3"
            dest_name = f"{next_index}{ext}"
            dest_path = os.path.join(version_dir, dest_name)
            shutil.move(src_path, dest_path)
            duration_ms = _read_mp3_duration_ms(dest_path)
            tracks_data.append(
                {
                    "index": next_index,
                    "title": item.query,
                    "yt_id": "",
                    "duration_ms": duration_ms,
                    "filename": dest_name,
                    "size": os.path.getsize(dest_path),
                    "download_url": f"/api/channels/{code}/tracks/{next_index}?v={new_version}",
                }
            )
            next_index += 1

        if not tracks_data:
            shutil.rmtree(version_dir, ignore_errors=True)
            await ws_manager.broadcast(
                code,
                {
                    "type": "ERROR",
                    "code": 502,
                    "detail": "Could not download tracks from that link (cloud servers are often blocked by YouTube bot checks). Use 'Upload songs from phone' or run the backend on your PC.",
                },
            )
            return

        now_ms = _now_ms()
        with get_db() as conn:
            ch = conn.execute("SELECT is_active FROM channels WHERE code = ?", (code,)).fetchone()
            if not ch or not ch["is_active"]:
                shutil.rmtree(version_dir, ignore_errors=True)
                return
            _store_manifest_and_reset_playback(
                conn, code, new_version, source_url, playlist_name, tracks_data, now_ms
            )

        if old_version > 0:
            shutil.rmtree(os.path.join(channel_dir, f"v{old_version}"), ignore_errors=True)

        await ws_manager.broadcast(
            code,
            {
                "type": "MANIFEST_PUBLISHED",
                "manifest": {
                    "version": new_version,
                    "source_url": source_url,
                    "playlist_name": playlist_name,
                    "tracks": tracks_data,
                    "updated_at_ms": now_ms,
                },
            },
        )
    except asyncio.CancelledError:
        pass
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)
        current_task = asyncio.current_task()
        if current_task and _channel_sync_tasks.get(code) is current_task:
            _channel_sync_tasks.pop(code, None)


@channel_router.post("/{code}/sync-playlist", status_code=202)
async def sync_channel_playlist(
    code: str,
    req: SyncPlaylistRequest,
    user: Dict[str, str] = Depends(get_current_user),
):
    normalized = code.strip().upper()
    clean_link = _clean_source_url(req.source_url)
    if not clean_link:
        raise HTTPException(status_code=400, detail="Paste a playlist or track URL.")

    with get_db() as conn:
        ch = conn.execute("SELECT admin_id, is_active FROM channels WHERE code = ?", (normalized,)).fetchone()
        if not ch or not ch["is_active"]:
            raise HTTPException(status_code=404, detail="Channel not found or has ended.")
        if ch["admin_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="Only the channel admin can sync a playlist.")

    playlist_name = (req.playlist_name or "").strip() or "Playlist"
    items = list(req.tracks or [])
    if not items:
        if parse_spotify_resource(clean_link):
            _, extracted_name, extracted = await asyncio.to_thread(extract_spotify_details, clean_link)
            playlist_name = playlist_name if req.playlist_name else extracted_name
            items = [SyncTrackInput(index=idx, query=title) for idx, title in enumerate(extracted, 1)]
        elif "spotify.com" in clean_link.lower() or clean_link.lower().startswith("spotify:"):
            raise HTTPException(status_code=400, detail="Unsupported Spotify link type.")
        else:
            items = [SyncTrackInput(index=1, query=playlist_name, url=clean_link)]

    if not items:
        raise HTTPException(status_code=422, detail="No tracks found to sync from that link.")
    if len(items) > 100:
        raise HTTPException(status_code=422, detail="Sync up to 100 tracks per channel playlist.")

    _cancel_channel_sync_task(normalized)
    _channel_sync_tasks[normalized] = asyncio.create_task(
        _prepare_channel_playlist(normalized, clean_link, playlist_name, items)
    )
    return {"status": "preparing", "total": len(items), "playlist_name": playlist_name}


@channel_router.post("/{code}/upload-tracks", status_code=201)
async def upload_channel_tracks(
    code: str,
    files: List[UploadFile] = File(...),
    playlist_name: str = Form(default="Phone Playlist"),
    titles_json: Optional[str] = Form(default=None),
    user: Dict[str, str] = Depends(get_current_user),
):
    normalized = code.strip().upper()
    if not files:
        raise HTTPException(status_code=400, detail="Choose at least one audio file.")
    if len(files) > 50:
        raise HTTPException(status_code=422, detail="Upload up to 50 tracks at a time.")

    with get_db() as conn:
        ch = conn.execute(
            "SELECT admin_id, manifest_version, is_active FROM channels WHERE code = ?",
            (normalized,),
        ).fetchone()
        if not ch or not ch["is_active"]:
            raise HTTPException(status_code=404, detail="Channel not found or has ended.")
        if ch["admin_id"] != user["id"]:
            raise HTTPException(status_code=403, detail="Only the channel admin can upload tracks.")

    custom_titles: List[str] = []
    if titles_json:
        try:
            parsed = json.loads(titles_json)
            if isinstance(parsed, list):
                custom_titles = [str(item).strip() for item in parsed]
        except Exception:
            custom_titles = []

    clean_playlist = playlist_name.strip() or "Phone Playlist"
    upload_id = uuid.uuid4().hex[:8]
    channel_dir = os.path.join(CHANNEL_MEDIA_ROOT, normalized)
    staging_dir = os.path.join(channel_dir, f".upload_{upload_id}")
    os.makedirs(staging_dir, exist_ok=True)
    staged_items: List[Tuple[int, str, str, str, int]] = []

    try:
        for idx, upload in enumerate(files, 1):
            raw_name = Path(upload.filename or "").name
            ext = Path(raw_name).suffix.lower()
            if ext not in UPLOAD_AUDIO_EXTENSIONS:
                raise HTTPException(
                    status_code=415,
                    detail=f"Unsupported audio file '{raw_name or 'unnamed'}'. Use MP3, M4A, AAC, WAV, OGG, OPUS, or FLAC.",
                )
            dest_name = f"{idx}{ext}"
            staged_path = os.path.join(staging_dir, dest_name)
            size = 0
            try:
                with open(staged_path, "wb") as out:
                    while chunk := await upload.read(1024 * 1024):
                        size += len(chunk)
                        if size > MAX_UPLOAD_TRACK_BYTES:
                            raise HTTPException(
                                status_code=413,
                                detail=f"'{raw_name or dest_name}' exceeds the 100 MB per-track limit.",
                            )
                        out.write(chunk)
                if size == 0:
                    raise HTTPException(status_code=400, detail=f"'{raw_name or dest_name}' is empty.")
            finally:
                await upload.close()

            title = custom_titles[idx - 1] if idx - 1 < len(custom_titles) and custom_titles[idx - 1] else Path(raw_name).stem or f"Track {idx}"
            staged_items.append((idx, title, dest_name, staged_path, size))

        _cancel_channel_sync_task(normalized)

        with get_db() as conn:
            ch = conn.execute(
                "SELECT admin_id, manifest_version, is_active FROM channels WHERE code = ?",
                (normalized,),
            ).fetchone()
            if not ch or not ch["is_active"]:
                raise HTTPException(status_code=404, detail="Channel not found or has ended.")
            if ch["admin_id"] != user["id"]:
                raise HTTPException(status_code=403, detail="Only the channel admin can upload tracks.")
            old_version = ch["manifest_version"]
            new_version = old_version + 1

        version_dir = os.path.join(channel_dir, f"v{new_version}")
        os.makedirs(version_dir, exist_ok=True)

        tracks_data: List[Dict[str, Any]] = []
        for idx, title, dest_name, staged_path, size in staged_items:
            final_path = os.path.join(version_dir, dest_name)
            shutil.move(staged_path, final_path)
            duration_ms = _read_audio_duration_ms(final_path)
            tracks_data.append(
                {
                    "index": idx,
                    "title": title,
                    "yt_id": "",
                    "duration_ms": duration_ms,
                    "filename": dest_name,
                    "size": size,
                    "download_url": f"/api/channels/{normalized}/tracks/{idx}?v={new_version}",
                }
            )

        now_ms = _now_ms()
        with get_db() as conn:
            ch = conn.execute("SELECT is_active FROM channels WHERE code = ?", (normalized,)).fetchone()
            if not ch or not ch["is_active"]:
                shutil.rmtree(version_dir, ignore_errors=True)
                raise HTTPException(status_code=404, detail="Channel not found or has ended.")
            _store_manifest_and_reset_playback(
                conn, normalized, new_version, "device://upload", clean_playlist, tracks_data, now_ms
            )

        if old_version > 0:
            shutil.rmtree(os.path.join(channel_dir, f"v{old_version}"), ignore_errors=True)

        manifest_payload = {
            "version": new_version,
            "source_url": "device://upload",
            "playlist_name": clean_playlist,
            "tracks": tracks_data,
            "updated_at_ms": now_ms,
        }
        await ws_manager.broadcast(
            normalized,
            {"type": "MANIFEST_PUBLISHED", "manifest": manifest_payload},
        )
        return {"manifest": manifest_payload}
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)


@channel_router.get("/{code}/tracks/{track_index}")
def download_channel_track(
    code: str,
    track_index: int,
    v: Optional[int] = Query(default=None),
    user: Dict[str, str] = Depends(get_current_user),
):
    normalized = code.strip().upper()
    if track_index < 1:
        raise HTTPException(status_code=400, detail="Invalid track index.")

    with get_db() as conn:
        ch = conn.execute("SELECT manifest_version, is_active FROM channels WHERE code = ?", (normalized,)).fetchone()
        if not ch or not ch["is_active"]:
            raise HTTPException(status_code=404, detail="Channel not found or has ended.")
        member = conn.execute(
            "SELECT 1 FROM channel_members WHERE channel_code = ? AND user_id = ?",
            (normalized, user["id"]),
        ).fetchone()
        if not member:
            raise HTTPException(status_code=403, detail="Join the channel before downloading its tracks.")
        version = v if v is not None else ch["manifest_version"]

    if version < 1:
        raise HTTPException(status_code=404, detail="No synced playlist manifest yet.")

    version_dir = os.path.join(CHANNEL_MEDIA_ROOT, normalized, f"v{version}")
    if not os.path.isdir(version_dir):
        raise HTTPException(status_code=404, detail="Synced tracks for this manifest version are unavailable.")

    for fname in sorted(os.listdir(version_dir)):
        stem = Path(fname).stem
        if stem == str(track_index):
            full_path = os.path.join(version_dir, fname)
            if os.path.isfile(full_path):
                media_type = UPLOAD_MEDIA_TYPES.get(Path(fname).suffix.lower(), "application/octet-stream")
                return FileResponse(path=full_path, filename=fname, media_type=media_type)

    raise HTTPException(status_code=404, detail=f"Track #{track_index} was not found.")


@channel_router.post("/{code}/voice-token")
def issue_voice_token(code: str, user: Dict[str, str] = Depends(get_current_user)):
    normalized = code.strip().upper()
    with get_db() as conn:
        ch = conn.execute("SELECT is_active FROM channels WHERE code = ?", (normalized,)).fetchone()
        if not ch or not ch["is_active"]:
            raise HTTPException(status_code=404, detail="Channel not found or has ended.")
        member = conn.execute(
            "SELECT 1 FROM channel_members WHERE channel_code = ? AND user_id = ?",
            (normalized, user["id"]),
        ).fetchone()
        if not member:
            raise HTTPException(status_code=403, detail="Join the channel before requesting a voice token.")

    livekit_url = os.environ.get("LIVEKIT_URL", "").strip()
    api_key = os.environ.get("LIVEKIT_API_KEY", "").strip()
    api_secret = os.environ.get("LIVEKIT_API_SECRET", "").strip()
    if not (livekit_url and api_key and api_secret):
        return {"voice_enabled": False}

    now = int(time.time())
    token = create_hs256_jwt(
        {
            "iss": api_key,
            "sub": user["id"],
            "name": user["username"],
            "iat": now,
            "nbf": now,
            "exp": now + 21600,
            "video": {
                "room": normalized,
                "roomJoin": True,
                "canPublish": True,
                "canSubscribe": True,
            },
        },
        api_secret,
    )
    return {"voice_enabled": True, "livekit_url": livekit_url, "token": token}


# === WebSocket Handler ===
async def _send_ws_error(ws: WebSocket, status_code: int, detail: str) -> None:
    await ws.send_json({"type": "ERROR", "code": status_code, "detail": detail})


async def _handle_ws_message(code: str, user_id: str, raw: Dict[str, Any], ws: WebSocket) -> bool:
    """Process one client WS event. Returns False when client explicitly leaves."""
    msg_type = raw.get("type")

    if msg_type == "PING":
        await ws.send_json(
            {
                "type": "PONG",
                "client_ts_ms": raw.get("client_ts_ms", 0),
                "server_ts_ms": _now_ms(),
            }
        )
        return True

    if msg_type == "PUBLISH_MANIFEST":
        try:
            payload = PublishManifestPayload.model_validate(raw)
        except Exception as exc:
            await _send_ws_error(ws, 422, str(exc))
            return True

        now_ms = _now_ms()
        with get_db() as conn:
            ch = conn.execute(
                "SELECT admin_id, manifest_version, is_active FROM channels WHERE code = ?",
                (code,),
            ).fetchone()
            if not ch or not ch["is_active"]:
                await _send_ws_error(ws, 404, "Channel is no longer active.")
                return True
            if ch["admin_id"] != user_id:
                await _send_ws_error(ws, 403, "Only the channel admin can publish a playlist manifest.")
                return True

            new_version = ch["manifest_version"] + 1
            tracks_data = [t.model_dump() for t in payload.tracks]
            _store_manifest_and_reset_playback(
                conn, code, new_version, payload.source_url, payload.playlist_name, tracks_data, now_ms
            )

        await ws_manager.broadcast(
            code,
            {
                "type": "MANIFEST_PUBLISHED",
                "manifest": {
                    "version": new_version,
                    "source_url": payload.source_url,
                    "playlist_name": payload.playlist_name,
                    "tracks": tracks_data,
                    "updated_at_ms": now_ms,
                },
            },
        )
        return True

    if msg_type == "SYNC_STATUS":
        try:
            payload = SyncStatusPayload.model_validate(raw)
        except Exception as exc:
            await _send_ws_error(ws, 422, str(exc))
            return True

        synced_count = len(set(payload.synced_indices))
        with get_db() as conn:
            ch = conn.execute("SELECT manifest_version, is_active FROM channels WHERE code = ?", (code,)).fetchone()
            if not ch or not ch["is_active"] or payload.manifest_version != ch["manifest_version"]:
                return True
            conn.execute(
                "UPDATE channel_members SET synced_count = ?, total_count = ? WHERE channel_code = ? AND user_id = ?",
                (synced_count, payload.total, code, user_id),
            )

        await ws_manager.broadcast(
            code,
            {
                "type": "MEMBER_SYNC_UPDATED",
                "user_id": user_id,
                "manifest_version": payload.manifest_version,
                "synced_count": synced_count,
                "total": payload.total,
            },
        )
        return True

    if msg_type == "PLAYBACK_CONTROL":
        try:
            payload = PlaybackControlPayload.model_validate(raw)
        except Exception as exc:
            await _send_ws_error(ws, 422, str(exc))
            return True

        now_ms = _now_ms()
        with get_db() as conn:
            ch = conn.execute(
                "SELECT dj_id, manifest_version, is_active FROM channels WHERE code = ?",
                (code,),
            ).fetchone()
            if not ch or not ch["is_active"]:
                await _send_ws_error(ws, 404, "Channel is no longer active.")
                return True
            if ch["dj_id"] != user_id:
                await _send_ws_error(ws, 403, "Only the current DJ authority holder can control playback.")
                return True
            if ch["manifest_version"] == 0:
                await _send_ws_error(ws, 409, "Publish a playlist manifest before controlling playback.")
                return True
            if payload.manifest_version != ch["manifest_version"]:
                await _send_ws_error(ws, 409, "Stale manifest version.")
                return True

            conn.execute(
                """
                UPDATE playback_states
                SET seq = seq + 1, track_index = ?, state = ?, position_ms = ?, updated_at_server_ms = ?
                WHERE channel_code = ?
                """,
                (payload.track_index, payload.state, payload.position_ms, now_ms, code),
            )
            seq_row = conn.execute("SELECT seq FROM playback_states WHERE channel_code = ?", (code,)).fetchone()
            seq = seq_row["seq"] if seq_row else 1

        await ws_manager.broadcast(
            code,
            {
                "type": "PLAYBACK_STATE",
                "seq": seq,
                "sender_id": user_id,
                "manifest_version": payload.manifest_version,
                "track_index": payload.track_index,
                "state": payload.state,
                "position_ms": payload.position_ms,
                "updated_at_server_ms": now_ms,
            },
        )
        return True

    if msg_type == "DELEGATE_DJ":
        try:
            payload = DelegateDjPayload.model_validate(raw)
        except Exception as exc:
            await _send_ws_error(ws, 422, str(exc))
            return True

        with get_db() as conn:
            ch = conn.execute("SELECT admin_id, is_active FROM channels WHERE code = ?", (code,)).fetchone()
            if not ch or not ch["is_active"]:
                await _send_ws_error(ws, 404, "Channel is no longer active.")
                return True
            if ch["admin_id"] != user_id:
                await _send_ws_error(ws, 403, "Only the channel admin can delegate DJ authority.")
                return True
            member = conn.execute(
                "SELECT 1 FROM channel_members WHERE channel_code = ? AND user_id = ?",
                (code, payload.target_user_id),
            ).fetchone()
            if not member:
                await _send_ws_error(ws, 404, "Target rider is not a member of this channel.")
                return True
            conn.execute("UPDATE channels SET dj_id = ? WHERE code = ?", (payload.target_user_id, code))

        ws_manager.cancel_dj_reclaim(code)
        await ws_manager.broadcast(code, {"type": "DJ_CHANGED", "dj_id": payload.target_user_id, "reason": "delegated"})
        return True

    if msg_type == "LEAVE_CHANNEL":
        new_dj_id = None
        with get_db() as conn:
            ch = conn.execute("SELECT admin_id, dj_id FROM channels WHERE code = ?", (code,)).fetchone()
            conn.execute("DELETE FROM channel_members WHERE channel_code = ? AND user_id = ?", (code, user_id))
            if ch and ch["dj_id"] == user_id and ch["admin_id"] != user_id:
                new_dj_id = ch["admin_id"]
                conn.execute("UPDATE channels SET dj_id = ? WHERE code = ?", (new_dj_id, code))

        await ws_manager.broadcast(code, {"type": "MEMBER_LEFT", "user_id": user_id})
        if new_dj_id:
            await ws_manager.broadcast(code, {"type": "DJ_CHANGED", "dj_id": new_dj_id, "reason": "dj_left"})
        await ws.close(code=1000, reason="Left channel")
        return False

    await _send_ws_error(ws, 400, f"Unknown message type: {msg_type}")
    return True


@ws_router.websocket("/ws/channels/{code}")
async def channel_websocket(ws: WebSocket, code: str, token: str = Query(default="")):
    normalized = code.strip().upper()
    claims = decode_hs256_jwt(token, _get_jwt_secret())
    if not claims or not claims.get("sub"):
        await ws.close(code=4401, reason="Unauthorized")
        return

    user_id = claims["sub"]
    with get_db() as conn:
        user_row = conn.execute("SELECT id FROM users WHERE id = ?", (user_id,)).fetchone()
        ch = conn.execute("SELECT is_active FROM channels WHERE code = ?", (normalized,)).fetchone()
        member = conn.execute(
            "SELECT 1 FROM channel_members WHERE channel_code = ? AND user_id = ?",
            (normalized, user_id),
        ).fetchone()
        if not user_row or not ch or not ch["is_active"]:
            await ws.close(code=4404, reason="Channel not found or ended")
            return
        if not member:
            await ws.close(code=4403, reason="Join channel via REST before connecting WebSocket")
            return
        snapshot = _build_room_snapshot(conn, normalized)

    await ws_manager.connect(normalized, user_id, ws)
    if snapshot:
        await ws.send_json({"type": "ROOM_SNAPSHOT", **snapshot})

    try:
        while True:
            raw = await ws.receive_json()
            if not isinstance(raw, dict):
                await _send_ws_error(ws, 400, "WebSocket payload must be a JSON object.")
                continue
            should_continue = await _handle_ws_message(normalized, user_id, raw, ws)
            if not should_continue:
                break
    except WebSocketDisconnect:
        pass
    finally:
        ws_manager.disconnect(normalized, user_id, ws)
        with get_db() as conn:
            ch = conn.execute("SELECT admin_id, dj_id, is_active FROM channels WHERE code = ?", (normalized,)).fetchone()
        if ch and ch["is_active"] and ch["dj_id"] == user_id and ch["admin_id"] != user_id:
            ws_manager.schedule_dj_reclaim(normalized, user_id)
            