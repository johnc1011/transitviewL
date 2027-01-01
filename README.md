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
    subgraph Inputs["External & User Inputs"]
        GTFS["TransLink Nightly GTFS<br/>(Schedules, stops, shapes)"]
        GTFSRT["TransLink Live GTFS-RT<br/>(Vehicle GPS & delays)"]
        OSM["OpenStreetMap<br/>(Stop alignment & map tiles)"]
        GPS["User Input & Device GPS<br/>(Tapped stops, location)"]
    end

    subgraph Ingest["Serverless Pipelines (AWS Lambda)"]
        Refresh["Daily Refresh Lambda<br/>(03:00 nightly)"]
        Collector["Live Collector Lambda<br/>(Demand-driven, ~20s)"]
    end

    subgraph Storage["Serverless Storage (No RDS)"]
        S3Static[("S3: SQLite Timetables<br/>36h rolling + Route GeoJSON")]
        S3Live[("S3: Live Snapshot<br/>snapshot.json.gz")]
        DDB[("DynamoDB<br/>Sessions (TTL) & Demand")]
    end

    subgraph App["Serving & User Experience"]
        WebAPI["Web API Lambda<br/>(Caches SQLite & snapshot)"]
        Edge["Static Host & Edge Proxy<br/>(Assets, origin auth, wake)"]
        UI["Browser UI + localStorage<br/>(Map, Arrivals, Saved Lists, Voice)"]
    end

    GTFS --> Refresh
    OSM -->|"Weekly stop coords"| Refresh
    Refresh --> S3Static

    GTFSRT --> Collector
    Collector --> S3Live
    DDB -.->|"Active within 5 min?"| Collector

    S3Static --> WebAPI
    S3Live --> WebAPI
    DDB <--> WebAPI
    WebAPI <--> Edge
    Edge <--> UI

    OSM -->|"Map tiles"| UI
    GPS --> UI
```

TransitView replaces a traditional LAMP server + relational database with four cleanly separated layers:

1. **External & User Inputs:** Nightly TransLink GTFS schedules, live TransLink GTFS-RT feeds (`VehiclePositions` and `TripUpdates`), OpenStreetMap (map tiles in the browser + weekly stop-pin alignment via Overpass), and the user's device GPS and stop selections.
2. **Serverless Ingestion Pipelines:** A **Daily Refresh Lambda** compiles GTFS + OSM into an indexed SQLite database, a compact 36-hour rolling gzipped SQLite timetable, and per-route GeoJSON shapes; a **Demand-Driven Live Collector Lambda** (chained via SQS and woken by a lightweight 1-minute checker) polls GTFS-RT every ~20 seconds **only while users are active**.
3. **Serverless Storage (No RDS):** Static timetables and route GeoJSON live in **S3**; the latest live snapshot (`snapshot.json.gz`) lives in **S3**; anonymous user sessions (with TTL) and the active-demand flag live in **DynamoDB**; and saved stop lists, preferences, and map state live directly in **browser `localStorage`**.
4. **Serving & User Experience:** A Node.js 24 **AWS Lambda Web Function** merges cached S3 SQLite + live snapshot + DynamoDB sessions behind a **Static Host & Edge Proxy** (`examples/cloudflare-pages/`) that serves static assets, injects origin auth headers, wakes the collector on page load, and supports an optional first-time password gate.

*(Optional operational monitoring — `StandaloneHealth` under [monitoring/](monitoring/README.md) — runs independently outside the core request path to watch Lambda errors, SQS dead letters, feed health, and timetable freshness via CloudWatch and SNS.)*

---

## Why AWS Lambda Web Functions?

TransitView's web API runs on **AWS Lambda Web Functions**, which AWS launched on **October 12, 2026**. Because the initial rollout launched in five regions (`us-east-1`, `us-east-2`, `us-west-2`, `eu-west-1`, and `ap-northeast-1`) and was **not yet available in Australian regions (`ap-southeast-2` / `ap-southeast-4`)**, TransitView defaults to **Asia Pacific (Tokyo, `ap-northeast-1`)** — the closest supported region to Brisbane.

Using a Lambda Web Function made migrating from LAMP dramatically simpler than building on conventional AWS Lambda:

- **Plain HTTP server, zero adapter glue:** [backend/index.ts](backend/index.ts) is a standard Node.js `node:http` server that listens on `AWS_LAMBDA_HTTP_ENDPOINT` in AWS and `127.0.0.1:5001` locally. There is no Lambda event/response translation, no API Gateway proxy schema, and no custom web-adapter layer — the exact same server code runs locally and in production.
- **No API Gateway or Load Balancer:** Lambda Web Functions provide a managed HTTPS endpoint directly with built-in scaling and throttling guardrails (`--max-environments 4 --rate-limit 100`), removing an entire layer of infrastructure templates, route definitions, and API Gateway request fees.
- **Shared warm caches across concurrent requests:** Conventional Lambda handles one request per execution environment, forcing extra cold starts and duplicate downloads under concurrent load. A Lambda Web Function serves concurrent HTTP requests inside a single warm environment, letting multiple users share the loaded 36-hour SQLite timetable in `/tmp`, the 5-second S3 realtime snapshot cache, and cached route GeoJSON in memory.
- **Pay for active work & one-command rollouts:** Pricing bills active CPU and memory rather than idle waiting on S3 or DynamoDB I/O, and deploying versioned revisions is a single `aws lambda-web deploy` command.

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
