-- Shelf Analyst: weekly report.
-- weekly_report() returns every number the weekly email shows for one 7-day
-- week, in one call: KPIs against last week and the 4-week average, the daily
-- and 12-week series behind the charts, products that rose or fell (with the
-- facts that might explain why), new launches, discount codes and stock.

create or replace function shelf.weekly_report(p_week_start date default null, p_low_stock_days numeric default 14)
returns jsonb
language sql stable
set search_path = shelf, pg_temp
as $$
  with w as (
    select coalesce(p_week_start, data_through() - 6) as ws
  ),
  w2 as (
    select ws,
           ws + 6   as we,     -- this week
           ws - 7   as lws,    -- last week
           ws - 1   as lwe,
           ws - 28  as bs,     -- the 4 weeks before this one
           ws - 364 as lys,    -- same weekdays last year
           ws - 358 as lye,
           (select min(local_day(created_at)) from orders where cancelled_at is null) as first_day
    from w
  ),
  cur as (select s.* from w2, period_summary(w2.ws, w2.we) s),
  lw  as (select s.* from w2, period_summary(w2.lws, w2.lwe) s),
  b4  as (select s.* from w2, period_summary(w2.bs, w2.lwe) s),
  ly  as (select s.* from w2, period_summary(w2.lys, w2.lye) s where w2.lys >= w2.first_day),
  pc  as (select p.* from w2, product_performance(w2.ws, w2.we) p),
  pl  as (select p.* from w2, product_performance(w2.lws, w2.lwe) p),
  pb  as (select p.* from w2, product_performance(w2.bs, w2.lwe) p),
  inv7 as (select i.* from w2, inventory_status(w2.we, 7) i),
  -- The latest list-price change per product in the last 8 weeks (discounts
  -- are separate, so unit_price only moves when the price itself changed).
  daily_price as (
    select l.sku, local_day(o.created_at) as day, max(l.unit_price) as price
    from orders o
    join order_lines l on l.order_id = o.id
    cross join w2
    where o.cancelled_at is null
      and o.created_at >= local_start(w2.ws - 49)
      and o.created_at <  local_start(w2.we + 1)
    group by 1, 2
  ),
  price_change as (
    select distinct on (sku) sku, day, prev_price, price
    from (select sku, day, price, lag(price) over (partition by sku order by day) as prev_price from daily_price) x
    where prev_price is not null and price <> prev_price
    order by sku, day desc
  ),
  -- Each product this week against its weekly average over the 4 weeks before,
  -- with price, discount and stock facts that may explain a change.
  prod as (
    select c.sku, c.title, c.units, c.net_sales,
           round(b.units / 4.0, 1)                                        as usual_units,
           round(b.net_sales / 4, 2)                                      as usual_net_sales,
           c.net_sales - round(b.net_sales / 4, 2)                        as net_sales_change,
           pct_change(c.net_sales, b.net_sales / 4)                       as net_sales_change_pct,
           pct_change(c.units, b.units / 4.0)                             as units_change_pct,
           case when pch.sku is not null then
             jsonb_build_object('on', pch.day, 'from', pch.prev_price, 'to', pch.price) end as price_change,
           round(c.discounts / nullif(c.gross_sales, 0) * 100, 1)         as discount_rate_pct,
           round(b.discounts / nullif(b.gross_sales, 0) * 100, 1)         as usual_discount_rate_pct,
           coalesce(i.stockout_days, 0)                                   as days_out_of_stock
    from pc c
    join pb b using (sku)
    left join inv7 i using (sku)
    left join price_change pch on pch.sku = c.sku
    cross join w2
    where b.units >= 12             -- sells at least 3 a week normally
      and w2.bs >= w2.first_day     -- a full 4 weeks of history to compare with
      -- big enough to matter: at least 1% of the store's net sales this week
      and abs(c.net_sales - b.net_sales / 4) >= 0.01 * (select net_sales from cur)
  )
  select jsonb_build_object(
    'store', (select jsonb_build_object('name', shop_name, 'currency', currency, 'timezone', timezone,
                                        'data_through', data_through) from store_settings),
    'week',      jsonb_build_object('from', w2.ws,  'to', w2.we),
    'last_week', jsonb_build_object('from', w2.lws, 'to', w2.lwe),
    'baseline',  jsonb_build_object('from', w2.bs,  'to', w2.lwe),
    'this_week',      (select to_jsonb(cur) from cur),
    'last_week_kpis', (select to_jsonb(lw) from lw),
    -- Comparisons are null when the store has no full history for that period yet.
    'vs_last_week', (
      select jsonb_object_agg(c.metric, jsonb_build_object('change', c.change, 'change_pct', c.change_pct))
      from compare_periods(w2.ws, w2.we, w2.lws, w2.lwe) c
      where w2.lws >= w2.first_day
    ),
    'four_week_avg', (
      select jsonb_build_object(
        'net_sales',              round(b4.net_sales / 4, 2),
        'orders',                 round(b4.orders / 4.0, 1),
        'units',                  round(b4.units / 4.0, 1),
        'new_customer_orders',    round(b4.new_customer_orders / 4.0, 1),
        'aov',                    b4.aov,
        'gross_margin_pct',       b4.gross_margin_pct,
        'discount_rate_pct',      b4.discount_rate_pct,
        'returning_customer_pct', b4.returning_customer_pct)
      from b4
      where w2.bs >= w2.first_day
    ),
    'vs_4_week_avg', (
      select jsonb_build_object(
        'net_sales_pct',            pct_change(cur.net_sales, b4.net_sales / 4),
        'orders_pct',               pct_change(cur.orders, b4.orders / 4.0),
        'units_pct',                pct_change(cur.units, b4.units / 4.0),
        'new_customer_orders_pct',  pct_change(cur.new_customer_orders, b4.new_customer_orders / 4.0),
        'aov_pct',                  pct_change(cur.aov, b4.aov),
        'gross_margin_pts',         cur.gross_margin_pct - b4.gross_margin_pct,
        'discount_rate_pts',        cur.discount_rate_pct - b4.discount_rate_pct,
        'returning_customer_pts',   cur.returning_customer_pct - b4.returning_customer_pct)
      from cur, b4
      where w2.bs >= w2.first_day
    ),
    -- Only when the store has sales history for the whole week a year ago.
    'same_week_last_year', (
      select jsonb_build_object('from', w2.lys, 'to', w2.lye, 'net_sales', ly.net_sales, 'orders', ly.orders,
                                'net_sales_change_pct', pct_change(cur.net_sales, ly.net_sales))
      from ly, cur
    ),
    'daily', (
      select jsonb_agg(jsonb_build_object('day', d.day, 'net_sales', d.net_sales, 'orders', d.orders,
                                          'last_week_net_sales', l.net_sales) order by d.day)
      from daily_sales(w2.ws, w2.we) d
      join daily_sales(w2.lws, w2.lwe) l on l.day = d.day - 7
    ),
    -- Net sales for this week and the 11 before it (weeks before the first sale are left out).
    'weekly_trend', (
      select jsonb_agg(jsonb_build_object('week_start', t.week_start, 'net_sales', t.net_sales, 'orders', t.orders)
                       order by t.week_start)
      from (
        select (w2.ws - 77) + 7 * ((d.day - (w2.ws - 77)) / 7) as week_start,
               sum(d.net_sales) as net_sales, sum(d.orders)::integer as orders
        from daily_sales(w2.ws - 77, w2.we) d
        group by 1
      ) t
      where t.week_start >= w2.first_day
    ),
    'top_products', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'sku', c.sku, 'title', c.title, 'units', c.units, 'net_sales', c.net_sales,
               'share_pct', c.revenue_share_pct,
               'last_week_net_sales', l.net_sales,
               'vs_last_week_pct', pct_change(c.net_sales, l.net_sales))
             order by c.net_sales desc, c.sku), '[]'::jsonb)
      from (select * from pc where units > 0 order by net_sales desc, sku limit 5) c
      left join pl l using (sku)
    ),
    'rising', (
      select coalesce(jsonb_agg(to_jsonb(r) order by r.net_sales_change desc, r.sku), '[]'::jsonb)
      from (select * from prod where net_sales_change_pct >= 20
            order by net_sales_change desc, sku limit 3) r
    ),
    'falling', (
      select coalesce(jsonb_agg(to_jsonb(f) order by f.net_sales_change, f.sku), '[]'::jsonb)
      from (select * from prod where net_sales_change_pct <= -20
            order by net_sales_change, sku limit 3) f
    ),
    -- Products first listed in the last 14 days.
    'new_products', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'sku', c.sku, 'title', c.title, 'launched', local_day(p.created_at),
               'units', c.units, 'net_sales', c.net_sales)
             order by c.net_sales desc, c.sku), '[]'::jsonb)
      from pc c
      join variants v on v.sku = c.sku
      join products p on p.id = v.product_id
      where local_day(p.created_at) between w2.we - 13 and w2.we
    ),
    'new_customers', (
      select jsonb_build_object(
        'orders', cur.new_customer_orders,
        'first_order_products', (
          select coalesce(jsonb_agg(jsonb_build_object('sku', n.sku, 'title', n.title,
                                    'first_orders', n.first_orders, 'share_pct', n.share_pct)
                 order by n.first_orders desc, n.sku), '[]'::jsonb)
          from (select * from new_customer_products(w2.ws, w2.we)
                order by first_orders desc, sku limit 3) n))
      from cur
    ),
    'discount_codes', (
      select coalesce(jsonb_agg(jsonb_build_object('code', x.code, 'orders', x.orders, 'discounts', x.discounts)
             order by x.orders desc, x.code), '[]'::jsonb)
      from (
        select o.discount_code as code, count(*)::integer as orders, sum(o.total_discounts) as discounts
        from orders o
        where o.cancelled_at is null and o.discount_code is not null
          and o.created_at >= local_start(w2.ws) and o.created_at < local_start(w2.we + 1)
        group by 1
        order by 2 desc, 1
        limit 3
      ) x
    ),
    'stockouts', (
      select coalesce(jsonb_agg(jsonb_build_object('sku', i.sku, 'title', i.title, 'days_out_of_stock', i.stockout_days)
             order by i.stockout_days desc, i.sku), '[]'::jsonb)
      from inv7 i
      where i.stockout_days > 0
    ),
    'low_stock', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'sku', i.sku, 'title', i.title, 'available', i.available,
               'avg_daily_units', i.avg_daily_units, 'days_of_cover', i.days_of_cover)
             order by i.days_of_cover nulls first, i.sku), '[]'::jsonb)
      from inventory_status(w2.we) i
      where i.available = 0 or i.days_of_cover < p_low_stock_days
    ),
    'low_stock_days', p_low_stock_days
  )
  from w2
$$;

-- Service role only (same rule as 002 and 003, for the function added here).
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    revoke execute on all functions in schema shelf from public, anon, authenticated;
    grant execute on all functions in schema shelf to service_role;
  end if;
end $$;
