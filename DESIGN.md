---
name: Shelf Analyst
description: The dashboard for one Shopify store, in the same voice as the daily and weekly emails.
colors:
  page: "#f4ede0"
  sheet: "#fffcf7"
  sheet-2: "#f9f4ea"
  ink: "#14213d"
  ink-2: "#5a6478"
  line: "#e5dccb"
  axis: "#cdc2ae"
  brand: "#14213d"
  brand-ink: "#f4ede0"
  brand-wash: "#e7e3dc"
  accent: "#ff6b5b"
  accent-hover: "#f45a49"
  accent-ink: "#14213d"
  bar: "#14213d"
  bar-ink: "#f4ede0"
  bar-ink-2: "#aeb5c4"
  bar-hover: "#1f2e50"
  data-1: "#2b4f8e"
  data-2: "#e8604f"
  data-prev: "#aaa396"
  up: "#1a7f37"
  down: "#b42318"
  down-wash: "#fbe8e3"
  page-dark: "#0c1527"
  sheet-dark: "#14213d"
  sheet-2-dark: "#1a2947"
  ink-dark: "#f4ede0"
  ink-2-dark: "#a9b0bf"
  line-dark: "#26355a"
  axis-dark: "#3a4a72"
  brand-dark: "#f4ede0"
  brand-ink-dark: "#14213d"
  brand-wash-dark: "#22325a"
  accent-hover-dark: "#ff8070"
  bar-dark: "#101b33"
  bar-hover-dark: "#1a2947"
  data-1-dark: "#6b95e0"
  data-prev-dark: "#56637f"
  up-dark: "#5cc98a"
  down-dark: "#ff7f8f"
  down-wash-dark: "#3a1f2c"
typography:
  headline:
    fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "26px"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "-0.02em"
  figure:
    fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "22px"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "-0.01em"
    fontFeature: "tnum"
  lead:
    fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "17px"
    fontWeight: 400
    lineHeight: 1.375
  title:
    fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "15px"
    fontWeight: 600
    lineHeight: 1.5
  body:
    fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "13px"
    fontWeight: 500
    lineHeight: 1.4
  tag:
    fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "12px"
    fontWeight: 600
    lineHeight: 1.4
rounded:
  control: "6px"
  sheet: "12px"
  pill: "9999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "16px"
  lg: "20px"
  xl: "24px"
components:
  top-bar:
    backgroundColor: "{colors.bar}"
    textColor: "{colors.bar-ink}"
    height: "60px"
  nav-link:
    textColor: "{colors.bar-ink-2}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "0 12px"
    height: "44px"
  nav-link-current:
    textColor: "{colors.bar-ink}"
    rounded: "{rounded.control}"
  period-chip:
    backgroundColor: "{colors.sheet}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "0 12px"
    height: "40px"
  period-chip-active:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.accent-ink}"
    rounded: "{rounded.control}"
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.accent-ink}"
    rounded: "{rounded.control}"
    padding: "0 16px"
    height: "40px"
  button-primary-hover:
    backgroundColor: "{colors.accent-hover}"
  input-date:
    backgroundColor: "{colors.sheet}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    padding: "0 8px"
    height: "40px"
  sheet:
    backgroundColor: "{colors.sheet}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sheet}"
    padding: "20px"
  tag-demo:
    backgroundColor: "{colors.sheet}"
    textColor: "{colors.ink-2}"
    typography: "{typography.tag}"
    rounded: "{rounded.pill}"
    padding: "2px 8px"
  chip-out-of-stock:
    backgroundColor: "{colors.down}"
    textColor: "{colors.sheet}"
    typography: "{typography.tag}"
    rounded: "{rounded.pill}"
    padding: "2px 8px"
  chip-low-stock:
    backgroundColor: "{colors.down-wash}"
    textColor: "{colors.down}"
    typography: "{typography.tag}"
    rounded: "{rounded.pill}"
    padding: "2px 8px"
---

# Design System: Shelf Analyst

## Overview

**Creative North Star: "The Monday Statement"**

The dashboard reads like the weekly email, not like a cockpit. Every page opens with a sentence (the period, what it is compared with, how fresh the data is), then the figures, then the charts that explain them. A navy top bar over a cream page, warm off-white sheets with hairline borders, navy ink for every word and figure, and small coral touches that show what is pressed or current.

It is dense but calm: an owner should get the answer in under a minute on a phone in the morning or a laptop on Monday. Color is rationed so the few colored things mean something. There are no gradients, glows, icon sidebars or decorative cards; depth comes from the page and sheet tones and a single hairline.

**Key Characteristics:**
- Sentence first, figures second, charts third, on every view.
- Navy leads (top bar and all text), cream is the ground, coral is only for small controls and the current state.
- Off-white sheets with a 1px hairline on cream; no shadows.
- Charts use their own validated pair (a lifted navy blue and a deeper coral); a deeper red is kept for drops and stock warnings.
- System sans with tabular figures wherever numbers line up.
- Light and dark follow the device until the owner flips the toggle in the top bar (the pick is remembered); dark is navy and cream reversed and stepped, not an inversion.

## Colors

Navy and cream carry the page; coral is the one bright note, used small.

### Primary
- **Harbor Navy** (brand, ink, bar): the top bar, the wordmark's ground, every heading, figure and line of body text, links, focus rings on the page, and the weekly tag in Reports. In dark mode the roles swap: navy becomes the sheets and cream the ink.
- **Navy Wash** (brand-wash): the soft fill behind report summaries, meter tracks and daily tags.

### Secondary
- **Cream** (page, brand-ink, bar-ink): the page ground behind every sheet, and the text color on the navy bar.
- **Paper** (sheet) and **Paper Shade** (sheet-2): sheets, inputs, tags, table hover rows.

### Tertiary
- **Coral** (accent, with Harbor Navy text): the active period chip, the active stock window, primary buttons (Show this range, Sign in, Try again), the underline under the current nav link, the wordmark tile and the app icon. Coral is never used as text on cream (2.4:1) and never on a large area.
- **Chart Navy** (data-1): the current period in every chart, sparkline and column. Navy itself is too dark to read as a data color, so charts lift it.
- **Chart Coral** (data-2): the second series (returning customers in the stacked columns). A deeper coral than the button color, checked against Chart Navy with the dataviz validator in light and dark.
- **Last Period Gray** (data-prev): the previous period, always drawn behind the current one.
- **Signal Red** (down) and **Signal Wash** (down-wash): worse-than-before deltas, low stock and out of stock chips, error text. Deeper than coral in light mode and pinker than coral in dark mode, so a warning never reads as a button.
- **Better Green** (up): better-than-before deltas only.

### Neutral
- **Slate Gray** (ink-2): secondary text, axis labels, "vs" notes (5.1:1 on cream).
- **Bar Gray** (bar-ink-2): idle nav links on the navy bar.
- **Hairline** (line): sheet borders, table rules, the gaps between KPI cells.
- **Axis Sand** (axis): chart axis lines, hover borders on chips, scrollbars.

### Named Rules
**The Small Coral Rule.** Coral marks what is pressed, active or current, always as a small fill with navy text or a thin mark. Never a sheet, a banner, a heading or body text.

**The One Alarm Rule.** Signal Red appears only where the owner may need to act: a drop, low stock, out of stock, an error. Never for decoration and never for a button.

**The Lifted Navy Rule.** Interface navy (#14213d) is never a data series; charts use Chart Navy so lines and bars read as color, not as text.

**The Previous Sits Behind Rule.** The previous period is always Last Period Gray and always drawn under the current series.

## Typography

**Display Font:** none. One family throughout.
**Body Font:** the device's system sans (system-ui, with Segoe UI, Roboto, Helvetica Neue, Arial fallbacks)
**Label/Mono Font:** the same family with tabular figures (`font-variant-numeric: tabular-nums`) for values, tables and axes.

**Character:** plain and native, so the numbers do the talking. Weight and size carry hierarchy; there is no second typeface to perform.

### Hierarchy
- **Headline** (600, 26px, 1.25, -0.02em): the view title, one per page.
- **Figure** (600, 22px, 1.25, -0.01em, tabular): KPI values. The report headline on the Reports page uses 21px at the same weight.
- **Lead** (400, 17px, 1.375): the opening sentence under the period bar; the period ranges inside it are 600.
- **Title** (600, 15px): sheet and chart titles.
- **Body** (400, 15px, 1.5): running text, nav links, table cells. Report paragraphs stay under 60ch.
- **Label** (500, 13px): KPI labels, deltas, form labels, footnotes, tooltip rows.
- **Tag** (600, 12px): the Demo data tag and stock chips. 11px is used only for chart tick labels.

### Named Rules
**The Tabular Rule.** Any number that sits in a column, an axis or a KPI uses tabular figures so digits line up across rows and periods.

## Layout

One centered column, max 1152px (Tailwind `max-w-6xl`), 16px side padding on phones and 24px from 640px. The navy top bar runs full width and holds the wordmark and the nav; the page header holds the view title on the left and the store, the Demo data tag and the Data through stamp on the right (stacked under the title on phones).

Each view stacks: header, period bar, the statement sentence, the KPI strip, then sheets. Charts run full width or in a two-column grid from 1024px. The KPI strip is 2 columns on phones, 3 from 640px and 6 from 1024px, its cells divided by 1px hairline gaps rather than separate cards.

Spacing runs on a 4px base: 4 and 8 inside controls, 16 between stacked sheets and inside sheets on phones, 20 inside sheets from 640px, 24 under the page header and statement. Sideways strips (nav, period presets, wide tables) scroll inside themselves, with no scrollbar on the two strips and a 28px fade at the right edge on phones.

## Elevation & Depth

Flat. There are no shadows anywhere. Depth is tone: the navy bar over the cream page, and off-white sheets on cream with a 1px Hairline border. The only floating element is the chart tooltip, a sheet with a hairline border beside the crosshair; it fades in over 125ms and never casts a shadow.

### Named Rules
**The Hairline Rule.** Separation is a 1px Hairline or a tone step, never a shadow or a heavier border.

## Shapes

Gently rounded and consistent. Controls (nav links, period chips, inputs, buttons) use a 6px radius; sheets, the KPI strip and problem panels use 12px; tags and stock chips are full pills. The current-nav underline is a 3px rounded bar. Chart columns are capped at 24px wide with a 2px gap and rounded only at the top. Lines are 2px with round joins; sparklines are 1.5px.

## Components

### Buttons
- **Shape:** gently rounded (6px), 40px tall.
- **Primary:** Coral fill, Harbor Navy text, 14px semibold, 16px side padding. Used once per form (Show this range, Sign in, Try again, Back to the overview).
- **Hover / Focus:** hover darkens to Coral Hover; a 2px Harbor Navy focus ring with 2px offset (coral on the navy bar); press scales to 0.97 over 160ms with the strong ease-out (cubic-bezier(0.23, 1, 0.32, 1)). Disabled drops to 50% opacity.

### Chips (period presets, stock window)
- **Style:** 40px tall (36px for the stock window), 6px radius, Paper fill, Hairline border, navy text at 14px medium.
- **State:** the active chip fills Coral with navy text; idle chips darken their border to Axis Sand on hover. Custom carries a small calendar icon.

### Tags and stock chips
- **Demo data:** a pill with a Hairline border, Slate Gray 12px semibold text, shown on every page of the demo.
- **Weekly / daily (Reports):** weekly is a navy pill with cream text, daily a Navy Wash pill with navy text.
- **Out of stock:** solid Signal Red pill, light text, warning icon.
- **Low stock:** Signal Wash pill with a Signal Red border and text, showing days of cover.
- **Healthy:** no chip; plain Slate Gray text ("42 days").

### Cards / Containers (sheets)
- **Corner Style:** 12px.
- **Background:** Paper.
- **Shadow Strategy:** none (see Elevation & Depth).
- **Border:** 1px Hairline.
- **Internal Padding:** 16px on phones, 20px from 640px. A sheet title (15px semibold) sits on the left of its header row with the legend or a link on the right.

### Inputs / Fields
- **Style:** 40px tall, 6px radius, Hairline border, Paper fill, 15px tabular text, a 13px Slate Gray label above.
- **Focus:** the global 2px Harbor Navy ring.
- **Error:** a 13px Signal Red sentence under the row ("The start date is after the end date."); the submit button disables.

### Navigation
- **Style:** text links on the navy bar, 15px medium, 44px tall, 6px radius, Bar Gray at rest.
- **Hover:** a slightly lighter navy fill, cream text.
- **Current:** cream text with a 3px coral underline, `aria-current="page"`.
- **Mobile:** the wordmark stacks above the nav, which scrolls sideways with a fade; the period is kept when moving between views that use one.

### KPI strip (signature)
Six figures in one sheet split by hairline gaps: label (13px Slate Gray), value (Figure), delta (arrow icon, +x% or pts, Better Green or Signal Red, with a screen-reader word for better or worse), and a sparkline with the previous period in Last Period Gray behind the current Chart Navy line.

### Line chart (signature)
One y axis, solid hairline grid, current period as a 2px Chart Navy line over a faint area, the previous period as a 2px gray line behind it, a dot on the last point. A crosshair tooltip follows the pointer; arrow keys, Home, End and Escape move the same readout for keyboard users, announced through a live region. Every chart has a "Show as table" disclosure under it.

## Do's and Don'ts

### Do:
- **Do** open every view with the statement sentence and the Data through stamp before any figure.
- **Do** put navy text on coral (5.7:1), never white or cream.
- **Do** draw the current period in Chart Navy (#2b4f8e light, #6b95e0 dark) over the previous period in Last Period Gray.
- **Do** use tabular figures for every number that lines up.
- **Do** give every chart a legend when it has two or more series, a crosshair tooltip, keyboard access and a table view.
- **Do** answer every press with scale(0.97) over 160ms, and turn transitions off under reduced motion.
- **Do** dim the old render (opacity 0.55) while a new period loads instead of showing a skeleton.

### Don't:
- **Don't** use coral (#ff6b5b) for text on cream, for large areas, or for warnings.
- **Don't** draw a data series in interface navy (#14213d).
- **Don't** use Signal Red (#b42318 light, #ff7f8f dark) for anything that is not a drop, a stock warning or an error.
- **Don't** use shadows, gradients or glows on sheets, chips or tooltips.
- **Don't** add a second y axis; two measures of different scale get two charts.
- **Don't** put a kicker or eyebrow label above headings.
- **Don't** build a sidebar of icons or a grid of identical KPI cards; the figures share one sheet.
