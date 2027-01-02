# Contributing to TransitView

TransitView is a personal experimental project maintained on a best-effort basis, released under the [MIT License](LICENSE). Forks, bug reports, and pull requests are welcome.

## Local Setup & Checks

All unit tests run completely offline with no AWS account required:

```powershell
# JavaScript build & tests (Node.js 24+)
npm ci
npm run build
npm test

# Python tests (Python 3.13+)
python -m pip install -r tests/requirements.txt
python -m pytest -q

# Optional monitoring stack tests
python -m pip install -r monitoring/requirements-dev.txt
Push-Location monitoring
try { python -m unittest discover -s tests -v } finally { Pop-Location }
```

## Pull Request Guidelines

- **Run the build and all test suites** before opening a PR (CI runs the same checks automatically on every push and pull request).
- **Rebuild frontend bundles** with `npm run build` if you change any root `.js`, `.css`, or `index.html` files.
- **Keep secrets and personal settings out of Git:** Never commit AWS credentials, account IDs, `.env.secrets.local`, `deploy.local.psd1`, `site-config.json`, `monitoring/local/`, or personal home/stop coordinates in tests.
- **Keep changes focused and simple:** Match the existing minimal-dependency, low-cost serverless design.
