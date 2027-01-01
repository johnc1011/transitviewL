# TransitView

[![CI](https://github.com/johnc1011/transitviewL/actions/workflows/ci.yml/badge.svg)](https://github.com/johnc1011/transitviewL/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A live Brisbane (South East Queensland / TransLink) transit tracker for buses, trains, and ferries, built to run on AWS Lambda so it sleeps when nobody is using it and costs very little to run.

- **Want to run your own copy?** See the **[Self-Hosting Guide](docs/DEPLOYMENT.md)** *(includes an easy AI-assisted setup option as well as a step-by-step script)*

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
    <td align="center"><sub><strong>Mobile</strong> — portrait map &amp; swipeable LIVE arrivals drawer</sub></td>
  </tr>
</table>

> **Mobile & desktop:** TransitView is optimised for phones as well as desktop browsers (touch-friendly long-press stop selection, swipeable bottom **Arrivals** drawer, and compact mobile vehicle cards). Desktop screenshots are used for the rest of the guide below.

---

## Why This App Exists

**TransitView is not a route planner.** Existing mobile apps like Google Maps already handle A-to-B trip planning well. TransitView was written to solve a different set of everyday problems that route-planning apps do not cover well:

- **Deciding which nearby stop to walk to:** Select several nearby stops at once (across different streets, bus corridors, train stations, or ferry terminals) and view all upcoming arrivals in one merged live list, rather than checking one stop at a time.
- **Visually seeing where approaching vehicles go:** At a busy stop or interchange, click any vehicle on the map (or any arrival row) to immediately draw its exact route and stops on the map.
- **Seeing all live vehicles in an area simultaneously:** Toggle **Show All Vehicles** to see every active bus, train, and ferry moving across the visible map at once, rather than only one selected route.
- **Hands-free countdowns before leaving:** Turn on **Spoken Arrivals** to have the next 3 live arrivals read aloud every 30 seconds while getting ready to head out.
- **Switching between saved stop groups:** Save named sets of stops (*Home*, *Work*, *Brisbane CBD*, etc.) on your device and switch between them in one tap, with no account or login.
- **Clear live GPS vs. timetable visibility:** Clearly distinguish live GPS-tracked arrivals from timetable estimates, filter out buses still sitting at the depot before starting their trip, and inspect live delay details when useful.

### Background: From Always-On Server (LAMP) to AWS Lambda

TransitView was originally written in **January 2026** as a Vibe Coding experiment running on a traditional always-on web server and database (a LAMP stack). In **late 2026**, it was converted to run on **AWS Lambda** as an experiment in moving a live, data-heavy web app to serverless cloud hosting while keeping ongoing operating costs minimal.

---

## User Guide

Anyone wanting to try TransitView can deploy their own copy in about 10 minutes using the **[Self-Hosting Guide](docs/DEPLOYMENT.md)**.

### 1. Selecting Stops & Viewing Arrivals

- **Buses, trains, and ferries at a glance:** Live vehicles appear on the map with distinct icons and route numbers — blue buses, purple trains, and teal ferries.
- **Street-level stop dots:** Zoom in to street level to see green dots at nearby stops (adjusted using OpenStreetMap so pins sit on the right side of the road). On desktop, hover over any dot to preview the stop name.
- **Selecting stops:** Click (or tap / long-press on mobile) near any stop to select it. Selected stops turn **red**, populate the **Upcoming Arrivals** list, and stay remembered on your device. Click a selected stop again — or remove it in the menu — to unselect it.
- **Live vs. scheduled arrivals:** Solid indigo pin badges show live GPS-tracked arrivals (with countdown pills colored red, amber, or green by how soon they arrive); dashed clock badges show timetabled arrivals when a service has not started reporting live GPS yet. Buses still sitting at a depot before starting their trip are filtered out.
- **GPS & loading status:** Use the bottom-right crosshair button to recenter the map on your current location. Clicking the small green status dot opens a quick breakdown of how fast the map, arrivals, and GPS loaded.

### 2. Inspecting a Vehicle & Highlighting Its Route

![TransitView route highlight and live vehicle details card for Route 60 across Brisbane CBD](docs/images/route-vehicle.png)

Click any row in **Upcoming Arrivals** or any vehicle icon on the map to:
- **See its route on the map:** Highlights the exact route path for that trip and shows clickable stop dots along the way.
- **Check arrival times & destination:** Shows when the vehicle last reported, where it is heading, its predicted arrival time at your selected stop, and when it reaches the end of the line.
- **View live tracking details:** Expand the arrow on the vehicle card to see extra details — the vehicle's current stop, how early or late it is, whether it is stopped or moving, and its live position.

### 3. Menu: Saved Stop Lists, Show All Vehicles & Spoken Arrivals

![TransitView slide-out menu showing Saved Stop Lists, Show All Vehicles, and Spoken Arrivals preferences](docs/images/menu-drawer.png)

Open the **Menu** button in the top-right corner of the map to manage stops and preferences:
- **Selected Stops:** Review your active stops, jump to any stop on the map, or remove individual stops.
- **Saved Stop Lists:** Name and save your current selection directly on your device so you can switch between stop sets in one tap.
- **Show All Vehicles:** Display up to 100 live buses, trains, and ferries currently in the area shown on the map (with a live vehicle counter in the top-left). Turn it off to show only vehicles serving your selected stops.
- **Spoken Arrivals:** Reads your next 3 live arrivals out loud every 30 seconds using your browser's built-in speech.
- **Reset All Data:** Clears selected stops, saved stop lists, map preferences, and your current session after confirmation.

### 4. Mobile Behaviour & Inactivity Pause

- **Swipeable Arrivals sheet:** On mobile screens (shown at the top of this page), drag or tap the **Arrivals** bar to toggle between collapsed, a 3-arrival preview, or the full list.
- **Compact vehicle cards:** Tapping a vehicle opens a bottom card with the same expandable live tracking details without covering the map.
- **Automatic inactivity pause:** After 15 minutes with no interaction, TransitView asks *"Are you still using TransitView?"* and pauses live updates 2 minutes later so forgotten tabs do not waste battery or background usage.

---

## Technical Overview

*You don't need to read this section to use the app — it's here if you're curious how TransitView works under the hood or want to host your own copy.*

### High-Level Architecture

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

    subgraph Storage["Serverless Storage (No Always-On Database)"]
        S3Static[("S3: SQLite Timetables<br/>42h rolling + Route Shapes")]
        S3Live[("S3: Live Snapshot<br/>snapshot.json.gz")]
        DDB[("DynamoDB<br/>Sessions (auto-expiring) & Demand")]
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

TransitView replaces an always-on server and database with four layers:

1. **External & User Inputs:** Nightly TransLink timetables (GTFS), live TransLink vehicle GPS and delay updates (GTFS-RT), OpenStreetMap (map tiles in your browser + weekly stop-pin alignment), and your device GPS and tapped stops.
2. **Serverless Data Pipelines:** A **Daily Refresh** function compiles the timetable and OpenStreetMap stop locations into a compact SQLite file (covering a rolling 42-hour window for fast loading) plus per-route map shapes. A **Live Collector** function (scheduled via an AWS queue, SQS) fetches live vehicle updates every ~20 seconds **only while someone is actively using the app**.
3. **Serverless Storage (No Always-On Database):** Timetables, route shapes, and the latest live vehicle snapshot (`snapshot.json.gz`) are stored as plain files in **AWS S3** (cloud file storage). Anonymous active sessions (auto-expiring after inactivity) and a single "someone is watching" timestamp live in **AWS DynamoDB** (lightweight cloud database). Your saved stop lists, preferences, and map position stay directly in your browser.
4. **Serving & User Experience:** An **AWS Lambda Web Function** reads the cached files and database to calculate arrivals. In front of it sits a lightweight **Static Host & Edge Proxy** (for example, free-tier Cloudflare Pages) that serves the web files, adds a shared secret so strangers cannot call AWS directly, wakes the live collector when you open the page, and supports an optional first-time access password.

*(Optional monitoring — `StandaloneHealth` under [monitoring/](monitoring/README.md) — runs separately outside the main app to watch for errors or stale data and send email alerts.)*

---

## Why AWS Lambda Web Functions?

Normally, **AWS Lambda** is designed to run short, single-purpose snippets of code — not a full web server. Putting a normal web app on classic Lambda usually meant rewiring your server code, setting up a separate AWS "front door" service (like API Gateway) just to give it a web URL, and dealing with extra startups whenever several people visited at once.

**AWS Lambda Web Functions** (launched by AWS on **October 12, 2026**) remove most of that extra complexity. They let you upload a normal web server directly to AWS Lambda, get an HTTPS web address automatically, and still sleep when nobody is using the app.

Because AWS initially launched Lambda Web Functions in only five regions (three in the US, Ireland, and Tokyo) — and **not yet in Australia (Sydney or Melbourne)** — TransitView defaults to **Tokyo (`ap-northeast-1`)**, the closest supported region to Brisbane.

For TransitView, this made moving off a traditional server much simpler than using classic AWS Lambda:

- **Write a normal web server — no special AWS rewiring:** [backend/index.ts](backend/index.ts) is just a plain Node.js web server. The exact same code runs on your own computer (`127.0.0.1:5001`) and in AWS (listening on `AWS_LAMBDA_HTTP_ENDPOINT`), without extra adapter libraries or request-translation glue.
- **Built-in HTTPS web address — fewer AWS services to manage:** Classic Lambda typically requires configuring and paying for an extra service like API Gateway or a Load Balancer to expose HTTP endpoints. Lambda Web Functions give you a managed HTTPS URL out of the box, with simple built-in safety caps (`--max-environments 4 --rate-limit 100`) so unexpected traffic spikes cannot run up a bill.
- **One running copy can serve several visitors at once:** With classic Lambda, if several people open the app at the same time, AWS spins up a separate copy for each request — forcing each copy to re-download the timetable file. A Lambda Web Function handles multiple visitors in one running copy, so everyone shares the already-loaded 42-hour SQLite timetable, the 5-second live vehicle snapshot cache, and cached route shapes in memory.
- **Pay only while actively working, and deploy in one command:** You are billed for active compute rather than idle waiting while fetching files or database records, and publishing an update is a single `aws lambda-web deploy` command.

---

## Practical Takeaways From This LAMP → Lambda Migration

Many teams still assume serverless cannot replace a data-heavy web app without always-on databases, 24/7 background containers, or runaway billing risk. This repo demonstrates five practical patterns that challenge those assumptions:

- **You often don't need an always-on cloud database:** For read-heavy datasets that update on a schedule (timetables, catalogs, reference data), compiling data into a compact SQLite file in S3 and querying it with Node.js 24's built-in `node:sqlite` removes the fixed monthly cost of a managed database server.
- **Frequent live polling doesn't require a 24/7 container:** A demand-driven SQS-chained Lambda collector fetches external feeds every 20 seconds only while users are active and shuts down automatically 5 minutes after the last request, using atomic DynamoDB locking and conditional S3 writes to avoid duplicate work.
- **Edge pre-warming hides cold starts without slowing page load:** When a visitor opens the app, the edge proxy sends an asynchronous background `POST /startup` wake (`waitUntil`) before the page finishes rendering — warming the Lambda Web Function and live collector while the browser is still drawing the map.
- **Cost ceilings belong in infrastructure, not just billing alerts:** Hard scaling and rate limits (`--max-environments 4 --rate-limit 100`), fail-closed origin auth (`BTV_ORIGIN_SECRET_SHA256`), optional edge password gating, client inactivity auto-pause, 7-day log retention, and automated S3/package cleanup bound operating costs by design.
- **AI-assisted apps can still meet operational standards:** Despite starting as a Vibe Coding experiment, the stack is defined in Infrastructure-as-Code ([infrastructure.yaml](infrastructure.yaml)), verified by 250 offline tests and template/lint checks in GitHub Actions CI, protected by strict CSP and origin auth, and paired with decoupled health alerting ([monitoring/](monitoring/README.md)).

---

## Keeping Operating Costs Minimal

A primary goal of moving from a traditional server to AWS Lambda was avoiding the fixed monthly cost of always-on servers and cloud databases. Under light personal or small-group usage, the AWS footprint typically costs **pennies to a few dollars per month** (plus \$0 on Cloudflare Pages' free tier), compared to tens of dollars per month for an always-on server and database:

- **Scale-to-zero live collection:** Instead of fetching live vehicle data 24/7, the collector records a last-active timestamp in DynamoDB and stops automatically 5 minutes after the last user leaves. A tiny background checker runs once a minute and exits immediately when nobody is active.
- **SQLite files in S3 instead of an always-on database:** Because timetables change at most once a day, compiling them into a compact **42-hour rolling SQLite file** stored in S3 — and cached in memory on the Lambda function — avoids always-on database charges completely while keeping startup fast. (The 42-hour slice covers the full 24-hour refresh cycle plus the 16-hour arrival lookahead; if a daily refresh is ever missed, the backend automatically falls back to the full timetable.)
- **Pay-per-use DynamoDB with auto-expiry:** Both the session table (auto-expiring after inactivity) and the single-row demand table use pay-per-request billing — \$0 while idle.
- **Caching & "only fetch if changed" requests:**
  - The collector checks whether TransLink's feed actually changed (via HTTP `ETag`) before downloading or rewriting S3.
  - The web backend caches the live snapshot for 5 seconds and caches route shapes in memory.
  - Your browser skips re-rendering unchanged responses and automatically pauses live updates after 15 minutes of inactivity.
  - OpenStreetMap stop coordinates are cached in S3 for 7 days rather than fetched every night.
- **Automatic cleanup & traffic caps:** AWS logs (CloudWatch) automatically delete after **7 days**; S3 expires old file backups after 14 days; old timetables and deployment packages are pruned automatically; and the Lambda Web Function caps concurrency and request rate (`--max-environments 4 --rate-limit 100`) to protect against unexpected traffic spikes.
- **Static web files offloaded to free-tier hosting:** Serving the HTML, CSS, JavaScript, and icons from free-tier hosting (such as Cloudflare Pages) keeps AWS compute focused strictly on live data requests.

---

## Repository Map

| Path | Purpose |
| --- | --- |
| `transitview.config.json` | Canonical application configuration (city, GTFS/GTFS-RT URLs, S3 keys, compression, polling & timeouts — see [docs/CONFIGURATION.md](docs/CONFIGURATION.md)) |
| `index.html`, `app.js`, `*.js`, `styles.css` | Web UI source (bundled into `transitview.min.{js,css}` via `npm run build`) |
| `backend/` | Node.js 24 web API that runs inside the AWS Lambda Web Function |
| `realtime/` | Python demand-driven live vehicle collector (runs only while users are active) |
| `static_data/` | Python nightly timetable builder, 42-hour rolling SQLite slicer, OpenStreetMap stop alignment, & route shapes |
| `infrastructure.yaml` | AWS CloudFormation template that creates all cloud storage, queues, schedules, permissions, and functions |
| `deploy.ps1` | Automated build, test, first-time setup (`-Bootstrap`), and update script |
| `examples/cloudflare-pages/` | Ready-to-use Cloudflare Pages proxy with security headers, wake hook, & optional first-time password gate |
| `monitoring/` | Optional `StandaloneHealth` email alerting stack, tests, templates, & setup helper |
| `scripts/` | Frontend bundler (`build_frontend.mjs`), old-package cleanup, & log-metric setup |
| `tests/` | Offline JavaScript and Python automated tests |

---

## Running Tests & Hosting Your Own Copy

### Run Tests Locally (Offline, No AWS Account Needed)

```powershell
# Install JS dependencies, build TypeScript + minified web bundle, and run JS tests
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

> **Note:** Unit tests run completely offline on your computer, but running the live TransitView app requires deploying the AWS backend first so it can download timetables and live vehicle data.

### Host Your Own Copy on AWS

See **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)** for a beginner-friendly guide covering:
- **Option 1 (Easiest):** A copy-paste prompt for an AI coding assistant (Claude Code, Codex, Antigravity, Cursor, etc.) that has AWS CLI access, so it can walk you through setup step by step.
- **Option 2 (Scripted):** One-command first-time AWS setup via `.\deploy.ps1 -Bootstrap`.
- Testing the live app in your local browser first or hosting it online with Cloudflare Pages (including an optional first-time password gate).
- Optional email alerting with `StandaloneHealth`.

### Adapting TransitView to Another City (or Tuning Settings)

All city, feed, storage, compression, polling, timeout, and deployment defaults live in one file: **[`transitview.config.json`](transitview.config.json)** (documented in **[docs/CONFIGURATION.md](docs/CONFIGURATION.md)**).

To adapt TransitView to another city that publishes standard GTFS and GTFS-RT feeds:
1. Update the **`city`** and **`feeds`** sections in [`transitview.config.json`](transitview.config.json) (city name, center coordinates, timezone, UTC offset, static GTFS zip URL, and live GTFS-RT URLs).
2. *(Optional)* Adjust `extract_stop_id` in [static_data/osm_stops.py](static_data/osm_stops.py) if your city's OpenStreetMap stop `ref` tags use a format other than 6-digit zero-padded stop codes.
3. Run `npm run build`, verify tests, and deploy with `.\deploy.ps1` (which propagates `transitview.config.json` to the frontend bundle, Web Function, Python Lambdas, and CloudFormation stack).

---

## Data & Third-Party Credits

- **Transit schedules & live vehicle data:** South East Queensland GTFS and GTFS-RT feeds provided by **TransLink** (Queensland Department of Transport and Main Roads).
- **Map tiles & stop coordinate alignment:** Map tiles and Overpass bus-stop coordinates © **OpenStreetMap contributors**.
- **Mapping library:** [Leaflet](https://leafletjs.com/) (BSD-2-Clause License).

## Contributing & Security

See [CONTRIBUTING.md](CONTRIBUTING.md) for local testing and pull request guidelines, and [SECURITY.md](SECURITY.md) for security reporting and self-hosting reminders.

