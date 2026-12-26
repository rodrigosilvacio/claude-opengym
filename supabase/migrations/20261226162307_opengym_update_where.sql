-- Supabase refuses an UPDATE without a WHERE clause that comes through its API (safeupdate).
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
    wake_at = case when prev = p_since then w else least(wake_at, w) end
    where id;
  return json_build_object('ok', true, 'v', nv, 'prev', prev, 'm', (extract(epoch from t) * 1000)::bigint);
end $$;
create or replace function opengym.tick() returns void language plpgsql security definer set search_path = '' as $$
declare m opengym.meta;
begin
  select * into m from opengym.meta;
  if m.tick_url is null then return; end if;       -- the function has not run yet
  if not (coalesce(m.wake_at <= now(), false) or m.last_tick is null or m.last_tick < now() - interval '58 seconds') then return; end if;
  update opengym.meta set last_tick = now(), wake_at = case when wake_at <= now() then null else wake_at end where id;
  perform net.http_post(url := m.tick_url, body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'X-OpenGym-Tick', m.tick_secret),
    timeout_milliseconds := 60000);
end $$;
