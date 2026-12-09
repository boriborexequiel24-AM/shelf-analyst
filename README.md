# Shelf Analyst

An AI analyst for Shopify stores, built on n8n. Every morning the owner gets a short email on yesterday's sales, every Monday a weekly report with charts and three plain sections: what happened, why it likely happened, and what to do this week. Slack gets an alert when a product runs low, sells out, or sells far more or less than usual, and anyone on the team can ask it questions like "how did serums do last month?" in a thread.

The rule behind all of it: **code computes, AI explains.** Every number comes from a SQL function that is tested against known answers. The AI only writes the words, and if it writes a number that isn't in the data, the message goes out with a summary written by code instead.

This repo runs on a fictional skincare brand, **Halden Skin**, with a year of generated sales that has real stories planted in it. The Shopify sync is proven on a real Shopify development store, where its totals match Shopify's own reports to the cent.

**Live demo dashboard: [shelf-analyst.vercel.app](https://shelf-analyst.vercel.app)** (demo data, updated every night)

![A weekly report email: headline, what happened, why, what to do, the numbers and two charts](docs/images/weekly-report.png)

## What the owner gets

| | When | Where | What's in it |
|---|---|---|---|
| **Daily pulse** | Every morning (7:00 store time) | Email | Yesterday vs the same day last week and the 28-day average, month to date, top products, unusual sellers, low stock, and a short AI summary. Flags promotion days so a big discount day isn't read as normal growth. |
| **Weekly report** | Monday 8:00 | Email | KPIs vs last week and the 4-week average, sales by day, a 12-week trend, top and rising/falling products, launches, what new customers bought first, discount codes, stock. Up to three suggested actions, each one picked by code from what the data supports. |
| **Watchlist alerts** | Every morning (6:00) | Slack | Out of stock, low stock (days of cover), and sales spikes or drops vs the product's usual for that weekday. Each alert is posted once, with **Snooze 7 days** and **Mark handled** buttons. |
| **Slack questions** | Any time | Slack | Ask in a DM or mention the bot. Answers in the thread, remembers the thread, and only uses numbers from eight fixed metric tools. |
| **Dashboard** | Any time | Web | The same numbers as charts: sales vs the period before, every product with its trend and stock, days of cover, new and returning customers, discount codes, and every report that went out. |
| **Health** | Hourly, and on any failure | Slack | A workflow crashed, the data is late, or a report gave up. Reports never go out with old numbers; they wait, and Slack says what is waiting. |

<table>
<tr>
<td width="50%"><img src="docs/images/daily-pulse.png" alt="A daily pulse email for Black Friday"></td>
<td width="50%"><img src="docs/images/slack-alert.png" alt="A Slack stock alert after someone clicked Mark handled"><br><br><img src="docs/images/slack-question.png" alt="A question answered in a Slack thread"></td>
</tr>
</table>

The full sample emails are in [`docs/samples/`](docs/samples), written by the real model from the demo data (`npm run samples`).

## The dashboard

See it live at **[shelf-analyst.vercel.app](https://shelf-analyst.vercel.app)**, running on the Halden Skin demo data.

[![The dashboard overview: six key figures against the previous 30 days, each with a sparkline, and daily net sales against the period before](docs/images/dashboard.png)](https://shelf-analyst.vercel.app)

A Next.js app in `dashboard/` that draws what the SQL returns and does no math of its own, so a number on a chart is the same number as in the email and in Slack.

- **Overview:** net sales, orders, average order, margin, returning customers and discount rate against the period before, each with its trend, and the charts behind them.
- **Products:** every product with its sales, change, margin, a sparkline and its stock; the biggest risers and fallers; a page per product with its sales, units and stock over time.
- **Stock:** days of cover for every product against the low stock limit, and every stockout in the last 90 days to a year.
- **Customers and discounts:** new and returning customers over time, what new customers bought first, and what each discount code cost.
- **Reports:** the daily pulse and weekly write-ups as they were sent.

Periods match the Slack answers (last 7, 30 or 90 days, this month, last month, or any range), every page says which day the data runs through, and every chart has a tooltip, keyboard reading and a table view. It follows the device's light or dark mode, has a toggle to switch, and works on a phone. The database key stays on the server; a client deployment sits behind a password.

## How it fits together

![Architecture: Shopify data flows into Supabase, where SQL computes every number. n8n workflows send the emails and Slack messages, and OpenAI writes only the words](docs/images/architecture.svg)

- **n8n** runs everything: eight workflows, each on an hourly schedule with a "Run now" webhook. They are generated by `scripts/build-workflows.js`, and the code inside them is pasted from `n8n/lib/*.js`, the same files the tests run.
- **Supabase (Postgres)** holds the store data and does all the math, in the `shelf` schema.
- **OpenAI** writes the summaries (a small model for the daily pulse, a stronger one for the weekly report and questions) through the Responses API with strict JSON schemas.
- **A Google Sheet** is the control panel: who gets the emails, what time, which Slack channels, alert limits, AI models, and one row per product to watch or ignore.

## Code computes, AI explains

1. SQL returns every figure for the report: totals, comparisons, rankings, stock cover.
2. Code turns them into a list of facts, already formatted ("$26,247", "+93.3% vs the 4-week average"). In the weekly report, changes under 5% become "steady", so the AI doesn't make a story out of noise.
3. The AI writes from those facts only. It can suggest an action only from a list code has already decided is supported (reorder this product, review a price that cut sales, check what a promotion cost).
4. Before sending, every number in the AI text is looked up in the facts. Any number that isn't there, or letters from another alphabet, and the code-written summary goes out instead. The footer says which one the reader got.

## Reliable by design

- **Sent once.** Every scheduled report claims its day in the database first, so a retry or an overlapping run can't send it twice. Alerts are posted once and stay quiet while the problem lasts. Slack questions are answered once even though Slack delivers a mention twice.
- **No stale numbers.** Reports go out only once the data has reached yesterday. Until then they hold and retry each hour, and Health tells Slack what is waiting, then replies in the same thread when the data is back or the day ended without it.
- **Failures are loud.** Every workflow names the Health workflow as its n8n error workflow. A crash posts one message per workflow per day (the step, the error, a link to the run), updated with a count if it keeps happening. A crashed Shopify sync is closed at once, so the next run picks up from the same point.
- **Every report is stamped** with the day its data runs through, and every alert with the day it checked.
- **Secrets stay in n8n.** Slack requests are checked against Slack's signature, webhooks need a secret header, and the database schema is closed to the public API keys.

## The Shopify sync

- Runs hourly until yesterday is in, using Shopify **bulk operations** (one export for the catalog, one for orders changed since the last good sync). Refund lines are read separately, a few per request.
- Orders are dated the way Shopify's own reports date them, returns count on the refund date, test orders and gift cards are skipped, and money is summed in cents.
- Customers are stored as a Shopify ID and a sign-up date only. No names, emails or addresses.
- **Proof:** on a development store with 20 orders, two discount codes, returning customers and a refund, `npm run check-sync` compared Shopify's own ShopifyQL totals with the synced data for 30 days: orders, gross sales, discounts, returns and net sales all matched exactly.

## The demo store

Halden Skin sells 25 skincare products. `generator/` builds a year of orders from a fixed seed, so the same stories always land on the same dates:

- a vitamin C serum that keeps growing and brings in new customers
- SPF selling in summer, moisturizer in winter
- the gentle cleanser out of stock Jul 6 to 15, 2026
- the night cream falling after a price increase on Aug 4, 2026
- bundles launched Oct 3, 2026, lifting order value
- Black Friday weekend (Nov 27 to 30, 2026) with discounts that dent the margin

A small workflow releases one more generated day every night, so the demo always has "yesterday".

## Costs

About $0.0004 per daily pulse, $0.015 per weekly report and $0.002 to $0.003 per Slack question at current OpenAI prices. Alerts and Health use no AI. n8n, Supabase and Slack fit their free or existing plans for a single store.

## Repo layout

- `supabase/migrations/` : the schema and every metric function (run in order)
- `n8n/lib/` : the logic inside the workflows (facts, prompts, number checks, emails, Slack messages, Shopify parsing)
- `n8n/workflows/` : the eight workflows as n8n JSON, with placeholders instead of private values
- `scripts/` : build and deploy the workflows, set up the config Sheet, load the demo data, sync checks, prompt evaluations
- `dashboard/` : the dashboard (Next.js), reading the `dashboard_*` SQL functions
- `generator/` : the Halden Skin data generator and its ground truth
- `tests/` : 209 tests, run with `npm test`
- `slack/app-manifest.json` : the Slack app
- `docs/` : sample emails and images

## Setup in short

1. Run the migrations in a Supabase project and expose the `shelf` schema to the Data API (only the service role can use it).
2. Fill in `.env` from `.env.example`: Supabase, n8n, OpenAI, the Slack app, the Shopify app, and `SHELF_DEMO=off` for a real store.
3. `npm run setup-sheet` creates the config Sheet, `npm run deploy` builds the workflows and switches them on.
4. Run the Shopify sync once, then `npm run check-sync` to compare it with Shopify's own numbers.
5. Deploy `dashboard/` on Vercel with the variables in `dashboard/.env.example` (a password for a real store).

## Testing

`npm test` loads the schema and a full year of demo data into an in-process Postgres (PGlite) and checks:

- every metric against totals computed separately by the generator, and every dashboard chart point against the same totals
- the planted stories (for example, the cleanser stockout is the only one ever)
- report claims, holds and retries, alert lifecycles, snooze and handled buttons
- the AI number check, the fallbacks, and every Slack question tool
- the Shopify sync on Shopify-shaped export files, including edits, refunds and removed products
- Health incidents for late data, skipped days and repeated crashes
- every Code node and expression exactly as built into the workflows

Prompt changes are tried with real OpenAI calls first: `npm run eval-pulse`, `eval-weekly` and `eval-qa` run the prompts on the days and questions that tend to go wrong.

## Limits

- One store per deployment, by design: everything brand-specific is in the Sheet, nothing in the workflows.
- Data is synced hourly until yesterday is complete, so "today" is never reported.
- Margin is only as good as the "cost per item" in Shopify: a product without one counts as costing nothing.
- Shopify gives an app 60 days of order history unless the store approves `read_all_orders`. Bulk exports need an IP allowlist on the app, and Shopify switches them off after 60 days without a bulk query.
- Ad spend (Meta, Google) and monthly reviews are planned next, not in this version.
