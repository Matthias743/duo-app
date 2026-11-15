"""Tests automatiques du relais Duo.

Lancement :  python -m unittest discover -s tests

Chaque test demarre un relais sur un port libre, avec un dossier de donnees
jetable : rien ne touche aux vraies donnees de test.
"""

import importlib
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))

ROOM = "salle-de-test-000001"
AUTH = "G" * 43
ALICE = "A" * 87
BOB = "B" * 87
CAROL = "C" * 87


class RelayTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="duo-test-")
        os.environ["DUO_DATA"] = self.tmp
        sys.modules.pop("relay", None)
        self.relay = importlib.import_module("relay")
        self.relay.BLOBS.mkdir(parents=True, exist_ok=True)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), self.relay.Handler)
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        os.environ.pop("DUO_DATA", None)
        shutil.rmtree(self.tmp, ignore_errors=True)

    # ---------- aides ----------

    def call(self, method, path, body=None, auth=AUTH, raw=False):
        headers = {}
        data = None
        if raw:
            data = body
            headers["Content-Type"] = "application/octet-stream"
        elif body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        if auth:
            headers["Authorization"] = f"Bearer {auth}"
        req = urllib.request.Request(self.base + path, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req) as res:
                payload = res.read()
                status = res.status
        except urllib.error.HTTPError as err:
            payload = err.read()
            status = err.code
        try:
            return status, json.loads(payload)
        except ValueError:
            return status, payload

    def join(self, pub, auth=AUTH, room=ROOM):
        return self.call("POST", f"/api/rooms/{room}/join", {"pub": pub, "auth": auth}, auth=None)

    def post(self, sender, msg_id, **extra):
        body = {"id": msg_id, "from": sender, "iv": "iv", "ct": "ct", **extra}
        return self.call("POST", f"/api/rooms/{ROOM}/messages", body)

    def poll(self, after=0, auth=AUTH):
        return self.call("GET", f"/api/rooms/{ROOM}/messages?after={after}", auth=auth)

    def pair(self):
        self.assertEqual(self.join(ALICE)[0], 200)
        self.assertEqual(self.join(BOB)[0], 200)

    # ---------- espace et mot de passe ----------

    def test_two_members_then_full(self):
        self.pair()
        status, body = self.join(CAROL)
        self.assertEqual((status, body["error"]), (403, "room_full"))

    def test_rejoin_same_key_is_allowed(self):
        self.pair()
        self.assertEqual(self.join(ALICE)[0], 200)

    def test_wrong_password_is_refused_then_locked_out(self):
        self.join(ALICE)
        for _ in range(self.relay.MAX_FAILS):
            status, body = self.join(BOB, auth="X" * 43)
            self.assertEqual((status, body["error"]), (403, "bad_password"))
        status, body = self.join(BOB)
        self.assertEqual((status, body["error"]), (429, "too_many_attempts"))

    def test_password_is_stored_as_hash_only(self):
        self.join(ALICE)
        stored = (Path(self.tmp) / "rooms.json").read_text("utf-8")
        self.assertNotIn(AUTH, stored)

    def test_reading_needs_the_password_proof(self):
        self.pair()
        self.post(ALICE, "message-0000000001")
        self.assertEqual(self.poll(auth=None)[0], 403)
        self.assertEqual(self.poll(auth="X" * 43)[0], 403)
        self.assertEqual(self.poll()[0], 200)

    # ---------- messages ----------

    def test_post_and_poll(self):
        self.pair()
        self.assertEqual(self.post(ALICE, "message-0000000001")[0], 200)
        self.assertEqual(self.post(BOB, "message-0000000002")[0], 200)
        _, body = self.poll()
        self.assertEqual([m["id"] for m in body["messages"]], ["message-0000000001", "message-0000000002"])
        self.assertEqual(body["seq"], 2)
        _, later = self.poll(after=1)
        self.assertEqual([m["seq"] for m in later["messages"]], [2])

    def test_only_members_can_post(self):
        self.pair()
        self.assertEqual(self.post(CAROL, "message-0000000001")[0], 403)

    def test_replayed_post_is_not_duplicated(self):
        self.pair()
        first = self.post(ALICE, "message-0000000001")[1]
        second = self.post(ALICE, "message-0000000001")[1]
        self.assertEqual(first["seq"], second["seq"])
        _, body = self.poll()
        self.assertEqual(len(body["messages"]), 1)
        self.assertEqual(body["counts"][ALICE], 1)

    def test_score_counts_per_sender_and_skips_silent(self):
        self.pair()
        self.post(ALICE, "message-0000000001")
        self.post(ALICE, "message-0000000002")
        self.post(BOB, "message-0000000003")
        self.post(BOB, "message-0000000004", silent=True)
        _, body = self.poll()
        self.assertEqual(body["counts"], {ALICE: 2, BOB: 1})
        self.assertGreater(body["created"], 0)

    def test_ephemeral_message_expires_but_score_stays(self):
        self.pair()
        self.post(ALICE, "message-0000000001", ttl=1)
        self.assertEqual(len(self.poll()[1]["messages"]), 1)
        time.sleep(1.3)
        _, body = self.poll()
        self.assertEqual(body["messages"], [])
        self.assertEqual(body["counts"][ALICE], 1)

    # ---------- suppression ----------

    def test_author_can_delete_message_and_its_file(self):
        self.pair()
        _, up = self.call("POST", f"/api/rooms/{ROOM}/blobs", b"octets chiffres", raw=True)
        self.post(ALICE, "message-0000000001")
        status, body = self.call(
            "POST",
            f"/api/rooms/{ROOM}/delete",
            {"from": ALICE, "id": "message-0000000001", "blob": up["id"]},
        )
        self.assertEqual((status, body["removed"]), (200, True))
        self.assertEqual(self.poll()[1]["messages"], [])
        self.assertEqual(self.call("GET", f"/api/rooms/{ROOM}/blobs/{up['id']}")[0], 404)

    def test_cannot_delete_someone_elses_message(self):
        self.pair()
        self.post(ALICE, "message-0000000001")
        _, body = self.call(
            "POST", f"/api/rooms/{ROOM}/delete", {"from": BOB, "id": "message-0000000001"}
        )
        self.assertFalse(body["removed"])
        self.assertEqual(len(self.poll()[1]["messages"]), 1)

    # ---------- changement d'appareil ----------

    def test_reset_frees_the_seat_and_bans_the_old_device(self):
        self.pair()
        status, body = self.call("POST", f"/api/rooms/{ROOM}/reset", {"from": ALICE})
        self.assertEqual((status, body["members"]), (200, [ALICE]))
        status, body = self.join(BOB)
        self.assertEqual((status, body["error"]), (403, "removed"))
        self.assertEqual(self.join(CAROL)[0], 200)
        self.assertEqual(self.poll()[1]["members"], [ALICE, CAROL])

    def test_outsider_cannot_reset(self):
        self.pair()
        self.assertEqual(self.call("POST", f"/api/rooms/{ROOM}/reset", {"from": CAROL})[0], 403)

    # ---------- etat et fichiers ----------

    def test_state_is_overwritten_not_accumulated(self):
        self.pair()
        for value in ("un", "deux"):
            self.call("POST", f"/api/rooms/{ROOM}/state", {"from": ALICE, "iv": "iv", "ct": value})
        _, body = self.poll()
        self.assertEqual(body["states"][ALICE]["ct"], "deux")

    def test_blob_roundtrip_needs_the_password_proof(self):
        self.pair()
        _, up = self.call("POST", f"/api/rooms/{ROOM}/blobs", b"octets chiffres", raw=True)
        self.assertEqual(self.call("GET", f"/api/rooms/{ROOM}/blobs/{up['id']}", auth=None)[0], 403)
        status, body = self.call("GET", f"/api/rooms/{ROOM}/blobs/{up['id']}")
        self.assertEqual((status, body), (200, b"octets chiffres"))

    def test_static_files_cannot_escape_the_app_folder(self):
        self.assertEqual(self.call("GET", "/..%2f..%2fserver/relay.py", auth=None)[0], 404)
        self.assertEqual(self.call("GET", "/index.html", auth=None)[0], 200)


if __name__ == "__main__":
    unittest.main()
