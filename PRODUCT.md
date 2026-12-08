# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack
Dashboard: Next.js (App Router) + Tailwind 4 in `dashboard/`, deployed on Vercel. Data is read server side only, through the `shelf.dashboard_*` SQL functions with the Supabase service key; nothing reaches the browser but the rendered numbers. The rest of the product is n8n workflows, Supabase (Postgres), OpenAI, Gmail and Slack.

## Users
The owner (or a small team) of a Shopify store doing roughly a few hundred orders a month. They are not analysts. They read the daily pulse email over coffee, get Slack alerts during the day, and open the dashboard when they want to see the picture behind a report: a week, a product, a stock problem, a promotion. Often on a phone, often on a laptop between other work.

## Product Purpose
Shelf Analyst is an AI analyst for one Shopify store: a nightly sync, a daily pulse email, a Monday report, Slack alerts for spikes, drops and low stock, and Slack answers to plain questions. The dashboard shows the same numbers as charts, so the owner can look instead of ask. Success: the owner trusts every number on it because it matches the emails and Slack to the cent.

## Positioning
Code computes, AI explains. Every number comes from tested SQL; the AI only writes the narrative, and a write-up with a number that is not in the data is replaced by a code-written one. The dashboard draws what the SQL returns and does no math of its own.

## Operating Context
- Single tenant: one deployment per client. The demo deployment (fictional skincare brand Halden Skin, synthetic data) is public and read-only; a client deployment sits behind a shared password.
- Periods follow the Slack rules: last 7/30/90 days, this month, last month, custom; the comparison is the period before. Every page says which day the data runs through.
- Report write-ups (daily and weekly) are archived from the day the dashboard shipped.

## Capabilities and Constraints
- Views: Overview, Products (with a page per product), Stock, Customers and discounts, Reports.
- Metric definitions match Shopify's: gross, discounts, returns on the refund date, net sales, AOV, margin, returning-customer share.
- Low stock limit comes from the client's settings (default 14 days of cover).

## Brand Commitments
The dashboard's look: navy #14213D leads, cream #F4EDE0 is the ground, coral #FF6B5B marks small buttons and the current state, a deeper red is reserved for drops and warnings, the system sans. The emails keep their own deep green. Brand-specific values live in config, never hardcoded per client.

## Evidence on Hand
- Demo data: Halden Skin, 25 SKUs, a year of synthetic orders with planted storylines (vitamin C serum growth, cleanser stockout Jul 6 to 15 2026, night cream price increase, bundle launch, BFCM discounts). Label it as demo data; never present it as a real store.
- Sample emails: `docs/samples/`, screenshots in `docs/images/`.
- No real client logos, testimonials or results exist; none may be invented.

## Product Principles
- Every number is traceable to one SQL function and matches the emails and Slack.
- Show the comparison, not just the number: every figure says what it is compared with.
- Calm by default; color only where something needs attention.
- Works on a phone as well as a laptop.

## Accessibility & Inclusion
WCAG AA contrast in light and dark mode, keyboard reachable charts (focus shows what hover shows), a table view behind every chart, reduced motion respected.
