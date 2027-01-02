# Self-Hosting & AWS Deployment Guide

This guide walks you through running your own private copy of **TransitView** (`https://github.com/johnc1011/transitviewL`) in your own AWS account.

## Before You Start: How Hosting Works (Plain English)

Start with the backend, then choose how to serve the frontend. Monitoring is optional.

1. **The Backend (AWS):** Downloads Brisbane timetables nightly, collects live vehicle positions only while you're using the app, and calculates arrivals.
2. **The Frontend (Your Browser or Cloudflare Pages):** Displays the map and arrival list. Once the AWS backend is deployed, you can **test the app right on your own computer first**, and then optionally put it online on free-tier **Cloudflare Pages** (with an optional password prompt so bots can't wake your AWS backend).
3. **Email Health Alerts (Optional):** You can optionally deploy the included `StandaloneHealth` monitor if you want AWS to email you if feeds or daily refreshes ever fail.

### What Does It Cost & Is It Safe?

- **Costs:** Usage, storage, data transfer and monitoring affect your bill. Configure billing alerts and check usage after deployment.
- **Built-in cost guardrails:** Live vehicle collection stops automatically 5 minutes after you close the app, AWS logs auto-delete after 7 days, scaling is capped (`max 4 environments`), and you can remove the resources when finished (see [Teardown](#teardown-delete-everything-cleanly)).
- **Configuration:** All public app defaults (city, GTFS/GTFS-RT URLs, S3 keys, gzip levels, polling timeouts, and scaling limits) live in [`transitview.config.json`](../transitview.config.json), see **[docs/CONFIGURATION.md](CONFIGURATION.md)**.
- **Security rule:** Never commit AWS credentials, `deploy.local.psd1`, `.env.secrets.local`, `site-config.json`, or `monitoring/local/` to Git. All of these are already listed in `.gitignore`.

<details>
<summary><strong>Quick AWS Glossary (if you're new to AWS)</strong></summary>

- **CloudFormation stack:** A single named group of AWS resources created from one template (`infrastructure.yaml`) so everything can be updated or deleted cleanly together.
- **S3 bucket:** A private cloud storage folder in AWS (bucket names must be globally unique across all AWS accounts).
- **Lambda / Lambda Web Function:** AWS code that runs on demand and sleeps when nobody is using it. TransitView uses regular Lambdas for background data collection and a Lambda Web Function for its web API.
- **DynamoDB:** A lightweight, pay-per-use AWS database.
- **CloudWatch:** Where AWS stores function logs and error metrics (set to auto-delete after 7 days).
- **SNS:** AWS's notification service, used only by optional monitoring to send alert emails.

</details>

---

## What You Need Installed First

Before running either option below, make sure you have:

1. **An AWS account** with permissions to create the resources in `infrastructure.yaml` (CloudFormation, Lambda, S3, DynamoDB, SQS, EventBridge schedules, IAM roles, and CloudWatch logs).
2. **AWS CLI v2 (version 2.38 or newer)** installed and signed in (run `aws configure` or `aws sso login` once; you're ready when `aws sts get-caller-identity` prints your AWS account number and `aws lambda-web help` prints help text instead of an error).
   - *Region tip:* Pick a region that supports **AWS Lambda Web Functions**. As of late 2026, Australian regions are not yet supported, so **`ap-northeast-1` (Tokyo)** is the closest choice for Brisbane.
3. **Git**, **Node.js 24+** (`node -v`), and **Python 3.13+** (`python --version`).
4. **PowerShell** for the deployment script (PowerShell 7 on macOS or Linux).
5. **Optional** coding assistant with terminal access for the guided walkthrough.

---

## Scripted Deployment (`deploy.ps1`)

Run these commands in PowerShell.

### Step 1: Clone & Install Local Python Dependencies

```powershell
git clone https://github.com/johnc1011/transitviewL.git
cd transitviewL
python -m pip install -r tests/requirements.txt
```

### Step 2: Save Your Local AWS Defaults (Optional)

Copy [deploy.local.psd1.example](../deploy.local.psd1.example) to `deploy.local.psd1` (git-ignored) and fill in your AWS profile, region, stack name, and artifact bucket name if you don't want to type flags on future updates:

```powershell
Copy-Item deploy.local.psd1.example deploy.local.psd1
```

### Step 3: Run First-Time Setup (`-Bootstrap`)

Pick a **globally unique S3 bucket name** (lowercase letters, numbers, and hyphens only, S3 bucket names are shared across all AWS accounts worldwide, e.g. `transitview-artifacts-yourname-2027`) and run:

```powershell
.\deploy.ps1 -Bootstrap -StackName transitview -Region ap-northeast-1 -ArtifactBucket transitview-artifacts-yourname-2027
```

*(Add `-Profile <your-aws-profile>` if you use a named AWS CLI profile.)*

**What `-Bootstrap` does automatically**
1. Generates two random passphrases (`BTV_ORIGIN_SECRET` and `BTV_STARTUP_SECRET`) so only your own frontend proxy can talk to your AWS backend, and saves them locally to `.env.secrets.local` (git-ignored).
2. Creates your private S3 artifact bucket (blocking all public access) if it doesn't exist yet.
3. Builds the code and runs all JavaScript and Python tests.
4. Packages the Python `Collector` and `Refresh` Lambdas and uploads them to S3.
5. Deploys [infrastructure.yaml](../infrastructure.yaml) via CloudFormation.
6. Runs the `Refresh` Lambda once to download Brisbane's GTFS timetable and align stops with OpenStreetMap *(this step normally takes 1–3 minutes)*.
7. Deploys the Node.js 24 Lambda Web Function with your secret hashes and scaling caps (`--max-environments 4 --rate-limit 100`).
8. Sets 7-day CloudWatch log retention and creates CloudWatch metric filters via `scripts/transit_alerts.py`.

Find your new Lambda Web Function URL with:

```powershell
aws lambda-web list-web-function-endpoints --function-name transitview --region ap-northeast-1
```

### Step 4: Future Updates

Once bootstrapped, redeploying future code changes is a single command (it automatically preserves your existing secrets from AWS and cleans up old deployment packages):

```powershell
.\deploy.ps1
```

---

## Optional AI-Assisted Setup

As an alternative to the scripted steps above, open a coding assistant in a terminal with the prerequisites installed. Review the following prompt and each proposed AWS change before approving it.

```text
I want you to deploy the open-source TransitView application (GitHub repository: https://github.com/johnc1011/transitviewL) into my own AWS account using my locally configured AWS CLI, and help me open and test the app.

Context about this repository:
- TransitView is a live Brisbane (TransLink SEQ) transit tracker with:
  - A static HTML/CSS/JS frontend (built into index.html, favicon.svg, transitview.min.js, transitview.min.css)
  - A Node.js 24 AWS Lambda Web Function API (backend/*.ts)
  - A Python 3.13 daily GTFS + OpenStreetMap refresh Lambda (static_data/*.py)
  - A Python 3.13 demand-driven GTFS-RT collector Lambda + SQS chain (realtime/*.py)
  - Canonical public configuration (transitview.config.json, documented in docs/CONFIGURATION.md)
  - CloudFormation infrastructure (infrastructure.yaml) and bootstrap script (deploy.ps1)
  - A reusable Cloudflare Pages edge proxy with an optional first-time password gate (examples/cloudflare-pages/)
  - An optional StandaloneHealth email-alerting stack (monitoring/)
- Security rule: Keep all secrets and personal settings strictly out of Git (.env.secrets.local, deploy.local.psd1, monitoring/local/ are git-ignored). Never commit them and avoid printing plaintext secrets to chat unnecessarily.
- Communication style: Explain each step clearly in plain English before running it, and PAUSE to ask for my explicit confirmation before creating or modifying any AWS resources.

Please execute these steps in order:

1. Locate or clone the repository and read the docs:
   - Check if the current folder is already a clone of https://github.com/johnc1011/transitviewL. If not, clone it and cd into it.
   - Read README.md, docs/DEPLOYMENT.md, infrastructure.yaml, and deploy.ps1 before making any changes.

2. Check local prerequisites and confirm my AWS settings:
   - Verify Node.js is v24+ (`node -v`, required for `node:sqlite`), Python is 3.13+ (`python --version`), and AWS CLI v2 is v2.38+ with `aws lambda-web` support (`aws --version` and `aws lambda-web help`). If anything is missing or outdated, stop and tell me exactly how to install/upgrade it.
   - Run `aws sts get-caller-identity` (using my chosen AWS profile if I have one) and ask me to confirm:
     a) Target AWS Account ID and IAM identity
     b) Target AWS Region supporting Lambda Web Functions (recommend `ap-northeast-1` for Brisbane if Sydney is not yet supported)
     c) Stack / Web Function name (default `transitview`)
     d) Globally unique S3 artifact bucket name (lowercase letters, numbers, and hyphens only, e.g. `transitview-artifacts-<account-id>-<region>`)
     e) Whether to save these defaults into git-ignored `deploy.local.psd1` so future updates are one command.

3. Build and run offline tests before touching AWS:
   - Run `npm ci` and `npm run build`.
   - Install Python test/deploy dependencies (in a virtualenv if preferred): `python -m pip install -r tests/requirements.txt`.
   - Run `npm test` and `python -m pytest -q` and confirm all tests pass.

4. Deploy the AWS backend (only after my confirmation):
   - On Windows or with PowerShell 7 (`pwsh`), run:
     `.\deploy.ps1 -Bootstrap -StackName <stack> -Region <region> -ArtifactBucket <bucket>` (add `-Profile <profile>` if using a named profile).
   - Tell me that the initial timetable refresh takes 1–3 minutes so I know it is working normally.
   - On macOS/Linux without PowerShell, run the exact equivalent steps from `deploy.ps1` using bash + AWS CLI: generate 32-byte random hex `BTV_ORIGIN_SECRET` and `BTV_STARTUP_SECRET` + their SHA-256 hex digests into `.env.secrets.local`, create the private S3 artifact bucket with Block Public Access enabled, package `collector.zip` (using `manylinux2014_x86_64` Python 3.13 binary wheels + `transitview.config.json`) and `refresh.zip` (including `transitview.config.json`), upload both to S3, deploy `infrastructure.yaml` with `CAPABILITY_IAM`, invoke the `Refresh` Lambda synchronously with `--cli-read-timeout 900` until `current.json` exists in `TransitData`, bundle `backend-build/index.js` with `esbuild` alongside `transitview.config.json` and run `aws lambda-web deploy` (`--endpoint-type HomeRegion --auth-type ApplicationManaged --max-environments 4 --rate-limit 100 --create`), set 7-day CloudWatch log retention, and run `scripts/transit_alerts.py`.

5. Verify the live AWS backend end to end:
   - Retrieve the deployed Lambda Web Function `https://*.on.aws` endpoint URL via `aws lambda-web list-web-function-endpoints`.
   - Run 3 live checks:
     a) Calling `GET <endpoint>/vehicle-positions` WITHOUT `x-transitview-origin-secret` returns HTTP `403` (confirms strangers cannot hit it directly).
     b) Calling `POST <endpoint>/startup` with `Authorization: Bearer <BTV_STARTUP_SECRET>` (read locally from `.env.secrets.local`) returns HTTP `200` (`wake_requested` or `fresh`), waking the live vehicle collector.
     c) After waiting ~10 seconds, calling `GET <endpoint>/vehicle-positions` WITH `x-transitview-origin-secret: <BTV_ORIGIN_SECRET>` returns HTTP `200` with live Brisbane vehicles.
   - Confirm cost guardrails: 7-day CloudWatch log retention on all log groups, S3 Block Public Access on all buckets, and `--max-environments 4 --rate-limit 100` on the Web Function.

6. Help me view the app in my browser (ask me which option I want):
   - Option A (Quick local test on my computer first): Give me the exact commands to run `node backend-build/index.js` locally pointed at my new AWS stack outputs and serve only freshly staged frontend assets with `npm run stage:web -- <new-empty-directory>` and `python -m http.server 8000 --bind 127.0.0.1 --directory <new-empty-directory>`. Open `http://127.0.0.1:8000`.
   - Option B (Host online on Cloudflare Pages): Walk me step by step through staging the static files (`npm run stage:web -- <target-dir>`, which copies `index.html`, `favicon.svg`, `transitview.min.js`, `transitview.min.css`, and local git-ignored `site-config.json` if present) plus `examples/cloudflare-pages/` (explaining root `/` vs subpath `/btv/` folder layout), adding `TRANSITVIEW_API_ORIGIN`, `BTV_ORIGIN_SECRET`, `BTV_STARTUP_SECRET`, and optionally `TRANSITVIEW_BASE_PATH` and `BTV_ACCESS_PASSWORD` in Cloudflare Pages Production Environment Variables, and triggering a redeploy so the variables take effect.

7. Optional email health alerts (ask me if I want StandaloneHealth):
   - Explain in one sentence that this is optional and only needed if I want email alerts when feeds or refreshes fail.
   - If I say yes, install `monitoring/requirements-dev.txt`, run `python monitoring/generate_transitview_registry.py --stack-name <stack> --region <region>` (plus `--profile` if needed), set `AWS_PROFILE` if using a named profile, and stage `StandaloneHealth` in `shadow` mode via `monitoring/release.ps1` (creating an unexecuted CloudFormation change set for me to review before executing).

At the end, print a plain-English summary of what was created, my Lambda Web Function URL, and where `.env.secrets.local` is saved on disk.
```

---

## Connecting the Frontend (How You Open the App)

### Quick Option: Test on Your Own Computer First

Before setting up public web hosting, you can open TransitView in your local browser against your newly deployed AWS stack:

1. Read your CloudFormation stack outputs (`aws cloudformation describe-stacks --stack-name transitview --region ap-northeast-1 --query "Stacks[0].Outputs"`).
2. Set `SESSION_TABLE`, `DATA_BUCKET`, `DEMAND_TABLE`, `REALTIME_BUCKET`, and `COLLECTOR_FUNCTION` in a terminal (leave `BTV_ORIGIN_SECRET_SHA256` unset so local requests work without a proxy) and start the local server:
   ```powershell
   node backend-build/index.js
   ```
3. In a second PowerShell terminal at the repository root, stage the frontend in a new temporary directory. Serve only that directory on the loopback interface. Serving the repository itself can expose `.env.secrets.local` and other private files.
   ```powershell
   $preview = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
   npm run stage:web -- "$preview"
   if ($LASTEXITCODE -ne 0) { throw 'Frontend staging failed' }
   python -m http.server 8000 --bind 127.0.0.1 --directory "$preview"
   ```
4. Open <http://127.0.0.1:8000>. Press Ctrl+C in each terminal when finished.

### Online Hosting: Cloudflare Pages (`examples/cloudflare-pages/`)

Cloudflare Pages can serve the frontend with HTTPS, security headers and an optional password prompt. AWS usage still applies.

TransitView's web app is just **four static files**:
- `index.html`
- `favicon.svg`
- `transitview.min.js`
- `transitview.min.css`

*(Optional: copy [site-config.example.json](../site-config.example.json) to git-ignored `site-config.json` and set your `contactEmail` if you want a contact link displayed in the **About** dialog. Running `npm run stage:web -- <target-dir>` copies all four core files plus `site-config.json` when present.)*

**If hosting at the site root (`https://your-site.pages.dev/`):**
- Stage the frontend files (including `site-config.json` when present) into your Cloudflare Pages output folder.
- Copy `examples/cloudflare-pages/lib/` and `examples/cloudflare-pages/functions/` into the root of your Cloudflare Pages repo (`lib/access.mjs`, `functions/_middleware.js`, `functions/api/[[path]].js`).
- Leave `TRANSITVIEW_BASE_PATH` unset.

**If hosting under a subfolder (e.g. `https://your-site.com/btv/`):**
- Stage the frontend files (including `site-config.json` when present) under `<output-dir>/btv/`.
- Place `_middleware.js` and `api/[[path]].js` under `functions/btv/` (adding one extra `../` to their `lib/access.mjs` import path), and set `TRANSITVIEW_BASE_PATH=/btv`.

In **Cloudflare Pages → Settings → Variables and Secrets (Production)**, add these environment variables (never commit them to Git), then click **Retry deployment** on your latest deployment so the new values take effect:

| Variable | Required | Where to Get the Value |
| --- | --- | --- |
| `TRANSITVIEW_API_ORIGIN` | Yes | Your `https://*.on.aws` Lambda Web Function URL from Step 3 |
| `BTV_ORIGIN_SECRET` | Yes | Plaintext `BTV_ORIGIN_SECRET` from your local `.env.secrets.local` file |
| `BTV_STARTUP_SECRET` | Yes | Plaintext `BTV_STARTUP_SECRET` from your local `.env.secrets.local` file |
| `TRANSITVIEW_BASE_PATH` | Optional | Subfolder path (e.g. `/btv`); leave unset if hosted at `/` |
| `BTV_ACCESS_PASSWORD` | Optional | Simple first-time password (visitors enter it once and stay unlocked for 1 year; blocks bots from waking AWS). Leave unset for open access. |

---

## Optional: Email Health Alerts (`monitoring/`)

Only needed if you want AWS to email you when live feeds stop updating, daily timetables fail to refresh, or Lambda errors occur.

1. Install the monitoring tools:
   ```powershell
   python -m pip install -r monitoring/requirements-dev.txt
   ```
2. Auto-generate your private, git-ignored monitoring config directly from your deployed TransitView stack:
   ```powershell
   python monitoring/generate_transitview_registry.py --stack-name transitview --region ap-northeast-1
   ```
3. Build and stage the `StandaloneHealth` stack (starts safely in `shadow` mode, logs alerts without emailing until you're ready; set `$env:AWS_PROFILE` first if using a named AWS profile):
   ```powershell
   .\monitoring\release.ps1 -Registry monitoring\local\registry.yaml -Stage -Bucket transitview-artifacts-yourname-2027 -Region ap-northeast-1
   ```
4. Review and execute the CloudFormation change set in the AWS Console, subscribe your email address to the SNS topic it creates, confirm the confirmation email from AWS, and re-stage with `-Mode live -Alarm on` once verified. See [monitoring/README.md](../monitoring/README.md) for full details.

---

## Common Gotchas & Troubleshooting

- **`aws: error: argument command: Invalid choice: 'lambda-web'`**
  Your AWS CLI v2 is older than `2.38`. Update AWS CLI v2 from AWS and restart your terminal.
- **`BucketAlreadyExists` when creating `-ArtifactBucket`**
  S3 bucket names must be unique across *every* AWS account in the world. Add some random numbers or your username to the bucket name (lowercase letters, numbers, and hyphens only).
- **The first `-Bootstrap` run pauses for 1–3 minutes**
  This is normal, the initial `Refresh` Lambda is downloading Brisbane's full timetable, aligning bus stops with OpenStreetMap, and generating route shapes.
- **Lambda Web Function deploy fails with a region error**
  AWS Lambda Web Functions are not yet available in every AWS region. Use `ap-northeast-1` (Tokyo), `us-east-1`, `us-east-2`, `us-west-2`, or `eu-west-1`.
- **Cloudflare Pages password or API changes aren't taking effect**
  Cloudflare Pages only applies newly added or edited Environment Variables after you trigger a new deployment (**Deployments → Retry deployment**).

---

## Teardown (Delete Everything Cleanly)

To remove all AWS resources and stop any ongoing charges:

1. Delete the Lambda Web Function:
   ```powershell
   aws lambda-web delete-web-function --function-name transitview --region ap-northeast-1
   ```
2. Empty the three S3 buckets (`TransitData`, `RealtimeData`, and your artifact bucket, AWS will not delete a bucket until it is empty, including old file versions; in the AWS Console open **S3**, filter by your stack name, and click **Empty** on each bucket).
3. Delete the CloudFormation stack:
   ```powershell
   aws cloudformation delete-stack --stack-name transitview --region ap-northeast-1
   ```
4. If you deployed optional monitoring, delete the `StandaloneHealth` CloudFormation stack as well.
