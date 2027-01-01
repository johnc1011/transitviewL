# TransitView

A fast, live Brisbane (South East Queensland / TransLink) public transit tracker for **buses, trains, and ferries** — re-architected from a traditional LAMP stack to run serverlessly on **AWS Lambda** at minimal operating cost.

- **License:** [MIT](LICENSE)
- **Self-Hosting Guide:** [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) *(scripted AWS bootstrap + Frontier LLM deployment prompt)*

<table>
  <tr>
    <td width="72%" valign="top">
      <img src="docs/images/overview.png" alt="TransitView desktop overview showing live Brisbane CBD buses, trains, ferries, stop dots, and live upcoming arrivals" />
    </td>
    <td width="28%" valign="top">
      <img src="docs/images/mobile.png" alt="TransitView mobile overview showing live Brisbane CBD buses, trains, ferries, and the swipeable LIVE arrivals drawer" />
    </td>
  </tr>
  <tr>
    <td align="center"><sub><strong>Desktop</strong> — live map &amp; Upcoming Arrivals side by side</sub></td>
    <td align="center"><sub><strong>Mobile</strong> — thumb-friendly map &amp; swipeable LIVE drawer</sub></td>
  </tr>
</table>

> **Optimised for mobile & desktop:** TransitView is built for mobile commuters as well as desktop users (touch-friendly long-press stop selection, swipeable bottom **Arrivals** drawer, and compact mobile vehicle cards). Desktop screenshots are used for the rest of the walkthrough below.

---

## Background: From LAMP to AWS Lambda

TransitView was originally written in **January 2026** as a Vibe Coding experiment running on a traditional LAMP-style stack. In **late 2026**, it was converted to run serverlessly on **AWS Lambda** as an experiment in migrating a live, data-heavy web app from LAMP to Lambda while keeping ongoing cloud costs as close to zero as possible.

---

## Feature Showcase & User Guide

Deploy your own instance (see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)) and use TransitView across desktop or mobile browsers with no account or login required.

### 1. Interactive Multi-Modal Map & Stop Selection

TransitView renders live South East Queensland transit activity on an OpenStreetMap Leaflet canvas with distinct silhouettes and color coding for every mode:
- **Blue buses**, **purple trains**, and **teal CityCat / river ferries**, each labeled with its route code.
- **Zoom-aware stop dots:** Zoom in (`z >= 15`) and green dots appear at every bus, train, and ferry stop in view — automatically aligned with OpenStreetMap stop coordinates so markers sit on the right side of the street. Hover over any dot on desktop to preview its stop name.
- **Selecting stops:** Click (or tap/long-press on touch devices) near any stop to select it. Selected stops turn **red**, immediately populate the **Upcoming Arrivals** panel, and persist across visits. Tap a selected stop again — or remove it from the **Selected Stops** drawer — to unselect it.
- **GPS recentering:** Use the crosshair button in the bottom-right HUD to recenter the map on your current location (with a gentle banner if you're outside Greater Brisbane).

### 2. Live GPS Forecasts vs. Scheduled Arrivals

The **Upcoming Arrivals** panel merges TransLink's daily GTFS schedule with live GTFS-RT `TripUpdates` and `VehiclePositions` every 5 seconds:
- **Live GPS-predicted arrivals** display a solid indigo pin badge and urgency-colored countdown pills (red for imminent, amber for approaching, green for later) alongside the exact predicted arrival time.
- **Scheduled arrivals** display a dashed clock badge when a trip has not yet started reporting live telemetry.
- **Ghost-vehicle filtering:** Pre-start depot vehicles and duplicate trip ghosts are automatically suppressed from the map so you only see active services heading your way.
- **Startup timing diagnostics:** Click the small green connection indicator dot in the top-left of the panel/map to inspect real-time TTFB, first paint, scheduled arrivals, predicted arrivals, and GPS startup timings.

### 3. Route Path Highlighting & Live Vehicle Telemetry

![TransitView route highlight and live vehicle telemetry card for Route 60 across Brisbane CBD](docs/images/route-vehicle.png)

Click any row in **Upcoming Arrivals** — or any vehicle icon on the map — to inspect it in detail:
- **Exact route trace:** Highlights the vehicle's active route shape (`shape_id`) and overlays clickable stop dots along that path so you can see exactly where it goes.
- **Arrival ETA & destination:** Shows when the vehicle was last reported, its headsign/destination, predicted ETA at your selected stop, and final terminus arrival time.
- **Expandable Live Feed details:** Click the chevron on the vehicle card to inspect raw GTFS-RT telemetry — current stop name, scheduled vs. live delay (e.g. `+151s (late)`), stop status (`STOPPED_AT`, `IN_TRANSIT_TO`), vehicle label, trip ID, and live coordinates.

### 4. Saved Stop Lists, Show All Vehicles & Spoken Arrivals

![TransitView slide-out menu showing Saved Stop Lists, Show All Vehicles, and Spoken Arrivals preferences](docs/images/menu-drawer.png)

Open the **Menu** button in the top-right of the map to customize your commute:
- **Selected Stops:** View your active stops at a glance, jump to any stop on the map, or remove individual stops.
- **Saved Stop Lists:** Save your current selection under a custom name (e.g., *Home*, *Work*, *Brisbane CBD*) and switch between different commutes in one tap. Lists are stored locally on your device in `localStorage`.
- **Show All Vehicles:** Toggle on to display up to 100 live buses, trains, and ferries currently inside the visible map viewport (with a live vehicle counter in the top-left corner). Toggle off to keep the map focused strictly on vehicles serving your selected stops.
- **Spoken Arrivals:** Enable hands-free voice announcements using your browser's Web Speech API. TransitView automatically announces your next 3 live arrivals every 30 seconds — ideal when getting ready to walk out the door.
- **Reset All Data:** Cleanly wipes selected stops, saved stop lists, map preferences, and server-side session state after a confirmation prompt.

### 5. Mobile-First Commuter Experience

On phones (as shown in the mobile view at the top of this page), TransitView automatically switches to a thumb-friendly portrait layout:
- **Swipeable Arrivals sheet:** Drag or tap the bottom **Arrivals** handle to switch between collapsed, a compact 3-arrival preview, or the full list — complete with a live status pill (`LIVE`).
- **Compact mobile vehicle card:** Tapping a vehicle opens a bottom card without crowding the map, with the same expandable live-feed telemetry.
- **Automatic inactivity pause:** If a tab sits idle for 15 minutes, TransitView prompts *"Are you still using TransitView?"* and automatically pauses live polling 2 minutes later so forgotten browser tabs never waste battery or AWS invocations.

---

## High-Level Architecture

```mermaid
flowchart LR
    Browser["Browser<br/>(Leaflet + Vanilla JS)"] --> Edge["Static Host & Edge Proxy<br/>(e.g. Cloudflare Pages)"]
    Edge -->|"HTTPS + Origin Secret"| WebFn["AWS Lambda Web Function<br/>(Node.js 24 + node:sqlite)"]
    WebFn --> Sessions["DynamoDB<br/>(Sessions + Demand)"]
    WebFn --> DataBucket["S3 TransitData<br/>(36h Rolling SQLite + GeoJSON)"]
    WebFn --> RtBucket["S3 RealtimeData<br/>(snapshot.json.gz)"]

    Scheduler1["EventBridge<br/>(Daily 03:00 Brisbane)"] --> Refresh["Refresh Lambda<br/>(Python 3.13)"]
    Refresh -->|"TransLink GTFS + OSM"| DataBucket

    Scheduler2["EventBridge<br/>(Every 1 min)"] --> Checker["CollectorChecker Lambda<br/>(128 MiB)"]
    Checker -->|"Only when active"| Collector["Collector Lambda + SQS<br/>(Python 3.13)"]
    Collector -->|"TransLink GTFS-RT"| RtBucket

    Health["StandaloneHealth<br/>(monitoring/)"] -.->|"CloudWatch / S3 / SQS"| SNS["SNS Email Alerts"]
```

TransitView consists of five loosely coupled parts:

1. **Static Frontend & Edge Proxy (`index.html`, `*.js`, `styles.css`, `examples/cloudflare-pages/`):** Versioned, minified vanilla JS + Leaflet served with a strict Content Security Policy (`script-src 'self'`). The included Cloudflare Pages proxy injects origin authentication headers, wakes the collector on page load, and supports an optional first-time user password gate.
2. **Web API (`backend/*.ts`):** A single Node.js 24 AWS Lambda Web Function serving arrivals, vehicle positions, stop lookups, and route GeoJSON. All edge requests are verified against SHA-256 secret digests stored in Lambda environment variables.
3. **Daily Static Data Refresh (`static_data/*.py`):** Runs daily at 03:00 `Australia/Brisbane`. Downloads TransLink's GTFS archive, refines stop coordinates from cached OpenStreetMap data, builds an indexed SQLite database, slices a compact **36-hour rolling gzipped SQLite timetable** for fast Lambda loading, and publishes per-route GeoJSON shapes to S3.
4. **Demand-Driven Realtime Collector (`realtime/*.py`):** Fetches TransLink GTFS-RT feeds every ~20 seconds via an SQS-chained Lambda **only while at least one user is active**, writing a compressed `snapshot.json.gz` to S3.
5. **Standalone Health Monitoring (`monitoring/`):** An optional, independent CloudFormation stack (`StandaloneHealth`) that checks Lambda errors, scheduler health, SQS dead letters, feed errors, timetable size/staleness, route publishing, and forecast matching every 5 minutes and sends consolidated SNS email alerts.

---

## Designing for Minimal Operating Costs

A core goal of converting LAMP to AWS Lambda was eliminating the fixed monthly cost of always-on compute and managed relational databases. Under light personal or small-group usage, the AWS footprint typically costs pennies to a few dollars per month (plus \$0 on free-tier static hosting), compared to tens of dollars per month for an always-on VPS + RDS stack:

- **Scale-to-zero realtime polling:** Instead of polling TransLink 24/7, `Collector` tracks a DynamoDB demand timestamp (`id=realtime`) and shuts down automatically 5 minutes after the last active user request. A tiny 128 MiB `CollectorChecker` verifies demand once a minute and exits immediately when idle.
- **SQLite in S3 instead of RDS/Aurora:** Because transit timetables update at most daily, compiling GTFS into an indexed SQLite file — plus a compact **36-hour rolling gzipped SQLite database** cached in Lambda memory/`/tmp` — eliminates always-on database costs completely while keeping cold starts fast. (During the nightly 23:00–03:00 Brisbane rollover window, the backend seamlessly falls back to the full timetable.)
- **On-demand DynamoDB with TTL:** Both `Sessions` (auto-expiring via TTL) and the single-row `Demand` table use `PAY_PER_REQUEST` billing with zero idle capacity charges.
- **Aggressive caching & conditional requests:**
  - The collector uses HTTP `ETag` conditional requests to TransLink and conditional S3 writes.
  - The web backend caches the S3 snapshot for 5 seconds with conditional `ETag` revalidation and caches route GeoJSON in memory.
  - The browser polls with a `?since=<hash>` content version to skip unchanged payloads and pauses polling automatically after 15 minutes of inactivity.
  - OpenStreetMap stop coordinates are cached in S3 for 7 days rather than queried on every daily refresh.
- **Storage, log, and scaling guardrails:** All CloudWatch log groups enforce **7-day retention**; S3 lifecycle rules expire noncurrent versions after 14 days; old GTFS datasets and Lambda deployment packages are pruned automatically; and the Lambda Web Function caps scaling (`--max-environments 4 --rate-limit 100`) to protect against runaway traffic.
- **Static frontend offloaded to edge hosting:** Serving HTML, CSS, JS, and icons from free-tier edge hosting (such as Cloudflare Pages) keeps AWS compute focused strictly on dynamic API requests.

---

## Repository Map

| Path | Purpose |
| --- | --- |
| `index.html`, `app.js`, `*.js`, `styles.css` | Frontend source (built into `transitview.min.{js,css}` via `npm run build`) |
| `backend/` | TypeScript Node.js 24 Lambda Web Function API (`node:sqlite` + S3/DynamoDB) |
| `realtime/` | Python 3.13 demand-driven GTFS-RT collector Lambda & SQS job chain |
| `static_data/` | Python 3.13 daily GTFS refresh, 36h rolling timetable, OSM stop alignment, & route GeoJSON builder |
| `infrastructure.yaml` | CloudFormation template for S3, DynamoDB, SQS, EventBridge Scheduler, IAM, and Lambdas |
| `deploy.ps1` | End-to-end build, test, bootstrap (`-Bootstrap`), and deployment script |
| `examples/cloudflare-pages/` | Reusable Cloudflare Pages edge proxy, security headers, wake hook, & optional password gate |
| `monitoring/` | Standalone `StandaloneHealth` alerting stack, tests, templates, & registry generator |
| `scripts/` | Frontend bundler (`build_frontend.mjs`), deployment package cleanup, & CloudWatch metric filter setup |
| `tests/` | Offline JavaScript and Python unit test suites |

---

## Offline Testing & Deploying Your Own Instance

### Run Unit Tests Locally (100% Offline, No AWS Account Needed)

```powershell
# Install JS dependencies, build TypeScript + minified frontend bundle, and run JS tests
npm ci
npm run build
npm test

# Install Python test dependencies and run Python tests
python -m pip install -r tests/requirements.txt
python -m pytest -q

# (Optional) Run StandaloneHealth monitoring tests
python -m pip install -r monitoring/requirements-dev.txt
python -m unittest discover -s monitoring/tests -v
```

> **Note:** While the unit test suites run completely offline, running the live TransitView web app requires the AWS S3 timetable, realtime snapshot bucket, and DynamoDB tables created by deploying the stack.

### Deploy to Your Own AWS Account

See **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)** for full step-by-step instructions, including:
- One-command first-time AWS setup via `.\deploy.ps1 -Bootstrap`
- Hosting the static frontend and edge proxy on Cloudflare Pages (with optional first-time password gate)
- Deploying the included `StandaloneHealth` alerting stack
- A ready-to-use **Frontier LLM Deployment Prompt** if you want an AI coding agent with AWS CLI access to provision and verify everything for you.

### Adapting TransitView to Another City

Although configured for Brisbane / South East Queensland (TransLink) out of the box, adapting the architecture to another GTFS + GTFS-RT transit agency only touches a handful of locations:
1. **Static GTFS feed URL & timezone:** `FEED` and `Australia/Brisbane` in [static_data/refresh.py](static_data/refresh.py), [static_data/rolling.py](static_data/rolling.py), [static_data/routes.py](static_data/routes.py), and `DailyRefresh` in [infrastructure.yaml](infrastructure.yaml).
2. **GTFS-RT feed URLs:** `URLS` in [realtime/runtime.py](realtime/runtime.py).
3. **Default map center & region buffer:** `BRISBANE_CENTER` and `MAX_REGION_DISTANCE_KM` in [app.js](app.js) (plus local timezone offset helpers in [backend/arrivals.ts](backend/arrivals.ts) and [ui-handlers.js](ui-handlers.js)).
4. **OSM stop code matching (optional):** `extract_stop_id` in [static_data/osm_stops.py](static_data/osm_stops.py).
