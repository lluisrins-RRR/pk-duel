-- PK Duel · backend en Supabase (Postgres) para jugar sin servidor de WebSockets.
-- Toda la lógica es autoritativa en la base de datos: los clientes solo llaman a
-- funciones RPC y nunca ven la elección del rival hasta que se resuelve el penalti.

create table if not exists players (
  id uuid primary key,              -- token secreto del navegador (no se muestra a nadie)
  name text not null default 'Jugador',
  country text not null default 'ES',
  lang text not null default 'es',
  avatar jsonb not null default '{}',
  last_seen timestamptz not null default now(),
  current_match uuid,
  created_at timestamptz not null default now()
);
create table if not exists queue (
  player_id uuid primary key references players(id) on delete cascade,
  filter text not null,
  queued_at timestamptz not null default now()
);
create table if not exists challenges (
  code text primary key,
  host uuid not null references players(id) on delete cascade,
  created_at timestamptz not null default now()
);
create table if not exists matches (
  id uuid primary key default gen_random_uuid(),
  p0 uuid not null, p1 uuid not null,
  origin text not null,
  first_shooter int not null,
  kicks jsonb not null default '[]',
  phase text not null default 'intro',     -- intro | turn | reveal | over
  phase_until timestamptz not null,
  winner int, reason text,
  rematch int[] not null default '{}',
  next_match uuid,
  created_at timestamptz not null default now(),
  ended_at timestamptz
);
create table if not exists choices (
  match_id uuid not null, kick int not null, idx int not null, choice jsonb not null,
  primary key (match_id, kick, idx)
);
create table if not exists events (
  id bigserial primary key, t timestamptz not null default now(), type text not null, data jsonb not null default '{}'
);
create index if not exists events_type_idx on events(type);
create index if not exists players_seen_idx on players(last_seen);

alter table players enable row level security;
alter table queue enable row level security;
alter table challenges enable row level security;
alter table matches enable row level security;
alter table choices enable row level security;
alter table events enable row level security;

-- ---------- Parámetros ----------
create or replace function _cfg(k text) returns float language sql immutable as $$
  select case k
    when 'turn_s' then 8 when 'reveal_s' then 3.2 when 'intro_s' then 2.5
    when 'widen_lang_s' then 10 when 'widen_world_s' then 20
    when 'stale_s' then 15 when 'queue_stale_s' then 8 end::float
$$;

create or replace function _log(p_type text, p_data jsonb default '{}') returns void
language sql security definer set search_path = public as $$
  insert into events(type, data) values (p_type, p_data);
$$;

-- ---------- Reglas del penalti ----------
create or replace function _gauss() returns float language sql volatile as $$
  select sqrt(-2 * ln(1 - random())) * cos(2 * pi() * random())
$$;

create or replace function _num(j jsonb, k text, dflt float, lo float, hi float) returns float
language plpgsql immutable as $$
declare v float;
begin
  begin v := (j->>k)::float; exception when others then v := null; end;
  if v is null or v = 'NaN'::float then v := dflt; end if;
  return greatest(lo, least(hi, v));
end $$;

create or replace function _resolve(shot jsonb, save jsonb) returns jsonb
language plpgsql volatile as $$
declare
  sx float := _num(shot, 'x', 0, -1.3, 1.3);
  sy float := _num(shot, 'y', 0.3, 0, 1.3);
  p  float := _num(shot, 'power', 0.5, 0, 1);
  kx float := _num(save, 'x', 0, -1, 1);
  ky float := _num(save, 'y', 0.3, 0, 1);
  sigma float := 0.03 + 0.10 * p * p;
  bx float; by_ float; reach float; kx2 float; ky2 float; res text;
begin
  bx := sx + _gauss() * sigma;
  by_ := greatest(0.02, sy + _gauss() * sigma);
  if abs(bx) > 1 or by_ > 1 then
    res := case when abs(abs(bx) - 1) < 0.05 or abs(by_ - 1) < 0.05 then 'palo' else 'fuera' end;
  else
    reach := 0.36 - 0.24 * p + case when by_ < 0.35 then 0.04 else 0 end;
    kx2 := kx + _gauss() * 0.06; ky2 := ky + _gauss() * 0.06;
    res := case when sqrt((bx - kx2) ^ 2 + ((by_ - ky2) * 0.8) ^ 2) <= reach then 'parada' else 'gol' end;
  end if;
  return jsonb_build_object(
    'ball', jsonb_build_object('x', bx, 'y', by_),
    'shot', jsonb_build_object('x', sx, 'y', sy, 'power', p),
    'save', jsonb_build_object('x', kx, 'y', ky),
    'result', res);
end $$;

create or replace function _score(p_kicks jsonb) returns int[] language plpgsql immutable as $$
declare s int[] := array[0, 0]; k jsonb;
begin
  for k in select value from jsonb_array_elements(p_kicks) loop
    if k->>'result' = 'gol' then s[(k->>'shooter')::int + 1] := s[(k->>'shooter')::int + 1] + 1; end if;
  end loop;
  return s;
end $$;

create or replace function _winner(p_kicks jsonb) returns int language plpgsql immutable as $$
declare n int := jsonb_array_length(p_kicks); s int[] := _score(p_kicks); t0 int; t1 int;
begin
  select count(*) filter (where value->>'shooter' = '0'), count(*) filter (where value->>'shooter' = '1')
    into t0, t1 from jsonb_array_elements(p_kicks);
  if n <= 10 then
    if s[1] > s[2] + (5 - t1) then return 0; end if;
    if s[2] > s[1] + (5 - t0) then return 1; end if;
    if n = 10 and s[1] <> s[2] then return case when s[1] > s[2] then 0 else 1 end; end if;
    return null;
  end if;
  if n % 2 = 0 and s[1] <> s[2] then return case when s[1] > s[2] then 0 else 1 end; end if;
  return null;
end $$;

-- ---------- Jugadores ----------
create or replace function _touch(p_token uuid) returns players
language plpgsql security definer set search_path = public as $$
declare r players;
begin
  update players set last_seen = now() where id = p_token returning * into r;
  if r.id is null then raise exception 'jugador desconocido'; end if;
  return r;
end $$;

create or replace function _counts() returns jsonb
language sql security definer set search_path = public as $$
  select jsonb_build_object(
    'online', (select count(*) from players where last_seen > now() - make_interval(secs => _cfg('stale_s'))),
    'searching', (select count(*) from queue q join players p on p.id = q.player_id
                  where p.last_seen > now() - make_interval(secs => _cfg('queue_stale_s'))))
$$;

create or replace function hello(p_token uuid, p_name text, p_country text, p_lang text, p_avatar jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  insert into players(id, name, country, lang, avatar, last_seen)
  values (p_token, left(coalesce(nullif(trim(p_name), ''), 'Jugador'), 16), upper(left(coalesce(p_country, 'ES'), 2)),
          lower(left(coalesce(p_lang, 'es'), 2)), coalesce(p_avatar, '{}'), now())
  on conflict (id) do update set name = excluded.name, country = excluded.country, lang = excluded.lang,
    avatar = excluded.avatar, last_seen = now();
  return _counts();
end $$;

-- ---------- Partidas ----------
create or replace function _start_match(a uuid, b uuid, p_origin text) returns uuid
language plpgsql security definer set search_path = public as $$
declare mid uuid;
begin
  insert into matches(p0, p1, origin, first_shooter, phase, phase_until)
  values (a, b, p_origin, floor(random() * 2)::int, 'intro', now() + make_interval(secs => _cfg('intro_s')))
  returning id into mid;
  update players set current_match = mid where id in (a, b);
  delete from queue where player_id in (a, b);
  perform _log('match_start', jsonb_build_object('matchId', mid, 'origin', p_origin,
    'countries', (select jsonb_agg(country) from players where id in (a, b))));
  return mid;
end $$;

create or replace function _end_match(mid uuid, p_winner int, p_reason text) returns void
language plpgsql security definer set search_path = public as $$
declare m matches;
begin
  update matches set phase = 'over', winner = p_winner, reason = p_reason, ended_at = now()
    where id = mid and phase <> 'over' returning * into m;
  if m.id is not null then
    perform _log('match_end', jsonb_build_object('matchId', mid, 'origin', m.origin, 'reason', p_reason,
      'kicks', jsonb_array_length(m.kicks), 'score', to_jsonb(_score(m.kicks)),
      'durationMs', round(extract(epoch from (now() - m.created_at)) * 1000)));
  end if;
end $$;

create or replace function _advance(mid uuid) returns void
language plpgsql security definer set search_path = public as $$
declare m matches; k int; sh int; c_shot jsonb; c_save jsonb; r jsonb; w int; seen0 timestamptz; seen1 timestamptz;
begin
  for i in 1..4 loop
    select * into m from matches where id = mid for update;
    if m.id is null or m.phase = 'over' then return; end if;
    select last_seen into seen0 from players where id = m.p0;
    select last_seen into seen1 from players where id = m.p1;
    if seen0 < now() - make_interval(secs => _cfg('stale_s')) then perform _end_match(mid, 1, 'abandono'); return; end if;
    if seen1 < now() - make_interval(secs => _cfg('stale_s')) then perform _end_match(mid, 0, 'abandono'); return; end if;

    if m.phase = 'intro' then
      if now() < m.phase_until then return; end if;
      update matches set phase = 'turn', phase_until = now() + make_interval(secs => _cfg('turn_s')) where id = mid;
    elsif m.phase = 'turn' then
      k := jsonb_array_length(m.kicks);
      sh := (m.first_shooter + k) % 2;
      select choice into c_shot from choices where match_id = mid and kick = k and idx = sh;
      select choice into c_save from choices where match_id = mid and kick = k and idx = 1 - sh;
      if (c_shot is null or c_save is null) and now() < m.phase_until then return; end if;
      c_shot := coalesce(c_shot, jsonb_build_object('x', random() * 1.6 - 0.8, 'y', random() * 0.8, 'power', 0.5, 'auto', true));
      c_save := coalesce(c_save, jsonb_build_object('x', random() * 1.6 - 0.8, 'y', random() * 0.8, 'auto', true));
      r := _resolve(c_shot, c_save) || jsonb_build_object('shooter', sh, 'kick', k,
             'autoShot', coalesce((c_shot->>'auto')::boolean, false), 'autoSave', coalesce((c_save->>'auto')::boolean, false));
      w := _winner(m.kicks || jsonb_build_array(r));
      update matches set kicks = kicks || jsonb_build_array(r), winner = w, phase = 'reveal',
        phase_until = now() + make_interval(secs => _cfg('reveal_s')) where id = mid;
      return;
    elsif m.phase = 'reveal' then
      if now() < m.phase_until then return; end if;
      if m.winner is not null then perform _end_match(mid, m.winner, 'normal'); return; end if;
      update matches set phase = 'turn', phase_until = now() + make_interval(secs => _cfg('turn_s')) where id = mid;
      return;
    end if;
  end loop;
end $$;

create or replace function _leave_current(pid uuid) returns void
language plpgsql security definer set search_path = public as $$
declare m matches;
begin
  select mt.* into m from matches mt join players p on p.current_match = mt.id where p.id = pid;
  if m.id is not null and m.phase <> 'over' then
    perform _end_match(m.id, case when m.p0 = pid then 1 else 0 end, 'abandono');
  end if;
  update players set current_match = null where id = pid;
end $$;

-- ---------- Emparejamiento ----------
create or replace function _scope(p_filter text, p_queued timestamptz) returns text language sql stable as $$
  select case
    when p_filter = 'world' then 'world'
    when p_filter = 'country' and now() - p_queued < make_interval(secs => _cfg('widen_lang_s')) then 'country'
    when p_filter = 'country' and now() - p_queued < make_interval(secs => _cfg('widen_world_s')) then 'lang'
    when p_filter = 'lang' and now() - p_queued < make_interval(secs => _cfg('widen_world_s') - _cfg('widen_lang_s')) then 'lang'
    else 'world' end
$$;

create or replace function _accepts(p_scope text, a players, b players) returns boolean language sql immutable as $$
  select case p_scope when 'country' then a.country = b.country when 'lang' then a.lang = b.lang else true end
$$;

create or replace function _try_match() returns void
language plpgsql security definer set search_path = public as $$
declare qa record; qb record; found boolean;
begin
  lock table queue in share row exclusive mode;
  delete from queue q using players p where p.id = q.player_id
    and p.last_seen < now() - make_interval(secs => _cfg('queue_stale_s'));
  loop
    found := false;
    for qa in select q.*, p as pl from queue q join players p on p.id = q.player_id order by q.queued_at loop
      for qb in select q.*, p as pl from queue q join players p on p.id = q.player_id
                where q.queued_at >= qa.queued_at and q.player_id <> qa.player_id order by q.queued_at loop
        if _accepts(_scope(qa.filter, qa.queued_at), qa.pl, qb.pl) and _accepts(_scope(qb.filter, qb.queued_at), qb.pl, qa.pl) then
          perform _log('queue_wait', jsonb_build_object('ms', round(extract(epoch from now() - qa.queued_at) * 1000), 'filter', qa.filter));
          perform _log('queue_wait', jsonb_build_object('ms', round(extract(epoch from now() - qb.queued_at) * 1000), 'filter', qb.filter));
          perform _start_match(qa.player_id, qb.player_id, 'cola');
          found := true; exit;
        end if;
      end loop;
      exit when found;
    end loop;
    exit when not found;
  end loop;
end $$;

create or replace function _queue_status(pid uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare q queue; p players;
begin
  select * into p from players where id = pid;
  select * into q from queue where player_id = pid;
  return _counts() || jsonb_build_object(
    'inQueue', q.player_id is not null,
    'waited', case when q.player_id is null then 0 else round(extract(epoch from now() - q.queued_at) * 1000) end,
    'scope', case when q.player_id is null then null else _scope(q.filter, q.queued_at) end,
    'currentMatch', p.current_match);
end $$;

create or replace function queue_join(p_token uuid, p_filter text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform _touch(p_token);
  perform _leave_current(p_token);
  delete from challenges where host = p_token;
  insert into queue(player_id, filter, queued_at)
  values (p_token, case when p_filter in ('world', 'country', 'lang') then p_filter else 'world' end, now())
  on conflict (player_id) do update set filter = excluded.filter, queued_at = now();
  perform _try_match();
  return _queue_status(p_token);
end $$;

create or replace function queue_poll(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform _touch(p_token);
  perform _try_match();
  return _queue_status(p_token);
end $$;

create or replace function queue_cancel(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare q queue;
begin
  perform _touch(p_token);
  delete from queue where player_id = p_token returning * into q;
  if q.player_id is not null then
    perform _log('queue_cancel', jsonb_build_object('ms', round(extract(epoch from now() - q.queued_at) * 1000)));
  end if;
  return _counts();
end $$;

create or replace function lobby_poll(p_token uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform _touch(p_token);
  return _queue_status(p_token);
end $$;

-- ---------- Retos por enlace ----------
create or replace function challenge_create(p_token uuid) returns text
language plpgsql security definer set search_path = public as $$
declare c text;
begin
  perform _touch(p_token);
  perform _leave_current(p_token);
  delete from queue where player_id = p_token;
  delete from challenges where host = p_token;
  c := upper(substr(md5(random()::text || clock_timestamp()::text), 1, 6));
  insert into challenges(code, host) values (c, p_token);
  perform _log('challenge_create');
  return c;
end $$;

create or replace function challenge_join(p_token uuid, p_code text) returns uuid
language plpgsql security definer set search_path = public as $$
declare ch challenges; h players;
begin
  perform _touch(p_token);
  delete from challenges where code = upper(p_code) returning * into ch;
  if ch.code is null or ch.host = p_token then return null; end if;
  select * into h from players where id = ch.host;
  if h.last_seen < now() - make_interval(secs => _cfg('stale_s')) then return null; end if;
  perform _leave_current(p_token);
  perform _leave_current(ch.host);
  perform _log('challenge_join');
  return _start_match(ch.host, p_token, 'reto');
end $$;

-- ---------- Estado de la partida ----------
create or replace function match_state(p_token uuid, p_match uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare m matches; me int; o players; k int; opp_here boolean;
begin
  perform _touch(p_token);
  perform _advance(p_match);
  select * into m from matches where id = p_match;
  if m.id is null or p_token not in (m.p0, m.p1) then raise exception 'partida no encontrada'; end if;
  me := case when m.p0 = p_token then 0 else 1 end;
  select * into o from players where id = case when me = 0 then m.p1 else m.p0 end;
  k := jsonb_array_length(m.kicks);
  opp_here := o.current_match = m.id and o.last_seen > now() - make_interval(secs => _cfg('stale_s'));
  return jsonb_build_object(
    'id', m.id, 'you', me, 'origin', m.origin, 'firstShooter', m.first_shooter,
    'opponent', jsonb_build_object('name', o.name, 'country', o.country, 'lang', o.lang, 'avatar', o.avatar),
    'phase', m.phase,
    'msLeft', greatest(0, round(extract(epoch from (m.phase_until - now())) * 1000)),
    'kick', k,
    'role', case when m.phase = 'turn' then case when (m.first_shooter + k) % 2 = me then 'shooter' else 'keeper' end end,
    'mySent', exists(select 1 from choices where match_id = m.id and kick = k and idx = me),
    'oppSent', exists(select 1 from choices where match_id = m.id and kick = k and idx = 1 - me),
    'kicks', m.kicks,
    'score', to_jsonb(_score(m.kicks)),
    'winner', case when m.phase = 'over' then m.winner end,
    'reason', m.reason,
    'rematch', to_jsonb(m.rematch),
    'nextMatch', m.next_match,
    'opponentHere', opp_here);
end $$;

create or replace function submit_choice(p_token uuid, p_match uuid, p_kick int, p_choice jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare m matches; me int; clean jsonb;
begin
  perform _touch(p_token);
  perform _advance(p_match);
  select * into m from matches where id = p_match;
  if m.id is null or p_token not in (m.p0, m.p1) then raise exception 'partida no encontrada'; end if;
  me := case when m.p0 = p_token then 0 else 1 end;
  if m.phase = 'turn' and p_kick = jsonb_array_length(m.kicks) then
    clean := jsonb_build_object('x', _num(p_choice, 'x', 0, -1.3, 1.3), 'y', _num(p_choice, 'y', 0.3, 0, 1.3),
                                'power', _num(p_choice, 'power', 0.5, 0, 1));
    insert into choices(match_id, kick, idx, choice) values (p_match, p_kick, me, clean) on conflict do nothing;
  end if;
  return match_state(p_token, p_match);
end $$;

create or replace function rematch(p_token uuid, p_match uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare m matches; me int; nid uuid; c0 uuid; c1 uuid;
begin
  perform _touch(p_token);
  select * into m from matches where id = p_match for update;
  if m.id is null or p_token not in (m.p0, m.p1) or m.phase <> 'over' then return null; end if;
  me := case when m.p0 = p_token then 0 else 1 end;
  if not (me = any(m.rematch)) then
    update matches set rematch = rematch || me where id = p_match returning * into m;
    perform _log('rematch_request', jsonb_build_object('matchId', p_match));
  end if;
  select current_match into c0 from players where id = m.p0;
  select current_match into c1 from players where id = m.p1;
  if array_length(m.rematch, 1) = 2 and m.next_match is null and c0 = m.id and c1 = m.id then
    nid := _start_match(m.p0, m.p1, 'revancha');
    update matches set next_match = nid where id = p_match;
    perform _log('rematch_accepted', jsonb_build_object('matchId', p_match));
  end if;
  return match_state(p_token, p_match);
end $$;

create or replace function leave_match(p_token uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform _touch(p_token);
  perform _leave_current(p_token);
end $$;

create or replace function feedback(p_token uuid, p_fun int, p_comment text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform _touch(p_token);
  perform _log('feedback', jsonb_build_object('fun', greatest(1, least(5, coalesce(p_fun, 3))), 'comment', left(coalesce(p_comment, ''), 500)));
end $$;

-- ---------- Métricas de la fase 0 ----------
create or replace function stats() returns jsonb
language sql security definer set search_path = public as $$
  with ends as (select data from events where type = 'match_end'),
       normal as (select data from ends where data->>'reason' = 'normal'),
       waits as (select (data->>'ms')::float as ms from events where type = 'queue_wait'),
       fb as (select data from events where type = 'feedback')
  select jsonb_build_object(
    'jugadoresConectados', (_counts()->>'online')::int,
    'buscandoAhora', (_counts()->>'searching')::int,
    'partidasTerminadas', (select count(*) from normal),
    'partidasAbandonadas', (select count(*) from ends) - (select count(*) from normal),
    'duracionMediaSeg', (select round((avg((data->>'durationMs')::float) / 1000)::numeric, 1) from normal),
    'esperaMedianaSeg', (select round((percentile_cont(0.5) within group (order by ms) / 1000)::numeric, 1) from waits),
    'esperaP90Seg', (select round((percentile_cont(0.9) within group (order by ms) / 1000)::numeric, 1) from waits),
    'tasaPideRevancha', (select case when count(*) = 0 then null else round(((select count(*) from events where type = 'rematch_request')::numeric / (count(*) * 2)), 2) end from normal),
    'revanchasJugadas', (select count(*) from events where type = 'rematch_accepted'),
    'retosPorEnlaceCreados', (select count(*) from events where type = 'challenge_create'),
    'retosPorEnlaceJugados', (select count(*) from events where type = 'challenge_join'),
    'diversionMedia1a5', (select round(avg((data->>'fun')::numeric), 2) from fb),
    'valoraciones', (select count(*) from fb),
    'comentarios', (select coalesce(jsonb_agg(c), '[]') from (select data->>'comment' c from fb where data->>'comment' <> '' order by c desc limit 20) x)
  )
$$;

-- ---------- Permisos: el navegador solo puede llamar a estas funciones ----------
revoke all on all tables in schema public from anon, authenticated;
revoke all on all functions in schema public from public, anon, authenticated;
grant execute on function hello(uuid, text, text, text, jsonb), lobby_poll(uuid), queue_join(uuid, text),
  queue_poll(uuid), queue_cancel(uuid), challenge_create(uuid), challenge_join(uuid, text),
  match_state(uuid, uuid), submit_choice(uuid, uuid, int, jsonb), rematch(uuid, uuid),
  leave_match(uuid), feedback(uuid, int, text), stats() to anon, authenticated;
