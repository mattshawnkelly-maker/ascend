# Ascend

*Built by [Matt Kelly](https://mattshawnkelly.com/workshop/) with an AI agent to train around how ready my body actually is. More at [mattshawnkelly.com/workshop](https://mattshawnkelly.com/workshop/).*

A small, private, single-user training dashboard: a phone-first PWA that decides each morning whether today is a **train**, **easy**, or **recover** day, based on your own HRV, resting heart rate and sleep, and shows the planned session to match.

![Today](docs/screenshots/today.png) ![Plan](docs/screenshots/plan.png) ![Log](docs/screenshots/log.png) ![Trends](docs/screenshots/trends.png)

*Screenshots are at 390px and use fake demo data.*

## The problem

Fixed training plans assume you show up rested every day. Real life (bad sleep, travel, a sick kid, a stressful week) doesn't work that way. I wanted to train around how ready my body actually was, without giving up the structure of a plan.

## What it does

- **Readiness score** (0–100) from HRV, resting HR and sleep, each compared with your own 30-day baseline. Train ≥ 60, easy ≥ 45, otherwise recover.
- **A dated plan**: an assessment day, a ramp week, then 12 weeks of strength + running, with exercise cues, demo videos and knee-friendly swaps.
- **Logging**: plan and actual side by side, set chips, rest timer, RPE, and an offline queue.
- **Trends**: streaks, wins, lifts, runs, and readiness over 30 days, 90 days or a year.
- **Sign-in** with a passphrase or a passkey (Face ID). Health data is only served to a signed-in session.

### Design choice: a missed sync never hides the plan

Phone-to-server health syncs fail sometimes. Only today's numbers can change today's plan. If they haven't arrived, the scheduled session stands as written. The app says the data is stale and offers a "Sync now" button and a manual upload. Missing data never means a blank screen or a skipped workout.

## How the data gets in

```
iPhone Health ──Health Auto Export app──▶ Google Drive folder (daily JSON)
   ──tools/drive_fetch.py──▶ inbox ──hae_ingest.py──▶ health.db (SQLite)
   ──build_summary.py──▶ health.json ──FTPS──▶ <private dir>/data/health.json
```

[Health Auto Export](https://www.healthyapps.dev/) writes a daily JSON file to a Drive folder. `tools/sync.sh` (run it from cron or a timer) pulls new files with the [`gog`](https://github.com/steipete/gogcli) CLI, merges them into SQLite, builds a small summary and uploads it outside the web root. HealthFit `.fit` files for runs are optional. Every downloaded file is treated as untrusted input.

## Run it locally (demo data)

Needs PHP 8.1+ (with sqlite) and Python 3.10+.

```sh
python3 -I tools/make_demo_data.py demo --today 2026-12-15   # optional: regenerate the fake data
tests/serve.sh demo/health.json
echo 2026-12-15 > /tmp/fit-test-today                         # pin "today" to the demo data
# open http://localhost:8775/fit/  — passphrase: test-fit-pass-1
```

`src/private/plan.json` is a demo plan starting 2026-12-06. Make your own with `FIT_PLAN_START=YYYY-MM-DD python3 tools/build_plan.py`.

Tests: `python3 tests/readiness_test.py`, `python3 tests/ingest_test.py`, `python3 tests/api_test.py http://localhost:8775/fit/ --local`, `node tests/progress_test.mjs`, and `node tests/ui.mjs` (needs `playwright-core` installed).

## Deploy

Copy `.env.example` to `.env`, then run `FIT_PASSPHRASE='…' php tools/make_config.php > src/private/config.php` and `./deploy.sh`. The app expects a PHP host with a private directory outside the web root. Only a bcrypt hash of the passphrase goes to the server.

## Notes

This is a personal project, not medical advice. I built it with AI, mostly in the early mornings. It's single-user on purpose, and plenty could be better.

Uses [lbuchs/WebAuthn](https://github.com/lbuchs/WebAuthn) (MIT, vendored). Bible verses: World English Bible (public domain).

## License

MIT © 2026 Matt Kelly
