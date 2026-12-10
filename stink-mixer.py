#!/usr/bin/env python3
"""STINK.MIXER: an authenticated LAN control surface for BananaSplit.

BananaSplit's HTTP server listens on 127.0.0.1 only, so this bridge runs on the
same machine, serves the phone UI, and forwards a small allowlist of fader and
mute calls to the mixer. The soundboard bridge uses the upstream runtime token locally for narrowly
allowlisted operations; it never sends the token to the phone.
"""

import argparse
import hashlib
import hmac
import ipaddress
import json
import os
import re
import base64
import secrets
import socket
import sqlite3
import subprocess
import threading
import time
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib import error as urlerror
from urllib import request as urlrequest
from urllib.parse import parse_qs, unquote, urlencode, urlsplit

ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"
KEY_FILE = ROOT / ".access-key"
PAIRED_FILE = ROOT / ".paired-devices.json"
DEFAULT_PORT = 8791
DEVICE_COOKIE = "stink_device"
DEVICE_AGE = 400 * 24 * 3600
ALLOWED_NETS = tuple(
    ipaddress.ip_network(n.strip())
    for n in os.environ.get("STINK_MIXER_ALLOW", "127.0.0.0/8,192.168.1.0/24").split(",")
    if n.strip()
)
SPOTIFY = "org.mpris.MediaPlayer2.spotify"
MPRIS_PATH = "/org/mpris/MediaPlayer2"
MPRIS_PLAYER = "org.mpris.MediaPlayer2.Player"

# Only these two values, on these channel paths, may be changed from the LAN.
PATH_RE = re.compile(r"^/(?:strips/[1-8]|buses/(?:V[1-5]|B[1-3]))/(?:gain_db|mute)$")

STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json"),
    "/icon-180.png": ("icon-180.png", "image/png"),
    "/icon-512.png": ("icon-512.png", "image/png"),
    "/favicon.png": ("icon-180.png", "image/png"),
    "/fonts/PixelifySans-Medium.ttf": ("fonts/PixelifySans-Medium.ttf", "font/ttf"),
    "/fonts/GeistMono-Regular.ttf": ("fonts/GeistMono-Regular.ttf", "font/ttf"),
    "/fonts/GeistMono-Bold.ttf": ("fonts/GeistMono-Bold.ttf", "font/ttf"),
}

_opener = urlrequest.build_opener(urlrequest.ProxyHandler({}))
_port_lock = threading.Lock()
_port_cache = {"value": None, "checked": 0.0}
_art_lock = threading.Lock()
_art_cache = {}
_sb_art_lock = threading.Lock()
_sb_art_cache = {}


def runtime_dirs():
    xdg = os.environ.get("XDG_RUNTIME_DIR")
    if xdg:
        yield Path(xdg) / "bananasplit"
    yield Path.home() / ".cache" / "bananasplit"


def probe(port):
    try:
        req = urlrequest.Request(f"http://127.0.0.1:{port}/api/ping")
        with _opener.open(req, timeout=0.4) as r:
            return r.read(64).strip() == b"bananasplit-gui"
    except Exception:
        return False


def mixer_port(force=False):
    """Follow BananaSplit's port note; it may move when 8790 is taken."""
    with _port_lock:
        now = time.monotonic()
        if not force and _port_cache["value"] and now - _port_cache["checked"] < 5:
            return _port_cache["value"]
        env = os.environ.get("BANANA_PORT")
        candidates = [int(env)] if env and env.isdigit() else []
        for d in runtime_dirs():
            try:
                for note in d.glob("*.port"):
                    text = note.read_text().strip()
                    if text.isdigit():
                        candidates.append(int(text))
            except OSError:
                pass
        candidates.append(8790)
        seen = set()
        for port in candidates:
            if port in seen:
                continue
            seen.add(port)
            if probe(port):
                _port_cache.update(value=port, checked=now)
                return port
        return None


def banana_token():
    """Read the current mixer token. It changes when BananaSplit restarts."""
    port = mixer_port()
    if not port:
        return None
    for directory in runtime_dirs():
        try:
            notes = list(directory.glob("*.port"))
        except OSError:
            continue
        for note in notes:
            try:
                if note.read_text().strip() != str(port):
                    continue
            except OSError:
                continue
            try:
                token = note.with_suffix(".token").read_text().strip()
            except OSError:
                token = ""
            if len(token) == 64 and all(c in "0123456789abcdefABCDEF" for c in token):
                return token
    for directory in runtime_dirs():
        try:
            tokens = list(directory.glob("*.token"))
        except OSError:
            continue
        for path in tokens:
            try:
                token = path.read_text().strip()
            except OSError:
                continue
            if len(token) == 64 and all(c in "0123456789abcdefABCDEF" for c in token):
                return token
    return None


def soundboard_request(fields, timeout=7):
    port = mixer_port()
    if not port:
        return 502, b'{"error":"BananaSplit is not running"}', "application/json"
    token = banana_token()
    if not token:
        return 503, b'{"error":"BananaSplit token unavailable"}', "application/json"
    body = urlencode(fields).encode()
    req = urlrequest.Request(
        f"http://127.0.0.1:{port}/api/soundboard",
        data=body,
        headers={
            "Accept": "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
            "X-BananaSplit": "1",
            "X-BananaSplit-Token": token,
        },
        method="POST",
    )
    try:
        with _opener.open(req, timeout=timeout) as r:
            return r.status, r.read(), r.headers.get("Content-Type", "application/json")
    except urlerror.HTTPError as e:
        return e.code, e.read(), e.headers.get("Content-Type", "application/json")
    except subprocess.TimeoutExpired:
        return 504, b'{"error":"soundboard timeout"}', "application/json"
    except Exception:
        return 502, b'{"error":"soundboard bridge failed"}', "application/json"


def slim_soundboard_panel(data):
    pads = []
    for p in data.get("pads", []):
        if not isinstance(p, dict):
            continue
        slot = p.get("slot")
        if isinstance(slot, bool) or not isinstance(slot, int) or not (1 <= slot <= 12):
            continue
        number = p.get("number")
        if isinstance(number, bool) or not isinstance(number, int):
            continue
        art = p.get("art_key")
        if not isinstance(art, str) or not re.fullmatch(r"[0-9a-fA-F]{16}", art):
            art = None
        progress = p.get("progress")
        if isinstance(progress, bool) or not isinstance(progress, (int, float)):
            progress = None
        else:
            progress = max(0.0, min(1.0, float(progress)))
        pads.append({
            "slot": slot,
            "number": number,
            "name": str(p.get("name", ""))[:120],
            "art_key": art.lower() if art else None,
            "progress": progress,
            "ready": bool(p.get("ready")),
        })
    pads.sort(key=lambda p: p["slot"])
    revision = data.get("revision")
    if not isinstance(revision, str) or not re.fullmatch(r"[0-9a-fA-F]{16}", revision):
        raise ValueError("bad soundboard revision")
    return {"revision": revision, "pads": pads}


def soundboard_art_dbs():
    seen = set()
    for root in (
        Path.home() / ".local" / "share" / "bananasplit" / "databases" / "indexeddb",
        Path.home() / ".cache" / "bananasplit" / "databases" / "indexeddb",
    ):
        try:
            paths = list(root.rglob("IndexedDB.sqlite3"))
        except OSError:
            continue
        for path in paths:
            if path not in seen:
                seen.add(path)
                yield path


def soundboard_art(key):
    key = key.lower()
    if not re.fullmatch(r"[0-9a-f]{16}", key):
        return None
    with _sb_art_lock:
        hit = _sb_art_cache.get(key)
    if hit:
        return hit
    for db in soundboard_art_dbs():
        try:
            con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=1)
            con.create_collation("IDBKEY", lambda a, b: (a > b) - (a < b))
            row = con.execute("select id from ObjectStoreInfo where name='images'").fetchone()
            if not row:
                con.close()
                continue
            for raw_key, value in con.execute(
                "select key, value from Records where objectStoreID=?", (row[0],)
            ):
                if isinstance(raw_key, bytes):
                    text = raw_key.decode("utf-16le", "ignore")
                else:
                    text = raw_key.encode("latin1", "ignore").decode("utf-16le", "ignore")
                m = re.search(r"[0-9a-fA-F]{16}", text)
                if not m or m.group(0).lower() != key:
                    continue
                blob = bytes(value)
                img = re.search(
                    rb"data:image/(png|jpeg|jpg|webp|gif|avif|bmp);base64,([A-Za-z0-9+/=]+)",
                    blob,
                )
                if not img:
                    continue
                try:
                    body = base64.b64decode(img.group(2), validate=True)
                except (ValueError, TypeError):
                    continue
                if not body or len(body) > 4 * 1024 * 1024:
                    continue
                kind = img.group(1).decode().lower()
                ctype = "image/jpeg" if kind in ("jpg", "jpeg") else f"image/{kind}"
                con.close()
                with _sb_art_lock:
                    if len(_sb_art_cache) >= 16:
                        _sb_art_cache.pop(next(iter(_sb_art_cache)))
                    _sb_art_cache[key] = (body, ctype)
                return body, ctype
            con.close()
        except (sqlite3.Error, OSError, ValueError):
            continue
    return None


def mixer_request(method, path, body=None):
    port = mixer_port()
    if not port:
        return 502, b'{"error":"BananaSplit is not running"}', "application/json"
    headers = {"Accept": "application/json"}
    if method == "POST":
        headers["Content-Type"] = "application/json"
        headers["X-BananaSplit"] = "1"
    req = urlrequest.Request(
        f"http://127.0.0.1:{port}{path}", data=body, headers=headers, method=method
    )
    try:
        with _opener.open(req, timeout=4) as r:
            return r.status, r.read(), r.headers.get("Content-Type", "application/json")
    except urlerror.HTTPError as e:
        return e.code, e.read(), e.headers.get("Content-Type", "application/json")
    except Exception:
        mixer_port(force=True)
        return 502, b'{"error":"BananaSplit is not answering"}', "application/json"


def slim_state(state):
    ch = []
    for c in state.get("ch", []):
        ch.append(
            {
                "id": c.get("id"),
                "name": c.get("name"),
                "strip": c.get("strip"),
                "gain": c.get("gain"),
                "mute": c.get("mute"),
                # output level [left, right] in dB; the UI draws one segmented meter
                "m": c.get("m"),
            }
        )
    return {"client": state.get("client"), "layout": state.get("layout"), "ch": ch}


class SpotifyError(Exception):
    pass


def busctl_json(args, timeout=2.5):
    proc = subprocess.run(
        ["busctl", "--user", "--json=short", *args],
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if proc.returncode != 0:
        raise SpotifyError(proc.stderr.strip() or "Spotify is not running")
    return json.loads(proc.stdout)


def mpris_props():
    payload = busctl_json(
        ["call", SPOTIFY, MPRIS_PATH, "org.freedesktop.DBus.Properties", "GetAll", "s", MPRIS_PLAYER]
    )
    data = payload.get("data")
    if not isinstance(data, list) or not data or not isinstance(data[0], dict):
        raise SpotifyError("unexpected Spotify metadata")
    return data[0]


def prop(props, name, default=None):
    item = props.get(name)
    if isinstance(item, dict) and "data" in item:
        return item["data"]
    return default


def spotify_state():
    try:
        props = mpris_props()
        meta = prop(props, "Metadata", {})
        if not isinstance(meta, dict):
            meta = {}

        def field(key, default=""):
            item = meta.get(key)
            if isinstance(item, dict) and "data" in item:
                return item["data"]
            return default

        artist = field("xesam:artist", [])
        if isinstance(artist, list):
            artist = " / ".join(str(a) for a in artist if a)
        art_url = str(field("mpris:artUrl", ""))
        length = field("mpris:length", 0)
        position = prop(props, "Position", 0)
        status = str(prop(props, "PlaybackStatus", "Stopped"))
        return {
            "running": True,
            "status": status,
            "playing": status == "Playing",
            "title": str(field("xesam:title", "")),
            "artist": str(artist),
            "album": str(field("xesam:album", "")),
            "track": str(field("mpris:trackid", "")),
            "position": round(int(position or 0) / 1_000_000, 2),
            "length": round(int(length or 0) / 1_000_000, 2),
            "art_key": hashlib.sha1(art_url.encode()).hexdigest()[:12] if art_url else None,
            "can_previous": bool(prop(props, "CanGoPrevious", False)),
            "can_next": bool(prop(props, "CanGoNext", False)),
            "can_playpause": bool(prop(props, "CanPlay", False)),
        }
    except (SpotifyError, subprocess.TimeoutExpired, ValueError, TypeError, OSError):
        return {
            "running": False,
            "status": "Stopped",
            "playing": False,
            "title": "",
            "artist": "",
            "album": "",
            "track": "",
            "position": 0,
            "length": 0,
            "art_key": None,
            "can_previous": False,
            "can_next": False,
            "can_playpause": False,
        }


def spotify_action(action):
    methods = {"previous": "Previous", "playpause": "PlayPause", "next": "Next"}
    method = methods.get(action)
    if not method:
        raise SpotifyError("unsupported action")
    proc = subprocess.run(
        ["busctl", "--user", "call", SPOTIFY, MPRIS_PATH, MPRIS_PLAYER, method],
        capture_output=True,
        text=True,
        timeout=2.5,
    )
    if proc.returncode != 0:
        raise SpotifyError(proc.stderr.strip() or "Spotify is not running")


def spotify_art_url():
    props = mpris_props()
    meta = prop(props, "Metadata", {})
    if not isinstance(meta, dict):
        return ""
    item = meta.get("mpris:artUrl")
    if isinstance(item, dict) and "data" in item:
        return str(item["data"])
    return ""


def fetch_art(url):
    if not url:
        return None
    key = hashlib.sha256(url.encode()).hexdigest()
    with _art_lock:
        hit = _art_cache.get(key)
    if hit:
        return hit

    if url.startswith(("http://", "https://")):
        req = urlrequest.Request(url, headers={"User-Agent": "STINK.MIXER/0.3"})
        with _opener.open(req, timeout=4) as r:
            ctype = r.headers.get_content_type()
            if not ctype.startswith("image/"):
                return None
            body = r.read(4 * 1024 * 1024 + 1)
        if len(body) > 4 * 1024 * 1024:
            return None
    elif url.startswith("file://"):
        path = Path(unquote(url[7:])).resolve()
        home = Path.home().resolve()
        allowed = (home / ".cache", home / ".var" / "app")
        if not any(str(path).startswith(str(base) + "/") for base in allowed):
            return None
        try:
            body = path.read_bytes()
        except OSError:
            return None
        ctype = "image/png" if path.suffix.lower() == ".png" else "image/jpeg"
    else:
        return None

    with _art_lock:
        if len(_art_cache) >= 8:
            _art_cache.pop(next(iter(_art_cache)))
        _art_cache[key] = (body, ctype)
    return body, ctype


def valid_change(obj):
    if not isinstance(obj, dict) or obj.get("cmd") != "set":
        return None
    path = obj.get("path")
    value = obj.get("value")
    if not isinstance(path, str) or not PATH_RE.match(path):
        return None
    if path.endswith("/gain_db"):
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
    elif not isinstance(value, bool):
        return None
    return {"cmd": "set", "path": path, "value": value}


def lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("192.0.2.1", 9))  # route lookup only, no packet sent
        ip = s.getsockname()[0]
        s.close()
        return ip
    except OSError:
        return "0.0.0.0"


def token_hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


def load_paired():
    try:
        data = json.loads(PAIRED_FILE.read_text())
        if isinstance(data, list):
            return [d for d in data if isinstance(d, dict) and isinstance(d.get("hash"), str)]
    except (OSError, ValueError):
        pass
    return []


def save_paired(devices):
    tmp = PAIRED_FILE.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(devices, f, separators=(",", ":"))
    os.replace(tmp, PAIRED_FILE)


def device_cookie(token):
    return f"{DEVICE_COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={DEVICE_AGE}"


def load_key():
    try:
        key = KEY_FILE.read_text().strip()
        if len(key) >= 6:
            return key
    except OSError:
        pass
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    key = "".join(secrets.choice(alphabet) for _ in range(8))
    fd = os.open(KEY_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(key + "\n")
    return key


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "STINK.MIXER/0.1"

    auth_failures = {}
    auth_lock = threading.Lock()
    event_clients = 0
    event_lock = threading.Lock()

    def log_message(self, fmt, *args):
        pass

    # ---- plumbing ----
    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def send_body(self, status, body, ctype, extra=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        if getattr(self, "refresh_device", None):
            self.send_header("Set-Cookie", device_cookie(self.refresh_device))
        if getattr(self, "retire_key", False):
            self.send_header("Set-Cookie", "stink_key=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0")
        for k, v in (extra or {}).items():
            if isinstance(v, (list, tuple)):
                for one in v:
                    self.send_header(k, one)
            else:
                self.send_header(k, v)
        self.end_headers()
        self.close_connection = True
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def send_json(self, status, obj, extra=None):
        self.send_body(
            status,
            json.dumps(obj, separators=(",", ":")).encode(),
            "application/json",
            extra,
        )

    def read_body(self, limit=65536):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return None
        if length <= 0 or length > limit:
            return None
        return self.rfile.read(length)

    def peer_allowed(self):
        try:
            ip = ipaddress.ip_address(self.client_address[0])
        except ValueError:
            return False
        return any(ip in net for net in ALLOWED_NETS)

    def cookie_value(self, name):
        raw = self.headers.get("Cookie")
        if not raw:
            return None
        jar = cookies.SimpleCookie()
        try:
            jar.load(raw)
            return jar[name].value
        except (KeyError, cookies.CookieError):
            return None

    def paired_token(self):
        token = self.cookie_value(DEVICE_COOKIE)
        if not token:
            return None
        digest = token_hash(token)
        with self.server.paired_lock:
            paired = list(self.server.paired)
        for device in paired:
            if hmac.compare_digest(digest, device.get("hash", "")):
                return token
        return None

    def issue_device(self):
        token = secrets.token_urlsafe(32)
        device = {
            "hash": token_hash(token),
            "created": int(time.time()),
            "ip": self.client_address[0],
            "ua": (self.headers.get("User-Agent") or "")[:160],
        }
        with self.server.paired_lock:
            devices = [d for d in self.server.paired if d.get("hash")]
            devices.append(device)
            devices = devices[-8:]
            self.server.paired = devices
            save_paired(devices)
        return token

    def authorized(self):
        key = (self.headers.get("X-STINK-MIXER-Key") or "").strip().upper()
        if key and hmac.compare_digest(key, self.server.access_key):
            return True
        token = self.paired_token()
        if token:
            self.refresh_device = token
            return True
        # Migrate the Phase 01 cookie that carried the access key itself.
        old = (self.cookie_value("stink_key") or "").strip().upper()
        if old and hmac.compare_digest(old, self.server.access_key):
            self.refresh_device = self.issue_device()
            self.retire_key = True
            return True
        return False

    def require_auth(self):
        if self.authorized():
            return True
        self.send_json(401, {"error": "pairing or access key required"})
        return False

    def origin_ok(self):
        # Same-origin only: a custom header is required for POST anyway.
        origin = self.headers.get("Origin")
        if not origin:
            return True
        return origin == f"http://{self.headers.get('Host', '')}"

    def rate_limited(self):
        ip = self.client_address[0]
        now = time.monotonic()
        with self.auth_lock:
            tries = [t for t in self.auth_failures.get(ip, []) if now - t < 300]
            self.auth_failures[ip] = tries
            if len(tries) >= 10:
                return True
            return False

    def note_failure(self):
        ip = self.client_address[0]
        with self.auth_lock:
            self.auth_failures.setdefault(ip, []).append(time.monotonic())

    # ---- HTTP ----
    def do_GET(self):
        if not self.peer_allowed():
            self.send_body(403, b"local network only\n", "text/plain")
            return
        path = self.path.split("?", 1)[0]
        if path in STATIC:
            name, ctype = STATIC[path]
            try:
                body = (WEB / name).read_bytes()
            except OSError:
                self.send_body(404, b"not found\n", "text/plain")
                return
            extra = {}
            if ctype.startswith("text/html"):
                extra["Content-Security-Policy"] = (
                    "default-src 'self'; img-src 'self' data:; "
                    "style-src 'self'; script-src 'self'; connect-src 'self'; "
                    "font-src 'self'; manifest-src 'self'; base-uri 'none'; "
                    "frame-ancestors 'none'"
                )
            self.send_body(200, body, ctype, extra)
            return
        if path == "/api/events":
            if not self.require_auth():
                return
            self.proxy_events()
            return
        if path == "/api/spotify":
            if not self.require_auth():
                return
            self.send_json(200, spotify_state())
            return
        if path == "/api/spotify/art":
            if not self.require_auth():
                return
            try:
                url = spotify_art_url()
            except (SpotifyError, subprocess.TimeoutExpired, ValueError, TypeError, OSError):
                self.send_body(404, b"no artwork\n", "text/plain")
                return
            key = hashlib.sha1(url.encode()).hexdigest()[:12] if url else ""
            want = parse_qs(urlsplit(self.path).query).get("v", [""])[0]
            if not key or (want and want != key):
                self.send_body(404, b"no artwork\n", "text/plain")
                return
            try:
                art = fetch_art(url)
            except (urlerror.URLError, urlerror.HTTPError, TimeoutError, OSError, ValueError):
                art = None
            if not art:
                self.send_body(404, b"no artwork\n", "text/plain")
                return
            body, ctype = art
            self.send_body(200, body, ctype)
            return
        if path in ("/api/soundboard/art", "/api/soundboard/artwork"):
            if not self.require_auth():
                return
            key = parse_qs(urlsplit(self.path).query).get("v", [""])[0]
            art = soundboard_art(key)
            if not art:
                self.send_body(404, b"no artwork\n", "text/plain")
                return
            body, ctype = art
            self.send_body(200, body, ctype)
            return
        if path in ("/api/v1/state", "/api/state"):
            if not self.require_auth():
                return
            status, body, ctype = mixer_request("GET", "/api/v1/state")
            if status != 200:
                self.send_body(status, body, ctype)
                return
            try:
                state = json.loads(body)
            except ValueError:
                self.send_json(502, {"error": "invalid state from mixer"})
                return
            self.send_json(200, slim_state(state))
            return
        if path == "/api/ping":
            if not self.require_auth():
                return
            port = mixer_port()
            if not port:
                self.send_body(502, b"mixer offline\n", "text/plain")
                return
            self.send_body(200, b"stink-mixer\n", "text/plain")
            return
        self.send_body(404, b"not found\n", "text/plain")

    def do_POST(self):
        if not self.peer_allowed():
            self.send_body(403, b"local network only\n", "text/plain")
            return
        path = self.path.split("?", 1)[0]
        if path == "/api/auth":
            if not self.origin_ok() or self.headers.get("X-STINK-MIXER") != "1":
                self.send_json(403, {"error": "same-origin request required"})
                return
            self.auth()
            return
        if not self.origin_ok() or self.headers.get("X-STINK-MIXER") != "1":
            self.send_json(403, {"error": "same-origin request required"})
            return
        if not self.require_auth():
            return
        if path == "/api/soundboard":
            body = self.read_body(4096)
            if body is None:
                self.send_json(411, {"error": "content length required"})
                return
            try:
                req = json.loads(body)
            except ValueError:
                self.send_json(400, {"error": "invalid json"})
                return
            op = str(req.get("op", "")) if isinstance(req, dict) else ""
            if op == "panel":
                status, answer, ctype = soundboard_request({"op": "panel", "bank": "0"})
                if status != 200:
                    self.send_body(status, answer, ctype)
                    return
                try:
                    panel = slim_soundboard_panel(json.loads(answer))
                except (ValueError, TypeError, KeyError):
                    self.send_json(502, {"error": "invalid soundboard panel"})
                    return
                self.send_json(200, panel)
                return
            if op == "pad":
                number = req.get("number")
                revision = req.get("revision")
                if isinstance(number, bool) or not isinstance(number, int) or not (1 <= number <= 12):
                    self.send_json(403, {"error": "unsupported soundboard operation"})
                    return
                if not isinstance(revision, str) or not re.fullmatch(r"[0-9a-fA-F]{16}", revision):
                    self.send_json(400, {"error": "bad board revision"})
                    return
                status, answer, ctype = soundboard_request(
                    {"op": "pad", "number": str(number), "revision": revision.lower()}
                )
                self.send_body(status, answer, ctype)
                return
            if op == "stop":
                status, answer, ctype = soundboard_request({"op": "stop"})
                self.send_body(status, answer, ctype)
                return
            self.send_json(403, {"error": "unsupported soundboard operation"})
            return
        if path == "/api/spotify":
            body = self.read_body(1024)
            if body is None:
                self.send_json(411, {"error": "content length required"})
                return
            try:
                action = str(json.loads(body).get("action", ""))
            except (ValueError, AttributeError):
                self.send_json(400, {"error": "invalid json"})
                return
            if action not in ("previous", "playpause", "next"):
                self.send_json(403, {"error": "unsupported Spotify action"})
                return
            try:
                spotify_action(action)
            except (SpotifyError, subprocess.TimeoutExpired, ValueError, TypeError, OSError) as e:
                self.send_json(409, {"error": str(e) or "Spotify is not running"})
                return
            self.send_json(200, {"ok": True, "action": action})
            return
        if path != "/api/v1/command":
            self.send_body(404, b"not found\n", "text/plain")
            return
        body = self.read_body()
        if body is None:
            self.send_json(411, {"error": "content length required"})
            return
        try:
            payload = json.loads(body)
        except ValueError:
            self.send_json(400, {"error": "invalid json"})
            return
        items = payload if isinstance(payload, list) else [payload]
        if not items or len(items) > 8:
            self.send_json(400, {"error": "1 to 8 commands"})
            return
        changes = []
        for item in items:
            change = valid_change(item)
            if change is None:
                self.send_json(403, {"error": "unsupported control"})
                return
            changes.append(change)
        status, answer, ctype = mixer_request(
            "POST",
            "/api/v1/command",
            json.dumps(changes if isinstance(payload, list) else changes[0]).encode(),
        )
        self.send_body(status, answer, ctype)

    def do_OPTIONS(self):
        self.send_body(405, b"method not allowed\n", "text/plain")

    # ---- auth ----
    def auth(self):
        if self.rate_limited():
            self.send_json(429, {"error": "too many attempts, wait 5 minutes"})
            return
        body = self.read_body(4096)
        if body is None:
            self.send_json(411, {"error": "content length required"})
            return
        try:
            key = str(json.loads(body).get("key", "")).strip()
        except (ValueError, AttributeError):
            self.send_json(400, {"error": "invalid json"})
            return
        key = key.replace("-", "").replace(" ", "").upper()
        if not hmac.compare_digest(key, self.server.access_key):
            self.note_failure()
            self.send_json(401, {"error": "wrong key"})
            return

        token = self.issue_device()
        self.refresh_device = None
        self.retire_key = False
        # Retire any old cookie that carried the access key itself.
        retire = "stink_key=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0"
        self.send_json(200, {"ok": True, "paired": True},
                       {"Set-Cookie": [device_cookie(token), retire]})

    # ---- live state ----
    def proxy_events(self):
        with self.event_lock:
            if self.event_clients >= 4:
                self.send_json(503, {"error": "too many controllers"})
                return
            Handler.event_clients += 1
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.send_header("X-Accel-Buffering", "no")
        if getattr(self, "refresh_device", None):
            self.send_header("Set-Cookie", device_cookie(self.refresh_device))
        if getattr(self, "retire_key", False):
            self.send_header("Set-Cookie", "stink_key=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0")
        self.end_headers()
        self.close_connection = True
        last = None
        last_send = 0.0
        last_ping = time.monotonic()
        try:
            port = mixer_port()
            if not port:
                self.wfile.write(b"event: offline\ndata: {}\n\n")
                self.wfile.flush()
                return
            req = urlrequest.Request(f"http://127.0.0.1:{port}/api/events")
            with _opener.open(req, timeout=75) as upstream:
                while True:
                    line = upstream.readline()
                    if not line:
                        break
                    if line.startswith(b"data: "):
                        try:
                            state = json.loads(line[6:])
                        except ValueError:
                            continue
                        payload = json.dumps(
                            slim_state(state), separators=(",", ":")
                        ).encode()
                        now = time.monotonic()
                        if payload != last and now - last_send >= 0.1:
                            self.wfile.write(b"event: state\ndata: " + payload + b"\n\n")
                            self.wfile.flush()
                            last = payload
                            last_send = now
                    now = time.monotonic()
                    if now - last_ping >= 15:
                        self.wfile.write(b"event: ping\ndata: 1\n\n")
                        self.wfile.flush()
                        last_ping = now
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception:
            try:
                self.wfile.write(b"event: offline\ndata: {}\n\n")
                self.wfile.flush()
            except Exception:
                pass
        finally:
            with self.event_lock:
                Handler.event_clients -= 1


def main():
    parser = argparse.ArgumentParser(description="STINK.MIXER remote for BananaSplit")
    parser.add_argument("--port", type=int, default=int(os.environ.get("STINK_MIXER_PORT", DEFAULT_PORT)))
    parser.add_argument("--host", default=os.environ.get("STINK_MIXER_HOST", ""))
    parser.add_argument("--key", default=os.environ.get("STINK_MIXER_KEY", ""))
    args = parser.parse_args()

    host = args.host or lan_ip()
    key = (args.key or load_key()).strip().upper()
    port = mixer_port()
    httpd = ThreadingHTTPServer((host, args.port), Handler)
    httpd.daemon_threads = True
    httpd.access_key = key
    httpd.paired = load_paired()
    httpd.paired_lock = threading.Lock()
    try:
        os.chmod(PAIRED_FILE, 0o600)
    except OSError:
        pass

    shown = host
    if host in ("0.0.0.0", "::"):
        shown = lan_ip()
    mdns = socket.gethostname().split(".")[0] + ".local"
    if not mixer_port():
        print("warning: BananaSplit is not running; the UI will retry.")
    print(f"STINK.MIXER listening on http://{shown}:{args.port}/")
    print(f"Pair on the phone: http://{mdns}:{args.port}/#k={key}")
    print(f"IP fallback: http://{shown}:{args.port}/#k={key}")
    print(f"After pairing: http://{mdns}:{args.port}/")
    print(f"Access key: {key[:4]}-{key[4:]}")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
