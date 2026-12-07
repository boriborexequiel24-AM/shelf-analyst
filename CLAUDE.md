# Shelf Analyst

AI analyst for Shopify stores, built as a productized n8n template. Portfolio project, client-ready.
Folder is still named `DTC Workflow`; rename to `Shelf Analyst` once the project is done.

## What it does (v1)
1. Ingest: nightly Shopify to Supabase sync (plus a demo-only top-up that adds one synthetic day)
2. Daily pulse email (7:00 store time)
3. Weekly report email (Monday 8:00): KPI table, 1-2 QuickChart images, AI sections "What happened / Why it likely happened / What to do this week"
4. Watchlist alerts in Slack: spike/drop vs trailing 28-day same-weekday average, low stock by days of cover, sent once, Snooze 7 days / Mark handled buttons
5. Slack Q&A agent: OpenAI tool calling over fixed metric tools, memory within a thread
6. Error workflow: if ingest fails, reports hold and Slack gets an alert; every report has a "data through" stamp

Phase 2 (not v1): Meta/Google ad performance, monthly/quarterly review.

## Core rules
- **Code computes, AI explains.** Every number comes from the SQL metric functions in `supabase/migrations/`. OpenAI only writes narrative, using structured outputs. Never let the model calculate.
- Single-tenant: one deployment per client. Everything brand-specific lives in config (Google Sheet), never hardcoded in workflows.
- The client setup guide lives in `private/` and is never committed or mentioned in any README. Tell the user when it's done so they can save it themselves.

## Supabase (shared project)
- Uses the **invoice demo's Supabase project**, shared with the other demos (free plan limit). Everything lives in the **`shelf` schema**. Never create, change or clean up anything in `public` (invoices), `leads`, `ops`, `gym`, `crm` or `support`.
- Every table, index and function in the migrations is schema-qualified, and functions set `search_path = shelf, pg_temp`. A test fails if a migration creates anything outside `shelf`.
- Only `service_role` gets usage on `shelf`; anon and authenticated get nothing, so exposing it in the Data API opens nothing publicly.
- Migrations are run by hand in the Supabase SQL Editor (the Supabase connector isn't used for this project). The seed is too big for the editor, so `npm run load` sends it over REST with the service key and `Content-Profile: shelf`, the same way n8n calls the RPCs.
- The user creates accounts and repos (Supabase, GitHub) themselves. Don't use the Supabase or GitHub connectors.

## Stack
n8n, Shopify, Supabase (Postgres), OpenAI (cheaper model for pulse/alerts, stronger for weekly report and Q&A, names in config), Gmail (SMTP option), Slack, Google Sheets (config), QuickChart.

## Demo data
Fictional brand **Halden Skin** (skincare, 25 SKUs, 365 days ending yesterday). Seeded Node generator in `generator/`, fixed seed, fake customers only (`example.com` emails). Planted storylines: vitamin C serum growth and new-customer pull, SPF summer and moisturizer winter seasonality, night cream decline after a price increase, gentle cleanser stockout, bundle launch lifting AOV, BFCM discounts denting margin.

## Metric definitions (match Shopify's conventions)
- Gross sales = unit price x quantity. Net sales = gross - discounts - returns.
- Returns count on the refund date, not the order date. Returned items are assumed not resellable, so COGS is by order date only.
- AOV = (gross - discounts) / orders. Margin % = gross profit / net sales.
- Returning-customer % = share of orders from customers who had ordered before.
- All dates are in the store timezone from `store_settings`.

## Commands
- `npm run generate` writes `data/generated/seed.sql` and `ground-truth.json` (`--seed`, `--end YYYY-MM-DD`)
- `npm test` loads schema + seed into PGlite (in-process Postgres) and checks the metric SQL against the generator's ground truth
- `npm run load` loads the demo data into Supabase (`shelf` schema) over REST and checks the hosted totals. Needs `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in `.env`. Calls `shelf.reset_demo_data()` first, which refuses to run unless the store is Halden Skin.

## Build phases
1. Schema + generator + ground-truth tests (done 2026-12-07: migrations run in the shared project, `shelf` exposed in the Data API, demo data loaded and checked, anon key refused on `shelf`)
2. Config sheet + daily pulse
3. Weekly report
4. Watchlist alerts
5. Slack Q&A agent
6. Shopify ingest + dev store proof + demo top-up
7. Error workflow + stale-data hold
8. README, sample outputs, Loom script, then the private setup guide
