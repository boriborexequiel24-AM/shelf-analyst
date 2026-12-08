-- Shelf Analyst: the dashboard.
-- One function per view, so the dashboard (a Next.js app that calls them with the
-- service key, server side only) never does math: it draws what these return.
-- Periods follow the Slack Q&A rules (qa_period / qa_other_period), so the same
-- question gives the same numbers in Slack, in the emails and on the dashboard.
--
--   dashboard_overview   KPIs vs the previous period, and the series for the charts
--   dashboard_products   every product with its trend, change and stock
--   dashboard_product    one product: its series, price paid and stock over time
--   dashboard_stock      days of cover, and every stockout in the last 90 days
--   dashboard_customers  new vs returning, first purchases, discount codes
--   dashboard_reports    the daily and weekly reports that went out, with their write-ups
--
-- p (jsonb) everywhere: { period, from, to } as in qa_period. Default: last 30 days.

-- ---------------------------------------------------------------- grain and series

-- Points per chart: days up to about 3 months, then weeks (Monday), then months.
create or replace function shelf.dashboard_grain(p_days integer) returns text
language sql immutable
set search_path = shelf, pg_temp
as $$
  select case when p_days <= 92 then 'day' when p_days <= 371 then 'week' else 'month' end
$$;

-- One row per day, week or month in the range, with the same KPIs as period_summary
-- (each bucket adds up exactly like a period_summary over its days). A week or month
-- cut by the range is marked partial. p_skus as in daily_sales.
create or replace function shelf.dashboard_series(p_start date, p_end date, p_grain text, p_skus text[] default null)
returns table (
  bucket                date,
  b_from                date,
  b_to                  date,
  partial               boolean,
  orders                integer,
  units                 integer,
  gross_sales           numeric,
  discounts             numeric,
  returns               numeric,
  net_sales             numeric,
  gross_profit          numeric,
  aov                   numeric,
  gross_margin_pct      numeric,
  discount_rate_pct     numeric,
  new_customer_orders   integer,
  returning_orders      integer,
  returning_customer_pct numeric
)
language sql stable
set search_path = shelf, pg_temp
as $$
  with ds as (
    select * from daily_sales(p_start, p_end, p_skus)
  ),
  -- Returning = the customer had an earlier order (same rule as period_summary).
  ords as (
    select o.id, local_day(o.created_at) as day,
           (o.customer_id is not null and o.created_at > min(o.created_at) over (partition by o.customer_id)) as is_returning
    from orders o
    where o.cancelled_at is null and o.created_at < local_start(p_end + 1)
  ),
  od as (
    select day, count(*) filter (where is_returning) as ret, count(*) filter (where not is_returning) as new
    from ords
    where day >= p_start
      and (p_skus is null or exists (select 1 from order_lines l where l.order_id = ords.id and l.sku = any (p_skus)))
    group by day
  ),
  b as (
    select date_trunc(p_grain, ds.day::timestamp)::date as bucket,
           min(ds.day) as b_from, max(ds.day) as b_to,
           sum(ds.orders)::integer as orders, sum(ds.units)::integer as units,
           sum(ds.gross_sales) as gross_sales, sum(ds.discounts) as discounts, sum(ds.returns) as returns,
           sum(ds.net_sales) as net_sales, sum(ds.gross_profit) as gross_profit,
           coalesce(sum(od.new), 0)::integer as new_customer_orders,
           coalesce(sum(od.ret), 0)::integer as returning_orders
    from ds left join od on od.day = ds.day
    group by 1
  )
  select bucket, b_from, b_to,
         p_grain <> 'day' and (b_from > bucket
           or b_to < (bucket + case p_grain when 'week' then interval '7 days' else interval '1 month' end - interval '1 day')::date),
         orders, units, gross_sales, discounts, returns, net_sales, gross_profit,
         round((gross_sales - discounts) / nullif(orders, 0), 2),
         round(gross_profit / nullif(net_sales, 0) * 100, 1),
         round(discounts / nullif(gross_sales, 0) * 100, 1),
         new_customer_orders, returning_orders,
         round(returning_orders::numeric / nullif(orders, 0) * 100, 1)
  from b
  order by bucket
$$;

-- The period asked for and the one before it (null when there's no history before).
-- Adds one preset to the Slack ones: last_90_days.
create or replace function shelf.dashboard_periods(p jsonb) returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  per  jsonb;
  prev jsonb;
begin
  if p ->> 'period' = 'last_90_days' then
    per := qa_period(jsonb_build_object('period', 'custom', 'from', data_through() - 89, 'to', data_through()))
           || jsonb_build_object('period', 'last_90_days');
  else
    per := qa_period(coalesce(p, '{}'::jsonb));
  end if;
  begin
    prev := qa_other_period(per, 'previous_period', '{}'::jsonb);
  exception when others then
    prev := null;
  end;
  return jsonb_build_object('period', per, 'compared_with', prev,
                            'grain', dashboard_grain((per ->> 'days')::integer));
end $$;

create or replace function shelf.dashboard_store() returns jsonb
language sql stable
set search_path = shelf, pg_temp
as $$
  select jsonb_build_object(
    'name', s.shop_name, 'currency', s.currency, 'timezone', s.timezone, 'data_through', s.data_through,
    'history_starts', (select min(local_day(o.created_at)) from orders o where o.cancelled_at is null))
  from store_settings s where s.id = 1
$$;

create or replace function shelf.dashboard_series_json(p_start date, p_end date, p_grain text, p_skus text[] default null)
returns jsonb
language sql stable
set search_path = shelf, pg_temp
as $$
  select coalesce(jsonb_agg(to_jsonb(x) order by x.bucket), '[]'::jsonb)
  from dashboard_series(p_start, p_end, p_grain, p_skus) x
$$;

-- KPIs vs the previous period (previous and change null when there is none).
create or replace function shelf.dashboard_kpis(p_start date, p_end date, p_prev jsonb, p_skus text[] default null)
returns jsonb
language sql stable
set search_path = shelf, pg_temp
as $$
  select jsonb_agg(jsonb_build_object(
           'metric', c.metric, 'current', c.current_value,
           'previous', case when has_prev then c.previous_value end,
           'change', case when has_prev then c.change end,
           'change_pct', case when has_prev then c.change_pct end))
  from (select p_prev is not null and p_prev <> 'null'::jsonb as has_prev) h,
       compare_periods(p_start, p_end,
                       case when h.has_prev then (p_prev ->> 'from')::date else p_start end,
                       case when h.has_prev then (p_prev ->> 'to')::date else p_end end, p_skus) c
$$;

-- ---------------------------------------------------------------- overview

create or replace function shelf.dashboard_overview(p jsonb default '{}'::jsonb) returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  ps    jsonb := dashboard_periods(p);
  per   jsonb := ps -> 'period';
  prev  jsonb := ps -> 'compared_with';
  grain text := ps ->> 'grain';
  s     date := (per ->> 'from')::date;
  e     date := (per ->> 'to')::date;
begin
  return ps || jsonb_build_object(
    'store', dashboard_store(),
    'kpis', dashboard_kpis(s, e, prev),
    'series', dashboard_series_json(s, e, grain),
    'previous_series', case when prev is null or prev = 'null'::jsonb then '[]'::jsonb
                            else dashboard_series_json((prev ->> 'from')::date, (prev ->> 'to')::date, grain) end
  );
end $$;

-- ---------------------------------------------------------------- products

create or replace function shelf.dashboard_products(p jsonb default '{}'::jsonb, p_low_stock_days numeric default 14)
returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  ps    jsonb := dashboard_periods(p);
  per   jsonb := ps -> 'period';
  prev  jsonb := ps -> 'compared_with';
  grain text := ps ->> 'grain';
  s     date := (per ->> 'from')::date;
  e     date := (per ->> 'to')::date;
  has_prev boolean := prev is not null and prev <> 'null'::jsonb;
  rows  jsonb;
begin
  with buckets as (
    select date_trunc(grain, d::timestamp)::date as bucket
    from generate_series(s::timestamp, e::timestamp, interval '1 day') d
    group by 1
  ),
  sold as (
    select l.sku, date_trunc(grain, local_day(o.created_at)::timestamp)::date as bucket,
           sum(l.unit_price * l.quantity - l.discount_amount) as sales
    from orders o join order_lines l on l.order_id = o.id
    where o.cancelled_at is null and o.created_at >= local_start(s) and o.created_at < local_start(e + 1)
    group by 1, 2
  ),
  refunded as (
    select l.sku, date_trunc(grain, local_day(r.created_at)::timestamp)::date as bucket, sum(r.amount) as returns
    from refund_lines r
    join order_lines l on l.id = r.order_line_id
    join orders o on o.id = r.order_id
    where o.cancelled_at is null and r.created_at >= local_start(s) and r.created_at < local_start(e + 1)
    group by 1, 2
  ),
  cur as (select * from product_performance(s, e)),
  pv as (
    select * from product_performance((prev ->> 'from')::date, (prev ->> 'to')::date) where has_prev
  ),
  inv as (select * from inventory_status(data_through())),
  spark as (
    select c.sku,
           jsonb_agg(coalesce(so.sales, 0) - coalesce(rf.returns, 0) order by b.bucket) as points
    from cur c
    cross join buckets b
    left join sold so on so.sku = c.sku and so.bucket = b.bucket
    left join refunded rf on rf.sku = c.sku and rf.bucket = b.bucket
    group by c.sku
  )
  select jsonb_agg(jsonb_build_object(
           'sku', c.sku, 'title', c.title, 'category', c.product_type,
           'launched', (select local_day(pr.created_at) from variants v join products pr on pr.id = v.product_id where v.sku = c.sku),
           'units', c.units, 'orders', c.orders, 'net_sales', c.net_sales, 'gross_profit', c.gross_profit,
           'gross_margin_pct', c.gross_margin_pct, 'share_pct', c.revenue_share_pct, 'rank', c.rank,
           'previous_net_sales', pv.net_sales, 'previous_units', pv.units,
           'change_pct', pct_change(c.net_sales, pv.net_sales),
           'available', i.available, 'avg_daily_units', i.avg_daily_units, 'days_of_cover', i.days_of_cover,
           'stock', case when i.available is null then 'unknown'
                         when i.available = 0 then 'out'
                         when i.days_of_cover < p_low_stock_days then 'low'
                         else 'ok' end,
           'spark', sp.points)
         order by c.net_sales desc, c.sku)
  into rows
  from cur c
  left join pv on pv.sku = c.sku
  left join inv i on i.sku = c.sku
  left join spark sp on sp.sku = c.sku;

  return ps || jsonb_build_object('store', dashboard_store(), 'low_stock_days', p_low_stock_days,
                                  'products', coalesce(rows, '[]'::jsonb));
end $$;

-- One product: p adds { sku }.
create or replace function shelf.dashboard_product(p jsonb, p_low_stock_days numeric default 14)
returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  ps    jsonb := dashboard_periods(p);
  per   jsonb := ps -> 'period';
  prev  jsonb := ps -> 'compared_with';
  grain text := ps ->> 'grain';
  s     date := (per ->> 'from')::date;
  e     date := (per ->> 'to')::date;
  v_sku text := p ->> 'sku';
  info  jsonb;
begin
  select jsonb_build_object('sku', v.sku, 'title', pr.title, 'category', pr.product_type, 'price', v.price,
                            'launched', local_day(pr.created_at), 'status', pr.status)
  into info
  from variants v join products pr on pr.id = v.product_id
  where v.sku = v_sku;
  if info is null then raise exception 'No product with SKU "%".', v_sku; end if;

  return ps || jsonb_build_object(
    'store', dashboard_store(),
    'product', info,
    'kpis', dashboard_kpis(s, e, prev, array[v_sku]),
    'series', dashboard_series_json(s, e, grain, array[v_sku]),
    'previous_series', case when prev is null or prev = 'null'::jsonb then '[]'::jsonb
                            else dashboard_series_json((prev ->> 'from')::date, (prev ->> 'to')::date, grain, array[v_sku]) end,
    'stock_history', (
      select coalesce(jsonb_agg(jsonb_build_object('day', sn.snapshot_date, 'available', sn.available) order by sn.snapshot_date), '[]'::jsonb)
      from inventory_snapshots sn join variants v on v.id = sn.variant_id
      where v.sku = v_sku and sn.snapshot_date between s and e),
    'stock', (
      select jsonb_build_object('available', i.available, 'avg_daily_units', i.avg_daily_units,
                                'days_of_cover', i.days_of_cover, 'stockout_days_28', i.stockout_days,
                                'low_stock_days', p_low_stock_days)
      from inventory_status(data_through()) i where i.sku = v_sku)
  );
end $$;

-- ---------------------------------------------------------------- stock

-- Stock as of the last synced day, and every stockout in the last p_days days
-- (a run of days that ended with nothing available).
create or replace function shelf.dashboard_stock(p_low_stock_days numeric default 14, p_days integer default 90)
returns jsonb
language sql stable
set search_path = shelf, pg_temp
as $$
  with as_of as (select data_through() as thru),
  outs as (
    select v.sku, pr.title, sn.snapshot_date as day,
           sn.snapshot_date - (row_number() over (partition by v.sku order by sn.snapshot_date))::integer as grp
    from inventory_snapshots sn
    join variants v on v.id = sn.variant_id
    join products pr on pr.id = v.product_id
    cross join as_of
    where sn.available = 0 and sn.snapshot_date between as_of.thru - (p_days - 1) and as_of.thru
  ),
  runs as (
    select sku, min(title) as title, min(day) as from_day, max(day) as to_day, count(*)::integer as days
    from outs group by sku, grp
  ),
  per_day as (
    select d::date as day,
           (select count(*) from outs where outs.day = d::date)::integer as products_out
    from as_of, generate_series((as_of.thru - (p_days - 1))::timestamp, as_of.thru::timestamp, interval '1 day') d
  )
  select jsonb_build_object(
    'store', dashboard_store(),
    'as_of', (select thru from as_of),
    'low_stock_days', p_low_stock_days,
    'history_days', p_days,
    'products', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'sku', i.sku, 'title', i.title, 'available', i.available, 'units_sold_28', i.units_sold,
               'avg_daily_units', i.avg_daily_units, 'days_of_cover', i.days_of_cover, 'stockout_days_28', i.stockout_days,
               'status', case when i.available = 0 then 'out'
                              when i.days_of_cover < p_low_stock_days then 'low'
                              when i.days_of_cover is null then 'no_sales'
                              else 'ok' end)
             order by case when i.available = 0 then 0 when i.days_of_cover < p_low_stock_days then 1 else 2 end,
                      i.days_of_cover nulls last, i.sku), '[]'::jsonb)
      from inventory_status((select thru from as_of)) i),
    'stockouts', (
      select coalesce(jsonb_agg(jsonb_build_object('sku', sku, 'title', title, 'from', from_day, 'to', to_day, 'days', days)
                                order by from_day desc, sku), '[]'::jsonb)
      from runs),
    'out_per_day', (
      select coalesce(jsonb_agg(jsonb_build_object('day', day, 'products_out', products_out) order by day), '[]'::jsonb)
      from per_day)
  )
$$;

-- ---------------------------------------------------------------- customers and discounts

create or replace function shelf.dashboard_customers(p jsonb default '{}'::jsonb) returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  ps    jsonb := dashboard_periods(p);
  per   jsonb := ps -> 'period';
  prev  jsonb := ps -> 'compared_with';
  grain text := ps ->> 'grain';
  s     date := (per ->> 'from')::date;
  e     date := (per ->> 'to')::date;
  has_prev boolean := prev is not null and prev <> 'null'::jsonb;
  ps_from date := case when has_prev then (prev ->> 'from')::date end;
  ps_to   date := case when has_prev then (prev ->> 'to')::date end;
begin
  return ps || jsonb_build_object(
    'store', dashboard_store(),
    'kpis', dashboard_kpis(s, e, prev),
    'series', dashboard_series_json(s, e, grain),
    'previous_series', case when has_prev then dashboard_series_json(ps_from, ps_to, grain) else '[]'::jsonb end,
    'totals', (select jsonb_build_object('orders', x.orders, 'new_customer_orders', x.new_customer_orders,
                                         'returning_customer_pct', x.returning_customer_pct, 'aov', x.aov)
               from period_summary(s, e) x),
    'previous_totals', case when has_prev then (
               select jsonb_build_object('orders', x.orders, 'new_customer_orders', x.new_customer_orders,
                                         'returning_customer_pct', x.returning_customer_pct, 'aov', x.aov)
               from period_summary(ps_from, ps_to) x) end,
    'first_purchases', (
      select coalesce(jsonb_agg(jsonb_build_object('sku', n.sku, 'title', n.title, 'first_orders', n.first_orders,
                                                   'share_pct', n.share_pct) order by n.first_orders desc, n.sku), '[]'::jsonb)
      from (select * from new_customer_products(s, e) order by first_orders desc, sku limit 8) n),
    'codes', (
      with cur as (
        select o.discount_code as code, count(*)::integer as orders, sum(o.total_discounts) as discounts,
               sum(o.subtotal_price - o.total_discounts) as sales_after_discount
        from orders o
        where o.cancelled_at is null and o.discount_code is not null
          and o.created_at >= local_start(s) and o.created_at < local_start(e + 1)
        group by 1
      ),
      pv as (
        select o.discount_code as code, count(*)::integer as orders
        from orders o
        where has_prev and o.cancelled_at is null and o.discount_code is not null
          and o.created_at >= local_start(ps_from) and o.created_at < local_start(ps_to + 1)
        group by 1
      ),
      all_orders as (
        select count(*) as n from orders o
        where o.cancelled_at is null and o.created_at >= local_start(s) and o.created_at < local_start(e + 1)
      )
      select coalesce(jsonb_agg(jsonb_build_object(
               'code', c.code, 'orders', c.orders, 'discounts', c.discounts,
               'sales_after_discount', c.sales_after_discount,
               'avg_discount', round(c.discounts / nullif(c.orders, 0), 2),
               'share_of_orders_pct', round(c.orders::numeric / nullif(a.n, 0) * 100, 1),
               'previous_orders', pv.orders)
             order by c.orders desc, c.code), '[]'::jsonb)
      from cur c cross join all_orders a left join pv on pv.code = c.code)
  );
end $$;

-- ---------------------------------------------------------------- reports

-- The reports that went out, newest first, with what they said (stored from
-- migration 010's deploy on; earlier runs have the subject only).
create or replace function shelf.dashboard_reports(p_limit integer default 40) returns jsonb
language sql stable
set search_path = shelf, pg_temp
as $$
  select jsonb_build_object(
    'store', dashboard_store(),
    'reports', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', r.id, 'kind', r.kind, 'report_date', r.report_date, 'manual', r.manual,
               'sent_at', r.finished_at, 'subject', r.detail ->> 'subject',
               'summary', r.detail -> 'summary', 'summary_source', r.detail ->> 'summary_source',
               'data_through', r.detail ->> 'data_through')
             order by r.finished_at desc, r.id desc)
      from (select * from report_runs
            where status = 'sent' and kind in ('daily_pulse', 'weekly_report')
            order by finished_at desc nulls last, id desc
            limit least(greatest(coalesce(p_limit, 40), 1), 200)) r), '[]'::jsonb)
  )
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
