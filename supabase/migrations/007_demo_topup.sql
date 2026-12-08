-- Shelf Analyst: demo top-up (demo deployments only, never a client store).
--
-- The loader generates the Halden Skin history up to yesterday plus about 400
-- future days. Each future day waits in shelf.demo_days as one jsonb payload.
-- A nightly n8n workflow calls shelf.demo_release_days(), which moves every
-- staged day up to yesterday into the live tables, so the demo keeps getting
-- fresh days without anyone reloading it. It catches up on its own if n8n was
-- down for a few days. On a real store the Shopify sync fills these tables
-- instead and demo_days stays empty.

create table if not exists shelf.demo_days (
  day      date  primary key,
  payload  jsonb not null    -- { "orders": [...], "order_lines": [...], ... } rows by table
);

alter table shelf.demo_days enable row level security;

-- Returns { released, from, to, data_through, days_left, last_staged }.
-- p_through defaults to yesterday in the store's timezone. Days are released in
-- order and only right after data_through, so a gap can never be skipped.
create or replace function shelf.demo_release_days(p_through date default null) returns jsonb
language plpgsql volatile
set search_path = shelf, pg_temp
as $$
declare
  v_shop     text;
  v_current  date;
  v_through  date;
  v_from     date;
  v_to       date;
  v_days     int;
begin
  select shop_name, data_through into v_shop, v_current from store_settings where id = 1;
  if v_shop is distinct from 'Halden Skin' then
    raise exception 'demo_release_days only runs on the Halden Skin demo store';
  end if;

  -- Two runs at once would release the same days twice.
  lock table demo_days in exclusive mode;

  v_through := coalesce(p_through, (now() at time zone store_tz())::date - 1);
  select min(day), max(day), count(*)::int into v_from, v_to, v_days
  from demo_days where day <= v_through;

  if v_days > 0 then
    if v_from <> v_current + 1 or v_days <> v_to - v_from + 1 then
      raise exception 'Staged demo days do not continue from % (first staged day %). Reload the demo data.',
        v_current, v_from;
    end if;

    insert into products (id, title, product_type, is_bundle, status, created_at)
    select r.id, r.title, r.product_type, r.is_bundle, r.status, r.created_at
    from demo_days d cross join lateral jsonb_populate_recordset(null::products, d.payload -> 'products') r
    where d.day <= v_through order by d.day;

    insert into variants (id, product_id, sku, title, price, cost, created_at)
    select r.id, r.product_id, r.sku, r.title, r.price, r.cost, r.created_at
    from demo_days d cross join lateral jsonb_populate_recordset(null::variants, d.payload -> 'variants') r
    where d.day <= v_through order by d.day;

    insert into customers (id, first_name, last_name, email, created_at)
    select r.id, r.first_name, r.last_name, r.email, r.created_at
    from demo_days d cross join lateral jsonb_populate_recordset(null::customers, d.payload -> 'customers') r
    where d.day <= v_through order by d.day;

    insert into orders (id, order_number, customer_id, created_at, currency, subtotal_price, total_discounts,
                        total_shipping, total_tax, total_price, discount_code, financial_status, cancelled_at)
    select r.id, r.order_number, r.customer_id, r.created_at, r.currency, r.subtotal_price, r.total_discounts,
           r.total_shipping, r.total_tax, r.total_price, r.discount_code, r.financial_status, r.cancelled_at
    from demo_days d cross join lateral jsonb_populate_recordset(null::orders, d.payload -> 'orders') r
    where d.day <= v_through order by d.day;

    insert into order_lines (id, order_id, product_id, variant_id, sku, quantity, unit_price, unit_cost, discount_amount)
    select r.id, r.order_id, r.product_id, r.variant_id, r.sku, r.quantity, r.unit_price, r.unit_cost, r.discount_amount
    from demo_days d cross join lateral jsonb_populate_recordset(null::order_lines, d.payload -> 'order_lines') r
    where d.day <= v_through order by d.day;

    insert into refund_lines (id, order_id, order_line_id, created_at, quantity, amount)
    select r.id, r.order_id, r.order_line_id, r.created_at, r.quantity, r.amount
    from demo_days d cross join lateral jsonb_populate_recordset(null::refund_lines, d.payload -> 'refund_lines') r
    where d.day <= v_through order by d.day;

    insert into inventory_snapshots (snapshot_date, variant_id, available)
    select r.snapshot_date, r.variant_id, r.available
    from demo_days d cross join lateral jsonb_populate_recordset(null::inventory_snapshots, d.payload -> 'inventory_snapshots') r
    where d.day <= v_through order by d.day;

    delete from demo_days where day <= v_through;
    update store_settings set data_through = v_to, updated_at = now() where id = 1;
  end if;

  return jsonb_build_object(
    'released',     v_days,
    'from',         v_from,
    'to',           v_to,
    'data_through', (select data_through from store_settings where id = 1),
    'days_left',    (select count(*) from demo_days),
    'last_staged',  (select max(day) from demo_days)
  );
end $$;

-- ---------------------------------------------------------------- reset_demo_data: staged days go too

create or replace function shelf.reset_demo_data() returns void
language plpgsql volatile
set search_path = shelf, pg_temp
as $$
begin
  if exists (select 1 from store_settings where shop_name <> 'Halden Skin') then
    raise exception 'reset_demo_data only runs on the Halden Skin demo store';
  end if;
  truncate demo_days, qa_turns, alerts, inventory_snapshots, refund_lines, order_lines, orders, customers, variants, products, store_settings;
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
