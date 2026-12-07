-- Shelf Analyst: metric functions.
-- Every number in every report, alert and Q&A answer comes from these functions.
-- n8n calls them through Supabase RPC; the AI never calculates anything itself.
--
-- Conventions (same as Shopify analytics):
--   gross_sales  = unit_price * quantity
--   net_sales    = gross_sales - discounts - returns
--   returns      = refunds, counted on the refund date
--   cogs         = unit_cost * quantity, by order date (returned items are not resold)
--   aov          = (gross_sales - discounts) / orders
--   all days are store-local days in store_settings.timezone
--   cancelled orders are excluded everywhere

-- ---------------------------------------------------------------- helpers

create or replace function shelf.store_tz() returns text
language sql stable
set search_path = shelf, pg_temp
as $$
  select coalesce((select timezone from store_settings where id = 1), 'UTC')
$$;

-- Store-local calendar day of a timestamp.
create or replace function shelf.local_day(p_ts timestamptz) returns date
language sql stable
set search_path = shelf, pg_temp
as $$
  select (p_ts at time zone store_tz())::date
$$;

-- The instant a store-local day starts.
create or replace function shelf.local_start(p_day date) returns timestamptz
language sql stable
set search_path = shelf, pg_temp
as $$
  select (p_day::timestamp at time zone store_tz())
$$;

create or replace function shelf.data_through() returns date
language sql stable
set search_path = shelf, pg_temp
as $$
  select data_through from store_settings where id = 1
$$;

-- Percent change, null when there is no base to compare against.
create or replace function shelf.pct_change(p_current numeric, p_previous numeric) returns numeric
language sql immutable
set search_path = shelf, pg_temp
as $$
  select case when p_previous is null or p_previous = 0 then null
              else round((p_current - p_previous) / abs(p_previous) * 100, 1) end
$$;

-- ---------------------------------------------------------------- daily_sales
-- One row per store day in the range (days with no sales return zeros).
-- p_skus filters to lines of those SKUs; orders then means orders containing them.

create or replace function shelf.daily_sales(p_start date, p_end date, p_skus text[] default null)
returns table (
  day          date,
  orders       integer,
  units        integer,
  gross_sales  numeric,
  discounts    numeric,
  returns      numeric,
  net_sales    numeric,
  cogs         numeric,
  gross_profit numeric
)
language sql stable
set search_path = shelf, pg_temp
as $$
  with days as (
    select d::date as day
    from generate_series(p_start, p_end, interval '1 day') as d
  ),
  sold as (
    select local_day(o.created_at)                     as day,
           count(distinct o.id)                        as orders,
           sum(l.quantity)                             as units,
           sum(l.unit_price * l.quantity)              as gross_sales,
           sum(l.discount_amount)                      as discounts,
           sum(coalesce(l.unit_cost, 0) * l.quantity)  as cogs
    from orders o
    join order_lines l on l.order_id = o.id
    where o.cancelled_at is null
      and o.created_at >= local_start(p_start)
      and o.created_at <  local_start(p_end + 1)
      and (p_skus is null or l.sku = any (p_skus))
    group by 1
  ),
  refunded as (
    select local_day(r.created_at) as day,
           sum(r.amount)           as returns
    from refund_lines r
    join order_lines l on l.id = r.order_line_id
    join orders o      on o.id = r.order_id
    where o.cancelled_at is null
      and r.created_at >= local_start(p_start)
      and r.created_at <  local_start(p_end + 1)
      and (p_skus is null or l.sku = any (p_skus))
    group by 1
  )
  select d.day,
         coalesce(s.orders, 0)::integer,
         coalesce(s.units, 0)::integer,
         coalesce(s.gross_sales, 0),
         coalesce(s.discounts, 0),
         coalesce(r.returns, 0),
         coalesce(s.gross_sales, 0) - coalesce(s.discounts, 0) - coalesce(r.returns, 0),
         coalesce(s.cogs, 0),
         coalesce(s.gross_sales, 0) - coalesce(s.discounts, 0) - coalesce(r.returns, 0) - coalesce(s.cogs, 0)
  from days d
  left join sold s     on s.day = d.day
  left join refunded r on r.day = d.day
  order by d.day
$$;

-- ---------------------------------------------------------------- period_summary
-- The fixed KPI set for one period. Percentages are 0-100, rounded to 1 decimal.

create or replace function shelf.period_summary(p_start date, p_end date, p_skus text[] default null)
returns table (
  orders                  integer,
  units                   integer,
  gross_sales             numeric,
  discounts               numeric,
  returns                 numeric,
  net_sales               numeric,
  cogs                    numeric,
  gross_profit            numeric,
  aov                     numeric,
  gross_margin_pct        numeric,
  discount_rate_pct       numeric,
  refund_rate_pct         numeric,
  returning_customer_pct  numeric,
  new_customer_orders     integer
)
language sql stable
set search_path = shelf, pg_temp
as $$
  with totals as (
    select sum(orders)::integer as orders, sum(units)::integer as units,
           sum(gross_sales) as gross_sales, sum(discounts) as discounts,
           sum(returns) as returns, sum(net_sales) as net_sales,
           sum(cogs) as cogs, sum(gross_profit) as gross_profit
    from daily_sales(p_start, p_end, p_skus)
  ),
  period_orders as (
    select distinct o.id, o.customer_id, o.created_at
    from orders o
    join order_lines l on l.order_id = o.id
    where o.cancelled_at is null
      and o.created_at >= local_start(p_start)
      and o.created_at <  local_start(p_end + 1)
      and (p_skus is null or l.sku = any (p_skus))
  ),
  repeats as (
    select count(*) filter (where exists (
             select 1 from orders prior
             where prior.customer_id = po.customer_id
               and prior.cancelled_at is null
               and prior.created_at < po.created_at
           )) as returning_orders,
           count(*) as all_orders
    from period_orders po
  )
  select t.orders,
         t.units,
         t.gross_sales,
         t.discounts,
         t.returns,
         t.net_sales,
         t.cogs,
         t.gross_profit,
         round((t.gross_sales - t.discounts) / nullif(t.orders, 0), 2),
         round(t.gross_profit / nullif(t.net_sales, 0) * 100, 1),
         round(t.discounts / nullif(t.gross_sales, 0) * 100, 1),
         round(t.returns / nullif(t.gross_sales, 0) * 100, 1),
         round(r.returning_orders::numeric / nullif(r.all_orders, 0) * 100, 1),
         (r.all_orders - r.returning_orders)::integer
  from totals t cross join repeats r
$$;

-- ---------------------------------------------------------------- compare_periods
-- Current vs previous period, one row per metric. For metrics that are already
-- percentages, "change" is the difference in points.

create or replace function shelf.compare_periods(
  p_cur_start date, p_cur_end date,
  p_prev_start date, p_prev_end date,
  p_skus text[] default null
)
returns table (metric text, current_value numeric, previous_value numeric, change numeric, change_pct numeric)
language sql stable
set search_path = shelf, pg_temp
as $$
  with c as (select * from period_summary(p_cur_start, p_cur_end, p_skus)),
       p as (select * from period_summary(p_prev_start, p_prev_end, p_skus)),
       pairs as (
         select v.* from c, p, lateral (values
           (1,  'net_sales',              c.net_sales,              p.net_sales),
           (2,  'orders',                 c.orders::numeric,        p.orders::numeric),
           (3,  'units',                  c.units::numeric,         p.units::numeric),
           (4,  'aov',                    c.aov,                    p.aov),
           (5,  'gross_profit',           c.gross_profit,           p.gross_profit),
           (6,  'gross_margin_pct',       c.gross_margin_pct,       p.gross_margin_pct),
           (7,  'discount_rate_pct',      c.discount_rate_pct,      p.discount_rate_pct),
           (8,  'refund_rate_pct',        c.refund_rate_pct,        p.refund_rate_pct),
           (9,  'returning_customer_pct', c.returning_customer_pct, p.returning_customer_pct),
           (10, 'new_customer_orders',    c.new_customer_orders::numeric, p.new_customer_orders::numeric)
         ) as v(ord, metric, cur, prev)
       )
  select metric, cur, prev, cur - prev, pct_change(cur, prev)
  from pairs
  order by ord
$$;

-- ---------------------------------------------------------------- product_performance
-- Every variant that existed during the period, with its sales and share of revenue.

create or replace function shelf.product_performance(p_start date, p_end date)
returns table (
  sku               text,
  title             text,
  product_type      text,
  units             integer,
  orders            integer,
  gross_sales       numeric,
  discounts         numeric,
  returns           numeric,
  net_sales         numeric,
  gross_profit      numeric,
  gross_margin_pct  numeric,
  revenue_share_pct numeric,
  rank              integer
)
language sql stable
set search_path = shelf, pg_temp
as $$
  with sold as (
    select l.variant_id,
           sum(l.quantity)                             as units,
           count(distinct l.order_id)                  as orders,
           sum(l.unit_price * l.quantity)              as gross_sales,
           sum(l.discount_amount)                      as discounts,
           sum(coalesce(l.unit_cost, 0) * l.quantity)  as cogs
    from orders o
    join order_lines l on l.order_id = o.id
    where o.cancelled_at is null
      and o.created_at >= local_start(p_start)
      and o.created_at <  local_start(p_end + 1)
    group by 1
  ),
  refunded as (
    select l.variant_id, sum(r.amount) as returns
    from refund_lines r
    join order_lines l on l.id = r.order_line_id
    join orders o      on o.id = r.order_id
    where o.cancelled_at is null
      and r.created_at >= local_start(p_start)
      and r.created_at <  local_start(p_end + 1)
    group by 1
  ),
  base as (
    select v.sku, p.title, p.product_type,
           coalesce(s.units, 0)::integer  as units,
           coalesce(s.orders, 0)::integer as orders,
           coalesce(s.gross_sales, 0)     as gross_sales,
           coalesce(s.discounts, 0)       as discounts,
           coalesce(r.returns, 0)         as returns,
           coalesce(s.gross_sales, 0) - coalesce(s.discounts, 0) - coalesce(r.returns, 0) as net_sales,
           coalesce(s.cogs, 0)            as cogs
    from variants v
    join products p     on p.id = v.product_id
    left join sold s     on s.variant_id = v.id
    left join refunded r on r.variant_id = v.id
    where v.created_at < local_start(p_end + 1)
  )
  select sku, title, product_type, units, orders, gross_sales, discounts, returns, net_sales,
         net_sales - cogs,
         round((net_sales - cogs) / nullif(net_sales, 0) * 100, 1),
         round(net_sales / nullif(sum(net_sales) over (), 0) * 100, 1),
         (rank() over (order by net_sales desc))::integer
  from base
  order by net_sales desc, sku
$$;

-- ---------------------------------------------------------------- inventory_status
-- Stock position per variant as of a store day (defaults to the last synced day).
-- avg_daily_units is per in-stock day, so a stockout doesn't make demand look low.
-- A stockout day is a day that ended with zero available.

create or replace function shelf.inventory_status(p_as_of date default null, p_lookback_days integer default 28)
returns table (
  sku              text,
  title            text,
  available        integer,
  units_sold       integer,
  stockout_days    integer,
  avg_daily_units  numeric,
  days_of_cover    numeric
)
language sql stable
set search_path = shelf, pg_temp
as $$
  with params as (
    select coalesce(p_as_of, data_through()) as as_of
  ),
  win as (
    select as_of, as_of - (p_lookback_days - 1) as win_start from params
  ),
  sold as (
    select l.variant_id, sum(l.quantity) as units
    from orders o
    join order_lines l on l.order_id = o.id
    cross join win
    where o.cancelled_at is null
      and o.created_at >= local_start(win.win_start)
      and o.created_at <  local_start(win.as_of + 1)
    group by 1
  ),
  outs as (
    select s.variant_id, count(*) as stockout_days
    from inventory_snapshots s cross join win
    where s.snapshot_date between win.win_start and win.as_of
      and s.available = 0
    group by 1
  ),
  stock as (
    select s.variant_id, s.available
    from inventory_snapshots s cross join win
    where s.snapshot_date = win.as_of
  ),
  base as (
    select v.sku, p.title,
           st.available,
           coalesce(so.units, 0)::integer        as units_sold,
           coalesce(ou.stockout_days, 0)::integer as stockout_days,
           coalesce(so.units, 0)::numeric
             / nullif(p_lookback_days - coalesce(ou.stockout_days, 0), 0) as avg_daily
    from variants v
    join products p on p.id = v.product_id
    join stock st   on st.variant_id = v.id
    left join sold so on so.variant_id = v.id
    left join outs ou on ou.variant_id = v.id
  )
  select b.sku, b.title, b.available, b.units_sold, b.stockout_days,
         round(b.avg_daily, 2)                         as avg_daily_units,
         round(b.available / nullif(b.avg_daily, 0), 1) as days_of_cover
  from base b
  order by 7 nulls last, 1
$$;

-- ---------------------------------------------------------------- watchlist_check
-- One store day per SKU against its trailing same-weekday baseline: the average
-- of the same weekday over the previous 4 weeks. Thresholds live in the config
-- sheet and are applied by the alerts workflow, not here.

create or replace function shelf.watchlist_check(p_day date default null, p_skus text[] default null)
returns table (
  sku             text,
  title           text,
  day             date,
  units           integer,
  net_sales       numeric,
  baseline_units  numeric,
  change_pct      numeric,
  available       integer,
  days_of_cover   numeric
)
language sql stable
set search_path = shelf, pg_temp
as $$
  with params as (
    select coalesce(p_day, data_through()) as d
  ),
  target_days as (
    select d as day, 0 as week_back from params
    union all
    select d - 7 * w, w from params, generate_series(1, 4) as w
  ),
  sold as (
    select l.sku, local_day(o.created_at) as day,
           sum(l.quantity) as units,
           sum(l.unit_price * l.quantity - l.discount_amount) as sales
    from orders o
    join order_lines l on l.order_id = o.id
    cross join params
    where o.cancelled_at is null
      and o.created_at >= local_start(params.d - 28)
      and o.created_at <  local_start(params.d + 1)
      and (p_skus is null or l.sku = any (p_skus))
    group by 1, 2
  ),
  grid as (
    select v.sku, p.title, t.day, t.week_back,
           coalesce(s.units, 0) as units, coalesce(s.sales, 0) as sales
    from variants v
    join products p on p.id = v.product_id
    cross join target_days t
    left join sold s on s.sku = v.sku and s.day = t.day
    where (p_skus is null or v.sku = any (p_skus))
      and v.created_at < local_start(t.day)   -- only weeks the product was on sale
  ),
  agg as (
    select sku, title,
           max(day) filter (where week_back = 0)            as day,
           sum(units) filter (where week_back = 0)          as units,
           sum(sales) filter (where week_back = 0)          as net_sales,
           avg(units) filter (where week_back between 1 and 4) as baseline
    from grid
    group by sku, title
  )
  select a.sku, a.title, a.day, a.units::integer, a.net_sales,
         round(a.baseline, 2),
         pct_change(a.units, a.baseline),
         i.available, i.days_of_cover
  from agg a
  left join inventory_status((select d from params)) i on i.sku = a.sku
  where a.day is not null
  order by a.sku
$$;

-- ---------------------------------------------------------------- new_customer_products
-- Which products show up in customers' first orders: what brings new people in.

create or replace function shelf.new_customer_products(p_start date, p_end date)
returns table (sku text, title text, first_orders integer, share_pct numeric)
language sql stable
set search_path = shelf, pg_temp
as $$
  with firsts as (
    select distinct on (o.customer_id) o.id, o.created_at
    from orders o
    where o.cancelled_at is null and o.customer_id is not null
    order by o.customer_id, o.created_at, o.id
  ),
  in_period as (
    select id from firsts
    where created_at >= local_start(p_start)
      and created_at <  local_start(p_end + 1)
  ),
  counts as (
    select l.sku, count(distinct l.order_id) as n
    from order_lines l
    join in_period f on f.id = l.order_id
    group by 1
  )
  select c.sku, p.title, c.n::integer,
         round(c.n::numeric / nullif((select count(*) from in_period), 0) * 100, 1)
  from counts c
  join variants v on v.sku = c.sku
  join products p on p.id = v.product_id
  order by c.n desc, c.sku
$$;

-- ---------------------------------------------------------------- reset_demo_data
-- Empties the store tables so the demo seed can be reloaded over REST.
-- Refuses to run once real Shopify data has arrived (shop name no longer the demo brand).

create or replace function shelf.reset_demo_data() returns void
language plpgsql volatile
set search_path = shelf, pg_temp
as $$
begin
  if exists (select 1 from store_settings where shop_name <> 'Halden Skin') then
    raise exception 'reset_demo_data only runs on the Halden Skin demo store';
  end if;
  truncate inventory_snapshots, refund_lines, order_lines, orders, customers, variants, products, store_settings;
end $$;

-- Supabase: these functions are for the service role (n8n and the loader) only.
-- Touches the shelf schema only; the other demos in this project are left alone.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    revoke execute on all functions in schema shelf from public, anon, authenticated;
    grant execute on all functions in schema shelf to service_role;
  end if;
end $$;
