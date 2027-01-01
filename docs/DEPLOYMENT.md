# Self-Hosting & AWS Deployment Guide

This guide explains how to deploy your own copy of **TransitView** on AWS (plus an optional Cloudflare Pages frontend/edge proxy and the included `StandaloneHealth` alerting stack).

> **Security rule:** Never commit AWS credentials, `deploy.local.psd1`, `.env.secrets.local`, or `monitoring/local/` to Git. All of these are listed in `.gitignore`.

---

## Prerequisites

1. **AWS account** with IAM permissions for CloudFormation, Lambda (including AWS Lambda Web Functions), S3, DynamoDB, SQS, EventBridge Scheduler, IAM, and CloudWatch Logs.
2. **AWS CLI v2 (v2.38+)** installed and configured (including `aws lambda-web` support) in a region that supports AWS Lambda Web Functions (e.g. `ap-northeast-1`).
3. **Node.js 24+** and **Python 3.13+**.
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
6. Invokes the `Refresh` Lambda synchronously once to download TransLink GTFS data and publish `current.json`, `rolling/current.json`, and route GeoJSON to S3.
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

Set these **Cloudflare Pages Environment Variables** (never commit them to Git):

| Variable | Required | Value |
| --- | --- | --- |
| `TRANSITVIEW_API_ORIGIN` | Yes | Your Lambda Web Function `https://*.on.aws` endpoint URL |
| `BTV_ORIGIN_SECRET` | Yes | Plaintext `BTV_ORIGIN_SECRET` from `.env.secrets.local` |
| `BTV_STARTUP_SECRET` | Yes | Plaintext `BTV_STARTUP_SECRET` from `.env.secrets.local` |
| `TRANSITVIEW_BASE_PATH` | Optional | Subpath if hosted under a directory (e.g. `/btv`); leave unset if hosted at `/` |
| `BTV_ACCESS_PASSWORD` | Optional | Cursory first-time user password. When set, first-time visitors enter it once and receive a 1-year `HttpOnly` cookie; unauthenticated requests cannot wake AWS Lambda. Leave unset to disable. |

---

## Deploying StandaloneHealth Monitoring (`monitoring/`)

TransitView includes the `StandaloneHealth` monitoring stack under [monitoring/](../monitoring/README.md). It monitors Lambda errors, missing scheduler ticks, SQS dead letters, GTFS-RT feed errors, timetable size/staleness, route publishing errors, and forecast mismatches, sending consolidated alerts via Amazon SNS.

1. Install monitoring build dependencies:
   ```powershell
   python -m pip install -r monitoring/requirements-dev.txt
   ```
2. Generate a local, git-ignored monitoring registry automatically from your deployed TransitView stack:
   ```powershell
   python monitoring/generate_transitview_registry.py --stack-name transitview --region ap-northeast-1
   ```
3. Build and stage the `StandaloneHealth` stack (starts in `shadow` mode first, as documented in [monitoring/README.md](../monitoring/README.md)):
   ```powershell
   .\monitoring\release.ps1 -Registry monitoring\local\registry.yaml -Stage -Bucket my-transitview-artifacts-12345 -Region ap-northeast-1
   ```
4. Review and execute the generated CloudFormation change set in AWS, subscribe your email address to the SNS topic, confirm the subscription, and promote to `-Mode live -Alarm on` once verified.

---

## Option 2: Deploy Using a Frontier LLM with AWS CLI Access

If you use an AI coding agent that has shell access to `aws`, `node`, and `python`, you can paste the prompt below and supervise it as it deploys your instance:

> **Prompt to give your AI agent:**
>
> I want to deploy this TransitView repository into my own AWS account using my configured AWS CLI.
>
> Please follow these steps carefully and confirm with me before creating or modifying AWS resources:
> 1. Check prerequisites (`aws --version`, `aws sts get-caller-identity`, `node -v`, `python --version`) and confirm the target AWS account, region, stack name (default `transitview`), and a globally unique S3 artifact bucket name.
> 2. Run `npm ci`, `npm run build`, `npm test`, and `python -m pytest -q` locally to confirm everything passes.
> 3. Run `.\deploy.ps1 -Bootstrap -StackName <stack> -Region <region> -ArtifactBucket <bucket>` (or translate the same AWS CLI commands for bash/macOS/Linux if not on PowerShell). Keep all secrets in `.env.secrets.local` and never commit secrets or personal config files.
> 4. Print the resulting Lambda Web Function `*.on.aws` endpoint URL and verify that calling it without `x-transitview-origin-secret` returns HTTP `403`, while calling `/vehicle-positions` with the secret header returns HTTP `200`.
> 5. Help me configure the static frontend (`index.html`, `favicon.svg`, `transitview.min.js`, `transitview.min.css`) and `examples/cloudflare-pages/` edge proxy with `TRANSITVIEW_API_ORIGIN`, `BTV_ORIGIN_SECRET`, `BTV_STARTUP_SECRET`, and (optionally) `BTV_ACCESS_PASSWORD`.
> 6. Optionally generate `monitoring/local/registry.yaml` with `monitoring/generate_transitview_registry.py` and stage `StandaloneHealth` via `monitoring/release.ps1` so I can review the CloudFormation change set before executing it.
> 7. Confirm CloudWatch log retention is set to 7 days and Lambda scaling limits (`--max-environments 4 --rate-limit 100`) are active so operating costs stay minimal.

---

## Teardown

To remove all AWS resources:

1. Delete the Lambda Web Function (`aws lambda-web delete-web-function --function-name <stack> --region <region>`).
2. Empty the S3 buckets (`TransitData`, `RealtimeData`, and your artifact bucket — including object versions).
3. Delete the CloudFormation stack (`aws cloudformation delete-stack --stack-name <stack> --region <region>`).
4. If deployed, delete the `StandaloneHealth` CloudFormation stack as well.
