"""Tests du relais en ligne (Supabase).

Lancement :  DUO_LIVE_TESTS=1 python -m unittest tests.test_supabase -v

Ces tests appellent le vrai projet Supabase dont l'adresse et la clé publique
sont dans app/config.js. Ils n'envoient que des données factices, dans des
espaces de test jetables (identifiant « test-… »). Ils sont ignorés sauf si
DUO_LIVE_TESTS=1 est défini : lancer tous les tests d'un coup ne touche
jamais au relais en ligne.

Ils ont besoin que le relais accepte plusieurs espaces : ils se lancent
pendant une phase de test ouverte à la main (voir la fin de
supabase/schema.sql), AVANT supabase/lock.sql.
"""

import json
import os
import re
import secrets
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

CONFIG = (Path(__file__).resolve().parent.parent / "app" / "config.js").read_text("utf-8")


def setting(name):
    match = re.search(rf"export const {name} = '([^']*)'", CONFIG)
    return match.group(1) if match else ""


URL = setting("SUPABASE_URL")
KEY = setting("SUPABASE_KEY")
AUTH = "G" * 43
ALICE = "A" * 87
BOB = "B" * 87
CAROL = "C" * 87


def http(method, url, body=None, raw=False, headers=None):
    head = {"apikey": KEY, "Authorization": f"Bearer {KEY}", **(headers or {})}
    data = None
    if raw:
        data = body
        head["Content-Type"] = "application/octet-stream"
    elif body is not None:
        data = json.dumps(body).encode()
        head["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=head, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            return res.status, res.read()
    except urllib.error.HTTPError as err:
        return err.code, err.read()


def rpc(name, **args):
    status, payload = http("POST", f"{URL}/rest/v1/rpc/{name}", args)
    try:
        return status, json.loads(payload)
    except ValueError:
        return status, payload


LIVE = os.environ.get("DUO_LIVE_TESTS") == "1"


@unittest.skipUnless(KEY and LIVE, "relais en ligne : lancer avec DUO_LIVE_TESTS=1")
class SupabaseRelayTest(unittest.TestCase):
    def setUp(self):
        self.room = "test-" + secrets.token_urlsafe(18)

    # ---------- aides ----------

    def join(self, pub, auth=AUTH):
        return rpc("duo_join", p_room=self.room, p_pub=pub, p_auth=auth)[1]

    def post(self, sender, msg_id, auth=AUTH, **extra):
        msg = {"id": msg_id, "from": sender, "iv": "iv", "ct": "ct", **extra}
        return rpc("duo_post", p_room=self.room, p_auth=auth, p_msg=msg)[1]

    def poll(self, after=0, auth=AUTH):
        return rpc("duo_poll", p_room=self.room, p_auth=auth, p_after=after)[1]

    def pair(self):
        self.assertEqual(self.join(ALICE)["members"], [ALICE])
        self.assertEqual(self.join(BOB)["members"], [ALICE, BOB])

    # ---------- accès direct interdit ----------

    def test_ping(self):
        status, body = rpc("duo_ping")
        self.assertEqual(status, 200)
        self.assertGreater(body, 1_700_000_000_000)

    def test_tables_are_not_reachable(self):
        for path in ("rooms", "duo_rooms", "messages", "members"):
            status, _ = http("GET", f"{URL}/rest/v1/{path}?select=*")
            self.assertGreaterEqual(status, 400, path)

    def test_internal_functions_are_not_callable(self):
        for name in ("fail", "auth", "hash", "blob_writable"):
            status, _ = rpc(name, p_room=self.room, p_auth=AUTH, p="x", p_name="x")
            self.assertGreaterEqual(status, 400, name)

    # ---------- espace et mot de passe ----------

    def test_two_members_then_full(self):
        self.pair()
        self.assertEqual(self.join(CAROL)["error"], "room_full")

    def test_rejoin_same_key_is_allowed(self):
        self.pair()
        self.assertEqual(self.join(ALICE)["members"], [ALICE, BOB])

    def test_wrong_password_then_lockout_on_every_function(self):
        self.pair()
        for _ in range(5):
            self.assertEqual(self.join(BOB, auth="X" * 43)["error"], "bad_password")
        # Le blocage vaut aussi pour la lecture, pas seulement pour l'entrée.
        self.assertEqual(self.join(BOB)["error"], "too_many_attempts")
        self.assertEqual(self.poll()["error"], "too_many_attempts")

    def test_guessing_through_reads_is_throttled_too(self):
        self.pair()
        results = [self.poll(auth="X" * 43)["error"] for _ in range(6)]
        self.assertEqual(results[:5], ["forbidden"] * 5)
        self.assertEqual(results[5], "too_many_attempts")

    def test_reading_needs_the_password_proof(self):
        self.pair()
        self.post(ALICE, "message-0000000001")
        self.assertEqual(self.poll(auth="X" * 43)["error"], "forbidden")
        self.assertEqual(len(self.poll()["messages"]), 1)

    # ---------- messages ----------

    def test_post_and_poll(self):
        self.pair()
        self.assertEqual(self.post(ALICE, "message-0000000001")["seq"], 1)
        self.assertEqual(self.post(BOB, "message-0000000002")["seq"], 2)
        body = self.poll()
        self.assertEqual([m["id"] for m in body["messages"]], ["message-0000000001", "message-0000000002"])
        self.assertEqual([m["from"] for m in body["messages"]], [ALICE, BOB])
        self.assertEqual(body["seq"], 2)
        self.assertEqual([m["seq"] for m in self.poll(after=1)["messages"]], [2])

    def test_only_members_can_post(self):
        self.pair()
        self.assertEqual(self.post(CAROL, "message-0000000001")["error"], "forbidden")

    def test_replayed_post_is_not_duplicated(self):
        self.pair()
        first = self.post(ALICE, "message-0000000001")
        second = self.post(ALICE, "message-0000000001")
        self.assertEqual(first["seq"], second["seq"])
        body = self.poll()
        self.assertEqual(len(body["messages"]), 1)
        self.assertEqual(body["counts"][ALICE], 1)

    def test_score_counts_per_sender_and_skips_silent(self):
        self.pair()
        self.post(ALICE, "message-0000000001")
        self.post(ALICE, "message-0000000002")
        self.post(BOB, "message-0000000003")
        self.post(BOB, "message-0000000004", silent=True)
        body = self.poll()
        self.assertEqual(body["counts"], {ALICE: 2, BOB: 1})
        self.assertGreater(body["created"], 0)

    def test_ephemeral_message_expires_but_score_stays(self):
        self.pair()
        self.post(ALICE, "message-0000000001", ttl=1)
        self.assertEqual(len(self.poll()["messages"]), 1)
        time.sleep(1.5)
        body = self.poll()
        self.assertEqual(body["messages"], [])
        self.assertEqual(body["counts"][ALICE], 1)

    # ---------- suppression et changement d'appareil ----------

    def test_only_the_author_can_delete(self):
        self.pair()
        self.post(ALICE, "message-0000000001")
        _, body = rpc("duo_delete", p_room=self.room, p_auth=AUTH, p_from=BOB, p_id="message-0000000001")
        self.assertFalse(body["removed"])
        _, body = rpc("duo_delete", p_room=self.room, p_auth=AUTH, p_from=ALICE, p_id="message-0000000001")
        self.assertTrue(body["removed"])
        self.assertEqual(self.poll()["messages"], [])

    def test_reset_frees_the_seat_and_bans_the_old_device(self):
        self.pair()
        _, body = rpc("duo_reset", p_room=self.room, p_auth=AUTH, p_from=ALICE)
        self.assertEqual(body["members"], [ALICE])
        self.assertEqual(self.join(BOB)["error"], "removed")
        self.assertEqual(self.join(CAROL)["members"], [ALICE, CAROL])
        _, body = rpc("duo_reset", p_room=self.room, p_auth=AUTH, p_from=BOB)
        self.assertEqual(body["error"], "forbidden")

    def test_state_is_overwritten_not_accumulated(self):
        self.pair()
        for value in ("un", "deux"):
            rpc("duo_state", p_room=self.room, p_auth=AUTH, p_from=ALICE, p_iv="iv", p_ct=value)
        self.assertEqual(self.poll()["states"][ALICE]["ct"], "deux")

    # ---------- fichiers ----------

    def test_file_upload_needs_a_ticket_and_delete_needs_a_mark(self):
        self.pair()
        blob = b"octets chiffres de test"
        storage = f"{URL}/storage/v1/object"

        # Sans réservation, le stockage refuse.
        status, _ = http("POST", f"{storage}/duo/{secrets.token_hex(32)}", blob, raw=True)
        self.assertGreaterEqual(status, 400)

        _, ticket = rpc("duo_blob_ticket", p_room=self.room, p_auth=AUTH, p_ttl=0)
        name = ticket["id"]
        status, _ = http("POST", f"{storage}/duo/{name}", blob, raw=True)
        self.assertEqual(status, 200)
        status, body = http("GET", f"{storage}/public/duo/{name}")
        self.assertEqual((status, body), (200, blob))

        # Tant que le fichier n'est pas marqué à supprimer, personne ne peut l'effacer.
        http("DELETE", f"{storage}/duo", {"prefixes": [name]})
        self.assertEqual(http("GET", f"{storage}/public/duo/{name}")[0], 200)

        self.post(ALICE, "message-0000000001")
        _, body = rpc(
            "duo_delete", p_room=self.room, p_auth=AUTH, p_from=ALICE, p_id="message-0000000001", p_blob=name
        )
        self.assertEqual(body["blob"], name)
        self.assertIn(name, self.poll()["purge"])
        http("DELETE", f"{storage}/duo", {"prefixes": [name]})
        _, body = rpc("duo_blob_gone", p_room=self.room, p_auth=AUTH, p_names=[name])
        self.assertEqual(body["cleared"], 1)
        self.assertEqual(self.poll()["purge"], [])


if __name__ == "__main__":
    unittest.main()
