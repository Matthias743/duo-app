"""Tests du relais SQL (supabase/schema.sql) sur un PostgreSQL local et jetable.

Lancement :  python -m unittest tests.test_schema -v

Ils démarrent un PostgreSQL temporaire avec le paquet Python « pgserver »
(pip install pgserver). Ils y recréent le strict minimum de Supabase : les
rôles anon et authenticated, et les tables du stockage. Ils y passent ensuite
schema.sql deux fois. Sans pgserver, ils sont ignorés. Ils ne touchent jamais
au relais en ligne.
"""

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

try:
    import pgserver
    from pgserver._commands import POSTGRES_BIN_PATH
except ImportError:
    pgserver = None

SCHEMA = Path(__file__).resolve().parent.parent / "supabase" / "schema.sql"

# Le strict minimum de Supabase pour que schema.sql s'installe.
SUPABASE_STUB = """
create role anon nologin;
create role authenticated nologin;
create schema storage;
create table storage.buckets (
  id text primary key, name text, public boolean,
  file_size_limit bigint, allowed_mime_types text[]
);
create table storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text,
  name text
);
alter table storage.objects enable row level security;
grant usage on schema storage to anon, authenticated;
grant select, insert, delete on storage.objects to anon, authenticated;
"""

ROOM = "salle-de-test-000001"
AUTH = "G" * 43
WRONG = "X" * 43
ALICE = "A" * 87
BOB = "B" * 87


def lit(value):
    """Littéral SQL : le texte entre apostrophes, apostrophes doublées."""
    return "'" + str(value).replace("'", "''") + "'"


@unittest.skipUnless(pgserver, "PostgreSQL local : pip install pgserver")
class SchemaTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="duo-pg-")
        cls.server = pgserver.get_server(cls.tmp, cleanup_mode="delete")
        cls.uri = cls.server.get_uri()
        cls.run_sql(SUPABASE_STUB)
        cls.run_sql(SCHEMA.read_text("utf-8"))
        cls.fresh_max_rooms = cls.run_sql("select max_rooms from duo.config;").strip()
        # Une seconde fois : le script doit pouvoir être relancé.
        cls.run_sql(SCHEMA.read_text("utf-8"))

    @classmethod
    def tearDownClass(cls):
        cls.server.cleanup()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    @classmethod
    def run_sql(cls, script):
        res = subprocess.run(
            [str(POSTGRES_BIN_PATH / "psql"), "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-d", cls.uri],
            input=script,
            capture_output=True,
            text=True,
            encoding="utf-8",
            env={**os.environ, "PGCLIENTENCODING": "UTF8"},
        )
        if res.returncode:
            raise RuntimeError(res.stderr.strip())
        return res.stdout

    def setUp(self):
        # Chaque test part d'un relais vide.
        self.run_sql("truncate duo.rooms, duo.fails cascade; truncate storage.objects;")

    # ---------- aides ----------

    def call(self, query, headers=None, role="anon"):
        """Exécute une requête comme l'app : rôle anon et en-têtes HTTP simulés.

        Renvoie la dernière ligne de la sortie.
        """
        pre = ""
        if headers is not None:
            pre += f"select set_config('request.headers', {lit(json.dumps(headers))}, false);\n"
        if role:
            pre += f"set role {role};\n"
        lines = self.run_sql(pre + query).strip().splitlines()
        return lines[-1] if lines else ""

    def rpc(self, name, *args, headers=None):
        headers = headers if headers is not None else {"cf-connecting-ip": "198.51.100.1"}
        return json.loads(self.call(f"select public.{name}({', '.join(args)});", headers=headers))

    def join(self, pub, auth=AUTH, headers=None):
        return self.rpc("duo_join", lit(ROOM), lit(pub), lit(auth), headers=headers)

    def poll(self, auth=AUTH, headers=None):
        return self.rpc("duo_poll", lit(ROOM), lit(auth), "0", headers=headers)

    def lock_length(self, ip):
        """Durée du dernier blocage de cette adresse, en millisecondes."""
        return int(self.call(f"select locked_until - last_at from duo.fails where ip = {lit(ip)};", role=None))

    # ---------- le relais reste réservé à un espace ----------

    def test_fresh_install_accepts_a_single_space(self):
        self.assertEqual(self.fresh_max_rooms, "1")

    def test_rerunning_the_script_does_not_reopen_the_relay(self):
        self.run_sql("update duo.config set max_rooms = 1 where id = 1;")  # ce que fait lock.sql
        self.run_sql(SCHEMA.read_text("utf-8"))
        self.assertEqual(self.call("select max_rooms from duo.config;", role=None), "1")
        self.assertEqual(self.join(ALICE)["members"], [ALICE])
        other = self.rpc("duo_join", lit("autre-salle-0000000001"), lit(BOB), lit(AUTH))
        self.assertEqual(other, {"error": "closed"})

    # ---------- adresse du client ----------

    def test_client_ip_comes_from_the_proxy_not_from_the_client(self):
        cases = [
            ({"cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "1.1.1.1, 203.0.113.7"}, "203.0.113.7"),
            ({"x-forwarded-for": "6.6.6.6, 198.51.100.4"}, "198.51.100.4"),
            ({"x-forwarded-for": "198.51.100.4"}, "198.51.100.4"),
            ({"cf-connecting-ip": "2001:db8:1:2:3:4:5:6"}, "2001:db8:1:2::/64"),
            ({"cf-connecting-ip": "::ffff:198.51.100.4"}, "::ffff:198.51.100.4"),
            ({"cf-connecting-ip": "pas-une-adresse"}, "unknown"),
            ({"x-forwarded-for": "x" * 5000}, "unknown"),
            ({}, "unknown"),
        ]
        for headers, expected in cases:
            with self.subTest(headers=headers):
                self.assertEqual(self.call("select duo.client_ip();", headers=headers, role=None), expected)

    def test_client_ip_outside_the_api_is_local(self):
        self.assertEqual(self.call("select duo.client_ip();", role=None), "local")

    # ---------- blocage après des essais ratés ----------

    def test_spoofed_forwarded_for_does_not_escape_the_lockout(self):
        self.join(ALICE)
        results = []
        for i in range(6):
            # Le client change la première adresse à chaque essai ; le proxy
            # ajoute toujours la vraie à la fin.
            headers = {"x-forwarded-for": f"10.0.0.{i}, 198.51.100.9"}
            results.append(self.poll(WRONG, headers).get("error"))
        self.assertEqual(results, ["forbidden"] * 5 + ["too_many_attempts"])
        # Le blocage vise cette adresse seulement : les autres passent.
        self.assertIn("messages", self.poll(AUTH, {"cf-connecting-ip": "198.51.100.10"}))

    def test_ipv6_addresses_of_one_block_share_the_lockout(self):
        self.join(ALICE)
        for i in range(5):
            self.poll(WRONG, {"cf-connecting-ip": f"2001:db8:7:7::{i + 1}"})
        self.assertEqual(self.poll(AUTH, {"cf-connecting-ip": "2001:db8:7:7::99"}), {"error": "too_many_attempts"})

    def test_lockout_doubles_each_time(self):
        self.join(ALICE)
        headers = {"cf-connecting-ip": "198.51.100.20"}
        lengths = []
        for _ in range(3):
            for _ in range(5):
                self.poll(WRONG, headers)
            lengths.append(self.lock_length("198.51.100.20"))
            # Fin du blocage, sans attendre.
            self.run_sql("update duo.fails set locked_until = 0 where ip = '198.51.100.20';")
        self.assertEqual(lengths, [60000, 120000, 240000])

    def test_lockout_is_capped_at_one_day(self):
        self.join(ALICE)
        headers = {"cf-connecting-ip": "198.51.100.21"}
        self.poll(WRONG, headers)
        self.run_sql("update duo.fails set count = 4, strikes = 25 where ip = '198.51.100.21';")
        self.poll(WRONG, headers)
        self.assertEqual(self.lock_length("198.51.100.21"), 86400000)

    def test_success_clears_the_counter(self):
        self.join(ALICE)
        headers = {"cf-connecting-ip": "198.51.100.22"}
        for _ in range(3):
            self.assertEqual(self.join(BOB, WRONG, headers), {"error": "bad_password"})
        self.assertEqual(self.join(BOB, AUTH, headers)["members"], [ALICE, BOB])
        self.assertEqual(self.call("select count(*) from duo.fails;", role=None), "0")

    def test_stale_counters_are_cleaned(self):
        self.join(ALICE)
        self.run_sql(
            "insert into duo.fails (room_id, ip, count, locked_until, strikes, last_at)"
            f" values ({lit(ROOM)}, '203.0.113.99', 2, 0, 3, 0);"
        )
        self.poll(WRONG, {"cf-connecting-ip": "198.51.100.23"})
        ips = self.call("select string_agg(ip, ',' order by ip) from duo.fails;", role=None)
        self.assertEqual(ips, "198.51.100.23")

    # ---------- l'app n'atteint que les fonctions duo_* ----------

    def test_messages_flow_as_the_app(self):
        self.assertEqual(self.join(ALICE)["members"], [ALICE])
        self.assertEqual(self.join(BOB)["members"], [ALICE, BOB])
        msg = {"id": "message-0000000001", "from": ALICE, "iv": "iv", "ct": "ct"}
        posted = self.rpc("duo_post", lit(ROOM), lit(AUTH), lit(json.dumps(msg)) + "::jsonb")
        self.assertEqual(posted["seq"], 1)
        self.assertEqual([m["id"] for m in self.poll()["messages"]], ["message-0000000001"])

    def test_tables_and_internal_functions_are_closed_to_the_app(self):
        closed = [
            "select count(*) from duo.rooms;",
            "select count(*) from duo.members;",
            "select count(*) from duo.messages;",
            "select count(*) from duo.fails;",
            "select count(*) from duo.config;",
            "select duo.client_ip();",
            f"select duo.fail({lit(ROOM)});",
            f"select duo.auth({lit(ROOM)}, {lit(AUTH)});",
        ]
        for query in closed:
            with self.subTest(query=query):
                with self.assertRaises(RuntimeError):
                    self.call(query)

    def test_upload_needs_a_ticket(self):
        self.join(ALICE)
        with self.assertRaises(RuntimeError):
            self.call("insert into storage.objects (bucket_id, name) values ('duo', 'nom-au-hasard');")
        name = self.rpc("duo_blob_ticket", lit(ROOM), lit(AUTH), "0")["id"]
        inserted = self.call(f"insert into storage.objects (bucket_id, name) values ('duo', {lit(name)}); select 'ok';")
        self.assertEqual(inserted, "ok")


if __name__ == "__main__":
    unittest.main()
