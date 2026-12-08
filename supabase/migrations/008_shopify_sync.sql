-- Shelf Analyst: Shopify sync (the nightly ingest).
--
-- The "Shelf Analyst | Shopify sync" workflow exports the catalog and the orders
-- updated since the last good sync with Shopify bulk operations, turns them into
-- rows in code (n8n/lib/shopify.js), and hands them to these functions:
--
--   sync_begin    store facts from Shopify, decides if a sync is due, opens a run
--   sync_catalog  products, variants, costs, and stock as that day's snapshot
--   sync_orders   one batch of orders with their lines and refunds (upserts)
--   sync_finish   closes the run; only a good run moves data_through
--
-- Privacy: customers keep only their Shopify ID and created date. No names,
-- emails or addresses are ever stored.
--
-- Everything is an upsert keyed on Shopify's IDs, so a failed or repeated run
-- is simply run again: the next run starts from the same point.

create table if not exists shelf.sync_runs (
  id           bigint generated always as identity primary key,
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  status       text        not null default 'running' check (status in ('running', 'ok', 'failed')),
  manual       boolean     not null default false,
  since        timestamptz,          -- orders updated since this time (null: full history)
  through      date        not null, -- store day data_through moves to if the run succeeds
  detail       jsonb       not null default '{}'::jsonb
);

alter table shelf.sync_runs enable row level security;

-- ---------------------------------------------------------------- sync_begin

-- p_shop: { name, timezone, currency } from Shopify's shop query.
-- Returns { due, reason, run_id, since, through, snapshot_date }.
create or replace function shelf.sync_begin(p_shop jsonb, p_manual boolean default false) returns jsonb
language plpgsql volatile
set search_path = shelf, pg_temp
as $$
declare
  v_current  store_settings;
  v_tz       text := coalesce(nullif(p_shop ->> 'timezone', ''), 'America/New_York');
  v_through  date;
  v_since    timestamptz;
  v_running  sync_runs;
  v_run_id   bigint;
begin
  select * into v_current from store_settings where id = 1;
  if v_current.shop_name = 'Halden Skin' then
    raise exception 'The Shopify sync never writes into the Halden Skin demo data. Point it at its own schema.';
  end if;

  -- One sync at a time. A run still open after 50 minutes died mid-way (the hourly
  -- schedule then starts a fresh one from the same point).
  lock table sync_runs in exclusive mode;
  update sync_runs set status = 'failed', finished_at = now(),
         detail = detail || jsonb_build_object('error', 'stopped without finishing')
  where status = 'running' and started_at < now() - interval '50 minutes';
  select * into v_running from sync_runs where status = 'running' order by id desc limit 1;
  if v_running.id is not null then
    return jsonb_build_object('due', false, 'reason', 'another sync is running', 'run_id', v_running.id);
  end if;

  insert into store_settings (id, shop_name, timezone, currency)
  values (1, coalesce(nullif(p_shop ->> 'name', ''), 'Shopify store'), v_tz, coalesce(nullif(p_shop ->> 'currency', ''), 'USD'))
  on conflict (id) do update set shop_name = excluded.shop_name, timezone = excluded.timezone,
                                 currency = excluded.currency, updated_at = now();

  v_through := (now() at time zone v_tz)::date - 1;
  if not p_manual and v_current.data_through >= v_through then
    return jsonb_build_object('due', false, 'reason', 'already synced through ' || v_current.data_through,
                              'through', v_current.data_through);
  end if;

  -- From an hour before the last good run started: orders changed while it ran are caught again.
  select max(started_at) - interval '1 hour' into v_since from sync_runs where status = 'ok';

  insert into sync_runs (manual, since, through) values (p_manual, v_since, v_through) returning id into v_run_id;
  return jsonb_build_object('due', true, 'run_id', v_run_id, 'since', v_since, 'through', v_through,
                            'snapshot_date', v_through, 'timezone', v_tz);
end $$;

-- ---------------------------------------------------------------- sync_catalog

-- p_catalog: { products: [{ id, title, product_type, is_bundle, status, created_at }],
--              variants: [{ id, product_id, sku, title, price, cost, created_at, available }] }
-- available is null for variants whose stock Shopify doesn't track.
-- Products removed in Shopify stay: past orders still need them.
create or replace function shelf.sync_catalog(p_run_id bigint, p_catalog jsonb, p_snapshot_date date) returns jsonb
language plpgsql volatile
set search_path = shelf, pg_temp
as $$
declare
  v_products  int;
  v_variants  int;
  v_stock     int;
begin
  insert into products (id, title, product_type, is_bundle, status, created_at)
  select r.id, r.title, coalesce(r.product_type, ''), coalesce(r.is_bundle, false), coalesce(r.status, 'active'), r.created_at
  from jsonb_populate_recordset(null::products, coalesce(p_catalog -> 'products', '[]')) r
  on conflict (id) do update set title = excluded.title, product_type = excluded.product_type,
                                 is_bundle = excluded.is_bundle, status = excluded.status;
  get diagnostics v_products = row_count;

  -- A SKU that moved to another variant: free it first (SKUs are unique here).
  update variants v set sku = v.sku || '#' || v.id
  from jsonb_populate_recordset(null::variants, coalesce(p_catalog -> 'variants', '[]')) r
  where v.sku = r.sku and v.id <> r.id;

  insert into variants (id, product_id, sku, title, price, cost, created_at)
  select r.id, r.product_id, r.sku, r.title, r.price, r.cost, r.created_at
  from jsonb_populate_recordset(null::variants, coalesce(p_catalog -> 'variants', '[]')) r
  on conflict (id) do update set product_id = excluded.product_id, sku = excluded.sku, title = excluded.title,
                                 price = excluded.price, cost = coalesce(excluded.cost, variants.cost);
  get diagnostics v_variants = row_count;

  -- Stock at sync time stands for the end of the day being synced.
  delete from inventory_snapshots where snapshot_date = p_snapshot_date;
  insert into inventory_snapshots (snapshot_date, variant_id, available)
  select p_snapshot_date, (v ->> 'id')::bigint, (v ->> 'available')::int
  from jsonb_array_elements(coalesce(p_catalog -> 'variants', '[]')) v
  where v ->> 'available' is not null;
  get diagnostics v_stock = row_count;

  update sync_runs set detail = detail || jsonb_build_object('products', v_products, 'variants', v_variants, 'stock_rows', v_stock)
  where id = p_run_id;
  return jsonb_build_object('products', v_products, 'variants', v_variants, 'stock_rows', v_stock);
end $$;

-- ---------------------------------------------------------------- sync_orders

-- Placeholder for order lines whose product was deleted in Shopify, so their
-- sales still count in the totals.
create or replace function shelf.removed_product_variant() returns bigint
language plpgsql volatile
set search_path = shelf, pg_temp
as $$
begin
  insert into products (id, title, product_type, status, created_at)
  values (0, 'Removed product', 'Removed', 'archived', '2000-01-01T00:00:00Z')
  on conflict (id) do nothing;
  insert into variants (id, product_id, sku, title, price, created_at)
  values (0, 0, 'REMOVED-PRODUCT', 'Default Title', 0, '2000-01-01T00:00:00Z')
  on conflict (id) do nothing;
  return 0;
end $$;

-- p_orders: [{ id, order_number, created_at, currency, subtotal_price, total_discounts, total_shipping,
--              total_tax, total_price, discount_code, financial_status, cancelled_at,
--              customer: { id, created_at } | null,
--              lines:   [{ id, product_id, variant_id, sku, quantity, unit_price, discount_amount }],
--              refunds: [{ id, order_line_id, created_at, quantity, amount }] }]
-- Each order arrives whole: lines or refunds no longer in Shopify are removed.
create or replace function shelf.sync_orders(p_run_id bigint, p_orders jsonb) returns jsonb
language plpgsql volatile
set search_path = shelf, pg_temp
as $$
declare
  v_orders   int;
  v_lines    int;
  v_refunds  int;
  v_removed  int;
begin
  drop table if exists in_orders, in_lines, in_refunds;
  create temp table in_orders on commit drop as
  select (o ->> 'id')::bigint as id, o from jsonb_array_elements(coalesce(p_orders, '[]')) o;

  create temp table in_lines on commit drop as
  select l.id, i.id as order_id, l.product_id, l.variant_id, l.sku, l.quantity, l.unit_price, l.discount_amount
  from in_orders i
  cross join lateral jsonb_populate_recordset(null::order_lines, coalesce(i.o -> 'lines', '[]')) l;

  -- Lines whose variant isn't in the catalog (deleted in Shopify) go to the placeholder.
  select count(*) into v_removed from in_lines l where not exists (select 1 from variants v where v.id = l.variant_id);
  if v_removed > 0 then
    perform removed_product_variant();
    update in_lines l set variant_id = 0, product_id = 0, sku = 'REMOVED-PRODUCT'
    where not exists (select 1 from variants v where v.id = l.variant_id);
  end if;
  -- The product is the variant's own, whatever the export said.
  update in_lines l set product_id = v.product_id from variants v where v.id = l.variant_id;

  insert into customers (id, created_at)
  select distinct on ((i.o #>> '{customer,id}')::bigint)
         (i.o #>> '{customer,id}')::bigint, (i.o #>> '{customer,created_at}')::timestamptz
  from in_orders i
  where i.o #>> '{customer,id}' is not null
  on conflict (id) do nothing;

  insert into orders (id, order_number, customer_id, created_at, currency, subtotal_price, total_discounts,
                      total_shipping, total_tax, total_price, discount_code, financial_status, cancelled_at)
  select i.id, (i.o ->> 'order_number')::int, (i.o #>> '{customer,id}')::bigint, (i.o ->> 'created_at')::timestamptz,
         coalesce(i.o ->> 'currency', 'USD'), (i.o ->> 'subtotal_price')::numeric, coalesce((i.o ->> 'total_discounts')::numeric, 0),
         coalesce((i.o ->> 'total_shipping')::numeric, 0), coalesce((i.o ->> 'total_tax')::numeric, 0),
         (i.o ->> 'total_price')::numeric, nullif(i.o ->> 'discount_code', ''),
         coalesce(i.o ->> 'financial_status', 'paid'), (i.o ->> 'cancelled_at')::timestamptz
  from in_orders i
  on conflict (id) do update set order_number = excluded.order_number, customer_id = excluded.customer_id,
    created_at = excluded.created_at, currency = excluded.currency, subtotal_price = excluded.subtotal_price,
    total_discounts = excluded.total_discounts, total_shipping = excluded.total_shipping, total_tax = excluded.total_tax,
    total_price = excluded.total_price, discount_code = excluded.discount_code,
    financial_status = excluded.financial_status, cancelled_at = excluded.cancelled_at;
  get diagnostics v_orders = row_count;

  -- Lines removed from an order in Shopify go (their refunds with them).
  delete from order_lines ol using in_orders i
  where ol.order_id = i.id and not exists (select 1 from in_lines l where l.id = ol.id);

  -- Cost is taken from the variant the first time a line is seen, then kept:
  -- it is the cost at the time of the order, not today's.
  insert into order_lines (id, order_id, product_id, variant_id, sku, quantity, unit_price, unit_cost, discount_amount)
  select l.id, l.order_id, l.product_id, l.variant_id, l.sku, l.quantity, l.unit_price, v.cost, coalesce(l.discount_amount, 0)
  from in_lines l join variants v on v.id = l.variant_id
  on conflict (id) do update set order_id = excluded.order_id, product_id = excluded.product_id,
    variant_id = excluded.variant_id, sku = excluded.sku, quantity = excluded.quantity, unit_price = excluded.unit_price,
    unit_cost = coalesce(order_lines.unit_cost, excluded.unit_cost), discount_amount = excluded.discount_amount;
  get diagnostics v_lines = row_count;

  -- Refunds of a line that isn't on the order (anymore) are left out.
  create temp table in_refunds on commit drop as
  select r.id, i.id as order_id, r.order_line_id, r.created_at, r.quantity, r.amount
  from in_orders i
  cross join lateral jsonb_populate_recordset(null::refund_lines, coalesce(i.o -> 'refunds', '[]')) r
  where exists (select 1 from order_lines ol where ol.id = r.order_line_id and ol.order_id = i.id);

  delete from refund_lines rl using in_orders i
  where rl.order_id = i.id and not exists (select 1 from in_refunds r where r.id = rl.id);

  insert into refund_lines (id, order_id, order_line_id, created_at, quantity, amount)
  select r.id, r.order_id, r.order_line_id, r.created_at, r.quantity, r.amount from in_refunds r
  on conflict (id) do update set order_id = excluded.order_id, order_line_id = excluded.order_line_id,
    created_at = excluded.created_at, quantity = excluded.quantity, amount = excluded.amount;
  get diagnostics v_refunds = row_count;

  update sync_runs set detail = detail || jsonb_build_object(
    'orders',        coalesce((detail ->> 'orders')::int, 0) + v_orders,
    'lines',         coalesce((detail ->> 'lines')::int, 0) + v_lines,
    'refund_lines',  coalesce((detail ->> 'refund_lines')::int, 0) + v_refunds,
    'removed_product_lines', coalesce((detail ->> 'removed_product_lines')::int, 0) + v_removed)
  where id = p_run_id;
  return jsonb_build_object('orders', v_orders, 'lines', v_lines, 'refund_lines', v_refunds, 'removed_product_lines', v_removed);
end $$;

-- ---------------------------------------------------------------- sync_finish

-- p_status 'ok' moves data_through to the run's day; 'failed' leaves everything
-- as it was, so reports hold and the next run starts from the same point.
create or replace function shelf.sync_finish(p_run_id bigint, p_status text, p_detail jsonb default '{}'::jsonb) returns jsonb
language plpgsql volatile
set search_path = shelf, pg_temp
as $$
declare
  v_run sync_runs;
begin
  if p_status not in ('ok', 'failed') then raise exception 'Unknown sync status %', p_status; end if;
  update sync_runs set status = p_status, finished_at = now(), detail = detail || coalesce(p_detail, '{}'::jsonb)
  where id = p_run_id and status = 'running'
  returning * into v_run;
  if v_run.id is null then
    return jsonb_build_object('ok', false, 'reason', 'run not open');
  end if;
  if p_status = 'ok' then
    update store_settings set data_through = greatest(coalesce(data_through, v_run.through), v_run.through), updated_at = now()
    where id = 1;
  end if;
  return jsonb_build_object('ok', true, 'run_id', v_run.id, 'status', v_run.status,
                            'data_through', (select data_through from store_settings where id = 1), 'detail', v_run.detail);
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
