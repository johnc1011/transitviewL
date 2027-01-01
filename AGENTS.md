# Agent Instructions for TransitView

## Static Frontend Deployments

- Whenever deploying or updating the live static frontend (for example, Cloudflare Pages or any other static host), **always include the local git-ignored `site-config.json` (when present)** alongside `index.html`, `favicon.svg`, `transitview.min.js`, and `transitview.min.css` so the **About** modal continues displaying the configured contact email.
- Prefer running `npm run stage:web -- <target-dir>` (which runs `scripts/stage_static.mjs`) after `npm run build` so all four static assets plus `site-config.json` are copied together consistently.

## Secrets & Personal Data Hygiene

- **Never upload personal data or secrets to GitHub without explicit user permission.**
- Never commit `site-config.json`, `deploy.local.psd1`, `.env`, `.env.secrets.local`, or `monitoring/local/` (all are git-ignored).
- Never hardcode personal emails, personal domains, live `*.on.aws` URLs, AWS account IDs, or secrets in tracked files (`index.html`, `README.md`, `docs/`, `tests/`, etc.) without explicit approval; keep real values in git-ignored config files with dummy `*.example*` templates in Git.
- Keep commits authored with a GitHub noreply email (`git config --local user.email`).
