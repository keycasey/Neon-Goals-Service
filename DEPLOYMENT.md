# Deployment Guide

## Critical: Always Build After Pulling Code

**This project uses TypeScript**, which compiles to JavaScript in the `dist/` folder. When you pull code changes, the `dist/` folder becomes **stale** (outdated) and **MUST be rebuilt**.

### Why This Happens

- Source files: `src/**/*.ts` (TypeScript)
- Compiled files: `dist/**/*.js` (JavaScript from compilation)
- When you modify `.ts` files, `dist/*.js` files **do not auto-update**
- The service runs the **stale `dist/` files** unless you rebuild

### Correct Deployment Process

Production deploys are automatic when changes are pushed to `main`.

The `.github/workflows/deploy.yml` workflow runs on the self-hosted EC2 runner and:

1. Pulls `main` into `/var/www/Neon-Goals-Service`
2. Runs `bun install --frozen-lockfile`
3. Runs Prisma generate/migrate
4. Builds with `bun run build:deploy`
5. Restarts and health-checks the backend supervisor
6. Stages the Omarchy worker when `NEON_WORKER_TARGET=omarchy` (otherwise leaves it untouched)

Verify deploys in the latest GitHub Actions `Deploy to EC2` run for the pushed commit.

Do not use an ad hoc backend SSH deploy unless the user explicitly asks for emergency/manual intervention.

### Omarchy worker

1. Refresh the trusted Omarchy checkout's `origin/main` ref before staging the intended commit. Use the main-only **Stage Omarchy worker** workflow if needed.
2. Verify the staged worker archive against trusted main and build the complete immutable release from that commit, including `scripts/` and `deploy/`. Install locked worker dependencies and run tests.
3. Use `deploy/neon-goals-worker-omarchy.service` and the deployment user's mode-0600 worker environment. Select the verified release through `~/.local/share/neon-goals/current` before restarting the user service.
4. Verify `WORKER_URL` and any `DSPY_WORKER_URL` override on EC2, and confirm live scraper, extraction, and DSPy requests. Do not enable a second queue poller.

### Signs of Stale Dist Files

If you see errors like:
- `Error: Cannot find module 'X'` (but the file exists in `src/`)
- Old function behavior after code changes
- Hardcoded paths like `/home/trill/Development/` instead of dynamic paths
- Python script not found errors (wrong path)

**The fix is always to rerun the GitHub Actions deployment or rebuild with `bun run build:deploy` before restarting.**

### Quick Verification

After deployment, verify the build time:
```bash
ls -la dist/src/modules/scraper/vehicle-filter.service.js
```

The timestamp should match when you last deployed.

---

**Rule of thumb:** Production should deploy through the `main` branch GitHub Actions workflow. After any manual `git pull`, always run `bun run build:deploy` before restarting the service.
