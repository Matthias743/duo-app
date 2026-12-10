-- ============================================================================
-- Duo : relais sur Supabase
--
-- À coller en une fois dans Supabase > SQL Editor, puis « Run ».
-- Le script peut être relancé sans risque : il ne supprime aucune donnée et
-- ne touche jamais au nombre d'espaces acceptés (voir « phase de test »).
--
-- Principe : l'app n'a accès à aucune table. Elle ne peut appeler que les
-- fonctions `public.duo_*` ci-dessous, et chacune vérifie la preuve du mot de
-- passe commun. Le relais ne stocke que du contenu déjà chiffré.
-- ============================================================================

create schema if not exists duo;

-- ---------- tables (schéma privé, jamais exposé à l'app) ----------

create table if not exists duo.config (
  id int primary key default 1 check (id = 1),
  -- Nombre d'espaces que ce relais accepte. 1 = réservé à votre espace.
  max_rooms int not null default 1
);
insert into duo.config (id, max_rooms) values (1, 1) on conflict (id) do nothing;

create table if not exists duo.rooms (
  id text primary key,
  auth_hash text not null,          -- empreinte de la preuve, jamais la preuve
  created_at bigint not null,
  seq bigint not null default 0
);

create table if not exists duo.members (
  room_id text not null references duo.rooms (id) on delete cascade,
  pub text not null,
  joined_at bigint not null,
  banned boolean not null default false,   -- appareil exclu (téléphone remplacé)
  sent bigint not null default 0,          -- score : nombre d'envois
  state_iv text,
  state_ct text,
  state_ts bigint,
  primary key (room_id, pub)
);

create table if not exists duo.messages (
  room_id text not null references duo.rooms (id) on delete cascade,
  seq bigint not null,
  id text not null,
  sender text not null,
  iv text not null,
  ct text not null,
  ts bigint not null,
  exp bigint not null default 0,
  primary key (room_id, seq),
  unique (room_id, id)
);

create table if not exists duo.blobs (
  name text primary key,
  room_id text not null references duo.rooms (id) on delete cascade,
  created_at bigint not null,
  exp bigint not null default 0,
  deletable boolean not null default false
);
create index if not exists blobs_room_idx on duo.blobs (room_id);

-- Essais ratés, par espace et par adresse IP.
create table if not exists duo.fails (
  room_id text not null,
  ip text not null,
  count int not null default 0,
  locked_until bigint not null default 0,
  primary key (room_id, ip)
);
-- Ajoutées après coup : sans effet si elles existent déjà.
alter table duo.fails add column if not exists strikes int not null default 0;  -- blocages déjà subis
alter table duo.fails add column if not exists last_at bigint not null default 0; -- dernier essai raté

-- Heure du dernier réveil du relais (voir duo_ping).
create table if not exists duo.keepalive (
  id smallint primary key check (id = 1),
  at bigint not null
);

alter table duo.config enable row level security;
alter table duo.rooms enable row level security;
alter table duo.members enable row level security;
alter table duo.messages enable row level security;
alter table duo.blobs enable row level security;
alter table duo.fails enable row level security;
alter table duo.keepalive enable row level security;

-- ---------- fonctions internes ----------

create or replace function duo.now_ms() returns bigint
language sql volatile as $$
  select (extract(epoch from clock_timestamp()) * 1000)::bigint
$$;

create or replace function duo.hash(p text) returns text
language sql immutable as $$
  select encode(sha256(convert_to(p, 'UTF8')), 'hex')
$$;

-- Adresse du client, pour compter ses essais ratés.
-- - cf-connecting-ip est posée par Cloudflare, devant Supabase : le client ne
--   peut pas la choisir.
-- - À défaut, on prend la DERNIÈRE adresse de x-forwarded-for, celle que le
--   proxy a ajoutée. La première vient du client lui-même : la prendre lui
--   permettait d'en changer à chaque essai et d'échapper au blocage.
-- - Une adresse IPv6 compte pour tout son bloc /64 : une seule machine en
--   possède souvent un entier, soit des milliards d'adresses.
create or replace function duo.client_ip() returns text
language plpgsql stable as $$
declare
  v_headers json;
  v_raw text;
  v_ip inet;
begin
  v_headers := nullif(current_setting('request.headers', true), '')::json;
  if v_headers is null then
    return 'local';
  end if;
  v_raw := nullif(trim(v_headers ->> 'cf-connecting-ip'), '');
  if v_raw is null then
    v_raw := nullif(trim(regexp_replace(coalesce(v_headers ->> 'x-forwarded-for', ''), '^.*,', '')), '');
  end if;
  if v_raw is null then
    return 'unknown';
  end if;
  v_ip := v_raw::inet;
  if family(v_ip) = 6 and not v_ip <<= '::ffff:0.0.0.0/96'::inet then
    return host(network(set_masklen(v_ip, 64))) || '/64';
  end if;
  return host(v_ip);
exception when others then
  return 'unknown';
end
$$;

create or replace function duo.locked(p_room text) returns boolean
language sql volatile security definer set search_path = duo, pg_temp as $$
  select exists (
    select 1 from duo.fails
    where room_id = p_room and ip = duo.client_ip() and locked_until > duo.now_ms()
  )
$$;

-- Note un essai raté. Au cinquième, l'adresse est bloquée pour cet espace :
-- une minute la première fois, puis deux, quatre, huit… jusqu'à un jour. Le
-- blocage est par adresse : une personne malveillante ne peut pas bloquer les
-- vrais utilisateurs en se trompant exprès.
create or replace function duo.fail(p_room text) returns void
language plpgsql volatile security definer set search_path = duo, pg_temp as $$
declare
  v_ip text := duo.client_ip();
  v_now bigint := duo.now_ms();
begin
  -- Ménage : un compteur resté une semaine sans nouvel essai disparaît.
  delete from duo.fails
  where room_id = p_room and last_at < v_now - 604800000 and locked_until < v_now;
  insert into duo.fails as f (room_id, ip, count, locked_until, strikes, last_at)
  values (p_room, v_ip, 1, 0, 0, v_now)
  on conflict (room_id, ip) do update set
    count = case when f.count + 1 >= 5 then 0 else f.count + 1 end,
    strikes = case when f.count + 1 >= 5 then least(f.strikes + 1, 30) else f.strikes end,
    locked_until = case when f.count + 1 >= 5
      then v_now + least(60000::bigint << least(f.strikes, 11), 86400000)
      else f.locked_until end,
    last_at = v_now;
end
$$;

create or replace function duo.clear_fails(p_room text) returns void
language sql volatile security definer set search_path = duo, pg_temp as $$
  delete from duo.fails where room_id = p_room and ip = duo.client_ip()
$$;

-- Vérifie la preuve du mot de passe commun. Renvoie null si elle est bonne,
-- sinon un code d'erreur. Toutes les fonctions de l'app passent par ici, donc
-- le blocage après cinq essais vaut pour toutes, pas seulement pour l'entrée.
create or replace function duo.auth(p_room text, p_auth text) returns text
language plpgsql volatile security definer set search_path = duo, pg_temp as $$
declare
  stored text;
begin
  if duo.locked(p_room) then
    return 'too_many_attempts';
  end if;
  select auth_hash into stored from duo.rooms where id = p_room;
  if not found then
    return 'not_found';
  end if;
  if p_auth is null or p_auth !~ '^[A-Za-z0-9_-]{43}$' or duo.hash(p_auth) <> stored then
    perform duo.fail(p_room);
    return 'forbidden';
  end if;
  return null;
end
$$;

create or replace function duo.is_member(p_room text, p_pub text) returns boolean
language sql stable security definer set search_path = duo, pg_temp as $$
  select exists (
    select 1 from duo.members where room_id = p_room and pub = p_pub and not banned
  )
$$;

create or replace function duo.member_list(p_room text) returns jsonb
language sql stable security definer set search_path = duo, pg_temp as $$
  select coalesce(jsonb_agg(pub order by joined_at, pub), '[]'::jsonb)
  from duo.members where room_id = p_room and not banned
$$;

-- Utilisées par les règles du stockage de fichiers (voir plus bas).
create or replace function duo.blob_writable(p_name text) returns boolean
language sql stable security definer set search_path = duo, pg_temp as $$
  select exists (
    select 1 from duo.blobs
    where name = p_name and not deletable and created_at > duo.now_ms() - 900000
  )
$$;

create or replace function duo.blob_deletable(p_name text) returns boolean
language sql stable security definer set search_path = duo, pg_temp as $$
  select exists (select 1 from duo.blobs where name = p_name and deletable)
$$;

-- ---------- fonctions appelées par l'app ----------

-- Réveil, appelé par .github/workflows/keepalive.yml. Supabase met en pause un
-- projet gratuit dont la base a trop peu d'activité sur une semaine, et une
-- simple lecture n'a pas suffi (pause fin novembre 2026). Le réveil écrit donc
-- l'heure, au plus une fois par heure même si on l'appelle en boucle.
create or replace function public.duo_ping() returns bigint
language plpgsql volatile security definer set search_path = duo, pg_temp as $$
declare
  v_now bigint := duo.now_ms();
begin
  insert into duo.keepalive as k (id, at) values (1, v_now)
  on conflict (id) do update set at = excluded.at
    where k.at < excluded.at - 3600000;
  return v_now;
end;
$$;

-- Rejoindre (ou créer) un espace.
create or replace function public.duo_join(p_room text, p_pub text, p_auth text)
returns jsonb
language plpgsql volatile security definer set search_path = duo, pg_temp as $$
declare
  v_room duo.rooms%rowtype;
  v_member duo.members%rowtype;
  v_now bigint := duo.now_ms();
begin
  if p_room is null or p_room !~ '^[A-Za-z0-9_-]{16,128}$'
     or p_pub is null or p_pub !~ '^[A-Za-z0-9_-]{40,200}$'
     or p_auth is null or p_auth !~ '^[A-Za-z0-9_-]{43}$' then
    return jsonb_build_object('error', 'bad_request');
  end if;
  if duo.locked(p_room) then
    return jsonb_build_object('error', 'too_many_attempts');
  end if;

  select * into v_room from duo.rooms where id = p_room for update;
  if not found then
    -- Le relais est réservé : pas de nouvel espace au-delà de la limite.
    if (select count(*) from duo.rooms) >= (select max_rooms from duo.config where id = 1) then
      return jsonb_build_object('error', 'closed');
    end if;
    insert into duo.rooms (id, auth_hash, created_at) values (p_room, duo.hash(p_auth), v_now);
  elsif duo.hash(p_auth) <> v_room.auth_hash then
    perform duo.fail(p_room);
    return jsonb_build_object('error', 'bad_password');
  else
    perform duo.clear_fails(p_room);
  end if;

  select * into v_member from duo.members where room_id = p_room and pub = p_pub;
  if found then
    if v_member.banned then
      return jsonb_build_object('error', 'removed');
    end if;
  else
    -- Un espace est verrouillé sur deux appareils, jamais plus.
    if (select count(*) from duo.members where room_id = p_room and not banned) >= 2 then
      return jsonb_build_object('error', 'room_full');
    end if;
    insert into duo.members (room_id, pub, joined_at) values (p_room, p_pub, v_now);
  end if;

  return jsonb_build_object('members', duo.member_list(p_room));
end
$$;

-- Récupérer les nouveaux messages et l'état de l'espace.
create or replace function public.duo_poll(p_room text, p_auth text, p_after bigint default 0)
returns jsonb
language plpgsql volatile security definer set search_path = duo, pg_temp as $$
declare
  v_err text;
  v_now bigint := duo.now_ms();
  v_room duo.rooms%rowtype;
begin
  if p_room is null or p_room !~ '^[A-Za-z0-9_-]{16,128}$' then
    return jsonb_build_object('error', 'bad_request');
  end if;
  v_err := duo.auth(p_room, p_auth);
  if v_err = 'not_found' then
    return jsonb_build_object('members', '[]'::jsonb, 'messages', '[]'::jsonb, 'seq', 0);
  end if;
  if v_err is not null then
    return jsonb_build_object('error', v_err);
  end if;

  -- Les messages éphémères arrivés à expiration disparaissent, et leurs
  -- fichiers sont marqués à supprimer.
  delete from duo.messages where room_id = p_room and exp > 0 and exp <= v_now;
  update duo.blobs set deletable = true
  where room_id = p_room and exp > 0 and exp <= v_now and not deletable;

  select * into v_room from duo.rooms where id = p_room;

  return jsonb_build_object(
    'members', duo.member_list(p_room),
    'messages', coalesce((
      select jsonb_agg(jsonb_build_object(
        'seq', m.seq, 'id', m.id, 'from', m.sender, 'iv', m.iv, 'ct', m.ct, 'ts', m.ts, 'exp', m.exp
      ) order by m.seq)
      from duo.messages m
      where m.room_id = p_room and m.seq > coalesce(p_after, 0)
    ), '[]'::jsonb),
    'seq', v_room.seq,
    'states', coalesce((
      select jsonb_object_agg(s.pub, jsonb_build_object('iv', s.state_iv, 'ct', s.state_ct, 'ts', s.state_ts))
      from duo.members s
      where s.room_id = p_room and not s.banned and s.state_ct is not null
    ), '{}'::jsonb),
    'counts', coalesce((
      select jsonb_object_agg(c.pub, c.sent)
      from duo.members c
      where c.room_id = p_room and c.sent > 0
    ), '{}'::jsonb),
    'created', v_room.created_at,
    'now', v_now,
    'purge', coalesce((
      select jsonb_agg(b.name)
      from (select name from duo.blobs where room_id = p_room and deletable limit 20) b
    ), '[]'::jsonb)
  );
end
$$;

-- Envoyer un message (déjà chiffré).
create or replace function public.duo_post(p_room text, p_auth text, p_msg jsonb)
returns jsonb
language plpgsql volatile security definer set search_path = duo, pg_temp as $$
declare
  v_err text;
  v_now bigint := duo.now_ms();
  v_id text := p_msg ->> 'id';
  v_from text := p_msg ->> 'from';
  v_iv text := p_msg ->> 'iv';
  v_ct text := p_msg ->> 'ct';
  v_ttl bigint := 0;
  v_exp bigint := 0;
  v_seq bigint;
  v_old duo.messages%rowtype;
begin
  if p_room is null or p_room !~ '^[A-Za-z0-9_-]{16,128}$'
     or v_id is null or v_id !~ '^[A-Za-z0-9_-]{16,128}$'
     or v_from is null or v_iv is null or v_ct is null
     or length(v_iv) > 64 or length(v_ct) > 350000 then
    return jsonb_build_object('error', 'bad_request');
  end if;
  v_err := duo.auth(p_room, p_auth);
  if v_err is not null then
    return jsonb_build_object('error', case when v_err = 'not_found' then 'forbidden' else v_err end);
  end if;
  if not duo.is_member(p_room, v_from) then
    return jsonb_build_object('error', 'forbidden');
  end if;

  -- Un même envoi rejoué (réseau coupé pendant la réponse) ne crée pas de
  -- doublon et ne compte pas deux fois.
  select * into v_old from duo.messages where room_id = p_room and id = v_id and sender = v_from;
  if found then
    return jsonb_build_object('seq', v_old.seq, 'ts', v_old.ts, 'exp', v_old.exp);
  end if;

  if jsonb_typeof(p_msg -> 'ttl') = 'number' then
    v_ttl := least(greatest(floor((p_msg ->> 'ttl')::numeric), 0), 999999999)::bigint;
  end if;
  if v_ttl > 604800 then
    v_ttl := 0;
  end if;
  if v_ttl > 0 then
    v_exp := v_now + v_ttl * 1000;
  end if;

  update duo.rooms set seq = seq + 1 where id = p_room returning seq into v_seq;
  insert into duo.messages (room_id, seq, id, sender, iv, ct, ts, exp)
  values (p_room, v_seq, v_id, v_from, v_iv, v_ct, v_now, v_exp);

  -- Les envois techniques (suppression, changement d'appareil) ne font pas
  -- monter le score.
  if (p_msg -> 'silent') is distinct from 'true'::jsonb then
    update duo.members set sent = sent + 1 where room_id = p_room and pub = v_from;
  end if;

  return jsonb_build_object('seq', v_seq, 'ts', v_now, 'exp', v_exp);
end
$$;

-- Publier son état chiffré (présence, « en train d'écrire », accusés).
create or replace function public.duo_state(p_room text, p_auth text, p_from text, p_iv text, p_ct text)
returns jsonb
language plpgsql volatile security definer set search_path = duo, pg_temp as $$
declare
  v_err text;
begin
  if p_room is null or p_from is null or p_iv is null or p_ct is null then
    return jsonb_build_object('error', 'bad_request');
  end if;
  if length(p_iv) > 64 or length(p_ct) > 4096 then
    return jsonb_build_object('error', 'too_large');
  end if;
  v_err := duo.auth(p_room, p_auth);
  if v_err is not null then
    return jsonb_build_object('error', case when v_err = 'not_found' then 'forbidden' else v_err end);
  end if;
  update duo.members set state_iv = p_iv, state_ct = p_ct, state_ts = duo.now_ms()
  where room_id = p_room and pub = p_from and not banned;
  if not found then
    return jsonb_build_object('error', 'forbidden');
  end if;
  return jsonb_build_object('ok', true);
end
$$;

-- Supprimer un de ses messages, et marquer son fichier à supprimer.
create or replace function public.duo_delete(
  p_room text, p_auth text, p_from text, p_id text, p_blob text default null
)
returns jsonb
language plpgsql volatile security definer set search_path = duo, pg_temp as $$
declare
  v_err text;
  v_count int;
  v_blob text := null;
begin
  if p_room is null or p_from is null or p_id is null then
    return jsonb_build_object('error', 'bad_request');
  end if;
  v_err := duo.auth(p_room, p_auth);
  if v_err is not null then
    return jsonb_build_object('error', case when v_err = 'not_found' then 'forbidden' else v_err end);
  end if;
  if not duo.is_member(p_room, p_from) then
    return jsonb_build_object('error', 'forbidden');
  end if;

  -- Seul l'auteur d'un message peut le supprimer.
  delete from duo.messages where room_id = p_room and id = p_id and sender = p_from;
  get diagnostics v_count = row_count;
  if v_count > 0 and p_blob is not null then
    update duo.blobs set deletable = true where name = p_blob and room_id = p_room;
    if found then
      v_blob := p_blob;
    end if;
  end if;
  return jsonb_build_object('removed', v_count > 0, 'blob', v_blob);
end
$$;

-- Libérer la place de l'autre personne (téléphone perdu ou remplacé).
-- Son ancien appareil est exclu : même avec le mot de passe commun, il ne
-- peut pas reprendre la place.
create or replace function public.duo_reset(p_room text, p_auth text, p_from text)
returns jsonb
language plpgsql volatile security definer set search_path = duo, pg_temp as $$
declare
  v_err text;
begin
  if p_room is null or p_from is null then
    return jsonb_build_object('error', 'bad_request');
  end if;
  v_err := duo.auth(p_room, p_auth);
  if v_err is not null then
    return jsonb_build_object('error', case when v_err = 'not_found' then 'forbidden' else v_err end);
  end if;
  if not duo.is_member(p_room, p_from) then
    return jsonb_build_object('error', 'forbidden');
  end if;
  update duo.members
  set banned = true, state_iv = null, state_ct = null, state_ts = null
  where room_id = p_room and pub <> p_from and not banned;
  return jsonb_build_object('members', duo.member_list(p_room));
end
$$;

-- Demander l'autorisation d'envoyer un fichier chiffré. Renvoie le nom sous
-- lequel le déposer ; le stockage n'accepte que les noms ainsi réservés.
create or replace function public.duo_blob_ticket(p_room text, p_auth text, p_ttl bigint default 0)
returns jsonb
language plpgsql volatile security definer set search_path = duo, pg_temp as $$
declare
  v_err text;
  v_now bigint := duo.now_ms();
  v_name text;
  v_exp bigint := 0;
begin
  if p_room is null then
    return jsonb_build_object('error', 'bad_request');
  end if;
  v_err := duo.auth(p_room, p_auth);
  if v_err is not null then
    return jsonb_build_object('error', case when v_err = 'not_found' then 'forbidden' else v_err end);
  end if;
  if not exists (select 1 from duo.members where room_id = p_room and not banned) then
    return jsonb_build_object('error', 'forbidden');
  end if;
  if p_ttl is not null and p_ttl > 0 and p_ttl <= 604800 then
    v_exp := v_now + p_ttl * 1000;
  end if;
  v_name := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  insert into duo.blobs (name, room_id, created_at, exp) values (v_name, p_room, v_now, v_exp);
  return jsonb_build_object('id', v_name);
end
$$;

-- Confirmer que des fichiers marqués à supprimer ont bien disparu du stockage.
create or replace function public.duo_blob_gone(p_room text, p_auth text, p_names text[])
returns jsonb
language plpgsql volatile security definer set search_path = duo, pg_temp as $$
declare
  v_err text;
  v_count int;
begin
  if p_room is null or p_names is null then
    return jsonb_build_object('error', 'bad_request');
  end if;
  v_err := duo.auth(p_room, p_auth);
  if v_err is not null then
    return jsonb_build_object('error', case when v_err = 'not_found' then 'forbidden' else v_err end);
  end if;
  delete from duo.blobs b
  where b.room_id = p_room
    and b.deletable
    and b.name = any (p_names)
    and not exists (
      select 1 from storage.objects o where o.bucket_id = 'duo' and o.name = b.name
    );
  get diagnostics v_count = row_count;
  return jsonb_build_object('cleared', v_count);
end
$$;

-- ---------- droits ----------
-- L'app (rôle « anon ») peut appeler les fonctions publiques et rien d'autre.

revoke all on schema duo from public;
grant usage on schema duo to anon, authenticated;
revoke all on all tables in schema duo from public, anon, authenticated;
revoke all on all functions in schema duo from public, anon, authenticated;
grant execute on function duo.blob_writable(text), duo.blob_deletable(text) to anon, authenticated;

revoke all on function
  public.duo_ping(),
  public.duo_join(text, text, text),
  public.duo_poll(text, text, bigint),
  public.duo_post(text, text, jsonb),
  public.duo_state(text, text, text, text, text),
  public.duo_delete(text, text, text, text, text),
  public.duo_reset(text, text, text),
  public.duo_blob_ticket(text, text, bigint),
  public.duo_blob_gone(text, text, text[])
from public;

grant execute on function
  public.duo_ping(),
  public.duo_join(text, text, text),
  public.duo_poll(text, text, bigint),
  public.duo_post(text, text, jsonb),
  public.duo_state(text, text, text, text, text),
  public.duo_delete(text, text, text, text, text),
  public.duo_reset(text, text, text),
  public.duo_blob_ticket(text, text, bigint),
  public.duo_blob_gone(text, text, text[])
to anon, authenticated;

-- ---------- stockage des fichiers chiffrés ----------
-- Lecture : par adresse directe uniquement. Les noms sont aléatoires et le
-- contenu est chiffré, donc une adresse ne sert à rien sans la clé.
-- Envoi : seulement sous un nom réservé par duo_blob_ticket.
-- Suppression : seulement pour un fichier marqué à supprimer.
-- Taille maximale : 50 Mo par fichier.

insert into storage.buckets (id, name, public, file_size_limit)
values ('duo', 'duo', true, 52428800)
on conflict (id) do update set public = true, file_size_limit = 52428800;

drop policy if exists "duo_upload" on storage.objects;
create policy "duo_upload" on storage.objects for insert to anon, authenticated
  with check (bucket_id = 'duo' and duo.blob_writable(name));

drop policy if exists "duo_select_deletable" on storage.objects;
create policy "duo_select_deletable" on storage.objects for select to anon, authenticated
  using (bucket_id = 'duo' and duo.blob_deletable(name));

drop policy if exists "duo_delete" on storage.objects;
create policy "duo_delete" on storage.objects for delete to anon, authenticated
  using (bucket_id = 'duo' and duo.blob_deletable(name));

-- ---------- phase de test ----------
-- Ce script ne modifie jamais max_rooms : le relancer ne rouvre donc pas le
-- relais. Une installation neuve n'accepte qu'un espace. Pour lancer d'abord
-- tests/test_supabase.py, ouvrez le relais à la main :
--   update duo.config set max_rooms = 40 where id = 1;
-- puis refermez-le avec supabase/lock.sql avant de créer votre vrai espace.

select 'Duo : relais installé' as resultat;
