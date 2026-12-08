---
version: 1
slug: "dashboard-src-app"
primary_target: "dashboard/src/app"
related_targets: []
---

# Surface: Shelf Analyst dashboard

Mode: Operate. Owner of one Shopify store checks results, a product, stock or a promotion; daily on a phone, weekly on a laptop. Task: see the period, what changed, and why, in under a minute. Constraint: every number from `shelf.dashboard_*`, data-through stamp on every page, demo labeled as demo data.

## Direction contract

THESIS: A statement, not a cockpit. Each page reads top to bottom like the Monday email: the sentence-level answer first (period, the comparison, data through), then the figures, then the charts that explain them. Refuses the category default of a sidebar of icons over a grid of identical KPI cards with gradients.

OWN-WORLD: Cream page (#f4ede0), warm off-white sheets (#fffcf7) with hairline borders (#e5dccb), navy #14213d for the top bar and all ink, gray #5a6478, coral #ff6b5b (navy text on it) for small buttons, the active period and the current nav mark, chart pair lifted navy #2b4f8e and deeper coral #e8604f, red #b42318 only for drops, out of stock and low stock. System sans, tabular figures in tables and axes. Dark mode: deep navy #0c1527 page, navy #14213d sheets, cream ink, same roles stepped for dark. (Palette changed by the user on 2026-12-08 from the email green.)

STORY: The owner understands how the period went against the one before, which products moved and why stock or promotions matter, and acts: reorder, check a price, read the write-up.

FIRST VIEWPORT: Top bar: wordmark left, nav right (Overview, Products, Stock, Customers, Reports; scrolls sideways on phones). Page header: the view title left; store name, a Demo data tag on the demo, and the Data through stamp right (under the title on phones). The stamp sits with the page, not the top bar, because each view loads its own numbers and the stamp labels those numbers. Below, one filter row of period presets, then the opening sentence (period vs the period before). Then six KPI figures in one sheet split by hairlines (value, change vs previous period, sparkline with the previous period in gray), then the net sales chart, current navy blue line over the previous period in gray, full width.

FORM: Statement layout, single column sheets, position 1 of 1 (narrow precisely specified request, no roll). seed: none (pinned) "Navy #14213D for the main color of dashboard. Cream #F4EDE0 for the second main color of it. Then add Coral #FF6B5B for the small buttons and small UI colors"; "Overview: KPI tiles (net sales, orders, AOV, margin, returning customers, discount rate) vs the previous period, each with a sparkline; net sales by day vs the previous period; orders and AOV; margin and discount rate".

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
