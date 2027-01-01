# Security Policy

## Reporting a Vulnerability

If you discover a security issue in TransitView, please do **not** open a public GitHub issue with exploit details. Instead:

- Use GitHub's **Report a vulnerability** button under the **Security** tab of this repository (if enabled), or
- Open a minimal GitHub issue without exploit details requesting a private contact channel.

Please include a clear description of the issue and steps to reproduce it. As this is a personal experimental project, reports are handled on a best-effort basis.

## Security Notes for Self-Hosters

- **Never commit secrets or local config:** Keep `deploy.local.psd1`, `.env.secrets.local`, `site-config.json`, and `monitoring/local/` untracked (all are listed in `.gitignore`).
- **Keep origin auth enabled in AWS:** Always deploy the Lambda Web Function with `BTV_ORIGIN_SECRET_SHA256` and `BTV_STARTUP_SECRET_SHA256` set so direct calls to `*.on.aws` without your edge proxy secret return HTTP `403`.
- **Keep S3 buckets private:** All S3 buckets created by `infrastructure.yaml` and `deploy.ps1 -Bootstrap` enforce S3 Block Public Access.
- **Optional first-time access password:** If you host your own instance publicly and want to stop bots from waking AWS Lambda, set `BTV_ACCESS_PASSWORD` as an encrypted environment variable in your edge host (for example, Cloudflare Pages) rather than in Git.
