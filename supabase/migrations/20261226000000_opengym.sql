-- openGym on Supabase: the server's files as rows, and the clock that wakes it.
--
-- Nothing here is readable by a browser. The tables live in a schema PostgREST does not serve, row
-- level security is on with no policy, and the four functions run only for the service role, which
-- only the edge function holds. Who may see what is decided by the server's own code (api/), the
-- same code a Docker instance runs.

create schema if not exists opengym;
revoke all on schema opengym from public, anon, authenticated;

create table if not exists opengym.files (
  path       text primary key,
  body       text,                       -- null for a file whose bytes are in Storage, or a deleted one
  size       bigint not null default 0,
  version    bigint not null,
  lazy       boolean not null default false,  -- sent only to an isolate that asks for it
  object     text,                       -- its object in the `opengym` bucket (photos, videos)
  deleted    boolean not null default false,  -- kept a while, so running isolates learn of it
  updated_at timestamptz not null default clock_timestamp()
);
create index if not exists files_version on opengym.files (version);

create table if not exists opengym.meta (
  id          boolean primary key default true check (id),
  version     bigint not null default 0,
  tick_secret text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  tick_url    text,
  wake_at     timestamptz,               -- the earliest thing owed (a rest timer, a webhook retry)
  last_tick   timestamptz,
  lease_until timestamptz
);
insert into opengym.meta (id) values (true) on conflict do nothing;

alter table opengym.files enable row level security;
alter table opengym.meta enable row level security;

-- What changed since version p_since, plus the files named in p_need whatever their version. The
-- body of a lazy file comes along only when it is in p_need or p_have.
create or replace function public.opengym_pull(p_since bigint, p_need text[] default '{}', p_have text[] default '{}')
returns json language sql stable security definer set search_path = '' as $$
  select json_build_object(
    'v', m.version, 'tick', m.tick_secret, 'url', m.tick_url,
    'wake', (extract(epoch from m.wake_at) * 1000)::bigint,
    'files', coalesce((
      select json_agg(json_build_object(
        'p', f.path, 'v', f.version, 's', f.size, 'l', f.lazy, 'o', f.object, 'd', f.deleted,
        'm', (extract(epoch from f.updated_at) * 1000)::bigint,
        'b', case when not f.lazy or f.path = any(p_need) or f.path = any(p_have) then f.body end))
      from opengym.files f
      where (f.version > p_since and not (p_since = 0 and f.deleted)) or (f.path = any(p_need) and not f.deleted)), '[]'::json))
  from opengym.meta m;
$$;

-- All of p_changes or none. Each is {p path, v the version it was made from (0: a new file), b body,
-- s size, l lazy, o object, d deleted, a append, x whatever the version}. A file somebody else changed in between is a
-- conflict: nothing is written, and the caller reads again and repeats its work.
create or replace function public.opengym_commit(p_since bigint, p_changes json, p_wake bigint default null, p_url text default null)
returns json language plpgsql security definer set search_path = '' as $$
declare
  prev bigint; nv bigint; t timestamptz; bad text[]; w timestamptz := to_timestamp(p_wake / 1000.0);
begin
  select version into prev from opengym.meta for update;     -- one commit at a time
  t := clock_timestamp();
  select array_agg(c.p) into bad
    from json_to_recordset(p_changes) as c(p text, v bigint, x boolean)
    left join opengym.files f on f.path = c.p and not f.deleted
    where not coalesce(c.x, false) and coalesce(f.version, 0) <> c.v;
  if bad is not null then return json_build_object('ok', false, 'conflict', to_json(bad)); end if;
  nv := prev;
  if json_array_length(p_changes) > 0 then
    nv := prev + 1;
    insert into opengym.files as f (path, body, size, version, lazy, object, deleted, updated_at)
      select c.p, case when c.d then null else c.b end, coalesce(c.s, 0), nv, coalesce(c.l, false), c.o, coalesce(c.d, false), t
      from json_to_recordset(p_changes) as c(p text, b text, s bigint, l boolean, o text, d boolean, a boolean)
      on conflict (path) do update set
        body = case when exists (select 1 from json_to_recordset(p_changes) as z(p text, a boolean) where z.p = excluded.path and z.a)
                    then f.body || excluded.body else excluded.body end,
        size = excluded.size, version = nv, lazy = excluded.lazy, object = excluded.object,
        deleted = excluded.deleted, updated_at = t;
  end if;
  -- An isolate that had seen everything knows the whole truth about what is owed; one that had not
  -- may only bring it forward.
  update opengym.meta set version = nv, tick_url = coalesce(p_url, tick_url),
    wake_at = case when prev = p_since then w else least(wake_at, w) end;
  return json_build_object('ok', true, 'v', nv, 'prev', prev, 'm', (extract(epoch from t) * 1000)::bigint);
end $$;

-- One tick at a time. True when the caller may run it.
create or replace function public.opengym_lease(p_seconds int)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update opengym.meta set lease_until = case when p_seconds > 0 then clock_timestamp() + make_interval(secs => p_seconds) end
    where p_seconds = 0 or lease_until is null or lease_until < clock_timestamp();
  return found;
end $$;

revoke all on function public.opengym_pull(bigint, text[], text[]) from public, anon, authenticated;
revoke all on function public.opengym_commit(bigint, json, bigint, text) from public, anon, authenticated;
revoke all on function public.opengym_lease(int) from public, anon, authenticated;
grant execute on function public.opengym_pull(bigint, text[], text[]) to service_role;
grant execute on function public.opengym_commit(bigint, json, bigint, text) to service_role;
grant execute on function public.opengym_lease(int) to service_role;

-- Photos, GIFs, videos and sounds. Private: the edge function reads them for whoever may see them.
insert into storage.buckets (id, name, public) values ('opengym', 'opengym', false) on conflict (id) do nothing;

-- The clock. Every five seconds plain SQL looks whether anything is due; the function is called only
-- then, and once a minute for the reminders.
create extension if not exists pg_net;
create extension if not exists pg_cron;

create or replace function opengym.tick() returns void language plpgsql security definer set search_path = '' as $$
declare m opengym.meta;
begin
  select * into m from opengym.meta;
  if m.tick_url is null then return; end if;       -- the function has not run yet
  if not (coalesce(m.wake_at <= now(), false) or m.last_tick is null or m.last_tick < now() - interval '58 seconds') then return; end if;
  update opengym.meta set last_tick = now(), wake_at = case when wake_at <= now() then null else wake_at end;
  perform net.http_post(url := m.tick_url, body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'X-OpenGym-Tick', m.tick_secret),
    timeout_milliseconds := 60000);
end $$;
create or replace function opengym.housekeeping() returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from opengym.files where deleted and updated_at < now() - interval '2 days';
  -- Only this app's own runs: the project may have other jobs, and their history is not ours.
  delete from cron.job_run_details d using cron.job j
    where d.jobid = j.jobid and j.jobname like 'opengym-%' and d.end_time < now() - interval '1 day';
end $$;
revoke all on function opengym.tick() from public, anon, authenticated;
revoke all on function opengym.housekeeping() from public, anon, authenticated;

select cron.schedule('opengym-tick', '5 seconds', 'select opengym.tick()');
select cron.schedule('opengym-housekeeping', '17 4 * * *', 'select opengym.housekeeping()');
