-- Caltech airport carpool: database setup
--
-- BEFORE RUNNING: change the two codes in the INSERT below.
--   access code: what students type to enter the app
--   admin code:  what you type in the Admin tab
-- Then paste this whole file into the Supabase SQL editor and run it.
--
-- Safe to re-run: tables and data are kept, functions are replaced.
-- To change a code later, run:
--   update app_config set access_code = 'new-code' where id = 1;
--   update app_config set admin_code  = 'new-code' where id = 1;
--
-- Security model: every table has row level security turned on with no
-- policies, so the public key cannot read or write any table directly.
-- The only way in is through the functions at the bottom, and each one
-- checks the access code (or admin code) before doing anything.

-- ---------------------------------------------------------------- tables

create table if not exists app_config (
  id          int primary key default 1 check (id = 1),
  access_code text not null,
  admin_code  text not null
);

insert into app_config (id, access_code, admin_code)
values (1, 'CHANGE-ME-ACCESS', 'CHANGE-ME-ADMIN')
on conflict (id) do nothing;

create table if not exists code_failures (
  id bigserial primary key,
  ip text not null,
  at timestamptz not null default now()
);
create index if not exists code_failures_ip_at on code_failures (ip, at);

create table if not exists sessions (
  id         uuid primary key default gen_random_uuid(),
  name       text not null unique check (char_length(name) between 1 and 80),
  start_date date,
  end_date   date,
  is_active  boolean not null default false,
  created_at timestamptz not null default now(),
  check (start_date is null or end_date is null or start_date <= end_date)
);
create unique index if not exists one_active_session on sessions (is_active) where is_active;

create table if not exists entries (
  id            uuid primary key default gen_random_uuid(),
  session_id    uuid not null references sessions(id) on delete cascade,
  direction     text not null check (direction in ('to_airport', 'to_campus')),
  name          text not null check (char_length(name) between 1 and 60),
  email         text not null check (email ~ '^[a-z0-9._%+-]+@([a-z0-9-]+\.)*caltech\.edu$'),
  phone         text check (phone ~ '^\+[0-9]{10,15}$'),
  class_year    int  not null check (class_year between 2020 and 2100),
  house         text not null check (house in
                  ('Avery','Blacker','Dabney','Fleming','Lloyd','Page','Ricketts','Venerable','Other')),
  airport       text not null check (airport in ('LAX', 'BUR', 'ONT')),
  flight_date   date not null,
  flight_time   time not null,
  wait_minutes  int  not null check (wait_minutes between 0 and 240),
  luggage       text[] not null default '{}',
  luggage_other text check (luggage_other is null or char_length(luggage_other) <= 60),
  edit_token    text not null default
                  replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''),
  created_at    timestamptz not null default now(),
  check (luggage <@ array['backpack', 'carryon', 'checked', 'other'])
);
create index if not exists entries_session on entries (session_id);

-- Phone is optional. This line upgrades databases created before that change.
alter table entries alter column phone drop not null;

-- Winter break is happening now, so seed one active session. You can add
-- dates or make new sessions from the Admin tab.
insert into sessions (name, is_active)
select 'Winter Break 2026', true
where not exists (select 1 from sessions);

-- Lock the tables: no direct access with the public key.
alter table app_config    enable row level security;
alter table code_failures enable row level security;
alter table sessions      enable row level security;
alter table entries       enable row level security;
revoke all on table app_config, code_failures, sessions, entries from anon, authenticated;

-- --------------------------------------------------------------- helpers
-- Helpers are not callable from the browser (execute revoked below).

create or replace function _client_ip() returns text
language sql stable set search_path = public as $$
  select coalesce(
    nullif(btrim(h->>'cf-connecting-ip'), ''),
    nullif(btrim(h->>'x-real-ip'), ''),
    nullif(btrim(split_part(coalesce(h->>'x-forwarded-for', ''), ',', 1)), ''),
    'unknown')
  from (select nullif(current_setting('request.headers', true), '')::json as h) q
$$;

create or replace function _norm_phone(p text) returns text
language plpgsql immutable set search_path = public as $$
declare v text := regexp_replace(coalesce(p, ''), '[\s\-\.\(\)]', '', 'g');
begin
  if v ~ '^[0-9]{10}$' then return '+1' || v; end if;
  if v ~ '^1[0-9]{10}$' then return '+' || v; end if;
  if v ~ '^\+[0-9]{10,15}$' then return v; end if;
  return null;
end $$;

-- Returns 'ok', 'invalid', 'throttled' or 'not_configured'.
-- Failed attempts are logged per IP; 15 failures in 10 minutes blocks that IP.
create or replace function _check_code(p_code text, p_kind text) returns text
language plpgsql security definer set search_path = public as $$
declare
  cfg   app_config;
  v_ip  text := _client_ip();
  fails int;
  good  boolean;
begin
  select * into cfg from app_config where id = 1;
  if cfg.id is null
     or cfg.access_code like 'CHANGE-ME%'
     or cfg.admin_code like 'CHANGE-ME%' then
    return 'not_configured';
  end if;

  select count(*) into fails from code_failures
   where ip = v_ip and at > now() - interval '10 minutes';
  if fails >= 15 then return 'throttled'; end if;

  if p_kind = 'admin' then
    good := p_code is not null and p_code = cfg.admin_code;
  else
    good := p_code is not null and p_code = cfg.access_code;
  end if;

  if not good then
    delete from code_failures where at < now() - interval '1 day';
    insert into code_failures (ip) values (v_ip);
    return 'invalid';
  end if;
  return 'ok';
end $$;

create or replace function _active_session() returns sessions
language sql stable security definer set search_path = public as $$
  select s from sessions s where s.is_active limit 1
$$;

create or replace function _entries_json(p_session uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(to_jsonb(x) order by x.flight_date, x.flight_time, x.created_at), '[]'::jsonb)
  from (
    select id, session_id, direction, name, email, phone, class_year, house, airport,
           flight_date, to_char(flight_time, 'HH24:MI') as flight_time,
           wait_minutes, luggage, luggage_other, created_at
    from entries
    where session_id = p_session
  ) x
$$;

-- Validates and normalizes one entry. Returns {"error": "..."} or the clean fields.
create or replace function _clean_entry(p jsonb, s sessions) returns jsonb
language plpgsql stable set search_path = public as $$
declare
  v_name  text := btrim(coalesce(p->>'name', ''));
  v_email text := lower(btrim(coalesce(p->>'email', '')));
  v_phone text := _norm_phone(nullif(btrim(coalesce(p->>'phone', '')), ''));
  v_class int  := (p->>'class_year')::int;
  v_house text := p->>'house';
  v_air   text := p->>'airport';
  v_date  date := (p->>'flight_date')::date;
  v_time  time := (p->>'flight_time')::time;
  v_wait  int  := (p->>'wait_minutes')::int;
  v_lug   text[];
  v_other text := nullif(btrim(coalesce(p->>'luggage_other', '')), '');
  v_lo    date := coalesce(s.start_date, current_date - 1);
  v_hi    date := coalesce(s.end_date, current_date + 400);
begin
  if char_length(v_name) not between 1 and 60 then return jsonb_build_object('error', 'invalid_name'); end if;
  if v_email !~ '^[a-z0-9._%+-]+@([a-z0-9-]+\.)*caltech\.edu$' then return jsonb_build_object('error', 'invalid_email'); end if;
  if v_phone is null and btrim(coalesce(p->>'phone', '')) <> '' then
    return jsonb_build_object('error', 'invalid_phone');
  end if;
  if v_class not between 2020 and 2100 then return jsonb_build_object('error', 'invalid_class'); end if;
  if v_house is null or v_house not in ('Avery','Blacker','Dabney','Fleming','Lloyd','Page','Ricketts','Venerable','Other') then
    return jsonb_build_object('error', 'invalid_house');
  end if;
  if v_air is null or v_air not in ('LAX', 'BUR', 'ONT') then return jsonb_build_object('error', 'invalid_airport'); end if;
  if v_date < v_lo or v_date > v_hi then return jsonb_build_object('error', 'date_out_of_range'); end if;
  if v_wait not between 0 and 240 then return jsonb_build_object('error', 'invalid_wait'); end if;

  select coalesce(array_agg(distinct t.x), '{}') into v_lug
    from jsonb_array_elements_text(coalesce(p->'luggage', '[]'::jsonb)) as t(x);
  if not (v_lug <@ array['backpack', 'carryon', 'checked', 'other']) then
    return jsonb_build_object('error', 'invalid_luggage');
  end if;
  if not ('other' = any(v_lug)) then v_other := null; end if;
  if v_other is not null and char_length(v_other) > 60 then
    return jsonb_build_object('error', 'invalid_luggage');
  end if;

  return jsonb_build_object(
    'name', v_name, 'email', v_email, 'phone', v_phone, 'class_year', v_class,
    'house', v_house, 'airport', v_air, 'flight_date', v_date, 'flight_time', v_time,
    'wait_minutes', v_wait, 'luggage', to_jsonb(v_lug), 'luggage_other', to_jsonb(v_other));
end $$;

revoke all on function _client_ip()                  from public, anon, authenticated;
revoke all on function _norm_phone(text)             from public, anon, authenticated;
revoke all on function _check_code(text, text)       from public, anon, authenticated;
revoke all on function _active_session()             from public, anon, authenticated;
revoke all on function _entries_json(uuid)           from public, anon, authenticated;
revoke all on function _clean_entry(jsonb, sessions) from public, anon, authenticated;

-- ------------------------------------------------- functions for students
-- Every function returns jsonb. Failures look like {"error": "<code>"}.

create or replace function verify_code(p_code text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := _check_code(p_code, 'access'); s sessions := _active_session();
begin
  if r <> 'ok' then return jsonb_build_object('error', r); end if;
  return jsonb_build_object('ok', true, 'session',
    case when s.id is null then null
         else jsonb_build_object('id', s.id, 'name', s.name,
                                 'start_date', s.start_date, 'end_date', s.end_date) end);
end $$;

create or replace function list_entries(p_code text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := _check_code(p_code, 'access'); s sessions := _active_session();
begin
  if r <> 'ok' then return jsonb_build_object('error', r); end if;
  if s.id is null then return jsonb_build_object('error', 'no_session'); end if;
  return jsonb_build_object('entries', _entries_json(s.id));
end $$;

create or replace function submit_entry(p_code text, p_entry jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r text := _check_code(p_code, 'access');
  s sessions := _active_session();
  c jsonb; v_dir text := p_entry->>'direction'; v_id uuid; v_token text;
begin
  if r <> 'ok' then return jsonb_build_object('error', r); end if;
  if s.id is null then return jsonb_build_object('error', 'no_session'); end if;
  if v_dir is null or v_dir not in ('to_airport', 'to_campus') then
    return jsonb_build_object('error', 'invalid_direction');
  end if;
  c := _clean_entry(p_entry, s);
  if c ? 'error' then return c; end if;
  if (select count(*) from entries
       where session_id = s.id and direction = v_dir and email = c->>'email') >= 4 then
    return jsonb_build_object('error', 'too_many_entries');
  end if;

  insert into entries (session_id, direction, name, email, phone, class_year, house, airport,
                       flight_date, flight_time, wait_minutes, luggage, luggage_other)
  values (s.id, v_dir, c->>'name', c->>'email', c->>'phone', (c->>'class_year')::int,
          c->>'house', c->>'airport', (c->>'flight_date')::date, (c->>'flight_time')::time,
          (c->>'wait_minutes')::int,
          array(select jsonb_array_elements_text(c->'luggage')),
          c->>'luggage_other')
  returning id, edit_token into v_id, v_token;

  return jsonb_build_object('id', v_id, 'edit_token', v_token);
exception when others then
  return jsonb_build_object('error', 'invalid_input', 'detail', sqlerrm);
end $$;

create or replace function update_entry(p_code text, p_id uuid, p_token text, p_entry jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r text := _check_code(p_code, 'access');
  s sessions := _active_session();
  c jsonb; v_n int;
begin
  if r <> 'ok' then return jsonb_build_object('error', r); end if;
  if s.id is null then return jsonb_build_object('error', 'no_session'); end if;
  c := _clean_entry(p_entry, s);
  if c ? 'error' then return c; end if;

  update entries set
    name = c->>'name', email = c->>'email', phone = c->>'phone',
    class_year = (c->>'class_year')::int, house = c->>'house', airport = c->>'airport',
    flight_date = (c->>'flight_date')::date, flight_time = (c->>'flight_time')::time,
    wait_minutes = (c->>'wait_minutes')::int,
    luggage = array(select jsonb_array_elements_text(c->'luggage')),
    luggage_other = c->>'luggage_other'
  where id = p_id and edit_token = p_token and session_id = s.id;
  get diagnostics v_n = row_count;
  if v_n = 0 then return jsonb_build_object('error', 'not_found'); end if;
  return jsonb_build_object('ok', true);
exception when others then
  return jsonb_build_object('error', 'invalid_input', 'detail', sqlerrm);
end $$;

create or replace function delete_entry(p_code text, p_id uuid, p_token text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := _check_code(p_code, 'access'); s sessions := _active_session(); v_n int;
begin
  if r <> 'ok' then return jsonb_build_object('error', r); end if;
  if s.id is null then return jsonb_build_object('error', 'no_session'); end if;
  delete from entries where id = p_id and edit_token = p_token and session_id = s.id;
  get diagnostics v_n = row_count;
  if v_n = 0 then return jsonb_build_object('error', 'not_found'); end if;
  return jsonb_build_object('ok', true);
end $$;

-- ------------------------------------------------------ admin functions

create or replace function admin_login(p_admin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := _check_code(p_admin, 'admin');
begin
  if r <> 'ok' then return jsonb_build_object('error', r); end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function admin_list_sessions(p_admin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := _check_code(p_admin, 'admin');
begin
  if r <> 'ok' then return jsonb_build_object('error', r); end if;
  return jsonb_build_object('sessions', (
    select coalesce(jsonb_agg(to_jsonb(x) order by x.created_at desc), '[]'::jsonb)
    from (
      select s.id, s.name, s.start_date, s.end_date, s.is_active, s.created_at,
             (select count(*) from entries e where e.session_id = s.id) as entry_count
      from sessions s
    ) x));
end $$;

create or replace function admin_create_session(
  p_admin text, p_name text, p_start date, p_end date, p_make_active boolean
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := _check_code(p_admin, 'admin'); v_id uuid;
begin
  if r <> 'ok' then return jsonb_build_object('error', r); end if;
  if p_make_active then update sessions set is_active = false where is_active; end if;
  insert into sessions (name, start_date, end_date, is_active)
  values (btrim(p_name), p_start, p_end, coalesce(p_make_active, false))
  returning id into v_id;
  return jsonb_build_object('id', v_id);
exception
  when unique_violation then return jsonb_build_object('error', 'duplicate_name');
  when others then return jsonb_build_object('error', 'invalid_input', 'detail', sqlerrm);
end $$;

create or replace function admin_set_active(p_admin text, p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := _check_code(p_admin, 'admin');
begin
  if r <> 'ok' then return jsonb_build_object('error', r); end if;
  if not exists (select 1 from sessions where id = p_id) then
    return jsonb_build_object('error', 'not_found');
  end if;
  update sessions set is_active = false where is_active;
  update sessions set is_active = true where id = p_id;
  return jsonb_build_object('ok', true);
end $$;

create or replace function admin_delete_session(p_admin text, p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := _check_code(p_admin, 'admin');
begin
  if r <> 'ok' then return jsonb_build_object('error', r); end if;
  delete from sessions where id = p_id;
  return jsonb_build_object('ok', true);
end $$;

create or replace function admin_list_entries(p_admin text, p_session uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := _check_code(p_admin, 'admin');
begin
  if r <> 'ok' then return jsonb_build_object('error', r); end if;
  return jsonb_build_object('entries', _entries_json(p_session));
end $$;

create or replace function admin_delete_entry(p_admin text, p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r text := _check_code(p_admin, 'admin');
begin
  if r <> 'ok' then return jsonb_build_object('error', r); end if;
  delete from entries where id = p_id;
  return jsonb_build_object('ok', true);
end $$;

-- Make sure the browser's public key can call the public functions.
grant execute on function
  verify_code(text), list_entries(text), submit_entry(text, jsonb),
  update_entry(text, uuid, text, jsonb), delete_entry(text, uuid, text),
  admin_login(text), admin_list_sessions(text),
  admin_create_session(text, text, date, date, boolean),
  admin_set_active(text, uuid), admin_delete_session(text, uuid),
  admin_list_entries(text, uuid), admin_delete_entry(text, uuid)
to anon, authenticated;
