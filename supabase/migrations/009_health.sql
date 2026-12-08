-- Shelf Analyst: health (phase 7).
-- The "Shelf Analyst | Health" workflow tells the owner in Slack when something
-- needs them, without ever sending a report with stale numbers:
--
--   data_late        the data hasn't reached store-local yesterday by the "Data late
--                    after" hour. Posted once a day; the thread gets a reply when the
--                    data is back (and the held reports went out) or the day ended
--                    without it.
--   report_failed    a scheduled report gave up after 3 failed attempts.
--   workflow_failed  a Shelf Analyst workflow crashed (n8n's Error Trigger). One
--                    message per workflow per store day, updated with a count.
--
-- health_findings() only reads; health_check() opens and closes incidents and
-- returns what to post; health_posted() records what Slack said.

create table if not exists shelf.health_incidents (
  id              bigint generated always as identity primary key,
  kind            text        not null check (kind in ('data_late', 'report_failed', 'workflow_failed')),
  key             text        not null default '',   -- report kind or workflow name
  store_day       date        not null,              -- store day it happened on (report date for report_failed)
  status          text        not null default 'open' check (status in ('open', 'resolved')),
  outcome         text,                              -- data_late: back | skipped
  count           integer     not null default 1,
  first_at        timestamptz not null default now(),
  last_at         timestamptz not null default now(),
  resolved_at     timestamptz,
  detail          jsonb       not null default '{}'::jsonb,
  slack_channel   text,
  slack_ts        text,
  post_attempts   integer     not null default 0,
  post_error      text,
  reply_ts        text,
  reply_attempts  integer     not null default 0
);

create unique index if not exists health_incidents_once
  on shelf.health_incidents (kind, key, store_day);

alter table shelf.health_incidents enable row level security;

-- ---------------------------------------------------------------- health_findings

-- How the data stands right now (or at p_local, a store-local time, for test runs).
-- Held reports count as waiting while they can still go out: the daily pulse and
-- alerts for yesterday, and a weekly report up to 2 days after its report day.
create or replace function shelf.health_findings(p_late_hour integer default 6, p_local timestamp default null)
returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  v_tz       text := store_tz();
  v_local    timestamp := coalesce(p_local, now() at time zone store_tz());
  v_day      date := v_local::date;
  v_hour     integer := extract(hour from v_local)::integer;
  v_s        store_settings;
  v_expected date := v_local::date - 1;
  v_waiting  jsonb;
  v_sync     jsonb;
begin
  select * into v_s from store_settings where id = 1;

  select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'kind', r.kind, 'report_date', r.report_date)
                            order by r.report_date, r.kind), '[]'::jsonb)
  into v_waiting
  from report_runs r
  where not r.manual and r.status = 'held'
    and ((r.kind in ('daily_pulse', 'alerts') and r.report_date = v_day - 1)
      or (r.kind = 'weekly_report' and r.report_date + 7 between v_day - 2 and v_day));

  select jsonb_build_object(
           'status', x.status,
           'started', to_char(x.started_at at time zone v_tz, 'YYYY-MM-DD HH24:MI'),
           'error', x.detail ->> 'error')
  into v_sync
  from (select * from sync_runs order by id desc limit 1) x;

  return jsonb_build_object(
    'store', jsonb_build_object('name', v_s.shop_name, 'timezone', v_tz, 'currency', v_s.currency,
                                'data_through', v_s.data_through),
    'local_date', v_day,
    'local_hour', v_hour,
    'local_time', to_char(v_local, 'YYYY-MM-DD HH24:MI'),
    'late_hour', p_late_hour,
    'expected_through', v_expected,
    'days_behind', case when v_s.data_through is null then null else greatest(v_expected - v_s.data_through, 0) end,
    'late', (v_s.data_through is null or v_s.data_through < v_expected) and v_hour >= p_late_hour,
    'waiting', v_waiting,
    'last_sync', v_sync
  );
end $$;

-- ---------------------------------------------------------------- health_check

-- Opens today's data_late incident, closes earlier ones (data back, or the day
-- ended without it), records reports that gave up, and returns what to post.
-- Returns { findings, to_post: [...], to_reply: [...] }.
create or replace function shelf.health_check(p_late_hour integer default 6, p_local timestamp default null)
returns jsonb
language plpgsql volatile
set search_path = shelf, pg_temp
as $$
declare
  f          jsonb := health_findings(p_late_hour, p_local);
  v_day      date := (f ->> 'local_date')::date;
  v_through  date := (f -> 'store' ->> 'data_through')::date;
  v_waiting  bigint[];
  v_ids      bigint[];
  v_outcome  text;
  v_affected jsonb;
  i          health_incidents;
begin
  select coalesce(array_agg((w ->> 'id')::bigint), '{}') into v_waiting from jsonb_array_elements(f -> 'waiting') w;

  lock table health_incidents in exclusive mode;

  -- Earlier data_late incidents: back, skipped, or still waiting.
  for i in select * from health_incidents where kind = 'data_late' and status = 'open' order by store_day loop
    v_ids := array(select distinct x from unnest(
               array(select (jsonb_array_elements_text(coalesce(i.detail -> 'waited', '[]'::jsonb)))::bigint) || v_waiting) x);
    if v_through is not null and v_through >= i.store_day - 1 and cardinality(v_waiting) = 0 then
      v_outcome := 'back';
    elsif v_day > i.store_day then
      v_outcome := 'skipped';
    else
      update health_incidents set detail = detail || jsonb_build_object('waited', to_jsonb(v_ids)), last_at = now()
      where id = i.id;
      continue;
    end if;

    select coalesce(jsonb_agg(jsonb_build_object(
             'kind', r.kind, 'report_date', r.report_date, 'status', r.status,
             'still_waiting', r.id = any (v_waiting)) order by r.report_date, r.kind), '[]'::jsonb)
    into v_affected
    from report_runs r
    where not r.manual
      and (r.id = any (v_ids) or (r.kind in ('daily_pulse', 'alerts') and r.report_date = i.store_day - 1));

    update health_incidents
    set status = 'resolved', outcome = v_outcome, resolved_at = now(), last_at = now(),
        detail = detail || jsonb_build_object('waited', to_jsonb(v_ids), 'affected', v_affected,
                                              'data_through_at_end', v_through)
    where id = i.id;
  end loop;

  -- Today's.
  if (f ->> 'late')::boolean then
    insert into health_incidents (kind, key, store_day, detail)
    values ('data_late', '', v_day, jsonb_build_object(
      'data_through', v_through, 'expected_through', f -> 'expected_through', 'waited', to_jsonb(v_waiting)))
    on conflict (kind, key, store_day) do update
      set detail = health_incidents.detail || jsonb_build_object('waited', (
            select coalesce(jsonb_agg(distinct x), '[]'::jsonb)
            from jsonb_array_elements(coalesce(health_incidents.detail -> 'waited', '[]'::jsonb) || to_jsonb(v_waiting)) x)),
          last_at = now()
      where health_incidents.status = 'open';
  end if;

  -- Reports that gave up (recent ones only, so a first deploy doesn't dig up old history).
  insert into health_incidents (kind, key, store_day, status, detail)
  select 'report_failed', r.kind, r.report_date, 'resolved',
         jsonb_build_object('attempts', r.attempts, 'error', left(r.detail ->> 'error', 300))
  from report_runs r
  where not r.manual and r.status = 'failed' and r.attempts >= 3 and r.finished_at > now() - interval '2 days'
  on conflict (kind, key, store_day) do nothing;

  return jsonb_build_object(
    'findings', f,
    'to_post', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'id', h.id, 'kind', h.kind, 'key', h.key, 'store_day', h.store_day, 'detail', h.detail)
             order by h.id), '[]'::jsonb)
      from health_incidents h
      where h.slack_ts is null and h.post_attempts < 3
        and ((h.kind = 'data_late' and h.status = 'open')
          or (h.kind = 'report_failed' and h.first_at > now() - interval '2 days'))),
    'to_reply', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'id', h.id, 'store_day', h.store_day, 'outcome', h.outcome, 'detail', h.detail,
               'slack_channel', h.slack_channel, 'slack_ts', h.slack_ts)
             order by h.id), '[]'::jsonb)
      from health_incidents h
      where h.kind = 'data_late' and h.status = 'resolved' and h.slack_ts is not null
        and h.reply_ts is null and h.reply_attempts < 3)
  );
end $$;

-- ---------------------------------------------------------------- workflow failures

-- Called by the Health workflow's Error Trigger. One incident per workflow and
-- store day; later failures that day add to its count (the Slack message is updated).
-- p_detail: { node, error, execution_id, execution_url, mode }.
create or replace function shelf.health_workflow_failed(p_workflow text, p_detail jsonb default '{}'::jsonb, p_local timestamp default null)
returns jsonb
language plpgsql volatile
set search_path = shelf, pg_temp
as $$
declare
  v_tz  text := store_tz();
  v_day date := coalesce(p_local, now() at time zone store_tz())::date;
  i     health_incidents;
begin
  insert into health_incidents as h (kind, key, store_day, detail)
  values ('workflow_failed', coalesce(nullif(p_workflow, ''), 'unknown workflow'), v_day, coalesce(p_detail, '{}'::jsonb))
  on conflict (kind, key, store_day) do update
    set count = h.count + 1, last_at = now(), detail = h.detail || coalesce(p_detail, '{}'::jsonb)
  returning * into i;

  return jsonb_build_object(
    'id', i.id, 'workflow', i.key, 'store_day', i.store_day, 'count', i.count,
    'first_time', to_char(i.first_at at time zone v_tz, 'HH24:MI'),
    'last_time', to_char(i.last_at at time zone v_tz, 'HH24:MI'),
    'slack_channel', i.slack_channel, 'slack_ts', i.slack_ts,
    'store', (select jsonb_build_object('name', shop_name, 'timezone', v_tz) from store_settings where id = 1));
end $$;

-- ---------------------------------------------------------------- health_posted

-- What Slack said. p_results: [{ incident_id, what: post | reply | update, ok, channel, ts, error }].
-- A post that failed is tried again on the next run (up to 3 times); an update whose
-- message is gone makes the next failure post a fresh one.
create or replace function shelf.health_posted(p_results jsonb) returns void
language plpgsql volatile
set search_path = shelf, pg_temp
as $$
declare
  r jsonb;
begin
  for r in select * from jsonb_array_elements(coalesce(p_results, '[]'::jsonb)) loop
    if r ->> 'incident_id' is null then continue; end if;
    if r ->> 'what' = 'post' then
      if (r ->> 'ok')::boolean then
        update health_incidents set slack_channel = r ->> 'channel', slack_ts = r ->> 'ts', post_error = null
        where id = (r ->> 'incident_id')::bigint;
      else
        update health_incidents set post_attempts = post_attempts + 1, post_error = left(r ->> 'error', 300)
        where id = (r ->> 'incident_id')::bigint;
      end if;
    elsif r ->> 'what' = 'reply' then
      if (r ->> 'ok')::boolean then
        update health_incidents set reply_ts = r ->> 'ts' where id = (r ->> 'incident_id')::bigint;
      else
        update health_incidents set reply_attempts = reply_attempts + 1, post_error = left(r ->> 'error', 300)
        where id = (r ->> 'incident_id')::bigint;
      end if;
    elsif r ->> 'what' = 'update' and not (r ->> 'ok')::boolean
          and r ->> 'error' in ('message_not_found', 'channel_not_found', 'cant_update_message') then
      update health_incidents set slack_ts = null, slack_channel = null where id = (r ->> 'incident_id')::bigint;
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------- sync_abort

-- A crashed Shopify sync: close its open run as failed now, so the next hourly run
-- starts again from the same point instead of waiting out the 50-minute rule.
create or replace function shelf.sync_abort(p_error text default null) returns jsonb
language sql volatile
set search_path = shelf, pg_temp
as $$
  with closed as (
    update sync_runs
    set status = 'failed', finished_at = now(),
        detail = detail || jsonb_build_object('error', left(coalesce(p_error, 'workflow failed'), 300),
                                              'closed_by', 'health workflow')
    where status = 'running'
    returning id
  )
  select jsonb_build_object('closed', coalesce(jsonb_agg(id order by id), '[]'::jsonb)) from closed
$$;

-- Service role only (same rule as the earlier migrations).
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    revoke execute on all functions in schema shelf from public, anon, authenticated;
    grant execute on all functions in schema shelf to service_role;
    grant all on all tables in schema shelf to service_role;
    grant usage on all sequences in schema shelf to service_role;
  end if;
end $$;
