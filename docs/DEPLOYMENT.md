# Self-Hosting & AWS Deployment Guide

This guide explains how to deploy your own copy of **TransitView** (`https://github.com/johnc1011/transitviewL`) on AWS, wire up the static frontend and edge proxy, and optionally deploy the included `StandaloneHealth` alerting stack.

> **Security rule:** Never commit AWS credentials, `deploy.local.psd1`, `.env.secrets.local`, or `monitoring/local/` to Git. All of these are listed in `.gitignore`.

---

## Prerequisites

1. **AWS account** with IAM permissions for CloudFormation, Lambda (including AWS Lambda Web Functions), S3, DynamoDB, SQS, EventBridge Scheduler, IAM, and CloudWatch Logs.
2. **AWS CLI v2 (v2.38+)** installed and configured (including `aws lambda-web` support) in a region that supports AWS Lambda Web Functions (e.g. `ap-northeast-1`; as of late 2026, Australian regions are not yet supported).
3. **Node.js 24+** (uses built-in `node:sqlite`) and **Python 3.13+**.
4. **PowerShell** (Windows PowerShell 5.1, or cross-platform PowerShell 7 `pwsh` on macOS/Linux — alternatively, use Option 2 below to let a Frontier LLM run the equivalent AWS CLI commands directly in bash/zsh).
5. *(Optional)* A **Cloudflare Pages** project (or any static host with an edge reverse proxy) to serve the frontend and inject origin auth headers.

---

## Option 1: Scripted Deployment (`deploy.ps1`)

### 1. Install Local Python Dependencies

Install the Python dependencies used by the local test suite and deployment helpers (`boto3`, `moto`, `pytest`):

```powershell
python -m pip install -r tests/requirements.txt
```

### 2. Save Your Local AWS Defaults (Optional, Git-Ignored)

Copy [deploy.local.psd1.example](../deploy.local.psd1.example) to `deploy.local.psd1` and fill in your AWS profile, region, stack name, and a globally unique S3 bucket name for deployment artifacts:

```powershell
Copy-Item deploy.local.psd1.example deploy.local.psd1
```

### 3. First-Time Bootstrap

Run `deploy.ps1` with `-Bootstrap` and a globally unique `-ArtifactBucket` name:

```powershell
.\deploy.ps1 -Bootstrap -StackName transitview -Region ap-northeast-1 -ArtifactBucket my-transitview-artifacts-12345
```

What `-Bootstrap` does automatically:
1. Generates random `BTV_ORIGIN_SECRET` and `BTV_STARTUP_SECRET` values, computes their SHA-256 hashes, and saves them locally to `.env.secrets.local` (git-ignored).
2. Creates the private S3 artifact bucket (blocking all public access) if it does not already exist.
3. Builds the frontend/backend and runs the full JS and Python test suites.
4. Packages the Python `Collector` and `Refresh` Lambdas using portable Linux `manylinux2014_x86_64` wheels and uploads them to S3.
5. Deploys [infrastructure.yaml](../infrastructure.yaml) via CloudFormation.
6. Invokes the `Refresh` Lambda synchronously once (with a 900s CLI read timeout) to download TransLink GTFS data and publish `current.json`, `rolling/current.json`, and route GeoJSON to S3.
7. Bundles and deploys the Node.js 24 Lambda Web Function (`aws lambda-web deploy`) with the SHA-256 secret hashes and scaling caps (`--max-environments 4 --rate-limit 100`).
8. Sets 7-day CloudWatch log retention and provisions CloudWatch log metric filters via `scripts/transit_alerts.py`.

Find your deployed Lambda Web Function URL with:

```powershell
aws lambda-web list-web-function-endpoints --function-name transitview --region ap-northeast-1
```

### 4. Ongoing Updates

After the initial bootstrap, redeploying changes is a single command (it automatically preserves your existing SHA-256 secret hashes from the live Lambda Web Function revision and prunes obsolete deployment zips):

```powershell
.\deploy.ps1
```

---

## Frontend Hosting & Edge Proxy (`examples/cloudflare-pages/`)

TransitView's frontend is pure static files:
- `index.html`
- `favicon.svg`
- `transitview.min.js`
- `transitview.min.css`

**Hosting at the site root (`https://your-site.pages.dev/`):**
- Copy the four static files above to your Cloudflare Pages output directory.
- Copy `examples/cloudflare-pages/lib/` and `examples/cloudflare-pages/functions/` into the root of your Cloudflare Pages repo (`lib/access.mjs`, `functions/_middleware.js`, `functions/api/[[path]].js`).
- Leave `TRANSITVIEW_BASE_PATH` unset.

**Hosting under a subpath (e.g. `https://your-site.com/btv/`):**
- Place the four static files under `<output-dir>/btv/`.
- Place `_middleware.js` and `api/[[path]].js` under `functions/btv/` (updating the relative import paths to `lib/access.mjs` by one extra `../`), and set `TRANSITVIEW_BASE_PATH=/btv`.

Set these **Cloudflare Pages Environment Variables** for Production (never commit them to Git), then trigger a redeploy so the new variables take effect:

| Variable | Required | Value |
| --- | --- | --- |
| `TRANSITVIEW_API_ORIGIN` | Yes | Your Lambda Web Function `https://*.on.aws` endpoint URL |
| `BTV_ORIGIN_SECRET` | Yes | Plaintext `BTV_ORIGIN_SECRET` from `.env.secrets.local` |
| `BTV_STARTUP_SECRET` | Yes | Plaintext `BTV_STARTUP_SECRET` from `.env.secrets.local` |
| `TRANSITVIEW_BASE_PATH` | Optional | Subpath if hosted under a directory (e.g. `/btv`); leave unset if hosted at `/` |
| `BTV_ACCESS_PASSWORD` | Optional | Cursory first-time user password. When set, first-time visitors enter it once and receive a 1-year `HttpOnly` cookie; unauthenticated requests cannot wake AWS Lambda. Leave unset to disable. |

### Quick Local Browser Test (Before Setting Up Cloudflare Pages)

Once your AWS stack is deployed, you can test the full UI locally in your browser by setting the CloudFormation output environment variables (`SESSION_TABLE`, `DATA_BUCKET`, `DEMAND_TABLE`, `REALTIME_BUCKET`, `COLLECTOR_FUNCTION`) in your shell (leaving `BTV_ORIGIN_SECRET_SHA256` unset for local-only mode), running `node backend-build/index.js` on `http://127.0.0.1:5001`, and serving the repository root on `http://127.0.0.1:8000` (e.g. `python -m http.server 8000`).

---

## Deploying StandaloneHealth Monitoring (`monitoring/`)

TransitView includes the optional `StandaloneHealth` monitoring stack under [monitoring/](../monitoring/README.md). It monitors Lambda errors, missing scheduler ticks, SQS dead letters, GTFS-RT feed errors, timetable size/staleness, route publishing errors, and forecast mismatches, sending consolidated alerts via Amazon SNS.

1. Install monitoring build dependencies:
   ```powershell
   python -m pip install -r monitoring/requirements-dev.txt
   ```
2. Generate a local, git-ignored monitoring registry automatically from your deployed TransitView stack:
   ```powershell
   python monitoring/generate_transitview_registry.py --stack-name transitview --region ap-northeast-1
   ```
3. Build and stage the `StandaloneHealth` stack (starts in `shadow` mode first, as documented in [monitoring/README.md](../monitoring/README.md); set `$env:AWS_PROFILE` first if using a named AWS profile):
   ```powershell
   .\monitoring\release.ps1 -Registry monitoring\local\registry.yaml -Stage -Bucket my-transitview-artifacts-12345 -Region ap-northeast-1
   ```
4. Review and execute the generated CloudFormation change set in AWS, subscribe your email address to the SNS topic, confirm the subscription, and promote to `-Mode live -Alarm on` once verified.

---

## Option 2: Deploy Using a Frontier LLM with AWS CLI Access

If you use an AI coding agent with shell access to `git`, `aws`, `node`, and `python` (such as Claude Code, Codex, Antigravity, or Gemini CLI), paste the self-contained prompt below and supervise it as it deploys your instance:

```text
I want you to deploy the open-source TransitView application (GitHub repository: https://github.com/johnc1011/transitviewL) into my own AWS account using my locally configured AWS CLI, and help me wire up the frontend.

Context about this repository:
- TransitView is a live Brisbane (TransLink SEQ) transit tracker built with a static HTML/CSS/JS frontend, a Node.js 24 AWS Lambda Web Function API (backend/*.ts), a Python 3.13 daily GTFS + OpenStreetMap refresh Lambda (static_data/*.py), a Python 3.13 demand-driven GTFS-RT collector Lambda + SQS chain (realtime/*.py), CloudFormation infrastructure (infrastructure.yaml), a reusable Cloudflare Pages edge proxy with an optional first-time password gate (examples/cloudflare-pages/), and an optional StandaloneHealth monitoring stack (monitoring/).
- All secrets and personal deployment defaults must stay strictly out of Git (.env.secrets.local, deploy.local.psd1, monitoring/local/ are git-ignored). Never print plaintext secrets unnecessarily or commit them.

Please execute the following steps in order, and PAUSE to ask for my explicit confirmation before creating or modifying any AWS resources:

1. Locate or clone the repository and read the docs:
   - Check if the current working directory is already a clone of https://github.com/johnc1011/transitviewL. If not, clone it and cd into it.
   - Read README.md, docs/DEPLOYMENT.md, infrastructure.yaml, and deploy.ps1 before making any changes.

2. Verify local tools and AWS account context:
   - Verify Node.js is v24+ (`node -v`, required for `node:sqlite`), Python is 3.13+ (`python --version`), and AWS CLI v2 is v2.38+ with `aws lambda-web` support (`aws --version` and `aws lambda-web help`). Stop and tell me what needs upgrading if any prerequisite is missing.
   - Run `aws sts get-caller-identity` (using my chosen AWS profile if I specify one) and confirm with me:
     a) Target AWS Account ID and IAM identity
     b) Target AWS Region supporting Lambda Web Functions (default `ap-northeast-1` for Brisbane if Sydney is not yet supported)
     c) CloudFormation stack / Web Function name (default `transitview`)
     d) Globally unique S3 artifact bucket name (e.g. `transitview-artifacts-<account-id>-<region>`)
     e) Whether to save these defaults into git-ignored `deploy.local.psd1`.

3. Build and run offline tests first:
   - Install JS dependencies and build: `npm ci` and `npm run build`.
   - Install Python test/deploy dependencies (in a virtualenv if preferred): `python -m pip install -r tests/requirements.txt`.
   - Run `npm test` and `python -m pytest -q` and confirm all tests pass before touching AWS.

4. Bootstrap and deploy the AWS backend (only after my confirmation):
   - On Windows or with PowerShell 7 (`pwsh`), run:
     `.\deploy.ps1 -Bootstrap -StackName <stack> -Region <region> -ArtifactBucket <bucket>` (add `-Profile <profile>` if using a named profile).
   - On macOS/Linux without PowerShell, execute the exact equivalent steps from `deploy.ps1` using bash + AWS CLI: generate 32-byte random hex `BTV_ORIGIN_SECRET` and `BTV_STARTUP_SECRET` + their SHA-256 hex digests into `.env.secrets.local`, create the private S3 artifact bucket with public access blocked, package `collector.zip` (using `manylinux2014_x86_64` Python 3.13 binary wheels) and `refresh.zip`, upload both to S3, deploy `infrastructure.yaml` with `CAPABILITY_IAM`, invoke the `Refresh` Lambda synchronously with `--cli-read-timeout 900` until `current.json` exists in `TransitData`, bundle `backend-build/index.js` with `esbuild` and run `aws lambda-web deploy` (`--endpoint-type HomeRegion --auth-type ApplicationManaged --max-environments 4 --rate-limit 100 --create`), set 7-day CloudWatch log retention, and run `scripts/transit_alerts.py`.

5. Verify the live AWS backend end to end:
   - Retrieve the deployed Lambda Web Function `https://*.on.aws` endpoint URL via `aws lambda-web list-web-function-endpoints`.
   - Verify 3 live checks:
     a) Calling `GET <endpoint>/vehicle-positions` WITHOUT `x-transitview-origin-secret` returns HTTP `403`.
     b) Calling `POST <endpoint>/startup` with `Authorization: Bearer <BTV_STARTUP_SECRET>` (read locally from `.env.secrets.local`) returns HTTP `200` (`wake_requested` or `fresh`), waking the realtime collector.
     c) After waiting ~10 seconds, calling `GET <endpoint>/vehicle-positions` WITH `x-transitview-origin-secret: <BTV_ORIGIN_SECRET>` returns HTTP `200` with live Brisbane vehicle positions.
   - Verify cost guardrails are in place: 7-day CloudWatch log retention on all log groups, S3 Block Public Access on all buckets, and `--max-environments 4 --rate-limit 100` on the Web Function.

6. Help me connect the frontend (ask me which option I want):
   - Option A (Cloudflare Pages): Guide me through copying the 4 static files (`index.html`, `favicon.svg`, `transitview.min.js`, `transitview.min.css`) plus `examples/cloudflare-pages/` (explaining root `/` vs subpath `/btv/` folder layout), setting `TRANSITVIEW_API_ORIGIN`, `BTV_ORIGIN_SECRET`, `BTV_STARTUP_SECRET`, and optionally `TRANSITVIEW_BASE_PATH` and `BTV_ACCESS_PASSWORD` in Cloudflare Pages Production Environment Variables, and redeploying.
   - Option B (Local browser test first): Show me the exact commands to run `node backend-build/index.js` locally against my new AWS stack outputs and open the app at `http://127.0.0.1:8000`.

7. Optional StandaloneHealth monitoring (ask me if I want this):
   - If I say yes, install `monitoring/requirements-dev.txt`, run `python monitoring/generate_transitview_registry.py --stack-name <stack> --region <region>` (plus `--profile` if needed), set `AWS_PROFILE` if using a named profile, and stage `StandaloneHealth` in `shadow` mode via `monitoring/release.ps1` (which creates an unexecuted CloudFormation change set for me to review before executing).

Report a concise summary of created AWS resources, the Web Function endpoint URL, and where `.env.secrets.local` is saved on disk.
```

---

## Teardown

To remove all AWS resources:

1. Delete the Lambda Web Function (`aws lambda-web delete-web-function --function-name <stack> --region <region>`).
2. Empty the S3 buckets (`TransitData`, `RealtimeData`, and your artifact bucket — including object versions).
3. Delete the CloudFormation stack (`aws cloudformation delete-stack --stack-name <stack> --region <region>`).
4. If deployed, delete the `StandaloneHealth` CloudFormation stack as well.
