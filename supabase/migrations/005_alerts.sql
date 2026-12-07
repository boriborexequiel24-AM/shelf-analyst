-- Shelf Analyst: watchlist alerts.
-- alert_conditions() finds what needs the owner's attention on one store day:
-- out of stock, low stock (days of cover), and sales spikes or drops against
-- the product's usual for that weekday. run_alerts() turns those into alerts
-- that are posted to Slack once: an alert stays quiet while the issue lasts,
-- comes back after a snooze, and opens fresh if the issue clears and returns.

-- ---------------------------------------------------------------- report_runs: one run a day for alerts too

alter table shelf.report_runs drop constraint if exists report_runs_kind_check;
alter table shelf.report_runs add constraint report_runs_kind_check
  check (kind in ('daily_pulse', 'weekly_report', 'alerts'));

-- ---------------------------------------------------------------- alerts

create table if not exists shelf.alerts (
  id             bigint generated always as identity primary key,
  sku            text        not null,
  title          text        not null,
  kind           text        not null check (kind in ('out_of_stock', 'low_stock', 'drop', 'spike')),
  status         text        not null default 'open' check (status in ('open', 'snoozed', 'handled', 'cleared')),
  first_day      date        not null,   -- store day the issue was first seen
  last_day       date        not null,   -- latest store day it was still there
  alerted_day    date        not null,   -- store day of the latest Slack post (or attempt)
  snoozed_until  date,                   -- quiet until this store day
  detail         jsonb       not null default '{}'::jsonb,  -- the numbers behind the latest sighting
  slack_channel  text,
  slack_ts       text,                   -- null until the post reached Slack
  post_error     text,
  posted_at      timestamptz,
  resolved_by    text,                   -- who clicked Snooze or Mark handled
  resolved_at    timestamptz,
  cleared_day    date,                   -- first store day it was no longer there
  created_at     timestamptz not null default now()
);

-- At most one live alert per product and kind.
create unique index if not exists alerts_one_live
  on shelf.alerts (sku, kind) where status <> 'cleared';

alter table shelf.alerts enable row level security;

-- ---------------------------------------------------------------- alert_conditions
-- p_rules (from the config Sheet):
--   { "change_pct": 50, "low_stock_days": 14,
--     "products": [{ "sku": "HS-...", "watch": true, "change_pct": null, "low_stock_days": null }] }
-- Products missing from the list are watched with the store-wide limits.
-- A spike or drop must pass the % limit AND be too big to be day-to-day noise:
-- at least 2.5 x the square root of the usual units (a Poisson rule of thumb),
-- on a product that usually sells at least 3 a day on that weekday.

create or replace function shelf.alert_conditions(p_day date default null, p_rules jsonb default '{}'::jsonb)
returns table (sku text, title text, kind text, detail jsonb)
language sql stable
set search_path = shelf, pg_temp
as $$
  with r as (
    select coalesce(p_day, data_through())                        as d,
           coalesce((p_rules->>'change_pct')::numeric, 50)        as pct,
           coalesce((p_rules->>'low_stock_days')::numeric, 14)    as lsd
  ),
  rules as (
    select x.sku, x.watch, x.change_pct, x.low_stock_days
    from jsonb_to_recordset(coalesce(p_rules->'products', '[]'::jsonb))
         as x(sku text, watch boolean, change_pct numeric, low_stock_days numeric)
  ),
  promo as (
    -- The store's discount rate that day; above 15% it was a promotion day.
    select s.discount_rate_pct from r, period_summary(r.d, r.d) s
  ),
  daily_price as (
    select l.sku, local_day(o.created_at) as day, max(l.unit_price) as price
    from orders o
    join order_lines l on l.order_id = o.id
    cross join r
    where o.cancelled_at is null
      and o.created_at >= local_start(r.d - 56)
      and o.created_at <  local_start(r.d + 1)
    group by 1, 2
  ),
  price_change as (
    -- The latest list-price change in the 14 days up to the day.
    select distinct on (x.sku) x.sku, x.day, x.prev_price, x.price
    from (select dp.*, lag(dp.price) over (partition by dp.sku order by dp.day) as prev_price from daily_price dp) x
    cross join r
    where x.prev_price is not null and x.price <> x.prev_price and x.day > r.d - 14
    order by x.sku, x.day desc
  ),
  w as (
    select c.sku, c.title, c.units, c.net_sales, c.baseline_units, c.change_pct, c.available, c.days_of_cover,
           i.avg_daily_units, i.stockout_days,
           coalesce(ru.watch, true)                   as watch,
           coalesce(ru.change_pct, r.pct)             as pct,
           coalesce(ru.low_stock_days, r.lsd)         as lsd,
           r.d
    from r
    cross join watchlist_check(r.d) c
    left join inventory_status(r.d) i on i.sku = c.sku
    left join rules ru on ru.sku = c.sku
  ),
  found as (
    select w.sku, w.title, 'out_of_stock'::text as kind, 1 as ord,
           jsonb_build_object('day', w.d, 'available', 0, 'avg_daily_units', w.avg_daily_units,
                              'stockout_days_28', w.stockout_days) as detail
    from w
    where w.watch and w.available = 0
    union all
    select w.sku, w.title, 'low_stock', 2,
           jsonb_build_object('day', w.d, 'available', w.available, 'avg_daily_units', w.avg_daily_units,
                              'days_of_cover', w.days_of_cover, 'threshold_days', w.lsd)
    from w
    where w.watch and w.available > 0 and w.days_of_cover < w.lsd
    union all
    select w.sku, w.title, case when w.change_pct > 0 then 'spike' else 'drop' end,
           case when w.change_pct > 0 then 4 else 3 end,
           jsonb_build_object('day', w.d, 'units', w.units, 'usual_units', w.baseline_units,
                              'change_pct', w.change_pct, 'net_sales', w.net_sales, 'threshold_pct', w.pct,
                              'promo_discount_rate_pct',
                                (select p.discount_rate_pct from promo p where p.discount_rate_pct > 15),
                              'price_change',
                                (select jsonb_build_object('on', pc.day, 'from', pc.prev_price, 'to', pc.price)
                                 from price_change pc where pc.sku = w.sku))
    from w
    where w.watch
      and coalesce(w.available, 1) > 0               -- out of stock is its own alert
      and w.baseline_units >= 3
      and abs(w.change_pct) >= w.pct
      and abs(w.units - w.baseline_units) >= 2.5 * sqrt(w.baseline_units)
  )
  select f.sku, f.title, f.kind, jsonb_strip_nulls(f.detail)
  from found f
  order by f.ord, f.sku
$$;

-- ---------------------------------------------------------------- run_alerts
-- Applies one day's conditions to the alerts table and returns what to post.
-- Returns { store, day, to_send: [alert...], quiet, cleared, live }.

create or replace function shelf.run_alerts(p_day date default null, p_rules jsonb default '{}'::jsonb)
returns jsonb
language plpgsql volatile
set search_path = shelf, pg_temp
as $$
declare
  v_day     date := coalesce(p_day, data_through());
  c         record;
  a         alerts%rowtype;
  v_send    jsonb := '[]'::jsonb;
  v_quiet   integer := 0;
  v_cleared integer := 0;
  v_repeat  boolean;
begin
  for c in select * from alert_conditions(v_day, p_rules) loop
    select * into a from alerts al
    where al.sku = c.sku and al.kind = c.kind and al.status <> 'cleared'
    for update;

    v_repeat := null;
    if not found then
      insert into alerts (sku, title, kind, first_day, last_day, alerted_day, detail)
      values (c.sku, c.title, c.kind, v_day, v_day, v_day, c.detail)
      returning * into a;
      v_repeat := false;
    elsif a.status = 'snoozed' and a.snoozed_until <= v_day then
      -- The snooze is over and the issue is still there: post it again.
      update alerts set status = 'open', snoozed_until = null, last_day = greatest(last_day, v_day),
                        alerted_day = v_day, detail = c.detail, title = c.title,
                        slack_channel = null, slack_ts = null, post_error = null, posted_at = null
      where id = a.id returning * into a;
      v_repeat := true;
    elsif a.status = 'open' and a.slack_ts is null then
      -- An earlier post never reached Slack: try again.
      update alerts set last_day = greatest(last_day, v_day), alerted_day = v_day, detail = c.detail, title = c.title
      where id = a.id returning * into a;
      v_repeat := a.first_day < v_day;
    else
      -- Already posted (or snoozed, or handled): stay quiet, keep the numbers fresh.
      update alerts set last_day = greatest(last_day, v_day),
                        detail = case when v_day >= last_day then c.detail else detail end
      where id = a.id;
      v_quiet := v_quiet + 1;
    end if;

    if v_repeat is not null then
      v_send := v_send || jsonb_build_array(to_jsonb(a) || jsonb_build_object('repeat', v_repeat));
    end if;
  end loop;

  -- Issues that were there before this day but not on it are over (everything
  -- seen on this day now has last_day >= v_day).
  with gone as (
    update alerts al set status = 'cleared', cleared_day = v_day
    where al.status <> 'cleared' and al.last_day < v_day
    returning 1
  )
  select count(*) into v_cleared from gone;

  return jsonb_build_object(
    'store', (select jsonb_build_object('name', shop_name, 'currency', currency) from store_settings),
    'day', v_day,
    'to_send', v_send,
    'quiet', v_quiet,
    'cleared', v_cleared,
    'live', (select count(*) from alerts where status <> 'cleared')
  );
end $$;

-- ---------------------------------------------------------------- alerts_posted / resolve_alert

-- What Slack said about each post, in one call:
-- p_results = [{ "alert_id": 1, "ok": true, "channel": "C...", "ts": "17...", "error": null }, ...]
-- An alert whose post failed keeps slack_ts null, so the next run posts it again.
create or replace function shelf.alerts_posted(p_results jsonb)
returns integer
language sql volatile
set search_path = shelf, pg_temp
as $$
  with r as (
    select x.alert_id, coalesce(x.ok, false) as ok, x.channel, x.ts, x.error
    from jsonb_to_recordset(coalesce(p_results, '[]'::jsonb))
         as x(alert_id bigint, ok boolean, channel text, ts text, error text)
  ),
  done as (
    update alerts al
    set slack_channel = case when r.ok then r.channel else al.slack_channel end,
        slack_ts      = case when r.ok then r.ts else al.slack_ts end,
        posted_at     = case when r.ok then now() else al.posted_at end,
        post_error    = case when r.ok then null else left(coalesce(r.error, 'unknown error'), 300) end
    from r
    where al.id = r.alert_id
    returning 1
  )
  select count(*)::integer from done
$$;

-- A Slack button click. p_action: 'snooze' (quiet for 7 days) or 'handled'
-- (quiet while the issue lasts). Returns { changed, status, alert }.
create or replace function shelf.resolve_alert(p_alert_id bigint, p_action text, p_by text)
returns jsonb
language plpgsql volatile
set search_path = shelf, pg_temp
as $$
declare
  a alerts%rowtype;
begin
  select * into a from alerts where id = p_alert_id for update;
  if not found then
    return jsonb_build_object('changed', false, 'status', 'missing', 'alert', null);
  end if;
  if a.status = 'cleared'
     or (p_action = 'snooze' and a.status = 'snoozed')
     or (p_action = 'handled' and a.status = 'handled') then
    return jsonb_build_object('changed', false, 'status', a.status, 'alert', to_jsonb(a));
  end if;

  if p_action = 'snooze' then
    update alerts set status = 'snoozed', snoozed_until = greatest(a.last_day, data_through()) + 7,
                      resolved_by = p_by, resolved_at = now()
    where id = a.id returning * into a;
  elsif p_action = 'handled' then
    update alerts set status = 'handled', snoozed_until = null, resolved_by = p_by, resolved_at = now()
    where id = a.id returning * into a;
  else
    raise exception 'unknown alert action %', p_action;
  end if;
  return jsonb_build_object('changed', true, 'status', a.status, 'alert', to_jsonb(a));
end $$;

-- ---------------------------------------------------------------- reset_demo_data: alerts go too

create or replace function shelf.reset_demo_data() returns void
language plpgsql volatile
set search_path = shelf, pg_temp
as $$
begin
  if exists (select 1 from store_settings where shop_name <> 'Halden Skin') then
    raise exception 'reset_demo_data only runs on the Halden Skin demo store';
  end if;
  truncate alerts, inventory_snapshots, refund_lines, order_lines, orders, customers, variants, products, store_settings;
end $$;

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
