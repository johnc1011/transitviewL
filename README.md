# TransitView

A lightweight, live Brisbane (South East Queensland / TransLink) public transit tracker for buses, trains, and ferries — built to run serverlessly on AWS Lambda at minimal operating cost.

- **License:** [MIT](LICENSE)

---

## Background: From LAMP to AWS Lambda

TransitView started in **January 2026** as a Vibe Coding experiment running on a traditional LAMP-style stack. In **late 2026**, it was re-architected and converted to run serverlessly on **AWS Lambda** as an experiment in migrating a live, data-heavy web application from LAMP to Lambda while keeping ongoing cloud costs as close to zero as possible.

## Key Features

- **Live arrival forecasts** for any stops you select on the map, blending TransLink GTFS schedules with real-time GTFS-RT `TripUpdates` and `VehiclePositions`.
- **Interactive Leaflet map** with distinct bus, train, and ferry icons, route path highlighting, zoom-aware stop dots (aligned with OpenStreetMap stop locations), and an optional **Show All Vehicles** toggle (up to 100 visible vehicles in view).
- **Spoken arrivals** via the browser's Web Speech API.
- **Named saved stop lists** persisted locally in `localStorage` and synced per anonymous session.
- **Built-in standalone monitoring** (`monitoring/`) for alerting on feed errors, stale timetables, dead-letter queues, and Lambda failures.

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

TransitView has five small, loosely coupled pieces:

1. **Frontend (`index.html`, `*.js`, `styles.css` -> `transitview.min.{js,css}`):** Static HTML/CSS/JS served from a CDN/static host with a strict Content Security Policy (`script-src 'self'`). An optional edge proxy (`examples/cloudflare-pages/`) injects origin authentication headers, wakes the collector on page load, and supports an optional first-time access password.
2. **Web API (`backend/*.ts`):** A single Node.js 24 AWS Lambda Web Function that serves arrivals, live vehicle positions, stop lookups, and route GeoJSON. All requests from the edge are verified against SHA-256 secret hashes stored in environment variables.
3. **Daily Static Data Refresh (`static_data/*.py`):** Runs once daily at 03:00 `Australia/Brisbane`. Downloads TransLink's GTFS archive, refines stop coordinates using cached OpenStreetMap data, builds an indexed SQLite database, slices a compact **36-hour rolling gzipped SQLite timetable** for fast Lambda loading, and publishes per-route GeoJSON shapes to S3.
4. **Demand-Driven Realtime Collector (`realtime/*.py`):** Fetches TransLink GTFS-RT feeds every ~20 seconds via an SQS-chained Lambda **only while someone is actively viewing the app**, publishing a single compressed `snapshot.json.gz` to S3.
5. **Standalone Health Monitoring (`monitoring/`):** An independent CloudFormation stack (`StandaloneHealth`) that checks Lambda errors, SQS dead-letter depth, feed problems, timetable freshness/size, and forecast matching every 5 minutes and sends consolidated SNS alerts.

---

## Designing for Minimal Operating Costs

A major goal of the LAMP-to-Lambda experiment was avoiding the fixed monthly baseline of always-on servers and managed databases:

- **Scale-to-zero realtime polling:** Rather than running a 24/7 poller fetching GTFS-RT feeds when nobody is watching, the `Collector` uses a DynamoDB demand timestamp (`id=realtime`) and automatically stops 5 minutes after the last active user request. A tiny 128 MiB `CollectorChecker` checks demand once a minute and stays idle otherwise.
- **SQLite in S3 instead of RDS/Aurora:** TransLink's schedule changes at most once a day. Compiling GTFS into an indexed SQLite file — and further slicing a compact **36-hour rolling gzipped SQLite database** cached in Lambda memory/`/tmp` — eliminates always-on relational database charges completely while keeping cold starts fast. (During the late-night 23:00–03:00 Brisbane rollover window, the backend automatically falls back to the full timetable.)
- **On-demand DynamoDB with TTL:** Both the `Sessions` table (with automatic TTL expiry) and the single-item `Demand` table use `PAY_PER_REQUEST` billing, costing pennies at low or bursty traffic.
- **Aggressive caching & conditional requests:**
  - The collector uses HTTP `ETag` conditional requests to TransLink and conditional S3 writes.
  - The web backend caches the S3 snapshot for 5 seconds with conditional `ETag` revalidation and caches route GeoJSON in memory.
  - The browser polls with a `?since=<hash>` content version to skip unchanged renders and automatically pauses live updates after 15 minutes of inactivity.
  - OpenStreetMap stop coordinates are cached in S3 for 7 days rather than queried on every daily refresh.
- **Tight log, storage, and scaling limits:** All CloudWatch log groups enforce **7-day retention**; S3 lifecycle rules expire noncurrent versions after 14 days; old GTFS builds and Lambda deployment packages are pruned automatically; and the Lambda Web Function caps scaling (`--max-environments 4 --rate-limit 100`) to protect against unexpected traffic spikes.
- **Static frontend offloaded to edge hosting:** Serving static HTML, CSS, JS, and icons from free-tier edge hosting (such as Cloudflare Pages) keeps AWS compute focused strictly on dynamic API calls.

---

## Local Development & Testing

### Prerequisites
- Node.js 24+ (uses built-in `node:sqlite`)
- Python 3.13+

### Install & Run Tests

```powershell
# Install JS dependencies and build TypeScript + minified frontend bundle
npm ci
npm run build

# Run JavaScript unit tests (backend, frontend, edge proxy)
npm test

# Install Python test dependencies and run Python unit tests
python -m pip install -r tests/requirements.txt
python -m pytest -q
```

To run the optional `StandaloneHealth` monitoring test suite:

```powershell
python -m pip install -r monitoring/requirements-dev.txt
python -m unittest discover -s monitoring/tests -v
```

### Run Backend Locally

```powershell
npm run build
node backend-build/index.js
```

The backend listens on `http://127.0.0.1:5001` (with `BTV_ORIGIN_SECRET_SHA256` unset locally, local requests are allowed without an edge secret). Serve the root directory on `http://127.0.0.1:8000` (e.g. `python -m http.server 8000`) to test the frontend against your local API.

---

## Hosting Your Own Instance

See **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)** for:
- Step-by-step AWS setup using `deploy.ps1 -Bootstrap`
- Hosting the frontend and optional password gate on Cloudflare Pages (`examples/cloudflare-pages/`)
- Deploying the included `StandaloneHealth` alerting stack (`monitoring/`)
- A copy-pasteable **Frontier LLM Setup Prompt** if you prefer to let an AI coding agent with AWS CLI access deploy and configure everything for you.
