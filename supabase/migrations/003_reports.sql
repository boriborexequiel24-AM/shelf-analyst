-- Shelf Analyst: scheduled reports.
-- report_runs makes every scheduled report go out once per day, even if the
-- workflow runs again, and lets a held or failed report retry on the next run.
-- daily_pulse() returns every number the daily email shows, in one call.

-- ---------------------------------------------------------------- report_runs

create table if not exists shelf.report_runs (
  id           bigint generated always as identity primary key,
  kind         text        not null check (kind in ('daily_pulse', 'weekly_report')),
  report_date  date        not null,            -- the store day (or week start) the report is about
  manual       boolean     not null default false, -- "run now" requests; never block the scheduled one
  status       text        not null default 'claimed' check (status in ('claimed', 'sent', 'held', 'failed')),
  attempts     integer     not null default 1,
  claimed_at   timestamptz not null default now(),
  finished_at  timestamptz,
  detail       jsonb       not null default '{}'::jsonb
);

-- One scheduled report per kind and day.
create unique index if not exists report_runs_scheduled_once
  on shelf.report_runs (kind, report_date) where not manual;

alter table shelf.report_runs enable row level security;

-- ---------------------------------------------------------------- store_clock
-- What time it is at the store. Workflows run hourly and ask this instead of
-- doing timezone math themselves.

create or replace function shelf.store_clock() returns jsonb
language sql stable
set search_path = shelf, pg_temp
as $$
  select jsonb_build_object(
    'shop_name',    s.shop_name,
    'timezone',     z.tz,
    'local_date',   (now() at time zone z.tz)::date,
    'local_hour',   extract(hour from now() at time zone z.tz)::int,
    'iso_weekday',  extract(isodow from now() at time zone z.tz)::int,
    'data_through', s.data_through
  )
  from (select store_tz() as tz) z
  cross join store_settings s
$$;

-- ---------------------------------------------------------------- claim / finish

-- Returns { claimed, run_id, status }. A scheduled report can be claimed again
-- only if it was held (data not ready), failed fewer than 3 times, or a claim
-- went stale (a run that died mid-way). Sent reports are never claimed again.
create or replace function shelf.claim_report_run(p_kind text, p_report_date date, p_manual boolean default false)
returns jsonb
language plpgsql volatile
set search_path = shelf, pg_temp
as $$
declare
  v_id bigint;
  v_status text;
begin
  if p_manual then
    insert into report_runs (kind, report_date, manual) values (p_kind, p_report_date, true)
    returning id into v_id;
    return jsonb_build_object('claimed', true, 'run_id', v_id, 'status', 'claimed');
  end if;

  insert into report_runs as r (kind, report_date) values (p_kind, p_report_date)
  on conflict (kind, report_date) where not manual do update
    set status = 'claimed', attempts = r.attempts + 1, claimed_at = now(), finished_at = null
    where r.status = 'held'
       or (r.status = 'failed' and r.attempts < 3)
       or (r.status = 'claimed' and r.claimed_at < now() - interval '30 minutes')
  returning id into v_id;

  if v_id is not null then
    return jsonb_build_object('claimed', true, 'run_id', v_id, 'status', 'claimed');
  end if;

  select status into v_status from report_runs
  where kind = p_kind and report_date = p_report_date and not manual;
  return jsonb_build_object('claimed', false, 'run_id', null, 'status', v_status);
end $$;

create or replace function shelf.finish_report_run(p_run_id bigint, p_status text, p_detail jsonb default '{}'::jsonb)
returns void
language sql volatile
set search_path = shelf, pg_temp
as $$
  update report_runs
  set status = p_status, finished_at = now(), detail = detail || coalesce(p_detail, '{}'::jsonb)
  where id = p_run_id
$$;

-- ---------------------------------------------------------------- daily_pulse
-- Everything the daily email needs for one store day, already calculated.

create or replace function shelf.daily_pulse(p_day date default null, p_low_stock_days numeric default 14)
returns jsonb
language sql stable
set search_path = shelf, pg_temp
as $$
  with d as (
    select coalesce(p_day, data_through()) as day
  ),
  m as (
    select day,
           date_trunc('month', day)::date                         as mtd_start,
           (date_trunc('month', day) - interval '1 month')::date  as prev_start
    from d
  ),
  m2 as (
    -- The same days of last month (Mar 1-31 compares with all of Feb).
    select m.*, least(prev_start + (day - mtd_start), mtd_start - 1) as prev_end from m
  ),
  y  as (select s.* from m2, period_summary(m2.day, m2.day) s),
  lw as (select s.* from m2, period_summary(m2.day - 7, m2.day - 7) s),
  t28 as (select s.* from m2, period_summary(m2.day - 28, m2.day - 1) s),
  mtd as (select s.* from m2, period_summary(m2.mtd_start, m2.day) s),
  pm  as (select s.* from m2, period_summary(m2.prev_start, m2.prev_end) s)
  select jsonb_build_object(
    'store', (select jsonb_build_object('name', shop_name, 'currency', currency, 'timezone', timezone,
                                        'data_through', data_through) from store_settings),
    'day', m2.day,
    'yesterday', (select to_jsonb(y) from y),
    'same_day_last_week', (select to_jsonb(lw) from lw),
    'vs_last_week', (
      select jsonb_object_agg(c.metric, jsonb_build_object('change', c.change, 'change_pct', c.change_pct))
      from compare_periods(m2.day, m2.day, m2.day - 7, m2.day - 7) c
    ),
    'trailing_28_days', (
      select jsonb_build_object(
        'avg_daily_net_sales', round(t28.net_sales / 28, 2),
        'avg_daily_orders',    round(t28.orders::numeric / 28, 1),
        'aov',                 t28.aov,
        'gross_margin_pct',    t28.gross_margin_pct)
      from t28
    ),
    'vs_28_day_avg', (
      select jsonb_build_object(
        'net_sales_pct',        pct_change(y.net_sales, t28.net_sales / 28),
        'orders_pct',           pct_change(y.orders, t28.orders::numeric / 28),
        'aov_pct',              pct_change(y.aov, t28.aov),
        'gross_margin_pts',     y.gross_margin_pct - t28.gross_margin_pct)
      from y, t28
    ),
    'month_to_date', (
      select jsonb_build_object(
        'from', m2.mtd_start, 'to', m2.day,
        'net_sales', mtd.net_sales, 'orders', mtd.orders,
        'prev_from', m2.prev_start, 'prev_to', m2.prev_end,
        'prev_net_sales', pm.net_sales,
        'net_sales_change_pct', pct_change(mtd.net_sales, pm.net_sales))
      from mtd, pm
    ),
    'top_products', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'sku', p.sku, 'title', p.title, 'units', p.units, 'net_sales', p.net_sales)
             order by p.net_sales desc, p.sku), '[]'::jsonb)
      from (select * from product_performance(m2.day, m2.day) where units > 0
            order by net_sales desc, sku limit 5) p
    ),
    'low_stock', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'sku', i.sku, 'title', i.title, 'available', i.available,
               'avg_daily_units', i.avg_daily_units, 'days_of_cover', i.days_of_cover)
             order by i.days_of_cover nulls first, i.sku), '[]'::jsonb)
      from inventory_status(m2.day) i
      where i.available = 0 or i.days_of_cover < p_low_stock_days
    ),
    'movers', (
      -- Unusual days only: at least 3 units on a normal day, and 50%+ up or down.
      select coalesce(jsonb_agg(jsonb_build_object(
               'sku', w.sku, 'title', w.title, 'units', w.units,
               'baseline_units', w.baseline_units, 'change_pct', w.change_pct)
             order by abs(w.change_pct) desc, w.sku), '[]'::jsonb)
      from (select * from watchlist_check(m2.day)
            where baseline_units >= 3 and abs(change_pct) >= 50
            order by abs(change_pct) desc, sku limit 3) w
    ),
    'low_stock_days', p_low_stock_days
  )
  from m2
$$;

-- Service role only (same rule as 002, for the functions added here).
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    revoke execute on all functions in schema shelf from public, anon, authenticated;
    grant execute on all functions in schema shelf to service_role;
    grant all on all tables in schema shelf to service_role;
    grant usage on all sequences in schema shelf to service_role;
  end if;
end $$;
