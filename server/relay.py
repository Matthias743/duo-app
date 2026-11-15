"""Relais local de test pour Duo.

Il sert l'app (dossier app/) et relaie des messages deja chiffres.
Il ne voit jamais de texte en clair ni de cle : seulement des identifiants,
des cles publiques et du contenu chiffre.

Lancement :  python server/relay.py
Tests     :  python -m unittest discover -s tests
"""

import hashlib
import hmac
import json
import os
import re
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent.parent
APP = ROOT / "app"
# DUO_DATA permet aux tests d'utiliser un dossier jetable.
DATA = Path(os.environ.get("DUO_DATA") or ROOT / "data")
BLOBS = DATA / "blobs"
STATE = DATA / "rooms.json"
PORT = int(os.environ.get("PORT", "8787"))

MAX_JSON = 256 * 1024
MAX_BLOB = 100 * 1024 * 1024
MAX_TTL = 7 * 24 * 3600
ID_RE = re.compile(r"^[A-Za-z0-9_-]{16,128}$")
KEY_RE = re.compile(r"^[A-Za-z0-9_-]{40,200}$")
AUTH_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")

# Apres MAX_FAILS mauvais mots de passe sur un espace, on bloque les
# tentatives pendant LOCKOUT secondes.
MAX_FAILS = 5
LOCKOUT = 60
fails = {}  # room_id -> [nombre d'echecs, bloque jusqu'a (time.time)]

TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}

CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self'; "
    "img-src 'self' blob:; media-src 'self' blob:; "
    "connect-src 'self' https://*.supabase.co; "
    "manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
)

lock = threading.Lock()


def now_ms():
    return int(time.time() * 1000)


def load():
    if STATE.exists():
        try:
            return json.loads(STATE.read_text("utf-8"))
        except (OSError, ValueError):
            return {}
    return {}


rooms = load()


def save():
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(rooms), "utf-8")
    tmp.replace(STATE)


def drop_blob(room_id, room, blob_id):
    (BLOBS / f"{room_id}_{blob_id}").unlink(missing_ok=True)
    room["blobs"].pop(blob_id, None)


def purge(room_id, room):
    """Supprime les messages et fichiers ephemeres arrives a expiration."""
    now = now_ms()
    changed = False
    keep = [m for m in room["messages"] if not m.get("exp") or m["exp"] > now]
    if len(keep) != len(room["messages"]):
        room["messages"] = keep
        changed = True
    for blob_id, exp in list(room["blobs"].items()):
        if exp and exp <= now:
            drop_blob(room_id, room, blob_id)
            changed = True
    if changed:
        save()


def auth_hash(token):
    """Le relais ne garde qu'une empreinte de la preuve du mot de passe."""
    return hashlib.sha256(token.encode("ascii")).hexdigest()


def auth_matches(room, token):
    return (
        isinstance(token, str)
        and bool(AUTH_RE.match(token))
        and hmac.compare_digest(auth_hash(token), room.get("auth", ""))
    )


def room_counts(room):
    """Nombre d'envois par personne, depuis la creation de l'espace.

    Le compteur ne redescend jamais, meme quand un message ephemere expire.
    Un espace cree avant ce compteur part de ce qui est encore stocke.
    """
    if "counts" not in room:
        counts = {}
        for msg in room["messages"]:
            counts[msg["from"]] = counts.get(msg["from"], 0) + 1
        room["counts"] = counts
    return room["counts"]


def room_created(room):
    if not room.get("created") and room["messages"]:
        room["created"] = room["messages"][0]["ts"]
    return room.get("created", 0)


def parse_ttl(value):
    try:
        ttl = int(value)
    except (TypeError, ValueError):
        return 0
    return ttl if 0 < ttl <= MAX_TTL else 0


class Handler(BaseHTTPRequestHandler):
    server_version = "DuoRelay"

    def log_message(self, fmt, *args):
        pass

    # ---------- reponses ----------

    def _send(self, code, body=b"", ctype="application/json; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", CSP)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _json(self, code, obj):
        self._send(code, json.dumps(obj).encode("utf-8"))

    def _body(self, limit):
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return None
        if length < 0 or length > limit:
            return None
        return self.rfile.read(length)

    def _read_json(self):
        raw = self._body(MAX_JSON)
        if raw is None:
            return None
        try:
            data = json.loads(raw)
        except ValueError:
            return None
        return data if isinstance(data, dict) else None

    def _authorized(self, room):
        header = self.headers.get("Authorization", "")
        token = header[7:] if header.startswith("Bearer ") else ""
        return auth_matches(room, token)

    def _member(self, room_id, sender):
        """Renvoie l'espace si la requete est autorisee et vient d'un membre."""
        room = rooms.get(room_id)
        if not room or not self._authorized(room) or sender not in room["members"]:
            return None
        return room

    def _route(self):
        url = urlparse(self.path)
        parts = [p for p in url.path.split("/") if p]
        query = parse_qs(url.query)
        if len(parts) >= 4 and parts[0] == "api" and parts[1] == "rooms":
            if not ID_RE.match(parts[2]):
                return url, None, None, None, query
            return url, parts[2], parts[3], parts[4:], query
        return url, None, None, None, query

    # ---------- GET ----------

    def do_GET(self):
        url, room_id, action, rest, query = self._route()
        if url.path.startswith("/api/"):
            if not room_id:
                return self._json(404, {"error": "not_found"})
            if action == "messages":
                return self._get_messages(room_id, query)
            if action == "blobs" and len(rest) == 1 and ID_RE.match(rest[0]):
                return self._get_blob(room_id, rest[0])
            return self._json(404, {"error": "not_found"})
        return self._static(url.path)

    def _get_messages(self, room_id, query):
        try:
            after = int(query.get("after", ["0"])[0])
        except ValueError:
            after = 0
        with lock:
            room = rooms.get(room_id)
            if not room:
                return self._json(200, {"members": [], "messages": [], "seq": 0})
            if not self._authorized(room):
                return self._json(403, {"error": "forbidden"})
            purge(room_id, room)
            msgs = [m for m in room["messages"] if m["seq"] > after]
            return self._json(
                200,
                {
                    "members": room["members"],
                    "messages": msgs,
                    "seq": room["seq"],
                    "states": room.get("states", {}),
                    "counts": room_counts(room),
                    "created": room_created(room),
                    "now": now_ms(),
                },
            )

    def _get_blob(self, room_id, blob_id):
        with lock:
            room = rooms.get(room_id)
            if not room:
                return self._json(404, {"error": "not_found"})
            if not self._authorized(room):
                return self._json(403, {"error": "forbidden"})
            purge(room_id, room)
            known = blob_id in room["blobs"]
        path = BLOBS / f"{room_id}_{blob_id}"
        if not known or not path.is_file():
            return self._json(404, {"error": "not_found"})
        self._send(200, path.read_bytes(), "application/octet-stream")

    def _static(self, url_path):
        rel = url_path.lstrip("/") or "index.html"
        target = (APP / rel).resolve()
        if APP not in target.parents or not target.is_file():
            return self._send(404, b"Not found", "text/plain; charset=utf-8")
        ctype = TYPES.get(target.suffix.lower(), "application/octet-stream")
        self._send(200, target.read_bytes(), ctype)

    # ---------- POST ----------

    def do_POST(self):
        _, room_id, action, rest, query = self._route()
        if not room_id or rest:
            return self._json(404, {"error": "not_found"})
        if action == "join":
            return self._join(room_id)
        if action == "messages":
            return self._post_message(room_id)
        if action == "blobs":
            return self._post_blob(room_id, query)
        if action == "state":
            return self._post_state(room_id)
        if action == "delete":
            return self._delete_message(room_id)
        if action == "reset":
            return self._reset_peer(room_id)
        return self._json(404, {"error": "not_found"})

    def _join(self, room_id):
        data = self._read_json()
        pub = data.get("pub") if data else None
        auth = data.get("auth") if data else None
        if not isinstance(pub, str) or not KEY_RE.match(pub):
            return self._json(400, {"error": "bad_request"})
        if not isinstance(auth, str) or not AUTH_RE.match(auth):
            return self._json(400, {"error": "bad_request"})
        with lock:
            state = fails.get(room_id)
            if state and state[1] > time.time():
                return self._json(429, {"error": "too_many_attempts"})
            room = rooms.get(room_id)
            if room is None:
                # La premiere personne fixe le mot de passe de l'espace.
                room = rooms[room_id] = {
                    "auth": auth_hash(auth),
                    "created": now_ms(),
                    "counts": {},
                    "members": [],
                    "banned": [],
                    "seq": 0,
                    "messages": [],
                    "blobs": {},
                }
            elif not auth_matches(room, auth):
                count = (state[0] if state else 0) + 1
                if count >= MAX_FAILS:
                    fails[room_id] = [0, time.time() + LOCKOUT]
                else:
                    fails[room_id] = [count, 0]
                return self._json(403, {"error": "bad_password"})
            else:
                fails.pop(room_id, None)
            if pub in room.get("banned", []):
                # Appareil retire de l'espace (telephone perdu ou remplace).
                return self._json(403, {"error": "removed"})
            if pub not in room["members"]:
                # Un espace est verrouille sur deux cles, jamais plus.
                if len(room["members"]) >= 2:
                    return self._json(403, {"error": "room_full"})
                room["members"].append(pub)
                save()
            return self._json(200, {"members": room["members"]})

    def _post_message(self, room_id):
        data = self._read_json()
        if not data:
            return self._json(400, {"error": "bad_request"})
        msg_id, sender, iv, ct = (data.get(k) for k in ("id", "from", "iv", "ct"))
        if not (
            isinstance(msg_id, str)
            and ID_RE.match(msg_id)
            and isinstance(sender, str)
            and isinstance(iv, str)
            and isinstance(ct, str)
        ):
            return self._json(400, {"error": "bad_request"})
        ttl = parse_ttl(data.get("ttl"))
        with lock:
            room = self._member(room_id, sender)
            if not room:
                return self._json(403, {"error": "forbidden"})
            # Un meme envoi rejoue (reseau coupe pendant la reponse) ne cree
            # pas de doublon et ne compte pas deux fois.
            for known in room["messages"]:
                if known["id"] == msg_id and known["from"] == sender:
                    return self._json(
                        200, {"seq": known["seq"], "ts": known["ts"], "exp": known["exp"]}
                    )
            counts = room_counts(room)
            room["seq"] += 1
            ts = now_ms()
            msg = {
                "seq": room["seq"],
                "id": msg_id,
                "from": sender,
                "iv": iv,
                "ct": ct,
                "ts": ts,
                "exp": ts + ttl * 1000 if ttl else 0,
            }
            room["messages"].append(msg)
            # Les envois techniques (suppression, changement d'appareil) ne
            # font pas monter le score.
            if data.get("silent") is not True:
                counts[sender] = counts.get(sender, 0) + 1
            save()
            return self._json(200, {"seq": msg["seq"], "ts": ts, "exp": msg["exp"]})

    def _delete_message(self, room_id):
        """Efface du relais un message (et son fichier) : seul son auteur le peut."""
        data = self._read_json()
        if not data:
            return self._json(400, {"error": "bad_request"})
        sender, msg_id, blob_id = (data.get(k) for k in ("from", "id", "blob"))
        if not isinstance(sender, str) or not isinstance(msg_id, str):
            return self._json(400, {"error": "bad_request"})
        with lock:
            room = self._member(room_id, sender)
            if not room:
                return self._json(403, {"error": "forbidden"})
            keep = [
                m for m in room["messages"] if not (m["id"] == msg_id and m["from"] == sender)
            ]
            removed = len(keep) != len(room["messages"])
            if removed:
                room["messages"] = keep
                if isinstance(blob_id, str) and blob_id in room["blobs"]:
                    drop_blob(room_id, room, blob_id)
                save()
            return self._json(200, {"removed": removed})

    def _reset_peer(self, room_id):
        """Libere la place de l'autre personne (telephone perdu ou remplace).

        Son ancien appareil est banni de l'espace : meme avec le mot de passe
        commun, il ne peut pas reprendre la place.
        """
        data = self._read_json()
        sender = data.get("from") if data else None
        if not isinstance(sender, str):
            return self._json(400, {"error": "bad_request"})
        with lock:
            room = self._member(room_id, sender)
            if not room:
                return self._json(403, {"error": "forbidden"})
            others = [m for m in room["members"] if m != sender]
            room["members"] = [sender]
            banned = room.setdefault("banned", [])
            for pub in others:
                if pub not in banned:
                    banned.append(pub)
                room.get("states", {}).pop(pub, None)
            save()
            return self._json(200, {"members": room["members"]})

    def _post_state(self, room_id):
        """Petit etat chiffre par personne (en train d'ecrire, dernier message lu).

        Chaque envoi remplace le precedent : rien ne s'accumule.
        """
        data = self._read_json()
        if not data:
            return self._json(400, {"error": "bad_request"})
        sender, iv, ct = (data.get(k) for k in ("from", "iv", "ct"))
        if not (isinstance(sender, str) and isinstance(iv, str) and isinstance(ct, str)):
            return self._json(400, {"error": "bad_request"})
        if len(iv) > 64 or len(ct) > 4096:
            return self._json(413, {"error": "too_large"})
        with lock:
            room = self._member(room_id, sender)
            if not room:
                return self._json(403, {"error": "forbidden"})
            room.setdefault("states", {})[sender] = {"iv": iv, "ct": ct, "ts": now_ms()}
            return self._json(200, {"ok": True})

    def _post_blob(self, room_id, query):
        with lock:
            room = rooms.get(room_id)
            if not room or not room["members"] or not self._authorized(room):
                return self._json(403, {"error": "forbidden"})
        raw = self._body(MAX_BLOB)
        if raw is None:
            return self._json(413, {"error": "too_large"})
        ttl = parse_ttl(query.get("ttl", ["0"])[0])
        blob_id = secrets.token_urlsafe(18)
        (BLOBS / f"{room_id}_{blob_id}").write_bytes(raw)
        with lock:
            rooms[room_id]["blobs"][blob_id] = now_ms() + ttl * 1000 if ttl else 0
            save()
        self._json(200, {"id": blob_id})


def main():
    BLOBS.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"Duo : http://localhost:{PORT}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
