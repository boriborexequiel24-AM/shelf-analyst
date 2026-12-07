-- Shelf Analyst: core store data, mirrored from Shopify by the ingest workflow.
-- IDs are Shopify's own numeric IDs so re-syncs upsert instead of duplicating.
--
-- Everything lives in the `shelf` schema. The Supabase project is shared with
-- other demos (public, leads, ops, gym, crm, support): never touch those here.

create schema if not exists shelf;

-- One row: facts about the store that every metric depends on.
create table if not exists shelf.store_settings (
  id            smallint primary key default 1 check (id = 1),
  shop_name     text        not null,
  timezone      text        not null default 'America/New_York',  -- IANA name, from Shopify shop.iana_timezone
  currency      text        not null default 'USD',
  data_through  date,                                             -- last full store-day synced; reports refuse to run past it
  updated_at    timestamptz not null default now()
);

create table if not exists shelf.products (
  id            bigint primary key,
  title         text        not null,
  product_type  text        not null,          -- category: Cleanser, Serum, Moisturizer, SPF, Treatment, Bundle
  is_bundle     boolean     not null default false,
  status        text        not null default 'active',
  created_at    timestamptz not null
);

create table if not exists shelf.variants (
  id            bigint primary key,
  product_id    bigint      not null references shelf.products (id),
  sku           text        not null unique,
  title         text        not null,
  price         numeric(12,2) not null,        -- current price; historical prices live on order_lines
  cost          numeric(12,2),                 -- unit cost (Shopify inventory_item.cost)
  created_at    timestamptz not null
);

create table if not exists shelf.customers (
  id            bigint primary key,
  first_name    text,
  last_name     text,
  email         text,
  created_at    timestamptz not null
);

create table if not exists shelf.orders (
  id               bigint primary key,
  order_number     integer     not null,
  customer_id      bigint      references shelf.customers (id),
  created_at       timestamptz not null,
  currency         text        not null default 'USD',
  subtotal_price   numeric(12,2) not null,     -- line totals before discounts
  total_discounts  numeric(12,2) not null default 0,
  total_shipping   numeric(12,2) not null default 0,
  total_tax        numeric(12,2) not null default 0,
  total_price      numeric(12,2) not null,
  discount_code    text,
  financial_status text        not null default 'paid',
  cancelled_at     timestamptz
);

create index if not exists orders_created_at_idx  on shelf.orders (created_at);
create index if not exists orders_customer_id_idx on shelf.orders (customer_id, created_at);

create table if not exists shelf.order_lines (
  id               bigint primary key,
  order_id         bigint      not null references shelf.orders (id) on delete cascade,
  product_id       bigint      not null references shelf.products (id),
  variant_id       bigint      not null references shelf.variants (id),
  sku              text        not null,
  quantity         integer     not null check (quantity > 0),
  unit_price       numeric(12,2) not null,     -- price actually charged at the time of the order
  unit_cost        numeric(12,2),              -- cost snapshot at the time of the order
  discount_amount  numeric(12,2) not null default 0
);

create index if not exists order_lines_order_id_idx   on shelf.order_lines (order_id);
create index if not exists order_lines_variant_id_idx on shelf.order_lines (variant_id);

-- Refunds count on the day they happen (Shopify convention), not the order day.
create table if not exists shelf.refund_lines (
  id             bigint primary key,
  order_id       bigint      not null references shelf.orders (id) on delete cascade,
  order_line_id  bigint      not null references shelf.order_lines (id) on delete cascade,
  created_at     timestamptz not null,
  quantity       integer     not null check (quantity > 0),
  amount         numeric(12,2) not null
);

create index if not exists refund_lines_created_at_idx on shelf.refund_lines (created_at);

-- End-of-day stock per variant, written by the nightly ingest.
create table if not exists shelf.inventory_snapshots (
  snapshot_date  date    not null,
  variant_id     bigint  not null references shelf.variants (id),
  available      integer not null,
  primary key (snapshot_date, variant_id)
);

-- Supabase exposes the public schema through its REST API. With RLS on and no
-- policies, only the service role (used by n8n) can read or write these tables.
alter table shelf.store_settings      enable row level security;
alter table shelf.products            enable row level security;
alter table shelf.variants            enable row level security;
alter table shelf.customers           enable row level security;
alter table shelf.orders              enable row level security;
alter table shelf.order_lines         enable row level security;
alter table shelf.refund_lines        enable row level security;
alter table shelf.inventory_snapshots enable row level security;

-- Only the service role gets into the schema. anon and authenticated get no
-- usage at all, so exposing `shelf` in the Data API opens nothing to the public.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant usage on schema shelf to service_role;
    grant all on all tables in schema shelf to service_role;
    alter default privileges in schema shelf grant all on tables to service_role;
  end if;
end $$;
